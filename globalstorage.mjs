// format.js

const RESERVED_KEYS = ['__proto__', 'constructor', 'prototype'];
const MAX_JSON_DEPTH = 64;
const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const DIGEST = /^[0-9a-f]{64}$/;
const SEGMENT = /^[A-Za-z0-9._-]{1,200}$/;
const HEX = Array.from({ length: 256 }, (_, i) =>
  i.toString(16).padStart(2, '0'),
);
const MAX_RECORD_ID_BYTES = 1024;
const MAX_REPLICA_BYTES = 256;
const formatEncoder = new TextEncoder();

const codedError = (code, message, options) => {
  const error = new Error(message, options);
  error.code = code;
  return error;
};

const isUuid = (value) => typeof value === 'string' && UUID.test(value);

const isDigest = (value) => typeof value === 'string' && DIGEST.test(value);

// Strictly ascending, so without duplicates
const isSortedList = (list, isItem, max = Infinity) => {
  if (!Array.isArray(list) || list.length > max) return false;
  for (let i = 0; i < list.length; i++) {
    if (!isItem(list[i])) return false;
    if (i > 0 && list[i - 1] >= list[i]) return false;
  }
  return true;
};

const isSortedDigests = (list, max) => isSortedList(list, isDigest, max);

const isSegment = (value) => {
  const isName = typeof value === 'string' && SEGMENT.test(value);
  return isName && value !== '.' && value !== '..';
};

const isPlainObject = (value) => {
  if (typeof value !== 'object' || value === null) return false;
  const prototype = Object.getPrototypeOf(value);
  if (prototype === null || prototype === Object.prototype) return true;
  if (Object.getPrototypeOf(prototype) !== null) return false;
  const constructor = Object.getOwnPropertyDescriptor(
    prototype,
    'constructor',
  )?.value;
  return (
    typeof constructor === 'function' &&
    Function.prototype.toString.call(constructor) ===
      Function.prototype.toString.call(Object)
  );
};

// A string without lone surrogates
const isString = (value) => typeof value === 'string' && value.isWellFormed();

// A counter, size or time: a safe integer from zero
const isNatural = (value) => Number.isSafeInteger(value) && value >= 0;

// A well-formed string of 1 to `max` UTF-8 bytes
const isBoundedText = (value, max) =>
  typeof value === 'string' &&
  value.length > 0 &&
  value.length <= max &&
  isString(value) &&
  formatEncoder.encode(value).length <= max;

// Record ids are compared exactly: no normalization, folding or trimming
const isRecordId = (value) => isBoundedText(value, MAX_RECORD_ID_BYTES);

// The label an application attests for a replica that holds a grant
const isReplicaLabel = (value) => isBoundedText(value, MAX_REPLICA_BYTES);

const hasExactKeys = (object, names) => {
  if (!isPlainObject(object)) return false;
  if (Object.keys(object).length !== names.length) return false;
  for (let i = 0; i < names.length; i++) {
    if (!Object.hasOwn(object, names[i])) return false;
  }
  return true;
};

const isJson = (value, depth = 0) => {
  if (value === null || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (typeof value === 'string') return isString(value);
  if (depth > MAX_JSON_DEPTH) return false;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      if (!isJson(value[i], depth + 1)) return false;
    }
    return true;
  }
  if (!isPlainObject(value)) return false;
  const keys = Object.keys(value);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    if (RESERVED_KEYS.includes(key) || !isString(key)) return false;
    if (!isJson(value[key], depth + 1)) return false;
  }
  return true;
};

const canonicalNumber = (value) => {
  if (!Number.isFinite(value)) throw new TypeError('Non-finite number');
  return Object.is(value, -0) ? '0' : JSON.stringify(value);
};

const canonicalString = (value) => {
  if (!isString(value)) throw new TypeError('Malformed Unicode string');
  return JSON.stringify(value);
};

// One recursive function: objects and arrays recurse into canonicalValue
const canonicalValue = (value, depth) => {
  if (value === null) return 'null';
  if (value === true) return 'true';
  if (value === false) return 'false';
  const type = typeof value;
  if (type === 'number') return canonicalNumber(value);
  if (type === 'string') return canonicalString(value);
  if (depth > MAX_JSON_DEPTH) throw new TypeError('JSON nesting too deep');
  if (Array.isArray(value)) {
    const items = new Array(value.length);
    for (let i = 0; i < value.length; i++) {
      const item = value[i];
      if (item === undefined) throw new TypeError('Undefined array item');
      items[i] = canonicalValue(item, depth + 1);
    }
    return `[${items.join(',')}]`;
  }
  if (!isPlainObject(value)) throw new TypeError('Not a plain JSON object');
  const keys = Object.keys(value).sort();
  const pairs = [];
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    if (RESERVED_KEYS.includes(key)) throw new TypeError('Reserved key');
    const item = value[key];
    if (item === undefined) throw new TypeError('Undefined object member');
    pairs.push(`${canonicalString(key)}:${canonicalValue(item, depth + 1)}`);
  }
  return `{${pairs.join(',')}}`;
};

const canonical = (value) => canonicalValue(value, 0);

// The JSON array text of the parts: it quotes and escapes each part, so
// component boundaries are kept and JSON.parse returns the parts
const compoundId = (...parts) => {
  if (parts.length === 0) throw new TypeError('Compound id requires parts');
  if (!parts.every(isString)) throw new TypeError('Invalid compound id part');
  const id = canonical(parts);
  if (!isRecordId(id)) {
    throw new RangeError(`Compound id exceeds ${MAX_RECORD_ID_BYTES} bytes`);
  }
  return id;
};

// A list member's canonical text at its nesting depth: a large member is
// serialized once and joined into several digests
const canonicalItem = (item, depth = 1) => {
  if (item === undefined) throw new TypeError('Undefined array item');
  return canonicalValue(item, depth);
};

const copyJson = (value) => JSON.parse(canonical(value));

// Equal JSON values; the caller's absent marker equals only itself
const sameJson = (a, b, absent = undefined) =>
  a === b || (a !== absent && b !== absent && canonical(a) === canonical(b));

// First index whose item is not before the target in a partitioned list
const partitionPoint = (list, isBefore) => {
  let low = 0;
  let high = list.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (isBefore(list[middle])) low = middle + 1;
    else high = middle;
  }
  return low;
};

const canonicalBytes = (value) => formatEncoder.encode(canonical(value));

// Page budgets count UTF-16 code units of the JSON text, as held in memory
const textCost = (json) => json.length * 2;

const jsonCost = (value) => textCost(JSON.stringify(value));

const toHex = (bytes) => {
  let hex = '';
  for (let i = 0; i < bytes.length; i++) hex += HEX[bytes[i]];
  return hex;
};

const fromHex = (hex) => {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
};

const sha256 = async (bytes) => {
  const hash = await crypto.subtle.digest('SHA-256', bytes);
  return toHex(new Uint8Array(hash));
};

const domainBytes = (domain, value) =>
  formatEncoder.encode(`${domain}\n${canonical(value)}`);

const digestText = (domain, text) =>
  sha256(formatEncoder.encode(`${domain}\n${text}`));

const digest = (domain, value) => digestText(domain, canonical(value));

// Self-contained: the browser I/O worker receives its source text. Evicts
// from the front of a Map or Set, which iterates in insertion order
const trimOldest = (collection, capacity) => {
  while (collection.size > capacity) {
    collection.delete(collection.keys().next().value);
  }
};

// The set a map holds under the key, created when there is none
const nestedSet = (map, key) => {
  let set = map.get(key);
  if (!set) {
    set = new Set();
    map.set(key, set);
  }
  return set;
};

// A failing application callback is reported as uncaught, and the code that
// called it goes on
const throwLater = (error) => {
  queueMicrotask(() => {
    throw error;
  });
};

const oldestKey = (collection) => collection.keys().next().value;

// A file name without its .json extension, or '' for any other file
const jsonStem = (name) => (name.endsWith('.json') ? name.slice(0, -5) : '');

const readField = (value, path) => {
  let node = value;
  for (let i = 0; i < path.length; i++) {
    const key = path[i];
    const isNode = typeof node === 'object' && node !== null;
    node = isNode && Object.hasOwn(node, key) ? node[key] : undefined;
    if (node === undefined) break;
  }
  return node;
};

const fieldPath = (field) => (Array.isArray(field) ? field : field.split('.'));

const createUuid = () => crypto.randomUUID();

// Settles with the task, or rejects with the abort reason when the signal
// aborts first; a task that ignores the signal is left to settle on its own
const untilAborted = (task, signal) => {
  if (!signal) return Promise.resolve(task);
  return new Promise((resolve, reject) => {
    const stop = () => reject(signal.reason);
    if (signal.aborted) stop();
    else signal.addEventListener('abort', stop, { once: true });
    Promise.resolve(task)
      .then(resolve, reject)
      .finally(() => signal.removeEventListener('abort', stop));
  });
};

// A turn of the event loop: memory files answer without one, so a long
// run of tasks gives way to the work beside it
const nextTurn = () =>
  new Promise((resolve) => {
    const schedule = globalThis.setImmediate ?? globalThis.setTimeout;
    schedule(resolve);
  });

// Tasks that do not depend on each other, at most `limit` at once (each
// file one holds a descriptor), each after a turn of the event loop. The
// first failure is thrown after all have settled, so nothing runs on
// after it; otherwise their values in order
const runAll = async (tasks, limit = 64) => {
  const values = new Array(tasks.length);
  let failure = null;
  let next = 0;
  const work = async () => {
    while (next < tasks.length) {
      const at = next++;
      await nextTurn();
      try {
        values[at] = await tasks[at]();
      } catch (error) {
        failure ??= { error };
      }
    }
  };
  const workers = [];
  const count = Math.min(limit, tasks.length);
  for (let i = 0; i < count; i++) workers.push(work());
  await Promise.all(workers);
  if (failure !== null) throw failure.error;
  return values;
};

// Either signal may be absent; the first wins when both are aborted
const combinedSignal = (first, second) => {
  if (!second || first === second) return first;
  return first ? AbortSignal.any([first, second]) : second;
};

// RFC 9562 version 8: a stable record id for content-addressed definitions
const uuidFromDigest = (hex) => {
  const variant = ((parseInt(hex[16], 16) & 0x3) | 0x8).toString(16);
  const parts = [
    hex.slice(0, 8),
    hex.slice(8, 12),
    `8${hex.slice(13, 16)}`,
    variant + hex.slice(17, 20),
    hex.slice(20, 32),
  ];
  return parts.join('-');
};

// fsi-common.js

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
    measure: io(files.measure),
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

// fsi-memory.js

const encoder = new TextEncoder();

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
      throw codedError('ECORRUPT', 'Confirmed binary bytes are missing');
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
    open: (folder, body) => ({
      read: (offset, length) => binaryRead(folder, body, offset, length),
    }),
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

  const read = async (folder, name) =>
    folders.get(checkFolder(folder))?.get(checkName(name));

  const list = async (folder) => {
    const names = folders.get(checkFolder(folder));
    return names ? Array.from(names.keys()) : [];
  };

  // Direct children of a folder (the root by default). Bodies are listed
  // beside the text files of their folder. Nothing is on disk here.
  const measure = async (folder) => {
    const prefix = folder === undefined ? '' : `${checkFolder(folder)}/`;
    const found = new Map();
    const note = (path, size) => {
      if (!path.startsWith(prefix)) return;
      const rest = path.slice(prefix.length);
      const slash = rest.indexOf('/');
      if (slash < 0) {
        found.set(rest, { name: rest, kind: 'file', size, allocated: null });
        return;
      }
      const name = rest.slice(0, slash);
      if (!found.has(name)) found.set(name, { name, kind: 'folder' });
    };
    // Names hold no slash: only folders under the prefix have its files
    for (const [path, names] of folders) {
      if (!`${path}/`.startsWith(prefix)) continue;
      for (const [name, text] of names) {
        note(`${path}/${name}`, encoder.encode(text).length);
      }
    }
    for (const [path, item] of bodies) note(path, item.length);
    return Array.from(found.values());
  };

  return {
    root: 'memory',
    estimate: async () => null,
    measure,
    read,
    async write(folder, name, text, options = {}) {
      options.signal?.throwIfAborted();
      folderOf(folder).set(checkName(name), text);
    },
    async remove(folder, name) {
      folders.get(checkFolder(folder))?.delete(checkName(name));
    },
    async move(fromFolder, toFolder, names, options = {}) {
      checkMoves(names);
      const source = folders.get(checkFolder(fromFolder));
      checkFolder(toFolder);
      for (const [from, to] of names) {
        options.signal?.throwIfAborted();
        const text = source?.get(from);
        if (text === undefined) throw missingFile(fromFolder, from);
        if (fromFolder === toFolder && from === to) continue;
        folderOf(toFolder).set(to, text);
        source.delete(from);
      }
    },
    list,
    async readFolder(folder) {
      const names = await list(folder);
      return { names, read: (name) => read(folder, name) };
    },
    lock: locks.lock,
    tryLock: locks.tryLock,
    protect: async (task) => task(),
    binary,
    async close() {
      folders.clear();
      bodies.clear();
    },
  };
};

