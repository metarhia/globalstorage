'use strict';

/* global indexedDB, IDBKeyRange */

const { createUuid, digest } = require('./format.js');
const { indexEntries, keyBounds, encodeKey } = require('./indexes.js');

const IDB_FORMAT = 2;
const IDB_VERSION = 1;
const IDB_BATCH = 200;
const IDB_ID_MIN = '';
const IDB_ID_MAX = '￿';

const idbRequest = (operation) =>
  new Promise((resolve, reject) => {
    operation.onsuccess = () => resolve(operation.result);
    operation.onerror = () => reject(operation.error);
  });

const idbSchema = (database) => {
  const names = database.objectStoreNames;
  if (names.contains('entries')) database.deleteObjectStore('entries');
  if (names.contains('meta')) database.deleteObjectStore('meta');
  const options = { keyPath: ['index', 'key', 'id'] };
  const entries = database.createObjectStore('entries', options);
  entries.createIndex('id', 'id');
  database.createObjectStore('meta', { keyPath: 'name' });
};

const idbOpen = (name) =>
  new Promise((resolve, reject) => {
    const opening = indexedDB.open(name, IDB_VERSION);
    let blocked = false;
    opening.onupgradeneeded = () => idbSchema(opening.result);
    opening.onblocked = () => {
      blocked = true;
      reject(new Error('IndexedDB upgrade blocked'));
    };
    opening.onerror = () => reject(opening.error);
    opening.onsuccess = () => {
      const database = opening.result;
      if (blocked) {
        database.close();
        return;
      }
      database.onversionchange = () => database.close();
      resolve(database);
    };
  });

const idbDelete = (name) =>
  new Promise((resolve, reject) => {
    const deleting = indexedDB.deleteDatabase(name);
    deleting.onsuccess = () => resolve();
    deleting.onerror = () => reject(deleting.error);
    deleting.onblocked = () => reject(new Error('IndexedDB delete blocked'));
  });

// Only IDB requests may be awaited inside operate: no network, no crypto
const idbTransaction = async (database, mode, operate) => {
  const stores = ['entries', 'meta'];
  const transaction = database.transaction(stores, mode);
  const completion = new Promise((resolve, reject) => {
    transaction.oncomplete = resolve;
    transaction.onabort = () => {
      reject(transaction.error ?? new Error('IndexedDB transaction aborted'));
    };
  });
  completion.catch(() => {});
  try {
    const result = await operate(transaction);
    await completion;
    return result;
  } catch (error) {
    try {
      transaction.abort();
    } catch {
      // already finished
    }
    await completion.catch(() => {});
    throw error;
  }
};

const idbRange = (name, bounds) => {
  const empty =
    bounds.lower > bounds.upper ||
    (bounds.lower === bounds.upper &&
      (bounds.isLowerOpen || bounds.isUpperOpen));
  if (empty) return null;
  const lowerId = bounds.isLowerOpen ? IDB_ID_MAX : IDB_ID_MIN;
  const upperId = bounds.isUpperOpen ? IDB_ID_MIN : IDB_ID_MAX;
  const lower = [name, bounds.lower, lowerId];
  const upper = [name, bounds.upper, upperId];
  return IDBKeyRange.bound(
    lower,
    upper,
    bounds.isLowerOpen,
    bounds.isUpperOpen,
  );
};

const idbExact = (name, key) =>
  IDBKeyRange.bound([name, key, IDB_ID_MIN], [name, key, IDB_ID_MAX]);

const idbEntryKey = (name, key) => `${name}\u0000${key}`;

const idbReadState = (transaction) =>
  idbRequest(transaction.objectStore('meta').get('state'));

const distinctIdbIds = (request, limit) =>
  new Promise((resolve, reject) => {
    const ids = new Set();
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor) {
        resolve([...ids]);
        return;
      }
      ids.add(cursor.key[2]);
      if (ids.size > limit) {
        resolve([...ids]);
        return;
      }
      cursor.continue();
    };
  });

