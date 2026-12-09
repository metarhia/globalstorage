'use strict';

const { codedError, isSegment, trimOldest } = require('./format.js');
const { checkFolder, checkName } = require('./fsi-common.js');
const { ROOT_PREFIX, IO_PROTOCOL } = require('./ownership.js');
const {
  EXECUTOR_CAPACITY,
  staleOwner,
  closedOwner,
} = require('./ownership.js');
const { rootLock, executorLock, ownerChannelName } = require('./ownership.js');
const { pageLock } = require('./ownership.js');
const {
  ownerEnvelope,
  isOwnerMessage,
  isIoMessage,
} = require('./ownership.js');
const { errorRecord, errorFrom, sameOwner } = require('./ownership.js');
const { platformOf, openLeaseDb, readLease } = require('./ownership.js');
const { isClosedStore } = require('./ownership.js');
const { holdLock, createGate, ownershipOf } = require('./ownership.js');
const { openOwnerFiles } = require('./fsi-browser.js');

const OWNER_DISCOVERY_TIMEOUT = 5000;
const OWNER_REQUEST_TIMEOUT = 60_000;
const IO_FOLDER_CACHE = 1024;

const retiringIo = () =>
  codedError('EBUSY', 'Storage I/O connection is closing');

const missingPart = (cause) =>
  codedError('EBUSY', 'Binary part was removed', { cause });

const canceledRequest = () =>
  codedError('ECANCELED', 'Storage owner request canceled');

const checkOwnerTarget = (name, target) => {
  if (!isSegment(name)) throw new TypeError('Invalid storage name');
  if (target !== 'service-worker' && target !== 'tab') {
    throw new TypeError('Invalid storage owner target');
  }
};

const checkExecutors = (executors, target) => {
  if (executors === undefined) return;
  if (target !== 'tab') {
    throw new TypeError('Only a tab owner creates its own executors');
  }
  const { worker, count = 1 } = executors;
  if (typeof worker !== 'function') {
    throw new TypeError('Storage executors need a worker factory');
  }
  if (!Number.isSafeInteger(count) || count < 1) {
    throw new RangeError('Invalid storage executor count');
  }
};

const connectMessage = (path, page, client) => ({
  protocol: IO_PROTOCOL,
  type: 'connect',
  path,
  page,
  client,
});

const detachMessage = (path) => ({
  protocol: IO_PROTOCOL,
  type: 'detach',
  path,
});

// A tab owner cannot receive ports from other tabs, so it starts its own
const spawnExecutors = (path, view, executors) => {
  const { worker: create, count = 1 } = executors;
  const ownership = ownershipOf(view);
  const workers = [];
  try {
    for (let i = 0; i < count; i++) {
      const worker = create();
      workers.push(worker);
      const { port1, port2 } = new MessageChannel();
      // Executors of a tab owner live and freeze with its page
      worker.postMessage(connectMessage(path, null, null), [port1]);
      ownership.attach(port2);
    }
    return workers;
  } catch (error) {
    for (const worker of workers) worker.terminate();
    throw error;
  }
};

// Sync access writes in place, like the Node backend: receipts confirm bytes
// only after they are written, so a torn write is never confirmed. The
// handle locks the file, so no other writer comes between check and write
const syncAccess = async (handle, task, check) => {
  const access = await handle.createSyncAccessHandle();
  try {
    await check();
    const { bytes, position, size } = task;
    if (bytes && access.write(bytes, { at: position }) !== bytes.byteLength) {
      throw codedError('ECORRUPT', 'Binary part write is incomplete');
    }
    if (size !== undefined) access.truncate(size);
    access.flush();
  } finally {
    access.close();
  }
};

