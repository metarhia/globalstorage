'use strict';

const { codedError } = require('./format.js');
const { isUuid, isDigest, digest, copyJson } = require('./format.js');
const { uuidFromDigest, isDigestList } = require('./format.js');
const { isSortedDigests, jsonCost } = require('./format.js');
const { canonical, shardOf } = require('./format.js');
const { isDelta, merge, diff } = require('./crdt.js');
const { emptyMutable, mutableData } = require('./crdt.js');
const { validateNode, describeGraph, isKeyframe } = require('./revisions.js');
const { mergeRevisions, nextHeads } = require('./revisions.js');
const { sealText, openText, sealBytes, openBytes } = require('./crypto.js');
const { cryptoBase64Url } = require('./crypto.js');
const { generateKeys, CRYPTO_FRAME_OVERHEAD } = require('./crypto.js');
const { accessDenied, matchesRecord, clientOf } = require('./permissions.js');
const { remoteContract } = require('./contract.js');
const { rebuildRevision } = require('./revisions.js');
const { logicalRevision, isConflicted } = require('./records.js');
const {
  compareAnchor,
  hashCheckpoint,
  verifyReceipt,
} = require('./checkpoints.js');

const SYNC_UNIT = 'globalstorage';
const SYNC_FOLDER = 'sync';
const PAGE_LIMIT = 128;
const NODE_PAGE = 64;
const MAX_SELECTION_IDS = 4096;
const PAGE_BUDGET = 1024 * 1024;
const RANGE_LIMIT = 16 * 1024 * 1024;
const FRAME_BYTES = 64 * 1024;
const TRANSFER_CONCURRENCY = 4;
const REMOTE_STATUS = {
  EACCESS: 403,
  ECONTRACT: 422,
  EPROTOCOL: 400,
  ECIPHER: 400,
  ESCHEMA: 422,
  ECONFLICT: 409,
  EUNIQUE: 409,
  ELIMIT: 413,
  BINARY_MISSING: 404,
  BINARY_BUSY: 423,
  ENOANCHOR: 404,
  EUNTRUSTED: 403,
};
const combinedSignal = (first, second) =>
  second && first !== second ? AbortSignal.any([first, second]) : first;

const untilAborted = (promise, signal) => {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const stop = () => reject(signal.reason);
    signal.addEventListener('abort', stop, { once: true });
    Promise.resolve(promise)
      .then(resolve, reject)
      .finally(() => signal.removeEventListener('abort', stop));
  });
};

const SYNC_STORAGE = Symbol('storage synchronization');

const anchorResource = () => ({ id: '', entity: 'anchor', scope: 'audit' });

const pageSize = (limit) => {
  if (limit === undefined) return PAGE_LIMIT;
  const isValid = Number.isInteger(limit) && limit > 0 && limit <= PAGE_LIMIT;
  if (!isValid) throw new RangeError('Invalid sync page');
  return limit;
};

// A checked selection is a copy: later changes by the caller do not apply
const checkSelection = (selection = {}) => {
  const keys = Object.keys(selection);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    const value = selection[key];
    const isText = typeof value === 'string';
    const isIds = key === 'ids' && Array.isArray(value) && value.every(isUuid);
    const isKnown = ['entity', 'scope', 'prefix'].includes(key) && isText;
    if (!isIds && !isKnown) throw new TypeError('Invalid sync selection');
  }
  const { ids } = selection;
  if (ids === undefined) return { ...selection };
  if (ids.length > MAX_SELECTION_IDS) {
    throw new TypeError('Too many sync selection ids');
  }
  return { ...selection, ids: ids.slice() };
};

// Selection ids are matched through a Set built once per selection
const selectionMatcher = (selection) => {
  if (selection.ids === undefined) {
    return (meta) => matchesRecord(selection, meta);
  }
  const ids = new Set(selection.ids);
  const rest = { ...selection, ids: undefined };
  return (meta) => ids.has(meta.id) && matchesRecord(rest, meta);
};

// Records named by a selection, read directly in records.scan order (shard,
// then id) after a previous scan key, instead of scanning every shard
async function* selectedInventory(records, ids, after) {
  const from = after ? shardOf(after) + after : '';
  const keys = Array.from(new Set(ids), (id) => shardOf(id) + id);
  const pending = keys.filter((key) => key > from).sort();
  for (const key of pending) {
    const envelope = await records.read(key.slice(2));
    if (envelope) yield envelope;
  }
}

const binaryReferenceOf = (reference) => {
  const { namespace = 'default', digest: hash, size } = reference ?? {};
  const isSize =
    size === undefined || (Number.isSafeInteger(size) && size >= 0);
  if (typeof namespace !== 'string' || !isDigest(hash) || !isSize) {
    throw new TypeError('Invalid binary reference');
  }
  return { namespace, digest: hash, size };
};

const localBinaryRef = (remote, value) => {
  if (!value) return remote;
  const local = binaryReferenceOf(value);
  if (
    local.digest !== remote.digest ||
    (remote.size !== undefined && local.size !== remote.size)
  ) {
    throw codedError('EPROTOCOL', 'Local and remote binary identities differ');
  }
  return local;
};

const transferRangeOf = (offset, length) => {
  const isOffset = Number.isSafeInteger(offset) && offset >= 0;
  const isLength = Number.isSafeInteger(length) && length > 0;
  if (!isOffset || !isLength || length > RANGE_LIMIT) {
    throw new RangeError('Invalid transfer range');
  }
  return { offset, length };
};

// The negotiated extent and digest identify the same draft across reconnects.
const openTransfer = async (binary, ref, manifest) => {
  const size = manifest?.size ?? ref.size;
  const identity = await digest('gs:binary:transfer:1', [ref.digest, size]);
  const id = uuidFromDigest(identity);
  return binary.open({
    namespace: ref.namespace,
    id,
    manifest,
    existing: !manifest,
    recover: Boolean(manifest),
  });
};

const withTransfer = async (
  binary,
  ref,
  manifest,
  operation,
  retainPartial = true,
) => {
  const draft = await openTransfer(binary, ref, manifest);
  let complete = false;
  try {
    const result = await operation(draft);
    complete = true;
    return result;
  } finally {
    await draft.close();
    if (!retainPartial && !complete) {
      const reference = { namespace: ref.namespace, id: draft.id };
      await binary.discard(reference).catch(() => {});
    }
  }
};

const missingRanges = (progress) => {
  const { size, ranges } = progress;
  const missing = [];
  let position = 0;
  for (let i = 0; i < ranges.length; i++) {
    const range = ranges[i];
    if (range[0] > position) missing.push([position, range[0]]);
    position = range[1];
  }
  if (position < size) missing.push([position, size]);
  return missing;
};

const splitRanges = (ranges, chunkSize) => {
  const parts = [];
  for (let i = 0; i < ranges.length; i++) {
    const range = ranges[i];
    for (let start = range[0]; start < range[1]; start += chunkSize) {
      const end = Math.min(start + chunkSize, range[1]);
      parts.push([start, end]);
    }
  }
  return parts;
};

const readSealed = async (binary, ref, offset, length) => {
  const reader = await binary.openSealed(ref);
  try {
    return await reader.read(offset, length);
  } finally {
    await reader.close();
  }
};

// Private exchanges authenticate every payload with its direction and context
const rangeContext = (unit, direction, ref, offset, length) => [
  unit,
  direction,
  ref.namespace,
  ref.digest,
  offset,
  length,
];

const encodeMessage = async (key, context, value) => {
  if (!key) return value;
  return sealText(key, value, context);
};

const decodeMessage = async (key, context, payload) => {
  if (!key) return payload;
  if (typeof payload !== 'string') {
    throw codedError('ECIPHER', 'Expected cipher');
  }
  return openText(key, payload, context);
};

const sendBytes = async (stream, bytes, signal) => {
  const stop = () => {
    try {
      stream.terminate();
    } catch {
      // stream is already closed
    }
  };
  signal?.addEventListener('abort', stop, { once: true });
  try {
    for (let offset = 0; offset < bytes.byteLength; offset += FRAME_BYTES) {
      signal?.throwIfAborted();
      const frame = bytes.subarray(offset, offset + FRAME_BYTES);
      if (!stream.write(frame)) await stream.drain();
    }
    signal?.throwIfAborted();
    stream.end();
  } catch (error) {
    stop();
    throw error;
  } finally {
    signal?.removeEventListener('abort', stop);
  }
};

const receiveBytes = async (readable, length, signal) => {
  const output = new Uint8Array(length);
  const stop = () => Promise.resolve(readable.terminate()).catch(() => {});
  signal?.addEventListener('abort', stop, { once: true });
  try {
    signal?.throwIfAborted();
    let position = 0;
    for await (const chunk of readable) {
      signal?.throwIfAborted();
      if (chunk.byteLength > length - position) {
        throw codedError('EPROTOCOL', 'Transfer exceeded declared length');
      }
      output.set(chunk, position);
      position += chunk.byteLength;
    }
    if (position !== length) {
      throw codedError('EPROTOCOL', 'Transfer ended early');
    }
    return output;
  } catch (error) {
    await stop();
    throw error;
  } finally {
    signal?.removeEventListener('abort', stop);
  }
};

const streamsOf = (context) => {
  const hasStreams = typeof context.getStream === 'function';
  return hasStreams ? context : context.client;
};

