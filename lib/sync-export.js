'use strict';

const { isIntegerInRange } = require('metautil');

const {
  isRecordId,
  canonical,
  digest,
  codedError,
  jsonCost,
  isDigest,
  copyJson,
  isSortedDigests,
  isNatural,
  compareText,
} = require('./format.js');
const { recordSlot, isConflicted } = require('./records.js');
const { merge } = require('./crdt.js');
const {
  REVISION_FRONTIER,
  historyChanged,
  reconstruct,
  RevisionWalk,
  cutOf,
} = require('./revisions.js');
const { hasVersions } = require('./schema.js');
const { generateKeys, sealText, openText } = require('./crypto.js');
const { matchesRecord, accessDenied } = require('./permissions.js');
const { checkAccess } = require('./permissions.js');
const { SYNC_STORAGE } = require('./sync-common.js');

const PAGE_LIMIT = 128;
const NODE_PAGE = 64;
const MAX_SELECTION_IDS = 4096;
const PAGE_BUDGET = 1024 * 1024;
// Record headers an inventory page visits, taken or not: a grant that
// reads little still gets short pages, and writers wait only for one
const PAGE_VISITS = 256;
// Builds of a filtered page while the store keeps changing under them
const FILTER_ATTEMPTS = 8;

const pageSize = (limit) => {
  if (limit === undefined) return PAGE_LIMIT;
  if (isIntegerInRange(limit, 1, PAGE_LIMIT)) return limit;
  throw new RangeError('Invalid sync page');
};

// Ids can be 1 KiB each, so their count alone does not bound their text.
// The count and the length are checked before any id is examined
const checkIds = (ids) => {
  const tooMany = () => new TypeError('Too many sync selection ids');
  if (ids.length > MAX_SELECTION_IDS) throw tooMany();
  let length = 0;
  for (let i = 0; i < ids.length; i++) {
    if (typeof ids[i] === 'string') length += ids[i].length;
    if (length > PAGE_BUDGET) throw tooMany();
  }
  if (!ids.every(isRecordId)) throw new TypeError('Invalid sync selection');
  if (canonical(ids).length > PAGE_BUDGET) throw tooMany();
};

// A checked selection is a copy: later changes by the caller do not apply
const checkSelection = (selection = {}) => {
  const keys = Object.keys(selection);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    const value = selection[key];
    if (key === 'ids' && Array.isArray(value)) {
      checkIds(value);
      continue;
    }
    const isText = typeof value === 'string';
    const isKnown = ['entity', 'scope', 'prefix'].includes(key) && isText;
    if (!isKnown) throw new TypeError('Invalid sync selection');
  }
  const { ids } = selection;
  return ids === undefined
    ? { ...selection }
    : { ...selection, ids: ids.slice() };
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

// Headers named by a selection, read directly in records.scan order (slot)
// after a previous scan slot, instead of scanning every shard. An id without
// a record gives an item too, so pages end by the ids that were asked for
// and do not tell which of them exist
async function* selectedInventory(records, ids, after) {
  const slots = Array.from(new Set(ids), (id) => [recordSlot(id), id]);
  const pending = slots.filter(([slot]) => slot > after);
  pending.sort(([a], [b]) => compareText(a, b));
  for (const [slot, id] of pending) {
    const header = await records.header(id);
    yield header ?? { slot, meta: null, text: undefined };
  }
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
    proofs,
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
  if (proofs) header.proofs = proofs;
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

const KEY_CHECK = Symbol('key session check');

// Plaintext decrypted in a key session leaves only while that session
// lasts: a page that holds protected records fails with ELOCKED after a
// lock. The page keeps its check under a symbol that never serializes
const keyGuard = (internals) => {
  const session = internals.keySession();
  let isProtected = false;
  const mark = (meta) => {
    if (meta?.encrypted) isProtected = true;
  };
  const check = () => {
    if (isProtected) internals.checkSession(session);
  };
  return { mark, check };
};

const checkedPage = (page, check) => {
  check();
  page[KEY_CHECK] = check;
  return page;
};

const checkPage = (page) => page[KEY_CHECK]?.();

// The highest sequence of a shared record that the page passed over without
// offering it. Under a symbol too: the other side must not learn of it
const PASSED = Symbol('records passed over');

const passedBy = (page) => page[PASSED];

// Only the first record can exceed the budget, alone on its page
const OVER_BUDGET = Symbol('record over page budget');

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

// The head versions: their states and clocks, never their local parents
const exportVersions = async (internals, meta) => {
  const load = internals.records.loader(meta.id, meta);
  const versions = [];
  for (const hash of meta.heads) {
    const node = await load(hash);
    const state = node ? await reconstruct(hash, load) : null;
    if (!state) throw codedError('ECORRUPT', 'Missing version head');
    const { schema, clock } = node;
    versions.push({ id: hash, schema, clock, state });
  }
  return versions;
};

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
  // Content grants never receive versioned records; the rest of the page goes
  if (!access.allowHistory(meta)) return null;
  if (!hasVersions(internals.entities.get(meta.entity))) {
    return { ...header, kind: 'revisions' };
  }
  const versions = await exportVersions(internals, meta);
  return { ...header, kind: 'versions', versions };
};

