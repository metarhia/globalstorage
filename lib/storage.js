'use strict';

const { isPlainObject, hasExactKeys, anySignal } = require('metautil');
const { chunksOf, isIntegerInRange } = require('metautil');

const { codedError, canonical, copyJson, createUuid } = require('./format.js');
const { isUuid, isRecordId, readField, sameJson } = require('./format.js');
const { isSortedDigests, isDigest, jsonCost } = require('./format.js');
const { textCost, nestedSet, throwLater } = require('./format.js');
const { isFilesGone, readJsonState } = require('./fsi-common.js');
const { staleOwner } = require('./root-ownership.js');
const { measureUsage, totalUsage, removeTemporary } = require('./usage.js');
const { createMemoryFiles } = require('./fsi-memory.js');
const { openFiles } = require('./fsi-node.js');
const { systemElapsed } = require('./clock-node.js');
const { Publication, planOf, versionPlan } = require('./publication.js');
const { checkTime, stateLimit, scopeOf } = require('./publication.js');
const { RecordFiles } = require('./records.js');
const { isConflicted } = require('./records.js');
const {
  DEFAULT_ENTITY,
  normalizeSchema,
  validateData,
} = require('./schema.js');
const { schemaError } = require('./schema.js');
const { SYNC_POLICIES, hasVersions } = require('./schema.js');
const {
  Collection,
  createView,
  conflictError,
  READ_ENTITY_SNAPSHOT,
  LOCK_VIEW,
  OPEN_VIEW_EDIT,
  CALL_LISTENER,
} = require('./views.js');
const { merge, mergeAll, latestTime, change } = require('./crdt.js');
const { isDelta, kindOf, crdtNodeAt, emptyMap } = require('./crdt.js');
const { mutableData, createMutable, deleteMutable } = require('./crdt.js');
const { joinMutable, increment } = require('./crdt.js');
const { createRevision, reconstruct, nextHeads } = require('./revisions.js');
const { describeGraph, mergeRevisions } = require('./revisions.js');
const { compactPlan, RevisionWalk, historyChanged } = require('./revisions.js');
const { reverseWalk, replayStates } = require('./revisions.js');
const { nextClock, mergeVersions, maximalVersions } = require('./revisions.js');
const { nextDot, clockCounter, joinClocks } = require('./revisions.js');
const { findMergeBase, versionMergeBase } = require('./revisions.js');
const { IndexSet, MemoryIndex, normalizeIndexes } = require('./indexes.js');
const { IdbIndex } = require('./index-idb.js');
const { DiskIndex } = require('./index-disk.js');
const { EntryFiles, EntryLog } = require('./entries.js');
const { CHANGE_ENTITY, changeList } = require('./entries.js');
const { AUDIT_ENTITY, auditList } = require('./entries.js');
const { INVOCATION_ENTITY, invocationList } = require('./entries.js');
const { entryReference, appendItems } = require('./entries.js');
const { ENTRY_HEAD, listFolders } = require('./entries.js');
const { isBlockName, storedContents } = require('./entries.js');
const { CopyFiles, EntryCopy } = require('./entry-copies.js');
const { PeriodChain, loadPeriods } = require('./periods.js');
const { normalizeQuery, runQuery } = require('./query.js');
const { BinaryStore, binaryIdentity } = require('./binary.js');
const { BINARY_PROTECTED } = require('./binary.js');
const { KeyStore, keyAccess, keySigner } = require('./keys.js');
const { lockedError, retryUnlocked } = require('./keys.js');
const { checkContractRead, CONTRACT_COMMITS } = require('./contract.js');
const { sealBlinding, openBlinding } = require('./contract.js');
const { recordProof, verifyRecordProof } = require('./record-auth.js');
const { isSignedRecord, isSignedWrite } = require('./record-auth.js');
const { Synchronization, SYNC_STORAGE } = require('./sync.js');
const { ReplicaProgress, checkAbsence } = require('./replicas.js');
const { retentionPlan, revisionConfig } = require('./retention.js');
const { conflictPolicyOf, ConflictResolvers } = require('./conflicts.js');
const { ConflictAnnotations, conflictKey } = require('./conflicts.js');
const { analyzeConflict, conflictDescriptor } = require('./conflicts.js');
const { decideResolution, conflictChanged } = require('./conflicts.js');
const { reconcilePlan, runResolver, reconcile } = require('./conflicts.js');
const { mergeRefusal, RefusedRecords } = require('./conflicts.js');
const { EditRegistry, editParents } = require('./editing.js');
const { editBaseUnavailable, unknownEditSession } = require('./editing.js');

// An edit on the frontier can settle a registration after a crash.
const isFrontierEdit = (edit) =>
  hasExactKeys(edit, ['session', 'base', 'authored']) &&
  isUuid(edit.session) &&
  isSortedDigests(edit.base, 16) &&
  (edit.authored === null || isDigest(edit.authored));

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
const DEFAULT_SCOPE = 'default';
const INTERRUPTED_READ = Symbol('interrupted read');
const RETAIN_LIMIT = 256;
// A received state in memory, two bytes for a character: one text message
// of Metacom, 4 MiB by default, never holds more
const MAX_STATE_BYTES = 8 * 1024 * 1024;
const MAX_RETAIN = 4096;
// Records, or blocks of entries, that a binary collection marks under one
// short lock before its sweep
const MARK_BATCH = 32;
// Lists whose entries the storage makes itself: they name no binaries
const UNMARKED_LISTS = [CHANGE_ENTITY.name, INVOCATION_ENTITY.name];
// Records a scan reads together, under one short lock when it takes one
const QUERY_SCAN_BATCH = 32;
// Entries of a change list a check reads under one short lock
const CHANGE_PAGE = 1024;
const CHANGE_FIELDS = ['id', 'revision'];
// A failed contract call: what it asked for and how it ended
const FAILURE_FIELDS = [
  'contract',
  'version',
  'invocation',
  'target',
  'status',
];
const FAILURE_STATUSES = ['conflict', 'failed'];
// A base read before the session file is written may be compacted before
// it: the session is then opened again on the current heads
const EDIT_ATTEMPTS = 3;

// The entries check the operation
const checkAuditScope = (scope) => {
  if (typeof scope !== 'string' || scope.length === 0 || scope.length > 255) {
    throw new TypeError('Invalid audit scope');
  }
};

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

const hasNodes = (meta) => meta.strategy === 'versioned';

const sameMembers = (list, set) =>
  list.length === set.size && list.every((item) => set.has(item));
const openFileSystems = new WeakSet();
const MUTATIONS = ['insert', 'set', 'update', 'delete', 'increment', 'swap'];

const storageClosed = () => codedError('ECLOSED', 'Storage is closed');

// A storage closed because its owner was replaced says so, so that clients
// reconnect instead of retrying
const closedBy = (reason) =>
  reason?.code === 'ESTALE' ? staleOwner() : storageClosed();

const anotherEntity = (id) =>
  codedError('EENTITY', `Record ${id} is another entity`);

const scopeConflict = () => codedError('ESCOPE', 'Record scope conflicts');

const notRecords = (name) =>
  schemaError(`Entity ${name} is a log: use storage.entryLog()`);

const checkVersioned = (meta) => {
  if (meta?.strategy === 'versioned') return;
  throw codedError('EVERSIONED', 'Versioned record is required');
};

const commandOf = (op, id, data, options) => ({ op, id, data, options });

// An unchanged record still commits to upgrade, add evidence or add a proof
const forcesCommit = (command, before) =>
  command.upgrade ||
  command.options.evidence ||
  (command.options.sign && !before?.meta.proof);

// A write that made a revision its record already had below the heads
const pastRevision = (command, before) => {
  if (!forcesCommit(command, before)) return before.meta.revision;
  throw codedError('ECONFLICT', 'A later revision replaced this one');
};

// A versioned write on the sole head that leaves the value as it was
const isUnchanged = (command, before, parents, current, data) => {
  const heads = before?.meta.heads ?? [];
  const isSole =
    parents.length === 1 && heads.length === 1 && parents[0] === heads[0];
  return isSole && !forcesCommit(command, before) && sameJson(current, data);
};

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

