'use strict';

const { codedError } = require('./format.js');
const { binaryReference, binaryIdentity } = require('./binary.js');
const { isUuid, isDigest, digest, copyJson } = require('./format.js');
const { uuidFromDigest } = require('./format.js');
const { isSortedDigests, jsonCost } = require('./format.js');
const { canonical, shardOf } = require('./format.js');
const { isDelta, merge, diff } = require('./crdt.js');
const { emptyMutable, mutableData } = require('./crdt.js');
const { isKeyframe, cutOf, compareDepth } = require('./revisions.js');
const { mergeRevisions, nextHeads, memoLoad } = require('./revisions.js');
const { RevisionWalk, reverseWalk, replayStates } = require('./revisions.js');
const { REVISION_FRONTIER, invalidOrder } = require('./revisions.js');
const { sealText, openText, sealBytes, openBytes } = require('./crypto.js');
const { cryptoBase64Url } = require('./crypto.js');
const { generateKeys, CRYPTO_FRAME_OVERHEAD } = require('./crypto.js');
const { accessDenied, matchesRecord, clientOf } = require('./permissions.js');
const { remoteContract } = require('./contract.js');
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
const TRANSFER_MEMORY = 16 * 1024 * 1024;
const TRANSFER_PARTS = 16384;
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

const untilAborted = (promise, signal) =>
  new Promise((resolve, reject) => {
    const stop = () => reject(signal.reason);
    if (signal.aborted) stop();
    else signal.addEventListener('abort', stop, { once: true });
    Promise.resolve(promise)
      .then(resolve, reject)
      .finally(() => signal.removeEventListener('abort', stop));
  });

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

const localBinaryRef = (remote, value) => {
  if (!value) return remote;
  const local = binaryReference(value);
  const equal = binaryIdentity(local) === binaryIdentity(remote);
  const size = local.size ?? remote.size;
  if (!equal || (remote.size !== undefined && size !== remote.size)) {
    throw codedError('EPROTOCOL', 'Local and remote binary identities differ');
  }
  return { ...local, size };
};

const openTransfer = async (binary, ref, manifest, signal) => {
  const size = manifest?.size ?? ref.size;
  const key = [ref.hash, ref.digest, size];
  const id = uuidFromDigest(await digest('gs:binary:transfer:2', key));
  return binary.open({
    namespace: ref.namespace,
    id,
    manifest,
    existing: manifest === undefined,
    recover: manifest !== undefined,
    signal,
  });
};

