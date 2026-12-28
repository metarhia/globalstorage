'use strict';

const fsp = require('node:fs/promises');
const path = require('node:path');
const { constants } = require('node:fs');

const { codedError } = require('./format.js');
const { checkFolder, checkName, createLocks } = require('./fsi-common.js');
const { checkMoves, missingFile } = require('./fsi-common.js');
const { fenceFiles, filesClosed, TEMP_PREFIX } = require('./fsi-common.js');
const { withTemporary } = require('./fsi-common.js');

const NO_FOLLOW = constants.O_NOFOLLOW ?? 0;
const NONBLOCK = constants.O_NONBLOCK ?? 0;
const DIRECTORY_MODE = 0o700;
const FILE_MODE = 0o600;
const openRoots = new Set();

const isMissing = (error) => error.code === 'ENOENT';
const isUnsupportedDirectorySync = (error) =>
  error.code === 'EINVAL' ||
  error.code === 'ENOTSUP' ||
  (process.platform === 'win32' && error.code === 'EPERM');

const optional = async (operation, fallback) => {
  try {
    return await operation();
  } catch (error) {
    if (isMissing(error)) return fallback;
    throw error;
  }
};

const syncPath = async (location) => {
  const handle = await fsp.open(location, 'r');
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
};

const writeAll = async (handle, bytes, offset) => {
  let written = 0;
  while (written < bytes.byteLength) {
    const count = bytes.byteLength - written;
    const position = offset + written;
    const result = await handle.write(bytes, written, count, position);
    if (result.bytesWritten === 0) {
      throw codedError('EUNAVAILABLE', 'Binary write stalled');
    }
    written += result.bytesWritten;
  }
};

const readAll = async (handle, offset, length) => {
  const bytes = new Uint8Array(length);
  let position = 0;
  while (position < length) {
    const count = length - position;
    const result = await handle.read(bytes, position, count, offset + position);
    if (result.bytesRead === 0) {
      throw codedError('ECORRUPT', 'Confirmed binary bytes are missing');
    }
    position += result.bytesRead;
  }
  return bytes;
};

const openRegular = async (location, flags) => {
  const handle = await fsp.open(
    location,
    flags | NO_FOLLOW | NONBLOCK,
    FILE_MODE,
  );
  try {
    const stat = await handle.stat();
    const isUnshared = stat.isFile() && stat.nlink <= 1;
    if (!isUnshared) {
      throw codedError('ECORRUPT', 'Expected an unshared regular file');
    }
    return handle;
  } catch (error) {
    await handle.close();
    throw error;
  }
};