// ownership.js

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
  if (signal?.aborted) stop();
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
        : await untilAborted(current.ready.promise, signal);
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
    port.postMessage({ protocol: IO_PROTOCOL, type: 'welcome', ...token });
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
    const message = {
      protocol: IO_PROTOCOL,
      type: 'run',
      id,
      token,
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
    if (await this.confirmStale()) throw staleOwner();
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

// fsi-browser.js

const PART_SIZE = 4 * 1024 * 1024;
const PART_GROUP = 4;
const FOLDER_CACHE = 1024;
const PART_CACHE = 1024;
const PART_BATCH = 64;
const MOVE_GROUP = 16;
const PART_PATTERN = /^([0-9]{6,})\.bin$/;
const LOCKED_DELAYS = [5, 20, 80, 320, 1000];

const whenFound = async (operation, fallback) => {
  try {
    return await operation();
  } catch (error) {
    if (error.name === 'NotFoundError') return fallback;
    throw error;
  }
};

// Waits for every operation, then rethrows the first failure
const settleAll = async (operations) => {
  const results = await Promise.allSettled(operations);
  const failure = results.find((result) => result.status === 'rejected');
  if (failure) throw failure.reason;
};

const partName = (index) => `${`${index}`.padStart(6, '0')}.bin`;

const partIndex = (name) => {
  const match = PART_PATTERN.exec(name);
  if (match === null) return -1;
  const index = Number(match[1]);
  return Number.isSafeInteger(index) && partName(index) === name ? index : -1;
};

// The file changes when the writable closes, or not at all
const changeFile = async (handle, keepExistingData, change) => {
  const writable = await handle.createWritable({ keepExistingData });
  try {
    await change(writable);
    await writable.close();
  } catch (error) {
    await writable.abort().catch(() => {});
    throw error;
  }
};

const publish = (handle, data, position, signal) => {
  const isPart = position !== undefined;
  const chunk = isPart ? { type: 'write', position, data } : data;
  return changeFile(handle, isPart, async (writable) => {
    await writable.write(chunk);
    signal?.throwIfAborted();
  });
};

const writeText = async (directory, name, text, signal) => {
  const existing = () => directory.getFileHandle(name);
  const found = await whenFound(existing, null);
  if (found) {
    await publish(found, text, undefined, signal);
    return;
  }
  const { prototype } = globalThis.FileSystemFileHandle;
  const isMovable = typeof prototype.move === 'function';
  const created = isMovable ? TEMP_PREFIX + crypto.randomUUID() : name;
  const handle = await directory.getFileHandle(created, { create: true });
  try {
    await publish(handle, text, undefined, signal);
    if (isMovable) await handle.move(directory, name);
  } catch (error) {
    await whenFound(() => directory.removeEntry(created));
    throw error;
  }
};

const truncateFile = (handle, size) =>
  changeFile(handle, true, (writable) => writable.truncate(size));

const lockedDelay = (ms, signal) =>
  new Promise((resolve, reject) => {
    let timer = null;
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });

// An executor the owner took a task back from may hold the sync access
// handle of a part a moment longer. It writes the same task's bytes or
// nothing, so the owner waits for the file within a bound
const whenUnlocked = async (operation, signal) => {
  for (let attempt = 0; ; attempt++) {
    try {
      return await operation();
    } catch (error) {
      if (error?.name !== 'NoModificationAllowedError') throw error;
      if (attempt === LOCKED_DELAYS.length) {
        const message = 'Binary part is locked by another writer';
        throw codedError('EBUSY', message, { cause: error });
      }
    }
    signal?.throwIfAborted();
    await lockedDelay(LOCKED_DELAYS[attempt], signal);
  }
};

// The owner writes parts itself through createWritable when no executor is
// attached or an executor refused the task
const writeOwnParts = async (directory, parts, bytes, signal) => {
  const write = async ({ name, start, end, position, size }) => {
    const handle = await directory.getFileHandle(name, { create: true });
    if (!bytes) return whenUnlocked(() => truncateFile(handle, size), signal);
    const data = bytes.subarray(start, end);
    const at = size === PART_SIZE ? undefined : position;
    return whenUnlocked(() => publish(handle, data, at, signal), signal);
  };
  for (let i = 0; i < parts.length; i += PART_GROUP) {
    await settleAll(parts.slice(i, i + PART_GROUP).map(write));
  }
};

const openRoot = async (name, ownership, platform) => {
  const storageRoot = await platform.storage.getDirectory();
  const rootName = ROOT_PREFIX + name;
  const createRoot = () =>
    storageRoot.getDirectoryHandle(rootName, { create: true });
  const root = await ownership.gate.native(createRoot);
  const { lock, tryLock } = createLocks();

  // Only body folders are ever removed, so every other handle stays valid
  const folders = new Map();

  const remember = (location, directory) => {
    trimOldest(folders, FOLDER_CACHE - 1);
    folders.set(location, directory);
  };

  const resolveFolder = async (folder, isCreate) => {
    const known = folders.get(checkFolder(folder));
    if (known) return known;
    const parts = folder.split('/');
    let directory = root;
    let location = '';
    for (let i = 0; i < parts.length; i++) {
      location = i === 0 ? parts[i] : `${location}/${parts[i]}`;
      const cached = folders.get(location);
      if (cached) {
        directory = cached;
        continue;
      }
      const options = { create: isCreate };
      directory = await directory.getDirectoryHandle(parts[i], options);
      remember(location, directory);
    }
    return directory;
  };

  const findFolder = (folder) =>
    whenFound(() => resolveFolder(folder, false), null);

  const resolveBody = async (folder, body, isCreate) => {
    const parent = await resolveFolder(folder, isCreate);
    const options = { create: isCreate };
    return parent.getDirectoryHandle(checkName(body), options);
  };

  const findBody = (folder, body) =>
    whenFound(() => resolveBody(folder, body, false), null);

  const readText = async (directory, fileName) => {
    const getFile = async () => {
      const handle = await directory.getFileHandle(checkName(fileName));
      return handle.getFile();
    };
    const file = directory ? await whenFound(getFile, null) : null;
    return file ? file.text() : undefined;
  };

  const readFolder = async (folder, retain = true) => {
    const directory = await findFolder(folder);
    const names = [];
    const handles = retain ? new Map() : null;
    if (directory) {
      for await (const entry of directory.values()) {
        if (entry.kind !== 'file') continue;
        if (entry.name.startsWith(TEMP_PREFIX)) continue;
        names.push(entry.name);
        if (handles && handles.size < 256) handles.set(entry.name, entry);
      }
    }
    const read = async (name) => {
      const valid = checkName(name);
      const handle = handles?.get(valid);
      if (handle) {
        handles.delete(name);
        const file = await whenFound(() => handle.getFile(), null);
        if (file) return file.text();
      }
      return readText(directory, name);
    };
    return { names, read };
  };

  const bodyFolder = (folder, body) =>
    `${checkFolder(folder)}/${checkName(body)}`;

  const partsOf = (offset, length) => {
    const parts = [];
    for (let start = 0; start < length;) {
      const position = offset + start;
      const index = Math.floor(position / PART_SIZE);
      const within = position % PART_SIZE;
      const end = start + Math.min(length - start, PART_SIZE - within);
      const isWhole = within === 0 && end - start === PART_SIZE;
      const size = isWhole ? PART_SIZE : undefined;
      const name = partName(index);
      parts.push({ index, name, start, end, position: within, size });
      start = end;
    }
    return parts;
  };

  // Parts are locked in ascending order, like every other writer
  const lockParts = (folder, body, parts, fn) => {
    const location = bodyFolder(folder, body);
    const locked = parts.reduceRight((inner, { index }) => {
      const key = `part:${location}:${index}`;
      return () => lock(key, 'exclusive', inner);
    }, fn);
    return locked();
  };

  const lengthOf = (parts) => parts[parts.length - 1].end;

  // Parts go to an attached executor. The owner writes them itself when
  // none is attached, when one refuses, or when one dies with the task
  const delegateParts = async (directory, task, options) => {
    const { folder, body, parts, bytes } = task;
    const { signal, transfer = false } = options;
    signal?.throwIfAborted();
    if (parts.length === 0) return;
    if (!ownership.hasExecutors()) {
      await writeOwnParts(directory, parts, bytes, signal);
      return;
    }
    const isExact =
      bytes === null || bytes.byteLength === bytes.buffer.byteLength;
    const data = isExact ? bytes : bytes.slice();
    const isTransfer = bytes !== null && (transfer === true || !isExact);
    const sent = { folder, body, parts, bytes: data, isTransfer };
    // Only the owner creates parts: an executor opens them and writes
    // nothing to a part that is gone
    const create = ({ name }) =>
      directory.getFileHandle(name, { create: true });
    await settleAll(parts.map(create));
    if (await ownership.delegate(sent)) return;
    // A view that was not exact went as a copy, so the caller's bytes stay
    const own = transfer === true && isExact ? sent.bytes : bytes;
    if (own !== null && own.byteLength < lengthOf(parts)) {
      throw codedError('EUNAVAILABLE', 'Transferred binary bytes are gone');
    }
    await writeOwnParts(directory, parts, own, signal);
  };

  const writeParts = (directory, task, options) => {
    const { folder, body, parts } = task;
    const run = () => delegateParts(directory, task, options);
    const delegable = () => ownership.runDelegable(folder, run);
    return lockParts(folder, body, parts, delegable);
  };

  const partFile = (directory, index) => {
    if (!directory) return null;
    const getFile = async () => {
      const handle = await directory.getFileHandle(partName(index));
      return handle.getFile();
    };
    return whenFound(getFile, null);
  };

  // Snapshots are kept only by the readers of bodies that cannot change
  // while they are open
  const bodyParts = (folder, body, capacity = 0) => {
    let directory = null;
    const files = capacity ? new Map() : null;
    return async (index) => {
      const known = files?.get(index);
      if (known) return known;
      directory ??= await findBody(folder, body);
      const file = await partFile(directory, index);
      if (file && files) {
        trimOldest(files, capacity - 1);
        files.set(index, file);
      }
      return file;
    };
  };

  const partSlice = async (fileOf, index, offset, length) => {
    const file = await fileOf(index);
    if (!file || file.size < offset + length) {
      throw codedError('ECORRUPT', 'Confirmed binary bytes are missing');
    }
    return file.slice(offset, offset + length);
  };

  const readParts = async (fileOf, offset, length) => {
    if (length === 0) return new Uint8Array(0);
    const firstIndex = Math.floor(offset / PART_SIZE);
    const firstOffset = offset % PART_SIZE;
    if (firstOffset + length <= PART_SIZE) {
      const slice = await partSlice(fileOf, firstIndex, firstOffset, length);
      return new Uint8Array(await slice.arrayBuffer());
    }
    const bytes = new Uint8Array(length);
    const parts = partsOf(offset, length);
    const read = async ({ index, position, start, end }) => {
      const slice = await partSlice(fileOf, index, position, end - start);
      bytes.set(new Uint8Array(await slice.arrayBuffer()), start);
    };
    for (let i = 0; i < parts.length; i += PART_GROUP) {
      await settleAll(parts.slice(i, i + PART_GROUP).map(read));
    }
    return bytes;
  };

  const blobParts = async (fileOf, size, type) => {
    const pieces = [];
    for (let first = 0; first * PART_SIZE < size; first += PART_BATCH) {
      const batch = [];
      for (let i = first; i < first + PART_BATCH && i * PART_SIZE < size; i++) {
        const length = Math.min(PART_SIZE, size - i * PART_SIZE);
        batch.push(partSlice(fileOf, i, 0, length));
      }
      const slices = await Promise.all(batch);
      pieces.push(...slices);
    }
    return new Blob(pieces, { type });
  };

  const binaryRead = (folder, body, offset, length) =>
    readParts(bodyParts(folder, body), offset, length);

  const binary = {
    async write(folder, body, offset, bytes, options = {}) {
      const directory = await resolveBody(folder, body, true);
      const parts = partsOf(offset, bytes.byteLength);
      const task = { folder, body, parts, bytes };
      await writeParts(directory, task, options);
    },
    read: binaryRead,
    open(folder, body) {
      const fileOf = bodyParts(folder, body, PART_CACHE);
      return {
        read: (offset, length) => readParts(fileOf, offset, length),
        blob: (size, type) => blobParts(fileOf, size, type),
      };
    },
    async size(folder, body) {
      const directory = await findBody(folder, body);
      if (!directory) return -1;
      let last = null;
      let highest = -1;
      for await (const entry of directory.values()) {
        if (entry.kind !== 'file') continue;
        const index = partIndex(entry.name);
        if (index <= highest) continue;
        highest = index;
        last = entry;
      }
      if (last === null) return 0;
      const file = await last.getFile();
      return highest * PART_SIZE + file.size;
    },
    async truncate(folder, body, size) {
      const directory = await resolveBody(folder, body, true);
      const keep = Math.ceil(size / PART_SIZE);
      for await (const entry of directory.values()) {
        if (entry.kind === 'file' && partIndex(entry.name) >= keep) {
          await directory.removeEntry(entry.name);
        }
      }
      const tail = size % PART_SIZE;
      if (tail === 0) return;
      const index = keep - 1;
      const parts = [{ index, name: partName(index), size: tail }];
      const task = { folder, body, parts, bytes: null };
      await writeParts(directory, task, {});
    },
    async remove(folder, body) {
      const parent = await findFolder(folder);
      if (!parent) return;
      const options = { recursive: true };
      await whenFound(() => parent.removeEntry(checkName(body), options));
    },
    async bodies(folder) {
      const directory = await findFolder(folder);
      if (!directory) return [];
      const names = [];
      for await (const entry of directory.values()) {
        if (entry.kind === 'directory') names.push(entry.name);
      }
      return names;
    },
  };

  return {
    root: rootName,
    indexedDB: true,
    async estimate() {
      const estimate = await platform.storage.estimate?.();
      if (estimate === undefined) return null;
      const { usage, quota } = estimate;
      if (!Number.isFinite(usage) || !Number.isFinite(quota)) return null;
      return { usage, quota, available: Math.max(0, quota - usage) };
    },
    // Direct children of a folder (the root by default). OPFS does not expose
    // allocated disk space.
    async measure(folder) {
      const directory = folder === undefined ? root : await findFolder(folder);
      const result = [];
      if (!directory) return result;
      for await (const entry of directory.values()) {
        const { name } = entry;
        if (entry.kind === 'directory') {
          result.push({ name, kind: 'folder' });
          continue;
        }
        const file = await whenFound(() => entry.getFile(), null);
        if (file) {
          result.push({ name, kind: 'file', size: file.size, allocated: null });
        }
      }
      return result;
    },
    async read(folder, fileName) {
      return readText(await findFolder(folder), fileName);
    },
    // A file that exists keeps its text until the new one is complete. A new
    // one is written under a temporary name and moved: a context that ends
    // in between leaves a temporary that list() hides, never an empty file.
    // Writes of one file take turns: browsers refuse a move onto a file that
    // another write holds
    async write(folder, fileName, text, { signal } = {}) {
      const name = checkName(fileName);
      const key = `file:${checkFolder(folder)}/${name}`;
      const put = async () => {
        const directory = await resolveFolder(folder, true);
        await writeText(directory, name, text, signal);
      };
      await lock(key, 'exclusive', put);
    },
    async remove(folder, fileName) {
      const directory = await findFolder(folder);
      if (!directory) return;
      await whenFound(() => directory.removeEntry(checkName(fileName)));
    },
    // Both folders are resolved once and entries move a group at a time.
    // A browser without a native move writes the target and then removes
    // the source: a crash between them leaves the file at both, and one
    // inside the write may leave a target it created empty. A write that
    // fails removes such a target
    async move(fromFolder, toFolder, names, { signal } = {}) {
      checkMoves(names);
      const source = await findFolder(fromFolder);
      const target = await resolveFolder(toFolder, true);
      const moveOne = async ([from, to]) => {
        signal?.throwIfAborted();
        const find = () => source.getFileHandle(from);
        const handle = source ? await whenFound(find, null) : null;
        if (handle === null) throw missingFile(fromFolder, from);
        if (fromFolder === toFolder && from === to) return;
        if (typeof handle.move === 'function') {
          await handle.move(target, to);
          return;
        }
        const text = await (await handle.getFile()).text();
        const existing = () => target.getFileHandle(to);
        const found = await whenFound(existing, null);
        const isNew = found === null;
        const copy = await target.getFileHandle(to, { create: true });
        try {
          await publish(copy, text, undefined, signal);
        } catch (error) {
          if (isNew) await whenFound(() => target.removeEntry(to));
          throw error;
        }
        await source.removeEntry(from);
      };
      for (let i = 0; i < names.length; i += MOVE_GROUP) {
        await settleAll(names.slice(i, i + MOVE_GROUP).map(moveOne));
      }
    },
    readFolder,
    async list(folder) {
      return (await readFolder(folder, false)).names;
    },
    lock,
    tryLock,
    binary,
    owner: ownership.view,
    async close() {
      await ownership.close();
    },
  };
};

const openOwnerFiles = async (path, options, platform) => {
  if (!isSegment(path)) throw new TypeError(`Invalid storage path: ${path}`);
  const ownership = await acquireOwnership(path, options, platform);
  try {
    const files = await openRoot(path, ownership, platform);
    return fenceFiles(files, ownership.gate);
  } catch (error) {
    await ownership.close();
    throw error;
  }
};

// In the browser a path names one OPFS root, never a host location. Opening
// it acquires ownership of the root for this service worker or window
const openFiles = (path, options = {}) =>
  openOwnerFiles(path, options, platformOf());

// sha256-wasm.js

// Generated by bench/embed-sha256.js from bench/sha256.c.
const sha256Wasm = [
  'AGFzbQEAAAABDANgAAF/YAAAYAF/AAMJCAAAAAABAgIBBAUBcAEBAQUDAQABBggB',
  'fwFBgIABCweBAQgGbWVtb3J5AgAOc2hhMjU2X2NvbnRleHQAABNzaGEyNTZfY29u',
  'dGV4dF9zaXplAAEMc2hhMjU2X2lucHV0AAIRc2hhMjU2X2lucHV0X3NpemUAAwxz',
  'aGEyNTZfcmVzZXQABAtzaGEyNTZfcHVzaAAFDXNoYTI1Nl9maW5pc2gABwqYEwgI',
  'AEGAgoGAAAsFAEHwAAsIAEHwgoGAAAsGAEGAgAILaABBAEIANwOggoGAAEEAQquz',
  'j/yRo7Pw2wA3A5iCgYAAQQBC/6S5iMWR2oKbfzcDkIKBgABBAELy5rvjo6f9p6V/',
  'NwOIgoGAAEEAQufMp9DW0Ouzu383A4CCgYAAQQBBADYC6IKBgAALwgQBBX9BAEEA',
  'KQOggoGAACAArXw3A6CCgYAAAkACQAJAQQAoAuiCgYAAIgENAEHwgoGAACECDAEL',
  'IAFBwABJIQNB8IKBgAAhAgJAAkAgAA0AIAAhBAwBCwJAIAFBP00NACAAIQQMAQtB',
  '8IKBgAAhAgNAQQAgAUEBajYC6IKBgAAgAUGogoGAAGogAi0AADoAACAAQX9qIQQg',
  'AkEBaiECQQAoAuiCgYAAIgFBwABJIQMgAEEBRg0BIAQhACABQcAASQ0ACwsgAw0B',
  'QaiCgYAAEIaAgIAAQQBBADYC6IKBgAAgBCEACwJAIABBwABJDQADQCACEIaAgIAA',
  'IAJBwABqIQIgAEFAaiIAQT9LDQALCyAARQ0AAkACQCAAQQNxIgENACAAIQUMAQsg',
  'AEF8cSEFA0AgAi0AACEEQQBBACgC6IKBgAAiA0EBajYC6IKBgAAgA0GogoGAAGog',
  'BDoAACACQQFqIQIgAUF/aiIBDQALCyAAQQRJDQADQCACLQAAIQBBAEEAKALogoGA',
  'ACIBQQFqNgLogoGAACABQaiCgYAAaiAAOgAAIAJBAWotAAAhAEEAQQAoAuiCgYAA',
  'IgFBAWo2AuiCgYAAIAFBqIKBgABqIAA6AAAgAkECai0AACEAQQBBACgC6IKBgAAi',
  'AUEBajYC6IKBgAAgAUGogoGAAGogADoAACACQQNqLQAAIQBBAEEAKALogoGAACIB',
  'QQFqNgLogoGAACABQaiCgYAAaiAAOgAAIAJBBGohAiAFQXxqIgUNAAsLC/kEARV/',
  'I4CAgIAAQYACayIBJICAgIAAQQAhAgNAIAEgAmoiAyAAIAJqIgQoAAAiBUEYdCAF',
  'QYD+A3FBCHRyIAVBCHZBgP4DcSAFQRh2cnI2AgAgA0EEaiAEQQRqKAAAIgVBGHQg',
  'BUGA/gNxQQh0ciAFQQh2QYD+A3EgBUEYdnJyNgIAIAJBCGoiAkHAAEcNAAtBACED',
  'IAEoAgAhBANAIAEgA2oiAkHAAGogAkEEaigCACIFQRl3IAVBDndzIAVBA3ZzIARq',
  'IAJBJGooAgBqIAJBOGooAgAiAkEPdyACQQ13cyACQQp2c2o2AgAgBSEEIANBBGoi',
  'A0HAAUcNAAtBACEEQQAoAoCCgYAAIgYhB0EAKAKEgoGAACIIIQVBACgCiIKBgAAi',
  'CSEDQQAoApyCgYAAIgohC0EAKAKYgoGAACIMIQ1BACgClIKBgAAiDiEPQQAoApCC',
  'gYAAIhAhEUEAKAKMgoGAACISIRMDQCADIQAgBSEDIAciBUEedyAFQRN3cyAFQQp3',
  'cyAFIAMgAHNxIAMgAHFzaiALIBEiAkEadyACQRV3cyACQQd3c2ogDSIUIAJBf3Nx',
  'IA8iFSACcXJqIARBgICBgABqKAIAaiABIARqKAIAaiIRaiEHIBEgE2ohESAUIQsg',
  'FSENIAIhDyAAIRMgBEEEaiIEQYACRw0AC0EAIBQgCmo2ApyCgYAAQQAgFSAMajYC',
  'mIKBgABBACACIA5qNgKUgoGAAEEAIBEgEGo2ApCCgYAAQQAgACASajYCjIKBgABB',
  'ACADIAlqNgKIgoGAAEEAIAUgCGo2AoSCgYAAQQAgByAGajYCgIKBgAAgAUGAAmok',
  'gICAgAALzggCBH8BfkEAQQAoAuiCgYAAIgBBAWo2AuiCgYAAIABBqIKBgABqQYAB',
  'OgAAAkACQAJAQQAoAuiCgYAAIgFBOUkNAAJAIAFBP0sNAEEAIAFBAWoiADYC6IKB',
  'gAAgAUGogoGAAGpBADoAACAAQcAARg0AQQAgAUECaiIANgLogoGAACABQamCgYAA',
  'akEAOgAAIABBwABGDQBBACABQQNqIgA2AuiCgYAAIAFBqoKBgABqQQA6AAAgAEHA',
  'AEYNAEEAIAFBBGoiADYC6IKBgAAgAUGrgoGAAGpBADoAACAAQcAARg0AQQAgAUEF',
  'aiIANgLogoGAACABQayCgYAAakEAOgAAIABBwABGDQBBACABQQZqIgA2AuiCgYAA',
  'IAFBrYKBgABqQQA6AAAgAEHAAEYNAEEAIAFBB2o2AuiCgYAAIAFBroKBgABqQQA6',
  'AAALQaiCgYAAEIaAgIAAQQAhAQwBCyABQThGDQELIAEhAAJAQQAgAWtBA3EiAkUN',
  'ACABIQMDQEEAIANBAWoiADYC6IKBgAAgA0GogoGAAGpBADoAACAAIQMgAkF/aiIC',
  'DQALCyABQUtqQQNJDQADQEEAIABBAWo2AuiCgYAAIABBqIKBgABqQQA6AABBACAA',
  'QQJqNgLogoGAACAAQamCgYAAakEAOgAAQQAgAEEDajYC6IKBgAAgAEGqgoGAAGpB',
  'ADoAAEEAIABBBGoiAzYC6IKBgAAgAEGrgoGAAGpBADoAACADIQAgA0E4Rw0ACwtB',
  'AEEAKQOggoGAACIEQjuGIARCK4ZCgICAgICAwP8Ag4QgBEIbhkKAgICAgOA/gyAE',
  'QguGQoCAgIDwH4OEhCAEQgWIQoCAgPgPgyAEQhWIQoCA/AeDhCAEQiWIQoD+A4Mg',
  'BEIDhkI4iISEhDcD4IKBgABBqIKBgAAQhoCAgABBAEEAKAKAgoGAACIAQRh0IABB',
  'gP4DcUEIdHIgAEEIdkGA/gNxIABBGHZycjYC8IKBgABBAEEAKAKEgoGAACIAQRh0',
  'IABBgP4DcUEIdHIgAEEIdkGA/gNxIABBGHZycjYC9IKBgABBAEEAKAKIgoGAACIA',
  'QRh0IABBgP4DcUEIdHIgAEEIdkGA/gNxIABBGHZycjYC+IKBgABBAEEAKAKMgoGA',
  'ACIAQRh0IABBgP4DcUEIdHIgAEEIdkGA/gNxIABBGHZycjYC/IKBgABBAEEAKAKQ',
  'goGAACIAQRh0IABBgP4DcUEIdHIgAEEIdkGA/gNxIABBGHZycjYCgIOBgABBAEEA',
  'KAKUgoGAACIAQRh0IABBgP4DcUEIdHIgAEEIdkGA/gNxIABBGHZycjYChIOBgABB',
  'AEEAKAKYgoGAACIAQRh0IABBgP4DcUEIdHIgAEEIdkGA/gNxIABBGHZycjYCiIOB',
  'gABBAEEAKAKcgoGAACIAQRh0IABBgP4DcUEIdHIgAEEIdkGA/gNxIABBGHZycjYC',
  'jIOBgAALC4kCAQBBgIABC4ACmC+KQpFEN3HP+8C1pdu16VvCVjnxEfFZpII/ktVe',
  'HKuYqgfYAVuDEr6FMSTDfQxVdF2+cv6x3oCnBtybdPGbwcFpm+SGR77vxp3BD8yh',
  'DCRvLOktqoR0StypsFzaiPl2UlE+mG3GMajIJwOwx39Zv/ML4MZHkafVUWPKBmcp',
  'KRSFCrcnOCEbLvxtLE0TDThTVHMKZbsKanYuycKBhSxykqHov6JLZhqocItLwqNR',
  'bMcZ6JLRJAaZ1oU1DvRwoGoQFsGkGQhsNx5Md0gntbywNLMMHDlKqthOT8qcW/Nv',
  'Lmjugo90b2OleBR4yIQIAseM+v++kOtsUKT3o/m+8nhxxg==',
].join('');

// sha256-browser.js

const sha256Text = new TextEncoder();
let sha256Engine;

const createSha256Engine = () => {
  const bytes = Uint8Array.from(atob(sha256Wasm), (byte) => byte.charCodeAt(0));
  const module = new WebAssembly.Module(bytes);
  const wasm = new WebAssembly.Instance(module).exports;
  const { buffer } = wasm.memory;
  const state = new Uint8Array(
    buffer,
    wasm.sha256_context(),
    wasm.sha256_context_size(),
  );
  const input = new Uint8Array(
    buffer,
    wasm.sha256_input(),
    wasm.sha256_input_size(),
  );
  return { wasm, state, input };
};

const createHash = (algorithm) => {
  if (algorithm !== 'sha256') throw new TypeError('Unsupported hash algorithm');
  sha256Engine ??= createSha256Engine();
  const { wasm, state, input } = sha256Engine;
  wasm.sha256_reset();
  const context = state.slice();
  let finished = false;
  return {
    update(chunk) {
      if (finished) throw new Error('Digest already called');
      const bytes =
        typeof chunk === 'string' ? sha256Text.encode(chunk) : chunk;
      if (!(bytes instanceof Uint8Array)) {
        throw new TypeError('SHA-256 input must be bytes or a string');
      }
      state.set(context);
      for (let offset = 0; offset < bytes.length; offset += input.length) {
        const block = bytes.subarray(offset, offset + input.length);
        input.set(block);
        wasm.sha256_push(block.length);
      }
      context.set(state);
      return this;
    },
    digest(encoding) {
      if (encoding !== 'hex') {
        throw new TypeError('Expected hex digest encoding');
      }
      if (finished) throw new Error('Digest already called');
      finished = true;
      state.set(context);
      wasm.sha256_finish();
      return toHex(input.subarray(0, 32));
    },
  };
};

// crypto.js

const CRYPTO_FRAME_VERSION = 1;
const CRYPTO_NONCE_BYTES = 12;
const CRYPTO_TAG_BITS = 128;
const CRYPTO_FRAME_HEADER = 1 + CRYPTO_NONCE_BYTES;
const CRYPTO_FRAME_OVERHEAD = CRYPTO_FRAME_HEADER + CRYPTO_TAG_BITS / 8;
const CRYPTO_ENVELOPE_VERSION = 1;
const CRYPTO_SIGNATURE_LENGTH = 86;
const CRYPTO_SECRET_BITS = 256;
const CRYPTO_PROBE_BYTES = 32;
const CRYPTO_SESSION_DOMAIN = 'gs:session:1';
const CRYPTO_BASE64_CHUNK = 0x8000;
const CRYPTO_BASE64URL = /^[A-Za-z0-9_-]*$/;
const CRYPTO_BASE64URL_DIGITS =
  'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
// Unused low bits of the last digit, by unpadded text length % 4
const CRYPTO_SPARE_BITS = [0, 0, 0b1111, 0b11];
const CRYPTO_DOMAIN = /^[\x21-\x7e]{1,128}$/;
const CRYPTO_PEM = /^-----BEGIN ([A-Z ]+)-----([^-]+)-----END \1-----$/;
const CRYPTO_PEM_LINE = /.{1,64}/g;
const CRYPTO_WHITESPACE = /\s/g;
const RSA_NEW_BITS = 3072;
const RSA_MIN_BITS = 2048;
const RSA_EXPONENT = new Uint8Array([1, 0, 1]);
const EC_RAW_POINT = 0x04;
const PEM_LABELS = { public: 'PUBLIC KEY', private: 'PRIVATE KEY' };
const DER_FORMATS = { public: 'spki', private: 'pkcs8', secret: 'raw' };
const EXPORT_FORMATS = ['spki', 'pkcs8', 'jwk', 'raw'];
const ECDSA_PARAMS = { name: 'ECDSA', hash: 'SHA-256' };
const OAEP_PARAMS = { name: 'RSA-OAEP' };
const GCM_KEY = { name: 'AES-GCM', length: CRYPTO_SECRET_BITS };
const cryptoEncoder = new TextEncoder();
const cryptoDecoder = new TextDecoder('utf-8', { fatal: true });

const KEY_PROFILES = Object.freeze({
  ed25519: 'Ed25519',
  x25519: 'X25519',
  sign: 'ECDSA-P256-SHA256',
  agree: 'ECDH-P256',
  wrap: 'RSA-OAEP-SHA256',
  data: 'AES-256-GCM',
});

const KEY_IMPORT = {
  ed25519: { name: 'Ed25519' },
  x25519: { name: 'X25519' },
  sign: { name: 'ECDSA', namedCurve: 'P-256' },
  agree: { name: 'ECDH', namedCurve: 'P-256' },
  wrap: { name: 'RSA-OAEP', hash: 'SHA-256' },
  data: { name: 'AES-GCM' },
};

const KEY_GENERATION = {
  ed25519: KEY_IMPORT.ed25519,
  x25519: KEY_IMPORT.x25519,
  sign: KEY_IMPORT.sign,
  agree: KEY_IMPORT.agree,
  wrap: {
    name: 'RSA-OAEP',
    hash: 'SHA-256',
    modulusLength: RSA_NEW_BITS,
    publicExponent: RSA_EXPONENT,
  },
  data: GCM_KEY,
};

const KEY_USAGES = {
  ed25519: { public: ['verify'], private: ['sign'] },
  x25519: { public: [], private: ['deriveBits'] },
  sign: { public: ['verify'], private: ['sign'] },
  agree: { public: [], private: ['deriveBits'] },
  wrap: { public: ['encrypt', 'wrapKey'], private: ['decrypt', 'unwrapKey'] },
  data: { secret: ['encrypt', 'decrypt'] },
};

const KEY_POLICIES = {
  ed25519: () => true,
  x25519: () => true,
  sign: (algorithm) => algorithm.namedCurve === 'P-256',
  agree: (algorithm) => algorithm.namedCurve === 'P-256',
  wrap: (algorithm) => {
    const isHash = algorithm.hash.name === 'SHA-256';
    return isHash && algorithm.modulusLength >= RSA_MIN_BITS;
  },
  data: (algorithm) => algorithm.length === CRYPTO_SECRET_BITS,
};

const cryptoBytes = (data) =>
  data instanceof Uint8Array ? data : new Uint8Array(data);

const cryptoEqual = (a, b) => {
  if (a.length !== b.length) return false;
  let difference = 0;
  for (let i = 0; i < a.length; i++) difference |= a[i] ^ b[i];
  return difference === 0;
};

const cryptoRandom = (length) => {
  const bytes = new Uint8Array(length);
  return crypto.getRandomValues(bytes);
};

const cryptoBase64 = (bytes) => {
  let binary = '';
  for (let i = 0; i < bytes.length; i += CRYPTO_BASE64_CHUNK) {
    const chunk = bytes.subarray(i, i + CRYPTO_BASE64_CHUNK);
    binary += String.fromCharCode.apply(null, chunk);
  }
  return btoa(binary);
};

const cryptoFromBase64 = (base64) => {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
};

const cryptoBase64Url = (data) => {
  const base64 = cryptoBase64(cryptoBytes(data));
  const url = base64.replaceAll('+', '-').replaceAll('/', '_');
  return url.replaceAll('=', '');
};

// Nonzero unused bits in the last digit would alias the same bytes
const isCanonicalBase64Url = (text) => {
  const spare = CRYPTO_SPARE_BITS[text.length % 4];
  return (CRYPTO_BASE64URL_DIGITS.indexOf(text.at(-1)) & spare) === 0;
};

const cryptoFromBase64Url = (text) => {
  const isText = typeof text === 'string' && CRYPTO_BASE64URL.test(text);
  if (!isText) throw new TypeError('Invalid base64url text');
  if (!isCanonicalBase64Url(text)) {
    throw new TypeError('Noncanonical base64url');
  }
  return cryptoFromBase64(text.replaceAll('-', '+').replaceAll('_', '/'));
};

const cryptoToPem = (label, bytes) => {
  const lines = cryptoBase64(bytes).match(CRYPTO_PEM_LINE);
  const header = `-----BEGIN ${label}-----`;
  const footer = `-----END ${label}-----`;
  const pem = [header].concat(lines, [footer]).join('\n');
  return `${pem}\n`;
};

const cryptoFromPem = (text, label) => {
  const match = CRYPTO_PEM.exec(text.trim());
  if (match === null) throw new TypeError('Invalid PEM key');
  if (match[1] !== label) throw new TypeError(`Expected PEM ${label}`);
  const base64 = match[2].replaceAll(CRYPTO_WHITESPACE, '');
  return cryptoFromBase64(base64);
};

const checkPurpose = (purpose) => {
  if (Object.hasOwn(KEY_PROFILES, purpose)) return;
  throw new TypeError(`Unknown key purpose: ${purpose}`);
};

const usagesOf = (purpose, kind) => {
  checkPurpose(purpose);
  const usages = KEY_USAGES[purpose];
  if (Object.hasOwn(usages, kind)) return usages[kind];
  throw new TypeError(`Key purpose ${purpose} has no ${kind} key`);
};

const assertKey = (key, purpose, type) => {
  const algorithm = key?.algorithm;
  const isName = algorithm?.name === KEY_IMPORT[purpose].name;
  const isProfile = isName && key.type === type;
  if (isProfile && KEY_POLICIES[purpose](algorithm)) return;
  throw new TypeError(`Expected ${KEY_PROFILES[purpose]} ${type} key`);
};

const readMaterial = (material, kind, purpose) => {
  if (typeof material === 'string') {
    const label = PEM_LABELS[kind];
    if (label === undefined) throw new TypeError('No PEM form for secrets');
    const data = cryptoFromPem(material, label);
    return { format: DER_FORMATS[kind], data };
  }
  const isBinary = material instanceof Uint8Array;
  if (isBinary || material instanceof ArrayBuffer) {
    const data = cryptoBytes(material);
    const isPoint =
      kind === 'public' &&
      (purpose === 'ed25519' || purpose === 'x25519'
        ? data.length === 32
        : data[0] === EC_RAW_POINT);
    return { format: isPoint ? 'raw' : DER_FORMATS[kind], data };
  }
  if (isPlainObject(material)) return { format: 'jwk', data: material };
  throw new TypeError('Unsupported key material');
};

const generateKeys = async (purpose) => {
  checkPurpose(purpose);
  const usages = KEY_USAGES[purpose];
  const algorithm = KEY_GENERATION[purpose];
  if (purpose === 'data') {
    const secret = usages.secret;
    const secretKey = await crypto.subtle.generateKey(algorithm, true, secret);
    return { publicKey: null, privateKey: null, secretKey };
  }
  const pairUsages = usages.public.concat(usages.private);
  const pair = await crypto.subtle.generateKey(algorithm, true, pairUsages);
  const { publicKey, privateKey } = pair;
  return { publicKey, privateKey, secretKey: null };
};

const importKey = async (material, purpose, kind, options = {}) => {
  const usages = usagesOf(purpose, kind);
  const { format, data } = readMaterial(material, kind, purpose);
  const extractable = kind === 'public' || options.extractable === true;
  const algorithm = KEY_IMPORT[purpose];
  const key = await crypto.subtle.importKey(
    format,
    data,
    algorithm,
    extractable,
    usages,
  );
  assertKey(key, purpose, kind);
  return key;
};

const exportKey = async (key, format) => {
  if (format === 'pem') {
    const label = PEM_LABELS[key.type];
    if (label === undefined) throw new TypeError('No PEM form for secrets');
    const der = await crypto.subtle.exportKey(DER_FORMATS[key.type], key);
    return cryptoToPem(label, new Uint8Array(der));
  }
  if (!EXPORT_FORMATS.includes(format)) {
    throw new TypeError(`Unknown key format: ${format}`);
  }
  const exported = await crypto.subtle.exportKey(format, key);
  return format === 'jwk' ? exported : new Uint8Array(exported);
};

const gcmParams = (iv, context) => {
  const additionalData = canonicalBytes(context);
  return { name: 'AES-GCM', iv, additionalData, tagLength: CRYPTO_TAG_BITS };
};

const sealBytes = async (key, bytes, context) => {
  assertKey(key, 'data', 'secret');
  const iv = cryptoRandom(CRYPTO_NONCE_BYTES);
  const params = gcmParams(iv, context);
  const sealed = await crypto.subtle.encrypt(params, key, bytes);
  const frame = new Uint8Array(CRYPTO_FRAME_HEADER + sealed.byteLength);
  frame[0] = CRYPTO_FRAME_VERSION;
  frame.set(iv, 1);
  frame.set(new Uint8Array(sealed), CRYPTO_FRAME_HEADER);
  return frame;
};

const openBytes = async (key, frame, context) => {
  assertKey(key, 'data', 'secret');
  const isFrame = frame instanceof Uint8Array;
  if (!isFrame || frame.length < CRYPTO_FRAME_OVERHEAD) {
    throw new TypeError('Invalid encrypted frame');
  }
  if (frame[0] !== CRYPTO_FRAME_VERSION) {
    throw codedError(
      'ECIPHER',
      `Unsupported encrypted frame version: ${frame[0]}`,
    );
  }
  const iv = frame.subarray(1, CRYPTO_FRAME_HEADER);
  const params = gcmParams(iv, context);
  const sealed = frame.subarray(CRYPTO_FRAME_HEADER);
  try {
    const plain = await crypto.subtle.decrypt(params, key, sealed);
    return new Uint8Array(plain);
  } catch (error) {
    throw codedError('ECIPHER', 'Cannot open encrypted frame', {
      cause: error,
    });
  }
};

const sealJson = (key, value, context) => {
  const bytes = canonicalBytes(value);
  return sealBytes(key, bytes, context);
};

const openJson = async (key, frame, context) => {
  const bytes = await openBytes(key, frame, context);
  return JSON.parse(cryptoDecoder.decode(bytes));
};

const signedBytes = (domain, value) => {
  const isDomain = typeof domain === 'string' && CRYPTO_DOMAIN.test(domain);
  if (!isDomain) throw new TypeError('Invalid signature domain');
  return domainBytes(domain, value);
};

// The purpose of a signing key by its algorithm: ECDSA P-256 or Ed25519
const signingPurpose = (key, type) => {
  const purpose = key?.algorithm?.name === 'Ed25519' ? 'ed25519' : 'sign';
  assertKey(key, purpose, type);
  return purpose;
};

const SIGNING_PARAMS = { sign: ECDSA_PARAMS, ed25519: 'Ed25519' };

// With the algorithm of the key: ECDSA P-256 or Ed25519, both 64-byte
// signatures over the same domain bytes
const signAs = async (privateKey, domain, value) => {
  const purpose = signingPurpose(privateKey, 'private');
  const data = signedBytes(domain, value);
  const params = SIGNING_PARAMS[purpose];
  const signature = await crypto.subtle.sign(params, privateKey, data);
  return cryptoBase64Url(signature);
};

const verifyAs = async (publicKey, domain, value, signature) => {
  const purpose = signingPurpose(publicKey, 'public');
  const data = signedBytes(domain, value);
  const isText = typeof signature === 'string';
  if (!isText || signature.length !== CRYPTO_SIGNATURE_LENGTH) return false;
  let bytes;
  try {
    bytes = cryptoFromBase64Url(signature);
  } catch {
    return false;
  }
  const params = SIGNING_PARAMS[purpose];
  return crypto.subtle.verify(params, publicKey, bytes, data);
};

// ECDSA P-256 only
const sign = async (privateKey, domain, value) => {
  assertKey(privateKey, 'sign', 'private');
  return signAs(privateKey, domain, value);
};

const verify = async (publicKey, domain, value, signature) => {
  assertKey(publicKey, 'sign', 'public');
  return verifyAs(publicKey, domain, value, signature);
};

const deriveDirectionKey = (material, salt, sender, usage) => {
  const info = cryptoEncoder.encode(`${CRYPTO_SESSION_DOMAIN}\n${sender}`);
  const params = { name: 'HKDF', hash: 'SHA-256', salt, info };
  return crypto.subtle.deriveKey(params, material, GCM_KEY, false, [usage]);
};

const deriveSessionKeys = async (privateKey, peer, transcript, isInitiator) => {
  assertKey(privateKey, 'agree', 'private');
  assertKey(peer, 'agree', 'public');
  if (typeof isInitiator !== 'boolean') {
    throw new TypeError('Session role must be boolean');
  }
  const transcriptBytes = domainBytes(CRYPTO_SESSION_DOMAIN, transcript);
  const salt = await crypto.subtle.digest('SHA-256', transcriptBytes);
  const exchange = { name: 'ECDH', public: peer };
  const bits = CRYPTO_SECRET_BITS;
  const shared = await crypto.subtle.deriveBits(exchange, privateKey, bits);
  const usages = ['deriveKey'];
  const material = await crypto.subtle.importKey(
    'raw',
    shared,
    'HKDF',
    false,
    usages,
  );
  const sendRole = isInitiator ? 'initiator' : 'responder';
  const receiveRole = isInitiator ? 'responder' : 'initiator';
  const sending = deriveDirectionKey(material, salt, sendRole, 'encrypt');
  const receiving = deriveDirectionKey(material, salt, receiveRole, 'decrypt');
  const keys = await Promise.all([sending, receiving]);
  return { send: keys[0], receive: keys[1] };
};

// JSON sealed into a base64url frame for text formats
const sealText = async (key, value, context) =>
  cryptoBase64Url(await sealJson(key, value, context));

const openText = async (key, text, context) =>
  openJson(key, cryptoFromBase64Url(text), context);

const sealEnvelope = async (publicKey, json, context) => {
  assertKey(publicKey, 'wrap', 'public');
  const { secretKey } = await generateKeys('data');
  const wrapped = await crypto.subtle.wrapKey(
    'raw',
    secretKey,
    publicKey,
    OAEP_PARAMS,
  );
  const frame = await sealText(secretKey, json, context);
  const key = cryptoBase64Url(wrapped);
  return { version: CRYPTO_ENVELOPE_VERSION, key, frame };
};

const openEnvelope = async (privateKey, envelope, context) => {
  const isObject = isPlainObject(envelope);
  const isVersion = isObject && envelope.version === CRYPTO_ENVELOPE_VERSION;
  const isFields = isVersion && typeof envelope.key === 'string';
  if (!isFields || typeof envelope.frame !== 'string') {
    throw new TypeError('Invalid encrypted envelope');
  }
  const wrapped = cryptoFromBase64Url(envelope.key);
  assertKey(privateKey, 'wrap', 'private');
  let secretKey;
  try {
    secretKey = await crypto.subtle.unwrapKey(
      'raw',
      wrapped,
      privateKey,
      OAEP_PARAMS,
      KEY_IMPORT.data,
      false,
      KEY_USAGES.data.secret,
    );
    // A wrapped AES-128 key unwraps fine but is not an accepted data key
    assertKey(secretKey, 'data', 'secret');
  } catch (error) {
    throw codedError('ECIPHER', 'Cannot unwrap data key', { cause: error });
  }
  return openText(secretKey, envelope.frame, context);
};

const probeSign = async (publicKey, privateKey) => {
  const data = cryptoRandom(CRYPTO_PROBE_BYTES);
  const algorithm =
    privateKey.algorithm.name === 'Ed25519' ? 'Ed25519' : ECDSA_PARAMS;
  const signature = await crypto.subtle.sign(algorithm, privateKey, data);
  return crypto.subtle.verify(algorithm, publicKey, signature, data);
};

const probeAgree = async (publicKey, privateKey) => {
  const name = privateKey.algorithm.name;
  const probe = await generateKeys(name === 'X25519' ? 'x25519' : 'agree');
  const left = crypto.subtle.deriveBits(
    { name, public: probe.publicKey },
    privateKey,
    CRYPTO_SECRET_BITS,
  );
  const right = crypto.subtle.deriveBits(
    { name, public: publicKey },
    probe.privateKey,
    CRYPTO_SECRET_BITS,
  );
  const secrets = await Promise.all([left, right]);
  return cryptoEqual(cryptoBytes(secrets[0]), cryptoBytes(secrets[1]));
};

const probeWrap = async (publicKey, privateKey) => {
  const { subtle } = crypto;
  const challenge = cryptoRandom(CRYPTO_PROBE_BYTES);
  const sealed = await subtle.encrypt(OAEP_PARAMS, publicKey, challenge);
  const plain = await subtle.decrypt(OAEP_PARAMS, privateKey, sealed);
  return cryptoEqual(challenge, new Uint8Array(plain));
};

const PAIR_PROBES = {
  ed25519: probeSign,
  x25519: probeAgree,
  sign: probeSign,
  agree: probeAgree,
  wrap: probeWrap,
};

const checkKeyPair = async (purpose, publicKey, privateKey) => {
  usagesOf(purpose, 'private');
  assertKey(publicKey, purpose, 'public');
  assertKey(privateKey, purpose, 'private');
  try {
    return await PAIR_PROBES[purpose](publicKey, privateKey);
  } catch {
    return false;
  }
};

// keys.js

const KEYS_FOLDER = 'keys';
const KEYS_SUFFIX = '.json';
const KEYS_CACHE_SIZE = 32;
const KEYS_SEAL_DOMAIN = 'gs:key:2';
const KEYS_ENDORSEMENT_DOMAIN = 'gs:key-endorsement:1';
const UNUSABLE_PUBLIC = ['ENOTFOUND', 'EINVALID', 'EUNTRUSTED'];
const UNENDORSED = Object.freeze({ endorsement: null, proof: null });
const PUBLIC_HISTORY_FIELDS = ['id', 'purpose', 'algorithm', 'versions'];
const PUBLIC_VERSION_FIELDS = [
  'version',
  'created',
  'publicKey',
  'endorsement',
  'proof',
];
const PROTECTION_FILE = 'protection.state';
const PROTECTION_FORMAT = 1;
const PROTECTION_LOCK = 'keys:protection';
const CHECK_BYTES = 16;
const DERIVATION_LIMIT = 4096;

const UNPROTECTED = Object.freeze({
  format: PROTECTION_FORMAT,
  epoch: 0,
  sealed: false,
  check: null,
  derivation: null,
  next: null,
  pending: false,
});

const utf8 = new TextEncoder();

// Keys handed out and the session each one is bound to
const bindings = new WeakMap();
const signers = new WeakSet();

// Lock errors the storage raises itself: a caller can copy the code but
// never the membership
const lockErrors = new WeakSet();
const lockedError = () => {
  const error = codedError('ELOCKED', 'Storage is locked');
  lockErrors.add(error);
  return error;
};
const isLockError = (error) => lockErrors.has(error);
const closedError = () => codedError('ECLOSED', 'Key store is closed');
const keyMissing = (id) => codedError('ENOTFOUND', `Key not found: ${id}`);

const checkSamePurpose = ({ id, purpose }, expected) => {
  if (purpose === expected) return;
  throw codedError('ECONFLICT', `Key ${id} has purpose ${purpose}`);
};

const keyFileName = (id) => {
  const name = `${id}${KEYS_SUFFIX}`;
  if (isSegment(id) && isSegment(name)) return name;
  throw new TypeError(`Invalid key id: ${id}`);
};

const checkUnlockKey = (key) => {
  const algorithm = key?.algorithm;
  const isAes = algorithm?.name === 'AES-GCM' && algorithm.length === 256;
  const isSecret = isAes && key.type === 'secret';
  const usages = isSecret ? key.usages : [];
  if (usages.includes('encrypt') && usages.includes('decrypt')) return;
  throw new TypeError('Unlock key must be an AES-256-GCM encrypt/decrypt key');
};

const isDerivation = (value) => {
  if (value === null) return true;
  try {
    const bytes = utf8.encode(canonical(value));
    return bytes.length <= DERIVATION_LIMIT;
  } catch {
    return false;
  }
};

// The derivation is the application's: stored as given, never interpreted
const checkDerivation = (value, unlockKey) => {
  if (value === null) return null;
  if (unlockKey === null) {
    throw new TypeError('Unprotected keys take no derivation');
  }
  if (!isDerivation(value)) {
    throw new TypeError('Derivation must be JSON of at most 4 KiB');
  }
  return JSON.parse(canonical(value));
};

const isMaterial = (value) => typeof value === 'string' && value.length > 0;

const isProtectionStep = (value) => {
  if (!isPlainObject(value) || !isNatural(value.epoch)) return false;
  const { sealed, check, derivation } = value;
  if (typeof sealed !== 'boolean' || !isDerivation(derivation)) return false;
  if (sealed) return isMaterial(check);
  return check === null && derivation === null;
};

const isProtection = (value) => {
  if (!isProtectionStep(value) || value.format !== PROTECTION_FORMAT) {
    return false;
  }
  const { next, pending } = value;
  if (typeof pending !== 'boolean') return false;
  if (next === null) return true;
  const isNext = isProtectionStep(next) && next.epoch === value.epoch + 1;
  return isNext && !pending;
};

const checkProtection = (value) => {
  if (isProtection(value)) return value;
  throw codedError('ECORRUPT', 'Invalid key protection state');
};

const checkContext = (epoch) => ({
  domain: KEYS_SEAL_DOMAIN,
  part: 'check',
  epoch,
});

const sealCheck = async (unlockKey, epoch) => {
  const bytes = crypto.getRandomValues(new Uint8Array(CHECK_BYTES));
  const frame = await sealBytes(unlockKey, bytes, checkContext(epoch));
  return cryptoBase64Url(frame);
};

const openCheck = async (unlockKey, protection) => {
  const frame = cryptoFromBase64Url(protection.check);
  try {
    await openBytes(unlockKey, frame, checkContext(protection.epoch));
    return true;
  } catch {
    return false;
  }
};

const isPairMaterial = (entry) => {
  const isPublic = isMaterial(entry.publicKey);
  const isPrivate = isMaterial(entry.privateKey);
  return isPublic && isPrivate && entry.secret === null;
};

const isSecretMaterial = (entry) => {
  const isEmpty = entry.publicKey === null && entry.privateKey === null;
  return isEmpty && isMaterial(entry.secret);
};

const isKeyVersion = (value) => Number.isSafeInteger(value) && value > 0;

// A signature over a link of versions, or null where nothing endorses
const isEndorsement = (value) => value === null || isMaterial(value);

const isKeyEntry = (entry, isPair) => {
  if (!isPlainObject(entry)) return false;
  const isVersion = isKeyVersion(entry.version);
  const isCreated = typeof entry.created === 'string';
  const isMeta = isVersion && isCreated && typeof entry.sealed === 'boolean';
  const isLinked =
    isEndorsement(entry.endorsement) && isEndorsement(entry.proof);
  if (!isMeta || !isLinked) return false;
  return isPair ? isPairMaterial(entry) : isSecretMaterial(entry);
};

// Only a later version of a `sign` key carries an endorsement and a proof
const isEndorsedAs = (record) => {
  const entries = record.history.concat([record]);
  const isSign = record.purpose === 'sign';
  for (let i = 0; i < entries.length; i++) {
    const { endorsement, proof } = entries[i];
    const isEndorsable = isSign && i > 0;
    const isEmpty = endorsement === null && proof === null;
    if (!isEndorsable && !isEmpty) return false;
  }
  return true;
};

const isKeyHistory = (history, version, isPair) => {
  if (!Array.isArray(history)) return false;
  let previous = 0;
  for (let i = 0; i < history.length; i++) {
    const entry = history[i];
    if (!isKeyEntry(entry, isPair) || entry.version <= previous) return false;
    previous = entry.version;
  }
  return previous < version;
};

const isShadowEntry = (entry, version, isPair) => {
  if (!isPlainObject(entry) || entry.version !== version) return false;
  const material = isPair ? entry.privateKey : entry.secret;
  const other = isPair ? entry.secret : entry.privateKey;
  return isMaterial(material) && other === undefined;
};

// Re-encoded material of every entry, history first, at the next epoch
const isShadow = (next, record, isPair) => {
  if (next === null) return true;
  if (!isPlainObject(next) || next.epoch !== record.epoch + 1) return false;
  const { entries } = next;
  const isList = Array.isArray(entries);
  const history = record.history;
  if (typeof next.sealed !== 'boolean' || !isList) return false;
  if (entries.length !== history.length + 1) return false;
  for (let i = 0; i < history.length; i++) {
    if (!isShadowEntry(entries[i], history[i].version, isPair)) return false;
  }
  return isShadowEntry(entries.at(-1), record.version, isPair);
};

const isKeyRecord = (record, id) => {
  if (!isPlainObject(record) || record.id !== id) return false;
  const purpose = record.purpose;
  if (!Object.hasOwn(KEY_PROFILES, purpose)) return false;
  if (record.algorithm !== KEY_PROFILES[purpose]) return false;
  const isPair = purpose !== 'data';
  if (!isNatural(record.epoch) || !isKeyEntry(record, isPair)) return false;
  if (!isKeyHistory(record.history, record.version, isPair)) return false;
  if (!isEndorsedAs(record)) return false;
  return isShadow(record.next, record, isPair);
};

const checkKeyRecord = (id, record) => {
  if (isKeyRecord(record, id)) return record;
  throw codedError('ECORRUPT', `Invalid or incomplete key record: ${id}`);
};

const isSealedAs = (record, sealed) => {
  if (record.sealed !== sealed) return false;
  return record.history.every((entry) => entry.sealed === sealed);
};

const selectEntry = (record, version) => {
  if (version === undefined || version === record.version) return record;
  const history = record.history;
  for (let i = 0; i < history.length; i++) {
    if (history[i].version === version) return history[i];
  }
  throw codedError('ENOTFOUND', `Key ${record.id} has no version ${version}`);
};

const entryOf = (record) => {
  const { version, created, publicKey, privateKey } = record;
  const { secret, sealed, endorsement, proof } = record;
  const material = { publicKey, privateKey, secret };
  return { version, created, ...material, sealed, endorsement, proof };
};

// Public, so nothing sealed or private: a link is checked with the two
// public keys it names
const publicVersion = (entry) => {
  const { version, created, publicKey, endorsement, proof } = entry;
  return { version, created, publicKey, endorsement, proof };
};

const recordOf = (id, purpose, epoch, entry, history) => {
  const algorithm = KEY_PROFILES[purpose];
  const fields = { id, purpose, algorithm, epoch, ...entryOf(entry) };
  return { ...fields, history, next: null };
};

const promoteEntry = (entry, shadow, sealed) => {
  const isPair = entry.privateKey !== null;
  const privateKey = isPair ? shadow.privateKey : null;
  const secret = isPair ? null : shadow.secret;
  return { ...entryOf(entry), privateKey, secret, sealed };
};

// The record as the next epoch's protection has it
const promoteRecord = (record) => {
  const { epoch, sealed, entries } = record.next;
  const history = record.history.map((entry, i) =>
    promoteEntry(entry, entries[i], sealed),
  );
  const current = promoteEntry(record, entries.at(-1), sealed);
  return recordOf(record.id, record.purpose, epoch, current, history);
};

const cacheKeyOf = (record, entry) => {
  const text = canonical(entryOf(entry));
  return `${record.id}\n${record.purpose}\n${record.epoch}\n${text}`;
};

// What a version's endorsement and proof sign: the keys of both versions
// and when each was created, so the end of the older one is fixed too
const linkSide = (entry) => {
  const { version, created, publicKey } = entry;
  return { version, created, publicKey };
};

const endorsedLink = (record, from, to) => {
  const { id, purpose, algorithm } = record;
  const source = linkSide(from);
  const target = linkSide(to);
  return { id, purpose, algorithm, from: source, to: target };
};

// A time a version is created at: an exact ISO string, never before the
// version it follows
const isCreatedTime = (value) => {
  if (typeof value !== 'string') return false;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString() === value;
};

const createdAfter = (time, previous) => {
  const before = previous === null ? 0 : Date.parse(previous.created);
  const created = Math.max(time, Number.isFinite(before) ? before : 0);
  return new Date(created).toISOString();
};

// The version before endorses the new one with its private key, already
// loaded, and the new one proves that it holds its own
const endorse = async (previous, entry, endorser, keys) => {
  if (previous === null || previous.purpose !== 'sign') return UNENDORSED;
  const link = endorsedLink(previous, previous, entry);
  const domain = KEYS_ENDORSEMENT_DOMAIN;
  const endorsement = await sign(endorser.privateKey, domain, link);
  const proof = await sign(keys.privateKey, domain, link);
  return { endorsement, proof };
};

// A verified signature is remembered under its role, so a proof copied into
// the place of an endorsement is not taken for one
const signatureKey = (link, role, signature) =>
  `${role}\n${signature}\n${canonical(link)}`;

// An endorsement the walk does not need stays remembered if it verified
const keepKnown = (link, check, seen) => {
  const key = signatureKey(link, check.role, check.signature);
  if (seen.known.has(key)) seen.verified.add(key);
};

const untrustedError = (id, version) =>
  codedError('EUNTRUSTED', `Key ${id} v${version} is not trusted`);

const materialContext = (record, version, part) => {
  const { id, purpose, epoch } = record;
  return { domain: KEYS_SEAL_DOMAIN, id, purpose, version, part, epoch };
};

// Only `true` confirms; a throw does not
const isConfirmed = (check) => {
  try {
    return check() === true;
  } catch {
    return false;
  }
};

// Without an unlock key, private material is stored as plain base64url
// PKCS#8/raw: fs and OPFS storage is not hardware-bound and is readable
// by any code with access to the same files or origin.
const sealMaterial = async (unlockKey, bytes, context) => {
  if (unlockKey === null) return cryptoBase64Url(bytes);
  const frame = await sealBytes(unlockKey, bytes, context);
  return cryptoBase64Url(frame);
};

const unsealMaterial = async (unlockKey, record, entry, kind) => {
  const text = kind === 'secret' ? entry.secret : entry.privateKey;
  const bytes = cryptoFromBase64Url(text);
  if (!entry.sealed) return bytes;
  if (unlockKey === null) throw lockedError();
  const context = materialContext(record, entry.version, kind);
  try {
    return await openBytes(unlockKey, bytes, context);
  } catch (error) {
    const message = `Cannot unlock key ${record.id}`;
    throw codedError('EKEY', message, { cause: error });
  }
};

// The material of every entry, re-encoded for the next protection
const shadowOf = async (record, fromKey, target, toKey) => {
  const kind = record.purpose === 'data' ? 'secret' : 'private';
  const field = kind === 'secret' ? 'secret' : 'privateKey';
  const entries = record.history.concat([record]);
  const shadows = [];
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    const { version } = entry;
    const bytes = await unsealMaterial(fromKey, record, entry, kind);
    const next = { ...record, epoch: target.epoch };
    const context = materialContext(next, version, kind);
    const material = await sealMaterial(toKey, bytes, context);
    shadows.push({ version, [field]: material });
  }
  return { epoch: target.epoch, sealed: target.sealed, entries: shadows };
};

