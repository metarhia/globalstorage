'use strict';

const fs = require('node:fs/promises');
const { constants } = require('node:fs');
const { createHash } = require('node:crypto');
const path = require('node:path');
const {
  MAX_TEXT_BYTES,
  fileName,
  validateReadLimit,
  checkReadSize,
  storageDecoder,
  validateStorageText,
  validateRange,
  validateWriteRange,
  reserveStorageWrite,
} = require('./fsi-common.js');

const ifMissing = (error, value) => {
  if (error.code === 'ENOENT') return value;
  throw error;
};

const SAFE_OPEN = (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0);
const replacements = new Set();
const writers = new Set();

const syncDir = async (dir) => {
  if (process.platform === 'win32') return;
  const handle = await fs.open(dir, SAFE_OPEN | constants.O_DIRECTORY);
  try {
    await handle.sync();
  } catch (error) {
    if (error.code !== 'EINVAL' && error.code !== 'ENOTSUP') throw error;
  } finally {
    await handle.close();
  }
};

const statEntry = (file) => fs.lstat(file).catch((err) => ifMissing(err, null));

const storageDir = async (dir, create = false) => {
  const segments =
    process.platform === 'win32' ? dir.split(/[\\/]/) : dir.split('/');
  if (segments.includes('..') || dir.includes('\0')) {
    throw new TypeError('Invalid storage directory');
  }
  const absolute = path.resolve(dir);
  const { root } = path.parse(absolute);
  let parent = root;
  for (const name of absolute.slice(root.length).split(path.sep)) {
    if (!name) continue;
    const next = path.join(parent, name);
    let entry = await statEntry(next);
    if (!entry && create) {
      try {
        await fs.mkdir(next, { mode: 0o700 });
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
      }
      entry = await statEntry(next);
      if (entry?.isDirectory()) await syncDir(parent);
    }
    if (!entry) return null;
    if (!entry.isDirectory()) throw new Error('Expected a storage directory');
    parent = next;
  }
  return parent;
};

const statFile = async (file) => {
  const entry = await statEntry(file);
  if (entry && (!entry.isFile() || entry.nlink !== 1)) {
    throw new Error('Expected an unshared regular file');
  }
  return entry;
};

const readExact = async (handle, offset, length) => {
  const buffer = Buffer.allocUnsafe(length);
  let read = 0;
  while (read < length) {
    const result = await handle.read(
      buffer,
      read,
      length - read,
      offset + read,
    );
    if (result.bytesRead === 0) throw new Error('Unexpected end of file');
    read += result.bytesRead;
  }
  return buffer;
};

const openRegular = async (file, flags) => {
  await statFile(file);
  const handle = await fs.open(file, flags | SAFE_OPEN, 0o600);
  try {
    const entry = await handle.stat();
    if (!entry.isFile() || entry.nlink !== 1) {
      throw new Error('Expected an unshared regular file');
    }
    return { handle, size: entry.size };
  } catch (error) {
    await handle.close();
    throw error;
  }
};

const readDurable = async (dir, name, maxBytes = MAX_TEXT_BYTES) => {
  fileName(name);
  validateReadLimit(maxBytes);
  const directory = await storageDir(dir);
  if (!directory) return null;
  const opened = await openRegular(
    path.join(directory, name),
    constants.O_RDONLY,
  ).catch((error) => ifMissing(error, null));
  if (!opened) return null;
  const { handle, size } = opened;
  try {
    checkReadSize(size, maxBytes);
    return storageDecoder.decode(await readExact(handle, 0, size));
  } finally {
    await handle.close();
  }
};

const digest = (text) => createHash('sha256').update(text).digest('hex');

