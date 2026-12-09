'use strict';

const { codedError, digestText } = require('./format.js');
const { binaryCipherFiles, binaryFolder } = require('./binary-encryption.js');
const { openBody } = require('./fsi-memory.js');
const { createHash } = require('./sha256-node.js');
const { isDigest, isSegment, isUuid, isPlainObject } = require('./format.js');
const { createUuid, sha256, jsonStem, partitionPoint } = require('./format.js');
const { merkleRoot } = require('./merkle.js');

const BINARY_VERSION = 2;
const BINARY_CHUNK = 4 * 1024 * 1024;
const BINARY_MAX_CHUNK = 16 * 1024 * 1024;
const BINARY_MAX_CHUNKS = 16384;
const BINARY_MAX_RANGES = 16384;
const BINARY_MAX_READ = 16 * 1024 * 1024;
const BINARY_MAX_WRITE = 16 * 1024 * 1024;
const BINARY_MAX_INFLIGHT = 64 * 1024 * 1024;
const BINARY_MAX_HANDLES = 256;
const BINARY_MAX_OPERATIONS = 256;
const BINARY_BLOCK = 1024 * 1024;
const BINARY_HASHES = 4;
const BINARY_HASH_KINDS = ['sha256', 'tree'];
const BINARY_TREE_LEAF = 64 * 1024;
const BINARY_MANIFEST_DOMAIN = 'gs:binary:manifest:2';
const BINARY_STATES = ['pending', 'sealed'];
const BINARY_MISSING = 'BINARY_MISSING';
const BINARY_BUSY = 'BINARY_BUSY';
const BINARY_RECEIVE_FRAGMENT = Symbol('binary receive fragment');

const binaryMissing = () => codedError(BINARY_MISSING, 'Binary is unavailable');

const binaryBusy = () => codedError(BINARY_BUSY, 'Binary is in use');

// A binary is named by its namespace, hash scheme and digest. Equal digests
// under different schemes are different binaries: a one-leaf tree root is
// SHA-256 of 0x00 || bytes, and both schemes hash an empty object to SHA-256
// of nothing. The key names descriptor and pin files, locks, caches and
// collection marks
const binaryIdentity = (ref) => {
  const { hash, digest } = ref;
  const isValid = BINARY_HASH_KINDS.includes(hash) && isDigest(digest);
  return isValid ? `${hash}-${digest}` : null;
};

const binaryParseIdentity = (key) => {
  const at = key?.indexOf('-');
  if (!(at > 0)) return null;
  const ref = { hash: key.slice(0, at), digest: key.slice(at + 1) };
  return binaryIdentity(ref) === key ? ref : null;
};

// The one reference normalizer: every reference the library writes carries
// its hash scheme
const binaryReference = (ref) => {
  if (!isPlainObject(ref)) throw new TypeError('Invalid binary reference');
  const { namespace, hash, digest, size } = ref;
  const isSize =
    size === undefined || (Number.isSafeInteger(size) && size >= 0);
  if (!isSegment(namespace) || binaryIdentity(ref) === null || !isSize) {
    throw new TypeError('Invalid binary reference');
  }
  if (size === undefined) return { namespace, hash, digest };
  return { namespace, hash, digest, size };
};

const binaryPreviewReference = (ref) => {
  if (!isPlainObject(ref)) throw new TypeError('Invalid binary preview');
  const { namespace, id, size } = ref;
  const isSize = Number.isSafeInteger(size) && size >= 0;
  if (!isSegment(namespace) || !isUuid(id) || !isSize) {
    throw new TypeError('Invalid binary preview');
  }
  return { namespace, id, size };
};

const binaryFileName = (ref) => `${binaryIdentity(ref)}.json`;

const binaryRetentionKey = (namespace, body) => `body:${namespace}:${body}`;

const binaryMutationKey = (namespace, body) => `binary:${namespace}:${body}`;

const binaryDescriptorKey = (ref) =>
  `sealed:${ref.namespace}:${binaryIdentity(ref)}`;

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

const binaryCheckHash = (hash, chunkSize) => {
  if (!BINARY_HASH_KINDS.includes(hash)) return false;
  return hash !== 'tree' || binaryIsTreeChunk(chunkSize);
};

// The 'tree' scheme, whose name is its version (a change needs a new name):
// the RFC 9162 2.1.1 Merkle tree hash with SHA-256 over 64 KiB leaves. A leaf
// hashes 0x00 || bytes (the last may be shorter), a node 0x01 || left ||
// right, and an empty object is SHA-256 of nothing. A chunk of 2^k leaves
// (64 KiB to 16 MiB) is a complete subtree, so its root combines with the
// others by the node rule into the root of the object. That root is not the
// SHA-256 of the file. WebCrypto copies its input when called, so one buffer
// serves every leaf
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
  value.hash === 'tree' ? binaryTreeChunk : sha256;

