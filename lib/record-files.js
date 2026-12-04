'use strict';

const { generateUUID } = require('metautil');

const { fsi } = require('./fsi-node.js');
const { calculateHash } = require('./crypto-node.js');
const {
  isRecordId,
  isRevision,
  recordRevision,
  validRecordIdentity,
  validState,
} = require('./record-state.js');
const { needsRevisionParents } = require('./revisions.js');

const FORMAT = 2;
const INDEX_FORMAT = 1;
const META = 'meta.json';
const POSITION = 'position.json';
const CATALOG_LIMIT = 32 * 1024;
const POSITION_LIMIT = 4096;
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
const headLocation = async (resource) => {
  const key = await calculateHash(resource);
  return [`indexes/heads/${key.slice(0, 2)}`, fileOf(key)];
};

const headIndex = (resource, { heads, missing, required }) => ({
  resource,
  heads: [...heads].sort(),
  missing: [...missing].sort(),
  required: [...required].sort(),
});

const headState = (graph) => {
  const ids = new Set(graph.keys());
  const children = new Map();
  for (const [id, parents] of graph) {
    for (const parent of parents) {
      if (!children.has(parent)) children.set(parent, new Set());
      children.get(parent).add(id);
    }
  }
  const parents = new Set(children.keys());
  return {
    heads: ids.difference(parents),
    missing: parents.difference(ids),
    required: new Set(),
    children,
  };
};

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
  const { key, generation, deleted, revision, sync } = value;
  return (
    validRecordIdentity(value) &&
    isRevision(key) &&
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
  deleted,
  sync,
  resource,
  parents,
  evicted,
}) => {
  const header = { id, key, entity, scope, deleted, sync };
  if (resource !== undefined) {
    header.resource = resource;
    header.parents = parents;
  }
  if (evicted) header.evicted = true;
  return header;
};

const liveRevision = (value) =>
  value?.resource !== undefined && !value.deleted && !value.evicted;

const positionOf = ({ generation, clock, journalFloor }) => ({
  generation,
  clock,
  journalFloor,
});

const validPosition = (value) =>
  value &&
  validGeneration(value.generation) &&
  validGeneration(value.clock) &&
  validGeneration(value.journalFloor) &&
  value.journalFloor <= value.generation;

const validMeta = (meta) =>
  meta?.format === FORMAT && isRecordId(meta.id) && validPosition(meta);