class IdbIndex {
  constructor(definitions, root) {
    this.isShared = true;
    this.definitions = definitions;
    this.databaseName = `globalstorage-index-${root}`;
    this.replica = null;
    this.generation = -1;
    this.database = null;
    this.opening = null;
    this.hash = '';
    this.byEntity = Map.groupBy(definitions, (item) => item.entity);
  }

  open() {
    if (this.opening) return this.opening;
    this.opening = (this.database ? this.readMeta() : this.connect())
      .catch((error) => {
        this.close();
        throw error;
      })
      .finally(() => {
        this.opening = null;
      });
    return this.opening;
  }

  async connect() {
    this.hash = await digest('gs:index:1', [this.replica, this.definitions]);
    try {
      this.database = await idbOpen(this.databaseName);
      await this.readMeta();
    } catch {
      // corruption or blocked upgrade: derived data is disposable
      this.database?.close();
      await idbDelete(this.databaseName);
      this.database = await idbOpen(this.databaseName);
      this.generation = -1;
    }
  }

  async readMeta() {
    const meta = await idbTransaction(this.database, 'readonly', idbReadState);
    this.generation =
      this.validMeta(meta) && meta.build === null ? meta.generation : -1;
  }

  validMeta(meta) {
    return (
      meta &&
      meta.format === IDB_FORMAT &&
      meta.definitionsHash === this.hash &&
      Number.isSafeInteger(meta.generation)
    );
  }

  meta(generation, build = null) {
    const { hash } = this;
    return {
      name: 'state',
      generation,
      format: IDB_FORMAT,
      definitionsHash: hash,
      build,
    };
  }

  // IndexSet serializes build and apply on its queue
  async build(source, generation) {
    await this.open();
    this.generation = -1;
    const build = createUuid();
    const reset = (transaction) => {
      transaction.objectStore('entries').clear();
      transaction.objectStore('meta').put(this.meta(-1, build));
    };
    await idbTransaction(this.database, 'readwrite', reset);
    let batch = [];
    const filter = { entities: this.byEntity };
    for await (const item of source.scan(filter)) {
      if (item.meta.deleted) continue;
      const { id, entity } = item.meta;
      const entries = this.entriesOf(id, entity, item.data);
      for (let i = 0; i < entries.length; i++) batch.push(entries[i]);
      if (batch.length < IDB_BATCH) continue;
      await this.put(batch, build);
      batch = [];
    }
    await this.put(batch, build);
    const finish = async (transaction) => {
      await this.checkBuild(transaction, build);
      transaction.objectStore('meta').put(this.meta(generation));
    };
    await idbTransaction(this.database, 'readwrite', finish);
    this.generation = generation;
  }

  async checkBuild(transaction, build) {
    const state = await idbReadState(transaction);
    if (state?.build !== build || !this.validMeta(state)) {
      throw new Error('Index was rebuilt in another context');
    }
  }

  put(entries, build) {
    if (entries.length === 0) return Promise.resolve();
    const write = async (transaction) => {
      await this.checkBuild(transaction, build);
      const store = transaction.objectStore('entries');
      for (let i = 0; i < entries.length; i++) store.put(entries[i]);
    };
    return idbTransaction(this.database, 'readwrite', write);
  }

  entriesOf(id, entity, data) {
    const definitions = data ? this.byEntity.get(entity) : null;
    const entries = [];
    if (!definitions) return entries;
    for (let i = 0; i < definitions.length; i++) {
      const index = definitions[i].name;
      const keys = indexEntries(definitions[i], data);
      for (let j = 0; j < keys.length; j++) {
        entries.push({ index, key: keys[j], id });
      }
    }
    return entries;
  }

  apply(change) {
    return this.applyMany([change], change.generation);
  }

