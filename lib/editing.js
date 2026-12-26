'use strict';

const { isPlainObject, hasExactKeys, untilAborted } = require('metautil');
const { remember, isIntegerInRange } = require('metautil');

const { codedError, createUuid, isUuid, isRecordId } = require('./format.js');
const { isSortedDigests, isJson, isReplicaLabel } = require('./format.js');
const { jsonStem, sameJson, isDigest, isNatural } = require('./format.js');
const { nestedSet, throwLater, isEntityName } = require('./format.js');
const { compareText } = require('./format.js');
const { createHash } = require('./sha256-node.js');
const { readJsonOrNull, writeJsonState } = require('./fsi-common.js');
const { accessDenied } = require('./permissions.js');

const EDITS_FOLDER = 'edits';
const EDITS_LOCK = 'edits';
const EDIT_FORMAT = 1;
const EDIT_SESSION_DOMAIN = 'gs:edit:session:1';
const EDIT_DURATION = 600000;
const EDIT_MAX_DURATION = 3600000;
const EDIT_LOCAL_LIMIT = 1024;
const EDIT_REPLICA_LIMIT = 64;
const EDIT_REMOTE_LIMIT = 4096;
// Registrations of one replica in one record, also in a reply: one replica
// never crowds the others out of it
const EDIT_RECORD_LIMIT = 4;
const EDIT_BASE_LIMIT = 16;
const EDIT_LIST_IDS = 64;
const EDIT_LIST_ENTRIES = 64;
const EDIT_KNOWN_LIMIT = 1024;
const EDIT_SCOPE_LENGTH = 1024;
const EDIT_ORIGINS = ['local', 'remote'];
// `local`: a `local` collection, never sent; `pending`: the uplink has not
// acknowledged the current base and expiry; `released`: released here, the
// uplink release is still to be sent
const EDIT_REMOTE_STATES = ['local', 'pending', 'acknowledged', 'released'];
const EDIT_ENTRY_KEYS = [
  'format',
  'session',
  'origin',
  'id',
  'entity',
  'scope',
  'replica',
  'base',
  'authored',
  'started',
  'expires',
  'duration',
  'reserve',
  'remote',
];
const EDIT_REGISTRATION_KEYS = [
  'session',
  'replica',
  'started',
  'expires',
  'reserve',
];
const EDIT_REQUEST_KEYS = {
  register: [
    'op',
    'session',
    'id',
    'entity',
    'scope',
    'base',
    'duration',
    'reserve',
  ],
  renew: ['op', 'session', 'duration'],
  release: ['op', 'session'],
  list: ['op', 'ids'],
};

// Errors of a session or a base that is gone: a view opens its session
// again after one
const goneErrors = new WeakSet();

const goneError = (error) => {
  goneErrors.add(error);
  return error;
};

const isGoneError = (error) => goneErrors.has(error);

const unknownEditSession = () =>
  goneError(new TypeError('Unknown edit session'));

const editLimitError = () =>
  codedError('ELIMIT', 'Edit registration limit reached');

const editNotFound = () => codedError('ENOTFOUND', 'Edit session not found');

const invalidEditing = () => codedError('EPROTOCOL', 'Invalid editing request');

const editBaseUnavailable = () =>
  goneError(codedError('ECONFLICT', 'Edit base is no longer available'));

// A change of a session is told to the uplink again
const unsentRemote = (isLocal) => (isLocal ? 'local' : 'pending');

const isEditDuration = (value) => isIntegerInRange(value, 1, EDIT_MAX_DURATION);

const isEditScope = (value) =>
  typeof value === 'string' &&
  value.length <= EDIT_SCOPE_LENGTH &&
  isJson(value);

// Revision hashes or version ids for versions, null for a mutable record
const isEditBase = (base) =>
  base === null || isSortedDigests(base, EDIT_BASE_LIMIT);

// The session's own version below a merge of the policy in its base, null
// when the base holds nothing that its user has not seen
const isAuthored = (value) => value === null || isDigest(value);

const checkEditDuration = (duration) => {
  if (isEditDuration(duration)) return duration;
  throw new RangeError('Invalid edit duration');
};