// A new entry, sealed for the protection it is created under
const createEntry = async (id, purpose, version, keys, target) => {
  const { epoch, sealed, key, created } = target;
  const record = { id, purpose, epoch };
  if (sealed && key === null) throw lockedError();
  if (purpose === 'data') {
    const raw = await exportKey(keys.secretKey, 'raw');
    const context = materialContext(record, version, 'secret');
    const secret = await sealMaterial(key, raw, context);
    const empty = { publicKey: null, privateKey: null };
    return { version, created, ...empty, secret, sealed, ...UNENDORSED };
  }
  const spki = await exportKey(keys.publicKey, 'spki');
  const pkcs8 = await exportKey(keys.privateKey, 'pkcs8');
  const publicKey = cryptoBase64Url(spki);
  const context = materialContext(record, version, 'private');
  const privateKey = await sealMaterial(key, pkcs8, context);
  const pair = { publicKey, privateKey, secret: null };
  return { version, created, ...pair, sealed, ...UNENDORSED };
};

const toExtractable = (value, purpose, kind) => {
  if (value instanceof CryptoKey) {
    assertKey(value, purpose, kind);
    return value;
  }
  if (value === undefined || value === null) {
    throw new TypeError(`Missing ${kind} key material`);
  }
  return importKey(value, purpose, kind, { extractable: true });
};

const extractableKeys = async (purpose, material) => {
  if (!isPlainObject(material)) throw new TypeError('Invalid key material');
  if (purpose === 'data') {
    const secret = material.secretKey;
    const secretKey = await toExtractable(secret, purpose, 'secret');
    return { publicKey: null, privateKey: null, secretKey };
  }
  const { publicKey, privateKey } = material;
  return {
    publicKey: await toExtractable(publicKey, purpose, 'public'),
    privateKey: await toExtractable(privateKey, purpose, 'private'),
    secretKey: null,
  };
};

const createSession = () => {
  const controller = new AbortController();
  const view = Object.freeze({ signal: controller.signal });
  return { controller, view };
};

// Private and secret parts are readable only while the session that loaded
// them lasts. A reference copied out before cannot be revoked
const bindKeys = (loaded, session) => {
  const { id, purpose, version, publicKey, privateKey, secretKey } = loaded;
  const guarded = (value) => ({
    enumerable: true,
    get() {
      if (session.signal.aborted) throw lockedError();
      return value;
    },
  });
  const named = { id, purpose, version, publicKey };
  Object.defineProperty(named, 'privateKey', guarded(privateKey));
  Object.defineProperty(named, 'secretKey', guarded(secretKey));
  Object.freeze(named);
  bindings.set(named, session);
  return named;
};

const callHooks = (hooks, name) => {
  for (const hook of hooks) {
    try {
      hook[name]?.();
    } catch {
      // A failing hook leaves the others to run
    }
  }
};

let keyAccess = null;

class KeyStore {
  #files = null;
  #initialKey = null;
  #refusal = null;
  #validateUnlock = null;
  #opening = null;
  #isAdopted = false;
  #isUnsettled = false;
  #isClosed = false;
  #protection = UNPROTECTED;
  #isStored = false;
  #state = 'locked';
  #unlockKey = null;
  #keyEpoch = -1;
  #changes = 0;
  #session = createSession();
  #unlocked = Promise.withResolvers();
  #locking = null;
  #generation = 0;
  #lockRequests = 0;
  #inflight = new Set();
  #hooks = new Set();
  #cache = new Map();
  #publicCache = new Map();
  #trusted = new Map();
  #readKeys = new WeakMap();
  #access = null;
  #now = Date.now;

  static {
    keyAccess = (store) => {
      const isStore = Object(store) === store && #access in store;
      return isStore ? store.#access : null;
    };
  }

