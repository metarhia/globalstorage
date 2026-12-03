'use strict';

const { Emitter } = require('metautil');

const { BinaryFiles } = require('./binary-files.js');
const {
  assign,
  increment,
  isDelta,
  isJson,
  latestTime,
  merge,
} = require('./crdt.js');
const { RecordFiles, BATCH_LIMIT } = require('./record-files.js');
const { RecordQuery, isSyncCursor } = require('./record-query.js');
const {
  PARENT_LIMIT,
  canonicalize,
  isRecordId,
  isRevision,
  recordProjection,
  recordRevision,
  validRecordIdentity,
  validState,
  versionId,
} = require('./record-state.js');
const { report } = require('./utils.js');

const EMPTY_STATE = Object.freeze({});
const readAll = () => true;
const HEAD_STAMP = { time: 0, replica: 'globalstorage-heads' };
const SYNC_PAGE = 32;
const MAX_FUTURE_CLOCK = 24 * 60 * 60 * 1000;
const SYNC_BYTES = 2 * 1024 * 1024;
const syncEncoder = new TextEncoder();

const syncSize = (value) => {
  const raw = JSON.stringify(value);
  if (raw === undefined) throw new TypeError('Invalid sync representation');
  return syncEncoder.encode(raw).byteLength;
};

const sameIdentity = (left, right) =>
  left.id === right.id &&
  left.entity === right.entity &&
  left.scope === right.scope &&
  left.strategy === right.strategy;

const acceptsIncoming = (record) =>
  record.sync || record.evicted || record.receiveOnly;

const wireRecord = (record) => {
  const { id, entity, scope, strategy, revision, state, deleted } = record;
  const wire = { id, entity, scope, strategy, revision, state, deleted };
  if (record.resource !== undefined) wire.resource = record.resource;
  if (record.parents !== undefined) wire.parents = record.parents;
  if (record.provenance !== undefined) wire.provenance = record.provenance;
  return wire;
};

const deltaPage = (records, position, horizon, isCurrent) => ({
  records,
  cursor: { position, horizon, key: '', mode: 'recent' },
  more: position < horizon,
  isCurrent,
});

const validateFields = (fields) => {
  if (!fields || Array.isArray(fields) || !isJson(fields, 0)) {
    throw new TypeError('Record fields must be JSON values');
  }
  if (typeof fields !== 'object') throw new TypeError('Invalid record fields');
};

class Replica extends Emitter {
  #files;
  #binary;
  #schema;
  #validate;
  #cache = new Map();
  #cacheGeneration = 0;
  #cacheSize;
  #loadPolicy;
  #opening = null;
  #clock = 0;
  #queue = Promise.resolve();
  #queued = 0;
  #closed = false;

