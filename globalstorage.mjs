import { generateUUID, Emitter } from './metautil.js';

// utils.js

// Emitter throws on error event without listeners
const emitError = (emitter, error) => {
  if (emitter.listenerCount('error') > 0) emitter.emit('error', error);
};

const follow = async (pending, task) => {
  try {
    await pending;
  } catch {
    // a failed step does not block the next one
  }
  return task();
};

const settle = async (promise) => {
  try {
    await promise;
  } catch {
    // keep the queue moving
  }
};

const report = async (promise, emitter) => {
  try {
    await promise;
  } catch (error) {
    emitError(emitter, error);
  }
};

// crdt.js

const RESERVED_KEYS = ['__proto__', 'constructor', 'prototype'];
const MAX_DEPTH = 32;
const NO_CHANGE = Symbol('no change');
const NESTED = Symbol('nested map');

const isObject = (value) => {
  const isStructured = typeof value === 'object' && value !== null;
  return isStructured && !Array.isArray(value) && !(value instanceof Set);
};

const hasTag = (value, tag) => isObject(value) && Object.hasOwn(value, tag);
const isRegister = (value) => hasTag(value, '$lww');
const isCounter = (value) => hasTag(value, '$counter');
const isTagged = (value) => isRegister(value) || isCounter(value);
const isMap = (value) => isObject(value) && !isTagged(value);
const isSet = (value) => Array.isArray(value) || value instanceof Set;
const ownValue = (map, key) => (Object.hasOwn(map, key) ? map[key] : undefined);
const emptyCounter = () => ({ $counter: { inc: {}, dec: {} } });

const compareValues = (a, b) => {
  const left = JSON.stringify(a);
  const right = JSON.stringify(b);
  if (left === right) return 0;
  return left > right ? 1 : -1;
};

// Later time wins, then larger replica id, then larger value: every replica
// picks the same register whatever order deltas arrive in
const compareRegisters = (a, b) => {
  if (a.time !== b.time) return a.time - b.time;
  if (a.replica !== b.replica) return a.replica > b.replica ? 1 : -1;
  return compareValues(a.value, b.value);
};

const joinRegister = (source, delta) => {
  if (!isRegister(source)) return delta;
  const isNewer = compareRegisters(delta.$lww, source.$lww) > 0;
  return isNewer ? delta : source;
};

const above = (source = {}, target = {}) => {
  let result = null;
  const keys = Object.keys(target);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    const count = target[key];
    const current = ownValue(source, key) ?? 0;
    if (count <= current) continue;
    result ??= {};
    result[key] = count;
  }
  return result;
};

const raise = (source = {}, delta = {}) => {
  const grown = above(source, delta);
  return grown === null ? source : { ...source, ...grown };
};

const joinCounter = (source, delta) => {
  if (isRegister(source)) return source;
  const base = isCounter(source) ? source : emptyCounter();
  const before = base.$counter;
  const after = delta.$counter;
  const inc = raise(before.inc, after.inc);
  const dec = raise(before.dec, after.dec);
  const isSame = inc === before.inc && dec === before.dec;
  return isSame ? base : { $counter: { inc, dec } };
};

// Sets are kept sorted so replicas hold equal arrays whatever the order
const compareItems = (a, b) => {
  const left = typeof a;
  const right = typeof b;
  if (left !== right) return left > right ? 1 : -1;
  if (left === 'number') return a - b;
  return compareValues(a, b);
};

const addAll = (items, values) => {
  if (Array.isArray(values)) {
    for (let i = 0; i < values.length; i++) items.add(values[i]);
    return;
  }
  for (const item of values) items.add(item);
};

const union = (source, delta) => {
  const items = new Set(isSet(source) ? source : []);
  const size = items.size;
  addAll(items, delta);
  const isSame = items.size === size && Array.isArray(source);
  return isSame ? source : Array.from(items).toSorted(compareItems);
};

// Patch removal: CRDT values are removed by a tombstone, not by absence
const removeValue = (value) => (isTagged(value) ? value : undefined);

// Plain values follow merge patch rules and never replace CRDT values
const join = (source, delta) => {
  if (delta === undefined) return removeValue(source);
  if (isRegister(delta)) return joinRegister(source, delta);
  if (isCounter(delta)) return joinCounter(source, delta);
  if (isTagged(source)) return source;
  if (isSet(delta)) return union(source, delta);
  if (isObject(delta)) return NESTED;
  return Object.is(source, delta) ? source : delta;
};

// Absence removes the key; storing undefined would keep it for later diffs
const omitKey = (record, key) => {
  const next = {};
  const names = Object.keys(record);
  for (let i = 0; i < names.length; i++) {
    const name = names[i];
    if (name !== key) next[name] = record[name];
  }
  return next;
};

// Copy on write: unchanged map is returned as is, so callers can see growth
const mergeMaps = (source, delta) => {
  let result = source;
  const keys = Object.keys(delta);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    const before = ownValue(source, key);
    const value = delta[key];
    let joined = join(before, value);
    if (joined === NESTED) {
      const base = isMap(before) ? before : {};
      joined = mergeMaps(base, value);
    }
    if (joined === before) continue;
    if (joined === undefined) {
      result = omitKey(result, key);
      continue;
    }
    if (result === source) result = { ...source };
    result[key] = joined;
  }
  return result;
};

const merge = (source, delta) => {
  if (!isObject(delta)) return source;
  const base = isObject(source) ? source : {};
  return mergeMaps(base, delta);
};

const apply = (source, deltas) => {
  if (!Array.isArray(deltas)) return source;
  let result = source;
  for (let i = 0; i < deltas.length; i++) result = merge(result, deltas[i]);
  return result;
};

const diffCounter = (source, target) => {
  if (!isCounter(source)) return target;
  const before = source.$counter;
  const after = target.$counter;
  const inc = above(before.inc, after.inc);
  const dec = above(before.dec, after.dec);
  if (inc === null && dec === null) return NO_CHANGE;
  return { $counter: { inc: inc ?? {}, dec: dec ?? {} } };
};

const diffSet = (source, target) => {
  if (!isSet(source)) return Array.from(target);
  const known = new Set(source);
  const items = Array.from(new Set(target));
  const added = items.filter((item) => !known.has(item));
  return added.length > 0 ? added : NO_CHANGE;
};

const diffValue = (source, target) => {
  if (isRegister(target)) {
    const isKnown = joinRegister(source, target) === source;
    return isKnown ? NO_CHANGE : target;
  }
  if (isRegister(source)) return NO_CHANGE;
  if (isCounter(target)) return diffCounter(source, target);
  if (isCounter(source)) return NO_CHANGE;
  if (isSet(target)) return diffSet(source, target);
  if (!isObject(target)) return source === target ? NO_CHANGE : target;
  return isMap(source) ? NESTED : target;
};

const diff = (source, target) => {
  const before = isObject(source) ? source : {};
  const after = isObject(target) ? target : {};
  const delta = {};
  const keys = Object.keys(after);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    const value = after[key];
    if (!Object.hasOwn(before, key)) {
      delta[key] = value;
      continue;
    }
    const current = before[key];
    let change = diffValue(current, value);
    if (change === NESTED) change = diff(current, value);
    const isEmpty = isObject(change) && Object.keys(change).length === 0;
    if (change !== NO_CHANGE && !isEmpty) delta[key] = change;
  }
  const previous = Object.keys(before);
  for (let i = 0; i < previous.length; i++) {
    const key = previous[i];
    const isKept = Object.hasOwn(after, key) || isTagged(before[key]);
    if (!isKept) delta[key] = undefined;
  }
  return delta;
};

const total = (counts = {}) => {
  let sum = 0;
  const keys = Object.keys(counts);
  for (let i = 0; i < keys.length; i++) sum += counts[keys[i]];
  return sum;
};

const materialize = (state) => {
  if (isRegister(state)) return state.$lww.value;
  if (isCounter(state)) {
    const { inc, dec } = state.$counter;
    return total(inc) - total(dec);
  }
  if (isSet(state)) return Array.from(state);
  if (!isObject(state)) return state;
  const result = {};
  const keys = Object.keys(state);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    const node = state[key];
    const value = materialize(node);
    const isRemoved = value === null && isRegister(node);
    if (!isRemoved) result[key] = value;
  }
  return result;
};

const latestTime = (state) => {
  if (isRegister(state)) return state.$lww.time;
  if (!isMap(state)) return 0;
  let latest = 0;
  const keys = Object.keys(state);
  for (let i = 0; i < keys.length; i++) {
    const time = latestTime(state[keys[i]]);
    if (time > latest) latest = time;
  }
  return latest;
};

const copyValue = (value) => {
  const isStructured = typeof value === 'object' && value !== null;
  return isStructured ? structuredClone(value) : value;
};

const assign = (fields, stamp) => {
  const { time, replica } = stamp;
  const delta = {};
  const keys = Object.keys(fields);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    const field = fields[key];
    if (field === undefined) continue;
    const value = copyValue(field);
    delta[key] = { $lww: { value, time, replica } };
  }
  return delta;
};

const countOf = (state, path, side, replica) => {
  let node = state;
  for (let i = 0; i < path.length; i++) {
    node = isMap(node) ? ownValue(node, path[i]) : undefined;
  }
  if (!isCounter(node)) return 0;
  const counts = node.$counter[side] ?? {};
  return ownValue(counts, replica) ?? 0;
};

// Each replica raises only its own entry: a delta carries the new total
// for this replica, so it can be merged many times and in any order
const increment = (state, path, amount, replica) => {
  const side = amount < 0 ? 'dec' : 'inc';
  const current = countOf(state, path, side, replica);
  const counter = { inc: {}, dec: {} };
  counter[side] = { [replica]: current + Math.abs(amount) };
  let delta = { $counter: counter };
  for (let i = path.length - 1; i >= 0; i--) delta = { [path[i]]: delta };
  return delta;
};

const isPrimitive = (value) => {
  const type = typeof value;
  if (type === 'number') return Number.isFinite(value);
  return value === null || type === 'string' || type === 'boolean';
};

const isPlainObject = (value) => {
  if (!isObject(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
};

const isJson = (value, depth) => {
  if (isPrimitive(value)) return true;
  if (depth > MAX_DEPTH) return false;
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
    if (RESERVED_KEYS.includes(key)) return false;
    if (!isJson(value[key], depth + 1)) return false;
  }
  return true;
};

const isCounts = (counts) => {
  if (counts === undefined) return true;
  if (!isPlainObject(counts)) return false;
  const keys = Object.keys(counts);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    const count = counts[key];
    if (RESERVED_KEYS.includes(key)) return false;
    if (!Number.isSafeInteger(count) || count < 0) return false;
  }
  return true;
};

const isValidRegister = (register, depth) => {
  if (!isPlainObject(register)) return false;
  const { value, time, replica } = register;
  const hasStamp = Number.isFinite(time) && typeof replica === 'string';
  return hasStamp && isJson(value, depth + 1);
};

const isValidCounter = (counter) => {
  if (!isPlainObject(counter)) return false;
  return isCounts(counter.inc) && isCounts(counter.dec);
};

const isLeaf = (node, depth) => {
  const isSingle = isObject(node) && Object.keys(node).length === 1;
  if (isRegister(node)) return isSingle && isValidRegister(node.$lww, depth);
  if (isCounter(node)) return isSingle && isValidCounter(node.$counter);
  return Array.isArray(node) && node.every(isPrimitive);
};

// Deltas from the network hold CRDT values only: registers, counters,
// sets of primitives, and maps of those
const isDelta = (delta, depth = 0) => {
  if (!isPlainObject(delta) || depth > MAX_DEPTH) return false;
  const keys = Object.keys(delta);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    const node = delta[key];
    if (RESERVED_KEYS.includes(key)) return false;
    const isNested = isMap(node);
    if (isNested && !isDelta(node, depth + 1)) return false;
    if (!isNested && !isLeaf(node, depth)) return false;
  }
  return true;
};

// contract.js

const deserializeFunction = (source) => new Function(`return (${source});`)();

class DataReader {
  #storage = null;

  constructor(storage) {
    this.#storage = storage;
  }

  async get(id) {
    return this.#storage.loadData(id);
  }
}

class SmartContract {
  name = undefined;
  #storage = null;
  #chain = null;
  #proc = null;

  constructor(name, proc, { storage, chain = storage.chain }) {
    this.name = name;
    this.#storage = storage;
    this.#chain = chain;
    this.#proc = proc;
  }

  async execute(args) {
    const reader = new DataReader(this.#storage);
    try {
      const result = await this.#proc(reader, args);
      await this.#storage.saveData(args.id, result);
      return result;
    } catch (error) {
      const contract = this.name;
      const timestamp = Date.now();
      const block = { contract, args, error: error.message, timestamp };
      await this.#chain.addBlock(block);
      throw error;
    }
  }

  static async save(name, chain, proc) {
    const source = proc.toString();
    const block = { type: 'smart contract', name, source };
    return chain.addBlock(block);
  }

  static async load(hash, { storage, chain = storage.chain }) {
    const block = await chain.readBlock(hash);
    if (block.data.type !== 'smart contract') {
      throw new Error('Not a smart contract block');
    }
    const { name, source } = block.data;
    const proc = deserializeFunction(source);
    return new SmartContract(name, proc, { storage, chain });
  }
}

// fsi-browser-writer.js

const WRITER_BYTES = 4 * 1024 * 1024;
const WRITER_FILES = 8;
const WRITER_PENDING = 2 * WRITER_FILES;
const WRITER_TIMEOUT = 7000;
const WRITER_IDLE = 15000;
const WRITER_VERSION = 1;
let binaryWriter = null;
let requestWriter = null;
let requestAfter = 0;

const validateRange = (offset, length) => {
  if (
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    !Number.isSafeInteger(length) ||
    length < 0 ||
    !Number.isSafeInteger(offset + length)
  ) {
    throw new RangeError('Invalid storage byte range');
  }
};

const validateWrite = (bytes, offset) => {
  if (!(bytes instanceof Uint8Array) || bytes.length > WRITER_BYTES) {
    throw new TypeError('Expected a bounded storage byte buffer');
  }
  validateRange(offset, bytes.length);
};

const openSyncBinary = async (handle, truncate) => {
  const access = await handle.createSyncAccessHandle();
  try {
    if (truncate) access.truncate(0);
  } catch (error) {
    access.close();
    throw error;
  }
  return {
    async truncate(size) {
      validateRange(0, size);
      access.truncate(size);
    },
    async write(bytes, offset) {
      validateWrite(bytes, offset);
      let written = 0;
      while (written < bytes.length) {
        const count = access.write(bytes.subarray(written), {
          at: offset + written,
        });
        if (count === 0) throw new Error('Storage write stalled');
        written += count;
      }
    },
    async flush() {
      access.flush();
    },
    async close() {
      access.close();
    },
  };
};

const closeWriterPort = (port) => {
  try {
    port.postMessage({ operation: 'shutdown' });
  } catch {
    // The remote endpoint may already be gone.
  } finally {
    port.close();
  }
};

const attachBinaryWriter = async (port) => {
  if (binaryWriter) {
    closeWriterPort(port);
    return false;
  }
  const requests = new Map();
  let nextId = 0;
  let closed = false;
  function stop() {
    if (closed) return;
    closed = true;
    if (binaryWriter?.port === port) binaryWriter = null;
    port.removeEventListener('message', reply);
    port.removeEventListener('messageerror', stop);
    port.removeEventListener('close', stop);
    for (const { reject, timer } of requests.values()) {
      clearTimeout(timer);
      reject(new Error('OPFS writer connection closed'));
    }
    requests.clear();
    closeWriterPort(port);
  }
  function reply({ data }) {
    const request = requests.get(data?.id);
    if (!request) return;
    requests.delete(data.id);
    clearTimeout(request.timer);
    if (data.ok === true) {
      request.resolve(data.value);
    } else {
      const error = new Error(data.message || 'OPFS writer failed');
      if (typeof data.name === 'string') error.name = data.name;
      request.reject(error);
    }
  }
  const call = (operation, args, transfer = []) => {
    if (closed || requests.size >= WRITER_PENDING) {
      throw new Error('OPFS writer is unavailable');
    }
    const id = ++nextId;
    const pending = Promise.withResolvers();
    const timer = setTimeout(stop, WRITER_TIMEOUT);
    requests.set(id, { ...pending, timer });
    try {
      port.postMessage({ id, operation, ...args }, transfer);
    } catch (error) {
      requests.delete(id);
      clearTimeout(timer);
      pending.reject(error);
    }
    return pending.promise;
  };
  const writer = { port, call, ready: null, closed: () => closed };
  binaryWriter = writer;
  port.addEventListener('message', reply);
  port.addEventListener('messageerror', stop);
  port.addEventListener('close', stop);
  port.start();
  writer.ready = call('hello', { version: WRITER_VERSION }).then(
    (version) => version === WRITER_VERSION,
    () => false,
  );
  const accepted = await writer.ready;
  if (!accepted) stop();
  return accepted;
};

const setBinaryWriterRequest = (callback) => {
  requestWriter = callback;
};

const offerBinaryWriter = () => {
  if (!requestWriter || Date.now() < requestAfter) return;
  requestAfter = Date.now() + WRITER_IDLE;
  Promise.resolve()
    .then(requestWriter)
    .catch(() => {});
};

const openWriterHandle = async (file) => {
  for (let attempt = 0; attempt < 2; attempt++) {
    const writer = binaryWriter;
    if (!writer) return null;
    const ready = await writer.ready;
    if (!ready || writer.closed()) continue;
    try {
      const handle = await writer.call('open', { file });
      return { writer, handle };
    } catch (error) {
      if (!writer.closed()) throw error;
      // Opening a handle never changes file contents.
    }
  }
  return null;
};

const openRemoteBinary = async (file, truncate) => {
  const opened = await openWriterHandle(file);
  if (!opened) {
    offerBinaryWriter();
    return null;
  }
  const { writer, handle } = opened;
  let closed = false;
  const use = (operation, args, transfer) => {
    if (closed) throw new Error('Storage writer is closed');
    return writer.call(operation, { handle, ...args }, transfer);
  };
  const access = {
    async truncate(size) {
      validateRange(0, size);
      await use('truncate', { size });
    },
    async write(bytes, offset) {
      validateWrite(bytes, offset);
      const data = bytes.slice();
      await use('write', { offset, bytes: data }, [data.buffer]);
    },
    async flush() {
      await use('flush');
    },
    async close() {
      if (closed) return;
      closed = true;
      if (!writer.closed()) await writer.call('close', { handle });
    },
  };
  if (!truncate) return access;
  try {
    await access.truncate(0);
    return access;
  } catch (error) {
    await access.close().catch(() => {});
    throw error;
  }
};

const serveBinaryWriter = (port, onReady) => {
  const ended = Promise.withResolvers();
  const handles = new Map();
  let ready = false;
  let closed = false;
  let lastId = 0;
  const release = async (id, entry) => {
    handles.delete(id);
    clearTimeout(entry.timer);
    const file = await entry.opening.catch(() => null);
    await file?.close();
  };
  const stop = async () => {
    if (closed) return;
    closed = true;
    port.removeEventListener('message', receive);
    port.removeEventListener('messageerror', stop);
    port.removeEventListener('close', stop);
    port.close();
    await Promise.allSettled(
      Array.from(handles, ([id, entry]) => release(id, entry)),
    );
    ended.resolve();
  };
  const touch = (id, entry) => {
    if (!handles.has(id)) return;
    entry.timer = setTimeout(() => release(id, entry).catch(stop), WRITER_IDLE);
  };
  const open = async (id, handle) => {
    if (handles.size >= WRITER_FILES || handles.has(id)) {
      throw new Error('OPFS writer handle limit reached');
    }
    if (!(handle instanceof globalThis.FileSystemFileHandle)) {
      throw new TypeError('Expected an OPFS file handle');
    }
    const entry = { opening: openSyncBinary(handle, false), timer: null };
    handles.set(id, entry);
    try {
      await entry.opening;
      touch(id, entry);
      return id;
    } catch (error) {
      handles.delete(id);
      throw error;
    }
  };
  const execute = async (data) => {
    const { id, operation, handle, file } = data;
    if (operation === 'hello') {
      const type = globalThis.FileSystemFileHandle;
      if (
        ready ||
        data.version !== WRITER_VERSION ||
        typeof type?.prototype.createSyncAccessHandle !== 'function'
      ) {
        return null;
      }
      ready = true;
      return WRITER_VERSION;
    }
    if (!ready) throw new Error('OPFS writer handshake required');
    if (operation === 'open') return open(id, file);
    const entry = handles.get(handle);
    if (!entry || entry.busy) throw new Error('OPFS handle is unavailable');
    if (operation === 'close') return release(handle, entry);
    entry.busy = true;
    clearTimeout(entry.timer);
    try {
      const access = await entry.opening;
      if (!handles.has(handle)) throw new Error('OPFS handle is closed');
      if (operation === 'truncate') return await access.truncate(data.size);
      if (operation === 'write') {
        return await access.write(data.bytes, data.offset);
      }
      if (operation === 'flush') return await access.flush();
      throw new TypeError('Invalid OPFS operation');
    } finally {
      entry.busy = false;
      touch(handle, entry);
    }
  };
  async function receive({ data }) {
    if (closed) return;
    const id = data?.id;
    if (
      data?.operation === 'shutdown' ||
      !Number.isSafeInteger(id) ||
      id <= lastId
    ) {
      await stop();
      return;
    }
    lastId = id;
    try {
      const value = await execute(data);
      if (closed) return;
      port.postMessage({ id, value, ok: true });
      if (data.operation === 'hello') onReady?.(value === WRITER_VERSION);
    } catch (error) {
      if (closed) return;
      try {
        const { name, message } = error;
        port.postMessage({ id, name, message, ok: false });
      } catch {
        await stop();
      }
    }
  }
  port.addEventListener('message', receive);
  port.addEventListener('messageerror', stop);
  port.addEventListener('close', stop);
  port.start();
  return ended.promise;
};

// fsi-browser.js

const dirs = new Map();

const openDir = async (dirPath) => {
  let dir = await navigator.storage.getDirectory();
  const parts = dirPath.split('/').filter(Boolean);
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    dir = await dir.getDirectoryHandle(part, { create: true });
  }
  return dir;
};