// The entries of each record in a journal page, as one: its last seq and the
// join of their deltas when each carries one. A record goes once,
// at its first entry, so a page cut later never skips an unsent change
const recordBatches = (entries) => {
  const batches = new Map();
  for (const entry of entries) {
    const batch = batches.get(entry.id);
    if (!batch) {
      batches.set(entry.id, { seq: entry.seq, delta: entry.delta ?? null });
      continue;
    }
    batch.seq = entry.seq;
    const isJoined = batch.delta !== null && Boolean(entry.delta);
    batch.delta = isJoined ? merge(batch.delta, entry.delta) : null;
  }
  return batches;
};

const snapshotPage = (storage, cursor, options, guard) => {
  const { access } = options;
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
    // A header no rule could let this grant read is passed over unread: a
    // protected one would need its keys, any one costs a read
    let passed = 0;
    const pass = ({ seq }) => {
      passed = Math.max(passed, seq);
    };
    const isSelected = (meta) => {
      if (meta.sync === 'local' || !selects(meta)) return false;
      const isRead = access.mayPermit('read', meta);
      if (!isRead) pass(meta);
      return isRead;
    };
    const pageOf = (position, more) => {
      access.signal.throwIfAborted();
      const page = { records, cursor: position, more, [PASSED]: passed };
      if (bytes > PAGE_BUDGET) page[OVER_BUDGET] = true;
      return page;
    };
    const take = async (envelope, entry, next) => {
      access.signal.throwIfAborted();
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
          guard.mark(meta);
          records.push(message);
          // A message carries the whole current record: its later entries
          // in the page add nothing
          offered.add(meta.id);
          bytes += size;
        } else {
          pass(meta);
        }
      }
      position = next;
      return records.length < limit && bytes < PAGE_BUDGET;
    };
    if (Object.hasOwn(position, 'scan')) {
      const { scan, horizon } = position;
      const { records: files } = internals;
      const inventory = selection.ids
        ? selectedInventory(files, selection.ids, scan)
        : files.scan(scan, true);
      let visits = 0;
      for await (const item of inventory) {
        const { slot, meta, text } = item;
        const isRead = meta !== null && isSelected(meta);
        const envelope = isRead ? await files.read(meta.id, text) : null;
        const accepted = await take(envelope, null, { scan: slot, horizon });
        if (!accepted || ++visits === PAGE_VISITS) {
          return pageOf(position, true);
        }
      }
      position = horizon;
    }
    const select = (entry) => !entry.local && isSelected(entry);
    const page = await internals.journal.changes(position, select, limit);
    if (page.reset) {
      return pageOf({ scan: '', horizon: page.cursor }, true);
    }
    const batches = recordBatches(page.entries);
    for (const entry of page.entries) {
      // A record goes once, so its later entries only move the cursor
      const envelope = offered.has(entry.id)
        ? null
        : await internals.records.read(entry.id);
      const next = { epoch: page.cursor.epoch, seq: entry.seq };
      const batch = batches.get(entry.id);
      const accepted = await take(envelope, batch, next);
      if (!accepted) return pageOf(position, true);
    }
    return pageOf(page.cursor, page.more);
  });
};

// Inventory cursors can pass over records outside the grant, so they leave
// this replica sealed, and a caller cannot start a scan where it chooses: the
// pages that follow would tell what lies there. A sealed cursor survives
// reconnects and is bound to its selection; after a restart the scan starts
// over.
const cursorContext = (selection) => ['export-cursor', selection ?? {}];

const sealCursor = async (storage, cursor, selection) => {
  const key = await cursorKey(storage);
  const context = cursorContext(selection);
  return { continuation: await sealText(key, copyJson(cursor), context) };
};