// The heads after a created node: of versions, those no other one follows
const headsAfter = async (heads, { hash, node }, load) => {
  if (!node.clock) return nextHeads(heads, hash, node);
  const versions = [{ hash, seen: node.clock.seen }];
  for (const head of heads) {
    versions.push({ hash: head, seen: (await load(head)).clock.seen });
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

const changedKeys = (before, after) => {
  const keys = new Set(Object.keys(before ?? {}));
  const next = Object.keys(after ?? {});
  for (let i = 0; i < next.length; i++) keys.add(next[i]);
  return keys;
};

const noSingleValue = (parents) => {
  const message =
    parents.length > 1
      ? 'Competing heads have no single value to update'
      : 'The version to update holds no value';
  return codedError('ECONFLICT', message);
};

const DATA_OPS = ['insert', 'set', 'update', 'swap'];

// Only `delete` removes a record: every other write carries an object
const checkCommandData = ({ op, data }) => {
  if (!DATA_OPS.includes(op)) return;
  const fields = op === 'swap' ? data?.changes : data;
  if (!isPlainObject(fields)) {
    throw schemaError('Record data must be an object');
  }
};

// The caller's expected values are not checked: `canonical` refuses one
// that is no JSON
const matchesExpected = (data, expected) => {
  const keys = Object.keys(expected);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    const value = readField(data, key.split('.'));
    const wanted = expected[key];
    if (value === wanted) continue;
    if (value === undefined || wanted === undefined) return false;
    if (canonical(value) !== canonical(wanted)) return false;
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
    throw anotherEntity(meta.id);
  }
  if (meta && scope !== undefined && scope !== meta.scope) {
    throw scopeConflict();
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
  if (op === 'swap') return data.changes;
  if (op === 'update') return data;
  // Own fields only: a removed `toString` is not Object.prototype's, and a
  // `__proto__` field stays a field, which the write then refuses
  const result = Object.create(null);
  const keys = changedKeys(current, data);
  for (const key of keys) result[key] = readField(data, [key]);
  return result;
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
      if (!Number.isSafeInteger(amount)) {
        throw new TypeError('Counter amount must be a safe integer');
      }
      return change(state, path, kind, value + amount, stamp);
    }
    return increment(state, path, amount, stamp);
  }
  // change() rejects non-JSON with a TypeError and copies what it keeps
  const changes = mutableChanges(command, current);
  const deltas = [];
  const keys = Object.keys(changes);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    const kind = fieldKind(entity, state, key, 'lww');
    deltas.push(change(state, ['fields', key], kind, changes[key], stamp));
  }
  return mergeAll(deltas);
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
    const before = readField(previous, [key]);
    const after = readField(data, [key]);
    if (!sameJson(before, after)) delta[key] = after ?? null;
  }
  return copyJson(delta);
};

// Persisted indexes dominate when present: memory ones add only their rows.
// The files of a file index are measured with the rest of the storage
const mergeIndexUsage = (measured, found) => {
  const first = found[0];
  const isFiles = first.medium === 'files';
  const persisted = { files: 0, estimated: true, ...first };
  const merged = isFiles ? { ...measured, entries: first.entries } : persisted;
  for (const item of found.slice(1)) {
    merged.entries += item.entries;
    if (merged.logical !== null) merged.logical += item.logical;
  }
  return merged;
};

