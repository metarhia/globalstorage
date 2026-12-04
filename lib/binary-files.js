'use strict';

const { fsi } = require('./fsi-node.js');
const { yieldWorker } = require('./fsi-common.js');
const { createHash } = require('./sha256-node.js');

const BINARY_VERSION = 1;
const BINARY_DEFAULT_CHUNK = 1024 * 1024;
const BINARY_MIN_CHUNK = BINARY_DEFAULT_CHUNK / 4;
const BINARY_MAX_CHUNK = BINARY_DEFAULT_CHUNK * 4;
const BINARY_MAX_CHUNKS = 16_384;
const BINARY_MAX_SIZE = BINARY_MAX_CHUNK * BINARY_MAX_CHUNKS;
const BINARY_METADATA_LIMIT = 3 * 1024 * 1024;
const BINARY_MAX_PENDING = 256;
const BINARY_MAX_READERS = 32;
const BINARY_MAX_QUEUE = 32;
const BINARY_MAX_QUEUED_BYTES = 64 * 1024 * 1024;
const BINARY_READ_BLOCK = 64 * 1024;
const BINARY_ID = /^[a-z0-9][a-z0-9_-]{0,127}$/;
const BINARY_PENDING = /^p-([a-z0-9][a-z0-9_-]{0,127})\.json$/;
const BINARY_DIGEST = /^[a-f0-9]{64}$/;
const BINARY_SHARD = /^[a-f0-9]{2}$/;
const BINARY_BLOB = /^([a-f0-9]{64})\.(?:bin|json)$/;
const BINARY_UNRECOVERED = Symbol('unrecovered');
const binaryEncoder = new TextEncoder();

const binaryHash = (bytes) => createHash('sha256').update(bytes).digest('hex');

const binarySizeValid = (size) =>
  Number.isSafeInteger(size) && size >= 0 && size <= BINARY_MAX_SIZE;

const binaryDigestValid = (digest) =>
  typeof digest === 'string' && BINARY_DIGEST.test(digest);

const binaryNamespaceValid = (namespace) =>
  typeof namespace === 'string' &&
  namespace.length > 0 &&
  namespace.length <= 256 &&
  namespace.isWellFormed() &&
  !namespace.includes('\0');

const binaryChunkSizeValid = (size) =>
  Number.isSafeInteger(size) &&
  size >= BINARY_MIN_CHUNK &&
  size <= BINARY_MAX_CHUNK;

const binaryManifest = (value) => {
  const { version, size, chunkSize, chunks, digest } = value ?? {};
  if (
    version !== BINARY_VERSION ||
    !binarySizeValid(size) ||
    !binaryChunkSizeValid(chunkSize) ||
    !Array.isArray(chunks) ||
    chunks.length > BINARY_MAX_CHUNKS ||
    chunks.length !== Math.ceil(size / chunkSize) ||
    !binaryDigestValid(digest)
  ) {
    throw new TypeError('Invalid binary manifest');
  }
  const hashes = Array.from(chunks);
  if (!hashes.every(binaryDigestValid)) {
    throw new TypeError('Invalid binary chunk digest');
  }
  return { version, size, chunkSize, chunks: hashes, digest };
};

const binaryReference = (value) => {
  const { namespace, digest, size } = value ?? {};
  if (
    !binaryNamespaceValid(namespace) ||
    !binaryDigestValid(digest) ||
    !binarySizeValid(size)
  ) {
    throw new TypeError('Invalid binary reference');
  }
  return { namespace, digest, size };
};

const binarySameManifest = (left, right) =>
  left === right ||
  (left !== null &&
    right !== null &&
    left.size === right.size &&
    left.digest === right.digest &&
    left.chunkSize === right.chunkSize &&
    left.chunks.every((digest, index) => digest === right.chunks[index]));

const binarySameReference = (left, right) =>
  left?.namespace === right.namespace &&
  left.digest === right.digest &&
  left.size === right.size;

const binaryReadJson = async (dir, name) => {
  const raw = await fsi.readDurable(dir, name, BINARY_METADATA_LIMIT);
  if (raw === null || raw === '') return null;
  const value = JSON.parse(raw);
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Invalid binary metadata');
  }
  return value;
};

const binarySealedManifest = async ({ dir, meta }, reference) => {
  const value = await binaryReadJson(dir, meta);
  if (!value) return null;
  const manifest = binaryManifest(value);
  if (!binarySameReference(value, reference)) {
    throw new Error('Sealed binary manifest does not match its reference');
  }
  return manifest;
};

const binaryReadRange = (
  size,
  { offset = 0, length = size - offset, signal },
) => {
  if (
    !binarySizeValid(offset) ||
    !binarySizeValid(length) ||
    offset > size ||
    length > size - offset
  ) {
    throw new RangeError('Binary read range exceeds the file');
  }
  return { offset, length, signal };
};