const mapConcurrent = async (items, limit, callback) => {
  let position = 0;
  let failure = null;
  const worker = async () => {
    while (failure === null && position < items.length) {
      const item = items[position++];
      try {
        await callback(item);
      } catch (error) {
        failure ??= error;
      }
    }
  };
  const count = Math.min(items.length, limit);
  const workers = Array.from({ length: count }, worker);
  await Promise.all(workers);
  if (failure) throw failure;
};

// Record exchange over storage internals: shared by server and client roles

const publicMeta = (meta) => {
  const {
    id,
    entity,
    scope,
    strategy,
    schema,
    revision,
    heads,
    deleted,
    proof,
  } = meta;
  const header = {
    id,
    entity,
    scope,
    strategy,
    schema,
    revision,
    heads,
    deleted,
  };
  if (proof) header.proof = proof;
  return header;
};

const readableData = async (internals, envelope, access) => {
  if (!access.needsData || envelope.meta.deleted) return null;
  return internals.materialize(envelope);
};

// Shared, and resolvable when the reader needs a value
const isExportable = (internals, meta, access) => {
  if (meta.sync === 'local') return false;
  if (internals.entities.get(meta.entity)?.sync === 'local') return false;
  return !(access.needsData && isConflicted(meta));
};

const canRead = async (internals, envelope, access) => {
  if (!envelope) return false;
  const { meta } = envelope;
  if (!isExportable(internals, meta, access)) return false;
  const data = await readableData(internals, envelope, access);
  return access.canRead(meta, data);
};

// A cursor identifies a traversal authorized against one published revision.
// It carries no caller-chosen hashes or filesystem locations.
const revisionWalks = new WeakMap();
const MAX_WALKS = 8;
const MAX_WALK_NODES = 65536;
const validHeads = (heads) => isSortedDigests(heads, 256);

// A stored walk leaves with its session: an abort drops it at once
const keepWalk = (walks, key, walk) => {
  if (walk.signal.aborted) return;
  walk.forget = () => walks.delete(key);
  walk.signal.addEventListener('abort', walk.forget, { once: true });
  walks.set(key, walk);
};

const takeWalk = (walks, key) => {
  const walk = walks.get(key);
  walks.delete(key);
  walk.signal.removeEventListener('abort', walk.forget);
};

const revisionPage = async (storage, meta, access, cursor, known) => {
  const { records } = storage[SYNC_STORAGE];
  let walks = revisionWalks.get(storage);
  if (!walks) {
    walks = new Map();
    revisionWalks.set(storage, walks);
  }
  let walk = walks.get(cursor);
  if (
    walk &&
    (walk.id !== meta.id ||
      walk.revision !== meta.revision ||
      walk.signal !== access.signal)
  ) {
    walk = null;
  }
  if (walk) {
    takeWalk(walks, cursor);
  } else {
    if (known && !validHeads(known)) {
      throw codedError('EPROTOCOL', 'Invalid known heads');
    }
    walk = {
      id: meta.id,
      revision: meta.revision,
      signal: access.signal,
      cuts: new Set(),
      visited: new Set(known),
      stack: meta.heads.map((hash) => ({ hash })),
      boundaries: new Set(await records.boundaries(meta.id)),
    };
  }
  const nodes = [];
  const boundaries = new Set();
  let bytes = 0;
  let work = 0;
  while (
    walk.stack.length &&
    work++ < NODE_PAGE * 2 &&
    nodes.length < NODE_PAGE
  ) {
    access.signal.throwIfAborted();
    const frame = walk.stack.pop();
    const { hash, output, cut } = frame;
    if (!output && walk.visited.has(hash)) continue;
    const node = await records.readNode(meta.id, hash, meta);
    if (!node) {
      if (!cut || !walk.boundaries.has(hash)) {
        throw codedError('EPROTOCOL', 'Missing advertised revision');
      }
      continue;
    }
    if (!output) {
      if (walk.visited.size >= MAX_WALK_NODES) {
        throw codedError('ELIMIT', 'Revision transfer traversal limit');
      }
      walk.visited.add(hash);
      walk.stack.push({ hash, output: true });
      for (const parent of node.parents) {
        walk.stack.push({
          hash: parent,
          cut: isKeyframe(node),
        });
      }
      continue;
    }
    const size = jsonCost(node);
    if (size > PAGE_BUDGET) {
      throw codedError('ELIMIT', 'Revision node exceeds page budget');
    }
    if (nodes.length && bytes + size > PAGE_BUDGET) {
      walk.stack.push(frame);
      break;
    }
    nodes.push([hash, node]);
    bytes += size;
    for (const parent of node.parents) {
      if (node.kind === 'snapshot' && walk.boundaries.has(parent)) {
        boundaries.add(parent);
        walk.cuts.add(parent);
      }
    }
  }
  const more = walk.stack.length > 0;
  let next = null;
  if (more) {
    if (walks.size >= MAX_WALKS) takeWalk(walks, walks.keys().next().value);
    next = crypto.randomUUID();
    keepWalk(walks, next, walk);
  }
  return {
    nodes,
    more,
    boundaries: Array.from(more ? boundaries : walk.cuts),
    next,
  };
};

const exportRecord = async (
  storage,
  envelope,
  walk,
  access,
  entry,
  options,
) => {
  const { snapshots, negotiate, known } = options;
  const internals = storage[SYNC_STORAGE];
  const allowed = await canRead(internals, envelope, access);
  if (!allowed) return null;
  const { meta, state } = envelope;
  const header = publicMeta(meta);
  if (meta.strategy === 'immutable') {
    return { ...header, kind: 'immutable', state };
  }
  if (meta.strategy === 'mutable') {
    if (
      !snapshots &&
      entry?.delta &&
      !meta.proof &&
      !access.needsData &&
      access.allowHistory(meta) &&
      entry.seq === meta.seq
    ) {
      return { ...header, kind: 'delta', state: entry.delta };
    }
    return { ...header, kind: 'state', state };
  }
  if (!access.allowHistory(meta)) throw accessDenied();
  if (negotiate && !walk && known?.id !== meta.id) return { need: meta.id };
  const shared = known?.id === meta.id ? known.heads : [];
  if (!validHeads(shared)) throw codedError('EPROTOCOL', 'Invalid known heads');
  if (meta.heads.every((hash) => shared.includes(hash))) return null;
  const ancestry = await revisionPage(storage, meta, access, walk, shared);
  const { next, ...data } = ancestry;
  return { ...header, kind: 'revisions', ...data, next };
};

const snapshotPage = (storage, cursor, options) => {
  const { access } = options;
  if (!access) throw accessDenied();
  const selection = checkSelection(options.selection);
  const limit = pageSize(options.limit);
  const internals = storage[SYNC_STORAGE];
  return internals.observe(async () => {
    access.signal.throwIfAborted();
    const horizon = cursor ? null : await internals.journal.cursor();
    let position = cursor ?? { scan: '', horizon };
    const records = [];
    let bytes = 0;
    let need = null;
    const selects = selectionMatcher(selection);
    const isSelected = (meta) => meta.sync !== 'local' && selects(meta);
    const take = async (envelope, entry, next) => {
      const meta = envelope?.meta;
      if (meta && isSelected(meta)) {
        const walk =
          position.record === meta.id && position.revision === meta.revision
            ? position.walk
            : null;
        const message = await exportRecord(
          storage,
          envelope,
          walk,
          access,
          entry,
          options,
        );
        if (message?.need) {
          need = message.need;
          return false;
        }
        const nextWalk = message?.next;
        if (message) {
          delete message.next;
          const size = jsonCost(message);
          if (records.length && bytes + size > PAGE_BUDGET) return false;
          records.push(message);
          bytes += size;
          if (message.more) {
            position = {
              ...position,
              record: meta.id,
              revision: meta.revision,
              walk: nextWalk,
            };
            return false;
          }
        }
      }
      position = next;
      return records.length < limit && bytes < PAGE_BUDGET;
    };
    if (Object.hasOwn(position, 'scan')) {
      const { scan, horizon } = position;
      if (
        (scan !== '' && !isUuid(scan)) ||
        !isUuid(horizon?.epoch) ||
        !Number.isSafeInteger(horizon.seq)
      ) {
        throw codedError('EPROTOCOL', 'Invalid inventory cursor');
      }
      const { records: files } = internals;
      const inventory = selection.ids
        ? selectedInventory(files, selection.ids, scan)
        : files.scan(scan, true);
      // A scan yields headers with their text, a selection yields envelopes
      for await (const item of inventory) {
        const { meta, text } = item;
        let envelope = null;
        if (isSelected(meta)) {
          envelope = text ? await files.read(meta.id, text) : item;
        }
        const accepted = await take(envelope, null, { scan: meta.id, horizon });
        if (!accepted) {
          access.signal.throwIfAborted();
          return {
            records,
            cursor: position,
            more: true,
            need,
          };
        }
      }
      position = horizon;
    }
    const select = (entry) => !entry.local && selects(entry);
    const page = await internals.journal.changes(position, select, limit);
    if (page.reset) {
      return {
        records,
        cursor: { scan: '', horizon: page.cursor },
        more: true,
      };
    }
    for (const entry of page.entries) {
      const envelope = await internals.records.read(entry.id);
      const next = { epoch: page.cursor.epoch, seq: entry.seq };
      const accepted = await take(envelope, entry, next);
      if (!accepted) {
        access.signal.throwIfAborted();
        return { records, cursor: position, more: true, need };
      }
    }
    access.signal.throwIfAborted();
    return { records, cursor: page.cursor, more: page.more };
  });
};

