'use strict';

const { MockLockManager, MockIndexedDB } = require('./mock-browser.js');
const { createChannelClass } = require('./mock-browser.js');

const encoder = new TextEncoder();

// The entries of each directory handle, for moves into it
const directories = new WeakMap();

// Open writers of each file entry, and the names moves are landing on
const writers = new WeakMap();
const landing = new WeakMap();

const countWriter = (entry, step) =>
  void writers.set(entry, (writers.get(entry) ?? 0) + step);

const lockedError = () =>
  new DOMException('File is locked', 'NoModificationAllowedError');

class MockFileHandle {
  #entry = null;
  #parent = null;

  constructor(entry, name, parent) {
    this.#entry = entry;
    this.#parent = parent;
    this.kind = 'file';
    this.name = name;
  }

  // A rename within the origin: the entry leaves its directory at once. As
  // in browsers, a name that a writer or another move holds refuses it
  async move(directory, name = this.name) {
    const target = directories.get(directory);
    const names = landing.get(target) ?? new Set();
    landing.set(target, names);
    const current = target.get(name);
    const isHeld = current !== undefined && writers.get(current) > 0;
    if (isHeld || names.has(name)) throw lockedError();
    names.add(name);
    try {
      await null;
      this.#rename(target, name);
    } finally {
      names.delete(name);
    }
  }

  #rename(target, name) {
    if (this.#parent.get(this.name) !== this.#entry) {
      throw new DOMException(`File ${this.name} not found`, 'NotFoundError');
    }
    if (target.get(name)?.type === 'dir') {
      throw new DOMException('Not a file', 'TypeMismatchError');
    }
    this.#parent.delete(this.name);
    target.set(name, this.#entry);
    this.#parent = target;
    this.name = name;
  }