const binaryBlockSize = (chunkSize) => {
  const count = Math.max(1, Math.floor(BINARY_CHUNK / chunkSize));
  return chunkSize * count;
};

const binaryContains = (ranges, start, end) => {
  if (start === end) return true;
  const index = partitionPoint(ranges, (range) => range[1] <= start);
  const range = ranges[index];
  return range !== undefined && range[0] <= start && range[1] >= end;
};

const binaryOverlaps = (ranges, start, end) => {
  const index = partitionPoint(ranges, (range) => range[1] <= start);
  const range = ranges[index];
  return range !== undefined && range[0] < end;
};

const binaryReplaceRanges = (ranges, first, after, replacement) => {
  const removed = after - first;
  if (ranges.length - removed + replacement.length > BINARY_MAX_RANGES) {
    throw new RangeError('Too many disjoint binary ranges');
  }
  return ranges.toSpliced(first, removed, ...replacement);
};

const binaryAddRange = (ranges, start, end) => {
  if (start === end) return ranges;
  const first = partitionPoint(ranges, (range) => range[1] < start);
  const after = partitionPoint(ranges, (range) => range[0] <= end);
  if (first === after) {
    return binaryReplaceRanges(ranges, first, after, [[start, end]]);
  }
  const left = ranges[first];
  const right = ranges[after - 1];
  if (first + 1 === after && left[0] <= start && left[1] >= end) {
    return ranges;
  }
  const merged = [Math.min(start, left[0]), Math.max(end, right[1])];
  return binaryReplaceRanges(ranges, first, after, [merged]);
};

