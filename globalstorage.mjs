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

// fsi-browser.js

const MAX_TEXT_BYTES = 16 * 1024 * 1024;
const MAX_WRITE_BYTES = 4 * 1024 * 1024;
const DIRECTORY_CACHE_SIZE = 64;
const COPY_MARKERS = '.globalstorage-copy';
const directories = new Map();
const replacements = new Set();
const sealing = new Set();

const ifMissing = (error, value) => {
  if (error.name === 'NotFoundError') return value;
  throw error;
};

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
};

const storageDir = async (dir, create = false) => {
  const parts = pathParts(dir);
  let parent = await navigator.storage.getDirectory();
  let path = '';
  for (const part of parts) {
    path += `/${part}`;
    const previous = directories.get(path);
    if (previous) {
      parent = previous;
      directories.delete(path);
    } else {
      parent = await parent
        .getDirectoryHandle(part, { create })
        .catch((error) => ifMissing(error, null));
      if (!parent) return null;
    }
    directories.set(path, parent);
    if (directories.size > DIRECTORY_CACHE_SIZE) {
      directories.delete(directories.keys().next().value);
    }
  }
  return parent;
};

const storageKey = (dir, name) => `/${pathParts(dir).join('/')}/${name}`;

const openFile = (directory, name) =>
  directory.getFileHandle(name).catch((error) => ifMissing(error, null));

const storageFile = async (dir, name) => {
  const directory = await storageDir(dir);
  return directory ? openFile(directory, name) : null;
};

const writeText = async (handle, content, signal) => {
  const writable = await handle.createWritable();
  try {
    await writable.write(content);
    signal?.throwIfAborted();
    await writable.close();
  } catch (error) {
    await writable.abort(error).catch(() => {});
    throw error;
  }
};

const exists = async (dir, name) => {
  fileName(name);
  const file = await storageFile(dir, name);
  return file !== null;
};

const removeEntry = (directory, name) =>
  directory.removeEntry(name).catch((error) => ifMissing(error));

const entries = async function* (dir) {
  const directory = await storageDir(dir);
  if (!directory) return;
  for await (const name of directory.keys()) {
    if (name !== COPY_MARKERS) yield name;
  }
};

const readDurable = async (dir, name, maxBytes = MAX_TEXT_BYTES) => {
  fileName(name);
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

const moveFile = async (source, ...destination) => {
  if (typeof source.move !== 'function') return false;
  try {
    await source.move(...destination);
    return true;
  } catch (error) {
    if (error.name !== 'NotSupportedError') throw error;
    return false;
  }
};

const writeDurable = async (dir, name, content, signal) => {
  fileName(name);
  if (typeof content !== 'string') throw new TypeError('Expected storage text');
  const key = storageKey(dir, name);
  if (replacements.has(key)) {
    throw new Error('Storage replacement in progress');
  }
  replacements.add(key);
  try {
    const directory = await storageDir(dir, true);
    const existing = await openFile(directory, name);
    let handle = existing;
    if (!handle) handle = await directory.getFileHandle(name, { create: true });
    try {
      // Closing the writable publishes its contents atomically. An interrupted
      // first write can leave an empty entry that recovery treats as absent.
      await writeText(handle, content, signal);
    } catch (error) {
      if (!existing) await removeEntry(directory, name).catch(() => {});
      throw error;
    }
  } finally {
    replacements.delete(key);
  }
};

const removeDurable = async (dir, name) => {
  fileName(name);
  const directory = await storageDir(dir);
  if (directory) await removeEntry(directory, name);
};

const acquireWriter = async (dir) => {
  const name = `globalstorage:/${pathParts(dir).join('/')}`;
  const locks = navigator.locks;
  if (!locks) throw new Error('Web Locks are required for storage ownership');
  const ready = Promise.withResolvers();
  const done = Promise.withResolvers();
  const wait = new AbortController();
  const timeout = setTimeout(() => {
    wait.abort(new Error('Storage already has a writer'));
  }, 15_000);
  try {
    const lease = locks.request(
      name,
      { mode: 'exclusive', signal: wait.signal },
      () => {
        ready.resolve();
        return done.promise;
      },
    );
    lease.catch(ready.reject);
    await ready.promise;
    return () => {
      done.resolve();
      return lease;
    };
  } finally {
    clearTimeout(timeout);
  }
};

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

const openAccess = (handle) => {
  if (typeof handle.createSyncAccessHandle !== 'function') {
    throw new Error('Binary storage requires OPFS in a dedicated worker');
  }
  return handle.createSyncAccessHandle();
};

const readExact = (access, bytes, offset) => {
  let read = 0;
  while (read < bytes.length) {
    const count = access.read(bytes.subarray(read), { at: offset + read });
    if (count === 0) throw new Error('Unexpected end of file');
    read += count;
  }
};

const writeExact = (access, bytes, offset) => {
  let written = 0;
  while (written < bytes.length) {
    const count = access.write(bytes.subarray(written), {
      at: offset + written,
    });
    if (count === 0) throw new Error('Storage write stalled');
    written += count;
  }
};

const yieldWorker = () =>
  globalThis.scheduler?.yield?.() ??
  new Promise((resolve) => {
    setTimeout(resolve, 0);
  });

const copyMarkers = (directory, create = false) =>
  directory
    .getDirectoryHandle(COPY_MARKERS, { create })
    .catch((error) => ifMissing(error, null));

const binaryFile = async (directory, name) => {
  if (!directory) return null;
  const handle = await openFile(directory, name);
  if (!handle) return null;
  const markers = await copyMarkers(directory);
  const incomplete = markers ? await openFile(markers, name) : null;
  return incomplete ? null : handle;
};

const openBinary = async (
  dir,
  name,
  { create = true, truncate = false } = {},
) => {
  fileName(name);
  const directory = await storageDir(dir, create);
  const handle = create
    ? await directory.getFileHandle(name, { create: true })
    : await binaryFile(directory, name);
  if (!handle) return null;
  const access = await openAccess(handle);
  try {
    if (truncate) access.truncate(0);
  } catch (error) {
    access.close();
    throw error;
  }
  return {
    async size() {
      return access.getSize();
    },
    async read(offset, length) {
      validateRange(offset, length);
      const bytes = new Uint8Array(length);
      readExact(access, bytes, offset);
      return bytes;
    },
    async truncate(size) {
      validateRange(0, size);
      access.truncate(size);
    },
    async write(bytes, offset) {
      if (!(bytes instanceof Uint8Array) || bytes.length > MAX_WRITE_BYTES) {
        throw new TypeError('Expected a bounded storage byte buffer');
      }
      validateRange(offset, bytes.length);
      writeExact(access, bytes, offset);
    },
    async flush() {
      access.flush();
    },
    async close() {
      access.close();
    },
  };
};

const copyBinary = async (source, directory, name, signal) => {
  const markers = await copyMarkers(directory, true);
  await markers.getFileHandle(name, { create: true });
  try {
    const input = await openAccess(source);
    let output;
    try {
      const file = await directory.getFileHandle(name, { create: true });
      output = await openAccess(file);
      const size = input.getSize();
      const buffer = new Uint8Array(Math.min(size, MAX_WRITE_BYTES));
      for (let offset = 0; offset < size; offset += buffer.length) {
        signal?.throwIfAborted();
        const bytes = buffer.subarray(
          0,
          Math.min(size - offset, buffer.length),
        );
        readExact(input, bytes, offset);
        writeExact(output, bytes, offset);
        if (offset + bytes.length < size) await yieldWorker();
      }
      signal?.throwIfAborted();
      output.flush();
    } finally {
      try {
        output?.close();
      } finally {
        input.close();
      }
    }
    // The marker hides a crashed copy until its bytes have been flushed.
    await removeEntry(markers, name);
  } catch (error) {
    await removeEntry(directory, name)
      .then(() => removeEntry(markers, name))
      .catch(() => {});
    throw error;
  }
};

const sealBinary = async (
  sourceDir,
  sourceName,
  dir,
  name,
  { signal } = {},
) => {
  fileName(sourceName);
  fileName(name);
  signal?.throwIfAborted();
  const sourceDirectory = await storageDir(sourceDir);
  const source = await binaryFile(sourceDirectory, sourceName);
  if (!source) throw new Error('Storage source does not exist');
  const key = storageKey(dir, name);
  if (sealing.has(key)) throw new Error('Storage seal in progress');
  sealing.add(key);
  try {
    const directory = await storageDir(dir, true);
    const markers = await copyMarkers(directory);
    const incomplete = markers ? await openFile(markers, name) : null;
    if (incomplete) {
      await removeEntry(directory, name);
      await removeEntry(markers, name);
    } else if (await openFile(directory, name)) {
      throw new Error('Storage destination already exists');
    }
    signal?.throwIfAborted();
    if (await moveFile(source, directory, name)) return false;
    await copyBinary(source, directory, name, signal);
    return true;
  } finally {
    sealing.delete(key);
  }
};

const fsi = {
  exists,
  readDurable,
  writeDurable,
  removeDurable,
  entries,
  acquireWriter,
  openBinary,
  sealBinary,
};

// crypto-browser.js

const hashEncoder = new TextEncoder();

const calculateHash = async (data) => {
  const input = hashEncoder.encode(JSON.stringify(data));
  const digest = await crypto.subtle.digest('SHA-256', input);
  let hex = '';
  for (const byte of new Uint8Array(digest)) {
    hex += byte.toString(16).padStart(2, '0');
  }
  return hex;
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
const sha256Hex = Array.from({ length: 256 }, (_, value) =>
  value.toString(16).padStart(2, '0'),
);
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
      let output = '';
      for (let index = 0; index < 32; index++) {
        output += sha256Hex[input[index]];
      }
      return output;
    },
  };
};

// binary-files.js

const BINARY_VERSION = 1;
const BINARY_DEFAULT_CHUNK = 1024 * 1024;
const BINARY_MIN_CHUNK = BINARY_DEFAULT_CHUNK / 4;
const BINARY_MAX_CHUNK = BINARY_DEFAULT_CHUNK * 4;
const BINARY_MAX_CHUNKS = 16_384;
const BINARY_MAX_SIZE = BINARY_MAX_CHUNK * BINARY_MAX_CHUNKS;
const BINARY_METADATA_LIMIT = 3 * 1024 * 1024;
const BINARY_MAX_PENDING = 256;
const BINARY_MAX_READERS = 32;
const BINARY_MAX_QUEUE = 32;
const BINARY_MAX_QUEUED_BYTES = 64 * 1024 * 1024;
const BINARY_READ_BLOCK = 64 * 1024;
const BINARY_ID = /^[a-z0-9][a-z0-9_-]{0,127}$/;
const BINARY_PENDING = /^p-([a-z0-9][a-z0-9_-]{0,127})\.json$/;
const BINARY_DIGEST = /^[a-f0-9]{64}$/;
const BINARY_SHARD = /^[a-f0-9]{2}$/;
const BINARY_BLOB = /^([a-f0-9]{64})\.(?:bin|json)$/;
const binaryEncoder = new TextEncoder();

const binaryHash = (bytes) => createHash('sha256').update(bytes).digest('hex');

const binarySizeValid = (size) =>
  Number.isSafeInteger(size) && size >= 0 && size <= BINARY_MAX_SIZE;

const binaryDigestValid = (digest) =>
  typeof digest === 'string' && BINARY_DIGEST.test(digest);

const binaryNamespaceValid = (namespace) =>
  typeof namespace === 'string' &&
  namespace.length > 0 &&
  namespace.length <= 256 &&
  namespace.isWellFormed() &&
  !namespace.includes('\0');

const binaryChunkSizeValid = (size) =>
  Number.isSafeInteger(size) &&
  size >= BINARY_MIN_CHUNK &&
  size <= BINARY_MAX_CHUNK;

const binaryManifest = (value) => {
  const { version, size, chunkSize, chunks, digest } = value ?? {};
  if (
    version !== BINARY_VERSION ||
    !binarySizeValid(size) ||
    !binaryChunkSizeValid(chunkSize) ||
    !Array.isArray(chunks) ||
    chunks.length > BINARY_MAX_CHUNKS ||
    chunks.length !== Math.ceil(size / chunkSize) ||
    !binaryDigestValid(digest)
  ) {
    throw new TypeError('Invalid binary manifest');
  }
  const hashes = Array.from(chunks);
  if (!hashes.every(binaryDigestValid)) {
    throw new TypeError('Invalid binary chunk digest');
  }
  return { version, size, chunkSize, chunks: hashes, digest };
};

const binaryReference = (value) => {
  const { namespace, digest, size } = value ?? {};
  if (
    !binaryNamespaceValid(namespace) ||
    !binaryDigestValid(digest) ||
    !binarySizeValid(size)
  ) {
    throw new TypeError('Invalid binary reference');
  }
  return { namespace, digest, size };
};

const binarySameManifest = (left, right) =>
  left === right ||
  (left !== null &&
    right !== null &&
    left.size === right.size &&
    left.digest === right.digest &&
    left.chunkSize === right.chunkSize &&
    left.chunks.every((digest, index) => digest === right.chunks[index]));

const binaryReadJson = async (dir, name) => {
  const raw = await fsi.readDurable(dir, name, BINARY_METADATA_LIMIT);
  if (raw === null || raw === '') return null;
  const value = JSON.parse(raw);
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Invalid binary metadata');
  }
  return value;
};

const binarySealedManifest = async ({ dir, meta }, reference) => {
  const value = await binaryReadJson(dir, meta);
  if (!value) return null;
  const manifest = binaryManifest(value);
  if (
    value.namespace !== reference.namespace ||
    manifest.digest !== reference.digest ||
    manifest.size !== reference.size
  ) {
    throw new Error('Sealed binary manifest does not match its reference');
  }
  return manifest;
};

const binaryReadRange = (
  size,
  { offset = 0, length = size - offset, signal },
) => {
  if (
    !binarySizeValid(offset) ||
    !binarySizeValid(length) ||
    offset > size ||
    length > size - offset
  ) {
    throw new RangeError('Binary read range exceeds the file');
  }
  return { offset, length, signal };
};

const binaryCovers = (ranges, start, end) =>
  start === end || ranges.some(([from, to]) => from <= start && to >= end);

const binaryAddRange = (ranges, start, end) => {
  const merged = [];
  for (const range of ranges) {
    const [from, to] = range;
    if (to < start) {
      merged.push(range);
    } else if (end < from) {
      merged.push([start, end], range);
      start = Infinity;
      end = Infinity;
    } else {
      start = Math.min(start, from);
      end = Math.max(end, to);
    }
  }
  if (start < end) merged.push([start, end]);
  return merged;
};

const binaryRemoveRange = (ranges, start, end) => {
  const result = [];
  for (const range of ranges) {
    const [from, to] = range;
    if (to <= start || from >= end) {
      result.push(range);
    } else {
      if (from < start) result.push([from, start]);
      if (to > end) result.push([end, to]);
    }
  }
  return result;
};

const binaryChunkLength = ({ size, chunkSize }, index) =>
  Math.min(chunkSize, size - index * chunkSize);

const binaryReceived = ({ manifest, ranges }) => {
  if (!manifest) return [];
  const { size, chunkSize } = manifest;
  const indices = [];
  for (const [start, end] of ranges) {
    const last = end === size ? Math.ceil(end / chunkSize) : end / chunkSize;
    for (let index = start / chunkSize; index < last; index++) {
      indices.push(index);
    }
  }
  return indices;
};

const binaryProgress = (state) => ({
  id: state.id,
  namespace: state.namespace,
  size: state.size,
  manifest: structuredClone(state.seal ?? state.manifest),
  received: binaryReceived(state),
  ranges: state.ranges.map((range) => [...range]),
  sealed: state.seal !== null,
});

const binaryBlocks = async function* (file, { offset = 0, length, signal }) {
  signal?.throwIfAborted();
  const end = offset + length;
  let nextYield = offset + BINARY_MAX_CHUNK;
  while (offset < end) {
    signal?.throwIfAborted();
    const bytes = await file.read(
      offset,
      Math.min(BINARY_READ_BLOCK, end - offset),
    );
    signal?.throwIfAborted();
    yield bytes;
    offset += bytes.length;
    if (globalThis.WorkerGlobalScope && offset >= nextYield && offset < end) {
      await (globalThis.scheduler?.yield?.() ??
        new Promise((resolve) => {
          setTimeout(resolve, 0);
        }));
      nextYield = offset + BINARY_MAX_CHUNK;
    }
  }
};

const binaryRangeHash = async (file, range) => {
  const hash = createHash('sha256');
  for await (const bytes of binaryBlocks(file, range)) {
    hash.update(bytes);
  }
  return hash.digest('hex');
};

const binaryVerify = async (file, { size, digest }, signal) => {
  const actual = await file?.size();
  if (actual !== size) throw new Error('Sealed binary file is truncated');
  const hash = await binaryRangeHash(file, { length: size, signal });
  if (hash !== digest) {
    throw new Error('Sealed binary file failed verification');
  }
};

const binaryVerifyAt = async ({ dir, name }, reference, signal, opened) => {
  let file = opened;
  if (!file) file = await fsi.openBinary(dir, name, { create: false });
  if (!file) return false;
  try {
    await binaryVerify(file, reference, signal);
    return true;
  } finally {
    if (!opened) await file.close();
  }
};

const binaryFingerprint = async (file, size, chunkSize, signal) => {
  const whole = createHash('sha256');
  let chunk = createHash('sha256');
  let remaining = chunkSize;
  const chunks = [];
  for await (const bytes of binaryBlocks(file, { length: size, signal })) {
    whole.update(bytes);
    for (let offset = 0; offset < bytes.length;) {
      const length = Math.min(remaining, bytes.length - offset);
      chunk.update(bytes.subarray(offset, offset + length));
      offset += length;
      remaining -= length;
      if (remaining !== 0) continue;
      chunks.push(chunk.digest('hex'));
      chunk = createHash('sha256');
      remaining = chunkSize;
    }
  }
  if (remaining !== chunkSize) chunks.push(chunk.digest('hex'));
  signal?.throwIfAborted();
  return {
    version: BINARY_VERSION,
    size,
    chunkSize,
    chunks,
    digest: whole.digest('hex'),
  };
};

class BinaryFiles {
  #blobs;
  #pending;
  #ready;
  #initializing = null;
  #closing = null;
  #stopping = new AbortController();
  #entries = new Map();
  #intents = new Map();
  #recovered = new Set();
  #streams = new Map();
  #collections = new Set();
  #queuedBytes = 0;
  #maxFileSize;
  #chunkSize;

  constructor(path, options = {}) {
    const {
      ready,
      maxFileSize = BINARY_MAX_SIZE,
      chunkSize = BINARY_DEFAULT_CHUNK,
    } = options;
    if (typeof path !== 'string' || path.length === 0) {
      throw new TypeError('Expected binary storage path');
    }
    if (!binarySizeValid(maxFileSize) || !binaryChunkSizeValid(chunkSize)) {
      throw new RangeError('Invalid binary storage limits');
    }
    this.#blobs = `${path}/blobs`;
    this.#pending = `${path}/pending`;
    this.#ready = ready;
    this.#maxFileSize = maxFileSize;
    this.#chunkSize = chunkSize;
  }