const isEditEntry = (entry) => {
  if (!hasExactKeys(entry, EDIT_ENTRY_KEYS)) return false;
  const isShaped =
    entry.format === EDIT_FORMAT &&
    isUuid(entry.session) &&
    EDIT_ORIGINS.includes(entry.origin) &&
    isRecordId(entry.id) &&
    isEntityName(entry.entity) &&
    isEditScope(entry.scope) &&
    isReplicaLabel(entry.replica);
  if (!isShaped || !isEditBase(entry.base)) return false;
  if (!isAuthored(entry.authored)) return false;
  const isTimed =
    isNatural(entry.started) &&
    isNatural(entry.expires) &&
    isEditDuration(entry.duration);
  const isRemote = entry.origin === 'remote';
  const remoteState = isRemote
    ? entry.remote === 'acknowledged'
    : EDIT_REMOTE_STATES.includes(entry.remote);
  return isTimed && typeof entry.reserve === 'boolean' && remoteState;
};

// The id of a session is known to its owner only, since a request names its
// session by it. Everybody else gets this digest, which the owner can match
const sessionDigest = (session) => {
  const text = `${EDIT_SESSION_DOMAIN}:${session}`;
  return createHash('sha256').update(text).digest('hex');
};

const isWireRegistration = (item) =>
  hasExactKeys(item, EDIT_REGISTRATION_KEYS) &&
  isDigest(item.session) &&
  isReplicaLabel(item.replica) &&
  isNatural(item.started) &&
  isNatural(item.expires) &&
  typeof item.reserve === 'boolean';

const copyRegistration = (item) => ({
  session: item.session,
  replica: item.replica,
  started: item.started,
  expires: item.expires,
  reserve: item.reserve,
});

const wireRegistration = (entry) => ({
  ...copyRegistration(entry),
  session: sessionDigest(entry.session),
});

const parseRegistrations = (list) => {
  const isList = Array.isArray(list) && list.length <= EDIT_LIST_ENTRIES;
  if (!isList || !list.every(isWireRegistration)) throw invalidEditing();
  return list.map(copyRegistration);
};

const parseRegisterReply = (reply) => {
  const isReply =
    hasExactKeys(reply, ['expires', 'others']) && isNatural(reply.expires);
  if (!isReply) throw invalidEditing();
  return parseRegistrations(reply.others);
};

const parseListReply = (reply, ids) => {
  if (!isPlainObject(reply)) throw invalidEditing();
  const result = new Map();
  const keys = Object.keys(reply);
  for (let i = 0; i < keys.length; i++) {
    const id = keys[i];
    if (!ids.includes(id)) throw invalidEditing();
    result.set(id, parseRegistrations(reply[id]));
  }
  return result;
};

// Of the entries stored here only this replica's own show their id
const viewEntry = (entry) => {
  const isOwn = entry.origin === 'local';
  const shown = isOwn ? copyRegistration(entry) : wireRegistration(entry);
  return { ...shown, origin: entry.origin };
};

// Reservations first, then the oldest: a capped reply keeps the warnings
const byReservation = (a, b) =>
  Number(b.reserve) - Number(a.reserve) ||
  a.started - b.started ||
  compareText(a.session, b.session);

const freezeEntry = (entry) => {
  const base = entry.base === null ? null : Object.freeze(entry.base.slice());
  return Object.freeze({ ...entry, base });
};

const editResource = (entry) => ({
  id: entry.id,
  entity: entry.entity,
  scope: entry.scope,
});

const isLiveEntry = (entry, now) =>
  entry.expires > now && entry.remote !== 'released';

// Expiry ends every registration, local or remote, whichever process
// opened it: a closed tab or a crash leaves nothing behind for good
const isPurgeable = (entry, now) => entry.expires <= now;

// A client changes only what it registered, also after the expiry: until a
// purge the entry of another owner keeps its place
const isOwnedBy = (entry, replica) =>
  entry.origin === 'remote' && entry.replica === replica;

const checkRequest = (request) => {
  const op = request?.op;
  const isKnown =
    typeof op === 'string' && Object.hasOwn(EDIT_REQUEST_KEYS, op);
  if (!isKnown || !hasExactKeys(request, EDIT_REQUEST_KEYS[op])) {
    throw invalidEditing();
  }
  const hasSession = op === 'list' || isUuid(request.session);
  const needsDuration = op === 'register' || op === 'renew';
  const { duration } = request;
  const isDuration = isIntegerInRange(duration, 1);
  if (!hasSession || (needsDuration && !isDuration)) throw invalidEditing();
};

const checkRegisterRequest = (request) => {
  const isTarget =
    isRecordId(request.id) &&
    isEntityName(request.entity) &&
    isEditScope(request.scope) &&
    isEditBase(request.base);
  if (!isTarget || typeof request.reserve !== 'boolean') {
    throw invalidEditing();
  }
};

