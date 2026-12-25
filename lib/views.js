'use strict';

const { isPlainObject } = require('metautil');

const { isRecordId, copyJson, RESERVED_KEYS } = require('./format.js');
const { codedError, sameJson, readField, nestedSet } = require('./format.js');
const { lockedError } = require('./keys.js');
const { EDIT_DURATION, isGoneError } = require('./editing.js');

const VIEW_EVENTS = ['change', 'delete', 'locked'];
const READ_ENTITY_SNAPSHOT = Symbol('read entity snapshot');
const LOCK_VIEW = Symbol('lock view');
const OPEN_VIEW_EDIT = Symbol('open view edit');
const CALL_LISTENER = Symbol('call listener');

const conflictError = (message) => codedError('ECONFLICT', message);

// The paths where two values differ, at the granularity of conflict
// paths: objects compare per field, anything else as a whole
const changedPaths = (before, after, place = [], found = []) => {
  if (sameJson(before, after)) return found;
  if (!isPlainObject(before) || !isPlainObject(after)) {
    found.push(place);
    return found;
  }
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  for (const key of keys) {
    const from = readField(before, [key]);
    const to = readField(after, [key]);
    changedPaths(from, to, place.concat(key), found);
  }
  return found;
};

const isPrefix = (short, long) => short.every((key, i) => long[i] === key);

const overlaps = (a, b) =>
  a.length <= b.length ? isPrefix(a, b) : isPrefix(b, a);

