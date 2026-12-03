'use strict';

const { generateUUID } = require('metautil');

const { fsi } = require('./fsi-node.js');
const { calculateHash } = require('./crypto-node.js');

const FORMAT = 1;
const META = 'meta.json';
const INTENT = 'active.json';
const RECORD_LIMIT = 1024 * 1024;
const INDEX_LIMIT = 8 * RECORD_LIMIT;
const INDEX_CACHE_BUDGET = 8 * RECORD_LIMIT;
const BATCH_LIMIT = 64;
const PENDING_LIMIT = 64;
const STAGE_LIMIT = 64 * RECORD_LIMIT;
const INTENT_LIMIT = 64 * 1024;
const HEX = /^[a-f0-9]{64}$/;
const PARTITION = /^[a-f0-9]{2}$/;
const INDEX_FILE = /^[a-f0-9]{2}\.json$/;
const RECORD_FILE = /^[a-f0-9]{64}\.json$/;
const SEGMENT_FILE = /^recent-(?:[0-9]|1[0-5])\.json$/;
const SEGMENTS = 16;
const SEGMENT_LIMIT = 2 * RECORD_LIMIT;
const SEGMENT_AGE = 10 * 60 * 1000;

const textSize = (text) => new TextEncoder().encode(text).byteLength;
const fileOf = (key) => `${key}.json`;

const encode = (value, limit) => {
  const raw = JSON.stringify(value);
  if (textSize(raw) > limit) throw new RangeError('Storage file is too large');
  return raw;
};

const rawHash = async (value) => (value === null ? null : calculateHash(value));

const recordLocation = (key) => {
  const first = key.slice(0, 2);
  const second = key.slice(2, 4);
  return [`records/${first}/${second}`, fileOf(key)];
};

const compareKeys = (a, b) => {
  if (a.key === b.key) return 0;
  return a.key < b.key ? -1 : 1;
};

const validGeneration = (value) => Number.isSafeInteger(value) && value >= 0;
const validId = (value) =>
  typeof value === 'string' && value.length > 0 && value.length <= 128;

const validHeader = (value) => {
  if (typeof value !== 'object' || value === null) return false;
  const { id, key, entity, scope, generation, deleted, revision, sync } = value;
  return (
    validId(id) &&
    typeof key === 'string' &&
    HEX.test(key) &&
    validId(entity) &&
    typeof scope === 'string' &&
    scope.length <= 128 &&
    validGeneration(generation) &&
    generation > 0 &&
    typeof deleted === 'boolean' &&
    typeof sync === 'boolean' &&
    typeof revision === 'string' &&
    HEX.test(revision)
  );
};

const headerOf = ({
  id,
  key,
  entity,
  scope,
  generation,
  deleted,
  revision,
  sync,
}) => ({ id, key, entity, scope, generation, deleted, revision, sync });

const validMeta = (meta) => {
  if (!meta || meta.format !== FORMAT || !validId(meta.id)) return false;
  const { generation, clock, indexes, segments, pending } = meta;
  if (!validGeneration(generation) || !validGeneration(clock)) return false;
  if (typeof indexes !== 'object' || indexes === null) return false;
  if (Array.isArray(indexes)) return false;
  if (!Array.isArray(pending) || pending.length > PENDING_LIMIT) return false;
  if (!pending.every((id) => typeof id === 'string' && HEX.test(id))) {
    return false;
  }
  if (
    !Number.isSafeInteger(segments) ||
    segments < 0 ||
    segments > generation + 1
  ) {
    return false;
  }
  return Object.entries(indexes).every(
    ([shard, hash]) => PARTITION.test(shard) && HEX.test(hash),
  );
};

