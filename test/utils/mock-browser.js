'use strict';

// Web Locks, IndexedDB and BroadcastChannel for several browser contexts in
// one Node.js process. Test utilities only: just what GlobalStorage uses.

const conflicts = (held, mode) => {
  if (held.size === 0) return false;
  if (mode === 'exclusive') return true;
  for (const grant of held) if (grant.mode === 'exclusive') return true;
  return false;
};

const refuse = async (request) => {
  try {
    request.resolve(await request.callback(null));
  } catch (error) {
    request.reject(error);
  }
};

// One lock manager per origin; each context requests through its own client
// so that killing a context releases its locks, as browser termination does
class MockLockManager {
  #held = new Map();
  #queues = new Map();
  requests = [];

  client(clientId) {
    return {
      request: (name, options, callback) =>
        this.request(clientId, name, options, callback),
      query: async () => this.query(),
    };
  }

  #heldOf(name) {
    let held = this.#held.get(name);
    if (!held) {
      held = new Set();
      this.#held.set(name, held);
    }
    return held;
  }

  #queueOf(name) {
    let queue = this.#queues.get(name);
    if (!queue) {
      queue = [];
      this.#queues.set(name, queue);
    }
    return queue;
  }

  #grant(request) {
    const { name, mode, clientId } = request;
    const grant = { name, mode, clientId };
    this.#heldOf(name).add(grant);
    request.signal?.removeEventListener('abort', request.abort);
    const run = async () => {
      try {
        request.resolve(await request.callback({ name, mode }));
      } catch (error) {
        request.reject(error);
      } finally {
        this.#release(grant);
      }
    };
    queueMicrotask(run);
  }

  #release(grant) {
    const held = this.#held.get(grant.name);
    if (!held?.delete(grant)) return;
    this.#process(grant.name);
  }

  #process(name) {
    const queue = this.#queueOf(name);
    const held = this.#heldOf(name);
    while (queue.length > 0 && !conflicts(held, queue[0].mode)) {
      this.#grant(queue.shift());
    }
  }

  request(clientId, name, options, callback) {
    const { mode = 'exclusive', ifAvailable = false, signal } = options;
    if (options.steal) throw new Error('Lock stealing is prohibited');
    // WebIDL: the signal member is undefined or an AbortSignal
    const isSignal = signal === undefined || signal instanceof AbortSignal;
    if (!isSignal) {
      return Promise.reject(new TypeError('signal is not an AbortSignal'));
    }
    if (signal && ifAvailable) {
      const message = 'signal cannot be used with ifAvailable';
      return Promise.reject(new DOMException(message, 'NotSupportedError'));
    }
    this.requests.push({ clientId, name, mode, ifAvailable });
    if (signal?.aborted) return Promise.reject(signal.reason);
    const { promise, resolve, reject } = Promise.withResolvers();
    const request = { name, mode, clientId, callback, resolve, reject };
    request.signal = signal;
    const queue = this.#queueOf(name);
    const held = this.#heldOf(name);
    if (ifAvailable) {
      const isFree = queue.length === 0 && !conflicts(held, mode);
      if (isFree) this.#grant(request);
      else queueMicrotask(() => refuse(request));
      return promise;
    }
    request.abort = () => {
      const index = queue.indexOf(request);
      if (index < 0) return;
      queue.splice(index, 1);
      reject(signal.reason);
      this.#process(name);
    };
    signal?.addEventListener('abort', request.abort, { once: true });
    queue.push(request);
    this.#process(name);
    return promise;
  }

  query() {
    const held = [];
    const pending = [];
    for (const grants of this.#held.values()) {
      for (const { name, mode, clientId } of grants) {
        held.push({ name, mode, clientId });
      }
    }
    for (const queue of this.#queues.values()) {
      for (const { name, mode, clientId } of queue) {
        pending.push({ name, mode, clientId });
      }
    }
    return { held, pending };
  }

  kill(clientId) {
    const names = new Set();
    for (const [name, grants] of this.#held) {
      for (const grant of grants) {
        if (grant.clientId !== clientId) continue;
        grants.delete(grant);
        names.add(name);
      }
    }
    for (const [name, queue] of this.#queues) {
      const kept = queue.filter((request) => request.clientId !== clientId);
      if (kept.length === queue.length) continue;
      this.#queues.set(name, kept);
      names.add(name);
    }
    for (const name of names) this.#process(name);
  }
}