const cacheDir = async (dirPath) => {
  try {
    return await openDir(dirPath);
  } catch (error) {
    dirs.delete(dirPath);
    throw error;
  }
};

const resolveDir = (dirPath) => {
  if (!dirs.has(dirPath)) dirs.set(dirPath, cacheDir(dirPath));
  return dirs.get(dirPath);
};

const ifMissing = (error, value) => {
  if (error.name === 'NotFoundError') return value;
  throw error;
};

const openFile = async (dirHandle, filename) => {
  try {
    return await dirHandle.getFileHandle(filename);
  } catch (error) {
    return ifMissing(error, null);
  }
};

const read = async (dir, filename) => {
  const dirHandle = await resolveDir(dir);
  const fileHandle = await openFile(dirHandle, filename);
  if (fileHandle === null) return null;
  const file = await fileHandle.getFile();
  return file.text();
};

const write = async (dir, filename, content) => {
  const dirHandle = await resolveDir(dir);
  const fileHandle = await dirHandle.getFileHandle(filename, { create: true });
  const writable = await fileHandle.createWritable();
  await writable.write(content);
  await writable.close();
};

const exists = async (dir, filename) => {
  const dirHandle = await resolveDir(dir);
  try {
    await dirHandle.getFileHandle(filename);
    return true;
  } catch {
    return false;
  }
};

const remove = async (dir, filename) => {
  const dirHandle = await resolveDir(dir);
  try {
    await dirHandle.removeEntry(filename);
  } catch (error) {
    ifMissing(error, undefined);
  }
};

const list = async (dir) => {
  const dirHandle = await resolveDir(dir);
  const names = [];
  for await (const name of dirHandle.keys()) names.push(name);
  return names;
};

const MAX_TEXT_BYTES = 16 * 1024 * 1024;
const READ_BYTES = 64 * 1024;
const DIRECTORY_CACHE_SIZE = 64;
const durableDirs = new Map();

const pathParts = (dir) => {
  const parts = dir.split('/').filter((part) => part && part !== '.');
  if (parts.some((part) => part === '..' || /[\\\0]/.test(part))) {
    throw new TypeError('Invalid storage directory');
  }
  return parts;
};

const fileName = (name) => {
  if (
    typeof name !== 'string' ||
    !/^[A-Za-z0-9_.-]{1,255}$/.test(name) ||
    name.endsWith('.') ||
    /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(name)
  ) {
    throw new TypeError('Invalid storage filename');
  }
  return name;
};

const storageDir = async (dir, create = false) => {
  const parts = pathParts(dir);
  let parent = await navigator.storage.getDirectory();
  let path = '';
  for (const part of parts) {
    path += `/${part}`;
    const previous = durableDirs.get(path);
    if (previous) {
      parent = previous;
      durableDirs.delete(path);
    } else {
      parent = await parent
        .getDirectoryHandle(part, { create })
        .catch((error) => ifMissing(error, null));
      if (!parent) return null;
    }
    durableDirs.set(path, parent);
    if (durableDirs.size > DIRECTORY_CACHE_SIZE) {
      durableDirs.delete(durableDirs.keys().next().value);
    }
  }
  return parent;
};

const storageFile = async (dir, name) => {
  fileName(name);
  const dirHandle = await storageDir(dir);
  if (!dirHandle) return null;
  return openFile(dirHandle, name);
};

const readDurable = async (dir, name, maxBytes = MAX_TEXT_BYTES) => {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) {
    throw new RangeError('Invalid storage read limit');
  }
  const handle = await storageFile(dir, name);
  if (!handle) return null;
  const file = await handle.getFile();
  if (file.size > maxBytes) {
    throw new RangeError('Storage file exceeds read limit');
  }
  const bytes = await file.arrayBuffer();
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
    bytes,
  );
};

const writeDurable = async (dir, name, content) => {
  fileName(name);
  if (typeof content !== 'string') throw new TypeError('Expected storage text');
  const dirHandle = await storageDir(dir, true);
  const handle = await dirHandle.getFileHandle(name, { create: true });
  const writable = await handle.createWritable();
  try {
    await writable.write(content);
    await writable.close();
  } catch (error) {
    await writable.abort(error).catch(() => {});
    throw error;
  }
};

const removeDurable = async (dir, name) => {
  fileName(name);
  const dirHandle = await storageDir(dir);
  if (!dirHandle) return;
  await dirHandle.removeEntry(name).catch((error) => ifMissing(error));
};

const entries = async function* (dir) {
  const dirHandle = await storageDir(dir);
  if (dirHandle) yield* dirHandle.keys();
};

const acquireWriter = async (dir) => {
  const name = `globalstorage:/${pathParts(dir).join('/')}`;
  const ready = Promise.withResolvers();
  const done = Promise.withResolvers();
  const wait = new AbortController();
  const timeout = setTimeout(() => {
    wait.abort(new Error('Storage already has a writer'));
  }, 15_000);
  const lease = navigator.locks.request(
    name,
    { signal: wait.signal },
    async () => {
      ready.resolve();
      await done.promise;
    },
  );
  lease.catch(ready.reject);
  try {
    await ready.promise;
  } finally {
    clearTimeout(timeout);
  }
  return () => {
    done.resolve();
    return lease;
  };
};

const binarySize = async (dir, name) => {
  const handle = await storageFile(dir, name);
  if (!handle) return null;
  const file = await handle.getFile();
  return file.size;
};

const readBinary = async function* (dir, name, options = {}) {
  const { offset = 0, length, signal } = options;
  validateRange(offset, length === undefined ? 0 : length);
  signal?.throwIfAborted();
  const handle = await storageFile(dir, name);
  if (!handle) throw new Error('Storage file does not exist');
  const file = await handle.getFile();
  const end = length === undefined ? file.size : offset + length;
  if (!Number.isSafeInteger(end) || offset > file.size || end > file.size) {
    throw new RangeError('Range exceeds the storage file');
  }
  let position = offset;
  while (position < end) {
    signal?.throwIfAborted();
    const until = Math.min(end, position + READ_BYTES);
    const buffer = await file.slice(position, until).arrayBuffer();
    signal?.throwIfAborted();
    if (buffer.byteLength !== until - position) {
      throw new Error('Unexpected end of file');
    }
    yield new Uint8Array(buffer);
    position = until;
  }
};

const openStreamBinary = async (handle, truncate) => {
  let closed = false;
  let writable = truncate ? await handle.createWritable() : null;
  const open = async () => {
    if (closed) throw new Error('Storage writer is closed');
    writable ??= await handle.createWritable({ keepExistingData: true });
    return writable;
  };
  return {
    async truncate(size) {
      validateRange(0, size);
      const stream = await open();
      await stream.truncate(size);
    },
    async write(bytes, offset) {
      validateWrite(bytes, offset);
      const stream = await open();
      await stream.write({ type: 'write', position: offset, data: bytes });
    },
    async flush() {
      if (closed) throw new Error('Storage writer is closed');
      if (!writable) return;
      await writable.close();
      writable = null;
    },
    async close() {
      if (closed) return;
      closed = true;
      if (writable) await writable.abort().catch(() => {});
    },
  };
};

const openBinary = async (dir, name, { truncate = false } = {}) => {
  fileName(name);
  const dirHandle = await storageDir(dir, true);
  const handle = await dirHandle.getFileHandle(name, { create: true });
  if (typeof handle.createSyncAccessHandle === 'function') {
    return openSyncBinary(handle, truncate);
  }
  const remote = await openRemoteBinary(handle, truncate);
  return remote ?? openStreamBinary(handle, truncate);
};

const sealBinary = async (
  sourceDir,
  sourceName,
  dir,
  name,
  { signal } = {},
) => {
  fileName(name);
  signal?.throwIfAborted();
  const source = await storageFile(sourceDir, sourceName);
  if (!source) throw new Error('Storage source does not exist');
  const dirHandle = await storageDir(dir, true);
  if (await openFile(dirHandle, name)) {
    throw new Error('Storage destination already exists');
  }
  signal?.throwIfAborted();
  if (typeof source.move === 'function') {
    try {
      await source.move(dirHandle, name);
      return false;
    } catch (error) {
      if (error.name !== 'NotSupportedError') throw error;
    }
  }
  const file = await source.getFile();
  const destination = await dirHandle.getFileHandle(name, { create: true });
  try {
    const writable = await destination.createWritable();
    await file.stream().pipeTo(writable, { signal });
  } catch (error) {
    await dirHandle.removeEntry(name).catch(() => {});
    throw error;
  }
  return true;
};

const fsi = {
  read,
  write,
  exists,
  remove,
  list,
  readDurable,
  writeDurable,
  removeDurable,
  entries,
  acquireWriter,
  binarySize,
  readBinary,
  openBinary,
  sealBinary,
};

// keys.js

// Remembers the last parsed key, storage always uses the same key pair
const memoizeLast = (fn) => {
  let lastPem = null;
  let lastKey = null;
  return (pem) => {
    if (pem !== lastPem) {
      lastKey = fn(pem);
      lastPem = pem;
    }
    return lastKey;
  };
};

const loadKeyPair = async (files, generateKeys, basePath) => {
  const publicKey = await files.read(basePath, 'public.pem');
  if (publicKey !== null) {
    const privateKey = await files.read(basePath, 'private.pem');
    if (privateKey === null) throw new Error(`No private key in ${basePath}`);
    return { publicKey, privateKey };
  }
  const keys = await generateKeys();
  await files.write(basePath, 'public.pem', keys.publicKey);
  await files.write(basePath, 'private.pem', keys.privateKey);
  return keys;
};

// crypto-browser.js

const PEM_BOUNDARY = /-----(BEGIN|END) [A-Z ]+-----/g;
const PEM_LINE = /.{1,64}/g;

const ALG = { name: 'RSA-OAEP', hash: 'SHA-256' };

const toHex = (byte) => byte.toString(16).padStart(2, '0');

const calculateHash = async (data) => {
  const block = JSON.stringify(data);
  const input = new TextEncoder().encode(block);
  const digest = await crypto.subtle.digest('SHA-256', input);
  const bytes = new Uint8Array(digest);
  return Array.from(bytes, toHex).join('');
};

const toBase64 = (buffer) => {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
};

const toBase64UrlSafe = (buffer) => {
  const base64 = toBase64(buffer);
  return base64.replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
};

const toPem = (label, buffer) => {
  const body = toBase64(buffer).match(PEM_LINE) ?? [];
  const header = `-----BEGIN ${label}-----`;
  const footer = `-----END ${label}-----`;
  const lines = [header].concat(body, [footer]);
  return lines.join('\n');
};

const base64ToBytes = (base64) => {
  const normalized = base64.replaceAll('-', '+').replaceAll('_', '/');
  const binary = atob(normalized);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
};

const pemToBytes = (pemKey) => {
  const stripped = pemKey.replaceAll(PEM_BOUNDARY, '');
  const base64 = stripped.replaceAll(/\s/g, '');
  return base64ToBytes(base64);
};

const generateKeys = async () => {
  const modulusLength = 2048;
  const publicExponent = new Uint8Array([1, 0, 1]);
  const algorithm = { ...ALG, modulusLength, publicExponent };
  const usages = ['encrypt', 'decrypt'];
  const keyPair = await crypto.subtle.generateKey(algorithm, true, usages);
  const publicExport = crypto.subtle.exportKey('spki', keyPair.publicKey);
  const privateExport = crypto.subtle.exportKey('pkcs8', keyPair.privateKey);
  const exported = await Promise.all([publicExport, privateExport]);
  const publicBytes = exported[0];
  const privateBytes = exported[1];
  const publicKey = toPem('PUBLIC KEY', publicBytes);
  const privateKey = toPem('PRIVATE KEY', privateBytes);
  return { publicKey, privateKey };
};

const importPublicKey = memoizeLast(async (pemKey) => {
  const bytes = pemToBytes(pemKey);
  return crypto.subtle.importKey('spki', bytes, ALG, false, ['encrypt']);
});

const importPrivateKey = memoizeLast(async (pemKey) => {
  const bytes = pemToBytes(pemKey);
  return crypto.subtle.importKey('pkcs8', bytes, ALG, false, ['decrypt']);
});

const encrypt = async (data, publicKey) => {
  const key = await importPublicKey(publicKey);
  const dataBuffer = new TextEncoder().encode(JSON.stringify(data));
  const encryptedBuffer = await crypto.subtle.encrypt(ALG, key, dataBuffer);
  return toBase64UrlSafe(encryptedBuffer);
};

const decrypt = async (data, privateKey) => {
  const key = await importPrivateKey(privateKey);
  const bytes = base64ToBytes(data);
  const buffer = await crypto.subtle.decrypt(ALG, key, bytes);
  return JSON.parse(new TextDecoder().decode(buffer));
};