  async #openStorage() {
    this.#stopping.signal.throwIfAborted();
    this.#initializing ??= this.#loadIntents();
    await this.#initializing;
    this.#stopping.signal.throwIfAborted();
  }

  async #loadIntents() {
    await this.#ready?.();
    for await (const name of fsi.entries(this.#pending)) {
      const match = BINARY_PENDING.exec(name);
      if (!match) continue;
      const state = await this.#loadState(match[1]);
      if (!state) continue;
      const key =
        state.seal &&
        this.#location({
          namespace: state.namespace,
          digest: state.seal.digest,
        }).key;
      this.#intents.set(state.id, key);
    }
  }

  #entry(key) {
    let entry = this.#entries.get(key);
    if (!entry) {
      entry = {
        key,
        tail: Promise.resolve(),
        queued: 0,
        users: 0,
        readers: 0,
        pins: 0,
        generation: 0,
        state: undefined,
        file: null,
        finished: false,
      };
      this.#entries.set(key, entry);
    }
    return entry;
  }

  #run(entry, operation, cleanup = false) {
    if (!cleanup && entry.queued >= BINARY_MAX_QUEUE) {
      return Promise.reject(new Error('Binary file queue is full'));
    }
    entry.queued++;
    const result = entry.tail.then(operation).finally(() => {
      entry.queued--;
      this.#forget(entry);
    });
    entry.tail = result.catch(() => {});
    return result;
  }

  #forget(entry) {
    if (
      entry.queued === 0 &&
      entry.users === 0 &&
      entry.readers === 0 &&
      entry.pins === 0 &&
      !entry.file &&
      this.#entries.get(entry.key) === entry
    ) {
      this.#entries.delete(entry.key);
    }
  }

  close() {
    this.#closing ??= this.#drain();
    return this.#closing;
  }

  async #drain() {
    this.#stopping.abort(new Error('Binary storage is closed'));
    await Promise.allSettled([
      this.#initializing,
      ...this.#collections,
      this.#stopReaders(),
    ]);
    while (this.#entries.size > 0) {
      const entries = [...this.#entries.values()];
      await Promise.all(
        entries.map((entry) =>
          this.#run(entry, () => this.#release(entry), true),
        ),
      );
      for (const entry of entries) this.#entries.delete(entry.key);
    }
  }

  #location({ namespace, digest }) {
    const scope = binaryHash(binaryEncoder.encode(namespace));
    return this.#blobLocation(scope, digest);
  }

  #blobLocation(scope, digest) {
    const dir = `${this.#blobs}/${scope}/${digest.slice(0, 2)}`;
    return {
      dir,
      digest,
      key: `${dir}/${digest}`,
      name: `${digest}.bin`,
      meta: `${digest}.json`,
      pin: `${digest}.pin`,
    };
  }

  #pendingEntry(id) {
    const entry = this.#entry(`${this.#pending}/p-${id}`);
    entry.part = `p-${id}.part`;
    return entry;
  }

  async #loadState(id) {
    const state = await binaryReadJson(this.#pending, `p-${id}.json`);
    if (!state) return null;
    const { namespace, size, expected, chunkSize, digest, ranges } = state;
    if (
      state.version !== BINARY_VERSION ||
      state.id !== id ||
      !binaryNamespaceValid(namespace) ||
      !binarySizeValid(size) ||
      (expected !== null &&
        (expected !== size || !binarySizeValid(expected))) ||
      (chunkSize !== null && !binaryChunkSizeValid(chunkSize)) ||
      (digest !== null && !binaryDigestValid(digest)) ||
      !Array.isArray(ranges) ||
      ranges.length > BINARY_MAX_CHUNKS
    ) {
      throw new Error('Invalid pending binary metadata');
    }
    const manifest =
      state.manifest === null ? null : binaryManifest(state.manifest);
    const seal = state.seal === null ? null : binaryManifest(state.seal);
    let previous = -1;
    for (const range of ranges) {
      if (!Array.isArray(range) || range.length !== 2) {
        throw new Error('Invalid confirmed binary range');
      }
      const [start, end] = range;
      if (
        !binarySizeValid(start) ||
        !binarySizeValid(end) ||
        start <= previous ||
        end <= start ||
        end > size ||
        (manifest &&
          (start % chunkSize !== 0 || (end !== size && end % chunkSize !== 0)))
      ) {
        throw new Error('Invalid confirmed binary range');
      }
      previous = end;
    }
    if (
      (manifest &&
        (manifest.size !== expected ||
          manifest.chunkSize !== chunkSize ||
          manifest.digest !== digest)) ||
      (seal &&
        (seal.size !== size ||
          (digest && seal.digest !== digest) ||
          !binaryCovers(ranges, 0, size) ||
          (manifest && !binarySameManifest(manifest, seal))))
    ) {
      throw new Error('Inconsistent pending binary metadata');
    }
    return {
      version: BINARY_VERSION,
      id,
      namespace,
      size,
      expected,
      chunkSize,
      digest,
      ranges,
      manifest,
      seal,
    };
  }

  async #saveState(entry, state) {
    await fsi.writeDurable(
      this.#pending,
      `p-${state.id}.json`,
      JSON.stringify(state),
    );
    entry.state = state;
  }

  async open(options = {}) {
    const { reference, id, namespace, size, chunkSize, digest } = options;
    const signal = this.#signal(options.signal);
    if (reference !== undefined) {
      const ref = binaryReference(reference);
      await this.#openStorage();
      return this.#openSealed(ref, signal);
    }
    if (typeof id !== 'string' || !BINARY_ID.test(id)) {
      throw new TypeError('Invalid binary transfer ID');
    }
    if (namespace !== undefined && !binaryNamespaceValid(namespace)) {
      throw new TypeError('Invalid binary namespace');
    }
    const input = options.manifest ?? null;
    const manifest = input === null ? null : binaryManifest(input);
    const expected = manifest?.size ?? size ?? null;
    const block = manifest?.chunkSize ?? chunkSize ?? null;
    const checksum = manifest?.digest ?? digest ?? null;
    if (
      (size !== undefined && (!binarySizeValid(size) || size !== expected)) ||
      (chunkSize !== undefined &&
        (!binaryChunkSizeValid(chunkSize) || chunkSize !== block)) ||
      (digest !== undefined &&
        (!binaryDigestValid(digest) || digest !== checksum)) ||
      (expected !== null && expected > this.#maxFileSize) ||
      (expected !== null &&
        block !== null &&
        Math.ceil(expected / block) > BINARY_MAX_CHUNKS)
    ) {
      throw new TypeError('Invalid binary transfer expectations');
    }
    await this.#openStorage();
    signal?.throwIfAborted();
    const entry = this.#pendingEntry(id);
    return this.#run(entry, async () => {
      signal?.throwIfAborted();
      if (entry.state === undefined) {
        entry.state = await this.#loadState(id);
        entry.intentSaved = (entry.state?.seal ?? null) !== null;
      }
      const current = entry.state;
      if (current) {
        if (
          namespace !== undefined &&
          (namespace !== current.namespace ||
            expected !== current.expected ||
            block !== current.chunkSize ||
            checksum !== current.digest ||
            !binarySameManifest(manifest, current.manifest))
        ) {
          throw new Error('Binary transfer ID already in use');
        }
        try {
          if (current.seal) await this.#finishSeal(entry, signal);
          else await this.#recover(entry, signal);
        } catch (error) {
          if (entry.users === 0) await this.#release(entry);
          throw error;
        }
      } else {
        if (namespace === undefined) return null;
        if (this.#intents.size >= BINARY_MAX_PENDING) {
          throw new Error('Binary transfer limit reached');
        }
        this.#intents.set(id, null);
        try {
          await this.#saveState(entry, {
            version: BINARY_VERSION,
            id,
            namespace,
            size: expected ?? 0,
            expected,
            chunkSize: block,
            digest: checksum,
            ranges: [],
            manifest,
            seal: null,
          });
        } catch (error) {
          this.#intents.delete(id);
          entry.state = undefined;
          throw error;
        }
        this.#recovered.add(id);
      }
      if (signal.aborted) {
        if (entry.users === 0) await this.#release(entry);
        signal.throwIfAborted();
      }
      return this.#pendingHandle(entry, signal);
    });
  }

  async #recover(entry, signal) {
    const state = entry.state;
    const { id, manifest, ranges } = state;
    if (this.#recovered.has(id)) return;
    if (ranges.length > 0) {
      const file = await this.#openPart(entry, false);
      const actual = await file?.size();
      const size = actual ?? 0;
      let confirmed = [];
      if (manifest) {
        for (const index of binaryReceived(state)) {
          signal?.throwIfAborted();
          const offset = index * manifest.chunkSize;
          const length = binaryChunkLength(manifest, index);
          if (offset + length > size) break;
          const hash = await binaryRangeHash(file, {
            offset,
            length,
            signal,
          });
          if (hash === manifest.chunks[index]) {
            const last = confirmed.at(-1);
            if (last?.[1] === offset) last[1] += length;
            else confirmed.push([offset, offset + length]);
          }
        }
      } else {
        confirmed = ranges
          .filter(([start]) => start < size)
          .map(([start, end]) => [start, Math.min(size, end)]);
      }
      if (
        ranges.length !== confirmed.length ||
        ranges.some(
          ([start, end], index) =>
            start !== confirmed[index][0] || end !== confirmed[index][1],
        )
      ) {
        await this.#saveState(entry, { ...state, ranges: confirmed });
      }
    }
    this.#recovered.add(id);
  }

  async #openSealed(reference, signal) {
    signal?.throwIfAborted();
    const location = this.#location(reference);
    const entry = this.#entry(location.key);
    return this.#run(entry, async () => {
      signal?.throwIfAborted();
      const manifest = await binarySealedManifest(location, reference);
      if (!manifest) throw new Error('Sealed binary file is missing');
      let file = entry.file;
      if (!file) {
        file = await fsi.openBinary(location.dir, location.name, {
          create: false,
        });
      }
      try {
        const size = await file?.size();
        if (size !== reference.size) {
          throw new Error('Sealed binary file is missing');
        }
        signal.throwIfAborted();
      } catch (error) {
        if (!entry.file) await file?.close();
        throw error;
      }
      entry.file = file;
      const handle = this.#handle(entry, signal);
      return Object.freeze({
        reference: Object.freeze(reference),
        manifest: async () => {
          handle.check();
          return structuredClone(manifest);
        },
        read: (range) =>
          handle.read(
            location.dir,
            location.name,
            (options) => binaryReadRange(reference.size, options),
            range,
          ),
        close: handle.close,
      });
    });
  }

  #handle(entry, openSignal) {
    entry.users++;
    const controller = new AbortController();
    const lifecycle = this.#signal(controller.signal);
    const scope = AbortSignal.any([lifecycle, openSignal]);
    const generation = entry.generation;
    let closing = null;
    const check = () => scope.throwIfAborted();
    const active = () => {
      if (entry.generation !== generation) {
        throw new Error('Binary transfer has ended');
      }
    };
    const run = async (operation, cleanup = false) => {
      (cleanup ? lifecycle : scope).throwIfAborted();
      return this.#run(entry, () => {
        active();
        return operation();
      });
    };
    const read = (dir, name, makeRange, options = {}) => {
      const signal = options.signal
        ? AbortSignal.any([scope, options.signal])
        : scope;
      const iterator = this.#read(
        entry,
        dir,
        name,
        () => {
          active();
          return makeRange({ ...options, signal });
        },
        signal,
        () => iterator,
        controller,
      );
      return iterator;
    };
    const close = () => {
      if (closing) return closing;
      controller.abort(new Error('Binary file is closed'));
      closing = this.#stopReaders(controller).then(() =>
        this.#run(
          entry,
          async () => {
            if (--entry.users === 0 && entry.readers === 0) {
              await this.#release(entry);
            }
          },
          true,
        ),
      );
      return closing;
    };
    return { check, active, run, read, close };
  }

  #pendingHandle(entry, openSignal) {
    const { id } = entry.state;
    const handle = this.#handle(entry, openSignal);
    const resolveSignal = (signal) =>
      signal ? AbortSignal.any([openSignal, signal]) : openSignal;
    let terminating;
    const end = (complete) => {
      terminating ??= handle
        .run(async () => {
          if (entry.readers > 0) {
            throw new Error('Pending binary file is being read');
          }
          if (complete && !entry.state.seal) {
            throw new Error('Binary transfer has not been sealed');
          }
          if (complete) await this.#finishSeal(entry, this.#signal());
          await this.#removePending(entry);
        }, true)
        .catch((error) => {
          terminating = undefined;
          throw error;
        });
      return terminating;
    };
    return Object.freeze({
      id,
      progress: async () => {
        handle.check();
        handle.active();
        return binaryProgress(entry.state);
      },
      write: async (value, offset, options = {}) => {
        handle.check();
        if (!(value instanceof Uint8Array) || value.length > BINARY_MAX_CHUNK) {
          throw new TypeError('Expected a bounded binary byte buffer');
        }
        const length = value.length;
        if (this.#queuedBytes + length > BINARY_MAX_QUEUED_BYTES) {
          throw new Error('Binary write buffer limit reached');
        }
        this.#queuedBytes += length;
        try {
          const bytes = new Uint8Array(value);
          const { overwrite, signal } = options;
          return await handle.run(() =>
            this.#write(entry, bytes, offset, {
              overwrite,
              signal: resolveSignal(signal),
            }),
          );
        } finally {
          this.#queuedBytes -= length;
        }
      },
      read: (options) =>
        handle.read(
          this.#pending,
          entry.part,
          (range) => {
            if (entry.state.seal) {
              throw new Error('Pending binary file is sealed');
            }
            const { size, ranges } = entry.state;
            const bounds = binaryReadRange(size, range);
            const { offset, length } = bounds;
            if (!binaryCovers(ranges, offset, offset + length)) {
              throw new Error('Pending binary range is not available');
            }
            return bounds;
          },
          options,
        ),
      seal: ({ signal } = {}) =>
        handle.run(() => this.#seal(entry, resolveSignal(signal))),
      complete: () => end(true),
      abort: () => end(false),
      close: handle.close,
    });
  }

  #signal(signal) {
    const closing = this.#stopping.signal;
    return signal ? AbortSignal.any([closing, signal]) : closing;
  }

  #stopReaders(owner) {
    const readers = [];
    for (const [iterator, controller] of this.#streams) {
      if (!owner || owner === controller) readers.push(iterator.return());
    }
    return Promise.allSettled(readers);
  }

  async *#read(entry, dir, name, makeRange, signal, getIterator, owner) {
    signal.throwIfAborted();
    const iterator = getIterator();
    const cancel = () => iterator.return().catch(() => {});
    const range = await this.#run(entry, async () => {
      signal.throwIfAborted();
      const range = makeRange();
      if (range.length > 0 && !entry.file) {
        entry.file = await fsi.openBinary(dir, name, { create: false });
        if (!entry.file) throw new Error('Binary file is missing');
      }
      signal.throwIfAborted();
      if (this.#streams.size >= BINARY_MAX_READERS) {
        throw new Error('Binary reader limit reached');
      }
      this.#streams.set(iterator, owner);
      entry.readers++;
      signal.addEventListener('abort', cancel, { once: true });
      return range;
    });
    try {
      signal.throwIfAborted();
      if (range.length > 0) yield* binaryBlocks(entry.file, range);
    } finally {
      signal.removeEventListener('abort', cancel);
      this.#streams.delete(iterator);
      await this.#run(
        entry,
        async () => {
          if (--entry.readers === 0 && entry.users === 0) {
            await this.#release(entry);
          }
        },
        true,
      );
    }
  }

  static async #closeFile(entry) {
    const file = entry.file;
    entry.file = null;
    await file?.close();
  }

  async #release(entry) {
    for (const blob of entry.blobs ?? []) {
      blob.pins--;
      this.#forget(blob);
    }
    entry.blobs = undefined;
    await BinaryFiles.#closeFile(entry);
  }

  async #openPart(entry, create = true) {
    entry.file ??= await fsi.openBinary(this.#pending, entry.part, { create });
    return entry.file;
  }

  async #write(entry, bytes, offset, { overwrite = false, signal } = {}) {
    signal?.throwIfAborted();
    if (typeof overwrite !== 'boolean') {
      throw new TypeError('Invalid binary overwrite option');
    }
    if (offset !== undefined && !binarySizeValid(offset)) {
      throw new RangeError('Invalid binary write offset');
    }
    let state = entry.state;
    const { size, expected, manifest, ranges } = state;
    if (state.seal) throw new Error('Pending binary file is sealed');
    const prefix = ranges[0]?.[0] === 0 ? ranges[0][1] : 0;
    const start = offset ?? (expected === null ? size : prefix);
    const end = start + bytes.length;
    if (
      !binarySizeValid(end) ||
      end > this.#maxFileSize ||
      (expected !== null && end > expected) ||
      (state.chunkSize !== null &&
        Math.ceil(end / state.chunkSize) > BINARY_MAX_CHUNKS) ||
      (overwrite && end > size)
    ) {
      throw new RangeError('Binary write exceeds the file extent');
    }
    if (manifest) {
      const index = start / manifest.chunkSize;
      if (
        overwrite ||
        !Number.isInteger(index) ||
        index >= manifest.chunks.length ||
        bytes.length !== binaryChunkLength(manifest, index) ||
        binaryHash(bytes) !== manifest.chunks[index]
      ) {
        throw new Error('Invalid binary chunk bytes');
      }
    }
    if (bytes.length === 0) return size;
    const next = binaryAddRange(ranges, start, end);
    if (next.length > BINARY_MAX_CHUNKS) {
      throw new Error('Binary range limit reached');
    }
    if (overwrite) {
      if (entry.readers > 0) {
        throw new Error('Pending binary file is being read');
      }
      const remaining = binaryRemoveRange(ranges, start, end);
      if (remaining.length > BINARY_MAX_CHUNKS) {
        throw new Error('Binary range limit reached');
      }
      // Withdraw confirmation before overwriting bytes in place.
      state = { ...state, ranges: remaining };
      await this.#saveState(entry, state);
    } else {
      if (!manifest) {
        await this.#checkOverlaps(entry, ranges, bytes, start, end, signal);
      }
      if (binaryCovers(ranges, start, end)) return size;
    }
    signal?.throwIfAborted();
    const file = await this.#openPart(entry);
    await file.write(bytes, start);
    await file.flush();
    const nextSize = Math.max(size, end);
    await this.#saveState(entry, { ...state, size: nextSize, ranges: next });
    return nextSize;
  }

  async #checkOverlaps(entry, ranges, bytes, start, end, signal) {
    for (const [from, to] of ranges) {
      if (from >= end) break;
      const offset = Math.max(start, from);
      const length = Math.min(end, to) - offset;
      if (length <= 0) continue;
      let at = offset - start;
      const file = await this.#openPart(entry, false);
      if (!file) throw new Error('Pending binary file lost confirmed bytes');
      for await (const block of binaryBlocks(file, {
        offset,
        length,
        signal,
      })) {
        for (const byte of block) {
          if (byte !== bytes[at++]) {
            throw new Error('Binary write conflicts with confirmed bytes');
          }
        }
      }
    }
  }

  async #seal(entry, signal) {
    signal?.throwIfAborted();
    if (entry.readers > 0) throw new Error('Pending binary file is being read');
    const state = entry.state;
    if (!state.seal) {
      const { size, ranges, digest, manifest } = state;
      if (!binaryCovers(ranges, 0, size)) {
        throw new Error('Binary transfer is incomplete');
      }
      const file = await this.#openPart(entry);
      const actual = await file.size();
      if (actual < size) {
        throw new Error('Pending binary file lost confirmed bytes');
      }
      if (actual > size) await file.truncate(size);
      await file.flush();
      const chunkSize =
        state.chunkSize ??
        Math.max(this.#chunkSize, Math.ceil(size / BINARY_MAX_CHUNKS));
      const seal = await binaryFingerprint(file, size, chunkSize, signal);
      if (
        (digest && digest !== seal.digest) ||
        (manifest && !binarySameManifest(manifest, seal))
      ) {
        throw new Error('Binary transfer failed verification');
      }
      entry.state = { ...state, seal };
      entry.intentSaved = false;
      entry.sourceVerified = true;
    }
    return this.#finishSeal(entry, signal);
  }

  async #finishSeal(entry, signal) {
    const state = entry.state;
    const manifest = state.seal;
    const { namespace, id } = state;
    const { size, digest } = manifest;
    const reference = { namespace, size, digest };
    const result = () => ({
      ...reference,
      manifest: structuredClone(manifest),
    });
    if (entry.finished) return result();
    const location = this.#location(reference);
    const blob = this.#entry(location.key);
    await this.#run(blob, async () => {
      signal?.throwIfAborted();
      const { dir, name, meta } = location;
      this.#intents.set(id, location.key);
      if (!entry.intentSaved) {
        await this.#saveState(entry, state);
        entry.intentSaved = true;
      }
      const stored = await binarySealedManifest(location, reference);
      const present = await binaryVerifyAt(
        location,
        reference,
        signal,
        blob.file,
      );
      if (!present) {
        if (!entry.sourceVerified) {
          const file = await this.#openPart(entry, false);
          await binaryVerify(file, reference, signal);
        }
        await BinaryFiles.#closeFile(entry);
        const copied = await fsi.sealBinary(
          this.#pending,
          entry.part,
          dir,
          name,
          { signal },
        );
        if (copied) {
          const verified = await binaryVerifyAt(location, reference, signal);
          if (!verified) throw new Error('Sealed binary file is missing');
        }
      } else {
        await BinaryFiles.#closeFile(entry);
      }
      if (!stored) {
        await fsi.writeDurable(
          dir,
          meta,
          JSON.stringify({ namespace, ...manifest }),
        );
      }
      entry.blobs ??= new Set();
      if (!entry.blobs.has(blob)) {
        entry.blobs.add(blob);
        blob.pins++;
      }
      entry.finished = true;
    });
    return result();
  }

  async #removePending(entry) {
    const { id } = entry.state;
    await BinaryFiles.#closeFile(entry);
    await fsi.removeDurable(this.#pending, entry.part);
    await fsi.removeDurable(this.#pending, `p-${id}.json`);
    this.#intents.delete(id);
    this.#recovered.delete(id);
    entry.state = null;
    entry.finished = false;
    entry.intentSaved = false;
    entry.sourceVerified = false;
    entry.generation++;
  }

  async pin(value, pinned = true) {
    const reference = binaryReference(value);
    const location = this.#location(reference);
    const { record } = value;
    if (typeof pinned !== 'boolean') throw new TypeError('Invalid binary pin');
    if (
      record !== undefined &&
      (typeof record !== 'string' || record.length === 0 || record.length > 128)
    ) {
      throw new TypeError('Invalid pin resource');
    }
    await this.#openStorage();
    this.#stopping.signal.throwIfAborted();
    const { dir, pin } = location;
    return this.#run(this.#entry(location.key), async () => {
      if (pinned) {
        const raw =
          record === undefined ? '1' : JSON.stringify({ record, reference });
        await fsi.writeDurable(dir, pin, raw);
      } else {
        await fsi.removeDurable(dir, pin);
      }
      return pinned;
    });
  }

  async *pins(signal) {
    await this.#openStorage();
    for await (const { scope, shard, name } of this.#binaryNames()) {
      signal?.throwIfAborted();
      const digest = name.slice(0, -4);
      if (!name.endsWith('.pin') || !BINARY_DIGEST.test(digest)) continue;
      const location = this.#blobLocation(scope, digest);
      if (!digest.startsWith(shard)) continue;
      const target = await binaryReadJson(location.dir, name);
      if (!target?.record) continue;
      const { record } = target;
      const reference = binaryReference(target.reference);
      if (this.#location(reference).key !== location.key) {
        throw new Error('Inconsistent binary pin location');
      }
      yield { record, reference };
    }
  }

  #protected(entry) {
    if (entry.users > 0 || entry.readers > 0 || entry.pins > 0) return true;
    for (const key of this.#intents.values()) {
      if (key === entry.key) return true;
    }
    return false;
  }

  async #evict(entry, location) {
    const { dir, name, meta, pin } = location;
    if (this.#protected(entry)) return false;
    if (await fsi.exists(dir, pin)) return false;
    await fsi.removeDurable(dir, name);
    await fsi.removeDurable(dir, meta);
    return true;
  }

  async evict(value) {
    const reference = binaryReference(value);
    const location = this.#location(reference);
    await this.#openStorage();
    this.#stopping.signal.throwIfAborted();
    const entry = this.#entry(location.key);
    return this.#run(entry, async () => {
      await binarySealedManifest(location, reference);
      return this.#evict(entry, location);
    });
  }

  gc(keep) {
    if (typeof keep !== 'function') {
      throw new TypeError('Expected a binary reference predicate');
    }
    const work = this.#collect(keep).finally(() =>
      this.#collections.delete(work),
    );
    this.#collections.add(work);
    return work;
  }

  async *#binaryNames() {
    for await (const scope of fsi.entries(this.#blobs)) {
      if (!BINARY_DIGEST.test(scope)) continue;
      const namespaceDir = `${this.#blobs}/${scope}`;
      for await (const shard of fsi.entries(namespaceDir)) {
        if (!BINARY_SHARD.test(shard)) continue;
        for await (const name of fsi.entries(`${namespaceDir}/${shard}`)) {
          this.#stopping.signal.throwIfAborted();
          yield { scope, shard, name };
        }
      }
    }
  }

  async #collect(keep) {
    await this.#openStorage();
    let removed = 0;
    for await (const { scope, shard, name: key } of this.#binaryNames()) {
      const match = BINARY_BLOB.exec(key);
      if (!match || !match[1].startsWith(shard)) continue;
      const location = this.#blobLocation(scope, match[1]);
      const entry = this.#entry(location.key);
      const dropped = await this.#run(entry, async () => {
        if (this.#protected(entry)) return false;
        const { dir, meta, name, digest } = location;
        if (key === meta) {
          const hasBytes = await fsi.exists(dir, name);
          if (hasBytes) return false;
        }
        const value = await binaryReadJson(dir, meta);
        if (value) {
          const reference = binaryReference(value);
          if (
            reference.digest !== digest ||
            this.#location(reference).key !== location.key
          ) {
            throw new Error('Inconsistent sealed binary location');
          }
          if (await keep(reference)) return false;
        } else {
          if (key !== name) return false;
          const exists = await fsi.exists(dir, name);
          if (!exists) return false;
        }
        return this.#evict(entry, location);
      });
      if (dropped) removed++;
    }
    return removed;
  }
}

