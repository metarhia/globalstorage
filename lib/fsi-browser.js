'use strict';

const {
  MAX_TEXT_BYTES,
  MAX_WRITE_BYTES,
  fileName,
  validateReadLimit,
  checkReadSize,
  storageDecoder,
  validateStorageText,
  validateRange,
  validateWriteRange,
  reserveStorageWrite,
  yieldWorker,
} = require('./fsi-common.js');

const DIRECTORY_CACHE_SIZE = 64;
const COPY_MARKERS = '.globalstorage-copy';
const directories = new Map();
const replacements = new Set();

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
  validateReadLimit(maxBytes);
  const handle = await storageFile(dir, name);
  if (!handle) return null;
  const file = await handle.getFile();
  checkReadSize(file.size, maxBytes);
  return storageDecoder.decode(await file.arrayBuffer());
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
  validateStorageText(content);
  const release = reserveStorageWrite(replacements, storageKey(dir, name));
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
    release();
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
  const signal = AbortSignal.timeout(15_000);
  const lease = locks.request(name, { signal }, () => {
    ready.resolve();
    return done.promise;
  });
  lease.catch((error) => {
    ready.reject(
      signal.aborted ? new Error('Storage already has a writer') : error,
    );
  });
  await ready.promise;
  return () => {
    done.resolve();
    return lease;
  };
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
      validateWriteRange(bytes, offset);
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
  const release = reserveStorageWrite(
    replacements,
    storageKey(dir, name),
    'Storage seal in progress',
  );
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
    release();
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
