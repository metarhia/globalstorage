'use strict';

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

module.exports = {
  openSyncBinary,
  validateRange,
  validateWrite,
  attachBinaryWriter,
  openRemoteBinary,
  serveBinaryWriter,
  setBinaryWriterRequest,
};