// A page frozen in the back/forward cache keeps the locks of its worker
// while it runs nothing. So the page holds a lock of its own for the
// connections it makes and lets it go when it is hidden: the owner takes
// their tasks back, and the worker writes nothing more for them. A page
// shown again connects under a new lock
const attachIo = (path, worker, signal, platform) => {
  const { serviceWorker: container, locks, document } = platform;
  const channel = new BroadcastChannel(ownerChannelName(path));
  let isAttached = true;
  let isHidden = false;
  let page = null;
  const pageOf = () => {
    if (page === null) {
      const id = crypto.randomUUID();
      const hold = holdLock(locks, pageLock(id));
      page = { id, hold, client: null };
    }
    return page;
  };
  // The worker counts only this page's own grant of the lock
  const clientOf = async (current) => {
    if (current.client !== null) return current.client;
    await current.hold.ready;
    const name = pageLock(current.id);
    const { held = [] } = await locks.query();
    const grant = held.find((lock) => lock.name === name);
    current.client =
      typeof grant?.clientId === 'string' ? grant.clientId : null;
    return current.client;
  };
  const release = () => {
    page?.hold.release();
    page = null;
  };
  const connect = async () => {
    if (!isAttached || isHidden || !container.controller) return;
    const current = pageOf();
    const client = await clientOf(current);
    const { controller } = container;
    if (page !== current || !controller || client === null) return;
    const { port1, port2 } = new MessageChannel();
    worker.postMessage(connectMessage(path, current.id, client), [port1]);
    controller.postMessage(ownerEnvelope(path, { type: 'attach' }), [port2]);
  };
  const reconnect = () => {
    connect().catch(() => {});
  };
  const onMessage = ({ data }) => {
    if (!isOwnerMessage(path, data) || data.type !== 'owner') return;
    if (data.target === 'service-worker') reconnect();
  };
  // Freezing a page without the cache hides it the same way
  const hide = () => {
    if (!isAttached || isHidden) return;
    isHidden = true;
    release();
    worker.postMessage(detachMessage(path));
  };
  const show = () => {
    if (!isAttached || !isHidden) return;
    isHidden = false;
    reconnect();
  };
  const onPageHide = ({ persisted }) => {
    if (persisted) hide();
  };
  const onPageShow = ({ persisted }) => {
    if (persisted) show();
  };
  const watchPage = (isOn) => {
    const method = isOn ? platform.listen : platform.unlisten;
    const documentMethod = isOn ? 'addEventListener' : 'removeEventListener';
    method?.('pagehide', onPageHide);
    method?.('pageshow', onPageShow);
    document?.[documentMethod]?.('freeze', hide);
    document?.[documentMethod]?.('resume', show);
  };
  const detach = () => {
    if (!isAttached) return;
    isAttached = false;
    release();
    channel.removeEventListener('message', onMessage);
    channel.close();
    container.removeEventListener('controllerchange', reconnect);
    watchPage(false);
    signal?.removeEventListener('abort', detach);
    worker.postMessage(detachMessage(path));
  };
  channel.addEventListener('message', onMessage);
  container.addEventListener('controllerchange', reconnect);
  watchPage(true);
  signal?.addEventListener('abort', detach, { once: true });
  reconnect();
  return { detach };
};

// A page gives a Dedicated Worker it created to the service worker owner of
// a root, and again whenever a new owner announces itself
const attachStorageIo = (path, worker, options = {}) => {
  if (!isSegment(path)) throw new TypeError('Invalid storage name');
  if (typeof worker?.postMessage !== 'function') {
    throw new TypeError('Storage I/O needs a worker');
  }
  const { signal } = options;
  signal?.throwIfAborted();
  const platform = platformOf();
  if (!platform.serviceWorker) {
    throw codedError('ENOTCONN', 'Service workers are unavailable');
  }
  if (!platform.locks) {
    throw codedError('EUNAVAILABLE', 'Web Locks are unavailable');
  }
  return attachIo(path, worker, signal, platform);
};

