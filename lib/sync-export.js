'use strict';

const {
  isRecordId,
  canonical,
  digest,
  codedError,
  jsonCost,
  isDigest,
  isUuid,
  copyJson,
  isSortedDigests,
} = require('./format.js');
const { recordSlot, isConflicted } = require('./records.js');
const { merge } = require('./crdt.js');
const {
  REVISION_FRONTIER,
  memoLoad,
  reconstruct,
  RevisionWalk,
  cutOf,
} = require('./revisions.js');
const { hasVersions } = require('./schema.js');
const { generateKeys, sealText, openText } = require('./crypto.js');
const { matchesRecord, accessDenied } = require('./permissions.js');
const { SYNC_STORAGE } = require('./sync-common.js');

const PAGE_LIMIT = 128;
const NODE_PAGE = 64;
const MAX_SELECTION_IDS = 4096;
const PAGE_BUDGET = 1024 * 1024;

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
    const isKnown = ['entity', 'scope', 'prefix'].includes(key) && isText;
  }
  const { ids } = selection;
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

async function* selectedInventory(records, ids, after) {
}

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
};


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


const exportPage = async (storage, cursor, options) => {
  const access = options.access;
  if (!access) throw accessDenied();
  const { selection } = options;
  const start = await openCursor(storage, cursor, selection);
  if (Object.hasOwn(page.cursor ?? {}, 'scan')) {
    page.cursor = await sealCursor(storage, page.cursor, selection);
  }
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
    row.meta.sync !== 'history' ||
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
const readRevisionNodes = async (storage, offer, cursor, options) => {
  if (!access) throw accessDenied();
  if (
    !isRecordId(offer?.id) ||
    !isDigest(offer.revision) ||
    (cursor !== null &&
      (typeof cursor !== 'string' || cursor.length > MAX_REVISION_CURSOR)) ||
    !isSortedDigests(known, MAX_KNOWN) ||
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
    const read = memoLoad((hash) => records.readNode(meta.id, hash, meta));
    const walk = new RevisionWalk(read, new Set(boundaries));
    const missing = () =>
      codedError('EPROTOCOL', 'Missing advertised revision');
    if (continuation) walk.restore(continuation.frontier);
    else if ((await walk.pushAll(meta.heads)).length > 0) throw missing();
    const nodes = [];
    let bytes = jsonCost([]);
    while (walk.size > 0 && nodes.length < NODE_PAGE) {
      access.signal.throwIfAborted();
      const { hash, depth } = walk.top;
      if (skip.has(hash)) {
        walk.pop();
        continue;
      }
      if (depth < floor) break;
      const node = await read(hash);
      if (!node) throw missing();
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

module.exports = {
  KNOWN_WINDOW,
  MAX_REVISION_CURSOR,
  NODE_PAGE,
  PAGE_BUDGET,
  PAGE_LIMIT,
  checkSelection,
  currentRead,
  exportPage,
  exportSnapshot,
  isExportable,
  publicMeta,
  readRevisionNodes,
  selectionMatcher,
};
