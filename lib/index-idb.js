'use strict';

/* global indexedDB, IDBKeyRange */

const { digest, codedError } = require('./format.js');
const { indexKeyFilter, keyBounds, encodeKey } = require('./indexes.js');

// A new domain when the entry layout changes: old databases rebuild
const IDB_DOMAIN = 'gs:index:3';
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
      reject(codedError('EBUSY', 'IndexedDB upgrade blocked'));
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
    deleting.onblocked = () => {
      reject(codedError('EBUSY', 'IndexedDB delete blocked'));
    };
  });

// Only IDB requests may be awaited inside operate: no network, no crypto
const idbTransaction = async (database, mode, operate) => {
  const stores = ['entries', 'meta'];
  const transaction = database.transaction(stores, mode);
  const completion = new Promise((resolve, reject) => {
    transaction.oncomplete = resolve;
    transaction.onabort = () => {
      const reason = codedError(
        'EUNAVAILABLE',
        'IndexedDB transaction aborted',
      );
      reject(transaction.error ?? reason);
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

// Walk a cursor while visit returns true
const idbWalk = (request, visit) =>
  new Promise((resolve, reject) => {
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const cursor = request.result;
      if (cursor && visit(cursor)) cursor.continue();
      else resolve();
    };
  });

const distinctIdbIds = async (request, limit, after) => {
  const ids = new Set();
  await idbWalk(request, (cursor) => {
    const id = cursor.key[2];
    if (after === undefined || id > after) ids.add(id);
    return ids.size <= limit;
  });
  return [...ids];
};

const rowsOf = (id, keys) => {
  const rows = [];
  for (const [index, list] of keys) {
    for (const key of list) rows.push({ index, key, id });
  }
  return rows;
};

const idbTextLookup = async (store, name, query, limit) => {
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
};

const idbRangeFor = (name, query) => {
  if (query.eq) return idbExact(name, encodeKey(query.eq), query.after);
  const { prefix = [], range, startsWith } = query;
  const bounds = keyBounds(prefix, range, startsWith);
  return idbRange(name, bounds);
};

const idbRowBytes = (store) =>
  new Promise((resolve, reject) => {
    let total = 0;
    const cursor = store.openCursor();
    cursor.onerror = () => reject(cursor.error);
    cursor.onsuccess = () => {
      const row = cursor.result;
      if (!row) {
        resolve(total);
        return;
      }
      total += JSON.stringify(row.value).length;
      row.continue();
    };
  });

// The storage owner is the only writer, so the persisted generation is read
// once at open and written with each change. Every write transaction runs in
// a protected boundary: a replaced owner's write is refused
class IdbIndex {
  constructor(definitions, root, protect = (task) => task()) {
    this.definitions = definitions;
    this.databaseName = `globalstorage-index-${root}`;
    this.replica = null;
    this.generation = -1;
    this.database = null;
    this.hash = '';
    this.protect = protect;
  }

  write(operate) {
    return this.protect(() =>
      idbTransaction(this.database, 'readwrite', operate),
    );
  }

  // IndexSet serializes opening
  async open() {
    if (this.database) return;
    this.hash = await digest(IDB_DOMAIN, [this.replica, this.definitions]);
    try {
      this.database = await idbOpen(this.databaseName);
      const state = await idbTransaction(
        this.database,
        'readonly',
        (transaction) =>
          idbRequest(transaction.objectStore('meta').get('state')),
      );
      const isValid =
        state?.hash === this.hash && Number.isSafeInteger(state.generation);
      this.generation = isValid ? state.generation : -1;
    } catch {
      // corruption or blocked upgrade: derived data is disposable
      this.close();
      await idbDelete(this.databaseName);
      this.database = await idbOpen(this.databaseName);
    }
  }

  state(generation) {
    return { name: 'state', generation, hash: this.hash };
  }

  read(operate) {
    const read = (transaction) => operate(transaction.objectStore('entries'));
    return idbTransaction(this.database, 'readonly', read);
  }

  // Entries, and the generation they complete when one is given
  put(rows, generation) {
    const write = (transaction) => {
      const store = transaction.objectStore('entries');
      for (let i = 0; i < rows.length; i++) store.put(rows[i]);
      if (generation !== undefined) {
        transaction.objectStore('meta').put(this.state(generation));
      }
    };
    return this.write(write);
  }

  async build(records, generation) {
    this.generation = -1;
    const reset = (transaction) => {
      transaction.objectStore('entries').clear();
      transaction.objectStore('meta').put(this.state(-1));
    };
    await this.write(reset);
    let batch = [];
    for await (const [id, keys] of records) {
      for (const row of rowsOf(id, keys)) batch.push(row);
      if (batch.length < IDB_BATCH) continue;
      await this.put(batch);
      batch = [];
    }
    await this.put(batch, generation);
    this.generation = generation;
  }

  async apply(id, keys, generation) {
    const wanted = new Map();
    for (const row of rowsOf(id, keys)) {
      wanted.set(idbEntryKey(row.index, row.key), row);
    }
    const write = async (transaction) => {
      const store = transaction.objectStore('entries');
      const old = await idbRequest(
        store.index('id').getAllKeys(IDBKeyRange.only(id)),
      );
      for (const key of old) {
        if (!wanted.delete(idbEntryKey(key[0], key[1]))) store.delete(key);
      }
      for (const row of wanted.values()) store.put(row);
      transaction.objectStore('meta').put(this.state(generation));
    };
    await this.write(write);
    this.generation = generation;
  }

  async *scanIds(name, query, observe = (read) => read()) {
    const matches = indexKeyFilter(query);
    let after = query.after;
    for (;;) {
      const range = after && IDBKeyRange.lowerBound(after, true);
      const scan = async (store) => {
        const ids = [];
        await idbWalk(store.index('id').openKeyCursor(range), (cursor) => {
          const [index, key, id] = cursor.primaryKey;
          if (index === name && matches(key) && id !== ids.at(-1)) {
            ids.push(id);
          }
          return ids.length < IDB_BATCH;
        });
        return ids;
      };
      const ids = await observe(() => this.read(scan));
      yield* ids;
      if (ids.length < IDB_BATCH) return;
      after = ids.at(-1);
    }
  }

  async lookup(name, query) {
    const limit = query.limit ?? Infinity;
    const result = await this.read(async (store) => {
      if (query.tokens) return idbTextLookup(store, name, query, limit);
      const range = idbRangeFor(name, query);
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
    const ids = await this.read(read);
    return ids.filter((item) => item !== id);
  }

  // IndexedDB exposes no physical size: only rows and an estimated logical
  // size (the serialized length of every row) are known
  async usage() {
    const none = { medium: 'indexeddb', entries: 0, logical: null };
    if (!this.database) return { ...none, observable: null, allocated: null };
    const count = (store) => idbRequest(store.count());
    const entries = await this.read(count);
    const logical = await this.read((store) => idbRowBytes(store));
    return { ...none, entries, logical, observable: null, allocated: null };
  }

  close() {
    this.database?.close();
    this.database = null;
    this.generation = -1;
  }
}

module.exports = { IdbIndex };
