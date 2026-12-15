'use strict';

// A minimal in-memory IndexedDB for the index backend: databases with
// versions, object stores with key paths, indexes, ranges, key cursors and
// transactions that complete once their requests are done. Keys follow the
// specification order: numbers, then strings, then arrays.

const TYPE_ORDER = { number: 1, string: 2, array: 3 };

const typeOf = (key) => {
  if (Array.isArray(key)) return 'array';
  if (typeof key === 'string' || typeof key === 'number') return typeof key;
  throw new Error('DataError: invalid key');
};

const compareKeys = (a, b) => {
  const typeA = typeOf(a);
  const typeB = typeOf(b);
  if (typeA !== typeB) return TYPE_ORDER[typeA] < TYPE_ORDER[typeB] ? -1 : 1;
  if (typeA !== 'array') {
    if (a === b) return 0;
    return a < b ? -1 : 1;
  }
  const length = Math.min(a.length, b.length);
  for (let i = 0; i < length; i++) {
    const order = compareKeys(a[i], b[i]);
    if (order !== 0) return order;
  }
  return Math.sign(a.length - b.length);
};

class KeyRange {
  constructor(lower, upper, lowerOpen = false, upperOpen = false) {
    this.lower = lower;
    this.upper = upper;
    this.lowerOpen = lowerOpen;
    this.upperOpen = upperOpen;
  }

  static bound(lower, upper, lowerOpen = false, upperOpen = false) {
    const order = compareKeys(lower, upper);
    if (order > 0 || (order === 0 && (lowerOpen || upperOpen))) {
      throw new Error('DataError: invalid key range');
    }
    return new KeyRange(lower, upper, lowerOpen, upperOpen);
  }

  static only(key) {
    typeOf(key);
    return new KeyRange(key, key);
  }

  static lowerBound(key, open = false) {
    typeOf(key);
    return new KeyRange(key, undefined, open, false);
  }

  includes(key) {
    if (this.lower !== undefined) {
      const order = compareKeys(key, this.lower);
      if (order < 0 || (order === 0 && this.lowerOpen)) return false;
    }
    if (this.upper !== undefined) {
      const order = compareKeys(key, this.upper);
      if (order > 0 || (order === 0 && this.upperOpen)) return false;
    }
    return true;
  }
}

// As in browsers: nothing means all keys, a key means only that key
const toRange = (query) => {
  if (query === undefined || query === null) return null;
  return query instanceof KeyRange ? query : KeyRange.only(query);
};

const keyOf = (value, path) =>
  Array.isArray(path) ? path.map((name) => value[name]) : value[path];

// A cursor request fires onsuccess for each row, then once with null
const cursorRequest = (transaction, list, hasValue) => {
  const request = { result: null, error: null };
  const control = { next: null };
  let position = -1;
  const advance = () => {
    position++;
    const row = list[position];
    request.result = row
      ? {
          key: row.key,
          primaryKey: row.primaryKey ?? row.key,
          value: hasValue ? row.value : undefined,
          continue: () => control.next(),
        }
      : null;
  };
  control.next = () => {
    transaction.pending++;
    queueMicrotask(() => {
      advance();
      request.onsuccess?.();
      transaction.pending--;
      transaction.schedule();
    });
  };
  control.next();
  return request;
};

class Index {
  constructor(objectStore, name) {
    this.objectStore = objectStore;
    this.name = name;
  }

  #rows() {
    const { store } = this.objectStore;
    const path = store.indexes.get(this.name);
    const rows = store.rows
      .map((row) => ({
        key: keyOf(row.value, path),
        primaryKey: row.key,
        value: row.value,
      }))
      .filter(({ key }) => !Array.isArray(key) || !key.includes(undefined));
    return rows.sort(
      (a, b) =>
        compareKeys(a.key, b.key) || compareKeys(a.primaryKey, b.primaryKey),
    );
  }

  count(query) {
    const range = toRange(query);
    return this.objectStore.transaction.request(
      () =>
        this.#rows().filter((row) => !range || range.includes(row.key)).length,
    );
  }

  getAllKeys(query, count) {
    const range = toRange(query);
    return this.objectStore.transaction.request(() =>
      this.#rows()
        .filter((row) => !range || range.includes(row.key))
        .slice(0, count)
        .map((row) => row.primaryKey),
    );
  }

  openKeyCursor(query) {
    const range = toRange(query);
    const rows = this.#rows().filter(
      (row) => !range || range.includes(row.key),
    );
    return cursorRequest(this.objectStore.transaction, rows, false);
  }
}

class ObjectStore {
  constructor(transaction, store) {
    this.transaction = transaction;
    this.store = store;
  }