// Inventory and revision cursors can pass over UUIDs outside the grant,
// so they leave this replica sealed. A sealed cursor survives reconnects
// and is bound to its selection; after a restart the scan starts over.
const cursorKeys = new WeakMap();

const cursorKey = (storage) => {
  let key = cursorKeys.get(storage);
  if (!key) {
    key = generateKeys('data').then(({ secretKey }) => secretKey);
    cursorKeys.set(storage, key);
  }
  return key;
};

const cursorContext = (selection) => ['export-cursor', selection ?? {}];

const sealCursor = async (storage, cursor, selection) => {
  const key = await cursorKey(storage);
  const context = cursorContext(selection);
  return { continuation: await sealText(key, copyJson(cursor), context) };
};

const openCursor = async (storage, cursor, selection) => {
  if (!cursor || !Object.hasOwn(cursor, 'continuation')) return cursor;
  if (typeof cursor.continuation !== 'string') {
    throw codedError('EPROTOCOL', 'Invalid continuation');
  }
  const key = await cursorKey(storage);
  try {
    const context = cursorContext(selection);
    return await openText(key, cursor.continuation, context);
  } catch {
    return null;
  }
};

const filteredPage = async (storage, start, options) => {
  const { access } = options;
  const internal = storage[SYNC_STORAGE];
  const generation = await internal.observe(internal.sequence);
  const checks = new Map();
  const staged = {
    ...access,
    needsData: true,
    canRead(meta, data) {
      if (!access.permit('read', meta, data)) return false;
      if (meta.strategy === 'versioned' && !access.allowHistory(meta)) {
        return false;
      }
      checks.set(meta.id, [copyJson(meta), copyJson(data)]);
      return true;
    },
  };
  const page = await snapshotPage(storage, start, {
    ...options,
    access: staged,
  });
  const records = [];
  for (const message of page.records) {
    const args = checks.get(message.id);
    if (!args) continue;
    const allowed = await access.canRead(...args);
    if (allowed) records.push(message);
  }
  if (page.need) {
    const allowed = await access.canRead(...checks.get(page.need));
    if (!allowed) page.need = null;
  }
  await internal.observe(() => {
    access.signal.throwIfAborted();
    if (generation !== internal.sequence()) {
      throw codedError('ECONFLICT', 'Permissions require a fresh export');
    }
  });
  page.records = records;
  return page;
};

const exportPage = async (storage, cursor, options) => {
  const access = options.access;
  if (!access) throw accessDenied();
  const { selection } = options;
  const start = await openCursor(storage, cursor, selection);
  const page =
    access.hasReadFilter === false
      ? await snapshotPage(storage, start, options)
      : await filteredPage(storage, start, options);
  if (page.cursor?.scan || page.cursor?.record) {
    page.cursor = await sealCursor(storage, page.cursor, selection);
  }
  return page;
};

// Depends on access only through needsData, so readers that need data can
// share one snapshot of a change
const exportSnapshot = (internal, id, revision, access) =>
  internal.observe(async () => {
    const row = await internal.records.read(id);
    if (!row || !isExportable(internal, row.meta, access)) return null;
    if (revision && row.meta.revision !== revision) return null;
    const data = await readableData(internal, row, access);
    return { generation: internal.sequence(), meta: row.meta, data };
  });

const canReadSnapshot = async (internal, snapshot, access) => {
  if (!snapshot) return false;
  const meta = copyJson(snapshot.meta);
  const allowed = await access.canRead(meta, copyJson(snapshot.data));
  if (!allowed) return false;
  return internal.observe(
    () => !access.signal.aborted && snapshot.generation === internal.sequence(),
  );
};

const currentRead = async (storage, id, revision, access) => {
  const internal = storage[SYNC_STORAGE];
  const snapshot = await exportSnapshot(internal, id, revision, access);
  return canReadSnapshot(internal, snapshot, access);
};

const knownRevisionHeads = async (storage, id, access) => {
  if (!isUuid(id)) throw codedError('EPROTOCOL', 'Invalid revision record');
  const internals = storage[SYNC_STORAGE];
  const generation = await internals.observe(internals.sequence);
  const allowed = await currentRead(storage, id, null, access);
  if (!allowed) return [];
  return internals.observe(async () => {
    access.signal.throwIfAborted();
    if (generation !== internals.sequence()) return [];
    const row = await internals.records.read(id);
    if (row?.meta.strategy !== 'versioned' || !access.allowHistory(row.meta)) {
      return [];
    }
    // Adjacent ancestors also acknowledge a receiver that already advanced its
    // own head while an earlier remote journal entry was in flight.
    const known = new Set(row.meta.heads);
    const pending = new Set(known);
    let reads = 0;
    for (const hash of pending) {
      if (++reads > 6 || known.size >= 256) break;
      const node = await internals.records.readNode(id, hash, row.meta);
      if (!node) continue;
      known.add(hash);
      for (const parent of node.parents) pending.add(parent);
    }
    return [...known].sort();
  });
};

const checkIncoming = (storage, message, before) => {
  const entity = storage.entity(message.entity);
  const isIdentity = isUuid(message.id) && typeof message.scope === 'string';
  if (!isIdentity || entity.strategy !== message.strategy) {
    throw codedError('EPROTOCOL', 'Unexpected record identity or strategy');
  }
  if (entity.sync === 'local') throw accessDenied();
  if (
    entity.strategy !== 'versioned' &&
    (!Array.isArray(message.heads) ||
      message.heads.length ||
      (entity.strategy === 'immutable' && message.deleted))
  ) {
    throw codedError('EPROTOCOL', 'Invalid record header');
  }
  if (
    message.schema !== entity.version ||
    !isDigest(message.revision) ||
    typeof message.deleted !== 'boolean'
  ) {
    throw codedError('EPROTOCOL', 'Invalid schema or revision');
  }
  const kinds = {
    mutable: 'state',
    immutable: 'immutable',
    versioned: 'revisions',
  };
  if (
    message.kind !== kinds[entity.strategy] &&
    !(
      entity.strategy === 'mutable' &&
      message.kind === 'delta' &&
      !message.proof &&
      !entity.authority &&
      entity.sign !== 'required'
    )
  ) {
    throw codedError('EPROTOCOL', 'Wrong record message');
  }
  if (!before) return entity;
  const { meta } = before;
  if (meta.sync === 'local') throw accessDenied();
  const isSame = meta.entity === message.entity && meta.scope === message.scope;
  if (!isSame) throw codedError('EPROTOCOL', 'Record identity conflicts');
  return entity;
};

const receivedPlan = (
  internals,
  entity,
  message,
  before,
  state,
  deleted,
  access,
) => {
  const { id, scope, proof } = message;
  const options = {
    scope,
    entity: entity.name,
    proof,
    signal: access.signal,
    origin: 'remote',
  };
  return internals.plan({ id, options }, entity, before, state, deleted);
};

// A received copy of the stored state changes nothing unless it adds a proof
const isCurrent = (before, entity, message) =>
  before?.meta.schema === entity.version &&
  (!message.proof || before.meta.proof);

const receiveMutable = async (internals, entity, message, before, access) => {
  if (!isDelta(message.state)) throw codedError('EPROTOCOL', 'Invalid delta');
  const state = before?.state ?? emptyMutable();
  const next = merge(state, message.state);

  const previous = mutableData(state);
  const data = mutableData(next);
  const isLive = data !== null;
  const identity = {
    id: message.id,
    entity: entity.name,
    scope: message.scope,
  };
  // Authorize the joined result and the state it replaces, not the fragment
  if (previous !== null) access.assert('write', identity, previous);
  if (!isLive) access.assert('delete', identity, previous);
  if (data !== null) {
    internals.checkData(entity, data, previous);
    access.assert('write', identity, data);
  }
  await access.validate({ ...message, deleted: !isLive }, data, previous);
  if (next === state && isCurrent(before, entity, message)) return false;

  const plan = receivedPlan(
    internals,
    entity,
    message,
    before,
    next,
    !isLive,
    access,
  );
  const delta = diff(state, next);
  await internals.commit(plan, { kind: 'delta', delta }, previous, data);
  return true;
};

const receiveImmutable = async (internals, entity, message, before, access) => {
  const value = copyJson(message.state);
  access.assert('write', message, value);
  await access.validate(message, value, before?.state ?? null);
  if (before) {
    if (canonical(before.state) !== canonical(value)) {
      throw codedError('ECONFLICT', 'Immutable record differs');
    }
    if (isCurrent(before, entity, message)) return false;
  }
  internals.checkData(entity, value, null);
  const plan = receivedPlan(
    internals,
    entity,
    message,
    before,
    value,
    false,
    access,
  );
  await internals.commit(
    plan,
    { kind: 'record' },
    before?.state ?? null,
    value,
  );
  return true;
};

const incomingWalks = new WeakMap();

