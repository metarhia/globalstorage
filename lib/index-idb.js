'use strict';

/* global indexedDB, IDBKeyRange */

const { digest } = require('./format.js');
const {
  indexEntries,
  indexKeyFilter,
  keyBounds,
  encodeKey,
} = require('./indexes.js');

const IDB_FORMAT = 3;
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

const idbExact = (name, key, after) =>
  IDBKeyRange.bound(
    [name, key, after ?? IDB_ID_MIN],
    [name, key, IDB_ID_MAX],
    after !== undefined,
  );

const idbEntryKey = (name, key) => `${name}\u0000${key}`;

const idbReadState = (transaction) =>
  idbRequest(transaction.objectStore('meta').get('state'));

const distinctIdbIds = (request, limit, after) =>
  new Promise((resolve, reject) => {
    const ids = new Set();
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor) {
        resolve([...ids]);
        return;
      }
      const id = cursor.key[2];
      if (after === undefined || id > after) ids.add(id);
      if (ids.size > limit) {
        resolve([...ids]);
        return;
      }
      cursor.continue();
    };
  });

class IdbIndex {
  constructor(definitions, root) {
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
    if (this.database) return Promise.resolve();
    this.opening = this.connect()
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
    this.generation = this.validMeta(meta) ? meta.generation : -1;
  }

  validMeta(meta) {
    return (
      meta &&
      meta.format === IDB_FORMAT &&
      meta.definitionsHash === this.hash &&
      Number.isSafeInteger(meta.generation)
    );
  }

  meta(generation) {
    const { hash } = this;
    return {
      name: 'state',
      generation,
      format: IDB_FORMAT,
      definitionsHash: hash,
    };
  }

  async build(source, generation) {
    await this.open();
    this.generation = -1;
    const reset = (transaction) => {
      transaction.objectStore('entries').clear();
      transaction.objectStore('meta').put(this.meta(-1));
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
      await this.put(batch);
      batch = [];
    }
    await this.put(batch);
    const finish = (transaction) => {
      transaction.objectStore('meta').put(this.meta(generation));
    };
    await idbTransaction(this.database, 'readwrite', finish);
    this.generation = generation;
  }

  put(entries) {
    if (entries.length === 0) return Promise.resolve();
    const write = (transaction) => {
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

  async apply({ id, entity, after, generation }) {
    const previous = this.generation;
    const wanted = new Map();
    for (const entry of this.entriesOf(id, entity, after)) {
      wanted.set(idbEntryKey(entry.index, entry.key), entry);
    }
    const write = async (transaction) => {
      const state = await idbReadState(transaction);
      if (!this.validMeta(state) || state.generation !== previous) return false;
      const store = transaction.objectStore('entries');
      const old = await idbRequest(
        store.index('id').getAllKeys(IDBKeyRange.only(id)),
      );
      for (const key of old) {
        if (!wanted.delete(idbEntryKey(key[0], key[1]))) store.delete(key);
      }
      for (const entry of wanted.values()) store.put(entry);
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
      idbExact(name, encodeKey([token]), query.after),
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

  async *scanIds(name, query, observe = (read) => read()) {
    const matches = indexKeyFilter(query);
    let after = query.after;
    for (;;) {
      const range = after && IDBKeyRange.lowerBound(after, true);
      const scan = (store) =>
        new Promise((resolve, reject) => {
          const ids = [];
          const request = store.index('id').openKeyCursor(range);
          request.onerror = () => reject(request.error);
          request.onsuccess = () => {
            const cursor = request.result;
            if (!cursor) return void resolve(ids);
            const [index, key, id] = cursor.primaryKey;
            if (index === name && matches(key) && id !== ids.at(-1)) {
              ids.push(id);
              if (ids.length === IDB_BATCH) return void resolve(ids);
            }
            cursor.continue();
          };
        });
      const ids = await observe(() => this.readLookup(scan));
      yield* ids;
      if (ids.length < IDB_BATCH) return;
      after = ids.at(-1);
    }
  }

  rangeFor(name, query) {
    if (query.eq) return idbExact(name, encodeKey(query.eq), query.after);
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
        ? await distinctIdbIds(store.openKeyCursor(range), limit, query.after)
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
