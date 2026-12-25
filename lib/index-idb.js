'use strict';

/* global indexedDB, IDBKeyRange */

const { chunksOf } = require('metautil');

const { digest, codedError } = require('./format.js');
const { indexKeyFilter, keyBounds, encodeKey } = require('./indexes.js');
const { recordSlot } = require('./records.js');

// A new domain when the entry layout or the rows change: old databases
// rebuild
const IDB_DOMAIN = 'gs:index:7';
const IDB_VERSION = 4;
const IDB_BATCH = 200;
// Rows of all indexes one scan page reads in one transaction
const IDB_ROWS = 4096;
// Ids of a text lookup checked together: a request for each token of each
const IDB_SAMPLE_BATCH = 64;
// IndexedDB orders every array after every string, so an empty array is
// above any slot or id; a string sentinel would be below some strings
const IDB_ABOVE = [];

const idbRequest = (operation) =>
  new Promise((resolve, reject) => {
    operation.onsuccess = () => resolve(operation.result);
    operation.onerror = () => reject(operation.error);
  });

// Entries are derived data: an older layout is dropped, not migrated
const idbSchema = (database) => {
  for (const name of [...database.objectStoreNames]) {
    database.deleteObjectStore(name);
  }
  const options = { keyPath: ['index', 'key', 'slot', 'id'] };
  const entries = database.createObjectStore('entries', options);
  entries.createIndex('slot', ['slot', 'space']);
  // Every row has its scope as `space`: lookups within one scope
  entries.createIndex('space', ['index', 'space', 'key', 'slot', 'id']);
  // Only scalar rows have a scope, so text and multivalued keys do not
  // populate either order. Each order breaks ties by public id.
  entries.createIndex('ordered', ['index', 'key', 'id', 'scope']);
  entries.createIndex('scoped', ['index', 'scope', 'key', 'id']);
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

const idbRange = (prefix, bounds) => {
  const empty =
    bounds.lower > bounds.upper ||
    (bounds.lower === bounds.upper &&
      (bounds.isLowerOpen || bounds.isUpperOpen));
  if (empty) return null;
  // Every suffix of a key lies between the key alone and key + IDB_ABOVE
  const lower = [...prefix, bounds.lower];
  const upper = [...prefix, bounds.upper];
  if (bounds.isLowerOpen) lower.push(IDB_ABOVE);
  if (!bounds.isUpperOpen) upper.push(IDB_ABOVE);
  return IDBKeyRange.bound(
    lower,
    upper,
    bounds.isLowerOpen,
    bounds.isUpperOpen,
  );
};

// The rows a lookup reads and the start of their keys: over every scope, or
// over one, so rows of other scopes do not count against the limit
const idbLookup = (store, name, { scope = null }) =>
  scope === null
    ? { source: store, head: [name] }
    : { source: store.index('space'), head: [name, scope] };

// Rows of one key whose slot is after `after`, or all of them
const idbExact = (head, key, after) =>
  IDBKeyRange.bound(
    after === undefined ? [...head, key] : [...head, key, after, IDB_ABOVE],
    [...head, key, IDB_ABOVE],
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

// Id to slot, read from the row key, so no reader hashes an id again
const distinctIdbIds = async (request, limit, after) => {
  const slots = new Map();
  await idbWalk(request, (cursor) => {
    const [, , slot, id] = cursor.primaryKey;
    if (after === undefined || slot > after) slots.set(id, slot);
    return slots.size <= limit;
  });
  return slots;
};

const rowsOf = (id, keys, ordered, scope = '') => {
  const rows = [];
  const slot = recordSlot(id);
  for (const [index, list] of keys) {
    for (const key of list) {
      const row = { index, key, slot, id, space: scope };
      if (ordered.has(index)) row.scope = scope;
      rows.push(row);
    }
  }
  return rows;
};

// Up to IDB_BATCH distinct ids in slot order after `after`, from about
// IDB_ROWS rows of any index at most: a page ends between slots, at
// `last`, and `more` tells whether rows follow
const idbSlotPage = async (store, name, scope, matches, after) => {
  const hasAfter = after !== undefined;
  const range = hasAfter
    ? IDBKeyRange.lowerBound([after, IDB_ABOVE], true)
    : undefined;
  const ids = [];
  let last = after;
  let rows = 0;
  let more = false;
  await idbWalk(store.index('slot').openKeyCursor(range), (cursor) => {
    const [index, key, slot, id] = cursor.primaryKey;
    const isFull = ids.length >= IDB_BATCH || rows >= IDB_ROWS;
    more = isFull && slot !== last;
    if (more) return false;
    rows++;
    last = slot;
    const isScope = scope === null || cursor.key[1] === scope;
    const isMatch = isScope && index === name && matches(key);
    if (isMatch && id !== ids.at(-1)) ids.push(id);
    return true;
  });
  return { ids, last, more };
};

const idbTextLookup = async (store, name, query, limit) => {
  const { source, head } = idbLookup(store, name, query);
  const ranges = query.tokens.map((token) =>
    idbExact(head, encodeKey([token]), query.after),
  );
  if (query.mode === 'or') {
    const found = new Map();
    for (let i = 0; i < ranges.length && found.size <= limit; i++) {
      const cursor = source.openKeyCursor(ranges[i]);
      const slots = await distinctIdbIds(cursor, limit);
      for (const id of slots.keys()) found.set(id, slots.get(id));
    }
    const ids = [...found.keys()];
    return { ids, truncated: found.size > limit, slots: found };
  }
  if (ranges.length === 0) return { ids: [], truncated: false, slots: null };
  const counts = await Promise.all(
    ranges.map((range) => idbRequest(source.count(range))),
  );
  const smallest = counts.indexOf(Math.min(...counts));
  const slots = await distinctIdbIds(
    source.openKeyCursor(ranges[smallest]),
    limit,
  );
  const sample = [...slots.keys()];
  const hasAll = async (id) => {
    const slot = slots.get(id);
    const checks = query.tokens.map((token) =>
      idbRequest(store.getKey([name, encodeKey([token]), slot, id])),
    );
    const present = await Promise.all(checks);
    return present.every(Boolean);
  };
  const ids = [];
  for (const batch of chunksOf(sample.slice(0, limit), IDB_SAMPLE_BATCH)) {
    const found = await Promise.all(batch.map(hasAll));
    ids.push(...batch.filter((_, i) => found[i]));
  }
  return { ids, truncated: sample.length > limit, slots };
};

const idbRangeFor = (head, query) => {
  if (query.eq) return idbExact(head, encodeKey(query.eq), query.after);
  const { prefix = [], range, startsWith } = query;
  const bounds = keyBounds(prefix, range, startsWith);
  return idbRange(head, bounds);
};

const idbOrderedPage = async (
  store,
  name,
  { scope, bounds, offset, limit },
) => {
  const scoped = scope !== null;
  const range = idbRange(scoped ? [name, scope] : [name], bounds);
  if (!range) return { ids: [], total: 0 };
  const index = store.index(scoped ? 'scoped' : 'ordered');
  const [total, keys] = await Promise.all([
    idbRequest(index.count(range)),
    limit === 0 ? [] : idbRequest(index.getAllKeys(range, offset + limit)),
  ]);
  // getAllKeys returns primary keys in secondary index order
  return { ids: keys.slice(offset).map((key) => key[3]), total };
};

const idbRowBytes = async (store) => {
  let total = 0;
  await idbWalk(store.openCursor(), (cursor) => {
    total += JSON.stringify(cursor.value).length;
    return true;
  });
  return total;
};

// The storage owner is the only writer, so the persisted generation is read
// once at open and written with each change. Every write transaction runs in
// a protected boundary: a replaced owner's write is refused
class IdbIndex {
  constructor(definitions, root, protect = (task) => task()) {
    this.definitions = definitions;
    this.ordered = new Set(
      definitions.filter((d) => d.ordered).map((d) => d.name),
    );
    this.unordered = new Set();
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
      if (isValid) this.unordered = new Set(state.unordered);
    } catch {
      // corruption or blocked upgrade: derived data is disposable
      this.close();
      await idbDelete(this.databaseName);
      this.database = await idbOpen(this.databaseName);
    }
  }

  state(generation) {
    const state = { name: 'state', generation, hash: this.hash };
    if (this.unordered.size) state.unordered = [...this.unordered];
    return state;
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
    this.unordered.clear();
    const reset = (transaction) => {
      transaction.objectStore('entries').clear();
      transaction.objectStore('meta').put(this.state(-1));
    };
    await this.write(reset);
    let batch = [];
    for await (const [id, keys, scope] of records) {
      for (const row of rowsOf(id, keys, this.ordered, scope)) batch.push(row);
      if (batch.length < IDB_BATCH) continue;
      await this.put(batch);
      batch = [];
    }
    await this.put(batch, generation);
    this.generation = generation;
  }

  async apply(id, keys, generation, scope) {
    const slot = recordSlot(id);
    const wanted = new Map();
    for (const row of rowsOf(id, keys, this.ordered, scope)) {
      wanted.set(idbEntryKey(row.index, row.key), row);
    }
    const write = async (transaction) => {
      const store = transaction.objectStore('entries');
      const old = await idbRequest(
        store.index('slot').getAllKeys(IDBKeyRange.bound([slot], [slot, []])),
      );
      for (const key of old) {
        // Another id can share a slot only through a hash collision
        if (key[3] !== id) continue;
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
    const { scope = null } = query;
    let after = query.after;
    for (;;) {
      const from = after;
      const scan = (store) => idbSlotPage(store, name, scope, matches, from);
      const page = await observe(() => this.read(scan));
      yield* page.ids;
      if (!page.more) return;
      after = page.last;
    }
  }

  async lookup(name, query) {
    if (query.bounds) {
      return this.read((store) => idbOrderedPage(store, name, query));
    }
    const limit = query.limit ?? Infinity;
    const result = await this.read(async (store) => {
      if (query.tokens) return idbTextLookup(store, name, query, limit);
      const { source, head } = idbLookup(store, name, query);
      const range = idbRangeFor(head, query);
      if (!range) return { ids: [], truncated: false, slots: null };
      const cursor = source.openKeyCursor(range);
      const slots = await distinctIdbIds(cursor, limit, query.after);
      const ids = [...slots.keys()];
      return { ids, truncated: ids.length > limit, slots };
    });
    const { ids, truncated, slots } = result;
    return { ids: ids.slice(0, limit), truncated, slots };
  }

  async conflicts(name, key, id, scope) {
    const read = (store) => {
      const { source, head } = idbLookup(store, name, { scope });
      const range = idbExact(head, key);
      return distinctIdbIds(source.openKeyCursor(range), Infinity);
    };
    const slots = await this.read(read);
    return [...slots.keys()].filter((item) => item !== id);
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