// binary-sync.js

const MAX_TRANSFER_CHUNK = 4 * 1024 * 1024;
const MAX_TRANSFER_CHUNKS = 16_384;
const MAX_TRANSFER_PARALLEL = 8;
const TRANSFER_TIMEOUT = 30_000;
const TRANSFER_NONCE_BYTES = 12;
const TRANSFER_AUTH_BYTES = TRANSFER_NONCE_BYTES + 16;
const TRANSFER_FRAME_BYTES = 64 * 1024;
const TRANSFER_DIGEST = /^[0-9a-f]{64}$/;
const transferEncoder = new TextEncoder();
const activeDownloads = new WeakMap();
const activeServes = new WeakMap();

const stopBinaryStream = (stream) =>
  Promise.resolve()
    .then(() => stream.terminate())
    .catch(() => {});

const sendBinaryStream = async (
  stream,
  source,
  { length, signal, check, finish } = {},
) => {
  const abort = new AbortController();
  const close = () => abort.abort();
  const active = signal
    ? AbortSignal.any([signal, abort.signal])
    : abort.signal;
  const stop = () => void stopBinaryStream(stream);
  stream.on?.('close', close);
  active.addEventListener('abort', stop, { once: true });
  try {
    active.throwIfAborted();
    let sent = 0;
    for await (const bytes of source) {
      await check?.(sent);
      active.throwIfAborted();
      sent += bytes.length;
      if (length !== undefined && sent > length) {
        throw new Error('Binary stream exceeds its declared size');
      }
      if (!stream.write(bytes)) await stream.drain();
    }
    if (length !== undefined && sent !== length) {
      throw new Error('Incomplete binary stream');
    }
    await finish?.();
    active.throwIfAborted();
    await stream.end();
  } catch (error) {
    await stopBinaryStream(stream);
    throw error;
  } finally {
    stream.off?.('close', close);
    active.removeEventListener('abort', stop);
  }
};

const validTransferLength = (length) =>
  Number.isSafeInteger(length) && length > 0 && length <= MAX_TRANSFER_CHUNK;

