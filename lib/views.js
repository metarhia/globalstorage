'use strict';

const { isUuid, copyJson, RESERVED_KEYS } = require('./format.js');
const { codedError } = require('./format.js');
const { lockedError } = require('./keys.js');

const VIEW_EVENTS = ['change', 'delete', 'locked'];
const READ_ENTITY_SNAPSHOT = Symbol('read entity snapshot');
const LOCK_VIEW = Symbol('lock view');

const conflictError = (message) => codedError('ECONFLICT', message);

const fieldAccessor = (name, field) => ({
  get() {
    return this.readField(name, field);
  },
  set(value) {
    this.writeField(name, field, value);
  },
  enumerable: true,
  configurable: true,
});

class Reference {
  #storage = null;
  #id = '';
  #entity = '';

  constructor(storage, id, entity) {
    if (!isRecordId(id) || typeof entity !== 'string') {
      throw new TypeError('Invalid reference');
    }
    this.#storage = storage;
    this.#id = id;
    this.#entity = entity;
  }

  get id() {
    return this.#id;
  }

  get entity() {
    return this.#entity;
  }

  async record(options = {}) {
    const view = await this.#storage.record(this.#id, options);
    if (view && view.entity !== this.#entity) return null;
    return view;
  }

  toJSON() {
    return this.#id;
  }
}

const toReference = (storage, field, id) => {
  if (id === undefined) return id;
  if (!isRecordId(id)) return null;
  return new Reference(storage, id, field.reference);
};

class Record {
  #storage = null;
  #id = '';
  #entity = null;
  #revision = '';
  #data = null;
  #pending = new Map();
  #baseRevision = null;
  #listeners = new Map();
  #isDeleted = false;
  #isConflicted = false;
  #isLocked = false;
  #refreshing = null;

  constructor(storage, entity, snapshot) {
    this.#storage = storage;
    this.#entity = entity;
    this.#id = snapshot.id;
    this.#revision = snapshot.revision;
    this.#data = copyJson(snapshot.data);
    this.#defineExtraFields();
  }

