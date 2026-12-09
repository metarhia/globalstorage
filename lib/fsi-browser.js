'use strict';

const { checkFolder, checkName, createLocks } = require('./fsi-common.js');
const { checkMoves, missingFile } = require('./fsi-common.js');
const { fenceFiles, TEMP_PREFIX } = require('./fsi-common.js');
const { codedError, isSegment, trimOldest } = require('./format.js');
const { ROOT_PREFIX, acquireOwnership } = require('./ownership.js');
const { platformOf } = require('./ownership.js');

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

// The file changes when the writable closes, or not at all
const changeFile = async (handle, keepExistingData, change) => {
  const writable = await handle.createWritable({ keepExistingData });
  try {
    await change(writable);
    await writable.close();
  } catch (error) {
    await writable.abort().catch(() => {});
    throw error;
  }
};

const publish = (handle, data, position, signal) => {
  const isPart = position !== undefined;
  const chunk = isPart ? { type: 'write', position, data } : data;
  return changeFile(handle, isPart, async (writable) => {
    await writable.write(chunk);
    signal?.throwIfAborted();
  });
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

const truncateFile = (handle, size) =>
  changeFile(handle, true, (writable) => writable.truncate(size));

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

  const lengthOf = (parts) => parts[parts.length - 1].end;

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
        if (fromFolder === toFolder && from === to) return;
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

module.exports = { PART_SIZE, openOwnerFiles, openFiles };