const withTransfer = async (
  binary,
  ref,
  manifest,
  operation,
  { retainPartial = true, signal } = {},
) => {
  const draft = await openTransfer(binary, ref, manifest, signal);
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

const invalidRanges = () =>
  codedError('EPROTOCOL', 'Invalid requested binary ranges');

function* transferParts(ranges, chunkSize, overhead) {
  for (const [start, end] of ranges) {
    for (let offset = start; offset < end;) {
      const length = Math.min(end - offset, chunkSize - (offset % chunkSize));
      yield { offset, length, packetSize: length + overhead };
      offset += length;
    }
  }
}

const transferPlan = (ranges, manifest, cipher) => {
  if (!Array.isArray(ranges) || ranges.length > TRANSFER_PARTS) {
    throw invalidRanges();
  }
  const { size, chunkSize } = manifest;
  const overhead = cipher ? CRYPTO_FRAME_OVERHEAD : 0;
  let previous = 0;
  let length = 0;
  for (const range of ranges) {
    if (!Array.isArray(range) || range.length !== 2) throw invalidRanges();
    const [start, end] = range;
    const integers = Number.isSafeInteger(start) && Number.isSafeInteger(end);
    if (!integers || start < previous || end <= start || end > size) {
      throw invalidRanges();
    }
    const first = Math.floor(start / chunkSize);
    const last = Math.floor((end - 1) / chunkSize);
    length += end - start + (last - first + 1) * overhead;
    previous = end;
  }
  const limit = Math.max(
    1,
    Math.floor(TRANSFER_MEMORY / (chunkSize + overhead)),
  );
  const concurrency = Math.min(TRANSFER_CONCURRENCY, limit);
  return {
    parts: transferParts(ranges, chunkSize, overhead),
    length,
    concurrency,
  };
};

// Private exchanges authenticate every payload with its direction and context.
// A range packet appends its offset and length to its lane prefix.
const lanePrefix = (unit, direction, ref) => {
  const { namespace, hash, digest } = ref;
  return [unit, direction, namespace, hash, digest];
};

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

const stopStream = async (stream) => {
  try {
    await stream.terminate();
  } catch {
    // A peer may already have closed the stream.
  }
};

const makePacket = async (part, lane, signal) => {
  signal.throwIfAborted();
  const { offset, length } = part;
  const bytes = await lane.reader.read(offset, length);
  await lane.authorize();
  signal.throwIfAborted();
  const context = [...lane.prefix, offset, length];
  return lane.key ? sealBytes(lane.key, bytes, context) : bytes;
};

const writeFrames = async (stream, bytes, signal) => {
  for (let at = 0; at < bytes.byteLength; at += FRAME_BYTES) {
    signal.throwIfAborted();
    const frame = bytes.subarray(at, at + FRAME_BYTES);
    if (!stream.write(frame)) await stream.drain();
  }
};

async function* transferPackets(readable, parts, signal) {
  let { value: part } = parts.next();
  let used = 0;
  let packet = null;
  for await (const frame of readable) {
    let at = 0;
    while (at < frame.byteLength) {
      signal.throwIfAborted();
      if (!part) {
        throw codedError('EPROTOCOL', 'Transfer exceeded declared length');
      }
      const { packetSize } = part;
      const take = Math.min(frame.byteLength - at, packetSize - used);
      const piece = frame.subarray(at, at + take);
      at += take;
      if (used === 0 && take === packetSize) {
        yield { part, packet: piece };
        part = parts.next().value;
        continue;
      }
      packet ??= new Uint8Array(packetSize);
      packet.set(piece, used);
      used += take;
      if (used === packetSize) {
        yield { part, packet };
        part = parts.next().value;
        packet = null;
        used = 0;
      }
    }
  }
  if (part) {
    throw codedError('EPROTOCOL', 'Transfer ended early');
  }
}

const acceptPacket = async ({ part, packet }, lane, signal) => {
  const { offset, length } = part;
  const { key } = lane;
  const context = [...lane.prefix, offset, length];
  const bytes = key ? await openBytes(key, packet, context) : packet;
  if (bytes.byteLength !== length) {
    throw codedError('EPROTOCOL', 'Invalid range length');
  }
  signal.throwIfAborted();
  await lane.authorize();
  await lane.draft.write(bytes, offset, { signal });
};

// One plan crosses one stream: a lane with a reader sends, a lane with a draft
// receives. Up to plan.concurrency packets are prepared at once and keep their
// order. The first failure aborts the rest and terminates the stream; every
// started packet settles before the transfer does. A caller-side transfer
// resolves to the peer's reply to `request`.
const transfer = async (stream, plan, lane, outer, request) => {
  const controller = new AbortController();
  const signal = AbortSignal.any([outer, controller.signal]);
  const fail = (error) => controller.abort(error);
  const sending = lane.reader !== undefined;
  const pending = [];
  const next = async () => {
    const bytes = await pending.shift();
    if (sending) await writeFrames(stream, bytes, signal);
  };
  const pump = async () => {
    signal.throwIfAborted();
    const items = sending
      ? plan.parts
      : transferPackets(stream, plan.parts, signal);
    for await (const item of items) {
      const job = sending
        ? makePacket(item, lane, signal)
        : acceptPacket(item, lane, signal);
      job.catch(fail);
      pending.push(job);
      if (pending.length >= plan.concurrency) await next();
    }
    while (pending.length > 0) await next();
    if (sending) stream.end();
  };
  let stopping = null;
  const stop = () => {
    stopping ??= stopStream(stream);
  };
  signal.addEventListener('abort', stop, { once: true });
  try {
    signal.throwIfAborted();
    const reply = request?.(signal);
    const replied = reply?.catch(fail);
    await Promise.all([pump().catch(fail), replied]);
    await Promise.allSettled(pending);
    signal.throwIfAborted();
    return reply;
  } catch (error) {
    fail(error);
    throw error;
  } finally {
    signal.removeEventListener('abort', stop);
    if (signal.aborted) stop();
    await stopping;
  }
};

const streamsOf = (context) => {
  const hasStreams = typeof context.getStream === 'function';
  return hasStreams ? context : context.client;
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

const cursorKeys = new WeakMap();

const cursorKey = (storage) => {
  let key = cursorKeys.get(storage);
  if (!key) {
    key = generateKeys('data').then(({ secretKey }) => secretKey);
    cursorKeys.set(storage, key);
  }
  return key;
};

// A known window holds a page of depth levels, or up to 256 revisions,
// plus the depth level the exporter is at
const KNOWN_WINDOW = 256;
const MAX_KNOWN = REVISION_FRONTIER + 2 * KNOWN_WINDOW;
const MAX_REVISION_CURSOR = 512 * 1024;
const ADVERTISED = 1;
const LOCAL = 2;
const staleImport = Symbol('retry import');
const staleValidation = Symbol('retry revision validation');
const validHeads = (heads) => isSortedDigests(heads, 256);
const revisionContext = (offer, access) => [
  'revision-continuation',
  access.token,
  offer.id,
  offer.revision,
];

const revisionFence = (meta, boundaries) =>
  digest('gs:revision:continuation:1', [meta.checksum, boundaries]);

const exportRecord = async (storage, envelope, access, entry, options) => {
  const { snapshots } = options;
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
  return { ...header, kind: 'revisions' };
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
    const offered = new Set();
    let bytes = 0;
    const selects = selectionMatcher(selection);
    const isSelected = (meta) => meta.sync !== 'local' && selects(meta);
    const take = async (envelope, entry, next) => {
      const meta = envelope?.meta;
      if (meta && !offered.has(meta.id) && isSelected(meta)) {
        const message = await exportRecord(
          storage,
          envelope,
          access,
          entry,
          options,
        );
        if (message) {
          const size = jsonCost(message);
          if (records.length && bytes + size > PAGE_BUDGET) return false;
          records.push(message);
          if (message.kind === 'revisions') offered.add(meta.id);
          bytes += size;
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
        return { records, cursor: position, more: true };
      }
    }
    access.signal.throwIfAborted();
    return { records, cursor: page.cursor, more: page.more };
  });
};

// Inventory cursors can pass over UUIDs outside the grant,
// so they leave this replica sealed. A sealed cursor survives reconnects
// and is bound to its selection; after a restart the scan starts over.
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
  if (Object.hasOwn(page.cursor ?? {}, 'scan')) {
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

const revisionSnapshot = async (internal, offer, access) => {
  access.signal.throwIfAborted();
  const row = await internal.records.read(offer.id);
  if (
    row?.meta.strategy !== 'versioned' ||
    row.meta.revision !== offer.revision ||
    !isExportable(internal, row.meta, access) ||
    !access.allowHistory(row.meta)
  ) {
    throw accessDenied();
  }
  const { meta } = row;
  const boundaries = await internal.records.boundaries(meta.id);
  const fence = await revisionFence(meta, boundaries);
  const data = await readableData(internal, row, access);
  return {
    meta,
    boundaries,
    fence,
    data,
    generation: internal.sequence(),
    history: internal.history(),
  };
};

// Sends the offered history deepest first, each node once. `known` lists
// the importer's revisions from `floor` up, so a page stops above the floor
// and reports the depth it reached; `have` names bodies already stored
const readRevisionNodes = async (storage, offer, cursor, options) => {
  const { access, known = [], floor = 0, have = [] } = options;
  if (!access) throw accessDenied();
  if (
    !isUuid(offer?.id) ||
    !isDigest(offer.revision) ||
    (cursor !== null &&
      (typeof cursor !== 'string' || cursor.length > MAX_REVISION_CURSOR)) ||
    !isSortedDigests(known, MAX_KNOWN) ||
    !isSortedDigests(have, KNOWN_WINDOW) ||
    !Number.isSafeInteger(floor) ||
    floor < 0
  ) {
    throw codedError('EPROTOCOL', 'Invalid revision continuation');
  }
  const internal = storage[SYNC_STORAGE];
  const key = await cursorKey(storage);
  const context = revisionContext(offer, access);
  const continuation =
    cursor === null
      ? null
      : await openText(key, cursor, context).catch(() => null);
  if (cursor !== null && !continuation) throw accessDenied();
  const { records } = internal;
  const authorize = (snapshot) =>
    access.canRead(copyJson(snapshot.meta), copyJson(snapshot.data));
  const readPage = async (snapshot) => {
    access.signal.throwIfAborted();
    const { meta, fence, boundaries } = snapshot;
    if (continuation && continuation.fence !== fence) {
      throw codedError('ECONFLICT', 'Revision history changed');
    }
    const skip = new Set(known);
    const omit = new Set(have);
    const read = memoLoad((hash) => records.readNode(meta.id, hash, meta));
    const walk = new RevisionWalk(read, new Set(boundaries));
    const missing = () =>
      codedError('EPROTOCOL', 'Missing advertised revision');
    if (continuation) walk.restore(continuation.frontier);
    else if ((await walk.pushAll(meta.heads)).length > 0) throw missing();
    const nodes = [];
    let bytes = jsonCost([]);
    while (walk.size > 0 && nodes.length < NODE_PAGE) {
      const { hash, depth } = walk.top;
      if (skip.has(hash)) {
        walk.pop();
        continue;
      }
      if (depth < floor) break;
      const node = await read(hash);
      if (!node) throw missing();
      const body = omit.has(hash) ? null : node;
      const item = { hash, node: body, cut: cutOf(node, walk.cuts) };
      const cost = jsonCost(item) + (nodes.length ? 2 : 0);
      if (bytes + cost > PAGE_BUDGET) {
        if (nodes.length) break;
        throw codedError('ELIMIT', 'Revision node exceeds page budget');
      }
      nodes.push(item);
      bytes += cost;
      if ((await walk.next()).missing.length > 0) throw missing();
    }
    const next =
      walk.size > 0
        ? await sealText(key, { fence, frontier: walk.save() }, context)
        : null;
    access.signal.throwIfAborted();
    return { nodes, cursor: next, depth: walk.top?.depth ?? null };
  };
  if (access.hasReadFilter === false) {
    return internal.observe(async () => {
      const snapshot = await revisionSnapshot(internal, offer, access);
      const allowed = await authorize(snapshot);
      if (!allowed) throw accessDenied();
      return readPage(snapshot);
    });
  }
  for (let attempt = 0; attempt < 8; attempt++) {
    const snapshot = await internal.observe(() =>
      revisionSnapshot(internal, offer, access),
    );
    const allowed = await authorize(snapshot);
    const page = await internal.observe(() => {
      access.signal.throwIfAborted();
      if (
        internal.sequence() !== snapshot.generation ||
        internal.history() !== snapshot.history
      ) {
        return null;
      }
      if (!allowed) throw accessDenied();
      return readPage(snapshot);
    });
    if (page) return page;
  }
  throw codedError('ECONFLICT', 'Permissions require a fresh export');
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

const assertAuthority = (entity, message, before) => {
  if (
    !entity.authority ||
    !before ||
    message.revision === before.meta.revision
  ) {
    return;
  }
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
};

// Receives an offered history as the exporter walks it: deepest first and
// each node once. Only the frontier of requested parents, a window of known
// local revisions and the last received node stay in memory
class RevisionImport {
  constructor(internal, context) {
    Object.assign(this, context);
    this.internal = internal;
    const { id, heads } = this.message;
    const { records } = internal;
    this.previous = this.before?.meta.heads ?? [];
    // Inside a storage lock, and through the read lock otherwise
    this.load = memoLoad((hash) => records.readNode(id, hash, this.message));
    this.read = (hash) =>
      internal.observe(() => {
        this.signal.throwIfAborted();
        return this.load(hash);
      });
    this.local = new RevisionWalk(this.load, this.oldCuts);
    this.known = new Map();
    this.floor = 0;
    this.frontier = new Map(heads.map((hash) => [hash, Infinity]));
    this.last = null;
    this.cuts = new Set();
    this.received = false;
  }

  get done() {
    return this.frontier.size === 0;
  }

  guard(lock, operation) {
    return lock(async () => {
      this.signal.throwIfAborted();
      const { id } = this.message;
      const { records } = this.internal;
      const row = await records.read(id);
      const cuts = await records.boundaries(id);
      if (
        this.before?.meta.checksum !== row?.meta.checksum ||
        canonical([...this.oldCuts]) !== canonical(cuts)
      ) {
        throw staleImport;
      }
      return operation();
    });
  }

  // The first request names only the local heads, above their depth
  async start() {
    for (const hash of this.previous) {
      const entry = await this.local.push(hash);
      if (entry) this.know(hash, entry.depth);
    }
    this.floor = this.local.top?.depth ?? 0;
  }

  // A known revision is not transferred, and must be below its children
  know(hash, depth) {
    this.known.set(hash, depth);
    const child = this.frontier.get(hash);
    if (child === undefined) return;
    if (child <= depth) throw invalidOrder();
    this.frontier.delete(hash);
  }

  // The exporter is at `depth`: list local revisions from there down by a
  // page of depth levels, and forget those it has passed
  async advance(depth) {
    const { known, local } = this;
    for (const [hash, at] of known) if (at > depth) known.delete(hash);
    let added = 0;
    while (local.size > 0 && !this.done) {
      const { depth: at } = local.top;
      const isEnough = at < depth - NODE_PAGE || added >= KNOWN_WINDOW;
      if (at < depth && isEnough) break;
      const { hash } = await local.next();
      if (at <= depth) {
        this.know(hash, at);
        added++;
      }
    }
    this.floor = local.size > 0 ? local.top.depth + 1 : 0;
  }

  // Bodies an interrupted transfer already stored need not be sent again.
  // Published revisions from the floor up are known, so a stored node there
  // that is not known is unpublished; below the floor it is unclear
  async request() {
    const { internal, message, known } = this;
    const have = await internal.observe(async () => {
      this.signal.throwIfAborted();
      const found = new Set();
      const pending = [...this.frontier.keys()];
      let reads = 0;
      while (pending.length > 0 && reads < KNOWN_WINDOW) {
        const hash = pending.pop();
        if (found.has(hash) || known.has(hash)) continue;
        reads++;
        const node = await internal.records.readNode(message.id, hash, message);
        if (!node || node.depth < this.floor) continue;
        found.add(hash);
        this.load.remember(hash, node);
        pending.push(...node.parents);
      }
      return [...found].sort();
    });
    return { known: [...known.keys()].sort(), floor: this.floor, have };
  }

  async receive(nodes, depth, more) {
    if (
      !Array.isArray(nodes) ||
      nodes.length > NODE_PAGE ||
      jsonCost(nodes) > PAGE_BUDGET
    ) {
      throw codedError('ELIMIT', 'Invalid revision page');
    }
    const validDepth = Number.isSafeInteger(depth) && depth >= 0;
    if (more ? !validDepth : depth !== null) throw invalidOrder();
    const { id } = this.message;
    const { records } = this.internal;
    await this.guard(this.internal.write, async () => {
      for (const item of nodes) {
        this.signal.throwIfAborted();
        const { hash, node: body, cut } = item ?? {};
        const child = this.frontier.get(hash);
        if (child === undefined) {
          throw codedError('EPROTOCOL', 'Unrequested revision body');
        }
        if (body) await records.writeNode(id, hash, body, this.message);
        const node = body ? body : await this.load(hash);
        if (
          !node ||
          (cut !== null && (!isKeyframe(node) || cut !== node.parents[0]))
        ) {
          throw codedError('EPROTOCOL', 'Invalid revision body or boundary');
        }
        const position = { depth: node.depth, hash };
        if (
          node.depth >= child ||
          (this.last && compareDepth(position, this.last) >= 0)
        ) {
          throw invalidOrder();
        }
        this.load.remember(hash, node);
        this.frontier.delete(hash);
        this.last = position;
        this.received = true;
        if (cut !== null) this.cuts.add(cut);
        for (const parent of node.parents) {
          if (parent === cut) continue;
          const at = this.known.get(parent);
          if (at !== undefined) {
            if (at >= node.depth) throw invalidOrder();
            continue;
          }
          const below = this.frontier.get(parent) ?? Infinity;
          this.frontier.set(parent, Math.min(below, node.depth));
        }
        if (this.frontier.size > REVISION_FRONTIER) {
          throw codedError('ELIMIT', 'Revision frontier exceeds its limit');
        }
      }
      if (!more) {
        if (!this.done) {
          throw codedError(
            'EPROTOCOL',
            'Incomplete advertised revision ancestry',
          );
        }
      } else if (this.last && depth > this.last.depth) {
        throw invalidOrder();
      } else if (depth < this.floor) {
        await this.advance(depth);
      } else if (nodes.length === 0) {
        throw codedError('EPROTOCOL', 'Revision continuation made no progress');
      }
    });
  }

  async validate(state, schema) {
    this.signal.throwIfAborted();
    const { message, entity, access, internal } = this;
    const meta = publicMeta(message);
    meta.schema = schema;
    meta.deleted = !state.present;
    const data = state.present ? state.value : null;
    if (!state.present) {
      access.assert('delete', meta);
    } else if (schema === entity.version) {
      internal.checkData(entity, data);
      await internal.validateData(entity, data, null);
    }
    await access.validate(meta, copyJson(data), null);
    this.signal.throwIfAborted();
  }

  async publish() {
    for (let attempt = 0; attempt < 8; attempt++) {
      try {
        return await this.apply();
      } catch (error) {
        if (error !== staleValidation) throw error;
      }
    }
    throw codedError(
      'ECONFLICT',
      'Permissions changed throughout revision validation',
    );
  }

  async apply() {
    const { internal, message, before, entity } = this;
    const { heads: advertised } = message;
    const addsProof = message.proof && !before?.meta.proof;
    if (!this.received && !addsProof) {
      await this.guard(internal.observe, () => {});
      return false;
    }
    const external =
      this.access.hasValidator !== false || internal.hasValidator;
    const validation = external
      ? await this.guard(internal.observe, () => [
          internal.sequence(),
          internal.history(),
        ])
      : null;
    const checkValidation = () => {
      if (
        validation &&
        (validation[0] !== internal.sequence() ||
          validation[1] !== internal.history())
      ) {
        throw staleValidation;
      }
    };
    // One walk from the advertised and the local heads: it ends once every
    // queued revision is local, so it covers the new nodes and their bases
    const offered = new Set(advertised);
    const headsToKeep = new Set([...advertised, ...this.previous]);
    const cuts = new Set([...this.oldCuts, ...this.cuts]);
    const walk = new RevisionWalk(this.read, cuts);
    if ((await walk.pushAll(advertised, ADVERTISED)).length > 0) {
      throw codedError('EPROTOCOL', 'Missing advertised head');
    }
    await walk.pushAll(this.previous, LOCAL);
    const step = async () => {
      if (walk.count(ADVERTISED) === 0) return null;
      const { hash, flags, node, missing } = await walk.next();
      if (missing.length > 0) {
        throw codedError('EPROTOCOL', 'Missing revision base');
      }
      for (const parent of node.parents) {
        // Offered heads must not descend from one another
        if (flags & ADVERTISED && offered.has(parent)) {
          throw codedError(
            'EPROTOCOL',
            'Incomplete advertised revision ancestry',
          );
        }
        headsToKeep.delete(parent);
      }
      return { hash, flags };
    };
    const rebuild = replayStates(this.read);
    let current = null;
    let currentHash = null;
    for await (const { hash, flags } of reverseWalk(walk, step)) {
      if (flags !== ADVERTISED) continue;
      const { schema } = await this.read(hash);
      if (
        schema < 1 ||
        schema > entity.version ||
        (offered.has(hash) && schema !== entity.version)
      ) {
        throw codedError('ESCHEMA', 'Unexpected revision schema');
      }
      const rebuilt = await rebuild(hash);
      await this.validate(rebuilt.state, schema);
      if (advertised.length === 1 && hash === advertised[0]) {
        current = rebuilt.state;
        currentHash = hash;
      }
    }
    if (advertised.length === 1 && !current) {
      current = (await rebuild(advertised[0])).state;
      currentHash = advertised[0];
    }
    const deleted = current?.present === false;
    if (deleted !== message.deleted) {
      throw codedError('EPROTOCOL', 'Revision deletion state mismatch');
    }
    let heads = [...headsToKeep].sort();
    if (canonical(heads) === canonical(this.previous) && !addsProof) {
      await this.guard(internal.observe, checkValidation);
      return false;
    }
    const additions = [];
    if (heads.length === 2 && !message.proof && !entity.authority) {
      const [left, right] = heads;
      const merged = await mergeRevisions(message, left, right, this.read);
      if (merged.hash) {
        additions.push([merged.hash, merged.node]);
        heads = nextHeads(heads, merged.hash, merged.node);
        this.load.remember(merged.hash, merged.node);
        current = (await rebuild(merged.hash)).state;
        currentHash = merged.hash;
        await this.validate(current, entity.version);
      }
    }
    if (heads.length === 1 && heads[0] !== currentHash) {
      current = (await rebuild(heads[0])).state;
    }
    const plan = receivedPlan(internal, entity, message, before, null, false, {
      ...this.access,
      signal: this.signal,
    });
    plan.heads = heads;
    plan.deleted = heads.length === 1 && current?.present === false;
    plan.nodes = additions;
    if (this.cuts.size) plan.boundaries = [...cuts].sort();
    const entry = { kind: 'revision', heads };
    const value = current?.value ?? null;
    const data = heads.length === 1 ? value : null;
    return this.guard(internal.write, async () => {
      checkValidation();
      await internal.commit(plan, entry, null, data);
      return true;
    });
  }
}

const beginRevisionImport = async (storage, message, access, signal) => {
  const internal = storage[SYNC_STORAGE];
  if (!validHeads(message.heads) || message.heads.length === 0) {
    throw codedError('EPROTOCOL', 'Invalid revision offer');
  }
  const revision = await logicalRevision(message);
  if (revision !== message.revision) {
    throw codedError('EPROTOCOL', 'Revision offer digest mismatch');
  }
  if (!access.allowHistory(message)) throw accessDenied();
  access.assert('write', message);
  await internal.verifyProof(message);
  return internal.observe(async () => {
    signal.throwIfAborted();
    const { id } = message;
    const before = await internal.records.read(id);
    const entity = checkIncoming(storage, message, before);
    assertAuthority(entity, message, before);
    const oldCuts = new Set(await internal.records.boundaries(id));
    const transfer = new RevisionImport(internal, {
      before,
      entity,
      oldCuts,
      message,
      access,
      signal,
    });
    await transfer.start();
    return transfer;
  });
};

const importRevisions = async (storage, message, access, signal, options) => {
  const transfer = await beginRevisionImport(storage, message, access, signal);
  const { revisionNodes } = options;
  let cursor = null;
  while (!transfer.done) {
    if (!revisionNodes) {
      throw codedError('EPROTOCOL', 'Revision resolver is required');
    }
    const request = await transfer.request();
    const page = await revisionNodes(message, cursor, request);
    cursor = page?.cursor;
    await transfer.receive(page?.nodes, page?.depth, cursor !== null);
    if (
      !transfer.done &&
      (typeof cursor !== 'string' || cursor.length > MAX_REVISION_CURSOR)
    ) {
      throw codedError('EPROTOCOL', 'Missing revision continuation');
    }
  }
  return transfer.publish();
};

const receiveWith = async (storage, internals, message, access, signal) => {
  signal?.throwIfAborted();
  const before = await internals.records.read(message.id);
  const entity = checkIncoming(storage, message, before);
  assertAuthority(entity, message, before);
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
  throw codedError('EPROTOCOL', 'Unknown record message');
};

// Application validators run outside the record owner. Immutable-node staging
// and final publication each fence the authorized snapshot under that owner.
const prepareImport = async (storage, message, access, signal) => {
  const internals = storage[SYNC_STORAGE];
  const external = access.hasValidator !== false || internals.hasValidator;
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
  const records = {
    read: (...args) =>
      guard(internals.observe, () => internals.records.read(...args)),
  };
  const prepared = {
    ...internals,
    records,
    commit: (...args) =>
      guard(internals.write, () => internals.commit(...args)),
  };
  const validationAccess = {
    ...access,
    async validate(meta, data, previous) {
      const header = publicMeta(message);
      header.deleted = meta.deleted;
      header.schema = meta.schema ?? message.schema;
      if (data !== null) {
        await internals.validateData(
          storage.entity(header.entity),
          data,
          previous,
        );
      }
      return access.validate(
        copyJson(header),
        copyJson(data ?? null),
        copyJson(previous ?? null),
      );
    },
  };
  const changed = await receiveWith(
    storage,
    prepared,
    message,
    validationAccess,
    signal,
  );
  if (!changed) await guard(internals.observe, () => {});
  return changed;
};

const receiveRecord = async (storage, message, access, signal, options) => {
  checkIncoming(storage, message, null);
  for (let attempt = 0; attempt < 8; attempt++) {
    signal?.throwIfAborted();
    access.signal.throwIfAborted();
    try {
      return message.kind === 'revisions'
        ? await importRevisions(storage, message, access, signal, options)
        : await prepareImport(storage, message, access, signal);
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
    await receiveRecord(storage, record, access, signal, options);
  }
  return true;
};

const pushImports = (storage) => {
  const pending = new Map();
  const drop = (entry) => {
    entry.signal.removeEventListener('abort', entry.abort);
    if (pending.get(entry.owner) === entry) pending.delete(entry.owner);
  };
  return {
    clear: () => {
      for (const entry of pending.values()) drop(entry);
    },
    async exchange(message, access) {
      const owner = access.token;
      let entry = pending.get(owner);
      if (entry?.busy) throw codedError('ECONFLICT', 'Revision import is busy');
      if (message?.offer) {
        if (!entry && pending.size >= 8) {
          throw codedError('ELIMIT', 'Pending revision import limit');
        }
        if (entry) drop(entry);
        const { signal } = access;
        const id = crypto.randomUUID();
        const abort = () => drop(entry);
        entry = { id, signal, abort, owner, busy: false, transfer: null };
        signal.addEventListener('abort', abort, { once: true });
        pending.set(owner, entry);
      } else if (!entry || entry.id !== message?.id) {
        throw accessDenied();
      }
      entry.busy = true;
      const { id } = entry;
      try {
        if (message.offer) {
          checkIncoming(storage, message.offer, null);
          if (message.offer.kind !== 'revisions') {
            throw codedError('EPROTOCOL', 'Invalid revision offer');
          }
          entry.transfer = await beginRevisionImport(
            storage,
            message.offer,
            access,
            entry.signal,
          );
        } else {
          const { nodes, depth, more } = message;
          await entry.transfer.receive(nodes, depth, more === true);
        }
        if (!entry.transfer.done) {
          const request = await entry.transfer.request();
          return { id, more: true, ...request };
        }
        await entry.transfer.publish();
        drop(entry);
        return { id, more: false };
      } catch (error) {
        drop(entry);
        if (error === staleImport) {
          throw codedError(
            'ECONFLICT',
            'Storage changed during revision import',
          );
        }
        throw error;
      } finally {
        entry.busy = false;
      }
    },
  };
};

// Server role: one Metacom unit for record and binary exchange

const registerStorage = (host, storage, options = {}) => {
  const permissions = options.permissions;
  if (!permissions) throw new TypeError('Permissions are required');
  const unit = options.unit ?? SYNC_UNIT;
  const clients = new Map();
  const revisions = pushImports(storage);
  const controller = new AbortController();
  const lifetime = combinedSignal(
    controller.signal,
    storage[SYNC_STORAGE].signal,
  );
  const sessions = new WeakMap();
  const active = new Set();
  lifetime.throwIfAborted();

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
    lifetime.throwIfAborted();
    const access = permissions.use(args?.token, context);
    let signal = sessions.get(access.signal);
    if (!signal) {
      signal = combinedSignal(lifetime, access.signal);
      sessions.set(access.signal, signal);
    }
    signal.throwIfAborted();
    const result = await method(
      args ?? {},
      context,
      { ...access, signal },
      signal,
    );
    if (!releasing) signal.throwIfAborted();
    return result;
  };

  // Expected failures are returned with a status, unexpected ones are thrown
  const route =
    (method, releasing = false) =>
    async (args, context) => {
      const task = invoke(method, args, context, releasing);
      active.add(task);
      try {
        return await task;
      } catch (error) {
        const status = REMOTE_STATUS[error?.code];
        if (status === undefined) throw error;
        return codedError(status, error.message);
      } finally {
        active.delete(task);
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
      const ref = binaryReference(reference);
      await access.binary('read', ref);
      return binary.manifest(ref);
    }),
    prepare: route(async (args, context, access, signal) => {
      const ref = binaryReference(args.reference);
      await access.binary('write', ref);
      const manifest = await binary.validateManifest(ref, args.manifest);
      const target = { ...ref, size: manifest.size };
      if (await binary.has(target)) return [];
      const missing = async (draft) => missingRanges(await draft.progress());
      return withTransfer(binary, target, manifest, missing, { signal });
    }),
    readRanges: route(async (args, context, access, signal) => {
      const ref = binaryReference(args.reference);
      const authorize = () => access.binary('read', ref);
      await authorize();
      const reader = await binary.openSealed(ref);
      try {
        const key = access.cipher;
        const plan = transferPlan(args.ranges, reader.manifest, key);
        signal.throwIfAborted();
        const stream = streamsOf(context).createStream(
          binaryIdentity(ref),
          plan.length,
          args.streamId,
        );
        const prefix = lanePrefix(unit, 'download', ref);
        const lane = { prefix, key, authorize, reader };
        await transfer(stream, plan, lane, signal);
      } finally {
        await reader.close();
      }
    }),
    writeRanges: route(async (args, context, access, signal) => {
      const ref = binaryReference(args.reference);
      const authorize = () => access.binary('write', ref);
      await authorize();
      if (ref.size === undefined) throw invalidRanges();
      const readable = streamsOf(context).getStream(args.streamId);
      const receive = async (draft) => {
        const key = access.cipher;
        const { manifest } = draft;
        if (!manifest) throw invalidRanges();
        const plan = transferPlan(args.ranges, manifest, key);
        if (readable.size !== plan.length) {
          throw codedError('EPROTOCOL', 'Invalid transfer length');
        }
        const prefix = lanePrefix(unit, 'upload', ref);
        const lane = { prefix, key, authorize, draft };
        await transfer(readable, plan, lane, signal);
      };
      try {
        return await withTransfer(binary, ref, undefined, receive, { signal });
      } catch (error) {
        await stopStream(readable);
        throw error;
      }
    }),
    finish: route(async ({ reference }, context, access, signal) => {
      const ref = binaryReference(reference);
      await access.binary('write', ref);
      if (ref.size === undefined) throw invalidRanges();
      const publish = options.publishBinary;
      const verify =
        access.verifyBinary ??
        (publish && ((sealed, read) => publish(sealed, context, read)));
      const authorize = async (sealed, read) => {
        await access.binary('write', sealed);
        const allowed = verify ? await verify(sealed, read) : true;
        if (allowed !== true) throw accessDenied();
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
      const seal = (draft) => draft.seal({ signal, authorize, published });
      return withTransfer(binary, ref, undefined, seal, { signal });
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
      confirmed: route(({ id, revision }, context, access) =>
        currentRead(storage, id, revision, access),
      ),
      exportPage: route(
        async ({ cursor, selection, limit, snapshots }, context, access) => {
          const page = await exportPage(storage, cursor, {
            access,
            selection,
            limit,
            snapshots,
          });
          return encodeMessage(
            access.cipher,
            [unit, 'pull', access.token],
            page,
          );
        },
      ),
      revisionNodes: route(async ({ envelope }, context, access) => {
        const { cipher, token } = access;
        const input = await decodeMessage(
          cipher,
          [unit, 'revision-request', token],
          envelope,
        );
        const { offer, cursor, known, floor, have } = input;
        const page = await readRevisionNodes(storage, offer, cursor, {
          access,
          known,
          floor,
          have,
        });
        return encodeMessage(cipher, [unit, 'revision-response', token], page);
      }),
      importPage: route(async ({ envelope }, context, access) => {
        const message = await decodeMessage(
          access.cipher,
          [unit, 'push', access.token],
          envelope,
        );
        const internal = storage[SYNC_STORAGE];
        let progress;
        if (Array.isArray(message)) {
          await importPage(storage, message, { access });
        } else {
          progress = await revisions.exchange(message, access);
        }
        const ack = await internal.observe(() => internal.journal.cursor());
        return encodeMessage(access.cipher, [unit, 'ack', access.token], {
          ack,
          progress,
        });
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
    async close() {
      revisions.clear();
      if (!options.binaryOnly) storage.off('change', notify);
      for (const { access, forget } of clients.values()) {
        access.signal.removeEventListener('abort', forget);
      }
      clients.clear();
      controller.abort(codedError('EDETACHED', 'Storage service closed'));
      await Promise.allSettled(active);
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
    this.#signal = AbortSignal.any([
      this.#controller.signal,
      options.access.signal,
      storage[SYNC_STORAGE].signal,
    ]);
    this.#signal.throwIfAborted();
  }

  get signal() {
    return this.#signal;
  }

  // The signal must include this session's own signal
  async #call(method, params = {}, signal = this.signal) {
    signal.throwIfAborted();
    const { token } = this.#options;
    return untilAborted(this.#remote[method]({ ...params, token }), signal);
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
    this.signal.throwIfAborted();
    if (!this.#connection.api?.[unit]) {
      await untilAborted(this.#connection.load(unit), this.signal);
    }
    this.signal.throwIfAborted();
    this.#remote = this.#connection.api[unit];
    if (!this.#remote) {
      throw codedError('EPROTOCOL', `Remote has no ${unit} unit`);
    }
  }

  startBinary() {
    this.#watchConnection(() => {
      this.#controller.abort(codedError('EDETACHED', 'Connection closed'));
    });
    const start = async () => {
      await this.#bindUnit();
      this.signal.throwIfAborted();
      this.status = 'active';
    };
    return this.#track(start());
  }

  // A lost uplink suspends; a peer session passes its own loss policy
  start(lost = () => this.#suspend('disconnected')) {
    this.#ownsGrant = true;
    this.#watchConnection(lost);
    return this.#track(this.#start());
  }

  #watchConnection(onClose) {
    this.#onClose = onClose;
    this.#connection.on?.('close', onClose);
  }

  async #start() {
    await this.#bindUnit();
    await this.#loadState();
    const boundary = await this.#call('boundary', {
      since: this.#state.anchor ?? null,
    });
    const verdict = await this.#trust(boundary);
    this.signal.throwIfAborted();
    if (verdict !== 'ok') return this.#suspend(verdict);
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
    // The last dirty check and the release happen in one step
    const drain = async () => {
      try {
        do {
          this.#isDirty = false;
          await this.#cycle();
        } while (this.#isDirty && this.status === 'active');
      } finally {
        this.#cycleTask = null;
      }
    };
    this.#cycleTask = this.#track(drain());
    return this.#cycleTask;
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
    const revisionNodes = async (offer, cursor, request) => {
      const envelope = await encodeMessage(
        key,
        [unit, 'revision-request', token],
        { offer, cursor, ...request },
      );
      const result = await this.#call('revisionNodes', { envelope });
      return decodeMessage(key, [unit, 'revision-response', token], result);
    };
    do {
      const encoded = await this.#call('exportPage', {
        cursor: this.#state.pull,
        selection: this.#selection,
        snapshots: access.needsData,
      });
      const page = await decodeMessage(key, [unit, 'pull', token], encoded);
      await importPage(this.#storage, page.records, {
        access,
        selection: this.#selection,
        signal: this.signal,
        revisionNodes,
      });
      this.#state.pull = page.cursor;
      if (!page.more) return;
      await this.#saveState(this.signal);
    } while (!this.signal.aborted);
    this.signal.throwIfAborted();
  }

  async #sendPage(message) {
    const { key, token } = this.#options;
    const unit = this.#unit;
    const envelope = await encodeMessage(key, [unit, 'push', token], message);
    const response = await this.#call('importPage', { envelope });
    const { ack, progress } = await decodeMessage(
      key,
      [unit, 'ack', token],
      response,
    );
    const { remote } = this.#state;
    if (
      !Number.isSafeInteger(ack?.seq) ||
      ack.seq < remote.seq ||
      ack.epoch !== remote.epoch
    ) {
      throw codedError('EPROTOCOL', 'Remote publication boundary changed');
    }
    this.#state.remote = ack;
    return progress;
  }

  async #pushRevisions(offer, access) {
    let progress = await this.#sendPage({ offer });
    const id = progress?.id;
    if (!isUuid(id)) {
      throw codedError('EPROTOCOL', 'Invalid revision import response');
    }
    let cursor = null;
    while (progress?.id === id && progress.more === true) {
      const { known, floor, have } = progress;
      const page = await readRevisionNodes(this.#storage, offer, cursor, {
        access,
        known,
        floor,
        have,
      });
      const { nodes, depth } = page;
      const more = page.cursor !== null;
      progress = await this.#sendPage({ id, nodes, depth, more });
      if (!more) break;
      cursor = page.cursor;
    }
    if (progress?.id === id && progress.more === false) return;
    throw codedError('EPROTOCOL', 'Invalid revision import response');
  }

  async #push() {
    const { access } = this.#options;
    do {
      const page = await exportPage(this.#storage, this.#state.push, {
        access,
        selection: this.#selection,
      });
      let records = [];
      for (const record of page.records) {
        if (record.kind === 'revisions') {
          if (records.length) await this.#sendPage(records);
          records = [];
          await this.#pushRevisions(record, access);
        } else {
          records.push(record);
        }
      }
      if (records.length) await this.#sendPage(records);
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

  // Close waits for every tracked task
  #track(task) {
    this.#running.add(task);
    return task.finally(() => this.#running.delete(task));
  }

  contract(method, request) {
    return this.#track(this.#contractCall(method, request));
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
    return this.#track(this.#submitAnchor(issuer));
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
    return this.#track(this.#download(reference, options));
  }

  async #download(reference, options = {}) {
    this.signal.throwIfAborted();
    const ref = binaryReference(reference);
    const local = localBinaryRef(ref, options.destination);
    await this.#options.access.binary('write', local);
    const signal = combinedSignal(this.signal, options.signal);
    signal.throwIfAborted();
    const { files } = this.#storage[SYNC_STORAGE];
    const key = `sync:download:${local.namespace}:${binaryIdentity(local)}`;
    return files.lock(
      key,
      'exclusive',
      () => this.#downloadInto(ref, local, options, signal),
      { signal },
    );
  }

  async #downloadInto(ref, local, options, signal) {
    signal.throwIfAborted();
    const authorize = () => this.#options.access.binary('write', local);
    await authorize();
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
    const input = await this.#call('manifest', { reference: ref }, signal);
    const manifest = await binary.validateManifest(ref, input);
    await binary.validateManifest(local, manifest);
    const key = this.#options.key;
    const prefix = lanePrefix(this.#unit, 'download', ref);
    const download = async (draft) => {
      const ranges = missingRanges(await draft.progress());
      if (ranges.length > 0) {
        const plan = transferPlan(ranges, manifest, key);
        signal.throwIfAborted();
        const readable = this.#connection.createReadable();
        const lane = { prefix, key, authorize, draft };
        const request = (signal) => {
          const params = { reference: ref, ranges, streamId: readable.id };
          return this.#call('readRanges', params, signal);
        };
        await transfer(readable, plan, lane, signal, request);
      }
      return draft.seal({ signal, authorize, published: options.published });
    };
    const { retainPartial } = options;
    return withTransfer(binary, local, manifest, download, {
      retainPartial,
      signal,
    });
  }

  upload(reference, options) {
    return this.#track(this.#upload(reference, options));
  }

  async #upload(reference, options = {}) {
    this.signal.throwIfAborted();
    const ref = binaryReference(reference);
    const binary = this.#storage.binary;
    const signal = combinedSignal(this.signal, options.signal);
    const local = localBinaryRef(ref, options.source);
    const authorize = () => this.#options.access.binary('read', local);
    await authorize();
    const reader = await binary.openSealed(local);
    try {
      const { manifest } = reader;
      const remote = { ...ref, size: manifest.size };
      await binary.validateManifest(ref, manifest);
      signal.throwIfAborted();
      const prepare = { reference: remote, manifest };
      const ranges = await this.#call('prepare', prepare, signal);
      const key = this.#options.key;
      const plan = transferPlan(ranges, manifest, key);
      if (plan.length > 0) {
        signal.throwIfAborted();
        const prefix = lanePrefix(this.#unit, 'upload', ref);
        const stream = this.#connection.createStream(
          binaryIdentity(ref),
          plan.length,
        );
        const lane = { prefix, key, authorize, reader };
        const request = (signal) => {
          const params = { reference: remote, ranges, streamId: stream.id };
          return this.#call('writeRanges', params, signal);
        };
        await transfer(stream, plan, lane, signal, request);
      }
      const result = await this.#call('finish', { reference: remote }, signal);
      const sealed = binaryReference(result);
      if (
        sealed.namespace !== remote.namespace ||
        sealed.size !== remote.size ||
        binaryIdentity(sealed) !== binaryIdentity(remote)
      ) {
        throw codedError(
          'EPROTOCOL',
          'Published binary does not match reference',
        );
      }
      return sealed;
    } finally {
      await reader.close();
    }
  }

  // Event-based handoff: no callback of this session commits after close
  close() {
    if (!this.#closed) {
      this.#closed = Promise.resolve().then(() => this.#close());
      this.status = 'closing';
      this.#controller.abort(
        codedError('EDETACHED', 'Synchronization detached'),
      );
    }
    return this.#closed;
  }

  async #close() {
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
    const lifetime = this.#storage[SYNC_STORAGE].signal;
    const signal = combinedSignal(this.#options.access.signal, lifetime);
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
    await this.#track(this.#saveState(signal));
  }
}