  constructor(files, options = {}) {
    const unlockKey = options.unlockKey ?? null;
    const validateUnlock = options.validateUnlock ?? null;
    if (unlockKey !== null) checkUnlockKey(unlockKey);
    if (validateUnlock !== null && typeof validateUnlock !== 'function') {
      throw new TypeError('validateUnlock must be a function');
    }
    const now = options.now ?? Date.now;
    if (typeof now !== 'function') throw new TypeError('Invalid clock');
    this.#files = files;
    this.#initialKey = unlockKey;
    this.#validateUnlock = validateUnlock;
    this.#now = now;
    this.#session.controller.abort(lockedError());
    this.#unlocked.promise.catch(() => {});
    this.#access = Object.freeze({
      recover: () => this.#ready(),
      load: (id, options = {}) => this.#loadNow(id, options.version),
      loadOrCreate: (id, purpose) => this.#loadOrCreateNow(id, purpose),
      use: (named, task) => this.#use(named, task),
      watch: (hooks) => this.#watch(hooks),
      confirm: () => this.#confirm(),
      close: () => this.#close(),
    });
  }

  get state() {
    return this.#state;
  }

  get session() {
    return this.#session.view;
  }

  async protection() {
    await this.#ready();
    const { sealed, epoch, derivation } = this.#protection;
    return { sealed, epoch, derivation: structuredClone(derivation) };
  }

  async ready(options = {}) {
    const { signal } = options;
    signal?.throwIfAborted();
    await this.#ready();
    for (;;) {
      this.#checkOpen();
      if (this.#state === 'unprotected') return;
      if (this.#state === 'unlocked' && this.#isValid()) return;
      await untilAborted(this.#unlocked.promise, signal);
    }
  }

  async unlock(unlockKey, options = {}) {
    checkUnlockKey(unlockKey);
    // A lock asked for while this unlock runs wins over it: lock() calls and
    // refused validations count, a session ended by recovery does not
    const requests = this.#lockRequests;
    const { signal } = options;
    signal?.throwIfAborted();
    await this.#ready();
    this.#checkOpen();
    if (this.#state === 'unprotected' || !this.#protection.sealed) {
      throw codedError('EINVALID', 'Keys are not protected');
    }
    const validateUnlock = this.#validateUnlock;
    const isValid = validateUnlock === null || isConfirmed(validateUnlock);
    if (!isValid) {
      this.#lockRequests++;
      this.#beginLock();
      throw lockedError();
    }
    // A protection change can land during the check: the key is checked
    // again against the protection in force when the check ends
    for (;;) {
      const protection = this.#protection;
      if (this.#state === 'unprotected' || !protection.sealed) {
        throw codedError('EINVALID', 'Keys are not protected');
      }
      const isMatch = await openCheck(unlockKey, protection);
      signal?.throwIfAborted();
      this.#checkOpen();
      if (protection !== this.#protection) continue;
      if (!isMatch) throw codedError('EKEY', 'Wrong unlock key');
      if (this.#lockRequests !== requests) throw lockedError();
      if (this.#keyEpoch === protection.epoch) return;
      // A session whose key is not the committed one ends before this key
      // is installed
      if (this.#state === 'unlocked') this.#endSession();
      this.#begin('unlocked', unlockKey);
      return;
    }
  }

  // Keys are dropped before lock() returns its promise
  lock() {
    this.#lockRequests++;
    if (this.#state === 'unlocked') this.#beginLock();
    return this.#lockSettled();
  }

  async #lockSettled() {
    await this.#ready();
    if (this.#isClosed) return;
    if (this.#state === 'unprotected') {
      throw codedError('EINVALID', 'Keys are not protected');
    }
    if (this.#state === 'unlocked') this.#beginLock();
    await this.#locking;
  }

  async verify(unlockKey) {
    checkUnlockKey(unlockKey);
    await this.#ready();
    if (!this.#protection.sealed) {
      throw codedError('EINVALID', 'Keys are not protected');
    }
    return openCheck(unlockKey, this.#protection);
  }

  async protect(unlockKey, options = {}) {
    if (unlockKey !== null) checkUnlockKey(unlockKey);
    const derivation = checkDerivation(options.derivation ?? null, unlockKey);
    const { signal } = options;
    signal?.throwIfAborted();
    await this.#ready();
    const change = () => this.#reprotect(unlockKey, derivation, signal);
    const lockOptions = { signal };
    return this.#files.lock(PROTECTION_LOCK, 'exclusive', change, lockOptions);
  }

  async list() {
    await this.#ready();
    return this.#ids();
  }

  load(id, options = {}) {
    const load = () => this.#load(id, options.version);
    return this.#waiting(options.signal, load);
  }

  async loadPublic(id, options = {}) {
    await this.#ready();
    const record = await this.#read(id);
    if (record === null) return null;
    const entry = selectEntry(record, options.version);
    if (entry.publicKey === null) {
      throw codedError('EINVALID', `Key ${id} is secret`);
    }
    await this.#checkTrusted(record, entry);
    const publicKey = await this.#publicKeyOf(record, entry);
    const { purpose } = record;
    return Object.freeze({ id, purpose, version: entry.version, publicKey });
  }

  // Every version of a `sign` key with only what a client needs to follow
  // its rotations, oldest first; null for no such key
  async publicHistory(id) {
    await this.#ready();
    const record = await this.#read(id);
    if (record === null) return null;
    if (record.purpose !== 'sign') {
      throw codedError('EINVALID', `Key ${id} is not a signing key`);
    }
    const versions = record.history.concat([record]).map(publicVersion);
    const { purpose, algorithm } = record;
    return { id, purpose, algorithm, versions };
  }

  loadOrCreate(id, purpose, options = {}) {
    keyFileName(id);
    checkPurpose(purpose);
    const load = () => this.#loadOrCreate(id, purpose);
    return this.#waiting(options.signal, load);
  }

  import(id, purpose, material, options = {}) {
    keyFileName(id);
    checkPurpose(purpose);
    const change = () =>
      this.#change(id, async () => {
        const record = await this.#read(id);
        if (record !== null) checkSamePurpose(record, purpose);
        const isNew = record === null;
        const endorser = isNew ? null : await this.#materialize(record, record);
        const keys = await extractableKeys(purpose, material);
        return this.#publish(id, purpose, keys, record, endorser);
      });
    return this.#waiting(options.signal, change);
  }

  async export(id, format = 'pem', options = {}) {
    if (options.private === true) {
      const exported = () => this.#exportPrivate(id, format, options.version);
      return this.#waiting(options.signal, exported);
    }
    const found = await this.loadPublic(id, options);
    if (found === null) throw keyMissing(id);
    return exportKey(found.publicKey, format);
  }

  rotate(id, options = {}) {
    keyFileName(id);
    const change = () =>
      this.#change(id, async () => {
        const record = await this.#read(id);
        if (record === null) throw keyMissing(id);
        const endorser = await this.#materialize(record, record);
        const keys = await generateKeys(record.purpose);
        return this.#publish(id, record.purpose, keys, record, endorser);
      });
    return this.#waiting(options.signal, change);
  }

  remove(id) {
    const name = keyFileName(id);
    const change = () =>
      this.#change(id, async () => {
        await this.#files.remove(KEYS_FOLDER, name);
        this.#forget(id);
      });
    return this.#waiting(undefined, change);
  }

  // Recovery runs before any other call, without a key: once, and again
  // after a transition fails to repair itself
  #ready() {
    this.#opening ??= this.#files
      .lock(PROTECTION_LOCK, 'exclusive', () => this.#recover())
      .catch((error) => {
        if (error !== this.#refusal) this.#opening = null;
        throw error;
      });
    return this.#opening;
  }

  async #recover() {
    const files = this.#files;
    const stored = await readJsonState(files, KEYS_FOLDER, PROTECTION_FILE);
    const ids = await this.#ids();
    if (stored === undefined) {
      if (ids.length > 0) {
        throw codedError('ECORRUPT', 'Key records without protection state');
      }
    } else {
      this.#protection = checkProtection(stored);
      this.#isStored = true;
      await this.#settle(ids);
      await this.#sweep();
      await this.#crossCheck(ids);
    }
    this.#isUnsettled = false;
    if (this.#isAdopted) return void this.#settled();
    await this.#adopt(ids.length > 0);
    this.#initialKey = null;
    this.#isAdopted = true;
  }

  // A state saying unsealed is trusted only if a record agrees: a sealed
  // record under it means the state was replaced, and no key may be
  // written unsealed next to sealed ones. The first record that parses
  // decides; a corrupt one fails only its own loads
  async #crossCheck(ids) {
    if (this.#protection.sealed) return;
    for (let i = 0; i < ids.length; i++) {
      const record = await this.#readStored(ids[i]).catch(() => null);
      if (record === null) continue;
      if (isSealedAs(record, false)) return;
      throw codedError('ECORRUPT', 'Sealed keys under unsealed protection');
    }
  }

  // A transition completed by recovery after a failed commit: a disable
  // leaves the session unprotected; a session whose key does not open the
  // committed protection ends, so nothing is written with that key and the
  // committed key unlocks
  #settled() {
    const { sealed, epoch } = this.#protection;
    if (!sealed) {
      if (this.#state === 'unprotected') return;
      this.#begin('unprotected', null);
      this.#resume();
      return;
    }
    if (this.#state === 'locked' || this.#keyEpoch === epoch) return;
    this.#endSession();
  }

  #endSession() {
    if (this.#state === 'unprotected') this.#state = 'unlocked';
    this.#beginLock();
  }

  // A repair that failed leaves the transition recorded: the next call
  // recovers before anything else
  #unsettle() {
    this.#isUnsettled = true;
    this.#opening = null;
  }

  // A refused constructor key is dropped, and every later call gets the
  // same refusal
  #refuse(error) {
    this.#initialKey = null;
    this.#refusal = error;
    return error;
  }

  // The constructor key unlocks a sealed root or seals a root without keys.
  // It is kept only until then: a failure to read or write tries it again
  async #adopt(hasKeys) {
    const unlockKey = this.#initialKey;
    const protection = this.#protection;
    if (protection.sealed) {
      if (unlockKey === null) return;
      const isMatch = await openCheck(unlockKey, protection);
      if (!isMatch) throw this.#refuse(codedError('EKEY', 'Wrong unlock key'));
      this.#begin('unlocked', unlockKey);
      return;
    }
    if (unlockKey === null) {
      this.#begin('unprotected', null);
      return;
    }
    if (hasKeys) {
      const message = 'Existing keys are not protected';
      throw this.#refuse(codedError('EINVALID', message));
    }
    const epoch = this.#isStored ? protection.epoch + 1 : 0;
    const check = await sealCheck(unlockKey, epoch);
    const sealed = { ...UNPROTECTED, epoch, sealed: true, check };
    await this.#writeProtection(sealed);
    this.#begin('unlocked', unlockKey);
  }

  // A transition cut short is rolled back before its commit and completed
  // after it
  async #settle(ids) {
    const { next, pending } = this.#protection;
    if (next !== null) await this.#rollBack(ids);
    else if (pending) await this.#rollForward(ids);
  }

  async #rollBack(ids) {
    const protection = this.#protection;
    for (let i = 0; i < ids.length; i++) {
      const record = await this.#readStored(ids[i]);
      if (record === null || record.next === null) continue;
      const isShadow = record.next.epoch === protection.next.epoch;
      if (record.epoch !== protection.epoch || !isShadow) {
        throw codedError('ECORRUPT', `Key ${ids[i]} has a foreign epoch`);
      }
      await this.#writeRecord(ids[i], { ...record, next: null });
    }
    await this.#sweep();
    await this.#writeProtection({ ...protection, next: null });
  }

  async #rollForward(ids) {
    const protection = this.#protection;
    for (let i = 0; i < ids.length; i++) {
      const record = await this.#readStored(ids[i]);
      if (record === null) continue;
      const isDone = record.epoch === protection.epoch && record.next === null;
      if (isDone) continue;
      const isPrevious = record.epoch + 1 === protection.epoch;
      if (!isPrevious || record.next?.epoch !== protection.epoch) {
        throw codedError('ECORRUPT', `Key ${ids[i]} has a foreign epoch`);
      }
      await this.#writeRecord(ids[i], promoteRecord(record));
    }
    await this.#sweep();
    await this.#writeProtection({ ...protection, pending: false });
  }

  // A crashed adapter write leaves a temporary that list() hides and that
  // may hold material of the protection being replaced
  async #sweep() {
    const entries = await this.#files.measure(KEYS_FOLDER);
    for (let i = 0; i < entries.length; i++) {
      const { name, kind } = entries[i];
      const isTemporary = kind === 'file' && name.startsWith(TEMP_PREFIX);
      if (isTemporary) await this.#files.remove(KEYS_FOLDER, name);
    }
  }

  // Shadow, commit, strip: every write is one atomic file in a boundary of
  // its own, and new material is sealed before the boundary that writes it
  async #reprotect(unlockKey, derivation, signal) {
    this.#checkOpen();
    if (this.#state === 'locked') throw lockedError();
    await this.#settle(await this.#ids());
    const from = this.#protection;
    const fromKey = this.#unlockKey;
    if (from.sealed && !this.#isValid()) throw lockedError();
    const session = this.#session;
    const epoch = from.epoch + 1;
    const sealed = unlockKey !== null;
    const check = sealed ? await sealCheck(unlockKey, epoch) : null;
    const target = { epoch, sealed, check, derivation };
    const abortReason = () => {
      if (signal?.aborted) return signal.reason;
      if (this.#isClosed) return closedError();
      return session === this.#session && !session.view.signal.aborted
        ? null
        : lockedError();
    };
    const ids = await this.#ids();
    await this.#writeProtection({ ...from, next: target });
    try {
      for (let i = 0; i < ids.length; i++) {
        const before = abortReason();
        if (before !== null) throw before;
        const record = await this.#read(ids[i]);
        if (record === null) continue;
        const next = await shadowOf(record, fromKey, target, unlockKey);
        const after = abortReason();
        if (after !== null) throw after;
        await this.#writeRecord(ids[i], { ...record, next });
      }
      const last = abortReason();
      if (last !== null) throw last;
    } catch (error) {
      await this.#rollBack(ids).catch(() => this.#unsettle());
      throw error;
    }
    // The committed protection and its key take effect in one step, so no
    // load pairs a record of one protection with the key of the other
    const install = () => {
      if (this.#isClosed) return;
      const isKept = sealed && this.#state !== 'locked';
      this.#unlockKey = isKept ? unlockKey : null;
      this.#keyEpoch = isKept ? epoch : -1;
      if (sealed && this.#state === 'unprotected') this.#state = 'unlocked';
      this.#changes++;
      this.#cache.clear();
    };
    const committed = { ...from, ...target, next: null, pending: true };
    await this.#commit(committed, ids, install);
    // A failed strip is repeated once at once; recovery completes it later
    const strip = () => this.#rollForward(ids);
    await strip()
      .catch(strip)
      .catch((error) => {
        this.#unsettle();
        throw error;
      });
    if (!sealed && this.#state !== 'unprotected') {
      this.#begin('unprotected', null);
      this.#resume();
    }
  }

  // The commit write may land and still fail: its outcome is read back
  async #commit(committed, ids, install) {
    try {
      await this.#writeProtection(committed, install);
    } catch (error) {
      const files = this.#files;
      const read = readJsonState(files, KEYS_FOLDER, PROTECTION_FILE);
      const outcome = await read.catch(() => null);
      const isCommitted = outcome?.pending && outcome.epoch === committed.epoch;
      if (!isCommitted) {
        await this.#rollBack(ids).catch(() => this.#unsettle());
        throw error;
      }
      this.#protection = checkProtection(outcome);
      install();
    }
  }

  async #writeProtection(value, install = null) {
    const files = this.#files;
    const write = () =>
      writeJsonState(files, KEYS_FOLDER, PROTECTION_FILE, value);
    await files.protect(write);
    this.#protection = value;
    this.#isStored = true;
    install?.();
  }

  #writeRecord(id, record) {
    const files = this.#files;
    const name = keyFileName(id);
    return files.protect(() =>
      writeJsonState(files, KEYS_FOLDER, name, record),
    );
  }

  async #ids() {
    const names = await this.#files.list(KEYS_FOLDER);
    const ids = [];
    for (let i = 0; i < names.length; i++) {
      const name = names[i];
      const id = name.slice(0, -KEYS_SUFFIX.length);
      if (name.endsWith(KEYS_SUFFIX)) ids.push(id);
    }
    return ids;
  }

  // The key opens the protection in force: its epoch is noted with it. A
  // store closed meanwhile takes no key back
  #begin(state, unlockKey) {
    if (this.#isClosed) return;
    this.#state = state;
    this.#unlockKey = unlockKey;
    this.#keyEpoch = unlockKey === null ? -1 : this.#protection.epoch;
    this.#changes++;
    if (this.#session.view.signal.aborted) {
      this.#session = createSession();
      this.#cache.clear();
    }
    this.#unlocked.resolve();
    this.#unlocked = Promise.withResolvers();
    this.#unlocked.promise.catch(() => {});
    if (state === 'unlocked') this.#resume();
  }

  #dropKey() {
    this.#unlockKey = null;
    this.#keyEpoch = -1;
    this.#changes++;
    this.#session.controller.abort(lockedError());
  }

  // Locking: drop the key and plaintext at once, then drain key use,
  // re-protection and the hooks; a lock never waits inside a key use
  #beginLock() {
    if (this.#state !== 'unlocked') return;
    this.#state = 'locked';
    this.#dropKey();
    callHooks(this.#hooks, 'lock');
    this.#wipe();
    const generation = ++this.#generation;
    const locking = this.#drain(generation).finally(() => {
      if (this.#locking === locking) this.#locking = null;
    });
    this.#locking = locking;
  }

  async #drain(generation) {
    await Promise.allSettled(Array.from(this.#inflight));
    const files = this.#files;
    const repair = () => this.#repair();
    await files.lock(PROTECTION_LOCK, 'exclusive', repair).catch(() => {});
    const drains = [];
    for (const hook of this.#hooks) {
      if (hook.drain) drains.push((async () => hook.drain())());
    }
    await Promise.allSettled(drains);
    const isSame = generation === this.#generation;
    if (this.#state === 'locked' && isSame) this.#wipe();
    else if (this.#state !== 'locked') this.#resume();
  }

  // In the drain's exclusive section, a transition left recorded is settled
  async #repair() {
    const { next, pending } = this.#protection;
    const isRecorded = next !== null || pending;
    if (this.#opening !== null && !isRecorded) return;
    await this.#recover().catch(() => this.#unsettle());
  }

  #wipe() {
    this.#cache.clear();
    callHooks(this.#hooks, 'wipe');
  }

  #resume() {
    callHooks(this.#hooks, 'resume');
  }

  #watch(hooks) {
    const entry = { ...hooks };
    this.#hooks.add(entry);
    return () => {
      this.#hooks.delete(entry);
    };
  }

  #close() {
    if (this.#isClosed) return;
    this.#isClosed = true;
    this.#initialKey = null;
    if (this.#state === 'unlocked') this.#state = 'locked';
    this.#dropKey();
    this.#wipe();
    this.#unlocked.reject(closedError());
    this.#hooks.clear();
  }

  #checkOpen() {
    if (this.#isClosed) throw closedError();
  }

  // Without waiting: keys are usable now, validated like every key use;
  // a refusal locks
  async #confirm() {
    await this.#ready();
    this.#checkOpen();
    if (this.#state === 'unprotected') return;
    if (this.#state !== 'unlocked' || !this.#isValid()) throw lockedError();
  }

  // Only `true` keeps the unlock key; anything else starts a lock
  #isValid() {
    if (this.#state !== 'unlocked' || this.#validateUnlock === null) {
      return true;
    }
    const isValid = isConfirmed(this.#validateUnlock);
    if (isValid) return true;
    this.#lockRequests++;
    this.#beginLock();
    return false;
  }

  // Protected key material is used only unlocked and validated
  #guard(isSealed) {
    this.#checkOpen();
    if (!isSealed) return;
    if (this.#state !== 'unlocked' || !this.#isValid()) throw lockedError();
  }

  // Public entries wait for unlock holding nothing, then try again
  async #waiting(signal, task) {
    signal?.throwIfAborted();
    await this.#ready();
    // Waits only while locked: an ELOCKED in another state is tried again
    // after a state change, or thrown, and never repeated in a loop
    for (;;) {
      const changes = this.#changes;
      try {
        return await task();
      } catch (error) {
        if (error?.code !== 'ELOCKED' || this.#isClosed) throw error;
        if (this.#isUnsettled) {
          await this.#ready();
          continue;
        }
        if (this.#changes !== changes) continue;
        if (this.#state !== 'locked') throw error;
      }
      await this.ready({ signal });
    }
  }

  // Each key mutation is one protected boundary inside its key lock, and
  // excludes re-protection. A mutation queued behind a transition that
  // failed to settle would write under a protection that is no longer the
  // one on disk: it fails with ELOCKED instead, and its caller recovers
  // first. Recovery is not started here, as it needs the exclusive lock
  #change(id, fn) {
    const files = this.#files;
    const key = () => {
      if (this.#isUnsettled) throw lockedError();
      const change = () => files.protect(fn);
      return files.lock(`keys:${id}`, 'exclusive', change);
    };
    return files.lock(PROTECTION_LOCK, 'shared', key);
  }

  async #loadNow(id, version) {
    await this.#ready();
    return this.#load(id, version);
  }

  async #loadOrCreateNow(id, purpose) {
    keyFileName(id);
    checkPurpose(purpose);
    await this.#ready();
    return this.#loadOrCreate(id, purpose);
  }

  async #load(id, version) {
    this.#checkOpen();
    const record = await this.#read(id);
    if (record === null) return null;
    const entry = selectEntry(record, version);
    return this.#materialize(record, entry);
  }

  #loadOrCreate(id, purpose) {
    return this.#change(id, async () => {
      const record = await this.#read(id);
      if (record === null) {
        this.#guard(this.#protection.sealed);
        const keys = await generateKeys(purpose);
        return this.#publish(id, purpose, keys, null);
      }
      checkSamePurpose(record, purpose);
      return this.#materialize(record, record);
    });
  }

  async #exportPrivate(id, format, version) {
    this.#checkOpen();
    const record = await this.#read(id);
    if (record === null) throw keyMissing(id);
    const entry = selectEntry(record, version);
    await this.#checkTrusted(record, entry);
    this.#guard(entry.sealed);
    const session = this.#session;
    const kind = record.purpose === 'data' ? 'secret' : 'private';
    const exporting = (async () => {
      const key = this.#keyOf(record);
      const bytes = await unsealMaterial(key, record, entry, kind);
      const extractable = { extractable: true };
      const imported = await importKey(
        bytes,
        record.purpose,
        kind,
        extractable,
      );
      return exportKey(imported, format);
    })();
    const exported = await this.#track(exporting);
    this.#checkSession(session);
    return exported;
  }

  async #use(named, task) {
    const session = bindings.get(named);
    if (session === undefined) throw new TypeError('Unknown named keys');
    if (this.#state === 'unlocked' && !this.#isValid()) throw lockedError();
    if (!this.#isLive(named)) throw lockedError();
    const result = await this.#track((async () => task(named))());
    if (!this.#isLive(named)) throw lockedError();
    return result;
  }

  // The session some work started in has not ended since
  #checkSession(session) {
    if (session === this.#session && !session.view.signal.aborted) return;
    throw lockedError();
  }

  #isLive(named) {
    const session = bindings.get(named);
    return session === this.#session.view && !session.signal.aborted;
  }

  async #track(pending) {
    this.#inflight.add(pending);
    try {
      return await pending;
    } finally {
      this.#inflight.delete(pending);
    }
  }

  async #readStored(id) {
    const name = keyFileName(id);
    const record = await readJsonState(this.#files, KEYS_FOLDER, name);
    return record === undefined ? null : checkKeyRecord(id, record);
  }

  // A record as the current protection reads it: its own fields, or during
  // a committed transition the shadow it carries. A record read while the
  // protection changed is read again under the new one
  async #read(id) {
    for (;;) {
      const protection = this.#protection;
      const record = await this.#readStored(id);
      if (record === null) return null;
      if (protection === this.#protection) return this.#match(record);
    }
  }

  #match(record) {
    const { id, next } = record;
    const protection = this.#protection;
    const isCurrent = record.epoch === protection.epoch;
    const isShadowed = next !== null;
    const isAllowedShadow = protection.next?.epoch === next?.epoch;
    let found = null;
    if (isCurrent && (!isShadowed || isAllowedShadow)) {
      if (isSealedAs(record, protection.sealed)) found = record;
    }
    const isPromoted =
      protection.pending &&
      record.epoch + 1 === protection.epoch &&
      next?.epoch === protection.epoch &&
      next.sealed === protection.sealed;
    if (isPromoted) found = promoteRecord(record);
    if (found === null) {
      throw codedError('ECORRUPT', `Key ${id} does not match its protection`);
    }
    // The key of the protection this record was read under opens it, even
    // when a commit installs another protection before it is opened
    this.#readKeys.set(found, this.#unlockKey);
    return found;
  }

  #keyOf(record) {
    const key = this.#readKeys.get(record);
    return key === undefined ? this.#unlockKey : key;
  }

  // A later version of a `sign` key is endorsed by the one before it and
  // proven by its own key, in the same write that adds it
  async #publish(id, purpose, keys, previous, endorser = null) {
    this.#guard(this.#protection.sealed);
    const session = this.#session;
    if (!this.#isStored) await this.#writeProtection(this.#protection);
    const version = previous === null ? 1 : previous.version + 1;
    const past = previous === null ? [] : previous.history;
    const history = previous === null ? past : past.concat([entryOf(previous)]);
    // The protection and its key are taken together, once
    const { epoch, sealed } = this.#protection;
    const key = this.#unlockKey;
    // The clock of the storage dates the version, never before the last
    const created = createdAfter(this.#now(), previous);
    const target = { epoch, sealed, key, created };
    const made = await createEntry(id, purpose, version, keys, target);
    const signatures = await endorse(previous, made, endorser, keys);
    const entry = { ...made, ...signatures };
    const record = recordOf(id, purpose, epoch, entry, history);
    const loaded = await this.#importEntry(record, entry, key);
    this.#checkSession(session);
    const name = keyFileName(id);
    await writeJsonState(this.#files, KEYS_FOLDER, name, record);
    this.#forget(id);
    // The record stays written; only a key of the current session is kept
    this.#checkSession(session);
    const named = bindKeys(loaded, session.view);
    this.#remember(cacheKeyOf(record, entry), named);
    return named;
  }

  // The files themselves are not authenticated. Each later version of a
  // `sign` key proves that its own key signed the link from the version
  // before, so a replaced version, the first included, breaks the proof of
  // the next one and the whole key is refused. A version is trusted when,
  // besides, every endorsement from the first version up to it verifies,
  // so a planted later version leaves the earlier ones trusted. Other
  // purposes carry no endorsement and are trusted as stored
  async #checkTrusted(record, entry) {
    if (record.purpose !== 'sign') return;
    const { id } = record;
    const entries = record.history.concat([record]);
    const index = entries.indexOf(entry);
    if (index < 0) throw untrustedError(id, entry.version);
    const known = this.#trusted.get(id) ?? new Set();
    const seen = { known, verified: new Set() };
    try {
      for (let i = 1; i < entries.length; i++) {
        const from = entries[i - 1];
        const to = entries[i];
        const link = endorsedLink(record, from, to);
        const proof = { role: 'proof', signer: to, signature: to.proof };
        const isProven = await this.#isSigned(record, link, proof, seen);
        if (!isProven) throw untrustedError(id, from.version);
        const signature = to.endorsement;
        const endorsed = { role: 'endorsement', signer: from, signature };
        if (i > index) {
          keepKnown(link, endorsed, seen);
          continue;
        }
        const isEndorsed = await this.#isSigned(record, link, endorsed, seen);
        if (!isEndorsed) throw untrustedError(id, to.version);
      }
    } finally {
      // Kept per key id, holding exactly what this file's links verified
      this.#trusted.delete(id);
      this.#trusted.set(id, seen.verified);
      trimOldest(this.#trusted, KEYS_CACHE_SIZE);
    }
  }

  async #isSigned(record, link, check, seen) {
    const { role, signer, signature } = check;
    if (signature === null) return false;
    const key = signatureKey(link, role, signature);
    if (seen.known.has(key)) {
      seen.verified.add(key);
      return true;
    }
    const importing = this.#publicKeyOf(record, signer);
    // A public key that does not import signs nothing
    const publicKey = await importing.catch(() => null);
    if (publicKey === null) return false;
    const domain = KEYS_ENDORSEMENT_DOMAIN;
    const isValid = await verify(publicKey, domain, link, signature);
    if (isValid) seen.verified.add(key);
    return isValid;
  }

  async #materialize(record, entry) {
    await this.#checkTrusted(record, entry);
    this.#guard(entry.sealed);
    const cacheKey = cacheKeyOf(record, entry);
    const cached = this.#cache.get(cacheKey);
    this.#cache.delete(cacheKey);
    if (cached !== undefined && this.#isLive(cached)) {
      this.#cache.set(cacheKey, cached);
      return cached;
    }
    const session = this.#session;
    const loading = this.#importEntry(record, entry, this.#keyOf(record));
    const loaded = await this.#track(loading);
    this.#checkSession(session);
    const named = bindKeys(loaded, session.view);
    this.#remember(cacheKey, named);
    return named;
  }

  async #publicKeyOf(record, entry) {
    const cacheKey = `${record.id}\n${record.purpose}\n${entry.publicKey}`;
    const cached = this.#publicCache.get(cacheKey);
    if (cached !== undefined) return cached;
    const spki = cryptoFromBase64Url(entry.publicKey);
    const publicKey = await importKey(spki, record.purpose, 'public');
    this.#publicCache.set(cacheKey, publicKey);
    trimOldest(this.#publicCache, KEYS_CACHE_SIZE);
    return publicKey;
  }

  async #importEntry(record, entry, unlockKey) {
    const { id, purpose } = record;
    const version = entry.version;
    try {
      if (purpose === 'data') {
        const secret = await unsealMaterial(unlockKey, record, entry, 'secret');
        const secretKey = await importKey(secret, purpose, 'secret');
        const pair = { publicKey: null, privateKey: null };
        return { id, purpose, version, ...pair, secretKey };
      }
      const publicKey = await this.#publicKeyOf(record, entry);
      const pkcs8 = await unsealMaterial(unlockKey, record, entry, 'private');
      const privateKey = await importKey(pkcs8, purpose, 'private');
      const isPair = await checkKeyPair(purpose, publicKey, privateKey);
      if (!isPair) {
        throw codedError('ECORRUPT', 'Public and private keys do not match');
      }
      return { id, purpose, version, publicKey, privateKey, secretKey: null };
    } catch (error) {
      if (error?.code === 'ELOCKED') throw error;
      throw codedError('EKEY', `Cannot load key ${id} v${version}`, {
        cause: error,
      });
    }
  }

  #remember(cacheKey, named) {
    this.#cache.set(cacheKey, named);
    trimOldest(this.#cache, KEYS_CACHE_SIZE);
  }

  #forget(id) {
    const prefix = `${id}\n`;
    const stale = [];
    for (const cacheKey of this.#cache.keys()) {
      if (cacheKey.startsWith(prefix)) stale.push(cacheKey);
    }
    for (let i = 0; i < stale.length; i++) this.#cache.delete(stale[i]);
  }
}

// Runs a step that fails with ELOCKED again after unlock, holding nothing
// while it waits. It repeats only when the key session changed: an error
// that the session outlived is thrown, as is a failure of a batch that
// committed a part
const retryUnlocked = async (keys, signal, step) => {
  for (;;) {
    const session = keys.session;
    try {
      return await step(session);
    } catch (error) {
      if (error?.code !== 'ELOCKED' || error.completed?.length) throw error;
      await keys.ready({ signal });
      if (keys.session === session) throw error;
    }
  }
};

// A version a key store verifies with: only that endorsed version of a
// `sign` key, never the current one in its place
const storedPublic = async (store, id, version) => {
  if (!isKeyVersion(version)) return null;
  const found = await store.loadPublic(id, { version }).catch((error) => {
    if (UNUSABLE_PUBLIC.includes(error?.code)) return null;
    throw error;
  });
  return found?.purpose === 'sign' ? found.publicKey : null;
};

// A signer with its own private key signs outside password protection;
// one with only a key id loads it from the key store for each signature,
// without waiting for unlock
const rawSigner = (signer) => {
  const { keyId, privateKey, epoch } = signer;
  const version = signer.version ?? 1;
  const publicKey = signer.publicKey ?? null;
  const signWith = (domain, value) => sign(privateKey, domain, value);
  const keys = { version, publicKey, sign: signWith };
  const use = async (task) => task(keys);
  const loadPublic = async () => publicKey;
  const resolve = async () => ({ version, publicKey });
  const fields = { keyId, version, epoch, publicKey, isStored: false };
  return { ...fields, use, loadPublic, resolve };
};

const signerUnavailable = (keyId) =>
  codedError('EKEY', `Signing key ${keyId} is unavailable`);

const isSamePublicKey = async (a, b) => {
  const left = await exportKey(a, 'spki');
  const right = await exportKey(b, 'spki');
  return cryptoBase64Url(left) === cryptoBase64Url(right);
};

// The version is resolved once, at first use or first public key lookup,
// and every later signature uses exactly that version
const storedSigner = (signer, store) => {
  const access = keyAccess(store);
  if (access === null) {
    throw new TypeError('A signer without a private key needs a key store');
  }
  const { keyId, version, epoch } = signer;
  const publicKey = signer.publicKey ?? null;
  const resolve = async () => {
    const found = await store.loadPublic(keyId, { version }).catch((error) => {
      if (error?.code === 'EINVALID') throw signerUnavailable(keyId);
      throw error;
    });
    if (found === null || found.purpose !== 'sign') return null;
    if (publicKey !== null) {
      const isSame = await isSamePublicKey(publicKey, found.publicKey);
      if (!isSame) throw signerUnavailable(keyId);
    }
    return { version: found.version, publicKey: publicKey ?? found.publicKey };
  };
  let pinning = null;
  const matching = new WeakSet();
  const pin = () => {
    pinning ??= resolve().then(
      (found) => {
        if (found === null) pinning = null;
        return found;
      },
      (error) => {
        pinning = null;
        throw error;
      },
    );
    return pinning;
  };
  const use = async (task) => {
    const pinned = await pin();
    if (pinned === null) throw signerUnavailable(keyId);
    const named = await access.load(keyId, { version: pinned.version });
    if (named?.purpose !== 'sign') throw signerUnavailable(keyId);
    // A key removed and created again under the id is another key
    if (!matching.has(named)) {
      const isSame = await isSamePublicKey(named.publicKey, pinned.publicKey);
      if (!isSame) throw signerUnavailable(keyId);
      matching.add(named);
    }
    return access.use(named, (keys) => {
      const signWith = (domain, value) => sign(keys.privateKey, domain, value);
      const used = { version: pinned.version, publicKey: pinned.publicKey };
      return task({ ...used, sign: signWith });
    });
  };
  const loadPublic = async () => {
    const pinned = await pin();
    return pinned === null ? null : pinned.publicKey;
  };
  const fields = { keyId, version, epoch, publicKey, isStored: true };
  return { ...fields, use, loadPublic, resolve: pin };
};

