'use strict';

const { codedError } = require('./format.js');
const { binaryReference, binaryIdentity } = require('./binary.js');
const { isUuid, isRecordId, isDigest } = require('./format.js');
const { digest, isNatural, isPlainObject } = require('./format.js');
const { untilAborted, combinedSignal, canonical } = require('./format.js');
const { readJsonState, writeJsonState } = require('./fsi-common.js');
const { cryptoBase64Url } = require('./crypto.js');
const { isConflicted } = require('./records.js');
const { RefusedRecords } = require('./conflicts.js');
const { retryUnlocked } = require('./keys.js');
const { accessDenied } = require('./permissions.js');
const {
  compareAnchor,
  hashCheckpoint,
  verifyReceipt,
} = require('./checkpoints.js');
const {
  SYNC_STORAGE,
  SYNC_UNIT,
  REMOTE_STATUS,
  REFUSALS,
  anchorResource,
} = require('./sync-common.js');
const {
  binaryGrant,
  decodeMessage,
  encodeMessage,
  keyedSignal,
  lanePrefix,
  localBinaryRef,
  missingRanges,
  transfer,
  transferPlan,
  withTransfer,
} = require('./sync-transfer.js');
const {
  checkPage,
  checkSelection,
  exportPage,
  readRevisionNodes,
  isStaleOffer,
  selectionMatcher,
} = require('./sync-export.js');
const { importPage } = require('./sync-import.js');
const { registerStorage } = require('./sync-routes.js');

const SYNC_FOLDER = 'sync';
// A transfer is bounded by its signal, not by a timer
const NO_TIMEOUT = { timeout: 0 };
const RELEASE_TIMEOUT = 2000;
// Failed cycles in a row a drain runs again for changes made meanwhile
const DRAIN_FAILURES = 8;
// Refused records asked for again in one selection
const RETRY_IDS = 256;
// Remote calls with an effect: a replaced owner dispatches none of them
const MUTATING_CALLS = new Set([
  'importPage',
  'editing',
  'anchor',
  'invokeContract',
  'prepare',
  'writeRanges',
  'finish',
]);

// Client role: a session over one Metacom connection

const peerFile = async (name) =>
  `${(await digest('gs:index:1', name)).slice(0, 40)}.json`;