  async getFile() {
    return new Blob([this.#entry.content]);
  }

  async createWritable({ keepExistingData } = {}) {
    const entry = this.#entry;
    if (entry.isLocked) throw lockedError();
    let content = keepExistingData ? entry.content.slice() : new Uint8Array();
    let position = 0;
    let isOpen = true;
    countWriter(entry, 1);
    const end = () => {
      if (isOpen) countWriter(entry, -1);
      isOpen = false;
    };
    return {
      write: async (data) => {
        const positional = data?.type === 'write';
        const offset = positional ? data.position : position;
        const input = positional ? data.data : data;
        const bytes = typeof input === 'string' ? encoder.encode(input) : input;
        const end = offset + bytes.byteLength;
        if (end > content.length) {
          const grown = new Uint8Array(end);
          grown.set(content);
          content = grown;
        }
        content.set(bytes, offset);
        position = end;
      },
      close: async () => {
        entry.content = content;
        end();
      },
      abort: async () => end(),
      truncate: async (size) => {
        const next = new Uint8Array(size);
        next.set(content.subarray(0, size));
        content = next;
        position = Math.min(position, size);
      },
    };
  }
}

class MockSyncFileHandle extends MockFileHandle {
  #entry = null;

  constructor(entry, name, parent) {
    super(entry, name, parent);
    this.#entry = entry;
  }

  async createSyncAccessHandle() {
    const entry = this.#entry;
    if (entry.isLocked) throw lockedError();
    entry.isLocked = true;
    return {
      write: (data, { at = 0 } = {}) => {
        const end = at + data.byteLength;
        if (end > entry.content.length) {
          const grown = new Uint8Array(end);
          grown.set(entry.content);
          entry.content = grown;
        }
        entry.content.set(data, at);
        return data.byteLength;
      },
      truncate: (size) => {
        const next = new Uint8Array(size);
        next.set(entry.content.subarray(0, size));
        entry.content = next;
      },
      flush: () => {},
      close: () => {
        entry.isLocked = false;
      },
    };
  }
}

class MockDirectoryHandle {
  #entries = null;
  #File = MockFileHandle;

  constructor(entries, name, File = MockFileHandle) {
    this.#entries = entries;
    this.#File = File;
    directories.set(this, entries);
    this.kind = 'directory';
    this.name = name;
  }

  async getDirectoryHandle(name, { create } = {}) {
    if (!this.#entries.has(name)) {
      if (!create) {
        throw new DOMException(`Directory ${name} not found`, 'NotFoundError');
      }
      this.#entries.set(name, { type: 'dir', map: new Map() });
    }
    const entry = this.#entries.get(name);
    if (entry.type !== 'dir') {
      throw new DOMException('Not a directory', 'TypeMismatchError');
    }
    return new MockDirectoryHandle(entry.map, name, this.#File);
  }

  async getFileHandle(name, { create } = {}) {
    if (!this.#entries.has(name)) {
      if (!create) {
        throw new DOMException(`File ${name} not found`, 'NotFoundError');
      }
      this.#entries.set(name, { type: 'file', content: new Uint8Array() });
    }
    const entry = this.#entries.get(name);
    if (entry.type !== 'file') {
      throw new DOMException('Not a file', 'TypeMismatchError');
    }
    return new this.#File(entry, name, this.#entries);
  }

  async *values() {
    for (const [name, entry] of this.#entries) {
      yield entry.type === 'file'
        ? new this.#File(entry, name, this.#entries)
        : new MockDirectoryHandle(entry.map, name, this.#File);
    }
  }

  async removeEntry(name) {
    if (!this.#entries.has(name)) {
      throw new DOMException(`Entry ${name} not found`, 'NotFoundError');
    }
    this.#entries.delete(name);
  }
}

const defineGlobal = (name, value) => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, name);
  Object.defineProperty(globalThis, name, {
    configurable: true,
    writable: true,
    enumerable: true,
    value,
  });
  return () => {
    if (previous) Object.defineProperty(globalThis, name, previous);
    else delete globalThis[name];
  };
};

// One origin: shared OPFS, lock manager and IndexedDB. Each context gets its
// own lock client, message target and platform, as the library reads them
const createBrowser = () => {
  const rootMap = new Map();
  const locks = new MockLockManager();
  const indexedDB = new MockIndexedDB();
  const storageOf = (File) => ({
    getDirectory: async () => new MockDirectoryHandle(rootMap, '', File),
    estimate: async () => ({ usage: 0, quota: 1024 * 1024 * 1024 }),
  });
  let clients = 0;
  const context = (kind) => {
    clients++;
    const clientId = `client-${clients}`;
    const target = new EventTarget();
    const isWorker = kind === '';
    const platform = {
      kind,
      locks: locks.client(clientId),
      storage: storageOf(isWorker ? MockSyncFileHandle : MockFileHandle),
      indexedDB,
      serviceWorker: null,
      listen: target.addEventListener.bind(target),
      unlisten: target.removeEventListener.bind(target),
      document: null,
      isWritable: true,
      isSync: isWorker,
    };
    const post = (data, ports = []) => {
      const event = new MessageEvent('message', { data, ports });
      const waits = [];
      if (kind === 'service-worker') event.waitUntil = (job) => waits.push(job);
      target.dispatchEvent(event);
      return Promise.allSettled(waits);
    };
    const kill = () => locks.kill(clientId);
    return { clientId, platform, target, post, kill };
  };
  return { locks, indexedDB, context, storageOf };
};

const installMockOpfs = ({ sync = false } = {}) => {
  const browser = createBrowser();
  const File = sync ? MockSyncFileHandle : MockFileHandle;
  const page = browser.context('tab');
  const navigator = {
    storage: browser.storageOf(File),
    locks: page.platform.locks,
  };
  const restores = [
    defineGlobal('navigator', navigator),
    defineGlobal('indexedDB', browser.indexedDB),
    defineGlobal('BroadcastChannel', createChannelClass()),
    defineGlobal('Window', class Window {}),
    defineGlobal('FileSystemFileHandle', File),
  ];
  const uninstall = () => {
    for (let i = restores.length - 1; i >= 0; i--) restores[i]();
  };
  return { uninstall, browser, page };
};

module.exports = {
  MockFileHandle,
  MockSyncFileHandle,
  MockDirectoryHandle,
  createBrowser,
  installMockOpfs,
};