const collectTransferBytes = async (source, length, signal) => {
  const bytes = new Uint8Array(length);
  let offset = 0;
  for await (const chunk of source) {
    signal?.throwIfAborted();
    if (chunk.length > length - offset) {
      throw new Error('Binary range exceeds its declared size');
    }
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  if (offset !== length) throw new Error('Incomplete binary range');
  return bytes;
};

const withTransferAbort = async (signal, operation) => {
  if (!signal) return operation();
  signal.throwIfAborted();
  const aborted = Promise.withResolvers();
  const cancel = () => aborted.reject(signal.reason);
  signal.addEventListener('abort', cancel, { once: true });
  try {
    const result = Promise.resolve().then(() => {
      signal.throwIfAborted();
      return operation();
    });
    return await Promise.race([result, aborted.promise]);
  } finally {
    signal.removeEventListener('abort', cancel);
  }
};

const checkStreamReceipt = (result, id, size) => {
  if (result?.id !== id || result.size !== size) {
    throw new Error('Unexpected binary stream');
  }
};

const readTransferStream = async (stream, length, signal, start) => {
  try {
    const [bytes] = await withTransferAbort(signal, () =>
      Promise.all([collectTransferBytes(stream, length, signal), start?.()]),
    );
    signal?.throwIfAborted();
    return bytes;
  } catch (error) {
    await stopBinaryStream(stream);
    throw error;
  }
};

const receiveBinaryChunk = async (client, request, length, { signal } = {}) => {
  if (
    !Number.isSafeInteger(length) ||
    length <= 0 ||
    length > MAX_TRANSFER_CHUNK + TRANSFER_AUTH_BYTES
  ) {
    throw new RangeError('Invalid binary range length');
  }
  signal?.throwIfAborted();
  const stream = client.createReadable();
  return readTransferStream(stream, length, signal, async () => {
    checkStreamReceipt(await request(stream.id), stream.id, length);
  });
};

const transferBinaryChunks = async (
  missing,
  total,
  operation,
  { signal, concurrency = 4, progress } = {},
) => {
  if (
    !Number.isSafeInteger(concurrency) ||
    concurrency < 1 ||
    concurrency > MAX_TRANSFER_PARALLEL
  ) {
    throw new RangeError('Invalid binary transfer concurrency');
  }
  const controller = new AbortController();
  const active = AbortSignal.any([controller.signal, signal].filter(Boolean));
  active.throwIfAborted();
  let next = 0;
  let completed = total - missing.length;
  const transfer = async () => {
    try {
      while (next < missing.length) {
        active.throwIfAborted();
        await operation(missing[next++], active);
        progress?.(++completed, total);
      }
    } catch (error) {
      controller.abort(error);
      throw error;
    }
  };
  await Promise.allSettled(
    Array.from({ length: Math.min(concurrency, missing.length) }, transfer),
  );
  active.throwIfAborted();
};

const missingTransferChunks = ({ manifest, received }) => {
  const confirmed = new Set(received);
  return Array.from(manifest.chunks.keys()).filter((i) => !confirmed.has(i));
};

const transferChunkRange = ({ size, chunkSize }, index) => {
  const offset = index * chunkSize;
  return { offset, length: Math.min(chunkSize, size - offset) };
};

const downloadBinary = async (file, source, options = {}) => {
  options.signal?.throwIfAborted();
  const state = await file.progress();
  if (state.sealed) return;
  const { manifest } = state;
  if (!manifest) throw new Error('Binary download requires a manifest');
  const write = async (index, signal) => {
    const { offset, length } = transferChunkRange(manifest, index);
    const bytes = await source(index, length, signal);
    signal.throwIfAborted();
    if (!(bytes instanceof Uint8Array) || bytes.length !== length) {
      throw new Error('Unexpected binary chunk size');
    }
    await file.write(bytes, offset, { signal });
  };
  await transferBinaryChunks(
    missingTransferChunks(state),
    manifest.chunks.length,
    write,
    options,
  );
};

const binarySyncError = (message, code) =>
  Object.assign(Error(message), { code });

const binaryUnavailable = () =>
  binarySyncError('Binary resource is unavailable', 404);

const missingBinary = (error) =>
  error?.message === 'Sealed binary file is missing';

const sameReference = (left, right) =>
  left?.namespace === right.namespace &&
  left.digest === right.digest &&
  left.size === right.size;

const transferSignal = (signal, permissions) => {
  if (permissions !== undefined && !(permissions instanceof Permissions)) {
    throw binaryUnavailable();
  }
  return AbortSignal.any([signal, permissions?.signal].filter(Boolean));
};

const transferDeadline = (signal) =>
  AbortSignal.any([signal, AbortSignal.timeout(TRANSFER_TIMEOUT)]);

const wireTransferSize = (length, encryption) =>
  length + (encryption ? TRANSFER_AUTH_BYTES : 0);

const transferMetadata = (
  { context },
  direction,
  { record, digest, offset, length },
) =>
  transferEncoder.encode(
    JSON.stringify([
      'globalstorage-binary-v1',
      context,
      direction,
      record,
      digest,
      offset,
      length,
    ]),
  );

const encodeTransfer = async function* (
  source,
  range,
  encryption,
  direction,
  signal,
) {
  if (!encryption) {
    yield* source;
    return;
  }
  const plain = await collectTransferBytes(source, range.length, signal);
  signal.throwIfAborted();
  const metadata = transferMetadata(encryption, direction, range);
  const { nonce, bytes } = await encryptChunk(encryption.key, plain, metadata);
  signal.throwIfAborted();
  yield nonce;
  for (let at = 0; at < bytes.length; at += TRANSFER_FRAME_BYTES) {
    yield bytes.subarray(at, at + TRANSFER_FRAME_BYTES);
  }
};

const decodeTransfer = async (bytes, range, encryption, direction, signal) => {
  signal.throwIfAborted();
  if (!encryption) return bytes;
  const nonce = bytes.subarray(0, TRANSFER_NONCE_BYTES);
  const cipher = bytes.subarray(TRANSFER_NONCE_BYTES);
  const metadata = transferMetadata(encryption, direction, range);
  const plain = await decryptChunk(
    encryption.key,
    { nonce, bytes: cipher },
    metadata,
  );
  signal.throwIfAborted();
  return plain;
};

const reserveTransfer = (client) => {
  const count = activeServes.get(client) ?? 0;
  if (count >= MAX_TRANSFER_PARALLEL) {
    throw binarySyncError('Too many active binary streams', 503);
  }
  activeServes.set(client, count + 1);
  return () => {
    const remaining = activeServes.get(client) - 1;
    if (remaining === 0) activeServes.delete(client);
    else activeServes.set(client, remaining);
  };
};

const validTransferStream = (stream) =>
  typeof stream === 'string' &&
  stream.length > 0 &&
  transferEncoder.encode(stream).length <= 255;

const openServedBinary = async (replica, args, options) => {
  const { record, digest } = args ?? {};
  const { permissions, signal } = options;
  if (
    typeof record !== 'string' ||
    typeof digest !== 'string' ||
    !TRANSFER_DIGEST.test(digest) ||
    permissions === undefined
  ) {
    throw binaryUnavailable();
  }
  const active = transferSignal(signal, permissions);
  let file;
  try {
    file = await replica.binary.open({
      record,
      permissions,
      sync: true,
      signal: active,
    });
  } catch (error) {
    if (
      missingBinary(error) ||
      error?.message === 'Binary resource is unavailable'
    ) {
      throw binaryUnavailable();
    }
    throw error;
  }
  try {
    active.throwIfAborted();
    if (file.reference.digest !== digest) throw binaryUnavailable();
    return { file, signal: active };
  } catch (error) {
    await file.close();
    throw error;
  }
};

const serveBinaryManifest = async (replica, request, options = {}) => {
  const { file, signal } = await openServedBinary(replica, request, options);
  try {
    const manifest = await file.manifest();
    signal.throwIfAborted();
    return { manifest };
  } finally {
    await file.close();
  }
};

const serveBinaryChunk = async (replica, client, request, options = {}) => {
  const { stream, offset, length } = request ?? {};
  if (
    !validTransferStream(stream) ||
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    !validTransferLength(length)
  ) {
    throw binarySyncError('Invalid binary range request', 400);
  }
  const encryption = syncEncryption(options.encryption);
  const release = reserveTransfer(client);
  let file;
  try {
    const opened = await openServedBinary(replica, request, options);
    ({ file } = opened);
    const { digest, size } = file.reference;
    if (offset > size || length > size - offset) {
      throw binarySyncError('Binary range exceeds the file', 400);
    }
    const signal = transferDeadline(opened.signal);
    signal.throwIfAborted();
    const lengthOnWire = wireTransferSize(length, encryption);
    const source = file.read({ offset, length, signal });
    const encoded = encodeTransfer(source, request, encryption, 'pull', signal);
    const output = client.createStream(digest, lengthOnWire, stream);
    sendBinaryStream(output, encoded, { length: lengthOnWire, signal })
      .finally(async () => {
        try {
          await file.close();
        } finally {
          release();
        }
      })
      .catch(() => {});
    return { id: output.id, size: lengthOnWire };
  } catch (error) {
    try {
      await file?.close();
    } finally {
      release();
    }
    throw error;
  }
};

const checkedTransferManifest = (value, reference) => {
  const { version, size, chunkSize, chunks, digest } = value ?? {};
  const minChunkSize = MAX_TRANSFER_CHUNK / 16;
  if (
    version !== 1 ||
    size !== reference.size ||
    digest !== reference.digest ||
    !validTransferLength(chunkSize) ||
    chunkSize < minChunkSize ||
    !Array.isArray(chunks) ||
    chunks.length > MAX_TRANSFER_CHUNKS ||
    chunks.length !== Math.ceil(size / chunkSize) ||
    [...chunks].some(
      (hash) => typeof hash !== 'string' || !TRANSFER_DIGEST.test(hash),
    )
  ) {
    throw new Error('Unexpected binary manifest');
  }
  return { version, size, chunkSize, chunks, digest };
};

const sameTransferManifest = (left, right) =>
  left?.chunkSize === right.chunkSize &&
  left.chunks.every((hash, index) => hash === right.chunks[index]);

const currentTransferReference = async (
  replica,
  { record, digest },
  permissions,
  operation,
) => {
  if (
    typeof record !== 'string' ||
    typeof digest !== 'string' ||
    !TRANSFER_DIGEST.test(digest)
  ) {
    throw binaryUnavailable();
  }
  let reference;
  if (permissions) {
    try {
      reference = await replica.binary.reference(record, {
        permissions,
        sync: true,
        operation,
      });
    } catch (error) {
      if (error?.message === 'Binary resource is unavailable') {
        throw binaryUnavailable();
      }
      throw error;
    }
  } else {
    reference = (await replica.read(record))?.data?.binary;
  }
  const { namespace, digest: current, size } = reference ?? {};
  if (
    current !== digest ||
    typeof namespace !== 'string' ||
    !Number.isSafeInteger(size) ||
    size < 0 ||
    size > MAX_TRANSFER_CHUNK * MAX_TRANSFER_CHUNKS
  ) {
    throw binaryUnavailable();
  }
  return { namespace, digest, size };
};

const transferFileId = (direction, { namespace, digest }) => {
  const key = createHash('sha256')
    .update(transferEncoder.encode(JSON.stringify([namespace, digest])))
    .digest('hex');
  return `sync-${direction}-${key}`;
};

const localTransfer = (replica, reference, signal) =>
  replica.binary.open({ reference, signal }).catch((error) => {
    if (missingBinary(error)) return null;
    throw error;
  });

const finishTransfer = async (file, reference, signal) => {
  try {
    const sealed = await file.seal({ signal });
    if (!sameReference(sealed, reference)) throw binaryUnavailable();
  } catch (error) {
    if (error?.message === 'Binary transfer failed verification') {
      await file.abort();
    }
    throw error;
  }
  await file.complete();
  signal.throwIfAborted();
};

const fetchBinary = async (
  replica,
  client,
  api,
  target,
  { permissions, signal, concurrency, progress, encryption: configured } = {},
) => {
  const { record, reference: expected } = target ?? {};
  const request = { record, digest: expected?.digest };
  const active = transferSignal(signal, permissions);
  const encryption = syncEncryption(configured);
  active.throwIfAborted();
  const reference = await currentTransferReference(
    replica,
    request,
    permissions,
    'write',
  );
  if (!sameReference(expected, reference)) throw binaryUnavailable();
  active.throwIfAborted();
  const id = transferFileId('pull', reference);
  let downloads = activeDownloads.get(replica);
  if (!downloads) {
    downloads = new Set();
    activeDownloads.set(replica, downloads);
  }
  if (downloads.has(id)) {
    throw binarySyncError('Binary download already in progress', 409);
  }
  downloads.add(id);

  let file;
  try {
    file = await replica.binary.open({ id, signal: active });
    const previous = await file?.progress();
    if (previous?.sealed) {
      await finishTransfer(file, reference, active);
      return reference;
    }
    const local = await localTransfer(replica, reference, active);
    if (local) {
      await local.close();
      await file?.abort();
      active.throwIfAborted();
      return reference;
    }
    const result = await withTransferAbort(transferDeadline(active), () =>
      api.binaryManifest(request),
    );
    const remote = checkedTransferManifest(result?.manifest, reference);
    const manifest = previous?.manifest ?? remote;
    active.throwIfAborted();
    file ??= await replica.binary.open({
      id,
      namespace: reference.namespace,
      manifest,
      signal: active,
    });
    const requestChunk = async (index, length, signal) => {
      const { offset } = transferChunkRange(manifest, index);
      const range = { ...request, offset, length };
      const deadline = transferDeadline(signal);
      const wire = await receiveBinaryChunk(
        client,
        (stream) => api.binaryChunk({ ...range, stream }),
        wireTransferSize(length, encryption),
        { signal: deadline },
      );
      return decodeTransfer(wire, range, encryption, 'pull', deadline);
    };
    try {
      await downloadBinary(file, requestChunk, {
        signal: active,
        concurrency,
        progress,
      });
    } catch (error) {
      // Retry with the new manifest if the saved one fails verification.
      if (
        error?.message === 'Invalid binary chunk bytes' &&
        !sameTransferManifest(manifest, remote)
      ) {
        await file.abort();
      }
      throw error;
    }
    const current = await currentTransferReference(
      replica,
      request,
      permissions,
      'write',
    );
    if (!sameReference(current, reference)) throw binaryUnavailable();
    active.throwIfAborted();
    await finishTransfer(file, reference, active);
    return reference;
  } finally {
    try {
      await file?.close();
    } finally {
      downloads.delete(id);
    }
  }
};

const uploadTarget = async (replica, request, permissions, signal) => {
  if (!permissions) throw binaryUnavailable();
  signal.throwIfAborted();
  const reference = await currentTransferReference(
    replica,
    request,
    permissions,
    'write',
  );
  signal.throwIfAborted();
  return reference;
};

const serveBinaryUpload = async (
  replica,
  request,
  { permissions, signal } = {},
) => {
  const active = transferSignal(signal, permissions);
  const reference = await uploadTarget(replica, request, permissions, active);
  const manifest = checkedTransferManifest(request.manifest, reference);
  const id = transferFileId('put', reference);
  let file;
  try {
    file = await replica.binary.open({ id, signal: active });
    const previous = await file?.progress();
    if (!previous?.sealed) {
      const present = await localTransfer(replica, reference, active);
      if (present) {
        await present.close();
        await file?.abort();
        active.throwIfAborted();
        return { missing: [], complete: true };
      }
      if (file && !sameTransferManifest(previous.manifest, manifest)) {
        throw binarySyncError('A different binary manifest is pending', 409);
      }
      file ??= await replica.binary.open({
        id,
        namespace: reference.namespace,
        manifest,
        signal: active,
      });
      const missing = missingTransferChunks(await file.progress());
      if (missing.length !== 0) return { missing, complete: false };
    }
    const current = await uploadTarget(replica, request, permissions, active);
    if (!sameReference(current, reference)) throw binaryUnavailable();
    await finishTransfer(file, reference, active);
    return { missing: [], complete: true };
  } finally {
    await file?.close();
  }
};

const serveBinaryPut = async (
  replica,
  client,
  request,
  { permissions, signal, encryption: configured } = {},
) => {
  const { stream, index } = request ?? {};
  if (
    !validTransferStream(stream) ||
    !Number.isSafeInteger(index) ||
    index < 0
  ) {
    throw binarySyncError('Invalid binary PUT request', 400);
  }
  const encryption = syncEncryption(configured);
  const active = transferDeadline(transferSignal(signal, permissions));
  const release = reserveTransfer(client);
  let file;
  let input;
  try {
    input = client.getStream(stream);
    const reference = await uploadTarget(replica, request, permissions, active);
    const id = transferFileId('put', reference);
    file = await replica.binary.open({ id, signal: active });
    const state = await file?.progress();
    if (!state?.manifest || state.sealed) {
      throw binarySyncError('Binary upload is unavailable', 409);
    }
    if (index >= state.manifest.chunks.length) {
      throw binarySyncError('Binary chunk index exceeds the file', 400);
    }
    const { offset, length } = transferChunkRange(state.manifest, index);
    const size = wireTransferSize(length, encryption);
    if (input.id !== stream || input.size !== size) {
      throw binarySyncError('Unexpected binary stream', 400);
    }
    const range = { ...request, offset, length };
    const wire = await readTransferStream(input, size, active);
    const bytes = await decodeTransfer(wire, range, encryption, 'put', active);
    const current = await uploadTarget(replica, request, permissions, active);
    if (!sameReference(current, reference)) throw binaryUnavailable();
    await file.write(bytes, offset, { signal: active });
    active.throwIfAborted();
    return { id: stream, size };
  } catch (error) {
    if (input) await stopBinaryStream(input);
    throw error;
  } finally {
    try {
      await file?.close();
    } finally {
      release();
    }
  }
};

const uploadHandshake = async (api, request, signal) => {
  const reply = await withTransferAbort(transferDeadline(signal), () =>
    api.binaryUpload(request),
  );
  const { missing, complete } = reply ?? {};
  const count = request.manifest.chunks.length;
  if (
    typeof complete !== 'boolean' ||
    !Array.isArray(missing) ||
    missing.length > count ||
    complete !== (missing.length === 0)
  ) {
    throw new Error('Unexpected binary upload status');
  }
  let previous = -1;
  for (const index of missing) {
    if (!Number.isSafeInteger(index) || index <= previous || index >= count) {
      throw new Error('Unexpected binary upload chunk index');
    }
    previous = index;
  }
  return { missing, complete };
};

const sendTransferPut = async (
  client,
  api,
  file,
  request,
  encryption,
  signal,
) => {
  const controller = new AbortController();
  const active = transferDeadline(AbortSignal.any([signal, controller.signal]));
  const { manifest, record, digest, index } = request;
  const { offset, length } = transferChunkRange(manifest, index);
  const range = { record, digest, offset, length };
  const size = wireTransferSize(length, encryption);
  const source = file.read({ offset, length, signal: active });
  const encoded = encodeTransfer(source, range, encryption, 'put', active);
  const stream = client.createStream(digest, size);
  const sent = sendBinaryStream(stream, encoded, {
    length: size,
    signal: active,
  });
  try {
    const put = async () => {
      const result = await api.binaryPut({
        record,
        digest,
        index,
        stream: stream.id,
      });
      checkStreamReceipt(result, stream.id, size);
    };
    await withTransferAbort(active, () => Promise.all([sent, put()]));
  } catch (error) {
    controller.abort(error);
    await sent.catch(() => {});
    throw error;
  }
};

const uploadBinary = async (
  replica,
  client,
  api,
  target,
  { permissions, signal, concurrency, progress, encryption: configured } = {},
) => {
  const { record, reference: expected } = target ?? {};
  const resource = { record, digest: expected?.digest };
  const active = transferSignal(signal, permissions);
  const encryption = syncEncryption(configured);
  active.throwIfAborted();
  const reference = await currentTransferReference(
    replica,
    resource,
    permissions,
    'read',
  );
  if (!sameReference(expected, reference)) throw binaryUnavailable();
  const file = await replica.binary.open({ reference, signal: active });
  try {
    const manifest = await file.manifest();
    const request = { ...resource, manifest };
    const { missing, complete } = await uploadHandshake(api, request, active);
    if (complete) return reference;
    await transferBinaryChunks(
      missing,
      manifest.chunks.length,
      (index, signal) =>
        sendTransferPut(
          client,
          api,
          file,
          { ...request, index },
          encryption,
          signal,
        ),
      { signal: active, concurrency, progress },
    );
    const result = await uploadHandshake(api, request, active);
    if (!result.complete) throw new Error('Incomplete binary upload');
    active.throwIfAborted();
    return reference;
  } finally {
    await file.close();
  }
};

const syncBinaryPins = async (replica, client, api, pins, options = {}) => {
  const { permissions, signal, onError } = options;
  const active = transferSignal(signal, permissions);
  let available = 0;
  let failed = 0;
  for await (const target of pins) {
    active.throwIfAborted();
    try {
      await fetchBinary(replica, client, api, target, {
        ...options,
        signal: active,
      });
      available++;
    } catch (error) {
      active.throwIfAborted();
      failed++;
      onError?.(error, target);
    }
  }
  active.throwIfAborted();
  return { available, failed };
};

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
  return calculateHash([
    'globalstorage-record-v1',
    id,
    entity,
    scope,
    strategy,
    resource ?? null,
    parents ?? [],
    canonicalize(record.provenance ?? null),
    deleted,
    canonicalize(state),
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
  data: record.deleted
    ? null
    : structuredClone(
        record.strategy === 'immutable' && record.resource === undefined
          ? record.state
          : materialize(record.state),
      ),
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

const validRecordData = ({ resource, strategy, state }, validVersionBody) => {
  if (resource !== undefined) return validVersionBody(state);
  if (strategy !== 'immutable') return isDelta(state);
  return (
    state !== null &&
    typeof state === 'object' &&
    !Array.isArray(state) &&
    isJson(state, 0)
  );
};

const validState = (record, validVersionBody) => {
  if (record === null || typeof record !== 'object') return false;
  return (
    validRecordIdentity(record) &&
    validRevisionLinks(record) &&
    typeof record.deleted === 'boolean' &&
    validRecordData(record, validVersionBody) &&
    isRevision(record.revision) &&
    (record.provenance === undefined || isJson(record.provenance, 0))
  );
};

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

const fieldSelector = (field) => {
  if (field === 'id') return (record) => record.id;
  const path = pathOf(field === 'data.id' ? 'id' : field);
  return (record) => fieldOf(record.data, path);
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
  const header = [];
  const body = [];
  for (const { field, op, value } of filters) {
    const validValue =
      op === 'exists' ? typeof value === 'boolean' : scalar(value);
    if (!OPERATORS.has(op) || !validValue) {
      throw new TypeError('Invalid filter');
    }
    const select = fieldSelector(field);
    const predicates = field === 'id' ? header : body;
    predicates.push((record) => matches(select(record), op, value));
  }
  return { header, body };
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
  #offset;
  #count;
  #rows = [];
  #more = false;
  entity;
  scope;
  includeDeleted;

  constructor(options) {
    const { entity, scope, includeDeleted = false, filters = [] } = options;
    const { limit = 50, offset = 0, sort } = options;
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
    if (
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      !Number.isSafeInteger(offset + limit)
    ) {
      throw new RangeError('Invalid query offset');
    }
    this.entity = entity;
    this.scope = scope;
    this.#offset = offset;
    this.#count = offset + limit;
    this.includeDeleted = includeDeleted === true;
    this.#filters = compileFilters(filters);
    if (sort !== undefined && sort.order !== 'asc' && sort.order !== 'desc') {
      throw new TypeError('Invalid query sort order');
    }
    this.#sort = sort === undefined ? null : fieldSelector(sort.field);
    this.#direction = sort?.order === 'desc' ? -1 : 1;
  }

  includes(header) {
    return (
      (this.entity === undefined || header.entity === this.entity) &&
      (this.scope === undefined || header.scope === this.scope) &&
      (this.includeDeleted || !header.deleted) &&
      this.#filters.header.every((match) => match(header))
    );
  }

  canSkipBody(header) {
    if (this.#sort !== null || !this.#more) return false;
    return header.id > this.#rows.at(-1).id;
  }

  add(record) {
    if (!this.#filters.body.every((match) => match(record))) return;
    const value = this.#sort?.(record);
    const sort = scalar(value) ? value : undefined;
    const row = { id: record.id, sort, record };
    const direction = this.#direction;
    const rows = this.#rows;
    let low = 0;
    let high = rows.length;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      if (compareRows(rows[middle], row, direction) < 0) low = middle + 1;
      else high = middle;
    }
    const count = this.#count;
    if (low < count) rows.splice(low, 0, row);
    if (rows.length > count) {
      rows.pop();
      this.#more = true;
    } else if (low === count) {
      this.#more = true;
    }
  }

  result() {
    const records = this.#rows.slice(this.#offset).map(({ record }) => record);
    const nextOffset = this.#more ? this.#count : null;
    return { records, nextOffset };
  }
}

const isSyncCursor = (cursor) => cursor === '' || isRevision(cursor);

// record-files.js

const FORMAT = 2;
const INDEX_FORMAT = 1;
const META = 'meta.json';
const POSITION = 'position.json';
const CATALOG_LIMIT = 32 * 1024;
const POSITION_LIMIT = 4096;
const RECORD_LIMIT = 1024 * 1024;
const INDEX_LIMIT = 8 * RECORD_LIMIT;
const BATCH_LIMIT = 64;
const PARTITION = /^[a-f0-9]{2}$/;
const RECORD_FILE = /^[a-f0-9]{64}\.json$/;
const JOURNAL_FILE = /^recent-(\d+)\.json$/;
const SEGMENTS = 16;
const SEGMENT_LIMIT = 2 * RECORD_LIMIT;
const SEGMENT_AGE = 10 * 60 * 1000;

const textEncoder = new TextEncoder();
const textSize = (text) => textEncoder.encode(text).byteLength;
const fileOf = (key) => `${key}.json`;
const headLocation = async (resource) => {
  const key = await calculateHash(resource);
  return [`indexes/heads/${key.slice(0, 2)}`, fileOf(key)];
};

const encode = (value, limit) => {
  const raw = JSON.stringify(value);
  if (textSize(raw) > limit) throw new RangeError('Storage file is too large');
  return raw;
};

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

const validHeader = (value) => {
  if (typeof value !== 'object' || value === null) return false;
  const { id, key, entity, scope, generation, deleted, revision, sync } = value;
  return (
    isRecordId(id) &&
    isRevision(key) &&
    isRecordId(entity) &&
    typeof scope === 'string' &&
    scope.length <= 128 &&
    validGeneration(generation) &&
    generation > 0 &&
    typeof deleted === 'boolean' &&
    typeof sync === 'boolean' &&
    (value.receiveOnly === undefined ||
      (value.receiveOnly === true && !sync)) &&
    isRevision(revision)
  );
};

const headerOf = ({
  id,
  key,
  entity,
  scope,
  deleted,
  sync,
  resource,
  parents,
  evicted,
}) => {
  const header = { id, key, entity, scope, deleted, sync };
  if (resource !== undefined) {
    header.resource = resource;
    header.parents = parents;
  }
  if (evicted) header.evicted = true;
  return header;
};

const liveRevision = (value) =>
  value?.resource !== undefined && !value.deleted && !value.evicted;

const positionOf = ({ generation, clock, journalFloor }) => ({
  generation,
  clock,
  journalFloor,
});

const validPosition = (value) =>
  value &&
  validGeneration(value.generation) &&
  validGeneration(value.clock) &&
  validGeneration(value.journalFloor) &&
  value.journalFloor <= value.generation;

const validMeta = (meta) =>
  meta?.format === FORMAT && isRecordId(meta.id) && validPosition(meta);

const validCatalog = (indexes) =>
  indexes &&
  typeof indexes === 'object' &&
  !Array.isArray(indexes) &&
  Object.entries(indexes).every(
    ([shard, digest]) => PARTITION.test(shard) && isRevision(digest),
  );

const segmentFile = (generation, slots) => `recent-${generation % slots}.json`;

const recentLimits = (options) => {
  const {
    segments = SEGMENTS,
    segmentBytes = SEGMENT_LIMIT,
    ageMs = SEGMENT_AGE,
  } = options ?? {};
  if (![segments, segmentBytes, ageMs].every(validGeneration)) {
    throw new RangeError('Invalid recent state cache limits');
  }
  return { segments, segmentBytes, ageMs };
};

class RecordFiles {
  #path;
  #meta = null;
  #release = null;
  #opening = null;
  #closed = false;
  #failure = null;
  #writing = null;
  #active = null;
  #repairs = new Map();
  #cache = new Map();
  #cacheSize;
  #recordBytes;
  #indexBytes;
  #validate;
  #recent;

  constructor(path, recent, options = {}) {
    const {
      cacheSize = 64,
      recordBytes = RECORD_LIMIT,
      indexBytes = INDEX_LIMIT,
      validate,
    } = options;
    if (typeof path !== 'string' || path === '') {
      throw new TypeError('A record storage path is required');
    }
    if (!validGeneration(cacheSize)) {
      throw new RangeError('Invalid record cache size');
    }
    if (
      ![recordBytes, indexBytes].every(validGeneration) ||
      recordBytes === 0 ||
      indexBytes === 0
    ) {
      throw new RangeError('Invalid record file size limits');
    }
    this.#path = path;
    this.#recent = recentLimits(recent);
    this.#cacheSize = cacheSize;
    this.#recordBytes = recordBytes;
    this.#indexBytes = indexBytes;
    this.#validate = validate;
  }

  get meta() {
    const { id, generation, clock } = this.#meta;
    return { id, generation, clock };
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
      const raw = await this.#read('', META, CATALOG_LIMIT);
      const meta = raw === null ? await this.#initialize() : JSON.parse(raw);
      if (!validMeta(meta)) throw new Error('Unsupported record metadata');
      if (meta.indexFormat === INDEX_FORMAT) {
        if (!validCatalog(meta.indexes)) {
          throw new Error('Corrupt record index catalog');
        }
        this.#meta = {
          format: FORMAT,
          indexFormat: INDEX_FORMAT,
          id: meta.id,
          indexes: meta.indexes,
          ...positionOf(meta),
        };
      } else {
        this.#meta = await this.#rebuildCatalog(meta);
      }
      const rawPosition = await this.#read('', POSITION, POSITION_LIMIT);
      if (rawPosition !== null) await this.#recover(JSON.parse(rawPosition));
      await this.#trimJournal();
      return this;
    } catch (error) {
      await this.#release();
      this.#release = null;
      throw error;
    }
  }

  async #initialize() {
    const legacy = await this.#read('log', '0.json', this.#recordBytes);
    if (legacy !== null) throw new Error('Unsupported replica log format');
    for await (const name of fsi.entries(this.#dir('records'))) {
      if (PARTITION.test(name)) throw new Error('Missing record metadata');
    }
    const meta = {
      format: FORMAT,
      indexFormat: INDEX_FORMAT,
      id: generateUUID(),
      generation: 0,
      clock: 0,
      indexes: {},
      journalFloor: 0,
    };
    await this.#savePosition(meta, true);
    return meta;
  }

  async #rebuildCatalog({ id, generation, clock }) {
    const meta = {
      format: FORMAT,
      indexFormat: INDEX_FORMAT,
      id,
      generation,
      clock,
      journalFloor: generation,
      indexes: {},
    };
    for await (const shard of fsi.entries(this.#dir('records'))) {
      if (!PARTITION.test(shard)) continue;
      const { digest } = await this.#rebuildShard(shard, generation);
      meta.indexes[shard] = digest;
    }
    await this.#savePosition(meta, true);
    return meta;
  }

  async #recover(position) {
    if (!validPosition(position)) throw new Error('Corrupt record position');
    if (position.generation < this.#meta.generation) return;
    const { pending } = position;
    this.#meta = { ...this.#meta, ...positionOf(position) };
    if (pending === undefined) return;
    const { key, clock, indexed, removed, resource } = pending;
    const generation = position.generation + 1;
    if (
      !isRevision(key) ||
      !validGeneration(clock) ||
      !validGeneration(generation) ||
      typeof indexed !== 'boolean' ||
      typeof removed !== 'boolean' ||
      (resource !== undefined && (!indexed || !isRecordId(resource)))
    ) {
      throw new Error('Corrupt record mutation marker');
    }
    const record = await this.#readRecord(key);
    if (record?.generation > generation) {
      throw new Error('Record generation exceeds recovered state');
    }
    const published = removed
      ? record === null
      : record?.generation === generation;
    if (!published) {
      await this.#savePosition(this.#meta, false);
      return;
    }
    const meta = { ...this.#meta, generation, clock, journalFloor: generation };
    if (indexed) {
      const shard = key.slice(0, 2);
      const { digest, entries } = await this.#rebuildShard(shard, generation);
      meta.indexes = { ...meta.indexes, [shard]: digest };
      if (resource !== undefined) {
        const heads = await this.#headsFromRecords(resource, {
          shard,
          entries,
        });
        await this.#writeHeads(
          resource,
          await this.#encodeHeads(resource, heads),
        );
      }
    }
    await this.#savePosition(meta, indexed);
    this.#meta = meta;
  }

  async #trimJournal() {
    const { segments, segmentBytes, ageMs } = this.#recent;
    const slots = segmentBytes && ageMs ? segments : 0;
    const dir = this.#dir('sync');
    for await (const name of fsi.entries(dir)) {
      const match = JOURNAL_FILE.exec(name);
      if (match && Number(match[1]) >= slots) {
        await fsi.removeDurable(dir, name);
      }
    }
  }

  async close() {
    this.#closed = true;
    await this.#opening?.catch(() => {});
    await this.#writing?.catch(() => {});
    await Promise.allSettled(this.#repairs.values());
    this.#cache.clear();
    const release = this.#release;
    this.#release = null;
    await release?.();
  }

  #check() {
    if (this.#closed) throw new Error('Record files are closed');
    if (this.#failure) throw this.#failure;
  }

  #remember(record) {
    if (this.#cacheSize === 0 || record === null) return;
    const { id } = record;
    this.#cache.delete(id);
    this.#cache.set(id, record);
    if (this.#cache.size > this.#cacheSize) {
      this.#cache.delete(this.#cache.keys().next().value);
    }
  }

  async get(id) {
    if (!isRecordId(id)) throw new TypeError('Invalid record ID');
    await this.open();
    this.#check();
    const cached = this.#cache.get(id);
    if (cached !== undefined) {
      this.#remember(cached);
      return cached;
    }
    const key = await calculateHash(id);
    return this.#stableRead(
      key.slice(0, 2),
      async () => {
        const record = await this.#readRecord(key);
        if (record !== null && record.id !== id) {
          throw new Error('Record ID collision');
        }
        if (record !== null && record.generation > this.#meta.generation) {
          throw new Error('Record generation exceeds committed state');
        }
        return record;
      },
      (record) => this.#remember(record),
      true,
    );
  }

  async headers(after = '', limit = 100, entity, resource) {
    if (after !== '' && !isRevision(after)) {
      throw new TypeError('Invalid record header boundary');
    }
    if (!Number.isSafeInteger(limit) || limit < 1) {
      throw new RangeError('Invalid header count');
    }
    if (entity !== undefined && !isRecordId(entity)) {
      throw new TypeError('Invalid query entity');
    }
    if (resource !== undefined && !isRecordId(resource)) {
      throw new TypeError('Invalid query resource');
    }
    await this.open();
    this.#check();
    for (;;) {
      const generation = this.#meta.generation;
      const headers = await this.#readHeaders(after, limit, entity, resource);
      this.#check();
      if (generation === this.#meta.generation) return headers;
    }
  }

  async #readHeaders(after, limit, entity, resource) {
    const headers = [];
    const start = after.slice(0, 2);
    for (const shard of Object.keys(this.#meta.indexes).sort()) {
      if (shard < start) continue;
      const entries = await this.#readShard(shard);
      for (const entry of entries) {
        if (entry.key <= after) continue;
        if (entity !== undefined && entity !== entry.entity) continue;
        if (resource !== undefined && resource !== entry.resource) continue;
        headers.push(entry);
        if (headers.length === limit) return headers;
      }
    }
    return headers;
  }

  async revisionHeads(resource) {
    if (!isRecordId(resource)) throw new TypeError('Invalid revision resource');
    await this.open();
    for (;;) {
      this.#check();
      const active = this.#active;
      if (active?.resource === resource) {
        await active.done;
        continue;
      }
      const generation = this.#meta.generation;
      const { heads } = await this.#readHeads(resource);
      this.#check();
      if (
        this.#active?.resource !== resource &&
        generation === this.#meta.generation
      ) {
        return [...heads].sort();
      }
    }
  }

  async #encodeHeads(resource, { heads, missing }) {
    const index = {
      resource,
      heads: [...heads].sort(),
      missing: [...missing].sort(),
    };
    return encode(
      { index, checksum: await calculateHash(index) },
      this.#indexBytes,
    );
  }

  async #writeHeads(resource, raw) {
    const [dir, name] = await headLocation(resource);
    await this.#write(dir, name, raw);
  }

  async #readHeads(resource) {
    const [dir, name] = await headLocation(resource);
    try {
      const raw = await this.#read(dir, name, this.#indexBytes);
      if (raw !== null) {
        const { index, checksum } = JSON.parse(raw);
        if (
          index?.resource === resource &&
          Array.isArray(index.heads) &&
          index.heads.every(isRevision) &&
          Array.isArray(index.missing) &&
          index.missing.every(isRevision) &&
          isRevision(checksum)
        ) {
          const actual = await calculateHash(index);
          if (actual === checksum) {
            return {
              heads: new Set(index.heads),
              missing: new Set(index.missing),
            };
          }
        }
      }
    } catch (error) {
      if (!(
        error instanceof SyntaxError ||
        error instanceof TypeError ||
        error instanceof RangeError
      )) {
        throw error;
      }
    }
    return this.#headsFromRecords(resource);
  }

  async #headsFromRecords(resource, replacement) {
    const ids = new Set();
    const children = new Map();
    const shards = new Set(Object.keys(this.#meta.indexes));
    if (replacement) shards.add(replacement.shard);
    for (const shard of shards) {
      const entries =
        shard === replacement?.shard
          ? replacement.entries
          : await this.#readShard(shard);
      for (const entry of entries) {
        if (entry.resource !== resource || !liveRevision(entry)) continue;
        ids.add(entry.id);
        for (const parent of entry.parents) {
          children.set(parent, (children.get(parent) ?? 0) + 1);
        }
      }
    }
    const parents = new Set(children.keys());
    return {
      heads: ids.difference(parents),
      missing: parents.difference(ids),
      ids,
      children,
    };
  }

  async #addHead(resource, revision) {
    const { heads, missing } = await this.#readHeads(resource);
    if (!missing.delete(revision.id)) heads.add(revision.id);
    for (const id of revision.parents) {
      if (heads.delete(id) || missing.has(id)) continue;
      const parent = await this.get(id);
      if (!liveRevision(parent) || parent.resource !== resource) {
        missing.add(id);
      }
    }
    return { heads, missing };
  }

  async recent(generation, end) {
    if (!validGeneration(generation) || !validGeneration(end)) {
      throw new TypeError('Invalid sync position');
    }
    await this.open();
    this.#check();
    const meta = this.#meta;
    if (generation > end || end > meta.generation) return null;
    if (generation === end) return [];
    const next = generation + 1;
    const { segments, segmentBytes, ageMs } = this.#recent;
    if (
      !segments ||
      !segmentBytes ||
      !ageMs ||
      generation < meta.journalFloor ||
      next <= meta.generation - segments
    ) {
      return null;
    }
    let entry;
    let checksum;
    try {
      const name = segmentFile(next, segments);
      const raw = await this.#read('sync', name, segmentBytes);
      if (raw !== null) ({ entry, checksum } = JSON.parse(raw));
    } catch {
      entry = null;
    }
    this.#check();
    if (
      generation < this.#meta.journalFloor ||
      entry?.generation !== next ||
      !validGeneration(entry.created) ||
      Date.now() - entry.created > ageMs ||
      !Array.isArray(entry.records) ||
      entry.records.length > 1 ||
      !isRevision(checksum)
    ) {
      return null;
    }
    const actual = await calculateHash(entry);
    this.#check();
    if (actual !== checksum || generation < this.#meta.journalFloor) {
      return null;
    }
    return entry.records;
  }

  async commit(record, clock, journalEnvelope, { signal } = {}) {
    if (!isRecordId(record?.id)) throw new TypeError('Invalid record ID');
    if (!validGeneration(clock)) throw new TypeError('Invalid replica clock');
    await this.open();
    this.#check();
    if (this.#writing) throw new Error('Record writes must be serialized');
    this.#writing = this.#change(record.id, record, {
      clock,
      envelope: journalEnvelope,
      signal,
    });
    try {
      return await this.#writing;
    } finally {
      this.#writing = null;
    }
  }

  async #change(id, record, { clock, envelope, signal, heads }) {
    signal?.throwIfAborted();
    const before = this.#meta;
    const generation = before.generation + 1;
    if (!validGeneration(generation)) {
      throw new RangeError('Generation overflow');
    }
    let previous = this.#cache.get(id);
    const key = previous ? previous.key : await calculateHash(id);
    const shard = key.slice(0, 2);
    let existing;
    if (!previous) {
      existing = await this.#readShard(shard);
      previous = existing.find((entry) => entry.key === key);
      if (previous && previous.id !== id) {
        throw new Error('Record ID collision');
      }
    }
    if (!record && !previous) return null;

    const next = record && { ...record, format: FORMAT, key, generation };
    if (next && !validHeader(next)) {
      throw new TypeError('Invalid record header');
    }
    if (previous && next && previous.resource !== next.resource) {
      throw new Error('Record resource cannot change');
    }
    const raw = next ? encode(next, this.#recordBytes) : null;
    const header = next ? headerOf(next) : null;
    const indexed =
      !previous ||
      !next ||
      JSON.stringify(headerOf(previous)) !== JSON.stringify(header);
    let indexRaw;
    let entries;
    let indexes = before.indexes;
    if (indexed) {
      const current =
        existing === undefined ? await this.#readShard(shard) : existing;
      entries = current.slice();
      const at = entries.findIndex((entry) => entry.key === key);
      if (at !== -1 && entries[at].id !== id) {
        throw new Error('Record ID collision');
      }
      if (!next) {
        if (at !== -1) entries.splice(at, 1);
      } else if (at === -1) {
        entries.push(header);
        entries.sort(compareKeys);
      } else {
        entries[at] = header;
      }
      indexRaw = encode(entries, this.#indexBytes);
      indexes = { ...indexes, [shard]: await calculateHash(indexRaw) };
    }

    const wasLive = liveRevision(previous);
    const isLive = liveRevision(next);
    const linksChanged =
      wasLive &&
      isLive &&
      JSON.stringify(previous.parents) !== JSON.stringify(next.parents);
    const resource =
      wasLive !== isLive || linksChanged
        ? (next ?? previous).resource
        : undefined;
    let headRaw;
    if (resource !== undefined) {
      if (heads === undefined) {
        heads = wasLive
          ? await this.#headsFromRecords(resource, { shard, entries })
          : await this.#addHead(resource, next);
      }
      headRaw = await this.#encodeHeads(resource, heads);
    }

    const nextPosition = {
      generation,
      clock: Math.max(clock, before.clock),
      journalFloor: before.journalFloor,
    };
    // Body changes only update the position checkpoint.
    const marker = {
      ...positionOf(before),
      pending: {
        key,
        clock: nextPosition.clock,
        indexed,
        removed: raw === null,
        resource,
      },
    };
    const markerRaw = encode(marker, POSITION_LIMIT);
    const journal =
      raw === null ? null : await this.#journalText(generation, envelope);
    const meta = { ...before, ...nextPosition, indexes };
    while (this.#repairs.has(shard)) await this.#repairs.get(shard);
    this.#check();
    signal?.throwIfAborted();

    const { promise: done, resolve } = Promise.withResolvers();
    this.#active = { shard, resource, done };
    let published = false;
    try {
      await this.#write('', POSITION, markerRaw);
      signal?.throwIfAborted();
      const [dir, name] = recordLocation(key);
      if (raw === null) await fsi.removeDurable(this.#dir(dir), name);
      else await this.#write(dir, name, raw, signal);
      published = true;
      if (indexed) await this.#write('indexes', fileOf(shard), indexRaw);
      if (headRaw !== undefined) await this.#writeHeads(resource, headRaw);
      const journaled =
        journal === null
          ? false
          : await this.#writeJournal(
              segmentFile(generation, this.#recent.segments),
              journal,
            );
      if (!journaled) meta.journalFloor = generation;
      await this.#savePosition(meta, indexed);
      this.#meta = meta;
      if (next) this.#remember(next);
      else this.#cache.delete(previous.id);
      return next;
    } catch (error) {
      // The FSI checks cancellation before publishing the record replacement.
      if (published || !signal?.aborted || error !== signal.reason) {
        this.#failure = error;
      }
      throw error;
    } finally {
      this.#active = null;
      resolve();
    }
  }

  async #savePosition(meta, indexed) {
    if (indexed) {
      await this.#write('', META, encode(meta, CATALOG_LIMIT));
    } else {
      await this.#write('', POSITION, encode(positionOf(meta), POSITION_LIMIT));
    }
  }

  async #journalText(generation, envelope) {
    const { segments, segmentBytes, ageMs } = this.#recent;
    if (!segments || !segmentBytes || !ageMs) return null;
    const entry = {
      generation,
      created: Date.now(),
      records: envelope === null || envelope === undefined ? [] : [envelope],
    };
    const checksum = await calculateHash(entry);
    const text = JSON.stringify({ entry, checksum });
    return textSize(text) <= segmentBytes ? text : null;
  }

  async prune(resource, ids) {
    if (
      !isRecordId(resource) ||
      !Array.isArray(ids) ||
      !ids.every(isRevision)
    ) {
      throw new TypeError('Invalid revision pruning set');
    }
    await this.open();
    this.#check();
    if (this.#writing) throw new Error('Record writes must be serialized');
    this.#writing = this.#prune(resource, ids);
    try {
      await this.#writing;
    } finally {
      this.#writing = null;
    }
  }

  async #prune(resource, ids) {
    const keys = new Set(ids);
    for (const id of keys) {
      const record = await this.get(id);
      if (
        record &&
        (record.resource !== resource || record.strategy !== 'immutable')
      ) {
        throw new Error('Revision does not belong to the resource');
      }
    }
    if (keys.size === 0) return;
    const state = await this.#headsFromRecords(resource);
    for (const id of keys) {
      const previous = await this.get(id);
      if (!previous) continue;
      if (state.ids.delete(id)) {
        state.heads.delete(id);
        if (state.children.has(id)) state.missing.add(id);
        for (const parent of previous.parents) {
          const count = state.children.get(parent) - 1;
          if (count > 0) {
            state.children.set(parent, count);
          } else {
            state.children.delete(parent);
            state.missing.delete(parent);
            if (state.ids.has(parent)) state.heads.add(parent);
          }
        }
      }
      await this.#change(id, null, { clock: this.#meta.clock, heads: state });
    }
  }

  async #writeJournal(name, raw) {
    try {
      await this.#write('sync', name, raw);
      return true;
    } catch {
      return false;
    }
  }

  async #readRecord(key, validate = this.#validate) {
    const [dir, name] = recordLocation(key);
    const raw = await this.#read(dir, name, this.#recordBytes);
    if (raw === null) return null;
    const record = JSON.parse(raw);
    if (
      !validHeader(record) ||
      record.format !== FORMAT ||
      record.key !== key
    ) {
      throw new Error(`Corrupt record ${key}`);
    }
    const actual = await calculateHash(record.id);
    const valid = await validate?.(record);
    if (actual !== key || valid === false) {
      throw new Error(`Corrupt materialized record ${record.id}`);
    }
    return record;
  }

  #stable(shard, digest) {
    this.#check();
    return (
      this.#active?.shard !== shard && this.#meta.indexes[shard] === digest
    );
  }

  async #stableRead(shard, read, accept = () => {}, trackPosition = false) {
    for (;;) {
      this.#check();
      const active = this.#active;
      if (active?.shard === shard) {
        await active.done;
        continue;
      }
      const digest = this.#meta.indexes[shard];
      const generation = this.#meta.generation;
      const stable = () =>
        this.#stable(shard, digest) &&
        (!trackPosition || generation === this.#meta.generation);
      let value;
      try {
        value = await read(digest);
      } catch (error) {
        if (stable()) throw error;
        continue;
      }
      if (stable()) {
        accept(value);
        return value;
      }
    }
  }

  #readShard(shard) {
    return this.#stableRead(shard, async (digest) => {
      if (digest === undefined) return [];
      let raw = null;
      try {
        raw = await this.#read('indexes', fileOf(shard), this.#indexBytes);
      } catch (error) {
        if (!(error instanceof RangeError || error instanceof TypeError)) {
          throw error;
        }
      }
      const actual = raw === null ? null : await calculateHash(raw);
      if (actual === digest) {
        return JSON.parse(raw);
      }
      if (!this.#stable(shard, digest)) return [];
      if (!this.#repairs.has(shard)) {
        const repair = this.#repair(shard, digest).finally(() => {
          this.#repairs.delete(shard);
        });
        this.#repairs.set(shard, repair);
      }
      return this.#repairs.get(shard);
    });
  }

  async #repair(shard, digest) {
    const { entries } = await this.#rebuildShard(
      shard,
      this.#meta.generation,
      digest,
    );
    return entries;
  }

  async #rebuildShard(shard, generation, expected) {
    const entries = await this.#scan(shard, generation);
    const raw = encode(entries, this.#indexBytes);
    const digest = await calculateHash(raw);
    if (expected !== undefined && digest !== expected) {
      throw new Error(`Records do not match committed index ${shard}`);
    }
    await this.#write('indexes', fileOf(shard), raw);
    return { entries, digest };
  }

  async #scan(shard, generation) {
    const prefix = `records/${shard}`;
    const entries = [];
    for await (const part of fsi.entries(this.#dir(prefix))) {
      if (!PARTITION.test(part)) continue;
      for await (const name of fsi.entries(this.#dir(`${prefix}/${part}`))) {
        if (!RECORD_FILE.test(name) || !name.startsWith(shard + part)) continue;
        const record = await this.#readRecord(name.slice(0, -5), null);
        if (record === null) continue;
        if (record.generation > generation) {
          throw new Error('Record generation exceeds committed state');
        }
        entries.push(headerOf(record));
      }
    }
    return entries.sort(compareKeys);
  }

  #dir(dir) {
    return dir === '' ? this.#path : `${this.#path}/${dir}`;
  }

  async #read(dir, name, limit) {
    const raw = await fsi.readDurable(this.#dir(dir), name, limit);
    return raw === '' ? null : raw;
  }

  #write(dir, name, text, signal) {
    return fsi.writeDurable(this.#dir(dir), name, text, signal);
  }
}

