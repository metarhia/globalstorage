'use strict';

const { Emitter } = require('metautil');

const { BinaryFiles } = require('./binary-files.js');
const {
  assign,
  diff,
  increment,
  isDelta,
  isJson,
  latestTime,
  materialize,
  merge,
} = require('./crdt.js');
const { RecordFiles, BATCH_LIMIT } = require('./record-files.js');
const { RecordQuery, isSyncCursor } = require('./record-query.js');
const { Permissions } = require('./permissions.js');
const {
  canonicalize,
  isRecordId,
  recordRevision,
  validRecordIdentity,
  validState,
} = require('./record-state.js');
const { RevisionRecords, isVersionBody } = require('./revision-records.js');
const { report } = require('./utils.js');

const EMPTY_STATE = Object.freeze({});
const readAll = () => true;
const permits = (policy, action, record) =>
  policy.permissions instanceof Permissions &&
  policy.permissions.allows(action, record, true);
const SYNC_PAGE = 32;
const MAX_FUTURE_CLOCK = 24 * 60 * 60 * 1000;
const SYNC_BYTES = 2 * 1024 * 1024;
const syncEncoder = new TextEncoder();
const binaryKey = ({ namespace, digest }) => `${namespace}:${digest}`;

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

const journalEntry = async (record, previous) => {
  if (!record.sync) return null;
  const wire = wireRecord(record);
  if (record.strategy === 'mutable' && !record.deleted && previous?.sync) {
    wire.state = diff(previous.state, record.state);
    wire.delta = true;
    wire.revision = await recordRevision(wire);
  }
  return wire;
};

const validateFields = (fields) => {
  if (!fields || Array.isArray(fields) || !isJson(fields, 0)) {
    throw new TypeError('Record fields must be JSON values');
  }
  if (typeof fields !== 'object') throw new TypeError('Invalid record fields');
};

class Replica extends Emitter {
  #files;
  #revisions;
  #binary;
  #schema;
  #validate;
  #opening = null;
  #clock = 0;
  #queue = Promise.resolve();
  #queued = 0;
  #closed = false;
  binary;
  revisions;

