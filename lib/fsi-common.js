'use strict';

const { isSegment, isUuid, codedError } = require('./format.js');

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

// The entries of one move: pairs of a source and a target file name
const checkMoves = (names) => {
  if (!Array.isArray(names)) throw new TypeError('Invalid file moves');
  for (let i = 0; i < names.length; i++) {
    const entry = names[i];
    if (!Array.isArray(entry) || entry.length !== 2) {
      throw new TypeError('Invalid file moves');
    }
    checkName(entry[0]);
    checkName(entry[1]);
  }
  return names;
};

const missingFile = (folder, name) =>
  codedError('ENOTFOUND', `File not found: ${folder}/${name}`);

// Files an adapter writes before it publishes them
const TEMP_PREFIX = '.partial-';
const TEMPORARY_FILES = Symbol('temporary files');
const pendingNames = new Set();

// Sync, binary and entry writes need not hold the records lock.
const withTemporary = async (write) => {
  const name = TEMP_PREFIX + crypto.randomUUID();
  pendingNames.add(name);
  try {
    await write(name);
  } finally {
    pendingNames.delete(name);
  }
};

const isAbandoned = (name) => {
  if (!name.startsWith(TEMP_PREFIX) || pendingNames.has(name)) return false;
  return isUuid(name.slice(TEMP_PREFIX.length));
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

// Memory and Node.js roots have one owner per process: their gate only
// refuses calls after close
const TRIVIAL_GATE = {
  check() {},
  protect: async (task) => task(),
  native: async (operation) => operation(),
};

const filesClosed = () => codedError('ECLOSED', 'Files are closed');

// A replaced owner or closed files: nothing more can be done with them
const isFilesGone = (error) =>
  error?.code === 'ESTALE' || error?.code === 'ECLOSED';

// Fence old handles before relinquishing ownership and let already started
// filesystem calls finish. Callback locks aren't I/O and may hold leases.
// Each mutating call outside protect is its own protected boundary; a
// replaced owner's gate refuses every call
const fenceFiles = (files, gate = TRIVIAL_GATE) => {
  let closing = null;
  const active = new Set();
  // A replaced owner's calls fail with ESTALE even after its files closed
  const check = () => {
    if (closing === null) return void gate.check();
    try {
      gate.check();
    } catch (error) {
      if (error.code === 'ESTALE') throw error;
    }
    throw filesClosed();
  };
  const track = async (pending) => {
    active.add(pending);
    try {
      return await pending;
    } finally {
      active.delete(pending);
    }
  };
  const io =
    (operation) =>
    async (...args) => {
      check();
      return track(operation(...args));
    };
  const mutate =
    (operation, signalAt) =>
    async (...args) => {
      check();
      const signal = args[signalAt]?.signal;
      const run = () => operation(...args);
      return track(gate.native(run, signal));
    };
  const binary = files.binary;
  const open = (...args) => {
    check();
    const source = binary.open(...args);
    const reader = { read: io(source.read), close: () => source.close?.() };
    if (source.blob) reader.blob = io(source.blob);
    return reader;
  };
  const scoped = {
    ...binary,
    read: io(binary.read),
    write: mutate(binary.write, 4),
    truncate: mutate(binary.truncate),
    remove: mutate(binary.remove),
    bodies: io(binary.bodies),
    size: io(binary.size),
    open,
  };
  const finish = async () => {
    await Promise.allSettled(active);
    await files.close();
  };
  return {
    ...files,
    estimate: io(files.estimate),
    measure: io((folder) => files.measure(folder)),
    [TEMPORARY_FILES]: io((folder) => files.measure(folder, isAbandoned)),
    read: io(files.read),
    write: mutate(files.write, 3),
    remove: mutate(files.remove),
    move: mutate(files.move, 3),
    list: io(files.list),
    readFolder: io(async (...args) => {
      const result = await files.readFolder(...args);
      return { names: result.names, read: io(result.read) };
    }),
    async protect(task, options = {}) {
      check();
      return track(gate.protect(task, options.signal));
    },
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

// Ordinary state files only: signed or hashed data keeps its own bytes
const readJsonState = async (files, folder, name) => {
  const text = await files.read(folder, name);
  try {
    return text === undefined ? undefined : JSON.parse(text);
  } catch (cause) {
    const message = `State file is malformed: ${folder}/${name}`;
    throw codedError('ECORRUPT', message, { cause });
  }
};

// A malformed file reads as null, as one of the wrong shape does
const readJsonOrNull = async (files, folder, name) => {
  try {
    return await readJsonState(files, folder, name);
  } catch (error) {
    if (error?.code === 'ECORRUPT') return null;
    throw error;
  }
};

const writeJsonState = (files, folder, name, value, options) =>
  files.write(folder, name, JSON.stringify(value), options);

module.exports = {
  TEMP_PREFIX,
  TEMPORARY_FILES,
  withTemporary,
  checkFolder,
  checkMoves,
  checkName,
  createLocks,
  missingFile,
  fenceFiles,
  filesClosed,
  isFilesGone,
  readJsonState,
  readJsonOrNull,
  writeJsonState,
};