// revisions.js

const encoder = new TextEncoder();
const textBytes = (text) => encoder.encode(text).byteLength;
const jsonBytes = (value) => textBytes(JSON.stringify(value));
const jsonObject = (value) =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const ownField = (object, key) =>
  Object.hasOwn(object, key) ? object[key] : undefined;
const jsonEqual = (a, b) => {
  if (a === b) return true;
  if (jsonObject(a) && jsonObject(b)) {
    const keys = Object.keys(a);
    return (
      keys.length === Object.keys(b).length &&
      keys.every((key) => jsonEqual(a[key], ownField(b, key)))
    );
  }
  return (
    Array.isArray(a) &&
    Array.isArray(b) &&
    JSON.stringify(a) === JSON.stringify(b)
  );
};
const keysOf = (...values) => [...new Set(values.flatMap(Object.keys))].sort();

const comparePath = (a, b) => {
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
  }
  return a.length - b.length;
};

const diffJson = (before, after, path = [], changes = []) => {
  if (jsonObject(before) && jsonObject(after)) {
    for (const key of keysOf(before, after)) {
      diffJson(
        ownField(before, key),
        ownField(after, key),
        [...path, key],
        changes,
      );
    }
  } else if (!jsonEqual(before, after)) {
    changes.push(after === undefined ? [path] : [path, after]);
  }
  return changes;
};

const validateChanges = (changes) => {
  if (!Array.isArray(changes)) throw new TypeError('Invalid revision changes');
  let previous;
  for (const change of changes) {
    if (!Array.isArray(change) || change.length < 1 || change.length > 2) {
      throw new TypeError('Invalid revision change');
    }
    const [path, value] = change;
    if (
      !Array.isArray(path) ||
      path.length > 33 ||
      [...path].some(
        (key) => typeof key !== 'string' || !isJson({ [key]: null }, 0),
      ) ||
      (change.length === 1 && path.length === 0) ||
      (change.length === 2 && !isJson(value, path.length))
    ) {
      throw new TypeError('Invalid revision change value or path');
    }
    if (
      previous &&
      (comparePath(previous, path) >= 0 ||
        comparePath(previous, path.slice(0, previous.length)) === 0)
    ) {
      throw new TypeError('Overlapping or unordered revision changes');
    }
    previous = path;
  }
};

const applyChanges = (data, changes) => {
  for (const change of changes) {
    const [path, value] = change;
    if (path.length === 0) return structuredClone(value);
    let target = data;
    for (let i = 0; i < path.length - 1 && jsonObject(target); i++) {
      target = ownField(target, path[i]);
    }
    if (!jsonObject(target)) {
      throw Object.assign(new Error('Revision change needs an object'), {
        code: 'ERR_REVISION_CHANGE_INVALID',
      });
    }
    const key = path.at(-1);
    if (change.length === 1) delete target[key];
    else target[key] = structuredClone(value);
  }
  return data;
};

const CONFLICT = Symbol('revision conflict');

const mergeJson = (base, left, right) => {
  if (jsonEqual(left, right)) return left;
  if (jsonEqual(base, left)) return right;
  if (jsonEqual(base, right)) return left;
  if (!jsonObject(base) || !jsonObject(left) || !jsonObject(right)) {
    return CONFLICT;
  }
  const merged = {};
  for (const key of keysOf(base, left, right)) {
    const value = mergeJson(
      ownField(base, key),
      ownField(left, key),
      ownField(right, key),
    );
    if (value === CONFLICT) return CONFLICT;
    if (value !== undefined) merged[key] = value;
  }
  return merged;
};

const orderParents = (parents) => {
  if (!Array.isArray(parents) || parents.length > PARENT_LIMIT) {
    throw new TypeError('Invalid revision parents');
  }
  const ordered = [...parents];
  if (!ordered.every(isRevision) || new Set(ordered).size !== ordered.length) {
    throw new TypeError('Invalid revision parents');
  }
  return ordered.sort();
};

const hasSnapshot = (revision) => Object.hasOwn(revision, 'snapshot');

const isRevisionBody = (body) => {
  if (!jsonObject(body) || Object.keys(body).length !== 1) return false;
  if (hasSnapshot(body)) return isJson(body.snapshot, 0);
  if (!Object.hasOwn(body, 'changes')) return false;
  try {
    validateChanges(body.changes);
    return true;
  } catch (error) {
    if (error instanceof TypeError) return false;
    throw error;
  }
};

const revisionId = (resource, parents, provenance, body) =>
  calculateHash([
    'globalstorage-revision-v1',
    resource,
    parents,
    provenance === undefined ? [] : [provenance],
    body,
  ]);

const missingParent = (id) =>
  Object.assign(new Error(`Missing revision parent ${id}`), {
    code: 'ERR_REVISION_PARENT_MISSING',
    revision: id,
  });

const reconstructionLimit = () =>
  Object.assign(new RangeError('Revision reconstruction limit exceeded'), {
    code: 'ERR_REVISION_RECONSTRUCTION_LIMIT',
  });

const unresolved = (error) =>
  error.code === 'ERR_REVISION_PARENT_MISSING' ||
  error.code === 'ERR_REVISION_CHANGE_INVALID' ||
  error.code === 'ERR_REVISION_RECONSTRUCTION_LIMIT';

const topological = (graph) => {
  const pending = new Map();
  const children = new Map();
  const ordered = [];
  for (const id of [...graph.keys()].sort()) {
    let count = 0;
    for (const parent of graph.get(id).parents) {
      if (!graph.has(parent)) continue;
      if (!children.has(parent)) children.set(parent, []);
      children.get(parent).push(id);
      count++;
    }
    pending.set(id, count);
    if (count === 0) ordered.push(id);
  }
  for (const id of ordered) {
    for (const child of children.get(id) ?? []) {
      const count = pending.get(child) - 1;
      pending.set(child, count);
      if (count === 0) ordered.push(child);
    }
  }
  if (ordered.length !== graph.size) {
    throw new Error('Revision graph has a cycle');
  }
  return ordered;
};

const graphHeads = (graph) => {
  const heads = new Set(graph.keys());
  for (const { parents } of graph.values()) {
    for (const parent of parents) heads.delete(parent);
  }
  return [...heads].sort();
};

const ancestors = (graph, start, stop) => {
  const seen = new Set();
  const pending = [start];
  while (pending.length > 0) {
    const id = pending.pop();
    if (id === stop || seen.has(id)) continue;
    seen.add(id);
    for (const parent of graph.get(id)?.parents ?? []) pending.push(parent);
  }
  return seen;
};

