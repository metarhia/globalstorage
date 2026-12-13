'use strict';

const { codedError } = require('./format.js');
const { canonical, copyJson, createUuid, isUuid } = require('./format.js');
const { isRecordId } = require('./format.js');
const { isPlainObject, readField, isDigest } = require('./format.js');
const { sameJson, isSortedDigests } = require('./format.js');
const { readJsonState, writeJsonState } = require('./fsi-common.js');
const { measureUsage, totalUsage } = require('./usage.js');
const { createMemoryFiles } = require('./fsi-memory.js');
const { openFiles } = require('./fsi-node.js');
const { Journal } = require('./journal.js');
const { RECORD_FORMAT, RecordFiles } = require('./records.js');
const { isConflicted, recordRevision, prepareRecord } = require('./records.js');
const {
  DEFAULT_ENTITY,
  normalizeSchema,
  validateData,
} = require('./schema.js');
const { schemaError, SYSTEM_ENTITIES } = require('./schema.js');
const { SYNC_POLICIES, hasVersions } = require('./schema.js');
const {
  Collection,
  createView,
  conflictError,
  READ_ENTITY_SNAPSHOT,
  LOCK_VIEW,
  OPEN_VIEW_EDIT,
} = require('./views.js');
const { merge, latestTime, change, increment } = require('./crdt.js');
const { isDelta, kindOf, crdtNodeAt, emptyMutable } = require('./crdt.js');
const { mutableData, createMutable, deleteMutable } = require('./crdt.js');
const { joinMutable } = require('./crdt.js');
const { createRevision, reconstruct, nextHeads } = require('./revisions.js');
const { describeGraph, mergeRevisions } = require('./revisions.js');
const { compactPlan, memoLoad, RevisionWalk } = require('./revisions.js');
const { reverseWalk, replayStates } = require('./revisions.js');
const { nextClock, mergeVersions, maximalVersions } = require('./revisions.js');
const { nextDot, clockCounter, joinClocks } = require('./revisions.js');
const { findMergeBase, versionMergeBase } = require('./revisions.js');
const { IndexSet, MemoryIndex, normalizeIndexes } = require('./indexes.js');
const { IdbIndex } = require('./index-idb.js');
const { normalizeQuery, runQuery } = require('./query.js');
const { BinaryStore, binaryIdentity } = require('./binary.js');
const { BINARY_PROTECTED } = require('./binary.js');
const { KeyStore, keyAccess, keySigner } = require('./keys.js');
const { lockedError } = require('./keys.js');
const { openChain, chainExists, auditData } = require('./chain.js');
const { Checkpoints } = require('./checkpoints.js');
const { checkContractRead } = require('./contract.js');
const { recordProof, verifyRecordProof } = require('./record-auth.js');
const { Synchronization, SYNC_STORAGE } = require('./sync.js');
const { ReplicaProgress, checkAbsence } = require('./replicas.js');
const { retentionPlan, revisionConfig } = require('./retention.js');
const { conflictPolicyOf, ConflictResolvers } = require('./conflicts.js');
const { ConflictAnnotations, conflictKey } = require('./conflicts.js');
const { analyzeConflict, conflictDescriptor } = require('./conflicts.js');
const { decideResolution, conflictChanged } = require('./conflicts.js');
const { reconcilePlan, runResolver } = require('./conflicts.js');
const { mergeRefusal } = require('./conflicts.js');
const { EditRegistry, editParents } = require('./editing.js');
const { editBaseUnavailable } = require('./editing.js');

// A protected value is published only in the key session it was read in
const isFrontierEdit = (edit) =>
  isPlainObject(edit) &&
  Object.keys(edit).length === 2 &&
  isUuid(edit.session) &&
  isSortedDigests(edit.base, 16);

// A staged write of record `id` whose application validation runs outside
// the records lock
class PendingValidation {
  constructor(id, validate, publish, isProtected) {
    this.id = id;
    this.validate = validate;
    this.publish = publish;
    this.isProtected = isProtected;
  }
}

const VALIDATION_ATTEMPTS = 8;
const RESTART_VALIDATION = Symbol('restart validation');

const DEFAULT_ROOT = 'gs';
const STATE_FOLDER = 'state';
const CHECKPOINT_KEY = 'audit-checkpoint';
const FRONTIER_FILE = 'frontier.json';
const INTERRUPTED_READ = Symbol('interrupted read');
const RETAIN_LIMIT = 256;
const MAX_RETAIN = 4096;
const RECORD_SLOT = /^[0-9a-f]{64}$/;
// A base read before the session file is written may be compacted before
// it: the session is then opened again on the current heads
const EDIT_ATTEMPTS = 3;

// A retention failure names its record and keeps the cause's code
const retentionError = (id, cause) => {
  const message = `Retention skipped record ${id}`;
  const error = codedError(cause?.code, message, { cause });
  error.id = id;
  return error;
};

// The message of a corruption the operation meets, '' when it meets none
const corruption = async (operation) => {
  try {
    await operation();
    return '';
  } catch (error) {
    if (error?.code !== 'ECORRUPT') throw error;
    return error.message;
  }
};

const sameMembers = (list, set) =>
  list.length === set.size && list.every((item) => set.has(item));
const openFileSystems = new WeakSet();
const MUTATIONS = ['insert', 'set', 'update', 'delete', 'increment', 'swap'];

const storageClosed = () => codedError('ECLOSED', 'Storage is closed');

// A storage closed because its owner was replaced says so, so that clients
// reconnect instead of retrying
const closedBy = (reason) =>
  reason?.code === 'ESTALE'
    ? codedError('ESTALE', 'Storage owner changed. Reconnect before retrying.')
    : storageClosed();

const commandOf = (op, id, data, options) => ({ op, id, data, options });

const scopeOf = (command, entity, before) =>
  before?.meta.scope ?? command.options.scope ?? entity.scope;

const LOCAL_MODES = ['policy', 'evict'];

// A record is local or follows its collection's policy
const planOf = (command, entity, before, state, isDeleted) => {
  const options = command.options;
  const policy = before?.meta.sync ?? options.sync ?? entity.sync;
  if (policy !== 'local' && policy !== entity.sync) {
    throw schemaError('Invalid synchronization policy for this entity');
  }
  return {
    id: command.id,
    entity,
    scope: scopeOf(command, entity, before),
    state,
    deleted: isDeleted,
    heads: before?.meta.heads ?? [],
    nodes: [],
    // This replica's highest dot counter for a versioned snapshot record,
    // kept before its heads are dropped
    counter: 0,
    sync: policy,
    before,
    signal: options.signal,
    evidence: options.evidence,
    sign: options.sign,
    proof: options.proof,
    origin: options.origin ?? 'local',
    // Policy changes and evictions only rewrite local state
    mode: LOCAL_MODES.includes(command.op) ? command.op : 'write',
  };
};

// An unchanged record still commits to upgrade, add evidence or add a proof
const forcesCommit = (command, before) =>
  command.upgrade ||
  command.options.evidence ||
  (command.options.sign && !before?.meta.proof);

const queryMeta = (meta) => {
  const { id, entity, scope, strategy, schema, revision, deleted } = meta;
  return { id, entity, scope, strategy, schema, revision, deleted };
};

const markBinaryReferences = (value, namespace, marked) => {
  if (value === null || typeof value !== 'object') return;
  if (value.namespace === namespace) {
    const identity = binaryIdentity(value);
    if (identity !== null) marked.add(identity);
  }
  const fields = Object.values(value);
  for (let i = 0; i < fields.length; i++) {
    markBinaryReferences(fields[i], namespace, marked);
  }
};

// Heads of a versioned snapshot record: the versions no other one follows
const versionHeads = (nodes) => {
  const versions = [];
  for (const entry of nodes) {
    versions.push({ hash: entry[0], seen: entry[1].clock.seen });
  }
  return maximalVersions(versions)
    .map((version) => version.hash)
    .sort();
};

// Reads the versions of a record for a conflict: states, and the strict
// merge base of its sync policy, with the default replay limits
const conflictGraph = (entity, load) => {
  const isVersion = hasVersions(entity);
  return {
    state: (hash) => reconstruct(hash, load),
    base: (left, right) =>
      isVersion
        ? versionMergeBase(left, right, load)
        : findMergeBase(left, right, load),
  };
};

const nextVersionHeads = async (heads, created, load) => {
  const nodes = [[created.hash, created.node]];
  for (const hash of heads) nodes.push([hash, await load(hash)]);
  return versionHeads(nodes);
};

const auditOperation = (plan, before) => {
  if (plan.mode === 'evict') return 'evict';
  if (plan.deleted) return 'delete';
  return before ? 'update' : 'insert';
};

const changedKeys = (before, after) => {
  const keys = new Set(Object.keys(before ?? {}));
  const next = Object.keys(after ?? {});
  for (let i = 0; i < next.length; i++) keys.add(next[i]);
  return keys;
};

// Only `delete` removes a record: every other write carries an object
const DATA_OPS = ['insert', 'set', 'update', 'swap'];

const checkCommandData = ({ op, data }) => {
  if (!DATA_OPS.includes(op)) return;
  const fields = op === 'swap' ? data?.changes : data;
  if (!isPlainObject(fields)) {
    throw schemaError('Record data must be an object');
  }
};

const matchesExpected = (data, expected) => {
  const keys = Object.keys(expected);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    const path = key.split('.');
    if (!sameJson(readField(data, path), expected[key])) return false;
  }
  return true;
};

// Members of the `FileSystem` contract: a custom file system without one
// fails at open, not at the first operation that needs it
const FILE_METHODS = [
  'estimate',
  'read',
  'write',
  'remove',
  'move',
  'list',
  'measure',
  'readFolder',
  'lock',
  'tryLock',
  'protect',
  'close',
];
const BINARY_METHODS = [
  'read',
  'write',
  'open',
  'size',
  'truncate',
  'remove',
  'bodies',
];

const checkFiles = (files) => {
  const isObject = (value) => typeof value === 'object' && value !== null;
  if (!isObject(files) || !isObject(files.binary)) {
    throw new TypeError('Invalid file system');
  }
  for (const name of FILE_METHODS) {
    if (typeof files[name] !== 'function') {
      throw new TypeError(`File system lacks ${name}()`);
    }
  }
  for (const name of BINARY_METHODS) {
    if (typeof files.binary[name] !== 'function') {
      throw new TypeError(`File system lacks binary.${name}()`);
    }
  }
  return files;
};

const openStorageFiles = (options) => {
  if (options.files) return checkFiles(options.files);
  if (options.memory === true) return createMemoryFiles();
  const location = options.path ?? DEFAULT_ROOT;
  if (typeof location !== 'string' || location.length === 0) {
    throw new TypeError('Persistent storage needs a path');
  }
  return openFiles(location, options);
};

const matchesOptions = (meta, options) =>
  (options.entity === undefined || options.entity === meta.entity) &&
  (options.scope === undefined || options.scope === meta.scope) &&
  (options.revision === undefined || options.revision === meta.revision);

const matchesTarget = (meta, entity, command) => {
  const { entity: name, scope, revision } = command.options;
  if (meta && name !== undefined && name !== meta.entity) {
    throw codedError('EENTITY', `Record ${meta.id} is another entity`);
  }
  if (meta && scope !== undefined && scope !== meta.scope) {
    throw codedError('ESCOPE', 'Record scope conflicts');
  }
  if (meta && meta.schema !== entity.version && !command.upgrade) {
    throw schemaError('Explicit schema upgrade required');
  }
  if (revision === undefined) return true;
  if (revision === null) return !meta || meta.deleted;
  return meta?.revision === revision;
};

const mutableChanges = (command, current) => {
  const { op, data } = command;
  if (op === 'increment') return { [data.field]: undefined };
  if (op === 'swap') return data.changes;
  if (op === 'update') return data;
  if (op !== 'set' && op !== 'insert') return {};
  const result = {};
  const keys = changedKeys(current, data);
  for (const key of keys) result[key] = data[key];
  return result;
};

const auditPayload = (envelope, before, plan) => {
  const { meta } = envelope;
  const payload = auditData({
    id: meta.id,
    entity: meta.entity,
    operation: auditOperation(plan, before),
    previous: before?.meta.revision ?? null,
    revision: meta.revision,
    checksum: plan.mode === 'evict' ? null : meta.checksum,
    schema: meta.schema,
    origin: plan.origin,
    sequence: meta.seq,
  });
  if (plan.evidence) payload.evidence = plan.evidence;
  return payload;
};

// A declared kind wins; an undeclared field keeps the kind it already has
const fieldKind = (entity, state, field, fallback) => {
  const declared = entity.fields.get(field)?.crdt;
  if (declared) return declared;
  const path = ['fields'].concat(field.split('.'));
  return kindOf(crdtNodeAt(state, path)) ?? fallback;
};

const fieldsDelta = (command, entity, state, current, stamp) => {
  if (command.op === 'increment') {
    const { field, amount } = command.data;
    const path = ['fields'].concat(field.split('.'));
    const kind = fieldKind(entity, state, field, 'counter');
    if (kind === 'g-counter' && amount < 0) {
      throw new RangeError('Grow-only counter cannot decrease');
    }
    if (kind === 'lww') {
      const value = readField(current ?? {}, field.split('.'));
      if (!Number.isSafeInteger(value)) {
        throw schemaError(`Field ${field} is not an integer`);
      }
      return change(state, path, kind, value + amount, stamp);
    }
    return increment(state, path, amount, stamp);
  }
  // change() rejects non-JSON with a TypeError and copies what it keeps
  const changes = mutableChanges(command, current);
  let delta = {};
  const keys = Object.keys(changes);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    const kind = fieldKind(entity, state, key, 'lww');
    const part = change(state, ['fields', key], kind, changes[key], stamp);
    delta = merge(delta, part);
  }
  return delta;
};

// A deletion retires every creation it is later than, fields it never saw
// included; a creation starts empty and competes with deletions by stamp;
// an edit lands in the creations it saw
const mutableDelta = (command, entity, state, current, stamp) => {
  if (command.op === 'delete') return deleteMutable(stamp);
  if (current !== null) {
    return fieldsDelta(command, entity, state, current, stamp);
  }
  const created = fieldsDelta(command, entity, {}, null, stamp);
  return createMutable(created.fields ?? {}, stamp);
};

