'use strict';

const { isPlainObject, hasExactKeys, anySignal } = require('metautil');

const {
  isSortedDigests,
  isRecordId,
  isRecordScope,
  codedError,
  isDigest,
  copyJson,
  sameJson,
  compareText,
  canonical,
  jsonCost,
  isJson,
  isUuid,
  createUuid,
  isNatural,
  textBytes,
  runAll,
  FILE_CHANGES,
} = require('./format.js');
const { isFilesGone } = require('./fsi-common.js');
const {
  isMutableDelta,
  emptyMap,
  merge,
  mutableData,
  isPresent,
  diff,
  latestTime,
} = require('./crdt.js');
const { clientKey } = require('./replicas.js');
const { revisionConfig } = require('./retention.js');
const {
  isVersionClock,
  isRevisionState,
  versionDigest,
  versionId,
  clockBefore,
  clockCounter,
  clockSubset,
  joinClocks,
  RevisionWalk,
  maximalVersions,
  memoLoad,
  createRevision,
  reconstruct,
  invalidOrder,
  isKeyframe,
  cutOf,
  compareDepth,
  REVISION_FRONTIER,
  historyChanged,
  replayStates,
  reverseWalk,
  nextHeads,
} = require('./revisions.js');
const { hasVersions, validateData } = require('./schema.js');
const { planOf, versionPlan, stateLimit } = require('./publication.js');
const { checkTime, checkDepth } = require('./publication.js');
const { mergeRefusal } = require('./conflicts.js');
const { accessDenied, checkAccess } = require('./permissions.js');
const { isSignedRecord, signedHeads } = require('./record-auth.js');
const { importedProofs, addsSignature } = require('./record-auth.js');
const { logicalRevision } = require('./records.js');
const { SYNC_STORAGE, REFUSALS } = require('./sync-common.js');
const {
  publicMeta,
  PAGE_BUDGET,
  NODE_PAGE,
  KNOWN_WINDOW,
  MAX_REVISION_CURSOR,
  selectionMatcher,
  checkSelection,
  PAGE_LIMIT,
} = require('./sync-export.js');

const MAX_VERSIONS = 256;
const VERSION_SEARCH = 1024;
const VERSION_PARENTS = 16;
const VERSION_KEYS = ['id', 'schema', 'clock', 'state'];

const ADVERTISED = 1;
const LOCAL = 2;
// Each staged body is a file of its own, which takes whole blocks of a disk.
// The charge bounds the number of bodies too, and so the memory for hashes
const STAGED_BLOCK = 4096;
const staleImport = Symbol('retry import');
// Changes of the record one import call goes through before it fails
const STALE_ATTEMPTS = 8;
const changedThroughout = () =>
  codedError('ECONFLICT', 'Permissions or storage changed throughout import');
const staleValidation = Symbol('retry revision validation');
const validHeads = (heads) => isSortedDigests(heads, 256);

// The receiver's collection decides the kind, so a message cannot switch
// policies
const recordKind = (entity) => {
  if (entity.strategy === 'mutable') return 'state';
  if (entity.strategy === 'immutable') return 'immutable';
  return hasVersions(entity) ? 'versions' : 'revisions';
};