const validCatalog = (indexes) =>
  indexes &&
  typeof indexes === 'object' &&
  !Array.isArray(indexes) &&
  Object.entries(indexes).every(
    ([shard, digest]) => PARTITION.test(shard) && isRevision(digest),
  );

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
  #recent;

  constructor(path, recent, options = {}) {
    const {
      cacheSize = 64,
      recordBytes = RECORD_LIMIT,
      indexBytes = INDEX_LIMIT,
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
      const [raw, rawPosition] = await Promise.all([
        this.#read('', META, CATALOG_LIMIT),
        this.#read('', POSITION, POSITION_LIMIT),
      ]);
      if (raw === null && rawPosition !== null) {
        throw new Error('Missing record metadata');
      }
      const meta = raw === null ? await this.#initialize() : JSON.parse(raw);
      if (!validMeta(meta) || meta.indexFormat !== INDEX_FORMAT) {
        throw new Error('Unsupported record metadata');
      }
      if (!validCatalog(meta.indexes)) {
        throw new Error('Corrupt record index catalog');
      }
      this.#meta = meta;
      if (rawPosition !== null) await this.#recover(JSON.parse(rawPosition));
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
      indexFormat: INDEX_FORMAT,
      id: generateUUID(),
      generation: 0,
      clock: 0,
      indexes: {},
      journalFloor: 0,
    };
    await this.#savePosition(meta, true);
    return meta;
  }

  async #recover(position) {
    if (!validPosition(position)) throw new Error('Corrupt record position');
    if (position.generation < this.#meta.generation) return;
    const { pending } = position;
    this.#meta = { ...this.#meta, ...positionOf(position) };
    if (pending === undefined) return;
    const { key, clock, removed, resource } = pending;
    const generation = position.generation + 1;
    if (
      !isRevision(key) ||
      !validGeneration(clock) ||
      !validGeneration(generation) ||
      clock < position.clock ||
      typeof removed !== 'boolean' ||
      (resource !== undefined && !isRecordId(resource))
    ) {
      throw new Error('Corrupt record mutation marker');
    }
    const record = await this.#readRecord(key);
    if (record?.generation > generation) {
      throw new Error('Record generation exceeds recovered state');
    }
    const published = removed
      ? record === null
      : record?.generation === generation;
    if (!published) {
      await this.#savePosition(this.#meta, false);
      return;
    }
    const shard = key.slice(0, 2);
    const { digest, entries } = await this.#rebuildShard(shard, generation);
    const meta = {
      ...this.#meta,
      generation,
      clock,
      journalFloor: generation,
      indexes: { ...this.#meta.indexes, [shard]: digest },
    };
    if (resource !== undefined) {
      const heads = await this.#headsFromRecords(resource, { shard, entries });
      const file = await headLocation(resource);
      await this.#write(...file, await this.#encodeHeads(resource, heads));
    }
    await this.#savePosition(meta, true);
    this.#meta = meta;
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
    const cached = this.#cache.get(id);
    if (cached !== undefined) {
      this.#remember(cached);
      return cached;
    }
    const key = await calculateHash(id);
    return this.#stableRead(
      key.slice(0, 2),
      async () => {
        const record = await this.#readRecord(key, id);
        if (record !== null && record.generation > this.#meta.generation) {
          throw new Error('Record generation exceeds committed state');
        }
        return record;
      },
      (record) => this.#remember(record),
      true,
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

  async *entries(entity, resource) {
    let after = '';
    for (;;) {
      const page = await this.headers(after, 256, entity, resource);
      yield* page;
      if (page.length < 256) return;
      after = page.at(-1).key;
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

  async revisionHeads(resource) {
    if (!isRecordId(resource)) throw new TypeError('Invalid revision resource');
    await this.open();
    for (;;) {
      this.#check();
      const active = this.#active;
      if (active?.resource === resource) {
        await active.done;
        continue;
      }
      const generation = this.#meta.generation;
      const index = await this.#readHeads(resource);
      this.#check();
      if (
        this.#active?.resource !== resource &&
        generation === this.#meta.generation
      ) {
        return index;
      }
    }
  }

  async #encodeHeads(resource, state) {
    const index = headIndex(resource, state);
    return encode(
      { index, checksum: await calculateHash(index) },
      this.#indexBytes,
    );
  }

  async #readHeads(resource, file = headLocation(resource)) {
    const [dir, name] = await file;
    try {
      const raw = await this.#read(dir, name, this.#indexBytes);
      if (raw !== null) {
        const { index, checksum } = JSON.parse(raw);
        if (
          index?.resource === resource &&
          Array.isArray(index.heads) &&
          index.heads.every(isRevision) &&
          Array.isArray(index.missing) &&
          index.missing.every(isRevision) &&
          isRevision(checksum)
        ) {
          const actual = await calculateHash(index);
          if (actual === checksum) {
            if (
              Array.isArray(index.required) &&
              index.required.every(isRevision)
            ) {
              return index;
            }
            if (index.required === undefined && index.missing.length === 0) {
              return { ...index, required: [] };
            }
          }
        }
      }
    } catch (error) {
      if (!(
        error instanceof SyntaxError ||
        error instanceof TypeError ||
        error instanceof RangeError
      )) {
        throw error;
      }
    }
    return headIndex(resource, await this.#headsFromRecords(resource));
  }

  async #headsFromRecords(resource, replacement) {
    const graph = new Map();
    const shards = new Set(Object.keys(this.#meta.indexes));
    if (replacement) shards.add(replacement.shard);
    for (const shard of shards) {
      const entries =
        shard === replacement?.shard
          ? replacement.entries
          : await this.#readShard(shard);
      for (const entry of entries) {
        if (entry.resource !== resource || !liveRevision(entry)) continue;
        graph.set(entry.id, entry.parents);
      }
    }
    return this.#headState(graph);
  }

  async #headState(graph) {
    const state = headState(graph);
    for (const id of state.missing) await this.#checkMissing(state, graph, id);
    return state;
  }

  async #checkMissing({ children, required }, graph, id) {
    required.delete(id);
    for (const child of children.get(id) ?? []) {
      if (graph.get(child).length > 1) {
        required.add(id);
        return;
      }
      const record = await this.#readRecord(await calculateHash(child), child);
      if (record && needsRevisionParents(record)) {
        required.add(id);
        return;
      }
    }
  }

  async #addHead(resource, revision, file) {
    const index = await this.#readHeads(resource, file);
    const heads = new Set(index.heads);
    const missing = new Set(index.missing);
    const required = new Set(index.required);
    if (!missing.delete(revision.id)) heads.add(revision.id);
    required.delete(revision.id);
    for (const id of revision.parents) {
      if (heads.delete(id)) continue;
      if (!missing.has(id)) {
        const parent = await this.get(id);
        if (liveRevision(parent) && parent.resource === resource) continue;
        missing.add(id);
      }
      if (needsRevisionParents(revision)) required.add(id);
    }
    return { heads, missing, required };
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

  async commit(record, previous, clock, journalEnvelope, { signal } = {}) {
    if (!isRecordId(record?.id)) throw new TypeError('Invalid record ID');
    if (!validGeneration(clock)) throw new TypeError('Invalid replica clock');
    await this.open();
    this.#check();
    if (this.#writing) throw new Error('Record writes must be serialized');
    this.#writing = this.#change(previous, record, {
      clock,
      envelope: journalEnvelope,
      signal,
    });
    try {
      return await this.#writing;
    } finally {
      this.#writing = null;
    }
  }

  async #change(previous, record, { clock, envelope, signal, heads }) {
    signal?.throwIfAborted();
    const before = this.#meta;
    const generation = before.generation + 1;
    if (!validGeneration(generation)) {
      throw new RangeError('Generation overflow');
    }
    const id = (record ?? previous).id;
    const { key = await calculateHash(id) } = previous ?? {};
    const shard = key.slice(0, 2);
    const next = record && { ...record, format: FORMAT, key, generation };
    if (next && !validHeader(next)) {
      throw new TypeError('Invalid record header');
    }
    if (previous && next && previous.resource !== next.resource) {
      throw new Error('Record resource cannot change');
    }
    if (
      previous?.parents &&
      next &&
      (previous.parents.length !== next.parents?.length ||
        previous.parents.some(
          (parent, index) => parent !== next.parents[index],
        ))
    ) {
      throw new Error('Revision parents cannot change');
    }
    const raw = next ? encode(next, this.#recordBytes) : null;
    const indexed =
      !previous ||
      !next ||
      next.entity !== previous.entity ||
      next.scope !== previous.scope ||
      next.deleted !== previous.deleted ||
      next.sync !== previous.sync ||
      Boolean(next.evicted) !== Boolean(previous.evicted);
    let indexRaw;
    let entries;
    let indexes = before.indexes;
    if (indexed) {
      entries = (await this.#readShard(shard)).slice();
      const at = entries.findIndex((entry) => entry.key === key);
      if (at !== -1 && entries[at].id !== id) {
        throw new Error('Record ID collision');
      }
      if (!next) {
        if (at !== -1) entries.splice(at, 1);
      } else if (at === -1) {
        entries.push(headerOf(next));
        entries.sort(compareKeys);
      } else {
        entries[at] = headerOf(next);
      }
      indexRaw = encode(entries, this.#indexBytes);
      indexes = { ...indexes, [shard]: await calculateHash(indexRaw) };
    }

    const wasLive = liveRevision(previous);
    const isLive = liveRevision(next);
    const resource =
      wasLive !== isLive ? (next ?? previous).resource : undefined;
    let headFile;
    let headRaw;
    if (resource !== undefined) {
      headFile = await headLocation(resource);
      if (heads === undefined) {
        heads = wasLive
          ? await this.#headsFromRecords(resource, { shard, entries })
          : await this.#addHead(resource, next, headFile);
      }
      headRaw = await this.#encodeHeads(resource, heads);
    }

    const nextPosition = {
      generation,
      clock: Math.max(clock, before.clock),
      journalFloor: before.journalFloor,
    };
    // Body changes only update the position checkpoint.
    const marker = {
      ...positionOf(before),
      pending: {
        key,
        clock: nextPosition.clock,
        removed: raw === null,
        resource,
      },
    };
    const markerRaw = encode(marker, POSITION_LIMIT);
    const journal =
      raw === null || envelope === undefined
        ? null
        : await this.#journalText(generation, envelope);
    const meta = { ...before, ...nextPosition, indexes };
    while (this.#repairs.has(shard)) await this.#repairs.get(shard);
    this.#check();
    signal?.throwIfAborted();

    const { promise: done, resolve } = Promise.withResolvers();
    this.#active = { shard, resource, done };
    let published = false;
    try {
      await this.#write('', POSITION, markerRaw);
      signal?.throwIfAborted();
      const [dir, name] = recordLocation(key);
      if (raw === null) await fsi.removeDurable(this.#dir(dir), name);
      else await this.#write(dir, name, raw, signal);
      published = true;
      if (indexed) await this.#write('indexes', fileOf(shard), indexRaw);
      if (headFile !== undefined) await this.#write(...headFile, headRaw);
      const journaled =
        journal === null
          ? false
          : await this.#writeJournal(
              segmentFile(generation, this.#recent.segments),
              journal,
            );
      if (!journaled) meta.journalFloor = generation;
      await this.#savePosition(meta, indexed);
      this.#meta = meta;
      if (next) this.#remember(next);
      else this.#cache.delete(previous.id);
      return next;
    } catch (error) {
      // The FSI checks cancellation before publishing the record replacement.
      if (published || !signal?.aborted || error !== signal.reason) {
        this.#failure = error;
      }
      throw error;
    } finally {
      this.#active = null;
      resolve();
    }
  }

  async #savePosition(meta, indexed) {
    if (indexed) {
      await this.#write('', META, encode(meta, CATALOG_LIMIT));
    } else {
      await this.#write('', POSITION, encode(positionOf(meta), POSITION_LIMIT));
    }
  }

  async #journalText(generation, envelope) {
    const { segments, segmentBytes, ageMs } = this.#recent;
    if (!segments || !segmentBytes || !ageMs) return null;
    const entry = {
      generation,
      created: Date.now(),
      records: envelope === null ? [] : [envelope],
    };
    const checksum = await calculateHash(entry);
    const text = JSON.stringify({ entry, checksum });
    return textSize(text) <= segmentBytes ? text : null;
  }

  async prune(resource, ids, graph) {
    if (ids.length === 0) return;
    await this.open();
    this.#check();
    if (this.#writing) throw new Error('Record writes must be serialized');
    this.#writing = this.#prune(resource, ids, graph);
    try {
      await this.#writing;
    } finally {
      this.#writing = null;
    }
  }

  async #prune(resource, ids, graph) {
    const state = await this.#headState(graph);
    for (const id of ids) {
      const parents = graph.get(id);
      graph.delete(id);
      state.heads.delete(id);
      if (state.children.has(id)) {
        state.missing.add(id);
        await this.#checkMissing(state, graph, id);
      }
      for (const parent of parents) {
        const children = state.children.get(parent);
        children.delete(id);
        if (children.size === 0) {
          state.children.delete(parent);
          state.missing.delete(parent);
          state.required.delete(parent);
          if (graph.has(parent)) state.heads.add(parent);
        } else if (state.required.has(parent)) {
          await this.#checkMissing(state, graph, parent);
        }
      }
      await this.#change({ id, resource }, null, {
        clock: this.#meta.clock,
        heads: state,
      });
    }
  }

  async #writeJournal(name, raw) {
    try {
      await this.#write('sync', name, raw);
      return true;
    } catch {
      return false;
    }
  }

  async #readRecord(key, id, headerOnly = false) {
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
    if (id === undefined) {
      const actual = await calculateHash(record.id);
      if (actual !== key) throw new Error(`Corrupt record ID ${record.id}`);
    } else if (record.id !== id) {
      throw new Error(`Corrupt record ID ${record.id}`);
    }
    if (!headerOnly) {
      const revision = validState(record) ? await recordRevision(record) : null;
      if (revision !== record.revision) {
        throw new Error(`Corrupt materialized record ${record.id}`);
      }
    }
    return record;
  }

  #stable(shard, digest) {
    this.#check();
    return (
      this.#active?.shard !== shard && this.#meta.indexes[shard] === digest
    );
  }

  async #stableRead(shard, read, accept = () => {}, trackPosition = false) {
    for (;;) {
      this.#check();
      const active = this.#active;
      if (active?.shard === shard) {
        await active.done;
        continue;
      }
      const digest = this.#meta.indexes[shard];
      const generation = this.#meta.generation;
      const stable = () =>
        this.#stable(shard, digest) &&
        (!trackPosition || generation === this.#meta.generation);
      let value;
      try {
        value = await read(digest);
      } catch (error) {
        if (stable()) throw error;
        continue;
      }
      if (stable()) {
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
    const { entries } = await this.#rebuildShard(
      shard,
      this.#meta.generation,
      digest,
    );
    return entries;
  }

  async #rebuildShard(shard, generation, expected) {
    const entries = await this.#scan(shard, generation);
    const raw = encode(entries, this.#indexBytes);
    const digest = await calculateHash(raw);
    if (expected !== undefined && digest !== expected) {
      throw new Error(`Records do not match committed index ${shard}`);
    }
    await this.#write('indexes', fileOf(shard), raw);
    return { entries, digest };
  }

  async #scan(shard, generation) {
    const prefix = `records/${shard}`;
    const entries = [];
    for await (const part of fsi.entries(this.#dir(prefix))) {
      if (!PARTITION.test(part)) continue;
      for await (const name of fsi.entries(this.#dir(`${prefix}/${part}`))) {
        if (!RECORD_FILE.test(name) || !name.startsWith(shard + part)) continue;
        const record = await this.#readRecord(
          name.slice(0, -5),
          undefined,
          true,
        );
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

module.exports = { RecordFiles, BATCH_LIMIT };