const commonAncestor = (graph, [left, right]) => {
  const leftAncestors = ancestors(graph, left);
  const rightAncestors = ancestors(graph, right);
  const common = new Set();
  for (const id of leftAncestors) {
    if (rightAncestors.has(id)) common.add(id);
  }
  // A common node's known parents cannot be best common ancestors.
  const best = new Set(common);
  for (const id of common) {
    for (const parent of graph.get(id)?.parents ?? []) best.delete(parent);
  }
  if (best.size !== 1) return null;
  const [base] = best;
  if (!graph.has(base)) return null;
  for (const head of [left, right]) {
    for (const id of ancestors(graph, head, base)) {
      if (!graph.has(id)) return null;
    }
  }
  return base;
};

class Revisions {
  #store;
  #maxDepth;
  #maxDeltaBytes;
  #maxReconstructionBytes;
  #maxRevisionBytes;

  constructor(store, options = {}) {
    const {
      maxDepth = 32,
      maxDeltaBytes = 256 * 1024,
      maxReconstructionBytes = 2 * 1024 * 1024,
      maxRevisionBytes = 1024 * 1024,
    } = options;
    if (
      ![
        maxDepth,
        maxDeltaBytes,
        maxReconstructionBytes,
        maxRevisionBytes,
      ].every((limit) => Number.isSafeInteger(limit) && limit > 0)
    ) {
      throw new RangeError('Invalid revision limits');
    }
    this.#store = store;
    this.#maxDepth = maxDepth;
    this.#maxDeltaBytes = maxDeltaBytes;
    this.#maxReconstructionBytes = maxReconstructionBytes;
    this.#maxRevisionBytes = maxRevisionBytes;
  }

  async get(resource, id) {
    if (!isRecordId(resource) || !isRevision(id)) {
      throw new TypeError('Invalid revision identity');
    }
    const revision = await this.#store.get(resource, id);
    if (revision && (revision.resource !== resource || revision.id !== id)) {
      throw new Error(`Corrupt revision ${id}`);
    }
    return revision ?? null;
  }

  async #graph(resource) {
    if (!isRecordId(resource)) throw new TypeError('Invalid revision resource');
    const graph = new Map();
    for await (const revision of this.#store.entries(resource)) {
      const { id, parents } = revision;
      if (!isRevision(id) || revision.resource !== resource) {
        throw new Error(`Corrupt revision ${id}`);
      }
      graph.set(id, { parents, snapshot: hasSnapshot(revision) });
    }
    return graph;
  }

  async heads(resource) {
    const tips = await this.#store.heads(resource);
    for (const id of tips) {
      const revision = await this.get(resource, id);
      const available = await this.#available(resource, revision);
      if (!available) {
        return this.#heads(resource, await this.#graph(resource));
      }
    }
    return tips;
  }

  async #available(resource, revision) {
    if (!revision) return false;
    try {
      const anchor = hasSnapshot(revision)
        ? revision
        : (await this.#reconstruct(resource, revision)).anchor;
      if (anchor.parents.length > 1) {
        for (const id of anchor.parents) {
          const data = await this.readAvailable(resource, id);
          if (data === undefined) return false;
        }
      }
    } catch (error) {
      if (!unresolved(error)) throw error;
      return false;
    }
    return true;
  }

  async #heads(resource, graph) {
    const covered = new Set();
    const heads = [];
    for (const id of topological(graph).reverse()) {
      const { parents, snapshot } = graph.get(id);
      if (!covered.has(id)) {
        if (!snapshot) {
          const data = await this.readAvailable(resource, id);
          if (data === undefined) continue;
        }
        heads.push(id);
      }
      if (parents.length > 1) {
        const revision = await this.get(resource, id);
        const available = await this.#available(resource, revision);
        if (!available) continue;
      }
      for (const parent of parents) covered.add(parent);
    }
    return heads.sort();
  }

  async *history(resource) {
    const graph = await this.#graph(resource);
    for (const id of topological(graph)) {
      const revision = await this.get(resource, id);
      if (revision) yield revision;
    }
  }

  async #reconstruct(resource, revision) {
    const deltas = [];
    let deltaBytes = 0;
    let current = revision;
    while (!hasSnapshot(current)) {
      const {
        changes,
        parents: [parent],
      } = current;
      deltaBytes += jsonBytes(changes);
      deltas.push(changes);
      if (deltas.length > this.#maxDepth || deltaBytes > this.#maxDeltaBytes) {
        throw reconstructionLimit();
      }
      current = await this.get(resource, parent);
      if (current === null) throw missingParent(parent);
    }
    const snapshotBytes = jsonBytes(current.snapshot);
    if (snapshotBytes + deltaBytes > this.#maxReconstructionBytes) {
      throw reconstructionLimit();
    }
    let data = structuredClone(current.snapshot);
    for (const changes of deltas.reverse()) data = applyChanges(data, changes);
    return {
      data,
      anchor: current,
      depth: deltas.length,
      snapshotBytes,
      deltaBytes,
    };
  }

  async read(resource, id) {
    const revision = await this.get(resource, id);
    let data;
    if (revision !== null) {
      ({ data } = await this.#reconstruct(resource, revision));
    }
    return data;
  }

  async readAvailable(resource, id) {
    let data;
    try {
      data = await this.read(resource, id);
    } catch (error) {
      if (!unresolved(error)) throw error;
    }
    return data;
  }

  async #save(resource, parents, provenance, body) {
    const id = await revisionId(resource, parents, provenance, body);
    const existing = await this.get(resource, id);
    if (existing !== null) return existing;
    const revision = { resource, id, parents, ...body };
    if (provenance !== undefined) revision.provenance = provenance;
    if (jsonBytes(revision) > this.#maxRevisionBytes) {
      throw new RangeError('Revision is too large');
    }
    await this.#store.put(resource, revision);
    return revision;
  }

  async append(resource, value, options = {}) {
    if (!isRecordId(resource)) throw new TypeError('Invalid revision resource');
    const { parent, parents, provenance, forceSnapshot = false } = options;
    if (parent !== undefined && parents !== undefined) {
      throw new TypeError('Specify one parent or a list of parents');
    }
    if (
      !isJson(value, 0) ||
      (provenance !== undefined && !isJson(provenance, 0))
    ) {
      throw new TypeError('Invalid revision JSON');
    }
    const snapshot = canonicalize(value);
    const meta = canonicalize(provenance);
    const explicit = parent === undefined ? parents : [parent];
    let ordered = explicit === undefined ? undefined : orderParents(explicit);
    if (!ordered || ordered.length === 0) {
      const heads = await this.heads(resource);
      if (
        heads.length === 0 &&
        (await this.#store.heads(resource)).length > 0
      ) {
        throw new Error('Revision history is incomplete');
      }
      if (ordered && heads.length > 0) {
        throw new Error('Revision needs a parent');
      }
      if (heads.length > 1) throw new Error('Select a revision parent');
      ordered ??= heads;
    }
    const snapshotBytes = jsonBytes(snapshot);
    if (snapshotBytes > this.#maxReconstructionBytes) {
      throw reconstructionLimit();
    }
    let previous;
    for (const id of ordered) {
      previous = await this.get(resource, id);
      if (previous === null) throw missingParent(id);
    }
    if (ordered.length === 1 && !forceSnapshot) {
      const base = await this.#reconstruct(resource, previous);
      const changes = diffJson(base.data, snapshot);
      const deltaBytes = jsonBytes(changes);
      const accumulated = base.deltaBytes + deltaBytes;
      if (
        base.depth < this.#maxDepth &&
        accumulated <= this.#maxDeltaBytes &&
        accumulated < snapshotBytes &&
        base.snapshotBytes + accumulated <= this.#maxReconstructionBytes
      ) {
        return this.#save(resource, ordered, meta, { changes });
      }
    }
    return this.#save(resource, ordered, meta, { snapshot });
  }

  async ingest(resource, revision, { allowMissing = false } = {}) {
    if (!isRecordId(resource) || revision?.resource !== resource) {
      throw new TypeError('Invalid revision resource');
    }
    const { id, parents, provenance } = revision;
    const ordered = orderParents(parents);
    if (
      !isRevision(id) ||
      ordered.includes(id) ||
      !ordered.every((parent, i) => parent === parents[i]) ||
      (provenance !== undefined && !isJson(provenance, 0)) ||
      hasSnapshot(revision) === Object.hasOwn(revision, 'changes')
    ) {
      throw new TypeError('Invalid revision envelope');
    }
    const meta = canonicalize(provenance);
    let body;
    if (hasSnapshot(revision)) {
      if (!isJson(revision.snapshot, 0)) {
        throw new TypeError('Invalid snapshot');
      }
      body = { snapshot: canonicalize(revision.snapshot) };
    } else {
      if (ordered.length !== 1) throw new TypeError('A delta needs one parent');
      validateChanges(revision.changes);
      body = { changes: canonicalize(revision.changes) };
    }
    const expected = await revisionId(resource, ordered, meta, body);
    if (expected !== id) {
      throw new Error(`Invalid revision digest ${id}`);
    }
    if (
      jsonBytes({ resource, id, parents: ordered, provenance: meta, ...body }) >
      this.#maxRevisionBytes
    ) {
      throw new RangeError('Revision is too large');
    }
    const existing = await this.get(resource, id);
    if (existing !== null) return existing;
    try {
      await this.#reconstruct(resource, { parents: ordered, ...body });
    } catch (error) {
      if (!allowMissing || error.code !== 'ERR_REVISION_PARENT_MISSING') {
        throw error;
      }
    }
    return this.#save(resource, ordered, meta, body);
  }

  async merge(resource, parents) {
    const ordered =
      parents === undefined
        ? await this.heads(resource)
        : orderParents(parents);
    if (ordered.length !== 2) return null;
    const graph = await this.#graph(resource);
    const base = commonAncestor(graph, ordered);
    if (base === null) return null;
    const ancestor = await this.readAvailable(resource, base);
    const left = await this.readAvailable(resource, ordered[0]);
    const right = await this.readAvailable(resource, ordered[1]);
    if (ancestor === undefined || left === undefined || right === undefined) {
      return null;
    }
    const snapshot = mergeJson(ancestor, left, right);
    if (snapshot === CONFLICT) return null;
    return this.append(resource, snapshot, { parents: ordered });
  }

  async compact(resource, { retain = [] } = {}) {
    const graph = await this.#graph(resource);
    const ordered = topological(graph);
    const tips = graphHeads(graph);
    for (const id of tips) {
      const revision = await this.get(resource, id);
      const available = await this.#available(resource, revision);
      if (!available) return [];
    }
    const keep = new Set(retain);
    for (const id of keep) {
      if (!graph.has(id)) throw new Error(`Unknown retained revision ${id}`);
    }
    // Keep descendants of explicitly retained revisions so archived history
    // continues to reach its original heads across snapshot boundaries.
    for (const id of ordered) {
      if (graph.get(id).parents.some((parent) => keep.has(parent))) {
        keep.add(id);
      }
    }
    for (const id of tips) keep.add(id);
    for (const id of ordered.toReversed()) {
      const { parents, snapshot } = graph.get(id);
      if (!keep.has(id)) continue;
      if (!snapshot || parents.length > 1) {
        for (const parent of parents) keep.add(parent);
      }
    }
    const pruned = ordered.filter((id) => !keep.has(id));
    await this.#store.prune(resource, pruned);
    return pruned;
  }
}

// revision-records.js

const HEAD_STAMP = { time: 0, replica: 'globalstorage-heads' };
const HEADER_PAGE = 100;

const isDocument = (value) =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isVersionBody = (state) => {
  if (!isRevisionBody(state)) return false;
  if (Object.hasOwn(state, 'snapshot')) return isDocument(state.snapshot);
  return state.changes.every(([path]) => path.length > 0);
};

const revisionBody = (revision) =>
  Object.hasOwn(revision, 'snapshot')
    ? { snapshot: revision.snapshot }
    : { changes: revision.changes };

const revisionEnvelope = ({ id, resource, parents, provenance, state }) => ({
  id,
  resource,
  parents,
  provenance,
  ...revisionBody(state),
});

const graphOf = (record) => ({
  id: record.resource ?? record.id,
  entity: record.entity,
  scope: record.scope,
});

const policyOf = ({ sync, receiveOnly }) =>
  receiveOnly ? { sync, receiveOnly } : { sync };

const belongsTo = (record, root) =>
  record?.resource === root.id &&
  record.entity === root.entity &&
  record.scope === root.scope &&
  record.strategy === 'immutable' &&
  !record.deleted;

const versionRecord = async (revision, root) => {
  const { id, resource, parents, provenance } = revision;
  const { entity, scope } = root;
  const record = {
    id,
    resource,
    entity,
    scope,
    parents,
    strategy: 'immutable',
    deleted: false,
    ...policyOf(root),
    state: revisionBody(revision),
  };
  if (provenance !== undefined) record.provenance = provenance;
  record.revision = await recordRevision(record);
  return record;
};

// A resource record owns identity and policy. Its revision records are the
// authority for history and heads across partially committed batches.
class RevisionRecords {
  #get;
  #headers;
  #heads;
  #stage;
  #prune;
  #options;

  constructor({ get, headers, heads, stage, prune, options }) {
    this.#get = get;
    this.#headers = headers;
    this.#heads = heads;
    this.#stage = stage;
    this.#prune = prune;
    this.#options = options;
  }

  async *#records(entity, drafts, resource) {
    let after = '';
    for (;;) {
      const page = await this.#headers(after, HEADER_PAGE, entity, resource);
      for (const header of page) {
        if (drafts?.has(header.id)) continue;
        const record = await this.#get(header.id);
        if (record?.resource !== undefined) yield record;
      }
      if (page.length < HEADER_PAGE) break;
      after = page.at(-1).key;
    }
    for (const { record } of drafts?.values() ?? []) {
      if (
        record.resource !== undefined &&
        (!entity || record.entity === entity)
      ) {
        yield record;
      }
    }
  }

  #graph(root, drafts, put) {
    const records = () => this.#records(root.entity, drafts, root.id);
    const store = {
      heads: () => this.#heads(root.id),
      get: async (_resource, id) => {
        const record = await this.#get(id, drafts);
        if (!belongsTo(record, root)) return null;
        return revisionEnvelope(record);
      },
      put: (_resource, revision) => put(revision),
      async *entries() {
        for await (const record of records()) {
          if (belongsTo(record, root)) yield revisionEnvelope(record);
        }
      },
      prune: async (resource, ids) => {
        if (ids.length === 0) return;
        if (!this.#prune) throw new Error('Revision pruning is unavailable');
        await this.#prune(resource, ids);
      },
    };
    return new Revisions(store, this.#options);
  }

  async #stageRoot(record, current, drafts) {
    const root = { ...record, state: {} };
    root.revision = await recordRevision(root);
    if (
      !current ||
      root.revision !== current.revision ||
      root.sync !== current.sync ||
      root.receiveOnly !== current.receiveOnly ||
      JSON.stringify(root.provenance) !== JSON.stringify(current.provenance)
    ) {
      await this.#stage(root, current, drafts);
    }
  }

  #writing(root, drafts) {
    return this.#graph(root, drafts, async (revision) => {
      const previous = await this.#get(revision.id, drafts);
      if (previous) throw new Error('Revision ID is already in use');
      const record = await versionRecord(revision, root);
      await this.#stage(record, previous, drafts);
    });
  }

  async revise(command, current, record, drafts) {
    if (record.strategy !== 'versioned') {
      throw new Error('Record is not versioned');
    }
    const { fields, parents } = command;
    if (!isDocument(fields) || !isJson(fields, 0)) {
      throw new TypeError('Revision fields must be a JSON object');
    }
    const graph = this.#writing(record, drafts);
    let selected = parents;
    if (selected === undefined) {
      selected = await graph.heads(record.id);
      if (selected.length > 1) throw new Error('Select a revision parent');
    }
    await this.#stageRoot(record, current, drafts);
    let forceSnapshot = false;
    if (record.sync && Array.isArray(selected) && selected.length === 1) {
      const predecessor = await this.#get(selected[0], drafts);
      forceSnapshot = predecessor?.sync === false;
    }
    return graph.append(record.id, fields, {
      parents: selected,
      provenance: record.provenance,
      forceSnapshot,
    });
  }

  async receive(record, current, drafts) {
    const { resource, entity, scope } = record;
    if (
      record.deleted ||
      record.id === resource ||
      !isVersionBody(record.state)
    ) {
      throw new Error('Invalid history revision');
    }
    let root = await this.#get(resource, drafts);
    if (root) {
      if (
        root.entity !== entity ||
        root.scope !== scope ||
        root.strategy !== 'versioned' ||
        (!root.sync && !root.receiveOnly && !root.evicted)
      ) {
        throw new Error('History revision conflicts with its resource');
      }
    } else {
      root = {
        id: resource,
        entity,
        scope,
        strategy: 'versioned',
        deleted: false,
        ...policyOf(record),
      };
      await this.#stageRoot(root, null, drafts);
    }
    const graph = this.#graph(root, drafts, async () => {
      if (current) throw new Error('Revision ID is already in use');
      await this.#stage(record, current, drafts);
    });
    return graph.ingest(resource, revisionEnvelope(record), {
      allowMissing: true,
    });
  }

  async current(record, drafts) {
    if (record?.strategy !== 'versioned' || record.deleted) return record;
    const heads = await this.#graph(record, drafts).heads(record.id);
    if (heads.length === 0) return null;
    const root = { ...record, state: assign({ heads }, HEAD_STAMP) };
    root.revision = await recordRevision(root);
    return root;
  }

  async project(record, drafts) {
    if (!record || record.evicted) return null;
    if (record.resource === undefined) {
      const current = await this.current(record, drafts);
      return current ? recordProjection(current) : null;
    }
    const root = graphOf(record);
    const data = await this.#graph(root, drafts).readAvailable(
      root.id,
      record.id,
    );
    if (data === undefined) return null;
    const view = recordProjection({ ...record, state: {} });
    return { ...view, data, historyComplete: true };
  }

  async *history(resource) {
    if (resource === undefined) {
      for await (const record of this.#records()) {
        const view = await this.project(record);
        if (view) yield view;
      }
      return;
    }
    const root = await this.#get(resource);
    if (root?.strategy !== 'versioned') return;
    const graph = this.#graph(root);
    for await (const { id } of graph.history(resource)) {
      const view = await this.project(await this.#get(id));
      if (view) yield view;
    }
  }

  async compact(resource, options) {
    const root = await this.#get(resource);
    if (root?.strategy !== 'versioned') return [];
    return this.#graph(root).compact(resource, options);
  }

  async merge(resource, parents, drafts) {
    const root = await this.#get(resource, drafts);
    if (root?.strategy !== 'versioned' || root.deleted) return null;
    return this.#writing(root, drafts).merge(resource, parents);
  }
}

// encryption.js

const AES_CHUNK_LIMIT = 4 * 1024 * 1024;
const AES_TAG_BYTES = 16;
const AES_BASE64_LIMIT = Math.ceil((AES_CHUNK_LIMIT + AES_TAG_BYTES) / 3) * 4;
const AES_BINARY_BLOCK = 16 * 1024;
const aesEncoder = new TextEncoder();
const aesDecoder = new TextDecoder('utf-8', { fatal: true });

const encryptionParameters = (iv, authenticatedData) => {
  if (!(iv instanceof Uint8Array) || iv.length !== 12) {
    throw new TypeError('Invalid AES-GCM nonce');
  }
  if (!(authenticatedData instanceof Uint8Array)) {
    throw new TypeError('AES-GCM metadata must be bytes');
  }
  return { name: 'AES-GCM', iv, additionalData: authenticatedData };
};

const sealBytes = async (key, nonce, bytes, metadata) => {
  const params = encryptionParameters(nonce, metadata);
  return new Uint8Array(await crypto.subtle.encrypt(params, key, bytes));
};

const openBytes = async (key, nonce, bytes, metadata) => {
  const params = encryptionParameters(nonce, metadata);
  return new Uint8Array(await crypto.subtle.decrypt(params, key, bytes));
};

const encryptChunk = async (key, bytes, metadata) => {
  if (!(bytes instanceof Uint8Array) || bytes.length > AES_CHUNK_LIMIT) {
    throw new RangeError('Invalid AES-GCM plaintext chunk');
  }
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  return { nonce, bytes: await sealBytes(key, nonce, bytes, metadata) };
};

const decryptChunk = async (key, chunk, metadata) => {
  const { nonce, bytes } = chunk;
  if (
    !(bytes instanceof Uint8Array) ||
    bytes.length < AES_TAG_BYTES ||
    bytes.length > AES_CHUNK_LIMIT + AES_TAG_BYTES
  ) {
    throw new RangeError('Invalid AES-GCM ciphertext chunk');
  }
  return openBytes(key, nonce, bytes, metadata);
};

const syncEncryption = (options) => {
  if (options === undefined || options === null) return null;
  const { key, context } = options;
  if (
    key?.algorithm?.name !== 'AES-GCM' ||
    typeof context !== 'string' ||
    context.length === 0 ||
    context.length > 256
  ) {
    throw new TypeError('Invalid synchronization encryption configuration');
  }
  return { key, context };
};

const encodeCipher = (bytes) => {
  const blocks = [];
  for (let i = 0; i < bytes.length; i += AES_BINARY_BLOCK) {
    blocks.push(
      String.fromCharCode(...bytes.subarray(i, i + AES_BINARY_BLOCK)),
    );
  }
  return btoa(blocks.join(''));
};

const decodeCipher = (text) => {
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < bytes.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
};

