'use strict';

const { fsi } = require('./fsi-node.js');

const BINARY_VERSION = 1;
const BINARY_LEAF_BYTES = 1024 * 1024;
const BINARY_MIN_CHUNK = BINARY_LEAF_BYTES / 4;
const BINARY_MAX_CHUNK = 4 * BINARY_LEAF_BYTES;
const BINARY_MAX_CHUNKS = 16_384;
const BINARY_MAX_SIZE = BINARY_MAX_CHUNK * BINARY_MAX_CHUNKS;
const BINARY_MANIFEST_LIMIT = 2 * 1024 * 1024;
const BINARY_PENDING_LIMIT = 3 * 1024 * 1024;
const BINARY_MAX_PENDING = 256;
const BINARY_MAX_READERS = 32;
const BINARY_MAX_QUEUE = 16;
const BINARY_READ_BLOCK = 64 * 1024;
const BINARY_ID = /^[a-z0-9][a-z0-9_-]{0,127}$/;
const BINARY_PENDING_FILE = /^p-([a-z0-9][a-z0-9_-]{0,127})\.json$/;
const BINARY_DIGEST = /^[a-f0-9]{64}$/;

const binaryHash = async (bytes) =>
  new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', bytes));

const binaryHex = (bytes) =>
  Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');

const binaryPair = async (left, right) => {
  const bytes = new Uint8Array(65);
  bytes[0] = 1;
  bytes.set(left, 1);
  bytes.set(right, 33);
  return binaryHash(bytes);
};

const binarySizeValid = (size) =>
  Number.isSafeInteger(size) && size >= 0 && size <= BINARY_MAX_SIZE;

const binaryIdValid = (id) => typeof id === 'string' && BINARY_ID.test(id);

const binaryNamespaceValid = (namespace) =>
  typeof namespace === 'string' &&
  namespace.length > 0 &&
  namespace.length <= 256 &&
  namespace.isWellFormed() &&
  !namespace.includes('\0');

const binaryDigestValid = (digest) =>
  typeof digest === 'string' && BINARY_DIGEST.test(digest);

const binaryManifest = (value) => {
  if (!value || typeof value !== 'object') {
    throw new TypeError('Expected manifest');
  }
  const { version, size, chunkSize, chunks, digest } = value;
  if (
    version !== BINARY_VERSION ||
    !binarySizeValid(size) ||
    !Number.isSafeInteger(chunkSize) ||
    chunkSize < BINARY_MIN_CHUNK ||
    chunkSize > BINARY_MAX_CHUNK ||
    !Array.isArray(chunks) ||
    chunks.length > BINARY_MAX_CHUNKS ||
    chunks.length !== Math.ceil(size / chunkSize) ||
    !binaryDigestValid(digest)
  ) {
    throw new TypeError('Invalid binary manifest');
  }
  const hashes = Array.from(chunks);
  if (!hashes.every(binaryDigestValid)) {
    throw new TypeError('Invalid chunk digest');
  }
  return { version, size, chunkSize, chunks: hashes, digest };
};

const binaryReference = (value) => {
  if (!value || typeof value !== 'object') {
    throw new TypeError('Expected binary reference');
  }
  const { namespace, digest, size } = value;
  if (
    !binaryNamespaceValid(namespace) ||
    !binaryDigestValid(digest) ||
    !binarySizeValid(size)
  ) {
    throw new TypeError('Invalid binary reference');
  }
  return { namespace, digest, size };
};

const binaryInput = (bytes) => {
  if (!(bytes instanceof Uint8Array) || bytes.length > BINARY_MAX_CHUNK) {
    throw new TypeError('Expected a bounded binary buffer');
  }
  return new Uint8Array(bytes);
};

const binaryRange = (size, options) => {
  const { offset = 0, length = size - offset, signal } = options;
  if (
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    !Number.isSafeInteger(length) ||
    length < 0 ||
    offset > size ||
    length > size - offset
  ) {
    throw new RangeError('Invalid binary range');
  }
  signal?.throwIfAborted();
  return { offset, length, signal };
};

const binaryChunkLength = (manifest, index) =>
  Math.min(manifest.chunkSize, manifest.size - index * manifest.chunkSize);