class OwnerHost {
  constructor(path, handlers, options, platform) {
    const { openOwner, dispatch } = handlers;
    const { target, executors } = options;
    const isTab = target === 'tab';
    this.path = path;
    this.openOwner = openOwner;
    this.dispatch = dispatch;
    this.target = target;
    this.executors = executors ?? null;
    this.platform = platform;
    this.channel = isTab ? new BroadcastChannel(ownerChannelName(path)) : null;
    this.lifetime = new AbortController();
    this.active = new Map();
    this.opening = null;
    this.current = null;
    this.closing = null;
    this.receive = (event) => this.onMessage(event);
    if (isTab) this.channel.addEventListener('message', this.receive);
    else platform.listen('message', this.receive);
    // The designated tab contends at once; a service worker opens on demand
    if (isTab) this.start().catch(() => {});
  }

  async open() {
    const { path, target, platform } = this;
    const options = { target, signal: this.lifetime.signal };
    const files = await openOwnerFiles(path, options, platform);
    const view = files.owner;
    let value = null;
    try {
      const { signal, generation } = view;
      value = await this.openOwner({ files, signal, generation });
      const { executors } = this;
      const workers = executors ? spawnExecutors(path, view, executors) : [];
      return { files, value, view, workers };
    } catch (error) {
      await Promise.allSettled([value?.close()]);
      await files.close();
      throw error;
    }
  }

  async begin() {
    try {
      const opened = await this.open();
      this.current = opened;
      const { signal } = opened.view;
      // A failed close stays on the promise close() returns to the app
      const end = () => {
        this.close(signal.reason).catch(() => {});
      };
      if (signal.aborted) end();
      else signal.addEventListener('abort', end, { once: true });
      return opened;
    } catch (error) {
      this.opening = null;
      throw error;
    }
  }

  start() {
    if (this.closing !== null) return Promise.reject(closedOwner());
    this.opening ??= this.begin();
    return this.opening;
  }

  cancel(id) {
    this.active.get(id)?.controller.abort(canceledRequest());
  }

  async run(message, port, controller) {
    const { id, type, command, input } = message;
    const reply = (result, transfer = []) => {
      const output = ownerEnvelope(this.path, { id, ...result });
      if (port) port.postMessage(output, transfer);
      else this.channel.postMessage(output);
    };
    try {
      // A new incarnation never matches a request for an earlier one
      const isRequest = type === 'request';
      if (port && isRequest && this.current === null) throw staleOwner();
      const { value: owner, view } = await this.start();
      const signal = AbortSignal.any([controller.signal, view.signal]);
      signal.throwIfAborted();
      const { generation } = view;
      const isCurrent =
        message.owner === view.id && message.generation === generation;
      if (isRequest && !isCurrent) throw staleOwner();
      if (!isRequest) return void reply({ owner: view.id, generation });
      const transfer = [];
      const context = { signal, transfer };
      const value = await this.dispatch(owner, command, input, context);
      signal.throwIfAborted();
      if (!port && transfer.length > 0) {
        throw new TypeError('Storage owner transfer requires a service worker');
      }
      reply({ value }, transfer);
    } catch (error) {
      reply({ error: errorRecord(error) });
    }
  }

  async track(message, port) {
    const { id } = message;
    const controller = new AbortController();
    if (port) {
      port.onmessage = ({ data }) => {
        if (data === 'cancel') this.cancel(id);
      };
    }
    const job = this.run(message, port, controller);
    this.active.set(id, { controller, job });
    try {
      await job;
    } finally {
      this.active.delete(id);
      port?.close();
    }
  }

  async attach(port) {
    try {
      const { view } = await this.start();
      ownershipOf(view).attach(port);
    } catch {
      port.close();
    }
  }

  // A port that arrives while the owner closes is answered and closed
  refuse(message, port) {
    if (!port) return;
    if (typeof message.id === 'string') {
      const error = errorRecord(closedOwner());
      port.postMessage(ownerEnvelope(this.path, { id: message.id, error }));
    }
    port.close();
  }