const openCursor = async (storage, cursor, selection) => {
  if (cursor && Object.hasOwn(cursor, 'scan')) {
    throw codedError('EPROTOCOL', 'Invalid inventory cursor');
  }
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

const filteredPage = async (storage, start, options, guard) => {
  const { access } = options;
  const internal = storage[SYNC_STORAGE];
  // The filter is a grant callback and may read other records: its
  // decisions stand only while nothing in the store changed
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
  const page = await snapshotPage(
    storage,
    start,
    { ...options, access: staged },
    guard,
  );
  const records = [];
  for (const message of page.records) {
    access.signal.throwIfAborted();
    const args = checks.get(message.id);
    if (!args) continue;
    const allowed = await access.canRead(...args);
    const [{ seq }] = args;
    if (allowed) records.push(message);
    else page[PASSED] = Math.max(page[PASSED], seq);
  }
  const isCurrent = await internal.observe(() => {
    access.signal.throwIfAborted();
    return generation === internal.sequence();
  });
  if (!isCurrent) return null;
  page.records = records;
  return page;
};

// A page leaves only when nothing changed since its decisions, so a busy
// store builds it again with fresh ones
const settledPage = async (storage, start, options, guard) => {
  for (let i = 0; i < FILTER_ATTEMPTS; i++) {
    const page = await filteredPage(storage, start, options, guard);
    if (page !== null) return page;
  }
  throw codedError('ECONFLICT', 'Permissions require a fresh export');
};

const exportPage = async (storage, cursor, options) => {
  const access = checkAccess(options.access);
  const { selection } = options;
  const start = await openCursor(storage, cursor, selection);
  const guard = keyGuard(storage[SYNC_STORAGE]);
  const page = access.hasReadFilter
    ? await settledPage(storage, start, options, guard)
    : await snapshotPage(storage, start, options, guard);
  if (Object.hasOwn(page.cursor ?? {}, 'scan')) {
    page.cursor = await sealCursor(storage, page.cursor, selection);
  }
  return checkedPage(page, guard.check);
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

// 'allowed', 'denied', or 'stale' when the store moved on during the check
const snapshotDecision = async (internal, snapshot, access) => {
  if (!snapshot) return 'denied';
  const meta = copyJson(snapshot.meta);
  const allowed = await access.canRead(meta, copyJson(snapshot.data));
  if (!allowed) return 'denied';
  // A read filter may read other records, so its answer stands only while
  // nothing in the store changed. Static rules judged this record alone
  const isStatic = !access.hasReadFilter;
  return internal.observe(async () => {
    if (access.signal.aborted) return 'denied';
    let isCurrent = snapshot.generation === internal.sequence();
    if (isStatic) {
      const current = await internal.records.meta(meta.id);
      isCurrent = current?.seq === snapshot.meta.seq;
    }
    return isCurrent ? 'allowed' : 'stale';
  });
};

const canReadSnapshot = async (internal, snapshot, access) => {
  const decision = await snapshotDecision(internal, snapshot, access);
  return decision === 'allowed';
};

const currentRead = async (storage, id, revision, access) => {
  const internal = storage[SYNC_STORAGE];
  const snapshot = await exportSnapshot(internal, id, revision, access);
  return canReadSnapshot(internal, snapshot, access);
};

// A record that changed after its offer was exported: the offer is stale,
// which says nothing about access, and a fresh export offers the change
const staleOffers = new WeakSet();
const staleOffer = () => {
  const error = codedError('ECONFLICT', 'Revision offer is stale');
  staleOffers.add(error);
  return error;
};
const isStaleOffer = (error) => staleOffers.has(error);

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
  if (row.meta.revision !== offer.revision) throw staleOffer();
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
// and reports the depth it reached
const readRevisionNodes = async (storage, offer, cursor, options) => {
  const { known = [], floor = 0 } = options;
  const access = checkAccess(options.access);
  if (
    !isRecordId(offer?.id) ||
    !isDigest(offer.revision) ||
    (cursor !== null &&
      (typeof cursor !== 'string' || cursor.length > MAX_REVISION_CURSOR)) ||
    !isSortedDigests(known, MAX_KNOWN) ||
    !isNatural(floor)
  ) {
    throw codedError('EPROTOCOL', 'Invalid revision continuation');
  }
  const internal = storage[SYNC_STORAGE];
  const guard = keyGuard(internal);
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
    guard.mark(meta);
    if (continuation && continuation.fence !== fence) {
      throw historyChanged();
    }
    const skip = new Set(known);
    const read = records.loader(meta.id, meta);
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
      const unlinked = await walk.unlinkedOf(node);
      const cut = unlinked ?? cutOf(node, walk.cuts);
      const item = { hash, node, cut };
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
    const page = { nodes, cursor: next, depth: walk.top?.depth ?? null };
    return checkedPage(page, guard.check);
  };
  if (!access.hasReadFilter) {
    return internal.observe(async () => {
      const snapshot = await revisionSnapshot(internal, offer, access);
      const allowed = await authorize(snapshot);
      if (!allowed) throw accessDenied();
      return readPage(snapshot);
    });
  }
  for (let attempt = 0; attempt < FILTER_ATTEMPTS; attempt++) {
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
  OVER_BUDGET,
  PAGE_BUDGET,
  PAGE_LIMIT,
  canReadSnapshot,
  snapshotDecision,
  checkPage,
  passedBy,
  checkSelection,
  currentRead,
  exportPage,
  exportSnapshot,
  isExportable,
  isStaleOffer,
  publicMeta,
  readRevisionNodes,
  selectionMatcher,
};