  constructor(options) {
    super();
    const {
      path,
      strategy = () => 'mutable',
      validate = () => true,
      cacheSize = 64,
      loading = 'lazy',
      recent,
    } = options ?? {};
    if (!Number.isInteger(cacheSize) || cacheSize < 0 || cacheSize > 256) {
      throw new RangeError('Invalid record cache size');
    }
    if (loading !== 'lazy' && loading !== 'eager') {
      throw new TypeError('Invalid loading policy');
    }
    this.#files = new RecordFiles(path, recent);
    this.#binary = new BinaryFiles(path, {
      ready: () => this.#opening ?? this.open(),
    });
    this.#schema = strategy;
    this.#validate = validate;
    this.#cacheSize = cacheSize;
    this.#loadPolicy = loading;
  }

  get id() {
    return this.#files.meta.id;
  }

  get position() {
    return this.#files.meta.generation;
  }

  get clock() {
    return this.#files.meta.clock;
  }

  open() {
    if (this.#closed) throw new Error('Replica is closed');
    this.#opening ??= this.#load();
    return this.#opening;
  }

  async #load() {
    await this.#files.open();
    this.#clock = this.#files.meta.clock;
    try {
      if (this.#loadPolicy === 'eager' && this.#cacheSize > 0) {
        const headers = await this.#files.headers('', this.#cacheSize);
        for (const { id } of headers) await this.#fetch(id);
      }
    } catch (error) {
      await this.#files.close();
      throw error;
    }
    return this;
  }

  async close() {
    this.#closed = true;
    await this.#opening?.catch(() => {});
    await this.#queue;
    await this.#binary.close();
    this.#cache.clear();
    await this.#files.close();
  }

  save() {
    return this.#queue;
  }

  async get(id) {
    const record = await this.read(id);
    return record?.data ?? null;
  }

  async state(id) {
    await this.open();
    const record = await this.#fetch(id);
    return record ? structuredClone(record.state) : null;
  }

  async read(id) {
    await this.open();
    const record = await this.#fetch(id);
    return record && !record.evicted ? recordProjection(record) : null;
  }

  async query(options = {}, authorize = readAll) {
    await this.open();
    const query = new RecordQuery(options);
    // A caller-supplied predicate may examine all eligible records.
    const local = authorize === readAll;
    let key = '';
    for (;;) {
      const headers = await this.#files.headers(key, 256);
      if (headers.length === 0) break;
      for (const header of headers) {
        if (!query.includes(header)) continue;
        if (local && query.canSkipBody(header)) continue;
        const record = await this.#fetch(header.id);
        if (!record || record.evicted || !query.includes(record)) continue;
        const view = recordProjection(record);
        if (await authorize(view)) query.add(view);
      }
      key = headers.at(-1).key;
    }
    return query.result();
  }

  assign(entity, id, fields, options = {}) {
    return this.#one({ ...options, op: 'assign', entity, id, fields });
  }

  increment(entity, id, path, amount = 1, options = {}) {
    return this.#one({ ...options, op: 'increment', entity, id, path, amount });
  }

  async #one(command) {
    const changes = await this.mutate([command]);
    return changes.find(({ id }) => id === command.id) ?? null;
  }

  beginBinary(options) {
    return this.#binary.begin(options);
  }

  appendBinary(transfer, bytes, options) {
    return this.#binary.append(transfer, bytes, options);
  }

  patchBinary(transfer, offset, bytes, options) {
    return this.#binary.patch(transfer, offset, bytes, options);
  }

  writeBinaryChunk(transfer, index, bytes) {
    return this.#binary.writeChunk(transfer, index, bytes);
  }

  resumeBinary(transfer, options) {
    return this.#binary.resume(transfer, options);
  }

  sealBinary(transfer, options) {
    return this.#binary.seal(transfer, options);
  }

  abortBinary(transfer) {
    return this.#binary.abort(transfer);
  }

  readPendingBinary(transfer, options) {
    return this.#binary.readPending(transfer, options);
  }

  async publishBinary(transfer, command, { signal, confirm } = {}) {
    await this.open();
    const input = structuredClone(command);
    const { id } = input;
    const current = await this.#fetch(id);
    if (current?.lastTransfer === transfer) {
      await this.#binary.complete(transfer);
      return recordProjection(current);
    }
    const { namespace, digest, size } = await this.#binary.seal(transfer, {
      signal,
    });
    return this.#run(async () => {
      signal?.throwIfAborted();
      const latest = await this.#fetch(id);
      if (latest?.lastTransfer === transfer) return recordProjection(latest);
      const drafts = new Map();
      const op =
        this.#schema(input.entity) === 'versioned' ? 'revise' : 'assign';
      const fields = { ...input.fields, binary: { namespace, digest, size } };
      await this.#local({ ...input, op, fields }, drafts);
      drafts.get(id).record.lastTransfer = transfer;
      const results = await this.#commit(drafts, '', { signal, confirm });
      await this.#binary.complete(transfer);
      return results.find((record) => record.id === id);
    });
  }

  async *readBinary(id, options, authorize) {
    const reference = await this.#binaryReference(id, authorize);
    yield* this.#binary.read(reference, options);
  }

  linkBinary(source, command, authorize) {
    if (typeof authorize !== 'function') {
      throw new TypeError('Binary links require source authorization');
    }
    const input = structuredClone(command);
    return this.#run(async () => {
      const record = await this.#fetch(source);
      const view = record && !record.evicted ? recordProjection(record) : null;
      const binary = view?.data?.binary;
      const allowed = binary ? await authorize(view) : false;
      if (!allowed) {
        throw new Error('Binary resource is unavailable');
      }
      await this.#binary.manifest(binary);
      const drafts = new Map();
      await this.#local(
        {
          ...input,
          op: 'assign',
          fields: { ...input.fields, binary },
        },
        drafts,
      );
      const [linked] = await this.#commit(drafts, '');
      return linked;
    });
  }

  async binaryManifest(id, authorize) {
    const reference = await this.#binaryReference(id, authorize);
    return this.#binary.manifest(reference);
  }

  async #binaryReference(id, authorize) {
    const view = await this.read(id);
    const reference = view?.data?.binary;
    const available = reference && typeof authorize === 'function';
    const allowed = available ? await authorize(view) : false;
    if (!allowed) {
      throw new Error('Binary resource is unavailable');
    }
    return reference;
  }

  evictUnreferencedBinary(reference) {
    const { namespace, digest, size } = reference;
    return this.#run(async () => {
      let cursor = '';
      for (;;) {
        const headers = await this.#files.headers(cursor, 256);
        if (headers.length === 0) break;
        for (const { id } of headers) {
          const record = await this.#fetch(id);
          if (record?.deleted) continue;
          const binary = record?.state?.binary?.$lww?.value;
          if (binary?.namespace === namespace && binary?.digest === digest) {
            return false;
          }
        }
        cursor = headers.at(-1).key;
      }
      return this.#binary.evict({ namespace, digest, size });
    });
  }

  mutate(commands, policy) {
    if (!Array.isArray(commands) || commands.length > BATCH_LIMIT) {
      throw new RangeError('Invalid mutation batch size');
    }
    const input = structuredClone(commands);
    return this.#run(async () => {
      const drafts = new Map();
      for (const command of input) await this.#local(command, drafts);
      return this.#commit(drafts, '', policy);
    });
  }

  #run(action) {
    if (this.#queued >= 128) {
      return Promise.reject(new Error('Replica mutation queue is full'));
    }
    const opening = this.open();
    this.#queued++;
    const pending = this.#queue.then(async () => {
      try {
        await opening;
        return await action();
      } finally {
        this.#queued--;
      }
    });
    this.#queue = pending.catch(() => {});
    return pending;
  }

  async #fetch(id) {
    if (this.#files.error) throw this.#files.error;
    const before = this.position;
    if (this.#cacheGeneration !== before) {
      this.#cache.clear();
      this.#cacheGeneration = before;
    }
    if (this.#cache.has(id)) {
      const value = this.#cache.get(id);
      this.#remember(id, value);
      return value;
    }
    const record = await this.#files.get(id);
    if (record) {
      const revision = validState(record) ? await recordRevision(record) : null;
      if (revision === null || revision !== record.revision) {
        throw new Error(`Corrupt materialized record ${id}`);
      }
    }
    if (this.position === before) this.#remember(id, record);
    return record;
  }

  #remember(id, record) {
    this.#cache.delete(id);
    if (record === null || this.#cacheSize === 0) return;
    this.#cache.set(id, record);
    if (this.#cache.size > this.#cacheSize) {
      this.#cache.delete(this.#cache.keys().next().value);
    }
  }

  async #current(id, drafts) {
    return drafts.has(id) ? drafts.get(id).record : this.#fetch(id);
  }

  #stamp() {
    const time = Math.max(Date.now(), this.#clock + 1);
    if (!Number.isSafeInteger(time)) {
      throw new RangeError('Replica clock overflow');
    }
    this.#clock = time;
    return { time, replica: this.id };
  }

  async #local(command, drafts) {
    const { id, op, entity, scope = '', expectedRevision } = command;
    const current = await this.#current(id, drafts);
    const strategy = this.#schema(entity);
    const identity = { id, entity, scope, strategy };
    if (
      !validRecordIdentity(identity) ||
      (current && !sameIdentity(identity, current))
    ) {
      throw new TypeError('Record identity does not match the schema');
    }
    if (
      expectedRevision !== undefined &&
      expectedRevision !== (current?.revision ?? null)
    ) {
      throw new Error('Record revision changed');
    }

    const { sync = current?.sync ?? false, provenance } = command;
    if (typeof sync !== 'boolean') {
      throw new TypeError('Invalid sync eligibility');
    }
    const deleted = op === 'delete';
    if (current?.deleted) throw new Error('Record has been deleted');
    if (current?.resource !== undefined && op !== 'policy') {
      throw new Error('Individual history revisions cannot be rewritten');
    }
    const replacing = op === 'reset-state';
    const evicting = op === 'evict-state';
    if ((deleted || op === 'policy' || replacing || evicting) && !current) {
      throw new Error('Record does not exist');
    }

    const record = {
      ...identity,
      sync,
      deleted,
      state: current?.state ?? EMPTY_STATE,
    };
    if (provenance !== undefined) {
      record.provenance = provenance;
    } else if (current?.provenance !== undefined) {
      record.provenance = current.provenance;
    }
    if (current?.resource !== undefined) {
      record.resource = current.resource;
      record.parents = current.parents;
      record.historyComplete = current.historyComplete;
    }
    if (current?.lastTransfer !== undefined) {
      record.lastTransfer = current.lastTransfer;
    }

    if (op === 'revise') {
      await this.#revise(command, current, record, drafts);
      return;
    }
    if (replacing || evicting) {
      if (strategy !== 'mutable' || sync) {
        throw new Error('A rebuilt record must start as local mutable state');
      }
      record.state = EMPTY_STATE;
      delete record.provenance;
      if (evicting) {
        record.evicted = true;
        delete record.lastTransfer;
      }
    } else if (op !== 'delete' && op !== 'policy') {
      if (strategy === 'versioned') {
        throw new Error('Use a revision for versioned records');
      }
      const data = this.#changeOf(command, record);
      record.state = canonicalize(merge(record.state, data));
    }
    record.revision = await recordRevision(record);
    if (
      strategy === 'immutable' &&
      current &&
      !deleted &&
      record.revision !== current.revision
    ) {
      throw new Error('Immutable record already has different content');
    }
    await this.#stage(record, current, drafts);
  }

  #changeOf(command, record) {
    if (command.op === 'assign') {
      validateFields(command.fields);
      return assign(canonicalize(command.fields), this.#stamp());
    }
    if (command.op === 'join' && isDelta(command.delta)) {
      return canonicalize(command.delta);
    }
    if (command.op === 'increment') {
      const { path, amount } = command;
      if (!Array.isArray(path) || path.length === 0 || path.length > 32) {
        throw new TypeError('Invalid counter path');
      }
      if (!path.every(isRecordId) || !Number.isSafeInteger(amount)) {
        throw new TypeError('Invalid counter increment');
      }
      return increment(record.state, path, amount, this.id);
    }
    throw new TypeError('Invalid record mutation');
  }

  async #revise(command, current, record, drafts) {
    if (record.strategy !== 'versioned') {
      throw new Error('Record is not versioned');
    }
    const heads = current?.state.heads?.$lww.value ?? [];
    const { fields, parents = heads } = command;
    validateFields(fields);
    if (!Array.isArray(parents) || parents.length > PARENT_LIMIT) {
      throw new TypeError('Invalid version predecessors');
    }
    if (
      (current && parents.length === 0) ||
      (!current && parents.length !== 0)
    ) {
      throw new Error('Revision predecessors do not match resource history');
    }
    if (
      new Set(parents).size !== parents.length ||
      !parents.every(isRevision)
    ) {
      throw new TypeError('Invalid version predecessors');
    }
    for (const parent of parents) {
      const previous = await this.#current(parent, drafts);
      if (!previous || previous.resource !== record.id || previous.deleted) {
        throw new Error('Revision predecessor does not belong to the resource');
      }
    }

    const stamp = this.#stamp();
    const state = assign(canonicalize(fields), stamp);
    const ordered = parents.slice().sort();
    const id = await versionId(record.id, ordered, record.provenance, state);
    const { entity, scope, sync, provenance } = record;
    const version = {
      id,
      entity,
      scope,
      state,
      sync,
      strategy: 'immutable',
      resource: record.id,
      parents: ordered,
      historyComplete: true,
      deleted: false,
    };
    if (provenance !== undefined) version.provenance = provenance;
    version.revision = await recordRevision(version);
    await this.#stage(version, await this.#current(id, drafts), drafts);

    const next = heads
      .filter((head) => !parents.includes(head))
      .concat(id)
      .sort();
    record.state = assign({ heads: next }, HEAD_STAMP);
    record.revision = await recordRevision(record);
    await this.#stage(record, current, drafts);
  }

  async #stage(record, previous, drafts) {
    if (!validState(record)) throw new TypeError('Invalid record state');
    const valid = await this.#validate(structuredClone(wireRecord(record)));
    if (!valid) {
      throw new TypeError('Record failed application validation');
    }
    const time = latestTime(record.state);
    if (!Number.isSafeInteger(time)) {
      throw new RangeError('Invalid record clock');
    }
    this.#clock = Math.max(time, this.#clock);
    const earlier = drafts.get(record.id);
    const expectedGeneration =
      earlier?.expectedGeneration ?? previous?.generation ?? 0;
    drafts.set(record.id, { record, expectedGeneration });
  }

  async #commit(drafts, origin, policy) {
    if (drafts.size === 0) return [];
    const writes = [...drafts.values()];
    const recent = writes
      .map(({ record }) => record)
      .filter(({ sync }) => sync)
      .map(wireRecord);
    const written = await this.#files.commit(
      writes,
      this.#clock,
      recent,
      policy,
    );
    this.#cache.clear();
    this.#cacheGeneration = this.position;
    for (const record of written) this.#remember(record.id, record);
    const changes = written.map(recordProjection);
    const event = {
      changes: structuredClone(changes),
      position: this.position,
      origin,
    };
    report(this.emit('change', event), this);
    return changes;
  }

  async exchange(cursor, policy) {
    await this.open();
    if (!policy || typeof policy.authorize !== 'function') {
      throw new Error('An outbound selection policy is required');
    }
    const generation = this.position;
    const isCurrent = () =>
      this.position === generation && !policy.signal?.aborted;
    const {
      mode = 'recent',
      key = '',
      position = 0,
      horizon = this.position,
    } = cursor ?? {};
    if (
      (mode !== 'recent' && mode !== 'state') ||
      !isSyncCursor(key) ||
      !Number.isSafeInteger(position) ||
      position < 0 ||
      !Number.isSafeInteger(horizon) ||
      horizon < position ||
      horizon > this.position
    ) {
      throw new TypeError('Invalid exchange cursor');
    }

    if (mode === 'recent' && position > 0) {
      const recent = await this.#files.recent(position, horizon);
      if (recent !== null) {
        const records = [];
        let bytes = 2;
        for (const cached of recent) {
          const record = await this.#fetch(cached.id);
          if (record?.revision !== cached.revision) continue;
          const encoded = await this.#outbound(record, policy);
          if (encoded === null) continue;
          bytes += syncSize(encoded) + 1;
          if (bytes > SYNC_BYTES) break;
          records.push(encoded);
        }
        if (bytes <= SYNC_BYTES) {
          const positionAfter = Math.min(position + 1, horizon);
          return deltaPage(records, positionAfter, horizon, isCurrent);
        }
      }
    }

    const headers = await this.#files.headers(
      mode === 'recent' ? '' : key,
      SYNC_PAGE,
    );
    const records = [];
    let bytes = 2;
    let last = key;
    let more = headers.length === SYNC_PAGE;
    for (const header of headers) {
      const record = header.sync ? await this.#fetch(header.id) : null;
      const encoded = record ? await this.#outbound(record, policy) : null;
      if (encoded !== null) {
        const size = syncSize(encoded) + 1;
        if (size + 2 > SYNC_BYTES) {
          throw new RangeError('Encoded record exceeds sync page size');
        }
        if (bytes + size > SYNC_BYTES) {
          more = true;
          break;
        }
        records.push(encoded);
        bytes += size;
      }
      last = header.key;
    }
    const next = more
      ? { position, horizon, key: last, mode: 'state' }
      : { position: horizon, horizon, key: '', mode: 'recent' };
    return { records, cursor: next, more, isCurrent };
  }

  async #outbound(record, policy) {
    if (policy.signal?.aborted) throw policy.signal.reason;
    const eligible = await this.#canExchange(record);
    if (!eligible) return null;
    const source = wireRecord(record);
    const allowed = await policy.authorize(structuredClone(source));
    if (!allowed) return null;
    const encoded = policy.encode
      ? await policy.encode(structuredClone(source))
      : source;
    const current = await this.#fetch(record.id);
    if (current?.generation !== record.generation) return null;
    const stillEligible = await this.#canExchange(current);
    if (!stillEligible) return null;
    if (policy.signal?.aborted) throw policy.signal.reason;
    const stillAllowed = await policy.authorize(
      structuredClone(wireRecord(current)),
    );
    if (!stillAllowed) return null;
    return structuredClone(encoded);
  }

  async #canExchange(record) {
    if (!record?.sync) return false;
    if (record.strategy === 'versioned') return record.deleted;
    if (record.resource === undefined) return true;
    if (!record.historyComplete) return false;
    const owner = await this.#fetch(record.resource);
    return owner?.sync === true;
  }

  async observable(changes, policy) {
    for (const { id } of changes) {
      policy.signal?.throwIfAborted();
      const record = await this.#fetch(id);
      const eligible = await this.#canExchange(record);
      if (!eligible) continue;
      const allowed = await policy.authorize(
        structuredClone(wireRecord(record)),
      );
      if (allowed) return true;
    }
    return false;
  }

  receive(envelopes, policy) {
    if (!Array.isArray(envelopes) || envelopes.length > SYNC_PAGE) {
      throw new RangeError('Invalid incoming record batch size');
    }
    if (syncSize(envelopes) > SYNC_BYTES) {
      throw new RangeError('Incoming records exceed sync page size');
    }
    if (!policy || typeof policy.authorize !== 'function') {
      throw new Error('An inbound authorization policy is required');
    }
    const input = structuredClone(envelopes);
    return this.#run(async () => {
      const drafts = new Map();
      const pending = new Set(this.#files.meta.pending);
      for (const envelope of input) {
        if (policy.signal?.aborted) throw policy.signal.reason;
        const decoded = policy.decode
          ? await policy.decode(envelope)
          : envelope;
        if (!validState(decoded)) {
          throw new TypeError('Invalid incoming record');
        }
        const record = wireRecord(decoded);
        if (latestTime(record.state) > Date.now() + MAX_FUTURE_CLOCK) {
          throw new Error('Incoming record clock is too far in the future');
        }
        const expected = await recordRevision(record);
        if (record.revision !== expected) {
          throw new Error('Invalid record revision');
        }
        const current = await this.#current(record.id, drafts);
        const previous =
          current && !current.evicted
            ? structuredClone(wireRecord(current))
            : null;
        const decision = await policy.authorize(
          structuredClone(record),
          previous,
        );
        if (!decision?.accept) throw new Error('Incoming record was denied');
        if (
          current &&
          (!sameIdentity(current, record) || !acceptsIncoming(current))
        ) {
          throw new Error('Incoming record conflicts with local policy');
        }
        const resource = record.resource;
        const strategy = this.#schema(record.entity);
        const mode = resource === undefined ? record.strategy : 'versioned';
        if (mode !== strategy) {
          throw new Error('Incoming record strategy does not match schema');
        }
        record.sync =
          current && !current.evicted ? current.sync : decision.sync === true;
        if (!record.sync) record.receiveOnly = true;
        if (resource !== undefined) {
          await this.#receiveVersion(record, current, drafts, pending);
          continue;
        }
        if (strategy === 'versioned' && !record.deleted) continue;
        const next = await Replica.#joinIncoming(
          record,
          current?.evicted ? null : current,
        );
        if (next.revision === current?.revision) continue;
        await this.#stage(next, current, drafts);
      }
      await this.#resolveVersions(pending, drafts);
      if (policy.signal?.aborted) throw policy.signal.reason;
      await policy.confirm?.();
      return this.#commit(drafts, policy.origin ?? '', policy);
    });
  }

  async #receiveVersion(record, current, drafts, pending) {
    const { resource, parents, provenance, state, id, entity, scope } = record;
    const expected = await versionId(resource, parents, provenance, state);
    if (id !== expected || record.deleted) {
      throw new Error('Invalid history revision');
    }
    const root = await this.#current(resource, drafts);
    if (
      root &&
      (!acceptsIncoming(root) ||
        root.entity !== entity ||
        root.scope !== scope ||
        root.strategy !== 'versioned')
    ) {
      throw new Error('History revision conflicts with its resource');
    }
    if (current) return;
    record.historyComplete = false;
    await this.#stage(record, current, drafts);
    pending.add(id);
  }

  async #resolveVersions(pending, drafts) {
    let advanced = true;
    while (advanced) {
      advanced = false;
      for (const id of pending) {
        const version = await this.#current(id, drafts);
        if (!version || version.resource === undefined) {
          throw new Error('Missing unresolved revision');
        }
        const previous = await this.#current(version.resource, drafts);
        const needed =
          Number(!drafts.has(id)) + Number(!drafts.has(version.resource));
        if (drafts.size + needed > BATCH_LIMIT) continue;
        const parentsKnown = await this.#parentsKnown(version, drafts);
        if (!parentsKnown) continue;
        const heads = previous?.state.heads?.$lww.value ?? [];
        const next = heads.filter((head) => !version.parents.includes(head));
        next.push(id);
        next.sort();
        const root = {
          id: version.resource,
          entity: version.entity,
          scope: version.scope,
          strategy: 'versioned',
          sync: previous?.sync ?? version.sync,
          deleted: previous?.deleted ?? false,
          state: assign({ heads: next }, HEAD_STAMP),
        };
        const receiveOnly = previous
          ? previous.receiveOnly
          : version.receiveOnly;
        if (!root.sync && receiveOnly) {
          root.receiveOnly = true;
        }
        if (previous?.provenance !== undefined) {
          root.provenance = previous.provenance;
        }
        root.revision = await recordRevision(root);
        await this.#stage(root, previous, drafts);
        await this.#stage(
          { ...version, historyComplete: true },
          version,
          drafts,
        );
        pending.delete(id);
        advanced = true;
      }
    }
  }

  async #parentsKnown(version, drafts) {
    for (const id of version.parents) {
      const parent = await this.#current(id, drafts);
      if (!parent || !parent.historyComplete) return false;
      if (
        parent.resource !== version.resource ||
        parent.entity !== version.entity ||
        parent.scope !== version.scope ||
        parent.deleted
      ) {
        throw new Error('History predecessor does not share the resource');
      }
    }
    return true;
  }

  static async #joinIncoming(record, current) {
    if (!current) return record;
    if (record.strategy === 'immutable') {
      const content = await recordRevision({ ...record, deleted: false });
      const previous = await recordRevision({ ...current, deleted: false });
      if (content !== previous) {
        throw new Error('Conflicting immutable payload');
      }
      return current.deleted ? { ...current } : record;
    }
    const state = canonicalize(
      merge(current.state, canonicalize(record.state)),
    );
    const next = {
      ...record,
      state,
      deleted: current.deleted || record.deleted,
    };
    next.revision = await recordRevision(next);
    return next;
  }
}

module.exports = { Replica };