const checkListRequest = ({ ids }) => {
  const isList =
    Array.isArray(ids) &&
    ids.length > 0 &&
    ids.length <= EDIT_LIST_IDS &&
    ids.every(isRecordId);
  if (!isList) throw invalidEditing();
};

// Fail closed: a check allows only with exactly `true`
const isAllowed = async (check, resource) => {
  const allowed = await check(resource);
  return allowed === true;
};

const fairEntries = (entries) => {
  const counts = new Map();
  const result = [];
  for (let i = 0; i < entries.length; i++) {
    const { replica } = entries[i];
    const count = counts.get(replica) ?? 0;
    if (count === EDIT_RECORD_LIMIT) continue;
    counts.set(replica, count + 1);
    result.push(entries[i]);
    if (result.length === EDIT_LIST_ENTRIES) break;
  }
  return result;
};

const readableEntries = async (entries, peer) => {
  const visible = [];
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (await isAllowed(peer.canRead, editResource(entry))) {
      visible.push(entry);
    }
  }
  return fairEntries(visible.toSorted(byReservation));
};

const matchesBaseKind = (base, target) => {
  if (target.strategy === 'versioned') return base !== null;
  return target.strategy === 'mutable' && base === null;
};

const registerOperation = async (registry, request, peer) => {
  checkRegisterRequest(request);
  const resource = editResource(request);
  const canWrite = await isAllowed(peer.canWrite, resource);
  if (!canWrite) throw accessDenied();
  const target = await peer.describe(resource);
  if (!target || target.local !== false) throw accessDenied();
  if (!matchesBaseKind(request.base, target)) throw invalidEditing();
  const entry = await registry.registerRemote(peer.replica, request);
  const others = registry.registrations(request.id, request.session);
  const visible = await readableEntries(others, peer);
  return { expires: entry.expires, others: visible.map(wireRegistration) };
};

const renewOperation = async (registry, request, peer) => {
  const entry = registry.remoteEntry(peer.replica, request.session);
  const canWrite = await isAllowed(peer.canWrite, editResource(entry));
  if (!canWrite) throw accessDenied();
  const renewed = await registry.renewRemote(peer.replica, request);
  return { expires: renewed.expires };
};

const releaseOperation = (registry, request, peer) =>
  registry.releaseRemote(peer.replica, request.session);

const listOperation = async (registry, request, peer) => {
  checkListRequest(request);
  const reply = Object.create(null);
  const ids = Array.from(new Set(request.ids));
  for (let i = 0; i < ids.length; i++) {
    const id = ids[i];
    const entries = registry.registrations(id, '');
    const visible = await readableEntries(entries, peer);
    if (visible.length > 0) reply[id] = visible.map(wireRegistration);
  }
  return reply;
};

const EDITING_OPERATIONS = {
  register: registerOperation,
  renew: renewOperation,
  release: releaseOperation,
  list: listOperation,
};

// Serves one decoded `editing` route request. `peer` carries the attested
// replica of the grant and its checks: `canWrite` and `canRead` on
// `{ id, entity, scope }`, and `describe` resolving that target to
// `{ strategy, local }`, or null when it does not exist as named
const editingRoute = async (registry, request, peer) => {
  if (!isReplicaLabel(peer?.replica)) throw accessDenied();
  checkRequest(request);
  const operation = EDITING_OPERATIONS[request.op];
  return operation(registry, request, peer);
};

// The parents of a write made with an edit session: its stored base, or
// ECONFLICT when any of it is gone, so the caller keeps its draft. A signed
// write starts from the session's own version, so the signature never covers
// a change that only the policy has joined
const editParents = async (registry, session, id, isStored, isSigned) => {
  const { base, authored } = registry.own(session, id);
  if (base === null) return null;
  const parents = isSigned && authored !== null ? [authored] : base;
  for (let i = 0; i < parents.length; i++) {
    const stored = await isStored(parents[i]);
    if (stored !== true) throw editBaseUnavailable();
  }
  return parents;
};

class EditSession {
  #registry = null;
  #session = '';
  #last = null;

  constructor(registry, entry) {
    this.#registry = registry;
    this.#session = entry.session;
    this.#last = entry;
  }

