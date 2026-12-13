'use strict';

const { codedError } = require('./format.js');
const { checkFolder } = require('./fsi-common.js');

const ROOT_PREFIX = 'globalstorage-';
const OWNER_PROTOCOL = 'globalstorage.owner:2';
const IO_PROTOCOL = 'globalstorage.io:1';
const LEASE_RENEW = 60_000;
const LEASE_EXPIRE = 120_000;
const LEASE_FORMAT = 1;
const LEASE_STORE = 'lease';
const LEASE_KEY = 'lease';
const OWNER_TARGETS = ['service-worker', 'tab'];
const EXECUTOR_CAPACITY = 4;
// Consecutive failures after which an executor leaves the pool; it may
// connect again and start over
const EXECUTOR_FAILURES = 3;
// Timers fire at once beyond 2^31 - 1 ms
const MAX_TIMER_DELAY = 2 ** 31 - 1;
const EXECUTOR_CAPACITY_MAX = 64;
const WAKE_EVENTS = ['pageshow', 'resume', 'online'];
const ownerships = new WeakMap();
const FREE_LEASE = Object.freeze({
  format: LEASE_FORMAT,
  owner: null,
  generation: 0,
  expires: 0,
  target: null,
});

const staleOwner = () =>
  codedError('ESTALE', 'Storage owner changed. Reconnect before retrying.');

const closedOwner = () =>
  codedError('ECLOSED', 'Storage owner connection closed');

const busyRoot = () =>
  codedError('EBUSY', 'Storage ownership transition is queued');

const rootLock = (path) => `globalstorage:${path}:io`;
const ownerLockPrefix = (path) => `globalstorage:${path}:owner:`;
const ownerLock = (path, id) => ownerLockPrefix(path) + id;
const executorLock = (id) => `globalstorage:io:${id}`;
const pageLock = (id) => `globalstorage:page:${id}`;
const leaseDbName = (path) => `${ROOT_PREFIX}${path}:owner`;
const ownerChannelName = (path) => `${OWNER_PROTOCOL}:${path}`;

const ownerEnvelope = (path, fields) => ({
  protocol: OWNER_PROTOCOL,
  name: path,
  ...fields,
});

const isOwnerMessage = (path, data) =>
  data?.protocol === OWNER_PROTOCOL && data.name === path;

const isIoMessage = (data) => data?.protocol === IO_PROTOCOL;

const errorRecord = (error) => ({
  name: typeof error?.name === 'string' ? error.name : 'Error',
  message: typeof error?.message === 'string' ? error.message : `${error}`,
  code: typeof error?.code === 'string' ? error.code : undefined,
});

const errorFrom = ({ name, message, code }) =>
  Object.assign(new Error(message), { name, code });

const sameOwner = (lease, token) =>
  lease.owner === token.owner && lease.generation === token.generation;

// A released lease keeps its generation and names no owner
const isSuperseded = (lease, token) =>
  lease.generation !== token.generation ||
  (lease.owner !== null && lease.owner !== token.owner);

const contextKind = (scope) => {
  if (typeof scope.ServiceWorkerGlobalScope === 'function') {
    return 'service-worker';
  }
  return typeof scope.Window === 'function' ? 'tab' : '';
};

// The web APIs of the calling context, read once when an entry point runs
const platformOf = () => {
  const scope = globalThis;
  const { navigator } = scope;
  const file = scope.FileSystemFileHandle?.prototype;
  return {
    kind: contextKind(scope),
    locks: navigator?.locks ?? null,
    storage: navigator?.storage ?? null,
    indexedDB: scope.indexedDB ?? null,
    serviceWorker: navigator?.serviceWorker ?? null,
    listen: scope.addEventListener?.bind(scope) ?? null,
    unlisten: scope.removeEventListener?.bind(scope) ?? null,
    document: scope.document ?? null,
    isWritable: typeof file?.createWritable === 'function',
    isSync: typeof file?.createSyncAccessHandle === 'function',
  };
};

