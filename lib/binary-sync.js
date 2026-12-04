'use strict';

const {
  BINARY_MAX_CHUNK,
  binaryHash,
  binaryDigestValid,
  binaryManifest,
  binarySameManifest,
  binaryReference,
  binarySameReference,
  binaryChunkRange,
} = require('./binary-files.js');
const {
  decryptChunk,
  encryptChunk,
  syncEncryption,
} = require('./encryption.js');
const { Permissions } = require('./permissions.js');

const MAX_TRANSFER_PARALLEL = 8;
const TRANSFER_TIMEOUT = 30_000;
const TRANSFER_NONCE_BYTES = 12;
const TRANSFER_AUTH_BYTES = TRANSFER_NONCE_BYTES + 16;
const TRANSFER_FRAME_BYTES = 64 * 1024;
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
  let stopped;
  const stop = () => (stopped ??= stopBinaryStream(stream));
  stream.on?.('close', close);
  active.addEventListener('abort', stop, { once: true });
  try {
    active.throwIfAborted();
    let sent = 0;
    const bytesSource = typeof source === 'function' ? source(active) : source;
    for await (const bytes of bytesSource) {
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
    await stop();
    throw error;
  } finally {
    stream.off?.('close', close);
    active.removeEventListener('abort', stop);
  }
};

const validTransferLength = (length) =>
  Number.isSafeInteger(length) && length > 0 && length <= BINARY_MAX_CHUNK;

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
  const [bytes] = await withTransferAbort(signal, () =>
    Promise.all([collectTransferBytes(stream, length, signal), start?.()]),
  );
  signal?.throwIfAborted();
  return bytes;
};

const receiveBinaryChunk = async (client, request, length, { signal } = {}) => {
  if (
    !Number.isSafeInteger(length) ||
    length <= 0 ||
    length > BINARY_MAX_CHUNK + TRANSFER_AUTH_BYTES
  ) {
    throw new RangeError('Invalid binary range length');
  }
  signal?.throwIfAborted();
  const stream = client.createReadable();
  try {
    return await readTransferStream(stream, length, signal, async () => {
      checkStreamReceipt(await request(stream.id), stream.id, length);
    });
  } catch (error) {
    await stopBinaryStream(stream);
    throw error;
  }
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
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(concurrency, missing.length) }, transfer),
  );
  active.throwIfAborted();
};

const missingTransferChunks = ({ manifest, received }) => {
  const confirmed = new Set(received);
  return Array.from(manifest.chunks.keys()).filter((i) => !confirmed.has(i));
};

const downloadPending = async (file, state, source, options) => {
  options.signal?.throwIfAborted();
  if (state.sealed) return;
  const { manifest } = state;
  if (!manifest) throw new Error('Binary download requires a manifest');
  const write = async (index, signal) => {
    const range = binaryChunkRange(manifest, index);
    const bytes = await source({ index, ...range }, signal);
    signal.throwIfAborted();
    if (!(bytes instanceof Uint8Array) || bytes.length !== range.length) {
      throw new Error('Unexpected binary chunk size');
    }
    await file.write(bytes, range.offset, { signal });
  };
  await transferBinaryChunks(
    missingTransferChunks(state),
    manifest.chunks.length,
    write,
    options,
  );
};

const downloadBinary = async (file, source, options = {}) => {
  options.signal?.throwIfAborted();
  return downloadPending(
    file,
    await file.progress(),
    ({ index, length }, signal) => source(index, length, signal),
    options,
  );
};

const binarySyncError = (message, code) =>
  Object.assign(Error(message), { code });

const binaryUnavailable = () =>
  binarySyncError('Binary resource is unavailable', 404);

const missingBinary = (error) =>
  error?.message === 'Sealed binary file is missing';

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

const closeServedTransfer = async (file, release) => {
  try {
    await file?.close();
  } finally {
    release();
  }
};

const validTransferStream = (stream) =>
  typeof stream === 'string' &&
  stream.length > 0 &&
  transferEncoder.encode(stream).length <= 255;

const transferReference = async (
  replica,
  { record, digest } = {},
  { permissions, signal, operation = 'write', remote },
) => {
  signal.throwIfAborted();
  if (
    (remote && !permissions) ||
    typeof record !== 'string' ||
    !binaryDigestValid(digest)
  ) {
    throw binaryUnavailable();
  }
  let reference;
  try {
    const value = permissions
      ? await replica.binary.reference(record, {
          permissions,
          sync: true,
          signal,
          operation,
        })
      : (await replica.read(record))?.data?.binary;
    reference = binaryReference(value);
  } catch (error) {
    if (
      error?.message === 'Invalid binary reference' ||
      error?.message === 'Binary resource is unavailable'
    ) {
      throw binaryUnavailable();
    }
    throw error;
  }
  signal.throwIfAborted();
  if (reference.digest !== digest) throw binaryUnavailable();
  return reference;
};

const requireSameReference = (left, right) => {
  if (!binarySameReference(left, right)) throw binaryUnavailable();
};

const localTransfer = (replica, reference, signal) =>
  replica.binary.open({ reference, signal }).catch((error) => {
    if (missingBinary(error)) return null;
    throw error;
  });