  #write() {
    if (this.transaction.mode === 'readonly') throw new Error('ReadOnlyError');
  }

  put(value) {
    return this.transaction.request(() => {
      this.#write();
      const key = keyOf(value, this.store.keyPath);
      const { rows } = this.store;
      const at = rows.findIndex((row) => compareKeys(row.key, key) >= 0);
      const isSame = at >= 0 && compareKeys(rows[at].key, key) === 0;
      const previous = isSame ? rows[at] : null;
      if (isSame) rows[at] = { key, value };
      else rows.splice(at < 0 ? rows.length : at, 0, { key, value });
      this.transaction.journal.push(() => {
        const index = rows.findIndex((row) => compareKeys(row.key, key) === 0);
        if (previous) rows[index] = previous;
        else rows.splice(index, 1);
      });
      return key;
    });
  }

  delete(key) {
    return this.transaction.request(() => {
      this.#write();
      const { rows } = this.store;
      const at = rows.findIndex((row) => compareKeys(row.key, key) === 0);
      if (at < 0) return undefined;
      const [removed] = rows.splice(at, 1);
      this.transaction.journal.push(() => rows.splice(at, 0, removed));
      return undefined;
    });
  }

  clear() {
    return this.transaction.request(() => {
      this.#write();
      const old = this.store.rows;
      this.store.rows = [];
      this.transaction.journal.push(() => (this.store.rows = old));
    });
  }

  get(key) {
    return this.transaction.request(() => {
      const row = this.store.rows.find(
        (item) => compareKeys(item.key, key) === 0,
      );
      return row?.value;
    });
  }

  getKey(key) {
    return this.transaction.request(() => {
      const row = this.store.rows.find(
        (item) => compareKeys(item.key, key) === 0,
      );
      return row?.key;
    });
  }

  count(query) {
    const range = toRange(query);
    return this.transaction.request(
      () =>
        this.store.rows.filter((row) => !range || range.includes(row.key))
          .length,
    );
  }

  openKeyCursor(query) {
    const range = toRange(query);
    return this.#cursor(range, this.store.rows, false);
  }

  openCursor(query) {
    const range = toRange(query);
    return this.#cursor(range, this.store.rows, true);
  }

  index(name) {
    return new Index(this, name);
  }

  #cursor(range, source, hasValue) {
    const list = source.filter((row) => !range || range.includes(row.key));
    return cursorRequest(this.transaction, list, hasValue);
  }
}

class Transaction {
  constructor(database, names, mode) {
    this.database = database;
    this.names = names;
    this.mode = mode;
    this.pending = 0;
    this.finished = false;
    this.error = null;
    this.oncomplete = null;
    this.onabort = null;
    this.journal = [];
    this.schedule();
  }

  objectStore(name) {
    if (!this.names.includes(name)) throw new Error('NotFoundError');
    return new ObjectStore(this, this.database.stores.get(name));
  }

  abort() {
    if (this.finished) throw new Error('InvalidStateError');
    this.finished = true;
    for (const undo of this.journal.toReversed()) undo();
    queueMicrotask(() => this.onabort?.());
  }

  // Requests run when issued; their callbacks fire in later microtasks
  request(operate) {
    if (this.finished) throw new Error('TransactionInactiveError');
    const request = { result: undefined, error: null };
    this.pending++;
    try {
      request.result = operate();
    } catch (error) {
      request.error = error;
    }
    queueMicrotask(() => {
      if (!this.finished) {
        if (request.error) request.onerror?.();
        else request.onsuccess?.();
      }
      this.pending--;
      this.schedule();
    });
    return request;
  }

  schedule() {
    setTimeout(() => {
      if (this.finished || this.pending > 0) return;
      this.finished = true;
      this.oncomplete?.();
    }, 0);
  }
}

class Database {
  constructor(name, data) {
    this.name = name;
    this.data = data;
    this.onversionchange = null;
    this.isClosed = false;
  }

  get stores() {
    return this.data.stores;
  }

  get objectStoreNames() {
    return [...this.data.stores.keys()];
  }

  createObjectStore(name, options) {
    const store = { keyPath: options.keyPath, indexes: new Map(), rows: [] };
    this.data.stores.set(name, store);
    return {
      createIndex: (indexName, path) => store.indexes.set(indexName, path),
    };
  }

  deleteObjectStore(name) {
    this.data.stores.delete(name);
  }

  transaction(names, mode) {
    if (this.isClosed) throw new Error('InvalidStateError');
    return new Transaction(this, names, mode);
  }

  close() {
    this.isClosed = true;
  }
}

const createFakeIndexedDb = () => {
  const databases = new Map();
  const indexedDB = {
    databases,
    open(name, version) {
      const request = { result: null, error: null };
      setTimeout(() => {
        let data = databases.get(name);
        const old = data?.version ?? 0;
        if (!data) {
          data = { version, stores: new Map() };
          databases.set(name, data);
        }
        const database = new Database(name, data);
        request.result = database;
        if (version > old) {
          data.version = version;
          request.onupgradeneeded?.({ oldVersion: old, newVersion: version });
        }
        request.onsuccess?.();
      }, 0);
      return request;
    },
    deleteDatabase(name) {
      const request = { result: undefined, error: null };
      setTimeout(() => {
        databases.delete(name);
        request.onsuccess?.();
      }, 0);
      return request;
    },
  };
  return { indexedDB, IDBKeyRange: KeyRange, compareKeys };
};

module.exports = { createFakeIndexedDb, compareKeys };