  // Schema fields live on the entity prototype; schema-free keys on instance
  #defineExtraFields() {
    const keys = Object.keys(this.#data ?? {});
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i];
      const isKnown = this.#entity.fields.has(key) || key in this;
      if (!isKnown) Object.defineProperty(this, key, fieldAccessor(key, null));
    }
  }

  get id() {
    return this.#id;
  }

  get entity() {
    return this.#entity.name;
  }

  get $type() {
    return this.#entity.name;
  }

  get revision() {
    return this.#revision;
  }

  get isDeleted() {
    return this.#isDeleted;
  }

  #assertResolved() {
    this.#assertOpen();
    if (this.#isConflicted) {
      throw conflictError(`Record ${this.#id} has competing heads`);
    }
  }

  // A view locked with its store holds no record data: the app reads a new
  // view after unlock
  #assertOpen() {
    if (this.#isLocked) throw lockedError();
  }

  readField(name, field) {
    this.#assertResolved();
    const value = this.#pending.has(name)
      ? this.#pending.get(name).value
      : this.#data?.[name];
    if (!field?.reference) {
      // Stored and pending values are already canonical JSON: copy only objects
      const isObject = typeof value === 'object' && value !== null;
      return isObject ? copyJson(value) : value;
    }
    if (!field.many || value === null || value === undefined) {
      return toReference(this.#storage, field, value);
    }
    return value.map((id) => toReference(this.#storage, field, id));
  }

  writeField(name, field, value) {
    this.#assertOpen();
    if (this.#isDeleted) {
      throw codedError('ENOTFOUND', `Record ${this.#id} is deleted`);
    }
    if (
      typeof name !== 'string' ||
      name === '$type' ||
      RESERVED_KEYS.includes(name)
    ) {
      throw new TypeError('Invalid record field');
    }
    let next = value;
    if (field?.reference && value !== null && value !== undefined) {
      if (field.many && !Array.isArray(value)) {
        throw new TypeError('Expected an array of references');
      }
      const convert = (item) => {
        if (isRecordId(item)) return item;
        const isReference = item instanceof Reference || item instanceof Record;
        if (isReference && item.entity === field.reference) return item.id;
        throw new TypeError('Expected a record, reference or id');
      };
      next = field.many ? value.map(convert) : convert(value);
    }
    const assigned = next === undefined ? undefined : copyJson(next);
    if (this.#pending.size === 0) this.#baseRevision = this.#revision;
    this.#pending.set(name, { value: assigned });
  }

  data() {
    this.#assertResolved();
    const result = { ...this.#data };
    for (const [key, { value }] of this.#pending) {
      if (value === undefined) delete result[key];
      else result[key] = value;
    }
    return copyJson(result);
  }

  delta() {
    this.#assertOpen();
    const result = {};
    for (const entry of this.#pending) {
      const { value } = entry[1];
      result[entry[0]] = value === undefined ? undefined : copyJson(value);
    }
    return result;
  }

  async save() {
    this.#assertResolved();
    if (this.#pending.size === 0) return this.#revision;
    const snapshot = new Map(this.#pending);
    // Pending values are private copies, and storage copies what it keeps
    const delta = {};
    for (const [name, { value }] of snapshot) delta[name] = value;
    const options = { revision: this.#baseRevision, entity: this.entity };
    const revision = await this.#storage.update(this.#id, delta, options);
    if (revision === false) {
      throw conflictError(`Record ${this.#id} changed concurrently`);
    }
    for (const entry of snapshot) {
      const name = entry[0];
      const isUnchanged = this.#pending.get(name) === entry[1];
      if (isUnchanged) this.#pending.delete(name);
    }
    this.#baseRevision = this.#pending.size === 0 ? null : revision;
    return revision;
  }

  async delete() {
    const options = { entity: this.entity, revision: this.#revision };
    return this.#storage.delete(this.#id, options);
  }

  async refresh(options = {}) {
    this.#assertOpen();
    const { signal } = options;
    const storage = this.#storage;
    const pending = storage[READ_ENTITY_SNAPSHOT](
      this.#id,
      this.entity,
      signal,
    );
    this.#refreshing = pending;
    try {
      const snapshot = await pending;
      if (this.#refreshing !== pending) return;
      // The snapshot contains a private copy for the view to keep.
      if (snapshot) this.#applySnapshot(snapshot, undefined, (data) => data);
      else this.applyDelete();
    } catch (error) {
      if (this.#refreshing === pending && error?.code === 'ECONFLICT') {
        this.#isConflicted = true;
      }
      throw error;
    } finally {
      if (this.#refreshing === pending) this.#refreshing = null;
    }
  }

  applyCommit(snapshot, event) {
    this.#refreshing = null;
    this.#applySnapshot(snapshot, event, copyJson);
  }

  #applySnapshot(snapshot, event, own) {
    const isConflicted =
      this.#entity.strategy === 'versioned' &&
      (snapshot.data === null || snapshot.heads?.length > 1);
    const isCurrent =
      this.#revision === snapshot.revision &&
      this.#isConflicted === isConflicted &&
      !this.#isDeleted;
    if (isCurrent) return;
    this.#isDeleted = false;
    this.#isConflicted = isConflicted;
    this.#revision = snapshot.revision;
    this.#data = isConflicted ? null : own(snapshot.data);
    this.#defineExtraFields();
    this.#emit(
      'change',
      event ?? { id: this.#id, revision: snapshot.revision },
    );
  }

  applyDelete(event) {
    this.#refreshing = null;
    if (this.#isDeleted) return;
    this.#isDeleted = true;
    this.#isConflicted = false;
    this.#data = null;
    this.#pending.clear();
    this.#baseRevision = null;
    this.#emit('delete', event ?? { id: this.#id });
  }

  on(name, listener) {
    if (!VIEW_EVENTS.includes(name)) {
      throw new TypeError(`Unknown event ${name}`);
    }
    if (typeof listener !== 'function') throw new TypeError('Invalid listener');
    let listeners = this.#listeners.get(name);
    if (!listeners) {
      listeners = new Set();
      this.#listeners.set(name, listeners);
    }
    listeners.add(listener);
    return this;
  }

  off(name, listener) {
    if (listener) this.#listeners.get(name)?.delete(listener);
    else this.#listeners.delete(name);
    return this;
  }

  dispose() {
    this.#listeners.clear();
    this.#storage.releaseView(this.#id, this);
  }

  // The store locked: drop decrypted and pending data, tell listeners once
  // and stop receiving changes
  [LOCK_VIEW]() {
    if (this.#isLocked) return;
    this.#isLocked = true;
    this.#refreshing = null;
    this.#data = null;
    this.#pending.clear();
    this.#baseRevision = null;
    this.#emit('locked', { id: this.#id });
    this.dispose();
  }

  #emit(name, event) {
    const listeners = this.#listeners.get(name);
    if (!listeners) return;
    for (const listener of listeners) {
      try {
        listener(event);
      } catch (error) {
        queueMicrotask(() => {
          throw error;
        });
      }
    }
  }
}

const viewClasses = new WeakMap();

const viewClassOf = (entity) => {
  let ViewClass = viewClasses.get(entity);
  if (ViewClass) return ViewClass;
  ViewClass = class extends Record {};
  for (const field of entity.fields.values()) {
    const accessor = fieldAccessor(field.name, field);
    Object.defineProperty(ViewClass.prototype, field.name, accessor);
  }
  viewClasses.set(entity, ViewClass);
  return ViewClass;
};

const createView = (storage, entity, snapshot) => {
  const ViewClass = viewClassOf(entity);
  return new ViewClass(storage, entity, snapshot);
};

class Collection {
  #storage = null;
  #name = '';

  constructor(storage, name) {
    this.#storage = storage;
    this.#name = name;
  }

  get name() {
    return this.#name;
  }

  async insert(data, options = {}) {
    const entity = this.#name;
    const id = await this.#storage.insert(data, { ...options, entity });
    return this.#storage.record(id);
  }

  // Whether id is a live record of this collection, for has and delete
  async #owns(id) {
    const meta = await this.#storage.metadata(id);
    return meta?.entity === this.#name && !meta.deleted;
  }

  async get(id) {
    const snapshot = await this.#storage[READ_ENTITY_SNAPSHOT](id, this.#name);
    return snapshot ? snapshot.data : null;
  }

  has(id) {
    return this.#owns(id);
  }

  async set(id, data, options = {}) {
    return this.#storage.set(id, data, { ...options, entity: this.#name });
  }

  async update(id, delta, options = {}) {
    return this.#storage.update(id, delta, { ...options, entity: this.#name });
  }

  async delete(id) {
    const isOwned = await this.#owns(id);
    if (!isOwned) return false;
    const result = await this.#storage.delete(id, { entity: this.#name });
    return result !== false;
  }

  async record(id, options = {}) {
    const view = await this.#storage.record(id, options);
    return view?.entity === this.#name ? view : null;
  }

  query(query = {}) {
    return this.#storage.query({ ...query, entity: this.#name });
  }
}

module.exports = {
  Reference,
  Record,
  Collection,
  createView,
  conflictError,
  READ_ENTITY_SNAPSHOT,
  LOCK_VIEW,
};
