'use strict';

const { isSegment } = require('./format.js');

const checkFolder = (folder) => {
  const parts = folder.split('/');
  for (let i = 0; i < parts.length; i++) {
    if (!isSegment(parts[i])) throw new TypeError(`Invalid folder: ${folder}`);
  }
  return folder;
};

const checkName = (name) => {
  if (!isSegment(name)) throw new TypeError(`Invalid file name: ${name}`);
  return name;
};

class LockState {
  shared = 0;
  isExclusive = false;
  waiting = [];
}

const canEnter = (state, mode) => {
  if (state.isExclusive) return false;
  return mode === 'shared' || state.shared === 0;
};

const createLocks = () => {
  const states = new Map();

  const stateOf = (key) => {
    let state = states.get(key);
    if (!state) {
      state = new LockState();
      states.set(key, state);
    }
    return state;
  };

  const enter = (state, mode) => {
    if (mode === 'shared') state.shared++;
    else state.isExclusive = true;
  };

  const advance = (key, state) => {
    while (state.waiting.length > 0) {
      const next = state.waiting[0];
      if (!canEnter(state, next.mode)) break;
      state.waiting.shift();
      enter(state, next.mode);
      next.resolve();
    }
    const isIdle = state.shared === 0 && !state.isExclusive;
    if (isIdle && state.waiting.length === 0) states.delete(key);
  };

  const leave = (key, state, mode) => {
    if (mode === 'shared') state.shared--;
    else state.isExclusive = false;
    advance(key, state);
  };

  const acquire = (key, state, mode, signal) => {
    const isFree = canEnter(state, mode) && state.waiting.length === 0;
    if (isFree) {
      enter(state, mode);
      return null;
    }
    const { promise, resolve, reject } = Promise.withResolvers();
    const waiter = { mode, resolve };
    const abort = () => {
      const index = state.waiting.indexOf(waiter);
      state.waiting.splice(index, 1);
      reject(signal.reason);
      advance(key, state);
    };
    waiter.resolve = () => {
      signal?.removeEventListener('abort', abort);
      resolve();
    };
    state.waiting.push(waiter);
    signal?.addEventListener('abort', abort, { once: true });
    return promise;
  };

  const lock = async (key, mode, fn, { signal } = {}) => {
    signal?.throwIfAborted();
    const state = stateOf(key);
    const wait = acquire(key, state, mode, signal);
    if (wait) await wait;
    try {
      signal?.throwIfAborted();
      return await fn();
    } finally {
      leave(key, state, mode);
    }
  };

  const tryLock = async (key, fn) => {
    const state = stateOf(key);
    const isFree = canEnter(state, 'exclusive') && state.waiting.length === 0;
    if (!isFree) return fn(false);
    enter(state, 'exclusive');
    try {
      return await fn(true);
    } finally {
      leave(key, state, 'exclusive');
    }
  };

  return { lock, tryLock };
};

// Fence old handles before relinquishing ownership and let already started
// filesystem calls finish. Callback locks aren't I/O and may hold leases.
const fenceFiles = (files) => {
  let closing = null;
  const active = new Set();
  const check = () => {
    if (closing !== null) throw new Error('Files are closed');
  };
  const io =
    (operation) =>
    async (...args) => {
      check();
      const pending = operation(...args);
      active.add(pending);
      try {
        return await pending;
      } finally {
        active.delete(pending);
      }
    };
  const binary = files.binary;
  const scoped = {
    ...binary,
    read: io(binary.read),
    write: io(binary.write),
    truncate: io(binary.truncate),
    remove: io(binary.remove),
    bodies: io(binary.bodies),
    size: io(binary.size),
    stream(...args) {
      check();
      return binary.stream(...args);
    },
  };
  if (binary.open) {
    scoped.open = (...args) => {
      check();
      const source = binary.open(...args);
      const reader = {
        read: io(source.read),
        stream(...range) {
          check();
          return source.stream(...range);
        },
      };
      if (source.blob) reader.blob = io(source.blob);
      return reader;
    };
  }
  const finish = async () => {
    await Promise.allSettled(active);
    await files.close();
  };
  return {
    ...files,
    estimate: io(files.estimate),
    read: io(files.read),
    write: io(files.write),
    remove: io(files.remove),
    list: io(files.list),
    readFolder: io(async (...args) => {
      const result = await files.readFolder(...args);
      return { names: result.names, read: io(result.read) };
    }),
    async lock(key, mode, task, options) {
      check();
      return files.lock(
        key,
        mode,
        () => {
          check();
          return task();
        },
        options,
      );
    },
    async tryLock(key, task) {
      check();
      return files.tryLock(key, (held) => {
        check();
        return task(held);
      });
    },
    binary: scoped,
    close() {
      closing ??= finish();
      return closing;
    },
  };
};