  #entry() {
    const entry = this.#registry.sessionOf(this.#session);
    if (entry) this.#last = entry;
    return entry ?? this.#last;
  }

  get session() {
    return this.#session;
  }

  get id() {
    return this.#last.id;
  }

  get entity() {
    return this.#last.entity;
  }

  get scope() {
    return this.#last.scope;
  }

  get base() {
    const { base } = this.#entry();
    return base === null ? null : base.slice();
  }

  get started() {
    return this.#last.started;
  }

  get expires() {
    return this.#entry().expires;
  }

  get reserve() {
    return this.#last.reserve;
  }

  get remote() {
    const entry = this.#registry.sessionOf(this.#session);
    return entry ? entry.remote : 'released';
  }

  get others() {
    const all = this.#registry.editing(this.#last.id);
    return all.filter((item) => item.session !== this.#session);
  }

  renew(options = {}) {
    return this.#registry.renew(this.#session, options);
  }

  release() {
    return this.#registry.release(this.#session);
  }
}

// Advisory edit registrations: this replica's sessions (`origin: 'local'`),
// those that clients registered here (`origin: 'remote'`), both kept in
// `edits/`, and what the uplink reported (in memory). Nothing here refuses
// or delays a write: write paths reach only their own session through
// `own`, and retention only reads `bases`.
//
// Lock: `files.lock('edits')`, local to this context, held only around a
// memory update and at most one file operation: a purge takes it once per
// file it removes. It is never held across a remote call, and never taken
// before the records lock, so callers holding `records` may enter it
class EditRegistry {
  #files = null;
  #replica = '';
  #now = null;
  #changed = null;
  #entries = new Map();
  #records = new Map();
  #replicas = new Map();
  #remote = 0;
  #known = new Map();
  #attempted = new Set();
  #send = null;
  #onError = null;
  // The file removals a full table started, which a purge waits for
  #removals = Promise.resolve();
  // The uplink sends of each session: the one running and the one waiting
  // for it, which every later request joins
  #sending = new Map();

  constructor(files, options = {}) {
    if (!isReplicaLabel(options.replica)) {
      throw new TypeError('Invalid replica');
    }
    this.#files = files;
    this.#replica = options.replica;
    this.#now = options.now ?? Date.now;
    this.#changed = options.changed ?? null;
    this.#onError = options.onError ?? null;
  }

  get replica() {
    return this.#replica;
  }

  get size() {
    return this.#entries.size;
  }

