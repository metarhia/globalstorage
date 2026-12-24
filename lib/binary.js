'use strict';

const { codedError } = require('./format.js');
const binaryEncryption = require('./binary-encryption.js');
const { binaryCipherFiles, binaryRoot, binaryFolder } = binaryEncryption;
const { keyAccess } = require('./keys.js');
const { createHash } = require('./sha256-node.js');
const { isDigest, isSegment, isUuid, isPlainObject } = require('./format.js');
const { createUuid, sha256, digestText } = require('./format.js');
const { jsonStem, partitionPoint, isNatural } = require('./format.js');
const { combinedSignal } = require('./format.js');
const { readJsonState, readJsonOrNull } = require('./fsi-common.js');
const { writeJsonState } = require('./fsi-common.js');
const { merkleRoot } = require('./merkle.js');

const BINARY_PROTECTED = Symbol('binary namespace protected');
const BINARY_LOCK = Symbol('binary handle locked');

const BINARY_VERSION = 3;
const BINARY_MANIFEST_DOMAIN = 'gs:binary:manifest:3';
const BINARY_CHUNK = 4 * 1024 * 1024;
const BINARY_MAX_CHUNK = 16 * 1024 * 1024;
const BINARY_MAX_CHUNKS = 16384;
const BINARY_MAX_RANGES = 16384;
const BINARY_MAX_FRAGMENTS = 256;
const BINARY_SMALL_CHUNK = 64 * 1024;
const BINARY_SMALL_RANGES = 1024;
const BINARY_MAX_READ = 16 * 1024 * 1024;
const BINARY_MAX_WRITE = 16 * 1024 * 1024;
const BINARY_MAX_INFLIGHT = 64 * 1024 * 1024;
const BINARY_MAX_HANDLES = 256;
const BINARY_RESERVED_HANDLES = 32;
const BINARY_MAX_OPERATIONS = 256;
const BINARY_BLOCK = 1024 * 1024;
const BINARY_HASHES = 4;
const BINARY_HASH_KINDS = ['sha256', 'tree'];
const BINARY_TREE_LEAF = 64 * 1024;
const BINARY_GC_OPTIONS = ['signal', 'references', 'draftsBefore'];

const binaryMissing = () => codedError('ENOTFOUND', 'Binary is unavailable');

const binaryBusy = () => codedError('EBUSY', 'Binary is in use');

const binaryOverLimit = () =>
  new RangeError('Binary in-flight byte limit exceeded');

const binaryLocked = () => codedError('ELOCKED', 'Storage is locked');

const binaryComplete = (bytes, length) => {
  if (bytes.byteLength === length) return bytes;
  throw codedError('ECORRUPT', 'Incomplete binary read');
};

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
  const isSize = size === undefined || isNatural(size);
  if (!isSegment(namespace) || binaryIdentity(ref) === null || !isSize) {
    throw new TypeError('Invalid binary reference');
  }
  if (size === undefined) return { namespace, hash, digest };
  return { namespace, hash, digest, size };
};

const binaryPreviewReference = (ref) => {
  if (!isPlainObject(ref)) throw new TypeError('Invalid binary preview');
  const { namespace, id, size } = ref;
  if (!isSegment(namespace) || !isUuid(id) || !isNatural(size)) {
    throw new TypeError('Invalid binary preview');
  }
  return { namespace, id, size };
};

const binaryFileName = (ref) => `${binaryIdentity(ref)}.json`;

const binaryRetentionKey = (namespace, body) => `body:${namespace}:${body}`;

const binaryMutationKey = (namespace, body) => `binary:${namespace}:${body}`;

const binaryDescriptorKey = (ref) =>
  `sealed:${ref.namespace}:${binaryIdentity(ref)}`;

const binaryCheckLength = (value, maximum) => {
  const isLength = isNatural(value) && value <= maximum;
  if (!isLength) throw new RangeError('Invalid range');
  return value;
};

const binaryCheckRange = (offset, length, limit, max = BINARY_MAX_READ) => {
  binaryCheckLength(offset, limit);
  binaryCheckLength(length, max);
  binaryCheckLength(offset + length, limit);
};