const syncMetadata = (context, frame) =>
  aesEncoder.encode(JSON.stringify(['globalstorage-sync-v1', context, frame]));

const sealSync = async (encryption, records, frame, signal) => {
  signal?.throwIfAborted();
  if (!encryption) return records;
  const { key, context } = encryption;
  const plain = aesEncoder.encode(JSON.stringify(records));
  const { nonce, bytes } = await encryptChunk(
    key,
    plain,
    syncMetadata(context, frame),
  );
  signal?.throwIfAborted();
  return { nonce: encodeCipher(nonce), ciphertext: encodeCipher(bytes) };
};

const openSync = async (encryption, encoded, frame, signal) => {
  signal?.throwIfAborted();
  if (!encryption) return encoded;
  const { nonce, ciphertext } = encoded ?? {};
  if (
    typeof nonce !== 'string' ||
    nonce.length !== 16 ||
    typeof ciphertext !== 'string' ||
    ciphertext.length > AES_BASE64_LIMIT
  ) {
    throw new TypeError('Invalid encrypted synchronization payload');
  }
  const { key, context } = encryption;
  const plain = await decryptChunk(
    key,
    { nonce: decodeCipher(nonce), bytes: decodeCipher(ciphertext) },
    syncMetadata(context, frame),
  );
  signal?.throwIfAborted();
  return JSON.parse(aesDecoder.decode(plain));
};

// permissions.js

const OPERATIONS = new Set(['read', 'write', 'delete', 'sync']);
const permissionRegistry = Symbol.for('globalstorage.permissionInstances');
globalThis[permissionRegistry] ??= new WeakSet();
const permissionInstances = globalThis[permissionRegistry];

const selection = (values) => {
  if (values === undefined) return null;
  if (
    !Array.isArray(values) ||
    [...values].some((id) => typeof id !== 'string')
  ) {
    throw new TypeError('Permission selections must be arrays of names');
  }
  return new Set(values);
};

const contains = (selected, value) => selected === null || selected.has(value);

const permissionFields = (fields) => {
  if (fields === undefined) return [];
  if (Object.prototype.toString.call(fields) !== '[object Object]') {
    throw new TypeError('Permission fields must be a map of scalar values');
  }
  const entries = Object.entries(fields);
  for (const [, value] of entries) {
    if (
      value !== null &&
      typeof value !== 'string' &&
      typeof value !== 'boolean' &&
      !Number.isFinite(value)
    ) {
      throw new TypeError('Invalid permission field value');
    }
  }
  return entries;
};

const permissionProperty = (target, key) =>
  target !== null && target !== undefined && Object.hasOwn(target, key)
    ? target[key]
    : undefined;

const permissionData = (target) => {
  const state = permissionProperty(target, 'state');
  if (state === undefined) return permissionProperty(target, 'data') ?? {};
  const value = target.strategy === 'mutable' ? materialize(state) : state;
  return value ?? {};
};

const matchesFields = (data, fields) =>
  fields.every(
    ([key, value]) => Object.hasOwn(data, key) && data[key] === value,
  );

class Permissions {
  #rules;
  #controller = new AbortController();
  #signal;

  static [Symbol.hasInstance](value) {
    return permissionInstances.has(value);
  }

  constructor(rules = [], signal) {
    if (!Array.isArray(rules)) throw new TypeError('Invalid permission rules');
    this.#rules = Array.from(
      rules,
      ({ operations, scopes, namespaces, entities, ids, fields }) => {
        if (
          !Array.isArray(operations) ||
          [...operations].some((op) => !OPERATIONS.has(op))
        ) {
          throw new TypeError('Invalid permission operation');
        }
        return {
          operations: new Set(operations),
          scopes: selection(scopes),
          namespaces: selection(namespaces),
          entities: selection(entities),
          ids: selection(ids),
          fields: permissionFields(fields),
        };
      },
    );
    const local = this.#controller.signal;
    this.#signal = signal ? AbortSignal.any([local, signal]) : local;
    permissionInstances.add(this);
  }

  get signal() {
    return this.#signal;
  }

  allows(operation, target, sync = false) {
    this.signal.throwIfAborted();
    const { scope, entity, id, resource } = target;
    let namespace = permissionProperty(target, 'namespace');
    let resolveNamespace = namespace === undefined;
    let data;
    for (const rule of this.#rules) {
      if (
        !rule.operations.has(operation) ||
        (sync && !rule.operations.has('sync')) ||
        !contains(rule.scopes, scope) ||
        !contains(rule.entities, entity) ||
        !contains(rule.ids, resource ?? id)
      ) {
        continue;
      }
      if (rule.namespaces !== null) {
        if (resolveNamespace) {
          data ??= permissionData(target);
          const binary = permissionProperty(data, 'binary');
          namespace = permissionProperty(binary, 'namespace');
          resolveNamespace = false;
        }
        if (!rule.namespaces.has(namespace)) continue;
      }
      if (rule.fields.length === 0) return true;
      data ??= permissionData(target);
      if (matchesFields(data, rule.fields)) return true;
    }
    return false;
  }

  revoke() {
    this.#controller.abort();
  }
}

// replica.js

const EMPTY_STATE = Object.freeze({});
const readAll = () => true;
const permissionSignal = (permissions, signal) => {
  if (!(permissions instanceof Permissions)) {
    throw new TypeError('A permission session is required');
  }
  return signal
    ? AbortSignal.any([permissions.signal, signal])
    : permissions.signal;
};
const SYNC_PAGE = 32;
const MAX_FUTURE_CLOCK = 24 * 60 * 60 * 1000;
const SYNC_BYTES = 2 * 1024 * 1024;
const syncEncoder = new TextEncoder();
const binaryKey = ({ namespace, digest }) => `${namespace}:${digest}`;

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

const deltaPage = (records, position, horizon) => ({
  records,
  cursor: { position, horizon, key: '', mode: 'recent' },
  more: position < horizon,
});

const journalEntry = async (record, previous) => {
  if (!record.sync) return null;
  const wire = wireRecord(record);
  if (record.strategy === 'mutable' && !record.deleted && previous?.sync) {
    wire.state = diff(previous.state, record.state);
    wire.delta = true;
    wire.revision = await recordRevision(wire);
  }
  return wire;
};

const validateFields = (fields) => {
  if (!fields || Array.isArray(fields) || !isJson(fields, 0)) {
    throw new TypeError('Record fields must be JSON values');
  }
  if (typeof fields !== 'object') throw new TypeError('Invalid record fields');
};

class Replica extends Emitter {
  #files;
  #revisions;
  #binary;
  #schema;
  #validate;
  #opening = null;
  #clock = 0;
  #queue = Promise.resolve();
  #queued = 0;
  #closed = false;
  binary;
  revisions;

