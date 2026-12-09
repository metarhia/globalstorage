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

const withoutSignature = (value) => {
  const body = { ...value };
  delete body.signature;
  return body;
};

const shardOf = (key) => key.slice(-2);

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

// fsi-memory.js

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

// fsi-browser.js

const PART_SIZE = 4 * 1024 * 1024;
const PART_GROUP = 4;
const FOLDER_CACHE = 1024;
const PART_CACHE = 1024;
const PART_BATCH = 64;
const ROOT_PREFIX = 'globalstorage-';
const PART_PATTERN = /^([0-9]{6,})\.bin$/;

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

// Sync access writes in place, like the Node backend: receipts confirm bytes
// only after they are written, so a torn write is never confirmed
const syncAccess = async (handle, task) => {
  const access = await handle.createSyncAccessHandle();
  try {
    const { bytes, position, size } = task;
    if (bytes && access.write(bytes, { at: position }) !== bytes.byteLength) {
      throw new Error('Binary part write is incomplete');
    }
    if (size !== undefined) access.truncate(size);
    access.flush();
  } finally {
    access.close();
  }
};

// The I/O worker runs this source on its own, so it uses only its argument
const ioWorkerMain = (sync, capacity) => {
  const folders = new Map();
  const folderOf = async (path) => {
    const key = path.join('/');
    const known = folders.get(key);
    if (known) return known;
    let directory = await navigator.storage.getDirectory();
    for (let i = 0; i < path.length; i++) {
      directory = await directory.getDirectoryHandle(path[i]);
    }
    if (folders.size >= capacity) folders.delete(folders.keys().next().value);
    folders.set(key, directory);
    return directory;
  };
  globalThis.onmessage = async ({ data }) => {
    const { id, path, body, parts, bytes } = data;
    try {
      const parent = await folderOf(path);
      const directory = await parent.getDirectoryHandle(body);
      for (let i = 0; i < parts.length; i++) {
        const { name, start, end, position, size } = parts[i];
        const handle = await directory.getFileHandle(name, { create: true });
        const piece = bytes?.subarray(start, end);
        await sync(handle, { bytes: piece, position, size });
      }
      globalThis.postMessage({ id });
    } catch (error) {
      globalThis.postMessage({ id, name: error.name, message: error.message });
    }
  };
  const file = globalThis.FileSystemFileHandle;
  const isReady = typeof file?.prototype?.createSyncAccessHandle === 'function';
  globalThis.postMessage({ ready: isReady });
};

const IO_UNAVAILABLE = new Error('Binary I/O worker is unavailable');

// A window starts its own I/O worker. Service workers cannot start one and
// keep writing through createWritable
const ioModeOf = () => {
  const file = globalThis.FileSystemFileHandle;
  if (typeof file?.prototype?.createSyncAccessHandle === 'function') {
    return 'direct';
  }
  const isWindow = typeof globalThis.document === 'object';
  return isWindow && typeof globalThis.Worker === 'function' ? 'worker' : '';
};

const createIoWorker = () => {
  let worker = null;
  let url = null;
  let ready = null;
  let isBroken = false;
  let sequence = 0;
  const pending = new Map();
  const stop = (reason) => {
    worker?.terminate();
    worker = null;
    if (url !== null) URL.revokeObjectURL(url);
    url = null;
    ready?.resolve(false);
    for (const job of pending.values()) job.reject(reason);
    pending.clear();
  };
  const fail = () => {
    isBroken = true;
    stop(IO_UNAVAILABLE);
  };
  const receive = ({ data }) => {
    if (data.ready !== undefined) {
      if (!data.ready) fail();
      ready.resolve(data.ready);
      return;
    }
    const job = pending.get(data.id);
    if (!job) return;
    pending.delete(data.id);
    if (data.name) job.reject(new DOMException(data.message, data.name));
    else job.resolve(true);
  };
  const start = () => {
    ready = Promise.withResolvers();
    try {
      const source = `(${ioWorkerMain})(${syncAccess}, ${FOLDER_CACHE});`;
      const type = 'text/javascript';
      url = URL.createObjectURL(new Blob([source], { type }));
      worker = new Worker(url, { name: 'globalstorage-io' });
      worker.onmessage = receive;
      worker.onerror = fail;
      worker.onmessageerror = fail;
    } catch {
      fail();
    }
  };
  // False means nothing was sent and the caller writes another way
  const run = async (message, transfer) => {
    if (isBroken) return false;
    if (worker === null) start();
    const isReady = await ready.promise;
    if (!isReady) return false;
    if (isBroken) return false;
    sequence += 1;
    const id = sequence;
    const done = new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
    });
    try {
      worker.postMessage({ ...message, id }, transfer);
      return await done;
    } catch (error) {
      if (error !== IO_UNAVAILABLE) throw error;
      if (transfer.length > 0) {
        throw new Error('Binary I/O worker stopped', { cause: error });
      }
      return false;
    } finally {
      pending.delete(id);
    }
  };
  const close = () => stop(new Error('Binary storage is closed'));
  return { run, close };
};

const holdRoot = async (name) => {
  if (!navigator.locks) throw new Error('Web Locks are required');
  const { promise, resolve, reject } = Promise.withResolvers();
  const close = Promise.withResolvers();
  const key = `globalstorage:${name}:owner`;
  const options = { ifAvailable: true };
  const lease = navigator.locks.request(key, options, (lock) => {
    resolve(lock !== null);
    return lock === null ? undefined : close.promise;
  });
  lease.catch(reject);
  const isOwner = await promise;
  if (!isOwner) throw codedError('EBUSY', 'Storage is already open');
  return () => {
    close.resolve();
    return lease;
  };
};

const openRoot = async (name, release) => {
  const storageRoot = await navigator.storage.getDirectory();
  const rootName = ROOT_PREFIX + name;
  const root = await storageRoot.getDirectoryHandle(rootName, { create: true });
  const { lock, tryLock } = createLocks();
  const ioMode = ioModeOf();
  const ioWorker = ioMode === 'worker' ? createIoWorker() : null;

  // Only body folders are ever removed, so every other handle stays valid
  const folders = new Map();

  const remember = (location, directory) => {
    if (folders.size >= FOLDER_CACHE) {
      folders.delete(folders.keys().next().value);
    }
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

  const syncPart = async (directory, index, task) => {
    const handle = await directory.getFileHandle(partName(index), {
      create: true,
    });
    await syncAccess(handle, task);
  };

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

  const sendParts = (folder, body, parts, bytes, options) => {
    const { signal, transfer = false } = options;
    let data = bytes;
    let isOwned = transfer;
    const isExact = bytes?.byteLength === bytes?.buffer.byteLength;
    if (bytes && !isExact) {
      data = bytes.slice();
      isOwned = true;
    }
    const path = [rootName, ...checkFolder(folder).split('/')];
    const message = { path, body: checkName(body), parts, bytes: data };
    const send = () => {
      signal?.throwIfAborted();
      return ioWorker.run(message, isOwned ? [data.buffer] : []);
    };
    return lockParts(folder, body, parts, send);
  };

  const writePart = (directory, folder, body, index, within, data, signal) => {
    const isWhole = within === 0 && data.byteLength === PART_SIZE;
    const position = isWhole ? undefined : within;
    const key = `part:${bodyFolder(folder, body)}:${index}`;
    const replace = async () => {
      signal?.throwIfAborted();
      if (ioMode === 'direct') {
        const size = isWhole ? PART_SIZE : undefined;
        const task = { bytes: data, position: within, size };
        await syncPart(directory, index, task);
        return;
      }
      const handle = await directory.getFileHandle(partName(index), {
        create: true,
      });
      await publish(handle, data, position, signal);
    };
    return lock(key, 'exclusive', replace);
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
        if (files.size >= capacity) files.delete(files.keys().next().value);
        files.set(index, file);
      }
      return file;
    };
  };

  const partSlice = async (fileOf, index, offset, length) => {
    const file = await fileOf(index);
    if (!file || file.size < offset + length) {
      throw new Error('Confirmed binary bytes are missing');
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

  const streamParts = (fileOf, offset, length, blockSize) => {
    const read = (position, size) => readParts(fileOf, position, size);
    return streamBytes(read, offset, length, blockSize);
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

  const binaryStream = (folder, body, offset, length, blockSize) =>
    streamParts(bodyParts(folder, body, 2), offset, length, blockSize);

  const binary = {
    async write(folder, body, offset, bytes, options = {}) {
      const { signal } = options;
      const directory = await resolveBody(folder, body, true);
      const parts = partsOf(offset, bytes.byteLength);
      if (ioWorker !== null) {
        if (await sendParts(folder, body, parts, bytes, options)) return;
      }
      const write = ({ index, position, start, end }) => {
        const data = bytes.subarray(start, end);
        return writePart(
          directory,
          folder,
          body,
          index,
          position,
          data,
          signal,
        );
      };
      for (let i = 0; i < parts.length; i += PART_GROUP) {
        await settleAll(parts.slice(i, i + PART_GROUP).map(write));
      }
    },
    read: binaryRead,
    stream: binaryStream,
    open(folder, body) {
      const fileOf = bodyParts(folder, body, PART_CACHE);
      return {
        read: (offset, length) => readParts(fileOf, offset, length),
        stream: (offset, length, blockSize) =>
          streamParts(fileOf, offset, length, blockSize),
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
      if (ioMode === 'direct') {
        await syncPart(directory, index, { size: tail });
        return;
      }
      if (ioWorker !== null) {
        const parts = [{ index, name: partName(index), size: tail }];
        if (await sendParts(folder, body, parts, undefined, {})) return;
      }
      const handle = await directory.getFileHandle(partName(index), {
        create: true,
      });
      const writable = await handle.createWritable({ keepExistingData: true });
      try {
        await writable.truncate(tail);
        await writable.close();
      } catch (error) {
        await writable.abort().catch(() => {});
        throw error;
      }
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
    partSize: PART_SIZE,
    indexedDB: true,
    async estimate() {
      const estimate = await navigator.storage.estimate?.();
      if (estimate === undefined) return null;
      const { usage, quota } = estimate;
      if (!Number.isFinite(usage) || !Number.isFinite(quota)) return null;
      return { usage, quota, available: Math.max(0, quota - usage) };
    },
    async read(folder, fileName) {
      return readText(await findFolder(folder), fileName);
    },
    async write(folder, fileName, text, { signal } = {}) {
      const directory = await resolveFolder(folder, true);
      const handle = await directory.getFileHandle(checkName(fileName), {
        create: true,
      });
      await publish(handle, text, undefined, signal);
    },
    async remove(folder, fileName) {
      const directory = await findFolder(folder);
      if (!directory) return;
      await whenFound(() => directory.removeEntry(checkName(fileName)));
    },
    readFolder,
    async list(folder) {
      return (await readFolder(folder, false)).names;
    },
    lock,
    tryLock,
    binary,
    async close() {
      ioWorker?.close();
      await release();
    },
  };
};

const openFiles = async (name) => {
  if (!isSegment(name)) throw new TypeError(`Invalid storage name: ${name}`);
  const release = await holdRoot(name);
  try {
    return fenceFiles(await openRoot(name, release));
  } catch (error) {
    await release();
    throw error;
  }
};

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
  'aw-set': '$orset',
  'rw-set': '$rwset',
  mv: '$mv',
  rga: '$rga',
};

const KINDS = Object.keys(KIND_TAGS).concat('map');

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

const SET_KINDS = ['g-set', 'or-set', 'aw-set', 'rw-set'];

// Record deletion register stored next to user fields
const LIFE_FIELD = '$life';

const CRDT_MAX_DEPTH = 32;

const CRDT_NO_CHANGE = Symbol('no change');

const CRDT_NESTED = Symbol('nested map');

const DOT = /^(0|[1-9]\d*):(0|[1-9]\d*)@(.+)$/;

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

const isCrdtField = (key, isRoot) => {
  const isName =
    typeof key === 'string' && isJson(key) && !RESERVED_KEYS.includes(key);
  if (!isName) return false;
  if (!key.startsWith('$')) return true;
  return isRoot && key === LIFE_FIELD;
};

const crdtField = (map, key) =>
  Object.hasOwn(map, key) ? map[key] : undefined;

const fieldEpoch = (node) => node?.$epoch;

const crdtTag = (node) => {
  if (!isPlainObject(node)) return '';
  if (Object.hasOwn(node, '$epoch')) return '$epoch';
  for (let i = 0; i < CRDT_TAGS.length; i++) {
    if (Object.hasOwn(node, CRDT_TAGS[i])) return CRDT_TAGS[i];
  }
  return '';
};

const isMapNode = (node) => isPlainObject(node) && crdtTag(node) === '';

// Lower bound in a sorted list; textOf maps an item to its sort key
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

const isJsonEntry = (entry) => entry !== undefined && isJson(entry);

const isRwAdd = (entry) => {
  const isShaped = hasExactKeys(entry, ['value', 'covers']);
  return isShaped && isJsonEntry(entry.value) && isDotList(entry.covers);
};

const isRgaItem = (entry, id) => {
  if (!hasExactKeys(entry, ['value', 'after'])) return false;
  const isAnchor =
    entry.after === null ||
    (isDot(entry.after) &&
      compareParsedDots(parseDot(entry.after), parseDot(id)) < 0);
  return isAnchor && isJsonEntry(entry.value);
};

const ENTRY_CHECKS = {
  $orset: { adds: isJsonEntry },
  $rwset: { adds: isRwAdd, removes: isJsonEntry },
  $mv: { values: isJsonEntry },
  $rga: { items: isRgaItem },
};

const isDotEntries = (entries, isEntry) => {
  if (!isPlainObject(entries)) return false;
  const keys = Object.keys(entries);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    if (!isDot(key) || !isEntry(entries[key], key)) return false;
  }
  return true;
};

const isStructured = (tag, body) => {
  const parts = TAG_PARTS[tag];
  const names = Object.keys(parts);
  if (!hasExactKeys(body, names)) return false;
  for (let i = 0; i < names.length; i++) {
    const name = names[i];
    const part = body[name];
    const isDots = parts[name] === 'dots';
    const isValid = isDots
      ? isDotList(part)
      : isDotEntries(part, ENTRY_CHECKS[tag][name]);
    if (!isValid) return false;
  }
  return true;
};

const isGset = (items) => {
  if (!Array.isArray(items)) return false;
  let previous = '';
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (item === undefined || !isJson(item)) return false;
    const text = canonical(item);
    if (i > 0 && previous >= text) return false;
    previous = text;
  }
  return true;
};

const isLwwBody = (body) => {
  if (!hasExactKeys(body, ['value', 'time', 'replica'])) return false;
  const isStamped = isCrdtTime(body.time) && isReplica(body.replica);
  return isStamped && isJsonEntry(body.value);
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
  isBody: (body) => isStructured(tag, body),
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

// Two maps join field by field: the caller recurses on CRDT_NESTED
const joinNode = (source, delta, mergeMaps) => {
  const before = fieldEpoch(source);
  const after = fieldEpoch(delta);
  if (before || after) {
    if (!before) return delta;
    if (!after) return source;
    const order =
      before.time - after.time ||
      compareCrdtText(before.replica, after.replica);
    if (order !== 0) return order > 0 ? source : delta;
    if (before.node === null) return after.node === null ? source : delta;
    if (after.node === null) return source;
    let node = joinNode(before.node, after.node, mergeMaps);
    if (node === CRDT_NESTED) node = mergeMaps(before.node, after.node);
    return node === before.node ? source : { $epoch: { ...before, node } };
  }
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

const diffNode = (source, target) => {
  if (fieldEpoch(source) || fieldEpoch(target)) {
    return joinNode(source, target, mergeCrdtMaps) === source
      ? CRDT_NO_CHANGE
      : target;
  }
  const sourceTag = crdtTag(source);
  const targetTag = crdtTag(target);
  if (sourceTag !== targetTag) {
    const isKnown = joinNode(source, target, mergeCrdtMaps) === source;
    return isKnown ? CRDT_NO_CHANGE : target;
  }
  if (targetTag !== '') return LEAF_OPS[targetTag].diff(source, target);
  return CRDT_NESTED;
};

const diffCrdtMaps = (source, target) => {
  const delta = {};
  const keys = Object.keys(target);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    const value = target[key];
    const before = crdtField(source, key);
    let change = before === undefined ? value : diffNode(before, value);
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

const materialize = (state) => {
  const epoch = fieldEpoch(state);
  if (epoch) return epoch.node === null ? undefined : materialize(epoch.node);
  const tag = crdtTag(state);
  if (tag !== '') return LEAF_OPS[tag].materialize(state[tag]);
  if (!isPlainObject(state)) return state;
  const result = {};
  const keys = Object.keys(state);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    if (key === LIFE_FIELD) continue;
    const node = state[key];
    const value = materialize(node);
    if (value !== undefined) result[key] = value;
  }
  return result;
};

const latestTime = (state) => {
  const epoch = fieldEpoch(state);
  if (epoch) return Math.max(epoch.time, latestTime(epoch.node));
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
  const epoch = fieldEpoch(node);
  if (epoch) return kindOf(epoch.node);
  const tag = crdtTag(node);
  if (tag !== '') return TAG_KINDS[tag];
  return isPlainObject(node) ? 'map' : undefined;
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
    if (!isCrdtField(path[i], i === 0)) {
      throw new TypeError(`Invalid CRDT field name at ${i}`);
    }
  }
};

const checkCrdtValues = (values) => {
  if (!Array.isArray(values) || !isJson(values)) {
    throw new TypeError('CRDT values must be a JSON array');
  }
};

const crdtNodeAt = (state, path) => {
  let node = state ?? {};
  for (let i = 0; i < path.length; i++) {
    if (fieldEpoch(node)) node = node.$epoch.node ?? {};
    if (!isMapNode(node)) throw new TypeError('CRDT path crosses a leaf');
    node = crdtField(node, path[i]);
    if (node === undefined) break;
  }
  return node;
};

const crdtBodyAt = (state, path, tag) => {
  const raw = crdtNodeAt(state, path);
  const node = fieldEpoch(raw) ? raw.$epoch.node : raw;
  if (node === undefined || node === null) return null;
  if (crdtTag(node) !== tag) throw new TypeError('CRDT field kind mismatch');
  return node[tag];
};

// A deletion starts a new field generation. Later operations that saw the
// deletion carry its stamp. Delayed operations from older generations cannot
// repopulate a deleted counter, list, map or set.
const wrapCrdtPath = (state, path, leaf) => {
  if (leaf === null) return {};
  let delta = leaf;
  const epochs = [];
  let current = state;
  for (const key of path) {
    current &&= crdtField(current, key);
    const epoch = fieldEpoch(current);
    epochs.push(epoch);
    if (epoch) current = epoch.node;
  }
  for (let i = path.length - 1; i >= 0; i--) {
    const epoch = epochs[i];
    if (epoch && !fieldEpoch(delta)) {
      delta = { $epoch: { ...epoch, node: delta } };
    }
    delta = { [path[i]]: delta };
  }
  return delta;
};

const createDots = (stamp) => {
  let seq = 0;
  return () => createDot(stamp.time, seq++, stamp.replica);
};

// Map text -> value with copied values, keys in canonical order
const uniqueCrdtValues = (values) => {
  const unique = new Map();
  for (let i = 0; i < values.length; i++) {
    const value = copyJson(values[i]);
    unique.set(canonical(value), value);
  }
  const texts = Array.from(unique.keys()).sort();
  const sorted = new Map();
  for (let i = 0; i < texts.length; i++) {
    sorted.set(texts[i], unique.get(texts[i]));
  }
  return sorted;
};

const changeLww = (body, value, context) => {
  if (!isJson(value)) throw new TypeError('LWW value must be JSON');
  const copy = copyJson(value);
  const isSame = body !== null && canonical(body.value) === canonical(copy);
  if (isSame) return null;
  const { time, replica } = context.stamp;
  return { $lww: { value: copy, time, replica } };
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

const changeCounter = (body, value, context) => {
  if (!Number.isSafeInteger(value)) {
    throw new TypeError('Counter value must be a safe integer');
  }
  const current = body === null ? 0 : counterValue(body);
  const amount = value - current;
  if (amount === 0) {
    return body === null ? { $counter: { inc: {}, dec: {} } } : null;
  }
  if (amount < 0 && context.kind === 'g-counter') {
    throw new RangeError('G-Counter cannot decrease');
  }
  return counterDelta(body, amount, context.stamp.replica);
};

const setLeaf = (tag, body, adds, removes, nextDot) => {
  if (adds.size === 0 && removes.length === 0) return null;
  if (tag === '$gset') return { $gset: Array.from(adds.values()) };
  const added = {};
  if (tag === '$orset') {
    for (const value of adds.values()) added[nextDot()] = value;
    return { $orset: { adds: added, removes: removes.toSorted() } };
  }
  const removed = body === null ? new Map() : rwsetRemoved(body);
  for (const text of adds.keys()) {
    const covers = (removed.get(text) ?? []).toSorted();
    added[nextDot()] = { value: adds.get(text), covers };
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

const editSet = (body, values, context, mode) => {
  const { tag } = context;
  checkCrdtValues(values);
  const target = uniqueCrdtValues(values);
  const visible = body === null ? new Map() : setVisible(tag, body);
  const adds = new Map();
  const leaving = [];
  if (mode !== 'remove') {
    for (const text of target.keys()) {
      if (!visible.has(text) || (mode === 'add' && tag !== '$gset')) {
        adds.set(text, target.get(text));
      }
    }
  }
  for (const text of visible.keys()) {
    const isListed = target.has(text);
    const isLeaving = mode === 'remove' ? isListed : !isListed;
    if (mode !== 'add' && isLeaving) leaving.push(visible.get(text));
  }
  if (tag === '$gset' && leaving.length > 0) {
    throw new RangeError('G-Set values cannot be removed');
  }
  if (mode === 'remove' && tag === '$rwset') {
    for (const text of target.keys()) {
      if (!visible.has(text)) leaving.push({ value: target.get(text) });
    }
  }
  if (mode === 'replace' && body === null && target.size === 0) {
    if (tag === '$gset') return { $gset: [] };
    return { [tag]: { adds: {}, removes: tag === '$orset' ? [] : {} } };
  }
  const removes = removalsOf(tag, leaving);
  return setLeaf(tag, body, adds, removes, context.nextDot);
};

const changeSet = (body, values, context) =>
  editSet(body, values, context, 'replace');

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

const rgaItems = (anchor, values, nextDot) => {
  const items = {};
  let after = anchor;
  for (let i = 0; i < values.length; i++) {
    const id = nextDot();
    items[id] = { value: copyJson(values[i]), after };
    after = id;
  }
  return items;
};

const rgaLeaf = (items, removes) => {
  const isEmpty = removes.length === 0 && Object.keys(items).length === 0;
  return isEmpty ? null : { $rga: { items, removes: removes.toSorted() } };
};

const rgaIds = (sequence, start, end) => {
  const ids = [];
  for (let i = start; i < end; i++) ids.push(sequence[i].id);
  return ids;
};

const anchorOf = (sequence, index) =>
  index > 0 ? sequence[index - 1].id : null;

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
  const removes = rgaIds(sequence, prefix, sequence.length - suffix);
  const inserted = values.slice(prefix, values.length - suffix);
  const anchor = anchorOf(sequence, prefix);
  const items = rgaItems(anchor, inserted, context.nextDot);
  return rgaLeaf(items, removes);
};

const LEAF_CHANGES = {
  lww: changeLww,
  counter: changeCounter,
  'g-counter': changeCounter,
  'g-set': changeSet,
  'or-set': changeSet,
  'aw-set': changeSet,
  'rw-set': changeSet,
  mv: changeMv,
  rga: changeRga,
};

const changeMap = (map, value, context, changeField) => {
  if (!isPlainObject(value) || !isJson(value)) {
    throw new TypeError('Map value must be a JSON object');
  }
  if (map !== undefined && map !== null && !isMapNode(map)) {
    throw new TypeError('CRDT field kind mismatch');
  }
  const before = map ?? {};
  const keys = new Set(Object.keys(before).concat(Object.keys(value)));
  let delta = {};
  for (const key of keys) {
    if (!isCrdtField(key, false)) throw new TypeError('Invalid map field');
    const next = crdtField(value, key);
    const previous = crdtField(before, key);
    const kind = kindOf(previous) ?? (isPlainObject(next) ? 'map' : 'lww');
    delta = merge(delta, changeField(before, [key], kind, next, context.stamp));
  }
  return map === undefined || map === null || Object.keys(delta).length
    ? delta
    : null;
};

const checkCrdtKind = (kind, kinds) => {
  if (!kinds.includes(kind)) throw new TypeError(`Unknown CRDT kind ${kind}`);
};

const createCrdtContext = (kind, stamp) => {
  checkCrdtStamp(stamp);
  const tag = KIND_TAGS[kind] ?? '';
  const nextDot = createDots(stamp);
  return { kind, tag, stamp, nextDot };
};

const change = (state, path, kind, value, stamp) => {
  checkCrdtPath(path);
  checkCrdtKind(kind, KINDS);
  const context = createCrdtContext(kind, stamp);
  const raw = crdtNodeAt(state, path);
  const node = fieldEpoch(raw) ? raw.$epoch.node : raw;
  if (value === undefined) {
    if (node === undefined || node === null) return {};
    const leaf = {
      $epoch: { time: stamp.time, replica: stamp.replica, node: null },
    };
    return wrapCrdtPath(state, path, leaf);
  }
  if (kind === 'map') {
    const leaf = changeMap(node, value, context, change);
    return wrapCrdtPath(state, path, leaf);
  }
  const body = crdtBodyAt(state, path, context.tag);
  const leaf = LEAF_CHANGES[kind](body, value, context);
  return wrapCrdtPath(state, path, leaf);
};

const setAdd = (state, path, kind, values, stamp) => {
  checkCrdtPath(path);
  checkCrdtKind(kind, SET_KINDS);
  const context = createCrdtContext(kind, stamp);
  const body = crdtBodyAt(state, path, context.tag);
  return wrapCrdtPath(state, path, editSet(body, values, context, 'add'));
};

const setRemove = (state, path, kind, values, stamp) => {
  checkCrdtPath(path);
  checkCrdtKind(kind, SET_KINDS);
  if (kind === 'g-set') throw new RangeError('G-Set values cannot be removed');
  const context = createCrdtContext(kind, stamp);
  const body = crdtBodyAt(state, path, context.tag);
  return wrapCrdtPath(state, path, editSet(body, values, context, 'remove'));
};

const checkRgaRange = (index, count, length) => {
  const isIndex = Number.isSafeInteger(index) && index >= 0;
  const isCount = Number.isSafeInteger(count) && count >= 0;
  if (!isIndex || !isCount || index + count > length) {
    throw new RangeError('RGA index out of range');
  }
};

const rgaInsert = (state, path, index, values, stamp) => {
  checkCrdtPath(path);
  checkCrdtValues(values);
  const context = createCrdtContext('rga', stamp);
  const body = crdtBodyAt(state, path, '$rga');
  const sequence = body === null ? [] : rgaSequence(body);
  checkRgaRange(index, 0, sequence.length);
  const anchor = anchorOf(sequence, index);
  const items = rgaItems(anchor, values, context.nextDot);
  return wrapCrdtPath(state, path, rgaLeaf(items, []));
};

const emptyMutable = () => ({ life: {}, fields: {} });

const isPresent = (state) => materialize(state.life ?? {}).present === true;

// Live data of a mutable record state, null when deleted or never written
const mutableData = (state) =>
  isPresent(state) ? materialize(state.fields ?? {}) : null;

const assign = (fields, stamp) => {
  checkCrdtStamp(stamp);
  const { time, replica } = stamp;
  const delta = {};
  const keys = Object.keys(fields);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    const field = fields[key];
    if (field === undefined) continue;
    if (!isCrdtField(key, true)) throw new TypeError('Invalid field name');
    const value = copyJson(field);
    delta[key] = { $lww: { value, time, replica } };
  }
  return delta;
};

// Each replica raises only its own entry: a delta carries the new total
// for this replica, so it can be merged many times and in any order
const increment = (state, path, amount, replica) => {
  checkCrdtPath(path);
  if (!Number.isSafeInteger(amount)) {
    throw new TypeError('Counter amount must be a safe integer');
  }
  if (!isReplica(replica)) throw new TypeError('Invalid CRDT replica');
  const body = crdtBodyAt(state, path, '$counter');
  return wrapCrdtPath(state, path, counterDelta(body, amount, replica));
};

const leafTag = (node) => {
  const keys = Object.keys(node);
  const tag = keys.length === 1 ? keys[0] : '';
  return Object.hasOwn(TAG_KINDS, tag) ? tag : '';
};

const isCrdtMap = (map, depth, isRoot) => {
  if (!isPlainObject(map) || depth > CRDT_MAX_DEPTH) return false;
  const keys = Object.keys(map);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    const node = map[key];
    if (!isCrdtField(key, isRoot) || !isPlainObject(node)) return false;
    let value = node;
    const epoch = fieldEpoch(node);
    if (Object.hasOwn(node, '$epoch')) {
      if (
        !hasExactKeys(node, ['$epoch']) ||
        !hasExactKeys(epoch, ['time', 'replica', 'node'])
      ) {
        return false;
      }
      if (!isCrdtTime(epoch.time) || !isReplica(epoch.replica)) return false;
      value = epoch.node;
      if (value === null) continue;
      if (!isPlainObject(value)) return false;
    }
    const tag = leafTag(value);
    if (key === LIFE_FIELD && tag !== '$lww') return false;
    const valid = tag
      ? LEAF_OPS[tag].isBody(value[tag])
      : isCrdtMap(value, depth + 1, false);
    if (!valid) return false;
  }
  return true;
};

// Deltas and states share one format: maps of tagged leaves; anything
// malformed is rejected before it reaches a join
const isDelta = (delta) => isCrdtMap(delta, 0, true);

// revisions.js

const REVISION_DOMAIN = 'gs:revision:1';
const REVISION_NODE_KEYS = ['parents', 'kind', 'schema', 'data'];
const REVISION_MAX_PARENTS = 16;
const REVISION_DEFAULTS = {
  maxDepth: 16,
  maxDeltaBytes: 262144,
  snapshotFactor: 1.5,
  maxSearch: 1024,
};
const REVISION_ABSENT = Symbol('absent');
// Merge base search marks: reached from left, from right, below a common
const REVISION_LEFT = 1;
const REVISION_RIGHT = 2;
const REVISION_BOTH = 3;
const REVISION_STALE = 4;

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

const hasRevisionShape = (node) =>
  hasExactKeys(node, REVISION_NODE_KEYS) &&
  isSortedHashes(node.parents) &&
  isSchemaVersion(node.schema);

const isRevisionNode = (node) => {
  if (!hasRevisionShape(node)) return false;
  if (node.kind === 'snapshot') return isRevisionState(node.data);
  const isDelta = node.kind === 'delta' && node.parents.length === 1;
  return isDelta && Array.isArray(node.data) && node.data.every(isRevisionOp);
};

const validateNode = async (hash, node, identity) => {
  if (!isDigest(hash)) throw new TypeError('Invalid revision hash');
  if (!isRevisionNode(node)) throw new TypeError('Invalid revision node');
  const expected = await revisionId(identity, node);
  if (expected !== hash) throw new TypeError('Revision digest mismatch');
};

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

// Nodes are content-addressed and immutable: one operation reads each once
const memoLoad = (load) => {
  const loaded = new Map();
  return (hash) => {
    if (!loaded.has(hash)) loaded.set(hash, load(hash));
    return loaded.get(hash);
  };
};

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
  const { parents, schema } = snapshot;
  return { parents, kind: 'delta', schema, data: ops };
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
    if (node === null) throw new Error(`Unknown revision parent ${parents[i]}`);
    nodes.push(node);
  }
  return nodes;
};