// `target` takes the value `source` has at each path, or loses it
const assignPaths = (target, source, paths) => {
  for (const path of paths) {
    let to = target;
    const last = path.length - 1;
    for (let i = 0; i < last; i++) {
      const key = path[i];
      if (!isPlainObject(to[key])) to[key] = {};
      to = to[key];
    }
    const value = readField(source, path);
    if (value === undefined) delete to[path[last]];
    else to[path[last]] = copyJson(value);
  }
  return target;
};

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
  #heads = [];
  // The base of the pending edits: the heads shown when they began
  #editHeads = null;
  // While saves are in flight: the heads shown at the first edit made
  // meanwhile, and the revisions that landed meanwhile
  #saving = 0;
  // Edits made during a save: the heads and data the view showed at the
  // first of them, the fields they changed, and the paths each revision
  // that landed after it changed
  #savingEdit = null;
  #savingShown = null;
  #savingNames = new Set();
  #landed = new Map();
  #rebaseNext = false;
  // Saves run one after another: each reads its snapshot, base and options
  // once every earlier save of the view settled, and one with none before
  // it reads them at once
  #saves = null;
  #isDisposed = false;
  // A versioned view edits through a session on the heads it showed at
  // its first pending change (D11.5); a reservation is a session of its own
  #opening = null;
  #session = null;
  #renewing = false;
  #reservation = null;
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
    this.#heads = snapshot.heads?.slice() ?? [];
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

  #disposedError() {
    return codedError('ECLOSED', `Record view ${this.#id} is disposed`);
  }

  // A view of an encrypted record holds no data once it is locked with its
  // store or disposed: the app reads a new view
  #assertOpen() {
    if (this.#isLocked) throw lockedError();
    if (this.#isDisposed && this.#entity.encrypt) throw this.#disposedError();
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
    if (this.#pending.size === 0) {
      // Competing heads show no value to edit
      this.#assertResolved();
      this.#baseRevision = this.#revision;
      this.#editHeads = this.#heads.slice();
      const isVersioned = this.#entity.strategy === 'versioned';
      if (isVersioned && !this.#isDisposed) this.#prepareEdit(true);
    } else {
      this.#keepAlive();
    }
    if (this.#saving > 0) this.#noteSavingEdit(name);
    this.#pending.set(name, { value: assigned });
  }

  #noteSavingEdit(name) {
    if (!this.#savingEdit) {
      const isShown = !this.#isConflicted;
      this.#savingEdit = isShown ? this.#heads.slice() : this.#editHeads;
      const shown = { ...this.#data };
      for (const [key, { value }] of this.#pending) shown[key] = value;
      this.#savingShown = shown;
    }
    this.#savingNames.add(name);
  }

  // Each change that starts pending edits moves the session to the heads
  // the view shows then (`rebase`), so it never stays on a base this view
  // already saved past. A save makes sure the session is live: an expired
  // or released one opens again on the base of the pending edits, so a
  // concurrent change still conflicts; a base gone meanwhile rejects with
  // ECONFLICT and keeps them. Calls chain, and a save waits for them. A
  // failure stays for that save to report
  #prepareEdit(rebase) {
    const storage = this.#storage;
    this.#editHeads ??= this.#heads.slice();
    const heads = this.#editHeads;
    const previous = this.#opening ?? Promise.resolve(null);
    const opening = previous
      .catch(() => null)
      .then((session) =>
        storage[OPEN_VIEW_EDIT](this.#id, this.entity, heads, session, rebase),
      );
    opening.then(
      (session) => {
        if (this.#opening === opening) this.#session = session;
      },
      () => {
        if (this.#opening === opening) this.#forgetEdit();
      },
    );
    this.#opening = opening;
  }

  #forgetEdit() {
    this.#opening = null;
    this.#session = null;
  }

  // While edits go on, the session renews in its second half, so a long
  // edit keeps its base; a save renews it too
  #keepAlive() {
    const session = this.#session;
    if (!session || this.#renewing) return;
    const remaining = session.expires - Date.now();
    if (remaining <= 0 || remaining > EDIT_DURATION / 2) return;
    this.#renewing = true;
    const done = () => {
      this.#renewing = false;
    };
    session.renew().then(done, done);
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

  // A locked or disposed view never queues a save: it rejects at once
  save() {
    if (this.#isLocked || this.#isDisposed) return this.#saveNow();
    const earlier = this.#saves;
    const run = earlier ? earlier.then(() => this.#saveNow()) : this.#saveNow();
    const settled = run.then(
      () => {},
      () => {},
    );
    this.#saves = settled;
    settled.then(() => {
      if (this.#saves === settled) this.#saves = null;
    });
    return run;
  }

  // A save queued when the view is disposed settles without writing
  async #saveNow() {
    this.#assertResolved();
    if (this.#isDisposed) throw this.#disposedError();
    if (this.#pending.size === 0) return this.#revision;
    const snapshot = new Map(this.#pending);
    // Pending values are private copies, and storage copies what it keeps
    const delta = {};
    for (const [name, { value }] of snapshot) delta[name] = value;
    if (this.#saving === 0) {
      this.#savingEdit = null;
      this.#savingShown = null;
      this.#savingNames.clear();
      this.#landed.clear();
    }
    this.#saving++;
    try {
      const options = await this.#saveOptions();
      const revision = await this.#write(delta, options);
      if (revision === false) {
        throw conflictError(`Record ${this.#id} changed concurrently`);
      }
      for (const entry of snapshot) {
        const name = entry[0];
        const isUnchanged = this.#pending.get(name) === entry[1];
        if (isUnchanged) this.#pending.delete(name);
      }
      this.#baseRevision = this.#pending.size === 0 ? null : revision;
      this.#afterSave(revision);
      return revision;
    } finally {
      this.#saving--;
    }
  }

  // Edits made during a save were made on the heads shown then. When
  // another write that landed after them changed a path they changed, the
  // save may have merged a change they never saw: the next save goes back
  // to those heads, so the three-way merge sees it. Otherwise they go on
  // from what the save wrote, each on the current value of its field
  #afterSave(revision) {
    if (this.#pending.size === 0) {
      this.#editHeads = null;
      return;
    }
    const edited = this.#savingEdit ? this.#savingPaths() : new Map();
    const foreign = [];
    for (const [other, paths] of this.#landed) {
      if (other !== revision) foreign.push(...paths);
    }
    const isTouched = Array.from(edited.values()).some((paths) =>
      paths.some((path) => foreign.some((other) => overlaps(path, other))),
    );
    if (isTouched) {
      this.#editHeads = this.#savingEdit;
      this.#rebaseNext = true;
      return;
    }
    const isShown = !this.#isConflicted && this.#data !== null;
    let isRebuilt = false;
    for (const [name, paths] of isShown ? edited : []) {
      const stored = this.#data[name];
      const current = {};
      if (stored !== undefined) current[name] = copyJson(stored);
      const shown = this.#pending.get(name).value;
      const value = assignPaths(current, { [name]: shown }, paths)[name];
      if (sameJson(value, shown)) continue;
      this.#pending.set(name, { value });
      isRebuilt = true;
    }
    // Competing heads are no base: such edits stay on what the save wrote
    if (!this.#rebaseNext) {
      const written = this.#session?.base ?? null;
      this.#editHeads = this.#isConflicted ? written : this.#heads.slice();
    }
    // A rebuilt field shows another writer's change the view did not show
    if (isRebuilt) {
      this.#emit('change', { id: this.#id, revision: this.#revision });
    }
  }

  // The paths each field still pending changed since the save started
  #savingPaths() {
    const result = new Map();
    for (const name of this.#savingNames) {
      const entry = this.#pending.get(name);
      if (!entry) continue;
      const before = this.#savingShown[name];
      result.set(name, changedPaths(before, entry.value, [name]));
    }
    return result;
  }

  // A versioned view writes on its session's base, so a concurrent change
  // merges or leaves the view conflicted; a mutable one on its revision
  async #saveOptions() {
    const { entity } = this;
    if (this.#entity.strategy !== 'versioned') {
      return { revision: this.#baseRevision, entity };
    }
    const rebase = this.#rebaseNext;
    this.#rebaseNext = false;
    this.#prepareEdit(rebase);
    const session = await this.#opening;
    return { edit: session.session, entity };
  }

  // A save whose session or base is gone reports it, and the next save
  // opens a session again on the heads the view shows then
  async #write(delta, options) {
    try {
      return await this.#storage.update(this.#id, delta, options);
    } catch (error) {
      const isGone = options.edit !== undefined && isGoneError(error);
      if (isGone && this.#session?.session === options.edit) {
        this.#session.release().catch(() => {});
        this.#forgetEdit();
      }
      throw error;
    }
  }

  // An advisory reservation of the whole record, never a write lock;
  // `dispose` releases it
  async reserve(options = {}) {
    this.#assertOpen();
    const { duration, signal } = options;
    const settings = { reserve: true, duration, signal, entity: this.entity };
    const session = await this.#storage.edit(this.#id, settings);
    if (this.#isDisposed) {
      await session.release();
      return session;
    }
    const previous = this.#reservation;
    this.#reservation = session;
    if (previous) await previous.release();
    return session;
  }

  // The conflict of a versioned record, or null
  conflict(options = {}) {
    this.#assertOpen();
    return this.#storage.conflict(this.#id, options);
  }

  // Sessions end with the view, the edit session once a save in flight is
  // done with it; a failure only leaves them to expire
  #releaseSessions() {
    const opening = this.#opening;
    const reservation = this.#reservation;
    this.#forgetEdit();
    this.#reservation = null;
    const release = (session) => session?.release().catch(() => {});
    const saved = this.#saves ?? Promise.resolve();
    if (opening) saved.then(() => opening.then(release, () => {}));
    release(reservation);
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
    if (this.#saving > 0 && this.#savingEdit) {
      const paths = changedPaths(this.#data, snapshot.data);
      this.#landed.set(snapshot.revision, paths);
    }
    this.#isDeleted = false;
    this.#isConflicted = isConflicted;
    this.#revision = snapshot.revision;
    this.#heads = snapshot.heads?.slice() ?? [];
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
    nestedSet(this.#listeners, name).add(listener);
    return this;
  }

  off(name, listener) {
    if (listener) this.#listeners.get(name)?.delete(listener);
    else this.#listeners.delete(name);
    return this;
  }

  // Every value the view holds, also those a save in flight compares
  #dropData() {
    this.#refreshing = null;
    this.#data = null;
    this.#pending.clear();
    this.#baseRevision = null;
    this.#savingEdit = null;
    this.#savingShown = null;
    this.#savingNames.clear();
    this.#landed.clear();
  }

  // A later lock does not reach a disposed view, so an encrypted one drops
  // its data here
  dispose() {
    this.#isDisposed = true;
    if (this.#entity.encrypt) this.#dropData();
    this.#listeners.clear();
    this.#releaseSessions();
    this.#storage.releaseView(this.#id, this);
  }

  // The store locked: drop decrypted and pending data, tell listeners once
  // and stop receiving changes
  [LOCK_VIEW]() {
    if (this.#isLocked) return;
    this.#isLocked = true;
    this.#dropData();
    this.#emit('locked', { id: this.#id });
    this.dispose();
  }

  #emit(name, event) {
    const listeners = this.#listeners.get(name);
    if (!listeners) return;
    const storage = this.#storage;
    for (const listener of listeners) storage[CALL_LISTENER](listener, event);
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
  OPEN_VIEW_EDIT,
  CALL_LISTENER,
};
