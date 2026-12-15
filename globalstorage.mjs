// format.js

const RESERVED_KEYS = ['__proto__', 'constructor', 'prototype'];
const MAX_JSON_DEPTH = 64;
const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const DIGEST = /^[0-9a-f]{64}$/;
const SEGMENT = /^[A-Za-z0-9._-]{1,200}$/;
const LONE_SURROGATE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const HEX = Array.from({ length: 256 }, (_, i) =>
  i.toString(16).padStart(2, '0'),
);
const MAX_RECORD_ID_BYTES = 1024;
const formatEncoder = new TextEncoder();

const codedError = (code, message, options) => {
  const error = new Error(message, options);
  error.code = code;
  return error;
};

const isUuid = (value) => typeof value === 'string' && UUID.test(value);

const isDigest = (value) => typeof value === 'string' && DIGEST.test(value);

const isDigestList = (list) => Array.isArray(list) && list.every(isDigest);

const isSortedDigests = (list, max = Infinity) => {
  if (!Array.isArray(list) || list.length > max) return false;
  for (let i = 0; i < list.length; i++) {
    if (!isDigest(list[i])) return false;
    if (i > 0 && list[i - 1] >= list[i]) return false;
  }
  return true;
};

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

const isString = (value) =>
  typeof value === 'string' && !LONE_SURROGATE.test(value);

// A record id is any well-formed string of 1 to 1024 UTF-8 bytes, compared
// exactly: no normalization, folding or trimming
const isRecordId = (value) =>
  typeof value === 'string' &&
  value.length > 0 &&
  value.length <= MAX_RECORD_ID_BYTES &&
  isString(value) &&
  formatEncoder.encode(value).length <= MAX_RECORD_ID_BYTES;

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

const parseJson = (text) => {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
};

// Self-contained: the browser I/O worker receives its source text. Evicts
// from the front of a Map or Set, which iterates in insertion order
const trimOldest = (collection, capacity) => {
  while (collection.size > capacity) {
    collection.delete(collection.keys().next().value);
  }
};

const oldestKey = (collection) => collection.keys().next().value;

const withoutSignature = (value) => {
  const body = { ...value };
  delete body.signature;
  return body;
};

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
    for (const [path, names] of folders) {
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

const publish = async (handle, data, position, signal) => {
  const keepExistingData = position !== undefined;
  const writable = await handle.createWritable({ keepExistingData });
  try {
    if (keepExistingData) {
      await writable.write({ type: 'write', position, data });
    } else {
      await writable.write(data);
    }
    signal?.throwIfAborted();
    await writable.close();
  } catch (error) {
    await writable.abort().catch(() => {});
    throw error;
  }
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

const truncateFile = async (handle, size) => {
  const writable = await handle.createWritable({ keepExistingData: true });
  try {
    await writable.truncate(size);
    await writable.close();
  } catch (error) {
    await writable.abort().catch(() => {});
    throw error;
  }
};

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

  const lengthOf = (parts) => parts[parts.length - 1].end ?? 0;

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

const isCrdtTime = (value) => Number.isSafeInteger(value) && value >= 0;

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

const rwsetRemoved = (body) => {
  const removed = new Map();
  const dots = Object.keys(body.removes);
  for (let i = 0; i < dots.length; i++) {
    const dot = dots[i];
    const text = canonical(body.removes[dot]);
    const list = removed.get(text);
    if (list === undefined) removed.set(text, [dot]);
    else list.push(dot);
  }
  return removed;
};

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
  const children = new Map();
  const parsed = new Map();
  const ids = Object.keys(body.items);
  for (let i = 0; i < ids.length; i++) {
    const id = ids[i];
    const after = body.items[id].after;
    const parent = after === null ? '' : after;
    const list = children.get(parent);
    if (list === undefined) children.set(parent, [id]);
    else list.push(id);
    parsed.set(id, parseDot(id));
  }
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

const isDotList = (list) => {
  if (!Array.isArray(list)) return false;
  for (let i = 0; i < list.length; i++) {
    if (!isDot(list[i])) return false;
    if (i > 0 && list[i - 1] >= list[i]) return false;
  }
  return true;
};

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
const isJsonEntry = (entry, level) =>
  entry !== undefined && isJson(entry, level);

const isValueEntry = (entry, id, level) => isJsonEntry(entry, level);

const isRwAdd = (entry, id, level) => {
  const isShaped = hasExactKeys(entry, ['value', 'covers']);
  const isValue = isShaped && isJsonEntry(entry.value, level + 1);
  return isValue && isDotList(entry.covers);
};

const isRgaItem = (entry, id, level) => {
  if (!hasExactKeys(entry, ['value', 'after'])) return false;
  const isAnchor =
    entry.after === null ||
    (isDot(entry.after) &&
      compareParsedDots(parseDot(entry.after), parseDot(id)) < 0);
  return isAnchor && isJsonEntry(entry.value, level + 1);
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
    if (!isJsonEntry(item, level + 1)) return false;
    const text = canonical(item);
    if (i > 0 && previous >= text) return false;
    previous = text;
  }
  return true;
};

const isLwwBody = (body, level) => {
  if (!hasExactKeys(body, ['value', 'time', 'replica'])) return false;
  const isStamped = isCrdtTime(body.time) && isReplica(body.replica);
  return isStamped && isJsonEntry(body.value, level + 1);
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
  const isStamp = isPlainObject(stamp) && isCrdtTime(stamp.time);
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
  return isShaped && isCrdtTime(value.time) && isReplica(value.replica);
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

const revisionBytes = (value) => canonicalBytes(value).length;

// A keyframe snapshot cuts its history: its single parent may be compacted
const isKeyframe = (node) =>
  node.kind === 'snapshot' && node.parents.length === 1;

const revisionLimits = (config) => {
  const limits = { ...REVISION_DEFAULTS, ...config };
  const { maxDepth, maxDeltaBytes, snapshotFactor, maxSearch } = limits;
  const isDepth = Number.isSafeInteger(maxDepth) && maxDepth >= 0;
  const isBytes = Number.isSafeInteger(maxDeltaBytes) && maxDeltaBytes >= 0;
  const isFactor = Number.isFinite(snapshotFactor) && snapshotFactor > 0;
  const isSearch = Number.isSafeInteger(maxSearch) && maxSearch >= 2;
  if (!isDepth || !isBytes || !isFactor || !isSearch) {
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
  const hasValue = Object.hasOwn(state, 'value') && state.value !== undefined;
  return size === 2 && hasValue && isJson(state.value);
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
  return op[1] !== undefined && isJson(op[1]);
};

const isSortedHashes = (list) => isSortedDigests(list, REVISION_MAX_PARENTS);

const isSchemaVersion = (schema) =>
  schema === null || (Number.isSafeInteger(schema) && schema >= 0);

// Depth is one above the deepest parent, so a parent is always shallower
const hasRevisionShape = (node) =>
  isSortedHashes(node.parents) &&
  isSchemaVersion(node.schema) &&
  Number.isSafeInteger(node.depth) &&
  node.depth >= 0 &&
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

const clockBefore = (a, b) => clockSubset(a, b) && !sameClock(a, b);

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
    let low = 0;
    let high = queue.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (compareDepth(queue[middle], entry) < 0) low = middle + 1;
      else high = middle;
    }
    queue.splice(low, 0, entry);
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
    if (!node) throw codedError('ECONFLICT', 'Revision history changed');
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
      return { anchor: null, deltas, isDeep: true };
    }
    deltas.push(node.data);
    node = await loadRevision(load, node.parents[0]);
  }
  return { anchor: node, deltas, bytes, isDeep: false };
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
const replayStates = (read, config) => {
  const states = new Map();
  return async (hash) => {
    const rebuilt = await rebuildRevision(hash, read, states, config);
    if (!rebuilt) throw codedError('ECONFLICT', 'Revision history changed');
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
const findMergeBase = async (
  left,
  right,
  load,
  maxSearch = REVISION_DEFAULTS.maxSearch,
) => {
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
// objects merge per field, anything else changed on both sides conflicts
const mergeRevisionValue = (base, left, right, path, conflicts) => {
  if (sameRevisionValue(left, right)) return left;
  if (sameRevisionValue(left, base)) return right;
  if (sameRevisionValue(right, base)) return left;
  const isBaseMergeable = base === REVISION_ABSENT || isPlainObject(base);
  const isMergeable = isPlainObject(left) && isPlainObject(right);
  if (!isBaseMergeable || !isMergeable) {
    conflicts.push(path);
    return left;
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
    const value = mergeRevisionValue(before, ours, theirs, place, conflicts);
    if (value !== REVISION_ABSENT) result[key] = value;
  }
  return result;
};

const mergedSchema = (left, right) => {
  if (left === right || right === null) return left;
  if (left === null) return right;
  return Math.max(left, right);
};

const mergeRevisions = async (identity, left, right, load, config) => {
  const limits = revisionLimits(config);
  const leftNode = await loadRevision(load, left);
  const rightNode = await loadRevision(load, right);
  if (leftNode === null || rightNode === null) {
    return { conflicts: [[]], reason: 'missing' };
  }
  if (left === right) return { hash: left, node: leftNode };
  const search = await findMergeBase(left, right, load, limits.maxSearch);
  const { base, reason } = search;
  if (base === null) return { conflicts: [[]], reason };
  if (base === left) return { hash: right, node: rightNode };
  if (base === right) return { hash: left, node: leftNode };
  const ancestor = await reconstruct(base, load, limits);
  const ours = await reconstruct(left, load, limits);
  const theirs = await reconstruct(right, load, limits);
  const isMissing = ancestor === null || ours === null || theirs === null;
  if (isMissing) return { conflicts: [[]], reason: 'missing' };
  const conflicts = [];
  const state = mergeRevisionValue(ancestor, ours, theirs, [], conflicts);
  if (conflicts.length > 0) return { conflicts, reason: 'conflict' };
  if (!isRevisionState(state)) return { conflicts: [[]], reason: 'conflict' };
  const schema = mergedSchema(leftNode.schema, rightNode.schema);
  const parents = [left, right];
  return createRevision(identity, state, parents, schema, load, limits);
};

const noMerge = (reason) => ({ conflicts: [[]], reason });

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
    if (!node) throw codedError('ECONFLICT', 'Revision history changed');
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
const versionMergeBase = async (
  left,
  right,
  load,
  maxSearch = REVISION_DEFAULTS.maxSearch,
) => {
  const leftNode = await loadRevision(load, left);
  const rightNode = await loadRevision(load, right);
  if (leftNode === null || rightNode === null) {
    return { base: null, reason: 'missing' };
  }
  const meet = meetClocks(leftNode.clock.seen, rightNode.clock.seen);
  if (isEmptyClock(meet)) return { base: null, reason: 'unrelated' };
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
  Number.isSafeInteger(entry.time) &&
  entry.time >= 0 &&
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
    if (
      !isUuid(epoch) ||
      !Number.isSafeInteger(start) ||
      start < 0 ||
      start > expected
    ) {
      return false;
    }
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

  async #reset(sequence) {
    this.epoch = createUuid();
    this.sequence = sequence;
    this.#clear();
    const marker = { epoch: this.epoch, start: sequence };
    await writeJsonState(this.#files, JOURNAL_FOLDER, 'epoch.json', marker);
    const names = await this.#files.list(JOURNAL_FOLDER);
    for (let i = 0; i < names.length; i++) {
      const name = names[i];
      if (segmentNumber(name) >= 0 || /^changes-tail-\d+\.json$/.test(name)) {
        await this.#files.remove(JOURNAL_FOLDER, name);
      }
    }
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
    if (!Number.isSafeInteger(seq) || seq < 0 || seq > this.sequence) {
      return true;
    }
    if (seq < this.#earliest - 1) return true;
    const first = this.#items.get(seq + 1)?.entry;
    return Boolean(first && first.time < Date.now() - this.#ageMs);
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
    audit: fields.audit ?? null,
    audited: fields.audited,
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

const SLOT = /^[0-9a-f]{64}$/;

const recordFolder = (slot) => `${RECORDS_FOLDER}/${slot.slice(0, 2)}`;

const isNodeTime = (time) => Number.isSafeInteger(time) && time >= 0;

const nodeFolder = (slot) => `${REVISIONS_FOLDER}/${slot.slice(0, 2)}/${slot}`;

// Flat names: an import's bodies and the list its publication moves
const stagedName = (stage, hash) => `${stage}.${hash}.json`;
const stagedList = (stage) => `${stage}.json`;

const recordHeader = (meta) => {
  const header = {};
  const keys = Object.keys(meta);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    if (key === 'checksum' || key === 'audit') continue;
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
  const { heads, sync, audit, encrypted, checksum } = meta;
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
  if (audit !== null && !isDigest(audit)) throw corrupted(id, 'audit');
  if (meta.audited !== (audit !== null)) {
    throw corrupted(id, 'audit link');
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

// Links a created envelope to its audit block, ready for RecordFiles.write
const prepareRecord = (envelope, audit) => {
  const { meta, state, stored } = envelope;
  meta.audit = audit;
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
  #verifyAudit = null;

  constructor(files, options = {}) {
    this.#files = files;
    this.#cacheLimit = options.cacheEntries ?? 256;
    this.#byteLimit = options.cacheBytes ?? 8 * 1024 * 1024;
    this.#access = options.keys ? keyAccess(options.keys) : null;
    this.#entities = options.entities ?? null;
    this.#verifyRecord = options.verifyRecord ?? null;
    this.#verifyAudit = options.verifyAudit ?? null;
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
    this.#forget(id);
    if (
      this.#cacheLimit === 0 ||
      envelope.meta.encrypted ||
      bytes > this.#byteLimit
    ) {
      return;
    }
    this.#cache.set(id, { envelope, bytes, head: null });
    this.#cacheBytes += bytes;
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
    await this.#verifyAudit?.(id, envelope);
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
      const time = isNodeTime(stored.time) ? stored.time : null;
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

  async writeNode(id, hash, node, record) {
    const text = await this.sealNode(id, hash, node, record);
    await this.writeSealedNode(id, hash, text);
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
        if (error?.code === 'ESTALE' || error?.code === 'ECLOSED') throw error;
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
    const meta = (await this.inspect(id))?.meta;
    return `${meta?.seq ?? 0}:${this.removals(id)}`;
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
    const read = load ?? memoLoad((hash) => this.readNode(meta.id, hash, meta));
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
          return SLOT.test(slot) && slot.startsWith(shard) && slot > after;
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
const ENTITY_STRATEGIES = ['mutable', 'immutable', 'versioned'];
const SIGN_POLICIES = [false, 'optional', 'required'];
const SYNC_POLICIES = ['local', 'snapshot', 'history'];
const ARRAY_CRDTS = ['g-set', 'or-set', 'rw-set', 'mv', 'rga'];
const SCHEMA_NAME = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const SYSTEM_ENTITIES = ['contract'];
const ENTITY_OPTIONS = new Set([
  'strategy',
  'version',
  'indexes',
  'audit',
  'strict',
  'sign',
  'encrypt',
  'authority',
  'sync',
  'retention',
  'bounds',
  'conflicts',
  'scope',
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
  isAudited = false;
  sign = false;
  encrypt = '';
  authority = null;
  sync = 'snapshot';
  retention = 'state';
  bounds = null;
  conflicts = null;
  scope = 'default';
  isStrict = false;

  constructor(name, raw, names = new Set()) {
    this.name = name;
    const options = entityOptions(raw, names);
    const audit = options.audit;
    const strict = options.strict;
    if (
      (audit !== undefined && typeof audit !== 'boolean') ||
      (strict !== undefined && typeof strict !== 'boolean')
    ) {
      throw schemaError(`Invalid settings of ${name}`);
    }
    this.strategy = options.strategy ?? 'mutable';
    this.version = options.version ?? 1;
    if (options.indexes !== undefined && !Array.isArray(options.indexes)) {
      throw schemaError(`Invalid indexes of ${name}`);
    }
    this.indexes = copyJson(options.indexes ?? []);
    this.isAudited = options.audit === true;
    this.sign = options.sign ?? false;
    this.encrypt = options.encrypt ?? '';
    this.authority = options.authority ?? null;
    const isVersioned = this.strategy === 'versioned';
    this.sync = options.sync ?? (isVersioned ? 'history' : 'snapshot');
    this.retention = options.retention ?? (isVersioned ? 'full' : 'state');
    this.bounds = options.bounds ?? null;
    // Checked at open against the registered resolvers (conflicts.js)
    const conflicts = options.conflicts ?? null;
    const isPolicy = isPlainObject(conflicts);
    this.conflicts = isPolicy ? Object.freeze({ ...conflicts }) : conflicts;
    this.scope = options.scope ?? 'default';
    this.isStrict = options.strict === true;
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

const checkEntity = (entity, names) => {
  if (!ENTITY_STRATEGIES.includes(entity.strategy)) {
    throw schemaError(`Unknown strategy of ${entity.name}`);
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
    const options = { fields: {}, strategy: 'immutable', audit: true };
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

const conflictError = (message) => codedError('ECONFLICT', message);

// What a write says of a session or a base that is gone. Read at call
// time: the bundle defines the editing module after this one
const isGoneError = (error) =>
  error?.message === 'Unknown edit session' ||
  (error?.code === 'ECONFLICT' &&
    error.message === editBaseUnavailable().message);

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
    changedPaths(before[key], after[key], place.concat(key), found);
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
    let from = source;
    const last = path.length - 1;
    for (let i = 0; i < last; i++) {
      const key = path[i];
      if (!isPlainObject(to[key])) to[key] = {};
      to = to[key];
      from = from?.[key];
    }
    const value = from?.[path[last]];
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

  // A view locked with its store holds no record data: the app reads a new
  // view after unlock
  #assertOpen() {
    if (this.#isLocked) throw lockedError();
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
      if (this.#entity.strategy === 'versioned') this.#prepareEdit(true);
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
    if (this.#isDisposed) {
      throw codedError('ECLOSED', `Record view ${this.#id} is disposed`);
    }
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

  // Sessions end with the view; a failure only leaves them to expire
  #releaseSessions() {
    const opening = this.#opening;
    const reservation = this.#reservation;
    this.#forgetEdit();
    this.#reservation = null;
    const release = (session) => session?.release().catch(() => {});
    opening?.then(release, () => {});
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
    let listeners = this.#listeners.get(name);
    if (!listeners) {
      listeners = new Set();
      this.#listeners.set(name, listeners);
    }
    listeners.add(listener);
    return this;
  }

  off(name, listener) {
    if (listener) this.#listeners.get(name)?.delete(listener);
    else this.#listeners.delete(name);
    return this;
  }

  dispose() {
    this.#isDisposed = true;
    this.#listeners.clear();
    this.#releaseSessions();
    this.#storage.releaseView(this.#id, this);
  }

  // The store locked: drop decrypted and pending data, tell listeners once
  // and stop receiving changes
  [LOCK_VIEW]() {
    if (this.#isLocked) return;
    this.#isLocked = true;
    this.#refreshing = null;
    this.#data = null;
    this.#pending.clear();
    this.#baseRevision = null;
    this.#emit('locked', { id: this.#id });
    this.dispose();
  }

  #emit(name, event) {
    const listeners = this.#listeners.get(name);
    if (!listeners) return;
    for (const listener of listeners) {
      try {
        listener(event);
      } catch (error) {
        queueMicrotask(() => {
          throw error;
        });
      }
    }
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
      throw new RangeError('Too many index keys for one record');
    }
  }
  if (keys.size === 0 && Array.isArray(value)) keys.add(TAG_MISSING);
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
      throw new RangeError('Too many index keys for one record');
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
      throw new RangeError('Too many reference keys for one record');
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
    const ids = collectIds(matchedSets(table, query), after, limit, this.slots);
    const truncated = ids.length > limit;
    return { ids: truncated ? ids.slice(0, limit) : ids, truncated };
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
// IndexedDB index that falls back to memory. Records come from `source`.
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

  // A persisted index matching the storage sequence follows commits from
  // open; any other one is rebuilt on first use
  async adopt() {
    try {
      await this.backend.open();
    } catch {
      return;
    }
    if (this.backend.generation === this.source.generation()) {
      this.ready ??= Promise.resolve();
    }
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
      await this.backend.open();
      if (this.backend.generation !== target) {
        await this.backend.build(this.records(), target);
      }
    } catch (error) {
      if (this.backend instanceof MemoryIndex) throw error;
      this.backend.close();
      this.backend = new MemoryIndex();
      await this.backend.build(this.records());
    }
  }

  async lookup(name, query) {
    await this.ensure();
    if (query.bounds && this.backend.unordered.has(name)) return null;
    return this.backend.lookup(name, query);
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
  // index is current, so the caller only has to compare scopes.
  async conflicts(entity, data, id) {
    const unique = this.definitionsOf(entity).filter((item) => item.unique);
    const found = [];
    if (unique.length === 0) return found;
    await this.ensure();
    for (const definition of unique) {
      const { name } = definition;
      for (const key of uniqueEntries(definition, data)) {
        const ids = await this.backend.conflicts(name, key, id);
        for (const other of ids) found.push([name, other]);
      }
    }
    return found;
  }

  usage() {
    return this.backend.usage();
  }

  close() {
    return this.backend.close();
  }
}

// index-idb.js

// A new domain when the entry layout changes: old databases rebuild
const IDB_DOMAIN = 'gs:index:5';
const IDB_VERSION = 3;
const IDB_BATCH = 200;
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

const distinctIdbIds = async (request, limit, after) => {
  const ids = new Set();
  await idbWalk(request, (cursor) => {
    const [, , slot, id] = cursor.key;
    if (after === undefined || slot > after) ids.add(id);
    return ids.size <= limit;
  });
  return [...ids];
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

// Up to IDB_BATCH distinct ids in slot order after `after`, and the slot of
// the last one
const idbSlotPage = async (store, name, matches, after) => {
  const hasAfter = after !== undefined;
  const range = hasAfter ? IDBKeyRange.lowerBound(after, true) : undefined;
  const ids = [];
  let last = after;
  await idbWalk(store.index('slot').openKeyCursor(range), (cursor) => {
    const [index, key, slot, id] = cursor.primaryKey;
    if (index === name && matches(key) && id !== ids.at(-1)) {
      ids.push(id);
      last = slot;
    }
    return ids.length < IDB_BATCH;
  });
  return { ids, last };
};

const idbTextLookup = async (store, name, query, limit) => {
  const ranges = query.tokens.map((token) =>
    idbExact(name, encodeKey([token]), query.after),
  );
  if (query.mode === 'or') {
    const found = new Set();
    for (let i = 0; i < ranges.length && found.size <= limit; i++) {
      const ids = await distinctIdbIds(store.openKeyCursor(ranges[i]), limit);
      for (const id of ids) found.add(id);
    }
    return { ids: [...found], truncated: found.size > limit };
  }
  if (ranges.length === 0) return { ids: [], truncated: false };
  const counts = await Promise.all(
    ranges.map((range) => idbRequest(store.count(range))),
  );
  const smallest = counts.indexOf(Math.min(...counts));
  const sample = await distinctIdbIds(
    store.openKeyCursor(ranges[smallest]),
    limit,
  );
  const ids = [];
  for (let i = 0; i < sample.length && i < limit; i++) {
    const id = sample[i];
    const slot = recordSlot(id);
    const checks = query.tokens.map((token) =>
      idbRequest(store.getKey([name, encodeKey([token]), slot, id])),
    );
    const present = await Promise.all(checks);
    if (present.every(Boolean)) ids.push(id);
  }
  return { ids, truncated: sample.length > limit };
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

const idbRowBytes = (store) =>
  new Promise((resolve, reject) => {
    let total = 0;
    const cursor = store.openCursor();
    cursor.onerror = () => reject(cursor.error);
    cursor.onsuccess = () => {
      const row = cursor.result;
      if (!row) {
        resolve(total);
        return;
      }
      total += JSON.stringify(row.value).length;
      row.continue();
    };
  });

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
      if (page.ids.length < IDB_BATCH) return;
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
      const ids = range
        ? await distinctIdbIds(store.openKeyCursor(range), limit, query.after)
        : [];
      return { ids, truncated: ids.length > limit };
    });
    const { ids, truncated } = result;
    return { ids: truncated ? ids.slice(0, limit) : ids, truncated };
  }

  async conflicts(name, key, id) {
    const read = (store) =>
      distinctIdbIds(store.openKeyCursor(idbExact(name, key)), Infinity);
    const ids = await this.read(read);
    return ids.filter((item) => item !== id);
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

// usage.js

// Storage consumption by area over the common filesystem interface

const TOP_AREAS = new Map([
  ['records', 'records'],
  ['revisions', 'revisions'],
  ['staging', 'temporary'],
  ['journal', 'journals'],
  ['keys', 'keys'],
  ['state', 'metadata'],
  ['sync', 'metadata'],
  ['replicas', 'metadata'],
  ['edits', 'metadata'],
  ['conflicts', 'metadata'],
]);

const BINARY_AREAS = new Map([
  ['bodies', 'binaries'],
  ['sealed', 'binaries'],
  ['manifests', 'binaries'],
  ['pins', 'binaries'],
  ['pending', 'drafts'],
]);

const MAX_UNRECOGNIZED = 100;

const emptyArea = (medium = 'files') => ({
  medium,
  files: 0,
  logical: 0,
  observable: 0,
  allocated: 0,
  estimated: false,
});

const usageAreas = () => ({
  records: emptyArea(),
  revisions: emptyArea(),
  binaries: emptyArea(),
  drafts: emptyArea(),
  audit: emptyArea(),
  checkpoints: emptyArea(),
  indexes: emptyArea(),
  keys: emptyArea(),
  journals: emptyArea(),
  metadata: emptyArea(),
  temporary: emptyArea(),
  unrecognized: { ...emptyArea(), paths: [] },
});

const auditAreaOf = (parts) => {
  if (parts[1] !== 'periods') return 'audit';
  return parts[2] === 'scan' ? 'temporary' : 'checkpoints';
};

// Bodies keep the body id in the folder name, the name or the name sans .bin
const bodyIdOf = (parts, name) => parts[3] ?? name.replace(/\.bin$/, '');

const binaryAreaOf = (parts, name, drafts) => {
  const area = BINARY_AREAS.get(parts[2]) ?? 'unrecognized';
  if (parts[2] !== 'bodies') return area;
  return drafts.has(`${parts[1]}/${bodyIdOf(parts, name)}`) ? 'drafts' : area;
};

const areaOf = (parts, name, drafts) => {
  if (name.startsWith(TEMP_PREFIX)) return 'temporary';
  if (parts[0] === 'audit') return auditAreaOf(parts);
  if (parts[0] === 'binaries') return binaryAreaOf(parts, name, drafts);
  return TOP_AREAS.get(parts[0]) ?? 'unrecognized';
};

const addFile = (area, entry) => {
  area.files++;
  area.logical += entry.size;
  area.observable += entry.size;
  const { allocated } = entry;
  const isKnown = area.allocated !== null && Number.isFinite(allocated);
  area.allocated = isKnown ? area.allocated + allocated : null;
};

// Receipts name the bodies that are still drafts, so they are walked first
const pendingFirst = (a, b) =>
  Number(b.name === 'pending') - Number(a.name === 'pending');

const walkFiles = async (files, parts, visit, signal) => {
  signal?.throwIfAborted();
  const entries = await files.measure(
    parts.length > 0 ? parts.join('/') : undefined,
  );
  if (parts[0] === 'binaries' && parts.length === 2) entries.sort(pendingFirst);
  for (const entry of entries) {
    if (entry.kind === 'folder') {
      await walkFiles(files, [...parts, entry.name], visit, signal);
    } else {
      visit(parts, entry);
    }
  }
};

// Measures every file of the root, one directory read at a time and without
// locks: the result is advisory and writers are never blocked
const measureUsage = async (files, { signal } = {}) => {
  const areas = usageAreas();
  const drafts = new Set();
  const unknown = new Set();
  const visit = (parts, entry) => {
    const { name } = entry;
    if (parts[0] === 'binaries' && parts[2] === 'pending') {
      if (name.endsWith('.json')) {
        drafts.add(`${parts[1]}/${name.slice(0, -5)}`);
      }
    }
    const key = areaOf(parts, name, drafts);
    addFile(areas[key], entry);
    if (key !== 'unrecognized' || unknown.size >= MAX_UNRECOGNIZED) return;
    unknown.add([...parts, name].slice(0, 3).join('/'));
  };
  await walkFiles(files, [], visit, signal);
  areas.unrecognized.paths = [...unknown].sort();
  return areas;
};

const sumKnown = (areas, field) => {
  let total = null;
  for (const area of Object.values(areas)) {
    if (Number.isFinite(area[field])) total = (total ?? 0) + area[field];
  }
  return total;
};

const totalUsage = (areas) => {
  const list = Object.values(areas);
  const fields = ['logical', 'observable', 'allocated'];
  const isPartial = list.some((a) => fields.some((f) => a[f] === null));
  return {
    files: sumKnown(areas, 'files') ?? 0,
    logical: sumKnown(areas, 'logical'),
    observable: sumKnown(areas, 'observable'),
    allocated: sumKnown(areas, 'allocated'),
    estimated: list.some((a) => a.estimated),
    partial: isPartial,
  };
};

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

// One hash per candidate, at most QUERY_MAX_CANDIDATES
const idsBySlot = (ids) => {
  const pairs = ids.map((id) => ({ id, slot: recordSlot(id) }));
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
    if (!found.truncated) return idsBySlot(found.ids);
    // Key order can omit earlier slots. Stream distinct matching ids in slot
    // order and let the bounded result window select the requested page.
    const { backend } = indexSet;
    return backend.scanIds(plan.name, plan.lookup, this.observe);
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

const sign = async (privateKey, domain, value) => {
  assertKey(privateKey, 'sign', 'private');
  const data = signedBytes(domain, value);
  const signature = await crypto.subtle.sign(ECDSA_PARAMS, privateKey, data);
  return cryptoBase64Url(signature);
};

const verify = async (publicKey, domain, value, signature) => {
  assertKey(publicKey, 'sign', 'public');
  const data = signedBytes(domain, value);
  const isText = typeof signature === 'string';
  if (!isText || signature.length !== CRYPTO_SIGNATURE_LENGTH) return false;
  let bytes;
  try {
    bytes = cryptoFromBase64Url(signature);
  } catch {
    return false;
  }
  return crypto.subtle.verify(ECDSA_PARAMS, publicKey, bytes, data);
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

const isEpoch = (value) => Number.isSafeInteger(value) && value >= 0;

const isProtectionStep = (value) => {
  if (!isPlainObject(value) || !isEpoch(value.epoch)) return false;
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
  if (!isEpoch(record.epoch) || !isKeyEntry(record, isPair)) return false;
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
const endorsedLink = (record, from, to) => {
  const { id, purpose, algorithm } = record;
  const source = { version: from.version, publicKey: from.publicKey };
  const target = { version: to.version, publicKey: to.publicKey };
  return { id, purpose, algorithm, from: source, to: target };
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
  const created = new Date().toISOString();
  const { epoch, sealed, key } = target;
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
  const publicPart = toExtractable(material.publicKey, purpose, 'public');
  const privatePart = toExtractable(material.privateKey, purpose, 'private');
  const parts = await Promise.all([publicPart, privatePart]);
  return { publicKey: parts[0], privateKey: parts[1], secretKey: null };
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

const waitOrAbort = async (promise, signal) => {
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
    this.#files = files;
    this.#initialKey = unlockKey;
    this.#validateUnlock = validateUnlock;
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
      await waitOrAbort(this.#unlocked.promise, signal);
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
        if (record !== null && record.purpose !== purpose) {
          throw codedError(
            'ECONFLICT',
            `Key ${id} has purpose ${record.purpose}`,
          );
        }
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
    await this.#ready();
    const record = await this.#read(id);
    if (record === null) throw codedError('ENOTFOUND', `Key not found: ${id}`);
    const entry = selectEntry(record, options.version);
    if (entry.publicKey === null) {
      throw codedError('EINVALID', `Key ${id} is secret`);
    }
    await this.#checkTrusted(record, entry);
    const publicKey = await this.#publicKeyOf(record, entry);
    return exportKey(publicKey, format);
  }

  rotate(id, options = {}) {
    keyFileName(id);
    const change = () =>
      this.#change(id, async () => {
        const record = await this.#read(id);
        if (record === null) {
          throw codedError('ENOTFOUND', `Key not found: ${id}`);
        }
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
        this.#opening = null;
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

  // The constructor key unlocks a sealed root or seals a root without keys
  async #adopt(hasKeys) {
    const unlockKey = this.#initialKey;
    const protection = this.#protection;
    if (protection.sealed) {
      if (unlockKey === null) return;
      const isMatch = await openCheck(unlockKey, protection);
      if (!isMatch) throw codedError('EKEY', 'Wrong unlock key');
      this.#begin('unlocked', unlockKey);
      return;
    }
    if (unlockKey === null) {
      this.#begin('unprotected', null);
      return;
    }
    if (hasKeys) {
      throw codedError('EINVALID', 'Existing keys are not protected');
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

  // The key opens the protection in force: its epoch is noted with it
  #begin(state, unlockKey) {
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

  // Locking: drop the key and plaintext at once, then drain key use,
  // re-protection and the hooks; a lock never waits inside a key use
  #beginLock() {
    if (this.#state !== 'unlocked') return;
    this.#state = 'locked';
    this.#unlockKey = null;
    this.#keyEpoch = -1;
    this.#changes++;
    this.#session.controller.abort(lockedError());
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
    if (this.#state === 'unlocked') this.#state = 'locked';
    this.#unlockKey = null;
    this.#keyEpoch = -1;
    this.#changes++;
    this.#session.controller.abort(lockedError());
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
  // excludes re-protection
  // A mutation queued behind a transition that failed to settle would
  // write under a protection that is no longer the one on disk: it fails
  // with ELOCKED instead, and its caller recovers first. Recovery is not
  // started here, as it needs the exclusive lock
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
      if (record.purpose !== purpose) {
        throw codedError(
          'ECONFLICT',
          `Key ${id} has purpose ${record.purpose}`,
        );
      }
      return this.#materialize(record, record);
    });
  }

  async #exportPrivate(id, format, version) {
    this.#checkOpen();
    const record = await this.#read(id);
    if (record === null) throw codedError('ENOTFOUND', `Key not found: ${id}`);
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
    if (this.#session !== session || session.view.signal.aborted) {
      throw lockedError();
    }
    return exported;
  }

  async #use(named, task) {
    const session = bindings.get(named);
    if (session === undefined) throw new TypeError('Unknown named keys');
    if (this.#state === 'unlocked' && !this.#isValid()) throw lockedError();
    const isCurrent = () =>
      session === this.#session.view && !session.signal.aborted;
    if (!isCurrent()) throw lockedError();
    const result = await this.#track((async () => task(named))());
    if (!isCurrent()) throw lockedError();
    return result;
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
    const target = { epoch, sealed, key };
    const created = await createEntry(id, purpose, version, keys, target);
    const signatures = await endorse(previous, created, endorser, keys);
    const entry = { ...created, ...signatures };
    const record = recordOf(id, purpose, epoch, entry, history);
    const loaded = await this.#importEntry(record, entry, key);
    if (this.#session !== session || session.view.signal.aborted) {
      throw lockedError();
    }
    const name = keyFileName(id);
    await writeJsonState(this.#files, KEYS_FOLDER, name, record);
    this.#forget(id);
    // The record stays written; only a key of the current session is kept
    if (this.#session !== session || session.view.signal.aborted) {
      throw lockedError();
    }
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
    if (this.#session !== session || session.view.signal.aborted) {
      throw lockedError();
    }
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
  const publicKeyOf = async (wanted) => (wanted === version ? publicKey : null);
  const fields = { keyId, version, epoch, publicKey, isStored: false };
  return { ...fields, use, loadPublic, resolve, publicKeyOf };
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
  const publicKeyOf = (wanted) => storedPublic(store, keyId, wanted);
  const fields = { keyId, version, epoch, publicKey, isStored: true };
  return { ...fields, use, loadPublic, resolve: pin, publicKeyOf };
};

// `resolve` gives the version every signature names and its public key,
// null while the key store has no such key; `publicKeyOf` verifies one
// version of the signer's key id only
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

// A resolver of a key id and version to that version's public key, in any
// lock state; a missing or unknown version resolves to null
const publicKeysOf = (store) => (id, version) =>
  storedPublic(store, id, version);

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
    const frames = new Uint8Array(cipherBytes(end - first));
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
      const aad = sectorAad(ctx, index, tag);
      const frame = await withKey(ctx, (key) => sealBytes(key, plain, aad));
      frames.set(frame, cipherBytes(index - first));
    }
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
  const operate = async (folder, body, create, plain, encrypted, isChange) => {
    const keyId = await policy(folder, create);
    if (!keyId) return plain();
    const run = async () => {
      const opened = await openBody(folder, body, keyId, create);
      return encrypted(opened);
    };
    const step = isChange ? () => files.protect(run) : run;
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
      true,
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
      true,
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

const binaryMissing = () => codedError('ENOTFOUND', 'Binary is unavailable');

const binaryBusy = () => codedError('EBUSY', 'Binary is in use');

const binaryLocked = () => codedError('ELOCKED', 'Storage is locked');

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
  const isSize =
    size === undefined || (Number.isSafeInteger(size) && size >= 0);
  if (!isSegment(namespace) || binaryIdentity(ref) === null || !isSize) {
    throw new TypeError('Invalid binary reference');
  }
  if (size === undefined) return { namespace, hash, digest };
  return { namespace, hash, digest, size };
};

const binaryPreviewReference = (ref) => {
  if (!isPlainObject(ref)) throw new TypeError('Invalid binary preview');
  const { namespace, id, size } = ref;
  const isSize = Number.isSafeInteger(size) && size >= 0;
  if (!isSegment(namespace) || !isUuid(id) || !isSize) {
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
  const isLength = Number.isSafeInteger(value) && value >= 0;
  if (!isLength || value > maximum) throw new RangeError('Invalid range');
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
  const isSize = Number.isSafeInteger(size) && size >= 0;
  const isShape = isSize && binaryIsChunkSize(chunkSize) && isDigest(digest);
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

// A manifest-bound draft confirms whole chunks and keeps unverified pieces
// apart as fragments.
const binaryReceipt = (value, manifest, namespace, body) => {
  const { hash, size, length, chunkSize, ranges, fragments } = value;
  const isSize = size === null || (Number.isSafeInteger(size) && size >= 0);
  const isLength = Number.isSafeInteger(length) && length >= 0;
  const isBounded = isSize && isLength && (size === null || length <= size);
  const isFormat = value.version === BINARY_VERSION && isBounded;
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
  return { namespace, body, ...fields, ranges, fragments };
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
  const readBlock = async (range) => {
    const bytes = await read(range);
    if (bytes.byteLength !== readLength(range)) {
      throw codedError('ECORRUPT', 'Incomplete binary read');
    }
    return bytes;
  };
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

const binaryHold = async (files, key) => {
  const acquired = Promise.withResolvers();
  const released = Promise.withResolvers();
  const hold = () => {
    acquired.resolve();
    return released.promise;
  };
  const held = files.lock(key, 'shared', hold);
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
    const release = budget?.reserve(size);
    try {
      const bytes = await source.read(source.position, size);
      if (bytes.byteLength !== size) {
        throw codedError('ECORRUPT', 'Incomplete binary read');
      }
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

const binaryWriteReceipt = (files, receipt, signal) => {
  const { namespace, body, hash, size, length, chunkSize } = receipt;
  const { manifest, ranges, fragments } = receipt;
  const checksum = manifest === null ? null : manifestChecksums.get(manifest);
  if (checksum === undefined) throw new Error('Binary manifest is missing');
  const value = { version: BINARY_VERSION, hash, size, length, chunkSize };
  const state = { ...value, manifest: checksum, ranges, fragments };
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
// publication is one protected boundary inside the descriptor lock
const binaryPublish = (files, receipt, rechunk, signal) => {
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

const binaryDropSealed = (files, descriptor, options) => {
  const { namespace, body } = descriptor;
  const ref = binaryRefOf(descriptor);
  const drop = async (isFree) => {
    if (!isFree) return 'busy';
    const current = await binaryReadDescriptor(files, ref);
    if (current === null || current.body !== body) return 'missing';
    const name = binaryFileName(ref);
    if (options.protectPin) {
      const pin = await files.read(binaryFolder(namespace, 'pins'), name);
      if (pin !== undefined) return 'pinned';
    }
    if (options.remoteAvailable) {
      const isAvailable = await options.remoteAvailable(binaryRefOf(current));
      if (isAvailable !== true) return 'local-only';
    }
    // The held locks keep what was read; the callback stays outside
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
let binaryLockReader = null;
let binaryLockDraft = null;

const binaryCloseLocked = (handle) =>
  binaryLockReader(handle) ?? binaryLockDraft(handle);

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
    binaryLockReader = (reader) => {
      if (!(#owner in reader)) return null;
      reader.#isLocked ||= reader.#closing === null;
      return reader.close();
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
      const bytes = await read;
      if (bytes.byteLength !== length) {
        throw codedError('ECORRUPT', 'Incomplete binary read');
      }
      return bytes;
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

  static {
    binaryLockDraft = (draft) => {
      if (!(#context in draft)) return null;
      draft.#isLocked ||= draft.#closing === null;
      return draft.close();
    };
  }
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

  #mutate(fn) {
    return this.#files.lock(this.#key, 'exclusive', fn);
  }

  // A body write or truncate and its receipt form one protected boundary
  #change(fn, signal) {
    const files = this.#files;
    return this.#mutate(() => files.protect(fn, { signal }));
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
        const { binary } = this.#files;
        const chunk = await binary.read(
          this.#bodies,
          this.id,
          first,
          limit - first,
        );
        if (chunk.byteLength !== limit - first) {
          throw codedError('ECORRUPT', 'Incomplete binary read');
        }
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
    const bytes = await this.#files.binary.read(
      this.#bodies,
      this.id,
      offset,
      length,
    );
    if (bytes.byteLength !== length) {
      throw codedError('ECORRUPT', 'Incomplete binary read');
    }
    return bytes;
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
        return { read, position: offset, end };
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
    if (this.#sealing) throw binaryBusy();
    this.#sealing = this.#sealOnce(options);
    return this.#track(this.#sealing);
  }

  async #sealOnce(options) {
    try {
      return await this.#seal(options);
    } finally {
      this.#sealing = null;
    }
  }

  // Under the exclusive mutation lock the draft is frozen, its descriptor
  // is published and then its receipt is retired: three protected
  // boundaries, with authorize and published called between them
  async #seal({ signal, authorize, published }) {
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
          const { binary } = this.#files;
          const bytes = await binary.read(
            this.#bodies,
            this.id,
            offset,
            length,
          );
          if (bytes.byteLength !== length) {
            throw codedError('ECORRUPT', 'Incomplete binary read');
          }
          return bytes;
        } finally {
          release();
        }
      };
      await binaryAuthorize(authorize, binaryRefOf(receipt), read);
      const rechunk = (chunkSize) =>
        this.#scan({ ...receipt, chunkSize, manifest: null }, null, signal);
      const descriptor = await binaryPublish(files, receipt, rechunk, signal);
      signal?.throwIfAborted();
      await published?.(binaryRefOf(receipt));
      const retire = () => binaryRemoveReceipt(files, this.namespace, this.id);
      await files.protect(retire);
      const { body, manifest } = descriptor;
      this.#reader = new BinaryReader(
        this.#context,
        body,
        binaryRefOf(descriptor),
        this.#release,
        manifest,
      );
      this.#release = null;
    };
    await this.#mutate(seal);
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
    const context = { files: this.#files, budget, handles, hashed };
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
      this.#lockClosing.push(binaryCloseLocked(handle));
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

  // An operation on an encrypted namespace starts when keys are unlocked,
  // and starts again if a lock ends its session. It waits holding nothing,
  // no handle slot either, cancelled by its signal or by store close; with
  // `wait: false` it fails at once with ELOCKED instead
  // Whether the namespace's handles live in a key session: storage keys
  // transfers by the same decision
  [BINARY_PROTECTED](namespace) {
    return this.#keys !== null && this.#files.cipher.isEncrypted(namespace);
  }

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
    const closed = this.#closed.signal;
    const { signal } = options;
    const wait = signal ? AbortSignal.any([signal, closed]) : closed;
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
    const release = await binaryHold(this.#files, retention);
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
      const prepared = await this.#files.lock(key, 'exclusive', create);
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
      return { manifest, recovery, chunkSize };
    }
    const expected = receipt.manifest;
    const isSizeConflict = size !== null && receipt.size !== size;
    const isSameManifest =
      expected !== null && binarySameManifest(expected, manifest ?? expected);
    const isHashConflict = hash !== undefined && hash !== receipt.hash;
    if (isSizeConflict || isHashConflict) {
      throw codedError('ECONFLICT', 'Binary draft options conflict');
    }
    if (manifest !== null && !isSameManifest) {
      throw codedError('ECONFLICT', 'Binary draft options conflict');
    }
    const restored =
      recover && expected !== null
        ? await this.#recover(receipt, signal)
        : recovery;
    const { chunkSize } = receipt;
    return { manifest: expected, recovery: restored, chunkSize };
  }

  // Bytes present after a crash but absent from the receipt are suspect: only
  // a matching manifest chunk hash may confirm them
  async #recover(receipt, signal) {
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
    const chunkHash = binaryChunkHash(manifest);
    for (let index = 0; index < chunks.length; index++) {
      signal?.throwIfAborted();
      const start = index * chunkSize;
      const end = Math.min(start + chunkSize, manifest.size);
      if (end > physical) break;
      if (binaryContains(ranges, start, end)) continue;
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
    if (confirmed === 0) return recovery;
    const next = { ...receipt, length, ranges, fragments };
    await binaryWriteReceipt(files, next, signal);
    return recovery;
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

  async #drop(ref, options) {
    this.#check();
    const found = await this.#find(binaryReference(ref));
    if (found === null) return false;
    const files = this.#files;
    const status = await binaryDropSealed(files, found, options);
    if (status === 'busy') throw binaryBusy();
    if (status === 'pinned') {
      throw codedError('ECONFLICT', 'Pinned binary cannot be evicted');
    }
    if (status === 'local-only') {
      throw codedError(
        'EUNAVAILABLE',
        'Eviction requires an available remote copy',
      );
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
    const drop = () => this.#drop(ref, { protectPin: true, remoteAvailable });
    return this.#files.lock('records', 'exclusive', drop);
  }

  async remove(ref) {
    const drop = () => this.#drop(ref, { protectPin: true });
    return this.#files.lock('records', 'exclusive', drop);
  }

  async discard(options) {
    this.#check();
    const { namespace, id } = options;
    const bodies = binaryFolder(namespace, 'bodies');
    if (!isUuid(id)) throw new TypeError('Invalid binary id');
    const key = binaryMutationKey(namespace, id);
    // A body published before its receipt was retired stays published
    const remove = async () => {
      const files = this.#files;
      const receipt = await binaryReadReceipt(files, namespace, id);
      if (receipt === null) return 'missing';
      const current =
        receipt.manifest === null
          ? null
          : await binaryReadDescriptor(files, binaryRefOf(receipt));
      await binaryRemoveReceipt(files, namespace, id);
      this.#context.hashed.delete(key);
      if (current?.body !== id) await files.binary.remove(bodies, id);
      return 'removed';
    };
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

  // One mark set of identity keys from the caller, one sweep. Listing order
  // matters (bodies, receipts, descriptors): publication writes the
  // descriptor before it retires the receipt, so a live body is seen in one
  // of the later lists. Only marking and dropping unreferenced descriptors
  // must exclude record writes; orphans depend on that order alone
  async gc(namespace, mark, options = {}) {
    this.#check();
    if (typeof mark !== 'function') {
      throw new TypeError('Binary collection requires a reference scan');
    }
    if (
      !isPlainObject(options) ||
      Object.keys(options).some(
        (key) => key !== 'signal' && key !== 'references',
      )
    ) {
      throw new TypeError('Invalid binary collection options');
    }
    const { signal, references } = options;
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
    if (selected?.size === 0) {
      return { removed: [], orphans: [], busy: [], invalid: [] };
    }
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
      const found = await this.#files.lock(
        'records',
        'shared',
        collect,
        options,
      );
      return this.#sweep(namespace, found, signal);
    };
    return this.#files.lock(`binary:gc:${namespace}`, 'exclusive', sweep, {
      signal,
    });
  }

  async #collect(namespace, referenced, selected, signal) {
    const files = this.#files;
    const sweepAll = selected === null;
    const bodies = sweepAll
      ? await files.binary.bodies(binaryFolder(namespace, 'bodies'))
      : [];
    const receipts = sweepAll
      ? await files.list(binaryFolder(namespace, 'pending'))
      : [];
    const descriptors = sweepAll
      ? await files.list(binaryFolder(namespace, 'sealed'))
      : Array.from(selected, (key) => `${key}.json`);
    const manifests = sweepAll
      ? await files.list(binaryFolder(namespace, 'manifests'))
      : [];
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
      const status = await binaryDropSealed(files, found, { protectPin: true });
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

const mediaOpen = async (binary, ref, pending) => {
  try {
    return await (pending ? binary.openPreview(ref) : binary.openSealed(ref));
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
  const signal = options.signal
    ? AbortSignal.any([request.signal, options.signal])
    : request.signal;
  signal.throwIfAborted();
  if (!MEDIA_METHODS.includes(request.method)) {
    const headers = { Allow: 'GET, HEAD' };
    return new Response(null, { status: 405, headers });
  }
  const owned = options.reader ?? null;
  let reader = owned;
  reader ??= await mediaOpen(binary, ref, pending);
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

// chain.js

const BLOCK_DOMAIN = 'gs:block:2';
const BLOCK_DATA_DOMAIN = 'gs:block-data:1';
const ROTATION_DOMAIN = 'gs:key-rotation:1';
const CHAIN_SERIES = 'chain';
const SERIES_LENGTH = 256;
const ROTATION_FIELDS = [
  'type',
  'series',
  'from',
  'to',
  'trust',
  'endorsement',
  'proof',
  'until',
];
const TAIL_FILE = 'tail.json';
const CHAIN_FOLDER = 'audit';
const GENESIS_DATA = { genesis: true };
const HEADER_CACHE = 256;
const SLOT_BITS = 256;
const MARKER_FIELDS = ['chain', 'sequence', 'previous', 'timestamp'];

const blockFolderOf = (folder, hash) => `${folder}/blocks/${hash.slice(0, 2)}`;

const withoutData = (block) => {
  const header = { ...block };
  delete header.data;
  return header;
};

const hashHeader = (block) => {
  const body = block.record === true ? withoutData(block) : block;
  return digest(BLOCK_DOMAIN, withoutSignature(body));
};

// Hash the supplied payload even if a caller changed it after reading a block.
const hashBlock = async (block) => {
  if (block.record !== true) return hashHeader(block);
  const dataHash = await digest(BLOCK_DATA_DOMAIN, block.data);
  return hashHeader({ ...block, dataHash });
};

const isSequence = (value) => Number.isSafeInteger(value) && value >= 0;

// A pruning marker repeats the position of the record header it keeps
const isMarkerOf = (marker, hash, header) =>
  marker.hash === hash &&
  header.data === undefined &&
  MARKER_FIELDS.every((key) => marker[key] === header[key]);

// The authenticated header distinguishes record publication from arbitrary
// payloads on the same chain.
const auditRecordData = (data) => {
  const eviction = data?.operation === 'evict';
  const valid = eviction ? data.checksum === null : isDigest(data?.checksum);
  return data?.type === 'record' && isRecordId(data.id) && valid ? data : null;
};

const checkRouting = (routing) => {
  if (!routing || !isRecordId(routing.id)) return false;
  if (routing.checksum !== null && !isDigest(routing.checksum)) return false;
  if (!isSequence(routing.count)) return false;
  const { links } = routing;
  if (!Array.isArray(links) || links.length > SLOT_BITS) return false;
  let depth = -1;
  for (const link of links) {
    if (!Array.isArray(link) || link.length !== 2) return false;
    const [bit, hash] = link;
    if (!Number.isInteger(bit) || bit <= depth || bit >= SLOT_BITS) {
      return false;
    }
    if (!isDigest(hash)) return false;
    depth = bit;
  }
  return true;
};

// The first differing bit of two slots, from the high bit of the first
// digit; SLOT_BITS when they are equal
const slotSplit = (left, right) => {
  let bit = 0;
  for (let i = 0; i < left.length; i++) {
    const different = parseInt(left[i], 16) ^ parseInt(right[i], 16);
    if (different !== 0) return bit + Math.clz32(different) - 28;
    bit += 4;
  }
  return SLOT_BITS;
};

const isSeries = (value) =>
  typeof value === 'string' &&
  value.length > 0 &&
  value.length <= SERIES_LENGTH;

const hasFields = (value, count) =>
  typeof value === 'object' &&
  value !== null &&
  Object.keys(value).length === count;

const isKeyName = (value, count) =>
  hasFields(value, count) &&
  isSegment(value.key) &&
  isKeyVersion(value.version);

// A rotation names the version trusted until now, signed by it, and the
// next one, signed by itself. A series root has no previous version.
const checkRotation = (data) => {
  if (!hasFields(data, ROTATION_FIELDS.length)) return 'Invalid rotation';
  if (!ROTATION_FIELDS.every((key) => Object.hasOwn(data, key))) {
    return 'Invalid rotation';
  }
  const { series, from, to, trust, endorsement, proof, until } = data;
  if (!isSeries(series)) return 'Invalid rotation series';
  const isBound = Number.isSafeInteger(until);
  const isPeriodic = from !== null && series !== CHAIN_SERIES;
  if (until !== null && (!isBound || !isPeriodic)) {
    return 'Invalid rotation bound';
  }
  if (!isKeyName(to, 3) || typeof to.publicKey !== 'string') {
    return 'Invalid rotation key';
  }
  if (typeof proof !== 'string') return 'Invalid rotation proof';
  if (from === null) {
    const isRoot = trust === null && endorsement === null;
    return isRoot && series !== CHAIN_SERIES ? '' : 'Invalid rotation source';
  }
  if (!isKeyName(from, 2) || !isDigest(trust)) {
    return 'Invalid rotation source';
  }
  if (typeof endorsement !== 'string') return 'Invalid rotation endorsement';
  const isOlder = from.key === to.key && to.version <= from.version;
  return isOlder ? 'Invalid rotation order' : '';
};

const isRotationData = (data) =>
  typeof data === 'object' && data !== null && data.type === 'rotation';

// The genesis and rotation blocks decide who signs the blocks after them
const isAnchorBlock = (block) =>
  block.sequence === 0 || (block.record !== true && isRotationData(block.data));

// Every block after the genesis names the newest anchor before it
const anchorAfter = (hash, block) =>
  isAnchorBlock(block) ? hash : block.rotation;

// Both rotation signatures bind the announcement to its chain position
// and to the end of the periods the retired checkpoint version sealed
const rotationDigest = (block) => {
  const { series, from, to, trust, until } = block.data;
  const { chain, previous } = block;
  const body = { chain, previous, series, from, to, trust, until };
  return digest(ROTATION_DOMAIN, body);
};

// The end of the last period a retired checkpoint version sealed, asked
// inside the chain lock; null when it sealed none
const boundOf = async (until) => {
  const value = typeof until === 'function' ? await until() : until;
  if (value === null || value === undefined) return null;
  if (!Number.isSafeInteger(value)) throw new TypeError('Invalid bound');
  return value;
};

const ROOT_HINT = 'open the chain with its root key, or start a new audit root';

const UNSIGNED = Object.freeze({ key: null, version: null, publicKey: null });

const rootName = (state) => `${state.key}\n${state.version}`;

// The version a signer signs with now, and its public key
const stateOf = async (signer) => {
  const pinned = await signer.resolve();
  if (pinned === null) throw signerUnavailable(signer.keyId);
  const { version, publicKey } = pinned;
  return { key: signer.keyId, version, publicKey };
};

const isSameSigner = (left, right) =>
  left.key === right.key && left.version === right.version;

const isSignatureOf = async (publicKey, hash, signature) => {
  if (!publicKey || typeof signature !== 'string') return false;
  try {
    return await verify(publicKey, ROTATION_DOMAIN, hash, signature);
  } catch {
    return false;
  }
};

const importPublic = async (text) => {
  try {
    return await importKey(cryptoFromBase64Url(text), 'sign', 'public');
  } catch {
    return null;
  }
};

const exportPublic = async (publicKey) =>
  cryptoBase64Url(await exportKey(publicKey, 'spki'));

const checkBlock = (block, isHeader) => {
  if (typeof block !== 'object' || block === null) return 'Not an object';
  if (block.pruned !== undefined) return 'Unexpected pruning marker';
  if (!isUuid(block.chain)) return 'Invalid chain id';
  if (!isSequence(block.sequence)) return 'Invalid sequence';
  const isRoot = block.previous === null;
  if (!isRoot && !isDigest(block.previous)) return 'Invalid previous link';
  if (!Number.isFinite(block.timestamp)) return 'Invalid timestamp';
  if (!isHeader && block.data === undefined) return 'Missing data';
  if (block.record === true) {
    const { routing, dataHash } = block;
    if (
      isRoot ||
      block.recordRoot !== undefined ||
      !checkRouting(routing) ||
      !isDigest(dataHash)
    ) {
      return 'Invalid record routing header';
    }
    if (!isHeader) {
      const data = auditRecordData(block.data);
      if (data?.id !== routing.id || data.checksum !== routing.checksum) {
        return 'Invalid record commitment';
      }
    }
  } else if (
    isHeader ||
    block.record !== undefined ||
    block.routing !== undefined ||
    block.dataHash !== undefined ||
    (block.recordRoot !== null && !isDigest(block.recordRoot))
  ) {
    return 'Invalid record routing root';
  }
  const isSigned = block.signature !== undefined;
  const names = block.signer !== undefined || block.signerVersion !== undefined;
  if (isSigned !== names) return 'Incomplete signature';
  if (isSigned && !isSegment(block.signer)) return 'Invalid signer';
  if (isSigned && !isKeyVersion(block.signerVersion)) {
    return 'Invalid signer version';
  }
  if ((block.sequence === 0) !== isRoot) return 'Invalid previous link';
  if (isRoot ? block.rotation !== null : !isDigest(block.rotation)) {
    return 'Invalid rotation link';
  }
  if (!isHeader && block.record !== true && isRotationData(block.data)) {
    const reason = checkRotation(block.data);
    if (reason) return reason;
  }
  if (
    isRoot &&
    (block.recordRoot !== null ||
      canonical(block.data) !== canonical(GENESIS_DATA))
  ) {
    return 'Invalid genesis';
  }
  return '';
};

// A loaded entry must be the verified block at this position
const linkError = (hash, sequence, entry) => {
  if (entry.reason) return entry.reason;
  if (!entry.block) return `Block unavailable: ${hash}`;
  if (entry.block.sequence !== sequence) return `Sequence mismatch: ${hash}`;
  return '';
};

const checkTail = (tail) => {
  const isObject = typeof tail === 'object' && tail !== null;
  const isTail = isObject && isUuid(tail.chain) && isSequence(tail.sequence);
  const hasCandidate = isObject && tail.candidate !== undefined;
  if (!isTail || !isDigest(tail.hash)) return false;
  return !hasCandidate || isDigest(tail.candidate);
};

const auditData = (options) => {
  const { id, entity, operation, revision, sequence } = options;
  if (typeof id !== 'string') throw new TypeError('Audit id must be a string');
  if (typeof operation !== 'string') throw new TypeError('Invalid operation');
  const previous = options.previous ?? null;
  const checksum = options.checksum ?? null;
  const schema = options.schema ?? null;
  const origin = options.origin ?? null;
  const next = revision ?? null;
  const record = { id, entity, operation, previous, revision: next };
  return { type: 'record', ...record, checksum, schema, origin, sequence };
};

// The retired version endorses its successor: a given previous signer,
// or, for a key store signer, that exact version from the key store
const endorserOf = async (prior, options) => {
  const { signer, own, previous, store } = options;
  const named = previous ? await previous.resolve() : null;
  if (previous?.keyId === prior.key && named?.version === prior.version) {
    return previous;
  }
  if (signer.isStored && store) {
    const { key: keyId, version } = prior;
    const stored = keySigner({ keyId, version }, store);
    const found = await stored.resolve().catch((error) => {
      const isMissing = error?.code === 'ENOTFOUND' || error?.code === 'EKEY';
      if (isMissing) return null;
      throw error;
    });
    if (found) return stored;
  }
  const message =
    `Audit key ${prior.key} v${prior.version} is unavailable to announce ` +
    `${own.key} v${own.version}; without it the storage must start a new ` +
    'audit root';
  throw codedError('EUNTRUSTED', message);
};

class Blockchain {
  #files = null;
  #folder = '';
  #lockKey = '';
  #id = '';
  #tail = null;
  #verifiedTail = null;
  #confirmed = null;
  #floor = null;
  #headers = new Map();
  #signer = null;
  #previousSigner = null;
  #keyStore = null;
  #verifiedKey = null;
  #issued = new WeakSet();
  #keys = null;
  #rootKeys = new Map();
  #anchors = new Map();
  #members = null;
  #now = null;

  constructor(options) {
    const { files, folder = CHAIN_FOLDER, signer = null } = options;
    const keyStore = options.keyStore ?? null;
    this.#files = files;
    this.#folder = folder;
    this.#lockKey = `chain:${folder}`;
    this.#signer = keySigner(signer, keyStore);
    this.#previousSigner = keySigner(options.previousSigner, keyStore);
    this.#keyStore = keyStore;
    this.#keys = options.keys ?? (keyStore ? publicKeysOf(keyStore) : null);
    this.#now = options.now ?? Date.now;
  }

  get id() {
    return this.#id;
  }

  get folder() {
    return this.#folder;
  }

  get tail() {
    const { hash, sequence } = this.#tail;
    return { hash, sequence };
  }

  // Reads the published tail without recovery, safe inside serialize
  async head() {
    const tail = await this.#readTail();
    if (tail === null || tail.chain !== this.#id) {
      throw codedError('EINVALID', 'Chain tail is unavailable');
    }
    return { hash: tail.hash, sequence: tail.sequence };
  }

  serialize(fn) {
    return this.#files.lock(this.#lockKey, 'exclusive', fn);
  }

  // A chain mutation is one protected boundary inside the chain lock
  #change(fn) {
    const files = this.#files;
    return this.serialize(() => files.protect(fn));
  }

  open(chain) {
    return this.#change(async () => {
      const tail = await this.#readTail();
      if (tail === null) {
        await this.#createGenesis(chain);
        return;
      }
      if (chain && chain !== tail.chain) {
        throw codedError('EINVALID', `Chain id mismatch: ${tail.chain}`);
      }
      this.#id = tail.chain;
      await this.#settleTail(tail);
      const { head } = await this.#establish(this.#tail);
      if (this.#signer && head.signing.key === null) {
        throw codedError('EINVALID', `Missing block signature: ${tail.hash}`);
      }
    });
  }

  async #createGenesis(chain) {
    const id = chain ?? createUuid();
    if (!isUuid(id)) throw new TypeError('Chain id must be a UUID');
    this.#id = id;
    const signer = this.#signer;
    const signing = signer ? await stateOf(signer) : UNSIGNED;
    if (signer) {
      if (!signing.publicKey) {
        throw codedError('EUNTRUSTED', 'Audit signer public key required');
      }
      this.#rootKeys.set(rootName(signing), signing.publicKey);
    }
    const genesis = { hash: null, sequence: -1 };
    const block = this.#blockOf(genesis, GENESIS_DATA, null, null, signing);
    const prepared = await this.#finish(block, signer, signing);
    await this.#writeBlockFile(prepared.hash, prepared.block);
    await this.#publish(prepared);
  }

  async #readTail() {
    const text = await this.#files.read(this.#folder, TAIL_FILE);
    if (text === undefined) return null;
    const tail = parseJson(text);
    if (checkTail(tail)) return tail;
    throw codedError('EINVALID', 'Corrupted chain tail');
  }

  async #writeTail(tail) {
    await this.#files.write(this.#folder, TAIL_FILE, canonical(tail));
  }

  // A standalone append leaves the candidate in the tail before the block
  // write: an interrupted append is rolled back and its block unlinked
  async #settleTail(tail) {
    const { chain, sequence, hash, candidate } = tail;
    if (candidate !== undefined) {
      await this.#header(hash, sequence);
      const block = await this.#readCandidate(candidate);
      if (block) {
        if (block.previous !== hash || block.sequence !== sequence + 1) {
          throw codedError('EINVALID', 'Invalid standalone append intent');
        }
        await this.#removeBlockFile(candidate);
      }
      await this.#writeTail({ chain, sequence, hash });
    }
    this.#tail = { hash, sequence };
    return this.#tail;
  }

  async #refresh() {
    const tail = await this.#readTail();
    if (tail === null) throw codedError('EINVALID', 'Chain tail is missing');
    if (tail.chain !== this.#id) {
      throw codedError('EINVALID', `Foreign chain tail: ${tail.chain}`);
    }
    return this.#settleTail(tail);
  }

  // A block names the newest anchor before it and the key version that
  // anchor expects, under the signature
  #blockOf(tail, data, recordRoot, rotation, signing) {
    const timestamp = this.#now();
    const sequence = tail.sequence + 1;
    const previous = tail.hash;
    const body = { chain: this.#id, sequence, previous, timestamp };
    if (recordRoot !== undefined) body.recordRoot = recordRoot;
    body.rotation = rotation;
    if (signing.key !== null) {
      body.signer = signing.key;
      body.signerVersion = signing.version;
    }
    return { ...body, data: copyJson(data) };
  }

  async #finish(block, signer, signing) {
    const hash = await hashHeader(block);
    if (signing.key === null) return { hash, block: copyJson(block) };
    if (!signer) throw codedError('EUNTRUSTED', 'Audit signer required');
    const signature = await signer.sign(BLOCK_DOMAIN, hash);
    const { publicKey } = signing;
    // The private key matches the announced key once and for all
    const isOwn = signer === this.#signer;
    let verified = isOwn && !!publicKey && publicKey === this.#verifiedKey;
    if (publicKey && !verified) {
      verified = await verify(publicKey, BLOCK_DOMAIN, hash, signature);
    }
    if (!verified) {
      throw codedError('EUNTRUSTED', 'Audit signer does not match trusted key');
    }
    if (isOwn) this.#verifiedKey = publicKey;
    return { hash, block: { ...block, signature } };
  }

  #writeBlockFile(hash, block) {
    const folder = blockFolderOf(this.#folder, hash);
    return this.#files.write(folder, `${hash}.json`, canonical(block));
  }

  #removeBlockFile(hash) {
    this.#headers.delete(hash);
    const folder = blockFolderOf(this.#folder, hash);
    return this.#files.remove(folder, `${hash}.json`);
  }

  async #publish(prepared) {
    const { hash, block } = prepared;
    const { sequence } = block;
    await this.#writeTail({ chain: this.#id, sequence, hash });
    if (this.#verifiedTail === block.previous) {
      this.#verifiedTail = hash;
      this.#confirmed = { hash, sequence };
    }
    this.#tail = { hash, sequence };
    this.#remember(hash, block);
    return hash;
  }

  // A standalone append is rolled back at open until the tail names it
  async #appendStandalone(tail, block, signer, signing) {
    const prepared = await this.#finish(block, signer, signing);
    const { hash, sequence } = tail;
    const candidate = prepared.hash;
    await this.#writeTail({ chain: this.#id, sequence, hash, candidate });
    await this.#writeBlockFile(prepared.hash, prepared.block);
    return this.#publish(prepared);
  }

  // The verified tail, with the own key announced first when the chain
  // still expects another key or version
  async #ready() {
    let tail = await this.#refresh();
    await this.#confirm(tail);
    let { head } = await this.#establish(tail);
    const signer = this.#signer;
    if (!signer) {
      if (head.signing.key !== null) {
        throw codedError('EUNTRUSTED', 'Audit signer required');
      }
      const rotation = await this.#pointer(tail);
      return { tail, rotation, signing: UNSIGNED };
    }
    const own = await stateOf(signer);
    if (!isSameSigner(head.signing, own)) {
      const previous = this.#previousSigner;
      const store = this.#keyStore;
      const options = { signer, own, previous, store };
      await this.#rotate(tail, CHAIN_SERIES, options);
      tail = this.#tail;
      ({ head } = await this.#establish(tail));
    }
    const rotation = await this.#pointer(tail);
    return { tail, rotation, signing: head.signing };
  }

  async #pointer(tail) {
    return anchorAfter(tail.hash, await this.#header(tail.hash, tail.sequence));
  }

  // Appends a rotation of `series` to the own state. The block is signed
  // by the chain's current key: for the chain series, the one it retires.
  async #rotate(tail, series, options) {
    const { signer, own } = options;
    const { head } = await this.#establish(tail);
    const { signing } = head;
    const trust = head.heads.get(series) ?? null;
    const prior = trust === null ? null : this.#anchors.get(trust);
    if (prior?.key === null) {
      throw codedError('EUNTRUSTED', 'An unsigned audit chain stays unsigned');
    }
    if (prior && prior.key === own.key && own.version < prior.version) {
      const named = `${own.key} v${own.version}`;
      const message = `Audit key ${named} is older than v${prior.version}`;
      throw codedError('EUNTRUSTED', message);
    }
    if (!own.publicKey) {
      throw codedError('EUNTRUSTED', 'Audit signer public key required');
    }
    const endorser = prior ? await endorserOf(prior, options) : null;
    const from = prior ? { key: prior.key, version: prior.version } : null;
    const publicKey = await exportPublic(own.publicKey);
    const to = { key: own.key, version: own.version, publicKey };
    const isPeriodic = prior !== null && series !== CHAIN_SERIES;
    const until = isPeriodic ? await boundOf(options.until) : null;
    const data = { type: 'rotation', series, from, to, trust, until };
    const { hash: root } = await this.#root(tail);
    const rotation = await this.#pointer(tail);
    const blockSigning = series === CHAIN_SERIES ? prior : signing;
    const blockSigner = series === CHAIN_SERIES ? endorser : this.#signer;
    const block = this.#blockOf(tail, data, root, rotation, blockSigning);
    const hash = await rotationDigest(block);
    let endorsement = null;
    if (endorser) {
      endorsement = await endorser.sign(ROTATION_DOMAIN, hash);
      const valid = await isSignatureOf(prior.publicKey, hash, endorsement);
      if (!valid) {
        const named = `${prior.key} v${prior.version}`;
        const message = `Audit key ${named} differs from the announced key`;
        throw codedError('EUNTRUSTED', message);
      }
    }
    const proof = await signer.sign(ROTATION_DOMAIN, hash);
    const isProven = await isSignatureOf(own.publicKey, hash, proof);
    if (!isProven) {
      throw codedError('EUNTRUSTED', 'Audit signer does not match its key');
    }
    block.data = { ...data, endorsement, proof };
    return this.#appendStandalone(tail, block, blockSigner, blockSigning);
  }

  addBlock(data) {
    if (isRotationData(data)) throw new TypeError('Reserved rotation data');
    return this.#change(async () => {
      const { tail, rotation, signing } = await this.#ready();
      const { hash: root } = await this.#root(tail);
      const block = this.#blockOf(tail, data, root, rotation, signing);
      return this.#appendStandalone(tail, block, this.#signer, signing);
    });
  }

  // The record frontier remains the sole recovery intent. A candidate is
  // durable before the callback publishes the referencing record.
  publishRecord(data, callback) {
    return this.#change(async () => {
      const { tail, rotation, signing } = await this.#ready();
      const block = this.#blockOf(tail, data, undefined, rotation, signing);
      const record = auditRecordData(block.data);
      if (!record) throw new TypeError('Invalid record publication');
      const { id, checksum } = record;
      block.record = true;
      block.routing = await this.#nextRouting(tail, id, checksum);
      block.dataHash = await digest(BLOCK_DATA_DOMAIN, block.data);
      const prepared = await this.#finish(block, this.#signer, signing);
      await this.#writeBlockFile(prepared.hash, prepared.block);
      const result = await callback(copyJson(prepared));
      await this.#publish(prepared);
      return result;
    });
  }

  // Announces the own key first when the chain expects another one
  async prepare(data) {
    if (isRotationData(data)) throw new TypeError('Reserved rotation data');
    const ready = await this.#change(() => this.#ready());
    const { tail, rotation, signing } = ready;
    const { hash: root } = await this.#root(tail);
    const block = this.#blockOf(tail, data, root, rotation, signing);
    return this.#finish(block, this.#signer, signing);
  }

  commit(prepared) {
    return this.#change(async () => {
      const { hash, block } = copyJson(prepared);
      const tail = await this.#refresh();
      if (tail.hash === hash) return hash;
      const isNext = tail.sequence + 1 === block.sequence;
      if (!isNext || tail.hash !== block.previous) {
        throw codedError('ECONFLICT', 'Chain tail moved since prepare');
      }
      await this.#confirm(tail);
      const reason = await this.#check(hash, block);
      const { hash: root } = await this.#root(tail);
      const pointer = await this.#pointer(tail);
      const isLinked = block.rotation === pointer;
      if (reason || block.recordRoot !== root || !isLinked) {
        throw codedError('EINVALID', 'Prepared block is not valid');
      }
      if (isRotationData(block.data)) {
        throw codedError('EINVALID', 'Prepared block is not valid');
      }
      await this.#writeBlockFile(hash, block);
      return this.#publish({ hash, block });
    });
  }

  recover(candidate, isCommitted, options = {}) {
    return this.#change(async () => {
      const tail = await this.#refresh();
      if (!candidate) return this.tail;
      if (!isDigest(candidate)) {
        throw codedError('EINVALID', 'Invalid audit hash');
      }
      if (tail.hash === candidate) {
        const entry = await this.#load(candidate);
        const reason = linkError(candidate, tail.sequence, entry);
        if (reason) throw codedError('EINVALID', reason);
        if (!isCommitted) {
          throw codedError('EINVALID', 'Audit tail is ahead of the record');
        }
        options.verify?.(entry.block.data, entry.block);
        return this.tail;
      }
      const block = await this.#readCandidate(candidate);
      const isNext = block !== null && block.sequence === tail.sequence + 1;
      const isLinked = isNext && block.previous === tail.hash;
      if (isCommitted) {
        if (block) options.verify?.(block.data, block);
        if (isLinked) {
          await this.#checkNextRouting(tail, block);
          const pointer = await this.#pointer(tail);
          if (block.rotation !== pointer) {
            throw codedError('EINVALID', `Invalid rotation link: ${candidate}`);
          }
          await this.#publish({ hash: candidate, block });
        } else if (!block) {
          throw codedError('EINVALID', 'Committed audit block is missing');
        } else if ((await this.#root(tail)).hash !== candidate) {
          // Only plain blocks may follow the latest record publication
          const reason = 'Committed audit block is not the record root';
          throw codedError('ECORRUPT', reason);
        }
        return this.tail;
      }
      const isAhead = block === null || block.sequence > tail.sequence;
      if (isAhead) {
        await this.#removeBlockFile(candidate);
        return this.tail;
      }
      const isMember = await this.#isMember(candidate, block.sequence);
      if (!isMember) return this.tail;
      throw codedError('EINVALID', 'Uncommitted audit block is linked');
    });
  }

  async #readCandidate(hash) {
    const entry = await this.#load(hash);
    if (entry.reason || entry.marker) {
      throw codedError('EINVALID', entry.reason || 'Candidate block is pruned');
    }
    return entry.block;
  }

  async #isMember(hash, sequence, tail = this.#tail, checkpoints) {
    let current = tail.hash;
    let position = tail.sequence;
    while (position > sequence) {
      const entry = await this.#load(current);
      if (entry.marker && checkpoints) {
        const isCovered = await this.#checkMarker(
          current,
          entry.marker,
          position,
          checkpoints,
        );
        return (
          isCovered && checkpoints.covers({ hash, sequence, chain: this.#id })
        );
      }
      const reason = linkError(current, position, entry);
      if (reason || entry.block.previous === null) return false;
      current = entry.block.previous;
      position--;
    }
    return position === sequence && current === hash;
  }

  // The latest record block heads the routing; a plain block names it
  async #root(tail) {
    const header = await this.#header(tail.hash, tail.sequence);
    if (header.record === true) return { hash: tail.hash, header };
    const hash = header.recordRoot;
    if (hash === null) return { hash, header: null };
    return { hash, header: await this.#routing(hash, tail.sequence) };
  }

  // A routing link names an older record block of this chain
  async #routing(hash, below) {
    const header = await this.#header(hash);
    if (header.record !== true || header.sequence >= below) {
      throw codedError('EINVALID', 'Invalid audit routing link');
    }
    return header;
  }

  // Only the link for the first differing bit of the slots can lead to the
  // target. Every step must match at least one more bit and follow an older
  // block. Equal slots of different ids are a hash collision: never merged
  async #path(tail, id, root) {
    const target = recordSlot(id);
    let { hash, header } =
      root === undefined
        ? await this.#root(tail)
        : { hash: root, header: null };
    let below = tail.sequence + 1;
    let depth = -1;
    const steps = [];
    while (hash !== null) {
      header ??= await this.#routing(hash, below);
      const { routing } = header;
      const split = slotSplit(target, recordSlot(routing.id));
      if (split <= depth) {
        throw codedError('EINVALID', 'Invalid audit routing prefix');
      }
      if (split === SLOT_BITS && routing.id !== id) {
        throw codedError('EINVALID', 'Audit routing identity collision');
      }
      steps.push({ hash, routing, depth, split });
      if (split === SLOT_BITS) break;
      hash = routing.links.find(([bit]) => bit === split)?.[1] ?? null;
      below = header.sequence;
      depth = split;
      header = null;
    }
    return steps;
  }

  // Re-root the index at the new record. Links encountered before its
  // split keep their subtrees. The old node heads the opposite subtree.
  async #nextRouting(tail, id, checksum, root) {
    const links = [];
    let count = 0;
    const steps = await this.#path(tail, id, root);
    for (const { hash, routing, depth, split } of steps) {
      if (depth === -1) count = routing.count;
      if (split === SLOT_BITS && routing.checksum !== null) count--;
      for (const link of routing.links) {
        const [bit] = link;
        if (bit > depth && bit < split) links.push(link);
      }
      if (split < SLOT_BITS) links.push([split, hash]);
    }
    if (checksum !== null) count++;
    return { id, checksum, count, links };
  }

  async #checkNextRouting(tail, block, root) {
    if (block.record === true) {
      const { id, checksum } = block.routing;
      const expected = await this.#nextRouting(tail, id, checksum, root);
      if (canonical(block.routing) === canonical(expected)) return;
    } else {
      const expected =
        root === undefined ? (await this.#root(tail)).hash : root;
      if (block.recordRoot === expected) return;
    }
    throw codedError('EINVALID', 'Invalid next audit routing commitment');
  }

  async latestRecord(id) {
    if (!isRecordId(id)) return null;
    await this.#confirm(this.#tail);
    const last = (await this.#path(this.#tail, id)).at(-1);
    if (last?.split !== SLOT_BITS) return null;
    return { hash: last.hash, checksum: last.routing.checksum };
  }

  async recordRoot() {
    return (await this.#root(this.#tail)).hash;
  }

  async recordCount() {
    const { header } = await this.#root(this.#tail);
    return header ? header.routing.count : 0;
  }

  // Walks the tail back to the last verified position, or to the sealed
  // floor named by `verifyTail`, or to the genesis
  // A chain pruned by checkpoints is walked to their sealed floor only:
  // `Checkpoints#requireTail` names it. Without it the walk cannot tell a
  // pruned block from deleted detail, and refuses.
  async #confirm(tail) {
    if (this.#verifiedTail === tail.hash) return;
    try {
      await this.verifyTail(this.#floor);
    } catch (error) {
      const isPruned = error.message?.startsWith('Audit header unavailable');
      if (!isPruned || this.#floor !== null) throw error;
      const hint = 'verify a pruned chain with Checkpoints#requireTail first';
      throw codedError('EINVALID', `${error.message}: ${hint}`);
    }
  }

  // Recheck the unsealed suffix once on open. A signed checkpoint commits
  // its last block, its record root and the anchor after it even after
  // detail is pruned. Each block names the anchor its predecessor leads to.
  async verifyTail(sealed) {
    const head = this.#tail;
    let { hash, sequence } = head;
    const floor = sealed?.sequence ?? -1;
    if (sequence < floor) {
      throw codedError('EINVALID', 'Chain is behind the sealed range');
    }
    await this.#establish(head);
    const stop = this.#confirmed;
    let block = await this.#header(hash, sequence);
    let isStopped = false;
    while (sequence > floor) {
      if (stop?.sequence === sequence) {
        if (stop.hash !== hash) {
          throw codedError('EINVALID', 'Verified audit history changed');
        }
        isStopped = true;
        break;
      }
      if (sequence === 0) break;
      const previous = { hash: block.previous, sequence: sequence - 1 };
      const isFloor = previous.sequence === floor;
      const root = isFloor ? sealed.recordRoot : undefined;
      await this.#checkNextRouting(previous, block, root);
      const prior = isFloor
        ? null
        : await this.#header(previous.hash, previous.sequence);
      const expected = isFloor
        ? sealed.rotation
        : anchorAfter(previous.hash, prior);
      if (block.rotation !== expected) {
        throw codedError('EINVALID', `Invalid rotation link: ${hash}`);
      }
      ({ hash, sequence } = previous);
      block = prior;
    }
    if (sealed && !isStopped && hash !== sealed.hash) {
      throw codedError('EINVALID', 'Chain does not extend sealed range');
    }
    // A floor checked once stays checked: its header is content-addressed,
    // and checkpoint pruning may later leave only a marker of it
    const isChecked =
      sealed?.hash === this.#floor?.hash &&
      sealed?.sequence === this.#floor?.sequence &&
      sealed?.rotation === this.#floor?.rotation;
    if (sealed && !isChecked) await this.#checkFloor(sealed);
    this.#floor = sealed ?? null;
    this.#verifiedTail = head.hash;
    this.#confirmed = { hash: head.hash, sequence: head.sequence };
  }

  // A checkpoint names the anchor after its floor. The floor, which
  // pruning keeps, must lead to it, and follow its predecessor while kept.
  async #checkFloor(sealed) {
    const header = await this.#keptHeader(sealed.hash);
    const unavailable = `Sealed floor unavailable: ${sealed.hash}`;
    if (header === null) throw codedError('EINVALID', unavailable);
    const after = anchorAfter(sealed.hash, header);
    if (header.sequence !== sealed.sequence || after !== sealed.rotation) {
      const reason = `Sealed range names another anchor: ${sealed.hash}`;
      throw codedError('EINVALID', reason);
    }
    if (header.previous === null) return;
    const prior = await this.#keptHeader(header.previous);
    if (prior && header.rotation !== anchorAfter(header.previous, prior)) {
      const reason = `Invalid rotation link: ${sealed.hash}`;
      throw codedError('EINVALID', reason);
    }
  }

  // The authenticated header of a block or of its kept marker; null when
  // nothing kept it
  async #keptHeader(hash) {
    const known = this.#headers.get(hash);
    if (known) return known;
    const entry = await this.#load(hash);
    if (entry.reason) throw codedError('EINVALID', entry.reason);
    return entry.block ?? entry.marker?.header ?? null;
  }

  // The anchors the tail leads to, oldest first: the member genesis and
  // every rotation of every series. Each is verified once, by hash.
  async #establish(tail) {
    const members = this.#members;
    if (members?.tail === tail.hash) return members;
    const header = await this.#header(tail.hash, tail.sequence);
    const head = await this.#anchor(anchorAfter(tail.hash, header));
    const genesis = members?.list[0].hash ?? head.genesis;
    if (head.genesis !== genesis) {
      throw codedError('EINVALID', 'Audit chain root changed');
    }
    const list = [head];
    while (list[0].sequence > 0) {
      list.unshift(this.#anchors.get(list[0].previous));
    }
    const next = new Map();
    for (let i = 0; i < list.length; i++) {
      next.set(list[i].hash, list[i + 1] ?? null);
    }
    // A later tail never drops an anchor this instance already knew
    for (const known of members?.list ?? []) {
      if (known.sequence <= tail.sequence && !next.has(known.hash)) {
        const reason = `Audit anchor withdrawn: ${known.hash}`;
        throw codedError('EINVALID', reason);
      }
    }
    this.#members = { tail: tail.hash, head, list, next };
    return this.#members;
  }

  // A verified anchor: who signs the blocks after it
  async #anchor(hash) {
    const known = this.#anchors.get(hash);
    if (known) return known;
    const invalid = `Invalid rotation link: ${hash}`;
    if (!isDigest(hash)) throw codedError('EINVALID', invalid);
    const entry = await this.#load(hash);
    const { block } = entry;
    if (!block || !isAnchorBlock(block)) {
      throw codedError('EINVALID', entry.reason || invalid);
    }
    const anchor =
      block.sequence === 0
        ? await this.#genesisAnchor(hash, block)
        : await this.#rotationAnchor(hash, block);
    this.#anchors.set(hash, anchor);
    return anchor;
  }

  async #genesisAnchor(hash, block) {
    const key = block.signer ?? null;
    const version = block.signerVersion ?? null;
    const publicKey = key === null ? null : await this.#rootKey(key, version);
    const anchor = { hash, sequence: 0, previous: null, series: CHAIN_SERIES };
    Object.assign(anchor, { key, version, publicKey, genesis: hash });
    anchor.until = null;
    anchor.heads = new Map([[CHAIN_SERIES, hash]]);
    anchor.signing = anchor;
    return anchor;
  }

  // The announcement continues the series it names: the version that
  // series trusts at this position endorses it, and the new key proves
  // itself. A series root only proves its key.
  async #rotationAnchor(hash, block) {
    const base = await this.#anchor(block.rotation);
    const { series, from, to, trust, endorsement, proof } = block.data;
    const fail = (reason) => codedError('EINVALID', `${reason}: ${hash}`);
    const current = base.heads.get(series) ?? null;
    const prior = current === null ? null : this.#anchors.get(current);
    if (from === null ? prior !== null : prior === null) {
      throw fail('Unannounced rotation source');
    }
    if (prior && (trust !== current || !isSameSigner(from, prior))) {
      throw fail('Unannounced rotation source');
    }
    const signed = await rotationDigest(block);
    if (prior) {
      const { publicKey } = prior;
      const isEndorsed = await isSignatureOf(publicKey, signed, endorsement);
      if (!isEndorsed) throw fail('Invalid rotation endorsement');
    }
    const publicKey = await importPublic(to.publicKey);
    const isProven = await isSignatureOf(publicKey, signed, proof);
    if (!isProven) throw fail('Invalid rotation proof');
    const { sequence } = block;
    const anchor = { hash, sequence, previous: block.rotation, series };
    Object.assign(anchor, { key: to.key, version: to.version, publicKey });
    anchor.until = block.data.until;
    anchor.genesis = base.genesis;
    anchor.heads = new Map(base.heads).set(series, hash);
    anchor.signing = series === CHAIN_SERIES ? anchor : base.signing;
    return anchor;
  }

  // The root version is the one key read from outside the chain, pinned
  // for the life of this instance: the own key, a given previous one, or
  // the key store's public entry
  async #rootKey(key, version) {
    const name = rootName({ key, version });
    const known = this.#rootKeys.get(name);
    if (known) return known;
    let publicKey = null;
    for (const signer of [this.#signer, this.#previousSigner]) {
      if (publicKey || signer?.keyId !== key || !signer.publicKey) continue;
      const pinned = await signer.resolve();
      if (pinned?.version === version) publicKey = pinned.publicKey;
    }
    if (!publicKey && this.#keys && isKeyVersion(version)) {
      const found = await this.#keys(key, version);
      publicKey = found ?? null;
    }
    if (publicKey) this.#rootKeys.set(name, publicKey);
    return publicKey;
  }

  // The signer a block's anchor expects at its position
  async #signingOf(hash, block) {
    if (block.sequence === 0) {
      const genesis = this.#members?.list[0].hash ?? hash;
      if (hash !== genesis) return { reason: `Foreign genesis: ${hash}` };
      const key = block.signer ?? null;
      if (key === null) return { signing: UNSIGNED };
      const version = block.signerVersion;
      const publicKey = await this.#rootKey(key, version);
      return { signing: { key, version, publicKey } };
    }
    try {
      const anchor = await this.#anchor(block.rotation);
      if (anchor.sequence >= block.sequence) {
        return { reason: `Invalid rotation link: ${hash}` };
      }
      return { signing: anchor.signing };
    } catch (error) {
      if (error.code === 'EINVALID') return { reason: error.message };
      throw error;
    }
  }

  // A single block outside a walk belongs to this chain's anchors, within
  // the era of the anchor it names
  async #checkMember(hash, header) {
    const members = await this.#establish(await this.head());
    if (header.sequence === 0) {
      if (hash === members.list[0].hash) return;
      throw codedError('EINVALID', `Foreign genesis: ${hash}`);
    }
    const isMember = members.next.has(header.rotation);
    const after = members.next.get(header.rotation);
    if (!isMember || (after && header.sequence > after.sequence)) {
      throw codedError('EINVALID', `Unannounced block signer: ${hash}`);
    }
  }

  // Reads and authenticates a block, or the record header its pruning
  // marker keeps. A pruned block without a header is returned unverified.
  async #load(hash) {
    const folder = blockFolderOf(this.#folder, hash);
    const text = await this.#files.read(folder, `${hash}.json`);
    if (text === undefined) {
      const pruned = await this.#files.read(folder, `${hash}.pruned`);
      const marker =
        pruned === '' ? { pruned: true, hash, chain: this.#id } : null;
      const reason = pruned ? `Invalid pruning marker: ${hash}` : '';
      return { block: null, marker, reason };
    }
    const value = parseJson(text);
    if (typeof value !== 'object' || value === null) {
      return { block: null, marker: null, reason: `Corrupted block: ${hash}` };
    }
    const isMarker = value.pruned === true;
    const header = isMarker ? value.header : value;
    if (isMarker && header === undefined) {
      return { block: null, marker: value, reason: '' };
    }
    let reason = await this.#check(hash, header, isMarker);
    if (isMarker && !reason && !isMarkerOf(value, hash, header)) {
      reason = `Invalid pruned audit routing header: ${hash}`;
    }
    if (reason) return { block: null, marker: null, reason };
    this.#remember(hash, header);
    if (isMarker) return { block: null, marker: value, reason: '' };
    return { block: value, marker: null, reason: '' };
  }

  // Content-addressed headers stay authentic once verified: announced
  // keys are content-addressed too and the root key is pinned. Anchors
  // keep their data, which names the keys they announce.
  #remember(hash, block) {
    const header = isAnchorBlock(block) ? block : withoutData(block);
    this.#headers.delete(hash);
    this.#headers.set(hash, copyJson(header));
    trimOldest(this.#headers, HEADER_CACHE);
  }

  // Routing and tail reads need only the authenticated header
  async #header(hash, sequence) {
    let header = this.#headers.get(hash);
    if (header) {
      this.#headers.delete(hash);
      this.#headers.set(hash, header);
    } else {
      const entry = await this.#load(hash);
      header = entry.block ?? entry.marker?.header;
      if (!header) {
        const reason = `Audit header unavailable: ${hash}`;
        throw codedError('EINVALID', entry.reason || reason);
      }
    }
    if (sequence !== undefined && header.sequence !== sequence) {
      throw codedError('EINVALID', `Sequence mismatch: ${hash}`);
    }
    return header;
  }

  async readBlock(hash) {
    if (!isDigest(hash)) throw new TypeError(`Invalid block hash: ${hash}`);
    const entry = await this.#load(hash);
    if (entry.block) {
      await this.#checkMember(hash, entry.block);
      this.#issued.add(entry.block);
      return entry.block;
    }
    if (entry.marker?.hash === hash) {
      const { header } = entry.marker;
      if (header) await this.#checkMember(hash, header);
      return entry.marker;
    }
    if (entry.reason) throw codedError('EINVALID', entry.reason);
    throw codedError('ENOTFOUND', `Block not found: ${hash}`);
  }

  // Content-addressed write, the block does not become a chain member
  async writeBlock(block) {
    const isObject = typeof block === 'object' && block !== null;
    if (!isObject || Object.hasOwn(block, 'pruned')) {
      throw new TypeError('Block must be a plain object without pruned mark');
    }
    const value = copyJson(block);
    const hash = await hashHeader(value);
    const reason = await this.#check(hash, value);
    if (reason) throw codedError('EINVALID', reason);
    await this.#checkMember(hash, value);
    await this.#change(async () => {
      const existing = await this.#load(hash);
      if (existing.marker || existing.block) return;
      if (existing.reason) throw codedError('EINVALID', existing.reason);
      await this.#writeBlockFile(hash, value);
    });
    return hash;
  }

  // The keys announced for a series, oldest first, as the tail leads to
  // them. A checkpoint series starts with its root announcement.
  async announcements(series) {
    const members = await this.#establish(await this.head());
    const result = [];
    for (const anchor of members.list) {
      if (anchor.series !== series) continue;
      const { hash, sequence, key, version, publicKey, until } = anchor;
      result.push({ hash, sequence, key, version, publicKey, until });
    }
    return result;
  }

  // Announces a series signer at the tail unless the series already trusts
  // exactly its version: a root announcement for a new series, otherwise a
  // rotation endorsed by the version it retires
  announce(series, signer, options = {}) {
    if (!isSeries(series) || series === CHAIN_SERIES) {
      throw new TypeError('Invalid announcement series');
    }
    const store = options.keyStore ?? this.#keyStore;
    const own = keySigner(signer, store);
    if (!own) throw new TypeError('Announcement signer required');
    const previous = keySigner(options.previousSigner ?? null, store);
    return this.#change(async () => {
      const { tail } = await this.#ready();
      const state = await stateOf(own);
      const { head } = await this.#establish(tail);
      const current = this.#anchors.get(head.heads.get(series));
      if (!current || !isSameSigner(current, state)) {
        const { until } = options;
        const rotating = { signer: own, own: state, previous, store, until };
        await this.#rotate(tail, series, rotating);
      }
      return (await this.announcements(series)).at(-1);
    });
  }

  // Replaces a block by a pruned marker; used by checkpoint pruning only
  // A block this chain returned from readBlock may be passed back: it is
  // checked against its hash instead of being read and verified again
  async markPruned(hash, marker, known = undefined) {
    let block = null;
    if (this.#issued.delete(known)) {
      const actual = await hashHeader(known);
      if (actual === hash) block = known;
    }
    block ??= await this.readBlock(hash);
    if (block.pruned) return;
    if (isAnchorBlock(block)) {
      throw codedError('EINVALID', `Audit anchors are never pruned: ${hash}`);
    }
    const folder = blockFolderOf(this.#folder, hash);
    if (block.record !== true) this.#headers.delete(hash);
    if (!marker && block.record !== true) {
      // The filename identifies deliberately unavailable detail. Only a
      // validation boundary needs sequence metadata and a signed proof.
      await this.#files.protect(async () => {
        await this.#files.write(folder, `${hash}.pruned`, '');
        await this.#removeBlockFile(hash);
      });
      return;
    }
    const { chain, sequence, previous, timestamp } = block;
    const head = { pruned: true, hash, chain, sequence, previous, timestamp };
    if (block.record === true) head.header = withoutData(block);
    const text = canonical({ ...marker, ...head });
    await this.#files.write(folder, `${hash}.json`, text);
  }

  // A block is signed exactly as its anchor expects: by the announced
  // key and version, or unsigned in an unsigned chain
  async #checkSignature(hash, block) {
    const { signing, reason } = await this.#signingOf(hash, block);
    if (reason) return reason;
    const { signer, signerVersion, signature } = block;
    if (signing.key === null) {
      return signature === undefined ? '' : `Unexpected signature: ${hash}`;
    }
    if (signature === undefined) return `Missing block signature: ${hash}`;
    if (signer !== signing.key || signerVersion !== signing.version) {
      return `Unannounced block signer: ${signer} v${signerVersion}`;
    }
    if (!signing.publicKey) {
      // Only the root version is read from outside the chain
      const named = `${signer} v${signerVersion}`;
      return `Signer key unavailable: ${named}; ${ROOT_HINT}`;
    }
    const isValid = await verify(
      signing.publicKey,
      BLOCK_DOMAIN,
      hash,
      signature,
    );
    return isValid ? '' : 'Invalid block signature';
  }

  // Structure, identity, content and signature of a block or kept header
  async #check(hash, block, isHeader = false) {
    const reason = checkBlock(block, isHeader);
    if (reason) return `${reason}: ${hash}`;
    if (block.chain !== this.#id) return `Foreign chain block: ${hash}`;
    const actual = await hashHeader(block);
    if (actual !== hash) return `Block hash mismatch: ${hash}`;
    if (!isHeader && block.record === true) {
      const dataHash = await digest(BLOCK_DATA_DOMAIN, block.data);
      if (block.dataHash !== dataHash) {
        return `Block data hash mismatch: ${hash}`;
      }
    }
    return this.#checkSignature(hash, block);
  }

  async #checkMarker(hash, marker, sequence, checkpoints) {
    if (marker.hash !== hash) return false;
    const isOwn = marker.chain === this.#id && marker.sequence === sequence;
    if (!isOwn) return false;
    if (!checkpoints) return false;
    return checkpoints.covers(marker);
  }

  async #startOf(from, tail, checkpoints) {
    if (!from) return { hash: tail.hash, sequence: tail.sequence, reason: '' };
    const entry = await this.#load(from);
    const sequence = entry.block?.sequence ?? entry.marker?.sequence;
    if (!isSequence(sequence) || sequence > tail.sequence) {
      const reason = `Not a chain member: ${from}`;
      return { hash: from, sequence: -1, reason };
    }
    const isMember = await this.#isMember(from, sequence, tail, checkpoints);
    const reason = isMember ? '' : `Not a chain member: ${from}`;
    return { hash: from, sequence, reason };
  }

  async validate(options = {}) {
    const { last = Infinity, from = null, checkpoints = null } = options;
    if (last !== Infinity && (!isSequence(last) || !last)) {
      throw new RangeError('Invalid validation length');
    }
    if (from !== null && !isDigest(from)) {
      throw new TypeError('Invalid start hash');
    }
    const tail = await this.#readTail();
    if (tail === null || tail.chain !== this.#id) {
      return { valid: false, count: 0, detail: 'missing', reason: 'No tail' };
    }
    const start = await this.#startOf(from, tail, checkpoints);
    let { hash, sequence } = start;
    let count = 0;
    const result = (valid, detail, reason) =>
      reason ? { valid, count, detail, reason } : { valid, count, detail };
    if (start.reason) return result(false, 'missing', start.reason);
    let later = null;
    while (count < last) {
      const entry = await this.#load(hash);
      if (entry.marker) {
        const { marker } = entry;
        const covers = this.#checkMarker(hash, marker, sequence, checkpoints);
        const isCovered = await covers;
        if (isCovered) return result(true, 'summarized', '');
        const reason = `Pruned block is not covered by a checkpoint: ${hash}`;
        return result(false, 'missing', reason);
      }
      const isMissing = !entry.block && !entry.reason;
      const absent = `Block not found: ${hash}`;
      if (isMissing) return result(false, 'missing', absent);
      const reason = linkError(hash, sequence, entry);
      if (reason) return result(false, 'full', reason);
      if (later && later.block.rotation !== anchorAfter(hash, entry.block)) {
        const link = `Invalid rotation link: ${later.hash}`;
        return result(false, 'full', link);
      }
      count++;
      if (sequence === 0) break;
      later = { hash, block: entry.block };
      hash = entry.block.previous;
      sequence--;
    }
    return result(true, 'full', '');
  }
}

const openChain = async (options) => {
  const chain = new Blockchain(options);
  await chain.open(options.chain);
  return chain;
};

const chainExists = async (files, folder = CHAIN_FOLDER) => {
  const tail = await files.read(folder, TAIL_FILE);
  return tail !== undefined;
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

const merkleRoot = (leafHashes) => {
  if (leafHashes.length === 0) return Promise.resolve(MERKLE_EMPTY);
  return subtreeRoot(leafHashes, 0, leafHashes.length);
};

// RFC 9162 2.1.3.1: siblings ordered from the leaf to the root
const inclusionProof = async (leafHashes, index, memo) => {
  const isIndex = Number.isSafeInteger(index) && index >= 0;
  if (!isIndex || index >= leafHashes.length) {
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

const leafHashesOf = (leaves) =>
  Promise.all(leaves.map(([kind, hash]) => leafHash(kind, hash)));

const EPOCH_PAGE = 256;

const treeError = () => codedError('EINVALID', 'Invalid epoch tree');

const epochPageName = (depth, number) => `${depth}-${number}.json`;

// Full pages form perfectly balanced RFC 9162 subtrees. The last page
// at each level may be shorter. Combining its root preserves the same
// split points as a single tree over the original ordered leaves.
class EpochPages {
  #files;
  #folder;
  #tree;
  #name;
  #levels = [];
  #numbers = [];
  #count = 0;
  #source;
  #published;

  constructor(files, folder, start, published = false) {
    this.#published = published;
    this.#files = files;
    this.#folder = folder;
    this.#tree = `${folder}/${start}.tree`;
    this.#name = `${start}.leaves.json`;
  }

  async #save(folder, name, value) {
    const text = canonical(value);
    if (this.#published) {
      const stored = await this.#files.read(folder, name);
      if (stored !== text) throw treeError();
    } else {
      await this.#files.write(folder, name, text);
    }
  }

  async #flush(depth) {
    const page = this.#levels[depth];
    const number = this.#numbers[depth] ?? 0;
    const name = epochPageName(depth, number);
    await this.#save(this.#tree, name, page);
    const hashes = depth === 0 ? await leafHashesOf(page) : page;
    const root = await merkleRoot(hashes);
    this.#numbers[depth] = number + 1;
    this.#levels[depth] = [];
    await this.#push(depth + 1, root);
  }

  async #push(depth, value) {
    this.#levels[depth] ??= [];
    const page = this.#levels[depth];
    page.push(value);
    if (page.length === EPOCH_PAGE) await this.#flush(depth);
  }

  async append(row) {
    this.#count++;
    await this.#push(0, row);
  }

  async finish() {
    const count = this.#count;
    if (!count) return { count, root: MERKLE_EMPTY };
    if (count < EPOCH_PAGE) {
      const rows = this.#levels[0];
      await this.#save(this.#folder, this.#name, rows);
      return { count, root: await merkleRoot(await leafHashesOf(rows)) };
    }
    let depth = 0;
    while (true) {
      const page = this.#levels[depth];
      if (depth > 0 && !this.#numbers[depth] && page.length === 1) {
        await this.#save(this.#folder, this.#name, { count });
        return { count, root: page[0] };
      }
      if (page.length) await this.#flush(depth);
      depth++;
    }
  }

  async #manifest() {
    if (this.#source === undefined) {
      const raw = await this.#files.read(this.#folder, this.#name);
      this.#source = raw === undefined ? null : JSON.parse(raw);
    }
    return this.#source;
  }

  async #page(depth, number, total) {
    const manifest = await this.#manifest();
    const width = Math.ceil(total / EPOCH_PAGE ** depth);
    const size = Math.min(EPOCH_PAGE, width - number * EPOCH_PAGE);
    if (size < 1) throw treeError();
    if (total < EPOCH_PAGE) {
      if (
        depth ||
        number ||
        !Array.isArray(manifest) ||
        manifest.length !== total
      ) {
        throw treeError();
      }
      return manifest;
    }
    if (manifest?.count !== total) throw treeError();
    const text = await this.#files.read(
      this.#tree,
      epochPageName(depth, number),
    );
    const page = text === undefined ? null : JSON.parse(text);
    if (!Array.isArray(page) || page.length !== size) throw treeError();
    return page;
  }

  async page(checkpoint, number) {
    const { count } = checkpoint;
    const leaves = await this.#page(0, number, count);
    const hashes = await leafHashesOf(leaves);
    let root = await merkleRoot(hashes);
    let width = Math.ceil(count / EPOCH_PAGE);
    const path = [];
    let cursor = number;
    for (let depth = 1; width > 1; depth++) {
      const index = cursor % EPOCH_PAGE;
      cursor = Math.floor(cursor / EPOCH_PAGE);
      const upper = await this.#page(depth, cursor, count);
      if (upper[index] !== root) throw treeError();
      const siblings = await inclusionProof(upper, index);
      path.push(...siblings);
      root = await merkleRoot(upper);
      width = Math.ceil(width / EPOCH_PAGE);
    }
    if (root !== checkpoint.root) throw treeError();
    return { leaves, hashes, path };
  }

  async remove() {
    const manifest = await this.#manifest();
    if (manifest && !Array.isArray(manifest)) {
      let width = manifest.count;
      if (!Number.isSafeInteger(width) || width < EPOCH_PAGE) throw treeError();
      for (let depth = 0; width > 1; depth++) {
        width = Math.ceil(width / EPOCH_PAGE);
        for (let page = 0; page < width; page++) {
          await this.#files.remove(this.#tree, epochPageName(depth, page));
        }
      }
    }
    await this.#files.remove(this.#folder, this.#name);
  }
}

// checkpoints.js

const CHECKPOINT_DOMAIN = 'gs:checkpoint:1';
const CHECKPOINT_PROTOCOL = 1;
const INVOCATION_DOMAIN = 'gs:invocation-receipt:1';
const SCAN_DOMAIN = 'gs:checkpoint-scan:1';
const PERIOD_LEVELS = ['epoch', 'hour', 'day', 'month', 'year'];
const PERIOD_SHARD = { epoch: 'day', hour: 'day', day: 'year', month: 'year' };
const LEAF_KINDS = ['block', 'commitment', 'checkpoint'];
const EPOCH_MS = 300000;
const HOUR_MS = 3600000;
const DAY_MS = 86400000;
const MAX_PENDING_BYTES = 1048576;
const BLOCK_SCAN_PAGE = 256;
const fixedPeriod = (timeMs, sizeMs) => {
  const start = Math.floor(timeMs / sizeMs) * sizeMs;
  return { start, end: start + sizeMs };
};

const monthPeriod = (timeMs) => {
  const date = new Date(timeMs);
  const year = date.getUTCFullYear();
  const month = date.getUTCMonth();
  return { start: Date.UTC(year, month, 1), end: Date.UTC(year, month + 1, 1) };
};

const yearPeriod = (timeMs) => {
  const year = new Date(timeMs).getUTCFullYear();
  return { start: Date.UTC(year, 0, 1), end: Date.UTC(year + 1, 0, 1) };
};

const PERIOD_BOUNDS = {
  epoch: fixedPeriod,
  hour: (timeMs) => fixedPeriod(timeMs, HOUR_MS),
  day: (timeMs) => fixedPeriod(timeMs, DAY_MS),
  month: monthPeriod,
  year: yearPeriod,
};

const periodOf = (level, timeMs, epochMs = EPOCH_MS) => {
  const bounds = PERIOD_BOUNDS[level];
  if (!bounds) throw new TypeError(`Unknown period level: ${level}`);
  if (!Number.isFinite(timeMs)) throw new TypeError('Invalid period time');
  const { start, end } = bounds(timeMs, epochMs);
  return { level, start, end };
};

// The next coarser (step 1) or finer (step -1) level, undefined past the ends
const levelAt = (level, step) => {
  const index = PERIOD_LEVELS.indexOf(level);
  return index < 0 ? undefined : PERIOD_LEVELS[index + step];
};

const parentPeriod = (period) => {
  const level = levelAt(period.level, 1);
  return level ? periodOf(level, period.start) : null;
};

const isWithin = (outer, inner) =>
  outer.start <= inner.start && inner.end <= outer.end;

const isParentOf = (parent, child) =>
  levelAt(child.level, 1) === parent.level && isWithin(parent, child);

const hashCheckpoint = (checkpoint) =>
  digest(CHECKPOINT_DOMAIN, withoutSignature(checkpoint));

const isPosition = (value) =>
  value === null || (Number.isSafeInteger(value) && value >= 0);

const isCheckpoint = (value) => {
  if (typeof value !== 'object' || value === null) return false;
  const { level, start, end, count, previous, children } = value;
  const isPeriod = PERIOD_LEVELS.includes(level) && Number.isFinite(start);
  if (!isPeriod || !Number.isFinite(end) || end <= start) return false;
  if (!isUuid(value.chain) || value.protocol !== CHECKPOINT_PROTOCOL) {
    return false;
  }
  if (!Number.isSafeInteger(count) || count < 0 || !isDigest(value.root)) {
    return false;
  }
  const { first, last, signer, sealed } = value;
  if (
    sealed !== null &&
    (!sealed ||
      !Number.isSafeInteger(sealed.sequence) ||
      sealed.sequence < 0 ||
      !isDigest(sealed.hash) ||
      !isDigest(sealed.rotation) ||
      (sealed.recordRoot !== null && !isDigest(sealed.recordRoot)))
  ) {
    return false;
  }
  if (!isSegment(signer) || !isKeyVersion(value.signerVersion)) return false;
  if (!isDigest(value.signerTrust)) return false;
  if (!isPosition(first) || !isPosition(last)) return false;
  if ((first === null) !== (last === null) || first > last) return false;
  if (
    first !== null &&
    (count === 0 || (level === 'epoch' && last - first >= count))
  ) {
    return false;
  }
  if (count === 0 && value.root !== MERKLE_EMPTY) return false;
  const duration = end - start;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) return false;
  if (level === 'epoch' && HOUR_MS % duration !== 0) return false;
  const period = periodOf(level, start, duration);
  if (period.start !== start || period.end !== end) return false;
  if (previous !== null && !isDigest(previous)) return false;
  if (value.prior !== undefined) {
    const prior = value.prior;
    if (
      !prior ||
      !isDigest(prior.hash) ||
      !PERIOD_LEVELS.includes(prior.level) ||
      !Number.isSafeInteger(prior.start)
    ) {
      return false;
    }
  }
  const hasChildren = children !== undefined;
  if (hasChildren && !isDigestList(children)) return false;
  if (level === 'epoch') return !hasChildren;
  return hasChildren ? children.length === count : count === 0;
};

// A key lookup is asked for the exact signer version of that checkpoint;
// a fixed key is the one pinned key
const isSignedBy = async (checkpoint, hash, publicKey) => {
  const { signature, signer, signerVersion } = checkpoint;
  if (typeof signature !== 'string') return false;
  const key =
    typeof publicKey === 'function'
      ? await publicKey(signer, signerVersion, checkpoint)
      : publicKey;
  return !!key && verify(key, CHECKPOINT_DOMAIN, hash, signature);
};

const verifyCheckpoint = async (checkpoint, issuer) => {
  if (!isCheckpoint(checkpoint) || !issuer?.publicKey) return false;
  const same = checkpoint.chain === issuer.chain;
  if (!same || checkpoint.signer !== issuer.signer) return false;
  return isSignedBy(
    checkpoint,
    await hashCheckpoint(checkpoint),
    issuer.publicKey,
  );
};

const isProof = (proof) => {
  const isObject = typeof proof === 'object' && proof !== null;
  if (!isObject || proof.protocol !== CHECKPOINT_PROTOCOL) return false;
  const { leaf, steps } = proof;
  const isLeaf = typeof leaf === 'object' && leaf !== null;
  if (!isLeaf || !LEAF_KINDS.includes(leaf.kind) || !isDigest(leaf.hash)) {
    return false;
  }
  return (
    Array.isArray(steps) &&
    steps.length > 0 &&
    steps.length <= PERIOD_LEVELS.length &&
    steps.every((step) => step && typeof step === 'object')
  );
};

const verifyProof = async (proof, trusted, publicKey = null) => {
  if (!isProof(proof) || !isCheckpoint(trusted)) return false;
  const trustedHash = await hashCheckpoint(trusted);
  if (publicKey) {
    const isTrusted = await isSignedBy(trusted, trustedHash, publicKey);
    if (!isTrusted) return false;
  }
  const { steps } = proof;
  const isCheckpointLeaf = proof.leaf.kind === 'checkpoint';
  if (!isCheckpointLeaf && steps[0].checkpoint?.level !== 'epoch') return false;
  let leaf = await leafHash(proof.leaf.kind, proof.leaf.hash);
  let previous = null;
  for (const { checkpoint, index, path } of steps) {
    if (!isCheckpoint(checkpoint) || checkpoint.chain !== trusted.chain) {
      return false;
    }
    if (previous !== null && !isParentOf(checkpoint, previous)) return false;
    const { count: size, root } = checkpoint;
    const isIncluded = await verifyInclusion({ leaf, index, size, path, root });
    if (!isIncluded) return false;
    const hash = await hashCheckpoint(checkpoint);
    // The step that repeats the trusted checkpoint was verified with it
    const isTrusted = hash === trustedHash;
    if (isTrusted && checkpoint.signature === trusted.signature) return true;
    if (publicKey) {
      const isValid = await isSignedBy(checkpoint, hash, publicKey);
      if (!isValid) return false;
    }
    if (isTrusted) return true;
    leaf = await leafHash('checkpoint', hash);
    previous = checkpoint;
  }
  return false;
};

// Match the exact submitted signed child header before trusting its inclusion.
const verifyReceipt = async (commitment, proof, trusted, publicKey) => {
  if (!publicKey || !isCheckpoint(commitment) || !isProof(proof)) return false;
  if (proof.leaf.kind !== 'commitment' || trusted?.chain === commitment.chain) {
    return false;
  }
  const hash = await hashCheckpoint(commitment);
  return proof.leaf.hash === hash && verifyProof(proof, trusted, publicKey);
};

const MAX_CONTINUITY = 128;
const SIGNED_CACHE = 256;

const anchorGraph = async (evidence, key, chain) => {
  const headers = new Map();
  const proofs = new Map();
  for (const item of evidence) {
    if (isProof(item) && item.leaf.kind === 'checkpoint') {
      proofs.set(item.leaf.hash, item);
    } else if (isCheckpoint(item) && item.chain === chain) {
      const hash = await hashCheckpoint(item);
      if (await isSignedBy(item, hash, key)) headers.set(hash, item);
    }
  }
  return { headers, proofs };
};

const ancestorsOf = async (header, hash, proofs, key) => {
  const result = new Map([[hash, header]]);
  const proof = proofs.get(hash);
  if (!proof) return result;
  const top = proof.steps.at(-1).checkpoint;
  const verified = await verifyProof(proof, top, key);
  if (!verified) return result;
  let child = header;
  let digest = hash;
  for (const { checkpoint, index } of proof.steps) {
    if (
      !isParentOf(checkpoint, child) ||
      checkpoint.children?.[index] !== digest
    ) {
      break;
    }
    const slot =
      child.level === 'month'
        ? new Date(child.start).getUTCMonth()
        : Math.floor(
            (child.start - checkpoint.start) / (child.end - child.start),
          );
    if (slot !== index) break;
    digest = await hashCheckpoint(checkpoint);
    result.set(digest, checkpoint);
    child = checkpoint;
  }
  return result;
};

const compareAnchor = async (trusted, presented, options = {}) => {
  const { publicKey = null, evidence = [] } = options;
  if (!isCheckpoint(trusted)) throw new TypeError('Invalid trusted anchor');
  if (!isCheckpoint(presented) || presented.chain !== trusted.chain) {
    return 'unverifiable';
  }
  if (!Array.isArray(evidence) || evidence.length > MAX_CONTINUITY) {
    return 'unverifiable';
  }
  const trustedHash = await hashCheckpoint(trusted);
  const presentedHash = await hashCheckpoint(presented);
  if (publicKey) {
    const signed = await isSignedBy(presented, presentedHash, publicKey);
    if (!signed) return 'unverifiable';
  }
  if (presentedHash === trustedHash) return 'same';
  if (!publicKey) return 'unverifiable';
  const signed = await isSignedBy(trusted, trustedHash, publicKey);
  if (!signed) return 'unverifiable';
  if (presented.level === trusted.level && presented.start === trusted.start) {
    return 'conflict';
  }
  if (presented.end < trusted.end) return 'rollback';
  const { headers, proofs } = await anchorGraph(
    evidence,
    publicKey,
    trusted.chain,
  );
  const known = await ancestorsOf(trusted, trustedHash, proofs, publicKey);
  for (const [hash, header] of known) headers.set(hash, header);
  const queue = [[presentedHash, presented]];
  const checked = new Set();
  let conflict = false;
  while (queue.length) {
    const [hash, head] = queue.pop();
    if (known.has(hash)) return 'extends';
    if (checked.has(hash) || head.end < trusted.end) continue;
    checked.add(hash);
    const older = await ancestorsOf(head, hash, proofs, publicKey);
    for (const [parent, header] of older) {
      if (parent !== hash) queue.push([parent, header]);
    }
    for (const retained of known.values()) {
      if (head.level === retained.level && head.start === retained.start) {
        conflict = true;
      }
    }
    for (const link of [head.previous, head.prior?.hash]) {
      const prev = headers.get(link);
      if (!prev) continue;
      if (
        link === head.previous &&
        (prev.level !== head.level || prev.end > head.start)
      ) {
        continue;
      }
      if (
        link === head.prior?.hash &&
        (prev.level !== head.prior.level ||
          prev.start !== head.prior.start ||
          prev.end > head.end)
      ) {
        continue;
      }
      queue.push([link, prev]);
    }
  }
  return conflict ? 'conflict' : 'unverifiable';
};

const emptyHeads = () => {
  const heads = {};
  for (let i = 0; i < PERIOD_LEVELS.length; i++) {
    heads[PERIOD_LEVELS[i]] = null;
  }
  return heads;
};

const isPendingEntry = (entry) => {
  const isObject = typeof entry === 'object' && entry !== null;
  const isEntry = isObject && isDigest(entry.hash);
  return isEntry && Number.isFinite(entry.start);
};

// A period is sealed by its own checkpoint or by an empty one above it
const isSealed = (heads, depth, end) => {
  for (let i = depth; i < PERIOD_LEVELS.length; i++) {
    const head = heads[PERIOD_LEVELS[i]];
    if (head !== null && head.end >= end) return true;
  }
  return false;
};

const byArrival = (a, b) => {
  if (a.start !== b.start) return a.start - b.start;
  if (a.arrival !== b.arrival) return a.arrival - b.arrival;
  return a.hash < b.hash ? -1 : 1;
};

const epochContent = async (period, pages, blocks, position, pending) => {
  const sealed = [];
  let first = null;
  let tip = null;
  while (blocks.current && blocks.current.timestamp < period.end) {
    const { hash, sequence, recordRoot, rotation } = blocks.current;
    await pages.append(['block', hash]);
    if (first === null) first = sequence;
    tip = { sequence, hash, recordRoot, rotation };
    await blocks.advance();
  }
  let item = position;
  while (item < pending.length && pending[item].start < period.end) {
    const entry = pending[item++];
    await pages.append(['commitment', entry.hash]);
    sealed.push(entry);
  }
  const last = tip?.sequence ?? null;
  const tree = await pages.finish();
  const content = { ...tree, first, last, sealed: tip };
  return { content, entries: sealed, pending: item };
};

class Checkpoints {
  #files = null;
  #chain = null;
  #folder = '';
  #signer = null;
  #previousSigner = null;
  #keyStore = null;
  #keys = null;
  #publicKey = null;
  #isFixed = false;
  #signed = new Set();
  #pairVerified = null;
  #entry = null;
  #isLookup = false;
  #trustedRoot = null;
  #epochMs = EPOCH_MS;
  #retention = null;
  #retainBlock = null;
  #maxPendingBytes = MAX_PENDING_BYTES;
  #now = null;
  #pending = null;
  #pendingBytes = 0;
  #arrival = 0;

  constructor(files, chain, options = {}) {
    const { signer = null, folder = 'audit/periods' } = options;
    const epochMs = options.epochMs ?? EPOCH_MS;
    const isEpoch = Number.isSafeInteger(epochMs) && epochMs > 0;
    if (!isEpoch || HOUR_MS % epochMs !== 0) {
      throw new RangeError('Epoch must divide one hour');
    }
    this.#files = files;
    this.#chain = chain;
    this.#folder = folder;
    const keyStore = options.keyStore ?? null;
    this.#signer = keySigner(signer, keyStore);
    this.#previousSigner = keySigner(options.previousSigner, keyStore);
    this.#keyStore = keyStore;
    this.#keys = keyStore ? publicKeysOf(keyStore) : null;
    // An explicit key or lookup is the caller's pin; otherwise each
    // checkpoint verifies with the key the chain announced for it
    const trusted = options.keys ?? options.publicKey ?? null;
    const announced = (signer, version, checkpoint) =>
      this.#announcedKey(signer, version, checkpoint);
    this.#publicKey = trusted ?? announced;
    this.#isFixed = trusted !== null && typeof trusted !== 'function';
    this.#isLookup = typeof trusted === 'function';
    this.#epochMs = epochMs;
    this.#retention = options.retention ?? { level: 'day' };
    this.#retainBlock = options.retainBlock ?? null;
    this.#maxPendingBytes = options.maxPendingBytes ?? MAX_PENDING_BYTES;
    this.#now = options.now ?? Date.now;
  }

  #periodOf(level, timeMs) {
    return periodOf(level, timeMs, this.#epochMs);
  }

  #location(period) {
    const shardLevel = PERIOD_SHARD[period.level];
    const shard = shardLevel ? periodOf(shardLevel, period.start).start : 0;
    return `${this.#folder}/${period.level}/${shard}`;
  }

  #hashFolder(kind, hash) {
    return `${this.#folder}/${kind}/${hash.slice(0, 2)}`;
  }

  async #readJson(folder, name) {
    const text = await this.#files.read(folder, name);
    if (text === undefined) return null;
    const value = parseJson(text);
    if (value !== null) return value;
    throw codedError('EINVALID', `Corrupted file: ${folder}/${name}`);
  }

  #writeJson(folder, name, value) {
    return this.#files.write(folder, name, canonical(value));
  }

  async read(level, start) {
    const folder = this.#location(this.#periodOf(level, start));
    const checkpoint = await this.#readJson(folder, `${start}.json`);
    if (checkpoint === null) return null;
    const isSame = checkpoint.level === level && checkpoint.start === start;
    if (isCheckpoint(checkpoint) && isSame) return checkpoint;
    const message = `Corrupted checkpoint: ${level} ${start}`;
    throw codedError('EINVALID', message);
  }

  #pages(period, published = false) {
    return new EpochPages(
      this.#files,
      this.#location(period),
      period.start,
      published,
    );
  }

  async #loadState() {
    const state = await this.#readJson(this.#folder, 'state.json');
    if (state !== null && state.chain !== this.#chain.id) {
      throw codedError('EINVALID', 'Checkpoints belong to another chain');
    }
    return state;
  }

  async #saveState(state) {
    await this.#writeJson(this.#folder, 'state.json', state);
    return state;
  }

  async requireTail() {
    const state = await this.#loadState();
    const checkpoint = state ? await this.latest() : null;
    const sealed = checkpoint?.sealed ?? null;
    if (
      state &&
      (state.sequence !== (sealed?.sequence ?? -1) ||
        state.hash !== (sealed?.hash ?? null) ||
        state.recordRoot !== (sealed?.recordRoot ?? null) ||
        state.rotation !== (sealed?.rotation ?? null))
    ) {
      throw codedError(
        'EINVALID',
        'Checkpoint state contradicts its signed range',
      );
    }
    await this.#chain.verifyTail(sealed);
  }

  // Select the earliest remaining signed period with retained detail.
  async next(after = null) {
    const state = await this.#loadState();
    if (!state) return null;
    const start = after ?? state.origin;
    if (!Number.isSafeInteger(start) || start < state.origin) {
      throw new RangeError('Invalid checkpoint cursor');
    }
    if (start >= state.cursor) return null;
    for (const level of PERIOD_LEVELS) {
      const period = this.#periodOf(level, start);
      const checkpoint = await this.read(level, period.start);
      if (!checkpoint || checkpoint.end <= start) continue;
      const valid = await this.#isVerified(checkpoint);
      if (!valid) {
        throw codedError('EINVALID', 'Invalid checkpoint signature');
      }
      return checkpoint;
    }
    throw codedError('EINVALID', 'Missing sealed checkpoint');
  }

  // A peer may have missed periods or retained a child of a pruned rollup.
  // Signed predecessor links and membership paths use the same trust key.
  async continuity(trusted, presented) {
    if (!isCheckpoint(trusted) || !isCheckpoint(presented)) return [];
    if (
      trusted.chain !== this.#chain.id ||
      presented.chain !== this.#chain.id
    ) {
      return [];
    }
    const hash = await hashCheckpoint(trusted);
    const signed = await this.#isSigned(trusted, hash);
    if (!signed) return [];
    const current = await hashCheckpoint(presented);
    if (
      current === hash ||
      presented.previous === hash ||
      presented.prior?.hash === hash
    ) {
      return [];
    }
    const desired = new Set([hash]);
    const result = [];
    const checked = new Set();
    const added = new Set();
    const queue = [presented];
    const promote = async (header, digest, initial) => {
      let steps;
      try {
        steps = await this.#extend([
          { checkpoint: header, index: 0, path: [] },
        ]);
      } catch (error) {
        if (error.code === 'EINVALID') return;
        throw error;
      }
      steps.shift();
      if (!steps.length) return;
      result.push({
        protocol: CHECKPOINT_PROTOCOL,
        leaf: { kind: 'checkpoint', hash: digest },
        steps,
      });
      for (const { checkpoint } of steps) {
        if (initial) desired.add(await hashCheckpoint(checkpoint));
        else queue.push(checkpoint);
      }
    };
    if (presented.end < trusted.end) return result;
    let calls = 0;
    await promote(trusted, hash, true);
    while (
      queue.length &&
      result.length < MAX_CONTINUITY - 2 &&
      calls++ < MAX_CONTINUITY
    ) {
      queue.sort(
        (a, b) =>
          PERIOD_LEVELS.indexOf(a.level) - PERIOD_LEVELS.indexOf(b.level) ||
          b.end - a.end,
      );
      const head = queue.pop();
      const digest = await hashCheckpoint(head);
      if (
        desired.has(digest) ||
        desired.has(head.previous) ||
        desired.has(head.prior?.hash)
      ) {
        break;
      }
      if (checked.has(digest) || head.end < trusted.end) continue;
      checked.add(digest);
      await promote(head, digest, false);
      const previous = this.#periodOf(head.level, head.start - 1);
      const links = [
        head.prior,
        head.previous && { ...previous, hash: head.previous },
      ];
      for (const link of links) {
        if (!link || added.has(link.hash)) continue;
        const prev = await this.read(link.level, link.start);
        if (!prev || prev.end < trusted.end) continue;
        const actual = await hashCheckpoint(prev);
        if (actual !== link.hash) continue;
        result.push(prev);
        added.add(link.hash);
        queue.push(prev);
      }
    }
    return result;
  }

  // Finest sealed checkpoint: the anchor a peer compares on reconnect
  async latest() {
    const state = await this.#loadState();
    if (state === null) return null;
    const levels = PERIOD_LEVELS.filter((level) => state.heads[level]);
    levels.sort((a, b) => state.heads[b].end - state.heads[a].end);
    for (const level of levels) {
      const head = state.heads[level];
      const period = this.#periodOf(level, head.end - 1);
      const checkpoint = await this.read(level, period.start);
      if (!checkpoint) continue;
      const hash = await hashCheckpoint(checkpoint);
      const valid = await this.#isVerified(checkpoint, hash);
      if (hash !== head.hash || !valid) {
        throw codedError('EINVALID', 'Invalid checkpoint head');
      }
      return checkpoint;
    }
    return null;
  }

  async #unsealedBlocks(state) {
    const head = await this.#chain.head();
    const stop = state ? state.sequence : -1;
    if (head.sequence < stop) {
      throw codedError('EINVALID', 'Chain is behind the sealed range');
    }
    // Audit links run backward. Spill only verified headers when the backlog
    // exceeds one page, then consume them forward across epoch boundaries.
    const scratch = `${this.#folder}/scan`;
    let hash = head.hash;
    let page = [];
    let next = null;
    let pages = 0;
    for (let sequence = head.sequence; sequence > stop; sequence--) {
      if (page.length === BLOCK_SCAN_PAGE) {
        const name = `${String(pages++)}.json`;
        const packet = { next, blocks: page.reverse() };
        next = await digest(SCAN_DOMAIN, packet);
        await this.#writeJson(scratch, name, packet);
        page = [];
      }
      const block = await this.#chain.readBlock(hash);
      if (block.pruned || block.sequence !== sequence) {
        const message = `Unsealed block unavailable: ${hash}`;
        throw codedError('EINVALID', message);
      }
      const recordRoot = block.record === true ? hash : block.recordRoot;
      const rotation = isAnchorBlock(block) ? hash : block.rotation;
      const { timestamp } = block;
      page.push({ hash, sequence, recordRoot, rotation, timestamp });
      hash = block.previous;
    }
    const sealed = state ? state.hash : null;
    if (hash !== sealed) {
      throw codedError('EINVALID', 'Chain does not extend sealed range');
    }
    page.reverse();
    let position = 0;
    const files = this.#files;
    const advance = async () => {
      position++;
      if (position < page.length || !pages) return;
      const name = `${String(--pages)}.json`;
      const packet = await this.#readJson(scratch, name);
      const checksum = packet ? await digest(SCAN_DOMAIN, packet) : null;
      if (checksum !== next) {
        throw codedError('EINVALID', 'Invalid checkpoint scan page');
      }
      next = packet.next;
      page = packet.blocks;
      position = 0;
      await files.remove(scratch, name);
    };
    return {
      get current() {
        return page[position];
      },
      advance,
      async close() {
        while (pages) await files.remove(scratch, `${String(--pages)}.json`);
      },
    };
  }

  #initialState(first) {
    const origin = periodOf('year', first.timestamp).start;
    const chain = this.#chain.id;
    const heads = emptyHeads();
    const pruned = emptyHeads();
    const sealed = { sequence: -1, hash: null, recordRoot: null };
    sealed.rotation = null;
    return { chain, origin, cursor: origin, pruned, ...sealed, heads };
  }

  async #loadPending() {
    const folder = `${this.#folder}/pending`;
    const names = await this.#files.list(folder);
    const pending = new Map();
    let bytes = 0;
    let arrival = 0;
    for (let i = 0; i < names.length; i++) {
      const text = await this.#files.read(folder, names[i]);
      const entry = text === undefined ? null : parseJson(text);
      if (!isPendingEntry(entry)) {
        throw codedError('EINVALID', 'Corrupted pending commitment');
      }
      pending.set(entry.hash, entry);
      bytes += text.length;
      arrival = Math.max(arrival, entry.arrival);
    }
    this.#pending = pending;
    this.#pendingBytes = bytes;
    this.#arrival = arrival;
    return pending;
  }

  async #settlePending(entries) {
    const folder = `${this.#folder}/pending`;
    for (let i = 0; i < entries.length; i++) {
      const { hash, start } = entries[i];
      const receipts = this.#hashFolder('receipts', hash);
      await this.#files.protect(async () => {
        await this.#writeJson(receipts, `${hash}.json`, { start });
        await this.#files.remove(folder, `${hash}.json`);
      });
      this.#pendingBytes -= canonical(entries[i]).length;
      this.#pending.delete(hash);
    }
  }

  // Pending entries before the cursor were sealed into their own epoch
  async #settleSealed(state) {
    const sealed = [];
    for (const entry of this.#pending.values()) {
      if (entry.start < state.cursor) sealed.push(entry);
    }
    await this.#settlePending(sealed);
  }

  #pendingList() {
    return Array.from(this.#pending.values()).sort(byArrival);
  }

  #nextPeriod(cursor, limit, nextMs) {
    for (let i = PERIOD_LEVELS.length - 1; i > 0; i--) {
      const period = this.#periodOf(PERIOD_LEVELS[i], cursor);
      const isAligned = period.start === cursor && period.end <= limit;
      const isEmpty = nextMs >= period.end;
      if (isAligned && isEmpty) return period;
    }
    return this.#periodOf('epoch', cursor);
  }

  // The announcement a checkpoint names must be the newest of this
  // series at its sealed position, under a trusted series root
  async #announcedKey(signer, version, checkpoint) {
    if (checkpoint?.chain !== this.#chain.id) return null;
    const list = await this.#chain.announcements(this.#folder);
    const index = list.findIndex(
      (item) => item.hash === checkpoint.signerTrust,
    );
    const entry = list[index];
    if (!entry || entry.key !== signer || entry.version !== version) {
      return null;
    }
    // A retired version signs only periods that end by the bound its
    // successor's announcement names, and seals no block after it
    const next = list[index + 1];
    const sealed = checkpoint.sealed?.sequence ?? -1;
    const bound = next?.until ?? -Infinity;
    if (next && (next.sequence <= sealed || checkpoint.end > bound)) {
      return null;
    }
    const isTrusted = await this.#isTrustedRoot(list[0]);
    return isTrusted ? entry.publicKey : null;
  }

  // The series root has the trust checkpoint keys always had: the own or
  // previous signer's key, or the key store's entry for that version
  async #isTrustedRoot(root) {
    if (this.#trustedRoot === root.hash) return true;
    let publicKey = null;
    for (const signer of [this.#signer, this.#previousSigner]) {
      if (publicKey || signer?.keyId !== root.key || signer.isStored) continue;
      const pinned = await signer.resolve();
      if (pinned?.version === root.version) publicKey = pinned.publicKey;
    }
    if (!publicKey && this.#keys) {
      publicKey = await this.#keys(root.key, root.version);
    }
    if (!publicKey) return false;
    const isSame = await isSamePublicKey(publicKey, root.publicKey);
    if (isSame) this.#trustedRoot = root.hash;
    return isSame;
  }

  // The series announces the own key version before it signs with it,
  // endorsed by the version it retires
  async #announce() {
    const signer = this.#signer;
    if (!isSegment(signer?.keyId)) {
      throw codedError('EUNTRUSTED', 'Checkpoint signer required');
    }
    const previousSigner = this.#previousSigner;
    const keyStore = this.#keyStore;
    // The retired version signed no period after the newest verified
    // checkpoint, once the periods it signed past the cursor are adopted;
    // a cursor that the signed heads do not reach is refused
    const until = async () => {
      await this.#adopt();
      const state = await this.#loadState();
      const latest = state ? await this.latest() : null;
      const bound = latest?.end ?? null;
      if ((state?.cursor ?? null) !== bound) {
        const reason = 'Checkpoint state contradicts its signed range';
        throw codedError('EINVALID', reason);
      }
      return bound;
    };
    const options = { previousSigner, keyStore, until };
    const entry = await this.#chain.announce(this.#folder, signer, options);
    const list = await this.#chain.announcements(this.#folder);
    const isTrusted = await this.#isTrustedRoot(list[0]);
    if (!isTrusted) {
      throw codedError('EUNTRUSTED', 'Checkpoint series root is not trusted');
    }
    return entry;
  }

  async #sign(body) {
    const hash = await hashCheckpoint(body);
    const signature = await this.#signer.sign(CHECKPOINT_DOMAIN, hash);
    const checkpoint = { ...body, signature };
    // The private key matches its trusted key once per fixed key or
    // announcement; a caller's key lookup is asked every time
    const pair = this.#isLookup ? null : body.signerTrust;
    if (pair === null || this.#pairVerified !== pair) {
      const valid = await isSignedBy(checkpoint, hash, this.#publicKey);
      if (!valid) {
        throw codedError(
          'EUNTRUSTED',
          'Checkpoint signer does not match trusted key',
        );
      }
      this.#pairVerified = pair;
    }
    this.#remember(hash, signature);
    return { hash, checkpoint };
  }

  // A fixed trusted key gives the same answer for the same signed hash, so
  // successes are kept; a key lookup can change and is asked every time
  #remember(hash, signature) {
    if (!this.#isFixed) return;
    trimOldest(this.#signed, SIGNED_CACHE - 1);
    this.#signed.add(`${hash}:${signature}`);
  }

  async #isSigned(checkpoint, hash) {
    if (this.#signed.has(`${hash}:${checkpoint.signature}`)) return true;
    const publicKey = this.#publicKey;
    const signed = await isSignedBy(checkpoint, hash, publicKey);
    if (signed) this.#remember(hash, checkpoint.signature);
    return signed;
  }

  async #publish(
    state,
    period,
    content,
    prior = this.read(period.level, period.start),
  ) {
    // A checkpoint names the announced key version it is signed with
    const own = this.#entry;
    if (own === null) {
      throw codedError('EUNTRUSTED', 'Checkpoint signer required');
    }
    const { level, start, end } = period;
    const { leaves, first, last, children } = content;
    let { root } = content;
    root ??= await merkleRoot(await leafHashesOf(leaves));
    const existing = await prior;
    const { sequence, hash: lastHash, recordRoot, rotation } = state;
    const sealed = content.sealed ?? {
      sequence,
      hash: lastHash,
      recordRoot,
      rotation,
    };
    const body = {
      level,
      start,
      end,
      chain: state.chain,
      protocol: CHECKPOINT_PROTOCOL,
      first,
      last,
      count: content.count ?? leaves.length,
      root,
      previous: state.heads[level]?.hash ?? null,
      sealed: sealed.sequence < 0 ? null : sealed,
      signer: own.key,
      signerVersion: own.version,
      signerTrust: own.hash,
    };
    if (state.tip && (!existing || existing.prior)) body.prior = state.tip;
    if (children !== undefined) body.children = children;
    let hash = await hashCheckpoint(body);
    let checkpoint = existing;
    if (existing) {
      // An earlier seal may have signed it before a rotation
      const known = await hashCheckpoint(existing);
      const { signer, signerVersion, signerTrust } = existing;
      const expected = { ...body, signer, signerVersion, signerTrust };
      const rebuilt = await hashCheckpoint(expected);
      if (known !== rebuilt) {
        throw codedError('ECONFLICT', 'Sealed checkpoint differs');
      }
      const valid = await this.#isVerified(existing, known);
      if (!valid) throw codedError('EINVALID', 'Invalid checkpoint signature');
      hash = known;
    } else {
      ({ checkpoint } = await this.#sign(body));
    }
    const heads = { ...state.heads, [level]: { end, hash } };
    const cursor = Math.max(state.cursor, end);
    const tip = { hash, level, start };
    const next = { ...state, cursor, heads, tip, ...sealed };
    // The signed checkpoint and the state that advances past it
    await this.#files.protect(async () => {
      if (!existing) {
        const folder = this.#location(period);
        await this.#writeJson(folder, `${start}.json`, checkpoint);
      }
      await this.#saveState(next);
    });
    return { state: next, checkpoint };
  }

  async #childrenOf(period) {
    const level = levelAt(period.level, -1);
    const children = [];
    let first = null;
    let last = null;
    let time = period.start;
    while (time < period.end) {
      const child = this.#periodOf(level, time);
      const checkpoint = await this.read(level, child.start);
      if (checkpoint === null) {
        throw codedError('EINVALID', `Missing child: ${level} ${time}`);
      }
      const hash = await hashCheckpoint(checkpoint);
      const valid = await this.#isVerified(checkpoint, hash);
      if (!valid) {
        throw codedError('EINVALID', 'Invalid child checkpoint');
      }
      children.push(hash);
      if (first === null) first = checkpoint.first;
      if (checkpoint.last !== null) last = checkpoint.last;
      time = child.end;
    }
    const leaves = children.map((hash) => ['checkpoint', hash]);
    return { leaves, first, last, children };
  }

  async #rollUp(state, published, isAdoption = false) {
    let next = state;
    for (let i = 1; i < PERIOD_LEVELS.length; i++) {
      const level = PERIOD_LEVELS[i];
      const period = this.#periodOf(level, next.cursor - 1);
      if (period.end !== next.cursor || period.start < next.origin) break;
      if (isSealed(next.heads, i, period.end)) continue;
      // Adoption ends at the first rollup that no seal signed
      const signed = isAdoption ? await this.read(level, period.start) : true;
      if (!signed) return null;
      const content = await this.#childrenOf(period);
      const result = await this.#publish(next, period, content);
      published.push(result.checkpoint);
      next = result.state;
    }
    return next;
  }

  // The largest period file a seal signed at the cursor, if any
  async #signedAt(cursor) {
    for (let i = PERIOD_LEVELS.length - 1; i >= 0; i--) {
      const period = this.#periodOf(PERIOD_LEVELS[i], cursor);
      if (period.start !== cursor) continue;
      const checkpoint = await this.read(period.level, cursor);
      if (checkpoint) return period;
    }
    return null;
  }

  // Seals the periods before the limit with the given announcement.
  // Adoption signs nothing: it takes the period files that a seal signed
  // before it stopped, as that seal would resume them, up to the first
  // period without one; a file that differs fails it
  async #advance(entry, limit, isAdoption = false) {
    const published = [];
    const stored = await this.#loadState();
    const blocks = await this.#unsealedBlocks(stored);
    this.#entry = entry;
    try {
      let state = stored ?? this.#initialState(blocks.current);
      await this.#loadPending();
      await this.#settleSealed(state);
      state = await this.#rollUp(state, published, isAdoption);
      const pending = this.#pendingList();
      let position = 0;
      while (state && state.cursor < limit) {
        const signed = isAdoption ? await this.#signedAt(state.cursor) : null;
        if (isAdoption && !signed) break;
        const nextBlock = blocks.current?.timestamp ?? Infinity;
        const nextEntry = pending[position]?.start ?? Infinity;
        const nextMs = Math.min(nextBlock, nextEntry);
        const end = signed ? signed.end : limit;
        const period = this.#nextPeriod(state.cursor, end, nextMs);
        const isEpoch = period.level === 'epoch';
        const empty = { leaves: [], first: null, last: null };
        const prior = await this.read(period.level, period.start);
        if (isAdoption && !prior) {
          throw codedError('ECONFLICT', 'Sealed checkpoint differs');
        }
        const pages = this.#pages(period, !!prior);
        const epoch = isEpoch
          ? await epochContent(period, pages, blocks, position, pending)
          : null;
        const content = epoch ? epoch.content : empty;
        const result = await this.#publish(state, period, content, prior);
        published.push(result.checkpoint);
        if (epoch) {
          await this.#settlePending(epoch.entries);
          position = epoch.pending;
        }
        state = await this.#rollUp(result.state, published, isAdoption);
      }
      return published;
    } finally {
      this.#entry = null;
      await blocks.close();
    }
  }

  // Inside the chain lock, before a rotation bounds the retiring version
  async #adopt() {
    const list = await this.#chain.announcements(this.#folder);
    await this.#advance(list.at(-1), Infinity, true);
  }

  async seal(nowMs = this.#now()) {
    const entry = await this.#announce();
    return this.#chain.serialize(async () => {
      const list = await this.#chain.announcements(this.#folder);
      if (list.at(-1)?.hash !== entry.hash) {
        throw codedError('ECONFLICT', 'Checkpoint signer rotated during seal');
      }
      const limit = this.#periodOf('epoch', nowMs).start;
      return this.#advance(entry, limit);
    });
  }

  async #checkCommitment(commitment, publicKey, nowMs) {
    if (!isCheckpoint(commitment)) {
      throw codedError('EINVALID', 'Invalid commitment');
    }
    if (commitment.chain === this.#chain.id) {
      throw codedError('EINVALID', 'Commitment of the own chain');
    }
    if (commitment.end > nowMs) {
      throw codedError('EINVALID', 'Commitment from the future');
    }
    const hash = await hashCheckpoint(commitment);
    const isSigned = await isSignedBy(commitment, hash, publicKey);
    if (!isSigned) {
      throw codedError('EUNTRUSTED', 'Invalid commitment signature');
    }
    return hash;
  }

  #receiptOf(hash, start) {
    const period = this.#periodOf('epoch', start);
    return { period, accepted: true, hash };
  }

  async admit(commitment, options = {}) {
    const { publicKey = null, chain: expected, signer, signal } = options;
    signal?.throwIfAborted();
    if (
      (expected && commitment?.chain !== expected) ||
      (signer && commitment?.signer !== signer)
    ) {
      throw codedError('EUNTRUSTED', 'Commitment identity mismatch');
    }
    const nowMs = options.now ?? this.#now();
    const hash = await this.#checkCommitment(commitment, publicKey, nowMs);
    return this.#chain.serialize(async () => {
      const pending = await this.#loadPending();
      signal?.throwIfAborted();
      const known = pending.get(hash);
      if (known) return this.#receiptOf(hash, known.start);
      const receipts = this.#hashFolder('receipts', hash);
      const sealed = await this.#readJson(receipts, `${hash}.json`);
      if (sealed) return this.#receiptOf(hash, sealed.start);
      const { chain, level } = commitment;
      const children = `${this.#folder}/children`;
      const name = `${chain}.json`;
      const saved = await this.#readJson(children, name);
      const heads = saved ?? {};
      const last = heads.latest ?? heads[level];
      if (last && last.hash !== hash && last.header?.end > commitment.end) {
        throw codedError('ECONFLICT', 'Conflicting or stale child commitment');
      }
      // Only a signed retained header can be extended by compareAnchor
      if (last?.header && last.hash !== hash) {
        const digest = await hashCheckpoint(last.header);
        const evidence = options.evidence ?? [];
        if (!Array.isArray(evidence) || evidence.length > MAX_CONTINUITY) {
          throw codedError('ELIMIT', 'Child continuity evidence limit');
        }
        const result = await compareAnchor(last.header, commitment, {
          publicKey,
          evidence,
        });
        if (digest !== last.hash || result !== 'extends') {
          throw codedError(
            'ECONFLICT',
            'Child checkpoint continuity is unverified',
          );
        }
      }
      const state = await this.#loadState();
      const open = this.#periodOf('epoch', nowMs).start;
      const start = state ? Math.max(open, state.cursor) : open;
      const child = { chain: commitment.chain, level: commitment.level };
      const arrival = this.#arrival + 1;
      const entry = { hash, start, arrival, child };
      const text = canonical(entry);
      if (this.#pendingBytes + text.length > this.#maxPendingBytes) {
        throw codedError('ELIMIT', 'Pending commitments limit');
      }
      const folder = `${this.#folder}/pending`;
      const slot = { start: commitment.start, hash, header: commitment };
      const latest = canonical({ ...heads, [level]: slot, latest: slot });
      const admit = async () => {
        signal?.throwIfAborted();
        await this.#files.write(children, name, latest, { signal });
        signal?.throwIfAborted();
        await this.#files.write(folder, `${hash}.json`, text, { signal });
      };
      await this.#files.protect(admit, { signal });
      this.#arrival = arrival;
      this.#pendingBytes += text.length;
      pending.set(hash, entry);
      return this.#receiptOf(hash, start);
    });
  }

  async #extend(steps) {
    const result = steps.slice();
    let child = result[result.length - 1].checkpoint;
    let period = parentPeriod(child);
    while (period) {
      const parent = await this.read(period.level, period.start);
      if (parent === null || !parent.children) break;
      const hash = await hashCheckpoint(child);
      const index = parent.children.indexOf(hash);
      if (index < 0) {
        throw codedError('EINVALID', `Child not in parent: ${hash}`);
      }
      const leaves = parent.children.map((item) => ['checkpoint', item]);
      const path = await inclusionProof(await leafHashesOf(leaves), index);
      result.push({ checkpoint: parent, index, path });
      child = parent;
      period = parentPeriod(child);
    }
    return result;
  }

  async #storedProof(hash) {
    if (!isDigest(hash)) throw new TypeError('Invalid proof digest');
    const folder = this.#hashFolder('proofs', hash);
    const proof = await this.#readJson(folder, `${hash}.json`);
    if (proof === null) return null;
    if (!isProof(proof) || proof.leaf.hash !== hash) {
      throw codedError('EINVALID', 'Corrupted proof');
    }
    const steps = await this.#extend(proof.steps);
    return { ...proof, steps };
  }

  async #proveLeaf(kind, hash, epoch, position) {
    if (epoch === null) return null;
    const pages = this.#pages(epoch);
    let offset =
      position ?? (epoch.first === null ? 0 : epoch.last - epoch.first + 1);
    while (offset < epoch.count) {
      const number = Math.floor(offset / EPOCH_PAGE);
      const page = await pages.page(epoch, number);
      const start = offset % EPOCH_PAGE;
      const found = page.leaves.findIndex(
        ([type, item], i) => i >= start && type === kind && item === hash,
      );
      if (found >= 0 && (position === undefined || found === start)) {
        return this.#pageProof(epoch, page, number * EPOCH_PAGE, found);
      }
      if (position !== undefined) return null;
      offset = (number + 1) * EPOCH_PAGE;
    }
    return null;
  }

  // Proof of leaf i of an epoch page, extended up to the newest checkpoint
  // Steps above the epoch are the same for each of its leaves: a caller
  // proving many leaves passes them in with a memo for the page tree
  async #pageProof(checkpoint, page, base, i, upper = null, memo = undefined) {
    const [kind, hash] = page.leaves[i];
    const inner = await inclusionProof(page.hashes, i, memo);
    const path = inner.concat(page.path);
    const first = { checkpoint, index: base + i, path };
    const steps = upper ? [first, ...upper] : await this.#extend([first]);
    return { protocol: CHECKPOINT_PROTOCOL, leaf: { kind, hash }, steps };
  }

  // End of an empty checkpoint written directly above the given level
  async #emptyCover(timeMs, depth) {
    for (let i = depth + 1; i < PERIOD_LEVELS.length; i++) {
      const period = this.#periodOf(PERIOD_LEVELS[i], timeMs);
      const checkpoint = await this.read(period.level, period.start);
      if (checkpoint && !checkpoint.children) return checkpoint.end;
    }
    return -1;
  }

  async #epochOf(block, state, maxPeriods) {
    const { sequence } = block;
    const from = this.#periodOf('epoch', block.timestamp).start;
    let time = Math.max(from, state.origin);
    let checked = 0;
    while (time < state.cursor) {
      if (++checked > maxPeriods) {
        throw codedError('ELIMIT', 'Proof lookup limit');
      }
      const epoch = await this.read('epoch', time);
      if (epoch === null) {
        const end = await this.#emptyCover(time, 0);
        time = end < 0 ? time + this.#epochMs : end;
        continue;
      }
      const isAfter = epoch.first !== null && epoch.first <= sequence;
      if (isAfter && sequence <= epoch.last) {
        return epoch;
      }
      time = epoch.end;
    }
    return null;
  }

  proof(blockHash) {
    return this.#findProof(blockHash, Infinity);
  }

  async #findProof(blockHash, maxPeriods) {
    const stored = await this.#storedProof(blockHash);
    if (stored?.leaf.kind === 'block') return stored;
    const block = await this.#chain.readBlock(blockHash);
    if (block.pruned) {
      throw codedError('EPRUNED', `Block detail was pruned: ${blockHash}`);
    }
    const state = await this.#loadState();
    if (!state || block.sequence > state.sequence) return null;
    const period = await this.#epochOf(block, state, maxPeriods);
    if (period === null) return null;
    return this.#proveLeaf(
      'block',
      blockHash,
      period,
      block.sequence - period.first,
    );
  }

  async receipt(commitmentHash) {
    const stored = await this.#storedProof(commitmentHash);
    if (stored?.leaf.kind === 'commitment') return stored;
    const folder = this.#hashFolder('receipts', commitmentHash);
    const index = await this.#readJson(folder, `${commitmentHash}.json`);
    if (index === null) return null;
    const epoch = await this.read('epoch', index.start);
    return this.#proveLeaf('commitment', commitmentHash, epoch);
  }

  async invocation(reference) {
    const { block: hash, target, contract, invocation, revision } = reference;
    const block = await this.#chain.readBlock(hash);
    const record = block.data;
    const evidence = record?.evidence;
    if (
      block.record !== true ||
      record?.type !== 'record' ||
      record.id !== target ||
      record.revision !== revision ||
      evidence?.status !== 'ok' ||
      evidence.contract !== contract ||
      evidence.invocation !== invocation ||
      evidence.target !== target ||
      !isDigest(evidence.result)
    ) {
      return null;
    }
    const proof = await this.#findProof(hash, MAX_CONTINUITY);
    if (!proof) return { pending: true };
    const top = proof.steps.at(-1).checkpoint;
    const verified = await verifyProof(proof, top, this.#publicKey);
    if (!verified) {
      throw codedError('EINVALID', 'Invalid invocation inclusion');
    }
    const receipt = {
      protocol: CHECKPOINT_PROTOCOL,
      chain: this.#chain.id,
      signer: this.#signer.keyId,
      contract,
      version: evidence.version,
      target,
      invocation,
      revision,
      block: hash,
      result: evidence.result,
      status: 'ok',
      timestamp: block.timestamp,
    };
    const signature = await this.#signer.sign(INVOCATION_DOMAIN, receipt);
    return { receipt, signature, proof };
  }

  async covers(marker) {
    if (!isDigest(marker.hash) || marker.chain !== this.#chain.id) return false;
    const proof = await this.#storedProof(marker.hash);
    if (proof?.leaf.kind !== 'block') return false;
    const { index, checkpoint } = proof.steps[0];
    if (
      checkpoint.first === null ||
      checkpoint.first + index !== marker.sequence ||
      checkpoint.last < marker.sequence
    ) {
      return false;
    }
    const top = proof.steps[proof.steps.length - 1].checkpoint;
    const trusted = await this.read(top.level, top.start);
    const publicKey = this.#publicKey;
    return !!trusted && !!publicKey && verifyProof(proof, trusted, publicKey);
  }

  async #isVerified(checkpoint, knownHash) {
    const hash =
      knownHash === undefined ? await hashCheckpoint(checkpoint) : knownHash;
    const { children } = checkpoint;
    if (children) {
      const leaves = children.map((item) => ['checkpoint', item]);
      const root = await merkleRoot(await leafHashesOf(leaves));
      if (root !== checkpoint.root) return false;
    }
    const publicKey = this.#publicKey;
    if (!publicKey || checkpoint.chain !== this.#chain.id) return false;
    return this.#isSigned(checkpoint, hash);
  }

  async #pinProofs(pinned) {
    for (const hash of pinned) {
      const folder = this.#hashFolder('proofs', hash);
      let proof = await this.#storedProof(hash);
      proof ??= await this.receipt(hash);
      proof ??= await this.#blockProof(hash);
      if (proof === null) {
        throw codedError('EPRUNED', `Requested proof unavailable: ${hash}`);
      }
      const top = proof.steps[proof.steps.length - 1].checkpoint;
      const isValid = await verifyProof(proof, top, this.#publicKey);
      if (!isValid) throw codedError('EINVALID', `Invalid proof: ${hash}`);
      await this.#writeJson(folder, `${hash}.json`, proof);
    }
    return pinned.length;
  }

  async #blockProof(hash) {
    try {
      return await this.proof(hash);
    } catch (error) {
      if (error.code === 'ENOTFOUND' || error.code === 'EPRUNED') return null;
      throw error;
    }
  }

  // The epoch's first proof is verified in full up to the top checkpoint;
  // the steps above the epoch are then shared, and every later leaf only
  // needs its inclusion in the signed epoch root
  async #pruneEpoch(checkpoint, pinned, marker, counts) {
    const pages = this.#pages(checkpoint);
    const head = await this.#chain.head();
    const floor = await this.#floorBlocks();
    const epoch = { checkpoint, head, floor, pinned, marker, counts };
    epoch.upper = null;
    for (let offset = 0; offset < checkpoint.count; offset += EPOCH_PAGE) {
      const number = Math.floor(offset / EPOCH_PAGE);
      const page = await pages.page(checkpoint, number);
      await this.#prunePage(epoch, page, offset);
    }
  }

  async #isProven(epoch, proof, index) {
    if (epoch.upper) {
      const { count: size, root } = epoch.checkpoint;
      const leaf = await leafHash(proof.leaf.kind, proof.leaf.hash);
      const { path } = proof.steps[0];
      return verifyInclusion({ leaf, index, size, path, root });
    }
    const top = proof.steps[proof.steps.length - 1].checkpoint;
    const isValid = await verifyProof(proof, top, this.#publicKey);
    if (isValid) epoch.upper = proof.steps.slice(1);
    return isValid;
  }

  async #prunePage(epoch, page, offset) {
    const { checkpoint, head, floor, pinned, marker, counts } = epoch;
    const { leaves } = page;
    const memo = new Map();
    const kept = new Set();
    const read = new Map();
    for (const [kind, hash] of leaves) {
      if (kind !== 'block' || pinned.has(hash)) continue;
      if (hash === head.hash || floor.has(hash)) {
        kept.add(hash);
        continue;
      }
      const block = await this.#chain.readBlock(hash);
      if (block.pruned) continue;
      // Anchors name who signs the chain and checkpoints: always kept
      const isRecord = block.record === true;
      let keep = isAnchorBlock(block);
      if (!keep && this.#retainBlock) {
        keep = await this.#retainBlock(hash, block.data, isRecord);
      }
      if (keep) kept.add(hash);
      else read.set(hash, block);
    }
    for (let i = 0; i < leaves.length; i++) {
      const [kind, hash] = leaves[i];
      if (pinned.has(hash)) continue;
      const next = leaves[i + 1];
      const boundary =
        !next ||
        next[0] !== 'block' ||
        pinned.has(next[1]) ||
        kept.has(next[1]);
      if (kind === 'commitment' || kept.has(hash) || boundary) {
        const { upper } = epoch;
        const proof = await this.#pageProof(
          checkpoint,
          page,
          offset,
          i,
          upper,
          memo,
        );
        const valid = await this.#isProven(epoch, proof, offset + i);
        if (!valid) {
          throw codedError('EINVALID', 'Invalid pruning proof');
        }
        await this.#writeJson(
          this.#hashFolder('proofs', hash),
          `${hash}.json`,
          proof,
        );
        counts.proofs++;
      }
      if (kind === 'block' && !kept.has(hash)) {
        const block = read.get(hash);
        read.delete(hash);
        await this.#chain.markPruned(hash, boundary ? marker : null, block);
        counts.blocks++;
      }
    }
  }

  // The sealed floor stays: a reopened chain checks the anchor its
  // checkpoint names against the floor header
  async #floorBlocks() {
    const state = await this.#loadState();
    return new Set(state?.hash ? [state.hash] : []);
  }

  async #pruneTree(checkpoint, pinned, marker, counts) {
    const level = levelAt(checkpoint.level, -1);
    let time = checkpoint.start;
    for (let i = 0; time < checkpoint.end; i++) {
      const period = this.#periodOf(level, time);
      time = period.end;
      const child = await this.read(level, period.start);
      if (child === null) {
        if (level === 'epoch') {
          await this.#pages(period).remove();
        }
        continue;
      }
      const hash = await hashCheckpoint(child);
      if (hash !== checkpoint.children[i]) {
        throw codedError('EINVALID', `Child mismatch: ${hash}`);
      }
      if (level === 'epoch') {
        await this.#pruneEpoch(child, pinned, marker, counts);
      } else if (child.children) {
        await this.#pruneTree(child, pinned, marker, counts);
      }
      await this.#files.remove(this.#location(period), `${period.start}.json`);
      if (level === 'epoch') {
        await this.#pages(period).remove();
      }
      counts.periods++;
    }
  }

  prune(options = {}) {
    const { before = this.#now(), pinned = [] } = options;
    const level = options.level ?? this.#retention.level ?? 'day';
    const depth = PERIOD_LEVELS.indexOf(level);
    if (depth < 1) {
      throw new RangeError(`Cannot retain level: ${level}`);
    }
    return this.#chain.serialize(async () => {
      const counts = { periods: 0, blocks: 0, proofs: 0 };
      const stored = await this.#loadState();
      if (!stored) return counts;
      const limit = Math.min(before, stored.cursor);
      let state = stored;
      let time = state.pruned[level] ?? state.origin;
      const first = this.#periodOf(level, time);
      const eligible = isSealed(state.heads, depth, first.end);
      if (first.end > limit || !eligible) return counts;
      // Re-anchor proofs already promised by an earlier pruning pass before
      // deleting the intermediate signed checkpoints they depend on. A proof
      // that already reaches the retained level depends on none of them.
      const kept = new Set(pinned);
      counts.proofs += await this.#pinProofs(Array.from(kept));
      for (const prefix of HEX) {
        const folder = `${this.#folder}/proofs/${prefix}`;
        const stale = [];
        for (const name of await this.#files.list(folder)) {
          const hash = name.slice(0, -5);
          if (!isDigest(hash) || kept.has(hash)) continue;
          const proof = await this.#readJson(folder, name);
          const top = isProof(proof) ? proof.steps.at(-1).checkpoint : null;
          if (PERIOD_LEVELS.indexOf(top?.level) < depth) stale.push(hash);
        }
        counts.proofs += await this.#pinProofs(stale);
      }
      while (time < limit) {
        const period = this.#periodOf(level, time);
        const isPublished = isSealed(state.heads, depth, period.end);
        if (period.end > limit || !isPublished) break;
        const checkpoint = await this.read(level, period.start);
        const cover = checkpoint
          ? period.end
          : await this.#emptyCover(time, depth);
        if (cover < 0) break;
        time = cover;
        if (checkpoint?.children) {
          const hash = await hashCheckpoint(checkpoint);
          const isValid = await this.#isVerified(checkpoint, hash);
          if (!isValid) {
            throw codedError('EINVALID', 'Unverified checkpoint');
          }
          const marker = { period, checkpoint: hash };
          await this.#pruneTree(checkpoint, kept, marker, counts);
        }
        const pruned = { ...state.pruned, [level]: Math.min(time, limit) };
        state = await this.#saveState({ ...state, pruned });
      }
      return counts;
    });
  }
}

// contract.js

const CONTRACT_DOMAIN = 'gs:contract:1';
const CONTRACT_ENTITY = 'contract';
const CONTRACT_TYPE = 'contract';
const CONTRACT_MAX_READS = 64;
const CONTRACT_MAX_BYTES = 1048576;
const CONTRACT_INTERNAL = Symbol('verified definition');
// Storage operations of a remote call: they fail with ELOCKED at once
// instead of waiting for unlock. Local callers use the storage itself
const IMMEDIATE = Symbol('immediate storage operations');
const CONTRACT_LOCAL = new WeakMap();
const CONTRACT_REGISTRY = new Map();
const contractEncoder = new TextEncoder();

const checkDefinition = (name, version) => {
  if (typeof name !== 'string' || name === '') {
    throw new TypeError('Contract name must be a non-empty string');
  }
  if (typeof version !== 'string' && !Number.isSafeInteger(version)) {
    throw new TypeError('Contract version must be a string or an integer');
  }
};

// Canonical text within the size limit: callers copy and digest this text
const limitedText = (value, label) => {
  const text = canonical(value);
  const size = contractEncoder.encode(text).length;
  if (size <= CONTRACT_MAX_BYTES) return text;
  throw codedError('ELIMIT', `Contract ${label} is too large`);
};

const defineContract = async (procedure, options) => {
  if (typeof procedure !== 'function') {
    throw new TypeError('Contract procedure must be a function');
  }
  const { name, version } = options;
  checkDefinition(name, version);
  const source = Function.prototype.toString.call(procedure);
  const trust = copyJson(options.trust ?? null);
  const definition = { type: CONTRACT_TYPE, name, version, source, trust };
  const text = limitedText(definition, 'definition');
  const hash = await digestText(CONTRACT_DOMAIN, text);
  return { hash, definition };
};

const checkContractRead = async (access, resource, data) => {
  if (!access) return;
  if (!access.canRead) {
    access.assert('read', resource, data);
    return;
  }
  const allowed = await access.canRead(resource, data);
  access.signal?.throwIfAborted();
  if (!allowed) throw codedError('EACCESS', 'Contract read denied');
};

// A lock of the store during the call leaves the invocation undecided:
// only a lock error the storage raised, after the session of the call
// ended. The code alone proves nothing: a procedure can throw any code
const isUndecided = (storage, session, error) => {
  if (!isLockError(error)) return false;
  const current = storage.keys?.session;
  return current !== session || session?.signal.aborted === true;
};

const auditFailure = async (storage, evidence, error) => {
  if (!storage.audit) return;
  const status = error?.code === 'ECONFLICT' ? 'conflict' : 'failed';
  const timestamp = Date.now();
  try {
    await storage.audit({ type: 'invocation', ...evidence, status, timestamp });
  } catch (auditError) {
    const errors = [error, auditError];
    const message = 'Contract audit write failed';
    throw new AggregateError(errors, message, { cause: auditError });
  }
};

class DataReader {
  #storage = null;
  #reads = new Map();
  #access = null;
  #signal = null;
  #closed = false;
  #active = 0;
  #maxReads = CONTRACT_MAX_READS;

  constructor(storage, options = {}) {
    this.#storage = options[IMMEDIATE] ?? storage;
    this.#maxReads = options.maxReads ?? CONTRACT_MAX_READS;
    if (
      !Number.isSafeInteger(this.#maxReads) ||
      this.#maxReads < 1 ||
      this.#maxReads > CONTRACT_MAX_READS
    ) {
      throw new RangeError('Invalid contract read limit');
    }
    this.#access = options.access ?? null;
    this.#signal = options.signal;
  }

  get observed() {
    return Array.from(this.#reads);
  }

  close() {
    this.#closed = true;
    return this.#active === 0;
  }

  async #read(id) {
    if (this.#closed) throw codedError('ECLOSED', 'Contract reader closed');
    if (!isRecordId(id)) throw new TypeError('Invalid contract record id');
    this.#signal?.throwIfAborted();
    const isKnown = this.#reads.has(id);
    if (!isKnown && this.#reads.size >= this.#maxReads) {
      throw codedError('ELIMIT', 'Contract read set limit');
    }
    if (!isKnown) this.#reads.set(id, undefined);
    this.#active++;
    try {
      const signal = this.#signal ?? undefined;
      const record = await this.#storage.readRecord(id, { signal });
      this.#signal?.throwIfAborted();
      if (this.#closed) {
        throw codedError('ECLOSED', 'Contract reader closed');
      }
      await checkContractRead(this.#access, record ?? { id }, record?.data);
      if (this.#closed) {
        throw codedError('ECLOSED', 'Contract reader closed');
      }
      const revision = record?.revision ?? null;
      const previous = this.#reads.get(id);
      if (previous !== undefined && previous !== revision) {
        throw codedError('ECONFLICT', 'Record changed during reading');
      }
      this.#reads.set(id, revision);
      return record;
    } finally {
      this.#active--;
    }
  }

  async get(id) {
    const record = await this.#read(id);
    return record ? copyJson(record.data) : null;
  }

  async entityOf(id) {
    const record = await this.#read(id);
    return record ? record.entity : null;
  }
}

class SmartContract {
  name = '';
  version = '';
  hash = '';
  #procedure = null;
  #storage = null;
  #access = null;

  constructor(token, hash, definition, procedure, storage, access) {
    if (token !== CONTRACT_INTERNAL) {
      throw codedError('EUNTRUSTED', 'Verified definition required');
    }
    this.#storage = storage;
    this.#access = access;
    this.name = definition.name;
    this.version = definition.version;
    this.hash = hash;
    this.#procedure = procedure;
    Object.freeze(this);
  }

  static async verifyEvidence(packet, reference, issuer, output) {
    const receipt = packet?.receipt;
    if (
      !reference ||
      !receipt ||
      !issuer?.publicKey ||
      receipt.protocol !== 1 ||
      receipt.status !== 'ok' ||
      receipt.chain !== issuer.chain ||
      receipt.signer !== issuer.signer
    ) {
      return false;
    }
    for (const key of [
      'contract',
      'target',
      'invocation',
      'revision',
      'block',
    ]) {
      if (reference[key] !== receipt[key]) return false;
    }
    if (
      !isDigest(receipt.result) ||
      !isDigest(receipt.block) ||
      !isRecordId(receipt.target) ||
      !isDigest(receipt.contract) ||
      !isDigest(receipt.revision) ||
      !isUuid(receipt.invocation)
    ) {
      return false;
    }
    if (output !== undefined) {
      const actual = await digest('gs:record:1', output);
      if (actual !== receipt.result) return false;
    }
    const signed = await verify(
      issuer.publicKey,
      INVOCATION_DOMAIN,
      receipt,
      packet.signature,
    );
    if (
      !signed ||
      packet.proof?.leaf?.kind !== 'block' ||
      packet.proof.leaf.hash !== receipt.block
    ) {
      return false;
    }
    if (!Array.isArray(packet.proof.steps)) return false;
    const top = packet.proof.steps.at(-1)?.checkpoint;
    if (top?.chain !== issuer.chain || top.signer !== issuer.signer) {
      return false;
    }
    const keyOf = (id) => (id === issuer.signer ? issuer.publicKey : null);
    return verifyProof(packet.proof, top, keyOf);
  }

  static async register(procedure, options) {
    const { hash } = await defineContract(procedure, options);
    CONTRACT_REGISTRY.set(hash, procedure);
    return hash;
  }

  static unregister(hash) {
    return CONTRACT_REGISTRY.delete(hash);
  }

  static async save(storage, procedure, options) {
    const { hash, definition } = await defineContract(procedure, options);
    const id = uuidFromDigest(hash);
    const existing = await storage.readRecord(id);
    if (existing) {
      await SmartContract.#verify(existing, hash);
    } else {
      await storage.saveImmutable(id, CONTRACT_ENTITY, definition);
    }
    const registry = CONTRACT_LOCAL.get(storage) ?? new Map();
    registry.set(hash, procedure);
    CONTRACT_LOCAL.set(storage, registry);
    return hash;
  }

  static async #verify(record, hash) {
    const { data } = record;
    const isRecord =
      record.entity === CONTRACT_ENTITY && record.strategy === 'immutable';
    const isObject = typeof data === 'object' && data !== null;
    if (!isRecord || !isObject || data.type !== CONTRACT_TYPE) {
      throw codedError('EINVALID', 'Not a smart contract record');
    }
    const { name, version, source } = data;
    if (typeof source !== 'string') {
      throw codedError('EINVALID', 'Invalid contract source');
    }
    checkDefinition(name, version);
    const actual = await digest(CONTRACT_DOMAIN, data);
    if (actual !== hash) {
      throw codedError('EINVALID', 'Contract definition hash mismatch');
    }
    return data;
  }

  static async #trusted(storage, hash, definition, loader) {
    const registered =
      CONTRACT_LOCAL.get(storage)?.get(hash) ?? CONTRACT_REGISTRY.get(hash);
    if (registered) return registered;
    if (!loader) throw codedError('EUNTRUSTED', 'Contract is not trusted');
    const procedure = await loader(copyJson(definition), hash);
    if (typeof procedure !== 'function') {
      throw codedError('EUNTRUSTED', 'Contract loader returned no function');
    }
    const loaded = await defineContract(procedure, definition);
    if (loaded.hash !== hash) {
      throw codedError('EUNTRUSTED', 'Loaded contract source differs');
    }
    return procedure;
  }

  static async load(storage, hash, options = {}) {
    if (!isDigest(hash)) throw new TypeError(`Invalid contract hash: ${hash}`);
    const operations = options[IMMEDIATE] ?? storage;
    const record = await operations.readRecord(uuidFromDigest(hash));
    if (!record) {
      throw codedError('ENOTFOUND', `Contract not found: ${hash}`);
    }
    await checkContractRead(options.access, record, record.data);
    const definition = await SmartContract.#verify(record, hash);
    const { loader } = options;
    const procedure = await SmartContract.#trusted(
      storage,
      hash,
      definition,
      loader,
    );
    return new SmartContract(
      CONTRACT_INTERNAL,
      hash,
      definition,
      procedure,
      storage,
      options.access,
    );
  }

  async #run(reader, input, context) {
    const { signal } = context;
    signal?.throwIfAborted();
    const result = await this.#procedure(reader, input, context);
    signal?.throwIfAborted();
    return limitedText(result, 'result');
  }

  async execute(storage, options) {
    const { target, input = null, signal = null } = options;
    if (!isRecordId(target)) throw new TypeError('Invalid target id');
    if (storage !== this.#storage) {
      throw codedError('EUNTRUSTED', 'Different contract store');
    }
    const inputText = limitedText(input, 'input');
    const invocation = createUuid();
    const contract = this.hash;
    const base = { contract, version: this.version, invocation, target };
    const access = this.#access ?? options.access;
    const operations = options[IMMEDIATE] ?? storage;
    const reader = new DataReader(storage, { ...options, access });
    const session = storage.keys?.session;
    try {
      if (access) await reader.entityOf(uuidFromDigest(contract));
      const current = await reader.entityOf(target);
      if (options.expected !== undefined) {
        const pair = reader.observed.find(([id]) => id === target);
        if (options.expected !== pair?.[1]) {
          throw codedError('ECONFLICT', 'Target revision changed');
        }
      }
      const entity = options.entity ?? current;
      if (!entity) throw new TypeError('Contract target entity is unknown');
      const context = { target, invocation, signal };
      const text = await this.#run(reader, JSON.parse(inputText), context);
      const result = JSON.parse(text);
      if (!reader.close()) {
        throw codedError('EBUSY', 'Pending contract reads');
      }
      const observed = reader.observed;
      const digested = await digestText('gs:record:1', text);
      const evidence = { ...base, observed, result: digested, status: 'ok' };
      const commit = {
        id: target,
        entity,
        data: result,
        observed,
        evidence,
        signal,
        access,
      };
      signal?.throwIfAborted();
      const { revision, block } = await operations.commitResult(commit);
      return { result, revision, block, evidence };
    } catch (error) {
      if (!isUndecided(storage, session, error)) {
        await auditFailure(operations, base, error);
      }
      throw error;
    } finally {
      reader.close();
    }
  }
}

// The host approves a local procedure and target on this connection.
// A record write grant alone never authorizes invocation. Storage is read
// and written through `immediate` operations, bounded by the call signal
const remoteContract = async (
  storage,
  method,
  request,
  authorize,
  context,
  access,
  { immediate, signal },
) => {
  const invoke = method === 'invokeContract';
  const keys = invoke
    ? ['contract', 'target', 'expected', 'input']
    : ['contract', 'target', 'invocation', 'block', 'revision'];
  if (
    !request ||
    typeof request !== 'object' ||
    Object.keys(request).some((key) => !keys.includes(key)) ||
    !isDigest(request.contract) ||
    !isRecordId(request.target)
  ) {
    throw codedError('EPROTOCOL', 'Invalid contract request');
  }
  if (invoke && request.expected !== undefined && !isDigest(request.expected)) {
    throw codedError('EPROTOCOL', 'Invalid expected revision');
  }
  if (
    !invoke &&
    (!isUuid(request.invocation) ||
      !isDigest(request.block) ||
      !isDigest(request.revision))
  ) {
    throw codedError('EPROTOCOL', 'Invalid invocation identity');
  }
  const { target, contract } = request;
  const allow = async (meta) => {
    access.signal.throwIfAborted();
    const subject = {
      operation: invoke ? 'invoke' : 'evidence',
      contract,
      target,
      entity: meta.entity,
      scope: meta.scope,
    };
    const accepted = await authorize(subject, context, access);
    if (accepted !== true) {
      throw codedError('EACCESS', 'Contract access denied');
    }
    access.signal.throwIfAborted();
  };
  const scoped = {
    ...access,
    async canRead(meta, data) {
      // commitResult supplies the authoritative metadata for revalidation.
      const current = meta.sync ? meta : await immediate.metadata(meta.id);
      if (
        !current ||
        current.sync === 'local' ||
        current.revision !== meta.revision
      ) {
        return false;
      }
      return access.canRead(current, data);
    },
    async validate(meta, data, previous) {
      await access.validate(meta, data, previous);
      await allow(meta);
    },
  };
  const readable = async () => {
    signal.throwIfAborted();
    const record = await immediate.readRecord(target);
    const permitted = record
      ? await scoped.canRead(record, record.data)
      : false;
    if (!permitted) {
      throw codedError('EACCESS', 'Contract access denied');
    }
    await allow(record);
    return record;
  };
  const record = await readable();
  if (invoke) {
    access.assert('write', record, record.data);
    const program = await SmartContract.load(storage, contract, {
      access: scoped,
      [IMMEDIATE]: immediate,
    });
    const result = await program.execute(storage, {
      ...request,
      access: scoped,
      signal,
      [IMMEDIATE]: immediate,
    });
    const { invocation } = result.evidence;
    return {
      target,
      contract,
      invocation,
      revision: result.revision,
      block: result.block,
    };
  }
  if (record.revision !== request.revision && !access.allowHistory(record)) {
    throw codedError('EACCESS', 'Historical evidence denied');
  }
  const receipt = await storage.checkpoints?.invocation(request);
  if (!receipt) {
    throw codedError('EUNTRUSTED', 'Invocation evidence unavailable');
  }
  const final = await readable();
  if (final.revision !== request.revision && !access.allowHistory(final)) {
    throw codedError('EACCESS', 'Historical evidence denied');
  }
  limitedText(receipt, 'evidence');
  return receipt;
};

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

const MAX_REPLICA_BYTES = 256;
const replicaBytes = new TextEncoder();

// The application attests which replica holds a grant (D11.3); the label
// grants nothing and is never read from a message
const replicaOf = (options) => {
  const { replica } = options;
  if (replica === undefined) return null;
  const isLabel =
    typeof replica === 'string' &&
    replica.length > 0 &&
    replicaBytes.encode(replica).length <= MAX_REPLICA_BYTES;
  if (!isLabel) throw new TypeError('Invalid replica');
  return replica;
};

class GrantSession {
  token = '';
  replica = null;
  client = null;
  cipher = null;
  rules = [];
  controller = new AbortController();
  release = null;

  constructor(token, rules, options) {
    this.token = token;
    this.replica = replicaOf(options);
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
const EDIT_REPLICA_BYTES = 256;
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
const editEncoder = new TextEncoder();

const unknownEditSession = () => new TypeError('Unknown edit session');

const editLimitError = () =>
  codedError('ELIMIT', 'Edit registration limit reached');

const editNotFound = () => codedError('ENOTFOUND', 'Edit session not found');

const invalidEditing = () => codedError('EPROTOCOL', 'Invalid editing request');

const editBaseUnavailable = () =>
  codedError('ECONFLICT', 'Edit base is no longer available');

const isEditTime = (value) => Number.isSafeInteger(value) && value >= 0;

const isEditDuration = (value) =>
  Number.isSafeInteger(value) && value > 0 && value <= EDIT_MAX_DURATION;

const isReplicaLabel = (value) => {
  if (typeof value !== 'string' || value === '') return false;
  if (!isJson(value)) return false;
  return editEncoder.encode(value).length <= EDIT_REPLICA_BYTES;
};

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
    isEditTime(entry.started) &&
    isEditTime(entry.expires) &&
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
  isEditTime(item.started) &&
  isEditTime(item.expires) &&
  typeof item.reserve === 'boolean';

const parseRegistrations = (list) => {
  const isList = Array.isArray(list) && list.length <= EDIT_LIST_ENTRIES;
  if (!isList || !list.every(isWireRegistration)) throw invalidEditing();
  return list.map(({ session, replica, started, expires, reserve }) => ({
    session,
    replica,
    started,
    expires,
    reserve,
  }));
};

const parseRegisterReply = (reply) => {
  const isReply =
    hasExactKeys(reply, ['expires', 'others']) && isEditTime(reply.expires);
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

const wireRegistration = (entry) => ({
  session: entry.session,
  replica: entry.replica,
  started: entry.started,
  expires: entry.expires,
  reserve: entry.reserve,
});

const viewRegistration = (entry, origin) => ({
  session: entry.session,
  replica: entry.replica,
  origin,
  started: entry.started,
  expires: entry.expires,
  reserve: entry.reserve,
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

// A torn file reads as null, as one of the wrong shape does
const readEditEntry = async (files, name) => {
  try {
    return await readJsonState(files, EDITS_FOLDER, name);
  } catch (error) {
    if (error?.code === 'ECORRUPT') return null;
    throw error;
  }
};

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
  #local = 0;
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
      const entry = await readEditEntry(this.#files, name);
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
    let sessions = this.#records.get(entry.id);
    if (!sessions) {
      sessions = new Set();
      this.#records.set(entry.id, sessions);
    }
    sessions.add(entry.session);
    if (entry.origin === 'local') {
      this.#local++;
      return;
    }
    this.#remote++;
    const count = this.#replicas.get(entry.replica) ?? 0;
    this.#replicas.set(entry.replica, count + 1);
  }

  #drop(entry) {
    this.#entries.delete(entry.session);
    const sessions = this.#records.get(entry.id);
    sessions.delete(entry.session);
    if (sessions.size === 0) this.#records.delete(entry.id);
    if (entry.origin === 'local') {
      this.#local--;
      return;
    }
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
      queueMicrotask(() => {
        throw failure;
      });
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
      queueMicrotask(() => {
        throw error;
      });
    }
  }

  #ownEntry(session) {
    const entry = typeof session === 'string' && this.#entries.get(session);
    const isOwn = entry && entry.origin === 'local';
    return isOwn && entry.remote !== 'released' ? entry : null;
  }

  sessionOf(session) {
    return this.#ownEntry(session);
  }

  // This replica's own unreleased session of the record, also expired
  // until a purge drops it. The only registry call a write path makes
  own(session, id) {
    const entry = this.#ownEntry(session);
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
      const entry = this.#ownEntry(session);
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
      const previous = this.#ownEntry(session);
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
        hasExactKeys(reply, ['expires']) && isEditTime(reply.expires);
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
      const current = this.#ownEntry(session);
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
      const current = this.#ownEntry(session);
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
      const entry = this.#ownEntry(session);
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
const CONFLICT_SLOT = /^[0-9a-f]{64}$/;
const CONFLICT_ABSENT = Symbol('absent');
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
const CONFLICT_STRATEGIES = [
  'automatic',
  'manual',
  'prefer-local',
  'prefer-remote',
  'prefer-authority',
  'keep-both',
  'custom',
];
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

const historyChanged = () =>
  codedError('ECONFLICT', 'Revision history changed');

// Binds the record to the conflicting versions (D11.9)
const conflictKey = (record, heads) => {
  const { id, entity, scope } = record;
  const sorted = heads.toSorted();
  return digest(CONFLICT_DOMAIN, [id, entity, scope, sorted]);
};

const isConflictState = (state) => {
  if (!isPlainObject(state) || typeof state.present !== 'boolean') {
    return false;
  }
  const size = Object.keys(state).length;
  if (!state.present) return size === 1;
  const hasValue = Object.hasOwn(state, 'value') && state.value !== undefined;
  return size === 2 && hasValue;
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
    Number.isSafeInteger(since) &&
    since >= 0
  );
};

const sameConflictHeads = (a, b) =>
  a.length === b.length && a.every((head, i) => head === b[i]);

const hasCommonHead = (a, b) => a.some((head) => b.includes(head));

const conflictProperty = (object, key) => {
  const isPresent = Object.hasOwn(object, key) && object[key] !== undefined;
  return isPresent ? object[key] : CONFLICT_ABSENT;
};

const sameConflictValue = (a, b) => sameJson(a, b, CONFLICT_ABSENT);

const conflictKeys = (objects) => {
  const keys = new Set();
  for (let i = 0; i < objects.length; i++) {
    const names = Object.keys(objects[i]);
    for (let j = 0; j < names.length; j++) keys.add(names[j]);
  }
  return Array.from(keys).sort();
};

// The three-way merge of `revisions.js`: a side equal to the base yields to
// the other, objects merge per field, anything else changed on both sides is
// a conflicting path, where the merge takes the given side
const mergeConflictValue = (sides, place, paths, side) => {
  const base = sides[MERGE_BASE];
  const left = sides[MERGE_LEFT];
  const right = sides[MERGE_RIGHT];
  if (sameConflictValue(left, right)) return left;
  if (sameConflictValue(left, base)) return right;
  if (sameConflictValue(right, base)) return left;
  const isBaseMergeable = base === CONFLICT_ABSENT || isPlainObject(base);
  const isMergeable = isPlainObject(left) && isPlainObject(right);
  if (!isBaseMergeable || !isMergeable) {
    paths.push(place);
    return sides[side];
  }
  const common = base === CONFLICT_ABSENT ? {} : base;
  const keys = conflictKeys([common, left, right]);
  const result = {};
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    const before = conflictProperty(common, key);
    const ours = conflictProperty(left, key);
    const theirs = conflictProperty(right, key);
    const below = [before, ours, theirs];
    const value = mergeConflictValue(below, place.concat(key), paths, side);
    if (value !== CONFLICT_ABSENT) result[key] = value;
  }
  return result;
};

// Paths are reported within the record value; the whole record is `[]`
const valuePath = (path) => (path[0] === 'value' ? path.slice(1) : []);

const mergeConflictStates = (base, left, right, side) => {
  const found = [];
  const sides = [base, left, right];
  const state = mergeConflictValue(sides, [], found, side);
  const paths = found.map(valuePath);
  return { state, paths, isValid: isConflictState(state) };
};

const stateView = (revision, state) => ({
  revision,
  value: state.present ? copyJson(state.value) : null,
  deleted: !state.present,
});

const freezeConflictInput = (value) => {
  if (value === null || typeof value !== 'object') return value;
  const values = Object.values(value);
  for (let i = 0; i < values.length; i++) freezeConflictInput(values[i]);
  return Object.freeze(value);
};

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
  return freezeConflictInput({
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
  return resolvePreferred(analysis, options, context);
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
  if (!CONFLICT_STRATEGIES.includes(strategy)) {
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

// Runs a planned custom resolver: a throw or null keeps both heads, and a
// throw is reported (fail closed)
// A refused automatic merge, reported as `error`: it names the record that
// keeps both heads and carries the refusal as its cause and code
const mergeRefusal = (record, cause) => {
  const message = `Automatic merge of record ${record.id} refused`;
  const error = codedError(cause?.code, message, { cause });
  error.id = record.id;
  error.entity = record.entity;
  return error;
};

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

const checkConflictCursor = (cursor) => {
  if (cursor === undefined || cursor === null) return '';
  if (typeof cursor === 'string' && CONFLICT_SLOT.test(cursor)) return cursor;
  throw new TypeError('Invalid conflict cursor');
};

const checkConflictLimit = (limit = CONFLICT_PAGE) => {
  const isLimit =
    Number.isSafeInteger(limit) && limit > 0 && limit <= CONFLICT_MAX_PAGE;
  if (!isLimit) throw new RangeError('Invalid conflict limit');
  return limit;
};

const matchesConflictQuery = (meta, query) =>
  (query.entity === undefined || query.entity === meta.entity) &&
  (query.scope === undefined || query.scope === meta.scope);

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

  // A page of annotations in slot order after `cursor`
  async page(cursor, limit) {
    const after = checkConflictCursor(cursor);
    const size = checkConflictLimit(limit);
    const names = await this.#files.list(CONFLICTS_FOLDER);
    const slots = [];
    for (let i = 0; i < names.length; i++) {
      const slot = jsonStem(names[i]);
      if (CONFLICT_SLOT.test(slot) && slot > after) slots.push(slot);
    }
    const chosen = slots.sort().slice(0, size);
    const items = [];
    for (let i = 0; i < chosen.length; i++) {
      const annotation = await this.#load(`${chosen[i]}.json`);
      if (annotation) items.push(annotation);
    }
    const isFull = chosen.length === size && slots.length > size;
    return { items, cursor: isFull ? chosen[size - 1] : null };
  }

  // Conflicted records with their flags, `readMeta(id)` giving current
  // metadata or null. A page is bounded by `limit` annotations read
  async list(readMeta, query = {}) {
    const { items, cursor } = await this.page(query.cursor, query.limit);
    const found = [];
    for (let i = 0; i < items.length; i++) {
      const meta = await readMeta(items[i].id);
      const isConflict =
        meta?.strategy === 'versioned' && meta.heads.length > 1;
      if (!isConflict || !matchesConflictQuery(meta, query)) continue;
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

// replicas.js

// Acknowledged progress of other replicas in this storage's sequence
// (D11.3). A client acks the journal cursor it presents to an export; an
// uplink acks this replica's pushes. Memory is authoritative: files only
// keep older acks after a crash, which means less compaction
const PROGRESS_FOLDER = 'replicas';
const MARKS_FILE = 'marks.json';
const PROGRESS_FORMAT = 1;
const PROGRESS_KINDS = ['client', 'uplink'];
// An uplink entry is named like its peer file, a client entry by a digest
const UPLINK_KEY = /^[0-9a-f]{40}$/;
const CLIENT_KEY = /^[0-9a-f]{64}$/;
const kindOfKey = (key) => {
  if (UPLINK_KEY.test(key)) return 'uplink';
  return CLIENT_KEY.test(key) ? 'client' : null;
};
const MAX_PROGRESS = 4096;
// Amendment 1 of N5 §13: one replica's selections never crowd out others
const MAX_REPLICA_ENTRIES = 16;
const MAX_LABEL = 256;
const SEQ_SAVE_MS = 60000;
const MARK_INTERVAL = 3600000;
const DEFAULT_ABSENCE = 30 * 86400000;

const isTime = (value) => Number.isSafeInteger(value) && value >= 0;

const checkAbsence = (absence = DEFAULT_ABSENCE) => {
  if (!Number.isSafeInteger(absence) || absence <= 0) {
    throw new RangeError('Invalid absence interval');
  }
  return absence;
};

const isProgressEntry = (entry) =>
  isPlainObject(entry) &&
  entry.format === PROGRESS_FORMAT &&
  PROGRESS_KINDS.includes(entry.kind) &&
  typeof entry.replica === 'string' &&
  entry.replica.length > 0 &&
  entry.replica.length <= MAX_LABEL &&
  isTime(entry.seq) &&
  isTime(entry.acked) &&
  isTime(entry.seen);

const isMarks = (state) =>
  isPlainObject(state) &&
  state.format === PROGRESS_FORMAT &&
  Array.isArray(state.marks) &&
  state.marks.every(
    (mark, i, marks) =>
      Array.isArray(mark) &&
      mark.length === 2 &&
      isTime(mark[0]) &&
      isTime(mark[1]) &&
      (i === 0 || (mark[0] > marks[i - 1][0] && mark[1] >= marks[i - 1][1])),
  );

const progressError = (name) =>
  codedError('ECORRUPT', `Invalid replica progress: ${name}`);

// A file that is not JSON reads as null, as one of the wrong shape does
const readProgress = async (files, name) => {
  try {
    return await readJsonState(files, PROGRESS_FOLDER, name);
  } catch (error) {
    if (error?.code === 'ECORRUPT') return null;
    throw error;
  }
};

// The entry of one client replica and selection of a grant
const clientKey = (replica, selection) =>
  digest('gs:replica:1', ['client', replica, selection]);

class ReplicaProgress {
  #files = null;
  #absence = DEFAULT_ABSENCE;
  #entries = new Map();
  #saved = new Map();
  #marks = [];
  #queue = Promise.resolve();

  constructor(files, absence) {
    this.#files = files;
    this.#absence = absence;
  }

  get absence() {
    return this.#absence;
  }

  // Damaged files never fail the storage, and each is returned as an
  // ECORRUPT error. A lost client entry or mark costs only compaction and
  // mergeability, so a malformed client entry is removed and malformed
  // marks count as none. A malformed uplink entry becomes one at seq 0, so
  // unsent changes stay unsettled until the uplink acks them again.
  // Loading stops at the table size
  async load() {
    const files = this.#files;
    const problems = [];
    const names = await files.list(PROGRESS_FOLDER);
    for (const name of names.sort()) {
      if (this.#entries.size === MAX_PROGRESS) break;
      if (name === MARKS_FILE) continue;
      const key = name.endsWith('.json') ? name.slice(0, -5) : '';
      const kind = kindOfKey(key);
      if (kind === null) continue;
      let entry = await readProgress(files, name);
      if (!isProgressEntry(entry) || entry.kind !== kind) {
        problems.push(progressError(name));
        if (kind === 'client') {
          await this.#enqueue(() => files.remove(PROGRESS_FOLDER, name));
          continue;
        }
        const now = Date.now();
        const replica = key;
        entry = { format: PROGRESS_FORMAT, kind, replica, seq: 0 };
        Object.assign(entry, { acked: now, seen: now });
        const safe = { ...entry };
        await this.#enqueue(() =>
          writeJsonState(files, PROGRESS_FOLDER, name, safe),
        );
      }
      this.#entries.set(key, entry);
      this.#saved.set(key, { seq: entry.seq, acked: entry.acked });
    }
    const state = await readProgress(files, MARKS_FILE);
    if (state === undefined) return problems;
    if (!isMarks(state)) {
      problems.push(progressError(MARKS_FILE));
      return problems;
    }
    // Pruning keeps the marks within absence and one before it; a shorter
    // absence than the marks were kept for drops the oldest
    const limit = Math.ceil(this.#absence / MARK_INTERVAL) + 2;
    this.#marks = state.marks.slice(-limit);
    return problems;
  }

  // Writes run one at a time, each in its own ownership boundary
  #enqueue(write) {
    const task = this.#queue.then(() => this.#files.protect(write));
    this.#queue = task.catch(() => {});
    return task;
  }

  #save(key) {
    const entry = this.#entries.get(key);
    if (!entry) return Promise.resolve();
    this.#saved.set(key, { seq: entry.seq, acked: entry.acked });
    const text = { ...entry };
    const name = `${key}.json`;
    return this.#enqueue(() =>
      writeJsonState(this.#files, PROGRESS_FOLDER, name, text),
    );
  }

  #remove(key) {
    this.#entries.delete(key);
    this.#saved.delete(key);
    const name = `${key}.json`;
    return this.#enqueue(() => this.#files.remove(PROGRESS_FOLDER, name));
  }

  // The client entry acked longest ago, or the uplink one when `kind` is
  // an uplink and no client entry is left
  #oldest(kind) {
    let oldest = null;
    let oldestAcked = Infinity;
    for (const [key, entry] of this.#entries) {
      if (entry.kind === kind && entry.acked < oldestAcked) {
        oldest = key;
        oldestAcked = entry.acked;
      }
    }
    return oldest;
  }

  // A full table drops the client entry acked longest ago: that replica is
  // absent. Clients never displace an uplink, whose entry keeps unsent
  // changes unsettled
  async #admit(kind, replica) {
    if (kind === 'client') {
      let count = 0;
      for (const entry of this.#entries.values()) {
        if (entry.kind === 'client' && entry.replica === replica) count++;
      }
      if (count >= MAX_REPLICA_ENTRIES) return false;
    }
    if (this.#entries.size < MAX_PROGRESS) return true;
    const isUplink = kind === 'uplink';
    const oldest =
      this.#oldest('client') ?? (isUplink ? this.#oldest('uplink') : null);
    if (oldest === null) return false;
    await this.#remove(oldest);
    return true;
  }

  // Records `seq` as acknowledged, never lowering it; a reset lowers an
  // uplink entry explicitly
  async ack(key, kind, replica, seq, now = Date.now()) {
    const known = this.#entries.get(key);
    if (!known) {
      const admitted = await this.#admit(kind, replica);
      if (!admitted) return false;
      const entry = { format: PROGRESS_FORMAT, kind, replica, seq };
      Object.assign(entry, { acked: now, seen: now });
      this.#entries.set(key, entry);
      await this.#save(key);
      return true;
    }
    known.seq = Math.max(known.seq, seq);
    known.replica = replica;
    known.acked = Math.max(known.acked, now);
    const saved = this.#saved.get(key);
    const moved = known.seq > saved.seq && now - saved.acked >= SEQ_SAVE_MS;
    const isOld = known.acked - saved.acked >= MARK_INTERVAL;
    if (moved || isOld) await this.#save(key);
    return true;
  }

  async reset(key) {
    const entry = this.#entries.get(key);
    if (!entry || entry.seq === 0) return;
    entry.seq = 0;
    await this.#save(key);
  }

  async forget(key) {
    if (!this.#entries.has(key)) return false;
    await this.#remove(key);
    return true;
  }

  entry(key) {
    const entry = this.#entries.get(key);
    return entry ? { ...entry } : null;
  }

  // Hourly marks of this storage's sequence: `seqAt` answers where it was
  async mark(sequence, now = Date.now()) {
    const marks = this.#marks;
    const last = marks.at(-1);
    if (last && (now - last[0] < MARK_INTERVAL || sequence <= last[1])) return;
    marks.push([now, sequence]);
    const floor = now - this.#absence;
    let keep = 0;
    for (let i = 0; i < marks.length; i++) if (marks[i][0] <= floor) keep = i;
    if (keep > 0) marks.splice(0, keep);
    const state = { format: PROGRESS_FORMAT, marks: marks.slice() };
    await this.#enqueue(() =>
      writeJsonState(this.#files, PROGRESS_FOLDER, MARKS_FILE, state),
    );
  }

  seqAt(time) {
    let seq = 0;
    for (const [at, value] of this.#marks) {
      if (at > time) break;
      seq = value;
    }
    return seq;
  }

  // Live: acked within `absence`, and past where this storage was then
  isLive(entry, now = Date.now()) {
    const since = now - this.#absence;
    return entry.acked >= since && entry.seq >= this.seqAt(since);
  }

  // Every live replica holds `seq`, and an uplink holds it when one is known
  settled(seq, now = Date.now()) {
    let hasUplink = false;
    let isSent = false;
    for (const entry of this.#entries.values()) {
      if (entry.kind === 'uplink') {
        hasUplink = true;
        if (entry.seq >= seq) isSent = true;
      }
      if (entry.seq < seq && this.isLive(entry, now)) return false;
    }
    return !hasUplink || isSent;
  }

  list(now = Date.now()) {
    const items = [];
    for (const [key, entry] of this.#entries) {
      const { kind, replica, seq, acked } = entry;
      const live = this.isLive(entry, now);
      items.push({ key, kind, replica, seq, acked, live });
    }
    return items.sort((a, b) => (a.key < b.key ? -1 : 1));
  }

  // Pending writes end before the storage closes its files
  drain() {
    return this.#queue;
  }
}

// publication.js

const STATE_FOLDER = 'state';
const FRONTIER_FILE = 'frontier.json';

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

const auditOperation = (plan, before) => {
  if (plan.mode === 'evict') return 'evict';
  if (plan.deleted) return 'delete';
  return before ? 'update' : 'insert';
};

const auditPayload = (envelope, before, plan) => {
  const { meta } = envelope;
  const payload = auditData({
    id: meta.id,
    entity: meta.entity,
    operation: auditOperation(plan, before),
    previous: before?.meta.revision ?? null,
    revision: meta.revision,
    checksum: plan.mode === 'evict' ? null : meta.checksum,
    schema: meta.schema,
    origin: plan.origin,
    sequence: meta.seq,
  });
  if (plan.evidence) payload.evidence = plan.evidence;
  return payload;
};

// Local changes and imports publish under the same records lock. The
// frontier describes one in-flight write. Only the record file decides
// whether to finish that write or undo its new revision files on recovery.
class Publication {
  #files;
  #records;
  #chain;
  #verifyAudit;
  #report;
  #clock = 0;
  #lists = new Set();
  replica = '';
  block = null;
  sequence = 0;
  eviction = 0;
  interrupted = null;

  constructor(files, records, options, { chain, verifyAudit, report }) {
    this.#files = files;
    this.#records = records;
    this.#chain = chain;
    this.#verifyAudit = verifyAudit;
    this.#report = report;
    this.journal = new Journal(files, options);
  }

  tick(latest) {
    this.#clock = Math.max(this.#clock + 1, Date.now(), latest + 1);
    return this.#clock;
  }

  get failure() {
    return this.interrupted?.error;
  }

  async openMeta() {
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
      this.block = null;
      const audited = await this.#chain(false)?.recordRoot();
      if (this.sequence || audited) {
        throw codedError('ECORRUPT', 'Missing publication frontier');
      }
      return { record: null, edit: null, kept: null };
    }
    if (
      !isPlainObject(frontier) ||
      !isRecordId(frontier.id) ||
      !isDigest(frontier.revision) ||
      (frontier.previous !== null && !isDigest(frontier.previous)) ||
      (frontier.block !== null && !isDigest(frontier.block)) ||
      (frontier.auditBase !== null && !isDigest(frontier.auditBase)) ||
      !Number.isSafeInteger(frontier.seq) ||
      frontier.seq < 1 ||
      !Number.isSafeInteger(frontier.clock) ||
      frontier.clock < 0 ||
      !Number.isSafeInteger(frontier.eviction) ||
      frontier.eviction < 0 ||
      frontier.eviction >= frontier.seq ||
      !Array.isArray(frontier.nodes) ||
      !frontier.nodes.every(isDigest) ||
      (frontier.staged !== undefined && !isUuid(frontier.staged))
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
      (envelope.meta.revision !== frontier.revision ||
        envelope.meta.audit !== frontier.block)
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
    this.#clock = frontier.clock;
    const chain = await this.#chain(Boolean(frontier.block));
    const repair = () => this.#repair(frontier, envelope, isCommitted, chain);
    this.block = await this.#files.protect(repair);
    return { record: isCommitted ? envelope : null, edit, kept };
  }

  async #repair(frontier, envelope, isCommitted, chain) {
    if (frontier.block) {
      const verify = (data, block) => {
        if (
          block.record !== true ||
          data?.type !== 'record' ||
          data.id !== frontier.id ||
          data.sequence !== frontier.seq ||
          data.revision !== frontier.revision ||
          data.previous !== frontier.previous ||
          (data.operation === 'evict') !== (frontier.evicted === true)
        ) {
          throw codedError(
            'ECORRUPT',
            'Audit block contradicts publication frontier',
          );
        }
      };
      await chain.recover(frontier.block, isCommitted, { verify });
    }
    const expectedRoot = (isCommitted && frontier.block) || frontier.auditBase;
    const currentRoot = await chain?.recordRoot();
    if ((currentRoot ?? null) !== expectedRoot) {
      throw codedError('ECORRUPT', 'Audit root contradicts the frontier');
    }
    await this.#verifyAudit(frontier.id, envelope);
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
    return expectedRoot;
  }

  // Best effort: a list left behind is swept by the next open
  async #dropLists(kept) {
    for (const stage of [...this.#lists]) {
      if (stage === kept) continue;
      try {
        await this.#records.dropStagedList(stage);
        this.#lists.delete(stage);
      } catch (error) {
        if (error?.code === 'ESTALE' || error?.code === 'ECLOSED') return;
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

  async #publish({ plan, envelope, nodes: changes }, block) {
    const { id, entity, before, staged } = plan;
    const { seq } = envelope.meta;
    const isEvict = plan.mode === 'evict';
    const { nodes = [], added = [], moved = [] } = changes ?? {};
    const frontier = {
      id,
      seq,
      previous: before?.meta.revision ?? null,
      revision: envelope.meta.revision,
      block,
      auditBase: this.block,
      clock: this.#clock,
      eviction: this.eviction,
      nodes: added,
    };
    if (isEvict) {
      Object.assign(frontier, { evicted: true, strategy: entity.strategy });
    }
    if (plan.edit) frontier.edit = plan.edit;
    if (moved.length > 0) frontier.staged = staged.stage;
    const record = isEvict ? null : prepareRecord(envelope, frontier.block);
    plan.signal?.throwIfAborted();
    const files = this.#files;
    if (moved.length > 0) {
      this.#lists.add(staged.stage);
      await this.#records.writeStagedList(staged.stage, id, moved);
    }
    await writeJsonState(files, STATE_FOLDER, FRONTIER_FILE, frontier);
    this.block = frontier.block ?? frontier.auditBase;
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
      envelope.meta.audit = frontier.block;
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
    let started = false;
    const publish = (prepared) => {
      started = true;
      return this.#publish(write, prepared?.hash ?? null);
    };
    const interrupt = (cause) => {
      if (cause?.code !== 'ELOCKED' || started) {
        const message = 'Commit interrupted, verify the persisted revision';
        const error = codedError('ERECOVER', message, { cause });
        this.interrupted = { meta, error };
      }
      throw cause;
    };
    let chain;
    try {
      if (meta.audited) chain = await this.#chain(true);
    } catch (error) {
      interrupt(error);
    }
    const step = async () => {
      try {
        if (chain) {
          const payload = auditPayload(envelope, plan.before, plan);
          await chain.publishRecord(payload, publish);
        } else {
          await publish(null);
        }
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

// sync-common.js

const SYNC_UNIT = 'globalstorage';

const REMOTE_STATUS = {
  EACCESS: 403,
  ECONTRACT: 422,
  EPROTOCOL: 400,
  ECIPHER: 400,
  ESCHEMA: 422,
  ECONFLICT: 409,
  EUNIQUE: 409,
  ELIMIT: 413,
  ENOTFOUND: 404,
  EBUSY: 423,
  ELOCKED: 423,
  ENOANCHOR: 404,
  EUNTRUSTED: 403,
  EDETACHED: 503,
};

const combinedSignal = (first, second) =>
  second && first !== second ? AbortSignal.any([first, second]) : first;

const SYNC_STORAGE = Symbol('storage synchronization');

const anchorResource = () => ({ id: '', entity: 'anchor', scope: 'audit' });

// sync-transfer.js

const TRANSFER_MEMORY = 16 * 1024 * 1024;
const TRANSFER_PARTS = 16384;
const FRAME_BYTES = 64 * 1024;
const TRANSFER_CONCURRENCY = 4;

const localBinaryRef = (remote, value) => {
  if (!value) return remote;
  const local = binaryReference(value);
  const equal = binaryIdentity(local) === binaryIdentity(remote);
  const size = local.size ?? remote.size;
  if (!equal || (remote.size !== undefined && size !== remote.size)) {
    throw codedError('EPROTOCOL', 'Local and remote binary identities differ');
  }
  return { ...local, size };
};

const openTransfer = async (binary, ref, manifest, signal, wait) => {
  const size = manifest?.size ?? ref.size;
  const key = [ref.hash, ref.digest, size];
  const id = uuidFromDigest(await digest('gs:binary:transfer:2', key));
  return binary.open({
    namespace: ref.namespace,
    id,
    manifest,
    existing: manifest === undefined,
    recover: manifest !== undefined,
    signal,
    wait,
  });
};

const withTransfer = async (
  binary,
  ref,
  manifest,
  operation,
  { retainPartial = true, signal, wait } = {},
) => {
  const draft = await openTransfer(binary, ref, manifest, signal, wait);
  let complete = false;
  try {
    const result = await operation(draft);
    complete = true;
    return result;
  } finally {
    await draft.close();
    if (!retainPartial && !complete) {
      const reference = { namespace: ref.namespace, id: draft.id };
      await binary.discard(reference).catch(() => {});
    }
  }
};

// A transfer of an encrypted namespace ends with the key session that
// opened its handle
const keyedSignal = (storage, namespace, signal) => {
  const session = storage[SYNC_STORAGE].binarySession(namespace);
  return session ? AbortSignal.any([signal, session]) : signal;
};

const missingRanges = (progress) => {
  const { size, ranges } = progress;
  const missing = [];
  let position = 0;
  for (let i = 0; i < ranges.length; i++) {
    const range = ranges[i];
    if (range[0] > position) missing.push([position, range[0]]);
    position = range[1];
  }
  if (position < size) missing.push([position, size]);
  return missing;
};

const invalidRanges = () =>
  codedError('EPROTOCOL', 'Invalid requested binary ranges');

function* transferParts(ranges, chunkSize, overhead) {
  for (const [start, end] of ranges) {
    for (let offset = start; offset < end;) {
      const length = Math.min(end - offset, chunkSize - (offset % chunkSize));
      yield { offset, length, packetSize: length + overhead };
      offset += length;
    }
  }
}

const transferPlan = (ranges, manifest, cipher) => {
  if (!Array.isArray(ranges) || ranges.length > TRANSFER_PARTS) {
    throw invalidRanges();
  }
  const { size, chunkSize } = manifest;
  const overhead = cipher ? CRYPTO_FRAME_OVERHEAD : 0;
  let previous = 0;
  let length = 0;
  for (const range of ranges) {
    if (!Array.isArray(range) || range.length !== 2) throw invalidRanges();
    const [start, end] = range;
    const integers = Number.isSafeInteger(start) && Number.isSafeInteger(end);
    if (!integers || start < previous || end <= start || end > size) {
      throw invalidRanges();
    }
    const first = Math.floor(start / chunkSize);
    const last = Math.floor((end - 1) / chunkSize);
    length += end - start + (last - first + 1) * overhead;
    previous = end;
  }
  const limit = Math.max(
    1,
    Math.floor(TRANSFER_MEMORY / (chunkSize + overhead)),
  );
  const concurrency = Math.min(TRANSFER_CONCURRENCY, limit);
  return {
    parts: transferParts(ranges, chunkSize, overhead),
    length,
    concurrency,
  };
};

// Private exchanges authenticate every payload with its direction and context.
// A range packet appends its offset and length to its lane prefix.
const lanePrefix = (unit, direction, ref) => {
  const { namespace, hash, digest } = ref;
  return [unit, direction, namespace, hash, digest];
};

const encodeMessage = async (key, context, value) => {
  if (!key) return value;
  return sealText(key, value, context);
};

const decodeMessage = async (key, context, payload) => {
  if (!key) return payload;
  if (typeof payload !== 'string') {
    throw codedError('ECIPHER', 'Expected cipher');
  }
  return openText(key, payload, context);
};

const stopStream = async (stream) => {
  try {
    await stream.terminate();
  } catch {
    // A peer may already have closed the stream.
  }
};

// Authorization callbacks permit an operation only by returning true
const binaryGrant = (access, right, ref) => async () => {
  await access.binary(right, ref);
  return true;
};

const laneAuthorize = async (lane) => {
  const verdict = await lane.authorize();
  if (verdict !== true) throw accessDenied();
};

const makePacket = async (part, lane, signal) => {
  signal.throwIfAborted();
  const { offset, length } = part;
  const bytes = await lane.reader.read(offset, length);
  await laneAuthorize(lane);
  signal.throwIfAborted();
  const context = [...lane.prefix, offset, length];
  return lane.key ? sealBytes(lane.key, bytes, context) : bytes;
};

const writeFrames = async (stream, bytes, signal) => {
  for (let at = 0; at < bytes.byteLength; at += FRAME_BYTES) {
    signal.throwIfAborted();
    const frame = bytes.subarray(at, at + FRAME_BYTES);
    if (!stream.write(frame)) await stream.drain();
  }
};

async function* transferPackets(readable, parts, signal) {
  let { value: part } = parts.next();
  let used = 0;
  let packet = null;
  for await (const frame of readable) {
    let at = 0;
    while (at < frame.byteLength) {
      signal.throwIfAborted();
      if (!part) {
        throw codedError('EPROTOCOL', 'Transfer exceeded declared length');
      }
      const { packetSize } = part;
      const take = Math.min(frame.byteLength - at, packetSize - used);
      const piece = frame.subarray(at, at + take);
      at += take;
      if (used === 0 && take === packetSize) {
        yield { part, packet: piece };
        part = parts.next().value;
        continue;
      }
      packet ??= new Uint8Array(packetSize);
      packet.set(piece, used);
      used += take;
      if (used === packetSize) {
        yield { part, packet };
        part = parts.next().value;
        packet = null;
        used = 0;
      }
    }
  }
  if (part) {
    throw codedError('EPROTOCOL', 'Transfer ended early');
  }
}

const acceptPacket = async ({ part, packet }, lane, signal) => {
  const { offset, length } = part;
  const { key } = lane;
  const context = [...lane.prefix, offset, length];
  const bytes = key ? await openBytes(key, packet, context) : packet;
  if (bytes.byteLength !== length) {
    throw codedError('EPROTOCOL', 'Invalid range length');
  }
  signal.throwIfAborted();
  await laneAuthorize(lane);
  await lane.draft.write(bytes, offset, { signal });
};

// One plan crosses one stream: a lane with a reader sends, a lane with a draft
// receives. Up to plan.concurrency packets are prepared at once and keep their
// order. The first failure aborts the rest and terminates the stream; every
// started packet settles before the transfer does. A caller-side transfer
// resolves to the peer's reply to `request`.
const transfer = async (stream, plan, lane, outer, request) => {
  const controller = new AbortController();
  const signal = AbortSignal.any([outer, controller.signal]);
  const fail = (error) => controller.abort(error);
  const sending = lane.reader !== undefined;
  const pending = [];
  const next = async () => {
    const bytes = await pending.shift();
    if (sending) await writeFrames(stream, bytes, signal);
  };
  const pump = async () => {
    signal.throwIfAborted();
    const items = sending
      ? plan.parts
      : transferPackets(stream, plan.parts, signal);
    for await (const item of items) {
      const job = sending
        ? makePacket(item, lane, signal)
        : acceptPacket(item, lane, signal);
      job.catch(fail);
      pending.push(job);
      if (pending.length >= plan.concurrency) await next();
    }
    while (pending.length > 0) await next();
    if (sending) stream.end();
  };
  let stopping = null;
  const stop = () => {
    stopping ??= stopStream(stream);
  };
  signal.addEventListener('abort', stop, { once: true });
  try {
    signal.throwIfAborted();
    const reply = request?.(signal);
    const replied = reply?.catch(fail);
    await Promise.all([pump().catch(fail), replied]);
    await Promise.allSettled(pending);
    signal.throwIfAborted();
    return reply;
  } catch (error) {
    fail(error);
    throw error;
  } finally {
    signal.removeEventListener('abort', stop);
    if (signal.aborted) stop();
    await stopping;
  }
};

// sync-export.js

const PAGE_LIMIT = 128;
const NODE_PAGE = 64;
const MAX_SELECTION_IDS = 4096;
const PAGE_BUDGET = 1024 * 1024;

const pageSize = (limit) => {
  if (limit === undefined) return PAGE_LIMIT;
  const isValid = Number.isInteger(limit) && limit > 0 && limit <= PAGE_LIMIT;
  if (!isValid) throw new RangeError('Invalid sync page');
  return limit;
};

// Ids can be 1 KiB each, so their count alone does not bound their text.
// The count and the length are checked before any id is examined
const checkIds = (ids) => {
  const tooMany = () => new TypeError('Too many sync selection ids');
  if (ids.length > MAX_SELECTION_IDS) throw tooMany();
  let length = 0;
  for (let i = 0; i < ids.length; i++) {
    if (typeof ids[i] === 'string') length += ids[i].length;
    if (length > PAGE_BUDGET) throw tooMany();
  }
  if (!ids.every(isRecordId)) throw new TypeError('Invalid sync selection');
  if (canonical(ids).length > PAGE_BUDGET) throw tooMany();
};

// A checked selection is a copy: later changes by the caller do not apply
const checkSelection = (selection = {}) => {
  const keys = Object.keys(selection);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    const value = selection[key];
    if (key === 'ids' && Array.isArray(value)) {
      checkIds(value);
      continue;
    }
    const isText = typeof value === 'string';
    const isKnown = ['entity', 'scope', 'prefix'].includes(key) && isText;
    if (!isKnown) throw new TypeError('Invalid sync selection');
  }
  const { ids } = selection;
  return ids === undefined
    ? { ...selection }
    : { ...selection, ids: ids.slice() };
};

// Selection ids are matched through a Set built once per selection
const selectionMatcher = (selection) => {
  if (selection.ids === undefined) {
    return (meta) => matchesRecord(selection, meta);
  }
  const ids = new Set(selection.ids);
  const rest = { ...selection, ids: undefined };
  return (meta) => ids.has(meta.id) && matchesRecord(rest, meta);
};

// Records named by a selection, read directly in records.scan order (slot)
// after a previous scan slot, instead of scanning every shard
async function* selectedInventory(records, ids, after) {
  const slots = Array.from(new Set(ids), (id) => [recordSlot(id), id]);
  const pending = slots.filter(([slot]) => slot > after);
  pending.sort(([a], [b]) => Number(a > b) - Number(a < b));
  for (const [slot, id] of pending) {
    const envelope = await records.read(id);
    if (envelope) yield { slot, meta: envelope.meta, envelope };
  }
}

// Record exchange over storage internals: shared by server and client roles

const publicMeta = (meta) => {
  const {
    id,
    entity,
    scope,
    strategy,
    schema,
    revision,
    heads,
    deleted,
    proof,
  } = meta;
  const header = {
    id,
    entity,
    scope,
    strategy,
    schema,
    revision,
    heads,
    deleted,
  };
  if (proof) header.proof = proof;
  return header;
};

const readableData = async (internals, envelope, access) => {
  if (!access.needsData || envelope.meta.deleted) return null;
  return internals.materialize(envelope);
};

// Shared, and resolvable when the reader needs a value
const isExportable = (internals, meta, access) => {
  if (meta.sync === 'local') return false;
  if (internals.entities.get(meta.entity)?.sync === 'local') return false;
  return !(access.needsData && isConflicted(meta));
};

const KEY_CHECK = Symbol('key session check');

// Plaintext decrypted in a key session leaves only while that session
// lasts: a page that holds protected records fails with ELOCKED after a
// lock. The page keeps its check under a symbol that never serializes
const keyGuard = (internals) => {
  const session = internals.keySession();
  let isProtected = false;
  const mark = (meta) => {
    if (meta?.encrypted) isProtected = true;
  };
  const check = () => {
    if (isProtected) internals.checkSession(session);
  };
  return { mark, check };
};

const checkedPage = (page, check) => {
  check();
  page[KEY_CHECK] = check;
  return page;
};

const checkPage = (page) => page[KEY_CHECK]?.();

const canRead = async (internals, envelope, access) => {
  if (!envelope) return false;
  const { meta } = envelope;
  if (!isExportable(internals, meta, access)) return false;
  const data = await readableData(internals, envelope, access);
  return access.canRead(meta, data);
};

const cursorKeys = new WeakMap();

const cursorKey = (storage) => {
  let key = cursorKeys.get(storage);
  if (!key) {
    key = generateKeys('data').then(({ secretKey }) => secretKey);
    cursorKeys.set(storage, key);
  }
  return key;
};

// A known window holds a page of depth levels, or up to 256 revisions,
// plus the depth level the exporter is at
const KNOWN_WINDOW = 256;
const MAX_KNOWN = REVISION_FRONTIER + 2 * KNOWN_WINDOW;
const MAX_REVISION_CURSOR = 512 * 1024;

const revisionContext = (offer, access) => [
  'revision-continuation',
  access.token,
  offer.id,
  offer.revision,
];

const revisionFence = (meta, boundaries) =>
  digest('gs:revision:continuation:1', [meta.checksum, boundaries]);

// The head versions: their states and clocks, never their local parents
const exportVersions = async (internals, meta) => {
  const read = (hash) => internals.records.readNode(meta.id, hash, meta);
  const load = memoLoad(read);
  const versions = [];
  for (const hash of meta.heads) {
    const node = await load(hash);
    const state = node ? await reconstruct(hash, load) : null;
    if (!state) throw codedError('ECORRUPT', 'Missing version head');
    const { schema, clock } = node;
    versions.push({ id: hash, schema, clock, state });
  }
  return versions;
};

const exportRecord = async (storage, envelope, access, entry, options) => {
  const { snapshots } = options;
  const internals = storage[SYNC_STORAGE];
  const allowed = await canRead(internals, envelope, access);
  if (!allowed) return null;
  const { meta, state } = envelope;
  const header = publicMeta(meta);
  if (meta.strategy === 'immutable') {
    return { ...header, kind: 'immutable', state };
  }
  if (meta.strategy === 'mutable') {
    if (
      !snapshots &&
      entry?.delta &&
      !meta.proof &&
      !access.needsData &&
      access.allowHistory(meta) &&
      entry.seq === meta.seq
    ) {
      return { ...header, kind: 'delta', state: entry.delta };
    }
    return { ...header, kind: 'state', state };
  }
  // Content grants never receive versioned records; the rest of the page goes
  if (!access.allowHistory(meta)) return null;
  if (!hasVersions(internals.entities.get(meta.entity))) {
    return { ...header, kind: 'revisions' };
  }
  const versions = await exportVersions(internals, meta);
  return { ...header, kind: 'versions', versions };
};

// The entries of each record in a journal page, as one: its last seq and the
// join of their deltas when each carries one (D11.0). A record goes once,
// at its first entry, so a page cut later never skips an unsent change
const recordBatches = (entries) => {
  const batches = new Map();
  for (const entry of entries) {
    const batch = batches.get(entry.id);
    if (!batch) {
      batches.set(entry.id, { seq: entry.seq, delta: entry.delta ?? null });
      continue;
    }
    batch.seq = entry.seq;
    const isJoined = batch.delta !== null && Boolean(entry.delta);
    batch.delta = isJoined ? merge(batch.delta, entry.delta) : null;
  }
  return batches;
};

const snapshotPage = (storage, cursor, options, guard) => {
  const { access } = options;
  if (!access) throw accessDenied();
  const selection = checkSelection(options.selection);
  const limit = pageSize(options.limit);
  const internals = storage[SYNC_STORAGE];
  return internals.observe(async () => {
    access.signal.throwIfAborted();
    const horizon = cursor ? null : await internals.journal.cursor();
    let position = cursor ?? { scan: '', horizon };
    const records = [];
    const offered = new Set();
    let bytes = 0;
    const selects = selectionMatcher(selection);
    const isSelected = (meta) => meta.sync !== 'local' && selects(meta);
    const take = async (envelope, entry, next) => {
      access.signal.throwIfAborted();
      const meta = envelope?.meta;
      if (meta && !offered.has(meta.id) && isSelected(meta)) {
        const message = await exportRecord(
          storage,
          envelope,
          access,
          entry,
          options,
        );
        if (message) {
          const size = jsonCost(message);
          if (records.length && bytes + size > PAGE_BUDGET) return false;
          guard.mark(meta);
          records.push(message);
          // A message carries the whole current record: its later entries
          // in the page add nothing
          offered.add(meta.id);
          bytes += size;
        }
      }
      position = next;
      return records.length < limit && bytes < PAGE_BUDGET;
    };
    if (Object.hasOwn(position, 'scan')) {
      const { scan, horizon } = position;
      if (
        (scan !== '' && !isDigest(scan)) ||
        !isUuid(horizon?.epoch) ||
        !Number.isSafeInteger(horizon.seq)
      ) {
        throw codedError('EPROTOCOL', 'Invalid inventory cursor');
      }
      const { records: files } = internals;
      const inventory = selection.ids
        ? selectedInventory(files, selection.ids, scan)
        : files.scan(scan, true);
      // A scan yields headers with their text, a selection yields envelopes
      for await (const item of inventory) {
        const { slot, meta, text } = item;
        let envelope = null;
        if (isSelected(meta)) {
          envelope = item.envelope;
          envelope ??= await files.read(meta.id, text);
        }
        const accepted = await take(envelope, null, { scan: slot, horizon });
        if (!accepted) {
          access.signal.throwIfAborted();
          return {
            records,
            cursor: position,
            more: true,
          };
        }
      }
      position = horizon;
    }
    const select = (entry) => !entry.local && selects(entry);
    const page = await internals.journal.changes(position, select, limit);
    if (page.reset) {
      return {
        records,
        cursor: { scan: '', horizon: page.cursor },
        more: true,
      };
    }
    const batches = recordBatches(page.entries);
    for (const entry of page.entries) {
      const envelope = await internals.records.read(entry.id);
      const next = { epoch: page.cursor.epoch, seq: entry.seq };
      const batch = batches.get(entry.id);
      const accepted = await take(envelope, batch, next);
      if (!accepted) {
        access.signal.throwIfAborted();
        return { records, cursor: position, more: true };
      }
    }
    access.signal.throwIfAborted();
    return { records, cursor: page.cursor, more: page.more };
  });
};

// Inventory cursors can pass over records outside the grant,
// so they leave this replica sealed. A sealed cursor survives reconnects
// and is bound to its selection; after a restart the scan starts over.
const cursorContext = (selection) => ['export-cursor', selection ?? {}];

const sealCursor = async (storage, cursor, selection) => {
  const key = await cursorKey(storage);
  const context = cursorContext(selection);
  return { continuation: await sealText(key, copyJson(cursor), context) };
};

const openCursor = async (storage, cursor, selection) => {
  if (!cursor || !Object.hasOwn(cursor, 'continuation')) return cursor;
  if (typeof cursor.continuation !== 'string') {
    throw codedError('EPROTOCOL', 'Invalid continuation');
  }
  const key = await cursorKey(storage);
  try {
    const context = cursorContext(selection);
    return await openText(key, cursor.continuation, context);
  } catch {
    return null;
  }
};

const filteredPage = async (storage, start, options, guard) => {
  const { access } = options;
  const internal = storage[SYNC_STORAGE];
  // The filter is a grant callback and may read other records: its
  // decisions stand only while nothing in the store changed
  const generation = await internal.observe(internal.sequence);
  const checks = new Map();
  const staged = {
    ...access,
    needsData: true,
    canRead(meta, data) {
      if (!access.permit('read', meta, data)) return false;
      if (meta.strategy === 'versioned' && !access.allowHistory(meta)) {
        return false;
      }
      checks.set(meta.id, [copyJson(meta), copyJson(data)]);
      return true;
    },
  };
  const page = await snapshotPage(
    storage,
    start,
    { ...options, access: staged },
    guard,
  );
  const records = [];
  for (const message of page.records) {
    access.signal.throwIfAborted();
    const args = checks.get(message.id);
    if (!args) continue;
    const allowed = await access.canRead(...args);
    if (allowed) records.push(message);
  }
  await internal.observe(() => {
    access.signal.throwIfAborted();
    if (generation !== internal.sequence()) {
      throw codedError('ECONFLICT', 'Permissions require a fresh export');
    }
  });
  page.records = records;
  return page;
};

const exportPage = async (storage, cursor, options) => {
  const access = options.access;
  if (!access) throw accessDenied();
  const { selection } = options;
  const start = await openCursor(storage, cursor, selection);
  const guard = keyGuard(storage[SYNC_STORAGE]);
  const page =
    access.hasReadFilter === false
      ? await snapshotPage(storage, start, options, guard)
      : await filteredPage(storage, start, options, guard);
  if (Object.hasOwn(page.cursor ?? {}, 'scan')) {
    page.cursor = await sealCursor(storage, page.cursor, selection);
  }
  return checkedPage(page, guard.check);
};

// Depends on access only through needsData, so readers that need data can
// share one snapshot of a change
const exportSnapshot = (internal, id, revision, access) =>
  internal.observe(async () => {
    const row = await internal.records.read(id);
    if (!row || !isExportable(internal, row.meta, access)) return null;
    if (revision && row.meta.revision !== revision) return null;
    const data = await readableData(internal, row, access);
    return { generation: internal.sequence(), meta: row.meta, data };
  });

// 'allowed', 'denied', or 'stale' when the store moved on during the check
const snapshotDecision = async (internal, snapshot, access) => {
  if (!snapshot) return 'denied';
  const meta = copyJson(snapshot.meta);
  const allowed = await access.canRead(meta, copyJson(snapshot.data));
  if (!allowed) return 'denied';
  // A read filter may read other records, so its answer stands only while
  // nothing in the store changed. Static rules judged this record alone
  const isStatic = access.hasReadFilter === false;
  return internal.observe(async () => {
    if (access.signal.aborted) return 'denied';
    let isCurrent = snapshot.generation === internal.sequence();
    if (isStatic) {
      const current = (await internal.records.inspect(meta.id))?.meta;
      isCurrent = current?.seq === snapshot.meta.seq;
    }
    return isCurrent ? 'allowed' : 'stale';
  });
};

const canReadSnapshot = async (internal, snapshot, access) => {
  const decision = await snapshotDecision(internal, snapshot, access);
  return decision === 'allowed';
};

const currentRead = async (storage, id, revision, access) => {
  const internal = storage[SYNC_STORAGE];
  const snapshot = await exportSnapshot(internal, id, revision, access);
  return canReadSnapshot(internal, snapshot, access);
};

// A record that changed after its offer was exported: the offer is stale,
// which says nothing about access, and a fresh export offers the change
const staleOffers = new WeakSet();
const staleOffer = () => {
  const error = codedError('ECONFLICT', 'Revision offer is stale');
  staleOffers.add(error);
  return error;
};
const isStaleOffer = (error) => staleOffers.has(error);

const revisionSnapshot = async (internal, offer, access) => {
  access.signal.throwIfAborted();
  const row = await internal.records.read(offer.id);
  if (
    row?.meta.strategy !== 'versioned' ||
    row.meta.sync !== 'history' ||
    !isExportable(internal, row.meta, access) ||
    !access.allowHistory(row.meta)
  ) {
    throw accessDenied();
  }
  if (row.meta.revision !== offer.revision) throw staleOffer();
  const { meta } = row;
  const boundaries = await internal.records.boundaries(meta.id);
  const fence = await revisionFence(meta, boundaries);
  const data = await readableData(internal, row, access);
  return {
    meta,
    boundaries,
    fence,
    data,
    generation: internal.sequence(),
    history: internal.history(),
  };
};

// Sends the offered history deepest first, each node once. `known` lists
// the importer's revisions from `floor` up, so a page stops above the floor
// and reports the depth it reached
const readRevisionNodes = async (storage, offer, cursor, options) => {
  const { access, known = [], floor = 0 } = options;
  if (!access) throw accessDenied();
  if (
    !isRecordId(offer?.id) ||
    !isDigest(offer.revision) ||
    (cursor !== null &&
      (typeof cursor !== 'string' || cursor.length > MAX_REVISION_CURSOR)) ||
    !isSortedDigests(known, MAX_KNOWN) ||
    !Number.isSafeInteger(floor) ||
    floor < 0
  ) {
    throw codedError('EPROTOCOL', 'Invalid revision continuation');
  }
  const internal = storage[SYNC_STORAGE];
  const guard = keyGuard(internal);
  const key = await cursorKey(storage);
  const context = revisionContext(offer, access);
  const continuation =
    cursor === null
      ? null
      : await openText(key, cursor, context).catch(() => null);
  if (cursor !== null && !continuation) throw accessDenied();
  const { records } = internal;
  const authorize = (snapshot) =>
    access.canRead(copyJson(snapshot.meta), copyJson(snapshot.data));
  const readPage = async (snapshot) => {
    access.signal.throwIfAborted();
    const { meta, fence, boundaries } = snapshot;
    guard.mark(meta);
    if (continuation && continuation.fence !== fence) {
      throw codedError('ECONFLICT', 'Revision history changed');
    }
    const skip = new Set(known);
    const read = memoLoad((hash) => records.readNode(meta.id, hash, meta));
    const walk = new RevisionWalk(read, new Set(boundaries));
    const missing = () =>
      codedError('EPROTOCOL', 'Missing advertised revision');
    if (continuation) walk.restore(continuation.frontier);
    else if ((await walk.pushAll(meta.heads)).length > 0) throw missing();
    const nodes = [];
    let bytes = jsonCost([]);
    while (walk.size > 0 && nodes.length < NODE_PAGE) {
      access.signal.throwIfAborted();
      const { hash, depth } = walk.top;
      if (skip.has(hash)) {
        walk.pop();
        continue;
      }
      if (depth < floor) break;
      const node = await read(hash);
      if (!node) throw missing();
      const item = { hash, node, cut: cutOf(node, walk.cuts) };
      const cost = jsonCost(item) + (nodes.length ? 2 : 0);
      if (bytes + cost > PAGE_BUDGET) {
        if (nodes.length) break;
        throw codedError('ELIMIT', 'Revision node exceeds page budget');
      }
      nodes.push(item);
      bytes += cost;
      if ((await walk.next()).missing.length > 0) throw missing();
    }
    const next =
      walk.size > 0
        ? await sealText(key, { fence, frontier: walk.save() }, context)
        : null;
    access.signal.throwIfAborted();
    const page = { nodes, cursor: next, depth: walk.top?.depth ?? null };
    return checkedPage(page, guard.check);
  };
  if (access.hasReadFilter === false) {
    return internal.observe(async () => {
      const snapshot = await revisionSnapshot(internal, offer, access);
      const allowed = await authorize(snapshot);
      if (!allowed) throw accessDenied();
      return readPage(snapshot);
    });
  }
  for (let attempt = 0; attempt < 8; attempt++) {
    const snapshot = await internal.observe(() =>
      revisionSnapshot(internal, offer, access),
    );
    const allowed = await authorize(snapshot);
    const page = await internal.observe(() => {
      access.signal.throwIfAborted();
      if (
        internal.sequence() !== snapshot.generation ||
        internal.history() !== snapshot.history
      ) {
        return null;
      }
      if (!allowed) throw accessDenied();
      return readPage(snapshot);
    });
    if (page) return page;
  }
  throw codedError('ECONFLICT', 'Permissions require a fresh export');
};

// sync-import.js

const MAX_VERSIONS = 256;
const VERSION_SEARCH = 1024;
const VERSION_PARENTS = 16;
const VERSION_KEYS = ['id', 'schema', 'clock', 'state'];

const ADVERTISED = 1;
const LOCAL = 2;
const staleImport = Symbol('retry import');
// Changes of the record one import call goes through before it fails
const STALE_ATTEMPTS = 8;
const changedThroughout = () =>
  codedError('ECONFLICT', 'Permissions or storage changed throughout import');
const staleValidation = Symbol('retry revision validation');
const validHeads = (heads) => isSortedDigests(heads, 256);

// The receiver's collection decides the kind, so a message cannot switch
// policies
const recordKind = (entity) => {
  if (entity.strategy === 'mutable') return 'state';
  if (entity.strategy === 'immutable') return 'immutable';
  return hasVersions(entity) ? 'versions' : 'revisions';
};

const checkIncoming = (storage, message, before) => {
  const entity = storage.entity(message.entity);
  const isScope = typeof message.scope === 'string';
  const isIdentity = isRecordId(message.id) && isScope;
  if (!isIdentity || entity.strategy !== message.strategy) {
    throw codedError('EPROTOCOL', 'Unexpected record identity or strategy');
  }
  if (entity.sync === 'local') throw accessDenied();
  if (
    entity.strategy !== 'versioned' &&
    (!Array.isArray(message.heads) ||
      message.heads.length ||
      (entity.strategy === 'immutable' && message.deleted))
  ) {
    throw codedError('EPROTOCOL', 'Invalid record header');
  }
  if (
    message.schema !== entity.version ||
    !isDigest(message.revision) ||
    typeof message.deleted !== 'boolean'
  ) {
    throw codedError('EPROTOCOL', 'Invalid schema or revision');
  }
  if (
    message.kind !== recordKind(entity) &&
    !(
      entity.strategy === 'mutable' &&
      message.kind === 'delta' &&
      !message.proof &&
      !entity.authority &&
      entity.sign !== 'required'
    )
  ) {
    throw codedError('EPROTOCOL', 'Wrong record message');
  }
  if (!before) return entity;
  const { meta } = before;
  if (meta.sync === 'local') throw accessDenied();
  const isSame = meta.entity === message.entity && meta.scope === message.scope;
  if (!isSame) throw codedError('EPROTOCOL', 'Record identity conflicts');
  return entity;
};

const receivedPlan = (entity, message, before, state, deleted, access) => {
  const { id, scope, proof } = message;
  const options = {
    scope,
    entity: entity.name,
    proof,
    signal: access.signal,
    origin: 'remote',
  };
  return planOf({ id, options }, entity, before, state, deleted);
};

// A received copy of the stored state changes nothing unless it adds a proof
const isCurrent = (before, entity, message) =>
  before?.meta.schema === entity.version &&
  (!message.proof || before.meta.proof);

const receiveMutable = async (internals, entity, message, before, access) => {
  if (!isMutableDelta(message.state)) {
    throw codedError('EPROTOCOL', 'Invalid delta');
  }
  const state = before?.state ?? emptyMutable();
  const previous = mutableData(state);
  const identity = {
    id: message.id,
    entity: entity.name,
    scope: message.scope,
  };
  // Authorize the joined result and the state it replaces, not the fragment.
  // The stored state needs nothing received: a grant that cannot write it
  // is refused before the received parts are joined and viewed. A new id
  // or a deleted record needs a rule that could grant what the join does,
  // whatever its data: the join is structural, the view is not
  if (previous !== null) access.assert('write', identity, previous);
  const next = merge(state, message.state);
  if (previous === null) {
    const operation = isPresent(next) ? 'write' : 'delete';
    if (!access.mayPermit(operation, identity)) throw accessDenied();
  }
  const data = mutableData(next);
  const isLive = data !== null;
  if (!isLive) access.assert('delete', identity, previous);
  if (data !== null) {
    validateData(entity, data, previous);
    access.assert('write', identity, data);
  }
  const meta = publicMeta(message);
  meta.deleted = !isLive;
  await access.validate(meta, data, previous);
  if (next === state && isCurrent(before, entity, message)) return false;

  const plan = receivedPlan(entity, message, before, next, !isLive, access);
  const delta = diff(state, next);
  await internals.commit(plan, { kind: 'delta', delta }, previous, data);
  return true;
};

const receiveImmutable = async (internals, entity, message, before, access) => {
  const value = copyJson(message.state);
  const meta = publicMeta(message);
  access.assert('write', meta, value);
  await access.validate(meta, value, before?.state ?? null);
  if (before) {
    if (canonical(before.state) !== canonical(value)) {
      throw codedError('ECONFLICT', 'Immutable record differs');
    }
    if (isCurrent(before, entity, message)) return false;
  }
  validateData(entity, value, null);
  const plan = receivedPlan(entity, message, before, value, false, access);
  await internals.commit(
    plan,
    { kind: 'record' },
    before?.state ?? null,
    value,
  );
  return true;
};

const assertAuthority = (entity, message, before) => {
  if (
    !entity.authority ||
    !before ||
    message.revision === before.meta.revision
  ) {
    return;
  }
  const prior = before.meta.proof;
  const offered = message.proof;
  if (
    !prior ||
    offered.serial <= prior.serial ||
    (offered.serial === prior.serial + 1 &&
      offered.parent !== before.meta.revision)
  ) {
    throw accessDenied();
  }
};

const versionError = (message) => codedError('EPROTOCOL', message);

const invalidVersions = () => versionError('Invalid version offer');

const unknownLocalVersion = () =>
  versionError('Version clock names an unknown local version');

const sameHeads = (a, b) => canonical(a) === canonical(b);

const sameDot = (a, b) =>
  a !== null && b !== null && a[0] === b[0] && a[1] === b[1];

const checkVersionEntry = async (entity, message, version, index) => {
  const isEntry = hasExactKeys(version, VERSION_KEYS);
  if (!isEntry || version.id !== message.heads[index]) {
    throw invalidVersions();
  }
  const { id, schema, clock, state } = version;
  if (schema !== entity.version) {
    throw codedError('ESCHEMA', 'Unexpected revision schema');
  }
  if (!isVersionClock(clock)) throw versionError('Invalid version clock');
  if (!isRevisionState(state)) throw invalidVersions();
  const digest = await versionDigest(state);
  const expected = await versionId(message, schema, clock, digest);
  if (expected !== id) throw versionError('Version digest mismatch');
  return { hash: id, seen: clock.seen, clock, state, schema };
};

// The offered head versions (N4 3.6 step 1): one per head, sorted, each
// id recomputed from its clock and state, pairwise concurrent
const checkVersions = async (entity, message) => {
  if (jsonCost(message) > PAGE_BUDGET) {
    throw codedError('ELIMIT', 'Version message exceeds page budget');
  }
  const { versions, heads } = message;
  const isList = Array.isArray(versions) && validHeads(heads);
  const count = isList ? versions.length : 0;
  if (count < 1 || count > MAX_VERSIONS || count !== heads.length) {
    throw invalidVersions();
  }
  const offered = [];
  for (let i = 0; i < count; i++) {
    offered.push(await checkVersionEntry(entity, message, versions[i], i));
  }
  const isDeleted = count === 1 && !offered[0].state.present;
  if (isDeleted !== message.deleted) {
    throw versionError('Revision deletion state mismatch');
  }
  for (let i = 0; i < count; i++) {
    for (let j = i + 1; j < count; j++) {
      const a = offered[i].clock;
      const b = offered[j].clock;
      if (clockBefore(a.seen, b.seen) || clockBefore(b.seen, a.seen)) {
        throw versionError('Offered versions are not heads');
      }
      if (sameDot(a.dot, b.dot)) throw versionError('Version dot collision');
    }
  }
  return offered;
};

const highestOwnCounter = (versions, replica) => {
  let counter = 0;
  for (const version of versions) {
    counter = Math.max(counter, clockCounter(version.seen, replica));
  }
  return counter;
};

// Step 4: an offer may not claim dots of this replica it never issued. The
// counter `issued` outlives eviction: up to it, an own version may come back
// without a stored node or a covering head
const checkOwnDots = async (offered, local, load, replica, issued) => {
  const highest = Math.max(issued, highestOwnCounter(local, replica));
  for (const version of offered) {
    if (clockCounter(version.seen, replica) > highest) {
      throw unknownLocalVersion();
    }
    const { dot } = version.clock;
    const isOwn = dot?.[0] === replica;
    if (!isOwn || dot[1] <= issued) continue;
    const node = await load(version.hash);
    if (node !== null) continue;
    const isCovered = local.some((head) =>
      clockSubset(version.seen, head.seen),
    );
    if (!isCovered) throw unknownLocalVersion();
  }
};

// The heads are checked for every version, whatever the search budget left
const checkHeadDots = (version, local) => {
  const { dot } = version.clock;
  const isReused = (head) => sameDot(head.dot, dot);
  if (local.some(isReused)) throw versionError('Version dot collision');
};

const byDepthThenId = (a, b) =>
  b.depth - a.depth || (a.hash < b.hash ? -1 : Number(a.hash > b.hash));

// Step 7: the maximal stored versions causally before `version`, by a walk
// from the local heads that stops at each one it finds. The walks of one
// message share one budget of visits: a cut walk only means fewer links
const localParents = async (version, heads, load, search) => {
  const walk = new RevisionWalk(load);
  await walk.pushAll(heads);
  const found = [];
  for (; walk.size > 0 && search.visits > 0; search.visits--) {
    const { hash, depth } = walk.top;
    const node = await load(hash);
    if (!node) throw codedError('ECONFLICT', 'Revision history changed');
    const { dot, seen } = node.clock;
    if (hash !== version.hash && sameDot(dot, version.clock.dot)) {
      throw versionError('Version dot collision');
    }
    if (!clockBefore(seen, version.seen)) {
      await walk.next();
      continue;
    }
    walk.pop();
    found.push({ hash, depth, seen });
  }
  const parents = maximalVersions(found).sort(byDepthThenId);
  return parents.slice(0, VERSION_PARENTS).map((parent) => parent.hash);
};

// Each adopted state is authorized from its own content before it is stored
const authorizeVersion = async (entity, message, version, access) => {
  const { schema, state } = version;
  const meta = publicMeta(message);
  meta.schema = schema;
  meta.deleted = !state.present;
  const data = state.present ? state.value : null;
  if (state.present) {
    validateData(entity, data, null);
    access.assert('write', meta, data);
  } else {
    access.assert('delete', meta);
  }
  await access.validate(meta, copyJson(data), null);
};

// Step 5 and 6: the result keeps the maximal local heads and new versions;
// stale versions are dropped. Known means a local head or a version one has
// seen, never a stored node: an import cut before its record write leaves
// nodes no head reaches, and a retry writes them again with the same content.
// The authority's heads are taken as offered, and only as a successor: every
// local head is an authority version they must have seen
const versionResult = (entity, message, local, offered) => {
  if (entity.authority) {
    const isCovered = (head) =>
      offered.some((version) => clockSubset(head.seen, version.seen));
    if (!local.every(isCovered)) throw accessDenied();
  }
  const isLocal = (version) => local.some((head) => head.hash === version.hash);
  const unknown = offered.filter((version) => !isLocal(version));
  const fresh = entity.authority
    ? unknown
    : unknown.filter(
        (version) =>
          !local.some((head) => clockBefore(version.seen, head.seen)),
      );
  const heads = entity.authority
    ? message.heads.slice()
    : maximalVersions(local.concat(fresh))
        .map((version) => version.hash)
        .sort();
  if (heads.length > MAX_VERSIONS) {
    throw codedError('ELIMIT', 'Version heads exceed their limit');
  }
  return { fresh, heads };
};

// A check that refuses a reconciled state leaves both heads (fail closed)
const isRefusal = (error) =>
  error?.code === 'ESCHEMA' || error?.code === 'EACCESS';

// Origins of competing heads after an import: the earlier local heads
// against the offered ones
const importOrigins = (heads, previous) => {
  const origins = {};
  for (const head of heads) {
    origins[head] = previous.includes(head) ? 'local' : 'remote';
  }
  return origins;
};

// Two unsigned competing heads reconcile under the entity's unattended
// policy: identical states and strict three-way merges by the base rule
// (step 8), a custom resolver only where no lock is held
const reconcileHeads = async (internals, entity, message, heads, options) => {
  const { id, scope } = message;
  const record = { id, entity: entity.name, scope, heads };
  const planned = await internals.reconcilePlan(entity, record, options.load);
  const decision = planned?.input
    ? await internals.runResolver(planned, record)
    : planned?.decision;
  if (!decision) return null;
  const merged = await internals.reconciledNode(
    message,
    entity,
    decision,
    options,
  );
  return { ...merged, state: decision.state };
};

// Imports the head versions of a versioned snapshot record (N4 3.6). Only
// states and clocks arrive; stored versions get this replica's own parents
const receiveVersions = async (
  internals,
  entity,
  message,
  before,
  access,
  options,
) => {
  const offered = await checkVersions(entity, message);
  const meta = publicMeta(message);
  if (!access.allowHistory(meta)) throw accessDenied();
  access.assert('write', meta);
  const isDeleting = offered.some((version) => !version.state.present);
  if (isDeleting) access.assert('delete', meta);
  const { id } = message;
  const read = (hash) => internals.records.readNode(id, hash, message);
  const stored = memoLoad(read);
  const previous = before?.meta.heads ?? [];
  const local = [];
  for (const hash of previous) {
    const node = await stored(hash);
    if (!node) throw codedError('ECORRUPT', 'Missing version head');
    const { dot, seen } = node.clock;
    local.push({ hash, dot, seen });
  }
  const replica = internals.replica();
  const issued = await internals.records.counter(id, replica);
  await checkOwnDots(offered, local, stored, replica, issued);
  const result = versionResult(entity, message, local, offered);
  let { heads } = result;
  const isOffered = sameHeads(heads, message.heads);
  if (message.proof && !entity.authority && !isOffered) {
    if (sameHeads(heads, previous)) return false;
    throw codedError('ECONFLICT', 'Signed versions are concurrent');
  }
  const pending = new Map();
  const load = (hash) => pending.get(hash) ?? stored(hash);
  const states = new Map();
  const search = { visits: VERSION_SEARCH };
  for (const version of result.fresh) {
    checkHeadDots(version, local);
    await authorizeVersion(entity, message, version, access);
    const parents = await localParents(version, previous, stored, search);
    const { state, schema, clock } = version;
    const created = await createRevision(
      message,
      state,
      parents,
      schema,
      load,
      revisionConfig(entity),
      clock,
    );
    if (created.hash !== version.hash) {
      throw versionError('Version digest mismatch');
    }
    pending.set(created.hash, created.node);
    states.set(created.hash, state);
  }
  const origins = importOrigins(heads, previous);
  const isReconciled =
    heads.length === 2 && !message.proof && !entity.authority;
  const merged = isReconciled
    ? await reconcileHeads(internals, entity, message, heads, { load, issued })
    : null;
  const isCurrent = merged?.node.schema === entity.version;
  if (isCurrent && !heads.includes(merged.hash)) {
    const version = { schema: merged.node.schema, state: merged.state };
    try {
      await authorizeVersion(entity, message, version, access);
      pending.set(merged.hash, merged.node);
      states.set(merged.hash, merged.state);
      heads = [merged.hash];
    } catch (error) {
      if (!isRefusal(error)) throw error;
      const record = { id: message.id, entity: entity.name };
      internals.emit('error', mergeRefusal(record, error));
    }
  }
  const addsProof = Boolean(message.proof) && !before?.meta.proof;
  if (sameHeads(heads, previous) && !addsProof) return false;
  const stateOf = (hash) => states.get(hash) ?? reconstruct(hash, load);
  const current = heads.length === 1 ? await stateOf(heads[0]) : null;
  const prior =
    previous.length === 1 ? await reconstruct(previous[0], stored) : null;
  const plan = receivedPlan(entity, message, before, null, false, access);
  plan.heads = heads;
  plan.deleted = current?.present === false;
  plan.nodes = Array.from(pending);
  plan.origins = origins;
  plan.stale = options.recovery === true;
  const data = current?.present ? current.value : null;
  const entry = { kind: 'revision', heads };
  await internals.commit(plan, entry, prior?.value ?? null, data);
  return true;
};

// Receives an offered history as the exporter walks it: deepest first and
// each node once. Only the frontier of requested parents, a window of known
// local revisions and the last received node stay in memory. Received
// bodies are staged under a fresh id: this import alone reads them, and
// only its commit moves those it validated into `revisions/`
class RevisionImport {
  constructor(internal, context) {
    Object.assign(this, context);
    this.internal = internal;
    const { id, heads } = this.message;
    const { records } = internal;
    this.previous = this.before?.meta.heads ?? [];
    this.stage = createUuid();
    this.staged = new Set();
    this.published = false;
    // Inside a storage lock, and through the read lock otherwise
    this.loadNode = (hash) =>
      this.staged.has(hash)
        ? records.readStagedNode(this.stage, id, hash, this.message)
        : records.readNode(id, hash, this.message);
    this.load = memoLoad(this.loadNode);
    this.read = (hash) =>
      internal.observe(() => {
        this.signal.throwIfAborted();
        return this.load(hash);
      });
    this.local = new RevisionWalk(this.load, this.oldCuts);
    this.known = new Map();
    this.floor = 0;
    this.frontier = new Map(heads.map((hash) => [hash, Infinity]));
    this.last = null;
    this.cuts = new Set();
    this.received = false;
    this.released = false;
  }

  // The record changed under the import (`staleImport`), read again in the
  // read lock. A commit only adds nodes, so the transfer goes on where it
  // was against the new heads. Removals or new cuts may have taken local
  // nodes the exporter was told not to send: the transfer starts over, and
  // bodies staged so far are read from staging rather than staged again.
  // Validation runs from scratch in apply() either way. Returns whether the
  // transfer goes on
  rebase() {
    const { internal, message } = this;
    const { records } = internal;
    return internal.observe(async () => {
      this.signal.throwIfAborted();
      const { id } = message;
      const before = await records.read(id);
      const entity = checkIncoming(this.storage, message, before);
      assertAuthority(entity, message, before);
      const cuts = new Set(await records.boundaries(id));
      const removals = records.removals(id);
      const isIntact =
        removals === this.removals &&
        canonical([...cuts]) === canonical([...this.oldCuts]);
      this.before = before;
      this.entity = entity;
      this.previous = before?.meta.heads ?? [];
      if (isIntact) return true;
      this.oldCuts = cuts;
      this.removals = removals;
      this.load = memoLoad(this.loadNode);
      this.local = new RevisionWalk(this.load, this.oldCuts);
      this.known = new Map();
      this.frontier = new Map(message.heads.map((hash) => [hash, Infinity]));
      this.last = null;
      this.cuts = new Set();
      this.received = false;
      await this.start();
      return false;
    });
  }

  get done() {
    return this.frontier.size === 0;
  }

  // Outside every lock and through fenced files: a replaced owner or closed
  // files leave the staging to the sweep of the next open
  async release() {
    if (this.released) return;
    this.released = true;
    const { records } = this.internal;
    records.unwatch(this.message.id);
    if (this.staged.size === 0) return;
    try {
      await records.dropStaged(this.stage, this.published);
    } catch (error) {
      const isGone = error?.code === 'ESTALE' || error?.code === 'ECLOSED';
      if (!isGone) this.internal.emit('error', error);
    }
  }

  // A node the import reads may be gone because a compaction removed it
  // after the transfer: a change of the record for rebase(), not a fault
  // of the peer
  changed(error) {
    const { records } = this.internal;
    const isRemoved = records.removals(this.message.id) !== this.removals;
    return isRemoved ? staleImport : error;
  }

  guard(lock, operation) {
    return lock(async () => {
      this.signal.throwIfAborted();
      const { id } = this.message;
      const { records } = this.internal;
      const row = await records.read(id);
      const cuts = await records.boundaries(id);
      if (
        this.before?.meta.checksum !== row?.meta.checksum ||
        canonical([...this.oldCuts]) !== canonical(cuts) ||
        records.removals(id) !== this.removals
      ) {
        throw staleImport;
      }
      return operation();
    });
  }

  // The first request names only the local heads, above their depth
  async start() {
    for (const hash of this.previous) {
      const entry = await this.local.push(hash);
      if (entry) this.know(hash, entry.depth);
    }
    this.floor = this.local.top?.depth ?? 0;
  }

  // A known revision is not transferred, and must be below its children
  know(hash, depth) {
    this.known.set(hash, depth);
    const child = this.frontier.get(hash);
    if (child === undefined) return;
    if (child <= depth) throw invalidOrder();
    this.frontier.delete(hash);
  }

  // The exporter is at `depth`: list local revisions from there down by a
  // page of depth levels, and forget those it has passed
  async advance(depth) {
    const { known, local } = this;
    for (const [hash, at] of known) if (at > depth) known.delete(hash);
    let added = 0;
    while (local.size > 0 && !this.done) {
      const { depth: at } = local.top;
      const isEnough = at < depth - NODE_PAGE || added >= KNOWN_WINDOW;
      if (at < depth && isEnough) break;
      const { hash } = await local.next();
      if (at <= depth) {
        this.know(hash, at);
        added++;
      }
    }
    this.floor = local.size > 0 ? local.top.depth + 1 : 0;
  }

  // A transfer interrupted by its call's failure starts over in the next
  // call: its staging went with it
  request() {
    return { known: [...this.known.keys()].sort(), floor: this.floor };
  }

  async receive(nodes, depth, more) {
    if (
      !Array.isArray(nodes) ||
      nodes.length > NODE_PAGE ||
      jsonCost(nodes) > PAGE_BUDGET
    ) {
      throw codedError('ELIMIT', 'Invalid revision page');
    }
    const validDepth = Number.isSafeInteger(depth) && depth >= 0;
    if (more ? !validDepth : depth !== null) throw invalidOrder();
    const { id } = this.message;
    const { records } = this.internal;
    await this.guard(this.internal.write, async () => {
      for (const item of nodes) {
        this.signal.throwIfAborted();
        const { hash, node: body, cut } = item ?? {};
        const child = this.frontier.get(hash);
        if (child === undefined) {
          throw codedError('EPROTOCOL', 'Unrequested revision body');
        }
        if (!body) throw codedError('EPROTOCOL', 'Missing revision body');
        const text = await records.sealNode(id, hash, body, this.message);
        const node = body;
        if (cut !== null && (!isKeyframe(node) || cut !== node.parents[0])) {
          throw codedError('EPROTOCOL', 'Invalid revision body or boundary');
        }
        const position = { depth: node.depth, hash };
        if (
          node.depth >= child ||
          (this.last && compareDepth(position, this.last) >= 0)
        ) {
          throw invalidOrder();
        }
        if (!this.staged.has(hash)) {
          await records.stageNode(this.stage, hash, text);
          this.staged.add(hash);
        }
        this.load.remember(hash, node);
        this.frontier.delete(hash);
        this.last = position;
        this.received = true;
        if (cut !== null) this.cuts.add(cut);
        for (const parent of node.parents) {
          if (parent === cut) continue;
          const at = this.known.get(parent);
          if (at !== undefined) {
            if (at >= node.depth) throw invalidOrder();
            continue;
          }
          const below = this.frontier.get(parent) ?? Infinity;
          this.frontier.set(parent, Math.min(below, node.depth));
        }
        if (this.frontier.size > REVISION_FRONTIER) {
          throw codedError('ELIMIT', 'Revision frontier exceeds its limit');
        }
      }
      if (!more) {
        if (!this.done) {
          throw codedError(
            'EPROTOCOL',
            'Incomplete advertised revision ancestry',
          );
        }
      } else if (this.last && depth > this.last.depth) {
        throw invalidOrder();
      } else if (depth < this.floor) {
        await this.advance(depth);
      } else if (nodes.length === 0) {
        throw codedError('EPROTOCOL', 'Revision continuation made no progress');
      }
    });
  }

  async validate(state, schema) {
    this.signal.throwIfAborted();
    const { message, entity, access, internal } = this;
    const meta = publicMeta(message);
    meta.schema = schema;
    meta.deleted = !state.present;
    const data = state.present ? state.value : null;
    if (!state.present) {
      access.assert('delete', meta);
    } else if (schema === entity.version) {
      validateData(entity, data);
      await internal.validateData(entity, data, null);
    }
    await access.validate(meta, copyJson(data), null);
    this.signal.throwIfAborted();
  }

  // Two unsigned competing heads reconcile under the entity's policy, outside
  // every lock: reads take the read lock one by one, and the commit checks
  // the record again. A state the checks refuse leaves both heads
  async reconcile(heads) {
    const { internal, entity, message } = this;
    const options = { load: this.read };
    const merged = await reconcileHeads(
      internal,
      entity,
      message,
      heads,
      options,
    ).catch((error) => {
      throw error?.code === 'ECONFLICT' ? this.changed(error) : error;
    });
    if (!merged || heads.includes(merged.hash)) return null;
    try {
      await this.validate(merged.state, entity.version);
    } catch (error) {
      if (!isRefusal(error)) throw error;
      const record = { id: message.id, entity: entity.name };
      internal.emit('error', mergeRefusal(record, error));
      return null;
    }
    this.load.remember(merged.hash, merged.node);
    return merged;
  }

  async publish() {
    for (let attempt = 0; attempt < 8; attempt++) {
      try {
        return await this.apply();
      } catch (error) {
        if (error !== staleValidation) throw error;
      }
    }
    throw codedError(
      'ECONFLICT',
      'Permissions changed throughout revision validation',
    );
  }

  async apply() {
    const { internal, message, before, entity } = this;
    const { heads: advertised } = message;
    const addsProof = message.proof && !before?.meta.proof;
    if (!this.received && !addsProof) {
      await this.guard(internal.observe, () => {});
      return false;
    }
    const external =
      this.access.hasValidator !== false || internal.hasValidator;
    // A grant's validator may read other records, so it keeps the
    // store-wide fence; a schema validator sees this record alone, watched
    // since the import began
    const isGranted = this.access.hasValidator !== false;
    const position = isGranted
      ? async () => canonical([internal.sequence(), internal.history()])
      : () => internal.records.position(message.id);
    const validation = external
      ? await this.guard(internal.observe, position)
      : null;
    const checkValidation = async () => {
      if (validation === null) return;
      const current = await position();
      if (current !== validation) throw staleValidation;
    };
    // One walk from the advertised and the local heads: it ends once every
    // queued revision is local, so it covers the new nodes and their bases
    const offered = new Set(advertised);
    const headsToKeep = new Set([...advertised, ...this.previous]);
    const cuts = new Set([...this.oldCuts, ...this.cuts]);
    const walk = new RevisionWalk(this.read, cuts);
    if ((await walk.pushAll(advertised, ADVERTISED)).length > 0) {
      throw this.changed(codedError('EPROTOCOL', 'Missing advertised head'));
    }
    await walk.pushAll(this.previous, LOCAL);
    const step = async () => {
      if (walk.count(ADVERTISED) === 0) return null;
      const { hash, flags, node, missing } = await walk.next();
      if (missing.length > 0) {
        throw this.changed(codedError('EPROTOCOL', 'Missing revision base'));
      }
      for (const parent of node.parents) {
        // Offered heads must not descend from one another
        if (flags & ADVERTISED && offered.has(parent)) {
          throw codedError(
            'EPROTOCOL',
            'Incomplete advertised revision ancestry',
          );
        }
        headsToKeep.delete(parent);
      }
      return { hash, flags };
    };
    // A chain the peer sent without a keyframe within the replay limits is
    // its fault; a base gone from under the replay is a change
    const replay = replayStates(this.read);
    const rebuild = async (hash) => {
      try {
        return await replay(hash);
      } catch (error) {
        if (error instanceof RangeError) {
          const reason = 'Revision replay limit exceeded';
          throw codedError('EPROTOCOL', reason, { cause: error });
        }
        if (error?.code === 'ECONFLICT') throw this.changed(error);
        throw error;
      }
    };
    let current = null;
    let currentHash = null;
    // Only staged nodes whose rebuilt states were checked are published
    const checked = [];
    for await (const { hash, flags } of reverseWalk(walk, step)) {
      if (flags !== ADVERTISED) continue;
      if (this.staged.has(hash)) checked.push(hash);
      const { schema } = await this.read(hash);
      if (
        schema < 1 ||
        schema > entity.version ||
        (offered.has(hash) && schema !== entity.version)
      ) {
        throw codedError('ESCHEMA', 'Unexpected revision schema');
      }
      const rebuilt = await rebuild(hash);
      await this.validate(rebuilt.state, schema);
      if (advertised.length === 1 && hash === advertised[0]) {
        current = rebuilt.state;
        currentHash = hash;
      }
    }
    if (advertised.length === 1 && !current) {
      current = (await rebuild(advertised[0])).state;
      currentHash = advertised[0];
    }
    const deleted = current?.present === false;
    if (deleted !== message.deleted) {
      throw codedError('EPROTOCOL', 'Revision deletion state mismatch');
    }
    let heads = [...headsToKeep].sort();
    if (canonical(heads) === canonical(this.previous) && !addsProof) {
      await this.guard(internal.observe, checkValidation);
      return false;
    }
    const additions = [];
    const origins = importOrigins(heads, this.previous);
    if (heads.length === 2 && !message.proof && !entity.authority) {
      const merged = await this.reconcile(heads);
      if (merged) {
        additions.push([merged.hash, merged.node]);
        heads = nextHeads(heads, merged.hash, merged.node);
        current = merged.state;
        currentHash = merged.hash;
      }
    }
    if (heads.length === 1 && heads[0] !== currentHash) {
      current = (await rebuild(heads[0])).state;
    }
    const plan = receivedPlan(entity, message, before, null, false, {
      ...this.access,
      signal: this.signal,
    });
    plan.heads = heads;
    plan.deleted = heads.length === 1 && current?.present === false;
    plan.nodes = additions;
    plan.origins = origins;
    plan.stale = this.recovery === true;
    plan.staged = { stage: this.stage, hashes: checked };
    plan.retainLater = true;
    if (this.cuts.size) plan.boundaries = [...cuts].sort();
    const entry = { kind: 'revision', heads };
    const value = current?.value ?? null;
    const data = heads.length === 1 ? value : null;
    await this.guard(internal.write, async () => {
      await checkValidation();
      await internal.commit(plan, entry, null, data);
      this.published = true;
    });
    await internal.retainLater(message.id);
    return true;
  }
}

const beginRevisionImport = async (
  storage,
  message,
  access,
  signal,
  options = {},
) => {
  const internal = storage[SYNC_STORAGE];
  // Revision graphs travel only for history collections
  if (storage.entity(message.entity).sync !== 'history') throw accessDenied();
  if (!validHeads(message.heads) || message.heads.length === 0) {
    throw codedError('EPROTOCOL', 'Invalid revision offer');
  }
  const revision = await logicalRevision(message);
  if (revision !== message.revision) {
    throw codedError('EPROTOCOL', 'Revision offer digest mismatch');
  }
  // The offer is authorized before any body is staged, and a deleted head
  // can publish only with the delete right. Bodies are authorized by their
  // rebuilt states at publication
  const meta = publicMeta(message);
  if (!access.allowHistory(meta)) throw accessDenied();
  access.assert('write', meta);
  if (meta.deleted) access.assert('delete', meta);
  await internal.verifyProof(message);
  return internal.observe(async () => {
    signal.throwIfAborted();
    const { id } = message;
    const before = await internal.records.read(id);
    const entity = checkIncoming(storage, message, before);
    assertAuthority(entity, message, before);
    const oldCuts = new Set(await internal.records.boundaries(id));
    // Staged bodies and the stored ones the request names are reachable
    // from no head until publication, so a compaction meanwhile may remove
    // them: the import watches its record and then starts again
    const removals = internal.records.watch(id);
    const transfer = new RevisionImport(internal, {
      storage,
      before,
      entity,
      oldCuts,
      removals,
      message,
      access,
      signal,
      recovery: options.recovery === true,
    });
    try {
      await transfer.start();
    } catch (error) {
      await transfer.release();
      throw error;
    }
    return transfer;
  });
};

// A change of the record during the call goes through `rebase`: a page
// the change refused is received again, and a transfer that starts over
// asks from the top. The staging lives as long as the call
const transferRevisions = async (transfer, message, options) => {
  const { revisionNodes } = options;
  let cursor = null;
  let page = null;
  let isPending = false;
  for (let stale = 0; ;) {
    try {
      while (!transfer.done) {
        if (!revisionNodes) {
          throw codedError('EPROTOCOL', 'Revision resolver is required');
        }
        if (!isPending) {
          const request = await transfer.request();
          page = await revisionNodes(message, cursor, request);
          isPending = true;
        }
        const next = page?.cursor;
        await transfer.receive(page?.nodes, page?.depth, next !== null);
        isPending = false;
        cursor = next;
        if (
          !transfer.done &&
          (typeof cursor !== 'string' || cursor.length > MAX_REVISION_CURSOR)
        ) {
          throw codedError('EPROTOCOL', 'Missing revision continuation');
        }
      }
      return await transfer.publish();
    } catch (error) {
      if (error !== staleImport) throw error;
      if (++stale === STALE_ATTEMPTS) throw changedThroughout();
      const goesOn = await transfer.rebase();
      if (!goesOn) {
        cursor = null;
        isPending = false;
      }
    }
  }
};

const importRevisions = async (storage, message, access, signal, options) => {
  const transfer = await beginRevisionImport(
    storage,
    message,
    access,
    signal,
    options,
  );
  try {
    return await transferRevisions(transfer, message, options);
  } finally {
    await transfer.release();
  }
};

const receiveWith = async (
  storage,
  internals,
  message,
  access,
  signal,
  options = {},
) => {
  signal?.throwIfAborted();
  const before = await internals.records.read(message.id);
  const entity = checkIncoming(storage, message, before);
  assertAuthority(entity, message, before);
  const revision =
    message.kind === 'delta'
      ? message.revision
      : await logicalRevision(message, message.state);
  if (revision !== message.revision) {
    throw codedError('EPROTOCOL', 'Record revision mismatch');
  }
  signal?.throwIfAborted();
  const grant = {
    ...access,
    ownerSignal: access.signal,
    signal: combinedSignal(access.signal, signal),
  };
  if (message.kind === 'state' || message.kind === 'delta') {
    return receiveMutable(internals, entity, message, before, grant);
  }
  if (message.kind === 'immutable') {
    return receiveImmutable(internals, entity, message, before, grant);
  }
  if (message.kind === 'versions') {
    return receiveVersions(internals, entity, message, before, grant, options);
  }
  throw codedError('EPROTOCOL', 'Unknown record message');
};

// Application validators run outside the record owner. Immutable-node staging
// and final publication each fence the authorized snapshot under that owner.
const prepareImport = async (storage, message, access, signal, options) => {
  const internals = storage[SYNC_STORAGE];
  // A custom resolver is application code too: it never runs in the lock
  const external =
    access.hasValidator !== false ||
    internals.hasValidator ||
    internals.hasResolver(message.entity);
  const isFenced = external || Boolean(message.proof);
  // A grant's validator may read other records and its decision is
  // serialized against every write, so it keeps the store-wide fence.
  // Compaction removes nodes without a new generation; only versioned
  // imports read nodes, so other records are not fenced by retention
  const isVersioned = message.strategy === 'versioned';
  const storePosition = () =>
    canonical(
      isVersioned
        ? [internals.sequence(), internals.history()]
        : [internals.sequence()],
    );
  // Schema validators, resolvers and proofs see this record alone: its
  // commits, removals of its nodes and evictions fence them
  const isLocal = isFenced && access.hasValidator === false;
  const position = isLocal
    ? () => internals.records.position(message.id)
    : async () => storePosition();
  if (isLocal) internals.records.watch(message.id);
  try {
    const fence = isFenced ? await internals.observe(position) : null;
    await internals.verifyProof(message);
    if (!external) {
      return await internals.write(async () => {
        const current = fence === null ? null : await position();
        if (current !== fence) throw staleImport;
        return receiveWith(
          storage,
          internals,
          message,
          access,
          signal,
          options,
        );
      });
    }
    const guard = (lock, operation) =>
      lock(async () => {
        signal?.throwIfAborted();
        access.signal.throwIfAborted();
        const current = await position();
        if (current !== fence) throw staleImport;
        return operation();
      });
    const { records: files } = internals;
    const records = {
      read: (...args) => guard(internals.observe, () => files.read(...args)),
      readNode: (...args) =>
        guard(internals.observe, () => files.readNode(...args)),
      counter: (...args) =>
        guard(internals.observe, () => files.counter(...args)),
    };
    const prepared = {
      ...internals,
      records,
      commit: (...args) =>
        guard(internals.write, () => internals.commit(...args)),
    };
    const validationAccess = {
      ...access,
      async validate(meta, data, previous) {
        const header = publicMeta(message);
        header.deleted = meta.deleted;
        header.schema = meta.schema ?? message.schema;
        if (data !== null) {
          await internals.validateData(
            storage.entity(header.entity),
            data,
            previous,
          );
        }
        return access.validate(
          copyJson(header),
          copyJson(data ?? null),
          copyJson(previous ?? null),
        );
      },
    };
    const changed = await receiveWith(
      storage,
      prepared,
      message,
      validationAccess,
      signal,
      options,
    );
    if (!changed) await guard(internals.observe, () => {});
    return changed;
  } finally {
    if (isLocal) internals.records.unwatch(message.id);
  }
};

const receiveRecord = async (storage, message, access, signal, options) => {
  checkIncoming(storage, message, null);
  for (let attempt = 0; attempt < STALE_ATTEMPTS; attempt++) {
    signal?.throwIfAborted();
    access.signal.throwIfAborted();
    try {
      return message.kind === 'revisions'
        ? await importRevisions(storage, message, access, signal, options)
        : await prepareImport(storage, message, access, signal, options);
    } catch (error) {
      if (error !== staleImport) throw error;
    }
  }
  throw changedThroughout();
};

const importPage = async (storage, records, options) => {
  const { access } = options;
  if (!access) throw accessDenied();
  const selects = selectionMatcher(checkSelection(options.selection));
  const signal = combinedSignal(access.signal, options.signal);
  if (!Array.isArray(records) || records.length > PAGE_LIMIT) {
    throw codedError('ELIMIT', 'Invalid record page');
  }
  for (const record of records) {
    signal.throwIfAborted();
    if (!selects(record)) throw accessDenied();
    await receiveRecord(storage, record, access, signal, options);
  }
  return true;
};

// A plain journal cursor of the current epoch is an ack: a session presents
// it only after the page it ended has been imported (D11.3). Sealed scan
// cursors, foreign epochs and positions past the journal are ignored, as
// are anonymous grants; a lost ack only means less compaction
const acknowledgeCursor = async (storage, access, cursor, selection) => {
  const { replica } = access;
  if (replica === null || !isPlainObject(cursor)) return;
  const { epoch, seq } = cursor;
  if (!isUuid(epoch) || !Number.isSafeInteger(seq) || seq < 0) return;
  const internal = storage[SYNC_STORAGE];
  const current = await internal.observe(() => internal.journal.cursor());
  if (epoch !== current.epoch || seq > current.seq) return;
  const key = await clientKey(replica, checkSelection(selection));
  try {
    await internal.progress.ack(key, 'client', replica, seq);
  } catch (error) {
    internal.emit('error', error);
  }
};

// A pushed import goes on through changes of its record while it lives;
// one that must start over cannot, as the pushing side walks on
const rebased = async (entry, operation) => {
  for (;;) {
    try {
      return await operation();
    } catch (error) {
      if (error !== staleImport) throw error;
      if (++entry.stale === STALE_ATTEMPTS) throw error;
      const goesOn = await entry.transfer.rebase();
      if (!goesOn) throw error;
    }
  }
};

const pushImports = (storage) => {
  const pending = new Map();
  const releasing = new Set();
  // An entry leaves at once; its staging is removed after, and an exchange
  // in flight releases its own import when it ends. Releases never reject
  const drop = (entry) => {
    entry.signal.removeEventListener('abort', entry.abort);
    if (pending.get(entry.owner) === entry) pending.delete(entry.owner);
    const released = entry.transfer?.release() ?? Promise.resolve();
    releasing.add(released);
    return released.then(() => releasing.delete(released));
  };
  const dropIdle = (entry) => (entry.busy ? null : drop(entry));
  return {
    clear: () =>
      Promise.all([...[...pending.values()].map(dropIdle), ...releasing]),
    async exchange(message, access) {
      const owner = access.token;
      let entry = pending.get(owner);
      let released;
      if (entry?.busy) throw codedError('ECONFLICT', 'Revision import is busy');
      if (message?.offer) {
        if (!entry && pending.size >= 8) {
          throw codedError('ELIMIT', 'Pending revision import limit');
        }
        released = entry ? drop(entry) : undefined;
        const { signal } = access;
        const id = crypto.randomUUID();
        const abort = () => dropIdle(entry);
        entry = { id, signal, abort, owner, busy: false, transfer: null };
        entry.stale = 0;
        signal.addEventListener('abort', abort, { once: true });
        pending.set(owner, entry);
      } else if (!entry || entry.id !== message?.id) {
        throw accessDenied();
      }
      entry.busy = true;
      const { id } = entry;
      try {
        await released;
        if (message.offer) {
          checkIncoming(storage, message.offer, null);
          if (message.offer.kind !== 'revisions') {
            throw codedError('EPROTOCOL', 'Invalid revision offer');
          }
          entry.transfer = await beginRevisionImport(
            storage,
            message.offer,
            access,
            entry.signal,
          );
        } else {
          const { nodes, depth } = message;
          const more = message.more === true;
          const { transfer } = entry;
          await rebased(entry, () => transfer.receive(nodes, depth, more));
        }
        if (!entry.transfer.done) {
          const request = await entry.transfer.request();
          return { id, more: true, ...request };
        }
        await rebased(entry, () => entry.transfer.publish());
        await drop(entry);
        return { id, more: false };
      } catch (error) {
        await drop(entry);
        if (error === staleImport) {
          throw codedError(
            'ECONFLICT',
            'Storage changed during revision import',
          );
        }
        throw error;
      } finally {
        entry.busy = false;
        if (entry.signal.aborted) await drop(entry);
      }
    },
  };
};

// sync-routes.js

// Remote callers see this text instead of the library message and its ids
const REMOTE_MESSAGE = {
  EACCESS: 'Access denied',
  ECONTRACT: 'Contract request did not complete',
  EPROTOCOL: 'Invalid request',
  ECIPHER: 'Invalid cipher text',
  ESCHEMA: 'Schema violation',
  ECONFLICT: 'Conflict',
  EUNIQUE: 'Unique constraint violation',
  ELIMIT: 'Limit exceeded',
  ENOTFOUND: 'Not found',
  EBUSY: 'Resource is busy',
  ELOCKED: 'Storage is locked',
  ENOANCHOR: 'Anchoring is off',
  EUNTRUSTED: 'Not trusted',
  EDETACHED: 'Storage service is closing',
};
// Routes of one storage service. An application lists the ones it exposes
const BINARY_ROUTES = [
  'release',
  'manifest',
  'prepare',
  'readRanges',
  'writeRanges',
  'finish',
];
const RECORD_ROUTES = [
  'boundary',
  'confirmed',
  'exportPage',
  'revisionNodes',
  'importPage',
  'anchor',
  'editing',
];
const CONTRACT_ROUTES = ['invokeContract', 'contractEvidence'];

const MAX_TIMER = 2 ** 31 - 1;
// Stale wake checks one client keeps for its filter, oldest dropped first
const MAX_PENDING_WAKES = 1024;

// Resolves when every task has settled or the time has passed
const settleWithin = async (tasks, ms) => {
  let timer = null;
  const expired = new Promise(
    (resolve) => void (timer = setTimeout(resolve, Math.min(ms, MAX_TIMER))),
  );
  try {
    await Promise.race([Promise.allSettled([...tasks]), expired]);
  } finally {
    clearTimeout(timer);
  }
};

// Routes never wait for unlock: a locked namespace answers ELOCKED at once
const routeEntry = (signal) => ({ wait: false, signal });

const streamsOf = (context) => {
  const hasStreams = typeof context.getStream === 'function';
  return hasStreams ? context : context.client;
};

// A grant's view of edit registrations (N5 3.5): its attested replica,
// `write` to register, `read` to see other registrations. Rules that need
// values and read filters are checked against the current record without
// waiting for keys; any failure but a locked key denies (fail closed)
const editingPeer = (storage, access) => {
  const internal = storage[SYNC_STORAGE];
  const recordOf = async (resource) => {
    const read = () => internal.records.inspect(resource.id);
    const meta = (await internal.observe(read))?.meta;
    const isSame =
      meta?.entity === resource.entity && meta.scope === resource.scope;
    return isSame ? meta : null;
  };
  const withData = async (resource, check) => {
    try {
      const meta = await recordOf(resource);
      if (!meta || meta.deleted) return false;
      const snapshot = await internal.immediate.readRecord(resource.id);
      if (snapshot?.revision !== meta.revision) return false;
      const allowed = await check(copyJson(meta), snapshot.data);
      return allowed === true;
    } catch (error) {
      if (error?.code === 'ELOCKED') throw error;
      return false;
    }
  };
  const entityOf = (name) => {
    try {
      return storage.entity(name);
    } catch {
      return null;
    }
  };
  const describe = async (resource) => {
    const entity = entityOf(resource.entity);
    if (!entity) return null;
    const read = () => internal.records.inspect(resource.id);
    const meta = (await internal.observe(read))?.meta ?? null;
    const isOther =
      meta &&
      (meta.entity !== resource.entity || meta.scope !== resource.scope);
    if (isOther) return null;
    const local = entity.sync === 'local' || meta?.sync === 'local';
    return { strategy: meta?.strategy ?? entity.strategy, local };
  };
  // Only what `exportPage` gives this grant, at the record's current
  // policy: never a local entity or a record made local, and versioned
  // records only to grants that receive their history
  const canRead = async (resource) => {
    const meta = await recordOf(resource);
    if (!meta || !isExportable(internal, meta, access)) return false;
    const isVersioned = meta.strategy === 'versioned';
    if (isVersioned && !access.allowHistory(meta)) return false;
    if (!access.needsData) return access.canRead(copyJson(meta), null);
    return withData(resource, (current, data) => access.canRead(current, data));
  };
  const canWrite = (resource) => {
    if (access.permit('write', resource)) return true;
    return withData(resource, (meta, data) =>
      access.permit('write', meta, data),
    );
  };
  return { replica: access.replica, canRead, canWrite, describe };
};

// Server role: one Metacom unit for record and binary exchange

// A route name is one of the known ones, with a host access value; routes
// that this service cannot serve are an error, not a silent omission.
// The caller's object is read once: only the returned entries are used
const checkRoutes = (methods, options) => {
  const isObject = methods && typeof methods === 'object';
  if (!isObject || Array.isArray(methods)) {
    throw new TypeError('Storage routes are required');
  }
  const names = Object.keys(methods);
  if (names.length === 0) throw new TypeError('Storage routes are required');
  const entries = [];
  const known = new Set(BINARY_ROUTES);
  if (!options.binaryOnly) {
    for (const name of RECORD_ROUTES) known.add(name);
    if (typeof options.authorizeContract === 'function') {
      for (const name of CONTRACT_ROUTES) known.add(name);
    }
  }
  for (const name of names) {
    if (!known.has(name)) throw new TypeError(`Unknown storage route ${name}`);
    const access = methods[name];
    if (typeof access !== 'string' || access === '') {
      throw new TypeError(`Invalid access of storage route ${name}`);
    }
    entries.push([name, access]);
  }
  return entries;
};

// Routes are registered once per access value; a failure removes the rest
const registerRoutes = (host, unit, entries, table) => {
  const groups = new Map();
  for (const [name, access] of entries) {
    const group = groups.get(access) ?? {};
    group[name] = table[name];
    groups.set(access, group);
  }
  const removers = [];
  try {
    for (const [access, group] of groups) {
      const remove = host.register(unit, group, { access });
      if (typeof remove !== 'function') {
        throw new TypeError('Host register must return an unregister function');
      }
      removers.push(remove);
    }
  } catch (error) {
    for (const remove of removers) {
      try {
        remove();
      } catch {
        // The registration failure is the one to report
      }
    }
    throw error;
  }
  return removers;
};

const registerStorage = (host, storage, options = {}) => {
  const permissions = options.permissions;
  if (!permissions) throw new TypeError('Permissions are required');
  const entries = checkRoutes(options.methods, options);
  const unit = options.unit ?? SYNC_UNIT;
  const clients = new Map();
  const revisions = pushImports(storage);
  const controller = new AbortController();
  const lifetime = combinedSignal(
    controller.signal,
    storage[SYNC_STORAGE].signal,
  );
  const sessions = new WeakMap();
  const active = new Set();
  let closing = null;
  let refusing = false;
  lifetime.throwIfAborted();

  const wake = (client) => {
    Promise.resolve()
      .then(() => client.emit(`${unit}/change`, {}))
      .catch(() => {});
  };
  // Only the record's readers hear of a registration, and only its id
  const wakeEditing = (client, access, resource) => {
    Promise.resolve()
      .then(() => editingPeer(storage, access).canRead(resource))
      .then((allowed) => {
        if (allowed !== true) return null;
        return client.emit(`${unit}/editing`, { id: resource.id });
      })
      .catch(() => {});
  };
  const watch = (client, access) => {
    if (clients.has(access.token)) return;
    const forget = () => {
      clients.delete(access.token);
      wake(client);
    };
    access.signal.addEventListener('abort', forget, { once: true });
    const pending = new Set();
    const entry = {
      client,
      access,
      forget,
      pending,
      settling: false,
      dirty: false,
    };
    clients.set(access.token, entry);
  };

  const invoke = async (method, args, context, releasing) => {
    // Releasing a grant only reduces privilege, so it is served until the
    // lifetime signal aborts
    if (refusing && !releasing) {
      throw codedError('EDETACHED', 'Storage service closing');
    }
    lifetime.throwIfAborted();
    const access = permissions.use(args?.token, context);
    let session = sessions.get(access.signal);
    if (!session) {
      session = combinedSignal(lifetime, access.signal);
      sessions.set(access.signal, session);
    }
    session.throwIfAborted();
    // The session signal outlives a call. The call signal also follows the
    // caller's cancel; releasing a grant is never skipped by a cancel
    const signal = releasing
      ? session
      : combinedSignal(session, context?.signal);
    signal.throwIfAborted();
    const result = await method(
      args ?? {},
      context,
      { ...access, signal: session },
      signal,
    );
    if (!releasing) signal.throwIfAborted();
    return result;
  };

  // Operational failures are returned with their status and a fixed message,
  // anything else is a generic failure whose cause stays on the server
  const route =
    (method, releasing = false) =>
    async (args, context) => {
      const signal = context?.signal;
      const task = invoke(method, args, context, releasing);
      active.add(task);
      try {
        return await task;
      } catch (error) {
        // A host can stop an active call during shutdown. Only its own
        // abort reason warrants a public 503, never an arbitrary exception.
        const shutdown =
          signal?.aborted && error === signal.reason && error?.code === 503;
        const code = shutdown ? 'EDETACHED' : error?.code;
        const status = REMOTE_STATUS[code];
        if (status === undefined) {
          throw codedError(500, 'Request failed', { cause: error });
        }
        return codedError(status, REMOTE_MESSAGE[code]);
      } finally {
        active.delete(task);
      }
    };

  // A check that a commit made stale is never dropped: the record stays
  // pending for the client and is checked again from the current state
  // until it is allowed (the client is woken and its pull reads
  // everything), denied or the client is gone. A check is stale only when
  // another commit landed during it, and every commit notifies, so passes
  // follow commits: one pass per notice, coalesced while one runs, and
  // ids still stale wait for the next commit. Waking on a stale check
  // would tell the client of a commit no single state of the store let it
  // read, when the filter read other records at different moments
  const isWatching = (entry) =>
    !lifetime.aborted && clients.get(entry.access.token) === entry;
  const settlePass = async (entry) => {
    const { client, access, pending } = entry;
    const internal = storage[SYNC_STORAGE];
    for (const id of [...pending]) {
      if (!isWatching(entry)) return;
      if (!pending.has(id)) continue;
      const snapshot = exportSnapshot(internal, id, null, access);
      const decision = await snapshot
        .then((shared) => snapshotDecision(internal, shared, access))
        .catch(() => 'denied');
      if (decision === 'stale') continue;
      pending.delete(id);
      if (decision === 'allowed') {
        pending.clear();
        wake(client);
        return;
      }
    }
  };
  const settle = async (entry) => {
    entry.settling = true;
    try {
      do {
        entry.dirty = false;
        await settlePass(entry);
      } while (entry.dirty && entry.pending.size > 0 && isWatching(entry));
    } finally {
      entry.settling = false;
    }
  };
  const schedule = (entry) => {
    if (entry.pending.size === 0) return;
    if (entry.settling) entry.dirty = true;
    else settle(entry).catch(() => {});
  };
  // The commit that made the check stale may have notified before the id
  // was pending, so adding it takes that commit's pass. A wake is a hint
  // and the client's next pull reads everything, so dropping the oldest
  // id past the cap only delays a wake and tells the client nothing
  const recheck = (entry, id) => {
    const { pending } = entry;
    pending.delete(id);
    pending.add(id);
    if (pending.size > MAX_PENDING_WAKES) {
      pending.delete(pending.values().next().value);
    }
    schedule(entry);
  };

  const notify = (event) => {
    // Every commit moves the store on: pending checks get their pass
    for (const entry of clients.values()) schedule(entry);
    if (
      event.sync === 'local' ||
      storage.entity(event.entity).sync === 'local'
    ) {
      return;
    }
    const internal = storage[SYNC_STORAGE];
    let snapshot = null;
    for (const entry of clients.values()) {
      const { client, access } = entry;
      if (access.needsData) {
        snapshot ??= exportSnapshot(internal, event.id, null, access);
        snapshot
          .then((shared) => snapshotDecision(internal, shared, access))
          .then((decision) => {
            if (decision === 'allowed') wake(client);
            if (decision === 'stale') recheck(entry, event.id);
          })
          .catch(() => {});
        continue;
      }
      if (access.permit('read', event)) wake(client);
    }
  };
  const notifyEditing = (event) => {
    if (storage.entity(event.entity).sync === 'local') return;
    const { id, entity, scope } = event;
    const resource = { id, entity, scope };
    for (const { client, access } of clients.values()) {
      wakeEditing(client, access, resource);
    }
  };
  const binary = storage.binary;
  const contractRoutes = {};
  if (typeof options.authorizeContract === 'function') {
    for (const name of ['invokeContract', 'contractEvidence']) {
      contractRoutes[name] = route(async (args, context, access, signal) => {
        const { envelope } = args;
        const tag = [unit, name, access.token];
        try {
          const request = await decodeMessage(
            access.cipher,
            [...tag, 'request'],
            envelope,
          );
          const result = await remoteContract(
            storage,
            name,
            request,
            options.authorizeContract,
            context,
            access,
            { immediate: storage[SYNC_STORAGE].immediate, signal },
          );
          signal.throwIfAborted();
          return encodeMessage(access.cipher, [...tag, 'reply'], result);
        } catch (error) {
          const code = REMOTE_STATUS[error.code] ? error.code : 'ECONTRACT';
          throw codedError(code, 'Contract request did not complete');
        }
      });
    }
  }
  const binaryRoutes = {
    release: route(
      (_args, _context, access) => permissions.revoke(access.token),
      true,
    ),
    manifest: route(async ({ reference }, context, access) => {
      const ref = binaryReference(reference);
      await access.binary('read', ref);
      return binary.manifest(ref);
    }),
    prepare: route(async (args, context, access, signal) => {
      const ref = binaryReference(args.reference);
      await access.binary('write', ref);
      const manifest = await binary.validateManifest(ref, args.manifest);
      const target = { ...ref, size: manifest.size };
      if (await binary.has(target, routeEntry(signal))) return [];
      const missing = async (draft) => missingRanges(await draft.progress());
      const settings = routeEntry(signal);
      return withTransfer(binary, target, manifest, missing, settings);
    }),
    readRanges: route(async (args, context, access, signal) => {
      const ref = binaryReference(args.reference);
      const authorize = binaryGrant(access, 'read', ref);
      await authorize();
      const reader = await binary.openSealed(ref, routeEntry(signal));
      try {
        const key = access.cipher;
        const plan = transferPlan(args.ranges, reader.manifest, key);
        const keyed = keyedSignal(storage, ref.namespace, signal);
        keyed.throwIfAborted();
        const stream = streamsOf(context).createStream(
          binaryIdentity(ref),
          plan.length,
          args.streamId,
        );
        const prefix = lanePrefix(unit, 'download', ref);
        const lane = { prefix, key, authorize, reader };
        await transfer(stream, plan, lane, keyed);
      } finally {
        await reader.close();
      }
    }),
    writeRanges: route(async (args, context, access, signal) => {
      const ref = binaryReference(args.reference);
      const authorize = binaryGrant(access, 'write', ref);
      await authorize();
      if (ref.size === undefined) throw invalidRanges();
      const readable = streamsOf(context).getStream(args.streamId);
      const receive = async (draft) => {
        const key = access.cipher;
        const { manifest } = draft;
        if (!manifest) throw invalidRanges();
        const plan = transferPlan(args.ranges, manifest, key);
        if (readable.size !== plan.length) {
          throw codedError('EPROTOCOL', 'Invalid transfer length');
        }
        const prefix = lanePrefix(unit, 'upload', ref);
        const lane = { prefix, key, authorize, draft };
        const keyed = keyedSignal(storage, ref.namespace, signal);
        await transfer(readable, plan, lane, keyed);
      };
      try {
        const settings = routeEntry(signal);
        return await withTransfer(binary, ref, undefined, receive, settings);
      } catch (error) {
        await stopStream(readable);
        throw error;
      }
    }),
    finish: route(async ({ reference }, context, access, signal) => {
      const ref = binaryReference(reference);
      await access.binary('write', ref);
      if (ref.size === undefined) throw invalidRanges();
      const publish = options.publishBinary;
      const verify =
        access.verifyBinary ??
        (publish && ((sealed, read) => publish(sealed, context, read)));
      const authorize = async (sealed, read) => {
        await access.binary('write', sealed);
        const allowed = verify ? await verify(sealed, read) : true;
        if (allowed !== true) throw accessDenied();
        await access.binary('write', sealed);
        return true;
      };
      const published = access.publishedBinary;
      if (await binary.has(ref, routeEntry(signal))) {
        const reader = await binary.openSealed(ref, routeEntry(signal));
        try {
          const sealed = { ...ref, size: reader.size };
          await authorize(sealed, (offset, length) =>
            reader.read(offset, length),
          );
          await published?.(sealed);
          return sealed;
        } finally {
          await reader.close();
        }
      }
      const seal = (draft) => draft.seal({ signal, authorize, published });
      return withTransfer(binary, ref, undefined, seal, routeEntry(signal));
    }),
  };
  const recordRoutes = {
    boundary: route(async (args, context, access) => {
      watch(clientOf(context), access);
      const internals = storage[SYNC_STORAGE];
      const cursor = await internals.journal.cursor();
      const showAnchor = access.permit('read', anchorResource());
      const anchor =
        showAnchor && storage.checkpoints
          ? await storage.checkpoints.latest()
          : null;
      const evidence =
        anchor && args?.since
          ? await storage.checkpoints.continuity(args.since, anchor)
          : [];
      return { replica: storage.replica, ...cursor, anchor, evidence };
    }),
    confirmed: route(({ id, revision }, context, access, signal) =>
      currentRead(storage, id, revision, { ...access, signal }),
    ),
    exportPage: route(async (args, context, access, signal) => {
      const { cursor, selection, limit, snapshots } = args;
      await acknowledgeCursor(storage, access, cursor, selection);
      const page = await exportPage(storage, cursor, {
        access: { ...access, signal },
        selection,
        limit,
        snapshots,
      });
      const tag = [unit, 'pull', access.token];
      const reply = await encodeMessage(access.cipher, tag, page);
      checkPage(page);
      return reply;
    }),
    revisionNodes: route(async ({ envelope }, context, access, signal) => {
      const { cipher, token } = access;
      const input = await decodeMessage(
        cipher,
        [unit, 'revision-request', token],
        envelope,
      );
      const { offer, cursor, known, floor } = input;
      const page = await readRevisionNodes(storage, offer, cursor, {
        access: { ...access, signal },
        known,
        floor,
      });
      const tag = [unit, 'revision-response', token];
      const reply = await encodeMessage(cipher, tag, page);
      checkPage(page);
      return reply;
    }),
    importPage: route(async ({ envelope }, context, access, signal) => {
      const message = await decodeMessage(
        access.cipher,
        [unit, 'push', access.token],
        envelope,
      );
      const internal = storage[SYNC_STORAGE];
      let progress = null;
      if (Array.isArray(message)) {
        await importPage(storage, message, { access, signal });
      } else {
        progress = await revisions.exchange(message, access);
      }
      const ack = await internal.observe(() => internal.journal.cursor());
      return encodeMessage(access.cipher, [unit, 'ack', access.token], {
        ack,
        progress,
      });
    }),
    anchor: route(async ({ commitment, evidence }, context, access, signal) => {
      const points = storage.checkpoints;
      if (!points) throw codedError('ENOANCHOR', 'Anchoring is off');
      access.assert('write', anchorResource());
      const issuer = await options.resolveCheckpointKey?.(commitment, context);
      if (!issuer?.publicKey || !isUuid(issuer.chain) || !issuer.signer) {
        throw accessDenied();
      }
      const accepted = await points.admit(commitment, {
        ...issuer,
        evidence,
        signal: access.signal,
      });
      let proof = await points.receipt(accepted.hash);
      if (!proof && accepted.period.end <= Date.now()) {
        access.signal.throwIfAborted();
        await storage.seal(Date.now(), routeEntry(signal));
        proof = await points.receipt(accepted.hash);
      }
      return { ...accepted, proof };
    }),
    // Advisory registrations (D11.5, D11.6): never a lock on any write
    editing: route(async ({ envelope }, context, access, signal) => {
      const tag = [unit, 'editing', access.token];
      const request = await decodeMessage(
        access.cipher,
        [...tag, 'request'],
        envelope,
      );
      signal.throwIfAborted();
      const registry = storage[SYNC_STORAGE].edits();
      const peer = editingPeer(storage, access);
      const reply = await editingRoute(registry, request, peer);
      signal.throwIfAborted();
      return encodeMessage(access.cipher, [...tag, 'reply'], reply);
    }),
  };
  const table = Object.assign(
    Object.create(null),
    binaryRoutes,
    contractRoutes,
    recordRoutes,
  );
  let removers = null;
  try {
    removers = registerRoutes(host, unit, entries, table);
  } catch (error) {
    // A group that the host kept is still callable and nobody can close it
    controller.abort(codedError('EDETACHED', 'Storage service closed'));
    throw error;
  }
  // Only the boundary route watches changes
  const watches = entries.some(([name]) => name === 'boundary');
  const isEditing = entries.some(([name]) => name === 'editing');
  const hearsEditing = watches && isEditing;
  if (watches) storage.on('change', notify);
  if (hearsEditing) storage.on('editing', notifyEditing);

  // Calls that are still active when the grace ends are cancelled, and the
  // closing waits for each of them: a write is never abandoned half done
  const shutdown = async (grace) => {
    refusing = true;
    if (grace > 0 && active.size > 0) await settleWithin(active, grace);
    controller.abort(codedError('EDETACHED', 'Storage service closed'));
    await Promise.allSettled(active);
    await revisions.clear();
    if (watches) storage.off('change', notify);
    if (hearsEditing) storage.off('editing', notifyEditing);
    for (const { access, forget } of clients.values()) {
      access.signal.removeEventListener('abort', forget);
    }
    clients.clear();
    const failures = [];
    for (const remove of removers) {
      try {
        remove();
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length > 0) throw failures[0];
  };

  return {
    unit,
    close({ grace = 0 } = {}) {
      if (closing) return closing;
      const isValid = Number.isFinite(grace) && grace >= 0;
      if (!isValid) return Promise.reject(new TypeError('Invalid grace'));
      closing = shutdown(grace);
      return closing;
    },
  };
};

// sync.js

const SYNC_FOLDER = 'sync';
// A transfer is bounded by its signal, not by a timer
const NO_TIMEOUT = { timeout: 0 };
const RELEASE_TIMEOUT = 2000;
// Failed cycles in a row a drain runs again for changes made meanwhile
const DRAIN_FAILURES = 8;
// Remote calls with an effect: a replaced owner dispatches none of them
const MUTATING_CALLS = new Set([
  'importPage',
  'editing',
  'anchor',
  'invokeContract',
  'prepare',
  'writeRanges',
  'finish',
]);

// Client role: a session over one Metacom connection

const peerFile = async (name) =>
  `${(await digest('gs:index:1', name)).slice(0, 40)}.json`;

class SyncSession {
  #storage = null;
  #connection = null;
  #remote = null;
  #options = null;
  #controller = new AbortController();
  #signal = null;
  #running = new Set();
  #cycleTask = null;
  #closed = null;
  #ownsGrant = false;
  #state = null;
  #file = '';
  #selection = null;
  #selects = null;
  #unit = SYNC_UNIT;
  #onLocal = null;
  #onRemote = null;
  #isUplink = false;
  #onEditing = null;
  #detachEdits = null;
  #onClose = null;
  #onClosed = null;
  #timer = null;
  #isDirty = false;
  #stale = null;
  status = 'attaching';
  reason = '';

  constructor(storage, connection, options, onClosed = null) {
    this.#storage = storage;
    this.#connection = connection;
    this.#options = options;
    this.#unit = options.unit ?? SYNC_UNIT;
    this.#onClosed = onClosed;
    this.#selection = checkSelection(options.selection ?? {});
    this.#selects = selectionMatcher(this.#selection);
    if (!options.access?.assert || !options.access.signal) throw accessDenied();
    if (
      options.verifyAnchor &&
      !options.compareAnchor &&
      !options.checkpointKey
    ) {
      throw new TypeError(
        'verifyAnchor requires compareAnchor or checkpointKey',
      );
    }
    this.#signal = AbortSignal.any([
      this.#controller.signal,
      options.access.signal,
      storage[SYNC_STORAGE].signal,
    ]);
    this.#signal.throwIfAborted();
  }

  get signal() {
    return this.#signal;
  }

  get #files() {
    return this.#storage[SYNC_STORAGE].files;
  }

  // The uplink's progress entry is named like its peer file
  get #uplinkKey() {
    return this.#file.slice(0, -'.json'.length);
  }

  // A replaced owner's grant may serve a newer session: never release it.
  // The lease is read, since an owner may not know of its successor yet;
  // when it cannot be read, the grant is kept
  async #mayRelease() {
    const owner = this.#files.owner;
    if (!owner) return true;
    if (owner.signal.reason?.code === 'ESTALE') return false;
    if (!owner.isCurrent) return true;
    return owner.isCurrent().catch(() => false);
  }

  // The signal must include this session's own signal
  // The remote ends the call when the signal aborts. Calls take the default
  // timeout unless options.timeout says otherwise
  async #call(method, params = {}, signal = this.signal, options = {}) {
    signal.throwIfAborted();
    if (MUTATING_CALLS.has(method)) this.#files.owner?.check();
    const { token } = this.#options;
    return this.#remote[method]({ ...params, token }, { signal, ...options });
  }

  async #loadState() {
    const name = this.#options.peer ?? this.#connection.url ?? 'uplink';
    this.#file = await peerFile([
      String(name),
      this.#selection,
      this.#options.policyId ?? null,
    ]);
    const files = this.#storage[SYNC_STORAGE].files;
    const stored = await readJsonState(files, SYNC_FOLDER, this.#file);
    this.#state = stored ?? {
      replica: '',
      pull: null,
      push: null,
      anchor: null,
    };
  }

  async #saveState(signal) {
    const files = this.#files;
    const state = this.#state;
    const save = () =>
      writeJsonState(files, SYNC_FOLDER, this.#file, state, { signal });
    await files.protect(save, { signal });
  }

  async #bindUnit() {
    const unit = this.#unit;
    this.signal.throwIfAborted();
    if (!this.#connection.api?.[unit]) {
      await untilAborted(this.#connection.load(unit), this.signal);
    }
    this.signal.throwIfAborted();
    this.#remote = this.#connection.api[unit];
    if (!this.#remote) {
      throw codedError('EPROTOCOL', `Remote has no ${unit} unit`);
    }
  }

  startBinary() {
    this.#watchConnection(() => {
      this.#controller.abort(codedError('EDETACHED', 'Connection closed'));
    });
    const start = async () => {
      await this.#bindUnit();
      this.signal.throwIfAborted();
      this.status = 'active';
    };
    return this.#track(start());
  }

  // A lost uplink suspends; a peer session passes its own loss policy
  start(lost = null) {
    this.#ownsGrant = true;
    this.#isUplink = lost === null;
    this.#watchConnection(lost ?? (() => this.#suspend('disconnected')));
    return this.#track(this.#start());
  }

  #watchConnection(onClose) {
    this.#onClose = onClose;
    this.#connection.on?.('close', onClose);
  }

  async #start() {
    await this.#bindUnit();
    await this.#loadState();
    const boundary = await this.#call('boundary', {
      since: this.#state.anchor ?? null,
    });
    const verdict = await this.#trust(boundary);
    this.signal.throwIfAborted();
    if (verdict !== 'ok') return this.#suspend(verdict);
    this.status = 'active';
    this.#listen();
    this.#attachEdits();
    if (this.#options.mode !== 'manual') await this.run();
    return this;
  }

  // The uplink carries this replica's edit registrations, one hop. What it
  // has not acknowledged is flushed at the start; a notification refreshes
  // the registrations of a record this replica edits
  #attachEdits() {
    const hasRoute = typeof this.#remote.editing === 'function';
    if (!this.#isUplink || !hasRoute) return;
    const internals = this.#storage[SYNC_STORAGE];
    const registry = internals.edits();
    const send = (request, options = {}) =>
      this.#editingCall(request, options.signal);
    this.#detachEdits = registry.attach(send);
    this.#onEditing = (event) => void this.#refreshEditing(event?.id);
    this.#remote.on?.('editing', this.#onEditing);
    const flush = registry.flush(this.signal).catch((error) => {
      if (!this.signal.aborted) internals.emit('error', error);
    });
    this.#track(flush);
  }

  // A route failure keeps its status; a lost session is ENOTFOUND, which
  // the registry answers with a new registration
  async #editingCall(request, signal) {
    const combined = combinedSignal(this.signal, signal);
    const { key, token } = this.#options;
    const tag = [this.#unit, 'editing', token];
    const envelope = await encodeMessage(key, [...tag, 'request'], request);
    const call = this.#call('editing', { envelope }, combined);
    const reply = await call.catch((error) => {
      if (error?.code !== REMOTE_STATUS.ENOTFOUND) throw error;
      throw codedError('ENOTFOUND', 'Edit session not found');
    });
    return decodeMessage(key, [...tag, 'reply'], reply);
  }

  async #refreshEditing(id) {
    const internals = this.#storage[SYNC_STORAGE];
    const registry = internals.edits();
    const target = isRecordId(id) ? registry.localTarget(id) : null;
    if (!target || this.status !== 'active') return;
    try {
      await this.#track(registry.refresh([id], this.signal));
      const registrations = registry.editing(id);
      internals.emit('editing', { ...target, registrations });
    } catch (error) {
      if (!this.signal.aborted) internals.emit('error', error);
    }
  }

  // Reconcile + manual recovery (plan 14.2): reset is not deletion
  async #trust(boundary) {
    if (
      !isUuid(boundary?.replica) ||
      !isUuid(boundary.epoch) ||
      !Number.isSafeInteger(boundary.seq) ||
      boundary.seq < 0
    ) {
      throw codedError('EPROTOCOL', 'Invalid remote boundary');
    }
    const verify = this.#options.verify;
    const isVerified = verify ? await verify(boundary) : true;
    if (isVerified !== true) return 'identity';
    const state = this.#state;
    // A restored copy can retain its replica and journal epoch. Include the
    // high-water mark from outbound acknowledgements for push-only sessions.
    const remote = state.remote ?? state.pull;
    const reset =
      state.replica &&
      (state.replica !== boundary.replica ||
        (remote?.epoch &&
          (remote.epoch !== boundary.epoch || remote.seq > boundary.seq)) ||
        (state.pull?.epoch === boundary.epoch &&
          state.pull.seq > boundary.seq));

    const compare =
      this.#options.compareAnchor ??
      (this.#options.checkpointKey
        ? (a, b, evidence) =>
            compareAnchor(a, b, {
              publicKey: this.#options.checkpointKey,
              evidence,
            })
        : null);
    // An anchor is kept only when later anchors can be compared with it
    if (boundary.anchor && !compare) return 'unverified';
    if (boundary.anchor && (!state.anchor || this.#options.verifyAnchor)) {
      const trusted = await this.#options.verifyAnchor?.(boundary.anchor);
      if (trusted !== true) return 'unverified';
    }
    if (state.anchor && boundary.anchor && compare) {
      const relation = await compare(
        state.anchor,
        boundary.anchor,
        boundary.evidence ?? [],
      );
      if (relation === 'conflict' || relation === 'rollback') {
        return 'integrity';
      }
      if (relation !== 'same' && relation !== 'extends') return 'unverified';
    }
    if (state.anchor && (!boundary.anchor || !compare)) return 'unverified';
    this.signal.throwIfAborted();
    if (reset) {
      if (!verify) return 'identity';
      if (this.#options.allowReset === false) return 'reset';
      state.pull = null;
      state.push = null;
      await this.#resetProgress();
      this.#storage[SYNC_STORAGE].emit('reset', { replica: boundary.replica });
    }
    const changed =
      state.replica !== boundary.replica ||
      state.anchor?.signature !== boundary.anchor?.signature;
    state.replica = boundary.replica;
    state.remote = { epoch: boundary.epoch, seq: boundary.seq };
    if (boundary.anchor) state.anchor = boundary.anchor;
    if (changed || reset) await this.#saveState(this.signal);
    return 'ok';
  }

  #suspend(reason) {
    if (this.status === 'suspended' || this.#closed) return this;
    this.status = 'suspended';
    this.reason = reason;
    this.#controller.abort(
      codedError('ESUSPENDED', `Synchronization ${reason}`),
    );
    return this;
  }

  #listen() {
    const interval = this.#options.interval ?? 0;
    this.#onLocal = (event) => {
      if (event.origin === 'remote' || event.sync === 'local') return;
      this.schedule();
    };
    this.#onRemote = () => this.schedule();
    if (this.#options.mode === 'manual') return;
    this.#storage.on('change', this.#onLocal);
    this.#remote.on?.('change', this.#onRemote);
    if (interval > 0) {
      this.#timer = setInterval(() => this.schedule(), interval);
    }
  }

  schedule() {
    if (this.status !== 'active') return;
    if (this.#cycleTask) {
      this.#isDirty = true;
      return;
    }
    this.run().catch((error) =>
      this.#storage[SYNC_STORAGE].emit?.('error', error),
    );
  }

  run() {
    if (this.#cycleTask) {
      this.#isDirty = true;
      return this.#cycleTask;
    }
    // The last dirty check and the release happen in one step. A change
    // during a failed cycle still gets a cycle: the failure is reported and
    // the drain goes on, up to DRAIN_FAILURES failures in a row
    const drain = async () => {
      let failures = 0;
      try {
        do {
          this.#isDirty = false;
          try {
            await this.#unlocked(() => this.#cycle());
            failures = 0;
          } catch (error) {
            const isActive = this.status === 'active';
            failures++;
            if (!this.#isDirty || !isActive || failures === DRAIN_FAILURES) {
              throw error;
            }
            this.#storage[SYNC_STORAGE].emit?.('error', error);
          }
        } while (this.#isDirty && this.status === 'active');
      } finally {
        this.#cycleTask = null;
      }
    };
    this.#cycleTask = this.#track(drain());
    return this.#cycleTask;
  }

  // A page that needs locked keys is not acknowledged: its cursor stays,
  // and the session waits for unlock, then starts the step again. It
  // repeats only when the key session changed
  async #unlocked(step) {
    const keys = this.#storage.keys;
    for (;;) {
      const session = keys.session;
      try {
        return await step();
      } catch (error) {
        if (error?.code !== 'ELOCKED') throw error;
        await keys.ready({ signal: this.signal });
        if (keys.session === session) throw error;
      }
    }
  }

  async #cycle() {
    this.signal.throwIfAborted();
    const boundary = await this.#call('boundary', {
      since: this.#state.anchor ?? null,
    });
    const verdict = await this.#trust(boundary);
    if (verdict !== 'ok') {
      this.#suspend(verdict);
      return;
    }
    const internals = this.#storage[SYNC_STORAGE];
    const { synced } = this.#state;
    const absence = internals.progress.absence;
    if (synced && Date.now() - synced > absence) this.#markStale('absence');
    const eviction = await internals.observe(internals.eviction);
    if (eviction !== (this.#state.eviction ?? 0)) this.#state.pull = null;
    this.#state.eviction = eviction;
    if (this.#options.direction !== 'push') await this.#pull();
    if (this.#options.direction !== 'pull') await this.#push();
    this.signal.throwIfAborted();
    this.#state.synced = Date.now();
    await this.#saveState(this.signal);
    await this.#recovered();
  }

  // A replica away longer than `absence`, or whose pull cursor fell behind
  // the remote journal, is stale (D11.4). It recovers by the normal cycle,
  // pull before push; `unsent` tells whether it holds changes the uplink
  // has not acknowledged
  #markStale(reason) {
    if (this.#stale) return;
    const internals = this.#storage[SYNC_STORAGE];
    const changed = new Set();
    const listener = (event) => {
      if (event.origin === 'remote') changed.add(event.id);
    };
    this.#storage.on('change', listener);
    this.#stale = { changed, listener };
    const pushed = internals.progress.entry(this.#uplinkKey)?.seq ?? 0;
    const unsent = internals.sequence() > pushed;
    const { replica, synced = null } = this.#state;
    internals.emit('stale', { replica, since: synced, reason, unsent });
  }

  #releaseStale() {
    const stale = this.#stale;
    if (stale) this.#storage.off('change', stale.listener);
    this.#stale = null;
    return stale;
  }

  // The completed recovery names the versioned records it changed that are
  // left with competing heads
  async #recovered() {
    const stale = this.#releaseStale();
    if (!stale) return;
    const internals = this.#storage[SYNC_STORAGE];
    const conflicts = [];
    for (const id of stale.changed) {
      const row = await internals.observe(() => internals.records.inspect(id));
      const meta = row?.meta;
      if (meta?.strategy === 'versioned' && meta.heads.length > 1) {
        conflicts.push(id);
      }
    }
    conflicts.sort();
    internals.emit('recovered', { replica: this.#state.replica, conflicts });
  }

  // Each push page the uplink acknowledged, up to a journal position, is
  // the uplink's progress: records past it are unsent and stay unsettled
  async #ackPush(cursor) {
    if (!isUuid(cursor?.epoch) || !Number.isSafeInteger(cursor.seq)) return;
    const internals = this.#storage[SYNC_STORAGE];
    const { replica } = this.#state;
    try {
      await internals.progress.ack(
        this.#uplinkKey,
        'uplink',
        replica,
        cursor.seq,
      );
    } catch (error) {
      internals.emit('error', error);
    }
  }

  // A remote reset or an approved recovery pushes everything again
  async #resetProgress() {
    const internals = this.#storage[SYNC_STORAGE];
    try {
      await internals.progress.reset(this.#uplinkKey);
    } catch (error) {
      internals.emit('error', error);
    }
  }

  async #pull() {
    const { key, token, access } = this.#options;
    const unit = this.#unit;
    const revisionNodes = async (offer, cursor, request) => {
      const envelope = await encodeMessage(
        key,
        [unit, 'revision-request', token],
        { offer, cursor, ...request },
      );
      const result = await this.#call('revisionNodes', { envelope });
      return decodeMessage(key, [unit, 'revision-response', token], result);
    };
    do {
      const presented = this.#state.pull;
      const encoded = await this.#call('exportPage', {
        cursor: presented,
        selection: this.#selection,
        snapshots: access.needsData,
      });
      const page = await decodeMessage(key, [unit, 'pull', token], encoded);
      // A journal position answered by an inventory scan is past the
      // remote journal's horizon
      const isPosition = isUuid(presented?.epoch);
      const isScan = Object.hasOwn(page.cursor ?? {}, 'continuation');
      if (isPosition && isScan) this.#markStale('horizon');
      // A stale replica's conflicts are marked as such (D11.4, D11.9)
      await importPage(this.#storage, page.records, {
        access,
        selection: this.#selection,
        signal: this.signal,
        revisionNodes,
        recovery: this.#stale !== null,
      });
      this.#state.pull = page.cursor;
      if (!page.more) return;
      await this.#saveState(this.signal);
    } while (!this.signal.aborted);
    this.signal.throwIfAborted();
  }

  // The page's key session is checked after the transport encryption,
  // which yields, so a lock during it sends nothing
  async #sendPage(message, check = () => {}) {
    const { key, token } = this.#options;
    const unit = this.#unit;
    const envelope = await encodeMessage(key, [unit, 'push', token], message);
    check();
    const response = await this.#call('importPage', { envelope });
    const { ack, progress } = await decodeMessage(
      key,
      [unit, 'ack', token],
      response,
    );
    const { remote } = this.#state;
    if (
      !Number.isSafeInteger(ack?.seq) ||
      ack.seq < remote.seq ||
      ack.epoch !== remote.epoch
    ) {
      throw codedError('EPROTOCOL', 'Remote publication boundary changed');
    }
    this.#state.remote = ack;
    return progress;
  }

  // False when the record changed after its offer: the push leaves it to
  // the next cycle, which exports the change
  async #pushRevisions(offer, access) {
    let progress = await this.#sendPage({ offer });
    const id = progress?.id;
    if (!isUuid(id)) {
      throw codedError('EPROTOCOL', 'Invalid revision import response');
    }
    let cursor = null;
    while (progress?.id === id && progress.more === true) {
      const { known, floor } = progress;
      const page = await readRevisionNodes(this.#storage, offer, cursor, {
        access,
        known,
        floor,
      }).catch((error) => {
        if (isStaleOffer(error)) return null;
        throw error;
      });
      if (page === null) return false;
      const { nodes, depth } = page;
      const more = page.cursor !== null;
      const nodesPage = { id, nodes, depth, more };
      progress = await this.#sendPage(nodesPage, () => checkPage(page));
      if (!more) break;
      cursor = page.cursor;
    }
    if (progress?.id === id && progress.more === false) return true;
    throw codedError('EPROTOCOL', 'Invalid revision import response');
  }

  async #push() {
    const { access } = this.#options;
    do {
      const page = await exportPage(this.#storage, this.#state.push, {
        access,
        selection: this.#selection,
      });
      let records = [];
      const check = () => checkPage(page);
      const send = (list) => this.#sendPage(list, check);
      for (const record of page.records) {
        if (record.kind === 'revisions') {
          if (records.length) await send(records);
          records = [];
          const isPushed = await this.#pushRevisions(record, access);
          if (!isPushed) this.#isDirty = true;
        } else {
          records.push(record);
        }
      }
      if (records.length) await send(records);
      this.#state.push = page.cursor;
      await this.#ackPush(page.cursor);
      if (!page.more) return;
      await this.#saveState(this.signal);
    } while (!this.signal.aborted);
    this.signal.throwIfAborted();
  }

  async confirmed(meta) {
    const { id, revision } = meta;
    if (!isRecordId(id) || !isDigest(revision) || !this.#selects(meta)) {
      return false;
    }
    const confirmed = await this.#call('confirmed', { id, revision });
    return confirmed === true;
  }

  // Close waits for every tracked task
  #track(task) {
    this.#running.add(task);
    return task.finally(() => this.#running.delete(task));
  }

  contract(method, request) {
    return this.#track(this.#contractCall(method, request));
  }

  async #contractCall(method, request) {
    if (this.status !== 'active') {
      throw codedError('EDETACHED', 'Inactive uplink');
    }
    if (typeof this.#remote?.[method] !== 'function') throw accessDenied();
    const { token, key, access } = this.#options;
    const unit = this.#unit;
    access.signal.throwIfAborted();
    const tag = [unit, method, token];
    const envelope = await encodeMessage(key, [...tag, 'request'], request);
    const result = await this.#call(method, { envelope });
    access.signal.throwIfAborted();
    return decodeMessage(key, [...tag, 'reply'], result);
  }

  anchor() {
    const issuer = this.#options.anchorIssuer;
    if (!issuer?.publicKey || !isUuid(issuer.chain) || !issuer.signer) {
      return Promise.reject(accessDenied());
    }
    this.#options.access.assert('read', anchorResource());
    return this.#track(this.#submitAnchor(issuer));
  }

  async #submitAnchor(issuer) {
    const storage = this.#storage;
    const points = storage.checkpoints;
    if (!points) throw codedError('ENOANCHOR', 'Anchoring is off');
    await storage.seal(Date.now(), { signal: this.signal });
    const peer = this.#options.peer ?? this.#connection.url;
    const publicBytes = await crypto.subtle.exportKey('spki', issuer.publicKey);
    const identity = [
      String(peer),
      issuer.chain,
      issuer.signer,
      cryptoBase64Url(publicBytes),
    ];
    const key = await digest('gs:anchor-delivery:1', identity);
    const folder = `${SYNC_FOLDER}/anchors/${key}`;
    const files = storage[SYNC_STORAGE].files;
    const { signal } = this;
    // Only this peer's delivery queue is locked while the RPC is in flight.
    // The pending commitment is written before the call, so a new owner's
    // retry sends the same one; its results are written in one boundary
    return files.lock(`anchor:${key}`, 'exclusive', async () => {
      signal.throwIfAborted();
      const text = await files.read(folder, 'delivery.json');
      const prior = text ? JSON.parse(text) : {};
      const commitment = await (prior.pending ?? points.next(prior.after));
      if (!commitment) return null;
      if (!prior.pending) {
        const pending = { ...prior, pending: commitment };
        await files.write(folder, 'delivery.json', canonical(pending), {
          signal,
        });
      }
      const evidence = prior.latest
        ? await points.continuity(prior.latest, commitment)
        : [];
      const result = await this.#call('anchor', { commitment, evidence });
      const hash = await hashCheckpoint(commitment);
      if (result?.accepted !== true || result.hash !== hash) {
        throw codedError('EPROTOCOL', 'Unexpected checkpoint acceptance');
      }
      if (result.proof === null) return result;
      const proof = result.proof;
      const top = proof?.steps?.at(-1)?.checkpoint;
      const resolve = (signer) =>
        signer === issuer.signer ? issuer.publicKey : null;
      const matches =
        top?.chain === issuer.chain && top.signer === issuer.signer;
      const included = matches
        ? await verifyReceipt(commitment, proof, top, resolve)
        : false;
      if (!included) {
        throw codedError('EPROTOCOL', 'Invalid checkpoint inclusion receipt');
      }
      const first = proof.steps[0].checkpoint;
      if (
        first.start !== result.period?.start ||
        first.end !== result.period?.end ||
        first.level !== result.period?.level
      ) {
        throw codedError('EPROTOCOL', 'Checkpoint receipt period mismatch');
      }
      const slot = `${first.level}-${first.start}.json`;
      const anchored = await hashCheckpoint(first);
      const deliver = async () => {
        const known = await files.read(`${folder}/roots`, slot);
        if (known && known !== anchored) {
          throw codedError('EPROTOCOL', 'Conflicting parent epoch');
        }
        signal.throwIfAborted();
        if (!known) {
          await files.write(`${folder}/roots`, slot, anchored, { signal });
        }
        await files.write(
          `${folder}/${hash.slice(0, 2)}`,
          `${hash}.json`,
          canonical({ commitment, proof }),
          { signal },
        );
        await files.write(
          folder,
          'delivery.json',
          canonical({ after: commitment.end, latest: commitment }),
          { signal },
        );
      };
      await files.protect(deliver, { signal });
      return result;
    });
  }

  download(reference, options) {
    return this.#track(this.#download(reference, options));
  }

  async #download(reference, options = {}) {
    this.signal.throwIfAborted();
    const ref = binaryReference(reference);
    const local = localBinaryRef(ref, options.destination);
    await this.#options.access.binary('write', local);
    const signal = combinedSignal(this.signal, options.signal);
    signal.throwIfAborted();
    const { files } = this.#storage[SYNC_STORAGE];
    const key = `sync:download:${local.namespace}:${binaryIdentity(local)}`;
    const download = () =>
      files.lock(
        key,
        'exclusive',
        () => this.#downloadInto(ref, local, options, signal),
        { signal },
      );
    return this.#unlocked(download);
  }

  // Runs inside the download lock, so a locked namespace fails at once and
  // #unlocked waits for unlock outside the lock
  async #downloadInto(ref, local, options, signal) {
    signal.throwIfAborted();
    const authorize = binaryGrant(this.#options.access, 'write', local);
    await authorize();
    const binary = this.#storage.binary;
    let reader;
    try {
      reader = await binary.openSealed(local, { signal, wait: false });
    } catch (error) {
      if (error.code !== 'ENOTFOUND') throw error;
    }
    if (reader) {
      try {
        const found = { ...local, size: reader.size };
        signal.throwIfAborted();
        await options.published?.(found);
        return found;
      } finally {
        await reader.close();
      }
    }
    const input = await this.#call('manifest', { reference: ref }, signal);
    const manifest = await binary.validateManifest(ref, input);
    await binary.validateManifest(local, manifest);
    const key = this.#options.key;
    const prefix = lanePrefix(this.#unit, 'download', ref);
    const download = async (draft) => {
      const ranges = missingRanges(await draft.progress());
      const keyed = keyedSignal(this.#storage, local.namespace, signal);
      if (ranges.length > 0) {
        const plan = transferPlan(ranges, manifest, key);
        keyed.throwIfAborted();
        const readable = this.#connection.createReadable();
        const lane = { prefix, key, authorize, draft };
        const request = (signal) => {
          const params = { reference: ref, ranges, streamId: readable.id };
          return this.#call('readRanges', params, signal, NO_TIMEOUT);
        };
        await transfer(readable, plan, lane, keyed, request);
      }
      const { published } = options;
      return draft.seal({ signal: keyed, authorize, published });
    };
    const { retainPartial } = options;
    return withTransfer(binary, local, manifest, download, {
      retainPartial,
      signal,
      wait: false,
    });
  }

  upload(reference, options) {
    const upload = () => this.#upload(reference, options);
    return this.#track(this.#unlocked(upload));
  }

  async #upload(reference, options = {}) {
    this.signal.throwIfAborted();
    const ref = binaryReference(reference);
    const binary = this.#storage.binary;
    const signal = combinedSignal(this.signal, options.signal);
    const local = localBinaryRef(ref, options.source);
    const authorize = binaryGrant(this.#options.access, 'read', local);
    await authorize();
    const reader = await binary.openSealed(local, { signal });
    const keyed = keyedSignal(this.#storage, local.namespace, signal);
    try {
      const { manifest } = reader;
      const remote = { ...ref, size: manifest.size };
      await binary.validateManifest(ref, manifest);
      signal.throwIfAborted();
      const prepare = { reference: remote, manifest };
      const ranges = await this.#call('prepare', prepare, signal);
      const key = this.#options.key;
      const plan = transferPlan(ranges, manifest, key);
      if (plan.length > 0) {
        signal.throwIfAborted();
        const prefix = lanePrefix(this.#unit, 'upload', ref);
        const stream = this.#connection.createStream(
          binaryIdentity(ref),
          plan.length,
        );
        const lane = { prefix, key, authorize, reader };
        const request = (signal) => {
          const params = { reference: remote, ranges, streamId: stream.id };
          return this.#call('writeRanges', params, signal, NO_TIMEOUT);
        };
        await transfer(stream, plan, lane, keyed, request);
      }
      const result = await this.#call('finish', { reference: remote }, signal);
      const sealed = binaryReference(result);
      if (
        sealed.namespace !== remote.namespace ||
        sealed.size !== remote.size ||
        binaryIdentity(sealed) !== binaryIdentity(remote)
      ) {
        throw codedError(
          'EPROTOCOL',
          'Published binary does not match reference',
        );
      }
      return sealed;
    } finally {
      await reader.close();
    }
  }

  // Event-based handoff: no callback of this session commits after close
  close() {
    if (!this.#closed) {
      this.#closed = Promise.resolve().then(() => this.#close());
      this.status = 'closing';
      this.#controller.abort(
        codedError('EDETACHED', 'Synchronization detached'),
      );
    }
    return this.#closed;
  }

  async #close() {
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = null;
    if (this.#onLocal) this.#storage.off('change', this.#onLocal);
    this.#releaseStale();
    if (this.#onRemote) this.#remote?.off?.('change', this.#onRemote);
    if (this.#onEditing) this.#remote?.off?.('editing', this.#onEditing);
    this.#detachEdits?.();
    if (this.#onClose) this.#connection.off?.('close', this.#onClose);
    const closing = Array.from(this.#running);
    const canRelease = this.#ownsGrant && this.#remote?.release;
    const isOwner = canRelease ? await this.#mayRelease() : false;
    if (isOwner && this.#connection.active) {
      const { token } = this.#options;
      const options = { timeout: RELEASE_TIMEOUT };
      closing.push(this.#remote.release({ token }, options));
    }
    await Promise.allSettled(closing);
    this.status = 'detached';
    this.#onClosed?.(this);
  }

  async recover(options = {}) {
    const reasons = ['identity', 'reset', 'unverified', 'integrity'];
    if (
      this.status !== 'suspended' ||
      !reasons.includes(this.reason) ||
      options.approve !== true
    ) {
      throw codedError('ETRUST', 'Recovery needs approval');
    }
    if (['unverified', 'integrity'].includes(this.reason)) {
      const verified = options.anchor
        ? await this.#options.verifyRecovery?.(this.#state.anchor, options)
        : false;
      if (verified !== true) {
        throw accessDenied();
      }
    }
    const lifetime = this.#storage[SYNC_STORAGE].signal;
    const signal = combinedSignal(this.#options.access.signal, lifetime);
    signal.throwIfAborted();
    if (this.status !== 'suspended' || this.#closed) {
      throw codedError('EDETACHED', 'Recovery session changed');
    }
    const previous = this.#state.anchor;
    this.#state.anchor = options.anchor ?? null;
    this.#state.remote = null;
    if (previous) {
      const history = this.#state.previousAnchors ?? [];
      this.#state.previousAnchors = history.concat(previous);
    }
    this.#state.pull = null;
    this.#state.push = null;
    if (options.replica) this.#state.replica = options.replica;
    await this.#track(this.#saveState(signal));
    await this.#resetProgress();
  }
}

class Synchronization {
  #storage = null;
  #session = null;
  #retiring = null;
  #peers = new Set();

  constructor(storage) {
    this.#storage = storage;
  }

  get state() {
    const session = this.#session;
    if (!session) return { status: 'detached', reason: '' };
    return { status: session.status, reason: session.reason };
  }

  // The acknowledged progress of known replicas, live or absent (D11.3)
  replicas() {
    const internal = this.#storage[SYNC_STORAGE];
    internal.assertOpen();
    return internal.progress.list();
  }

  // Drops a replica's entry: retention stops keeping history for it
  forget(key) {
    const internal = this.#storage[SYNC_STORAGE];
    internal.assertOpen();
    if (typeof key !== 'string') {
      return Promise.reject(new TypeError('Invalid replica key'));
    }
    return internal.progress.forget(key);
  }

  // The storage owner may have one uplink, including while it starts.
  async attach(connection, options = {}) {
    this.#storage[SYNC_STORAGE].assertOpen();
    if (this.#session || this.#retiring) {
      throw codedError('EATTACHED', 'Uplink already attached or closing');
    }
    const forget = (peer) => {
      if (this.#session === peer) this.#session = null;
    };
    const session = new SyncSession(this.#storage, connection, options, forget);
    this.#session = session;
    try {
      await session.start();
      if (session.status === 'closing' || session.status === 'detached') {
        throw codedError('EDETACHED', 'Synchronization detached');
      }
      return this.state;
    } catch (error) {
      await session.close();
      throw error;
    }
  }

  detach() {
    this.#retiring ??= Promise.resolve()
      .then(() => {
        const sessions = [this.#session, ...this.#peers];
        return Promise.all(sessions.map((session) => session?.close()));
      })
      .finally(() => {
        this.#peers.clear();
        this.#retiring = null;
      });
    return this.#retiring;
  }

  async switch(connection, options = {}) {
    await this.detach();
    return this.attach(connection, options);
  }

  sync() {
    if (!this.#session || this.#session.status !== 'active') {
      return Promise.reject(codedError('EDETACHED', 'No active uplink'));
    }
    return this.#session.run();
  }

  async recover(options = {}) {
    const session = this.#session;
    if (!session) throw codedError('EDETACHED', 'No uplink to recover');
    await session.recover(options);
  }

  // Direct authenticated peers are exchange transports, not extra uplinks.
  // A peer leaves the set when it closes; a lost connection closes it.
  // A peer suspended for trust stays until it is recovered or closed.
  async exchange(connection, options = {}) {
    this.#storage[SYNC_STORAGE].assertOpen();
    if (this.#retiring) {
      throw codedError('EDETACHED', 'Synchronization detached');
    }
    const forget = (peer) => this.#peers.delete(peer);
    const session = new SyncSession(this.#storage, connection, options, forget);
    this.#peers.add(session);
    try {
      await session.start(() => session.close());
    } catch (error) {
      await session.close();
      throw error;
    }
    if (connection.active === false) await session.close();
    return session;
  }

  exportPage(cursor, options) {
    return exportPage(this.#storage, cursor, options);
  }

  revisionNodes(offer, cursor, options) {
    return readRevisionNodes(this.#storage, offer, cursor, options);
  }

  importPage(records, options) {
    return importPage(this.#storage, records, options);
  }

  async confirmed(meta) {
    return this.#session?.status === 'active' && this.#session.confirmed(meta);
  }

  #uplink() {
    if (!this.#session) throw codedError('EDETACHED', 'No uplink');
    return this.#session;
  }

  async invokeContract(request) {
    return this.#uplink().contract('invokeContract', request);
  }

  async contractEvidence(request) {
    return this.#uplink().contract('contractEvidence', request);
  }

  async anchor() {
    return this.#uplink().anchor();
  }

  download(reference, options) {
    return this.#binary('download', reference, options);
  }

  upload(reference, options) {
    return this.#binary('upload', reference, options);
  }

  // An explicit connection gets a binary-only session of its own
  async #binary(method, reference, options) {
    if (!options?.connection) return this.#uplink()[method](reference, options);
    if (this.#retiring) {
      throw codedError('EDETACHED', 'Synchronization detached');
    }
    const session = new SyncSession(this.#storage, options.connection, options);
    this.#peers.add(session);
    try {
      await untilAborted(
        session.startBinary(),
        options.signal ?? session.signal,
      );
      return await session[method](reference, options);
    } finally {
      await session.close();
      this.#peers.delete(session);
    }
  }
}

// storage.js

// An edit on the frontier can settle a registration after a crash.
const isFrontierEdit = (edit) =>
  isPlainObject(edit) &&
  Object.keys(edit).length === 2 &&
  isUuid(edit.session) &&
  isSortedDigests(edit.base, 16);

// A staged write of record `id` whose application validation runs outside
// the records lock
class PendingValidation {
  constructor(id, validate, publish, isProtected) {
    this.id = id;
    this.validate = validate;
    this.publish = publish;
    this.isProtected = isProtected;
  }
}

const VALIDATION_ATTEMPTS = 8;
const RESTART_VALIDATION = Symbol('restart validation');

const DEFAULT_ROOT = 'gs';
const CHECKPOINT_KEY = 'audit-checkpoint';
const INTERRUPTED_READ = Symbol('interrupted read');
const RETAIN_LIMIT = 256;
const MAX_RETAIN = 4096;
const RECORD_SLOT = /^[0-9a-f]{64}$/;
// A base read before the session file is written may be compacted before
// it: the session is then opened again on the current heads
const EDIT_ATTEMPTS = 3;

// A retention failure names its record and keeps the cause's code
const retentionError = (id, cause) => {
  const message = `Retention skipped record ${id}`;
  const error = codedError(cause?.code, message, { cause });
  error.id = id;
  return error;
};

// The message of a corruption the operation meets, '' when it meets none
const corruption = async (operation) => {
  try {
    await operation();
    return '';
  } catch (error) {
    if (error?.code !== 'ECORRUPT') throw error;
    return error.message;
  }
};

const sameMembers = (list, set) =>
  list.length === set.size && list.every((item) => set.has(item));
const openFileSystems = new WeakSet();
const MUTATIONS = ['insert', 'set', 'update', 'delete', 'increment', 'swap'];

const storageClosed = () => codedError('ECLOSED', 'Storage is closed');

// A storage closed because its owner was replaced says so, so that clients
// reconnect instead of retrying
const closedBy = (reason) =>
  reason?.code === 'ESTALE'
    ? codedError('ESTALE', 'Storage owner changed. Reconnect before retrying.')
    : storageClosed();

const commandOf = (op, id, data, options) => ({ op, id, data, options });

// An unchanged record still commits to upgrade, add evidence or add a proof
const forcesCommit = (command, before) =>
  command.upgrade ||
  command.options.evidence ||
  (command.options.sign && !before?.meta.proof);

const queryMeta = (meta) => {
  const { id, entity, scope, strategy, schema, revision, deleted } = meta;
  return { id, entity, scope, strategy, schema, revision, deleted };
};

const markBinaryReferences = (value, namespace, marked) => {
  if (value === null || typeof value !== 'object') return;
  if (value.namespace === namespace) {
    const identity = binaryIdentity(value);
    if (identity !== null) marked.add(identity);
  }
  const fields = Object.values(value);
  for (let i = 0; i < fields.length; i++) {
    markBinaryReferences(fields[i], namespace, marked);
  }
};

// Heads of a versioned snapshot record: the versions no other one follows
const versionHeads = (nodes) => {
  const versions = [];
  for (const entry of nodes) {
    versions.push({ hash: entry[0], seen: entry[1].clock.seen });
  }
  return maximalVersions(versions)
    .map((version) => version.hash)
    .sort();
};

// Reads the versions of a record for a conflict: states, and the strict
// merge base of its sync policy, with the default replay limits
const conflictGraph = (entity, load) => {
  const isVersion = hasVersions(entity);
  return {
    state: (hash) => reconstruct(hash, load),
    base: (left, right) =>
      isVersion
        ? versionMergeBase(left, right, load)
        : findMergeBase(left, right, load),
  };
};

const nextVersionHeads = async (heads, created, load) => {
  const nodes = [[created.hash, created.node]];
  for (const hash of heads) nodes.push([hash, await load(hash)]);
  return versionHeads(nodes);
};

const changedKeys = (before, after) => {
  const keys = new Set(Object.keys(before ?? {}));
  const next = Object.keys(after ?? {});
  for (let i = 0; i < next.length; i++) keys.add(next[i]);
  return keys;
};

// Only `delete` removes a record: every other write carries an object
const DATA_OPS = ['insert', 'set', 'update', 'swap'];

const checkCommandData = ({ op, data }) => {
  if (!DATA_OPS.includes(op)) return;
  const fields = op === 'swap' ? data?.changes : data;
  if (!isPlainObject(fields)) {
    throw schemaError('Record data must be an object');
  }
};

const matchesExpected = (data, expected) => {
  const keys = Object.keys(expected);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    const path = key.split('.');
    if (!sameJson(readField(data, path), expected[key])) return false;
  }
  return true;
};

// Members of the `FileSystem` contract: a custom file system without one
// fails at open, not at the first operation that needs it
const FILE_METHODS = [
  'estimate',
  'read',
  'write',
  'remove',
  'move',
  'list',
  'measure',
  'readFolder',
  'lock',
  'tryLock',
  'protect',
  'close',
];
const BINARY_METHODS = [
  'read',
  'write',
  'open',
  'size',
  'truncate',
  'remove',
  'bodies',
];

const checkFiles = (files) => {
  const isObject = (value) => typeof value === 'object' && value !== null;
  if (!isObject(files) || !isObject(files.binary)) {
    throw new TypeError('Invalid file system');
  }
  for (const name of FILE_METHODS) {
    if (typeof files[name] !== 'function') {
      throw new TypeError(`File system lacks ${name}()`);
    }
  }
  for (const name of BINARY_METHODS) {
    if (typeof files.binary[name] !== 'function') {
      throw new TypeError(`File system lacks binary.${name}()`);
    }
  }
  return files;
};

const openStorageFiles = (options) => {
  if (options.files) return checkFiles(options.files);
  if (options.memory === true) return createMemoryFiles();
  const location = options.path ?? DEFAULT_ROOT;
  if (typeof location !== 'string' || location.length === 0) {
    throw new TypeError('Persistent storage needs a path');
  }
  return openFiles(location, options);
};

const matchesOptions = (meta, options) =>
  (options.entity === undefined || options.entity === meta.entity) &&
  (options.scope === undefined || options.scope === meta.scope) &&
  (options.revision === undefined || options.revision === meta.revision);

const matchesTarget = (meta, entity, command) => {
  const { entity: name, scope, revision } = command.options;
  if (meta && name !== undefined && name !== meta.entity) {
    throw codedError('EENTITY', `Record ${meta.id} is another entity`);
  }
  if (meta && scope !== undefined && scope !== meta.scope) {
    throw codedError('ESCOPE', 'Record scope conflicts');
  }
  if (meta && meta.schema !== entity.version && !command.upgrade) {
    throw schemaError('Explicit schema upgrade required');
  }
  if (revision === undefined) return true;
  if (revision === null) return !meta || meta.deleted;
  return meta?.revision === revision;
};

const mutableChanges = (command, current) => {
  const { op, data } = command;
  if (op === 'increment') return { [data.field]: undefined };
  if (op === 'swap') return data.changes;
  if (op === 'update') return data;
  if (op !== 'set' && op !== 'insert') return {};
  const result = {};
  const keys = changedKeys(current, data);
  for (const key of keys) result[key] = data[key];
  return result;
};

// A declared kind wins; an undeclared field keeps the kind it already has
const fieldKind = (entity, state, field, fallback) => {
  const declared = entity.fields.get(field)?.crdt;
  if (declared) return declared;
  const path = ['fields'].concat(field.split('.'));
  return kindOf(crdtNodeAt(state, path)) ?? fallback;
};

const fieldsDelta = (command, entity, state, current, stamp) => {
  if (command.op === 'increment') {
    const { field, amount } = command.data;
    const path = ['fields'].concat(field.split('.'));
    const kind = fieldKind(entity, state, field, 'counter');
    if (kind === 'g-counter' && amount < 0) {
      throw new RangeError('Grow-only counter cannot decrease');
    }
    if (kind === 'lww') {
      const value = readField(current ?? {}, field.split('.'));
      if (!Number.isSafeInteger(value)) {
        throw schemaError(`Field ${field} is not an integer`);
      }
      return change(state, path, kind, value + amount, stamp);
    }
    return increment(state, path, amount, stamp);
  }
  // change() rejects non-JSON with a TypeError and copies what it keeps
  const changes = mutableChanges(command, current);
  let delta = {};
  const keys = Object.keys(changes);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    const kind = fieldKind(entity, state, key, 'lww');
    const part = change(state, ['fields', key], kind, changes[key], stamp);
    delta = merge(delta, part);
  }
  return delta;
};

// A deletion retires every creation it is later than, fields it never saw
// included; a creation starts empty and competes with deletions by stamp;
// an edit lands in the creations it saw
const mutableDelta = (command, entity, state, current, stamp) => {
  if (command.op === 'delete') return deleteMutable(stamp);
  if (current !== null) {
    return fieldsDelta(command, entity, state, current, stamp);
  }
  const created = fieldsDelta(command, entity, {}, null, stamp);
  return createMutable(created.fields ?? {}, stamp);
};

const projectionDelta = (previous, data) => {
  if (data === null) return null;
  const delta = {};
  const keys = changedKeys(previous, data);
  for (const key of keys) {
    const after = data[key];
    if (!sameJson(previous?.[key], after)) delta[key] = after ?? null;
  }
  return copyJson(delta);
};

// Persisted indexes dominate when present: memory ones add only their rows
const mergeIndexUsage = (found) => {
  const merged = { files: 0, estimated: true, ...found[0] };
  for (const item of found.slice(1)) {
    merged.entries += item.entries;
    if (merged.logical !== null) merged.logical += item.logical;
  }
  return merged;
};

class Storage {
  #files = null;
  #records = null;
  #publication = null;
  #progress = null;
  #entities = null;
  #indexes = null;
  #privateIndexes = new Map();
  #chain = null;
  #auditReader = null;
  #checkpoints = null;
  #binary = null;
  #keys = null;
  #signer = null;
  #checkpointSigner = null;
  #auth = null;
  #sync = null;
  #internals = null;
  #schema = null;
  #history = 0;
  #opening = null;
  #ownsFiles = false;
  #closing = null;
  #lifetime = new AbortController();
  #owner = null;
  #onOwnerEnd = null;
  #admitted = new Set();
  #listeners = new Map();
  #subscriptions = new Map();
  #views = new Map();
  #collectedViews = new FinalizationRegistry((id) => {
    if (!this.#views.get(id)?.deref()) this.#views.delete(id);
  });
  #validate = null;
  #resolvers = null;
  #policies = new Map();
  #edits = null;
  #annotations = null;
  #options = null;
  // Record reads for queries and index builds. Callers hold the record lock;
  // a scan given `observe` takes it for each batch instead.
  #source = {
    generation: () => this.#publication.sequence,
    getMany: (ids) => Promise.all(ids.map((id) => this.#queryRead(id))),
    scan: (filter, observe) => this.#scanRecords(filter, observe),
  };

  constructor(files, options) {
    this.#files = files;
    this.#owner = files.owner ?? null;
    this.#options = options;
    this.#schema = options.schema ?? null;
    this.#validate = options.validate ?? null;
    const reserved = Object.getOwnPropertyNames(Storage.prototype);
    this.#entities = normalizeSchema(this.#schema, reserved);
    // Unattended conflict policies, with resolvers that are local code
    this.#resolvers = new ConflictResolvers(options.resolvers ?? {});
    for (const entity of this.#entities.values()) {
      const policy = conflictPolicyOf(entity, this.#resolvers);
      if (policy !== null) this.#policies.set(entity.name, policy);
    }
    this.#keys = new KeyStore(files, {
      unlockKey: options.unlockKey,
      validateUnlock: options.validateUnlock,
    });
    // One signer per storage: a key store signer resolves its version once
    this.#signer = keySigner(options.signer ?? null, this.#keys);
    const { resolveSigner } = options;
    this.#auth = { resolveSigner, signer: this.#signer };
    this.#records = new RecordFiles(files, {
      ...options,
      keys: this.#keys,
      entities: this.#entities,
      verifyRecord: (envelope) => this.#verifyProof(envelope),
      verifyAudit: (id, envelope) => this.#verifyAudit(id, envelope),
    });
    this.#publication = new Publication(files, this.#records, options, {
      chain: (required) => (required ? this.#ensureChain() : this.#chain),
      verifyAudit: (id, envelope) => this.#verifyAudit(id, envelope),
      report: (error) => this.#emit('error', error),
    });
    this.#annotations = new ConflictAnnotations(files, {
      onError: (error) => this.#emit('error', error),
    });
    const absence = checkAbsence(options.absence);
    this.#progress = new ReplicaProgress(files, absence);
    const all = normalizeIndexes(this.#entities);
    const source = this.#source;
    const definitions = [];
    for (const [name, group] of Map.groupBy(all, (item) => item.entity)) {
      // Keys of encrypted values stay in memory
      if (this.entity(name).encrypt) {
        const indexes = new IndexSet(group, new MemoryIndex(), source);
        this.#privateIndexes.set(name, indexes);
      } else {
        definitions.push(...group);
      }
    }
    const hasIdb = files.indexedDB && typeof indexedDB !== 'undefined';
    const protect = (task) => files.protect(task);
    const backend = hasIdb
      ? new IdbIndex(definitions, files.root, protect)
      : new MemoryIndex();
    this.#indexes = new IndexSet(definitions, backend, source);
    this.#binary = new BinaryStore(files, {
      ...options.binary,
      keys: this.#keys,
    });
    // A lock drops protected plaintext at once and again after its drain;
    // the hooks only reset memory: they never lock, wait or take a lock
    const forget = () => this.#forgetProtected();
    keyAccess(this.#keys).watch({ lock: forget, wipe: forget });
  }

  // Private indexes start unbuilt on new memory, so an index build that
  // is still running fills a table nobody reads; record views of
  // encrypted entities drop their data, emit `locked` and are disposed
  #forgetProtected() {
    for (const indexes of this.#privateIndexes.values()) {
      indexes.invalidate();
      indexes.backend = new MemoryIndex();
    }
    const views = [];
    for (const reference of this.#views.values()) {
      const view = reference.deref();
      if (view && this.#entities.get(view.entity)?.encrypt) views.push(view);
    }
    for (let i = 0; i < views.length; i++) views[i][LOCK_VIEW]();
  }

  // Protected data reaches watchers only in the session that produced it
  #isCurrent(session, entityName) {
    if (!this.#entities.get(entityName)?.encrypt) return true;
    const keys = this.#keys;
    return keys.session === session && !session.signal.aborted;
  }

  open() {
    if (this.#closing) return Promise.reject(this.#closedError());
    if (this.#opening) return this.#opening;
    const files = this.#files;
    if (openFileSystems.has(files)) {
      return Promise.reject(codedError('EBUSY', 'Storage is already open'));
    }
    const ownerSignal = this.#owner?.signal;
    if (ownerSignal?.aborted) {
      return Promise.reject(closedBy(ownerSignal.reason));
    }
    openFileSystems.add(files);
    this.#ownsFiles = true;
    // The storage lives as long as its owner: replacement or close ends it.
    // A failed close stays on the promise close() returns
    if (ownerSignal) {
      // A replaced owner drops its keys at once
      this.#onOwnerEnd = () => {
        keyAccess(this.#keys).close();
        this.#shutdown(ownerSignal.reason).catch(() => {});
      };
      ownerSignal.addEventListener('abort', this.#onOwnerEnd, { once: true });
    }
    // Key store recovery settles an interrupted re-protection before any
    // record is read, outside every boundary and lock
    const keys = keyAccess(this.#keys);
    this.#opening = keys
      .recover()
      .then(() => this.#files.lock('records', 'exclusive', () => this.#open()))
      .catch(async (error) => {
        await this.#closeFiles().catch(() => {});
        throw error;
      });
    return this.#opening;
  }

  // Each recovery or metadata step is its own protected boundary: a new
  // owner between two of them finds what a crash there would leave
  async #open() {
    const files = this.#files;
    await files.protect(() => this.#publication.openMeta());
    this.#indexes.backend.replica = this.#publication.replica;
    if (await this.#opensChain()) await this.#ensureChain();
    await this.#checkpoints?.requireTail();
    const { edit, swept } = await this.#publication.open();
    const problems = await this.#progress.load();
    problems.push(...swept);
    this.#edits = new EditRegistry(files, {
      replica: this.#publication.replica,
      changed: (target) => this.#editingChanged(target),
      onError: (error) => this.#emit('error', error),
    });
    const damaged = await files.protect(() => this.#edits.load());
    problems.push(...damaged);
    await this.#settleEdit(edit, problems);
    await this.#indexes.adopt();
    this.#createCollections();
    // Reported once the caller can listen: damaged progress opens anyway
    if (problems.length > 0) this.#reportLater(problems);
    return this;
  }

  // System entities open the chain lazily, on their first audited write
  async #needsChain() {
    if (this.#options.audit === true) return true;
    for (const entity of this.#entities.values()) {
      const isSystem = SYSTEM_ENTITIES.includes(entity.name);
      if (entity.isAudited && !isSystem) return true;
    }
    return chainExists(this.#files);
  }

  // A new chain of a key store signer starts at the first audited write:
  // its genesis block needs the private key, which opening never waits for
  async #opensChain() {
    const isNeeded = await this.#needsChain();
    if (!isNeeded) return false;
    if (!this.#signer?.isStored) return true;
    return chainExists(this.#files);
  }

  // Opening needs only public keys: signers use their private keys for
  // each signature
  async #ensureChain() {
    if (this.#chain) return this.#chain;
    const keyStore = this.#keys;
    const signer = this.#signer;
    const files = this.#files;
    const chain = await openChain({ files, signer, keyStore });
    const checkpointSigner =
      keySigner(this.#options.checkpointSigner ?? null, keyStore) ??
      signer ??
      keySigner({ keyId: CHECKPOINT_KEY }, keyStore);
    this.#checkpointSigner = checkpointSigner;
    const options = {
      ...this.#options.checkpoints,
      signer: checkpointSigner,
      keyStore,
      retention: this.#options.retention,
      retainBlock: async (hash, data, isRecord) => {
        if (hash === this.#publication.block) return true;
        if (data?.type === 'invocation' || data?.evidence) return true;
        if (!isRecord) return false;
        const latest = await chain.latestRecord(data.id);
        return latest?.hash === hash && latest.checksum !== null;
      },
    };
    this.#checkpoints = new Checkpoints(files, chain, options);
    this.#chain = chain;
    this.#auditReader = Object.freeze({
      id: chain.id,
      head: () => this.#observe(() => chain.head()),
      readBlock: (hash) => this.#observe(() => chain.readBlock(hash)),
      validate: (settings) => this.validate(settings),
    });
    return chain;
  }

  // A crash, or an interruption, between a committed write and its session
  // file leaves the session on its previous base, an ancestor of the head
  // it wrote: the next write would conflict with its own previous one. The
  // frontier names the session and its new base; a failure is reported
  // The field is advisory: one that is malformed, or names nodes the
  // record does not hold, is ignored and reported
  async #settleEdit(found, problems = null) {
    if (!found || !this.#edits) return;
    const { id, edit } = found;
    try {
      if (!isFrontierEdit(edit)) {
        throw codedError('ECORRUPT', 'Invalid edit in publication frontier');
      }
      // Only the heads the last write left: an older stored node would move
      // a session behind what the record already shows
      const heads = (await this.#records.inspect(id))?.meta.heads ?? [];
      const isCurrent =
        edit.base.length > 0 && edit.base.every((hash) => heads.includes(hash));
      if (!isCurrent) {
        throw codedError('ECORRUPT', 'Frontier edit base is not the heads');
      }
      await this.#edits.settle(edit.session, id, edit.base);
    } catch (error) {
      if (problems) problems.push(error);
      else this.#emit('error', error);
    }
  }

  async #resumeInterrupted() {
    const publication = this.#publication;
    const { meta: missed } = publication.interrupted;
    const { record, edit } = await publication.reload();
    await this.#settleEdit(edit);
    // Recover may set the sequence before a journal repair fails. Keep the
    // intended sequence and eviction metadata through retries.
    const committed = publication.sequence === missed.seq;
    const meta = record?.meta ?? missed;
    let data = null;
    // Recovery holds no key: an encrypted record's private index is built
    // again on its next use, and its watchers learn of the commit as meta
    const isSealed = Boolean(record) && !Object.hasOwn(record, 'state');
    const session = this.#keys.session;
    if (committed) {
      const { entity } = meta;
      if (isSealed) {
        this.#privateIndexes.get(entity)?.invalidate();
      } else if (record && !meta.deleted && !isConflicted(meta)) {
        data = await this.#materialize(record);
      }
      await this.#files.protect(() => this.#applyIndexes(meta, data, session));
    }
    publication.interrupted = null;
    if (committed) {
      const isMetaOnly = isSealed || !this.#isCurrent(session, meta.entity);
      this.#notify(meta, null, data, 'recovery', isMetaOnly);
      this.#emit('recover', { generation: publication.sequence });
    }
  }

  #createCollections() {
    for (const name of this.#entities.keys()) {
      if (name === 'contract') continue;
      if (name in this) continue;
      Object.defineProperty(this, name, {
        value: new Collection(this, name),
        enumerable: true,
      });
    }
  }

  get replica() {
    return this.#publication.replica;
  }

  get schema() {
    return this.#schema;
  }

  get binary() {
    this.#assertOpen();
    return this.#binary;
  }

  get keys() {
    this.#assertOpen();
    return this.#keys;
  }

  get chain() {
    return this.#auditReader;
  }

  get checkpoints() {
    return this.#checkpoints;
  }

  get sync() {
    this.#assertOpen();
    return (this.#sync ??= new Synchronization(this));
  }

  #assertOpen() {
    if (!this.#ownsFiles || this.#closing) throw this.#closedError();
  }

  #closedError() {
    return closedBy(this.#lifetime.signal.reason);
  }

  get generation() {
    return this.#publication.sequence;
  }

  collection(name) {
    if (!this.#entities.has(name)) throw schemaError(`Unknown entity ${name}`);
    return new Collection(this, name);
  }

  referenceFields(name) {
    return this.entity(name).references.slice();
  }

  entity(name) {
    const entity = this.#entities.get(name);
    if (!entity) throw schemaError(`Unknown entity ${name}`);
    return entity;
  }

  #run(command) {
    const run = () => this.#writeValidated(() => this.#apply(command));
    return this.#entry(command.options.signal, run);
  }

  // Entries of protected data wait for unlock holding nothing, then start
  // again. ELOCKED repeats an entry only when the key session changed: one
  // that the session outlived is thrown, as is a failure of a batch that
  // committed a part
  async #entry(signal, attempt) {
    const keys = this.#keys;
    const lifetime = this.#lifetime.signal;
    const wait = signal ? AbortSignal.any([signal, lifetime]) : lifetime;
    for (;;) {
      const session = keys.session;
      try {
        return await attempt(session);
      } catch (error) {
        if (error?.code !== 'ELOCKED' || error.completed?.length) throw error;
        await keys.ready({ signal: wait });
        if (keys.session === session) throw error;
      }
    }
  }

  // Protected values read in a session that ended are not returned
  #checkSession(session) {
    const keys = this.#keys;
    if (keys.session !== session || session.signal.aborted) {
      throw lockedError();
    }
  }

  // Serialize writes and exclude readers during publication.
  async #write(operation) {
    this.#assertOpen();
    const failedAtEntry = this.#publication.failure;
    const write = this.#files.lock('records', 'exclusive', async () => {
      const failure = this.#publication.failure;
      if (failure) {
        if (failure !== failedAtEntry) throw failure;
        await this.#resumeInterrupted();
      }
      return operation();
    });
    return this.#admit(write);
  }

  // Record operations admitted before close, which waits for them
  #admit(pending) {
    this.#admitted.add(pending);
    const settle = () => this.#admitted.delete(pending);
    pending.then(settle, settle);
    return pending;
  }

  // Validators are functions of their arguments, so a staged write depends
  // only on its own record: it publishes when that record has the same
  // commit sequence, no node of it was removed and nothing was evicted
  // meanwhile. Otherwise it starts again from the current state, up to
  // VALIDATION_ATTEMPTS. Commits of other records never restart it.
  // `recheck` runs again in the publication lock for what the operation
  // fenced besides its record: a contract's inputs
  async #writeValidated(operation, finish = (value) => value, recheck = null) {
    for (let attempt = 1; ; attempt++) {
      let fence;
      let session;
      const result = await this.#write(async () => {
        session = this.#keys.session;
        const value = await operation();
        if (!(value instanceof PendingValidation)) return finish(value);
        fence = await this.#watchFence(value.id);
        return value;
      });
      if (!(result instanceof PendingValidation)) return result;
      const { id } = result;
      try {
        await result.validate();
        const published = await this.#write(async () => {
          const current = await this.#records.position(id);
          if (fence !== current) {
            if (attempt < VALIDATION_ATTEMPTS) return RESTART_VALIDATION;
            throw conflictError(
              'Storage changed during application validation',
            );
          }
          if (recheck) await recheck();
          if (result.isProtected) this.#checkSession(session);
          return finish(await result.publish());
        });
        if (published !== RESTART_VALIDATION) return published;
      } finally {
        this.#records.unwatch(id);
      }
    }
  }

  async #watchFence(id) {
    this.#records.watch(id);
    try {
      return await this.#records.position(id);
    } catch (error) {
      this.#records.unwatch(id);
      throw error;
    }
  }

  async #observe(operation) {
    this.#assertOpen();
    const read = this.#files.lock('records', 'shared', () =>
      this.#publication.failure ? INTERRUPTED_READ : operation(),
    );
    const result = await this.#admit(read);
    return result === INTERRUPTED_READ ? this.#write(operation) : result;
  }

  #stamp(state) {
    const time = this.#publication.tick(latestTime(state));
    return { time, replica: this.#publication.replica };
  }

  async #snapshot(envelope, revision) {
    const { meta } = envelope;
    if (meta.deleted && revision === undefined) return null;
    if (
      revision !== undefined &&
      meta.strategy !== 'versioned' &&
      meta.revision !== revision
    ) {
      return null;
    }
    let schema = meta.schema;
    let load;
    if (revision !== undefined && meta.strategy === 'versioned') {
      // Share node reads across ancestry, schema lookup and reconstruction.
      load = memoLoad((hash) => this.#records.readNode(meta.id, hash, meta));
      if (!meta.heads.includes(revision)) {
        const reachable = await this.#records.reaches(meta, [revision], load);
        if (!reachable) return null;
      }
      schema = (await load(revision))?.schema ?? schema;
    }
    const data = await this.#materialize(envelope, revision, load);
    if (data === null) return null;
    const { id, entity, scope, strategy, heads } = meta;
    const current = revision ?? meta.revision;
    return {
      id,
      entity,
      scope,
      strategy,
      schema,
      revision: current,
      heads: heads.slice(),
      data: copyJson(data),
    };
  }

  async #materialize(envelope, revision, load = undefined) {
    const { meta, state } = envelope;
    const entity = this.entity(meta.entity);
    if (entity.strategy !== meta.strategy || meta.schema > entity.version) {
      throw schemaError('Incompatible stored schema');
    }
    if (meta.strategy === 'immutable') return state;
    if (meta.strategy === 'mutable') {
      return mutableData(state);
    }
    const heads = meta.heads;
    if (revision === undefined && isConflicted(meta)) {
      throw codedError('ECONFLICT', `Record ${meta.id} has competing heads`);
    }
    const read =
      load ?? ((hash) => this.#records.readNode(meta.id, hash, meta));
    const rebuild = async (hash) => {
      const value = await reconstruct(hash, read);
      return value?.present ? value.value : null;
    };
    if (revision !== undefined) return rebuild(revision);
    return this.#records.headValue(envelope, () => rebuild(heads[0]));
  }

  #read(id, select, signal = undefined) {
    const read = (session) => this.#readIn(session, id, select);
    return this.#entry(signal, read);
  }

  #readIn(session, id, select) {
    return this.#observe(async () => {
      const row = await this.#records.read(id);
      const value = await select(row);
      if (row?.meta.encrypted) this.#checkSession(session);
      return value;
    });
  }

  // Reads and writes for storage routes: they fail with ELOCKED at once
  // instead of waiting for unlock
  #immediate() {
    const now = (id, select) => this.#readIn(this.#keys.session, id, select);
    return Object.freeze({
      readRecord: (id, options = {}) =>
        now(id, (row) => row && this.#snapshot(row, options.revision)),
      metadata: (id) => now(id, (row) => (row ? copyJson(row.meta) : null)),
      commitResult: (request) => this.#commitResult(request),
      audit: (data) => this.#auditNow(data),
    });
  }

  readRecord(id, options = {}) {
    return this.#read(
      id,
      (row) => row && this.#snapshot(row, options.revision),
      options.signal,
    );
  }

  [READ_ENTITY_SNAPSHOT](id, entity, signal) {
    return this.#read(
      id,
      (row) => (row?.meta.entity === entity ? this.#snapshot(row) : null),
      signal,
    );
  }

  async get(id, options = {}) {
    const snapshot = await this.readRecord(id, options);
    return snapshot ? snapshot.data : null;
  }

  has(id, options = {}) {
    const select = (row) => row !== null && !row.meta.deleted;
    return this.#read(id, select, options.signal);
  }

  metadata(id, options = {}) {
    const select = (row) => (row ? copyJson(row.meta) : null);
    return this.#read(id, select, options.signal);
  }

  heads(id, options = {}) {
    const select = (row) => (row ? row.meta.heads.slice() : []);
    return this.#read(id, select, options.signal);
  }

  insert(data, options = {}) {
    const id = options.id ?? createUuid();
    if (!isRecordId(id)) {
      return Promise.reject(new TypeError('Invalid record id'));
    }
    const command = commandOf('insert', id, data, options);
    return this.#run(command).then((revision) => {
      if (revision === false) {
        throw codedError('ESTALE', 'Record changed before insert');
      }
      return id;
    });
  }

  set(id, data, options = {}) {
    const command = commandOf('set', id, data, options);
    return this.#run(command);
  }

  update(id, delta, options = {}) {
    const command = commandOf('update', id, delta, options);
    return this.#run(command);
  }

  delete(id, options = {}) {
    const command = commandOf('delete', id, null, options);
    return this.#run(command);
  }

  joinDelta(id, delta, options = {}) {
    if (options.sync !== 'local' || !isDelta(delta)) {
      return Promise.reject(schemaError('Expected a local projection delta'));
    }
    const fields = copyJson(delta);
    const write = () =>
      this.#writeValidated(async () => {
        if (!isRecordId(id)) throw new TypeError('Invalid record id');
        const before = await this.#records.read(id);
        const entity = this.entity(options.entity ?? DEFAULT_ENTITY);
        if (
          entity.strategy !== 'mutable' ||
          (before &&
            (before.meta.sync !== 'local' ||
              before.meta.entity !== entity.name ||
              before.meta.scope !== (options.scope ?? entity.scope)))
        ) {
          throw schemaError('Local projection identity conflicts');
        }
        const state = before?.state ?? emptyMutable();
        const stamp = this.#stamp(state);
        const next = merge(state, joinMutable(state, fields, stamp));
        if (next === state) return before.meta.revision;
        const value = mutableData(next);
        const previous = before ? await this.#materialize(before) : null;
        const plan = planOf(
          commandOf('join', id, null, options),
          entity,
          before,
          next,
          false,
        );
        return this.#stageValidation(id, entity, value, previous, () =>
          this.#commit(plan, { kind: 'delta' }, previous, value),
        );
      });
    return this.#entry(options.signal, write);
  }

  setPolicy(id, policy, options = {}) {
    if (!SYNC_POLICIES.includes(policy)) {
      return Promise.reject(new TypeError('Invalid sync policy'));
    }
    const write = () =>
      this.#write(async () => {
        if (!isRecordId(id)) throw new TypeError('Invalid record id');
        const before = await this.#records.read(id);
        if (!before || !matchesOptions(before.meta, options)) return false;
        const entity = this.entity(before.meta.entity);
        if (policy !== 'local' && policy !== entity.sync) {
          const reason =
            entity.sync === 'local'
              ? 'Local-only entity'
              : 'Synchronization policy differs from the entity';
          throw schemaError(reason);
        }
        if (before.meta.sync === policy) return before.meta.revision;
        // A snapshot publishes only the head versions; history the whole graph
        if (policy === 'history') {
          throw codedError(
            'EPRIVATEHISTORY',
            'Publish the current value as a new versioned record',
          );
        }
        const cmd = commandOf('policy', id, null, options);
        const plan = planOf(
          cmd,
          entity,
          before,
          before.state,
          before.meta.deleted,
        );
        plan.sync = policy;
        const data = await this.#materialize(before);
        return this.#commit(plan, { kind: 'policy' }, data, data);
      });
    return this.#entry(options.signal, write);
  }

  async evict(id, options = {}) {
    if (!isRecordId(id)) throw new TypeError('Invalid record id');
    const meta = (row) => (row ? copyJson(row.meta) : null);
    const observed = await this.#read(id, meta, options.signal);
    if (!observed || !matchesOptions(observed, options)) return false;
    if (observed.sync !== 'local') {
      const available = await options.remoteAvailable?.(observed);
      if (available !== true) {
        throw codedError(
          'EUNAVAILABLE',
          'Eviction requires a verified remote revision',
        );
      }
    }
    const write = () =>
      this.#write(async () => {
        const before = await this.#records.read(id);
        if (before?.meta.seq !== observed.seq) return false;
        const { meta } = before;
        const entity = this.entity(meta.entity);
        const plan = planOf(
          commandOf('evict', id, null, options),
          entity,
          before,
          before.state,
          true,
        );
        plan.sync = 'local';
        plan.origin = 'evict';
        if (hasVersions(entity)) plan.counter = await this.#ownCounter(meta);
        await this.#commit(plan, { kind: 'evict' }, null, null);
        return true;
      });
    return this.#entry(options.signal, write);
  }

  increment(id, field, amount = 1, options = {}) {
    const data = { field, amount };
    const command = commandOf('increment', id, data, options);
    return this.#run(command);
  }

  swap(id, changes, expected = {}, options = {}) {
    const data = { changes, expected };
    const command = commandOf('swap', id, data, options);
    return this.#run(command).then((revision) => revision !== false);
  }

  // Sequential, not transactional: a failure reports the committed prefix
  mutate(commands, options = {}) {
    if (!Array.isArray(commands)) {
      return Promise.reject(new TypeError('Expected mutation commands'));
    }
    const apply = async (run) => {
      const completed = [];
      for (let i = 0; i < commands.length; i++) {
        const item = commands[i];
        if (!MUTATIONS.includes(item?.op)) {
          const error = new TypeError(`Unknown mutation ${item?.op}`);
          error.completed = completed;
          throw error;
        }
        const id = item.id ?? (item.op === 'insert' ? createUuid() : '');
        const settings = { ...item.options, signal: options.signal };
        const command = commandOf(item.op, id, item.data, settings);
        try {
          const revision = await run(command);
          completed.push({ id, revision });
        } catch (cause) {
          const error = codedError(cause.code, cause.message, { cause });
          error.completed = completed;
          throw error;
        }
      }
      return completed;
    };
    if (this.#validate) return apply((command) => this.#run(command));
    // Without a validator the batch is one write: it starts again after
    // unlock only when no command committed
    const write = () =>
      this.#write(() => apply((command) => this.#apply(command)));
    return this.#entry(options.signal, write);
  }

  async #apply(original) {
    if (!isRecordId(original.id)) throw new TypeError('Invalid record id');
    const command = this.#editCommand(original);
    checkCommandData(command);
    command.options.signal?.throwIfAborted();
    const before = await this.#records.read(command.id);
    const entityName = before?.meta.entity ?? command.options.entity;
    const entity = this.entity(entityName ?? DEFAULT_ENTITY);
    const isMissing = !before || before.meta.deleted;
    if (command.op === 'insert' && !isMissing) {
      if (entity.strategy !== 'immutable') {
        throw codedError('EEXIST', `Record ${command.id} exists`);
      }
    }
    const isCreate = command.op === 'insert' || command.op === 'set';
    if (isMissing && !isCreate) {
      if (command.op === 'delete') return false;
      throw codedError('ENOTFOUND', `Record ${command.id} not found`);
    }
    if (!matchesTarget(before?.meta, entity, command)) return false;
    const strategy = entity.strategy;
    if (strategy === 'immutable') {
      return this.#applyImmutable(command, entity, before);
    }
    if (strategy === 'versioned') {
      return this.#applyVersioned(command, entity, before);
    }
    return this.#applyMutable(command, entity, before);
  }

  // A write with an edit session names this replica's session of the
  // record, and a new record takes the session's entity and scope. The
  // session is reached only through `own`: never another registration
  #editCommand(command) {
    const { edit } = command.options;
    if (edit === undefined) return command;
    const own = this.#edits.own(edit, command.id);
    const { entity = own.entity, scope = own.scope } = command.options;
    if (entity !== own.entity) {
      throw codedError('EENTITY', `Record ${command.id} is another entity`);
    }
    if (scope !== own.scope) {
      throw codedError('ESCOPE', 'Record scope conflicts');
    }
    const options = { ...command.options, entity, scope };
    return { ...command, options };
  }

  // After a write with a session, under the same lock: its base moves to
  // the new head and it renews. The write stands when this fails
  async #advanceEdit(command, base) {
    const { edit } = command.options;
    if (edit === undefined) return;
    try {
      await this.#edits.advance(edit, command.id, base);
    } catch (error) {
      this.#emit('error', error);
    }
  }

  async #checkParents(meta, parents) {
    if (!Array.isArray(parents) || (meta && parents.length === 0)) {
      throw codedError('EVERSIONED', 'Expected published revision parents');
    }
    const heads = meta?.heads ?? [];
    if (parents.every((hash) => heads.includes(hash))) return;
    const isKnown = meta ? await this.#records.reaches(meta, parents) : false;
    if (!isKnown) {
      throw codedError('EVERSIONED', 'Unknown published revision parent');
    }
  }

  async #validateData(entity, data, before) {
    if (!this.#validate) return;
    const accepted = await this.#validate(
      entity.name,
      copyJson(data),
      before === null ? null : copyJson(before),
    );
    if (accepted === false) throw schemaError('Application validation failed');
  }

  #stageValidation(id, entity, data, before, publish) {
    if (data === null) return publish();
    validateData(entity, data);
    if (!this.#validate) return publish();
    return new PendingValidation(
      id,
      () => this.#validateData(entity, data, before),
      publish,
      Boolean(entity.encrypt),
    );
  }

  async #applyImmutable(command, entity, before) {
    if (command.op !== 'insert' && command.op !== 'set') {
      throw codedError('EIMMUTABLE', 'Immutable records only support insert');
    }
    const data = copyJson(command.data);
    if (before) {
      if (canonical(before.state) !== canonical(data)) {
        throw codedError('ECONFLICT', `Immutable record ${command.id} differs`);
      }
      if (!forcesCommit(command, before)) return before.meta.revision;
    }
    const plan = planOf(command, entity, before, data, false);
    const id = command.id;
    return this.#stageValidation(id, entity, data, before?.state ?? null, () =>
      this.#commit(plan, { kind: 'record' }, null, data),
    );
  }

  async #applyMutable(command, entity, before) {
    const state = before?.state ?? emptyMutable();
    const current = mutableData(state);
    if (
      command.op === 'swap' &&
      !matchesExpected(current ?? {}, command.data.expected)
    ) {
      return false;
    }
    const stamp = this.#stamp(state);
    const delta = mutableDelta(command, entity, state, current, stamp);
    const next = merge(state, delta);
    if (next === state && !forcesCommit(command, before)) {
      await this.#advanceEdit(command, null);
      return before.meta.revision;
    }
    const data = mutableData(next);
    const isDeleted = data === null;
    const plan = planOf(command, entity, before, next, isDeleted);
    return this.#stageValidation(
      command.id,
      entity,
      data,
      current,
      async () => {
        const entry = { kind: 'delta', delta };
        const revision = await this.#commit(plan, entry, current, data);
        await this.#advanceEdit(command, null);
        return revision;
      },
    );
  }

  async #applyVersioned(command, entity, before) {
    const { op, options } = command;
    if (op === 'increment' || op === 'swap') {
      throw codedError('EVERSIONED', `${op} is not supported for versions`);
    }
    const id = command.id;
    const load = memoLoad((hash) =>
      this.#records.readNode(id, hash, before?.meta),
    );
    const heads = before?.meta.heads ?? [];
    const parents = await this.#parentsOf(command, before, load);
    if (parents.length > 1 && !options.parents && !options.edit) {
      throw codedError('ECONFLICT', 'Competing heads require explicit parents');
    }
    let current = null;
    if (parents.length === 1) {
      const value = await reconstruct(parents[0], load);
      current = value?.present ? value.value : null;
    }
    let state = { present: false };
    if (op !== 'delete') {
      // As in mutable writes, a field given as undefined is absent: update
      // removes it, insert and set leave it out
      const data = op === 'update' ? { ...current } : {};
      for (const [key, value] of Object.entries(command.data)) {
        if (value === undefined) delete data[key];
        else data[key] = value;
      }
      const value = copyJson(data);
      state = { present: true, value };
    }
    const data = state.present ? state.value : null;
    if (options.edit !== undefined) {
      const version = { parents, current, state, load };
      return this.#applyEdited(command, entity, before, version);
    }
    return this.#stageValidation(
      command.id,
      entity,
      data,
      current,
      async () => {
        const soleHead =
          parents.length === 1 && heads.length === 1 && parents[0] === heads[0];
        if (
          soleHead &&
          !forcesCommit(command, before) &&
          sameJson(current, state.present ? state.value : null)
        ) {
          return before.meta.revision;
        }
        const identity = {
          id,
          entity: entity.name,
          scope: scopeOf(command, entity, before),
        };
        const created = await this.#createVersion(identity, entity, before, {
          parents,
          state,
          load,
        });
        const plan = planOf(command, entity, before, null, !state.present);
        plan.heads = created.heads;
        plan.nodes = [[created.hash, created.node]];
        const entry = { kind: 'revision', revision: created.hash };
        return this.#commit(plan, entry, current, data);
      },
    );
  }

  // A new version of the record on `parents`, with the heads that follow
  async #createVersion(identity, entity, before, version) {
    const { parents, state, load } = version;
    const heads = before?.meta.heads ?? [];
    const clock = hasVersions(entity)
      ? await this.#versionClock(identity.id, parents, heads, load)
      : null;
    const created = await createRevision(
      identity,
      state,
      parents,
      entity.version,
      load,
      revisionConfig(entity),
      clock,
    );
    const next = clock
      ? await nextVersionHeads(heads, created, load)
      : nextHeads(heads, created.hash, created.node);
    return { ...created, heads: next };
  }

  // A write with an edit session (D11.5). When the heads moved, it
  // branches from the session's base, and the entity's unattended policy
  // reconciles the two heads in the same write: an identical state or a
  // strict three-way merge at once, a custom resolver outside the lock.
  // A merge that fails validation leaves both heads (fail closed)
  async #applyEdited(command, entity, before, version) {
    const { parents, current, state } = version;
    const heads = before?.meta.heads ?? [];
    const data = state.present ? state.value : null;
    if (data !== null) validateData(entity, data);
    const isSole =
      parents.length === 1 && heads.length === 1 && parents[0] === heads[0];
    const isSame = sameJson(current, data);
    if (isSole && isSame && !forcesCommit(command, before)) {
      await this.#advanceEdit(command, heads);
      return before.meta.revision;
    }
    const identity = {
      id: command.id,
      entity: entity.name,
      scope: scopeOf(command, entity, before),
    };
    const created = await this.#createVersion(
      identity,
      entity,
      before,
      version,
    );
    const load = (hash) =>
      hash === created.hash ? created.node : version.load(hash);
    const edited = { command, entity, before, identity, created, load };
    edited.current = current;
    const planned = await this.#branchPlan(edited);
    const needsResolver = Boolean(planned?.input);
    if (!this.#validate && !needsResolver) {
      const decision = this.#schemaChecked(entity, identity, planned?.decision);
      return this.#commitEdited(edited, decision);
    }
    let decision = null;
    const validate = async () => {
      if (data !== null) await this.#validateData(entity, data, current);
      decision = await this.#decideBranch(entity, identity, planned);
    };
    const publish = () => this.#commitEdited(edited, decision);
    const isProtected = Boolean(entity.encrypt);
    return new PendingValidation(command.id, validate, publish, isProtected);
  }

  // The unattended plan for a write that left two heads, one of them its own
  async #branchPlan(edited) {
    const { created, entity, identity, load } = edited;
    const isBranch =
      created.heads.length === 2 && created.heads.includes(created.hash);
    if (!isBranch) return null;
    const policy = this.#policies.get(entity.name);
    const record = { ...identity, heads: created.heads };
    return reconcilePlan(policy, record, conflictGraph(entity, load));
  }

  // Outside the lock: a custom resolver decides, and the reconciled state
  // passes the schema and the validator, or both heads stay
  async #decideBranch(entity, identity, planned) {
    if (!planned) return null;
    const onError = (error) =>
      this.#emit('error', mergeRefusal(identity, error));
    const decision = planned.input
      ? await runResolver(planned, this.#resolvers, onError)
      : planned.decision;
    const checked = this.#schemaChecked(entity, identity, decision);
    if (!checked?.state.present || !this.#validate) return checked;
    try {
      await this.#validateData(entity, checked.state.value, null);
      return checked;
    } catch (error) {
      onError(error);
      return null;
    }
  }

  // A reconciled state that the schema refuses keeps both heads
  #schemaChecked(entity, identity, decision) {
    if (!decision?.state.present) return decision ?? null;
    try {
      validateData(entity, decision.state.value);
      return decision;
    } catch (error) {
      this.#emit('error', mergeRefusal(identity, error));
      return null;
    }
  }

  async #commitEdited(edited, decision) {
    const { command, entity, before, identity, created, load } = edited;
    let heads = created.heads;
    const nodes = [[created.hash, created.node]];
    if (decision) {
      const merged = await this.#reconciledNode(identity, entity, decision, {
        load,
        schema: null,
      });
      nodes.push([merged.hash, merged.node]);
      heads = [merged.hash];
    }
    let final = decision?.state ?? null;
    if (!decision && heads.length === 1) {
      final = await reconstruct(heads[0], load);
    }
    const isDeleted = final?.present === false;
    const plan = planOf(command, entity, before, null, isDeleted);
    plan.heads = heads;
    plan.nodes = nodes;
    plan.origins = { [created.hash]: 'local' };
    const isSole = heads.length === 1;
    const advanced = isSole ? heads : [created.hash];
    const { edit: session } = command.options;
    if (session !== undefined) plan.edit = { session, base: advanced };
    const data = final?.present ? final.value : null;
    const entry = decision
      ? { kind: 'revision', heads }
      : { kind: 'revision', revision: created.hash };
    const revision = await this.#commit(plan, entry, edited.current, data);
    await this.#advanceEdit(command, advanced);
    return revision;
  }

  // The version a decision writes on the competing heads, with the default
  // limits (never the collection's creation config). Unattended, it takes
  // the heads' highest schema, so every replica that reconciles the pair
  // writes the same revision; under `snapshot` an identical state has no
  // dot, and anything else takes this replica's next dot from the heads
  // and the persisted counter, read under the records lock
  async #reconciledNode(identity, entity, decision, options) {
    const { load } = options;
    const { parents } = decision;
    const nodes = [];
    for (let i = 0; i < parents.length; i++) {
      const node = await load(parents[i]);
      if (!node) throw codedError('ECONFLICT', 'Revision history changed');
      nodes.push(node);
    }
    let schema = options.schema;
    if (schema === null) {
      schema = Math.max(...nodes.map((node) => node.schema));
    }
    let clock = null;
    if (hasVersions(entity)) {
      const clocks = nodes.map((node) => node.clock.seen);
      if (decision.identical) {
        clock = { dot: null, seen: joinClocks(...clocks) };
      } else {
        let issued = options.issued;
        issued ??= await this.#records.counter(
          identity.id,
          this.#publication.replica,
        );
        clock = nextClock(clocks, clocks, this.#publication.replica, issued);
      }
    }
    const { state } = decision;
    return createRevision(
      identity,
      state,
      parents,
      schema,
      load,
      undefined,
      clock,
    );
  }

  // The parents of a versioned write: the heads, explicit published
  // parents, or an edit session's base, which must still be stored
  async #parentsOf(command, before, load) {
    const { edit, parents } = command.options;
    if (edit !== undefined) {
      if (parents !== undefined) {
        throw new TypeError('An edit session sets the parents');
      }
      const isStored = async (hash) => {
        const node = await load(hash);
        return node !== null;
      };
      const base = await editParents(this.#edits, edit, command.id, isStored);
      if (base === null) throw new TypeError('Unknown edit session');
      return base;
    }
    if (parents === undefined) return before?.meta.heads ?? [];
    await this.#checkParents(before?.meta, parents);
    return parents;
  }

  // A local edit's dot follows every dot this replica issued for the record,
  // also those an eviction took from the heads
  async #versionClock(id, parents, heads, load) {
    const seenOf = async (hash) => (await load(hash)).clock.seen;
    const parentClocks = await Promise.all(parents.map(seenOf));
    const headClocks = await Promise.all(heads.map(seenOf));
    const issued = await this.#records.counter(id, this.#publication.replica);
    return nextClock(
      parentClocks,
      headClocks,
      this.#publication.replica,
      issued,
    );
  }

  async #commit(plan, entry, previous, data) {
    const session = this.#keys.session;
    const { id, entity, before } = plan;
    const isEvict = plan.mode === 'evict';
    if (entity.strategy === 'versioned' && plan.heads.length > 1 && !isEvict) {
      plan.deleted = false;
      data = null;
    }
    plan.signal?.throwIfAborted();
    const seq = this.#publication.sequence + 1;
    const fields = {
      id,
      entity: entity.name,
      scope: plan.scope,
      strategy: entity.strategy,
      schema: entity.version,
      seq,
      deleted: plan.deleted,
      heads: plan.heads,
      sync: plan.sync,
      audited:
        entity.isAudited ||
        Boolean(plan.evidence) ||
        (before?.meta.audited ?? Boolean(await this.#latestAudit(id))),
    };
    const localPolicy = plan.mode !== 'write';
    if (localPolicy && before?.meta.proof) fields.proof = before.meta.proof;
    const prepared = isEvict ? null : await recordRevision(fields, plan.state);
    if (prepared) fields.revision = prepared.revision;
    // Writes sign or verify their proof below; a policy change keeps the
    // previous proof, which must still cover the rewritten fields
    if (localPolicy && !isEvict) await this.#verifyProof({ meta: fields });
    if (
      !localPolicy &&
      (entity.sign ||
        entity.authority ||
        plan.sign ||
        plan.proof ||
        before?.meta.proof)
    ) {
      const proof = await recordProof(
        fields,
        entity,
        before?.meta,
        plan,
        this.#auth,
        this.#keys,
      );
      if (proof) fields.proof = proof;
    }
    // An unchanged write returns before encrypting and checksumming
    if (
      !localPolicy &&
      !plan.evidence &&
      before &&
      Boolean(before.meta.proof) === Boolean(fields.proof) &&
      before.meta.revision === fields.revision
    ) {
      return before.meta.revision;
    }
    const envelope = isEvict
      ? {
          meta: {
            ...before.meta,
            seq,
            deleted: true,
            sync: 'local',
            audited: fields.audited,
          },
        }
      : await this.#records.createEnvelope(fields, plan.state, prepared.text);
    if (data !== null) await this.#checkUnique(entity, id, data, plan.scope);
    const nodes = await this.#publication.prepareNodes(plan, fields);
    // Annotated before the commit that leaves competing heads: a crash can
    // leave a stale annotation, which readers drop, but never lose one
    const isConflict =
      entity.strategy === 'versioned' && plan.heads.length > 1 && !isEvict;
    const annotation = isConflict
      ? await this.#annotateConflict(plan, before?.meta ?? fields)
      : null;
    const index = () => this.#applyIndexes(envelope.meta, data, session);
    await this.#publication.commit({ plan, envelope, entry, nodes }, index);
    await this.#markSequence(seq);
    const wasConflict = (before?.meta.heads?.length ?? 0) > 1;
    if (wasConflict && !isConflict) await this.#clearConflict(id);
    const isRetained = entity.strategy === 'versioned' && !isEvict;
    if (isRetained && !plan.retainLater) await this.#retainNow(id);
    const isMetaOnly = !this.#isCurrent(session, entity.name);
    this.#notify(envelope.meta, previous, data, plan.origin, isMetaOnly);
    if (annotation) await this.#conflictChanged(envelope.meta, annotation);
    return envelope.meta.revision;
  }

  // Origins come from the write or the import; a version's dot also tells
  // whether this replica authored it. Anything else is unknown
  async #annotateConflict(plan, meta) {
    const origins = { ...plan.origins };
    if (hasVersions(plan.entity)) {
      const fresh = new Map(plan.nodes);
      for (const head of plan.heads) {
        if (Object.hasOwn(origins, head)) continue;
        let node = fresh.get(head);
        node ??= await this.#records.readNode(plan.id, head, meta);
        const dot = node?.clock.dot;
        if (dot) {
          origins[head] =
            dot[0] === this.#publication.replica ? 'local' : 'remote';
        }
      }
    }
    const stale = plan.stale === true;
    return this.#annotations.mark(plan.id, plan.heads, { origins, stale });
  }

  // A resolved conflict's annotation is dropped; one left behind is only
  // ignored by readers, so a failure is reported and the commit stands
  async #clearConflict(id) {
    try {
      await this.#annotations.clear(id);
    } catch (error) {
      this.#emit('error', error);
    }
  }

  async #conflictChanged(meta, annotation) {
    try {
      const { id, entity, scope, heads } = meta;
      const key = await conflictKey(meta, heads);
      const { stale } = annotation;
      this.#emit('conflict', { id, entity, scope, key, stale });
    } catch (error) {
      this.#emit('error', error);
    }
  }

  // Hourly marks tell where the sequence was when replicas fell behind. A
  // lost mark only lowers what liveness asks, so a failure is reported
  async #markSequence(seq) {
    try {
      await this.#progress.mark(seq);
    } catch (error) {
      this.#emit('error', error);
    }
  }

  #reportLater(errors) {
    const report = () => {
      if (this.#lifetime.signal.aborted) return;
      for (const error of errors) this.#emit('error', error);
    };
    setTimeout(report, 0);
  }

  // A record already settled after its commit is compacted at once; a
  // failure leaves the commit and the history as they were
  async #retainNow(id) {
    try {
      await this.#retainLocked(id);
    } catch (error) {
      this.#emit('error', retentionError(id, error));
    }
  }

  // Retention a revision import defers past its commit, in a write of its
  // own, so a long history is not read again inside the import's lock. A
  // crash or close before it leaves the record to its next write or to the
  // next retain() sweep, which compact from the stored history alone
  async #retainLater(id) {
    try {
      await this.#write(() => this.#retainNow(id));
    } catch (error) {
      const isGone = error?.code === 'ECLOSED' || error?.code === 'ESTALE';
      if (!isGone) this.#emit('error', retentionError(id, error));
    }
  }

  // A record whose history cannot be read is reported and left as it is,
  // so one damaged record does not stop the sweep
  async #retainOne(id) {
    try {
      return await this.#retainLocked(id);
    } catch (error) {
      if (error?.code !== 'ECORRUPT') throw error;
      this.#emit('error', retentionError(id, error));
      return null;
    }
  }

  // Settled: every live replica holds the record, and one uplink does when
  // any is known (D11.3). Records that never leave are always settled
  #isSettled(meta, entity) {
    if (meta.sync === 'local' || entity.sync === 'local') return true;
    return this.#progress.settled(meta.seq);
  }

  // Compacts one record's history under its collection policy (D11.1),
  // inside the write lock. Heads, merge bases and kept chains stay, so no
  // own dot leaves the heads and no kept counter is needed. Returns the
  // nodes removed, or null when the record must wait: not settled yet, or
  // its encrypted nodes need keys that are locked
  async #retainLocked(id) {
    const meta = (await this.#records.inspect(id))?.meta;
    const entity = meta && this.#entities.get(meta.entity);
    if (meta?.strategy !== 'versioned' || !entity) return 0;
    if (entity.retention === 'full') return 0;
    if (!this.#isSettled(meta, entity)) return null;
    let history;
    try {
      history = await this.#records.history(id, { beyond: true });
    } catch (error) {
      if (error?.code === 'ELOCKED') return null;
      throw error;
    }
    const plan = retentionPlan(history, meta.heads, {
      policy: entity.retention,
      bounds: entity.bounds ?? undefined,
      keep: this.#editBases(id, history),
      now: Date.now(),
    });
    return this.#compactNodes(id, history, plan);
  }

  // Bases of unexpired edit sessions, local and remote, that the history
  // still reaches: a compaction keeps them and what descends from them
  #editBases(id, history) {
    const bases = this.#edits.bases(id);
    if (bases.length === 0) return bases;
    const reached = new Set();
    for (const node of history.order) {
      if (!node.beyond) reached.add(node.hash);
    }
    return bases.filter((hash) => reached.has(hash));
  }

  // Writes a compaction inside one boundary. Boundaries come first, so
  // every node to remove is already below a cut; removals then go parents
  // first, so a cut short leaves a chain still reachable from a cut, which
  // the next plan over the history `beyond` cuts removes. A revision import
  // staging bodies meanwhile sees the removals and restarts
  async #compactNodes(id, history, plan) {
    const { remove, boundaries } = plan;
    const removing = new Set(remove);
    const referenced = new Set();
    for (const { hash, parents } of history.order) {
      if (removing.has(hash)) continue;
      for (const parent of parents) referenced.add(parent);
    }
    // Once the removals are done, only cuts that a kept node references
    // stay: the rest name nodes that are gone and that nothing needs
    const pruned = boundaries.filter((hash) => referenced.has(hash));
    const isUnion = !sameMembers(boundaries, history.cuts);
    // A missing node hides the kept nodes below it, and their cuts with them
    const isComplete = history.missing.size === 0;
    const isPruned = isComplete && !sameMembers(pruned, history.cuts);
    if (remove.length === 0 && !isPruned) return 0;
    this.#history++;
    await this.#files.protect(async () => {
      const records = this.#records;
      if (remove.length > 0 && isUnion) {
        await records.saveBoundaries(id, boundaries);
      }
      for (let i = remove.length - 1; i >= 0; i--) {
        await records.removeNode(id, remove[i]);
      }
      if (isPruned) await records.saveBoundaries(id, pruned);
    });
    return remove.length;
  }

  #indexesOf(entity) {
    return this.#privateIndexes.get(entity) ?? this.#indexes;
  }

  // The shared index follows every commit to keep its generation current.
  // A private index takes values only of the current key session
  async #applyIndexes(meta, after, session) {
    const { id, entity, scope, seq: generation } = meta;
    const change = { id, entity, scope, generation, after };
    await this.#indexes.apply(change);
    const indexes = this.#privateIndexes.get(change.entity);
    if (!indexes) return;
    if (this.#isCurrent(session, change.entity)) await indexes.apply(change);
    else indexes.invalidate();
  }

  // Local uniqueness only: disconnected replicas surface conflicts on merge.
  // Unique keys hold per scope, which index keys leave out.
  async #checkUnique(entity, id, data, scope) {
    const indexes = this.#indexesOf(entity.name);
    const conflicts = await indexes.conflicts(entity.name, data, id);
    const names = new Set();
    for (const [index, other] of conflicts) {
      const row = await this.#records.read(other);
      if (row?.meta.scope === scope) names.add(index);
    }
    if (names.size > 0) {
      const list = [...names].join(', ');
      throw codedError('EUNIQUE', `Unique key conflict: ${list}`);
    }
  }

  #latestAudit(id) {
    return this.#chain?.latestRecord(id);
  }

  async #verifyAudit(id, envelope) {
    let newest;
    try {
      newest = await this.#latestAudit(id);
    } catch (cause) {
      throw codedError('ECORRUPT', `Record ${id} audit history is invalid`, {
        cause,
      });
    }
    const meta = envelope?.meta;
    if (!meta) {
      if (newest && newest.checksum !== null) {
        throw codedError('ECORRUPT', `Committed record ${id} is missing`);
      }
      return;
    }
    if (meta.audit === null && !newest && !this.entity(meta.entity).isAudited) {
      return;
    }
    if (newest?.hash !== meta.audit || newest.checksum !== meta.checksum) {
      throw codedError(
        'ECORRUPT',
        `Record ${id} contradicts its latest audit commitment`,
      );
    }
  }

  #verifyProof({ meta }) {
    const entity = this.entity(meta.entity);
    return verifyRecordProof(meta, entity, this.#auth, this.#keys);
  }

  // A meta-only change carries no data: views read the record again
  #notify(meta, previous, data, origin, isMetaOnly = false) {
    const isWatched =
      this.#listeners.get('change')?.size > 0 ||
      this.#subscriptions.has(meta.id) ||
      this.#views.has(meta.id);
    if (!isWatched) return;
    const event = {
      id: meta.id,
      entity: meta.entity,
      scope: meta.scope,
      revision: meta.revision,
      deleted: meta.deleted,
      sync: meta.sync,
      origin,
      delta: isMetaOnly ? null : projectionDelta(previous, data),
    };
    this.#emit('change', event);
    const subscribers = this.#subscriptions.get(meta.id);
    if (subscribers) {
      for (const listener of subscribers) this.#call(listener, event);
    }
    const view = this.#views.get(meta.id)?.deref();
    if (!view || view.entity !== meta.entity) return;
    if (meta.deleted) {
      view.applyDelete(event);
    } else if (isMetaOnly) {
      view.refresh().catch(() => {});
    } else {
      // The view copies the data itself, and only when it changes
      const { id, revision, heads } = meta;
      view.applyCommit({ id, revision, heads, data }, event);
    }
  }

  #call(listener, event, name) {
    const failed = (error) => {
      if (name !== 'error' && this.#listeners.get('error')?.size) {
        this.#emit('error', error);
      } else {
        queueMicrotask(() => {
          throw error;
        });
      }
    };
    try {
      const pending = listener(event);
      if (pending?.then) Promise.resolve(pending).catch(failed);
    } catch (error) {
      failed(error);
    }
  }

  #emit(name, event) {
    const listeners = this.#listeners.get(name);
    if (!listeners) return;
    for (const listener of listeners) this.#call(listener, event, name);
  }

  on(name, listener) {
    let listeners = this.#listeners.get(name);
    if (!listeners) {
      listeners = new Set();
      this.#listeners.set(name, listeners);
    }
    listeners.add(listener);
    return this;
  }

  off(name, listener) {
    this.#listeners.get(name)?.delete(listener);
    return this;
  }

  subscribe(id, listener) {
    let subscribers = this.#subscriptions.get(id);
    if (!subscribers) {
      subscribers = new Set();
      this.#subscriptions.set(id, subscribers);
    }
    subscribers.add(listener);
    return () => {
      subscribers.delete(listener);
      if (subscribers.size === 0) this.#subscriptions.delete(id);
    };
  }

  record(id, options = {}) {
    const read = (session) =>
      this.#observe(async () => {
        const envelope = await this.#records.read(id);
        if (!envelope || envelope.meta.deleted) return null;
        const { meta } = envelope;
        const cached = this.#views.get(id)?.deref();
        if (
          cached?.entity === meta.entity &&
          cached.revision === meta.revision &&
          !cached.isDeleted &&
          !isConflicted(meta)
        ) {
          return cached;
        }
        const data = await this.#materialize(envelope);
        if (data === null) return null;
        if (meta.encrypted) this.#checkSession(session);
        const snapshot = {
          id,
          revision: meta.revision,
          heads: meta.heads,
          data,
        };
        const current = this.#views.get(id)?.deref();
        if (current?.entity === meta.entity && !current.isDeleted) {
          current.applyCommit(snapshot);
          return current;
        }
        const view = createView(this, this.entity(meta.entity), snapshot);
        this.#views.set(id, new WeakRef(view));
        this.#collectedViews.register(view, id, view);
        return view;
      });
    return this.#entry(options.signal, read);
  }

  releaseView(id, view) {
    this.#collectedViews.unregister(view);
    if (this.#views.get(id)?.deref() === view) this.#views.delete(id);
  }

  merge(id, left, right, options = {}) {
    const write = () =>
      this.#writeValidated(async () => {
        const before = await this.#records.read(id);
        if (before?.meta.strategy !== 'versioned') {
          throw codedError('EVERSIONED', 'Versioned record is required');
        }
        const { meta } = before;
        const entity = this.entity(meta.entity);
        const command = commandOf('merge', id, null, options);
        options.signal?.throwIfAborted();
        if (!matchesTarget(meta, entity, command)) {
          return { hash: null, reason: 'stale' };
        }
        await this.#checkParents(meta, [left, right]);
        const identity = { id, entity: meta.entity, scope: meta.scope };
        const load = memoLoad((hash) => this.#records.readNode(id, hash, meta));
        const isVersion = hasVersions(entity);
        const result = isVersion
          ? await this.#mergeVersions(identity, meta.heads, left, right, load)
          : await mergeRevisions(identity, left, right, load);
        if (!result.hash) return result;
        if (result.hash === left || result.hash === right) {
          return { hash: result.hash };
        }
        if (result.node.schema !== entity.version) {
          throw schemaError('Merge needs current schema versions');
        }
        const heads = isVersion
          ? await nextVersionHeads(meta.heads, result, load)
          : nextHeads(meta.heads, result.hash, result.node);
        // A reconciled version that a head already follows is not a new head
        const isNewHead = heads.includes(result.hash);
        if (!isNewHead) return { hash: null, reason: 'stale' };
        const plan = planOf(command, entity, before, null, false);
        plan.heads = heads;
        plan.nodes = [[result.hash, result.node]];
        const merged = await reconstruct(result.hash, (hash) =>
          hash === result.hash ? result.node : load(hash),
        );
        if (!merged) throw codedError('ECONFLICT', 'Unresolved merged head');
        plan.deleted = !merged.present;
        const entry = { kind: 'revision', revision: result.hash };
        const data = merged.value ?? null;
        return this.#stageValidation(id, entity, data, null, async () => {
          await this.#commit(plan, entry, null, data);
          return { hash: result.hash };
        });
      });
    return this.#entry(options.signal, write);
  }

  // The heads cover every dot this replica committed for a record. Only when
  // they are dropped is their counter kept, never ahead of a committed head
  async #ownCounter(meta) {
    const { id, heads } = meta;
    let counter = await this.#records.counter(id, this.#publication.replica);
    for (const hash of heads) {
      const node = await this.#records.readNode(id, hash, meta);
      if (!node) throw codedError('ECORRUPT', 'Missing version head');
      counter = Math.max(
        counter,
        clockCounter(node.clock.seen, this.#publication.replica),
      );
    }
    return counter;
  }

  // An authored merge version takes a dot after every counter this replica
  // issued for the record
  async #mergeVersions(identity, heads, left, right, load) {
    const nodes = await Promise.all(heads.map(load));
    const clocks = nodes.map((node) => node.clock.seen);
    const issued = await this.#records.counter(
      identity.id,
      this.#publication.replica,
    );
    const dot = nextDot(clocks, this.#publication.replica, issued);
    return mergeVersions(identity, left, right, load, dot);
  }

  // A header scan in slot order over versioned records whose policy keeps
  // less than everything; each record is compacted under its own write
  retain(options = {}) {
    const { signal, cursor = null, limit = RETAIN_LIMIT } = options;
    const isCursor = cursor === null || RECORD_SLOT.test(cursor);
    if (!isCursor) return Promise.reject(new TypeError('Invalid cursor'));
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_RETAIN) {
      return Promise.reject(new RangeError('Invalid retain limit'));
    }
    const lifetime = this.#lifetime.signal;
    const stop = signal ? AbortSignal.any([signal, lifetime]) : lifetime;
    const sweep = async () => {
      await this.#purgeEdits();
      const ids = [];
      let last = cursor;
      let more = false;
      let scanned = 0;
      await this.#observe(async () => {
        for await (const { slot, meta } of this.#records.scan(cursor ?? '')) {
          stop.throwIfAborted();
          if (scanned === limit) {
            more = true;
            break;
          }
          scanned++;
          last = slot;
          const entity = this.#entities.get(meta.entity);
          const isKept = !entity || entity.retention === 'full';
          if (meta.strategy === 'versioned' && !isKept) ids.push(meta.id);
        }
      });
      const result = { cursor: null, compacted: 0, removed: 0, deferred: 0 };
      for (const id of ids) {
        stop.throwIfAborted();
        const removed = await this.#write(() => this.#retainOne(id));
        if (removed === null) result.deferred++;
        if (removed > 0) result.compacted++;
        result.removed += removed ?? 0;
      }
      if (more) result.cursor = last;
      return result;
    };
    return this.#admit(sweep());
  }

  // The competing heads of a versioned record with their origins, their
  // strict base and what merges without conflict; null when there is no
  // conflict. Waits for unlock to read protected values (K2)
  conflict(id, options = {}) {
    if (!isRecordId(id)) {
      return Promise.reject(new TypeError('Invalid record id'));
    }
    const describe = async (row) => {
      const analysis = await this.#analyzeRow(row);
      return analysis && conflictDescriptor(analysis);
    };
    return this.#read(id, describe, options.signal);
  }

  // Annotated conflicts in slot order. Only headers are read: no key
  conflicts(query = {}) {
    if (!isPlainObject(query)) {
      return Promise.reject(new TypeError('Invalid conflict query'));
    }
    const readMeta = async (id) => {
      const row = await this.#records.inspect(id);
      return row?.meta ?? null;
    };
    return this.#observe(() => this.#annotations.list(readMeta, query));
  }

  // Resolves a conflict that `key` names (D11.7–D11.9) and writes the
  // result on the competing heads with every write check. Resolves with
  // the new head, or null when the heads stay (`keep-both`, or a resolver
  // that keeps them). The analysis is read under the read lock, the
  // strategy and any resolver run outside every lock, and the write checks
  // the key again under the records lock
  resolve(id, options = {}) {
    if (!isRecordId(id)) {
      return Promise.reject(new TypeError('Invalid record id'));
    }
    if (!isPlainObject(options) || typeof options.key !== 'string') {
      return Promise.reject(new TypeError('Invalid conflict resolution'));
    }
    const attempt = async (session) => {
      const analysis = await this.#readIn(session, id, (row) =>
        this.#analyzeRow(row, true),
      );
      const entity = analysis && this.entity(analysis.record.entity);
      const context = {
        resolvers: this.#resolvers,
        authority: this.#authorityOf(entity),
      };
      const decision = await decideResolution(analysis, options, context);
      options.signal?.throwIfAborted();
      const write = () => this.#applyResolution(id, options, decision);
      return this.#writeValidated(write);
    };
    return this.#entry(options.signal, attempt);
  }

  async #analyzeRow(row, isResolving = false) {
    const meta = row?.meta;
    if (!meta) return null;
    if (meta.strategy !== 'versioned') {
      if (!isResolving) return null;
      throw codedError('EVERSIONED', 'Versioned record is required');
    }
    if (meta.heads.length < 2) return null;
    const entity = this.entity(meta.entity);
    const load = memoLoad((hash) =>
      this.#records.readNode(meta.id, hash, meta),
    );
    const annotation = await this.#annotations.read(meta.id);
    const graph = conflictGraph(entity, load);
    return analyzeConflict(meta, annotation, graph);
  }

  // 'self' when this storage signs as the collection's authority
  #authorityOf(entity) {
    const authority = entity?.authority ?? null;
    if (authority === null) return 'none';
    const keyId = typeof authority === 'string' ? authority : authority.keyId;
    return this.#signer?.keyId === keyId ? 'self' : 'other';
  }

  async #applyResolution(id, options, decision) {
    const before = await this.#records.read(id);
    const meta = before?.meta;
    if (meta && meta.strategy !== 'versioned') {
      throw codedError('EVERSIONED', 'Versioned record is required');
    }
    const isConflict = meta?.heads.length > 1;
    const key = isConflict ? await conflictKey(meta, meta.heads) : null;
    if (key !== options.key) throw conflictChanged();
    if (!decision) return null;
    if (decision.kept) {
      await this.#annotations.keep(id, meta.heads);
      return null;
    }
    const entity = this.entity(meta.entity);
    const identity = { id, entity: meta.entity, scope: meta.scope };
    const load = memoLoad((hash) => this.#records.readNode(id, hash, meta));
    const version = { load, schema: entity.version };
    const node = await this.#reconciledNode(
      identity,
      entity,
      decision,
      version,
    );
    const { state } = decision;
    const command = commandOf('resolve', id, null, { signal: options.signal });
    const plan = planOf(command, entity, before, null, !state.present);
    plan.heads = [node.hash];
    plan.nodes = [[node.hash, node.node]];
    const data = state.present ? state.value : null;
    const entry = { kind: 'revision', revision: node.hash };
    return this.#stageValidation(id, entity, data, null, async () => {
      await this.#commit(plan, entry, null, data);
      return node.hash;
    });
  }

  compact(id, retain = [], options = {}) {
    const write = () =>
      this.#write(async () => {
        const before = await this.#records.read(id);
        if (before?.meta.strategy !== 'versioned') {
          throw codedError('EVERSIONED', 'Versioned record is required');
        }
        if (!Array.isArray(retain)) {
          throw new TypeError('Invalid retained revisions');
        }
        const history = await this.#records.history(id, { beyond: true });
        const kept = retain.concat(this.#editBases(id, history));
        const plan = compactPlan(history, before.meta.heads, kept);
        const removed = await this.#compactNodes(id, history, plan);
        return { removed };
      });
    return this.#entry(options.signal, write);
  }

  // An edit session of this replica (D11.5): durable at once, and
  // registered with the uplink unless the record stays local. Advisory: it
  // never refuses or delays a write, here or anywhere else
  edit(id, options = {}) {
    if (!isRecordId(id)) {
      return Promise.reject(new TypeError('Invalid record id'));
    }
    return this.#openEdit(id, options, null);
  }

  // A record view's session, on the heads the view shows. A live session
  // is kept, or with `rebase` moved to those heads when it is on others;
  // an expired or released one is opened again on them
  async [OPEN_VIEW_EDIT](id, entity, heads, session, rebase) {
    const isLive =
      session !== null &&
      session.remote !== 'released' &&
      session.expires > Date.now();
    if (!isLive) {
      session?.release().catch(() => {});
      return this.#openEdit(id, { entity }, heads);
    }
    const base = session.base;
    const shown = base === null ? null : heads.toSorted();
    if (!rebase || sameJson(base, shown)) return session;
    const check = () => this.#hasNodes(id, shown);
    const isStored = await this.#observe(check);
    if (!isStored) throw editBaseUnavailable();
    await this.#edits.advance(session.session, id, shown);
    return session;
  }

  async #openEdit(id, options, heads) {
    const { reserve, duration, signal } = options;
    for (let attempt = 1; ; attempt++) {
      const target = await this.#observe(() => this.#editTarget(id, options));
      const isShown = heads !== null && target.base !== null;
      if (isShown) target.base = heads.toSorted();
      const settings = { reserve, duration, signal };
      const session = await this.#edits.open(target, settings);
      const check = () => this.#hasNodes(id, target.base);
      if (await this.#observe(check)) return session;
      await session.release();
      if (heads !== null || attempt === EDIT_ATTEMPTS) {
        throw editBaseUnavailable();
      }
    }
  }

  // Known registrations of the record: this replica's, those other
  // replicas made here, and those the uplink reported
  editing(id) {
    this.#assertOpen();
    if (!isRecordId(id)) throw new TypeError('Invalid record id');
    return this.#edits.editing(id);
  }

  // The base of a session is the record's heads, `[]` for a new versioned
  // record and null for a mutable one. Only headers are read: no key
  async #editTarget(id, options) {
    const meta = (await this.#records.inspect(id))?.meta ?? null;
    const name = meta?.entity ?? options.entity ?? DEFAULT_ENTITY;
    if (options.entity !== undefined && options.entity !== name) {
      throw codedError('EENTITY', `Record ${id} is another entity`);
    }
    const entity = this.entity(name);
    const scope = meta?.scope ?? options.scope ?? entity.scope;
    if (options.scope !== undefined && options.scope !== scope) {
      throw codedError('ESCOPE', 'Record scope conflicts');
    }
    if (entity.strategy === 'immutable') {
      throw codedError('EIMMUTABLE', 'Immutable records cannot be edited');
    }
    const isVersioned = entity.strategy === 'versioned';
    const base = isVersioned ? (meta?.heads ?? []).toSorted() : null;
    const local = entity.sync === 'local' || meta?.sync === 'local';
    return { id, entity: name, scope, base, local };
  }

  async #hasNodes(id, hashes) {
    if (hashes === null || hashes.length === 0) return true;
    const stored = new Set(await this.#records.listNodes(id));
    return hashes.every((hash) => stored.has(hash));
  }

  #editingChanged(target) {
    const registrations = this.#edits.editing(target.id);
    this.#emit('editing', { ...target, registrations });
  }

  // Expired remote registrations and unheard releases; a failure leaves
  // them for the next sweep
  async #purgeEdits() {
    try {
      await this.#edits.purge();
    } catch (error) {
      this.#emit('error', error);
    }
  }

  describeHistory(id, options = {}) {
    const read = () =>
      this.#observe(async () => describeGraph(await this.#records.history(id)));
    return this.#entry(options.signal, read);
  }

  async query(query = {}, options = {}) {
    const permit = options.permit ?? null;
    const normalized = normalizeQuery(query);
    const indexes = this.#indexesOf(normalized.entity);
    const settings = { permit, observe: (read) => this.#observe(read) };
    const read = async (session) => {
      const result = await runQuery(
        this.#source,
        indexes,
        normalized,
        settings,
      );
      const isProtected =
        this.#privateIndexes.has(normalized.entity) ||
        result.items.some((item) => this.entity(item.entity).encrypt);
      if (isProtected) this.#checkSession(session);
      return result;
    };
    return this.#entry(options.signal, read);
  }

  async *#scanRecords(filter, observe = (read) => read()) {
    let after = filter.cursor ?? '';
    let generation = -1;
    let cursor;
    const readBatch = async () => {
      // Discard prefetched bytes across commits before caching record bodies.
      if (generation !== this.#publication.sequence) {
        await cursor?.return();
        cursor = this.#records.scan(after, true);
        generation = this.#publication.sequence;
      }
      const rows = [];
      for (let n = 0; n < 32; n++) {
        const { done, value } = await cursor.next();
        if (done) return { done, rows };
        after = value.slot;
        const row = await this.#queryItem(value, filter);
        if (row) rows.push({ ...row, slot: value.slot });
      }
      return { done: false, rows };
    };
    try {
      for (;;) {
        const { done, rows } = await observe(readBatch);
        yield* rows;
        if (done) break;
      }
    } finally {
      await cursor?.return();
    }
  }

  async #queryItem({ meta, text }, filter) {
    if (
      meta.deleted ||
      (filter.entity && meta.entity !== filter.entity) ||
      (filter.entities && !filter.entities.has(meta.entity)) ||
      (filter.scope && meta.scope !== filter.scope)
    ) {
      return null;
    }
    return this.#queryRead(meta.id, text);
  }

  // A live record with resolved data, as a query row
  async #queryRead(id, text = undefined) {
    const envelope = await this.#records.read(id, text);
    const meta = envelope?.meta;
    if (!meta || meta.deleted || isConflicted(meta)) return null;
    const data = await this.#materialize(envelope);
    return data === null ? null : { meta: queryMeta(meta), data };
  }

  collectBinary(namespace, options = {}) {
    const { signal } = options;
    const mark = async () => {
      if (this.#closing) throw this.#closedError();
      if (this.#publication.failure) throw this.#publication.failure;
      const marked = new Set();
      let audited = 0;
      for await (const { meta, text } of this.#records.scan('', true)) {
        signal?.throwIfAborted();
        const envelope = await this.#records.read(meta.id, text);
        if (!envelope) {
          throw codedError('ECORRUPT', 'Binary mark record is missing');
        }
        if (envelope.meta.audit !== null) audited++;
        if (meta.deleted && meta.strategy !== 'versioned') continue;
        if (meta.strategy === 'versioned') {
          await this.#markVersionedBinaries(
            envelope.meta,
            namespace,
            marked,
            signal,
          );
        } else {
          const data = await this.#materialize(envelope);
          markBinaryReferences(data, namespace, marked);
        }
      }
      const expected = this.#chain ? await this.#chain.recordCount() : 0;
      if (audited !== expected) {
        throw codedError(
          'ECORRUPT',
          'Missing audited records during binary collection',
        );
      }
      return marked;
    };
    return this.#binary.gc(namespace, mark, options);
  }

  // Walks the history once from the heads, then rebuilds states parents
  // first, so only the walk queue and a few recent states stay in memory
  async #markVersionedBinaries(meta, namespace, marked, signal) {
    const { id, heads } = meta;
    const read = memoLoad((hash) => this.#records.readNode(id, hash, meta));
    const walk = new RevisionWalk(
      read,
      new Set(await this.#records.boundaries(id)),
    );
    const incomplete = () =>
      codedError('ECORRUPT', 'Binary mark has incomplete revision history');
    if ((await walk.pushAll(heads)).length > 0) throw incomplete();
    const step = async () => {
      signal?.throwIfAborted();
      if (walk.size === 0) return null;
      const { hash, missing } = await walk.next();
      if (missing.length > 0) throw incomplete();
      return hash;
    };
    const rebuild = replayStates(read);
    for await (const hash of reverseWalk(walk, step)) {
      signal?.throwIfAborted();
      const { state } = await rebuild(hash);
      if (state.present) markBinaryReferences(state.value, namespace, marked);
    }
  }

  // Explicit schema evolution through the ordinary mutation path
  async upgrade(entityName, { from, to, transform }) {
    const entity = this.entity(entityName);
    if (
      !Number.isSafeInteger(from) ||
      from < 1 ||
      to !== entity.version ||
      from >= to
    ) {
      throw schemaError('Upgrade must target the current schema version');
    }
    let count = 0;
    const conflicts = [];
    for await (const { meta } of this.#records.scan()) {
      if (meta.entity !== entityName || meta.schema !== from || meta.deleted) {
        continue;
      }
      if (isConflicted(meta)) {
        conflicts.push(meta.id);
        continue;
      }
      const snapshot = await this.readRecord(meta.id);
      if (!snapshot || snapshot.revision !== meta.revision) continue;
      const next = transform(snapshot.data);
      if (!isPlainObject(next)) {
        throw schemaError('Transform must return an object');
      }
      const options = { entity: entityName, revision: meta.revision };
      const command = commandOf('set', meta.id, next, options);
      command.upgrade = true;
      if (await this.#run(command)) count++;
    }
    if (conflicts.length > 0) {
      const error = conflictError(
        `${conflicts.length} records have competing heads`,
      );
      Object.assign(error, { count, conflicts });
      throw error;
    }
    return count;
  }

  // The audit chain, then, for a whole validation, every stored revision
  // node: a node that no longer matches its hash makes the result invalid
  async validate(options = {}) {
    const chain = this.#chain;
    const checkpoints = this.#checkpoints;
    const result = chain
      ? await this.#observe(() => chain.validate({ ...options, checkpoints }))
      : { valid: true, count: 0, detail: 'none' };
    const isWhole =
      (options.from ?? null) === null &&
      (options.last ?? Infinity) === Infinity;
    if (!result.valid || !isWhole) return result;
    const { signal } = options;
    const verify = () => this.#verifyNodes(signal);
    const reason = await this.#entry(signal, verify);
    return reason ? { ...result, valid: false, reason } : result;
  }

  // Pages of records in slot order. Each record's heads are checked in a
  // short shared lock and its other nodes outside every lock, so writers
  // go on during the scan. Encrypted nodes need their key: a locked store
  // waits for unlock
  async #verifyNodes(signal) {
    const lifetime = this.#lifetime.signal;
    const stop = signal ? AbortSignal.any([signal, lifetime]) : lifetime;
    let cursor = '';
    while (cursor !== null) {
      const after = cursor;
      let page;
      try {
        page = await this.#observe(() => this.#versionedPage(after, stop));
      } catch (error) {
        if (error?.code !== 'ECORRUPT') throw error;
        return error.message;
      }
      for (const id of page.ids) {
        stop.throwIfAborted();
        const reason = await this.#verifyRecordNodes(id, stop);
        if (reason) return reason;
      }
      cursor = page.cursor;
    }
    return '';
  }

  // Ids of versioned records among the next RETAIN_LIMIT slots after
  // `after`; the cursor is null after the last slot
  async #versionedPage(after, signal) {
    const ids = [];
    let cursor = null;
    let scanned = 0;
    for await (const { slot, meta } of this.#records.scan(after)) {
      signal.throwIfAborted();
      if (scanned === RETAIN_LIMIT) return { ids, cursor };
      scanned++;
      cursor = slot;
      if (meta.strategy === 'versioned') ids.push(meta.id);
    }
    return { ids, cursor: null };
  }

  // Node files are immutable and written whole, so their hashes are
  // checked without a lock, holding one node at a time. A node that fails
  // there is read again in a shared lock with the current metadata: one
  // removed or whose record was replaced meanwhile is not damage
  async #verifyRecordNodes(id, signal) {
    let meta = null;
    const heads = async () => {
      const found = (await this.#records.inspect(id))?.meta;
      if (found?.strategy !== 'versioned') return;
      for (const hash of found.heads) {
        const entry = await this.#records.readNodeEntry(id, hash, found);
        if (entry) continue;
        const reason = `Record ${id} is missing revision ${hash}`;
        throw codedError('ECORRUPT', reason);
      }
      meta = found;
    };
    const reason = await this.#observe(() => corruption(heads));
    if (reason || meta === null) return reason;
    const record = meta;
    const stored = await this.#records.listNodes(id);
    for (let i = 0; i < stored.length; i++) {
      signal.throwIfAborted();
      const hash = stored[i];
      const read = (owner) => this.#records.readNodeEntry(id, hash, owner);
      const failed = await corruption(() => read(record));
      if (!failed) continue;
      const confirm = async () => {
        const current = (await this.#records.inspect(id))?.meta;
        if (current?.strategy === 'versioned') await read(current);
      };
      const damage = await this.#observe(() => corruption(confirm));
      if (damage) return damage;
    }
    return '';
  }

  // Hooks for trusted contracts (lib/contract.js)
  saveImmutable(id, entity, data) {
    if (this.entity(entity).strategy !== 'immutable') {
      throw schemaError('Immutable entity required');
    }
    const command = commandOf('insert', id, data, { entity });
    return this.#run(command);
  }

  commitResult(request) {
    return this.#entry(request.signal, () => this.#commitResult(request));
  }

  async #commitResult(request) {
    const { id, entity, data, observed, evidence, signal, access } = request;
    const snapshots = async (authorize) => {
      const reads = [];
      for (const [key, expected] of observed) {
        const row = await this.#records.read(key);
        const revision = row && !row.meta.deleted ? row.meta.revision : null;
        if (revision !== expected) {
          throw conflictError(`Contract input ${key} changed`);
        }
        if (authorize) {
          const value = revision ? await this.#materialize(row) : undefined;
          reads.push({ subject: row?.meta ?? { id: key }, value });
        }
      }
      return reads;
    };
    // Grant callbacks (`validate`, a read filter) may read any record, and
    // their decisions are serialized against every write: they keep the
    // store-wide fence. Static rules see the read set, the target and the
    // call's arguments: publication is fenced on exactly those. Either way
    // the grant's signal and, for protected values, the key session they
    // were read in are checked too
    const hasValidate =
      access?.validate !== undefined && access.hasValidator !== false;
    const hasFilter =
      access?.canRead !== undefined && access.hasReadFilter !== false;
    const hasCallback = hasValidate || hasFilter;
    const position = async () => {
      if (hasCallback) return `${this.#publication.sequence}`;
      const seqs = [];
      for (const [key] of observed) {
        seqs.push((await this.#records.inspect(key))?.meta.seq ?? 0);
      }
      seqs.push(await this.#records.position(id));
      return seqs.join(':');
    };
    const isEncrypted = (meta) =>
      meta?.entity !== undefined && Boolean(this.entity(meta.entity).encrypt);
    let fence;
    let session = null;
    let isWatched = false;
    const watch = () => {
      if (isWatched) return;
      this.#records.watch(id);
      isWatched = true;
    };
    const signals = [signal, access?.signal].filter(Boolean);
    const active = signals.length ? AbortSignal.any(signals) : undefined;
    try {
      if (access) {
        session = this.#keys.session;
        const state = await this.#observe(async () => {
          const reads = await snapshots(true);
          const before = await this.#records.read(id);
          const subject = before?.meta ?? {
            id,
            entity,
            scope: this.entity(entity).scope,
          };
          const previous =
            before && !before.meta.deleted
              ? await this.#materialize(before)
              : null;
          watch();
          const exists = !!before;
          return { reads, subject, previous, exists, fence: await position() };
        });
        const { reads, subject, previous } = state;
        for (const read of reads) {
          await checkContractRead(access, read.subject, read.value);
        }
        if (state.exists) access.assert('write', subject, previous);
        access.assert('write', subject, data);
        await access.validate?.(subject, data, previous);
        const subjects = reads.map((read) => read.subject).concat(subject);
        if (!subjects.some(isEncrypted)) session = null;
        fence = state.fence;
      }
      // Checked when the write is staged and again when a schema validator
      // ran before publication
      const recheck = async () => {
        active?.throwIfAborted();
        const current = fence === undefined ? fence : await position();
        if (fence !== current) {
          throw conflictError('Storage changed during contract authorization');
        }
        if (session) this.#checkSession(session);
        if (!access) await snapshots(false);
      };
      return await this.#writeValidated(
        async () => {
          await recheck();
          const options = {
            entity,
            origin: 'contract',
            evidence,
            signal: active,
          };
          const command = commandOf('set', id, data, options);
          return this.#apply(command);
        },
        async (revision) => {
          const row = await this.#records.read(id);
          return { revision, block: row.meta.audit };
        },
        recheck,
      );
    } finally {
      if (isWatched) this.#records.unwatch(id);
    }
  }

  async audit(data, options = {}) {
    return this.#entry(options.signal, () => this.#auditNow(data));
  }

  #auditNow(data) {
    return this.#write(async () => (await this.#ensureChain()).addBlock(data));
  }

  // Seal elapsed audit periods; returns the published checkpoints
  async seal(now = Date.now(), options = {}) {
    if (!this.#chain) return [];
    const seal = async () => {
      await this.#checkpointKey(options);
      return this.#write(() => this.#checkpoints.seal(now));
    };
    if (options.wait === false) return seal();
    return this.#entry(options.signal, seal);
  }

  // The default checkpoint key is created at the first seal, outside every
  // lock: a locked store waits for unlock, or fails with `wait: false`
  async #checkpointKey({ signal, wait }) {
    const signer = this.#checkpointSigner;
    if (signer?.keyId !== CHECKPOINT_KEY || !signer.isStored) return;
    const keys = this.#keys;
    if (await keys.loadPublic(CHECKPOINT_KEY)) return;
    if (wait === false) {
      await keyAccess(keys).loadOrCreate(CHECKPOINT_KEY, 'sign');
    } else {
      await keys.loadOrCreate(CHECKPOINT_KEY, 'sign', { signal });
    }
  }

  // Internal access for the synchronization module
  get [SYNC_STORAGE]() {
    if (this.#internals) return this.#internals;
    this.#internals = Object.freeze({
      files: this.#files,
      signal: this.#lifetime.signal,
      assertOpen: () => this.#assertOpen(),
      records: this.#records,
      journal: this.#publication.journal,
      write: (operation) => this.#write(operation),
      observe: (operation) => this.#observe(operation),
      replica: () => this.#publication.replica,
      sequence: () => this.#publication.sequence,
      history: () => this.#history,
      eviction: () => this.#publication.eviction,
      entities: this.#entities,
      commit: (plan, entry, previous, data) =>
        this.#commit(plan, entry, previous, data),
      retainLater: (id) => this.#retainLater(id),
      materialize: (envelope, revision) =>
        this.#materialize(envelope, revision),
      emit: (name, event) => this.#emit(name, event),
      hasValidator: this.#validate !== null,
      validateData: (entity, data, before) =>
        this.#validateData(entity, data, before),
      verifyProof: (meta) => this.#verifyProof({ meta }),
      binarySession: (namespace) => this.#binarySession(namespace),
      immediate: this.#immediate(),
      keySession: () => this.#keys.session,
      checkSession: (session) => this.#checkSession(session),
      progress: this.#progress,
      // Edit registrations: the editing route and the uplink session only
      edits: () => this.#edits,
      // Unattended reconciliation of imported competing heads
      reconcilePlan: (entity, record, load) => {
        const policy = this.#policies.get(entity.name);
        return reconcilePlan(policy, record, conflictGraph(entity, load));
      },
      runResolver: (planned, record) =>
        runResolver(planned, this.#resolvers, (error) =>
          this.#emit('error', mergeRefusal(record, error)),
        ),
      reconciledNode: (identity, entity, decision, options) =>
        this.#reconciledNode(identity, entity, decision, {
          ...options,
          schema: null,
        }),
      hasResolver: (name) => isPlainObject(this.#policies.get(name)),
    });
    return this.#internals;
  }

  // The key session signal of an encrypted binary namespace, or null
  #binarySession(namespace) {
    const isProtected = this.#binary[BINARY_PROTECTED](namespace);
    return isProtected ? this.#keys.session.signal : null;
  }

  // Storage consumption by area, measured on request. Advisory: it holds no
  // lock beyond one directory read, so concurrent writes may be half counted.
  async usage({ signal } = {}) {
    this.#assertOpen();
    const areas = await measureUsage(this.#files, { signal });
    const parts = [this.#indexes, ...this.#privateIndexes.values()];
    const found = await Promise.all(parts.map((indexes) => indexes.usage()));
    areas.indexes = mergeIndexUsage(found);
    return { root: this.#files.root, areas, total: totalUsage(areas) };
  }

  close() {
    return this.#shutdown(storageClosed());
  }

  #shutdown(reason) {
    if (!this.#closing) {
      this.#closing = Promise.resolve().then(() => this.#close());
      this.#lifetime.abort(reason);
    }
    return this.#closing;
  }

  async #closeFiles() {
    try {
      await this.#files.close();
    } finally {
      openFileSystems.delete(this.#files);
      this.#ownsFiles = false;
    }
  }

  // After its owner ended, the fenced files refuse the record lock: close
  // then waits for the record operations admitted before it instead
  async #exclusive(fn) {
    let isStarted = false;
    const run = () => {
      isStarted = true;
      return fn();
    };
    try {
      return await this.#files.lock('records', 'exclusive', run);
    } catch (error) {
      if (isStarted || !this.#owner?.signal.aborted) throw error;
      await Promise.allSettled(this.#admitted);
      return fn();
    }
  }

  async #close() {
    await this.#opening?.catch(() => {});
    this.#owner?.signal.removeEventListener('abort', this.#onOwnerEnd);
    if (!this.#ownsFiles) {
      keyAccess(this.#keys).close();
      return;
    }
    await this.#sync?.detach();
    // Drain writes admitted before close before shutting down binary I/O
    // and dropping keys
    await this.#exclusive(() => {});
    await this.#progress.drain();
    keyAccess(this.#keys).close();
    await this.#binary.close();
    await this.#exclusive(async () => {
      await this.#indexes.close();
      for (const indexes of this.#privateIndexes.values()) indexes.close();
      this.#listeners.clear();
      this.#subscriptions.clear();
      this.#views.clear();
      this.#records.forget();
      await this.#closeFiles();
    });
  }
}

const open = async (options = {}) => {
  const files = await openStorageFiles(options);
  let storage;
  try {
    storage = new Storage(files, options);
  } catch (error) {
    if (!options.files) await files.close();
    throw error;
  }
  return storage.open();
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
  for (let i = 0; i < count; i++) {
    const worker = create();
    const { port1, port2 } = new MessageChannel();
    // Executors of a tab owner live and freeze with its page
    worker.postMessage(connectMessage(path, null, null), [port1]);
    ownership.attach(port2);
    workers.push(worker);
  }
  return workers;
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
    this.isClosing = false;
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
    try {
      const { signal, generation } = view;
      const value = await this.openOwner({ files, signal, generation });
      const { executors } = this;
      const workers = executors ? spawnExecutors(path, view, executors) : [];
      return { files, value, view, workers };
    } catch (error) {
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
    if (this.isClosing) return Promise.reject(closedOwner());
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
    if (this.isClosing) return void this.refuse(message, port);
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
      this.isClosing = true;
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
  Storage,
  open,
  installStorageOwner,
  connectStorageOwner,
  attachStorageIo,
  serveStorageIo,
  Reference,
  Record,
  Collection,
  Blockchain,
  openChain,
  Checkpoints,
  compareAnchor,
  verifyProof,
  verifyInclusion,
  verifyCheckpoint,
  verifyReceipt,
  SmartContract,
  DataReader,
  KeyStore,
  BinaryStore,
  serveMedia,
  Permissions,
  registerStorage,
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