const loadKeys = (basePath = 'keys') =>
  loadKeyPair(fsi, generateKeys, basePath);

// binary-files.js

const BINARY_VERSION = 1;
const BINARY_LEAF_BYTES = 1024 * 1024;
const BINARY_MIN_CHUNK = BINARY_LEAF_BYTES / 4;
const BINARY_MAX_CHUNK = 4 * BINARY_LEAF_BYTES;
const BINARY_MAX_CHUNKS = 16_384;
const BINARY_MAX_SIZE = BINARY_MAX_CHUNK * BINARY_MAX_CHUNKS;
const BINARY_MANIFEST_LIMIT = 2 * 1024 * 1024;
const BINARY_PENDING_LIMIT = 3 * 1024 * 1024;
const BINARY_MAX_PENDING = 256;
const BINARY_MAX_READERS = 32;
const BINARY_MAX_QUEUE = 16;
const BINARY_READ_BLOCK = 64 * 1024;
const BINARY_ID = /^[a-z0-9][a-z0-9_-]{0,127}$/;
const BINARY_PENDING_FILE = /^p-([a-z0-9][a-z0-9_-]{0,127})\.json$/;
const BINARY_DIGEST = /^[a-f0-9]{64}$/;

const binaryHash = async (bytes) =>
  new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', bytes));

const binaryHex = (bytes) =>
  Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');

const binaryPair = async (left, right) => {
  const bytes = new Uint8Array(65);
  bytes[0] = 1;
  bytes.set(left, 1);
  bytes.set(right, 33);
  return binaryHash(bytes);
};

const binarySizeValid = (size) =>
  Number.isSafeInteger(size) && size >= 0 && size <= BINARY_MAX_SIZE;

const binaryIdValid = (id) => typeof id === 'string' && BINARY_ID.test(id);

const binaryNamespaceValid = (namespace) =>
  typeof namespace === 'string' &&
  namespace.length > 0 &&
  namespace.length <= 256 &&
  namespace.isWellFormed() &&
  !namespace.includes('\0');

const binaryDigestValid = (digest) =>
  typeof digest === 'string' && BINARY_DIGEST.test(digest);

const binaryManifest = (value) => {
  if (!value || typeof value !== 'object') {
    throw new TypeError('Expected manifest');
  }
  const { version, size, chunkSize, chunks, digest } = value;
  if (
    version !== BINARY_VERSION ||
    !binarySizeValid(size) ||
    !Number.isSafeInteger(chunkSize) ||
    chunkSize < BINARY_MIN_CHUNK ||
    chunkSize > BINARY_MAX_CHUNK ||
    !Array.isArray(chunks) ||
    chunks.length > BINARY_MAX_CHUNKS ||
    chunks.length !== Math.ceil(size / chunkSize) ||
    !binaryDigestValid(digest)
  ) {
    throw new TypeError('Invalid binary manifest');
  }
  const hashes = Array.from(chunks);
  if (!hashes.every(binaryDigestValid)) {
    throw new TypeError('Invalid chunk digest');
  }
  return { version, size, chunkSize, chunks: hashes, digest };
};

const binaryReference = (value) => {
  if (!value || typeof value !== 'object') {
    throw new TypeError('Expected binary reference');
  }
  const { namespace, digest, size } = value;
  if (
    !binaryNamespaceValid(namespace) ||
    !binaryDigestValid(digest) ||
    !binarySizeValid(size)
  ) {
    throw new TypeError('Invalid binary reference');
  }
  return { namespace, digest, size };
};

const binaryInput = (bytes) => {
  if (!(bytes instanceof Uint8Array) || bytes.length > BINARY_MAX_CHUNK) {
    throw new TypeError('Expected a bounded binary buffer');
  }
  return new Uint8Array(bytes);
};

const binaryRange = (size, options) => {
  const { offset = 0, length = size - offset, signal } = options;
  if (
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    !Number.isSafeInteger(length) ||
    length < 0 ||
    offset > size ||
    length > size - offset
  ) {
    throw new RangeError('Invalid binary range');
  }
  signal?.throwIfAborted();
  return { offset, length, signal };
};

const binaryChunkLength = (manifest, index) =>
  Math.min(manifest.chunkSize, manifest.size - index * manifest.chunkSize);

const binaryPieces = async function* (dir, name, size, chunkSize, signal) {
  let remaining = size;
  let piece = new Uint8Array(Math.min(remaining, chunkSize));
  let written = 0;
  for await (const bytes of fsi.readBinary(dir, name, {
    length: size,
    signal,
  })) {
    let offset = 0;
    while (offset < bytes.length) {
      const count = Math.min(bytes.length - offset, piece.length - written);
      piece.set(bytes.subarray(offset, offset + count), written);
      offset += count;
      written += count;
      if (written !== piece.length) continue;
      yield piece;
      remaining -= written;
      piece = new Uint8Array(Math.min(remaining, chunkSize));
      written = 0;
    }
  }
  if (remaining !== 0) throw new Error('Unexpected end of binary file');
};

// RFC 9162 tree hashing uses fixed 1 MiB leaves for all transfer geometries.
const binaryFingerprint = async (
  dir,
  name,
  size,
  signal,
  withManifest = false,
) => {
  let chunkSize = BINARY_LEAF_BYTES;
  if (withManifest) {
    while (size > chunkSize * BINARY_MAX_CHUNKS) chunkSize *= 2;
  }
  const leaf = new Uint8Array(1 + BINARY_LEAF_BYTES);
  const levels = [];
  const chunks = [];
  for await (const piece of binaryPieces(dir, name, size, chunkSize, signal)) {
    if (withManifest) chunks.push(binaryHex(await binaryHash(piece)));
    for (let offset = 0; offset < piece.length; offset += BINARY_LEAF_BYTES) {
      signal?.throwIfAborted();
      const block = piece.subarray(offset, offset + BINARY_LEAF_BYTES);
      leaf.set(block, 1);
      let hash = await binaryHash(leaf.subarray(0, block.length + 1));
      let level = 0;
      while (levels[level]) {
        hash = await binaryPair(levels[level], hash);
        levels[level++] = null;
      }
      levels[level] = hash;
    }
  }
  let root = null;
  for (const left of levels) {
    if (left) root = root ? await binaryPair(left, root) : left;
  }
  root ??= await binaryHash(new Uint8Array());
  const digest = binaryHex(root);
  return { version: BINARY_VERSION, size, chunkSize, chunks, digest };
};

const binaryReadPiece = async (dir, name, offset, length, signal) => {
  const piece = new Uint8Array(length);
  let written = 0;
  for await (const bytes of fsi.readBinary(dir, name, {
    offset,
    length,
    signal,
  })) {
    piece.set(bytes, written);
    written += bytes.length;
  }
  if (written !== length) throw new Error('Unexpected end of binary range');
  return piece;
};

const binaryReadJson = async (dir, name, limit) => {
  const raw = await fsi.readDurable(dir, name, limit);
  if (raw === null || raw === '') return null;
  const value = JSON.parse(raw);
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Invalid binary metadata');
  }
  return value;
};

const binaryProgress = (state) => ({
  id: state.id,
  namespace: state.namespace,
  size: state.size,
  manifest: state.seal ?? state.manifest,
  received: state.received,
  sealed: state.seal !== null,
});

class BinaryFiles {
  #path;
  #pending;
  #recovery;
  #ready;
  #closing = null;
  #queue = Promise.resolve();
  #queued = 0;
  #pins = new Map();
  #iterators = new Set();
  #readAbort = new AbortController();

  constructor(path, { ready } = {}) {
    if (typeof path !== 'string' || path.length === 0) {
      throw new TypeError('Expected storage path');
    }
    if (ready !== undefined && typeof ready !== 'function') {
      throw new TypeError('Invalid binary storage readiness callback');
    }
    this.#path = path;
    this.#pending = `${path}/pending`;
    this.#recovery = `${path}/recovery`;
    this.#ready = ready;
  }

  #run(operation) {
    if (this.#closing) {
      return Promise.reject(new Error('Binary storage is closed'));
    }
    if (this.#queued >= BINARY_MAX_QUEUE) {
      return Promise.reject(new Error('Binary queue is full'));
    }
    this.#queued++;
    const result = this.#queue
      .then(async () => {
        await this.#ready?.();
        return operation();
      })
      .finally(() => this.#queued--);
    this.#queue = result.catch(() => {});
    return result;
  }

  close() {
    this.#closing ??= this.#drain();
    return this.#closing;
  }

  async #drain() {
    this.#readAbort.abort(new Error('Binary storage is closed'));
    await this.#queue;
    await Promise.allSettled(
      [...this.#iterators].map((iterator) => iterator.return()),
    );
  }