const binaryCutRange = (ranges, start, end) => {
  if (start === end) return ranges;
  const first = partitionPoint(ranges, (range) => range[1] <= start);
  const after = partitionPoint(ranges, (range) => range[0] < end);
  if (first === after) return ranges;
  const left = ranges[first];
  const right = ranges[after - 1];
  const replacement = [];
  if (left[0] < start) replacement.push([left[0], start]);
  if (right[1] > end) replacement.push([end, right[1]]);
  return binaryReplaceRanges(ranges, first, after, replacement);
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

const checkedManifests = new WeakSet();

const binaryManifest = (value) => {
  if (checkedManifests.has(value)) return value;
  if (!isPlainObject(value)) throw new TypeError('Invalid binary manifest');
  const { hash, size, chunkSize, digest, chunks } = value;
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
  const frozen = Object.freeze(list);
  return Object.freeze({ hash, size, chunkSize, digest, chunks: frozen });
};

// Accepting a tree manifest checks that its chunk roots combine into its
// root, so verified chunks also verify the object
const binaryCheckManifest = async (manifest) => {
  if (checkedManifests.has(manifest)) return manifest;
  if (manifest.hash === 'tree' || manifest.size === 0) {
    const root = await merkleRoot(manifest.chunks);
    if (root !== manifest.digest) {
      throw new Error('Binary manifest chunks do not match its root');
    }
  }
  checkedManifests.add(manifest);
  return manifest;
};

const binarySameManifest = (left, right) => {
  if (left.size !== right.size || left.digest !== right.digest) return false;
  if (left.chunkSize !== right.chunkSize || left.hash !== right.hash) {
    return false;
  }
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

const binaryDisjointRanges = (ranges, fragments) => {
  let i = 0;
  for (const [start, end] of fragments) {
    while (i < ranges.length && ranges[i][1] <= start) i++;
    if (i < ranges.length && ranges[i][0] < end) return false;
  }
  return true;
};

const binaryReceipt = (value, manifest, namespace, body, partSize) => {
  const { hash, size, length, chunkSize, ranges, state } = value;
  const { fragments } = value;
  const isOwner = value.namespace === namespace && value.body === body;
  const isFormat = value.version === BINARY_VERSION && isOwner;
  const isSize = size === null || (Number.isSafeInteger(size) && size >= 0);
  const isLength = Number.isSafeInteger(length) && length >= 0;
  const isBounded = isSize && isLength && (size === null || length <= size);
  const isState = BINARY_STATES.includes(state);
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
  const isRanges =
    binaryCheckRanges(ranges, size ?? length, alignment) &&
    (ranges.length === 0 || ranges.at(-1)[1] <= length);
  const isFragmented =
    binaryCheckRanges(fragments, length, 1) &&
    (fragments.length === 0 || (manifest !== null && state === 'pending')) &&
    binaryDisjointRanges(ranges, fragments);
  if (!isManifest || !isSealed || !isRanges || !isFragmented) {
    throw new Error('Invalid binary receipt');
  }
  const isCovered = state === 'pending' || binaryContains(ranges, 0, length);
  const isChunked = manifest === null || manifest.chunkSize === chunkSize;
  const isHashed = manifest === null || manifest.hash === hash;
  if (!isCovered || !isChunked || !isHashed) {
    throw new Error('Invalid binary receipt');
  }
  const version = BINARY_VERSION;
  return {
    version,
    namespace,
    body,
    partSize,
    hash,
    size,
    length,
    chunkSize,
    manifest,
    ranges,
    fragments,
    state,
  };
};

const binaryDescriptor = (text, ref, partSize) => {
  if (text === undefined) return null;
  const value = JSON.parse(text);
  if (!isPlainObject(value)) throw new Error('Invalid binary descriptor');
  const manifest = binaryManifest(value.manifest);
  const { namespace } = ref;
  const { body } = value;
  const isOwner =
    value.namespace === namespace &&
    binaryIdentity(manifest) === binaryIdentity(ref);
  const isFormat = value.version === BINARY_VERSION && isOwner;
  const isValid = isFormat && isUuid(body);
  if (!isValid) throw new Error('Invalid binary descriptor');
  if (value.partSize !== partSize) throw new Error('Binary part size changed');
  const version = BINARY_VERSION;
  return { version, namespace, body, partSize, manifest };
};

// The sealed reference of a descriptor or a sealed receipt
const binaryRefOf = ({ namespace, manifest }) => {
  const { hash, digest, size } = manifest;
  return { namespace, hash, digest, size };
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

const binaryChunkDigests = async (bytes, value) => {
  const { chunkSize } = value;
  const hash = binaryChunkHash(value);
  const chunks = [];
  let offset = 0;
  while (offset < bytes.length) {
    const pending = [];
    for (let i = 0; i < BINARY_HASHES && offset < bytes.length; i++) {
      const end = offset + chunkSize;
      pending.push(hash(bytes.subarray(offset, end)));
      offset = end;
    }
    const results = await Promise.allSettled(pending);
    for (const result of results) {
      if (result.status === 'rejected') throw result.reason;
      chunks.push(result.value);
    }
  }
  return chunks;
};

// A scan holds a single block aligned to the manifest's chunk boundaries.
// Those stored bytes feed the whole-file hash and the same chunk hashing
// used by positioned writes.
const binaryScan = async (stream, receipt, blockSize, signal) => {
  const { hash, size, chunkSize, manifest: expected } = receipt;
  const isTree = hash === 'tree';
  const isSingleChunk = size > 0 && size <= chunkSize;
  const whole = isTree || isSingleChunk ? null : createHash('sha256');
  const chunks = [];
  const reader = stream.getReader();
  try {
    for (let position = 0; position < size; position += blockSize) {
      signal?.throwIfAborted();
      const length = Math.min(size - position, blockSize);
      const { done, value } = await reader.read();
      signal?.throwIfAborted();
      if (done || value.byteLength !== length) {
        throw new Error('Incomplete binary read');
      }
      whole?.update(value);
      const hashed = await binaryChunkDigests(value, receipt);
      for (const chunk of hashed) chunks.push(chunk);
    }
    signal?.throwIfAborted();
  } finally {
    await binarySettle(reader.cancel());
  }
  let digest;
  if (isTree) digest = expected ? expected.digest : await merkleRoot(chunks);
  else digest = isSingleChunk ? chunks[0] : whole.digest('hex');
  const computed = { hash, size, chunkSize, digest, chunks };
  if (expected && !binarySameManifest(expected, computed)) {
    throw new Error('Binary content does not match its manifest');
  }
  return expected ?? computed;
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

const binaryReadDescriptor = async (files, ref) => {
  const folder = binaryFolder(ref.namespace, 'sealed');
  const text = await files.read(folder, binaryFileName(ref));
  return binaryDescriptor(text, ref, binaryPartSize(files));
};

// A draft's manifest is stored once in its own file, so each chunk rewrites
// only the small receipt. The receipt names the checksum of that exact file,
// written before the receipt: a missing or changed manifest invalidates the
// receipt instead of inheriting its confirmed ranges
const binaryStoredManifests = new WeakMap();

const binaryStoredManifest = (manifest, files, namespace, body) => {
  const stored = binaryStoredManifests.get(manifest);
  const matches =
    stored?.files === files &&
    stored.namespace === namespace &&
    stored.body === body;
  return matches ? stored.id : undefined;
};

const binaryReadManifest = async (files, namespace, body, id) => {
  const folder = binaryFolder(namespace, 'manifests');
  const text = isDigest(id) ? await files.read(folder, `${body}.json`) : null;
  const isText = typeof text === 'string';
  const checksum = isText ? await digestText(BINARY_MANIFEST_DOMAIN, text) : '';
  if (checksum !== id) throw new Error('Binary manifest is missing or changed');
  const manifest = binaryManifest(JSON.parse(text));
  await binaryCheckManifest(manifest);
  binaryStoredManifests.set(manifest, { files, namespace, body, id });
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
  if (value.manifest !== null) {
    const stored = binaryStoredManifest(known, files, namespace, id);
    const isKnown = stored !== undefined && stored === value.manifest;
    manifest = isKnown
      ? known
      : await binaryReadManifest(files, namespace, id, value.manifest);
  }
  return binaryReceipt(value, manifest, namespace, id, binaryPartSize(files));
};

const binaryWriteReceipt = async (files, receipt, signal) => {
  const { namespace, body, manifest } = receipt;
  const options = { signal };
  let stored = receipt;
  if (manifest !== null) {
    let id = binaryStoredManifest(manifest, files, namespace, body);
    if (id === undefined) {
      const folder = binaryFolder(namespace, 'manifests');
      const text = JSON.stringify(manifest);
      id = await digestText(BINARY_MANIFEST_DOMAIN, text);
      await files.write(folder, `${body}.json`, text, options);
      binaryStoredManifests.set(manifest, { files, namespace, body, id });
    }
    stored = { ...receipt, manifest: id };
  }
  const folder = binaryFolder(namespace, 'pending');
  await files.write(folder, `${body}.json`, JSON.stringify(stored), options);
};

// The receipt goes first: a manifest left behind is swept by collection
const binaryRemoveReceipt = async (files, namespace, body) => {
  await files.remove(binaryFolder(namespace, 'pending'), `${body}.json`);
  await files.remove(binaryFolder(namespace, 'manifests'), `${body}.json`);
};

const binaryIsPinned = async (files, ref) => {
  const pins = binaryFolder(ref.namespace, 'pins');
  const text = await files.read(pins, binaryFileName(ref));
  return text !== undefined;
};

const binaryReclaim = (files, namespace, body) => {
  const pending = binaryFolder(namespace, 'pending');
  const bodies = binaryFolder(namespace, 'bodies');
  const reclaim = async (isFree) => {
    if (!isFree) return false;
    const receipt = await files.read(pending, `${body}.json`);
    if (receipt !== undefined) return false;
    await files.binary.remove(bodies, body);
    return true;
  };
  return files.tryLock(binaryRetentionKey(namespace, body), reclaim);
};

const binaryPublish = (files, receipt, rechunk, signal) => {
  const { namespace, body, partSize, manifest } = receipt;
  const ref = binaryRefOf(receipt);
  const folder = binaryFolder(namespace, 'sealed');
  const publish = async () => {
    signal?.throwIfAborted();
    const current = await binaryReadDescriptor(files, ref);
    if (current && current.manifest.size !== manifest.size) {
      throw new Error('Sealed binary conflicts with an existing digest');
    }
    if (current?.body === body) return current;
    let verified = manifest;
    // Peers can be streaming against the published chunk boundaries.
    // Keep those boundaries when this draft used a different chunk size.
    if (current && current.manifest.chunkSize !== manifest.chunkSize) {
      verified = await rechunk(current.manifest.chunkSize);
      if (verified.digest !== manifest.digest) {
        throw new Error('Binary content does not match its manifest');
      }
    }
    const version = BINARY_VERSION;
    const descriptor = {
      version,
      namespace,
      body,
      partSize,
      manifest: verified,
    };
    await files.write(folder, binaryFileName(ref), JSON.stringify(descriptor), {
      signal,
    });
    return descriptor;
  };
  const key = binaryDescriptorKey(ref);
  return files.lock(key, 'exclusive', publish, { signal });
};

const binaryDropSealed = (files, descriptor, options) => {
  const { namespace, body } = descriptor;
  const ref = binaryRefOf(descriptor);
  const sealed = binaryFolder(namespace, 'sealed');
  const pending = binaryFolder(namespace, 'pending');
  const bodies = binaryFolder(namespace, 'bodies');
  const drop = async (isFree) => {
    if (!isFree) return 'busy';
    const current = await binaryReadDescriptor(files, ref);
    if (current === null || current.body !== body) return 'missing';
    if (options.protectPin) {
      if (await binaryIsPinned(files, ref)) return 'pinned';
    }
    if (options.remoteAvailable) {
      const isAvailable = await options.remoteAvailable(binaryRefOf(current));
      if (isAvailable !== true) return 'local-only';
    }
    const receipt = await files.read(pending, `${body}.json`);
    if (receipt !== undefined) return 'busy';
    await files.remove(sealed, binaryFileName(ref));
    await files.binary.remove(bodies, body);
    return 'removed';
  };
  const lockDescriptor = (isFree) => {
    if (!isFree) return 'busy';
    return files.tryLock(binaryDescriptorKey(ref), drop);
  };
  return files.tryLock(binaryRetentionKey(namespace, body), lockDescriptor);
};

class BinaryBudget {
  #maxInflight = 0;
  #inflight = 0;

  constructor(maxInflight) {
    this.#maxInflight = maxInflight;
  }

  get available() {
    return this.#maxInflight - this.#inflight;
  }

  reserve(bytes) {
    if (bytes > this.available) {
      throw new RangeError('Binary in-flight byte limit exceeded');
    }
    this.#inflight += bytes;
    return () => {
      this.#inflight -= bytes;
    };
  }
}

let binaryResourceOf = null;

// A reader serves one immutable resource of the store that issued it: a
// sealed { namespace, hash, digest, size } or a preview of a pending draft
// { namespace, id, size }
class BinaryReader {
  #owner = null;
  #resource = null;
  #source = null;
  #handles = null;
  #budget = null;
  #release = null;
  #closing = null;
  #reads = new Set();
  #streams = new Set();

  static {
    // A private brand: lookalike, foreign and closing readers have none
    binaryResourceOf = (owner, reader) => {
      const isReader = Object(reader) === reader && #owner in reader;
      if (!isReader || reader.#owner !== owner) return null;
      return reader.#closing === null ? reader.#resource : null;
    };
  }

  constructor(context, body, resource, release, manifest) {
    this.#owner = context.owner;
    this.#resource = Object.freeze(resource);
    this.#handles = context.handles;
    this.#budget = context.budget;
    this.#release = release;
    const bodies = binaryFolder(resource.namespace, 'bodies');
    this.#source = openBody(context.files.binary, bodies, body);
    Object.assign(this, resource);
    if (manifest) Object.defineProperty(this, 'manifest', { value: manifest });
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

  // The reader protects a lazy OPFS blob until it closes.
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
      const writing = this.#track(this.#write(owned, offset, options));
      return writing.finally(release);
    } catch (error) {
      release();
      throw error;
    }
  }

  // The bytes are owned here, so the verified bytes are the written ones.
  // Chunk hashes need only the manifest, so a positioned write checks them
  // before the lock and concurrent receivers hash in parallel
  async #write(bytes, offset, options) {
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
      this.#writeLocked(bytes, offset, overwrite, signal, isChecked);
    return this.#mutate(write);
  }

  // Overwrite order: withdraw confirmation, write bytes, confirm again
  async #writeLocked(bytes, offset, isOverwrite, signal, isChecked) {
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
    let current = receipt;
    if (isOverlap && !verified) {
      const withdrawn = binaryCutRange(receipt.ranges, start, end);
      current = { ...receipt, ranges: withdrawn };
      await this.#save(current, signal);
    }
    signal?.throwIfAborted();
    await this.#files.binary.write(this.#bodies, this.id, start, bytes, {
      signal,
    });
    const length = Math.max(current.length, end);
    const fragments =
      current.fragments.length > 0
        ? binaryCutRange(current.fragments, start, end)
        : current.fragments;
    const next = { ...current, length, ranges, fragments };
    await this.#save(next, signal);
    return binaryProgress(next);
  }

  async [BINARY_RECEIVE_FRAGMENT](bytes, offset, signal) {
    this.#check();
    binaryCheckLength(bytes.byteLength, BINARY_MAX_WRITE);
    const { size, chunkSize } = this.manifest;
    const end = binaryCheckLength(offset + bytes.byteLength, size);
    if (
      bytes.byteLength === 0 ||
      (offset % chunkSize === 0 && (end === size || end % chunkSize === 0))
    ) {
      return this.write(bytes, offset, { signal });
    }
    const release = this.#budget.reserve(bytes.byteLength);
    try {
      const owned = new Uint8Array(bytes);
      const write = async () => {
        let receipt = await this.#loadPending();
        for (let position = offset; position < end;) {
          const start = position - (position % chunkSize);
          const limit = Math.min(start + chunkSize, size);
          const stop = Math.min(limit, end);
          if (!binaryContains(receipt.ranges, start, limit)) {
            const piece = owned.subarray(position - offset, stop - offset);
            const bounds = [position, start, limit];
            receipt = await this.#addFragment(receipt, piece, bounds, signal);
          }
          position = stop;
        }
        return binaryProgress(receipt);
      };
      return await this.#track(this.#mutate(write));
    } finally {
      release();
    }
  }

  async #addFragment(receipt, bytes, bounds, signal) {
    signal?.throwIfAborted();
    const [offset, start, limit] = bounds;
    const end = offset + bytes.byteLength;
    const { fragments, ranges } = receipt;
    const added = binaryAddRange(fragments, offset, end);
    if (binaryOverlaps(fragments, offset, end)) {
      const withdrawn = binaryCutRange(fragments, offset, end);
      await this.#save({ ...receipt, fragments: withdrawn }, signal);
    }
    const files = this.#files.binary;
    await files.write(this.#bodies, this.id, offset, bytes, { signal });
    signal?.throwIfAborted();
    const length = Math.max(receipt.length, end);
    if (!binaryContains(added, start, limit)) {
      const next = { ...receipt, length, fragments: added };
      await this.#save(next, signal);
      return next;
    }
    const remaining = binaryCutRange(added, start, limit);
    const release = this.#budget.reserve(limit - start);
    try {
      const count = limit - start;
      const chunk = await files.read(this.#bodies, this.id, start, count);
      await this.#verify(chunk, start, limit);
    } catch (error) {
      await this.#save({ ...receipt, length, fragments: remaining }, signal);
      throw error;
    } finally {
      release();
    }
    const confirmed = binaryAddRange(ranges, start, limit);
    const next = {
      ...receipt,
      length,
      ranges: confirmed,
      fragments: remaining,
    };
    await this.#save(next, signal);
    return next;
  }

  async #verify(bytes, start, end) {
    const { size, chunkSize, chunks } = this.manifest;
    const isStartAligned = start % chunkSize === 0;
    const isEndAligned = end === size || end % chunkSize === 0;
    if (!isStartAligned || !isEndAligned || bytes.byteLength !== end - start) {
      throw new RangeError('Binary write is not aligned to manifest chunks');
    }
    const digests = await binaryChunkDigests(bytes, this.manifest);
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
        const { namespace, hash, digest, size } = this.#reader;
        const ref = { namespace, hash, digest, size };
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
      const rechunk = (chunkSize) =>
        this.#scan({ ...receipt, chunkSize, manifest: null }, signal);
      const descriptor = await binaryPublish(
        this.#files,
        receipt,
        rechunk,
        signal,
      );
      signal?.throwIfAborted();
      await published?.(binaryRefOf(receipt));
      await binaryRemoveReceipt(this.#files, this.namespace, this.id);
      const { body, manifest } = descriptor;
      this.#reader = new BinaryReader(
        this.#context,
        body,
        binaryRefOf(descriptor),
        this.#release,
        manifest,
      );
      this.#release = null;
    };
    await this.#mutate(seal);
    const { namespace, hash, digest, size } = this.#reader;
    return { namespace, hash, digest, size };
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
      await files.truncate(this.#bodies, this.id, size);
    }
    const manifest = await this.#scan({ ...receipt, size }, signal);
    const ranges = size > 0 ? [[0, size]] : [];
    const state = 'sealed';
    const sealed = { ...receipt, size, length: size, manifest, ranges, state };
    await this.#save(sealed, signal);
    return sealed;
  }

  async #scan(receipt, signal) {
    const { chunkSize, size } = receipt;
    const limit = Math.min(
      BINARY_MAX_READ,
      this.#budget.available,
      Math.max(BINARY_CHUNK, chunkSize * BINARY_HASHES),
    );
    const block = chunkSize * Math.max(1, Math.floor(limit / chunkSize));
    const release = this.#budget.reserve(Math.min(size, block));
    try {
      const { binary } = this.#files;
      const open = () => binary.stream(this.#bodies, this.id, 0, size, block);
      const source = binaryStream(open, {
        blockSize: block,
        length: size,
        signal,
      });
      return await binaryScan(source, receipt, block, signal);
    } finally {
      release();
    }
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
  #chunkSize = BINARY_CHUNK;
  #isClosed = false;
  #context = null;

  constructor(files, options = {}) {
    const { chunkSize = BINARY_CHUNK } = options;
    const { maxInflightBytes = BINARY_MAX_INFLIGHT } = options;
    if (!binaryIsChunkSize(chunkSize)) {
      throw new RangeError('Invalid binary chunk size');
    }
    const isInflight = Number.isSafeInteger(maxInflightBytes);
    if (!isInflight || maxInflightBytes < 1) {
      throw new RangeError('Invalid binary limits');
    }
    this.#files = binaryCipherFiles(files, options);
    this.#chunkSize = chunkSize;
    this.#budget = new BinaryBudget(maxInflightBytes);
    const budget = this.#budget;
    const handles = this.#handles;
    this.#context = { files: this.#files, budget, handles, owner: this };
  }

  #check() {
    if (this.#isClosed) throw new Error('Binary store is closed');
  }

  async estimate() {
    this.#check();
    const estimate = await this.#files.estimate?.();
    return estimate ?? null;
  }

  async validateManifest(value, input) {
    this.#check();
    const ref = binaryReference(value);
    const manifest = binaryManifest(input);
    const isIdentity = binaryIdentity(ref) === binaryIdentity(manifest);
    const isSize = ref.size === undefined || ref.size === manifest.size;
    if (!isIdentity || !isSize) {
      throw codedError('EPROTOCOL', 'Manifest does not match reference');
    }
    return binaryCheckManifest(manifest);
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
    const manifest = hasManifest
      ? await binaryCheckManifest(binaryManifest(options.manifest))
      : null;
    const { hash } = options;
    if (hash !== undefined && !BINARY_HASH_KINDS.includes(hash)) {
      throw new TypeError('Invalid binary hash');
    }
    if (manifest !== null && hash !== undefined && hash !== manifest.hash) {
      throw new Error('Binary hash conflicts with its manifest');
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
        hash: kind,
        size,
        length: 0,
        chunkSize,
        manifest,
        ranges: [],
        fragments: [],
        state: 'pending',
      };
      await binaryWriteReceipt(this.#files, created, signal);
      return { manifest, recovery };
    }
    const expected = receipt.manifest;
    const isSizeConflict = size !== null && receipt.size !== size;
    const isSameManifest =
      expected !== null && binarySameManifest(expected, manifest ?? expected);
    const isHashConflict = hash !== undefined && hash !== receipt.hash;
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
    let fragments = receipt.fragments;
    let length = receipt.length;
    let checked = 0;
    let confirmed = 0;
    let bytes = 0;
    const chunkHash = binaryChunkHash(manifest);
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
        const hash = chunk === null ? null : await chunkHash(chunk);
        if (hash !== chunks[index]) continue;
      } finally {
        release();
      }
      ranges = binaryAddRange(ranges, start, end);
      if (fragments.length > 0) {
        fragments = binaryCutRange(fragments, start, end);
      }
      length = Math.max(length, end);
      confirmed++;
    }
    const recovery = { checked, confirmed, bytes };
    if (confirmed === 0) return recovery;
    const next = { ...receipt, length, ranges, fragments };
    await binaryWriteReceipt(files, next, signal);
    return recovery;
  }

  async receive(handle, offset, bytes, options = {}) {
    this.#check();
    const isDraft = handle instanceof BinaryDraft && this.#handles.has(handle);
    if (!isDraft || handle.manifest === null) {
      throw new TypeError('Binary receive requires a manifest-bound draft');
    }
    binaryCheckLength(offset, handle.manifest.size);
    if (!(bytes instanceof Uint8Array)) {
      throw new TypeError('Binary receive expects Uint8Array');
    }
    return handle[BINARY_RECEIVE_FRAGMENT](bytes, offset, options.signal);
  }

  async #find(ref) {
    const found = await binaryReadDescriptor(this.#files, ref);
    if (found === null) return null;
    const isSize = ref.size === undefined || found.manifest.size === ref.size;
    return isSize ? found : null;
  }

  openPreview(reference) {
    return this.#openHandle(async () => {
      const resource = binaryPreviewReference(reference);
      const { namespace, id, size } = resource;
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
        const reader = new BinaryReader(this.#context, id, resource, release);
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

  #openReader(value) {
    const ref = binaryReference(value);
    const files = this.#files;
    const open = async () => {
      const found = await this.#find(ref);
      if (found === null) throw binaryMissing();
      const { namespace, body, manifest } = found;
      const release = await binaryHold(
        files,
        binaryRetentionKey(namespace, body),
      );
      try {
        const resource = binaryRefOf(found);
        const reader = new BinaryReader(
          this.#context,
          body,
          resource,
          release,
          manifest,
        );
        this.#handles.add(reader);
        return reader;
      } catch (error) {
        await release();
        throw error;
      }
    };
    // The descriptor cannot change before retention is held. Removal tries
    // the descriptor lock without waiting when it already holds retention.
    return files.lock(binaryDescriptorKey(ref), 'shared', open);
  }

  async manifest(ref) {
    this.#check();
    const found = await this.#find(binaryReference(ref));
    if (found === null) throw binaryMissing();
    return found.manifest;
  }

  async has(ref) {
    this.#check();
    const found = await this.#find(binaryReference(ref));
    if (found === null) return false;
    const bodies = binaryFolder(found.namespace, 'bodies');
    const physical = await this.#files.binary.size(bodies, found.body);
    return physical === found.manifest.size;
  }

  async pin(value, isPinned = true) {
    this.#check();
    const ref = binaryReference(value);
    const { namespace, hash, digest, size } = ref;
    if (typeof isPinned !== 'boolean') throw new TypeError('Invalid pin flag');
    const folder = binaryFolder(namespace, 'pins');
    const name = binaryFileName(ref);
    const update = async () => {
      const found = await binaryReadDescriptor(this.#files, ref);
      const length = found?.manifest.size ?? size;
      if (found !== null && size !== undefined && length !== size) {
        throw binaryMissing();
      }
      if (isPinned) {
        const pin = { namespace, hash, digest, size: length };
        await this.#files.write(folder, name, JSON.stringify(pin));
      } else {
        await this.#files.remove(folder, name);
      }
      return isPinned;
    };
    const key = binaryDescriptorKey(ref);
    return this.#files.lock(key, 'exclusive', update);
  }

  async pins(namespace) {
    this.#check();
    const folder = binaryFolder(namespace, 'pins');
    const names = await this.#files.list(folder);
    const result = [];
    for (let i = 0; i < names.length; i++) {
      const name = names[i];
      const key = jsonStem(name);
      if (binaryParseIdentity(key) === null) continue;
      const text = await this.#files.read(folder, name);
      if (text === undefined) continue;
      const ref = binaryReference(JSON.parse(text));
      if (ref.namespace !== namespace || binaryIdentity(ref) !== key) {
        throw new Error('Invalid binary pin');
      }
      result.push(ref);
    }
    return result;
  }

  async #drop(ref, options) {
    this.#check();
    const found = await this.#find(binaryReference(ref));
    if (found === null) return false;
    const files = this.#files;
    const status = await binaryDropSealed(files, found, options);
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
        const ref = binaryRefOf(receipt);
        const current = await binaryReadDescriptor(this.#files, ref);
        if (current?.body === id) {
          await binaryRemoveReceipt(this.#files, namespace, id);
          return 'removed';
        }
      }
      await binaryRemoveReceipt(this.#files, namespace, id);
      await this.#files.binary.remove(bodies, id);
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

  // One mark set of identity keys from the caller, one sweep. Listing order
  // matters (bodies, receipts, descriptors): publication writes the
  // descriptor before it retires the receipt, so a live body is seen in one
  // of the later lists
  async gc(namespace, mark, options = {}) {
    this.#check();
    if (typeof mark !== 'function') {
      throw new TypeError('Binary collection requires a reference scan');
    }
    if (
      !isPlainObject(options) ||
      Object.keys(options).some(
        (key) => key !== 'signal' && key !== 'references',
      )
    ) {
      throw new TypeError('Invalid binary collection options');
    }
    const { signal, references } = options;
    binaryFolder(namespace, 'sealed');
    let selected = null;
    if (Object.hasOwn(options, 'references')) {
      selected = new Set();
      for (const value of references) {
        const ref = binaryReference(value);
        if (ref.namespace !== namespace) {
          throw new TypeError('Binary reference is outside the namespace');
        }
        selected.add(binaryIdentity(ref));
      }
    }
    signal?.throwIfAborted();
    if (selected?.size === 0) {
      return { removed: [], orphans: [], busy: [], invalid: [] };
    }
    const collect = async () => {
      signal?.throwIfAborted();
      const referenced = new Set(await mark(namespace));
      for (const key of referenced) {
        if (typeof key !== 'string' || binaryParseIdentity(key) === null) {
          throw new Error('Invalid binary reference mark');
        }
      }
      return this.#collect(namespace, referenced, selected, signal);
    };
    // Record writes and compaction both need the exclusive records lock.
    // Sweeps of the same namespace also need consistent removal reports.
    const sweep = () =>
      this.#files.lock('records', 'shared', collect, { signal });
    return this.#files.lock(`binary:gc:${namespace}`, 'exclusive', sweep, {
      signal,
    });
  }

  async #collect(namespace, referenced, selected, signal) {
    const files = this.#files;
    const sweepAll = selected === null;
    const bodies = sweepAll
      ? await files.binary.bodies(binaryFolder(namespace, 'bodies'))
      : [];
    const receipts = sweepAll
      ? await files.list(binaryFolder(namespace, 'pending'))
      : [];
    const descriptors = sweepAll
      ? await files.list(binaryFolder(namespace, 'sealed'))
      : Array.from(selected, (key) => `${key}.json`);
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
      const key = jsonStem(name);
      const identity = binaryParseIdentity(key);
      let found;
      try {
        if (identity === null) throw new Error('Invalid binary descriptor');
        found = await binaryReadDescriptor(files, { namespace, ...identity });
      } catch {
        result.invalid.push(name);
        continue;
      }
      if (found === null) continue;
      live.add(found.body);
      if (referenced.has(key)) continue;
      const status = await binaryDropSealed(files, found, { protectPin: true });
      if (status === 'removed') {
        result.removed.push(binaryRefOf(found));
      }
      if (status === 'busy') result.busy.push(binaryRefOf(found));
    }
    // A descriptor that cannot be read or named hides its body: skip orphan
    // reclamation
    if (result.invalid.length > 0) return result;
    for (let i = 0; i < bodies.length; i++) {
      signal?.throwIfAborted();
      const body = bodies[i];
      if (live.has(body) || !isUuid(body)) continue;
      const isReclaimed = await binaryReclaim(files, namespace, body);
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

// The resource an open reader issued by this store serves for a request, or
// null when the reader is foreign, closing, of another kind (sealed or
// preview), scheme, digest or draft, or of another size
const binaryServed = (store, reader, ref, isPreview) => {
  const resource = binaryResourceOf(store, reader);
  if (resource === null) return null;
  const expected = isPreview
    ? binaryPreviewReference(ref)
    : binaryReference(ref);
  const isSame =
    resource.namespace === expected.namespace &&
    resource.hash === expected.hash &&
    resource.digest === expected.digest &&
    resource.id === expected.id &&
    (expected.size === undefined || resource.size === expected.size);
  return isSame ? resource : null;
};

module.exports = {
  BinaryStore,
  binaryStream,
  binaryReference,
  binaryIdentity,
  binaryServed,
};
