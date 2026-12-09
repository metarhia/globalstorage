'use strict';

const { codedError, uuidFromDigest, digest } = require('./format.js');
const { combinedSignal, createUuid } = require('./format.js');
const { binaryReference, binaryIdentity } = require('./binary.js');
const {
  CRYPTO_FRAME_OVERHEAD,
  sealText,
  openText,
  sealBytes,
  openBytes,
} = require('./crypto.js');
const { accessDenied } = require('./permissions.js');
const { SYNC_STORAGE } = require('./sync-common.js');

const TRANSFER_MEMORY = 16 * 1024 * 1024;
const TRANSFER_PARTS = 16384;
const FRAME_BYTES = 64 * 1024;
const TRANSFER_CONCURRENCY = 4;

const localBinaryRef = (remote, value) => {
  if (!value) return remote;
  const local = binaryReference(value);
  const equal = binaryIdentity(local) === binaryIdentity(remote);
  const size = local.size ?? remote.size;
  if (!equal || (remote.size !== undefined && size !== remote.size)) {
    throw codedError('EPROTOCOL', 'Local and remote binary identities differ');
  }
  return { ...local, size };
};

// The draft of a grant's transfer: by default one per identity, shared by
// every grant, so a transfer resumes across grants. A grant that requires
// an upload of its own names a new draft of its own for each identity in
// `prepare` (with a manifest), finds it again later and forgets it once it
// is sealed, so the next upload of the identity starts a new one
const uploadName = (ref, size) =>
  `${ref.namespace}:${binaryIdentity(ref)}:${size}`;

const forgetUpload = (uploads, ref) => {
  uploads?.delete(uploadName(ref, ref.size));
};

const transferId = async (ref, size, manifest, uploads) => {
  if (!uploads) {
    const key = [ref.hash, ref.digest, size];
    return uuidFromDigest(await digest('gs:binary:transfer:2', key));
  }
  const name = uploadName(ref, size);
  const known = uploads.get(name);
  if (known !== undefined || manifest === undefined) {
    return known ?? createUuid();
  }
  const id = createUuid();
  uploads.set(name, id);
  return id;
};

const openTransfer = async (binary, ref, manifest, settings) => {
  const { signal, wait, uploads } = settings;
  const size = manifest?.size ?? ref.size;
  const id = await transferId(ref, size, manifest, uploads);
  return binary.open({
    namespace: ref.namespace,
    id,
    manifest,
    existing: manifest === undefined,
    recover: manifest !== undefined,
    signal,
    wait,
  });
};

const withTransfer = async (
  binary,
  ref,
  manifest,
  operation,
  { retainPartial = true, signal, wait, uploads = null } = {},
) => {
  const settings = { signal, wait, uploads };
  const draft = await openTransfer(binary, ref, manifest, settings);
  let complete = false;
  try {
    const result = await operation(draft);
    complete = true;
    return result;
  } finally {
    await draft.close();
    if (!retainPartial && !complete) {
      const reference = { namespace: ref.namespace, id: draft.id };
      await binary.discard(reference).catch(() => {});
    }
  }
};

// A transfer of an encrypted namespace ends with the key session that
// opened its handle
const keyedSignal = (storage, namespace, signal) => {
  const session = storage[SYNC_STORAGE].binarySession(namespace);
  return combinedSignal(signal, session);
};

const missingRanges = (progress) => {
  const { size, ranges } = progress;
  const missing = [];
  let position = 0;
  for (let i = 0; i < ranges.length; i++) {
    const range = ranges[i];
    if (range[0] > position) missing.push([position, range[0]]);
    position = range[1];
  }
  if (position < size) missing.push([position, size]);
  return missing;
};

const invalidRanges = () =>
  codedError('EPROTOCOL', 'Invalid requested binary ranges');

function* transferParts(ranges, chunkSize, overhead) {
  for (const [start, end] of ranges) {
    for (let offset = start; offset < end;) {
      const length = Math.min(end - offset, chunkSize - (offset % chunkSize));
      yield { offset, length, packetSize: length + overhead };
      offset += length;
    }
  }
}

const transferPlan = (ranges, manifest, cipher) => {
  if (!Array.isArray(ranges) || ranges.length > TRANSFER_PARTS) {
    throw invalidRanges();
  }
  const { size, chunkSize } = manifest;
  const overhead = cipher ? CRYPTO_FRAME_OVERHEAD : 0;
  let previous = 0;
  let length = 0;
  for (const range of ranges) {
    if (!Array.isArray(range) || range.length !== 2) throw invalidRanges();
    const [start, end] = range;
    const integers = Number.isSafeInteger(start) && Number.isSafeInteger(end);
    if (!integers || start < previous || end <= start || end > size) {
      throw invalidRanges();
    }
    const first = Math.floor(start / chunkSize);
    const last = Math.floor((end - 1) / chunkSize);
    length += end - start + (last - first + 1) * overhead;
    previous = end;
  }
  const limit = Math.max(
    1,
    Math.floor(TRANSFER_MEMORY / (chunkSize + overhead)),
  );
  const concurrency = Math.min(TRANSFER_CONCURRENCY, limit);
  return {
    parts: transferParts(ranges, chunkSize, overhead),
    length,
    concurrency,
  };
};

// Private exchanges authenticate every payload with its direction and context.
// A range packet appends its offset and length to its lane prefix.
const lanePrefix = (unit, direction, ref) => {
  const { namespace, hash, digest } = ref;
  return [unit, direction, namespace, hash, digest];
};

