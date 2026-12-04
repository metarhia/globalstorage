'use strict';

const { generateUUID } = require('metautil');

const { fsi } = require('./fsi-node.js');
const { calculateHash } = require('./crypto-node.js');
const { isRecordId, isRevision } = require('./record-state.js');

const FORMAT = 2;
const META = 'meta.json';
const RECORD_LIMIT = 1024 * 1024;
const INDEX_LIMIT = 8 * RECORD_LIMIT;
const BATCH_LIMIT = 64;
const PARTITION = /^[a-f0-9]{2}$/;
const RECORD_FILE = /^[a-f0-9]{64}\.json$/;
const JOURNAL_FILE = /^recent-(\d+)\.json$/;
const SEGMENTS = 16;
const SEGMENT_LIMIT = 2 * RECORD_LIMIT;
const SEGMENT_AGE = 10 * 60 * 1000;

const textEncoder = new TextEncoder();
const textSize = (text) => textEncoder.encode(text).byteLength;
const fileOf = (key) => `${key}.json`;

const encode = (value, limit) => {
  const raw = JSON.stringify(value);
  if (textSize(raw) > limit) throw new RangeError('Storage file is too large');
  return raw;
};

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

const validHeader = (value) => {
  if (typeof value !== 'object' || value === null) return false;
  const { id, key, entity, scope, generation, deleted, revision, sync } = value;
  return (
    isRecordId(id) &&
    isRevision(key) &&
    isRecordId(entity) &&
    typeof scope === 'string' &&
    scope.length <= 128 &&
    validGeneration(generation) &&
    generation > 0 &&
    typeof deleted === 'boolean' &&
    typeof sync === 'boolean' &&
    (value.receiveOnly === undefined ||
      (value.receiveOnly === true && !sync)) &&
    isRevision(revision)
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
  resource,
}) => {
  const header = {
    id,
    key,
    entity,
    scope,
    generation,
    deleted,
    revision,
    sync,
  };
  if (resource !== undefined) header.resource = resource;
  return header;
};

const validMeta = (meta) => {
  if (!meta || meta.format !== FORMAT || !isRecordId(meta.id)) return false;
  const { generation, clock, indexes, journalFloor, dirty, pruning } = meta;
  return (
    validGeneration(generation) &&
    validGeneration(clock) &&
    validGeneration(journalFloor) &&
    journalFloor <= generation &&
    (dirty === undefined || (generation > 0 && isRevision(dirty))) &&
    indexes !== null &&
    typeof indexes === 'object' &&
    !Array.isArray(indexes) &&
    Object.entries(indexes).every(
      ([shard, hash]) => PARTITION.test(shard) && isRevision(hash),
    ) &&
    (pruning === undefined ||
      (dirty === undefined &&
        generation > 0 &&
        Array.isArray(pruning) &&
        pruning.length > 0 &&
        pruning.every(isRevision)))
  );
};

const segmentFile = (generation, slots) => `recent-${generation % slots}.json`;

const recentLimits = (options) => {
  const {
    segments = SEGMENTS,
    segmentBytes = SEGMENT_LIMIT,
    ageMs = SEGMENT_AGE,
  } = options ?? {};
  if (![segments, segmentBytes, ageMs].every(validGeneration)) {
    throw new RangeError('Invalid recent state cache limits');
  }
  return { segments, segmentBytes, ageMs };
};

class RecordFiles {
  #path;
  #meta = null;
  #release = null;
  #opening = null;
  #closed = false;
  #failure = null;
  #writing = null;
  #active = null;
  #repairs = new Map();
  #cache = new Map();
  #cacheSize;
  #recordBytes;
  #indexBytes;
  #validate;
  #recent;

  constructor(path, recent, options = {}) {
    const {
      cacheSize = 64,
      recordBytes = RECORD_LIMIT,
      indexBytes = INDEX_LIMIT,
      validate,
    } = options;
    if (typeof path !== 'string' || path === '') {
      throw new TypeError('A record storage path is required');
    }
    if (!validGeneration(cacheSize)) {
      throw new RangeError('Invalid record cache size');
    }
    if (
      ![recordBytes, indexBytes].every(validGeneration) ||
      recordBytes === 0 ||
      indexBytes === 0
    ) {
      throw new RangeError('Invalid record file size limits');
    }
    this.#path = path;
    this.#recent = recentLimits(recent);
    this.#cacheSize = cacheSize;
    this.#recordBytes = recordBytes;
    this.#indexBytes = indexBytes;
    this.#validate = validate;
  }