  async applyMany(changes, generation) {
    if (this.generation < 0) return false;
    const plans = changes.map((change) => {
      const { id, entity, after } = change;
      return { id, entries: this.entriesOf(id, entity, after) };
    });
    const previous = this.generation;
    const write = async (transaction) => {
      const state = await idbReadState(transaction);
      if (!this.validMeta(state) || state.generation !== previous) return false;
      const store = transaction.objectStore('entries');
      const byId = store.index('id');
      const reads = plans.map((plan) =>
        idbRequest(byId.getAllKeys(IDBKeyRange.only(plan.id))),
      );
      const olds = await Promise.all(reads);
      for (let i = 0; i < plans.length; i++) {
        const wanted = new Map();
        for (const entry of plans[i].entries) {
          wanted.set(idbEntryKey(entry.index, entry.key), entry);
        }
        for (const oldKey of olds[i]) {
          const name = idbEntryKey(oldKey[0], oldKey[1]);
          if (wanted.has(name)) wanted.delete(name);
          else store.delete(oldKey);
        }
        for (const entry of wanted.values()) store.put(entry);
      }
      transaction.objectStore('meta').put(this.meta(generation));
      return true;
    };
    const committed = await idbTransaction(this.database, 'readwrite', write);
    this.generation = committed ? generation : -1;
    return committed;
  }

  async readLookup(read) {
    const expected = this.generation;
    const operate = async (transaction) => {
      const state = await idbReadState(transaction);
      if (
        expected < 0 ||
        !this.validMeta(state) ||
        state.generation !== expected
      ) {
        throw new Error('Index generation changed');
      }
      return read(transaction.objectStore('entries'));
    };
    return idbTransaction(this.database, 'readonly', operate);
  }

  async textLookup(store, name, query, limit) {
    const ranges = query.tokens.map((token) =>
      idbExact(name, encodeKey([token])),
    );
    if (query.mode === 'or') {
      const found = new Set();
      for (let i = 0; i < ranges.length && found.size <= limit; i++) {
        const ids = await distinctIdbIds(store.openKeyCursor(ranges[i]), limit);
        for (const id of ids) found.add(id);
      }
      return { ids: [...found], truncated: found.size > limit };
    }
    if (ranges.length === 0) return { ids: [], truncated: false };
    const counts = await Promise.all(
      ranges.map((range) => idbRequest(store.count(range))),
    );
    const smallest = counts.indexOf(Math.min(...counts));
    const sample = await distinctIdbIds(
      store.openKeyCursor(ranges[smallest]),
      limit,
    );
    const ids = [];
    for (let i = 0; i < sample.length && i < limit; i++) {
      const id = sample[i];
      const checks = query.tokens.map((token) =>
        idbRequest(store.getKey([name, encodeKey([token]), id])),
      );
      const present = await Promise.all(checks);
      if (present.every(Boolean)) ids.push(id);
    }
    return { ids, truncated: sample.length > limit };
  }

  rangeFor(name, query) {
    if (query.eq) return idbExact(name, encodeKey(query.eq));
    const { prefix = [], range, startsWith } = query;
    const bounds = keyBounds(prefix, range, startsWith);
    return idbRange(name, bounds);
  }

  async lookup(name, query) {
    const limit = query.limit ?? Infinity;
    const result = await this.readLookup(async (store) => {
      if (query.tokens) return this.textLookup(store, name, query, limit);
      const range = this.rangeFor(name, query);
      const ids = range
        ? await distinctIdbIds(store.openKeyCursor(range), limit)
        : [];
      return { ids, truncated: ids.length > limit };
    });
    const { ids, truncated } = result;
    return { ids: truncated ? ids.slice(0, limit) : ids, truncated };
  }

  async conflicts(name, key, id) {
    const read = (store) =>
      distinctIdbIds(store.openKeyCursor(idbExact(name, key)), Infinity);
    const ids = await this.readLookup(read);
    return ids.filter((item) => item !== id);
  }

  close() {
    this.database?.close();
    this.database = null;
    this.opening = null;
    this.generation = -1;
  }
}

module.exports = { IdbIndex };