  constructor(options) {
    super();
    const {
      path,
      strategy = {},
      validate = () => true,
      cacheSize = 64,
      recordBytes,
      recent,
      revisions,
      binary,
    } = options ?? {};
    this.#files = new RecordFiles(path, recent, {
      cacheSize,
      recordBytes,
      validate: async (record) => {
        const revision = validState(record, isVersionBody)
          ? await recordRevision(record)
          : null;
        if (revision !== record.revision) {
          throw new Error(`Corrupt materialized record ${record.id}`);
        }
      },
    });
    this.#revisions = new RevisionRecords({
      get: (id, drafts) =>
        drafts ? this.#current(id, drafts) : this.#fetch(id),
      headers: (...args) => this.#files.headers(...args),
      heads: (resource) => this.#files.revisionHeads(resource),
      stage: (record, previous, drafts) =>
        this.#stage(record, previous, drafts),
      prune: (resource, ids) => this.#files.prune(resource, ids),
      options: revisions,
    });
    this.revisions = Object.freeze({
      history: (id) => this.#revisionHistory(id),
      merge: (id, parents, policy) => this.#mergeRevisions(id, parents, policy),
      compact: (id, options) => {
        const input = structuredClone(options);
        return this.#run(() => this.#revisions.compact(id, input));
      },
    });
    this.#binary = new BinaryFiles(path, {
      ...binary,
      ready: () => this.#opening ?? this.open(),
    });
    this.binary = Object.freeze({
      open: (options) => this.#openBinary(options),
      publish: (file, command, policy) =>
        this.#publishBinary(file, command, policy),
      link: (source, command, authorize) =>
        this.#linkBinary(source, command, authorize),
      pin: (reference, pinned) => this.#binary.pin(reference, pinned),
      evict: (reference, { remote } = {}) =>
        remote === true
          ? this.#binary.evict(reference)
          : Promise.resolve(false),
      discard: (reference) => this.#discardBinary(reference),
      gc: () => this.#gcBinary(),
    });
    this.#schema = new Map(Object.entries(strategy));
    this.#validate = validate;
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
    return this;
  }

  async close() {
    this.#closed = true;
    await this.#opening?.catch(() => {});
    await this.#queue;
    await this.#binary.close();
    await this.#files.close();
  }

  async get(id) {
    const record = await this.read(id);
    return record?.data ?? null;
  }

  async state(id) {
    await this.open();
    const record = await this.#revisions.current(await this.#fetch(id));
    return record ? structuredClone(record.state) : null;
  }

  async read(id) {
    await this.open();
    const record = await this.#fetch(id);
    return this.#revisions.project(record);
  }

  async query(options = {}, authorize = readAll) {
    await this.open();
    const query = new RecordQuery(options);
    // A caller-supplied predicate may examine all eligible records.
    const local = authorize === readAll;
    let key = '';
    for (;;) {
      const headers = await this.#files.headers(key, 256, query.entity);
      if (headers.length === 0) break;
      for (const header of headers) {
        if (!query.includes(header)) continue;
        if (local && query.canSkipBody(header)) continue;
        const record = await this.#fetch(header.id);
        if (!record || record.evicted || !query.includes(record)) continue;
        const view = await this.#revisions.project(record);
        if (!view) continue;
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

  async *#revisionHistory(id) {
    await this.open();
    yield* this.#revisions.history(id);
  }

  #mergeRevisions(id, parents, policy) {
    const predecessors = structuredClone(parents);
    return this.#run(async () => {
      const drafts = new Map();
      const merged = await this.#revisions.merge(id, predecessors, drafts);
      if (merged === null) return null;
      const changes = await this.#commit(drafts, '', policy);
      const view = changes.find((record) => record.id === merged.id);
      return view ?? this.#revisions.project(await this.#fetch(merged.id));
    });
  }

  async #openBinary(options) {
    if (options.record === undefined) return this.#binary.open(options);
    const { record, authorize, permissions } = options;
    const reference = await this.#binaryReference(
      record,
      authorize,
      permissions,
    );
    const signals = [options.signal, permissions?.signal].filter(Boolean);
    return this.#binary.open({ reference, signal: AbortSignal.any(signals) });
  }

  async #publishBinary(file, command, { signal, confirm, permissions } = {}) {
    await this.open();
    const input = structuredClone(command);
    const allowed = (namespace) => {
      if (
        permissions &&
        !permissions.allows('write', { ...input, namespace })
      ) {
        throw new Error('Binary publication was denied');
      }
    };
    if (permissions) {
      signal = signal
        ? AbortSignal.any([signal, permissions.signal])
        : permissions.signal;
      allowed((await file.progress()).namespace);
    }
    const { namespace, digest, size } = await file.seal({ signal });
    allowed(namespace);
    return this.#run(async () => {
      signal?.throwIfAborted();
      const op =
        this.#schema.get(input.entity) === 'versioned' ? 'revise' : 'assign';
      const fields = { ...input.fields, binary: { namespace, digest, size } };
      const drafts = new Map();
      await this.#local({ ...input, op, fields }, drafts);
      const changes = await this.#commit(drafts, '', { signal, confirm });
      await file.complete();
      return changes.find((record) => record.id === input.id);
    });
  }

  #linkBinary(source, command, authorize) {
    if (typeof authorize !== 'function') {
      throw new TypeError('Binary links require source authorization');
    }
    const input = structuredClone(command);
    return this.#run(async () => {
      const record = await this.#fetch(source);
      const view = await this.#revisions.project(record);
      const binary = view?.data?.binary;
      const allowed = binary ? await authorize(view) : false;
      if (!allowed) {
        throw new Error('Binary resource is unavailable');
      }
      const file = await this.#binary.open({ reference: binary });
      try {
        const drafts = new Map();
        await this.#local(
          { ...input, op: 'assign', fields: { ...input.fields, binary } },
          drafts,
        );
        const [linked] = await this.#commit(drafts, '');
        return linked;
      } finally {
        await file.close();
      }
    });
  }

  async #binaryReference(id, authorize, permissions) {
    const view = await this.read(id);
    const reference = view?.data?.binary;
    const authorized =
      reference &&
      permissions instanceof Permissions &&
      permissions.allows('read', { ...view, namespace: reference.namespace });
    const allowed =
      reference &&
      (permissions ? authorized : true) &&
      (authorize ? await authorize(view) : permissions !== undefined);
    if (!allowed) {
      throw new Error('Binary resource is unavailable');
    }
    return reference;
  }

  async *#binaryReferences() {
    let cursor = '';
    for (;;) {
      const headers = await this.#files.headers(cursor, 256);
      if (headers.length === 0) return;
      for (const { id } of headers) {
        const record = await this.#fetch(id);
        if (!record || record.deleted || record.strategy === 'versioned') {
          continue;
        }
        const view = await this.#revisions.project(record);
        if (!view && record.resource !== undefined) {
          yield null;
          return;
        }
        const binary = view?.data?.binary;
        if (binary) yield binaryKey(binary);
      }
      cursor = headers.at(-1).key;
    }
  }

  #discardBinary(reference) {
    const { namespace, digest, size } = reference;
    return this.#run(async () => {
      const key = binaryKey(reference);
      for await (const used of this.#binaryReferences()) {
        if (used === null || used === key) return false;
      }
      return this.#binary.evict({ namespace, digest, size });
    });
  }

  #gcBinary() {
    return this.#run(async () => {
      const reachable = new Set();
      for await (const key of this.#binaryReferences()) {
        if (key === null) return this.#binary.gc(() => true);
        reachable.add(key);
      }
      return this.#binary.gc((reference) => reachable.has(binaryKey(reference)));
    });
  }

  mutate(commands, policy) {
    if (!Array.isArray(commands) || commands.length > BATCH_LIMIT) {
      throw new RangeError('Invalid mutation batch size');
    }
    const input = structuredClone(commands);
    return this.#run(async () => {
      const changes = new Map();
      for (const command of input) {
        const drafts = new Map();
        await this.#local(command, drafts);
        for (const change of await this.#commit(drafts, '', policy)) {
          changes.set(change.id, change);
        }
      }
      return [...changes.values()];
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

  #fetch(id) {
    return this.#files.get(id);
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
    const strategy = this.#schema.get(entity) ?? 'mutable';
    const identity = { id, entity, scope, strategy };
    if (
      !validRecordIdentity(identity) ||
      (current && !sameIdentity(identity, current))
    ) {
      throw new TypeError('Record identity does not match the schema');
    }
    if (expectedRevision !== undefined) {
      const view = await this.#revisions.current(current, drafts);
      if (expectedRevision !== (view?.revision ?? null)) {
        throw new Error('Record revision changed');
      }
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
    }
    if (op === 'revise') {
      await this.#revisions.revise(command, current, record, drafts);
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
      }
    } else if (op !== 'delete' && op !== 'policy') {
      if (strategy === 'versioned') {
        throw new Error('Use a revision for versioned records');
      }
      if (strategy === 'immutable') {
        if (op === 'assign') {
          validateFields(command.fields);
        } else if (op !== 'join' || !isDelta(command.delta)) {
          throw new TypeError('Invalid immutable mutation');
        }
        const fields =
          op === 'assign' ? command.fields : materialize(command.delta);
        record.state = canonicalize(fields);
      } else {
        const data = this.#changeOf(command, record);
        if (!isDelta(data)) throw new TypeError('Invalid record delta');
        record.state = canonicalize(merge(record.state, data));
      }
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

  async #stage(record, previous, drafts) {
    if (!validState(record, isVersionBody)) {
      throw new TypeError('Invalid record state');
    }
    const valid = await this.#validate(structuredClone(wireRecord(record)));
    if (!valid) {
      throw new TypeError('Record failed application validation');
    }
    const time = record.strategy === 'mutable' ? latestTime(record.state) : 0;
    if (!Number.isSafeInteger(time)) {
      throw new RangeError('Invalid record clock');
    }
    this.#clock = Math.max(time, this.#clock);
    const earlier = drafts.get(record.id);
    drafts.set(record.id, {
      record,
      previous: earlier ? earlier.previous : previous,
    });
  }

  async #commit(drafts, origin, policy) {
    const results = new Map();
    const committed = new Map();
    const views = new Map();
    try {
      for (const { record, previous } of drafts.values()) {
        if (
          !previous?.evicted &&
          record.revision === previous?.revision &&
          record.sync === previous.sync &&
          !record.evicted
        ) {
          results.set(record.id, previous);
          continue;
        }
        const journal = await journalEntry(record, previous);
        const written = await this.#files.commit(
          record,
          this.#clock,
          journal,
          policy,
        );
        results.set(written.id, written);
        committed.set(written.id, written);
        if (written.resource !== undefined) {
          const owner = await this.#fetch(written.resource);
          if (owner) {
            results.set(owner.id, owner);
            committed.set(owner.id, owner);
          }
        }
      }
      for (const [id, record] of results) {
        views.set(id, await this.#revisions.project(record));
      }
      return [...views.values()].filter(Boolean);
    } finally {
      const changes = [];
      for (const [id, record] of committed) {
        const view = views.has(id)
          ? views.get(id)
          : await this.#revisions.project(record);
        if (view) changes.push(view);
      }
      if (changes.length > 0) {
        const event = { changes, position: this.position, origin };
        report(this.emit('change', structuredClone(event)), this);
      }
    }
  }

  async exchange(cursor, policy) {
    await this.open();
    if (!(policy?.permissions instanceof Permissions)) {
      throw new Error('An outbound selection policy is required');
    }
    const isCurrent = () =>
      !policy.signal?.aborted && !policy.permissions.signal.aborted;
    const { mode = 'recent', key = '', position = 0 } = cursor ?? {};
    let { horizon = this.position } = cursor ?? {};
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
      const records = [];
      let bytes = 2;
      let at = position;
      const end = Math.min(position + SYNC_PAGE, horizon);
      while (at < end) {
        const page = await this.#files.recent(at, horizon);
        if (page === null) break;
        const [entry] = page;
        if (entry) {
          const record = await this.#fetch(entry.id);
          const encoded = record
            ? await this.#outbound(record, policy, entry)
            : null;
          if (encoded !== null) {
            const size = syncSize(encoded) + 1;
            if (bytes + size > SYNC_BYTES) {
              if (bytes === 2) {
                throw new RangeError('Encoded record exceeds sync page size');
              }
              break;
            }
            bytes += size;
            records.push(encoded);
          }
        }
        at++;
      }
      if (at > position || at === horizon) {
        return deltaPage(records, at, horizon, isCurrent);
      }
      horizon = this.position;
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
    const end = this.position;
    const next = more
      ? { position, horizon, key: last, mode: 'state' }
      : { position: horizon, horizon: end, key: '', mode: 'recent' };
    return { records, cursor: next, more: more || end > horizon, isCurrent };
  }

  async #outbound(record, policy, change) {
    if (policy.signal?.aborted) throw policy.signal.reason;
    if (!permits(policy, 'read', record)) return null;
    const eligible = await this.#canExchange(record);
    if (!eligible) return null;
    const source = wireRecord(record);
    const allowed = policy.authorize
      ? await policy.authorize(structuredClone(source))
      : true;
    if (!allowed) return null;
    policy.signal?.throwIfAborted();
    policy.permissions.signal.throwIfAborted();
    return structuredClone(change ?? source);
  }

  async #canExchange(record) {
    if (!record?.sync) return false;
    if (record.strategy === 'versioned') return record.deleted;
    if (record.resource === undefined) return true;
    const owner = await this.#fetch(record.resource);
    return owner?.sync === true;
  }

  async observable(changes, policy) {
    for (const { id } of changes) {
      policy?.signal?.throwIfAborted();
      const record = await this.#fetch(id);
      const eligible = await this.#canExchange(record);
      if (!eligible) continue;
      if (policy && !permits(policy, 'read', record)) continue;
      if (!policy) return true;
      const allowed = policy.authorize
        ? await policy.authorize(structuredClone(wireRecord(record)))
        : true;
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
    if (!(policy?.permissions instanceof Permissions)) {
      throw new Error('An inbound authorization policy is required');
    }
    const input = structuredClone(envelopes);
    return this.#run(async () => {
      const drafts = new Map();
      for (const envelope of input) {
        if (policy.signal?.aborted) throw policy.signal.reason;
        const decoded = envelope;
        if (
          !validState(decoded, isVersionBody) ||
          (decoded.delta !== undefined &&
            (decoded.delta !== true ||
              decoded.strategy !== 'mutable' ||
              decoded.deleted))
        ) {
          throw new TypeError('Invalid incoming record');
        }
        const record = wireRecord(decoded);
        if (!permits(policy, record.deleted ? 'delete' : 'write', record)) {
          throw new Error('Incoming record was denied');
        }
        if (
          record.strategy === 'mutable' &&
          latestTime(record.state) > Date.now() + MAX_FUTURE_CLOCK
        ) {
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
        const candidate = decoded.delta
          ? await Replica.#joinIncoming(
              record,
              current?.evicted ? null : current,
            )
          : record;
        const decision = policy.authorize
          ? await policy.authorize(structuredClone(candidate), previous)
          : { accept: true, sync: policy.relay === true };
        if (!decision?.accept) throw new Error('Incoming record was denied');
        if (
          current &&
          (!sameIdentity(current, record) || !acceptsIncoming(current))
        ) {
          throw new Error('Incoming record conflicts with local policy');
        }
        const resource = record.resource;
        const strategy = this.#schema.get(record.entity) ?? 'mutable';
        const mode = resource === undefined ? record.strategy : 'versioned';
        if (mode !== strategy) {
          throw new Error('Incoming record strategy does not match schema');
        }
        record.sync =
          current && !current.evicted ? current.sync : decision.sync === true;
        if (!record.sync) record.receiveOnly = true;
        if (resource !== undefined) {
          await this.#revisions.receive(record, current, drafts);
          continue;
        }
        if (strategy === 'versioned' && !record.deleted) continue;
        const next = decoded.delta
          ? { ...candidate, sync: record.sync, receiveOnly: record.receiveOnly }
          : await Replica.#joinIncoming(
              record,
              current?.evicted ? null : current,
            );
        if (next.revision === current?.revision) continue;
        await this.#stage(next, current, drafts);
      }
      if (policy.signal?.aborted) throw policy.signal.reason;
      await policy.confirm?.();
      const signal = policy.signal
        ? AbortSignal.any([policy.signal, policy.permissions.signal])
        : policy.permissions.signal;
      return this.#commit(drafts, policy.origin ?? '', { ...policy, signal });
    });
  }

  static async #joinIncoming(record, current) {
    if (!current) return record;
    if (record.strategy === 'immutable') {
      const content = await recordRevision({ ...record, deleted: false });
      const previous = await recordRevision({ ...current, deleted: false });
      if (content !== previous) {
        throw new Error('Conflicting immutable payload');
      }
      return current.deleted ? current : record;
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