// `resolve` gives the version every signature names and its public key,
// null while the key store has no such key
const keySigner = (signer, store = null) => {
  if (signer === null || signer === undefined) return null;
  if (signers.has(signer)) return signer;
  if (Object(signer) !== signer) throw new TypeError('Invalid signer');
  keyFileName(signer.keyId);
  if (signer.version !== undefined && !isKeyVersion(signer.version)) {
    throw new TypeError('Signer version must be a positive integer');
  }
  const base = signer.privateKey
    ? rawSigner(signer)
    : storedSigner(signer, store);
  const signValue = (domain, value) =>
    base.use((keys) => keys.sign(domain, value));
  const normalized = Object.freeze({ ...base, sign: signValue });
  signers.add(normalized);
  return normalized;
};

const isPublicVersion = (value) =>
  hasExactKeys(value, PUBLIC_VERSION_FIELDS) &&
  isKeyVersion(value.version) &&
  isCreatedTime(value.created) &&
  isMaterial(value.publicKey) &&
  isEndorsement(value.endorsement) &&
  isEndorsement(value.proof);

// Versions in order, none created before the one it follows
const isPublicHistory = (history) => {
  if (!hasExactKeys(history, PUBLIC_HISTORY_FIELDS)) return false;
  const { id, purpose, algorithm, versions } = history;
  if (!isSegment(id) || purpose !== 'sign') return false;
  if (algorithm !== KEY_PROFILES.sign || !Array.isArray(versions)) return false;
  let previous = 0;
  let time = 0;
  for (let i = 0; i < versions.length; i++) {
    const item = versions[i];
    if (!isPublicVersion(item) || item.version <= previous) return false;
    const created = Date.parse(item.created);
    if (created < time) return false;
    previous = item.version;
    time = created;
  }
  return versions.length > 0;
};

const isTrustedVersion = (value) =>
  isPlainObject(value) &&
  isKeyVersion(value.version) &&
  isMaterial(value.publicKey);

// One import per public key of a history; a key that does not import
// signs nothing
const publicKeyCache = () => {
  const imported = new Map();
  return (text) => {
    let key = imported.get(text);
    if (key === undefined) {
      const spki = cryptoFromBase64Url(text);
      key = importKey(spki, 'sign', 'public').catch(() => null);
      imported.set(text, key);
    }
    return key;
  };
};

const isLinkSigned = async (key, link, signature) => {
  if (key === null || signature === null) return false;
  const domain = KEYS_ENDORSEMENT_DOMAIN;
  return verify(key, domain, link, signature).catch(() => false);
};

// The earlier version endorses the later one and the later one proves it
// holds its key: both sign the link of their public keys
const isLinked = async (history, from, to, keyOf) => {
  const link = endorsedLink(history, from, to);
  const endorser = await keyOf(from.publicKey);
  const isEndorsed = await isLinkSigned(endorser, link, to.endorsement);
  if (!isEndorsed) return false;
  return isLinkSigned(await keyOf(to.publicKey), link, to.proof);
};

const historyResult = (reason, versions, endorsed, keyOf) => {
  const list = versions.map((item, i) => {
    const { version, created, publicKey } = item;
    return { version, created, publicKey, endorsed: endorsed[i] === true };
  });
  // A version signs what was signed, at `end`, by the time the next one
  // was created; a later version may sign earlier. False for a version
  // replaced before `end`, or without one
  const publicKey = async (record, end) => {
    const version = record?.signerVersion;
    const at = list.findIndex((item) => item.version === version);
    if (at < 0 || !list[at].endorsed) return null;
    const next = list[at + 1];
    const limit = next === undefined ? Infinity : Date.parse(next.created);
    if (!Number.isFinite(end) || end > limit) return false;
    return keyOf(list[at].publicKey);
  };
  const broken = list.find((item) => !item.endorsed);
  const problem = broken ? `Version ${broken.version} is not endorsed` : '';
  const valid = reason === '' && broken === undefined;
  return { valid, reason: reason || problem, versions: list, publicKey };
};

// The public history of a `sign` key, checked from `trusted`, a version
// the client kept with its public key, in both directions: a later version
// counts when every link from the trusted one up to it is signed by both
// sides, an earlier one when every link down to it is. Each version says
// whether it is endorsed, and `publicKey(record, end)` finds the key of a
// `signerVersion` among the endorsed ones. Period records take the lookup
// of `verifyNodeKeys` instead
const verifyKeyHistory = async (history, trusted) => {
  if (!isTrustedVersion(trusted)) {
    throw new TypeError('Invalid trusted key version');
  }
  const keyOf = publicKeyCache();
  if (!isPublicHistory(history)) {
    return historyResult('Invalid key history', [], [], keyOf);
  }
  const { versions } = history;
  const at = versions.findIndex((item) => item.version === trusted.version);
  const endorsed = versions.map(() => false);
  if (at < 0) {
    const reason = 'The trusted version is missing';
    return historyResult(reason, versions, endorsed, keyOf);
  }
  if (versions[at].publicKey !== trusted.publicKey) {
    const reason = 'Another key under the trusted version';
    return historyResult(reason, versions, endorsed, keyOf);
  }
  endorsed[at] = true;
  for (let i = at + 1; i < versions.length && endorsed[i - 1]; i++) {
    endorsed[i] = await isLinked(history, versions[i - 1], versions[i], keyOf);
  }
  for (let i = at - 1; i >= 0 && endorsed[i + 1]; i--) {
    endorsed[i] = await isLinked(history, versions[i], versions[i + 1], keyOf);
  }
  return historyResult('', versions, endorsed, keyOf);
};

// binary-encryption.js

// Each physical slot includes a version byte, a random nonce and the GCM tag.
// Logical sectors align with ordinary stream and transfer block sizes.
const CIPHER_DATA = 65536;
const CIPHER_SLOT = CIPHER_DATA + CRYPTO_FRAME_OVERHEAD;
const CIPHER_GROUP = 16;
const CIPHER_DOMAIN = 'gs:binary-at-rest:1';

// On-disk layout of a binary namespace, shared with lib/binary.js
const binaryRoot = (namespace) => {
  if (!isSegment(namespace)) throw new TypeError('Invalid binary namespace');
  return `binaries/${namespace}`;
};

const binaryFolder = (namespace, kind) => `${binaryRoot(namespace)}/${kind}`;

const CIPHER_OPENED = 32;
const POLICY_CACHE = 128;

const sectorOf = (offset) => Math.floor(offset / CIPHER_DATA);
const cipherBytes = (count) => count * CIPHER_SLOT;
const sectorAad = (ctx, index, tag) => [...ctx.aad, index, tag];

const cipherRangeAt = (ranges, index) => {
  const range = ranges[partitionPoint(ranges, (item) => item[1] <= index)];
  return range && range[0] <= index ? range[2] : null;
};

// Replace a run of logical sectors. Its fresh generation authenticates the
// exact ciphertext published for each slot, including after truncation/reuse.
const replaceCipherRange = (ranges, start, end, tag) => {
  const last = ranges.at(-1);
  if (tag !== null && last?.[1] === start && last[2] === tag) {
    return ranges.slice(0, -1).concat([[last[0], end, tag]]);
  }
  const next = [];
  for (const range of ranges) {
    const [from, to, generation] = range;
    if (to <= start || end <= from) {
      next.push(range);
    } else {
      if (from < start) next.push([from, start, generation]);
      if (end < to) next.push([end, to, generation]);
    }
  }
  if (tag !== null) next.push([start, end, tag]);
  return next.sort((a, b) => a[0] - b[0]);
};

// Keys loaded in a session that ended refuse their secret part
const isLive = (key) => {
  try {
    return key.secretKey !== null;
  } catch {
    return false;
  }
};

const cipherState = (length = 0, ranges = [], highWater = 0) => ({
  length,
  ranges,
  highWater,
});

const binaryCipherFiles = (files, options) => {
  const { encryption = {}, keys } = options;
  const access = keys ? keyAccess(keys) : null;
  const decide = typeof encryption === 'function' ? encryption : null;
  if (!decide && !isPlainObject(encryption)) {
    throw new TypeError('Invalid binary encryption policy');
  }
  const bindings = new Map(decide ? [] : Object.entries(encryption));
  const policies = new Map();
  const namespaceOf = (folder) => folder.split('/')[1];
  const keyFor = (name) => {
    const key = decide ? decide(name) : bindings.get(name);
    if (key === undefined || key === null) return null;
    if (!isSegment(key) || !access) {
      throw new TypeError('Invalid binary encryption key');
    }
    return key;
  };
  const policy = async (folder, create) => {
    const namespace = namespaceOf(folder);
    const root = binaryRoot(namespace);
    const keyId = keyFor(namespace);
    if (policies.has(namespace)) {
      if (keyId !== policies.get(namespace)) {
        throw codedError('ECONFLICT', 'Binary encryption policy changed');
      }
      return keyId;
    }
    // Deciding on a namespace's policy and writing it is one boundary
    const decide = async () => {
      const stored = await readJsonState(files, root, 'encryption.json');
      if (stored === undefined) {
        const metas = binaryFolder(namespace, 'cipher-meta');
        const encrypted = await files.list(metas);
        if (encrypted.length) {
          throw codedError('ECORRUPT', 'Binary encryption policy is missing');
        }
        if (!create) return keyId;
        if (keyId) {
          const folderOf = (kind) => binaryFolder(namespace, kind);
          const clear = await files.binary.bodies(folderOf('bodies'));
          const pending = await files.list(folderOf('pending'));
          const sealed = await files.list(folderOf('sealed'));
          if (clear.length || pending.length || sealed.length) {
            throw codedError(
              'ECONFLICT',
              'Existing binary namespace is unencrypted',
            );
          }
          // Prepared before the boundary where possible; here it fails
          // fast with ELOCKED and never waits
          await access.loadOrCreate(keyId, 'data');
        }
        await writeJsonState(files, root, 'encryption.json', { keyId });
      } else if (stored?.keyId !== keyId) {
        throw codedError(
          'ECONFLICT',
          'Binary encryption key does not match namespace',
        );
      }
      trimOldest(policies, POLICY_CACHE - 1);
      policies.set(namespace, keyId);
      return keyId;
    };
    const lock = `binary-policy:${namespace}`;
    return files.lock(lock, 'exclusive', () => files.protect(decide));
  };

  const binary = files.binary;
  const readKey = async (keyId, version) => {
    const key = await access.load(keyId, { version });
    if (key?.purpose !== 'data') {
      throw codedError('EKEY', 'Binary encryption key unavailable');
    }
    return key;
  };

  // Metadata opened or written here is reused while its file keeps the
  // same text: every write seals a fresh nonce, so a change is never missed
  const opened = new Map();
  const remember = (ctx, state, text) => {
    const key = `${ctx.meta}/${ctx.name}`;
    opened.delete(key);
    if (state.redo) return;
    trimOldest(opened, CIPHER_OPENED - 1);
    opened.set(key, { ctx, state, text });
  };

  // Every seal and open is a guarded key use: it fails with ELOCKED once
  // the session that loaded the key ended, so a reader re-checks per read
  const withKey = (ctx, task) =>
    access.use(ctx.key, ({ secretKey }) => task(secretKey));

  const writeMeta = async (ctx, state) => {
    const frame = await withKey(ctx, (key) => sealText(key, state, ctx.aad));
    const text = JSON.stringify({ version: ctx.key.version, frame });
    await files.write(ctx.meta, ctx.name, text);
    remember(ctx, state, text);
  };

  const replay = async (ctx, state) => {
    const transaction = state.redo;
    if (!transaction) return state;
    if (transaction.frames) {
      await binary.write(
        ctx.physical,
        ctx.body,
        transaction.offset,
        cryptoFromBase64Url(transaction.frames),
      );
    }
    if (transaction.trim !== undefined) {
      await binary.truncate(ctx.physical, ctx.body, transaction.trim);
    }
    const done = cipherState(state.length, state.ranges, state.highWater);
    await writeMeta(ctx, done);
    return done;
  };

  const openBody = async (folder, body, keyId, create) => {
    if (!isUuid(body)) throw new TypeError('Invalid encrypted body id');
    const namespace = namespaceOf(folder);
    const root = binaryRoot(namespace);
    const meta = binaryFolder(namespace, 'cipher-meta');
    const physical = binaryFolder(namespace, 'ciphertext');
    const name = `${body}.json`;
    const text = await files.read(meta, name);
    const known = opened.get(`${meta}/${name}`);
    const isKnown = text !== undefined && known?.text === text;
    if (isKnown && isLive(known.ctx.key)) return known;
    if (text === undefined) {
      const bytes = await binary.size(physical, body);
      if (bytes >= 0) {
        throw codedError('ECORRUPT', 'Missing encrypted body metadata');
      }
      if (!create) return null;
    }
    const header = text === undefined ? null : JSON.parse(text);
    if (header === null && text !== undefined) {
      throw codedError('ECORRUPT', 'Invalid encrypted body metadata');
    }
    if (
      header &&
      (!Number.isSafeInteger(header.version) || header.version < 1)
    ) {
      throw codedError('ECORRUPT', 'Invalid encrypted body version');
    }
    const key = await readKey(keyId, header?.version);
    const aad = [CIPHER_DOMAIN, root, body, keyId, key.version];
    const ctx = { meta, physical, name, body, key, aad };
    let state = cipherState();
    if (header) {
      const frame = header.frame;
      state = await withKey(ctx, (secret) => openText(secret, frame, aad));
      // A read finishes an interrupted write in a boundary of its own
      if (state.redo) state = await files.protect(() => replay(ctx, state));
      else remember(ctx, state, text);
    } else {
      await writeMeta(ctx, state);
    }
    return { ctx, state };
  };

  const readSector = async (ctx, index, tag) => {
    if (!tag) return new Uint8Array(CIPHER_DATA);
    const frame = await binary.read(
      ctx.physical,
      ctx.body,
      cipherBytes(index),
      CIPHER_SLOT,
    );
    const aad = sectorAad(ctx, index, tag);
    return withKey(ctx, (key) => openBytes(key, frame, aad));
  };

  const writeGroup = async (ctx, state, offset, input, length, trim) => {
    const first = sectorOf(offset);
    const end = sectorOf(offset + input.length - 1) + 1;
    const last = state.ranges.at(-1);
    const extend = first >= state.highWater && last?.[1] === first;
    const tag = extend ? last[2] : createUuid();
    const sectors = [];
    let overwrite = false;
    for (let index = first; index < end; index++) {
      const base = index * CIPHER_DATA;
      const from = Math.max(base, offset);
      const to = Math.min(base + CIPHER_DATA, offset + input.length);
      const bytes = input.subarray(from - offset, to - offset);
      const whole = bytes.length === CIPHER_DATA;
      const previous = cipherRangeAt(state.ranges, index);
      if (previous) overwrite = true;
      const plain = whole ? bytes : await readSector(ctx, index, previous);
      if (!whole) plain.set(bytes, from - base);
      sectors.push(plain);
    }
    const frames = new Uint8Array(cipherBytes(end - first));
    const sealSector = async (plain, i) => {
      const aad = sectorAad(ctx, first + i, tag);
      const frame = await withKey(ctx, (key) => sealBytes(key, plain, aad));
      frames.set(frame, cipherBytes(i));
    };
    await Promise.all(sectors.map(sealSector));
    let ranges = replaceCipherRange(state.ranges, first, end, tag);
    if (trim !== undefined) {
      ranges = replaceCipherRange(ranges, end, Infinity, null);
    }
    if (ranges.length > 65536) {
      throw new RangeError('Encrypted binary extent limit');
    }
    const next = cipherState(length, ranges, Math.max(state.highWater, end));
    const position = cipherBytes(first);
    if (overwrite || trim !== undefined) {
      // A torn positional write can affect neighbors in the same sector.
      // Publish its authenticated ciphertext redo before touching that slot.
      const redo = { offset: position, frames: cryptoBase64Url(frames) };
      if (trim !== undefined) redo.trim = trim;
      const staged = { ...next, redo };
      await writeMeta(ctx, staged);
      return replay(ctx, staged);
    }
    if (extend) {
      // Reserve this high-water mark before reusing the adjacent extent tag.
      // Recovery of a failed append will choose a fresh tag for these slots.
      await writeMeta(ctx, cipherState(state.length, state.ranges, end));
    }
    await binary.write(ctx.physical, ctx.body, position, frames);
    await writeMeta(ctx, next);
    return next;
  };

  // A mutation and its metadata, redo record included, is one boundary
  const operate = async (folder, body, create, plain, encrypted) => {
    const keyId = await policy(folder, create);
    if (!keyId) return plain();
    const run = async () => {
      const opened = await openBody(folder, body, keyId, create);
      return encrypted(opened);
    };
    const step = create ? () => files.protect(run) : run;
    const lock = `cipher:${namespaceOf(folder)}:${body}`;
    return files.lock(lock, 'exclusive', step);
  };

  // Runs of up to a group of present sectors are read and opened together
  const readOpened = async (opened, offset, length) => {
    if (!opened || offset + length > opened.state.length) {
      throw codedError('ECORRUPT', 'Encrypted binary range unavailable');
    }
    const { ctx, state } = opened;
    const result = new Uint8Array(length);
    const end = Math.ceil((offset + length) / CIPHER_DATA);
    for (let first = sectorOf(offset); first < end;) {
      const tags = [];
      for (let index = first; index < end && tags.length < CIPHER_GROUP;) {
        const tag = cipherRangeAt(state.ranges, index++);
        if (!tag) break;
        tags.push(tag);
      }
      if (tags.length === 0) {
        first++;
        continue;
      }
      const encrypted = await binary.read(
        ctx.physical,
        ctx.body,
        cipherBytes(first),
        cipherBytes(tags.length),
      );
      const openAll = (key) => {
        const opens = tags.map((tag, i) => {
          const frame = encrypted.subarray(cipherBytes(i), cipherBytes(i + 1));
          const aad = sectorAad(ctx, first + i, tag);
          return openBytes(key, frame, aad);
        });
        return Promise.all(opens);
      };
      const blocks = await withKey(ctx, openAll);
      for (let i = 0; i < blocks.length; i++) {
        const base = (first + i) * CIPHER_DATA;
        const from = Math.max(base, offset);
        const to = Math.min(base + CIPHER_DATA, offset + length);
        result.set(blocks[i].subarray(from - base, to - base), from - offset);
      }
      first += tags.length;
    }
    return result;
  };

  const read = (folder, body, offset, length) =>
    operate(
      folder,
      body,
      false,
      () => binary.read(folder, body, offset, length),
      (opened) => readOpened(opened, offset, length),
    );

  const write = (folder, body, offset, bytes, settings = {}) =>
    operate(
      folder,
      body,
      true,
      () => binary.write(folder, body, offset, bytes, settings),
      async ({ ctx, state }) => {
        let next = state;
        let position = offset;
        while (position < offset + bytes.length) {
          settings.signal?.throwIfAborted();
          const boundary = (sectorOf(position) + CIPHER_GROUP) * CIPHER_DATA;
          const end = Math.min(boundary, offset + bytes.length);
          const part = bytes.subarray(position - offset, end - offset);
          next = await writeGroup(
            ctx,
            next,
            position,
            part,
            Math.max(next.length, end),
          );
          position = end;
        }
      },
    );

  const truncate = (folder, body, size) =>
    operate(
      folder,
      body,
      true,
      () => binary.truncate(folder, body, size),
      async ({ ctx, state }) => {
        if (size >= state.length) {
          if (size !== state.length) {
            await writeMeta(
              ctx,
              cipherState(size, state.ranges, state.highWater),
            );
          }
          return;
        }
        const end = Math.ceil(size / CIPHER_DATA);
        const trim = cipherBytes(Math.min(end, state.ranges.at(-1)?.[1] ?? 0));
        const tail = size % CIPHER_DATA;
        if (tail && cipherRangeAt(state.ranges, end - 1)) {
          await writeGroup(
            ctx,
            state,
            size,
            new Uint8Array(CIPHER_DATA - tail),
            size,
            trim,
          );
          return;
        }
        const ranges = replaceCipherRange(state.ranges, end, Infinity, null);
        const staged = {
          ...cipherState(size, ranges, state.highWater),
          redo: { trim },
        };
        await writeMeta(ctx, staged);
        await replay(ctx, staged);
      },
    );

  const size = (folder, body) =>
    operate(
      folder,
      body,
      false,
      () => binary.size(folder, body),
      async (opened) => {
        if (!opened) return -1;
        const { state, ctx } = opened;
        const allocated = state.ranges.at(-1)?.[1] ?? 0;
        const physical = allocated ? await binary.size(ctx.physical, body) : 0;
        if (physical < cipherBytes(allocated)) {
          throw codedError('ECORRUPT', 'Encrypted binary payload is truncated');
        }
        return state.length;
      },
    );
  // Removal needs no key, so it continues while keys are locked
  const remove = async (folder, body) => {
    const keyId = await policy(folder, false);
    if (!keyId) return binary.remove(folder, body);
    if (!isUuid(body)) throw new TypeError('Invalid encrypted body id');
    const namespace = namespaceOf(folder);
    const meta = binaryFolder(namespace, 'cipher-meta');
    const physical = binaryFolder(namespace, 'ciphertext');
    const name = `${body}.json`;
    const drop = async () => {
      await binary.remove(physical, body);
      await files.remove(meta, name);
      opened.delete(`${meta}/${name}`);
    };
    const step = () => files.protect(drop);
    return files.lock(`cipher:${namespace}:${body}`, 'exclusive', step);
  };
  const bodies = async (folder) => {
    const protectedKey = await policy(folder, false);
    if (!protectedKey) return binary.bodies(folder);
    const metas = binaryFolder(namespaceOf(folder), 'cipher-meta');
    const names = await files.list(metas);
    return names.map((name) => name.slice(0, -5));
  };
  // A body that does not change while its source is open has its metadata
  // opened once, and its sectors are read without the per-body lock
  const open = (folder, body) => {
    if (!keyFor(namespaceOf(folder))) return binary.open(folder, body);
    let opening = null;
    const read = async (offset, length) => {
      opening ??= operate(
        folder,
        body,
        false,
        () => null,
        (value) => value,
      );
      const current = opening;
      try {
        return await readOpened(await current, offset, length);
      } catch (error) {
        // Metadata opened in an ended session is opened again after unlock
        if (error?.code === 'ELOCKED' && opening === current) opening = null;
        throw error;
      }
    };
    return { read };
  };

  // Lock drops opened metadata and policies; the namespaces whose policy
  // was read as encrypted are the ones in use
  const cipher = {
    isEncrypted: (namespace) => keyFor(namespace) !== null,
    // The key of a namespace without a stored policy is created before
    // any boundary, so its policy boundary only finds it
    async prepare(namespace) {
      const keyId = keyFor(namespace);
      if (!keyId || policies.has(namespace)) return;
      const root = binaryRoot(namespace);
      const stored = await readJsonState(files, root, 'encryption.json');
      if (stored === undefined) await access.loadOrCreate(keyId, 'data');
    },
    namespaces() {
      const found = [];
      for (const entry of policies) if (entry[1]) found.push(entry[0]);
      return found;
    },
    wipe() {
      opened.clear();
      policies.clear();
    },
  };

  // Descriptor access establishes the persistent namespace policy before any
  // pending/sealed handle is exposed, including plaintext streaming handles.
  const checked =
    (method, create) =>
    async (folder, ...args) => {
      await policy(folder, create);
      return files[method](folder, ...args);
    };
  return {
    ...files,
    read: checked('read', false),
    write: checked('write', true),
    list: checked('list', false),
    remove: checked('remove', false),
    binary: { read, write, open, size, truncate, remove, bodies },
    cipher,
  };
};

// binary.js

const BINARY_PROTECTED = Symbol('binary namespace protected');
const BINARY_LOCK = Symbol('binary handle locked');

const BINARY_VERSION = 3;
const BINARY_MANIFEST_DOMAIN = 'gs:binary:manifest:3';
const BINARY_CHUNK = 4 * 1024 * 1024;
const BINARY_MAX_CHUNK = 16 * 1024 * 1024;
const BINARY_MAX_CHUNKS = 16384;
const BINARY_MAX_RANGES = 16384;
const BINARY_MAX_READ = 16 * 1024 * 1024;
const BINARY_MAX_WRITE = 16 * 1024 * 1024;
const BINARY_MAX_INFLIGHT = 64 * 1024 * 1024;
const BINARY_MAX_HANDLES = 256;
const BINARY_MAX_OPERATIONS = 256;
const BINARY_BLOCK = 1024 * 1024;
const BINARY_HASHES = 4;
const BINARY_HASH_KINDS = ['sha256', 'tree'];
const BINARY_TREE_LEAF = 64 * 1024;
const BINARY_GC_OPTIONS = ['signal', 'references', 'draftsBefore'];

const binaryMissing = () => codedError('ENOTFOUND', 'Binary is unavailable');

const binaryBusy = () => codedError('EBUSY', 'Binary is in use');

const binaryLocked = () => codedError('ELOCKED', 'Storage is locked');

const binaryComplete = (bytes, length) => {
  if (bytes.byteLength === length) return bytes;
  throw codedError('ECORRUPT', 'Incomplete binary read');
};

// A binary is named by its namespace, hash scheme and digest. Equal digests
// under different schemes are different binaries: a one-leaf tree root is
// SHA-256 of 0x00 || bytes, and both schemes hash an empty object to SHA-256
// of nothing. The key names descriptor and pin files, locks, caches and
// collection marks
const binaryIdentity = (ref) => {
  const { hash, digest } = ref;
  const isValid = BINARY_HASH_KINDS.includes(hash) && isDigest(digest);
  return isValid ? `${hash}-${digest}` : null;
};

const binaryParseIdentity = (key) => {
  const at = key?.indexOf('-');
  if (!(at > 0)) return null;
  const ref = { hash: key.slice(0, at), digest: key.slice(at + 1) };
  return binaryIdentity(ref) === key ? ref : null;
};

// The one reference normalizer: every reference the library writes carries
// its hash scheme
const binaryReference = (ref) => {
  if (!isPlainObject(ref)) throw new TypeError('Invalid binary reference');
  const { namespace, hash, digest, size } = ref;
  const isSize = size === undefined || isNatural(size);
  if (!isSegment(namespace) || binaryIdentity(ref) === null || !isSize) {
    throw new TypeError('Invalid binary reference');
  }
  if (size === undefined) return { namespace, hash, digest };
  return { namespace, hash, digest, size };
};

const binaryPreviewReference = (ref) => {
  if (!isPlainObject(ref)) throw new TypeError('Invalid binary preview');
  const { namespace, id, size } = ref;
  if (!isSegment(namespace) || !isUuid(id) || !isNatural(size)) {
    throw new TypeError('Invalid binary preview');
  }
  return { namespace, id, size };
};

const binaryFileName = (ref) => `${binaryIdentity(ref)}.json`;

const binaryRetentionKey = (namespace, body) => `body:${namespace}:${body}`;

const binaryMutationKey = (namespace, body) => `binary:${namespace}:${body}`;

const binaryDescriptorKey = (ref) =>
  `sealed:${ref.namespace}:${binaryIdentity(ref)}`;

const binaryCheckLength = (value, maximum) => {
  const isLength = isNatural(value) && value <= maximum;
  if (!isLength) throw new RangeError('Invalid range');
  return value;
};

const binaryCheckRange = (offset, length, limit, max = BINARY_MAX_READ) => {
  binaryCheckLength(offset, limit);
  binaryCheckLength(length, max);
  binaryCheckLength(offset + length, limit);
};

const binaryBlockOf = ({ blockSize = BINARY_BLOCK }) => {
  if (blockSize < 1) throw new RangeError('Invalid stream block size');
  return binaryCheckLength(blockSize, BINARY_MAX_READ);
};

const binaryIsChunkSize = (value) =>
  Number.isSafeInteger(value) && value > 0 && value <= BINARY_MAX_CHUNK;

const binaryIsTreeChunk = (value) =>
  binaryIsChunkSize(value) &&
  value >= BINARY_TREE_LEAF &&
  (value & (value - 1)) === 0;

const binaryCheckHash = (hash, chunkSize) => {
  if (!BINARY_HASH_KINDS.includes(hash)) return false;
  return hash !== 'tree' || binaryIsTreeChunk(chunkSize);
};