  get meta() {
    const { id, generation, clock } = this.#meta;
    return { id, generation, clock };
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
      const raw = await this.#read('', META, this.#indexBytes);
      const meta = raw === null ? await this.#initialize() : JSON.parse(raw);
      if (!validMeta(meta)) throw new Error('Unsupported record metadata');
      if (meta.pruning !== undefined) {
        this.#meta = await this.#finishPruning(meta);
      } else {
        this.#meta =
          meta.dirty === undefined ? meta : await this.#recover(meta);
      }
      await this.#trimJournal();
      return this;
    } catch (error) {
      await this.#release();
      this.#release = null;
      throw error;
    }
  }

  async #initialize() {
    const legacy = await this.#read('log', '0.json', this.#recordBytes);
    if (legacy !== null) throw new Error('Unsupported replica log format');
    for await (const name of fsi.entries(this.#dir('records'))) {
      if (PARTITION.test(name)) throw new Error('Missing record metadata');
    }
    const meta = {
      format: FORMAT,
      id: generateUUID(),
      generation: 0,
      clock: 0,
      indexes: {},
      journalFloor: 0,
    };
    await this.#write('', META, encode(meta, this.#indexBytes));
    return meta;
  }

  async #recover({ dirty, ...meta }) {
    const shard = dirty.slice(0, 2);
    const entries = await this.#scan(shard, meta.generation);
    const raw = encode(entries, this.#indexBytes);
    meta.indexes[shard] = await calculateHash(raw);
    meta.journalFloor = meta.generation;
    await this.#write('indexes', fileOf(shard), raw);
    await this.#write('', META, encode(meta, this.#indexBytes));
    return meta;
  }

  async #trimJournal() {
    const { segments, segmentBytes, ageMs } = this.#recent;
    const slots = segmentBytes && ageMs ? segments : 0;
    const dir = this.#dir('sync');
    for await (const name of fsi.entries(dir)) {
      const match = JOURNAL_FILE.exec(name);
      if (match && Number(match[1]) >= slots) {
        await fsi.removeDurable(dir, name);
      }
    }
  }

  async close() {
    this.#closed = true;
    await this.#opening?.catch(() => {});
    await this.#writing?.catch(() => {});
    await Promise.allSettled(this.#repairs.values());
    this.#cache.clear();
    const release = this.#release;
    this.#release = null;
    await release?.();
  }

  #check() {
    if (this.#closed) throw new Error('Record files are closed');
    if (this.#failure) throw this.#failure;
  }

  #remember(record) {
    if (this.#cacheSize === 0 || record === null) return;
    const { id } = record;
    this.#cache.delete(id);
    this.#cache.set(id, record);
    if (this.#cache.size > this.#cacheSize) {
      this.#cache.delete(this.#cache.keys().next().value);
    }
  }

  async get(id) {
    if (!isRecordId(id)) throw new TypeError('Invalid record ID');
    await this.open();
    this.#check();
    if (this.#active?.shard === null) {
      await this.#active.done;
      this.#check();
    }
    const cached = this.#cache.get(id);
    if (cached !== undefined) {
      this.#remember(cached);
      return cached;
    }
    const key = await calculateHash(id);
    return this.#stableRead(
      key.slice(0, 2),
      async () => {
        const record = await this.#readRecord(key);
        if (record !== null && record.id !== id) {
          throw new Error('Record ID collision');
        }
        if (record !== null && record.generation > this.#meta.generation) {
          throw new Error('Record generation exceeds committed state');
        }
        return record;
      },
      (record) => this.#remember(record),
    );
  }

  async headers(after = '', limit = 100, entity, resource) {
    if (after !== '' && !isRevision(after)) {
      throw new TypeError('Invalid record header boundary');
    }
    if (!Number.isSafeInteger(limit) || limit < 1) {
      throw new RangeError('Invalid header count');
    }
    if (entity !== undefined && !isRecordId(entity)) {
      throw new TypeError('Invalid query entity');
    }
    if (resource !== undefined && !isRecordId(resource)) {
      throw new TypeError('Invalid query resource');
    }
    await this.open();
    this.#check();
    for (;;) {
      const generation = this.#meta.generation;
      const headers = await this.#readHeaders(after, limit, entity, resource);
      this.#check();
      if (generation === this.#meta.generation) return headers;
    }
  }

  async #readHeaders(after, limit, entity, resource) {
    const headers = [];
    const start = after.slice(0, 2);
    for (const shard of Object.keys(this.#meta.indexes).sort()) {
      if (shard < start) continue;
      const entries = await this.#readShard(shard);
      for (const entry of entries) {
        if (entry.key <= after) continue;
        if (entity !== undefined && entity !== entry.entity) continue;
        if (resource !== undefined && resource !== entry.resource) continue;
        headers.push(entry);
        if (headers.length === limit) return headers;
      }
    }
    return headers;
  }

  async recent(generation, end) {
    if (!validGeneration(generation) || !validGeneration(end)) {
      throw new TypeError('Invalid sync position');
    }
    await this.open();
    this.#check();
    const meta = this.#meta;
    if (generation > end || end > meta.generation) return null;
    if (generation === end) return [];
    const next = generation + 1;
    const { segments, segmentBytes, ageMs } = this.#recent;
    if (
      !segments ||
      !segmentBytes ||
      !ageMs ||
      generation < meta.journalFloor ||
      next <= meta.generation - segments
    ) {
      return null;
    }
    let entry;
    let checksum;
    try {
      const name = segmentFile(next, segments);
      const raw = await this.#read('sync', name, segmentBytes);
      if (raw !== null) ({ entry, checksum } = JSON.parse(raw));
    } catch {
      entry = null;
    }
    this.#check();
    if (
      generation < this.#meta.journalFloor ||
      entry?.generation !== next ||
      !validGeneration(entry.created) ||
      Date.now() - entry.created > ageMs ||
      !Array.isArray(entry.records) ||
      entry.records.length > 1 ||
      !isRevision(checksum)
    ) {
      return null;
    }
    const actual = await calculateHash(entry);
    this.#check();
    if (actual !== checksum || generation < this.#meta.journalFloor) {
      return null;
    }
    return entry.records;
  }

  async commit(record, clock, journalEnvelope, { signal, confirm } = {}) {
    if (!isRecordId(record?.id)) throw new TypeError('Invalid record ID');
    if (!validGeneration(clock)) throw new TypeError('Invalid replica clock');
    await this.open();
    this.#check();
    if (this.#writing) throw new Error('Record writes must be serialized');
    this.#writing = this.#commit(
      record,
      clock,
      journalEnvelope,
      signal,
      confirm,
    );
    try {
      return await this.#writing;
    } finally {
      this.#writing = null;
    }
  }

  async #commit(record, clock, envelope, signal, confirm) {
    signal?.throwIfAborted();
    const { generation: previous } = this.#meta;
    const generation = previous + 1;
    if (!validGeneration(generation)) {
      throw new RangeError('Generation overflow');
    }
    const key = await calculateHash(record.id);
    const shard = key.slice(0, 2);
    const next = { ...record, format: FORMAT, key, generation };
    if (!validHeader(next)) throw new TypeError('Invalid record header');
    const raw = encode(next, this.#recordBytes);

    const entries = (await this.#readShard(shard)).slice();
    const current = entries.findIndex((entry) => entry.key === key);
    if (current === -1) {
      entries.push(headerOf(next));
      entries.sort(compareKeys);
    } else {
      if (entries[current].id !== record.id) {
        throw new Error('Record ID collision');
      }
      entries[current] = headerOf(next);
    }
    const indexRaw = encode(entries, this.#indexBytes);
    const indexes = {
      ...this.#meta.indexes,
      [shard]: await calculateHash(indexRaw),
    };
    const meta = {
      ...this.#meta,
      generation,
      clock: Math.max(clock, this.#meta.clock),
      indexes,
    };
    const dirty = { ...this.#meta, generation, clock: meta.clock, dirty: key };
    const marker = encode(dirty, this.#indexBytes);
    const { segments, segmentBytes, ageMs } = this.#recent;
    let journal = null;
    if (segments && segmentBytes && ageMs) {
      const entry = {
        generation,
        created: Date.now(),
        records: envelope === null || envelope === undefined ? [] : [envelope],
      };
      const checksum = await calculateHash(entry);
      const text = JSON.stringify({ entry, checksum });
      if (textSize(text) <= segmentBytes) journal = text;
    }
    const invalidated = { ...meta, journalFloor: generation };
    const clean = encode(meta, this.#indexBytes);
    const withoutJournal = encode(invalidated, this.#indexBytes);

    const confirmed = await confirm?.();
    if (confirmed === false) throw new Error('Mutation was not authorized');
    while (this.#repairs.has(shard)) await this.#repairs.get(shard);
    this.#check();
    signal?.throwIfAborted();

    const { promise: done, resolve } = Promise.withResolvers();
    this.#active = { shard, done };
    try {
      // An interrupted replacement only requires rebuilding this shard and
      // dropping the journal window. The record file determines the outcome.
      await this.#write('', META, marker);
      if (!signal?.aborted) {
        const [dir, name] = recordLocation(key);
        try {
          await this.#write(dir, name, raw, signal);
        } catch (error) {
          if (!signal?.aborted || error !== signal.reason) throw error;
          await this.#write('', META, encode(this.#meta, this.#indexBytes));
          throw error;
        }
        await this.#write('indexes', fileOf(shard), indexRaw);
        let journaled = false;
        if (journal !== null) {
          journaled = await this.#writeJournal(
            segmentFile(generation, segments),
            journal,
          );
        }
        await this.#write('', META, journaled ? clean : withoutJournal);
        this.#meta = journaled ? meta : invalidated;
        this.#remember(next);
        return next;
      }
      await this.#write('', META, encode(this.#meta, this.#indexBytes));
    } catch (error) {
      if (!signal?.aborted || error !== signal.reason) this.#failure = error;
      throw error;
    } finally {
      this.#active = null;
      resolve();
    }
    throw signal.reason;
  }

  async prune(resource, ids) {
    if (
      !isRecordId(resource) ||
      !Array.isArray(ids) ||
      !ids.every(isRevision)
    ) {
      throw new TypeError('Invalid revision pruning set');
    }
    await this.open();
    this.#check();
    if (this.#writing) throw new Error('Record writes must be serialized');
    this.#writing = this.#prune(resource, ids);
    try {
      await this.#writing;
    } finally {
      this.#writing = null;
    }
  }

  async #prune(resource, ids) {
    const keys = [];
    for (const id of new Set(ids)) {
      const record = await this.get(id);
      if (record === null) continue;
      if (record.resource !== resource || record.strategy !== 'immutable') {
        throw new Error('Revision does not belong to the resource');
      }
      keys.push(record.key);
    }
    if (keys.length === 0) return;
    const generation = this.#meta.generation + 1;
    if (!validGeneration(generation)) {
      throw new RangeError('Generation overflow');
    }
    const marker = { ...this.#meta, generation, pruning: keys };
    const raw = encode(marker, this.#indexBytes);
    while (this.#repairs.size > 0) {
      await Promise.all(this.#repairs.values());
    }
    this.#check();
    const { promise: done, resolve } = Promise.withResolvers();
    this.#active = { shard: null, done };
    try {
      await this.#write('', META, raw);
      this.#meta = await this.#finishPruning(marker);
      for (const id of ids) this.#cache.delete(id);
    } catch (error) {
      this.#failure = error;
      throw error;
    } finally {
      this.#active = null;
      resolve();
    }
  }

  async #finishPruning({ pruning, ...meta }) {
    const shards = new Set();
    for (const key of pruning) {
      const [dir, name] = recordLocation(key);
      await fsi.removeDurable(this.#dir(dir), name);
      shards.add(key.slice(0, 2));
    }
    const indexes = { ...meta.indexes };
    for (const shard of shards) {
      const entries = await this.#scan(shard, meta.generation);
      const raw = encode(entries, this.#indexBytes);
      indexes[shard] = await calculateHash(raw);
      await this.#write('indexes', fileOf(shard), raw);
    }
    const clean = { ...meta, indexes, journalFloor: meta.generation };
    await this.#write('', META, encode(clean, this.#indexBytes));
    return clean;
  }

  async #writeJournal(name, raw) {
    try {
      await this.#write('sync', name, raw);
      return true;
    } catch {
      return false;
    }
  }

  async #readRecord(key) {
    const [dir, name] = recordLocation(key);
    const raw = await this.#read(dir, name, this.#recordBytes);
    if (raw === null) return null;
    const record = JSON.parse(raw);
    if (
      !validHeader(record) ||
      record.format !== FORMAT ||
      record.key !== key
    ) {
      throw new Error(`Corrupt record ${key}`);
    }
    const actual = await calculateHash(record.id);
    const valid = await this.#validate?.(record);
    if (actual !== key || valid === false) {
      throw new Error(`Corrupt materialized record ${record.id}`);
    }
    return record;
  }

  #stable(shard, digest) {
    this.#check();
    return (
      this.#active?.shard !== null &&
      this.#active?.shard !== shard &&
      this.#meta.indexes[shard] === digest
    );
  }

  async #stableRead(shard, read, accept = () => {}) {
    for (;;) {
      this.#check();
      const active = this.#active;
      if (active?.shard === null || active?.shard === shard) {
        await active.done;
        continue;
      }
      const digest = this.#meta.indexes[shard];
      let value;
      try {
        value = await read(digest);
      } catch (error) {
        if (this.#stable(shard, digest)) throw error;
        continue;
      }
      if (this.#stable(shard, digest)) {
        accept(value);
        return value;
      }
    }
  }

  #readShard(shard) {
    return this.#stableRead(shard, async (digest) => {
      if (digest === undefined) return [];
      let raw = null;
      try {
        raw = await this.#read('indexes', fileOf(shard), this.#indexBytes);
      } catch (error) {
        if (!(error instanceof RangeError || error instanceof TypeError)) {
          throw error;
        }
      }
      const actual = raw === null ? null : await calculateHash(raw);
      if (actual === digest) {
        return JSON.parse(raw);
      }
      if (!this.#stable(shard, digest)) return [];
      if (!this.#repairs.has(shard)) {
        const repair = this.#repair(shard, digest).finally(() => {
          this.#repairs.delete(shard);
        });
        this.#repairs.set(shard, repair);
      }
      return this.#repairs.get(shard);
    });
  }

  async #repair(shard, digest) {
    const entries = await this.#scan(shard, this.#meta.generation);
    const raw = encode(entries, this.#indexBytes);
    const actual = await calculateHash(raw);
    if (actual !== digest) {
      throw new Error(`Records do not match committed index ${shard}`);
    }
    await this.#write('indexes', fileOf(shard), raw);
    return entries;
  }

  async #scan(shard, generation) {
    const prefix = `records/${shard}`;
    const entries = [];
    for await (const part of fsi.entries(this.#dir(prefix))) {
      if (!PARTITION.test(part)) continue;
      for await (const name of fsi.entries(this.#dir(`${prefix}/${part}`))) {
        if (!RECORD_FILE.test(name) || !name.startsWith(shard + part)) continue;
        const record = await this.#readRecord(name.slice(0, -5));
        if (record === null) continue;
        if (record.generation > generation) {
          throw new Error('Record generation exceeds committed state');
        }
        entries.push(headerOf(record));
      }
    }
    return entries.sort(compareKeys);
  }

  #dir(dir) {
    return dir === '' ? this.#path : `${this.#path}/${dir}`;
  }

  async #read(dir, name, limit) {
    const raw = await fsi.readDurable(this.#dir(dir), name, limit);
    return raw === '' ? null : raw;
  }

  #write(dir, name, text, signal) {
    return fsi.writeDurable(this.#dir(dir), name, text, signal);
  }
}

module.exports = { RecordFiles, BATCH_LIMIT, RECORD_LIMIT };
