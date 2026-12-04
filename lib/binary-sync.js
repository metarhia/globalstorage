'use strict';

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

const receiveBinaryChunk = async (client, request, length, { signal } = {}) => {
  if (!Number.isSafeInteger(length) || length <= 0) {
    throw new RangeError('Invalid binary range length');
  }
  signal?.throwIfAborted();
  const stream = client.createReadable();
  const stop = () => stopBinaryStream(stream);
  const aborted = Promise.withResolvers();
  const cancel = () => {
    void stop();
    aborted.reject(signal.reason);
  };
  signal?.addEventListener('abort', cancel, { once: true });
  const read = async () => {
    const bytes = new Uint8Array(length);
    let offset = 0;
    for await (const chunk of stream) {
      signal?.throwIfAborted();
      if (offset + chunk.length > length) {
        throw new Error('Binary range exceeds its declared size');
      }
      bytes.set(chunk, offset);
      offset += chunk.length;
    }
    if (offset !== length) throw new Error('Incomplete binary range');
    return bytes;
  };
  const start = async () => {
    const result = await request(stream.id);
    if (result?.id !== stream.id || result.size !== length) {
      throw new Error('Unexpected binary stream');
    }
  };
  try {
    const [bytes] = await Promise.race([
      Promise.all([read(), start()]),
      aborted.promise,
    ]);
    signal?.throwIfAborted();
    return bytes;
  } catch (error) {
    await stop();
    throw error;
  } finally {
    signal?.removeEventListener('abort', cancel);
  }
};

const downloadBinary = async (
  file,
  source,
  { signal, concurrency = 4, progress } = {},
) => {
  if (!Number.isSafeInteger(concurrency) || concurrency < 1) {
    throw new RangeError('Invalid binary download concurrency');
  }
  const controller = new AbortController();
  signal = signal
    ? AbortSignal.any([controller.signal, signal])
    : controller.signal;
  signal.throwIfAborted();
  const state = await file.progress();
  if (state.sealed) return;
  const { manifest, received } = state;
  if (!manifest) throw new Error('Binary download requires a manifest');
  const { size, chunkSize, chunks } = manifest;
  const confirmed = new Set(received);
  let index = 0;
  let completed = confirmed.size;
  const transfer = async () => {
    try {
      while (index < chunks.length) {
        signal.throwIfAborted();
        const next = index++;
        if (confirmed.has(next)) continue;
        const offset = next * chunkSize;
        const length = Math.min(chunkSize, size - offset);
        const bytes = await source(next, length, signal);
        signal.throwIfAborted();
        await file.write(bytes, offset, { signal });
        progress?.(++completed, chunks.length);
      }
    } catch (error) {
      controller.abort(error);
      throw error;
    }
  };
  await Promise.allSettled(
    Array.from({ length: Math.min(concurrency, chunks.length) }, transfer),
  );
  signal.throwIfAborted();
};

module.exports = { sendBinaryStream, receiveBinaryChunk, downloadBinary };