class MockTransaction {
  #data = null;
  #writes = new Map();
  #pending = [];

  constructor(data, mode) {
    this.#data = data;
    this.mode = mode;
    this.error = null;
    this.oncomplete = null;
    this.onabort = null;
    this.isAborted = false;
  }

  #enqueue(type, key, value) {
    const request = { result: undefined, onsuccess: null, onerror: null };
    this.#pending.push({ type, key, value, request });
    return request;
  }

  objectStore() {
    return {
      get: (key) => this.#enqueue('get', key),
      put: (value, key) => {
        if (this.mode !== 'readwrite') throw new Error('Read-only transaction');
        return this.#enqueue('put', key, value);
      },
    };
  }

  abort() {
    this.isAborted = true;
  }

  // Transactions of one database run one after another, so a read and the
  // write that depends on it are atomic, as in IndexedDB
  async run() {
    await Promise.resolve();
    while (this.#pending.length > 0 && !this.isAborted) {
      const { type, key, value, request } = this.#pending.shift();
      if (type === 'get') {
        const known = this.#writes.has(key);
        const current = known ? this.#writes.get(key) : this.#data.get(key);
        request.result = structuredClone(current);
      } else {
        this.#writes.set(key, structuredClone(value));
      }
      request.onsuccess?.();
      await Promise.resolve();
    }
    if (this.isAborted) return void this.onabort?.();
    for (const [key, value] of this.#writes) this.#data.set(key, value);
    this.oncomplete?.();
  }
}

class MockDatabase {
  #stores = null;
  #tail = Promise.resolve();

  constructor(stores) {
    this.#stores = stores;
    this.isClosed = false;
  }

  createObjectStore(name) {
    this.#stores.set(name, new Map());
  }

  transaction(name, mode = 'readonly') {
    if (this.isClosed) throw new DOMException('Closed', 'InvalidStateError');
    const transaction = new MockTransaction(this.#stores.get(name), mode);
    this.#tail = this.#tail.then(() => transaction.run());
    return transaction;
  }

  close() {
    this.isClosed = true;
  }
}

class MockIndexedDB {
  #databases = new Map();

  open(name) {
    const request = { result: null, error: null };
    request.onsuccess = null;
    request.onerror = null;
    request.onupgradeneeded = null;
    setTimeout(() => {
      let stores = this.#databases.get(name);
      const isNew = !stores;
      if (isNew) {
        stores = new Map();
        this.#databases.set(name, stores);
      }
      request.result = new MockDatabase(stores);
      if (isNew) request.onupgradeneeded?.();
      request.onsuccess?.();
    });
    return request;
  }

  // Direct access for tests that model another writer or a cleared store
  peek(name, store, key) {
    return structuredClone(this.#databases.get(name)?.get(store)?.get(key));
  }

  poke(name, store, key, value) {
    this.#databases.get(name).get(store).set(key, structuredClone(value));
  }
}

const createChannelClass = () => {
  const channels = new Map();
  class MockBroadcastChannel extends EventTarget {
    #name = '';
    #isClosed = false;
    onmessage = null;

    constructor(name) {
      super();
      this.#name = `${name}`;
      let peers = channels.get(this.#name);
      if (!peers) {
        peers = new Set();
        channels.set(this.#name, peers);
      }
      peers.add(this);
    }

    get name() {
      return this.#name;
    }

    postMessage(data) {
      if (this.#isClosed) {
        throw new DOMException('Channel is closed', 'InvalidStateError');
      }
      const copy = structuredClone(data);
      for (const peer of channels.get(this.#name)) {
        if (peer !== this) setTimeout(() => peer.deliver(copy));
      }
    }

    deliver(data) {
      if (this.#isClosed) return;
      const event = new MessageEvent('message', {
        data: structuredClone(data),
      });
      this.onmessage?.(event);
      this.dispatchEvent(event);
    }

    close() {
      this.#isClosed = true;
      channels.get(this.#name)?.delete(this);
    }
  }
  return MockBroadcastChannel;
};

module.exports = { MockLockManager, MockIndexedDB, createChannelClass };