class Storage {
  #files = null;
  #records = null;
  #publication = null;
  #progress = null;
  #entities = null;
  #indexes = null;
  #privateIndexes = new Map();
  #binary = null;
  #keys = null;
  #signer = null;
  #auth = null;
  #sync = null;
  #internals = null;
  #schema = null;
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
  #stateBytes = MAX_STATE_BYTES;
  #resolvers = null;
  #policies = new Map();
  #edits = null;
  #annotations = null;
  #isRestored = false;
  // Contents of new entries go to the binary collections that run
  #marking = new Set();
  #entries = null;
  #copies = null;
  #periods = null;
  // Record reads for queries and index builds. Callers hold the record lock;
  // a scan given `observe` takes it for each batch instead.
  #source = {
    generation: () => this.#publication.sequence,
    getMany: (ids) => Promise.all(ids.map((id) => this.#queryRead(id))),
    scan: (filter, observe) => this.#scanRecords(filter, observe),
    since: (epoch, seq) => this.#publication.journal.since(epoch, seq),
  };
  // Lists of entries reach their files here, copies theirs
  #copyRun = Object.freeze(this.#listRun(() => this.#copies));
  #logRun = Object.freeze({
    ...this.#listRun(() => this.#entries),
    // Without the record lock: a close takes it inside the periods lock
    prove: async (signal, list, seq, record) => {
      this.#assertOpen();
      signal?.throwIfAborted();
      if (this.#periods === null) {
        throw codedError('EINVALID', 'The storage keeps no period hashes');
      }
      return this.#periods.prove(list, seq, record);
    },
    // In the record lock, as an append, so the close of the period sees it
    pin: (signal, list, check) => {
      const periods = this.#periods;
      if (periods === null) {
        throw codedError('EINVALID', 'The storage keeps no period hashes');
      }
      const pin = () =>
        this.#write(() => {
          check();
          return periods.pin(list);
        });
      return this.#entry(signal, pin);
    },
  });

  constructor(files, options) {
    this.#files = files;
    this.#owner = files.owner ?? null;
    this.#isRestored = options.restored === true;
    this.#schema = options.schema ?? null;
    this.#validate = options.validate ?? null;
    const { maxStateBytes = MAX_STATE_BYTES } = options;
    if (!isIntegerInRange(maxStateBytes, 1)) {
      throw new RangeError('Invalid state limit');
    }
    this.#stateBytes = maxStateBytes;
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
      now: options.now ?? Date.now,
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
    });
    this.#publication = new Publication(files, this.#records, options, {
      report: (error) => this.#emit('error', error),
      changed: (meta) => this.#recordChange(meta),
      invoked: (evidence, meta) => this.#invoked(evidence, meta),
    });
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
    this.#indexes = new IndexSet(
      definitions,
      this.#indexBackend(definitions),
      source,
    );
    const now = options.now ?? Date.now;
    if (typeof now !== 'function') throw new TypeError('Invalid clock');
    const periods = options.periods ?? null;
    if (periods !== null) {
      const own = keySigner(periods.signer ?? null, this.#keys);
      const settings = { ...periods, signer: own ?? this.#signer };
      this.#periods = new PeriodChain(files, settings, {
        now,
        elapsed: options.elapsed ?? systemElapsed,
        write: (operation) => this.#write(operation),
        erase: (list, seq, mark) => this.#entries.eraseMarked(list, seq, mark),
        emit: (name, event) => this.#emit(name, event),
        keys: this.#keys,
        changes: {
          list: (list, after, limit) =>
            this.#changeProblems(list, after, limit),
          records: (after, limit) =>
            this.#observe(() => this.#unlistedRecords(after, limit)),
        },
      });
      // A close that waited for the key store goes on after the unlock
      const wake = () => this.#periods.wake();
      keyAccess(this.#keys).watch({ resume: wake });
    }
    const entryKeys = keyAccess(this.#keys);
    const added = (content) => {
      for (const mark of this.#marking) mark(content);
    };
    this.#entries = new EntryFiles(files, entryKeys, now, this.#periods, added);
    this.#copies = new CopyFiles(files, entryKeys, added);
    this.#binary = new BinaryStore(files, {
      ...options.binary,
      keys: this.#keys,
    });
    // A lock drops protected plaintext at once and again after its drain;
    // the hooks only reset memory: they never lock, wait or take a lock
    const forget = () => this.#forgetProtected();
    keyAccess(this.#keys).watch({ lock: forget, wipe: forget });
    CONTRACT_COMMITS.set(this, {
      result: (request) =>
        this.#entry(request.signal, () => this.#commitResult(request)),
      failure: (evidence) => this.#commitFailure(evidence),
      blinding: (content) => this.#blindingOf(content),
    });
  }

  // IndexedDB in the browser, nothing persisted for memory files and page
  // files of the storage elsewhere
  #indexBackend(definitions) {
    const files = this.#files;
    const protect = (task) => files.protect(task);
    const hasIdb = files.indexedDB && typeof indexedDB !== 'undefined';
    if (hasIdb) return new IdbIndex(definitions, files.root, protect);
    if (files.root === 'memory') return new MemoryIndex();
    const journal = this.#publication.journal;
    const epoch = () => journal.epoch;
    const retained = () => journal.retained;
    return new DiskIndex(definitions, files, { protect, epoch, retained });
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
    await files.protect(() => this.#publication.openMeta(this.#isRestored));
    this.#indexes.backend.replica = this.#publication.replica;
    await loadPeriods(files, this.#periods, this.#publication.replica);
    const { edit, swept } = await this.#publication.open();
    const problems = await this.#progress.load();
    problems.push(...swept);
    this.#edits = new EditRegistry(files, {
      replica: this.#publication.replica,
      changed: (target) => this.#editingChanged(target),
      onError: (error) => this.#emit('error', error),
    });
    const damaged = await files.protect(() => this.#edits.load());
    problems.push(...damaged);
    await this.#settleEdit(edit, problems);
    await this.#indexes.adopt();
    this.#createCollections();
    // Reported once the caller can listen: damaged progress opens anyway
    if (problems.length > 0) this.#reportLater(problems);
    this.#periods?.start();
    return this;
  }

  // A crash, or an interruption, between a committed write and its session
  // file leaves the session on its previous base, an ancestor of the head
  // it wrote: the next write would conflict with its own previous one. The
  // frontier names the session and its new base; a failure is reported
  // The field is advisory: one that is malformed, or names nodes the
  // record does not hold, is ignored and reported
  async #settleEdit(found, problems = null) {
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
      const { session, base, authored } = edit;
      await this.#edits.settle(session, id, base, authored);
    } catch (error) {
      if (problems) problems.push(error);
      else this.#emit('error', error);
    }
  }

  // The indexes take a write that turns out committed, and its watchers hear
  // of it once the storage works again
  async #resumeInterrupted() {
    const publication = this.#publication;
    const settled = await publication.resume(async (found) => {
      const { meta, record, edit, isCommitted } = found;
      await this.#settleEdit(edit);
      if (!isCommitted) return null;
      const session = this.#keys.session;
      let data = null;
      // Recovery holds no key: an encrypted record's private index is built
      // again on its next use, and its watchers learn of the commit as meta
      const isSealed = Boolean(record) && !Object.hasOwn(record, 'state');
      if (isSealed) {
        this.#privateIndexes.get(meta.entity)?.invalidate();
      } else if (record && !meta.deleted && !isConflicted(meta)) {
        data = await this.#materialize(record);
      }
      await this.#files.protect(() => this.#applyIndexes(meta, data, session));
      return { meta, data, isSealed, session };
    });
    if (settled === null) return;
    const { meta, data, isSealed, session } = settled;
    const isMetaOnly = isSealed || !this.#isCurrent(session, meta.entity);
    this.#notify(meta, null, data, 'recovery', isMetaOnly);
    this.#emit('recover', { generation: publication.sequence });
  }

  #createCollections() {
    for (const entity of this.#entities.values()) {
      const { name } = entity;
      if (name === 'contract' || entity.strategy === 'log') continue;
      if (name in this) continue;
      Object.defineProperty(this, name, {
        value: new Collection(this, name),
        enumerable: true,
      });
    }
  }

  get replica() {
    return this.#publication.replica;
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

  get periods() {
    return this.#periods;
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
    return this.#publication.sequence;
  }

  collection(name) {
    if (this.entity(name).strategy === 'log') throw notRecords(name);
    return new Collection(this, name);
  }

  // Lists share the record lock: appends serialize with record writes, and
  // reads wait for them. The files come with the constructor, after the run
  #listRun(filesOf) {
    return {
      read: (signal, operation, isProtected) => {
        const read = (session) =>
          this.#observe(async () => {
            const value = await operation(filesOf());
            if (isProtected) this.#checkSession(session);
            return value;
          });
        return this.#entry(signal, read);
      },
      write: (signal, operation) => {
        const write = () => this.#write(() => operation(filesOf()));
        return this.#entry(signal, write);
      },
    };
  }

  #logEntity(name) {
    this.#assertOpen();
    const entity = this.entity(name);
    if (entity.strategy !== 'log') {
      throw schemaError(`Entity ${name} is not a log`);
    }
    return entity;
  }

  // The node that orders the lists of this storage, '' without periods
  #listNode() {
    return this.#periods?.node ?? '';
  }

  // The entries of a log entity in one scope; the scope defaults to the
  // entity's own
  entryLog(name, scope = undefined) {
    const entity = this.#logEntity(name);
    const node = this.#listNode();
    return new EntryLog(this.#logRun, entity, scope ?? entity.scope, node);
  }

  // A copy of a list that `node` orders, kept from the pages it gives
  entryCopy(name, scope = undefined, node = '') {
    const entity = this.#logEntity(name);
    return new EntryCopy(this.#copyRun, entity, scope ?? entity.scope, node);
  }

  // The writes of synchronized records in a scope, as the storage keeps
  // them: read, prove and verify as a list of entries, never written
  changes(scope = 'default') {
    if (this.#periods === null) {
      throw codedError('EINVALID', 'The storage keeps no change lists');
    }
    const node = this.#listNode();
    return new EntryLog(this.#logRun, CHANGE_ENTITY, scope, node);
  }

  // Each write of a synchronized record with period hashes, unless its
  // entity opts out
  #keepsChanges(meta) {
    if (this.#periods === null || meta.sync === 'local') return false;
    return this.#entities.get(meta.entity)?.hasChanges !== false;
  }

  // In the commit of a write, or when recovery finds it committed: the
  // operation is the sequence of the write, so a repeat appends nothing
  async #recordChange(meta) {
    if (!this.#keepsChanges(meta)) return;
    const { id, revision, seq, scope } = meta;
    const item = { operation: String(seq), content: { id, revision } };
    const list = changeList(scope, this.#listNode());
    await this.#entries.appendOne(list, [item]);
  }

  // Up to `limit` entries of a change list after the position `after`
  // against the stored records: each names a write its record holds or
  // has gone past. The next `after` is null at the end
  async #changeProblems(list, after, limit) {
    const problems = [];
    const range = { after, limit: Math.min(limit, CHANGE_PAGE) };
    const page = await this.#observe(() => this.#entries.read(list, range));
    const { entries } = page;
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      const reason = await this.#changeProblem(list, entry);
      if (reason === '') continue;
      const id = isRecordId(entry.content?.id) ? entry.content.id : '';
      problems.push({ seq: entry.seq, id, reason });
    }
    const count = entries.length;
    return { problems, after: page.next, count };
  }

  async #changeProblem(list, entry) {
    const { content, operation } = entry;
    const seq = Number(operation);
    const isChange =
      hasExactKeys(content, CHANGE_FIELDS) &&
      isRecordId(content.id) &&
      isDigest(content.revision) &&
      Number.isSafeInteger(seq) &&
      String(seq) === operation;
    if (!isChange) return 'Invalid change entry';
    const meta = await this.#records.meta(content.id).catch((error) => {
      if (error?.code === 'ECORRUPT') return error;
      throw error;
    });
    if (meta instanceof Error) return meta.message;
    if (meta === null) return 'Record is missing';
    if (meta.scope !== list.scope) return 'Record of another scope';
    if (meta.seq < seq) return 'Record is older than its change list';
    const isSame = meta.seq > seq || meta.revision === content.revision;
    return isSame ? '' : 'Record differs from its change list';
  }

  // Stored records after the slot `after`, up to `limit`: each one of a
  // change list has its newest write there. `after` is null at the end
  async #unlistedRecords(after, limit) {
    const problems = [];
    let count = 0;
    let last = '';
    for await (const { slot, meta } of this.#records.scan(after)) {
      count++;
      last = slot;
      if (this.#keepsChanges(meta)) {
        const reason = await this.#listedProblem(meta);
        if (reason !== '') {
          problems.push({ scope: meta.scope, id: meta.id, reason });
        }
      }
      if (count === limit) break;
    }
    return { problems, after: count === limit ? last : null, count };
  }

  async #listedProblem(meta) {
    const list = changeList(meta.scope, this.#listNode());
    const entry = await this.#entries.find(list, String(meta.seq));
    if (entry === null) return 'Record is not in its change list';
    const { content } = entry;
    const isSame =
      content?.id === meta.id && content?.revision === meta.revision;
    return isSame ? '' : 'Record differs from its change list';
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
  // again
  async #entry(signal, attempt) {
    const wait = anySignal(signal, this.#lifetime.signal);
    return retryUnlocked(this.#keys, wait, attempt);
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
    const failedAtEntry = this.#publication.failure;
    const write = this.#files.lock('records', 'exclusive', async () => {
      const failure = this.#publication.failure;
      if (failure) {
        if (failure !== failedAtEntry) throw failure;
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
          const current = await this.#records.position(id);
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

  async #watchFence(id) {
    this.#records.watch(id);
    try {
      return await this.#records.position(id);
    } catch (error) {
      this.#records.unwatch(id);
      throw error;
    }
  }

  async #observe(operation) {
    this.#assertOpen();
    const read = this.#files.lock('records', 'shared', () =>
      this.#publication.failure ? INTERRUPTED_READ : operation(),
    );
    const result = await this.#admit(read);
    return result === INTERRUPTED_READ ? this.#write(operation) : result;
  }

  #stamp(state) {
    const time = this.#publication.tick(latestTime(state));
    return { time, replica: this.#publication.replica };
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
      load = this.#records.loader(meta.id, meta);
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
    const immediate = Object.freeze({
      readRecord: (id, options = {}) =>
        now(id, (row) => row && this.#snapshot(row, options.revision)),
      metadata: (id) => now(id, (row) => (row ? copyJson(row.meta) : null)),
    });
    CONTRACT_COMMITS.set(immediate, {
      result: (request) => this.#commitResult(request),
      failure: (evidence) => this.#commitFailure(evidence),
    });
    return immediate;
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
        checkTime(latestTime(fields));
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
        const state = before?.state ?? emptyMap();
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
    // Its signature is not asked for: a record whose signer is not accepted any
    // more goes in this way, and comes again from the uplink
    const load = () => this.#records.unverified(id);
    const observe = () =>
      this.#observe(async () => {
        const row = await load();
        return row ? copyJson(row.meta) : null;
      });
    const observed = await this.#entry(options.signal, observe);
    if (!observed || !matchesOptions(observed, options)) return false;
    // A node answers for every write its change lists name
    if (this.#keepsChanges(observed)) {
      throw codedError('EINVALID', 'A record in a change list stays');
    }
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
        const before = await load();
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
        if (hasVersions(entity)) plan.counter = await this.#ownCounter(meta);
        await this.#commitEviction(plan);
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
        if (!MUTATIONS.includes(item?.op)) {
          const error = new TypeError(`Unknown mutation ${item?.op}`);
          error.completed = completed;
          throw error;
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
    if (entity.strategy === 'log') throw notRecords(entity.name);
    const isMissing = !before || before.meta.deleted;
    if (command.op === 'insert' && !isMissing) {
      if (entity.strategy !== 'immutable') {
        throw codedError('EEXIST', `Record ${command.id} exists`);
      }
    }
    const isCreate = command.op === 'insert' || command.op === 'set';
    if (isMissing && !isCreate && !command.upgrade) {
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
      throw anotherEntity(command.id);
    }
    if (scope !== own.scope) {
      throw scopeConflict();
    }
    const options = { ...command.options, entity, scope };
    return { ...command, options, authored: own.authored };
  }

  // After a write with a session, under the same lock: its base moves to
  // the new head and it renews. The write stands when this fails
  async #advanceEdit(command, base, authored = null) {
    const { edit } = command.options;
    if (edit === undefined) return;
    const { id } = command;
    await this.#attempt(() => this.#edits.advance(edit, id, base, authored));
  }

  // A step whose failure is reported and fails nothing else
  async #attempt(step) {
    try {
      await step();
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
      if (!sameJson(before.state, data)) {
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
    const state = before?.state ?? emptyMap();
    // A schema upgrade must preserve the original deletion time.
    if (command.upgrade && before.meta.deleted) {
      const plan = planOf(command, entity, before, state, true);
      return this.#commit(plan, { kind: 'record' }, null, null);
    }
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
    const load = this.#records.recentLoader(id, before?.meta);
    const parents = await this.#parentsOf(command, entity, before, load);
    if (parents.length > 1 && !options.parents && !options.edit) {
      throw codedError('ECONFLICT', 'Competing heads require explicit parents');
    }
    let current = null;
    if (parents.length === 1) {
      const value = await reconstruct(parents[0], load);
      current = value?.present ? value.value : null;
    }
    // Built from nothing, the update would drop every field it does not name
    if (op === 'update' && current === null) throw noSingleValue(parents);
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
        if (isUnchanged(command, before, parents, current, data)) {
          return before.meta.revision;
        }
        const version = { parents, state, load };
        const created = await this.#createVersion(
          command,
          entity,
          before,
          version,
        );
        if (created.heads === null) return pastRevision(command, before);
        const written = versionPlan(command, entity, before, {
          heads: created.heads,
          nodes: [[created.hash, created.node]],
          state,
        });
        const entry = { kind: 'revision', revision: created.hash };
        return this.#commit(written.plan, entry, current, written.data);
      },
    );
  }

  // A new version of the record on `parents`, with the heads that follow, null
  // when they are past it already
  async #createVersion(command, entity, before, version) {
    const { parents, state, load } = version;
    const identity = this.#records.identityOf({
      id: command.id,
      entity: entity.name,
      scope: scopeOf(command, entity, before),
    });
    const { id } = identity;
    const current = before?.meta.heads ?? [];
    const clock = hasVersions(entity)
      ? await this.#versionClock(id, parents, current, load)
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
    const heads = await this.#headsWith(before?.meta, created, load);
    if (heads !== null) await this.#checkFollowed(id, heads, created);
    return { ...created, identity, heads };
  }

  // The heads of the record with a new version, or null when they already
  // follow it. A reconciled version may be in the past of a head and still not
  // be stored: then it is not among the heads
  async #headsWith(meta, created, load) {
    const isPast = await this.#isPast(meta, created);
    if (isPast) return null;
    return headsAfter(meta?.heads ?? [], created, load);
  }

  // A received keyframe can name as its cut a revision that is made here only
  // later, whatever depth it claims. Written, the revision would end below
  // content its author has not seen, and the cut would hide its history. So
  // the change is refused, while other content or all heads as parents still
  // work. A sole head cannot be the parent of a revision below it, so this
  // reads the cuts only when a change leaves competing heads
  async #checkFollowed(id, heads, { hash, node }) {
    if (heads.length < 2 || node.clock) return;
    const cuts = await this.#records.boundaries(id);
    if (!cuts.includes(hash)) return;
    throw codedError('ECONFLICT', 'A received revision follows this change');
  }

  // A revision has no random part, so a change made again on older parents, by
  // another edit session or here, can be one that the heads already follow. It
  // is no head beside its own descendants: every replica refuses such an offer
  async #isPast(meta, { hash, node }) {
    const heads = meta?.heads ?? [];
    const isNext = node.parents.every((parent) => heads.includes(parent));
    if (node.clock || isNext || heads.includes(hash)) return false;
    return this.#records.reaches(meta, [hash]);
  }

  // A write with an edit session. When the heads moved, it
  // branches from the session's base, and the entity's unattended policy
  // reconciles the two heads in the same write: an identical state or a
  // strict three-way merge at once, a custom resolver outside the lock.
  // A merge that fails validation leaves both heads (fail closed), and so
  // does a signed write: its signer has not seen the other change
  async #applyEdited(command, entity, before, version) {
    const { parents, current, state } = version;
    const data = state.present ? state.value : null;
    if (data !== null) validateData(entity, data);
    if (isUnchanged(command, before, parents, current, data)) {
      await this.#advanceEdit(command, before.meta.heads, command.authored);
      return before.meta.revision;
    }
    const created = await this.#createVersion(command, entity, before, version);
    if (created.heads === null) {
      const revision = pastRevision(command, before);
      await this.#advanceEdit(command, [created.hash], command.authored);
      return revision;
    }
    const load = (hash) =>
      hash === created.hash ? created.node : version.load(hash);
    const { identity } = created;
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
    const { command, before, created, entity, identity, load } = edited;
    const isBranch =
      created.heads.length === 2 && created.heads.includes(created.hash);
    if (!isBranch) return null;
    const { sign } = command.options;
    if (isSignedWrite(entity, before?.meta, sign)) return null;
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
      const options = { load };
      const merged = await this.#reconciledNode(
        identity,
        entity,
        decision,
        options,
      );
      nodes.push([merged.hash, merged.node]);
      heads = [merged.hash];
    }
    let state = decision?.state ?? null;
    if (!decision && heads.length === 1) {
      state = await reconstruct(heads[0], load);
    }
    const version = { heads, nodes, state };
    const { plan, data } = versionPlan(command, entity, before, version);
    plan.origins = { [created.hash]: 'local' };
    const isSole = heads.length === 1;
    const advanced = isSole ? heads : [created.hash];
    const { edit, sign } = command.options;
    const isSigned = isSignedWrite(entity, before?.meta, sign);
    const joined = decision ? created.hash : null;
    const unseen = command.authored ?? joined;
    const authored = isSigned ? null : unseen;
    plan.edit = { session: edit, base: advanced, authored };
    const entry = decision
      ? { kind: 'revision', heads }
      : { kind: 'revision', revision: created.hash };
    const revision = await this.#commit(plan, entry, edited.current, data);
    await this.#advanceEdit(command, advanced, authored);
    return revision;
  }

  // The last counter kept for this replica's dots of the record
  #issued(id) {
    return this.#records.counter(id, this.replica);
  }

  // The version a decision writes on the competing heads, with the default
  // limits (never the collection's creation config). Unattended, it takes
  // the heads' highest schema, so every replica that reconciles the pair
  // writes the same revision; under `snapshot` an identical state has no
  // dot, and anything else takes this replica's next dot from the heads
  // and the persisted counter, read under the records lock
  async #reconciledNode(identity, entity, decision, options) {
    const { load, schema: known = null } = options;
    const { parents } = decision;
    const nodes = [];
    for (let i = 0; i < parents.length; i++) {
      const node = await load(parents[i]);
      if (!node) throw historyChanged();
      nodes.push(node);
    }
    const schema = known ?? Math.max(...nodes.map((node) => node.schema));
    let clock = null;
    if (hasVersions(entity)) {
      const clocks = nodes.map((node) => node.clock.seen);
      if (decision.identical) {
        clock = { dot: null, seen: joinClocks(...clocks) };
      } else {
        let { issued } = options;
        issued ??= await this.#issued(identity.id);
        clock = nextClock(clocks, clocks, this.replica, issued);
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
  async #parentsOf(command, entity, before, load) {
    const { edit, parents, sign } = command.options;
    if (edit !== undefined) {
      if (parents !== undefined) {
        throw new TypeError('An edit session sets the parents');
      }
      const isStored = async (hash) => {
        const node = await load(hash);
        return node !== null;
      };
      const base = await editParents(
        this.#edits,
        edit,
        command.id,
        isStored,
        isSignedWrite(entity, before?.meta, sign),
      );
      if (base === null) throw unknownEditSession();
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
    const issued = await this.#issued(id);
    return nextClock(parentClocks, headClocks, this.replica, issued);
  }

  // The commit, the indexes over it, and the mark of its sequence
  async #publish(write, data, session) {
    const { meta } = write.envelope;
    const index = () => this.#applyIndexes(meta, data, session);
    await this.#publication.commit(write, index);
    await this.#markSequence(meta.seq);
  }

  // An eviction takes the record away: nothing is prepared, sealed or signed
  async #commitEviction(plan) {
    const session = this.#keys.session;
    const { meta: before } = plan.before;
    plan.signal?.throwIfAborted();
    const seq = this.#publication.sequence + 1;
    const meta = { ...before, seq, deleted: true, sync: 'local' };
    const entry = { kind: 'evict' };
    const write = { plan, envelope: { meta }, entry, nodes: null };
    await this.#publish(write, null, session);
    if (isConflicted(before)) await this.#clearConflict(meta.id);
    this.#notify(meta, null, null, 'evict');
  }

  // A write or a change of the policy
  async #commit(plan, entry, previous, data) {
    const session = this.#keys.session;
    const { id, entity, before } = plan;
    const isVersioned = entity.strategy === 'versioned';
    const isConflict = isVersioned && plan.heads.length > 1;
    plan.signal?.throwIfAborted();
    const seq = this.#publication.sequence + 1;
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
    };
    const { revision, text } = await this.#records.prepareRevision(
      fields,
      plan.state,
    );
    fields.revision = revision;
    // One that is over the limit by local writes may still shrink
    const size = textCost(text);
    if (size > plan.stateBytes && size > jsonCost(before?.state ?? null)) {
      throw stateLimit();
    }
    // A write is signed or its proof verified; a policy change keeps the
    // previous proof, which must still cover the rewritten fields
    const isWrite = plan.mode === 'write';
    const signed = isWrite
      ? await recordProof(
          fields,
          entity,
          before?.meta,
          plan,
          this.#auth,
          this.#keys,
        )
      : { proof: before.meta.proof, proofs: before.meta.proofs };
    if (signed.proof) fields.proof = signed.proof;
    if (signed.proofs) fields.proofs = signed.proofs;
    if (!isWrite) await this.#verifyProof({ meta: fields });
    // An unchanged write returns before encrypting and checksumming. An
    // import that only adds history below the heads is no such write
    const addsHistory = plan.staged?.hashes.length > 0;
    if (
      isWrite &&
      !plan.evidence &&
      !addsHistory &&
      before &&
      Boolean(before.meta.proof) === Boolean(fields.proof) &&
      sameJson(before.meta.proofs ?? null, fields.proofs ?? null) &&
      before.meta.revision === revision
    ) {
      return revision;
    }
    const envelope = await this.#records.createEnvelope(
      fields,
      plan.state,
      text,
    );
    if (data !== null) await this.#checkUnique(entity, id, data, plan.scope);
    const nodes = await this.#publication.prepareNodes(plan, fields);
    // Annotated before the commit that leaves competing heads: a crash can
    // leave a stale annotation, which readers drop, but never lose one
    const annotation = isConflict
      ? await this.#annotateConflict(plan, before?.meta ?? fields)
      : null;
    await this.#publish({ plan, envelope, entry, nodes }, data, session);
    const wasConflict = before !== null && isConflicted(before.meta);
    if (wasConflict && !isConflict) await this.#clearConflict(id);
    const isRetained = isVersioned && entity.retention !== 'full';
    if (isRetained && !plan.retainLater) await this.#retainNow(id);
    const isMetaOnly = !this.#isCurrent(session, entity.name);
    this.#notify(envelope.meta, previous, data, plan.origin, isMetaOnly);
    if (annotation) await this.#conflictChanged(envelope.meta, annotation);
    return envelope.meta.revision;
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
        if (dot) {
          origins[head] = dot[0] === this.replica ? 'local' : 'remote';
        }
      }
    }
    const stale = plan.stale === true;
    return this.#annotations.mark(plan.id, plan.heads, { origins, stale });
  }

  // A resolved conflict's annotation is dropped; one left behind is only
  // ignored by readers, so a failure is reported and the commit stands
  #clearConflict(id) {
    return this.#attempt(() => this.#annotations.clear(id));
  }

  #conflictChanged(meta, { stale }) {
    return this.#attempt(async () => {
      const { id, entity, scope, heads } = meta;
      const key = await conflictKey(meta, heads);
      this.#emit('conflict', { id, entity, scope, key, stale });
    });
  }

  // Hourly marks tell where the sequence was when replicas fell behind. A
  // lost mark only lowers what liveness asks, so a failure is reported
  #markSequence(seq) {
    return this.#attempt(() => this.#progress.mark(seq));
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
      if (!isFilesGone(error)) this.#emit('error', retentionError(id, error));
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
  // any is known. Records that never leave are always settled. The
  // uplink's acknowledged position passes a record it refused, which it
  // does not hold: its history stays until the record passes, or as long as a
  // replica may be away
  async #isSettled(meta, entity) {
    if (meta.sync === 'local' || entity.sync === 'local') return true;
    if (!this.#progress.settled(meta.seq)) return false;
    const refused = new RefusedRecords(this.#files);
    const since = Date.now() - this.#progress.absence;
    const isAwaited = await refused.isAwaited(meta.id, since);
    return !isAwaited;
  }

  // Compacts one record's history under its collection policy,
  // inside the write lock. Heads, merge bases and kept chains stay, so no
  // own dot leaves the heads and no kept counter is needed. Returns the
  // nodes removed, or null when the record must wait: not settled yet, or
  // its encrypted nodes need keys that are locked
  async #retainLocked(id) {
    const meta = await this.#records.meta(id);
    const entity = meta && this.#entities.get(meta.entity);
    if (meta?.strategy !== 'versioned' || !entity) return 0;
    if (entity.retention === 'full') return 0;
    const isSettled = await this.#isSettled(meta, entity);
    if (!isSettled) return null;
    let history;
    try {
      history = await this.#records.history(id, { beyond: true });
    } catch (error) {
      if (error?.code === 'ELOCKED') return null;
      throw error;
    }
    const plan = this.#retentionOf(entity, meta, history);
    return this.#compactNodes(id, history, plan);
  }

  #retentionOf(entity, { id, heads }, history) {
    return retentionPlan(history, heads, {
      policy: entity.retention,
      bounds: entity.bounds ?? undefined,
      keep: this.#editBases(id, history),
      now: Date.now(),
    });
  }

  // Whether the history keeps any of the revisions an import has staged below
  // heads that stay. When the retention would cut each of them again, the same
  // offer could come again and again, every time with a commit that changes
  // nothing. A record that is not settled yet only waits for that retention
  async #keepsStaged(id, staged) {
    const meta = await this.#records.meta(id);
    const entity = this.entity(meta.entity);
    if (entity.retention === 'full') return true;
    const history = await this.#records.history(id, { beyond: true, staged });
    const { remove } = this.#retentionOf(entity, meta, history);
    const removed = new Set(remove);
    return staged.hashes.some((hash) => !removed.has(hash));
  }

  // Bases of unexpired edit sessions, local and remote, that are stored: a
  // compaction keeps them and what descends from them. One may be below a cut,
  // when an import has put other heads in the place of its own
  #editBases(id, history) {
    const bases = this.#edits.bases(id);
    if (bases.length === 0) return bases;
    const stored = new Set(history.order.map(({ hash }) => hash));
    return bases.filter((hash) => stored.has(hash));
  }

  // The part of a compaction plan that changes something. A revision import
  // staging bodies meanwhile sees the removals and restarts
  async #compactNodes(id, history, plan) {
    const { remove, boundaries } = plan;
    const removing = new Set(remove);
    const referenced = new Set();
    for (const { hash, parents, unlinked, beyond } of history.order) {
      if (removing.has(hash)) continue;
      // Kept below a cut, which alone leads there
      if (beyond) referenced.add(hash);
      for (const parent of parents) referenced.add(parent);
      if (unlinked !== null) referenced.add(unlinked);
    }
    // Once the removals are done, only cuts that a kept node references
    // stay, or that name a kept one below: the rest name nodes that are gone
    // and that nothing needs
    const pruned = boundaries.filter((hash) => referenced.has(hash));
    const isUnion = !sameMembers(boundaries, history.cuts);
    // A missing node hides the kept nodes below it, and their cuts with them
    const isComplete = history.missing.size === 0;
    const isPruned = isComplete && !sameMembers(pruned, history.cuts);
    if (remove.length === 0 && !isPruned) return 0;
    await this.#records.compactNodes(id, {
      boundaries: remove.length > 0 && isUnion ? boundaries : null,
      remove,
      pruned: isPruned ? pruned : null,
    });
    return remove.length;
  }

  #indexesOf(entity) {
    return this.#privateIndexes.get(entity) ?? this.#indexes;
  }

  // The shared index follows every commit to keep its generation current.
  // A private index takes values only of the current key session
  async #applyIndexes(meta, after, session) {
    const { id, entity, scope, seq: generation } = meta;
    const change = { id, entity, scope, generation, after };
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
    const names = await indexes.conflicts(entity.name, data, id, scope);
    if (names.length > 0) {
      const list = names.join(', ');
      throw codedError('EUNIQUE', `Unique key conflict: ${list}`);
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
      for (const listener of subscribers.keys()) this.#call(listener, event);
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
        throwLater(error);
      }
    };
    try {
      const pending = listener(event);
      if (pending?.then) Promise.resolve(pending).catch(failed);
    } catch (error) {
      failed(error);
    }
  }

  // A failing listener of a record view is reported as one of the storage
  [CALL_LISTENER](listener, event) {
    this.#call(listener, event);
  }

  #emit(name, event) {
    const listeners = this.#listeners.get(name);
    if (!listeners) return;
    for (const listener of listeners) this.#call(listener, event, name);
  }

  on(name, listener) {
    nestedSet(this.#listeners, name).add(listener);
    return this;
  }

  off(name, listener) {
    this.#listeners.get(name)?.delete(listener);
    return this;
  }

  // A listener is called once per event however often it is subscribed, and
  // until each of its subscriptions ended. A group is replaced only after
  // its last one ended, so an active subscription is in the current group
  subscribe(id, listener) {
    const subscribers = this.#subscriptions.get(id) ?? new Map();
    this.#subscriptions.set(id, subscribers);
    subscribers.set(listener, (subscribers.get(listener) ?? 0) + 1);
    let isActive = true;
    return () => {
      if (!isActive) return;
      isActive = false;
      const count = subscribers.get(listener) - 1;
      if (count > 0) {
        subscribers.set(listener, count);
        return;
      }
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
        checkVersioned(before?.meta);
        const { meta } = before;
        const entity = this.entity(meta.entity);
        const command = commandOf('merge', id, null, options);
        options.signal?.throwIfAborted();
        if (!matchesTarget(meta, entity, command)) {
          return { hash: null, reason: 'stale' };
        }
        await this.#checkParents(meta, [left, right]);
        const identity = this.#records.identityOf(meta);
        const load = this.#records.loader(id, meta);
        const result = hasVersions(entity)
          ? await this.#mergeVersions(identity, meta.heads, left, right, load)
          : await mergeRevisions(identity, left, right, load);
        if (!result.hash) return result;
        if (result.hash === left || result.hash === right) {
          return { hash: result.hash };
        }
        if (result.node.schema !== entity.version) {
          throw schemaError('Merge needs current schema versions');
        }
        const heads = await this.#headsWith(meta, result, load);
        if (heads === null) {
          pastRevision(command, before);
          return { hash: result.hash };
        }
        if (!heads.includes(result.hash)) {
          return { hash: null, reason: 'stale' };
        }
        await this.#checkFollowed(id, heads, result);
        const merged = await reconstruct(result.hash, (hash) =>
          hash === result.hash ? result.node : load(hash),
        );
        if (!merged) throw codedError('ECONFLICT', 'Unresolved merged head');
        const { plan, data } = versionPlan(command, entity, before, {
          heads,
          nodes: [[result.hash, result.node]],
          state: merged,
        });
        const entry = { kind: 'revision', revision: result.hash };
        const value = merged.value ?? null;
        return this.#stageValidation(id, entity, value, null, async () => {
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
    let counter = await this.#issued(id);
    for (const hash of heads) {
      const node = await this.#records.readNode(id, hash, meta);
      if (!node) throw codedError('ECORRUPT', 'Missing version head');
      counter = Math.max(counter, clockCounter(node.clock.seen, this.replica));
    }
    return counter;
  }

  // An authored merge version takes a dot after every counter this replica
  // issued for the record
  async #mergeVersions(identity, heads, left, right, load) {
    const nodes = await Promise.all(heads.map(load));
    const clocks = nodes.map((node) => node.clock.seen);
    const issued = await this.#issued(identity.id);
    const dot = nextDot(clocks, this.replica, issued);
    return mergeVersions(identity, left, right, load, dot);
  }

  // A header scan in slot order over versioned records whose policy keeps
  // less than everything; each record is compacted under its own write
  retain(options = {}) {
    const { signal, cursor = null, limit = RETAIN_LIMIT } = options;
    const isCursor = cursor === null || isDigest(cursor);
    if (!isCursor) return Promise.reject(new TypeError('Invalid cursor'));
    if (!isIntegerInRange(limit, 1, MAX_RETAIN)) {
      return Promise.reject(new RangeError('Invalid retain limit'));
    }
    const stop = anySignal(signal, this.#lifetime.signal);
    const sweep = async () => {
      await this.#purgeEdits();
      const isCompacted = (meta) => {
        if (!hasNodes(meta)) return false;
        const entity = this.#entities.get(meta.entity);
        return entity !== undefined && entity.retention !== 'full';
      };
      const after = cursor ?? '';
      const page = await this.#observe(() =>
        this.#recordPage(after, stop, limit, isCompacted),
      );
      const counts = { compacted: 0, removed: 0, deferred: 0 };
      const result = { cursor: page.cursor, ...counts };
      for (const id of page.ids) {
        stop.throwIfAborted();
        const removed = await this.#write(() => this.#retainOne(id));
        if (removed === null) result.deferred++;
        if (removed > 0) result.compacted++;
        result.removed += removed ?? 0;
      }
      return result;
    };
    return this.#admit(sweep());
  }

  // The competing heads of a versioned record with their origins, their
  // strict base and what merges without conflict; null when there is no
  // conflict. Waits for unlock to read protected values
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
    const readMeta = (id) => this.#records.meta(id);
    return this.#observe(() => this.#annotations.list(readMeta, query));
  }

  // Resolves a conflict that `key` names and writes the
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
    if (isResolving) checkVersioned(meta);
    if (meta.strategy !== 'versioned') return null;
    if (meta.heads.length < 2) return null;
    const entity = this.entity(meta.entity);
    const load = this.#records.loader(meta.id, meta);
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
    if (meta) checkVersioned(meta);
    const isConflict = meta?.heads.length > 1;
    const key = isConflict ? await conflictKey(meta, meta.heads) : null;
    if (key !== options.key) throw conflictChanged();
    if (!decision) return null;
    if (decision.kept) {
      await this.#annotations.keep(id, meta.heads);
      return null;
    }
    const entity = this.entity(meta.entity);
    const identity = this.#records.identityOf(meta);
    const load = this.#records.loader(id, meta);
    const version = { load, schema: entity.version };
    const node = await this.#reconciledNode(
      identity,
      entity,
      decision,
      version,
    );
    const { state } = decision;
    // Staging takes null for a deletion, which only an absent state is
    if (state.present) validateData(entity, state.value);
    const { sign, signal } = options;
    const command = commandOf('resolve', id, null, { sign, signal });
    const { plan, data } = versionPlan(command, entity, before, {
      heads: [node.hash],
      nodes: [[node.hash, node.node]],
      state,
    });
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
        checkVersioned(before?.meta);
        if (!Array.isArray(retain)) {
          throw new TypeError('Invalid retained revisions');
        }
        const history = await this.#records.history(id, { beyond: true });
        const bases = this.#editBases(id, history);
        const plan = compactPlan(history, before.meta.heads, retain, bases);
        const removed = await this.#compactNodes(id, history, plan);
        return { removed };
      });
    return this.#entry(options.signal, write);
  }

  // An edit session of this replica: durable at once, and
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
    const { authored } = this.#edits.own(session.session, id);
    const isShown = authored === null && sameJson(base, shown);
    if (!rebase || isShown) return session;
    const check = () => this.#hasNodes(id, shown);
    const isStored = await this.#observe(check);
    if (!isStored) throw editBaseUnavailable();
    await this.#edits.advance(session.session, id, shown, null);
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
    const meta = await this.#records.meta(id);
    const name = meta?.entity ?? options.entity ?? DEFAULT_ENTITY;
    if (options.entity !== undefined && options.entity !== name) {
      throw anotherEntity(id);
    }
    const entity = this.entity(name);
    const scope = meta?.scope ?? options.scope ?? entity.scope;
    if (options.scope !== undefined && options.scope !== scope) {
      throw scopeConflict();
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
  #purgeEdits() {
    return this.#attempt(() => this.#edits.purge());
  }

  describeHistory(id, options = {}) {
    const read = () =>
      this.#observe(async () => describeGraph(await this.#records.history(id)));
    return this.#entry(options.signal, read);
  }

  async query(query = {}, options = {}) {
    const permit = options.permit ?? null;
    const normalized = normalizeQuery(query);
    const queried = this.#entities.get(normalized.entity);
    if (queried?.strategy === 'log') throw notRecords(queried.name);
    const indexes = this.#indexesOf(normalized.entity);
    const settings = { permit, observe: (read) => this.#observe(read) };
    const read = async (session) => {
      const result = await runQuery(
        this.#source,
        indexes,
        normalized,
        settings,
      );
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
      if (generation !== this.#publication.sequence) {
        await cursor?.return();
        cursor = this.#records.scan(after, true);
        generation = this.#publication.sequence;
      }
      const items = [];
      let done = false;
      while (items.length < QUERY_SCAN_BATCH) {
        const next = await cursor.next();
        done = next.done;
        if (done) break;
        items.push(next.value);
        after = next.value.slot;
      }
      // The records of a batch are read together; every read settles
      // before the lock is left, so none caches text after a commit
      const reads = items.map((item) => this.#queryItem(item, filter));
      const results = await Promise.allSettled(reads);
      const rows = [];
      for (let i = 0; i < items.length; i++) {
        const { status, value, reason } = results[i];
        if (status === 'rejected') throw reason;
        if (value) rows.push({ ...value, slot: items[i].slot });
      }
      return { done, rows };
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

  // Marks the binaries that records and entry lists name, in batches under
  // short shared locks, so a write waits for one batch, not for the whole
  // scan. Entries added meanwhile are marked as they are written. Under the
  // sweep's lock it marks again only the records the journal lists since
  // the scan started: an early mark can keep a body too long, never remove
  // a live one. A journal reset meanwhile marks every record under the
  // sweep's lock
  async collectBinary(namespace, options = {}) {
    const { signal } = options;
    const journal = this.#publication.journal;
    const marked = new Set();
    const markValue = (value) => markBinaryReferences(value, namespace, marked);
    let start = null;
    const markRecord = async (envelope) => {
      signal?.throwIfAborted();
      const { meta } = envelope;
      if (meta.strategy === 'versioned') {
        await this.#markVersionedBinaries(meta, namespace, marked, signal);
      } else if (!meta.deleted) {
        markValue(await this.#materialize(envelope));
      }
    };
    const markAll = async () => {
      for await (const { meta, text } of this.#records.scan('', true)) {
        const envelope = await this.#records.read(meta.id, text);
        if (!envelope) {
          throw codedError('ECORRUPT', 'Binary mark record is missing');
        }
        await markRecord(envelope);
      }
      return marked;
    };
    // The first read settles a failed write: collecting frees the space
    const premark = async () => {
      const position = await this.#observe(() => journal.cursor());
      let after = '';
      let generation = -1;
      let scan = null;
      const markBatch = async () => {
        // Text read ahead of a commit must not reach the record cache
        if (generation !== this.#publication.sequence) {
          await scan?.return();
          scan = this.#records.scan(after, true);
          generation = this.#publication.sequence;
        }
        for (let n = 0; n < MARK_BATCH; n++) {
          const { done, value } = await scan.next();
          if (done) return true;
          after = value.slot;
          const envelope = await this.#records.read(value.meta.id, value.text);
          if (envelope) await markRecord(envelope);
        }
        return false;
      };
      try {
        let isDone = false;
        while (!isDone) isDone = await this.#observe(markBatch);
      } finally {
        await scan?.return();
      }
      const folders = await this.#observe(() => listFolders(this.#files));
      for (const folder of folders) {
        await this.#markList(folder, markValue, signal);
      }
      start = position;
    };
    const markSince = async () => {
      const all = () => true;
      const seen = new Set();
      let cursor = start;
      for (;;) {
        const page = await journal.changes(cursor, all, MARK_BATCH);
        if (page.reset) return markAll();
        for (const { id } of page.entries) {
          if (seen.has(id)) continue;
          seen.add(id);
          const envelope = await this.#records.read(id);
          if (envelope) await markRecord(envelope);
        }
        if (!page.more) return marked;
        cursor = page.cursor;
      }
    };
    const mark = () => {
      if (this.#closing) throw this.#closedError();
      if (this.#publication.failure) throw this.#publication.failure;
      return start === null ? markAll() : markSince();
    };
    this.#marking.add(markValue);
    try {
      return await this.#binary.gc(namespace, mark, options, premark);
    } finally {
      this.#marking.delete(markValue);
    }
  }

  // The contents of one list, own or copied. The head is read together with
  // the names of the blocks, so an entry that moves from the head into a new
  // block later is marked already
  async #markList(folder, markValue, signal) {
    const files = this.#files;
    const keys = keyAccess(this.#keys);
    const markEntries = async ({ entity, scope }, entries) => {
      const isAudit = entity === AUDIT_ENTITY.name;
      const { encrypt } = isAudit ? AUDIT_ENTITY : this.entity(entity);
      const list = { entity, scope, encrypt };
      const contents = await storedContents(keys, list, entries);
      contents.forEach(markValue);
    };
    const names = await this.#observe(async () => {
      const head = await readJsonState(files, folder, ENTRY_HEAD);
      if (UNMARKED_LISTS.includes(head?.entity)) return [];
      // A copy, an empty list and one without a head keep all in blocks
      const hasTail = head !== undefined && !head.copy && head.seq !== 0;
      if (hasTail) await markEntries(head, head.tail);
      return (await files.list(folder)).filter(isBlockName);
    });
    const markBlocks = async (batch) => {
      for (const name of batch) {
        signal?.throwIfAborted();
        const block = await readJsonState(files, folder, name);
        if (block !== undefined) await markEntries(block, block.entries);
      }
    };
    for (const batch of chunksOf(names, MARK_BATCH)) {
      await this.#observe(() => markBlocks(batch));
    }
  }

  // Walks the history once from the heads, then rebuilds states parents
  // first, so only the walk queue and a few recent states stay in memory
  async #markVersionedBinaries(meta, namespace, marked, signal) {
    const { id, heads } = meta;
    const read = this.#records.loader(id, meta);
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
    if (!isIntegerInRange(from, 1) || to !== entity.version || from >= to) {
      throw schemaError('Upgrade must target the current schema version');
    }
    let count = 0;
    const conflicts = [];
    for await (const { meta } of this.#records.scan()) {
      if (meta.entity !== entityName || meta.schema !== from) continue;
      if (isConflicted(meta)) {
        conflicts.push(meta.id);
        continue;
      }
      let next = null;
      if (!meta.deleted) {
        const snapshot = await this.readRecord(meta.id);
        if (!snapshot || snapshot.revision !== meta.revision) continue;
        next = transform(snapshot.data);
        if (!isPlainObject(next)) {
          throw schemaError('Transform must return an object');
        }
      }
      const options = { entity: entityName, revision: meta.revision };
      const op = meta.deleted ? 'delete' : 'set';
      const command = commandOf(op, meta.id, next, options);
      if (await this.#run({ ...command, upgrade: true })) count++;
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

  // Every stored revision node: a node that no longer matches its hash
  // makes the result invalid
  async validate(options = {}) {
    const { signal } = options;
    const verify = () => this.#verifyNodes(signal);
    const reason = await this.#entry(signal, verify);
    if (!reason) {
      const stop = anySignal(signal, this.#lifetime.signal);
      await removeTemporary(this.#files, stop);
    }
    return reason ? { valid: false, reason } : { valid: true };
  }

  // Pages of records in slot order. Each record's heads are checked in a
  // short shared lock and its other nodes outside every lock, so writers
  // go on during the scan. Encrypted nodes need their key: a locked store
  // waits for unlock
  async #verifyNodes(signal) {
    const stop = anySignal(signal, this.#lifetime.signal);
    // The records that have nodes, and those that have or need a signature
    const isVerified = (meta) => {
      if (hasNodes(meta) || isSignedRecord(meta)) return true;
      const entity = this.#entities.get(meta.entity);
      return entity !== undefined && isSignedWrite(entity, meta, false);
    };
    let cursor = '';
    while (cursor !== null) {
      const after = cursor;
      let page;
      try {
        const read = () =>
          this.#recordPage(after, stop, RETAIN_LIMIT, isVerified);
        page = await this.#observe(read);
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

  // Ids of the records that `accepts` takes among the next `limit` slots
  // after `after`; the cursor is null after the last slot
  async #recordPage(after, signal, limit, accepts) {
    const ids = [];
    let cursor = null;
    let scanned = 0;
    for await (const { slot, meta } of this.#records.scan(after)) {
      signal.throwIfAborted();
      if (scanned === limit) return { ids, cursor };
      scanned++;
      cursor = slot;
      if (accepts(meta)) ids.push(meta.id);
    }
    return { ids, cursor: null };
  }

  // Node files are immutable and written whole, so their hashes are
  // checked without a lock, holding one node at a time. A node that fails
  // there is read again in a shared lock with the current metadata: one
  // removed or whose record was replaced meanwhile is not damage
  async #verifyRecordNodes(id, signal) {
    let meta = null;
    const inspect = async () => {
      try {
        return (await this.#records.inspect(id))?.meta;
      } catch (error) {
        const { code, message } = error ?? {};
        if (code !== 'EACCESS' && code !== 'ESCHEMA') throw error;
        // The schema may lack the collection of the record
        const text =
          code === 'ESCHEMA' ? `: ${message}` : ' has no accepted signature';
        throw codedError('ECORRUPT', `Record ${id}${text}`);
      }
    };
    const heads = async () => {
      const found = await inspect();
      if (!found || !hasNodes(found)) return;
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
        const current = await inspect();
        if (current && hasNodes(current)) await read(current);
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

  async #commitResult(request) {
    const { id, entity, data, observed, blinding, signal, access } = request;
    let evidence = null;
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
    const hasCallback = access?.hasValidator || access?.hasReadFilter;
    const position = async () => {
      if (hasCallback) return `${this.#publication.sequence}`;
      const seqs = [];
      for (const [key] of observed) {
        seqs.push((await this.#records.meta(key))?.seq ?? 0);
      }
      seqs.push(await this.#records.position(id));
      return seqs.join(':');
    };
    const isEncrypted = (meta) =>
      meta?.entity !== undefined && Boolean(this.entity(meta.entity).encrypt);
    let fence;
    let session = null;
    let isWatched = false;
    const active = anySignal(signal, access?.signal);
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
          this.#records.watch(id);
          isWatched = true;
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
          const { encrypt } = this.entity(entity);
          const keys = keyAccess(this.#keys);
          const call = request.evidence;
          const sealed = await sealBlinding(keys, encrypt, call, blinding);
          evidence = { ...call, blinding: sealed };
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
          const { contract, invocation } = evidence;
          const list = this.#invocationList(contract);
          const found = await this.#entries.find(list, invocation);
          return { revision, entry: entryReference(found), evidence };
        },
        recheck,
      );
    } finally {
      if (isWatched) this.#records.unwatch(id);
    }
  }

  // The blinding value of a call's output, null when its entry keeps none
  // or the key it was sealed with is gone
  async #blindingOf(content) {
    const meta = await this.#records.meta(content.target);
    const encrypt = meta ? this.entity(meta.entity).encrypt : '';
    try {
      return await openBlinding(keyAccess(this.#keys), encrypt, content);
    } catch (error) {
      if (error?.code === 'EKEY') return null;
      throw error;
    }
  }

  // An application event: an entry of the system list `audit` in `scope`.
  // A retry with the same `operation` returns the stored entry
  async audit(data, options = {}) {
    const { scope = DEFAULT_SCOPE, operation = createUuid() } = options;
    checkAuditScope(scope);
    const list = auditList(scope, this.#listNode());
    const append = () => this.#appendSystem(list, operation, data);
    return this.#entry(options.signal, () => this.#write(append));
  }

  // The events of `audit()` in a scope, read only
  auditLog(scope = DEFAULT_SCOPE) {
    this.#assertOpen();
    return new EntryLog(this.#logRun, AUDIT_ENTITY, scope, this.#listNode());
  }

  // The calls of a contract, by its hash, as the storage wrote them
  invocations(contract) {
    this.#assertOpen();
    if (!isDigest(contract)) throw new TypeError('Invalid contract hash');
    const node = this.#listNode();
    return new EntryLog(this.#logRun, INVOCATION_ENTITY, contract, node);
  }

  #invocationList(contract) {
    return invocationList(contract, this.#listNode());
  }

  // The target commits first. Recovery adds the entry if a crash cut it off.
  #invoked(evidence, meta) {
    const list = this.#invocationList(evidence.contract);
    const content = { ...evidence, revision: meta.revision };
    return this.#appendSystem(list, evidence.invocation, content);
  }

  // A call that failed is an entry with its status and no result
  #commitFailure(evidence) {
    const isFailure =
      hasExactKeys(evidence, FAILURE_FIELDS) &&
      FAILURE_STATUSES.includes(evidence.status) &&
      isDigest(evidence.contract) &&
      isUuid(evidence.invocation);
    if (!isFailure) throw new TypeError('Invalid contract failure');
    const list = this.#invocationList(evidence.contract);
    const append = () =>
      this.#appendSystem(list, evidence.invocation, evidence);
    return this.#write(append);
  }

  async #appendSystem(list, operation, content) {
    const items = appendItems({ operation, content });
    const { entries } = await this.#entries.appendOne(list, items);
    return entries[0];
  }

  // Internal access for the synchronization module
  get [SYNC_STORAGE]() {
    if (this.#internals) return this.#internals;
    this.#internals = Object.freeze({
      files: this.#files,
      signal: this.#lifetime.signal,
      assertOpen: () => this.#assertOpen(),
      records: this.#records,
      journal: this.#publication.journal,
      write: (operation) => this.#write(operation),
      observe: (operation) => this.#observe(operation),
      replica: () => this.#publication.replica,
      sequence: () => this.#publication.sequence,
      history: () => this.#records.compactions,
      eviction: () => this.#publication.eviction,
      entities: this.#entities,
      stateBytes: this.#stateBytes,
      commit: (plan, entry, previous, data) =>
        this.#commit(plan, entry, previous, data),
      retainLater: (id) => this.#retainLater(id),
      keepsStaged: (id, staged) => this.#keepsStaged(id, staged),
      materialize: (envelope) => this.#materialize(envelope),
      emit: (name, event) => this.#emit(name, event),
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
      reconcile: (entity, record, load) => {
        const policy = this.#policies.get(entity.name);
        const onError = (error) =>
          this.#emit('error', mergeRefusal(record, error));
        const options = { resolvers: this.#resolvers, onError };
        return reconcile(policy, record, conflictGraph(entity, load), options);
      },
      reconciledNode: (identity, entity, decision, options) =>
        this.#reconciledNode(identity, entity, decision, options),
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
    areas.indexes = mergeIndexUsage(areas.indexes, found);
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
    await this.#periods?.stop();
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