class Synchronization {
  #storage = null;
  #session = null;
  #retiring = null;
  #peers = new Set();

  constructor(storage, token) {
    if (token !== SYNC_STORAGE) return storage.sync;
    this.#storage = storage;
    return this;
  }

  get state() {
    const session = this.#session;
    if (!session) return { status: 'detached', reason: '' };
    return { status: session.status, reason: session.reason };
  }

  // The storage owner may have one uplink, including while it starts.
  async attach(connection, options = {}) {
    this.#storage[SYNC_STORAGE].assertOpen();
    if (this.#session || this.#retiring) {
      throw codedError('EATTACHED', 'Uplink already attached or closing');
    }
    const forget = (peer) => {
      if (this.#session === peer) this.#session = null;
    };
    const session = new SyncSession(this.#storage, connection, options, forget);
    this.#session = session;
    try {
      await session.start();
      if (session.status === 'closing' || session.status === 'detached') {
        throw codedError('EDETACHED', 'Synchronization detached');
      }
      return this.state;
    } catch (error) {
      await session.close();
      throw error;
    }
  }

  detach() {
    this.#retiring ??= Promise.resolve()
      .then(() => {
        const sessions = [this.#session, ...this.#peers];
        return Promise.all(sessions.map((session) => session?.close()));
      })
      .finally(() => {
        this.#peers.clear();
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
    this.#storage[SYNC_STORAGE].assertOpen();
    if (this.#retiring) {
      throw codedError('EDETACHED', 'Synchronization detached');
    }
    const forget = (peer) => this.#peers.delete(peer);
    const session = new SyncSession(this.#storage, connection, options, forget);
    this.#peers.add(session);
    try {
      await session.start(() => session.close());
    } catch (error) {
      await session.close();
      throw error;
    }
    if (connection.active === false) await session.close();
    return session;
  }

  exportPage(cursor, options) {
    return exportPage(this.#storage, cursor, options);
  }

  revisionNodes(offer, cursor, options) {
    return readRevisionNodes(this.#storage, offer, cursor, options);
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

  download(reference, options) {
    return this.#binary('download', reference, options);
  }

  upload(reference, options) {
    return this.#binary('upload', reference, options);
  }

  // An explicit connection gets a binary-only session of its own
  async #binary(method, reference, options) {
    if (!options?.connection) return this.#uplink()[method](reference, options);
    if (this.#retiring) {
      throw codedError('EDETACHED', 'Synchronization detached');
    }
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