  static #metaName(id) {
    if (!binaryIdValid(id)) throw new TypeError('Invalid binary transfer ID');
    return `p-${id}.json`;
  }

  static #partName(id) {
    return `p-${id}.part`;
  }

  static #patchName(id) {
    return `p-${id}.patch`;
  }

  async #readState(id) {
    const name = BinaryFiles.#metaName(id);
    const state = await binaryReadJson(
      this.#pending,
      name,
      BINARY_PENDING_LIMIT,
    );
    if (state === null) return null;
    if (
      state.version !== BINARY_VERSION ||
      state.id !== id ||
      !binaryNamespaceValid(state.namespace) ||
      !binarySizeValid(state.size) ||
      !Array.isArray(state.received) ||
      state.received.length > BINARY_MAX_CHUNKS
    ) {
      throw new Error('Invalid pending binary metadata');
    }
    if (state.manifest !== null) {
      state.manifest = binaryManifest(state.manifest);
    }
    if (state.seal !== null) state.seal = binaryManifest(state.seal);
    const count = state.manifest?.chunks.length ?? 0;
    let previous = -1;
    for (const index of state.received) {
      if (!Number.isSafeInteger(index) || index <= previous || index >= count) {
        throw new Error('Invalid pending binary progress');
      }
      previous = index;
    }
    if (
      (state.manifest && state.manifest.size !== state.size) ||
      (state.seal && state.seal.size !== state.size) ||
      (state.seal &&
        state.manifest &&
        (state.seal.digest !== state.manifest.digest ||
          state.received.length !== count))
    ) {
      throw new Error('Inconsistent pending binary metadata');
    }
    if (state.patch !== undefined) {
      const { offset, length, digest } = state.patch ?? {};
      if (
        state.manifest ||
        state.seal ||
        !binarySizeValid(offset) ||
        !Number.isSafeInteger(length) ||
        length < 1 ||
        length > BINARY_MAX_CHUNK ||
        length > state.size - offset ||
        !binaryDigestValid(digest)
      ) {
        throw new Error('Invalid recording repair intent');
      }
    }
    return state;
  }

  async #requireState(id) {
    const state = await this.#readState(id);
    if (!state) throw new Error('Binary transfer does not exist');
    await this.#finishPatch(state);
    return state;
  }

  async #writeState(state) {
    const name = BinaryFiles.#metaName(state.id);
    await fsi.writeDurable(this.#pending, name, JSON.stringify(state));
  }

  static async #writeFile(dir, name, operation, options) {
    const file = await fsi.openBinary(dir, name, options);
    try {
      await operation(file);
      await file.flush();
    } finally {
      await file.close();
    }
  }

  #writePart(id, operation) {
    return BinaryFiles.#writeFile(
      this.#pending,
      BinaryFiles.#partName(id),
      operation,
    );
  }

  #partSize(id) {
    return fsi.binarySize(this.#pending, BinaryFiles.#partName(id));
  }

  async #prepareRecording(state) {
    const actual = await this.#partSize(state.id);
    if ((actual ?? 0) < state.size) {
      throw new Error('Pending recording lost committed bytes');
    }
    if (actual === state.size) return;
    await this.#writePart(state.id, (file) => file.truncate(state.size));
  }

  async #finishPatch(state) {
    if (!state.patch) return;
    const { id, size } = state;
    const { offset, length, digest } = state.patch;
    const name = BinaryFiles.#patchName(id);
    const partSize = await this.#partSize(id);
    const patchSize =
      partSize === size ? await fsi.binarySize(this.#recovery, name) : null;
    if (patchSize !== length) {
      throw new Error('Recording repair data is incomplete');
    }
    const bytes = await binaryReadPiece(this.#recovery, name, 0, length);
    if (binaryHex(await binaryHash(bytes)) !== digest) {
      throw new Error('Recording repair data failed verification');
    }
    await this.#writePart(id, (file) => file.write(bytes, offset));
    delete state.patch;
    await this.#writeState(state);
    await fsi.removeDurable(this.#recovery, name).catch(() => {});
  }

  begin({ id, namespace, manifest = null }) {
    if (!binaryIdValid(id) || !binaryNamespaceValid(namespace)) {
      throw new TypeError('Invalid binary transfer identity');
    }
    const source = manifest === null ? null : binaryManifest(manifest);
    return this.#run(async () => {
      const current = await this.#readState(id);
      if (current) {
        if (
          current.namespace !== namespace ||
          JSON.stringify(current.manifest) !== JSON.stringify(source)
        ) {
          throw new Error('Binary transfer ID already in use');
        }
        await this.#finishPatch(current);
        if (current.seal) await this.#finishSeal(current);
        return binaryProgress(current);
      }
      let pending = 0;
      for await (const name of fsi.entries(this.#pending)) {
        if (BINARY_PENDING_FILE.test(name)) pending++;
        if (pending >= BINARY_MAX_PENDING) {
          throw new Error('Binary transfer limit reached');
        }
      }
      const state = {
        version: BINARY_VERSION,
        id,
        namespace,
        size: source?.size ?? 0,
        manifest: source,
        received: [],
        seal: null,
      };
      await this.#writeState(state);
      return binaryProgress(state);
    });
  }

  append(id, value, { offset } = {}) {
    const bytes = binaryInput(value);
    if (offset !== undefined && !binarySizeValid(offset)) {
      throw new RangeError('Invalid recording offset');
    }
    return this.#run(async () => {
      const state = await this.#requireState(id);
      if (state.manifest || state.seal) {
        throw new Error('Binary transfer is not a recording');
      }
      const position = offset ?? state.size;
      if (position > state.size) {
        throw new RangeError('Recording append has a gap');
      }
      if (bytes.length === 0) return state.size;
      if (position < state.size) {
        if (bytes.length > state.size - position) {
          throw new Error('Recording append overlaps committed bytes');
        }
        const name = BinaryFiles.#partName(id);
        const previous = await binaryReadPiece(
          this.#pending,
          name,
          position,
          bytes.length,
        );
        if (previous.some((byte, index) => byte !== bytes[index])) {
          throw new Error('Recording append conflicts with committed bytes');
        }
        return state.size;
      }
      const size = state.size + bytes.length;
      if (size > BINARY_MAX_SIZE) {
        throw new RangeError('Binary file exceeds size limit');
      }
      const actual = await this.#partSize(id);
      if ((actual ?? 0) < state.size) {
        throw new Error('Pending recording lost committed bytes');
      }
      await this.#writePart(id, async (file) => {
        if (actual > state.size) await file.truncate(state.size);
        await file.write(bytes, state.size);
      });
      state.size = size;
      await this.#writeState(state);
      return state.size;
    });
  }

  patch(id, offset, value, { signal } = {}) {
    const bytes = binaryInput(value);
    if (!binarySizeValid(offset)) throw new RangeError('Invalid repair offset');
    return this.#run(async () => {
      signal?.throwIfAborted();
      const state = await this.#requireState(id);
      if (state.manifest || state.seal) {
        throw new Error('Binary transfer is not a recording');
      }
      const length = bytes.length;
      if (length > state.size - offset) {
        throw new RangeError('Repair exceeds committed recording bytes');
      }
      if (length === 0) return state.size;
      if (this.#pins.has(`pending/${id}`)) {
        throw new Error('Pending binary file is being read');
      }
      await this.#prepareRecording(state);
      const digest = binaryHex(await binaryHash(bytes));
      const name = BinaryFiles.#patchName(id);
      await BinaryFiles.#writeFile(
        this.#recovery,
        name,
        (file) => file.write(bytes, 0),
        { truncate: true },
      );
      if (signal?.aborted) {
        await fsi.removeDurable(this.#recovery, name).catch(() => {});
      }
      signal?.throwIfAborted();
      state.patch = { offset, length, digest };
      await this.#writeState(state);
      await this.#finishPatch(state);
      return state.size;
    });
  }

  writeChunk(id, index, value) {
    const bytes = binaryInput(value);
    return this.#run(async () => {
      const state = await this.#requireState(id);
      const { manifest } = state;
      if (!manifest || state.seal) {
        throw new Error('Binary transfer is not writable');
      }
      if (
        !Number.isSafeInteger(index) ||
        index < 0 ||
        index >= manifest.chunks.length
      ) {
        throw new RangeError('Invalid binary chunk index');
      }
      const length = binaryChunkLength(manifest, index);
      if (
        bytes.length !== length ||
        binaryHex(await binaryHash(bytes)) !== manifest.chunks[index]
      ) {
        throw new Error('Invalid binary chunk bytes');
      }
      const offset = index * manifest.chunkSize;
      const marked = state.received.includes(index);
      if (marked) {
        const size = await this.#partSize(id);
        if (await this.#matchesChunk(state, index, size)) {
          return state.received.length;
        }
      }
      await this.#writePart(id, (file) => file.write(bytes, offset));
      if (!marked) {
        state.received.push(index);
        state.received.sort((a, b) => a - b);
        await this.#writeState(state);
      }
      return state.received.length;
    });
  }

  async #matchesChunk(state, index, size, signal) {
    const { manifest } = state;
    const offset = index * manifest.chunkSize;
    const length = binaryChunkLength(manifest, index);
    if (size === null || offset + length > size) return false;
    const name = BinaryFiles.#partName(state.id);
    const bytes = await binaryReadPiece(
      this.#pending,
      name,
      offset,
      length,
      signal,
    );
    return binaryHex(await binaryHash(bytes)) === manifest.chunks[index];
  }

  resume(id, { signal } = {}) {
    return this.#run(async () => {
      signal?.throwIfAborted();
      const state = await this.#readState(id);
      if (!state) return null;
      await this.#finishPatch(state);
      if (state.seal) {
        await this.#finishSeal(state, signal);
      } else if (!state.manifest) {
        await this.#prepareRecording(state);
      } else {
        const size = await this.#partSize(id);
        const received = [];
        for (const index of state.received) {
          signal?.throwIfAborted();
          if (await this.#matchesChunk(state, index, size, signal)) {
            received.push(index);
          }
        }
        if (received.length !== state.received.length) {
          state.received = received;
          await this.#writeState(state);
        }
      }
      return binaryProgress(state);
    });
  }

  async #location(reference) {
    const { namespace, digest } = reference;
    const scope = binaryHex(
      await binaryHash(new TextEncoder().encode(namespace)),
    );
    const shard = `${digest.slice(0, 2)}/${digest.slice(2, 4)}`;
    const dir = `${this.#path}/blobs/${scope}/${shard}`;
    return { dir, name: `${digest}.bin`, metadata: `${digest}.json` };
  }

  static async #verifyFile(location, reference, signal, manifest = null) {
    const { dir, name } = location;
    const size = await fsi.binarySize(dir, name);
    if (size !== reference.size) {
      throw new Error('Binary file has an unexpected size');
    }
    const result = await binaryFingerprint(
      dir,
      name,
      reference.size,
      signal,
      manifest !== null,
    );
    if (result.digest !== reference.digest) {
      throw new Error('Binary file failed verification');
    }
    if (
      manifest &&
      (manifest.chunkSize !== result.chunkSize ||
        result.chunks.some(
          (digest, index) => digest !== manifest.chunks[index],
        ))
    ) {
      throw new Error('Binary manifest failed verification');
    }
  }

  async #finishSeal(state, signal, verified = false) {
    const { id, namespace, seal: manifest } = state;
    const reference = {
      namespace,
      digest: manifest.digest,
      size: manifest.size,
    };
    const location = await this.#location(reference);
    const { dir, name, metadata } = location;
    const part = BinaryFiles.#partName(id);
    let present = await fsi.binarySize(dir, name);
    const incompleteCopy = present === 0 && reference.size > 0;
    const partSize = incompleteCopy ? await this.#partSize(id) : null;
    if (incompleteCopy && partSize === reference.size) {
      // An interrupted OPFS copy may have created an empty destination entry.
      if (!verified) {
        await BinaryFiles.#verifyFile(
          { dir: this.#pending, name: part },
          reference,
          signal,
          manifest,
        );
      }
      await fsi.removeDurable(dir, name);
      present = null;
      verified = true;
    }
    if (present !== null) {
      await BinaryFiles.#verifyFile(
        location,
        reference,
        signal,
        verified ? null : manifest,
      );
    } else {
      if (!verified) {
        await BinaryFiles.#verifyFile(
          { dir: this.#pending, name: part },
          reference,
          signal,
          manifest,
        );
      }
      const retained = await fsi.sealBinary(this.#pending, part, dir, name, {
        signal,
      });
      if (retained) {
        try {
          await BinaryFiles.#verifyFile(location, reference, signal);
        } catch (error) {
          await fsi.removeDurable(dir, name).catch(() => {});
          throw error;
        }
      }
    }
    await fsi.writeDurable(dir, metadata, JSON.stringify(manifest));
    return { ...reference, manifest };
  }

  seal(id, { signal } = {}) {
    return this.#run(async () => {
      signal?.throwIfAborted();
      const state = await this.#requireState(id);
      if (this.#pins.has(`pending/${id}`)) {
        throw new Error('Pending binary file is being read');
      }
      if (state.seal) return this.#finishSeal(state, signal);
      if (!state.manifest || state.size === 0) {
        await this.#prepareRecording(state);
      } else {
        const allReceived =
          state.received.length === state.manifest.chunks.length;
        const size = allReceived ? await this.#partSize(id) : null;
        if (size !== state.size) {
          throw new Error('Binary transfer is incomplete');
        }
      }
      const part = BinaryFiles.#partName(id);
      const manifest = await binaryFingerprint(
        this.#pending,
        part,
        state.size,
        signal,
        true,
      );
      if (state.manifest && manifest.digest !== state.manifest.digest) {
        throw new Error('Binary transfer failed whole-file verification');
      }
      state.seal = manifest;
      await this.#writeState(state);
      return this.#finishSeal(state, signal, true);
    });
  }

  async #removePending(id) {
    const meta = BinaryFiles.#metaName(id);
    await fsi.removeDurable(this.#pending, BinaryFiles.#partName(id));
    await fsi.removeDurable(this.#recovery, BinaryFiles.#patchName(id));
    await fsi.removeDurable(this.#pending, meta);
  }

  complete(id) {
    return this.#run(async () => {
      const state = await this.#readState(id);
      if (!state) return true;
      if (!state.seal) throw new Error('Binary transfer has not been sealed');
      const reference = {
        namespace: state.namespace,
        digest: state.seal.digest,
        size: state.size,
      };
      const { dir, name, metadata } = await this.#location(reference);
      const size = await fsi.binarySize(dir, name);
      if (size !== reference.size) {
        throw new Error('Sealed binary file is missing');
      }
      const manifest = binaryManifest(
        await binaryReadJson(dir, metadata, BINARY_MANIFEST_LIMIT),
      );
      if (
        manifest.size !== reference.size ||
        manifest.digest !== reference.digest
      ) {
        throw new Error('Sealed binary manifest does not match its reference');
      }
      return this.#removePending(id).then(
        () => true,
        () => false,
      );
    });
  }

  abort(id) {
    return this.#run(async () => {
      if (this.#pins.has(`pending/${id}`)) {
        throw new Error('Pending binary file is being read');
      }
      await this.#removePending(id);
    });
  }

  #pin(key, iterator, signal) {
    signal.throwIfAborted();
    if (this.#iterators.size >= BINARY_MAX_READERS) {
      throw new Error('Binary reader limit reached');
    }
    this.#pins.set(key, (this.#pins.get(key) ?? 0) + 1);
    this.#iterators.add(iterator);
    const cancel = () => iterator.return().catch(() => {});
    signal.addEventListener('abort', cancel, { once: true });
    return () => {
      signal.removeEventListener('abort', cancel);
      this.#iterators.delete(iterator);
      const remaining = this.#pins.get(key) - 1;
      if (remaining === 0) this.#pins.delete(key);
      else this.#pins.set(key, remaining);
    };
  }

  manifest(value) {
    const reference = binaryReference(value);
    return this.#run(async () => {
      const { dir, name, metadata } = await this.#location(reference);
      const size = await fsi.binarySize(dir, name);
      if (size !== reference.size) {
        throw new Error('Sealed binary file is missing');
      }
      const manifest = binaryManifest(
        await binaryReadJson(dir, metadata, BINARY_MANIFEST_LIMIT),
      );
      if (
        manifest.size !== reference.size ||
        manifest.digest !== reference.digest
      ) {
        throw new Error('Sealed binary manifest does not match its reference');
      }
      return manifest;
    });
  }

  #readOptions(options) {
    const closing = this.#readAbort.signal;
    const signal =
      options.signal === undefined
        ? closing
        : AbortSignal.any([closing, options.signal]);
    return { ...options, signal };
  }

  read(value, options = {}) {
    const iterator = this.#read(value, options, () => iterator);
    return iterator;
  }

  async *#read(value, options, iterator) {
    const reference = binaryReference(value);
    const range = binaryRange(reference.size, this.#readOptions(options));
    const location = await this.#location(reference);
    const { dir, name } = location;
    const unpin = await this.#run(async () => {
      const size = await fsi.binarySize(dir, name);
      if (size !== reference.size) {
        throw new Error('Sealed binary file is missing');
      }
      return this.#pin(`${dir}/${name}`, iterator(), range.signal);
    });
    try {
      yield* fsi.readBinary(dir, name, range);
    } finally {
      unpin();
    }
  }

  readPending(id, options = {}) {
    const iterator = this.#readPending(id, options, () => iterator);
    return iterator;
  }

  async *#readPending(id, options, iterator) {
    const { state, range, unpin } = await this.#run(async () => {
      const state = await this.#requireState(id);
      if (state.seal) throw new Error('Pending binary file is sealed');
      const range = binaryRange(state.size, this.#readOptions(options));
      return {
        state,
        range,
        unpin: this.#pin(`pending/${id}`, iterator(), range.signal),
      };
    });
    try {
      const { manifest } = state;
      const { offset, length, signal } = range;
      const name = BinaryFiles.#partName(id);
      const end = offset + length;
      if (!manifest) {
        for (let position = offset; position < end;) {
          const count = Math.min(BINARY_READ_BLOCK, end - position);
          const bytes = await this.#run(() =>
            binaryReadPiece(this.#pending, name, position, count, signal),
          );
          yield bytes;
          position += count;
        }
        return;
      }
      if (length === 0) return;
      const received = new Set(state.received);
      const first = Math.floor(offset / manifest.chunkSize);
      const last = Math.floor((end - 1) / manifest.chunkSize);
      for (let index = first; index <= last; index++) {
        if (!received.has(index)) {
          throw new Error('Pending binary range is not available');
        }
      }
      for (let index = first; index <= last; index++) {
        const start = index * manifest.chunkSize;
        const count = binaryChunkLength(manifest, index);
        const bytes = await this.#run(async () => {
          const piece = await binaryReadPiece(
            this.#pending,
            name,
            start,
            count,
            signal,
          );
          if (binaryHex(await binaryHash(piece)) !== manifest.chunks[index]) {
            throw new Error('Pending binary range failed verification');
          }
          return piece;
        });
        yield bytes.subarray(
          Math.max(0, offset - start),
          Math.min(count, end - start),
        );
      }
    } finally {
      unpin();
    }
  }

  evict(value) {
    const reference = binaryReference(value);
    return this.#run(async () => {
      const { dir, name, metadata } = await this.#location(reference);
      if (this.#pins.has(`${dir}/${name}`)) return false;
      for await (const file of fsi.entries(this.#pending)) {
        const match = BINARY_PENDING_FILE.exec(file);
        if (!match) continue;
        const state = await this.#readState(match[1]);
        if (
          state?.namespace === reference.namespace &&
          state.seal?.digest === reference.digest
        ) {
          return false;
        }
      }
      await fsi.removeDurable(dir, name);
      await fsi.removeDurable(dir, metadata);
      return true;
    });
  }
}

// record-state.js

const RECORD_ID_LIMIT = 128;
const SCOPE_LIMIT = 128;
const PARENT_LIMIT = 16;
const STRATEGIES = new Set(['mutable', 'immutable', 'versioned']);
const DIGEST = /^[a-f0-9]{64}$/;

const isRecordId = (id) =>
  typeof id === 'string' && id.length > 0 && id.length <= RECORD_ID_LIMIT;

const isRevision = (id) => typeof id === 'string' && DIGEST.test(id);

const canonicalize = (value) => {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((key) => [key, canonicalize(value[key])]),
  );
};

const recordRevision = (record) => {
  const { id, entity, scope, strategy, resource, parents, state, deleted } =
    record;
  const content = strategy === 'immutable' ? materialize(state) : state;
  return calculateHash([
    'globalstorage-record-v1',
    id,
    entity,
    scope,
    strategy,
    resource ?? null,
    parents ?? [],
    deleted,
    canonicalize(content),
  ]);
};

const recordProjection = (record) => ({
  id: record.id,
  entity: record.entity,
  scope: record.scope,
  strategy: record.strategy,
  revision: record.revision,
  deleted: record.deleted,
  resource: record.resource ?? null,
  parents: record.parents?.slice() ?? [],
  historyComplete: record.historyComplete ?? true,
  data: record.deleted ? null : structuredClone(materialize(record.state)),
});

const validRecordIdentity = ({ id, entity, scope, strategy }) =>
  isRecordId(id) &&
  isRecordId(entity) &&
  typeof scope === 'string' &&
  scope.length <= SCOPE_LIMIT &&
  STRATEGIES.has(strategy);

const validRevisionLinks = ({ id, resource, parents, strategy }) => {
  if (resource === undefined && parents === undefined) return true;
  if (strategy !== 'immutable' || !isRevision(id) || !isRecordId(resource)) {
    return false;
  }
  if (!Array.isArray(parents) || parents.length > PARENT_LIMIT) return false;
  let previous = '';
  for (const parent of parents) {
    if (!isRevision(parent) || parent === id || parent <= previous) {
      return false;
    }
    previous = parent;
  }
  return true;
};

const validState = (record) => {
  if (record === null || typeof record !== 'object') return false;
  return (
    validRecordIdentity(record) &&
    validRevisionLinks(record) &&
    typeof record.deleted === 'boolean' &&
    (record.historyComplete === undefined ||
      typeof record.historyComplete === 'boolean') &&
    isDelta(record.state) &&
    isRevision(record.revision) &&
    (record.provenance === undefined || isJson(record.provenance, 0))
  );
};

const versionId = (resource, parents, provenance, state) =>
  calculateHash([
    'globalstorage-version-v1',
    resource,
    parents,
    canonicalize(provenance ?? null),
    canonicalize(state),
  ]);

// record-query.js

const MAX_PAGE = 100;
const OPERATORS = new Set(['eq', 'ne', 'lt', 'lte', 'gt', 'gte', 'exists']);

const scalar = (value) =>
  value === null ||
  typeof value === 'boolean' ||
  typeof value === 'string' ||
  Number.isFinite(value);

const pathOf = (field) => {
  if (typeof field !== 'string' || field.length > 128) {
    throw new TypeError('Invalid query field');
  }
  const path = field.split('.');
  if (path.length > 8 || path.some((part) => part === '')) {
    throw new TypeError('Invalid query field path');
  }
  return path;
};

const fieldOf = (data, path) => {
  let result = data;
  for (const key of path) {
    if (
      result === null ||
      typeof result !== 'object' ||
      !Object.hasOwn(result, key)
    ) {
      result = undefined;
      break;
    }
    result = result[key];
  }
  return result;
};

const rank = (value) => {
  if (typeof value === 'boolean') return 0;
  if (typeof value === 'number') return 1;
  if (typeof value === 'string') return 2;
  if (value === null) return 3;
  return 4;
};

const compare = (a, b) => {
  const difference = rank(a) - rank(b);
  if (difference !== 0) return difference;
  if (a === b || rank(a) >= 3) return 0;
  return a < b ? -1 : 1;
};

const matches = (actual, op, value) => {
  if (op === 'exists') return (actual !== undefined) === value;
  if (!scalar(actual)) return false;
  if (op === 'eq') return actual === value;
  if (op === 'ne') return actual !== value;
  if (actual === null || typeof actual !== typeof value) return false;
  if (op === 'lt') return actual < value;
  if (op === 'lte') return actual <= value;
  if (op === 'gt') return actual > value;
  return actual >= value;
};

const compileFilters = (filters) => {
  if (!Array.isArray(filters) || filters.length > 8) {
    throw new TypeError('Invalid query filters');
  }
  return filters.map(({ field, op, value }) => {
    const validValue =
      op === 'exists' ? typeof value === 'boolean' : scalar(value);
    if (!OPERATORS.has(op) || !validValue) {
      throw new TypeError('Invalid filter');
    }
    const path = pathOf(field);
    return (data) => matches(fieldOf(data, path), op, value);
  });
};

const compareRows = (a, b, direction) => {
  const order = compare(a.sort, b.sort);
  if (order !== 0) {
    return rank(a.sort) >= 3 || rank(b.sort) >= 3 ? order : direction * order;
  }
  return compare(a.id, b.id);
};

class RecordQuery {
  #filters;
  #sort;
  #direction;
  #after;
  #rows = [];
  #more = false;
  limit;
  entity;
  scope;
  includeDeleted;