const projectionDelta = (previous, data) => {
  if (data === null) return null;
  const delta = {};
  const keys = changedKeys(previous, data);
  for (const key of keys) {
    const after = data[key];
    if (!sameJson(previous?.[key], after)) delta[key] = after ?? null;
  }
  return copyJson(delta);
};

// Persisted indexes dominate when present: memory ones add only their rows
const mergeIndexUsage = (found) => {
  const merged = { files: 0, estimated: true, ...found[0] };
  for (const item of found.slice(1)) {
    merged.entries += item.entries;
    if (merged.logical !== null) merged.logical += item.logical;
  }
  return merged;
};

class Storage {
  #files = null;
  #records = null;
  #journal = null;
  #progress = null;
  #entities = null;
  #indexes = null;
  #privateIndexes = new Map();
  #chain = null;
  #auditReader = null;
  #checkpoints = null;
  #binary = null;
  #keys = null;
  #signer = null;
  #checkpointSigner = null;
  #auth = null;
  #sync = null;
  #internals = null;
  #schema = null;
  #replica = '';
  #sequence = 0;
  #history = 0;
  #eviction = 0;
  #clock = 0;
  #frontierBlock = null;
  #failure = null;
  #opening = null;
  #ownsFiles = false;
  #closing = null;
  #lifetime = new AbortController();
  #owner = null;
  #onOwnerEnd = null;
  #admitted = new Set();
  #listeners = new Map();
  #subscriptions = new Map();
  #views = new Map();
  #collectedViews = new FinalizationRegistry((id) => {
    if (!this.#views.get(id)?.deref()) this.#views.delete(id);
  });
  #validate = null;
  #resolvers = null;
  #policies = new Map();
  #edits = null;
  #annotations = null;
  #options = null;
  #interrupted = null;
  // The edit session that the last committed write moved, from the
  // publication frontier, until the registry has it
  #frontierEdit = null;
  // The staged list an interrupted publication names, kept from the sweep
  #stagedList = null;
  // Staged lists this process wrote, until a commit or a recovery no
  // longer needs them; the sweep on open takes those of earlier processes
  #lists = new Set();
  // Record reads for queries and index builds. Callers hold the record lock;
  // a scan given `observe` takes it for each batch instead.
  #source = {
    generation: () => this.#sequence,
    getMany: (ids) => Promise.all(ids.map((id) => this.#queryRead(id))),
    scan: (filter, observe) => this.#scanRecords(filter, observe),
  };

  constructor(files, options) {
    this.#files = files;
    this.#owner = files.owner ?? null;
    this.#options = options;
    this.#schema = options.schema ?? null;
    this.#validate = options.validate ?? null;
    const reserved = Object.getOwnPropertyNames(Storage.prototype);
    this.#entities = normalizeSchema(this.#schema, reserved);
    // Unattended conflict policies, with resolvers that are local code
    this.#resolvers = new ConflictResolvers(options.resolvers ?? {});
    for (const entity of this.#entities.values()) {
      const policy = conflictPolicyOf(entity, this.#resolvers);
      if (policy !== null) this.#policies.set(entity.name, policy);
    }
    this.#keys = new KeyStore(files, {
      unlockKey: options.unlockKey,
      validateUnlock: options.validateUnlock,
    });
    // One signer per storage: a key store signer resolves its version once
    this.#signer = keySigner(options.signer ?? null, this.#keys);
    const { resolveSigner } = options;
    this.#auth = { resolveSigner, signer: this.#signer };
    this.#records = new RecordFiles(files, {
      ...options,
      keys: this.#keys,
      entities: this.#entities,
      verifyRecord: (envelope) => this.#verifyProof(envelope),
      verifyAudit: (id, envelope) => this.#verifyAudit(id, envelope),
    });
    this.#journal = new Journal(files, options);
    this.#annotations = new ConflictAnnotations(files, {
      onError: (error) => this.#emit('error', error),
    });
    const absence = checkAbsence(options.absence);
    this.#progress = new ReplicaProgress(files, absence);
    const all = normalizeIndexes(this.#entities);
    const source = this.#source;
    const definitions = [];
    for (const [name, group] of Map.groupBy(all, (item) => item.entity)) {
      // Keys of encrypted values stay in memory
      if (this.entity(name).encrypt) {
        const indexes = new IndexSet(group, new MemoryIndex(), source);
        this.#privateIndexes.set(name, indexes);
      } else {
        definitions.push(...group);
      }
    }
    const hasIdb = files.indexedDB && typeof indexedDB !== 'undefined';
    const protect = (task) => files.protect(task);
    const backend = hasIdb
      ? new IdbIndex(definitions, files.root, protect)
      : new MemoryIndex();
    this.#indexes = new IndexSet(definitions, backend, source);
    this.#binary = new BinaryStore(files, {
      ...options.binary,
      keys: this.#keys,
    });
    // A lock drops protected plaintext at once and again after its drain;
    // the hooks only reset memory: they never lock, wait or take a lock
    const forget = () => this.#forgetProtected();
    keyAccess(this.#keys).watch({ lock: forget, wipe: forget });
  }

  // Private indexes start unbuilt on new memory, so an index build that
  // is still running fills a table nobody reads; record views of
  // encrypted entities drop their data, emit `locked` and are disposed
  #forgetProtected() {
    for (const indexes of this.#privateIndexes.values()) {
      indexes.invalidate();
      indexes.backend = new MemoryIndex();
    }
    const views = [];
    for (const reference of this.#views.values()) {
      const view = reference.deref();
      if (view && this.#entities.get(view.entity)?.encrypt) views.push(view);
    }
    for (let i = 0; i < views.length; i++) views[i][LOCK_VIEW]();
  }

  // Protected data reaches watchers only in the session that produced it
  #isCurrent(session, entityName) {
    if (!this.#entities.get(entityName)?.encrypt) return true;
    const keys = this.#keys;
    return keys.session === session && !session.signal.aborted;
  }

  open() {
    if (this.#closing) return Promise.reject(this.#closedError());
    if (this.#opening) return this.#opening;
    const files = this.#files;
    if (openFileSystems.has(files)) {
      return Promise.reject(codedError('EBUSY', 'Storage is already open'));
    }
    const ownerSignal = this.#owner?.signal;
    if (ownerSignal?.aborted) {
      return Promise.reject(closedBy(ownerSignal.reason));
    }
    openFileSystems.add(files);
    this.#ownsFiles = true;
    // The storage lives as long as its owner: replacement or close ends it.
    // A failed close stays on the promise close() returns
    if (ownerSignal) {
      // A replaced owner drops its keys at once
      this.#onOwnerEnd = () => {
        keyAccess(this.#keys).close();
        this.#shutdown(ownerSignal.reason).catch(() => {});
      };
      ownerSignal.addEventListener('abort', this.#onOwnerEnd, { once: true });
    }
    // Key store recovery settles an interrupted re-protection before any
    // record is read, outside every boundary and lock
    const keys = keyAccess(this.#keys);
    this.#opening = keys
      .recover()
      .then(() => this.#files.lock('records', 'exclusive', () => this.#open()))
      .catch(async (error) => {
        await this.#closeFiles().catch(() => {});
        throw error;
      });
    return this.#opening;
  }

  // Each recovery or metadata step is its own protected boundary: a new
  // owner between two of them finds what a crash there would leave
  async #open() {
    const files = this.#files;
    await files.protect(() => this.#openMeta());
    this.#indexes.backend.replica = this.#replica;
    if (await this.#opensChain()) await this.#ensureChain();
    await this.#checkpoints?.requireTail();
    await this.#recover();
    // No import of an earlier owner survives it: its staging goes before
    // this one takes any position, but for the list recovery still needs
    const kept = this.#stagedList;
    const swept = await files.protect(() => this.#records.sweepStaging(kept));
    // The next commit's frontier no longer needs the kept list
    if (kept !== null) this.#lists.add(kept);
    await files.protect(() => this.#journal.load(this.#sequence));
    const problems = await this.#progress.load();
    problems.push(...swept);
    this.#edits = new EditRegistry(files, {
      replica: this.#replica,
      changed: (target) => this.#editingChanged(target),
      onError: (error) => this.#emit('error', error),
    });
    const damaged = await files.protect(() => this.#edits.load());
    problems.push(...damaged);
    await this.#settleEdit(problems);
    await this.#indexes.adopt();
    this.#createCollections();
    // Reported once the caller can listen: damaged progress opens anyway
    if (problems.length > 0) this.#reportLater(problems);
    return this;
  }

  async #openMeta() {
    const meta = await readJsonState(this.#files, STATE_FOLDER, 'meta.json');
    if (meta) {
      if (meta.format !== RECORD_FORMAT || !isUuid(meta.replica)) {
        throw codedError('ECORRUPT', 'Unsupported storage metadata');
      }
      this.#replica = meta.replica;
      return;
    }
    this.#replica = createUuid();
    const created = Date.now();
    const value = { format: RECORD_FORMAT, replica: this.#replica, created };
    await writeJsonState(this.#files, STATE_FOLDER, 'meta.json', value);
  }

  // System entities open the chain lazily, on their first audited write
  async #needsChain() {
    if (this.#options.audit === true) return true;
    for (const entity of this.#entities.values()) {
      const isSystem = SYSTEM_ENTITIES.includes(entity.name);
      if (entity.isAudited && !isSystem) return true;
    }
    return chainExists(this.#files);
  }

  // A new chain of a key store signer starts at the first audited write:
  // its genesis block needs the private key, which opening never waits for
  async #opensChain() {
    const isNeeded = await this.#needsChain();
    if (!isNeeded) return false;
    if (!this.#signer?.isStored) return true;
    return chainExists(this.#files);
  }

  // Opening needs only public keys: signers use their private keys for
  // each signature
  async #ensureChain() {
    if (this.#chain) return this.#chain;
    const keyStore = this.#keys;
    const signer = this.#signer;
    const files = this.#files;
    const chain = await openChain({ files, signer, keyStore });
    const checkpointSigner =
      keySigner(this.#options.checkpointSigner ?? null, keyStore) ??
      signer ??
      keySigner({ keyId: CHECKPOINT_KEY }, keyStore);
    this.#checkpointSigner = checkpointSigner;
    const options = {
      ...this.#options.checkpoints,
      signer: checkpointSigner,
      keyStore,
      retention: this.#options.retention,
      retainBlock: async (hash, data, isRecord) => {
        if (hash === this.#frontierBlock) return true;
        if (data?.type === 'invocation' || data?.evidence) return true;
        if (!isRecord) return false;
        const latest = await chain.latestRecord(data.id);
        return latest?.hash === hash && latest.checksum !== null;
      },
    };
    this.#checkpoints = new Checkpoints(files, chain, options);
    this.#chain = chain;
    this.#auditReader = Object.freeze({
      id: chain.id,
      head: () => this.#observe(() => chain.head()),
      readBlock: (hash) => this.#observe(() => chain.readBlock(hash)),
      validate: (settings) => this.validate(settings),
    });
    return chain;
  }

  // Only the frontier record is read: generation comes from the frontier.
  // Reading it may ask the application to resolve a signer, so the repair
  // that follows is a boundary of its own
  async #recover() {
    const files = this.#files;
    const frontier = await readJsonState(files, STATE_FOLDER, FRONTIER_FILE);
    if (frontier === undefined) {
      this.#frontierBlock = null;
      const audited = await this.#chain?.recordRoot();
      if (this.#sequence || audited) {
        throw codedError('ECORRUPT', 'Missing publication frontier');
      }
      return null;
    }
    if (
      !isPlainObject(frontier) ||
      !isRecordId(frontier.id) ||
      !isDigest(frontier.revision) ||
      (frontier.previous !== null && !isDigest(frontier.previous)) ||
      (frontier.block !== null && !isDigest(frontier.block)) ||
      (frontier.auditBase !== null && !isDigest(frontier.auditBase)) ||
      !Number.isSafeInteger(frontier.seq) ||
      frontier.seq < 1 ||
      !Number.isSafeInteger(frontier.clock) ||
      frontier.clock < 0 ||
      !Number.isSafeInteger(frontier.eviction) ||
      frontier.eviction < 0 ||
      frontier.eviction >= frontier.seq ||
      !Array.isArray(frontier.nodes) ||
      !frontier.nodes.every(isDigest) ||
      (frontier.staged !== undefined && !isUuid(frontier.staged))
    ) {
      throw codedError('ECORRUPT', 'Invalid publication frontier');
    }
    const envelope = await this.#records.inspect(frontier.id);
    if (envelope && envelope.meta.seq > frontier.seq) {
      throw codedError('ECORRUPT', 'Record is ahead of its frontier');
    }
    const isCommitted =
      frontier.evicted === true
        ? !envelope
        : envelope?.meta.seq === frontier.seq;
    if (
      !isCommitted &&
      (envelope?.meta.revision ?? null) !== frontier.previous
    ) {
      throw codedError('ECORRUPT', 'Previous record contradicts frontier');
    }
    if (
      isCommitted &&
      envelope &&
      (envelope.meta.revision !== frontier.revision ||
        envelope.meta.audit !== frontier.block)
    ) {
      throw codedError('ECORRUPT', 'Record contradicts publication frontier');
    }
    this.#sequence = isCommitted ? frontier.seq : frontier.seq - 1;
    const isStaged = !isCommitted && frontier.staged !== undefined;
    this.#stagedList = isStaged ? frontier.staged : null;
    this.#eviction = frontier.eviction;
    // Advisory: checked when the registry takes it, never failing recovery
    const hasEdit = isCommitted && frontier.edit !== undefined;
    this.#frontierEdit = hasEdit
      ? { id: frontier.id, edit: frontier.edit }
      : null;
    if (isCommitted && frontier.evicted) this.#eviction = frontier.seq;
    this.#clock = frontier.clock;
    if (frontier.block) await this.#ensureChain();
    const repair = () => this.#repair(frontier, envelope, isCommitted);
    this.#frontierBlock = await this.#files.protect(repair);
    return isCommitted ? envelope : null;
  }

  async #repair(frontier, envelope, isCommitted) {
    if (frontier.block) {
      const verify = (data, block) => {
        if (
          block.record !== true ||
          data?.type !== 'record' ||
          data.id !== frontier.id ||
          data.sequence !== frontier.seq ||
          data.revision !== frontier.revision ||
          data.previous !== frontier.previous ||
          (data.operation === 'evict') !== (frontier.evicted === true)
        ) {
          throw codedError(
            'ECORRUPT',
            'Audit block contradicts publication frontier',
          );
        }
      };
      await this.#chain.recover(frontier.block, isCommitted, { verify });
    }
    const expectedRoot = (isCommitted && frontier.block) || frontier.auditBase;
    const currentRoot = await this.#chain?.recordRoot();
    if ((currentRoot ?? null) !== expectedRoot) {
      throw codedError('ECORRUPT', 'Audit root contradicts the frontier');
    }
    await this.#verifyAudit(frontier.id, envelope);
    // A commit cut before its record write leaves only the nodes it added,
    // which nothing reaches; a node stored before it is never listed. Those
    // it moved from an import's staging are named in the staged list
    if (!isCommitted) {
      const { id } = frontier;
      const staged = this.#stagedList;
      const moved = staged
        ? await this.#records.readStagedList(staged, id)
        : [];
      for (const hash of frontier.nodes.concat(moved)) {
        await this.#records.removeNode(id, hash);
      }
    }
    if (isCommitted && frontier.evicted && frontier.strategy === 'versioned') {
      await this.#records.purgeNodes(frontier.id);
    }
    return expectedRoot;
  }

  // A crash, or an interruption, between a committed write and its session
  // file leaves the session on its previous base, an ancestor of the head
  // it wrote: the next write would conflict with its own previous one. The
  // frontier names the session and its new base; a failure is reported
  // The field is advisory: one that is malformed, or names nodes the
  // record does not hold, is ignored and reported
  async #settleEdit(problems = null) {
    const found = this.#frontierEdit;
    this.#frontierEdit = null;
    if (!found || !this.#edits) return;
    const { id, edit } = found;
    try {
      if (!isFrontierEdit(edit)) {
        throw codedError('ECORRUPT', 'Invalid edit in publication frontier');
      }
      // Only the heads the last write left: an older stored node would move
      // a session behind what the record already shows
      const heads = (await this.#records.inspect(id))?.meta.heads ?? [];
      const isCurrent =
        edit.base.length > 0 && edit.base.every((hash) => heads.includes(hash));
      if (!isCurrent) {
        throw codedError('ECORRUPT', 'Frontier edit base is not the heads');
      }
      await this.#edits.settle(edit.session, id, edit.base);
    } catch (error) {
      if (problems) problems.push(error);
      else this.#emit('error', error);
    }
  }

  // Best effort: a list left behind is swept by the next open
  async #dropLists(kept) {
    for (const stage of [...this.#lists]) {
      if (stage === kept) continue;
      try {
        await this.#records.dropStagedList(stage);
        this.#lists.delete(stage);
      } catch (error) {
        if (error?.code === 'ESTALE' || error?.code === 'ECLOSED') return;
        this.#emit('error', error);
      }
    }
  }

  // Committed state is read again after an interrupted commit
  async #reload() {
    this.#records.forget();
    const record = await this.#recover();
    await this.#dropLists(this.#stagedList);
    await this.#settleEdit();
    await this.#files.protect(() => this.#journal.reload(this.#sequence));
    return record;
  }

  async #resumeInterrupted() {
    if (!this.#failure) return;
    const missed = this.#interrupted;
    const record = await this.#reload();
    // Recover may set the sequence before a journal repair fails. Keep the
    // intended sequence and eviction metadata through retries.
    const committed = this.#sequence === missed.seq;
    const meta = record?.meta ?? missed;
    let data = null;
    // Recovery holds no key: an encrypted record's private index is built
    // again on its next use, and its watchers learn of the commit as meta
    const isSealed = Boolean(record) && !Object.hasOwn(record, 'state');
    const session = this.#keys.session;
    if (committed) {
      const { id, entity, seq: generation } = meta;
      if (isSealed) {
        this.#privateIndexes.get(entity)?.invalidate();
      } else if (record && !meta.deleted && !isConflicted(meta)) {
        data = await this.#materialize(record);
      }
      const change = { id, entity, generation, after: data };
      await this.#files.protect(() => this.#applyIndexes(change, session));
    }
    this.#interrupted = null;
    this.#failure = null;
    if (committed) {
      const isMetaOnly = isSealed || !this.#isCurrent(session, meta.entity);
      this.#notify(meta, null, data, 'recovery', isMetaOnly);
      this.#emit('recover', { generation: this.#sequence });
    }
  }

  #createCollections() {
    for (const name of this.#entities.keys()) {
      if (name === 'contract') continue;
      if (name in this) continue;
      Object.defineProperty(this, name, {
        value: new Collection(this, name),
        enumerable: true,
      });
    }
  }

  get replica() {
    return this.#replica;
  }

  get schema() {
    return this.#schema;
  }

  get binary() {
    this.#assertOpen();
    return this.#binary;
  }

  get keys() {
    this.#assertOpen();
    return this.#keys;
  }

  get chain() {
    return this.#auditReader;
  }

  get checkpoints() {
    return this.#checkpoints;
  }

  get sync() {
    this.#assertOpen();
    return (this.#sync ??= new Synchronization(this));
  }

  #assertOpen() {
    if (!this.#ownsFiles || this.#closing) throw this.#closedError();
  }

  #closedError() {
    return closedBy(this.#lifetime.signal.reason);
  }

  get generation() {
    return this.#sequence;
  }

  collection(name) {
    if (!this.#entities.has(name)) throw schemaError(`Unknown entity ${name}`);
    return new Collection(this, name);
  }

  referenceFields(name) {
    return this.entity(name).references.slice();
  }

  entity(name) {
    const entity = this.#entities.get(name);
    if (!entity) throw schemaError(`Unknown entity ${name}`);
    return entity;
  }

  #run(command) {
    const run = () => this.#writeValidated(() => this.#apply(command));
    return this.#entry(command.options.signal, run);
  }

  // Entries of protected data wait for unlock holding nothing, then start
  // again. ELOCKED repeats an entry only when the key session changed: one
  // that the session outlived is thrown, as is a failure of a batch that
  // committed a part
  async #entry(signal, attempt) {
    const keys = this.#keys;
    const lifetime = this.#lifetime.signal;
    const wait = signal ? AbortSignal.any([signal, lifetime]) : lifetime;
    for (;;) {
      const session = keys.session;
      try {
        return await attempt(session);
      } catch (error) {
        if (error?.code !== 'ELOCKED' || error.completed?.length) throw error;
        await keys.ready({ signal: wait });
        if (keys.session === session) throw error;
      }
    }
  }

  // Protected values read in a session that ended are not returned
  #checkSession(session) {
    const keys = this.#keys;
    if (keys.session !== session || session.signal.aborted) {
      throw lockedError();
    }
  }

  // Serialize writes and exclude readers during publication.
  async #write(operation) {
    this.#assertOpen();
    const failedAtEntry = this.#failure;
    const write = this.#files.lock('records', 'exclusive', async () => {
      if (this.#failure) {
        if (this.#failure !== failedAtEntry) throw this.#failure;
        await this.#resumeInterrupted();
      }
      return operation();
    });
    return this.#admit(write);
  }

  // Record operations admitted before close, which waits for them
  #admit(pending) {
    this.#admitted.add(pending);
    const settle = () => this.#admitted.delete(pending);
    pending.then(settle, settle);
    return pending;
  }

  // Validators are functions of their arguments, so a staged write depends
  // only on its own record: it publishes when that record has the same
  // commit sequence, no node of it was removed and nothing was evicted
  // meanwhile. Otherwise it starts again from the current state, up to
  // VALIDATION_ATTEMPTS. Commits of other records never restart it.
  // `recheck` runs again in the publication lock for what the operation
  // fenced besides its record: a contract's inputs
  async #writeValidated(operation, finish = (value) => value, recheck = null) {
    for (let attempt = 1; ; attempt++) {
      let fence;
      let session;
      const result = await this.#write(async () => {
        session = this.#keys.session;
        const value = await operation();
        if (!(value instanceof PendingValidation)) return finish(value);
        fence = await this.#watchFence(value.id);
        return value;
      });
      if (!(result instanceof PendingValidation)) return result;
      const { id } = result;
      try {
        await result.validate();
        const published = await this.#write(async () => {
          const current = await this.#recordFence(id);
          if (fence !== current) {
            if (attempt < VALIDATION_ATTEMPTS) return RESTART_VALIDATION;
            throw conflictError(
              'Storage changed during application validation',
            );
          }
          if (recheck) await recheck();
          if (result.isProtected) this.#checkSession(session);
          return finish(await result.publish());
        });
        if (published !== RESTART_VALIDATION) return published;
      } finally {
        this.#records.unwatch(id);
      }
    }
  }

  // What a staged write of the record depends on besides its arguments:
  // the record's commit sequence (writes, deletion, policy) and, while it
  // is watched, removals of its nodes and its evictions, which also tell
  // an evicted and re-created record from an untouched one. Evictions of
  // other records leave it standing
  async #recordFence(id) {
    const meta = (await this.#records.inspect(id))?.meta;
    const removals = this.#records.removals(id);
    return `${meta?.seq ?? 0}:${removals}`;
  }

  // Counts removals of the record's nodes from now on; the caller unwatches
  async #watchFence(id) {
    this.#records.watch(id);
    try {
      return await this.#recordFence(id);
    } catch (error) {
      this.#records.unwatch(id);
      throw error;
    }
  }

  async #observe(operation) {
    this.#assertOpen();
    const read = this.#files.lock('records', 'shared', () =>
      this.#failure ? INTERRUPTED_READ : operation(),
    );
    const result = await this.#admit(read);
    return result === INTERRUPTED_READ ? this.#write(operation) : result;
  }

  #stamp(state) {
    const latest = latestTime(state) + 1;
    this.#clock = Math.max(this.#clock + 1, Date.now(), latest);
    return { time: this.#clock, replica: this.#replica };
  }

  async #snapshot(envelope, revision) {
    const { meta } = envelope;
    if (meta.deleted && revision === undefined) return null;
    if (
      revision !== undefined &&
      meta.strategy !== 'versioned' &&
      meta.revision !== revision
    ) {
      return null;
    }
    let schema = meta.schema;
    let load;
    if (revision !== undefined && meta.strategy === 'versioned') {
      // Share node reads across ancestry, schema lookup and reconstruction.
      load = memoLoad((hash) => this.#records.readNode(meta.id, hash, meta));
      if (!meta.heads.includes(revision)) {
        const reachable = await this.#records.reaches(meta, [revision], load);
        if (!reachable) return null;
      }
      schema = (await load(revision))?.schema ?? schema;
    }
    const data = await this.#materialize(envelope, revision, load);
    if (data === null) return null;
    const { id, entity, scope, strategy, heads } = meta;
    const current = revision ?? meta.revision;
    return {
      id,
      entity,
      scope,
      strategy,
      schema,
      revision: current,
      heads: heads.slice(),
      data: copyJson(data),
    };
  }

  async #materialize(envelope, revision, load = undefined) {
    const { meta, state } = envelope;
    const entity = this.entity(meta.entity);
    if (entity.strategy !== meta.strategy || meta.schema > entity.version) {
      throw schemaError('Incompatible stored schema');
    }
    if (meta.strategy === 'immutable') return state;
    if (meta.strategy === 'mutable') {
      return mutableData(state);
    }
    const heads = meta.heads;
    if (revision === undefined && isConflicted(meta)) {
      throw codedError('ECONFLICT', `Record ${meta.id} has competing heads`);
    }
    const read =
      load ?? ((hash) => this.#records.readNode(meta.id, hash, meta));
    const rebuild = async (hash) => {
      const value = await reconstruct(hash, read);
      return value?.present ? value.value : null;
    };
    if (revision !== undefined) return rebuild(revision);
    return this.#records.headValue(envelope, () => rebuild(heads[0]));
  }

  #read(id, select, signal = undefined) {
    const read = (session) => this.#readIn(session, id, select);
    return this.#entry(signal, read);
  }

  #readIn(session, id, select) {
    return this.#observe(async () => {
      const row = await this.#records.read(id);
      const value = await select(row);
      if (row?.meta.encrypted) this.#checkSession(session);
      return value;
    });
  }

  // Reads and writes for storage routes: they fail with ELOCKED at once
  // instead of waiting for unlock
  #immediate() {
    const now = (id, select) => this.#readIn(this.#keys.session, id, select);
    return Object.freeze({
      readRecord: (id, options = {}) =>
        now(id, (row) => row && this.#snapshot(row, options.revision)),
      metadata: (id) => now(id, (row) => (row ? copyJson(row.meta) : null)),
      commitResult: (request) => this.#commitResult(request),
      audit: (data) => this.#auditNow(data),
    });
  }

  readRecord(id, options = {}) {
    return this.#read(
      id,
      (row) => row && this.#snapshot(row, options.revision),
      options.signal,
    );
  }

  [READ_ENTITY_SNAPSHOT](id, entity, signal) {
    return this.#read(
      id,
      (row) => (row?.meta.entity === entity ? this.#snapshot(row) : null),
      signal,
    );
  }

  async get(id, options = {}) {
    const snapshot = await this.readRecord(id, options);
    return snapshot ? snapshot.data : null;
  }

  has(id, options = {}) {
    const select = (row) => row !== null && !row.meta.deleted;
    return this.#read(id, select, options.signal);
  }

  metadata(id, options = {}) {
    const select = (row) => (row ? copyJson(row.meta) : null);
    return this.#read(id, select, options.signal);
  }

  heads(id, options = {}) {
    const select = (row) => (row ? row.meta.heads.slice() : []);
    return this.#read(id, select, options.signal);
  }

  insert(data, options = {}) {
    const id = options.id ?? createUuid();
    if (!isRecordId(id)) {
      return Promise.reject(new TypeError('Invalid record id'));
    }
    const command = commandOf('insert', id, data, options);
    return this.#run(command).then((revision) => {
      if (revision === false) {
        throw codedError('ESTALE', 'Record changed before insert');
      }
      return id;
    });
  }

  set(id, data, options = {}) {
    const command = commandOf('set', id, data, options);
    return this.#run(command);
  }

  update(id, delta, options = {}) {
    const command = commandOf('update', id, delta, options);
    return this.#run(command);
  }

  delete(id, options = {}) {
    const command = commandOf('delete', id, null, options);
    return this.#run(command);
  }

  joinDelta(id, delta, options = {}) {
    if (options.sync !== 'local' || !isDelta(delta)) {
      return Promise.reject(schemaError('Expected a local projection delta'));
    }
    const fields = copyJson(delta);
    const write = () =>
      this.#writeValidated(async () => {
        if (!isRecordId(id)) throw new TypeError('Invalid record id');
        const before = await this.#records.read(id);
        const entity = this.entity(options.entity ?? DEFAULT_ENTITY);
        if (
          entity.strategy !== 'mutable' ||
          (before &&
            (before.meta.sync !== 'local' ||
              before.meta.entity !== entity.name ||
              before.meta.scope !== (options.scope ?? entity.scope)))
        ) {
          throw schemaError('Local projection identity conflicts');
        }
        const state = before?.state ?? emptyMutable();
        const stamp = this.#stamp(state);
        const next = merge(state, joinMutable(state, fields, stamp));
        if (next === state) return before.meta.revision;
        const value = mutableData(next);
        const previous = before ? await this.#materialize(before) : null;
        const plan = planOf(
          commandOf('join', id, null, options),
          entity,
          before,
          next,
          false,
        );
        return this.#stageValidation(id, entity, value, previous, () =>
          this.#commit(plan, { kind: 'delta' }, previous, value),
        );
      });
    return this.#entry(options.signal, write);
  }

  setPolicy(id, policy, options = {}) {
    if (!SYNC_POLICIES.includes(policy)) {
      return Promise.reject(new TypeError('Invalid sync policy'));
    }
    const write = () =>
      this.#write(async () => {
        if (!isRecordId(id)) throw new TypeError('Invalid record id');
        const before = await this.#records.read(id);
        if (!before || !matchesOptions(before.meta, options)) return false;
        const entity = this.entity(before.meta.entity);
        if (policy !== 'local' && policy !== entity.sync) {
          const reason =
            entity.sync === 'local'
              ? 'Local-only entity'
              : 'Synchronization policy differs from the entity';
          throw schemaError(reason);
        }
        if (before.meta.sync === policy) return before.meta.revision;
        // A snapshot publishes only the head versions; history the whole graph
        if (policy === 'history') {
          throw codedError(
            'EPRIVATEHISTORY',
            'Publish the current value as a new versioned record',
          );
        }
        const cmd = commandOf('policy', id, null, options);
        const plan = planOf(
          cmd,
          entity,
          before,
          before.state,
          before.meta.deleted,
        );
        plan.sync = policy;
        const data = await this.#materialize(before);
        return this.#commit(plan, { kind: 'policy' }, data, data);
      });
    return this.#entry(options.signal, write);
  }

  async evict(id, options = {}) {
    if (!isRecordId(id)) throw new TypeError('Invalid record id');
    const meta = (row) => (row ? copyJson(row.meta) : null);
    const observed = await this.#read(id, meta, options.signal);
    if (!observed || !matchesOptions(observed, options)) return false;
    if (observed.sync !== 'local') {
      const available = await options.remoteAvailable?.(observed);
      if (available !== true) {
        throw codedError(
          'EUNAVAILABLE',
          'Eviction requires a verified remote revision',
        );
      }
    }
    const write = () =>
      this.#write(async () => {
        const before = await this.#records.read(id);
        if (before?.meta.seq !== observed.seq) return false;
        const { meta } = before;
        const entity = this.entity(meta.entity);
        const plan = planOf(
          commandOf('evict', id, null, options),
          entity,
          before,
          before.state,
          true,
        );
        plan.sync = 'local';
        plan.origin = 'evict';
        if (hasVersions(entity)) plan.counter = await this.#ownCounter(meta);
        await this.#commit(plan, { kind: 'evict' }, null, null);
        return true;
      });
    return this.#entry(options.signal, write);
  }

  increment(id, field, amount = 1, options = {}) {
    const data = { field, amount };
    const command = commandOf('increment', id, data, options);
    return this.#run(command);
  }

  swap(id, changes, expected = {}, options = {}) {
    const data = { changes, expected };
    const command = commandOf('swap', id, data, options);
    return this.#run(command).then((revision) => revision !== false);
  }

  // Sequential, not transactional: a failure reports the committed prefix
  mutate(commands, options = {}) {
    if (!Array.isArray(commands)) {
      return Promise.reject(new TypeError('Expected mutation commands'));
    }
    const apply = async (run) => {
      const completed = [];
      for (let i = 0; i < commands.length; i++) {
        const item = commands[i];
        if (!MUTATIONS.includes(item.op)) {
          throw new TypeError(`Unknown mutation ${item.op}`);
        }
        const id = item.id ?? (item.op === 'insert' ? createUuid() : '');
        const settings = { ...item.options, signal: options.signal };
        const command = commandOf(item.op, id, item.data, settings);
        try {
          const revision = await run(command);
          completed.push({ id, revision });
        } catch (cause) {
          const error = codedError(cause.code, cause.message, { cause });
          error.completed = completed;
          throw error;
        }
      }
      return completed;
    };
    if (this.#validate) return apply((command) => this.#run(command));
    // Without a validator the batch is one write: it starts again after
    // unlock only when no command committed
    const write = () =>
      this.#write(() => apply((command) => this.#apply(command)));
    return this.#entry(options.signal, write);
  }

  async #apply(original) {
    if (!isRecordId(original.id)) throw new TypeError('Invalid record id');
    const command = this.#editCommand(original);
    checkCommandData(command);
    command.options.signal?.throwIfAborted();
    const before = await this.#records.read(command.id);
    const entityName = before?.meta.entity ?? command.options.entity;
    const entity = this.entity(entityName ?? DEFAULT_ENTITY);
    const isMissing = !before || before.meta.deleted;
    if (command.op === 'insert' && !isMissing) {
      if (entity.strategy !== 'immutable') {
        throw codedError('EEXIST', `Record ${command.id} exists`);
      }
    }
    const isCreate = command.op === 'insert' || command.op === 'set';
    if (isMissing && !isCreate) {
      if (command.op === 'delete') return false;
      throw codedError('ENOTFOUND', `Record ${command.id} not found`);
    }
    if (!matchesTarget(before?.meta, entity, command)) return false;
    const strategy = entity.strategy;
    if (strategy === 'immutable') {
      return this.#applyImmutable(command, entity, before);
    }
    if (strategy === 'versioned') {
      return this.#applyVersioned(command, entity, before);
    }
    return this.#applyMutable(command, entity, before);
  }

  // A write with an edit session names this replica's session of the
  // record, and a new record takes the session's entity and scope. The
  // session is reached only through `own`: never another registration
  #editCommand(command) {
    const { edit } = command.options;
    if (edit === undefined) return command;
    const own = this.#edits.own(edit, command.id);
    const { entity = own.entity, scope = own.scope } = command.options;
    if (entity !== own.entity) {
      throw codedError('EENTITY', `Record ${command.id} is another entity`);
    }
    if (scope !== own.scope) {
      throw codedError('ESCOPE', 'Record scope conflicts');
    }
    const options = { ...command.options, entity, scope };
    return { ...command, options };
  }

  // After a write with a session, under the same lock: its base moves to
  // the new head and it renews. The write stands when this fails
  async #advanceEdit(command, base) {
    const { edit } = command.options;
    if (edit === undefined) return;
    try {
      await this.#edits.advance(edit, command.id, base);
    } catch (error) {
      this.#emit('error', error);
    }
  }

  async #checkParents(meta, parents) {
    if (!Array.isArray(parents) || (meta && parents.length === 0)) {
      throw codedError('EVERSIONED', 'Expected published revision parents');
    }
    const heads = meta?.heads ?? [];
    if (parents.every((hash) => heads.includes(hash))) return;
    const isKnown = meta ? await this.#records.reaches(meta, parents) : false;
    if (!isKnown) {
      throw codedError('EVERSIONED', 'Unknown published revision parent');
    }
  }

  async #validateData(entity, data, before) {
    if (!this.#validate) return;
    const accepted = await this.#validate(
      entity.name,
      copyJson(data),
      before === null ? null : copyJson(before),
    );
    if (accepted === false) throw schemaError('Application validation failed');
  }

  #stageValidation(id, entity, data, before, publish) {
    if (data === null) return publish();
    validateData(entity, data);
    if (!this.#validate) return publish();
    return new PendingValidation(
      id,
      () => this.#validateData(entity, data, before),
      publish,
      Boolean(entity.encrypt),
    );
  }

  async #applyImmutable(command, entity, before) {
    if (command.op !== 'insert' && command.op !== 'set') {
      throw codedError('EIMMUTABLE', 'Immutable records only support insert');
    }
    const data = copyJson(command.data);
    if (before) {
      if (canonical(before.state) !== canonical(data)) {
        throw codedError('ECONFLICT', `Immutable record ${command.id} differs`);
      }
      if (!forcesCommit(command, before)) return before.meta.revision;
    }
    const plan = planOf(command, entity, before, data, false);
    const id = command.id;
    return this.#stageValidation(id, entity, data, before?.state ?? null, () =>
      this.#commit(plan, { kind: 'record' }, null, data),
    );
  }

  async #applyMutable(command, entity, before) {
    const state = before?.state ?? emptyMutable();
    const current = mutableData(state);
    if (
      command.op === 'swap' &&
      !matchesExpected(current ?? {}, command.data.expected)
    ) {
      return false;
    }
    const stamp = this.#stamp(state);
    const delta = mutableDelta(command, entity, state, current, stamp);
    const next = merge(state, delta);
    if (next === state && !forcesCommit(command, before)) {
      await this.#advanceEdit(command, null);
      return before.meta.revision;
    }
    const data = mutableData(next);
    const isDeleted = data === null;
    const plan = planOf(command, entity, before, next, isDeleted);
    return this.#stageValidation(
      command.id,
      entity,
      data,
      current,
      async () => {
        const entry = { kind: 'delta', delta };
        const revision = await this.#commit(plan, entry, current, data);
        await this.#advanceEdit(command, null);
        return revision;
      },
    );
  }

  async #applyVersioned(command, entity, before) {
    const { op, options } = command;
    if (op === 'increment' || op === 'swap') {
      throw codedError('EVERSIONED', `${op} is not supported for versions`);
    }
    const id = command.id;
    const load = memoLoad((hash) =>
      this.#records.readNode(id, hash, before?.meta),
    );
    const heads = before?.meta.heads ?? [];
    const parents = await this.#parentsOf(command, before, load);
    if (parents.length > 1 && !options.parents && !options.edit) {
      throw codedError('ECONFLICT', 'Competing heads require explicit parents');
    }
    let current = null;
    if (parents.length === 1) {
      const value = await reconstruct(parents[0], load);
      current = value?.present ? value.value : null;
    }
    let state = { present: false };
    if (op !== 'delete') {
      // As in mutable writes, a field given as undefined is absent: update
      // removes it, insert and set leave it out
      const data = op === 'update' ? { ...current } : {};
      for (const [key, value] of Object.entries(command.data)) {
        if (value === undefined) delete data[key];
        else data[key] = value;
      }
      const value = copyJson(data);
      state = { present: true, value };
    }
    const data = state.present ? state.value : null;
    if (options.edit !== undefined) {
      const version = { parents, current, state, load };
      return this.#applyEdited(command, entity, before, version);
    }
    return this.#stageValidation(
      command.id,
      entity,
      data,
      current,
      async () => {
        const soleHead =
          parents.length === 1 && heads.length === 1 && parents[0] === heads[0];
        if (
          soleHead &&
          !forcesCommit(command, before) &&
          sameJson(current, state.present ? state.value : null)
        ) {
          return before.meta.revision;
        }
        const identity = {
          id,
          entity: entity.name,
          scope: scopeOf(command, entity, before),
        };
        const created = await this.#createVersion(identity, entity, before, {
          parents,
          state,
          load,
        });
        const plan = planOf(command, entity, before, null, !state.present);
        plan.heads = created.heads;
        plan.nodes = [[created.hash, created.node]];
        const entry = { kind: 'revision', revision: created.hash };
        return this.#commit(plan, entry, current, data);
      },
    );
  }

  // A new version of the record on `parents`, with the heads that follow
  async #createVersion(identity, entity, before, version) {
    const { parents, state, load } = version;
    const heads = before?.meta.heads ?? [];
    const clock = hasVersions(entity)
      ? await this.#versionClock(identity.id, parents, heads, load)
      : null;
    const created = await createRevision(
      identity,
      state,
      parents,
      entity.version,
      load,
      revisionConfig(entity),
      clock,
    );
    const next = clock
      ? await nextVersionHeads(heads, created, load)
      : nextHeads(heads, created.hash, created.node);
    return { ...created, heads: next };
  }

  // A write with an edit session (D11.5). When the heads moved, it
  // branches from the session's base, and the entity's unattended policy
  // reconciles the two heads in the same write: an identical state or a
  // strict three-way merge at once, a custom resolver outside the lock.
  // A merge that fails validation leaves both heads (fail closed)
  async #applyEdited(command, entity, before, version) {
    const { parents, current, state } = version;
    const heads = before?.meta.heads ?? [];
    const data = state.present ? state.value : null;
    if (data !== null) validateData(entity, data);
    const isSole =
      parents.length === 1 && heads.length === 1 && parents[0] === heads[0];
    const isSame = sameJson(current, data);
    if (isSole && isSame && !forcesCommit(command, before)) {
      await this.#advanceEdit(command, heads);
      return before.meta.revision;
    }
    const identity = {
      id: command.id,
      entity: entity.name,
      scope: scopeOf(command, entity, before),
    };
    const created = await this.#createVersion(
      identity,
      entity,
      before,
      version,
    );
    const load = (hash) =>
      hash === created.hash ? created.node : version.load(hash);
    const edited = { command, entity, before, identity, created, load };
    edited.current = current;
    const planned = await this.#branchPlan(edited);
    const needsResolver = Boolean(planned?.input);
    if (!this.#validate && !needsResolver) {
      const decision = this.#schemaChecked(entity, identity, planned?.decision);
      return this.#commitEdited(edited, decision);
    }
    let decision = null;
    const validate = async () => {
      if (data !== null) await this.#validateData(entity, data, current);
      decision = await this.#decideBranch(entity, identity, planned);
    };
    const publish = () => this.#commitEdited(edited, decision);
    const isProtected = Boolean(entity.encrypt);
    return new PendingValidation(command.id, validate, publish, isProtected);
  }

  // The unattended plan for a write that left two heads, one of them its own
  async #branchPlan(edited) {
    const { created, entity, identity, load } = edited;
    const isBranch =
      created.heads.length === 2 && created.heads.includes(created.hash);
    if (!isBranch) return null;
    const policy = this.#policies.get(entity.name);
    const record = { ...identity, heads: created.heads };
    return reconcilePlan(policy, record, conflictGraph(entity, load));
  }

  // Outside the lock: a custom resolver decides, and the reconciled state
  // passes the schema and the validator, or both heads stay
  async #decideBranch(entity, identity, planned) {
    if (!planned) return null;
    const onError = (error) =>
      this.#emit('error', mergeRefusal(identity, error));
    const decision = planned.input
      ? await runResolver(planned, this.#resolvers, onError)
      : planned.decision;
    const checked = this.#schemaChecked(entity, identity, decision);
    if (!checked?.state.present || !this.#validate) return checked;
    try {
      await this.#validateData(entity, checked.state.value, null);
      return checked;
    } catch (error) {
      onError(error);
      return null;
    }
  }

  // A reconciled state that the schema refuses keeps both heads
  #schemaChecked(entity, identity, decision) {
    if (!decision?.state.present) return decision ?? null;
    try {
      validateData(entity, decision.state.value);
      return decision;
    } catch (error) {
      this.#emit('error', mergeRefusal(identity, error));
      return null;
    }
  }

  async #commitEdited(edited, decision) {
    const { command, entity, before, identity, created, load } = edited;
    let heads = created.heads;
    const nodes = [[created.hash, created.node]];
    if (decision) {
      const merged = await this.#reconciledNode(identity, entity, decision, {
        load,
        schema: null,
      });
      nodes.push([merged.hash, merged.node]);
      heads = [merged.hash];
    }
    let final = decision?.state ?? null;
    if (!decision && heads.length === 1) {
      final = await reconstruct(heads[0], load);
    }
    const isDeleted = final?.present === false;
    const plan = planOf(command, entity, before, null, isDeleted);
    plan.heads = heads;
    plan.nodes = nodes;
    plan.origins = { [created.hash]: 'local' };
    const isSole = heads.length === 1;
    const advanced = isSole ? heads : [created.hash];
    const { edit: session } = command.options;
    if (session !== undefined) plan.edit = { session, base: advanced };
    const data = final?.present ? final.value : null;
    const entry = decision
      ? { kind: 'revision', heads }
      : { kind: 'revision', revision: created.hash };
    const revision = await this.#commit(plan, entry, edited.current, data);
    await this.#advanceEdit(command, advanced);
    return revision;
  }

  // The version a decision writes on the competing heads, with the default
  // limits (never the collection's creation config). Unattended, it takes
  // the heads' highest schema, so every replica that reconciles the pair
  // writes the same revision; under `snapshot` an identical state has no
  // dot, and anything else takes this replica's next dot from the heads
  // and the persisted counter, read under the records lock
  async #reconciledNode(identity, entity, decision, options) {
    const { load } = options;
    const { parents } = decision;
    const nodes = [];
    for (let i = 0; i < parents.length; i++) {
      const node = await load(parents[i]);
      if (!node) throw codedError('ECONFLICT', 'Revision history changed');
      nodes.push(node);
    }
    let schema = options.schema;
    if (schema === null) {
      schema = Math.max(...nodes.map((node) => node.schema));
    }
    let clock = null;
    if (hasVersions(entity)) {
      const clocks = nodes.map((node) => node.clock.seen);
      if (decision.identical) {
        clock = { dot: null, seen: joinClocks(...clocks) };
      } else {
        let issued = options.issued;
        issued ??= await this.#records.counter(identity.id, this.#replica);
        clock = nextClock(clocks, clocks, this.#replica, issued);
      }
    }
    const { state } = decision;
    return createRevision(
      identity,
      state,
      parents,
      schema,
      load,
      undefined,
      clock,
    );
  }

  // The parents of a versioned write: the heads, explicit published
  // parents, or an edit session's base, which must still be stored
  async #parentsOf(command, before, load) {
    const { edit, parents } = command.options;
    if (edit !== undefined) {
      if (parents !== undefined) {
        throw new TypeError('An edit session sets the parents');
      }
      const isStored = async (hash) => {
        const node = await load(hash);
        return node !== null;
      };
      const base = await editParents(this.#edits, edit, command.id, isStored);
      if (base === null) throw new TypeError('Unknown edit session');
      return base;
    }
    if (parents === undefined) return before?.meta.heads ?? [];
    await this.#checkParents(before?.meta, parents);
    return parents;
  }

  // A local edit's dot follows every dot this replica issued for the record,
  // also those an eviction took from the heads
  async #versionClock(id, parents, heads, load) {
    const seenOf = async (hash) => (await load(hash)).clock.seen;
    const parentClocks = await Promise.all(parents.map(seenOf));
    const headClocks = await Promise.all(heads.map(seenOf));
    const issued = await this.#records.counter(id, this.#replica);
    return nextClock(parentClocks, headClocks, this.#replica, issued);
  }

  async #commit(plan, entry, previous, data) {
    const session = this.#keys.session;
    const { id, entity, before } = plan;
    const isEvict = plan.mode === 'evict';
    if (entity.strategy === 'versioned' && plan.heads.length > 1 && !isEvict) {
      plan.deleted = false;
      data = null;
    }
    plan.signal?.throwIfAborted();
    const seq = this.#sequence + 1;
    const fields = {
      id,
      entity: entity.name,
      scope: plan.scope,
      strategy: entity.strategy,
      schema: entity.version,
      seq,
      deleted: plan.deleted,
      heads: plan.heads,
      sync: plan.sync,
      audited:
        entity.isAudited ||
        Boolean(plan.evidence) ||
        (before?.meta.audited ?? Boolean(await this.#latestAudit(id))),
    };
    const localPolicy = plan.mode !== 'write';
    if (localPolicy && before?.meta.proof) fields.proof = before.meta.proof;
    const prepared = isEvict ? null : await recordRevision(fields, plan.state);
    if (prepared) fields.revision = prepared.revision;
    // Writes sign or verify their proof below; a policy change keeps the
    // previous proof, which must still cover the rewritten fields
    if (localPolicy && !isEvict) await this.#verifyProof({ meta: fields });
    if (
      !localPolicy &&
      (entity.sign ||
        entity.authority ||
        plan.sign ||
        plan.proof ||
        before?.meta.proof)
    ) {
      const proof = await recordProof(
        fields,
        entity,
        before?.meta,
        plan,
        this.#auth,
        this.#keys,
      );
      if (proof) fields.proof = proof;
    }
    // An unchanged write returns before encrypting and checksumming
    if (
      !localPolicy &&
      !plan.evidence &&
      before &&
      Boolean(before.meta.proof) === Boolean(fields.proof) &&
      before.meta.revision === fields.revision
    ) {
      return before.meta.revision;
    }
    const envelope = isEvict
      ? { meta: { ...before.meta, seq, deleted: true, sync: 'local' } }
      : await this.#records.createEnvelope(fields, plan.state, prepared.text);
    if (data !== null) await this.#checkUnique(entity, id, data, plan.scope);
    // Nodes are sealed before publication: a locked key fails the commit
    // before its first persistent effect
    const nodes = [];
    for (const [hash, node] of plan.nodes) {
      const text = await this.#records.sealNode(id, hash, node, fields);
      nodes.push([hash, text]);
    }
    const stored = await this.#storedNodes(id, nodes, plan.staged);
    const added = nodes
      .map(([hash]) => hash)
      .filter((hash) => !stored.has(hash));
    // Staged nodes an import validated: the frontier names their list
    const staged = plan.staged ?? null;
    const moved = staged
      ? staged.hashes.filter((hash) => !stored.has(hash))
      : [];
    // Annotated before the commit that leaves competing heads: a crash can
    // leave a stale annotation, which readers drop, but never lose one
    const isConflict =
      entity.strategy === 'versioned' && plan.heads.length > 1 && !isEvict;
    const annotation = isConflict
      ? await this.#annotateConflict(plan, before?.meta ?? fields)
      : null;
    let isPublishing = false;
    const publish = async (prepared) => {
      isPublishing = true;
      const frontier = {
        id,
        seq,
        previous: before?.meta.revision ?? null,
        revision: envelope.meta.revision,
        block: prepared ? prepared.hash : null,
        auditBase: this.#frontierBlock,
        clock: this.#clock,
        eviction: this.#eviction,
        nodes: added,
      };
      if (isEvict) {
        Object.assign(frontier, { evicted: true, strategy: entity.strategy });
      }
      if (plan.edit) frontier.edit = plan.edit;
      if (moved.length > 0) frontier.staged = staged.stage;
      const record = isEvict ? null : prepareRecord(envelope, frontier.block);
      plan.signal?.throwIfAborted();
      const files = this.#files;
      if (moved.length > 0) {
        this.#lists.add(staged.stage);
        await this.#records.writeStagedList(staged.stage, id, moved);
      }
      await writeJsonState(files, STATE_FOLDER, FRONTIER_FILE, frontier);
      this.#frontierBlock = frontier.block ?? frontier.auditBase;
      // Every chunk settled before the record write, and a durable root
      // flushed the record's node folder
      if (moved.length > 0) {
        await this.#records.publishStaged(staged.stage, id, moved);
      }
      for (let i = 0; i < nodes.length; i++) {
        const [hash, text] = nodes[i];
        await this.#records.writeSealedNode(id, hash, text);
      }
      if (plan.counter > 0) {
        await this.#records.saveCounter(id, this.#replica, plan.counter);
      }
      if (plan.boundaries) {
        await this.#records.saveBoundaries(id, plan.boundaries);
      }
      if (isEvict) {
        envelope.meta.audit = frontier.block;
        await this.#records.evict(id, plan.signal);
      } else {
        await this.#records.write(record, plan.signal);
      }
    };
    const interrupt = (error) => {
      this.#failure = codedError(
        'ERECOVER',
        'Commit interrupted, verify the persisted revision',
      );
      this.#failure.cause = error;
      this.#interrupted = envelope.meta;
      return error;
    };
    let chain = null;
    try {
      if (fields.audited) chain = await this.#ensureChain();
    } catch (error) {
      if (error?.code === 'ELOCKED') throw error;
      throw interrupt(error);
    }
    const publication = async () => {
      if (chain) {
        const payload = auditPayload(envelope, before, plan);
        await chain.publishRecord(payload, publish);
      } else {
        await publish(null);
      }
      const isLocal = plan.sync === 'local';
      const { delta, ...details } = entry;
      const journalEntry = {
        seq,
        time: Date.now(),
        id,
        entity: entity.name,
        scope: plan.scope,
        strategy: entity.strategy,
        deleted: plan.deleted,
        local: isLocal,
        ...details,
      };
      if (!isLocal && !entity.encrypt && !fields.proof && delta) {
        journalEntry.delta = delta;
      }
      await this.#journal.append(journalEntry);
      if (isEvict && entity.strategy === 'versioned') {
        await this.#records.purgeNodes(id);
      }
    };
    // From the frontier to the index: one boundary, so a new owner sees the
    // commit whole or recovers it from the frontier as after a crash
    // A locked block signer fails before the frontier write: nothing of
    // the commit persisted, so it is not an interrupted commit
    const step = async () => {
      try {
        await publication();
      } catch (error) {
        if (error?.code === 'ELOCKED' && !isPublishing) throw error;
        throw interrupt(error);
      }
      this.#sequence = seq;
      if (isEvict) this.#eviction = seq;
      const change = { id, entity: entity.name, generation: seq, after: data };
      await this.#applyIndexes(change, session);
    };
    await this.#files.protect(step, { signal: plan.signal });
    // Lists are written only inside commits, which this lock serializes: a
    // committed frontier needs none of them
    await this.#dropLists(null);
    await this.#markSequence(seq);
    const wasConflict = (before?.meta.heads?.length ?? 0) > 1;
    if (wasConflict && !isConflict) await this.#clearConflict(id);
    const isRetained = entity.strategy === 'versioned' && !isEvict;
    if (isRetained && !plan.retainLater) await this.#retainNow(id);
    const isMetaOnly = !this.#isCurrent(session, entity.name);
    this.#notify(envelope.meta, previous, data, plan.origin, isMetaOnly);
    if (annotation) await this.#conflictChanged(envelope.meta, annotation);
    return envelope.meta.revision;
  }

  // The nodes a commit stores that the record does not hold yet are named
  // before they are written: recovery of a commit cut before its record
  // write removes exactly them. A node already stored may be a kept base or
  // history that only other nodes reach, so it is neither listed nor moved
  async #storedNodes(id, nodes, staged) {
    const isAdding = nodes.length > 0 || staged?.hashes.length > 0;
    if (!isAdding) return new Set();
    return new Set(await this.#records.listNodes(id));
  }

  // Origins come from the write or the import; a version's dot also tells
  // whether this replica authored it. Anything else is unknown
  async #annotateConflict(plan, meta) {
    const origins = { ...plan.origins };
    if (hasVersions(plan.entity)) {
      const fresh = new Map(plan.nodes);
      for (const head of plan.heads) {
        if (Object.hasOwn(origins, head)) continue;
        let node = fresh.get(head);
        node ??= await this.#records.readNode(plan.id, head, meta);
        const dot = node?.clock.dot;
        if (dot) origins[head] = dot[0] === this.#replica ? 'local' : 'remote';
      }
    }
    const stale = plan.stale === true;
    return this.#annotations.mark(plan.id, plan.heads, { origins, stale });
  }

  // A resolved conflict's annotation is dropped; one left behind is only
  // ignored by readers, so a failure is reported and the commit stands
  async #clearConflict(id) {
    try {
      await this.#annotations.clear(id);
    } catch (error) {
      this.#emit('error', error);
    }
  }

  async #conflictChanged(meta, annotation) {
    try {
      const { id, entity, scope, heads } = meta;
      const key = await conflictKey(meta, heads);
      const { stale } = annotation;
      this.#emit('conflict', { id, entity, scope, key, stale });
    } catch (error) {
      this.#emit('error', error);
    }
  }

  // Hourly marks tell where the sequence was when replicas fell behind. A
  // lost mark only lowers what liveness asks, so a failure is reported
  async #markSequence(seq) {
    try {
      await this.#progress.mark(seq);
    } catch (error) {
      this.#emit('error', error);
    }
  }

  #reportLater(errors) {
    const report = () => {
      if (this.#lifetime.signal.aborted) return;
      for (const error of errors) this.#emit('error', error);
    };
    setTimeout(report, 0);
  }

  // A record already settled after its commit is compacted at once; a
  // failure leaves the commit and the history as they were
  async #retainNow(id) {
    try {
      await this.#retainLocked(id);
    } catch (error) {
      this.#emit('error', retentionError(id, error));
    }
  }

  // Retention a revision import defers past its commit, in a write of its
  // own, so a long history is not read again inside the import's lock. A
  // crash or close before it leaves the record to its next write or to the
  // next retain() sweep, which compact from the stored history alone
  async #retainLater(id) {
    try {
      await this.#write(() => this.#retainNow(id));
    } catch (error) {
      const isGone = error?.code === 'ECLOSED' || error?.code === 'ESTALE';
      if (!isGone) this.#emit('error', retentionError(id, error));
    }
  }

  // A record whose history cannot be read is reported and left as it is,
  // so one damaged record does not stop the sweep
  async #retainOne(id) {
    try {
      return await this.#retainLocked(id);
    } catch (error) {
      if (error?.code !== 'ECORRUPT') throw error;
      this.#emit('error', retentionError(id, error));
      return null;
    }
  }

  // Settled: every live replica holds the record, and one uplink does when
  // any is known (D11.3). Records that never leave are always settled
  #isSettled(meta, entity) {
    if (meta.sync === 'local' || entity.sync === 'local') return true;
    return this.#progress.settled(meta.seq);
  }

  // Compacts one record's history under its collection policy (D11.1),
  // inside the write lock. Heads, merge bases and kept chains stay, so no
  // own dot leaves the heads and no kept counter is needed. Returns the
  // nodes removed, or null when the record must wait: not settled yet, or
  // its encrypted nodes need keys that are locked
  async #retainLocked(id) {
    const meta = (await this.#records.inspect(id))?.meta;
    const entity = meta && this.#entities.get(meta.entity);
    if (meta?.strategy !== 'versioned' || !entity) return 0;
    if (entity.retention === 'full') return 0;
    if (!this.#isSettled(meta, entity)) return null;
    let history;
    try {
      history = await this.#records.history(id, { beyond: true });
    } catch (error) {
      if (error?.code === 'ELOCKED') return null;
      throw error;
    }
    const plan = retentionPlan(history, meta.heads, {
      policy: entity.retention,
      bounds: entity.bounds ?? undefined,
      keep: this.#editBases(id, history),
      now: Date.now(),
    });
    return this.#compactNodes(id, history, plan);
  }

  // Bases of unexpired edit sessions, local and remote, that the history
  // still reaches: a compaction keeps them and what descends from them
  #editBases(id, history) {
    const bases = this.#edits.bases(id);
    if (bases.length === 0) return bases;
    const reached = new Set();
    for (const node of history.order) {
      if (!node.beyond) reached.add(node.hash);
    }
    return bases.filter((hash) => reached.has(hash));
  }

  // Writes a compaction inside one boundary. Boundaries come first, so
  // every node to remove is already below a cut; removals then go parents
  // first, so a cut short leaves a chain still reachable from a cut, which
  // the next plan over the history `beyond` cuts removes. A revision import
  // staging bodies meanwhile sees the removals and restarts
  async #compactNodes(id, history, plan) {
    const { remove, boundaries } = plan;
    const removing = new Set(remove);
    const referenced = new Set();
    for (const { hash, parents } of history.order) {
      if (removing.has(hash)) continue;
      for (const parent of parents) referenced.add(parent);
    }
    // Once the removals are done, only cuts that a kept node references
    // stay: the rest name nodes that are gone and that nothing needs
    const pruned = boundaries.filter((hash) => referenced.has(hash));
    const isUnion = !sameMembers(boundaries, history.cuts);
    // A missing node hides the kept nodes below it, and their cuts with them
    const isComplete = history.missing.size === 0;
    const isPruned = isComplete && !sameMembers(pruned, history.cuts);
    if (remove.length === 0 && !isPruned) return 0;
    this.#history++;
    await this.#files.protect(async () => {
      const records = this.#records;
      if (remove.length > 0 && isUnion) {
        await records.saveBoundaries(id, boundaries);
      }
      for (let i = remove.length - 1; i >= 0; i--) {
        await records.removeNode(id, remove[i]);
      }
      if (isPruned) await records.saveBoundaries(id, pruned);
    });
    return remove.length;
  }

  #indexesOf(entity) {
    return this.#privateIndexes.get(entity) ?? this.#indexes;
  }

  // The shared index follows every commit to keep its generation current.
  // A private index takes values only of the current key session
  async #applyIndexes(change, session = this.#keys.session) {
    await this.#indexes.apply(change);
    const indexes = this.#privateIndexes.get(change.entity);
    if (!indexes) return;
    if (this.#isCurrent(session, change.entity)) await indexes.apply(change);
    else indexes.invalidate();
  }

  // Local uniqueness only: disconnected replicas surface conflicts on merge.
  // Unique keys hold per scope, which index keys leave out.
  async #checkUnique(entity, id, data, scope) {
    const indexes = this.#indexesOf(entity.name);
    const conflicts = await indexes.conflicts(entity.name, data, id);
    const names = new Set();
    for (const [index, other] of conflicts) {
      const row = await this.#records.read(other);
      if (row?.meta.scope === scope) names.add(index);
    }
    if (names.size > 0) {
      const list = [...names].join(', ');
      throw codedError('EUNIQUE', `Unique key conflict: ${list}`);
    }
  }

  #latestAudit(id) {
    return this.#chain?.latestRecord(id);
  }

  async #verifyAudit(id, envelope) {
    let newest;
    try {
      newest = await this.#latestAudit(id);
    } catch (cause) {
      throw codedError('ECORRUPT', `Record ${id} audit history is invalid`, {
        cause,
      });
    }
    const meta = envelope?.meta;
    if (!meta) {
      if (newest && newest.checksum !== null) {
        throw codedError('ECORRUPT', `Committed record ${id} is missing`);
      }
      return;
    }
    if (meta.audit === null && !newest && !this.entity(meta.entity).isAudited) {
      return;
    }
    if (newest?.hash !== meta.audit || newest.checksum !== meta.checksum) {
      throw codedError(
        'ECORRUPT',
        `Record ${id} contradicts its latest audit commitment`,
      );
    }
  }

  #verifyProof({ meta }) {
    const entity = this.entity(meta.entity);
    return verifyRecordProof(meta, entity, this.#auth, this.#keys);
  }

  // A meta-only change carries no data: views read the record again
  #notify(meta, previous, data, origin, isMetaOnly = false) {
    const isWatched =
      this.#listeners.get('change')?.size > 0 ||
      this.#subscriptions.has(meta.id) ||
      this.#views.has(meta.id);
    if (!isWatched) return;
    const event = {
      id: meta.id,
      entity: meta.entity,
      scope: meta.scope,
      revision: meta.revision,
      deleted: meta.deleted,
      sync: meta.sync,
      origin,
      delta: isMetaOnly ? null : projectionDelta(previous, data),
    };
    this.#emit('change', event);
    const subscribers = this.#subscriptions.get(meta.id);
    if (subscribers) {
      for (const listener of subscribers) this.#call(listener, event);
    }
    const view = this.#views.get(meta.id)?.deref();
    if (!view || view.entity !== meta.entity) return;
    if (meta.deleted) {
      view.applyDelete(event);
    } else if (isMetaOnly) {
      view.refresh().catch(() => {});
    } else {
      // The view copies the data itself, and only when it changes
      const { id, revision, heads } = meta;
      view.applyCommit({ id, revision, heads, data }, event);
    }
  }

  #call(listener, event, name) {
    const failed = (error) => {
      if (name !== 'error' && this.#listeners.get('error')?.size) {
        this.#emit('error', error);
      } else {
        queueMicrotask(() => {
          throw error;
        });
      }
    };
    try {
      const pending = listener(event);
      if (pending?.then) Promise.resolve(pending).catch(failed);
    } catch (error) {
      failed(error);
    }
  }

  #emit(name, event) {
    const listeners = this.#listeners.get(name);
    if (!listeners) return;
    for (const listener of listeners) this.#call(listener, event, name);
  }

  on(name, listener) {
    let listeners = this.#listeners.get(name);
    if (!listeners) {
      listeners = new Set();
      this.#listeners.set(name, listeners);
    }
    listeners.add(listener);
    return this;
  }

  off(name, listener) {
    this.#listeners.get(name)?.delete(listener);
    return this;
  }

  subscribe(id, listener) {
    let subscribers = this.#subscriptions.get(id);
    if (!subscribers) {
      subscribers = new Set();
      this.#subscriptions.set(id, subscribers);
    }
    subscribers.add(listener);
    return () => {
      subscribers.delete(listener);
      if (subscribers.size === 0) this.#subscriptions.delete(id);
    };
  }

  record(id, options = {}) {
    const read = (session) =>
      this.#observe(async () => {
        const envelope = await this.#records.read(id);
        if (!envelope || envelope.meta.deleted) return null;
        const { meta } = envelope;
        const cached = this.#views.get(id)?.deref();
        if (
          cached?.entity === meta.entity &&
          cached.revision === meta.revision &&
          !cached.isDeleted &&
          !isConflicted(meta)
        ) {
          return cached;
        }
        const data = await this.#materialize(envelope);
        if (data === null) return null;
        if (meta.encrypted) this.#checkSession(session);
        const snapshot = {
          id,
          revision: meta.revision,
          heads: meta.heads,
          data,
        };
        const current = this.#views.get(id)?.deref();
        if (current?.entity === meta.entity && !current.isDeleted) {
          current.applyCommit(snapshot);
          return current;
        }
        const view = createView(this, this.entity(meta.entity), snapshot);
        this.#views.set(id, new WeakRef(view));
        this.#collectedViews.register(view, id, view);
        return view;
      });
    return this.#entry(options.signal, read);
  }

  releaseView(id, view) {
    this.#collectedViews.unregister(view);
    if (this.#views.get(id)?.deref() === view) this.#views.delete(id);
  }

  merge(id, left, right, options = {}) {
    const write = () =>
      this.#writeValidated(async () => {
        const before = await this.#records.read(id);
        if (before?.meta.strategy !== 'versioned') {
          throw codedError('EVERSIONED', 'Versioned record is required');
        }
        const { meta } = before;
        const entity = this.entity(meta.entity);
        const command = commandOf('merge', id, null, options);
        options.signal?.throwIfAborted();
        if (!matchesTarget(meta, entity, command)) {
          return { hash: null, reason: 'stale' };
        }
        await this.#checkParents(meta, [left, right]);
        const identity = { id, entity: meta.entity, scope: meta.scope };
        const load = memoLoad((hash) => this.#records.readNode(id, hash, meta));
        const isVersion = hasVersions(entity);
        const result = isVersion
          ? await this.#mergeVersions(identity, meta.heads, left, right, load)
          : await mergeRevisions(identity, left, right, load);
        if (!result.hash) return result;
        if (result.hash === left || result.hash === right) {
          return { hash: result.hash };
        }
        if (result.node.schema !== entity.version) {
          throw schemaError('Merge needs current schema versions');
        }
        const heads = isVersion
          ? await nextVersionHeads(meta.heads, result, load)
          : nextHeads(meta.heads, result.hash, result.node);
        // A reconciled version that a head already follows is not a new head
        const isNewHead = heads.includes(result.hash);
        if (!isNewHead) return { hash: null, reason: 'stale' };
        const plan = planOf(command, entity, before, null, false);
        plan.heads = heads;
        plan.nodes = [[result.hash, result.node]];
        const merged = await reconstruct(result.hash, (hash) =>
          hash === result.hash ? result.node : load(hash),
        );
        if (!merged) throw codedError('ECONFLICT', 'Unresolved merged head');
        plan.deleted = !merged.present;
        const entry = { kind: 'revision', revision: result.hash };
        const data = merged.value ?? null;
        return this.#stageValidation(id, entity, data, null, async () => {
          await this.#commit(plan, entry, null, data);
          return { hash: result.hash };
        });
      });
    return this.#entry(options.signal, write);
  }

  // The heads cover every dot this replica committed for a record. Only when
  // they are dropped is their counter kept, never ahead of a committed head
  async #ownCounter(meta) {
    const { id, heads } = meta;
    let counter = await this.#records.counter(id, this.#replica);
    for (const hash of heads) {
      const node = await this.#records.readNode(id, hash, meta);
      if (!node) throw codedError('ECORRUPT', 'Missing version head');
      counter = Math.max(counter, clockCounter(node.clock.seen, this.#replica));
    }
    return counter;
  }

  // An authored merge version takes a dot after every counter this replica
  // issued for the record
  async #mergeVersions(identity, heads, left, right, load) {
    const nodes = await Promise.all(heads.map(load));
    const clocks = nodes.map((node) => node.clock.seen);
    const issued = await this.#records.counter(identity.id, this.#replica);
    const dot = nextDot(clocks, this.#replica, issued);
    return mergeVersions(identity, left, right, load, dot);
  }

  // A header scan in slot order over versioned records whose policy keeps
  // less than everything; each record is compacted under its own write
  retain(options = {}) {
    const { signal, cursor = null, limit = RETAIN_LIMIT } = options;
    const isCursor = cursor === null || RECORD_SLOT.test(cursor);
    if (!isCursor) return Promise.reject(new TypeError('Invalid cursor'));
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_RETAIN) {
      return Promise.reject(new RangeError('Invalid retain limit'));
    }
    const lifetime = this.#lifetime.signal;
    const stop = signal ? AbortSignal.any([signal, lifetime]) : lifetime;
    const sweep = async () => {
      await this.#purgeEdits();
      const ids = [];
      let last = cursor;
      let more = false;
      let scanned = 0;
      await this.#observe(async () => {
        for await (const { slot, meta } of this.#records.scan(cursor ?? '')) {
          stop.throwIfAborted();
          if (scanned === limit) {
            more = true;
            break;
          }
          scanned++;
          last = slot;
          const entity = this.#entities.get(meta.entity);
          const isKept = !entity || entity.retention === 'full';
          if (meta.strategy === 'versioned' && !isKept) ids.push(meta.id);
        }
      });
      const result = { cursor: null, compacted: 0, removed: 0, deferred: 0 };
      for (const id of ids) {
        stop.throwIfAborted();
        const removed = await this.#write(() => this.#retainOne(id));
        if (removed === null) result.deferred++;
        if (removed > 0) result.compacted++;
        result.removed += removed ?? 0;
      }
      if (more) result.cursor = last;
      return result;
    };
    return this.#admit(sweep());
  }

  // The competing heads of a versioned record with their origins, their
  // strict base and what merges without conflict; null when there is no
  // conflict. Waits for unlock to read protected values (K2)
  conflict(id, options = {}) {
    if (!isRecordId(id)) {
      return Promise.reject(new TypeError('Invalid record id'));
    }
    const describe = async (row) => {
      const analysis = await this.#analyzeRow(row);
      return analysis && conflictDescriptor(analysis);
    };
    return this.#read(id, describe, options.signal);
  }

  // Annotated conflicts in slot order. Only headers are read: no key
  conflicts(query = {}) {
    if (!isPlainObject(query)) {
      return Promise.reject(new TypeError('Invalid conflict query'));
    }
    const readMeta = async (id) => {
      const row = await this.#records.inspect(id);
      return row?.meta ?? null;
    };
    return this.#observe(() => this.#annotations.list(readMeta, query));
  }

  // Resolves a conflict that `key` names (D11.7–D11.9) and writes the
  // result on the competing heads with every write check. Resolves with
  // the new head, or null when the heads stay (`keep-both`, or a resolver
  // that keeps them). The analysis is read under the read lock, the
  // strategy and any resolver run outside every lock, and the write checks
  // the key again under the records lock
  resolve(id, options = {}) {
    if (!isRecordId(id)) {
      return Promise.reject(new TypeError('Invalid record id'));
    }
    if (!isPlainObject(options) || typeof options.key !== 'string') {
      return Promise.reject(new TypeError('Invalid conflict resolution'));
    }
    const attempt = async (session) => {
      const analysis = await this.#readIn(session, id, (row) =>
        this.#analyzeRow(row, true),
      );
      const entity = analysis && this.entity(analysis.record.entity);
      const context = {
        resolvers: this.#resolvers,
        authority: this.#authorityOf(entity),
      };
      const decision = await decideResolution(analysis, options, context);
      options.signal?.throwIfAborted();
      const write = () => this.#applyResolution(id, options, decision);
      return this.#writeValidated(write);
    };
    return this.#entry(options.signal, attempt);
  }

  async #analyzeRow(row, isResolving = false) {
    const meta = row?.meta;
    if (!meta) return null;
    if (meta.strategy !== 'versioned') {
      if (!isResolving) return null;
      throw codedError('EVERSIONED', 'Versioned record is required');
    }
    if (meta.heads.length < 2) return null;
    const entity = this.entity(meta.entity);
    const load = memoLoad((hash) =>
      this.#records.readNode(meta.id, hash, meta),
    );
    const annotation = await this.#annotations.read(meta.id);
    const graph = conflictGraph(entity, load);
    return analyzeConflict(meta, annotation, graph);
  }

  // 'self' when this storage signs as the collection's authority
  #authorityOf(entity) {
    const authority = entity?.authority ?? null;
    if (authority === null) return 'none';
    const keyId = typeof authority === 'string' ? authority : authority.keyId;
    return this.#signer?.keyId === keyId ? 'self' : 'other';
  }

  async #applyResolution(id, options, decision) {
    const before = await this.#records.read(id);
    const meta = before?.meta;
    if (meta && meta.strategy !== 'versioned') {
      throw codedError('EVERSIONED', 'Versioned record is required');
    }
    const isConflict = meta?.heads.length > 1;
    const key = isConflict ? await conflictKey(meta, meta.heads) : null;
    if (key !== options.key) throw conflictChanged();
    if (!decision) return null;
    if (decision.kept) {
      await this.#annotations.keep(id, meta.heads);
      return null;
    }
    const entity = this.entity(meta.entity);
    const identity = { id, entity: meta.entity, scope: meta.scope };
    const load = memoLoad((hash) => this.#records.readNode(id, hash, meta));
    const version = { load, schema: entity.version };
    const node = await this.#reconciledNode(
      identity,
      entity,
      decision,
      version,
    );
    const { state } = decision;
    const command = commandOf('resolve', id, null, { signal: options.signal });
    const plan = planOf(command, entity, before, null, !state.present);
    plan.heads = [node.hash];
    plan.nodes = [[node.hash, node.node]];
    const data = state.present ? state.value : null;
    const entry = { kind: 'revision', revision: node.hash };
    return this.#stageValidation(id, entity, data, null, async () => {
      await this.#commit(plan, entry, null, data);
      return node.hash;
    });
  }

  compact(id, retain = [], options = {}) {
    const write = () =>
      this.#write(async () => {
        const before = await this.#records.read(id);
        if (before?.meta.strategy !== 'versioned') {
          throw codedError('EVERSIONED', 'Versioned record is required');
        }
        if (!Array.isArray(retain)) {
          throw new TypeError('Invalid retained revisions');
        }
        const history = await this.#records.history(id, { beyond: true });
        const kept = retain.concat(this.#editBases(id, history));
        const plan = compactPlan(history, before.meta.heads, kept);
        const removed = await this.#compactNodes(id, history, plan);
        return { removed };
      });
    return this.#entry(options.signal, write);
  }

  // An edit session of this replica (D11.5): durable at once, and
  // registered with the uplink unless the record stays local. Advisory: it
  // never refuses or delays a write, here or anywhere else
  edit(id, options = {}) {
    if (!isRecordId(id)) {
      return Promise.reject(new TypeError('Invalid record id'));
    }
    return this.#openEdit(id, options, null);
  }

  // A record view's session, on the heads the view shows. A live session
  // is kept, or with `rebase` moved to those heads when it is on others;
  // an expired or released one is opened again on them
  async [OPEN_VIEW_EDIT](id, entity, heads, session, rebase) {
    const isLive =
      session !== null &&
      session.remote !== 'released' &&
      session.expires > Date.now();
    if (!isLive) {
      session?.release().catch(() => {});
      return this.#openEdit(id, { entity }, heads);
    }
    const base = session.base;
    const shown = base === null ? null : heads.toSorted();
    if (!rebase || sameJson(base, shown)) return session;
    const check = () => this.#hasNodes(id, shown);
    const isStored = await this.#observe(check);
    if (!isStored) throw editBaseUnavailable();
    await this.#edits.advance(session.session, id, shown);
    return session;
  }

  async #openEdit(id, options, heads) {
    const { reserve, duration, signal } = options;
    for (let attempt = 1; ; attempt++) {
      const target = await this.#observe(() => this.#editTarget(id, options));
      const isShown = heads !== null && target.base !== null;
      if (isShown) target.base = heads.toSorted();
      const settings = { reserve, duration, signal };
      const session = await this.#edits.open(target, settings);
      const check = () => this.#hasNodes(id, target.base);
      if (await this.#observe(check)) return session;
      await session.release();
      if (heads !== null || attempt === EDIT_ATTEMPTS) {
        throw editBaseUnavailable();
      }
    }
  }

  // Known registrations of the record: this replica's, those other
  // replicas made here, and those the uplink reported
  editing(id) {
    this.#assertOpen();
    if (!isRecordId(id)) throw new TypeError('Invalid record id');
    return this.#edits.editing(id);
  }

  // The base of a session is the record's heads, `[]` for a new versioned
  // record and null for a mutable one. Only headers are read: no key
  async #editTarget(id, options) {
    const meta = (await this.#records.inspect(id))?.meta ?? null;
    const name = meta?.entity ?? options.entity ?? DEFAULT_ENTITY;
    if (options.entity !== undefined && options.entity !== name) {
      throw codedError('EENTITY', `Record ${id} is another entity`);
    }
    const entity = this.entity(name);
    const scope = meta?.scope ?? options.scope ?? entity.scope;
    if (options.scope !== undefined && options.scope !== scope) {
      throw codedError('ESCOPE', 'Record scope conflicts');
    }
    if (entity.strategy === 'immutable') {
      throw codedError('EIMMUTABLE', 'Immutable records cannot be edited');
    }
    const isVersioned = entity.strategy === 'versioned';
    const base = isVersioned ? (meta?.heads ?? []).toSorted() : null;
    const local = entity.sync === 'local' || meta?.sync === 'local';
    return { id, entity: name, scope, base, local };
  }

  async #hasNodes(id, hashes) {
    if (hashes === null || hashes.length === 0) return true;
    const stored = new Set(await this.#records.listNodes(id));
    return hashes.every((hash) => stored.has(hash));
  }

  #editingChanged(target) {
    const registrations = this.#edits.editing(target.id);
    this.#emit('editing', { ...target, registrations });
  }

  // Expired remote registrations and unheard releases; a failure leaves
  // them for the next sweep
  async #purgeEdits() {
    try {
      await this.#edits.purge();
    } catch (error) {
      this.#emit('error', error);
    }
  }

  describeHistory(id, options = {}) {
    const read = () =>
      this.#observe(async () => describeGraph(await this.#records.history(id)));
    return this.#entry(options.signal, read);
  }

  async query(query = {}, options = {}) {
    const permit = options.permit ?? null;
    const normalized = normalizeQuery(query);
    const indexes = this.#indexesOf(normalized.entity);
    // A permit runs outside the lock, so each read takes it instead
    const observe = permit ? (read) => this.#observe(read) : undefined;
    const settings = { permit, observe };
    const read = async (session) => {
      const run = () => runQuery(this.#source, indexes, normalized, settings);
      const result = await (permit ? run() : this.#observe(run));
      const isProtected =
        this.#privateIndexes.has(normalized.entity) ||
        result.items.some((item) => this.entity(item.entity).encrypt);
      if (isProtected) this.#checkSession(session);
      return result;
    };
    return this.#entry(options.signal, read);
  }

  async *#scanRecords(filter, observe = (read) => read()) {
    let after = filter.cursor ?? '';
    let generation = -1;
    let cursor;
    const readBatch = async () => {
      // Discard prefetched bytes across commits before caching record bodies.
      if (generation !== this.#sequence) {
        await cursor?.return();
        cursor = this.#records.scan(after, true);
        generation = this.#sequence;
      }
      const rows = [];
      for (let n = 0; n < 32; n++) {
        const { done, value } = await cursor.next();
        if (done) return { done, rows };
        after = value.slot;
        const row = await this.#queryItem(value, filter);
        if (row) rows.push({ ...row, slot: value.slot });
      }
      return { done: false, rows };
    };
    try {
      for (;;) {
        const { done, rows } = await observe(readBatch);
        yield* rows;
        if (done) break;
      }
    } finally {
      await cursor?.return();
    }
  }

  async #queryItem({ meta, text }, filter) {
    if (
      meta.deleted ||
      (filter.entity && meta.entity !== filter.entity) ||
      (filter.entities && !filter.entities.has(meta.entity)) ||
      (filter.scope && meta.scope !== filter.scope)
    ) {
      return null;
    }
    return this.#queryRead(meta.id, text);
  }

  // A live record with resolved data, as a query row
  async #queryRead(id, text = undefined) {
    const envelope = await this.#records.read(id, text);
    const meta = envelope?.meta;
    if (!meta || meta.deleted || isConflicted(meta)) return null;
    const data = await this.#materialize(envelope);
    return data === null ? null : { meta: queryMeta(meta), data };
  }

  collectBinary(namespace, options = {}) {
    const { signal } = options;
    const mark = async () => {
      if (this.#closing) throw this.#closedError();
      if (this.#failure) throw this.#failure;
      const marked = new Set();
      let audited = 0;
      for await (const { meta, text } of this.#records.scan('', true)) {
        signal?.throwIfAborted();
        const envelope = await this.#records.read(meta.id, text);
        if (!envelope) {
          throw codedError('ECORRUPT', 'Binary mark record is missing');
        }
        if (envelope.meta.audit !== null) audited++;
        if (meta.deleted && meta.strategy !== 'versioned') continue;
        if (meta.strategy === 'versioned') {
          await this.#markVersionedBinaries(
            envelope.meta,
            namespace,
            marked,
            signal,
          );
        } else {
          const data = await this.#materialize(envelope);
          markBinaryReferences(data, namespace, marked);
        }
      }
      const expected = this.#chain ? await this.#chain.recordCount() : 0;
      if (audited !== expected) {
        throw codedError(
          'ECORRUPT',
          'Missing audited records during binary collection',
        );
      }
      return marked;
    };
    return this.#binary.gc(namespace, mark, options);
  }

  // Walks the history once from the heads, then rebuilds states parents
  // first, so only the walk queue and a few recent states stay in memory
  async #markVersionedBinaries(meta, namespace, marked, signal) {
    const { id, heads } = meta;
    const read = memoLoad((hash) => this.#records.readNode(id, hash, meta));
    const walk = new RevisionWalk(
      read,
      new Set(await this.#records.boundaries(id)),
    );
    const incomplete = () =>
      codedError('ECORRUPT', 'Binary mark has incomplete revision history');
    if ((await walk.pushAll(heads)).length > 0) throw incomplete();
    const step = async () => {
      signal?.throwIfAborted();
      if (walk.size === 0) return null;
      const { hash, missing } = await walk.next();
      if (missing.length > 0) throw incomplete();
      return hash;
    };
    const rebuild = replayStates(read);
    for await (const hash of reverseWalk(walk, step)) {
      signal?.throwIfAborted();
      const { state } = await rebuild(hash);
      if (state.present) markBinaryReferences(state.value, namespace, marked);
    }
  }

  // Explicit schema evolution through the ordinary mutation path
  async upgrade(entityName, { from, to, transform }) {
    const entity = this.entity(entityName);
    if (
      !Number.isSafeInteger(from) ||
      from < 1 ||
      to !== entity.version ||
      from >= to
    ) {
      throw schemaError('Upgrade must target the current schema version');
    }
    let count = 0;
    const conflicts = [];
    for await (const { meta } of this.#records.scan()) {
      if (meta.entity !== entityName || meta.schema !== from || meta.deleted) {
        continue;
      }
      if (isConflicted(meta)) {
        conflicts.push(meta.id);
        continue;
      }
      const snapshot = await this.readRecord(meta.id);
      if (!snapshot || snapshot.revision !== meta.revision) continue;
      const next = transform(snapshot.data);
      if (!isPlainObject(next)) {
        throw schemaError('Transform must return an object');
      }
      const options = { entity: entityName, revision: meta.revision };
      const command = commandOf('set', meta.id, next, options);
      command.upgrade = true;
      if (await this.#run(command)) count++;
    }
    if (conflicts.length > 0) {
      const error = conflictError(
        `${conflicts.length} records have competing heads`,
      );
      Object.assign(error, { count, conflicts });
      throw error;
    }
    return count;
  }

  // The audit chain, then, for a whole validation, every stored revision
  // node: a node that no longer matches its hash makes the result invalid
  async validate(options = {}) {
    const chain = this.#chain;
    const checkpoints = this.#checkpoints;
    const result = chain
      ? await this.#observe(() => chain.validate({ ...options, checkpoints }))
      : { valid: true, count: 0, detail: 'none' };
    const isWhole =
      (options.from ?? null) === null &&
      (options.last ?? Infinity) === Infinity;
    if (!result.valid || !isWhole) return result;
    const { signal } = options;
    const verify = () => this.#verifyNodes(signal);
    const reason = await this.#entry(signal, verify);
    return reason ? { ...result, valid: false, reason } : result;
  }

  // Pages of records in slot order. Each record's heads are checked in a
  // short shared lock and its other nodes outside every lock, so writers
  // go on during the scan. Encrypted nodes need their key: a locked store
  // waits for unlock
  async #verifyNodes(signal) {
    const lifetime = this.#lifetime.signal;
    const stop = signal ? AbortSignal.any([signal, lifetime]) : lifetime;
    let cursor = '';
    while (cursor !== null) {
      const after = cursor;
      let page;
      try {
        page = await this.#observe(() => this.#versionedPage(after, stop));
      } catch (error) {
        if (error?.code !== 'ECORRUPT') throw error;
        return error.message;
      }
      for (const id of page.ids) {
        stop.throwIfAborted();
        const reason = await this.#verifyRecordNodes(id, stop);
        if (reason) return reason;
      }
      cursor = page.cursor;
    }
    return '';
  }

  // Ids of versioned records among the next RETAIN_LIMIT slots after
  // `after`; the cursor is null after the last slot
  async #versionedPage(after, signal) {
    const ids = [];
    let cursor = null;
    let scanned = 0;
    for await (const { slot, meta } of this.#records.scan(after)) {
      signal.throwIfAborted();
      if (scanned === RETAIN_LIMIT) return { ids, cursor };
      scanned++;
      cursor = slot;
      if (meta.strategy === 'versioned') ids.push(meta.id);
    }
    return { ids, cursor: null };
  }

  // Node files are immutable and written whole, so their hashes are
  // checked without a lock, holding one node at a time. A node that fails
  // there is read again in a shared lock with the current metadata: one
  // removed or whose record was replaced meanwhile is not damage
  async #verifyRecordNodes(id, signal) {
    let meta = null;
    const heads = async () => {
      const found = (await this.#records.inspect(id))?.meta;
      if (found?.strategy !== 'versioned') return;
      for (const hash of found.heads) {
        const entry = await this.#records.readNodeEntry(id, hash, found);
        if (entry) continue;
        const reason = `Record ${id} is missing revision ${hash}`;
        throw codedError('ECORRUPT', reason);
      }
      meta = found;
    };
    const reason = await this.#observe(() => corruption(heads));
    if (reason || meta === null) return reason;
    const record = meta;
    const stored = await this.#records.listNodes(id);
    for (let i = 0; i < stored.length; i++) {
      signal.throwIfAborted();
      const hash = stored[i];
      const read = (owner) => this.#records.readNodeEntry(id, hash, owner);
      const failed = await corruption(() => read(record));
      if (!failed) continue;
      const confirm = async () => {
        const current = (await this.#records.inspect(id))?.meta;
        if (current?.strategy === 'versioned') await read(current);
      };
      const damage = await this.#observe(() => corruption(confirm));
      if (damage) return damage;
    }
    return '';
  }

  // Hooks for trusted contracts (lib/contract.js)
  saveImmutable(id, entity, data) {
    if (this.entity(entity).strategy !== 'immutable') {
      throw schemaError('Immutable entity required');
    }
    const command = commandOf('insert', id, data, { entity });
    return this.#run(command);
  }

  commitResult(request) {
    return this.#entry(request.signal, () => this.#commitResult(request));
  }

  async #commitResult(request) {
    const { id, entity, data, observed, evidence, signal, access } = request;
    const snapshots = async (authorize) => {
      const reads = [];
      for (const [key, expected] of observed) {
        const row = await this.#records.read(key);
        const revision = row && !row.meta.deleted ? row.meta.revision : null;
        if (revision !== expected) {
          throw conflictError(`Contract input ${key} changed`);
        }
        if (authorize) {
          const value = revision ? await this.#materialize(row) : undefined;
          reads.push({ subject: row?.meta ?? { id: key }, value });
        }
      }
      return reads;
    };
    // Grant callbacks (`validate`, a read filter) may read any record, and
    // their decisions are serialized against every write: they keep the
    // store-wide fence. Static rules see the read set, the target and the
    // call's arguments: publication is fenced on exactly those. Either way
    // the grant's signal and, for protected values, the key session they
    // were read in are checked too
    const hasValidate =
      access?.validate !== undefined && access.hasValidator !== false;
    const hasFilter =
      access?.canRead !== undefined && access.hasReadFilter !== false;
    const hasCallback = hasValidate || hasFilter;
    const position = async () => {
      if (hasCallback) return `${this.#sequence}`;
      const seqs = [];
      for (const [key] of observed) {
        seqs.push((await this.#records.inspect(key))?.meta.seq ?? 0);
      }
      seqs.push(await this.#recordFence(id));
      return seqs.join(':');
    };
    const isEncrypted = (meta) =>
      meta?.entity !== undefined && Boolean(this.entity(meta.entity).encrypt);
    let fence;
    let session = null;
    let isWatched = false;
    const watch = () => {
      if (isWatched) return;
      this.#records.watch(id);
      isWatched = true;
    };
    const signals = [signal, access?.signal].filter(Boolean);
    const active = signals.length ? AbortSignal.any(signals) : undefined;
    try {
      if (access) {
        session = this.#keys.session;
        const state = await this.#observe(async () => {
          const reads = await snapshots(true);
          const before = await this.#records.read(id);
          const subject = before?.meta ?? {
            id,
            entity,
            scope: this.entity(entity).scope,
          };
          const previous =
            before && !before.meta.deleted
              ? await this.#materialize(before)
              : null;
          watch();
          const exists = !!before;
          return { reads, subject, previous, exists, fence: await position() };
        });
        const { reads, subject, previous } = state;
        for (const read of reads) {
          await checkContractRead(access, read.subject, read.value);
        }
        if (state.exists) access.assert('write', subject, previous);
        access.assert('write', subject, data);
        await access.validate?.(subject, data, previous);
        const subjects = reads.map((read) => read.subject).concat(subject);
        if (!subjects.some(isEncrypted)) session = null;
        fence = state.fence;
      }
      // Checked when the write is staged and again when a schema validator
      // ran before publication
      const recheck = async () => {
        active?.throwIfAborted();
        const current = fence === undefined ? fence : await position();
        if (fence !== current) {
          throw conflictError('Storage changed during contract authorization');
        }
        if (session) this.#checkSession(session);
        if (!access) await snapshots(false);
      };
      return await this.#writeValidated(
        async () => {
          await recheck();
          const options = {
            entity,
            origin: 'contract',
            evidence,
            signal: active,
          };
          const command = commandOf('set', id, data, options);
          return this.#apply(command);
        },
        async (revision) => {
          const row = await this.#records.read(id);
          return { revision, block: row.meta.audit };
        },
        recheck,
      );
    } finally {
      if (isWatched) this.#records.unwatch(id);
    }
  }

  async audit(data, options = {}) {
    return this.#entry(options.signal, () => this.#auditNow(data));
  }

  #auditNow(data) {
    return this.#write(async () => (await this.#ensureChain()).addBlock(data));
  }

  // Seal elapsed audit periods; returns the published checkpoints
  async seal(now = Date.now(), options = {}) {
    if (!this.#chain) return [];
    const seal = async () => {
      await this.#checkpointKey(options);
      return this.#write(() => this.#checkpoints.seal(now));
    };
    if (options.wait === false) return seal();
    return this.#entry(options.signal, seal);
  }

  // The default checkpoint key is created at the first seal, outside every
  // lock: a locked store waits for unlock, or fails with `wait: false`
  async #checkpointKey({ signal, wait }) {
    const signer = this.#checkpointSigner;
    if (signer?.keyId !== CHECKPOINT_KEY || !signer.isStored) return;
    const keys = this.#keys;
    if (await keys.loadPublic(CHECKPOINT_KEY)) return;
    if (wait === false) {
      await keyAccess(keys).loadOrCreate(CHECKPOINT_KEY, 'sign');
    } else {
      await keys.loadOrCreate(CHECKPOINT_KEY, 'sign', { signal });
    }
  }

  // Internal access for the synchronization module
  get [SYNC_STORAGE]() {
    if (this.#internals) return this.#internals;
    this.#internals = Object.freeze({
      files: this.#files,
      signal: this.#lifetime.signal,
      assertOpen: () => this.#assertOpen(),
      records: this.#records,
      journal: this.#journal,
      write: (operation) => this.#write(operation),
      observe: (operation) => this.#observe(operation),
      replica: () => this.#replica,
      sequence: () => this.#sequence,
      history: () => this.#history,
      eviction: () => this.#eviction,
      entities: this.#entities,
      plan: planOf,
      commit: (plan, entry, previous, data) =>
        this.#commit(plan, entry, previous, data),
      retainLater: (id) => this.#retainLater(id),
      materialize: (envelope, revision) =>
        this.#materialize(envelope, revision),
      emit: (name, event) => this.#emit(name, event),
      checkData: validateData,
      hasValidator: this.#validate !== null,
      validateData: (entity, data, before) =>
        this.#validateData(entity, data, before),
      verifyProof: (meta) => this.#verifyProof({ meta }),
      binarySession: (namespace) => this.#binarySession(namespace),
      immediate: this.#immediate(),
      keySession: () => this.#keys.session,
      checkSession: (session) => this.#checkSession(session),
      progress: this.#progress,
      // Edit registrations: the editing route and the uplink session only
      edits: () => this.#edits,
      // Unattended reconciliation of imported competing heads
      reconcilePlan: (entity, record, load) => {
        const policy = this.#policies.get(entity.name);
        return reconcilePlan(policy, record, conflictGraph(entity, load));
      },
      runResolver: (planned, record) =>
        runResolver(planned, this.#resolvers, (error) =>
          this.#emit('error', mergeRefusal(record, error)),
        ),
      reconciledNode: (identity, entity, decision, options) =>
        this.#reconciledNode(identity, entity, decision, {
          ...options,
          schema: null,
        }),
      hasResolver: (name) => isPlainObject(this.#policies.get(name)),
    });
    return this.#internals;
  }

  // The key session signal of an encrypted binary namespace, or null
  #binarySession(namespace) {
    const isProtected = this.#binary[BINARY_PROTECTED](namespace);
    return isProtected ? this.#keys.session.signal : null;
  }

  // Storage consumption by area, measured on request. Advisory: it holds no
  // lock beyond one directory read, so concurrent writes may be half counted.
  async usage({ signal } = {}) {
    this.#assertOpen();
    const areas = await measureUsage(this.#files, { signal });
    const parts = [this.#indexes, ...this.#privateIndexes.values()];
    const found = await Promise.all(parts.map((indexes) => indexes.usage()));
    areas.indexes = mergeIndexUsage(found);
    return { root: this.#files.root, areas, total: totalUsage(areas) };
  }

  close() {
    return this.#shutdown(storageClosed());
  }

  #shutdown(reason) {
    if (!this.#closing) {
      this.#closing = Promise.resolve().then(() => this.#close());
      this.#lifetime.abort(reason);
    }
    return this.#closing;
  }

  async #closeFiles() {
    try {
      await this.#files.close();
    } finally {
      openFileSystems.delete(this.#files);
      this.#ownsFiles = false;
    }
  }

  // After its owner ended, the fenced files refuse the record lock: close
  // then waits for the record operations admitted before it instead
  async #exclusive(fn) {
    let isStarted = false;
    const run = () => {
      isStarted = true;
      return fn();
    };
    try {
      return await this.#files.lock('records', 'exclusive', run);
    } catch (error) {
      if (isStarted || !this.#owner?.signal.aborted) throw error;
      await Promise.allSettled(this.#admitted);
      return fn();
    }
  }

  async #close() {
    await this.#opening?.catch(() => {});
    this.#owner?.signal.removeEventListener('abort', this.#onOwnerEnd);
    if (!this.#ownsFiles) {
      keyAccess(this.#keys).close();
      return;
    }
    await this.#sync?.detach();
    // Drain writes admitted before close before shutting down binary I/O
    // and dropping keys
    await this.#exclusive(() => {});
    await this.#progress.drain();
    keyAccess(this.#keys).close();
    await this.#binary.close();
    await this.#exclusive(async () => {
      await this.#indexes.close();
      for (const indexes of this.#privateIndexes.values()) indexes.close();
      this.#listeners.clear();
      this.#subscriptions.clear();
      this.#views.clear();
      this.#records.forget();
      await this.#closeFiles();
    });
  }
}

const open = async (options = {}) => {
  const files = await openStorageFiles(options);
  let storage;
  try {
    storage = new Storage(files, options);
  } catch (error) {
    if (!options.files) await files.close();
    throw error;
  }
  return storage.open();
};

module.exports = { Storage, open };
