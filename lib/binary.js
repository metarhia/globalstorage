'use strict';

const { codedError } = require('./format.js');
const { binaryCipherFiles, binaryFolder } = require('./binary-encryption.js');
const { openBody } = require('./fsi-memory.js');
const { createHash } = require('./sha256-node.js');
const { isDigest, isSegment, isUuid, isPlainObject } = require('./format.js');
const { createUuid, sha256, jsonStem } = require('./format.js');
const { merkleRoot } = require('./merkle.js');

const BINARY_VERSION = 1;
const BINARY_CHUNK = 4 * 1024 * 1024;
const BINARY_MAX_CHUNK = 16 * 1024 * 1024;
const BINARY_MAX_CHUNKS = 16384;
const BINARY_MAX_RANGES = 16384;
const BINARY_MAX_READ = 16 * 1024 * 1024;
const BINARY_MAX_WRITE = 16 * 1024 * 1024;
const BINARY_MAX_INFLIGHT = 64 * 1024 * 1024;
const BINARY_MAX_HANDLES = 256;
const BINARY_MAX_DESCRIPTORS = 1024;
const BINARY_MAX_OPERATIONS = 256;
const BINARY_BLOCK = 1024 * 1024;
const BINARY_HASHES = 4;
const BINARY_HASH_KINDS = ['sha256', 'tree'];
const BINARY_TREE_LEAF = 64 * 1024;
const BINARY_STATES = ['pending', 'sealed'];
const BINARY_MISSING = 'BINARY_MISSING';
const BINARY_BUSY = 'BINARY_BUSY';

const binaryMissing = () => codedError(BINARY_MISSING, 'Binary is unavailable');

const binaryBusy = () => codedError(BINARY_BUSY, 'Binary is in use');

const binaryRetentionKey = (namespace, body) => `body:${namespace}:${body}`;

const binaryMutationKey = (namespace, body) => `binary:${namespace}:${body}`;

const binaryDescriptorKey = (namespace, digest) =>
  `sealed:${namespace}:${digest}`;

const binaryPartSize = (files) => {
  const { partSize } = files;
  return Number.isFinite(partSize) ? partSize : null;
};

const binaryCheckLength = (value, maximum) => {
  const isLength = Number.isSafeInteger(value) && value >= 0;
  if (!isLength || value > maximum) throw new RangeError('Invalid range');
  return value;
};

const binaryIsChunkSize = (value) =>
  Number.isSafeInteger(value) && value > 0 && value <= BINARY_MAX_CHUNK;

const binaryIsTreeChunk = (value) =>
  binaryIsChunkSize(value) &&
  value >= BINARY_TREE_LEAF &&
  (value & (value - 1)) === 0;

const binaryHashKind = (value) => value.hash ?? 'sha256';

// Only the tree scheme is written, so SHA-256 files stay unchanged
const binaryHashField = (hash) => (hash === 'tree' ? { hash } : {});

const binaryCheckHash = (hash, chunkSize) => {
  if (!BINARY_HASH_KINDS.includes(hash)) return false;
  return hash !== 'tree' || binaryIsTreeChunk(chunkSize);
};

// RFC 9162 2.1.1 over 64 KiB leaves: a power-of-two chunk is a complete
// subtree, so chunk roots combine into the root of the whole object.
// WebCrypto copies its input when called, so one buffer serves every leaf
const binaryTreeChunk = async (bytes) => {
  const scratch = new Uint8Array(BINARY_TREE_LEAF + 1);
  const leaves = [];
  for (let at = 0; at < bytes.length; at += BINARY_TREE_LEAF) {
    const leaf = bytes.subarray(at, at + BINARY_TREE_LEAF);
    scratch.set(leaf, 1);
    leaves.push(sha256(scratch.subarray(0, leaf.length + 1)));
  }
  return merkleRoot(await Promise.all(leaves));
};

const binaryChunkHash = (value) =>
  binaryHashKind(value) === 'tree' ? binaryTreeChunk : sha256;

const binaryBlockSize = (chunkSize) => {
  const count = Math.max(1, Math.floor(BINARY_CHUNK / chunkSize));
  return chunkSize * count;
};

const binaryContains = (ranges, start, end) => {
  if (start === end) return true;
  for (let i = 0; i < ranges.length; i++) {
    const range = ranges[i];
    if (range[0] <= start && range[1] >= end) return true;
  }
  return false;
};

const binaryOverlaps = (ranges, start, end) => {
  for (let i = 0; i < ranges.length; i++) {
    const range = ranges[i];
    if (start < range[1] && end > range[0]) return true;
  }
  return false;
};

const binaryAddRange = (ranges, start, end) => {
  const result = [];
  let from = start;
  let to = end;
  let isPlaced = false;
  for (let i = 0; i < ranges.length; i++) {
    const range = ranges[i];
    if (range[1] < from) {
      result.push(range);
    } else if (range[0] > to) {
      if (!isPlaced) result.push([from, to]);
      isPlaced = true;
      result.push(range);
    } else {
      from = Math.min(from, range[0]);
      to = Math.max(to, range[1]);
    }
  }
  if (!isPlaced) result.push([from, to]);
  if (result.length > BINARY_MAX_RANGES) {
    throw new RangeError('Too many disjoint binary ranges');
  }
  return result;
};

const binaryCutRange = (ranges, start, end) => {
  const result = [];
  for (let i = 0; i < ranges.length; i++) {
    const range = ranges[i];
    if (range[1] <= start || range[0] >= end) {
      result.push(range);
      continue;
    }
    if (range[0] < start) result.push([range[0], start]);
    if (range[1] > end) result.push([end, range[1]]);
  }
  if (result.length > BINARY_MAX_RANGES) {
    throw new RangeError('Too many disjoint binary ranges');
  }
  return result;
};

const binaryTotal = (ranges) => {
  let total = 0;
  for (let i = 0; i < ranges.length; i++) {
    const range = ranges[i];
    total += range[1] - range[0];
  }
  return total;
};

const binaryCopyRanges = (ranges) =>
  ranges.map((range) => [range[0], range[1]]);

const binaryManifest = (value) => {
  if (!isPlainObject(value)) throw new TypeError('Invalid binary manifest');
  const { size, chunkSize, digest, chunks } = value;
  const hash = binaryHashKind(value);
  const isSize = Number.isSafeInteger(size) && size >= 0;
  const isShape = isSize && binaryIsChunkSize(chunkSize) && isDigest(digest);
  const isHash = binaryCheckHash(hash, chunkSize);
  if (!isShape || !isHash || !Array.isArray(chunks)) {
    throw new TypeError('Invalid binary manifest');
  }
  const count = Math.ceil(size / chunkSize);
  if (chunks.length !== count || count > BINARY_MAX_CHUNKS) {
    throw new TypeError('Invalid binary manifest chunk count');
  }
  const list = [];
  for (let i = 0; i < count; i++) {
    const chunk = chunks[i];
    if (!isDigest(chunk)) throw new TypeError('Invalid binary chunk digest');
    list.push(chunk);
  }
  return Object.freeze({
    size,
    chunkSize,
    digest,
    chunks: Object.freeze(list),
    ...binaryHashField(hash),
  });
};

const binarySameManifest = (left, right) => {
  if (left.size !== right.size || left.digest !== right.digest) return false;
  if (left.chunkSize !== right.chunkSize) return false;
  if (binaryHashKind(left) !== binaryHashKind(right)) return false;
  for (let i = 0; i < left.chunks.length; i++) {
    if (left.chunks[i] !== right.chunks[i]) return false;
  }
  return true;
};

const binaryCheckRanges = (ranges, limit, alignment) => {
  if (!Array.isArray(ranges) || ranges.length > BINARY_MAX_RANGES) return false;
  let previous = -1;
  for (let i = 0; i < ranges.length; i++) {
    const range = ranges[i];
    if (!Array.isArray(range) || range.length !== 2) return false;
    const start = range[0];
    const end = range[1];
    const isInteger = Number.isSafeInteger(start) && Number.isSafeInteger(end);
    const isOrdered = isInteger && start > previous && end > start;
    if (!isOrdered || end > limit) return false;
    const isStartAligned = start % alignment === 0;
    const isEndAligned = end === limit || end % alignment === 0;
    if (!isStartAligned || !isEndAligned) return false;
    previous = end;
  }
  return true;
};

