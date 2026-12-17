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

// crdt.js

const TAG_KINDS = {
  $lww: 'lww',
  $counter: 'counter',
  $gset: 'g-set',
  $orset: 'or-set',
  $rwset: 'rw-set',
  $mv: 'mv',
  $rga: 'rga',
};

const KIND_TAGS = {
  lww: '$lww',
  counter: '$counter',
  'g-counter': '$counter',
  'g-set': '$gset',
  'or-set': '$orset',
  'rw-set': '$rwset',
  mv: '$mv',
  rga: '$rga',
};

const KINDS = Object.keys(KIND_TAGS).concat('map');
const SET_KINDS = ['g-set', 'or-set', 'rw-set'];

const CRDT_TAGS = Object.keys(TAG_KINDS);

// Mismatched kinds join deterministically: the higher rank wins
const TAG_RANKS = {
  '': 0,
  $rga: 1,
  $mv: 2,
  $rwset: 3,
  $orset: 4,
  $gset: 5,
  $counter: 6,
  $lww: 7,
};

// Part names of tagged bodies: 'entries' are dot-keyed immutable maps,
// 'dots' are sorted lists of dots
const TAG_PARTS = {
  $orset: { adds: 'entries', removes: 'dots' },
  $rwset: { adds: 'entries', removes: 'entries' },
  $mv: { values: 'entries', removes: 'dots' },
  $rga: { items: 'entries', removes: 'dots' },
};

// Field generation: the latest deletion and content per creation stamp
const GEN_TAG = '$gen';

const CRDT_MAX_DEPTH = 32;

// JSON levels of maps in a state: a generation puts its parts three levels
// below its node (body, parts, part), so a path of CRDT_MAX_DEPTH keys fits
// through the record generation and a few field generations
const CRDT_MAX_NESTING = 40;

const GEN_LEVELS = 3;

// The JSON level of a state's root where it is stored deepest: the delta of
// a journal entry in a segment. Leaf values are checked at their own level
// below it, so whatever a state holds is journaled within the JSON limit
const STATE_LEVEL = 3;

// Concurrent creations a generation keeps, the latest ones: bounds the size
// of a state and the work of every view
const MAX_GEN_PARTS = 256;

const CRDT_NO_CHANGE = Symbol('no change');

const CRDT_NESTED = Symbol('nested map');

const DOT = /^(0|[1-9]\d*):(0|[1-9]\d*)@(.+)$/;

const STAMP_KEY = /^(0|[1-9]\d*):(.+)$/;

const isReplica = (value) => isSegment(value) && !RESERVED_KEYS.includes(value);

const isDot = (value) => {
  if (typeof value !== 'string') return false;
  const match = DOT.exec(value);
  if (match === null) return false;
  const time = Number(match[1]);
  const seq = Number(match[2]);
  const isCounted = Number.isSafeInteger(time) && Number.isSafeInteger(seq);
  return isCounted && isReplica(match[3]);
};

const createDot = (time, seq, replica) => `${time}:${seq}@${replica}`;

const dotTime = (dot) => Number(dot.slice(0, dot.indexOf(':')));

const parseDot = (dot) => {
  const colon = dot.indexOf(':');
  const at = dot.indexOf('@');
  const time = Number(dot.slice(0, colon));
  const seq = Number(dot.slice(colon + 1, at));
  const replica = dot.slice(at + 1);
  return { time, seq, replica };
};

const compareCrdtText = (a, b) => {
  if (a === b) return 0;
  return a < b ? -1 : 1;
};

const compareParsedDots = (a, b) => {
  if (a.time !== b.time) return a.time - b.time;
  if (a.seq !== b.seq) return a.seq - b.seq;
  return compareCrdtText(a.replica, b.replica);
};

const compareStamps = (a, b) =>
  a.time - b.time || compareCrdtText(a.replica, b.replica);

// A missing stamp is older than every stamp
const isLater = (stamp, than) => {
  if (stamp === null) return false;
  return than === null || compareStamps(stamp, than) > 0;
};

const stampKey = (stamp) => `${stamp.time}:${stamp.replica}`;

const parseStampKey = (key) => {
  const colon = key.indexOf(':');
  const time = Number(key.slice(0, colon));
  const replica = key.slice(colon + 1);
  return { time, replica };
};

const isBornAfter = (born, removed) =>
  removed === null || compareStamps(parseStampKey(born), removed) > 0;

const isCrdtField = (key) =>
  typeof key === 'string' &&
  isJson(key) &&
  !RESERVED_KEYS.includes(key) &&
  !key.startsWith('$');

const crdtField = (map, key) =>
  Object.hasOwn(map, key) ? map[key] : undefined;

const crdtTag = (node) => {
  if (!isPlainObject(node)) return '';
  if (Object.hasOwn(node, GEN_TAG)) return GEN_TAG;
  for (let i = 0; i < CRDT_TAGS.length; i++) {
    if (Object.hasOwn(node, CRDT_TAGS[i])) return CRDT_TAGS[i];
  }
  return '';
};

const isGen = (node) => isPlainObject(node) && Object.hasOwn(node, GEN_TAG);

const isMapNode = (node) => isPlainObject(node) && crdtTag(node) === '';

// Membership in a sorted list of dots by binary search
const hasSorted = (list, item) => {
  const index = partitionPoint(list, (dot) => dot < item);
  return index < list.length && list[index] === item;
};

const diffDots = (source, target) => {
  const added = [];
  for (let i = 0; i < target.length; i++) {
    const dot = target[i];
    if (!hasSorted(source, dot)) added.push(dot);
  }
  return added.length > 0 ? added : null;
};

// Both lists are sorted: merge them in one pass instead of re-sorting
const mergeSorted = (left, right) => {
  const result = [];
  let i = 0;
  let j = 0;
  while (i < left.length && j < right.length) {
    result.push(left[i] < right[j] ? left[i++] : right[j++]);
  }
  while (i < left.length) result.push(left[i++]);
  while (j < right.length) result.push(right[j++]);
  return result;
};

const joinDots = (source, delta) => {
  const missing = diffDots(source, delta);
  return missing === null ? source : mergeSorted(source, missing);
};

// Equal dots must carry equal entries; a forged collision resolves to the
// larger canonical text so every replica keeps the same entry
const pickEntry = (source, delta) => {
  if (source === delta) return source;
  const before = canonical(source);
  const after = canonical(delta);
  return after > before ? delta : source;
};

const joinEntries = (source, delta) => {
  let result = source;
  const keys = Object.keys(delta);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    const entry = delta[key];
    const isKnown = Object.hasOwn(source, key);
    const chosen = isKnown ? pickEntry(source[key], entry) : entry;
    if (isKnown && chosen === source[key]) continue;
    if (result === source) result = { ...source };
    result[key] = chosen;
  }
  return result;
};

const diffGset = (source, target) => {
  const items = source.$gset;
  const added = [];
  for (let i = 0; i < target.$gset.length; i++) {
    const item = target.$gset[i];
    const text = canonical(item);
    const index = partitionPoint(items, (known) => canonical(known) < text);
    const isKnown = index < items.length && canonical(items[index]) === text;
    if (!isKnown) added.push(item);
  }
  return added.length > 0 ? { $gset: added } : CRDT_NO_CHANGE;
};

const joinGset = (source, delta) => {
  const items = source.$gset;
  const added = diffGset(source, delta);
  if (added === CRDT_NO_CHANGE) return source;
  const keyed = items
    .concat(added.$gset)
    .map((item) => [canonical(item), item]);
  keyed.sort((a, b) => compareCrdtText(a[0], b[0]));
  return { $gset: keyed.map((pair) => pair[1]) };
};

// Later time wins, then larger replica id, then larger value: every replica
// picks the same register whatever order deltas arrive in
const compareRegisters = (a, b) => {
  if (a.time !== b.time) return a.time - b.time;
  if (a.replica !== b.replica) return compareCrdtText(a.replica, b.replica);
  return compareCrdtText(canonical(a.value), canonical(b.value));
};

const joinRegister = (source, delta) => {
  const isNewer = compareRegisters(delta.$lww, source.$lww) > 0;
  return isNewer ? delta : source;
};

const countsAbove = (source, target) => {
  let result = null;
  const keys = Object.keys(target);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    const count = target[key];
    const current = crdtField(source, key) ?? 0;
    if (count <= current) continue;
    result ??= {};
    result[key] = count;
  }
  return result;
};

const raiseCounts = (source, delta) => {
  const grown = countsAbove(source, delta);
  return grown === null ? source : { ...source, ...grown };
};

const joinCounter = (source, delta) => {
  const before = source.$counter;
  const after = delta.$counter;
  const inc = raiseCounts(before.inc, after.inc);
  const dec = raiseCounts(before.dec, after.dec);
  const isSame = inc === before.inc && dec === before.dec;
  return isSame ? source : { $counter: { inc, dec } };
};

const joinPart = (type, source, delta) => {
  if (type === 'dots') return joinDots(source, delta);
  return joinEntries(source, delta);
};

const joinStructured = (tag, source, delta) => {
  const parts = TAG_PARTS[tag];
  const before = source[tag];
  const after = delta[tag];
  const body = {};
  let isChanged = false;
  const names = Object.keys(parts);
  for (let i = 0; i < names.length; i++) {
    const name = names[i];
    const joined = joinPart(parts[name], before[name], after[name]);
    body[name] = joined;
    if (joined !== before[name]) isChanged = true;
  }
  return isChanged ? { [tag]: body } : source;
};

const diffEntries = (source, target) => {
  let added = null;
  const keys = Object.keys(target);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    const entry = target[key];
    const isKnown = Object.hasOwn(source, key);
    if (isKnown && pickEntry(source[key], entry) === source[key]) continue;
    added ??= {};
    added[key] = entry;
  }
  return added;
};

const emptyPart = (type) => (type === 'dots' ? [] : {});

const diffStructured = (tag, source, target) => {
  const parts = TAG_PARTS[tag];
  const before = source[tag];
  const after = target[tag];
  const body = {};
  let isChanged = false;
  const names = Object.keys(parts);
  for (let i = 0; i < names.length; i++) {
    const name = names[i];
    const type = parts[name];
    const isDots = type === 'dots';
    const differ = isDots ? diffDots : diffEntries;
    const added = differ(before[name], after[name]);
    if (added !== null) isChanged = true;
    body[name] = added ?? emptyPart(type);
  }
  return isChanged ? { [tag]: body } : CRDT_NO_CHANGE;
};

const diffCounter = (source, target) => {
  const before = source.$counter;
  const after = target.$counter;
  const inc = countsAbove(before.inc, after.inc);
  const dec = countsAbove(before.dec, after.dec);
  if (inc === null && dec === null) return CRDT_NO_CHANGE;
  return { $counter: { inc: inc ?? {}, dec: dec ?? {} } };
};

const sumCounts = (counts) => {
  let sum = 0;
  const keys = Object.keys(counts);
  for (let i = 0; i < keys.length; i++) sum += counts[keys[i]];
  return sum;
};

const exactCount = (counts) => {
  let sum = 0n;
  for (const value of Object.values(counts)) sum += BigInt(value);
  return sum;
};

const counterValue = (body) => {
  const positive = sumCounts(body.inc);
  const negative = sumCounts(body.dec);
  if (Number.isSafeInteger(positive) && Number.isSafeInteger(negative)) {
    return positive - negative;
  }
  const total = Number(exactCount(body.inc) - exactCount(body.dec));
  if (!Number.isSafeInteger(total)) throw new RangeError('Counter overflow');
  return total;
};

// Visible values grouped by canonical text: Map text -> { value, dots }
const addVisible = (visible, value, dot) => {
  const text = canonical(value);
  const known = visible.get(text);
  if (known === undefined) visible.set(text, { value, dots: [dot] });
  else known.dots.push(dot);
};

const visibleUnremoved = (entries, removes) => {
  const visible = new Map();
  const dots = Object.keys(entries);
  for (let i = 0; i < dots.length; i++) {
    const dot = dots[i];
    if (!hasSorted(removes, dot)) addVisible(visible, entries[dot], dot);
  }
  return visible;
};

// The dots that removed each value, by its canonical text
const rwsetRemoved = ({ removes }) =>
  Map.groupBy(Object.keys(removes), (dot) => canonical(removes[dot]));

// Remove wins: an add shows its value only if it observed every remove
const coversAll = (covers, removes) => {
  if (removes === undefined) return true;
  for (let i = 0; i < removes.length; i++) {
    if (!hasSorted(covers, removes[i])) return false;
  }
  return true;
};

const rwsetVisible = (body, removed) => {
  const visible = new Map();
  const dots = Object.keys(body.adds);
  for (let i = 0; i < dots.length; i++) {
    const dot = dots[i];
    const add = body.adds[dot];
    const text = canonical(add.value);
    if (coversAll(add.covers, removed.get(text))) {
      addVisible(visible, add.value, dot);
    }
  }
  return visible;
};

const gsetVisible = (body) => {
  const visible = new Map();
  for (let i = 0; i < body.length; i++) {
    const value = body[i];
    visible.set(canonical(value), { value, dots: [] });
  }
  return visible;
};

const setVisible = (tag, body) => {
  if (tag === '$gset') return gsetVisible(body);
  if (tag === '$orset') return visibleUnremoved(body.adds, body.removes);
  return rwsetVisible(body, rwsetRemoved(body));
};

const sortedCrdtValues = (visible) => {
  const texts = Array.from(visible.keys()).sort();
  const values = new Array(texts.length);
  for (let i = 0; i < texts.length; i++) {
    values[i] = visible.get(texts[i]).value;
  }
  return values;
};

const sortChildren = (children, parsed) => {
  const byDot = (a, b) => compareParsedDots(parsed.get(a), parsed.get(b));
  for (const list of children.values()) list.sort(byDot);
};

// Items form a tree by `after`; siblings go newest first. Items whose
// parent has not arrived are unreachable from the root and stay hidden
const rgaSequence = (body) => {
  const ids = Object.keys(body.items);
  const children = Map.groupBy(ids, (id) => body.items[id].after ?? '');
  const parsed = new Map(ids.map((id) => [id, parseDot(id)]));
  sortChildren(children, parsed);
  const sequence = [];
  const stack = (children.get('') ?? []).slice();
  while (stack.length > 0) {
    const id = stack.pop();
    if (!hasSorted(body.removes, id)) {
      sequence.push({ id, value: body.items[id].value });
    }
    const list = children.get(id);
    if (list !== undefined) {
      for (let i = 0; i < list.length; i++) stack.push(list[i]);
    }
  }
  return sequence;
};

const latestDot = (dots) => {
  let latest = 0;
  for (let i = 0; i < dots.length; i++) {
    const time = dotTime(dots[i]);
    if (time > latest) latest = time;
  }
  return latest;
};

const latestStructured = (tag, body) => {
  let latest = 0;
  const parts = TAG_PARTS[tag];
  const names = Object.keys(parts);
  for (let i = 0; i < names.length; i++) {
    const part = body[names[i]];
    const dots = parts[names[i]] === 'dots' ? part : Object.keys(part);
    const time = latestDot(dots);
    if (time > latest) latest = time;
  }
  return latest;
};

const isDotList = (list) => isSortedList(list, isDot);

const isCounterSide = (counts) => {
  if (!isPlainObject(counts)) return false;
  const keys = Object.keys(counts);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    const count = counts[key];
    const isCount = Number.isSafeInteger(count) && count > 0;
    if (!isReplica(key) || !isCount) return false;
  }
  return true;
};

// Leaf checks take the JSON level of what they check within a stored state
const isValueEntry = (entry, id, level) => isJson(entry, level);

const isRwAdd = (entry, id, level) => {
  const isShaped = hasExactKeys(entry, ['value', 'covers']);
  const isValue = isShaped && isJson(entry.value, level + 1);
  return isValue && isDotList(entry.covers);
};

const isRgaItem = (entry, id, level) => {
  if (!hasExactKeys(entry, ['value', 'after'])) return false;
  const isAnchor =
    entry.after === null ||
    (isDot(entry.after) &&
      compareParsedDots(parseDot(entry.after), parseDot(id)) < 0);
  return isAnchor && isJson(entry.value, level + 1);
};

const ENTRY_CHECKS = {
  $orset: { adds: isValueEntry },
  $rwset: { adds: isRwAdd, removes: isValueEntry },
  $mv: { values: isValueEntry },
  $rga: { items: isRgaItem },
};

const isDotEntries = (entries, isEntry, level) => {
  if (!isPlainObject(entries)) return false;
  const keys = Object.keys(entries);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    if (!isDot(key) || !isEntry(entries[key], key, level + 1)) return false;
  }
  return true;
};

const isStructured = (tag, body, level) => {
  const parts = TAG_PARTS[tag];
  const names = Object.keys(parts);
  if (!hasExactKeys(body, names)) return false;
  for (let i = 0; i < names.length; i++) {
    const name = names[i];
    const part = body[name];
    const isDots = parts[name] === 'dots';
    const isValid = isDots
      ? isDotList(part)
      : isDotEntries(part, ENTRY_CHECKS[tag][name], level + 1);
    if (!isValid) return false;
  }
  return true;
};

const isGset = (items, level) => {
  if (!Array.isArray(items)) return false;
  let previous = '';
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (!isJson(item, level + 1)) return false;
    const text = canonical(item);
    if (i > 0 && previous >= text) return false;
    previous = text;
  }
  return true;
};

const isLwwBody = (body, level) => {
  if (!hasExactKeys(body, ['value', 'time', 'replica'])) return false;
  const isStamped = isNatural(body.time) && isReplica(body.replica);
  return isStamped && isJson(body.value, level + 1);
};

const isCounterBody = (body) => {
  const isShaped = hasExactKeys(body, ['inc', 'dec']);
  return isShaped && isCounterSide(body.inc) && isCounterSide(body.dec);
};

const structuredOps = (tag, materialize) => ({
  join: (source, delta) => joinStructured(tag, source, delta),
  diff: (source, target) => diffStructured(tag, source, target),
  materialize,
  latest: (body) => latestStructured(tag, body),
  isBody: (body, level) => isStructured(tag, body, level),
});

// Each tag's operations: join and diff take whole leaves, the rest take
// bodies. The structured tags share generic ones driven by TAG_PARTS
const LEAF_OPS = {
  $lww: {
    join: joinRegister,
    diff: (source, target) =>
      joinRegister(source, target) === source ? CRDT_NO_CHANGE : target,
    materialize: (body) => body.value,
    latest: (body) => body.time,
    isBody: isLwwBody,
  },
  $counter: {
    join: joinCounter,
    diff: diffCounter,
    materialize: counterValue,
    latest: () => 0,
    isBody: isCounterBody,
  },
  $gset: {
    join: joinGset,
    diff: diffGset,
    materialize: (body) => body.slice(),
    latest: () => 0,
    isBody: isGset,
  },
  $orset: structuredOps('$orset', (body) =>
    sortedCrdtValues(setVisible('$orset', body)),
  ),
  $rwset: structuredOps('$rwset', (body) =>
    sortedCrdtValues(setVisible('$rwset', body)),
  ),
  $mv: structuredOps('$mv', (body) =>
    sortedCrdtValues(visibleUnremoved(body.values, body.removes)),
  ),
  $rga: structuredOps('$rga', (body) =>
    rgaSequence(body).map((entry) => entry.value),
  ),
};

const keptParts = (parts, removed) => {
  let kept = parts;
  const borns = Object.keys(parts);
  for (let i = 0; i < borns.length; i++) {
    const born = borns[i];
    if (isBornAfter(born, removed)) continue;
    if (kept === parts) kept = { ...parts };
    delete kept[born];
  }
  return kept;
};

// A generation keeps its MAX_GEN_PARTS latest parts: more raise the
// deletion to the born stamp of the latest part beyond them, a deletion any
// writer could have sent, so the join stays a join and the bound holds
const boundGen = (removed, parts) => {
  const borns = Object.keys(parts);
  if (borns.length <= MAX_GEN_PARTS) return { removed, parts };
  const stamps = borns.map(parseStampKey);
  stamps.sort((a, b) => compareStamps(b, a));
  const edge = stamps[MAX_GEN_PARTS];
  return { removed: edge, parts: keptParts(parts, edge) };
};

// The latest deletion wins and parts join per creation stamp; a part born
// no later than the deletion is dropped, so every replica keeps the same
const joinGen = (source, delta, mergeMaps) => {
  const before = source.$gen;
  const after = delta.$gen;
  const isRaised = isLater(after.removed, before.removed);
  const removed = isRaised ? after.removed : before.removed;
  const base = keptParts(before.parts, removed);
  const parts = mergeMaps(base, keptParts(after.parts, removed));
  if (!isRaised && parts === before.parts) return source;
  return { $gen: boundGen(removed, parts) };
};

// Two maps join field by field: the caller recurses on CRDT_NESTED. A
// generation retires plain content, written by edits that saw no deletion
const joinNode = (source, delta, mergeMaps) => {
  const isSourceGen = isGen(source);
  const isDeltaGen = isGen(delta);
  if (isSourceGen && isDeltaGen) return joinGen(source, delta, mergeMaps);
  if (isSourceGen) return source;
  if (isDeltaGen) return delta;
  const sourceTag = crdtTag(source);
  const deltaTag = crdtTag(delta);
  if (sourceTag === deltaTag) {
    if (sourceTag === '') return CRDT_NESTED;
    return LEAF_OPS[sourceTag].join(source, delta);
  }
  return TAG_RANKS[deltaTag] > TAG_RANKS[sourceTag] ? delta : source;
};

// Copy on write: unchanged map is returned as is, so callers can see growth
const mergeCrdtMaps = (source, delta) => {
  let result = source;
  const keys = Object.keys(delta);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    const before = crdtField(source, key);
    const value = delta[key];
    const isNew = before === undefined;
    let joined = isNew ? value : joinNode(before, value, mergeCrdtMaps);
    if (joined === CRDT_NESTED) joined = mergeCrdtMaps(before, value);
    if (joined === before) continue;
    if (result === source) result = { ...source };
    result[key] = joined;
  }
  return result;
};

const merge = (source, delta) => {
  if (!isMapNode(delta)) return source;
  const base = isMapNode(source) ? source : {};
  return mergeCrdtMaps(base, delta);
};

// A later deletion ships alone: parts it drops need nothing
const diffGen = (source, target, diffMaps) => {
  const before = source.$gen;
  const after = target.$gen;
  const isRaised = isLater(after.removed, before.removed);
  const floor = isRaised ? after.removed : before.removed;
  const parts = diffMaps(before.parts, keptParts(after.parts, floor));
  const isChanged = Object.keys(parts).length > 0;
  if (!isRaised && !isChanged) return CRDT_NO_CHANGE;
  const removed = isRaised ? after.removed : null;
  return { $gen: { removed, parts } };
};

// Mismatched kinds, and a generation against plain content, ship whole
// unless the join keeps the source
const diffNode = (source, target) => {
  const tag = crdtTag(source);
  if (tag === GEN_TAG || tag !== crdtTag(target)) {
    const isKnown = joinNode(source, target, mergeCrdtMaps) === source;
    return isKnown ? CRDT_NO_CHANGE : target;
  }
  return tag === '' ? CRDT_NESTED : LEAF_OPS[tag].diff(source, target);
};

const diffCrdtMaps = (source, target) => {
  const delta = {};
  const keys = Object.keys(target);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    const value = target[key];
    const before = crdtField(source, key);
    const isPair = isGen(before) && isGen(value);
    let change = value;
    if (isPair) change = diffGen(before, value, diffCrdtMaps);
    else if (before !== undefined) change = diffNode(before, value);
    if (change === CRDT_NESTED) {
      const nested = diffCrdtMaps(before, value);
      const isEmpty = Object.keys(nested).length === 0;
      change = isEmpty ? CRDT_NO_CHANGE : nested;
    }
    if (change !== CRDT_NO_CHANGE) delta[key] = change;
  }
  return delta;
};

const diff = (source, target) => {
  const before = isMapNode(source) ? source : {};
  const after = isMapNode(target) ? target : {};
  return diffCrdtMaps(before, after);
};

const foldCounts = (target, counts) => {
  const keys = Object.keys(counts);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    const count = counts[key];
    if (count > (crdtField(target, key) ?? 0)) target[key] = count;
  }
};

const foldCounter = (leaves) => {
  const inc = {};
  const dec = {};
  for (let i = 0; i < leaves.length; i++) {
    const body = leaves[i].$counter;
    foldCounts(inc, body.inc);
    foldCounts(dec, body.dec);
  }
  return { $counter: { inc, dec } };
};

const foldGset = (leaves) => {
  const items = new Map();
  for (let i = 0; i < leaves.length; i++) {
    const body = leaves[i].$gset;
    for (let j = 0; j < body.length; j++) {
      const item = body[j];
      items.set(canonical(item), item);
    }
  }
  const texts = Array.from(items.keys()).sort(compareCrdtText);
  return { $gset: texts.map((text) => items.get(text)) };
};

const foldEntries = (target, entries) => {
  const keys = Object.keys(entries);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    const entry = entries[key];
    const known = crdtField(target, key);
    target[key] = known === undefined ? entry : pickEntry(known, entry);
  }
};

const foldStructured = (tag, leaves) => {
  const parts = TAG_PARTS[tag];
  const names = Object.keys(parts);
  const body = {};
  for (let i = 0; i < names.length; i++) {
    const name = names[i];
    const isDots = parts[name] === 'dots';
    const folded = isDots ? new Set() : {};
    for (let j = 0; j < leaves.length; j++) {
      const part = leaves[j][tag][name];
      if (!isDots) foldEntries(folded, part);
      else for (let k = 0; k < part.length; k++) folded.add(part[k]);
    }
    body[name] = isDots ? Array.from(folded).sort() : folded;
  }
  return { [tag]: body };
};

const foldRegister = (leaves) => leaves.reduce(joinRegister);

// Several leaves join in one pass into one accumulator: the highest-ranked
// kind wins, as in a join of each pair, and its bodies merge
const joinLeaves = (leaves) => {
  if (leaves.length === 1) return leaves[0];
  let tag = '';
  for (let i = 0; i < leaves.length; i++) {
    const leafTag = crdtTag(leaves[i]);
    if (TAG_RANKS[leafTag] > TAG_RANKS[tag]) tag = leafTag;
  }
  const same = leaves.filter((leaf) => crdtTag(leaf) === tag);
  if (same.length === 1) return same[0];
  if (tag === '$lww') return foldRegister(same);
  if (tag === '$counter') return foldCounter(same);
  if (tag === '$gset') return foldGset(same);
  return foldStructured(tag, same);
};

const joinContents = (nodes) => {
  const leaves = nodes.filter((node) => !isMapNode(node));
  if (leaves.length > 0) return joinLeaves(leaves);
  let map = nodes[0];
  for (let i = 1; i < nodes.length; i++) map = mergeCrdtMaps(map, nodes[i]);
  return map;
};

const groupPart = (group, born, node) => {
  const nodes = group.parts.get(born);
  if (nodes === undefined) group.parts.set(born, [node]);
  else nodes.push(node);
};

// A plain node joins the part it came from; a generation brings its own
// deletion and parts
const groupNode = (group, born, node) => {
  if (!isGen(node)) return void groupPart(group, born, node);
  const { removed, parts } = node.$gen;
  if (isLater(removed, group.removed)) group.removed = removed;
  const borns = Object.keys(parts);
  for (let i = 0; i < borns.length; i++) {
    groupPart(group, borns[i], parts[borns[i]]);
  }
};

// Leaves of several parts join; maps join key by key, each plain node
// lifted into the part it came from: a deletion in one part then retires
// only the content of another that is older than the deletion. Each node
// is grouped once and each group joined once, so the view stays linear
const combineParts = (parts, borns) => {
  const contents = borns.map((born) => parts[born]);
  const leaves = contents.filter((content) => !isMapNode(content));
  if (leaves.length > 0) return joinLeaves(leaves);
  const groups = new Map();
  for (let i = 0; i < borns.length; i++) {
    const born = borns[i];
    const map = contents[i];
    const keys = Object.keys(map);
    for (let j = 0; j < keys.length; j++) {
      const key = keys[j];
      let group = groups.get(key);
      if (group === undefined) {
        group = { removed: null, parts: new Map() };
        groups.set(key, group);
      }
      groupNode(group, born, map[key]);
    }
  }
  const result = {};
  for (const [key, group] of groups) {
    const kept = {};
    for (const [born, nodes] of group.parts) {
      if (isBornAfter(born, group.removed)) kept[born] = nodes;
    }
    const { removed, parts } = boundGen(group.removed, kept);
    const joined = {};
    const borns = Object.keys(parts);
    for (let i = 0; i < borns.length; i++) {
      joined[borns[i]] = joinContents(parts[borns[i]]);
    }
    result[key] = { $gen: { removed, parts: joined } };
  }
  return result;
};

// What a generation shows: null when every part is retired
const genContent = (node) => {
  const { parts } = node.$gen;
  const borns = Object.keys(parts);
  if (borns.length === 0) return null;
  if (borns.length === 1) return parts[borns[0]];
  return combineParts(parts, borns);
};

// The node a reader sees: null for an absent or retired one
const viewOf = (node) => {
  if (node === undefined) return null;
  return isGen(node) ? genContent(node) : node;
};

const materialize = (state) => {
  if (isGen(state)) {
    const content = genContent(state);
    return content === null ? undefined : materialize(content);
  }
  const tag = crdtTag(state);
  if (tag !== '') return LEAF_OPS[tag].materialize(state[tag]);
  if (!isPlainObject(state)) return state;
  const result = {};
  const keys = Object.keys(state);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    const node = state[key];
    const value = materialize(node);
    if (value !== undefined) result[key] = value;
  }
  return result;
};

const latestTime = (state) => {
  if (isGen(state)) {
    const { removed, parts } = state.$gen;
    let latest = removed === null ? 0 : removed.time;
    const borns = Object.keys(parts);
    for (let i = 0; i < borns.length; i++) {
      const born = borns[i];
      const bornTime = parseStampKey(born).time;
      const time = Math.max(bornTime, latestTime(parts[born]));
      if (time > latest) latest = time;
    }
    return latest;
  }
  const tag = crdtTag(state);
  if (tag !== '') return LEAF_OPS[tag].latest(state[tag]);
  if (!isPlainObject(state)) return 0;
  let latest = 0;
  const keys = Object.keys(state);
  for (let i = 0; i < keys.length; i++) {
    const time = latestTime(state[keys[i]]);
    if (time > latest) latest = time;
  }
  return latest;
};

const kindOf = (node) => {
  const view = viewOf(node);
  const tag = crdtTag(view);
  if (tag !== '') return TAG_KINDS[tag];
  return isPlainObject(view) ? 'map' : undefined;
};

const checkCrdtStamp = (stamp) => {
  const isStamp = isPlainObject(stamp) && isNatural(stamp.time);
  if (!isStamp || !isReplica(stamp.replica)) {
    throw new TypeError('Invalid CRDT stamp');
  }
};

const checkCrdtPath = (path) => {
  if (!Array.isArray(path) || path.length > CRDT_MAX_DEPTH) {
    throw new TypeError('CRDT path must be an array');
  }
  for (let i = 0; i < path.length; i++) {
    if (!isCrdtField(path[i])) {
      throw new TypeError(`Invalid CRDT field name at ${i}`);
    }
  }
};

const checkCrdtValues = (values) => {
  if (!Array.isArray(values) || !isJson(values)) {
    throw new TypeError('CRDT values must be a JSON array');
  }
};

// The node a reader sees at the path, null when there is none
const crdtNodeAt = (state, path) => {
  let node = state ?? {};
  for (let i = 0; i < path.length; i++) {
    if (!isMapNode(node)) throw new TypeError('CRDT path crosses a leaf');
    node = viewOf(crdtField(node, path[i]));
    if (node === null) break;
  }
  return node;
};

const bodyOf = (node, tag) => {
  if (node === null) return null;
  if (crdtTag(node) !== tag) throw new TypeError('CRDT field kind mismatch');
  return node[tag];
};

const crdtBodyAt = (state, path, tag) => bodyOf(crdtNodeAt(state, path), tag);

const removalOf = (node, stamp) => {
  if (node === undefined) return null;
  const removed = { time: stamp.time, replica: stamp.replica };
  return { $gen: { removed, parts: {} } };
};

// An edit goes into every part on its path, each a generation the writer
// saw; where none is left it starts one at its own stamp. A write is null
// for a deletion, else a function of the node it lands on
const routeWrite = (node, path, index, write, stamp) => {
  const isEnd = index === path.length;
  if (isEnd && write === null) return removalOf(node, stamp);
  if (isGen(node)) {
    const { parts } = node.$gen;
    const known = Object.keys(parts);
    const borns = known.length > 0 ? known : [stampKey(stamp)];
    const delta = {};
    let isChanged = false;
    for (let i = 0; i < borns.length; i++) {
      const born = borns[i];
      const part = crdtField(parts, born);
      const change = routeWrite(part, path, index, write, stamp);
      if (change === null) continue;
      delta[born] = change;
      isChanged = true;
    }
    return isChanged ? { $gen: { removed: null, parts: delta } } : null;
  }
  if (isEnd) return write(node);
  if (node !== undefined && !isMapNode(node)) {
    throw new TypeError('CRDT path crosses a leaf');
  }
  const key = path[index];
  const child = node === undefined ? undefined : crdtField(node, key);
  const delta = routeWrite(child, path, index + 1, write, stamp);
  return delta === null ? null : { [key]: delta };
};

// A write nests as deep as the state it lands in, so a delta within the
// limit keeps the joined state within it
const isWithinNesting = (map, depth) => {
  if (depth > CRDT_MAX_NESTING) return false;
  const isNodeWithin = (node, level) => {
    if (isMapNode(node)) return isWithinNesting(node, level);
    if (!isGen(node)) return isJson(node, STATE_LEVEL + level);
    const { parts } = node.$gen;
    const borns = Object.keys(parts);
    for (let i = 0; i < borns.length; i++) {
      if (!isNodeWithin(parts[borns[i]], level + GEN_LEVELS)) return false;
    }
    return true;
  };
  const keys = Object.keys(map);
  for (let i = 0; i < keys.length; i++) {
    if (!isNodeWithin(map[keys[i]], depth + 1)) return false;
  }
  return true;
};

const checkNesting = (delta) => {
  if (!isWithinNesting(delta, 0)) throw new TypeError('CRDT state too deep');
  return delta;
};

const routeAt = (state, path, write, stamp) => {
  const delta = routeWrite(state ?? {}, path, 0, write, stamp) ?? {};
  return checkNesting(delta);
};

const constantWrite = (leaf) => (leaf === null ? null : () => leaf);

const createDots = (stamp) => {
  let seq = 0;
  return () => createDot(stamp.time, seq++, stamp.replica);
};

// Map text -> value copied from that text, keys in canonical order
const uniqueCrdtValues = (values) => {
  const texts = Array.from(new Set(values.map(canonical))).sort();
  return new Map(texts.map((text) => [text, JSON.parse(text)]));
};

const changeLww = (body, value, context) => {
  if (!isJson(value)) throw new TypeError('LWW value must be JSON');
  const text = canonical(value);
  if (body !== null && canonical(body.value) === text) return null;
  const { time, replica } = context.stamp;
  return { $lww: { value: JSON.parse(text), time, replica } };
};

const counterDelta = (body, amount, replica) => {
  if (amount === 0) return null;
  const side = amount < 0 ? 'dec' : 'inc';
  const counts = body === null ? {} : body[side];
  const current = crdtField(counts, replica) ?? 0;
  const count = current + Math.abs(amount);
  if (!Number.isSafeInteger(count)) throw new RangeError('Counter overflow');
  const counter = { inc: {}, dec: {} };
  counter[side] = { [replica]: count };
  return { $counter: counter };
};

const counterBodyOf = (node) =>
  crdtTag(node) === '$counter' ? node.$counter : null;

// Each part keeps its own counts, so a write raises the counts of the part
// it lands on: joined parts then never count an increment twice
const counterWrite = (amount, replica) => (node) =>
  counterDelta(counterBodyOf(node), amount, replica);

const changeCounter = (body, value, context) => {
  if (!Number.isSafeInteger(value)) {
    throw new TypeError('Counter value must be a safe integer');
  }
  const current = body === null ? 0 : counterValue(body);
  const amount = value - current;
  if (amount === 0) {
    const empty = { $counter: { inc: {}, dec: {} } };
    return body === null ? constantWrite(empty) : null;
  }
  if (amount < 0 && context.kind === 'g-counter') {
    throw new RangeError('G-Counter cannot decrease');
  }
  return counterWrite(amount, context.stamp.replica);
};

const setLeaf = (tag, body, adds, removes, nextDot) => {
  if (adds.size === 0 && removes.length === 0) return null;
  if (tag === '$gset') return { $gset: Array.from(adds.values()) };
  const added = {};
  if (tag === '$orset') {
    for (const value of adds.values()) added[nextDot()] = value;
    return { $orset: { adds: added, removes: removes.toSorted() } };
  }
  const removed = body === null || adds.size === 0 ? null : rwsetRemoved(body);
  for (const [text, value] of adds) {
    const covers = (removed?.get(text) ?? []).toSorted();
    added[nextDot()] = { value, covers };
  }
  const removing = {};
  for (let i = 0; i < removes.length; i++) {
    removing[nextDot()] = removes[i];
  }
  return { $rwset: { adds: added, removes: removing } };
};

// Removal targets for observed-remove sets are the visible add dots, for
// remove-wins sets they are the values themselves
const removalsOf = (tag, entries) => {
  const removes = [];
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (tag === '$rwset') {
      removes.push(entry.value);
      continue;
    }
    for (let j = 0; j < entry.dots.length; j++) removes.push(entry.dots[j]);
  }
  return removes;
};

const changeSet = (body, values, context) => {
  const { tag } = context;
  checkCrdtValues(values);
  const target = uniqueCrdtValues(values);
  const visible = body === null ? new Map() : setVisible(tag, body);
  const adds = new Map();
  for (const [text, value] of target) {
    if (!visible.has(text)) adds.set(text, value);
  }
  const leaving = [];
  for (const [text, entry] of visible) {
    if (!target.has(text)) leaving.push(entry);
  }
  if (tag === '$gset' && leaving.length > 0) {
    throw new RangeError('G-Set values cannot be removed');
  }
  if (body === null && target.size === 0) {
    if (tag === '$gset') return { $gset: [] };
    return { [tag]: { adds: {}, removes: tag === '$orset' ? [] : {} } };
  }
  const removes = removalsOf(tag, leaving);
  return setLeaf(tag, body, adds, removes, context.nextDot);
};

const changeMv = (body, values, context) => {
  checkCrdtValues(values);
  const target = uniqueCrdtValues(values);
  const visible =
    body === null ? new Map() : visibleUnremoved(body.values, body.removes);
  let isSame = target.size === visible.size;
  for (const text of target.keys()) {
    if (!visible.has(text)) isSame = false;
  }
  if (isSame && body !== null) return null;
  const removes = removalsOf('$mv', Array.from(visible.values())).sort();
  const added = {};
  for (const value of target.values()) added[context.nextDot()] = value;
  return { $mv: { values: added, removes } };
};

// Inserted items chain after the anchor, each parsed from its canonical text
const rgaItems = (anchor, texts, nextDot) => {
  const items = {};
  let after = anchor;
  for (let i = 0; i < texts.length; i++) {
    const id = nextDot();
    items[id] = { value: JSON.parse(texts[i]), after };
    after = id;
  }
  return items;
};

const changeRga = (body, values, context) => {
  checkCrdtValues(values);
  if (body === null && !values.length) {
    return { $rga: { items: {}, removes: [] } };
  }
  const sequence = body === null ? [] : rgaSequence(body);
  const before = sequence.map((entry) => canonical(entry.value));
  const after = values.map((value) => canonical(value));
  const limit = Math.min(before.length, after.length);
  let prefix = 0;
  while (prefix < limit && before[prefix] === after[prefix]) prefix++;
  let suffix = 0;
  while (suffix < limit - prefix) {
    const left = before[before.length - 1 - suffix];
    const right = after[after.length - 1 - suffix];
    if (left !== right) break;
    suffix++;
  }
  const removed = sequence.slice(prefix, sequence.length - suffix);
  const inserted = after.slice(prefix, after.length - suffix);
  if (removed.length === 0 && inserted.length === 0) return null;
  const anchor = prefix > 0 ? sequence[prefix - 1].id : null;
  const items = rgaItems(anchor, inserted, context.nextDot);
  const removes = removed.map((entry) => entry.id).sort();
  return { $rga: { items, removes } };
};

const writeOf = (changeLeaf) => (body, value, context) =>
  constantWrite(changeLeaf(body, value, context));

// Each kind's change gives null or a write for routeWrite
const LEAF_WRITES = {
  lww: writeOf(changeLww),
  counter: changeCounter,
  'g-counter': changeCounter,
  'g-set': writeOf(changeSet),
  'or-set': writeOf(changeSet),
  'rw-set': writeOf(changeSet),
  mv: writeOf(changeMv),
  rga: writeOf(changeRga),
};

const createEmptyMap = () => ({});

// Each field changes on its own path; their deltas join into one
const changeMap = (state, path, map, value, stamp, changeField) => {
  if (!isPlainObject(value) || !isJson(value)) {
    throw new TypeError('Map value must be a JSON object');
  }
  if (map !== null && !isMapNode(map)) {
    throw new TypeError('CRDT field kind mismatch');
  }
  const before = map ?? {};
  const isCreated = map === null;
  let delta = isCreated ? routeAt(state, path, createEmptyMap, stamp) : {};
  const keys = new Set(Object.keys(before).concat(Object.keys(value)));
  for (const key of keys) {
    if (!isCrdtField(key)) throw new TypeError('Invalid map field');
    const next = crdtField(value, key);
    const previous = crdtField(before, key);
    const kind = kindOf(previous) ?? (isPlainObject(next) ? 'map' : 'lww');
    const field = path.concat(key);
    delta = merge(delta, changeField(state, field, kind, next, stamp));
  }
  return delta;
};

const createCrdtContext = (kind, stamp) => {
  checkCrdtStamp(stamp);
  const tag = KIND_TAGS[kind] ?? '';
  const nextDot = createDots(stamp);
  return { kind, tag, stamp, nextDot };
};

const change = (state, path, kind, value, stamp) => {
  checkCrdtPath(path);
  if (!KINDS.includes(kind)) throw new TypeError(`Unknown CRDT kind ${kind}`);
  const context = createCrdtContext(kind, stamp);
  const node = crdtNodeAt(state, path);
  if (value === undefined) {
    if (node === null) return {};
    return routeAt(state, path, null, stamp);
  }
  if (kind === 'map') {
    return changeMap(state, path, node, value, stamp, change);
  }
  const body = bodyOf(node, context.tag);
  const write = LEAF_WRITES[kind](body, value, context);
  return write === null ? {} : routeAt(state, path, write, stamp);
};

const checkSetKind = (kind) => {
  if (!SET_KINDS.includes(kind)) {
    throw new TypeError(`Unknown CRDT kind ${kind}`);
  }
};

const setAdd = (state, path, kind, values, stamp) => {
  checkCrdtPath(path);
  checkSetKind(kind);
  const { tag, nextDot } = createCrdtContext(kind, stamp);
  const body = crdtBodyAt(state, path, tag);
  checkCrdtValues(values);
  const adds = uniqueCrdtValues(values);
  // Removable sets record a fresh add even if the value is already visible.
  if (tag === '$gset' && body !== null) {
    for (const value of body) adds.delete(canonical(value));
  }
  const leaf = setLeaf(tag, body, adds, [], nextDot);
  return leaf === null ? {} : routeAt(state, path, () => leaf, stamp);
};

const setRemove = (state, path, kind, values, stamp) => {
  checkCrdtPath(path);
  checkSetKind(kind);
  if (kind === 'g-set') throw new RangeError('G-Set values cannot be removed');
  const { tag, nextDot } = createCrdtContext(kind, stamp);
  const body = crdtBodyAt(state, path, tag);
  checkCrdtValues(values);
  const target = uniqueCrdtValues(values);
  // Remove-wins sets record removals even for values not currently visible.
  let removes;
  if (tag === '$rwset') {
    removes = [...target.values()];
  } else {
    const leaving = [];
    if (body !== null) {
      for (const [text, entry] of setVisible(tag, body)) {
        if (target.has(text)) leaving.push(entry);
      }
    }
    removes = removalsOf(tag, leaving);
  }
  const leaf = setLeaf(tag, body, new Map(), removes, nextDot);
  return leaf === null ? {} : routeAt(state, path, () => leaf, stamp);
};

const rgaInsert = (state, path, index, values, stamp) => {
  checkCrdtPath(path);
  checkCrdtValues(values);
  const { nextDot } = createCrdtContext('rga', stamp);
  const body = crdtBodyAt(state, path, '$rga');
  const sequence = body === null ? [] : rgaSequence(body);
  if (!Number.isSafeInteger(index) || index < 0 || index > sequence.length) {
    throw new RangeError('RGA index out of range');
  }
  if (values.length === 0) return {};
  const anchor = index > 0 ? sequence[index - 1].id : null;
  const items = rgaItems(anchor, values.map(canonical), nextDot);
  const leaf = { $rga: { items, removes: [] } };
  return routeAt(state, path, () => leaf, stamp);
};

// A mutable record state is { fields }: a generation whose parts are the
// record's creations. A creation starts a part at its own stamp, a deletion
// raises the removal stamp, and an edit lands in the parts its writer saw,
// so a creation and a deletion compete by stamp and an edit dies with the
// creations it saw
const emptyMutable = () => ({});

const isPresent = (state) => {
  const { fields } = state;
  return isGen(fields) && Object.keys(fields.$gen.parts).length > 0;
};

// Live data of a mutable record state, null when deleted or never written
const mutableData = (state) =>
  isPresent(state) ? materialize(state.fields) : null;

const createMutable = (fields, stamp) => {
  checkCrdtStamp(stamp);
  const parts = { [stampKey(stamp)]: fields };
  return checkNesting({ fields: { $gen: { removed: null, parts } } });
};

const deleteMutable = (stamp) => {
  checkCrdtStamp(stamp);
  const removed = { time: stamp.time, replica: stamp.replica };
  return { fields: { $gen: { removed, parts: {} } } };
};

// A fields delta built outside the record joins the creations it sees
const joinMutable = (state, fields, stamp) => {
  if (!isPresent(state)) return createMutable(fields, stamp);
  return routeAt(state, ['fields'], () => fields, stamp);
};

const assign = (fields, stamp) => {
  checkCrdtStamp(stamp);
  const { time, replica } = stamp;
  const delta = {};
  const keys = Object.keys(fields);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    const field = fields[key];
    if (field === undefined) continue;
    if (!isCrdtField(key)) throw new TypeError('Invalid field name');
    const value = copyJson(field);
    delta[key] = { $lww: { value, time, replica } };
  }
  return delta;
};

// Each replica raises only its own entry: a delta carries the new total
// for this replica, so it can be merged many times and in any order
const increment = (state, path, amount, stamp) => {
  checkCrdtPath(path);
  if (!Number.isSafeInteger(amount)) {
    throw new TypeError('Counter amount must be a safe integer');
  }
  checkCrdtStamp(stamp);
  crdtBodyAt(state, path, '$counter');
  if (amount === 0) return {};
  const write = counterWrite(amount, stamp.replica);
  return routeAt(state, path, write, stamp);
};

const leafTag = (node) => {
  const keys = Object.keys(node);
  const tag = keys.length === 1 ? keys[0] : '';
  return Object.hasOwn(TAG_KINDS, tag) ? tag : '';
};

const isStamp = (value) => {
  const isShaped = hasExactKeys(value, ['time', 'replica']);
  return isShaped && isNatural(value.time) && isReplica(value.replica);
};

const isStampKey = (key) => {
  const match = STAMP_KEY.exec(key);
  if (match === null) return false;
  return Number.isSafeInteger(Number(match[1])) && isReplica(match[2]);
};

// A generation is kept normalized: no part as old as its deletion, and
// never empty, so equal joins keep equal bytes
const isGenBody = (body, isPart) => {
  if (!hasExactKeys(body, ['removed', 'parts'])) return false;
  const { removed, parts } = body;
  if (removed !== null && !isStamp(removed)) return false;
  if (!isPlainObject(parts)) return false;
  const borns = Object.keys(parts);
  if (removed === null && borns.length === 0) return false;
  if (borns.length > MAX_GEN_PARTS) return false;
  for (let i = 0; i < borns.length; i++) {
    const born = borns[i];
    if (!isStampKey(born) || !isBornAfter(born, removed)) return false;
    if (!isPart(parts[born])) return false;
  }
  return true;
};

const isCrdtMap = (map, depth) => {
  if (!isPlainObject(map) || depth > CRDT_MAX_NESTING) return false;
  const isNodeAt = (node, level) => {
    const tag = leafTag(node);
    if (tag) return LEAF_OPS[tag].isBody(node[tag], STATE_LEVEL + level + 1);
    return isCrdtMap(node, level);
  };
  const partLevel = depth + 1 + GEN_LEVELS;
  const isPart = (node) => isPlainObject(node) && isNodeAt(node, partLevel);
  const keys = Object.keys(map);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    const node = map[key];
    if (!isCrdtField(key) || !isPlainObject(node)) return false;
    const isValid = isGen(node)
      ? hasExactKeys(node, [GEN_TAG]) && isGenBody(node.$gen, isPart)
      : isNodeAt(node, depth + 1);
    if (!isValid) return false;
  }
  return true;
};

// Deltas and states share one format: maps of tagged leaves; anything
// malformed is rejected before it reaches a join
const isDelta = (delta) => isCrdtMap(delta, 0);

// A mutable record holds only its generation of field maps
const isMutableDelta = (delta) => {
  if (!isDelta(delta)) return false;
  const keys = Object.keys(delta);
  if (keys.length === 0) return true;
  if (keys.length > 1 || keys[0] !== 'fields') return false;
  const { fields } = delta;
  if (!isGen(fields)) return false;
  const { parts } = fields.$gen;
  const borns = Object.keys(parts);
  for (let i = 0; i < borns.length; i++) {
    if (!isMapNode(parts[borns[i]])) return false;
  }
  return true;
};

// revisions.js

const REVISION_DOMAIN = 'gs:revision:1';
const VERSION_DOMAIN = 'gs:version:1';
const VERSION_STATE_DOMAIN = 'gs:version:state:1';
const REVISION_NODE_KEYS = ['parents', 'kind', 'schema', 'depth', 'data'];
const VERSION_NODE_KEYS = REVISION_NODE_KEYS.concat(['clock', 'digest']);
const CLOCK_KEYS = ['dot', 'seen'];
const CLOCK_REPLICAS = 256;
const CLOCK_INTERVALS = 64;
// The dots of one replica in a clock: closed intervals of counters `[[s, e],
// ...]`, ascending, apart by at least one counter. A gap costs one interval,
// not one entry per later dot; a replica without dots has no entry
const NO_DOTS = [];
const REVISION_MAX_PARENTS = 16;
const REVISION_DEFAULTS = {
  maxDepth: 16,
  maxDeltaBytes: 262144,
  snapshotFactor: 1.5,
  maxSearch: 1024,
};
const REVISION_ABSENT = Symbol('absent');
const REVISION_CACHE = 256;
const REVISION_FRONTIER = 4096;
const REVISION_BLOCK = 4096;
// Merge base search marks: reached from left, from right, below a common
const REVISION_LEFT = 1;
const REVISION_RIGHT = 2;
const REVISION_BOTH = 3;
const REVISION_STALE = 7;

const historyChanged = () =>
  codedError('ECONFLICT', 'Revision history changed');

const revisionBytes = (value) => canonicalBytes(value).length;

// A keyframe snapshot cuts its history: its single parent may be compacted
const isKeyframe = (node) =>
  node.kind === 'snapshot' && node.parents.length === 1;

const revisionLimits = (config) => {
  const limits = { ...REVISION_DEFAULTS, ...config };
  const { maxDepth, maxDeltaBytes, snapshotFactor, maxSearch } = limits;
  const isSizes = isNatural(maxDepth) && isNatural(maxDeltaBytes);
  const isFactor = Number.isFinite(snapshotFactor) && snapshotFactor > 0;
  const isSearch = Number.isSafeInteger(maxSearch) && maxSearch >= 2;
  if (!isSizes || !isFactor || !isSearch) {
    throw new RangeError('Invalid revision limits');
  }
  return limits;
};

const revisionId = (identity, node) => {
  const { id, entity, scope } = identity;
  return digest(REVISION_DOMAIN, [id, entity, scope, node]);
};

const isRevisionState = (state) => {
  if (!isPlainObject(state) || typeof state.present !== 'boolean') {
    return false;
  }
  const size = Object.keys(state).length;
  if (!state.present) return size === 1;
  return size === 2 && Object.hasOwn(state, 'value') && isJson(state.value);
};

const isRevisionKey = (key) =>
  typeof key === 'string' && isJson(key) && !RESERVED_KEYS.includes(key);

const isRevisionOp = (op) => {
  const isShaped = Array.isArray(op) && (op.length === 1 || op.length === 2);
  if (!isShaped || !Array.isArray(op[0])) return false;
  const path = op[0];
  if (path.length > 64) return false;
  for (let i = 0; i < path.length; i++) {
    if (!isRevisionKey(path[i])) return false;
  }
  if (op.length === 1) return path.length > 0;
  return isJson(op[1]);
};

const isSortedHashes = (list) => isSortedDigests(list, REVISION_MAX_PARENTS);

const isSchemaVersion = (schema) => schema === null || isNatural(schema);

// Depth is one above the deepest parent, so a parent is always shallower
const hasRevisionShape = (node) =>
  isSortedHashes(node.parents) &&
  isSchemaVersion(node.schema) &&
  isNatural(node.depth) &&
  (node.depth === 0) === (node.parents.length === 0);

const hasRevisionData = (node) => {
  if (node.kind === 'snapshot') return isRevisionState(node.data);
  const isDelta = node.kind === 'delta' && node.parents.length === 1;
  return isDelta && Array.isArray(node.data) && node.data.every(isRevisionOp);
};

const isRevisionNode = (node) =>
  hasExactKeys(node, REVISION_NODE_KEYS) &&
  hasRevisionShape(node) &&
  hasRevisionData(node);

const validateNode = async (hash, node, identity) => {
  if (!isDigest(hash)) throw new TypeError('Invalid revision hash');
  if (!isRevisionNode(node)) throw new TypeError('Invalid revision node');
  const expected = await revisionId(identity, node);
  if (expected !== hash) throw new TypeError('Revision digest mismatch');
};

const dotsOf = (seen, replica) =>
  Object.hasOwn(seen, replica) ? seen[replica] : NO_DOTS;

const isInterval = (interval) =>
  Array.isArray(interval) &&
  interval.length === 2 &&
  Number.isSafeInteger(interval[0]) &&
  Number.isSafeInteger(interval[1]) &&
  interval[0] >= 1 &&
  interval[0] <= interval[1];

// Normalized: ascending intervals, neither overlapping nor adjacent
const isDotEntry = (entry) => {
  if (!Array.isArray(entry)) return false;
  const isSized = entry.length >= 1 && entry.length <= CLOCK_INTERVALS;
  if (!isSized) return false;
  let previous = -1;
  for (let i = 0; i < entry.length; i++) {
    const interval = entry[i];
    if (!isInterval(interval) || interval[0] <= previous + 1) return false;
    previous = interval[1];
  }
  return true;
};

const isClockSeen = (seen) => {
  if (!isPlainObject(seen)) return false;
  const replicas = Object.keys(seen);
  const isSized = replicas.length > 0 && replicas.length <= CLOCK_REPLICAS;
  if (!isSized) return false;
  for (let i = 0; i < replicas.length; i++) {
    const replica = replicas[i];
    if (!isUuid(replica) || !isDotEntry(seen[replica])) return false;
  }
  return true;
};

const clockHas = (seen, dot) => {
  const entry = dotsOf(seen, dot[0]);
  const counter = dot[1];
  for (let i = 0; i < entry.length; i++) {
    const [start, end] = entry[i];
    if (counter < start) return false;
    if (counter <= end) return true;
  }
  return false;
};

const isVersionDot = (dot) =>
  Array.isArray(dot) &&
  dot.length === 2 &&
  isUuid(dot[0]) &&
  Number.isSafeInteger(dot[1]) &&
  dot[1] >= 1;

const isVersionClock = (clock) => {
  if (!hasExactKeys(clock, CLOCK_KEYS) || !isClockSeen(clock.seen)) {
    return false;
  }
  const { dot, seen } = clock;
  return dot === null || (isVersionDot(dot) && clockHas(seen, dot));
};

// Every interval of `mine` lies in one of `theirs`: normalized intervals
// are apart, so a run of counters never spans two of them
const entrySubset = (mine, theirs) => {
  let j = 0;
  for (let i = 0; i < mine.length; i++) {
    const [start, end] = mine[i];
    while (j < theirs.length && theirs[j][1] < start) j++;
    if (j === theirs.length) return false;
    if (theirs[j][0] > start || theirs[j][1] < end) return false;
  }
  return true;
};

// Every dot of `a` is in `b`
const clockSubset = (a, b) => {
  const replicas = Object.keys(a);
  for (let i = 0; i < replicas.length; i++) {
    const replica = replicas[i];
    if (!entrySubset(a[replica], dotsOf(b, replica))) return false;
  }
  return true;
};

// Encodings are normalized, so equal dot sets have equal text
const sameClock = (a, b) => canonical(a) === canonical(b);

const clockBefore = (a, b) => clockSubset(a, b) && !clockSubset(b, a);

// Sorts the intervals and joins overlapping and adjacent ones
const dotEntry = (intervals) => {
  if (intervals.length === 0) return null;
  const sorted = intervals.toSorted((x, y) => x[0] - y[0]);
  const entry = [sorted[0].slice()];
  for (let i = 1; i < sorted.length; i++) {
    const [start, end] = sorted[i];
    const last = entry[entry.length - 1];
    if (start <= last[1] + 1) last[1] = Math.max(last[1], end);
    else entry.push([start, end]);
  }
  return entry;
};

const singleDot = (dot) => ({ [dot[0]]: [[dot[1], dot[1]]] });

const setEntry = (seen, replica, entry) => {
  if (entry !== null) seen[replica] = entry;
};

const joinClocks = (...clocks) => {
  const intervals = new Map();
  for (let i = 0; i < clocks.length; i++) {
    const seen = clocks[i];
    const replicas = Object.keys(seen);
    for (let j = 0; j < replicas.length; j++) {
      const replica = replicas[j];
      const known = intervals.get(replica) ?? [];
      intervals.set(replica, known.concat(seen[replica]));
    }
  }
  const result = {};
  const replicas = Array.from(intervals.keys()).sort();
  for (let i = 0; i < replicas.length; i++) {
    const replica = replicas[i];
    setEntry(result, replica, dotEntry(intervals.get(replica)));
  }
  return result;
};

// The common counters of two normalized entries, by one pass over both
const meetEntries = (left, right) => {
  const common = [];
  let i = 0;
  let j = 0;
  while (i < left.length && j < right.length) {
    const start = Math.max(left[i][0], right[j][0]);
    const end = Math.min(left[i][1], right[j][1]);
    if (start <= end) common.push([start, end]);
    if (left[i][1] < right[j][1]) i++;
    else j++;
  }
  return dotEntry(common);
};

const meetClocks = (a, b) => {
  const result = {};
  const replicas = Object.keys(a).sort();
  for (let i = 0; i < replicas.length; i++) {
    const replica = replicas[i];
    if (!Object.hasOwn(b, replica)) continue;
    setEntry(result, replica, meetEntries(a[replica], b[replica]));
  }
  return result;
};

const isEmptyClock = (seen) => Object.keys(seen).length === 0;

// The highest counter of the replica in the clock, 0 without dots
const clockCounter = (seen, replica) => {
  const entry = dotsOf(seen, replica);
  return entry.length === 0 ? 0 : entry[entry.length - 1][1];
};

const checkClockLimit = (seen) => {
  const replicas = Object.keys(seen);
  const isWide = replicas.length > CLOCK_REPLICAS;
  const isLong = (replica) => seen[replica].length > CLOCK_INTERVALS;
  if (isWide || replicas.some(isLong)) {
    throw codedError('ELIMIT', 'Version clock exceeds its limit');
  }
};

// The next dot of `replica`: after every counter it issued for the record,
// the ones the clocks show and the `issued` counter kept beside them
const nextDot = (clocks, replica, issued = 0) => {
  let counter = issued;
  for (let i = 0; i < clocks.length; i++) {
    counter = Math.max(counter, clockCounter(clocks[i], replica));
  }
  if (counter >= Number.MAX_SAFE_INTEGER) {
    throw codedError('ELIMIT', 'Version clock exceeds its limit');
  }
  return [replica, counter + 1];
};

const nextClock = (parents, heads, replica, issued = 0) => {
  const dot = nextDot(heads, replica, issued);
  const seen = joinClocks(...parents, singleDot(dot));
  checkClockLimit(seen);
  return { dot, seen };
};

const versionDigest = (state) => digest(VERSION_STATE_DOMAIN, state);

const versionId = (identity, schema, clock, state) => {
  const { id, entity, scope } = identity;
  return digest(VERSION_DOMAIN, [id, entity, scope, schema, clock, state]);
};

const isVersionNode = (node) =>
  hasExactKeys(node, VERSION_NODE_KEYS) &&
  hasRevisionShape(node) &&
  hasRevisionData(node) &&
  isVersionClock(node.clock) &&
  isDigest(node.digest);

// A delta version's state is checked when it is rebuilt
const validateVersion = async (hash, node, identity) => {
  if (!isDigest(hash)) throw new TypeError('Invalid revision hash');
  if (!isVersionNode(node)) throw new TypeError('Invalid version node');
  if (node.kind === 'snapshot') {
    const state = await versionDigest(node.data);
    if (state !== node.digest) throw new TypeError('Version state mismatch');
  }
  const { schema, clock } = node;
  const expected = await versionId(identity, schema, clock, node.digest);
  if (expected !== hash) throw new TypeError('Version digest mismatch');
};

// Versions whose clock no other version's clock strictly includes
const maximalVersions = (versions) =>
  versions.filter(
    (version) =>
      !versions.some((other) => clockBefore(version.seen, other.seen)),
  );

const revisionProperty = (object, key) => {
  const isPresent = Object.hasOwn(object, key) && object[key] !== undefined;
  return isPresent ? object[key] : REVISION_ABSENT;
};

const sameRevisionValue = (a, b) => sameJson(a, b, REVISION_ABSENT);

const revisionKeys = (objects) => {
  const keys = new Set();
  for (let i = 0; i < objects.length; i++) {
    const names = Object.keys(objects[i]);
    for (let j = 0; j < names.length; j++) keys.add(names[j]);
  }
  return Array.from(keys).sort();
};

const pushRevisionDiff = (before, after, path, ops) => {
  if (before === after) return;
  const isNested = isPlainObject(before) && isPlainObject(after);
  if (!isNested) {
    if (sameRevisionValue(before, after)) return;
    ops.push(after === REVISION_ABSENT ? [path] : [path, after]);
    return;
  }
  const keys = revisionKeys([before, after]);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    const left = revisionProperty(before, key);
    const right = revisionProperty(after, key);
    pushRevisionDiff(left, right, path.concat(key), ops);
  }
};

// Ops in key order: `[path]` deletes a field, `[path, value]` sets it;
// arrays and scalars are replaced as a whole
const jsonDelta = (base, target) => {
  const ops = [];
  pushRevisionDiff(base, target, [], ops);
  return ops;
};

const omitRevisionKey = (object, key) => {
  const result = {};
  const keys = Object.keys(object);
  for (let i = 0; i < keys.length; i++) {
    const name = keys[i];
    if (name !== key) result[name] = object[name];
  }
  return result;
};

// Copy on write along the path: objects in `owned` were created here and
// may be changed in place, everything else is shared with the inputs
const patchRevision = (node, op, index, owned) => {
  if (!isPlainObject(node)) throw new TypeError('Invalid revision delta path');
  const path = op[0];
  const key = path[index];
  const isLast = index === path.length - 1;
  if (isLast && op.length === 1) {
    if (!Object.hasOwn(node, key)) return node;
    const result = omitRevisionKey(node, key);
    owned.add(result);
    return result;
  }
  if (!isLast && !Object.hasOwn(node, key)) {
    throw new TypeError('Invalid revision delta path');
  }
  const result = owned.has(node) ? node : { ...node };
  owned.add(result);
  result[key] = isLast ? op[1] : patchRevision(node[key], op, index + 1, owned);
  return result;
};

const applyDelta = (base, ops) => {
  const owned = new Set();
  let result = base;
  for (let i = 0; i < ops.length; i++) {
    const op = ops[i];
    const isRoot = op[0].length === 0;
    result = isRoot ? op[1] : patchRevision(result, op, 0, owned);
  }
  return result;
};

// Nodes are content-addressed and immutable: an operation shares its reads
// through a small cache, and `remember` adds the nodes it writes
const memoLoad = (load) => {
  const loaded = new Map();
  const remember = (hash, node) => {
    loaded.delete(hash);
    trimOldest(loaded, REVISION_CACHE - 1);
    loaded.set(hash, node);
    return node;
  };
  const read = (hash) => remember(hash, loaded.get(hash) ?? load(hash));
  read.remember = remember;
  return read;
};

const compareDepth = (a, b) =>
  a.depth - b.depth || (a.hash < b.hash ? -1 : Number(a.hash > b.hash));

const invalidOrder = () => codedError('EPROTOCOL', 'Invalid revision order');

// The compacted parent of a keyframe, which walks do not follow
const cutOf = (node, cuts) =>
  isKeyframe(node) && cuts.has(node.parents[0]) ? node.parents[0] : null;

// Visits a revision graph in descending (depth, hash) order. Parents are
// shallower than children, so each node comes once, after every child the
// walk reaches, and only the queue stays in memory. Flags record where an
// entry was reached from and combine where paths meet
class RevisionWalk {
  constructor(read, cuts = new Set()) {
    this.read = read;
    this.cuts = cuts;
    this.queue = [];
    this.queued = new Map();
    this.counts = new Map();
  }

  get size() {
    return this.queue.length;
  }

  get top() {
    return this.queue[this.queue.length - 1];
  }

  // Queued entries reached with exactly these flags
  count(flags) {
    return this.counts.get(flags) ?? 0;
  }

  #tally(flags, delta) {
    this.counts.set(flags, this.count(flags) + delta);
  }

  #insert(entry) {
    const { queue } = this;
    if (queue.length === REVISION_FRONTIER) {
      throw codedError('ELIMIT', 'Revision frontier exceeds its limit');
    }
    const at = partitionPoint(queue, (item) => compareDepth(item, entry) < 0);
    queue.splice(at, 0, entry);
    this.queued.set(entry.hash, entry);
    this.#tally(entry.flags, 1);
  }

  // Resolves the queued entry, or null for a node that is not stored
  async push(hash, flags = 1) {
    const queued = this.queued.get(hash);
    if (queued) {
      this.#tally(queued.flags, -1);
      queued.flags |= flags;
      this.#tally(queued.flags, 1);
      return queued;
    }
    const node = await this.read(hash);
    if (!node) return null;
    const entry = { depth: node.depth, hash, flags };
    this.#insert(entry);
    return entry;
  }

  // Queues hashes with these flags, returns those that are not stored
  async pushAll(hashes, flags = 1) {
    const missing = [];
    for (const hash of hashes) {
      const entry = await this.push(hash, flags);
      if (entry === null) missing.push(hash);
    }
    return missing;
  }

  pop() {
    const entry = this.queue.pop();
    this.queued.delete(entry.hash);
    this.#tally(entry.flags, -1);
    return entry;
  }

  // Takes the next node and queues its parents, by default with its flags,
  // except a keyframe's cut; `missing` lists the parents that are not stored
  async next(flags = this.top.flags) {
    const entry = this.pop();
    const node = await this.read(entry.hash);
    if (!node) throw historyChanged();
    if (node.depth !== entry.depth) throw invalidOrder();
    const cut = cutOf(node, this.cuts);
    const missing = [];
    let deepest = -1;
    for (const parent of node.parents) {
      if (parent === cut) {
        const base = await this.read(parent);
        if (base && entry.depth !== base.depth + 1) throw invalidOrder();
        continue;
      }
      const queued = await this.push(parent, flags);
      if (!queued) {
        missing.push(parent);
        continue;
      }
      deepest = Math.max(deepest, queued.depth);
      if (node.clock) await this.#checkVersionEdge(node, parent);
    }
    // A compacted keyframe keeps its original depth even without its parent.
    if (
      deepest >= entry.depth ||
      (cut === null && missing.length === 0 && entry.depth !== deepest + 1)
    ) {
      throw invalidOrder();
    }
    return { ...entry, node, missing };
  }

  // A version's local parent is causally before it
  async #checkVersionEdge(node, hash) {
    const parent = await this.read(hash);
    const seen = parent?.clock?.seen;
    if (!seen || !clockBefore(seen, node.clock.seen)) {
      throw codedError('ECORRUPT', 'Version clock does not follow its parent');
    }
  }

  save() {
    return this.queue.map(({ depth, hash, flags }) => [depth, hash, flags]);
  }

  restore(saved) {
    this.queue = [];
    this.queued.clear();
    this.counts.clear();
    for (const [depth, hash, flags] of saved) {
      this.#insert({ depth, hash, flags });
    }
  }
}

// Yields the next `count` steps last first. Each halving adds a pass over
// half the steps and keeps one saved frontier until both halves finish.
async function* replayWalk(walk, step, count) {
  if (count <= REVISION_BLOCK) {
    const steps = [];
    for (let i = 0; i < count; i++) steps.push(await step());
    yield* steps.reverse();
    return;
  }
  const start = walk.save();
  const half = Math.floor(count / 2);
  for (let i = 0; i < half; i++) await step();
  yield* replayWalk(walk, step, count - half);
  walk.restore(start);
  yield* replayWalk(walk, step, half);
}

// Runs a walk until `step` returns null, then yields parents before children.
// Within one block each step runs once. Beyond that, replay takes
// O(n log(1 + n/B)) steps and holds O(B + F log(1 + n/B)) entries for
// n steps, block size B, and maximum frontier F.
async function* reverseWalk(walk, step) {
  const start = walk.save();
  const steps = [];
  let count = 0;
  for (let result = await step(); result !== null; result = await step()) {
    if (count++ < REVISION_BLOCK) steps.push(result);
  }
  if (count <= REVISION_BLOCK) {
    yield* steps.reverse();
    return;
  }
  steps.length = 0;
  walk.restore(start);
  yield* replayWalk(walk, step, count);
}

const loadRevision = async (load, hash) => {
  const node = await load(hash);
  return node ?? null;
};

// Walks delta parents down to a snapshot, at most maxDepth deltas
const readRevisionChain = async (head, load, limits) => {
  let bytes = 0;
  const deltas = [];
  let node = head;
  while (node !== null && node.kind === 'delta') {
    bytes += revisionBytes(node.data);
    if (deltas.length >= limits.maxDepth || bytes > limits.maxDeltaBytes) {
      return { anchor: null, deltas };
    }
    deltas.push(node.data);
    node = await loadRevision(load, node.parents[0]);
  }
  return { anchor: node, deltas, bytes };
};

const replayRevisionChain = (chain) => {
  let state = chain.anchor.data;
  for (let i = chain.deltas.length - 1; i >= 0; i--) {
    state = applyDelta(state, chain.deltas[i]);
  }
  return state;
};

// Adaptive keyframe: a delta only while the chain stays shallow, small
// and cheaper to replay than a fresh snapshot
const keyframeRevision = async (snapshot, parent, load, limits) => {
  const chain = await readRevisionChain(parent, load, limits);
  const depth = chain.deltas.length;
  if (chain.anchor === null || depth + 1 > limits.maxDepth) return snapshot;
  const base = replayRevisionChain(chain);
  const ops = jsonDelta(base, snapshot.data);
  const changeBytes = revisionBytes(ops);
  const snapshotBytes = revisionBytes(snapshot.data);
  const totalBytes = chain.bytes + changeBytes;
  const isInBudget = totalBytes <= limits.maxDeltaBytes;
  const isSmaller = changeBytes < snapshotBytes;
  const isCheaper = totalBytes <= snapshotBytes * limits.snapshotFactor;
  if (!isInBudget || !isSmaller || !isCheaper) return snapshot;
  return { ...snapshot, kind: 'delta', data: ops };
};

const sortRevisionParents = (parents) => {
  if (!Array.isArray(parents)) throw new TypeError('Invalid revision parents');
  const sorted = Array.from(new Set(parents)).sort();
  if (!isSortedHashes(sorted)) throw new TypeError('Invalid revision parents');
  return sorted;
};

const loadRevisionParents = async (parents, load) => {
  const nodes = [];
  for (let i = 0; i < parents.length; i++) {
    const node = await loadRevision(load, parents[i]);
    if (node === null) {
      throw codedError('ENOTFOUND', `Unknown revision parent ${parents[i]}`);
    }
    nodes.push(node);
  }
  return nodes;
};

const checkVersionParents = (nodes, clock) => {
  for (let i = 0; i < nodes.length; i++) {
    const seen = nodes[i].clock?.seen;
    if (!seen || !clockBefore(seen, clock.seen)) {
      throw new TypeError('Version clock must follow its parents');
    }
  }
};

// With a clock, the node is a version: its id hashes the clock and the
// state digest instead of the node
const createRevision = async (
  identity,
  state,
  parents,
  schema,
  load,
  config,
  clock = null,
) => {
  if (!isRevisionState(state)) {
    throw new TypeError('Invalid versioned record state');
  }
  if (!isSchemaVersion(schema)) throw new TypeError('Invalid schema version');
  if (clock !== null && !isVersionClock(clock)) {
    throw new TypeError('Invalid version clock');
  }
  const limits = revisionLimits(config);
  const sorted = sortRevisionParents(parents);
  const nodes = await loadRevisionParents(sorted, load);
  if (clock !== null) checkVersionParents(nodes, clock);
  let depth = 0;
  for (const { depth: below } of nodes) depth = Math.max(depth, below + 1);
  const snapshot = {
    parents: sorted,
    kind: 'snapshot',
    schema,
    depth,
    data: state,
  };
  if (clock !== null) {
    snapshot.clock = clock;
    snapshot.digest = await versionDigest(state);
  }
  const isLinear = sorted.length === 1;
  const node = isLinear
    ? await keyframeRevision(snapshot, nodes[0], load, limits)
    : snapshot;
  const hash =
    clock === null
      ? await revisionId(identity, node)
      : await versionId(identity, schema, clock, snapshot.digest);
  return { hash, node };
};

// Rebuilds a revision from its nearest ancestor with a known state, as for
// a page of nodes sent parents first. The result carries its delta depth
// and bytes, so it can serve as a known base in turn under the same limits
const rebuildRevision = async (hash, load, known, config) => {
  const limits = revisionLimits(config);
  const deltas = [];
  let bytes = 0;
  let current = hash;
  let target = null;
  let base = known.get(current);
  while (!base) {
    const node = await loadRevision(load, current);
    if (node === null) return null;
    target ??= node;
    if (node.kind !== 'delta') {
      base = { state: node.data, depth: 0, bytes: 0 };
      break;
    }
    bytes += revisionBytes(node.data);
    if (deltas.length >= limits.maxDepth || bytes > limits.maxDeltaBytes) {
      throw new RangeError('Revision replay limit exceeded');
    }
    deltas.push(node.data);
    current = node.parents[0];
    base = known.get(current);
  }
  const depth = base.depth + deltas.length;
  const total = base.bytes + bytes;
  if (depth > limits.maxDepth || total > limits.maxDeltaBytes) {
    throw new RangeError('Revision replay limit exceeded');
  }
  let state = base.state;
  for (let i = deltas.length - 1; i >= 0; i--) {
    state = applyDelta(state, deltas[i]);
  }
  if (!isRevisionState(state)) {
    throw new TypeError('Invalid versioned record state');
  }
  if (target?.digest !== undefined && target.kind === 'delta') {
    const expected = await versionDigest(state);
    if (expected !== target.digest) {
      throw codedError('ECORRUPT', 'Version state digest mismatch');
    }
  }
  return { state, depth, bytes: total };
};

const NO_STATES = new Map();

const reconstruct = async (hash, load, config) => {
  const rebuilt = await rebuildRevision(hash, load, NO_STATES, config);
  return rebuilt === null ? null : rebuilt.state;
};

// Rebuilds revisions parent first, keeping the latest states as bases
const replayStates = (read) => {
  const states = new Map();
  return async (hash) => {
    const rebuilt = await rebuildRevision(hash, read, states);
    if (!rebuilt) throw historyChanged();
    if (!states.has(hash)) {
      trimOldest(states, REVISION_DEFAULTS.maxDepth - 1);
      states.set(hash, rebuilt);
    }
    return rebuilt;
  };
};

const nextHeads = (heads, hash, node) => {
  const result = [hash];
  for (let i = 0; i < heads.length; i++) {
    const head = heads[i];
    const isReplaced = head === hash || node.parents.includes(head);
    if (!isReplaced) result.push(head);
  }
  return result.sort();
};

// history: a walk from the record heads, children first, with the parents
// it could not read. A node is readable when its dependencies are, and the
// heads are the readable nodes that no readable node replaces
const describeGraph = ({ order, missing, cuts }) => {
  const complete = new Set();
  const covered = new Set();
  for (let i = order.length - 1; i >= 0; i--) {
    const node = order[i];
    const cut = cutOf(node, cuts);
    const isReadable = node.parents.every(
      (parent) => parent === cut || complete.has(parent),
    );
    if (!isReadable) continue;
    complete.add(node.hash);
    for (const parent of node.parents) covered.add(parent);
  }
  const ids = order.map(({ hash }) => hash).reverse();
  const isHead = (id) => complete.has(id) && !covered.has(id);
  return {
    heads: ids.filter(isHead).sort(),
    order: ids,
    missing: Array.from(missing).sort(),
    incomplete: complete.size !== ids.length,
  };
};

// Paint-down search in depth order: a node reached from both heads and from
// no common descendant is a lowest common ancestor, and what lies below it
// is stale. The walk ends once only stale nodes are left, so it does not
// scan history below the lowest common ancestors
const findMergeBase = async (left, right, load) => {
  const { maxSearch } = REVISION_DEFAULTS;
  const walk = new RevisionWalk(load);
  await walk.push(left, REVISION_LEFT);
  await walk.push(right, REVISION_RIGHT);
  const lost = new Map();
  const isLive = () =>
    Array.from(lost.values()).some((mark) => mark !== REVISION_STALE);
  const isSettled = () => walk.size === walk.count(REVISION_STALE) && !isLive();
  const commons = [];
  for (let visited = 0; walk.size > 0 && !isSettled(); visited++) {
    if (visited === maxSearch) return { base: null, reason: 'limit' };
    const isCommon = walk.top.flags === REVISION_BOTH;
    const mark = isCommon ? REVISION_STALE : walk.top.flags;
    const { hash, missing } = await walk.next(mark);
    if (isCommon) commons.push(hash);
    for (const parent of missing) lost.set(parent, lost.get(parent) | mark);
  }
  if (isLive()) return { base: null, reason: 'missing' };
  if (commons.length === 0) return { base: null, reason: 'unrelated' };
  if (commons.length > 1) return { base: null, reason: 'ambiguous' };
  return { base: commons[0], reason: '' };
};

// Three-way merge: a side equal to the base yields to the other side;
// objects merge per field, anything else changed on both sides is a
// conflicting path, where `pick` chooses among the three values
const mergeRevisionValue = (
  base,
  left,
  right,
  path,
  conflicts,
  pick = (_base, ours) => ours,
) => {
  if (sameRevisionValue(left, right)) return left;
  if (sameRevisionValue(left, base)) return right;
  if (sameRevisionValue(right, base)) return left;
  const isBaseMergeable = base === REVISION_ABSENT || isPlainObject(base);
  const isMergeable = isPlainObject(left) && isPlainObject(right);
  if (!isBaseMergeable || !isMergeable) {
    conflicts.push(path);
    return pick(base, left, right);
  }
  const common = base === REVISION_ABSENT ? {} : base;
  const keys = revisionKeys([common, left, right]);
  const result = {};
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    const before = revisionProperty(common, key);
    const ours = revisionProperty(left, key);
    const theirs = revisionProperty(right, key);
    const place = path.concat(key);
    const value = mergeRevisionValue(
      before,
      ours,
      theirs,
      place,
      conflicts,
      pick,
    );
    if (value !== REVISION_ABSENT) result[key] = value;
  }
  return result;
};

const mergedSchema = (left, right) => {
  if (left === right || right === null) return left;
  if (left === null) return right;
  return Math.max(left, right);
};

const noMerge = (reason) => ({ conflicts: [[]], reason });

const mergeRevisions = async (identity, left, right, load) => {
  const leftNode = await loadRevision(load, left);
  const rightNode = await loadRevision(load, right);
  if (leftNode === null || rightNode === null) return noMerge('missing');
  if (left === right) return { hash: left, node: leftNode };
  const { base, reason } = await findMergeBase(left, right, load);
  if (base === null) return noMerge(reason);
  if (base === left) return { hash: right, node: rightNode };
  if (base === right) return { hash: left, node: leftNode };
  const ancestor = await reconstruct(base, load);
  const ours = await reconstruct(left, load);
  const theirs = await reconstruct(right, load);
  const isMissing = ancestor === null || ours === null || theirs === null;
  if (isMissing) return noMerge('missing');
  const conflicts = [];
  const state = mergeRevisionValue(ancestor, ours, theirs, [], conflicts);
  if (conflicts.length > 0) return { conflicts, reason: 'conflict' };
  if (!isRevisionState(state)) return noMerge('conflict');
  const schema = mergedSchema(leftNode.schema, rightNode.schema);
  const parents = [left, right];
  return createRevision(identity, state, parents, schema, load);
};

const isVersionBase = (hash, node, pair, meet) => {
  const { dot } = node.clock;
  const isPair = hash === pair[0] || hash === pair[1];
  return !isPair && dot !== null && clockHas(meet, dot);
};

// The maximal stored dotted versions whose dot both heads witnessed, found
// by a walk from the heads that does not descend below a found version.
// Valid only when their clocks join to the meet and their states agree
const findVersionBase = async (pair, meet, load, maxSearch) => {
  const walk = new RevisionWalk(load);
  await walk.pushAll(pair);
  const found = [];
  let joined = {};
  for (let visited = 0; walk.size > 0; visited++) {
    if (clockSubset(meet, joined)) break;
    if (visited === maxSearch) return { base: null, reason: 'limit' };
    const { hash } = walk.top;
    const node = await load(hash);
    if (!node) throw historyChanged();
    if (!isVersionBase(hash, node, pair, meet)) {
      await walk.next();
      continue;
    }
    walk.pop();
    const { seen } = node.clock;
    found.push({ hash, seen, digest: node.digest, schema: node.schema });
    joined = joinClocks(joined, seen);
  }
  if (!sameClock(joined, meet)) return { base: null, reason: 'missing' };
  const bases = maximalVersions(found);
  const first = bases[0];
  const isAgreed = bases.every(
    (base) => base.digest === first.digest && base.schema === first.schema,
  );
  if (!isAgreed) return { base: null, reason: 'ambiguous' };
  return { base: first.hash, reason: '' };
};

// The witnessed base of two versions under the base rule (N4 3.7), for a
// conflict view or a resolution: `{ base, reason }`. A causal successor
// has no base of its own: the pair is not a conflict
const versionMergeBase = async (left, right, load) => {
  const leftNode = await loadRevision(load, left);
  const rightNode = await loadRevision(load, right);
  if (leftNode === null || rightNode === null) {
    return { base: null, reason: 'missing' };
  }
  const meet = meetClocks(leftNode.clock.seen, rightNode.clock.seen);
  if (isEmptyClock(meet)) return { base: null, reason: 'unrelated' };
  const { maxSearch } = REVISION_DEFAULTS;
  return findVersionBase([left, right], meet, load, maxSearch);
};

const rebuiltStates = async (hashes, load, limits) => {
  const states = [];
  for (let i = 0; i < hashes.length; i++) {
    states.push(await reconstruct(hashes[i], load, limits));
  }
  return states;
};

// Merges two versions of a versioned snapshot record (N4 3.7). A causal
// successor wins; equal states reconcile into a version without a dot;
// otherwise a three-way merge over a witnessed, complete base authors a
// version with `dot`, a counter this replica has not issued for the record
const mergeVersions = async (identity, left, right, load, dot, config) => {
  const limits = revisionLimits(config);
  const leftNode = await loadRevision(load, left);
  const rightNode = await loadRevision(load, right);
  if (leftNode === null || rightNode === null) return noMerge('missing');
  if (left === right) return { hash: left, node: leftNode };
  const leftSeen = leftNode.clock.seen;
  const rightSeen = rightNode.clock.seen;
  if (clockBefore(leftSeen, rightSeen)) return { hash: right, node: rightNode };
  if (clockBefore(rightSeen, leftSeen)) return { hash: left, node: leftNode };
  // Equal clocks with different ids: honest clocks never make them
  if (sameClock(leftSeen, rightSeen)) return noMerge('ambiguous');
  const seen = joinClocks(leftSeen, rightSeen);
  const parents = [left, right];
  const schema = mergedSchema(leftNode.schema, rightNode.schema);
  const isSameState =
    leftNode.digest === rightNode.digest &&
    leftNode.schema === rightNode.schema;
  if (isSameState) {
    const state = await reconstruct(left, load, limits);
    if (state === null) return noMerge('missing');
    const clock = { dot: null, seen };
    return createRevision(
      identity,
      state,
      parents,
      schema,
      load,
      limits,
      clock,
    );
  }
  const meet = meetClocks(leftSeen, rightSeen);
  if (isEmptyClock(meet)) return noMerge('unrelated');
  const search = await findVersionBase(parents, meet, load, limits.maxSearch);
  if (search.base === null) return noMerge(search.reason);
  const hashes = [search.base, left, right];
  const states = await rebuiltStates(hashes, load, limits);
  if (states.includes(null)) return noMerge('missing');
  const conflicts = [];
  const state = mergeRevisionValue(
    states[0],
    states[1],
    states[2],
    [],
    conflicts,
  );
  if (conflicts.length > 0) return { conflicts, reason: 'conflict' };
  if (!isRevisionState(state)) return noMerge('conflict');
  const merged = joinClocks(seen, singleDot(dot));
  checkClockLimit(merged);
  const clock = { dot, seen: merged };
  return createRevision(identity, state, parents, schema, load, limits, clock);
};

const checkKnownRevisions = (nodes, hashes) => {
  for (let i = 0; i < hashes.length; i++) {
    if (!nodes.has(hashes[i])) {
      throw codedError('ENOTFOUND', `Unknown revision ${hashes[i]}`);
    }
  }
};

// The same paint-down as findMergeBase, over a history walked children first
const lowestCommon = (order, left, right) => {
  const marks = new Map([
    [left, REVISION_LEFT],
    [right, REVISION_RIGHT],
  ]);
  const bases = [];
  for (const { hash, parents } of order) {
    const mark = marks.get(hash);
    if (!mark) continue;
    if (mark === REVISION_BOTH) bases.push(hash);
    const next = mark === REVISION_BOTH ? REVISION_STALE : mark;
    for (const parent of parents) marks.set(parent, marks.get(parent) | next);
  }
  return bases;
};

// The versions findVersionBase can reach without passing a base, over a
// history walked children first; a superset of the base set is kept
const versionBases = (order, left, right) => {
  const nodes = new Map(order.map((node) => [node.hash, node]));
  const meet = meetClocks(
    nodes.get(left).clock.seen,
    nodes.get(right).clock.seen,
  );
  const pair = [left, right];
  const reached = new Set(pair);
  const bases = [];
  for (const node of order) {
    const { hash } = node;
    if (!reached.has(hash)) continue;
    if (isVersionBase(hash, node, pair, meet)) {
      bases.push(hash);
      continue;
    }
    for (const parent of node.parents) reached.add(parent);
  }
  return bases;
};

// Competing heads keep their merge bases so they stay mergeable
const mergeBases = (order, heads) => {
  const isVersioned = Boolean(order[0]?.clock);
  const basesOf = isVersioned ? versionBases : lowestCommon;
  let bases = [];
  for (let i = 0; i < heads.length; i++) {
    for (let j = i + 1; j < heads.length; j++) {
      bases = bases.concat(basesOf(order, heads[i], heads[j]));
    }
  }
  return bases;
};

// history: as for describeGraph, children first
// Nodes `beyond` the cuts are leftovers no head reaches: never a revision
// to retain, and kept only as merge bases or their descendants
const compactPlan = ({ order, missing, cuts }, heads, retain = []) => {
  const nodes = new Map(order.map((node) => [node.hash, node]));
  const reached = new Map(
    order.filter(({ beyond }) => !beyond).map((node) => [node.hash, node]),
  );
  checkKnownRevisions(reached, heads);
  checkKnownRevisions(reached, retain);
  // Deltas and merges cannot be planned around a dependency that is absent
  if (missing.size > 0) return { remove: [], boundaries: [...cuts].sort() };
  const keep = new Set(retain.concat(mergeBases(order, heads)));
  for (let i = order.length - 1; i >= 0; i--) {
    const { hash, parents } = order[i];
    if (parents.some((parent) => keep.has(parent))) keep.add(hash);
  }
  for (const head of heads) keep.add(head);
  for (const node of order) {
    if (!keep.has(node.hash) || isKeyframe(node)) continue;
    for (const parent of node.parents) {
      if (nodes.has(parent)) keep.add(parent);
    }
  }
  const remove = order.map(({ hash }) => hash).filter((id) => !keep.has(id));
  const boundaries = new Set(cuts);
  for (const id of keep) {
    for (const parent of nodes.get(id).parents) {
      if (!keep.has(parent)) boundaries.add(parent);
    }
  }
  return { remove, boundaries: Array.from(boundaries).sort() };
};

// retention.js

// Editing history kept by a versioned collection (D11.1). `full` keeps every
// revision; `compact` keeps each head's chain to its keyframe; `bounded`
// keeps what is within `bounds`; `state` keeps only the heads
const RETENTION_POLICIES = ['full', 'compact', 'bounded', 'state'];
const BOUNDS_KEYS = ['count', 'age'];

const isBound = (value) =>
  value === undefined || (Number.isSafeInteger(value) && value > 0);

// `count` revision levels and `age` in ms: positive, at least one present
const isRetentionBounds = (bounds) => {
  if (bounds === null || typeof bounds !== 'object') return false;
  if (Array.isArray(bounds)) return false;
  const keys = Object.keys(bounds);
  if (keys.length === 0 || !keys.every((key) => BOUNDS_KEYS.includes(key))) {
    return false;
  }
  return isBound(bounds.count) && isBound(bounds.age);
};

// Nodes within every configured bound: `count` levels below the deepest
// head, and stored within `age` of `now`. An unknown store time is kept
const boundedKeep = (order, heads, bounds, now) => {
  const { count, age } = bounds;
  const headSet = new Set(heads);
  let top = 0;
  for (const node of order) {
    if (headSet.has(node.hash)) top = Math.max(top, node.depth);
  }
  const keep = [];
  for (const node of order) {
    if (node.beyond) continue;
    const isRecent = count === undefined || node.depth > top - count;
    const isYoung =
      age === undefined || node.time === null || node.time >= now - age;
    if (isRecent && isYoung) keep.push(node.hash);
  }
  return keep;
};

// The compaction of one record's history under its policy (D11.1), or null
// when the policy keeps everything. `compactPlan` adds the heads, the merge
// bases of competing heads, descendants of kept nodes and the delta chains
// kept nodes need, so `keep` only ever adds
const retentionPlan = (history, heads, options) => {
  const { policy, bounds = null, keep = [], now = Date.now() } = options;
  if (policy === 'full') return null;
  const policyKeep =
    policy === 'bounded' ? boundedKeep(history.order, heads, bounds, now) : [];
  return compactPlan(history, heads, keep.concat(policyKeep));
};

// Records under `state` are written as snapshots only, so their heads stand
// alone. It configures node creation, never replay: stored deltas written
// under another policy or by another replica replay with default limits
const revisionConfig = (entity) =>
  entity.retention === 'state' ? { maxDepth: 0 } : undefined;

// journal.js

const JOURNAL_FOLDER = 'journal';
const JOURNAL_DOMAIN = 'gs:journal:1';
const SEGMENT_ENTRIES = 64;
const JOURNAL_READ_BATCH = 16;
const PAGE_BYTES = 1024 * 1024;
const JOURNAL_DEFAULTS = {
  journalEntries: 2048,
  journalAgeMs: 7 * 86400000,
  journalBytes: 16 * 1024 * 1024,
};

const segmentOf = (seq) => Math.floor((seq - 1) / SEGMENT_ENTRIES);

const segmentName = (segment) => `changes-${segment}.json`;

// The first entry establishes the segment. The last seals it in place.
// Intermediate writes reuse one file per position across segments. Only
// an entry matching the current epoch and exact sequence can fill a slot.
const tailName = (seq) => `changes-tail-${(seq - 1) % SEGMENT_ENTRIES}.json`;

const segmentNumber = (name) => {
  const match = /^changes-(0|[1-9]\d*)\.json$/.exec(name);
  const segment = match ? Number(match[1]) : -1;
  return Number.isSafeInteger(segment) ? segment : -1;
};

// A segment keeps each entry's canonical and JSON text, so an append
// serializes only its own entry
const entryText = (entry, json) => ({
  canonical: canonicalItem(entry, 2),
  json: json ?? JSON.stringify(entry),
});

const segmentChecksum = (epoch, segment, texts) => {
  const head = canonical([epoch, segment]).slice(0, -1);
  const entries = texts.map((text) => text.canonical).join(',');
  return digestText(JOURNAL_DOMAIN, `${head},[${entries}]]`);
};

// Same bytes as JSON.stringify({ epoch, entries, checksum })
const segmentFile = (epoch, texts, checksum) => {
  const entries = texts.map((text) => text.json).join(',');
  const head = `{"epoch":${JSON.stringify(epoch)},"entries":[`;
  return `${head}${entries}],"checksum":${JSON.stringify(checksum)}}`;
};

const checkJournalOptions = (options) => {
  const { journalEntries, journalAgeMs, journalBytes } = options;
  const isCount = Number.isSafeInteger(journalEntries) && journalEntries > 0;
  const isValid =
    isCount &&
    Number.isSafeInteger(journalAgeMs) &&
    journalAgeMs > 0 &&
    Number.isSafeInteger(journalBytes) &&
    journalBytes > 0;
  if (!isValid) throw new RangeError('Invalid journal configuration');
};

const isJournalEntry = (entry) =>
  isPlainObject(entry) &&
  Number.isSafeInteger(entry.seq) &&
  entry.seq > 0 &&
  isNatural(entry.time) &&
  isRecordId(entry.id) &&
  typeof entry.entity === 'string' &&
  typeof entry.scope === 'string' &&
  typeof entry.strategy === 'string' &&
  typeof entry.kind === 'string' &&
  typeof entry.deleted === 'boolean' &&
  typeof entry.local === 'boolean';

class Journal {
  #files = null;
  #limit = 0;
  #ageMs = 0;
  #maxBytes = 0;
  #items = new Map();
  #lastSegment = [];
  #size = 0;
  #loading = null;
  epoch = '';
  sequence = 0;

  constructor(files, options = {}) {
    const settings = { ...JOURNAL_DEFAULTS, ...options };
    checkJournalOptions(settings);
    this.#files = files;
    this.#limit = settings.journalEntries;
    this.#ageMs = settings.journalAgeMs;
    this.#maxBytes = settings.journalBytes;
  }

  // Storage loads at open and after a reload; readers wait for either
  load(expected) {
    this.#loading ??= this.#load(expected);
    return this.#loading;
  }

  reload(expected) {
    this.#loading = null;
    this.#clear();
    return this.load(expected);
  }

  // First retained sequence, or the next one when nothing is retained
  get #earliest() {
    const first = this.#items.keys().next();
    return first.done ? this.sequence + 1 : first.value;
  }

  // Entries kept: a reader behind by more of them has to start again
  get retained() {
    return this.sequence - this.#earliest + 1;
  }

  #clear() {
    this.#items.clear();
    this.#lastSegment = [];
    this.#size = 0;
  }

  async #readPart(segment, seq = 0) {
    const name = seq ? tailName(seq) : segmentName(segment);
    const part = await readJsonState(this.#files, JOURNAL_FOLDER, name);
    if (part?.epoch !== this.epoch) return null;
    const { entries, checksum } = part;
    if (
      !Array.isArray(entries) ||
      entries.length === 0 ||
      entries.length > SEGMENT_ENTRIES ||
      !entries.every(isJournalEntry)
    ) {
      throw codedError('ECORRUPT', 'Invalid journal entries');
    }
    if (seq) {
      if (segmentOf(entries[0].seq) < segment) return null;
      if (entries.length !== 1 || entries[0].seq !== seq) {
        throw codedError('ECORRUPT', 'Invalid journal tail');
      }
    }
    let texts;
    try {
      texts = entries.map((entry) => entryText(entry));
    } catch (cause) {
      throw codedError('ECORRUPT', 'Invalid journal content', { cause });
    }
    const hash = await segmentChecksum(this.epoch, segment, texts);
    if (checksum !== hash) {
      throw codedError('ECORRUPT', 'Journal checksum mismatch');
    }
    return { entries, texts };
  }

  // Only the newest segment may be unfinished. Read through the expected
  // entry and one more slot to detect a journal ahead of the record.
  async #readSegment(segment, expected) {
    const part = await this.#readPart(segment);
    if (!part || segment !== segmentOf(expected)) return part;
    const end = Math.min(expected + 1, (segment + 1) * SEGMENT_ENTRIES - 1);
    const lastSeq = part.entries.at(-1).seq;
    if (segmentOf(lastSeq) !== segment) {
      throw codedError('ECORRUPT', 'Invalid journal segment');
    }
    for (let seq = lastSeq + 1; seq <= end; seq += JOURNAL_READ_BATCH) {
      const reads = [];
      const last = Math.min(end, seq + JOURNAL_READ_BATCH - 1);
      for (let n = seq; n <= last; n++) {
        reads.push(this.#readPart(segment, n));
      }
      const slots = await Promise.all(reads);
      for (const slot of slots) {
        if (!slot) continue;
        part.entries.push(slot.entries[0]);
        part.texts.push(slot.texts[0]);
      }
    }
    return part;
  }

  async #restore(segments, expected) {
    const marker = await readJsonState(
      this.#files,
      JOURNAL_FOLDER,
      'epoch.json',
    );
    const { epoch, start } = marker ?? {};
    if (!isUuid(epoch) || !isNatural(start) || start > expected) return false;
    this.epoch = epoch;
    this.sequence = start;
    const oldest = segmentOf(Math.max(1, expected - this.#limit + 1));
    const retained = segments.filter((segment) => segment >= oldest);
    for (let i = 0; i < retained.length; i += JOURNAL_READ_BATCH) {
      const batch = retained.slice(i, i + JOURNAL_READ_BATCH);
      const loaded = await Promise.all(
        batch.map((segment) => this.#readSegment(segment, expected)),
      );
      for (let j = 0; j < batch.length; j++) {
        if (!loaded[j]) continue;
        const { entries, texts } = loaded[j];
        const segment = batch[j];
        // Retention may remove earlier segments, but not a gap inside one.
        if (this.#lastSegment.length === 0) {
          this.sequence = Math.max(start, segment * SEGMENT_ENTRIES);
        }
        for (let k = 0; k < entries.length; k++) {
          const entry = entries[k];
          if (
            entry.seq !== this.sequence + 1 ||
            segmentOf(entry.seq) !== segment
          ) {
            return false;
          }
          this.#keep(entry, textCost(texts[k].json));
        }
        this.#lastSegment = texts;
      }
    }
    return this.sequence === expected;
  }

  async #load(expected) {
    const names = await this.#files.list(JOURNAL_FOLDER);
    const segments = names.map(segmentNumber).filter((n) => n >= 0);
    segments.sort((a, b) => a - b);
    let valid = false;
    try {
      valid = await this.#restore(segments, expected);
    } catch (error) {
      if (error.code !== 'ECORRUPT') throw error;
    }
    if (!valid) await this.#reset(expected);
    else await this.#discard(segments);
  }

  // The old marker goes first and the new one last: on a full disk only the
  // last step needs space, after the old segments freed it, and a crash
  // between the steps leaves no marker, so the next open resets again
  async #reset(sequence) {
    this.epoch = createUuid();
    this.sequence = sequence;
    this.#clear();
    await this.#files.remove(JOURNAL_FOLDER, 'epoch.json');
    const names = await this.#files.list(JOURNAL_FOLDER);
    for (let i = 0; i < names.length; i++) {
      const name = names[i];
      if (segmentNumber(name) >= 0 || /^changes-tail-\d+\.json$/.test(name)) {
        await this.#files.remove(JOURNAL_FOLDER, name);
      }
    }
    const marker = { epoch: this.epoch, start: sequence };
    await writeJsonState(this.#files, JOURNAL_FOLDER, 'epoch.json', marker);
  }

  async #discard(segments) {
    const first = Math.max(1, Math.min(this.#earliest, this.sequence));
    const earliest = segmentOf(first);
    for (let i = 0; i < segments.length; i++) {
      const segment = segments[i];
      if (segment >= earliest) continue;
      await this.#files.remove(JOURNAL_FOLDER, segmentName(segment));
    }
  }

  #isOverLimit(item, now) {
    if (this.#items.size > this.#limit) return true;
    if (this.#size > this.#maxBytes) return true;
    return item.entry.time < now - this.#ageMs;
  }

  #keep(entry, bytes) {
    const item = { entry, bytes };
    this.sequence = entry.seq;
    this.#items.set(entry.seq, item);
    this.#size += item.bytes;
    const now = Date.now();
    for (const seq of this.#items.keys()) {
      const oldest = this.#items.get(seq);
      if (!this.#isOverLimit(oldest, now)) break;
      this.#items.delete(seq);
      this.#size -= oldest.bytes;
    }
  }

  async append(entry) {
    await this.#loading;
    if (!isJournalEntry(entry) || entry.seq !== this.sequence + 1) {
      throw codedError('ECONFLICT', 'Out-of-order journal update');
    }
    // A large mutable delta is optional: readers fall back to the full state
    const maxEntryBytes = this.#maxBytes / SEGMENT_ENTRIES;
    let json = JSON.stringify(entry);
    if (entry.delta !== undefined && textCost(json) > maxEntryBytes) {
      entry = { ...entry };
      delete entry.delta;
      json = JSON.stringify(entry);
    }
    const bytes = textCost(json);
    if (bytes > maxEntryBytes) {
      await this.#reset(entry.seq);
      return;
    }
    // A failed append fails the commit, and storage reloads the journal
    // from its files before the next read or write
    const segment = segmentOf(entry.seq);
    const before = segmentOf(Math.max(1, this.#earliest));
    const isNewSegment = segment !== segmentOf(this.sequence);
    const previous = isNewSegment ? [] : this.#lastSegment;
    const item = entryText(entry, json);
    const tail = previous.length > 0 && entry.seq % SEGMENT_ENTRIES !== 0;
    const texts = tail ? [item] : previous.concat([item]);
    const name = tail ? tailName(entry.seq) : segmentName(segment);
    const { epoch } = this;
    const checksum = await segmentChecksum(epoch, segment, texts);
    const text = segmentFile(epoch, texts, checksum);
    await this.#files.write(JOURNAL_FOLDER, name, text);
    if (tail) previous.push(item);
    else this.#lastSegment = texts;
    this.#keep(entry, bytes);
    const after = segmentOf(Math.max(1, this.#earliest));
    for (let index = before; index < after; index++) {
      await this.#files.remove(JOURNAL_FOLDER, segmentName(index));
    }
  }

  async cursor() {
    await this.#loading;
    return this.#cursor();
  }

  #cursor() {
    return { epoch: this.epoch, seq: this.sequence };
  }

  #isStale(cursor) {
    if (cursor?.epoch !== this.epoch) return true;
    const { seq } = cursor;
    if (!isNatural(seq) || seq > this.sequence) return true;
    if (seq < this.#earliest - 1) return true;
    const first = this.#items.get(seq + 1)?.entry;
    return Boolean(first && first.time < Date.now() - this.#ageMs);
  }

  // Every entry after `seq` in the journal of `epoch`, or null when the
  // journal no longer keeps all of them
  async since(epoch, seq) {
    await this.#loading;
    if (epoch !== this.epoch || !isNatural(seq)) return null;
    if (seq > this.sequence || seq < this.#earliest - 1) return null;
    const entries = [];
    for (let next = seq + 1; next <= this.sequence; next++) {
      entries.push(this.#items.get(next).entry);
    }
    return entries;
  }

  async changes(cursor, select, limit) {
    await this.#loading;
    const end = this.#cursor();
    if (this.#isStale(cursor)) {
      return { reset: true, cursor: end, entries: [], more: false };
    }
    const entries = [];
    let seq = cursor.seq;
    let pageBytes = 0;
    // Retention only removes a prefix. A valid cursor can seek directly.
    while (seq < end.seq) {
      const { entry, bytes } = this.#items.get(seq + 1);
      if (select(entry)) {
        if (entries.length > 0 && pageBytes + bytes > PAGE_BYTES) break;
        entries.push(entry);
        pageBytes += bytes;
      }
      seq = entry.seq;
      if (entries.length >= limit) break;
    }
    const next = { epoch: end.epoch, seq };
    return { reset: false, cursor: next, entries, more: seq < end.seq };
  }
}

// records.js

const RECORD_FORMAT = 4;
const RECORDS_FOLDER = 'records';
const REVISIONS_FOLDER = 'revisions';
// Revision bodies an import received, until its commit moves them into
// `revisions/` or its failure or the next open removes them
const STAGING_FOLDER = 'staging';
// Staged nodes a publication moves per file system call: a replaced owner
// is fenced at the next chunk
const MOVE_CHUNK = 256;
const HEADER_PREFIX = '{"meta":';
const STATE_SEPARATOR = ',\n"state":';
const STRATEGIES = ['mutable', 'immutable', 'versioned'];
const RECORD_ENTITY_NAME = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const RECORD_DOMAIN = 'gs:record:1';
const RECORD_SLOT_DOMAIN = 'gs:record:slot:1';
const BOUNDARY_DOMAIN = 'gs:revision:boundary:1';
const COUNTER_DOMAIN = 'gs:version:counter:1';
const COUNTER_FILE = 'counter.json';
const RECORD_KEY_DOMAIN = 'gs:record:ciphertext:1';
const NODE_KEY_DOMAIN = 'gs:revision:ciphertext:1';
const RECORD_SCAN_BATCH = 8;
// Kept per cached record: more than one full delta chain
const RECENT_NODES = 32;

const recordMetaOf = (fields) => {
  const proof =
    fields.proof === undefined ? {} : { proof: copyJson(fields.proof) };
  return {
    id: fields.id,
    entity: fields.entity,
    scope: fields.scope,
    strategy: fields.strategy,
    schema: fields.schema ?? null,
    seq: fields.seq,
    deleted: fields.deleted,
    revision: fields.revision ?? '',
    heads: fields.heads?.slice() ?? [],
    sync: fields.sync,
    encrypted: fields.encrypted ?? null,
    ...proof,
    checksum: fields.checksum ?? '',
  };
};

// The physical name of a record: 64 hex digits of a domain-separated SHA-256
// of the id. Only a valid id is hashed, because UTF-8 encoding would turn a
// lone surrogate into the replacement character and alias another id
const recordSlot = (id) => {
  if (!isRecordId(id)) throw new TypeError('Invalid record id');
  return createHash('sha256')
    .update(`${RECORD_SLOT_DOMAIN}\n${id}`)
    .digest('hex');
};

// A versioned record with competing heads has no single current value
const isConflicted = (meta) =>
  meta.strategy === 'versioned' && meta.heads.length > 1;

const recordFolder = (slot) => `${RECORDS_FOLDER}/${slot.slice(0, 2)}`;

const nodeFolder = (slot) => `${REVISIONS_FOLDER}/${slot.slice(0, 2)}/${slot}`;

// Flat names: an import's bodies and the list its publication moves
const stagedName = (stage, hash) => `${stage}.${hash}.json`;
const stagedList = (stage) => `${stage}.json`;

const recordHeader = (meta) => {
  const header = {};
  const keys = Object.keys(meta);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    if (key === 'checksum') continue;
    header[key] = meta[key];
  }
  return header;
};

// Record digests end with the state; its canonical text, when the caller
// already has it, is joined in instead of serializing the state again
const recordDigest = (fields, state, text = canonicalItem(state)) => {
  const items = fields.map((field) => canonicalItem(field));
  return digestText(RECORD_DOMAIN, `[${items.join(',')},${text}]`);
};

const logicalRevision = (meta, state, text) => {
  const { id, entity, scope, strategy, schema, deleted, heads } = meta;
  if (strategy === 'versioned') return digest(RECORD_DOMAIN, [id, heads]);
  const identity = [id, entity, scope, strategy, schema, deleted];
  return recordDigest(identity, state, text);
};

const recordChecksum = (meta, state, text) =>
  recordDigest([recordHeader(meta)], state, text);

// A write knows its revision before sealing, so an unchanged one stops
// early; the state's canonical text then goes on into the envelope
const recordRevision = async (fields, state) => {
  const text = canonicalItem(state);
  const revision = await logicalRevision(fields, state, text);
  return { revision, text };
};

const serializeRecord = (meta, state) =>
  `${
    HEADER_PREFIX +
    JSON.stringify(meta) +
    STATE_SEPARATOR +
    JSON.stringify(state)
  }}`;

const parseHeader = (text) => {
  const end = text.indexOf(STATE_SEPARATOR);
  const isHeader = text.startsWith(HEADER_PREFIX) && end > 0;
  if (!isHeader) throw codedError('ECORRUPT', 'Invalid record header');
  return JSON.parse(text.slice(HEADER_PREFIX.length, end));
};

const corrupted = (id, reason, cause) =>
  codedError('ECORRUPT', `Record ${id} is corrupted: ${reason}`, { cause });

const checkMeta = (meta, id) => {
  if (!isPlainObject(meta)) throw corrupted(id, 'metadata');
  if (meta.id !== id || !isRecordId(meta.id)) throw corrupted(id, 'identity');
  if (
    typeof meta.entity !== 'string' ||
    !RECORD_ENTITY_NAME.test(meta.entity)
  ) {
    throw corrupted(id, 'entity');
  }
  if (typeof meta.scope !== 'string' || !isJson(meta.scope)) {
    throw corrupted(id, 'scope');
  }
  if (!STRATEGIES.includes(meta.strategy)) throw corrupted(id, 'strategy');
  if (!Number.isSafeInteger(meta.seq) || meta.seq < 1) {
    throw corrupted(id, 'generation');
  }
  const schema = meta.schema;
  if (schema !== null && (!Number.isSafeInteger(schema) || schema < 1)) {
    throw corrupted(id, 'schema');
  }
  if (typeof meta.deleted !== 'boolean' || !isDigest(meta.revision)) {
    throw corrupted(id, 'revision');
  }
  const { heads, sync, encrypted, checksum } = meta;
  if (
    !isSortedDigests(heads) ||
    (meta.strategy === 'versioned') !== !!heads.length
  ) {
    throw corrupted(id, 'heads');
  }
  const isHistory = sync === 'history' && meta.strategy !== 'versioned';
  if (!SYNC_POLICIES.includes(sync) || isHistory) {
    throw corrupted(id, 'policy');
  }
  if (encrypted !== null && !isSegment(encrypted)) {
    throw corrupted(id, 'encryption key');
  }
  if (meta.proof !== undefined && !isPlainObject(meta.proof)) {
    throw corrupted(id, 'signed proof');
  }
  if (!isDigest(checksum)) throw corrupted(id, 'checksum');
};

const parseRecord = async (text, id) => {
  try {
    const envelope = JSON.parse(text);
    const { meta, state } = envelope;
    checkMeta(meta, id);
    const fields = Object.keys(envelope);
    const known = Object.keys(recordMetaOf(meta));
    if (
      fields.length !== 2 ||
      !Object.hasOwn(envelope, 'state') ||
      Object.keys(meta).length !== known.length
    ) {
      throw corrupted(id, 'envelope fields');
    }
    const stateText = canonicalItem(state);
    const expected = await recordChecksum(meta, state, stateText);
    if (expected !== meta.checksum) throw corrupted(id, 'checksum');
    return { meta, state, stateText };
  } catch (cause) {
    if (cause.code === 'ECORRUPT') throw cause;
    throw corrupted(id, 'envelope', cause);
  }
};

const recordContext = (meta, version) => ({
  domain: RECORD_KEY_DOMAIN,
  meta: recordHeader(meta),
  version,
});

const nodeContext = (identity, hash, key, version, schema) => ({
  domain: NODE_KEY_DOMAIN,
  id: identity.id,
  entity: identity.entity,
  scope: identity.scope,
  hash,
  key,
  version,
  schema,
});

const recordKeyError = (key, cause) =>
  codedError('EKEY', `Record encryption key ${key} is unavailable`, { cause });

// Record keys load without waiting for unlock: a locked store fails the
// read or write with ELOCKED, which its entry repeats after unlock
const loadRecordKey = async (access, id, version) => {
  try {
    const key = await access?.load(id, { version });
    if (key?.purpose !== 'data') throw recordKeyError(id);
    return key;
  } catch (cause) {
    if (cause.code === 'EKEY' || cause.code === 'ELOCKED') throw cause;
    throw recordKeyError(id, cause);
  }
};

const sealRecordValue = (access, key, state, context) =>
  access.use(key, (named) => sealText(named.secretKey, state, context));

const openRecordValue = (access, key, frame, context) =>
  access.use(key, async (named) => {
    const { secretKey } = named;
    try {
      return await openText(secretKey, frame, context);
    } catch (cause) {
      throw corrupted(context.id ?? context.meta.id, 'encryption tag', cause);
    }
  });

const checkRecordState = async (meta, state, text) => {
  const { id, strategy, revision } = meta;
  if (strategy === 'versioned' && state !== null) {
    throw corrupted(id, 'versioned state');
  }
  if (strategy === 'mutable' && !isPlainObject(state)) {
    throw corrupted(id, 'mutable state');
  }
  const expected = await logicalRevision(meta, state, text);
  if (expected !== revision) throw corrupted(id, 'revision digest');
};

const freezeRecord = (value) => {
  if (value === null || typeof value !== 'object' || Object.isFrozen(value)) {
    return value;
  }
  const values = Object.values(value);
  for (let i = 0; i < values.length; i++) freezeRecord(values[i]);
  return Object.freeze(value);
};

// A created envelope, checked and ready for RecordFiles.write
const prepareRecord = (envelope) => {
  const { meta, state, stored } = envelope;
  checkMeta(meta, meta.id);
  return {
    envelope: freezeRecord({ meta, state }),
    text: serializeRecord(meta, stored),
  };
};

class RecordFiles {
  #files = null;
  #cache = new Map();
  // Node removals of records that revision imports watch, by slot: an
  // import that staged nodes across locks sees when any may have gone
  #watched = new Map();
  #cacheLimit = 0;
  #cacheBytes = 0;
  #byteLimit = 0;
  #access = null;
  #entities = null;
  #verifyRecord = null;

  constructor(files, options = {}) {
    this.#files = files;
    this.#cacheLimit = options.cacheEntries ?? 256;
    this.#byteLimit = options.cacheBytes ?? 8 * 1024 * 1024;
    this.#access = options.keys ? keyAccess(options.keys) : null;
    this.#entities = options.entities ?? null;
    this.#verifyRecord = options.verifyRecord ?? null;
    if (
      !Number.isSafeInteger(this.#cacheLimit) ||
      this.#cacheLimit < 0 ||
      !Number.isSafeInteger(this.#byteLimit) ||
      this.#byteLimit < 0
    ) {
      throw new RangeError('Invalid record cache configuration');
    }
  }

  #forget(id) {
    const entry = this.#cache.get(id);
    if (!entry) return;
    this.#cache.delete(id);
    this.#cacheBytes -= entry.bytes;
  }

  #remember(envelope, bytes) {
    const { id } = envelope.meta;
    const nodes = this.#cache.get(id)?.nodes ?? new Map();
    this.#forget(id);
    if (
      this.#cacheLimit === 0 ||
      envelope.meta.encrypted ||
      bytes > this.#byteLimit
    ) {
      return;
    }
    const entry = { envelope, bytes, head: null, nodes };
    for (const kept of nodes.values()) entry.bytes += kept.bytes;
    this.#cache.set(id, entry);
    this.#cacheBytes += entry.bytes;
    this.#trim();
  }

  #trim() {
    while (
      this.#cache.size > this.#cacheLimit ||
      this.#cacheBytes > this.#byteLimit
    ) {
      this.#forget(oldestKey(this.#cache));
    }
  }

  // A versioned head is content-addressed, so its rebuilt value is kept
  // with the cached envelope, frozen like it, and dropped with it
  async headValue(envelope, rebuild) {
    const entry = this.#cache.get(envelope.meta.id);
    if (entry?.envelope !== envelope) return rebuild();
    if (entry.head) return entry.head.value;
    const value = freezeRecord(await rebuild());
    const bytes = jsonCost(value);
    if (this.#cache.get(envelope.meta.id) !== entry || entry.head) return value;
    if (bytes > this.#byteLimit) return value;
    entry.head = { value };
    entry.bytes += bytes;
    this.#cacheBytes += bytes;
    this.#trim();
    return value;
  }

  // As readNode, but a node once read and checked stays with the cached
  // record through its writes: each edit replays much the same few nodes.
  // Encrypted records are never cached, and so neither are their nodes
  async recentNode(id, hash, record) {
    const entry = this.#cache.get(id);
    const known = entry?.nodes.get(hash);
    if (known) {
      entry.nodes.delete(hash);
      entry.nodes.set(hash, known);
      return known.node;
    }
    const node = await this.readNode(id, hash, record);
    if (node === null || !entry || this.#cache.get(id) !== entry) return node;
    const bytes = jsonCost(node);
    if (entry.bytes + bytes > this.#byteLimit) return node;
    if (entry.nodes.size === RECENT_NODES) {
      this.#dropNode(id, oldestKey(entry.nodes));
    }
    this.#dropNode(id, hash);
    entry.nodes.set(hash, { node: freezeRecord(node), bytes });
    entry.bytes += bytes;
    this.#cacheBytes += bytes;
    this.#trim();
    return node;
  }

  #dropNode(id, hash) {
    const entry = this.#cache.get(id);
    const kept = entry?.nodes.get(hash);
    if (!kept) return;
    entry.nodes.delete(hash);
    entry.bytes -= kept.bytes;
    this.#cacheBytes -= kept.bytes;
  }

  forget() {
    this.#cache.clear();
    this.#cacheBytes = 0;
  }

  #policy(entity) {
    return this.#entities?.get(entity)?.encrypt || null;
  }

  // The collection's policy selects the node rules, never the node's shape
  #validateNode(hash, node, identity) {
    const entity = this.#entities?.get(identity.entity);
    const isVersion = entity !== undefined && hasVersions(entity);
    const validate = isVersion ? validateVersion : validateNode;
    return validate(hash, node, identity);
  }

  async read(id, stored) {
    if (!isRecordId(id)) return null;
    const cached = this.#cache.get(id);
    if (cached) {
      this.#cache.delete(id);
      this.#cache.set(id, cached);
      return cached.envelope;
    }
    let text = stored;
    if (text === undefined) {
      const slot = recordSlot(id);
      text = await this.#files.read(recordFolder(slot), `${slot}.json`);
    }
    const envelope = text === undefined ? null : await this.#open(text, id);
    if (envelope !== null) this.#remember(envelope, text.length * 2);
    return envelope;
  }

  // Recovery reads without keys: an encrypted record is checked up to its
  // envelope checksum and proof, and returned as meta only, without state
  async inspect(id) {
    if (!isRecordId(id)) return null;
    const slot = recordSlot(id);
    const text = await this.#files.read(recordFolder(slot), `${slot}.json`);
    return text === undefined ? null : this.#open(text, id, true);
  }

  // The current metadata alone, without keys: from memory when the record
  // is cached, else from its checked file
  async meta(id) {
    let envelope = this.#cache.get(id)?.envelope;
    envelope ??= await this.inspect(id);
    return envelope?.meta ?? null;
  }

  async #open(text, id, isInspection = false) {
    const parsed = await parseRecord(text, id);
    const { meta, state } = parsed;
    const policy = this.#policy(meta.entity);
    if (policy !== meta.encrypted) throw corrupted(id, 'encryption policy');
    let value = state;
    let { stateText } = parsed;
    if (policy) {
      if (
        !Number.isSafeInteger(state?.version) ||
        state.version < 1 ||
        typeof state.frame !== 'string' ||
        Object.keys(state).length !== 2
      ) {
        throw corrupted(id, 'encrypted body');
      }
      if (isInspection) {
        const sealed = freezeRecord({ meta });
        await this.#verifyRecord?.(sealed);
        return sealed;
      }
      const { version, frame } = state;
      const access = this.#access;
      const key = await loadRecordKey(access, policy, version);
      const context = recordContext(meta, version);
      value = await openRecordValue(access, key, frame, context);
      stateText = undefined;
    }
    await checkRecordState(meta, value, stateText);
    const envelope = freezeRecord({ meta, state: value });
    await this.#verifyRecord?.(envelope);
    return envelope;
  }

  async createEnvelope(fields, state, text = canonicalItem(state)) {
    const meta = recordMetaOf(fields);
    const value = JSON.parse(text);
    meta.revision ||= await logicalRevision(meta, value, text);
    meta.encrypted = this.#policy(meta.entity);
    let stored = value;
    let storedText = text;
    if (meta.encrypted) {
      const access = this.#access;
      const key = await loadRecordKey(access, meta.encrypted);
      const { version } = key;
      const context = recordContext(meta, version);
      const frame = await sealRecordValue(access, key, value, context);
      stored = { version, frame };
      storedText = undefined;
    }
    meta.checksum = await recordChecksum(meta, stored, storedText);
    return { meta, state: value, stored };
  }

  async write({ envelope, text }, signal) {
    const { id } = envelope.meta;
    const slot = recordSlot(id);
    const folder = recordFolder(slot);
    await this.#files.write(folder, `${slot}.json`, text, { signal });
    this.#remember(envelope, text.length * 2);
  }

  // An evicted record leaves no header to compare, so its watchers count
  // the eviction as a removal: an absent record created and evicted
  // meanwhile is not the absent record they saw
  async evict(id, signal) {
    signal?.throwIfAborted();
    const slot = recordSlot(id);
    const watched = this.#watched.get(slot);
    if (watched) watched.removals++;
    await this.#files.remove(recordFolder(slot), `${slot}.json`);
    this.#forget(id);
  }

  async boundaries(id) {
    const folder = nodeFolder(recordSlot(id));
    const stored = await readJsonState(this.#files, folder, 'boundaries.json');
    if (stored === undefined) return [];
    const { parents, checksum } = stored;
    if (!Array.isArray(parents) || !parents.every(isDigest)) {
      throw corrupted(id, 'invalid compaction boundaries');
    }
    const expected = await digest(BOUNDARY_DOMAIN, [id, parents]);
    if (checksum !== expected) {
      throw corrupted(id, 'invalid compaction boundaries');
    }
    return parents;
  }

  async saveBoundaries(id, parents) {
    const checksum = await digest(BOUNDARY_DOMAIN, [id, parents]);
    const folder = nodeFolder(recordSlot(id));
    const state = { parents, checksum };
    await writeJsonState(this.#files, folder, 'boundaries.json', state);
  }

  // The highest dot counter this replica issued for a versioned record. It
  // sits beside the nodes and outlives eviction, purging and compaction
  async counter(id, replica) {
    const folder = nodeFolder(recordSlot(id));
    const stored = await readJsonState(this.#files, folder, COUNTER_FILE);
    if (stored === undefined || stored.replica !== replica) return 0;
    const { counter, checksum } = stored;
    if (!Number.isSafeInteger(counter) || counter < 1) {
      throw corrupted(id, 'invalid version counter');
    }
    const expected = await digest(COUNTER_DOMAIN, [id, replica, counter]);
    if (checksum !== expected) throw corrupted(id, 'invalid version counter');
    return counter;
  }

  async saveCounter(id, replica, counter) {
    const checksum = await digest(COUNTER_DOMAIN, [id, replica, counter]);
    const folder = nodeFolder(recordSlot(id));
    const state = { replica, counter, checksum };
    await writeJsonState(this.#files, folder, COUNTER_FILE, state);
  }

  async purgeNodes(id) {
    const hashes = await this.listNodes(id);
    for (const hash of hashes) await this.removeNode(id, hash);
    await this.#files.remove(nodeFolder(recordSlot(id)), 'boundaries.json');
  }

  async readNode(id, hash, record) {
    const entry = await this.readNodeEntry(id, hash, record);
    return entry?.node ?? null;
  }

  // A node with the time this replica first stored it: local metadata
  // outside the hash and the seal. A missing or invalid time is unknown
  async readNodeEntry(id, hash, record) {
    if (!isRecordId(id) || !isDigest(hash)) return null;
    const folder = nodeFolder(recordSlot(id));
    const text = await this.#files.read(folder, `${hash}.json`);
    if (text === undefined) return null;
    return this.#openNode(id, hash, text, record);
  }

  // Stored text opens the same in `revisions/` and in staging: it is bound
  // to the record and the hash, not to its path
  async #openNode(id, hash, text, record) {
    const meta = record ?? (await this.read(id))?.meta;
    if (!meta) return null;
    const identity = { id, entity: meta.entity, scope: meta.scope };
    const policy = this.#policy(identity.entity);
    try {
      const stored = JSON.parse(text);
      if (!isPlainObject(stored)) throw corrupted(id, `revision ${hash}`);
      const hasTime = Object.hasOwn(stored, 'time');
      const size = Object.keys(stored).length - Number(hasTime);
      const time = isNatural(stored.time) ? stored.time : null;
      let node = stored.node;
      if (!policy && (size !== 1 || !Object.hasOwn(stored, 'node'))) {
        throw corrupted(id, `revision ${hash}`);
      }
      if (policy) {
        const { version, schema, frame } = stored;
        if (
          typeof frame !== 'string' ||
          !Number.isSafeInteger(version) ||
          version < 1 ||
          size !== 3
        ) {
          throw corrupted(id, 'encrypted revision');
        }
        const access = this.#access;
        const key = await loadRecordKey(access, policy, version);
        const context = nodeContext(identity, hash, policy, version, schema);
        node = await openRecordValue(access, key, frame, context);
      }
      await this.#validateNode(hash, node, identity);
      return { node, time };
    } catch (cause) {
      const { code } = cause;
      if (code === 'EKEY' || code === 'ECORRUPT' || code === 'ELOCKED') {
        throw cause;
      }
      throw corrupted(id, `revision ${hash}`, cause);
    }
  }

  // The stored text of a node, sealed when its collection is encrypted.
  // Commits seal before publication, so no key is used inside a boundary
  async sealNode(id, hash, node, record) {
    const meta = record ?? (await this.read(id))?.meta;
    if (!meta) throw corrupted(id, 'missing revision owner');
    const identity = { id, entity: meta.entity, scope: meta.scope };
    await this.#validateNode(hash, node, identity);
    const policy = this.#policy(identity.entity);
    const time = Date.now();
    if (!policy) return JSON.stringify({ node, time });
    const access = this.#access;
    const key = await loadRecordKey(access, policy);
    const { version } = key;
    const { schema } = node;
    const context = nodeContext(identity, hash, policy, version, schema);
    const frame = await sealRecordValue(access, key, node, context);
    return JSON.stringify({ version, schema, frame, time });
  }

  writeSealedNode(id, hash, text) {
    const folder = nodeFolder(recordSlot(id));
    return this.#files.write(folder, `${hash}.json`, text);
  }

  // Staging belongs to one import, named by `stage`: only that import reads
  // it, and every other reader sees `revisions/` alone
  stageNode(stage, hash, text) {
    return this.#files.write(STAGING_FOLDER, stagedName(stage, hash), text);
  }

  async readStagedNode(stage, id, hash, record) {
    if (!isRecordId(id) || !isDigest(hash)) return null;
    const name = stagedName(stage, hash);
    const text = await this.#files.read(STAGING_FOLDER, name);
    if (text === undefined) return null;
    return (await this.#openNode(id, hash, text, record)).node;
  }

  // The list names the nodes a publication moves, before any move: a
  // commit cut short of its record write removes exactly them
  writeStagedList(stage, id, added) {
    const list = { id, added };
    return writeJsonState(this.#files, STAGING_FOLDER, stagedList(stage), list);
  }

  async readStagedList(stage, id) {
    const name = stagedList(stage);
    const list = await readJsonState(this.#files, STAGING_FOLDER, name);
    const isList =
      isPlainObject(list) &&
      list.id === id &&
      Array.isArray(list.added) &&
      list.added.every(isDigest);
    if (!isList) throw codedError('ECORRUPT', 'Invalid publication frontier');
    return list.added;
  }

  // Staged texts move unchanged, with their seal and first-stored time, a
  // chunk at a time; each chunk settles before the next one starts
  async publishStaged(stage, id, hashes) {
    const folder = nodeFolder(recordSlot(id));
    for (let i = 0; i < hashes.length; i += MOVE_CHUNK) {
      const chunk = hashes.slice(i, i + MOVE_CHUNK);
      const names = chunk.map((hash) => [
        stagedName(stage, hash),
        `${hash}.json`,
      ]);
      try {
        await this.#files.move(STAGING_FOLDER, folder, names);
      } catch (error) {
        if (error?.code !== 'ENOTFOUND') throw error;
        throw corrupted(id, 'staged revision', error);
      }
    }
  }

  // Removes the import's bodies, and its list once the frontier no longer
  // needs it
  async dropStaged(stage, withList) {
    const names = await this.#files.list(STAGING_FOLDER);
    const prefix = `${stage}.`;
    const list = stagedList(stage);
    for (const name of names) {
      const isOwn = name.startsWith(prefix) && (withList || name !== list);
      if (isOwn) await this.#files.remove(STAGING_FOLDER, name);
    }
  }

  dropStagedList(stage) {
    return this.#files.remove(STAGING_FOLDER, stagedList(stage));
  }

  // Every staged file but the list an interrupted publication still needs.
  // Best effort: a file that stays is reported and swept by the next open,
  // but a replaced owner or closed files stop it
  async sweepStaging(stage) {
    const failures = [];
    const attempt = async (operation) => {
      try {
        return await operation();
      } catch (error) {
        if (isFilesGone(error)) throw error;
        failures.push(error);
        return [];
      }
    };
    const names = await attempt(() => this.#files.list(STAGING_FOLDER));
    const kept = stage === null ? null : stagedList(stage);
    for (const name of names) {
      if (name === kept) continue;
      await attempt(() => this.#files.remove(STAGING_FOLDER, name));
    }
    return failures;
  }

  async removeNode(id, hash) {
    if (!isRecordId(id) || !isDigest(hash)) return;
    const slot = recordSlot(id);
    const watched = this.#watched.get(slot);
    if (watched) watched.removals++;
    this.#dropNode(id, hash);
    await this.#files.remove(nodeFolder(slot), `${hash}.json`);
  }

  // Counts node removals and evictions of the record until every watcher
  // unwatches it; a counter, not a lock. Returns the count so far
  watch(id) {
    const slot = recordSlot(id);
    let watched = this.#watched.get(slot);
    if (!watched) {
      watched = { watchers: 0, removals: 0 };
      this.#watched.set(slot, watched);
    }
    watched.watchers++;
    return watched.removals;
  }

  unwatch(id) {
    const slot = recordSlot(id);
    const watched = this.#watched.get(slot);
    if (!watched) return;
    watched.watchers--;
    if (watched.watchers === 0) this.#watched.delete(slot);
  }

  // Changes whenever a node of a watched record may have been removed or
  // the record evicted
  removals(id) {
    return this.#watched.get(recordSlot(id))?.removals ?? 0;
  }

  // Under a record lock, a watched id changes position on publication,
  // eviction or removal of a revision. A repeated revision alone cannot
  // distinguish an evicted record from a new copy.
  async position(id) {
    const meta = await this.meta(id);
    return `${meta?.seq ?? 0}:${this.removals(id)}`;
  }

  // Loads the record's stored nodes, each of them once while it is cached
  loader(id, meta) {
    return memoLoad((hash) => this.readNode(id, hash, meta));
  }

  // The same for a write, through the nodes kept from the writes before it
  recentLoader(id, meta) {
    return memoLoad((hash) => this.recentNode(id, hash, meta));
  }

  async hasNode(id, hash) {
    const folder = nodeFolder(recordSlot(id));
    const text = await this.#files.read(folder, `${hash}.json`);
    return text !== undefined;
  }

  async listNodes(id) {
    if (!isRecordId(id)) return [];
    const names = await this.#files.list(nodeFolder(recordSlot(id)));
    const hashes = [];
    for (let i = 0; i < names.length; i++) {
      const hash = jsonStem(names[i]);
      if (isDigest(hash)) hashes.push(hash);
    }
    return hashes;
  }

  // Whether every target is one of the record's heads or their ancestor.
  // The walk ends below the shallowest target, not at the oldest revision
  async reaches(meta, targets, load = undefined) {
    const read = load ?? this.loader(meta.id, meta);
    const pending = new Set(targets);
    let lowest = Infinity;
    for (const hash of pending) {
      const node = await read(hash);
      if (!node) return false;
      lowest = Math.min(lowest, node.depth);
    }
    const cuts = new Set(await this.boundaries(meta.id));
    const walk = new RevisionWalk(read, cuts);
    await walk.pushAll(meta.heads);
    while (pending.size > 0 && walk.size > 0 && walk.top.depth >= lowest) {
      pending.delete((await walk.next()).hash);
    }
    return pending.size === 0;
  }

  // The whole ancestry of the record's heads, children first, with parents
  // that are not stored; for compaction and history descriptions
  // With `beyond`, the order also holds the stored nodes below the cuts: a
  // compaction cut short, or a base an import cut, leaves them, and only a
  // plan that sees them can keep or remove them. Their absent parents are
  // not missing, since no head needs them
  async history(id, options = {}) {
    const meta = (await this.read(id))?.meta;
    const cuts = new Set(await this.boundaries(id));
    const times = new Map();
    const read = memoLoad(async (hash) => {
      const entry = await this.readNodeEntry(id, hash, meta);
      if (entry) times.set(hash, entry.time);
      return entry?.node ?? null;
    });
    const order = [];
    const visit = ({ hash, node }, beyond = false) => {
      const { kind, parents, depth } = node;
      const clock = node.clock ?? null;
      const time = times.get(hash) ?? null;
      order.push({ hash, kind, parents, depth, clock, time, beyond });
    };
    const walk = new RevisionWalk(read, cuts);
    const missing = new Set(await walk.pushAll(meta?.heads ?? []));
    while (walk.size > 0) {
      const step = await walk.next();
      visit(step);
      for (const parent of step.missing) missing.add(parent);
    }
    if (!options.beyond || cuts.size === 0) return { order, missing, cuts };
    const listed = new Set(order.map(({ hash }) => hash));
    const below = new RevisionWalk(read);
    await below.pushAll(cuts);
    while (below.size > 0) {
      const step = await below.next();
      if (!listed.has(step.hash)) visit(step, true);
    }
    order.sort((a, b) => compareDepth(b, a));
    return { order, missing, cuts };
  }

  // Header-only scan in slot order, strictly after the slot `after`. Every
  // file must hold the record its name is the slot of
  async *scan(after = '', withText = false) {
    const start = after.slice(0, 2);
    for (let i = 0; i < HEX.length; i++) {
      const shard = HEX[i];
      if (shard < start) continue;
      const folder = `${RECORDS_FOLDER}/${shard}`;
      const { names, read } = await this.#files.readFolder(folder);
      names.sort();
      for (let j = 0; j < names.length; j += RECORD_SCAN_BATCH) {
        const page = names.slice(j, j + RECORD_SCAN_BATCH).filter((name) => {
          const slot = jsonStem(name);
          return isDigest(slot) && slot.startsWith(shard) && slot > after;
        });
        const texts = await Promise.all(page.map(read));
        for (let k = 0; k < page.length; k++) {
          const text = texts[k];
          if (text === undefined) continue;
          const slot = jsonStem(page[k]);
          try {
            const meta = parseHeader(text);
            const id = meta?.id;
            if (!isRecordId(id) || recordSlot(id) !== slot) {
              throw corrupted(slot, 'identity');
            }
            checkMeta(meta, id);
            yield withText ? { slot, meta, text } : { slot, meta };
          } catch (cause) {
            if (cause.code === 'ECORRUPT') throw cause;
            throw corrupted(slot, 'header', cause);
          }
        }
      }
    }
  }
}

// schema.js

const DEFAULT_ENTITY = 'record';
const SCALAR_TYPES = ['string', 'number', 'boolean', 'json', 'object', 'array'];
const ENTITY_STRATEGIES = ['mutable', 'immutable', 'versioned', 'log'];
const SIGN_POLICIES = [false, 'optional', 'required'];
const SYNC_POLICIES = ['local', 'snapshot', 'history'];
const ARRAY_CRDTS = ['g-set', 'or-set', 'rw-set', 'mv', 'rga'];
const SCHEMA_NAME = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const SYSTEM_ENTITIES = ['contract'];
const ENTITY_OPTIONS = new Set([
  'strategy',
  'version',
  'indexes',
  'strict',
  'sign',
  'encrypt',
  'authority',
  'sync',
  'retention',
  'bounds',
  'conflicts',
  'scope',
  'changes',
  'ledger',
]);
const FIELD_OPTIONS = new Set([
  'type',
  'required',
  'one',
  'many',
  'crdt',
  'text',
]);

const schemaError = (message) => {
  const error = new TypeError(message);
  error.code = 'ESCHEMA';
  return error;
};

const pairsOf = (source) => {
  if (source === undefined || source === null) return [];
  if (Array.isArray(source)) return source;
  if (typeof source.entries === 'function') return Array.from(source.entries());
  if (isPlainObject(source)) return Object.entries(source);
  throw schemaError('Expected a schema definition or entries');
};

const checkSchemaPair = (pair) => {
  if (!Array.isArray(pair) || pair.length !== 2) {
    throw schemaError('Invalid schema entry');
  }
};

class FieldDefinition {
  name = '';
  type = 'json';
  isNullable = true;
  one = '';
  many = '';
  crdt = 'lww';
  isText = false;

  constructor(name, raw) {
    this.name = name;
    if (typeof raw === 'string') {
      this.isNullable = raw.startsWith('?');
      this.type = this.isNullable ? raw.slice(1) : raw;
      return;
    }
    if (!isPlainObject(raw)) throw schemaError(`Invalid field ${name}`);
    const def = raw;
    if (def.required !== undefined && typeof def.required !== 'boolean') {
      throw schemaError(`Invalid required setting for ${name}`);
    }
    if (def.text !== undefined && typeof def.text !== 'boolean') {
      throw schemaError(`Invalid text setting for ${name}`);
    }
    this.one = def.one ?? '';
    this.many = def.many ?? '';
    this.type = def.type ?? (this.one || this.many || 'json');
    if (
      typeof this.type !== 'string' ||
      (this.one !== '' && typeof this.one !== 'string') ||
      (this.many !== '' && typeof this.many !== 'string') ||
      (this.one && this.many)
    ) {
      throw schemaError(`Invalid type of ${name}`);
    }
    const isOptional = this.type.startsWith('?');
    if (isOptional) this.type = this.type.slice(1);
    this.isNullable = isOptional || def.required !== true;
    this.crdt = def.crdt ?? (this.many ? 'or-set' : 'lww');
    this.isText = def.text === true;
  }

  get reference() {
    return this.one || this.many;
  }
}

// Field accessors live on record view prototypes, so a field name must not
// shadow a view member or an Object.prototype member
const checkFieldName = (name) => {
  if (
    typeof name !== 'string' ||
    !SCHEMA_NAME.test(name) ||
    RESERVED_KEYS.includes(name) ||
    name in Record.prototype
  ) {
    throw schemaError(`Invalid field name: ${name}`);
  }
};

const normalizeFields = (source) => {
  const fields = new Map();
  const pairs = pairsOf(source);
  for (let i = 0; i < pairs.length; i++) {
    const pair = pairs[i];
    checkSchemaPair(pair);
    const name = pair[0];
    checkFieldName(name);
    if (fields.has(name)) throw schemaError(`Duplicate field ${name}`);
    fields.set(name, new FieldDefinition(name, pair[1]));
  }
  return fields;
};

const isFieldDeclaration = (value, names) => {
  if (typeof value === 'string') {
    const type = value.startsWith('?') ? value.slice(1) : value;
    return SCALAR_TYPES.includes(type) || names.has(type);
  }
  return (
    isPlainObject(value) &&
    Object.keys(value).every((key) => FIELD_OPTIONS.has(key))
  );
};

const entityOptions = (raw, names) => {
  if (raw?.fields && typeof raw.fields === 'object') return raw;
  if (isPlainObject(raw)) {
    const pairs = Object.entries(raw);
    const hasOnlyOptions = pairs.every(([key]) => ENTITY_OPTIONS.has(key));
    if (
      hasOnlyOptions &&
      pairs.some(([, value]) => !isFieldDeclaration(value, names))
    ) {
      return raw;
    }
  }
  return { fields: raw ?? {} };
};

class EntityDefinition {
  name = '';
  strategy = 'mutable';
  version = 1;
  fields = new Map();
  references = [];
  indexes = [];
  sign = false;
  encrypt = '';
  authority = null;
  sync = 'snapshot';
  retention = 'state';
  bounds = null;
  conflicts = null;
  scope = 'default';
  isStrict = false;
  // Writes of its synchronized records go into the change lists
  hasChanges = true;
  // A log whose entries are never erased, appended against a named head
  isLedger = false;

  constructor(name, raw, names = new Set()) {
    this.name = name;
    const options = entityOptions(raw, names);
    const { strict, changes, ledger } = options;
    if (
      (strict !== undefined && typeof strict !== 'boolean') ||
      (changes !== undefined && typeof changes !== 'boolean') ||
      (ledger !== undefined && typeof ledger !== 'boolean')
    ) {
      throw schemaError(`Invalid settings of ${name}`);
    }
    // The audit chain is gone: a collection kept as audited would not be
    if (options.audit !== undefined) {
      throw schemaError(`Removed option audit of ${name}`);
    }
    this.strategy = options.strategy ?? 'mutable';
    this.version = options.version ?? 1;
    if (options.indexes !== undefined && !Array.isArray(options.indexes)) {
      throw schemaError(`Invalid indexes of ${name}`);
    }
    this.indexes = copyJson(options.indexes ?? []);
    this.sign = options.sign ?? false;
    this.encrypt = options.encrypt ?? '';
    this.authority = options.authority ?? null;
    const isVersioned = this.strategy === 'versioned';
    const isLog = this.strategy === 'log';
    const sync = isVersioned ? 'history' : 'snapshot';
    this.sync = options.sync ?? (isLog ? 'local' : sync);
    this.retention = options.retention ?? (isVersioned ? 'full' : 'state');
    this.bounds = options.bounds ?? null;
    // Checked at open against the registered resolvers (conflicts.js)
    const conflicts = options.conflicts ?? null;
    const isPolicy = isPlainObject(conflicts);
    this.conflicts = isPolicy ? Object.freeze({ ...conflicts }) : conflicts;
    this.scope = options.scope ?? 'default';
    this.isStrict = options.strict === true;
    this.hasChanges = changes !== false;
    this.isLedger = ledger === true;
    this.fields = normalizeFields(options.fields);
  }
}

const validAuthority = (policy) => {
  if (policy === null || isSegment(policy)) return true;
  return (
    isPlainObject(policy) &&
    Object.keys(policy).length === 2 &&
    isSegment(policy.keyId) &&
    Number.isSafeInteger(policy.epoch) &&
    policy.epoch > 0
  );
};

const checkCrdtField = (entity, field) => {
  const { crdt, type, name, many } = field;
  if (!KINDS.includes(crdt)) {
    throw schemaError(`Unknown CRDT of ${entity.name}.${name}`);
  }
  if (entity.strategy !== 'mutable' || crdt === 'lww' || type === 'json') {
    return;
  }
  if (crdt === 'map' && type === 'object') return;
  if ((crdt === 'counter' || crdt === 'g-counter') && type === 'number') return;
  if (ARRAY_CRDTS.includes(crdt) && (type === 'array' || many)) return;
  throw schemaError(`Incompatible CRDT of ${entity.name}.${name}`);
};

// Retention is checked apart from sync and conflicts; records without an
// editing history keep their state only
const checkRetention = (entity) => {
  const { name, retention, bounds } = entity;
  if (!RETENTION_POLICIES.includes(retention)) {
    throw schemaError(`Invalid retention policy of ${name}`);
  }
  if (retention !== 'state' && entity.strategy !== 'versioned') {
    throw schemaError(`Retention policy requires versioned records: ${name}`);
  }
  const isBounded = retention === 'bounded';
  if (isBounded ? !isRetentionBounds(bounds) : bounds !== null) {
    throw schemaError(`Invalid retention bounds of ${name}`);
  }
  if (bounds) entity.bounds = Object.freeze({ ...bounds });
};

// Log entries are opaque contents in lists of their own: encryption is
// the only option they take, and they stay on this storage
const checkLog = (entity) => {
  const isPlain =
    entity.fields.size === 0 &&
    entity.indexes.length === 0 &&
    !entity.isStrict &&
    entity.sign === false &&
    entity.authority === null &&
    entity.conflicts === null &&
    entity.sync === 'local' &&
    entity.retention === 'state';
  if (isPlain) return;
  throw schemaError(`A log takes only encryption: ${entity.name}`);
};

const checkEntity = (entity, names) => {
  if (!ENTITY_STRATEGIES.includes(entity.strategy)) {
    throw schemaError(`Unknown strategy of ${entity.name}`);
  }
  if (entity.strategy === 'log') checkLog(entity);
  if (entity.isLedger && entity.strategy !== 'log') {
    throw schemaError(`A ledger is a log: ${entity.name}`);
  }
  const isVersion = Number.isSafeInteger(entity.version) && entity.version > 0;
  if (!isVersion) throw schemaError(`Invalid version of ${entity.name}`);
  if (!SIGN_POLICIES.includes(entity.sign)) {
    throw schemaError(`Invalid signature policy of ${entity.name}`);
  }
  if (!SYNC_POLICIES.includes(entity.sync)) {
    throw schemaError(`Invalid sync policy of ${entity.name}`);
  }
  if (entity.sync === 'history' && entity.strategy !== 'versioned') {
    throw schemaError(
      `History policy requires versioned records: ${entity.name}`,
    );
  }
  checkRetention(entity);
  if (entity.encrypt !== '' && !isSegment(entity.encrypt)) {
    throw schemaError(`Invalid encryption policy of ${entity.name}`);
  }
  if (!validAuthority(entity.authority)) {
    throw schemaError(`Invalid authority policy of ${entity.name}`);
  }
  entity.authority = copyJson(entity.authority);
  if (typeof entity.scope !== 'string' || !isJson(entity.scope)) {
    throw schemaError(`Invalid scope of ${entity.name}`);
  }
  for (const field of entity.fields.values()) {
    const { reference, type } = field;
    if (reference && !names.has(reference)) {
      throw schemaError(`Unknown reference ${entity.name}.${field.name}`);
    }
    const isKnown = SCALAR_TYPES.includes(type) || names.has(type);
    if (!isKnown) {
      throw schemaError(`Unknown type ${entity.name}.${field.name}`);
    }
    const isManyArray = field.many && type === 'array';
    if (reference && type !== reference && !isManyArray) {
      throw schemaError(`Conflicting reference ${entity.name}.${field.name}`);
    }
    if (names.has(type) && !reference) field.one = type;
    checkCrdtField(entity, field);
  }
};

const collectReferences = (entity) => {
  const names = [];
  for (const field of entity.fields.values()) {
    if (field.reference) names.push(field.name);
  }
  return names;
};

const checkEntityName = (name, reserved) => {
  if (typeof name !== 'string' || !SCHEMA_NAME.test(name)) {
    throw schemaError(`Invalid entity name: ${String(name)}`);
  }
  if (SYSTEM_ENTITIES.includes(name)) {
    throw schemaError(`Reserved entity name: ${name}`);
  }
  if (reserved.includes(name) || Object.hasOwn(Object.prototype, name)) {
    throw schemaError(`Entity name collides with Storage API: ${name}`);
  }
};

const normalizeSchema = (schema, reserved = []) => {
  const entities = new Map();
  const pairs = pairsOf(schema?.entities);
  const names = new Set();
  for (let i = 0; i < pairs.length; i++) {
    const pair = pairs[i];
    checkSchemaPair(pair);
    const name = pair[0];
    checkEntityName(name, reserved);
    if (names.has(name)) throw schemaError(`Duplicate entity ${name}`);
    names.add(name);
  }
  names.add(DEFAULT_ENTITY);
  for (let i = 0; i < pairs.length; i++) {
    const pair = pairs[i];
    const name = pair[0];
    const entity = new EntityDefinition(name, pair[1], names);
    checkEntity(entity, names);
    entity.references = collectReferences(entity);
    entities.set(name, entity);
  }
  if (!entities.has(DEFAULT_ENTITY)) {
    entities.set(DEFAULT_ENTITY, new EntityDefinition(DEFAULT_ENTITY, {}));
  }
  for (let i = 0; i < SYSTEM_ENTITIES.length; i++) {
    const name = SYSTEM_ENTITIES[i];
    const options = { fields: {}, strategy: 'immutable' };
    entities.set(name, new EntityDefinition(name, options));
  }
  return entities;
};

const TYPE_CHECKS = {
  string: (value) => typeof value === 'string',
  number: (value) => Number.isFinite(value),
  boolean: (value) => typeof value === 'boolean',
  json: () => true,
  object: (value) => isPlainObject(value),
  array: (value) => Array.isArray(value),
};

const isReferenceValue = (field, value) => {
  if (!field.many) return isRecordId(value);
  return Array.isArray(value) && value.every(isRecordId);
};

const checkValue = (entity, field, value) => {
  if (value === null || value === undefined) {
    if (field.isNullable) return;
    throw schemaError(`${entity.name}.${field.name} is required`);
  }
  if (field.reference) {
    if (isReferenceValue(field, value)) return;
    throw schemaError(`${entity.name}.${field.name} must reference ids`);
  }
  const check = TYPE_CHECKS[field.type] ?? TYPE_CHECKS.json;
  if (!check(value)) {
    throw schemaError(`${entity.name}.${field.name} must be ${field.type}`);
  }
};

// Versioned records of a snapshot collection are versions with clocks
const hasVersions = (entity) =>
  entity.strategy === 'versioned' && entity.sync === 'snapshot';

const validateData = (entity, data) => {
  if (!isPlainObject(data)) throw schemaError('Record data must be an object');
  if (!isJson(data) || Object.hasOwn(data, '$type')) {
    throw schemaError('Invalid record data');
  }
  for (const field of entity.fields.values()) {
    checkValue(entity, field, data[field.name]);
  }
  if (!entity.isStrict) return;
  const keys = Object.keys(data);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    if (!entity.fields.has(key)) {
      throw schemaError(`Unknown field ${entity.name}.${key}`);
    }
  }
};

// views.js

const VIEW_EVENTS = ['change', 'delete', 'locked'];
const READ_ENTITY_SNAPSHOT = Symbol('read entity snapshot');
const LOCK_VIEW = Symbol('lock view');
const OPEN_VIEW_EDIT = Symbol('open view edit');
const CALL_LISTENER = Symbol('call listener');

const conflictError = (message) => codedError('ECONFLICT', message);

// The paths where two values differ, at the granularity of conflict
// paths: objects compare per field, anything else as a whole
const changedPaths = (before, after, place = [], found = []) => {
  if (sameJson(before, after)) return found;
  if (!isPlainObject(before) || !isPlainObject(after)) {
    found.push(place);
    return found;
  }
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  for (const key of keys) {
    const from = readField(before, [key]);
    const to = readField(after, [key]);
    changedPaths(from, to, place.concat(key), found);
  }
  return found;
};

const isPrefix = (short, long) => short.every((key, i) => long[i] === key);

const overlaps = (a, b) =>
  a.length <= b.length ? isPrefix(a, b) : isPrefix(b, a);

// `target` takes the value `source` has at each path, or loses it
const assignPaths = (target, source, paths) => {
  for (const path of paths) {
    let to = target;
    const last = path.length - 1;
    for (let i = 0; i < last; i++) {
      const key = path[i];
      if (!isPlainObject(to[key])) to[key] = {};
      to = to[key];
    }
    const value = readField(source, path);
    if (value === undefined) delete to[path[last]];
    else to[path[last]] = copyJson(value);
  }
  return target;
};

const fieldAccessor = (name, field) => ({
  get() {
    return this.readField(name, field);
  },
  set(value) {
    this.writeField(name, field, value);
  },
  enumerable: true,
  configurable: true,
});

class Reference {
  #storage = null;
  #id = '';
  #entity = '';

  constructor(storage, id, entity) {
    if (!isRecordId(id) || typeof entity !== 'string') {
      throw new TypeError('Invalid reference');
    }
    this.#storage = storage;
    this.#id = id;
    this.#entity = entity;
  }

  get id() {
    return this.#id;
  }

  get entity() {
    return this.#entity;
  }

  async record(options = {}) {
    const view = await this.#storage.record(this.#id, options);
    if (view && view.entity !== this.#entity) return null;
    return view;
  }

  toJSON() {
    return this.#id;
  }
}

const toReference = (storage, field, id) => {
  if (id === undefined) return id;
  if (!isRecordId(id)) return null;
  return new Reference(storage, id, field.reference);
};

class Record {
  #storage = null;
  #id = '';
  #entity = null;
  #revision = '';
  #data = null;
  #pending = new Map();
  #baseRevision = null;
  #heads = [];
  // The base of the pending edits: the heads shown when they began
  #editHeads = null;
  // While saves are in flight: the heads shown at the first edit made
  // meanwhile, and the revisions that landed meanwhile
  #saving = 0;
  // Edits made during a save: the heads and data the view showed at the
  // first of them, the fields they changed, and the paths each revision
  // that landed after it changed
  #savingEdit = null;
  #savingShown = null;
  #savingNames = new Set();
  #landed = new Map();
  #rebaseNext = false;
  // Saves run one after another: each reads its snapshot, base and options
  // once every earlier save of the view settled, and one with none before
  // it reads them at once
  #saves = null;
  #isDisposed = false;
  // A versioned view edits through a session on the heads it showed at
  // its first pending change (D11.5); a reservation is a session of its own
  #opening = null;
  #session = null;
  #renewing = false;
  #reservation = null;
  #listeners = new Map();
  #isDeleted = false;
  #isConflicted = false;
  #isLocked = false;
  #refreshing = null;

  constructor(storage, entity, snapshot) {
    this.#storage = storage;
    this.#entity = entity;
    this.#id = snapshot.id;
    this.#revision = snapshot.revision;
    this.#heads = snapshot.heads?.slice() ?? [];
    this.#data = copyJson(snapshot.data);
    this.#defineExtraFields();
  }

  // Schema fields live on the entity prototype; schema-free keys on instance
  #defineExtraFields() {
    const keys = Object.keys(this.#data ?? {});
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i];
      const isKnown = this.#entity.fields.has(key) || key in this;
      if (!isKnown) Object.defineProperty(this, key, fieldAccessor(key, null));
    }
  }

  get id() {
    return this.#id;
  }

  get entity() {
    return this.#entity.name;
  }

  get $type() {
    return this.#entity.name;
  }

  get revision() {
    return this.#revision;
  }

  get isDeleted() {
    return this.#isDeleted;
  }

  #assertResolved() {
    this.#assertOpen();
    if (this.#isConflicted) {
      throw conflictError(`Record ${this.#id} has competing heads`);
    }
  }

  #disposedError() {
    return codedError('ECLOSED', `Record view ${this.#id} is disposed`);
  }

  // A view of an encrypted record holds no data once it is locked with its
  // store or disposed: the app reads a new view
  #assertOpen() {
    if (this.#isLocked) throw lockedError();
    if (this.#isDisposed && this.#entity.encrypt) throw this.#disposedError();
  }

  readField(name, field) {
    this.#assertResolved();
    const value = this.#pending.has(name)
      ? this.#pending.get(name).value
      : this.#data?.[name];
    if (!field?.reference) {
      // Stored and pending values are already canonical JSON: copy only objects
      const isObject = typeof value === 'object' && value !== null;
      return isObject ? copyJson(value) : value;
    }
    if (!field.many || value === null || value === undefined) {
      return toReference(this.#storage, field, value);
    }
    return value.map((id) => toReference(this.#storage, field, id));
  }

  writeField(name, field, value) {
    this.#assertOpen();
    if (this.#isDeleted) {
      throw codedError('ENOTFOUND', `Record ${this.#id} is deleted`);
    }
    if (
      typeof name !== 'string' ||
      name === '$type' ||
      RESERVED_KEYS.includes(name)
    ) {
      throw new TypeError('Invalid record field');
    }
    let next = value;
    if (field?.reference && value !== null && value !== undefined) {
      if (field.many && !Array.isArray(value)) {
        throw new TypeError('Expected an array of references');
      }
      const convert = (item) => {
        if (isRecordId(item)) return item;
        const isReference = item instanceof Reference || item instanceof Record;
        if (isReference && item.entity === field.reference) return item.id;
        throw new TypeError('Expected a record, reference or id');
      };
      next = field.many ? value.map(convert) : convert(value);
    }
    const assigned = next === undefined ? undefined : copyJson(next);
    if (this.#pending.size === 0) {
      this.#baseRevision = this.#revision;
      this.#editHeads = this.#heads.slice();
      const isVersioned = this.#entity.strategy === 'versioned';
      if (isVersioned && !this.#isDisposed) this.#prepareEdit(true);
    } else {
      this.#keepAlive();
    }
    if (this.#saving > 0) this.#noteSavingEdit(name);
    this.#pending.set(name, { value: assigned });
  }

  #noteSavingEdit(name) {
    if (!this.#savingEdit) {
      this.#savingEdit = this.#heads.slice();
      const shown = { ...this.#data };
      for (const [key, { value }] of this.#pending) shown[key] = value;
      this.#savingShown = shown;
    }
    this.#savingNames.add(name);
  }

  // Each change that starts pending edits moves the session to the heads
  // the view shows then (`rebase`), so it never stays on a base this view
  // already saved past. A save makes sure the session is live: an expired
  // or released one opens again on the base of the pending edits, so a
  // concurrent change still conflicts; a base gone meanwhile rejects with
  // ECONFLICT and keeps them. Calls chain, and a save waits for them. A
  // failure stays for that save to report
  #prepareEdit(rebase) {
    const storage = this.#storage;
    this.#editHeads ??= this.#heads.slice();
    const heads = this.#editHeads;
    const previous = this.#opening ?? Promise.resolve(null);
    const opening = previous
      .catch(() => null)
      .then((session) =>
        storage[OPEN_VIEW_EDIT](this.#id, this.entity, heads, session, rebase),
      );
    opening.then(
      (session) => {
        if (this.#opening === opening) this.#session = session;
      },
      () => {
        if (this.#opening === opening) this.#forgetEdit();
      },
    );
    this.#opening = opening;
  }

  #forgetEdit() {
    this.#opening = null;
    this.#session = null;
  }

  // While edits go on, the session renews in its second half, so a long
  // edit keeps its base; a save renews it too
  #keepAlive() {
    const session = this.#session;
    if (!session || this.#renewing) return;
    const remaining = session.expires - Date.now();
    if (remaining <= 0 || remaining > EDIT_DURATION / 2) return;
    this.#renewing = true;
    const done = () => {
      this.#renewing = false;
    };
    session.renew().then(done, done);
  }

  data() {
    this.#assertResolved();
    const result = { ...this.#data };
    for (const [key, { value }] of this.#pending) {
      if (value === undefined) delete result[key];
      else result[key] = value;
    }
    return copyJson(result);
  }

  delta() {
    this.#assertOpen();
    const result = {};
    for (const entry of this.#pending) {
      const { value } = entry[1];
      result[entry[0]] = value === undefined ? undefined : copyJson(value);
    }
    return result;
  }

  // A locked or disposed view never queues a save: it rejects at once
  save() {
    if (this.#isLocked || this.#isDisposed) return this.#saveNow();
    const earlier = this.#saves;
    const run = earlier ? earlier.then(() => this.#saveNow()) : this.#saveNow();
    const settled = run.then(
      () => {},
      () => {},
    );
    this.#saves = settled;
    settled.then(() => {
      if (this.#saves === settled) this.#saves = null;
    });
    return run;
  }

  // A save queued when the view is disposed settles without writing
  async #saveNow() {
    this.#assertResolved();
    if (this.#isDisposed) throw this.#disposedError();
    if (this.#pending.size === 0) return this.#revision;
    const snapshot = new Map(this.#pending);
    // Pending values are private copies, and storage copies what it keeps
    const delta = {};
    for (const [name, { value }] of snapshot) delta[name] = value;
    if (this.#saving === 0) {
      this.#savingEdit = null;
      this.#savingShown = null;
      this.#savingNames.clear();
      this.#landed.clear();
    }
    this.#saving++;
    try {
      const options = await this.#saveOptions();
      const revision = await this.#write(delta, options);
      if (revision === false) {
        throw conflictError(`Record ${this.#id} changed concurrently`);
      }
      for (const entry of snapshot) {
        const name = entry[0];
        const isUnchanged = this.#pending.get(name) === entry[1];
        if (isUnchanged) this.#pending.delete(name);
      }
      this.#baseRevision = this.#pending.size === 0 ? null : revision;
      this.#afterSave(revision);
      return revision;
    } finally {
      this.#saving--;
    }
  }

  // Edits made during a save were made on the heads shown then. When
  // another write that landed after them changed a path they changed, the
  // save may have merged a change they never saw: the next save goes back
  // to those heads, so the three-way merge sees it. Otherwise they go on
  // from what the save wrote, each on the current value of its field
  #afterSave(revision) {
    if (this.#pending.size === 0) {
      this.#editHeads = null;
      return;
    }
    const edited = this.#savingEdit ? this.#savingPaths() : new Map();
    const foreign = [];
    for (const [other, paths] of this.#landed) {
      if (other !== revision) foreign.push(...paths);
    }
    const isTouched = Array.from(edited.values()).some((paths) =>
      paths.some((path) => foreign.some((other) => overlaps(path, other))),
    );
    if (isTouched) {
      this.#editHeads = this.#savingEdit;
      this.#rebaseNext = true;
      return;
    }
    const isShown = !this.#isConflicted && this.#data !== null;
    let isRebuilt = false;
    for (const [name, paths] of isShown ? edited : []) {
      const stored = this.#data[name];
      const current = {};
      if (stored !== undefined) current[name] = copyJson(stored);
      const shown = this.#pending.get(name).value;
      const value = assignPaths(current, { [name]: shown }, paths)[name];
      if (sameJson(value, shown)) continue;
      this.#pending.set(name, { value });
      isRebuilt = true;
    }
    if (!this.#rebaseNext) this.#editHeads = this.#heads.slice();
    // A rebuilt field shows another writer's change the view did not show
    if (isRebuilt) {
      this.#emit('change', { id: this.#id, revision: this.#revision });
    }
  }

  // The paths each field still pending changed since the save started
  #savingPaths() {
    const result = new Map();
    for (const name of this.#savingNames) {
      const entry = this.#pending.get(name);
      if (!entry) continue;
      const before = this.#savingShown[name];
      result.set(name, changedPaths(before, entry.value, [name]));
    }
    return result;
  }

  // A versioned view writes on its session's base, so a concurrent change
  // merges or leaves the view conflicted; a mutable one on its revision
  async #saveOptions() {
    const { entity } = this;
    if (this.#entity.strategy !== 'versioned') {
      return { revision: this.#baseRevision, entity };
    }
    const rebase = this.#rebaseNext;
    this.#rebaseNext = false;
    this.#prepareEdit(rebase);
    const session = await this.#opening;
    return { edit: session.session, entity };
  }

  // A save whose session or base is gone reports it, and the next save
  // opens a session again on the heads the view shows then
  async #write(delta, options) {
    try {
      return await this.#storage.update(this.#id, delta, options);
    } catch (error) {
      const isGone = options.edit !== undefined && isGoneError(error);
      if (isGone && this.#session?.session === options.edit) {
        this.#session.release().catch(() => {});
        this.#forgetEdit();
      }
      throw error;
    }
  }

  // An advisory reservation of the whole record, never a write lock;
  // `dispose` releases it
  async reserve(options = {}) {
    this.#assertOpen();
    const { duration, signal } = options;
    const settings = { reserve: true, duration, signal, entity: this.entity };
    const session = await this.#storage.edit(this.#id, settings);
    if (this.#isDisposed) {
      await session.release();
      return session;
    }
    const previous = this.#reservation;
    this.#reservation = session;
    if (previous) await previous.release();
    return session;
  }

  // The conflict of a versioned record, or null
  conflict(options = {}) {
    this.#assertOpen();
    return this.#storage.conflict(this.#id, options);
  }

  // Sessions end with the view, the edit session once a save in flight is
  // done with it; a failure only leaves them to expire
  #releaseSessions() {
    const opening = this.#opening;
    const reservation = this.#reservation;
    this.#forgetEdit();
    this.#reservation = null;
    const release = (session) => session?.release().catch(() => {});
    const saved = this.#saves ?? Promise.resolve();
    if (opening) saved.then(() => opening.then(release, () => {}));
    release(reservation);
  }

  async delete() {
    const options = { entity: this.entity, revision: this.#revision };
    return this.#storage.delete(this.#id, options);
  }

  async refresh(options = {}) {
    this.#assertOpen();
    const { signal } = options;
    const storage = this.#storage;
    const pending = storage[READ_ENTITY_SNAPSHOT](
      this.#id,
      this.entity,
      signal,
    );
    this.#refreshing = pending;
    try {
      const snapshot = await pending;
      if (this.#refreshing !== pending) return;
      // The snapshot contains a private copy for the view to keep.
      if (snapshot) this.#applySnapshot(snapshot, undefined, (data) => data);
      else this.applyDelete();
    } catch (error) {
      if (this.#refreshing === pending && error?.code === 'ECONFLICT') {
        this.#isConflicted = true;
      }
      throw error;
    } finally {
      if (this.#refreshing === pending) this.#refreshing = null;
    }
  }

  applyCommit(snapshot, event) {
    this.#refreshing = null;
    this.#applySnapshot(snapshot, event, copyJson);
  }

  #applySnapshot(snapshot, event, own) {
    const isConflicted =
      this.#entity.strategy === 'versioned' &&
      (snapshot.data === null || snapshot.heads?.length > 1);
    const isCurrent =
      this.#revision === snapshot.revision &&
      this.#isConflicted === isConflicted &&
      !this.#isDeleted;
    if (isCurrent) return;
    if (this.#saving > 0 && this.#savingEdit) {
      const paths = changedPaths(this.#data, snapshot.data);
      this.#landed.set(snapshot.revision, paths);
    }
    this.#isDeleted = false;
    this.#isConflicted = isConflicted;
    this.#revision = snapshot.revision;
    this.#heads = snapshot.heads?.slice() ?? [];
    this.#data = isConflicted ? null : own(snapshot.data);
    this.#defineExtraFields();
    this.#emit(
      'change',
      event ?? { id: this.#id, revision: snapshot.revision },
    );
  }

  applyDelete(event) {
    this.#refreshing = null;
    if (this.#isDeleted) return;
    this.#isDeleted = true;
    this.#isConflicted = false;
    this.#data = null;
    this.#pending.clear();
    this.#baseRevision = null;
    this.#emit('delete', event ?? { id: this.#id });
  }

  on(name, listener) {
    if (!VIEW_EVENTS.includes(name)) {
      throw new TypeError(`Unknown event ${name}`);
    }
    if (typeof listener !== 'function') throw new TypeError('Invalid listener');
    nestedSet(this.#listeners, name).add(listener);
    return this;
  }

  off(name, listener) {
    if (listener) this.#listeners.get(name)?.delete(listener);
    else this.#listeners.delete(name);
    return this;
  }

  // Every value the view holds, also those a save in flight compares
  #dropData() {
    this.#refreshing = null;
    this.#data = null;
    this.#pending.clear();
    this.#baseRevision = null;
    this.#savingEdit = null;
    this.#savingShown = null;
    this.#savingNames.clear();
    this.#landed.clear();
  }

  // A later lock does not reach a disposed view, so an encrypted one drops
  // its data here
  dispose() {
    this.#isDisposed = true;
    if (this.#entity.encrypt) this.#dropData();
    this.#listeners.clear();
    this.#releaseSessions();
    this.#storage.releaseView(this.#id, this);
  }

  // The store locked: drop decrypted and pending data, tell listeners once
  // and stop receiving changes
  [LOCK_VIEW]() {
    if (this.#isLocked) return;
    this.#isLocked = true;
    this.#dropData();
    this.#emit('locked', { id: this.#id });
    this.dispose();
  }

  #emit(name, event) {
    const listeners = this.#listeners.get(name);
    if (!listeners) return;
    const storage = this.#storage;
    for (const listener of listeners) storage[CALL_LISTENER](listener, event);
  }
}

const viewClasses = new WeakMap();

const viewClassOf = (entity) => {
  let ViewClass = viewClasses.get(entity);
  if (ViewClass) return ViewClass;
  ViewClass = class extends Record {};
  for (const field of entity.fields.values()) {
    const accessor = fieldAccessor(field.name, field);
    Object.defineProperty(ViewClass.prototype, field.name, accessor);
  }
  viewClasses.set(entity, ViewClass);
  return ViewClass;
};

const createView = (storage, entity, snapshot) => {
  const ViewClass = viewClassOf(entity);
  return new ViewClass(storage, entity, snapshot);
};

class Collection {
  #storage = null;
  #name = '';

  constructor(storage, name) {
    this.#storage = storage;
    this.#name = name;
  }

  get name() {
    return this.#name;
  }

  async insert(data, options = {}) {
    const entity = this.#name;
    const id = await this.#storage.insert(data, { ...options, entity });
    return this.#storage.record(id);
  }

  // Whether id is a live record of this collection, for has and delete
  async #owns(id) {
    const meta = await this.#storage.metadata(id);
    return meta?.entity === this.#name && !meta.deleted;
  }

  async get(id) {
    const snapshot = await this.#storage[READ_ENTITY_SNAPSHOT](id, this.#name);
    return snapshot ? snapshot.data : null;
  }

  has(id) {
    return this.#owns(id);
  }

  async set(id, data, options = {}) {
    return this.#storage.set(id, data, { ...options, entity: this.#name });
  }

  async update(id, delta, options = {}) {
    return this.#storage.update(id, delta, { ...options, entity: this.#name });
  }

  async delete(id) {
    const isOwned = await this.#owns(id);
    if (!isOwned) return false;
    const result = await this.#storage.delete(id, { entity: this.#name });
    return result !== false;
  }

  async record(id, options = {}) {
    const view = await this.#storage.record(id, options);
    return view?.entity === this.#name ? view : null;
  }

  query(query = {}) {
    return this.#storage.query({ ...query, entity: this.#name });
  }
}

// indexes.js

// Key encoding: a tuple is the concatenation of its element encodings.
// Element = tag + body. Tags order the types:
//   0 missing (field absent) < 1 null < 2 false < 3 true < 4 number
//   < 5 string
// number: 16 hex digits of the IEEE-754 bits with the sign handled so hex
//   order is numeric order (-0 is encoded as 0)
// string: body with U+0000 escaped as U+0000 U+0001, closed by the
//   terminator U+0000 U+0000, so a prefix sorts before its extensions
// Comparing encoded strings by UTF-16 code units (IndexedDB string order)
// gives the typed order; a shorter tuple sorts before its extensions.
const TAG_MISSING = '0';
const TAG_NULL = '1';
const TAG_FALSE = '2';
const TAG_TRUE = '3';
const TAG_NUMBER = '4';
const TAG_STRING = '5';
const TAG_END = '6';
const TERMINATOR = '\u0000\u0000';
const KEY_MAX = '￿';
const MAX_KEYS_PER_RECORD = 1000;
const MAX_FIELDS = 8;
const MAX_TOKEN_LENGTH = 64;
const MAX_TOKENS = 1000;
const CATCH_UP_BATCH = 64;
const SEPARATOR = /[^\p{L}\p{N}]+/u;
const CLASS_BOUNDS = {
  null: [TAG_NULL, TAG_FALSE],
  boolean: [TAG_FALSE, TAG_NUMBER],
  number: [TAG_NUMBER, TAG_STRING],
  string: [TAG_STRING, TAG_END],
};
const NUMBER_VIEW = new DataView(new ArrayBuffer(8));

const encodeNumber = (value) => {
  NUMBER_VIEW.setFloat64(0, value === 0 ? 0 : value);
  let high = NUMBER_VIEW.getUint32(0);
  let low = NUMBER_VIEW.getUint32(4);
  if (high >= 0x80000000) {
    high = ~high >>> 0;
    low = ~low >>> 0;
  } else {
    high += 0x80000000;
  }
  return high.toString(16).padStart(8, '0') + low.toString(16).padStart(8, '0');
};

const escapeString = (value) => value.replaceAll('\u0000', '\u0000\u0001');

const encodeElement = (value) => {
  if (value === undefined) return TAG_MISSING;
  if (value === null) return TAG_NULL;
  if (value === false) return TAG_FALSE;
  if (value === true) return TAG_TRUE;
  if (typeof value === 'number' && Number.isFinite(value)) {
    return TAG_NUMBER + encodeNumber(value);
  }
  if (typeof value === 'string') {
    return TAG_STRING + escapeString(value) + TERMINATOR;
  }
  throw new TypeError('Value cannot be an index key');
};

const encodeKey = (tuple) => {
  let key = '';
  for (let i = 0; i < tuple.length; i++) key += encodeElement(tuple[i]);
  return key;
};

const isScalar = (value) => {
  const type = typeof value;
  if (value === null || type === 'boolean' || type === 'string') return true;
  return type === 'number' && Number.isFinite(value);
};

const classOf = (value) => (value === null ? 'null' : typeof value);

const afterKeyPrefix = (prefix) => {
  for (let i = prefix.length - 1; i >= 0; i--) {
    const code = prefix.charCodeAt(i);
    if (code < 0xffff) {
      return prefix.slice(0, i) + String.fromCharCode(code + 1);
    }
  }
  return TAG_END;
};

// Bounds of a key range: tuple prefix, optional range on the next element,
// optional string prefix on the next element. Strings compared as keys:
// lower <= key (or <), key <= upper (or <)
const keyBounds = (prefix, range = null, startsWith = null) => {
  const head = encodeKey(prefix);
  let lower = head;
  let upper = head + KEY_MAX;
  let isLowerOpen = false;
  let isUpperOpen = false;
  if (range) {
    const { gt, gte, lt, lte } = range;
    const from = gte !== undefined ? gte : gt;
    const to = lte !== undefined ? lte : lt;
    if (from !== undefined) {
      const element = encodeElement(from);
      isLowerOpen = gte === undefined;
      lower = head + element + (isLowerOpen ? KEY_MAX : '');
    } else if (to !== undefined) {
      lower = head + CLASS_BOUNDS[classOf(to)][0];
    }
    if (to !== undefined) {
      const element = encodeElement(to);
      isUpperOpen = lte === undefined;
      upper = head + element + (isUpperOpen ? '' : KEY_MAX);
    } else if (from !== undefined) {
      upper = head + CLASS_BOUNDS[classOf(from)][1];
      isUpperOpen = true;
    }
  }
  // A continuation can narrow a string prefix from either side.
  if (startsWith !== null) {
    const start = head + TAG_STRING + escapeString(startsWith);
    const end = afterKeyPrefix(start);
    if (start > lower) {
      lower = start;
      isLowerOpen = false;
    }
    if (end <= upper) {
      upper = end;
      isUpperOpen = true;
    }
  }
  return { lower, upper, isLowerOpen, isUpperOpen };
};

const inBounds = (key, bounds) => {
  if (bounds.isLowerOpen ? key <= bounds.lower : key < bounds.lower) {
    return false;
  }
  return bounds.isUpperOpen ? key < bounds.upper : key <= bounds.upper;
};

const tokenClip = (part, maxLength) => {
  if (part.length <= maxLength) return part;
  const clipped = part.slice(0, maxLength);
  const last = clipped.charCodeAt(maxLength - 1);
  const isHigh = last >= 0xd800 && last <= 0xdbff;
  return isHigh ? clipped.slice(0, maxLength - 1) : clipped;
};

const tokenize = (text, limits = {}) => {
  const maxLength = limits.maxLength ?? MAX_TOKEN_LENGTH;
  const maxTokens = limits.maxTokens ?? MAX_TOKENS;
  const parts = text.normalize('NFKC').toLowerCase().split(SEPARATOR);
  const seen = new Set();
  const tokens = [];
  for (let i = 0; i < parts.length && tokens.length < maxTokens; i++) {
    if (parts[i] === '') continue;
    const token = tokenClip(parts[i], maxLength);
    if (token === '' || seen.has(token)) continue;
    seen.add(token);
    tokens.push(token);
  }
  return tokens;
};

const elementKeys = (value, isUnique) => {
  const items = Array.isArray(value) ? value : [value];
  const keys = new Set();
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (item !== undefined && !isScalar(item)) continue;
    keys.add(encodeElement(item));
    if (keys.size > MAX_KEYS_PER_RECORD) {
      throw codedError('ELIMIT', 'Too many index keys for one record');
    }
  }
  if (keys.size === 0) keys.add(TAG_MISSING);
  if (isUnique) {
    keys.delete(TAG_MISSING);
    keys.delete(TAG_NULL);
  }
  return [...keys];
};

const expandKeys = (definition, data, isUnique) => {
  let keys = [''];
  for (let i = 0; i < definition.fields.length; i++) {
    const value = readField(data, definition.fields[i]);
    const parts = elementKeys(value, isUnique);
    if (keys.length * parts.length > MAX_KEYS_PER_RECORD) {
      throw codedError('ELIMIT', 'Too many index keys for one record');
    }
    const next = [];
    for (let j = 0; j < keys.length; j++) {
      for (let k = 0; k < parts.length; k++) next.push(keys[j] + parts[k]);
    }
    keys = next;
  }
  return keys;
};

const valueKeys = (definition, data) => expandKeys(definition, data, false);

const referenceKeys = (definition, data) => {
  const value = readField(data, definition.fields[0]);
  const items = Array.isArray(value) ? value : [value];
  const ids = new Set();
  for (let i = 0; i < items.length; i++) {
    if (typeof items[i] === 'string') ids.add(items[i]);
    if (ids.size > MAX_KEYS_PER_RECORD) {
      throw codedError('ELIMIT', 'Too many reference keys for one record');
    }
  }
  return [...ids].map((id) => encodeKey([id]));
};

const textOf = (value, parts) => {
  if (typeof value === 'string') parts.push(value);
  if (!Array.isArray(value)) return;
  for (let i = 0; i < value.length; i++) {
    if (typeof value[i] === 'string') parts.push(value[i]);
  }
};

const textTokens = (definition, data, limits) => {
  const parts = [];
  for (let i = 0; i < definition.fields.length; i++) {
    textOf(readField(data, definition.fields[i]), parts);
  }
  return tokenize(parts.join('\n'), limits);
};

const textKeys = (definition, data) => {
  const tokens = textTokens(definition, data);
  return tokens.map((token) => encodeKey([token]));
};

const ENTRY_BUILDERS = {
  value: valueKeys,
  reference: referenceKeys,
  text: textKeys,
};

const indexEntries = (definition, data) =>
  ENTRY_BUILDERS[definition.kind](definition, data);

// Keys taking part in the uniqueness rule: tuples with a null or missing
// component never conflict (SQL-like), the rest are exact tuples
const uniqueEntries = (definition, data) => {
  if (!definition.unique) return [];
  return expandKeys(definition, data, true);
};

const isFieldName = (name) => {
  if (typeof name !== 'string' || name === '') return false;
  const path = name.split('.');
  for (let i = 0; i < path.length; i++) {
    if (path[i] === '' || RESERVED_KEYS.includes(path[i])) return false;
  }
  return true;
};

const parseDeclaration = (raw) => {
  if (typeof raw === 'string') return { fields: [raw] };
  const isObject = typeof raw === 'object' && raw !== null;
  if (!isObject || !Array.isArray(raw.fields)) {
    throw new TypeError('Invalid index declaration');
  }
  return raw;
};

const createDefinition = (entity, kind, paths, flags) => {
  const names = paths.map((path) => path.join('.'));
  const name = flags.name ?? `${entity}.${names.join('.')}`;
  return { name, entity, fields: paths, unique: flags.unique === true, kind };
};

const declaredDefinition = (entity, raw) => {
  const declaration = parseDeclaration(raw);
  const { fields } = declaration;
  const isValid = fields.length > 0 && fields.length <= MAX_FIELDS;
  if (!isValid || !fields.every(isFieldName)) {
    throw new TypeError(`Invalid index fields in ${entity}`);
  }
  const hasName = declaration.name !== undefined;
  if (hasName && !isFieldName(declaration.name)) {
    throw new TypeError(`Invalid index name in ${entity}`);
  }
  const paths = fields.map((field) => field.split('.'));
  const kind = declaration.text === true ? 'text' : 'value';
  if (kind === 'text' && declaration.unique) {
    throw new TypeError('Text index cannot be unique');
  }
  return createDefinition(entity, kind, paths, declaration);
};

// Declared indexes, a reference index per reference field and one text
// index over every text path of a normalized entity
const entityDefinitions = (entity) => {
  const { name } = entity;
  const definitions = [];
  const texts = new Map();
  for (const raw of entity.indexes) {
    const definition = declaredDefinition(name, raw);
    if (definition.kind === 'text') {
      for (const path of definition.fields) texts.set(path.join('.'), path);
      continue;
    }
    // A declared scalar contributes exactly one key, even for null or a
    // missing optional field. Only these indexes can count and page rows.
    const [path] = definition.fields;
    const field = entity.fields.get(path[0]);
    if (definition.fields.length === 1 && path.length === 1 && field) {
      definition.ordered =
        !field.many && ['string', 'number', 'boolean'].includes(field.type);
    }
    definitions.push(definition);
  }
  for (const field of entity.fields.values()) {
    if (field.isText) texts.set(field.name, [field.name]);
    if (!field.reference) continue;
    const paths = [[field.name]];
    const definition = createDefinition(name, 'reference', paths, {});
    const isCovered = definitions.some((item) => item.name === definition.name);
    if (!isCovered) definitions.push(definition);
  }
  if (texts.size > 0) {
    const flags = { name: `${name}.$text` };
    const paths = [...texts.values()];
    definitions.push(createDefinition(name, 'text', paths, flags));
  }
  return definitions;
};

const normalizeIndexes = (entities) => {
  const definitions = [];
  const names = new Set();
  for (const entity of entities.values()) {
    const items = entityDefinitions(entity);
    for (let i = 0; i < items.length; i++) {
      if (names.has(items[i].name)) {
        throw new TypeError(`Duplicate index ${items[i].name}`);
      }
      names.add(items[i].name);
      definitions.push(items[i]);
    }
  }
  return definitions;
};

const keyIndex = (sorted, key) => partitionPoint(sorted, (item) => item < key);

// Keep the same order as the browser indexes. Scope precedes the value for
// a scoped search, and the public id breaks ties in both orders.
const compareIndexRows = (a, b, scoped) => {
  if (scoped && a.scope !== b.scope) return a.scope < b.scope ? -1 : 1;
  if (a.key !== b.key) return a.key < b.key ? -1 : 1;
  if (a.id === b.id) return 0;
  return a.id < b.id ? -1 : 1;
};

class MemoryTable {
  constructor() {
    this.entries = new Map();
    this.sorted = null;
    this.orders = null;
  }

  // Only an order that has served a page needs maintaining.
  changeOrder(key, id, scope, insert) {
    if (!this.orders) return;
    const row = { key, id, scope };
    for (const [scoped, rows] of this.orders) {
      const at = partitionPoint(
        rows,
        (item) => compareIndexRows(item, row, scoped) < 0,
      );
      if (insert) rows.splice(at, 0, row);
      else rows.splice(at, 1);
    }
  }

  add(key, id, scope) {
    this.changeOrder(key, id, scope, true);
    const ids = this.entries.get(key);
    if (ids) return void ids.add(id);
    this.entries.set(key, new Set([id]));
    if (!this.sorted) return;
    this.sorted.splice(keyIndex(this.sorted, key), 0, key);
  }

  remove(key, id, scope) {
    this.changeOrder(key, id, scope, false);
    const ids = this.entries.get(key);
    if (!ids) return;
    ids.delete(id);
    if (ids.size > 0) return;
    this.entries.delete(key);
    if (!this.sorted) return;
    this.sorted.splice(keyIndex(this.sorted, key), 1);
  }

  keys() {
    if (!this.sorted) this.sorted = [...this.entries.keys()].sort();
    return this.sorted;
  }

  // The two orders can share their row objects.
  orderedRows(scoped, owned) {
    this.orders ??= new Map();
    if (this.orders.has(scoped)) return this.orders.get(scoped);
    const other = this.orders.get(!scoped);
    const rows = other ? other.slice() : [];
    if (!other) {
      for (const [key, ids] of this.entries) {
        for (const id of ids) {
          rows.push({ key, id, scope: owned.get(id).scope });
        }
      }
    }
    rows.sort((a, b) => compareIndexRows(a, b, scoped));
    this.orders.set(scoped, rows);
    return rows;
  }

  page({ bounds, scope, offset, limit }, owned) {
    const scoped = scope !== null;
    const rows = this.orderedRows(scoped, owned);
    const boundary = (value, inclusive) =>
      partitionPoint(rows, (item) => {
        if (scoped && item.scope !== scope) return item.scope < scope;
        return inclusive ? item.key <= value : item.key < value;
      });
    const first = boundary(bounds.lower, bounds.isLowerOpen);
    const end = boundary(bounds.upper, !bounds.isUpperOpen);
    const start = first + offset;
    const ids = rows
      .slice(start, Math.min(start + limit, end))
      .map((row) => row.id);
    return { ids, total: Math.max(0, end - first) };
  }
}

// Hydration checks the full text predicate, including intersections.
const indexKeyFilter = (query) => {
  if (query.tokens) {
    const tokens = new Set(query.tokens.map((token) => encodeKey([token])));
    return (key) => tokens.has(key);
  }
  if (query.eq) {
    const value = encodeKey(query.eq);
    return (key) => key === value;
  }
  const bounds = keyBounds(query.prefix ?? [], query.range, query.startsWith);
  return (key) => inBounds(key, bounds);
};

function* rangeSets(table, bounds) {
  const sorted = table.keys();
  const { lower } = bounds;
  let i = bounds.isLowerOpen
    ? partitionPoint(sorted, (item) => item <= lower)
    : keyIndex(sorted, lower);
  for (; i < sorted.length && inBounds(sorted[i], bounds); i++) {
    yield table.entries.get(sorted[i]);
  }
}

// Id sets of the keys a lookup matches; text AND keeps ids found in all sets
const matchedSets = (table, query) => {
  const idsOf = (key) => table.entries.get(key) ?? new Set();
  if (query.tokens) {
    const sets = query.tokens.map((token) => idsOf(encodeKey([token])));
    if (query.mode === 'or') return sets;
    const [smallest, ...rest] = sets.toSorted((a, b) => a.size - b.size);
    if (!smallest) return [];
    return [smallest.values().filter((id) => rest.every((set) => set.has(id)))];
  }
  if (query.eq) return [idsOf(encodeKey(query.eq))];
  return rangeSets(
    table,
    keyBounds(query.prefix ?? [], query.range, query.startsWith),
  );
};

// Distinct ids whose slot is after `after`, in set order, up to limit + 1
const collectIds = (sets, after, limit, slots) => {
  const found = new Set();
  for (const ids of sets) {
    for (const id of ids) {
      if (after !== undefined && slots.get(id) <= after) continue;
      found.add(id);
      if (found.size > limit) return [...found];
    }
  }
  return [...found];
};

// Keys per record and index. Never persisted: the generation stays -1, so
// every IndexSet open builds it.
class MemoryIndex {
  generation = -1;
  tables = new Map();
  owned = new Map();
  slots = new Map();
  unordered = new Set();
  sortedIds = null;

  // Nothing is persisted, so an opened index is always unbuilt
  open() {
    this.generation = -1;
    return Promise.resolve();
  }

  clear() {
    this.tables.clear();
    this.owned.clear();
    this.slots.clear();
    this.unordered.clear();
    this.sortedIds = null;
  }

  async build(records) {
    this.clear();
    try {
      for await (const [id, keys, scope] of records) {
        this.apply(id, keys, undefined, scope);
      }
    } catch (error) {
      this.clear();
      throw error;
    }
  }

  // Touches only the keys that changed: sorted key lists splice per change
  apply(id, keys, generation, scope) {
    const old = this.owned.get(id);
    for (const [name, list] of old?.keys ?? []) {
      const kept = new Set(keys.get(name));
      const table = this.tables.get(name);
      for (const key of list) {
        if (!kept.has(key)) table.remove(key, id, old.scope);
      }
    }
    for (const [name, list] of keys) {
      let table = this.tables.get(name);
      if (!table) {
        table = new MemoryTable();
        this.tables.set(name, table);
      }
      const had = new Set(old?.keys.get(name));
      for (const key of list) if (!had.has(key)) table.add(key, id, scope);
    }
    if (!!old !== keys.size > 0) this.sortedIds = null;
    if (keys.size > 0) {
      this.owned.set(id, { keys, scope });
      if (!old) this.slots.set(id, recordSlot(id));
    } else {
      this.owned.delete(id);
      this.slots.delete(id);
    }
  }

  lookup(name, query) {
    const table = this.tables.get(name) ?? new MemoryTable();
    if (query.bounds) return table.page(query, this.owned);
    const { limit = Infinity, after } = query;
    const { slots } = this;
    const ids = collectIds(matchedSets(table, query), after, limit, slots);
    const truncated = ids.length > limit;
    return { ids: truncated ? ids.slice(0, limit) : ids, truncated, slots };
  }

  // One candidate per record even when several of its keys match.
  async *scanIds(name, query) {
    const matches = indexKeyFilter(query);
    const { slots } = this;
    this.sortedIds ??= [...this.owned.keys()].sort(
      (a, b) =>
        Number(slots.get(a) > slots.get(b)) -
        Number(slots.get(a) < slots.get(b)),
    );
    const ids = this.sortedIds;
    const start = query.after
      ? partitionPoint(ids, (id) => slots.get(id) <= query.after)
      : 0;
    for (let i = start; i < ids.length; i++) {
      const id = ids[i];
      if (this.owned.get(id)?.keys.get(name)?.some(matches)) yield id;
    }
  }

  conflicts(name, key, id) {
    const ids = this.tables.get(name)?.entries.get(key) ?? [];
    return [...ids].filter((item) => item !== id);
  }

  // Keys live in memory only: no disk, and the logical size is the text
  // length of keys and ids, not the engine's real footprint
  usage() {
    let entries = 0;
    let logical = 0;
    for (const table of this.tables.values()) {
      for (const [key, ids] of table.entries) {
        for (const id of ids) {
          entries++;
          logical += key.length + id.length;
        }
      }
    }
    return { medium: 'memory', entries, logical, observable: 0, allocated: 0 };
  }

  close() {
    this.clear();
  }
}

// Definitions and record keys over a backend: a memory index, or a persisted
// IndexedDB or file index that falls back to memory. Records come from
// `source`, and the commits a file index missed come from its journal
class IndexSet {
  constructor(definitions, backend, source) {
    this.backend = backend;
    this.source = source;
    this.byEntity = Map.groupBy(definitions, (item) => item.entity);
    this.ready = null;
  }

  definitionsOf(entity) {
    return this.byEntity.get(entity) ?? [];
  }

  // Index keys of a record by index name; none when data is null
  keysOf(entity, data) {
    const keys = new Map();
    if (data === null) return keys;
    for (const definition of this.definitionsOf(entity)) {
      // Before an explicit schema upgrade an older row may still contain
      // an array or object. Its keys cannot count or order records.
      if (definition.ordered) {
        const value = data[definition.fields[0][0]];
        if (value !== undefined && !isScalar(value)) {
          this.backend.unordered.add(definition.name);
        }
      }
      keys.set(definition.name, indexEntries(definition, data));
    }
    return keys;
  }

  async *records() {
    const filter = { entities: this.byEntity };
    for await (const { meta, data } of this.source.scan(filter)) {
      yield [meta.id, this.keysOf(meta.entity, data), meta.scope];
    }
  }

  invalidate() {
    this.ready = null;
    this.backend.generation = -1;
  }

  // A persisted index matching the storage sequence, or catching up with
  // it, follows commits from open; any other one is rebuilt on first use.
  // A store without commits is built at once, from records that are
  // normally absent, and then follows every write: no first query has to
  // read what was written before it. One ahead of the files, which lost a
  // commit it kept, forgets its generation: commits before that use would
  // otherwise reach it again. The backend learns the generation it opens
  // against: a file index behind it removes what a crash left
  async adopt() {
    const adopt = async () => {
      const target = this.source.generation();
      await this.backend.open(target);
      if (await this.#catchUp()) return true;
      if (target !== 0) return false;
      await this.backend.build(this.records(), target);
      return true;
    };
    const isCurrent = await adopt().catch(() => false);
    if (isCurrent) this.ready ??= Promise.resolve();
    else this.backend.generation = -1;
  }

  // The current value of each record changed after the saved generation,
  // in the order of their last change: a crash after any of them leaves a
  // generation the journal can catch up from again. True when current
  async #catchUp() {
    const { backend, source } = this;
    const target = source.generation();
    const { generation } = backend;
    if (generation === target) return true;
    const isBehind = generation >= 0 && generation < target;
    if (!isBehind || !backend.epoch) return false;
    const entries = await source.since(backend.epoch, generation);
    if (entries === null) return false;
    const latest = new Map();
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      if (!this.byEntity.has(entry.entity)) continue;
      latest.delete(entry.id);
      latest.set(entry.id, entry);
    }
    const changes = [...latest.values()];
    for (let i = 0; i < changes.length; i += CATCH_UP_BATCH) {
      const batch = changes.slice(i, i + CATCH_UP_BATCH);
      const items = await source.getMany(batch.map((entry) => entry.id));
      for (let j = 0; j < batch.length; j++) {
        const entry = batch[j];
        const item = items[j];
        const data = item ? item.data : null;
        const scope = item ? item.meta.scope : entry.scope;
        const keys = this.keysOf(entry.entity, data);
        await backend.apply(entry.id, keys, entry.seq, scope);
      }
    }
    backend.generation = target;
    return true;
  }

  // All callers hold the owner's record lock. Concurrent readers share an
  // initialization, while publication and recovery exclude readers.
  ensure() {
    this.ready ??= this.open().catch((error) => {
      this.ready = null;
      throw error;
    });
    return this.ready;
  }

  async open() {
    const target = this.source.generation();
    try {
      await this.backend.open(target);
      const isCurrent = await this.#catchUp().catch(() => false);
      if (!isCurrent) await this.backend.build(this.records(), target);
    } catch (error) {
      if (this.backend instanceof MemoryIndex) throw error;
      this.backend.close();
      this.backend = new MemoryIndex();
      await this.backend.build(this.records());
    }
  }

  // A damaged persisted index is never trusted: it is rebuilt and read
  // again once
  async read(read) {
    const ready = this.ensure();
    await ready;
    try {
      const result = await read();
      if (this.ready === ready) return result;
    } catch (error) {
      if (error?.code !== 'ECORRUPT') throw error;
      if (this.ready === ready) this.invalidate();
    }
    await this.ensure();
    return read();
  }

  lookup(name, query) {
    return this.read(() => {
      if (query.bounds && this.backend.unordered.has(name)) return null;
      return this.backend.lookup(name, query);
    });
  }

  async apply({ id, entity, after, generation, scope }) {
    if (!this.ready) return;
    try {
      await this.backend.apply(
        id,
        this.keysOf(entity, after),
        generation,
        scope,
      );
    } catch {
      this.invalidate();
    }
  }

  // Other records holding a unique key of data, as [index, id] pairs. The
  // index is current, so the caller only has to compare scopes. A record
  // with more keys than an index takes is refused here, before its commit:
  // after it, the failure would disable the index for every collection
  async conflicts(entity, data, id) {
    const definitions = this.definitionsOf(entity);
    for (const definition of definitions) {
      if (definition.kind !== 'text') indexEntries(definition, data);
    }
    const unique = definitions.filter((item) => item.unique);
    if (unique.length === 0) return [];
    return this.read(async () => {
      const found = [];
      for (const definition of unique) {
        const { name } = definition;
        for (const key of uniqueEntries(definition, data)) {
          const ids = await this.backend.conflicts(name, key, id);
          for (const other of ids) found.push([name, other]);
        }
      }
      return found;
    });
  }

  usage() {
    return this.backend.usage();
  }

  close() {
    return this.backend.close();
  }
}

// index-idb.js

// A new domain when the entry layout or the rows change: old databases
// rebuild
const IDB_DOMAIN = 'gs:index:6';
const IDB_VERSION = 3;
const IDB_BATCH = 200;
// Rows of all indexes one scan page reads in one transaction
const IDB_ROWS = 4096;
// IndexedDB orders every array after every string, so an empty array is
// above any slot or id; a string sentinel would be below some strings
const IDB_ABOVE = [];

const idbRequest = (operation) =>
  new Promise((resolve, reject) => {
    operation.onsuccess = () => resolve(operation.result);
    operation.onerror = () => reject(operation.error);
  });

// Entries are derived data: an older layout is dropped, not migrated
const idbSchema = (database) => {
  for (const name of [...database.objectStoreNames]) {
    database.deleteObjectStore(name);
  }
  const options = { keyPath: ['index', 'key', 'slot', 'id'] };
  const entries = database.createObjectStore('entries', options);
  entries.createIndex('slot', 'slot');
  // Only scalar rows have a scope, so text and multivalued keys do not
  // populate either order. Each order breaks ties by public id.
  entries.createIndex('ordered', ['index', 'key', 'id', 'scope']);
  entries.createIndex('scoped', ['index', 'scope', 'key', 'id']);
  database.createObjectStore('meta', { keyPath: 'name' });
};

const idbOpen = (name) =>
  new Promise((resolve, reject) => {
    const opening = indexedDB.open(name, IDB_VERSION);
    let blocked = false;
    opening.onupgradeneeded = () => idbSchema(opening.result);
    opening.onblocked = () => {
      blocked = true;
      reject(codedError('EBUSY', 'IndexedDB upgrade blocked'));
    };
    opening.onerror = () => reject(opening.error);
    opening.onsuccess = () => {
      const database = opening.result;
      if (blocked) {
        database.close();
        return;
      }
      database.onversionchange = () => database.close();
      resolve(database);
    };
  });

const idbDelete = (name) =>
  new Promise((resolve, reject) => {
    const deleting = indexedDB.deleteDatabase(name);
    deleting.onsuccess = () => resolve();
    deleting.onerror = () => reject(deleting.error);
    deleting.onblocked = () => {
      reject(codedError('EBUSY', 'IndexedDB delete blocked'));
    };
  });

// Only IDB requests may be awaited inside operate: no network, no crypto
const idbTransaction = async (database, mode, operate) => {
  const stores = ['entries', 'meta'];
  const transaction = database.transaction(stores, mode);
  const completion = new Promise((resolve, reject) => {
    transaction.oncomplete = resolve;
    transaction.onabort = () => {
      const reason = codedError(
        'EUNAVAILABLE',
        'IndexedDB transaction aborted',
      );
      reject(transaction.error ?? reason);
    };
  });
  completion.catch(() => {});
  try {
    const result = await operate(transaction);
    await completion;
    return result;
  } catch (error) {
    try {
      transaction.abort();
    } catch {
      // already finished
    }
    await completion.catch(() => {});
    throw error;
  }
};

const idbRange = (prefix, bounds) => {
  const empty =
    bounds.lower > bounds.upper ||
    (bounds.lower === bounds.upper &&
      (bounds.isLowerOpen || bounds.isUpperOpen));
  if (empty) return null;
  // Every suffix of a key lies between the key alone and key + IDB_ABOVE
  const lower = [...prefix, bounds.lower];
  const upper = [...prefix, bounds.upper];
  if (bounds.isLowerOpen) lower.push(IDB_ABOVE);
  if (!bounds.isUpperOpen) upper.push(IDB_ABOVE);
  return IDBKeyRange.bound(
    lower,
    upper,
    bounds.isLowerOpen,
    bounds.isUpperOpen,
  );
};

// Rows of one key whose slot is after `after`, or all of them
const idbExact = (name, key, after) =>
  IDBKeyRange.bound(
    after === undefined ? [name, key] : [name, key, after, IDB_ABOVE],
    [name, key, IDB_ABOVE],
    after !== undefined,
  );

const idbEntryKey = (name, key) => `${name}\u0000${key}`;

// Walk a cursor while visit returns true
const idbWalk = (request, visit) =>
  new Promise((resolve, reject) => {
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const cursor = request.result;
      if (cursor && visit(cursor)) cursor.continue();
      else resolve();
    };
  });

// Id to slot, read from the row key, so no reader hashes an id again
const distinctIdbIds = async (request, limit, after) => {
  const slots = new Map();
  await idbWalk(request, (cursor) => {
    const [, , slot, id] = cursor.key;
    if (after === undefined || slot > after) slots.set(id, slot);
    return slots.size <= limit;
  });
  return slots;
};

const rowsOf = (id, keys, scope, ordered) => {
  const rows = [];
  const slot = recordSlot(id);
  for (const [index, list] of keys) {
    for (const key of list) {
      const row = { index, key, slot, id };
      if (ordered.has(index)) row.scope = scope;
      rows.push(row);
    }
  }
  return rows;
};

// Up to IDB_BATCH distinct ids in slot order after `after`, from about
// IDB_ROWS rows of any index at most: a page ends between slots, at
// `last`, and `more` tells whether rows follow
const idbSlotPage = async (store, name, matches, after) => {
  const hasAfter = after !== undefined;
  const range = hasAfter ? IDBKeyRange.lowerBound(after, true) : undefined;
  const ids = [];
  let last = after;
  let rows = 0;
  let more = false;
  await idbWalk(store.index('slot').openKeyCursor(range), (cursor) => {
    const [index, key, slot, id] = cursor.primaryKey;
    const isFull = ids.length >= IDB_BATCH || rows >= IDB_ROWS;
    more = isFull && slot !== last;
    if (more) return false;
    rows++;
    last = slot;
    if (index === name && matches(key) && id !== ids.at(-1)) ids.push(id);
    return true;
  });
  return { ids, last, more };
};

const idbTextLookup = async (store, name, query, limit) => {
  const ranges = query.tokens.map((token) =>
    idbExact(name, encodeKey([token]), query.after),
  );
  if (query.mode === 'or') {
    const found = new Map();
    for (let i = 0; i < ranges.length && found.size <= limit; i++) {
      const cursor = store.openKeyCursor(ranges[i]);
      const slots = await distinctIdbIds(cursor, limit);
      for (const id of slots.keys()) found.set(id, slots.get(id));
    }
    const ids = [...found.keys()];
    return { ids, truncated: found.size > limit, slots: found };
  }
  if (ranges.length === 0) return { ids: [], truncated: false, slots: null };
  const counts = await Promise.all(
    ranges.map((range) => idbRequest(store.count(range))),
  );
  const smallest = counts.indexOf(Math.min(...counts));
  const slots = await distinctIdbIds(
    store.openKeyCursor(ranges[smallest]),
    limit,
  );
  const sample = [...slots.keys()];
  const ids = [];
  for (let i = 0; i < sample.length && i < limit; i++) {
    const id = sample[i];
    const slot = slots.get(id);
    const checks = query.tokens.map((token) =>
      idbRequest(store.getKey([name, encodeKey([token]), slot, id])),
    );
    const present = await Promise.all(checks);
    if (present.every(Boolean)) ids.push(id);
  }
  return { ids, truncated: sample.length > limit, slots };
};

const idbRangeFor = (name, query) => {
  if (query.eq) return idbExact(name, encodeKey(query.eq), query.after);
  const { prefix = [], range, startsWith } = query;
  const bounds = keyBounds(prefix, range, startsWith);
  return idbRange([name], bounds);
};

const idbOrderedPage = async (
  store,
  name,
  { scope, bounds, offset, limit },
) => {
  const scoped = scope !== null;
  const range = idbRange(scoped ? [name, scope] : [name], bounds);
  if (!range) return { ids: [], total: 0 };
  const index = store.index(scoped ? 'scoped' : 'ordered');
  const [total, keys] = await Promise.all([
    idbRequest(index.count(range)),
    limit === 0 ? [] : idbRequest(index.getAllKeys(range, offset + limit)),
  ]);
  // getAllKeys returns primary keys in secondary index order
  return { ids: keys.slice(offset).map((key) => key[3]), total };
};

const idbRowBytes = async (store) => {
  let total = 0;
  await idbWalk(store.openCursor(), (cursor) => {
    total += JSON.stringify(cursor.value).length;
    return true;
  });
  return total;
};

// The storage owner is the only writer, so the persisted generation is read
// once at open and written with each change. Every write transaction runs in
// a protected boundary: a replaced owner's write is refused
class IdbIndex {
  constructor(definitions, root, protect = (task) => task()) {
    this.definitions = definitions;
    this.ordered = new Set(
      definitions.filter((d) => d.ordered).map((d) => d.name),
    );
    this.unordered = new Set();
    this.databaseName = `globalstorage-index-${root}`;
    this.replica = null;
    this.generation = -1;
    this.database = null;
    this.hash = '';
    this.protect = protect;
  }

  write(operate) {
    return this.protect(() =>
      idbTransaction(this.database, 'readwrite', operate),
    );
  }

  // IndexSet serializes opening
  async open() {
    if (this.database) return;
    this.hash = await digest(IDB_DOMAIN, [this.replica, this.definitions]);
    try {
      this.database = await idbOpen(this.databaseName);
      const state = await idbTransaction(
        this.database,
        'readonly',
        (transaction) =>
          idbRequest(transaction.objectStore('meta').get('state')),
      );
      const isValid =
        state?.hash === this.hash && Number.isSafeInteger(state.generation);
      this.generation = isValid ? state.generation : -1;
      if (isValid) this.unordered = new Set(state.unordered);
    } catch {
      // corruption or blocked upgrade: derived data is disposable
      this.close();
      await idbDelete(this.databaseName);
      this.database = await idbOpen(this.databaseName);
    }
  }

  state(generation) {
    const state = { name: 'state', generation, hash: this.hash };
    if (this.unordered.size) state.unordered = [...this.unordered];
    return state;
  }

  read(operate) {
    const read = (transaction) => operate(transaction.objectStore('entries'));
    return idbTransaction(this.database, 'readonly', read);
  }

  // Entries, and the generation they complete when one is given
  put(rows, generation) {
    const write = (transaction) => {
      const store = transaction.objectStore('entries');
      for (let i = 0; i < rows.length; i++) store.put(rows[i]);
      if (generation !== undefined) {
        transaction.objectStore('meta').put(this.state(generation));
      }
    };
    return this.write(write);
  }

  async build(records, generation) {
    this.generation = -1;
    this.unordered.clear();
    const reset = (transaction) => {
      transaction.objectStore('entries').clear();
      transaction.objectStore('meta').put(this.state(-1));
    };
    await this.write(reset);
    let batch = [];
    for await (const [id, keys, scope] of records) {
      for (const row of rowsOf(id, keys, scope, this.ordered)) batch.push(row);
      if (batch.length < IDB_BATCH) continue;
      await this.put(batch);
      batch = [];
    }
    await this.put(batch, generation);
    this.generation = generation;
  }

  async apply(id, keys, generation, scope) {
    const wanted = new Map();
    for (const row of rowsOf(id, keys, scope, this.ordered)) {
      wanted.set(idbEntryKey(row.index, row.key), row);
    }
    const write = async (transaction) => {
      const store = transaction.objectStore('entries');
      const old = await idbRequest(
        store.index('slot').getAllKeys(IDBKeyRange.only(recordSlot(id))),
      );
      for (const key of old) {
        // Another id can share a slot only through a hash collision
        if (key[3] !== id) continue;
        if (!wanted.delete(idbEntryKey(key[0], key[1]))) store.delete(key);
      }
      for (const row of wanted.values()) store.put(row);
      transaction.objectStore('meta').put(this.state(generation));
    };
    await this.write(write);
    this.generation = generation;
  }

  async *scanIds(name, query, observe = (read) => read()) {
    const matches = indexKeyFilter(query);
    let after = query.after;
    for (;;) {
      const from = after;
      const scan = (store) => idbSlotPage(store, name, matches, from);
      const page = await observe(() => this.read(scan));
      yield* page.ids;
      if (!page.more) return;
      after = page.last;
    }
  }

  async lookup(name, query) {
    if (query.bounds) {
      return this.read((store) => idbOrderedPage(store, name, query));
    }
    const limit = query.limit ?? Infinity;
    const result = await this.read(async (store) => {
      if (query.tokens) return idbTextLookup(store, name, query, limit);
      const range = idbRangeFor(name, query);
      if (!range) return { ids: [], truncated: false, slots: null };
      const cursor = store.openKeyCursor(range);
      const slots = await distinctIdbIds(cursor, limit, query.after);
      const ids = [...slots.keys()];
      return { ids, truncated: ids.length > limit, slots };
    });
    const { ids, truncated, slots } = result;
    return { ids: truncated ? ids.slice(0, limit) : ids, truncated, slots };
  }

  async conflicts(name, key, id) {
    const read = (store) =>
      distinctIdbIds(store.openKeyCursor(idbExact(name, key)), Infinity);
    const slots = await this.read(read);
    return [...slots.keys()].filter((item) => item !== id);
  }

  // IndexedDB exposes no physical size: only rows and an estimated logical
  // size (the serialized length of every row) are known
  async usage() {
    const none = { medium: 'indexeddb', entries: 0, logical: null };
    if (!this.database) return { ...none, observable: null, allocated: null };
    const count = (store) => idbRequest(store.count());
    const entries = await this.read(count);
    const logical = await this.read((store) => idbRowBytes(store));
    return { ...none, entries, logical, observable: null, allocated: null };
  }

  close() {
    this.database?.close();
    this.database = null;
    this.generation = -1;
  }
}

// index-disk.js

const DISK_INDEX_FOLDER = 'indexes';
const DISK_INDEX_STATE = 'state.json';
// Sorted runs of an unfinished build; the shards of pages are hexadecimal
const DISK_INDEX_RUNS = 'indexes/runs';
// A new domain when the page layout or the rows change: an older index is
// rebuilt
const DISK_INDEX_DOMAIN = 'gs:index:disk:2';
// Memory holds at most the changed and the cached pages, whatever the
// number of records: about 64 rows a page
const PAGE_ENTRIES = 64;
const PAGE_FOLDERS = 256;
// Page folders listed at once when an open looks for pages no state names
const PAGE_LISTS = 32;
const CACHED_PAGES = 256;
// Changed pages stay in memory until one of these limits is reached, the
// storage closes or a build saves its progress. A checkpoint writes every
// changed page once, so with keys spread over the tree it writes about one
// page per changed row, unless it waits: up to 1,024 pages (about 7 MB),
// 2,048 commits (catching up at open applies them again, about 0.2 ms
// each), half of the journal (a gap it no longer holds means a rebuild)
// or a minute
const DIRTY_PAGES = 1024;
const CHECKPOINT_GAP = 2048;
const CHECKPOINT_MS = 60000;
// A build sorts every row before it writes a page, each once: up to
// BUILD_ROWS rows in memory, more in sorted runs of files, merged
// BUILD_FAN_IN at a time and read RUN_CHUNK rows at once
const BUILD_ROWS = 32768;
const RUN_CHUNK = 2048;
const BUILD_FAN_IN = 16;
// Built pages are 7/8 full, so the first inserts into one do not split it
const BUILD_FILL = 56;
// A crash can leave pages of an unfinished checkpoint at ids from the saved
// `next` on. A session starts above them, so one id never names two
// contents, even when a power cut keeps some of them and loses others
const PAGE_ID_RESERVE = 2 ** 24;
const SCAN_BATCH = 200;
// Rows of all indexes one scan page reads under one lock
const SCAN_ROWS = 4096;
// Above every string in a tuple: bounds all extensions of a prefix. Only
// searches use it; it is never stored
const TUPLE_TOP = Symbol('top');
const STATE_FIELDS = [
  'hash',
  'generation',
  'epoch',
  'root',
  'next',
  'pages',
  'obsolete',
  'unordered',
];
const PAGE_FIELDS = ['id', 'leaf', 'keys', 'values', 'children', 'counts'];

const compareParts = (a, b) => {
  if (a === b) return 0;
  if (a === TUPLE_TOP) return 1;
  if (b === TUPLE_TOP) return -1;
  return a < b ? -1 : 1;
};

// Element by element; a tuple sorts before its extensions
const compareTuples = (a, b) => {
  const length = Math.min(a.length, b.length);
  for (let i = 0; i < length; i++) {
    const order = compareParts(a[i], b[i]);
    if (order !== 0) return order;
  }
  return a.length - b.length;
};

const firstAtOrAfter = (keys, key) =>
  partitionPoint(keys, (item) => compareTuples(item, key) < 0);

// An inner page keeps one separator between each two children
const childIndex = (page, key) =>
  partitionPoint(page.keys, (item) => compareTuples(item, key) <= 0);

const pageWidth = (page) =>
  page.leaf ? page.keys.length : page.children.length;

const countOf = (page) => {
  if (page.leaf) return page.keys.length;
  let count = 0;
  for (let i = 0; i < page.counts.length; i++) count += page.counts[i];
  return count;
};

const pageFolder = (id) => {
  const shard = (id % PAGE_FOLDERS).toString(16).padStart(2, '0');
  return `${DISK_INDEX_FOLDER}/${shard}`;
};

const pageName = (id) => `${id}.json`;

const isPageId = (value) => isNatural(value) && value > 0;

const isTuple = (value) =>
  Array.isArray(value) && value.every((part) => typeof part === 'string');

const isLeafValue = (value) => value === null || typeof value === 'string';

const isPage = (page, id) => {
  if (!hasExactKeys(page, PAGE_FIELDS) || page.id !== id) return false;
  const { keys, values, children, counts } = page;
  const isLists = [keys, values, children, counts].every(Array.isArray);
  if (!isLists || !keys.every(isTuple)) return false;
  if (page.leaf === true) {
    const isEntries = keys.length > 0 && values.length === keys.length;
    return isEntries && values.every(isLeafValue) && children.length === 0;
  }
  if (page.leaf !== false || values.length > 0) return false;
  const width = children.length;
  const isShape = width > 0 && counts.length === width;
  if (!isShape || keys.length !== width - 1) return false;
  return children.every(isPageId) && counts.every(isPageId);
};

const isDiskState = (state) =>
  hasExactKeys(state, STATE_FIELDS) &&
  typeof state.hash === 'string' &&
  Number.isSafeInteger(state.generation) &&
  state.generation >= -1 &&
  typeof state.epoch === 'string' &&
  isNatural(state.root) &&
  isPageId(state.next) &&
  state.next > state.root &&
  isNatural(state.pages) &&
  Array.isArray(state.obsolete) &&
  state.obsolete.every(isPageId) &&
  Array.isArray(state.unordered) &&
  state.unordered.every((name) => typeof name === 'string');

const damagedIndex = (what) =>
  codedError('ECORRUPT', `Index ${what} is damaged`);

const removeChild = (parent, index) => {
  parent.children.splice(index, 1);
  parent.counts.splice(index, 1);
  parent.keys.splice(index > 0 ? index - 1 : 0, 1);
};

const insertChild = (parent, index, split) => {
  parent.children.splice(index, 0, split.page.id);
  parent.counts.splice(index, 0, countOf(split.page));
  parent.keys.splice(index - 1, 0, split.key);
};

// Tuples of one index row of a record, with the value each one keeps:
//   k: index, key, slot, id - lookups by key and slot
//   r: slot, id, index, key - the rows of a record, in slot order
//   o: index, key, id and s: index, scope, key, id - ordered pages
const indexRows = (row, isOrdered) => {
  const { name, key, slot, id, scope } = row;
  const rows = [
    { tuple: ['k', name, key, slot, id], value: null },
    { tuple: ['r', slot, id, name, key], value: scope },
  ];
  if (!isOrdered) return rows;
  rows.push({ tuple: ['o', name, key, id], value: null });
  rows.push({ tuple: ['s', name, scope, key, id], value: null });
  return rows;
};

const rowKey = (name, key) => `${name}\u0000${key}`;

const sortRows = (rows) => rows.sort((a, b) => compareTuples(a.tuple, b.tuple));

const runName = (run, chunk) => `${run}-${chunk}.json`;

const isRunChunk = (chunk) =>
  chunk !== null &&
  typeof chunk === 'object' &&
  Array.isArray(chunk.keys) &&
  Array.isArray(chunk.values) &&
  chunk.keys.length === chunk.values.length &&
  chunk.keys.length > 0;

const removeRuns = async (files) => {
  const names = await files.list(DISK_INDEX_RUNS);
  const options = { durable: false };
  for (let i = 0; i < names.length; i++) {
    await files.remove(DISK_INDEX_RUNS, names[i], options);
  }
};

// The next row of a run, read a chunk at a time
class RunCursor {
  #files = null;
  #run = null;
  #chunk = 0;
  #keys = [];
  #values = [];
  #at = 0;

  constructor(files, run) {
    this.#files = files;
    this.#run = run;
  }

  get tuple() {
    return this.#keys[this.#at];
  }

  get value() {
    return this.#values[this.#at];
  }

  // False after the last row
  async next() {
    this.#at++;
    if (this.#at < this.#keys.length) return true;
    if (this.#chunk === this.#run.chunks) return false;
    const name = runName(this.#run.id, this.#chunk++);
    const chunk = await readJsonState(this.#files, DISK_INDEX_RUNS, name);
    if (!isRunChunk(chunk)) throw damagedIndex(`run ${name}`);
    this.#keys = chunk.keys;
    this.#values = chunk.values;
    this.#at = 0;
    return true;
  }
}

// Rows in key order: sorted in memory up to `rows` of them, otherwise in
// sorted runs of chunk files merged `fanIn` at a time. Every row comes out
// once; equal rows come out side by side
class RowSorter {
  #files = null;
  #protect = null;
  #limits = null;
  #rows = [];
  #runs = [];
  #next = 0;

  constructor(files, protect, limits) {
    this.#files = files;
    this.#protect = protect;
    this.#limits = limits;
  }

  async add(tuple, value) {
    this.#rows.push({ tuple, value });
    if (this.#rows.length >= this.#limits.rows) await this.#spill();
  }

  async #spill() {
    const rows = sortRows(this.#rows);
    this.#rows = [];
    const writer = this.#writer();
    for (let i = 0; i < rows.length; i++) {
      await writer.add(rows[i].tuple, rows[i].value);
    }
    this.#runs.push(await writer.end());
  }

  #writer() {
    const files = this.#files;
    const protect = this.#protect;
    const size = this.#limits.chunk;
    const run = { id: this.#next++, chunks: 0 };
    let keys = [];
    let values = [];
    const flush = async () => {
      if (keys.length === 0) return;
      const chunk = { keys, values };
      const name = runName(run.id, run.chunks++);
      const options = { durable: false };
      const folder = DISK_INDEX_RUNS;
      await protect(() => writeJsonState(files, folder, name, chunk, options));
      keys = [];
      values = [];
    };
    const add = async (tuple, value) => {
      keys.push(tuple);
      values.push(value);
      if (keys.length >= size) await flush();
    };
    const end = async () => {
      await flush();
      return run;
    };
    return { add, end };
  }

  async #merge(runs, emit) {
    const cursors = [];
    for (let i = 0; i < runs.length; i++) {
      const cursor = new RunCursor(this.#files, runs[i]);
      if (await cursor.next()) cursors.push(cursor);
    }
    while (cursors.length > 0) {
      let least = 0;
      for (let i = 1; i < cursors.length; i++) {
        const order = compareTuples(cursors[i].tuple, cursors[least].tuple);
        if (order < 0) least = i;
      }
      const cursor = cursors[least];
      await emit(cursor.tuple, cursor.value);
      const isLeft = await cursor.next();
      if (!isLeft) cursors.splice(least, 1);
    }
  }

  async #remove(runs) {
    const files = this.#files;
    const options = { durable: false };
    for (let i = 0; i < runs.length; i++) {
      const { id, chunks } = runs[i];
      for (let chunk = 0; chunk < chunks; chunk++) {
        const name = runName(id, chunk);
        await this.#protect(() => files.remove(DISK_INDEX_RUNS, name, options));
      }
    }
  }

  // Every row to `emit(tuple, value)` in key order
  async drain(emit) {
    if (this.#runs.length === 0) {
      const rows = sortRows(this.#rows);
      this.#rows = [];
      for (let i = 0; i < rows.length; i++) {
        await emit(rows[i].tuple, rows[i].value);
      }
      return;
    }
    if (this.#rows.length > 0) await this.#spill();
    const { fanIn } = this.#limits;
    while (this.#runs.length > fanIn) {
      const runs = this.#runs.splice(0, fanIn);
      const writer = this.#writer();
      await this.#merge(runs, writer.add);
      this.#runs.push(await writer.end());
      await this.#remove(runs);
    }
    const runs = this.#runs;
    this.#runs = [];
    await this.#merge(runs, emit);
    await this.#remove(runs);
  }
}

// A counted B+ tree of JSON pages, one file each. A saved page never
// changes: a change copies it to a new id up to the root, and the old one
// is removed once a checkpoint saves the state that no longer names it.
// `pages` counts the pages the tree names
class PageTree {
  #files = null;
  #cache = new Map();
  #dirty = new Map();
  obsolete = [];
  root = 0;
  next = 1;
  pages = 0;

  constructor(files, root, next, pages = 0) {
    this.#files = files;
    this.root = root;
    this.next = next;
    this.pages = pages;
  }

  get dirtyCount() {
    return this.#dirty.size;
  }

  async page(id) {
    const dirty = this.#dirty.get(id);
    if (dirty) return dirty;
    const cached = this.#cache.get(id);
    if (cached) {
      this.#cache.delete(id);
      this.#cache.set(id, cached);
      return cached;
    }
    const files = this.#files;
    const page = await readJsonState(files, pageFolder(id), pageName(id));
    if (!isPage(page, id)) throw damagedIndex(`page ${id}`);
    this.#remember(page);
    return page;
  }

  #remember(page) {
    this.#cache.set(page.id, page);
    if (this.#cache.size <= CACHED_PAGES) return;
    this.#cache.delete(this.#cache.keys().next().value);
  }

  create(leaf) {
    const id = this.next++;
    const page = { id, leaf, keys: [], values: [], children: [], counts: [] };
    this.#dirty.set(id, page);
    this.pages++;
    return page;
  }

  #touch(page) {
    if (this.#dirty.get(page.id) === page) return page;
    this.#cache.delete(page.id);
    this.obsolete.push(page.id);
    this.pages--;
    const copy = this.create(page.leaf);
    copy.keys = page.keys.slice();
    copy.values = page.values.slice();
    copy.children = page.children.slice();
    copy.counts = page.counts.slice();
    return copy;
  }

  #drop(page) {
    this.#dirty.delete(page.id);
    this.pages--;
  }

  async #descend(key) {
    const path = [];
    let page = await this.page(this.root);
    while (!page.leaf) {
      const index = childIndex(page, key);
      path.push({ page, index });
      page = await this.page(page.children[index]);
    }
    return { path, leaf: page };
  }

  async has(key) {
    if (this.root === 0) return false;
    const { leaf } = await this.#descend(key);
    const at = firstAtOrAfter(leaf.keys, key);
    const found = leaf.keys[at];
    return found !== undefined && compareTuples(found, key) === 0;
  }

  // Inserts or replaces an entry, or removes it when value is undefined;
  // true when the tree changed
  async set(key, value) {
    const isRemove = value === undefined;
    if (this.root === 0) {
      if (isRemove) return false;
      const leaf = this.create(true);
      leaf.keys.push(key);
      leaf.values.push(value);
      this.root = leaf.id;
      return true;
    }
    const { path, leaf } = await this.#descend(key);
    const at = firstAtOrAfter(leaf.keys, key);
    const found = leaf.keys[at];
    const isFound = found !== undefined && compareTuples(found, key) === 0;
    if (isRemove && !isFound) return false;
    if (!isRemove && isFound && leaf.values[at] === value) return false;
    const page = this.#touch(leaf);
    if (isRemove) {
      page.keys.splice(at, 1);
      page.values.splice(at, 1);
    } else if (isFound) {
      page.values[at] = value;
    } else {
      page.keys.splice(at, 0, key);
      page.values.splice(at, 0, value);
    }
    this.#rise(path, page);
    return true;
  }

  // Pages over the limit split and empty ones leave their parents; pages
  // never merge, so a page may stay small after removals
  #rise(path, changed) {
    let child = changed;
    let split = this.#split(child);
    for (let level = path.length - 1; level >= 0; level--) {
      const { page, index } = path[level];
      const parent = this.#touch(page);
      if (pageWidth(child) === 0) {
        this.#drop(child);
        removeChild(parent, index);
      } else {
        parent.children[index] = child.id;
        parent.counts[index] = countOf(child);
        if (split) insertChild(parent, index + 1, split);
      }
      child = parent;
      split = this.#split(child);
    }
    if (split) {
      const root = this.create(false);
      root.children = [child.id, split.page.id];
      root.counts = [countOf(child), countOf(split.page)];
      root.keys = [split.key];
      this.root = root.id;
    } else if (pageWidth(child) === 0) {
      this.#drop(child);
      this.root = 0;
    } else if (!child.leaf && child.children.length === 1) {
      this.#drop(child);
      this.root = child.children[0];
    } else {
      this.root = child.id;
    }
  }

  #split(page) {
    const width = pageWidth(page);
    if (width <= PAGE_ENTRIES) return null;
    const right = this.create(page.leaf);
    const middle = Math.floor(width / 2);
    if (page.leaf) {
      right.keys = page.keys.splice(middle);
      right.values = page.values.splice(middle);
      return { page: right, key: right.keys[0] };
    }
    right.children = page.children.splice(middle);
    right.counts = page.counts.splice(middle);
    const separators = page.keys.splice(middle - 1);
    right.keys = separators.slice(1);
    return { page: right, key: separators[0] };
  }

  // Entries before `key`
  async rank(key) {
    if (this.root === 0) return 0;
    let rank = 0;
    let page = await this.page(this.root);
    while (!page.leaf) {
      const index = childIndex(page, key);
      for (let i = 0; i < index; i++) rank += page.counts[i];
      page = await this.page(page.children[index]);
    }
    return rank + firstAtOrAfter(page.keys, key);
  }

  async count() {
    if (this.root === 0) return 0;
    return countOf(await this.page(this.root));
  }

  // Leaves in key order from the first entry at or after `key`, each with
  // the position of its first entry to read
  async *leaves(key) {
    if (this.root === 0) return;
    const stack = [];
    let page = await this.page(this.root);
    while (!page.leaf) {
      const index = childIndex(page, key);
      stack.push({ page, index });
      page = await this.page(page.children[index]);
    }
    yield* this.#follow(stack, page, firstAtOrAfter(page.keys, key));
  }

  // The same from the entry at a rank
  async *leavesAt(rank) {
    if (this.root === 0) return;
    const stack = [];
    let page = await this.page(this.root);
    let rest = rank;
    while (!page.leaf) {
      let index = 0;
      const last = page.counts.length - 1;
      while (index < last && rest >= page.counts[index]) {
        rest -= page.counts[index];
        index++;
      }
      stack.push({ page, index });
      page = await this.page(page.children[index]);
    }
    yield* this.#follow(stack, page, rest);
  }

  async *#follow(stack, leaf, start) {
    yield { page: leaf, start };
    for (;;) {
      let top = stack.at(-1);
      while (top && top.index + 1 >= top.page.children.length) {
        stack.pop();
        top = stack.at(-1);
      }
      if (!top) return;
      top.index++;
      let page = await this.page(top.page.children[top.index]);
      while (!page.leaf) {
        stack.push({ page, index: 0 });
        page = await this.page(page.children[0]);
      }
      yield { page, start: 0 };
    }
  }

  // Unflushed: the state written next is flushed and names them. A power
  // cut may keep that state and lose some of them, and a query that
  // misses one rebuilds the index
  async writePages() {
    const files = this.#files;
    const options = { durable: false };
    for (const page of this.#dirty.values()) {
      const { id } = page;
      await writeJsonState(files, pageFolder(id), pageName(id), page, options);
    }
  }

  // After the state naming them is saved, changed pages are saved pages
  settle() {
    for (const page of this.#dirty.values()) this.#remember(page);
    this.#dirty.clear();
  }

  async removePages(ids) {
    const files = this.#files;
    const options = { durable: false };
    for (let i = 0; i < ids.length; i++) {
      const id = ids[i];
      this.#cache.delete(id);
      await files.remove(pageFolder(id), pageName(id), options);
    }
  }

  // Ids of every page file; the folders are listed side by side
  async pageIds() {
    const files = this.#files;
    const lists = [];
    for (let shard = 0; shard < PAGE_FOLDERS; shard++) {
      lists.push(() => files.list(pageFolder(shard)));
    }
    const found = await runAll(lists, PAGE_LISTS);
    const ids = [];
    for (let shard = 0; shard < found.length; shard++) {
      const names = found[shard];
      for (let i = 0; i < names.length; i++) {
        const id = Number(names[i].slice(0, -5));
        if (isPageId(id) && names[i] === pageName(id)) ids.push(id);
      }
    }
    return ids;
  }

  // Ids of the pages the tree names; fails on a damaged page
  async named() {
    const ids = new Set();
    if (this.root === 0) return ids;
    const pending = [this.root];
    while (pending.length > 0) {
      const id = pending.pop();
      ids.add(id);
      const page = await this.page(id);
      for (let i = 0; i < page.children.length; i++) {
        pending.push(page.children[i]);
      }
    }
    return ids;
  }

  // Every page file; returns the next free id above them
  async removeAll() {
    const files = this.#files;
    const options = { durable: false };
    let next = this.next;
    for (let shard = 0; shard < PAGE_FOLDERS; shard++) {
      const folder = pageFolder(shard);
      const names = await files.list(folder);
      for (let i = 0; i < names.length; i++) {
        const id = Number(names[i].slice(0, -5));
        if (isPageId(id)) next = Math.max(next, id + 1);
        await files.remove(folder, names[i], options);
      }
    }
    this.#cache.clear();
    return next;
  }
}

const openPage = () => ({
  keys: [],
  values: [],
  children: [],
  counts: [],
  first: null,
});

// Pages of a tree written bottom up from rows in key order. Each level
// keeps one open page; a full page is saved and becomes a child of the
// open page above. The first row of a child separates it from the one
// before, as a split leaves it. `saved()` runs after each page
class PageBuilder {
  #tree = null;
  #saved = null;
  #levels = [openPage()];
  #last = null;

  constructor(tree, saved) {
    this.#tree = tree;
    this.#saved = saved;
  }

  // A row equal to the one before replaces its value
  async add(tuple, value) {
    const last = this.#last;
    if (last !== null && compareTuples(last, tuple) === 0) {
      const leaf = this.#levels[0];
      leaf.values[leaf.values.length - 1] = value;
      return;
    }
    if (this.#levels[0].keys.length >= BUILD_FILL) await this.#close(0);
    const leaf = this.#levels[0];
    leaf.keys.push(tuple);
    leaf.values.push(value);
    this.#last = tuple;
  }

  #save(level) {
    const open = this.#levels[level];
    const page = this.#tree.create(level === 0);
    page.keys = open.keys;
    page.values = open.values;
    page.children = open.children;
    page.counts = open.counts;
    this.#levels[level] = openPage();
    const first = level === 0 ? open.keys[0] : open.first;
    return { id: page.id, count: countOf(page), first };
  }

  async #close(level) {
    const { id, count, first } = this.#save(level);
    await this.#saved();
    await this.#adopt(level + 1, id, count, first);
  }

  async #adopt(level, id, count, first) {
    if (level === this.#levels.length) this.#levels.push(openPage());
    if (this.#levels[level].children.length >= BUILD_FILL) {
      await this.#close(level);
    }
    const open = this.#levels[level];
    if (open.children.length === 0) open.first = first;
    else open.keys.push(first);
    open.children.push(id);
    open.counts.push(count);
  }

  // The root: the open page of the top level, or its only child; 0 for no
  // rows
  async finish() {
    const levels = this.#levels;
    if (levels[0].keys.length === 0) return 0;
    for (let level = 0; ; level++) {
      const isTop = level === levels.length - 1;
      const width = levels[level].children.length;
      if (isTop && level > 0 && width === 1) return levels[level].children[0];
      if (isTop) return this.#save(level).id;
      await this.#close(level);
    }
  }
}

// Index rows in a page tree under `indexes/` of the storage files, with the
// methods of the memory and IndexedDB indexes. Changes stay in memory and
// are saved by checkpoints: pages unflushed, then the flushed state that
// names them. The state keeps the journal epoch and generation it reached,
// so after a crash the index catches up from the journal; a state from
// another layout, replica or schema, or a damaged or missing page, means a
// rebuild. A power cut may lose pages the state names, so it may mean a
// rebuild too: the answers stay right, and pages are not flushed one by one
class DiskIndex {
  #files = null;
  #tree = null;
  #hash = '';
  #saved = -1;
  #savedAt = 0;
  #journalEpoch = null;
  #retained = null;
  #limits = null;

  constructor(definitions, files, options = {}) {
    this.definitions = definitions;
    this.ordered = new Set(
      definitions.filter((item) => item.ordered).map((item) => item.name),
    );
    this.unordered = new Set();
    this.replica = null;
    this.generation = -1;
    this.epoch = '';
    this.protect = options.protect ?? ((task) => task());
    this.#files = files;
    this.#journalEpoch = options.epoch ?? (() => '');
    this.#retained = options.retained ?? (() => Infinity);
    this.#limits = {
      rows: options.buildRows ?? BUILD_ROWS,
      chunk: options.runChunk ?? RUN_CHUNK,
      fanIn: options.fanIn ?? BUILD_FAN_IN,
    };
  }

  // IndexSet serializes opening and gives the journal's generation
  async open(target) {
    if (this.#tree) return;
    const definitions = this.definitions;
    this.#hash = await digest(DISK_INDEX_DOMAIN, [this.replica, definitions]);
    const files = this.#files;
    const folder = DISK_INDEX_FOLDER;
    const state = await readJsonOrNull(files, folder, DISK_INDEX_STATE);
    const isValid = isDiskState(state) && state.hash === this.#hash;
    const next = isPageId(state?.next) ? state.next : 1;
    const root = isValid ? state.root : 0;
    const pages = isValid ? state.pages : 0;
    this.#tree = new PageTree(files, root, next + PAGE_ID_RESERVE, pages);
    this.generation = isValid ? state.generation : -1;
    this.epoch = isValid ? state.epoch : '';
    this.unordered = new Set(isValid ? state.unordered : []);
    this.#saved = this.generation;
    this.#savedAt = Date.now();
    const isBehind = this.generation >= 0 && this.generation < target;
    if (!isValid || !isBehind) return;
    const isSwept = await this.protect(() => this.#sweep(state));
    if (isSwept) return;
    this.#tree = new PageTree(files, 0, next + PAGE_ID_RESERVE);
    this.generation = -1;
    this.#saved = -1;
    this.epoch = '';
  }

  // Removes the pages the state does not name, only when the index opens
  // behind the journal, so the last end was not clean (a close saves the
  // generation it reached): those the state made obsolete, those of a
  // checkpoint whose state was lost (at or above its `next`) and, when
  // more pages remain than the state counts, those whose removal a power
  // cut undid, found by reading the tree. One listing of the page folders
  // when nothing else is left over, and only listed files are removed (the
  // checkpoint has usually removed its obsolete pages); false when the
  // tree cannot be read. A cut right after a checkpoint that reached the
  // journal may leave such pages until the next open behind it or a build:
  // no state names them, so they are never read, and a session takes ids
  // above them
  async #sweep(state) {
    const tree = this.#tree;
    const obsolete = new Set(state.obsolete);
    const ids = await tree.pageIds();
    const stray = [];
    const kept = [];
    for (let i = 0; i < ids.length; i++) {
      const id = ids[i];
      const isStray = id >= state.next || obsolete.has(id);
      if (isStray) stray.push(id);
      else kept.push(id);
    }
    await tree.removePages(stray);
    if (kept.length === state.pages) return true;
    try {
      const named = await tree.named();
      await tree.removePages(kept.filter((id) => !named.has(id)));
      return true;
    } catch (error) {
      if (error?.code === 'ECORRUPT') return false;
      throw error;
    }
  }

  #state(generation, obsolete) {
    const tree = this.#tree;
    return {
      hash: this.#hash,
      generation,
      epoch: this.#journalEpoch(),
      root: tree.root,
      next: tree.next,
      pages: tree.pages,
      obsolete,
      unordered: [...this.unordered],
    };
  }

  // A failed checkpoint fails the apply or build that started it, and the
  // index set rebuilds: pages it wrote are never written again under the
  // same ids with other contents
  async #checkpoint(generation) {
    const tree = this.#tree;
    const files = this.#files;
    await this.protect(async () => {
      await tree.writePages();
      const obsolete = tree.obsolete;
      tree.obsolete = [];
      const state = this.#state(generation, obsolete);
      await writeJsonState(files, DISK_INDEX_FOLDER, DISK_INDEX_STATE, state);
      tree.settle();
      this.#saved = generation;
      this.epoch = state.epoch;
      this.#savedAt = Date.now();
      await tree.removePages(obsolete);
    });
  }

  #isDue() {
    if (this.#tree.dirtyCount >= DIRTY_PAGES) return true;
    const gap = this.generation - this.#saved;
    if (gap === 0) return false;
    if (gap >= CHECKPOINT_GAP || 2 * gap >= this.#retained()) return true;
    return Date.now() - this.#savedAt >= CHECKPOINT_MS;
  }

  async #insert(row) {
    const isOrdered = this.ordered.has(row.name);
    const rows = indexRows(row, isOrdered);
    for (let i = 0; i < rows.length; i++) {
      await this.#tree.set(rows[i].tuple, rows[i].value);
    }
  }

  async #remove(row) {
    const isOrdered = this.ordered.has(row.name);
    const rows = indexRows(row, isOrdered);
    for (let i = 0; i < rows.length; i++) {
      await this.#tree.set(rows[i].tuple, undefined);
    }
  }

  // Rows of a record as `{ name, key, slot, id, scope }`
  async #owned(slot, id) {
    const rows = [];
    const owner = ['r', slot, id];
    for await (const { page, start } of this.#tree.leaves(owner)) {
      for (let i = start; i < page.keys.length; i++) {
        const tuple = page.keys[i];
        const isOwned = tuple[0] === 'r' && tuple[1] === slot;
        if (!isOwned || tuple[2] !== id) return rows;
        const scope = page.values[i];
        rows.push({ name: tuple[3], key: tuple[4], slot, id, scope });
      }
    }
    return rows;
  }

  // Sorts the rows of every record, then writes each page once, bottom up.
  // Until the state that names the root, the saved state says -1: a crash
  // means a new build, which removes the pages and runs left
  async build(records, generation) {
    this.generation = -1;
    this.unordered.clear();
    const files = this.#files;
    this.#tree = new PageTree(files, 0, this.#tree.next);
    const tree = this.#tree;
    const reset = async () => {
      const state = this.#state(-1, []);
      await writeJsonState(files, DISK_INDEX_FOLDER, DISK_INDEX_STATE, state);
      tree.next = await tree.removeAll();
      await removeRuns(files);
    };
    await this.protect(reset);
    this.#saved = -1;
    const sorter = new RowSorter(files, this.protect, this.#limits);
    for await (const record of records) {
      const id = record[0];
      const slot = recordSlot(id);
      const scope = record[2];
      for (const entry of record[1]) {
        const name = entry[0];
        const keys = entry[1];
        const isOrdered = this.ordered.has(name);
        for (let i = 0; i < keys.length; i++) {
          const row = { name, key: keys[i], slot, id, scope };
          const rows = indexRows(row, isOrdered);
          for (let j = 0; j < rows.length; j++) {
            await sorter.add(rows[j].tuple, rows[j].value);
          }
        }
      }
    }
    const saved = async () => {
      if (tree.dirtyCount >= DIRTY_PAGES) await this.#checkpoint(-1);
    };
    const builder = new PageBuilder(tree, saved);
    await sorter.drain((tuple, value) => builder.add(tuple, value));
    tree.root = await builder.finish();
    await this.protect(() => removeRuns(files));
    await this.#checkpoint(generation);
    this.generation = generation;
  }

  // Touches only the rows that changed; a changed scope moves every row
  async apply(id, keys, generation, scope) {
    const slot = recordSlot(id);
    const wanted = new Map();
    for (const entry of keys) {
      const name = entry[0];
      const list = entry[1];
      for (let i = 0; i < list.length; i++) {
        const key = list[i];
        wanted.set(rowKey(name, key), { name, key, slot, id, scope });
      }
    }
    const owned = await this.#owned(slot, id);
    for (let i = 0; i < owned.length; i++) {
      const row = owned[i];
      const name = rowKey(row.name, row.key);
      if (row.scope === scope && wanted.delete(name)) continue;
      await this.#remove(row);
    }
    for (const row of wanted.values()) await this.#insert(row);
    this.generation = generation;
    if (this.#isDue()) await this.#checkpoint(generation);
  }

  // Distinct ids of `k` rows from `from` while `isInside` holds, with a
  // slot after `after`, until more than `limit` are found: id to slot, so
  // no reader hashes an id again
  async #collect(from, isInside, after, limit, found = new Map()) {
    for await (const { page, start } of this.#tree.leaves(from)) {
      const { keys } = page;
      for (let i = start; i < keys.length; i++) {
        const tuple = keys[i];
        if (!isInside(tuple)) return found;
        if (after === undefined || tuple[3] > after) {
          found.set(tuple[4], tuple[3]);
        }
        if (found.size > limit) return found;
      }
    }
    return found;
  }

  #exact(name, key, after, limit, found) {
    const from = ['k', name, key];
    if (after !== undefined) from.push(after, TUPLE_TOP);
    const isInside = (tuple) =>
      tuple[0] === 'k' && tuple[1] === name && tuple[2] === key;
    return this.#collect(from, isInside, after, limit, found);
  }

  // Rows of one key with a slot after `after`
  async #width(name, key, after) {
    const tree = this.#tree;
    const from = ['k', name, key];
    if (after !== undefined) from.push(after, TUPLE_TOP);
    const end = await tree.rank(['k', name, key, TUPLE_TOP]);
    const start = await tree.rank(from);
    return end - start;
  }

  async #textLookup(name, query, limit) {
    const { after } = query;
    const keys = query.tokens.map((token) => encodeKey([token]));
    if (query.mode === 'or') {
      const found = new Map();
      for (let i = 0; i < keys.length && found.size <= limit; i++) {
        await this.#exact(name, keys[i], after, limit, found);
      }
      const ids = [...found.keys()];
      return { ids, truncated: found.size > limit, slots: found };
    }
    if (keys.length === 0) return { ids: [], truncated: false, slots: null };
    const widths = [];
    for (let i = 0; i < keys.length; i++) {
      widths.push(await this.#width(name, keys[i], after));
    }
    const smallest = keys[widths.indexOf(Math.min(...widths))];
    const slots = await this.#exact(name, smallest, after, limit);
    const sample = [...slots.keys()];
    const ids = [];
    for (let i = 0; i < sample.length && i < limit; i++) {
      const id = sample[i];
      const slot = slots.get(id);
      let isMatch = true;
      for (let j = 0; j < keys.length && isMatch; j++) {
        isMatch = await this.#tree.has(['k', name, keys[j], slot, id]);
      }
      if (isMatch) ids.push(id);
    }
    return { ids, truncated: sample.length > limit, slots };
  }

  #rangeLookup(name, query, limit) {
    const { prefix = [], range, startsWith } = query;
    const bounds = keyBounds(prefix, range, startsWith);
    const from = ['k', name, bounds.lower];
    if (bounds.isLowerOpen) from.push(TUPLE_TOP);
    const isInside = (tuple) =>
      tuple[0] === 'k' && tuple[1] === name && inBounds(tuple[2], bounds);
    return this.#collect(from, isInside, query.after, limit);
  }

  async #orderedPage(name, query) {
    const { scope, bounds, offset, limit } = query;
    const prefix = scope === null ? ['o', name] : ['s', name, scope];
    const lower = prefix.concat([bounds.lower]);
    const upper = prefix.concat([bounds.upper]);
    if (bounds.isLowerOpen) lower.push(TUPLE_TOP);
    if (!bounds.isUpperOpen) upper.push(TUPLE_TOP);
    const tree = this.#tree;
    const first = await tree.rank(lower);
    const last = await tree.rank(upper);
    const total = Math.max(0, last - first);
    const count = Math.min(limit, total - offset);
    const ids = [];
    if (count <= 0) return { ids, total };
    for await (const { page, start } of tree.leavesAt(first + offset)) {
      const { keys } = page;
      for (let i = start; i < keys.length && ids.length < count; i++) {
        ids.push(keys[i].at(-1));
      }
      if (ids.length >= count) break;
    }
    return { ids, total };
  }

  async lookup(name, query) {
    if (query.bounds) return this.#orderedPage(name, query);
    const limit = query.limit ?? Infinity;
    if (query.tokens) {
      const result = await this.#textLookup(name, query, limit);
      const { ids, truncated, slots } = result;
      return { ids: truncated ? ids.slice(0, limit) : ids, truncated, slots };
    }
    const slots = query.eq
      ? await this.#exact(name, encodeKey(query.eq), query.after, limit)
      : await this.#rangeLookup(name, query, limit);
    const ids = [...slots.keys()];
    const truncated = ids.length > limit;
    return { ids: truncated ? ids.slice(0, limit) : ids, truncated, slots };
  }

  // Up to SCAN_BATCH distinct ids in slot order after the `r` tuple `from`,
  // from about SCAN_ROWS rows of any index at most: a page ends between
  // slots, at `last`, and `more` tells whether rows follow
  async #slotPage(from, name, matches) {
    const ids = [];
    let last = '';
    let rows = 0;
    for await (const { page, start } of this.#tree.leaves(from)) {
      const { keys } = page;
      for (let i = start; i < keys.length; i++) {
        const tuple = keys[i];
        if (tuple[0] !== 'r') return { ids, last, more: false };
        const slot = tuple[1];
        const isFull = ids.length >= SCAN_BATCH || rows >= SCAN_ROWS;
        if (isFull && slot !== last) return { ids, last, more: true };
        rows++;
        last = slot;
        const isMatch = tuple[3] === name && matches(tuple[4]);
        if (isMatch && tuple[2] !== ids.at(-1)) ids.push(tuple[2]);
      }
    }
    return { ids, last, more: false };
  }

  async *scanIds(name, query, observe = (read) => read()) {
    const matches = indexKeyFilter(query);
    let after = query.after;
    for (;;) {
      const from = after === undefined ? ['r'] : ['r', after, TUPLE_TOP];
      const page = await observe(() => this.#slotPage(from, name, matches));
      yield* page.ids;
      if (!page.more) return;
      after = page.last;
    }
  }

  // Ids of other records with the key: `#exact` maps ids to slots
  async conflicts(name, key, id) {
    const found = await this.#exact(name, key, undefined, Infinity);
    return [...found.keys()].filter((item) => item !== id);
  }

  // Rows of every kind; the files themselves are measured with the storage
  async usage() {
    const entries = this.#tree ? await this.#tree.count() : 0;
    return {
      medium: 'files',
      entries,
      logical: null,
      observable: null,
      allocated: null,
    };
  }

  // Saves what the last checkpoint left out. Never fails: an unsaved index
  // catches up from the journal or rebuilds at the next open
  async close() {
    const tree = this.#tree;
    if (tree === null) return;
    const isUnsaved = this.generation >= 0 && this.generation !== this.#saved;
    try {
      if (isUnsaved) await this.#checkpoint(this.generation);
    } catch {
      // derived data: the next open repairs it
    }
    this.#tree = null;
    this.generation = -1;
  }
}

// query.js

const QUERY_MAX_LIMIT = 1000;
const QUERY_MAX_OFFSET = 10000;
const QUERY_MAX_TOKENS = 32;
const QUERY_MAX_IN = 1000;
const QUERY_MAX_CANDIDATES = 10000;
const QUERY_BATCH = 16;
const OPERATORS = ['eq', 'ne', 'gt', 'gte', 'lt', 'lte', 'in', 'prefix'];
const RANGE_OPERATORS = ['gt', 'gte', 'lt', 'lte'];
const ELEMENT_OPERATORS = ['in', 'prefix', ...RANGE_OPERATORS];
const RANK_BY_TYPE = { boolean: 2, number: 4, string: 5 };

const queryPath = (field) => {
  if (typeof field !== 'string') throw new TypeError('Invalid query field');
  if (!isFieldName(field)) throw new TypeError('Invalid query field path');
  return fieldPath(field);
};

const isOperatorObject = (value) => {
  const isObject = typeof value === 'object' && value !== null;
  if (!isObject || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  if (keys.length === 0) return false;
  const known = keys.filter((key) => OPERATORS.includes(key));
  if (known.length !== keys.length) {
    if (known.length > 0) throw new TypeError('Mixed operator and field keys');
    return false;
  }
  return true;
};

const normalizeCondition = (field, value) => {
  const path = queryPath(field);
  const raw = isOperatorObject(value) ? value : { eq: value };
  const ops = {};
  const keys = Object.keys(raw);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    const operand = raw[key];
    if (!isJson(operand)) throw new TypeError('Invalid query operand');
    ops[key] = copyJson(operand);
  }
  if (ops.in !== undefined) {
    const isList = Array.isArray(ops.in) && ops.in.length <= QUERY_MAX_IN;
    if (!isList) throw new TypeError('Invalid "in" operand');
  }
  if (ops.prefix !== undefined && typeof ops.prefix !== 'string') {
    throw new TypeError('Invalid "prefix" operand');
  }
  for (let i = 0; i < RANGE_OPERATORS.length; i++) {
    const op = RANGE_OPERATORS[i];
    if (Object.hasOwn(ops, op) && (ops[op] === null || !isScalar(ops[op]))) {
      throw new TypeError(`Invalid ${op} operand`);
    }
  }
  return { path, name: path.join('.'), ops };
};

const normalizeSort = (sort) => {
  if (sort === undefined || sort === null) return [];
  const list = Array.isArray(sort) ? sort : [sort];
  return list.map((item) => {
    if (typeof item !== 'string' || item === '') {
      throw new TypeError('Invalid sort');
    }
    const isDesc = item[0] === '-';
    const path = queryPath(isDesc ? item.slice(1) : item);
    return { path, isDesc };
  });
};

const normalizeInteger = (value, fallback, max, name) => {
  const result = value ?? fallback;
  const isValid = Number.isInteger(result) && result >= 0 && result <= max;
  if (!isValid) throw new RangeError(`Invalid ${name}`);
  return result;
};

const QUERY_KEYS = [
  'entity',
  'scope',
  'where',
  'sort',
  'fields',
  'text',
  'textMode',
  'cursor',
  'offset',
  'limit',
];

const normalizeQuery = (query) => {
  if (!isPlainObject(query)) {
    throw new TypeError('Query is required');
  }
  // A stale or misspelled option must not silently change what is paged
  const unknown = Object.keys(query).find((key) => !QUERY_KEYS.includes(key));
  if (unknown !== undefined) {
    throw new TypeError(`Unknown query option: ${unknown}`);
  }
  if (typeof query.entity !== 'string') throw new TypeError('Entity required');
  const where = query.where ?? {};
  if (!isPlainObject(where)) throw new TypeError('Invalid query filter');
  const conditions = Object.keys(where).map((field) =>
    normalizeCondition(field, where[field]),
  );
  if (query.fields !== undefined && !Array.isArray(query.fields)) {
    throw new TypeError('Invalid query projection');
  }
  const fields = query.fields?.map(queryPath) ?? null;
  const offset = normalizeInteger(query.offset, 0, QUERY_MAX_OFFSET, 'offset');
  const limit = normalizeInteger(query.limit, 100, QUERY_MAX_LIMIT, 'limit');
  const hasText = typeof query.text === 'string';
  if (!hasText && query.text !== undefined) throw new TypeError('Invalid text');
  if (query.textMode !== undefined && !['and', 'or'].includes(query.textMode)) {
    throw new TypeError('Invalid text mode');
  }
  const tokens = hasText
    ? tokenize(query.text, { maxTokens: QUERY_MAX_TOKENS + 1 })
    : [];
  if (tokens.length > QUERY_MAX_TOKENS) {
    throw new RangeError('Too many text tokens');
  }
  const mode = query.textMode === 'or' ? 'or' : 'and';
  const text = hasText ? { tokens, mode } : null;
  const scope = query.scope ?? null;
  if (scope !== null && typeof scope !== 'string') {
    throw new TypeError('Invalid query scope');
  }
  const sort = normalizeSort(query.sort);
  // An opaque position of the default order: the slot of the last record
  const { cursor } = query;
  if (cursor !== undefined && !isDigest(cursor)) {
    throw new TypeError('Invalid query cursor');
  }
  if (cursor !== undefined && sort.length > 0) {
    throw new TypeError('Query cursor requires the default order');
  }
  return {
    entity: query.entity,
    scope,
    conditions,
    sort,
    fields,
    text,
    cursor,
    offset,
    limit,
  };
};

const valueRank = (value) => {
  if (value === undefined) return 0;
  if (value === null) return 1;
  return RANK_BY_TYPE[typeof value] ?? 6;
};

// Typed order shared with the index key encoding
const compareValues = (a, b) => {
  const rankA = valueRank(a);
  const rankB = valueRank(b);
  if (rankA !== rankB) return rankA < rankB ? -1 : 1;
  if (rankA < 2 || rankA === 6) return 0;
  if (a === b) return 0;
  return a < b ? -1 : 1;
};

const isComparable = (a, b) => {
  const type = typeof a;
  const isOrdered =
    type === 'number' || type === 'string' || type === 'boolean';
  return isOrdered && type === typeof b;
};

const matchElement = (element, ops) => {
  if (isScalar(ops.eq) && element !== ops.eq) return false;
  if (
    ops.in &&
    !ops.in.some((item) =>
      isScalar(item) ? element === item : sameJson(element, item),
    )
  ) {
    return false;
  }
  if (ops.prefix !== undefined) {
    const isMatch =
      typeof element === 'string' && element.startsWith(ops.prefix);
    if (!isMatch) return false;
  }
  for (let i = 0; i < RANGE_OPERATORS.length; i++) {
    const operator = RANGE_OPERATORS[i];
    const operand = ops[operator];
    if (operand === undefined) continue;
    if (!isComparable(element, operand)) return false;
    const order = compareValues(element, operand);
    if (operator === 'gt' && order <= 0) return false;
    if (operator === 'gte' && order < 0) return false;
    if (operator === 'lt' && order >= 0) return false;
    if (operator === 'lte' && order > 0) return false;
  }
  return true;
};

const hasElementOperators = (ops) =>
  ELEMENT_OPERATORS.some((operator) => ops[operator] !== undefined);

// Arrays: every element operator must hold for the same element
const matchOps = (value, ops) => {
  if (ops.eq !== undefined && !isScalar(ops.eq)) {
    if (!sameJson(value, ops.eq)) return false;
  }
  if (ops.ne !== undefined) {
    const items = Array.isArray(value) ? value : [value];
    const isNested = !isScalar(ops.ne);
    const isEqual = isNested
      ? sameJson(value, ops.ne)
      : items.some((item) => item === ops.ne);
    if (isEqual) return false;
  }
  if (!isScalar(ops.eq) && !hasElementOperators(ops)) return true;
  const elements = Array.isArray(value) ? value : [value];
  for (let i = 0; i < elements.length; i++) {
    if (matchElement(elements[i], ops)) return true;
  }
  return false;
};

const matchWhere = (conditions, data) => {
  for (let i = 0; i < conditions.length; i++) {
    const condition = conditions[i];
    if (!matchOps(readField(data, condition.path), condition.ops)) {
      return false;
    }
  }
  return true;
};

const matchText = (definition, text, data) => {
  const tokens = textTokens(definition, data);
  const has = (token) => tokens.includes(token);
  if (text.tokens.length === 0) return false;
  return text.mode === 'or' ? text.tokens.some(has) : text.tokens.every(has);
};

const sortKeys = (sort, data) => sort.map((item) => readField(data, item.path));

// The default order is the physical one: ascending slot, no logical meaning.
// An explicit sort breaks ties by the id, because the public id orders them
const compareSlots = (a, b) => {
  if (a.slot === b.slot) return 0;
  return a.slot < b.slot ? -1 : 1;
};

const compareEntries = (sort) => (a, b) => {
  if (sort.length === 0) return compareSlots(a, b);
  for (let i = 0; i < sort.length; i++) {
    const order = compareValues(a.keys[i], b.keys[i]);
    if (order !== 0) return sort[i].isDesc ? -order : order;
  }
  if (a.meta.id === b.meta.id) return 0;
  return a.meta.id < b.meta.id ? -1 : 1;
};

// Bounded top-K window over a stream of matched entries
class QueryWindow {
  constructor(size, compare) {
    this.size = size;
    this.compare = compare;
    this.items = [];
    this.count = 0;
  }

  isFull() {
    return this.items.length >= this.size;
  }

  offer(entry) {
    this.count++;
    const { items } = this;
    if (this.size === 0) return;
    if (this.isFull() && this.compare(entry, items[items.length - 1]) >= 0) {
      return;
    }
    const after = (item) => this.compare(item, entry) <= 0;
    items.splice(partitionPoint(items, after), 0, entry);
    if (items.length > this.size) items.pop();
  }
}

const eqScalar = (ops) => (isScalar(ops.eq) ? ops.eq : undefined);

// Range operands are non-null scalars after normalization
const rangeOf = (ops) => {
  const operators = RANGE_OPERATORS.filter((op) => ops[op] !== undefined);
  if (operators.length === 0) return null;
  return Object.fromEntries(operators.map((op) => [op, ops[op]]));
};

// Match leading index fields: equality prefix, then optional range/prefix
const matchIndex = (definition, conditions) => {
  const byName = new Map();
  for (let i = 0; i < conditions.length; i++) {
    byName.set(conditions[i].name, conditions[i].ops);
  }
  const prefix = [];
  let range = null;
  let startsWith = null;
  for (let i = 0; i < definition.fields.length; i++) {
    const ops = byName.get(definition.fields[i].join('.'));
    if (!ops) break;
    const value = eqScalar(ops);
    if (value !== undefined) {
      prefix.push(value);
      continue;
    }
    range = rangeOf(ops);
    startsWith = ops.prefix ?? null;
    break;
  }
  if (definition.kind === 'reference') {
    const isId = prefix.length === 1 && typeof prefix[0] === 'string';
    if (!isId) return null;
  }
  const isPartial = prefix.length > 0 || range || startsWith !== null;
  if (!isPartial) return null;
  const isFull = prefix.length === definition.fields.length;
  const isUnique = definition.unique && isFull;
  const score = (isUnique ? 1000 : 0) + prefix.length * 10;
  const rangeScore = range || startsWith !== null ? 1 : 0;
  return {
    definition,
    prefix,
    range,
    startsWith,
    score: score + rangeScore,
    isFull,
  };
};

const pickIndex = (indexSet, entity, conditions) => {
  const definitions = indexSet.definitionsOf(entity);
  let best = null;
  for (let i = 0; i < definitions.length; i++) {
    if (definitions[i].kind === 'text') continue;
    const plan = matchIndex(definitions[i], conditions);
    if (plan && (!best || plan.score > best.score)) best = plan;
  }
  return best;
};

const planLookup = (plan, limit) => {
  if (plan.isFull && !plan.range && plan.startsWith === null) {
    return { eq: plan.prefix, limit };
  }
  const { prefix, range, startsWith } = plan;
  return { prefix, range, startsWith, limit };
};

// Only exact predicates may use the index count and page boundaries.
const orderedBounds = (ops) => {
  if (!ops) return keyBounds([]);
  const keys = Object.keys(ops);
  if (keys.length === 1 && isScalar(ops.eq)) return keyBounds([ops.eq]);
  for (const key of keys) {
    if (key !== 'prefix' && !RANGE_OPERATORS.includes(key)) return null;
  }
  if (ops.gt !== undefined && ops.gte !== undefined) return null;
  if (ops.lt !== undefined && ops.lte !== undefined) return null;
  const low = ops.gt ?? ops.gte;
  const high = ops.lt ?? ops.lte;
  if (low !== undefined && high !== undefined && !isComparable(low, high)) {
    return null;
  }
  return keyBounds([], ops, ops.prefix);
};

const orderedLookup = (indexSet, query) => {
  const { entity, conditions, sort, scope, offset, limit } = query;
  if (sort.length !== 1 || sort[0].isDesc || conditions.length > 1) return null;
  const field = sort[0].path.join('.');
  const [condition] = conditions;
  if (condition && condition.name !== field) return null;
  const definition = indexSet
    .definitionsOf(entity)
    .find((item) => item.ordered && item.fields[0][0] === field);
  if (!definition) return null;
  const bounds = orderedBounds(condition?.ops);
  if (!bounds) return null;
  return { name: definition.name, lookup: { scope, bounds, offset, limit } };
};

// Slots the index read with its ids; a hash per candidate otherwise, at
// most QUERY_MAX_CANDIDATES
const idsBySlot = (ids, slots) => {
  const slotOf = (id) => slots?.get(id) ?? recordSlot(id);
  const pairs = ids.map((id) => ({ id, slot: slotOf(id) }));
  return pairs.sort(compareSlots).map(({ id }) => id);
};

const projectData = (data, fields) => {
  if (!fields) return copyJson(data);
  const result = {};
  for (let i = 0; i < fields.length; i++) {
    const path = fields[i];
    const value = readField(data, path);
    if (value === undefined) continue;
    let node = result;
    for (let j = 0; j < path.length - 1; j++) {
      const isNode =
        typeof node[path[j]] === 'object' && node[path[j]] !== null;
      if (!isNode) node[path[j]] = {};
      node = node[path[j]];
    }
    node[path[path.length - 1]] = copyJson(value);
  }
  return result;
};

class QueryRun {
  constructor(source, indexSet, query, permit, observe) {
    this.source = source;
    this.indexSet = indexSet;
    this.query = query;
    this.permit = permit;
    this.observe = observe;
    const { sort, offset, limit } = query;
    this.window = new QueryWindow(offset + limit, compareEntries(sort));
    this.textDefinition = null;
    this.indexTotal = null;
    this.truncated = false;
    this.isComplete = true;
  }

  async accept(item) {
    const { query } = this;
    const { meta, data } = item;
    if (meta.deleted || meta.entity !== query.entity) return;
    if (query.scope !== null && meta.scope !== query.scope) return;
    if (!matchWhere(query.conditions, data)) return;
    const { text } = query;
    if (text && !matchText(this.textDefinition, text, data)) return;
    // A permit releases the row only by returning true
    const verdict = this.permit ? await this.permit(meta, data) : true;
    if (verdict !== true) return;
    const keys = sortKeys(query.sort, data);
    const isDefault = query.sort.length === 0;
    let slot = '';
    if (isDefault) slot = item.slot ?? recordSlot(meta.id);
    this.window.offer({ meta, data, keys, slot });
  }

  // The default order is the scan order: once the window is full, no later
  // record can enter it, so the scan stops at the next one. An explicit sort
  // needs every match, up to the candidate limit
  async scanAll() {
    const { entity, scope, cursor, sort } = this.query;
    let scanned = 0;
    const filter = { entity, scope, cursor };
    for await (const item of this.source.scan(filter, this.observe)) {
      if (sort.length === 0 && this.window.isFull()) {
        this.isComplete = false;
        break;
      }
      if (sort.length > 0 && ++scanned > QUERY_MAX_CANDIDATES) {
        this.truncated = true;
        break;
      }
      await this.accept(item);
    }
  }

  async hydrate(ids) {
    const items = await this.observe(() => this.source.getMany(ids));
    for (let i = 0; i < items.length; i++) {
      if (items[i]) await this.accept(items[i]);
    }
  }

  lookupPlan() {
    const { indexSet, query } = this;
    const { cursor } = query;
    const limit = QUERY_MAX_CANDIDATES;
    if (query.text) {
      const { tokens, mode } = query.text;
      return {
        name: this.textDefinition.name,
        lookup: { tokens, mode, limit, after: cursor },
      };
    }
    // A permit must see each candidate before offset, limit or count.
    const ordered = !this.permit && orderedLookup(indexSet, query);
    if (ordered) return ordered;
    const plan = pickIndex(indexSet, query.entity, query.conditions);
    if (!plan) return null;
    return {
      name: plan.definition.name,
      lookup: { ...planLookup(plan, limit), after: cursor },
    };
  }

  // Candidate ids, in slot order for the default order; null to scan
  async candidates() {
    const { indexSet, query } = this;
    const plan = this.lookupPlan();
    if (!plan) return null;
    const read = () => indexSet.lookup(plan.name, plan.lookup);
    const found = await this.observe(read).catch(() => null);
    if (!found) return null;
    if (plan.lookup.bounds) {
      this.indexTotal = found.total;
      return found.ids;
    }
    if (query.sort.length > 0) {
      this.truncated = found.truncated;
      return found.ids;
    }
    if (!found.truncated) return idsBySlot(found.ids, found.slots);
    // Key order can omit earlier slots. Stream distinct matching ids in slot
    // order and let the bounded result window select the requested page.
    const { backend } = indexSet;
    const observe = (read) => this.observe(() => indexSet.read(read));
    return backend.scanIds(plan.name, plan.lookup, observe);
  }

  async execute() {
    const { query, indexSet } = this;
    if (query.text) {
      const definitions = indexSet.definitionsOf(query.entity);
      this.textDefinition = definitions.find((item) => item.kind === 'text');
      if (!this.textDefinition) {
        throw new TypeError('Entity has no text fields');
      }
      if (query.text.tokens.length === 0) return;
    }
    const ids = await this.candidates();
    if (!ids) {
      await this.scanAll();
      return;
    }
    const isDefaultOrder = query.sort.length === 0;
    let batch = [];
    for await (const id of ids) {
      // Later slots cannot enter a full window in slot order
      if (isDefaultOrder && this.window.isFull()) {
        this.isComplete = false;
        return;
      }
      batch.push(id);
      if (batch.length === QUERY_BATCH) {
        await this.hydrate(batch);
        batch = [];
      }
    }
    if (batch.length > 0) await this.hydrate(batch);
  }

  page() {
    const { query, window } = this;
    const offset = this.indexTotal === null ? query.offset : 0;
    const items = window.items.slice(offset).map(({ meta, data }) => {
      const { id, entity, scope, revision } = meta;
      const projected = projectData(data, query.fields);
      return { id, entity, scope, revision, data: projected };
    });
    // A full window in the default order never reports a total: whether the
    // scan stopped early would tell whether any record, readable or not,
    // follows the page
    const isFull = query.sort.length === 0 && window.isFull();
    const isTotal = this.isComplete && !this.truncated && !isFull;
    const total = this.indexTotal ?? (isTotal ? window.count : null);
    const last = window.items.at(-1);
    const isMore = query.sort.length === 0 && window.isFull() && items.length;
    const cursor = isMore ? last.slot : null;
    return { items, total, truncated: this.truncated, cursor };
  }
}

const directRead = (read) => read();

// Let a waiting writer proceed between batches. If it commits, retry once
// under one shared lock. An application permit must always run outside that
// lock, so its retry takes the same generation check as its first attempt.
const runQuery = async (source, indexSet, query, options = {}) => {
  const { permit = null, observe = directRead } = options;
  const attempt = async (read) => {
    const generation = await read(source.generation);
    const run = new QueryRun(source, indexSet, query, permit, read);
    await run.execute();
    const after = await read(source.generation);
    return after === generation ? { ...run.page(), generation } : null;
  };
  const page = await attempt(observe);
  if (page) return page;
  const retry = permit
    ? await attempt(observe)
    : await observe(() => attempt(directRead));
  if (retry) return retry;
  // An empty page with no cursor would end a paging loop silently
  throw codedError('EBUSY', 'Storage changed during the query');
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

// entry-index.js

// About 128 operations per bucket file on average, up to about 256 in a
// bucket the current round of splits has not reached yet
const BUCKET_LOAD = 128;
const OPERATION_INDEX_DOMAIN = 'gs:entry:operation:3';
const OPERATION_INDEX_FIELDS = [
  'entity',
  'scope',
  'bucket',
  'operations',
  'seqs',
];

// Buckets for a list with `count` operations
const bucketCount = (count) => Math.max(1, Math.ceil(count / BUCKET_LOAD));

const highestPower = (value) => {
  let power = 1;
  while (power * 2 <= value) power *= 2;
  return power;
};

// Linear hashing over 52 bits of the operation's digest: buckets before
// the split point use one more bit. The salt is the list's own random one
// on this storage, so ids chosen elsewhere cannot fill one bucket
const operationBucket = (salt, operation, buckets) => {
  const text = `${OPERATION_INDEX_DOMAIN}\n${salt}\n${operation}`;
  const hex = createHash('sha256').update(text).digest('hex');
  const hash = parseInt(hex.slice(0, 13), 16);
  const level = highestPower(buckets);
  const low = hash % level;
  return low < buckets - level ? hash % (level * 2) : low;
};

// The bucket among the first `buckets` that a newer one splits from
const ancestorOf = (bucket, buckets) => {
  let source = bucket;
  while (source >= buckets) source -= highestPower(source);
  return source;
};

const indexName = (bucket) => `operations-${bucket}.json`;

const isIndexFile = (stored, list, bucket) => {
  if (!hasExactKeys(stored, OPERATION_INDEX_FIELDS)) return false;
  const { operations, seqs } = stored;
  const isFile =
    stored.entity === list.entity &&
    stored.scope === list.scope &&
    stored.bucket === bucket &&
    Array.isArray(operations) &&
    Array.isArray(seqs) &&
    operations.length === seqs.length;
  if (!isFile) return false;
  for (let i = 0; i < seqs.length; i++) {
    if (!isRecordId(operations[i])) return false;
    if (!isNatural(seqs[i]) || seqs[i] < 1) return false;
  }
  return true;
};

// The operation index of a list under its salt: bucket files of operation
// ids with the positions of their entries, addressed by linear hashing
// over the count of operations, so it keeps no state of its own. A bucket
// only names a position: the entry there proves the operation. Every
// bucket of a non-empty index is written when it appears, so a missing or
// damaged one is rebuilt from the list by the caller's `rebuild(bucket,
// buckets)`. A split writes the new bucket before the count that uses it
// is committed; operations left in the old bucket are ignored and go when
// it is next written
class OperationIndex {
  #files = null;
  #list = null;
  #salt = '';

  constructor(files, list, salt) {
    this.#files = files;
    this.#list = list;
    this.#salt = salt;
  }

  // `loaded` keeps the buckets one call has read under one count
  async #bucket(bucket, buckets, rebuild, loaded = null) {
    const known = loaded?.get(bucket);
    if (known !== undefined) return known;
    const found = await this.#read(bucket, buckets, rebuild);
    loaded?.set(bucket, found);
    return found;
  }

  async #read(bucket, buckets, rebuild) {
    const list = this.#list;
    const name = indexName(bucket);
    const stored = await readJsonOrNull(this.#files, list.folder, name);
    if (!isIndexFile(stored, list, bucket)) return rebuild(bucket, buckets);
    const found = new Map();
    const { operations, seqs } = stored;
    for (let i = 0; i < seqs.length; i++) found.set(operations[i], seqs[i]);
    return found;
  }

  // The position the index names for an operation, 0 when none. Lookups
  // and the plan of one call may share `loaded`, buckets by number
  async lookup(count, operation, rebuild, loaded = null) {
    if (count === 0) return 0;
    const buckets = bucketCount(count);
    const bucket = operationBucket(this.#salt, operation, buckets);
    const found = await this.#bucket(bucket, buckets, rebuild, loaded);
    return found.get(operation) ?? 0;
  }

  // Buckets to write when `count` operations become `next` with `added`
  // ones (`{ operation, seq }`): the buckets they go to, every new bucket
  // and the `repairs`, rebuilt buckets by number. Buckets in `loaded`
  // were read under `count` and are not changed
  async plan(count, next, added, rebuild, repairs, loaded = null) {
    const salt = this.#salt;
    const before = count === 0 ? 0 : bucketCount(count);
    const after = next === 0 ? 0 : bucketCount(next);
    const known = new Map(loaded ?? []);
    for (const bucket of repairs?.keys() ?? []) {
      known.set(bucket, repairs.get(bucket));
    }
    const load = (bucket) => this.#bucket(bucket, before, rebuild, known);
    const writes = new Map();
    // An old bucket keeps what it holds under the committed count, so a
    // crash before the commit loses nothing
    const keep = async (bucket) => {
      const found = await load(bucket);
      const kept = new Map();
      for (const operation of found.keys()) {
        if (operationBucket(salt, operation, before) !== bucket) continue;
        kept.set(operation, found.get(operation));
      }
      writes.set(bucket, kept);
    };
    for (const bucket of repairs?.keys() ?? []) await keep(bucket);
    for (let bucket = before; bucket < after; bucket++) {
      const moved = new Map();
      if (before > 0) {
        const found = await load(ancestorOf(bucket, before));
        for (const operation of found.keys()) {
          if (operationBucket(salt, operation, after) !== bucket) continue;
          moved.set(operation, found.get(operation));
        }
      }
      writes.set(bucket, moved);
    }
    for (const { operation, seq } of added) {
      const bucket = operationBucket(salt, operation, after);
      if (!writes.has(bucket)) await keep(bucket);
      writes.get(bucket).set(operation, seq);
    }
    return writes;
  }

  // One write of a bucket file each, to start when the caller chooses
  tasks(writes) {
    const list = this.#list;
    const { entity, scope } = list;
    const files = this.#files;
    const tasks = [];
    for (const bucket of writes.keys()) {
      const found = writes.get(bucket);
      const operations = [...found.keys()];
      const seqs = [...found.values()];
      const value = { entity, scope, bucket, operations, seqs };
      const name = indexName(bucket);
      tasks.push(() => writeJsonState(files, list.folder, name, value));
    }
    return tasks;
  }

  // Buckets are written together; none is read before the commit that
  // follows, so any of them may land without the others
  async write(writes) {
    const tasks = this.tasks(writes);
    await runAll(tasks);
  }
}

// entries.js

const ENTRIES_FOLDER = 'entries';
const ENTRY_STATE_FOLDER = 'state';
const ENTRY_HEAD = 'head.json';
const ENTRY_PERIOD = 'period.json';
const ENTRY_DOMAIN = 'gs:entry:1';
const ENTRY_CONTENT_DOMAIN = 'gs:entry:content:1';
const ENTRY_GENESIS_DOMAIN = 'gs:entry:genesis:1';
const ENTRY_LIST_DOMAIN = 'gs:entry:list:1';
const ENTRY_KEY_DOMAIN = 'gs:entry:ciphertext:1';
// Entries are accepted into 5-minute periods of UTC time
const PERIOD_MS = 300000;
// A list keeps its newest entries in its head and seals every 16 of them
// into a block file of their own
const BLOCK_ENTRIES = 16;
const MAX_APPEND = 1024;
// Lists of one shared commit: its callers wait for all of them
const MAX_GROUP_LISTS = 256;
// Files a shared commit writes side by side: each holds a descriptor and
// a thread of the pool while it flushes, and a process may have only
// 1,024 descriptors
const MAX_WRITES = 64;
const MAX_PAGE = 1024;
const DEFAULT_PAGE = 50;
// Entries one checked append stores together against one head
const MAX_CHECKED = 16;
// Canonical content of one entry. The head keeps the up to 15 newest
// entries, so each append writes them again until their block is sealed
const MAX_CONTENT_BYTES = 512 * 1024;
// Entries hashed side by side: a WebCrypto digest is a round trip to the
// thread pool, so one after another a path of 40 waits for 80 of them
const HASHES_AT_ONCE = 16;
const SALT_BYTES = 16;
const SALT = /^[0-9a-f]{32}$/;
const BLOCK_NAME = /^\d+\.json$/;
const LINK_FIELDS = [
  'seq',
  'period',
  'prev',
  'skip',
  'digest',
  'hash',
  'operation',
];
const STORED_ENTRY = LINK_FIELDS.concat('body');
const HEAD_FIELDS = [
  'entity',
  'scope',
  'seq',
  'hash',
  'period',
  'tail',
  'salt',
];
const BLOCK_FIELDS = ['entity', 'scope', 'block', 'entries'];
const EMPTY_FIELDS = ['entity', 'scope', 'seq'];

// The position the second link of entry n names; 0 is the list's start.
// Skew binary jumps (Myers, 1983): n splits into the largest 2^k - 1
// below it and the rest, and a jump of a whole 2^k - 1 goes back to the
// start of that part. A path between any two entries then takes at most
// about 3 log2(n) steps, where clearing low bits takes about log2(n)^2 / 4
const skipOf = (n) => {
  let base = 0;
  let rest = n;
  while (rest > 0) {
    let part = 1;
    while (part * 2 + 1 <= rest) part = part * 2 + 1;
    if (part === rest) return base;
    base += part;
    rest -= part;
  }
  return 0;
};

// Positions from `from` down to `to`, each named by a link of the one
// before it: at most about 3 log2(from) steps through the skip links
const entryPath = (from, to) => {
  const isRange = isNatural(to) && to >= 1 && isNatural(from) && from >= to;
  if (!isRange) throw new RangeError('Invalid entry path');
  const path = [from];
  let at = from;
  while (at > to) {
    const skip = skipOf(at);
    at = skip >= to ? skip : at - 1;
    path.push(at);
  }
  return path;
};

const entryPeriod = (timeMs) => {
  if (!Number.isFinite(timeMs) || timeMs < 0) {
    throw new TypeError('Invalid clock time');
  }
  return Math.floor(timeMs / PERIOD_MS) * PERIOD_MS;
};

const slotOf = (domain, parts) =>
  createHash('sha256')
    .update(`${domain}\n${canonical(parts)}`)
    .digest('hex');

const listFolder = (slot) => `${ENTRIES_FOLDER}/${slot.slice(0, 2)}/${slot}`;

const blockOf = (seq) => Math.floor((seq - 1) / BLOCK_ENTRIES);

const blockName = (block) => `${block}.json`;

const createSalt = () =>
  toHex(crypto.getRandomValues(new Uint8Array(SALT_BYTES)));

// The value of entry 0: the start of the list, bound to its identity, the
// entity, the scope and the node that orders it
const entryGenesis = (list) =>
  digest(ENTRY_GENESIS_DOMAIN, [list.entity, list.scope, list.node]);

// The salt is erased with the content, so the digest of an erased entry
// cannot be matched against guessed contents
const contentDigest = (salt, content) =>
  digest(ENTRY_CONTENT_DOMAIN, [salt, content]);

// The operation is covered, so nobody who forwards entries can exchange
// the operations of two of them; an erased entry keeps it
const entryHash = (entry) => {
  const { seq, period, operation, prev, skip } = entry;
  const parts = [seq, period, operation, entry.digest, prev, skip];
  return digest(ENTRY_DOMAIN, parts);
};

const corruptedLog = (list, reason) => {
  const message = `Entry log ${list.entity} ${list.scope} is corrupted`;
  return codedError('ECORRUPT', `${message}: ${reason}`);
};

const isEntryLinks = (entry) =>
  isNatural(entry.seq) &&
  entry.seq >= 1 &&
  isNatural(entry.period) &&
  isRecordId(entry.operation) &&
  isDigest(entry.prev) &&
  isDigest(entry.skip) &&
  isDigest(entry.digest) &&
  isDigest(entry.hash);

const isStoredEntry = (entry) =>
  hasExactKeys(entry, STORED_ENTRY) &&
  isEntryLinks(entry) &&
  (entry.body === null || isPlainObject(entry.body));

const isEntryProofLink = (entry) =>
  hasExactKeys(entry, LINK_FIELDS) && isEntryLinks(entry);

// An erased body keeps only `mark`: the later entry that asked for it
const isErased = (entry) =>
  entry.body === null || hasExactKeys(entry.body, ['mark']);

const isEntryView = (entry) => {
  if (!isPlainObject(entry)) return false;
  if (!Object.hasOwn(entry, 'erased')) return isEntryProofLink(entry);
  if (!isEntryLinks(entry)) return false;
  const { erased, salt, content } = entry;
  if (erased === true) {
    return (salt === '' || salt === null) && content === null;
  }
  return (
    erased === false &&
    typeof salt === 'string' &&
    SALT.test(salt) &&
    isJson(content)
  );
};

// Stored entries of consecutive positions from `first`
const isEntryRun = (entries, first) => {
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (!isStoredEntry(entry) || entry.seq !== first + i) return false;
  }
  return true;
};

const isListFile = (value, fields, list) =>
  hasExactKeys(value, fields) &&
  value.entity === list.entity &&
  value.scope === list.scope;

// `salt` is the list's own for its operation index on this storage
const isHead = (head, list) => {
  if (!isListFile(head, HEAD_FIELDS, list)) return false;
  if (typeof head.salt !== 'string' || !SALT.test(head.salt)) return false;
  const { seq, hash, period, tail } = head;
  const isTip = isNatural(seq) && seq >= 1 && isDigest(hash);
  if (!isTip || !isNatural(period) || !Array.isArray(tail)) return false;
  if (tail.length !== seq % BLOCK_ENTRIES) return false;
  if (!isEntryRun(tail, seq - tail.length + 1)) return false;
  return tail.length === 0 || tail.at(-1).hash === hash;
};

// The head a first append writes before it seals blocks: the list stays
// empty until the append writes its head
const isEmptyHead = (head, list) =>
  isListFile(head, EMPTY_FIELDS, list) && head.seq === 0;

const isBlock = (stored, list, block) =>
  isListFile(stored, BLOCK_FIELDS, list) &&
  stored.block === block &&
  Array.isArray(stored.entries) &&
  stored.entries.length === BLOCK_ENTRIES &&
  isEntryRun(stored.entries, block * BLOCK_ENTRIES + 1);

const invalidEntry = (seq, reason) => ({ valid: false, seq, reason });

// The hash a newer entry links an older one with, '' when it links none
const linkTo = (newer, older) => {
  if (older.seq === newer.seq - 1) return newer.prev;
  if (older.seq === skipOf(newer.seq)) return newer.skip;
  return '';
};

// One head commits through `prev` and `skip` to one entry per position: a
// position that both routes of the given entries reach must hold the same
// entry by each. The position that differs, 0 when none does
const otherRoute = (entries) => {
  const hashes = new Map(entries.map((entry) => [entry.seq, entry.hash]));
  for (const entry of entries) {
    const before = hashes.get(entry.seq - 1);
    if (before !== undefined && before !== entry.prev) return entry.seq - 1;
    const position = skipOf(entry.seq);
    const skipped = position === 0 ? undefined : hashes.get(position);
    if (skipped !== undefined && skipped !== entry.skip) return position;
  }
  return 0;
};

const entryProblem = async (entry, genesis) => {
  const hash = await entryHash(entry);
  if (hash !== entry.hash) return 'Entry hash mismatch';
  if (entry.erased === false) {
    const expected = await contentDigest(entry.salt, entry.content);
    if (expected !== entry.digest) return 'Content digest mismatch';
  }
  if (genesis === '') return '';
  if (entry.seq === 1 && entry.prev !== genesis) return 'Wrong list start';
  const isStart = skipOf(entry.seq) === 0;
  return isStart && entry.skip !== genesis ? 'Wrong list start' : '';
};

// Entries, each named by a link of the next newer one: a contiguous page
// or a path through skip links. The newest one must have the trusted
// `hash` when it is given; `entity`, `scope` and `node` (default '') check
// the list's start
const verifyEntries = async (entries, options = {}) => {
  const isList = Array.isArray(entries) && entries.every(isEntryView);
  if (!isList) return invalidEntry(0, 'Invalid entries');
  const newest = entries.toSorted((a, b) => b.seq - a.seq);
  const { hash, entity, scope, node = '' } = options;
  const hasList = entity !== undefined && scope !== undefined;
  const genesis = hasList ? await entryGenesis({ entity, scope, node }) : '';
  const checks = newest.map((entry) => () => entryProblem(entry, genesis));
  const problems = await runAll(checks, HASHES_AT_ONCE);
  for (let i = 0; i < newest.length; i++) {
    const entry = newest[i];
    const problem = problems[i];
    if (problem !== '') return invalidEntry(entry.seq, problem);
    const isTrusted = i > 0 || hash === undefined || entry.hash === hash;
    if (!isTrusted) return invalidEntry(entry.seq, 'Untrusted newest entry');
    const isLinked = i === 0 || linkTo(newest[i - 1], entry) === entry.hash;
    if (!isLinked) return invalidEntry(entry.seq, 'Entry is not linked');
    if (i > 0 && entry.period > newest[i - 1].period) {
      return invalidEntry(entry.seq, 'Period goes back');
    }
  }
  const differs = otherRoute(newest);
  if (differs > 0) return invalidEntry(differs, 'Links to the entry differ');
  return { valid: true, seq: 0, reason: '' };
};

// Three bytes at most per UTF-16 unit: most contents need no encoding
const checkContentSize = (content) => {
  const text = canonical(content);
  if (text.length * 3 <= MAX_CONTENT_BYTES) return;
  if (canonicalBytes(content).length <= MAX_CONTENT_BYTES) return;
  throw codedError('ELIMIT', 'Entry content is larger than 512 KiB');
};

// One entry or a list of them, as `{ operation, content }`: a well-formed
// id for duplicates and any JSON value, copied before the caller can
// change it
const appendItems = (items) => {
  const list = Array.isArray(items) ? items : [items];
  if (list.length === 0 || list.length > MAX_APPEND) {
    throw new RangeError(`Append 1 to ${MAX_APPEND} entries`);
  }
  return list.map((item) => {
    if (!isPlainObject(item) || !isRecordId(item.operation)) {
      throw new TypeError('Invalid entry operation');
    }
    if (item.content === undefined || !isJson(item.content)) {
      throw new TypeError('Invalid entry content');
    }
    checkContentSize(item.content);
    return { operation: item.operation, content: copyJson(item.content) };
  });
};

// Appends that wait for the record lock together share one commit: the
// files of every list first, then every head. By the storage's run: the
// group open to new calls, and lists parked while their key store is
// locked, each with the calls that wait for it in order
const appendStates = new WeakMap();

const appendState = (run) => {
  let state = appendStates.get(run);
  if (state === undefined) {
    state = { open: null, parked: new Map() };
    appendStates.set(run, state);
  }
  return state;
};

const isWaiting = (call) => !call.settled;

const settleCall = (call, error, value) => {
  if (call.settled) return;
  call.settled = true;
  call.signal?.removeEventListener('abort', call.abort);
  if (error) call.reject(error);
  else call.resolve(value);
};

// In the record lock a call whose grant no longer allows it leaves
const isGranted = (call) => {
  try {
    call.check();
    return true;
  } catch (error) {
    settleCall(call, error);
    return false;
  }
};

const isStarting = (call) => isWaiting(call) && isGranted(call);

// A call may leave only before an attempt starts or between attempts
const watchAbort = (call) => {
  const { signal } = call;
  if (!signal) return;
  call.abort = () => {
    if (call.started) return;
    settleCall(call, signal.reason);
  };
  signal.addEventListener('abort', call.abort, { once: true });
};

const failCalls = (calls, error) => {
  for (const call of calls) settleCall(call, error);
};

// Calls of a list whose key store is locked wait for an unlock outside
// any group, so they hold no other list; later calls of the list queue
// behind them. An attempt unparks the list while it holds the lock, and a
// locked store parks it again for the next attempt
const parkCalls = (run, state, list, calls) => {
  const known = state.parked.get(list.folder);
  if (known) {
    for (const call of calls) known.calls.push(call);
    return;
  }
  const parked = { list, calls: calls.slice() };
  state.parked.set(list.folder, parked);
  const attempt = async (files) => {
    if (state.parked.get(list.folder) === parked) {
      state.parked.delete(list.folder);
    }
    const waiting = parked.calls.filter(isStarting);
    parked.calls = waiting;
    if (waiting.length === 0) return;
    for (const call of waiting) call.started = true;
    const batches = waiting.map((call) => call.batch);
    const outcomes = await files.appendLists([{ list, batches }]);
    const { results, error } = outcomes[0];
    if (error?.code === 'ELOCKED') {
      for (const call of waiting) call.started = false;
      state.parked.set(list.folder, parked);
      throw error;
    }
    for (let i = 0; i < waiting.length; i++) {
      settleCall(waiting[i], error, results?.[i]);
    }
  };
  run.write(undefined, attempt).catch((error) => {
    if (state.parked.get(list.folder) === parked) {
      state.parked.delete(list.folder);
    }
    failCalls(parked.calls, error);
  });
};

// One attempt of a shared group: lists apart from each other, each with
// its own result or error
const startGroup = (run, state, group) => {
  const attempt = async (files) => {
    if (state.open === group) state.open = null;
    const parts = [];
    for (const part of group.lists.values()) {
      const calls = part.calls.filter(isStarting);
      part.calls = [];
      if (calls.length === 0) continue;
      if (state.parked.has(part.list.folder)) {
        parkCalls(run, state, part.list, calls);
        continue;
      }
      part.calls = calls;
      parts.push(part);
    }
    if (parts.length === 0) return;
    for (const part of parts) {
      for (const call of part.calls) call.started = true;
    }
    const batches = parts.map((part) => ({
      list: part.list,
      batches: part.calls.map((call) => call.batch),
    }));
    const outcomes = await files.appendLists(batches);
    for (let i = 0; i < parts.length; i++) {
      const { list, calls } = parts[i];
      const { results, error } = outcomes[i];
      if (error?.code === 'ELOCKED') {
        for (const call of calls) call.started = false;
        parts[i].calls = [];
        parkCalls(run, state, list, calls);
        continue;
      }
      for (let j = 0; j < calls.length; j++) {
        settleCall(calls[j], error, results?.[j]);
      }
    }
  };
  run.write(undefined, attempt).catch((error) => {
    if (state.open === group) state.open = null;
    for (const part of group.lists.values()) failCalls(part.calls, error);
  });
};

// Joins the open group, or opens one that starts at once when the lock is
// free: calls that queue meanwhile form the next group. A group holds up
// to MAX_GROUP_LISTS lists and MAX_APPEND new entries a list
const appendTogether = (run, list, batch, signal, check) =>
  new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const call = {
      batch,
      signal,
      check,
      abort: null,
      started: false,
      settled: false,
      resolve,
      reject,
    };
    const state = appendState(run);
    const parked = state.parked.get(list.folder);
    if (parked) {
      parked.calls.push(call);
      watchAbort(call);
      return;
    }
    let group = state.open;
    let part = group?.lists.get(list.folder);
    const isFull = part
      ? part.size + batch.length > MAX_APPEND
      : group === null || group.lists.size >= MAX_GROUP_LISTS;
    if (isFull) {
      group = { lists: new Map() };
      state.open = group;
      part = undefined;
    }
    if (part === undefined) {
      part = { list, size: 0, calls: [] };
      group.lists.set(list.folder, part);
    }
    part.size += batch.length;
    part.calls.push(call);
    watchAbort(call);
    if (isFull) startGroup(run, state, group);
  });

// A task that gives its error instead of throwing it, null when it is done
const caught = (task) => () =>
  task().then(
    () => null,
    (error) => error,
  );

const isEntryPosition = (value) =>
  value === undefined || (Number.isSafeInteger(value) && value >= 0);

const pageRange = (options) => {
  const { before, after, limit = DEFAULT_PAGE } = options;
  const isLimit = Number.isSafeInteger(limit) && limit > 0;
  if (!isLimit || limit > MAX_PAGE) {
    throw new RangeError(`Read 1 to ${MAX_PAGE} entries`);
  }
  if (!isEntryPosition(before) || !isEntryPosition(after)) {
    throw new TypeError('Invalid entry position');
  }
  if (before !== undefined && after !== undefined) {
    throw new TypeError('Read before or after a position, not both');
  }
  return { before, after, limit };
};

// Positions `read` returns from a list whose newest entry is `last`
const pageWindow = (range, last) => {
  const { before, after, limit } = range;
  if (after !== undefined) {
    return { from: after + 1, to: Math.min(last, after + limit) };
  }
  const to = Math.min(last, (before ?? last + 1) - 1);
  return { from: Math.max(1, to - limit + 1), to };
};

const checkSeq = (seq) => {
  if (!Number.isSafeInteger(seq) || seq < 1) {
    throw new TypeError('Invalid entry position');
  }
};

const missingEntry = (seq) =>
  codedError('ENOTFOUND', `Entry ${seq} is not in the log`);

const entryContext = (list, seq, version) => ({
  domain: ENTRY_KEY_DOMAIN,
  entity: list.entity,
  scope: list.scope,
  seq,
  version,
});

const headView = (head, genesis) =>
  head === null
    ? { seq: 0, hash: genesis, period: 0 }
    : { seq: head.seq, hash: head.hash, period: head.period };

const isSameHead = (a, b) => a.seq === b.seq && a.hash === b.hash;

const movedOn = (list) =>
  codedError('EPRIOR', `Entry log ${list.entity} ${list.scope} moved on`);

const entryProofLink = (entry) => ({
  seq: entry.seq,
  period: entry.period,
  prev: entry.prev,
  skip: entry.skip,
  digest: entry.digest,
  hash: entry.hash,
  operation: entry.operation,
});

const entryView = (entry, salt, content, erased) => ({
  ...entryProofLink(entry),
  salt,
  content,
  erased,
});

// Identity and folder of the list of an entity in a scope that a node
// orders: the node of the periods, '' without them
const entryList = (entity, scope, node = '') => {
  if (typeof scope !== 'string' || !isJson(scope)) {
    throw new TypeError('Invalid log scope');
  }
  if (typeof node !== 'string' || !isJson(node)) {
    throw new TypeError('Invalid log node');
  }
  const slot = slotOf(ENTRY_LIST_DOMAIN, [entity.name, scope, node]);
  const folder = listFolder(slot);
  const { encrypt } = entity;
  const isLedger = entity.isLedger === true;
  return { entity: entity.name, scope, node, encrypt, isLedger, folder };
};

// The writes of synchronized records in one scope, as `{ id, revision }`
// under the sequence of the write, kept by a storage with period hashes
const CHANGE_ENTITY = Object.freeze({ name: 'changes', encrypt: '' });

const changeList = (scope, node) => entryList(CHANGE_ENTITY, scope, node);

// Application events of `storage.audit()`, by scope
const AUDIT_ENTITY = Object.freeze({ name: 'audit', encrypt: '' });

const auditList = (scope, node) => entryList(AUDIT_ENTITY, scope, node);

// The calls of a contract, scoped by its hash: each the result digest and
// the revisions it read, or the status of a failure
const INVOCATION_ENTITY = Object.freeze({ name: 'invocations', encrypt: '' });

const invocationList = (contract, node) =>
  entryList(INVOCATION_ENTITY, contract, node);

// Lists only the storage writes, with their names in a refusal
const SYSTEM_LISTS = new Map([
  [CHANGE_ENTITY.name, 'change lists'],
  [AUDIT_ENTITY.name, 'audit lists'],
  [INVOCATION_ENTITY.name, 'invocation lists'],
]);

// A grant selects a list by entity and scope. A list has no record for
// the grant's `filter` or `validate`, so a grant with either is refused
// rather than taken without them. Its signal ends the call, and `check`
// asks it again in the record lock before a write
const listGrant = (right, list, options) => {
  const { access, signal } = options;
  if (access === undefined) return { signal, check: () => {} };
  if (access.hasReadFilter || access.hasValidator) {
    const message = 'Entry lists take no grant with filter or validate';
    throw codedError('EACCESS', message);
  }
  const resource = { entity: list.entity, scope: list.scope, id: '' };
  const check = () => access.assert(right, resource);
  check();
  return { signal: combinedSignal(signal, access.signal), check };
};

// The position and hash that name an entry, null without one
const entryReference = (entry) =>
  entry === null ? null : { seq: entry.seq, hash: entry.hash };

const kindError = (list, kind) =>
  codedError('EINVALID', `Entry log ${list.entity} ${list.scope} is ${kind}`);

const sealEntry = async (keys, list, seq, plain) => {
  const key = await loadRecordKey(keys, list.encrypt);
  const { version } = key;
  const context = entryContext(list, seq, version);
  const seal = (named) => sealText(named.secretKey, plain, context);
  const frame = await keys.use(key, seal);
  return { version, frame };
};

const unsealEntry = async (keys, list, entry) => {
  const { version, frame } = entry.body;
  const isSealed = Number.isSafeInteger(version) && version > 0;
  if (!isSealed || typeof frame !== 'string') {
    throw corruptedLog(list, `entry ${entry.seq} body`);
  }
  const key = await loadRecordKey(keys, list.encrypt, version);
  const context = entryContext(list, entry.seq, version);
  const open = (named) => openText(named.secretKey, frame, context);
  try {
    return await keys.use(key, open);
  } catch (cause) {
    if (cause?.code === 'ELOCKED' || cause?.code === 'EKEY') throw cause;
    throw corruptedLog(list, `entry ${entry.seq} encryption tag`);
  }
};

// The view of a stored entry, its body opened with the list's key
const openEntry = async (keys, list, entry) => {
  if (isErased(entry)) return entryView(entry, '', null, true);
  const plain = list.encrypt
    ? await unsealEntry(keys, list, entry)
    : entry.body;
  const isPlain =
    hasExactKeys(plain, ['salt', 'content']) &&
    typeof plain.salt === 'string' &&
    SALT.test(plain.salt) &&
    isJson(plain.content);
  if (!isPlain) throw corruptedLog(list, `entry ${entry.seq} body`);
  return entryView(entry, plain.salt, plain.content, false);
};

// Every entry the caller reads is checked by its own hash and content,
// and by the link of the entry after it
const checkedViews = async (list, views, hash) => {
  const { entity, scope, node } = list;
  const result = await verifyEntries(views, { hash, entity, scope, node });
  if (!result.valid) {
    throw corruptedLog(list, `entry ${result.seq}: ${result.reason}`);
  }
  return views;
};

// The blocks of a path read side by side, one entry of each: the other
// entries come from the blocks these reads keep. A failed read is left to
// the walk in path order, which meets it again
const pathViews = async (seqs, viewAt) => {
  const views = new Map();
  const blocks = new Set();
  const reads = [];
  for (let i = 0; i < seqs.length; i++) {
    const seq = seqs[i];
    const block = blockOf(seq);
    if (blocks.has(block)) continue;
    blocks.add(block);
    const read = async () => views.set(seq, await viewAt(seq));
    reads.push(() => read().catch(() => {}));
  }
  await runAll(reads);
  return views;
};

const pathOptions = ({ from, to, hash, links = false }) => {
  if (from !== undefined) checkSeq(from);
  if (to !== undefined) checkSeq(to);
  if (from !== undefined && !isDigest(hash)) {
    throw new TypeError('A path from an entry needs its trusted hash');
  }
  if (typeof links !== 'boolean') throw new TypeError('Invalid links option');
  return { from, to, hash, links };
};

// The skip path from `from` (the head by default) down to `to` (1 by
// default) of an own list or a copy, against the head's hash or the given
// one. `viewAt(seq)` opens the entry of a position; a damaged one makes
// the path invalid at that position
const verifyPath = async (list, head, options, viewAt) => {
  const last = head?.seq ?? 0;
  const from = options.from ?? last;
  const to = options.to ?? 1;
  if (from === 0) return { valid: true, entries: [], seq: 0, reason: '' };
  if (from > last) throw missingEntry(from);
  if (to > from) throw new RangeError('Invalid entry path');
  const hash = options.from === undefined ? head.hash : options.hash;
  const seqs = entryPath(from, to);
  const known = await pathViews(seqs, viewAt);
  const views = [];
  for (const seq of seqs) {
    try {
      const view = known.get(seq) ?? viewAt(seq);
      views.push(await view);
    } catch (error) {
      if (error?.code !== 'ECORRUPT') throw error;
      return { valid: false, entries: [], seq, reason: error.message };
    }
  }
  const { entity, scope, node } = list;
  const result = await verifyEntries(views, { hash, entity, scope, node });
  return { ...result, entries: result.valid ? views : [] };
};

// The folders of every list, own or copied
const listFolders = async (files) => {
  const folders = [];
  for (const { name } of await files.measure(ENTRIES_FOLDER)) {
    const group = `${ENTRIES_FOLDER}/${name}`;
    const lists = await files.measure(group);
    for (const list of lists) folders.push(`${group}/${list.name}`);
  }
  return folders;
};

const isBlockName = (name) => BLOCK_NAME.test(name);

// The contents of entries as a head or a block of `list` stores them.
// Links and erased entries have none
const storedContents = async (keys, list, entries) => {
  if (!Array.isArray(entries)) throw corruptedLog(list, 'entries');
  const contents = [];
  for (const entry of entries) {
    if (isEntryProofLink(entry)) continue;
    if (!isStoredEntry(entry)) throw corruptedLog(list, 'entry');
    const { content } = await openEntry(keys, list, entry);
    contents.push(content);
  }
  return contents;
};

// Entry lists of one storage: files, links and encryption. Callers hold
// the storage's records lock: shared for reads, exclusive for writes
class EntryFiles {
  #files = null;
  #keys = null;
  #now = null;
  #periods = null;
  #added = null;
  // The newest period any entry was accepted in: periods never go back
  #floor = -1;

  // `periods` gives the period of new entries, is told of each list that
  // enters a period, and may hold an erasure until its period is closed.
  // `added` is told of each content before it is written
  constructor(files, keys, now, periods = null, added = () => {}) {
    this.#files = files;
    this.#keys = keys;
    this.#now = now;
    this.#periods = periods;
    this.#added = added;
  }

  #indexOf(list, salt) {
    return new OperationIndex(this.#files, list, salt);
  }

  async #head(list) {
    const files = this.#files;
    const head = await readJsonState(files, list.folder, ENTRY_HEAD);
    if (head === undefined) return this.#noHead(list);
    if (head?.copy === true) throw kindError(list, 'a copy');
    if (isEmptyHead(head, list)) return null;
    if (!isHead(head, list)) throw corruptedLog(list, 'head');
    return head;
  }

  // A list without a head is empty while it has no block: a block without
  // a head is history whose head was lost, which an append would write
  // over. A first append writes an empty head before any block, so a
  // crash in it never leaves a block without a head
  async #noHead(list) {
    const block = await this.#files.read(list.folder, blockName(0));
    if (block !== undefined) throw corruptedLog(list, 'head is missing');
    return null;
  }

  async #block(list, block, blocks) {
    const known = blocks.get(block);
    if (known) return known;
    const name = blockName(block);
    const stored = await readJsonState(this.#files, list.folder, name);
    if (!isBlock(stored, list, block)) {
      throw corruptedLog(list, `block ${block}`);
    }
    blocks.set(block, stored.entries);
    return stored.entries;
  }

  // A stored entry of a committed position; `blocks` keeps the blocks one
  // call reads
  async #entryAt(list, head, seq, blocks) {
    const sealed = head.seq - head.tail.length;
    if (seq > sealed) return head.tail[seq - sealed - 1];
    const block = blockOf(seq);
    const entries = await this.#block(list, block, blocks);
    return entries[seq - block * BLOCK_ENTRIES - 1];
  }

  #seal(list, seq, plain) {
    return sealEntry(this.#keys, list, seq, plain);
  }

  #view(list, entry) {
    return openEntry(this.#keys, list, entry);
  }

  // The operation index names a position; only an entry there with the
  // same operation counts. The index counts one operation per entry
  async #lookup(list, head, operation, blocks, reads = null) {
    if (head === null) return null;
    const repairs = reads?.repairs ?? null;
    const rebuild = (bucket, buckets) =>
      this.#rebuild(list, head, bucket, buckets, repairs);
    const index = this.#indexOf(list, head.salt);
    const loaded = reads?.loaded ?? null;
    const seq = await index.lookup(head.seq, operation, rebuild, loaded);
    if (seq === 0 || seq > head.seq) return null;
    const entry = await this.#entryAt(list, head, seq, blocks);
    return entry.operation === operation ? entry : null;
  }

  // A missing or damaged bucket of the operation index, read again from
  // the whole list; `repairs` keeps it to be written by the next append
  async #rebuild(list, head, bucket, buckets, repairs) {
    const known = repairs?.get(bucket);
    if (known) return known;
    const found = new Map();
    let blocks = new Map();
    for (let seq = 1; seq <= head.seq; seq++) {
      if (seq % BLOCK_ENTRIES === 1) blocks = new Map();
      const entry = await this.#entryAt(list, head, seq, blocks);
      const at = operationBucket(head.salt, entry.operation, buckets);
      if (at !== bucket) continue;
      found.set(entry.operation, seq);
    }
    repairs?.set(bucket, found);
    return found;
  }

  async #acceptedPeriod(head) {
    if (this.#floor < 0) {
      const files = this.#files;
      const folder = ENTRY_STATE_FOLDER;
      const stored = await readJsonState(files, folder, ENTRY_PERIOD);
      const floor = stored === undefined ? 0 : stored?.period;
      if (!isNatural(floor)) {
        throw codedError('ECORRUPT', 'Invalid accepted period');
      }
      this.#floor = floor;
    }
    const periods = this.#periods;
    const now = periods ? periods.period() : entryPeriod(this.#now());
    return Math.max(now, this.#floor, head?.period ?? 0);
  }

  async #hashAt(list, head, seq, created, blocks) {
    const stored = head?.seq ?? 0;
    if (seq > stored) return created[seq - stored - 1].hash;
    return (await this.#entryAt(list, head, seq, blocks)).hash;
  }

  async #create(list, head, items, period) {
    const created = [];
    const plains = [];
    const blocks = new Map();
    const genesis = await entryGenesis(list);
    let seq = head?.seq ?? 0;
    let prev = head?.hash ?? genesis;
    for (const item of items) {
      seq++;
      this.#added(item.content);
      const plain = { salt: createSalt(), content: item.content };
      const digestValue = await contentDigest(plain.salt, plain.content);
      const body = list.encrypt ? await this.#seal(list, seq, plain) : plain;
      const position = skipOf(seq);
      const skip =
        position === 0
          ? genesis
          : await this.#hashAt(list, head, position, created, blocks);
      const entry = {
        seq,
        period,
        prev,
        skip,
        digest: digestValue,
        hash: '',
        operation: item.operation,
        body,
      };
      entry.hash = await entryHash(entry);
      created.push(entry);
      plains.push(plain);
      prev = entry.hash;
    }
    return { created, plains };
  }

  // The head after `created` and the files that go before it: completed
  // blocks, the buckets of the operation index and the marker of a list
  // that enters a period. A file past the head is never read and is
  // written again later
  async #plan(list, head, created, period, reads) {
    const files = this.#files;
    const open = (head?.tail ?? []).concat(created);
    const last = created.at(-1);
    const first = last.seq - open.length + 1;
    const sealedCount = open.length - (last.seq % BLOCK_ENTRIES);
    const { entity, scope } = list;
    const salt = head?.salt ?? createSalt();
    const next = {
      entity,
      scope,
      seq: last.seq,
      hash: last.hash,
      period,
      tail: open.slice(sealedCount),
      salt,
    };
    const { repairs, loaded } = reads;
    const rebuild = (bucket, buckets) =>
      this.#rebuild(list, head, bucket, buckets, repairs);
    const count = head?.seq ?? 0;
    const index = this.#indexOf(list, salt);
    const writes = await index.plan(
      count,
      last.seq,
      created,
      rebuild,
      repairs,
      loaded,
    );
    const tasks = index.tasks(writes);
    for (let i = 0; i < sealedCount; i += BLOCK_ENTRIES) {
      const block = blockOf(first + i);
      const entries = open.slice(i, i + BLOCK_ENTRIES);
      const stored = { entity, scope, block, entries };
      const name = blockName(block);
      tasks.push(() => writeJsonState(files, list.folder, name, stored));
    }
    const periods = this.#periods;
    if (periods && head?.period !== period) {
      tasks.push(async () => periods.changed(list, period));
    }
    // A first append that seals blocks writes an empty head before them
    const isFirst = head === null && sealedCount > 0;
    const empty = isFirst ? { entity, scope, seq: 0 } : null;
    return { list, next, tasks, empty };
  }

  // The empty heads of first appends go first, then the files before the
  // heads of every list and the period floor together, then the heads
  // together. A list whose files fail keeps its head and gets its error;
  // null for a list committed
  async #commitAll(commits) {
    const files = this.#files;
    const failures = commits.map(() => null);
    const write = async () => {
      const firsts = [];
      for (let i = 0; i < commits.length; i++) {
        if (commits[i].empty !== null) firsts.push(i);
      }
      const empties = firsts.map((i) => () => {
        const { list, empty } = commits[i];
        return writeJsonState(files, list.folder, ENTRY_HEAD, empty);
      });
      const started = await runAll(empties.map(caught), MAX_WRITES);
      for (let i = 0; i < started.length; i++) failures[firsts[i]] = started[i];
      const floor = this.#floor;
      let period = floor;
      for (let i = 0; i < commits.length; i++) {
        period = Math.max(period, commits[i].next.period);
      }
      const isRaised = period > floor;
      const tasks = [];
      const owners = [];
      if (isRaised) {
        const value = { period };
        const folder = ENTRY_STATE_FOLDER;
        tasks.push(() => writeJsonState(files, folder, ENTRY_PERIOD, value));
        owners.push(-1);
      }
      for (let i = 0; i < commits.length; i++) {
        if (failures[i] !== null) continue;
        const listTasks = commits[i].tasks;
        for (let j = 0; j < listTasks.length; j++) {
          tasks.push(listTasks[j]);
          owners.push(i);
        }
      }
      const errors = await runAll(tasks.map(caught), MAX_WRITES);
      const lost = isRaised ? errors[0] : null;
      const isFloorLost = lost !== null;
      if (isRaised && !isFloorLost) this.#floor = period;
      for (let i = 0; i < errors.length; i++) {
        const owner = owners[i];
        if (owner >= 0 && errors[i] !== null) failures[owner] ??= errors[i];
      }
      const heads = [];
      const writers = [];
      for (let i = 0; i < commits.length; i++) {
        const { list, next } = commits[i];
        if (failures[i] !== null) continue;
        if (isFloorLost && next.period > floor) {
          failures[i] = lost;
          continue;
        }
        heads.push(() => writeJsonState(files, list.folder, ENTRY_HEAD, next));
        writers.push(i);
      }
      const written = await runAll(heads.map(caught), MAX_WRITES);
      for (let i = 0; i < written.length; i++) {
        if (written[i] !== null) failures[writers[i]] = written[i];
      }
    };
    await files.protect(write);
    return failures;
  }

  // Before validation and again in the lock. A retry of a stored batch
  // needs neither validation nor a matching head.
  async priorView(list, items, expected) {
    const head = await this.#head(list);
    const isStored = await this.#storedBatch(list, head, items);
    if (isStored) return null;
    const view = headView(head, await entryGenesis(list));
    if (!isSameHead(expected, view)) throw movedOn(list);
    return view;
  }

  // Whether the list holds every operation of a batch, which then gives
  // its stored entries; `ECONFLICT` when it holds only some
  async #storedBatch(list, head, items) {
    const blocks = new Map();
    let count = 0;
    for (let i = 0; i < items.length; i++) {
      const { operation } = items[i];
      const stored = await this.#lookup(list, head, operation, blocks);
      if (stored !== null) count++;
    }
    if (count === 0 || count === items.length) return count > 0;
    const message = `Entry log ${list.entity} ${list.scope} holds a part`;
    throw codedError('ECONFLICT', `${message} of the batch`);
  }

  async appendChecked(list, items, expected) {
    await this.priorView(list, items, expected);
    const parts = [{ list, batches: [items] }];
    const [outcome] = await this.appendLists(parts);
    if (outcome.error !== null) throw outcome.error;
    return outcome.results[0];
  }

  // Calls to several lists in one commit. Each list gets the results of
  // its calls, or the error that failed them all and left it as it was.
  // The calls of one list come in their order, each with the result it
  // would have alone: its entries, how many it appended and the head
  // after it. An operation the list holds, or one of an earlier call, is
  // not appended again: its stored entry is returned in its place
  async appendLists(parts) {
    const outcomes = [];
    const commits = [];
    const owners = [];
    for (let i = 0; i < parts.length; i++) {
      const { list, batches } = parts[i];
      try {
        const prepared = await this.#prepare(list, batches);
        outcomes.push({ results: prepared.results, error: null });
        if (prepared.commit === null) continue;
        commits.push(prepared.commit);
        owners.push(i);
      } catch (error) {
        outcomes.push({ results: null, error });
      }
    }
    if (commits.length === 0) return outcomes;
    const failures = await this.#commitAll(commits);
    for (let i = 0; i < failures.length; i++) {
      if (failures[i] === null) continue;
      outcomes[owners[i]] = { results: null, error: failures[i] };
    }
    return outcomes;
  }

  // Reads one list, creates its new entries and plans their commit: the
  // results of its calls, and the commit or null when nothing is new
  async #prepare(list, batches) {
    const head = await this.#head(list);
    const blocks = new Map();
    const reads = { repairs: new Map(), loaded: new Map() };
    const known = new Map();
    const fresh = new Map();
    const owners = new Map();
    for (let call = 0; call < batches.length; call++) {
      const items = batches[call];
      for (let i = 0; i < items.length; i++) {
        const item = items[i];
        const { operation } = item;
        if (known.has(operation) || fresh.has(operation)) continue;
        const stored = await this.#lookup(list, head, operation, blocks, reads);
        if (stored) {
          known.set(operation, await this.#view(list, stored));
          continue;
        }
        fresh.set(operation, item);
        owners.set(operation, call);
      }
    }
    const genesis = await entryGenesis(list);
    let last = headView(head, genesis);
    let created = [];
    let commit = null;
    if (fresh.size > 0) {
      const period = await this.#acceptedPeriod(head);
      const pending = [...fresh.values()];
      const made = await this.#create(list, head, pending, period);
      created = made.created;
      commit = await this.#plan(list, head, created, period, reads);
      for (let i = 0; i < created.length; i++) {
        const entry = created[i];
        const { salt, content } = made.plains[i];
        known.set(entry.operation, entryView(entry, salt, content, false));
      }
    }
    const results = [];
    let at = 0;
    for (let call = 0; call < batches.length; call++) {
      const start = at;
      while (
        at < created.length &&
        owners.get(created[at].operation) === call
      ) {
        last = headView(created[at], '');
        at++;
      }
      const entries = batches[call].map((item) => known.get(item.operation));
      results.push({ entries, appended: at - start, head: last });
    }
    return { results, commit };
  }

  async head(list) {
    const head = await this.#head(list);
    const genesis = head ? '' : await entryGenesis(list);
    return headView(head, genesis);
  }

  // Entries in ascending order: the newest page, the page before a
  // position or the page after one
  async read(list, range) {
    const head = await this.#head(list);
    const genesis = await entryGenesis(list);
    const view = headView(head, genesis);
    const { from, to } = pageWindow(range, view.seq);
    if (from > to) return { entries: [], head: view };
    const blocks = new Map();
    const views = [];
    for (let seq = from; seq <= to; seq++) {
      const entry = await this.#entryAt(list, head, seq, blocks);
      views.push(await this.#view(list, entry));
    }
    const anchor =
      to === view.seq
        ? head.hash
        : (await this.#entryAt(list, head, to + 1, blocks)).prev;
    const entries = await checkedViews(list, views, anchor);
    return { entries, head: view };
  }

  async find(list, operation) {
    const head = await this.#head(list);
    const entry = await this.#lookup(list, head, operation, new Map());
    if (entry === null) return null;
    const views = await checkedViews(list, [await this.#view(list, entry)]);
    return views[0];
  }

  // The body goes; position, period, operation, digests and links stay,
  // so the entries around it still verify. The body keeps `mark`, the
  // later entry that asked for the erasure; with periods the erasure
  // waits under a mark of theirs, and `eraseMarked` makes it
  erase(list, seq, mark) {
    return this.#erase(list, seq, mark, this.#periods !== null);
  }

  eraseMarked(list, seq, mark) {
    return this.#erase(list, seq, mark, false);
  }

  async #erase(list, seq, mark, isHeld) {
    const head = await this.#head(list);
    if (head === null || seq > head.seq) throw missingEntry(seq);
    if (mark > head.seq) throw missingEntry(mark);
    const files = this.#files;
    const sealed = head.seq - head.tail.length;
    if (seq > sealed) {
      const entry = head.tail[seq - sealed - 1];
      if (isErased(entry)) return 'erased';
      if (isHeld) return this.#hold(list, entry, mark);
      entry.body = { mark };
      const write = () => writeJsonState(files, list.folder, ENTRY_HEAD, head);
      await files.protect(write);
      return 'erased';
    }
    const block = blockOf(seq);
    const entries = await this.#block(list, block, new Map());
    const entry = entries[seq - block * BLOCK_ENTRIES - 1];
    if (isErased(entry)) return 'erased';
    if (isHeld) return this.#hold(list, entry, mark);
    entry.body = { mark };
    const { entity, scope } = list;
    const stored = { entity, scope, block, entries };
    const name = blockName(block);
    await files.protect(() => writeJsonState(files, list.folder, name, stored));
    return 'erased';
  }

  async #hold(list, entry, mark) {
    await this.#periods.hold(list, entry, mark);
    return 'marked';
  }

  // Takes back an erasure the periods hold; false when there is none
  async restore(list, seq) {
    const entry = await this.#marked(list, seq);
    return entry === null ? false : this.#periods.release(list, entry);
  }

  // Until when `restore` works, null when there is nothing to restore
  async restoreUntil(list, seq) {
    const entry = await this.#marked(list, seq);
    return entry === null ? null : this.#periods.releaseUntil(list, entry);
  }

  // An entry whose erasure the periods may still hold
  async #marked(list, seq) {
    const head = await this.#head(list);
    if (head === null || seq > head.seq) throw missingEntry(seq);
    const entry = await this.#entryAt(list, head, seq, new Map());
    return isErased(entry) || this.#periods === null ? null : entry;
  }

  // The path from the newest entry, or from `from` with its trusted
  // `hash`, down to `to` through skip links. A damaged file is reported
  // as an invalid entry
  async verify(list, options) {
    const head = await this.#head(list);
    const blocks = new Map();
    const viewAt = async (seq) => {
      const entry = await this.#entryAt(list, head, seq, blocks);
      return options.links ? entryProofLink(entry) : this.#view(list, entry);
    };
    return verifyPath(list, head, options, viewAt);
  }
}

const ledgerKept = () => codedError('EINVALID', 'A ledger keeps its entries');

// Keep the head the author named apart from the view given to validate.
const priorHead = (list, batch, head, validate) => {
  if (head === undefined || head === null) {
    if (list.isLedger) throw new TypeError('A ledger append names its head');
    throw new TypeError('An append with validate needs a head');
  }
  if (batch.length > MAX_CHECKED) {
    throw new RangeError(`Append 1 to ${MAX_CHECKED} entries with a head`);
  }
  const operations = new Set(batch.map((item) => item.operation));
  if (operations.size !== batch.length) {
    throw new TypeError('Repeated entry operation');
  }
  const isHead =
    isPlainObject(head) && isNatural(head.seq) && isDigest(head.hash);
  if (!isHead) throw new TypeError('Invalid entry head');
  if (validate !== undefined && typeof validate !== 'function') {
    throw new TypeError('Invalid entry validation');
  }
  return { seq: head.seq, hash: head.hash };
};

// Calls `validate(entry, head)` for each entry after `after` up to the
// head at the start, in order, with the head before the entry as an
// append calls it. A refusal ends the replay with the error it threw
const replayEntries = async (log, validate, options) => {
  if (typeof validate !== 'function') {
    throw new TypeError('Invalid entry validation');
  }
  const { after = 0, access, signal } = options;
  if (!isNatural(after)) throw new TypeError('Invalid entry position');
  const reading = { access, signal };
  const last = await log.head(reading);
  if (after > last.seq) throw missingEntry(after);
  let head = after === 0 ? null : last;
  if (after > 0 && after < last.seq) {
    const page = await log.read({ ...reading, after: after - 1, limit: 1 });
    const entry = page.entries[0];
    if (entry?.seq !== after) throw missingEntry(after);
    head = { seq: entry.seq, hash: entry.hash, period: entry.period };
  }
  let seq = after;
  while (seq < last.seq) {
    const limit = Math.min(MAX_PAGE, last.seq - seq);
    const page = await log.read({ ...reading, after: seq, limit });
    for (const entry of page.entries) {
      if (entry.seq !== seq + 1) throw missingEntry(seq + 1);
      head ??= { seq: 0, hash: entry.prev, period: 0 };
      try {
        await validate(entry, head);
      } catch (error) {
        return { valid: false, seq: entry.seq, error, head };
      }
      head = { seq: entry.seq, hash: entry.hash, period: entry.period };
      seq++;
    }
    if (page.entries.length === 0) throw missingEntry(seq + 1);
  }
  return { valid: true, seq: 0, error: null, head: head ?? last };
};

// The entries of one log entity in one scope. A grant given as `access`
// selects the log by entity and scope: appends need `write`, erasure
// `delete`, everything else `read`
class EntryLog {
  #run = null;
  #list = null;

  constructor(run, entity, scope, node) {
    this.#run = run;
    this.#list = entryList(entity, scope, node);
  }

  get entity() {
    return this.#list.entity;
  }

  get scope() {
    return this.#list.scope;
  }

  // Only the storage writes its system lists
  #allow(right, options) {
    const system = SYSTEM_LISTS.get(this.#list.entity);
    if (right !== 'read' && system !== undefined) {
      throw codedError('EINVALID', `The storage writes its ${system}`);
    }
    return listGrant(right, this.#list, options);
  }

  #read(options, operation) {
    const { signal } = this.#allow('read', options);
    const isProtected = this.#list.encrypt !== '';
    return this.#run.read(signal, operation, isProtected);
  }

  // The grant is asked again in the record lock, before the write
  #write(right, options, operation) {
    const { signal, check } = this.#allow(right, options);
    const write = (files) => {
      check();
      return operation(files);
    };
    return this.#run.write(signal, write);
  }

  // Validation runs before the record lock, so it may read this list.
  async append(items, options = {}) {
    const batch = appendItems(items);
    const grant = this.#allow('write', options);
    const list = this.#list;
    const { head, validate } = options;
    const { signal, check } = grant;
    const isChecked =
      head !== undefined || validate !== undefined || list.isLedger;
    if (!isChecked) {
      return appendTogether(this.#run, list, batch, signal, check);
    }
    const expected = priorHead(list, batch, head, validate);
    if (validate !== undefined) {
      const look = (files) => files.priorView(list, batch, expected);
      const view = await this.#run.read(signal, look, list.encrypt !== '');
      if (view !== null) {
        const value = Array.isArray(items) ? batch : batch[0];
        await validate(copyJson(value), view);
      }
    }
    const append = (files) => files.appendChecked(list, batch, expected);
    return this.#write('write', options, append);
  }

  async replay(validate, options = {}) {
    return replayEntries(this, validate, options);
  }

  async head(options = {}) {
    const list = this.#list;
    return this.#read(options, (files) => files.head(list));
  }

  async read(options = {}) {
    const range = pageRange(options);
    const list = this.#list;
    return this.#read(options, (files) => files.read(list, range));
  }

  async find(operation, options = {}) {
    if (!isRecordId(operation)) throw new TypeError('Invalid entry operation');
    const list = this.#list;
    return this.#read(options, (files) => files.find(list, operation));
  }

  // `mark` is the position of the later entry that asks for the erasure
  async erase(seq, options = {}) {
    const { mark } = options;
    checkSeq(seq);
    checkSeq(mark);
    if (mark <= seq) throw new RangeError('A mark is a later entry');
    const list = this.#list;
    if (list.isLedger) throw ledgerKept();
    const erase = (files) => files.erase(list, seq, mark);
    return this.#write('delete', options, erase);
  }

  async restore(seq, options = {}) {
    checkSeq(seq);
    const list = this.#list;
    const restore = (files) => files.restore(list, seq);
    return this.#write('delete', options, restore);
  }

  async restoreUntil(seq, options = {}) {
    checkSeq(seq);
    const list = this.#list;
    return this.#read(options, (files) => files.restoreUntil(list, seq));
  }

  // A proof of the entry in the newest closed period, or by the record
  // `options.record` that pinned the list
  async prove(seq, options = {}) {
    checkSeq(seq);
    const { record } = options;
    if (record !== undefined) checkSeq(record);
    const { signal } = this.#allow('read', options);
    return this.#run.prove(signal, this.#list, seq, record);
  }

  // The record that closes the open period keeps a proof of the list, for
  // a check by the period that decides an entry. Returns the period
  async pin(options = {}) {
    const { signal, check } = this.#allow('write', options);
    return this.#run.pin(signal, this.#list, check);
  }

  async verify(options = {}) {
    const settings = pathOptions(options);
    const list = this.#list;
    return this.#read(options, (files) => files.verify(list, settings));
  }
}

// entry-copies.js

const COPY_HEAD_FIELDS = [
  'entity',
  'scope',
  'copy',
  'seq',
  'hash',
  'period',
  'bitmaps',
  'indexed',
  'salt',
];
const COPY_BLOCK_FIELDS = ['entity', 'scope', 'block', 'entries'];
// The copy's own salt for its operation index on this storage
const INDEX_SALT = /^[0-9a-f]{32}$/;
const BITMAP_FIELDS = ['entity', 'scope', 'bitmap', 'mask'];
// A bitmap marks which of 4,096 blocks (65,536 positions) hold entries, so
// a scan or a drop skips a hole of any size in a few reads
const BITMAP_BLOCKS = 4096;
const BITMAP_DIGITS = BITMAP_BLOCKS / 4;
const BITMAP = /^[0-9a-f]{1024}$/;
// A page of up to 1,024 entries with the skip paths that link it
const MAX_STORE = 2048;

const bitmapOf = (block) => Math.floor(block / BITMAP_BLOCKS);

const bitmapName = (bitmap) => `bitmap-${bitmap}.json`;

const readMask = (text) => {
  const mask = new Uint8Array(BITMAP_DIGITS);
  for (let i = 0; i < BITMAP_DIGITS; i++) mask[i] = parseInt(text[i], 16);
  return mask;
};

const maskText = (mask) => {
  let text = '';
  for (let i = 0; i < BITMAP_DIGITS; i++) text += mask[i].toString(16);
  return text;
};

const markBlock = (mask, index, isStored) => {
  const bit = 1 << (index & 3);
  const digit = index >> 2;
  mask[digit] = isStored ? mask[digit] | bit : mask[digit] & ~bit;
};

const isMarked = (mask, index) => (mask[index >> 2] & (1 << (index & 3))) !== 0;

// The highest marked index at or below `index`, -1 when none
const markedBelow = (mask, index) => {
  for (let i = index; i >= 0; i--) {
    if (isMarked(mask, i)) return i;
  }
  return -1;
};

const isEmptyMask = (mask) => mask.every((digit) => digit === 0);

const isCopyHead = (head, list) =>
  isListFile(head, COPY_HEAD_FIELDS, list) &&
  head.copy === true &&
  isNatural(head.seq) &&
  head.seq >= 1 &&
  isDigest(head.hash) &&
  isNatural(head.period) &&
  isSortedList(head.bitmaps, isNatural) &&
  isNatural(head.indexed) &&
  typeof head.salt === 'string' &&
  INDEX_SALT.test(head.salt);

// Any positions of the block, ascending
const isCopyBlock = (stored, list, block) => {
  if (!isListFile(stored, COPY_BLOCK_FIELDS, list)) return false;
  const items = stored.entries;
  const isSize = Array.isArray(items) && items.length > 0;
  if (stored.block !== block || !isSize || items.length > BLOCK_ENTRIES) {
    return false;
  }
  let previous = block * BLOCK_ENTRIES;
  for (let i = 0; i < items.length; i++) {
    const entry = items[i];
    if (!isStoredEntry(entry) && !isEntryProofLink(entry)) return false;
    if (entry.seq <= previous || blockOf(entry.seq) !== block) return false;
    previous = entry.seq;
  }
  return true;
};

const isBitmapFile = (stored, list, bitmap) =>
  isListFile(stored, BITMAP_FIELDS, list) &&
  stored.bitmap === bitmap &&
  typeof stored.mask === 'string' &&
  BITMAP.test(stored.mask);

const isTrustedHead = (head) =>
  isPlainObject(head) &&
  isNatural(head.seq) &&
  isDigest(head.hash) &&
  isNatural(head.period);

// Entries as `read` and `verify` of the owner return them and the head the
// caller trusts, copied before the caller can change them
const incomingPage = (page) => {
  if (!isPlainObject(page) || !isTrustedHead(page.head)) {
    throw new TypeError('Invalid log head');
  }
  const items = page.entries;
  if (!Array.isArray(items) || items.length > MAX_STORE) {
    throw new RangeError(`Store up to ${MAX_STORE} entries`);
  }
  if (!items.every(isEntryView)) throw new TypeError('Invalid log entry');
  const { seq, hash, period } = page.head;
  const copied = items.map((entry) => {
    if (entry.erased === undefined) return entryProofLink(entry);
    if (entry.erased) return entryView(entry, '', null, true);
    checkContentSize(entry.content);
    return entryView(entry, entry.salt, copyJson(entry.content), false);
  });
  return { entries: copied, head: { seq, hash, period } };
};

const copyRange = (range) => {
  if (!isPlainObject(range)) throw new TypeError('Invalid entry range');
  checkSeq(range.first);
  checkSeq(range.last);
  if (range.first > range.last) throw new RangeError('Invalid entry range');
  return { first: range.first, last: range.last };
};

// Every field the hash covers, so neither of two copies is taken unchecked
const isSameEntry = (stored, entry) =>
  stored.hash === entry.hash &&
  stored.digest === entry.digest &&
  stored.operation === entry.operation &&
  stored.period === entry.period &&
  stored.prev === entry.prev &&
  stored.skip === entry.skip;

// Maximal runs of positions from `first` to `last` without an entry
const absentRanges = (stored, first, last) => {
  const ranges = [];
  let next = first;
  for (let i = 0; i < stored.length; i++) {
    const { seq } = stored[i];
    if (seq > next) ranges.push({ first: next, last: seq - 1 });
    next = seq + 1;
  }
  if (next <= last) ranges.push({ first: next, last });
  return ranges;
};

// Contiguous runs of positions
const runsOf = (views) => {
  const runs = [];
  for (let i = 0; i < views.length; i++) {
    const run = runs.at(-1);
    const isNext = run && run.at(-1).seq === views[i].seq - 1;
    if (isNext) run.push(views[i]);
    else runs.push([views[i]]);
  }
  return runs;
};

const untrusted = (list, reason) => {
  const message = `Entry log ${list.entity} ${list.scope}: ${reason}`;
  return codedError('EUNTRUSTED', message);
};

const untrustedEntry = (list, seq, reason) =>
  untrusted(list, `entry ${seq}: ${reason}`);

// The owner's list no longer extends what the copy holds
const rewrittenLog = (list, reason) => {
  const message = `Entry log ${list.entity} ${list.scope} was rewritten`;
  return codedError('EREWRITTEN', `${message}: ${reason}`);
};

const staleHead = (list) => {
  const message = `Entry log ${list.entity} ${list.scope}: stale head`;
  return codedError('ECONFLICT', `${message}, the copy has a newer one`);
};

const notStored = (seq) =>
  codedError('ENOTFOUND', `Entry ${seq} is not stored in the copy`);

const checkHead = (list, stored, trusted, genesis) => {
  if (trusted.seq === 0) {
    const isStart = trusted.hash === genesis && trusted.period === 0;
    if (!isStart) throw untrusted(list, 'invalid empty head');
  }
  if (stored === null) return;
  if (trusted.seq < stored.seq) throw staleHead(list);
  const isSame =
    trusted.hash === stored.hash && trusted.period === stored.period;
  if (trusted.seq === stored.seq && !isSame) {
    throw rewrittenLog(list, 'another head at the stored position');
  }
  if (trusted.period < stored.period) {
    throw rewrittenLog(list, 'the head period goes back');
  }
};

// Check even duplicates. An allowed erasure wins over content, content
// over a link, and a link over an erasure from another sender.
const newestFirst = async (list, page, erasures, genesis) => {
  const found = new Map();
  const priority = (entry) => {
    if (entry.erased) return erasures ? 3 : 0;
    return entry.erased === false ? 2 : 1;
  };
  for (let i = 0; i < page.entries.length; i++) {
    const entry = page.entries[i];
    if (entry.seq > page.head.seq) {
      throw untrustedEntry(list, entry.seq, 'after the trusted head');
    }
    const problem = await entryProblem(entry, genesis);
    if (problem !== '') throw untrustedEntry(list, entry.seq, problem);
    const known = found.get(entry.seq);
    if (known !== undefined && !isSameEntry(known, entry)) {
      throw untrustedEntry(list, entry.seq, 'given twice, differently');
    }
    if (!known || priority(entry) > priority(known)) {
      found.set(entry.seq, entry);
    }
  }
  return [...found.values()].sort((a, b) => b.seq - a.seq);
};

// A position named by a linked entry: its hash and the newest period an
// entry there may have
const expectLink = (list, expected, seq, hash, period) => {
  if (seq < 1) return;
  const known = expected.get(seq);
  if (known === undefined) return void expected.set(seq, { hash, period });
  if (known.hash !== hash) throw rewrittenLog(list, `links to ${seq} differ`);
  known.period = Math.min(known.period, period);
};

// The positions up to `top` whose skip link names `seq`: `seq` plus a
// part of the skew binary form that ends there, a few per position
const skipSources = (seq, top) => {
  const sources = [];
  for (let part = 1; seq + part <= top; part = part * 2 + 1) {
    if (skipOf(seq + part) === seq) sources.push(seq + part);
  }
  return sources;
};

// A head that moved on must name the stored head through the given entries:
// a page down to it or a skip path from the new head
const checkJoin = (list, expected, head) => {
  const link = expected.get(head.seq);
  if (link === undefined) {
    throw untrusted(list, 'the new head is not linked to the stored head');
  }
  if (link.hash !== head.hash) {
    throw rewrittenLog(list, `entry ${head.seq} is not the stored head`);
  }
};

// The copy a device keeps of a list another storage owns: the entries it
// was given, with holes, under the newest head it was given. Every stored
// entry is linked to that head, so a copy holds one history. The head and
// the bitmaps are written before the blocks they cover, so a crash leaves
// at most a hole. The operation index counts the operations it was given
// in `indexed`, which only grows. Callers hold the record lock
class CopyFiles {
  #files = null;
  #keys = null;
  #added = null;

  // `added` is told of each content before it is written
  constructor(files, keys, added = () => {}) {
    this.#files = files;
    this.#keys = keys;
    this.#added = added;
  }

  #indexOf(list, salt) {
    return new OperationIndex(this.#files, list, salt);
  }

  async #head(list) {
    const files = this.#files;
    const head = await readJsonState(files, list.folder, ENTRY_HEAD);
    if (head === undefined || isEmptyHead(head, list)) return null;
    if (head?.copy !== true) throw kindError(list, 'not a copy');
    if (!isCopyHead(head, list)) throw corruptedLog(list, 'head');
    return head;
  }

  // Stored entries of a block by position, none when it has no file
  async #block(list, block, blocks) {
    const known = blocks.get(block);
    if (known) return known;
    const name = blockName(block);
    const stored = await readJsonState(this.#files, list.folder, name);
    const found = new Map();
    if (stored !== undefined) {
      if (!isCopyBlock(stored, list, block)) {
        throw corruptedLog(list, `block ${block}`);
      }
      const items = stored.entries;
      for (let i = 0; i < items.length; i++) found.set(items[i].seq, items[i]);
    }
    blocks.set(block, found);
    return found;
  }

  async #entryAt(list, seq, blocks) {
    const found = await this.#block(list, blockOf(seq), blocks);
    return found.get(seq) ?? null;
  }

  // A stored entry far from a page: its block is read only when marked as
  // holding entries, which it is before it is written
  async #markedAt(list, head, seq, blocks, masks) {
    const block = blockOf(seq);
    const bitmap = bitmapOf(block);
    if (head === null || !head.bitmaps.includes(bitmap)) return null;
    const mask = await this.#mask(list, bitmap, masks);
    const index = block - bitmap * BITMAP_BLOCKS;
    if (mask === null || !isMarked(mask, index)) return null;
    return this.#entryAt(list, seq, blocks);
  }

  async #mask(list, bitmap, masks) {
    if (masks.has(bitmap)) return masks.get(bitmap);
    const name = bitmapName(bitmap);
    const stored = await readJsonState(this.#files, list.folder, name);
    let mask = null;
    if (stored !== undefined) {
      if (!isBitmapFile(stored, list, bitmap)) {
        throw corruptedLog(list, `bitmap ${bitmap}`);
      }
      mask = readMask(stored.mask);
    }
    masks.set(bitmap, mask);
    return mask;
  }

  // The newest block at or below `block` marked as holding entries, -1
  // when none. A mark may outlive its block after a crash, never the
  // reverse
  async #storedBelow(list, head, block, masks) {
    const listed = head.bitmaps;
    const first = bitmapOf(block);
    const at = partitionPoint(listed, (bitmap) => bitmap <= first) - 1;
    for (let i = at; i >= 0; i--) {
      const bitmap = listed[i];
      const offset = bitmap * BITMAP_BLOCKS;
      const top = bitmap === first ? block - offset : BITMAP_BLOCKS - 1;
      const mask = await this.#mask(list, bitmap, masks);
      const index = mask === null ? -1 : markedBelow(mask, top);
      if (index >= 0) return offset + index;
    }
    return -1;
  }

  // A new entry must be named by the trusted head, by `prev` or `skip` of
  // a newer given entry that is named itself, or by `prev` of the stored
  // entry after it. Entries are taken newest first, since links only point
  // back. Stored entries next to it must agree, or the history was
  // rewritten; nothing is written then
  async #check(list, sorted, trusted, head, blocks) {
    const expected = new Map();
    const masks = new Map();
    const positions = new Set(sorted.map((entry) => entry.seq));
    expectLink(list, expected, trusted.seq, trusted.hash, trusted.period);
    let isJoined = head === null || head.seq === trusted.seq;
    for (let i = 0; i < sorted.length; i++) {
      const entry = sorted[i];
      const { seq } = entry;
      if (!isJoined && seq <= head.seq) {
        checkJoin(list, expected, head);
        isJoined = true;
      }
      const stored = await this.#entryAt(list, seq, blocks);
      if (stored !== null && !isSameEntry(stored, entry)) {
        throw rewrittenLog(list, `entry ${seq} differs from the stored one`);
      }
      if (!positions.has(seq + 1)) {
        const after = await this.#entryAt(list, seq + 1, blocks);
        if (after) expectLink(list, expected, seq, after.prev, after.period);
      }
      // Stored entries whose skip names this position name it too
      for (const source of skipSources(seq, trusted.seq)) {
        if (positions.has(source)) continue;
        const above = await this.#markedAt(list, head, source, blocks, masks);
        if (above) expectLink(list, expected, seq, above.skip, above.period);
      }
      const link = expected.get(seq);
      if (link === undefined && stored === null) {
        throw untrustedEntry(list, seq, 'not linked to the head or the copy');
      }
      if (link !== undefined && link.hash !== entry.hash) {
        if (stored !== null) throw rewrittenLog(list, `links to ${seq} differ`);
        throw untrustedEntry(list, seq, 'not the entry its link names');
      }
      if (link !== undefined && entry.period > link.period) {
        throw untrustedEntry(list, seq, 'period goes back');
      }
      if (seq === trusted.seq && entry.period !== trusted.period) {
        throw untrustedEntry(list, seq, 'period differs from the head');
      }
      expectLink(list, expected, seq - 1, entry.prev, entry.period);
      const position = skipOf(seq);
      expectLink(list, expected, position, entry.skip, entry.period);
      if (position > 0 && !positions.has(position)) {
        const skipped = await this.#markedAt(
          list,
          head,
          position,
          blocks,
          masks,
        );
        if (skipped !== null && skipped.hash !== entry.skip) {
          throw rewrittenLog(list, `entry ${seq} skips to another entry`);
        }
        if (skipped !== null && skipped.period > entry.period) {
          throw untrustedEntry(list, seq, 'period goes back');
        }
      }
      if (seq === 1 || positions.has(seq - 1)) continue;
      const before = await this.#entryAt(list, seq - 1, blocks);
      if (before !== null && before.hash !== entry.prev) {
        throw rewrittenLog(list, `entry ${seq} does not follow the copy`);
      }
      if (before !== null && before.period > entry.period) {
        throw untrustedEntry(list, seq, 'period goes back');
      }
    }
    if (!isJoined) checkJoin(list, expected, head);
  }

  async #bodyOf(list, entry) {
    if (entry.erased) return null;
    this.#added(entry.content);
    const plain = { salt: entry.salt, content: entry.content };
    if (!list.encrypt) return plain;
    return sealEntry(this.#keys, list, entry.seq, plain);
  }

  // A stored link has no body. Content fills it, an erasure replaces
  // either, and nothing replaces an erasure.
  async #merge(list, sorted, blocks, erasures) {
    const changed = new Set();
    const created = new Set();
    const operations = [];
    let added = 0;
    let erased = 0;
    for (let i = 0; i < sorted.length; i++) {
      const entry = sorted[i];
      if (entry.erased && !erasures) continue;
      const block = blockOf(entry.seq);
      const found = await this.#block(list, block, blocks);
      const stored = found.get(entry.seq);
      const isLink = entry.erased === undefined;
      if (stored && isLink) continue;
      if (stored?.body === null) continue;
      if (stored?.body && !entry.erased) continue;
      const value = entryProofLink(entry);
      if (!isLink) {
        value.body = await this.#bodyOf(list, entry);
        if (stored?.body) erased++;
        else added++;
      }
      if (found.size === 0) created.add(block);
      if (!stored) operations.push(entry);
      found.set(entry.seq, value);
      changed.add(block);
    }
    return { changed, created, operations, added, erased };
  }

  // Marks new blocks in their bitmaps; a new bitmap joins the head's list
  async #mark(list, head, created, masks) {
    const bitmaps = head === null ? [] : head.bitmaps.slice();
    const marked = new Set();
    for (const block of created) {
      const bitmap = bitmapOf(block);
      let mask = await this.#mask(list, bitmap, masks);
      if (mask === null) {
        mask = new Uint8Array(BITMAP_DIGITS);
        masks.set(bitmap, mask);
        const at = partitionPoint(bitmaps, (known) => known < bitmap);
        if (bitmaps[at] !== bitmap) bitmaps.splice(at, 0, bitmap);
      }
      markBlock(mask, block - bitmap * BITMAP_BLOCKS, true);
      marked.add(bitmap);
    }
    return { bitmaps, marked };
  }

  async #writeBlock(list, block, found) {
    const { entity, scope } = list;
    const stored = [...found.values()].sort((a, b) => a.seq - b.seq);
    const value = { entity, scope, block, entries: stored };
    await writeJsonState(this.#files, list.folder, blockName(block), value);
  }

  async #writeMask(list, bitmap, mask) {
    const { entity, scope } = list;
    const value = { entity, scope, bitmap, mask: maskText(mask) };
    await writeJsonState(this.#files, list.folder, bitmapName(bitmap), value);
  }

  // Stored entries, ascending, opened and checked by their links; each run
  // also by the stored entry after it or the head
  async #views(list, head, stored, blocks) {
    const views = [];
    for (let i = 0; i < stored.length; i++) {
      views.push(await openEntry(this.#keys, list, stored[i]));
    }
    const { entity, scope, node } = list;
    const runs = runsOf(views);
    for (let i = 0; i < runs.length; i++) {
      const top = runs[i].at(-1).seq;
      const above = top < head.seq ? top + 1 : 0;
      const after = above ? await this.#entryAt(list, above, blocks) : null;
      const hash = above ? after?.prev : head.hash;
      const check = { hash, entity, scope, node };
      const result = await verifyEntries(runs[i], check);
      if (!result.valid) {
        throw corruptedLog(list, `entry ${result.seq}: ${result.reason}`);
      }
    }
    return views;
  }

  // A missing or damaged bucket of the operation index, read again from
  // every stored block
  async #rebuild(list, head, bucket, buckets) {
    const found = new Map();
    const masks = new Map();
    const top = blockOf(head.seq);
    let block = await this.#storedBelow(list, head, top, masks);
    while (block >= 0) {
      const stored = await this.#block(list, block, new Map());
      for (const entry of stored.values()) {
        const at = operationBucket(head.salt, entry.operation, buckets);
        if (at !== bucket) continue;
        found.set(entry.operation, entry.seq);
      }
      block = await this.#storedBelow(list, head, block - 1, masks);
    }
    return found;
  }

  // Everything is checked before the first write; then the operation
  // index, which only names positions, the head, the bitmaps and the
  // blocks are written in turn
  async store(list, page, erasures) {
    const head = await this.#head(list);
    if (head === null) await this.#clear(list);
    const trusted = page.head;
    const genesis = await entryGenesis(list);
    checkHead(list, head, trusted, genesis);
    const sorted = await newestFirst(list, page, erasures, genesis);
    const blocks = new Map();
    await this.#check(list, sorted, trusted, head, blocks);
    const merged = await this.#merge(list, sorted, blocks, erasures);
    const { changed, created, operations, added, erased } = merged;
    const masks = new Map();
    const { bitmaps, marked } = await this.#mark(list, head, created, masks);
    const isMoved = trusted.seq > (head?.seq ?? 0);
    const isListed = bitmaps.length !== (head?.bitmaps.length ?? 0);
    const view = headView(trusted, '');
    const result = { head: view, added, erased };
    if (!isMoved && changed.size === 0) return result;
    const files = this.#files;
    const salt = head?.salt ?? createSalt();
    const index = this.#indexOf(list, salt);
    const count = head?.indexed ?? 0;
    const rebuild = (bucket, buckets) =>
      this.#rebuild(list, head, bucket, buckets);
    // A drop leaves the index alone: an entry given again at a position
    // the index names already is not counted again
    const loaded = new Map();
    const fresh = [];
    for (const entry of operations) {
      const { operation } = entry;
      const seq = await index.lookup(count, operation, rebuild, loaded);
      if (seq !== entry.seq) fresh.push(entry);
    }
    const indexed = count + fresh.length;
    const writes = await index.plan(
      count,
      indexed,
      fresh,
      rebuild,
      null,
      loaded,
    );
    const { entity, scope } = list;
    const { seq, hash, period } = trusted;
    const next = {
      entity,
      scope,
      copy: true,
      seq,
      hash,
      period,
      bitmaps,
      indexed,
      salt,
    };
    // Each step lands before the next; the files of one step go together
    await files.protect(async () => {
      await index.write(writes);
      if (isMoved || isListed || indexed !== count) {
        await writeJsonState(files, list.folder, ENTRY_HEAD, next);
      }
      const marks = [];
      for (const bitmap of marked) {
        marks.push(() => this.#writeMask(list, bitmap, masks.get(bitmap)));
      }
      await runAll(marks);
      const stored = [];
      for (const block of changed) {
        stored.push(() => this.#writeBlock(list, block, blocks.get(block)));
      }
      await runAll(stored);
    });
    return result;
  }

  async head(list) {
    const head = await this.#head(list);
    const genesis = head ? '' : await entryGenesis(list);
    return headView(head, genesis);
  }

  // The stored entries of the window `EntryLog.read` would return,
  // ascending, and the ranges of it the copy lacks
  async read(list, range) {
    const head = await this.#head(list);
    const genesis = await entryGenesis(list);
    const view = headView(head, genesis);
    const { from, to } = pageWindow(range, view.seq);
    if (from > to) return { entries: [], missing: [], head: view };
    const blocks = new Map();
    const stored = [];
    for (let block = blockOf(from); block <= blockOf(to); block++) {
      const found = await this.#block(list, block, blocks);
      for (const entry of found.values()) {
        if (entry.body === undefined) continue;
        if (entry.seq >= from && entry.seq <= to) stored.push(entry);
      }
    }
    const views = await this.#views(list, head, stored, blocks);
    const missing = absentRanges(stored, from, to);
    return { entries: views, missing, head: view };
  }

  // Up to `limit` stored entries before a position, newest first, across
  // holes
  async scan(list, range) {
    const head = await this.#head(list);
    if (head === null) {
      const genesis = await entryGenesis(list);
      return { entries: [], head: headView(null, genesis) };
    }
    const { before, limit } = range;
    const top = Math.min(head.seq, (before ?? head.seq + 1) - 1);
    const masks = new Map();
    const blocks = new Map();
    const found = [];
    const start = top >= 1 ? blockOf(top) : -1;
    let block = await this.#storedBelow(list, head, start, masks);
    while (block >= 0 && found.length < limit) {
      const stored = [...(await this.#block(list, block, blocks)).values()];
      for (let i = stored.length - 1; i >= 0; i--) {
        if (found.length === limit) break;
        const entry = stored[i];
        if (entry.seq <= top && entry.body !== undefined) found.push(entry);
      }
      block = await this.#storedBelow(list, head, block - 1, masks);
    }
    const views = await this.#views(list, head, found.reverse(), blocks);
    return { entries: views.reverse(), head: headView(head, '') };
  }

  async find(list, operation) {
    const head = await this.#head(list);
    if (head === null) return null;
    const rebuild = (bucket, buckets) =>
      this.#rebuild(list, head, bucket, buckets);
    const index = this.#indexOf(list, head.salt);
    const seq = await index.lookup(head.indexed, operation, rebuild);
    if (seq === 0 || seq > head.seq) return null;
    const entry = await this.#entryAt(list, seq, new Map());
    if (entry?.body === undefined || entry.operation !== operation) return null;
    const view = await openEntry(this.#keys, list, entry);
    const { entity, scope, node } = list;
    const result = await verifyEntries([view], { entity, scope, node });
    if (!result.valid) throw corruptedLog(list, `entry ${seq}`);
    return view;
  }

  async erase(list, seq) {
    const head = await this.#head(list);
    if (head === null || seq > head.seq) throw missingEntry(seq);
    const block = blockOf(seq);
    const found = await this.#block(list, block, new Map());
    const entry = found.get(seq);
    if (entry === undefined) throw notStored(seq);
    if (entry.body === null) return false;
    entry.body = null;
    await this.#files.protect(() => this.#writeBlock(list, block, found));
    return true;
  }

  // Stored entries of a range go and leave a hole; the head stays. Blocks
  // go before their marks, so a mark may outlive a block, never the reverse
  async drop(list, range) {
    const head = await this.#head(list);
    const last = Math.min(range.last, head?.seq ?? 0);
    if (head === null || range.first > last) return 0;
    const masks = new Map();
    const blocks = new Map();
    const changed = [];
    const emptied = [];
    let removed = 0;
    const lowest = blockOf(range.first);
    let block = await this.#storedBelow(list, head, blockOf(last), masks);
    while (block >= lowest) {
      const found = await this.#block(list, block, blocks);
      const count = found.size;
      for (const entry of found.values()) {
        if (entry.seq < range.first || entry.seq > last) continue;
        found.delete(entry.seq);
        if (entry.body !== undefined) removed++;
      }
      if (found.size === 0) emptied.push(block);
      else if (found.size < count) changed.push(block);
      block = await this.#storedBelow(list, head, block - 1, masks);
    }
    const cleared = new Set();
    for (const empty of emptied) {
      const bitmap = bitmapOf(empty);
      markBlock(masks.get(bitmap), empty - bitmap * BITMAP_BLOCKS, false);
      cleared.add(bitmap);
    }
    if (changed.length === 0 && cleared.size === 0) return 0;
    const files = this.#files;
    const bitmaps = head.bitmaps.slice();
    await files.protect(async () => {
      const gone = [];
      for (const item of changed) {
        gone.push(() => this.#writeBlock(list, item, blocks.get(item)));
      }
      for (const empty of emptied) {
        gone.push(() => files.remove(list.folder, blockName(empty)));
      }
      await runAll(gone);
      const marks = [];
      for (const bitmap of cleared) {
        const mask = masks.get(bitmap);
        if (!isEmptyMask(mask)) {
          marks.push(() => this.#writeMask(list, bitmap, mask));
          continue;
        }
        marks.push(() => files.remove(list.folder, bitmapName(bitmap)));
        bitmaps.splice(bitmaps.indexOf(bitmap), 1);
      }
      await runAll(marks);
      if (bitmaps.length !== head.bitmaps.length) {
        const next = { ...head, bitmaps };
        await writeJsonState(files, list.folder, ENTRY_HEAD, next);
      }
    });
    return removed;
  }

  // Files a removed copy left behind: a new copy starts in an empty folder.
  // A later durable write in the folder makes these removals last
  async #clear(list) {
    const files = this.#files;
    const names = await files.list(list.folder);
    if (names.length === 0) return 0;
    await files.protect(async () => {
      for (let i = 0; i < names.length; i++) {
        await files.remove(list.folder, names[i], { durable: false });
      }
    });
    return names.length;
  }

  // The head goes first and durably: after a crash the copy reads as
  // empty, and the next store or remove clears what is left
  async remove(list) {
    const head = await this.#head(list);
    if (head !== null) {
      const files = this.#files;
      await files.protect(() => files.remove(list.folder, ENTRY_HEAD));
    }
    const count = await this.#clear(list);
    return head !== null || count > 0;
  }

  // The skip path, as in an own list; every entry on it must be stored
  async verify(list, options) {
    const head = await this.#head(list);
    const blocks = new Map();
    const viewAt = async (seq) => {
      const entry = await this.#entryAt(list, seq, blocks);
      if (entry === null) throw notStored(seq);
      if (options.links) return entryProofLink(entry);
      if (entry.body === undefined) throw notStored(seq);
      return openEntry(this.#keys, list, entry);
    };
    return verifyPath(list, head, options, viewAt);
  }

  // Files of the copy's folder: head, blocks, bitmaps and the buckets of
  // its operation index, about one per 128 operations
  async size(list) {
    await this.#head(list);
    const found = await this.#files.measure(list.folder);
    let count = 0;
    let bytes = 0;
    for (let i = 0; i < found.length; i++) {
      if (found[i].kind !== 'file') continue;
      count++;
      bytes += found[i].size;
    }
    return { files: count, bytes };
  }
}

// A copy of one log entity in one scope that another storage owns. A
// grant given as `access` selects it by entity and scope: storing needs
// `write`, erasing, dropping and removing `delete`, everything else `read`
class EntryCopy {
  #run = null;
  #copies = null;
  #list = null;

  constructor(run, copies, entity, scope, node) {
    this.#run = run;
    this.#copies = copies;
    this.#list = entryList(entity, scope, node);
  }

  get entity() {
    return this.#list.entity;
  }

  get scope() {
    return this.#list.scope;
  }

  #read(options, operation) {
    const { signal } = listGrant('read', this.#list, options);
    const isProtected = this.#list.encrypt !== '';
    return this.#run.read(signal, operation, isProtected);
  }

  // The grant is asked again in the record lock, before the write
  #write(right, options, operation) {
    const { signal, check } = listGrant(right, this.#list, options);
    const write = () => {
      check();
      return operation();
    };
    return this.#run.write(signal, write);
  }

  // A page of the list's own node erases what it shows erased, so an
  // erasure reaches every copy that comes back; `erased` is outside the
  // hash, so a page from anyone else takes `erasures: false`. A ledger
  // copy keeps every content.
  async store(page, options = {}) {
    const checked = incomingPage(page);
    const { erasures = true } = options;
    if (typeof erasures !== 'boolean') throw new TypeError('Invalid erasures');
    const list = this.#list;
    const isErasing = erasures && !list.isLedger;
    const store = () => this.#copies.store(list, checked, isErasing);
    return this.#write('write', options, store);
  }

  async replay(validate, options = {}) {
    return replayEntries(this, validate, options);
  }

  async head(options = {}) {
    const list = this.#list;
    const copies = this.#copies;
    return this.#read(options, () => copies.head(list));
  }

  async read(options = {}) {
    const range = pageRange(options);
    const list = this.#list;
    const copies = this.#copies;
    return this.#read(options, () => copies.read(list, range));
  }

  async scan(options = {}) {
    if (options.after !== undefined) {
      throw new TypeError('Scan goes back from a position');
    }
    const range = pageRange({ before: options.before, limit: options.limit });
    const list = this.#list;
    const copies = this.#copies;
    return this.#read(options, () => copies.scan(list, range));
  }

  async find(operation, options = {}) {
    if (!isRecordId(operation)) throw new TypeError('Invalid entry operation');
    const list = this.#list;
    const copies = this.#copies;
    return this.#read(options, () => copies.find(list, operation));
  }

  async erase(seq, options = {}) {
    checkSeq(seq);
    const list = this.#list;
    if (list.isLedger) throw ledgerKept();
    const copies = this.#copies;
    return this.#write('delete', options, () => copies.erase(list, seq));
  }

  async drop(range, options = {}) {
    const checked = copyRange(range);
    const list = this.#list;
    if (list.isLedger) throw ledgerKept();
    const copies = this.#copies;
    return this.#write('delete', options, () => copies.drop(list, checked));
  }

  async verify(options = {}) {
    const settings = pathOptions(options);
    const list = this.#list;
    const copies = this.#copies;
    return this.#read(options, () => copies.verify(list, settings));
  }

  async size(options = {}) {
    const list = this.#list;
    const copies = this.#copies;
    return this.#read(options, () => copies.size(list));
  }

  async remove(options = {}) {
    const list = this.#list;
    const copies = this.#copies;
    return this.#write('delete', options, () => copies.remove(list));
  }
}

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

// periods.js

const PERIODS_FOLDER = 'periods';
const PERIOD_STATE = 'state.json';
const PERIOD_RECORDS = 'periods/records';
const PERIOD_CHANGES = 'periods/changed';
const PERIOD_MARKS = 'periods/marks';
const PERIOD_PINNED = 'periods/pinned';
const PERIOD_PINS = 'periods/pins';
const PERIOD_TREE = 'periods/tree';
const PERIOD_CHECK_TREE = 'periods/check';
const PERIOD_CHECK = 'check.json';
const PERIOD_KEYS = 'keys.json';
const PERIOD_HALT = 'halt.json';
const PERIOD_RESTARTS = 'restarts.json';
const PERIOD_OPENINGS = 'openings.json';
// The heads of the last openings, so an administrator can name the record
// a restored disk went back to
const MAX_OPENINGS = 16;
const ED25519_BYTES = 32;
const PERIOD_DOMAIN = 'gs:period:2';
const PERIOD_GENESIS = 'gs:period:genesis:2';
const KEY_LINK_DOMAIN = 'gs:node-key:1';
const KEY_ADMIN_DOMAIN = 'gs:node-key:admin:1';
const RESTART_DOMAIN = 'gs:node-restart:1';
const MAX_REASON = 1024;
// A marked entry keeps its content for an hour of the node's time after
// the step its erasure was asked in
const ERASE_AFTER_MS = 3600000;
// The clock may move ahead of the time the node trusts by a day across a
// restart, and by a minute more than the time that elapsed while it runs;
// a larger jump holds the periods until an administrator confirms it
const CLOCK_GAP_MS = 86400000;
const CLOCK_JUMP_MS = 60000;
// A reader refuses a record that ends further ahead of its own clock
const FUTURE_MS = 3600000;
const PERIOD_TIMER_SLACK_MS = 1000;
const PERIOD_TIMER_MAX_MS = 3600000;
const BLOCKS_PER_FOLDER = 4096;
// A page holds 16 nodes of one stored layer: four binary levels apart
const TREE_FAN = 16;
const TREE_LAYER = 4;
const TREE_CACHE = 64;
const CLOSE_BATCH = 1024;
const LINK_BLOCKS = 8;
const MAX_PROBLEMS = 100;
const RECORD_FIELDS = [
  'node',
  'seq',
  'start',
  'end',
  'root',
  'count',
  'signerVersion',
  'prev',
  'skip',
];
const SIGNED_RECORD = RECORD_FIELDS.concat('signature');
const CHAIN_HEAD_FIELDS = ['seq', 'start', 'hash'];
const CHAIN_FIELDS = ['time', 'size', 'head'];
const CLOSING_FIELDS = [...CHAIN_FIELDS, 'closing'];
const MARK_FIELDS = ['entity', 'scope', 'seq', 'period', 'mark'];
const NODE_KEY_FIELDS = [
  'version',
  'publicKey',
  'first',
  'endorsement',
  'proof',
  'admin',
];
const NODE_KEYS_FIELDS = ['node', 'versions'];
const RESTART_FIELDS = ['node', 'seq', 'hash', 'reason', 'at', 'signature'];
const OPENING_FIELDS = ['opening', 'time', 'head'];
const HALT_FIELDS = ['record', 'restarts'];
const REFERENCE_FIELDS = ['seq', 'hash'];
const PIN_FIELDS = ['index', 'seq', 'hash', 'path'];
const PROOF_FIELDS = ['entity', 'scope', 'entries', 'index', 'path', 'record'];

const damagedPeriods = (what) =>
  codedError('ECORRUPT', `Period hashes: ${what} is damaged`);

const notCovered = (seq) =>
  codedError('ENOTFOUND', `Entry ${seq} is not in a closed period yet`);

const periodsRequired = () =>
  codedError('ECONFLICT', 'The storage keeps period hashes: pass `periods`');

const periodsLate = () =>
  codedError('ECONFLICT', 'Period hashes start before the first write');

const closeUnfinished = () =>
  codedError('EBUSY', 'A period close is unfinished: proofs wait for it');

// Start of the step of `PERIOD_MS` that holds `timeMs`, aligned to the
// Unix epoch
const stepOf = (timeMs) => Math.floor(timeMs / PERIOD_MS) * PERIOD_MS;

const recordBody = (record) => ({
  node: record.node,
  seq: record.seq,
  start: record.start,
  end: record.end,
  root: record.root,
  count: record.count,
  signerVersion: record.signerVersion,
  prev: record.prev,
  skip: record.skip,
});

const isRecordBody = (value) =>
  hasExactKeys(value, RECORD_FIELDS) &&
  isRecordId(value.node) &&
  isNatural(value.seq) &&
  value.seq > 0 &&
  isNatural(value.start) &&
  isNatural(value.end) &&
  value.end > value.start &&
  isDigest(value.root) &&
  isNatural(value.count) &&
  value.count > 0 &&
  isKeyVersion(value.signerVersion) &&
  isDigest(value.prev) &&
  isDigest(value.skip);

const isPeriodRecord = (value) =>
  hasExactKeys(value, SIGNED_RECORD) &&
  typeof value.signature === 'string' &&
  isRecordBody(recordBody(value));

// The value a record is signed and linked by: everything but the signature
const periodHash = (record) => digest(PERIOD_DOMAIN, recordBody(record));

// What the first record of a node names as the record before it, and every
// record whose skip link reaches below the first one
const chainGenesis = (node) => digest(PERIOD_GENESIS, [node]);

const periodFolder = (block) =>
  `${PERIOD_RECORDS}/${Math.floor(block / BLOCKS_PER_FOLDER)}`;

// The proofs of pinned lists in the record `seq`, one file per list
const pinFolder = (seq) => `${PERIOD_PINS}/${seq}`;

const isPin = (value) =>
  hasExactKeys(value, PIN_FIELDS) &&
  isNatural(value.index) &&
  isNatural(value.seq) &&
  value.seq > 0 &&
  isDigest(value.hash) &&
  Array.isArray(value.path) &&
  value.path.every(isDigest);

// One kind of leaf: the newest entry of a list
const listLeaf = (slot, hash) => leafHash(`list:${slot}`, hash);

// `publicKey` is a key, or a function of the record that finds the key of
// its `signerVersion`, such as the one `verifyNodeKeys` returns: null for
// a version it does not know, false for a record outside the version.
// `isNewest` tells it the record is the newest of a path
const keyOfRecord = async (record, publicKey, isNewest) => {
  const isLookup = typeof publicKey === 'function';
  const key = isLookup ? await publicKey(record, isNewest) : publicKey;
  return key === false ? false : key || null;
};

// A version the lookup does not know is not a conflict: the reader asks
// for the newer key history. `now` is the reader's clock
const signatureProblem = async (record, publicKey, now, isNewest = false) => {
  if (!isPeriodRecord(record)) return 'Bad signature';
  if (record.end > now() + FUTURE_MS) return 'Record from the future';
  const key = await keyOfRecord(record, publicKey, isNewest);
  if (key === false) return 'Key version does not sign this record';
  if (key === null) return 'Unknown key version';
  const hash = await periodHash(record);
  const isSigned = await verify(key, PERIOD_DOMAIN, hash, record.signature);
  return isSigned ? '' : 'Bad signature';
};

const verifyPeriodRecord = async (record, publicKey, options = {}) => {
  const { now = Date.now } = options;
  const problem = await signatureProblem(record, publicKey, now);
  return problem === '';
};

const slotOfFolder = (folder) => folder.slice(folder.lastIndexOf('/') + 1);

const listOf = (entity, scope, node) =>
  entryList({ name: entity, encrypt: '' }, scope, node);

const isEntryProof = (proof) =>
  hasExactKeys(proof, PROOF_FIELDS) &&
  typeof proof.entity === 'string' &&
  typeof proof.scope === 'string' &&
  isJson(proof.entity) &&
  isJson(proof.scope) &&
  Array.isArray(proof.entries) &&
  proof.entries.length > 0 &&
  proof.entries.every(isEntryProofLink) &&
  isNatural(proof.index) &&
  Array.isArray(proof.path) &&
  proof.path.every(isDigest) &&
  isPeriodRecord(proof.record);

const refusedProof = (reason) => ({
  valid: false,
  reason,
  record: null,
  proven: null,
});

// What a proof covers of the entry a caller gives: the whole entry when it
// carries its content, which must make its digest, otherwise only the link
// at its position
const provenPart = async (entry, target) => {
  if (entry === undefined) return { problem: '', proven: 'link' };
  const isSame = entry?.seq === target.seq && entry.hash === target.hash;
  if (!isSame) {
    return { problem: 'Proof of another entry', proven: null };
  }
  const check = await verifyEntries([entry]);
  if (!check.valid) return { problem: check.reason, proven: null };
  return { problem: '', proven: entry.erased === false ? 'entry' : 'link' };
};

// Each entry of the path is linked by the one before it, newest first. A
// proof takes the one path `entryPath` gives from its newest entry down to
// the entry, and both links of its entries agree, so one record proves one
// entry at a position
const pathProblem = async (links) => {
  const from = links[0].seq;
  const to = links.at(-1).seq;
  if (from < to) return 'Entry is not linked';
  const seqs = entryPath(from, to);
  const isPath =
    seqs.length === links.length &&
    seqs.every((seq, i) => links[i].seq === seq);
  if (!isPath) return 'Not the entry path';
  for (let i = 0; i < links.length; i++) {
    const link = links[i];
    const hash = await entryHash(link);
    if (hash !== link.hash) return 'Entry hash mismatch';
    if (i === 0) continue;
    const newer = links[i - 1];
    if (linkTo(newer, link) !== link.hash) return 'Entry is not linked';
    if (link.period > newer.period) return 'Period goes back';
  }
  return otherRoute(links) > 0 ? 'Links to the entry differ' : '';
};

// '' when `record`, the newest of a path, is `trusted`, a record the
// reader keeps, or carries a signature of `publicKey`
const trustProblem = async (record, options) => {
  if (options.trusted !== undefined) {
    if (!isPeriodRecord(record)) return 'Invalid record';
    const trusted = await periodHash(options.trusted);
    const hash = await periodHash(record);
    return trusted === hash ? '' : 'Untrusted period record';
  }
  if (options.publicKey === undefined) return 'Untrusted period record';
  const { publicKey, now = Date.now } = options;
  return signatureProblem(record, publicKey, now, true);
};

const comparison = (status, record, reason) => ({
  status,
  record,
  reason,
  restart: null,
});

const isSignature = (value) => typeof value === 'string' && value !== '';

const isNodeKey = (value) =>
  hasExactKeys(value, NODE_KEY_FIELDS) &&
  isKeyVersion(value.version) &&
  isSignature(value.publicKey) &&
  isNatural(value.first) &&
  value.first > 0 &&
  (value.endorsement === null || isSignature(value.endorsement)) &&
  isSignature(value.proof) &&
  (value.admin === null || isSignature(value.admin));

// Versions in order, each from a later record than the one before
const isNodeKeys = (value) => {
  if (!hasExactKeys(value, NODE_KEYS_FIELDS)) return false;
  const { node, versions } = value;
  if (typeof node !== 'string' || !Array.isArray(versions)) return false;
  for (let i = 0; i < versions.length; i++) {
    const item = versions[i];
    if (!isNodeKey(item)) return false;
    const before = versions[i - 1];
    if (before === undefined) continue;
    if (item.version <= before.version || item.first <= before.first) {
      return false;
    }
  }
  return versions.length > 0;
};

const keySide = (entry) => {
  const { version, publicKey, first } = entry;
  return { version, publicKey, first };
};

// What the version before, the version itself and the administrator sign:
// the node and both versions, each with the first record it signs
const keyLink = (node, from, to) => {
  const source = from === null ? null : keySide(from);
  return { node, from: source, to: keySide(to) };
};

// The link of `version` in a node's key history, for the administrator
const nodeKeyLink = (history, version) => {
  if (!isNodeKeys(history)) throw new TypeError('Invalid key history');
  const at = history.versions.findIndex((item) => item.version === version);
  if (at < 0) throw new RangeError(`No key version ${version}`);
  const from = at === 0 ? null : history.versions[at - 1];
  return keyLink(history.node, from, history.versions[at]);
};

// The administrator's signature of a version of a node's key, made on a
// device that holds the administrator's private key: ECDSA P-256 or
// Ed25519, by the kind of that key
const endorseNodeKey = (history, version, privateKey) =>
  signAs(privateKey, KEY_ADMIN_DOMAIN, nodeKeyLink(history, version));

const exportedKey = async (key) =>
  cryptoBase64Url(await exportKey(key, 'spki'));

// The form of a public key in base64url by its purpose: SPKI of a P-256
// key, the 32 raw bytes of an Ed25519 one
const importPublic = (text, purpose) => {
  const bytes = cryptoFromBase64Url(text);
  const isRaw = purpose !== 'ed25519' || bytes.length === ED25519_BYTES;
  if (!isRaw) throw new TypeError('Invalid Ed25519 public key');
  return importKey(bytes, purpose, 'public');
};

// A failed import gives null for an untrusted key in a node's history.
const keyImporter = () => {
  const imported = new Map();
  return (text, purpose = 'sign') => {
    const name = `${purpose}:${text}`;
    let key = imported.get(name);
    if (key === undefined) {
      key = Promise.resolve()
        .then(() => importPublic(text, purpose))
        .catch(() => null);
      imported.set(name, key);
    }
    return key;
  };
};

const never = () => Infinity;

const isSigned = (key, domain, value, signature) => {
  if (key === null || signature === null) return false;
  return verify(key, domain, value, signature).catch(() => false);
};

// A raw Ed25519 key names its kind: a key is never told by its length
const isRawAdminKey = (value) =>
  hasExactKeys(value, ['ed25519']) && isSignature(value.ed25519);

const isPublicSigning = (key) => {
  const { name, namedCurve } = key.algorithm;
  const isEcdsa = name === 'ECDSA' && namedCurve === 'P-256';
  return key.type === 'public' && (name === 'Ed25519' || isEcdsa);
};

// A supplied admin key must import, even when another key signs.
const adminKeys = async (admin, keyOf = keyImporter()) => {
  const value = typeof admin === 'function' ? await admin() : admin;
  if (value === null || value === undefined) return [];
  const list = Array.isArray(value) ? value : [value];
  const keys = [];
  for (const item of list) {
    let key = item;
    if (typeof item === 'string') key = await keyOf(item);
    else if (isRawAdminKey(item)) key = await keyOf(item.ed25519, 'ed25519');
    if (!(key instanceof globalThis.CryptoKey) || !isPublicSigning(key)) {
      throw new TypeError('Invalid key in the admin option');
    }
    keys.push(key);
  }
  return keys;
};

// A signature counts when one of the present administrators made it
const isAdminSigned = async (keys, domain, value, signature) => {
  if (!isSignature(signature)) return false;
  for (const key of keys) {
    const isMade = await verifyAs(key, domain, value, signature).catch(
      () => false,
    );
    if (isMade) return true;
  }
  return false;
};

const keysResult = (reason, history, counted, keyOf) => {
  const { node, versions } = history;
  const list = versions.map((item, i) => {
    const { version, publicKey, first } = item;
    return { version, publicKey, first, endorsed: counted[i] === true };
  });
  // A version signs the records of the history's node from its `first`
  // to the next one's. A history with a problem of its own, as a missing
  // trusted version, signs nothing; one waiting for an endorsement signs
  // by the others. A replaced version signs no newest record of a path:
  // its thief signs in its range too, and only a record of the next
  // version, linked above, tells the node's records from the thief's
  const publicKey = async (record, isNewest = false) => {
    if (reason !== '' || record?.node !== node) return null;
    const version = record.signerVersion;
    const at = list.findIndex((item) => item.version === version);
    if (at < 0 || !list[at].endorsed) return null;
    const next = list[at + 1];
    if (isNewest === true && next !== undefined) return false;
    const isAfter = record.seq >= list[at].first;
    const isBefore = next === undefined || record.seq < next.first;
    return isAfter && isBefore ? keyOf(list[at].publicKey) : false;
  };
  const broken = list.find((item) => !item.endorsed);
  const problem = broken ? `Version ${broken.version} is not endorsed` : '';
  const valid = reason === '' && broken === undefined;
  return { valid, reason: reason || problem, versions: list, publicKey };
};

// Link `at` of a history: the version proves its own key over it, and the
// version before endorsed it, unless nothing did
const linkCheck = async (history, at, keyOf) => {
  const { node, versions } = history;
  const from = at === 0 ? null : versions[at - 1];
  const to = versions[at];
  const link = keyLink(node, from, to);
  const own = await keyOf(to.publicKey);
  const isProven = await isSigned(own, KEY_LINK_DOMAIN, link, to.proof);
  const before = from === null ? null : await keyOf(from.publicKey);
  const signature = to.endorsement;
  const isEndorsed = await isSigned(before, KEY_LINK_DOMAIN, link, signature);
  return { link, isProven, isEndorsed };
};

const isTrustedKey = (value) =>
  isPlainObject(value) &&
  isKeyVersion(value.version) &&
  isSignature(value.publicKey);

// The key history of a node, checked from the administrator's public key
// `admin` or from a version the reader kept, `trusted`. With `admin` a
// version counts when the administrator signed its link and it proves its
// own key, whether the version before endorsed it or, after a lost key
// store, nothing did; with `trusted` alone, when every link from the
// trusted version to it is signed by both sides. `publicKey(record)` gives
// the key of the record's `signerVersion` for the records from its `first`
// to the next version's
const verifyNodeKeys = async (history, options = {}) => {
  const { trusted = null, seen = 0 } = options;
  if (trusted !== null && !isTrustedKey(trusted)) {
    throw new TypeError('Invalid trusted key version');
  }
  if (!isNatural(seen)) throw new TypeError('Invalid seen key version');
  const keyOf = keyImporter();
  const keys = await adminKeys(options.admin, keyOf);
  const admin = keys.length > 0 ? keys : null;
  if (admin === null && trusted === null) {
    throw new TypeError('A key history is checked from admin or trusted');
  }
  if (!isNodeKeys(history)) {
    const none = { node: '', versions: [] };
    return keysResult('Invalid key history', none, [], keyOf);
  }
  const { versions } = history;
  const counted = versions.map(() => false);
  let reason = '';
  // A history cut below a version the reader has seen gives back the
  // records of a replaced key
  if (seen > (versions.at(-1)?.version ?? 0)) {
    reason = `The history ends below version ${seen}`;
  } else if (trusted !== null) {
    const at = versions.findIndex((item) => item.version === trusted.version);
    const isSame = at >= 0 && versions[at].publicKey === trusted.publicKey;
    if (at < 0) {
      reason = 'The trusted version is missing';
    } else if (!isSame) {
      reason = 'Another key under the trusted version';
    } else if (admin === null) {
      counted[at] = true;
      for (let i = at + 1; i < versions.length && counted[i - 1]; i++) {
        const check = await linkCheck(history, i, keyOf);
        counted[i] = check.isProven && check.isEndorsed;
      }
      for (let i = at - 1; i >= 0 && counted[i + 1]; i--) {
        const check = await linkCheck(history, i + 1, keyOf);
        counted[i] = check.isProven && check.isEndorsed;
      }
    }
  }
  if (admin !== null) {
    for (let i = 0; i < versions.length; i++) {
      const check = await linkCheck(history, i, keyOf);
      const signature = versions[i].admin;
      const isAdmitted = await isAdminSigned(
        admin,
        KEY_ADMIN_DOMAIN,
        check.link,
        signature,
      );
      const isFounded = versions[i].endorsement === null || check.isEndorsed;
      counted[i] = isAdmitted && check.isProven && isFounded;
    }
  }
  return keysResult(reason, history, counted, keyOf);
};

const isReason = (value) =>
  typeof value === 'string' && value.length <= MAX_REASON && isJson(value);

const isRestart = (value) =>
  hasExactKeys(value, RESTART_FIELDS) &&
  typeof value.node === 'string' &&
  isNatural(value.seq) &&
  isDigest(value.hash) &&
  isReason(value.reason) &&
  isNatural(value.at) &&
  value.at > 0 &&
  isSignature(value.signature);

const restartBody = (restart) => {
  const { node, seq, hash, reason, at } = restart;
  return { node, seq, hash, reason, at };
};

const isSameRestart = (a, b) =>
  canonical(restartBody(a)) === canonical(restartBody(b));

// The administrator signs where the node resumes after a restore.
const signRestart = async (body, privateKey) => {
  const at = body?.at ?? Date.now();
  const signed = { ...restartBody({ ...body, at }), signature: 'unsigned' };
  if (!isRestart(signed)) throw new TypeError('Invalid restart');
  const value = restartBody(signed);
  const signature = await signAs(privateKey, RESTART_DOMAIN, value);
  return { ...value, signature };
};

const isRestartSigned = (restart, keys) =>
  isAdminSigned(keys, RESTART_DOMAIN, restartBody(restart), restart.signature);

// A hint for the person deciding between histories. It changes no verdict.
const withHint = async (status, record, reason, keys, options) => {
  const result = comparison(status, record, reason);
  const { restarts, now = Date.now } = options;
  if (!Array.isArray(restarts) || keys.length === 0) return result;
  const limit = now() + FUTURE_MS;
  for (const item of restarts) {
    if (!isRestart(item) || item.node !== record.node) continue;
    if (item.seq > record.seq || item.at > limit) continue;
    if (result.restart !== null && result.restart.at >= item.at) continue;
    if (await isRestartSigned(item, keys)) result.restart = item;
  }
  return result;
};

// Each record of a path is named by a link of the one before it, newer
// first, of one node, and ends by the start of the newer one; a first
// record and a skip link below it name the genesis of the node. Key
// versions only grow, so a newer record never names an older version: a
// thief with a replaced version cannot sign above the next one
const chainProblem = async (path, node) => {
  const genesis = await chainGenesis(node);
  for (let i = 0; i < path.length; i++) {
    const record = path[i];
    if (!isPeriodRecord(record)) return 'Invalid record';
    if (record.node !== node) return 'Record of another node';
    const isFirst = record.seq === 1 && record.prev !== genesis;
    const isLow = skipOf(record.seq) === 0 && record.skip !== genesis;
    if (isFirst || isLow) return 'Wrong chain start';
    if (i === 0) continue;
    const newer = path[i - 1];
    const hash = await periodHash(record);
    if (linkTo(newer, record) !== hash) return 'Not linked to the record';
    if (record.end > newer.start) return 'Period goes back';
    if (record.signerVersion > newer.signerVersion) {
      return 'Key version goes back';
    }
  }
  return '';
};

// The records a node gives from its newest one down to the one a reader
// kept, each named by a link of the one before it, as `path()` gives them.
// The newest is `trusted` or signed by `publicKey`, and `now` is the
// reader's clock. 'same' or 'extends' accept the newest record, which the
// reader keeps instead; 'rollback' when the node has no record as new as
// the kept one; 'conflict' when the path reaches the kept seq with another
// record. Without a kept record only the newest one is checked.
const comparePeriodRecords = async (kept, path, options = {}) => {
  if (kept !== null && !isPeriodRecord(kept)) {
    throw new TypeError('Invalid kept period record');
  }
  const keys = await adminKeys(options.admin);
  if (!Array.isArray(path) || path.length === 0) {
    return comparison('unverifiable', null, 'No records');
  }
  const newest = path[0];
  const untrusted = await trustProblem(newest, options);
  if (untrusted !== '') return comparison('unverifiable', newest, untrusted);
  if (kept === null) return comparison('extends', newest, '');
  if (newest.node !== kept.node) {
    return comparison('unverifiable', newest, 'Record of another node');
  }
  const problem = await chainProblem(path, kept.node);
  if (problem !== '') return comparison('unverifiable', newest, problem);
  const keptHash = await periodHash(kept);
  const onPath = path.find((record) => record.seq === kept.seq);
  const onPathHash = onPath ? await periodHash(onPath) : '';
  if (onPathHash === keptHash) {
    const status = newest.seq === kept.seq ? 'same' : 'extends';
    return comparison(status, newest, '');
  }
  if (onPath !== undefined) {
    const reason = 'Another record under the kept seq';
    return withHint('conflict', onPath, reason, keys, options);
  }
  if (newest.seq < kept.seq) {
    return withHint('rollback', newest, 'The chain went back', keys, options);
  }
  const last = path.at(-1);
  return comparison('unverifiable', last, 'The path misses the kept record');
};

const isRecordReference = (value) =>
  hasExactKeys(value, REFERENCE_FIELDS) &&
  isNatural(value.seq) &&
  value.seq > 0 &&
  isDigest(value.hash);

// A record another device checked, as `{ seq, hash }` in an entry it
// signed, against the record this reader kept. `path` holds both records,
// newest first and each linked to the one before, as
// `periods.path(lower, upper)` gives it between the two seqs, or from a
// newer record when a replaced key version signed the upper one. 'same'
// for the kept record; 'extends' when the reference is newer, signed and
// linked down to the kept record, which the reader may keep instead;
// 'behind' when it is older and linked from the kept record; 'conflict'
// when a seq holds another record than the reader or the author checked:
// the node showed two histories. A path that leaves the kept record counts
// only with its newest record `trusted` or signed by the current key
// version. 'unverifiable' otherwise.
const compareRecordReference = async (kept, reference, path, options = {}) => {
  if (!isPeriodRecord(kept)) throw new TypeError('Invalid kept period record');
  if (!isRecordReference(reference)) {
    throw new TypeError('Invalid record reference');
  }
  const keys = await adminKeys(options.admin);
  const keptHash = await periodHash(kept);
  if (reference.seq === kept.seq) {
    if (reference.hash === keptHash) return comparison('same', kept, '');
    const reason = 'Another record under the seq';
    return withHint('conflict', kept, reason, keys, options);
  }
  if (!Array.isArray(path) || path.length === 0) {
    return comparison('unverifiable', null, 'No records');
  }
  const newest = path[0];
  const problem = await chainProblem(path, kept.node);
  if (problem !== '') return comparison('unverifiable', newest, problem);
  const keptOn = path.find((record) => record.seq === kept.seq);
  const referencedOn = path.find((record) => record.seq === reference.seq);
  if (keptOn === undefined || referencedOn === undefined) {
    return comparison('unverifiable', null, 'The path misses the records');
  }
  // Only a signed path shows another history: the newest record is the
  // kept one or carries the node's signature, which covers those below
  const top = await periodHash(newest);
  if (top !== keptHash) {
    const untrusted = await trustProblem(newest, options);
    if (untrusted !== '') return comparison('unverifiable', newest, untrusted);
  }
  const keptAt = await periodHash(keptOn);
  if (keptAt !== keptHash) {
    const reason = 'Another record under the kept seq';
    return withHint('conflict', keptOn, reason, keys, options);
  }
  const referenced = await periodHash(referencedOn);
  if (referenced !== reference.hash) {
    const reason = 'Another record under the seq';
    return withHint('conflict', referencedOn, reason, keys, options);
  }
  const isNewer = reference.seq > kept.seq;
  return comparison(isNewer ? 'extends' : 'behind', referencedOn, '');
};

// The record of a proof stands alone, the newest of its path, or on
// `path`: records newest first, each linked to the one before, as
// `periods.path()` gives them, whose newest record is the `kept` one,
// `trusted` or signed. A replaced key version signs no newest record, so
// its records need a path up to a record of the next version. With `kept`,
// the path holds the kept record too
const anchorProblem = async (record, options) => {
  const { kept, path = [] } = options;
  if (kept !== undefined && !isPeriodRecord(kept)) {
    throw new TypeError('Invalid kept period record');
  }
  if (!Array.isArray(path)) throw new TypeError('Invalid period path');
  const chain = path.length === 0 ? [record] : path;
  const problem =
    path.length === 0 ? '' : await chainProblem(path, record.node);
  if (problem !== '') return problem;
  const hash = await periodHash(record);
  const on = chain.find((item) => item.seq === record.seq);
  const onHash = on === undefined ? '' : await periodHash(on);
  if (onHash !== hash) return 'The path misses the record';
  const top = await periodHash(chain[0]);
  if (kept !== undefined) {
    const keptHash = await periodHash(kept);
    const keptOn = chain.find((item) => item.seq === kept.seq);
    if (keptOn === undefined) return 'The path misses the kept record';
    const keptAt = await periodHash(keptOn);
    if (keptAt !== keptHash) return 'Record does not fit the kept one';
    if (top === keptHash) return '';
  }
  return trustProblem(chain[0], options);
};

// A proof from a node, checked without a storage: the skip-link path from
// the newest entry of the list in a record's period down to the entry,
// then the path of that list's leaf to the record's root
const verifyEntryProof = async (proof, options = {}) => {
  if (!isEntryProof(proof)) return refusedProof('Invalid proof');
  const { entity, scope, entries: links, index, path, record } = proof;
  const problem = await pathProblem(links);
  if (problem !== '') return refusedProof(problem);
  const { problem: refused, proven } = await provenPart(
    options.entry,
    links.at(-1),
  );
  if (refused !== '') return refusedProof(refused);
  const newest = links[0];
  if (newest.period >= record.end) {
    return refusedProof('Entry is newer than its period');
  }
  const slot = slotOfFolder(listOf(entity, scope, record.node).folder);
  const leaf = await listLeaf(slot, newest.hash);
  const { root, count: size } = record;
  const isIncluded = await verifyInclusion({ leaf, index, size, path, root });
  if (!isIncluded) return refusedProof('Not included in the period');
  const untrusted = await anchorProblem(record, options);
  if (untrusted !== '') return refusedProof(untrusted);
  return { valid: true, reason: '', record, proven };
};

const markerName = (period, slot) => `${period}-${slot}.json`;

const markerPeriod = (name) => {
  const period = Number(name.slice(0, name.indexOf('-')));
  if (!isNatural(period)) throw damagedPeriods(`change marker ${name}`);
  return period;
};

// Slots of the lists that changed in each of `periods`, in ascending order
const markedSlots = (names, periods) => {
  const marked = new Map(periods.map((period) => [period, []]));
  for (let i = 0; i < names.length; i++) {
    const name = names[i];
    const slots = marked.get(markerPeriod(name));
    if (slots === undefined) continue;
    const slot = name.slice(name.indexOf('-') + 1, -5);
    if (!isDigest(slot)) throw damagedPeriods(`change marker ${name}`);
    slots.push(slot);
  }
  for (const slots of marked.values()) slots.sort();
  return marked;
};

// A mark is named by the step it was made in, then by its entry
const markOf = (list, seq) => `-${slotOfFolder(list.folder)}-${seq}.json`;

const markName = (step, list, seq) => `${step}${markOf(list, seq)}`;

const markStep = (name) => {
  const step = Number(name.slice(0, name.indexOf('-')));
  if (!isNatural(step)) throw damagedPeriods(`erase mark ${name}`);
  return step;
};

const isMark = (value) =>
  hasExactKeys(value, MARK_FIELDS) &&
  typeof value.entity === 'string' &&
  typeof value.scope === 'string' &&
  isNatural(value.seq) &&
  isNatural(value.period) &&
  isNatural(value.mark) &&
  value.mark > value.seq;

// The newest record: its seq, the start of its period and its hash
const isChainHead = (head) =>
  hasExactKeys(head, CHAIN_HEAD_FIELDS) &&
  isNatural(head.seq) &&
  head.seq > 0 &&
  isNatural(head.start) &&
  isDigest(head.hash);

// `closing`: the period whose close changed the tree and is not saved;
// `opening`: the opening of the root that saved the state
const isChainState = (state) => {
  if (!isPlainObject(state)) return false;
  const { opening, ...rest } = state;
  if (opening !== undefined && !isUuid(opening)) return false;
  const isClosing = Object.hasOwn(rest, 'closing');
  const fields = isClosing ? CLOSING_FIELDS : CHAIN_FIELDS;
  if (!hasExactKeys(rest, fields)) return false;
  if (isClosing && !isNatural(rest.closing)) return false;
  const { time, size, head } = rest;
  if (!isNatural(time) || !isNatural(size)) return false;
  return head === null || isChainHead(head);
};

const isOpening = (value) =>
  hasExactKeys(value, OPENING_FIELDS) &&
  isUuid(value.opening) &&
  isNatural(value.time) &&
  (value.head === null || isChainHead(value.head));

// Keep both sides of a drop in the head and the latest opening. When
// they fill the list the oldest goes first.
const keepOpenings = (list) => {
  if (list.length <= MAX_OPENINGS) return list;
  const seq = (i) => list[i]?.head?.seq ?? 0;
  for (let i = 0; i < list.length - 1; i++) {
    if (seq(i - 1) <= seq(i) && seq(i) <= seq(i + 1)) {
      return list.toSpliced(i, 1);
    }
  }
  return list.slice(1);
};

const isLeafItem = (item) =>
  Array.isArray(item) &&
  item.length === 3 &&
  isDigest(item[0]) &&
  isNatural(item[1]) &&
  item[1] > 0 &&
  isDigest(item[2]);

const isTreePage = (page, height) =>
  Array.isArray(page) &&
  page.length <= TREE_FAN &&
  page.every(height === 0 ? isLeafItem : isDigest);

const byNumber = (a, b) => a - b;

const isEarlier = (a, b) =>
  a.period < b.period || (a.period === b.period && a.index < b.index);

const heapPush = (heap, item) => {
  heap.push(item);
  let at = heap.length - 1;
  while (at > 0) {
    const parent = Math.floor((at - 1) / 2);
    if (!isEarlier(heap[at], heap[parent])) return;
    const swap = heap[parent];
    heap[parent] = heap[at];
    heap[at] = swap;
    at = parent;
  }
};

const heapPop = (heap) => {
  const top = heap[0];
  const last = heap.pop();
  if (heap.length === 0) return top;
  heap[0] = last;
  let at = 0;
  for (;;) {
    const left = at * 2 + 1;
    const right = left + 1;
    let least = at;
    if (left < heap.length && isEarlier(heap[left], heap[least])) {
      least = left;
    }
    if (right < heap.length && isEarlier(heap[right], heap[least])) {
      least = right;
    }
    if (least === at) return top;
    const swap = heap[least];
    heap[least] = heap[at];
    heap[at] = swap;
    at = least;
  }
};

const periodProblem = (period, reason, list = null, seq = 0, id = '') => ({
  period,
  entity: list?.entity ?? '',
  scope: list?.scope ?? '',
  seq,
  id,
  reason,
});

const recordProblem = (record, reason) =>
  periodProblem(record.start, reason, null, record.seq);

const replayProblem = async (links, entry, cursor, genesis) => {
  const hash = await entryHash(entry);
  if (hash !== entry.hash) return 'Entry hash mismatch';
  if (entry.prev !== cursor.prev) return 'Entry is not linked';
  const position = skipOf(entry.seq);
  const skip = position === 0 ? genesis : (await links.at(position)).hash;
  if (entry.skip !== skip) return 'Skip link mismatch';
  if (entry.period < cursor.last) return 'Period goes back';
  if (!isErased(entry)) return '';
  const mark = entry.body?.mark;
  const isMarked = isNatural(mark) && mark > entry.seq;
  return isMarked && mark <= links.head.seq ? '' : 'Erased without a mark';
};

// A node accepts no entry after its open period, and the appends of a
// list follow its newest entry there
const futureProblem = async (links, open) => {
  const { head, list } = links;
  const newest = await links.at(head.seq);
  const period = Math.max(head.period, newest.period);
  if (period <= open) return null;
  const problem = 'Period from the future';
  return periodProblem(period, problem, list, head.seq);
};

// A storage that keeps period hashes never opens without them: its
// appends would mark no list as changed
const loadPeriods = async (files, chain, replica) => {
  if (chain !== null) {
    await chain.load(replica);
    return;
  }
  const text = await files.read(PERIODS_FOLDER, PERIOD_STATE);
  if (text !== undefined) throw periodsRequired();
};

// The stored entries of one list, read by their links only: contents stay
// sealed. Copies of lists of other storages are no part of the periods
class ListLinks {
  #files = null;
  #blocks = new Map();
  list = null;
  head = null;

  constructor(files, list, head) {
    this.#files = files;
    this.list = list;
    this.head = head;
  }

  async #block(block) {
    const known = this.#blocks.get(block);
    if (known) return known;
    const list = this.list;
    const name = blockName(block);
    const stored = await readJsonState(this.#files, list.folder, name);
    if (!isBlock(stored, list, block)) {
      throw damagedPeriods(`block ${block} of ${list.folder}`);
    }
    this.#blocks.set(block, stored.entries);
    trimOldest(this.#blocks, LINK_BLOCKS);
    return stored.entries;
  }

  async at(seq) {
    const head = this.head;
    const sealed = head.seq - head.tail.length;
    if (seq > sealed) return head.tail[seq - sealed - 1];
    const block = blockOf(seq);
    const stored = await this.#block(block);
    return stored[seq - block * BLOCK_ENTRIES - 1];
  }

  // The newest entry accepted in or before `period`, null before the first
  async newest(period) {
    const head = this.head;
    if (head.period <= period) return this.at(head.seq);
    let found = null;
    let low = 1;
    let high = head.seq;
    while (low <= high) {
      const middle = Math.floor((low + high) / 2);
      const entry = await this.at(middle);
      if (entry.period <= period) {
        found = entry;
        low = middle + 1;
      } else {
        high = middle - 1;
      }
    }
    return found;
  }
}

const openLinks = async (files, folder, node) => {
  const head = await readJsonState(files, folder, ENTRY_HEAD);
  if (head === undefined || head?.copy === true) return null;
  const isNamed = typeof head?.entity === 'string';
  const list = isNamed ? listOf(head.entity, head.scope, node) : null;
  const isOwn = list !== null && list.folder === folder;
  if (isOwn && isEmptyHead(head, list)) return null;
  if (!isOwn || !isHead(head, list)) {
    throw damagedPeriods(`head of ${folder}`);
  }
  return new ListLinks(files, list, head);
};

// A binary Merkle tree with one leaf per list, in the order lists entered
// the periods, shaped as RFC 9162. Pages of 16 nodes are stored for every
// fourth binary level: the leaves `[slot, seq, hash]`, then the roots of
// complete 16-node pages below. Nodes between them are computed from one
// page, and the right edge of a tree from the complete nodes in it
class ListTree {
  #files = null;
  #folder = '';
  #pages = new Map();

  constructor(files, folder) {
    this.#files = files;
    this.#folder = folder;
  }

  #location(height, number) {
    const folder = `${this.#folder}/${height}/${HEX[number % 256]}`;
    return { folder, name: `${number}.json` };
  }

  #remember(key, page) {
    this.#pages.delete(key);
    this.#pages.set(key, page);
    trimOldest(this.#pages, TREE_CACHE);
  }

  // A cached page is shared: a change copies it first
  async #page(height, number) {
    const key = `${height}:${number}`;
    const cached = this.#pages.get(key);
    if (cached) return cached;
    const { folder, name } = this.#location(height, number);
    const stored = await readJsonState(this.#files, folder, name);
    const page = stored ?? [];
    if (!isTreePage(page, height)) {
      throw damagedPeriods(`tree page ${height}/${number}`);
    }
    this.#remember(key, page);
    return page;
  }

  async #save(height, number, page) {
    const { folder, name } = this.#location(height, number);
    await writeJsonState(this.#files, folder, name, page);
    this.#remember(`${height}:${number}`, page);
  }

  #indexLocation(slot) {
    const folder = `${this.#folder}/lists/${slot.slice(0, 2)}`;
    return { folder, name: `${slot}.json` };
  }

  // The leaf of a list, -1 when it has none
  async index(slot) {
    const { folder, name } = this.#indexLocation(slot);
    const stored = await readJsonState(this.#files, folder, name);
    if (stored === undefined) return -1;
    if (!hasExactKeys(stored, ['index']) || !isNatural(stored.index)) {
      throw damagedPeriods(`leaf index of ${slot}`);
    }
    return stored.index;
  }

  setIndex(slot, index) {
    const { folder, name } = this.#indexLocation(slot);
    return writeJsonState(this.#files, folder, name, { index });
  }

  async leaf(index) {
    const page = await this.#page(0, Math.floor(index / TREE_FAN));
    const item = page[index % TREE_FAN];
    if (item === undefined) throw damagedPeriods(`tree leaf ${index}`);
    return { slot: item[0], seq: item[1], hash: item[2] };
  }

  // One write per page, side by side; new leaves extend a page from its
  // end
  async setLeaves(updates) {
    const pageOf = (item) => Math.floor(item.index / TREE_FAN);
    const pages = Map.groupBy(updates, pageOf);
    const writes = [];
    for (const number of pages.keys()) {
      const items = pages.get(number).sort((a, b) => a.index - b.index);
      const page = (await this.#page(0, number)).slice();
      for (let i = 0; i < items.length; i++) {
        const { index, slot, seq, hash } = items[i];
        const position = index % TREE_FAN;
        if (position > page.length) throw damagedPeriods(`tree leaf ${index}`);
        page[position] = [slot, seq, hash];
      }
      writes.push(() => this.#save(0, number, page));
    }
    await runAll(writes);
  }

  async #layer(height, number) {
    const page = await this.#page(height, number);
    if (height > 0) return page;
    const hashes = [];
    for (let i = 0; i < page.length; i++) {
      hashes.push(await listLeaf(page[i][0], page[i][2]));
    }
    return hashes;
  }

  // The stored nodes above the changed leaf pages, layer by layer. A node
  // is stored once every leaf below it exists
  async propagate(touched, size) {
    let numbers = [...touched].sort(byNumber);
    for (let height = 1; numbers.length > 0; height++) {
      const span = TREE_FAN ** height;
      const parents = new Map();
      for (let i = 0; i < numbers.length; i++) {
        const number = numbers[i];
        if ((number + 1) * span > size) continue;
        const layer = await this.#layer(height - 1, number);
        if (layer.length !== TREE_FAN) {
          throw damagedPeriods(`tree page ${height - 1}/${number}`);
        }
        const hash = await merkleRoot(layer);
        const parent = Math.floor(number / TREE_FAN);
        const changes = parents.get(parent) ?? [];
        changes.push({ position: number % TREE_FAN, hash });
        parents.set(parent, changes);
      }
      const writes = [];
      for (const parent of parents.keys()) {
        const page = (await this.#page(height, parent)).slice();
        const changes = parents.get(parent);
        for (let i = 0; i < changes.length; i++) {
          const { position, hash } = changes[i];
          if (position > page.length) {
            throw damagedPeriods(`tree page ${height}/${parent}`);
          }
          page[position] = hash;
        }
        writes.push(() => this.#save(height, parent, page));
      }
      await runAll(writes);
      numbers = [...parents.keys()];
    }
  }

  async #stored(height, index) {
    const page = await this.#page(height, Math.floor(index / TREE_FAN));
    const item = page[index % TREE_FAN];
    if (item === undefined) {
      throw damagedPeriods(`tree node ${height}/${index}`);
    }
    return height === 0 ? listLeaf(item[0], item[2]) : item;
  }

  // The root of the complete subtree `index` of 2 ** depth leaves
  async #complete(depth, index) {
    const height = Math.floor(depth / TREE_LAYER);
    const width = 2 ** (depth % TREE_LAYER);
    const hashes = [];
    for (let i = 0; i < width; i++) {
      hashes.push(await this.#stored(height, index * width + i));
    }
    return merkleRoot(hashes);
  }

  async #range(start, size) {
    const depth = Math.log2(size);
    const isComplete = Number.isInteger(depth) && start % size === 0;
    if (isComplete) return this.#complete(depth, start / size);
    const split = splitOf(size);
    const left = await this.#range(start, split);
    const right = await this.#range(start + split, size - split);
    return nodeHash(left, right);
  }

  root(size) {
    return size === 0 ? Promise.resolve(MERKLE_EMPTY) : this.#range(0, size);
  }

  // Siblings from the leaf up, as RFC 9162 inclusion proofs list them
  async path(index, size) {
    const siblings = [];
    let start = 0;
    let count = size;
    while (count > 1) {
      const split = splitOf(count);
      if (index < start + split) {
        siblings.push(await this.#range(start + split, count - split));
        count = split;
      } else {
        siblings.push(await this.#range(start, split));
        start += split;
        count -= split;
      }
    }
    return siblings.toReversed();
  }

  // Removes the pages of a tree of `size` leaves, without flushing
  async clear(size) {
    const files = this.#files;
    let count = size;
    for (let height = 0; count > 0; height++) {
      const pages = Math.ceil(count / TREE_FAN);
      for (let number = 0; number < pages; number++) {
        const { folder, name } = this.#location(height, number);
        await files.remove(folder, name, { durable: false });
      }
      count = Math.floor(count / TREE_FAN);
    }
    this.#pages.clear();
  }
}

class PeriodReport {
  problems = [];
  count = 0;

  add(problem) {
    this.count++;
    if (this.problems.length < MAX_PROBLEMS) this.problems.push(problem);
  }
}

// A check in steps: what the node had when it started, the replay of the
// periods so far with the seq and hash of the last stored record it
// passed, the cursor of each list that joined, and where the scans of list
// folders, of a change list (-1 outside one) and of records stopped
const blankCheck = (id) => ({
  id,
  phase: 'replay',
  limit: -1,
  size: 0,
  head: null,
  seq: 0,
  tip: '',
  report: new PeriodReport(),
  signal: undefined,
  heap: [],
  next: null,
  joined: 0,
  period: -1,
  done: -1,
  updates: [],
  touched: new Set(),
  prefix: 0,
  after: '',
  changes: -1,
  record: '',
  scratch: null,
});

// The heap is not saved: a step after a restart reads it again from the
// scratch tree and the updates of the period a step left open
const checkState = (run) => ({
  id: run.id,
  phase: run.phase === 'rebuild' ? 'replay' : run.phase,
  limit: run.limit,
  size: run.size,
  head: run.head,
  seq: run.seq,
  tip: run.tip,
  problems: run.report.problems,
  count: run.report.count,
  joined: run.joined,
  period: run.period,
  done: run.done,
  updates: run.updates,
  prefix: run.prefix,
  after: run.after,
  changes: run.changes,
  record: run.record,
});

const CHECK_FIELDS = Object.keys(checkState(blankCheck('')));

// The periods made again, the scan of list folders, then the records
const CHECK_PHASES = ['replay', 'stray', 'records'];

const isPeriodStart = (value) => Number.isSafeInteger(value) && value >= -1;

const isLeafUpdate = (item) =>
  hasExactKeys(item, ['index', 'slot', 'seq', 'hash']) &&
  isNatural(item.index) &&
  isDigest(item.slot) &&
  isNatural(item.seq) &&
  isDigest(item.hash);

const isCheckState = (state) => {
  if (!hasExactKeys(state, CHECK_FIELDS)) return false;
  const { head, seq, tip, updates } = state;
  const isPhase = CHECK_PHASES.includes(state.phase);
  const isPlace =
    isPeriodStart(state.limit) &&
    isNatural(state.size) &&
    isNatural(state.joined) &&
    state.joined <= state.size &&
    isPeriodStart(state.period) &&
    isPeriodStart(state.done) &&
    isNatural(state.prefix) &&
    typeof state.after === 'string' &&
    isPeriodStart(state.changes) &&
    typeof state.record === 'string';
  if (!isPhase || !isPlace) return false;
  const isHead = head === null || isChainHead(head);
  const isRecords = isNatural(seq) && (tip === '' || isDigest(tip));
  if (!isHead || !isRecords || seq > (head?.seq ?? 0)) return false;
  const isUpdates = Array.isArray(updates) && updates.every(isLeafUpdate);
  return isUpdates && Array.isArray(state.problems) && isNatural(state.count);
};

// `valid` holds once the cursor is null
const checkResult = (run) => {
  const { count } = run.report;
  const problems = run.report.problems.slice();
  const cursor = run.phase === 'done' ? null : run.id;
  return { valid: cursor === null && count === 0, count, problems, cursor };
};

// Period hashes of one node of one tier. An append marks its list as
// changed in its period. When a period ends, the tree over the newest
// entry of every list is updated along the paths of changed lists, and its
// root goes into a signed record that names the record before it and one
// further back; a period without changes has no record. Every record is
// kept. Closes and proofs hold the `periods` lock and take the record lock
// inside it; appends hold the record lock and never take this one
class PeriodChain {
  #files = null;
  #node = '';
  #admin = null;
  #signer = null;
  #signing = null;
  // The public versions of the node's key, each with the first record it
  // signs; null before the first record
  #keyList = null;
  #ownKeys = null;
  // The disputed record and the number of restarts when closes stopped.
  #halt = null;
  #hooks = null;
  #tree = null;
  #state = null;
  #trusted = 0;
  // The elapsed time when the trusted time last moved with the clock
  #elapsed = 0;
  #clock = 0;
  #isHeld = false;
  #pending = new Set();
  // Marks made, and those a pass found erased: the first pass looks
  #marked = 1;
  #swept = 0;
  // The steps of the marks of each entry by `markOf`, the oldest first:
  // the folder is listed once, then each mark written or removed counts
  #marks = null;
  #timer = null;
  #isStopped = false;
  #check = null;
  #checking = Promise.resolve();
  // This opening of the root, saved with the state; the error once another
  // opening saved there
  #opening = createUuid();
  #superseded = null;

  // `hooks`: the clock `now()` and the monotonic clock `elapsed()` in ms,
  // the record lock `write(operation)`, an entry log `erase(list, seq,
  // mark)`, `emit(name, event)` and the key store `keys` of the storage
  constructor(files, options, hooks) {
    const { node = '', admin = null } = options;
    if (node !== '' && !isRecordId(node)) {
      throw new TypeError('Invalid period node');
    }
    if (!options.signer) throw new TypeError('Period records need a signer');
    const isClocks =
      typeof hooks.now === 'function' && typeof hooks.elapsed === 'function';
    if (!isClocks) throw new TypeError('Invalid clock');
    this.#files = files;
    this.#node = node;
    this.#admin = admin;
    this.#signer = options.signer;
    this.#hooks = hooks;
    this.#tree = new ListTree(files, PERIOD_TREE);
  }

  // The node that orders the lists, also when it was taken from the replica
  get node() {
    return this.#node;
  }

  #lock(mode, task) {
    return this.#files.lock('periods', mode, task);
  }

  // Every save reads the state first: another opening of the root that
  // saved there took the periods over, and this one stops closing them
  // instead of saving an older state. No lock file: a stale one would
  // stop a restart, above all in containers
  async #save(state) {
    await this.#owned();
    const value = { ...state, opening: this.#opening };
    await writeJsonState(this.#files, PERIODS_FOLDER, PERIOD_STATE, value);
    this.#state = value;
  }

  async #owned() {
    if (this.#superseded !== null) throw this.#superseded;
    const files = this.#files;
    const stored = await readJsonState(files, PERIODS_FOLDER, PERIOD_STATE);
    const opening = stored?.opening;
    if (stored === undefined || opening === this.#opening) return;
    const message = 'Another opening of the root closes the periods';
    this.#superseded = codedError('EBUSY', message);
    this.#hooks.emit('superseded', { opening });
    throw this.#superseded;
  }

  // The head at each of the last openings, the oldest first
  async #readOpenings() {
    const files = this.#files;
    const list = await readJsonState(files, PERIODS_FOLDER, PERIOD_OPENINGS);
    if (list === undefined) return [];
    const isList =
      Array.isArray(list) &&
      list.length <= MAX_OPENINGS &&
      list.every(isOpening);
    if (!isList) throw damagedPeriods('openings');
    return list;
  }

  // This opening takes the periods over and is listed with its head
  async #take(state, time) {
    const files = this.#files;
    const opening = this.#opening;
    const value = { ...state, opening };
    await writeJsonState(files, PERIODS_FOLDER, PERIOD_STATE, value);
    this.#state = value;
    const earlier = await this.#readOpenings();
    const head = state.head;
    const openings = [...earlier, { opening, time, head }];
    const kept = keepOpenings(openings);
    await writeJsonState(files, PERIODS_FOLDER, PERIOD_OPENINGS, kept);
  }

  #readClock() {
    const time = this.#hooks.now();
    if (!Number.isFinite(time) || time < 0) {
      throw new TypeError('Invalid clock time');
    }
    this.#clock = time;
    return time;
  }

  #readElapsed() {
    const elapsed = this.#hooks.elapsed();
    if (!Number.isFinite(elapsed)) throw new TypeError('Invalid elapsed time');
    return elapsed;
  }

  // Every period with changes that is not closed yet: the node trusts at
  // least the newest of them and the time it saved last
  async load(replica) {
    if (typeof this.#admin !== 'function') {
      this.#admin = await adminKeys(this.#admin);
    }
    if (this.#node === '') this.#node = replica;
    const files = this.#files;
    const stored = await readJsonState(files, PERIODS_FOLDER, PERIOD_STATE);
    const names = await files.list(PERIOD_CHANGES);
    for (let i = 0; i < names.length; i++) {
      this.#pending.add(markerPeriod(names[i]));
    }
    const time = this.#readClock();
    this.#elapsed = this.#readElapsed();
    if (stored === undefined) {
      // Every write of a synchronized record is in a change list
      const lists = await files.measure(ENTRIES_FOLDER);
      const records = await files.measure(RECORDS_FOLDER);
      const isWritten = lists.length > 0 || records.length > 0;
      if (isWritten || names.length > 0) throw periodsLate();
      this.#trusted = time;
      await this.#take({ time, size: 0, head: null }, time);
      return;
    }
    if (!isChainState(stored)) throw damagedPeriods('state');
    await this.#take(stored, time);
    const keys = await readJsonState(files, PERIODS_FOLDER, PERIOD_KEYS);
    const isOwnKeys = isNodeKeys(keys) && keys.node === this.#node;
    if (keys !== undefined && !isOwnKeys) throw damagedPeriods('key history');
    this.#keyList = keys ?? null;
    const halt = await readJsonState(files, PERIODS_FOLDER, PERIOD_HALT);
    if (halt !== undefined) {
      const isHalt =
        hasExactKeys(halt, HALT_FIELDS) &&
        isPeriodRecord(halt.record) &&
        isNatural(halt.restarts);
      if (!isHalt) throw damagedPeriods('halt');
      this.#halt = halt;
      await this.#resume(await this.#readRestarts());
    }
    const known = Math.max(stored.time, ...this.#pending);
    const isGap = time - known > CLOCK_GAP_MS;
    this.#trusted = isGap ? known : Math.max(known, time);
    if (isGap) this.#hold();
  }

  // Reported once the caller can listen, as other problems of an open
  #hold() {
    this.#isHeld = true;
    const state = this.#clockState();
    setTimeout(() => this.#hooks.emit('clock', state), 0);
  }

  // The time the node trusts: the clock, unless it moved forward by more
  // than a minute beyond the time that elapsed since the trusted time last
  // moved; then new entries stay in the last open period and no period
  // closes until an administrator confirms the clock. Steps of a minute
  // add up only as fast as time elapses
  observe() {
    const time = this.#readClock();
    const elapsed = this.#readElapsed();
    if (this.#isHeld || time <= this.#trusted) return this.#trusted;
    const allowed = elapsed - this.#elapsed + CLOCK_JUMP_MS;
    if (time - this.#trusted <= allowed) {
      this.#trusted = time;
      this.#elapsed = elapsed;
      return time;
    }
    this.#hold();
    return this.#trusted;
  }

  // The period that new entries are accepted in
  period() {
    return stepOf(this.observe());
  }

  #clockState() {
    const head = this.#state?.head ?? null;
    return {
      node: this.#node,
      held: this.#isHeld,
      clock: this.#clock,
      trusted: this.#trusted,
      period: stepOf(this.#trusted),
      closed: head === null ? -1 : head.start,
    };
  }

  state() {
    this.observe();
    return this.#clockState();
  }

  // The administrator accepts the clock as it reads now, naming the time
  // read elsewhere: the node confirms only when its clock is within a
  // minute of it. A clock behind the trusted time moves nothing back
  confirm(options = {}) {
    const { time: named } = options;
    if (!Number.isFinite(named) || named < 0) {
      throw new TypeError('Name the time to confirm');
    }
    return this.#lock('exclusive', async () => {
      const time = this.#readClock();
      if (Math.abs(time - named) > CLOCK_JUMP_MS) {
        const message = 'The clock is not within a minute of the named time';
        throw codedError('ECLOCK', message);
      }
      this.#trusted = Math.max(this.#trusted, time);
      this.#elapsed = this.#readElapsed();
      this.#isHeld = false;
      await this.#save({ ...this.#state, time: this.#trusted });
      await this.#advance();
      return this.#clockState();
    });
  }

  // In the append that first puts a list into `period`, before its head
  async changed(list, period) {
    const slot = slotOfFolder(list.folder);
    this.#pending.add(period);
    const name = markerName(period, slot);
    const files = this.#files;
    await writeJsonState(files, PERIOD_CHANGES, name, {});
    if (list.isLedger) await writeJsonState(files, PERIOD_PINNED, name, {});
  }

  // The record of the open period keeps a proof of the list, so a reader
  // checks an entry by the record of the period that decides it: a ledger
  // pins each period it has entries in. The record is made when any list
  // has an entry in the period
  async pin(list) {
    const period = this.period();
    const slot = slotOfFolder(list.folder);
    this.#pending.add(period);
    const name = markerName(period, slot);
    await writeJsonState(this.#files, PERIOD_CHANGES, name, {});
    await writeJsonState(this.#files, PERIOD_PINNED, name, {});
    return period;
  }

  // The first pass completes a close that a crash interrupted
  start() {
    this.#tick();
  }

  // A key store that is locked fails a signature: the period closes at a
  // later pass, so that failure is not reported every five minutes. A
  // storage that is closing fails the record lock
  async #tick() {
    this.#timer = null;
    try {
      await this.advance();
    } catch (error) {
      const isClosing = this.#isStopped || isFilesGone(error);
      const isKnown = isLockError(error) || error === this.#superseded;
      if (!isClosing && !isKnown) this.#hooks.emit('error', error);
    }
    // Another opening closes the periods: no pass runs here again
    if (this.#isStopped || this.#superseded !== null) return;
    const time = this.#hooks.now();
    const end = stepOf(time) + PERIOD_MS;
    const wait = end - time + PERIOD_TIMER_SLACK_MS;
    const isWait = Number.isFinite(wait);
    const due = isWait ? Math.max(wait, 0) : PERIOD_TIMER_MAX_MS;
    const delay = Math.min(due, PERIOD_TIMER_MAX_MS);
    // A wake can run a pass beside the timer's: one timer stays
    if (this.#timer !== null) clearTimeout(this.#timer);
    this.#timer = setTimeout(() => this.#tick(), delay);
    this.#timer.unref?.();
  }

  // A pass at once, as after an unlock of the key store; the hook that
  // calls it does not wait for the pass
  wake() {
    if (this.#isStopped || this.#state === null) return;
    if (this.#timer !== null) clearTimeout(this.#timer);
    this.#timer = null;
    this.#tick();
  }

  // A time that is not saved only makes the next open trust an earlier
  // time, so a failure is reported and the close goes on
  async stop() {
    this.#isStopped = true;
    if (this.#timer !== null) clearTimeout(this.#timer);
    this.#timer = null;
    if (this.#state === null || this.#superseded !== null) return;
    const save = () => this.#save({ ...this.#state, time: this.#trusted });
    try {
      await this.#lock('exclusive', save);
    } catch (error) {
      const isKnown = isFilesGone(error) || error === this.#superseded;
      if (!isKnown) this.#hooks.emit('error', error);
    }
  }

  // Closes the periods that ended and have changes and erases the entries
  // whose marks are due. Returns the records made
  advance() {
    return this.#lock('exclusive', () => this.#advance());
  }

  // The time is saved first: after a crash the node trusts at least it, so
  // no entry enters a period whose close may have begun
  async #advance() {
    // In the record lock: every append that took an earlier time is done
    const time = await this.#hooks.write(() => this.observe());
    if (time > this.#state.time) await this.#save({ ...this.#state, time });
    const limit = stepOf(time);
    const published = [];
    const isHalted = this.#halt !== null;
    const pending = isHalted ? [] : [...this.#pending];
    const due = pending.filter((period) => period < limit);
    due.sort(byNumber);
    // Markers of these periods are all written: one listing serves them
    const isDue = due.length > 0;
    const names = isDue ? await this.#files.list(PERIOD_CHANGES) : [];
    const marked = markedSlots(names, due);
    const pinNames = isDue ? await this.#files.list(PERIOD_PINNED) : [];
    const pinned = markedSlots(pinNames, due);
    for (let i = 0; i < due.length; i++) {
      const slots = { changed: marked.get(due[i]), pinned: pinned.get(due[i]) };
      const record = await this.#close(due[i], slots);
      if (record !== null) published.push(record);
      this.#pending.delete(due[i]);
    }
    if (this.#marked !== this.#swept) await this.#eraseMarked();
    if (published.length > 0) this.#hooks.emit('periods', published);
    return published;
  }

  // The next record names the newest one and the one at its skip position
  async #body(start, root, count, blocks) {
    const { head } = this.#state;
    const seq = head === null ? 1 : head.seq + 1;
    const genesis = await chainGenesis(this.#node);
    const prev = head === null ? genesis : head.hash;
    const position = skipOf(seq);
    const skip =
      position === 0
        ? genesis
        : await periodHash(await this.#keptRecord(position, blocks));
    const node = this.#node;
    const end = start + PERIOD_MS;
    return { node, seq, start, end, root, count, prev, skip };
  }

  // Check each record where it is used, so damage to one leaves its
  // neighbours readable. Only the last, incomplete block can grow.
  async #recordBlock(block, blocks = new Map()) {
    const known = blocks.get(block);
    if (known) return known;
    const folder = periodFolder(block);
    const stored = await readJsonState(this.#files, folder, blockName(block));
    const isBlock =
      Array.isArray(stored) &&
      stored.length > 0 &&
      stored.length <= BLOCK_ENTRIES;
    if (stored !== undefined && !isBlock) {
      throw damagedPeriods(`record block ${block}`);
    }
    const records = stored ?? [];
    blocks.set(block, records);
    trimOldest(blocks, LINK_BLOCKS);
    return records;
  }

  async #readRecord(seq, blocks) {
    const block = blockOf(seq);
    const records = await this.#recordBlock(block, blocks);
    const record = records[seq - block * BLOCK_ENTRIES - 1];
    if (record === undefined || record === null) return null;
    const isOwn = isPeriodRecord(record) && record.node === this.#node;
    if (!isOwn || record.seq !== seq) throw damagedPeriods(`record ${seq}`);
    return record;
  }

  // Closing a period again makes the same body: a record saved before a
  // crash is kept with its signature and key version
  async #publish(body, blocks) {
    const block = blockOf(body.seq);
    const records = await this.#recordBlock(block, blocks);
    const first = block * BLOCK_ENTRIES + 1;
    if (records.length > body.seq - first) {
      const stored = await this.#keptRecord(body.seq, blocks);
      const { signerVersion } = stored;
      const hash = await periodHash({ ...body, signerVersion });
      const storedHash = await periodHash(stored);
      const problem = await this.#signedProblem(stored);
      if (storedHash !== hash || problem !== '') {
        throw damagedPeriods(`record ${body.seq}`);
      }
      return { record: stored, hash };
    }
    // Check the prefix back from the head before writing it again.
    let expected = body.prev;
    for (let seq = body.seq - 1; seq >= first; seq--) {
      const record = await this.#keptRecord(seq, blocks);
      const hash = await periodHash(record);
      const problem = await this.#signedProblem(record);
      if (hash !== expected || problem !== '') {
        throw damagedPeriods(`record ${seq}`);
      }
      expected = record.prev;
    }
    const signer = await this.#signerNow();
    const signerVersion = await this.#keyFor(signer, body.seq);
    const signed = await signer.use(async (keys) => {
      const value = { ...body, signerVersion };
      const hash = await periodHash(value);
      const signature = await keys.sign(PERIOD_DOMAIN, hash);
      return { record: { ...value, signature }, hash };
    });
    records.push(signed.record);
    const folder = periodFolder(block);
    await writeJsonState(this.#files, folder, blockName(block), records);
    return signed;
  }

  async #saveKeys(list) {
    await writeJsonState(this.#files, PERIODS_FOLDER, PERIOD_KEYS, list);
    this.#keyList = list;
    this.#ownKeys = null;
  }

  // Every version of the own key history counts for the node itself
  #keyLookup() {
    const list = this.#keyList;
    if (list === null) return null;
    if (this.#ownKeys === null) {
      const counted = list.versions.map(() => true);
      this.#ownKeys = keysResult('', list, counted, keyImporter());
    }
    return this.#ownKeys.publicKey;
  }

  // A stored record is signed by the version of the key history that
  // signs its seq
  async #signedProblem(record) {
    const lookup = this.#keyLookup();
    if (lookup === null) return 'Key history is missing';
    return signatureProblem(record, lookup, never);
  }

  // The version of the node's key history that signs record `seq`: the
  // signer's key, which joins the history from `seq` when it is new,
  // proven by itself and endorsed by the version before while the key
  // store still holds it. A replaced version signs nothing new
  async #keyFor(signer, seq) {
    const list = this.#keyList;
    const last = list?.versions.at(-1) ?? null;
    const node = this.#node;
    const found = await signer.use(async (keys) => {
      if (keys.publicKey === null) {
        throw codedError('EKEY', 'Period records need a signer public key');
      }
      const publicKey = await exportedKey(keys.publicKey);
      const known = list?.versions.find((item) => item.publicKey === publicKey);
      if (known !== undefined) return { known, entry: null, link: null };
      const version = (last?.version ?? 0) + 1;
      const fields = { endorsement: null, proof: '', admin: null };
      const entry = { version, publicKey, first: seq, ...fields };
      const link = keyLink(node, last, entry);
      entry.proof = await keys.sign(KEY_LINK_DOMAIN, link);
      return { known: null, entry, link };
    });
    if (found.known !== null) {
      if (found.known === last) return last.version;
      throw codedError('EKEY', 'A replaced key version signs no new record');
    }
    const { entry, link } = found;
    if (last !== null) entry.endorsement = await this.#endorsed(last, link);
    const known = list?.versions ?? [];
    const versions = [...known, entry];
    await this.#saveKeys({ node, versions });
    return entry.version;
  }

  // The version before signs the link while the key store holds it
  async #endorsed(last, link) {
    const signer = this.#signer;
    const store = this.#hooks.keys ?? null;
    if (!signer.isStored || store === null) return null;
    const history = await store.publicHistory(signer.keyId);
    const held = history?.versions.find((v) => v.publicKey === last.publicKey);
    if (held === undefined) return null;
    const before = keySigner(
      { keyId: signer.keyId, version: held.version },
      store,
    );
    return before.use((keys) => keys.sign(KEY_LINK_DOMAIN, link));
  }

  // A key store signer without a fixed version signs each record with the
  // newest version: the first record after a rotation names it
  async #signerNow() {
    const signer = this.#signer;
    const store = this.#hooks.keys ?? null;
    if (!signer.isStored || signer.version !== undefined) return signer;
    if (store === null) return signer;
    const found = await store.loadPublic(signer.keyId);
    if (found === null || found.version === this.#signing?.version) {
      return this.#signing ?? signer;
    }
    const { keyId } = signer;
    const { version } = found;
    this.#signing = keySigner({ keyId, version }, store);
    return this.#signing;
  }

  async #removeMarkers(slots, period) {
    const files = this.#files;
    const remove = (folder) => (slot) => () => {
      const name = markerName(period, slot);
      return files.remove(folder, name, { durable: false });
    };
    const changed = slots.changed.map(remove(PERIOD_CHANGES));
    const pinned = slots.pinned.map(remove(PERIOD_PINNED));
    await runAll([...changed, ...pinned]);
  }

  // The path of each pinned list's leaf under the record of the period,
  // for a proof of its entries by that record
  async #pin(slots, seq, size) {
    const tree = this.#tree;
    const files = this.#files;
    const write = (slot) => async () => {
      const index = await tree.index(slot);
      if (index < 0 || index >= size) return;
      const leaf = await tree.leaf(index);
      const path = await tree.path(index, size);
      const value = { index, seq: leaf.seq, hash: leaf.hash, path };
      await writeJsonState(files, pinFolder(seq), `${slot}.json`, value);
    };
    await runAll(slots.map(write));
  }

  // The leaves of the lists changed in `period`, written in batches. A
  // crash anywhere leaves the markers and the state as they were, and the
  // next pass writes the same leaves, nodes and record. Null when no entry
  // is in the period
  async #close(period, marked) {
    const slots = marked.changed;
    const state = this.#state;
    const files = this.#files;
    const { head } = state;
    if (head !== null && head.start >= period) {
      await this.#removeMarkers(marked, period);
      return null;
    }
    // A locked key store stops the close before the tree changes, unless
    // the record was saved before a crash. A close that fails later keeps
    // proofs back until it is done
    const blocks = new Map();
    const saved = await this.#readRecord((head?.seq ?? 0) + 1, blocks);
    if (saved === null) {
      const signer = await this.#signerNow();
      await signer.use(() => null);
    }
    await this.#save({ ...state, closing: period });
    const tree = this.#tree;
    const touched = new Set();
    let size = state.size;
    const read = (slot) => async () => {
      const links = await openLinks(files, listFolder(slot), this.#node);
      const entry = links === null ? null : await links.newest(period);
      if (entry === null || entry.period !== period) return null;
      const { seq, hash } = entry;
      return { index: await tree.index(slot), slot, seq, hash };
    };
    for (let i = 0; i < slots.length; i += CLOSE_BATCH) {
      const batch = slots.slice(i, i + CLOSE_BATCH);
      const found = await runAll(batch.map(read));
      const updates = found.filter((update) => update !== null);
      // New lists take the next leaves in the order of slots
      const joins = [];
      for (let j = 0; j < updates.length; j++) {
        const update = updates[j];
        if (update.index < 0 || update.index >= state.size) {
          update.index = size++;
          joins.push(update);
        }
        touched.add(Math.floor(update.index / TREE_FAN));
      }
      const join =
        ({ slot, index }) =>
        () =>
          tree.setIndex(slot, index);
      await runAll(joins.map(join));
      await tree.setLeaves(updates);
    }
    // Without a record the newest one has the same tree and keeps the pins
    if (touched.size === 0) {
      const { time, size: same } = state;
      if (head !== null) await this.#pin(marked.pinned, head.seq, same);
      await this.#save({ time, size: same, head });
      await this.#removeMarkers(marked, period);
      return null;
    }
    await tree.propagate(touched, size);
    const root = await tree.root(size);
    const body = await this.#body(period, root, size, blocks);
    const { record, hash } = await this.#publish(body, blocks);
    await this.#pin(marked.pinned, record.seq, size);
    const next = { seq: record.seq, start: period, hash };
    await this.#save({ time: this.#trusted, size, head: next });
    await this.#removeMarkers(marked, period);
    return record;
  }

  // An erasure is due an hour after the step it was asked in, once a
  // record covers the period of its entry
  #isDue(period, step) {
    const { head } = this.#state;
    const isCovered = head !== null && head.start >= period;
    return isCovered && this.#trusted >= step + ERASE_AFTER_MS;
  }

  async #markIndex() {
    if (this.#marks !== null) return this.#marks;
    const names = await this.#files.list(PERIOD_MARKS);
    const marks = new Map();
    for (const name of names) {
      const step = markStep(name);
      const key = name.slice(name.indexOf('-'));
      const steps = marks.get(key);
      if (steps === undefined) marks.set(key, [step]);
      else steps.push(step);
    }
    for (const steps of marks.values()) steps.sort(byNumber);
    this.#marks = marks;
    return marks;
  }

  // The marks of an entry, the oldest first: the oldest decides
  async #marksOf(list, seq) {
    const marks = await this.#markIndex();
    return marks.get(markOf(list, seq)) ?? [];
  }

  // Writes a mark, `value`, or removes it, null. A write or removal that
  // fails may have reached the folder, which is listed again then
  async #changeMark(name, value) {
    const marks = await this.#markIndex();
    this.#marks = null;
    const files = this.#files;
    if (value === null) await files.remove(PERIOD_MARKS, name);
    else await writeJsonState(files, PERIOD_MARKS, name, value);
    const key = name.slice(name.indexOf('-'));
    const step = markStep(name);
    const steps = (marks.get(key) ?? []).filter((item) => item !== step);
    if (value !== null) steps.push(step);
    if (steps.length > 0) marks.set(key, steps.sort(byNumber));
    else marks.delete(key);
    this.#marks = marks;
  }

  // In the record lock: the entry keeps its content under a mark that a
  // pass erases an hour after this step; until then `release` takes it
  // back. An erasure asked again keeps the mark it has
  async hold(list, entry, mark) {
    const step = stepOf(this.observe());
    const { entity, scope } = list;
    const { seq, period } = entry;
    const known = await this.#marksOf(list, seq);
    if (known.length > 0) return;
    const value = { entity, scope, seq, period, mark };
    await this.#changeMark(markName(step, list, seq), value);
    this.#marked++;
  }

  // In the record lock: false when there is no mark or it is due
  async release(list, entry) {
    const steps = await this.#marksOf(list, entry.seq);
    this.observe();
    if (steps.length === 0 || this.#isDue(entry.period, steps[0])) {
      return false;
    }
    for (const step of steps.slice()) {
      await this.#changeMark(markName(step, list, entry.seq), null);
    }
    return true;
  }

  // The time until which `release` takes the erasure back, null without a
  // mark. Later when no record covers the entry by then
  async releaseUntil(list, entry) {
    const steps = await this.#marksOf(list, entry.seq);
    return steps.length === 0 ? null : steps[0] + ERASE_AFTER_MS;
  }

  // Erase calls that saw the earlier state wrote their marks before the
  // barrier; a failed erasure keeps its mark for the next pass, and so
  // does a mark made after the list
  async #eraseMarked() {
    const files = this.#files;
    await this.#hooks.write(() => {});
    const marked = this.#marked;
    const names = await files.list(PERIOD_MARKS);
    let waiting = 0;
    for (let i = 0; i < names.length; i++) {
      const name = names[i];
      if (this.#trusted < markStep(name) + ERASE_AFTER_MS) {
        waiting++;
        continue;
      }
      try {
        const isErased = await this.#hooks.write(() => this.#eraseMark(name));
        if (!isErased) waiting++;
      } catch (error) {
        waiting++;
        this.#hooks.emit('error', error);
      }
    }
    if (waiting === 0) this.#swept = marked;
  }

  // In the record lock: false while no record covers the entry. A mark
  // taken back after the list is gone
  async #eraseMark(name) {
    const files = this.#files;
    const mark = await readJsonState(files, PERIOD_MARKS, name);
    if (mark === undefined) return true;
    if (!isMark(mark)) throw damagedPeriods(`erase mark ${name}`);
    if (!this.#isDue(mark.period, markStep(name))) return false;
    const list = listOf(mark.entity, mark.scope, this.#node);
    await this.#hooks.erase(list, mark.seq, mark.mark);
    await this.#changeMark(name, null);
    return true;
  }

  // The public versions of the node's key, each with the first record it
  // signs, for `verifyNodeKeys`; null before the first record
  keyHistory() {
    return this.#lock('shared', async () => structuredClone(this.#keyList));
  }

  // The keys of the present administrators, read before any lock is taken;
  // `EINVALID` when there are none
  async #adminKeys() {
    const admin = this.#admin;
    const keys = typeof admin === 'function' ? await adminKeys(admin) : admin;
    if (keys.length > 0) return keys;
    throw codedError('EINVALID', 'The periods have no administrator key');
  }

  // Keeps the signature of a version that a present administrator made
  // with `endorseNodeKey`, in place of any earlier one
  async endorse(version, signature) {
    const keys = await this.#adminKeys();
    return this.#lock('exclusive', async () => {
      const list = this.#keyList;
      const at = list?.versions.findIndex((item) => item.version === version);
      if (list === null || at < 0) {
        throw codedError('ENOTFOUND', `No key version ${version}`);
      }
      const link = nodeKeyLink(list, version);
      const isAdmitted = await isAdminSigned(
        keys,
        KEY_ADMIN_DOMAIN,
        link,
        signature,
      );
      if (!isAdmitted) {
        throw codedError('EUNTRUSTED', 'Not signed by the administrator');
      }
      const versions = list.versions.slice();
      versions[at] = { ...versions[at], admin: signature };
      await this.#saveKeys({ node: list.node, versions });
    });
  }

  // A signed record missing from this node stops closes until a restart.
  notice(record) {
    return this.#lock('exclusive', async () => {
      if (record?.node !== this.#node) return false;
      const problem = await this.#signedProblem(record);
      if (problem !== '') return false;
      // No record of the node ends past its clock and the allowance of
      // readers: one that does would hold closes beyond any restart
      const clock = Math.max(this.#trusted, this.#readClock());
      if (record.end > clock + FUTURE_MS) return false;
      const own = await this.#readRecord(record.seq);
      if (own !== null) {
        const hash = await periodHash(record);
        const stored = await periodHash(own);
        if (hash === stored) return false;
      }
      const restarts = await this.#readRestarts();
      const isLeft = (item) => item.seq < record.seq && record.end <= item.at;
      if (restarts.some(isLeft)) return false;
      if (this.#halt !== null) return true;
      const halt = { record, restarts: restarts.length };
      await writeJsonState(this.#files, PERIODS_FOLDER, PERIOD_HALT, halt);
      this.#halt = halt;
      this.#hooks.emit('rollback', record);
      return true;
    });
  }

  // Only a restart added after the halt releases it. A new signature on
  // an earlier restart leaves the count unchanged.
  async #resume(restarts) {
    if (this.#halt === null || restarts.length <= this.#halt.restarts) return;
    await this.#files.remove(PERIODS_FOLDER, PERIOD_HALT);
    this.#halt = null;
  }

  async #readRestarts() {
    const files = this.#files;
    const list = await readJsonState(files, PERIODS_FOLDER, PERIOD_RESTARTS);
    if (list === undefined) return [];
    const isOwn = (item) => isRestart(item) && item.node === this.#node;
    const isList = Array.isArray(list) && list.every(isOwn);
    if (!isList) throw damagedPeriods('restarts');
    return list;
  }

  // A listed restart signed again takes the new signature.
  async restart(restart) {
    const keys = await this.#adminKeys();
    if (!isRestart(restart) || restart.node !== this.#node) {
      throw new TypeError('Invalid restart');
    }
    return this.#lock('exclusive', async () => {
      const isAdmitted = await isRestartSigned(restart, keys);
      if (!isAdmitted) {
        throw codedError('EUNTRUSTED', 'Not signed by the administrator');
      }
      const files = this.#files;
      const restarts = await this.#readRestarts();
      const at = restarts.findIndex((item) => isSameRestart(item, restart));
      if (at < 0) {
        await this.#checkRestart(restart, restarts.at(-1));
        restarts.push(restart);
      } else {
        restarts[at] = restart;
      }
      await writeJsonState(files, PERIODS_FOLDER, PERIOD_RESTARTS, restarts);
      await this.#resume(restarts);
    });
  }

  // `at` follows the last restart, the newest record and the record that
  // stopped the node, and is at most a minute ahead of the node's clock,
  // unless what it follows is: the administrator can always restart
  async #checkRestart(restart, last) {
    if (last !== undefined && restart.at <= last.at) {
      throw codedError('ECLOCK', 'A restart is not later than the last one');
    }
    const { head } = this.#state;
    const end = head === null ? 0 : head.start + PERIOD_MS;
    const follows = Math.max(end, this.#halt?.record.end ?? 0);
    const earliest = Math.max(follows, (last?.at ?? -1) + 1);
    const latest = Math.max(this.#readClock() + CLOCK_JUMP_MS, earliest);
    if (restart.at > latest) {
      const message = 'A restart is signed ahead of the node clock';
      throw codedError('ECLOCK', message);
    }
    if (restart.at < follows) {
      const message = 'A restart is signed before a record it follows';
      throw codedError('ECLOCK', message);
    }
    const { seq, hash } = restart;
    if (seq <= (head?.seq ?? 0)) {
      const expected =
        seq === 0
          ? await chainGenesis(this.#node)
          : await periodHash(await this.#keptRecord(seq));
      if (hash === expected) return;
    }
    throw codedError('ECONFLICT', 'A restart must name a record of the node');
  }

  // Up to 16 openings, oldest first.
  openings() {
    return this.#lock('shared', () => this.#readOpenings());
  }

  // The restarts of this node, oldest first
  restarts() {
    return this.#lock('shared', () => this.#readRestarts());
  }

  // The newest record, null before the first
  head() {
    return this.#lock('shared', async () => {
      const { head } = this.#state;
      return head === null ? null : this.#keptRecord(head.seq);
    });
  }

  // The records from `to` (default: the newest) down to `from`, each named
  // by a link of the one before it: about 3 log2 of the distance at most
  path(from, to) {
    return this.#lock('shared', async () => {
      const newest = this.#state.head?.seq ?? 0;
      const top = to ?? newest;
      if (!isNatural(from) || !isNatural(top) || from < 1 || top < from) {
        throw new RangeError('Invalid period path');
      }
      if (top > newest) {
        throw codedError('ENOTFOUND', `Period record ${top} is not made yet`);
      }
      const positions = entryPath(top, from);
      const blocks = new Map();
      const records = [];
      for (let i = 0; i < positions.length; i++) {
        records.push(await this.#keptRecord(positions[i], blocks));
      }
      return records;
    });
  }

  // Every record up to the newest one is kept: a missing file is damage
  async #keptRecord(seq, blocks) {
    const record = await this.#readRecord(seq, blocks);
    if (record === null) throw damagedPeriods(`record ${seq}`);
    return record;
  }

  prove(list, seq, record) {
    const prove = record === undefined ? this.#prove : this.#provePinned;
    return this.#lock('shared', () => prove.call(this, list, seq, record));
  }

  // A proof by the record `at`, which kept the list's leaf path: ENOTFOUND
  // when it did not, or for an entry after the list's head in that record
  async #provePinned(list, seq, at) {
    const { head } = this.#state;
    const slot = slotOfFolder(list.folder);
    const files = this.#files;
    const isKnown = head !== null && at <= head.seq;
    const pin = isKnown
      ? await readJsonState(files, pinFolder(at), `${slot}.json`)
      : undefined;
    if (pin === undefined) {
      throw codedError('ENOTFOUND', `Record ${at} keeps no proof of the list`);
    }
    if (!isPin(pin)) throw damagedPeriods(`pin of ${slot} in record ${at}`);
    if (seq > pin.seq) {
      throw codedError('ENOTFOUND', `Entry ${seq} is after record ${at}`);
    }
    const links = await openLinks(files, list.folder, this.#node);
    if (links === null) throw damagedPeriods(`list of pin ${slot}`);
    const positions = entryPath(pin.seq, seq);
    const entries = [];
    for (let i = 0; i < positions.length; i++) {
      entries.push(entryProofLink(await links.at(positions[i])));
    }
    const record = await this.#keptRecord(at);
    const { entity, scope } = list;
    const { index, path } = pin;
    const proof = { entity, scope, entries, index, path, record };
    const check = await verifyEntryProof(proof, { trusted: record });
    if (!check.valid) throw damagedPeriods(`proof of ${seq}: ${check.reason}`);
    return proof;
  }

  // The newest record covers every entry: the proof starts at the newest
  // entry of the list in it
  async #prove(list, seq) {
    if (this.#state.closing !== undefined) throw closeUnfinished();
    const { size, head } = this.#state;
    const slot = slotOfFolder(list.folder);
    const index = head === null ? -1 : await this.#tree.index(slot);
    const links = await openLinks(this.#files, list.folder, this.#node);
    if (index < 0 || index >= size) {
      const first = links === null ? null : await links.at(1);
      const isClosed = head !== null && first?.period <= head.start;
      if (isClosed) throw damagedPeriods(`leaf index of ${slot}`);
      throw notCovered(seq);
    }
    // A list that a closed period covers is damage when a file is missing
    const leaf = await this.#tree.leaf(index);
    if (leaf.slot !== slot) throw damagedPeriods(`tree leaf ${index}`);
    if (links === null) throw damagedPeriods(`list of tree leaf ${index}`);
    if (seq > leaf.seq) {
      if (seq > links.head.seq) throw missingEntry(seq);
      const entry = await links.at(seq);
      if (entry.period <= head.start) {
        throw damagedPeriods(`tree leaf ${index}`);
      }
      throw notCovered(seq);
    }
    const positions = entryPath(leaf.seq, seq);
    const entries = [];
    for (let i = 0; i < positions.length; i++) {
      entries.push(entryProofLink(await links.at(positions[i])));
    }
    const record = await this.#keptRecord(head.seq);
    const path = await this.#tree.path(index, size);
    const { entity, scope } = list;
    const proof = { entity, scope, entries, index, path, record };
    const check = await verifyEntryProof(proof, { trusted: record });
    if (!check.valid) throw damagedPeriods(`proof of ${seq}: ${check.reason}`);
    return proof;
  }

  // The whole storage: every list in the tree is read in order and checked
  // link by link, every period is made again from the entries and compared
  // with the record kept for it, which must name the one before it; each
  // change list is compared with the stored records, and each stored
  // record with its change list. With `limit` a step reads about that many
  // lists or records, a list once for each period with its entries and
  // once in the scan, holds the lock only meanwhile and returns the
  // `cursor` the next step goes on with, also after a restart; null once
  // the check is done. The newest record and the size are taken when the
  // check starts, so closes, appends and erasures between steps find
  // nothing
  verify(options = {}) {
    const { limit = Infinity, cursor = null, signal } = options;
    const isCount = Number.isSafeInteger(limit) && limit > 0;
    if (limit !== Infinity && !isCount) {
      throw new TypeError('Invalid check limit');
    }
    if (cursor !== null && typeof cursor !== 'string') {
      throw new TypeError('Invalid check cursor');
    }
    const step = () =>
      this.#lock('shared', () => this.#verifyStep(cursor, limit, signal));
    const running = this.#checking.then(step, step);
    this.#checking = running.catch(() => {});
    return running;
  }

  async #verifyStep(cursor, limit, signal) {
    let run = this.#check;
    this.#check = null;
    if (cursor === null) {
      await this.#dropCheck(run);
      run = await this.#startCheck(createUuid());
    } else if (run?.id !== cursor) {
      run = await this.#resumeCheck(cursor);
    }
    run.signal = signal;
    run.blocks = new Map();
    const isStepped = limit !== Infinity;
    run = await this.#checkLists(run, { left: limit });
    if (run.phase === 'done') {
      await this.#files.remove(PERIODS_FOLDER, PERIOD_CHECK);
      return checkResult(run);
    }
    if (isStepped) {
      const state = checkState(run);
      await writeJsonState(this.#files, PERIODS_FOLDER, PERIOD_CHECK, state);
      this.#check = run;
    } else {
      await this.#dropCheck(run);
    }
    signal?.throwIfAborted();
    return checkResult(run);
  }

  // A rebuilt check whose scratch tree is ahead of its saved state, after
  // a crash in a step, starts again under the same cursor
  async #checkLists(start, budget) {
    let run = start;
    if (run.phase === 'rebuild') {
      // Damage that stops the replay leaves only the scan of the lists
      const isRebuilt = await this.#rebuildCheck(run).catch(async (error) => {
        if (error?.code !== 'ECORRUPT') throw error;
        run.report.add(periodProblem(-1, error.message));
        await run.scratch.clear(run.size);
        run.heap = [];
        run.next = null;
        run.phase = 'stray';
        return true;
      });
      if (!isRebuilt) {
        await this.#dropCheck(run);
        run = await this.#startCheck(run.id);
        run.signal = start.signal;
      }
    }
    if (run.phase === 'replay') await this.#replaySteps(run, budget);
    if (run.phase === 'stray') await this.#findStray(run, budget);
    if (run.phase === 'records') await this.#checkRecords(run, budget);
    return run;
  }

  async #startCheck(id) {
    const { head, size } = this.#state;
    return {
      ...blankCheck(id),
      limit: head === null ? -1 : head.start,
      size,
      head,
      scratch: new ListTree(this.#files, PERIOD_CHECK_TREE),
      next: undefined,
    };
  }

  // A check that is replaced or ends leaves no scratch tree
  async #dropCheck(run) {
    const files = this.#files;
    const stored = await readJsonState(files, PERIODS_FOLDER, PERIOD_CHECK);
    const size = Math.max(run?.size ?? 0, stored?.size ?? 0);
    const dropping = run ?? (stored === undefined ? null : stored);
    if (dropping === null) return;
    await new ListTree(files, PERIOD_CHECK_TREE).clear(size);
    if (stored !== undefined) await files.remove(PERIODS_FOLDER, PERIOD_CHECK);
  }

  async #resumeCheck(id) {
    const files = this.#files;
    const stored = await readJsonState(files, PERIODS_FOLDER, PERIOD_CHECK);
    if (stored?.id !== id) {
      throw codedError('ENOTFOUND', 'The period check is gone: start again');
    }
    if (!isCheckState(stored)) throw damagedPeriods('check');
    const run = {
      ...blankCheck(id),
      ...stored,
      report: new PeriodReport(),
      scratch: new ListTree(files, PERIOD_CHECK_TREE),
    };
    run.report.problems = stored.problems;
    run.report.count = stored.count;
    for (let i = 0; i < run.updates.length; i++) {
      run.touched.add(Math.floor(run.updates[i].index / TREE_FAN));
    }
    if (run.phase === 'replay') run.phase = 'rebuild';
    return run;
  }

  // The cursor of each list that joined, from its leaf in the scratch tree
  // or its update in the period that a step left open, all in the first
  // step after a restart; false when a leaf is newer than the saved state
  async #rebuildCheck(run) {
    const updates = new Map(run.updates.map((item) => [item.index, item]));
    for (let index = 0; index < run.joined; index++) {
      run.signal?.throwIfAborted();
      const update = updates.get(index);
      const leaf = update === undefined ? run.scratch.leaf(index) : update;
      const cursor = await this.#cursorAfter(index, await leaf);
      if (update === undefined && cursor.last > run.done) return false;
      if (cursor.period !== Infinity) heapPush(run.heap, cursor);
    }
    const isLast = run.joined === run.size;
    const unseen = new PeriodReport();
    run.next = isLast ? null : await this.#enter(run.joined, null, unseen);
    run.phase = 'replay';
    return true;
  }

  async #cursorAfter(index, known) {
    const { slot, seq, hash } = known;
    const links = await openLinks(this.#files, listFolder(slot), this.#node);
    if (links === null) throw damagedPeriods(`list of tree leaf ${index}`);
    const entry = await links.at(seq);
    const following = seq < links.head.seq ? await links.at(seq + 1) : null;
    const period = following === null ? Infinity : following.period;
    return {
      index,
      slot,
      seq: seq + 1,
      period,
      last: entry.period,
      prev: hash,
    };
  }

  async #replaySteps(run, budget) {
    const { report } = run;
    try {
      if (run.next === undefined) {
        const isEmpty = run.size === 0;
        run.next = isEmpty ? null : await this.#enter(0, null, report);
      }
      const isEnded = await this.#replay(run, budget);
      if (!isEnded) return;
      await this.#replayEnd(run);
    } catch (error) {
      if (error?.code !== 'ECORRUPT') throw error;
      report.add(periodProblem(-1, error.message));
    }
    await run.scratch.clear(run.size);
    run.heap = [];
    run.next = null;
    run.phase = 'stray';
  }

  // A stored record, null when it is missing or damaged, which is reported
  async #checkedRecord(run, seq, period) {
    try {
      const record = await this.#readRecord(seq, run.blocks);
      if (record !== null) {
        const problem = await this.#signedProblem(record);
        if (problem !== '') run.report.add(recordProblem(record, problem));
        return record;
      }
      run.report.add(periodProblem(period, 'Record is missing', null, seq));
    } catch (error) {
      if (error?.code !== 'ECORRUPT') throw error;
      run.report.add(periodProblem(period, error.message, null, seq));
    }
    return null;
  }

  // The links of the next stored record: '' when they name the record
  // before it and the one at its skip position, or when those are unknown
  async #linkProblem(run, record) {
    const genesis = await chainGenesis(this.#node);
    const prev = record.seq === 1 ? genesis : run.tip;
    if (prev !== '' && record.prev !== prev) return 'Not linked to the record';
    const position = skipOf(record.seq);
    if (position === 0) return record.skip === genesis ? '' : 'Wrong skip link';
    // A damaged record is reported where the replay passes it
    const skipped = await this.#readRecord(position, run.blocks).catch(
      (error) => {
        if (error?.code === 'ECORRUPT') return null;
        throw error;
      },
    );
    if (skipped === null) return '';
    const skip = await periodHash(skipped);
    return record.skip === skip ? '' : 'Wrong skip link';
  }

  // A period made again from the entries, against the next stored record
  // up to the newest one when the check started. Stored records of earlier
  // periods have no entries and are passed
  async #replayRecord(run, made) {
    const { report, head } = run;
    for (;;) {
      const seq = run.seq + 1;
      if (seq > head.seq) {
        report.add(periodProblem(made.start, 'Record is missing', null, seq));
        return;
      }
      const record = await this.#checkedRecord(run, seq, made.start);
      if (record !== null && record.start > made.start) {
        report.add(periodProblem(made.start, 'Record is missing', null, seq));
        return;
      }
      run.seq = seq;
      if (record === null) {
        run.tip = '';
        return;
      }
      const problem = await this.#linkProblem(run, record);
      if (problem !== '') report.add(recordProblem(record, problem));
      run.tip = await periodHash(record);
      if (record.start < made.start) {
        report.add(recordProblem(record, 'Record without entries'));
        continue;
      }
      const isSame =
        record.end === made.end &&
        record.root === made.root &&
        record.count === made.count;
      if (!isSame) {
        const reason = 'Record differs from the entries';
        report.add(recordProblem(record, reason));
      }
      return;
    }
  }

  // Stored records after the last period with entries have none, and the
  // last record passed is the newest one when the check started
  async #replayEnd(run) {
    const { head, report } = run;
    await this.#aboveHead(run);
    if (head === null) return;
    for (let seq = run.seq + 1; seq <= head.seq; seq++) {
      const record = await this.#checkedRecord(run, seq, -1);
      if (record === null) continue;
      report.add(recordProblem(record, 'Record without entries'));
    }
    if (run.seq === head.seq && run.tip !== '' && run.tip !== head.hash) {
      report.add(recordProblem(head, 'Newest record differs'));
    }
  }

  // Records above the newest one of the state, up to 16: an older state
  // was saved over them, as by another opening of the root. A close cut
  // off by a crash may leave the record of the period it closes
  async #aboveHead(run) {
    const state = this.#state;
    const isClosing = Object.hasOwn(state, 'closing');
    const first = (state.head?.seq ?? 0) + (isClosing ? 2 : 1);
    for (let seq = first; seq < first + MAX_OPENINGS; seq++) {
      const block = blockOf(seq);
      const records = await this.#recordBlock(block, run.blocks);
      const record = records[seq - block * BLOCK_ENTRIES - 1];
      if (record === undefined) return;
      const period = isPeriodRecord(record) ? record.start : -1;
      const reason = `Record ${seq} is above the head`;
      run.report.add(periodProblem(period, reason, null, seq));
    }
  }

  // A list joins the replay at its first period, in the order of leaves
  async #enter(index, previous, report) {
    const leaf = await this.#tree.leaf(index);
    const links = await openLinks(
      this.#files,
      listFolder(leaf.slot),
      this.#node,
    );
    if (links === null) throw damagedPeriods(`list of tree leaf ${index}`);
    const first = await links.at(1);
    const prev = await entryGenesis(links.list);
    const { slot } = leaf;
    const period = first.period;
    const cursor = { index, slot, seq: 1, period, last: 0, prev };
    const isOrdered =
      previous === null ||
      previous.period < period ||
      (previous.period === period && previous.slot < slot);
    if (!isOrdered) {
      report.add(periodProblem(period, 'Leaf order', links.list));
    }
    return cursor;
  }

  // Checks the entries of the list up to the end of `period`; the update
  // of its leaf, or null when it has no entry in the period
  async #advanceList(cursor, period, report) {
    const links = await openLinks(
      this.#files,
      listFolder(cursor.slot),
      this.#node,
    );
    if (links === null) {
      throw damagedPeriods(`list of tree leaf ${cursor.index}`);
    }
    const { list, head } = links;
    const genesis = await entryGenesis(list);
    let entry = null;
    cursor.period = Infinity;
    while (cursor.seq <= head.seq) {
      const current = await links.at(cursor.seq);
      if (current.period > period) {
        cursor.period = current.period;
        break;
      }
      const problem = await replayProblem(links, current, cursor, genesis);
      if (problem !== '') {
        const at = current.period;
        report.add(periodProblem(at, problem, list, current.seq));
      }
      entry = current;
      cursor.prev = current.hash;
      cursor.last = current.period;
      cursor.seq++;
    }
    if (entry === null) return null;
    const { index, slot } = cursor;
    return { index, slot, seq: entry.seq, hash: entry.hash };
  }

  // Every period is closed again over a scratch tree, one list at a time;
  // a heap orders the lists by the period of their next entry. A period's
  // leaves go into the tree once all its lists are read. False when the
  // budget ends first
  async #replay(run, budget) {
    const { heap, report } = run;
    for (;;) {
      if (run.period < 0) {
        const waiting = heap.length > 0 ? heap[0].period : Infinity;
        const joining = run.next === null ? Infinity : run.next.period;
        const period = Math.min(waiting, joining);
        if (period > run.limit) return true;
        if (budget.left <= 0 || run.signal?.aborted) return false;
        run.period = period;
      }
      const { period } = run;
      const isJoining = run.next !== null && run.next.period === period;
      const isWaiting = heap.length > 0 && heap[0].period === period;
      if (!isJoining && !isWaiting) {
        await this.#replayClose(run);
        continue;
      }
      if (budget.left <= 0 || run.signal?.aborted) return false;
      budget.left--;
      const cursor = isJoining ? await this.#join(run) : heapPop(heap);
      const update = await this.#advanceList(cursor, period, report);
      if (update !== null) {
        run.updates.push(update);
        run.touched.add(Math.floor(update.index / TREE_FAN));
      }
      if (cursor.period !== Infinity) heapPush(heap, cursor);
    }
  }

  async #join(run) {
    const cursor = run.next;
    run.joined++;
    const isLast = run.joined === run.size;
    run.next = isLast
      ? null
      : await this.#enter(run.joined, cursor, run.report);
    return cursor;
  }

  async #replayClose(run) {
    const { scratch, period, joined } = run;
    await scratch.setLeaves(run.updates);
    await scratch.propagate(run.touched, joined);
    const root = await scratch.root(joined);
    const end = period + PERIOD_MS;
    await this.#replayRecord(run, { start: period, end, root, count: joined });
    run.done = period;
    run.period = -1;
    run.updates = [];
    run.touched = new Set();
  }

  // Lists with entries in a closed period but without a leaf
  async #missingProblem(slot, links, run) {
    const size = this.#state.size;
    const index = await this.#tree.index(slot);
    if (index >= 0 && index < size) {
      if (run.seq === this.#state.head?.seq && run.tip === '') return null;
      return this.#pathProblem(slot, index, run.blocks);
    }
    const first = await links.at(1);
    if (first.period > run.limit) return null;
    const problem = 'List is missing from the periods';
    return periodProblem(first.period, problem, links.list);
  }

  // The leaf of a list and the stored pages above it lead to the root of
  // the newest record, as a proof does; a close stopped halfway has pages
  // ahead of that record
  async #pathProblem(slot, index, blocks) {
    const { size, head, closing } = this.#state;
    if (closing !== undefined || head === null) return null;
    const record = await this.#readRecord(head.seq, blocks);
    if (record === null) return null;
    const leaf = await this.#tree.leaf(index);
    const path = await this.#tree.path(index, size);
    const hash = await listLeaf(leaf.slot, leaf.hash);
    const { root } = record;
    const proof = { leaf: hash, index, size, path, root };
    if (leaf.slot === slot) {
      const isIncluded = await verifyInclusion(proof);
      if (isIncluded) return null;
    }
    return periodProblem(head.start, 'Leaf is not in the newest record');
  }

  // Every list folder in the order of names, from where a step stopped:
  // lists of other storages are copies and skipped
  async #findStray(run, budget) {
    const files = this.#files;
    if (run.changes >= 0) {
      const isDone = await this.#strayList(run, budget, false);
      if (!isDone) return;
    }
    for (; run.prefix < HEX.length; run.prefix++) {
      const items = await files.measure(`${ENTRIES_FOLDER}/${HEX[run.prefix]}`);
      const names = items
        .filter(({ name, kind }) => kind === 'folder' && isDigest(name))
        .map(({ name }) => name)
        .filter((name) => name > run.after)
        .sort();
      for (let j = 0; j < names.length; j++) {
        if (budget.left <= 0 || run.signal?.aborted) return;
        budget.left--;
        run.after = names[j];
        const isDone = await this.#strayList(run, budget, true);
        if (!isDone) return;
      }
      run.after = '';
    }
    run.phase = 'records';
  }

  // The list folder `run.after`, then a change list a page at a time from
  // `run.changes`, each entry one of the budget: false when the budget
  // ends inside it
  async #strayList(run, budget, isNew) {
    const { report } = run;
    try {
      const folder = listFolder(run.after);
      const links = await openLinks(this.#files, folder, this.#node);
      if (links === null) return true;
      const { list } = links;
      if (isNew) {
        const late = await futureProblem(links, stepOf(this.#trusted));
        if (late !== null) report.add(late);
        const missing = await this.#missingProblem(run.after, links, run);
        if (missing !== null) report.add(missing);
        if (list.entity !== CHANGE_ENTITY.name) return true;
        run.changes = 0;
      }
      const { changes } = this.#hooks;
      for (;;) {
        if (budget.left <= 0 || run.signal?.aborted) return false;
        const found = await changes.list(list, run.changes, budget.left);
        budget.left -= found.count;
        for (const { seq, id, reason } of found.problems) {
          report.add(periodProblem(-1, reason, list, seq, id));
        }
        if (found.after === null) break;
        run.changes = found.after;
      }
    } catch (error) {
      if (error?.code !== 'ECORRUPT') throw error;
      report.add(periodProblem(-1, error.message));
    }
    run.changes = -1;
    return true;
  }

  // Every stored record of a change list has its newest write there, from
  // the record where a step stopped; damage that stops the scan ends it
  async #checkRecords(run, budget) {
    const { report } = run;
    const { records } = this.#hooks.changes;
    while (budget.left > 0 && !run.signal?.aborted) {
      const found = await records(run.record, budget.left).catch((error) => {
        if (error?.code !== 'ECORRUPT') throw error;
        report.add(periodProblem(-1, error.message));
        return { problems: [], after: null, count: 0 };
      });
      budget.left -= found.count;
      for (const { scope, id, reason } of found.problems) {
        const list = { entity: CHANGE_ENTITY.name, scope };
        report.add(periodProblem(-1, reason, list, 0, id));
      }
      if (found.after === null) {
        run.phase = 'done';
        return;
      }
      run.record = found.after;
    }
  }
}

// permissions.js

const SELECTORS = ['scope', 'entity', 'namespace', 'prefix'];
const RIGHTS = ['read', 'write', 'delete'];
const RULE_KEYS = SELECTORS.concat(RIGHTS, ['ids', 'fields']);

const accessDenied = () => codedError('EACCESS', 'Globalstorage access denied');

// Metacom names the calling connection client on servers and peer on peers
const clientOf = (context) => context?.client ?? context?.peer ?? null;

const isGrantValue = (value) => {
  if (value === null) return true;
  const type = typeof value;
  if (type === 'number') return Number.isFinite(value);
  return type === 'string' || type === 'boolean';
};

const checkFields = (fields) => {
  if (!isPlainObject(fields)) return false;
  const keys = Object.keys(fields);
  for (let i = 0; i < keys.length; i++) {
    if (!isGrantValue(fields[keys[i]])) return false;
  }
  return true;
};

const checkRule = (rule) => {
  if (!isPlainObject(rule)) return false;
  const keys = Object.keys(rule);
  for (let i = 0; i < keys.length; i++) {
    if (!RULE_KEYS.includes(keys[i])) return false;
  }
  for (let i = 0; i < SELECTORS.length; i++) {
    const value = rule[SELECTORS[i]];
    if (value !== undefined && typeof value !== 'string') return false;
  }
  for (let i = 0; i < RIGHTS.length; i++) {
    const value = rule[RIGHTS[i]];
    if (value !== undefined && typeof value !== 'boolean') return false;
  }
  const { ids, fields, namespace } = rule;
  const isIds = Array.isArray(ids) && ids.every((id) => typeof id === 'string');
  if (ids !== undefined && !isIds) return false;
  if (fields !== undefined && !checkFields(fields)) return false;
  const isRecordRule = rule.scope !== undefined || rule.entity !== undefined;
  const isMixed =
    namespace !== undefined && (isRecordRule || fields !== undefined);
  return !isMixed;
};

// Sessions keep a private, checked copy of the caller's rules. A rule
// key outside the selectors and rights, such as the removed `sync`, fails
const copyPolicy = (rules) => {
  const policy = Array.isArray(rules) ? structuredClone(rules) : null;
  if (policy === null) throw new TypeError('Permission rules are required');
  if (policy.every(checkRule)) return policy;
  throw new TypeError('Unsupported or invalid permission rule');
};

const matchesRecord = (rule, resource) => {
  if (rule.namespace !== undefined) return false;
  if (rule.entity !== undefined && rule.entity !== resource.entity) {
    return false;
  }
  if (rule.scope !== undefined && rule.scope !== resource.scope) return false;
  if (rule.ids !== undefined && !rule.ids.includes(resource.id)) return false;
  return rule.prefix === undefined || resource.id.startsWith(rule.prefix);
};

const matchesBinary = (rule, resource) => {
  const isRecordRule = rule.entity !== undefined || rule.scope !== undefined;
  if (isRecordRule || rule.fields !== undefined) return false;
  const { namespace } = resource;
  if (rule.namespace !== undefined && rule.namespace !== namespace) {
    return false;
  }
  const id = binaryIdentity(resource);
  if (id === null || (rule.ids !== undefined && !rule.ids.includes(id))) {
    return false;
  }
  return rule.prefix === undefined || id.startsWith(rule.prefix);
};

const matchesFields = (fields, data) => {
  if (!isPlainObject(data)) return false;
  const keys = Object.keys(fields);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    if (!Object.hasOwn(data, key) || data[key] !== fields[key]) return false;
  }
  return true;
};

const grantsRight = (rule, operation) => rule[operation] === true;

// The caller names the category: a resource's own fields never select it
const recordAllows = (rule, operation, resource, data) => {
  if (!grantsRight(rule, operation)) return false;
  if (!matchesRecord(rule, resource)) return false;
  if (rule.fields === undefined) return true;
  return data !== undefined && matchesFields(rule.fields, data);
};

const binaryAllows = (rule, operation, ref) =>
  grantsRight(rule, operation) && matchesBinary(rule, ref);

const anyRule = (rules, allows, operation, resource, data) => {
  for (let i = 0; i < rules.length; i++) {
    if (allows(rules[i], operation, resource, data)) return true;
  }
  return false;
};

// The application attests which replica holds a grant (D11.3); the label
// grants nothing and is never read from a message
const replicaOf = (options) => {
  const { replica } = options;
  if (replica === undefined) return null;
  if (!isReplicaLabel(replica)) throw new TypeError('Invalid replica');
  return replica;
};

// A grant that requires an upload of its own keeps the drafts of its
// transfers by namespace, identity and size, so they are its own
const uploadsOf = (options) => {
  const { requireUpload } = options;
  if (requireUpload === undefined || requireUpload === false) return null;
  if (requireUpload === true) return new Map();
  throw new TypeError('Invalid upload option');
};

class GrantSession {
  token = '';
  replica = null;
  client = null;
  cipher = null;
  rules = [];
  uploads = null;
  controller = new AbortController();
  release = null;

  constructor(token, rules, options) {
    this.token = token;
    this.replica = replicaOf(options);
    this.uploads = uploadsOf(options);
    this.rules = rules;
    this.validate = options.validate;
    this.filter = options.filter;
    this.resource = options.resource;
    this.verifyBinary = options.verifyBinary;
    this.publishedBinary = options.publishedBinary;
    this.client = options.client ?? null;
    this.cipher = options.cipher ?? null;
  }
}

const createAccess = (session) => {
  const { signal } = session.controller;
  const { rules } = session;
  const permit = (operation, resource, data) => {
    if (signal.aborted) return false;
    return anyRule(rules, recordAllows, operation, resource, data);
  };
  // Whether some rule grants the right on the record for some data: a check
  // that needs no data, never stricter than permit
  const mayPermit = (operation, resource) => {
    if (signal.aborted) return false;
    for (let i = 0; i < rules.length; i++) {
      const rule = rules[i];
      if (grantsRight(rule, operation) && matchesRecord(rule, resource)) {
        return true;
      }
    }
    return false;
  };
  const permitBinary = (operation, ref) => {
    if (signal.aborted) return false;
    return anyRule(rules, binaryAllows, operation, ref, undefined);
  };
  // Content grants release only the checked current snapshot; ancestry and
  // historical deltas need an identity grant
  const allowHistory = (resource) =>
    !session.filter && permit('read', resource, undefined);
  const needsData =
    Boolean(session.filter) ||
    rules.some((rule) => rule.read && rule.fields !== undefined);
  const assert = (operation, resource, data) => {
    if (!permit(operation, resource, data)) throw accessDenied();
  };
  const token = session.token;
  const cipher = session.cipher;
  const canRead = async (meta, data) => {
    if (!permit('read', meta, data)) return false;
    const allowed = session.filter ? await session.filter(meta, data) : true;
    return allowed === true && !signal.aborted;
  };
  const validate = async (meta, data, previous) => {
    if (session.validate) {
      const ok = await session.validate(meta, data, previous);
      if (ok !== true) throw accessDenied();
    }
    signal.throwIfAborted();
  };
  const binary = async (operation, ref) => {
    if (!isSegment(ref?.namespace)) throw accessDenied();
    if (!permitBinary(operation, ref)) throw accessDenied();
    if (session.resource) {
      const ok = await session.resource(operation, ref);
      if (ok !== true) throw accessDenied();
    }
    signal.throwIfAborted();
  };
  return {
    token,
    replica: session.replica,
    signal,
    cipher,
    permit,
    mayPermit,
    canRead,
    hasReadFilter: !!session.filter,
    hasValidator: !!session.validate,
    allowHistory,
    needsData,
    assert,
    validate,
    binary,
    verifyBinary: session.verifyBinary,
    publishedBinary: session.publishedBinary,
    uploads: session.uploads,
  };
};

class Permissions {
  #sessions = new Map();
  #clients = new WeakMap();

  #watch(client) {
    if (typeof client?.on !== 'function') return;
    const watched = this.#clients.get(client);
    if (watched) {
      watched.count++;
      return;
    }
    const close = () => this.revokeClient(client);
    try {
      client.on('close', close);
    } catch (error) {
      // Metacom's emitter can add the listener before it rejects the call.
      client.off?.('close', close);
      throw error;
    }
    this.#clients.set(client, { count: 1, close });
  }

  #unwatch(client) {
    const watched = this.#clients.get(client);
    if (!watched || --watched.count > 0 || !client.off) return;
    this.#clients.delete(client);
    client.off('close', watched.close);
  }

  grant(rules, options = {}) {
    if (rules?.length === 0) {
      throw new TypeError('Permission rules are required');
    }
    const policy = copyPolicy(rules);
    options.signal?.throwIfAborted();
    const token = crypto.randomUUID() + crypto.randomUUID();
    const session = new GrantSession(token, policy, options);
    this.#watch(session.client);
    this.#sessions.set(token, session);
    const { signal } = options;
    if (signal) {
      const revoke = () => this.revoke(token);
      signal.addEventListener('abort', revoke, { once: true });
      session.release = () => signal.removeEventListener('abort', revoke);
    }
    return token;
  }

  revoke(token) {
    const session = this.#sessions.get(token);
    if (!session) return false;
    this.#sessions.delete(token);
    if (session.release) session.release();
    this.#unwatch(session.client);
    session.controller.abort(accessDenied());
    return true;
  }

  revokeClient(client) {
    let count = 0;
    for (const session of this.#sessions.values()) {
      if (session.client === client && this.revoke(session.token)) count++;
    }
    return count;
  }

  use(token, context) {
    const session = this.#sessions.get(token);
    const client = clientOf(context);
    if (!session || client === null) throw accessDenied();
    if (session.client !== null && session.client !== client) {
      throw accessDenied();
    }
    if (session.client === null) {
      this.#watch(client);
      session.client = client;
    }
    return createAccess(session);
  }

  // Local access object for a direct peer attached without a token exchange
  static local(rules, options = {}) {
    options.signal?.throwIfAborted();
    const policy = copyPolicy(rules);
    const session = new GrantSession('', policy, options);
    if (options.signal) {
      // Capture only the controller: a long-lived signal must not pin rules
      const { controller } = session;
      const abort = () => controller.abort(accessDenied());
      options.signal.addEventListener('abort', abort, { once: true });
    }
    return createAccess(session);
  }
}

// editing.js

const EDITS_FOLDER = 'edits';
const EDITS_LOCK = 'edits';
const EDIT_FORMAT = 1;
const EDIT_DURATION = 600000;
const EDIT_MAX_DURATION = 3600000;
const EDIT_LOCAL_LIMIT = 1024;
const EDIT_REPLICA_LIMIT = 64;
const EDIT_REMOTE_LIMIT = 4096;
const EDIT_BASE_LIMIT = 16;
const EDIT_LIST_IDS = 64;
const EDIT_LIST_ENTRIES = 64;
const EDIT_KNOWN_LIMIT = 1024;
const EDIT_SCOPE_LENGTH = 1024;
const EDIT_ENTITY_NAME = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const EDIT_ORIGINS = ['local', 'remote'];
// `local`: a `local` collection, never sent; `pending`: the uplink has not
// acknowledged the current base and expiry; `released`: released here, the
// uplink release is still to be sent
const EDIT_REMOTE_STATES = ['local', 'pending', 'acknowledged', 'released'];
const EDIT_ENTRY_KEYS = [
  'format',
  'session',
  'origin',
  'id',
  'entity',
  'scope',
  'replica',
  'base',
  'started',
  'expires',
  'duration',
  'reserve',
  'remote',
];
const EDIT_REGISTRATION_KEYS = [
  'session',
  'replica',
  'started',
  'expires',
  'reserve',
];
const EDIT_REQUEST_KEYS = {
  register: [
    'op',
    'session',
    'id',
    'entity',
    'scope',
    'base',
    'duration',
    'reserve',
  ],
  renew: ['op', 'session', 'duration'],
  release: ['op', 'session'],
  list: ['op', 'ids'],
};

// Errors of a session or a base that is gone: a view opens its session
// again after one
const goneErrors = new WeakSet();

const goneError = (error) => {
  goneErrors.add(error);
  return error;
};

const isGoneError = (error) => goneErrors.has(error);

const unknownEditSession = () =>
  goneError(new TypeError('Unknown edit session'));

const editLimitError = () =>
  codedError('ELIMIT', 'Edit registration limit reached');

const editNotFound = () => codedError('ENOTFOUND', 'Edit session not found');

const invalidEditing = () => codedError('EPROTOCOL', 'Invalid editing request');

const editBaseUnavailable = () =>
  goneError(codedError('ECONFLICT', 'Edit base is no longer available'));

const isEditDuration = (value) =>
  Number.isSafeInteger(value) && value > 0 && value <= EDIT_MAX_DURATION;

const isEditEntity = (value) =>
  typeof value === 'string' && EDIT_ENTITY_NAME.test(value);

const isEditScope = (value) =>
  typeof value === 'string' &&
  value.length <= EDIT_SCOPE_LENGTH &&
  isJson(value);

// Revision hashes or version ids for versions, null for a mutable record
const isEditBase = (base) =>
  base === null || isSortedDigests(base, EDIT_BASE_LIMIT);

const checkEditDuration = (duration) => {
  if (isEditDuration(duration)) return duration;
  throw new RangeError('Invalid edit duration');
};

const isEditEntry = (entry) => {
  if (!hasExactKeys(entry, EDIT_ENTRY_KEYS)) return false;
  const isShaped =
    entry.format === EDIT_FORMAT &&
    isUuid(entry.session) &&
    EDIT_ORIGINS.includes(entry.origin) &&
    isRecordId(entry.id) &&
    isEditEntity(entry.entity) &&
    isEditScope(entry.scope) &&
    isReplicaLabel(entry.replica);
  if (!isShaped || !isEditBase(entry.base)) return false;
  const isTimed =
    isNatural(entry.started) &&
    isNatural(entry.expires) &&
    isEditDuration(entry.duration);
  const isRemote = entry.origin === 'remote';
  const remoteState = isRemote
    ? entry.remote === 'acknowledged'
    : EDIT_REMOTE_STATES.includes(entry.remote);
  return isTimed && typeof entry.reserve === 'boolean' && remoteState;
};

const isWireRegistration = (item) =>
  hasExactKeys(item, EDIT_REGISTRATION_KEYS) &&
  isUuid(item.session) &&
  isReplicaLabel(item.replica) &&
  isNatural(item.started) &&
  isNatural(item.expires) &&
  typeof item.reserve === 'boolean';

const wireRegistration = (entry) => ({
  session: entry.session,
  replica: entry.replica,
  started: entry.started,
  expires: entry.expires,
  reserve: entry.reserve,
});

const parseRegistrations = (list) => {
  const isList = Array.isArray(list) && list.length <= EDIT_LIST_ENTRIES;
  if (!isList || !list.every(isWireRegistration)) throw invalidEditing();
  return list.map(wireRegistration);
};

const parseRegisterReply = (reply) => {
  const isReply =
    hasExactKeys(reply, ['expires', 'others']) && isNatural(reply.expires);
  if (!isReply) throw invalidEditing();
  return parseRegistrations(reply.others);
};

const parseListReply = (reply, ids) => {
  if (!isPlainObject(reply)) throw invalidEditing();
  const result = new Map();
  const keys = Object.keys(reply);
  for (let i = 0; i < keys.length; i++) {
    const id = keys[i];
    if (!ids.includes(id)) throw invalidEditing();
    result.set(id, parseRegistrations(reply[id]));
  }
  return result;
};

const viewRegistration = (entry, origin) => ({
  ...wireRegistration(entry),
  origin,
});

// Reservations first, then the oldest: a capped reply keeps the warnings
const byReservation = (a, b) =>
  Number(b.reserve) - Number(a.reserve) ||
  a.started - b.started ||
  (a.session < b.session ? -1 : Number(a.session > b.session));

const freezeEntry = (entry) => {
  const base = entry.base === null ? null : Object.freeze(entry.base.slice());
  return Object.freeze({ ...entry, base });
};

const editResource = (entry) => ({
  id: entry.id,
  entity: entry.entity,
  scope: entry.scope,
});

const isLiveEntry = (entry, now) =>
  entry.expires > now && entry.remote !== 'released';

// Expiry ends every registration, local or remote, whichever process
// opened it: a closed tab or a crash leaves nothing behind for good
const isPurgeable = (entry, now) => entry.expires <= now;

const checkRequest = (request) => {
  const op = request?.op;
  const isKnown =
    typeof op === 'string' && Object.hasOwn(EDIT_REQUEST_KEYS, op);
  if (!isKnown || !hasExactKeys(request, EDIT_REQUEST_KEYS[op])) {
    throw invalidEditing();
  }
  const hasSession = op === 'list' || isUuid(request.session);
  const needsDuration = op === 'register' || op === 'renew';
  const { duration } = request;
  const isDuration = Number.isSafeInteger(duration) && duration > 0;
  if (!hasSession || (needsDuration && !isDuration)) throw invalidEditing();
};

const checkRegisterRequest = (request) => {
  const isTarget =
    isRecordId(request.id) &&
    isEditEntity(request.entity) &&
    isEditScope(request.scope) &&
    isEditBase(request.base);
  if (!isTarget || typeof request.reserve !== 'boolean') {
    throw invalidEditing();
  }
};

const checkListRequest = ({ ids }) => {
  const isList =
    Array.isArray(ids) &&
    ids.length > 0 &&
    ids.length <= EDIT_LIST_IDS &&
    ids.every(isRecordId);
  if (!isList) throw invalidEditing();
};

// Fail closed: a check allows only with exactly `true`
const isAllowed = async (check, resource) => {
  const allowed = await check(resource);
  return allowed === true;
};

const readableEntries = async (entries, peer) => {
  const visible = [];
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (await isAllowed(peer.canRead, editResource(entry))) {
      visible.push(entry);
    }
  }
  return visible.toSorted(byReservation).slice(0, EDIT_LIST_ENTRIES);
};

const matchesBaseKind = (base, target) => {
  if (target.strategy === 'versioned') return base !== null;
  return target.strategy === 'mutable' && base === null;
};

const registerOperation = async (registry, request, peer) => {
  checkRegisterRequest(request);
  const resource = editResource(request);
  const canWrite = await isAllowed(peer.canWrite, resource);
  if (!canWrite) throw accessDenied();
  const target = await peer.describe(resource);
  if (!target || target.local !== false) throw accessDenied();
  if (!matchesBaseKind(request.base, target)) throw invalidEditing();
  const entry = await registry.registerRemote(peer.replica, request);
  const others = registry.registrations(request.id, request.session);
  const visible = await readableEntries(others, peer);
  return { expires: entry.expires, others: visible.map(wireRegistration) };
};

const renewOperation = async (registry, request, peer) => {
  const entry = registry.remoteEntry(peer.replica, request.session);
  const canWrite = await isAllowed(peer.canWrite, editResource(entry));
  if (!canWrite) throw accessDenied();
  const renewed = await registry.renewRemote(peer.replica, request);
  return { expires: renewed.expires };
};

const releaseOperation = (registry, request, peer) =>
  registry.releaseRemote(peer.replica, request.session);

const listOperation = async (registry, request, peer) => {
  checkListRequest(request);
  const reply = Object.create(null);
  const ids = Array.from(new Set(request.ids));
  for (let i = 0; i < ids.length; i++) {
    const id = ids[i];
    const entries = registry.registrations(id, '');
    const visible = await readableEntries(entries, peer);
    if (visible.length > 0) reply[id] = visible.map(wireRegistration);
  }
  return reply;
};

const EDITING_OPERATIONS = {
  register: registerOperation,
  renew: renewOperation,
  release: releaseOperation,
  list: listOperation,
};

// Serves one decoded `editing` route request. `peer` carries the attested
// replica of the grant and its checks: `canWrite` and `canRead` on
// `{ id, entity, scope }`, and `describe` resolving that target to
// `{ strategy, local }`, or null when it does not exist as named
const editingRoute = async (registry, request, peer) => {
  if (!isReplicaLabel(peer?.replica)) throw accessDenied();
  checkRequest(request);
  const operation = EDITING_OPERATIONS[request.op];
  return operation(registry, request, peer);
};

// The parents of a write made with an edit session: its stored base, or
// ECONFLICT when any of it is gone, so the caller keeps its draft
const editParents = async (registry, session, id, isStored) => {
  const { base } = registry.own(session, id);
  if (base === null) return null;
  for (let i = 0; i < base.length; i++) {
    const stored = await isStored(base[i]);
    if (stored !== true) throw editBaseUnavailable();
  }
  return base;
};

class EditSession {
  #registry = null;
  #session = '';
  #last = null;

  constructor(registry, entry) {
    this.#registry = registry;
    this.#session = entry.session;
    this.#last = entry;
  }

  #entry() {
    const entry = this.#registry.sessionOf(this.#session);
    if (entry) this.#last = entry;
    return entry ?? this.#last;
  }

  get session() {
    return this.#session;
  }

  get id() {
    return this.#last.id;
  }

  get entity() {
    return this.#last.entity;
  }

  get scope() {
    return this.#last.scope;
  }

  get base() {
    const { base } = this.#entry();
    return base === null ? null : base.slice();
  }

  get started() {
    return this.#last.started;
  }

  get expires() {
    return this.#entry().expires;
  }

  get reserve() {
    return this.#last.reserve;
  }

  get remote() {
    const entry = this.#registry.sessionOf(this.#session);
    return entry ? entry.remote : 'released';
  }

  get others() {
    const all = this.#registry.editing(this.#last.id);
    return all.filter((item) => item.session !== this.#session);
  }

  renew(options = {}) {
    return this.#registry.renew(this.#session, options);
  }

  release() {
    return this.#registry.release(this.#session);
  }
}

// Advisory edit registrations: this replica's sessions (`origin: 'local'`),
// those that clients registered here (`origin: 'remote'`), both kept in
// `edits/`, and what the uplink reported (in memory). Nothing here refuses
// or delays a write: write paths reach only their own session through
// `own`, and retention only reads `bases`.
//
// Lock: `files.lock('edits')`, local to this context, held only around a
// memory update and at most one file operation: a purge takes it once per
// file it removes. It is never held across a remote call, and never taken
// before the records lock, so callers holding `records` may enter it
class EditRegistry {
  #files = null;
  #replica = '';
  #now = null;
  #changed = null;
  #entries = new Map();
  #records = new Map();
  #replicas = new Map();
  #remote = 0;
  #known = new Map();
  #attempted = new Set();
  #send = null;
  #onError = null;
  // The file removals a full table started, which a purge waits for
  #removals = Promise.resolve();
  // The uplink sends of each session: the one running and the one waiting
  // for it, which every later request joins
  #sending = new Map();

  constructor(files, options = {}) {
    if (!isReplicaLabel(options.replica)) {
      throw new TypeError('Invalid replica');
    }
    this.#files = files;
    this.#replica = options.replica;
    this.#now = options.now ?? Date.now;
    this.#changed = options.changed ?? null;
    this.#onError = options.onError ?? null;
  }

  get replica() {
    return this.#replica;
  }

  get size() {
    return this.#entries.size;
  }

  get #local() {
    return this.#entries.size - this.#remote;
  }

  // A damaged file never fails the storage: it is removed and returned as
  // an ECORRUPT error, as damaged progress files are. Its session is lost,
  // which costs only the base it kept and its notice to others
  async load() {
    const names = await this.#files.list(EDITS_FOLDER);
    const now = this.#now();
    const problems = [];
    for (let i = 0; i < names.length; i++) {
      const name = names[i];
      const session = jsonStem(name);
      if (session === '') continue;
      const entry = await readJsonOrNull(this.#files, EDITS_FOLDER, name);
      if (!isEditEntry(entry) || entry.session !== session) {
        const message = `Edit registration is malformed: ${name}`;
        problems.push(codedError('ECORRUPT', message));
        await this.#files.remove(EDITS_FOLDER, name);
        continue;
      }
      if (isPurgeable(entry, now)) {
        await this.#files.remove(EDITS_FOLDER, name);
        continue;
      }
      // A send before the restart may have reached the uplink
      if (entry.remote !== 'local') this.#attempted.add(session);
      this.#add(freezeEntry(entry));
    }
    return problems;
  }

  #locked(task) {
    return this.#files.lock(EDITS_LOCK, 'exclusive', task);
  }

  #add(entry) {
    this.#entries.set(entry.session, entry);
    nestedSet(this.#records, entry.id).add(entry.session);
    if (entry.origin === 'local') return;
    this.#remote++;
    const count = this.#replicas.get(entry.replica) ?? 0;
    this.#replicas.set(entry.replica, count + 1);
  }

  #drop(entry) {
    this.#entries.delete(entry.session);
    const sessions = this.#records.get(entry.id);
    sessions.delete(entry.session);
    if (sessions.size === 0) this.#records.delete(entry.id);
    if (entry.origin === 'local') return;
    this.#remote--;
    const count = this.#replicas.get(entry.replica) - 1;
    if (count === 0) this.#replicas.delete(entry.replica);
    else this.#replicas.set(entry.replica, count);
  }

  // Entries are frozen and replaced, never changed: memory follows the file
  async #store(entry) {
    await this.#write(entry);
    return this.#put(entry);
  }

  #write(entry) {
    const name = `${entry.session}.json`;
    return writeJsonState(this.#files, EDITS_FOLDER, name, entry);
  }

  #put(entry) {
    const previous = this.#entries.get(entry.session);
    if (previous) this.#drop(previous);
    const stored = freezeEntry(entry);
    this.#add(stored);
    return stored;
  }

  async #erase(entry) {
    await this.#files.remove(EDITS_FOLDER, `${entry.session}.json`);
    this.#drop(entry);
    this.#attempted.delete(entry.session);
  }

  // Memory only, under the lock: the files go later by `#removeFiles`
  #dropExpired() {
    const now = this.#now();
    const dropped = [];
    for (const entry of this.#entries.values()) {
      if (!isPurgeable(entry, now)) continue;
      this.#drop(entry);
      this.#attempted.delete(entry.session);
      dropped.push(entry.session);
    }
    for (const entry of this.#known) {
      const live = entry[1].filter((item) => item.expires > now);
      if (live.length === 0) this.#known.delete(entry[0]);
      else this.#known.set(entry[0], live);
    }
    return dropped;
  }

  // One file at a time, each in its own short hold of the lock: there the
  // session is checked to be gone still, so a removal never takes the file
  // of a session stored again. A failed removal is reported; the file
  // left behind expired, and the next load drops it
  async #removeFiles(sessions) {
    for (let i = 0; i < sessions.length; i++) {
      const session = sessions[i];
      try {
        await this.#locked(async () => {
          if (this.#entries.has(session)) return;
          await this.#files.remove(EDITS_FOLDER, `${session}.json`);
        });
      } catch (error) {
        this.#report(error);
      }
    }
  }

  #report(error) {
    if (!this.#onError) return;
    try {
      this.#onError(error);
    } catch (failure) {
      throwLater(failure);
    }
  }

  // A purge that a full table needs removes its files in the background
  #purgeLater() {
    const dropped = this.#dropExpired();
    if (dropped.length === 0) return;
    const removals = this.#removals.then(() => this.#removeFiles(dropped));
    this.#removals = removals;
  }

  #notify(entry) {
    if (!this.#changed) return;
    try {
      this.#changed(editResource(entry));
    } catch (error) {
      throwLater(error);
    }
  }

  sessionOf(session) {
    const entry = typeof session === 'string' && this.#entries.get(session);
    const isOwn = entry && entry.origin === 'local';
    return isOwn && entry.remote !== 'released' ? entry : null;
  }

  // This replica's own unreleased session of the record, also expired
  // until a purge drops it. The only registry call a write path makes
  own(session, id) {
    const entry = this.sessionOf(session);
    if (!entry || entry.id !== id) throw unknownEditSession();
    const base = entry.base === null ? null : entry.base.slice();
    return { id, entity: entry.entity, scope: entry.scope, base };
  }

  // Bases that retention keeps: unexpired local and remote registrations
  bases(id) {
    const sessions = this.#records.get(id);
    if (!sessions) return [];
    const now = this.#now();
    const found = new Set();
    for (const session of sessions) {
      const entry = this.#entries.get(session);
      if (!isLiveEntry(entry, now) || entry.base === null) continue;
      for (let i = 0; i < entry.base.length; i++) found.add(entry.base[i]);
    }
    return Array.from(found).sort();
  }

  // Unexpired registrations stored here, except one session
  registrations(id, except) {
    const sessions = this.#records.get(id);
    if (!sessions) return [];
    const now = this.#now();
    const result = [];
    for (const session of sessions) {
      const entry = this.#entries.get(session);
      if (session !== except && isLiveEntry(entry, now)) result.push(entry);
    }
    return result;
  }

  // The record of this replica's unreleased session of `id`, or null: the
  // uplink session refreshes only the registrations of records edited here
  localTarget(id) {
    const sessions = this.#records.get(id);
    if (!sessions) return null;
    for (const session of sessions) {
      const entry = this.sessionOf(session);
      if (entry) return editResource(entry);
    }
    return null;
  }

  // Every known registration of the record: stored here and reported by
  // the uplink, unexpired
  editing(id) {
    const now = this.#now();
    const stored = this.registrations(id, '');
    const result = stored.map((entry) => viewRegistration(entry, entry.origin));
    const seen = new Set(stored.map((entry) => entry.session));
    const known = this.#known.get(id) ?? [];
    for (let i = 0; i < known.length; i++) {
      const item = known[i];
      const isShown = seen.has(item.session) || item.expires <= now;
      if (!isShown) result.push(viewRegistration(item, 'uplink'));
    }
    return result.toSorted(byReservation);
  }

  remember(id, registrations) {
    const now = this.#now();
    const live = registrations.filter((item) => item.expires > now);
    this.#known.delete(id);
    if (live.length === 0) return;
    trimOldest(this.#known, EDIT_KNOWN_LIMIT - 1);
    this.#known.set(id, live);
  }

  attach(send) {
    if (typeof send !== 'function') throw new TypeError('Invalid edit send');
    this.#send = send;
    return () => {
      if (this.#send === send) this.#send = null;
    };
  }

  async open(target, options = {}) {
    const { id, entity, scope, base, local } = target;
    const duration = checkEditDuration(options.duration ?? EDIT_DURATION);
    const reserve = options.reserve ?? false;
    const isTarget =
      isRecordId(id) &&
      isEditEntity(entity) &&
      isEditScope(scope) &&
      isEditBase(base) &&
      typeof local === 'boolean';
    if (!isTarget) throw new TypeError('Invalid edit target');
    if (typeof reserve !== 'boolean') throw new TypeError('Invalid reserve');
    options.signal?.throwIfAborted();
    const entry = await this.#locked(async () => {
      if (this.#local >= EDIT_LOCAL_LIMIT) this.#purgeLater();
      if (this.#local >= EDIT_LOCAL_LIMIT) throw editLimitError();
      const now = this.#now();
      return this.#store({
        format: EDIT_FORMAT,
        session: createUuid(),
        origin: 'local',
        id,
        entity,
        scope,
        replica: this.#replica,
        base: base === null ? null : base.slice(),
        started: now,
        expires: now + duration,
        duration,
        reserve,
        remote: local ? 'local' : 'pending',
      });
    });
    this.#notify(entry);
    if (entry.remote === 'pending') this.#queue(entry.session, 'register');
    return new EditSession(this, entry);
  }

  // A session's sends go to the uplink strictly in order, each after the
  // previous one settled: a release never overtakes its registration and
  // leaves it behind there. At most one send runs and one waits: requests
  // made meanwhile join the waiting one, which reads the session when it
  // runs. Only `flush` waits: opening, renewing and releasing a session
  // never wait on the network
  #queue(session, kind, signal = null) {
    let sends = this.#sending.get(session);
    if (!sends) {
      sends = { running: null, waiting: null };
      this.#sending.set(session, sends);
    }
    const joined = sends.waiting;
    if (joined) {
      joined.kinds.add(kind);
      // A send that more than one signal asked for runs to its end
      if (joined.signal !== signal) joined.signal = null;
      return untilAborted(joined.done, signal);
    }
    const waiting = { kinds: new Set([kind]), signal, done: null };
    const previous = sends.running ?? Promise.resolve();
    waiting.done = previous.then(() => {
      sends.waiting = null;
      sends.running = waiting.done;
      return this.#sendNow(session, waiting.kinds, waiting.signal);
    });
    sends.waiting = waiting;
    const settle = () => {
      if (sends.running === waiting.done) sends.running = null;
      const isIdle = !sends.running && !sends.waiting;
      if (isIdle && this.#sending.get(session) === sends) {
        this.#sending.delete(session);
      }
    };
    waiting.done.then(settle, settle);
    return untilAborted(waiting.done, signal);
  }

  // Each send reads the session as it is when its turn comes: a released
  // one is released there, a pending one registered, or renewed when only
  // renewals asked for it
  async #sendNow(session, kinds, signal) {
    const entry = this.#entries.get(session);
    if (entry?.remote === 'released') {
      await this.#sendRelease(entry, signal);
      return;
    }
    if (entry?.origin !== 'local' || entry.remote !== 'pending') return;
    const isRenewal = !kinds.has('register');
    if (isRenewal) await this.#renewRemote(entry, signal);
    else await this.#register(entry, signal);
  }

  // Sends the current base and expiry; a failure leaves the session pending
  async #register(entry, signal) {
    const send = this.#send;
    const remaining = entry.expires - this.#now();
    if (!send || remaining <= 0) return;
    this.#attempted.add(entry.session);
    const request = {
      op: 'register',
      session: entry.session,
      id: entry.id,
      entity: entry.entity,
      scope: entry.scope,
      base: entry.base,
      duration: Math.min(remaining, EDIT_MAX_DURATION),
      reserve: entry.reserve,
    };
    try {
      const reply = await untilAborted(send(request, { signal }), signal);
      const others = parseRegisterReply(reply);
      const isCurrent = await this.#acknowledge(entry);
      if (isCurrent) this.remember(entry.id, others);
    } catch {
      // ignore: the session stays pending until the next flush
    }
  }

  #acknowledge(sent) {
    return this.#locked(async () => {
      const entry = this.#entries.get(sent.session);
      const isSame =
        entry?.remote === 'pending' &&
        entry.expires === sent.expires &&
        entry.reserve === sent.reserve &&
        sameJson(entry.base, sent.base);
      if (!isSame) return false;
      await this.#store({ ...entry, remote: 'acknowledged' });
      return true;
    });
  }

  // Resolves with the session before and after the change
  #update(session, change) {
    return this.#locked(async () => {
      const previous = this.sessionOf(session);
      if (!previous) throw unknownEditSession();
      const next = change(previous, this.#now());
      const entry = await this.#store({ ...previous, ...next });
      return { previous, entry };
    });
  }

  async renew(session, options = {}) {
    const requested = options.duration;
    if (requested !== undefined) checkEditDuration(requested);
    const { previous, entry } = await this.#update(session, (current, now) => {
      const duration = requested ?? current.duration;
      const remote = current.remote === 'local' ? 'local' : 'pending';
      return { expires: now + duration, duration, remote };
    });
    this.#notify(entry);
    if (entry.remote === 'local') return entry.expires;
    const kind = previous.remote === 'acknowledged' ? 'renew' : 'register';
    this.#queue(session, kind);
    return entry.expires;
  }

  // An uplink that no longer knows the session gets it registered again
  async #renewRemote(entry, signal) {
    const send = this.#send;
    if (!send) return;
    const { session, duration } = entry;
    const request = { op: 'renew', session, duration };
    try {
      const reply = await untilAborted(send(request, { signal }), signal);
      const isReply =
        hasExactKeys(reply, ['expires']) && isNatural(reply.expires);
      if (isReply) await this.#acknowledge(entry);
    } catch (error) {
      if (error?.code === 'ENOTFOUND') await this.#register(entry, signal);
    }
  }

  // After a write with the session: its base moves to the new head and it
  // renews. May run under the records lock, so the uplink is told later.
  // Memory moves with the commit even when the file write fails, which
  // rejects after the session advanced: the next write takes the new base
  async advance(session, id, base) {
    if (!isEditBase(base)) throw new TypeError('Invalid edit base');
    let failure = null;
    const entry = await this.#locked(async () => {
      const current = this.sessionOf(session);
      if (!current || current.id !== id) throw unknownEditSession();
      const isLocal = current.remote === 'local';
      const advanced = this.#put({
        ...current,
        base: base === null ? null : base.slice(),
        expires: this.#now() + current.duration,
        remote: isLocal ? 'local' : 'pending',
      });
      try {
        await this.#write(advanced);
      } catch (error) {
        failure = error;
      }
      return advanced;
    });
    this.#notify(entry);
    if (entry.remote === 'pending') this.#queue(session, 'register');
    if (failure) throw failure;
    return entry;
  }

  // After a restart: the publication frontier names the base that its
  // committed write moved the session to, which a crash before the session
  // file kept from it. Resolves with whether the session changed
  settle(session, id, base) {
    if (!isEditBase(base)) throw new TypeError('Invalid edit base');
    return this.#locked(async () => {
      const current = this.sessionOf(session);
      const isBehind = current?.id === id && !sameJson(current.base, base);
      if (!isBehind) return false;
      const isLocal = current.remote === 'local';
      const remote = isLocal ? 'local' : 'pending';
      await this.#store({ ...current, base: base.slice(), remote });
      return true;
    });
  }

  async release(session) {
    const released = await this.#locked(async () => {
      const entry = this.sessionOf(session);
      if (!entry) return null;
      const isSent = this.#attempted.has(session);
      if (entry.remote === 'local' || !isSent) {
        await this.#erase(entry);
        return entry;
      }
      return this.#store({ ...entry, remote: 'released' });
    });
    if (!released) return false;
    this.#notify(released);
    if (released.remote === 'released') this.#queue(session, 'release');
    return true;
  }

  async #sendRelease(entry, signal) {
    const send = this.#send;
    if (!send) return;
    const request = { op: 'release', session: entry.session };
    try {
      await untilAborted(send(request, { signal }), signal);
      await this.#locked(async () => {
        const current = this.#entries.get(entry.session);
        if (current?.remote === 'released') await this.#erase(current);
      });
    } catch {
      // ignore: the release is sent again at the next flush
    }
  }

  // Sends what the uplink has not acknowledged: pending registrations and
  // renewals as `register`, and releases
  async flush(signal) {
    const entries = Array.from(this.#entries.values());
    for (let i = 0; i < entries.length; i++) {
      signal?.throwIfAborted();
      const entry = this.#entries.get(entries[i].session);
      if (entry?.remote === 'pending') {
        await this.#queue(entry.session, 'register', signal);
      }
      if (entry?.remote === 'released') {
        await this.#queue(entry.session, 'release', signal);
      }
    }
  }

  // Asks the uplink for the registrations of these records
  async refresh(ids, signal) {
    const send = this.#send;
    if (!send) throw codedError('ENOTCONN', 'No uplink for edit sessions');
    const request = { op: 'list', ids: Array.from(new Set(ids)) };
    checkListRequest(request);
    const reply = await untilAborted(send(request, { signal }), signal);
    const found = parseListReply(reply, request.ids);
    for (let i = 0; i < request.ids.length; i++) {
      const id = request.ids[i];
      this.remember(id, found.get(id) ?? []);
    }
  }

  // Resolves with the count of expired registrations dropped, once their
  // files and those of earlier purges are gone
  async purge() {
    const dropped = await this.#locked(async () => this.#dropExpired());
    await this.#removeFiles(dropped);
    await this.#removals;
    return dropped.length;
  }

  // Server side: a client's registration of its own session
  registerRemote(replica, request) {
    const duration = Math.min(request.duration, EDIT_MAX_DURATION);
    return this.#locked(async () => {
      const found = this.#entries.get(request.session);
      // An expired one is replaced: the file is written over below
      if (found && isPurgeable(found, this.#now())) this.#drop(found);
      const previous = this.#entries.get(request.session);
      if (previous) {
        const isTheirs =
          previous.origin === 'remote' && previous.replica === replica;
        if (!isTheirs) throw accessDenied();
        const isSameRecord =
          previous.id === request.id &&
          previous.entity === request.entity &&
          previous.scope === request.scope;
        if (!isSameRecord) throw invalidEditing();
      } else {
        this.#checkRemoteLimits(replica);
      }
      const now = this.#now();
      const entry = await this.#store({
        format: EDIT_FORMAT,
        session: request.session,
        origin: 'remote',
        id: request.id,
        entity: request.entity,
        scope: request.scope,
        replica,
        base: request.base === null ? null : request.base.slice(),
        started: previous?.started ?? now,
        expires: now + duration,
        duration,
        reserve: request.reserve,
        remote: 'acknowledged',
      });
      this.#notify(entry);
      return entry;
    });
  }

  #checkRemoteLimits(replica) {
    const isFull = () =>
      (this.#replicas.get(replica) ?? 0) >= EDIT_REPLICA_LIMIT ||
      this.#remote >= EDIT_REMOTE_LIMIT;
    if (isFull()) this.#purgeLater();
    if (isFull()) throw editLimitError();
  }

  // An unexpired registration of this replica's, else ENOTFOUND or EACCESS
  remoteEntry(replica, session) {
    const entry = this.#entries.get(session);
    if (!entry || !isLiveEntry(entry, this.#now())) throw editNotFound();
    const isTheirs = entry.origin === 'remote' && entry.replica === replica;
    if (!isTheirs) throw accessDenied();
    return entry;
  }

  renewRemote(replica, request) {
    return this.#locked(async () => {
      const entry = this.remoteEntry(replica, request.session);
      const duration = Math.min(request.duration, EDIT_MAX_DURATION);
      const expires = this.#now() + duration;
      const renewed = await this.#store({ ...entry, expires, duration });
      this.#notify(renewed);
      return renewed;
    });
  }

  // Idempotent: an unknown or expired session is already released
  releaseRemote(replica, session) {
    return this.#locked(async () => {
      const entry = this.#entries.get(session);
      if (!entry) return true;
      if (isPurgeable(entry, this.#now())) {
        await this.#erase(entry);
        return true;
      }
      const isTheirs = entry.origin === 'remote' && entry.replica === replica;
      if (!isTheirs) throw accessDenied();
      await this.#erase(entry);
      this.#notify(entry);
      return true;
    });
  }
}

// conflicts.js

const CONFLICT_DOMAIN = 'gs:conflict:1';
const CONFLICTS_FOLDER = 'conflicts';
const CONFLICT_FORMAT = 1;
const CONFLICT_PAGE = 100;
const CONFLICT_MAX_PAGE = 1024;
const CONFLICT_ORIGINS = ['local', 'remote', 'unknown'];
const CONFLICT_ANNOTATION_KEYS = [
  'format',
  'id',
  'heads',
  'origins',
  'stale',
  'kept',
  'since',
];
const REFUSED_FOLDER = 'refused';
// Entries of a page looked up at once
const REFUSED_LOOKUPS = 16;
const REFUSED_KEYS = [
  'id',
  'entity',
  'scope',
  'revision',
  'code',
  'message',
  'peer',
  'source',
  'direction',
  'time',
];
const REFUSED_DIRECTIONS = ['pull', 'push'];
const UNATTENDED_POLICIES = ['automatic', 'keep-both'];
const INTERACTIVE_POLICIES = ['manual', 'prefer-local', 'prefer-remote'];
// The side a three-way merge takes at a conflicting path
const MERGE_BASE = 0;
const MERGE_LEFT = 1;
const MERGE_RIGHT = 2;
const PREFERRED_ORIGIN = {
  'prefer-local': 'local',
  'prefer-remote': 'remote',
  'prefer-authority': 'local',
};

const conflictChanged = () => codedError('ECONFLICT', 'Conflict changed');

const unresolvedConflict = () =>
  codedError('ECONFLICT', 'Conflict cannot be merged automatically');

const strategyNotApplicable = () =>
  codedError('EINVALID', 'Conflict strategy does not apply');

const ambiguousPreference = () =>
  codedError('EINVALID', 'Preferred version is ambiguous');

// Binds the record to the conflicting versions (D11.9)
const conflictKey = (record, heads) => {
  const { id, entity, scope } = record;
  const sorted = heads.toSorted();
  return digest(CONFLICT_DOMAIN, [id, entity, scope, sorted]);
};

const isOrigins = (origins, heads) => {
  if (!isPlainObject(origins)) return false;
  const keys = Object.keys(origins);
  if (keys.length !== heads.length) return false;
  for (let i = 0; i < heads.length; i++) {
    const origin = origins[heads[i]];
    if (!CONFLICT_ORIGINS.includes(origin)) return false;
  }
  return true;
};

const isAnnotation = (annotation) => {
  if (!hasExactKeys(annotation, CONFLICT_ANNOTATION_KEYS)) return false;
  const { heads, since } = annotation;
  const isHeads = isSortedDigests(heads) && heads.length > 1;
  return (
    annotation.format === CONFLICT_FORMAT &&
    isRecordId(annotation.id) &&
    isHeads &&
    isOrigins(annotation.origins, heads) &&
    typeof annotation.stale === 'boolean' &&
    typeof annotation.kept === 'boolean' &&
    isNatural(since)
  );
};

const sameConflictHeads = (a, b) =>
  a.length === b.length && a.every((head, i) => head === b[i]);

const hasCommonHead = (a, b) => a.some((head) => b.includes(head));

// Paths are reported within the record value; the whole record is `[]`
const valuePath = (path) => (path[0] === 'value' ? path.slice(1) : []);

const mergeConflictStates = (base, left, right, side) => {
  const found = [];
  const pick = (...sides) => sides[side];
  const state = mergeRevisionValue(base, left, right, [], found, pick);
  const paths = found.map(valuePath);
  return { state, paths, isValid: isRevisionState(state) };
};

const stateView = (revision, state) => ({
  revision,
  value: state.present ? copyJson(state.value) : null,
  deleted: !state.present,
});

const annotationFor = (annotation, heads) => {
  const isCurrent = annotation && sameConflictHeads(annotation.heads, heads);
  return isCurrent ? annotation : null;
};

const loadHeadStates = async (heads, graph) => {
  const states = new Map();
  for (let i = 0; i < heads.length; i++) {
    const state = await graph.state(heads[i]);
    if (!state) throw historyChanged();
    states.set(heads[i], state);
  }
  return states;
};

// A strict merge base of two heads, else the reason there is none
const findConflictBase = async (heads, graph) => {
  if (heads.length !== 2) {
    return { base: null, state: null, reason: 'ambiguous' };
  }
  const found = await graph.base(heads[0], heads[1]);
  if (!found.base) return { base: null, state: null, reason: found.reason };
  const state = await graph.state(found.base);
  if (!state) return { base: null, state: null, reason: 'missing' };
  return { base: found.base, state, reason: '' };
};

// Everything known about a versioned conflict. `record` is
// `{ id, entity, scope, heads }`; `graph` reads the versions:
// `state(hash)` → `{ present, value }` or null when not stored, and
// `base(left, right)` → `{ base, reason }`, the strict merge base of the
// record's sync policy (the unique LCA under `history`, the witnessed base
// under `snapshot`)
const analyzeConflict = async (record, annotation, graph) => {
  const heads = record.heads.toSorted();
  if (heads.length < 2) return null;
  const key = await conflictKey(record, heads);
  const states = await loadHeadStates(heads, graph);
  const found = await findConflictBase(heads, graph);
  let paths = [[]];
  let merged = null;
  let reason = found.reason;
  if (found.base) {
    const left = states.get(heads[0]);
    const right = states.get(heads[1]);
    const result = mergeConflictStates(found.state, left, right, MERGE_BASE);
    paths = result.isValid ? result.paths : [[]];
    const isPresent = result.isValid && result.state.present;
    merged = isPresent ? result.state : null;
    reason = paths.length > 0 ? 'conflict' : '';
  }
  return {
    record: { id: record.id, entity: record.entity, scope: record.scope },
    key,
    heads,
    states,
    base: found.base,
    baseState: found.state,
    reason,
    paths,
    merged,
    annotation: annotationFor(annotation, heads),
  };
};

const originOf = (analysis, head) =>
  analysis.annotation?.origins[head] ?? 'unknown';

const conflictDescriptor = (analysis) => {
  const { record, key, reason, annotation, base, baseState } = analysis;
  const heads = analysis.heads.map((revision) => {
    const view = stateView(revision, analysis.states.get(revision));
    return { ...view, origin: originOf(analysis, revision) };
  });
  return {
    id: record.id,
    entity: record.entity,
    scope: record.scope,
    key,
    reason,
    stale: annotation?.stale ?? false,
    kept: annotation?.kept ?? false,
    since: annotation?.since ?? null,
    heads,
    base: base ? stateView(base, baseState) : null,
    merged: analysis.merged ? copyJson(analysis.merged.value) : null,
    paths: analysis.paths.map((path) => path.slice()),
  };
};

// The input of a resolver: no time, no replica, no origin, so a
// deterministic resolver gives the same result on every replica
const resolverInput = (analysis) => {
  const { record, base, baseState } = analysis;
  const heads = analysis.heads.map((revision) =>
    stateView(revision, analysis.states.get(revision)),
  );
  return freezeRecord({
    id: record.id,
    entity: record.entity,
    scope: record.scope,
    base: base ? stateView(base, baseState) : null,
    heads,
    paths: analysis.paths.map((path) => path.slice()),
  });
};

const automaticState = (analysis) => {
  const hasMerge = analysis.base !== null && analysis.paths.length === 0;
  if (!hasMerge) return null;
  if (analysis.merged) return analysis.merged;
  return { present: false };
};

// Identical competing states converge under every policy (N4)
const identicalState = (analysis) => {
  const first = analysis.states.get(analysis.heads[0]);
  for (let i = 1; i < analysis.heads.length; i++) {
    const state = analysis.states.get(analysis.heads[i]);
    if (!sameJson(first, state)) return null;
  }
  return first;
};

const resolutionState = (output) => {
  if (output === null || output === undefined) return null;
  if (hasExactKeys(output, ['deleted']) && output.deleted === true) {
    return { present: false };
  }
  const hasValue =
    hasExactKeys(output, ['value']) && output.value !== undefined;
  if (!hasValue || !isJson(output.value)) {
    throw new TypeError('Invalid conflict resolution');
  }
  return { present: true, value: copyJson(output.value) };
};

const preferredHead = (analysis, origin, prefer) => {
  if (prefer !== undefined) {
    if (!analysis.heads.includes(prefer)) throw strategyNotApplicable();
    return prefer;
  }
  const isPreferred = (head) => originOf(analysis, head) === origin;
  const matching = analysis.heads.filter(isPreferred);
  if (matching.length !== 1) throw ambiguousPreference();
  return matching[0];
};

// Compatible changes first, then the preferred head at each conflicting
// path; without a base, or where the merge cannot hold a state (an edit
// against a deletion), the preferred head as a whole
const preferredState = (analysis, head) => {
  const whole = analysis.states.get(head);
  if (analysis.base === null) return whole;
  const left = analysis.states.get(analysis.heads[0]);
  const right = analysis.states.get(analysis.heads[1]);
  const side = head === analysis.heads[0] ? MERGE_LEFT : MERGE_RIGHT;
  const merged = mergeConflictStates(analysis.baseState, left, right, side);
  return merged.isValid ? merged.state : whole;
};

// `identical`: the heads hold the same state, which converges without
// authorship (a version without a dot under `snapshot`)
const decided = (analysis, state, identical = false) => ({
  kept: false,
  state,
  parents: analysis.heads.slice(),
  identical,
});

const resolveAutomatic = async (analysis) => {
  if (analysis.heads.length !== 2) throw strategyNotApplicable();
  const state = automaticState(analysis);
  if (!state) throw unresolvedConflict();
  return decided(analysis, state);
};

const resolveManual = async (analysis, options) => {
  const { value } = options;
  if (value === undefined || !isJson(value)) {
    throw new TypeError('Manual resolution requires a value');
  }
  return decided(analysis, { present: true, value: copyJson(value) });
};

const resolvePreferred = async (analysis, options) => {
  const origin = PREFERRED_ORIGIN[options.strategy];
  const head = preferredHead(analysis, origin, options.prefer);
  return decided(analysis, preferredState(analysis, head));
};

// Only the authority's own path is built: on the authority replica its
// local heads are the authority's versions; anywhere else it does not apply
const resolveAuthority = async (analysis, options, context) => {
  if (context.authority !== 'self') throw strategyNotApplicable();
  return resolvePreferred(analysis, options);
};

const resolveKeepBoth = async (analysis) => ({
  kept: true,
  state: null,
  parents: analysis.heads.slice(),
  identical: false,
});

const resolveCustom = async (analysis, options, context) => {
  if (analysis.heads.length !== 2) throw strategyNotApplicable();
  const merged = automaticState(analysis);
  if (merged) return decided(analysis, merged);
  const input = resolverInput(analysis);
  const state = await context.resolvers.run(options.resolver, input);
  return state ? decided(analysis, state) : null;
};

const RESOLUTIONS = {
  automatic: resolveAutomatic,
  manual: resolveManual,
  'prefer-local': resolvePreferred,
  'prefer-remote': resolvePreferred,
  'prefer-authority': resolveAuthority,
  'keep-both': resolveKeepBoth,
  custom: resolveCustom,
};

// A user's decision on an analyzed conflict. Resolves with null when a
// resolver keeps the heads, `{ kept: true }` for keep-both, or the state to
// write with `parents` equal to the heads. `context.authority` is 'none',
// 'self' (this replica signs as the collection authority) or 'other'.
// A resolver is application code: call this outside the records lock and
// check the key again under it before writing
const decideResolution = async (analysis, options, context) => {
  const { key, strategy } = options;
  if (!analysis || key !== analysis.key) throw conflictChanged();
  if (!Object.keys(RESOLUTIONS).includes(strategy)) {
    throw new TypeError('Unknown conflict strategy');
  }
  return RESOLUTIONS[strategy](analysis, options, context);
};

// Unattended reconciliation of two competing heads under an entity policy:
// `automatic`, `keep-both` or `{ custom }`, without running a resolver.
// Resolves with `{ decision }`, the state to write with `parents` equal to
// the heads, with `{ input }` when a custom resolver should decide over a
// strict base, or null to keep both heads. Takes no lock, and a resolver
// runs where the caller holds none
const reconcilePlan = async (policy, record, graph) => {
  if (record.heads.length !== 2 || policy === 'prefer-authority') return null;
  const analysis = await analyzeConflict(record, null, graph);
  const identical = identicalState(analysis);
  if (identical) return { decision: decided(analysis, identical, true) };
  if (policy === 'keep-both') return null;
  const merged = automaticState(analysis);
  if (merged) return { decision: decided(analysis, merged) };
  if (policy === 'automatic' || analysis.base === null) return null;
  const parents = analysis.heads.slice();
  return { input: resolverInput(analysis), parents, resolver: policy.custom };
};

// A refused automatic merge, reported as `error`: it names the record that
// keeps both heads and carries the refusal as its cause and code
const mergeRefusal = (record, cause) => {
  const message = `Automatic merge of record ${record.id} refused`;
  const error = codedError(cause?.code, message, { cause });
  error.id = record.id;
  error.entity = record.entity;
  return error;
};

// Runs a planned custom resolver: a throw or null keeps both heads, and a
// throw is reported (fail closed)
const runResolver = async (plan, resolvers, onError) => {
  try {
    const state = await resolvers.run(plan.resolver, plan.input);
    if (!state) return null;
    return { kept: false, state, parents: plan.parents, identical: false };
  } catch (error) {
    onError?.(error);
    return null;
  }
};

// `custom` runs only over a strict base: resolvers that disagree leave two
// resolutions with two common ancestors, an ambiguous base, so the next
// pair stays a conflict and nothing loops
const reconcile = async (policy, record, graph, options = {}) => {
  const plan = await reconcilePlan(policy, record, graph);
  if (!plan) return null;
  if (plan.decision) return plan.decision;
  return runResolver(plan, options.resolvers, options.onError);
};

const checkResolver = (resolver) => {
  if (typeof resolver !== 'function') {
    throw new TypeError('Invalid conflict resolvers');
  }
};

// The entity option `conflicts`, checked against the registered resolvers
const conflictPolicyOf = (entity, resolvers) => {
  const { strategy, authority } = entity;
  const conflicts = entity.conflicts ?? undefined;
  if (strategy !== 'versioned') {
    if (conflicts === undefined) return null;
    throw schemaError('Conflict policy requires versioned records');
  }
  if (authority) {
    const isAuthority =
      conflicts === undefined || conflicts === 'prefer-authority';
    if (isAuthority) return 'prefer-authority';
    throw schemaError('Authority collections resolve by their authority');
  }
  if (conflicts === undefined) return 'automatic';
  if (UNATTENDED_POLICIES.includes(conflicts)) return conflicts;
  if (INTERACTIVE_POLICIES.includes(conflicts)) {
    throw schemaError('Conflict policy needs a user');
  }
  const isCustom =
    hasExactKeys(conflicts, ['custom']) && typeof conflicts.custom === 'string';
  if (!isCustom) throw schemaError('Invalid conflict policy');
  if (!resolvers.has(conflicts.custom)) {
    throw schemaError('Unknown conflict resolver');
  }
  return { custom: conflicts.custom };
};

const checkPageCursor = (cursor) => {
  if (cursor === undefined || cursor === null) return '';
  if (isDigest(cursor)) return cursor;
  throw new TypeError('Invalid page cursor');
};

const checkPageLimit = (limit = CONFLICT_PAGE) => {
  const isLimit =
    Number.isSafeInteger(limit) && limit > 0 && limit <= CONFLICT_MAX_PAGE;
  if (!isLimit) throw new RangeError('Invalid page limit');
  return limit;
};

// Files `<slot>.json` of a folder in slot order after `cursor`; `load`
// gives an item or null for one that is gone or damaged
const slotPage = async (files, folder, query, load) => {
  const after = checkPageCursor(query.cursor);
  const size = checkPageLimit(query.limit);
  const names = await files.list(folder);
  const slots = [];
  for (let i = 0; i < names.length; i++) {
    const slot = jsonStem(names[i]);
    if (isDigest(slot) && slot > after) slots.push(slot);
  }
  const chosen = slots.sort().slice(0, size);
  const items = [];
  for (let i = 0; i < chosen.length; i++) {
    const item = await load(`${chosen[i]}.json`);
    if (item) items.push(item);
  }
  const isFull = chosen.length === size && slots.length > size;
  return { items, cursor: isFull ? chosen[size - 1] : null };
};

const matchesConflictQuery = (meta, query) =>
  (query.entity === undefined || query.entity === meta.entity) &&
  (query.scope === undefined || query.scope === meta.scope);

const isText = (value) => typeof value === 'string';

const isRefusedEntry = (entry) =>
  hasExactKeys(entry, REFUSED_KEYS) &&
  isRecordId(entry.id) &&
  isText(entry.entity) &&
  isText(entry.scope) &&
  (entry.revision === null || isDigest(entry.revision)) &&
  isText(entry.code) &&
  isText(entry.message) &&
  isText(entry.peer) &&
  isText(entry.source) &&
  REFUSED_DIRECTIONS.includes(entry.direction) &&
  isNatural(entry.time);

// One entry per record and direction: a pull and a push can refuse the
// same record for different reasons
const refusedName = async (id, direction) => {
  const name = await digest('gs:refused:1', [direction, id]);
  return `${name}.json`;
};

// Local application code registered at open: never code from a message
class ConflictResolvers {
  #resolvers = new Map();

  constructor(resolvers = {}) {
    if (!isPlainObject(resolvers)) {
      throw new TypeError('Invalid conflict resolvers');
    }
    const names = Object.keys(resolvers);
    for (let i = 0; i < names.length; i++) {
      const name = names[i];
      checkResolver(resolvers[name]);
      this.#resolvers.set(name, resolvers[name]);
    }
  }

  has(name) {
    return this.#resolvers.has(name);
  }

  async run(name, input) {
    const resolver = this.#resolvers.get(name);
    if (!resolver) throw new TypeError('Unknown conflict resolver');
    return resolutionState(await resolver(input));
  }
}

// `conflicts/<slot>.json`: origins and flags of a record's competing heads.
// Written under the records lock before the commit that leaves more than
// one head; readers match it against the current heads, so a crash can
// leave a stale annotation but never lose one. Takes no lock itself.
// A damaged file reads as none and goes to `onError`: the next write that
// leaves competing heads writes it again from them, and a page skips it
class ConflictAnnotations {
  #files = null;
  #now = null;
  #onError = null;

  constructor(files, options = {}) {
    this.#files = files;
    this.#now = options.now ?? Date.now;
    this.#onError = options.onError ?? null;
  }

  async #load(name) {
    let annotation;
    try {
      annotation = await readJsonState(this.#files, CONFLICTS_FOLDER, name);
    } catch (error) {
      if (error?.code !== 'ECORRUPT') throw error;
      annotation = null;
    }
    if (annotation === undefined || isAnnotation(annotation)) {
      return annotation ?? null;
    }
    const message = `Conflict annotation is malformed: ${name}`;
    this.#onError?.(codedError('ECORRUPT', message));
    return null;
  }

  async read(id) {
    const name = `${recordSlot(id)}.json`;
    const annotation = await this.#load(name);
    return annotation?.id === id ? annotation : null;
  }

  async #write(annotation) {
    const name = `${recordSlot(annotation.id)}.json`;
    await writeJsonState(this.#files, CONFLICTS_FOLDER, name, annotation);
    return annotation;
  }

  // Annotates these heads. `origins` names 'local' or 'remote' heads; a
  // conflict that goes on (a head in common) keeps its origins, `since`
  // and `stale`, and `kept` while the heads are the same
  async mark(id, heads, options = {}) {
    const sorted = heads.toSorted();
    const isHeads = isSortedDigests(sorted) && sorted.length > 1;
    if (!isHeads) throw new TypeError('Invalid conflict heads');
    const given = options.origins ?? {};
    const previous = await this.read(id);
    const isOngoing =
      previous !== null && hasCommonHead(previous.heads, sorted);
    const origins = {};
    for (let i = 0; i < sorted.length; i++) {
      const head = sorted[i];
      const earlier = isOngoing ? previous.origins[head] : undefined;
      const origin = given[head] ?? earlier ?? 'unknown';
      if (!CONFLICT_ORIGINS.includes(origin)) {
        throw new TypeError('Invalid conflict origin');
      }
      origins[head] = origin;
    }
    const isSame = isOngoing && sameConflictHeads(previous.heads, sorted);
    return this.#write({
      format: CONFLICT_FORMAT,
      id,
      heads: sorted,
      origins,
      stale: options.stale === true || (isOngoing && previous.stale),
      kept: isSame && previous.kept,
      since: isOngoing ? previous.since : this.#now(),
    });
  }

  async keep(id, heads) {
    const stored = await this.read(id);
    const current = annotationFor(stored, heads.toSorted());
    if (current) return this.#write({ ...current, kept: true });
    const marked = await this.mark(id, heads);
    return this.#write({ ...marked, kept: true });
  }

  clear(id) {
    return this.#files.remove(CONFLICTS_FOLDER, `${recordSlot(id)}.json`);
  }

  // Conflicted records with their flags, `readMeta(id)` giving current
  // metadata or null. A page is bounded by `limit` annotations read
  async list(readMeta, query = {}) {
    const load = (name) => this.#load(name);
    const page = await slotPage(this.#files, CONFLICTS_FOLDER, query, load);
    const { items, cursor } = page;
    const found = [];
    for (let i = 0; i < items.length; i++) {
      const meta = await readMeta(items[i].id);
      if (!meta || !isConflicted(meta)) continue;
      if (!matchesConflictQuery(meta, query)) continue;
      const annotation = annotationFor(items[i], meta.heads);
      found.push({
        id: meta.id,
        entity: meta.entity,
        scope: meta.scope,
        key: await conflictKey(meta, meta.heads),
        heads: meta.heads.slice(),
        stale: annotation?.stale ?? false,
        kept: annotation?.kept ?? false,
        since: annotation?.since ?? null,
      });
    }
    return { items: found, cursor };
  }
}

// `refused/<digest>.json`: the last refusal of a record that a pull or a
// push skipped, without its content. The exchange goes on, so its cursor
// means "applied or listed here". The entry goes when the record passes
// later, when a retry no longer finds it offered, or on a dismissal. A
// damaged entry reads as none
class RefusedRecords {
  #files = null;

  constructor(files) {
    this.#files = files;
  }

  async #load(name) {
    const entry = await readJsonOrNull(this.#files, REFUSED_FOLDER, name);
    return isRefusedEntry(entry) ? entry : null;
  }

  // `record` is the refused message, `origin` names the session
  async save(record, error, origin) {
    const { id, entity, scope, revision } = record ?? {};
    const isNamed = isRecordId(id) && isText(entity) && isText(scope);
    if (!isNamed) throw error;
    const { peer, source, direction } = origin;
    const entry = {
      id,
      entity,
      scope,
      revision: isDigest(revision) ? revision : null,
      code: error.code,
      message: isText(error.message) ? error.message : '',
      peer,
      source,
      direction,
      time: Date.now(),
    };
    const name = await refusedName(id, direction);
    const write = () =>
      writeJsonState(this.#files, REFUSED_FOLDER, name, entry);
    await this.#files.protect(write);
    return entry;
  }

  async remove(id, direction) {
    const name = await refusedName(id, direction);
    const remove = () => this.#files.remove(REFUSED_FOLDER, name);
    return this.#files.protect(remove);
  }

  // The ids of `ids` that have an entry, each looked up by its name: a
  // page costs the same however many entries are kept
  async listed(ids, direction) {
    const tasks = ids.map((id) => () => this.has(id, direction));
    const isKept = await runAll(tasks, REFUSED_LOOKUPS);
    return new Set(ids.filter((id, i) => isKept[i]));
  }

  async removeMany(ids, direction) {
    const found = await this.listed(ids, direction);
    for (const id of found) await this.remove(id, direction);
  }

  // A damaged entry counts too: it still means the record was refused
  async has(id, direction) {
    const name = await refusedName(id, direction);
    const text = await this.#files.read(REFUSED_FOLDER, name);
    return text !== undefined;
  }

  // A step of a session's retry, from one listing: up to `count` entries
  // in name order after the name `after`, the ids of those of `source`
  // and `direction` among them, and the name the next step goes on from,
  // null at the end
  async step({ source, direction, after, count }) {
    const names = await this.#files.list(REFUSED_FOLDER);
    const slots = [];
    for (let i = 0; i < names.length; i++) {
      const slot = jsonStem(names[i]);
      if (isDigest(slot) && slot > after) slots.push(slot);
    }
    const chosen = slots.sort().slice(0, count);
    const ids = [];
    for (let i = 0; i < chosen.length; i++) {
      const entry = await this.#load(`${chosen[i]}.json`);
      const isOwn = entry?.source === source && entry.direction === direction;
      if (isOwn) ids.push(entry.id);
    }
    const cursor = slots.length > count ? chosen.at(-1) : null;
    return { ids, cursor };
  }

  // Entries in name order, filtered by `entity`, `scope`, `source` and
  // `direction`; a page is bounded by `limit` entries read
  async list(query = {}) {
    const load = (name) => this.#load(name);
    const page = await slotPage(this.#files, REFUSED_FOLDER, query, load);
    const { source, direction } = query;
    const matches = (entry) =>
      matchesConflictQuery(entry, query) &&
      (source === undefined || source === entry.source) &&
      (direction === undefined || direction === entry.direction);
    return { items: page.items.filter(matches), cursor: page.cursor };
  }
}

// record-auth.js

const RECORD_SIGNATURE = 'gs:record-signature:1';

const authorityOf = (entity) => {
  if (typeof entity.authority === 'string') {
    return { keyId: entity.authority, epoch: 1 };
  }
  return entity.authority;
};

const signatureData = (meta, proof) => [
  meta.id,
  meta.entity,
  meta.scope,
  meta.strategy,
  meta.schema,
  meta.revision,
  meta.deleted,
  meta.heads,
  proof.keyId,
  proof.version,
  proof.epoch,
  proof.serial,
  proof.parent,
];

// The signer is normalized by keySigner: its own private key, or a key of
// the store used for each signature without waiting for unlock
const verifyRecordProof = async (meta, entity, options, keys) => {
  const proof = meta.proof;
  const authority = authorityOf(entity);
  if (!proof) {
    if (authority || entity.sign === 'required') throw accessDenied();
    return;
  }
  if (
    !isSegment(proof.keyId) ||
    !Number.isSafeInteger(proof.version) ||
    proof.version < 1 ||
    !Number.isSafeInteger(proof.epoch) ||
    proof.epoch < 0 ||
    !Number.isSafeInteger(proof.serial) ||
    proof.serial < 1 ||
    (proof.parent !== null && !isDigest(proof.parent))
  ) {
    throw accessDenied();
  }
  if (
    authority &&
    (authority.keyId !== proof.keyId || authority.epoch !== proof.epoch)
  ) {
    throw accessDenied();
  }
  const { signer } = options;
  const isOwn = signer?.keyId === proof.keyId;
  const isRaw = isOwn && !signer.isStored;
  let publicKey;
  if (options.resolveSigner) {
    publicKey = await options.resolveSigner(
      proof.keyId,
      proof.version,
      meta,
      proof.epoch,
    );
  } else if (isRaw && (signer.version ?? 1) === proof.version) {
    publicKey = signer.publicKey;
  } else if ((isOwn && signer.isStored) || authority) {
    // Public keys verify in any lock state; only an endorsed version of a
    // signing key of the store is accepted, any other is no proof
    publicKey = await storedPublic(keys, proof.keyId, proof.version);
  }
  if (!publicKey) throw accessDenied();
  const valid = await verify(
    publicKey,
    RECORD_SIGNATURE,
    signatureData(meta, proof),
    proof.signature,
  );
  if (!valid) throw accessDenied();
};

const recordProof = async (fields, entity, previous, plan, options, keys) => {
  const authority = authorityOf(entity);
  if (plan.origin === 'remote') {
    const proof = plan.proof;
    await verifyRecordProof({ ...fields, proof }, entity, options, keys);
    if (previous?.proof && !proof) throw accessDenied();
    return proof;
  }
  if (
    !authority &&
    entity.sign !== 'required' &&
    !plan.sign &&
    !previous?.proof
  ) {
    return null;
  }
  const signer = options.signer;
  if (!signer || (authority && signer.keyId !== authority.keyId)) {
    throw accessDenied();
  }
  return signer.use(async (keys) => {
    const proof = {
      keyId: signer.keyId,
      version: keys.version,
      epoch: authority?.epoch ?? signer.epoch ?? 0,
      serial: (previous?.proof?.serial ?? 0) + 1,
      parent: previous?.revision ?? null,
    };
    const data = signatureData(fields, proof);
    proof.signature = await keys.sign(RECORD_SIGNATURE, data);
    return proof;
  });
};

// publication.js

const STATE_FOLDER = 'state';
const FRONTIER_FILE = 'frontier.json';
// A record time further ahead of this device is refused, so one forged
// stamp cannot move the clock of the store towards its limit
const MAX_AHEAD_MS = 86400000;

const checkTime = (time) => {
  if (time <= Date.now() + MAX_AHEAD_MS) return;
  throw codedError('ECLOCK', 'Record time is ahead of the local clock');
};

const scopeOf = (command, entity, before) =>
  before?.meta.scope ?? command.options.scope ?? entity.scope;

const LOCAL_MODES = ['policy', 'evict'];

// A record is local or follows its collection's policy
const planOf = (command, entity, before, state, isDeleted) => {
  const options = command.options;
  const policy = before?.meta.sync ?? options.sync ?? entity.sync;
  if (policy !== 'local' && policy !== entity.sync) {
    throw schemaError('Invalid synchronization policy for this entity');
  }
  return {
    id: command.id,
    entity,
    scope: scopeOf(command, entity, before),
    state,
    deleted: isDeleted,
    heads: before?.meta.heads ?? [],
    nodes: [],
    // This replica's highest dot counter for a versioned snapshot record,
    // kept before its heads are dropped
    counter: 0,
    sync: policy,
    before,
    signal: options.signal,
    evidence: options.evidence,
    sign: options.sign,
    proof: options.proof,
    origin: options.origin ?? 'local',
    // Policy changes and evictions only rewrite local state
    mode: LOCAL_MODES.includes(command.op) ? command.op : 'write',
  };
};

// Local changes and imports publish under the same records lock. The
// frontier describes one in-flight write. Only the record file decides
// whether to finish that write or undo its new revision files on recovery.
class Publication {
  #files;
  #records;
  #report;
  #changed;
  #invoked;
  #clock = 0;
  #lists = new Set();
  replica = '';
  sequence = 0;
  eviction = 0;
  interrupted = null;

  // `changed(meta)` puts a committed write into its change list; a repeat
  // for the same write changes nothing. `invoked(evidence, meta)` writes
  // the entry of a contract call after its target record; recovery repeats
  // both for a write that committed
  constructor(files, records, options, hooks) {
    const { report, changed, invoked } = hooks;
    this.#files = files;
    this.#records = records;
    this.#report = report;
    this.#changed = changed;
    this.#invoked = invoked;
    this.journal = new Journal(files, options);
  }

  // A record stamped ahead, by this device while its clock ran fast, keeps
  // its order, but the store clock stays within the bound for the others,
  // also when the device clock went back while the store was open
  tick(latest) {
    const limit = Date.now() + MAX_AHEAD_MS;
    const clock = this.#clock <= limit ? this.#clock : Date.now();
    const next = Math.max(clock + 1, Date.now(), latest + 1);
    if (next <= limit) this.#clock = next;
    return next;
  }

  get failure() {
    return this.interrupted?.error;
  }

  // A copy restored from a backup writes under a new replica id: the old
  // one may have issued stamps, version dots and counters after the backup
  async openMeta(isRestored = false) {
    const files = this.#files;
    const meta = await readJsonState(files, STATE_FOLDER, 'meta.json');
    if (meta !== undefined) {
      if (
        !Number.isSafeInteger(meta?.format) ||
        meta.format < 1 ||
        !isUuid(meta.replica)
      ) {
        throw codedError('ECORRUPT', 'Invalid storage metadata');
      }
      if (meta.format !== RECORD_FORMAT) {
        throw codedError('ECORRUPT', 'Unsupported storage metadata');
      }
      if (isRestored) {
        meta.replica = createUuid();
        await writeJsonState(files, STATE_FOLDER, 'meta.json', meta);
      }
      this.replica = meta.replica;
      return;
    }
    // Consumers give reset instructions for an incompatible format. A
    // damaged current root may still contain recoverable records.
    const entries = await files.measure();
    const has = (kind, name) =>
      entries.some((entry) => entry.kind === kind && entry.name === name);
    if (has('folder', 'records') || has('folder', 'journal')) {
      throw codedError('ECORRUPT', 'Missing storage metadata');
    }
    if (has('file', 'meta.json') || has('folder', 'blockchain')) {
      throw codedError('ECORRUPT', 'Unsupported storage metadata');
    }
    const replica = createUuid();
    const value = { format: RECORD_FORMAT, replica, created: Date.now() };
    await writeJsonState(files, STATE_FOLDER, 'meta.json', value);
    this.replica = replica;
  }

  async open() {
    const { edit, kept } = await this.#recover();
    // No other import survives across opens. Keep the list needed if
    // recovery itself gets interrupted, until a new frontier replaces it.
    const files = this.#files;
    const swept = await files.protect(() => this.#records.sweepStaging(kept));
    if (kept !== null) this.#lists.add(kept);
    await files.protect(() => this.journal.load(this.sequence));
    return { edit, swept };
  }

  async reload() {
    this.#records.forget();
    const { record, edit, kept } = await this.#recover();
    await this.#dropLists(kept);
    await this.#files.protect(() => this.journal.reload(this.sequence));
    return { record, edit };
  }

  // Only the frontier record is read: generation comes from the frontier.
  // Reading it may ask the application to resolve a signer, so the repair
  // that follows is a boundary of its own
  async #recover() {
    const files = this.#files;
    const frontier = await readJsonState(files, STATE_FOLDER, FRONTIER_FILE);
    if (frontier === undefined) {
      if (this.sequence) {
        throw codedError('ECORRUPT', 'Missing publication frontier');
      }
      return { record: null, edit: null, kept: null };
    }
    if (
      !isPlainObject(frontier) ||
      !isRecordId(frontier.id) ||
      !isDigest(frontier.revision) ||
      (frontier.previous !== null && !isDigest(frontier.previous)) ||
      !Number.isSafeInteger(frontier.seq) ||
      frontier.seq < 1 ||
      !isNatural(frontier.eviction) ||
      frontier.eviction >= frontier.seq ||
      !Array.isArray(frontier.nodes) ||
      !frontier.nodes.every(isDigest) ||
      (frontier.staged !== undefined && !isUuid(frontier.staged)) ||
      (frontier.evidence !== undefined && !isPlainObject(frontier.evidence))
    ) {
      throw codedError('ECORRUPT', 'Invalid publication frontier');
    }
    const envelope = await this.#records.inspect(frontier.id);
    if (envelope && envelope.meta.seq > frontier.seq) {
      throw codedError('ECORRUPT', 'Record is ahead of its frontier');
    }
    const isCommitted =
      frontier.evicted === true
        ? !envelope
        : envelope?.meta.seq === frontier.seq;
    if (
      !isCommitted &&
      (envelope?.meta.revision ?? null) !== frontier.previous
    ) {
      throw codedError('ECORRUPT', 'Previous record contradicts frontier');
    }
    if (
      isCommitted &&
      envelope &&
      envelope.meta.revision !== frontier.revision
    ) {
      throw codedError('ECORRUPT', 'Record contradicts publication frontier');
    }
    this.sequence = isCommitted ? frontier.seq : frontier.seq - 1;
    const isStaged = !isCommitted && frontier.staged !== undefined;
    const kept = isStaged ? frontier.staged : null;
    this.eviction = frontier.eviction;
    // Advisory: checked when the registry takes it, never failing recovery
    const hasEdit = isCommitted && frontier.edit !== undefined;
    const edit = hasEdit ? { id: frontier.id, edit: frontier.edit } : null;
    if (isCommitted && frontier.evicted) this.eviction = frontier.seq;
    // A damaged clock starts from the device time: a new stamp is above
    // every one in the record it changes, so no other record needs it
    const now = Date.now();
    const isSane =
      isNatural(frontier.clock) && frontier.clock <= now + MAX_AHEAD_MS;
    this.#clock = isSane ? frontier.clock : now;
    const repair = () => this.#repair(frontier, isCommitted);
    await this.#files.protect(repair);
    // A write committed before its change entry, or a contract call before
    // its entry, gets it now
    if (isCommitted && envelope !== null) {
      await this.#changed(envelope.meta);
      const { evidence } = frontier;
      if (evidence !== undefined) await this.#invoked(evidence, envelope.meta);
    }
    return { record: isCommitted ? envelope : null, edit, kept };
  }

  async #repair(frontier, isCommitted) {
    // A commit cut before its record write leaves only the nodes it added,
    // which nothing reaches; a node stored before it is never listed. Those
    // it moved from an import's staging are named in the staged list
    if (!isCommitted) {
      const { id } = frontier;
      const staged = frontier.staged;
      const moved = staged
        ? await this.#records.readStagedList(staged, id)
        : [];
      for (const hash of frontier.nodes.concat(moved)) {
        await this.#records.removeNode(id, hash);
      }
    }
    if (isCommitted && frontier.evicted && frontier.strategy === 'versioned') {
      await this.#records.purgeNodes(frontier.id);
    }
  }

  // Best effort: a list left behind is swept by the next open
  async #dropLists(kept) {
    for (const stage of [...this.#lists]) {
      if (stage === kept) continue;
      try {
        await this.#records.dropStagedList(stage);
        this.#lists.delete(stage);
      } catch (error) {
        if (isFilesGone(error)) return;
        this.#report(error);
      }
    }
  }

  // Seal nodes before the first persistent effect. Recovery removes only
  // newly added nodes. For a single edit, probing the proposed hash avoids
  // enumerating the record's entire history on every write.
  async prepareNodes(plan, fields) {
    const { id, staged } = plan;
    if (!plan.nodes.length && !staged?.hashes.length) return null;
    const nodes = [];
    for (const [hash, node] of plan.nodes) {
      const text = await this.#records.sealNode(id, hash, node, fields);
      nodes.push([hash, text]);
    }
    if (nodes.length === 1 && !staged) {
      const hash = nodes[0][0];
      const exists = await this.#records.hasNode(id, hash);
      return { nodes, added: exists ? [] : [hash], moved: [] };
    }
    const stored = new Set(await this.#records.listNodes(id));
    const fresh = (hash) => !stored.has(hash);
    const added = nodes.map(([hash]) => hash).filter(fresh);
    const moved = staged?.hashes.filter(fresh) ?? [];
    return { nodes, added, moved };
  }

  async #publish({ plan, envelope, nodes: changes }) {
    const { id, entity, before, staged } = plan;
    const { seq } = envelope.meta;
    const isEvict = plan.mode === 'evict';
    const { nodes = [], added = [], moved = [] } = changes ?? {};
    const frontier = {
      id,
      seq,
      previous: before?.meta.revision ?? null,
      revision: envelope.meta.revision,
      clock: this.#clock,
      eviction: this.eviction,
      nodes: added,
    };
    if (isEvict) {
      Object.assign(frontier, { evicted: true, strategy: entity.strategy });
    }
    if (plan.edit) frontier.edit = plan.edit;
    if (moved.length > 0) frontier.staged = staged.stage;
    // A contract call keeps its evidence in the intent: recovery writes the
    // entry of a call whose write committed, and none of one it undid
    if (plan.evidence) frontier.evidence = plan.evidence;
    const record = isEvict ? null : prepareRecord(envelope);
    plan.signal?.throwIfAborted();
    const files = this.#files;
    if (moved.length > 0) {
      this.#lists.add(staged.stage);
      await this.#records.writeStagedList(staged.stage, id, moved);
    }
    await writeJsonState(files, STATE_FOLDER, FRONTIER_FILE, frontier);
    // Every chunk settled before the record write, and a durable root
    // flushed the record's node folder
    if (moved.length > 0) {
      await this.#records.publishStaged(staged.stage, id, moved);
    }
    for (let i = 0; i < nodes.length; i++) {
      const [hash, text] = nodes[i];
      await this.#records.writeSealedNode(id, hash, text);
    }
    if (plan.counter > 0) {
      await this.#records.saveCounter(id, this.replica, plan.counter);
    }
    if (plan.boundaries) {
      await this.#records.saveBoundaries(id, plan.boundaries);
    }
    if (isEvict) {
      await this.#records.evict(id, plan.signal);
    } else {
      await this.#records.write(record, plan.signal);
    }
  }

  async #append(plan, meta, entry) {
    const { id, entity } = plan;
    const { seq } = meta;
    const isLocal = plan.sync === 'local';
    const { delta, ...details } = entry;
    const journalEntry = {
      seq,
      time: Date.now(),
      id,
      entity: entity.name,
      scope: plan.scope,
      strategy: entity.strategy,
      deleted: plan.deleted,
      local: isLocal,
      ...details,
    };
    if (!isLocal && !entity.encrypt && !meta.proof && delta) {
      journalEntry.delta = delta;
    }
    await this.journal.append(journalEntry);
    if (plan.mode === 'evict' && entity.strategy === 'versioned') {
      await this.#records.purgeNodes(id);
    }
  }

  // The owner holds one boundary from the frontier through the derived
  // indexes. A locked signer can fail before any of the write reached disk.
  async commit(write, index) {
    const { plan, envelope, entry } = write;
    const { meta } = envelope;
    const interrupt = (cause) => {
      const message = 'Commit interrupted, verify the persisted revision';
      const error = codedError('ERECOVER', message, { cause });
      this.interrupted = { meta, error };
      throw cause;
    };
    const step = async () => {
      try {
        await this.#publish(write);
        await this.#changed(meta);
        if (plan.evidence) await this.#invoked(plan.evidence, meta);
        await this.#append(plan, meta, entry);
      } catch (error) {
        interrupt(error);
      }
      this.sequence = meta.seq;
      if (plan.mode === 'evict') this.eviction = meta.seq;
      await index();
    };
    await this.#files.protect(step, { signal: plan.signal });
    await this.#dropLists(null);
  }
}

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
  Permissions,
  verifyEntries,
  entryPath,
  skipOf,
  periodHash,
  verifyPeriodRecord,
  verifyEntryProof,
  comparePeriodRecords,
  compareRecordReference,
  verifyNodeKeys,
  nodeKeyLink,
  endorseNodeKey,
  signRestart,
  canonical,
  compoundId,
  digest,
  createUuid,
  createMemoryFiles,
  openFiles,
  KINDS,
  diff,
  merge,
  setAdd,
  setRemove,
  rgaInsert,
  materialize,
  isDelta,
  assign,
  latestTime,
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