const fileLimit = (dir, name) => {
  if (dir === '' && name === META) return INTENT_LIMIT;
  if (dir === 'indexes' && INDEX_FILE.test(name)) return INDEX_LIMIT;
  if (dir === 'sync' && SEGMENT_FILE.test(name)) return SEGMENT_LIMIT;
  if (RECORD_FILE.test(name) && dir === recordLocation(name.slice(0, 64))[0]) {
    return RECORD_LIMIT;
  }
  throw new Error('Invalid recovery target');
};

const validHash = (hash) =>
  hash === null || (typeof hash === 'string' && HEX.test(hash));

const segmentFile = (generation, slots) => `recent-${generation % slots}.json`;

const recentLimits = (options) => {
  const {
    segments = SEGMENTS,
    segmentBytes = SEGMENT_LIMIT,
    ageMs = SEGMENT_AGE,
  } = options ?? {};
  if (
    !validGeneration(segments) ||
    segments > SEGMENTS ||
    !validGeneration(segmentBytes) ||
    segmentBytes > SEGMENT_LIMIT ||
    !validGeneration(ageMs) ||
    ageMs > 24 * 60 * 60 * 1000
  ) {
    throw new RangeError('Invalid recent state cache limits');
  }
  return { segments, segmentBytes, ageMs };
};

class RecordFiles {
  #path;
  #meta = null;
  #release = null;
  #opening = null;
  #queue = Promise.resolve();
  #queued = 0;
  #closed = false;
  #failure = null;
  #indexCache = new Map();
  #indexCacheBytes = 0;
  #recent;

  constructor(path, recent) {
    if (typeof path !== 'string' || path === '') {
      throw new TypeError('A record storage path is required');
    }
    this.#path = path;
    this.#recent = recentLimits(recent);
  }

  get meta() {
    const { id, generation, clock, pending } = this.#meta;
    return { id, generation, clock, pending: pending.slice() };
  }

  get error() {
    return this.#failure;
  }

