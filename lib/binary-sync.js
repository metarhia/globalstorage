'use strict';

const { createHash } = require('./sha256-node.js');
const {
  decryptChunk,
  encryptChunk,
  syncEncryption,
} = require('./encryption.js');
const { Permissions } = require('./permissions.js');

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

module.exports = {
  sendBinaryStream,
  receiveBinaryChunk,
  downloadBinary,
  serveBinaryManifest,
  serveBinaryChunk,
  serveBinaryUpload,
  serveBinaryPut,
  fetchBinary,
  uploadBinary,
  syncBinaryPins,
};