// The 'tree' scheme, whose name is its version (a change needs a new name):
// the RFC 9162 2.1.1 Merkle tree hash with SHA-256 over 64 KiB leaves. A leaf
// hashes 0x00 || bytes (the last may be shorter), a node 0x01 || left ||
// right, and an empty object is SHA-256 of nothing. A chunk of 2^k leaves
// (64 KiB to 16 MiB) is a complete subtree, so its root combines with the
// others by the node rule into the root of the object. That root is not the
// SHA-256 of the file. WebCrypto copies its input when called, so one buffer
// serves every leaf
const binaryTreeChunk = async (bytes) => {
  const scratch = new Uint8Array(BINARY_TREE_LEAF + 1);
  const leaves = [];
  for (let at = 0; at < bytes.length; at += BINARY_TREE_LEAF) {
    const leaf = bytes.subarray(at, at + BINARY_TREE_LEAF);
    scratch.set(leaf, 1);
    leaves.push(sha256(scratch.subarray(0, leaf.length + 1)));
  }
  return merkleRoot(await Promise.all(leaves));
};

const binaryChunkHash = (value) =>
  value.hash === 'tree' ? binaryTreeChunk : sha256;

const binaryBlockSize = (chunkSize) => {
  const count = Math.max(1, Math.floor(BINARY_CHUNK / chunkSize));
  return chunkSize * count;
};

const binaryContains = (ranges, start, end) => {
  if (start === end) return true;
  const index = partitionPoint(ranges, (range) => range[1] <= start);
  const range = ranges[index];
  return range !== undefined && range[0] <= start && range[1] >= end;
};

const binaryOverlaps = (ranges, start, end) => {
  const index = partitionPoint(ranges, (range) => range[1] <= start);
  const range = ranges[index];
  return range !== undefined && range[0] < end;
};

const binaryReplaceRanges = (ranges, first, after, replacement) => {
  const removed = after - first;
  if (ranges.length - removed + replacement.length > BINARY_MAX_RANGES) {
    throw new RangeError('Too many disjoint binary ranges');
  }
  return ranges.toSpliced(first, removed, ...replacement);
};

const binaryAddRange = (ranges, start, end) => {
  if (start === end) return ranges;
  const first = partitionPoint(ranges, (range) => range[1] < start);
  const after = partitionPoint(ranges, (range) => range[0] <= end);
  if (first === after) {
    return binaryReplaceRanges(ranges, first, after, [[start, end]]);
  }
  const left = ranges[first];
  const right = ranges[after - 1];
  if (first + 1 === after && left[0] <= start && left[1] >= end) {
    return ranges;
  }
  const merged = [Math.min(start, left[0]), Math.max(end, right[1])];
  return binaryReplaceRanges(ranges, first, after, [merged]);
};

const binaryCutRange = (ranges, start, end) => {
  if (start === end) return ranges;
  const first = partitionPoint(ranges, (range) => range[1] <= start);
  const after = partitionPoint(ranges, (range) => range[0] < end);
  if (first === after) return ranges;
  const left = ranges[first];
  const right = ranges[after - 1];
  const replacement = [];
  if (left[0] < start) replacement.push([left[0], start]);
  if (right[1] > end) replacement.push([end, right[1]]);
  return binaryReplaceRanges(ranges, first, after, replacement);
};

const binaryTotal = (ranges) => {
  let total = 0;
  for (let i = 0; i < ranges.length; i++) {
    const range = ranges[i];
    total += range[1] - range[0];
  }
  return total;
};

const checkedManifests = new WeakSet();
const manifestChecksums = new WeakMap();

const binaryManifest = (value) => {
  if (checkedManifests.has(value)) return value;
  if (!isPlainObject(value)) throw new TypeError('Invalid binary manifest');
  const { hash, size, chunkSize, digest, chunks } = value;
  const isSizes = isNatural(size) && binaryIsChunkSize(chunkSize);
  const isShape = isSizes && isDigest(digest);
  const isHash = binaryCheckHash(hash, chunkSize);
  if (!isShape || !isHash || !Array.isArray(chunks)) {
    throw new TypeError('Invalid binary manifest');
  }
  const count = Math.ceil(size / chunkSize);
  if (chunks.length !== count || count > BINARY_MAX_CHUNKS) {
    throw new TypeError('Invalid binary manifest chunk count');
  }
  const list = [];
  for (let i = 0; i < count; i++) {
    const chunk = chunks[i];
    if (!isDigest(chunk)) throw new TypeError('Invalid binary chunk digest');
    list.push(chunk);
  }
  const frozen = Object.freeze(list);
  return Object.freeze({ hash, size, chunkSize, digest, chunks: frozen });
};

// Accepting a tree, empty or one-chunk manifest checks that its chunk
// digests combine into its digest, so verified chunks also verify the
// object. SHA-256 chunks of a larger object do not bind its digest
const binaryCheckManifest = async (manifest) => {
  if (checkedManifests.has(manifest)) return manifest;
  const { hash, chunks, digest } = manifest;
  if (hash === 'tree' || chunks.length < 2) {
    const root = await merkleRoot(chunks);
    if (root !== digest) {
      throw codedError(
        'EINVALID',
        'Binary manifest chunks do not match its root',
      );
    }
  }
  checkedManifests.add(manifest);
  return manifest;
};

const binarySameManifest = (left, right) => {
  if (left.size !== right.size || left.digest !== right.digest) return false;
  if (left.chunkSize !== right.chunkSize || left.hash !== right.hash) {
    return false;
  }
  for (let i = 0; i < left.chunks.length; i++) {
    if (left.chunks[i] !== right.chunks[i]) return false;
  }
  return true;
};

const binaryCheckRanges = (ranges, limit, alignment) => {
  if (!Array.isArray(ranges) || ranges.length > BINARY_MAX_RANGES) return false;
  let previous = -1;
  for (let i = 0; i < ranges.length; i++) {
    const range = ranges[i];
    if (!Array.isArray(range) || range.length !== 2) return false;
    const start = range[0];
    const end = range[1];
    const isInteger = Number.isSafeInteger(start) && Number.isSafeInteger(end);
    const isOrdered = isInteger && start > previous && end > start;
    if (!isOrdered || end > limit) return false;
    const isStartAligned = start % alignment === 0;
    const isEndAligned = end === limit || end % alignment === 0;
    if (!isStartAligned || !isEndAligned) return false;
    previous = end;
  }
  return true;
};

const binaryDisjointRanges = (ranges, fragments) => {
  let i = 0;
  for (const [start, end] of fragments) {
    while (i < ranges.length && ranges[i][1] <= start) i++;
    if (i < ranges.length && ranges[i][0] < end) return false;
  }
  return true;
};

// When a draft was last written, in ms since the epoch. A receipt kept
// before the time was saved counts as written long ago
const binaryReceiptTime = (value) => {
  const { time = 0 } = value;
  return isNatural(time) ? time : null;
};

// A manifest-bound draft confirms whole chunks and keeps unverified pieces
// apart as fragments.
const binaryReceipt = (value, manifest, namespace, body) => {
  const { hash, size, length, chunkSize, ranges, fragments } = value;
  const isSize = size === null || isNatural(size);
  const isBounded =
    isSize && isNatural(length) && (size === null || length <= size);
  const time = binaryReceiptTime(value);
  const isFormat =
    value.version === BINARY_VERSION && isBounded && time !== null;
  const isChunk = binaryIsChunkSize(chunkSize);
  const isHash = isChunk && binaryCheckHash(hash, chunkSize);
  if (!isFormat || !isHash) {
    throw codedError('ECORRUPT', 'Invalid binary receipt');
  }
  const isBound = manifest !== null;
  const isManifest =
    !isBound ||
    (manifest.size === size &&
      manifest.chunkSize === chunkSize &&
      manifest.hash === hash);
  const isRanges =
    binaryCheckRanges(ranges, size ?? length, isBound ? chunkSize : 1) &&
    (ranges.length === 0 || ranges.at(-1)[1] <= length);
  const isFragmented =
    binaryCheckRanges(fragments, length, 1) &&
    (fragments.length === 0 || isBound) &&
    binaryDisjointRanges(ranges, fragments);
  if (!isManifest || !isRanges || !isFragmented) {
    throw codedError('ECORRUPT', 'Invalid binary receipt');
  }
  const fields = { hash, size, length, chunkSize, manifest };
  return { namespace, body, ...fields, ranges, fragments, time };
};

const binaryDescriptor = (text, ref) => {
  if (text === undefined) return null;
  const value = JSON.parse(text);
  if (!isPlainObject(value)) {
    throw codedError('ECORRUPT', 'Invalid binary descriptor');
  }
  const manifest = binaryManifest(value.manifest);
  const { body } = value;
  const isOwner = binaryIdentity(manifest) === binaryIdentity(ref);
  if (value.version !== BINARY_VERSION || !isOwner || !isUuid(body)) {
    throw codedError('ECORRUPT', 'Invalid binary descriptor');
  }
  return { namespace: ref.namespace, body, manifest };
};

// The sealed reference of a descriptor or a sealed receipt
const binaryRefOf = ({ namespace, manifest }) => {
  const { hash, digest, size } = manifest;
  return { namespace, hash, digest, size };
};

// A supplied publication callback permits only by returning true
const binaryAuthorize = async (authorize, ref, read) => {
  if (authorize === undefined) return;
  const verdict = await authorize(ref, read);
  if (verdict !== true) {
    throw codedError('EACCESS', 'Binary publication is not authorized');
  }
};

// Receipts are parsed afresh for each operation, so their ranges are not
// shared with the caller
const binaryProgress = (receipt) => {
  const { size, length, ranges } = receipt;
  return { size, length, confirmed: binaryTotal(ranges), ranges };
};

const binarySettle = async (promise) => {
  try {
    await promise;
  } catch {
    // The caller is draining work after the operation has finished.
  }
};

const binaryChunkDigests = async (bytes, value) => {
  const { chunkSize } = value;
  const hash = binaryChunkHash(value);
  const chunks = [];
  let offset = 0;
  while (offset < bytes.length) {
    const pending = [];
    for (let i = 0; i < BINARY_HASHES && offset < bytes.length; i++) {
      const end = offset + chunkSize;
      pending.push(hash(bytes.subarray(offset, end)));
      offset = end;
    }
    const results = await Promise.allSettled(pending);
    for (const result of results) {
      if (result.status === 'rejected') throw result.reason;
      chunks.push(result.value);
    }
  }
  return chunks;
};

// Chunk digests and the running SHA-256 of the first `length` bytes are kept
// in memory for the open draft. The mutation lock protects cache updates until
// the body write and receipt save succeed. Sealing rereads bytes without
// such a record, including after reopening, to detect damage after a write.
const binaryHashedFiles = new WeakMap();
// The chunk each draft's recovery goes on from, by mutation key, since the
// files were opened: Infinity once its receipt names every byte a hash
// confirmed. Writes keep the receipt, so only a crash leaves bytes it
// leaves out. A recovery reads BINARY_RECOVER_BYTES at most in one open
// and goes on in the next, so no call reads a whole sparse body
const binaryRecoveredFiles = new WeakMap();
const BINARY_RECOVER_BYTES = 64 * 1024 * 1024;

// `bytes` at `start` are whole chunks: their digests are given or are the
// manifest's
const binaryHashed = (hashed, key, receipt, start, bytes, digests) => {
  const { hash, chunkSize, manifest } = receipt;
  const checksum = manifestChecksums.get(manifest);
  let record = hashed.get(key);
  if (record === undefined || record.checksum !== checksum) {
    const whole = hash === 'sha256' ? createHash('sha256') : null;
    record = { checksum, length: 0, whole, chunks: [] };
    hashed.set(key, record);
  }
  const first = start / chunkSize;
  const count = Math.ceil(bytes.byteLength / chunkSize);
  for (let i = 0; i < count; i++) {
    record.chunks[first + i] = digests?.[i] ?? manifest.chunks[first + i];
  }
  if (start !== record.length) return;
  record.whole?.update(bytes);
  record.length += bytes.byteLength;
};

// Before bytes from `position` change: chunk digests from its chunk on are
// dropped, and a running SHA-256 past it cannot go back
const binaryRewind = (hashed, key, receipt, position) => {
  const record = hashed.get(key);
  if (record === undefined) return;
  const index = Math.floor(position / receipt.chunkSize);
  if (record.chunks.length > index) record.chunks.length = index;
  if (position >= record.length) return;
  if (record.whole !== null) return void hashed.delete(key);
  record.length = index * receipt.chunkSize;
};

const binaryScanned = async (receipt, chunks, whole) => {
  const { hash, size, chunkSize, manifest } = receipt;
  const digest = whole?.digest('hex');
  if (manifest !== null) {
    if (whole === null || digest === manifest.digest) return manifest;
    throw codedError('EINVALID', 'Binary content does not match its manifest');
  }
  if (whole !== null) return { hash, size, chunkSize, digest, chunks };
  const isRoot = hash === 'tree' || chunks.length === 0;
  const root = isRoot ? await merkleRoot(chunks) : chunks[0];
  return { hash, size, chunkSize, digest: root, chunks };
};

// Seal reads chunks without an in-memory digest, and for SHA-256 over
// several chunks the bytes after its running hash.
const binaryScan = async (read, receipt, record, budget, signal) => {
  const { hash, size, chunkSize, manifest } = receipt;
  const available = budget.available;
  const pairedChunks = Math.floor(available / (2 * chunkSize));
  const block = Math.min(
    binaryBlockSize(chunkSize),
    Math.max(1, pairedChunks) * chunkSize,
  );
  const count = Math.ceil(size / chunkSize);
  const chunks = manifest?.chunks ?? record?.chunks.slice(0, count) ?? [];
  const isKnown = (i) => record?.chunks[i] !== undefined;
  const isWhole = hash === 'sha256' && count > 1;
  const prefix = isWhole && record?.whole ? record : null;
  const whole = prefix?.whole ?? (isWhole ? createHash('sha256') : null);
  const from = prefix?.length ?? 0;
  const reads = [];
  for (let i = 0; i < count; i++) {
    const start = i * chunkSize;
    const isHashed = !isKnown(i);
    if (!isHashed && (whole === null || start < from)) continue;
    const end = Math.min(start + chunkSize, size);
    const last = reads.at(-1);
    const isJoined = last?.end === start && last.isHashed === isHashed;
    if (isJoined && end - last.start <= block) last.end = end;
    else reads.push({ start, end, isHashed });
  }
  signal?.throwIfAborted();
  if (reads.length === 0) return binaryScanned(receipt, chunks, whole);
  const readLength = ({ start, end }) => end - start;
  let peak = 0;
  let previous = 0;
  for (const range of reads) {
    const length = readLength(range);
    const pair = previous + length;
    peak = Math.max(peak, pair <= available ? pair : length);
    previous = length;
  }
  const release = budget.reserve(peak);
  const readBlock = async (range) =>
    binaryComplete(await read(range), readLength(range));
  const startRead = (range) => {
    const pending = readBlock(range);
    pending.catch(() => {});
    return pending;
  };
  let reading = null;
  try {
    for (let r = 0; r < reads.length; r++) {
      signal?.throwIfAborted();
      reading ??= startRead(reads[r]);
      const bytes = await reading;
      reading = null;
      signal?.throwIfAborted();
      const next = reads[r + 1];
      if (next && bytes.byteLength + readLength(next) <= peak) {
        reading = startRead(next);
      }
      const { start, isHashed } = reads[r];
      if (whole !== null && start >= from) whole.update(bytes);
      if (!isHashed) continue;
      const digests = await binaryChunkDigests(bytes, receipt);
      const first = start / chunkSize;
      for (let i = 0; i < digests.length; i++) {
        if (manifest === null) {
          chunks[first + i] = digests[i];
        } else if (digests[i] !== chunks[first + i]) {
          throw codedError(
            'EINVALID',
            'Binary content does not match its manifest',
          );
        }
      }
    }
    signal?.throwIfAborted();
  } finally {
    await binarySettle(reading);
    release();
  }
  return binaryScanned(receipt, chunks, whole);
};

const binaryHold = async (files, key, signal) => {
  const acquired = Promise.withResolvers();
  const released = Promise.withResolvers();
  const hold = () => {
    acquired.resolve();
    return released.promise;
  };
  const held = files.lock(key, 'shared', hold, { signal });
  held.catch(acquired.reject);
  await acquired.promise;
  return () => {
    released.resolve();
    return held;
  };
};

// A pull reads one block of the source that open() returns: { read,
// position, end }. Cancellation settles that read, or the first open it
// races, before close() releases the protection held by the owner
const binaryStream = (open, options = {}) => {
  const { signal, streams, close, budget, blockSize } = options;
  let source = null;
  let reading = null;
  let finishing = null;
  let controller;
  let onAbort = null;
  let cancel = null;
  const finish = () => {
    finishing ??= (async () => {
      signal?.removeEventListener('abort', onAbort);
      await binarySettle(reading);
      try {
        await close?.();
      } finally {
        streams?.delete(cancel);
      }
    })();
    return finishing;
  };
  cancel = (reason) => {
    if (finishing === null) controller.error(reason);
    return finish();
  };
  onAbort = () => binarySettle(cancel(signal.reason));
  const start = (value) => {
    controller = value;
    streams?.add(cancel);
    if (!signal) return;
    if (signal.aborted) return void onAbort();
    signal.addEventListener('abort', onAbort, { once: true });
  };
  const read = async () => {
    source ??= await open();
    const size = Math.min(blockSize, source.end - source.position);
    if (size === 0) return null;
    const release = source.isReserved ? null : budget?.reserve(size);
    try {
      const bytes = binaryComplete(
        await source.read(source.position, size),
        size,
      );
      source.position += size;
      return bytes;
    } finally {
      release?.();
    }
  };
  const pull = async () => {
    try {
      reading = read();
      const bytes = await reading;
      reading = null;
      if (finishing !== null) return;
      if (bytes !== null) controller.enqueue(bytes);
      if (source.position === source.end) {
        await finish();
        controller.close();
      }
    } catch (error) {
      reading = null;
      await finish();
      throw error;
    }
  };
  return new ReadableStream(
    { start, pull, cancel: finish },
    { highWaterMark: 0 },
  );
};

const binaryTryRead = async (files, folder, body, offset, length) => {
  try {
    const bytes = await files.binary.read(folder, body, offset, length);
    return bytes.byteLength === length ? bytes : null;
  } catch {
    return null;
  }
};

const binaryReadDescriptor = async (files, ref) => {
  const folder = binaryFolder(ref.namespace, 'sealed');
  const text = await files.read(folder, binaryFileName(ref));
  return binaryDescriptor(text, ref);
};

// A draft's manifest is stored once in its own file, so each chunk rewrites
// only the small receipt. Both are written and removed under the draft's
// mutation lock, the manifest first: a receipt only exists with its own
const binaryWriteManifest = async (
  files,
  namespace,
  body,
  manifest,
  signal,
) => {
  const folder = binaryFolder(namespace, 'manifests');
  const text = JSON.stringify(manifest);
  const checksum = await digestText(BINARY_MANIFEST_DOMAIN, text);
  await files.write(folder, `${body}.json`, text, { signal });
  manifestChecksums.set(manifest, checksum);
};

const binaryReadManifest = async (files, namespace, body, checksum, known) => {
  const folder = binaryFolder(namespace, 'manifests');
  const text = await files.read(folder, `${body}.json`);
  const actual =
    text === undefined ? null : await digestText(BINARY_MANIFEST_DOMAIN, text);
  if (actual !== checksum) {
    throw codedError('ECORRUPT', 'Binary manifest is missing or changed');
  }
  if (known !== null) return known;
  const manifest = await binaryCheckManifest(binaryManifest(JSON.parse(text)));
  manifestChecksums.set(manifest, checksum);
  return manifest;
};

// A handle can reuse its immutable manifest when the receipt still binds it.
const binaryReadReceipt = async (
  files,
  namespace,
  id,
  known = null,
  fresh = false,
) => {
  const folder = binaryFolder(namespace, 'pending');
  const value = await readJsonState(files, folder, `${id}.json`);
  if (value === undefined) return null;
  if (!isPlainObject(value)) {
    throw codedError('ECORRUPT', 'Invalid binary receipt');
  }
  const checksum = value.manifest;
  if (checksum !== null && !isDigest(checksum)) {
    throw codedError('ECORRUPT', 'Invalid binary receipt');
  }
  if (known !== null && manifestChecksums.get(known) !== checksum) {
    throw codedError('ECORRUPT', 'Binary manifest is missing or changed');
  }
  let manifest = known;
  if (checksum !== null && (fresh || known === null)) {
    manifest = await binaryReadManifest(files, namespace, id, checksum, known);
  }
  return binaryReceipt(value, manifest, namespace, id);
};

// Every write of a draft rewrites its receipt, which so keeps the time of
// the last one at no extra cost
const binaryWriteReceipt = (files, receipt, signal) => {
  const { namespace, body, hash, size, length, chunkSize } = receipt;
  const { manifest, ranges, fragments } = receipt;
  const checksum = manifest === null ? null : manifestChecksums.get(manifest);
  if (checksum === undefined) throw new Error('Binary manifest is missing');
  const value = { version: BINARY_VERSION, hash, size, length, chunkSize };
  const time = Date.now();
  const state = { ...value, manifest: checksum, ranges, fragments, time };
  const folder = binaryFolder(namespace, 'pending');
  return writeJsonState(files, folder, `${body}.json`, state, { signal });
};

// Removing the receipt retires the draft. Collection sweeps a manifest left
// behind if the separate cleanup fails.
const binaryRemoveReceipt = async (files, namespace, body) => {
  await files.remove(binaryFolder(namespace, 'pending'), `${body}.json`);
  const folder = binaryFolder(namespace, 'manifests');
  await files.remove(folder, `${body}.json`).catch(() => {});
};

// The time of a receipt read without its lock, or null for one that is
// gone or cannot be read: collection then leaves the draft alone
const binaryDraftTime = async (files, namespace, body) => {
  const folder = binaryFolder(namespace, 'pending');
  const value = await readJsonOrNull(files, folder, `${body}.json`);
  return isPlainObject(value) ? binaryReceiptTime(value) : null;
};

const binaryHasReceipt = async (files, namespace, body) => {
  const folder = binaryFolder(namespace, 'pending');
  const text = await files.read(folder, `${body}.json`);
  return text !== undefined;
};

const binaryReclaim = (files, namespace, body) => {
  const reclaim = async () => {
    if (await binaryHasReceipt(files, namespace, body)) return false;
    await files.binary.remove(binaryFolder(namespace, 'bodies'), body);
    return true;
  };
  const free = (isFree) => isFree && files.protect(reclaim);
  return files.tryLock(binaryRetentionKey(namespace, body), free);
};

// Equal identities name equal bytes, so a digest published before keeps its
// manifest: peers can be streaming against its chunk boundaries. The
// publication is one protected boundary inside the descriptor lock. With
// `reuse` a body published before stays, held before the lock is left so
// that no removal comes between, and the caller drops the draft's bytes
const binaryPublish = (files, receipt, rechunk, signal, reuse) => {
  const { namespace, body, manifest } = receipt;
  const ref = binaryRefOf(receipt);
  const folder = binaryFolder(namespace, 'sealed');
  const publish = async () => {
    signal?.throwIfAborted();
    const current = await binaryReadDescriptor(files, ref);
    if (current && current.manifest.size !== manifest.size) {
      throw codedError(
        'ECONFLICT',
        'Sealed binary conflicts with an existing digest',
      );
    }
    let published = manifest;
    if (current !== null) {
      published = current.manifest;
      const candidate =
        published.chunkSize === manifest.chunkSize
          ? manifest
          : await rechunk(published.chunkSize);
      if (!binarySameManifest(published, candidate)) {
        throw codedError(
          'ECONFLICT',
          'Binary content does not match its published manifest',
        );
      }
      if (current.body === body) return current;
      if (reuse) {
        const retention = binaryRetentionKey(namespace, current.body);
        const release = await binaryHold(files, retention);
        return { ...current, release };
      }
    }
    const text = JSON.stringify({
      version: BINARY_VERSION,
      body,
      manifest: published,
    });
    await files.write(folder, binaryFileName(ref), text, { signal });
    return { namespace, body, manifest: published };
  };
  const key = binaryDescriptorKey(ref);
  const protect = () => files.protect(publish, { signal });
  return files.lock(key, 'exclusive', protect, { signal });
};

// A pinned body stays, so does one a draft still names
const binaryDropSealed = (files, descriptor) => {
  const { namespace, body } = descriptor;
  const ref = binaryRefOf(descriptor);
  const drop = async (isFree) => {
    if (!isFree) return 'busy';
    const current = await binaryReadDescriptor(files, ref);
    if (current === null || current.body !== body) return 'missing';
    const name = binaryFileName(ref);
    const pin = await files.read(binaryFolder(namespace, 'pins'), name);
    if (pin !== undefined) return 'pinned';
    // The held locks keep what was read
    const remove = async () => {
      if (await binaryHasReceipt(files, namespace, body)) return 'busy';
      await files.remove(binaryFolder(namespace, 'sealed'), name);
      await files.binary.remove(binaryFolder(namespace, 'bodies'), body);
      return 'removed';
    };
    return files.protect(remove);
  };
  const lockDescriptor = (isFree) => {
    if (!isFree) return 'busy';
    return files.tryLock(binaryDescriptorKey(ref), drop);
  };
  return files.tryLock(binaryRetentionKey(namespace, body), lockDescriptor);
};

class BinaryBudget {
  #maxInflight = 0;
  #inflight = 0;

  constructor(maxInflight) {
    this.#maxInflight = maxInflight;
  }

  get available() {
    return this.#maxInflight - this.#inflight;
  }

  reserve(bytes) {
    if (bytes > this.available) {
      throw new RangeError('Binary in-flight byte limit exceeded');
    }
    this.#inflight += bytes;
    return () => {
      this.#inflight -= bytes;
    };
  }
}

let binaryResourceOf = null;

// A reader serves one immutable resource of the store that issued it: a
// sealed { namespace, hash, digest, size } or a preview of a pending draft
// { namespace, id, size }
class BinaryReader {
  #owner = null;
  #resource = null;
  #source = null;
  #handles = null;
  #budget = null;
  #release = null;
  #closing = null;
  #isLocked = false;
  #reads = new Set();
  #streams = new Set();