// An inventory scan continues with a sealed cursor, a journal with a position
const isScanCursor = (cursor) => Object.hasOwn(cursor ?? {}, 'continuation');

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
  #isDirty = false;
  #stale = null;
  #refused = null;
  // The session that refused a record: a name to show, a key to match
  #origin = null;
  // A new session asks again for what it refused, and offers again what
  // the uplink refused: a grant, the schema or a clock may have changed
  #retries = new Set(['pull', 'push']);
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

  async #loadState() {
    const name = this.#options.peer ?? this.#connection.url ?? 'uplink';
    this.#file = await peerFile([
      String(name),
      this.#selection,
      this.#options.policyId ?? null,
    ]);
    this.#origin = { peer: String(name), source: this.#uplinkKey };
    const stored = await readJsonState(this.#files, SYNC_FOLDER, this.#file);
    this.#state = stored ?? {
      replica: '',
      pull: null,
      push: null,
      anchor: null,
    };
  }

  async #saveState(signal) {
    const files = this.#files;
    const state = this.#state;
    const save = () =>
      writeJsonState(files, SYNC_FOLDER, this.#file, state, { signal });
    await files.protect(save, { signal });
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
    this.status = 'active';
    this.#listen();
    this.#attachEdits();
    if (this.#options.mode !== 'manual') await this.run();
    return this;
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
    const combined = combinedSignal(this.signal, signal);
    const { key, token } = this.#options;
    const tag = [this.#unit, 'editing', token];
    const envelope = await encodeMessage(key, [...tag, 'request'], request);
    const call = this.#call('editing', { envelope }, combined);
    const reply = await call.catch((error) => {
      if (error?.code !== REMOTE_STATUS.ENOTFOUND) throw error;
      throw codedError('ENOTFOUND', 'Edit session not found');
    });
    return decodeMessage(key, [...tag, 'reply'], reply);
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
    const since = this.#state.anchor ?? null;
    return this.#trust(await this.#call('boundary', { since }));
  }

  // Reconcile + manual recovery (plan 14.2): reset is not deletion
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
      if (trusted !== true) return 'unverified';
    }
    if (state.anchor && boundary.anchor) {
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
    if (state.anchor && !boundary.anchor) return 'unverified';
    this.signal.throwIfAborted();
    if (reset) {
      if (!verify) return 'identity';
      if (this.#options.allowReset === false) return 'reset';
      state.pull = null;
      state.push = null;
      await this.#resetProgress();
      this.#internals.emit('reset', { replica: boundary.replica });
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
    this.run().catch((error) => this.#internals.emit('error', error));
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
      try {
        do {
          this.#isDirty = false;
          try {
            await this.#unlocked(() => this.#cycle());
            failures = 0;
          } catch (error) {
            const isActive = this.status === 'active';
            failures++;
            if (!this.#isDirty || !isActive || failures === DRAIN_FAILURES) {
              throw error;
            }
            this.#internals.emit('error', error);
          }
        } while (this.#isDirty && this.status === 'active');
      } finally {
        this.#cycleTask = null;
      }
    };
    this.#cycleTask = this.#track(drain());
    return this.#cycleTask;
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
    await this.#saveState(this.signal);
    await this.#recovered();
  }

  // A replica away longer than `absence`, or whose pull cursor fell behind
  // the remote journal, is stale (D11.4). It recovers by the normal cycle,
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
  // the uplink's progress: records past it are unsent and stay unsettled
  async #ackPush(cursor) {
    if (!isUuid(cursor?.epoch) || !Number.isSafeInteger(cursor.seq)) return;
    const internals = this.#internals;
    const { replica } = this.#state;
    try {
      await internals.progress.ack(
        this.#uplinkKey,
        'uplink',
        replica,
        cursor.seq,
      );
    } catch (error) {
      internals.emit('error', error);
    }
  }

  // A remote reset or an approved recovery pushes everything again
  async #resetProgress() {
    const internals = this.#internals;
    try {
      await internals.progress.reset(this.#uplinkKey);
    } catch (error) {
      internals.emit('error', error);
    }
  }

  async #revisionNodes(offer, cursor, request) {
    const { key, token } = this.#options;
    const unit = this.#unit;
    const envelope = await encodeMessage(
      key,
      [unit, 'revision-request', token],
      { offer, cursor, ...request },
    );
    const result = await this.#call('revisionNodes', { envelope });
    return decodeMessage(key, [unit, 'revision-response', token], result);
  }

  async #pullPage(cursor, selection) {
    const { key, token, access } = this.#options;
    const snapshots = access.needsData;
    const params = { cursor, selection, snapshots };
    const encoded = await this.#call('exportPage', params);
    return decodeMessage(key, [this.#unit, 'pull', token], encoded);
  }

  async #refuse(record, error, direction) {
    const origin = { ...this.#origin, direction };
    const entry = await this.#refused.save(record, error, origin);
    this.#internals.emit('refused', entry);
    return entry;
  }

  // A refused record is listed and the page goes on; a listed one that
  // passes leaves the list. A delta joins only onto the state it follows,
  // so a listed record that comes as one is asked for again whole. A stale
  // replica's conflicts are marked as such (D11.4, D11.9)
  async #applyPage(records, selection, refused = new Set()) {
    const ids = records.map((record) => record?.id).filter(isRecordId);
    const listed = await this.#refused.listed(ids, 'pull');
    const isPartial = (record) =>
      record?.kind === 'delta' && listed.has(record.id);
    const refuse = async (record, error) => {
      const entry = await this.#refuse(record, error, 'pull');
      refused.add(entry.id);
    };
    await importPage(
      this.#storage,
      records.filter((r) => !isPartial(r)),
      {
        access: this.#options.access,
        selection,
        signal: this.signal,
        revisionNodes: (...args) => this.#revisionNodes(...args),
        recovery: this.#stale !== null,
        refuse,
      },
    );
    const whole = [];
    for (const record of records) {
      if (!listed.has(record?.id)) continue;
      if (isPartial(record)) {
        whole.push(record.id);
      } else if (!refused.has(record.id)) {
        await this.#refused.remove(record.id, 'pull');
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
      if (!page.more) return;
      await this.#saveState(this.signal);
    } while (!this.signal.aborted);
    this.signal.throwIfAborted();
  }

  // The records this session refused in one direction, by id. An entry
  // leaves the list when its record passes now or is no longer offered
  async #retry(direction, again) {
    const { source } = this.#origin;
    const query = { source, direction, limit: RETRY_IDS };
    do {
      const page = await this.#refused.list(query);
      const ids = page.items.map((entry) => entry.id);
      if (ids.length > 0) await again(ids);
      query.cursor = page.cursor;
    } while (query.cursor !== null);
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
    const gone = ids.filter((id) => !refused.has(id));
    await this.#refused.removeMany(gone, 'pull');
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
    const gone = ids.filter((id) => !offered.has(id));
    await this.#refused.removeMany(gone, 'push');
  }

  // Asks again for what this session refused, offers again what the
  // uplink refused, then synchronizes
  retry() {
    this.#retries.add('pull');
    this.#retries.add('push');
    return this.run();
  }

  // The page's key session is checked after the transport encryption,
  // which yields, so a lock during it sends nothing
  async #sendPage(message, check = () => {}) {
    const { key, token } = this.#options;
    const unit = this.#unit;
    const envelope = await encodeMessage(key, [unit, 'push', token], message);
    check();
    const response = await this.#call('importPage', { envelope });
    const { ack, progress, refused } = await decodeMessage(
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
    return { progress, refused };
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
      if (isPassed) await this.#refused.remove(id, 'push');
    }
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
      await this.#refused.remove(offer.id, 'push');
    }
    return true;
  }

  // A delta joins only onto the state it follows: a record the uplink
  // refused before is sent again whole
  async #pushPage(page) {
    const { access } = this.#options;
    const check = () => checkPage(page);
    const ids = page.records.map((record) => record.id);
    const listed = await this.#refused.listed(ids, 'push');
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
      } else if (record.kind === 'revisions') {
        await send();
        const isPushed = await this.#pushRevisions(record, access, listed);
        if (!isPushed) this.#isDirty = true;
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
      this.#state.push = page.cursor;
      await this.#ackPush(page.cursor);
      if (!page.more) return;
      await this.#saveState(this.signal);
    } while (!this.signal.aborted);
    this.signal.throwIfAborted();
  }

  async confirmed(meta) {
    const { id, revision } = meta;
    if (!isRecordId(id) || !isDigest(revision) || !this.#selects(meta)) {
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
    await storage.seal(Date.now(), { signal: this.signal });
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
    // The pending commitment is written before the call, so a new owner's
    // retry sends the same one; its results are written in one boundary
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
      const deliver = async () => {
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
      };
      await files.protect(deliver, { signal });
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
    const signal = combinedSignal(this.signal, options.signal);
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
          return this.#call('writeRanges', params, signal, NO_TIMEOUT);
        };
        await transfer(stream, plan, lane, keyed, request);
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
      if (verified !== true) {
        throw accessDenied();
      }
    }
    const lifetime = this.#internals.signal;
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
    await this.#resetProgress();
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

  // The acknowledged progress of known replicas, live or absent (D11.3)
  replicas() {
    const internal = this.#storage[SYNC_STORAGE];
    internal.assertOpen();
    return internal.progress.list();
  }

  // Drops a replica's entry: retention stops keeping history for it
  forget(key) {
    const internal = this.#storage[SYNC_STORAGE];
    internal.assertOpen();
    if (typeof key !== 'string') {
      return Promise.reject(new TypeError('Invalid replica key'));
    }
    return internal.progress.forget(key);
  }

  // Records a pull or a push did not apply, without their content:
  // `{ items, cursor }` by `entity`, `scope`, `source`, `direction`,
  // `cursor` and `limit`
  refused(query = {}) {
    const internal = this.#storage[SYNC_STORAGE];
    internal.assertOpen();
    return new RefusedRecords(internal.files).list(query);
  }

  // The record stays as this replica has it, or absent. A dismissed push
  // refusal no longer keeps the record's history from retention
  dismiss(id, direction) {
    const internal = this.#storage[SYNC_STORAGE];
    internal.assertOpen();
    if (!isRecordId(id)) {
      return Promise.reject(new TypeError('Invalid record id'));
    }
    if (direction !== 'pull' && direction !== 'push') {
      return Promise.reject(new TypeError('Invalid refusal direction'));
    }
    return new RefusedRecords(internal.files).remove(id, direction);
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
