'use strict';

const { isPlainObject, untilAborted, anySignal } = require('metautil');
const { chunksOf, delay, KeyedSemaphore } = require('metautil');
const { trimOldest } = require('metautil');

const { codedError } = require('./format.js');
const { binaryReference, binaryIdentity } = require('./binary.js');
const { isUuid, isRecordId, isDigest, createUuid } = require('./format.js');
const { digest, isNatural, sameJson } = require('./format.js');
const { isSortedDigests } = require('./format.js');
const { readJsonState, writeJsonState } = require('./fsi-common.js');
const { isFilesGone } = require('./fsi-common.js');
const { isConflicted } = require('./records.js');
const { RefusedRecords } = require('./conflicts.js');
const { retryUnlocked } = require('./keys.js');
const { accessDenied, checkAccess } = require('./permissions.js');
const {
  SYNC_STORAGE,
  SYNC_UNIT,
  REMOTE_STATUS,
  REFUSALS,
} = require('./sync-common.js');
const {
  binaryGrant,
  callContexts,
  decodeMessage,
  encodeRequest,
  pullRequest,
  keyedSignal,
  lanePrefix,
  localBinaryRef,
  missingRanges,
  transfer,
  transferPlan,
  withTransfer,
  manifestKey,
} = require('./sync-transfer.js');
const {
  OVER_BUDGET,
  checkPage,
  passedBy,
  checkSelection,
  currentRead,
  exportPage,
  readRevisionNodes,
  isStaleOffer,
  selectionMatcher,
} = require('./sync-export.js');
const { importPage } = require('./sync-import.js');
const { publicRefusal, registerStorage } = require('./sync-routes.js');

const SYNC_FOLDER = 'sync';
// A transfer is bounded by its signal, not by a timer
const NO_TIMEOUT = { timeout: 0 };
const RELEASE_TIMEOUT = 2000;
// Failed cycles in a row a drain runs again for changes made meanwhile
const DRAIN_FAILURES = 8;
// The uplink answers a conflict for what passes a little later. A drain waits
// this long before it sends a page again, twice as long each time, and a
// session that synchronizes by itself goes on after the longer time
const CONFLICT_DELAY = 100;
const RESEND_DELAY = 60000;
// The longest time a history that meets a conflict each time is left alone
const MAX_RESEND_DELAY = 3600000;

// The pause after a conflict over one history: short once, then longer
const nextPause = (last) => {
  if (last === 0) return CONFLICT_DELAY;
  if (last === CONFLICT_DELAY) return RESEND_DELAY;
  return Math.min(last * 2, MAX_RESEND_DELAY);
};

// Refused records asked for again in one selection
const RETRY_IDS = 256;
// Kept refusals a session reads to ask again, from where the last stopped
const RETRY_STEP = 1024;
// Refusals a session lists for records this replica does not hold
const MAX_UNKNOWN_REFUSALS = 10000;
// Pulled records whose heads a session remembers, and heads of each
const MAX_OFFERED = 1024;
const MAX_OFFERED_HEADS = 16;
const SYNC_SAVE_MS = 60000;
// The remote position in the state of a session while a reset is under way. No
// uplink has this epoch, so after a stop the next session finds the reset again
const RESETTING = { epoch: 'reset', seq: 0 };
// Remote calls with an effect: a replaced owner dispatches none of them
const MUTATING_CALLS = new Set([
  'importPage',
  'editing',
  'invokeContract',
  'prepare',
  'writeRanges',
  'finish',
]);

// The uplink counts what all sessions of a connection have staged, so their
// histories go one after another: each has the whole limit
const historyPushes = new KeyedSemaphore({
  concurrency: 1,
  size: Number.MAX_SAFE_INTEGER,
});

// Client role: a session over one Metacom connection

const peerFile = async (name) =>
  `${(await digest('gs:index:1', name)).slice(0, 40)}.json`;

// An inventory scan continues with a sealed cursor, a journal with a position
const isScanCursor = (cursor) => Object.hasOwn(cursor ?? {}, 'continuation');

const isJournalPosition = (cursor) =>
  isUuid(cursor?.epoch) && Number.isSafeInteger(cursor.seq);

// The heads the uplink gave, by record, as the state of a session keeps them.
// They only let an old version go, so a damaged list counts as none
const offeredHeads = (stored) => {
  const isEntry = (entry) =>
    Array.isArray(entry) &&
    entry.length === 2 &&
    isRecordId(entry[0]) &&
    isSortedDigests(entry[1], MAX_OFFERED_HEADS) &&
    entry[1].length > 0;
  const isList = Array.isArray(stored) && stored.length <= MAX_OFFERED;
  return new Map(isList && stored.every(isEntry) ? stored : []);
};