const binaryReceipt = (value, manifest, namespace, body, partSize) => {
  const { size, length, chunkSize, ranges, state } = value;
  const isOwner = value.namespace === namespace && value.body === body;
  const isFormat = value.version === BINARY_VERSION && isOwner;
  const isSize = size === null || (Number.isSafeInteger(size) && size >= 0);
  const isLength = Number.isSafeInteger(length) && length >= 0;
  const isBounded = isSize && isLength && (size === null || length <= size);
  const isState = BINARY_STATES.includes(state);
  const hash = binaryHashKind(value);
  const isHash = binaryCheckHash(hash, chunkSize);
  const isValid = isFormat && isBounded && isState && isHash;
  if (!isValid || !binaryIsChunkSize(chunkSize)) {
    throw new Error('Invalid binary receipt');
  }
  if (value.partSize !== partSize) throw new Error('Binary part size changed');
  const isManifest = manifest === null || manifest.size === size;
  const isSealed =
    state === 'pending' || (manifest !== null && size === length);
  const alignment = manifest !== null && state === 'pending' ? chunkSize : 1;
  const isRanges = binaryCheckRanges(ranges, length, alignment);
  const isTail = alignment === 1 || length === size || length % alignment === 0;
  if (!isManifest || !isSealed || !isRanges || !isTail) {
    throw new Error('Invalid binary receipt');
  }
  const isCovered = state === 'pending' || binaryContains(ranges, 0, length);
  const isChunked = manifest === null || manifest.chunkSize === chunkSize;
  const isHashed = manifest === null || binaryHashKind(manifest) === hash;
  if (!isCovered || !isChunked || !isHashed) {
    throw new Error('Invalid binary receipt');
  }
  const version = BINARY_VERSION;
  return {
    version,
    namespace,
    body,
    partSize,
    size,
    length,
    chunkSize,
    manifest,
    ranges,
    state,
    ...binaryHashField(hash),
  };
};

const binaryDescriptor = (text, namespace, digest, partSize) => {
  if (text === undefined) return null;
  const value = JSON.parse(text);
  if (!isPlainObject(value)) throw new Error('Invalid binary descriptor');
  const manifest = binaryManifest(value.manifest);
  const { body, pinned } = value;
  const isOwner = value.namespace === namespace && manifest.digest === digest;
  const isFormat = value.version === BINARY_VERSION && isOwner;
  const isValid = isFormat && isUuid(body) && typeof pinned === 'boolean';
  if (!isValid) throw new Error('Invalid binary descriptor');
  if (value.partSize !== partSize) throw new Error('Binary part size changed');
  const version = BINARY_VERSION;
  return { version, namespace, body, partSize, pinned, manifest };
};

const binaryRef = (ref) => {
  if (!isPlainObject(ref)) throw new TypeError('Invalid binary reference');
  const { namespace, digest, size } = ref;
  const isSize =
    size === undefined || (Number.isSafeInteger(size) && size >= 0);
  if (!isSegment(namespace) || !isDigest(digest) || !isSize) {
    throw new TypeError('Invalid binary reference');
  }
  return { namespace, digest, size };
};

const binaryRefOf = (descriptor) => {
  const { namespace, manifest } = descriptor;
  const { digest, size } = manifest;
  return { namespace, digest, size };
};

const binaryProgress = (receipt) => {
  const { size, length, ranges } = receipt;
  const confirmed = binaryTotal(ranges);
  return { size, length, confirmed, ranges: binaryCopyRanges(ranges) };
};

const binarySettle = async (promise) => {
  try {
    await promise;
  } catch {
    // ignore: the stream is being cancelled
  }
};

// One traversal feeds the whole-file context while complete chunks are
// hashed natively, a bounded number at a time, and the next block is read
const binaryScan = async (stream, receipt, signal) => {
  const { size, chunkSize } = receipt;
  const isTree = binaryHashKind(receipt) === 'tree';
  const chunkHash = binaryChunkHash(receipt);
  const whole = isTree ? null : createHash('sha256');
  const chunks = [];
  const reader = stream.getReader();
  let next = size > 0 ? reader.read() : null;
  let chunk = null;
  let used = 0;
  let position = 0;
  const hash = async (bytes) => {
    const digest = chunkHash(bytes);
    digest.catch(() => {});
    chunks.push(digest);
    const waiting = chunks.length - BINARY_HASHES - 1;
    if (waiting >= 0) await chunks[waiting];
  };
  try {
    while (position < size) {
      signal?.throwIfAborted();
      const { done, value } = await next;
      next = null;
      if (done || value.length > size - position) {
        throw new Error('Confirmed binary bytes are missing');
      }
      if (position + value.length < size) next = reader.read();
      whole?.update(value);
      let offset = 0;
      while (offset < value.length) {
        const length = Math.min(chunkSize, size - position + used);
        const count = Math.min(length - used, value.length - offset);
        const piece = value.subarray(offset, offset + count);
        offset += count;
        position += count;
        if (used === 0 && count === length) {
          await hash(piece);
          continue;
        }
        chunk ??= new Uint8Array(length);
        chunk.set(piece, used);
        used += count;
        if (used < length) continue;
        const bytes = chunk;
        chunk = null;
        used = 0;
        await hash(bytes);
      }
    }
  } finally {
    next?.catch(() => {});
    await binarySettle(reader.cancel());
  }
  const roots = await Promise.all(chunks);
  const digest = isTree ? await merkleRoot(roots) : whole.digest('hex');
  const field = binaryHashField(binaryHashKind(receipt));
  return { size, chunkSize, digest, chunks: roots, ...field };
};

const binaryHold = async (files, key) => {
  const acquired = Promise.withResolvers();
  const released = Promise.withResolvers();
  const hold = () => {
    acquired.resolve();
    return released.promise;
  };
  const held = files.lock(key, 'shared', hold);
  held.catch(acquired.reject);
  await acquired.promise;
  return () => {
    released.resolve();
    return held;
  };
};

// Cancellation settles the native read before releasing the protection held
// by its owner, including when cancellation races the first open.
const binaryStream = (open, options = {}) => {
  const { signal, streams, close, budget, blockSize, length } = options;
  let reader = null;
  let reading = null;
  let finishing = null;
  let onAbort = null;
  const lifecycle = { cancel: null };
  let remaining = length;
  const finish = (reason) => {
    if (finishing !== null) return finishing;
    signal?.removeEventListener('abort', onAbort);
    const stop = async () => {
      await binarySettle(reading);
      if (reader !== null) await binarySettle(reader.cancel(reason));
      try {
        await close?.();
      } finally {
        streams?.delete(lifecycle.cancel);
      }
    };
    finishing = stop();
    return finishing;
  };
  let controller;
  const cancel = (reason) => {
    if (finishing === null) controller.error(reason);
    return finish(reason);
  };
  lifecycle.cancel = cancel;
  const start = (value) => {
    controller = value;
    streams?.add(cancel);
    if (!signal) return;
    onAbort = () => binarySettle(cancel(signal.reason));
    if (signal.aborted) return void onAbort();
    signal.addEventListener('abort', onAbort, { once: true });
  };
  const read = async () => {
    reader ??= (await open()).getReader();
    return reader.read();
  };
  const pull = async () => {
    let release;
    try {
      const size = Math.min(remaining ?? blockSize, blockSize);
      release = budget?.reserve(size);
      reading = read();
      const { done, value } = await reading;
      reading = null;
      if (finishing !== null) return;
      if (!done) {
        if (remaining !== undefined) remaining -= value.byteLength;
        controller.enqueue(value);
      }
      if (done || remaining === 0) {
        await finish();
        controller.close();
      }
    } catch (error) {
      reading = null;
      await finish(error);
      throw error;
    } finally {
      release?.();
    }
  };
  return new ReadableStream(
    { start, pull, cancel: finish },
    { highWaterMark: 0 },
  );
};