  onMessage(event) {
    const message = event.data;
    if (!isOwnerMessage(this.path, message)) return;
    const port = event.ports?.[0] ?? null;
    if (this.closing !== null) return void this.refuse(message, port);
    const { channel } = this;
    const isExtendable = typeof event.waitUntil === 'function';
    if (!channel && (!port || !isExtendable)) return;
    if (message.type === 'attach') {
      if (!channel) event.waitUntil(this.attach(port));
      return;
    }
    const { id, type, command } = message;
    if (typeof id !== 'string') return;
    if (channel && type === 'cancel') {
      if (message.owner === this.current?.view.id) this.cancel(id);
      return;
    }
    const isRequest = type === 'request' && typeof command === 'string';
    if (!isRequest && type !== 'hello') return;
    // A tab that does not own the root stays silent
    if (channel && this.current === null) return;
    if (this.active.has(id)) return;
    const job = this.track(message, port);
    if (channel) job.catch(() => {});
    else event.waitUntil(job);
  }

  async finish(reason) {
    this.lifetime.abort(reason);
    const { channel } = this;
    const jobs = [];
    for (const { controller, job } of this.active.values()) {
      controller.abort(reason);
      jobs.push(job);
    }
    await Promise.allSettled(jobs);
    const opened = this.opening ? await this.opening.catch(() => null) : null;
    try {
      await opened?.value.close();
    } finally {
      const workers = opened?.workers ?? [];
      await opened?.files.close();
      for (let i = 0; i < workers.length; i++) workers[i].terminate();
      if (channel) {
        channel.removeEventListener('message', this.receive);
        channel.close();
      } else {
        this.platform.unlisten('message', this.receive);
      }
    }
  }

  close(reason = closedOwner()) {
    // finish starts after closing is set: an abort listener that calls
    // close again gets the same promise
    if (this.closing === null) {
      this.closing = Promise.resolve().then(() => this.finish(reason));
    }
    return this.closing;
  }
}

const installOwner = (path, handlers, options, platform) => {
  const host = new OwnerHost(path, handlers, options, platform);
  return {
    async ready() {
      await host.start();
    },
    signal: host.lifetime.signal,
    close: () => host.close(),
  };
};

// One installation is one ownership incarnation: when the root is replaced
// or closed, signal aborts and the application installs again
const installStorageOwner = (name, openOwner, dispatch, options = {}) => {
  const { target = 'service-worker', executors } = options;
  checkOwnerTarget(name, target);
  if (typeof openOwner !== 'function' || typeof dispatch !== 'function') {
    throw new TypeError('Storage owner requires an opener and command handler');
  }
  checkExecutors(executors, target);
  const platform = platformOf();
  if (platform.kind !== target) {
    throw new TypeError(`Storage owner target is ${platform.kind || 'none'}`);
  }
  const handlers = { openOwner, dispatch };
  return installOwner(name, handlers, { target, executors }, platform);
};

const incarnationOf = (reply) => {
  const { owner, generation } = reply;
  const isValid = typeof owner === 'string' && Number.isSafeInteger(generation);
  if (!isValid) throw staleOwner();
  return { owner, generation };
};