const writeDurable = async (dir, name, content, signal) => {
  fileName(name);
  validateStorageText(content);
  const directory = await storageDir(dir, true);
  const file = path.join(directory, name);
  const release = reserveStorageWrite(replacements, file);
  const temporary = path.join(directory, `.globalstorage-${digest(name)}.tmp`);
  try {
    await statFile(file);
    await fs.unlink(temporary).catch((error) => ifMissing(error));
    const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL;
    const { handle } = await openRegular(temporary, flags);
    try {
      await handle.writeFile(content, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    signal?.throwIfAborted();
    await fs.rename(temporary, file);
    await syncDir(directory);
  } catch (error) {
    await fs.unlink(temporary).catch(() => {});
    throw error;
  } finally {
    release();
  }
};

const removeDurable = async (dir, name) => {
  fileName(name);
  const directory = await storageDir(dir);
  if (!directory) return;
  await fs
    .unlink(path.join(directory, name))
    .catch((error) => ifMissing(error));
  await syncDir(directory);
};

const entries = async function* (dir) {
  const directory = await storageDir(dir);
  if (!directory) return;
  const handle = await fs.opendir(directory);
  for await (const entry of handle) {
    if (entry.isFile() || entry.isDirectory()) yield entry.name;
    else throw new Error('Unexpected storage directory entry');
  }
};

const acquireWriter = async (dir) => {
  const directory = await storageDir(dir, true);
  const identity = await fs.stat(directory, { bigint: true });
  const key = `${identity.dev}:${identity.ino}`;
  if (writers.has(key)) throw new Error('Storage already has a writer');
  writers.add(key);
  let released = false;
  return async () => {
    if (released) return;
    released = true;
    writers.delete(key);
  };
};

const requiredPath = async (dir, name) => {
  fileName(name);
  const directory = await storageDir(dir);
  if (!directory) throw new Error('Storage directory does not exist');
  return path.join(directory, name);
};

const exists = async (dir, name) => {
  fileName(name);
  const directory = await storageDir(dir);
  if (!directory) return false;
  const entry = await statFile(path.join(directory, name));
  return entry !== null;
};

const openBinary = async (
  dir,
  name,
  { create = true, truncate = false } = {},
) => {
  fileName(name);
  const directory = await storageDir(dir, create);
  if (!directory) return null;
  const file = path.join(directory, name);
  const flags = constants.O_RDWR | (create ? constants.O_CREAT : 0);
  const opened = await openRegular(file, flags).catch((error) => {
    if (create) throw error;
    return ifMissing(error, null);
  });
  if (!opened) return null;
  const { handle } = opened;
  try {
    if (truncate) await handle.truncate(0);
  } catch (error) {
    await handle.close();
    throw error;
  }
  let directorySynced = false;
  return {
    async size() {
      const stat = await handle.stat();
      return stat.size;
    },
    read(offset, length) {
      validateRange(offset, length);
      return readExact(handle, offset, length);
    },
    async truncate(size) {
      validateRange(0, size);
      await handle.truncate(size);
    },
    async write(bytes, offset) {
      validateWriteRange(bytes, offset);
      let written = 0;
      while (written < bytes.length) {
        const result = await handle.write(
          bytes,
          written,
          bytes.length - written,
          offset + written,
        );
        if (result.bytesWritten === 0) throw new Error('Storage write stalled');
        written += result.bytesWritten;
      }
    },
    async flush() {
      await handle.sync();
      if (!directorySynced) {
        await syncDir(directory);
        directorySynced = true;
      }
    },
    close: () => handle.close(),
  };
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
  const source = await requiredPath(sourceDir, sourceName);
  const sourceInfo = await statFile(source);
  if (!sourceInfo) {
    throw new Error('Storage source does not exist');
  }
  const directory = await storageDir(dir, true);
  const file = path.join(directory, name);
  if (await statFile(file)) {
    throw new Error('Storage destination already exists');
  }
  signal?.throwIfAborted();
  await fs.rename(source, file);
  await syncDir(directory);
  const previous = path.dirname(source);
  if (previous !== directory) await syncDir(previous);
  return false;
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