  constructor(options) {
    const { entity, scope, includeDeleted = false, filters = [] } = options;
    const { limit = 50, sort, cursor = null } = options;
    if (entity !== undefined && !isRecordId(entity)) {
      throw new TypeError('Invalid query entity');
    }
    if (
      scope !== undefined &&
      (typeof scope !== 'string' || scope.length > 128)
    ) {
      throw new TypeError('Invalid query scope');
    }
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_PAGE) {
      throw new RangeError('Invalid query page size');
    }
    this.entity = entity;
    this.scope = scope;
    this.limit = limit;
    this.includeDeleted = includeDeleted === true;
    this.#filters = compileFilters(filters);
    if (sort !== undefined && sort.order !== 'asc' && sort.order !== 'desc') {
      throw new TypeError('Invalid query sort order');
    }
    this.#sort = sort === undefined ? null : pathOf(sort.field);
    this.#direction = sort?.order === 'desc' ? -1 : 1;
    if (
      cursor !== null &&
      (!isRecordId(cursor.id) || typeof cursor.missing !== 'boolean')
    ) {
      throw new TypeError('Invalid query cursor');
    }
    if (cursor !== null && !cursor.missing && !scalar(cursor.sort)) {
      throw new TypeError('Invalid query cursor sort value');
    }
    this.#after =
      cursor === null
        ? null
        : {
            id: cursor.id,
            sort: cursor.missing ? undefined : cursor.sort,
          };
  }

  includes(header) {
    return (
      (this.entity === undefined || header.entity === this.entity) &&
      (this.scope === undefined || header.scope === this.scope) &&
      (this.includeDeleted || !header.deleted) &&
      (this.#sort !== null ||
        this.#after === null ||
        this.#after.sort !== undefined ||
        header.id > this.#after.id)
    );
  }

  canSkipBody(header) {
    if (this.#sort !== null || !this.#more) return false;
    return header.id > this.#rows.at(-1).id;
  }

  add(record) {
    if (!this.#filters.every((match) => match(record.data))) return;
    const value =
      this.#sort === null ? undefined : fieldOf(record.data, this.#sort);
    const sort = scalar(value) ? value : undefined;
    const row = { id: record.id, sort, record };
    const direction = this.#direction;
    const after = this.#after;
    if (after !== null && compareRows(row, after, direction) <= 0) return;
    const rows = this.#rows;
    let low = 0;
    let high = rows.length;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      if (compareRows(rows[middle], row, direction) < 0) low = middle + 1;
      else high = middle;
    }
    if (low < this.limit) rows.splice(low, 0, row);
    if (rows.length > this.limit) {
      rows.pop();
      this.#more = true;
    } else if (low === this.limit) {
      this.#more = true;
    }
  }

  result() {
    const last = this.#rows.at(-1);
    const cursor =
      !this.#more || !last
        ? null
        : {
            id: last.id,
            missing: last.sort === undefined,
            sort: last.sort ?? null,
          };
    return { records: this.#rows.map(({ record }) => record), cursor };
  }
}

const isSyncCursor = (cursor) => cursor === '' || isRevision(cursor);

// record-files.js

const FORMAT = 1;
const META = 'meta.json';
const INTENT = 'active.json';
const RECORD_LIMIT = 1024 * 1024;
const INDEX_LIMIT = 8 * RECORD_LIMIT;
const INDEX_CACHE_BUDGET = 8 * RECORD_LIMIT;
const BATCH_LIMIT = 64;
const PENDING_LIMIT = 64;
const STAGE_LIMIT = 64 * RECORD_LIMIT;
const INTENT_LIMIT = 64 * 1024;
const HEX = /^[a-f0-9]{64}$/;
const PARTITION = /^[a-f0-9]{2}$/;
const INDEX_FILE = /^[a-f0-9]{2}\.json$/;
const RECORD_FILE = /^[a-f0-9]{64}\.json$/;
const SEGMENT_FILE = /^recent-(?:[0-9]|1[0-5])\.json$/;
const SEGMENTS = 16;
const SEGMENT_LIMIT = 2 * RECORD_LIMIT;
const SEGMENT_AGE = 10 * 60 * 1000;

const textSize = (text) => new TextEncoder().encode(text).byteLength;
const fileOf = (key) => `${key}.json`;

const encode = (value, limit) => {
  const raw = JSON.stringify(value);
  if (textSize(raw) > limit) throw new RangeError('Storage file is too large');
  return raw;
};

const rawHash = async (value) => (value === null ? null : calculateHash(value));

const recordLocation = (key) => {
  const first = key.slice(0, 2);
  const second = key.slice(2, 4);
  return [`records/${first}/${second}`, fileOf(key)];
};

const compareKeys = (a, b) => {
  if (a.key === b.key) return 0;
  return a.key < b.key ? -1 : 1;
};

const validGeneration = (value) => Number.isSafeInteger(value) && value >= 0;
const validId = (value) =>
  typeof value === 'string' && value.length > 0 && value.length <= 128;

const validHeader = (value) => {
  if (typeof value !== 'object' || value === null) return false;
  const { id, key, entity, scope, generation, deleted, revision, sync } = value;
  return (
    validId(id) &&
    typeof key === 'string' &&
    HEX.test(key) &&
    validId(entity) &&
    typeof scope === 'string' &&
    scope.length <= 128 &&
    validGeneration(generation) &&
    generation > 0 &&
    typeof deleted === 'boolean' &&
    typeof sync === 'boolean' &&
    typeof revision === 'string' &&
    HEX.test(revision)
  );
};

const headerOf = ({
  id,
  key,
  entity,
  scope,
  generation,
  deleted,
  revision,
  sync,
}) => ({ id, key, entity, scope, generation, deleted, revision, sync });

const validMeta = (meta) => {
  if (!meta || meta.format !== FORMAT || !validId(meta.id)) return false;
  const { generation, clock, indexes, segments, pending } = meta;
  if (!validGeneration(generation) || !validGeneration(clock)) return false;
  if (typeof indexes !== 'object' || indexes === null) return false;
  if (Array.isArray(indexes)) return false;
  if (!Array.isArray(pending) || pending.length > PENDING_LIMIT) return false;
  if (!pending.every((id) => typeof id === 'string' && HEX.test(id))) {
    return false;
  }
  if (
    !Number.isSafeInteger(segments) ||
    segments < 0 ||
    segments > generation + 1
  ) {
    return false;
  }
  return Object.entries(indexes).every(
    ([shard, hash]) => PARTITION.test(shard) && HEX.test(hash),
  );
};

const fileLimit = (dir, name) => {
  if (dir === '' && name === META) return INTENT_LIMIT;
  if (dir === 'indexes' && INDEX_FILE.test(name)) return INDEX_LIMIT;
  if (dir === 'sync' && SEGMENT_FILE.test(name)) return SEGMENT_LIMIT;
  if (RECORD_FILE.test(name) && dir === recordLocation(name.slice(0, 64))[0]) {
    return RECORD_LIMIT;
  }
  throw new Error('Invalid recovery target');
};

const validHash = (hash) =>
  hash === null || (typeof hash === 'string' && HEX.test(hash));

const segmentFile = (generation, slots) => `recent-${generation % slots}.json`;

const recentLimits = (options) => {
  const {
    segments = SEGMENTS,
    segmentBytes = SEGMENT_LIMIT,
    ageMs = SEGMENT_AGE,
  } = options ?? {};
  if (
    !validGeneration(segments) ||
    segments > SEGMENTS ||
    !validGeneration(segmentBytes) ||
    segmentBytes > SEGMENT_LIMIT ||
    !validGeneration(ageMs) ||
    ageMs > 24 * 60 * 60 * 1000
  ) {
    throw new RangeError('Invalid recent state cache limits');
  }
  return { segments, segmentBytes, ageMs };
};

class RecordFiles {
  #path;
  #meta = null;
  #release = null;
  #opening = null;
  #queue = Promise.resolve();
  #queued = 0;
  #closed = false;
  #failure = null;
  #indexCache = new Map();
  #indexCacheBytes = 0;
  #recent;

  constructor(path, recent) {
    if (typeof path !== 'string' || path === '') {
      throw new TypeError('A record storage path is required');
    }
    this.#path = path;
    this.#recent = recentLimits(recent);
  }

  get meta() {
    const { id, generation, clock, pending } = this.#meta;
    return { id, generation, clock, pending: pending.slice() };
  }

  get error() {
    return this.#failure;
  }

  open() {
    if (this.#closed) throw new Error('Record files are closed');
    this.#opening ??= this.#load();
    return this.#opening;
  }

  async #load() {
    this.#release = await fsi.acquireWriter(this.#path);
    try {
      await this.#recover();
      let raw = await this.#read('', META, INTENT_LIMIT);
      if (raw === null) {
        const legacy = await this.#read('log', '0.json', RECORD_LIMIT);
        if (legacy !== null) throw new Error('Unsupported replica log format');
        const entries = fsi.entries(this.#dir('records'));
        const first = await entries.next();
        await entries.return();
        if (!first.done) throw new Error('Missing record metadata');
        const meta = {
          format: FORMAT,
          id: generateUUID(),
          generation: 0,
          clock: 0,
          indexes: {},
          segments: 0,
          pending: [],
        };
        raw = encode(meta, INTENT_LIMIT);
        await this.#write('', META, raw);
      }
      const meta = JSON.parse(raw);
      if (!validMeta(meta)) throw new Error('Unsupported record metadata');
      this.#meta = meta;
      return this;
    } catch (error) {
      await this.#release();
      this.#release = null;
      throw error;
    }
  }

  async close() {
    this.#closed = true;
    await this.#opening?.catch(() => {});
    await this.#queue;
    this.#indexCache.clear();
    this.#indexCacheBytes = 0;
    const release = this.#release;
    this.#release = null;
    await release?.();
  }

  #run(action) {
    if (this.#closed) {
      return Promise.reject(new Error('Record files are closed'));
    }
    if (this.#queued >= 128) {
      return Promise.reject(new Error('Record file queue is full'));
    }
    const opening = this.open();
    this.#queued++;
    const result = this.#queue.then(async () => {
      try {
        await opening;
        if (this.#failure) throw this.#failure;
        return await action();
      } finally {
        this.#queued--;
      }
    });
    this.#queue = result.catch(() => {});
    return result;
  }

  get(id) {
    if (!validId(id)) throw new TypeError('Invalid record ID');
    return this.#run(async () => {
      const key = await calculateHash(id);
      const { record } = await this.#readRecord(key);
      if (record !== null && record.id !== id) {
        throw new Error('Record ID collision');
      }
      if (record !== null && record.generation > this.#meta.generation) {
        throw new Error('Record generation exceeds committed state');
      }
      return record;
    });
  }

  headers(after = '', limit = 100) {
    if (after !== '' && !HEX.test(after)) throw new TypeError('Invalid cursor');
    if (!Number.isInteger(limit) || limit < 1 || limit > 1000) {
      throw new RangeError('Invalid header page size');
    }
    return this.#run(async () => {
      const headers = [];
      for (const shard of Object.keys(this.#meta.indexes).sort()) {
        if (shard < after.slice(0, 2)) continue;
        const { entries } = await this.#readIndex(shard);
        for (const entry of entries) {
          if (entry.key <= after) continue;
          headers.push(entry);
          if (headers.length === limit) return headers;
        }
      }
      return headers;
    });
  }

  recent(generation, end) {
    if (!validGeneration(generation) || !validGeneration(end)) {
      throw new TypeError('Invalid sync position');
    }
    return this.#run(async () => {
      const meta = this.#meta;
      if (generation > end || end > meta.generation) return null;
      if (generation === end) return [];
      const next = generation + 1;
      const { segments, segmentBytes, ageMs } = this.#recent;
      if (
        !segments ||
        !ageMs ||
        next < meta.segments ||
        next <= meta.generation - segments
      ) {
        return null;
      }
      const limit = SEGMENT_LIMIT;
      const raw = await this.#read('sync', segmentFile(next, segments), limit);
      if (raw === null || textSize(raw) > segmentBytes) return null;
      try {
        const cached = JSON.parse(raw);
        if (cached.generation !== next || Date.now() - cached.created > ageMs) {
          return null;
        }
        return Array.isArray(cached.records) ? cached.records : null;
      } catch {
        return null;
      }
    });
  }

  commit(records, clock, deltas, { signal, confirm } = {}) {
    if (!Array.isArray(records) || records.length > BATCH_LIMIT) {
      throw new RangeError('Invalid record batch size');
    }
    if (!validGeneration(clock)) throw new TypeError('Invalid replica clock');
    const input = structuredClone(records);
    const recent = structuredClone(deltas);
    return this.#run(() => this.#commit(input, clock, recent, signal, confirm));
  }

  async #commit(records, clock, deltas, signal, confirm) {
    signal?.throwIfAborted();
    if (records.length === 0) return [];
    const generation = this.#meta.generation + 1;
    if (!validGeneration(generation)) {
      throw new RangeError('Generation overflow');
    }
    const indexes = { ...this.#meta.indexes };
    const pending = new Set(this.#meta.pending);
    const shards = new Map();
    const replacements = [];
    const written = [];
    const seen = new Set();
    let bytes = 0;

    const addReplacement = async (dir, name, before, after) => {
      bytes += textSize(after);
      if (bytes > STAGE_LIMIT) {
        throw new RangeError('Record batch is too large');
      }
      const previous = await rawHash(before);
      const next = await rawHash(after);
      replacements.push({ dir, name, previous, next, after });
    };

    for (const input of records) {
      if (!input?.record || !validId(input.record.id)) {
        throw new TypeError('Invalid record ID');
      }
      const key = await calculateHash(input.record.id);
      if (seen.has(key)) throw new TypeError('Duplicate record in batch');
      seen.add(key);
      const { record, raw } = await this.#readRecord(key);
      if (record !== null && record.id !== input.record.id) {
        throw new Error('Record ID collision');
      }
      if ((record?.generation ?? 0) !== input.expectedGeneration) {
        throw new Error('Record generation changed');
      }
      const next = { ...input.record, format: FORMAT, key, generation };
      if (!validHeader(next)) throw new TypeError('Invalid record header');
      if (next.resource !== undefined) {
        if (next.historyComplete) pending.delete(next.id);
        else pending.add(next.id);
      }
      const [dir, name] = recordLocation(key);
      await addReplacement(dir, name, raw, encode(next, RECORD_LIMIT));
      written.push(next);

      const shard = key.slice(0, 2);
      if (!shards.has(shard)) {
        const { raw, entries } = await this.#readIndex(shard);
        const headers = new Map(entries.map((header) => [header.key, header]));
        shards.set(shard, { raw, headers });
      }
      shards.get(shard).headers.set(key, headerOf(next));
    }

    if (pending.size > PENDING_LIMIT) {
      throw new RangeError('Too many unresolved revisions');
    }
    for (const [shard, { raw, headers }] of shards) {
      const entries = [...headers.values()].sort(compareKeys);
      const next = encode(entries, INDEX_LIMIT);
      await addReplacement('indexes', fileOf(shard), raw, next);
      indexes[shard] = replacements.at(-1).next;
    }

    const meta = { ...this.#meta, generation, indexes, pending: [...pending] };
    meta.clock = Math.max(clock, meta.clock);
    const segment = JSON.stringify({
      generation,
      created: Date.now(),
      records: deltas,
    });
    const { segments, segmentBytes, ageMs } = this.#recent;
    const usable =
      segments &&
      ageMs &&
      deltas.length <= 32 &&
      textSize(segment) <= segmentBytes;
    if (usable) {
      const name = segmentFile(generation, segments);
      const raw = await this.#read('sync', name, SEGMENT_LIMIT);
      await addReplacement('sync', name, raw, segment);
    } else {
      meta.segments = generation + 1;
    }
    await addReplacement(
      '',
      META,
      encode(this.#meta, INTENT_LIMIT),
      encode(meta, INTENT_LIMIT),
    );
    await this.#replace(replacements, signal, confirm);
    this.#meta = meta;
    return written;
  }

  async #readRecord(key) {
    const [dir, name] = recordLocation(key);
    const raw = await this.#read(dir, name, RECORD_LIMIT);
    if (raw === null) return { record: null, raw };
    const record = JSON.parse(raw);
    if (
      !validHeader(record) ||
      record.format !== FORMAT ||
      record.key !== key ||
      (record.receiveOnly !== undefined &&
        (record.receiveOnly !== true || record.sync))
    ) {
      throw new Error(`Corrupt record ${key}`);
    }
    const actualKey = await calculateHash(record.id);
    if (actualKey !== key) throw new Error(`Corrupt record ${key}`);
    return { record, raw };
  }

  async #readIndex(shard) {
    const expected = this.#meta.indexes[shard];
    if (expected === undefined) return { raw: null, entries: [] };
    const cached = this.#indexCache.get(shard);
    this.#indexCache.delete(shard);
    if (cached?.digest === expected) {
      this.#indexCache.set(shard, cached);
      return cached;
    }
    if (cached) this.#indexCacheBytes -= cached.bytes;
    let raw = await this.#read('indexes', fileOf(shard), INDEX_LIMIT);
    const hash = await rawHash(raw);
    if (hash !== expected) raw = await this.#rebuild(shard);
    const entries = JSON.parse(raw);
    const bytes = raw.length * 4 + entries.length * 192;
    const index = { digest: expected, raw, entries, bytes };
    if (bytes > INDEX_CACHE_BUDGET) return index;
    while (this.#indexCacheBytes + bytes > INDEX_CACHE_BUDGET) {
      const [key, oldest] = this.#indexCache.entries().next().value;
      this.#indexCache.delete(key);
      this.#indexCacheBytes -= oldest.bytes;
    }
    this.#indexCache.set(shard, index);
    this.#indexCacheBytes += bytes;
    return index;
  }

  async #rebuild(shard) {
    const prefix = `records/${shard}`;
    const entries = [];
    for await (const part of fsi.entries(this.#dir(prefix))) {
      if (!PARTITION.test(part)) continue;
      for await (const name of fsi.entries(this.#dir(`${prefix}/${part}`))) {
        if (!RECORD_FILE.test(name) || !name.startsWith(shard + part)) continue;
        const { record } = await this.#readRecord(name.slice(0, -5));
        if (record === null) {
          throw new Error('Record vanished during index repair');
        }
        entries.push(headerOf(record));
      }
    }
    entries.sort(compareKeys);
    const raw = encode(entries, INDEX_LIMIT);
    const hash = await rawHash(raw);
    if (hash !== this.#meta.indexes[shard]) {
      throw new Error(`Records do not match committed index ${shard}`);
    }
    await this.#write('indexes', fileOf(shard), raw);
    return raw;
  }

  async #replace(replacements, signal, confirm) {
    await this.#cleanStages();
    const files = [];
    for (const [
      i,
      { dir, name, previous, next, after },
    ] of replacements.entries()) {
      signal?.throwIfAborted();
      await this.#write('recovery', fileOf(i), after);
      files.push({ dir, name, previous, next });
    }
    const confirmed = await confirm?.();
    if (confirmed === false) {
      throw new Error('Mutation was not authorized');
    }
    signal?.throwIfAborted();
    try {
      await this.#write('recovery', INTENT, encode(files, INTENT_LIMIT));
      await this.#finish(files);
    } catch (error) {
      this.#failure = error;
      throw error;
    }
  }

  async #recover() {
    const intent = await this.#read('recovery', INTENT, INTENT_LIMIT);
    if (intent === null) {
      await this.#cleanStages();
      return;
    }
    const files = JSON.parse(intent);
    if (
      !Array.isArray(files) ||
      files.length < 2 ||
      files.length > 2 * BATCH_LIMIT + 2
    ) {
      throw new Error('Invalid committed recovery intent');
    }
    const { dir, name } = files.at(-1) ?? {};
    if (dir !== '' || name !== META) {
      throw new Error('Incomplete recovery intent');
    }
    await this.#finish(files);
    await this.#cleanStages();
  }

  async #finish(files) {
    const targets = new Set();
    for (const [i, entry] of files.entries()) {
      const { dir, name, previous, next } = entry;
      const limit = fileLimit(dir, name);
      const target = `${dir}/${name}`;
      if (
        targets.has(target) ||
        !validHash(previous) ||
        !validHash(next) ||
        next === null
      ) {
        throw new Error('Invalid committed recovery target');
      }
      targets.add(target);
      const raw = await this.#read('recovery', fileOf(i), limit);
      const staged = await rawHash(raw);
      if (staged !== next) {
        throw new Error('Corrupt recovery stage');
      }
      const current = await rawHash(await this.#read(dir, name, limit));
      if (current !== next && current !== previous) {
        throw new Error('Recovery target differs from committed intent');
      }
    }
    for (const [i, { dir, name, next }] of files.entries()) {
      const limit = fileLimit(dir, name);
      const raw = await this.#read('recovery', fileOf(i), limit);
      const current = await rawHash(await this.#read(dir, name, limit));
      if (current !== next) {
        await this.#write(dir, name, raw);
      }
    }
    await fsi.removeDurable(this.#dir('recovery'), INTENT);
  }

  async #cleanStages() {
    const dir = this.#dir('recovery');
    for await (const name of fsi.entries(dir)) {
      if (/^\d{1,3}\.json$/.test(name)) await fsi.removeDurable(dir, name);
    }
  }

  #dir(dir) {
    return dir === '' ? this.#path : `${this.#path}/${dir}`;
  }

  async #read(dir, name, limit) {
    const raw = await fsi.readDurable(this.#dir(dir), name, limit);
    return raw === '' ? null : raw;
  }

  #write(dir, name, text) {
    return fsi.writeDurable(this.#dir(dir), name, text);
  }
}