  static {
    // A private brand: lookalike, foreign and closing readers have none
    binaryResourceOf = (owner, reader) => {
      const isReader = Object(reader) === reader && #owner in reader;
      if (!isReader || reader.#owner !== owner) return null;
      return reader.#closing === null ? reader.#resource : null;
    };
  }

  #closedError() {
    if (this.#isLocked) return binaryLocked();
    return codedError('ECLOSED', 'Binary reader is closed');
  }

  constructor(context, body, resource, release, manifest) {
    this.#owner = context.owner;
    this.#resource = Object.freeze(resource);
    this.#handles = context.handles;
    this.#budget = context.budget;
    this.#release = release;
    const bodies = binaryFolder(resource.namespace, 'bodies');
    this.#source = context.files.binary.open(bodies, body);
    Object.assign(this, resource);
    if (manifest) Object.defineProperty(this, 'manifest', { value: manifest });
    Object.freeze(this);
  }

  #check() {
    if (this.#closing !== null) throw this.#closedError();
    if (this.#reads.size + this.#streams.size >= BINARY_MAX_OPERATIONS) {
      throw codedError('ELIMIT', 'Binary reader operation limit reached');
    }
  }

  async read(offset, length) {
    this.#check();
    binaryCheckRange(offset, length, this.size);
    if (length === 0) return new Uint8Array(0);
    const release = this.#budget.reserve(length);
    let read;
    try {
      read = this.#source.read(offset, length);
      this.#reads.add(read);
      return binaryComplete(await read, length);
    } finally {
      this.#reads.delete(read);
      release();
    }
  }

  // The reader protects a lazy OPFS blob until it closes.
  async blob(options = {}) {
    this.#check();
    const { type = '' } = options;
    if (typeof type !== 'string') throw new TypeError('Invalid blob type');
    const making = this.#source.blob
      ? this.#source.blob(this.size, type)
      : new Response(this.stream()).blob();
    this.#reads.add(making);
    try {
      const blob = await making;
      return blob.type === type ? blob : new Blob([blob], { type });
    } finally {
      this.#reads.delete(making);
    }
  }

  stream(offset = 0, length = undefined, options = {}) {
    this.#check();
    const blockSize = binaryBlockOf(options);
    const count = length ?? this.size - offset;
    binaryCheckRange(offset, count, this.size, this.size);
    const { read } = this.#source;
    const open = () => ({ read, position: offset, end: offset + count });
    const { signal } = options;
    const budget = this.#budget;
    const streams = this.#streams;
    return binaryStream(open, { blockSize, signal, budget, streams });
  }

  close() {
    this.#closing ??= this.#close();
    return this.#closing;
  }

  // A handle the lock closes fails its later calls as locked, not closed
  [BINARY_LOCK]() {
    this.#isLocked ||= this.#closing === null;
    return this.close();
  }

  async #close() {
    const reason = this.#closedError();
    const stopping = Array.from(this.#streams, (stop) => stop(reason));
    await Promise.allSettled([...stopping, ...this.#reads]);
    this.#handles.delete(this);
    try {
      await this.#source.close?.();
    } finally {
      await this.#release();
    }
  }
}

// The whole manifest chunks among `bytes` at `start`, verified in memory
const binaryVerifyWhole = async (manifest, bytes, start) => {
  const { chunkSize, size, chunks } = manifest;
  const end = binaryCheckLength(start + bytes.byteLength, size);
  const from = Math.ceil(start / chunkSize) * chunkSize;
  const to = end === size ? end : end - (end % chunkSize);
  if (from >= to) return null;
  const whole = bytes.subarray(from - start, to - start);
  const digests = await binaryChunkDigests(whole, manifest);
  const first = from / chunkSize;
  for (let i = 0; i < digests.length; i++) {
    if (digests[i] !== chunks[first + i]) {
      throw codedError('EINVALID', 'Binary chunk hash mismatch');
    }
  }
  return [from, to];
};

class BinaryDraft {
  #context = null;
  #files = null;
  #budget = null;
  #release = null;
  #reader = null;
  #pending = new Set();
  #streams = new Set();
  #writers = new Set();
  #sealing = null;
  #closing = null;
  #isLocked = false;
  #bodies = '';
  #key = '';
  #chunkSize = 0;

  constructor(context, draft) {
    this.#context = context;
    this.#files = context.files;
    this.#budget = context.budget;
    this.#release = draft.release;
    this.namespace = draft.namespace;
    this.id = draft.id;
    this.manifest = draft.manifest;
    this.recovery = draft.recovery;
    this.#bodies = binaryFolder(draft.namespace, 'bodies');
    this.#key = binaryMutationKey(draft.namespace, draft.id);
    this.#chunkSize = draft.chunkSize;
    Object.freeze(this);
  }

  #closedError() {
    if (this.#isLocked) return binaryLocked();
    return codedError('ECLOSED', 'Binary draft is closed');
  }

  #check() {
    if (this.#closing !== null) throw this.#closedError();
    const count = this.#pending.size + this.#streams.size + this.#writers.size;
    if (count >= BINARY_MAX_OPERATIONS) {
      throw codedError('ELIMIT', 'Binary draft operation limit reached');
    }
  }

  async #track(promise) {
    this.#pending.add(promise);
    try {
      return await promise;
    } finally {
      this.#pending.delete(promise);
    }
  }

  #mutate(fn, signal) {
    return this.#files.lock(this.#key, 'exclusive', fn, { signal });
  }

  // A body write or truncate and its receipt form one protected boundary
  #change(fn, signal) {
    const files = this.#files;
    return this.#mutate(() => files.protect(fn, { signal }), signal);
  }