  constructor(options) {
    super();
    const {
      path,
      strategy = {},
      validate = () => true,
      cacheSize = 64,
      recordBytes,
      recent,
      revisions,
      binary,
    } = options ?? {};
    this.#files = new RecordFiles(path, recent, {
      cacheSize,
      recordBytes,
      validate: async (record) => {
        const revision = validState(record, isVersionBody)
          ? await recordRevision(record)
          : null;
        if (revision !== record.revision) {
          throw new Error(`Corrupt materialized record ${record.id}`);
        }
      },
    });
    this.#revisions = new RevisionRecords({
      get: (id, drafts) =>
        drafts ? this.#current(id, drafts) : this.#fetch(id),
      headers: (...args) => this.#files.headers(...args),
      heads: (resource) => this.#files.revisionHeads(resource),
      stage: (record, previous, drafts) =>
        this.#stage(record, previous, drafts),
      prune: (resource, ids) => this.#files.prune(resource, ids),
      options: revisions,
    });
    this.revisions = Object.freeze({
      history: (id, options) => this.#revisionHistory(id, options),
      merge: (id, parents, policy) => this.#mergeRevisions(id, parents, policy),
      compact: (id, options) => {
        const input = structuredClone(options);
        return this.#run(() => this.#revisions.compact(id, input));
      },
    });
    this.#binary = new BinaryFiles(path, {
      ...binary,
      ready: () => this.#opening ?? this.open(),
    });
    this.binary = Object.freeze({
      open: (options) => this.#openBinary(options),
      reference: (id, options) => this.#binaryReference(id, options),
      publish: (file, command, policy) =>
        this.#publishBinary(file, command, policy),
      link: (source, command, options) =>
        this.#linkBinary(source, command, options),
      pin: async (reference, pinned = true) => {
        const saved = await this.#binary.pin(reference, pinned);
        if (saved && pinned && reference.record) {
          report(this.emit('pin'), this);
        }
        return saved;
      },
      pins: (signal) => this.#binary.pins(signal),
      evict: (reference, { remote } = {}) =>
        remote === true
          ? this.#binary.evict(reference)
          : Promise.resolve(false),
      discard: (reference) => this.#discardBinary(reference),
      gc: () => this.#gcBinary(),
    });
    this.#schema = new Map(Object.entries(strategy));
    this.#validate = validate;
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
    return this;
  }

  async close() {
    this.#closed = true;
    await this.#opening?.catch(() => {});
    await this.#queue;
    await this.#binary.close();
    await this.#files.close();
  }

  async get(id) {
    const record = await this.read(id);
    return record?.data ?? null;
  }

  async state(id) {
    await this.open();
    const record = await this.#revisions.current(await this.#fetch(id));
    return record ? structuredClone(record.state) : null;
  }

  async read(id, permissions) {
    await this.open();
    permissions?.signal.throwIfAborted();
    const record = await this.#fetch(id);
    const view = await this.#revisions.project(record);
    if (view && permissions && !permissions.allows('read', view)) return null;
    return view;
  }

  async query(options = {}, matches = readAll) {
    await this.open();
    const query = new RecordQuery(options);
    const { permissions } = options;
    permissions?.signal.throwIfAborted();
    const indexed = matches === readAll && !permissions;
    let key = '';
    for (;;) {
      const headers = await this.#files.headers(key, 256, query.entity);
      if (headers.length === 0) break;
      for (const header of headers) {
        if (!query.includes(header)) continue;
        if (indexed && query.canSkipBody(header)) continue;
        const record = await this.#fetch(header.id);
        if (!record || record.evicted || !query.includes(record)) continue;
        const view = await this.#revisions.project(record);
        if (!view) continue;
        if (permissions && !permissions.allows('read', view)) continue;
        if (await matches(view)) query.add(view);
      }
      key = headers.at(-1).key;
    }
    permissions?.signal.throwIfAborted();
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

  async *#revisionHistory(id, { permissions, signal } = {}) {
    await this.open();
    const active = permissions ? permissionSignal(permissions, signal) : signal;
    for await (const view of this.#revisions.history(id)) {
      active?.throwIfAborted();
      if (!permissions || permissions.allows('read', view)) yield view;
    }
  }

  #mergeRevisions(id, parents, policy) {
    const predecessors = structuredClone(parents);
    return this.#run(async () => {
      const drafts = new Map();
      const merged = await this.#revisions.merge(id, predecessors, drafts);
      if (merged === null) return null;
      const changes = await this.#commit(drafts, '', policy);
      const view = changes.find((record) => record.id === merged.id);
      return view ?? this.#revisions.project(await this.#fetch(merged.id));
    });
  }

  async #openBinary(options) {
    if (options.record === undefined) return this.#binary.open(options);
    const { record, permissions, sync } = options;
    const signal = permissionSignal(permissions, options.signal);
    const reference = await this.#binaryReference(record, {
      permissions,
      signal,
      sync,
      expectedRevision: options.expectedRevision,
    });
    return this.#binary.open({ reference, signal });
  }

  async #publishBinary(file, command, { signal, permissions } = {}) {
    await this.open();
    const input = structuredClone(command);
    const allowed = (namespace) => {
      if (
        permissions &&
        !permissions.allows('write', {
          ...input,
          scope: input.scope ?? '',
          namespace,
          data: input.fields,
        })
      ) {
        throw new Error('Binary publication was denied');
      }
    };
    if (permissions) {
      signal = permissionSignal(permissions, signal);
      allowed((await file.progress()).namespace);
    }
    const { namespace, digest, size } = await file.seal({ signal });
    allowed(namespace);
    return this.#run(async () => {
      signal?.throwIfAborted();
      const op =
        this.#schema.get(input.entity) === 'versioned' ? 'revise' : 'assign';
      const fields = { ...input.fields, binary: { namespace, digest, size } };
      const drafts = new Map();
      await this.#local({ ...input, op, fields }, drafts);
      const changes = await this.#commit(drafts, '', { signal });
      await file.complete();
      return changes.find((record) => record.id === input.id);
    });
  }

  #linkBinary(source, command, { permissions, signal, expectedRevision } = {}) {
    const input = structuredClone(command);
    return this.#run(async () => {
      const active = permissionSignal(permissions, signal);
      const binary = await this.#binaryReference(source, {
        permissions,
        signal: active,
        expectedRevision,
      });
      const target = {
        ...input,
        namespace: binary.namespace,
        data: input.fields,
      };
      if (!permissions.allows('write', target)) {
        throw new Error('Binary link was denied');
      }
      const file = await this.#binary.open({
        reference: binary,
        signal: active,
      });
      try {
        const drafts = new Map();
        await this.#local(
          { ...input, op: 'assign', fields: { ...input.fields, binary } },
          drafts,
        );
        const [linked] = await this.#commit(drafts, '', { signal: active });
        return linked;
      } finally {
        await file.close();
      }
    });
  }

  async #binaryReference(
    id,
    {
      permissions,
      signal,
      sync = false,
      expectedRevision,
      operation = 'read',
    } = {},
  ) {
    const active = permissionSignal(permissions, signal);
    active.throwIfAborted();
    await this.open();
    const record = await this.#fetch(id);
    if (sync && record) {
      const eligible =
        operation === 'write'
          ? acceptsIncoming(record)
          : await this.#canExchange(record);
      if (!eligible) throw new Error('Binary resource is unavailable');
    }
    const view = await this.#revisions.project(record);
    const reference = view?.data?.binary;
    active.throwIfAborted();
    if (
      !reference ||
      (expectedRevision !== undefined && expectedRevision !== view.revision) ||
      !permissions.allows(
        operation,
        { ...view, namespace: reference.namespace },
        sync,
      )
    ) {
      throw new Error('Binary resource is unavailable');
    }
    return reference;
  }

  async *#binaryReferences() {
    let cursor = '';
    for (;;) {
      const headers = await this.#files.headers(cursor, 256);
      if (headers.length === 0) return;
      for (const { id } of headers) {
        const record = await this.#fetch(id);
        if (!record || record.deleted || record.strategy === 'versioned') {
          continue;
        }
        const view = await this.#revisions.project(record);
        if (!view && record.resource !== undefined) {
          yield null;
          return;
        }
        const binary = view?.data?.binary;
        if (binary) yield binaryKey(binary);
      }
      cursor = headers.at(-1).key;
    }
  }

  #discardBinary(reference) {
    const { namespace, digest, size } = reference;
    return this.#run(async () => {
      const key = binaryKey(reference);
      for await (const used of this.#binaryReferences()) {
        if (used === null || used === key) return false;
      }
      return this.#binary.evict({ namespace, digest, size });
    });
  }

  #gcBinary() {
    return this.#run(async () => {
      const reachable = new Set();
      for await (const key of this.#binaryReferences()) {
        if (key === null) return 0;
        reachable.add(key);
      }
      return this.#binary.gc((reference) =>
        reachable.has(binaryKey(reference)),
      );
    });
  }

  mutate(commands, policy) {
    if (!Array.isArray(commands) || commands.length > BATCH_LIMIT) {
      throw new RangeError('Invalid mutation batch size');
    }
    const input = structuredClone(commands);
    return this.#run(async () => {
      const changes = new Map();
      for (const command of input) {
        const drafts = new Map();
        await this.#local(command, drafts);
        for (const change of await this.#commit(drafts, '', policy)) {
          changes.set(change.id, change);
        }
      }
      return [...changes.values()];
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

  #fetch(id) {
    return this.#files.get(id);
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
    const strategy = this.#schema.get(entity) ?? 'mutable';
    const identity = { id, entity, scope, strategy };
    if (
      !validRecordIdentity(identity) ||
      (current && !sameIdentity(identity, current))
    ) {
      throw new TypeError('Record identity does not match the schema');
    }
    if (expectedRevision !== undefined) {
      const view = await this.#revisions.current(current, drafts);
      if (expectedRevision !== (view?.revision ?? null)) {
        throw new Error('Record revision changed');
      }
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
    }
    if (op === 'revise') {
      await this.#revisions.revise(command, current, record, drafts);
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
      }
    } else if (op !== 'delete' && op !== 'policy') {
      if (strategy === 'versioned') {
        throw new Error('Use a revision for versioned records');
      }
      if (strategy === 'immutable') {
        if (op === 'assign') {
          validateFields(command.fields);
        } else if (op !== 'join' || !isDelta(command.delta)) {
          throw new TypeError('Invalid immutable mutation');
        }
        const fields =
          op === 'assign' ? command.fields : materialize(command.delta);
        record.state = canonicalize(fields);
      } else {
        const data = this.#changeOf(command, record);
        if (!isDelta(data)) throw new TypeError('Invalid record delta');
        record.state = canonicalize(merge(record.state, data));
      }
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

  async #stage(record, previous, drafts) {
    if (!validState(record, isVersionBody)) {
      throw new TypeError('Invalid record state');
    }
    const valid = await this.#validate(structuredClone(wireRecord(record)));
    if (!valid) {
      throw new TypeError('Record failed application validation');
    }
    const time = record.strategy === 'mutable' ? latestTime(record.state) : 0;
    if (!Number.isSafeInteger(time)) {
      throw new RangeError('Invalid record clock');
    }
    this.#clock = Math.max(time, this.#clock);
    const earlier = drafts.get(record.id);
    drafts.set(record.id, {
      record,
      previous: earlier ? earlier.previous : previous,
    });
  }

  async #commit(drafts, origin, policy) {
    const results = new Map();
    const committed = new Map();
    const views = new Map();
    try {
      for (const { record, previous } of drafts.values()) {
        if (
          !previous?.evicted &&
          record.revision === previous?.revision &&
          record.sync === previous.sync &&
          !record.evicted
        ) {
          results.set(record.id, previous);
          continue;
        }
        const journal = await journalEntry(record, previous);
        const written = await this.#files.commit(
          record,
          this.#clock,
          journal,
          policy,
        );
        results.set(written.id, written);
        committed.set(written.id, written);
        if (written.resource !== undefined) {
          const owner = await this.#fetch(written.resource);
          if (owner) {
            results.set(owner.id, owner);
            committed.set(owner.id, owner);
          }
        }
      }
      for (const [id, record] of results) {
        views.set(id, await this.#revisions.project(record));
      }
      return [...views.values()].filter(Boolean);
    } finally {
      const changes = [];
      for (const [id, record] of committed) {
        const view = views.has(id)
          ? views.get(id)
          : await this.#revisions.project(record);
        if (view) changes.push(view);
      }
      if (changes.length > 0) {
        const event = { changes, position: this.position, origin };
        report(this.emit('change', structuredClone(event)), this);
      }
    }
  }

  async exchange(cursor, { permissions, signal } = {}) {
    await this.open();
    if (!(permissions instanceof Permissions)) {
      throw new Error('Outbound synchronization requires permissions');
    }
    const active = permissionSignal(permissions, signal);
    active.throwIfAborted();
    const { mode = 'recent', key = '', position = 0 } = cursor ?? {};
    let { horizon = this.position } = cursor ?? {};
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
      const records = [];
      let bytes = 2;
      let at = position;
      const end = Math.min(position + SYNC_PAGE, horizon);
      while (at < end) {
        const page = await this.#files.recent(at, horizon);
        if (page === null) break;
        const [entry] = page;
        if (entry) {
          const record = await this.#fetch(entry.id);
          const encoded = record
            ? await this.#outbound(record, permissions, active, entry)
            : null;
          if (encoded !== null) {
            const size = syncSize(encoded) + 1;
            if (bytes + size > SYNC_BYTES) {
              if (bytes === 2) {
                throw new RangeError('Encoded record exceeds sync page size');
              }
              break;
            }
            bytes += size;
            records.push(encoded);
          }
        }
        at++;
      }
      if (at > position || at === horizon) {
        active.throwIfAborted();
        return deltaPage(records, at, horizon);
      }
      horizon = this.position;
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
      const encoded = record
        ? await this.#outbound(record, permissions, active)
        : null;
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
    const end = this.position;
    const next = more
      ? { position, horizon, key: last, mode: 'state' }
      : { position: horizon, horizon: end, key: '', mode: 'recent' };
    active.throwIfAborted();
    return { records, cursor: next, more: more || end > horizon };
  }

  async #outbound(record, permissions, signal, change) {
    signal.throwIfAborted();
    if (!permissions.allows('read', record, true)) return null;
    const eligible = await this.#canExchange(record);
    if (!eligible) return null;
    signal.throwIfAborted();
    return structuredClone(change ?? wireRecord(record));
  }

  async #canExchange(record) {
    if (!record?.sync) return false;
    if (record.strategy === 'versioned') return record.deleted;
    if (record.resource === undefined) return true;
    const owner = await this.#fetch(record.resource);
    return owner?.sync === true;
  }

  async observable(changes, permissions) {
    for (const { id } of changes) {
      const record = await this.#fetch(id);
      const eligible = await this.#canExchange(record);
      if (!eligible) continue;
      if (!permissions || permissions.allows('read', record, true)) return true;
    }
    return false;
  }

  receive(envelopes, session = {}) {
    const {
      permissions,
      signal,
      relay = false,
      origin = '',
      validate,
    } = session;
    if (!Array.isArray(envelopes) || envelopes.length > SYNC_PAGE) {
      throw new RangeError('Invalid incoming record batch size');
    }
    if (syncSize(envelopes) > SYNC_BYTES) {
      throw new RangeError('Incoming records exceed sync page size');
    }
    if (!(permissions instanceof Permissions)) {
      throw new Error('Inbound synchronization requires permissions');
    }
    const active = permissionSignal(permissions, signal);
    const input = structuredClone(envelopes);
    return this.#run(async () => {
      const drafts = new Map();
      for (const envelope of input) {
        active.throwIfAborted();
        const decoded = envelope;
        if (
          !validState(decoded, isVersionBody) ||
          (decoded.delta !== undefined &&
            (decoded.delta !== true ||
              decoded.strategy !== 'mutable' ||
              decoded.deleted))
        ) {
          throw new TypeError('Invalid incoming record');
        }
        const record = wireRecord(decoded);
        if (
          record.strategy === 'mutable' &&
          latestTime(record.state) > Date.now() + MAX_FUTURE_CLOCK
        ) {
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
        const candidate = decoded.delta
          ? await Replica.#joinIncoming(
              record,
              current?.evicted ? null : current,
            )
          : record;
        const operation = record.deleted ? 'delete' : 'write';
        if (
          !permissions.allows(operation, candidate, true) ||
          (previous && !permissions.allows(operation, previous, true))
        ) {
          throw new Error('Incoming record was denied');
        }
        if (validate) {
          const valid = await validate(structuredClone(candidate), previous);
          if (!valid) {
            throw new Error('Incoming record failed session validation');
          }
        }
        if (
          current &&
          (!sameIdentity(current, record) || !acceptsIncoming(current))
        ) {
          throw new Error('Incoming record conflicts with local policy');
        }
        const resource = record.resource;
        const strategy = this.#schema.get(record.entity) ?? 'mutable';
        const mode = resource === undefined ? record.strategy : 'versioned';
        if (mode !== strategy) {
          throw new Error('Incoming record strategy does not match schema');
        }
        record.sync =
          current && !current.evicted ? current.sync : relay === true;
        if (!record.sync) record.receiveOnly = true;
        if (resource !== undefined) {
          await this.#revisions.receive(record, current, drafts);
          continue;
        }
        if (strategy === 'versioned' && !record.deleted) continue;
        const next = decoded.delta
          ? { ...candidate, sync: record.sync, receiveOnly: record.receiveOnly }
          : await Replica.#joinIncoming(
              record,
              current?.evicted ? null : current,
            );
        if (next.revision === current?.revision) continue;
        await this.#stage(next, current, drafts);
      }
      return this.#commit(drafts, origin, { signal: active });
    });
  }

  static async #joinIncoming(record, current) {
    if (!current) return record;
    if (record.strategy === 'immutable') {
      const content = await recordRevision({ ...record, deleted: false });
      const previous = await recordRevision({ ...current, deleted: false });
      if (content !== previous) {
        throw new Error('Conflicting immutable payload');
      }
      return current.deleted ? current : record;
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
const SYNC_CONFLICT = 409;
const MAX_CONFLICT_RETRIES = 3;

class SyncError extends Error {
  constructor(message, code) {
    super(message);
    this.code = code;
  }
}

const sessionChanged = () =>
  new SyncError('Sync session changed', SYNC_CONFLICT);

const checkSession = (signal) => {
  if (signal.aborted) throw sessionChanged();
};

const syncToken = (value) =>
  typeof value === 'string' && value.length > 0 && value.length <= 128;

const resumeExchange = (cursor) =>
  cursor?.mode === 'recent' && cursor.position === cursor.horizon
    ? { position: cursor.position }
    : cursor;

class SyncService {
  #replica;
  #unit;
  #session;
  #relay;
  #validate;
  #encryption;
  #clients = new Map();
  #listener;
  #closed = false;
  api;

  constructor(replica, options) {
    const {
      unit = 'sync',
      session,
      relay = false,
      validate,
      encryption,
    } = options ?? {};
    if (typeof session !== 'function') {
      throw new TypeError('Sync requires an authenticated session resolver');
    }
    if (validate !== undefined && typeof validate !== 'function') {
      throw new TypeError('Invalid sync record validator');
    }
    this.#replica = replica;
    this.#unit = unit;
    this.#session = session;
    this.#relay = relay;
    this.#validate = validate;
    this.#encryption = syncEncryption(encryption);
    this.#listener = (event) => this.#announce(event);
    replica.on('change', this.#listener);
    this.api = {
      subscribe: (args, context) => this.#subscribe(context),
      pull: (args, context) => this.#pull(args, context),
      push: (args, context) => this.#push(args, context),
      binaryManifest: async (args, context) => {
        const grant = await this.#grant(this.#link(context), context);
        return serveBinaryManifest(this.#replica, args, {
          ...grant,
          encryption: this.#encryption,
        });
      },
      binaryChunk: async (args, context) => {
        const link = this.#link(context);
        const grant = await this.#grant(link, context);
        return serveBinaryChunk(this.#replica, link.client, args, {
          ...grant,
          encryption: this.#encryption,
        });
      },
      binaryUpload: async (args, context) => {
        const link = this.#link(context);
        const grant = await this.#grant(link, context);
        const result = await serveBinaryUpload(this.#replica, args, grant);
        if (result.complete) this.#announce({ changes: [{ id: args.record }] });
        return result;
      },
      binaryPut: async (args, context) => {
        const link = this.#link(context);
        const grant = await this.#grant(link, context);
        return serveBinaryPut(this.#replica, link.client, args, {
          ...grant,
          encryption: this.#encryption,
        });
      },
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
    const link = {
      client,
      abort: new AbortController(),
      close: () => this.#disconnect(client),
      grant: null,
      granting: null,
      cursor: null,
      token: '',
      subscribed: false,
      busy: false,
      notifying: false,
      wakeup: null,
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

  #grant(link, context) {
    if (link.grant?.signal.aborted) {
      link.grant = null;
      link.cursor = null;
      link.token = '';
    }
    if (link.grant) return link.grant;
    link.granting ??= this.#openGrant(link, context).finally(() => {
      link.granting = null;
    });
    return link.granting;
  }

  async #openGrant(link, context) {
    const lifecycle = link.abort.signal;
    const permissions = await this.#session(context, lifecycle);
    checkSession(lifecycle);
    if (!(permissions instanceof Permissions)) {
      this.#disconnect(link.client);
      throw new SyncError('Sync access denied', ACCESS_DENIED);
    }
    const signal = AbortSignal.any([lifecycle, permissions.signal]);
    checkSession(signal);
    const validate = this.#validate
      ? (record, previous) => this.#validate(record, previous, context)
      : undefined;
    const grant = { permissions, signal, validate };
    link.grant = grant;
    return grant;
  }

  async #subscribe(context) {
    const link = this.#link(context);
    const { signal } = await this.#grant(link, context);
    await this.#replica.open();
    checkSession(signal);
    link.subscribed = true;
    return { source: this.#replica.id };
  }

  async #run(context, action) {
    const link = this.#link(context);
    if (link.busy) {
      throw new SyncError('Sync request already in progress', SYNC_CONFLICT);
    }
    link.busy = true;
    let grant;
    try {
      grant = await this.#grant(link, context);
      checkSession(grant.signal);
      return await action(link, grant);
    } catch (error) {
      if (grant) checkSession(grant.signal);
      throw error;
    } finally {
      link.busy = false;
    }
  }

  #pull(args, context) {
    return this.#run(context, async (link, { permissions, signal }) => {
      const replica = await this.#replica.open();
      checkSession(signal);
      const same = args?.source === replica.id && args?.cursor === link.token;
      const cursor = same ? resumeExchange(link.cursor) : null;
      const options = { permissions, signal };
      let page = await replica.exchange(cursor, options);
      for (
        let i = 1;
        page.records.length === 0 && page.more && i < MAX_SCAN_PAGES;
        i++
      ) {
        checkSession(signal);
        page = await replica.exchange(page.cursor, options);
      }
      checkSession(signal);
      const token = generateUUID();
      const records = await sealSync(
        this.#encryption,
        page.records,
        ['pull', replica.id, token, page.more],
        signal,
      );
      checkSession(signal);
      link.cursor = page.cursor;
      link.token = token;
      return {
        source: replica.id,
        cursor: link.token,
        records,
        more: page.more,
      };
    });
  }

  async #push(args, context) {
    return this.#run(context, async (link, grant) => {
      const records = await openSync(
        this.#encryption,
        args?.records,
        ['push'],
        grant.signal,
      );
      if (!Array.isArray(records) || records.length > MAX_EXCHANGE) {
        throw new SyncError('Invalid incoming records', 400);
      }
      const applied = await this.#replica.receive(records, {
        ...grant,
        relay: this.#relay,
      });
      checkSession(grant.signal);
      return { accepted: true, applied: applied.length };
    });
  }

  #announce(event) {
    for (const link of this.#clients.values()) {
      const grant = link.grant;
      if (!link.subscribed || !grant || grant.signal.aborted) {
        continue;
      }
      this.#notify(link, grant, event.changes).catch(() => {});
    }
  }

  async #notify(link, grant, changes) {
    const { permissions, signal } = grant;
    const visible = await this.#replica.observable(changes, permissions);
    if (!visible || signal.aborted) return;
    link.wakeup = grant;
    if (link.notifying) return;
    link.notifying = true;
    try {
      while (link.wakeup) {
        const next = link.wakeup;
        link.wakeup = null;
        if (next.signal.aborted) continue;
        try {
          await link.client.emit(`${this.#unit}/changed`, null);
        } catch {
          continue;
        }
      }
    } finally {
      link.notifying = false;
    }
  }

  close() {
    if (this.#closed) return;
    this.#closed = true;
    this.#replica.off('change', this.#listener);
    for (const client of this.#clients.keys()) this.#disconnect(client);
  }
}

const uplinkOptions = (options) => {
  const {
    unit = 'sync',
    name = 'uplink',
    endpoint,
    parent = null,
    session,
    relay = false,
    validate,
    encryption,
    maxTransfers = 8,
  } = options ?? {};
  if (
    typeof session !== 'function' ||
    typeof endpoint !== 'string' ||
    !endpoint
  ) {
    throw new TypeError(
      'Uplink requires a session resolver and a verified endpoint',
    );
  }
  if (validate !== undefined && typeof validate !== 'function') {
    throw new TypeError('Invalid sync record validator');
  }
  if (!Number.isSafeInteger(maxTransfers) || maxTransfers < 1) {
    throw new RangeError('Invalid uplink transfer limit');
  }
  return {
    unit,
    name,
    endpoint,
    parent,
    session,
    relay,
    validate,
    maxTransfers,
    encryption: syncEncryption(encryption),
  };
};

const openUplinkGrant = async (link) => {
  link.inbound = null;
  link.outbound = null;
  const lifecycle = link.abort.signal;
  const permissions = await link.options.session(lifecycle);
  lifecycle.throwIfAborted();
  if (!(permissions instanceof Permissions)) {
    throw new SyncError('Uplink access denied', ACCESS_DENIED);
  }
  const signal = AbortSignal.any([lifecycle, permissions.signal]);
  checkSession(signal);
  const grant = { permissions, signal };
  link.grant = grant;
  link.pinsRequested = true;
  return grant;
};

const uplinkGrant = (link) => {
  if (link.grant && !link.grant.signal.aborted) return link.grant;
  link.granting ??= openUplinkGrant(link).finally(() => {
    link.granting = null;
  });
  return link.granting;
};

class Uplink extends Emitter {
  #replica;
  #metacom;
  #options;
  #connection = null;
  #lifetime = null;
  #ready = Promise.withResolvers();
  #transfers = 0;
  #opening = () => this.#connected();
  #closing = () => this.#disconnected();
  #changed = () => {
    this.#request();
    this.#requestPins();
  };
  #pinned = () => this.#requestPins();
  #local = async ({ origin, changes }) => {
    const link = this.#connection;
    if (!link || origin === this.#options.name) return;
    const grant = link.grant;
    const permissions = grant?.signal.aborted ? undefined : grant?.permissions;
    try {
      const visible = await this.#replica.observable(changes, permissions);
      if (visible && this.#connection === link) this.#request();
    } catch (error) {
      if (!grant?.signal.aborted && !link.abort.signal.aborted) throw error;
    }
  };

  constructor(replica, metacom, options) {
    super();
    this.#replica = replica;
    this.#metacom = metacom;
    this.#options = uplinkOptions(options);
    this.binary = Object.freeze({
      download: (id, options) => this.#transfer(fetchBinary, id, options),
      upload: (id, options) => this.#transfer(uploadBinary, id, options),
      pin: (id, pinned) => this.#pin(id, pinned),
    });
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
    this.#lifetime = new AbortController();
    this.#replica.on('change', this.#local);
    this.#replica.on('pin', this.#pinned);
    this.#metacom.on('open', this.#opening);
    this.#metacom.on('close', this.#closing);
    if (this.#metacom.active) this.#connected();
  }

  stop() {
    if (activeUplinks.get(this.#replica) !== this) return;
    this.#lifetime.abort();
    this.#disconnected();
    this.#replica.off('change', this.#local);
    this.#replica.off('pin', this.#pinned);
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
    const next = uplinkOptions(options);
    this.stop();
    this.#metacom = metacom;
    this.#options = next;
    this.start();
  }

  #connected() {
    if (this.#connection) return;
    const periodic = setInterval(() => this.#request(), 15_000);
    periodic.unref?.();
    this.#connection = {
      abort: new AbortController(),
      periodic,
      metacom: this.#metacom,
      options: this.#options,
      api: null,
      loading: null,
      grant: null,
      granting: null,
      inbound: null,
      outbound: null,
      syncing: null,
      requested: false,
      checkingPins: null,
      pinsRequested: true,
    };
    this.#ready.resolve();
    this.#request();
  }

  #disconnected() {
    const link = this.#connection;
    if (!link) return;
    this.#connection = null;
    this.#ready = Promise.withResolvers();
    link.abort.abort();
    clearInterval(link.periodic);
    link.api?.off?.('changed', this.#changed);
  }

  #request() {
    if (this.#connection) report(this.sync(), this);
  }

  sync() {
    const link = this.#connection;
    if (!link) return Promise.resolve(false);
    link.requested = true;
    link.syncing ??= this.#cycle(link).finally(() => {
      link.syncing = null;
      if (link.requested && this.#connection === link) this.#request();
    });
    return link.syncing;
  }

  async #cycle(link) {
    const lifecycle = link.abort.signal;
    let retries = MAX_CONFLICT_RETRIES;
    do {
      link.requested = false;
      let grant;
      try {
        grant = await uplinkGrant(link);
        const api = await this.#load(link, grant.signal);
        await this.#pull(link, api, grant);
        await this.#push(link, api, grant);
        this.#runPins(link, api, grant);
      } catch (error) {
        if (lifecycle.aborted) return false;
        const retryable =
          grant?.signal.aborted || error?.code === SYNC_CONFLICT;
        if (!retryable || retries === 0) throw error;
        retries--;
        link.requested = true;
      }
    } while (link.requested && !lifecycle.aborted);
    return !lifecycle.aborted;
  }

  #load(link, signal) {
    if (link.api) return Promise.resolve(link.api);
    link.loading ??= this.#subscribe(link, signal).finally(() => {
      link.loading = null;
    });
    return link.loading;
  }

  async #subscribe(link, signal) {
    await this.#replica.open();
    signal.throwIfAborted();
    const {
      metacom,
      options: { unit },
    } = link;
    if (!metacom.api[unit]?.pull) await metacom.load(unit);
    signal.throwIfAborted();
    const api = metacom.api[unit];
    if (!api) throw new Error(`Unit ${unit} is not available`);
    await api.subscribe();
    signal.throwIfAborted();
    link.api = api;
    api.on('changed', this.#changed);
    return api;
  }

  async #pin(record, pinned = true) {
    const view = await this.#replica.read(record);
    const reference = view?.data?.binary;
    if (!reference) throw new SyncError('Binary resource is unavailable', 404);
    return this.#replica.binary.pin({ record, ...reference }, pinned);
  }

  #requestPins() {
    const link = this.#connection;
    if (!link) return;
    link.pinsRequested = true;
    if (link.api && link.grant) this.#runPins(link, link.api, link.grant);
  }

  #runPins(link, api, grant) {
    if (
      !link.pinsRequested ||
      link.checkingPins ||
      grant.signal.aborted ||
      typeof api.binaryManifest !== 'function'
    ) {
      return;
    }
    link.pinsRequested = false;
    const pins = this.#replica.binary.pins(grant.signal);
    link.checkingPins = syncBinaryPins(this.#replica, link.metacom, api, pins, {
      ...grant,
      encryption: link.options.encryption,
    }).finally(() => {
      link.checkingPins = null;
      this.#runPins(link, api, grant);
    });
    report(link.checkingPins, this);
  }

  async #waitForConnection(signal) {
    if (this.#connection) return this.#connection;
    const aborted = Promise.withResolvers();
    const cancel = () => aborted.reject(signal.reason);
    signal.addEventListener('abort', cancel, { once: true });
    try {
      signal.throwIfAborted();
      await Promise.race([this.#ready.promise, aborted.promise]);
      signal.throwIfAborted();
      return this.#connection;
    } finally {
      signal.removeEventListener('abort', cancel);
    }
  }

  async #transfer(run, record, { signal, progress, concurrency } = {}) {
    const own = this.#lifetime?.signal;
    if (!own || own.aborted) throw new SyncError('Uplink is stopped', 409);
    if (this.#transfers >= this.#options.maxTransfers) {
      throw new SyncError('Uplink transfers are busy', 503);
    }
    const active = signal ? AbortSignal.any([signal, own]) : own;
    this.#transfers++;
    try {
      const view = await this.#replica.read(record);
      const reference = view?.data?.binary;
      if (!reference) {
        throw new SyncError('Binary resource is unavailable', 404);
      }
      for (;;) {
        active.throwIfAborted();
        const link = await this.#waitForConnection(active);
        if (!link) continue;
        try {
          const grant = await uplinkGrant(link);
          const api = await this.#load(link, grant.signal);
          return await run(
            this.#replica,
            link.metacom,
            api,
            { record, reference },
            {
              permissions: grant.permissions,
              signal: AbortSignal.any([active, grant.signal]),
              progress,
              concurrency,
              encryption: link.options.encryption,
            },
          );
        } catch (error) {
          if (!link.abort.signal.aborted) throw error;
          active.throwIfAborted();
        }
      }
    } finally {
      this.#transfers--;
    }
  }

  async #pull(link, api, grant) {
    const { name: origin, relay, validate, encryption } = link.options;
    const { signal } = grant;
    const options = { ...grant, origin, relay, validate };
    for (;;) {
      signal.throwIfAborted();
      const previous = link.inbound;
      const result = await api.pull({
        source: previous?.source,
        cursor: previous?.cursor,
      });
      signal.throwIfAborted();
      if (
        !syncToken(result?.source) ||
        !syncToken(result?.cursor) ||
        typeof result.more !== 'boolean'
      ) {
        throw new SyncError('Invalid uplink reply', 502);
      }
      const records = await openSync(
        encryption,
        result.records,
        ['pull', result.source, result.cursor, result.more],
        signal,
      );
      if (!Array.isArray(records) || records.length > MAX_EXCHANGE) {
        throw new SyncError('Invalid uplink records', 502);
      }
      await this.#replica.receive(records, options);
      signal.throwIfAborted();
      link.inbound = { source: result.source, cursor: result.cursor };
      if (!result.more) return;
    }
  }

  async #push(link, api, grant) {
    const { signal } = grant;
    let cursor = resumeExchange(link.outbound);
    for (;;) {
      signal.throwIfAborted();
      const result = await this.#replica.exchange(cursor, grant);
      signal.throwIfAborted();
      if (result.records.length > 0) {
        const records = await sealSync(
          link.options.encryption,
          result.records,
          ['push'],
          signal,
        );
        const answer = await api.push({ records });
        signal.throwIfAborted();
        if (answer?.accepted !== true) {
          throw new SyncError('Uplink rejected batch', 502);
        }
      }
      cursor = result.cursor;
      link.outbound = cursor;
      if (!result.more) return;
    }
  }
}

export {
  downloadBinary,
  receiveBinaryChunk,
  sendBinaryStream,
  diff,
  merge,
  apply,
  materialize,
  latestTime,
  assign,
  increment,
  isDelta,
  isJson,
  calculateHash,
  canonicalize,
  openBytes,
  sealBytes,
  Permissions,
  Replica,
  createHash,
  SyncError,
  SyncService,
  Uplink,
  emitError,
};