const incomingWalk = (storage, access, message, before) => {
  let sessions = incomingWalks.get(storage);
  if (!sessions) {
    sessions = new WeakMap();
    incomingWalks.set(storage, sessions);
  }
  const signal = access.ownerSignal;
  let walk = sessions.get(signal);
  if (
    !walk ||
    walk.id !== message.id ||
    walk.revision !== message.revision ||
    walk.prior !== before?.meta.revision
  ) {
    const heads = before?.meta.heads ?? [];
    walk = {
      id: message.id,
      revision: message.revision,
      prior: before?.meta.revision,
      sent: new Set(),
      linear: heads.length <= 1,
      tip: heads[0] ?? null,
    };
    sessions.set(signal, walk);
  }
  return walk;
};

const receiveRevisions = async (
  storage,
  internals,
  entity,
  message,
  before,
  access,
) => {
  const identity = {
    id: message.id,
    entity: entity.name,
    scope: message.scope,
  };
  const { nodes, boundaries = [], heads: advertised } = message;
  if (
    !Array.isArray(nodes) ||
    nodes.length > NODE_PAGE ||
    !validHeads(advertised) ||
    !advertised.length ||
    !isDigestList(boundaries) ||
    boundaries.length > MAX_WALK_NODES ||
    typeof message.more !== 'boolean'
  ) {
    throw codedError('EPROTOCOL', 'Invalid revision page');
  }
  if (!access.allowHistory(identity)) throw accessDenied();
  access.assert('write', identity);
  const { records } = internals;
  // Ancestors sent in this page are validated already: rebuild from them
  const page = new Map();
  const states = new Map();
  const read = (hash) => records.readNode(message.id, hash, identity);
  const load = (hash) => page.get(hash) ?? read(hash);
  const walk = incomingWalk(storage, access, message, before);
  const cuts = new Set(boundaries);
  for (const pair of nodes) {
    if (!Array.isArray(pair) || pair.length !== 2) {
      throw codedError('EPROTOCOL', 'Invalid revision entry');
    }
    const [hash, node] = pair;
    if (jsonCost(node) > PAGE_BUDGET) {
      throw codedError('ELIMIT', 'Revision node exceeds page budget');
    }
    await validateNode(hash, node, identity);
    if (
      node.schema > entity.version ||
      node.schema < 1 ||
      (advertised.includes(hash) && node.schema !== entity.version)
    ) {
      throw codedError('ESCHEMA', 'Unexpected revision schema');
    }
    const exists = await read(hash);
    const rebuilt = await rebuildRevision(
      hash,
      (id) => (id === hash ? node : load(id)),
      states,
    );
    if (!rebuilt) throw codedError('EPROTOCOL', 'Missing revision base');
    const { state } = rebuilt;
    if (!state.present) {
      access.assert('delete', identity);
    } else if (node.schema === entity.version) {
      internals.checkData(entity, state.value, null);
    }
    await access.validate(
      { ...identity, schema: node.schema, deleted: !state.present },
      state.value ?? null,
      null,
    );
    access.signal.throwIfAborted();
    if (!exists) await records.writeNode(message.id, hash, node, identity);
    page.set(hash, node);
    states.set(hash, rebuilt);
    walk.sent.add(hash);
    if (walk.sent.size > MAX_WALK_NODES) {
      throw codedError('ELIMIT', 'Revision transfer traversal limit');
    }
    if (hash === walk.tip) continue;
    const [parent] = node.parents;
    const starts =
      !walk.tip &&
      (node.parents.length === 0 || (isKeyframe(node) && cuts.has(parent)));
    const follows = node.parents.length === 1 && parent === walk.tip;
    if (starts && parent && cuts.has(parent)) walk.cut = parent;
    if (!starts && !follows) walk.linear = false;
    walk.tip = hash;
  }
  // A prefix can survive disconnection. Only the complete advertised graph
  // can replace the published head or issue an application notification.
  if (message.more) return false;
  const previousHeads = before?.meta.heads ?? [];
  const oldBoundaries = await records.boundaries(message.id);
  const retained = [...new Set([...oldBoundaries, ...boundaries])].sort();
  let heads = advertised;
  if (!walk.linear || advertised.length !== 1 || walk.tip !== advertised[0]) {
    const links = await records.loadNodes(message.id, {
      heads: previousHeads.concat(advertised),
      owner: identity,
      limit: MAX_WALK_NODES,
    });
    for (const hash of walk.sent) {
      if (!links.has(hash)) {
        throw codedError('EPROTOCOL', 'Unreachable revision in transfer');
      }
    }
    const graph = describeGraph(links, retained);
    if (graph.incomplete || !advertised.every((hash) => links.has(hash))) {
      throw codedError('EPROTOCOL', 'Incomplete advertised revision ancestry');
    }
    const allowedCuts = new Set();
    for (const node of links.values()) {
      if (isKeyframe(node)) allowedCuts.add(node.parents[0]);
    }
    if (boundaries.some((hash) => !allowedCuts.has(hash))) {
      throw codedError('EPROTOCOL', 'Unrelated compaction boundary');
    }
    heads = graph.heads;
  } else if (boundaries.length) {
    // A purported compaction cut must belong to an authenticated snapshot.
    if (
      boundaries.some(
        (hash) => hash !== walk.cut && !oldBoundaries.includes(hash),
      )
    ) {
      throw codedError('EPROTOCOL', 'Unrelated compaction boundary');
    }
  }
  if (
    canonical(heads) === canonical(previousHeads) &&
    (!message.proof || before?.meta.proof)
  ) {
    return false;
  }
  const additions = [];
  let mergedNode = null;
  if (heads.length === 2 && !message.proof && !entity.authority) {
    const merged = await mergeRevisions(identity, heads[0], heads[1], load);
    if (merged.hash) {
      mergedNode = merged;
      additions.push([merged.hash, merged.node]);
      heads = nextHeads(heads, merged.hash, merged.node);
    }
  }
  const loadFinal = (hash) =>
    mergedNode?.hash === hash ? mergedNode.node : load(hash);
  const final =
    heads.length === 1
      ? await rebuildRevision(heads[0], loadFinal, states)
      : null;
  const current = final?.state ?? null;
  const data = current?.value ?? null;
  if (current?.present) internals.checkData(entity, data, null);
  if (current && !current.present) access.assert('delete', identity);
  await access.validate(
    { ...identity, deleted: current?.present === false },
    data,
    null,
  );
  const plan = receivedPlan(
    internals,
    entity,
    message,
    before,
    null,
    false,
    access,
  );
  plan.heads = heads;
  plan.deleted = current?.present === false;
  plan.nodes = additions;
  if (retained.length !== oldBoundaries.length) plan.boundaries = retained;
  const entry = { kind: 'revision', heads };
  await internals.commit(plan, entry, null, current?.value ?? null);
  return true;
};

const receiveWith = async (storage, internals, message, access, signal) => {
  signal?.throwIfAborted();
  const before = await internals.records.read(message.id);
  const entity = checkIncoming(storage, message, before);
  if (entity.authority && before && message.revision !== before.meta.revision) {
    const prior = before.meta.proof;
    const offered = message.proof;
    if (
      !prior ||
      offered.serial <= prior.serial ||
      (offered.serial === prior.serial + 1 &&
        offered.parent !== before.meta.revision)
    ) {
      throw accessDenied();
    }
  }
  const revision =
    message.kind === 'delta'
      ? message.revision
      : await logicalRevision(message, message.state);
  if (revision !== message.revision) {
    throw codedError('EPROTOCOL', 'Record revision mismatch');
  }
  signal?.throwIfAborted();
  const grant = {
    ...access,
    ownerSignal: access.signal,
    signal: combinedSignal(access.signal, signal),
  };
  if (message.kind === 'state' || message.kind === 'delta') {
    return receiveMutable(internals, entity, message, before, grant);
  }
  if (message.kind === 'immutable') {
    return receiveImmutable(internals, entity, message, before, grant);
  }
  if (message.kind === 'revisions') {
    let partial = false;
    try {
      const changed = await receiveRevisions(
        storage,
        internals,
        entity,
        message,
        before,
        grant,
      );
      partial = message.more;
      return changed;
    } finally {
      if (!partial) {
        incomingWalks.get(storage)?.delete(grant.ownerSignal);
      }
    }
  }
  throw codedError('EPROTOCOL', 'Unknown record message');
};

// Application validators run outside the record owner. Immutable-node staging
// and final publication each fence the authorized snapshot under that owner.
const validatingWalks = new WeakSet();
const staleImport = Symbol('retry import');
const prepareImport = async (storage, message, access, signal) => {
  const internals = storage[SYNC_STORAGE];
  const external = access.hasValidator !== false;
  const generation =
    external || message.proof
      ? await internals.observe(internals.sequence)
      : null;
  await internals.verifyProof(message);
  if (!external) {
    return internals.write(() => {
      if (generation !== null && generation !== internals.sequence()) {
        throw staleImport;
      }
      return receiveWith(storage, internals, message, access, signal);
    });
  }
  const guard = (lock, operation) =>
    lock(() => {
      signal?.throwIfAborted();
      access.signal.throwIfAborted();
      if (internals.sequence() !== generation) {
        throw staleImport;
      }
      return operation();
    });
  const records = {};
  for (const name of [
    'read',
    'readNode',
    'boundaries',
    'loadNodes',
    'writeNode',
  ]) {
    const lock = name === 'writeNode' ? internals.write : internals.observe;
    records[name] = (...args) =>
      guard(lock, () => internals.records[name](...args));
  }
  const prepared = {
    ...internals,
    records,
    commit: (...args) =>
      guard(internals.write, () => internals.commit(...args)),
  };
  const validationAccess = {
    ...access,
    validate(meta, data, previous) {
      const header = publicMeta(message);
      header.deleted = meta.deleted;
      header.schema = meta.schema ?? message.schema;
      return access.validate(
        copyJson(header),
        copyJson(data ?? null),
        copyJson(previous ?? null),
      );
    },
  };
  const history = message.kind === 'revisions';
  if (history && validatingWalks.has(access.signal)) {
    throw codedError('ECONFLICT', 'Concurrent revision import');
  }
  if (history) validatingWalks.add(access.signal);
  try {
    const changed = await receiveWith(
      storage,
      prepared,
      message,
      validationAccess,
      signal,
    );
    if (!changed) await guard(internals.observe, () => {});
    return changed;
  } finally {
    if (history) validatingWalks.delete(access.signal);
  }
};

