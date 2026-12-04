'use strict';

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

module.exports = { fsi };