  #inspect(fn) {
    return this.#files.lock(this.#key, 'shared', fn);
  }

  async #load(fresh = false) {
    const { namespace, id, manifest } = this;
    const files = this.#files;
    const receipt = await binaryReadReceipt(
      files,
      namespace,
      id,
      manifest,
      fresh,
    );
    if (receipt !== null) return receipt;
    if (this.#reader !== null) {
      throw codedError('EIMMUTABLE', 'Sealed binary is immutable');
    }
    throw binaryMissing();
  }

  #save(receipt, signal) {
    return binaryWriteReceipt(this.#files, receipt, signal);
  }

  #writeBody(start, bytes, signal) {
    const { binary } = this.#files;
    return binary.write(this.#bodies, this.id, start, bytes, { signal });
  }

  async write(bytes, offset, options = {}) {
    this.#check();
    if (!(bytes instanceof Uint8Array)) {
      throw new TypeError('Binary write expects Uint8Array');
    }
    if (offset !== undefined) binaryCheckLength(offset, Infinity);
    binaryCheckLength(bytes.byteLength, BINARY_MAX_WRITE);
    const release = this.#budget.reserve(bytes.byteLength);
    try {
      const owned = new Uint8Array(bytes);
      const writing = this.#track(this.#write(owned, offset, options));
      return writing.finally(release);
    } catch (error) {
      release();
      throw error;
    }
  }

  // The bytes are owned here, so the verified bytes are the written ones.
  // Whole manifest chunks need only the manifest, so a positioned write
  // checks them before the lock and concurrent receivers hash in parallel
  async #write(bytes, offset, options) {
    const { overwrite = false, signal } = options;
    signal?.throwIfAborted();
    if (this.#reader !== null) {
      throw codedError('EIMMUTABLE', 'Sealed binary is immutable');
    }
    const { manifest } = this;
    const isEarly = manifest !== null && offset !== undefined && !overwrite;
    const early = isEarly
      ? await binaryVerifyWhole(manifest, bytes, offset)
      : null;
    const write = async () => {
      const receipt = await this.#load();
      const start = offset ?? receipt.length;
      const end = start + bytes.byteLength;
      const limit = receipt.size ?? receipt.chunkSize * BINARY_MAX_CHUNKS;
      binaryCheckLength(end, limit);
      if (start === end) return binaryProgress(receipt);
      signal?.throwIfAborted();
      if (receipt.manifest === null) {
        return this.#writePlain(receipt, bytes, start, overwrite, signal);
      }
      if (overwrite) {
        throw new TypeError('Manifest-bound binary cannot be overwritten');
      }
      const whole = isEarly
        ? early
        : await binaryVerifyWhole(receipt.manifest, bytes, start);
      try {
        return await this.#writeBound(receipt, bytes, start, whole, signal);
      } catch (error) {
        this.#context.hashed.delete(this.#key);
        throw error;
      }
    };
    return this.#change(write, signal);
  }

  // Overwrite order: withdraw confirmation, write bytes, confirm again.
  // Whole chunks written at the end of the hashed prefix extend it
  async #writePlain(receipt, bytes, start, isOverwrite, signal) {
    const end = start + bytes.byteLength;
    const isOverlap = binaryOverlaps(receipt.ranges, start, end);
    if (isOverlap && !isOverwrite) {
      throw codedError('ECONFLICT', 'Binary write overlaps confirmed bytes');
    }
    const { hashed } = this.#context;
    binaryRewind(hashed, this.#key, receipt, start);
    const isPrefix = start === (hashed.get(this.#key)?.length ?? 0);
    const count = isPrefix
      ? end - start - ((end - start) % receipt.chunkSize)
      : 0;
    const chunks = bytes.subarray(0, count);
    const ranges = binaryAddRange(receipt.ranges, start, end);
    const hashing = count > 0 ? binaryChunkDigests(chunks, receipt) : null;
    hashing?.catch(() => {});
    try {
      if (isOverlap) {
        const withdrawn = binaryCutRange(receipt.ranges, start, end);
        await this.#save({ ...receipt, ranges: withdrawn }, signal);
      }
      signal?.throwIfAborted();
      await this.#writeBody(start, bytes, signal);
      const length = Math.max(receipt.length, end);
      const next = { ...receipt, length, ranges };
      await this.#save(next, signal);
      if (hashing) {
        binaryHashed(hashed, this.#key, receipt, start, chunks, await hashing);
      }
      return binaryProgress(next);
    } finally {
      await binarySettle(hashing);
    }
  }

  // Whole chunks come verified. A piece of a chunk stays an unverified
  // fragment until fragments cover the chunk, which is then read back and
  // verified; a confirmed chunk ignores further pieces
  async #writeBound(receipt, bytes, start, whole, signal) {
    const { manifest } = receipt;
    const { chunkSize, size } = manifest;
    const end = start + bytes.byteLength;
    let { length, ranges, fragments } = receipt;
    const { hashed } = this.#context;
    const write = async (from, to) => {
      const piece = bytes.subarray(from - start, to - start);
      await this.#writeBody(from, piece, signal);
      length = Math.max(length, to);
      return piece;
    };
    if (whole !== null && !binaryContains(ranges, whole[0], whole[1])) {
      const piece = await write(...whole);
      ranges = binaryAddRange(ranges, ...whole);
      fragments = binaryCutRange(fragments, ...whole);
      binaryHashed(hashed, this.#key, receipt, whole[0], piece);
    }
    const boundary = Math.ceil(start / chunkSize) * chunkSize;
    const tail = Math.max(whole?.[1] ?? boundary, start);
    const pieces = [
      [start, Math.min(boundary, end)],
      [tail, end],
    ];
    for (const [from, to] of pieces) {
      const first = from - (from % chunkSize);
      const limit = Math.min(first + chunkSize, size);
      if (from >= to || binaryContains(ranges, first, limit)) continue;
      await write(from, to);
      fragments = binaryAddRange(fragments, from, to);
      if (!binaryContains(fragments, first, limit)) continue;
      fragments = binaryCutRange(fragments, first, limit);
      const release = this.#budget.reserve(limit - first);
      try {
        const chunk = await this.#readBody(first, limit - first);
        await binaryVerifyWhole(manifest, chunk, first);
        binaryHashed(hashed, this.#key, receipt, first, chunk);
      } catch (error) {
        await this.#save({ ...receipt, length, ranges, fragments }, signal);
        throw error;
      } finally {
        release();
      }
      ranges = binaryAddRange(ranges, first, limit);
    }
    const isSame = fragments === receipt.fragments && ranges === receipt.ranges;
    if (isSame && length === receipt.length) return binaryProgress(receipt);
    const next = { ...receipt, length, ranges, fragments };
    await this.#save(next, signal);
    return binaryProgress(next);
  }

  // Groups sequential bytes into blocks of whole chunks, one write and
  // receipt per block; close() acknowledges the tail
  writer(options = {}) {
    this.#check();
    const { offset, signal } = options;
    const group = binaryBlockSize(this.#chunkSize);
    let buffer = null;
    let start = 0;
    let used = 0;
    let limit = 0;
    let release = null;
    let controller;
    let flushing = null;
    let cancel = null;
    let onAbort = null;
    const stop = () => {
      if (release === null) return;
      const releaseBuffer = release;
      release = null;
      if (flushing === null) releaseBuffer();
      else flushing.then(releaseBuffer, releaseBuffer);
      buffer = null;
      signal?.removeEventListener('abort', onAbort);
      this.#writers.delete(cancel);
    };
    cancel = (reason) => {
      controller.error(reason);
      stop();
    };
    onAbort = () => cancel(signal.reason);
    const flush = async () => {
      if (used === 0) return;
      const bytes = buffer.subarray(0, used);
      flushing = this.#track(this.#write(bytes, start, { signal }));
      try {
        await flushing;
      } finally {
        flushing = null;
      }
      if (buffer === null) return;
      start += used;
      used = 0;
      limit = group - (start % group);
    };
    const sink = {
      start: async (value) => {
        controller = value;
        signal?.throwIfAborted();
        release = this.#budget.reserve(group);
        this.#writers.add(cancel);
        signal?.addEventListener('abort', onAbort, { once: true });
        try {
          start = offset ?? (await this.progress()).length;
          binaryCheckLength(start, Infinity);
          if (buffer === null && release !== null) {
            buffer = new Uint8Array(group);
          }
          limit = group - (start % group);
        } catch (error) {
          stop();
          throw error;
        }
      },
      write: async (chunk) => {
        try {
          let position = 0;
          while (position < chunk.length) {
            if (buffer === null) return;
            const count = Math.min(limit - used, chunk.length - position);
            buffer.set(chunk.subarray(position, position + count), used);
            used += count;
            position += count;
            if (used === limit) await flush();
          }
        } catch (error) {
          stop();
          throw error;
        }
      },
      close: async () => {
        try {
          await flush();
        } finally {
          stop();
        }
      },
      abort: stop,
    };
    // Backpressure bounds the queue; the chunks stay their producer's
    const size = (chunk) => {
      try {
        if (!(chunk instanceof Uint8Array)) {
          throw new TypeError('Binary writer expects Uint8Array');
        }
        binaryCheckLength(chunk.byteLength, BINARY_MAX_WRITE);
        if (release === null) {
          throw codedError('ECLOSED', 'Binary writer is closed');
        }
        return Math.max(1, chunk.byteLength);
      } catch (error) {
        stop();
        throw error;
      }
    };
    return new WritableStream(sink, { highWaterMark: group, size });
  }

  async truncate(size) {
    this.#check();
    binaryCheckLength(size, Infinity);
    return this.#track(this.#change(() => this.#truncate(size)));
  }

  async #truncate(size) {
    const receipt = await this.#load();
    if (receipt.manifest !== null) {
      throw codedError(
        'EIMMUTABLE',
        'Sealed or manifest-bound binary cannot be truncated',
      );
    }
    binaryCheckLength(size, receipt.chunkSize * BINARY_MAX_CHUNKS);
    binaryRewind(this.#context.hashed, this.#key, receipt, size);
    const ranges = binaryCutRange(receipt.ranges, size, Infinity);
    const declared = receipt.size === null ? null : size;
    const next = { ...receipt, size: declared, length: size, ranges };
    if (size < receipt.length) await this.#save(next);
    await this.#files.binary.truncate(this.#bodies, this.id, size);
    if (size >= receipt.length) await this.#save(next);
    return binaryProgress(next);
  }

  async read(offset, length) {
    this.#check();
    binaryCheckRange(offset, length, Infinity);
    if (this.#reader !== null) return this.#reader.read(offset, length);
    const release = this.#budget.reserve(length);
    try {
      return await this.#track(this.#inspect(() => this.#read(offset, length)));
    } finally {
      release();
    }
  }

  async #read(offset, length) {
    if (this.#reader !== null) return this.#reader.read(offset, length);
    const receipt = await this.#load();
    if (!binaryContains(receipt.ranges, offset, offset + length)) {
      throw new RangeError('Binary range is not confirmed');
    }
    if (length === 0) return new Uint8Array(0);
    return this.#readBody(offset, length);
  }

  async #readBody(offset, length) {
    const { binary } = this.#files;
    const bytes = await binary.read(this.#bodies, this.id, offset, length);
    return binaryComplete(bytes, length);
  }

  stream(offset = 0, length = undefined, options = {}) {
    this.#check();
    if (this.#reader !== null) {
      return this.#reader.stream(offset, length, options);
    }
    const blockSize = binaryBlockOf(options);
    binaryCheckLength(offset, Infinity);
    if (length !== undefined) {
      binaryCheckLength(offset + binaryCheckLength(length, Infinity), Infinity);
    }
    let release = null;
    let source = null;
    const open = async () => {
      release = await binaryHold(this.#files, this.#key);
      if (this.#reader !== null) {
        const end = offset + (length ?? this.#reader.size - offset);
        const read = (at, count) => this.#reader.read(at, count);
        // The reader reserves its reads itself
        return { read, position: offset, end, isReserved: true };
      }
      const receipt = await this.#load();
      const count = binaryCheckLength(
        length ?? receipt.length - offset,
        Infinity,
      );
      if (!binaryContains(receipt.ranges, offset, offset + count)) {
        throw new RangeError('Binary range is not confirmed');
      }
      source = this.#files.binary.open(this.#bodies, this.id);
      return { read: source.read, position: offset, end: offset + count };
    };
    const close = async () => {
      try {
        await source?.close?.();
      } finally {
        await release?.();
      }
    };
    const { signal } = options;
    const budget = this.#budget;
    const streams = this.#streams;
    return binaryStream(open, { blockSize, signal, budget, streams, close });
  }

  #sealedProgress() {
    const { size } = this.#reader;
    const ranges = size > 0 ? [[0, size]] : [];
    return { size, length: size, confirmed: size, ranges };
  }

  async progress() {
    this.#check();
    if (this.#reader !== null) return this.#sealedProgress();
    const inspect = async () => {
      if (this.#reader !== null) return this.#sealedProgress();
      return binaryProgress(await this.#load());
    };
    return this.#track(this.#inspect(inspect));
  }

  async seal(options = {}) {
    this.#check();
    if (
      options.authorize !== undefined &&
      typeof options.authorize !== 'function'
    ) {
      throw new TypeError(
        'Binary publication requires an authorization callback',
      );
    }
    if (options.reuse !== undefined && typeof options.reuse !== 'boolean') {
      throw new TypeError('Invalid binary reuse option');
    }
    if (this.#sealing) throw binaryBusy();
    this.#sealing = this.#seal(options).finally(() => {
      this.#sealing = null;
    });
    return this.#track(this.#sealing);
  }

  // Under the exclusive mutation lock the draft is frozen, its descriptor
  // is published and then its receipt is retired: three protected
  // boundaries, with authorize and published called between them. With
  // `reuse` a body already published under the identity is kept, and the
  // draft goes with its bytes after `published`
  async #seal({ signal, authorize, published, reuse = false }) {
    const seal = async () => {
      signal?.throwIfAborted();
      if (this.#reader !== null) {
        const { namespace, hash, digest, size } = this.#reader;
        const ref = { namespace, hash, digest, size };
        const read = (offset, length) => this.#reader.read(offset, length);
        await binaryAuthorize(authorize, ref, read);
        await published?.(ref);
        return;
      }
      const files = this.#files;
      const freeze = async () => this.#freeze(await this.#load(true), signal);
      const receipt = await files.protect(freeze, { signal });
      const read = async (offset, length) => {
        binaryCheckRange(offset, length, receipt.size);
        const release = this.#budget.reserve(length);
        try {
          return await this.#readBody(offset, length);
        } finally {
          release();
        }
      };
      await binaryAuthorize(authorize, binaryRefOf(receipt), read);
      const rechunk = (chunkSize) =>
        this.#scan({ ...receipt, chunkSize, manifest: null }, null, signal);
      const descriptor = await binaryPublish(
        files,
        receipt,
        rechunk,
        signal,
        reuse,
      );
      const reused = descriptor.release ?? null;
      // Collection reclaims bytes that no receipt or descriptor names, if
      // their removal fails here
      const retire = async () => {
        await binaryRemoveReceipt(files, this.namespace, this.id);
        this.#context.recovered.delete(this.#key);
        if (reused === null) return;
        await files.binary.remove(this.#bodies, this.id).catch(() => {});
      };
      try {
        signal?.throwIfAborted();
        await published?.(binaryRefOf(receipt));
        await files.protect(retire);
      } catch (error) {
        await reused?.();
        throw error;
      }
      if (reused !== null) await this.#release();
      const { body, manifest } = descriptor;
      this.#reader = new BinaryReader(
        this.#context,
        body,
        binaryRefOf(descriptor),
        reused ?? this.#release,
        manifest,
      );
      this.#release = null;
    };
    await this.#mutate(seal, signal);
    const { namespace, hash, digest, size } = this.#reader;
    return { namespace, hash, digest, size };
  }

  // A plain draft records its manifest before publication, so a crash
  // between publishing and retiring the receipt cannot let discard remove a
  // published body; a manifest-bound draft already has it
  async #freeze(receipt, signal) {
    const size = receipt.size ?? receipt.length;
    if (!binaryContains(receipt.ranges, 0, size)) {
      throw codedError('ECONFLICT', 'Binary has unconfirmed ranges');
    }
    const files = this.#files.binary;
    const physical = await files.size(this.#bodies, this.id);
    const isCreated = physical >= 0 || size > 0;
    if (physical < size && isCreated) {
      throw codedError('ECORRUPT', 'Confirmed binary bytes are missing');
    }
    if (physical !== size) {
      await files.truncate(this.#bodies, this.id, size);
    }
    const { hashed } = this.#context;
    const record = hashed.get(this.#key);
    hashed.delete(this.#key);
    const checksum = manifestChecksums.get(receipt.manifest);
    const isKnown = record?.checksum === checksum;
    const scanned = { ...receipt, size };
    const manifest = await this.#scan(scanned, isKnown ? record : null, signal);
    if (receipt.manifest !== null) return receipt;
    const ranges = size > 0 ? [[0, size]] : [];
    const frozen = { ...scanned, length: size, manifest, ranges };
    const { namespace, id } = this;
    await binaryWriteManifest(this.#files, namespace, id, manifest, signal);
    await this.#save(frozen, signal);
    return frozen;
  }

  async #scan(receipt, record, signal) {
    const source = this.#files.binary.open(this.#bodies, this.id);
    const read = ({ start, end }) => source.read(start, end - start);
    try {
      const manifest = await binaryScan(
        read,
        receipt,
        record,
        this.#budget,
        signal,
      );
      signal?.throwIfAborted();
      return manifest;
    } finally {
      await source.close?.();
    }
  }

  close() {
    this.#closing ??= this.#close();
    return this.#closing;
  }

  // A handle the lock closes fails its later calls as locked, not closed
  [BINARY_LOCK]() {
    this.#isLocked ||= this.#closing === null;
    return this.close();
  }

  async #close() {
    const reason = this.#closedError();
    for (const stop of this.#writers) stop(reason);
    const stopping = Array.from(this.#streams, (stop) => stop(reason));
    await Promise.allSettled(stopping);
    await Promise.allSettled(this.#pending);
    this.#context.handles.delete(this);
    this.#context.hashed.delete(this.#key);
    if (this.#reader !== null) await this.#reader.close();
    else await this.#release();
  }
}

class BinaryStore {
  #files = null;
  #budget = null;
  #handles = new Set();
  #opening = new Set();
  #chunkSize = BINARY_CHUNK;
  #closing = null;
  #closed = new AbortController();
  #context = null;
  #keys = null;
  #owner = null;
  #unwatch = null;
  #lockClosing = [];
  #plainHandles = new WeakSet();
  #lockedNamespaces = new Set();
  #invalidated = new Set();

  constructor(files, options = {}) {
    const { chunkSize = BINARY_CHUNK } = options;
    const { maxInflightBytes = BINARY_MAX_INFLIGHT } = options;
    if (!binaryIsChunkSize(chunkSize)) {
      throw new RangeError('Invalid binary chunk size');
    }
    const isInflight = Number.isSafeInteger(maxInflightBytes);
    if (!isInflight || maxInflightBytes < 1) {
      throw new RangeError('Invalid binary limits');
    }
    this.#files = binaryCipherFiles(files, options);
    this.#chunkSize = chunkSize;
    this.#budget = new BinaryBudget(maxInflightBytes);
    const budget = this.#budget;
    const handles = this.#handles;
    if (!binaryHashedFiles.has(files)) binaryHashedFiles.set(files, new Map());
    const hashed = binaryHashedFiles.get(files);
    if (!binaryRecoveredFiles.has(files)) {
      binaryRecoveredFiles.set(files, new Map());
    }
    const recovered = binaryRecoveredFiles.get(files);
    const context = { files: this.#files, budget, handles, hashed, recovered };
    this.#context = { ...context, owner: this };
    const access = keyAccess(options.keys);
    this.#keys = access === null ? null : options.keys;
    this.#owner = files.owner ?? null;
    this.#unwatch = access?.watch({
      lock: () => this.#onLock(),
      wipe: () => this.#files.cipher.wipe(),
      drain: () => this.#onDrain(),
      resume: () => this.#onResume(),
    });
  }

  // At lock, handles of encrypted namespaces start closing at once, so none
  // outlives its session whatever the drain waits for; the namespaces in use
  // are noted before their metadata and policies are dropped. The app's
  // policy is not asked here: only handles known plain at open stay open
  #onLock() {
    const { cipher } = this.#files;
    for (const namespace of cipher.namespaces()) {
      this.#lockedNamespaces.add(namespace);
    }
    for (const handle of this.#handles) {
      if (this.#plainHandles.has(handle)) continue;
      this.#lockClosing.push(handle[BINARY_LOCK]());
      this.#lockedNamespaces.add(handle.namespace);
    }
  }

  // Handles close first, so no writer is left when delegated I/O of their
  // namespaces is invalidated; pending bytes stay on disk
  async #onDrain() {
    const closing = this.#lockClosing;
    this.#lockClosing = [];
    await Promise.allSettled(closing);
    const namespaces = Array.from(this.#lockedNamespaces);
    this.#lockedNamespaces.clear();
    const owner = this.#owner;
    if (owner === null) return;
    for (let i = 0; i < namespaces.length; i++) {
      const namespace = namespaces[i];
      try {
        await owner.invalidate(binaryRoot(namespace));
        this.#invalidated.add(namespace);
      } catch {
        // A closed or replaced owner has no delegated I/O left to drain
      }
    }
  }

  #onResume() {
    const owner = this.#owner;
    for (const namespace of this.#invalidated) {
      try {
        owner.restore(binaryRoot(namespace));
      } catch {
        // A closed or replaced owner restores nothing
      }
    }
    this.#invalidated.clear();
  }

  // Whether the namespace's handles live in a key session: storage keys
  // transfers by the same decision
  [BINARY_PROTECTED](namespace) {
    return this.#keys !== null && this.#files.cipher.isEncrypted(namespace);
  }

  // An operation on an encrypted namespace starts when keys are unlocked,
  // and starts again if a lock ends its session. It waits holding nothing,
  // no handle slot either, cancelled by its signal or by store close; with
  // `wait: false` it fails at once with ELOCKED instead
  async #entered(namespace, options, task, isHandle) {
    this.#check();
    binaryRoot(namespace);
    const keys = this.#keys;
    const isProtected = this[BINARY_PROTECTED](namespace);
    if (!isProtected) {
      const value = await task();
      if (isHandle) this.#plainHandles.add(value);
      return value;
    }
    const isWaiting = options.wait !== false;
    const wait = combinedSignal(options.signal, this.#closed.signal);
    for (;;) {
      const session = await this.#unlocked(wait, isWaiting);
      const isCurrent = () =>
        keys.session === session && !session.signal.aborted;
      let isDone = false;
      let result = null;
      try {
        await this.#files.cipher.prepare(namespace);
        result = { value: await task() };
        isDone = isCurrent();
      } catch (error) {
        if (error?.code !== 'ELOCKED' || isCurrent()) throw error;
      }
      if (isDone) return result.value;
      if (result !== null && isHandle) await result.value.close();
      if (!isWaiting) throw binaryLocked();
    }
  }

  async #unlocked(signal, isWaiting) {
    const keys = this.#keys;
    if (isWaiting) {
      await keys.ready({ signal });
      return keys.session;
    }
    signal.throwIfAborted();
    await keyAccess(keys).confirm();
    signal.throwIfAborted();
    return keys.session;
  }

  #check() {
    if (this.#closing) throw codedError('ECLOSED', 'Binary store is closed');
  }

  async estimate() {
    this.#check();
    return this.#files.estimate();
  }

  async validateManifest(value, input) {
    this.#check();
    const ref = binaryReference(value);
    const manifest = binaryManifest(input);
    const isIdentity = binaryIdentity(ref) === binaryIdentity(manifest);
    const isSize = ref.size === undefined || ref.size === manifest.size;
    if (!isIdentity || !isSize) {
      throw codedError('EPROTOCOL', 'Manifest does not match reference');
    }
    return binaryCheckManifest(manifest);
  }

  #openHandle(open) {
    this.#check();
    if (this.#handles.size + this.#opening.size >= BINARY_MAX_HANDLES) {
      throw codedError('ELIMIT', 'Binary handle limit reached');
    }
    const opening = open().then(async (handle) => {
      if (!this.#closing) return handle;
      await handle.close();
      throw codedError('ECLOSED', 'Binary store is closed');
    });
    this.#opening.add(opening);
    return opening.finally(() => this.#opening.delete(opening));
  }

  async open(options = {}) {
    // A repeated attempt reopens the draft the first one may have created
    const request = { ...options, id: options.id ?? createUuid() };
    const open = () => this.#openHandle(() => this.#openDraft(request));
    return this.#entered(request.namespace, request, open, true);
  }

  async #openDraft(options) {
    const { namespace, id = createUuid(), size, signal, existing } = options;
    binaryFolder(namespace, 'pending');
    if (!isUuid(id)) throw new TypeError('Invalid binary id');
    const hasManifest = options.manifest !== undefined;
    const manifest = hasManifest
      ? await binaryCheckManifest(binaryManifest(options.manifest))
      : null;
    const { hash } = options;
    if (hash !== undefined && !BINARY_HASH_KINDS.includes(hash)) {
      throw new TypeError('Invalid binary hash');
    }
    if (manifest !== null && hash !== undefined && hash !== manifest.hash) {
      throw codedError('ECONFLICT', 'Binary hash conflicts with its manifest');
    }
    const maxSize =
      (manifest?.chunkSize ?? this.#chunkSize) * BINARY_MAX_CHUNKS;
    if (size !== undefined) binaryCheckLength(size, maxSize);
    if (manifest !== null && size !== undefined && manifest.size !== size) {
      throw codedError('ECONFLICT', 'Binary size conflicts with its manifest');
    }
    const declared = manifest?.size ?? size ?? null;
    signal?.throwIfAborted();
    const retention = binaryRetentionKey(namespace, id);
    const release = await binaryHold(this.#files, retention, signal);
    try {
      const key = binaryMutationKey(namespace, id);
      const prepare = () =>
        this.#prepare({
          namespace,
          id,
          size: declared,
          manifest,
          hash,
          existing,
          signal,
          recover: options.recover !== false,
        });
      const create = () => this.#files.protect(prepare, { signal });
      const prepared = await this.#files.lock(key, 'exclusive', create, {
        signal,
      });
      signal?.throwIfAborted();
      const draft = { namespace, id, release, ...prepared };
      const handle = new BinaryDraft(this.#context, draft);
      this.#handles.add(handle);
      return handle;
    } catch (error) {
      await release();
      throw error;
    }
  }

  async #prepare(request) {
    const { namespace, id, size, manifest, hash, existing } = request;
    const { signal, recover } = request;
    signal?.throwIfAborted();
    const { recovered } = this.#context;
    const key = binaryMutationKey(namespace, id);
    const receipt = await binaryReadReceipt(this.#files, namespace, id);
    const recovery = { checked: 0, confirmed: 0, bytes: 0 };
    if (receipt === null) {
      if (existing) throw binaryMissing();
      const bodies = binaryFolder(namespace, 'bodies');
      const physical = await this.#files.binary.size(bodies, id);
      if (physical >= 0) {
        throw codedError('ECONFLICT', 'Binary body already exists');
      }
      const chunkSize = manifest?.chunkSize ?? this.#chunkSize;
      const kind = manifest?.hash ?? hash ?? 'sha256';
      if (!binaryCheckHash(kind, chunkSize)) {
        throw new RangeError('Tree hash needs a power-of-two chunk size');
      }
      const created = {
        namespace,
        body: id,
        hash: kind,
        size,
        length: 0,
        chunkSize,
        manifest,
        ranges: [],
        fragments: [],
      };
      if (manifest !== null) {
        await binaryWriteManifest(this.#files, namespace, id, manifest, signal);
      }
      await binaryWriteReceipt(this.#files, created, signal);
      recovered.set(key, Infinity);
      return { manifest, recovery, chunkSize };
    }
    const expected = receipt.manifest;
    const isSizeConflict = size !== null && receipt.size !== size;
    const isSameManifest =
      expected !== null && binarySameManifest(expected, manifest ?? expected);
    const isHashConflict = hash !== undefined && hash !== receipt.hash;
    const isManifestConflict = manifest !== null && !isSameManifest;
    if (isSizeConflict || isHashConflict || isManifestConflict) {
      throw codedError('ECONFLICT', 'Binary draft options conflict');
    }
    const { chunkSize } = receipt;
    const from = recovered.get(key) ?? 0;
    const isDue = recover && expected !== null && from < Infinity;
    if (!isDue) return { manifest: expected, recovery, chunkSize };
    const restored = await this.#recover(receipt, from, signal);
    recovered.set(key, restored.next);
    return { manifest: expected, recovery: restored.recovery, chunkSize };
  }

  // Bytes present after a crash but absent from the receipt are suspect: only
  // a matching manifest chunk hash may confirm them. A sparse body reads as
  // zeros, which confirm nothing. One call reads BINARY_RECOVER_BYTES at
  // most from chunk `from` and gives the chunk the next one goes on from
  async #recover(receipt, from, signal) {
    const { namespace, body, manifest } = receipt;
    const { chunkSize, chunks } = manifest;
    const files = this.#files;
    const bodies = binaryFolder(namespace, 'bodies');
    const physical = await files.binary.size(bodies, body);
    let ranges = receipt.ranges;
    let fragments = receipt.fragments;
    let length = receipt.length;
    let checked = 0;
    let confirmed = 0;
    let bytes = 0;
    let next = Infinity;
    const chunkHash = binaryChunkHash(manifest);
    for (let index = from; index < chunks.length; index++) {
      signal?.throwIfAborted();
      const start = index * chunkSize;
      const end = Math.min(start + chunkSize, manifest.size);
      if (end > physical) break;
      if (binaryContains(ranges, start, end)) continue;
      if (bytes >= BINARY_RECOVER_BYTES) {
        next = index;
        break;
      }
      const count = end - start;
      checked++;
      bytes += count;
      const release = this.#budget.reserve(count);
      try {
        const chunk = await binaryTryRead(files, bodies, body, start, count);
        const hash = chunk === null ? null : await chunkHash(chunk);
        if (hash !== chunks[index]) continue;
      } finally {
        release();
      }
      ranges = binaryAddRange(ranges, start, end);
      if (fragments.length > 0) {
        fragments = binaryCutRange(fragments, start, end);
      }
      length = Math.max(length, end);
      confirmed++;
    }
    const recovery = { checked, confirmed, bytes };
    if (confirmed === 0) return { recovery, next };
    const restored = { ...receipt, length, ranges, fragments };
    await binaryWriteReceipt(files, restored, signal);
    return { recovery, next };
  }

  async #find(ref) {
    const found = await binaryReadDescriptor(this.#files, ref);
    if (found === null) return null;
    const isSize = ref.size === undefined || found.manifest.size === ref.size;
    return isSize ? found : null;
  }

  async openPreview(reference, options = {}) {
    const { namespace } = binaryPreviewReference(reference);
    const open = () => this.#openHandle(() => this.#openPreview(reference));
    return this.#entered(namespace, options, open, true);
  }

  async #openPreview(reference) {
    const resource = binaryPreviewReference(reference);
    const { namespace, id, size } = resource;
    const retain = await binaryHold(
      this.#files,
      binaryRetentionKey(namespace, id),
    );
    let unlock;
    const release = async () => {
      if (unlock) await unlock();
      await retain();
    };
    try {
      unlock = await binaryHold(this.#files, binaryMutationKey(namespace, id));
      const receipt = await binaryReadReceipt(this.#files, namespace, id);
      if (
        !receipt ||
        receipt.length !== size ||
        !binaryContains(receipt.ranges, 0, size)
      ) {
        throw binaryMissing();
      }
      const reader = new BinaryReader(this.#context, id, resource, release);
      this.#handles.add(reader);
      return reader;
    } catch (error) {
      await release();
      throw error;
    }
  }

  async openSealed(ref, options = {}) {
    const { namespace } = binaryReference(ref);
    const open = () => this.#openHandle(() => this.#openReader(ref));
    return this.#entered(namespace, options, open, true);
  }

  #openReader(value) {
    const ref = binaryReference(value);
    const files = this.#files;
    const open = async () => {
      const found = await this.#find(ref);
      if (found === null) throw binaryMissing();
      const { namespace, body, manifest } = found;
      const release = await binaryHold(
        files,
        binaryRetentionKey(namespace, body),
      );
      try {
        const resource = binaryRefOf(found);
        const reader = new BinaryReader(
          this.#context,
          body,
          resource,
          release,
          manifest,
        );
        this.#handles.add(reader);
        return reader;
      } catch (error) {
        await release();
        throw error;
      }
    };
    // The descriptor cannot change before retention is held. Removal tries
    // the descriptor lock without waiting when it already holds retention.
    return files.lock(binaryDescriptorKey(ref), 'shared', open);
  }

  async manifest(ref) {
    this.#check();
    const found = await this.#find(binaryReference(ref));
    if (found === null) throw binaryMissing();
    return found.manifest;
  }

  async has(value, options = {}) {
    this.#check();
    const ref = binaryReference(value);
    const check = () => this.#has(ref);
    return this.#entered(ref.namespace, options, check, false);
  }

  async #has(ref) {
    const found = await this.#find(ref);
    if (found === null) return false;
    const bodies = binaryFolder(found.namespace, 'bodies');
    const physical = await this.#files.binary.size(bodies, found.body);
    return physical === found.manifest.size;
  }

  async pin(value, isPinned = true) {
    this.#check();
    const ref = binaryReference(value);
    const { namespace, hash, digest, size } = ref;
    if (typeof isPinned !== 'boolean') throw new TypeError('Invalid pin flag');
    const folder = binaryFolder(namespace, 'pins');
    const name = binaryFileName(ref);
    const update = async () => {
      const found = await binaryReadDescriptor(this.#files, ref);
      const length = found?.manifest.size ?? size;
      if (found !== null && size !== undefined && length !== size) {
        throw binaryMissing();
      }
      if (isPinned) {
        const pin = { namespace, hash, digest, size: length };
        await writeJsonState(this.#files, folder, name, pin);
      } else {
        await this.#files.remove(folder, name);
      }
      return isPinned;
    };
    const key = binaryDescriptorKey(ref);
    const protect = () => this.#files.protect(update);
    return this.#files.lock(key, 'exclusive', protect);
  }

  async pins(namespace) {
    this.#check();
    const folder = binaryFolder(namespace, 'pins');
    const names = await this.#files.list(folder);
    const result = [];
    for (let i = 0; i < names.length; i++) {
      const name = names[i];
      const key = jsonStem(name);
      if (binaryParseIdentity(key) === null) continue;
      const pin = await readJsonState(this.#files, folder, name);
      if (pin === undefined) continue;
      const ref = binaryReference(pin);
      if (ref.namespace !== namespace || binaryIdentity(ref) !== key) {
        throw codedError('ECORRUPT', 'Invalid binary pin');
      }
      result.push(ref);
    }
    return result;
  }

  async #drop(ref) {
    this.#check();
    const found = await this.#find(binaryReference(ref));
    if (found === null) return false;
    const files = this.#files;
    const status = await binaryDropSealed(files, found);
    if (status === 'busy') throw binaryBusy();
    if (status === 'pinned') {
      throw codedError('ECONFLICT', 'Pinned binary cannot be evicted');
    }
    return status === 'removed';
  }

  async evict(ref, options = {}) {
    const { remoteAvailable } = options;
    if (typeof remoteAvailable !== 'function') {
      throw codedError(
        'EUNAVAILABLE',
        'Eviction requires an available remote copy',
      );
    }
    // The callback may wait for the network or read the storage, so it runs
    // without a lock; remove() checks the pin and the body again under it
    this.#check();
    const found = await this.#find(binaryReference(ref));
    if (found === null) return false;
    const current = binaryRefOf(found);
    const name = binaryFileName(current);
    const pins = binaryFolder(found.namespace, 'pins');
    const pin = await this.#files.read(pins, name);
    if (pin !== undefined) {
      throw codedError('ECONFLICT', 'Pinned binary cannot be evicted');
    }
    const isAvailable = await remoteAvailable(current);
    if (isAvailable !== true) {
      throw codedError(
        'EUNAVAILABLE',
        'Eviction requires an available remote copy',
      );
    }
    return this.remove(ref);
  }

  async remove(ref) {
    const drop = () => this.#drop(ref);
    return this.#files.lock('records', 'exclusive', drop);
  }

  async discard(options) {
    this.#check();
    const { namespace, id } = options;
    binaryFolder(namespace, 'bodies');
    if (!isUuid(id)) throw new TypeError('Invalid binary id');
    const key = binaryMutationKey(namespace, id);
    const remove = () => this.#removeDraft(namespace, id, () => false);
    const exclusive = (isFree) => {
      if (!isFree) return 'busy';
      const protect = () => this.#files.protect(remove);
      return this.#files.lock(key, 'exclusive', protect);
    };
    const retention = binaryRetentionKey(namespace, id);
    const status = await this.#files.tryLock(retention, exclusive);
    if (status === 'busy') throw binaryBusy();
    return status === 'removed';
  }

  // Under the draft's locks, unless `keep` holds for its receipt. The
  // receipt goes first, so a crash leaves at most a body or a manifest
  // that collection reclaims, never a receipt without its bytes. A body
  // published before its receipt was retired stays published
  async #removeDraft(namespace, id, keep) {
    const files = this.#files;
    const receipt = await binaryReadReceipt(files, namespace, id);
    if (receipt === null) return 'missing';
    if (keep(receipt)) return 'kept';
    const current =
      receipt.manifest === null
        ? null
        : await binaryReadDescriptor(files, binaryRefOf(receipt));
    await binaryRemoveReceipt(files, namespace, id);
    const key = binaryMutationKey(namespace, id);
    this.#context.hashed.delete(key);
    this.#context.recovered.delete(key);
    if (current?.body !== id) {
      await files.binary.remove(binaryFolder(namespace, 'bodies'), id);
    }
    return 'removed';
  }

  // A draft that no handle holds and nobody wrote to since `before`. Its
  // time is read again under its locks: a transfer that resumed meanwhile
  // keeps it, and one that resumes later finds no draft
  #dropStale(namespace, id, before) {
    const files = this.#files;
    const isFresh = (receipt) => receipt.time >= before;
    const remove = async () => {
      try {
        return await this.#removeDraft(namespace, id, isFresh);
      } catch (error) {
        if (error?.code === 'ECORRUPT') return 'invalid';
        throw error;
      }
    };
    const mutate = (isFree) => (isFree ? files.protect(remove) : 'busy');
    const retain = (isFree) => {
      if (!isFree) return 'busy';
      return files.tryLock(binaryMutationKey(namespace, id), mutate);
    };
    return files.tryLock(binaryRetentionKey(namespace, id), retain);
  }

  // One receipt at a time, so memory grows only with the listing
  async #sweepDrafts(namespace, before, signal) {
    const files = this.#files;
    const names = await files.list(binaryFolder(namespace, 'pending'));
    const removed = [];
    for (let i = 0; i < names.length; i++) {
      signal?.throwIfAborted();
      const id = jsonStem(names[i]);
      if (!isUuid(id)) continue;
      const time = await binaryDraftTime(files, namespace, id);
      if (time === null || time >= before) continue;
      const status = await this.#dropStale(namespace, id, before);
      if (status === 'removed') removed.push(id);
    }
    return removed;
  }

  // One mark set of identity keys from the caller, one sweep. Listing order
  // matters (bodies, receipts, descriptors): publication writes the
  // descriptor before it retires the receipt, so a live body is seen in one
  // of the later lists. Only marking and dropping unreferenced descriptors
  // must exclude record writes; orphans depend on that order alone.
  // `prepare`, when given, runs before the collection takes its locks, so
  // the caller can mark most of what it keeps while writers go on.
  // `draftsBefore` also removes drafts left since then; with an empty
  // `references` list nothing is marked and only drafts go
  async gc(namespace, mark, options = {}, prepare = null) {
    this.#check();
    if (typeof mark !== 'function') {
      throw new TypeError('Binary collection requires a reference scan');
    }
    const isOptions =
      isPlainObject(options) &&
      Object.keys(options).every((key) => BINARY_GC_OPTIONS.includes(key));
    const isDrafts = isOptions && Object.hasOwn(options, 'draftsBefore');
    if (!isOptions || (isDrafts && !isNatural(options.draftsBefore))) {
      throw new TypeError('Invalid binary collection options');
    }
    const { signal, references, draftsBefore } = options;
    binaryFolder(namespace, 'sealed');
    let selected = null;
    if (Object.hasOwn(options, 'references')) {
      selected = new Set();
      for (const value of references) {
        const ref = binaryReference(value);
        if (ref.namespace !== namespace) {
          throw new TypeError('Binary reference is outside the namespace');
        }
        selected.add(binaryIdentity(ref));
      }
    }
    signal?.throwIfAborted();
    const isSealed = selected?.size !== 0;
    if (!isSealed && !isDrafts) {
      return { removed: [], orphans: [], busy: [], invalid: [] };
    }
    if (isSealed && prepare) await prepare(namespace);
    const collect = async () => {
      signal?.throwIfAborted();
      const referenced = new Set(await mark(namespace));
      for (const key of referenced) {
        if (typeof key !== 'string' || binaryParseIdentity(key) === null) {
          throw new TypeError('Invalid binary reference mark');
        }
      }
      return this.#collect(namespace, referenced, selected, signal);
    };
    // Record writes and compaction both need the exclusive records lock.
    // Sweeps of the same namespace also need consistent removal reports.
    const sweep = async () => {
      const options = { signal };
      const result = isSealed
        ? await this.#sweep(
            namespace,
            await this.#files.lock('records', 'shared', collect, options),
            signal,
          )
        : { removed: [], orphans: [], busy: [], invalid: [] };
      if (!isDrafts) return result;
      const drafts = await this.#sweepDrafts(namespace, draftsBefore, signal);
      return { ...result, drafts };
    };
    return this.#files.lock(`binary:gc:${namespace}`, 'exclusive', sweep, {
      signal,
    });
  }

  async #collect(namespace, referenced, selected, signal) {
    const files = this.#files;
    const sweepAll = selected === null;
    const list = (name) => files.list(binaryFolder(namespace, name));
    const bodies = sweepAll
      ? await files.binary.bodies(binaryFolder(namespace, 'bodies'))
      : [];
    const receipts = sweepAll ? await list('pending') : [];
    const descriptors = sweepAll
      ? await list('sealed')
      : Array.from(selected, (key) => `${key}.json`);
    const manifests = sweepAll ? await list('manifests') : [];
    const drafts = new Set();
    for (let i = 0; i < receipts.length; i++) {
      const stem = jsonStem(receipts[i]);
      if (stem) drafts.add(stem);
    }
    const live = new Set(drafts);
    const result = { removed: [], orphans: [], busy: [], invalid: [] };
    for (let i = 0; i < descriptors.length; i++) {
      signal?.throwIfAborted();
      const name = descriptors[i];
      const key = jsonStem(name);
      const identity = binaryParseIdentity(key);
      let found;
      try {
        if (identity === null) {
          throw codedError('ECORRUPT', 'Invalid binary descriptor');
        }
        found = await binaryReadDescriptor(files, { namespace, ...identity });
      } catch {
        result.invalid.push(name);
        continue;
      }
      if (found === null) continue;
      live.add(found.body);
      if (referenced.has(key)) continue;
      const status = await binaryDropSealed(files, found);
      if (status === 'removed') {
        result.removed.push(binaryRefOf(found));
      }
      if (status === 'busy') result.busy.push(binaryRefOf(found));
    }
    return { result, bodies, live, manifests, drafts };
  }

  async #sweep(namespace, found, signal) {
    const { result, bodies, live, manifests, drafts } = found;
    const files = this.#files;
    // A descriptor that cannot be read or named hides its body: skip orphan
    // reclamation
    if (result.invalid.length > 0) return result;
    for (let i = 0; i < bodies.length; i++) {
      signal?.throwIfAborted();
      const body = bodies[i];
      if (live.has(body) || !isUuid(body)) continue;
      const isReclaimed = await binaryReclaim(files, namespace, body);
      if (isReclaimed) result.orphans.push(body);
    }
    for (let i = 0; i < manifests.length; i++) {
      signal?.throwIfAborted();
      const id = jsonStem(manifests[i]);
      if (isUuid(id) && !drafts.has(id)) {
        await this.#sweepManifest(namespace, id);
      }
    }
    return result;
  }

  // A receipt and its manifest are written and removed under the draft's
  // mutation lock, so a manifest without a receipt there is left over
  #sweepManifest(namespace, id) {
    const files = this.#files;
    const sweep = async () => {
      if (await binaryHasReceipt(files, namespace, id)) return;
      await files.remove(binaryFolder(namespace, 'manifests'), `${id}.json`);
    };
    const held = (isHeld) => isHeld && files.protect(sweep);
    return files.tryLock(binaryMutationKey(namespace, id), held);
  }

  close() {
    if (this.#closing === null) {
      this.#unwatch?.();
      this.#closed.abort(codedError('ECLOSED', 'Binary store is closed'));
    }
    this.#closing ??= Promise.resolve().then(() => this.#close());
    return this.#closing;
  }

  async #close() {
    // Previews hold a shared mutation lock that can block pending openings.
    const closing = Array.from(this.#handles, (handle) => handle.close());
    await Promise.allSettled([...this.#opening, ...closing]);
  }
}

// The resource an open reader issued by this store serves for a request, or
// null when the reader is foreign, closing, of another kind (sealed or
// preview), scheme, digest or draft, or of another size
const binaryServed = (store, reader, ref, isPreview) => {
  const resource = binaryResourceOf(store, reader);
  if (resource === null) return null;
  const expected = isPreview
    ? binaryPreviewReference(ref)
    : binaryReference(ref);
  const isSame =
    resource.namespace === expected.namespace &&
    resource.hash === expected.hash &&
    resource.digest === expected.digest &&
    resource.id === expected.id &&
    (expected.size === undefined || resource.size === expected.size);
  return isSame ? resource : null;
};

// media.js

const MEDIA_BLOCK = 1024 * 1024;
const MEDIA_RANGE = /^bytes=(\d*)-(\d*)$/;
const MEDIA_METHODS = ['GET', 'HEAD'];
const MEDIA_TYPE = 'application/octet-stream';

// RFC 9110: an invalid or multi-range header is ignored (200), a valid range
// beyond the representation is unsatisfiable (416)
const mediaRange = (header, size) => {
  const whole = { status: 200, start: 0, end: size };
  if (header === null) return whole;
  const match = MEDIA_RANGE.exec(header.trim());
  if (match === null) return whole;
  const first = match[1];
  const last = match[2];
  const unsatisfiable = { status: 416, start: 0, end: 0 };
  if (first === '' && last === '') return whole;
  if (first === '') {
    const suffix = Number(last);
    if (suffix === 0 || size === 0) return unsatisfiable;
    return { status: 206, start: Math.max(0, size - suffix), end: size };
  }
  const start = Number(first);
  const stop = last === '' ? Infinity : Number(last);
  if (stop < start) return whole;
  if (start >= size) return unsatisfiable;
  return { status: 206, start, end: Math.min(stop + 1, size) };
};

const mediaOpen = async (binary, ref, pending, options) => {
  try {
    return await (pending
      ? binary.openPreview(ref, options)
      : binary.openSealed(ref, options));
  } catch (error) {
    if (error.code === 'ENOTFOUND') return null;
    throw error;
  }
};

const mediaRespond = (reader, request, contentType) => {
  const { size } = reader;
  const range = mediaRange(request.headers.get('Range'), size);
  const type = {
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'no-store',
    'Content-Type': contentType,
  };
  const headers = new Headers(type);
  if (range.status === 416) {
    headers.set('Content-Range', `bytes */${size}`);
    headers.set('Content-Length', '0');
    return { status: 416, headers, length: 0, start: 0 };
  }
  const length = range.end - range.start;
  headers.set('Content-Length', `${length}`);
  if (range.status === 206) {
    const content = `bytes ${range.start}-${range.end - 1}/${size}`;
    headers.set('Content-Range', content);
  }
  const { status, start } = range;
  return { status, headers, length, start };
};

// The request names one resource. A caller's reader serves it only when this
// store issued it, it is still open and it reads exactly that resource, and
// authorization sees that resource; reusing a reader never reuses a decision
const serveMedia = async (binary, request, ref, options = {}) => {
  const { contentType = MEDIA_TYPE, authorize, waitUntil } = options;
  const pending = options.pending === true;
  const signal = combinedSignal(request.signal, options.signal);
  signal.throwIfAborted();
  if (!MEDIA_METHODS.includes(request.method)) {
    const headers = { Allow: 'GET, HEAD' };
    return new Response(null, { status: 405, headers });
  }
  const owned = options.reader ?? null;
  let reader = owned;
  reader ??= await mediaOpen(binary, ref, pending, { signal });
  if (reader === null) return new Response(null, { status: 404 });
  const release = () => (owned ? undefined : reader.close());
  try {
    const resource = binaryServed(binary, reader, ref, pending);
    if (resource === null) {
      throw new TypeError('Media reader does not match its reference');
    }
    // A supplied callback permits only by returning true
    const isChecked = authorize !== undefined;
    const verdict = isChecked ? await authorize(resource) : true;
    if (verdict !== true) {
      await release();
      return new Response(null, { status: 404 });
    }
    signal.throwIfAborted();
    const { status, headers, length, start } = mediaRespond(
      reader,
      request,
      contentType,
    );
    const isEmpty = request.method === 'HEAD' || length === 0;
    if (isEmpty) {
      await release();
      return new Response(null, { status, headers });
    }
    const lifetime = Promise.withResolvers();
    waitUntil?.(lifetime.promise);
    const close = async () => {
      try {
        await release();
      } finally {
        lifetime.resolve();
      }
    };
    const read = (position, size) => reader.read(position, size);
    const open = () => ({ read, position: start, end: start + length });
    const body = binaryStream(open, { blockSize: MEDIA_BLOCK, signal, close });
    return new Response(body, { status, headers });
  } catch (error) {
    await release();
    throw error;
  }
};

// merkle.js

const MERKLE_LEAF = 0x00;
const MERKLE_NODE = 0x01;
const MERKLE_EMPTY =
  'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';

const leafHash = (kind, hash) => {
  const text = canonicalBytes([kind, hash]);
  const bytes = new Uint8Array(text.length + 1);
  bytes[0] = MERKLE_LEAF;
  bytes.set(text, 1);
  return sha256(bytes);
};

const nodeHash = (left, right) => {
  const bytes = new Uint8Array(65);
  bytes[0] = MERKLE_NODE;
  bytes.set(fromHex(left), 1);
  bytes.set(fromHex(right), 33);
  return sha256(bytes);
};

// RFC 9162 2.1.1: k is the largest power of two smaller than size
const splitOf = (size) => {
  let k = 1;
  while (k * 2 < size) k *= 2;
  return k;
};

// A memo shared by proofs over the same leaves keeps each subtree root
const subtreeRoot = async (leaves, start, end, memo) => {
  if (end - start === 1) return leaves[start];
  const key = `${start}:${end}`;
  const known = memo?.get(key);
  if (known !== undefined) return known;
  const middle = start + splitOf(end - start);
  const left = await subtreeRoot(leaves, start, middle, memo);
  const right = await subtreeRoot(leaves, middle, end, memo);
  const root = await nodeHash(left, right);
  memo?.set(key, root);
  return root;
};

const merkleRoot = (leafHashes, memo) => {
  if (leafHashes.length === 0) return Promise.resolve(MERKLE_EMPTY);
  return subtreeRoot(leafHashes, 0, leafHashes.length, memo);
};

// RFC 9162 2.1.3.1: siblings ordered from the leaf to the root
const inclusionProof = async (leafHashes, index, memo) => {
  if (!isNatural(index) || index >= leafHashes.length) {
    throw new RangeError(`Leaf index out of range: ${index}`);
  }
  const siblings = [];
  let start = 0;
  let end = leafHashes.length;
  while (end - start > 1) {
    const middle = start + splitOf(end - start);
    const isLeft = index < middle;
    const from = isLeft ? middle : start;
    const to = isLeft ? end : middle;
    siblings.push(await subtreeRoot(leafHashes, from, to, memo));
    if (isLeft) end = middle;
    else start = middle;
  }
  return siblings.toReversed();
};

// RFC 9162 2.1.3.2
const verifyInclusion = async ({ leaf, index, size, path, root }) => {
  const isRange = Number.isSafeInteger(index) && Number.isSafeInteger(size);
  if (!isRange || index < 0 || index >= size) return false;
  if (!isDigest(leaf) || !isDigest(root) || !Array.isArray(path)) return false;
  let fn = index;
  let sn = size - 1;
  let hash = leaf;
  for (let i = 0; i < path.length; i++) {
    const sibling = path[i];
    if (sn === 0 || !isDigest(sibling)) return false;
    if (fn % 2 === 1 || fn === sn) {
      hash = await nodeHash(sibling, hash);
      while (fn % 2 === 0 && fn !== 0) {
        fn = Math.floor(fn / 2);
        sn = Math.floor(sn / 2);
      }
    } else {
      hash = await nodeHash(hash, sibling);
    }
    fn = Math.floor(fn / 2);
    sn = Math.floor(sn / 2);
  }
  return sn === 0 && hash === root;
};

// owner.js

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

export {
  installStorageOwner,
  connectStorageOwner,
  attachStorageIo,
  serveStorageIo,
  KeyStore,
  verifyKeyHistory,
  BinaryStore,
  serveMedia,
  canonical,
  compoundId,
  digest,
  createUuid,
  createMemoryFiles,
  openFiles,
  createHash,
  generateKeys,
  importKey,
  exportKey,
  sign,
  verify,
  sealBytes,
  openBytes,
  sealJson,
  openJson,
  sealEnvelope,
  openEnvelope,
  deriveSessionKeys,
};
