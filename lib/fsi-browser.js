'use strict';

const {
  openSyncBinary,
  openRemoteBinary,
  validateRange,
  validateWrite,
} = require('./fsi-browser-writer.js');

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

module.exports = { fsi };