const binaryBlockOf = ({ blockSize = BINARY_BLOCK }) => {
  if (blockSize < 1) throw new RangeError('Invalid stream block size');
  return binaryCheckLength(blockSize, BINARY_MAX_READ);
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

const checkedManifests = new WeakSet();
const manifestChecksums = new WeakMap();

const binaryManifest = (value) => {
  if (checkedManifests.has(value)) return value;
  if (!isPlainObject(value)) throw new TypeError('Invalid binary manifest');
  const { hash, size, chunkSize, digest, chunks } = value;
  const isSizes = isNatural(size) && binaryIsChunkSize(chunkSize);
  const isShape = isSizes && isDigest(digest);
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

// Accepting a tree, empty or one-chunk manifest checks that its chunk
// digests combine into its digest, so verified chunks also verify the
// object. SHA-256 chunks of a larger object do not bind its digest
const binaryCheckManifest = async (manifest) => {
  if (checkedManifests.has(manifest)) return manifest;
  const { hash, chunks, digest } = manifest;
  if (hash === 'tree' || chunks.length < 2) {
    const root = await merkleRoot(chunks);
    if (root !== digest) {
      throw codedError(
        'EINVALID',
        'Binary manifest chunks do not match its root',
      );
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

// When a draft was last written, in ms since the epoch. A receipt kept
// before the time was saved counts as written long ago
const binaryReceiptTime = (value) => {
  const { time = 0 } = value;
  return isNatural(time) ? time : null;
};

// A manifest-bound draft confirms whole chunks and keeps unverified pieces
// apart as fragments.
const binaryReceipt = (value, manifest, namespace, body) => {
  const { hash, size, length, chunkSize, ranges, fragments } = value;
  const isSize = size === null || isNatural(size);
  const isBounded =
    isSize && isNatural(length) && (size === null || length <= size);
  const time = binaryReceiptTime(value);
  const isFormat =
    value.version === BINARY_VERSION && isBounded && time !== null;
  const isChunk = binaryIsChunkSize(chunkSize);
  const isHash = isChunk && binaryCheckHash(hash, chunkSize);
  if (!isFormat || !isHash) {
    throw codedError('ECORRUPT', 'Invalid binary receipt');
  }
  const isBound = manifest !== null;
  const isManifest =
    !isBound ||
    (manifest.size === size &&
      manifest.chunkSize === chunkSize &&
      manifest.hash === hash);
  const isRanges =
    binaryCheckRanges(ranges, size ?? length, isBound ? chunkSize : 1) &&
    (ranges.length === 0 || ranges.at(-1)[1] <= length);
  const isFragmented =
    binaryCheckRanges(fragments, length, 1) &&
    (fragments.length === 0 || isBound) &&
    binaryDisjointRanges(ranges, fragments);
  if (!isManifest || !isRanges || !isFragmented) {
    throw codedError('ECORRUPT', 'Invalid binary receipt');
  }
  const fields = { hash, size, length, chunkSize, manifest };
  return { namespace, body, ...fields, ranges, fragments, time };
};

const binaryDescriptor = (text, ref) => {
  if (text === undefined) return null;
  const value = JSON.parse(text);
  if (!isPlainObject(value)) {
    throw codedError('ECORRUPT', 'Invalid binary descriptor');
  }
  const manifest = binaryManifest(value.manifest);
  const { body } = value;
  const isOwner = binaryIdentity(manifest) === binaryIdentity(ref);
  if (value.version !== BINARY_VERSION || !isOwner || !isUuid(body)) {
    throw codedError('ECORRUPT', 'Invalid binary descriptor');
  }
  return { namespace: ref.namespace, body, manifest };
};

// The sealed reference of a descriptor or a sealed receipt
const binaryRefOf = ({ namespace, manifest }) => {
  const { hash, digest, size } = manifest;
  return { namespace, hash, digest, size };
};

// A supplied publication callback permits only by returning true
const binaryAuthorize = async (authorize, ref, read) => {
  if (authorize === undefined) return;
  const verdict = await authorize(ref, read);
  if (verdict !== true) {
    throw codedError('EACCESS', 'Binary publication is not authorized');
  }
};

// Receipts are parsed afresh for each operation, so their ranges are not
// shared with the caller
// Every write saves the lists of a draft anew, so the disjoint pieces of
// chunks, and disjoint chunks too small to outweigh a long list, are few.
// A range that joins its neighbours is always taken
const binaryCheckGaps = (before, after, limit) => {
  if (after.length <= limit || after.length <= before.length) return;
  throw codedError('ELIMIT', 'Binary draft has too many disjoint pieces');
};

// A write smaller than a sealed sector rewrites the sector and its redo
// record, and the peer that sends a manifest chooses the size of the writes
const binaryCheckSealed = ({ chunkSize, chunks }) => {
  if (chunkSize >= BINARY_SMALL_CHUNK || chunks.length < 2) return;
  const message = 'Binary chunks are too small for an encrypted namespace';
  throw codedError('ELIMIT', message);
};

const binaryProgress = (receipt) => {
  const { size, length, ranges } = receipt;
  return { size, length, confirmed: binaryTotal(ranges), ranges };
};

const binarySettle = async (promise) => {
  try {
    await promise;
  } catch {
    // The caller is draining work after the operation has finished.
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

// Chunk digests and the running SHA-256 of the first `length` bytes are kept
// in memory for the open draft. The mutation lock protects cache updates until
// the body write and receipt save succeed. Sealing rereads bytes without
// such a record, including after reopening, to detect damage after a write.
const binaryHashedFiles = new WeakMap();
// The chunk each draft's recovery goes on from, by mutation key, since the
// files were opened: Infinity once its receipt names every byte a hash
// confirmed. Writes keep the receipt, so only a crash leaves bytes it
// leaves out. A recovery reads BINARY_RECOVER_BYTES at most in one open
// and goes on in the next, so no call reads a whole sparse body
const binaryRecoveredFiles = new WeakMap();
const BINARY_RECOVER_BYTES = 64 * 1024 * 1024;

// `bytes` at `start` are whole chunks: their digests are given or are the
// manifest's
const binaryHashed = (hashed, key, receipt, start, bytes, digests) => {
  const { hash, chunkSize, manifest } = receipt;
  const checksum = manifestChecksums.get(manifest);
  let record = hashed.get(key);
  if (record === undefined || record.checksum !== checksum) {
    const whole = hash === 'sha256' ? createHash('sha256') : null;
    record = { checksum, length: 0, whole, chunks: [] };
    hashed.set(key, record);
  }
  const first = start / chunkSize;
  const count = Math.ceil(bytes.byteLength / chunkSize);
  for (let i = 0; i < count; i++) {
    record.chunks[first + i] = digests?.[i] ?? manifest.chunks[first + i];
  }
  if (start !== record.length) return;
  record.whole?.update(bytes);
  record.length += bytes.byteLength;
};

// Before bytes from `position` change: chunk digests from its chunk on are
// dropped, and a running SHA-256 past it cannot go back
const binaryRewind = (hashed, key, receipt, position) => {
  const record = hashed.get(key);
  if (record === undefined) return;
  const index = Math.floor(position / receipt.chunkSize);
  if (record.chunks.length > index) record.chunks.length = index;
  if (position >= record.length) return;
  if (record.whole !== null) return void hashed.delete(key);
  record.length = index * receipt.chunkSize;
};

// Errors of a seal whose chunks all match a manifest that names another
// digest: no bytes can complete such a draft
const refutals = new WeakSet();

const isManifestRefuted = (error) => refutals.has(error);

const binaryRefuted = () => {
  const message = 'Binary content does not match its manifest';
  const error = codedError('EINVALID', message);
  refutals.add(error);
  return error;
};

const binaryScanned = async (receipt, chunks, whole) => {
  const { hash, size, chunkSize, manifest } = receipt;
  const digest = whole?.digest('hex');
  if (manifest !== null) {
    if (whole === null || digest === manifest.digest) return manifest;
    throw binaryRefuted();
  }
  if (whole !== null) return { hash, size, chunkSize, digest, chunks };
  const isRoot = hash === 'tree' || chunks.length === 0;
  const root = isRoot ? await merkleRoot(chunks) : chunks[0];
  return { hash, size, chunkSize, digest: root, chunks };
};

// Seal reads chunks without an in-memory digest, and for SHA-256 over
// several chunks the bytes after its running hash.
const binaryScan = async (read, receipt, record, budget, signal) => {
  const { hash, size, chunkSize, manifest } = receipt;
  const available = budget.available('write');
  const pairedChunks = Math.floor(available / (2 * chunkSize));
  const block = Math.min(
    binaryBlockSize(chunkSize),
    Math.max(1, pairedChunks) * chunkSize,
  );
  const count = Math.ceil(size / chunkSize);
  const chunks = manifest?.chunks ?? record?.chunks.slice(0, count) ?? [];
  const isKnown = (i) => record?.chunks[i] !== undefined;
  const isWhole = hash === 'sha256' && count > 1;
  const prefix = isWhole && record?.whole ? record : null;
  const whole = prefix?.whole ?? (isWhole ? createHash('sha256') : null);
  const from = prefix?.length ?? 0;
  const reads = [];
  for (let i = 0; i < count; i++) {
    const start = i * chunkSize;
    const isHashed = !isKnown(i);
    if (!isHashed && (whole === null || start < from)) continue;
    const end = Math.min(start + chunkSize, size);
    const last = reads.at(-1);
    const isJoined = last?.end === start && last.isHashed === isHashed;
    if (isJoined && end - last.start <= block) last.end = end;
    else reads.push({ start, end, isHashed });
  }
  signal?.throwIfAborted();
  const readLength = ({ start, end }) => end - start;
  const readBlock = async (range) =>
    binaryComplete(await read(range), readLength(range));
  const startRead = (range, release) => {
    const reading = readBlock(range);
    reading.catch(() => {});
    return { reading, release };
  };
  let current = null;
  let following = null;
  try {
    for (let r = 0; r < reads.length; r++) {
      signal?.throwIfAborted();
      if (following === null) {
        const length = readLength(reads[r]);
        const release = await budget.acquire('write', length, signal);
        following = startRead(reads[r], release);
      }
      current = following;
      following = null;
      const bytes = await current.reading;
      signal?.throwIfAborted();
      const next = reads[r + 1];
      // A block read ahead takes free bytes only: a scan that waited while
      // it holds a block could wait for another one that does the same
      const ahead = next ? budget.take('write', readLength(next)) : null;
      if (ahead !== null) following = startRead(next, ahead);
      const { start, isHashed } = reads[r];
      if (whole !== null && start >= from) whole.update(bytes);
      if (isHashed) {
        const digests = await binaryChunkDigests(bytes, receipt);
        const first = start / chunkSize;
        for (let i = 0; i < digests.length; i++) {
          if (manifest === null) {
            chunks[first + i] = digests[i];
          } else if (digests[i] !== chunks[first + i]) {
            throw codedError(
              'EINVALID',
              'Binary content does not match its manifest',
            );
          }
        }
      }
      current.release();
      current = null;
    }
    signal?.throwIfAborted();
  } finally {
    for (const block of [current, following]) {
      if (block === null) continue;
      await binarySettle(block.reading);
      block.release();
    }
  }
  return binaryScanned(receipt, chunks, whole);
};

const binaryHold = async (files, key, signal) => {
  const acquired = Promise.withResolvers();
  const released = Promise.withResolvers();
  const hold = () => {
    acquired.resolve();
    return released.promise;
  };
  const held = files.lock(key, 'shared', hold, { signal });
  held.catch(acquired.reject);
  await acquired.promise;
  return () => {
    released.resolve();
    return held;
  };
};

// A pull reads one block of the source that open() returns: { read,
// position, end }. Cancellation settles that read, or the first open it
// races, before close() releases the protection held by the owner
const binaryStream = (open, options = {}) => {
  const { signal, streams, close, budget, blockSize } = options;
  let source = null;
  let reading = null;
  let finishing = null;
  let controller;
  let onAbort = null;
  let cancel = null;
  const finish = () => {
    finishing ??= (async () => {
      signal?.removeEventListener('abort', onAbort);
      await binarySettle(reading);
      try {
        await close?.();
      } finally {
        streams?.delete(cancel);
      }
    })();
    return finishing;
  };
  cancel = (reason) => {
    if (finishing === null) controller.error(reason);
    return finish();
  };
  onAbort = () => binarySettle(cancel(signal.reason));
  const start = (value) => {
    controller = value;
    streams?.add(cancel);
    if (!signal) return;
    if (signal.aborted) return void onAbort();
    signal.addEventListener('abort', onAbort, { once: true });
  };
  const read = async () => {
    source ??= await open();
    const size = Math.min(blockSize, source.end - source.position);
    if (size === 0) return null;
    const release = source.isReserved
      ? null
      : await budget?.acquire('read', size, signal);
    try {
      const bytes = binaryComplete(
        await source.read(source.position, size),
        size,
      );
      source.position += size;
      return bytes;
    } finally {
      release?.();
    }
  };
  const pull = async () => {
    try {
      reading = read();
      const bytes = await reading;
      reading = null;
      if (finishing !== null) return;
      if (bytes !== null) controller.enqueue(bytes);
      if (source.position === source.end) {
        await finish();
        controller.close();
      }
    } catch (error) {
      reading = null;
      await finish();
      throw error;
    }
  };
  return new ReadableStream(
    { start, pull, cancel: finish },
    { highWaterMark: 0 },
  );
};

const binaryTryRead = async (files, folder, body, offset, length) => {
  try {
    const bytes = await files.binary.read(folder, body, offset, length);
    return bytes.byteLength === length ? bytes : null;
  } catch {
    return null;
  }
};

const binaryReadDescriptor = async (files, ref) => {
  const folder = binaryFolder(ref.namespace, 'sealed');
  const text = await files.read(folder, binaryFileName(ref));
  return binaryDescriptor(text, ref);
};

// A draft's manifest is stored once in its own file, so each chunk rewrites
// only the small receipt. Both are written and removed under the draft's
// mutation lock, the manifest first: a receipt only exists with its own
const binaryWriteManifest = async (
  files,
  namespace,
  body,
  manifest,
  signal,
) => {
  const folder = binaryFolder(namespace, 'manifests');
  const text = JSON.stringify(manifest);
  const checksum = await digestText(BINARY_MANIFEST_DOMAIN, text);
  await files.write(folder, `${body}.json`, text, { signal });
  manifestChecksums.set(manifest, checksum);
};

const binaryReadManifest = async (files, namespace, body, checksum, known) => {
  const folder = binaryFolder(namespace, 'manifests');
  const text = await files.read(folder, `${body}.json`);
  const actual =
    text === undefined ? null : await digestText(BINARY_MANIFEST_DOMAIN, text);
  if (actual !== checksum) {
    throw codedError('ECORRUPT', 'Binary manifest is missing or changed');
  }
  if (known !== null) return known;
  const manifest = await binaryCheckManifest(binaryManifest(JSON.parse(text)));
  manifestChecksums.set(manifest, checksum);
  return manifest;
};

// A handle can reuse its immutable manifest when the receipt still binds it.
const binaryReadReceipt = async (
  files,
  namespace,
  id,
  known = null,
  fresh = false,
) => {
  const folder = binaryFolder(namespace, 'pending');
  const value = await readJsonState(files, folder, `${id}.json`);
  if (value === undefined) return null;
  if (!isPlainObject(value)) {
    throw codedError('ECORRUPT', 'Invalid binary receipt');
  }
  const checksum = value.manifest;
  if (checksum !== null && !isDigest(checksum)) {
    throw codedError('ECORRUPT', 'Invalid binary receipt');
  }
  if (known !== null && manifestChecksums.get(known) !== checksum) {
    throw codedError('ECORRUPT', 'Binary manifest is missing or changed');
  }
  let manifest = known;
  if (checksum !== null && (fresh || known === null)) {
    manifest = await binaryReadManifest(files, namespace, id, checksum, known);
  }
  return binaryReceipt(value, manifest, namespace, id);
};

// Every write of a draft rewrites its receipt, which so keeps the time of
// the last one at no extra cost
const binaryWriteReceipt = (files, receipt, signal) => {
  const { namespace, body, hash, size, length, chunkSize } = receipt;
  const { manifest, ranges, fragments } = receipt;
  const checksum = manifest === null ? null : manifestChecksums.get(manifest);
  if (checksum === undefined) throw new Error('Binary manifest is missing');
  const value = { version: BINARY_VERSION, hash, size, length, chunkSize };
  const time = Date.now();
  const state = { ...value, manifest: checksum, ranges, fragments, time };
  const folder = binaryFolder(namespace, 'pending');
  return writeJsonState(files, folder, `${body}.json`, state, { signal });
};

// Removing the receipt retires the draft. Collection sweeps a manifest left
// behind if the separate cleanup fails.
const binaryRemoveReceipt = async (files, namespace, body) => {
  await files.remove(binaryFolder(namespace, 'pending'), `${body}.json`);
  const folder = binaryFolder(namespace, 'manifests');
  await files.remove(folder, `${body}.json`).catch(() => {});
};

// The time of a receipt read without its lock, or null for one that is
// gone or cannot be read: collection then leaves the draft alone
const binaryDraftTime = async (files, namespace, body) => {
  const folder = binaryFolder(namespace, 'pending');
  const value = await readJsonOrNull(files, folder, `${body}.json`);
  return isPlainObject(value) ? binaryReceiptTime(value) : null;
};

const binaryHasReceipt = async (files, namespace, body) => {
  const folder = binaryFolder(namespace, 'pending');
  const text = await files.read(folder, `${body}.json`);
  return text !== undefined;
};

const binaryReclaim = (files, namespace, body) => {
  const reclaim = async () => {
    if (await binaryHasReceipt(files, namespace, body)) return false;
    await files.binary.remove(binaryFolder(namespace, 'bodies'), body);
    return true;
  };
  const free = (isFree) => isFree && files.protect(reclaim);
  return files.tryLock(binaryRetentionKey(namespace, body), free);
};

// Equal identities name equal bytes, so a digest published before keeps its
// manifest: peers can be streaming against its chunk boundaries. The
// publication is one protected boundary inside the descriptor lock. With
// `reuse` a body published before stays, held before the lock is left so
// that no removal comes between, and the caller drops the draft's bytes
const binaryPublish = (files, receipt, rechunk, signal, reuse) => {
  const { namespace, body, manifest } = receipt;
  const ref = binaryRefOf(receipt);
  const folder = binaryFolder(namespace, 'sealed');
  const publish = async () => {
    signal?.throwIfAborted();
    const current = await binaryReadDescriptor(files, ref);
    if (current && current.manifest.size !== manifest.size) {
      throw codedError(
        'ECONFLICT',
        'Sealed binary conflicts with an existing digest',
      );
    }
    let published = manifest;
    if (current !== null) {
      published = current.manifest;
      const isKept = reuse && current.body !== body;
      const isSameSize = published.chunkSize === manifest.chunkSize;
      let candidate = manifest;
      // The digest proved the draft equal to a body that stays. Reading it
      // again would tell by the time that the binary was there
      if (!isSameSize && isKept) candidate = published;
      else if (!isSameSize) candidate = await rechunk(published.chunkSize);
      if (!binarySameManifest(published, candidate)) {
        throw codedError(
          'ECONFLICT',
          'Binary content does not match its published manifest',
        );
      }
      if (current.body === body) return current;
      if (isKept) {
        const retention = binaryRetentionKey(namespace, current.body);
        const release = await binaryHold(files, retention);
        return { ...current, release };
      }
    }
    const text = JSON.stringify({
      version: BINARY_VERSION,
      body,
      manifest: published,
    });
    await files.write(folder, binaryFileName(ref), text, { signal });
    return { namespace, body, manifest: published };
  };
  const key = binaryDescriptorKey(ref);
  const protect = () => files.protect(publish, { signal });
  return files.lock(key, 'exclusive', protect, { signal });
};

// A pinned body stays, so does one a draft still names
const binaryDropSealed = (files, descriptor) => {
  const { namespace, body } = descriptor;
  const ref = binaryRefOf(descriptor);
  const drop = async (isFree) => {
    if (!isFree) return 'busy';
    const current = await binaryReadDescriptor(files, ref);
    if (current === null || current.body !== body) return 'missing';
    const name = binaryFileName(ref);
    const pin = await files.read(binaryFolder(namespace, 'pins'), name);
    if (pin !== undefined) return 'pinned';
    // The held locks keep what was read
    const remove = async () => {
      if (await binaryHasReceipt(files, namespace, body)) return 'busy';
      await files.remove(binaryFolder(namespace, 'sealed'), name);
      await files.binary.remove(binaryFolder(namespace, 'bodies'), body);
      return 'removed';
    };
    return files.protect(remove);
  };
  const lockDescriptor = (isFree) => {
    if (!isFree) return 'busy';
    return files.tryLock(binaryDescriptorKey(ref), drop);
  };
  return files.tryLock(binaryRetentionKey(namespace, body), lockDescriptor);
};

// Bytes in memory for all operations of a store. Reads and writes wait in a
// queue each, and a part of the bytes is for reads alone. An operation is
// admitted when its bytes fit or when its queue has none running, so each
// queue always moves on: the total can exceed the limit by one operation of
// each queue. Bytes are held for file calls only, never while waiting for a
// lock or for more bytes. A writer keeps its buffer until it closes: it is
// refused, not queued, when the buffer does not fit
class BinaryBudget {
  #maxInflight = 0;
  #inflight = 0;
  #queues = null;

  constructor(maxInflight) {
    this.#maxInflight = maxInflight;
    const share = Math.min(BINARY_MAX_READ, Math.floor(maxInflight / 4));
    this.#queues = {
      read: { running: 0, spare: 0, waiting: [] },
      write: { running: 0, spare: share, waiting: [] },
    };
  }

  get limit() {
    return this.#maxInflight;
  }

  available(kind) {
    const free = this.#maxInflight - this.#inflight;
    return Math.max(0, free - this.#queues[kind].spare);
  }

  reserve(bytes) {
    if (bytes > this.#maxInflight - this.#inflight) throw binaryOverLimit();
    this.#inflight += bytes;
    return () => {
      this.#inflight -= bytes;
      this.#advance();
    };
  }

  #start(queue, bytes) {
    queue.running++;
    this.#inflight += bytes;
    return () => {
      queue.running--;
      this.#inflight -= bytes;
      this.#advance();
    };
  }

  #advance() {
    for (const kind of ['read', 'write']) {
      const queue = this.#queues[kind];
      while (queue.waiting.length > 0) {
        const { bytes, resolve } = queue.waiting[0];
        if (queue.running > 0 && bytes > this.available(kind)) break;
        queue.waiting.shift();
        resolve(this.#start(queue, bytes));
      }
    }
  }

  // Bytes that are free now, or null
  take(kind, bytes) {
    const queue = this.#queues[kind];
    const isFree = queue.waiting.length === 0 && bytes <= this.available(kind);
    return isFree ? this.#start(queue, bytes) : null;
  }

  async acquire(kind, bytes, signal) {
    if (bytes > this.#maxInflight) throw binaryOverLimit();
    signal?.throwIfAborted();
    const queue = this.#queues[kind];
    const { promise, resolve, reject } = Promise.withResolvers();
    const waiter = { bytes, resolve };
    const abort = () => {
      const index = queue.waiting.indexOf(waiter);
      if (index < 0) return;
      queue.waiting.splice(index, 1);
      reject(signal.reason);
      this.#advance();
    };
    queue.waiting.push(waiter);
    signal?.addEventListener('abort', abort, { once: true });
    this.#advance();
    try {
      return await promise;
    } finally {
      signal?.removeEventListener('abort', abort);
    }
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
  #isLocked = false;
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

  #closedError() {
    if (this.#isLocked) return binaryLocked();
    return codedError('ECLOSED', 'Binary reader is closed');
  }

  constructor(context, body, resource, release, manifest) {
    this.#owner = context.owner;
    this.#resource = Object.freeze(resource);
    this.#handles = context.handles;
    this.#budget = context.budget;
    this.#release = release;
    const bodies = binaryFolder(resource.namespace, 'bodies');
    this.#source = context.files.binary.open(bodies, body);
    Object.assign(this, resource);
    if (manifest) Object.defineProperty(this, 'manifest', { value: manifest });
    Object.freeze(this);
  }

  #check() {
    if (this.#closing !== null) throw this.#closedError();
    if (this.#reads.size + this.#streams.size >= BINARY_MAX_OPERATIONS) {
      throw codedError('ELIMIT', 'Binary reader operation limit reached');
    }
  }

  async read(offset, length) {
    this.#check();
    binaryCheckRange(offset, length, this.size);
    if (length === 0) return new Uint8Array(0);
    const read = this.#read(offset, length);
    this.#reads.add(read);
    try {
      return await read;
    } finally {
      this.#reads.delete(read);
    }
  }

  async #read(offset, length) {
    const release = await this.#budget.acquire('read', length);
    try {
      return binaryComplete(await this.#source.read(offset, length), length);
    } finally {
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
    const blockSize = binaryBlockOf(options);
    const count = length ?? this.size - offset;
    binaryCheckRange(offset, count, this.size, this.size);
    const { read } = this.#source;
    const open = () => ({ read, position: offset, end: offset + count });
    const { signal } = options;
    const budget = this.#budget;
    const streams = this.#streams;
    return binaryStream(open, { blockSize, signal, budget, streams });
  }

  close() {
    this.#closing ??= this.#close();
    return this.#closing;
  }

  // A handle the lock closes fails its later calls as locked, not closed
  [BINARY_LOCK]() {
    this.#isLocked ||= this.#closing === null;
    return this.close();
  }

  async #close() {
    const reason = this.#closedError();
    const stopping = Array.from(this.#streams, (stop) => stop(reason));
    await Promise.allSettled([...stopping, ...this.#reads]);
    this.#handles.delete(this);
    try {
      await this.#source.close?.();
    } finally {
      await this.#release();
    }
  }
}

// The whole manifest chunks among `bytes` at `start`, verified in memory
const binaryVerifyWhole = async (manifest, bytes, start) => {
  const { chunkSize, size, chunks } = manifest;
  const end = binaryCheckLength(start + bytes.byteLength, size);
  const from = Math.ceil(start / chunkSize) * chunkSize;
  const to = end === size ? end : end - (end % chunkSize);
  if (from >= to) return null;
  const whole = bytes.subarray(from - start, to - start);
  const digests = await binaryChunkDigests(whole, manifest);
  const first = from / chunkSize;
  for (let i = 0; i < digests.length; i++) {
    if (digests[i] !== chunks[first + i]) {
      throw codedError('EINVALID', 'Binary chunk hash mismatch');
    }
  }
  return [from, to];
};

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
  #isLocked = false;
  #bodies = '';
  #key = '';
  #chunkSize = 0;

  constructor(context, draft) {
    this.#context = context;
    this.#files = context.files;
    this.#budget = context.budget;
    this.#release = draft.release;
    this.namespace = draft.namespace;
    this.id = draft.id;
    this.manifest = draft.manifest;
    this.recovery = draft.recovery;
    this.#bodies = binaryFolder(draft.namespace, 'bodies');
    this.#key = binaryMutationKey(draft.namespace, draft.id);
    this.#chunkSize = draft.chunkSize;
    Object.freeze(this);
  }

  #closedError() {
    if (this.#isLocked) return binaryLocked();
    return codedError('ECLOSED', 'Binary draft is closed');
  }

  #check() {
    if (this.#closing !== null) throw this.#closedError();
    const count = this.#pending.size + this.#streams.size + this.#writers.size;
    if (count >= BINARY_MAX_OPERATIONS) {
      throw codedError('ELIMIT', 'Binary draft operation limit reached');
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

  #mutate(fn, signal) {
    return this.#files.lock(this.#key, 'exclusive', fn, { signal });
  }

  // A body write or truncate and its receipt form one protected boundary
  #change(fn, signal) {
    const files = this.#files;
    return this.#mutate(() => files.protect(fn, { signal }), signal);
  }

  #inspect(fn) {
    return this.#files.lock(this.#key, 'shared', fn);
  }

  async #load(fresh = false) {
    const { namespace, id, manifest } = this;
    const files = this.#files;
    const receipt = await binaryReadReceipt(
      files,
      namespace,
      id,
      manifest,
      fresh,
    );
    if (receipt !== null) return receipt;
    if (this.#reader !== null) {
      throw codedError('EIMMUTABLE', 'Sealed binary is immutable');
    }
    throw binaryMissing();
  }

  #save(receipt, signal) {
    return binaryWriteReceipt(this.#files, receipt, signal);
  }

  #writeBody(start, bytes, signal) {
    const { binary } = this.#files;
    return binary.write(this.#bodies, this.id, start, bytes, { signal });
  }

  async write(bytes, offset, options = {}) {
    this.#check();
    if (!(bytes instanceof Uint8Array)) {
      throw new TypeError('Binary write expects Uint8Array');
    }
    if (offset !== undefined) binaryCheckLength(offset, Infinity);
    binaryCheckLength(bytes.byteLength, BINARY_MAX_WRITE);
    if (bytes.byteLength > this.#budget.limit) throw binaryOverLimit();
    const owned = new Uint8Array(bytes);
    const { byteLength } = owned;
    return this.#track(this.#write(owned, offset, options, byteLength));
  }

  // The bytes are owned here, so the verified bytes are the written ones.
  // Whole manifest chunks need only the manifest, so a positioned write
  // checks them before the lock and concurrent receivers hash in parallel.
  // The budget is asked under the lock, for the `held` bytes and for a chunk
  // to read back: a write queued behind a long seal takes nothing from others
  async #write(bytes, offset, options, held) {
    const { overwrite = false, signal } = options;
    signal?.throwIfAborted();
    if (this.#reader !== null) {
      throw codedError('EIMMUTABLE', 'Sealed binary is immutable');
    }
    const { manifest } = this;
    const isEarly = manifest !== null && offset !== undefined && !overwrite;
    const early = isEarly
      ? await binaryVerifyWhole(manifest, bytes, offset)
      : null;
    const write = async () => {
      const receipt = await this.#load();
      const start = offset ?? receipt.length;
      const end = start + bytes.byteLength;
      const limit = receipt.size ?? receipt.chunkSize * BINARY_MAX_CHUNKS;
      binaryCheckLength(end, limit);
      if (start === end) return binaryProgress(receipt);
      signal?.throwIfAborted();
      if (receipt.manifest === null) {
        const release = await this.#acquire(held, signal);
        try {
          return await this.#writePlain(
            receipt,
            bytes,
            start,
            overwrite,
            signal,
          );
        } finally {
          release();
        }
      }
      if (overwrite) {
        throw new TypeError('Manifest-bound binary cannot be overwritten');
      }
      const whole = isEarly
        ? early
        : await binaryVerifyWhole(receipt.manifest, bytes, start);
      const isWhole = whole !== null && whole[0] === start && whole[1] === end;
      const extra = isWhole ? 0 : Math.min(receipt.chunkSize, limit);
      const release = await this.#acquire(held + extra, signal);
      try {
        return await this.#writeBound(receipt, bytes, start, whole, signal);
      } catch (error) {
        this.#context.hashed.delete(this.#key);
        throw error;
      } finally {
        release();
      }
    };
    return this.#change(write, signal);
  }

  #acquire(bytes, signal) {
    const { limit } = this.#budget;
    return this.#budget.acquire('write', Math.min(bytes, limit), signal);
  }

  // Overwrite order: withdraw confirmation, write bytes, confirm again.
  // Whole chunks written at the end of the hashed prefix extend it
  async #writePlain(receipt, bytes, start, isOverwrite, signal) {
    const end = start + bytes.byteLength;
    const isOverlap = binaryOverlaps(receipt.ranges, start, end);
    if (isOverlap && !isOverwrite) {
      throw codedError('ECONFLICT', 'Binary write overlaps confirmed bytes');
    }
    const { hashed } = this.#context;
    binaryRewind(hashed, this.#key, receipt, start);
    const isPrefix = start === (hashed.get(this.#key)?.length ?? 0);
    const count = isPrefix
      ? end - start - ((end - start) % receipt.chunkSize)
      : 0;
    const chunks = bytes.subarray(0, count);
    const ranges = binaryAddRange(receipt.ranges, start, end);
    const hashing = count > 0 ? binaryChunkDigests(chunks, receipt) : null;
    hashing?.catch(() => {});
    try {
      if (isOverlap) {
        const withdrawn = binaryCutRange(receipt.ranges, start, end);
        await this.#save({ ...receipt, ranges: withdrawn }, signal);
      }
      signal?.throwIfAborted();
      await this.#writeBody(start, bytes, signal);
      const length = Math.max(receipt.length, end);
      const next = { ...receipt, length, ranges };
      await this.#save(next, signal);
      if (hashing) {
        binaryHashed(hashed, this.#key, receipt, start, chunks, await hashing);
      }
      return binaryProgress(next);
    } finally {
      await binarySettle(hashing);
    }
  }

  // Whole chunks come verified. A piece of a chunk stays an unverified
  // fragment until fragments cover the chunk, which is then read back and
  // verified; a confirmed chunk ignores further pieces
  async #writeBound(receipt, bytes, start, whole, signal) {
    const { manifest } = receipt;
    const { chunkSize, size } = manifest;
    const end = start + bytes.byteLength;
    let { length, ranges, fragments } = receipt;
    const { hashed } = this.#context;
    const write = async (from, to) => {
      const piece = bytes.subarray(from - start, to - start);
      await this.#writeBody(from, piece, signal);
      length = Math.max(length, to);
      return piece;
    };
    if (whole !== null && !binaryContains(ranges, whole[0], whole[1])) {
      const added = binaryAddRange(ranges, ...whole);
      if (chunkSize < BINARY_SMALL_CHUNK) {
        binaryCheckGaps(ranges, added, BINARY_SMALL_RANGES);
      }
      const piece = await write(...whole);
      ranges = added;
      fragments = binaryCutRange(fragments, ...whole);
      binaryHashed(hashed, this.#key, receipt, whole[0], piece);
    }
    const boundary = Math.ceil(start / chunkSize) * chunkSize;
    const tail = Math.max(whole?.[1] ?? boundary, start);
    const pieces = [
      [start, Math.min(boundary, end)],
      [tail, end],
    ];
    for (const [from, to] of pieces) {
      const first = from - (from % chunkSize);
      const limit = Math.min(first + chunkSize, size);
      if (from >= to || binaryContains(ranges, first, limit)) continue;
      const added = binaryAddRange(fragments, from, to);
      binaryCheckGaps(fragments, added, BINARY_MAX_FRAGMENTS);
      await write(from, to);
      fragments = added;
      if (!binaryContains(fragments, first, limit)) continue;
      fragments = binaryCutRange(fragments, first, limit);
      try {
        const chunk = await this.#readBody(first, limit - first);
        await binaryVerifyWhole(manifest, chunk, first);
        binaryHashed(hashed, this.#key, receipt, first, chunk);
      } catch (error) {
        await this.#save({ ...receipt, length, ranges, fragments }, signal);
        throw error;
      }
      ranges = binaryAddRange(ranges, first, limit);
    }
    const isSame = fragments === receipt.fragments && ranges === receipt.ranges;
    if (isSame && length === receipt.length) return binaryProgress(receipt);
    const next = { ...receipt, length, ranges, fragments };
    await this.#save(next, signal);
    return binaryProgress(next);
  }

  // Groups sequential bytes into blocks of whole chunks, one write and
  // receipt per block; close() acknowledges the tail
  writer(options = {}) {
    this.#check();
    const { offset, signal } = options;
    const group = binaryBlockSize(this.#chunkSize);
    let buffer = null;
    let start = 0;
    let used = 0;
    let limit = 0;
    let release = null;
    let controller;
    let flushing = null;
    let cancel = null;
    let onAbort = null;
    const stop = () => {
      if (release === null) return;
      const releaseBuffer = release;
      release = null;
      if (flushing === null) releaseBuffer();
      else flushing.then(releaseBuffer, releaseBuffer);
      buffer = null;
      signal?.removeEventListener('abort', onAbort);
      this.#writers.delete(cancel);
    };
    cancel = (reason) => {
      controller.error(reason);
      stop();
    };
    onAbort = () => cancel(signal.reason);
    const flush = async () => {
      if (used === 0) return;
      const bytes = buffer.subarray(0, used);
      // The buffer is reserved already
      flushing = this.#track(this.#write(bytes, start, { signal }, 0));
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
    // Backpressure bounds the queue; the chunks stay their producer's
    const size = (chunk) => {
      try {
        if (!(chunk instanceof Uint8Array)) {
          throw new TypeError('Binary writer expects Uint8Array');
        }
        binaryCheckLength(chunk.byteLength, BINARY_MAX_WRITE);
        if (release === null) {
          throw codedError('ECLOSED', 'Binary writer is closed');
        }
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
    return this.#track(this.#change(() => this.#truncate(size)));
  }

  async #truncate(size) {
    const receipt = await this.#load();
    if (receipt.manifest !== null) {
      throw codedError(
        'EIMMUTABLE',
        'Sealed or manifest-bound binary cannot be truncated',
      );
    }
    binaryCheckLength(size, receipt.chunkSize * BINARY_MAX_CHUNKS);
    binaryRewind(this.#context.hashed, this.#key, receipt, size);
    const ranges = binaryCutRange(receipt.ranges, size, Infinity);
    const declared = receipt.size === null ? null : size;
    const next = { ...receipt, size: declared, length: size, ranges };
    if (size < receipt.length) await this.#save(next);
    await this.#files.binary.truncate(this.#bodies, this.id, size);
    if (size >= receipt.length) await this.#save(next);
    return binaryProgress(next);
  }

  async read(offset, length) {
    this.#check();
    binaryCheckRange(offset, length, Infinity);
    if (this.#reader !== null) return this.#reader.read(offset, length);
    return this.#track(this.#inspect(() => this.#read(offset, length)));
  }

  async #read(offset, length) {
    if (this.#reader !== null) return this.#reader.read(offset, length);
    const receipt = await this.#load();
    if (!binaryContains(receipt.ranges, offset, offset + length)) {
      throw new RangeError('Binary range is not confirmed');
    }
    if (length === 0) return new Uint8Array(0);
    const release = await this.#budget.acquire('read', length);
    try {
      return await this.#readBody(offset, length);
    } finally {
      release();
    }
  }

  async #readBody(offset, length) {
    const { binary } = this.#files;
    const bytes = await binary.read(this.#bodies, this.id, offset, length);
    return binaryComplete(bytes, length);
  }

  stream(offset = 0, length = undefined, options = {}) {
    this.#check();
    if (this.#reader !== null) {
      return this.#reader.stream(offset, length, options);
    }
    const blockSize = binaryBlockOf(options);
    binaryCheckLength(offset, Infinity);
    if (length !== undefined) {
      binaryCheckLength(offset + binaryCheckLength(length, Infinity), Infinity);
    }
    let release = null;
    let source = null;
    const open = async () => {
      release = await binaryHold(this.#files, this.#key);
      if (this.#reader !== null) {
        const end = offset + (length ?? this.#reader.size - offset);
        const read = (at, count) => this.#reader.read(at, count);
        // The reader reserves its reads itself
        return { read, position: offset, end, isReserved: true };
      }
      const receipt = await this.#load();
      const count = binaryCheckLength(
        length ?? receipt.length - offset,
        Infinity,
      );
      if (!binaryContains(receipt.ranges, offset, offset + count)) {
        throw new RangeError('Binary range is not confirmed');
      }
      source = this.#files.binary.open(this.#bodies, this.id);
      return { read: source.read, position: offset, end: offset + count };
    };
    const close = async () => {
      try {
        await source?.close?.();
      } finally {
        await release?.();
      }
    };
    const { signal } = options;
    const budget = this.#budget;
    const streams = this.#streams;
    return binaryStream(open, { blockSize, signal, budget, streams, close });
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
    if (options.reuse !== undefined && typeof options.reuse !== 'boolean') {
      throw new TypeError('Invalid binary reuse option');
    }
    if (this.#sealing) throw binaryBusy();
    this.#sealing = this.#seal(options).finally(() => {
      this.#sealing = null;
    });
    return this.#track(this.#sealing);
  }

  // Under the exclusive mutation lock the draft is frozen, its descriptor
  // is published and then its receipt is retired: three protected
  // boundaries, with authorize and published called between them. With
  // `reuse` a body already published under the identity is kept, and the
  // draft goes with its bytes after `published`
  async #seal({ signal, authorize, published, reuse = false }) {
    const seal = async () => {
      signal?.throwIfAborted();
      if (this.#reader !== null) {
        const { namespace, hash, digest, size } = this.#reader;
        const ref = { namespace, hash, digest, size };
        const read = (offset, length) => this.#reader.read(offset, length);
        await binaryAuthorize(authorize, ref, read);
        await published?.(ref);
        return;
      }
      const files = this.#files;
      const freeze = async () => this.#freeze(await this.#load(true), signal);
      const receipt = await files.protect(freeze, { signal });
      const read = async (offset, length) => {
        binaryCheckRange(offset, length, receipt.size);
        const release = await this.#budget.acquire('read', length, signal);
        try {
          return await this.#readBody(offset, length);
        } finally {
          release();
        }
      };
      await binaryAuthorize(authorize, binaryRefOf(receipt), read);
      const rechunk = (chunkSize) =>
        this.#scan({ ...receipt, chunkSize, manifest: null }, null, signal);
      const descriptor = await binaryPublish(
        files,
        receipt,
        rechunk,
        signal,
        reuse,
      );
      const reused = descriptor.release ?? null;
      // Collection reclaims bytes that no receipt or descriptor names, if
      // their removal fails here
      const retire = async () => {
        await binaryRemoveReceipt(files, this.namespace, this.id);
        this.#context.recovered.delete(this.#key);
        if (reused === null) return;
        await files.binary.remove(this.#bodies, this.id).catch(() => {});
      };
      try {
        signal?.throwIfAborted();
        await published?.(binaryRefOf(receipt));
        await files.protect(retire);
      } catch (error) {
        await reused?.();
        throw error;
      }
      if (reused !== null) await this.#release();
      const { body, manifest } = descriptor;
      this.#reader = new BinaryReader(
        this.#context,
        body,
        binaryRefOf(descriptor),
        reused ?? this.#release,
        manifest,
      );
      this.#release = null;
    };
    await this.#mutate(seal, signal);
    const { namespace, hash, digest, size } = this.#reader;
    return { namespace, hash, digest, size };
  }

  // A plain draft records its manifest before publication, so a crash
  // between publishing and retiring the receipt cannot let discard remove a
  // published body; a manifest-bound draft already has it
  async #freeze(receipt, signal) {
    const size = receipt.size ?? receipt.length;
    if (!binaryContains(receipt.ranges, 0, size)) {
      throw codedError('ECONFLICT', 'Binary has unconfirmed ranges');
    }
    const files = this.#files.binary;
    const physical = await files.size(this.#bodies, this.id);
    const isCreated = physical >= 0 || size > 0;
    if (physical < size && isCreated) {
      throw codedError('ECORRUPT', 'Confirmed binary bytes are missing');
    }
    if (physical !== size) {
      await files.truncate(this.#bodies, this.id, size);
    }
    const { hashed } = this.#context;
    const record = hashed.get(this.#key);
    hashed.delete(this.#key);
    const checksum = manifestChecksums.get(receipt.manifest);
    const isKnown = record?.checksum === checksum;
    const scanned = { ...receipt, size };
    const manifest = await this.#scan(scanned, isKnown ? record : null, signal);
    if (receipt.manifest !== null) return receipt;
    const ranges = size > 0 ? [[0, size]] : [];
    const frozen = { ...scanned, length: size, manifest, ranges };
    const { namespace, id } = this;
    await binaryWriteManifest(this.#files, namespace, id, manifest, signal);
    await this.#save(frozen, signal);
    return frozen;
  }

  async #scan(receipt, record, signal) {
    const source = this.#files.binary.open(this.#bodies, this.id);
    const read = ({ start, end }) => source.read(start, end - start);
    try {
      const manifest = await binaryScan(
        read,
        receipt,
        record,
        this.#budget,
        signal,
      );
      signal?.throwIfAborted();
      return manifest;
    } finally {
      await source.close?.();
    }
  }

  close() {
    this.#closing ??= this.#close();
    return this.#closing;
  }

  // A handle the lock closes fails its later calls as locked, not closed
  [BINARY_LOCK]() {
    this.#isLocked ||= this.#closing === null;
    return this.close();
  }

  async #close() {
    const reason = this.#closedError();
    for (const stop of this.#writers) stop(reason);
    const stopping = Array.from(this.#streams, (stop) => stop(reason));
    await Promise.allSettled(stopping);
    await Promise.allSettled(this.#pending);
    this.#context.handles.delete(this);
    this.#context.hashed.delete(this.#key);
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
  #remoteHandles = 0;
  #closing = null;
  #closed = new AbortController();
  #context = null;
  #keys = null;
  #owner = null;
  #unwatch = null;
  #lockClosing = [];
  #plainHandles = new WeakSet();
  #lockedNamespaces = new Set();
  #invalidated = new Set();

  constructor(files, options = {}) {
    const { chunkSize = BINARY_CHUNK } = options;
    const { maxInflightBytes = BINARY_MAX_INFLIGHT } = options;
    const { reservedHandles = BINARY_RESERVED_HANDLES } = options;
    if (!binaryIsChunkSize(chunkSize)) {
      throw new RangeError('Invalid binary chunk size');
    }
    const isInflight = Number.isSafeInteger(maxInflightBytes);
    if (!isInflight || maxInflightBytes < 1) {
      throw new RangeError('Invalid binary limits');
    }
    const isReserve =
      isNatural(reservedHandles) && reservedHandles < BINARY_MAX_HANDLES;
    if (!isReserve) throw new RangeError('Invalid binary limits');
    this.#files = binaryCipherFiles(files, options);
    this.#chunkSize = chunkSize;
    this.#remoteHandles = BINARY_MAX_HANDLES - reservedHandles;
    this.#budget = new BinaryBudget(maxInflightBytes);
    const budget = this.#budget;
    const handles = this.#handles;
    if (!binaryHashedFiles.has(files)) binaryHashedFiles.set(files, new Map());
    const hashed = binaryHashedFiles.get(files);
    if (!binaryRecoveredFiles.has(files)) {
      binaryRecoveredFiles.set(files, new Map());
    }
    const recovered = binaryRecoveredFiles.get(files);
    const context = { files: this.#files, budget, handles, hashed, recovered };
    this.#context = { ...context, owner: this };
    const access = keyAccess(options.keys);
    this.#keys = access === null ? null : options.keys;
    this.#owner = files.owner ?? null;
    this.#unwatch = access?.watch({
      lock: () => this.#onLock(),
      wipe: () => this.#files.cipher.wipe(),
      drain: () => this.#onDrain(),
      resume: () => this.#onResume(),
    });
  }

  // At lock, handles of encrypted namespaces start closing at once, so none
  // outlives its session whatever the drain waits for; the namespaces in use
  // are noted before their metadata and policies are dropped. The app's
  // policy is not asked here: only handles known plain at open stay open
  #onLock() {
    const { cipher } = this.#files;
    for (const namespace of cipher.namespaces()) {
      this.#lockedNamespaces.add(namespace);
    }
    for (const handle of this.#handles) {
      if (this.#plainHandles.has(handle)) continue;
      this.#lockClosing.push(handle[BINARY_LOCK]());
      this.#lockedNamespaces.add(handle.namespace);
    }
  }

  // Handles close first, so no writer is left when delegated I/O of their
  // namespaces is invalidated; pending bytes stay on disk
  async #onDrain() {
    const closing = this.#lockClosing;
    this.#lockClosing = [];
    await Promise.allSettled(closing);
    const namespaces = Array.from(this.#lockedNamespaces);
    this.#lockedNamespaces.clear();
    const owner = this.#owner;
    if (owner === null) return;
    for (let i = 0; i < namespaces.length; i++) {
      const namespace = namespaces[i];
      try {
        await owner.invalidate(binaryRoot(namespace));
        this.#invalidated.add(namespace);
      } catch {
        // A closed or replaced owner has no delegated I/O left to drain
      }
    }
  }

  #onResume() {
    const owner = this.#owner;
    for (const namespace of this.#invalidated) {
      try {
        owner.restore(binaryRoot(namespace));
      } catch {
        // A closed or replaced owner restores nothing
      }
    }
    this.#invalidated.clear();
  }

  // Whether the namespace's handles live in a key session: storage keys
  // transfers by the same decision
  [BINARY_PROTECTED](namespace) {
    return this.#keys !== null && this.#files.cipher.isEncrypted(namespace);
  }

  // An operation on an encrypted namespace starts when keys are unlocked,
  // and starts again if a lock ends its session. It waits holding nothing,
  // no handle slot either, cancelled by its signal or by store close; with
  // `wait: false` it fails at once with ELOCKED instead
  async #entered(namespace, options, task, isHandle) {
    this.#check();
    binaryRoot(namespace);
    const keys = this.#keys;
    const isProtected = this[BINARY_PROTECTED](namespace);
    if (!isProtected) {
      const value = await task();
      if (isHandle) this.#plainHandles.add(value);
      return value;
    }
    const isWaiting = options.wait !== false;
    const wait = combinedSignal(options.signal, this.#closed.signal);
    for (;;) {
      const session = await this.#unlocked(wait, isWaiting);
      const isCurrent = () =>
        keys.session === session && !session.signal.aborted;
      let isDone = false;
      let result = null;
      try {
        await this.#files.cipher.prepare(namespace);
        result = { value: await task() };
        isDone = isCurrent();
      } catch (error) {
        if (error?.code !== 'ELOCKED' || isCurrent()) throw error;
      }
      if (isDone) return result.value;
      if (result !== null && isHandle) await result.value.close();
      if (!isWaiting) throw binaryLocked();
    }
  }

  async #unlocked(signal, isWaiting) {
    const keys = this.#keys;
    if (isWaiting) {
      await keys.ready({ signal });
      return keys.session;
    }
    signal.throwIfAborted();
    await keyAccess(keys).confirm();
    signal.throwIfAborted();
    return keys.session;
  }

  #check() {
    if (this.#closing) throw codedError('ECLOSED', 'Binary store is closed');
  }

  async estimate() {
    this.#check();
    return this.#files.estimate();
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

  // Remote callers leave the reserved handles to the storage's own code
  #openHandle(open, isRemote = false) {
    this.#check();
    const limit = isRemote ? this.#remoteHandles : BINARY_MAX_HANDLES;
    if (this.#handles.size + this.#opening.size >= limit) {
      throw codedError('ELIMIT', 'Binary handle limit reached');
    }
    const opening = open().then(async (handle) => {
      if (!this.#closing) return handle;
      await handle.close();
      throw codedError('ECLOSED', 'Binary store is closed');
    });
    this.#opening.add(opening);
    return opening.finally(() => this.#opening.delete(opening));
  }

  async open(options = {}) {
    // A repeated attempt reopens the draft the first one may have created
    const request = { ...options, id: options.id ?? createUuid() };
    const { remote } = request;
    const open = () => this.#openHandle(() => this.#openDraft(request), remote);
    return this.#entered(request.namespace, request, open, true);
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
      throw codedError('ECONFLICT', 'Binary hash conflicts with its manifest');
    }
    const maxSize =
      (manifest?.chunkSize ?? this.#chunkSize) * BINARY_MAX_CHUNKS;
    if (size !== undefined) binaryCheckLength(size, maxSize);
    if (manifest !== null && size !== undefined && manifest.size !== size) {
      throw codedError('ECONFLICT', 'Binary size conflicts with its manifest');
    }
    const declared = manifest?.size ?? size ?? null;
    signal?.throwIfAborted();
    const retention = binaryRetentionKey(namespace, id);
    const release = await binaryHold(this.#files, retention, signal);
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
      const create = () => this.#files.protect(prepare, { signal });
      const prepared = await this.#files.lock(key, 'exclusive', create, {
        signal,
      });
      signal?.throwIfAborted();
      const draft = { namespace, id, release, ...prepared };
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
    const { recovered } = this.#context;
    const key = binaryMutationKey(namespace, id);
    const receipt = await binaryReadReceipt(this.#files, namespace, id);
    const recovery = { checked: 0, confirmed: 0, bytes: 0 };
    if (receipt === null) {
      if (existing) throw binaryMissing();
      const bodies = binaryFolder(namespace, 'bodies');
      const physical = await this.#files.binary.size(bodies, id);
      if (physical >= 0) {
        throw codedError('ECONFLICT', 'Binary body already exists');
      }
      const chunkSize = manifest?.chunkSize ?? this.#chunkSize;
      const kind = manifest?.hash ?? hash ?? 'sha256';
      if (!binaryCheckHash(kind, chunkSize)) {
        throw new RangeError('Tree hash needs a power-of-two chunk size');
      }
      const created = {
        namespace,
        body: id,
        hash: kind,
        size,
        length: 0,
        chunkSize,
        manifest,
        ranges: [],
        fragments: [],
      };
      if (manifest !== null) {
        const { cipher } = this.#files;
        if (cipher.isEncrypted(namespace)) binaryCheckSealed(manifest);
        await binaryWriteManifest(this.#files, namespace, id, manifest, signal);
      }
      await binaryWriteReceipt(this.#files, created, signal);
      recovered.set(key, Infinity);
      return { manifest, recovery, chunkSize };
    }
    const expected = receipt.manifest;
    const isSizeConflict = size !== null && receipt.size !== size;
    const isSameManifest =
      expected !== null && binarySameManifest(expected, manifest ?? expected);
    const isHashConflict = hash !== undefined && hash !== receipt.hash;
    const isManifestConflict = manifest !== null && !isSameManifest;
    if (isSizeConflict || isHashConflict || isManifestConflict) {
      throw codedError('ECONFLICT', 'Binary draft options conflict');
    }
    const { chunkSize } = receipt;
    const from = recovered.get(key) ?? 0;
    const isDue = recover && expected !== null && from < Infinity;
    if (!isDue) return { manifest: expected, recovery, chunkSize };
    const restored = await this.#recover(receipt, from, signal);
    recovered.set(key, restored.next);
    return { manifest: expected, recovery: restored.recovery, chunkSize };
  }

  // Bytes present after a crash but absent from the receipt are suspect: only
  // a matching manifest chunk hash may confirm them. A sparse body reads as
  // zeros, which confirm nothing. One call reads BINARY_RECOVER_BYTES at
  // most from chunk `from` and gives the chunk the next one goes on from
  async #recover(receipt, from, signal) {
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
    let next = Infinity;
    const chunkHash = binaryChunkHash(manifest);
    for (let index = from; index < chunks.length; index++) {
      signal?.throwIfAborted();
      const start = index * chunkSize;
      const end = Math.min(start + chunkSize, manifest.size);
      if (end > physical) break;
      if (binaryContains(ranges, start, end)) continue;
      if (bytes >= BINARY_RECOVER_BYTES) {
        next = index;
        break;
      }
      const count = end - start;
      checked++;
      bytes += count;
      const release = await this.#budget.acquire('write', count, signal);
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
    if (confirmed === 0) return { recovery, next };
    const restored = { ...receipt, length, ranges, fragments };
    await binaryWriteReceipt(files, restored, signal);
    return { recovery, next };
  }

  async #find(ref) {
    const found = await binaryReadDescriptor(this.#files, ref);
    if (found === null) return null;
    const isSize = ref.size === undefined || found.manifest.size === ref.size;
    return isSize ? found : null;
  }

  async openPreview(reference, options = {}) {
    const { namespace } = binaryPreviewReference(reference);
    const open = () => this.#openHandle(() => this.#openPreview(reference));
    return this.#entered(namespace, options, open, true);
  }

  async #openPreview(reference) {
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
      unlock = await binaryHold(this.#files, binaryMutationKey(namespace, id));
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
  }

  async openSealed(ref, options = {}) {
    const { namespace } = binaryReference(ref);
    const { remote } = options;
    const open = () => this.#openHandle(() => this.#openReader(ref), remote);
    return this.#entered(namespace, options, open, true);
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

  async has(value, options = {}) {
    this.#check();
    const ref = binaryReference(value);
    const check = () => this.#has(ref);
    return this.#entered(ref.namespace, options, check, false);
  }

  async #has(ref) {
    const found = await this.#find(ref);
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
        await writeJsonState(this.#files, folder, name, pin);
      } else {
        await this.#files.remove(folder, name);
      }
      return isPinned;
    };
    const key = binaryDescriptorKey(ref);
    const protect = () => this.#files.protect(update);
    return this.#files.lock(key, 'exclusive', protect);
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
      const pin = await readJsonState(this.#files, folder, name);
      if (pin === undefined) continue;
      const ref = binaryReference(pin);
      if (ref.namespace !== namespace || binaryIdentity(ref) !== key) {
        throw codedError('ECORRUPT', 'Invalid binary pin');
      }
      result.push(ref);
    }
    return result;
  }

  async #drop(ref) {
    this.#check();
    const found = await this.#find(binaryReference(ref));
    if (found === null) return false;
    const files = this.#files;
    const status = await binaryDropSealed(files, found);
    if (status === 'busy') throw binaryBusy();
    if (status === 'pinned') {
      throw codedError('ECONFLICT', 'Pinned binary cannot be evicted');
    }
    return status === 'removed';
  }

  async evict(ref, options = {}) {
    const { remoteAvailable } = options;
    if (typeof remoteAvailable !== 'function') {
      throw codedError(
        'EUNAVAILABLE',
        'Eviction requires an available remote copy',
      );
    }
    // The callback may wait for the network or read the storage, so it runs
    // without a lock; remove() checks the pin and the body again under it
    this.#check();
    const found = await this.#find(binaryReference(ref));
    if (found === null) return false;
    const current = binaryRefOf(found);
    const name = binaryFileName(current);
    const pins = binaryFolder(found.namespace, 'pins');
    const pin = await this.#files.read(pins, name);
    if (pin !== undefined) {
      throw codedError('ECONFLICT', 'Pinned binary cannot be evicted');
    }
    const isAvailable = await remoteAvailable(current);
    if (isAvailable !== true) {
      throw codedError(
        'EUNAVAILABLE',
        'Eviction requires an available remote copy',
      );
    }
    return this.remove(ref);
  }

  async remove(ref) {
    const drop = () => this.#drop(ref);
    return this.#files.lock('records', 'exclusive', drop);
  }

  async discard(options) {
    this.#check();
    const { namespace, id } = options;
    binaryFolder(namespace, 'bodies');
    if (!isUuid(id)) throw new TypeError('Invalid binary id');
    const key = binaryMutationKey(namespace, id);
    const remove = () => this.#removeDraft(namespace, id, () => false);
    const exclusive = (isFree) => {
      if (!isFree) return 'busy';
      const protect = () => this.#files.protect(remove);
      return this.#files.lock(key, 'exclusive', protect);
    };
    const retention = binaryRetentionKey(namespace, id);
    const status = await this.#files.tryLock(retention, exclusive);
    if (status === 'busy') throw binaryBusy();
    return status === 'removed';
  }

  // Under the draft's locks, unless `keep` holds for its receipt. The
  // receipt goes first, so a crash leaves at most a body or a manifest
  // that collection reclaims, never a receipt without its bytes. A body
  // published before its receipt was retired stays published
  async #removeDraft(namespace, id, keep) {
    const files = this.#files;
    const receipt = await binaryReadReceipt(files, namespace, id);
    if (receipt === null) return 'missing';
    if (keep(receipt)) return 'kept';
    const current =
      receipt.manifest === null
        ? null
        : await binaryReadDescriptor(files, binaryRefOf(receipt));
    await binaryRemoveReceipt(files, namespace, id);
    const key = binaryMutationKey(namespace, id);
    this.#context.hashed.delete(key);
    this.#context.recovered.delete(key);
    if (current?.body !== id) {
      await files.binary.remove(binaryFolder(namespace, 'bodies'), id);
    }
    return 'removed';
  }

  // A draft that no handle holds and nobody wrote to since `before`. Its
  // time is read again under its locks: a transfer that resumed meanwhile
  // keeps it, and one that resumes later finds no draft
  #dropStale(namespace, id, before) {
    const files = this.#files;
    const isFresh = (receipt) => receipt.time >= before;
    const remove = async () => {
      try {
        return await this.#removeDraft(namespace, id, isFresh);
      } catch (error) {
        if (error?.code === 'ECORRUPT') return 'invalid';
        throw error;
      }
    };
    const mutate = (isFree) => (isFree ? files.protect(remove) : 'busy');
    const retain = (isFree) => {
      if (!isFree) return 'busy';
      return files.tryLock(binaryMutationKey(namespace, id), mutate);
    };
    return files.tryLock(binaryRetentionKey(namespace, id), retain);
  }

  // One receipt at a time, so memory grows only with the listing
  async #sweepDrafts(namespace, before, signal) {
    const files = this.#files;
    const names = await files.list(binaryFolder(namespace, 'pending'));
    const removed = [];
    for (let i = 0; i < names.length; i++) {
      signal?.throwIfAborted();
      const id = jsonStem(names[i]);
      if (!isUuid(id)) continue;
      const time = await binaryDraftTime(files, namespace, id);
      if (time === null || time >= before) continue;
      const status = await this.#dropStale(namespace, id, before);
      if (status === 'removed') removed.push(id);
    }
    return removed;
  }

  // One mark set of identity keys from the caller, one sweep. Listing order
  // matters (bodies, receipts, descriptors): publication writes the
  // descriptor before it retires the receipt, so a live body is seen in one
  // of the later lists. Only marking and dropping unreferenced descriptors
  // must exclude record writes; orphans depend on that order alone.
  // `prepare`, when given, runs before the collection takes its locks, so
  // the caller can mark most of what it keeps while writers go on.
  // `draftsBefore` also removes drafts left since then; with an empty
  // `references` list nothing is marked and only drafts go
  async gc(namespace, mark, options = {}, prepare = null) {
    this.#check();
    if (typeof mark !== 'function') {
      throw new TypeError('Binary collection requires a reference scan');
    }
    const isOptions =
      isPlainObject(options) &&
      Object.keys(options).every((key) => BINARY_GC_OPTIONS.includes(key));
    const isDrafts = isOptions && Object.hasOwn(options, 'draftsBefore');
    if (!isOptions || (isDrafts && !isNatural(options.draftsBefore))) {
      throw new TypeError('Invalid binary collection options');
    }
    const { signal, references, draftsBefore } = options;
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
    const isSealed = selected?.size !== 0;
    if (!isSealed && !isDrafts) {
      return { removed: [], orphans: [], busy: [], invalid: [] };
    }
    if (isSealed && prepare) await prepare(namespace);
    const collect = async () => {
      signal?.throwIfAborted();
      const referenced = new Set(await mark(namespace));
      for (const key of referenced) {
        if (typeof key !== 'string' || binaryParseIdentity(key) === null) {
          throw new TypeError('Invalid binary reference mark');
        }
      }
      return this.#collect(namespace, referenced, selected, signal);
    };
    // Record writes and compaction both need the exclusive records lock.
    // Sweeps of the same namespace also need consistent removal reports.
    const sweep = async () => {
      const options = { signal };
      const result = isSealed
        ? await this.#sweep(
            namespace,
            await this.#files.lock('records', 'shared', collect, options),
            signal,
          )
        : { removed: [], orphans: [], busy: [], invalid: [] };
      if (!isDrafts) return result;
      const drafts = await this.#sweepDrafts(namespace, draftsBefore, signal);
      return { ...result, drafts };
    };
    return this.#files.lock(`binary:gc:${namespace}`, 'exclusive', sweep, {
      signal,
    });
  }

  async #collect(namespace, referenced, selected, signal) {
    const files = this.#files;
    const sweepAll = selected === null;
    const list = (name) => files.list(binaryFolder(namespace, name));
    const bodies = sweepAll
      ? await files.binary.bodies(binaryFolder(namespace, 'bodies'))
      : [];
    const receipts = sweepAll ? await list('pending') : [];
    const descriptors = sweepAll
      ? await list('sealed')
      : Array.from(selected, (key) => `${key}.json`);
    const manifests = sweepAll ? await list('manifests') : [];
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
        if (identity === null) {
          throw codedError('ECORRUPT', 'Invalid binary descriptor');
        }
        found = await binaryReadDescriptor(files, { namespace, ...identity });
      } catch {
        result.invalid.push(name);
        continue;
      }
      if (found === null) continue;
      live.add(found.body);
      if (referenced.has(key)) continue;
      const status = await binaryDropSealed(files, found);
      if (status === 'removed') {
        result.removed.push(binaryRefOf(found));
      }
      if (status === 'busy') result.busy.push(binaryRefOf(found));
    }
    return { result, bodies, live, manifests, drafts };
  }

  async #sweep(namespace, found, signal) {
    const { result, bodies, live, manifests, drafts } = found;
    const files = this.#files;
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
    const sweep = async () => {
      if (await binaryHasReceipt(files, namespace, id)) return;
      await files.remove(binaryFolder(namespace, 'manifests'), `${id}.json`);
    };
    const held = (isHeld) => isHeld && files.protect(sweep);
    return files.tryLock(binaryMutationKey(namespace, id), held);
  }

  close() {
    if (this.#closing === null) {
      this.#unwatch?.();
      this.#closed.abort(codedError('ECLOSED', 'Binary store is closed'));
    }
    this.#closing ??= Promise.resolve().then(() => this.#close());
    return this.#closing;
  }

  async #close() {
    // Previews hold a shared mutation lock that can block pending openings.
    const closing = Array.from(this.#handles, (handle) => handle.close());
    await Promise.allSettled([...this.#opening, ...closing]);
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
  BINARY_PROTECTED,
  binaryStream,
  binaryReference,
  binaryIdentity,
  binaryServed,
  isManifestRefuted,
};