const binaryTryRead = async (files, folder, body, offset, length) => {
  try {
    return await files.binary.read(folder, body, offset, length);
  } catch {
    return null;
  }
};

const binaryReadDescriptor = async (files, namespace, digest) => {
  const folder = binaryFolder(namespace, 'sealed');
  const text = await files.read(folder, `${digest}.json`);
  return binaryDescriptor(text, namespace, digest, binaryPartSize(files));
};

// A receipt names its manifest by digest, and the manifest is stored once in
// its own file: each chunk then rewrites only the small receipt. Receipts
// that still embed their manifest are read as before.
const binaryStoredManifests = new WeakMap();

const binaryReadManifest = async (files, namespace, id) => {
  const folder = binaryFolder(namespace, 'manifests');
  const text = await files.read(folder, `${id}.json`);
  if (text === undefined) throw new Error('Binary manifest is missing');
  const manifest = binaryManifest(JSON.parse(text));
  binaryStoredManifests.set(manifest, id);
  return manifest;
};

// The caller's known manifest of this draft spares reading its file again
const binaryReadReceipt = async (files, namespace, id, known = null) => {
  const folder = binaryFolder(namespace, 'pending');
  const text = await files.read(folder, `${id}.json`);
  if (text === undefined) return null;
  const value = JSON.parse(text);
  if (!isPlainObject(value)) throw new Error('Invalid binary receipt');
  let manifest = null;
  if (typeof value.manifest === 'string') {
    const isKnown = binaryStoredManifests.get(known) === id;
    manifest = isKnown ? known : await binaryReadManifest(files, namespace, id);
    if (manifest.digest !== value.manifest) {
      throw new Error('Invalid binary receipt');
    }
  } else if (value.manifest !== null) {
    manifest = binaryManifest(value.manifest);
  }
  return binaryReceipt(value, manifest, namespace, id, binaryPartSize(files));
};

const binaryWriteReceipt = async (files, receipt, signal) => {
  const { namespace, body, manifest } = receipt;
  const options = { signal };
  let stored = receipt;
  if (manifest !== null) {
    if (binaryStoredManifests.get(manifest) !== body) {
      const folder = binaryFolder(namespace, 'manifests');
      const text = JSON.stringify(manifest);
      await files.write(folder, `${body}.json`, text, options);
      binaryStoredManifests.set(manifest, body);
    }
    stored = { ...receipt, manifest: manifest.digest };
  }
  const folder = binaryFolder(namespace, 'pending');
  await files.write(folder, `${body}.json`, JSON.stringify(stored), options);
};

// The receipt goes first: a manifest left behind is swept by collection
const binaryRemoveReceipt = async (files, namespace, body) => {
  await files.remove(binaryFolder(namespace, 'pending'), `${body}.json`);
  await files.remove(binaryFolder(namespace, 'manifests'), `${body}.json`);
};

const binaryIsPinned = async (files, namespace, digest) => {
  const pins = binaryFolder(namespace, 'pins');
  const text = await files.read(pins, `${digest}.json`);
  return text !== undefined;
};

const binaryReclaim = (files, budget, namespace, body) => {
  const pending = binaryFolder(namespace, 'pending');
  const bodies = binaryFolder(namespace, 'bodies');
  const reclaim = async (isFree) => {
    if (!isFree) return false;
    const receipt = await files.read(pending, `${body}.json`);
    if (receipt !== undefined) return false;
    await files.binary.remove(bodies, body);
    budget.forget(bodies, body);
    return true;
  };
  return files.tryLock(binaryRetentionKey(namespace, body), reclaim);
};

const binaryPublish = async (files, receipt, signal) => {
  const { namespace, body, partSize, manifest } = receipt;
  const { digest } = manifest;
  const folder = binaryFolder(namespace, 'sealed');
  const publish = async () => {
    signal?.throwIfAborted();
    const current = await binaryReadDescriptor(files, namespace, digest);
    if (current === null) {
      const version = BINARY_VERSION;
      const pinned = false;
      const descriptor = {
        version,
        namespace,
        body,
        partSize,
        pinned,
        manifest,
      };
      const text = JSON.stringify(descriptor);
      await files.write(folder, `${digest}.json`, text, { signal });
      return descriptor;
    }
    if (current.manifest.size !== manifest.size) {
      throw new Error('Sealed binary conflicts with an existing digest');
    }
    return current;
  };
  const key = binaryDescriptorKey(namespace, digest);
  for (;;) {
    const descriptor = await files.lock(key, 'exclusive', publish);
    if (descriptor.body === body) return { descriptor, release: null };
    const retention = binaryRetentionKey(namespace, descriptor.body);
    const release = await binaryHold(files, retention);
    try {
      const current = await binaryReadDescriptor(files, namespace, digest);
      if (current?.body === descriptor.body) return { descriptor, release };
    } catch (error) {
      await release();
      throw error;
    }
    await release();
  }
};

const binaryDropSealed = (files, budget, descriptor, options) => {
  const { namespace, body, manifest } = descriptor;
  const { digest } = manifest;
  const sealed = binaryFolder(namespace, 'sealed');
  const pending = binaryFolder(namespace, 'pending');
  const bodies = binaryFolder(namespace, 'bodies');
  const drop = async (isFree) => {
    if (!isFree) return 'busy';
    const current = await binaryReadDescriptor(files, namespace, digest);
    if (current === null || current.body !== body) return 'missing';
    if (options.protectPin) {
      if (current.pinned) return 'pinned';
      if (await binaryIsPinned(files, namespace, digest)) return 'pinned';
    }
    if (options.remoteAvailable) {
      const isAvailable = await options.remoteAvailable(binaryRefOf(current));
      if (isAvailable !== true) return 'local-only';
    }
    const receipt = await files.read(pending, `${body}.json`);
    if (receipt !== undefined) return 'busy';
    await files.remove(sealed, `${digest}.json`);
    await files.binary.remove(bodies, body);
    budget.forget(bodies, body);
    return 'removed';
  };
  const lockDescriptor = (isFree) => {
    if (!isFree) return 'busy';
    return files.tryLock(binaryDescriptorKey(namespace, digest), drop);
  };
  return files.tryLock(binaryRetentionKey(namespace, body), lockDescriptor);
};

class BinaryBudget {
  #maxInflight = 0;
  #inflight = 0;
  #maxBytes = Infinity;
  #usedBytes = 0;
  #sizes = new Map();

  constructor(maxInflight, maxBytes) {
    this.#maxInflight = maxInflight;
    this.#maxBytes = maxBytes;
  }

  reserve(bytes) {
    if (bytes > this.#maxInflight - this.#inflight) {
      throw new RangeError('Binary in-flight byte limit exceeded');
    }
    this.#inflight += bytes;
    return () => {
      this.#inflight -= bytes;
    };
  }

  async #track(files, key, folder, body) {
    if (this.#sizes.has(key)) return;
    const physical = Math.max(0, await files.binary.size(folder, body));
    if (this.#sizes.has(key)) return;
    this.#sizes.set(key, physical);
    this.#usedBytes += physical;
  }

  async #update(files, folder, body, size, isGrowOnly) {
    if (this.#maxBytes === Infinity) return;
    const key = `${folder}/${body}`;
    await this.#track(files, key, folder, body);
    const current = this.#sizes.get(key);
    if (isGrowOnly && size <= current) return;
    const usedBytes = this.#usedBytes + size - current;
    if (size > current && usedBytes > this.#maxBytes) {
      throw new RangeError('Binary storage limit exceeded');
    }
    this.#usedBytes = usedBytes;
    this.#sizes.set(key, size);
  }

  resize(files, folder, body, size) {
    return this.#update(files, folder, body, size, false);
  }

  grow(files, folder, body, end) {
    return this.#update(files, folder, body, end, true);
  }

  forget(folder, body) {
    const key = `${folder}/${body}`;
    const current = this.#sizes.get(key);
    if (current === undefined) return;
    this.#usedBytes -= current;
    this.#sizes.delete(key);
  }
}

class BinaryReader {
  #source = null;
  #handles = null;
  #budget = null;
  #release = null;
  #closing = null;
  #reads = new Set();
  #streams = new Set();