const createRevision = async (
  identity,
  state,
  parents,
  schema,
  load,
  config,
) => {
  if (!isRevisionState(state)) {
    throw new TypeError('Invalid versioned record state');
  }
  if (!isSchemaVersion(schema)) throw new TypeError('Invalid schema version');
  const limits = revisionLimits(config);
  const sorted = sortRevisionParents(parents);
  const nodes = await loadRevisionParents(sorted, load);
  const snapshot = { parents: sorted, kind: 'snapshot', schema, data: state };
  const isLinear = sorted.length === 1;
  const node = isLinear
    ? await keyframeRevision(snapshot, nodes[0], load, limits)
    : snapshot;
  const hash = await revisionId(identity, node);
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
  let base = known.get(current);
  while (!base) {
    const node = await loadRevision(load, current);
    if (node === null) return null;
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
  return { state, depth, bytes: total };
};

const NO_STATES = new Map();

const reconstruct = async (hash, load, config) => {
  const rebuilt = await rebuildRevision(hash, load, NO_STATES, config);
  return rebuilt === null ? null : rebuilt.state;
};

// Walk an already ordered graph using links, keeping full states only for
// upcoming deltas. A wide fork can reload an evicted base from its keyframe.
const replayRevisions = async (order, links, load, visit, config) => {
  const uses = new Map();
  for (const { kind, parents } of links.values()) {
    if (kind === 'delta') uses.set(parents[0], (uses.get(parents[0]) ?? 0) + 1);
  }
  const states = new Map();
  for (const hash of order) {
    if (!links.has(hash)) continue;
    const node = await load(hash);
    if (!node) return false;
    const read = (candidate) => (candidate === hash ? node : load(candidate));
    const rebuilt = await rebuildRevision(hash, read, states, config);
    if (!rebuilt) return false;
    await visit(hash, node, rebuilt);
    if (node.kind === 'delta') {
      const [parent] = node.parents;
      const left = uses.get(parent) - 1;
      if (left === 0) states.delete(parent);
      uses.set(parent, left);
    }
    if (uses.has(hash)) {
      if (states.size >= REVISION_DEFAULTS.maxDepth) {
        states.delete(states.keys().next().value);
      }
      states.set(hash, rebuilt);
    }
  }
  return true;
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

const isCompleteRevision = (node, nodes, complete, boundary) => {
  const { parents } = node;
  const isCut = isKeyframe(node);
  for (let i = 0; i < parents.length; i++) {
    const parent = parents[i];
    if (complete.has(parent)) continue;
    const isCompacted = !nodes.has(parent) && boundary.has(parent);
    if (!isCut || !isCompacted) return false;
  }
  return true;
};

// nodes: Map hash -> { parents, kind }; boundaries: compacted parents of
// keyframe snapshots. A node missing a dependency stays unreadable without
// hiding the parent it would cover, and a merge with incomplete branches
// cannot hide them either
const describeGraph = (nodes, boundaries = []) => {
  const boundary = new Set(boundaries);
  const ids = Array.from(nodes.keys()).sort();
  const children = new Map();
  const waiting = new Map();
  const missing = new Set();
  const order = [];
  for (let i = 0; i < ids.length; i++) {
    const id = ids[i];
    const { parents } = nodes.get(id);
    let count = 0;
    for (let j = 0; j < parents.length; j++) {
      const parent = parents[j];
      if (!nodes.has(parent)) {
        if (!boundary.has(parent)) missing.add(parent);
        continue;
      }
      count++;
      const list = children.get(parent);
      if (list === undefined) children.set(parent, [id]);
      else list.push(id);
    }
    waiting.set(id, count);
    if (count === 0) order.push(id);
  }
  const complete = new Set();
  const covered = new Set();
  for (let i = 0; i < order.length; i++) {
    const id = order[i];
    const node = nodes.get(id);
    if (isCompleteRevision(node, nodes, complete, boundary)) {
      complete.add(id);
      for (const parent of node.parents) covered.add(parent);
    }
    const list = children.get(id) ?? [];
    for (let j = 0; j < list.length; j++) {
      const child = list[j];
      const count = waiting.get(child) - 1;
      waiting.set(child, count);
      if (count === 0) order.push(child);
    }
  }
  const isAcyclic = order.length === ids.length;
  if (!isAcyclic) throw new Error('Revision graph has a cycle');
  const isHead = (id) => complete.has(id) && !covered.has(id);
  const heads = ids.filter(isHead);
  const incomplete = complete.size !== ids.length;
  return { heads, incomplete, order, missing: Array.from(missing).sort() };
};

const isActiveMark = (mark) => (mark & REVISION_STALE) === 0;

const liveCommons = (commons, flags) => {
  const live = [];
  for (const hash of commons) {
    if (isActiveMark(flags.get(hash))) live.push(hash);
  }
  return live;
};

const hasLiveMissing = (missing, flags) => {
  for (const hash of missing) {
    if (isActiveMark(flags.get(hash))) return true;
  }
  return false;
};

// Paint-down search: marks spread from both heads, a node reached from both
// is a common ancestor and marks everything below it stale. The walk stops
// once nothing active is left and the candidates are settled, so it does not
// scan history below the lowest common ancestors
const findMergeBase = async (left, right, heads, load, maxSearch) => {
  const nodes = new Map();
  nodes.set(left, heads.left);
  nodes.set(right, heads.right);
  const flags = new Map();
  const pending = new Set();
  const queue = [];
  const commons = new Set();
  const missing = new Set();
  let active = 0;
  const enqueue = (hash, mark) => {
    const before = flags.get(hash) ?? 0;
    const after = before | mark;
    if (after === before) return;
    flags.set(hash, after);
    if (!pending.has(hash)) {
      pending.add(hash);
      queue.push(hash);
      if (isActiveMark(after)) active++;
    } else if (isActiveMark(before) && !isActiveMark(after)) {
      active--;
    }
  };
  const isSettled = () => {
    if (active > 0) return false;
    const isSingle = liveCommons(commons, flags).length <= 1;
    return isSingle && !hasLiveMissing(missing, flags);
  };
  enqueue(left, REVISION_LEFT);
  enqueue(right, REVISION_RIGHT);
  let cursor = 0;
  while (cursor < queue.length && !isSettled()) {
    const hash = queue[cursor];
    cursor++;
    pending.delete(hash);
    const mark = flags.get(hash);
    if (isActiveMark(mark)) active--;
    if (!nodes.has(hash)) {
      if (nodes.size >= maxSearch) return { base: null, reason: 'limit' };
      nodes.set(hash, await loadRevision(load, hash));
    }
    const node = nodes.get(hash);
    if (node === null) {
      missing.add(hash);
      continue;
    }
    const isCommon =
      (mark & REVISION_BOTH) === REVISION_BOTH && isActiveMark(mark);
    if (isCommon) commons.add(hash);
    const inherited = isCommon ? mark | REVISION_STALE : mark;
    for (let i = 0; i < node.parents.length; i++) {
      enqueue(node.parents[i], inherited);
    }
  }
  if (hasLiveMissing(missing, flags)) return { base: null, reason: 'missing' };
  const candidates = liveCommons(commons, flags);
  if (candidates.length === 0) return { base: null, reason: 'unrelated' };
  if (candidates.length > 1) return { base: null, reason: 'ambiguous' };
  return { base: candidates[0], reason: '' };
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
  const heads = { left: leftNode, right: rightNode };
  const search = await findMergeBase(
    left,
    right,
    heads,
    config?.loadLink ?? load,
    limits.maxSearch,
  );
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

const checkKnownRevisions = (nodes, hashes) => {
  for (let i = 0; i < hashes.length; i++) {
    if (!nodes.has(hashes[i])) {
      throw new Error(`Unknown revision ${hashes[i]}`);
    }
  }
};

// Deltas and merges cannot be planned around a dependency that is absent
const hasMissingDependency = (nodes) => {
  for (const node of nodes.values()) {
    if (isKeyframe(node)) continue;
    for (let i = 0; i < node.parents.length; i++) {
      if (!nodes.has(node.parents[i])) return true;
    }
  }
  return false;
};

const revisionAncestry = (nodes, hashes) => {
  const seen = new Set();
  const stack = hashes.slice();
  while (stack.length > 0) {
    const hash = stack.pop();
    if (seen.has(hash) || !nodes.has(hash)) continue;
    seen.add(hash);
    const { parents } = nodes.get(hash);
    for (let i = 0; i < parents.length; i++) stack.push(parents[i]);
  }
  return seen;
};

const lowestCommon = (nodes, left, right) => {
  const ours = revisionAncestry(nodes, [left]);
  const shared = [];
  for (const hash of revisionAncestry(nodes, [right])) {
    if (ours.has(hash)) shared.push(hash);
  }
  const superseded = new Set();
  for (let i = 0; i < shared.length; i++) {
    const { parents } = nodes.get(shared[i]);
    for (let j = 0; j < parents.length; j++) superseded.add(parents[j]);
  }
  return shared.filter((hash) => !superseded.has(hash));
};

// Competing heads keep their merge bases so they stay mergeable
const mergeBases = (nodes, heads) => {
  let bases = [];
  for (let i = 0; i < heads.length; i++) {
    for (let j = i + 1; j < heads.length; j++) {
      bases = bases.concat(lowestCommon(nodes, heads[i], heads[j]));
    }
  }
  return bases;
};

const compactPlan = (nodes, heads, retain = [], boundaries = []) => {
  checkKnownRevisions(nodes, heads);
  checkKnownRevisions(nodes, retain);
  if (hasMissingDependency(nodes)) return { remove: [], boundaries: [] };
  // An advertised head may have a competing branch that has not arrived.
  // Never discard that branch or detach the paths to its merge base.
  const graph = describeGraph(nodes, boundaries);
  const { order } = graph;
  if (graph.heads.some((hash) => !heads.includes(hash))) {
    return { remove: [], boundaries: [] };
  }
  const keep = new Set(retain.concat(mergeBases(nodes, heads)));
  for (let i = 0; i < order.length; i++) {
    const id = order[i];
    if (nodes.get(id).parents.some((parent) => keep.has(parent))) keep.add(id);
  }
  for (const head of heads) keep.add(head);
  for (let i = order.length - 1; i >= 0; i--) {
    const id = order[i];
    if (!keep.has(id)) continue;
    const node = nodes.get(id);
    if (isKeyframe(node)) continue;
    for (let j = 0; j < node.parents.length; j++) keep.add(node.parents[j]);
  }
  const remove = order.filter((id) => !keep.has(id));
  const boundary = new Set();
  for (const id of keep) {
    const { parents } = nodes.get(id);
    for (let i = 0; i < parents.length; i++) {
      if (!keep.has(parents[i])) boundary.add(parents[i]);
    }
  }
  return { remove, boundaries: Array.from(boundary).sort() };
};

// journal.js

const JOURNAL_FOLDER = 'journal';
const JOURNAL_DOMAIN = 'gs:journal:1';
const SEGMENT_ENTRIES = 64;
const PAGE_BYTES = 1024 * 1024;
const JOURNAL_DEFAULTS = {
  journalEntries: 2048,
  journalAgeMs: 7 * 86400000,
  journalBytes: 16 * 1024 * 1024,
};

const segmentOf = (seq) => Math.floor((seq - 1) / SEGMENT_ENTRIES);

const segmentName = (segment) => `changes-${segment}.json`;

const segmentNumber = (name) => {
  const match = /^changes-(0|[1-9]\d*)\.json$/.exec(name);
  const segment = match ? Number(match[1]) : -1;
  return Number.isSafeInteger(segment) ? segment : -1;
};

// A segment keeps each entry's canonical and JSON text, so an append
// serializes only its own entry
const entryText = (entry, json = JSON.stringify(entry)) => ({
  canonical: canonicalItem(entry, 2),
  json,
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
  isUuid(entry.id) &&
  typeof entry.entity === 'string' &&
  typeof entry.scope === 'string' &&
  typeof entry.strategy === 'string' &&
  typeof entry.kind === 'string' &&
  typeof entry.deleted === 'boolean' &&
  typeof entry.local === 'boolean';

class JournalItem {
  entry = null;
  bytes = 0;

  constructor(entry, bytes) {
    this.entry = entry;
    this.bytes = bytes;
  }
}

class Journal {
  #files = null;
  #limit = 0;
  #ageMs = 0;
  #maxBytes = 0;
  #items = new Map();
  #lastSegment = [];
  #size = 0;
  #loading = null;
  #isUsable = true;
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

  async #readSegment(segment) {
    const text = await this.#files.read(JOURNAL_FOLDER, segmentName(segment));
    return text === undefined ? null : JSON.parse(text);
  }

  async #load(expected) {
    const marker = await this.#files.read(JOURNAL_FOLDER, 'epoch.json');
    const names = await this.#files.list(JOURNAL_FOLDER);
    const segments = names.map(segmentNumber).filter((n) => n >= 0);
    segments.sort((a, b) => a - b);
    const oldest = segmentOf(Math.max(1, expected - this.#limit + 1));
    const retained = segments.filter((segment) => segment >= oldest);
    let isValid = marker !== undefined;
    try {
      const state = isValid ? JSON.parse(marker) : null;
      this.epoch = state?.epoch ?? '';
      this.sequence = state?.start ?? 0;
      const start = this.sequence;
      if (
        !isUuid(this.epoch) ||
        !Number.isSafeInteger(start) ||
        start < 0 ||
        start > expected
      ) {
        isValid = false;
      }
      let hasEntries = false;
      const reads = isValid ? retained.map((n) => this.#readSegment(n)) : [];
      const loaded = await Promise.all(reads);
      for (let i = 0; isValid && i < retained.length; i++) {
        const segment = retained[i];
        const contents = loaded[i];
        if (contents?.epoch !== this.epoch) continue;
        const { entries, checksum } = contents;
        const isArray =
          Array.isArray(entries) &&
          entries.length > 0 &&
          entries.length <= SEGMENT_ENTRIES;
        if (!isArray || !entries.every(isJournalEntry)) {
          isValid = false;
          break;
        }
        const texts = entries.map((entry) => entryText(entry));
        const hash = await segmentChecksum(this.epoch, segment, texts);
        if (checksum !== hash) {
          isValid = false;
          break;
        }
        if (!hasEntries) {
          const first = entries[0].seq;
          // Retention may remove earlier segments, but not a gap inside one.
          this.sequence = Math.max(start, segment * SEGMENT_ENTRIES);
          if (first !== this.sequence + 1) {
            isValid = false;
            break;
          }
          hasEntries = true;
        }
        for (let j = 0; j < entries.length; j++) {
          const entry = entries[j];
          const isNext = entry.seq === this.sequence + 1;
          if (!isNext || segmentOf(entry.seq) !== segment) {
            isValid = false;
            break;
          }
          this.#keep(entry, textCost(texts[j].json));
        }
        this.#lastSegment = texts;
      }
    } catch {
      isValid = false;
    }
    if (!isValid || this.sequence !== expected) await this.#reset(expected);
    else await this.#discard(segments);
  }

  async #reset(sequence) {
    this.epoch = createUuid();
    this.sequence = sequence;
    this.#clear();
    this.#isUsable = true;
    const marker = JSON.stringify({ epoch: this.epoch, start: sequence });
    await this.#files.write(JOURNAL_FOLDER, 'epoch.json', marker);
    const names = await this.#files.list(JOURNAL_FOLDER);
    for (let i = 0; i < names.length; i++) {
      const name = names[i];
      if (segmentNumber(name) >= 0) {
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
    const item = new JournalItem(entry, bytes);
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

  #invalidate(seq) {
    this.#isUsable = false;
    this.sequence = seq;
    this.#clear();
    this.epoch = createUuid();
  }

  async append(entry) {
    await this.#loading;
    if (!isJournalEntry(entry) || entry.seq !== this.sequence + 1) {
      throw new Error('Out-of-order journal update');
    }
    // A large mutable delta is optional: readers fall back to the full state
    const maxEntryBytes = this.#maxBytes / 64;
    let json = JSON.stringify(entry);
    if (entry.delta !== undefined && textCost(json) > maxEntryBytes) {
      entry = { ...entry };
      delete entry.delta;
      json = JSON.stringify(entry);
    }
    const bytes = textCost(json);
    if (!this.#isUsable || bytes > maxEntryBytes) {
      await this.#reset(entry.seq);
      return;
    }
    const segment = segmentOf(entry.seq);
    const before = segmentOf(Math.max(1, this.#earliest));
    try {
      const isNewSegment = segment !== segmentOf(this.sequence);
      const previous = isNewSegment ? [] : this.#lastSegment;
      const texts = previous.concat([entryText(entry, json)]);
      const { epoch } = this;
      const checksum = await segmentChecksum(epoch, segment, texts);
      const text = segmentFile(epoch, texts, checksum);
      await this.#files.write(JOURNAL_FOLDER, segmentName(segment), text);
      this.#lastSegment = texts;
      this.#keep(entry, bytes);
      const after = segmentOf(Math.max(1, this.#earliest));
      for (let index = before; index < after; index++) {
        await this.#files.remove(JOURNAL_FOLDER, segmentName(index));
      }
    } catch (error) {
      this.#invalidate(entry.seq);
      throw error;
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
    if (!this.#isUsable || cursor?.epoch !== this.epoch) return true;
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
    for (const item of this.#items.values()) {
      const { entry, bytes } = item;
      if (entry.seq <= seq) continue;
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

const RECORD_FORMAT = 1;
const RECORDS_FOLDER = 'records';
const REVISIONS_FOLDER = 'revisions';
const STATE_FOLDER = 'state';
const HEADER_PREFIX = '{"meta":';
const STATE_SEPARATOR = ',\n"state":';
const STRATEGIES = ['mutable', 'immutable', 'versioned'];
const RECORD_ENTITY_NAME = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const RECORD_DOMAIN = 'gs:record:1';
const BOUNDARY_DOMAIN = 'gs:revision:boundary:1';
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
    sync: fields.sync ?? 'sync',
    audit: fields.audit ?? null,
    audited: fields.audited,
    encrypted: fields.encrypted ?? null,
    ...proof,
    checksum: fields.checksum ?? '',
  };
};

// A versioned record with competing heads has no single current value
const isConflicted = (meta) =>
  meta.strategy === 'versioned' && meta.heads.length > 1;

const recordFolder = (id) => `${RECORDS_FOLDER}/${shardOf(id)}`;

const nodeFolder = (id) => `${REVISIONS_FOLDER}/${shardOf(id)}/${id}`;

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
  if (!isHeader) throw new Error('Invalid record header');
  return JSON.parse(text.slice(HEADER_PREFIX.length, end));
};

const corrupted = (id, reason, cause) =>
  codedError('ECORRUPT', `Record ${id} is corrupted: ${reason}`, { cause });

const checkMeta = (meta, id) => {
  if (!isPlainObject(meta)) throw corrupted(id, 'metadata');
  if (meta.id !== id || !isUuid(meta.id)) throw corrupted(id, 'identity');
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
  if (sync !== 'local' && sync !== 'sync') throw corrupted(id, 'policy');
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

const loadRecordKey = async (keys, id, version) => {
  try {
    const key = await keys?.load(id, { version });
    if (key?.purpose !== 'data' || !key.secretKey) throw recordKeyError(id);
    return key;
  } catch (cause) {
    if (cause.code === 'EKEY') throw cause;
    throw recordKeyError(id, cause);
  }
};

const sealRecordValue = (key, state, context) =>
  sealText(key.secretKey, state, context);

const openRecordValue = async (key, frame, context) => {
  try {
    return await openText(key.secretKey, frame, context);
  } catch (cause) {
    throw corrupted(context.id ?? context.meta.id, 'encryption tag', cause);
  }
};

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

class RecordFiles {
  #files = null;
  #cache = new Map();
  #cacheLimit = 0;
  #cacheBytes = 0;
  #byteLimit = 0;
  #keys = null;
  #entities = null;
  #verifyRecord = null;
  #verifyAudit = null;

  constructor(files, options = {}) {
    this.#files = files;
    this.#cacheLimit = options.cacheEntries ?? 256;
    this.#byteLimit = options.cacheBytes ?? 8 * 1024 * 1024;
    this.#keys = options.keys ?? null;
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
      this.#forget(this.#cache.keys().next().value);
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

  async read(id, stored) {
    if (!isUuid(id)) return null;
    const cached = this.#cache.get(id);
    if (cached) {
      this.#cache.delete(id);
      this.#cache.set(id, cached);
      return cached.envelope;
    }
    let text = stored;
    if (text === undefined) {
      text = await this.#files.read(recordFolder(id), `${id}.json`);
    }
    const envelope = text === undefined ? null : await this.#open(text, id);
    await this.#verifyAudit?.(id, envelope);
    if (envelope !== null) this.#remember(envelope, text.length * 2);
    return envelope;
  }

  async inspect(id) {
    const text = await this.#files.read(recordFolder(id), `${id}.json`);
    return text === undefined ? null : this.#open(text, id);
  }

  async #open(text, id) {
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
      const { version, frame } = state;
      const key = await loadRecordKey(this.#keys, policy, version);
      value = await openRecordValue(key, frame, recordContext(meta, version));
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
      const key = await loadRecordKey(this.#keys, meta.encrypted);
      const { version } = key;
      const frame = await sealRecordValue(
        key,
        value,
        recordContext(meta, version),
      );
      stored = { version, frame };
      storedText = undefined;
    }
    meta.checksum = await recordChecksum(meta, stored, storedText);
    return { meta, state: value, stored };
  }

  async prepareWrite(envelope, audit) {
    const { meta, state, stored } = envelope;
    meta.audit = audit;
    checkMeta(meta, meta.id);
    const verified = { meta, state };
    await this.#verifyRecord?.(verified);
    return {
      envelope: freezeRecord(verified),
      text: serializeRecord(meta, stored),
    };
  }

  async write({ envelope, text }, signal) {
    const { id } = envelope.meta;
    await this.#files.write(recordFolder(id), `${id}.json`, text, { signal });
    this.#remember(envelope, text.length * 2);
  }

  async evict(id, signal) {
    signal?.throwIfAborted();
    await this.#files.remove(recordFolder(id), `${id}.json`);
    this.#forget(id);
  }

  async boundaries(id) {
    if (!isUuid(id)) throw new TypeError('Invalid record id');
    const text = await this.#files.read(nodeFolder(id), 'boundaries.json');
    if (text === undefined) return [];
    const { parents, checksum } = JSON.parse(text);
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
    await this.#files.write(
      nodeFolder(id),
      'boundaries.json',
      JSON.stringify({ parents, checksum }),
    );
  }

  async purgeNodes(id) {
    const hashes = await this.listNodes(id);
    for (const hash of hashes) await this.removeNode(id, hash);
    await this.#files.remove(nodeFolder(id), 'boundaries.json');
  }

  async readNode(id, hash, record) {
    if (!isUuid(id) || !isDigest(hash)) return null;
    const text = await this.#files.read(nodeFolder(id), `${hash}.json`);
    if (text === undefined) return null;
    const meta = record ?? (await this.read(id))?.meta;
    if (!meta) return null;
    const identity = { id, entity: meta.entity, scope: meta.scope };
    const policy = this.#policy(identity.entity);
    try {
      const stored = JSON.parse(text);
      let node = stored;
      if (policy) {
        const { version, schema, frame } = stored;
        if (
          typeof frame !== 'string' ||
          !Number.isSafeInteger(version) ||
          version < 1 ||
          Object.keys(stored).length !== 3
        ) {
          throw corrupted(id, 'encrypted revision');
        }
        const key = await loadRecordKey(this.#keys, policy, version);
        const context = nodeContext(identity, hash, policy, version, schema);
        node = await openRecordValue(key, frame, context);
      }
      await validateNode(hash, node, identity);
      return node;
    } catch (cause) {
      if (cause.code === 'EKEY' || cause.code === 'ECORRUPT') throw cause;
      throw corrupted(id, `revision ${hash}`, cause);
    }
  }

  async writeNode(id, hash, node, record) {
    const meta = record ?? (await this.read(id))?.meta;
    if (!meta) throw corrupted(id, 'missing revision owner');
    const identity = { id, entity: meta.entity, scope: meta.scope };
    await validateNode(hash, node, identity);
    const policy = this.#policy(identity.entity);
    let stored = node;
    if (policy) {
      const key = await loadRecordKey(this.#keys, policy);
      const { version } = key;
      const { schema } = node;
      const context = nodeContext(identity, hash, policy, version, schema);
      const frame = await sealRecordValue(key, node, context);
      stored = { version, schema, frame };
    }
    const text = JSON.stringify(stored);
    await this.#files.write(nodeFolder(id), `${hash}.json`, text);
  }

  async removeNode(id, hash) {
    if (!isUuid(id) || !isDigest(hash)) return;
    await this.#files.remove(nodeFolder(id), `${hash}.json`);
  }

  async listNodes(id) {
    if (!isUuid(id)) return [];
    const names = await this.#files.list(nodeFolder(id));
    const hashes = [];
    for (let i = 0; i < names.length; i++) {
      const hash = jsonStem(names[i]);
      if (isDigest(hash)) hashes.push(hash);
    }
    return hashes;
  }

  // Walk only the ancestry named by the selected record. Keep graph links in
  // memory, while node values remain in their immutable files. A walk for
  // targets ends once all are found; a caller's loader shares its reads.
  async loadNodes(id, options = {}) {
    const { heads, owner, limit = Infinity, targets, boundaries } = options;
    const nodes = new Map();
    const meta = owner ?? (await this.read(id))?.meta;
    if (!meta) return nodes;
    const load = options.load ?? ((hash) => this.readNode(id, hash, meta));
    let markers = boundaries;
    if (!markers) markers = await this.boundaries(id);
    const cuts = new Set(markers);
    const pending = new Set(heads ?? meta.heads);
    const missing = new Set(targets);
    for (const hash of pending) {
      if (pending.size > limit) {
        throw new RangeError('Revision traversal limit');
      }
      const node = await load(hash);
      if (!node) continue;
      nodes.set(hash, { kind: node.kind, parents: node.parents });
      if (missing.delete(hash) && missing.size === 0) break;
      if (!isKeyframe(node) || !cuts.has(node.parents[0])) {
        for (const parent of node.parents) pending.add(parent);
      }
    }
    return nodes;
  }

  // Whether every target is an ancestor of the record's heads, or one of them
  async reaches(meta, targets, load = undefined) {
    const options = { owner: meta, targets, load };
    const nodes = await this.loadNodes(meta.id, options);
    return targets.every((hash) => nodes.has(hash));
  }

  // Header-only scan in (shard, id) order; `after` is a previous scan key
  async *scan(after = '', withText = false, uuidAfter = undefined) {
    const start = after ? shardOf(after) : '';
    for (let i = 0; i < HEX.length; i++) {
      const shard = HEX[i];
      if (shard < start) continue;
      const folder = `${RECORDS_FOLDER}/${shard}`;
      const { names, read } = await readFolder(this.#files, folder);
      names.sort();
      for (let j = 0; j < names.length; j += RECORD_SCAN_BATCH) {
        const page = names.slice(j, j + RECORD_SCAN_BATCH).filter((name) => {
          const id = jsonStem(name);
          return (
            isUuid(id) &&
            shardOf(id) === shard &&
            (shard !== start || id > after) &&
            (uuidAfter === undefined || id > uuidAfter)
          );
        });
        const texts = await Promise.all(page.map(read));
        for (let k = 0; k < page.length; k++) {
          const text = texts[k];
          if (text === undefined) continue;
          const id = jsonStem(page[k]);
          try {
            const meta = parseHeader(text);
            checkMeta(meta, id);
            yield withText ? { meta, text } : meta;
          } catch (cause) {
            if (cause.code === 'ECORRUPT') throw cause;
            throw corrupted(id, 'header', cause);
          }
        }
      }
    }
  }

  async readJson(name) {
    const text = await this.#files.read(STATE_FOLDER, name);
    return text === undefined ? null : JSON.parse(text);
  }

  async writeJson(name, value, signal) {
    await this.#files.write(STATE_FOLDER, name, JSON.stringify(value), {
      signal,
    });
  }
}

// schema.js

const DEFAULT_ENTITY = 'record';
const SCALAR_TYPES = ['string', 'number', 'boolean', 'json', 'object', 'array'];
const ENTITY_STRATEGIES = ['mutable', 'immutable', 'versioned'];
const SIGN_POLICIES = [false, 'optional', 'required'];
const ARRAY_CRDTS = ['g-set', 'or-set', 'aw-set', 'rw-set', 'mv', 'rga'];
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
const VIEW_FIELDS = [
  'id',
  'entity',
  'revision',
  'isDeleted',
  'data',
  'delta',
  'save',
  'delete',
  'refresh',
  'dispose',
  'on',
  'off',
  'readField',
  'writeField',
  'applyCommit',
  'applyDelete',
];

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

const checkFieldName = (name) => {
  const isReserved = RESERVED_KEYS.includes(name) || VIEW_FIELDS.includes(name);
  if (
    typeof name !== 'string' ||
    !SCHEMA_NAME.test(name) ||
    isReserved ||
    Object.hasOwn(Object.prototype, name)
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
  sync = 'sync';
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
    this.sync = options.sync ?? 'sync';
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

const checkEntity = (entity, names) => {
  if (!ENTITY_STRATEGIES.includes(entity.strategy)) {
    throw schemaError(`Unknown strategy of ${entity.name}`);
  }
  const isVersion = Number.isSafeInteger(entity.version) && entity.version > 0;
  if (!isVersion) throw schemaError(`Invalid version of ${entity.name}`);
  if (!SIGN_POLICIES.includes(entity.sign)) {
    throw schemaError(`Invalid signature policy of ${entity.name}`);
  }
  if (entity.sync !== 'sync' && entity.sync !== 'local') {
    throw schemaError(`Invalid sync policy of ${entity.name}`);
  }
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
  if (!field.many) return isUuid(value);
  return Array.isArray(value) && value.every(isUuid);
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

const VIEW_EVENTS = ['change', 'delete'];

const conflictError = (message) => codedError('ECONFLICT', message);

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
    if (!isUuid(id) || typeof entity !== 'string') {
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

  async record() {
    const view = await this.#storage.record(this.#id);
    if (view && view.entity !== this.#entity) return null;
    return view;
  }

  toJSON() {
    return this.#id;
  }
}

const toReference = (storage, field, id) => {
  if (id === undefined) return id;
  if (!isUuid(id)) return null;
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
  #listeners = new Map();
  #isDeleted = false;
  #isConflicted = false;

  constructor(storage, entity, snapshot) {
    this.#storage = storage;
    this.#entity = entity;
    this.#id = snapshot.id;
    this.#revision = snapshot.revision;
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
    if (this.#isConflicted) {
      throw conflictError(`Record ${this.#id} has competing heads`);
    }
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
    if (this.#isDeleted) throw new Error(`Record ${this.#id} is deleted`);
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
        if (isUuid(item)) return item;
        const isReference = item instanceof Reference || item instanceof Record;
        if (isReference && item.entity === field.reference) return item.id;
        throw new TypeError('Expected a record, reference or id');
      };
      next = field.many ? value.map(convert) : convert(value);
    }
    const assigned = next === undefined ? undefined : copyJson(next);
    if (this.#pending.size === 0) this.#baseRevision = this.#revision;
    this.#pending.set(name, { value: assigned });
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
    const result = {};
    for (const entry of this.#pending) {
      const { value } = entry[1];
      result[entry[0]] = value === undefined ? undefined : copyJson(value);
    }
    return result;
  }

  async save() {
    this.#assertResolved();
    if (this.#pending.size === 0) return this.#revision;
    const snapshot = new Map(this.#pending);
    const delta = this.delta();
    const options = { revision: this.#baseRevision, entity: this.entity };
    const revision = await this.#storage.update(this.#id, delta, options);
    if (revision === false) {
      throw conflictError(`Record ${this.#id} changed concurrently`);
    }
    for (const entry of snapshot) {
      const name = entry[0];
      const isUnchanged = this.#pending.get(name) === entry[1];
      if (isUnchanged) this.#pending.delete(name);
    }
    this.#baseRevision = this.#pending.size === 0 ? null : revision;
    return revision;
  }

  async delete() {
    const options = { entity: this.entity, revision: this.#revision };
    return this.#storage.delete(this.#id, options);
  }

  async refresh() {
    let snapshot;
    try {
      snapshot = await this.#storage.readRecord(this.#id);
    } catch (error) {
      if (error?.code === 'ECONFLICT') this.#isConflicted = true;
      throw error;
    }
    if (snapshot) this.applyCommit(snapshot);
    else this.applyDelete();
  }

  applyCommit(snapshot, event) {
    const isConflicted =
      this.#entity.strategy === 'versioned' &&
      (snapshot.data === null || snapshot.heads?.length > 1);
    const isCurrent =
      this.#revision === snapshot.revision &&
      this.#isConflicted === isConflicted &&
      !this.#isDeleted;
    if (isCurrent) return;
    this.#isDeleted = false;
    this.#isConflicted = isConflicted;
    this.#revision = snapshot.revision;
    this.#data = isConflicted ? null : copyJson(snapshot.data);
    this.#defineExtraFields();
    this.#emit(
      'change',
      event ?? { id: this.#id, revision: snapshot.revision },
    );
  }

  applyDelete(event) {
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
    this.#listeners.clear();
    this.#storage.releaseView(this.#id, this);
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

  async #own(id) {
    const snapshot = await this.#storage.readRecord(id);
    return snapshot?.entity === this.#name ? snapshot : null;
  }

  async insert(data, options = {}) {
    const entity = this.#name;
    const id = await this.#storage.insert(data, { ...options, entity });
    return this.#storage.record(id);
  }

  async get(id) {
    const snapshot = await this.#own(id);
    return snapshot ? snapshot.data : null;
  }

  async has(id) {
    const snapshot = await this.#own(id);
    return snapshot !== null;
  }

  async set(id, data, options = {}) {
    return this.#storage.set(id, data, { ...options, entity: this.#name });
  }

  async update(id, delta, options = {}) {
    return this.#storage.update(id, delta, { ...options, entity: this.#name });
  }

  async delete(id) {
    const snapshot = await this.#own(id);
    if (!snapshot) return false;
    const result = await this.#storage.delete(id, { entity: this.#name });
    return result !== false;
  }

  async record(id) {
    const view = await this.#storage.record(id);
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
  if (startsWith !== null) {
    lower = head + TAG_STRING + escapeString(startsWith);
    upper = afterKeyPrefix(lower);
    isUpperOpen = true;
  } else if (range) {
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
  const unique = flags.unique === true;
  const multi = flags.multi === true;
  return { name, entity, fields: paths, unique, multi, kind };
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

const referenceOf = (description) => {
  const isObject = typeof description === 'object' && description !== null;
  if (!isObject) return null;
  if (typeof description.one === 'string') return { many: false };
  if (typeof description.many === 'string') return { many: true };
  return null;
};

const isTextField = (description) =>
  typeof description === 'object' &&
  description !== null &&
  description.text === true;

const textDefinition = (entity, textPaths) => {
  const name = `${entity}.$text`;
  const fields = textPaths;
  return { name, entity, fields, unique: false, multi: true, kind: 'text' };
};

const entityDefinitions = (entity, schema) => {
  const fields = schema.fields ?? {};
  const declared = schema.indexes ?? [];
  const definitions = [];
  const textPaths = [];
  for (let i = 0; i < declared.length; i++) {
    const definition = declaredDefinition(entity, declared[i]);
    if (definition.kind !== 'text') definitions.push(definition);
    else textPaths.push(...definition.fields);
  }
  const names = Object.keys(fields);
  for (let i = 0; i < names.length; i++) {
    const name = names[i];
    if (!isFieldName(name)) throw new TypeError(`Invalid field name ${name}`);
    const reference = referenceOf(fields[name]);
    if (reference) {
      const flags = { multi: reference.many };
      const definition = createDefinition(entity, 'reference', [[name]], flags);
      const isCovered = definitions.some(
        (item) => item.name === definition.name,
      );
      if (!isCovered) definitions.push(definition);
    }
    if (isTextField(fields[name])) textPaths.push([name]);
  }
  const unique = [];
  const seen = new Set();
  for (let i = 0; i < textPaths.length; i++) {
    const text = textPaths[i].join('.');
    if (!seen.has(text)) unique.push(textPaths[i]);
    seen.add(text);
  }
  if (unique.length > 0) definitions.push(textDefinition(entity, unique));
  return definitions;
};

const normalizeIndexes = (entities) => {
  const definitions = [];
  const names = new Set();
  for (const entity of entities.keys()) {
    const items = entityDefinitions(entity, entities.get(entity));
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

class MemoryTable {
  constructor() {
    this.entries = new Map();
    this.sorted = null;
  }

  add(key, id) {
    const ids = this.entries.get(key);
    if (ids) return void ids.add(id);
    this.entries.set(key, new Set([id]));
    if (!this.sorted) return;
    this.sorted.splice(keyIndex(this.sorted, key), 0, key);
  }

  remove(key, id) {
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

const finishLookup = (ids, limit) => {
  const truncated = ids.length > limit;
  return { ids: truncated ? ids.slice(0, limit) : ids, truncated };
};

class MemoryIndex {
  constructor(definitions) {
    this.generation = -1;
    this.byEntity = Map.groupBy(definitions, (item) => item.entity);
    this.tables = new Map();
    this.owned = new Map();
    this.sortedIds = null;
    for (let i = 0; i < definitions.length; i++) {
      this.tables.set(definitions[i].name, new MemoryTable());
    }
  }

  open() {
    return Promise.resolve();
  }

  clear() {
    this.generation = -1;
    this.owned.clear();
    this.sortedIds = null;
    for (const table of this.tables.values()) {
      table.entries.clear();
      table.sorted = null;
    }
  }

  async build(source, generation) {
    this.clear();
    try {
      const filter = { entities: this.byEntity };
      for await (const item of source.scan(filter)) {
        if (item.meta.deleted) continue;
        this.replace(item.meta.id, item.meta.entity, item.data);
      }
    } catch (error) {
      this.clear();
      throw error;
    }
    this.generation = generation;
  }

  // Touches only the keys that changed: sorted key lists splice per change
  replace(id, entity, data) {
    const old = this.owned.get(id);
    const definitions = data ? this.byEntity.get(entity) : null;
    const created = new Map();
    for (const definition of definitions ?? []) {
      created.set(definition.name, indexEntries(definition, data));
    }
    if (old) {
      for (const [name, keys] of old) {
        const table = this.tables.get(name);
        const kept = new Set(created.get(name));
        for (const key of keys) if (!kept.has(key)) table.remove(key, id);
      }
    }
    for (const [name, keys] of created) {
      const table = this.tables.get(name);
      const had = new Set(old?.get(name));
      for (const key of keys) if (!had.has(key)) table.add(key, id);
    }
    if (!!old !== created.size > 0) this.sortedIds = null;
    if (created.size > 0) this.owned.set(id, created);
    else this.owned.delete(id);
  }

  apply(change) {
    if (this.generation < 0) return false;
    this.replace(change.id, change.entity, change.after);
    if (change.generation > this.generation) {
      this.generation = change.generation;
    }
    return true;
  }

  textLookup(table, query, limit) {
    const sets = [];
    for (let i = 0; i < query.tokens.length; i++) {
      const ids = table.entries.get(encodeKey([query.tokens[i]]));
      if (ids) sets.push(ids);
      else if (query.mode !== 'or') return [];
    }
    if (query.mode === 'or') {
      const found = new Set();
      for (let i = 0; i < sets.length; i++) {
        for (const id of sets[i]) {
          if (query.after !== undefined && id <= query.after) continue;
          found.add(id);
          if (found.size > limit) return [...found];
        }
      }
      return [...found];
    }
    const smallest = sets.toSorted((a, b) => a.size - b.size);
    const ids = [];
    for (const id of smallest[0] ?? []) {
      if (query.after !== undefined && id <= query.after) continue;
      if (smallest.every((set) => set.has(id))) ids.push(id);
      if (ids.length > limit) break;
    }
    return ids;
  }

  lookup(name, query) {
    const table = this.tables.get(name);
    if (!table) throw new RangeError(`Unknown index ${name}`);
    const { limit = Infinity, after } = query;
    if (query.tokens) {
      return finishLookup(this.textLookup(table, query, limit), limit);
    }
    if (query.eq) {
      const ids = table.entries.get(encodeKey(query.eq));
      return finishLookup(
        ids
          ? Array.from(
              ids
                .values()
                .filter((id) => after === undefined || id > after)
                .take(limit + 1),
            )
          : [],
        limit,
      );
    }
    const bounds = keyBounds(query.prefix ?? [], query.range, query.startsWith);
    const sorted = table.keys();
    const { lower, isLowerOpen } = bounds;
    const start = isLowerOpen
      ? partitionPoint(sorted, (item) => item <= lower)
      : keyIndex(sorted, lower);
    const found = new Set();
    for (let i = start; i < sorted.length; i++) {
      if (!inBounds(sorted[i], bounds)) break;
      for (const id of table.entries.get(sorted[i])) {
        if (after !== undefined && id <= after) continue;
        found.add(id);
        if (found.size > limit) break;
      }
      if (found.size > limit) break;
    }
    return finishLookup([...found], limit);
  }

  // One candidate per record even when several of its keys match.
  async *scanIds(name, query) {
    const matches = indexKeyFilter(query);
    this.sortedIds ??= [...this.owned.keys()].sort();
    const ids = this.sortedIds;
    const start = query.after
      ? partitionPoint(ids, (id) => id <= query.after)
      : 0;
    for (let i = start; i < ids.length; i++) {
      const id = ids[i];
      if (this.owned.get(id)?.get(name)?.some(matches)) yield id;
    }
  }

  conflicts(name, key, id) {
    const ids = this.tables.get(name).entries.get(key);
    if (!ids) return [];
    return [...ids].filter((item) => item !== id);
  }

  close() {
    this.clear();
  }
}

class IndexSet {
  constructor(definitions, backend) {
    this.backend = backend;
    this.definitions = definitions;
    this.byEntity = Map.groupBy(definitions, (item) => item.entity);
    this.ready = null;
  }

  definitionsOf(entity) {
    return this.byEntity.get(entity) ?? [];
  }

  invalidate() {
    this.ready = null;
    this.backend.generation = -1;
  }

  // All callers hold the owner's record lock. Concurrent readers share an
  // initialization, while publication and recovery exclude readers.
  ensure(source) {
    this.ready ??= this.open(source).catch((error) => {
      this.ready = null;
      throw error;
    });
    return this.ready;
  }

  async open(source) {
    const target = await source.generation();
    try {
      await this.backend.open();
      if (this.backend.generation !== target) {
        await this.backend.build(source, target);
      }
    } catch (error) {
      if (this.backend instanceof MemoryIndex) throw error;
      this.backend.close();
      this.backend = new MemoryIndex(this.definitions);
      await this.backend.build(source, target);
    }
  }

  async apply(change) {
    if (!this.ready) return;
    try {
      const applied = await this.backend.apply(change);
      if (!applied) this.invalidate();
    } catch {
      this.invalidate();
    }
  }

  async conflictsFor(source, entity, data, id, scope) {
    const definitions = this.definitionsOf(entity);
    const found = [];
    await this.ensure(source);
    for (let i = 0; i < definitions.length; i++) {
      const definition = definitions[i];
      if (!definition.unique) continue;
      const keys = uniqueEntries(definition, data);
      for (let j = 0; j < keys.length; j++) {
        const { name } = definition;
        const ids = await this.backend.conflicts(name, keys[j], id);
        const verified = await this.verify(
          source,
          definition,
          keys[j],
          ids,
          scope,
        );
        if (verified.length > 0) {
          found.push({ index: definition.name, ids: verified });
        }
      }
    }
    return found;
  }

  async verify(source, definition, key, ids, scope) {
    const verified = [];
    for (let i = 0; i < ids.length; i++) {
      const item = await source.get(ids[i]);
      if (!item || item.meta.deleted) continue;
      if (item.meta.entity !== definition.entity) continue;
      if (scope !== undefined && item.meta.scope !== scope) continue;
      if (uniqueEntries(definition, item.data).includes(key)) {
        verified.push(ids[i]);
      }
    }
    return verified;
  }

  close() {
    return this.backend.close();
  }
}

// index-idb.js

const IDB_FORMAT = 3;
const IDB_VERSION = 1;
const IDB_BATCH = 200;
const IDB_ID_MIN = '';
const IDB_ID_MAX = '￿';

const idbRequest = (operation) =>
  new Promise((resolve, reject) => {
    operation.onsuccess = () => resolve(operation.result);
    operation.onerror = () => reject(operation.error);
  });

const idbSchema = (database) => {
  const names = database.objectStoreNames;
  if (names.contains('entries')) database.deleteObjectStore('entries');
  if (names.contains('meta')) database.deleteObjectStore('meta');
  const options = { keyPath: ['index', 'key', 'id'] };
  const entries = database.createObjectStore('entries', options);
  entries.createIndex('id', 'id');
  database.createObjectStore('meta', { keyPath: 'name' });
};

const idbOpen = (name) =>
  new Promise((resolve, reject) => {
    const opening = indexedDB.open(name, IDB_VERSION);
    let blocked = false;
    opening.onupgradeneeded = () => idbSchema(opening.result);
    opening.onblocked = () => {
      blocked = true;
      reject(new Error('IndexedDB upgrade blocked'));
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
    deleting.onblocked = () => reject(new Error('IndexedDB delete blocked'));
  });

// Only IDB requests may be awaited inside operate: no network, no crypto
const idbTransaction = async (database, mode, operate) => {
  const stores = ['entries', 'meta'];
  const transaction = database.transaction(stores, mode);
  const completion = new Promise((resolve, reject) => {
    transaction.oncomplete = resolve;
    transaction.onabort = () => {
      reject(transaction.error ?? new Error('IndexedDB transaction aborted'));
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

const idbRange = (name, bounds) => {
  const empty =
    bounds.lower > bounds.upper ||
    (bounds.lower === bounds.upper &&
      (bounds.isLowerOpen || bounds.isUpperOpen));
  if (empty) return null;
  const lowerId = bounds.isLowerOpen ? IDB_ID_MAX : IDB_ID_MIN;
  const upperId = bounds.isUpperOpen ? IDB_ID_MIN : IDB_ID_MAX;
  const lower = [name, bounds.lower, lowerId];
  const upper = [name, bounds.upper, upperId];
  return IDBKeyRange.bound(
    lower,
    upper,
    bounds.isLowerOpen,
    bounds.isUpperOpen,
  );
};

const idbExact = (name, key, after) =>
  IDBKeyRange.bound(
    [name, key, after ?? IDB_ID_MIN],
    [name, key, IDB_ID_MAX],
    after !== undefined,
  );

const idbEntryKey = (name, key) => `${name}\u0000${key}`;

const idbReadState = (transaction) =>
  idbRequest(transaction.objectStore('meta').get('state'));

const distinctIdbIds = (request, limit, after) =>
  new Promise((resolve, reject) => {
    const ids = new Set();
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor) {
        resolve([...ids]);
        return;
      }
      const id = cursor.key[2];
      if (after === undefined || id > after) ids.add(id);
      if (ids.size > limit) {
        resolve([...ids]);
        return;
      }
      cursor.continue();
    };
  });

class IdbIndex {
  constructor(definitions, root) {
    this.definitions = definitions;
    this.databaseName = `globalstorage-index-${root}`;
    this.replica = null;
    this.generation = -1;
    this.database = null;
    this.opening = null;
    this.hash = '';
    this.byEntity = Map.groupBy(definitions, (item) => item.entity);
  }

  open() {
    if (this.opening) return this.opening;
    if (this.database) return Promise.resolve();
    this.opening = this.connect()
      .catch((error) => {
        this.close();
        throw error;
      })
      .finally(() => {
        this.opening = null;
      });
    return this.opening;
  }

  async connect() {
    this.hash = await digest('gs:index:1', [this.replica, this.definitions]);
    try {
      this.database = await idbOpen(this.databaseName);
      await this.readMeta();
    } catch {
      // corruption or blocked upgrade: derived data is disposable
      this.database?.close();
      await idbDelete(this.databaseName);
      this.database = await idbOpen(this.databaseName);
      this.generation = -1;
    }
  }

  async readMeta() {
    const meta = await idbTransaction(this.database, 'readonly', idbReadState);
    this.generation = this.validMeta(meta) ? meta.generation : -1;
  }

  validMeta(meta) {
    return (
      meta &&
      meta.format === IDB_FORMAT &&
      meta.definitionsHash === this.hash &&
      Number.isSafeInteger(meta.generation)
    );
  }

  meta(generation) {
    const { hash } = this;
    return {
      name: 'state',
      generation,
      format: IDB_FORMAT,
      definitionsHash: hash,
    };
  }

  async build(source, generation) {
    await this.open();
    this.generation = -1;
    const reset = (transaction) => {
      transaction.objectStore('entries').clear();
      transaction.objectStore('meta').put(this.meta(-1));
    };
    await idbTransaction(this.database, 'readwrite', reset);
    let batch = [];
    const filter = { entities: this.byEntity };
    for await (const item of source.scan(filter)) {
      if (item.meta.deleted) continue;
      const { id, entity } = item.meta;
      const entries = this.entriesOf(id, entity, item.data);
      for (let i = 0; i < entries.length; i++) batch.push(entries[i]);
      if (batch.length < IDB_BATCH) continue;
      await this.put(batch);
      batch = [];
    }
    await this.put(batch);
    const finish = (transaction) => {
      transaction.objectStore('meta').put(this.meta(generation));
    };
    await idbTransaction(this.database, 'readwrite', finish);
    this.generation = generation;
  }

  put(entries) {
    if (entries.length === 0) return Promise.resolve();
    const write = (transaction) => {
      const store = transaction.objectStore('entries');
      for (let i = 0; i < entries.length; i++) store.put(entries[i]);
    };
    return idbTransaction(this.database, 'readwrite', write);
  }

  entriesOf(id, entity, data) {
    const definitions = data ? this.byEntity.get(entity) : null;
    const entries = [];
    if (!definitions) return entries;
    for (let i = 0; i < definitions.length; i++) {
      const index = definitions[i].name;
      const keys = indexEntries(definitions[i], data);
      for (let j = 0; j < keys.length; j++) {
        entries.push({ index, key: keys[j], id });
      }
    }
    return entries;
  }

  async apply({ id, entity, after, generation }) {
    const previous = this.generation;
    const wanted = new Map();
    for (const entry of this.entriesOf(id, entity, after)) {
      wanted.set(idbEntryKey(entry.index, entry.key), entry);
    }
    const write = async (transaction) => {
      const state = await idbReadState(transaction);
      if (!this.validMeta(state) || state.generation !== previous) return false;
      const store = transaction.objectStore('entries');
      const old = await idbRequest(
        store.index('id').getAllKeys(IDBKeyRange.only(id)),
      );
      for (const key of old) {
        if (!wanted.delete(idbEntryKey(key[0], key[1]))) store.delete(key);
      }
      for (const entry of wanted.values()) store.put(entry);
      transaction.objectStore('meta').put(this.meta(generation));
      return true;
    };
    const committed = await idbTransaction(this.database, 'readwrite', write);
    this.generation = committed ? generation : -1;
    return committed;
  }

  async readLookup(read) {
    const expected = this.generation;
    const operate = async (transaction) => {
      const state = await idbReadState(transaction);
      if (
        expected < 0 ||
        !this.validMeta(state) ||
        state.generation !== expected
      ) {
        throw new Error('Index generation changed');
      }
      return read(transaction.objectStore('entries'));
    };
    return idbTransaction(this.database, 'readonly', operate);
  }

  async textLookup(store, name, query, limit) {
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
      const checks = query.tokens.map((token) =>
        idbRequest(store.getKey([name, encodeKey([token]), id])),
      );
      const present = await Promise.all(checks);
      if (present.every(Boolean)) ids.push(id);
    }
    return { ids, truncated: sample.length > limit };
  }

  async *scanIds(name, query, observe = (read) => read()) {
    const matches = indexKeyFilter(query);
    let after = query.after;
    for (;;) {
      const range = after && IDBKeyRange.lowerBound(after, true);
      const scan = (store) =>
        new Promise((resolve, reject) => {
          const ids = [];
          const request = store.index('id').openKeyCursor(range);
          request.onerror = () => reject(request.error);
          request.onsuccess = () => {
            const cursor = request.result;
            if (!cursor) return void resolve(ids);
            const [index, key, id] = cursor.primaryKey;
            if (index === name && matches(key) && id !== ids.at(-1)) {
              ids.push(id);
              if (ids.length === IDB_BATCH) return void resolve(ids);
            }
            cursor.continue();
          };
        });
      const ids = await observe(() => this.readLookup(scan));
      yield* ids;
      if (ids.length < IDB_BATCH) return;
      after = ids.at(-1);
    }
  }

  rangeFor(name, query) {
    if (query.eq) return idbExact(name, encodeKey(query.eq), query.after);
    const { prefix = [], range, startsWith } = query;
    const bounds = keyBounds(prefix, range, startsWith);
    return idbRange(name, bounds);
  }

  async lookup(name, query) {
    const limit = query.limit ?? Infinity;
    const result = await this.readLookup(async (store) => {
      if (query.tokens) return this.textLookup(store, name, query, limit);
      const range = this.rangeFor(name, query);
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
    const ids = await this.readLookup(read);
    return ids.filter((item) => item !== id);
  }

  close() {
    this.database?.close();
    this.database = null;
    this.opening = null;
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

const normalizeQuery = (query) => {
  if (!isPlainObject(query)) {
    throw new TypeError('Query is required');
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
  const { after } = query;
  if (after !== undefined && (!isUuid(after) || sort.length > 0)) {
    throw new TypeError('Query continuation requires a UUID and default order');
  }
  return {
    entity: query.entity,
    scope,
    conditions,
    sort,
    fields,
    text,
    after,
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

const isDeepEqual = (a, b) => {
  try {
    return canonical(a) === canonical(b);
  } catch {
    return false;
  }
};

const matchElement = (element, ops) => {
  if (isScalar(ops.eq) && element !== ops.eq) return false;
  if (
    ops.in &&
    !ops.in.some((item) =>
      isScalar(item) ? element === item : isDeepEqual(element, item),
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
    if (!isDeepEqual(value, ops.eq)) return false;
  }
  if (ops.ne !== undefined) {
    const items = Array.isArray(value) ? value : [value];
    const isNested = !isScalar(ops.ne);
    const isEqual = isNested
      ? isDeepEqual(value, ops.ne)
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

const compareEntries = (sort) => (a, b) => {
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

const rangeOf = (ops) => {
  const range = {};
  let isRange = false;
  for (let i = 0; i < RANGE_OPERATORS.length; i++) {
    const operator = RANGE_OPERATORS[i];
    const operand = ops[operator];
    const isUsable = operand !== null && isScalar(operand);
    if (!isUsable) continue;
    range[operator] = operand;
    isRange = true;
  }
  return isRange ? range : null;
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
  if (startsWith !== null) range = null;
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

const textDefinitionOf = (indexSet, entity) => {
  const definitions = indexSet.definitionsOf(entity);
  for (let i = 0; i < definitions.length; i++) {
    if (definitions[i].kind === 'text') return definitions[i];
  }
  return null;
};

const planLookup = (plan, limit) => {
  if (plan.isFull && !plan.range && plan.startsWith === null) {
    return { eq: plan.prefix, limit };
  }
  const { prefix, range, startsWith } = plan;
  return { prefix, range, startsWith, limit };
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
  constructor(source, indexSet, query, permit) {
    this.source = source;
    this.indexSet = indexSet;
    this.query = query;
    this.permit = permit;
    const { sort, offset, limit } = query;
    this.window = new QueryWindow(offset + limit, compareEntries(sort));
    this.textDefinition = null;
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
    const isPermitted = this.permit ? await this.permit(meta, data) : true;
    if (!isPermitted) return;
    this.window.offer({ meta, data, keys: sortKeys(query.sort, data) });
  }

  async scanAll() {
    const { entity, scope, after, sort } = this.query;
    let scanned = 0;
    for await (const item of this.source.scan({ entity, scope, after })) {
      if (after !== undefined && item.meta.id <= after) continue;
      // A UUID continuation must see all eligible UUIDs because the physical
      // scan walks shards first and predicates may be selective.
      if (sort.length > 0 && ++scanned > QUERY_MAX_CANDIDATES) {
        this.truncated = true;
        break;
      }
      await this.accept(item);
    }
  }

  async hydrate(ids) {
    const ordered = this.query.sort.length === 0;
    const sorted = ordered ? ids.toSorted() : ids;
    for (let i = 0; i < sorted.length; i += QUERY_BATCH) {
      const batch = sorted.slice(i, i + QUERY_BATCH);
      const items = await this.source.getMany(batch);
      for (let j = 0; j < items.length; j++) {
        if (items[j]) await this.accept(items[j]);
      }
      if (ordered && this.window.isFull() && i + QUERY_BATCH < sorted.length) {
        this.isComplete = false;
        return;
      }
    }
  }

  lookupPlan() {
    const { indexSet, query } = this;
    const { after } = query;
    const limit = QUERY_MAX_CANDIDATES;
    if (query.text) {
      const { tokens, mode } = query.text;
      return {
        name: this.textDefinition.name,
        lookup: { tokens, mode, limit, after },
      };
    }
    const plan = pickIndex(indexSet, query.entity, query.conditions);
    if (!plan) return null;
    return {
      name: plan.definition.name,
      lookup: { ...planLookup(plan, limit), after },
    };
  }

  async candidates() {
    const { indexSet } = this;
    const plan = this.lookupPlan();
    if (!plan) return null;
    const found = await this.source.lookup(plan).catch(() => null);
    if (!found) return null;
    if (found.truncated && this.query.sort.length === 0) {
      // Key order can omit earlier UUIDs. Stream distinct matching IDs and
      // let the bounded result window select the requested UUID page.
      return indexSet.backend.scanIds(
        plan.name,
        plan.lookup,
        this.source.observe,
      );
    }
    this.truncated = found.truncated;
    return found.ids;
  }

  async execute() {
    const { query, indexSet } = this;
    if (query.text) {
      this.textDefinition = textDefinitionOf(indexSet, query.entity);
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
    if (Array.isArray(ids)) {
      await this.hydrate(ids);
      return;
    }
    let batch = [];
    for await (const id of ids) {
      if (this.window.isFull()) {
        this.isComplete = false;
        return;
      }
      batch.push(id);
      if (batch.length === QUERY_BATCH) {
        await this.hydrate(batch);
        batch = [];
      }
    }
    await this.hydrate(batch);
  }

  page() {
    const { query, window } = this;
    const slice = window.items.slice(query.offset);
    const items = slice.map((entry) => ({
      meta: copyJson(entry.meta),
      data: projectData(entry.data, query.fields),
    }));
    const isTotal = this.isComplete && !this.truncated;
    const total = isTotal ? window.count : null;
    return { items, total, truncated: this.truncated };
  }
}

const runQuery = async (source, indexSet, query, permit) => {
  let before = await source.generation();
  let after = before;
  for (let attempt = 0; attempt < 2; attempt++) {
    const run = new QueryRun(source, indexSet, query, permit);
    await run.execute();
    after = await source.generation();
    if (after === before) {
      return { ...run.page(), generation: after, consistent: true };
    }
    before = after;
  }
  return {
    items: [],
    total: null,
    truncated: true,
    generation: after,
    consistent: false,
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
const CRYPTO_HASH_BYTES = 32;
const CRYPTO_SECRET_BITS = 256;
const CRYPTO_PROBE_BYTES = 32;
const CRYPTO_SESSION_DOMAIN = 'gs:session:1';
const CRYPTO_BASE64_CHUNK = 0x8000;
const CRYPTO_BASE64URL = /^[A-Za-z0-9_-]*$/;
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

const cryptoFromBase64Url = (text) => {
  const isText = typeof text === 'string' && CRYPTO_BASE64URL.test(text);
  if (!isText) throw new TypeError('Invalid base64url text');
  const base64 = text.replaceAll('-', '+').replaceAll('_', '/');
  const bytes = cryptoFromBase64(base64);
  if (cryptoBase64Url(bytes) !== text) {
    throw new TypeError('Noncanonical base64url');
  }
  return bytes;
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
    throw new Error(`Unsupported encrypted frame version: ${frame[0]}`);
  }
  const iv = frame.subarray(1, CRYPTO_FRAME_HEADER);
  const params = gcmParams(iv, context);
  const sealed = frame.subarray(CRYPTO_FRAME_HEADER);
  try {
    const plain = await crypto.subtle.decrypt(params, key, sealed);
    return new Uint8Array(plain);
  } catch (error) {
    throw new Error('Cannot open encrypted frame', { cause: error });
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
  const salt = fromHex(await digest(CRYPTO_SESSION_DOMAIN, transcript));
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

const rsaLimit = (key) => {
  const modulusBytes = Math.ceil(key.algorithm.modulusLength / 8);
  return modulusBytes - 2 * CRYPTO_HASH_BYTES - 2;
};

const rsaEncrypt = async (publicKey, bytes) => {
  assertKey(publicKey, 'wrap', 'public');
  const limit = rsaLimit(publicKey);
  if (bytes.length > limit) {
    throw new RangeError(`RSA-OAEP plaintext exceeds ${limit} bytes`);
  }
  const encrypted = await crypto.subtle.encrypt(OAEP_PARAMS, publicKey, bytes);
  return new Uint8Array(encrypted);
};

const rsaDecrypt = async (privateKey, bytes) => {
  assertKey(privateKey, 'wrap', 'private');
  try {
    const plain = await crypto.subtle.decrypt(OAEP_PARAMS, privateKey, bytes);
    return new Uint8Array(plain);
  } catch (error) {
    throw new Error('Cannot decrypt RSA-OAEP data', { cause: error });
  }
};

const wrapKey = async (publicKey, secretKey) => {
  assertKey(publicKey, 'wrap', 'public');
  assertKey(secretKey, 'data', 'secret');
  const wrapped = await crypto.subtle.wrapKey(
    'raw',
    secretKey,
    publicKey,
    OAEP_PARAMS,
  );
  return new Uint8Array(wrapped);
};

const unwrapKey = async (privateKey, wrapped, options = {}) => {
  assertKey(privateKey, 'wrap', 'private');
  const extractable = options.extractable === true;
  const usages = KEY_USAGES.data.secret;
  const algorithm = KEY_IMPORT.data;
  try {
    const secretKey = await crypto.subtle.unwrapKey(
      'raw',
      wrapped,
      privateKey,
      OAEP_PARAMS,
      algorithm,
      extractable,
      usages,
    );
    assertKey(secretKey, 'data', 'secret');
    return secretKey;
  } catch (error) {
    throw new Error('Cannot unwrap data key', { cause: error });
  }
};

// JSON sealed into a base64url frame for text formats
const sealText = async (key, value, context) =>
  cryptoBase64Url(await sealJson(key, value, context));

const openText = async (key, text, context) =>
  openJson(key, cryptoFromBase64Url(text), context);

const sealEnvelope = async (publicKey, json, context) => {
  const { secretKey } = await generateKeys('data');
  const wrapped = await wrapKey(publicKey, secretKey);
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
  const secretKey = await unwrapKey(privateKey, wrapped);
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
  const challenge = cryptoRandom(CRYPTO_PROBE_BYTES);
  const encrypted = await rsaEncrypt(publicKey, challenge);
  const decrypted = await rsaDecrypt(privateKey, encrypted);
  return cryptoEqual(challenge, decrypted);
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
const KEYS_SEAL_DOMAIN = 'gs:key:1';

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

const isMaterial = (value) => typeof value === 'string' && value.length > 0;

const isPairMaterial = (entry) => {
  const isPublic = isMaterial(entry.publicKey);
  const isPrivate = isMaterial(entry.privateKey);
  return isPublic && isPrivate && entry.secret === null;
};

const isSecretMaterial = (entry) => {
  const isEmpty = entry.publicKey === null && entry.privateKey === null;
  return isEmpty && isMaterial(entry.secret);
};

const isKeyEntry = (entry, isPair) => {
  if (!isPlainObject(entry)) return false;
  const version = entry.version;
  const isVersion = Number.isSafeInteger(version) && version > 0;
  const isCreated = typeof entry.created === 'string';
  const isMeta = isVersion && isCreated && typeof entry.sealed === 'boolean';
  if (!isMeta) return false;
  return isPair ? isPairMaterial(entry) : isSecretMaterial(entry);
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

const isKeyRecord = (record, id) => {
  if (!isPlainObject(record) || record.id !== id) return false;
  const purpose = record.purpose;
  if (!Object.hasOwn(KEY_PROFILES, purpose)) return false;
  if (record.algorithm !== KEY_PROFILES[purpose]) return false;
  const isPair = purpose !== 'data';
  if (!isKeyEntry(record, isPair)) return false;
  return isKeyHistory(record.history, record.version, isPair);
};

const parseKeyText = (id, text) => {
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error(`Corrupted key record: ${id}`, { cause: error });
  }
};

const parseKeyRecord = (id, text) => {
  const record = parseKeyText(id, text);
  if (isKeyRecord(record, id)) return record;
  throw new Error(`Invalid or incomplete key record: ${id}`);
};

const selectEntry = (record, version) => {
  if (version === undefined || version === record.version) return record;
  const history = record.history;
  for (let i = 0; i < history.length; i++) {
    if (history[i].version === version) return history[i];
  }
  throw new Error(`Key ${record.id} has no version ${version}`);
};

const entryOf = (record) => {
  const { version, created, publicKey, privateKey, secret, sealed } = record;
  return { version, created, publicKey, privateKey, secret, sealed };
};

const recordOf = (id, purpose, entry, history) => {
  const algorithm = KEY_PROFILES[purpose];
  return { id, purpose, algorithm, ...entryOf(entry), history };
};

const cacheKeyOf = (record, entry) =>
  `${record.id}\n${record.purpose}\n${canonical(entryOf(entry))}`;

const materialContext = (id, purpose, version, part) => {
  const domain = KEYS_SEAL_DOMAIN;
  return { domain, id, purpose, version, part };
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

class KeyStore {
  #files = null;
  #unlockKey = null;
  #cache = new Map();

  constructor(files, options = {}) {
    const unlockKey = options.unlockKey ?? null;
    if (unlockKey !== null) checkUnlockKey(unlockKey);
    this.#files = files;
    this.#unlockKey = unlockKey;
  }

  async list() {
    const names = await this.#files.list(KEYS_FOLDER);
    const ids = [];
    for (let i = 0; i < names.length; i++) {
      const name = names[i];
      const id = name.slice(0, -KEYS_SUFFIX.length);
      if (name.endsWith(KEYS_SUFFIX)) ids.push(id);
    }
    return ids;
  }

  async load(id, options = {}) {
    const record = await this.#read(id);
    if (record === null) return null;
    const entry = selectEntry(record, options.version);
    return this.#materialize(record, entry);
  }

  loadOrCreate(id, purpose) {
    keyFileName(id);
    checkPurpose(purpose);
    return this.#files.lock(`keys:${id}`, 'exclusive', async () => {
      const record = await this.#read(id);
      if (record === null) {
        const keys = await generateKeys(purpose);
        return this.#publish(id, purpose, keys, null);
      }
      if (record.purpose !== purpose) {
        throw new Error(`Key ${id} has purpose ${record.purpose}`);
      }
      return this.#materialize(record, record);
    });
  }

  import(id, purpose, material) {
    keyFileName(id);
    checkPurpose(purpose);
    return this.#files.lock(`keys:${id}`, 'exclusive', async () => {
      const record = await this.#read(id);
      if (record !== null && record.purpose !== purpose) {
        throw new Error(`Key ${id} has purpose ${record.purpose}`);
      }
      if (record) await this.#materialize(record, record);
      const keys = await extractableKeys(purpose, material);
      return this.#publish(id, purpose, keys, record);
    });
  }

  async export(id, format = 'pem', options = {}) {
    const record = await this.#read(id);
    if (record === null) throw new Error(`Key not found: ${id}`);
    const entry = selectEntry(record, options.version);
    const purpose = record.purpose;
    if (options.private !== true) {
      if (entry.publicKey === null) throw new Error(`Key ${id} is secret`);
      const bytes = cryptoFromBase64Url(entry.publicKey);
      const publicKey = await importKey(bytes, purpose, 'public');
      return exportKey(publicKey, format);
    }
    const kind = purpose === 'data' ? 'secret' : 'private';
    const bytes = await this.#unseal(record, entry, kind);
    const extractable = { extractable: true };
    const key = await importKey(bytes, purpose, kind, extractable);
    return exportKey(key, format);
  }

  rotate(id) {
    keyFileName(id);
    return this.#files.lock(`keys:${id}`, 'exclusive', async () => {
      const record = await this.#read(id);
      if (record === null) throw new Error(`Key not found: ${id}`);
      await this.#materialize(record, record);
      const keys = await generateKeys(record.purpose);
      return this.#publish(id, record.purpose, keys, record);
    });
  }

  remove(id) {
    const name = keyFileName(id);
    return this.#files.lock(`keys:${id}`, 'exclusive', async () => {
      await this.#files.remove(KEYS_FOLDER, name);
      this.#forget(id);
    });
  }

  async #read(id) {
    const text = await this.#files.read(KEYS_FOLDER, keyFileName(id));
    if (text === undefined) return null;
    return parseKeyRecord(id, text);
  }

  async #publish(id, purpose, keys, previous) {
    const version = previous === null ? 1 : previous.version + 1;
    const past = previous === null ? [] : previous.history;
    const history = previous === null ? past : past.concat([entryOf(previous)]);
    const entry = await this.#createEntry(id, purpose, version, keys);
    const record = recordOf(id, purpose, entry, history);
    const loaded = await this.#importEntry(record, entry);
    const name = keyFileName(id);
    await this.#files.write(KEYS_FOLDER, name, JSON.stringify(record));
    this.#forget(id);
    this.#remember(record, entry, loaded);
    return loaded;
  }

  async #createEntry(id, purpose, version, keys) {
    const created = new Date().toISOString();
    const sealed = this.#unlockKey !== null;
    if (purpose === 'data') {
      const raw = await exportKey(keys.secretKey, 'raw');
      const context = materialContext(id, purpose, version, 'secret');
      const secret = await this.#protect(raw, context);
      const empty = { publicKey: null, privateKey: null };
      return { version, created, ...empty, secret, sealed };
    }
    const spki = await exportKey(keys.publicKey, 'spki');
    const pkcs8 = await exportKey(keys.privateKey, 'pkcs8');
    const publicKey = cryptoBase64Url(spki);
    const context = materialContext(id, purpose, version, 'private');
    const privateKey = await this.#protect(pkcs8, context);
    return { version, created, publicKey, privateKey, secret: null, sealed };
  }

  // Without an unlock key, private material is stored as plain base64url
  // PKCS#8/raw: fs and OPFS storage is not hardware-bound and is readable
  // by any code with access to the same files or origin.
  async #protect(bytes, context) {
    if (this.#unlockKey === null) return cryptoBase64Url(bytes);
    const frame = await sealBytes(this.#unlockKey, bytes, context);
    return cryptoBase64Url(frame);
  }

  async #unseal(record, entry, kind) {
    const text = kind === 'secret' ? entry.secret : entry.privateKey;
    const bytes = cryptoFromBase64Url(text);
    if (!entry.sealed) {
      if (this.#unlockKey) throw new Error('Expected protected key material');
      return bytes;
    }
    const { id, purpose } = record;
    if (this.#unlockKey === null) throw new Error(`Key ${id} is locked`);
    const context = materialContext(id, purpose, entry.version, kind);
    try {
      return await openBytes(this.#unlockKey, bytes, context);
    } catch (error) {
      throw new Error(`Cannot unlock key ${id}`, { cause: error });
    }
  }

  async #materialize(record, entry) {
    const cacheKey = cacheKeyOf(record, entry);
    const cached = this.#cache.get(cacheKey);
    if (cached !== undefined) {
      this.#cache.delete(cacheKey);
      this.#cache.set(cacheKey, cached);
      return cached;
    }
    const loaded = await this.#importEntry(record, entry);
    this.#remember(record, entry, loaded);
    return loaded;
  }

  async #importEntry(record, entry) {
    const { id, purpose } = record;
    const version = entry.version;
    try {
      if (purpose === 'data') {
        const secret = await this.#unseal(record, entry, 'secret');
        const secretKey = await importKey(secret, purpose, 'secret');
        const pair = { publicKey: null, privateKey: null };
        return Object.freeze({ id, purpose, version, ...pair, secretKey });
      }
      const spki = cryptoFromBase64Url(entry.publicKey);
      const publicKey = await importKey(spki, purpose, 'public');
      const pkcs8 = await this.#unseal(record, entry, 'private');
      const privateKey = await importKey(pkcs8, purpose, 'private');
      const isPair = await checkKeyPair(purpose, publicKey, privateKey);
      if (!isPair) throw new Error('Public and private keys do not match');
      const keys = { publicKey, privateKey, secretKey: null };
      return Object.freeze({ id, purpose, version, ...keys });
    } catch (error) {
      throw new Error(`Cannot load key ${id} v${version}`, { cause: error });
    }
  }

  #remember(record, entry, loaded) {
    const cacheKey = cacheKeyOf(record, entry);
    this.#cache.set(cacheKey, loaded);
    if (this.#cache.size <= KEYS_CACHE_SIZE) return;
    const oldest = this.#cache.keys().next().value;
    this.#cache.delete(oldest);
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

const sectorOf = (offset) => Math.floor(offset / CIPHER_DATA);
const cipherBytes = (count) => count * CIPHER_SLOT;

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

const cipherState = (length = 0, ranges = [], highWater = 0) => ({
  length,
  ranges,
  highWater,
});

const binaryCipherFiles = (files, options) => {
  const { encryption = {}, keys } = options;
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
    if (!isSegment(key) || !keys) {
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
        throw new Error('Binary encryption policy changed');
      }
      return keyId;
    }
    return files.lock(`binary-policy:${namespace}`, 'exclusive', async () => {
      const text = await files.read(root, 'encryption.json');
      if (text === undefined) {
        const metas = binaryFolder(namespace, 'cipher-meta');
        const encrypted = await files.list(metas);
        if (encrypted.length) {
          throw new Error('Binary encryption policy is missing');
        }
        if (!create) return keyId;
        if (keyId) {
          const folderOf = (kind) => binaryFolder(namespace, kind);
          const clear = await files.binary.bodies(folderOf('bodies'));
          const pending = await files.list(folderOf('pending'));
          const sealed = await files.list(folderOf('sealed'));
          if (clear.length || pending.length || sealed.length) {
            throw new Error('Existing binary namespace is unencrypted');
          }
          await keys.loadOrCreate(keyId, 'data');
        }
        await files.write(root, 'encryption.json', JSON.stringify({ keyId }));
      } else if (JSON.parse(text)?.keyId !== keyId) {
        throw new Error('Binary encryption key does not match namespace');
      }
      if (policies.size >= 128) policies.delete(policies.keys().next().value);
      policies.set(namespace, keyId);
      return keyId;
    });
  };

  const binary = files.binary;
  const readKey = async (keyId, version) => {
    const key = await keys.load(keyId, { version });
    if (key?.purpose !== 'data') {
      throw new Error('Binary encryption key unavailable');
    }
    return key;
  };

  const writeMeta = async (ctx, state) => {
    const frame = await sealText(ctx.key.secretKey, state, ctx.aad);
    const text = JSON.stringify({ version: ctx.key.version, frame });
    await files.write(ctx.meta, ctx.name, text);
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
    if (text === undefined) {
      const bytes = await binary.size(physical, body);
      if (bytes >= 0) {
        throw new Error('Missing encrypted body metadata');
      }
      if (!create) return null;
    }
    const header = text === undefined ? null : JSON.parse(text);
    if (
      header &&
      (!Number.isSafeInteger(header.version) || header.version < 1)
    ) {
      throw new Error('Invalid encrypted body version');
    }
    const key = await readKey(keyId, header?.version);
    const aad = [CIPHER_DOMAIN, root, body, keyId, key.version];
    const ctx = { meta, physical, name, body, key, aad };
    if (header === null && text !== undefined) {
      throw new Error('Invalid encrypted body metadata');
    }
    let state = cipherState();
    if (header) {
      state = await openText(key.secretKey, header.frame, aad);
      state = await replay(ctx, state);
    } else {
      await writeMeta(ctx, state);
    }
    return { ctx, state };
  };

  const readSector = async (ctx, state, index) => {
    const tag = cipherRangeAt(state.ranges, index);
    if (!tag) return new Uint8Array(CIPHER_DATA);
    const frame = await binary.read(
      ctx.physical,
      ctx.body,
      cipherBytes(index),
      CIPHER_SLOT,
    );
    return openBytes(ctx.key.secretKey, frame, [...ctx.aad, index, tag]);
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
      const plain = whole ? bytes : await readSector(ctx, state, index);
      if (!whole) plain.set(bytes, from - base);
      const frame = await sealBytes(ctx.key.secretKey, plain, [
        ...ctx.aad,
        index,
        tag,
      ]);
      frames.set(frame, cipherBytes(index - first));
      if (cipherRangeAt(state.ranges, index)) overwrite = true;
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

  const operate = async (folder, body, create, plain, encrypted) => {
    const keyId = await policy(folder, create);
    if (!keyId) return plain();
    return files.lock(
      `cipher:${namespaceOf(folder)}:${body}`,
      'exclusive',
      async () => {
        const opened = await openBody(folder, body, keyId, create);
        return encrypted(opened);
      },
    );
  };

  const read = (folder, body, offset, length) =>
    operate(
      folder,
      body,
      false,
      () => binary.read(folder, body, offset, length),
      async (opened) => {
        if (!opened || offset + length > opened.state.length) {
          throw new Error('Encrypted binary range unavailable');
        }
        const { ctx, state } = opened;
        const result = new Uint8Array(length);
        const end = Math.ceil((offset + length) / CIPHER_DATA);
        for (let first = sectorOf(offset); first < end;) {
          let next = first;
          while (
            next < end &&
            next - first < CIPHER_GROUP &&
            cipherRangeAt(state.ranges, next)
          ) {
            next++;
          }
          if (first === next) {
            first++;
            continue;
          }
          const encrypted = await binary.read(
            ctx.physical,
            body,
            cipherBytes(first),
            cipherBytes(next - first),
          );
          const opens = [];
          for (let index = first; index < next; index++) {
            const base = cipherBytes(index - first);
            const frame = encrypted.subarray(base, base + CIPHER_SLOT);
            const tag = cipherRangeAt(state.ranges, index);
            opens.push(
              openBytes(ctx.key.secretKey, frame, [...ctx.aad, index, tag]),
            );
          }
          const blocks = await Promise.all(opens);
          for (let index = first; index < next; index++) {
            const base = index * CIPHER_DATA;
            const from = Math.max(base, offset);
            const to = Math.min(base + CIPHER_DATA, offset + length);
            result.set(
              blocks[index - first].subarray(from - base, to - base),
              from - offset,
            );
          }
          first = next;
        }
        return result;
      },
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
          throw new Error('Encrypted binary payload is truncated');
        }
        return state.length;
      },
    );
  const remove = (folder, body) =>
    operate(
      folder,
      body,
      false,
      () => binary.remove(folder, body),
      async (opened) => {
        if (!opened) return;
        const { ctx } = opened;
        await binary.remove(ctx.physical, body);
        await files.remove(ctx.meta, ctx.name);
      },
    );
  const bodies = async (folder) => {
    const protectedKey = await policy(folder, false);
    if (!protectedKey) return binary.bodies(folder);
    const metas = binaryFolder(namespaceOf(folder), 'cipher-meta');
    const names = await files.list(metas);
    return names.map((name) => name.slice(0, -5));
  };
  const stream = (folder, body, offset, length, block) => {
    if (!keyFor(namespaceOf(folder))) {
      return binary.stream(folder, body, offset, length, block);
    }
    return streamBytes(
      (start, count) => read(folder, body, start, count),
      offset,
      length,
      block,
    );
  };

  const open = (folder, body) => {
    if (!keyFor(namespaceOf(folder))) return binary.open?.(folder, body);
    return {
      read: (offset, length) => read(folder, body, offset, length),
      stream: (offset, length, block) =>
        stream(folder, body, offset, length, block),
    };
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
    binary: { read, write, stream, open, size, truncate, remove, bodies },
  };
};

// binary.js

const BINARY_VERSION = 2;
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
const BINARY_MANIFEST_DOMAIN = 'gs:binary:manifest:2';
const BINARY_STATES = ['pending', 'sealed'];
const BINARY_MISSING = 'BINARY_MISSING';
const BINARY_BUSY = 'BINARY_BUSY';
const BINARY_RECEIVE_FRAGMENT = Symbol('binary receive fragment');

const binaryMissing = () => codedError(BINARY_MISSING, 'Binary is unavailable');

const binaryBusy = () => codedError(BINARY_BUSY, 'Binary is in use');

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

const binaryPartSize = (files) => {
  const { partSize } = files;
  return Number.isFinite(partSize) ? partSize : null;
};

const binaryCheckLength = (value, maximum) => {
  const isLength = Number.isSafeInteger(value) && value >= 0;
  if (!isLength || value > maximum) throw new RangeError('Invalid range');
  return value;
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

const binaryCopyRanges = (ranges) =>
  ranges.map((range) => [range[0], range[1]]);

const checkedManifests = new WeakSet();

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

// Accepting a tree manifest checks that its chunk roots combine into its
// root, so verified chunks also verify the object
const binaryCheckManifest = async (manifest) => {
  if (checkedManifests.has(manifest)) return manifest;
  if (manifest.hash === 'tree' || manifest.size === 0) {
    const root = await merkleRoot(manifest.chunks);
    if (root !== manifest.digest) {
      throw new Error('Binary manifest chunks do not match its root');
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

const binaryReceipt = (value, manifest, namespace, body, partSize) => {
  const { hash, size, length, chunkSize, ranges, state } = value;
  const { fragments } = value;
  const isOwner = value.namespace === namespace && value.body === body;
  const isFormat = value.version === BINARY_VERSION && isOwner;
  const isSize = size === null || (Number.isSafeInteger(size) && size >= 0);
  const isLength = Number.isSafeInteger(length) && length >= 0;
  const isBounded = isSize && isLength && (size === null || length <= size);
  const isState = BINARY_STATES.includes(state);
  const isHash = binaryCheckHash(hash, chunkSize);
  const isValid = isFormat && isBounded && isState && isHash;
  if (!isValid || !binaryIsChunkSize(chunkSize)) {
    throw new Error('Invalid binary receipt');
  }
  if (value.partSize !== partSize) throw new Error('Binary part size changed');
  const isManifest = manifest === null || manifest.size === size;
  const isSealed =
    state === 'pending' || (manifest !== null && size === length);
  const alignment = manifest !== null && state === 'pending' ? chunkSize : 1;
  const isRanges =
    binaryCheckRanges(ranges, size ?? length, alignment) &&
    (ranges.length === 0 || ranges.at(-1)[1] <= length);
  const isFragmented =
    binaryCheckRanges(fragments, length, 1) &&
    (fragments.length === 0 || (manifest !== null && state === 'pending')) &&
    binaryDisjointRanges(ranges, fragments);
  if (!isManifest || !isSealed || !isRanges || !isFragmented) {
    throw new Error('Invalid binary receipt');
  }
  const isCovered = state === 'pending' || binaryContains(ranges, 0, length);
  const isChunked = manifest === null || manifest.chunkSize === chunkSize;
  const isHashed = manifest === null || manifest.hash === hash;
  if (!isCovered || !isChunked || !isHashed) {
    throw new Error('Invalid binary receipt');
  }
  const version = BINARY_VERSION;
  return {
    version,
    namespace,
    body,
    partSize,
    hash,
    size,
    length,
    chunkSize,
    manifest,
    ranges,
    fragments,
    state,
  };
};

const binaryDescriptor = (text, ref, partSize) => {
  if (text === undefined) return null;
  const value = JSON.parse(text);
  if (!isPlainObject(value)) throw new Error('Invalid binary descriptor');
  const manifest = binaryManifest(value.manifest);
  const { namespace } = ref;
  const { body } = value;
  const isOwner =
    value.namespace === namespace &&
    binaryIdentity(manifest) === binaryIdentity(ref);
  const isFormat = value.version === BINARY_VERSION && isOwner;
  const isValid = isFormat && isUuid(body);
  if (!isValid) throw new Error('Invalid binary descriptor');
  if (value.partSize !== partSize) throw new Error('Binary part size changed');
  const version = BINARY_VERSION;
  return { version, namespace, body, partSize, manifest };
};

// The sealed reference of a descriptor or a sealed receipt
const binaryRefOf = ({ namespace, manifest }) => {
  const { hash, digest, size } = manifest;
  return { namespace, hash, digest, size };
};

const binaryProgress = (receipt) => {
  const { size, length, ranges } = receipt;
  const confirmed = binaryTotal(ranges);
  return { size, length, confirmed, ranges: binaryCopyRanges(ranges) };
};

const binarySettle = async (promise) => {
  try {
    await promise;
  } catch {
    // ignore: the stream is being cancelled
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

// A scan holds a single block aligned to the manifest's chunk boundaries.
// Those stored bytes feed the whole-file hash and the same chunk hashing
// used by positioned writes.
const binaryScan = async (stream, receipt, blockSize, signal) => {
  const { hash, size, chunkSize, manifest: expected } = receipt;
  const isTree = hash === 'tree';
  const isSingleChunk = size > 0 && size <= chunkSize;
  const whole = isTree || isSingleChunk ? null : createHash('sha256');
  const chunks = [];
  const reader = stream.getReader();
  try {
    for (let position = 0; position < size; position += blockSize) {
      signal?.throwIfAborted();
      const length = Math.min(size - position, blockSize);
      const { done, value } = await reader.read();
      signal?.throwIfAborted();
      if (done || value.byteLength !== length) {
        throw new Error('Incomplete binary read');
      }
      whole?.update(value);
      const hashed = await binaryChunkDigests(value, receipt);
      for (const chunk of hashed) chunks.push(chunk);
    }
    signal?.throwIfAborted();
  } finally {
    await binarySettle(reader.cancel());
  }
  let digest;
  if (isTree) digest = expected ? expected.digest : await merkleRoot(chunks);
  else digest = isSingleChunk ? chunks[0] : whole.digest('hex');
  const computed = { hash, size, chunkSize, digest, chunks };
  if (expected && !binarySameManifest(expected, computed)) {
    throw new Error('Binary content does not match its manifest');
  }
  return expected ?? computed;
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

// Cancellation settles the native read before releasing the protection held
// by its owner, including when cancellation races the first open.
const binaryStream = (open, options = {}) => {
  const { signal, streams, close, budget, blockSize, length } = options;
  let reader = null;
  let reading = null;
  let finishing = null;
  let onAbort = null;
  const lifecycle = { cancel: null };
  let remaining = length;
  const finish = (reason) => {
    if (finishing !== null) return finishing;
    signal?.removeEventListener('abort', onAbort);
    const stop = async () => {
      await binarySettle(reading);
      if (reader !== null) await binarySettle(reader.cancel(reason));
      try {
        await close?.();
      } finally {
        streams?.delete(lifecycle.cancel);
      }
    };
    finishing = stop();
    return finishing;
  };
  let controller;
  const cancel = (reason) => {
    if (finishing === null) controller.error(reason);
    return finish(reason);
  };
  lifecycle.cancel = cancel;
  const start = (value) => {
    controller = value;
    streams?.add(cancel);
    if (!signal) return;
    onAbort = () => binarySettle(cancel(signal.reason));
    if (signal.aborted) return void onAbort();
    signal.addEventListener('abort', onAbort, { once: true });
  };
  const read = async () => {
    reader ??= (await open()).getReader();
    return reader.read();
  };
  const pull = async () => {
    let release;
    try {
      const size = Math.min(remaining ?? blockSize, blockSize);
      release = budget?.reserve(size);
      reading = read();
      const { done, value } = await reading;
      reading = null;
      if (finishing !== null) return;
      if (!done) {
        if (remaining !== undefined) remaining -= value.byteLength;
        controller.enqueue(value);
      }
      if (done || remaining === 0) {
        await finish();
        controller.close();
      }
    } catch (error) {
      reading = null;
      await finish(error);
      throw error;
    } finally {
      release?.();
    }
  };
  return new ReadableStream(
    { start, pull, cancel: finish },
    { highWaterMark: 0 },
  );
};

const binaryTryRead = async (files, folder, body, offset, length) => {
  try {
    return await files.binary.read(folder, body, offset, length);
  } catch {
    return null;
  }
};

const binaryReadDescriptor = async (files, ref) => {
  const folder = binaryFolder(ref.namespace, 'sealed');
  const text = await files.read(folder, binaryFileName(ref));
  return binaryDescriptor(text, ref, binaryPartSize(files));
};

// A draft's manifest is stored once in its own file, so each chunk rewrites
// only the small receipt. The receipt names the checksum of that exact file,
// written before the receipt: a missing or changed manifest invalidates the
// receipt instead of inheriting its confirmed ranges
const binaryStoredManifests = new WeakMap();

const binaryStoredManifest = (manifest, files, namespace, body) => {
  const stored = binaryStoredManifests.get(manifest);
  const matches =
    stored?.files === files &&
    stored.namespace === namespace &&
    stored.body === body;
  return matches ? stored.id : undefined;
};

const binaryReadManifest = async (files, namespace, body, id) => {
  const folder = binaryFolder(namespace, 'manifests');
  const text = isDigest(id) ? await files.read(folder, `${body}.json`) : null;
  const isText = typeof text === 'string';
  const checksum = isText ? await digestText(BINARY_MANIFEST_DOMAIN, text) : '';
  if (checksum !== id) throw new Error('Binary manifest is missing or changed');
  const manifest = binaryManifest(JSON.parse(text));
  await binaryCheckManifest(manifest);
  binaryStoredManifests.set(manifest, { files, namespace, body, id });
  return manifest;
};

// The caller's known manifest of this draft spares reading its file again
const binaryReadReceipt = async (files, namespace, id, known = null) => {
  const folder = binaryFolder(namespace, 'pending');
  const text = await files.read(folder, `${id}.json`);
  if (text === undefined) return null;
  const value = JSON.parse(text);
  if (!isPlainObject(value)) throw new Error('Invalid binary receipt');
  let manifest = null;
  if (value.manifest !== null) {
    const stored = binaryStoredManifest(known, files, namespace, id);
    const isKnown = stored !== undefined && stored === value.manifest;
    manifest = isKnown
      ? known
      : await binaryReadManifest(files, namespace, id, value.manifest);
  }
  return binaryReceipt(value, manifest, namespace, id, binaryPartSize(files));
};

const binaryWriteReceipt = async (files, receipt, signal) => {
  const { namespace, body, manifest } = receipt;
  const options = { signal };
  let stored = receipt;
  if (manifest !== null) {
    let id = binaryStoredManifest(manifest, files, namespace, body);
    if (id === undefined) {
      const folder = binaryFolder(namespace, 'manifests');
      const text = JSON.stringify(manifest);
      id = await digestText(BINARY_MANIFEST_DOMAIN, text);
      await files.write(folder, `${body}.json`, text, options);
      binaryStoredManifests.set(manifest, { files, namespace, body, id });
    }
    stored = { ...receipt, manifest: id };
  }
  const folder = binaryFolder(namespace, 'pending');
  await files.write(folder, `${body}.json`, JSON.stringify(stored), options);
};

// The receipt goes first: a manifest left behind is swept by collection
const binaryRemoveReceipt = async (files, namespace, body) => {
  await files.remove(binaryFolder(namespace, 'pending'), `${body}.json`);
  await files.remove(binaryFolder(namespace, 'manifests'), `${body}.json`);
};

const binaryIsPinned = async (files, ref) => {
  const pins = binaryFolder(ref.namespace, 'pins');
  const text = await files.read(pins, binaryFileName(ref));
  return text !== undefined;
};

const binaryReclaim = (files, namespace, body) => {
  const pending = binaryFolder(namespace, 'pending');
  const bodies = binaryFolder(namespace, 'bodies');
  const reclaim = async (isFree) => {
    if (!isFree) return false;
    const receipt = await files.read(pending, `${body}.json`);
    if (receipt !== undefined) return false;
    await files.binary.remove(bodies, body);
    return true;
  };
  return files.tryLock(binaryRetentionKey(namespace, body), reclaim);
};

const binaryPublish = (files, receipt, rechunk, signal) => {
  const { namespace, body, partSize, manifest } = receipt;
  const ref = binaryRefOf(receipt);
  const folder = binaryFolder(namespace, 'sealed');
  const publish = async () => {
    signal?.throwIfAborted();
    const current = await binaryReadDescriptor(files, ref);
    if (current && current.manifest.size !== manifest.size) {
      throw new Error('Sealed binary conflicts with an existing digest');
    }
    if (current?.body === body) return current;
    let verified = manifest;
    // Peers can be streaming against the published chunk boundaries.
    // Keep those boundaries when this draft used a different chunk size.
    if (current && current.manifest.chunkSize !== manifest.chunkSize) {
      verified = await rechunk(current.manifest.chunkSize);
      if (verified.digest !== manifest.digest) {
        throw new Error('Binary content does not match its manifest');
      }
    }
    const version = BINARY_VERSION;
    const descriptor = {
      version,
      namespace,
      body,
      partSize,
      manifest: verified,
    };
    await files.write(folder, binaryFileName(ref), JSON.stringify(descriptor), {
      signal,
    });
    return descriptor;
  };
  const key = binaryDescriptorKey(ref);
  return files.lock(key, 'exclusive', publish, { signal });
};

const binaryDropSealed = (files, descriptor, options) => {
  const { namespace, body } = descriptor;
  const ref = binaryRefOf(descriptor);
  const sealed = binaryFolder(namespace, 'sealed');
  const pending = binaryFolder(namespace, 'pending');
  const bodies = binaryFolder(namespace, 'bodies');
  const drop = async (isFree) => {
    if (!isFree) return 'busy';
    const current = await binaryReadDescriptor(files, ref);
    if (current === null || current.body !== body) return 'missing';
    if (options.protectPin) {
      if (await binaryIsPinned(files, ref)) return 'pinned';
    }
    if (options.remoteAvailable) {
      const isAvailable = await options.remoteAvailable(binaryRefOf(current));
      if (isAvailable !== true) return 'local-only';
    }
    const receipt = await files.read(pending, `${body}.json`);
    if (receipt !== undefined) return 'busy';
    await files.remove(sealed, binaryFileName(ref));
    await files.binary.remove(bodies, body);
    return 'removed';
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

  constructor(context, body, resource, release, manifest) {
    this.#owner = context.owner;
    this.#resource = Object.freeze(resource);
    this.#handles = context.handles;
    this.#budget = context.budget;
    this.#release = release;
    const bodies = binaryFolder(resource.namespace, 'bodies');
    this.#source = openBody(context.files.binary, bodies, body);
    Object.assign(this, resource);
    if (manifest) Object.defineProperty(this, 'manifest', { value: manifest });
    Object.freeze(this);
  }

  #check() {
    if (this.#closing !== null) throw new Error('Binary reader is closed');
    if (this.#reads.size + this.#streams.size >= BINARY_MAX_OPERATIONS) {
      throw new Error('Binary reader operation limit reached');
    }
  }

  async read(offset, length) {
    this.#check();
    binaryCheckLength(offset, this.size);
    binaryCheckLength(length, BINARY_MAX_READ);
    binaryCheckLength(offset + length, this.size);
    if (length === 0) return new Uint8Array(0);
    const release = this.#budget.reserve(length);
    const read = this.#source.read(offset, length);
    this.#reads.add(read);
    try {
      return await read;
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
    const { blockSize = BINARY_BLOCK, signal } = options;
    const count = length ?? this.size - offset;
    binaryCheckLength(offset, this.size);
    binaryCheckLength(count, this.size);
    binaryCheckLength(offset + count, this.size);
    if (blockSize < 1) throw new RangeError('Invalid stream block size');
    binaryCheckLength(blockSize, BINARY_MAX_READ);
    const source = this.#source;
    const open = () => source.stream(offset, count, blockSize);
    return binaryStream(open, {
      blockSize,
      signal,
      budget: this.#budget,
      length: count,
      streams: this.#streams,
    });
  }

  close() {
    this.#closing ??= this.#close();
    return this.#closing;
  }

  async #close() {
    const reason = new Error('Binary reader is closed');
    const stopping = Array.from(this.#streams, (stop) => stop(reason));
    await Promise.allSettled([...stopping, ...this.#reads]);
    this.#handles.delete(this);
    await this.#release();
  }
}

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
  #bodies = '';

  constructor(context, draft) {
    this.#context = context;
    this.#files = context.files;
    this.#budget = context.budget;
    this.#release = draft.release;
    this.#reader = draft.reader;
    this.namespace = draft.namespace;
    this.id = draft.id;
    this.manifest = draft.manifest;
    this.recovery = draft.recovery;
    this.#bodies = binaryFolder(draft.namespace, 'bodies');
    Object.freeze(this);
  }

  #check() {
    if (this.#closing !== null) throw new Error('Binary draft is closed');
    const count = this.#pending.size + this.#streams.size + this.#writers.size;
    if (count >= BINARY_MAX_OPERATIONS) {
      throw new Error('Binary draft operation limit reached');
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
    const key = binaryMutationKey(this.namespace, this.id);
    return this.#files.lock(key, 'exclusive', fn);
  }

  #inspect(fn) {
    const key = binaryMutationKey(this.namespace, this.id);
    return this.#files.lock(key, 'shared', fn);
  }

  async #load() {
    const { namespace, id } = this;
    const { manifest } = this;
    const files = this.#files;
    const receipt = await binaryReadReceipt(files, namespace, id, manifest);
    if (receipt !== null) return receipt;
    if (this.#reader !== null) throw new Error('Sealed binary is immutable');
    throw binaryMissing();
  }

  async #loadPending() {
    const receipt = await this.#load();
    if (receipt.state !== 'pending') throw new Error('Binary is sealing');
    return receipt;
  }

  #save(receipt, signal) {
    return binaryWriteReceipt(this.#files, receipt, signal);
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
  // Chunk hashes need only the manifest, so a positioned write checks them
  // before the lock and concurrent receivers hash in parallel
  async #write(bytes, offset, options) {
    const { overwrite = false, signal } = options;
    signal?.throwIfAborted();
    if (this.#reader !== null) throw new Error('Sealed binary is immutable');
    if (overwrite && this.manifest !== null) {
      throw new TypeError('Manifest-bound binary cannot be overwritten');
    }
    const end = (offset ?? 0) + bytes.byteLength;
    const isChecked = this.manifest !== null && offset !== undefined;
    if (isChecked && end > offset) await this.#verify(bytes, offset, end);
    const write = () =>
      this.#writeLocked(bytes, offset, overwrite, signal, isChecked);
    return this.#mutate(write);
  }

  // Overwrite order: withdraw confirmation, write bytes, confirm again
  async #writeLocked(bytes, offset, isOverwrite, signal, isChecked) {
    const receipt = await this.#loadPending();
    const start = offset ?? receipt.length;
    const end = start + bytes.byteLength;
    binaryCheckLength(
      end,
      receipt.size ?? receipt.chunkSize * BINARY_MAX_CHUNKS,
    );
    if (start === end) return binaryProgress(receipt);
    signal?.throwIfAborted();
    const verified = receipt.manifest !== null;
    if (verified) {
      if (!isChecked) await this.#verify(bytes, start, end);
      if (binaryContains(receipt.ranges, start, end)) {
        return binaryProgress(receipt);
      }
    }
    const isOverlap = binaryOverlaps(receipt.ranges, start, end);
    if (isOverlap && !verified && !isOverwrite) {
      throw new Error('Binary write overlaps confirmed bytes');
    }
    const ranges = binaryAddRange(receipt.ranges, start, end);
    let current = receipt;
    if (isOverlap && !verified) {
      const withdrawn = binaryCutRange(receipt.ranges, start, end);
      current = { ...receipt, ranges: withdrawn };
      await this.#save(current, signal);
    }
    signal?.throwIfAborted();
    await this.#files.binary.write(this.#bodies, this.id, start, bytes, {
      signal,
    });
    const length = Math.max(current.length, end);
    const fragments =
      current.fragments.length > 0
        ? binaryCutRange(current.fragments, start, end)
        : current.fragments;
    const next = { ...current, length, ranges, fragments };
    await this.#save(next, signal);
    return binaryProgress(next);
  }

  async [BINARY_RECEIVE_FRAGMENT](bytes, offset, signal) {
    this.#check();
    binaryCheckLength(bytes.byteLength, BINARY_MAX_WRITE);
    const { size, chunkSize } = this.manifest;
    const end = binaryCheckLength(offset + bytes.byteLength, size);
    if (
      bytes.byteLength === 0 ||
      (offset % chunkSize === 0 && (end === size || end % chunkSize === 0))
    ) {
      return this.write(bytes, offset, { signal });
    }
    const release = this.#budget.reserve(bytes.byteLength);
    try {
      const owned = new Uint8Array(bytes);
      const write = async () => {
        let receipt = await this.#loadPending();
        for (let position = offset; position < end;) {
          const start = position - (position % chunkSize);
          const limit = Math.min(start + chunkSize, size);
          const stop = Math.min(limit, end);
          if (!binaryContains(receipt.ranges, start, limit)) {
            const piece = owned.subarray(position - offset, stop - offset);
            const bounds = [position, start, limit];
            receipt = await this.#addFragment(receipt, piece, bounds, signal);
          }
          position = stop;
        }
        return binaryProgress(receipt);
      };
      return await this.#track(this.#mutate(write));
    } finally {
      release();
    }
  }

  async #addFragment(receipt, bytes, bounds, signal) {
    signal?.throwIfAborted();
    const [offset, start, limit] = bounds;
    const end = offset + bytes.byteLength;
    const { fragments, ranges } = receipt;
    const added = binaryAddRange(fragments, offset, end);
    if (binaryOverlaps(fragments, offset, end)) {
      const withdrawn = binaryCutRange(fragments, offset, end);
      await this.#save({ ...receipt, fragments: withdrawn }, signal);
    }
    const files = this.#files.binary;
    await files.write(this.#bodies, this.id, offset, bytes, { signal });
    signal?.throwIfAborted();
    const length = Math.max(receipt.length, end);
    if (!binaryContains(added, start, limit)) {
      const next = { ...receipt, length, fragments: added };
      await this.#save(next, signal);
      return next;
    }
    const remaining = binaryCutRange(added, start, limit);
    const release = this.#budget.reserve(limit - start);
    try {
      const count = limit - start;
      const chunk = await files.read(this.#bodies, this.id, start, count);
      await this.#verify(chunk, start, limit);
    } catch (error) {
      await this.#save({ ...receipt, length, fragments: remaining }, signal);
      throw error;
    } finally {
      release();
    }
    const confirmed = binaryAddRange(ranges, start, limit);
    const next = {
      ...receipt,
      length,
      ranges: confirmed,
      fragments: remaining,
    };
    await this.#save(next, signal);
    return next;
  }

  async #verify(bytes, start, end) {
    const { size, chunkSize, chunks } = this.manifest;
    const isStartAligned = start % chunkSize === 0;
    const isEndAligned = end === size || end % chunkSize === 0;
    if (!isStartAligned || !isEndAligned || bytes.byteLength !== end - start) {
      throw new RangeError('Binary write is not aligned to manifest chunks');
    }
    const digests = await binaryChunkDigests(bytes, this.manifest);
    const first = start / chunkSize;
    for (let i = 0; i < digests.length; i++) {
      if (digests[i] !== chunks[first + i]) {
        throw new Error('Binary chunk hash mismatch');
      }
    }
  }

  // Groups sequential bytes into one physical part (browser) or one 4 MiB
  // block (node) per write and receipt; close() acknowledges the tail
  writer(options = {}) {
    this.#check();
    const { offset, signal } = options;
    const { partSize } = this.#files;
    const physical = Number.isFinite(partSize) ? partSize : BINARY_CHUNK;
    const manifest = this.manifest;
    const group = manifest ? binaryBlockSize(manifest.chunkSize) : physical;
    let buffer = null;
    let start = 0;
    let used = 0;
    let limit = 0;
    let release = null;
    const queued = [];
    let controller;
    const events = { cancel: null, onAbort: null };
    let flushing = null;
    const stop = () => {
      if (release === null) return;
      const releaseBuffer = release;
      release = null;
      if (flushing === null) releaseBuffer();
      else flushing.then(releaseBuffer, releaseBuffer);
      buffer = null;
      signal?.removeEventListener('abort', events.onAbort);
      this.#writers.delete(events.cancel);
      for (let i = 0; i < queued.length; i++) queued[i]();
      queued.length = 0;
    };
    const cancel = (reason) => {
      controller.error(reason);
      stop();
    };
    const onAbort = () => cancel(signal.reason);
    events.cancel = cancel;
    events.onAbort = onAbort;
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
        const releaseChunk = queued.shift();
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
        } finally {
          releaseChunk?.();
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
    const size = (chunk) => {
      try {
        if (!(chunk instanceof Uint8Array)) {
          throw new TypeError('Binary writer expects Uint8Array');
        }
        binaryCheckLength(chunk.byteLength, BINARY_MAX_WRITE);
        if (release === null) throw new Error('Binary writer is closed');
        if (queued.length >= BINARY_MAX_OPERATIONS) {
          throw new Error('Binary writer queue limit reached');
        }
        queued.push(this.#budget.reserve(Math.max(1, chunk.buffer.byteLength)));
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
    return this.#track(this.#truncate(size));
  }

  async #truncate(size) {
    if (this.#reader !== null || this.manifest !== null) {
      throw new Error('Sealed or manifest-bound binary cannot be truncated');
    }
    const truncate = async () => {
      const receipt = await this.#loadPending();
      binaryCheckLength(size, receipt.chunkSize * BINARY_MAX_CHUNKS);
      const ranges = binaryCutRange(receipt.ranges, size, Infinity);
      const declared = receipt.size === null ? null : size;
      const next = { ...receipt, size: declared, length: size, ranges };
      if (size < receipt.length) await this.#save(next);
      await this.#files.binary.truncate(this.#bodies, this.id, size);
      if (size >= receipt.length) await this.#save(next);
      return binaryProgress(next);
    };
    return this.#mutate(truncate);
  }

  async read(offset, length) {
    this.#check();
    binaryCheckLength(offset, Infinity);
    binaryCheckLength(length, BINARY_MAX_READ);
    binaryCheckLength(offset + length, Infinity);
    if (this.#reader !== null) return this.#reader.read(offset, length);
    const release = this.#budget.reserve(length);
    try {
      return await this.#track(this.#read(offset, length));
    } finally {
      release();
    }
  }

  #read(offset, length) {
    const read = async () => {
      if (this.#reader !== null) return this.#reader.read(offset, length);
      const receipt = await this.#load();
      if (!binaryContains(receipt.ranges, offset, offset + length)) {
        throw new RangeError('Binary range is not confirmed');
      }
      if (length === 0) return new Uint8Array(0);
      return this.#files.binary.read(this.#bodies, this.id, offset, length);
    };
    return this.#inspect(read);
  }

  stream(offset = 0, length = undefined, options = {}) {
    this.#check();
    if (this.#reader !== null) {
      return this.#reader.stream(offset, length, options);
    }
    const { blockSize = BINARY_BLOCK, signal } = options;
    binaryCheckLength(offset, Infinity);
    if (blockSize < 1) throw new RangeError('Invalid stream block size');
    binaryCheckLength(blockSize, BINARY_MAX_READ);
    if (length !== undefined) {
      binaryCheckLength(length, Infinity);
      binaryCheckLength(offset + length, Infinity);
    }
    let release = null;
    const open = async () => {
      const key = binaryMutationKey(this.namespace, this.id);
      release = await binaryHold(this.#files, key);
      signal?.throwIfAborted();
      if (this.#reader !== null) {
        return this.#reader.stream(offset, length, { blockSize, signal });
      }
      const receipt = await this.#load();
      const count = length ?? receipt.length - offset;
      binaryCheckLength(count, Infinity);
      if (!binaryContains(receipt.ranges, offset, offset + count)) {
        throw new RangeError('Binary range is not confirmed');
      }
      return this.#files.binary.stream(
        this.#bodies,
        this.id,
        offset,
        count,
        blockSize,
      );
    };
    const close = () => release?.();
    return binaryStream(open, {
      blockSize,
      signal,
      budget: this.#budget,
      streams: this.#streams,
      length,
      close,
    });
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

  // Frozen under the exclusive mutation lock: one traversal hashes the whole
  // file and every chunk, then the descriptor is published before the
  // receipt is retired
  async #seal({ signal, authorize, published }) {
    const seal = async () => {
      signal?.throwIfAborted();
      if (this.#reader !== null) {
        const { namespace, hash, digest, size } = this.#reader;
        const ref = { namespace, hash, digest, size };
        const read = (offset, length) => this.#reader.read(offset, length);
        const isAuthorized = await authorize?.(ref, read);
        if (isAuthorized === false) {
          throw new Error('Binary publication is not authorized');
        }
        await published?.(ref);
        return;
      }
      const loaded = await this.#load();
      const isPending = loaded.state === 'pending';
      const receipt = isPending ? await this.#freeze(loaded, signal) : loaded;
      const read = async (offset, length) => {
        binaryCheckLength(offset, receipt.size);
        binaryCheckLength(length, BINARY_MAX_READ);
        binaryCheckLength(offset + length, receipt.size);
        const release = this.#budget.reserve(length);
        try {
          return await this.#files.binary.read(
            this.#bodies,
            this.id,
            offset,
            length,
          );
        } finally {
          release();
        }
      };
      const isAuthorized = await authorize?.(binaryRefOf(receipt), read);
      if (isAuthorized === false) {
        throw new Error('Binary publication is not authorized');
      }
      const rechunk = (chunkSize) =>
        this.#scan({ ...receipt, chunkSize, manifest: null }, signal);
      const descriptor = await binaryPublish(
        this.#files,
        receipt,
        rechunk,
        signal,
      );
      signal?.throwIfAborted();
      await published?.(binaryRefOf(receipt));
      await binaryRemoveReceipt(this.#files, this.namespace, this.id);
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

  async #freeze(receipt, signal) {
    const size = receipt.size ?? receipt.length;
    if (!binaryContains(receipt.ranges, 0, size)) {
      throw new Error('Binary has unconfirmed ranges');
    }
    const files = this.#files.binary;
    const physical = await files.size(this.#bodies, this.id);
    const isCreated = physical >= 0 || size > 0;
    if (physical < size && isCreated) {
      throw new Error('Confirmed binary bytes are missing');
    }
    if (physical !== size) {
      await files.truncate(this.#bodies, this.id, size);
    }
    const manifest = await this.#scan({ ...receipt, size }, signal);
    const ranges = size > 0 ? [[0, size]] : [];
    const state = 'sealed';
    const sealed = { ...receipt, size, length: size, manifest, ranges, state };
    await this.#save(sealed, signal);
    return sealed;
  }

  async #scan(receipt, signal) {
    const { chunkSize, size } = receipt;
    const limit = Math.min(
      BINARY_MAX_READ,
      this.#budget.available,
      Math.max(BINARY_CHUNK, chunkSize * BINARY_HASHES),
    );
    const block = chunkSize * Math.max(1, Math.floor(limit / chunkSize));
    const release = this.#budget.reserve(Math.min(size, block));
    try {
      const { binary } = this.#files;
      const open = () => binary.stream(this.#bodies, this.id, 0, size, block);
      const source = binaryStream(open, {
        blockSize: block,
        length: size,
        signal,
      });
      return await binaryScan(source, receipt, block, signal);
    } finally {
      release();
    }
  }

  close() {
    this.#closing ??= this.#close();
    return this.#closing;
  }

  async #close() {
    const reason = new Error('Binary draft is closed');
    for (const stop of this.#writers) stop(reason);
    const stopping = Array.from(this.#streams, (stop) => stop(reason));
    await Promise.allSettled(stopping);
    await Promise.allSettled(this.#pending);
    this.#context.handles.delete(this);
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
  #isClosed = false;
  #context = null;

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
    this.#context = { files: this.#files, budget, handles, owner: this };
  }

  #check() {
    if (this.#isClosed) throw new Error('Binary store is closed');
  }

  async estimate() {
    this.#check();
    const estimate = await this.#files.estimate?.();
    return estimate ?? null;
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
      throw new Error('Binary handle limit reached');
    }
    const opening = open();
    this.#opening.add(opening);
    return opening.finally(() => this.#opening.delete(opening));
  }

  async open(options = {}) {
    return this.#openHandle(() => this.#openDraft(options));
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
      throw new Error('Binary hash conflicts with its manifest');
    }
    const maxSize =
      (manifest?.chunkSize ?? this.#chunkSize) * BINARY_MAX_CHUNKS;
    if (size !== undefined) binaryCheckLength(size, maxSize);
    if (manifest !== null && size !== undefined && manifest.size !== size) {
      throw new Error('Binary size conflicts with its manifest');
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
      const prepared = await this.#files.lock(key, 'exclusive', prepare);
      signal?.throwIfAborted();
      const draft = { namespace, id, release, reader: null, ...prepared };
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
    const partSize = binaryPartSize(this.#files);
    const receipt = await binaryReadReceipt(this.#files, namespace, id);
    const recovery = { checked: 0, confirmed: 0, bytes: 0 };
    if (receipt === null) {
      if (existing) throw binaryMissing();
      const bodies = binaryFolder(namespace, 'bodies');
      const physical = await this.#files.binary.size(bodies, id);
      if (physical >= 0) throw new Error('Binary body already exists');
      const chunkSize = manifest?.chunkSize ?? this.#chunkSize;
      const kind = manifest?.hash ?? hash ?? 'sha256';
      if (!binaryCheckHash(kind, chunkSize)) {
        throw new RangeError('Tree hash needs a power-of-two chunk size');
      }
      const created = {
        version: BINARY_VERSION,
        namespace,
        body: id,
        partSize,
        hash: kind,
        size,
        length: 0,
        chunkSize,
        manifest,
        ranges: [],
        fragments: [],
        state: 'pending',
      };
      await binaryWriteReceipt(this.#files, created, signal);
      return { manifest, recovery };
    }
    const expected = receipt.manifest;
    const isSizeConflict = size !== null && receipt.size !== size;
    const isSameManifest =
      expected !== null && binarySameManifest(expected, manifest ?? expected);
    const isHashConflict = hash !== undefined && hash !== receipt.hash;
    if (isSizeConflict || isHashConflict) {
      throw new Error('Binary draft options conflict');
    }
    if (manifest !== null && !isSameManifest) {
      throw new Error('Binary draft options conflict');
    }
    const pendingTransfer = receipt.state === 'pending' && expected !== null;
    const restored =
      recover && pendingTransfer
        ? await this.#recover(receipt, signal)
        : recovery;
    return { manifest: expected, recovery: restored };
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

  async receive(handle, offset, bytes, options = {}) {
    this.#check();
    const isDraft = handle instanceof BinaryDraft && this.#handles.has(handle);
    if (!isDraft || handle.manifest === null) {
      throw new TypeError('Binary receive requires a manifest-bound draft');
    }
    binaryCheckLength(offset, handle.manifest.size);
    if (!(bytes instanceof Uint8Array)) {
      throw new TypeError('Binary receive expects Uint8Array');
    }
    return handle[BINARY_RECEIVE_FRAGMENT](bytes, offset, options.signal);
  }

  async #find(ref) {
    const found = await binaryReadDescriptor(this.#files, ref);
    if (found === null) return null;
    const isSize = ref.size === undefined || found.manifest.size === ref.size;
    return isSize ? found : null;
  }

  openPreview(reference) {
    return this.#openHandle(async () => {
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
        unlock = await binaryHold(
          this.#files,
          binaryMutationKey(namespace, id),
        );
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
    });
  }

  async openSealed(ref) {
    return this.#openHandle(() => this.#openReader(ref));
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

  async has(ref) {
    this.#check();
    const found = await this.#find(binaryReference(ref));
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
        await this.#files.write(folder, name, JSON.stringify(pin));
      } else {
        await this.#files.remove(folder, name);
      }
      return isPinned;
    };
    const key = binaryDescriptorKey(ref);
    return this.#files.lock(key, 'exclusive', update);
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
      const text = await this.#files.read(folder, name);
      if (text === undefined) continue;
      const ref = binaryReference(JSON.parse(text));
      if (ref.namespace !== namespace || binaryIdentity(ref) !== key) {
        throw new Error('Invalid binary pin');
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
    if (status === 'pinned') throw new Error('Pinned binary cannot be evicted');
    if (status === 'local-only') {
      throw new Error('Eviction requires an available remote copy');
    }
    return status === 'removed';
  }

  async evict(ref, options = {}) {
    const { remoteAvailable } = options;
    if (typeof remoteAvailable !== 'function') {
      throw new Error('Eviction requires an available remote copy');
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
    const remove = async () => {
      const receipt = await binaryReadReceipt(this.#files, namespace, id);
      if (receipt === null) return 'missing';
      if (receipt.state === 'sealed') {
        const ref = binaryRefOf(receipt);
        const current = await binaryReadDescriptor(this.#files, ref);
        if (current?.body === id) {
          await binaryRemoveReceipt(this.#files, namespace, id);
          return 'removed';
        }
      }
      await binaryRemoveReceipt(this.#files, namespace, id);
      await this.#files.binary.remove(bodies, id);
      return 'removed';
    };
    const exclusive = (isFree) => {
      if (!isFree) return 'busy';
      const key = binaryMutationKey(namespace, id);
      return this.#files.lock(key, 'exclusive', remove);
    };
    const retention = binaryRetentionKey(namespace, id);
    const status = await this.#files.tryLock(retention, exclusive);
    if (status === 'busy') throw binaryBusy();
    return status === 'removed';
  }

  // One mark set of identity keys from the caller, one sweep. Listing order
  // matters (bodies, receipts, descriptors): publication writes the
  // descriptor before it retires the receipt, so a live body is seen in one
  // of the later lists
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
          throw new Error('Invalid binary reference mark');
        }
      }
      return this.#collect(namespace, referenced, selected, signal);
    };
    // Record writes and compaction both need the exclusive records lock.
    // Sweeps of the same namespace also need consistent removal reports.
    const sweep = () =>
      this.#files.lock('records', 'shared', collect, { signal });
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
        if (identity === null) throw new Error('Invalid binary descriptor');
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
    const sweep = async (held) => {
      if (!held) return;
      const pending = binaryFolder(namespace, 'pending');
      const receipt = await files.read(pending, `${id}.json`);
      if (receipt !== undefined) return;
      await files.remove(binaryFolder(namespace, 'manifests'), `${id}.json`);
    };
    return files.tryLock(binaryMutationKey(namespace, id), sweep);
  }

  async close() {
    if (this.#isClosed) return;
    this.#isClosed = true;
    await Promise.allSettled(this.#opening);
    const handles = Array.from(this.#handles);
    const closing = handles.map((handle) => handle.close());
    await Promise.allSettled(closing);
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
    if (error.code === 'BINARY_MISSING') return null;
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
    const isAuthorized = await authorize?.(resource);
    if (isAuthorized === false) {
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
    const open = () => reader.stream(start, length, { blockSize: MEDIA_BLOCK });
    const body = binaryStream(open, {
      blockSize: MEDIA_BLOCK,
      signal,
      length,
      close,
    });
    return new Response(body, { status, headers });
  } catch (error) {
    await release();
    throw error;
  }
};

// chain.js

const BLOCK_DOMAIN = 'gs:block:1';
const BLOCK_DATA_DOMAIN = 'gs:block-data:1';
const TAIL_FILE = 'tail.json';
const CHAIN_FOLDER = 'audit';
const GENESIS_DATA = { genesis: true };
const MEMBER_CACHE_LIMIT = 1024;
const UUID_BITS = 128;

const blockFolderOf = (folder, hash) => `${folder}/blocks/${hash.slice(0, 2)}`;

const auditRecordHeader = (block) => {
  const header = { ...block };
  delete header.data;
  return header;
};

const hashHeader = (block) => {
  const body = block.record === true ? auditRecordHeader(block) : block;
  return digest(BLOCK_DOMAIN, withoutSignature(body));
};

// Hash the supplied payload even if a caller changed it after reading a block.
const hashBlock = async (block) => {
  if (block.record !== true) return hashHeader(block);
  const dataHash = await digest(BLOCK_DATA_DOMAIN, block.data);
  return hashHeader({ ...block, dataHash });
};

const isSequence = (value) => Number.isSafeInteger(value) && value >= 0;

// The authenticated header distinguishes record publication from arbitrary
// payloads on the same chain.
const auditRecordData = (data) => {
  const eviction = data?.operation === 'evict';
  const valid = eviction ? data.checksum === null : isDigest(data?.checksum);
  return data?.type === 'record' && isUuid(data.id) && valid ? data : null;
};

const checkRouting = (routing) => {
  if (!routing || !isUuid(routing.id)) return false;
  if (routing.checksum !== null && !isDigest(routing.checksum)) return false;
  if (!isSequence(routing.count)) return false;
  const { links } = routing;
  if (!Array.isArray(links) || links.length > UUID_BITS) return false;
  let depth = -1;
  for (const link of links) {
    if (!Array.isArray(link) || link.length !== 2) return false;
    const [bit, hash] = link;
    if (!Number.isInteger(bit) || bit <= depth || bit >= UUID_BITS) {
      return false;
    }
    if (!isDigest(hash)) return false;
    depth = bit;
  }
  return true;
};

const uuidSplit = (left, right) => {
  let bit = 0;
  for (let i = 0; i < left.length; i++) {
    if (left[i] === '-') continue;
    const different = parseInt(left[i], 16) ^ parseInt(right[i], 16);
    if (different !== 0) return bit + Math.clz32(different) - 28;
    bit += 4;
  }
  return UUID_BITS;
};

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
  if (isSigned !== (block.signer !== undefined)) return 'Incomplete signature';
  if (isSigned && !isSegment(block.signer)) return 'Invalid signer';
  if ((block.sequence === 0) !== isRoot) return 'Invalid previous link';
  if (
    isRoot &&
    (block.recordRoot !== null ||
      canonical(block.data) !== canonical(GENESIS_DATA))
  ) {
    return 'Invalid genesis';
  }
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

class Blockchain {
  #files = null;
  #folder = '';
  #lockKey = '';
  #id = '';
  #tail = null;
  #verifiedTail = null;
  #members = new Map();
  #signer = null;
  #verifiedKey = null;
  #issued = new WeakSet();
  #keys = null;
  #now = null;

  constructor(options) {
    const {
      files,
      folder = CHAIN_FOLDER,
      signer = null,
      keys = null,
    } = options;
    this.#files = files;
    this.#folder = folder;
    this.#lockKey = `chain:${folder}`;
    this.#signer = signer && Object.freeze({ ...signer });
    this.#keys = keys;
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

  open(chain) {
    return this.serialize(async () => {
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
      const entry = await this.#load(tail.hash);
      await this.#requireLink(tail.hash, tail.sequence, entry);
    });
  }

  async #createGenesis(chain) {
    const id = chain ?? createUuid();
    if (!isUuid(id)) throw new TypeError('Chain id must be a UUID');
    this.#id = id;
    const block = this.#blockOf(-1, null, GENESIS_DATA, null);
    const prepared = await this.#finish(block);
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
      await this.#requireLink(hash, sequence, await this.#load(hash));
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

  #blockOf(sequence, previous, data, recordRoot) {
    const timestamp = this.#now();
    const next = sequence + 1;
    const body = { chain: this.#id, sequence: next, previous, timestamp };
    if (recordRoot !== undefined) body.recordRoot = recordRoot;
    if (this.#signer) body.signer = this.#signer.keyId;
    return { ...body, data: copyJson(data) };
  }

  async #finish(block) {
    const hash = await hashHeader(block);
    if (!this.#signer) return { hash, block: copyJson(block) };
    const { privateKey, keyId } = this.#signer;
    const signature = await sign(privateKey, BLOCK_DOMAIN, hash);
    const publicKey = await this.#publicKeyOf(keyId);
    // The private key matches a trusted key once and for all: a key lookup
    // is still asked every time, and a different key is checked again
    let verified = !!publicKey && publicKey === this.#verifiedKey;
    if (publicKey && !verified) {
      verified = await verify(publicKey, BLOCK_DOMAIN, hash, signature);
    }
    if (!verified) {
      throw codedError('EUNTRUSTED', 'Audit signer does not match trusted key');
    }
    this.#verifiedKey = publicKey;
    return { hash, block: { ...block, signature } };
  }

  #writeBlockFile(hash, block) {
    const folder = blockFolderOf(this.#folder, hash);
    return this.#files.write(folder, `${hash}.json`, canonical(block));
  }

  #removeBlockFile(hash) {
    const folder = blockFolderOf(this.#folder, hash);
    return this.#files.remove(folder, `${hash}.json`);
  }

  async #publish(prepared) {
    const { hash, block } = prepared;
    const { sequence } = block;
    await this.#writeTail({ chain: this.#id, sequence, hash });
    if (this.#verifiedTail === block.previous) this.#verifiedTail = hash;
    this.#tail = { hash, sequence };
    this.#rememberMember(hash, sequence);
    return hash;
  }

  addBlock(data) {
    return this.serialize(async () => {
      const tail = await this.#refresh();
      const { hash: root } = await this.#recordRoot(tail);
      const block = this.#blockOf(tail.sequence, tail.hash, data, root);
      const prepared = await this.#finish(block);
      const { hash, sequence } = tail;
      const candidate = prepared.hash;
      await this.#writeTail({ chain: this.#id, sequence, hash, candidate });
      await this.#writeBlockFile(prepared.hash, prepared.block);
      return this.#publish(prepared);
    });
  }

  // The record frontier remains the sole recovery intent. A candidate is
  // durable before the callback publishes the referencing record.
  publishRecord(data, callback) {
    return this.serialize(async () => {
      const tail = await this.#refresh();
      const block = this.#blockOf(tail.sequence, tail.hash, data);
      const record = auditRecordData(block.data);
      if (!record) throw new TypeError('Invalid record publication');
      const { id, checksum } = record;
      block.record = true;
      block.routing = await this.#nextRouting(tail, id, checksum);
      block.dataHash = await digest(BLOCK_DATA_DOMAIN, block.data);
      const prepared = await this.#finish(block);
      await this.#writeBlockFile(prepared.hash, prepared.block);
      const result = await callback(copyJson(prepared));
      await this.#publish(prepared);
      return result;
    });
  }

  async prepare(data) {
    const tail = await this.head();
    const { hash: root } = await this.#recordRoot(tail);
    const block = this.#blockOf(tail.sequence, tail.hash, data, root);
    return this.#finish(block);
  }

  commit(prepared) {
    return this.serialize(async () => {
      const { hash, block } = copyJson(prepared);
      const tail = await this.#refresh();
      if (tail.hash === hash) return hash;
      const isNext = tail.sequence + 1 === block.sequence;
      if (!isNext || tail.hash !== block.previous) {
        throw codedError('ECONFLICT', 'Chain tail moved since prepare');
      }
      const actual = await hashHeader(block);
      const reason = await this.#checkLink(hash, block.sequence, { block });
      const { hash: root } = await this.#recordRoot(tail);
      if (actual !== hash || reason || block.recordRoot !== root) {
        throw codedError('EINVALID', 'Prepared block is not valid');
      }
      await this.#writeBlockFile(hash, block);
      return this.#publish({ hash, block });
    });
  }

  recover(candidate, isCommitted, options = {}) {
    return this.serialize(async () => {
      const tail = await this.#refresh();
      if (!candidate) return this.tail;
      if (!isDigest(candidate)) {
        throw codedError('EINVALID', 'Invalid audit hash');
      }
      if (tail.hash === candidate) {
        const entry = await this.#load(candidate);
        await this.#requireLink(candidate, tail.sequence, entry);
        if (isCommitted) {
          options.verify?.(entry.block.data, entry.block);
          this.#rememberMember(candidate, tail.sequence);
          return this.tail;
        }
        throw codedError('EINVALID', 'Audit tail is ahead of the record');
      }
      const block = await this.#readCandidate(candidate);
      const isNext = block !== null && block.sequence === tail.sequence + 1;
      const isLinked = isNext && block.previous === tail.hash;
      if (isCommitted) {
        if (block) options.verify?.(block.data, block);
        if (isLinked) {
          await this.#checkNextRouting(tail, block);
          await this.#publish({ hash: candidate, block });
        } else {
          await this.requireMember(candidate, block, options.checkpoints);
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
    if (!entry.block) return null;
    await this.#requireLink(hash, entry.block.sequence, entry);
    return entry.block;
  }

  #rememberMember(hash, sequence) {
    if (this.#members.size >= MEMBER_CACHE_LIMIT) {
      this.#members.delete(this.#members.keys().next().value);
    }
    this.#members.set(hash, sequence);
  }

  async requireMember(hash, block, checkpoints) {
    const sequence = block?.sequence;
    if (this.#members.get(hash) === sequence && sequence !== undefined) return;
    if (block && !block.pruned) {
      const tail = await this.head();
      if (await this.#isMember(hash, sequence, tail, checkpoints)) {
        this.#rememberMember(hash, sequence);
        return;
      }
    }
    throw codedError('EINVALID', 'Committed audit block is missing');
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
      const reason = await this.#checkLink(current, position, entry);
      if (reason || entry.block.previous === null) return false;
      current = entry.block.previous;
      position--;
    }
    return position === sequence && current === hash;
  }

  async #recordRoot(tail) {
    const { hash, sequence } = tail;
    const entry = await this.#load(hash);
    const header = entry.marker?.header;
    if (header && header.sequence === sequence) return { hash, block: header };
    await this.#requireLink(hash, sequence, entry);
    const { block } = entry;
    if (block.record === true) return { hash, block };
    return { hash: block.recordRoot, block: null };
  }

  async #readRouting(hash, nextSequence) {
    const entry = await this.#load(hash);
    const block = entry.block ?? entry.marker?.header;
    if (block?.record !== true || block.sequence >= nextSequence) {
      throw codedError('EINVALID', 'Invalid audit routing link');
    }
    if (entry.block) await this.#requireLink(hash, block.sequence, entry);
    return block;
  }

  // Only the link for the first differing bit can lead to the target.
  // Every step must match at least one more bit and follow an older block.
  async *#recordPath(tail, id, root) {
    let { hash, block } =
      root === undefined ? await this.#recordRoot(tail) : { hash: root };
    let sequence = tail.sequence + 1;
    let depth = -1;
    while (hash !== null) {
      block ??= await this.#readRouting(hash, sequence);
      const { routing } = block;
      const split = uuidSplit(id, routing.id);
      if (split <= depth) {
        throw codedError('EINVALID', 'Invalid audit routing prefix');
      }
      yield { hash, routing, depth, split };
      if (split === UUID_BITS) return;
      hash = routing.links.find(([bit]) => bit === split)?.[1] ?? null;
      sequence = block.sequence;
      depth = split;
      block = null;
    }
  }

  // Re-root the index at the new record. Links encountered before its
  // split keep their subtrees. The old node heads the opposite subtree.
  async #nextRouting(tail, id, checksum, root) {
    const links = [];
    let count = 0;
    for await (const { hash, routing, depth, split } of this.#recordPath(
      tail,
      id,
      root,
    )) {
      if (depth === -1) count = routing.count;
      if (split === UUID_BITS && routing.checksum !== null) count--;
      for (const link of routing.links) {
        const [bit] = link;
        if (bit > depth && bit < split) links.push(link);
      }
      if (split < UUID_BITS) links.push([split, hash]);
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
        root === undefined ? (await this.#recordRoot(tail)).hash : root;
      if (block.recordRoot === expected) return;
    }
    throw codedError('EINVALID', 'Invalid next audit routing commitment');
  }

  async latestRecord(id) {
    if (!isUuid(id)) return null;
    if (this.#verifiedTail !== this.#tail.hash) await this.verifyTail(null);
    for await (const { hash, routing, split } of this.#recordPath(
      this.#tail,
      id,
    )) {
      if (split === UUID_BITS) return { hash, checksum: routing.checksum };
    }
    return null;
  }

  async recordRoot() {
    const tail = this.#tail;
    const { hash, block } = await this.#recordRoot(tail);
    if (hash !== null && !block) await this.#readRouting(hash, tail.sequence);
    return hash;
  }

  async recordCount() {
    const tail = this.#tail;
    const { hash, block } = await this.#recordRoot(tail);
    if (hash === null) return 0;
    if (block) return block.routing.count;
    const root = await this.#readRouting(hash, tail.sequence);
    return root.routing.count;
  }

  // Recheck the unsigned suffix once on open. A signed checkpoint commits
  // both its last block and its record root even after detail is pruned.
  async verifyTail(sealed) {
    const head = this.#tail;
    let { hash, sequence } = head;
    const floor = sealed?.sequence ?? -1;
    if (sequence < floor) {
      throw codedError('EINVALID', 'Chain is behind the sealed range');
    }
    while (sequence > floor) {
      const entry = await this.#load(hash);
      const block = entry.block ?? entry.marker?.header;
      if (entry.block) {
        await this.#requireLink(hash, sequence, entry);
      } else if (!block || block.sequence !== sequence) {
        throw codedError(
          'EINVALID',
          'Pruned audit history requires a trusted checkpoint',
        );
      }
      if (sequence === 0) break;
      const previous = { hash: block.previous, sequence: sequence - 1 };
      const root = previous.sequence === floor ? sealed.recordRoot : undefined;
      await this.#checkNextRouting(previous, block, root);
      hash = previous.hash;
      sequence = previous.sequence;
    }
    if (sealed && hash !== sealed.hash) {
      throw codedError('EINVALID', 'Chain does not extend sealed range');
    }
    this.#verifiedTail = head.hash;
  }

  async #load(hash) {
    const folder = blockFolderOf(this.#folder, hash);
    const text = await this.#files.read(folder, `${hash}.json`);
    if (text === undefined) {
      const pruned = await this.#files.read(folder, `${hash}.pruned`);
      const marker =
        pruned === '' ? { pruned: true, hash, chain: this.#id } : null;
      return {
        block: null,
        marker,
        reason: (pruned && 'Invalid pruning marker') || '',
      };
    }
    const value = parseJson(text);
    if (value !== null && value.pruned === true) {
      const { header } = value;
      if (header !== undefined) {
        const reason = await this.#checkPrunedHeader(hash, value, header);
        if (reason) return { block: null, marker: null, reason };
      }
      return { block: null, marker: value, reason: '' };
    }
    if (typeof value !== 'object' || value === null) {
      return { block: null, marker: null, reason: 'Corrupted block' };
    }
    const actual = await hashHeader(value);
    if (actual !== hash) {
      return { block: null, marker: null, reason: 'Block hash mismatch' };
    }
    return { block: value, marker: null, reason: '' };
  }

  async readBlock(hash) {
    if (!isDigest(hash)) throw new TypeError(`Invalid block hash: ${hash}`);
    const entry = await this.#load(hash);
    if (entry.block) {
      await this.#requireLink(hash, entry.block.sequence, entry);
      this.#issued.add(entry.block);
      return entry.block;
    }
    if (entry.marker?.hash === hash) return entry.marker;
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
    await this.#requireLink(hash, value.sequence, { block: value });
    await this.serialize(async () => {
      const existing = await this.#load(hash);
      if (existing.marker || existing.block) return;
      if (existing.reason) throw codedError('EINVALID', existing.reason);
      await this.#writeBlockFile(hash, value);
    });
    return hash;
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
    const folder = blockFolderOf(this.#folder, hash);
    if (!marker && block.record !== true) {
      // The filename identifies deliberately unavailable detail. Only a
      // validation boundary needs sequence metadata and a signed proof.
      await this.#files.write(folder, `${hash}.pruned`, '');
      await this.#removeBlockFile(hash);
      return;
    }
    const { chain, sequence, previous, timestamp } = block;
    const head = { pruned: true, hash, chain, sequence, previous, timestamp };
    if (block.record === true) head.header = auditRecordHeader(block);
    const text = canonical({ ...marker, ...head });
    await this.#files.write(folder, `${hash}.json`, text);
  }

  async #publicKeyOf(keyId) {
    const signer = this.#signer;
    const isOwn = signer && signer.keyId === keyId && signer.publicKey;
    if (isOwn) return signer.publicKey;
    if (!this.#keys) return null;
    const publicKey = await this.#keys(keyId);
    return publicKey ?? null;
  }

  async #checkSignature(hash, block) {
    if (block.signature === undefined) {
      return this.#signer ? 'Missing block signature' : '';
    }
    const publicKey = await this.#publicKeyOf(block.signer);
    if (!publicKey) return `Signer key unavailable: ${block.signer}`;
    const { signature } = block;
    const isValid = await verify(publicKey, BLOCK_DOMAIN, hash, signature);
    return isValid ? '' : 'Invalid block signature';
  }

  async #checkPrunedHeader(hash, marker, header) {
    const invalid = 'Invalid pruned audit routing header';
    if (!header) return invalid;
    const actual = await hashHeader(header);
    if (
      actual !== hash ||
      marker.hash !== hash ||
      marker.previous !== header.previous ||
      marker.timestamp !== header.timestamp ||
      marker.chain !== header.chain ||
      header.data !== undefined
    ) {
      return invalid;
    }
    return this.#checkLink(hash, marker.sequence, { block: header }, true);
  }

  async #checkLink(hash, sequence, entry, isHeader = false) {
    if (entry.reason) return `${entry.reason}: ${hash}`;
    const block = entry.block;
    const reason = checkBlock(block, isHeader);
    if (reason) return `${reason}: ${hash}`;
    if (block.chain !== this.#id) return `Foreign chain block: ${hash}`;
    if (block.sequence !== sequence) return `Sequence mismatch: ${hash}`;
    if (!isHeader && block.record === true) {
      const dataHash = await digest(BLOCK_DATA_DOMAIN, block.data);
      if (block.dataHash !== dataHash) {
        return `Block data hash mismatch: ${hash}`;
      }
    }
    return this.#checkSignature(hash, block);
  }

  async #requireLink(hash, sequence, entry) {
    const reason = await this.#checkLink(hash, sequence, entry);
    if (reason) throw codedError('EINVALID', reason);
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
      const reason = await this.#checkLink(hash, sequence, entry);
      if (reason) return result(false, 'full', reason);
      count++;
      if (sequence === 0) break;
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
      (sealed.recordRoot !== null && !isDigest(sealed.recordRoot)))
  ) {
    return false;
  }
  if (!isSegment(signer) || !isPosition(first) || !isPosition(last)) {
    return false;
  }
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

const isSignedBy = async (checkpoint, hash, publicKey) => {
  const { signature } = checkpoint;
  if (typeof signature !== 'string') return false;
  const key =
    typeof publicKey === 'function'
      ? await publicKey(checkpoint.signer)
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

const checkProofStep = async (step, leaf, previous, publicKey) => {
  const checkpoint = step.checkpoint;
  if (!isCheckpoint(checkpoint)) return null;
  if (previous !== null && !isParentOf(checkpoint, previous)) return null;
  const { index, path } = step;
  const { count: size, root } = checkpoint;
  const isIncluded = await verifyInclusion({ leaf, index, size, path, root });
  if (!isIncluded) return null;
  const hash = await hashCheckpoint(checkpoint);
  if (publicKey) {
    const isValid = await isSignedBy(checkpoint, hash, publicKey);
    if (!isValid) return null;
  }
  return hash;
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
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    if (step.checkpoint?.chain !== trusted.chain) return false;
    const hash = await checkProofStep(step, leaf, previous, publicKey);
    if (hash === null) return false;
    if (hash === trustedHash) return true;
    leaf = await leafHash('checkpoint', hash);
    previous = step.checkpoint;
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
    const { hash, sequence, recordRoot } = blocks.current;
    await pages.append(['block', hash]);
    if (first === null) first = sequence;
    tip = { sequence, hash, recordRoot };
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
  #publicKey = null;
  #signed = new Set();
  #isPairVerified = false;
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
    this.#signer = signer;
    this.#publicKey =
      options.keys ?? options.publicKey ?? signer?.publicKey ?? null;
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
        state.recordRoot !== (sealed?.recordRoot ?? null))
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
      page.push({ hash, sequence, recordRoot, timestamp: block.timestamp });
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
      await this.#writeJson(receipts, `${hash}.json`, { start });
      await this.#files.remove(folder, `${hash}.json`);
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

  async #sign(body) {
    const hash = await hashCheckpoint(body);
    if (!isSegment(this.#signer?.keyId) || !this.#publicKey) {
      throw codedError(
        'EUNTRUSTED',
        'Checkpoint signer and trusted key required',
      );
    }
    const { privateKey } = this.#signer;
    const signature = await sign(privateKey, CHECKPOINT_DOMAIN, hash);
    const checkpoint = { ...body, signature };
    // The signer's private key matches a fixed trusted key once and for all
    if (!this.#isPairVerified) {
      const valid = await isSignedBy(checkpoint, hash, this.#publicKey);
      if (!valid) {
        throw codedError(
          'EUNTRUSTED',
          'Checkpoint signer does not match trusted key',
        );
      }
      this.#isPairVerified = typeof this.#publicKey !== 'function';
    }
    this.#remember(hash, signature);
    return { hash, checkpoint };
  }

  // A fixed trusted key gives the same answer for the same signed hash, so
  // successes are kept; a key lookup can change and is asked every time
  #remember(hash, signature) {
    if (typeof this.#publicKey === 'function') return;
    if (this.#signed.size >= SIGNED_CACHE) {
      this.#signed.delete(this.#signed.values().next().value);
    }
    this.#signed.add(`${hash}:${signature}`);
  }

  async #isSigned(checkpoint, hash) {
    if (this.#signed.has(`${hash}:${checkpoint.signature}`)) return true;
    const signed = await isSignedBy(checkpoint, hash, this.#publicKey);
    if (signed) this.#remember(hash, checkpoint.signature);
    return signed;
  }

  async #publish(
    state,
    period,
    content,
    prior = this.read(period.level, period.start),
  ) {
    const { level, start, end } = period;
    const { leaves, first, last, children } = content;
    const root = content.root || merkleRoot(await leafHashesOf(leaves));
    const count = content.count ?? leaves.length;
    const previous = state.heads[level]?.hash ?? null;
    const signer = this.#signer?.keyId;
    const header = {
      level,
      start,
      end,
      chain: state.chain,
      protocol: CHECKPOINT_PROTOCOL,
    };
    const range = { first, last, count, root: await root, previous };
    if (!signer) {
      throw codedError('EUNTRUSTED', 'Checkpoint signer required');
    }
    const existing = await prior;
    const { sequence, hash: lastHash, recordRoot } = state;
    const sealed = content.sealed ?? { sequence, hash: lastHash, recordRoot };
    const body = {
      ...header,
      ...range,
      sealed: sealed.sequence < 0 ? null : sealed,
      signer,
    };
    if (state.tip && (!existing || existing.prior)) body.prior = state.tip;
    if (children !== undefined) body.children = children;
    const folder = this.#location(period);
    const hash = await hashCheckpoint(body);
    const known = existing ? await hashCheckpoint(existing) : '';
    const isSame = known === hash;
    if (existing && !isSame) {
      throw codedError('ECONFLICT', 'Sealed checkpoint differs');
    }
    const signed = isSame ? { checkpoint: existing } : await this.#sign(body);
    const valid = isSame ? await this.#isVerified(existing, known) : true;
    if (!valid) {
      throw codedError('EINVALID', 'Invalid checkpoint signature');
    }
    if (!isSame) {
      await this.#writeJson(folder, `${start}.json`, signed.checkpoint);
    }
    const heads = { ...state.heads, [level]: { end, hash } };
    const cursor = Math.max(state.cursor, end);
    const tip = { hash, level, start };
    const next = { ...state, cursor, heads, tip, ...sealed };
    await this.#saveState(next);
    return { state: next, checkpoint: signed.checkpoint };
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
      const valid = await this.#isVerified(checkpoint);
      if (!valid) {
        throw codedError('EINVALID', 'Invalid child checkpoint');
      }
      children.push(await hashCheckpoint(checkpoint));
      if (first === null) first = checkpoint.first;
      if (checkpoint.last !== null) last = checkpoint.last;
      time = child.end;
    }
    const leaves = children.map((hash) => ['checkpoint', hash]);
    return { leaves, first, last, children };
  }

  async #rollUp(state, published) {
    let next = state;
    for (let i = 1; i < PERIOD_LEVELS.length; i++) {
      const level = PERIOD_LEVELS[i];
      const period = this.#periodOf(level, next.cursor - 1);
      if (period.end !== next.cursor || period.start < next.origin) break;
      if (isSealed(next.heads, i, period.end)) continue;
      const content = await this.#childrenOf(period);
      const result = await this.#publish(next, period, content);
      published.push(result.checkpoint);
      next = result.state;
    }
    return next;
  }

  seal(nowMs = this.#now()) {
    return this.#chain.serialize(async () => {
      const published = [];
      const stored = await this.#loadState();
      const blocks = await this.#unsealedBlocks(stored);
      try {
        let state = stored ?? this.#initialState(blocks.current);
        await this.#loadPending();
        await this.#settleSealed(state);
        state = await this.#rollUp(state, published);
        const pending = this.#pendingList();
        const limit = this.#periodOf('epoch', nowMs).start;
        let position = 0;
        while (state.cursor < limit) {
          const nextBlock = blocks.current?.timestamp ?? Infinity;
          const nextEntry = pending[position]?.start ?? Infinity;
          const nextMs = Math.min(nextBlock, nextEntry);
          const period = this.#nextPeriod(state.cursor, limit, nextMs);
          const isEpoch = period.level === 'epoch';
          const empty = { leaves: [], first: null, last: null };
          const prior = await this.read(period.level, period.start);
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
          state = await this.#rollUp(result.state, published);
        }
        return published;
      } finally {
        await blocks.close();
      }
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
    const isSigned = publicKey
      ? await isSignedBy(commitment, hash, publicKey)
      : false;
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
      if (last?.header && last.hash !== hash) {
        const digest = await hashCheckpoint(last.header);
        const prior = await isSignedBy(last.header, last.hash, publicKey);
        const evidence = options.evidence ?? [];
        if (!Array.isArray(evidence) || evidence.length > MAX_CONTINUITY) {
          throw codedError('ELIMIT', 'Child continuity evidence limit');
        }
        const result = await compareAnchor(last.header, commitment, {
          publicKey,
          evidence,
        });
        if (digest !== last.hash || !prior || result !== 'extends') {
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
      signal?.throwIfAborted();
      await this.#files.write(
        children,
        name,
        canonical({ ...heads, [level]: slot, latest: slot }),
        { signal },
      );
      signal?.throwIfAborted();
      await this.#files.write(folder, `${hash}.json`, text, { signal });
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
      const found =
        position === undefined
          ? page.leaves.findIndex(
              ([type, item], i) => i >= start && type === kind && item === hash,
            )
          : start;
      if (
        position !== undefined &&
        (page.leaves[found][0] !== kind || page.leaves[found][1] !== hash)
      ) {
        return null;
      }
      if (found >= 0) {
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
    const signature = await sign(
      this.#signer.privateKey,
      INVOCATION_DOMAIN,
      receipt,
    );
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
    return (
      !!trusted &&
      !!this.#publicKey &&
      verifyProof(proof, trusted, this.#publicKey)
    );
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
    if (!this.#publicKey || checkpoint.chain !== this.#chain.id) return false;
    return this.#isSigned(checkpoint, hash);
  }

  async #pinProofs(pinned) {
    let count = 0;
    for (let i = 0; i < pinned.length; i++) {
      const hash = pinned[i];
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
      count++;
    }
    return count;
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
    const epoch = { checkpoint, head, pinned, marker, counts, upper: null };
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
    const { checkpoint, head, pinned, marker, counts } = epoch;
    const { leaves } = page;
    const memo = new Map();
    const kept = new Set();
    const read = new Map();
    for (const [kind, hash] of leaves) {
      if (kind !== 'block' || pinned.has(hash)) continue;
      if (hash === head.hash) {
        kept.add(hash);
      } else if (this.#retainBlock) {
        const block = await this.#chain.readBlock(hash);
        if (block.pruned) continue;
        const keep = await this.#retainBlock(
          hash,
          block.data,
          block.record === true,
        );
        if (keep) kept.add(hash);
        else read.set(hash, block);
      }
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
      // deleting the intermediate signed checkpoints they depend on.
      const retain = new Set(pinned);
      for (const prefix of HEX) {
        const names = await this.#files.list(
          `${this.#folder}/proofs/${prefix}`,
        );
        for (const name of names) {
          const hash = name.slice(0, -5);
          if (isDigest(hash)) retain.add(hash);
        }
      }
      counts.proofs += await this.#pinProofs(Array.from(retain));
      const kept = new Set(pinned);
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
          const isValid = await this.#isVerified(checkpoint);
          if (!isValid) {
            throw codedError('EINVALID', 'Unverified checkpoint');
          }
          const hash = await hashCheckpoint(checkpoint);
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
const CONTRACT_LOCAL = new WeakMap();
const CONTRACT_REGISTRY = new Map();

const checkDefinition = (name, version) => {
  if (typeof name !== 'string' || name === '') {
    throw new TypeError('Contract name must be a non-empty string');
  }
  if (typeof version !== 'string' && !Number.isSafeInteger(version)) {
    throw new TypeError('Contract version must be a string or an integer');
  }
};

const checkSize = (value, label) => {
  const size = canonicalBytes(value).length;
  if (size <= CONTRACT_MAX_BYTES) return;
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
  checkSize(definition, 'definition');
  const hash = await digest(CONTRACT_DOMAIN, definition);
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

const auditFailure = async (storage, evidence, error) => {
  if (!storage.audit) return;
  const status = error?.code === 'ECONFLICT' ? 'conflict' : 'failed';
  const record = { type: 'invocation', ...evidence, status };
  try {
    await storage.audit({ ...record, timestamp: Date.now() });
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
    this.#storage = storage;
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
    const observed = [];
    for (const entry of this.#reads) observed.push([entry[0], entry[1]]);
    return observed;
  }

  close() {
    this.#closed = true;
    return this.#active === 0;
  }

  async #read(id) {
    if (this.#closed) throw codedError('ECLOSED', 'Contract reader closed');
    if (!isUuid(id)) throw new TypeError('Invalid contract record id');
    this.#signal?.throwIfAborted();
    const isKnown = this.#reads.has(id);
    if (!isKnown && this.#reads.size >= this.#maxReads) {
      throw codedError('ELIMIT', 'Contract read set limit');
    }
    if (!isKnown) this.#reads.set(id, undefined);
    this.#active++;
    try {
      const record = await this.#storage.readRecord(id);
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
      !isUuid(receipt.target) ||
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
    const record = await storage.readRecord(uuidFromDigest(hash));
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
    checkSize(result, 'result');
    return copyJson(result);
  }

  async execute(storage, options) {
    const { target, input = null, signal = null } = options;
    if (!isUuid(target)) throw new TypeError('Invalid target id');
    if (storage !== this.#storage) {
      throw codedError('EUNTRUSTED', 'Different contract store');
    }
    checkSize(input, 'input');
    const invocation = createUuid();
    const contract = this.hash;
    const base = { contract, version: this.version, invocation, target };
    const access = this.#access ?? options.access;
    const reader = new DataReader(storage, { ...options, access });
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
      const result = await this.#run(reader, copyJson(input), context);
      if (!reader.close()) {
        throw codedError('EBUSY', 'Pending contract reads');
      }
      const observed = reader.observed;
      const digested = await digest('gs:record:1', result);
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
      const { revision, block } = await storage.commitResult(commit);
      return { result, revision, block, evidence };
    } catch (error) {
      await auditFailure(storage, base, error);
      throw error;
    } finally {
      reader.close();
    }
  }
}

// The host approves a local procedure and target on this connection.
// A record write grant alone never authorizes invocation.
const remoteContract = async (
  storage,
  method,
  request,
  authorize,
  context,
  access,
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
    !isUuid(request.target)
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
      const current = meta.sync ? meta : await storage.metadata(meta.id);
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
    const record = await storage.readRecord(target);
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
    });
    const result = await program.execute(storage, {
      ...request,
      access: scoped,
      signal: access.signal,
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
  checkSize(receipt, 'evidence');
  return receipt;
};

// permissions.js

const SELECTORS = ['scope', 'entity', 'namespace', 'prefix'];
const RIGHTS = ['read', 'write', 'delete', 'sync'];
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

const ruleAllows = (rule, operation, resource, data) => {
  if (rule.sync !== true || rule[operation] !== true) return false;
  if (resource.namespace !== undefined) return matchesBinary(rule, resource);
  if (!matchesRecord(rule, resource)) return false;
  if (rule.fields === undefined) return true;
  return data !== undefined && matchesFields(rule.fields, data);
};

class GrantSession {
  token = '';
  client = null;
  cipher = null;
  rules = [];
  controller = new AbortController();
  release = null;

  constructor(token, rules, options) {
    this.token = token;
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
    for (let i = 0; i < rules.length; i++) {
      if (ruleAllows(rules[i], operation, resource, data)) return true;
    }
    return false;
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
    assert(operation, ref);
    if (session.resource) {
      const ok = await session.resource(operation, ref);
      if (ok !== true) throw accessDenied();
    }
    signal.throwIfAborted();
  };
  return {
    token,
    signal,
    cipher,
    permit,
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
    if (!Array.isArray(rules) || rules.length === 0) {
      throw new TypeError('Permission rules are required');
    }
    const policy = structuredClone(rules);
    if (!policy.every(checkRule)) {
      throw new TypeError('Unsupported or invalid permission rule');
    }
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
    if (!Array.isArray(rules)) {
      throw new TypeError('Permission rules are required');
    }
    const policy = structuredClone(rules);
    if (!policy.every(checkRule)) {
      throw new TypeError('Unsupported or invalid permission rule');
    }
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
  let publicKey;
  if (options.resolveSigner) {
    publicKey = await options.resolveSigner(
      proof.keyId,
      proof.version,
      meta,
      proof.epoch,
    );
  } else if (
    options.signer?.keyId === proof.keyId &&
    (options.signer.version ?? 1) === proof.version
  ) {
    publicKey = options.signer.publicKey;
  } else if (authority) {
    publicKey = (await keys.load(proof.keyId, { version: proof.version }))
      ?.publicKey;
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
  if (!signer?.privateKey || (authority && signer.keyId !== authority.keyId)) {
    throw accessDenied();
  }
  const proof = {
    keyId: signer.keyId,
    version: signer.version ?? 1,
    epoch: authority?.epoch ?? signer.epoch ?? 0,
    serial: (previous?.proof?.serial ?? 0) + 1,
    parent: previous?.revision ?? null,
  };
  proof.signature = await sign(
    signer.privateKey,
    RECORD_SIGNATURE,
    signatureData(fields, proof),
  );
  return proof;
};

// sync.js

const SYNC_UNIT = 'globalstorage';
const SYNC_FOLDER = 'sync';
const PAGE_LIMIT = 128;
const NODE_PAGE = 64;
const ANCESTRY_STEP = 16;
const MAX_SELECTION_IDS = 4096;
const PAGE_BUDGET = 1024 * 1024;
const TRANSFER_MEMORY = 16 * 1024 * 1024;
const TRANSFER_PARTS = 16384;
const FRAME_BYTES = 64 * 1024;
const TRANSFER_CONCURRENCY = 4;
const REMOTE_STATUS = {
  EACCESS: 403,
  ECONTRACT: 422,
  EPROTOCOL: 400,
  ECIPHER: 400,
  ESCHEMA: 422,
  ECONFLICT: 409,
  EUNIQUE: 409,
  ELIMIT: 413,
  BINARY_MISSING: 404,
  BINARY_BUSY: 423,
  ENOANCHOR: 404,
  EUNTRUSTED: 403,
};
const combinedSignal = (first, second) =>
  second && first !== second ? AbortSignal.any([first, second]) : first;

const untilAborted = (promise, signal) => {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const stop = () => reject(signal.reason);
    signal.addEventListener('abort', stop, { once: true });
    Promise.resolve(promise)
      .then(resolve, reject)
      .finally(() => signal.removeEventListener('abort', stop));
  });
};

const SYNC_STORAGE = Symbol('storage synchronization');

const anchorResource = () => ({ id: '', entity: 'anchor', scope: 'audit' });

const pageSize = (limit) => {
  if (limit === undefined) return PAGE_LIMIT;
  const isValid = Number.isInteger(limit) && limit > 0 && limit <= PAGE_LIMIT;
  if (!isValid) throw new RangeError('Invalid sync page');
  return limit;
};

// A checked selection is a copy: later changes by the caller do not apply
const checkSelection = (selection = {}) => {
  const keys = Object.keys(selection);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    const value = selection[key];
    const isText = typeof value === 'string';
    const isIds = key === 'ids' && Array.isArray(value) && value.every(isUuid);
    const isKnown = ['entity', 'scope', 'prefix'].includes(key) && isText;
    if (!isIds && !isKnown) throw new TypeError('Invalid sync selection');
  }
  const { ids } = selection;
  if (ids === undefined) return { ...selection };
  if (ids.length > MAX_SELECTION_IDS) {
    throw new TypeError('Too many sync selection ids');
  }
  return { ...selection, ids: ids.slice() };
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

// Records named by a selection, read directly in records.scan order (shard,
// then id) after a previous scan key, instead of scanning every shard
async function* selectedInventory(records, ids, after) {
  const from = after ? shardOf(after) + after : '';
  const keys = Array.from(new Set(ids), (id) => shardOf(id) + id);
  const pending = keys.filter((key) => key > from).sort();
  for (const key of pending) {
    const envelope = await records.read(key.slice(2));
    if (envelope) yield envelope;
  }
}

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

const openTransfer = async (binary, ref, manifest, signal) => {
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
  });
};

const withTransfer = async (
  binary,
  ref,
  manifest,
  operation,
  { retainPartial = true, signal } = {},
) => {
  const draft = await openTransfer(binary, ref, manifest, signal);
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

// Private exchanges authenticate every payload with its direction and context
const rangeContext = (unit, direction, ref, offset, length) => [
  unit,
  direction,
  ref.namespace,
  ref.hash,
  ref.digest,
  offset,
  length,
];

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

const transferStream = async (stream, plan, outer, work, request) => {
  const controller = new AbortController();
  const signal = combinedSignal(outer, controller.signal);
  let stopping = null;
  const stop = () => {
    stopping ??= stopStream(stream);
  };
  const fail = (error) => controller.abort(error);
  const run = async (task) => {
    try {
      await task();
    } catch (error) {
      fail(error);
    }
  };
  const invoke = async () => {
    signal.throwIfAborted();
    const pending = Promise.resolve().then(() => {
      signal.throwIfAborted();
      return request();
    });
    const response = await untilAborted(pending, signal);
    if (response?.length !== plan.length) {
      throw codedError('EPROTOCOL', 'Invalid transfer length');
    }
  };
  signal.addEventListener('abort', stop, { once: true });
  try {
    signal.throwIfAborted();
    const local = run(() => work(signal, fail));
    if (request) await Promise.all([local, run(invoke)]);
    else await local;
    signal.throwIfAborted();
    return { length: plan.length };
  } finally {
    signal.removeEventListener('abort', stop);
    if (signal.aborted) stop();
    await stopping;
  }
};

const makePacket = async (part, lane, signal) => {
  const { ref, unit, key, direction, authorize, reader } = lane;
  signal.throwIfAborted();
  await authorize();
  const { offset, length } = part;
  const bytes = await reader.read(offset, length);
  await authorize();
  signal.throwIfAborted();
  const context = rangeContext(unit, direction, ref, offset, length);
  return key ? sealBytes(key, bytes, context) : bytes;
};

const sendTransfer = (stream, plan, lane, outer, request) => {
  const send = async (signal, fail) => {
    const { parts, concurrency } = plan;
    const pending = [];
    const prepare = () => {
      const { value: part } = parts.next();
      if (!part) return;
      const job = makePacket(part, lane, signal);
      job.catch(fail);
      pending.push(job);
    };
    try {
      for (let i = 0; i < concurrency; i++) prepare();
      while (pending.length > 0) {
        const bytes = await pending.shift();
        for (let at = 0; at < bytes.byteLength; at += FRAME_BYTES) {
          signal.throwIfAborted();
          const frame = bytes.subarray(at, at + FRAME_BYTES);
          if (!stream.write(frame)) await stream.drain();
        }
        prepare();
      }
      signal.throwIfAborted();
      stream.end();
    } catch (error) {
      fail(error);
      throw error;
    } finally {
      await Promise.allSettled(pending);
    }
  };
  return transferStream(stream, plan, outer, send, request);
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

const acceptPacket = async (part, packet, lane, signal) => {
  const { ref, unit, key, direction, authorize, binary, draft } = lane;
  const { offset, length } = part;
  const context = rangeContext(unit, direction, ref, offset, length);
  const bytes = key ? await openBytes(key, packet, context) : packet;
  if (bytes.byteLength !== length) {
    throw codedError('EPROTOCOL', 'Invalid range length');
  }
  signal.throwIfAborted();
  await authorize();
  await binary.receive(draft, offset, bytes, { signal });
};

const receiveTransfer = (readable, plan, lane, outer, request) => {
  const receive = async (signal, fail) => {
    const { parts, concurrency } = plan;
    const pending = [];
    try {
      for await (const { part, packet } of transferPackets(
        readable,
        parts,
        signal,
      )) {
        const job = acceptPacket(part, packet, lane, signal);
        job.catch(fail);
        pending.push(job);
        if (pending.length >= concurrency) await pending.shift();
      }
    } catch (error) {
      fail(error);
      throw error;
    } finally {
      await Promise.allSettled(pending);
    }
  };
  return transferStream(readable, plan, outer, receive, request);
};

const streamsOf = (context) => {
  const hasStreams = typeof context.getStream === 'function';
  return hasStreams ? context : context.client;
};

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

const MAX_REVISION_NODES = 65536;
const MAX_REVISION_FRONTIER = 4096;
const MAX_REVISION_CURSOR = 416 * 1024;
const LINEAR_REVISION_CACHE = NODE_PAGE * 4;
const staleImport = Symbol('retry import');
const staleValidation = Symbol('retry revision validation');
const validHeads = (heads) => isSortedDigests(heads, 256);
const revisionContext = (offer, access) => [
  'revision-continuation',
  access.token,
  offer.id,
  offer.revision,
];

const revisionFence = (meta, boundaries) =>
  digest('gs:revision:continuation:1', [meta.checksum, boundaries]);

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
  if (!access.allowHistory(meta)) throw accessDenied();
  return { ...header, kind: 'revisions' };
};

const snapshotPage = (storage, cursor, options) => {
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
          records.push(message);
          if (message.kind === 'revisions') offered.add(meta.id);
          bytes += size;
        }
      }
      position = next;
      return records.length < limit && bytes < PAGE_BUDGET;
    };
    if (Object.hasOwn(position, 'scan')) {
      const { scan, horizon } = position;
      if (
        (scan !== '' && !isUuid(scan)) ||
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
        const { meta, text } = item;
        let envelope = null;
        if (isSelected(meta)) {
          envelope = text ? await files.read(meta.id, text) : item;
        }
        const accepted = await take(envelope, null, { scan: meta.id, horizon });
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
    for (const entry of page.entries) {
      const envelope = await internals.records.read(entry.id);
      const next = { epoch: page.cursor.epoch, seq: entry.seq };
      const accepted = await take(envelope, entry, next);
      if (!accepted) {
        access.signal.throwIfAborted();
        return { records, cursor: position, more: true };
      }
    }
    access.signal.throwIfAborted();
    return { records, cursor: page.cursor, more: page.more };
  });
};

// Inventory cursors can pass over UUIDs outside the grant,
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

const filteredPage = async (storage, start, options) => {
  const { access } = options;
  const internal = storage[SYNC_STORAGE];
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
  const page = await snapshotPage(storage, start, {
    ...options,
    access: staged,
  });
  const records = [];
  for (const message of page.records) {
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
  const page =
    access.hasReadFilter === false
      ? await snapshotPage(storage, start, options)
      : await filteredPage(storage, start, options);
  if (Object.hasOwn(page.cursor ?? {}, 'scan')) {
    page.cursor = await sealCursor(storage, page.cursor, selection);
  }
  return page;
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

const canReadSnapshot = async (internal, snapshot, access) => {
  if (!snapshot) return false;
  const meta = copyJson(snapshot.meta);
  const allowed = await access.canRead(meta, copyJson(snapshot.data));
  if (!allowed) return false;
  return internal.observe(
    () => !access.signal.aborted && snapshot.generation === internal.sequence(),
  );
};

const currentRead = async (storage, id, revision, access) => {
  const internal = storage[SYNC_STORAGE];
  const snapshot = await exportSnapshot(internal, id, revision, access);
  return canReadSnapshot(internal, snapshot, access);
};

const revisionSnapshot = async (internal, offer, access) => {
  access.signal.throwIfAborted();
  const row = await internal.records.read(offer.id);
  if (
    row?.meta.strategy !== 'versioned' ||
    row.meta.revision !== offer.revision ||
    !isExportable(internal, row.meta, access) ||
    !access.allowHistory(row.meta)
  ) {
    throw accessDenied();
  }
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

const readRevisionNodes = async (storage, offer, cursor, options) => {
  const { access, known = [], have = [] } = options;
  if (!access) throw accessDenied();
  if (
    !isUuid(offer?.id) ||
    !isDigest(offer.revision) ||
    (cursor !== null &&
      (typeof cursor !== 'string' || cursor.length > MAX_REVISION_CURSOR)) ||
    !validHeads(known) ||
    !validHeads(have)
  ) {
    throw codedError('EPROTOCOL', 'Invalid revision continuation');
  }
  const internal = storage[SYNC_STORAGE];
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
    const { meta, fence, boundaries: cuts } = snapshot;
    if (continuation && continuation.fence !== fence) {
      throw codedError('ECONFLICT', 'Revision history changed');
    }
    const boundaries = new Set(cuts);
    const roots = continuation?.roots ?? meta.heads;
    const stop = new Set(known.concat(continuation?.seen ?? []));
    const omit = new Set(have);
    const pending = new Set(roots);
    const limit =
      known.length && known.length < NODE_PAGE ? ANCESTRY_STEP : NODE_PAGE;
    const nodes = [];
    let bytes = jsonCost([]);
    for (const hash of pending) {
      if (nodes.length === limit) break;
      if (stop.has(hash)) continue;
      const node = await records.readNode(meta.id, hash, meta);
      if (!node) throw codedError('EPROTOCOL', 'Missing advertised revision');
      const parent = node.parents[0];
      const cut = isKeyframe(node) && boundaries.has(parent) ? parent : null;
      const item = { hash, node: omit.has(hash) ? null : node, cut };
      const cost = jsonCost(item) + (nodes.length ? 2 : 0);
      if (bytes + cost > PAGE_BUDGET) {
        if (nodes.length) break;
        throw codedError('ELIMIT', 'Revision node exceeds page budget');
      }
      nodes.push(item);
      bytes += cost;
      if (cut === null) {
        for (const next of node.parents) pending.add(next);
      }
    }
    const covered = new Set(nodes.map(({ hash }) => hash));
    const rest = [...pending].filter(
      (hash) => !covered.has(hash) && !stop.has(hash),
    );
    if (rest.length > MAX_REVISION_FRONTIER) {
      throw codedError('ELIMIT', 'Revision frontier exceeds its limit');
    }
    const seen = (continuation?.seen ?? []).concat([...covered]).slice(-256);
    const next = rest.length
      ? await sealText(key, { fence, roots: rest, seen }, context)
      : null;
    access.signal.throwIfAborted();
    return { nodes, cursor: next };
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

const checkIncoming = (storage, message, before) => {
  const entity = storage.entity(message.entity);
  const isIdentity = isUuid(message.id) && typeof message.scope === 'string';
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
  const kinds = {
    mutable: 'state',
    immutable: 'immutable',
    versioned: 'revisions',
  };
  if (
    message.kind !== kinds[entity.strategy] &&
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

const receivedPlan = (
  internals,
  entity,
  message,
  before,
  state,
  deleted,
  access,
) => {
  const { id, scope, proof } = message;
  const options = {
    scope,
    entity: entity.name,
    proof,
    signal: access.signal,
    origin: 'remote',
  };
  return internals.plan({ id, options }, entity, before, state, deleted);
};

// A received copy of the stored state changes nothing unless it adds a proof
const isCurrent = (before, entity, message) =>
  before?.meta.schema === entity.version &&
  (!message.proof || before.meta.proof);

const receiveMutable = async (internals, entity, message, before, access) => {
  if (!isDelta(message.state)) throw codedError('EPROTOCOL', 'Invalid delta');
  const state = before?.state ?? emptyMutable();
  const next = merge(state, message.state);

  const previous = mutableData(state);
  const data = mutableData(next);
  const isLive = data !== null;
  const identity = {
    id: message.id,
    entity: entity.name,
    scope: message.scope,
  };
  // Authorize the joined result and the state it replaces, not the fragment
  if (previous !== null) access.assert('write', identity, previous);
  if (!isLive) access.assert('delete', identity, previous);
  if (data !== null) {
    internals.checkData(entity, data, previous);
    access.assert('write', identity, data);
  }
  await access.validate({ ...message, deleted: !isLive }, data, previous);
  if (next === state && isCurrent(before, entity, message)) return false;

  const plan = receivedPlan(
    internals,
    entity,
    message,
    before,
    next,
    !isLive,
    access,
  );
  const delta = diff(state, next);
  await internals.commit(plan, { kind: 'delta', delta }, previous, data);
  return true;
};

const receiveImmutable = async (internals, entity, message, before, access) => {
  const value = copyJson(message.state);
  access.assert('write', message, value);
  await access.validate(message, value, before?.state ?? null);
  if (before) {
    if (canonical(before.state) !== canonical(value)) {
      throw codedError('ECONFLICT', 'Immutable record differs');
    }
    if (isCurrent(before, entity, message)) return false;
  }
  internals.checkData(entity, value, null);
  const plan = receivedPlan(
    internals,
    entity,
    message,
    before,
    value,
    false,
    access,
  );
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

class RevisionImport {
  constructor(internal, context) {
    Object.assign(this, context);
    this.internal = internal;
    this.previous = this.before?.meta.heads ?? [];
    this.missing = new Set(this.message.heads);
    this.known = new Set(this.previous);
    this.localPending = new Set(this.previous);
    this.recent = new Map();
    this.staged = new Map();
    this.links = new Map();
    this.linearPages =
      this.message.heads.length === 1 && this.previous.length <= 1 ? [] : null;
    this.anchors = new Set();
    this.cuts = new Set();
    this.repeated = 0;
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
        canonical([...this.oldCuts]) !== canonical(cuts)
      ) {
        throw staleImport;
      }
      return operation();
    });
  }

  read(hash) {
    return this.internal.observe(async () => {
      this.signal.throwIfAborted();
      const node = await this.internal.records.readNode(
        this.message.id,
        hash,
        this.message,
      );
      return node;
    });
  }

  // Each page retains one pointer to its linear history. Coalescing adjacent
  // pointers bounds memory without storing entire node graphs for a long chain.
  rememberLinearPage(page) {
    if (!page.count) return;
    if (this.linearPages.length === MAX_REVISION_FRONTIER) {
      for (let i = 0; i < this.linearPages.length; i += 2) {
        this.linearPages[i / 2] = {
          tip: this.linearPages[i].tip,
          count: this.linearPages[i].count + this.linearPages[i + 1].count,
        };
      }
      this.linearPages.length /= 2;
    }
    this.linearPages.push(page);
  }

  async *linearOrder(hash, count, load) {
    if (count > NODE_PAGE) {
      const younger = Math.floor(count / 2);
      let parent = hash;
      for (let i = 0; i < younger; i++) {
        const node = await load(parent);
        if (!node) throw codedError('EPROTOCOL', 'Missing staged revision');
        [parent] = node.parents;
      }
      yield* this.linearOrder(parent, count - younger, load);
      yield* this.linearOrder(hash, younger, load);
      return;
    }
    const nodes = [];
    for (let i = 0; i < count; i++) {
      const node = await load(hash);
      if (!node) throw codedError('EPROTOCOL', 'Missing staged revision');
      nodes.push({ hash, node });
      [hash] = node.parents;
    }
    yield* nodes.reverse();
  }

  async *replayLinearPages(load) {
    for (let i = this.linearPages.length - 1; i >= 0; i--) {
      const { tip, count } = this.linearPages[i];
      yield* this.linearOrder(tip, count, load);
    }
  }

  async loadLinearLinks(load) {
    if (this.links.size === LINEAR_REVISION_CACHE) {
      for await (const { hash, node } of this.replayLinearPages(load)) {
        this.links.set(hash, {
          kind: node.kind,
          parents: node.parents,
          schema: node.schema,
        });
        if (this.links.size > MAX_REVISION_NODES) {
          throw codedError('ELIMIT', 'Revision graph exceeds its limit');
        }
      }
    }
    this.linearPages = null;
  }

  link(hash, node, cut) {
    if (!this.linearPages || this.links.size < LINEAR_REVISION_CACHE) {
      this.links.set(hash, {
        kind: node.kind,
        parents: node.parents,
        schema: node.schema,
      });
    }
    if (cut !== null) this.cuts.add(cut);
    for (const parent of node.parents) {
      if (parent !== cut && !this.links.has(parent)) this.missing.add(parent);
    }
    if (
      this.links.size > MAX_REVISION_NODES ||
      this.missing.size > MAX_REVISION_FRONTIER
    ) {
      throw codedError('ELIMIT', 'Revision graph exceeds its limit');
    }
  }

  pending() {
    for (const hash of this.missing) {
      if (!this.known.has(hash)) continue;
      this.anchors.add(hash);
      this.missing.delete(hash);
    }
    return this.missing.size > 0;
  }

  async probeKnown(limit) {
    const { records } = this.internal;
    const { id } = this.message;
    let probes = 0;
    for (const hash of this.localPending) {
      if (probes === limit) break;
      this.localPending.delete(hash);
      if (this.recent.has(hash)) continue;
      probes++;
      const node = await records.readNode(id, hash, this.before.meta);
      if (!node) continue;
      if (this.known.size < 256) this.known.add(hash);
      this.recent.set(hash, { kind: node.kind, parents: node.parents });
      if (this.known.size === 256) break;
      if (!isKeyframe(node) || !this.oldCuts.has(node.parents[0])) {
        for (const parent of node.parents) this.localPending.add(parent);
      }
    }
  }

  async stage(nodes) {
    if (
      !Array.isArray(nodes) ||
      nodes.length === 0 ||
      nodes.length > NODE_PAGE ||
      jsonCost(nodes) > PAGE_BUDGET
    ) {
      throw codedError('ELIMIT', 'Invalid revision page');
    }
    const received = new Set();
    let accepted = 0;
    const linear = { tip: null, count: 0 };
    const { id } = this.message;
    const { records } = this.internal;
    await this.guard(this.internal.write, async () => {
      for (const item of nodes) {
        this.signal.throwIfAborted();
        const { hash, node: body, cut } = item ?? {};
        const prior = this.links.get(hash);
        const requested = this.missing.has(hash) || prior;
        if (!requested || received.has(hash)) {
          throw codedError('EPROTOCOL', 'Unrequested revision body');
        }
        received.add(hash);
        const cached = prior ?? this.staged.get(hash);
        const node = cached ?? body;
        const valid = node && isSortedDigests(node.parents, 16);
        if (
          !valid ||
          (cut !== null && (!isKeyframe(node) || cut !== node.parents[0]))
        ) {
          throw codedError('EPROTOCOL', 'Invalid revision body or boundary');
        }
        if (!cached) {
          await records.writeNode(id, hash, node, this.message);
        } else if (body !== null) {
          await validateNode(hash, body, this.message);
        }
        this.missing.delete(hash);
        if (!prior) {
          if (this.linearPages && node.parents.length > 1) {
            this.rememberLinearPage(linear);
            const load = (hash) => records.readNode(id, hash, this.message);
            await this.loadLinearLinks(load);
          }
          if (this.linearPages) {
            linear.tip ??= hash;
            linear.count++;
          }
          this.link(hash, node, cut);
          accepted++;
        }
      }
      if (this.linearPages) this.rememberLinearPage(linear);
      if (!accepted && ++this.repeated > NODE_PAGE) {
        throw codedError('EPROTOCOL', 'Revision continuation made no progress');
      }
      if (accepted) this.repeated = 0;
      if (this.pending() && this.known.size < 256) {
        await this.probeKnown(ANCESTRY_STEP);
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
      internal.checkData(entity, data);
      await internal.validateData(entity, data, null);
    }
    await access.validate(meta, copyJson(data), null);
    this.signal.throwIfAborted();
  }

  mergeHeads(possible, offered, cuts) {
    const { internal, message, previous } = this;
    const advertised = new Set(message.heads);
    const candidates = new Set(advertised);
    for (const head of previous) {
      if (!possible.has(head) || advertised.has(head)) candidates.add(head);
    }
    return this.guard(internal.observe, async () => {
      const cutsByHash = new Set(cuts);
      const local = this.recent;
      for (const head of advertised) {
        if (previous.includes(head)) continue;
        if (this.known.has(head)) {
          candidates.delete(head);
          continue;
        }
        if (
          !previous.length ||
          (advertised.size === 1 &&
            offered.heads.length === 1 &&
            previous.every((hash) => possible.has(hash)))
        ) {
          continue;
        }
        const ancestors = revisionAncestry(possible, [head]);
        const pending = new Set(previous);
        for (const hash of pending) {
          if (pending.size > MAX_REVISION_NODES) {
            throw codedError('ELIMIT', 'Revision traversal limit');
          }
          if (hash === head) {
            candidates.delete(head);
            break;
          }
          // A shared ancestor cannot lead back to the advertised head.
          if (ancestors.has(hash)) continue;
          let node = local.get(hash);
          if (!node) {
            const stored = await internal.records.readNode(
              message.id,
              hash,
              message,
            );
            if (!stored) {
              throw codedError(
                'EPROTOCOL',
                'Incomplete merged revision ancestry',
              );
            }
            node = { kind: stored.kind, parents: stored.parents };
            local.set(hash, node);
          }
          if (isKeyframe(node) && cutsByHash.has(node.parents[0])) continue;
          for (const parent of node.parents) pending.add(parent);
        }
      }
      return [...candidates].sort();
    });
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
    if (
      advertised.every((hash) => this.known.has(hash)) &&
      (!message.proof || before?.meta.proof)
    ) {
      await this.guard(internal.observe, () => {});
      return false;
    }
    const cuts = [...new Set([...this.oldCuts, ...this.cuts])].sort();
    const [previous] = this.previous;
    const linear =
      this.linearPages &&
      this.links.size === LINEAR_REVISION_CACHE &&
      (!previous || this.anchors.has(previous) || this.cuts.has(previous));
    let heads = advertised;
    let offered;
    if (!linear) {
      if (this.linearPages) {
        await this.loadLinearLinks((hash) => this.read(hash));
      }
      const possible = new Map(this.links);
      for (const hash of this.anchors) {
        if (!possible.has(hash)) {
          possible.set(hash, { kind: 'snapshot', parents: [] });
        }
      }
      for (const hash of this.previous) {
        if (this.cuts.has(hash) && !possible.has(hash)) {
          possible.set(hash, { kind: 'snapshot', parents: [] });
        }
      }
      offered = describeGraph(possible, cuts);
      if (
        offered.incomplete ||
        !advertised.every((hash) => offered.heads.includes(hash))
      ) {
        throw codedError(
          'EPROTOCOL',
          'Incomplete advertised revision ancestry',
        );
      }
      heads = await this.mergeHeads(possible, offered, cuts);
    }
    const external =
      this.access.hasValidator !== false || internal.hasValidator;
    const validation = external
      ? await this.guard(internal.observe, () => [
          internal.sequence(),
          internal.history(),
        ])
      : null;
    const checkValidation = () => {
      if (
        validation &&
        (validation[0] !== internal.sequence() ||
          validation[1] !== internal.history())
      ) {
        throw staleValidation;
      }
    };
    const load = (hash) => this.read(hash);
    const states = new Map();
    let current = null;
    let currentHash = null;
    const validate = async (hash, node, rebuilt) => {
      if (
        node.schema < 1 ||
        node.schema > entity.version ||
        (advertised.includes(hash) && node.schema !== entity.version)
      ) {
        throw codedError('ESCHEMA', 'Unexpected revision schema');
      }
      await this.validate(rebuilt.state, node.schema);
      if (advertised.length === 1 && hash === advertised[0]) {
        current = rebuilt.state;
        currentHash = hash;
      }
    };
    if (linear) {
      for await (const { hash, node } of this.replayLinearPages(load)) {
        const read = (candidate) =>
          candidate === hash ? node : load(candidate);
        const rebuilt = await rebuildRevision(hash, read, states);
        if (!rebuilt) throw codedError('EPROTOCOL', 'Missing revision base');
        await validate(hash, node, rebuilt);
        states.clear();
        states.set(hash, rebuilt);
      }
    } else {
      const complete = await replayRevisions(
        offered.order,
        this.links,
        load,
        validate,
      );
      if (!complete) throw codedError('EPROTOCOL', 'Missing revision base');
    }
    if (advertised.length === 1 && !current) {
      const rebuilt = await rebuildRevision(advertised[0], load, new Map());
      if (!rebuilt) throw codedError('EPROTOCOL', 'Missing advertised head');
      current = rebuilt.state;
      currentHash = advertised[0];
    }
    const deleted = current?.present === false;
    if (deleted !== message.deleted) {
      throw codedError('EPROTOCOL', 'Revision deletion state mismatch');
    }
    if (
      canonical(heads) === canonical(this.previous) &&
      (!message.proof || before?.meta.proof)
    ) {
      await this.guard(internal.observe, checkValidation);
      return false;
    }
    const additions = [];
    if (heads.length === 2 && !message.proof && !entity.authority) {
      const loadNode = memoLoad(load);
      const loadLink = (hash) =>
        this.links.get(hash) ?? this.recent.get(hash) ?? loadNode(hash);
      const merged = await mergeRevisions(
        message,
        heads[0],
        heads[1],
        loadNode,
        { loadLink },
      );
      if (merged.hash) {
        additions.push([merged.hash, merged.node]);
        heads = nextHeads(heads, merged.hash, merged.node);
        const loadMerged = (hash) =>
          hash === merged.hash ? merged.node : load(hash);
        const rebuilt = await rebuildRevision(merged.hash, loadMerged, states);
        if (!rebuilt) throw codedError('EPROTOCOL', 'Missing merge base');
        current = rebuilt.state;
        currentHash = merged.hash;
        await this.validate(current, entity.version);
      }
    }
    if (heads.length === 1 && heads[0] !== currentHash) {
      const rebuilt = await rebuildRevision(heads[0], load, states);
      if (!rebuilt) throw codedError('EPROTOCOL', 'Missing merged head');
      current = rebuilt.state;
    }
    const plan = receivedPlan(internal, entity, message, before, null, false, {
      ...this.access,
      signal: this.signal,
    });
    plan.heads = heads;
    plan.deleted = heads.length === 1 && current?.present === false;
    plan.nodes = additions;
    if (this.cuts.size) plan.boundaries = cuts;
    const entry = { kind: 'revision', heads };
    const value = current?.value ?? null;
    const data = heads.length === 1 ? value : null;
    return this.guard(internal.write, async () => {
      checkValidation();
      await internal.commit(plan, entry, null, data);
      return true;
    });
  }
}

const beginRevisionImport = async (storage, message, access, signal) => {
  const internal = storage[SYNC_STORAGE];
  if (!validHeads(message.heads) || message.heads.length === 0) {
    throw codedError('EPROTOCOL', 'Invalid revision offer');
  }
  const revision = await logicalRevision(message);
  if (revision !== message.revision) {
    throw codedError('EPROTOCOL', 'Revision offer digest mismatch');
  }
  if (!access.allowHistory(message)) throw accessDenied();
  access.assert('write', message);
  await internal.verifyProof(message);
  return internal.observe(async () => {
    signal.throwIfAborted();
    const { id } = message;
    const before = await internal.records.read(id);
    const entity = checkIncoming(storage, message, before);
    assertAuthority(entity, message, before);
    const oldCuts = new Set(await internal.records.boundaries(id));
    const transfer = new RevisionImport(internal, {
      before,
      entity,
      oldCuts,
      message,
      access,
      signal,
    });
    if (!message.heads.every((hash) => transfer.known.has(hash))) {
      await transfer.probeKnown(6);
    }
    // Immutable staged bodies can be reused once the same ancestry is offered.
    const offered = new Set(message.heads);
    let probes = 0;
    for (const hash of offered) {
      if (transfer.known.has(hash)) continue;
      if (++probes > 256) break;
      const node = await internal.records.readNode(id, hash, message);
      if (!node) continue;
      transfer.staged.set(hash, {
        kind: node.kind,
        parents: node.parents,
        schema: node.schema,
      });
      if (!isKeyframe(node) || !oldCuts.has(node.parents[0])) {
        for (const parent of node.parents) offered.add(parent);
      }
    }
    return transfer;
  });
};

const importRevisions = async (storage, message, access, signal, options) => {
  const transfer = await beginRevisionImport(storage, message, access, signal);
  const { revisionNodes } = options;
  let cursor = null;
  while (transfer.pending()) {
    if (!revisionNodes) {
      throw codedError('EPROTOCOL', 'Revision resolver is required');
    }
    const page = await revisionNodes(
      message,
      cursor,
      [...transfer.known].sort(),
      [...transfer.staged.keys()].sort(),
    );
    await transfer.stage(page?.nodes);
    cursor = page.cursor;
    if (
      transfer.pending() &&
      (typeof cursor !== 'string' || cursor.length > MAX_REVISION_CURSOR)
    ) {
      throw codedError('EPROTOCOL', 'Missing revision continuation');
    }
  }
  return transfer.publish();
};

const receiveWith = async (storage, internals, message, access, signal) => {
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
  throw codedError('EPROTOCOL', 'Unknown record message');
};

// Application validators run outside the record owner. Immutable-node staging
// and final publication each fence the authorized snapshot under that owner.
const prepareImport = async (storage, message, access, signal) => {
  const internals = storage[SYNC_STORAGE];
  const external = access.hasValidator !== false || internals.hasValidator;
  const generation =
    external || message.proof
      ? await internals.observe(internals.sequence)
      : null;
  await internals.verifyProof(message);
  if (!external) {
    return internals.write(() => {
      if (generation !== null && generation !== internals.sequence()) {
        throw staleImport;
      }
      return receiveWith(storage, internals, message, access, signal);
    });
  }
  const guard = (lock, operation) =>
    lock(() => {
      signal?.throwIfAborted();
      access.signal.throwIfAborted();
      if (internals.sequence() !== generation) {
        throw staleImport;
      }
      return operation();
    });
  const records = {
    read: (...args) =>
      guard(internals.observe, () => internals.records.read(...args)),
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
  );
  if (!changed) await guard(internals.observe, () => {});
  return changed;
};

const receiveRecord = async (storage, message, access, signal, options) => {
  checkIncoming(storage, message, null);
  for (let attempt = 0; attempt < 8; attempt++) {
    signal?.throwIfAborted();
    access.signal.throwIfAborted();
    try {
      return message.kind === 'revisions'
        ? await importRevisions(storage, message, access, signal, options)
        : await prepareImport(storage, message, access, signal);
    } catch (error) {
      if (error !== staleImport) throw error;
    }
  }
  throw codedError('ECONFLICT', 'Permissions changed throughout import');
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

const pushImports = (storage) => {
  const pending = new Map();
  const drop = (entry) => {
    entry.signal.removeEventListener('abort', entry.abort);
    if (pending.get(entry.owner) === entry) pending.delete(entry.owner);
  };
  return {
    clear: () => {
      for (const entry of pending.values()) drop(entry);
    },
    async exchange(message, access) {
      const owner = access.token;
      let entry = pending.get(owner);
      if (entry?.busy) throw codedError('ECONFLICT', 'Revision import is busy');
      if (message?.offer) {
        if (!entry && pending.size >= 8) {
          throw codedError('ELIMIT', 'Pending revision import limit');
        }
        if (entry) drop(entry);
        const { signal } = access;
        const id = crypto.randomUUID();
        const abort = () => drop(entry);
        entry = { id, signal, abort, owner, busy: false, transfer: null };
        signal.addEventListener('abort', abort, { once: true });
        pending.set(owner, entry);
      } else if (!entry || entry.id !== message?.id) {
        throw accessDenied();
      }
      entry.busy = true;
      const { id } = entry;
      try {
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
          await entry.transfer.stage(message.nodes);
        }
        if (entry.transfer.pending()) {
          const { known, staged } = entry.transfer;
          const result = { id, more: true, known: [...known].sort() };
          if (message.offer) result.have = [...staged.keys()].sort();
          return result;
        }
        await entry.transfer.publish();
        drop(entry);
        return { id, more: false };
      } catch (error) {
        drop(entry);
        if (error === staleImport) {
          throw codedError(
            'ECONFLICT',
            'Storage changed during revision import',
          );
        }
        throw error;
      } finally {
        entry.busy = false;
      }
    },
  };
};

// Server role: one Metacom unit for record and binary exchange

const registerStorage = (host, storage, options = {}) => {
  const permissions = options.permissions;
  if (!permissions) throw new TypeError('Permissions are required');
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
  lifetime.throwIfAborted();

  const wake = (client) => {
    Promise.resolve()
      .then(() => client.emit(`${unit}/change`, {}))
      .catch(() => {});
  };
  const watch = (client, access) => {
    if (clients.has(access.token)) return;
    const forget = () => {
      clients.delete(access.token);
      wake(client);
    };
    access.signal.addEventListener('abort', forget, { once: true });
    clients.set(access.token, { client, access, forget });
  };

  const invoke = async (method, args, context, releasing) => {
    lifetime.throwIfAborted();
    const access = permissions.use(args?.token, context);
    let signal = sessions.get(access.signal);
    if (!signal) {
      signal = combinedSignal(lifetime, access.signal);
      sessions.set(access.signal, signal);
    }
    signal.throwIfAborted();
    const result = await method(
      args ?? {},
      context,
      { ...access, signal },
      signal,
    );
    if (!releasing) signal.throwIfAborted();
    return result;
  };

  // Expected failures are returned with a status, unexpected ones are thrown
  const route =
    (method, releasing = false) =>
    async (args, context) => {
      const task = invoke(method, args, context, releasing);
      active.add(task);
      try {
        return await task;
      } catch (error) {
        const status = REMOTE_STATUS[error?.code];
        if (status === undefined) throw error;
        return codedError(status, error.message);
      } finally {
        active.delete(task);
      }
    };

  const notify = (event) => {
    if (
      event.sync === 'local' ||
      storage.entity(event.entity).sync === 'local'
    ) {
      return;
    }
    const internal = storage[SYNC_STORAGE];
    let snapshot = null;
    for (const { client, access } of clients.values()) {
      if (access.needsData) {
        snapshot ??= exportSnapshot(internal, event.id, null, access);
        snapshot
          .then((shared) => canReadSnapshot(internal, shared, access))
          .then((allowed) => {
            if (allowed) wake(client);
          })
          .catch(() => {});
        continue;
      }
      if (access.permit('read', event)) wake(client);
    }
  };
  const binary = storage.binary;
  const contractRoutes = {};
  if (typeof options.authorizeContract === 'function') {
    for (const name of ['invokeContract', 'contractEvidence']) {
      contractRoutes[name] = route(async ({ envelope }, context, access) => {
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
          );
          access.signal.throwIfAborted();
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
      if (await binary.has(target)) return [];
      const missing = async (draft) => missingRanges(await draft.progress());
      return withTransfer(binary, target, manifest, missing, { signal });
    }),
    readRanges: route(async (args, context, access, signal) => {
      const ref = binaryReference(args.reference);
      const authorize = () => access.binary('read', ref);
      await authorize();
      const reader = await binary.openSealed(ref);
      try {
        const { manifest } = reader;
        const key = access.cipher;
        const plan = transferPlan(args.ranges, manifest, key);
        signal.throwIfAborted();
        const transport = streamsOf(context);
        const stream = transport.createStream(
          binaryIdentity(ref),
          plan.length,
          args.streamId,
        );
        const lane = {
          ref,
          unit,
          key,
          direction: 'download',
          authorize,
          reader,
        };
        return await sendTransfer(stream, plan, lane, signal);
      } finally {
        await reader.close();
      }
    }),
    writeRanges: route(async (args, context, access, signal) => {
      const ref = binaryReference(args.reference);
      const authorize = () => access.binary('write', ref);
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
        const lane = {
          ref,
          unit,
          key,
          direction: 'upload',
          authorize,
          binary,
          draft,
        };
        return receiveTransfer(readable, plan, lane, signal);
      };
      try {
        return await withTransfer(binary, ref, undefined, receive, { signal });
      } catch (error) {
        await stopStream(readable);
        throw error;
      }
    }),
    finish: route(async ({ reference }, context, access, signal) => {
      const ref = binaryReference(reference);
      await access.binary('write', ref);
      if (ref.size === undefined) throw invalidRanges();
      const authorize = async (sealed, read) => {
        await access.binary('write', sealed);
        const allowed = access.verifyBinary
          ? await access.verifyBinary(sealed, read)
          : await options.publishBinary?.(sealed, context, read);
        if (
          (access.verifyBinary || options.publishBinary) &&
          allowed !== true
        ) {
          throw accessDenied();
        }
        await access.binary('write', sealed);
      };
      const published = access.publishedBinary;
      if (await binary.has(ref)) {
        const reader = await binary.openSealed(ref);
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
      return withTransfer(binary, ref, undefined, seal, { signal });
    }),
  };
  if (options.binaryOnly) {
    host.register(unit, binaryRoutes);
  } else {
    storage.on('change', notify);
    host.register(unit, {
      ...binaryRoutes,
      ...contractRoutes,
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
      confirmed: route(({ id, revision }, context, access) =>
        currentRead(storage, id, revision, access),
      ),
      exportPage: route(
        async ({ cursor, selection, limit, snapshots }, context, access) => {
          const page = await exportPage(storage, cursor, {
            access,
            selection,
            limit,
            snapshots,
          });
          return encodeMessage(
            access.cipher,
            [unit, 'pull', access.token],
            page,
          );
        },
      ),
      revisionNodes: route(async ({ envelope }, context, access) => {
        const { cipher, token } = access;
        const input = await decodeMessage(
          cipher,
          [unit, 'revision-request', token],
          envelope,
        );
        const { offer, cursor, known, have } = input;
        const page = await readRevisionNodes(storage, offer, cursor, {
          access,
          known,
          have,
        });
        return encodeMessage(cipher, [unit, 'revision-response', token], page);
      }),
      importPage: route(async ({ envelope }, context, access) => {
        const message = await decodeMessage(
          access.cipher,
          [unit, 'push', access.token],
          envelope,
        );
        const internal = storage[SYNC_STORAGE];
        let progress;
        if (Array.isArray(message)) {
          await importPage(storage, message, { access });
        } else {
          progress = await revisions.exchange(message, access);
        }
        const ack = await internal.observe(() => internal.journal.cursor());
        return encodeMessage(access.cipher, [unit, 'ack', access.token], {
          ack,
          progress,
        });
      }),
      anchor: route(async ({ commitment, evidence }, context, access) => {
        const points = storage.checkpoints;
        if (!points) throw codedError('ENOANCHOR', 'Anchoring is off');
        access.assert('write', anchorResource());
        const issuer = await options.resolveCheckpointKey?.(
          commitment,
          context,
        );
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
          await storage.seal();
          proof = await points.receipt(accepted.hash);
        }
        return { ...accepted, proof };
      }),
    });
  }

  return {
    unit,
    async close() {
      revisions.clear();
      if (!options.binaryOnly) storage.off('change', notify);
      for (const { access, forget } of clients.values()) {
        access.signal.removeEventListener('abort', forget);
      }
      clients.clear();
      controller.abort(codedError('EDETACHED', 'Storage service closed'));
      await Promise.allSettled(active);
    },
  };
};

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
  #onClose = null;
  #onClosed = null;
  #timer = null;
  #isDirty = false;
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

  #call(method, params = {}) {
    this.signal.throwIfAborted();
    const token = this.#options.token;
    return untilAborted(
      this.#remote[method]({ ...params, token }),
      this.signal,
    );
  }

  async #loadState() {
    const name = this.#options.peer ?? this.#connection.url ?? 'uplink';
    this.#file = await peerFile([
      String(name),
      this.#selection,
      this.#options.policyId ?? null,
    ]);
    const files = this.#storage[SYNC_STORAGE].files;
    const text = await files.read(SYNC_FOLDER, this.#file);
    this.#state = text
      ? JSON.parse(text)
      : { replica: '', pull: null, push: null, anchor: null };
  }

  async #saveState(signal) {
    const files = this.#storage[SYNC_STORAGE].files;
    await files.write(SYNC_FOLDER, this.#file, JSON.stringify(this.#state), {
      signal,
    });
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
    return this.#transfer(start());
  }

  start() {
    this.#ownsGrant = true;
    this.#watchConnection(() => this.#suspend('disconnected'));
    return this.#transfer(this.#start());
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
    if (this.#options.mode !== 'manual') await this.run();
    return this;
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
    if (!isVerified) return 'identity';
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
      if (!trusted) return 'unverified';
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
    const drain = async () => {
      do {
        this.#isDirty = false;
        await this.#cycle();
      } while (this.#isDirty && this.status === 'active');
    };
    const task = drain().finally(() => {
      this.#running.delete(task);
      this.#cycleTask = null;
    });
    this.#running.add(task);
    this.#cycleTask = task;
    return task;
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
    const eviction = await internals.observe(internals.eviction);
    if (eviction !== (this.#state.eviction ?? 0)) this.#state.pull = null;
    this.#state.eviction = eviction;
    if (this.#options.direction !== 'push') await this.#pull();
    if (this.#options.direction !== 'pull') await this.#push();
    this.signal.throwIfAborted();
    await this.#saveState(this.signal);
  }

  async #pull() {
    const { key, token, access } = this.#options;
    const unit = this.#unit;
    const revisionNodes = async (offer, cursor, known, have) => {
      const envelope = await encodeMessage(
        key,
        [unit, 'revision-request', token],
        { offer, cursor, known, have },
      );
      const result = await this.#call('revisionNodes', { envelope });
      return decodeMessage(key, [unit, 'revision-response', token], result);
    };
    do {
      const encoded = await this.#call('exportPage', {
        cursor: this.#state.pull,
        selection: this.#selection,
        snapshots: access.needsData,
      });
      const page = await decodeMessage(key, [unit, 'pull', token], encoded);
      await importPage(this.#storage, page.records, {
        access,
        selection: this.#selection,
        signal: this.signal,
        revisionNodes,
      });
      this.#state.pull = page.cursor;
      if (!page.more) return;
      await this.#saveState(this.signal);
    } while (!this.signal.aborted);
    this.signal.throwIfAborted();
  }

  async #sendPage(message) {
    const { key, token } = this.#options;
    const unit = this.#unit;
    const envelope = await encodeMessage(key, [unit, 'push', token], message);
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

  async #pushRevisions(offer, access) {
    let progress = await this.#sendPage({ offer });
    const { id, have = [] } = progress ?? {};
    if (!isUuid(id) || !validHeads(have)) {
      throw codedError('EPROTOCOL', 'Invalid revision import response');
    }
    let cursor = null;
    while (progress?.id === id) {
      const { more, known = [] } = progress;
      if (more === false) return;
      if (more !== true || !validHeads(known)) break;
      const page = await readRevisionNodes(this.#storage, offer, cursor, {
        access,
        known,
        have,
      });
      if (!page.nodes.length) break;
      progress = await this.#sendPage({ id, nodes: page.nodes });
      cursor = page.cursor;
      if (!cursor && progress?.more === true) break;
    }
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
      for (const record of page.records) {
        if (record.kind === 'revisions') {
          if (records.length) await this.#sendPage(records);
          records = [];
          await this.#pushRevisions(record, access);
        } else {
          records.push(record);
        }
      }
      if (records.length) await this.#sendPage(records);
      this.#state.push = page.cursor;
      if (!page.more) return;
      await this.#saveState(this.signal);
    } while (!this.signal.aborted);
    this.signal.throwIfAborted();
  }

  async confirmed(meta) {
    const { id, revision } = meta;
    if (!isUuid(id) || !isDigest(revision) || !this.#selects(meta)) {
      return false;
    }
    const confirmed = await this.#call('confirmed', { id, revision });
    return confirmed === true;
  }

  #transfer(task) {
    this.#running.add(task);
    return task.finally(() => this.#running.delete(task));
  }

  contract(method, request) {
    return this.#transfer(this.#contractCall(method, request));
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
    return this.#transfer(this.#submitAnchor(issuer));
  }

  async #submitAnchor(issuer) {
    const storage = this.#storage;
    const points = storage.checkpoints;
    if (!points) throw codedError('ENOANCHOR', 'Anchoring is off');
    await storage.seal();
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
      return result;
    });
  }

  download(reference, options) {
    return this.#transfer(this.#download(reference, options));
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
    return files.lock(
      key,
      'exclusive',
      () => this.#downloadInto(ref, local, options, signal),
      { signal },
    );
  }

  async #downloadInto(ref, local, options, signal) {
    signal.throwIfAborted();
    const authorize = () => this.#options.access.binary('write', local);
    await authorize();
    const binary = this.#storage.binary;
    let reader;
    try {
      reader = await binary.openSealed(local);
    } catch (error) {
      if (error.code !== 'BINARY_MISSING') throw error;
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
    const input = await untilAborted(
      this.#call('manifest', { reference: ref }),
      signal,
    );
    const manifest = await binary.validateManifest(ref, input);
    await binary.validateManifest(local, manifest);
    const key = this.#options.key;
    const unit = this.#unit;
    const download = async (draft) => {
      const ranges = missingRanges(await draft.progress());
      if (ranges.length > 0) {
        const plan = transferPlan(ranges, manifest, key);
        signal.throwIfAborted();
        const readable = this.#connection.createReadable();
        const params = { reference: ref, ranges, streamId: readable.id };
        const lane = {
          ref,
          unit,
          key,
          direction: 'download',
          authorize,
          binary,
          draft,
        };
        const request = () => this.#call('readRanges', params);
        await receiveTransfer(readable, plan, lane, signal, request);
      }
      return draft.seal({ signal, authorize, published: options.published });
    };
    const { retainPartial } = options;
    return withTransfer(binary, local, manifest, download, {
      retainPartial,
      signal,
    });
  }

  upload(reference, options) {
    return this.#transfer(this.#upload(reference, options));
  }

  async #upload(reference, options = {}) {
    this.signal.throwIfAborted();
    const ref = binaryReference(reference);
    const binary = this.#storage.binary;
    const signal = combinedSignal(this.signal, options.signal);
    const local = localBinaryRef(ref, options.source);
    const authorize = () => this.#options.access.binary('read', local);
    await authorize();
    const reader = await binary.openSealed(local);
    try {
      const { manifest } = reader;
      const remote = { ...ref, size: manifest.size };
      await binary.validateManifest(ref, manifest);
      signal.throwIfAborted();
      const prepare = { reference: remote, manifest };
      const ranges = await untilAborted(this.#call('prepare', prepare), signal);
      const key = this.#options.key;
      const plan = transferPlan(ranges, manifest, key);
      if (plan.length > 0) {
        signal.throwIfAborted();
        const stream = this.#connection.createStream(
          binaryIdentity(ref),
          plan.length,
        );
        const params = { reference: remote, ranges, streamId: stream.id };
        const unit = this.#unit;
        const lane = { ref, unit, key, direction: 'upload', authorize, reader };
        const request = () => this.#call('writeRanges', params);
        await sendTransfer(stream, plan, lane, signal, request);
      }
      signal.throwIfAborted();
      const result = await untilAborted(
        this.#call('finish', { reference: remote }),
        signal,
      );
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
    if (this.#onRemote) this.#remote?.off?.('change', this.#onRemote);
    if (this.#onClose) this.#connection.off?.('close', this.#onClose);
    const closing = Array.from(this.#running);
    if (this.#ownsGrant && this.#connection.active && this.#remote?.release) {
      const timeout = AbortSignal.timeout(2000);
      const token = this.#options.token;
      closing.push(untilAborted(this.#remote.release({ token }), timeout));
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
      if (!verified) {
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
    await this.#transfer(this.#saveState(signal));
  }
}

class Synchronization {
  #storage = null;
  #session = null;
  #retiring = null;
  #peers = new Set();

  constructor(storage, token) {
    if (token !== SYNC_STORAGE) return storage.sync;
    this.#storage = storage;
    return this;
  }

  get state() {
    const session = this.#session;
    if (!session) return { status: 'detached', reason: '' };
    return { status: session.status, reason: session.reason };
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
    if (!this.#retiring) {
      const retire = async () => {
        const peers = Array.from(this.#peers);
        await Promise.all([
          this.#session?.close(),
          ...peers.map((peer) => peer.close()),
        ]);
        this.#peers.clear();
      };
      this.#retiring = Promise.resolve()
        .then(retire)
        .finally(() => {
          this.#retiring = null;
        });
    }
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
    let lost = null;
    const forget = (peer) => {
      this.#peers.delete(peer);
      if (lost) connection.off?.('close', lost);
    };
    const session = new SyncSession(this.#storage, connection, options, forget);
    lost = () => session.close();
    this.#peers.add(session);
    connection.on?.('close', lost);
    try {
      await session.start();
    } catch (error) {
      await session.close();
      throw error;
    }
    if (connection.active === false) await lost();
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

  async download(reference, options) {
    if (options?.connection) {
      return this.#binaryOperation('download', reference, options);
    }
    return this.#uplink().download(reference, options);
  }

  async upload(reference, options) {
    if (options?.connection) {
      return this.#binaryOperation('upload', reference, options);
    }
    return this.#uplink().upload(reference, options);
  }

  async #binaryOperation(method, reference, options) {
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

class PendingValidation {
  constructor(validate, publish) {
    this.validate = validate;
    this.publish = publish;
  }
}

const DEFAULT_ROOT = 'gs';
const INTERRUPTED_READ = Symbol('interrupted read');
const openFileSystems = new WeakSet();
const MUTATIONS = ['insert', 'set', 'update', 'delete', 'increment', 'swap'];

const commandOf = (op, id, data, options) => ({ op, id, data, options });

const scopeOf = (command, entity, before) =>
  before?.meta.scope ?? command.options.scope ?? entity.scope;

const LOCAL_MODES = ['policy', 'evict'];

const planOf = (command, entity, before, state, isDeleted) => {
  const options = command.options;
  const policy = before?.meta.sync ?? options.sync ?? entity.sync;
  if (
    !['local', 'sync'].includes(policy) ||
    (entity.sync === 'local' && policy !== 'local')
  ) {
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

// An unchanged record still commits to upgrade, add evidence or add a proof
const forcesCommit = (command, before) =>
  command.upgrade ||
  command.options.evidence ||
  (command.options.sign && !before?.meta.proof);

const indexSchemaOf = (entities) => {
  const result = new Map();
  for (const entity of entities.values()) {
    const fields = {};
    for (const field of entity.fields.values()) {
      const { one, many, isText } = field;
      const def = { text: isText };
      if (one) def.one = one;
      if (many) def.many = many;
      fields[field.name] = def;
    }
    result.set(entity.name, { fields, indexes: entity.indexes });
  }
  return result;
};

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

const auditOperation = (plan, before) => {
  if (plan.mode === 'evict') return 'evict';
  if (plan.deleted) return 'delete';
  return before ? 'update' : 'insert';
};

const changedKeys = (before, after) => {
  const keys = new Set(Object.keys(before ?? {}));
  const next = Object.keys(after ?? {});
  for (let i = 0; i < next.length; i++) keys.add(next[i]);
  return keys;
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

const openStorageFiles = (options) => {
  if (options.files) return options.files;
  if (options.memory === true) return createMemoryFiles();
  const location = options.path ?? options.name ?? DEFAULT_ROOT;
  if (typeof location !== 'string' || location.length === 0) {
    throw new TypeError('Persistent storage needs a path or name');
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

// Deletion retires every field, so a re-created record starts empty
const clearFields = (state, stamp) => {
  let delta = {};
  const keys = Object.keys(state.fields ?? {});
  for (let i = 0; i < keys.length; i++) {
    const path = ['fields', keys[i]];
    delta = merge(delta, change(state, path, 'lww', undefined, stamp));
  }
  return delta.fields ?? {};
};

// A declared kind wins; an undeclared field keeps the kind it already has
const fieldKind = (entity, state, field, fallback) => {
  const declared = entity.fields.get(field)?.crdt;
  if (declared) return declared;
  const path = ['fields'].concat(field.split('.'));
  return kindOf(crdtNodeAt(state, path)) ?? fallback;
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

class Storage {
  static Record = Record;
  static Collection = Collection;
  static Reference = Reference;

  #files = null;
  #records = null;
  #journal = null;
  #entities = null;
  #indexes = null;
  #privateIndexes = new Map();
  #chain = null;
  #auditReader = null;
  #checkpoints = null;
  #binary = null;
  #keys = null;
  #sync = null;
  #internals = null;
  #schema = null;
  #replica = '';
  #sequence = 0;
  #history = 0;
  #eviction = 0;
  #clock = 0;
  #frontierBlock = null;
  #failure = null;
  #opening = null;
  #ownsFiles = false;
  #closing = null;
  #lifetime = new AbortController();
  #listeners = new Map();
  #subscriptions = new Map();
  #views = new Map();
  #collectedViews = new FinalizationRegistry((id) => {
    if (!this.#views.get(id)?.deref()) this.#views.delete(id);
  });
  #validate = null;
  #options = null;

  constructor(files, options) {
    this.#files = files;
    this.#options = options;
    this.#schema = options.schema ?? null;
    this.#validate = options.validate ?? null;
    const reserved = Object.getOwnPropertyNames(Storage.prototype).concat(
      Object.getOwnPropertyNames(Object.prototype),
    );
    this.#entities = normalizeSchema(this.#schema, reserved);
    this.#keys = new KeyStore(files, { unlockKey: options.unlockKey });
    this.#records = new RecordFiles(files, {
      ...options,
      keys: this.#keys,
      entities: this.#entities,
      verifyRecord: (envelope) => this.#verifyProof(envelope),
      verifyAudit: (id, envelope) => this.#verifyAudit(id, envelope),
    });
    this.#journal = new Journal(files, options);
    const all = normalizeIndexes(indexSchemaOf(this.#entities));
    const definitions = [];
    for (const [name, group] of Map.groupBy(all, (item) => item.entity)) {
      if (this.entity(name).encrypt) {
        this.#privateIndexes.set(
          name,
          new IndexSet(group, new MemoryIndex(group)),
        );
      } else {
        definitions.push(...group);
      }
    }
    const hasIdb = files.indexedDB && typeof indexedDB !== 'undefined';
    const backend = hasIdb
      ? new IdbIndex(definitions, files.root)
      : new MemoryIndex(definitions);
    this.#indexes = new IndexSet(definitions, backend);
    this.#binary = new BinaryStore(files, {
      ...options.binary,
      keys: this.#keys,
    });
  }

  open() {
    if (this.#closing) return Promise.reject(new Error('Storage is closed'));
    if (this.#opening) return this.#opening;
    const files = this.#files;
    if (openFileSystems.has(files)) {
      return Promise.reject(codedError('EBUSY', 'Storage is already open'));
    }
    openFileSystems.add(files);
    this.#ownsFiles = true;
    this.#opening = this.#files
      .lock('records', 'exclusive', () => this.#open())
      .catch(async (error) => {
        await this.#closeFiles().catch(() => {});
        throw error;
      });
    return this.#opening;
  }

  async #open() {
    const meta = await this.#records.readJson('meta.json');
    if (meta) {
      if (meta.format !== RECORD_FORMAT || !isUuid(meta.replica)) {
        throw codedError('ECORRUPT', 'Unsupported storage metadata');
      }
      this.#replica = meta.replica;
    } else {
      this.#replica = createUuid();
      const created = Date.now();
      const value = { format: RECORD_FORMAT, replica: this.#replica, created };
      await this.#records.writeJson('meta.json', value);
    }
    this.#indexes.backend.replica = this.#replica;
    if (await this.#needsChain()) await this.#ensureChain();
    await this.#checkpoints?.requireTail();
    await this.#recover();
    await this.#journal.load(this.#sequence);
    this.#createCollections();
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

  async #ensureChain() {
    if (this.#chain) return this.#chain;
    const signer = this.#options.signer ?? null;
    const keys = async (keyId) => {
      const key = await this.#keys.load(keyId);
      return key ? key.publicKey : null;
    };
    const files = this.#files;
    const chain = await openChain({ files, signer, keys });
    let checkpointSigner = this.#options.checkpointSigner ?? signer;
    if (!checkpointSigner) {
      const key = await this.#keys.loadOrCreate('audit-checkpoint', 'sign');
      checkpointSigner = { ...key, keyId: key.id };
    }
    const options = {
      ...this.#options.checkpoints,
      signer: checkpointSigner,
      retention: this.#options.retention,
      retainBlock: async (hash, data, isRecord) => {
        if (hash === this.#frontierBlock) return true;
        if (data?.type === 'invocation' || data?.evidence) return true;
        if (!isRecord) return false;
        const record = await this.#records.read(data.id);
        return record?.meta.audit === hash;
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

  // Only the frontier record is read: generation comes from the frontier
  async #recover() {
    const text = await this.#files.read('state', 'frontier.json');
    if (text === undefined) {
      this.#frontierBlock = null;
      const audited = await this.#chain?.recordRoot();
      if (this.#sequence || audited) {
        throw codedError('ECORRUPT', 'Missing publication frontier');
      }
      return null;
    }
    let frontier;
    try {
      frontier = JSON.parse(text);
    } catch {
      throw codedError('ECORRUPT', 'Malformed publication frontier');
    }
    if (
      !isPlainObject(frontier) ||
      !isUuid(frontier.id) ||
      !isDigest(frontier.revision) ||
      (frontier.previous !== null && !isDigest(frontier.previous)) ||
      (frontier.block !== null && !isDigest(frontier.block)) ||
      (frontier.auditBase !== null && !isDigest(frontier.auditBase)) ||
      !Number.isSafeInteger(frontier.seq) ||
      frontier.seq < 1 ||
      !Number.isSafeInteger(frontier.clock) ||
      frontier.clock < 0 ||
      (frontier.eviction !== undefined &&
        (!Number.isSafeInteger(frontier.eviction) ||
          frontier.eviction < 0 ||
          frontier.eviction >= frontier.seq))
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
    this.#sequence = isCommitted ? frontier.seq : frontier.seq - 1;
    this.#eviction = frontier.eviction ?? 0;
    if (isCommitted && frontier.evicted) this.#eviction = frontier.seq;
    this.#clock = frontier.clock;
    if (frontier.block) {
      await this.#ensureChain();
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
      await this.#chain.recover(frontier.block, isCommitted, {
        verify,
        checkpoints: this.#checkpoints,
      });
    }
    const expectedRoot = (isCommitted && frontier.block) || frontier.auditBase;
    const currentRoot = await this.#chain?.recordRoot();
    if ((currentRoot ?? null) !== expectedRoot) {
      throw codedError('ECORRUPT', 'Audit root contradicts the frontier');
    }
    await this.#verifyAudit(frontier.id, envelope);
    if (isCommitted && frontier.evicted && frontier.strategy === 'versioned') {
      await this.#records.purgeNodes(frontier.id);
    }
    this.#frontierBlock = expectedRoot;
    return isCommitted ? envelope : null;
  }

  // Committed state is read again after an interrupted commit
  async #reload() {
    this.#records.forget();
    const record = await this.#recover();
    await this.#journal.reload(this.#sequence);
    return record;
  }

  async #resumeInterrupted() {
    if (!this.#failure) return;
    const previous = this.#sequence;
    const record = await this.#reload();
    this.#indexes.invalidate();
    for (const indexes of this.#privateIndexes.values()) indexes.invalidate();
    const advanced = this.#sequence !== previous;
    const meta = record?.meta;
    const visible = meta && !meta.deleted && !isConflicted(meta);
    const data = advanced && visible ? await this.#materialize(record) : null;
    this.#failure = null;
    if (advanced) {
      if (meta) this.#notify(meta, null, data, 'recovery');
      this.#emit('recover', { generation: this.#sequence });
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
    return this.#replica;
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
    return (this.#sync ??= new Synchronization(this, SYNC_STORAGE));
  }

  #assertOpen() {
    if (!this.#ownsFiles || this.#closing) throw new Error('Storage is closed');
  }

  get generation() {
    return this.#sequence;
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
    return this.#writeValidated(() => this.#apply(command));
  }

  // Serialize writes and exclude readers during publication.
  async #write(operation) {
    this.#assertOpen();
    const failedAtEntry = this.#failure;
    return this.#files.lock('records', 'exclusive', async () => {
      if (this.#failure) {
        if (this.#failure !== failedAtEntry) throw this.#failure;
        await this.#resumeInterrupted();
      }
      return operation();
    });
  }

  async #writeValidated(operation, finish = (value) => value) {
    let generation;
    let history;
    const result = await this.#write(async () => {
      const value = await operation();
      if (!(value instanceof PendingValidation)) return finish(value);
      generation = this.#sequence;
      history = this.#history;
      return value;
    });
    if (!(result instanceof PendingValidation)) return result;
    await result.validate();
    return this.#write(async () => {
      if (generation !== this.#sequence || history !== this.#history) {
        throw conflictError('Storage changed during application validation');
      }
      return finish(await result.publish());
    });
  }

  async #observe(operation) {
    this.#assertOpen();
    const result = await this.#files.lock('records', 'shared', () =>
      this.#failure ? INTERRUPTED_READ : operation(),
    );
    return result === INTERRUPTED_READ ? this.#write(operation) : result;
  }

  #stamp(state) {
    const latest = latestTime(state) + 1;
    this.#clock = Math.max(this.#clock + 1, Date.now(), latest);
    return { time: this.#clock, replica: this.#replica };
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

  async readRecord(id, options = {}) {
    return this.#observe(async () => {
      const envelope = await this.#records.read(id);
      if (!envelope) return null;
      return this.#snapshot(envelope, options.revision);
    });
  }

  async get(id, options = {}) {
    const snapshot = await this.readRecord(id, options);
    return snapshot ? snapshot.data : null;
  }

  async has(id) {
    return this.#observe(async () => {
      const envelope = await this.#records.read(id);
      return envelope !== null && !envelope.meta.deleted;
    });
  }

  async metadata(id) {
    return this.#observe(async () => {
      const envelope = await this.#records.read(id);
      return envelope ? copyJson(envelope.meta) : null;
    });
  }

  heads(id) {
    return this.#observe(async () => {
      const envelope = await this.#records.read(id);
      return envelope ? envelope.meta.heads.slice() : [];
    });
  }

  insert(data, options = {}) {
    const id = options.id ?? createUuid();
    if (!isUuid(id)) return Promise.reject(new TypeError('Invalid record id'));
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
    return this.#writeValidated(async () => {
      if (!isUuid(id)) throw new TypeError('Invalid record id');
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
      const life = isPresent(state)
        ? {}
        : assign({ present: true }, this.#stamp(state));
      const next = merge(state, { fields, life });
      if (next === state) return before.meta.revision;
      const value = materialize(next.fields);
      const previous = before ? await this.#materialize(before) : null;
      const plan = planOf(
        commandOf('join', id, null, options),
        entity,
        before,
        next,
        false,
      );
      return this.#stageValidation(entity, value, previous, () =>
        this.#commit(plan, { kind: 'delta' }, previous, value),
      );
    });
  }

  setPolicy(id, policy, options = {}) {
    if (!['sync', 'local'].includes(policy)) {
      return Promise.reject(new TypeError('Invalid sync policy'));
    }
    return this.#write(async () => {
      const before = await this.#records.read(id);
      if (!before || !matchesOptions(before.meta, options)) return false;
      const entity = this.entity(before.meta.entity);
      if (entity.sync === 'local' && policy === 'sync') {
        throw schemaError('Local-only entity');
      }
      if (before.meta.sync === policy) return before.meta.revision;
      if (policy === 'sync' && entity.strategy === 'versioned') {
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
  }

  async evict(id, options = {}) {
    const observed = await this.metadata(id);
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
    return this.#write(async () => {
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
      await this.#commit(plan, { kind: 'evict' }, null, null);
      return true;
    });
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
        if (!MUTATIONS.includes(item.op)) {
          throw new TypeError(`Unknown mutation ${item.op}`);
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
    return this.#write(() => apply((command) => this.#apply(command)));
  }

  async #apply(command) {
    if (!isUuid(command.id)) throw new TypeError('Invalid record id');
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

  #stageValidation(entity, data, before, publish) {
    if (data === null) return publish();
    validateData(entity, data);
    if (!this.#validate) return publish();
    return new PendingValidation(
      () => this.#validateData(entity, data, before),
      publish,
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
    return this.#stageValidation(entity, data, before?.state ?? null, () =>
      this.#commit(plan, { kind: 'record' }, null, data),
    );
  }

  async #applyMutable(command, entity, before) {
    const state = before?.state ?? emptyMutable();
    const current = mutableData(state);
    const wasPresent = current !== null;
    if (
      command.op === 'swap' &&
      !matchesExpected(current ?? {}, command.data.expected)
    ) {
      return false;
    }
    const stamp = this.#stamp(state);
    const isDelete = command.op === 'delete';
    const life =
      isDelete || !wasPresent ? assign({ present: !isDelete }, stamp) : {};
    const fields = isDelete
      ? clearFields(state, stamp)
      : this.#fieldsDelta(command, entity, state, current, stamp);
    const delta = { life, fields };
    const next = merge(state, delta);
    if (next === state && !forcesCommit(command, before)) {
      return before.meta.revision;
    }
    const data = mutableData(next);
    const isDeleted = data === null;
    const plan = planOf(command, entity, before, next, isDeleted);
    return this.#stageValidation(entity, data, current, () =>
      this.#commit(plan, { kind: 'delta', delta }, current, data),
    );
  }

  #fieldsDelta(command, entity, state, current, stamp) {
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
        return change(state, path, kind, value + amount, stamp).fields ?? {};
      }
      return increment(state, path, amount, this.#replica).fields;
    }
    const changes = mutableChanges(command, current);
    let delta = {};
    const keys = Object.keys(changes);
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i];
      const value = changes[key];
      const kind = fieldKind(entity, state, key, 'lww');
      const target = value === undefined ? undefined : copyJson(value);
      const part = change(state, ['fields', key], kind, target, stamp);
      delta = merge(delta, part);
    }
    return delta.fields ?? {};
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
    const parents = options.parents ?? heads;
    if (options.parents !== undefined) {
      await this.#checkParents(before?.meta, parents);
    }
    if (parents.length > 1 && !options.parents) {
      throw codedError('ECONFLICT', 'Competing heads require explicit parents');
    }
    let current = null;
    if (parents.length === 1) {
      const value = await reconstruct(parents[0], load);
      current = value?.present ? value.value : null;
    }
    let state = { present: false };
    if (op !== 'delete') {
      let data = command.data;
      if (op === 'update') {
        data = { ...current };
        for (const [key, value] of Object.entries(command.data)) {
          if (value === undefined) delete data[key];
          else data[key] = value;
        }
      }
      const value = copyJson(data);
      state = { present: true, value };
    }
    const data = state.present ? state.value : null;
    return this.#stageValidation(entity, data, current, async () => {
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
      const created = await createRevision(
        identity,
        state,
        parents,
        entity.version,
        load,
      );
      const nextHeadList = nextHeads(heads, created.hash, created.node);
      const plan = planOf(command, entity, before, null, !state.present);
      plan.heads = nextHeadList;
      plan.nodes = [[created.hash, created.node]];
      const entry = { kind: 'revision', revision: created.hash };
      return this.#commit(plan, entry, current, data);
    });
  }

  async #commit(plan, entry, previous, data) {
    const { id, entity, before } = plan;
    const isEvict = plan.mode === 'evict';
    if (entity.strategy === 'versioned' && plan.heads.length > 1 && !isEvict) {
      plan.deleted = false;
      data = null;
    }
    plan.signal?.throwIfAborted();
    const seq = this.#sequence + 1;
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
        this.#options,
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
      ? { meta: { ...before.meta, seq, deleted: true, sync: 'local' } }
      : await this.#records.createEnvelope(fields, plan.state, prepared.text);
    if (data !== null) await this.#checkUnique(entity, id, data, plan.scope);
    const publish = async (prepared) => {
      const frontier = {
        id,
        seq,
        previous: before?.meta.revision ?? null,
        revision: envelope.meta.revision,
        block: prepared ? prepared.hash : null,
        auditBase: this.#frontierBlock,
        clock: this.#clock,
      };
      if (this.#eviction) frontier.eviction = this.#eviction;
      if (isEvict) {
        Object.assign(frontier, { evicted: true, strategy: entity.strategy });
      }
      const record = isEvict
        ? null
        : await this.#records.prepareWrite(envelope, frontier.block);
      const frontierText = JSON.stringify(frontier);
      plan.signal?.throwIfAborted();
      await this.#files.write('state', 'frontier.json', frontierText);
      this.#frontierBlock = frontier.block ?? frontier.auditBase;
      for (let i = 0; i < plan.nodes.length; i++) {
        const node = plan.nodes[i];
        await this.#records.writeNode(id, node[0], node[1], fields);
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
    };
    try {
      if (fields.audited) {
        const chain = await this.#ensureChain();
        const payload = auditPayload(envelope, before, plan);
        await chain.publishRecord(payload, publish);
      } else {
        await publish(null);
      }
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
      if (!isLocal && !entity.encrypt && !fields.proof && delta) {
        journalEntry.delta = delta;
      }
      await this.#journal.append(journalEntry);
      if (isEvict && entity.strategy === 'versioned') {
        await this.#records.purgeNodes(id);
      }
    } catch (error) {
      this.#failure = codedError(
        'ERECOVER',
        'Commit interrupted, verify the persisted revision',
      );
      this.#failure.cause = error;
      throw error;
    }
    this.#sequence = seq;
    if (isEvict) this.#eviction = seq;
    const indexChange = {
      id,
      entity: entity.name,
      generation: seq,
      after: data,
    };
    await this.#indexes.apply(indexChange);
    await this.#privateIndexes.get(entity.name)?.apply(indexChange);
    this.#notify(envelope.meta, previous, data, plan.origin);
    return envelope.meta.revision;
  }

  // Local uniqueness only: disconnected replicas surface conflicts on merge
  async #checkUnique(entity, id, data, scope) {
    const indexes = this.#privateIndexes.get(entity.name) ?? this.#indexes;
    if (!indexes.definitionsOf(entity.name).some((item) => item.unique)) return;
    const conflicts = await indexes.conflictsFor(
      this.#querySource(indexes),
      entity.name,
      data,
      id,
      scope,
    );
    if (conflicts.length) {
      const names = conflicts.map(({ index }) => index).join(', ');
      throw codedError('EUNIQUE', `Unique key conflict: ${names}`);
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
    return verifyRecordProof(meta, entity, this.#options, this.#keys);
  }

  #notify(meta, previous, data, origin) {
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
      delta: projectionDelta(previous, data),
    };
    this.#emit('change', event);
    const subscribers = this.#subscriptions.get(meta.id);
    if (subscribers) {
      for (const listener of subscribers) this.#call(listener, event);
    }
    const view = this.#views.get(meta.id)?.deref();
    if (!view) return;
    if (meta.deleted) {
      view.applyDelete(event);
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

  record(id) {
    return this.#observe(async () => {
      const envelope = await this.#records.read(id);
      if (!envelope || envelope.meta.deleted) return null;
      const { meta } = envelope;
      const cached = this.#views.get(id)?.deref();
      if (
        cached?.revision === meta.revision &&
        !cached.isDeleted &&
        !isConflicted(meta)
      ) {
        return cached;
      }
      const data = await this.#materialize(envelope);
      if (data === null) return null;
      const snapshot = { id, revision: meta.revision, heads: meta.heads, data };
      const current = this.#views.get(id)?.deref();
      if (current && !current.isDeleted) {
        current.applyCommit(snapshot);
        return current;
      }
      const view = createView(this, this.entity(meta.entity), snapshot);
      this.#views.set(id, new WeakRef(view));
      this.#collectedViews.register(view, id, view);
      return view;
    });
  }

  releaseView(id, view) {
    this.#collectedViews.unregister(view);
    if (this.#views.get(id)?.deref() === view) this.#views.delete(id);
  }

  merge(id, left, right, options = {}) {
    return this.#writeValidated(async () => {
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
      const result = await mergeRevisions(identity, left, right, load);
      if (!result.hash) return result;
      if (result.hash === left || result.hash === right) {
        return { hash: result.hash };
      }
      if (result.node.schema !== entity.version) {
        throw schemaError('Merge needs current schema versions');
      }
      const plan = planOf(command, entity, before, null, false);
      plan.heads = nextHeads(meta.heads, result.hash, result.node);
      plan.nodes = [[result.hash, result.node]];
      const merged = await reconstruct(result.hash, (hash) =>
        hash === result.hash ? result.node : load(hash),
      );
      if (!merged) throw codedError('ECONFLICT', 'Unresolved merged head');
      plan.deleted = !merged.present;
      const entry = { kind: 'revision', revision: result.hash };
      const data = merged.value ?? null;
      return this.#stageValidation(entity, data, null, async () => {
        await this.#commit(plan, entry, null, data);
        return { hash: result.hash };
      });
    });
  }

  compact(id, retain = []) {
    return this.#write(async () => {
      const before = await this.#records.read(id);
      if (before?.meta.strategy !== 'versioned') {
        throw codedError('EVERSIONED', 'Versioned record is required');
      }
      const prior = await this.#records.boundaries(id);
      const nodes = await this.#records.loadNodes(id, { boundaries: prior });
      const plan = compactPlan(nodes, before.meta.heads, retain, prior);
      const boundaries = [...new Set(prior.concat(plan.boundaries))].sort();
      const newCuts = boundaries.length !== prior.length;
      if (plan.remove.length || newCuts) this.#history++;
      if (newCuts) await this.#records.saveBoundaries(id, boundaries);
      for (let i = 0; i < plan.remove.length; i++) {
        await this.#records.removeNode(id, plan.remove[i]);
      }
      return { removed: plan.remove.length };
    });
  }

  async describeHistory(id) {
    return this.#observe(async () => {
      const boundaries = await this.#records.boundaries(id);
      const nodes = await this.#records.loadNodes(id, { boundaries });
      return describeGraph(nodes, boundaries);
    });
  }

  async query(query = {}, options = {}) {
    const permit = options.permit ?? null;
    const normalized = normalizeQuery(query);
    const indexes =
      this.#privateIndexes.get(normalized.entity) ?? this.#indexes;
    const source = this.#querySource(indexes);
    const reader = permit
      ? {
          observe: (read) => this.#observe(read),
          generation: () => this.#observe(source.generation),
          lookup: (plan) => this.#observe(() => source.lookup(plan)),
          getMany: (ids) => this.#observe(() => source.getMany(ids)),
          scan: (filter) => this.#scanQuery(filter),
        }
      : source;
    const run = () => runQuery(reader, indexes, normalized, permit);
    const result = permit ? await run() : await this.#observe(run);
    const items = result.items.map(({ meta, data }) => {
      const { id, entity, scope, revision } = meta;
      return { id, entity, scope, revision, data };
    });
    const { total, truncated, generation } = result;
    return { items, total, truncated, generation };
  }

  async *#scanQuery(filter) {
    let after = '';
    let generation = -1;
    let cursor;
    const readBatch = async () => {
      // Discard prefetched bytes across commits before caching record bodies.
      if (generation !== this.#sequence) {
        await cursor?.return();
        cursor = this.#records.scan(after, true, filter.after);
        generation = this.#sequence;
      }
      const rows = [];
      for (let n = 0; n < 32; n++) {
        const { done, value } = await cursor.next();
        if (done) return { done, rows };
        after = value.meta.id;
        const item = await this.#queryItem(value, filter);
        if (item) rows.push(item);
      }
      return { done: false, rows };
    };
    try {
      for (;;) {
        const { done, rows } = await this.#observe(readBatch);
        yield* rows;
        if (done) break;
      }
    } finally {
      await cursor?.return();
    }
  }

  #querySource(indexes) {
    const source = {
      generation: () => this.#sequence,
      get: async (id) => {
        const envelope = await this.#records.read(id);
        if (!envelope || envelope.meta.deleted || isConflicted(envelope.meta)) {
          return null;
        }
        const data = await this.#materialize(envelope);
        if (data === null) return null;
        return { meta: queryMeta(envelope.meta), data };
      },
      getMany: (ids) => Promise.all(ids.map(source.get)),
      scan: (filter) => this.#scanRecords(filter),
      lookup: async ({ name, lookup }) => {
        await indexes.ensure(source);
        return indexes.backend.lookup(name, lookup);
      },
    };
    return source;
  }

  async *#scanRecords(filter = {}) {
    for await (const value of this.#records.scan('', true, filter.after)) {
      const item = await this.#queryItem(value, filter);
      if (item) yield item;
    }
  }

  async #queryItem({ meta, text }, filter) {
    if (
      meta.deleted ||
      (filter.after && meta.id <= filter.after) ||
      (filter.entity && meta.entity !== filter.entity) ||
      (filter.entities && !filter.entities.has(meta.entity)) ||
      (filter.scope && meta.scope !== filter.scope)
    ) {
      return null;
    }
    const envelope = await this.#records.read(meta.id, text);
    if (!envelope || envelope.meta.deleted) return null;
    if (isConflicted(meta)) return null;
    const data = await this.#materialize(envelope);
    return data === null ? null : { meta: queryMeta(envelope.meta), data };
  }

  collectBinary(namespace, options = {}) {
    const { signal } = options;
    const mark = async () => {
      if (this.#closing) throw new Error('Storage is closed');
      if (this.#failure) throw this.#failure;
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

  async #markVersionedBinaries(meta, namespace, marked, signal) {
    const { id, heads } = meta;
    const load = (hash) => this.#records.readNode(id, hash, meta);
    const boundaries = await this.#records.boundaries(id);
    const nodes = await this.#records.loadNodes(id, {
      owner: meta,
      load,
      boundaries,
    });
    const graph = describeGraph(nodes, boundaries);
    if (graph.incomplete || heads.some((hash) => !nodes.has(hash))) {
      throw codedError(
        'ECORRUPT',
        'Binary mark has incomplete revision history',
      );
    }
    const visit = (hash, node, { state }) => {
      signal?.throwIfAborted();
      if (state.present) markBinaryReferences(state.value, namespace, marked);
    };
    const isComplete = await replayRevisions(graph.order, nodes, load, visit);
    if (!isComplete) {
      throw codedError('ECORRUPT', 'Binary mark revision is missing');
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
    for await (const meta of this.#records.scan()) {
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

  async validate(options = {}) {
    if (!this.#chain) return { valid: true, count: 0, detail: 'none' };
    const checkpoints = this.#checkpoints;
    return this.#observe(() =>
      this.#chain.validate({ ...options, checkpoints }),
    );
  }

  // Hooks for trusted contracts (lib/contract.js)
  saveImmutable(id, entity, data) {
    if (this.entity(entity).strategy !== 'immutable') {
      throw schemaError('Immutable entity required');
    }
    const command = commandOf('insert', id, data, { entity });
    return this.#run(command);
  }

  async commitResult({ id, entity, data, observed, evidence, signal, access }) {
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
    let generation;
    if (access) {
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
        return {
          reads,
          subject,
          previous,
          exists: !!before,
          generation: this.#sequence,
        };
      });
      for (const { subject, value } of state.reads) {
        await checkContractRead(access, subject, value);
      }
      if (state.exists) access.assert('write', state.subject, state.previous);
      access.assert('write', state.subject, data);
      await access.validate?.(state.subject, data, state.previous);
      generation = state.generation;
    }
    return this.#writeValidated(
      async () => {
        if (generation !== undefined && generation !== this.#sequence) {
          throw conflictError('Storage changed during contract authorization');
        }
        if (!access) await snapshots(false);
        const signals = [signal, access?.signal].filter(Boolean);
        const active = signals.length ? AbortSignal.any(signals) : undefined;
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
    );
  }

  async audit(data) {
    return this.#write(async () => (await this.#ensureChain()).addBlock(data));
  }

  // Seal elapsed audit periods; returns the published checkpoints
  async seal(now = Date.now()) {
    if (!this.#chain) return [];
    return this.#write(() => this.#checkpoints.seal(now));
  }

  // Internal access for the synchronization module
  get [SYNC_STORAGE]() {
    if (this.#internals) return this.#internals;
    this.#internals = Object.freeze({
      files: this.#files,
      signal: this.#lifetime.signal,
      assertOpen: () => this.#assertOpen(),
      records: this.#records,
      journal: this.#journal,
      write: (operation) => this.#write(operation),
      observe: (operation) => this.#observe(operation),
      sequence: () => this.#sequence,
      history: () => this.#history,
      eviction: () => this.#eviction,
      entities: this.#entities,
      plan: planOf,
      commit: (plan, entry, previous, data) =>
        this.#commit(plan, entry, previous, data),
      materialize: (envelope, revision) =>
        this.#materialize(envelope, revision),
      emit: (name, event) => this.#emit(name, event),
      checkData: validateData,
      hasValidator: this.#validate !== null,
      validateData: (entity, data, before) =>
        this.#validateData(entity, data, before),
      verifyProof: (meta) => this.#verifyProof({ meta }),
    });
    return this.#internals;
  }

  close() {
    if (!this.#closing) {
      this.#closing = Promise.resolve().then(() => this.#close());
      this.#lifetime.abort(new Error('Storage is closed'));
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

  async #close() {
    await this.#opening?.catch(() => {});
    if (!this.#ownsFiles) return;
    await this.#sync?.detach();
    // Drain writes admitted before close before shutting down binary I/O.
    await this.#files.lock('records', 'exclusive', () => {});
    await this.#binary.close();
    await this.#files.lock('records', 'exclusive', async () => {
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

const OWNER_PROTOCOL = 'globalstorage.owner:1';
const OWNER_DISCOVERY_TIMEOUT = 5000;
const OWNER_REQUEST_TIMEOUT = 60_000;

const ownerChannel = (name) =>
  new BroadcastChannel(`${OWNER_PROTOCOL}:${name}`);

const ownerStale = () =>
  codedError('ESTALE', 'Storage owner changed. Reconnect before retrying.');

const ownerClosed = () =>
  codedError('ECLOSED', 'Storage owner connection closed');

const checkOwnerTarget = (name, target) => {
  if (!isSegment(name)) throw new TypeError('Invalid storage name');
  if (target !== 'service-worker' && target !== 'tab') {
    throw new TypeError('Invalid storage owner target');
  }
};

const ownerError = (error) => ({
  name: typeof error?.name === 'string' ? error.name : 'Error',
  message: typeof error?.message === 'string' ? error.message : String(error),
  code: typeof error?.code === 'string' ? error.code : undefined,
});

const ownerErrorOf = ({ name, message, code }) =>
  Object.assign(new Error(message), { name, code });

const ownerMessage = (name, data) =>
  data?.protocol === OWNER_PROTOCOL && data.name === name;

const installStorageOwner = (name, openOwner, dispatch, options = {}) => {
  const { target = 'service-worker' } = options;
  checkOwnerTarget(name, target);
  if (typeof openOwner !== 'function' || typeof dispatch !== 'function') {
    throw new TypeError('Storage owner requires an opener and command handler');
  }
  const channel = target === 'tab' ? ownerChannel(name) : null;
  const source = channel ?? globalThis;
  const incarnation = crypto.randomUUID();
  const active = new Map();
  let opening = null;
  let closing = null;
  const start = () =>
    (opening ??= Promise.resolve()
      .then(openOwner)
      .catch((error) => {
        opening = null;
        if (channel && error?.code === 'EBUSY') return null;
        throw error;
      }));
  const cancel = (id) => active.get(id)?.controller.abort(ownerClosed());

  const run = async (message, port, controller) => {
    const { id, type, command, input } = message;
    const reply = (result, transfer = []) => {
      const output = { protocol: OWNER_PROTOCOL, name, id, ...result };
      if (port) port.postMessage(output, transfer);
      else channel.postMessage(output);
    };
    const { signal } = controller;
    try {
      if (port && type === 'request' && message.owner !== incarnation) {
        throw ownerStale();
      }
      const owner = await start();
      if (owner === null) return;
      signal.throwIfAborted();
      if (type === 'hello') {
        reply({ owner: incarnation });
        return;
      }
      if (message.owner !== incarnation) throw ownerStale();
      const transfer = [];
      const value = await dispatch(owner, command, input, { signal, transfer });
      signal.throwIfAborted();
      if (!port && transfer.length > 0) {
        throw new TypeError('Storage owner transfer requires a service worker');
      }
      reply({ value }, transfer);
    } catch (error) {
      reply({ error: ownerError(error) });
    }
  };

  const receive = (event) => {
    const message = event.data;
    if (closing !== null || !ownerMessage(name, message)) return;
    const { id, type, command } = message;
    if (typeof id !== 'string') return;
    if (channel && type === 'cancel') {
      if (message.owner === incarnation) cancel(id);
      return;
    }
    const port = event.ports?.[0];
    if (!channel && (!port || typeof event.waitUntil !== 'function')) return;
    const request = type === 'request' && typeof command === 'string';
    if (!request && type !== 'hello') return;
    if (active.has(id)) return;
    const controller = new AbortController();
    if (port) {
      port.onmessage = ({ data }) => {
        if (data === 'cancel') cancel(id);
      };
    }
    const job = run(message, port, controller).finally(() => {
      active.delete(id);
      port?.close();
    });
    active.set(id, { controller, job });
    if (!channel) event.waitUntil(job);
    else job.catch(() => {});
  };

  source.addEventListener('message', receive);
  const finish = async () => {
    source.removeEventListener('message', receive);
    for (const { controller } of active.values()) {
      controller.abort(ownerClosed());
    }
    const jobs = Array.from(active.values(), ({ job }) => job);
    await Promise.allSettled(jobs);
    try {
      const owner = await opening?.catch(() => null);
      await owner?.close();
    } finally {
      if (channel) {
        channel.postMessage({
          protocol: OWNER_PROTOCOL,
          name,
          type: 'closed',
          owner: incarnation,
        });
        channel.close();
      }
    }
  };
  return {
    close() {
      closing ??= Promise.resolve().then(finish);
      return closing;
    },
  };
};

const connectStorageOwner = async (name, options = {}) => {
  const { signal } = options;
  const serviceWorker = globalThis.navigator?.serviceWorker;
  const target =
    options.target ?? (serviceWorker?.controller ? 'service-worker' : 'tab');
  checkOwnerTarget(name, target);
  const controller =
    target === 'service-worker' ? serviceWorker?.controller : null;
  const channel = target === 'tab' ? ownerChannel(name) : null;
  if (!controller && !channel) {
    throw codedError('ENOTCONN', 'No active storage service worker controller');
  }
  const pending = new Map();
  let incarnation = null;
  const lifetime = new AbortController();
  const close = (reason = ownerClosed()) => {
    lifetime.abort(reason);
    channel?.close();
  };
  const changed = () => close(ownerStale());
  const receive = ({ data }) => {
    if (!ownerMessage(name, data)) return;
    if (data.type === 'closed' && data.owner === incarnation) changed();
    else pending.get(data.id)?.(data);
  };
  if (channel) channel.onmessage = receive;
  if (controller) {
    const options = { signal: lifetime.signal };
    serviceWorker.addEventListener('controllerchange', changed, options);
  }

  const exchange = (type, data, requestSignal, transfer) => {
    const signal = AbortSignal.any([lifetime.signal, requestSignal]);
    signal.throwIfAborted();
    if (channel && transfer.length > 0) {
      throw new TypeError('Storage owner transfer requires a service worker');
    }
    const id = crypto.randomUUID();
    const result = Promise.withResolvers();
    const ports = controller ? new MessageChannel() : null;
    const message = { protocol: OWNER_PROTOCOL, name, id, type, ...data };
    const cancel = () => {
      try {
        if (ports) {
          ports.port1.postMessage('cancel');
        } else {
          channel.postMessage({
            protocol: OWNER_PROTOCOL,
            name,
            id,
            type: 'cancel',
            owner: incarnation,
          });
        }
      } catch {
        // The endpoint may already have closed.
      }
      result.reject(signal.reason);
    };
    const handle = (reply) => {
      if (reply.error) {
        const error = ownerErrorOf(reply.error);
        if (error.code === 'ESTALE') close(error);
        else result.reject(error);
      } else {
        result.resolve(type === 'hello' ? reply.owner : reply.value);
      }
    };
    pending.set(id, handle);
    signal.addEventListener('abort', cancel, { once: true });
    try {
      if (ports) {
        ports.port1.onmessage = receive;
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
    const timeout = AbortSignal.timeout(OWNER_DISCOVERY_TIMEOUT);
    const discovery = signal ? AbortSignal.any([signal, timeout]) : timeout;
    incarnation = await exchange('hello', {}, discovery, []);
    if (typeof incarnation !== 'string') throw ownerStale();
  } catch (error) {
    close(error);
    throw error;
  }
  return {
    async request(command, input, options = {}) {
      if (typeof command !== 'string' || command.length === 0) {
        throw new TypeError('Invalid storage owner command');
      }
      const {
        signal,
        transfer = [],
        timeout = OWNER_REQUEST_TIMEOUT,
      } = options;
      const deadline = AbortSignal.timeout(timeout);
      const abort = signal ? AbortSignal.any([signal, deadline]) : deadline;
      const data = { owner: incarnation, command, input };
      return exchange('request', data, abort, transfer);
    },
    async close() {
      close();
    },
  };
};

export {
  Storage,
  open,
  installStorageOwner,
  connectStorageOwner,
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
  Synchronization,
  canonical,
  digest,
  createUuid,
  createMemoryFiles,
  openFiles,
  KINDS,
  diff,
  merge,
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