  open() {
    if (this.#closed) throw new Error('Record files are closed');
    this.#opening ??= this.#load();
    return this.#opening;
  }

  async #load() {
    this.#release = await fsi.acquireWriter(this.#path);
    try {
      await this.#recover();
      let raw = await this.#read('', META, INTENT_LIMIT);
      if (raw === null) {
        const legacy = await this.#read('log', '0.json', RECORD_LIMIT);
        if (legacy !== null) throw new Error('Unsupported replica log format');
        const entries = fsi.entries(this.#dir('records'));
        const first = await entries.next();
        await entries.return();
        if (!first.done) throw new Error('Missing record metadata');
        const meta = {
          format: FORMAT,
          id: generateUUID(),
          generation: 0,
          clock: 0,
          indexes: {},
          segments: 0,
          pending: [],
        };
        raw = encode(meta, INTENT_LIMIT);
        await this.#write('', META, raw);
      }
      const meta = JSON.parse(raw);
      if (!validMeta(meta)) throw new Error('Unsupported record metadata');
      this.#meta = meta;
      return this;
    } catch (error) {
      await this.#release();
      this.#release = null;
      throw error;
    }
  }

  async close() {
    this.#closed = true;
    await this.#opening?.catch(() => {});
    await this.#queue;
    this.#indexCache.clear();
    this.#indexCacheBytes = 0;
    const release = this.#release;
    this.#release = null;
    await release?.();
  }

  #run(action) {
    if (this.#closed) {
      return Promise.reject(new Error('Record files are closed'));
    }
    if (this.#queued >= 128) {
      return Promise.reject(new Error('Record file queue is full'));
    }
    const opening = this.open();
    this.#queued++;
    const result = this.#queue.then(async () => {
      try {
        await opening;
        if (this.#failure) throw this.#failure;
        return await action();
      } finally {
        this.#queued--;
      }
    });
    this.#queue = result.catch(() => {});
    return result;
  }

  get(id) {
    if (!validId(id)) throw new TypeError('Invalid record ID');
    return this.#run(async () => {
      const key = await calculateHash(id);
      const { record } = await this.#readRecord(key);
      if (record !== null && record.id !== id) {
        throw new Error('Record ID collision');
      }
      if (record !== null && record.generation > this.#meta.generation) {
        throw new Error('Record generation exceeds committed state');
      }
      return record;
    });
  }

  headers(after = '', limit = 100) {
    if (after !== '' && !HEX.test(after)) throw new TypeError('Invalid cursor');
    if (!Number.isInteger(limit) || limit < 1 || limit > 1000) {
      throw new RangeError('Invalid header page size');
    }
    return this.#run(async () => {
      const headers = [];
      for (const shard of Object.keys(this.#meta.indexes).sort()) {
        if (shard < after.slice(0, 2)) continue;
        const { entries } = await this.#readIndex(shard);
        for (const entry of entries) {
          if (entry.key <= after) continue;
          headers.push(entry);
          if (headers.length === limit) return headers;
        }
      }
      return headers;
    });
  }

  recent(generation, end) {
    if (!validGeneration(generation) || !validGeneration(end)) {
      throw new TypeError('Invalid sync position');
    }
    return this.#run(async () => {
      const meta = this.#meta;
      if (generation > end || end > meta.generation) return null;
      if (generation === end) return [];
      const next = generation + 1;
      const { segments, segmentBytes, ageMs } = this.#recent;
      if (
        !segments ||
        !ageMs ||
        next < meta.segments ||
        next <= meta.generation - segments
      ) {
        return null;
      }
      const limit = SEGMENT_LIMIT;
      const raw = await this.#read('sync', segmentFile(next, segments), limit);
      if (raw === null || textSize(raw) > segmentBytes) return null;
      try {
        const cached = JSON.parse(raw);
        if (cached.generation !== next || Date.now() - cached.created > ageMs) {
          return null;
        }
        return Array.isArray(cached.records) ? cached.records : null;
      } catch {
        return null;
      }
    });
  }

  commit(records, clock, deltas, { signal, confirm } = {}) {
    if (!Array.isArray(records) || records.length > BATCH_LIMIT) {
      throw new RangeError('Invalid record batch size');
    }
    if (!validGeneration(clock)) throw new TypeError('Invalid replica clock');
    const input = structuredClone(records);
    const recent = structuredClone(deltas);
    return this.#run(() => this.#commit(input, clock, recent, signal, confirm));
  }

  async #commit(records, clock, deltas, signal, confirm) {
    signal?.throwIfAborted();
    if (records.length === 0) return [];
    const generation = this.#meta.generation + 1;
    if (!validGeneration(generation)) {
      throw new RangeError('Generation overflow');
    }
    const indexes = { ...this.#meta.indexes };
    const pending = new Set(this.#meta.pending);
    const shards = new Map();
    const replacements = [];
    const written = [];
    const seen = new Set();
    let bytes = 0;

    const addReplacement = async (dir, name, before, after) => {
      bytes += textSize(after);
      if (bytes > STAGE_LIMIT) {
        throw new RangeError('Record batch is too large');
      }
      const previous = await rawHash(before);
      const next = await rawHash(after);
      replacements.push({ dir, name, previous, next, after });
    };

    for (const input of records) {
      if (!input?.record || !validId(input.record.id)) {
        throw new TypeError('Invalid record ID');
      }
      const key = await calculateHash(input.record.id);
      if (seen.has(key)) throw new TypeError('Duplicate record in batch');
      seen.add(key);
      const { record, raw } = await this.#readRecord(key);
      if (record !== null && record.id !== input.record.id) {
        throw new Error('Record ID collision');
      }
      if ((record?.generation ?? 0) !== input.expectedGeneration) {
        throw new Error('Record generation changed');
      }
      const next = { ...input.record, format: FORMAT, key, generation };
      if (!validHeader(next)) throw new TypeError('Invalid record header');
      if (next.resource !== undefined) {
        if (next.historyComplete) pending.delete(next.id);
        else pending.add(next.id);
      }
      const [dir, name] = recordLocation(key);
      await addReplacement(dir, name, raw, encode(next, RECORD_LIMIT));
      written.push(next);

      const shard = key.slice(0, 2);
      if (!shards.has(shard)) {
        const { raw, entries } = await this.#readIndex(shard);
        const headers = new Map(entries.map((header) => [header.key, header]));
        shards.set(shard, { raw, headers });
      }
      shards.get(shard).headers.set(key, headerOf(next));
    }

    if (pending.size > PENDING_LIMIT) {
      throw new RangeError('Too many unresolved revisions');
    }
    for (const [shard, { raw, headers }] of shards) {
      const entries = [...headers.values()].sort(compareKeys);
      const next = encode(entries, INDEX_LIMIT);
      await addReplacement('indexes', fileOf(shard), raw, next);
      indexes[shard] = replacements.at(-1).next;
    }

    const meta = { ...this.#meta, generation, indexes, pending: [...pending] };
    meta.clock = Math.max(clock, meta.clock);
    const segment = JSON.stringify({
      generation,
      created: Date.now(),
      records: deltas,
    });
    const { segments, segmentBytes, ageMs } = this.#recent;
    const usable =
      segments &&
      ageMs &&
      deltas.length <= 32 &&
      textSize(segment) <= segmentBytes;
    if (usable) {
      const name = segmentFile(generation, segments);
      const raw = await this.#read('sync', name, SEGMENT_LIMIT);
      await addReplacement('sync', name, raw, segment);
    } else {
      meta.segments = generation + 1;
    }
    await addReplacement(
      '',
      META,
      encode(this.#meta, INTENT_LIMIT),
      encode(meta, INTENT_LIMIT),
    );
    await this.#replace(replacements, signal, confirm);
    this.#meta = meta;
    return written;
  }

  async #readRecord(key) {
    const [dir, name] = recordLocation(key);
    const raw = await this.#read(dir, name, RECORD_LIMIT);
    if (raw === null) return { record: null, raw };
    const record = JSON.parse(raw);
    if (
      !validHeader(record) ||
      record.format !== FORMAT ||
      record.key !== key ||
      (record.receiveOnly !== undefined &&
        (record.receiveOnly !== true || record.sync))
    ) {
      throw new Error(`Corrupt record ${key}`);
    }
    const actualKey = await calculateHash(record.id);
    if (actualKey !== key) throw new Error(`Corrupt record ${key}`);
    return { record, raw };
  }

  async #readIndex(shard) {
    const expected = this.#meta.indexes[shard];
    if (expected === undefined) return { raw: null, entries: [] };
    const cached = this.#indexCache.get(shard);
    this.#indexCache.delete(shard);
    if (cached?.digest === expected) {
      this.#indexCache.set(shard, cached);
      return cached;
    }
    if (cached) this.#indexCacheBytes -= cached.bytes;
    let raw = await this.#read('indexes', fileOf(shard), INDEX_LIMIT);
    const hash = await rawHash(raw);
    if (hash !== expected) raw = await this.#rebuild(shard);
    const entries = JSON.parse(raw);
    const bytes = raw.length * 4 + entries.length * 192;
    const index = { digest: expected, raw, entries, bytes };
    if (bytes > INDEX_CACHE_BUDGET) return index;
    while (this.#indexCacheBytes + bytes > INDEX_CACHE_BUDGET) {
      const [key, oldest] = this.#indexCache.entries().next().value;
      this.#indexCache.delete(key);
      this.#indexCacheBytes -= oldest.bytes;
    }
    this.#indexCache.set(shard, index);
    this.#indexCacheBytes += bytes;
    return index;
  }

  async #rebuild(shard) {
    const prefix = `records/${shard}`;
    const entries = [];
    for await (const part of fsi.entries(this.#dir(prefix))) {
      if (!PARTITION.test(part)) continue;
      for await (const name of fsi.entries(this.#dir(`${prefix}/${part}`))) {
        if (!RECORD_FILE.test(name) || !name.startsWith(shard + part)) continue;
        const { record } = await this.#readRecord(name.slice(0, -5));
        if (record === null) {
          throw new Error('Record vanished during index repair');
        }
        entries.push(headerOf(record));
      }
    }
    entries.sort(compareKeys);
    const raw = encode(entries, INDEX_LIMIT);
    const hash = await rawHash(raw);
    if (hash !== this.#meta.indexes[shard]) {
      throw new Error(`Records do not match committed index ${shard}`);
    }
    await this.#write('indexes', fileOf(shard), raw);
    return raw;
  }

  async #replace(replacements, signal, confirm) {
    await this.#cleanStages();
    const files = [];
    for (const [
      i,
      { dir, name, previous, next, after },
    ] of replacements.entries()) {
      signal?.throwIfAborted();
      await this.#write('recovery', fileOf(i), after);
      files.push({ dir, name, previous, next });
    }
    const confirmed = await confirm?.();
    if (confirmed === false) {
      throw new Error('Mutation was not authorized');
    }
    signal?.throwIfAborted();
    try {
      await this.#write('recovery', INTENT, encode(files, INTENT_LIMIT));
      await this.#finish(files);
    } catch (error) {
      this.#failure = error;
      throw error;
    }
  }

  async #recover() {
    const intent = await this.#read('recovery', INTENT, INTENT_LIMIT);
    if (intent === null) {
      await this.#cleanStages();
      return;
    }
    const files = JSON.parse(intent);
    if (
      !Array.isArray(files) ||
      files.length < 2 ||
      files.length > 2 * BATCH_LIMIT + 2
    ) {
      throw new Error('Invalid committed recovery intent');
    }
    const { dir, name } = files.at(-1) ?? {};
    if (dir !== '' || name !== META) {
      throw new Error('Incomplete recovery intent');
    }
    await this.#finish(files);
    await this.#cleanStages();
  }

  async #finish(files) {
    const targets = new Set();
    for (const [i, entry] of files.entries()) {
      const { dir, name, previous, next } = entry;
      const limit = fileLimit(dir, name);
      const target = `${dir}/${name}`;
      if (
        targets.has(target) ||
        !validHash(previous) ||
        !validHash(next) ||
        next === null
      ) {
        throw new Error('Invalid committed recovery target');
      }
      targets.add(target);
      const raw = await this.#read('recovery', fileOf(i), limit);
      const staged = await rawHash(raw);
      if (staged !== next) {
        throw new Error('Corrupt recovery stage');
      }
      const current = await rawHash(await this.#read(dir, name, limit));
      if (current !== next && current !== previous) {
        throw new Error('Recovery target differs from committed intent');
      }
    }
    for (const [i, { dir, name, next }] of files.entries()) {
      const limit = fileLimit(dir, name);
      const raw = await this.#read('recovery', fileOf(i), limit);
      const current = await rawHash(await this.#read(dir, name, limit));
      if (current !== next) {
        await this.#write(dir, name, raw);
      }
    }
    await fsi.removeDurable(this.#dir('recovery'), INTENT);
  }

  async #cleanStages() {
    const dir = this.#dir('recovery');
    for await (const name of fsi.entries(dir)) {
      if (/^\d{1,3}\.json$/.test(name)) await fsi.removeDurable(dir, name);
    }
  }

  #dir(dir) {
    return dir === '' ? this.#path : `${this.#path}/${dir}`;
  }

  async #read(dir, name, limit) {
    const raw = await fsi.readDurable(this.#dir(dir), name, limit);
    return raw === '' ? null : raw;
  }

  #write(dir, name, text) {
    return fsi.writeDurable(this.#dir(dir), name, text);
  }
}

module.exports = { RecordFiles, BATCH_LIMIT, RECORD_LIMIT };