// A stream owns at most one read. Cancellation drains it before releasing
// the backing descriptor or the reader's retention lock.
const streamBytes = (read, offset, length, blockSize, close) => {
  let position = offset;
  const end = offset + length;
  let cancelled = false;
  let reading;
  let closing;
  const release = () => (closing ??= Promise.resolve().then(close));
  const next = async (controller) => {
    try {
      if (position < end) {
        const size = Math.min(blockSize, end - position);
        const bytes = await read(position, size);
        if (cancelled) return;
        if (bytes.byteLength !== size) {
          throw new Error('Incomplete binary read');
        }
        position += size;
        controller.enqueue(bytes);
      }
      if (position === end) {
        await release();
        if (!cancelled) controller.close();
      }
    } catch (error) {
      await release();
      throw error;
    }
  };
  const pull = (controller) => (reading = next(controller));
  const cancel = async () => {
    cancelled = true;
    await reading?.catch(() => {});
    await release();
  };
  return new ReadableStream({ pull, cancel }, { highWaterMark: 0 });
};

// Optional FSI capabilities with their portable fallbacks, so callers use
// one shape whatever the backend offers
const readFolder = async (files, folder) => {
  if (files.readFolder) return files.readFolder(folder);
  const names = await files.list(folder);
  return { names, read: (name) => files.read(folder, name) };
};

const openBody = (binary, folder, body) =>
  binary.open?.(folder, body) ?? {
    read: (offset, length) => binary.read(folder, body, offset, length),
    stream: (offset, length, block) =>
      binary.stream(folder, body, offset, length, block),
  };

const createMemoryFiles = () => {
  const folders = new Map();
  const bodies = new Map();
  const locks = createLocks();

  const folderOf = (folder) => {
    let names = folders.get(checkFolder(folder));
    if (!names) {
      names = new Map();
      folders.set(folder, names);
    }
    return names;
  };

  const bodyKey = (folder, body) => `${checkFolder(folder)}/${checkName(body)}`;

  // Bodies grow geometrically: appends stay linear in total bytes
  const binaryRead = async (folder, body, offset, length) => {
    const item = bodies.get(bodyKey(folder, body));
    if (!item || offset + length > item.length) {
      throw new Error('Confirmed binary bytes are missing');
    }
    return item.buffer.slice(offset, offset + length);
  };

  const reserve = (key, size) => {
    const item = bodies.get(key) ?? { buffer: new Uint8Array(0), length: 0 };
    if (size > item.buffer.length) {
      const capacity = Math.max(size, item.buffer.length * 2, 1024);
      const buffer = new Uint8Array(capacity);
      buffer.set(item.buffer.subarray(0, item.length));
      item.buffer = buffer;
    }
    bodies.set(key, item);
    return item;
  };

  const binary = {
    async write(folder, body, offset, data) {
      const key = bodyKey(folder, body);
      const end = offset + data.length;
      const item = reserve(key, end);
      if (offset > item.length) item.buffer.fill(0, item.length, offset);
      item.buffer.set(data, offset);
      item.length = Math.max(item.length, end);
    },
    read: binaryRead,
    stream(folder, body, offset, length, blockSize) {
      const read = (position, size) => binaryRead(folder, body, position, size);
      return streamBytes(read, offset, length, blockSize);
    },
    async size(folder, body) {
      const item = bodies.get(bodyKey(folder, body));
      return item ? item.length : -1;
    },
    async truncate(folder, body, size) {
      const key = bodyKey(folder, body);
      const item = reserve(key, size);
      if (size > item.length) item.buffer.fill(0, item.length, size);
      item.length = size;
    },
    async remove(folder, body) {
      bodies.delete(bodyKey(folder, body));
    },
    async bodies(folder) {
      const prefix = `${checkFolder(folder)}/`;
      const result = [];
      for (const key of bodies.keys()) {
        if (key.startsWith(prefix)) result.push(key.slice(prefix.length));
      }
      return result;
    },
  };

  return {
    root: 'memory',
    partSize: Infinity,
    async read(folder, name) {
      return folders.get(checkFolder(folder))?.get(checkName(name));
    },
    async write(folder, name, text, options = {}) {
      options.signal?.throwIfAborted();
      folderOf(folder).set(checkName(name), text);
    },
    async remove(folder, name) {
      folders.get(checkFolder(folder))?.delete(checkName(name));
    },
    async list(folder) {
      const names = folders.get(checkFolder(folder));
      return names ? Array.from(names.keys()) : [];
    },
    lock: locks.lock,
    tryLock: locks.tryLock,
    binary,
    async close() {
      folders.clear();
      bodies.clear();
    },
  };
};

module.exports = {
  checkFolder,
  checkName,
  createLocks,
  fenceFiles,
  streamBytes,
  readFolder,
  openBody,
  createMemoryFiles,
};