// replica.js

const EMPTY_STATE = Object.freeze({});
const readAll = () => true;
const HEAD_STAMP = { time: 0, replica: 'globalstorage-heads' };
const SYNC_PAGE = 32;
const MAX_FUTURE_CLOCK = 24 * 60 * 60 * 1000;
const SYNC_BYTES = 2 * 1024 * 1024;
const syncEncoder = new TextEncoder();

const syncSize = (value) => {
  const raw = JSON.stringify(value);
  if (raw === undefined) throw new TypeError('Invalid sync representation');
  return syncEncoder.encode(raw).byteLength;
};

const sameIdentity = (left, right) =>
  left.id === right.id &&
  left.entity === right.entity &&
  left.scope === right.scope &&
  left.strategy === right.strategy;

const acceptsIncoming = (record) =>
  record.sync || record.evicted || record.receiveOnly;

const wireRecord = (record) => {
  const { id, entity, scope, strategy, revision, state, deleted } = record;
  const wire = { id, entity, scope, strategy, revision, state, deleted };
  if (record.resource !== undefined) wire.resource = record.resource;
  if (record.parents !== undefined) wire.parents = record.parents;
  if (record.provenance !== undefined) wire.provenance = record.provenance;
  return wire;
};

const deltaPage = (records, position, horizon, isCurrent) => ({
  records,
  cursor: { position, horizon, key: '', mode: 'recent' },
  more: position < horizon,
  isCurrent,
});

const validateFields = (fields) => {
  if (!fields || Array.isArray(fields) || !isJson(fields, 0)) {
    throw new TypeError('Record fields must be JSON values');
  }
  if (typeof fields !== 'object') throw new TypeError('Invalid record fields');
};

class Replica extends Emitter {
  #files;
  #binary;
  #schema;
  #validate;
  #cache = new Map();
  #cacheGeneration = 0;
  #cacheSize;
  #loadPolicy;
  #opening = null;
  #clock = 0;
  #queue = Promise.resolve();
  #queued = 0;
  #closed = false;

  constructor(options) {
    super();
    const {
      path,
      strategy = () => 'mutable',
      validate = () => true,
      cacheSize = 64,
      loading = 'lazy',
      recent,
    } = options ?? {};
    if (!Number.isInteger(cacheSize) || cacheSize < 0 || cacheSize > 256) {
      throw new RangeError('Invalid record cache size');
    }
    if (loading !== 'lazy' && loading !== 'eager') {
      throw new TypeError('Invalid loading policy');
    }
    this.#files = new RecordFiles(path, recent);
    this.#binary = new BinaryFiles(path, {
      ready: () => this.#opening ?? this.open(),
    });
    this.#schema = strategy;
    this.#validate = validate;
    this.#cacheSize = cacheSize;
    this.#loadPolicy = loading;
  }

  get id() {
    return this.#files.meta.id;
  }

  get position() {
    return this.#files.meta.generation;
  }

  get clock() {
    return this.#files.meta.clock;
  }

  open() {
    if (this.#closed) throw new Error('Replica is closed');
    this.#opening ??= this.#load();
    return this.#opening;
  }

  async #load() {
    await this.#files.open();
    this.#clock = this.#files.meta.clock;
    try {
      if (this.#loadPolicy === 'eager' && this.#cacheSize > 0) {
        const headers = await this.#files.headers('', this.#cacheSize);
        for (const { id } of headers) await this.#fetch(id);
      }
    } catch (error) {
      await this.#files.close();
      throw error;
    }
    return this;
  }

  async close() {
    this.#closed = true;
    await this.#opening?.catch(() => {});
    await this.#queue;
    await this.#binary.close();
    this.#cache.clear();
    await this.#files.close();
  }

  save() {
    return this.#queue;
  }

  async get(id) {
    const record = await this.read(id);
    return record?.data ?? null;
  }

  async state(id) {
    await this.open();
    const record = await this.#fetch(id);
    return record ? structuredClone(record.state) : null;
  }

  async read(id) {
    await this.open();
    const record = await this.#fetch(id);
    return record && !record.evicted ? recordProjection(record) : null;
  }

  async query(options = {}, authorize = readAll) {
    await this.open();
    const query = new RecordQuery(options);
    // A caller-supplied predicate may examine all eligible records.
    const local = authorize === readAll;
    let key = '';
    for (;;) {
      const headers = await this.#files.headers(key, 256);
      if (headers.length === 0) break;
      for (const header of headers) {
        if (!query.includes(header)) continue;
        if (local && query.canSkipBody(header)) continue;
        const record = await this.#fetch(header.id);
        if (!record || record.evicted || !query.includes(record)) continue;
        const view = recordProjection(record);
        if (await authorize(view)) query.add(view);
      }
      key = headers.at(-1).key;
    }
    return query.result();
  }

  assign(entity, id, fields, options = {}) {
    return this.#one({ ...options, op: 'assign', entity, id, fields });
  }

  increment(entity, id, path, amount = 1, options = {}) {
    return this.#one({ ...options, op: 'increment', entity, id, path, amount });
  }

  async #one(command) {
    const changes = await this.mutate([command]);
    return changes.find(({ id }) => id === command.id) ?? null;
  }

  beginBinary(options) {
    return this.#binary.begin(options);
  }

  appendBinary(transfer, bytes, options) {
    return this.#binary.append(transfer, bytes, options);
  }

  patchBinary(transfer, offset, bytes, options) {
    return this.#binary.patch(transfer, offset, bytes, options);
  }

  writeBinaryChunk(transfer, index, bytes) {
    return this.#binary.writeChunk(transfer, index, bytes);
  }

  resumeBinary(transfer, options) {
    return this.#binary.resume(transfer, options);
  }

  sealBinary(transfer, options) {
    return this.#binary.seal(transfer, options);
  }

  abortBinary(transfer) {
    return this.#binary.abort(transfer);
  }

  readPendingBinary(transfer, options) {
    return this.#binary.readPending(transfer, options);
  }

  async publishBinary(transfer, command, { signal, confirm } = {}) {
    await this.open();
    const input = structuredClone(command);
    const { id } = input;
    const current = await this.#fetch(id);
    if (current?.lastTransfer === transfer) {
      await this.#binary.complete(transfer);
      return recordProjection(current);
    }
    const { namespace, digest, size } = await this.#binary.seal(transfer, {
      signal,
    });
    return this.#run(async () => {
      signal?.throwIfAborted();
      const latest = await this.#fetch(id);
      if (latest?.lastTransfer === transfer) return recordProjection(latest);
      const drafts = new Map();
      const op =
        this.#schema(input.entity) === 'versioned' ? 'revise' : 'assign';
      const fields = { ...input.fields, binary: { namespace, digest, size } };
      await this.#local({ ...input, op, fields }, drafts);
      drafts.get(id).record.lastTransfer = transfer;
      const results = await this.#commit(drafts, '', { signal, confirm });
      await this.#binary.complete(transfer);
      return results.find((record) => record.id === id);
    });
  }

  async *readBinary(id, options, authorize) {
    const reference = await this.#binaryReference(id, authorize);
    yield* this.#binary.read(reference, options);
  }

  linkBinary(source, command, authorize) {
    if (typeof authorize !== 'function') {
      throw new TypeError('Binary links require source authorization');
    }
    const input = structuredClone(command);
    return this.#run(async () => {
      const record = await this.#fetch(source);
      const view = record && !record.evicted ? recordProjection(record) : null;
      const binary = view?.data?.binary;
      const allowed = binary ? await authorize(view) : false;
      if (!allowed) {
        throw new Error('Binary resource is unavailable');
      }
      await this.#binary.manifest(binary);
      const drafts = new Map();
      await this.#local(
        {
          ...input,
          op: 'assign',
          fields: { ...input.fields, binary },
        },
        drafts,
      );
      const [linked] = await this.#commit(drafts, '');
      return linked;
    });
  }

  async binaryManifest(id, authorize) {
    const reference = await this.#binaryReference(id, authorize);
    return this.#binary.manifest(reference);
  }

  async #binaryReference(id, authorize) {
    const view = await this.read(id);
    const reference = view?.data?.binary;
    const available = reference && typeof authorize === 'function';
    const allowed = available ? await authorize(view) : false;
    if (!allowed) {
      throw new Error('Binary resource is unavailable');
    }
    return reference;
  }

  evictUnreferencedBinary(reference) {
    const { namespace, digest, size } = reference;
    return this.#run(async () => {
      let cursor = '';
      for (;;) {
        const headers = await this.#files.headers(cursor, 256);
        if (headers.length === 0) break;
        for (const { id } of headers) {
          const record = await this.#fetch(id);
          if (record?.deleted) continue;
          const binary = record?.state?.binary?.$lww?.value;
          if (binary?.namespace === namespace && binary?.digest === digest) {
            return false;
          }
        }
        cursor = headers.at(-1).key;
      }
      return this.#binary.evict({ namespace, digest, size });
    });
  }

  mutate(commands, policy) {
    if (!Array.isArray(commands) || commands.length > BATCH_LIMIT) {
      throw new RangeError('Invalid mutation batch size');
    }
    const input = structuredClone(commands);
    return this.#run(async () => {
      const drafts = new Map();
      for (const command of input) await this.#local(command, drafts);
      return this.#commit(drafts, '', policy);
    });
  }

  #run(action) {
    if (this.#queued >= 128) {
      return Promise.reject(new Error('Replica mutation queue is full'));
    }
    const opening = this.open();
    this.#queued++;
    const pending = this.#queue.then(async () => {
      try {
        await opening;
        return await action();
      } finally {
        this.#queued--;
      }
    });
    this.#queue = pending.catch(() => {});
    return pending;
  }

  async #fetch(id) {
    if (this.#files.error) throw this.#files.error;
    const before = this.position;
    if (this.#cacheGeneration !== before) {
      this.#cache.clear();
      this.#cacheGeneration = before;
    }
    if (this.#cache.has(id)) {
      const value = this.#cache.get(id);
      this.#remember(id, value);
      return value;
    }
    const record = await this.#files.get(id);
    if (record) {
      const revision = validState(record) ? await recordRevision(record) : null;
      if (revision === null || revision !== record.revision) {
        throw new Error(`Corrupt materialized record ${id}`);
      }
    }
    if (this.position === before) this.#remember(id, record);
    return record;
  }

  #remember(id, record) {
    this.#cache.delete(id);
    if (record === null || this.#cacheSize === 0) return;
    this.#cache.set(id, record);
    if (this.#cache.size > this.#cacheSize) {
      this.#cache.delete(this.#cache.keys().next().value);
    }
  }

  async #current(id, drafts) {
    return drafts.has(id) ? drafts.get(id).record : this.#fetch(id);
  }

  #stamp() {
    const time = Math.max(Date.now(), this.#clock + 1);
    if (!Number.isSafeInteger(time)) {
      throw new RangeError('Replica clock overflow');
    }
    this.#clock = time;
    return { time, replica: this.id };
  }

  async #local(command, drafts) {
    const { id, op, entity, scope = '', expectedRevision } = command;
    const current = await this.#current(id, drafts);
    const strategy = this.#schema(entity);
    const identity = { id, entity, scope, strategy };
    if (
      !validRecordIdentity(identity) ||
      (current && !sameIdentity(identity, current))
    ) {
      throw new TypeError('Record identity does not match the schema');
    }
    if (
      expectedRevision !== undefined &&
      expectedRevision !== (current?.revision ?? null)
    ) {
      throw new Error('Record revision changed');
    }

    const { sync = current?.sync ?? false, provenance } = command;
    if (typeof sync !== 'boolean') {
      throw new TypeError('Invalid sync eligibility');
    }
    const deleted = op === 'delete';
    if (current?.deleted) throw new Error('Record has been deleted');
    if (current?.resource !== undefined && op !== 'policy') {
      throw new Error('Individual history revisions cannot be rewritten');
    }
    const replacing = op === 'reset-state';
    const evicting = op === 'evict-state';
    if ((deleted || op === 'policy' || replacing || evicting) && !current) {
      throw new Error('Record does not exist');
    }

    const record = {
      ...identity,
      sync,
      deleted,
      state: current?.state ?? EMPTY_STATE,
    };
    if (provenance !== undefined) {
      record.provenance = provenance;
    } else if (current?.provenance !== undefined) {
      record.provenance = current.provenance;
    }
    if (current?.resource !== undefined) {
      record.resource = current.resource;
      record.parents = current.parents;
      record.historyComplete = current.historyComplete;
    }
    if (current?.lastTransfer !== undefined) {
      record.lastTransfer = current.lastTransfer;
    }

    if (op === 'revise') {
      await this.#revise(command, current, record, drafts);
      return;
    }
    if (replacing || evicting) {
      if (strategy !== 'mutable' || sync) {
        throw new Error('A rebuilt record must start as local mutable state');
      }
      record.state = EMPTY_STATE;
      delete record.provenance;
      if (evicting) {
        record.evicted = true;
        delete record.lastTransfer;
      }
    } else if (op !== 'delete' && op !== 'policy') {
      if (strategy === 'versioned') {
        throw new Error('Use a revision for versioned records');
      }
      const data = this.#changeOf(command, record);
      record.state = canonicalize(merge(record.state, data));
    }
    record.revision = await recordRevision(record);
    if (
      strategy === 'immutable' &&
      current &&
      !deleted &&
      record.revision !== current.revision
    ) {
      throw new Error('Immutable record already has different content');
    }
    await this.#stage(record, current, drafts);
  }

  #changeOf(command, record) {
    if (command.op === 'assign') {
      validateFields(command.fields);
      return assign(canonicalize(command.fields), this.#stamp());
    }
    if (command.op === 'join' && isDelta(command.delta)) {
      return canonicalize(command.delta);
    }
    if (command.op === 'increment') {
      const { path, amount } = command;
      if (!Array.isArray(path) || path.length === 0 || path.length > 32) {
        throw new TypeError('Invalid counter path');
      }
      if (!path.every(isRecordId) || !Number.isSafeInteger(amount)) {
        throw new TypeError('Invalid counter increment');
      }
      return increment(record.state, path, amount, this.id);
    }
    throw new TypeError('Invalid record mutation');
  }

  async #revise(command, current, record, drafts) {
    if (record.strategy !== 'versioned') {
      throw new Error('Record is not versioned');
    }
    const heads = current?.state.heads?.$lww.value ?? [];
    const { fields, parents = heads } = command;
    validateFields(fields);
    if (!Array.isArray(parents) || parents.length > PARENT_LIMIT) {
      throw new TypeError('Invalid version predecessors');
    }
    if (
      (current && parents.length === 0) ||
      (!current && parents.length !== 0)
    ) {
      throw new Error('Revision predecessors do not match resource history');
    }
    if (
      new Set(parents).size !== parents.length ||
      !parents.every(isRevision)
    ) {
      throw new TypeError('Invalid version predecessors');
    }
    for (const parent of parents) {
      const previous = await this.#current(parent, drafts);
      if (!previous || previous.resource !== record.id || previous.deleted) {
        throw new Error('Revision predecessor does not belong to the resource');
      }
    }

    const stamp = this.#stamp();
    const state = assign(canonicalize(fields), stamp);
    const ordered = parents.slice().sort();
    const id = await versionId(record.id, ordered, record.provenance, state);
    const { entity, scope, sync, provenance } = record;
    const version = {
      id,
      entity,
      scope,
      state,
      sync,
      strategy: 'immutable',
      resource: record.id,
      parents: ordered,
      historyComplete: true,
      deleted: false,
    };
    if (provenance !== undefined) version.provenance = provenance;
    version.revision = await recordRevision(version);
    await this.#stage(version, await this.#current(id, drafts), drafts);

    const next = heads
      .filter((head) => !parents.includes(head))
      .concat(id)
      .sort();
    record.state = assign({ heads: next }, HEAD_STAMP);
    record.revision = await recordRevision(record);
    await this.#stage(record, current, drafts);
  }

  async #stage(record, previous, drafts) {
    if (!validState(record)) throw new TypeError('Invalid record state');
    const valid = await this.#validate(structuredClone(wireRecord(record)));
    if (!valid) {
      throw new TypeError('Record failed application validation');
    }
    const time = latestTime(record.state);
    if (!Number.isSafeInteger(time)) {
      throw new RangeError('Invalid record clock');
    }
    this.#clock = Math.max(time, this.#clock);
    const earlier = drafts.get(record.id);
    const expectedGeneration =
      earlier?.expectedGeneration ?? previous?.generation ?? 0;
    drafts.set(record.id, { record, expectedGeneration });
  }

  async #commit(drafts, origin, policy) {
    if (drafts.size === 0) return [];
    const writes = [...drafts.values()];
    const recent = writes
      .map(({ record }) => record)
      .filter(({ sync }) => sync)
      .map(wireRecord);
    const written = await this.#files.commit(
      writes,
      this.#clock,
      recent,
      policy,
    );
    this.#cache.clear();
    this.#cacheGeneration = this.position;
    for (const record of written) this.#remember(record.id, record);
    const changes = written.map(recordProjection);
    const event = {
      changes: structuredClone(changes),
      position: this.position,
      origin,
    };
    report(this.emit('change', event), this);
    return changes;
  }

  async exchange(cursor, policy) {
    await this.open();
    if (!policy || typeof policy.authorize !== 'function') {
      throw new Error('An outbound selection policy is required');
    }
    const generation = this.position;
    const isCurrent = () =>
      this.position === generation && !policy.signal?.aborted;
    const {
      mode = 'recent',
      key = '',
      position = 0,
      horizon = this.position,
    } = cursor ?? {};
    if (
      (mode !== 'recent' && mode !== 'state') ||
      !isSyncCursor(key) ||
      !Number.isSafeInteger(position) ||
      position < 0 ||
      !Number.isSafeInteger(horizon) ||
      horizon < position ||
      horizon > this.position
    ) {
      throw new TypeError('Invalid exchange cursor');
    }

    if (mode === 'recent' && position > 0) {
      const recent = await this.#files.recent(position, horizon);
      if (recent !== null) {
        const records = [];
        let bytes = 2;
        for (const cached of recent) {
          const record = await this.#fetch(cached.id);
          if (record?.revision !== cached.revision) continue;
          const encoded = await this.#outbound(record, policy);
          if (encoded === null) continue;
          bytes += syncSize(encoded) + 1;
          if (bytes > SYNC_BYTES) break;
          records.push(encoded);
        }
        if (bytes <= SYNC_BYTES) {
          const positionAfter = Math.min(position + 1, horizon);
          return deltaPage(records, positionAfter, horizon, isCurrent);
        }
      }
    }

    const headers = await this.#files.headers(
      mode === 'recent' ? '' : key,
      SYNC_PAGE,
    );
    const records = [];
    let bytes = 2;
    let last = key;
    let more = headers.length === SYNC_PAGE;
    for (const header of headers) {
      const record = header.sync ? await this.#fetch(header.id) : null;
      const encoded = record ? await this.#outbound(record, policy) : null;
      if (encoded !== null) {
        const size = syncSize(encoded) + 1;
        if (size + 2 > SYNC_BYTES) {
          throw new RangeError('Encoded record exceeds sync page size');
        }
        if (bytes + size > SYNC_BYTES) {
          more = true;
          break;
        }
        records.push(encoded);
        bytes += size;
      }
      last = header.key;
    }
    const next = more
      ? { position, horizon, key: last, mode: 'state' }
      : { position: horizon, horizon, key: '', mode: 'recent' };
    return { records, cursor: next, more, isCurrent };
  }

  async #outbound(record, policy) {
    if (policy.signal?.aborted) throw policy.signal.reason;
    const eligible = await this.#canExchange(record);
    if (!eligible) return null;
    const source = wireRecord(record);
    const allowed = await policy.authorize(structuredClone(source));
    if (!allowed) return null;
    const encoded = policy.encode
      ? await policy.encode(structuredClone(source))
      : source;
    const current = await this.#fetch(record.id);
    if (current?.generation !== record.generation) return null;
    const stillEligible = await this.#canExchange(current);
    if (!stillEligible) return null;
    if (policy.signal?.aborted) throw policy.signal.reason;
    const stillAllowed = await policy.authorize(
      structuredClone(wireRecord(current)),
    );
    if (!stillAllowed) return null;
    return structuredClone(encoded);
  }

  async #canExchange(record) {
    if (!record?.sync) return false;
    if (record.strategy === 'versioned') return record.deleted;
    if (record.resource === undefined) return true;
    if (!record.historyComplete) return false;
    const owner = await this.#fetch(record.resource);
    return owner?.sync === true;
  }

  async observable(changes, policy) {
    for (const { id } of changes) {
      policy.signal?.throwIfAborted();
      const record = await this.#fetch(id);
      const eligible = await this.#canExchange(record);
      if (!eligible) continue;
      const allowed = await policy.authorize(
        structuredClone(wireRecord(record)),
      );
      if (allowed) return true;
    }
    return false;
  }

  receive(envelopes, policy) {
    if (!Array.isArray(envelopes) || envelopes.length > SYNC_PAGE) {
      throw new RangeError('Invalid incoming record batch size');
    }
    if (syncSize(envelopes) > SYNC_BYTES) {
      throw new RangeError('Incoming records exceed sync page size');
    }
    if (!policy || typeof policy.authorize !== 'function') {
      throw new Error('An inbound authorization policy is required');
    }
    const input = structuredClone(envelopes);
    return this.#run(async () => {
      const drafts = new Map();
      const pending = new Set(this.#files.meta.pending);
      for (const envelope of input) {
        if (policy.signal?.aborted) throw policy.signal.reason;
        const decoded = policy.decode
          ? await policy.decode(envelope)
          : envelope;
        if (!validState(decoded)) {
          throw new TypeError('Invalid incoming record');
        }
        const record = wireRecord(decoded);
        if (latestTime(record.state) > Date.now() + MAX_FUTURE_CLOCK) {
          throw new Error('Incoming record clock is too far in the future');
        }
        const expected = await recordRevision(record);
        if (record.revision !== expected) {
          throw new Error('Invalid record revision');
        }
        const current = await this.#current(record.id, drafts);
        const previous =
          current && !current.evicted
            ? structuredClone(wireRecord(current))
            : null;
        const decision = await policy.authorize(
          structuredClone(record),
          previous,
        );
        if (!decision?.accept) throw new Error('Incoming record was denied');
        if (
          current &&
          (!sameIdentity(current, record) || !acceptsIncoming(current))
        ) {
          throw new Error('Incoming record conflicts with local policy');
        }
        const resource = record.resource;
        const strategy = this.#schema(record.entity);
        const mode = resource === undefined ? record.strategy : 'versioned';
        if (mode !== strategy) {
          throw new Error('Incoming record strategy does not match schema');
        }
        record.sync =
          current && !current.evicted ? current.sync : decision.sync === true;
        if (!record.sync) record.receiveOnly = true;
        if (resource !== undefined) {
          await this.#receiveVersion(record, current, drafts, pending);
          continue;
        }
        if (strategy === 'versioned' && !record.deleted) continue;
        const next = await Replica.#joinIncoming(
          record,
          current?.evicted ? null : current,
        );
        if (next.revision === current?.revision) continue;
        await this.#stage(next, current, drafts);
      }
      await this.#resolveVersions(pending, drafts);
      if (policy.signal?.aborted) throw policy.signal.reason;
      await policy.confirm?.();
      return this.#commit(drafts, policy.origin ?? '', policy);
    });
  }

  async #receiveVersion(record, current, drafts, pending) {
    const { resource, parents, provenance, state, id, entity, scope } = record;
    const expected = await versionId(resource, parents, provenance, state);
    if (id !== expected || record.deleted) {
      throw new Error('Invalid history revision');
    }
    const root = await this.#current(resource, drafts);
    if (
      root &&
      (!acceptsIncoming(root) ||
        root.entity !== entity ||
        root.scope !== scope ||
        root.strategy !== 'versioned')
    ) {
      throw new Error('History revision conflicts with its resource');
    }
    if (current) return;
    record.historyComplete = false;
    await this.#stage(record, current, drafts);
    pending.add(id);
  }

  async #resolveVersions(pending, drafts) {
    let advanced = true;
    while (advanced) {
      advanced = false;
      for (const id of pending) {
        const version = await this.#current(id, drafts);
        if (!version || version.resource === undefined) {
          throw new Error('Missing unresolved revision');
        }
        const previous = await this.#current(version.resource, drafts);
        const needed =
          Number(!drafts.has(id)) + Number(!drafts.has(version.resource));
        if (drafts.size + needed > BATCH_LIMIT) continue;
        const parentsKnown = await this.#parentsKnown(version, drafts);
        if (!parentsKnown) continue;
        const heads = previous?.state.heads?.$lww.value ?? [];
        const next = heads.filter((head) => !version.parents.includes(head));
        next.push(id);
        next.sort();
        const root = {
          id: version.resource,
          entity: version.entity,
          scope: version.scope,
          strategy: 'versioned',
          sync: previous?.sync ?? version.sync,
          deleted: previous?.deleted ?? false,
          state: assign({ heads: next }, HEAD_STAMP),
        };
        const receiveOnly = previous
          ? previous.receiveOnly
          : version.receiveOnly;
        if (!root.sync && receiveOnly) {
          root.receiveOnly = true;
        }
        if (previous?.provenance !== undefined) {
          root.provenance = previous.provenance;
        }
        root.revision = await recordRevision(root);
        await this.#stage(root, previous, drafts);
        await this.#stage(
          { ...version, historyComplete: true },
          version,
          drafts,
        );
        pending.delete(id);
        advanced = true;
      }
    }
  }

  async #parentsKnown(version, drafts) {
    for (const id of version.parents) {
      const parent = await this.#current(id, drafts);
      if (!parent || !parent.historyComplete) return false;
      if (
        parent.resource !== version.resource ||
        parent.entity !== version.entity ||
        parent.scope !== version.scope ||
        parent.deleted
      ) {
        throw new Error('History predecessor does not share the resource');
      }
    }
    return true;
  }

  static async #joinIncoming(record, current) {
    if (!current) return record;
    if (record.strategy === 'immutable') {
      const content = await recordRevision({ ...record, deleted: false });
      const previous = await recordRevision({ ...current, deleted: false });
      if (content !== previous) {
        throw new Error('Conflicting immutable payload');
      }
      return current.deleted ? { ...current } : record;
    }
    const state = canonicalize(
      merge(current.state, canonicalize(record.state)),
    );
    const next = {
      ...record,
      state,
      deleted: current.deleted || record.deleted,
    };
    next.revision = await recordRevision(next);
    return next;
  }
}