  get #local() {
    return this.#entries.size - this.#remote;
  }

  // A damaged file never fails the storage: it is removed and returned as
  // an ECORRUPT error, as damaged progress files are. Its session is lost,
  // which costs only the base it kept and its notice to others
  async load() {
    const names = await this.#files.list(EDITS_FOLDER);
    const now = this.#now();
    const problems = [];
    for (let i = 0; i < names.length; i++) {
      const name = names[i];
      const session = jsonStem(name);
      if (session === '') continue;
      const entry = await readJsonOrNull(this.#files, EDITS_FOLDER, name);
      if (!isEditEntry(entry) || entry.session !== session) {
        const message = `Edit registration is malformed: ${name}`;
        problems.push(codedError('ECORRUPT', message));
        await this.#files.remove(EDITS_FOLDER, name);
        continue;
      }
      if (isPurgeable(entry, now)) {
        await this.#files.remove(EDITS_FOLDER, name);
        continue;
      }
      // A send before the restart may have reached the uplink
      if (entry.remote !== 'local') this.#attempted.add(session);
      this.#add(freezeEntry(entry));
    }
    return problems;
  }

  #locked(task) {
    return this.#files.lock(EDITS_LOCK, 'exclusive', task);
  }

  #add(entry) {
    this.#entries.set(entry.session, entry);
    nestedSet(this.#records, entry.id).add(entry.session);
    if (entry.origin === 'local') return;
    this.#remote++;
    const count = this.#replicas.get(entry.replica) ?? 0;
    this.#replicas.set(entry.replica, count + 1);
  }

  #drop(entry) {
    this.#entries.delete(entry.session);
    const sessions = this.#records.get(entry.id);
    sessions.delete(entry.session);
    if (sessions.size === 0) this.#records.delete(entry.id);
    if (entry.origin === 'local') return;
    this.#remote--;
    const count = this.#replicas.get(entry.replica) - 1;
    if (count === 0) this.#replicas.delete(entry.replica);
    else this.#replicas.set(entry.replica, count);
  }

  // Entries are frozen and replaced, never changed: memory follows the file
  async #store(entry) {
    await this.#write(entry);
    return this.#put(entry);
  }

  #write(entry) {
    const name = `${entry.session}.json`;
    return writeJsonState(this.#files, EDITS_FOLDER, name, entry);
  }

  #put(entry) {
    const previous = this.#entries.get(entry.session);
    if (previous) this.#drop(previous);
    const stored = freezeEntry(entry);
    this.#add(stored);
    return stored;
  }

  async #erase(entry) {
    await this.#files.remove(EDITS_FOLDER, `${entry.session}.json`);
    this.#drop(entry);
    this.#attempted.delete(entry.session);
  }

  // Memory only, under the lock: the files go later by `#removeFiles`
  #dropExpired() {
    const now = this.#now();
    const dropped = [];
    for (const entry of this.#entries.values()) {
      if (!isPurgeable(entry, now)) continue;
      this.#drop(entry);
      this.#attempted.delete(entry.session);
      dropped.push(entry.session);
    }
    for (const entry of this.#known) {
      const live = entry[1].filter((item) => item.expires > now);
      if (live.length === 0) this.#known.delete(entry[0]);
      else this.#known.set(entry[0], live);
    }
    return dropped;
  }

  // One file at a time, each in its own short hold of the lock: there the
  // session is checked to be gone still, so a removal never takes the file
  // of a session stored again. A failed removal is reported; the file
  // left behind expired, and the next load drops it
  async #removeFiles(sessions) {
    for (let i = 0; i < sessions.length; i++) {
      const session = sessions[i];
      try {
        await this.#locked(async () => {
          if (this.#entries.has(session)) return;
          await this.#files.remove(EDITS_FOLDER, `${session}.json`);
        });
      } catch (error) {
        this.#report(error);
      }
    }
  }

  #report(error) {
    if (!this.#onError) return;
    try {
      this.#onError(error);
    } catch (failure) {
      throwLater(failure);
    }
  }

  // A purge that a full table needs removes its files in the background
  #purgeLater() {
    const dropped = this.#dropExpired();
    if (dropped.length === 0) return;
    const removals = this.#removals.then(() => this.#removeFiles(dropped));
    this.#removals = removals;
  }

  #notify(entry) {
    if (!this.#changed) return;
    try {
      this.#changed(editResource(entry));
    } catch (error) {
      throwLater(error);
    }
  }

  sessionOf(session) {
    const entry = typeof session === 'string' && this.#entries.get(session);
    const isOwn = entry && entry.origin === 'local';
    return isOwn && entry.remote !== 'released' ? entry : null;
  }

  // This replica's own unreleased session of the record, also expired
  // until a purge drops it. The only registry call a write path makes
  own(session, id) {
    const entry = this.sessionOf(session);
    if (!entry || entry.id !== id) throw unknownEditSession();
    const { entity, scope, authored } = entry;
    const base = entry.base === null ? null : entry.base.slice();
    return { id, entity, scope, base, authored };
  }

  // Bases that retention keeps: unexpired local and remote registrations
  bases(id) {
    const sessions = this.#records.get(id);
    if (!sessions) return [];
    const now = this.#now();
    const found = new Set();
    for (const session of sessions) {
      const entry = this.#entries.get(session);
      if (!isLiveEntry(entry, now) || entry.base === null) continue;
      for (let i = 0; i < entry.base.length; i++) found.add(entry.base[i]);
      if (entry.authored !== null) found.add(entry.authored);
    }
    return Array.from(found).sort();
  }

  // Unexpired registrations stored here, except one session
  registrations(id, except) {
    const sessions = this.#records.get(id);
    if (!sessions) return [];
    const now = this.#now();
    const result = [];
    for (const session of sessions) {
      const entry = this.#entries.get(session);
      if (session !== except && isLiveEntry(entry, now)) result.push(entry);
    }
    return result;
  }

  // The record of this replica's unreleased session of `id`, or null: the
  // uplink session refreshes only the registrations of records edited here
  localTarget(id) {
    const sessions = this.#records.get(id);
    if (!sessions) return null;
    for (const session of sessions) {
      const entry = this.sessionOf(session);
      if (entry) return editResource(entry);
    }
    return null;
  }

  // Every known registration of the record: stored here and reported by
  // the uplink, unexpired
  editing(id) {
    const now = this.#now();
    const stored = this.registrations(id, '');
    const result = stored.map(viewEntry);
    const seen = new Set(stored.map((entry) => sessionDigest(entry.session)));
    const known = this.#known.get(id) ?? [];
    for (let i = 0; i < known.length; i++) {
      const item = known[i];
      const isShown = seen.has(item.session) || item.expires <= now;
      if (!isShown) result.push({ ...item, origin: 'uplink' });
    }
    return result.toSorted(byReservation);
  }

  remember(id, registrations) {
    const now = this.#now();
    const live = registrations.filter((item) => item.expires > now);
    if (live.length === 0) this.#known.delete(id);
    else remember(this.#known, id, live, EDIT_KNOWN_LIMIT);
  }

  attach(send) {
    if (typeof send !== 'function') throw new TypeError('Invalid edit send');
    this.#send = send;
    return () => {
      if (this.#send === send) this.#send = null;
    };
  }

  async open(target, options = {}) {
    const { id, entity, scope, base, local } = target;
    const duration = checkEditDuration(options.duration ?? EDIT_DURATION);
    const reserve = options.reserve ?? false;
    const isTarget =
      isRecordId(id) &&
      isEntityName(entity) &&
      isEditScope(scope) &&
      isEditBase(base) &&
      typeof local === 'boolean';
    if (!isTarget) throw new TypeError('Invalid edit target');
    if (typeof reserve !== 'boolean') throw new TypeError('Invalid reserve');
    options.signal?.throwIfAborted();
    const entry = await this.#locked(async () => {
      if (this.#local >= EDIT_LOCAL_LIMIT) this.#purgeLater();
      if (this.#local >= EDIT_LOCAL_LIMIT) throw editLimitError();
      const now = this.#now();
      return this.#store({
        format: EDIT_FORMAT,
        session: createUuid(),
        origin: 'local',
        id,
        entity,
        scope,
        replica: this.#replica,
        base: base === null ? null : base.slice(),
        authored: null,
        started: now,
        expires: now + duration,
        duration,
        reserve,
        remote: unsentRemote(local),
      });
    });
    this.#notify(entry);
    if (entry.remote === 'pending') this.#queue(entry.session, 'register');
    return new EditSession(this, entry);
  }

  // A session's sends go to the uplink strictly in order, each after the
  // previous one settled: a release never overtakes its registration and
  // leaves it behind there. At most one send runs and one waits: requests
  // made meanwhile join the waiting one, which reads the session when it
  // runs. Only `flush` waits: opening, renewing and releasing a session
  // never wait on the network
  #queue(session, kind, signal = null) {
    let sends = this.#sending.get(session);
    if (!sends) {
      sends = { running: null, waiting: null };
      this.#sending.set(session, sends);
    }
    const joined = sends.waiting;
    if (joined) {
      joined.kinds.add(kind);
      // A send that more than one signal asked for runs to its end
      if (joined.signal !== signal) joined.signal = null;
      return untilAborted(joined.done, signal);
    }
    const waiting = { kinds: new Set([kind]), signal, done: null };
    const previous = sends.running ?? Promise.resolve();
    waiting.done = previous.then(() => {
      sends.waiting = null;
      sends.running = waiting.done;
      return this.#sendNow(session, waiting.kinds, waiting.signal);
    });
    sends.waiting = waiting;
    const settle = () => {
      if (sends.running === waiting.done) sends.running = null;
      const isIdle = !sends.running && !sends.waiting;
      if (isIdle && this.#sending.get(session) === sends) {
        this.#sending.delete(session);
      }
    };
    waiting.done.then(settle, settle);
    return untilAborted(waiting.done, signal);
  }

  // Each send reads the session as it is when its turn comes: a released
  // one is released there, a pending one registered, or renewed when only
  // renewals asked for it
  async #sendNow(session, kinds, signal) {
    const entry = this.#entries.get(session);
    if (entry?.remote === 'released') {
      await this.#sendRelease(entry, signal);
      return;
    }
    if (entry?.origin !== 'local' || entry.remote !== 'pending') return;
    const isRenewal = !kinds.has('register');
    if (isRenewal) await this.#renewRemote(entry, signal);
    else await this.#register(entry, signal);
  }

  // Resolves early when the signal aborts, whatever the uplink does
  #ask(request, signal) {
    const send = this.#send;
    return untilAborted(send(request, { signal }), signal);
  }

  // Sends the current base and expiry; a failure leaves the session pending
  async #register(entry, signal) {
    const remaining = entry.expires - this.#now();
    if (!this.#send || remaining <= 0) return;
    this.#attempted.add(entry.session);
    const request = {
      op: 'register',
      session: entry.session,
      id: entry.id,
      entity: entry.entity,
      scope: entry.scope,
      base: entry.base,
      duration: Math.min(remaining, EDIT_MAX_DURATION),
      reserve: entry.reserve,
    };
    try {
      const reply = await this.#ask(request, signal);
      const others = parseRegisterReply(reply);
      const isCurrent = await this.#acknowledge(entry);
      if (isCurrent) this.remember(entry.id, others);
    } catch {
      // ignore: the session stays pending until the next flush
    }
  }

  #acknowledge(sent) {
    return this.#locked(async () => {
      const entry = this.#entries.get(sent.session);
      const isSame =
        entry?.remote === 'pending' &&
        entry.expires === sent.expires &&
        entry.reserve === sent.reserve &&
        sameJson(entry.base, sent.base);
      if (!isSame) return false;
      await this.#store({ ...entry, remote: 'acknowledged' });
      return true;
    });
  }

  // Resolves with the session before and after the change
  #update(session, change) {
    return this.#locked(async () => {
      const previous = this.sessionOf(session);
      if (!previous) throw unknownEditSession();
      const next = change(previous, this.#now());
      const entry = await this.#store({ ...previous, ...next });
      return { previous, entry };
    });
  }

  async renew(session, options = {}) {
    const requested = options.duration;
    if (requested !== undefined) checkEditDuration(requested);
    const { previous, entry } = await this.#update(session, (current, now) => {
      const duration = requested ?? current.duration;
      const remote = unsentRemote(current.remote === 'local');
      return { expires: now + duration, duration, remote };
    });
    this.#notify(entry);
    if (entry.remote === 'local') return entry.expires;
    const kind = previous.remote === 'acknowledged' ? 'renew' : 'register';
    this.#queue(session, kind);
    return entry.expires;
  }

  // An uplink that no longer knows the session gets it registered again
  async #renewRemote(entry, signal) {
    if (!this.#send) return;
    const { session, duration } = entry;
    const request = { op: 'renew', session, duration };
    try {
      const reply = await this.#ask(request, signal);
      const isReply =
        hasExactKeys(reply, ['expires']) && isNatural(reply.expires);
      if (isReply) await this.#acknowledge(entry);
    } catch (error) {
      if (error?.code === 'ENOTFOUND') await this.#register(entry, signal);
    }
  }

  // After a write with the session: its base moves to the new head and it
  // renews. May run under the records lock, so the uplink is told later.
  // Memory moves with the commit even when the file write fails, which
  // rejects after the session advanced: the next write takes the new base
  async advance(session, id, base, authored) {
    const isValid = isEditBase(base) && isAuthored(authored);
    if (!isValid) throw new TypeError('Invalid edit base');
    let failure = null;
    const entry = await this.#locked(async () => {
      const current = this.sessionOf(session);
      if (!current || current.id !== id) throw unknownEditSession();
      const advanced = this.#put({
        ...current,
        base: base === null ? null : base.slice(),
        authored,
        expires: this.#now() + current.duration,
        remote: unsentRemote(current.remote === 'local'),
      });
      try {
        await this.#write(advanced);
      } catch (error) {
        failure = error;
      }
      return advanced;
    });
    this.#notify(entry);
    if (entry.remote === 'pending') this.#queue(session, 'register');
    if (failure) throw failure;
    return entry;
  }

  // After a restart: the publication frontier names the base that its
  // committed write moved the session to, which a crash before the session
  // file kept from it. Resolves with whether the session changed
  settle(session, id, base, authored) {
    const isValid = isEditBase(base) && isAuthored(authored);
    if (!isValid) throw new TypeError('Invalid edit base');
    return this.#locked(async () => {
      const current = this.sessionOf(session);
      const isBehind = current?.id === id && !sameJson(current.base, base);
      if (!isBehind) return false;
      const remote = unsentRemote(current.remote === 'local');
      const moved = { base: base.slice(), authored, remote };
      await this.#store({ ...current, ...moved });
      return true;
    });
  }

  async release(session) {
    const released = await this.#locked(async () => {
      const entry = this.sessionOf(session);
      if (!entry) return null;
      const isSent = this.#attempted.has(session);
      if (entry.remote === 'local' || !isSent) {
        await this.#erase(entry);
        return entry;
      }
      return this.#store({ ...entry, remote: 'released' });
    });
    if (!released) return false;
    this.#notify(released);
    if (released.remote === 'released') this.#queue(session, 'release');
    return true;
  }

  async #sendRelease(entry, signal) {
    if (!this.#send) return;
    const request = { op: 'release', session: entry.session };
    try {
      await this.#ask(request, signal);
      await this.#locked(async () => {
        const current = this.#entries.get(entry.session);
        if (current?.remote === 'released') await this.#erase(current);
      });
    } catch {
      // ignore: the release is sent again at the next flush
    }
  }

  // Sends what the uplink has not acknowledged: pending registrations and
  // renewals as `register`, and releases
  async flush(signal) {
    const entries = Array.from(this.#entries.values());
    for (let i = 0; i < entries.length; i++) {
      signal?.throwIfAborted();
      const entry = this.#entries.get(entries[i].session);
      if (entry?.remote === 'pending') {
        await this.#queue(entry.session, 'register', signal);
      }
      if (entry?.remote === 'released') {
        await this.#queue(entry.session, 'release', signal);
      }
    }
  }

  // Asks the uplink for the registrations of these records
  async refresh(ids, signal) {
    if (!this.#send) {
      throw codedError('ENOTCONN', 'No uplink for edit sessions');
    }
    const request = { op: 'list', ids: Array.from(new Set(ids)) };
    checkListRequest(request);
    const reply = await this.#ask(request, signal);
    const found = parseListReply(reply, request.ids);
    for (let i = 0; i < request.ids.length; i++) {
      const id = request.ids[i];
      this.remember(id, found.get(id) ?? []);
    }
  }

  // Resolves with the count of expired registrations dropped, once their
  // files and those of earlier purges are gone
  async purge() {
    const dropped = await this.#locked(async () => this.#dropExpired());
    await this.#removeFiles(dropped);
    await this.#removals;
    return dropped.length;
  }

  // Server side: a client's registration of its own session
  registerRemote(replica, request) {
    const duration = Math.min(request.duration, EDIT_MAX_DURATION);
    return this.#locked(async () => {
      const found = this.#entries.get(request.session);
      if (found && !isOwnedBy(found, replica)) throw accessDenied();
      // An expired one is replaced: the file is written over below
      if (found && isPurgeable(found, this.#now())) this.#drop(found);
      const previous = this.#entries.get(request.session);
      if (previous) {
        const isSameRecord =
          previous.id === request.id &&
          previous.entity === request.entity &&
          previous.scope === request.scope;
        if (!isSameRecord) throw invalidEditing();
      } else {
        this.#checkRemoteLimits(replica, request.id);
      }
      const now = this.#now();
      const entry = await this.#store({
        format: EDIT_FORMAT,
        session: request.session,
        origin: 'remote',
        id: request.id,
        entity: request.entity,
        scope: request.scope,
        replica,
        base: request.base === null ? null : request.base.slice(),
        authored: null,
        started: previous?.started ?? now,
        expires: now + duration,
        duration,
        reserve: request.reserve,
        remote: 'acknowledged',
      });
      this.#notify(entry);
      return entry;
    });
  }

  #checkRemoteLimits(replica, id) {
    const isTheirs = (entry) => isOwnedBy(entry, replica);
    const inRecord = this.registrations(id, '').filter(isTheirs);
    if (inRecord.length >= EDIT_RECORD_LIMIT) throw editLimitError();
    const isFull = () =>
      (this.#replicas.get(replica) ?? 0) >= EDIT_REPLICA_LIMIT ||
      this.#remote >= EDIT_REMOTE_LIMIT;
    if (isFull()) this.#purgeLater();
    if (isFull()) throw editLimitError();
  }

  // An unexpired registration of this replica's, else ENOTFOUND or EACCESS
  remoteEntry(replica, session) {
    const entry = this.#entries.get(session);
    if (!entry || !isLiveEntry(entry, this.#now())) throw editNotFound();
    if (!isOwnedBy(entry, replica)) throw accessDenied();
    return entry;
  }

  renewRemote(replica, request) {
    return this.#locked(async () => {
      const entry = this.remoteEntry(replica, request.session);
      const duration = Math.min(request.duration, EDIT_MAX_DURATION);
      const expires = this.#now() + duration;
      const renewed = await this.#store({ ...entry, expires, duration });
      this.#notify(renewed);
      return renewed;
    });
  }

  // Idempotent: an unknown or expired session is already released
  releaseRemote(replica, session) {
    return this.#locked(async () => {
      const entry = this.#entries.get(session);
      if (!entry) return true;
      if (!isOwnedBy(entry, replica)) throw accessDenied();
      const isExpired = isPurgeable(entry, this.#now());
      await this.#erase(entry);
      if (!isExpired) this.#notify(entry);
      return true;
    });
  }
}

module.exports = {
  EDIT_DURATION,
  EDIT_MAX_DURATION,
  EDIT_LOCAL_LIMIT,
  EDIT_REPLICA_LIMIT,
  EDIT_RECORD_LIMIT,
  sessionDigest,
  isGoneError,
  unknownEditSession,
  editBaseUnavailable,
  editingRoute,
  editParents,
  EditSession,
  EditRegistry,
};