  constructor(context, descriptor, release) {
    const { namespace, manifest } = descriptor;
    this.#handles = context.handles;
    this.#budget = context.budget;
    this.#release = release;
    const bodies = binaryFolder(namespace, 'bodies');
    this.#source = openBody(context.files.binary, bodies, descriptor.body);
    this.namespace = namespace;
    this.digest = manifest.digest;
    this.size = manifest.size;
    Object.freeze(this);
  }

  #check() {
    if (this.#closing !== null) throw new Error('Binary reader is closed');
    if (this.#reads.size + this.#streams.size >= BINARY_MAX_OPERATIONS) {
      throw new Error('Binary reader operation limit reached');
    }
  }

  async read(offset, length) {
    this.#check();
    binaryCheckLength(offset, this.size);
    binaryCheckLength(length, BINARY_MAX_READ);
    binaryCheckLength(offset + length, this.size);
    if (length === 0) return new Uint8Array(0);
    const release = this.#budget.reserve(length);
    const read = this.#source.read(offset, length);
    this.#reads.add(read);
    try {
      return await read;
    } finally {
      this.#reads.delete(read);
      release();
    }
  }

  // A lazy blob reads the stored parts directly and is not protected by this
  // reader: once the binary is removed, reading it fails
  async blob(options = {}) {
    this.#check();
    const { type = '' } = options;
    if (typeof type !== 'string') throw new TypeError('Invalid blob type');
    const making = this.#source.blob
      ? this.#source.blob(this.size, type)
      : new Response(this.stream()).blob();
    this.#reads.add(making);
    try {
      const blob = await making;
      return blob.type === type ? blob : new Blob([blob], { type });
    } finally {
      this.#reads.delete(making);
    }
  }

  stream(offset = 0, length = undefined, options = {}) {
    this.#check();
    const { blockSize = BINARY_BLOCK, signal } = options;
    const count = length ?? this.size - offset;
    binaryCheckLength(offset, this.size);
    binaryCheckLength(count, this.size);
    binaryCheckLength(offset + count, this.size);
    if (blockSize < 1) throw new RangeError('Invalid stream block size');
    binaryCheckLength(blockSize, BINARY_MAX_READ);
    const source = this.#source;
    const open = () => source.stream(offset, count, blockSize);
    return binaryStream(open, {
      blockSize,
      signal,
      budget: this.#budget,
      length: count,
      streams: this.#streams,
    });
  }

  close() {
    this.#closing ??= this.#close();
    return this.#closing;
  }

  async #close() {
    const reason = new Error('Binary reader is closed');
    const stopping = Array.from(this.#streams, (stop) => stop(reason));
    await Promise.allSettled([...stopping, ...this.#reads]);
    this.#handles.delete(this);
    await this.#release();
  }
}

class BinaryDraft {
  #context = null;
  #files = null;
  #budget = null;
  #release = null;
  #reader = null;
  #pending = new Set();
  #streams = new Set();
  #writers = new Set();
  #sealing = null;
  #closing = null;
  #bodies = '';

  constructor(context, draft) {
    this.#context = context;
    this.#files = context.files;
    this.#budget = context.budget;
    this.#release = draft.release;
    this.#reader = draft.reader;
    this.namespace = draft.namespace;
    this.id = draft.id;
    this.manifest = draft.manifest;
    this.recovery = draft.recovery;
    this.#bodies = binaryFolder(draft.namespace, 'bodies');
    Object.freeze(this);
  }

  #check() {
    if (this.#closing !== null) throw new Error('Binary draft is closed');
    const count = this.#pending.size + this.#streams.size + this.#writers.size;
    if (count >= BINARY_MAX_OPERATIONS) {
      throw new Error('Binary draft operation limit reached');
    }
  }

  async #track(promise) {
    this.#pending.add(promise);
    try {
      return await promise;
    } finally {
      this.#pending.delete(promise);
    }
  }

  #mutate(fn) {
    const key = binaryMutationKey(this.namespace, this.id);
    return this.#files.lock(key, 'exclusive', fn);
  }

  #inspect(fn) {
    const key = binaryMutationKey(this.namespace, this.id);
    return this.#files.lock(key, 'shared', fn);
  }

  async #load() {
    const { namespace, id } = this;
    const { manifest } = this;
    const files = this.#files;
    const receipt = await binaryReadReceipt(files, namespace, id, manifest);
    if (receipt !== null) return receipt;
    if (this.#reader !== null) throw new Error('Sealed binary is immutable');
    throw binaryMissing();
  }

