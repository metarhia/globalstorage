'use strict';

const { createLocks } = require('../../lib/fsi-memory.js');

const encoder = new TextEncoder();

class MockFileHandle {
  #entry = null;

  constructor(entry, name) {
    this.#entry = entry;
    this.kind = 'file';
    this.name = name;
  }

  async getFile() {
    return new Blob([this.#entry.content]);
  }

  async createWritable({ keepExistingData } = {}) {
    const entry = this.#entry;
    if (entry.isLocked) {
      throw new DOMException('File is locked', 'NoModificationAllowedError');
    }
    let content = keepExistingData ? entry.content.slice() : new Uint8Array();
    let position = 0;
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
      },
      abort: async () => {},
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

  constructor(entry, name) {
    super(entry, name);
    this.#entry = entry;
  }

  async createSyncAccessHandle() {
    const entry = this.#entry;
    if (entry.isLocked) {
      throw new DOMException('File is locked', 'NoModificationAllowedError');
    }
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
    return new this.#File(entry, name);
  }

  async *values() {
    for (const [name, entry] of this.#entries) {
      yield entry.type === 'file'
        ? new this.#File(entry, name)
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

const installMockOpfs = ({ sync = false } = {}) => {
  const rootMap = new Map();
  const locks = createLocks();
  const File = sync ? MockSyncFileHandle : MockFileHandle;
  const prevNavigator = Object.getOwnPropertyDescriptor(
    globalThis,
    'navigator',
  );
  const prevFile = Object.getOwnPropertyDescriptor(
    globalThis,
    'FileSystemFileHandle',
  );
  if (sync) globalThis.FileSystemFileHandle = MockSyncFileHandle;

  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    writable: true,
    enumerable: true,
    value: {
      storage: {
        getDirectory: async () => new MockDirectoryHandle(rootMap, '', File),
      },
      locks: {
        request(key, { mode, ifAvailable, signal }, run) {
          if (!ifAvailable) {
            const acquire = () => run({ name: key });
            return locks.lock(key, mode, acquire, { signal });
          }
          return locks.tryLock(key, (held) => run(held ? { name: key } : null));
        },
      },
    },
  });

  const uninstall = () => {
    if (prevFile) {
      Object.defineProperty(globalThis, 'FileSystemFileHandle', prevFile);
    } else {
      delete globalThis.FileSystemFileHandle;
    }
    if (prevNavigator) {
      Object.defineProperty(globalThis, 'navigator', prevNavigator);
    } else {
      delete globalThis.navigator;
    }
  };

  return { uninstall };
};

module.exports = { installMockOpfs };