const binaryCovers = (ranges, start, end) =>
  start === end || ranges.some(([from, to]) => from <= start && to >= end);

const binaryAddRange = (ranges, start, end) => {
  const merged = [];
  for (const range of ranges) {
    const [from, to] = range;
    if (to < start) {
      merged.push(range);
    } else if (end < from) {
      merged.push([start, end], range);
      start = Infinity;
      end = Infinity;
    } else {
      start = Math.min(start, from);
      end = Math.max(end, to);
    }
  }
  if (start < end) merged.push([start, end]);
  return merged;
};

const binaryRemoveRange = (ranges, start, end) => {
  const result = [];
  for (const range of ranges) {
    const [from, to] = range;
    if (to <= start || from >= end) {
      result.push(range);
    } else {
      if (from < start) result.push([from, start]);
      if (to > end) result.push([end, to]);
    }
  }
  return result;
};

const binaryChunkLength = ({ size, chunkSize }, index) =>
  Math.min(chunkSize, size - index * chunkSize);

const binaryChunkRange = (manifest, index) => ({
  offset: index * manifest.chunkSize,
  length: binaryChunkLength(manifest, index),
});

const binaryReceived = ({ manifest, ranges }) => {
  if (!manifest) return [];
  const { size, chunkSize } = manifest;
  const indices = [];
  for (const [start, end] of ranges) {
    const last = end === size ? Math.ceil(end / chunkSize) : end / chunkSize;
    for (let index = start / chunkSize; index < last; index++) {
      indices.push(index);
    }
  }
  return indices;
};

const binaryProgress = (state) => ({
  id: state.id,
  namespace: state.namespace,
  size: state.size,
  manifest: structuredClone(state.seal ?? state.manifest),
  received: binaryReceived(state),
  ranges: state.ranges.map((range) => [...range]),
  sealed: state.seal !== null,
});

const binaryBlocks = async function* (file, { offset = 0, length, signal }) {
  signal?.throwIfAborted();
  const end = offset + length;
  let nextYield = offset + BINARY_MAX_CHUNK;
  while (offset < end) {
    signal?.throwIfAborted();
    const bytes = await file.read(
      offset,
      Math.min(BINARY_READ_BLOCK, end - offset),
    );
    signal?.throwIfAborted();
    yield bytes;
    offset += bytes.length;
    if (globalThis.WorkerGlobalScope && offset >= nextYield && offset < end) {
      await yieldWorker();
      nextYield = offset + BINARY_MAX_CHUNK;
    }
  }
};

const binaryRangeHash = async (file, range) => {
  const hash = createHash('sha256');
  for await (const bytes of binaryBlocks(file, range)) {
    hash.update(bytes);
  }
  return hash.digest('hex');
};

const binaryVerify = async (file, { size, digest }, signal) => {
  const actual = await file?.size();
  if (actual !== size) throw new Error('Sealed binary file is truncated');
  const hash = await binaryRangeHash(file, { length: size, signal });
  if (hash !== digest) {
    throw new Error('Sealed binary file failed verification');
  }
};

const binaryVerifyAt = async ({ dir, name }, reference, signal, opened) => {
  let file = opened;
  if (!file) file = await fsi.openBinary(dir, name, { create: false });
  if (!file) return false;
  try {
    await binaryVerify(file, reference, signal);
    return true;
  } finally {
    if (!opened) await file.close();
  }
};

const binaryFingerprint = async (file, size, chunkSize, signal) => {
  const whole = createHash('sha256');
  let chunk = createHash('sha256');
  let remaining = chunkSize;
  const chunks = [];
  for await (const bytes of binaryBlocks(file, { length: size, signal })) {
    whole.update(bytes);
    for (let offset = 0; offset < bytes.length;) {
      const length = Math.min(remaining, bytes.length - offset);
      chunk.update(bytes.subarray(offset, offset + length));
      offset += length;
      remaining -= length;
      if (remaining !== 0) continue;
      chunks.push(chunk.digest('hex'));
      chunk = createHash('sha256');
      remaining = chunkSize;
    }
  }
  if (remaining !== chunkSize) chunks.push(chunk.digest('hex'));
  signal?.throwIfAborted();
  return {
    version: BINARY_VERSION,
    size,
    chunkSize,
    chunks,
    digest: whole.digest('hex'),
  };
};

class BinaryFiles {
  #blobs;
  #pending;
  #ready;
  #initializing = null;
  #closing = null;
  #stopping = new AbortController();
  #entries = new Map();
  #intents = new Map();
  #streams = new Map();
  #collections = new Set();
  #queuedBytes = 0;
  #maxFileSize;
  #chunkSize;