// The uplink's answer for a pushed record it refused, as an error to list
const refusalOf = (item) => {
  const isRefusal =
    isPlainObject(item) &&
    REFUSALS.includes(item.code) &&
    typeof item.message === 'string';
  if (!isRefusal) throw codedError('EPROTOCOL', 'Invalid push refusal');
  return codedError(item.code, item.message);
};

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
  #isUplink = false;
  #onEditing = null;
  #detachEdits = null;
  #onClose = null;
  #onClosed = null;
  #timer = null;
  #resend = null;
  // Histories the uplink answered with a conflict, by id: the state it was
  // offered, the pause after the last try and the time of the next
  #waiting = new Map();
  // Heads that the uplink gave, by id: of records whose state it has not
  // acknowledged and of records with competing heads
  #offered = new Map();
  // Whether that list changed after the last complete push
  #isListed = false;
  // The acknowledged position that a pull has reached, until it is written
  #pulled = 0;
  // Whether the saved state lacks something that a stop must not lose
  #isUnsaved = false;
  // The saved cursors and time, without the list of heads
  #saved = null;
  #isDirty = false;
  #stale = null;
  #refused = null;
  #unknownRefusals = 0;
  // The session that refused a record: a name to show, a key to match
  #origin = null;
  // A new session asks again for what it refused, and offers again what
  // the uplink refused: a grant, the schema or a clock may have changed
  #retries = new Set(['pull', 'push']);
  // `retry` and a reset uplink offer again also what cannot pass unchanged
  #offersAll = false;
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
    this.#refused = new RefusedRecords(storage[SYNC_STORAGE].files);
    if (!options.access?.assert || !options.access.signal) throw accessDenied();
    checkAccess(options.access);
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

  get #internals() {
    return this.#storage[SYNC_STORAGE];
  }

  get #files() {
    return this.#internals.files;
  }

  // The uplink's progress entry is named like its peer file
  get #uplinkKey() {
    return this.#file.slice(0, -'.json'.length);
  }

  // A replaced owner's grant may serve a newer session: never release it.
  // The lease is read, since an owner may not know of its successor yet;
  // when it cannot be read, the grant is kept
  async #mayRelease() {
    const owner = this.#files.owner;
    if (!owner) return true;
    if (owner.signal.reason?.code === 'ESTALE') return false;
    if (!owner.isCurrent) return true;
    return owner.isCurrent().catch(() => false);
  }

  // The signal must include this session's own signal
  // The remote ends the call when the signal aborts. Calls take the default
  // timeout unless options.timeout says otherwise
  async #call(method, params = {}, signal = this.signal, options = {}) {
    signal.throwIfAborted();
    if (MUTATING_CALLS.has(method)) this.#files.owner?.check();
    const { token } = this.#options;
    return this.#remote[method]({ ...params, token }, { signal, ...options });
  }

  // A call whose request and reply the key of the grant seals. `check` runs
  // right before the call and `accept` before its reply is opened
  async #sealedCall(method, request, options = {}) {
    const { signal, check, accept } = options;
    const { key, token } = this.#options;
    const nonce = createUuid();
    const contexts = callContexts(this.#unit, method, token, nonce);
    const envelope = await encodeRequest(key, contexts.request, request);
    check?.();
    const reply = await this.#call(method, { envelope, nonce }, signal);
    accept?.();
    return decodeMessage(key, contexts.reply, reply);
  }

  async #loadState() {
    const name = this.#options.peer ?? this.#connection.url ?? 'uplink';
    // A peer of an exchange has a key of its own: one that repeats what the
    // uplink says of itself would else acknowledge in its name
    const role = this.#isUplink ? 'uplink' : 'exchange';
    this.#file = await peerFile([
      role,
      String(name),
      this.#selection,
      this.#options.policyId ?? null,
    ]);
    this.#origin = { peer: String(name), source: this.#uplinkKey };
    const stored = await readJsonState(this.#files, SYNC_FOLDER, this.#file);
    const { offered, ...state } = stored ?? {
      replica: '',
      pull: null,
      push: null,
    };
    this.#state = state;
    this.#saved = { ...state };
    this.#offered = offeredHeads(offered);
    this.#isListed = this.#offered.size > 0;
  }

  // A cursor and the heads received up to it are one checkpoint
  async #saveState(signal) {
    const files = this.#files;
    const saved = { ...this.#state };
    const withList = this.#offered.size > 0;
    const state = withList ? { ...saved, offered: [...this.#offered] } : saved;
    const save = () =>
      writeJsonState(files, SYNC_FOLDER, this.#file, state, { signal });
    await files.protect(save, { signal });
    this.#saved = saved;
    this.#isUnsaved = false;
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
  start(lost = null) {
    this.#ownsGrant = true;
    this.#isUplink = lost === null;
    this.#watchConnection(lost ?? (() => this.#suspend('disconnected')));
    return this.#track(this.#start());
  }

  #watchConnection(onClose) {
    this.#onClose = onClose;
    this.#connection.on?.('close', onClose);
  }

  async #start() {
    await this.#bindUnit();
    await this.#loadState();
    const verdict = await this.#checkBoundary();
    this.signal.throwIfAborted();
    if (verdict !== 'ok') return this.#suspend(verdict);
    await this.#ackSaved();
    this.status = 'active';
    this.#listen();
    this.#attachEdits();
    if (this.#options.mode !== 'manual') await this.#runFirst();
    return this;
  }

  // A conflict passes, and the session goes on by itself: it is no reason to
  // refuse the attachment
  async #runFirst() {
    try {
      await this.run();
    } catch (error) {
      const isLater = error?.code === REMOTE_STATUS.ECONFLICT;
      if (!isLater || this.status !== 'active') throw error;
      this.#internals.emit('error', error);
    }
  }

  // The uplink carries this replica's edit registrations, one hop. What it
  // has not acknowledged is flushed at the start; a notification refreshes
  // the registrations of a record this replica edits
  #attachEdits() {
    const hasRoute = typeof this.#remote.editing === 'function';
    if (!this.#isUplink || !hasRoute) return;
    const internals = this.#internals;
    const registry = internals.edits();
    const send = (request, options = {}) =>
      this.#editingCall(request, options.signal);
    this.#detachEdits = registry.attach(send);
    this.#onEditing = (event) => void this.#refreshEditing(event?.id);
    this.#remote.on?.('editing', this.#onEditing);
    const flush = registry.flush(this.signal).catch((error) => {
      if (!this.signal.aborted) internals.emit('error', error);
    });
    this.#track(flush);
  }

  // A route failure keeps its status; a lost session is ENOTFOUND, which
  // the registry answers with a new registration
  async #editingCall(request, signal) {
    const options = { signal: anySignal(this.signal, signal) };
    try {
      return await this.#sealedCall('editing', request, options);
    } catch (error) {
      if (error?.code !== REMOTE_STATUS.ENOTFOUND) throw error;
      throw codedError('ENOTFOUND', 'Edit session not found');
    }
  }

  async #refreshEditing(id) {
    const internals = this.#internals;
    const registry = internals.edits();
    const target = isRecordId(id) ? registry.localTarget(id) : null;
    if (!target || this.status !== 'active') return;
    try {
      await this.#track(registry.refresh([id], this.signal));
      const registrations = registry.editing(id);
      internals.emit('editing', { ...target, registrations });
    } catch (error) {
      if (!this.signal.aborted) internals.emit('error', error);
    }
  }

  async #checkBoundary() {
    return this.#trust(await this.#call('boundary', {}));
  }

  // Reconcile + manual recovery: reset is not deletion
  async #trust(boundary) {
    if (
      !isUuid(boundary?.replica) ||
      !isUuid(boundary.epoch) ||
      !isNatural(boundary.seq)
    ) {
      throw codedError('EPROTOCOL', 'Invalid remote boundary');
    }
    const verify = this.#options.verify;
    const isVerified = verify ? await verify(boundary) : true;
    if (isVerified !== true) return 'identity';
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
    this.signal.throwIfAborted();
    if (reset) {
      if (!verify) return 'identity';
      if (this.#options.allowReset === false) return 'reset';
      await this.#disclaim(this.signal);
      state.pull = null;
      state.passed = 0;
      this.#offerAll();
      this.#internals.emit('reset', { replica: boundary.replica });
    }
    const changed = state.replica !== boundary.replica;
    state.replica = boundary.replica;
    state.remote = { epoch: boundary.epoch, seq: boundary.seq };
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
    // A cycle that a detach cuts has not failed
    this.run().catch((error) => {
      if (!this.#closed) this.#internals.emit('error', error);
    });
  }

  run() {
    if (this.#cycleTask) {
      this.#isDirty = true;
      return this.#cycleTask;
    }
    // The last dirty check and the release happen in one step. A change
    // during a failed cycle still gets a cycle: the failure is reported and
    // the drain goes on, up to DRAIN_FAILURES failures in a row
    const drain = async () => {
      let failures = 0;
      let isConflict = false;
      clearTimeout(this.#resend);
      try {
        do {
          this.#isDirty = false;
          try {
            await this.#unlocked(() => this.#cycle());
            failures = 0;
          } catch (error) {
            await this.#keepProgress();
            const isActive = this.status === 'active';
            const isLater = error?.code === REMOTE_STATUS.ECONFLICT;
            const isAgain = this.#isDirty || isLater;
            failures++;
            if (!isAgain || !isActive || failures === DRAIN_FAILURES) {
              isConflict = isLater;
              throw error;
            }
            if (isLater) {
              this.#isDirty = true;
              const pause = CONFLICT_DELAY * 2 ** (failures - 1);
              await delay(pause, this.signal);
            } else {
              this.#internals.emit('error', error);
            }
          }
        } while (this.#isDirty && this.status === 'active');
      } finally {
        this.#cycleTask = null;
        this.#sendLater(isConflict);
      }
    };
    this.#cycleTask = this.#track(drain());
    return this.#cycleTask;
  }

  // A session that synchronizes by itself goes on after a conflict, and at the
  // time of its first waiting history
  #sendLater(isConflict) {
    const isLive = this.#options.mode !== 'manual' && this.status === 'active';
    const isNeeded = isConflict || this.#waiting.size > 0;
    if (!isLive || !isNeeded) return;
    let next = Infinity;
    for (const { dueAt } of this.#waiting.values()) {
      next = Math.min(next, dueAt);
    }
    const wait = isConflict ? 0 : next - Date.now();
    const pause = Math.max(wait, RESEND_DELAY);
    this.#resend = setTimeout(() => this.schedule(), pause);
    this.#resend.unref?.();
  }

  // A page that needs locked keys is not acknowledged: its cursor stays,
  // and the session waits for unlock, then starts the step again
  #unlocked(step) {
    return retryUnlocked(this.#storage.keys, this.signal, step);
  }

  async #cycle() {
    this.signal.throwIfAborted();
    const verdict = await this.#checkBoundary();
    if (verdict !== 'ok') {
      this.#suspend(verdict);
      return;
    }
    const internals = this.#internals;
    const { synced } = this.#state;
    const absence = internals.progress.absence;
    if (synced && Date.now() - synced > absence) this.#markStale('absence');
    const eviction = await internals.observe(internals.eviction);
    if (eviction !== (this.#state.eviction ?? 0)) this.#state.pull = null;
    this.#state.eviction = eviction;
    if (this.#options.direction !== 'push') await this.#pull();
    if (this.#options.direction !== 'pull') await this.#push();
    this.signal.throwIfAborted();
    this.#state.synced = Date.now();
    if (this.#needsSave(absence)) await this.#saveState(this.signal);
    await this.#recovered();
  }

  // A change of time alone can wait a minute or until detach. An earlier
  // save within this cycle may already have covered all its progress.
  #needsSave(absence) {
    const { synced } = this.#saved;
    if (this.#isUnsaved || synced === undefined) return true;
    const elapsed = this.#state.synced - synced;
    if (elapsed < 0 || elapsed >= Math.min(absence, SYNC_SAVE_MS)) return true;
    return !sameJson(this.#saved, { ...this.#state, synced });
  }

  // A replica away longer than `absence`, or whose pull cursor fell behind
  // the remote journal, is stale. It recovers by the normal cycle,
  // pull before push; `unsent` tells whether it holds changes the uplink
  // has not acknowledged
  #markStale(reason) {
    if (this.#stale) return;
    const internals = this.#internals;
    const changed = new Set();
    const listener = (event) => {
      if (event.origin === 'remote') changed.add(event.id);
    };
    this.#storage.on('change', listener);
    this.#stale = { changed, listener };
    const pushed = internals.progress.entry(this.#uplinkKey)?.seq ?? 0;
    const unsent = internals.sequence() > pushed;
    const { replica, synced = null } = this.#state;
    internals.emit('stale', { replica, since: synced, reason, unsent });
  }

  #releaseStale() {
    const stale = this.#stale;
    if (stale) this.#storage.off('change', stale.listener);
    this.#stale = null;
    return stale;
  }

  // The completed recovery names the versioned records it changed that are
  // left with competing heads
  async #recovered() {
    const stale = this.#releaseStale();
    if (!stale) return;
    const internals = this.#internals;
    const conflicts = [];
    for (const id of stale.changed) {
      const meta = await internals.observe(() => internals.records.meta(id));
      if (meta && isConflicted(meta)) conflicts.push(id);
    }
    conflicts.sort();
    internals.emit('recovered', { replica: this.#state.replica, conflicts });
  }

  // Each push page the uplink acknowledged, up to a journal position, is
  // the uplink's progress: records past it are unsent and stay unsettled.
  // It may be written at once, so the saved state must already hold the
  // position of the uplink that proves it: a node that goes back to a copy is
  // known by that position alone
  async #ack(seq) {
    const internals = this.#internals;
    const { replica } = this.#state;
    try {
      await internals.progress.ack(this.#uplinkKey, 'uplink', replica, seq);
    } catch (error) {
      internals.emit('error', error);
    }
  }

  // The progress is written once a minute, and the saved state of the session
  // knows the last push that the uplink acknowledged
  async #ackSaved() {
    const { journal } = this.#internals;
    const { push } = this.#state;
    const { epoch, seq } = await journal.cursor();
    const isOwn = push?.epoch === epoch && push.seq <= seq;
    if (isOwn && push.seq > this.#acknowledged()) await this.#ack(push.seq);
  }

  // The state first, then the position that a pull has reached: only this
  // position tells of the pull, so it does not wait for its minute
  async #saveProgress(signal) {
    const hasPulled = this.#pulled > 0;
    if (this.#isUnsaved || hasPulled) await this.#saveState(signal);
    if (!hasPulled) return;
    await this.#ack(this.#pulled);
    this.#pulled = 0;
    await this.#internals.progress.flush(this.#uplinkKey);
  }

  // After a failed cycle and at the end, when the session's signal may have
  // aborted. A position whose state cannot be written is not written either
  async #keepProgress() {
    if (this.#state === null) return;
    try {
      await this.#saveProgress();
      await this.#internals.progress.flush(this.#uplinkKey);
    } catch (error) {
      if (!isFilesGone(error)) this.#internals.emit('error', error);
    }
  }

  // The position up to which this very replica of the uplink has all changes
  #acknowledged() {
    const entry = this.#internals.progress.entry(this.#uplinkKey);
    const isSame = entry?.replica === this.#state.replica;
    return Math.max(isSame ? entry.seq : 0, this.#pulled);
  }

  // A remote reset or an approved recovery pushes everything again: nothing
  // that the uplink had counts any more. The saved state gives up its claims
  // and says so before the position goes: this position beside a node that has
  // grown since, or the old state beside no position, would claim it again
  async #disclaim(signal) {
    this.#state.remote = RESETTING;
    this.#state.push = null;
    this.#offered.clear();
    this.#pulled = 0;
    await this.#saveState(signal);
    await this.#internals.progress.reset(this.#uplinkKey);
  }

  #revisionNodes(offer, cursor, request) {
    const message = { offer, cursor, ...request };
    return this.#sealedCall('revisionNodes', message);
  }

  async #pullPage(cursor, selection) {
    const { key, token, access } = this.#options;
    const snapshots = access.needsData;
    const params = { cursor, selection, snapshots, nonce: createUuid() };
    const encoded = await this.#call('exportPage', params);
    const tag = [this.#unit, 'pull', token, pullRequest(params)];
    return decodeMessage(key, tag, encoded);
  }

  async #refuse(record, error, direction) {
    const origin = { ...this.#origin, direction };
    const entry = await this.#refused.save(record, error, origin);
    if (entry) this.#internals.emit('refused', entry);
  }

  // The list has no limit for records this replica holds. For others the
  // remote alone decides how many there are, so one session adds
  // MAX_UNKNOWN_REFUSALS of them at most and then its pull stops
  async #admitRefusal(record) {
    const id = record?.id;
    if (!isRecordId(id)) return;
    // The header alone: the signature of the held record may not count now
    const { observe, records } = this.#internals;
    const header = await observe(() => records.header(id));
    if (header !== null) return;
    if (this.#unknownRefusals === MAX_UNKNOWN_REFUSALS) {
      throw codedError('ELIMIT', 'Too many refused records');
    }
    this.#unknownRefusals++;
  }

  // Whether the uplink has had this very state of the record: the position
  // it acknowledged also passes a record that it refused or was not offered.
  // What another replica acknowledged in its place says nothing of this one
  async #isAcknowledged({ id, seq }) {
    if (seq > this.#acknowledged()) return false;
    // Nobody offered what a session was not allowed to read
    if (seq <= (this.#state.passed ?? 0)) return false;
    const isRefused = await this.#refused.has(id, 'push', this.#uplinkKey);
    if (isRefused) return false;
    const { access } = this.#options;
    return currentRead(this.#storage, id, null, access);
  }

  // The heads of a record that the uplink has had: all of a state that it
  // acknowledged, else those that it gave itself
  async #uplinkHeads(meta) {
    const isWhole = await this.#isAcknowledged(meta);
    if (isWhole) return meta.heads;
    return this.#offered.get(meta.id) ?? [];
  }

  // The uplink has what it gave. The acknowledged position passes the changes
  // up to the first that left another state here than the uplink offers. Of a
  // record beyond it the session remembers the heads that are the uplink's own,
  // and of one with competing heads always, as an edit of one head moves the
  // record beyond the position. The list keeps the newest records only: a
  // forgotten one keeps its old version, as an edit
  async #notePulled(records) {
    if (records.length === 0) return;
    const { journal, observe, records: store } = this.#internals;
    const messages = new Map(records.map((record) => [record.id, record]));
    const known = this.#acknowledged();
    const pulled = await observe(async () => {
      const metas = new Map();
      for (const id of messages.keys()) {
        metas.set(id, (await store.header(id))?.meta);
      }
      const isSame = (id) => {
        const meta = metas.get(id);
        return Boolean(meta) && meta.revision === messages.get(id).revision;
      };
      const { epoch } = await journal.cursor();
      const entries = await journal.since(epoch, known);
      let seq = known;
      for (const entry of entries ?? []) {
        if (!entry.local && !isSame(entry.id)) break;
        seq = entry.seq;
      }
      return { seq, metas, isSame };
    });
    const { seq, metas, isSame } = pulled;
    // A session that only pulls has no position to begin with
    const isPushing = known > 0 || this.#options.direction !== 'pull';
    const isPassed = isPushing && seq > known;
    if (isPassed) {
      this.#pulled = seq;
      this.#isUnsaved = true;
    }
    const end = this.#acknowledged();
    for (const [id, message] of messages) {
      const meta = metas.get(id);
      const hasHeads = Boolean(meta) && message.kind === 'revisions';
      const isKnown = isSame(id) && meta.seq <= end;
      const isRemembered = hasHeads && (!isKnown || isConflicted(meta));
      const isGiven = (hash) => message.heads.includes(hash);
      this.#remember(id, isRemembered ? meta.heads.filter(isGiven) : []);
    }
  }

  #remember(id, given) {
    const offered = this.#offered;
    const heads = given.length > MAX_OFFERED_HEADS ? [] : given;
    if (!sameJson(offered.get(id) ?? [], heads)) {
      this.#isListed = true;
      this.#isUnsaved = true;
    }
    offered.delete(id);
    if (heads.length === 0) return;
    offered.set(id, heads);
    trimOldest(offered, MAX_OFFERED);
  }

  // A complete push has passed the records, but for those the uplink refused.
  // One with competing heads stays in the list, with all heads that the uplink
  // has had: the next edit follows some of them and leaves the others
  async #forgetPushed() {
    if (!this.#isListed) return;
    const { observe, records } = this.#internals;
    const ids = [...this.#offered.keys()];
    const source = this.#uplinkKey;
    const listed = await this.#refused.listed(ids, 'push', source);
    for (const id of ids) {
      if (listed.has(id)) continue;
      const header = await observe(() => records.header(id));
      const isCompeting = header !== null && isConflicted(header.meta);
      const heads = isCompeting ? await this.#uplinkHeads(header.meta) : [];
      this.#remember(id, heads);
    }
    this.#isListed = false;
  }

  // A refused record is listed and the page goes on; a listed one that
  // passes leaves the list. A delta joins only onto the state it follows,
  // so a listed record that comes as one is asked for again whole. A stale
  // replica's conflicts are marked as such. Only the uplink is
  // believed about what it has had of this replica, no peer of an exchange
  async #applyPage(records, selection, refused = new Set()) {
    const ids = records.map((record) => record?.id).filter(isRecordId);
    const source = this.#uplinkKey;
    const listed = await this.#refused.listed(ids, 'pull', source);
    const isPartial = (record) =>
      record?.kind === 'delta' && listed.has(record.id);
    const refuse = async (record, error) => {
      if (!listed.has(record?.id)) await this.#admitRefusal(record);
      await this.#refuse(record, error, 'pull');
      refused.add(record.id);
    };
    const uplinkHeads = (meta) => this.#uplinkHeads(meta);
    await importPage(
      this.#storage,
      records.filter((r) => !isPartial(r)),
      {
        access: this.#options.access,
        selection,
        signal: this.signal,
        revisionNodes: (...args) => this.#revisionNodes(...args),
        recovery: this.#stale !== null,
        pull: this.#isUplink,
        peerHeads: this.#isUplink ? uplinkHeads : null,
        refuse,
      },
    );
    if (this.#isUplink) {
      const taken = records.filter((r) => !isPartial(r) && !refused.has(r.id));
      await this.#notePulled(taken);
    }
    const whole = [];
    for (const record of records) {
      if (!listed.has(record?.id)) continue;
      if (isPartial(record)) {
        whole.push(record.id);
      } else if (!refused.has(record.id)) {
        await this.#refused.remove(record.id, 'pull', source);
      }
    }
    if (whole.length > 0) await this.#pullAgain(whole);
  }

  async #pull() {
    if (this.#retries.has('pull')) {
      await this.#retry('pull', (ids) => this.#pullAgain(ids));
    }
    do {
      const presented = this.#state.pull;
      const page = await this.#pullPage(presented, this.#selection);
      // A journal position answered by an inventory scan is past the
      // remote journal's horizon
      const isPosition = isUuid(presented?.epoch);
      if (isPosition && isScanCursor(page.cursor)) this.#markStale('horizon');
      await this.#applyPage(page.records, this.#selection);
      this.#state.pull = page.cursor;
      // Asking for the next page can acknowledge this one. Save the heads
      // and any position that takes their place before that request.
      if (page.more) this.#isUnsaved = true;
      await this.#saveProgress(this.signal);
      if (!page.more) return;
    } while (!this.signal.aborted);
    this.signal.throwIfAborted();
  }

  // The records this session refused in one direction, by id. An entry
  // leaves the list when its record passes now or is no longer offered.
  // A session reads RETRY_STEP kept refusals from one listing and saves
  // where it stopped: the next session goes on there and starts again at
  // the end, so each refusal is asked for again in turn
  async #retry(direction, again) {
    const { source } = this.#origin;
    const cursors = this.#state.retry ?? {};
    const after = cursors[direction] ?? '';
    const count = RETRY_STEP;
    const step = await this.#refused.step({ source, direction, after, count });
    const { ids, cursor } = step;
    for (const batch of chunksOf(ids, RETRY_IDS)) await again(batch);
    if (ids.length || cursor !== (cursors[direction] ?? null)) {
      this.#state.retry = { ...cursors, [direction]: cursor };
      await this.#saveState(this.signal);
    }
    this.#retries.delete(direction);
  }

  // The inventory gives the current state of each id, and the regular pull
  // brings what changes later: a journal cursor of this selection is never
  // presented, so the remote keeps no progress for it
  async #pullAgain(ids) {
    const selection = { ...this.#selection, ids };
    const refused = new Set();
    let cursor = null;
    do {
      const page = await this.#pullPage(cursor, selection);
      await this.#applyPage(page.records, selection, refused);
      cursor = page.more && isScanCursor(page.cursor) ? page.cursor : null;
    } while (cursor !== null);
    for (const id of ids) {
      if (refused.has(id)) continue;
      await this.#refused.remove(id, 'pull', this.#uplinkKey);
    }
  }

  // The local state of each id, offered again with a scan cursor, so the
  // uplink's acknowledged position stays; the regular push sends what
  // changes later
  async #pushAgain(ids) {
    const { access } = this.#options;
    const selection = { ...this.#selection, ids };
    const offered = new Set();
    let cursor = null;
    do {
      const options = { access, selection };
      const page = await exportPage(this.#storage, cursor, options);
      for (const record of page.records) offered.add(record.id);
      await this.#pushPage(page);
      cursor = page.more && isScanCursor(page.cursor) ? page.cursor : null;
    } while (cursor !== null);
    // One that is here but not offered, as to a grant that may not read it,
    // still waits: the uplink does not have it
    const { observe, records } = this.#internals;
    for (const id of ids) {
      if (offered.has(id)) continue;
      const header = await observe(() => records.header(id));
      const isGone = header === null || header.meta.sync === 'local';
      if (isGone) await this.#refused.forget(id, 'push');
    }
  }

  // Asks again for what this session refused, offers again what the
  // uplink refused, then synchronizes
  retry() {
    this.#retries.add('pull');
    this.#retries.add('push');
    this.#offerAll();
    return this.run();
  }

  // The page's key session is checked after the transport encryption,
  // which yields, so a lock during it sends nothing
  async #sendPage(message, check) {
    const response = await this.#sealedCall('importPage', message, { check });
    const { ack, progress, refused } = response;
    const { remote } = this.#state;
    if (
      !Number.isSafeInteger(ack?.seq) ||
      ack.seq < remote.seq ||
      ack.epoch !== remote.epoch
    ) {
      throw codedError('EPROTOCOL', 'Remote publication boundary changed');
    }
    this.#state.remote = ack;
    return { progress, refused };
  }

  // The uplink holds the record now. The acknowledged position has passed it
  // already, so without the refusal the record counts as held: like a position,
  // this needs the position of the uplink that proves it in the saved state
  async #passRefused(id) {
    const { remote } = this.#state;
    const proven = this.#saved.remote;
    const isProven =
      proven?.epoch === remote.epoch && proven.seq === remote.seq;
    if (!isProven) await this.#saveState(this.signal);
    await this.#refused.remove(id, 'push', this.#uplinkKey);
  }

  // The uplink applied a sent page but the records it names: those are
  // listed, and the listed ones that passed leave the list
  async #settlePush(records, refused, listed) {
    if (!Array.isArray(refused)) {
      throw codedError('EPROTOCOL', 'Invalid push refusal');
    }
    const sent = new Map();
    for (const record of records) sent.set(record.id, record);
    const rejected = new Set();
    for (const item of refused) {
      const record = sent.get(item?.id);
      if (!record) throw codedError('EPROTOCOL', 'Invalid push refusal');
      rejected.add(record.id);
      await this.#refuse(record, refusalOf(item), 'push');
    }
    for (const id of sent.keys()) {
      const isPassed = listed.has(id) && !rejected.has(id);
      if (isPassed) await this.#passRefused(id);
    }
  }

  // Whether the uplink refused this very history for its size: to send it
  // again would upload all of it for the same answer
  async #isOverLimit(offer) {
    if (this.#offersAll) return false;
    const entry = await this.#refused.find(offer.id, 'push', this.#uplinkKey);
    return entry?.code === 'ELIMIT' && entry.revision === offer.revision;
  }

  // False when the record changed after its offer: the push leaves it to
  // the next cycle, which exports the change. A refusal is listed
  async #pushRevisions(offer, access, listed) {
    let { progress } = await this.#sendPage({ offer });
    const id = progress?.id;
    if (!isUuid(id)) {
      throw codedError('EPROTOCOL', 'Invalid revision import response');
    }
    let cursor = null;
    while (progress?.id === id && progress.more === true) {
      const { known, floor } = progress;
      const page = await readRevisionNodes(this.#storage, offer, cursor, {
        access,
        known,
        floor,
      }).catch((error) => {
        if (isStaleOffer(error)) return null;
        throw error;
      });
      if (page === null) return false;
      const { nodes, depth } = page;
      const more = page.cursor !== null;
      const nodesPage = { id, nodes, depth, more };
      const answer = await this.#sendPage(nodesPage, () => checkPage(page));
      progress = answer.progress;
      if (!more) break;
      cursor = page.cursor;
    }
    if (progress?.id !== id || progress.more !== false) {
      throw codedError('EPROTOCOL', 'Invalid revision import response');
    }
    if (progress.refused !== undefined) {
      await this.#refuse(offer, refusalOf(progress.refused), 'push');
    } else if (listed.has(offer.id)) {
      await this.#passRefused(offer.id);
    }
    return true;
  }

  // Whether a history goes now. One that met a conflict waits for its time,
  // also when its page starts again, until the record changes
  #isDue({ id, revision }) {
    const waiting = this.#waiting.get(id);
    if (waiting?.revision !== revision) return true;
    return waiting.dueAt <= Date.now();
  }

  // A conflict stops this history alone. It is listed before the acknowledged
  // position passes it: the uplink does not have it. The next try comes after
  // the others, and then after a time that doubles, so that a history that
  // never passes is not uploaded each time
  async #pushHistory(offer, access, listed) {
    const push = () => this.#pushRevisions(offer, access, listed);
    const { id, revision } = offer;
    try {
      const connection = this.#connection;
      const isPushed = await historyPushes.run(connection, push, this.signal);
      if (!isPushed) this.#isDirty = true;
      this.#waiting.delete(id);
    } catch (error) {
      if (error?.code !== REMOTE_STATUS.ECONFLICT) throw error;
      const origin = { ...this.#origin, direction: 'push' };
      const busy = codedError('ECONFLICT', 'The uplink is busy');
      const entry = await this.#refused.save(offer, busy, origin);
      const last = this.#waiting.get(id);
      const isSame = last?.revision === revision;
      const pause = nextPause(isSame ? last.pause : 0);
      this.#waiting.set(id, { revision, pause, dueAt: Date.now() + pause });
      const isLasting = entry !== null && pause === RESEND_DELAY;
      if (isLasting) this.#internals.emit('refused', entry);
    }
  }

  // Offers the histories again whose time has come, those that have just met
  // their first conflict among them. One whose record has gone from here waits
  // no longer, and neither does one whose refusal was dismissed
  async #pushWaiting() {
    const now = Date.now();
    const due = new Map();
    let isFirst = false;
    for (const [id, waiting] of this.#waiting) {
      const isNew = waiting.pause === CONFLICT_DELAY;
      if (isNew) isFirst = true;
      if (isNew || waiting.dueAt <= now) due.set(id, waiting);
    }
    if (isFirst) await delay(CONFLICT_DELAY, this.signal);
    for (const batch of chunksOf([...due.keys()], RETRY_IDS)) {
      const ids = [];
      for (const id of batch) {
        const source = this.#uplinkKey;
        const isOver = await this.#refused.isDismissed(id, 'push', source);
        if (isOver) continue;
        due.get(id).dueAt = 0;
        ids.push(id);
      }
      if (ids.length > 0) await this.#pushAgain(ids);
      for (const id of batch) {
        const isLeft = this.#waiting.get(id) === due.get(id);
        if (isLeft) this.#waiting.delete(id);
      }
    }
  }

  // Asked for by the person or after a reset, each history goes at once
  #offerAll() {
    this.#offersAll = true;
    this.#waiting.clear();
  }

  // A delta joins only onto the state it follows: a record the uplink
  // refused before is sent again whole
  async #pushPage(page) {
    const { access } = this.#options;
    const check = () => checkPage(page);
    const ids = page.records.map((record) => record.id);
    const listed = await this.#refused.listed(ids, 'push', this.#uplinkKey);
    const whole = [];
    let records = [];
    const send = async () => {
      if (records.length === 0) return;
      const { refused } = await this.#sendPage(records, check);
      await this.#settlePush(records, refused, listed);
      records = [];
    };
    for (const record of page.records) {
      if (record.kind === 'delta' && listed.has(record.id)) {
        whole.push(record.id);
      } else if (record.kind === 'versions' && page[OVER_BUDGET]) {
        // A pull can leave more heads than the uplink can import together.
        // Sealing them can exceed the transport limit before its refusal.
        check();
        await this.#refuse(record, refusalOf(publicRefusal('ELIMIT')), 'push');
      } else if (record.kind === 'revisions') {
        await send();
        const isListed = listed.has(record.id);
        if (isListed) {
          const isOver = await this.#isOverLimit(record);
          if (isOver) continue;
        }
        if (!this.#isDue(record)) continue;
        await this.#pushHistory(record, access, listed);
      } else {
        records.push(record);
      }
    }
    await send();
    if (whole.length > 0) await this.#pushAgain(whole);
  }

  // The uplink's acknowledged position passes the records it refused:
  // retention asks the list of refusals too, so it keeps their history
  async #push() {
    if (this.#retries.has('push')) {
      await this.#retry('push', (ids) => this.#pushAgain(ids));
    }
    const { access } = this.#options;
    do {
      const page = await exportPage(this.#storage, this.#state.push, {
        access,
        selection: this.#selection,
      });
      await this.#pushPage(page);
      await this.#passPushed(page);
      if (!page.more) {
        await this.#pushWaiting();
        await this.#forgetPushed();
        this.#offersAll = false;
        return;
      }
    } while (!this.signal.aborted);
    this.signal.throwIfAborted();
  }

  // The uplink took a page. The records it passed over are saved with the new
  // position of the uplink before the acknowledged position passes them
  async #passPushed(page) {
    const { cursor, more } = page;
    const { passed = 0 } = this.#state;
    const last = Math.max(passed, passedBy(page));
    const hasPosition = isJournalPosition(cursor);
    const isMoved = hasPosition && cursor.seq > this.#acknowledged();
    if (last !== passed) this.#state.passed = last;
    this.#state.push = cursor;
    if (more || isMoved || last !== passed) {
      this.#isUnsaved = true;
      await this.#saveState(this.signal);
    }
    if (hasPosition) await this.#ack(cursor.seq);
  }

  async confirmed(meta) {
    const { id, revision } = meta;
    if (!isRecordId(id) || !isDigest(revision) || !this.#selects(meta)) {
      return false;
    }
    const isCurrent = await this.#sealedCall('confirmed', { id, revision });
    return isCurrent === true;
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
    const { signal } = this.#options.access;
    signal.throwIfAborted();
    const accept = () => signal.throwIfAborted();
    return this.#sealedCall(method, request, { accept });
  }

  download(reference, options) {
    return this.#track(this.#download(reference, options));
  }

  async #download(reference, options = {}) {
    this.signal.throwIfAborted();
    const ref = binaryReference(reference);
    const local = localBinaryRef(ref, options.destination);
    await this.#options.access.binary('write', local);
    const signal = anySignal(this.signal, options.signal);
    signal.throwIfAborted();
    const { files } = this.#internals;
    const key = `sync:download:${local.namespace}:${binaryIdentity(local)}`;
    const download = () =>
      files.lock(
        key,
        'exclusive',
        () => this.#downloadInto(ref, local, options, signal),
        { signal },
      );
    return this.#unlocked(download);
  }

  // Runs inside the download lock, so a locked namespace fails at once and
  // #unlocked waits for unlock outside the lock
  async #downloadInto(ref, local, options, signal) {
    signal.throwIfAborted();
    const authorize = binaryGrant(this.#options.access, 'write', local);
    await authorize();
    const binary = this.#storage.binary;
    let reader;
    try {
      reader = await binary.openSealed(local, { signal, wait: false });
    } catch (error) {
      if (error.code !== 'ENOTFOUND') throw error;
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
      const keyed = keyedSignal(this.#storage, local.namespace, signal);
      if (ranges.length > 0) {
        const plan = transferPlan(ranges, manifest, key);
        keyed.throwIfAborted();
        const readable = this.#connection.createReadable();
        const lane = { prefix, key, authorize, draft };
        const request = (signal) => {
          const params = { reference: ref, ranges, streamId: readable.id };
          return this.#call('readRanges', params, signal, NO_TIMEOUT);
        };
        await transfer(readable, plan, lane, keyed, request);
      }
      const { published } = options;
      return draft.seal({ signal: keyed, authorize, published });
    };
    const { retainPartial } = options;
    return withTransfer(binary, local, manifest, download, {
      retainPartial,
      signal,
      wait: false,
    });
  }

  upload(reference, options) {
    const upload = () => this.#upload(reference, options);
    return this.#track(this.#unlocked(upload));
  }

  async #upload(reference, options = {}) {
    this.signal.throwIfAborted();
    const ref = binaryReference(reference);
    const binary = this.#storage.binary;
    const signal = anySignal(this.signal, options.signal);
    const local = localBinaryRef(ref, options.source);
    const authorize = binaryGrant(this.#options.access, 'read', local);
    await authorize();
    const reader = await binary.openSealed(local, { signal });
    const keyed = keyedSignal(this.#storage, local.namespace, signal);
    try {
      const { manifest } = reader;
      const remote = { ...ref, size: manifest.size };
      await binary.validateManifest(ref, manifest);
      signal.throwIfAborted();
      const prepare = { reference: remote, manifest };
      const ranges = await this.#call('prepare', prepare, signal);
      const prepared = await manifestKey(manifest);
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
          const streamId = stream.id;
          const params = { reference: remote, prepared, ranges, streamId };
          // A router between the two routes the stream by this list
          const options = { ...NO_TIMEOUT, streams: [streamId] };
          return this.#call('writeRanges', params, signal, options);
        };
        await transfer(stream, plan, lane, keyed, request);
      }
      const finish = { reference: remote, prepared };
      const result = await this.#call('finish', finish, signal);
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
    clearTimeout(this.#resend);
    if (this.#onLocal) this.#storage.off('change', this.#onLocal);
    this.#releaseStale();
    if (this.#onRemote) this.#remote?.off?.('change', this.#onRemote);
    if (this.#onEditing) this.#remote?.off?.('editing', this.#onEditing);
    this.#detachEdits?.();
    if (this.#onClose) this.#connection.off?.('close', this.#onClose);
    const closing = Array.from(this.#running);
    const canRelease = this.#ownsGrant && this.#remote?.release;
    const isOwner = canRelease ? await this.#mayRelease() : false;
    if (isOwner && this.#connection.active) {
      const { token } = this.#options;
      const options = { timeout: RELEASE_TIMEOUT };
      closing.push(this.#remote.release({ token }, options));
    }
    await Promise.allSettled(closing);
    if (this.#state?.synced !== this.#saved?.synced) this.#isUnsaved = true;
    await this.#keepProgress();
    this.status = 'detached';
    this.#onClosed?.(this);
  }

  async recover(options = {}) {
    const reasons = ['identity', 'reset'];
    if (
      this.status !== 'suspended' ||
      !reasons.includes(this.reason) ||
      options.approve !== true
    ) {
      throw codedError('ETRUST', 'Recovery needs approval');
    }
    const lifetime = this.#internals.signal;
    const signal = anySignal(this.#options.access.signal, lifetime);
    signal.throwIfAborted();
    await this.#track(this.#disclaim(signal));
    this.#state.remote = null;
    this.#state.pull = null;
    this.#state.passed = 0;
    if (options.replica) this.#state.replica = options.replica;
    await this.#track(this.#saveState(signal));
  }
}

class Synchronization {
  #storage = null;
  #session = null;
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

  #opened() {
    const internal = this.#storage[SYNC_STORAGE];
    internal.assertOpen();
    return internal;
  }

  // The acknowledged progress of known replicas, live or absent
  replicas() {
    const internal = this.#opened();
    return internal.progress.list();
  }

  // Drops a replica's entry: retention stops keeping history for it
  forget(key) {
    const internal = this.#opened();
    if (typeof key !== 'string') {
      return Promise.reject(new TypeError('Invalid replica key'));
    }
    return internal.progress.forget(key);
  }

  // Records a pull or a push did not apply, without their content:
  // `{ items, cursor }` by `entity`, `scope`, `source`, `direction`,
  // `cursor` and `limit`
  refused(query = {}) {
    const internal = this.#opened();
    return new RefusedRecords(internal.files).list(query);
  }

  // The record stays as this replica has it, or absent. A dismissed push
  // refusal no longer keeps the record's history from retention
  dismiss(id, direction) {
    const internal = this.#opened();
    if (!isRecordId(id)) {
      return Promise.reject(new TypeError('Invalid record id'));
    }
    if (direction !== 'pull' && direction !== 'push') {
      return Promise.reject(new TypeError('Invalid refusal direction'));
    }
    return new RefusedRecords(internal.files).dismiss(id, direction);
  }

  // Asks the uplink again for what this replica refused, and offers again
  // what the uplink refused
  retry() {
    if (this.#session?.status !== 'active') {
      return Promise.reject(codedError('EDETACHED', 'No active uplink'));
    }
    return this.#session.retry();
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