const checkIncoming = (storage, message, before, access) => {
  if (!isPlainObject(message)) {
    throw codedError('EPROTOCOL', 'Invalid record message');
  }
  const entity = storage.entity(message.entity);
  const isIdentity = isRecordId(message.id) && isRecordScope(message.scope);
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
  if (
    message.kind !== recordKind(entity) &&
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
  if (isSame) return entity;
  // Only who has a right on the stored record learns that the id is taken
  const isKnown =
    access.mayPermit('read', meta) || access.mayPermit('write', meta);
  if (!isKnown) throw accessDenied();
  throw codedError('EPROTOCOL', 'Record identity conflicts');
};

const STATE_KINDS = ['state', 'immutable', 'delta'];

// A state arrives whole, so it has a budget of its own, checked before any
// lock is taken. The commit checks the state it joins into
const checkReceivedState = (message, limit) => {
  if (!STATE_KINDS.includes(message.kind)) return;
  if (!isJson(message.state)) {
    throw codedError('EPROTOCOL', 'Invalid record state');
  }
  if (jsonCost(message.state) > limit) throw stateLimit();
};

// The position of the storage that an import is checked at and that has to
// stand at its commit. A grant's validator may read other records and its
// decision is serialized against every write, so it keeps the store-wide
// fence: every commit, and for versioned records, which alone read nodes, the
// compactions, which make no commit. Schema validators, resolvers and proofs
// see this record alone, watched meanwhile: its commits, removals of its nodes
// and evictions
const importPosition = (internals, access, message) => {
  if (!access.hasValidator) {
    return () => internals.records.position(message.id);
  }
  const isVersioned = message.strategy === 'versioned';
  return async () => {
    const commits = [internals.sequence()];
    const parts = isVersioned ? commits.concat(internals.history()) : commits;
    return canonical(parts);
  };
};

const receivedCommand = (message, signal) => {
  const { id, entity, scope, proof } = message;
  return { id, options: { scope, entity, proof, signal, origin: 'remote' } };
};

// A received copy of the stored state changes nothing unless it adds a proof
const isCurrent = (before, entity, message) =>
  before?.meta.schema === entity.version &&
  (!message.proof || before.meta.proof);

// Valid parts can join into a state without a view, as an overflowed counter
const viewReceived = (state) => {
  try {
    return mutableData(state);
  } catch (cause) {
    throw codedError('EPROTOCOL', 'Invalid record state', { cause });
  }
};

const receiveMutable = async (internals, entity, message, before, access) => {
  if (!isMutableDelta(message.state)) {
    throw codedError('EPROTOCOL', 'Invalid delta');
  }
  checkTime(latestTime(message.state));
  const state = before?.state ?? emptyMap();
  const previous = mutableData(state);
  const identity = {
    id: message.id,
    entity: entity.name,
    scope: message.scope,
  };
  // Authorize the joined result and the state it replaces, not the fragment.
  // The stored state needs nothing received: a grant that cannot write it
  // is refused before the received parts are joined and viewed. A new id
  // or a deleted record needs a rule that could grant what the join does,
  // whatever its data: the join is structural, the view is not
  if (previous !== null) access.assert('write', identity, previous);
  const next = merge(state, message.state);
  if (previous === null) {
    const operation = isPresent(next) ? 'write' : 'delete';
    if (!access.mayPermit(operation, identity)) throw accessDenied();
  }
  const data = viewReceived(next);
  const isLive = data !== null;
  // Without data a field rule has nothing to judge: mayPermit decided above
  if (!isLive && previous !== null) access.assert('delete', identity, previous);
  if (data !== null) {
    validateData(entity, data, previous);
    access.assert('write', identity, data);
  }
  const meta = publicMeta(message);
  meta.deleted = !isLive;
  await access.validate(meta, data, previous);
  if (next === state && isCurrent(before, entity, message)) return false;

  const command = receivedCommand(message, access.signal);
  const plan = planOf(command, entity, before, next, !isLive);
  plan.stateBytes = internals.stateBytes;
  const delta = diff(state, next);
  await internals.commit(plan, { kind: 'delta', delta }, previous, data);
  return true;
};

const receiveImmutable = async (internals, entity, message, before, access) => {
  const value = copyJson(message.state);
  const meta = publicMeta(message);
  access.assert('write', meta, value);
  await access.validate(meta, value, before?.state ?? null);
  if (before) {
    if (!sameJson(before.state, value)) {
      throw codedError('EIMMUTABLE', 'Immutable record differs');
    }
    if (isCurrent(before, entity, message)) return false;
  }
  validateData(entity, value, null);
  const command = receivedCommand(message, access.signal);
  const plan = planOf(command, entity, before, value, false);
  await internals.commit(
    plan,
    { kind: 'record' },
    before?.state ?? null,
    value,
  );
  return true;
};

// A signed head goes only under a signature: whoever takes it away has to
// have signed one of the heads that follow it
const unsignedReplacement = () =>
  codedError('EACCESS', 'A signed version needs a signed successor');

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

// A failure without a code comes from the content the peer sent
const invalidBody = (cause) => {
  if (cause.code !== undefined) throw cause;
  throw codedError('EPROTOCOL', 'Invalid revision body', { cause });
};

const versionError = (message) => codedError('EPROTOCOL', message);

const invalidVersions = () => versionError('Invalid version offer');

const unknownLocalVersion = () =>
  versionError('Version clock names an unknown local version');

const sameDot = (a, b) =>
  a !== null && b !== null && a[0] === b[0] && a[1] === b[1];

const checkVersionEntry = async (entity, message, version, options) => {
  const { index, identity } = options;
  const isEntry = hasExactKeys(version, VERSION_KEYS);
  if (!isEntry || version.id !== message.heads[index]) {
    throw invalidVersions();
  }
  const { id, schema, clock, state } = version;
  if (schema !== entity.version) {
    throw codedError('ESCHEMA', 'Unexpected revision schema');
  }
  if (!isVersionClock(clock)) throw versionError('Invalid version clock');
  if (!isRevisionState(state)) throw invalidVersions();
  const digest = await versionDigest(state);
  const expected = await versionId(identity, schema, clock, digest);
  if (expected !== id) throw versionError('Version digest mismatch');
  return { hash: id, seen: clock.seen, clock, state, schema };
};

// The offered head versions: one per head, sorted, each
// id recomputed from its clock and state, pairwise concurrent
const checkVersions = async (entity, message, identity) => {
  if (jsonCost(message) > PAGE_BUDGET) {
    throw codedError('ELIMIT', 'Version message exceeds page budget');
  }
  const { versions, heads } = message;
  const isList = Array.isArray(versions) && validHeads(heads);
  const count = isList ? versions.length : 0;
  if (count < 1 || count > MAX_VERSIONS || count !== heads.length) {
    throw invalidVersions();
  }
  const offered = [];
  for (let i = 0; i < count; i++) {
    const options = { index: i, identity };
    const version = await checkVersionEntry(
      entity,
      message,
      versions[i],
      options,
    );
    offered.push(version);
  }
  const isDeleted = count === 1 && !offered[0].state.present;
  if (isDeleted !== message.deleted) {
    throw versionError('Revision deletion state mismatch');
  }
  for (let i = 0; i < count; i++) {
    for (let j = i + 1; j < count; j++) {
      const a = offered[i].clock;
      const b = offered[j].clock;
      if (clockBefore(a.seen, b.seen) || clockBefore(b.seen, a.seen)) {
        throw versionError('Offered versions are not heads');
      }
      if (sameDot(a.dot, b.dot)) throw versionError('Version dot collision');
    }
  }
  return offered;
};

const highestOwnCounter = (versions, replica) => {
  let counter = 0;
  for (const version of versions) {
    counter = Math.max(counter, clockCounter(version.seen, replica));
  }
  return counter;
};

// Step 4: an offer may not claim dots of this replica it never issued. The
// counter `issued` outlives eviction: up to it, an own version may come back
// without a stored node or a covering head
const checkOwnDots = async (offered, local, load, replica, issued) => {
  const highest = Math.max(issued, highestOwnCounter(local, replica));
  for (const version of offered) {
    if (clockCounter(version.seen, replica) > highest) {
      throw unknownLocalVersion();
    }
    const { dot } = version.clock;
    const isOwn = dot?.[0] === replica;
    if (!isOwn || dot[1] <= issued) continue;
    const node = await load(version.hash);
    if (node !== null) continue;
    const isCovered = local.some((head) =>
      clockSubset(version.seen, head.seen),
    );
    if (!isCovered) throw unknownLocalVersion();
  }
};

// The holder of a grant answers for the edits of its own replica alone. What
// its versions say of other replicas has to be in the local heads: a clock
// ahead of them would make this replica drop those edits as seen when their
// own replicas bring them. So a version made by another replica is only taken
// as one of the heads or as a stale one. Without the id of a storage nothing
// can be checked, and only the heads themselves are taken
const checkPeerDots = (offered, local, { replica, trustClocks }) => {
  if (trustClocks === true) return;
  if (!isUuid(replica)) {
    const heads = local.map(({ hash }) => hash);
    if (offered.every(({ hash }) => heads.includes(hash))) return;
    throw codedError('EACCESS', 'Versions need a grant with a storage id');
  }
  const known = joinClocks(...local.map(({ seen }) => seen));
  for (const { hash, clock, seen } of offered) {
    for (const other of Object.keys(seen)) {
      if (other === replica) continue;
      if (clockSubset({ [other]: seen[other] }, known)) continue;
      throw versionError('Version clock names unknown versions');
    }
    const { dot } = clock;
    if (dot === null || dot[0] === replica) continue;
    const isKnown = (head) =>
      head.hash === hash || clockBefore(seen, head.seen);
    if (local.some(isKnown)) continue;
    throw versionError('Version of another replica differs');
  }
};

// The heads are checked for every version, whatever the search budget left
const checkHeadDots = (version, local) => {
  const { dot } = version.clock;
  const isReused = (head) => sameDot(head.dot, dot);
  if (local.some(isReused)) throw versionError('Version dot collision');
};

const byDepthThenId = (a, b) =>
  b.depth - a.depth || compareText(a.hash, b.hash);

// Step 7: the maximal stored versions causally before `version`, by a walk
// from the local heads that stops at each one it finds. The walks of one
// message share one budget of visits: a cut walk only means fewer links
const localParents = async (version, heads, load, search) => {
  const walk = new RevisionWalk(load);
  await walk.pushAll(heads);
  const found = [];
  for (; walk.size > 0 && search.visits > 0; search.visits--) {
    const { hash, depth } = walk.top;
    const node = await load(hash);
    if (!node) throw historyChanged();
    const { dot, seen } = node.clock;
    if (hash !== version.hash && sameDot(dot, version.clock.dot)) {
      throw versionError('Version dot collision');
    }
    if (!clockBefore(seen, version.seen)) {
      await walk.next();
      continue;
    }
    walk.pop();
    found.push({ hash, depth, seen });
  }
  const parents = maximalVersions(found).sort(byDepthThenId);
  return parents.slice(0, VERSION_PARENTS).map((parent) => parent.hash);
};

// Each adopted state is authorized from its own content before it is stored
const authorizeVersion = async (entity, message, version, access) => {
  const { schema, state } = version;
  const meta = publicMeta(message);
  meta.schema = schema;
  meta.deleted = !state.present;
  const data = state.present ? state.value : null;
  if (state.present) {
    validateData(entity, data, null);
    access.assert('write', meta, data);
  } else {
    access.assert('delete', meta);
  }
  await access.validate(meta, copyJson(data), null);
};

// Step 5 and 6: the result keeps the maximal local heads and new versions;
// stale versions are dropped. Known means a local head or a version one has
// seen, never a stored node: an import cut before its record write leaves
// nodes no head reaches, and a retry writes them again with the same content.
// The authority's heads are taken as offered, and only as a successor: every
// local head is an authority version they must have seen
const versionResult = (entity, message, local, offered) => {
  if (entity.authority) {
    const isCovered = (head) =>
      offered.some((version) => clockSubset(head.seen, version.seen));
    if (!local.every(isCovered)) throw accessDenied();
  }
  const isLocal = (version) => local.some((head) => head.hash === version.hash);
  const unknown = offered.filter((version) => !isLocal(version));
  const fresh = entity.authority
    ? unknown
    : unknown.filter(
        (version) =>
          !local.some((head) => clockBefore(version.seen, head.seen)),
      );
  const heads = entity.authority
    ? message.heads.slice()
    : maximalVersions(local.concat(fresh))
        .map((version) => version.hash)
        .sort();
  if (heads.length > MAX_VERSIONS) {
    throw codedError('ELIMIT', 'Version heads exceed their limit');
  }
  return { fresh, heads };
};

// A check that refuses a reconciled state leaves both heads (fail closed)
const isRefusal = (error) =>
  error?.code === 'ESCHEMA' || error?.code === 'EACCESS';

// A merge the checks refuse is reported and leaves both heads
const reportRefusal = (internals, entity, message, error) => {
  if (!isRefusal(error)) throw error;
  const record = { id: message.id, entity: entity.name };
  internals.emit('error', mergeRefusal(record, error));
};

const setProofs = (plan, previous, message) => {
  const { entity, heads, deleted } = plan;
  const fields = { heads, schema: entity.version, deleted };
  const { proof, proofs } = importedProofs(fields, entity, previous, message);
  plan.proof = proof;
  plan.proofs = proofs;
};

// Origins of competing heads after an import: the earlier local heads
// against the offered ones
const importOrigins = (heads, previous) => {
  const origins = {};
  for (const head of heads) {
    origins[head] = previous.includes(head) ? 'local' : 'remote';
  }
  return origins;
};

// Two unsigned competing heads reconcile under the entity's unattended
// policy: identical states and strict three-way merges by the base rule
// (step 8), a custom resolver only where no lock is held
const reconcileHeads = async (internals, entity, message, heads, options) => {
  const { id, scope } = message;
  const record = { id, entity: entity.name, scope, heads };
  const decision = await internals.reconcile(entity, record, options.load);
  if (!decision) return null;
  const merged = await internals.reconciledNode(
    internals.records.identityOf(message),
    entity,
    decision,
    options,
  );
  return { ...merged, state: decision.state };
};

// An export sends all heads in one message, so the ones a record collects
// fit in the page budget together, as each offer does, with the signatures
// that the record has of them after the import
const checkHeadsCost = async (message, signed, heads, load, stateOf) => {
  const meta = publicMeta(message);
  delete meta.proof;
  delete meta.proofs;
  const header = { ...meta, ...signed, kind: 'versions', heads };
  let cost = jsonCost({ ...header, versions: heads });
  for (const id of heads) {
    const { schema, clock } = await load(id);
    const state = await stateOf(id);
    cost += jsonCost({ id, schema, clock, state });
    if (cost > PAGE_BUDGET) {
      throw codedError('ELIMIT', 'Version heads exceed the page budget');
    }
  }
};

// Imports the head versions of a versioned snapshot record. Only
// states and clocks arrive; stored versions get this replica's own parents
const receiveVersions = async (
  internals,
  entity,
  message,
  before,
  access,
  options,
) => {
  const identity = internals.records.identityOf(message);
  const offered = await checkVersions(entity, message, identity);
  const meta = publicMeta(message);
  if (!access.allowHistory(meta)) throw accessDenied();
  access.assert('write', meta);
  const isDeleting = offered.some((version) => !version.state.present);
  if (isDeleting) access.assert('delete', meta);
  const { id } = message;
  const read = (hash) => internals.records.readNode(id, hash, message);
  const stored = memoLoad(read);
  const previous = before?.meta.heads ?? [];
  const local = [];
  for (const hash of previous) {
    const node = await stored(hash);
    if (!node) throw codedError('ECORRUPT', 'Missing version head');
    const { dot, seen } = node.clock;
    local.push({ hash, dot, seen });
  }
  const replica = internals.replica();
  const issued = await internals.records.counter(id, replica);
  await checkOwnDots(offered, local, stored, replica, issued);
  checkPeerDots(offered, local, access);
  const result = versionResult(entity, message, local, offered);
  let { heads } = result;
  const signed = signedHeads(message, message.heads);
  for (const hash of signedHeads(before?.meta, previous)) {
    if (heads.includes(hash)) continue;
    const { seen } = local.find((head) => head.hash === hash);
    const follows = (version) =>
      signed.includes(version.hash) && clockSubset(seen, version.seen);
    if (!offered.some(follows)) throw unsignedReplacement();
  }
  const pending = new Map();
  const load = (hash) => pending.get(hash) ?? stored(hash);
  const states = new Map();
  const search = { visits: VERSION_SEARCH };
  for (const version of result.fresh) {
    checkHeadDots(version, local);
    await authorizeVersion(entity, message, version, access);
    const parents = await localParents(version, previous, stored, search);
    const { state, schema, clock } = version;
    const created = await createRevision(
      identity,
      state,
      parents,
      schema,
      load,
      revisionConfig(entity),
      clock,
    );
    if (created.hash !== version.hash) {
      throw versionError('Version digest mismatch');
    }
    pending.set(created.hash, created.node);
    states.set(created.hash, state);
  }
  const origins = importOrigins(heads, previous);
  // Nothing is joined under a signature, the stored one or the offered one
  const isSigned = isSignedRecord(message) || isSignedRecord(before?.meta);
  const isReconciled = heads.length === 2 && !isSigned && !entity.authority;
  const merged = isReconciled
    ? await reconcileHeads(internals, entity, message, heads, { load, issued })
    : null;
  const isCurrent = merged?.node.schema === entity.version;
  if (isCurrent && !heads.includes(merged.hash)) {
    const version = { schema: merged.node.schema, state: merged.state };
    try {
      await authorizeVersion(entity, message, version, access);
      pending.set(merged.hash, merged.node);
      states.set(merged.hash, merged.state);
      heads = [merged.hash];
    } catch (error) {
      reportRefusal(internals, entity, message, error);
    }
  }
  const isSame = sameJson(heads, previous);
  if (isSame && !addsSignature(message, before?.meta, heads)) return false;
  const stateOf = (hash) => states.get(hash) ?? reconstruct(hash, load);
  let counted = heads;
  if (options.pull === true) {
    // The versions this replica made stay beside those of its uplink, so that
    // its person sees the conflict, also when they do not fit together. What
    // others made fits by itself, however many an uplink sends in turn
    const nodes = await Promise.all(heads.map(load));
    const isOwn = ({ clock }) => clock.dot?.[0] === replica;
    // Only the uplink says that this replica made one that came back after an
    // eviction, so then all count
    const isRestored = result.fresh.some(isOwn);
    if (!isRestored) counted = heads.filter((hash, i) => !isOwn(nodes[i]));
  }
  const { version: schema } = entity;
  const fields = { heads: counted, schema, deleted: message.deleted };
  const joined = importedProofs(fields, entity, before?.meta, message);
  if (heads.length > 1 || joined.proofs) {
    await checkHeadsCost(message, joined, counted, load, stateOf);
  }
  const current = heads.length === 1 ? await stateOf(heads[0]) : null;
  const prior =
    previous.length === 1 ? await reconstruct(previous[0], stored) : null;
  const command = receivedCommand(message, access.signal);
  const version = { heads, nodes: Array.from(pending), state: current };
  const { plan, data } = versionPlan(command, entity, before, version);
  setProofs(plan, before?.meta, message);
  plan.origins = origins;
  plan.stale = options.recovery === true;
  const entry = { kind: 'revision', heads };
  await internals.commit(plan, entry, prior?.value ?? null, data);
  return true;
};

// The uplink of a pull is trusted with the room its histories take
const uncharged = () => {};

// Receives an offered history as the exporter walks it: deepest first and
// each node once. Only the frontier of requested parents, a window of known
// local revisions and the last received node stay in memory. Received
// bodies are staged under a fresh id: this import alone reads them, and
// only its commit moves those it validated into `revisions/`
class RevisionImport {
  constructor(internal, context) {
    Object.assign(this, context);
    this.internal = internal;
    const { id } = this.message;
    const { records } = internal;
    this.previous = this.before?.meta.heads ?? [];
    this.stage = createUuid();
    this.staged = new Set();
    this.stagedBytes = 0;
    this.published = false;
    // Inside a storage lock, and through the read lock otherwise
    this.loadNode = (hash) =>
      this.staged.has(hash)
        ? records.readStagedNode(this.stage, id, hash, this.message)
        : records.readNode(id, hash, this.message);
    this.read = (hash) =>
      internal.observe(() => {
        this.signal.throwIfAborted();
        return this.load(hash);
      });
    this.floor = 0;
    this.released = false;
    this.reset();
  }

  // A transfer from the start, against the current heads and cuts
  reset() {
    const { heads } = this.message;
    this.load = memoLoad(this.loadNode);
    this.local = new RevisionWalk(this.load, this.oldCuts);
    this.known = new Map();
    this.frontier = new Map(heads.map((hash) => [hash, Infinity]));
    this.last = null;
    this.cuts = new Set();
    // The keyframes the peer sent with their parent cut
    this.compacted = new Set();
    this.arrived = new Set();
    this.isPlaced = false;
    this.shared = null;
    this.fillDepth = Infinity;
  }

  // The record changed under the import (`staleImport`), read again in the
  // read lock. A commit only adds nodes, so the transfer goes on where it
  // was against the new heads. Removals or new cuts may have taken local
  // nodes the exporter was told not to send: the transfer starts over, and
  // bodies staged so far are read from staging rather than staged again.
  // Validation runs from scratch in apply() either way. Returns whether the
  // transfer goes on
  rebase() {
    const { internal, message } = this;
    const { records } = internal;
    return internal.observe(async () => {
      this.signal.throwIfAborted();
      const { id } = message;
      const before = await records.read(id);
      const entity = checkIncoming(this.storage, message, before, this.access);
      assertAuthority(entity, message, before);
      const cuts = new Set(await records.boundaries(id));
      const removals = records.removals(id);
      const isIntact =
        removals === this.removals && sameJson([...cuts], [...this.oldCuts]);
      this.before = before;
      this.entity = entity;
      this.previous = before?.meta.heads ?? [];
      if (isIntact) return true;
      this.oldCuts = cuts;
      this.removals = removals;
      this.reset();
      await this.start();
      return false;
    });
  }

  get done() {
    return this.frontier.size === 0;
  }

  // Outside every lock and through fenced files: a replaced owner or closed
  // files leave the staging to the sweep of the next open
  async release() {
    if (this.released) return;
    this.released = true;
    const { records } = this.internal;
    records.unwatch(this.message.id);
    try {
      const isStaged = this.staged.size > 0;
      if (isStaged) await records.dropStaged(this.stage, this.published);
    } catch (error) {
      if (!isFilesGone(error)) this.internal.emit('error', error);
    }
    this.charge(-this.stagedBytes);
  }

  // A node the import reads may be gone because a compaction removed it
  // after the transfer: a change of the record for rebase(), not a fault
  // of the peer
  changed(error) {
    const { records } = this.internal;
    const isRemoved = records.removals(this.message.id) !== this.removals;
    return isRemoved ? staleImport : error;
  }

  // A read of a node that is gone, as one of these changes
  missed(error) {
    return error?.code === 'ECONFLICT' ? this.changed(error) : error;
  }

  // A node the walk has seen or the import has staged
  async held(hash) {
    const node = await this.read(hash);
    if (!node) throw this.changed(historyChanged());
    return node;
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
        !sameJson([...this.oldCuts], cuts) ||
        records.removals(id) !== this.removals
      ) {
        throw staleImport;
      }
      return operation();
    });
  }

  // The first request names only the local heads, above their depth
  async start() {
    // A peer can have the missing parents behind the very same heads.
    // Omit those heads from known for one walk. The ordinary cursor pages
    // it, and shared tracks the part above our cuts that needs no staging.
    if (
      this.canRequest &&
      this.entity.retention === 'full' &&
      this.oldCuts.size > 0 &&
      sameJson(this.previous, this.message.heads)
    ) {
      this.shared = new Set(this.previous);
      this.floor = 0;
      return;
    }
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
  // page of depth levels, and forget those it has passed. One call reads a
  // window of local revisions: with more of them above `depth` the exporter
  // has nothing to send and asks again with the lower floor
  async advance(depth) {
    const { known, local } = this;
    for (const [hash, at] of known) if (at > depth) known.delete(hash);
    for (let i = 0; i < KNOWN_WINDOW; i++) {
      if (local.size === 0 || this.done) break;
      const { depth: at } = local.top;
      if (at < depth - NODE_PAGE) break;
      const { hash } = await local.next();
      if (at <= depth) this.know(hash, at);
    }
    this.floor = local.size > 0 ? local.top.depth + 1 : 0;
  }

  // A transfer interrupted by its call's failure starts over in the next
  // call: its staging went with it
  request() {
    return { known: [...this.known.keys()].sort(), floor: this.floor };
  }

  // Bodies are staged in the write lock, local revisions read in the read
  // lock. A change of the record between the two makes the caller give the
  // same page again, whose bodies are in place by then
  async receive(nodes, depth, more) {
    if (
      !Array.isArray(nodes) ||
      nodes.length > NODE_PAGE ||
      jsonCost(nodes) > PAGE_BUDGET
    ) {
      throw codedError('ELIMIT', 'Invalid revision page');
    }
    if (more ? !isNatural(depth) : depth !== null) throw invalidOrder();
    const { write, observe } = this.internal;
    if (nodes.length > 0 && !this.isPlaced) {
      await this.guard(write, () => this.place(nodes));
      this.isPlaced = true;
    }
    await this.guard(observe, async () => {
      if (!more) {
        if (this.done) return;
        const message = 'Incomplete advertised revision ancestry';
        throw codedError('EPROTOCOL', message);
      }
      if (this.last && depth > this.last.depth) throw invalidOrder();
      if (depth < this.floor) {
        await this.advance(depth);
        return;
      }
      if (nodes.length > 0) return;
      throw codedError('EPROTOCOL', 'Revision continuation made no progress');
    });
    this.isPlaced = false;
  }

  // Every body is checked before the first is written
  async place(nodes) {
    const { id } = this.message;
    const { records } = this.internal;
    const writes = [];
    for (const item of nodes) {
      this.signal.throwIfAborted();
      const { hash, node: body, cut } = item ?? {};
      const child = this.frontier.get(hash);
      if (child === undefined) {
        throw codedError('EPROTOCOL', 'Unrequested revision body');
      }
      if (!body) throw codedError('EPROTOCOL', 'Missing revision body');
      const text = await records
        .sealNode(id, hash, body, this.message)
        .catch(invalidBody);
      const node = body;
      if (cut !== null && (!isKeyframe(node) || cut !== node.parents[0])) {
        throw codedError('EPROTOCOL', 'Invalid revision body or boundary');
      }
      checkDepth(node.depth);
      const position = { depth: node.depth, hash };
      if (
        node.depth >= child ||
        (this.last && compareDepth(position, this.last) >= 0)
      ) {
        throw invalidOrder();
      }
      const isShared = this.shared?.delete(hash);
      if (this.shared && this.oldCuts.has(hash)) {
        this.fillDepth = Math.min(this.fillDepth, node.depth);
      }
      if (!isShared && !this.staged.has(hash)) {
        const bytes = Math.ceil(textBytes(text) / STAGED_BLOCK) * STAGED_BLOCK;
        this.charge(bytes, this.stagedBytes + bytes);
        this.stagedBytes += bytes;
        writes.push(async () => {
          await records.stageNode(this.stage, hash, text);
          this.staged.add(hash);
        });
      }
      this.load.remember(hash, node);
      this.frontier.delete(hash);
      this.last = position;
      this.arrived.add(hash);
      if (cut !== null) {
        this.cuts.add(cut);
        this.compacted.add(hash);
      }
      for (const parent of node.parents) {
        if (parent === cut) continue;
        if (isShared && !this.oldCuts.has(parent)) this.shared.add(parent);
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
    await runAll(writes, FILE_CHANGES);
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
      validateData(entity, data);
      await internal.validateData(entity, data, null);
    }
    await access.validate(meta, copyJson(data), null);
    this.signal.throwIfAborted();
  }

  // Signed heads of before that are not among `heads` are below a signed one
  async checkSigned(heads, cuts) {
    const { before, message } = this;
    const signed = signedHeads(before?.meta, this.previous);
    const gone = new Set(signed.filter((hash) => !heads.includes(hash)));
    if (gone.size === 0) return;
    let floor = Infinity;
    for (const hash of gone) {
      floor = Math.min(floor, (await this.held(hash)).depth);
    }
    const sources = signed.concat(signedHeads(message, message.heads));
    const kept = heads.filter((hash) => sources.includes(hash));
    if (kept.length === heads.length) return;
    const walk = new RevisionWalk(this.read, cuts);
    await walk.pushAll(kept);
    while (gone.size > 0 && walk.size > 0 && walk.top.depth > floor) {
      const { node, unlinked } = await walk.next().catch((error) => {
        throw this.missed(error);
      });
      if (unlinked === null) node.parents.forEach((hash) => gone.delete(hash));
    }
    if (gone.size > 0) throw unsignedReplacement();
  }

  // Two unsigned competing heads reconcile under the entity's policy, outside
  // every lock: reads take the read lock one by one, and the commit checks
  // the record again. A state the checks refuse leaves both heads
  async reconcile(heads) {
    const { internal, entity, message } = this;
    const options = { load: this.read };
    const merged = await reconcileHeads(
      internal,
      entity,
      message,
      heads,
      options,
    ).catch((error) => {
      throw this.missed(error);
    });
    if (!merged || heads.includes(merged.hash)) return null;
    try {
      await this.validate(merged.state, entity.version);
    } catch (error) {
      reportRefusal(internal, entity, message, error);
      return null;
    }
    this.load.remember(merged.hash, merged.node);
    return merged;
  }

  // The cuts a walk of this import stops at: those of the record and of the
  // peer whose parents neither came with it nor are in the history of the
  // local heads; `savedCuts` decides what the commit keeps. Any other is an
  // ordinary parent: a cut hides what is below it, so one that stayed after
  // its parent arrived would detach that parent's history. Only this
  // replica's retention cuts revisions it holds
  async keptCuts() {
    const { oldCuts, arrived, previous, read } = this;
    const cuts = [...new Set([...oldCuts, ...this.cuts])];
    const absent = cuts.filter((cut) => !arrived.has(cut));
    const stored = new Set();
    let floor = Infinity;
    for (const cut of absent) {
      const node = await read(cut);
      if (!node) continue;
      stored.add(cut);
      floor = Math.min(floor, node.depth);
    }
    const local = new Set();
    if (stored.size > 0) {
      const walk = new RevisionWalk(read, oldCuts);
      await walk.pushAll(previous);
      while (walk.top?.depth >= floor && local.size < stored.size) {
        const { hash } = await walk.next();
        if (stored.has(hash)) local.add(hash);
      }
    }
    return new Set(absent.filter((cut) => !local.has(cut)));
  }

  // The cuts to save once the walk has ended. A cut of the record goes only
  // when the walk reached its parent: this commit then publishes the parent or
  // it was held before, and it may be a head no longer. One that came but lies
  // below where the walk ended is not stored, so its cut stays. A cut of the
  // peer counts only on a keyframe that is published, and only when its parent
  // neither came nor is held here (`keptCuts`): an import never adds a cut at
  // a revision it can reach
  async savedCuts(cuts, published, reached) {
    const { oldCuts, arrived, read } = this;
    const isKept = (cut) =>
      cuts.has(cut) || (arrived.has(cut) && !reached.has(cut));
    const saved = new Set([...oldCuts].filter(isKept));
    for (const hash of published) {
      const cut = cutOf(await read(hash), cuts);
      if (cut !== null) saved.add(cut);
    }
    return saved;
  }

  async publish() {
    for (let attempt = 0; attempt < STALE_ATTEMPTS; attempt++) {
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

  // Local heads that the peer has had and follows with versions that do not
  // lead to them: retention cut what lay between. They are its past, not an
  // edit it never saw, which may stand beside them and stays. A signed one
  // stays too, and the others with it, as only a signature that follows it can
  // take it away. `cutDepth` is the depth of the highest cut in what the peer
  // sent, below which it may have had them
  async pastHeads(heads, cutDepth) {
    const { before, message, previous } = this;
    const isPrevious = (hash) => previous.includes(hash);
    const isOffered = (hash) => message.heads.includes(hash);
    const older = heads.filter((hash) => isPrevious(hash) && !isOffered(hash));
    const isAhead = message.heads.every((hash) => heads.includes(hash));
    if (!this.peerHeads || older.length === 0 || !isAhead) return [];
    const known = await this.peerHeads(before.meta);
    const past = older.filter((hash) => known.includes(hash));
    if (signedHeads(before.meta, past).length > 0) return [];
    // No cut above one of them: the history the peer has now is whole and does
    // not contain it. The peer lost it, as a node restored from a copy does
    for (const hash of past) {
      if ((await this.held(hash)).depth >= cutDepth) return [];
    }
    return past;
  }

  async apply() {
    const { internal, message, before, entity } = this;
    const { id, heads: advertised } = message;
    const isProving = addsSignature(message, before?.meta, this.previous);
    if (this.arrived.size === 0 && !isProving) {
      await this.guard(internal.observe, () => {});
      return false;
    }
    // The record is watched since the import began
    const position = importPosition(internal, this.access, message);
    const isExternal = this.access.hasValidator || internal.hasValidator;
    const validation = isExternal
      ? await this.guard(internal.observe, position)
      : null;
    const checkValidation = async () => {
      if (validation === null) return;
      const current = await position();
      if (current !== validation) throw staleValidation;
    };
    // One walk from the advertised and the local heads: it ends once every
    // queued revision is local, so it covers the new nodes and their bases
    const offered = new Set(advertised);
    const headsToKeep = new Set([...advertised, ...this.previous]);
    const cuts = await this.keptCuts().catch((error) => {
      throw this.missed(error);
    });
    // Revisions the peer knows to be below its heads, by what it sent. It
    // cannot see that one head descends from another through a parent it has
    // cut, nor say so of a revision this replica held already
    const below = new Set(advertised);
    const reached = new Set(advertised);
    // A local head can be the parent of a stored keyframe behind a cut that
    // ends here: the walk goes on down to it, to see that it is no head now
    // Follow even common heads down to a cut whose parent arrived.
    let floor = this.fillDepth;
    for (const hash of this.previous) {
      if (!this.oldCuts.has(hash) || cuts.has(hash)) continue;
      floor = Math.min(floor, (await this.held(hash)).depth);
    }
    // A keyframe does not lead to a parent that contradicts its depth. The one
    // the peer called cut there and sent all the same is then published, or
    // known to be held, only when the walk goes down to it another way
    for (const hash of this.cuts) {
      if (!this.arrived.has(hash)) continue;
      floor = Math.min(floor, (await this.held(hash)).depth);
    }
    let cutDepth = 0;
    const walk = new RevisionWalk(this.read, cuts);
    if ((await walk.pushAll(advertised, ADVERTISED)).length > 0) {
      throw this.changed(codedError('EPROTOCOL', 'Missing advertised head'));
    }
    await walk.pushAll(this.previous, LOCAL);
    const step = async () => {
      const isAbove = walk.size > 0 && walk.top.depth > floor;
      if (walk.count(ADVERTISED) === 0 && !isAbove) return null;
      // The parent of a stored keyframe is new when the cut between them
      // ends here. Any other revision above it had it in its history
      const top = await this.read(walk.top.hash);
      const isNew = top && this.arrived.has(cutOf(top, this.oldCuts));
      const reach = isNew ? ADVERTISED : walk.top.flags;
      const next = await walk.next(reach).catch((error) => {
        throw this.missed(error);
      });
      const { hash, flags, node, missing, unlinked } = next;
      if (missing.length > 0) {
        throw this.changed(codedError('EPROTOCOL', 'Missing revision base'));
      }
      // A cut hides revisions up to the depth of the parent of its keyframe
      const isCut = unlinked !== null || cutOf(node, cuts) !== null;
      const isNewCut = isCut && this.arrived.has(hash);
      if (isNewCut) cutDepth = Math.max(cutDepth, node.depth - 1);
      const isSent = this.arrived.has(hash) && !cutOf(node, this.cuts);
      if (unlinked !== null) {
        // A correct sender declares such a parent cut
        const isDeclared = this.compacted.has(hash);
        if (this.arrived.has(hash) && !isDeclared) throw invalidOrder();
        return { hash, flags };
      }
      const isBelow = below.delete(hash) && isSent;
      for (const parent of node.parents) {
        // Offered heads must not descend from one another
        if (isBelow && offered.has(parent)) {
          throw codedError(
            'EPROTOCOL',
            'Incomplete advertised revision ancestry',
          );
        }
        if (isBelow) below.add(parent);
        if (this.oldCuts.has(parent)) reached.add(parent);
        headsToKeep.delete(parent);
      }
      return { hash, flags };
    };
    // A chain the peer sent without a keyframe within the replay limits is
    // its fault; a base gone from under the replay is a change
    const replay = replayStates(this.read);
    const rebuild = async (hash) => {
      try {
        return await replay(hash);
      } catch (error) {
        if (error instanceof RangeError) {
          const reason = 'Revision replay limit exceeded';
          throw codedError('EPROTOCOL', reason, { cause: error });
        }
        if (error?.code === 'ECONFLICT') throw this.changed(error);
        return invalidBody(error);
      }
    };
    let current = null;
    let currentHash = null;
    // Only staged nodes whose rebuilt states were checked are published. The
    // local revisions the walk passes on its way need no second pass
    const isAdvertised = ({ flags }) => flags === ADVERTISED;
    const checked = [];
    for await (const { hash } of reverseWalk(walk, step, isAdvertised)) {
      if (this.staged.has(hash)) checked.push(hash);
      const { schema } = await this.held(hash);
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
    await this.checkSigned(heads, cuts);
    const saved = await this.savedCuts(cuts, checked, reached);
    const past = await this.pastHeads(heads, cutDepth);
    if (past.length > 0) {
      heads = heads.filter((hash) => !past.includes(hash));
      // As cuts they show the retention what lies below them
      if (entity.retention !== 'full') past.forEach((hash) => saved.add(hash));
    }
    const boundaries = [...saved].sort();
    const staged = { stage: this.stage, hashes: checked };
    // Revisions that came below a stored keyframe change no head and are
    // published all the same when the record keeps them: the history is whole
    // only with them
    const isKept = sameJson(heads, this.previous);
    const isSame = isKept && !isProving;
    if (isSame) {
      const isAdded = await this.guard(internal.observe, async () => {
        await checkValidation();
        // The walk has passed what the local heads reach: `checked` is new
        if (checked.length === 0) return false;
        return internal.keepsStaged(id, { ...staged, boundaries });
      });
      if (!isAdded) return false;
    }
    // The commit gives the record the current schema, which only a head of
    // that schema may bring: the value of another waits for its upgrade. The
    // refusal lets a later exchange ask for the record again
    let isCurrent = false;
    for (const hash of heads) {
      const { schema } = await this.held(hash);
      if (schema === entity.version) isCurrent = true;
    }
    if (!isCurrent) {
      throw codedError('ESCHEMA', 'Explicit schema upgrade required');
    }
    const additions = [];
    const origins = importOrigins(heads, this.previous);
    // Nothing is joined under a signature: nobody here signs the result
    const isSigned = isSignedRecord(message) || isSignedRecord(before?.meta);
    const isFilling = this.shared !== null && isKept;
    if (!isFilling && heads.length === 2 && !isSigned && !entity.authority) {
      const merged = await this.reconcile(heads);
      if (merged) {
        additions.push([merged.hash, merged.node]);
        heads = nextHeads(heads, merged.hash, merged.node);
        current = merged.state;
        currentHash = merged.hash;
      }
    }
    if (heads.length === 1 && heads[0] !== currentHash) {
      current = (await rebuild(heads[0])).state;
    }
    const command = receivedCommand(message, this.signal);
    const version = { heads, nodes: additions, state: current };
    const { plan, data } = versionPlan(command, entity, before, version);
    setProofs(plan, before?.meta, message);
    plan.origins = origins;
    plan.stale = this.recovery === true;
    plan.staged = staged;
    plan.retainLater = true;
    const previousBoundaries = [...this.oldCuts].sort();
    if (!sameJson(boundaries, previousBoundaries)) {
      Object.assign(plan, { boundaries, previousBoundaries });
    }
    const entry = { kind: 'revision', heads };
    await this.guard(internal.write, async () => {
      await checkValidation();
      await internal.commit(plan, entry, null, data);
      this.published = true;
    });
    await internal.retainLater(id);
    return true;
  }
}

const beginRevisionImport = async (
  storage,
  offer,
  access,
  signal,
  options = {},
) => {
  const internal = storage[SYNC_STORAGE];
  // Revision graphs travel only for history collections
  if (storage.entity(offer.entity).sync !== 'history') throw accessDenied();
  if (!validHeads(offer.heads) || offer.heads.length === 0) {
    throw codedError('EPROTOCOL', 'Invalid revision offer');
  }
  const revision = await logicalRevision(offer);
  if (revision !== offer.revision) {
    throw codedError('EPROTOCOL', 'Revision offer digest mismatch');
  }
  // The offer is authorized before any body is staged, and a deleted head
  // can publish only with the delete right. Bodies are authorized by their
  // rebuilt states at publication
  const meta = publicMeta(offer);
  if (!access.allowHistory(meta)) throw accessDenied();
  access.assert('write', meta);
  if (meta.deleted) access.assert('delete', meta);
  const message = await internal.verifyProof(offer);
  return internal.observe(async () => {
    signal.throwIfAborted();
    const { id } = message;
    const before = await internal.records.read(id);
    const entity = checkIncoming(storage, message, before, access);
    assertAuthority(entity, message, before);
    const oldCuts = new Set(await internal.records.boundaries(id));
    // Staged bodies and the stored ones the request names are reachable
    // from no head until publication, so a compaction meanwhile may remove
    // them: the import watches its record and then starts again
    const removals = internal.records.watch(id);
    const transfer = new RevisionImport(internal, {
      storage,
      before,
      entity,
      oldCuts,
      removals,
      message,
      access,
      signal,
      canRequest: Boolean(options.revisionNodes || options.charge),
      recovery: options.recovery === true,
      peerHeads: options.peerHeads ?? null,
      charge: options.charge ?? uncharged,
    });
    try {
      await transfer.start();
    } catch (error) {
      await transfer.release();
      throw error;
    }
    return transfer;
  });
};

// A change of the record during the call goes through `rebase`: a page
// the change refused is received again, and a transfer that starts over
// asks from the top. The staging lives as long as the call
const transferRevisions = async (transfer, message, options) => {
  const { revisionNodes } = options;
  let cursor = null;
  let page = null;
  let isPending = false;
  for (let stale = 0; ;) {
    try {
      while (!transfer.done) {
        if (!revisionNodes) {
          throw codedError('EPROTOCOL', 'Revision resolver is required');
        }
        if (!isPending) {
          const request = await transfer.request();
          page = await revisionNodes(message, cursor, request);
          isPending = true;
        }
        const next = page?.cursor;
        await transfer.receive(page?.nodes, page?.depth, next !== null);
        isPending = false;
        cursor = next;
        if (
          !transfer.done &&
          (typeof cursor !== 'string' || cursor.length > MAX_REVISION_CURSOR)
        ) {
          throw codedError('EPROTOCOL', 'Missing revision continuation');
        }
      }
      return await transfer.publish();
    } catch (error) {
      if (error !== staleImport) throw error;
      if (++stale === STALE_ATTEMPTS) throw changedThroughout();
      const goesOn = await transfer.rebase();
      if (!goesOn) {
        cursor = null;
        isPending = false;
      }
    }
  }
};

const importRevisions = async (storage, message, access, signal, options) => {
  const transfer = await beginRevisionImport(
    storage,
    message,
    access,
    signal,
    options,
  );
  try {
    return await transferRevisions(transfer, message, options);
  } finally {
    await transfer.release();
  }
};

const receiveWith = async (
  storage,
  internals,
  message,
  access,
  signal,
  options = {},
) => {
  signal?.throwIfAborted();
  const before = await internals.records.read(message.id);
  const entity = checkIncoming(storage, message, before, access);
  assertAuthority(entity, message, before);
  const revision =
    message.kind === 'delta'
      ? message.revision
      : await internals.records.revisionOf(message, message.state);
  if (revision !== message.revision) {
    throw codedError('EPROTOCOL', 'Record revision mismatch');
  }
  signal?.throwIfAborted();
  const grant = { ...access, signal: anySignal(access.signal, signal) };
  if (message.kind === 'state' || message.kind === 'delta') {
    return receiveMutable(internals, entity, message, before, grant);
  }
  if (message.kind === 'immutable') {
    return receiveImmutable(internals, entity, message, before, grant);
  }
  if (message.kind === 'versions') {
    return receiveVersions(internals, entity, message, before, grant, options);
  }
  throw codedError('EPROTOCOL', 'Unknown record message');
};

// Application validators run outside the record owner. Immutable-node staging
// and final publication each fence the authorized snapshot under that owner.
const prepareImport = async (storage, offered, access, signal, options) => {
  const internals = storage[SYNC_STORAGE];
  const position = importPosition(internals, access, offered);
  // A custom resolver is application code too: it never runs in the lock
  const external =
    access.hasValidator ||
    internals.hasValidator ||
    internals.hasResolver(offered.entity);
  const isFenced = external || isSignedRecord(offered);
  const isLocal = isFenced && !access.hasValidator;
  if (isLocal) internals.records.watch(offered.id);
  try {
    const fence = isFenced ? await internals.observe(position) : null;
    const message = await internals.verifyProof(offered);
    if (!external) {
      return await internals.write(async () => {
        const current = fence === null ? null : await position();
        if (current !== fence) throw staleImport;
        return receiveWith(
          storage,
          internals,
          message,
          access,
          signal,
          options,
        );
      });
    }
    const guard = (lock, operation) =>
      lock(async () => {
        signal?.throwIfAborted();
        access.signal.throwIfAborted();
        const current = await position();
        if (current !== fence) throw staleImport;
        return operation();
      });
    const { records: files } = internals;
    const records = {
      read: (...args) => guard(internals.observe, () => files.read(...args)),
      readNode: (...args) =>
        guard(internals.observe, () => files.readNode(...args)),
      counter: (...args) =>
        guard(internals.observe, () => files.counter(...args)),
      identityOf: (meta) => files.identityOf(meta),
      revisionOf: (meta, state) => files.revisionOf(meta, state),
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
      options,
    );
    if (!changed) await guard(internals.observe, () => {});
    return changed;
  } finally {
    if (isLocal) internals.records.unwatch(offered.id);
  }
};

const receiveRecord = async (storage, message, access, signal, options) => {
  checkIncoming(storage, message, null);
  checkReceivedState(message, storage[SYNC_STORAGE].stateBytes);
  for (let attempt = 0; attempt < STALE_ATTEMPTS; attempt++) {
    signal?.throwIfAborted();
    access.signal.throwIfAborted();
    try {
      return message.kind === 'revisions'
        ? await importRevisions(storage, message, access, signal, options)
        : await prepareImport(storage, message, access, signal, options);
    } catch (error) {
      if (error !== staleImport) throw error;
    }
  }
  throw changedThroughout();
};

const importPage = async (storage, records, options) => {
  const access = checkAccess(options.access);
  const selects = selectionMatcher(checkSelection(options.selection));
  const signal = anySignal(access.signal, options.signal);
  if (!Array.isArray(records) || records.length > PAGE_LIMIT) {
    throw codedError('ELIMIT', 'Invalid record page');
  }
  for (const record of records) {
    signal.throwIfAborted();
    // Nobody asked for it: the side that sends it breaks the exchange
    if (!selects(record)) {
      throw codedError('EPROTOCOL', 'Record is outside the selection');
    }
    try {
      await receiveRecord(storage, record, access, signal, options);
    } catch (error) {
      // A revoked grant or a closing store denies every record: it stops
      signal.throwIfAborted();
      if (!options.refuse || !REFUSALS.includes(error?.code)) throw error;
      await options.refuse(record, error);
    }
  }
  return true;
};

// A plain journal cursor of the current epoch is an ack: a session presents
// it only after the page it ended has been imported. Sealed scan
// cursors, foreign epochs and positions past the journal are ignored, as
// are anonymous grants; a lost ack only means less compaction
const acknowledgeCursor = async (storage, access, cursor, selection) => {
  const { replica } = access;
  if (replica === null || !isPlainObject(cursor)) return;
  const { epoch, seq } = cursor;
  if (!isUuid(epoch) || !isNatural(seq)) return;
  const internal = storage[SYNC_STORAGE];
  const current = await internal.observe(() => internal.journal.cursor());
  if (epoch !== current.epoch || seq > current.seq) return;
  const key = await clientKey(replica, checkSelection(selection));
  try {
    await internal.progress.ack(key, 'client', replica, seq);
  } catch (error) {
    internal.emit('error', error);
  }
};

// A pushed import goes on through changes of its record while it lives;
// one that must start over cannot, as the pushing side walks on
const rebased = async (entry, operation) => {
  for (;;) {
    try {
      return await operation();
    } catch (error) {
      if (error !== staleImport) throw error;
      if (++entry.stale === STALE_ATTEMPTS) throw error;
      const goesOn = await entry.transfer.rebase();
      if (!goesOn) throw error;
    }
  }
};

// `pending` lists the import used last at its end. One more import than the
// service or its client may have open takes the place of the one that waits
// for its pusher the longest, and `idle` milliseconds end such a wait. The
// bodies all imports of a client have staged take up to `stagedBytes`
const pushImports = (storage, limits) => {
  const { maxImports, clientImports, stagedBytes, idle } = limits;
  const pending = new Map();
  const releasing = new Set();
  const staged = new WeakMap();
  // `own` is what the import has staged with these bytes
  const chargeTo = (client) => (bytes, own) => {
    const total = (staged.get(client) ?? 0) + bytes;
    if (total > stagedBytes) {
      // It may fit later: a refusal would keep it from every later session
      if (own <= stagedBytes) {
        throw codedError('ECONFLICT', 'Other revision imports take the limit');
      }
      throw codedError('ELIMIT', 'Staged revisions exceed the client limit');
    }
    staged.set(client, total);
  };
  // An entry leaves at once; its staging is removed after, and an exchange
  // in flight releases its own import when it ends. Releases never reject
  const drop = (entry) => {
    clearTimeout(entry.timer);
    entry.signal.removeEventListener('abort', entry.abort);
    if (pending.get(entry.owner) === entry) pending.delete(entry.owner);
    const released = entry.transfer?.release() ?? Promise.resolve();
    releasing.add(released);
    return released.then(() => releasing.delete(released));
  };
  const dropIdle = (entry) => (entry.busy ? null : drop(entry));
  const wait = (entry) => {
    pending.delete(entry.owner);
    pending.set(entry.owner, entry);
    entry.timer = setTimeout(dropIdle, idle, entry);
    entry.timer.unref?.();
  };
  const makeRoom = (client) => {
    const entries = [...pending.values()];
    const own = entries.filter((entry) => entry.client === client);
    const isOwn = own.length >= clientImports;
    if (!isOwn && entries.length < maxImports) return null;
    const oldest = (isOwn ? own : entries).find(({ busy }) => !busy);
    if (oldest) return drop(oldest);
    throw codedError('ELIMIT', 'Pending revision import limit');
  };
  return {
    clear: () =>
      Promise.all([...[...pending.values()].map(dropIdle), ...releasing]),
    async exchange(message, access, client) {
      const owner = access.token;
      let entry = pending.get(owner);
      let released;
      if (entry?.busy) throw codedError('ECONFLICT', 'Revision import is busy');
      if (message?.offer) {
        released = entry ? drop(entry) : makeRoom(client);
        const { signal } = access;
        const id = createUuid();
        const abort = () => dropIdle(entry);
        const state = { busy: false, transfer: null, timer: null, stale: 0 };
        entry = { id, signal, abort, owner, client, ...state };
        signal.addEventListener('abort', abort, { once: true });
        pending.set(owner, entry);
      } else if (!entry || entry.id !== message?.id) {
        throw accessDenied();
      }
      entry.busy = true;
      clearTimeout(entry.timer);
      const { id } = entry;
      try {
        await released;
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
            { charge: chargeTo(client) },
          );
        } else {
          const { nodes, depth } = message;
          const more = message.more === true;
          const { transfer } = entry;
          await rebased(entry, () => transfer.receive(nodes, depth, more));
        }
        if (!entry.transfer.done) {
          const request = await entry.transfer.request();
          wait(entry);
          return { id, more: true, ...request };
        }
        await rebased(entry, () => entry.transfer.publish());
        await drop(entry);
        return { id, more: false };
      } catch (error) {
        await drop(entry);
        if (error === staleImport) {
          throw codedError(
            'ECONFLICT',
            'Storage changed during revision import',
          );
        }
        // The pusher lists a refused record and goes on; a revoked grant
        // or a closing store denies every record, so it still stops
        const isRefusal = REFUSALS.includes(error?.code);
        if (!isRefusal || entry.signal.aborted) throw error;
        return { id, more: false, refused: error.code };
      } finally {
        entry.busy = false;
        if (entry.signal.aborted) await drop(entry);
      }
    },
  };
};

module.exports = {
  acknowledgeCursor,
  importPage,
  pushImports,
};