  constructor(path, options = {}) {
    const {
      ready,
      maxFileSize = BINARY_MAX_SIZE,
      chunkSize = BINARY_DEFAULT_CHUNK,
    } = options;
    if (typeof path !== 'string' || path.length === 0) {
      throw new TypeError('Expected binary storage path');
    }
    if (!binarySizeValid(maxFileSize) || !binaryChunkSizeValid(chunkSize)) {
      throw new RangeError('Invalid binary storage limits');
    }
    this.#blobs = `${path}/blobs`;
    this.#pending = `${path}/pending`;
    this.#ready = ready;
    this.#maxFileSize = maxFileSize;
    this.#chunkSize = chunkSize;
  }

  async #openStorage() {
    this.#stopping.signal.throwIfAborted();
    this.#initializing ??= this.#loadIntents();
    await this.#initializing;
    this.#stopping.signal.throwIfAborted();
  }

  async #loadIntents() {
    await this.#ready?.();
    for await (const name of fsi.entries(this.#pending)) {
      const match = BINARY_PENDING.exec(name);
      if (!match) continue;
      const state = await this.#loadState(match[1]);
      if (!state) continue;
      const { seal, namespace } = state;
      const key = seal
        ? this.#location({ namespace, digest: seal.digest }).key
        : BINARY_UNRECOVERED;
      this.#intents.set(state.id, key);
    }
  }

  #entry(key) {
    let entry = this.#entries.get(key);
    if (!entry) {
      entry = {
        key,
        tail: Promise.resolve(),
        queued: 0,
        users: 0,
        readers: 0,
        pins: 0,
        generation: 0,
        state: undefined,
        file: null,
        finished: false,
      };
      this.#entries.set(key, entry);
    }
    return entry;
  }

  #run(entry, operation, cleanup = false) {
    if (!cleanup && entry.queued >= BINARY_MAX_QUEUE) {
      return Promise.reject(new Error('Binary file queue is full'));
    }
    entry.queued++;
    const result = entry.tail.then(operation).finally(() => {
      entry.queued--;
      this.#forget(entry);
    });
    entry.tail = result.catch(() => {});
    return result;
  }

  #forget(entry) {
    if (
      entry.queued === 0 &&
      entry.users === 0 &&
      entry.readers === 0 &&
      entry.pins === 0 &&
      !entry.file &&
      this.#entries.get(entry.key) === entry
    ) {
      this.#entries.delete(entry.key);
    }
  }

  close() {
    this.#closing ??= this.#drain();
    return this.#closing;
  }

  async #drain() {
    this.#stopping.abort(new Error('Binary storage is closed'));
    await Promise.allSettled([
      this.#initializing,
      ...this.#collections,
      this.#stopReaders(),
    ]);
    while (this.#entries.size > 0) {
      const entries = [...this.#entries.values()];
      await Promise.all(
        entries.map((entry) =>
          this.#run(entry, () => this.#release(entry), true),
        ),
      );
      for (const entry of entries) this.#entries.delete(entry.key);
    }
  }

  #location({ namespace, digest }) {
    const scope = binaryHash(binaryEncoder.encode(namespace));
    return this.#blobLocation(scope, digest);
  }

  #blobLocation(scope, digest) {
    const dir = `${this.#blobs}/${scope}/${digest.slice(0, 2)}`;
    return {
      dir,
      digest,
      key: `${dir}/${digest}`,
      name: `${digest}.bin`,
      meta: `${digest}.json`,
      pin: `${digest}.pin`,
    };
  }

  #pendingEntry(id) {
    const entry = this.#entry(`${this.#pending}/p-${id}`);
    entry.part = `p-${id}.part`;
    return entry;
  }

  async #loadState(id) {
    const state = await binaryReadJson(this.#pending, `p-${id}.json`);
    if (!state) return null;
    const { namespace, size, expected, chunkSize, digest, ranges } = state;
    if (
      state.version !== BINARY_VERSION ||
      state.id !== id ||
      !binaryNamespaceValid(namespace) ||
      !binarySizeValid(size) ||
      (expected !== null &&
        (expected !== size || !binarySizeValid(expected))) ||
      (chunkSize !== null && !binaryChunkSizeValid(chunkSize)) ||
      (digest !== null && !binaryDigestValid(digest)) ||
      !Array.isArray(ranges) ||
      ranges.length > BINARY_MAX_CHUNKS
    ) {
      throw new Error('Invalid pending binary metadata');
    }
    const manifest =
      state.manifest === null ? null : binaryManifest(state.manifest);
    const seal = state.seal === null ? null : binaryManifest(state.seal);
    let previous = -1;
    for (const range of ranges) {
      if (!Array.isArray(range) || range.length !== 2) {
        throw new Error('Invalid confirmed binary range');
      }
      const [start, end] = range;
      if (
        !binarySizeValid(start) ||
        !binarySizeValid(end) ||
        start <= previous ||
        end <= start ||
        end > size ||
        (manifest &&
          (start % chunkSize !== 0 || (end !== size && end % chunkSize !== 0)))
      ) {
        throw new Error('Invalid confirmed binary range');
      }
      previous = end;
    }
    if (
      (manifest &&
        (manifest.size !== expected ||
          manifest.chunkSize !== chunkSize ||
          manifest.digest !== digest)) ||
      (seal &&
        (seal.size !== size ||
          (digest && seal.digest !== digest) ||
          !binaryCovers(ranges, 0, size) ||
          (manifest && !binarySameManifest(manifest, seal))))
    ) {
      throw new Error('Inconsistent pending binary metadata');
    }
    return {
      version: BINARY_VERSION,
      id,
      namespace,
      size,
      expected,
      chunkSize,
      digest,
      ranges,
      manifest,
      seal,
    };
  }

  async #saveState(entry, state) {
    await fsi.writeDurable(
      this.#pending,
      `p-${state.id}.json`,
      JSON.stringify(state),
    );
    entry.state = state;
  }

  async open(options = {}) {
    const { reference, id, namespace, size, chunkSize, digest } = options;
    const signal = this.#signal(options.signal);
    if (reference !== undefined) {
      const ref = binaryReference(reference);
      await this.#openStorage();
      return this.#openSealed(ref, signal);
    }
    if (typeof id !== 'string' || !BINARY_ID.test(id)) {
      throw new TypeError('Invalid binary transfer ID');
    }
    if (namespace !== undefined && !binaryNamespaceValid(namespace)) {
      throw new TypeError('Invalid binary namespace');
    }
    const input = options.manifest ?? null;
    const manifest = input === null ? null : binaryManifest(input);
    const expected = manifest?.size ?? size ?? null;
    const block = manifest?.chunkSize ?? chunkSize ?? null;
    const checksum = manifest?.digest ?? digest ?? null;
    if (
      (size !== undefined && (!binarySizeValid(size) || size !== expected)) ||
      (chunkSize !== undefined &&
        (!binaryChunkSizeValid(chunkSize) || chunkSize !== block)) ||
      (digest !== undefined &&
        (!binaryDigestValid(digest) || digest !== checksum)) ||
      (expected !== null && expected > this.#maxFileSize) ||
      (expected !== null &&
        block !== null &&
        Math.ceil(expected / block) > BINARY_MAX_CHUNKS)
    ) {
      throw new TypeError('Invalid binary transfer expectations');
    }
    await this.#openStorage();
    signal?.throwIfAborted();
    const entry = this.#pendingEntry(id);
    return this.#run(entry, async () => {
      signal?.throwIfAborted();
      if (entry.state === undefined) {
        entry.state = await this.#loadState(id);
        entry.intentSaved = (entry.state?.seal ?? null) !== null;
      }
      const current = entry.state;
      if (current) {
        if (
          namespace !== undefined &&
          (namespace !== current.namespace ||
            expected !== current.expected ||
            block !== current.chunkSize ||
            checksum !== current.digest ||
            !binarySameManifest(manifest, current.manifest))
        ) {
          throw new Error('Binary transfer ID already in use');
        }
        try {
          if (current.seal) await this.#finishSeal(entry, signal);
          else await this.#recover(entry, signal);
        } catch (error) {
          if (entry.users === 0) await this.#release(entry);
          throw error;
        }
      } else {
        if (namespace === undefined) return null;
        if (this.#intents.size >= BINARY_MAX_PENDING) {
          throw new Error('Binary transfer limit reached');
        }
        this.#intents.set(id, null);
        try {
          await this.#saveState(entry, {
            version: BINARY_VERSION,
            id,
            namespace,
            size: expected ?? 0,
            expected,
            chunkSize: block,
            digest: checksum,
            ranges: [],
            manifest,
            seal: null,
          });
        } catch (error) {
          this.#intents.delete(id);
          entry.state = undefined;
          throw error;
        }
      }
      if (signal.aborted) {
        if (entry.users === 0) await this.#release(entry);
        signal.throwIfAborted();
      }
      return this.#pendingHandle(entry, signal);
    });
  }

  async #recover(entry, signal) {
    const state = entry.state;
    const { id, manifest, ranges } = state;
    if (this.#intents.get(id) !== BINARY_UNRECOVERED) return;
    if (ranges.length > 0) {
      const file = await this.#openPart(entry, false);
      const actual = await file?.size();
      const size = actual ?? 0;
      let confirmed = [];
      if (manifest) {
        for (const index of binaryReceived(state)) {
          signal?.throwIfAborted();
          const { offset, length } = binaryChunkRange(manifest, index);
          if (offset + length > size) break;
          const hash = await binaryRangeHash(file, {
            offset,
            length,
            signal,
          });
          if (hash === manifest.chunks[index]) {
            const last = confirmed.at(-1);
            if (last?.[1] === offset) last[1] += length;
            else confirmed.push([offset, offset + length]);
          }
        }
      } else {
        confirmed = ranges
          .filter(([start]) => start < size)
          .map(([start, end]) => [start, Math.min(size, end)]);
      }
      if (
        ranges.length !== confirmed.length ||
        ranges.some(
          ([start, end], index) =>
            start !== confirmed[index][0] || end !== confirmed[index][1],
        )
      ) {
        await this.#saveState(entry, { ...state, ranges: confirmed });
      }
    }
    this.#intents.set(id, null);
  }

  async #openSealed(reference, signal) {
    signal?.throwIfAborted();
    const location = this.#location(reference);
    const entry = this.#entry(location.key);
    return this.#run(entry, async () => {
      signal?.throwIfAborted();
      const manifest = await binarySealedManifest(location, reference);
      if (!manifest) throw new Error('Sealed binary file is missing');
      let file = entry.file;
      if (!file) {
        file = await fsi.openBinary(location.dir, location.name, {
          create: false,
        });
      }
      try {
        const size = await file?.size();
        if (size !== reference.size) {
          throw new Error('Sealed binary file is missing');
        }
        signal.throwIfAborted();
      } catch (error) {
        if (!entry.file) await file?.close();
        throw error;
      }
      entry.file = file;
      const handle = this.#handle(entry, signal);
      return Object.freeze({
        reference: Object.freeze(reference),
        manifest: async () => {
          handle.check();
          return structuredClone(manifest);
        },
        read: (range) =>
          handle.read(
            location.dir,
            location.name,
            (options) => binaryReadRange(reference.size, options),
            range,
          ),
        close: handle.close,
      });
    });
  }

  #handle(entry, openSignal) {
    entry.users++;
    const controller = new AbortController();
    const lifecycle = this.#signal(controller.signal);
    const scope = AbortSignal.any([lifecycle, openSignal]);
    const generation = entry.generation;
    let closing = null;
    const check = () => scope.throwIfAborted();
    const active = () => {
      if (entry.generation !== generation) {
        throw new Error('Binary transfer has ended');
      }
    };
    const run = async (operation, cleanup = false) => {
      (cleanup ? lifecycle : scope).throwIfAborted();
      return this.#run(entry, () => {
        active();
        return operation();
      });
    };
    const read = (dir, name, makeRange, options = {}) => {
      const signal = options.signal
        ? AbortSignal.any([scope, options.signal])
        : scope;
      const iterator = this.#read(
        entry,
        dir,
        name,
        () => {
          active();
          return makeRange({ ...options, signal });
        },
        signal,
        () => iterator,
        controller,
      );
      return iterator;
    };
    const close = () => {
      if (closing) return closing;
      controller.abort(new Error('Binary file is closed'));
      closing = this.#stopReaders(controller).then(() =>
        this.#run(
          entry,
          async () => {
            if (--entry.users === 0 && entry.readers === 0) {
              await this.#release(entry);
            }
          },
          true,
        ),
      );
      return closing;
    };
    return { check, active, run, read, close };
  }

  #pendingHandle(entry, openSignal) {
    const { id } = entry.state;
    const handle = this.#handle(entry, openSignal);
    const resolveSignal = (signal) =>
      signal ? AbortSignal.any([openSignal, signal]) : openSignal;
    let terminating;
    const end = (complete) => {
      terminating ??= handle
        .run(async () => {
          if (entry.readers > 0) {
            throw new Error('Pending binary file is being read');
          }
          if (complete && !entry.state.seal) {
            throw new Error('Binary transfer has not been sealed');
          }
          if (complete) await this.#finishSeal(entry, this.#signal());
          await this.#removePending(entry);
        }, true)
        .catch((error) => {
          terminating = undefined;
          throw error;
        });
      return terminating;
    };
    return Object.freeze({
      id,
      progress: async () => {
        handle.check();
        handle.active();
        return binaryProgress(entry.state);
      },
      write: async (value, offset, options = {}) => {
        handle.check();
        if (!(value instanceof Uint8Array) || value.length > BINARY_MAX_CHUNK) {
          throw new TypeError('Expected a bounded binary byte buffer');
        }
        const length = value.length;
        if (this.#queuedBytes + length > BINARY_MAX_QUEUED_BYTES) {
          throw new Error('Binary write buffer limit reached');
        }
        this.#queuedBytes += length;
        try {
          const bytes = new Uint8Array(value);
          const { overwrite, signal } = options;
          return await handle.run(() =>
            this.#write(entry, bytes, offset, {
              overwrite,
              signal: resolveSignal(signal),
            }),
          );
        } finally {
          this.#queuedBytes -= length;
        }
      },
      read: (options) =>
        handle.read(
          this.#pending,
          entry.part,
          (range) => {
            if (entry.state.seal) {
              throw new Error('Pending binary file is sealed');
            }
            const { size, ranges } = entry.state;
            const bounds = binaryReadRange(size, range);
            const { offset, length } = bounds;
            if (!binaryCovers(ranges, offset, offset + length)) {
              throw new Error('Pending binary range is not available');
            }
            return bounds;
          },
          options,
        ),
      seal: ({ signal } = {}) =>
        handle.run(() => this.#seal(entry, resolveSignal(signal))),
      complete: () => end(true),
      abort: () => end(false),
      close: handle.close,
    });
  }

  #signal(signal) {
    const closing = this.#stopping.signal;
    return signal ? AbortSignal.any([closing, signal]) : closing;
  }

  #stopReaders(owner) {
    const readers = [];
    for (const [iterator, controller] of this.#streams) {
      if (!owner || owner === controller) readers.push(iterator.return());
    }
    return Promise.allSettled(readers);
  }

  async *#read(entry, dir, name, makeRange, signal, getIterator, owner) {
    signal.throwIfAborted();
    const iterator = getIterator();
    const cancel = () => iterator.return().catch(() => {});
    const range = await this.#run(entry, async () => {
      signal.throwIfAborted();
      const range = makeRange();
      if (range.length > 0 && !entry.file) {
        entry.file = await fsi.openBinary(dir, name, { create: false });
        if (!entry.file) throw new Error('Binary file is missing');
      }
      signal.throwIfAborted();
      if (this.#streams.size >= BINARY_MAX_READERS) {
        throw new Error('Binary reader limit reached');
      }
      this.#streams.set(iterator, owner);
      entry.readers++;
      signal.addEventListener('abort', cancel, { once: true });
      return range;
    });
    try {
      signal.throwIfAborted();
      if (range.length > 0) yield* binaryBlocks(entry.file, range);
    } finally {
      signal.removeEventListener('abort', cancel);
      this.#streams.delete(iterator);
      await this.#run(
        entry,
        async () => {
          if (--entry.readers === 0 && entry.users === 0) {
            await this.#release(entry);
          }
        },
        true,
      );
    }
  }

  static async #closeFile(entry) {
    const file = entry.file;
    entry.file = null;
    await file?.close();
  }

  async #release(entry) {
    for (const blob of entry.blobs ?? []) {
      blob.pins--;
      this.#forget(blob);
    }
    entry.blobs = undefined;
    await BinaryFiles.#closeFile(entry);
  }

  async #openPart(entry, create = true) {
    entry.file ??= await fsi.openBinary(this.#pending, entry.part, { create });
    return entry.file;
  }

  async #write(entry, bytes, offset, { overwrite = false, signal } = {}) {
    signal?.throwIfAborted();
    if (typeof overwrite !== 'boolean') {
      throw new TypeError('Invalid binary overwrite option');
    }
    if (offset !== undefined && !binarySizeValid(offset)) {
      throw new RangeError('Invalid binary write offset');
    }
    let state = entry.state;
    const { size, expected, manifest, ranges } = state;
    if (state.seal) throw new Error('Pending binary file is sealed');
    const prefix = ranges[0]?.[0] === 0 ? ranges[0][1] : 0;
    const start = offset ?? (expected === null ? size : prefix);
    const end = start + bytes.length;
    if (
      !binarySizeValid(end) ||
      end > this.#maxFileSize ||
      (expected !== null && end > expected) ||
      (state.chunkSize !== null &&
        Math.ceil(end / state.chunkSize) > BINARY_MAX_CHUNKS) ||
      (overwrite && end > size)
    ) {
      throw new RangeError('Binary write exceeds the file extent');
    }
    if (manifest) {
      const index = start / manifest.chunkSize;
      if (
        overwrite ||
        !Number.isInteger(index) ||
        index >= manifest.chunks.length ||
        bytes.length !== binaryChunkLength(manifest, index) ||
        binaryHash(bytes) !== manifest.chunks[index]
      ) {
        throw new Error('Invalid binary chunk bytes');
      }
    }
    if (bytes.length === 0) return size;
    const next = binaryAddRange(ranges, start, end);
    if (next.length > BINARY_MAX_CHUNKS) {
      throw new Error('Binary range limit reached');
    }
    if (overwrite) {
      if (entry.readers > 0) {
        throw new Error('Pending binary file is being read');
      }
      const remaining = binaryRemoveRange(ranges, start, end);
      if (remaining.length > BINARY_MAX_CHUNKS) {
        throw new Error('Binary range limit reached');
      }
      // Withdraw confirmation before overwriting bytes in place.
      state = { ...state, ranges: remaining };
      await this.#saveState(entry, state);
    } else {
      if (!manifest) {
        await this.#checkOverlaps(entry, ranges, bytes, start, end, signal);
      }
      if (binaryCovers(ranges, start, end)) return size;
    }
    signal?.throwIfAborted();
    const file = await this.#openPart(entry);
    await file.write(bytes, start);
    await file.flush();
    const nextSize = Math.max(size, end);
    await this.#saveState(entry, { ...state, size: nextSize, ranges: next });
    return nextSize;
  }

  async #checkOverlaps(entry, ranges, bytes, start, end, signal) {
    for (const [from, to] of ranges) {
      if (from >= end) break;
      const offset = Math.max(start, from);
      const length = Math.min(end, to) - offset;
      if (length <= 0) continue;
      let at = offset - start;
      const file = await this.#openPart(entry, false);
      if (!file) throw new Error('Pending binary file lost confirmed bytes');
      for await (const block of binaryBlocks(file, {
        offset,
        length,
        signal,
      })) {
        for (const byte of block) {
          if (byte !== bytes[at++]) {
            throw new Error('Binary write conflicts with confirmed bytes');
          }
        }
      }
    }
  }

  async #seal(entry, signal) {
    signal?.throwIfAborted();
    if (entry.readers > 0) throw new Error('Pending binary file is being read');
    const state = entry.state;
    if (!state.seal) {
      const { size, ranges, digest, manifest } = state;
      if (!binaryCovers(ranges, 0, size)) {
        throw new Error('Binary transfer is incomplete');
      }
      const file = await this.#openPart(entry);
      const actual = await file.size();
      if (actual < size) {
        throw new Error('Pending binary file lost confirmed bytes');
      }
      if (actual > size) await file.truncate(size);
      await file.flush();
      const chunkSize =
        state.chunkSize ??
        Math.max(this.#chunkSize, Math.ceil(size / BINARY_MAX_CHUNKS));
      const seal = await binaryFingerprint(file, size, chunkSize, signal);
      if (
        (digest && digest !== seal.digest) ||
        (manifest && !binarySameManifest(manifest, seal))
      ) {
        throw new Error('Binary transfer failed verification');
      }
      entry.state = { ...state, seal };
      entry.intentSaved = false;
      entry.sourceVerified = true;
    }
    await this.#finishSeal(entry, signal);
    const { namespace, seal: manifest } = entry.state;
    const { size, digest } = manifest;
    return { namespace, size, digest, manifest: structuredClone(manifest) };
  }

  async #finishSeal(entry, signal) {
    if (entry.finished) return;
    const state = entry.state;
    const manifest = state.seal;
    const { namespace, id } = state;
    const { size, digest } = manifest;
    const reference = { namespace, size, digest };
    const location = this.#location(reference);
    const blob = this.#entry(location.key);
    await this.#run(blob, async () => {
      signal?.throwIfAborted();
      const { dir, name, meta } = location;
      this.#intents.set(id, location.key);
      if (!entry.intentSaved) {
        await this.#saveState(entry, state);
        entry.intentSaved = true;
      }
      const stored = await binarySealedManifest(location, reference);
      const present = await binaryVerifyAt(
        location,
        reference,
        signal,
        blob.file,
      );
      if (!present) {
        if (!entry.sourceVerified) {
          const file = await this.#openPart(entry, false);
          await binaryVerify(file, reference, signal);
        }
        await BinaryFiles.#closeFile(entry);
        const copied = await fsi.sealBinary(
          this.#pending,
          entry.part,
          dir,
          name,
          { signal },
        );
        if (copied) {
          const verified = await binaryVerifyAt(location, reference, signal);
          if (!verified) throw new Error('Sealed binary file is missing');
        }
      } else {
        await BinaryFiles.#closeFile(entry);
      }
      if (!stored) {
        await fsi.writeDurable(
          dir,
          meta,
          JSON.stringify({ namespace, ...manifest }),
        );
      }
      entry.blobs ??= new Set();
      if (!entry.blobs.has(blob)) {
        entry.blobs.add(blob);
        blob.pins++;
      }
      entry.finished = true;
    });
  }

  async #removePending(entry) {
    const { id } = entry.state;
    await BinaryFiles.#closeFile(entry);
    await fsi.removeDurable(this.#pending, entry.part);
    await fsi.removeDurable(this.#pending, `p-${id}.json`);
    this.#intents.delete(id);
    entry.state = null;
    entry.finished = false;
    entry.intentSaved = false;
    entry.sourceVerified = false;
    entry.generation++;
  }

  async pin(value, pinned = true) {
    const reference = binaryReference(value);
    const location = this.#location(reference);
    const { record } = value;
    if (typeof pinned !== 'boolean') throw new TypeError('Invalid binary pin');
    if (
      record !== undefined &&
      (typeof record !== 'string' || record.length === 0 || record.length > 128)
    ) {
      throw new TypeError('Invalid pin resource');
    }
    await this.#openStorage();
    this.#stopping.signal.throwIfAborted();
    const { dir, pin } = location;
    return this.#run(this.#entry(location.key), async () => {
      if (pinned) {
        const raw =
          record === undefined ? '1' : JSON.stringify({ record, reference });
        await fsi.writeDurable(dir, pin, raw);
      } else {
        await fsi.removeDurable(dir, pin);
      }
      return pinned;
    });
  }

  async *pins(signal) {
    await this.#openStorage();
    for await (const { scope, shard, name } of this.#binaryNames()) {
      signal?.throwIfAborted();
      const digest = name.slice(0, -4);
      if (!name.endsWith('.pin') || !BINARY_DIGEST.test(digest)) continue;
      const location = this.#blobLocation(scope, digest);
      if (!digest.startsWith(shard)) continue;
      const target = await binaryReadJson(location.dir, name);
      if (!target?.record) continue;
      const { record } = target;
      const reference = binaryReference(target.reference);
      if (this.#location(reference).key !== location.key) {
        throw new Error('Inconsistent binary pin location');
      }
      yield { record, reference };
    }
  }

  #protected(entry) {
    if (entry.users > 0 || entry.readers > 0 || entry.pins > 0) return true;
    for (const key of this.#intents.values()) {
      if (key === entry.key) return true;
    }
    return false;
  }

  async #evict(entry, location) {
    const { dir, name, meta, pin } = location;
    if (this.#protected(entry)) return false;
    if (await fsi.exists(dir, pin)) return false;
    await fsi.removeDurable(dir, name);
    await fsi.removeDurable(dir, meta);
    return true;
  }

  async evict(value) {
    const reference = binaryReference(value);
    const location = this.#location(reference);
    await this.#openStorage();
    this.#stopping.signal.throwIfAborted();
    const entry = this.#entry(location.key);
    return this.#run(entry, async () => {
      await binarySealedManifest(location, reference);
      return this.#evict(entry, location);
    });
  }

  gc(keep) {
    if (typeof keep !== 'function') {
      throw new TypeError('Expected a binary reference predicate');
    }
    const work = this.#collect(keep).finally(() =>
      this.#collections.delete(work),
    );
    this.#collections.add(work);
    return work;
  }

  async *#binaryNames() {
    for await (const scope of fsi.entries(this.#blobs)) {
      if (!BINARY_DIGEST.test(scope)) continue;
      const namespaceDir = `${this.#blobs}/${scope}`;
      for await (const shard of fsi.entries(namespaceDir)) {
        if (!BINARY_SHARD.test(shard)) continue;
        for await (const name of fsi.entries(`${namespaceDir}/${shard}`)) {
          this.#stopping.signal.throwIfAborted();
          yield { scope, shard, name };
        }
      }
    }
  }

  async #collect(keep) {
    await this.#openStorage();
    let removed = 0;
    for await (const { scope, shard, name: key } of this.#binaryNames()) {
      const match = BINARY_BLOB.exec(key);
      if (!match || !match[1].startsWith(shard)) continue;
      const location = this.#blobLocation(scope, match[1]);
      const entry = this.#entry(location.key);
      const dropped = await this.#run(entry, async () => {
        if (this.#protected(entry)) return false;
        const { dir, meta, name, digest } = location;
        if (key === meta) {
          const hasBytes = await fsi.exists(dir, name);
          if (hasBytes) return false;
        }
        const value = await binaryReadJson(dir, meta);
        if (value) {
          const reference = binaryReference(value);
          if (
            reference.digest !== digest ||
            this.#location(reference).key !== location.key
          ) {
            throw new Error('Inconsistent sealed binary location');
          }
          if (await keep(reference)) return false;
        } else {
          if (key !== name) return false;
          const exists = await fsi.exists(dir, name);
          if (!exists) return false;
        }
        return this.#evict(entry, location);
      });
      if (dropped) removed++;
    }
    return removed;
  }
}

module.exports = {
  BinaryFiles,
  BINARY_MAX_CHUNK,
  binaryHash,
  binaryDigestValid,
  binaryManifest,
  binarySameManifest,
  binaryReference,
  binarySameReference,
  binaryChunkRange,
};