const receiveRecord = async (storage, message, access, signal) => {
  checkIncoming(storage, message, null);
  for (let attempt = 0; attempt < 8; attempt++) {
    signal?.throwIfAborted();
    access.signal.throwIfAborted();
    try {
      return await prepareImport(storage, message, access, signal);
    } catch (error) {
      if (error !== staleImport) throw error;
    }
  }
  throw codedError('ECONFLICT', 'Permissions changed throughout import');
};

const importPage = async (storage, records, options) => {
  const { access } = options;
  if (!access) throw accessDenied();
  const selects = selectionMatcher(checkSelection(options.selection));
  const signal = combinedSignal(access.signal, options.signal);
  if (!Array.isArray(records) || records.length > PAGE_LIMIT) {
    throw codedError('ELIMIT', 'Invalid record page');
  }
  for (const record of records) {
    signal.throwIfAborted();
    if (!selects(record)) throw accessDenied();
    await receiveRecord(storage, record, access, signal);
  }
  return true;
};

// Server role: one Metacom unit for record and binary exchange

const registerStorage = (host, storage, options = {}) => {
  const permissions = options.permissions;
  if (!permissions) throw new TypeError('Permissions are required');
  const unit = options.unit ?? SYNC_UNIT;
  const clients = new Map();

  const wake = (client) => {
    Promise.resolve()
      .then(() => client.emit(`${unit}/change`, {}))
      .catch(() => {});
  };
  const watch = (client, access) => {
    if (clients.has(access.token)) return;
    const forget = () => {
      clients.delete(access.token);
      wake(client);
    };
    access.signal.addEventListener('abort', forget, { once: true });
    clients.set(access.token, { client, access, forget });
  };

  const invoke = async (method, args, context, releasing) => {
    const access = permissions.use(args?.token, context);
    access.signal.throwIfAborted();
    const result = await method(args ?? {}, context, access);
    if (!releasing) access.signal.throwIfAborted();
    return result;
  };

  // Expected failures are returned with a status, unexpected ones are thrown
  const route =
    (method, releasing = false) =>
    async (args, context) => {
      try {
        return await invoke(method, args, context, releasing);
      } catch (error) {
        const status = REMOTE_STATUS[error?.code];
        if (status === undefined) throw error;
        return codedError(status, error.message);
      }
    };

  const notify = (event) => {
    if (
      event.sync === 'local' ||
      storage.entity(event.entity).sync === 'local'
    ) {
      return;
    }
    const internal = storage[SYNC_STORAGE];
    let snapshot = null;
    for (const { client, access } of clients.values()) {
      if (access.needsData) {
        snapshot ??= exportSnapshot(internal, event.id, null, access);
        snapshot
          .then((shared) => canReadSnapshot(internal, shared, access))
          .then((allowed) => {
            if (allowed) wake(client);
          })
          .catch(() => {});
        continue;
      }
      if (access.permit('read', event)) wake(client);
    }
  };
  const binary = storage.binary;

  const contractRoutes = {};
  if (typeof options.authorizeContract === 'function') {
    for (const name of ['invokeContract', 'contractEvidence']) {
      contractRoutes[name] = route(async ({ envelope }, context, access) => {
        const tag = [unit, name, access.token];
        try {
          const request = await decodeMessage(
            access.cipher,
            [...tag, 'request'],
            envelope,
          );
          const result = await remoteContract(
            storage,
            name,
            request,
            options.authorizeContract,
            context,
            access,
          );
          access.signal.throwIfAborted();
          return encodeMessage(access.cipher, [...tag, 'reply'], result);
        } catch (error) {
          const code = REMOTE_STATUS[error.code] ? error.code : 'ECONTRACT';
          throw codedError(code, 'Contract request did not complete');
        }
      });
    }
  }
  const binaryRoutes = {
    release: route(
      (_args, _context, access) => permissions.revoke(access.token),
      true,
    ),
    manifest: route(async ({ reference }, context, access) => {
      const ref = binaryReferenceOf(reference);
      await access.binary('read', ref);
      return binary.manifest(ref);
    }),
    prepare: route(async ({ reference, manifest }, context, access) => {
      const ref = binaryReferenceOf(reference);
      await access.binary('write', ref);
      if (manifest?.digest !== ref.digest || manifest.size !== ref.size) {
        throw codedError('EPROTOCOL', 'Manifest does not match reference');
      }
      if (await binary.has(ref)) return [];
      return withTransfer(binary, ref, manifest, async (draft) => {
        const missing = missingRanges(await draft.progress());
        return splitRanges(missing, manifest.chunkSize);
      });
    }),
    readRange: route(async (args, context, access) => {
      const ref = binaryReferenceOf(args.reference);
      const { offset, length } = transferRangeOf(args.offset, args.length);
      await access.binary('read', ref);
      const bytes = await readSealed(binary, ref, offset, length);
      await access.binary('read', ref);
      const context2 = rangeContext(unit, 'download', ref, offset, length);
      const payload = access.cipher
        ? await sealBytes(access.cipher, bytes, context2)
        : bytes;
      access.signal.throwIfAborted();
      const stream = streamsOf(context).createStream(
        ref.digest,
        payload.byteLength,
        args.streamId,
      );
      sendBytes(stream, payload, access.signal).catch(() => {});
      return { length: payload.byteLength };
    }),
    writeRange: route(async (args, context, access) => {
      const ref = binaryReferenceOf(args.reference);
      const { offset, length } = transferRangeOf(args.offset, args.length);
      await access.binary('write', ref);
      const size = args.size ?? length;
      if (size !== length + (access.cipher ? CRYPTO_FRAME_OVERHEAD : 0)) {
        throw codedError('EPROTOCOL', 'Invalid packet length');
      }
      const readable = streamsOf(context).getStream(args.streamId);
      const packet = await receiveBytes(readable, size, access.signal);
      const context2 = rangeContext(unit, 'upload', ref, offset, length);
      const bytes = access.cipher
        ? await openBytes(access.cipher, packet, context2)
        : packet;
      if (bytes.byteLength !== length) {
        throw codedError('EPROTOCOL', 'Range size');
      }
      await access.binary('write', ref);
      const signal = access.signal;
      return withTransfer(binary, ref, undefined, async (draft) => {
        await binary.receive(draft, offset, bytes, { signal });
        return true;
      });
    }),
    finish: route(async ({ reference }, context, access) => {
      const ref = binaryReferenceOf(reference);
      await access.binary('write', ref);
      const signal = access.signal;
      const authorize = async (sealed, read) => {
        await access.binary('write', sealed);
        const allowed = access.verifyBinary
          ? await access.verifyBinary(sealed, read)
          : await options.publishBinary?.(sealed, context, read);
        if (
          (access.verifyBinary || options.publishBinary) &&
          allowed !== true
        ) {
          throw accessDenied();
        }
        await access.binary('write', sealed);
      };
      const published = access.publishedBinary;
      if (await binary.has(ref)) {
        const reader = await binary.openSealed(ref);
        try {
          const sealed = { ...ref, size: reader.size };
          await authorize(sealed, (offset, length) =>
            reader.read(offset, length),
          );
          await published?.(sealed);
          return sealed;
        } finally {
          await reader.close();
        }
      }
      return withTransfer(binary, ref, undefined, (draft) =>
        draft.seal({ signal, authorize, published }),
      );
    }),
  };
  if (options.binaryOnly) {
    host.register(unit, binaryRoutes);
  } else {
    storage.on('change', notify);
    host.register(unit, {
      ...binaryRoutes,
      ...contractRoutes,
      boundary: route(async (args, context, access) => {
        watch(clientOf(context), access);
        const internals = storage[SYNC_STORAGE];
        const cursor = await internals.journal.cursor();
        const showAnchor = access.permit('read', anchorResource());
        const anchor =
          showAnchor && storage.checkpoints
            ? await storage.checkpoints.latest()
            : null;
        const evidence =
          anchor && args?.since
            ? await storage.checkpoints.continuity(args.since, anchor)
            : [];
        return { replica: storage.replica, ...cursor, anchor, evidence };
      }),
      confirmed: route(({ id, revision, heads }, context, access) =>
        heads === true
          ? knownRevisionHeads(storage, id, access)
          : currentRead(storage, id, revision, access),
      ),
      exportPage: route(
        async (
          { cursor, selection, limit, snapshots, negotiate, known },
          context,
          access,
        ) => {
          const page = await exportPage(storage, cursor, {
            access,
            selection,
            limit,
            snapshots,
            negotiate,
            known,
          });
          return encodeMessage(
            access.cipher,
            [unit, 'pull', access.token],
            page,
          );
        },
      ),
      importPage: route(async ({ envelope }, context, access) => {
        const records = await decodeMessage(
          access.cipher,
          [unit, 'push', access.token],
          envelope,
        );
        await importPage(storage, records, { access });
        const internal = storage[SYNC_STORAGE];
        const ack = await internal.observe(() => internal.journal.cursor());
        return encodeMessage(access.cipher, [unit, 'ack', access.token], ack);
      }),
      anchor: route(async ({ commitment, evidence }, context, access) => {
        const points = storage.checkpoints;
        if (!points) throw codedError('ENOANCHOR', 'Anchoring is off');
        access.assert('write', anchorResource());
        const issuer = await options.resolveCheckpointKey?.(
          commitment,
          context,
        );
        if (!issuer?.publicKey || !isUuid(issuer.chain) || !issuer.signer) {
          throw accessDenied();
        }
        const accepted = await points.admit(commitment, {
          ...issuer,
          evidence,
          signal: access.signal,
        });
        let proof = await points.receipt(accepted.hash);
        if (!proof && accepted.period.end <= Date.now()) {
          access.signal.throwIfAborted();
          await storage.seal();
          proof = await points.receipt(accepted.hash);
        }
        return { ...accepted, proof };
      }),
    });
  }

  return {
    unit,
    close() {
      if (!options.binaryOnly) storage.off('change', notify);
      for (const { access, forget } of clients.values()) {
        access.signal.removeEventListener('abort', forget);
      }
      clients.clear();
    },
  };
};