const leaseOf = (value) => {
  if (value === undefined) return FREE_LEASE;
  const isRecord = typeof value === 'object' && value !== null;
  const isOwner = value?.owner === null || typeof value?.owner === 'string';
  const isTarget =
    value?.target === null || OWNER_TARGETS.includes(value?.target);
  const isGeneration = Number.isSafeInteger(value?.generation);
  const isValid =
    isRecord &&
    value.format === LEASE_FORMAT &&
    isOwner &&
    isTarget &&
    isGeneration &&
    value.generation >= 0 &&
    Number.isFinite(value.expires);
  if (!isValid) {
    throw codedError('ECORRUPT', 'Storage owner lease is malformed');
  }
  return value;
};

const openLeaseDb = (indexedDB, path) =>
  new Promise((resolve, reject) => {
    const request = indexedDB.open(leaseDbName(path), 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore(LEASE_STORE);
    };
    // Deleting or upgrading the store waits for every open connection, as
    // clearing site data does: each one closes when asked
    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => db.close();
      resolve(db);
    };
    request.onerror = () => reject(request.error);
  });

// A closed lease store throws InvalidStateError on its next transaction
const isClosedStore = (error) => error?.name === 'InvalidStateError';

// One transaction reads the lease and writes what update returns: a
// compare-and-set, because a transaction never waits for other work
const updateLease = (db, update) =>
  new Promise((resolve, reject) => {
    const mode = update ? 'readwrite' : 'readonly';
    const transaction = db.transaction(LEASE_STORE, mode);
    const store = transaction.objectStore(LEASE_STORE);
    const request = store.get(LEASE_KEY);
    let result = null;
    request.onsuccess = () => {
      try {
        const lease = leaseOf(request.result);
        const next = update ? update(lease) : null;
        if (next) store.put(next, LEASE_KEY);
        result = { lease, next };
      } catch (error) {
        reject(error);
        transaction.abort();
      }
    };
    transaction.oncomplete = () => resolve(result);
    transaction.onabort = () => {
      reject(transaction.error ?? new Error('Lease transaction aborted'));
    };
  });

const readLease = async (db) => (await updateLease(db, null)).lease;

const renewLease = async (db, token, now) => {
  const extend = (lease) =>
    sameOwner(lease, token) ? { ...lease, expires: now + LEASE_EXPIRE } : null;
  const { lease, next } = await updateLease(db, extend);
  return next ?? lease;
};

const releaseLease = (db, token) => {
  const free = (lease) =>
    sameOwner(lease, token)
      ? { ...FREE_LEASE, generation: lease.generation }
      : null;
  return updateLease(db, free);
};

const isHolding = (lease, live, now) =>
  lease.owner !== null && lease.expires > now && live.has(lease.owner);

const claimLease = async (db, candidate, live) => {
  const { id, target } = candidate;
  const now = Date.now();
  const claim = (lease) => {
    if (isHolding(lease, live, now)) return null;
    const generation = lease.generation + 1;
    const expires = now + LEASE_EXPIRE;
    return { format: LEASE_FORMAT, owner: id, generation, expires, target };
  };
  const { next } = await updateLease(db, claim);
  return next;
};

// Owners whose liveness lock is held. A dead context never takes its lock
// again, so a stale answer only delays a takeover
const liveOwners = async (locks, path) => {
  const prefix = ownerLockPrefix(path);
  const { held = [] } = await locks.query();
  const ids = new Set();
  for (let i = 0; i < held.length; i++) {
    const { name } = held[i];
    if (name?.startsWith(prefix)) ids.add(name.slice(prefix.length));
  }
  return ids;
};

// Web Locks accept an AbortSignal or no signal at all, never null
const exclusiveOptions = (signal) =>
  signal ? { mode: 'exclusive', signal } : { mode: 'exclusive' };

const holdLock = (locks, name, signal) => {
  const granted = Promise.withResolvers();
  const end = Promise.withResolvers();
  const hold = () => {
    granted.resolve();
    return end.promise;
  };
  const options = exclusiveOptions(signal);
  const held = locks.request(name, options, hold);
  held.catch(granted.reject);
  const release = () => {
    end.resolve();
    return held.catch(() => {});
  };
  return { ready: granted.promise, release };
};

const whenAborted = (signal) =>
  new Promise((resolve) => {
    if (signal.aborted) resolve();
    else signal.addEventListener('abort', resolve, { once: true });
  });