const openServedBinary = async (replica, args, { permissions, signal }) => {
  const active = transferSignal(signal, permissions);
  const reference = await transferReference(replica, args ?? {}, {
    permissions,
    signal: active,
    operation: 'read',
    remote: true,
  });
  const file = await localTransfer(replica, reference, active);
  if (!file) throw binaryUnavailable();
  return { file, signal: active };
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
    const source = (signal) =>
      encodeTransfer(
        file.read({ offset, length, signal }),
        request,
        encryption,
        'pull',
        signal,
      );
    const output = client.createStream(digest, lengthOnWire, stream);
    sendBinaryStream(output, source, { length: lengthOnWire, signal })
      .finally(() => closeServedTransfer(file, release))
      .catch(() => {});
    return { id: output.id, size: lengthOnWire };
  } catch (error) {
    await closeServedTransfer(file, release);
    throw error;
  }
};

const checkedTransferManifest = (value, reference) => {
  try {
    const manifest = binaryManifest(value);
    if (
      manifest.size === reference.size &&
      manifest.digest === reference.digest
    ) {
      return manifest;
    }
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
  }
  throw new Error('Unexpected binary manifest');
};

const transferFileId = (direction, { namespace, digest }) => {
  const key = binaryHash(
    transferEncoder.encode(JSON.stringify([namespace, digest])),
  );
  return `sync-${direction}-${key}`;
};

const receiveTransfer = async (
  replica,
  id,
  reference,
  current,
  { signal, manifest, discover, source, concurrency, progress },
) => {
  let file = await replica.binary.open({ id, signal });
  try {
    let state = await file?.progress();
    if (!state?.sealed) {
      const present = await localTransfer(replica, reference, signal);
      if (present) {
        await present.close();
        await file?.abort();
        signal.throwIfAborted();
        return [];
      }
      const remote = discover ? await discover() : manifest;
      if (!source && state && !binarySameManifest(state.manifest, remote)) {
        throw binarySyncError('A different binary manifest is pending', 409);
      }
      if (!file) {
        file = await replica.binary.open({
          id,
          namespace: reference.namespace,
          manifest: remote,
          signal,
        });
        state = await file.progress();
      }
      if (source) {
        try {
          await downloadPending(file, state, source, {
            signal,
            concurrency,
            progress,
          });
        } catch (error) {
          // Retry with the new manifest if the saved one fails verification.
          if (
            error?.message === 'Invalid binary chunk bytes' &&
            !binarySameManifest(state.manifest, remote)
          ) {
            await file.abort();
          }
          throw error;
        }
      } else {
        const missing = missingTransferChunks(state);
        if (missing.length !== 0) return missing;
      }
    }
    requireSameReference(await current(), reference);
    try {
      requireSameReference(await file.seal({ signal }), reference);
    } catch (error) {
      if (error?.message === 'Binary transfer failed verification') {
        await file.abort();
      }
      throw error;
    }
    await file.complete();
    signal.throwIfAborted();
    return [];
  } finally {
    await file?.close();
  }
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
  const current = () =>
    transferReference(replica, request, { permissions, signal: active });
  const reference = await current();
  requireSameReference(expected, reference);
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

  try {
    const discover = async () => {
      const result = await withTransferAbort(transferDeadline(active), () =>
        api.binaryManifest(request),
      );
      return checkedTransferManifest(result?.manifest, reference);
    };
    const source = async ({ offset, length }, signal) => {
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
    await receiveTransfer(replica, id, reference, current, {
      signal: active,
      discover,
      source,
      concurrency,
      progress,
    });
    return reference;
  } finally {
    downloads.delete(id);
  }
};

const serveBinaryUpload = async (
  replica,
  request,
  { permissions, signal } = {},
) => {
  const active = transferSignal(signal, permissions);
  const current = () =>
    transferReference(replica, request ?? {}, {
      permissions,
      signal: active,
      remote: true,
    });
  const reference = await current();
  const manifest = checkedTransferManifest(request.manifest, reference);
  const id = transferFileId('put', reference);
  const missing = await receiveTransfer(replica, id, reference, current, {
    signal: active,
    manifest,
  });
  return { missing, complete: missing.length === 0 };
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
  const current = () =>
    transferReference(replica, request, {
      permissions,
      signal: active,
      remote: true,
    });
  const release = reserveTransfer(client);
  let file;
  let input;
  try {
    input = client.getStream(stream);
    const reference = await current();
    const id = transferFileId('put', reference);
    file = await replica.binary.open({ id, signal: active });
    const state = await file?.progress();
    if (!state?.manifest || state.sealed) {
      throw binarySyncError('Binary upload is unavailable', 409);
    }
    if (index >= state.manifest.chunks.length) {
      throw binarySyncError('Binary chunk index exceeds the file', 400);
    }
    const { offset, length } = binaryChunkRange(state.manifest, index);
    const size = wireTransferSize(length, encryption);
    if (input.id !== stream || input.size !== size) {
      throw binarySyncError('Unexpected binary stream', 400);
    }
    const range = { ...request, offset, length };
    const wire = await readTransferStream(input, size, active);
    const bytes = await decodeTransfer(wire, range, encryption, 'put', active);
    requireSameReference(await current(), reference);
    await file.write(bytes, offset, { signal: active });
    active.throwIfAborted();
    return { id: stream, size };
  } catch (error) {
    if (input) await stopBinaryStream(input);
    throw error;
  } finally {
    await closeServedTransfer(file, release);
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
  const { offset, length } = binaryChunkRange(manifest, index);
  const range = { record, digest, offset, length };
  const size = wireTransferSize(length, encryption);
  const source = (signal) =>
    encodeTransfer(
      file.read({ offset, length, signal }),
      range,
      encryption,
      'put',
      signal,
    );
  const stream = client.createStream(digest, size);
  const sent = sendBinaryStream(stream, source, {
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
  const reference = await transferReference(replica, resource, {
    permissions,
    signal: active,
    operation: 'read',
  });
  requireSameReference(expected, reference);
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