// Client role: a session over one Metacom connection

const peerFile = async (name) =>
  `${(await digest('gs:index:1', name)).slice(0, 40)}.json`;

class SyncSession {
  #storage = null;
  #connection = null;
  #remote = null;
  #options = null;
  #controller = new AbortController();
  #signal = null;
  #running = new Set();
  #cycleTask = null;
  #closed = null;
  #ownsGrant = false;
  #state = null;
  #file = '';
  #selection = null;
  #selects = null;
  #unit = SYNC_UNIT;
  #onLocal = null;
  #onRemote = null;
  #onClose = null;
  #onClosed = null;
  #timer = null;
  #isDirty = false;
  status = 'attaching';
  reason = '';

  constructor(storage, connection, options, onClosed = null) {
    this.#storage = storage;
    this.#connection = connection;
    this.#options = options;
    this.#unit = options.unit ?? SYNC_UNIT;
    this.#onClosed = onClosed;
    this.#selection = checkSelection(options.selection ?? {});
    this.#selects = selectionMatcher(this.#selection);
    if (!options.access?.assert || !options.access.signal) throw accessDenied();
    if (
      options.verifyAnchor &&
      !options.compareAnchor &&
      !options.checkpointKey
    ) {
      throw new TypeError(
        'verifyAnchor requires compareAnchor or checkpointKey',
      );
    }
    this.#signal = combinedSignal(
      this.#controller.signal,
      options.access.signal,
    );
    this.#signal.throwIfAborted();
  }

  get signal() {
    return this.#signal;
  }

  #call(method, params = {}) {
    this.signal.throwIfAborted();
    const token = this.#options.token;
    return untilAborted(
      this.#remote[method]({ ...params, token }),
      this.signal,
    );
  }

  async #loadState() {
    const name = this.#options.peer ?? this.#connection.url ?? 'uplink';
    this.#file = await peerFile([
      String(name),
      this.#selection,
      this.#options.policyId ?? null,
    ]);
    const files = this.#storage[SYNC_STORAGE].files;
    const text = await files.read(SYNC_FOLDER, this.#file);
    this.#state = text
      ? JSON.parse(text)
      : { replica: '', pull: null, push: null, anchor: null };
  }

  async #saveState(signal) {
    const files = this.#storage[SYNC_STORAGE].files;
    await files.write(SYNC_FOLDER, this.#file, JSON.stringify(this.#state), {
      signal,
    });
  }

  async #bindUnit() {
    const unit = this.#unit;
    if (!this.#connection.api?.[unit]) await this.#connection.load(unit);
    this.#remote = this.#connection.api[unit];
    if (!this.#remote) {
      throw codedError('EPROTOCOL', `Remote has no ${unit} unit`);
    }
  }

  async startBinary() {
    await this.#bindUnit();
    this.signal.throwIfAborted();
    this.#onClose = () =>
      this.#controller.abort(codedError('EDETACHED', 'Connection closed'));
    this.#connection.on?.('close', this.#onClose);
    this.status = 'active';
  }

  async start() {
    this.#ownsGrant = true;
    await this.#bindUnit();
    await this.#loadState();
    const boundary = await this.#call('boundary', {
      since: this.#state.anchor ?? null,
    });
    const verdict = await this.#trust(boundary);
    if (verdict !== 'ok') return this.#suspend(verdict);
    this.signal.throwIfAborted();
    this.status = 'active';
    this.#listen();
    if (this.#options.mode !== 'manual') await this.run();
    return this;
  }

  // Reconcile + manual recovery (plan 14.2): reset is not deletion
  async #trust(boundary) {
    if (
      !isUuid(boundary?.replica) ||
      !isUuid(boundary.epoch) ||
      !Number.isSafeInteger(boundary.seq) ||
      boundary.seq < 0
    ) {
      throw codedError('EPROTOCOL', 'Invalid remote boundary');
    }
    const verify = this.#options.verify;
    const isVerified = verify ? await verify(boundary) : true;
    if (!isVerified) return 'identity';
    const state = this.#state;
    // A restored copy can retain its replica and journal epoch. Include the
    // high-water mark from outbound acknowledgements for push-only sessions.
    const remote = state.remote ?? state.pull;
    const reset =
      state.replica &&
      (state.replica !== boundary.replica ||
        (remote?.epoch &&
          (remote.epoch !== boundary.epoch || remote.seq > boundary.seq)) ||
        (state.pull?.epoch === boundary.epoch &&
          state.pull.seq > boundary.seq));

    const compare =
      this.#options.compareAnchor ??
      (this.#options.checkpointKey
        ? (a, b, evidence) =>
            compareAnchor(a, b, {
              publicKey: this.#options.checkpointKey,
              evidence,
            })
        : null);
    // An anchor is kept only when later anchors can be compared with it
    if (boundary.anchor && !compare) return 'unverified';
    if (boundary.anchor && (!state.anchor || this.#options.verifyAnchor)) {
      const trusted = await this.#options.verifyAnchor?.(boundary.anchor);
      if (!trusted) return 'unverified';
    }
    if (state.anchor && boundary.anchor && compare) {
      const relation = await compare(
        state.anchor,
        boundary.anchor,
        boundary.evidence ?? [],
      );
      if (relation === 'conflict' || relation === 'rollback') {
        return 'integrity';
      }
      if (relation !== 'same' && relation !== 'extends') return 'unverified';
    }
    if (state.anchor && (!boundary.anchor || !compare)) return 'unverified';
    this.signal.throwIfAborted();
    if (reset) {
      if (!verify) return 'identity';
      if (this.#options.allowReset === false) return 'reset';
      state.pull = null;
      state.push = null;
      this.#storage[SYNC_STORAGE].emit('reset', { replica: boundary.replica });
    }
    const changed =
      state.replica !== boundary.replica ||
      state.anchor?.signature !== boundary.anchor?.signature;
    state.replica = boundary.replica;
    state.remote = { epoch: boundary.epoch, seq: boundary.seq };
    if (boundary.anchor) state.anchor = boundary.anchor;
    if (changed || reset) await this.#saveState(this.signal);
    return 'ok';
  }

  #suspend(reason) {
    if (this.status === 'suspended' || this.#closed) return this;
    this.status = 'suspended';
    this.reason = reason;
    this.#controller.abort(
      codedError('ESUSPENDED', `Synchronization ${reason}`),
    );
    return this;
  }

  #listen() {
    const interval = this.#options.interval ?? 0;
    this.#onLocal = (event) => {
      if (event.origin === 'remote' || event.sync === 'local') return;
      this.schedule();
    };
    this.#onRemote = () => this.schedule();
    this.#onClose = () => this.#suspend('disconnected');
    this.#connection.on?.('close', this.#onClose);
    if (this.#options.mode === 'manual') return;
    this.#storage.on('change', this.#onLocal);
    this.#remote.on?.('change', this.#onRemote);
    if (interval > 0) {
      this.#timer = setInterval(() => this.schedule(), interval);
    }
  }

  schedule() {
    if (this.status !== 'active') return;
    if (this.#cycleTask) {
      this.#isDirty = true;
      return;
    }
    this.run().catch((error) =>
      this.#storage[SYNC_STORAGE].emit?.('error', error),
    );
  }

  run() {
    if (this.#cycleTask) {
      this.#isDirty = true;
      return this.#cycleTask;
    }
    const drain = async () => {
      do {
        this.#isDirty = false;
        await this.#cycle();
      } while (this.#isDirty && this.status === 'active');
    };
    const task = drain().finally(() => {
      this.#running.delete(task);
      this.#cycleTask = null;
    });
    this.#running.add(task);
    this.#cycleTask = task;
    return task;
  }

  async #cycle() {
    this.signal.throwIfAborted();
    const boundary = await this.#call('boundary', {
      since: this.#state.anchor ?? null,
    });
    const verdict = await this.#trust(boundary);
    if (verdict !== 'ok') {
      this.#suspend(verdict);
      return;
    }
    const internals = this.#storage[SYNC_STORAGE];
    const eviction = await internals.observe(internals.eviction);
    if (eviction !== (this.#state.eviction ?? 0)) this.#state.pull = null;
    this.#state.eviction = eviction;
    if (this.#options.direction !== 'push') await this.#pull();
    if (this.#options.direction !== 'pull') await this.#push();
    this.signal.throwIfAborted();
    await this.#saveState(this.signal);
  }

  async #pull() {
    const { key, token, access } = this.#options;
    const unit = this.#unit;
    let known;
    do {
      const encoded = await this.#call('exportPage', {
        cursor: this.#state.pull,
        selection: this.#selection,
        snapshots: access.needsData,
        negotiate: true,
        known: known ?? null,
      });
      const page = await decodeMessage(key, [unit, 'pull', token], encoded);
      await importPage(this.#storage, page.records, {
        access,
        selection: this.#selection,
        signal: this.signal,
      });
      known = page.need
        ? {
            id: page.need,
            heads: await knownRevisionHeads(this.#storage, page.need, access),
          }
        : null;
      this.#state.pull = page.cursor;
      if (!page.more) return;
      await this.#saveState(this.signal);
    } while (!this.signal.aborted);
    this.signal.throwIfAborted();
  }

  async #push() {
    const { key, token, access } = this.#options;
    const unit = this.#unit;
    let known;
    do {
      const page = await exportPage(this.#storage, this.#state.push, {
        access,
        selection: this.#selection,
        negotiate: true,
        known,
      });
      if (page.records.length) {
        const envelope = await encodeMessage(
          key,
          [unit, 'push', token],
          page.records,
        );
        const response = await this.#call('importPage', { envelope });
        const ack = await decodeMessage(key, [unit, 'ack', token], response);
        const { remote } = this.#state;
        if (
          !Number.isSafeInteger(ack?.seq) ||
          ack.seq < remote.seq ||
          ack.epoch !== remote.epoch
        ) {
          throw codedError('EPROTOCOL', 'Remote publication boundary changed');
        }
        this.#state.remote = ack;
      }
      known = page.need
        ? {
            id: page.need,
            heads: await this.#call('confirmed', {
              id: page.need,
              heads: true,
            }),
          }
        : null;
      this.#state.push = page.cursor;
      if (!page.more) return;
      await this.#saveState(this.signal);
    } while (!this.signal.aborted);
    this.signal.throwIfAborted();
  }

  async confirmed(meta) {
    const { id, revision } = meta;
    if (!isUuid(id) || !isDigest(revision) || !this.#selects(meta)) {
      return false;
    }
    const confirmed = await this.#call('confirmed', { id, revision });
    return confirmed === true;
  }

  #transfer(task) {
    this.#running.add(task);
    return task.finally(() => this.#running.delete(task));
  }

  contract(method, request) {
    return this.#transfer(this.#contractCall(method, request));
  }

  async #contractCall(method, request) {
    if (this.status !== 'active') {
      throw codedError('EDETACHED', 'Inactive uplink');
    }
    if (typeof this.#remote?.[method] !== 'function') throw accessDenied();
    const { token, key, access } = this.#options;
    const unit = this.#unit;
    access.signal.throwIfAborted();
    const tag = [unit, method, token];
    const envelope = await encodeMessage(key, [...tag, 'request'], request);
    const result = await this.#call(method, { envelope });
    access.signal.throwIfAborted();
    return decodeMessage(key, [...tag, 'reply'], result);
  }

  anchor() {
    const issuer = this.#options.anchorIssuer;
    if (!issuer?.publicKey || !isUuid(issuer.chain) || !issuer.signer) {
      return Promise.reject(accessDenied());
    }
    this.#options.access.assert('read', anchorResource());
    return this.#transfer(this.#submitAnchor(issuer));
  }

  async #submitAnchor(issuer) {
    const storage = this.#storage;
    const points = storage.checkpoints;
    if (!points) throw codedError('ENOANCHOR', 'Anchoring is off');
    await storage.seal();
    const peer = this.#options.peer ?? this.#connection.url;
    const publicBytes = await crypto.subtle.exportKey('spki', issuer.publicKey);
    const identity = [
      String(peer),
      issuer.chain,
      issuer.signer,
      cryptoBase64Url(publicBytes),
    ];
    const key = await digest('gs:anchor-delivery:1', identity);
    const folder = `${SYNC_FOLDER}/anchors/${key}`;
    const files = storage[SYNC_STORAGE].files;
    const { signal } = this;
    // Only this peer's delivery queue is locked while the RPC is in flight.
    return files.lock(`anchor:${key}`, 'exclusive', async () => {
      signal.throwIfAborted();
      const text = await files.read(folder, 'delivery.json');
      const prior = text ? JSON.parse(text) : {};
      const commitment = await (prior.pending ?? points.next(prior.after));
      if (!commitment) return null;
      if (!prior.pending) {
        const pending = { ...prior, pending: commitment };
        await files.write(folder, 'delivery.json', canonical(pending), {
          signal,
        });
      }
      const evidence = prior.latest
        ? await points.continuity(prior.latest, commitment)
        : [];
      const result = await this.#call('anchor', { commitment, evidence });
      const hash = await hashCheckpoint(commitment);
      if (result?.accepted !== true || result.hash !== hash) {
        throw codedError('EPROTOCOL', 'Unexpected checkpoint acceptance');
      }
      if (result.proof === null) return result;
      const proof = result.proof;
      const top = proof?.steps?.at(-1)?.checkpoint;
      const resolve = (signer) =>
        signer === issuer.signer ? issuer.publicKey : null;
      const matches =
        top?.chain === issuer.chain && top.signer === issuer.signer;
      const included = matches
        ? await verifyReceipt(commitment, proof, top, resolve)
        : false;
      if (!included) {
        throw codedError('EPROTOCOL', 'Invalid checkpoint inclusion receipt');
      }
      const first = proof.steps[0].checkpoint;
      if (
        first.start !== result.period?.start ||
        first.end !== result.period?.end ||
        first.level !== result.period?.level
      ) {
        throw codedError('EPROTOCOL', 'Checkpoint receipt period mismatch');
      }
      const slot = `${first.level}-${first.start}.json`;
      const anchored = await hashCheckpoint(first);
      const known = await files.read(`${folder}/roots`, slot);
      if (known && known !== anchored) {
        throw codedError('EPROTOCOL', 'Conflicting parent epoch');
      }
      signal.throwIfAborted();
      if (!known) {
        await files.write(`${folder}/roots`, slot, anchored, { signal });
      }
      await files.write(
        `${folder}/${hash.slice(0, 2)}`,
        `${hash}.json`,
        canonical({ commitment, proof }),
        { signal },
      );
      await files.write(
        folder,
        'delivery.json',
        canonical({ after: commitment.end, latest: commitment }),
        { signal },
      );
      return result;
    });
  }

  download(reference, options) {
    return this.#transfer(this.#download(reference, options));
  }

  async #download(reference, options = {}) {
    this.signal.throwIfAborted();
    const ref = binaryReferenceOf(reference);
    const local = localBinaryRef(ref, options.destination);
    await this.#options.access.binary('write', local);
    const signal = combinedSignal(this.signal, options.signal);
    signal.throwIfAborted();
    const { files } = this.#storage[SYNC_STORAGE];
    const key = `sync:download:${local.namespace}:${local.digest}`;
    return files.lock(
      key,
      'exclusive',
      () => this.#downloadInto(ref, local, options, signal),
      { signal },
    );
  }

  async #downloadInto(ref, local, options, signal) {
    signal.throwIfAborted();
    await this.#options.access.binary('write', local);
    const binary = this.#storage.binary;
    let reader;
    try {
      reader = await binary.openSealed(local);
    } catch (error) {
      if (error.code !== 'BINARY_MISSING') throw error;
    }
    if (reader) {
      try {
        const found = { ...local, size: reader.size };
        signal.throwIfAborted();
        await options.published?.(found);
        return found;
      } finally {
        await reader.close();
      }
    }
    const manifest = await untilAborted(
      this.#call('manifest', { reference: ref }),
      signal,
    );
    if (
      manifest.digest !== ref.digest ||
      (ref.size !== undefined && manifest.size !== ref.size)
    ) {
      throw codedError('EPROTOCOL', 'Remote manifest mismatch');
    }
    const download = async (draft) => {
      const missing = missingRanges(await draft.progress());
      const parts = splitRanges(missing, manifest.chunkSize);
      await mapConcurrent(parts, TRANSFER_CONCURRENCY, async (range) => {
        const length = range[1] - range[0];
        const bytes = await this.#readRange(ref, range[0], length, signal);
        await binary.receive(draft, range[0], bytes, { signal });
      });
      return draft.seal({
        signal,
        authorize: () => this.#options.access.binary('write', local),
        published: options.published,
      });
    };
    return withTransfer(
      binary,
      local,
      manifest,
      download,
      options.retainPartial,
    );
  }

  upload(reference, options) {
    return this.#transfer(this.#upload(reference, options));
  }

  async #upload(reference, options = {}) {
    this.signal.throwIfAborted();
    const ref = binaryReferenceOf(reference);
    const binary = this.#storage.binary;
    const signal = combinedSignal(this.signal, options.signal);
    const local = localBinaryRef(ref, options.source);
    await this.#options.access.binary('read', local);
    const manifest = await binary.manifest(local);
    const remote = { ...ref, size: manifest.size };
    const params = { reference: remote, manifest };
    const parts = await untilAborted(this.#call('prepare', params), signal);
    if (
      !Array.isArray(parts) ||
      parts.some(
        (range) =>
          !Array.isArray(range) ||
          range.length !== 2 ||
          !Number.isSafeInteger(range[0]) ||
          !Number.isSafeInteger(range[1]) ||
          range[0] < 0 ||
          range[1] <= range[0] ||
          range[1] > manifest.size ||
          range[1] - range[0] > manifest.chunkSize,
      )
    ) {
      throw codedError('EPROTOCOL', 'Invalid requested binary ranges');
    }
    // One reader holds the body for the whole upload: removal reports busy
    const reader = await binary.openSealed(local);
    try {
      await mapConcurrent(parts, TRANSFER_CONCURRENCY, async (range) => {
        const length = range[1] - range[0];
        await this.#options.access.binary('read', local);
        const bytes = await reader.read(range[0], length);
        await this.#writeRange(remote, range[0], bytes, signal);
      });
    } finally {
      await reader.close();
    }
    signal.throwIfAborted();
    return untilAborted(this.#call('finish', { reference: remote }), signal);
  }

  async #readRange(ref, offset, length, signal) {
    const unit = this.#unit;
    const { key } = this.#options;
    const readable = this.#connection.createReadable();
    const params = { reference: ref, offset, length, streamId: readable.id };
    const request = this.#call('readRange', params);
    let packet;
    try {
      const response = await untilAborted(request, signal);
      if (response.length !== length + (key ? CRYPTO_FRAME_OVERHEAD : 0)) {
        throw codedError('EPROTOCOL', 'Invalid range length');
      }
      packet = await receiveBytes(readable, response.length, signal);
    } catch (error) {
      await Promise.resolve(readable.terminate()).catch(() => {});
      throw error;
    }
    if (!key) return packet;
    const context = rangeContext(unit, 'download', ref, offset, length);
    return openBytes(key, packet, context);
  }

  async #writeRange(ref, offset, bytes, signal) {
    const unit = this.#unit;
    const { key } = this.#options;
    const length = bytes.byteLength;
    const context = rangeContext(unit, 'upload', ref, offset, length);
    const payload = key ? await sealBytes(key, bytes, context) : bytes;
    const stream = this.#connection.createStream(
      ref.digest,
      payload.byteLength,
    );
    const params = {
      reference: ref,
      offset,
      length,
      size: payload.byteLength,
      streamId: stream.id,
    };
    await Promise.all([
      this.#call('writeRange', params),
      sendBytes(stream, payload, signal),
    ]);
  }

  // Event-based handoff: no callback of this session commits after close
  close() {
    return (this.#closed ??= this.#close());
  }

  async #close() {
    this.status = 'closing';
    this.#controller.abort(codedError('EDETACHED', 'Synchronization detached'));
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = null;
    if (this.#onLocal) this.#storage.off('change', this.#onLocal);
    if (this.#onRemote) this.#remote?.off?.('change', this.#onRemote);
    if (this.#onClose) this.#connection.off?.('close', this.#onClose);
    const closing = Array.from(this.#running);
    if (this.#ownsGrant && this.#connection.active && this.#remote?.release) {
      const timeout = AbortSignal.timeout(2000);
      const token = this.#options.token;
      closing.push(untilAborted(this.#remote.release({ token }), timeout));
    }
    await Promise.allSettled(closing);
    this.status = 'detached';
    this.#onClosed?.(this);
  }

  async recover(options = {}) {
    const reasons = ['identity', 'reset', 'unverified', 'integrity'];
    if (
      this.status !== 'suspended' ||
      !reasons.includes(this.reason) ||
      options.approve !== true
    ) {
      throw codedError('ETRUST', 'Recovery needs approval');
    }
    if (['unverified', 'integrity'].includes(this.reason)) {
      const verified = options.anchor
        ? await this.#options.verifyRecovery?.(this.#state.anchor, options)
        : false;
      if (!verified) {
        throw accessDenied();
      }
    }
    const signal = this.#options.access.signal;
    signal.throwIfAborted();
    if (this.status !== 'suspended' || this.#closed) {
      throw codedError('EDETACHED', 'Recovery session changed');
    }
    const previous = this.#state.anchor;
    this.#state.anchor = options.anchor ?? null;
    this.#state.remote = null;
    if (previous) {
      const history = this.#state.previousAnchors ?? [];
      this.#state.previousAnchors = history.concat(previous);
    }
    this.#state.pull = null;
    this.#state.push = null;
    if (options.replica) this.#state.replica = options.replica;
    await this.#transfer(this.#saveState(signal));
  }
}

class Synchronization {
  #storage = null;
  #session = null;
  #lease = null;
  #release = null;
  #retiring = null;
  #peers = new Set();

  constructor(storage) {
    this.#storage = storage;
  }

  get state() {
    const session = this.#session;
    if (!session) return { status: 'detached', reason: '' };
    return { status: session.status, reason: session.reason };
  }

  // Exactly one uplink per replica; duplicate attach is rejected
  async attach(connection, options = {}) {
    if (this.#lease || this.#retiring) {
      throw codedError('EATTACHED', 'Uplink already owned or retiring');
    }
    const session = new SyncSession(this.#storage, connection, options);
    const started = Promise.withResolvers();
    const release = Promise.withResolvers();
    this.#release = release.resolve;
    this.#session = session;
    this.#lease = this.#storage[SYNC_STORAGE].files
      .tryLock('uplink', async (held) => {
        if (!held) {
          throw codedError('EATTACHED', 'Another context owns the uplink');
        }
        try {
          await session.start();
          started.resolve(this.state);
          await release.promise;
        } finally {
          await session.close();
        }
      })
      .finally(() => {
        this.#lease = null;
        this.#release = null;
        this.#session = null;
      });
    this.#lease.catch(started.reject);
    return started.promise;
  }

  detach() {
    if (this.#retiring) return this.#retiring;
    const retire = async () => {
      const lease = this.#lease;
      this.#release?.();
      const peers = Array.from(this.#peers);
      this.#peers.clear();
      await Promise.all([
        this.#session?.close(),
        ...peers.map((peer) => peer.close()),
      ]);
      await lease?.catch(() => {});
    };
    this.#retiring = retire().finally(() => {
      this.#retiring = null;
    });
    return this.#retiring;
  }

  async switch(connection, options = {}) {
    await this.detach();
    return this.attach(connection, options);
  }

  sync() {
    if (!this.#session || this.#session.status !== 'active') {
      return Promise.reject(codedError('EDETACHED', 'No active uplink'));
    }
    return this.#session.run();
  }

  async recover(options = {}) {
    const session = this.#session;
    if (!session) throw codedError('EDETACHED', 'No uplink to recover');
    await session.recover(options);
  }

  // Direct authenticated peers are exchange transports, not extra uplinks.
  // A peer leaves the set when it closes; a lost connection closes it.
  // A peer suspended for trust stays until it is recovered or closed.
  async exchange(connection, options = {}) {
    let lost = null;
    const forget = (peer) => {
      this.#peers.delete(peer);
      if (lost) connection.off?.('close', lost);
    };
    const session = new SyncSession(this.#storage, connection, options, forget);
    lost = () => session.close();
    this.#peers.add(session);
    try {
      await session.start();
    } catch (error) {
      await session.close();
      throw error;
    }
    connection.on?.('close', lost);
    if (connection.active === false) await lost();
    return session;
  }

  exportPage(cursor, options) {
    return exportPage(this.#storage, cursor, options);
  }

  importPage(records, options) {
    return importPage(this.#storage, records, options);
  }

  async confirmed(meta) {
    return this.#session?.status === 'active' && this.#session.confirmed(meta);
  }

  #uplink() {
    if (!this.#session) throw codedError('EDETACHED', 'No uplink');
    return this.#session;
  }

  async invokeContract(request) {
    return this.#uplink().contract('invokeContract', request);
  }

  async contractEvidence(request) {
    return this.#uplink().contract('contractEvidence', request);
  }

  async anchor() {
    return this.#uplink().anchor();
  }

  async download(reference, options) {
    if (options?.connection) {
      return this.#binaryOperation('download', reference, options);
    }
    return this.#uplink().download(reference, options);
  }

  async upload(reference, options) {
    if (options?.connection) {
      return this.#binaryOperation('upload', reference, options);
    }
    return this.#uplink().upload(reference, options);
  }

  async #binaryOperation(method, reference, options) {
    const session = new SyncSession(this.#storage, options.connection, options);
    this.#peers.add(session);
    try {
      await untilAborted(
        session.startBinary(),
        options.signal ?? session.signal,
      );
      return await session[method](reference, options);
    } finally {
      await session.close();
      this.#peers.delete(session);
    }
  }
}

module.exports = {
  SYNC_STORAGE,
  registerStorage,
  Synchronization,
};