// The abort listener goes away with the race, so a long-lived signal passed
// to many boundaries keeps none of them
const raceSignal = async (promise, signal) => {
  if (!signal) return promise;
  signal.throwIfAborted();
  const aborted = Promise.withResolvers();
  const onAbort = () => aborted.reject(signal.reason);
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    return await Promise.race([promise, aborted.promise]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
};

// Holder death counts as a release; expiry and a closed announcement only
// permit another attempt
const waitForHolder = async (context, lease) => {
  const { locks, path, channel, signal } = context;
  const wake = new AbortController();
  const stop = () => wake.abort();
  const untilExpiry = Math.max(0, lease.expires - Date.now()) + 1;
  const delayMs = Math.min(untilExpiry, MAX_TIMER_DELAY);
  const timer = setTimeout(stop, delayMs);
  const onMessage = ({ data }) => {
    const isClosed = isOwnerMessage(path, data) && data.type === 'closed';
    if (isClosed && data.owner === lease.owner) stop();
  };
  channel.addEventListener('message', onMessage);
  signal?.addEventListener('abort', stop, { once: true });
  const options = { mode: 'exclusive', signal: wake.signal };
  const name = ownerLock(path, lease.owner);
  locks.request(name, options, stop).catch(() => {});
  try {
    await whenAborted(wake.signal);
    signal?.throwIfAborted();
  } finally {
    clearTimeout(timer);
    channel.removeEventListener('message', onMessage);
    signal?.removeEventListener('abort', stop);
    stop();
  }
};

class Hold {
  ready = Promise.withResolvers();
  done = Promise.withResolvers();
  controller = new AbortController();
  released = null;
  isHeld = false;
  value = null;
}

// Per context and root: at most one shared hold or pending request on the
// root lock. Nested and concurrent boundaries join the hold and never
// request again, so no context waits for a lock it already holds
const createGate = (options) => {
  const {
    locks,
    name,
    ifAvailable = false,
    validate,
    refresh = null,
  } = options;
  const natives = new Set();
  let hold = null;
  let count = 0;
  let failure = null;
  let quiet = null;
  let lastRelease = null;

  const notify = () => {
    if (count > 0 || hold !== null || quiet === null) return;
    quiet.resolve();
    quiet = null;
  };

  const release = () => {
    if (count > 0 || hold === null) return;
    const current = hold;
    hold = null;
    if (current.isHeld) current.done.resolve();
    else current.controller.abort(closedOwner());
    notify();
  };

  const grant = async (current, lock) => {
    if (lock === null) throw busyRoot();
    if (hold !== current) return;
    current.value = await validate();
    if (hold !== current) return;
    current.isHeld = true;
    current.ready.resolve(current.value);
    await current.done.promise;
  };

  const request = () => {
    const current = new Hold();
    const { signal } = current.controller;
    const mode = 'shared';
    const lockOptions = ifAvailable ? { mode, ifAvailable } : { mode, signal };
    const held = locks.request(name, lockOptions, (lock) =>
      grant(current, lock),
    );
    current.released = held
      .catch((error) => current.ready.reject(error))
      .finally(() => {
        if (hold === current) hold = null;
        notify();
      });
    current.ready.promise.catch(() => {});
    lastRelease = current.released;
    return current;
  };

  const check = () => {
    if (failure !== null) throw failure;
  };

  const leave = () => {
    count--;
    release();
  };

  const enter = async (signal) => {
    check();
    signal?.throwIfAborted();
    count++;
    try {
      hold ??= request();
      const current = hold;
      const isJoin = current.isHeld;
      const value = isJoin
        ? current.value
        : await raceSignal(current.ready.promise, signal);
      check();
      if (isJoin && refresh) await refresh();
      return value;
    } catch (error) {
      leave();
      throw error;
    }
  };

  // A boundary ends only after every native operation started before its
  // task settled, including delegated ones: an abort never ends it early
  const protect = async (task, signal) => {
    await enter(signal);
    try {
      return await task();
    } finally {
      await Promise.allSettled(Array.from(natives));
      leave();
    }
  };

  const native = async (operation, signal) => {
    await enter(signal);
    const pending = (async () => operation())();
    natives.add(pending);
    try {
      return await pending;
    } finally {
      natives.delete(pending);
      leave();
    }
  };

  const fail = (error) => {
    failure ??= error;
    if (hold !== null && !hold.isHeld) hold.ready.reject(failure);
  };

  const whenIdle = async () => {
    if (count > 0 || hold !== null) {
      quiet ??= Promise.withResolvers();
      await quiet.promise;
    }
    await lastRelease;
  };

  return { check, enter, leave, protect, native, fail, whenIdle };
};

const matchesTag = (folder, tag) =>
  folder === tag || folder.startsWith(`${tag}/`);

class Executor {
  constructor(id, port, capacity) {
    this.id = id;
    this.port = port;
    this.capacity = capacity;
    this.jobs = new Map();
    this.watch = new AbortController();
    this.isAlive = true;
    this.failures = 0;
  }
}

const capacityOf = (value) => {
  if (!Number.isSafeInteger(value) || value < 1) return EXECUTOR_CAPACITY;
  return Math.min(value, EXECUTOR_CAPACITY_MAX);
};

// Executors attached to one owner incarnation. Bytes go to them directly;
// their death is learned from their liveness lock
const createExecutors = (context) => {
  const { locks, token, onStale } = context;
  const executors = new Set();
  const byPort = new Map();
  const ports = new Set();
  let sequence = 0;
  let isClosed = false;

  const lose = (executor) => {
    if (!executor.isAlive) return;
    executor.isAlive = false;
    executors.delete(executor);
    byPort.delete(executor.port);
    ports.delete(executor.port);
    executor.watch.abort();
    executor.port.close();
    for (const job of executor.jobs.values()) job.resolve({ outcome: 'lost' });
    executor.jobs.clear();
  };

  // A dropped executor gets no new task and says goodbye once its started
  // tasks settle
  const leaveIdle = (executor) => {
    if (executors.has(executor) || executor.jobs.size > 0) return;
    executor.port.postMessage({ protocol: IO_PROTOCOL, type: 'bye' });
    lose(executor);
  };

  const settle = (executor, data) => {
    const job = executor.jobs.get(data.id);
    if (!job) return;
    executor.jobs.delete(data.id);
    if (data.type === 'done') {
      executor.failures = 0;
      job.resolve({ outcome: 'done' });
    } else {
      const error = errorFrom(data.error ?? {});
      // Any failure leaves the task undone: part writes are positional, so
      // the owner runs it again itself unless the lease names another owner
      const bytes = data.bytes ?? null;
      const outcome = error.code === 'ESTALE' ? 'stale' : 'refused';
      // A queued transition or a closing connection refuses with EBUSY,
      // which says nothing about the executor's health
      if (error.code !== 'EBUSY') executor.failures++;
      if (executor.failures >= EXECUTOR_FAILURES) executors.delete(executor);
      job.resolve({ outcome, bytes });
    }
    leaveIdle(executor);
  };

  const admit = (port, data) => {
    const { executor: id, sync, page = null } = data;
    const isPage = page === null || typeof page === 'string';
    const isValid = typeof id === 'string' && sync === true && isPage;
    if (isClosed || !isValid || byPort.has(port)) {
      ports.delete(port);
      port.close();
      return;
    }
    const executor = new Executor(id, port, capacityOf(data.capacity));
    executors.add(executor);
    byPort.set(port, executor);
    const { owner, generation } = token;
    port.postMessage({
      protocol: IO_PROTOCOL,
      type: 'welcome',
      owner,
      generation,
    });
    const options = { mode: 'exclusive', signal: executor.watch.signal };
    const died = () => lose(executor);
    locks.request(executorLock(id), options, died).catch(() => {});
    // A page hidden into the back/forward cache lets its own lock go, while
    // its frozen worker keeps the executor lock and runs nothing
    if (page !== null) {
      locks.request(pageLock(page), options, died).catch(() => {});
    }
  };

  const attach = (port) => {
    if (isClosed) return void port.close();
    ports.add(port);
    port.onmessage = ({ data }) => {
      if (!isIoMessage(data)) return;
      if (data.type === 'hello') return void admit(port, data);
      const executor = byPort.get(port);
      if (!executor) return;
      if (data.type === 'bye') lose(executor);
      else settle(executor, data);
    };
  };

  const pick = () => {
    let best = null;
    for (const executor of executors) {
      if (executor.jobs.size >= executor.capacity) continue;
      if (best === null || executor.jobs.size < best.jobs.size) best = executor;
    }
    return best;
  };

  // Resolves false when the owner must run the task itself. A lost task
  // returns no bytes: the caller fails it if the bytes it sent were its own
  const delegate = async (task) => {
    const executor = pick();
    if (executor === null) return false;
    sequence++;
    const id = sequence;
    const { folder, body, parts, bytes, isTransfer } = task;
    const { owner, generation } = token;
    const message = {
      protocol: IO_PROTOCOL,
      type: 'run',
      id,
      token: { owner, generation },
      op: 'parts',
      folder,
      body,
      parts,
      bytes,
    };
    const transfer = bytes && isTransfer ? [bytes.buffer] : [];
    const job = Promise.withResolvers();
    executor.jobs.set(id, job);
    try {
      executor.port.postMessage(message, transfer);
    } catch (error) {
      executor.jobs.delete(id);
      throw error;
    }
    const result = await job.promise;
    if (result.outcome === 'done') return true;
    if (result.outcome === 'stale') {
      const isStale = await onStale();
      if (isStale) throw staleOwner();
    }
    if (result.bytes) task.bytes = result.bytes;
    return false;
  };

  const broadcast = (message) => {
    for (const executor of executors) executor.port.postMessage(message);
  };

  const close = () => {
    isClosed = true;
    const bye = { protocol: IO_PROTOCOL, type: 'bye' };
    for (const executor of Array.from(executors)) {
      executor.port.postMessage(bye);
      lose(executor);
    }
    for (const port of ports) port.close();
    ports.clear();
  };

  const has = () => executors.size > 0;

  return { attach, delegate, broadcast, close, has };
};

// The incarnation after a successful claim: renewal, replacement, release,
// executors, invalidation and the gate every protected operation enters
class Ownership {
  constructor(context) {
    const { path, target, token, platform, db, channel, liveness } = context;
    const { locks } = platform;
    this.path = path;
    this.target = target;
    this.token = token;
    this.platform = platform;
    this.db = db;
    this.channel = channel;
    this.liveness = liveness;
    this.lifetime = new AbortController();
    this.tags = new Set();
    this.delegable = new Set();
    this.renewedAt = Date.now();
    this.isReplaced = false;
    this.closing = null;
    this.gate = createGate({
      locks,
      name: rootLock(path),
      validate: () => this.validate(),
      refresh: () => this.refresh(),
    });
    const onStale = () => this.confirmStale();
    this.executors = createExecutors({ locks, token, onStale });
    this.revalidate = () => {
      if (this.closing === null && !this.isReplaced) {
        this.renew().catch(() => {});
      }
    };
    this.onVisible = () => {
      if (platform.document?.visibilityState === 'visible') this.revalidate();
    };
    this.onMessage = ({ data }) => this.receive(data);
    this.timer = setInterval(this.revalidate, LEASE_RENEW);
    this.view = Object.freeze({
      id: token.owner,
      generation: token.generation,
      target,
      signal: this.lifetime.signal,
      check: () => this.gate.check(),
      invalidate: (tag) => this.invalidate(tag),
      restore: (tag) => this.restore(tag),
      isCurrent: () => this.isCurrent(),
    });
    // Without its lease store an owner cannot prove its claim: a store
    // closed for deletion or by the browser ends the incarnation
    const lose = () => this.replace();
    db.onversionchange = () => {
      db.close();
      lose();
    };
    db.onclose = lose;
    channel.addEventListener('message', this.onMessage);
    this.watchWake(true);
    this.announce({ type: 'owner', ...token, target });
  }

  announce(fields) {
    try {
      this.channel.postMessage(ownerEnvelope(this.path, fields));
    } catch {
      // The channel closes with the incarnation
    }
  }

  // A tab owner hands the root to a service worker that asks for it. Another
  // owner's announcement makes this one revalidate now, not at its next
  // boundary, so its signal aborts promptly
  receive(data) {
    if (!isOwnerMessage(this.path, data)) return;
    const isMine = data.owner === this.token.owner;
    if (data.type === 'owner' && !isMine) this.revalidate();
    const isYield = data.type === 'yield' && this.target === 'tab';
    // A failed close stays on the promise files.close() returns
    if (isYield && isMine) this.close(staleOwner()).catch(() => {});
  }

  watchWake(isOn) {
    if (this.target !== 'tab') return;
    const { platform } = this;
    const method = isOn ? platform.listen : platform.unlisten;
    const documentMethod = isOn ? 'addEventListener' : 'removeEventListener';
    for (let i = 0; i < WAKE_EVENTS.length; i++) {
      method?.(WAKE_EVENTS[i], this.revalidate);
    }
    platform.document?.[documentMethod]?.('visibilitychange', this.onVisible);
  }

  // A lease read on a closed store fails closed, as a replacement does
  async lease(operation) {
    try {
      return await operation(this.db);
    } catch (error) {
      if (!isClosedStore(error)) throw error;
      this.replace();
      throw staleOwner();
    }
  }

  async renew() {
    const now = Date.now();
    const renew = (db) => renewLease(db, this.token, now);
    const lease = await this.lease(renew);
    if (!sameOwner(lease, this.token)) {
      this.replace();
      throw staleOwner();
    }
    this.renewedAt = now;
  }

  async validate() {
    const isDue = Date.now() - this.renewedAt >= LEASE_RENEW;
    if (isDue) {
      await this.renew();
      return;
    }
    const lease = await this.lease(readLease);
    if (sameOwner(lease, this.token)) return;
    this.replace();
    throw staleOwner();
  }

  // An executor's ESTALE is a report, not proof. The owner waits for the
  // reply inside its own boundary, so it reads the lease under its hold
  async confirmStale() {
    const lease = await this.lease(readLease);
    if (sameOwner(lease, this.token)) return false;
    this.replace();
    return true;
  }

  // Reads the lease, which also works while closing: an owner may not have
  // heard of its successor yet, and learns of it here
  async isCurrent() {
    if (this.isReplaced) return false;
    try {
      const lease = await readLease(this.db);
      if (!isSuperseded(lease, this.token)) return true;
    } catch (error) {
      if (!isClosedStore(error)) throw error;
    }
    this.replace();
    return false;
  }

  async refresh() {
    if (Date.now() - this.renewedAt >= LEASE_RENEW) await this.renew();
  }

  stop() {
    clearInterval(this.timer);
    this.watchWake(false);
    this.channel.removeEventListener('message', this.onMessage);
  }

  replace() {
    if (this.isReplaced || this.closing !== null) return;
    this.isReplaced = true;
    const error = staleOwner();
    this.gate.fail(error);
    this.lifetime.abort(error);
    this.stop();
  }

  async finish(reason) {
    const { gate, lifetime, db, token } = this;
    gate.fail(reason);
    if (!lifetime.signal.aborted) lifetime.abort(reason);
    this.stop();
    await gate.whenIdle();
    this.executors.close();
    const isReleased = !this.isReplaced;
    if (isReleased) await releaseLease(db, token).catch(() => {});
    await this.liveness.release();
    if (isReleased) this.announce({ type: 'closed', ...token });
    this.channel.close();
    db.close();
  }

  // New boundaries are refused at once; finish starts after closing is set,
  // so an abort listener that calls close again gets the same promise
  close(reason = closedOwner()) {
    if (this.closing === null) {
      this.gate.fail(reason);
      this.closing = Promise.resolve().then(() => this.finish(reason));
    }
    return this.closing;
  }

  async runDelegable(folder, operation) {
    for (const tag of this.tags) {
      if (matchesTag(folder, tag)) {
        throw codedError('EBUSY', `Delegated I/O is invalidated: ${tag}`);
      }
    }
    const entry = { folder, pending: operation() };
    this.delegable.add(entry);
    try {
      return await entry.pending;
    } finally {
      this.delegable.delete(entry);
    }
  }

  async invalidate(tag) {
    this.gate.check();
    this.tags.add(checkFolder(tag));
    const started = [];
    for (const entry of this.delegable) {
      if (matchesTag(entry.folder, tag)) started.push(entry.pending);
    }
    await Promise.allSettled(started);
    const message = { protocol: IO_PROTOCOL, type: 'invalidate', tag };
    this.executors.broadcast(message);
    this.announce({ type: 'invalidate', tag });
  }

  restore(tag) {
    this.gate.check();
    this.tags.delete(checkFolder(tag));
  }

  attach(port) {
    this.executors.attach(port);
  }

  delegate(task) {
    return this.executors.delegate(task);
  }

  hasExecutors() {
    return this.executors.has();
  }
}

const checkPlatform = (platform, target) => {
  const kind = platform.kind;
  if (kind !== 'service-worker' && kind !== 'tab') {
    throw new TypeError('Storage owners run in a service worker or a window');
  }
  if (target !== kind) throw new TypeError(`Storage owner target is ${kind}`);
  const hasApis = platform.locks && platform.indexedDB && platform.storage;
  if (!hasApis || !platform.isWritable) {
    throw codedError('EUNAVAILABLE', 'Storage owner has no native write path');
  }
};

const claimRoot = async (context, id) => {
  const { locks, path, db, target, signal } = context;
  const options = exclusiveOptions(signal);
  const claim = async () => {
    const live = await liveOwners(locks, path);
    return claimLease(db, { id, target }, live);
  };
  return locks.request(rootLock(path), options, claim);
};

// One look at the root: the claimed lease, or null to look again
const contend = async (context, id) => {
  const { locks, path, target, channel } = context;
  const lease = await readLease(context.db);
  const live = await liveOwners(locks, path);
  if (!isHolding(lease, live, Date.now())) return claimRoot(context, id);
  const isPreferred = target === 'service-worker' && lease.target === 'tab';
  if (isPreferred) {
    const owner = lease.owner;
    channel.postMessage(ownerEnvelope(path, { type: 'yield', owner }));
  }
  await waitForHolder(context, lease);
  return null;
};

// A contender takes the root lock exclusively, so the generation changes
// only after every protected operation of any earlier generation settled.
// A lease store deleted while it waits is opened again, empty, and the
// contender claims the root from it like any free one
const acquireOwnership = async (path, options, platform) => {
  const { signal } = options;
  const target = options.target ?? platform.kind;
  checkPlatform(platform, target);
  const { locks } = platform;
  const db = await openLeaseDb(platform.indexedDB, path);
  const channel = new BroadcastChannel(ownerChannelName(path));
  const id = crypto.randomUUID();
  const liveness = holdLock(locks, ownerLock(path, id), signal);
  const context = { locks, path, db, target, signal, channel };
  try {
    await liveness.ready;
    for (;;) {
      signal?.throwIfAborted();
      let claimed = null;
      try {
        claimed = await contend(context, id);
      } catch (error) {
        if (!isClosedStore(error)) throw error;
        context.db = await openLeaseDb(platform.indexedDB, path);
        continue;
      }
      if (claimed === null) continue;
      const token = { owner: id, generation: claimed.generation };
      const owned = { path, target, token, platform, channel, liveness };
      const ownership = new Ownership({ ...owned, db: context.db });
      ownerships.set(ownership.view, ownership);
      return ownership;
    }
  } catch (error) {
    await liveness.release();
    channel.close();
    context.db.close();
    throw error;
  }
};

const ownershipOf = (view) => ownerships.get(view) ?? null;

module.exports = {
  ROOT_PREFIX,
  OWNER_PROTOCOL,
  IO_PROTOCOL,
  LEASE_RENEW,
  LEASE_EXPIRE,
  EXECUTOR_CAPACITY,
  EXECUTOR_FAILURES,
  staleOwner,
  closedOwner,
  rootLock,
  ownerLock,
  executorLock,
  pageLock,
  leaseDbName,
  ownerChannelName,
  ownerEnvelope,
  isOwnerMessage,
  isIoMessage,
  errorRecord,
  errorFrom,
  sameOwner,
  platformOf,
  openLeaseDb,
  isClosedStore,
  readLease,
  holdLock,
  createGate,
  acquireOwnership,
  ownershipOf,
};