// sync.js

const activeUplinks = new WeakMap();
const MAX_SUBSCRIBERS = 512;
const MAX_EXCHANGE = 32;
const MAX_SCAN_PAGES = 8;
const ACCESS_DENIED = 403;
const MAX_CONFLICT_RETRIES = 3;

class SyncError extends Error {
  constructor(message, code) {
    super(message);
    this.code = code;
  }
}

class SelectionChanged extends SyncError {
  constructor() {
    super('Uplink selection changed', 409);
  }
}

const boundedVersion = (version) =>
  typeof version === 'string' && version.length > 0 && version.length <= 128;

class SyncService {
  #replica;
  #unit;
  #access;
  #clients = new Map();
  #listener;
  #closed = false;
  api;

  constructor(replica, options) {
    const { unit = 'sync', access } = options ?? {};
    if (typeof access !== 'function') {
      throw new TypeError('Sync requires authenticated connection access');
    }
    this.#replica = replica;
    this.#unit = unit;
    this.#access = access;
    this.#listener = (event) => this.#announce(event);
    replica.on('change', this.#listener);
    this.api = {
      subscribe: (args, context) => this.#subscribe(context),
      pull: (args, context) => this.#pull(args, context),
      push: (args, context) => this.#push(args, context),
    };
  }

  #link(context) {
    const client = context?.client;
    if (this.#closed || !client || typeof client.on !== 'function') {
      throw new SyncError('Sync connection is unavailable', ACCESS_DENIED);
    }
    const known = this.#clients.get(client);
    if (known) return known;
    if (this.#clients.size >= MAX_SUBSCRIBERS) {
      throw new SyncError('Too many sync connections', 503);
    }
    const abort = new AbortController();
    const link = {
      client,
      abort,
      context,
      close: () => this.#disconnect(client),
      version: '',
      cursor: null,
      token: '',
      subscribed: false,
      busy: false,
      notifying: false,
    };
    this.#clients.set(client, link);
    client.on('close', link.close);
    return link;
  }