const binaryPieces = async function* (dir, name, size, chunkSize, signal) {
  let remaining = size;
  let piece = new Uint8Array(Math.min(remaining, chunkSize));
  let written = 0;
  for await (const bytes of fsi.readBinary(dir, name, {
    length: size,
    signal,
  })) {
    let offset = 0;
    while (offset < bytes.length) {
      const count = Math.min(bytes.length - offset, piece.length - written);
      piece.set(bytes.subarray(offset, offset + count), written);
      offset += count;
      written += count;
      if (written !== piece.length) continue;
      yield piece;
      remaining -= written;
      piece = new Uint8Array(Math.min(remaining, chunkSize));
      written = 0;
    }
  }
  if (remaining !== 0) throw new Error('Unexpected end of binary file');
};

// RFC 9162 tree hashing uses fixed 1 MiB leaves for all transfer geometries.
const binaryFingerprint = async (
  dir,
  name,
  size,
  signal,
  withManifest = false,
) => {
  let chunkSize = BINARY_LEAF_BYTES;
  if (withManifest) {
    while (size > chunkSize * BINARY_MAX_CHUNKS) chunkSize *= 2;
  }
  const leaf = new Uint8Array(1 + BINARY_LEAF_BYTES);
  const levels = [];
  const chunks = [];
  for await (const piece of binaryPieces(dir, name, size, chunkSize, signal)) {
    if (withManifest) chunks.push(binaryHex(await binaryHash(piece)));
    for (let offset = 0; offset < piece.length; offset += BINARY_LEAF_BYTES) {
      signal?.throwIfAborted();
      const block = piece.subarray(offset, offset + BINARY_LEAF_BYTES);
      leaf.set(block, 1);
      let hash = await binaryHash(leaf.subarray(0, block.length + 1));
      let level = 0;
      while (levels[level]) {
        hash = await binaryPair(levels[level], hash);
        levels[level++] = null;
      }
      levels[level] = hash;
    }
  }
  let root = null;
  for (const left of levels) {
    if (left) root = root ? await binaryPair(left, root) : left;
  }
  root ??= await binaryHash(new Uint8Array());
  const digest = binaryHex(root);
  return { version: BINARY_VERSION, size, chunkSize, chunks, digest };
};

const binaryReadPiece = async (dir, name, offset, length, signal) => {
  const piece = new Uint8Array(length);
  let written = 0;
  for await (const bytes of fsi.readBinary(dir, name, {
    offset,
    length,
    signal,
  })) {
    piece.set(bytes, written);
    written += bytes.length;
  }
  if (written !== length) throw new Error('Unexpected end of binary range');
  return piece;
};

const binaryReadJson = async (dir, name, limit) => {
  const raw = await fsi.readDurable(dir, name, limit);
  if (raw === null || raw === '') return null;
  const value = JSON.parse(raw);
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Invalid binary metadata');
  }
  return value;
};

const binaryProgress = (state) => ({
  id: state.id,
  namespace: state.namespace,
  size: state.size,
  manifest: state.seal ?? state.manifest,
  received: state.received,
  sealed: state.seal !== null,
});

class BinaryFiles {
  #path;
  #pending;
  #recovery;
  #ready;
  #closing = null;
  #queue = Promise.resolve();
  #queued = 0;
  #pins = new Map();
  #iterators = new Set();
  #readAbort = new AbortController();

  constructor(path, { ready } = {}) {
    if (typeof path !== 'string' || path.length === 0) {
      throw new TypeError('Expected storage path');
    }
    if (ready !== undefined && typeof ready !== 'function') {
      throw new TypeError('Invalid binary storage readiness callback');
    }
    this.#path = path;
    this.#pending = `${path}/pending`;
    this.#recovery = `${path}/recovery`;
    this.#ready = ready;
  }

  #run(operation) {
    if (this.#closing) {
      return Promise.reject(new Error('Binary storage is closed'));
    }
    if (this.#queued >= BINARY_MAX_QUEUE) {
      return Promise.reject(new Error('Binary queue is full'));
    }
    this.#queued++;
    const result = this.#queue
      .then(async () => {
        await this.#ready?.();
        return operation();
      })
      .finally(() => this.#queued--);
    this.#queue = result.catch(() => {});
    return result;
  }