const connectStorageOwner = async (name, options = {}) => {
  const { signal } = options;
  const serviceWorker = globalThis.navigator?.serviceWorker;
  const target =
    options.target ?? (serviceWorker?.controller ? 'service-worker' : 'tab');
  checkOwnerTarget(name, target);
  const isTab = target === 'tab';
  const controller = isTab ? null : serviceWorker?.controller;
  if (!isTab && !controller) {
    throw codedError('ENOTCONN', 'No active storage service worker controller');
  }
  const channel = new BroadcastChannel(ownerChannelName(name));
  const pending = new Map();
  let incarnation = null;
  const lifetime = new AbortController();
  const close = (reason = closedOwner()) => {
    lifetime.abort(reason);
    channel.close();
  };
  const changed = () => close(staleOwner());
  const receive = ({ data }) => {
    if (!isOwnerMessage(name, data)) return;
    const { type, owner } = data;
    const isKnown = incarnation !== null;
    if (type === 'closed' && isKnown && owner === incarnation.owner) {
      changed();
    } else if (type === 'owner' && isKnown && owner !== incarnation.owner) {
      changed();
    } else if (isTab) {
      pending.get(data.id)?.(data);
    }
  };
  channel.onmessage = receive;
  if (!isTab) {
    const options = { signal: lifetime.signal };
    serviceWorker.addEventListener('controllerchange', changed, options);
  }

  const exchange = (type, data, transfer, timeout, outer) => {
    const signals = [lifetime.signal, AbortSignal.timeout(timeout)];
    if (outer) signals.push(outer);
    const signal = AbortSignal.any(signals);
    signal.throwIfAborted();
    if (isTab && transfer.length > 0) {
      throw new TypeError('Storage owner transfer requires a service worker');
    }
    const id = crypto.randomUUID();
    const result = Promise.withResolvers();
    const ports = isTab ? null : new MessageChannel();
    const message = ownerEnvelope(name, { id, type, ...data });
    const owner = incarnation?.owner;
    const stop = ports
      ? 'cancel'
      : ownerEnvelope(name, { id, type: 'cancel', owner });
    const cancel = () => {
      try {
        (ports?.port1 ?? channel).postMessage(stop);
      } catch {
        // The endpoint may already have closed.
      }
      result.reject(signal.reason);
    };
    const handle = (reply) => {
      if (reply.error) {
        const error = errorFrom(reply.error);
        if (error.code === 'ESTALE') close(error);
        else result.reject(error);
      } else if (type === 'hello') {
        result.resolve(reply);
      } else {
        result.resolve(reply.value);
      }
    };
    pending.set(id, handle);
    signal.addEventListener('abort', cancel, { once: true });
    try {
      if (ports) {
        ports.port1.onmessage = ({ data }) => {
          if (isOwnerMessage(name, data) && data.id === id) handle(data);
        };
        controller.postMessage(message, [ports.port2, ...transfer]);
      } else {
        channel.postMessage(message);
      }
    } catch (error) {
      ports?.port2.close();
      result.reject(error);
    }
    return result.promise.finally(() => {
      pending.delete(id);
      signal.removeEventListener('abort', cancel);
      ports?.port1.close();
    });
  };
  try {
    const timeout = OWNER_DISCOVERY_TIMEOUT;
    const reply = await exchange('hello', {}, [], timeout, signal);
    incarnation = incarnationOf(reply);
  } catch (error) {
    close(error);
    throw error;
  }
  return {
    async request(command, input, options = {}) {
      if (typeof command !== 'string' || command.length === 0) {
        throw new TypeError('Invalid storage owner command');
      }
      const { signal, transfer = [] } = options;
      const { timeout = OWNER_REQUEST_TIMEOUT } = options;
      const { owner, generation } = incarnation;
      const data = { owner, generation, command, input };
      return exchange('request', data, transfer, timeout, signal);
    },
    async close() {
      close();
    },
  };
};

class IoConnection {
  constructor(id, port, root, liveness, page, client) {
    this.id = id;
    this.port = port;
    this.root = root;
    this.liveness = liveness;
    this.page = page;
    this.client = client;
    this.pending = 0;
    this.idle = null;
    this.retiring = null;
  }
}

// The lease store closes when it is deleted, as clearing site data does;
// the next task opens it again and reads whatever lease it holds then
class IoRoot {
  constructor(path, locks, indexedDB) {
    this.path = path;
    this.indexedDB = indexedDB;
    this.db = null;
    this.connections = new Set();
    this.gate = createGate({
      locks,
      name: rootLock(path),
      ifAvailable: true,
      validate: () => this.lease(),
    });
  }