// Reports a created file: only a new directory entry needs a folder flush
const openOrCreate = async (location) => {
  const { O_RDWR, O_CREAT, O_EXCL } = constants;
  for (;;) {
    try {
      return { handle: await openRegular(location, O_RDWR), isNew: false };
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
    try {
      const flags = O_RDWR | O_CREAT | O_EXCL;
      return { handle: await openRegular(location, flags), isNew: true };
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
  }
};

const readText = async (location) => {
  const handle = await openRegular(location, constants.O_RDONLY);
  try {
    return await handle.readFile('utf8');
  } finally {
    await handle.close();
  }
};

const openFiles = async (location, options = {}) => {
  const isDurable = options.durable ?? true;
  await fsp.mkdir(path.resolve(location), { recursive: true });
  const root = await fsp.realpath(location);
  if (openRoots.has(root)) {
    throw codedError('EBUSY', `Storage root is open: ${root}`);
  }
  openRoots.add(root);
  const locks = createLocks();
  let isClosed = false;

  const flushPath = async (target) => {
    if (!isDurable) return;
    try {
      await syncPath(target);
    } catch (error) {
      if (!isUnsupportedDirectorySync(error)) throw error;
    }
  };

  const folderPath = async (folder, isCreate = false) => {
    if (isClosed) throw filesClosed();
    const parts = checkFolder(folder).split('/');
    let parent = root;
    for (let i = 0; i < parts.length; i++) {
      const target = path.join(parent, parts[i]);
      let stat = await optional(() => fsp.lstat(target), null);
      if (!stat) {
        if (!isCreate) return null;
        try {
          await fsp.mkdir(target, { mode: DIRECTORY_MODE });
        } catch (error) {
          if (error.code !== 'EEXIST') throw error;
        }
        await flushPath(parent);
        stat = await fsp.lstat(target);
      }
      if (!stat.isDirectory()) {
        throw codedError('ECORRUPT', `Not a directory: ${target}`);
      }
      parent = target;
    }
    return parent;
  };

  const locate = async (folder, name) => {
    const safeName = checkName(name);
    const directory = await folderPath(folder);
    return directory === null ? null : path.join(directory, safeName);
  };

  const bodyName = (body) => `${checkName(body)}.bin`;
  const bodyPath = (folder, body) => locate(folder, bodyName(body));
  const openBody = async (folder, body) => {
    const location = await bodyPath(folder, body);
    if (location === null) return null;
    return optional(() => openRegular(location, constants.O_RDONLY), null);
  };

  const fileNames = async (target, isWhole = false) => {
    const entries = await optional(
      () => fsp.readdir(target, { withFileTypes: true }),
      [],
    );
    const names = [];
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      const isListed = isWhole || !entry.name.startsWith(TEMP_PREFIX);
      if (entry.isFile() && isListed) names.push(entry.name);
    }
    return names;
  };

  // With `temporary`, also the files a write cut short left behind
  const list = async (folder, { temporary = false } = {}) => {
    const target = await folderPath(folder);
    return target === null ? [] : fileNames(target, temporary);
  };

  // A scan checks the folder path once, then opens each file by name
  const readFolder = async (folder) => {
    const target = await folderPath(folder);
    const names = target === null ? [] : await fileNames(target);
    const read = async (name) => {
      if (isClosed) throw filesClosed();
      const location = path.join(target, checkName(name));
      return optional(() => readText(location));
    };
    return { names, read };
  };

  // Direct children of a folder (the root by default) with the size seen
  // by the file and the disk space allocated to it. Other entry types such as
  // links are never storage content.
  const measure = async (folder, select = null) => {
    if (isClosed) throw filesClosed();
    const target = folder === undefined ? root : await folderPath(folder);
    const options = { withFileTypes: true };
    const entries = target
      ? await optional(() => fsp.readdir(target, options), [])
      : [];
    const result = [];
    for (let i = 0; i < entries.length; i++) {
      const { name } = entries[i];
      if (entries[i].isDirectory()) {
        result.push({ name, kind: 'folder' });
        continue;
      }
      if (!entries[i].isFile()) continue;
      if (select) {
        if (select(name)) result.push({ name, kind: 'file' });
        continue;
      }
      const stat = await optional(
        () => fsp.lstat(path.join(target, name)),
        null,
      );
      if (stat === null) continue;
      const allocated = Number.isFinite(stat.blocks) ? stat.blocks * 512 : null;
      result.push({ name, kind: 'file', size: stat.size, allocated });
    }
    return result;
  };

  // `durable: false` leaves a removal unflushed: derived files whose loss
  // a later durable write tolerates
  const remove = async (folder, name, options = {}) => {
    const location = await locate(folder, name);
    if (location === null) return;
    await optional(() => fsp.unlink(location));
    if (options.durable !== false) await flushPath(path.dirname(location));
  };

  // One descriptor serves every read of a body that does not change until
  // the source closes
  const binaryOpen = (folder, body) => {
    let opening = null;
    const read = async (offset, length) => {
      if (length === 0) return new Uint8Array(0);
      opening ??= openBody(folder, body);
      const handle = await opening;
      if (!handle) {
        throw codedError('ECORRUPT', 'Confirmed binary bytes are missing');
      }
      return readAll(handle, offset, length);
    };
    const close = async () => {
      const handle = await opening?.catch(() => null);
      await handle?.close();
    };
    return { read, close };
  };

  const binaryRead = async (folder, body, offset, length) => {
    const source = binaryOpen(folder, body);
    try {
      return await source.read(offset, length);
    } finally {
      await source.close();
    }
  };

  const changeBody = async (folder, body, change) => {
    const name = bodyName(body);
    const parent = await folderPath(folder, true);
    const { handle, isNew } = await openOrCreate(path.join(parent, name));
    try {
      await change(handle);
      if (isDurable) await handle.datasync();
    } finally {
      await handle.close();
    }
    if (isNew) await flushPath(parent);
  };

  const binary = {
    write: (folder, body, offset, bytes, options = {}) =>
      changeBody(folder, body, async (handle) => {
        options.signal?.throwIfAborted();
        await writeAll(handle, bytes, offset);
      }),
    read: binaryRead,
    open: binaryOpen,
    async size(folder, body) {
      const handle = await openBody(folder, body);
      if (handle === null) return -1;
      try {
        return (await handle.stat()).size;
      } finally {
        await handle.close();
      }
    },
    truncate: (folder, body, size) =>
      changeBody(folder, body, async (handle) => {
        const stat = await handle.stat();
        if (stat.size !== size) await handle.truncate(size);
      }),
    async remove(folder, body) {
      await remove(folder, bodyName(body));
    },
    async bodies(folder) {
      const names = await list(folder);
      const result = [];
      for (let i = 0; i < names.length; i++) {
        const name = names[i];
        if (name.endsWith('.bin')) result.push(name.slice(0, -4));
      }
      return result;
    },
  };

  const files = {
    root,
    async estimate() {
      const { bsize, blocks, bfree, bavail } = await fsp.statfs(root);
      const quota = bsize * blocks;
      const usage = bsize * (blocks - bfree);
      const available = bsize * bavail;
      return { usage, quota, available };
    },
    async read(folder, name) {
      const location = await locate(folder, name);
      return location === null ? undefined : optional(() => readText(location));
    },
    async write(folder, name, text, options = {}) {
      const { signal } = options;
      const isFlushed = isDurable && options.durable !== false;
      const safeName = checkName(name);
      const parent = await folderPath(folder, true);
      const final = path.join(parent, safeName);
      await withTemporary(async (partial) => {
        const temporary = path.join(parent, partial);
        try {
          const flag = 'wx';
          const writeOptions = { flag, mode: FILE_MODE, flush: isFlushed };
          await fsp.writeFile(temporary, text, writeOptions);
          signal?.throwIfAborted();
          await fsp.rename(temporary, final);
        } catch (error) {
          await optional(() => fsp.unlink(temporary));
          throw error;
        }
      });
      if (isFlushed) await flushPath(parent);
    },
    // Each rename is atomic; both folders are flushed once, after the last
    async move(fromFolder, toFolder, names, { signal } = {}) {
      checkMoves(names);
      const source = await folderPath(fromFolder);
      const target = await folderPath(toFolder, true);
      for (const [from, to] of names) {
        signal?.throwIfAborted();
        if (source === null) throw missingFile(fromFolder, from);
        try {
          await fsp.rename(path.join(source, from), path.join(target, to));
        } catch (error) {
          if (isMissing(error)) throw missingFile(fromFolder, from);
          throw error;
        }
      }
      if (names.length === 0) return;
      await flushPath(target);
      if (source !== target) await flushPath(source);
    },
    remove,
    list,
    readFolder,
    measure,
    lock: locks.lock,
    tryLock: locks.tryLock,
    binary,
    async close() {
      if (isClosed) return;
      isClosed = true;
      openRoots.delete(root);
    },
  };
  return fenceFiles(files);
};

module.exports = { openFiles };