  close() {
    this.#closing ??= this.#drain();
    return this.#closing;
  }

  async #drain() {
    this.#readAbort.abort(new Error('Binary storage is closed'));
    await this.#queue;
    await Promise.allSettled(
      [...this.#iterators].map((iterator) => iterator.return()),
    );
  }

  static #metaName(id) {
    if (!binaryIdValid(id)) throw new TypeError('Invalid binary transfer ID');
    return `p-${id}.json`;
  }

  static #partName(id) {
    return `p-${id}.part`;
  }

  static #patchName(id) {
    return `p-${id}.patch`;
  }

  async #readState(id) {
    const name = BinaryFiles.#metaName(id);
    const state = await binaryReadJson(
      this.#pending,
      name,
      BINARY_PENDING_LIMIT,
    );
    if (state === null) return null;
    if (
      state.version !== BINARY_VERSION ||
      state.id !== id ||
      !binaryNamespaceValid(state.namespace) ||
      !binarySizeValid(state.size) ||
      !Array.isArray(state.received) ||
      state.received.length > BINARY_MAX_CHUNKS
    ) {
      throw new Error('Invalid pending binary metadata');
    }
    if (state.manifest !== null) {
      state.manifest = binaryManifest(state.manifest);
    }
    if (state.seal !== null) state.seal = binaryManifest(state.seal);
    const count = state.manifest?.chunks.length ?? 0;
    let previous = -1;
    for (const index of state.received) {
      if (!Number.isSafeInteger(index) || index <= previous || index >= count) {
        throw new Error('Invalid pending binary progress');
      }
      previous = index;
    }
    if (
      (state.manifest && state.manifest.size !== state.size) ||
      (state.seal && state.seal.size !== state.size) ||
      (state.seal &&
        state.manifest &&
        (state.seal.digest !== state.manifest.digest ||
          state.received.length !== count))
    ) {
      throw new Error('Inconsistent pending binary metadata');
    }
    if (state.patch !== undefined) {
      const { offset, length, digest } = state.patch ?? {};
      if (
        state.manifest ||
        state.seal ||
        !binarySizeValid(offset) ||
        !Number.isSafeInteger(length) ||
        length < 1 ||
        length > BINARY_MAX_CHUNK ||
        length > state.size - offset ||
        !binaryDigestValid(digest)
      ) {
        throw new Error('Invalid recording repair intent');
      }
    }
    return state;
  }

  async #requireState(id) {
    const state = await this.#readState(id);
    if (!state) throw new Error('Binary transfer does not exist');
    await this.#finishPatch(state);
    return state;
  }

  async #writeState(state) {
    const name = BinaryFiles.#metaName(state.id);
    await fsi.writeDurable(this.#pending, name, JSON.stringify(state));
  }

  static async #writeFile(dir, name, operation, options) {
    const file = await fsi.openBinary(dir, name, options);
    try {
      await operation(file);
      await file.flush();
    } finally {
      await file.close();
    }
  }

  #writePart(id, operation) {
    return BinaryFiles.#writeFile(
      this.#pending,
      BinaryFiles.#partName(id),
      operation,
    );
  }

  #partSize(id) {
    return fsi.binarySize(this.#pending, BinaryFiles.#partName(id));
  }

  async #prepareRecording(state) {
    const actual = await this.#partSize(state.id);
    if ((actual ?? 0) < state.size) {
      throw new Error('Pending recording lost committed bytes');
    }
    if (actual === state.size) return;
    await this.#writePart(state.id, (file) => file.truncate(state.size));
  }

  async #finishPatch(state) {
    if (!state.patch) return;
    const { id, size } = state;
    const { offset, length, digest } = state.patch;
    const name = BinaryFiles.#patchName(id);
    const partSize = await this.#partSize(id);
    const patchSize =
      partSize === size ? await fsi.binarySize(this.#recovery, name) : null;
    if (patchSize !== length) {
      throw new Error('Recording repair data is incomplete');
    }
    const bytes = await binaryReadPiece(this.#recovery, name, 0, length);
    if (binaryHex(await binaryHash(bytes)) !== digest) {
      throw new Error('Recording repair data failed verification');
    }
    await this.#writePart(id, (file) => file.write(bytes, offset));
    delete state.patch;
    await this.#writeState(state);
    await fsi.removeDurable(this.#recovery, name).catch(() => {});
  }

  begin({ id, namespace, manifest = null }) {
    if (!binaryIdValid(id) || !binaryNamespaceValid(namespace)) {
      throw new TypeError('Invalid binary transfer identity');
    }
    const source = manifest === null ? null : binaryManifest(manifest);
    return this.#run(async () => {
      const current = await this.#readState(id);
      if (current) {
        if (
          current.namespace !== namespace ||
          JSON.stringify(current.manifest) !== JSON.stringify(source)
        ) {
          throw new Error('Binary transfer ID already in use');
        }
        await this.#finishPatch(current);
        if (current.seal) await this.#finishSeal(current);
        return binaryProgress(current);
      }
      let pending = 0;
      for await (const name of fsi.entries(this.#pending)) {
        if (BINARY_PENDING_FILE.test(name)) pending++;
        if (pending >= BINARY_MAX_PENDING) {
          throw new Error('Binary transfer limit reached');
        }
      }
      const state = {
        version: BINARY_VERSION,
        id,
        namespace,
        size: source?.size ?? 0,
        manifest: source,
        received: [],
        seal: null,
      };
      await this.#writeState(state);
      return binaryProgress(state);
    });
  }

  append(id, value, { offset } = {}) {
    const bytes = binaryInput(value);
    if (offset !== undefined && !binarySizeValid(offset)) {
      throw new RangeError('Invalid recording offset');
    }
    return this.#run(async () => {
      const state = await this.#requireState(id);
      if (state.manifest || state.seal) {
        throw new Error('Binary transfer is not a recording');
      }
      const position = offset ?? state.size;
      if (position > state.size) {
        throw new RangeError('Recording append has a gap');
      }
      if (bytes.length === 0) return state.size;
      if (position < state.size) {
        if (bytes.length > state.size - position) {
          throw new Error('Recording append overlaps committed bytes');
        }
        const name = BinaryFiles.#partName(id);
        const previous = await binaryReadPiece(
          this.#pending,
          name,
          position,
          bytes.length,
        );
        if (previous.some((byte, index) => byte !== bytes[index])) {
          throw new Error('Recording append conflicts with committed bytes');
        }
        return state.size;
      }
      const size = state.size + bytes.length;
      if (size > BINARY_MAX_SIZE) {
        throw new RangeError('Binary file exceeds size limit');
      }
      const actual = await this.#partSize(id);
      if ((actual ?? 0) < state.size) {
        throw new Error('Pending recording lost committed bytes');
      }
      await this.#writePart(id, async (file) => {
        if (actual > state.size) await file.truncate(state.size);
        await file.write(bytes, state.size);
      });
      state.size = size;
      await this.#writeState(state);
      return state.size;
    });
  }

  patch(id, offset, value, { signal } = {}) {
    const bytes = binaryInput(value);
    if (!binarySizeValid(offset)) throw new RangeError('Invalid repair offset');
    return this.#run(async () => {
      signal?.throwIfAborted();
      const state = await this.#requireState(id);
      if (state.manifest || state.seal) {
        throw new Error('Binary transfer is not a recording');
      }
      const length = bytes.length;
      if (length > state.size - offset) {
        throw new RangeError('Repair exceeds committed recording bytes');
      }
      if (length === 0) return state.size;
      if (this.#pins.has(`pending/${id}`)) {
        throw new Error('Pending binary file is being read');
      }
      await this.#prepareRecording(state);
      const digest = binaryHex(await binaryHash(bytes));
      const name = BinaryFiles.#patchName(id);
      await BinaryFiles.#writeFile(
        this.#recovery,
        name,
        (file) => file.write(bytes, 0),
        { truncate: true },
      );
      if (signal?.aborted) {
        await fsi.removeDurable(this.#recovery, name).catch(() => {});
      }
      signal?.throwIfAborted();
      state.patch = { offset, length, digest };
      await this.#writeState(state);
      await this.#finishPatch(state);
      return state.size;
    });
  }

  writeChunk(id, index, value) {
    const bytes = binaryInput(value);
    return this.#run(async () => {
      const state = await this.#requireState(id);
      const { manifest } = state;
      if (!manifest || state.seal) {
        throw new Error('Binary transfer is not writable');
      }
      if (
        !Number.isSafeInteger(index) ||
        index < 0 ||
        index >= manifest.chunks.length
      ) {
        throw new RangeError('Invalid binary chunk index');
      }
      const length = binaryChunkLength(manifest, index);
      if (
        bytes.length !== length ||
        binaryHex(await binaryHash(bytes)) !== manifest.chunks[index]
      ) {
        throw new Error('Invalid binary chunk bytes');
      }
      const offset = index * manifest.chunkSize;
      const marked = state.received.includes(index);
      if (marked) {
        const size = await this.#partSize(id);
        if (await this.#matchesChunk(state, index, size)) {
          return state.received.length;
        }
      }
      await this.#writePart(id, (file) => file.write(bytes, offset));
      if (!marked) {
        state.received.push(index);
        state.received.sort((a, b) => a - b);
        await this.#writeState(state);
      }
      return state.received.length;
    });
  }

  async #matchesChunk(state, index, size, signal) {
    const { manifest } = state;
    const offset = index * manifest.chunkSize;
    const length = binaryChunkLength(manifest, index);
    if (size === null || offset + length > size) return false;
    const name = BinaryFiles.#partName(state.id);
    const bytes = await binaryReadPiece(
      this.#pending,
      name,
      offset,
      length,
      signal,
    );
    return binaryHex(await binaryHash(bytes)) === manifest.chunks[index];
  }

  resume(id, { signal } = {}) {
    return this.#run(async () => {
      signal?.throwIfAborted();
      const state = await this.#readState(id);
      if (!state) return null;
      await this.#finishPatch(state);
      if (state.seal) {
        await this.#finishSeal(state, signal);
      } else if (!state.manifest) {
        await this.#prepareRecording(state);
      } else {
        const size = await this.#partSize(id);
        const received = [];
        for (const index of state.received) {
          signal?.throwIfAborted();
          if (await this.#matchesChunk(state, index, size, signal)) {
            received.push(index);
          }
        }
        if (received.length !== state.received.length) {
          state.received = received;
          await this.#writeState(state);
        }
      }
      return binaryProgress(state);
    });
  }

  async #location(reference) {
    const { namespace, digest } = reference;
    const scope = binaryHex(
      await binaryHash(new TextEncoder().encode(namespace)),
    );
    const shard = `${digest.slice(0, 2)}/${digest.slice(2, 4)}`;
    const dir = `${this.#path}/blobs/${scope}/${shard}`;
    return { dir, name: `${digest}.bin`, metadata: `${digest}.json` };
  }

  static async #verifyFile(location, reference, signal, manifest = null) {
    const { dir, name } = location;
    const size = await fsi.binarySize(dir, name);
    if (size !== reference.size) {
      throw new Error('Binary file has an unexpected size');
    }
    const result = await binaryFingerprint(
      dir,
      name,
      reference.size,
      signal,
      manifest !== null,
    );
    if (result.digest !== reference.digest) {
      throw new Error('Binary file failed verification');
    }
    if (
      manifest &&
      (manifest.chunkSize !== result.chunkSize ||
        result.chunks.some(
          (digest, index) => digest !== manifest.chunks[index],
        ))
    ) {
      throw new Error('Binary manifest failed verification');
    }
  }

  async #finishSeal(state, signal, verified = false) {
    const { id, namespace, seal: manifest } = state;
    const reference = {
      namespace,
      digest: manifest.digest,
      size: manifest.size,
    };
    const location = await this.#location(reference);
    const { dir, name, metadata } = location;
    const part = BinaryFiles.#partName(id);
    let present = await fsi.binarySize(dir, name);
    const incompleteCopy = present === 0 && reference.size > 0;
    const partSize = incompleteCopy ? await this.#partSize(id) : null;
    if (incompleteCopy && partSize === reference.size) {
      // An interrupted OPFS copy may have created an empty destination entry.
      if (!verified) {
        await BinaryFiles.#verifyFile(
          { dir: this.#pending, name: part },
          reference,
          signal,
          manifest,
        );
      }
      await fsi.removeDurable(dir, name);
      present = null;
      verified = true;
    }
    if (present !== null) {
      await BinaryFiles.#verifyFile(
        location,
        reference,
        signal,
        verified ? null : manifest,
      );
    } else {
      if (!verified) {
        await BinaryFiles.#verifyFile(
          { dir: this.#pending, name: part },
          reference,
          signal,
          manifest,
        );
      }
      const retained = await fsi.sealBinary(this.#pending, part, dir, name, {
        signal,
      });
      if (retained) {
        try {
          await BinaryFiles.#verifyFile(location, reference, signal);
        } catch (error) {
          await fsi.removeDurable(dir, name).catch(() => {});
          throw error;
        }
      }
    }
    await fsi.writeDurable(dir, metadata, JSON.stringify(manifest));
    return { ...reference, manifest };
  }

  seal(id, { signal } = {}) {
    return this.#run(async () => {
      signal?.throwIfAborted();
      const state = await this.#requireState(id);
      if (this.#pins.has(`pending/${id}`)) {
        throw new Error('Pending binary file is being read');
      }
      if (state.seal) return this.#finishSeal(state, signal);
      if (!state.manifest || state.size === 0) {
        await this.#prepareRecording(state);
      } else {
        const allReceived =
          state.received.length === state.manifest.chunks.length;
        const size = allReceived ? await this.#partSize(id) : null;
        if (size !== state.size) {
          throw new Error('Binary transfer is incomplete');
        }
      }
      const part = BinaryFiles.#partName(id);
      const manifest = await binaryFingerprint(
        this.#pending,
        part,
        state.size,
        signal,
        true,
      );
      if (state.manifest && manifest.digest !== state.manifest.digest) {
        throw new Error('Binary transfer failed whole-file verification');
      }
      state.seal = manifest;
      await this.#writeState(state);
      return this.#finishSeal(state, signal, true);
    });
  }

  async #removePending(id) {
    const meta = BinaryFiles.#metaName(id);
    await fsi.removeDurable(this.#pending, BinaryFiles.#partName(id));
    await fsi.removeDurable(this.#recovery, BinaryFiles.#patchName(id));
    await fsi.removeDurable(this.#pending, meta);
  }

  complete(id) {
    return this.#run(async () => {
      const state = await this.#readState(id);
      if (!state) return true;
      if (!state.seal) throw new Error('Binary transfer has not been sealed');
      const reference = {
        namespace: state.namespace,
        digest: state.seal.digest,
        size: state.size,
      };
      const { dir, name, metadata } = await this.#location(reference);
      const size = await fsi.binarySize(dir, name);
      if (size !== reference.size) {
        throw new Error('Sealed binary file is missing');
      }
      const manifest = binaryManifest(
        await binaryReadJson(dir, metadata, BINARY_MANIFEST_LIMIT),
      );
      if (
        manifest.size !== reference.size ||
        manifest.digest !== reference.digest
      ) {
        throw new Error('Sealed binary manifest does not match its reference');
      }
      return this.#removePending(id).then(
        () => true,
        () => false,
      );
    });
  }

  abort(id) {
    return this.#run(async () => {
      if (this.#pins.has(`pending/${id}`)) {
        throw new Error('Pending binary file is being read');
      }
      await this.#removePending(id);
    });
  }

  #pin(key, iterator, signal) {
    signal.throwIfAborted();
    if (this.#iterators.size >= BINARY_MAX_READERS) {
      throw new Error('Binary reader limit reached');
    }
    this.#pins.set(key, (this.#pins.get(key) ?? 0) + 1);
    this.#iterators.add(iterator);
    const cancel = () => iterator.return().catch(() => {});
    signal.addEventListener('abort', cancel, { once: true });
    return () => {
      signal.removeEventListener('abort', cancel);
      this.#iterators.delete(iterator);
      const remaining = this.#pins.get(key) - 1;
      if (remaining === 0) this.#pins.delete(key);
      else this.#pins.set(key, remaining);
    };
  }

  manifest(value) {
    const reference = binaryReference(value);
    return this.#run(async () => {
      const { dir, name, metadata } = await this.#location(reference);
      const size = await fsi.binarySize(dir, name);
      if (size !== reference.size) {
        throw new Error('Sealed binary file is missing');
      }
      const manifest = binaryManifest(
        await binaryReadJson(dir, metadata, BINARY_MANIFEST_LIMIT),
      );
      if (
        manifest.size !== reference.size ||
        manifest.digest !== reference.digest
      ) {
        throw new Error('Sealed binary manifest does not match its reference');
      }
      return manifest;
    });
  }

  #readOptions(options) {
    const closing = this.#readAbort.signal;
    const signal =
      options.signal === undefined
        ? closing
        : AbortSignal.any([closing, options.signal]);
    return { ...options, signal };
  }

  read(value, options = {}) {
    const iterator = this.#read(value, options, () => iterator);
    return iterator;
  }

  async *#read(value, options, iterator) {
    const reference = binaryReference(value);
    const range = binaryRange(reference.size, this.#readOptions(options));
    const location = await this.#location(reference);
    const { dir, name } = location;
    const unpin = await this.#run(async () => {
      const size = await fsi.binarySize(dir, name);
      if (size !== reference.size) {
        throw new Error('Sealed binary file is missing');
      }
      return this.#pin(`${dir}/${name}`, iterator(), range.signal);
    });
    try {
      yield* fsi.readBinary(dir, name, range);
    } finally {
      unpin();
    }
  }

  readPending(id, options = {}) {
    const iterator = this.#readPending(id, options, () => iterator);
    return iterator;
  }

  async *#readPending(id, options, iterator) {
    const { state, range, unpin } = await this.#run(async () => {
      const state = await this.#requireState(id);
      if (state.seal) throw new Error('Pending binary file is sealed');
      const range = binaryRange(state.size, this.#readOptions(options));
      return {
        state,
        range,
        unpin: this.#pin(`pending/${id}`, iterator(), range.signal),
      };
    });
    try {
      const { manifest } = state;
      const { offset, length, signal } = range;
      const name = BinaryFiles.#partName(id);
      const end = offset + length;
      if (!manifest) {
        for (let position = offset; position < end;) {
          const count = Math.min(BINARY_READ_BLOCK, end - position);
          const bytes = await this.#run(() =>
            binaryReadPiece(this.#pending, name, position, count, signal),
          );
          yield bytes;
          position += count;
        }
        return;
      }
      if (length === 0) return;
      const received = new Set(state.received);
      const first = Math.floor(offset / manifest.chunkSize);
      const last = Math.floor((end - 1) / manifest.chunkSize);
      for (let index = first; index <= last; index++) {
        if (!received.has(index)) {
          throw new Error('Pending binary range is not available');
        }
      }
      for (let index = first; index <= last; index++) {
        const start = index * manifest.chunkSize;
        const count = binaryChunkLength(manifest, index);
        const bytes = await this.#run(async () => {
          const piece = await binaryReadPiece(
            this.#pending,
            name,
            start,
            count,
            signal,
          );
          if (binaryHex(await binaryHash(piece)) !== manifest.chunks[index]) {
            throw new Error('Pending binary range failed verification');
          }
          return piece;
        });
        yield bytes.subarray(
          Math.max(0, offset - start),
          Math.min(count, end - start),
        );
      }
    } finally {
      unpin();
    }
  }

  evict(value) {
    const reference = binaryReference(value);
    return this.#run(async () => {
      const { dir, name, metadata } = await this.#location(reference);
      if (this.#pins.has(`${dir}/${name}`)) return false;
      for await (const file of fsi.entries(this.#pending)) {
        const match = BINARY_PENDING_FILE.exec(file);
        if (!match) continue;
        const state = await this.#readState(match[1]);
        if (
          state?.namespace === reference.namespace &&
          state.seal?.digest === reference.digest
        ) {
          return false;
        }
      }
      await fsi.removeDurable(dir, name);
      await fsi.removeDurable(dir, metadata);
      return true;
    });
  }
}

module.exports = { BinaryFiles };
