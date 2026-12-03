'use strict';

const fs = require('node:fs/promises');
const { constants } = require('node:fs');
const { createHash } = require('node:crypto');
const { once } = require('node:events');
const net = require('node:net');
const path = require('node:path');

const { fileExists } = require('metautil');

const ifMissing = (error, value) => {
  if (error.code === 'ENOENT') return value;
  throw error;
};

const read = async (dir, filename) => {
  const filePath = path.join(dir, filename);
  try {
    return await fs.readFile(filePath, 'utf8');
  } catch (error) {
    return ifMissing(error, null);
  }
};

const write = async (dir, filename, content) => {
  const filePath = path.join(dir, filename);
  try {
    await fs.writeFile(filePath, content);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(filePath, content);
  }
};

const exists = (dir, filename) => fileExists(path.join(dir, filename));

const remove = async (dir, filename) => {
  try {
    await fs.unlink(path.join(dir, filename));
  } catch (error) {
    ifMissing(error, undefined);
  }
};

const list = async (dir) => {
  try {
    return await fs.readdir(dir);
  } catch (error) {
    return ifMissing(error, []);
  }
};

const MAX_TEXT_BYTES = 16 * 1024 * 1024;
const MAX_WRITE_BYTES = 4 * 1024 * 1024;
const READ_BYTES = 64 * 1024;
const SAFE_OPEN = (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0);
// sys/fcntl.h on Darwin and FreeBSD. Node does not export this flag.
const BSD_EXCLUSIVE_LOCK = 0x0020;
const replacements = new Set();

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
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) {
    throw new RangeError('Invalid storage read limit');
  }
  const directory = await storageDir(dir);
  if (!directory) return null;
  const opened = await openRegular(
    path.join(directory, name),
    constants.O_RDONLY,
  ).catch((error) => ifMissing(error, null));
  if (!opened) return null;
  const { handle, size } = opened;
  try {
    if (size > maxBytes) {
      throw new RangeError('Storage file exceeds read limit');
    }
    const bytes = await readExact(handle, 0, size);
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
      bytes,
    );
  } finally {
    await handle.close();
  }
};

const digest = (text) => createHash('sha256').update(text).digest('hex');

const writeDurable = async (dir, name, content) => {
  fileName(name);
  if (typeof content !== 'string') throw new TypeError('Expected storage text');
  const directory = await storageDir(dir, true);
  const file = path.join(directory, name);
  if (replacements.has(file)) {
    throw new Error('Storage replacement in progress');
  }
  replacements.add(file);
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
    await fs.rename(temporary, file);
    await syncDir(directory);
  } catch (error) {
    await fs.unlink(temporary).catch(() => {});
    throw error;
  } finally {
    replacements.delete(file);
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
  const lock = path.join(directory, '.writer.lock');
  if (process.platform === 'darwin' || process.platform === 'freebsd') {
    const flags = constants.O_RDWR | constants.O_CREAT | BSD_EXCLUSIVE_LOCK;
    const { handle } = await openRegular(lock, flags);
    return () => handle.close();
  }
  const identity = await fs.stat(directory, { bigint: true });
  const key = digest(`${identity.dev}:${identity.ino}`);
  let endpoint;
  if (process.platform === 'linux') endpoint = `\0globalstorage-${key}`;
  if (process.platform === 'win32') {
    endpoint = `\\\\.\\pipe\\globalstorage-${key}`;
  }
  if (endpoint) {
    const server = net.createServer((socket) => socket.destroy());
    const listening = once(server, 'listening');
    server.listen({ path: endpoint, exclusive: true });
    await listening;
    server.unref();
    let closing;
    return () => {
      closing ??= new Promise((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
      return closing;
    };
  }
  const handle = await fs.open(lock, 'wx', 0o600);
  try {
    await handle.writeFile(`${process.pid}\n`);
  } catch (error) {
    await fs.unlink(lock);
    throw error;
  } finally {
    await handle.close();
  }
  let closing;
  return () => {
    closing ??= fs.unlink(lock);
    return closing;
  };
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

const requiredPath = async (dir, name) => {
  fileName(name);
  const directory = await storageDir(dir);
  if (!directory) throw new Error('Storage directory does not exist');
  return path.join(directory, name);
};

const binarySize = async (dir, name) => {
  fileName(name);
  const directory = await storageDir(dir);
  if (!directory) return null;
  const entry = await statFile(path.join(directory, name));
  return entry?.size ?? null;
};

const readBinary = async function* (dir, name, options = {}) {
  const { offset = 0, length, signal } = options;
  validateRange(offset, length === undefined ? 0 : length);
  signal?.throwIfAborted();
  const file = await requiredPath(dir, name);
  const { handle, size } = await openRegular(file, constants.O_RDONLY);
  try {
    const end = length === undefined ? size : offset + length;
    if (!Number.isSafeInteger(end) || offset > size || end > size) {
      throw new RangeError('Range exceeds the storage file');
    }
    let position = offset;
    while (position < end) {
      signal?.throwIfAborted();
      const bytes = await readExact(
        handle,
        position,
        Math.min(READ_BYTES, end - position),
      );
      signal?.throwIfAborted();
      yield bytes;
      position += bytes.length;
    }
  } finally {
    await handle.close();
  }
};

const openBinary = async (dir, name, { truncate = false } = {}) => {
  fileName(name);
  const directory = await storageDir(dir, true);
  const file = path.join(directory, name);
  const flags = constants.O_RDWR | constants.O_CREAT;
  const { handle } = await openRegular(file, flags);
  try {
    if (truncate) await handle.truncate(0);
  } catch (error) {
    await handle.close();
    throw error;
  }
  let directorySynced = false;
  return {
    async truncate(size) {
      validateRange(0, size);
      await handle.truncate(size);
    },
    async write(bytes, offset) {
      if (!(bytes instanceof Uint8Array) || bytes.length > MAX_WRITE_BYTES) {
        throw new TypeError('Expected a bounded storage byte buffer');
      }
      validateRange(offset, bytes.length);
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