  async #loadPending() {
    const receipt = await this.#load();
    if (receipt.state !== 'pending') throw new Error('Binary is sealing');
    return receipt;
  }

  #save(receipt, signal) {
    return binaryWriteReceipt(this.#files, receipt, signal);
  }

  async write(bytes, offset, options = {}) {
    this.#check();
    if (!(bytes instanceof Uint8Array)) {
      throw new TypeError('Binary write expects Uint8Array');
    }
    if (offset !== undefined) binaryCheckLength(offset, Infinity);
    binaryCheckLength(bytes.byteLength, BINARY_MAX_WRITE);
    const release = this.#budget.reserve(bytes.byteLength);
    try {
      const owned = new Uint8Array(bytes);
      const writing = this.#track(this.#write(owned, offset, options, true));
      return writing.finally(release);
    } catch (error) {
      release();
      throw error;
    }
  }

  // An owned buffer may be handed to the file system and is not used after.
  // Chunk hashes need only the manifest, so a positioned write checks them
  // before the lock and concurrent receivers hash in parallel
  async #write(bytes, offset, options, isOwned = false) {
    const { overwrite = false, signal } = options;
    signal?.throwIfAborted();
    if (this.#reader !== null) throw new Error('Sealed binary is immutable');
    if (overwrite && this.manifest !== null) {
      throw new TypeError('Manifest-bound binary cannot be overwritten');
    }
    const end = (offset ?? 0) + bytes.byteLength;
    const isChecked = this.manifest !== null && offset !== undefined;
    if (isChecked && end > offset) await this.#verify(bytes, offset, end);
    const write = () =>
      this.#writeLocked(bytes, offset, overwrite, signal, isOwned, isChecked);
    return this.#mutate(write);
  }

  // Overwrite order: withdraw confirmation, write bytes, confirm again
  async #writeLocked(bytes, offset, isOverwrite, signal, isOwned, isChecked) {
    const receipt = await this.#loadPending();
    const start = offset ?? receipt.length;
    const end = start + bytes.byteLength;
    binaryCheckLength(
      end,
      receipt.size ?? receipt.chunkSize * BINARY_MAX_CHUNKS,
    );
    if (start === end) return binaryProgress(receipt);
    signal?.throwIfAborted();
    const verified = receipt.manifest !== null;
    if (verified) {
      if (!isChecked) await this.#verify(bytes, start, end);
      if (binaryContains(receipt.ranges, start, end)) {
        return binaryProgress(receipt);
      }
    }
    const isOverlap = binaryOverlaps(receipt.ranges, start, end);
    if (isOverlap && !verified && !isOverwrite) {
      throw new Error('Binary write overlaps confirmed bytes');
    }
    const ranges = binaryAddRange(receipt.ranges, start, end);
    await this.#budget.grow(this.#files, this.#bodies, this.id, end);
    let current = receipt;
    if (isOverlap && !verified) {
      const withdrawn = binaryCutRange(receipt.ranges, start, end);
      current = { ...receipt, ranges: withdrawn };
      await this.#save(current, signal);
    }
    signal?.throwIfAborted();
    await this.#files.binary.write(this.#bodies, this.id, start, bytes, {
      signal,
      transfer: isOwned,
    });
    const length = Math.max(current.length, end);
    const next = { ...current, length, ranges };
    await this.#save(next, signal);
    return binaryProgress(next);
  }

  async #verify(bytes, start, end) {
    const { size, chunkSize, chunks } = this.manifest;
    const chunkHash = binaryChunkHash(this.manifest);
    const isStartAligned = start % chunkSize === 0;
    const isEndAligned = end === size || end % chunkSize === 0;
    if (!isStartAligned || !isEndAligned) {
      throw new RangeError('Binary write is not aligned to manifest chunks');
    }
    const hashes = [];
    for (let position = start; position < end; position += chunkSize) {
      const from = position - start;
      const to = Math.min(end, position + chunkSize) - start;
      hashes.push(chunkHash(bytes.subarray(from, to)));
    }
    const digests = await Promise.all(hashes);
    const first = start / chunkSize;
    for (let i = 0; i < digests.length; i++) {
      if (digests[i] !== chunks[first + i]) {
        throw new Error('Binary chunk hash mismatch');
      }
    }
  }

  // Groups sequential bytes into one physical part (browser) or one 4 MiB
  // block (node) per write and receipt; close() acknowledges the tail
  writer(options = {}) {
    this.#check();
    const { offset, signal } = options;
    const { partSize } = this.#files;
    const physical = Number.isFinite(partSize) ? partSize : BINARY_CHUNK;
    const manifest = this.manifest;
    const group = manifest ? binaryBlockSize(manifest.chunkSize) : physical;
    let buffer = null;
    let start = 0;
    let used = 0;
    let limit = 0;
    let release = null;
    const queued = [];
    let controller;
    const events = { cancel: null, onAbort: null };
    let flushing = null;
    const stop = () => {
      if (release === null) return;
      const releaseBuffer = release;
      release = null;
      if (flushing === null) releaseBuffer();
      else flushing.then(releaseBuffer, releaseBuffer);
      buffer = null;
      signal?.removeEventListener('abort', events.onAbort);
      this.#writers.delete(events.cancel);
      for (let i = 0; i < queued.length; i++) queued[i]();
      queued.length = 0;
    };
    const cancel = (reason) => {
      controller.error(reason);
      stop();
    };
    const onAbort = () => cancel(signal.reason);
    events.cancel = cancel;
    events.onAbort = onAbort;
    const flush = async () => {
      if (used === 0) return;
      const bytes = buffer.subarray(0, used);
      flushing = this.#track(this.#write(bytes, start, { signal }));
      try {
        await flushing;
      } finally {
        flushing = null;
      }
      if (buffer === null) return;
      start += used;
      used = 0;
      limit = group - (start % group);
    };
    const sink = {
      start: async (value) => {
        controller = value;
        signal?.throwIfAborted();
        release = this.#budget.reserve(group);
        this.#writers.add(cancel);
        signal?.addEventListener('abort', onAbort, { once: true });
        try {
          start = offset ?? (await this.progress()).length;
          binaryCheckLength(start, Infinity);
          if (buffer === null && release !== null) {
            buffer = new Uint8Array(group);
          }
          limit = group - (start % group);
        } catch (error) {
          stop();
          throw error;
        }
      },
      write: async (chunk) => {
        const releaseChunk = queued.shift();
        try {
          let position = 0;
          while (position < chunk.length) {
            if (buffer === null) return;
            const count = Math.min(limit - used, chunk.length - position);
            buffer.set(chunk.subarray(position, position + count), used);
            used += count;
            position += count;
            if (used === limit) await flush();
          }
        } catch (error) {
          stop();
          throw error;
        } finally {
          releaseChunk?.();
        }
      },
      close: async () => {
        try {
          await flush();
        } finally {
          stop();
        }
      },
      abort: stop,
    };
    const size = (chunk) => {
      try {
        if (!(chunk instanceof Uint8Array)) {
          throw new TypeError('Binary writer expects Uint8Array');
        }
        binaryCheckLength(chunk.byteLength, BINARY_MAX_WRITE);
        if (release === null) throw new Error('Binary writer is closed');
        if (queued.length >= BINARY_MAX_OPERATIONS) {
          throw new Error('Binary writer queue limit reached');
        }
        queued.push(this.#budget.reserve(Math.max(1, chunk.buffer.byteLength)));
        return Math.max(1, chunk.byteLength);
      } catch (error) {
        stop();
        throw error;
      }
    };
    return new WritableStream(sink, { highWaterMark: group, size });
  }

  async truncate(size) {
    this.#check();
    binaryCheckLength(size, Infinity);
    return this.#track(this.#truncate(size));
  }

  async #truncate(size) {
    if (this.#reader !== null || this.manifest !== null) {
      throw new Error('Sealed or manifest-bound binary cannot be truncated');
    }
    const truncate = async () => {
      const receipt = await this.#loadPending();
      binaryCheckLength(size, receipt.chunkSize * BINARY_MAX_CHUNKS);
      const ranges = binaryCutRange(receipt.ranges, size, Infinity);
      const declared = receipt.size === null ? null : size;
      const next = { ...receipt, size: declared, length: size, ranges };
      await this.#budget.resize(this.#files, this.#bodies, this.id, size);
      if (size < receipt.length) await this.#save(next);
      await this.#files.binary.truncate(this.#bodies, this.id, size);
      if (size >= receipt.length) await this.#save(next);
      return binaryProgress(next);
    };
    return this.#mutate(truncate);
  }

  async read(offset, length) {
    this.#check();
    binaryCheckLength(offset, Infinity);
    binaryCheckLength(length, BINARY_MAX_READ);
    binaryCheckLength(offset + length, Infinity);
    if (this.#reader !== null) return this.#reader.read(offset, length);
    const release = this.#budget.reserve(length);
    try {
      return await this.#track(this.#read(offset, length));
    } finally {
      release();
    }
  }

  #read(offset, length) {
    const read = async () => {
      if (this.#reader !== null) return this.#reader.read(offset, length);
      const receipt = await this.#load();
      if (!binaryContains(receipt.ranges, offset, offset + length)) {
        throw new RangeError('Binary range is not confirmed');
      }
      if (length === 0) return new Uint8Array(0);
      return this.#files.binary.read(this.#bodies, this.id, offset, length);
    };
    return this.#inspect(read);
  }

  stream(offset = 0, length = undefined, options = {}) {
    this.#check();
    if (this.#reader !== null) {
      return this.#reader.stream(offset, length, options);
    }
    const { blockSize = BINARY_BLOCK, signal } = options;
    binaryCheckLength(offset, Infinity);
    if (blockSize < 1) throw new RangeError('Invalid stream block size');
    binaryCheckLength(blockSize, BINARY_MAX_READ);
    if (length !== undefined) {
      binaryCheckLength(length, Infinity);
      binaryCheckLength(offset + length, Infinity);
    }
    let release = null;
    const open = async () => {
      const key = binaryMutationKey(this.namespace, this.id);
      release = await binaryHold(this.#files, key);
      signal?.throwIfAborted();
      if (this.#reader !== null) {
        return this.#reader.stream(offset, length, { blockSize, signal });
      }
      const receipt = await this.#load();
      const count = length ?? receipt.length - offset;
      binaryCheckLength(count, Infinity);
      if (!binaryContains(receipt.ranges, offset, offset + count)) {
        throw new RangeError('Binary range is not confirmed');
      }
      return this.#files.binary.stream(
        this.#bodies,
        this.id,
        offset,
        count,
        blockSize,
      );
    };
    const close = () => release?.();
    return binaryStream(open, {
      blockSize,
      signal,
      budget: this.#budget,
      streams: this.#streams,
      length,
      close,
    });
  }

  #sealedProgress() {
    const { size } = this.#reader;
    const ranges = size > 0 ? [[0, size]] : [];
    return { size, length: size, confirmed: size, ranges };
  }

  async progress() {
    this.#check();
    if (this.#reader !== null) return this.#sealedProgress();
    const inspect = async () => {
      if (this.#reader !== null) return this.#sealedProgress();
      return binaryProgress(await this.#load());
    };
    return this.#track(this.#inspect(inspect));
  }

  async seal(options = {}) {
    this.#check();
    if (
      options.authorize !== undefined &&
      typeof options.authorize !== 'function'
    ) {
      throw new TypeError(
        'Binary publication requires an authorization callback',
      );
    }
    if (this.#sealing) throw binaryBusy();
    this.#sealing = this.#sealOnce(options);
    return this.#track(this.#sealing);
  }

  async #sealOnce(options) {
    try {
      return await this.#seal(options);
    } finally {
      this.#sealing = null;
    }
  }

  // Frozen under the exclusive mutation lock: one traversal hashes the whole
  // file and every chunk, then the descriptor is published before the
  // receipt is retired
  async #seal({ signal, authorize, published }) {
    const seal = async () => {
      signal?.throwIfAborted();
      if (this.#reader !== null) {
        const { namespace, digest, size } = this.#reader;
        const ref = { namespace, digest, size };
        const read = (offset, length) => this.#reader.read(offset, length);
        const isAuthorized = await authorize?.(ref, read);
        if (isAuthorized === false) {
          throw new Error('Binary publication is not authorized');
        }
        await published?.(ref);
        return;
      }
      const loaded = await this.#load();
      const isPending = loaded.state === 'pending';
      const receipt = isPending ? await this.#freeze(loaded, signal) : loaded;
      const read = async (offset, length) => {
        binaryCheckLength(offset, receipt.size);
        binaryCheckLength(length, BINARY_MAX_READ);
        binaryCheckLength(offset + length, receipt.size);
        const release = this.#budget.reserve(length);
        try {
          return await this.#files.binary.read(
            this.#bodies,
            this.id,
            offset,
            length,
          );
        } finally {
          release();
        }
      };
      const isAuthorized = await authorize?.(binaryRefOf(receipt), read);
      if (isAuthorized === false) {
        throw new Error('Binary publication is not authorized');
      }
      const kept = await binaryPublish(this.#files, receipt, signal);
      try {
        signal?.throwIfAborted();
        await published?.(binaryRefOf(receipt));
        await binaryRemoveReceipt(this.#files, this.namespace, this.id);
      } catch (error) {
        await kept.release?.();
        throw error;
      }
      const release = kept.release ?? this.#release;
      if (kept.release !== null) await this.#release();
      this.#reader = new BinaryReader(this.#context, kept.descriptor, release);
      this.#release = null;
    };
    await this.#mutate(seal);
    const { namespace, digest, size } = this.#reader;
    return { namespace, digest, size };
  }

  async #freeze(receipt, signal) {
    const size = receipt.size ?? receipt.length;
    if (!binaryContains(receipt.ranges, 0, size)) {
      throw new Error('Binary has unconfirmed ranges');
    }
    const files = this.#files.binary;
    const physical = await files.size(this.#bodies, this.id);
    const isCreated = physical >= 0 || size > 0;
    if (physical < size && isCreated) {
      throw new Error('Confirmed binary bytes are missing');
    }
    if (physical !== size) {
      await this.#budget.resize(this.#files, this.#bodies, this.id, size);
      await files.truncate(this.#bodies, this.id, size);
    }
    const { chunkSize } = receipt;
    const block = binaryBlockSize(chunkSize);
    const open = () => files.stream(this.#bodies, this.id, 0, size, block);
    const source = binaryStream(open, {
      blockSize: block,
      budget: this.#budget,
      length: size,
      signal,
    });
    const scanned = { size, chunkSize, ...binaryHashField(receipt.hash) };
    const manifest = await binaryScan(source, scanned, signal);
    const expected = receipt.manifest;
    if (expected !== null && !binarySameManifest(expected, manifest)) {
      throw new Error('Binary content does not match its manifest');
    }
    const ranges = size > 0 ? [[0, size]] : [];
    const state = 'sealed';
    const sealed = { ...receipt, size, length: size, manifest, ranges, state };
    await this.#save(sealed, signal);
    return sealed;
  }

  close() {
    this.#closing ??= this.#close();
    return this.#closing;
  }

  async #close() {
    const reason = new Error('Binary draft is closed');
    for (const stop of this.#writers) stop(reason);
    const stopping = Array.from(this.#streams, (stop) => stop(reason));
    await Promise.allSettled(stopping);
    await Promise.allSettled(this.#pending);
    this.#context.handles.delete(this);
    if (this.#reader !== null) await this.#reader.close();
    else await this.#release();
  }
}

class BinaryStore {
  #files = null;
  #budget = null;
  #handles = new Set();
  #opening = new Set();
  #descriptors = new Map();
  #chunkSize = BINARY_CHUNK;
  #isClosed = false;
  #context = null;

  constructor(files, options = {}) {
    const { chunkSize = BINARY_CHUNK, maxBytes = Infinity } = options;
    const { maxInflightBytes = BINARY_MAX_INFLIGHT } = options;
    if (!binaryIsChunkSize(chunkSize)) {
      throw new RangeError('Invalid binary chunk size');
    }
    const isInflight = Number.isSafeInteger(maxInflightBytes);
    const isLimit = maxBytes === Infinity || Number.isSafeInteger(maxBytes);
    if (!isInflight || maxInflightBytes < 1 || !isLimit || maxBytes < 0) {
      throw new RangeError('Invalid binary limits');
    }
    this.#files = binaryCipherFiles(files, options);
    this.#chunkSize = chunkSize;
    this.#budget = new BinaryBudget(maxInflightBytes, maxBytes);
    const handles = this.#handles;
    this.#context = { files: this.#files, budget: this.#budget, handles };
  }

  #check() {
    if (this.#isClosed) throw new Error('Binary store is closed');
  }

  #openHandle(open) {
    this.#check();
    if (this.#handles.size + this.#opening.size >= BINARY_MAX_HANDLES) {
      throw new Error('Binary handle limit reached');
    }
    const opening = open();
    this.#opening.add(opening);
    return opening.finally(() => this.#opening.delete(opening));
  }

  async open(options = {}) {
    return this.#openHandle(() => this.#openDraft(options));
  }

  async #openDraft(options) {
    const { namespace, id = createUuid(), size, signal, existing } = options;
    binaryFolder(namespace, 'pending');
    if (!isUuid(id)) throw new TypeError('Invalid binary id');
    const hasManifest = options.manifest !== undefined;
    const manifest = hasManifest ? binaryManifest(options.manifest) : null;
    const { hash } = options;
    if (hash !== undefined && !BINARY_HASH_KINDS.includes(hash)) {
      throw new TypeError('Invalid binary hash');
    }
    if (manifest !== null && hash !== undefined) {
      if (hash !== binaryHashKind(manifest)) {
        throw new Error('Binary hash conflicts with its manifest');
      }
    }
    const maxSize =
      (manifest?.chunkSize ?? this.#chunkSize) * BINARY_MAX_CHUNKS;
    if (size !== undefined) binaryCheckLength(size, maxSize);
    if (manifest !== null && size !== undefined && manifest.size !== size) {
      throw new Error('Binary size conflicts with its manifest');
    }
    const declared = manifest?.size ?? size ?? null;
    signal?.throwIfAborted();
    const retention = binaryRetentionKey(namespace, id);
    const release = await binaryHold(this.#files, retention);
    try {
      const key = binaryMutationKey(namespace, id);
      const prepare = () =>
        this.#prepare({
          namespace,
          id,
          size: declared,
          manifest,
          hash,
          existing,
          signal,
          recover: options.recover !== false,
        });
      const prepared = await this.#files.lock(key, 'exclusive', prepare);
      signal?.throwIfAborted();
      const draft = { namespace, id, release, reader: null, ...prepared };
      const handle = new BinaryDraft(this.#context, draft);
      this.#handles.add(handle);
      return handle;
    } catch (error) {
      await release();
      throw error;
    }
  }

  async #prepare(request) {
    const { namespace, id, size, manifest, hash, existing } = request;
    const { signal, recover } = request;
    signal?.throwIfAborted();
    const partSize = binaryPartSize(this.#files);
    const receipt = await binaryReadReceipt(this.#files, namespace, id);
    const recovery = { checked: 0, confirmed: 0, bytes: 0 };
    if (receipt === null) {
      if (existing) throw binaryMissing();
      const bodies = binaryFolder(namespace, 'bodies');
      const physical = await this.#files.binary.size(bodies, id);
      if (physical >= 0) throw new Error('Binary body already exists');
      const chunkSize = manifest?.chunkSize ?? this.#chunkSize;
      const kind = manifest?.hash ?? hash ?? 'sha256';
      if (!binaryCheckHash(kind, chunkSize)) {
        throw new RangeError('Tree hash needs a power-of-two chunk size');
      }
      const created = {
        version: BINARY_VERSION,
        namespace,
        body: id,
        partSize,
        size,
        length: 0,
        chunkSize,
        manifest,
        ranges: [],
        state: 'pending',
        ...binaryHashField(kind),
      };
      await binaryWriteReceipt(this.#files, created, signal);
      return { manifest, recovery };
    }
    const expected = receipt.manifest;
    const isSizeConflict = size !== null && receipt.size !== size;
    const isSameManifest =
      expected !== null && binarySameManifest(expected, manifest ?? expected);
    const isHashConflict =
      hash !== undefined && hash !== binaryHashKind(receipt);
    if (isSizeConflict || isHashConflict) {
      throw new Error('Binary draft options conflict');
    }
    if (manifest !== null && !isSameManifest) {
      throw new Error('Binary draft options conflict');
    }
    const pendingTransfer = receipt.state === 'pending' && expected !== null;
    const restored =
      recover && pendingTransfer
        ? await this.#recover(receipt, signal)
        : recovery;
    return { manifest: expected, recovery: restored };
  }

  // Bytes present after a crash but absent from the receipt are suspect: only
  // a matching manifest chunk hash may confirm them
  async #recover(receipt, signal) {
    const { namespace, body, manifest } = receipt;
    const { chunkSize, chunks } = manifest;
    const files = this.#files;
    const bodies = binaryFolder(namespace, 'bodies');
    const physical = await files.binary.size(bodies, body);
    let ranges = receipt.ranges;
    let length = receipt.length;
    let checked = 0;
    let confirmed = 0;
    let bytes = 0;
    for (let index = 0; index < chunks.length; index++) {
      signal?.throwIfAborted();
      const start = index * chunkSize;
      const end = Math.min(start + chunkSize, manifest.size);
      if (end > physical) break;
      if (binaryContains(ranges, start, end)) continue;
      const count = end - start;
      checked++;
      bytes += count;
      const release = this.#budget.reserve(count);
      try {
        const chunk = await binaryTryRead(files, bodies, body, start, count);
        const chunkHash = binaryChunkHash(manifest);
        const hash = chunk === null ? null : await chunkHash(chunk);
        if (hash !== chunks[index]) continue;
      } finally {
        release();
      }
      ranges = binaryAddRange(ranges, start, end);
      length = Math.max(length, end);
      confirmed++;
    }
    const recovery = { checked, confirmed, bytes };
    if (confirmed === 0) return recovery;
    await binaryWriteReceipt(files, { ...receipt, length, ranges }, signal);
    return recovery;
  }

  async receive(handle, offset, bytes, options = {}) {
    this.#check();
    const isDraft = handle instanceof BinaryDraft;
    if (!isDraft || handle.manifest === null) {
      throw new TypeError('Binary receive requires a manifest-bound draft');
    }
    binaryCheckLength(offset, handle.manifest.size);
    return handle.write(bytes, offset, options);
  }

  async #find(ref) {
    const { namespace, digest, size } = binaryRef(ref);
    const found = await binaryReadDescriptor(this.#files, namespace, digest);
    const key = `${namespace}/${digest}`;
    this.#descriptors.delete(key);
    if (found === null) return null;
    if (this.#descriptors.size >= BINARY_MAX_DESCRIPTORS) {
      this.#descriptors.delete(this.#descriptors.keys().next().value);
    }
    this.#descriptors.set(key, found);
    const isSize = size === undefined || found.manifest.size === size;
    return isSize ? found : null;
  }

  // A remembered descriptor only selects the body to protect: the descriptor
  // is read again under that protection before a reader is returned
  #known(ref) {
    const { namespace, digest, size } = binaryRef(ref);
    const found = this.#descriptors.get(`${namespace}/${digest}`);
    if (found === undefined) return null;
    const isSize = size === undefined || found.manifest.size === size;
    return isSize ? found : null;
  }

  #forget(descriptor) {
    const { namespace, manifest } = descriptor;
    this.#descriptors.delete(`${namespace}/${manifest.digest}`);
  }

  openPreview({ namespace, id, size }) {
    return this.#openHandle(async () => {
      if (!isUuid(id)) throw new TypeError('Invalid binary id');
      binaryCheckLength(size, Number.MAX_SAFE_INTEGER);
      if (!isSegment(namespace)) {
        throw new TypeError('Invalid binary namespace');
      }
      const retain = await binaryHold(
        this.#files,
        binaryRetentionKey(namespace, id),
      );
      let unlock;
      const release = async () => {
        if (unlock) await unlock();
        await retain();
      };
      try {
        unlock = await binaryHold(
          this.#files,
          binaryMutationKey(namespace, id),
        );
        const receipt = await binaryReadReceipt(this.#files, namespace, id);
        if (
          !receipt ||
          receipt.length !== size ||
          !binaryContains(receipt.ranges, 0, size)
        ) {
          throw binaryMissing();
        }
        const descriptor = {
          namespace,
          body: id,
          manifest: { size, digest: null },
        };
        const reader = new BinaryReader(this.#context, descriptor, release);
        this.#handles.add(reader);
        return reader;
      } catch (error) {
        await release();
        throw error;
      }
    });
  }

  async openSealed(ref) {
    return this.#openHandle(() => this.#openReader(ref));
  }

  async #openReader(ref) {
    const known = this.#known(ref);
    const reader = known === null ? null : await this.#protect(ref, known);
    if (reader !== null) return reader;
    const found = await this.#find(ref);
    if (found === null) throw binaryMissing();
    const current = await this.#protect(ref, found);
    if (current === null) throw binaryMissing();
    return current;
  }

  async #protect(ref, found) {
    const { namespace, body } = found;
    const release = await binaryHold(
      this.#files,
      binaryRetentionKey(namespace, body),
    );
    try {
      const current = await this.#find(ref);
      if (current === null || current.body !== body) {
        await release();
        return null;
      }
      const reader = new BinaryReader(this.#context, current, release);
      this.#handles.add(reader);
      return reader;
    } catch (error) {
      await release();
      throw error;
    }
  }

  async manifest(ref) {
    this.#check();
    const found = await this.#find(ref);
    if (found === null) throw binaryMissing();
    return found.manifest;
  }

  async has(ref) {
    this.#check();
    const found = await this.#find(ref);
    if (found === null) return false;
    const bodies = binaryFolder(found.namespace, 'bodies');
    const physical = await this.#files.binary.size(bodies, found.body);
    return physical === found.manifest.size;
  }

  async pin(ref, isPinned = true) {
    this.#check();
    const { namespace, digest, size } = binaryRef(ref);
    if (typeof isPinned !== 'boolean') throw new TypeError('Invalid pin flag');
    const folder = binaryFolder(namespace, 'pins');
    const name = `${digest}.json`;
    const update = async () => {
      const found = await binaryReadDescriptor(this.#files, namespace, digest);
      const length = found?.manifest.size ?? size;
      if (found !== null && size !== undefined && length !== size) {
        throw binaryMissing();
      }
      if (isPinned) {
        const text = JSON.stringify({ namespace, digest, size: length });
        await this.#files.write(folder, name, text);
      } else {
        if (found?.pinned) {
          const sealed = binaryFolder(namespace, 'sealed');
          const text = JSON.stringify({ ...found, pinned: false });
          await this.#files.write(sealed, name, text);
        }
        await this.#files.remove(folder, name);
      }
      return isPinned;
    };
    const key = binaryDescriptorKey(namespace, digest);
    return this.#files.lock(key, 'exclusive', update);
  }

  async pins(namespace) {
    this.#check();
    const folder = binaryFolder(namespace, 'pins');
    const names = await this.#files.list(folder);
    const result = new Map();
    for (let i = 0; i < names.length; i++) {
      const name = names[i];
      const digest = jsonStem(name);
      if (!isDigest(digest)) continue;
      const text = await this.#files.read(folder, name);
      if (text === undefined) continue;
      const ref = binaryRef(JSON.parse(text));
      if (ref.namespace !== namespace || ref.digest !== digest) {
        throw new Error('Invalid binary pin');
      }
      result.set(digest, ref);
    }
    const sealed = await this.#files.list(binaryFolder(namespace, 'sealed'));
    for (let i = 0; i < sealed.length; i++) {
      const digest = jsonStem(sealed[i]);
      if (!isDigest(digest) || result.has(digest)) continue;
      const found = await binaryReadDescriptor(this.#files, namespace, digest);
      if (found?.pinned) result.set(digest, binaryRefOf(found));
    }
    return Array.from(result.values());
  }

  async #drop(ref, options) {
    this.#check();
    const found = await this.#find(ref);
    if (found === null) return false;
    const files = this.#files;
    const status = await binaryDropSealed(files, this.#budget, found, options);
    if (status === 'removed') this.#forget(found);
    if (status === 'busy') throw binaryBusy();
    if (status === 'pinned') throw new Error('Pinned binary cannot be evicted');
    if (status === 'local-only') {
      throw new Error('Eviction requires an available remote copy');
    }
    return status === 'removed';
  }

  async evict(ref, options = {}) {
    const { remoteAvailable } = options;
    if (typeof remoteAvailable !== 'function') {
      throw new Error('Eviction requires an available remote copy');
    }
    const drop = () => this.#drop(ref, { protectPin: true, remoteAvailable });
    return this.#files.lock('records', 'exclusive', drop);
  }

  async remove(ref) {
    const drop = () => this.#drop(ref, { protectPin: true });
    return this.#files.lock('records', 'exclusive', drop);
  }

  async discard(options) {
    this.#check();
    const { namespace, id } = options;
    const bodies = binaryFolder(namespace, 'bodies');
    if (!isUuid(id)) throw new TypeError('Invalid binary id');
    const remove = async () => {
      const receipt = await binaryReadReceipt(this.#files, namespace, id);
      if (receipt === null) return 'missing';
      if (receipt.state === 'sealed') {
        const { digest } = receipt.manifest;
        const current = await binaryReadDescriptor(
          this.#files,
          namespace,
          digest,
        );
        if (current?.body === id) {
          await binaryRemoveReceipt(this.#files, namespace, id);
          return 'removed';
        }
      }
      await binaryRemoveReceipt(this.#files, namespace, id);
      await this.#files.binary.remove(bodies, id);
      this.#budget.forget(bodies, id);
      return 'removed';
    };
    const exclusive = (isFree) => {
      if (!isFree) return 'busy';
      const key = binaryMutationKey(namespace, id);
      return this.#files.lock(key, 'exclusive', remove);
    };
    const retention = binaryRetentionKey(namespace, id);
    const status = await this.#files.tryLock(retention, exclusive);
    if (status === 'busy') throw binaryBusy();
    return status === 'removed';
  }

  // One mark set from the caller, one sweep. Listing order matters (bodies,
  // receipts, descriptors): publication writes the descriptor before it
  // retires the receipt, so a live body is seen in one of the later lists
  async gc(namespace, mark, options = {}) {
    this.#check();
    if (typeof mark !== 'function') {
      throw new TypeError('Binary collection requires a reference scan');
    }
    const { signal, digests } = options;
    binaryFolder(namespace, 'sealed');
    const selected = digests === undefined ? null : new Set(digests);
    if (selected !== null) {
      for (const digest of selected) {
        if (!isDigest(digest)) throw new TypeError('Invalid binary digest');
      }
    }
    const collect = async () => {
      signal?.throwIfAborted();
      const referenced = new Set(await mark(namespace));
      for (const digest of referenced) {
        if (!isDigest(digest)) throw new Error('Invalid binary reference mark');
      }
      return this.#collect(namespace, referenced, selected, signal);
    };
    return this.#files.lock('records', 'exclusive', collect);
  }

  async #collect(namespace, referenced, selected, signal) {
    const files = this.#files;
    const budget = this.#budget;
    const sweepAll = selected === null;
    const bodies = sweepAll
      ? await files.binary.bodies(binaryFolder(namespace, 'bodies'))
      : [];
    const receipts = sweepAll
      ? await files.list(binaryFolder(namespace, 'pending'))
      : [];
    const descriptors = sweepAll
      ? await files.list(binaryFolder(namespace, 'sealed'))
      : Array.from(selected, (digest) => `${digest}.json`);
    const manifests = sweepAll
      ? await files.list(binaryFolder(namespace, 'manifests'))
      : [];
    const drafts = new Set();
    for (let i = 0; i < receipts.length; i++) {
      const stem = jsonStem(receipts[i]);
      if (stem) drafts.add(stem);
    }
    const live = new Set(drafts);
    const result = { removed: [], orphans: [], busy: [], invalid: [] };
    for (let i = 0; i < descriptors.length; i++) {
      signal?.throwIfAborted();
      const name = descriptors[i];
      const digest = name.slice(0, -5);
      if (!isDigest(digest)) continue;
      let found = null;
      try {
        found = await binaryReadDescriptor(files, namespace, digest);
      } catch {
        result.invalid.push(name);
        continue;
      }
      if (found === null) continue;
      const isKept = referenced.has(digest) || found.pinned;
      const drop = () =>
        binaryDropSealed(files, budget, found, { protectPin: true });
      const status = isKept ? 'kept' : await drop();
      if (status === 'removed') {
        this.#forget(found);
        result.removed.push(digest);
      }
      if (status === 'busy') result.busy.push(digest);
      live.add(found.body);
    }
    // A descriptor that cannot be read hides its body: skip orphan reclamation
    if (result.invalid.length > 0) return result;
    for (let i = 0; i < bodies.length; i++) {
      signal?.throwIfAborted();
      const body = bodies[i];
      if (live.has(body) || !isUuid(body)) continue;
      const isReclaimed = await binaryReclaim(files, budget, namespace, body);
      if (isReclaimed) result.orphans.push(body);
    }
    for (let i = 0; i < manifests.length; i++) {
      signal?.throwIfAborted();
      const id = jsonStem(manifests[i]);
      if (isUuid(id) && !drafts.has(id)) {
        await this.#sweepManifest(namespace, id);
      }
    }
    return result;
  }

  // A receipt and its manifest are written and removed under the draft's
  // mutation lock, so a manifest without a receipt there is left over
  #sweepManifest(namespace, id) {
    const files = this.#files;
    const sweep = async (held) => {
      if (!held) return;
      const pending = binaryFolder(namespace, 'pending');
      const receipt = await files.read(pending, `${id}.json`);
      if (receipt !== undefined) return;
      await files.remove(binaryFolder(namespace, 'manifests'), `${id}.json`);
    };
    return files.tryLock(binaryMutationKey(namespace, id), sweep);
  }

  async close() {
    if (this.#isClosed) return;
    this.#isClosed = true;
    await Promise.allSettled(this.#opening);
    const handles = Array.from(this.#handles);
    const closing = handles.map((handle) => handle.close());
    await Promise.allSettled(closing);
  }
}

module.exports = { BinaryStore, binaryStream };