  #disconnect(client) {
    const link = this.#clients.get(client);
    if (!link) return;
    this.#clients.delete(client);
    client.off?.('close', link.close);
    link.abort.abort();
  }

  async #policy(link, direction) {
    const access = await this.#access(link.context);
    const policy = access?.[direction];
    if (!boundedVersion(access?.version) || !policy || !policy.authorize) {
      throw new SyncError('Sync access denied', ACCESS_DENIED);
    }
    link.abort.signal.throwIfAborted();
    return {
      ...policy,
      selection: access.version,
      signal: policy.signal
        ? AbortSignal.any([policy.signal, link.abort.signal])
        : link.abort.signal,
    };
  }

  async #subscribe(context) {
    const link = this.#link(context);
    const policy = await this.#policy(link, 'outbound');
    await this.#replica.open();
    policy.signal.throwIfAborted();
    link.subscribed = true;
    return { source: this.#replica.id };
  }

  async #pull(args, context) {
    const link = this.#link(context);
    if (link.busy) throw new SyncError('Sync request already in progress', 409);
    link.busy = true;
    try {
      const policy = await this.#policy(link, 'outbound');
      const replica = await this.#replica.open();
      const same =
        args?.source === replica.id &&
        args?.cursor === link.token &&
        policy.selection === link.version;
      let cursor = same ? link.cursor : null;
      if (cursor?.mode === 'recent' && cursor.position === cursor.horizon) {
        cursor = { position: cursor.position };
      }
      let page = await replica.exchange(cursor, policy);
      for (
        let i = 1;
        page.records.length === 0 && page.more && i < MAX_SCAN_PAGES;
        i++
      ) {
        page = await replica.exchange(page.cursor, policy);
      }
      await this.#confirmPolicy(link, 'outbound', policy);
      if (!page.isCurrent()) throw new SyncError('Sync state changed', 409);
      link.cursor = page.cursor;
      link.version = policy.selection;
      link.token = generateUUID();
      return {
        source: replica.id,
        cursor: link.token,
        records: page.records,
        more: page.more,
      };
    } finally {
      link.busy = false;
    }
  }

  async #confirmPolicy(link, direction, policy) {
    const latest = await this.#policy(link, direction);
    policy.signal.throwIfAborted();
    latest.signal.throwIfAborted();
    if (latest.selection !== policy.selection) {
      throw new SyncError('Sync selection changed', 409);
    }
  }

  async #push(args, context) {
    const link = this.#link(context);
    if (link.busy) throw new SyncError('Sync request already in progress', 409);
    if (!Array.isArray(args?.records) || args.records.length > MAX_EXCHANGE) {
      throw new SyncError('Invalid incoming records', 400);
    }
    link.busy = true;
    try {
      const policy = await this.#policy(link, 'inbound');
      const origin = policy.origin ?? '';
      const applied = await this.#replica.receive(args.records, {
        ...policy,
        origin,
        confirm: () => this.#confirmPolicy(link, 'inbound', policy),
      });
      return { accepted: true, applied: applied.length };
    } finally {
      link.busy = false;
    }
  }

  #announce(event) {
    for (const link of this.#clients.values()) {
      if (!link.subscribed || link.notifying) continue;
      link.notifying = true;
      const notify = this.#notify(link, event.changes).finally(() => {
        link.notifying = false;
      });
      notify.catch(() => {});
    }
  }

  async #notify(link, changes) {
    const policy = await this.#policy(link, 'outbound');
    const visible = await this.#replica.observable(changes, policy);
    if (!visible) return;
    await this.#confirmPolicy(link, 'outbound', policy);
    await link.client.emit(`${this.#unit}/changed`, null);
  }

  close() {
    if (this.#closed) return;
    this.#closed = true;
    this.#replica.off('change', this.#listener);
    for (const client of this.#clients.keys()) this.#disconnect(client);
  }
}

class Uplink extends Emitter {
  #replica;
  #metacom;
  #options;
  #controller = null;
  #api = null;
  #syncing = null;
  #requested = false;
  #periodic = null;
  #inbound = null;
  #outbound = null;
  #opening = () => this.#connected();
  #closing = () => this.#disconnected();
  #changed = () => this.#request();
  #local = async ({ origin, changes }) => {
    if (origin === this.#options.name) return;
    const eligible = await this.#replica.observable(changes, {
      authorize: () => true,
    });
    if (eligible) this.#request();
  };

  constructor(replica, metacom, options) {
    super();
    this.#replica = replica;
    this.#configure(metacom, options);
  }

  #configure(metacom, options) {
    const {
      unit = 'sync',
      name = 'uplink',
      access,
      endpoint,
      parent = null,
    } = options ?? {};
    if (
      typeof access !== 'function' ||
      typeof endpoint !== 'string' ||
      !endpoint
    ) {
      throw new TypeError(
        'Uplink requires access policy and a verified endpoint',
      );
    }
    this.#metacom = metacom;
    this.#options = { unit, name, access, endpoint, parent };
  }

  get link() {
    const { endpoint, parent } = this.#options;
    return { endpoint, parent };
  }

  start() {
    const active = activeUplinks.get(this.#replica);
    if (active === this) return;
    if (active) throw new Error('An uplink is already active');
    activeUplinks.set(this.#replica, this);
    this.#replica.on('change', this.#local);
    this.#metacom.on('open', this.#opening);
    this.#metacom.on('close', this.#closing);
    if (this.#metacom.active) this.#connected();
  }

  stop() {
    if (activeUplinks.get(this.#replica) !== this) return;
    this.#disconnected();
    this.#replica.off('change', this.#local);
    this.#metacom.off('open', this.#opening);
    this.#metacom.off('close', this.#closing);
    activeUplinks.delete(this.#replica);
  }

  async switch(metacom, options, approve) {
    const decision =
      typeof approve === 'function' && approve(options?.endpoint);
    const approved = await decision;
    if (!approved) {
      throw new Error('Uplink switch was not approved');
    }
    if (typeof options?.access !== 'function' || !options.endpoint) {
      throw new TypeError(
        'The new uplink has no verified endpoint or access policy',
      );
    }
    this.stop();
    this.#configure(metacom, options);
    this.start();
  }

  #connected() {
    if (this.#controller) return;
    this.#controller = new AbortController();
    this.#periodic = setInterval(this.#changed, 15_000);
    this.#periodic.unref?.();
    this.#request();
  }

  #disconnected() {
    this.#controller?.abort();
    this.#controller = null;
    clearInterval(this.#periodic);
    this.#periodic = null;
    this.#api?.off?.('changed', this.#changed);
    this.#api = null;
    this.#inbound = null;
    this.#outbound = null;
    this.#requested = false;
  }

  #request() {
    if (this.#controller) report(this.sync(), this);
  }

  sync() {
    if (!this.#controller) return Promise.resolve(false);
    this.#requested = true;
    this.#syncing ??= this.#cycle().finally(() => {
      this.#syncing = null;
      if (this.#requested && this.#controller) this.#request();
    });
    return this.#syncing;
  }

  async #cycle() {
    const controller = this.#controller;
    const { signal } = controller;
    let retries = MAX_CONFLICT_RETRIES;
    try {
      do {
        this.#requested = false;
        const api = await this.#load(signal);
        const access = await this.#options.access();
        if (
          !boundedVersion(access?.version) ||
          !access.inbound ||
          !access.outbound
        ) {
          throw new SyncError('Uplink access denied', ACCESS_DENIED);
        }
        const signalFor = (policy) =>
          policy.signal ? AbortSignal.any([signal, policy.signal]) : signal;
        const inbound = {
          ...access.inbound,
          origin: this.#options.name,
          signal: signalFor(access.inbound),
          confirm: () => this.#confirm(access.version, signal),
        };
        const outbound = {
          ...access.outbound,
          signal: signalFor(access.outbound),
        };
        try {
          await this.#pull(api, inbound, access.version);
          await this.#push(api, outbound, access.version);
        } catch (error) {
          if (signal.aborted) return false;
          const outdated =
            inbound.signal.aborted ||
            outbound.signal.aborted ||
            error instanceof SelectionChanged;
          if (!outdated) {
            if (error?.code !== 409 || retries === 0) throw error;
            retries--;
          }
          this.#requested = true;
        }
      } while (this.#requested && !signal.aborted);
      return !signal.aborted;
    } catch (error) {
      if (signal.aborted) return false;
      throw error;
    }
  }

  async #load(signal) {
    if (this.#api) return this.#api;
    await this.#replica.open();
    signal.throwIfAborted();
    const { unit } = this.#options;
    if (!this.#metacom.api[unit]?.pull) await this.#metacom.load(unit);
    signal.throwIfAborted();
    const api = this.#metacom.api[unit];
    if (!api) throw new Error(`Unit ${unit} is not available`);
    await api.subscribe();
    signal.throwIfAborted();
    this.#api = api;
    api.on('changed', this.#changed);
    return api;
  }

  async #confirm(version, signal) {
    const access = await this.#options.access();
    signal.throwIfAborted();
    if (access?.version !== version) {
      throw new SelectionChanged();
    }
  }

  async #pull(api, policy, version) {
    const previous = this.#inbound?.local === version ? this.#inbound : null;
    let next = previous;
    for (;;) {
      const result = await api.pull({
        source: next?.source,
        cursor: next?.cursor,
      });
      policy.signal.throwIfAborted();
      if (
        !boundedVersion(result?.source) ||
        !boundedVersion(result?.cursor) ||
        !Array.isArray(result.records) ||
        result.records.length > MAX_EXCHANGE
      ) {
        throw new SyncError('Invalid uplink reply', 502);
      }
      await this.#replica.receive(result.records, policy);
      next = { source: result.source, cursor: result.cursor, local: version };
      this.#inbound = next;
      if (result.more !== true) return;
    }
  }

  async #push(api, policy, version) {
    let cursor =
      this.#outbound?.local === version ? this.#outbound.cursor : null;
    if (cursor?.mode === 'recent' && cursor.position === cursor.horizon) {
      cursor = { position: cursor.position };
    }
    for (;;) {
      const result = await this.#replica.exchange(cursor, policy);
      await this.#confirm(version, policy.signal);
      if (!result.isCurrent()) throw new SyncError('Sync state changed', 409);
      if (result.records.length > 0) {
        const answer = await api.push({ records: result.records });
        policy.signal.throwIfAborted();
        if (answer?.accepted !== true) {
          throw new SyncError('Uplink rejected batch', 502);
        }
      }
      cursor = result.cursor;
      this.#outbound = { cursor, local: version };
      if (!result.more) return;
    }
  }
}

// chain.js

const BLOCKCHAIN = '.blockchain.json';

class Blockchain {
  path = undefined;
  tailHash = null;

  constructor(basePath) {
    this.path = basePath;
    return this.#init();
  }

  async #init() {
    const raw = await fsi.read(this.path, BLOCKCHAIN);
    if (raw === null) await this.#append('0', {});
    else this.tailHash = JSON.parse(raw).tailHash;
    return this;
  }

  async writeChain() {
    const chain = { tailHash: this.tailHash };
    await fsi.write(this.path, BLOCKCHAIN, JSON.stringify(chain));
  }

  addBlock(data) {
    return this.#append(this.tailHash, data);
  }

  async #append(prev, data) {
    const block = { prev, timestamp: Date.now(), data };
    const hash = await this.writeBlock(block);
    this.tailHash = hash;
    await this.writeChain();
    return hash;
  }

  async writeBlock(block) {
    const hash = await calculateHash(block);
    await fsi.write(this.path, `${hash}.json`, JSON.stringify(block));
    return hash;
  }

  async readBlock(hash) {
    const raw = await fsi.read(this.path, `${hash}.json`);
    if (raw === null) throw new Error(`Block not found: ${hash}`);
    return JSON.parse(raw);
  }

  async validate({ last, from } = {}) {
    let currentHash = from || this.tailHash;
    if (!currentHash) return false;
    let count = 0;
    while (currentHash) {
      const block = await this.readBlock(currentHash);
      const expectedHash = await calculateHash(block);
      if (currentHash !== expectedHash) return false;
      count++;
      if (last && count >= last) break;
      if (block.prev === '0') break;
      currentHash = block.prev;
    }
    return true;
  }
}

// storage.js

const fieldType = (def) => {
  if (typeof def === 'string') return def.startsWith('?') ? def.slice(1) : def;
  return def?.type ?? def?.one ?? def?.many;
};

const pairsOf = (record) => {
  const hasEntries = typeof record.entries === 'function';
  if (hasEntries) return Array.from(record.entries());
  const names = Object.keys(record);
  const pairs = new Array(names.length).fill(null);
  for (let i = 0; i < names.length; i++) {
    const name = names[i];
    pairs[i] = [name, record[name]];
  }
  return pairs;
};

const matchesFields = (data, fields) => {
  const keys = Object.keys(fields);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    if (data[key] !== fields[key]) return false;
  }
  return true;
};

const referenceNames = (entity, names) => {
  const fields = pairsOf(entity.fields ?? entity);
  const refs = [];
  for (let i = 0; i < fields.length; i++) {
    const pair = fields[i];
    const key = pair[0];
    const def = pair[1];
    if (names.has(fieldType(def))) refs.push(key);
  }
  return refs;
};

class Reference {
  #id = undefined;
  #storage = null;

  constructor(id, storage) {
    this.#id = id;
    this.#storage = storage;
  }

  async record() {
    return this.#storage.record(this.#id);
  }
}

class Record extends Emitter {
  #id = undefined;
  #storage = null;
  #data = null;
  #changes = {};

  constructor(id, storage) {
    super();
    this.#id = id;
    this.#storage = storage;
    return this.#load();
  }

  async #load() {
    const rawData = await this.#storage.get(this.#id);
    if (rawData) {
      this.#data = JSON.parse(JSON.stringify(rawData));
      this.#convertToReferences(this.#data);
      this.#defineProperties();
    }
    return this;
  }

  #convertToReferences(data) {
    const toReference = (value) => {
      if (typeof value !== 'string') return value;
      return new Reference(value, this.#storage);
    };
    const keys = this.#storage.referenceFields(data.$type);
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i];
      const value = data[key];
      if (Array.isArray(value)) data[key] = value.map(toReference);
      else data[key] = toReference(value);
    }
  }

  get id() {
    return this.#id;
  }

  #defineProperties() {
    const keys = Object.keys(this.#data);
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i];
      if (key === 'id' || Object.hasOwn(this, key)) continue;
      Object.defineProperty(this, key, {
        get() {
          return this.#data?.[key];
        },
        set(newValue) {
          const oldValue = this.#data?.[key];
          if (oldValue === newValue) return;
          this.#data[key] = newValue;
          this.#changes[key] = newValue;
          const delta = { [key]: newValue };
          this.emit('update', { data: this.#data, delta });
        },
        enumerable: true,
        configurable: true,
      });
    }
  }

  async data() {
    return this.#data;
  }

  delta() {
    return { ...this.#changes };
  }

  async save() {
    if (Object.keys(this.#changes).length === 0) return;
    await this.#storage.update(this.#id, this.delta());
    this.#changes = {};
  }

  async delete() {
    await this.#storage.delete(this.#id);
    this.#data = null;
    this.#changes = {};
  }
}

class Collection {
  #storage = null;
  #name = undefined;

  constructor(storage, name) {
    this.#storage = storage;
    this.#name = name;
  }

  get name() {
    return this.#name;
  }

  async insert(data) {
    const id = generateUUID();
    const record = { ...data, $type: this.#name };
    await this.#storage.saveData(id, record);
    return this.#storage.record(id);
  }

  async get(id) {
    return this.#storage.get(id);
  }

  async delete(id) {
    return this.#storage.delete(id);
  }

  async update(id, delta) {
    return this.#storage.update(id, delta);
  }

  async record(id) {
    return this.#storage.record(id);
  }
}

class Storage {
  static Collection = Collection;
  static Record = Record;

  #path = 'gs';
  #dataDir = 'gs/data';
  #keys = null;
  #chain = null;
  #records = new Map();
  #cache = new Map();
  #schema = null;
  #references = new Map();

  constructor(options = {}) {
    const path = options.path || options.name || 'gs';
    this.#path = path;
    this.#dataDir = `${path}/data`;
    this.#schema = options.schema || null;
    return this.#init();
  }

  async #init() {
    this.#keys = await loadKeys(`${this.#path}/keys`);
    this.#chain = await new Blockchain(`${this.#path}/blockchain`);
    this.#initCollections();
    return this;
  }

  #initCollections() {
    const entities = this.#schema?.entities;
    if (!entities) return;
    const pairs = pairsOf(entities);
    const names = new Set();
    for (let i = 0; i < pairs.length; i++) names.add(pairs[i][0]);
    for (let i = 0; i < pairs.length; i++) {
      const name = pairs[i][0];
      const entity = pairs[i][1];
      this[name] = new Collection(this, name);
      const refs = referenceNames(entity, names);
      this.#references.set(name, refs);
    }
  }

  referenceFields(type) {
    return this.#references.get(type) ?? [];
  }

  get schema() {
    return this.#schema;
  }

  async #commit(id, data, delta) {
    await this.saveData(id, data);
    this.#records.get(id)?.emit('update', { data, delta });
  }

  async #getExisting(id) {
    const data = await this.get(id);
    if (!data) throw new Error(`Record ${id} not found`);
    return data;
  }

  async saveData(id, data, options = {}) {
    const { encrypted = false } = options;
    const record = encrypted ? await encrypt(data, this.#keys.publicKey) : data;
    const timestamp = Date.now();

    const hash = await calculateHash(record);
    const blockHash = await this.#chain.addBlock({ id, hash });

    const entry = { data: record, encrypted, timestamp, block: blockHash };
    await fsi.write(this.#dataDir, `${id}.json`, JSON.stringify(entry));
    this.#cache.set(id, data);
  }

  async loadData(id) {
    if (this.#cache.has(id)) return this.#cache.get(id);
    const raw = await fsi.read(this.#dataDir, `${id}.json`);
    if (raw === null) {
      this.#cache.set(id, null);
      return null;
    }
    const { data, encrypted, block } = JSON.parse(raw);
    const isValid = await this.#verify(id, data, block);
    if (!isValid) throw new Error(`Storage record ${id} is invalid`);
    const { privateKey } = this.#keys;
    const decrypted = encrypted ? await decrypt(data, privateKey) : data;
    this.#cache.set(id, decrypted);
    return decrypted;
  }

  async validate(options = {}) {
    return this.#chain.validate(options);
  }

  async #verify(id, data, blockHash) {
    try {
      const block = await this.#chain.readBlock(blockHash);
      const expectedHash = await calculateHash(data);
      return block.data.hash === expectedHash && block.data.id === id;
    } catch {
      return false;
    }
  }

  async insert(data) {
    const id = generateUUID();
    await this.saveData(id, data);
    return id;
  }

  async has(id) {
    return fsi.exists(this.#dataDir, `${id}.json`);
  }

  hasRecord(id) {
    return this.#cache.has(id) || this.#records.has(id);
  }

  async get(id) {
    return this.loadData(id);
  }

  async set(id, data) {
    const oldData = await this.get(id);
    if (oldData) await this.#commit(id, data, diff(oldData, data));
    else await this.saveData(id, data);
  }

  async delete(id) {
    await fsi.remove(this.#dataDir, `${id}.json`);
    this.#records.delete(id);
    this.#cache.delete(id);
  }

  async update(id, delta) {
    const data = await this.#getExisting(id);
    await this.#commit(id, { ...data, ...delta }, delta);
  }

  async swap(id, changes, prev) {
    const data = await this.#getExisting(id);
    if (!matchesFields(data, prev)) return false;
    await this.#commit(id, { ...data, ...changes }, changes);
    return true;
  }

  async record(id) {
    if (!this.#records.has(id)) {
      const record = await new Record(id, this);
      this.#records.set(id, record);
    }
    return this.#records.get(id);
  }

  get chain() {
    return this.#chain;
  }
}

const open = (options) => new Storage(options);

export {
  emitError,
  follow,
  settle,
  report,
  diff,
  merge,
  apply,
  materialize,
  latestTime,
  assign,
  increment,
  isDelta,
  isJson,
  DataReader,
  SmartContract,
  openSyncBinary,
  validateRange,
  validateWrite,
  attachBinaryWriter,
  openRemoteBinary,
  serveBinaryWriter,
  setBinaryWriterRequest,
  fsi,
  memoizeLast,
  loadKeyPair,
  calculateHash,
  generateKeys,
  encrypt,
  decrypt,
  loadKeys,
  BinaryFiles,
  PARENT_LIMIT,
  canonicalize,
  isRecordId,
  isRevision,
  recordProjection,
  recordRevision,
  validRecordIdentity,
  validState,
  versionId,
  RecordQuery,
  isSyncCursor,
  RecordFiles,
  BATCH_LIMIT,
  RECORD_LIMIT,
  Replica,
  SyncError,
  SyncService,
  Uplink,
  Blockchain,
  Storage,
  open,
};
