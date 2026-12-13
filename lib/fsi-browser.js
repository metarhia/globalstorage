'use strict';

const { checkFolder, checkName, createLocks } = require('./fsi-common.js');
const { fenceFiles } = require('./fsi-common.js');
const { codedError, isSegment, trimOldest } = require('./format.js');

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
        trimOldest(files, capacity - 1);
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
    indexedDB: true,
    async estimate() {
      const estimate = await navigator.storage.estimate?.();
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

const openOwnerFiles = async (path, options, platform) => {
  if (!isSegment(path)) throw new TypeError(`Invalid storage path: ${path}`);
  try {
    return fenceFiles(await openRoot(name, release));
  } catch (error) {
    await release();
    throw error;
  }
};

module.exports = { openFiles };