  // A store that failed to open is tried again by the next task
  open() {
    if (this.db === null) {
      const opening = openLeaseDb(this.indexedDB, this.path);
      opening.catch(() => {
        if (this.db === opening) this.db = null;
      });
      this.db = opening;
    }
    return this.db;
  }

  async lease() {
    const opened = this.open();
    try {
      return await readLease(await opened);
    } catch (error) {
      if (!isClosedStore(error)) throw error;
      if (this.db === opened) this.db = null;
      return readLease(await this.open());
    }
  }

  async close() {
    const db = await this.db?.catch(() => null);
    db?.close();
  }
}

// The executor side of delegated I/O. It waits for no lock: a root lock it
// cannot take at once refuses the task, and every task carries the token
// the executor compares with the lease it reads under its own hold
const serveIo = (platform) => {
  const { locks, storage, listen, unlisten, isSync } = platform;
  const roots = new Map();
  const folders = new Map();
  let isClosed = false;

  const rootOf = (path) => {
    const known = roots.get(path);
    if (known) return known;
    const root = new IoRoot(path, locks, platform.indexedDB);
    root.open();
    roots.set(path, root);
    return root;
  };

  const folderOf = async (path, folder) => {
    const names = checkFolder(folder).split('/');
    const key = `${path}:${folder}`;
    const known = folders.get(key);
    if (known) return known;
    let directory = await storage.getDirectory();
    directory = await directory.getDirectoryHandle(ROOT_PREFIX + path);
    for (let i = 0; i < names.length; i++) {
      directory = await directory.getDirectoryHandle(names[i]);
    }
    trimOldest(folders, IO_FOLDER_CACHE - 1);
    folders.set(key, directory);
    return directory;
  };

  // A hidden page has let its lock go, and the owner has taken the tasks of
  // its connections back: they write nothing more. Only the page's own grant
  // counts. Executors of a tab owner have no page lock
  const checkPage = async (connection) => {
    const { page, client } = connection;
    if (page === null) return;
    const name = pageLock(page);
    const { held = [] } = await locks.query();
    const isOwn = (lock) => lock.name === name && lock.clientId === client;
    if (!held.some(isOwn)) throw retiringIo();
  };

  // The owner creates every part before it delegates, and the worker only
  // opens them: a worker that thaws after its task was taken back cannot
  // bring back a part removed since. The first check spares a file the
  // handle it would not use; the check under the handle decides
  const writeParts = async (connection, task) => {
    const { folder, body, parts, bytes } = task;
    const path = connection.root.path;
    const check = () => checkPage(connection);
    try {
      const parent = await folderOf(path, folder);
      const directory = await parent.getDirectoryHandle(checkName(body));
      for (let i = 0; i < parts.length; i++) {
        const { name, start, end, position, size } = parts[i];
        await check();
        const handle = await directory.getFileHandle(checkName(name));
        const piece = bytes ? bytes.subarray(start, end) : null;
        await syncAccess(handle, { bytes: piece, position, size }, check);
      }
    } catch (error) {
      if (error?.name === 'NotFoundError') throw missingPart(error);
      throw error;
    }
  };

  const settle = (connection) => {
    connection.pending--;
    if (connection.pending === 0) connection.idle?.resolve();
  };

  const execute = async (connection, data) => {
    const { id, bytes = null } = data;
    const token = data.token ?? {};
    const { root, port } = connection;
    connection.pending++;
    try {
      if (isClosed || connection.retiring !== null) throw retiringIo();
      const lease = await root.gate.enter();
      try {
        const isOwned = typeof token.owner === 'string';
        if (!isOwned || !sameOwner(lease, token)) throw staleOwner();
        await writeParts(connection, data);
      } finally {
        root.gate.leave();
      }
      port.postMessage({ protocol: IO_PROTOCOL, type: 'done', id });
    } catch (error) {
      const failed = { type: 'failed', id, error: errorRecord(error), bytes };
      const transfer = bytes ? [bytes.buffer] : [];
      port.postMessage({ protocol: IO_PROTOCOL, ...failed }, transfer);
    } finally {
      settle(connection);
    }
  };

  // A superseded or detached connection finishes what it started first
  const finish = async (connection) => {
    if (connection.pending > 0) {
      connection.idle = Promise.withResolvers();
      await connection.idle.promise;
    }
    connection.port.postMessage({ protocol: IO_PROTOCOL, type: 'bye' });
    connection.port.close();
    connection.root.connections.delete(connection);
    await connection.liveness.release();
  };

  const retire = (connection) => {
    connection.retiring ??= finish(connection);
    return connection.retiring;
  };

  const forget = (tag) => {
    for (const key of Array.from(folders.keys())) {
      const folder = key.slice(key.indexOf(':') + 1);
      if (folder === tag || folder.startsWith(`${tag}/`)) folders.delete(key);
    }
  };

  // The newest welcomed connection of a root supersedes the others
  const welcome = (connection) => {
    for (const other of connection.root.connections) {
      if (other !== connection) retire(other);
    }
  };

  const receive = (connection, data) => {
    if (!isIoMessage(data)) return;
    const { type } = data;
    if (type === 'welcome') welcome(connection);
    else if (type === 'run') execute(connection, data);
    else if (type === 'invalidate') forget(data.tag);
    else if (type === 'bye') retire(connection);
  };

  // A connection joins its root at once, so a detach that arrives while
  // its lock is pending retires it too
  const connect = async (path, port, page, client) => {
    const isText = (value) => typeof value === 'string' && value !== '';
    const isPage =
      (page === null && client === null) || (isText(page) && isText(client));
    if (isClosed || !isSegment(path) || !isPage) return void port.close();
    const root = rootOf(path);
    const id = crypto.randomUUID();
    const liveness = holdLock(locks, executorLock(id));
    const connection = new IoConnection(id, port, root, liveness, page, client);
    root.connections.add(connection);
    port.onmessage = ({ data }) => receive(connection, data);
    try {
      await liveness.ready;
    } catch {
      await retire(connection);
      return;
    }
    if (connection.retiring !== null) return;
    const capacity = EXECUTOR_CAPACITY;
    const hello = { type: 'hello', executor: id, capacity, sync: isSync, page };
    port.postMessage({ protocol: IO_PROTOCOL, ...hello });
  };

  const detach = (path) => {
    const root = roots.get(path);
    if (!root) return Promise.resolve();
    const pending = Array.from(root.connections, retire);
    return Promise.allSettled(pending);
  };

  const onMessage = (event) => {
    const { data } = event;
    if (!isIoMessage(data) || typeof data.path !== 'string') return;
    const port = event.ports?.[0] ?? null;
    if (data.type === 'connect' && port) {
      const { path, page = null, client = null } = data;
      connect(path, port, page, client).catch(() => {});
    } else if (data.type === 'detach') {
      detach(data.path);
    }
  };
  listen('message', onMessage);

  const close = async () => {
    if (isClosed) return;
    isClosed = true;
    unlisten('message', onMessage);
    await Promise.allSettled(Array.from(roots.keys(), detach));
    for (const root of roots.values()) await root.close();
  };
  return { close };
};

// Runs in a page-created Dedicated Worker: binary part writes and truncates
// with sync access handles for the owner of each root that connects
const serveStorageIo = () => {
  const platform = platformOf();
  if (platform.kind !== '') {
    throw new TypeError('Storage I/O executors run in a dedicated worker');
  }
  return serveIo(platform);
};

module.exports = {
  attachIo,
  attachStorageIo,
  installOwner,
  installStorageOwner,
  connectStorageOwner,
  serveIo,
  serveStorageIo,
};
