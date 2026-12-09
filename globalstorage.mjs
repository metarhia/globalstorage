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
  canonical,
  compoundId,
  digest,
  createUuid,
  createMemoryFiles,
  openFiles,
};