const encodeMessage = async (key, context, value) => {
  if (!key) return value;
  return sealText(key, value, context);
};

const decodeMessage = async (key, context, payload) => {
  if (!key) return payload;
  if (typeof payload !== 'string') {
    throw codedError('ECIPHER', 'Expected cipher');
  }
  return openText(key, payload, context);
};

// A sealed reply carries the fresh value of its request in its context,
// so a relay cannot answer one request with the reply to another
const requestNonce = (args) => {
  const { nonce } = args ?? {};
  const isNonce = typeof nonce === 'string' && nonce.length <= 64;
  return isNonce ? nonce : null;
};

// A pull asks in the clear: its reply names all of the request
const pullRequest = (args) => ({
  cursor: args.cursor ?? null,
  selection: args.selection ?? null,
  limit: args.limit ?? null,
  snapshots: args.snapshots ?? null,
  nonce: requestNonce(args),
});

const stopStream = async (stream) => {
  try {
    await stream.terminate();
  } catch {
    // A peer may already have closed the stream.
  }
};

// Authorization callbacks permit an operation only by returning true
const binaryGrant = (access, right, ref) => async () => {
  await access.binary(right, ref);
  return true;
};

const laneAuthorize = async (lane) => {
  const verdict = await lane.authorize();
  if (verdict !== true) throw accessDenied();
};

const makePacket = async (part, lane, signal) => {
  signal.throwIfAborted();
  const { offset, length } = part;
  const bytes = await lane.reader.read(offset, length);
  await laneAuthorize(lane);
  signal.throwIfAborted();
  const context = [...lane.prefix, offset, length];
  return lane.key ? sealBytes(lane.key, bytes, context) : bytes;
};

const writeFrames = async (stream, bytes, signal) => {
  for (let at = 0; at < bytes.byteLength; at += FRAME_BYTES) {
    signal.throwIfAborted();
    const frame = bytes.subarray(at, at + FRAME_BYTES);
    if (!stream.write(frame)) await stream.drain();
  }
};

async function* transferPackets(readable, parts, signal) {
  let { value: part } = parts.next();
  let used = 0;
  let packet = null;
  for await (const frame of readable) {
    let at = 0;
    while (at < frame.byteLength) {
      signal.throwIfAborted();
      if (!part) {
        throw codedError('EPROTOCOL', 'Transfer exceeded declared length');
      }
      const { packetSize } = part;
      const take = Math.min(frame.byteLength - at, packetSize - used);
      const piece = frame.subarray(at, at + take);
      at += take;
      if (used === 0 && take === packetSize) {
        yield { part, packet: piece };
        part = parts.next().value;
        continue;
      }
      packet ??= new Uint8Array(packetSize);
      packet.set(piece, used);
      used += take;
      if (used === packetSize) {
        yield { part, packet };
        part = parts.next().value;
        packet = null;
        used = 0;
      }
    }
  }
  if (part) {
    throw codedError('EPROTOCOL', 'Transfer ended early');
  }
}

const acceptPacket = async ({ part, packet }, lane, signal) => {
  const { offset, length } = part;
  const { key } = lane;
  const context = [...lane.prefix, offset, length];
  const bytes = key ? await openBytes(key, packet, context) : packet;
  if (bytes.byteLength !== length) {
    throw codedError('EPROTOCOL', 'Invalid range length');
  }
  signal.throwIfAborted();
  await laneAuthorize(lane);
  await lane.draft.write(bytes, offset, { signal });
};

// One plan crosses one stream: a lane with a reader sends, a lane with a draft
// receives. Up to plan.concurrency packets are prepared at once and keep their
// order. The first failure aborts the rest and terminates the stream; every
// started packet settles before the transfer does. A caller-side transfer
// resolves to the peer's reply to `request`.
const transfer = async (stream, plan, lane, outer, request) => {
  const controller = new AbortController();
  const signal = AbortSignal.any([outer, controller.signal]);
  const fail = (error) => controller.abort(error);
  const sending = lane.reader !== undefined;
  const pending = [];
  const next = async () => {
    const bytes = await pending.shift();
    if (sending) await writeFrames(stream, bytes, signal);
  };
  const pump = async () => {
    signal.throwIfAborted();
    const items = sending
      ? plan.parts
      : transferPackets(stream, plan.parts, signal);
    for await (const item of items) {
      const job = sending
        ? makePacket(item, lane, signal)
        : acceptPacket(item, lane, signal);
      job.catch(fail);
      pending.push(job);
      if (pending.length >= plan.concurrency) await next();
    }
    while (pending.length > 0) await next();
    if (sending) stream.end();
  };
  let stopping = null;
  const stop = () => {
    stopping ??= stopStream(stream);
  };
  signal.addEventListener('abort', stop, { once: true });
  try {
    signal.throwIfAborted();
    const reply = request?.(signal);
    const replied = reply?.catch(fail);
    await Promise.all([pump().catch(fail), replied]);
    await Promise.allSettled(pending);
    signal.throwIfAborted();
    return reply;
  } catch (error) {
    fail(error);
    throw error;
  } finally {
    signal.removeEventListener('abort', stop);
    if (signal.aborted) stop();
    await stopping;
  }
};

module.exports = {
  binaryGrant,
  decodeMessage,
  encodeMessage,
  requestNonce,
  pullRequest,
  forgetUpload,
  invalidRanges,
  keyedSignal,
  lanePrefix,
  localBinaryRef,
  missingRanges,
  stopStream,
  transfer,
  transferPlan,
  withTransfer,
};
