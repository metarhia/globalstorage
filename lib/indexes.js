'use strict';

const { readField, RESERVED_KEYS, partitionPoint } = require('./format.js');
const { codedError } = require('./format.js');
const { recordSlot } = require('./records.js');

// Key encoding: a tuple is the concatenation of its element encodings.
// Element = tag + body. Tags order the types:
//   0 missing (field absent) < 1 null < 2 false < 3 true < 4 number
//   < 5 string
// number: 16 hex digits of the IEEE-754 bits with the sign handled so hex
//   order is numeric order (-0 is encoded as 0)
// string: body with U+0000 escaped as U+0000 U+0001, closed by the
//   terminator U+0000 U+0000, so a prefix sorts before its extensions
// Comparing encoded strings by UTF-16 code units (IndexedDB string order)
// gives the typed order; a shorter tuple sorts before its extensions.
const TAG_MISSING = '0';
const TAG_NULL = '1';
const TAG_FALSE = '2';
const TAG_TRUE = '3';
const TAG_NUMBER = '4';
const TAG_STRING = '5';
const TAG_END = '6';
const TERMINATOR = '\u0000\u0000';
const KEY_MAX = '￿';
const MAX_KEYS_PER_RECORD = 1000;
const MAX_KEY_LENGTH = 1024;
const MAX_KEYS_LENGTH = 256 * 1024;
const MAX_FIELDS = 8;
const MAX_TOKEN_LENGTH = 64;
const MAX_TOKENS = 1000;
const CATCH_UP_BATCH = 64;
const SEPARATOR = /[^\p{L}\p{N}]+/u;
const CLASS_BOUNDS = {
  null: [TAG_NULL, TAG_FALSE],
  boolean: [TAG_FALSE, TAG_NUMBER],
  number: [TAG_NUMBER, TAG_STRING],
  string: [TAG_STRING, TAG_END],
};
const NUMBER_VIEW = new DataView(new ArrayBuffer(8));

const encodeNumber = (value) => {
  NUMBER_VIEW.setFloat64(0, value === 0 ? 0 : value);
  let high = NUMBER_VIEW.getUint32(0);
  let low = NUMBER_VIEW.getUint32(4);
  if (high >= 0x80000000) {
    high = ~high >>> 0;
    low = ~low >>> 0;
  } else {
    high += 0x80000000;
  }
  return high.toString(16).padStart(8, '0') + low.toString(16).padStart(8, '0');
};

const escapeString = (value) => value.replaceAll('\u0000', '\u0000\u0001');

const encodeElement = (value) => {
  if (value === undefined) return TAG_MISSING;
  if (value === null) return TAG_NULL;
  if (value === false) return TAG_FALSE;
  if (value === true) return TAG_TRUE;
  if (typeof value === 'number' && Number.isFinite(value)) {
    return TAG_NUMBER + encodeNumber(value);
  }
  if (typeof value === 'string') {
    return TAG_STRING + escapeString(value) + TERMINATOR;
  }
  throw new TypeError('Value cannot be an index key');
};

const encodeKey = (tuple) => {
  let key = '';
  for (let i = 0; i < tuple.length; i++) key += encodeElement(tuple[i]);
  return key;
};

const isScalar = (value) => {
  const type = typeof value;
  if (value === null || type === 'boolean' || type === 'string') return true;
  return type === 'number' && Number.isFinite(value);
};

const classOf = (value) => (value === null ? 'null' : typeof value);

const afterKeyPrefix = (prefix) => {
  for (let i = prefix.length - 1; i >= 0; i--) {
    const code = prefix.charCodeAt(i);
    if (code < 0xffff) {
      return prefix.slice(0, i) + String.fromCharCode(code + 1);
    }
  }
  return TAG_END;
};

// Bounds of a key range: tuple prefix, optional range on the next element,
// optional string prefix on the next element. Strings compared as keys:
// lower <= key (or <), key <= upper (or <)
const keyBounds = (prefix, range = null, startsWith = null) => {
  const head = encodeKey(prefix);
  let lower = head;
  let upper = head + KEY_MAX;
  let isLowerOpen = false;
  let isUpperOpen = false;
  if (range) {
    const { gt, gte, lt, lte } = range;
    const from = gte !== undefined ? gte : gt;
    const to = lte !== undefined ? lte : lt;
    if (from !== undefined) {
      const element = encodeElement(from);
      isLowerOpen = gte === undefined;
      lower = head + element + (isLowerOpen ? KEY_MAX : '');
    } else if (to !== undefined) {
      lower = head + CLASS_BOUNDS[classOf(to)][0];
    }
    if (to !== undefined) {
      const element = encodeElement(to);
      isUpperOpen = lte === undefined;
      upper = head + element + (isUpperOpen ? '' : KEY_MAX);
    } else if (from !== undefined) {
      upper = head + CLASS_BOUNDS[classOf(from)][1];
      isUpperOpen = true;
    }
  }
  // A continuation can narrow a string prefix from either side.
  if (startsWith !== null) {
    const start = head + TAG_STRING + escapeString(startsWith);
    const end = afterKeyPrefix(start);
    if (start > lower) {
      lower = start;
      isLowerOpen = false;
    }
    if (end <= upper) {
      upper = end;
      isUpperOpen = true;
    }
  }
  return { lower, upper, isLowerOpen, isUpperOpen };
};

const inBounds = (key, bounds) => {
  if (bounds.isLowerOpen ? key <= bounds.lower : key < bounds.lower) {
    return false;
  }
  return bounds.isUpperOpen ? key < bounds.upper : key <= bounds.upper;
};

const tokenClip = (part, maxLength) => {
  if (part.length <= maxLength) return part;
  const clipped = part.slice(0, maxLength);
  const last = clipped.charCodeAt(maxLength - 1);
  const isHigh = last >= 0xd800 && last <= 0xdbff;
  return isHigh ? clipped.slice(0, maxLength - 1) : clipped;
};

const tokenize = (text, limits = {}) => {
  const maxLength = limits.maxLength ?? MAX_TOKEN_LENGTH;
  const maxTokens = limits.maxTokens ?? MAX_TOKENS;
  const parts = text.normalize('NFKC').toLowerCase().split(SEPARATOR);
  const seen = new Set();
  const tokens = [];
  for (let i = 0; i < parts.length && tokens.length < maxTokens; i++) {
    if (parts[i] === '') continue;
    const token = tokenClip(parts[i], maxLength);
    if (token === '' || seen.has(token)) continue;
    seen.add(token);
    tokens.push(token);
  }
  return tokens;
};

const longest = (keys) => keys.reduce((n, key) => Math.max(n, key.length), 0);

const lengthOf = (keys) => keys.reduce((sum, key) => sum + key.length, 0);

// The keys of `heads` followed by each of `tails`, checked before they are
// built: a compound index repeats a long value for each value beside it
const joinKeys = (heads, tails) => {
  if (heads.length * tails.length > MAX_KEYS_PER_RECORD) {
    throw codedError('ELIMIT', 'Too many index keys for one record');
  }
  if (longest(heads) + longest(tails) > MAX_KEY_LENGTH) {
    throw codedError('ELIMIT', 'Index key is too long');
  }
  const total = lengthOf(heads) * tails.length + lengthOf(tails) * heads.length;
  if (total > MAX_KEYS_LENGTH) {
    throw codedError('ELIMIT', 'Index keys of one record are too long');
  }
  const keys = [];
  for (let i = 0; i < heads.length; i++) {
    for (let j = 0; j < tails.length; j++) keys.push(heads[i] + tails[j]);
  }
  return keys;
};

const elementKeys = (value, isUnique) => {
  const items = Array.isArray(value) ? value : [value];
  const keys = new Set();
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (item !== undefined && !isScalar(item)) continue;
    keys.add(encodeElement(item));
    if (keys.size > MAX_KEYS_PER_RECORD) {
      throw codedError('ELIMIT', 'Too many index keys for one record');
    }
  }
  if (keys.size === 0) keys.add(TAG_MISSING);
  if (isUnique) {
    keys.delete(TAG_MISSING);
    keys.delete(TAG_NULL);
  }
  return [...keys];
};

const expandKeys = (definition, data, isUnique) => {
  let keys = [''];
  for (let i = 0; i < definition.fields.length; i++) {
    const value = readField(data, definition.fields[i]);
    keys = joinKeys(keys, elementKeys(value, isUnique));
  }
  return keys;
};

const valueKeys = (definition, data) => expandKeys(definition, data, false);

const referenceKeys = (definition, data) => {
  const value = readField(data, definition.fields[0]);
  const items = Array.isArray(value) ? value : [value];
  const ids = new Set();
  for (let i = 0; i < items.length; i++) {
    if (typeof items[i] === 'string') ids.add(items[i]);
    if (ids.size > MAX_KEYS_PER_RECORD) {
      throw codedError('ELIMIT', 'Too many reference keys for one record');
    }
  }
  return joinKeys(
    [''],
    [...ids].map((id) => encodeKey([id])),
  );
};

const textOf = (value, parts) => {
  if (typeof value === 'string') parts.push(value);
  if (!Array.isArray(value)) return;
  for (let i = 0; i < value.length; i++) {
    if (typeof value[i] === 'string') parts.push(value[i]);
  }
};

const textTokens = (definition, data, limits) => {
  const parts = [];
  for (let i = 0; i < definition.fields.length; i++) {
    textOf(readField(data, definition.fields[i]), parts);
  }
  return tokenize(parts.join('\n'), limits);
};

const textKeys = (definition, data) => {
  const tokens = textTokens(definition, data);
  return tokens.map((token) => encodeKey([token]));
};

const ENTRY_BUILDERS = {
  value: valueKeys,
  reference: referenceKeys,
  text: textKeys,
};

const indexEntries = (definition, data) =>
  ENTRY_BUILDERS[definition.kind](definition, data);

// Keys taking part in the uniqueness rule: tuples with a null or missing
// component never conflict (SQL-like), the rest are exact tuples
const uniqueEntries = (definition, data) => {
  if (!definition.unique) return [];
  return expandKeys(definition, data, true);
};

const isFieldName = (name) => {
  if (typeof name !== 'string' || name === '') return false;
  const path = name.split('.');
  for (let i = 0; i < path.length; i++) {
    if (path[i] === '' || RESERVED_KEYS.includes(path[i])) return false;
  }
  return true;
};

const parseDeclaration = (raw) => {
  if (typeof raw === 'string') return { fields: [raw] };
  const isObject = typeof raw === 'object' && raw !== null;
  if (!isObject || !Array.isArray(raw.fields)) {
    throw new TypeError('Invalid index declaration');
  }
  return raw;
};

const createDefinition = (entity, kind, paths, flags) => {
  const names = paths.map((path) => path.join('.'));
  const name = flags.name ?? `${entity}.${names.join('.')}`;
  return { name, entity, fields: paths, unique: flags.unique === true, kind };
};

const declaredDefinition = (entity, raw) => {
  const declaration = parseDeclaration(raw);
  const { fields } = declaration;
  const isValid = fields.length > 0 && fields.length <= MAX_FIELDS;
  if (!isValid || !fields.every(isFieldName)) {
    throw new TypeError(`Invalid index fields in ${entity}`);
  }
  const hasName = declaration.name !== undefined;
  if (hasName && !isFieldName(declaration.name)) {
    throw new TypeError(`Invalid index name in ${entity}`);
  }
  const paths = fields.map((field) => field.split('.'));
  const kind = declaration.text === true ? 'text' : 'value';
  if (kind === 'text' && declaration.unique) {
    throw new TypeError('Text index cannot be unique');
  }
  return createDefinition(entity, kind, paths, declaration);
};

// Declared indexes, a reference index per reference field and one text
// index over every text path of a normalized entity
const entityDefinitions = (entity) => {
  const { name } = entity;
  const definitions = [];
  const texts = new Map();
  for (const raw of entity.indexes) {
    const definition = declaredDefinition(name, raw);
    if (definition.kind === 'text') {
      for (const path of definition.fields) texts.set(path.join('.'), path);
      continue;
    }
    // A declared scalar contributes exactly one key, even for null or a
    // missing optional field. Only these indexes can count and page rows.
    const [path] = definition.fields;
    const field = entity.fields.get(path[0]);
    if (definition.fields.length === 1 && path.length === 1 && field) {
      definition.ordered =
        !field.many && ['string', 'number', 'boolean'].includes(field.type);
    }
    definitions.push(definition);
  }
  for (const field of entity.fields.values()) {
    if (field.isText) texts.set(field.name, [field.name]);
    if (!field.reference) continue;
    const paths = [[field.name]];
    const definition = createDefinition(name, 'reference', paths, {});
    const isCovered = definitions.some((item) => item.name === definition.name);
    if (!isCovered) definitions.push(definition);
  }
  if (texts.size > 0) {
    const flags = { name: `${name}.$text` };
    const paths = [...texts.values()];
    definitions.push(createDefinition(name, 'text', paths, flags));
  }
  return definitions;
};

const normalizeIndexes = (entities) => {
  const definitions = [];
  const names = new Set();
  for (const entity of entities.values()) {
    const items = entityDefinitions(entity);
    for (let i = 0; i < items.length; i++) {
      if (names.has(items[i].name)) {
        throw new TypeError(`Duplicate index ${items[i].name}`);
      }
      names.add(items[i].name);
      definitions.push(items[i]);
    }
  }
  return definitions;
};

const keyIndex = (sorted, key) => partitionPoint(sorted, (item) => item < key);

// Keep the same order as the browser indexes. Scope precedes the value for
// a scoped search, and the public id breaks ties in both orders.
const compareIndexRows = (a, b, scoped) => {
  if (scoped && a.scope !== b.scope) return a.scope < b.scope ? -1 : 1;
  if (a.key !== b.key) return a.key < b.key ? -1 : 1;
  if (a.id === b.id) return 0;
  return a.id < b.id ? -1 : 1;
};

class MemoryTable {
  constructor() {
    this.entries = new Map();
    this.sorted = null;
    this.orders = null;
  }

  // Only an order that has served a page needs maintaining.
  changeOrder(key, id, scope, insert) {
    if (!this.orders) return;
    const row = { key, id, scope };
    for (const [scoped, rows] of this.orders) {
      const at = partitionPoint(
        rows,
        (item) => compareIndexRows(item, row, scoped) < 0,
      );
      if (insert) rows.splice(at, 0, row);
      else rows.splice(at, 1);
    }
  }

  add(key, id, scope) {
    this.changeOrder(key, id, scope, true);
    const ids = this.entries.get(key);
    if (ids) return void ids.add(id);
    this.entries.set(key, new Set([id]));
    if (!this.sorted) return;
    this.sorted.splice(keyIndex(this.sorted, key), 0, key);
  }

  remove(key, id, scope) {
    this.changeOrder(key, id, scope, false);
    const ids = this.entries.get(key);
    if (!ids) return;
    ids.delete(id);
    if (ids.size > 0) return;
    this.entries.delete(key);
    if (!this.sorted) return;
    this.sorted.splice(keyIndex(this.sorted, key), 1);
  }

  keys() {
    if (!this.sorted) this.sorted = [...this.entries.keys()].sort();
    return this.sorted;
  }

  // The two orders can share their row objects.
  orderedRows(scoped, owned) {
    this.orders ??= new Map();
    if (this.orders.has(scoped)) return this.orders.get(scoped);
    const other = this.orders.get(!scoped);
    const rows = other ? other.slice() : [];
    if (!other) {
      for (const [key, ids] of this.entries) {
        for (const id of ids) {
          rows.push({ key, id, scope: owned.get(id).scope });
        }
      }
    }
    rows.sort((a, b) => compareIndexRows(a, b, scoped));
    this.orders.set(scoped, rows);
    return rows;
  }

  page({ bounds, scope, offset, limit }, owned) {
    const scoped = scope !== null;
    const rows = this.orderedRows(scoped, owned);
    const boundary = (value, inclusive) =>
      partitionPoint(rows, (item) => {
        if (scoped && item.scope !== scope) return item.scope < scope;
        return inclusive ? item.key <= value : item.key < value;
      });
    const first = boundary(bounds.lower, bounds.isLowerOpen);
    const end = boundary(bounds.upper, !bounds.isUpperOpen);
    const start = first + offset;
    const ids = rows
      .slice(start, Math.min(start + limit, end))
      .map((row) => row.id);
    return { ids, total: Math.max(0, end - first) };
  }
}

// Hydration checks the full text predicate, including intersections.
const indexKeyFilter = (query) => {
  if (query.tokens) {
    const tokens = new Set(query.tokens.map((token) => encodeKey([token])));
    return (key) => tokens.has(key);
  }
  if (query.eq) {
    const value = encodeKey(query.eq);
    return (key) => key === value;
  }
  const bounds = keyBounds(query.prefix ?? [], query.range, query.startsWith);
  return (key) => inBounds(key, bounds);
};

function* rangeSets(table, bounds) {
  const sorted = table.keys();
  const { lower } = bounds;
  let i = bounds.isLowerOpen
    ? partitionPoint(sorted, (item) => item <= lower)
    : keyIndex(sorted, lower);
  for (; i < sorted.length && inBounds(sorted[i], bounds); i++) {
    yield table.entries.get(sorted[i]);
  }
}

// Id sets of the keys a lookup matches; text AND keeps ids found in all sets
const matchedSets = (table, query) => {
  const idsOf = (key) => table.entries.get(key) ?? new Set();
  if (query.tokens) {
    const sets = query.tokens.map((token) => idsOf(encodeKey([token])));
    if (query.mode === 'or') return sets;
    const [smallest, ...rest] = sets.toSorted((a, b) => a.size - b.size);
    if (!smallest) return [];
    return [smallest.values().filter((id) => rest.every((set) => set.has(id)))];
  }
  if (query.eq) return [idsOf(encodeKey(query.eq))];
  return rangeSets(
    table,
    keyBounds(query.prefix ?? [], query.range, query.startsWith),
  );
};

// Distinct ids `isWanted` takes, in set order, up to limit + 1
const collectIds = (sets, limit, isWanted) => {
  const found = new Set();
  for (const ids of sets) {
    for (const id of ids) {
      if (!isWanted(id)) continue;
      found.add(id);
      if (found.size > limit) return [...found];
    }
  }
  return [...found];
};

// Keys per record and index. Never persisted: the generation stays -1, so
// every IndexSet open builds it.
class MemoryIndex {
  generation = -1;
  tables = new Map();
  owned = new Map();
  slots = new Map();
  unordered = new Set();
  sortedIds = null;

  // Nothing is persisted, so an opened index is always unbuilt
  open() {
    this.generation = -1;
    return Promise.resolve();
  }

  clear() {
    this.tables.clear();
    this.owned.clear();
    this.slots.clear();
    this.unordered.clear();
    this.sortedIds = null;
  }

  async build(records) {
    this.clear();
    try {
      for await (const [id, keys, scope] of records) {
        this.apply(id, keys, undefined, scope);
      }
    } catch (error) {
      this.clear();
      throw error;
    }
  }

  // Touches only the keys that changed: sorted key lists splice per change
  apply(id, keys, generation, scope) {
    const old = this.owned.get(id);
    for (const [name, list] of old?.keys ?? []) {
      const kept = new Set(keys.get(name));
      const table = this.tables.get(name);
      for (const key of list) {
        if (!kept.has(key)) table.remove(key, id, old.scope);
      }
    }
    for (const [name, list] of keys) {
      let table = this.tables.get(name);
      if (!table) {
        table = new MemoryTable();
        this.tables.set(name, table);
      }
      const had = new Set(old?.keys.get(name));
      for (const key of list) if (!had.has(key)) table.add(key, id, scope);
    }
    if (!!old !== keys.size > 0) this.sortedIds = null;
    if (keys.size > 0) {
      this.owned.set(id, { keys, scope });
      if (!old) this.slots.set(id, recordSlot(id));
    } else {
      this.owned.delete(id);
      this.slots.delete(id);
    }
  }

  lookup(name, query) {
    const table = this.tables.get(name) ?? new MemoryTable();
    if (query.bounds) return table.page(query, this.owned);
    const { limit = Infinity, after, scope = null } = query;
    const { slots, owned } = this;
    const isWanted = (id) =>
      (after === undefined || slots.get(id) > after) &&
      (scope === null || owned.get(id).scope === scope);
    const ids = collectIds(matchedSets(table, query), limit, isWanted);
    const truncated = ids.length > limit;
    return { ids: truncated ? ids.slice(0, limit) : ids, truncated, slots };
  }

  // One candidate per record even when several of its keys match.
  async *scanIds(name, query) {
    const matches = indexKeyFilter(query);
    const { scope = null } = query;
    const { slots } = this;
    this.sortedIds ??= [...this.owned.keys()].sort(
      (a, b) =>
        Number(slots.get(a) > slots.get(b)) -
        Number(slots.get(a) < slots.get(b)),
    );
    const ids = this.sortedIds;
    const start = query.after
      ? partitionPoint(ids, (id) => slots.get(id) <= query.after)
      : 0;
    for (let i = start; i < ids.length; i++) {
      const id = ids[i];
      const row = this.owned.get(id);
      if (scope !== null && row?.scope !== scope) continue;
      if (row?.keys.get(name)?.some(matches)) yield id;
    }
  }

  conflicts(name, key, id, scope) {
    const ids = this.tables.get(name)?.entries.get(key) ?? [];
    const isOther = (item) =>
      item !== id && this.owned.get(item).scope === scope;
    return [...ids].filter(isOther);
  }

  // Keys live in memory only: no disk, and the logical size is the text
  // length of keys and ids, not the engine's real footprint
  usage() {
    let entries = 0;
    let logical = 0;
    for (const table of this.tables.values()) {
      for (const [key, ids] of table.entries) {
        for (const id of ids) {
          entries++;
          logical += key.length + id.length;
        }
      }
    }
    return { medium: 'memory', entries, logical, observable: 0, allocated: 0 };
  }

  close() {
    this.clear();
  }
}

// Definitions and record keys over a backend: a memory index, or a persisted
// IndexedDB or file index that falls back to memory. Records come from
// `source`, and the commits a file index missed come from its journal
class IndexSet {
  constructor(definitions, backend, source) {
    this.backend = backend;
    this.source = source;
    this.byEntity = Map.groupBy(definitions, (item) => item.entity);
    this.ready = null;
  }

  definitionsOf(entity) {
    return this.byEntity.get(entity) ?? [];
  }

  // Index keys of a record by index name; none when data is null
  keysOf(entity, data) {
    const keys = new Map();
    if (data === null) return keys;
    for (const definition of this.definitionsOf(entity)) {
      // Before an explicit schema upgrade an older row may still contain
      // an array or object. Its keys cannot count or order records.
      if (definition.ordered) {
        const value = data[definition.fields[0][0]];
        if (value !== undefined && !isScalar(value)) {
          this.backend.unordered.add(definition.name);
        }
      }
      keys.set(definition.name, indexEntries(definition, data));
    }
    return keys;
  }

  async *records() {
    const filter = { entities: this.byEntity };
    for await (const { meta, data } of this.source.scan(filter)) {
      yield [meta.id, this.keysOf(meta.entity, data), meta.scope];
    }
  }

  invalidate() {
    this.ready = null;
    this.backend.generation = -1;
  }

  // A persisted index matching the storage sequence, or catching up with
  // it, follows commits from open; any other one is rebuilt on first use.
  // A store without commits is built at once, from records that are
  // normally absent, and then follows every write: no first query has to
  // read what was written before it. One ahead of the files, which lost a
  // commit it kept, forgets its generation: commits before that use would
  // otherwise reach it again. The backend learns the generation it opens
  // against: a file index behind it removes what a crash left
  async adopt() {
    const adopt = async () => {
      const target = this.source.generation();
      await this.backend.open(target);
      if (await this.#catchUp()) return true;
      if (target !== 0) return false;
      await this.backend.build(this.records(), target);
      return true;
    };
    const isCurrent = await adopt().catch(() => false);
    if (isCurrent) this.ready ??= Promise.resolve();
    else this.backend.generation = -1;
  }

  // The current value of each record changed after the saved generation,
  // in the order of their last change: a crash after any of them leaves a
  // generation the journal can catch up from again. True when current
  async #catchUp() {
    const { backend, source } = this;
    const target = source.generation();
    const { generation } = backend;
    if (generation === target) return true;
    const isBehind = generation >= 0 && generation < target;
    if (!isBehind || !backend.epoch) return false;
    const entries = await source.since(backend.epoch, generation);
    if (entries === null) return false;
    const latest = new Map();
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      if (!this.byEntity.has(entry.entity)) continue;
      latest.delete(entry.id);
      latest.set(entry.id, entry);
    }
    const changes = [...latest.values()];
    for (let i = 0; i < changes.length; i += CATCH_UP_BATCH) {
      const batch = changes.slice(i, i + CATCH_UP_BATCH);
      const items = await source.getMany(batch.map((entry) => entry.id));
      for (let j = 0; j < batch.length; j++) {
        const entry = batch[j];
        const item = items[j];
        const data = item ? item.data : null;
        const scope = item ? item.meta.scope : entry.scope;
        const keys = this.keysOf(entry.entity, data);
        await backend.apply(entry.id, keys, entry.seq, scope);
      }
    }
    backend.generation = target;
    return true;
  }

  // All callers hold the owner's record lock. Concurrent readers share an
  // initialization, while publication and recovery exclude readers.
  ensure() {
    this.ready ??= this.open().catch((error) => {
      this.ready = null;
      throw error;
    });
    return this.ready;
  }

  async open() {
    const target = this.source.generation();
    try {
      await this.backend.open(target);
      const isCurrent = await this.#catchUp().catch(() => false);
      if (!isCurrent) await this.backend.build(this.records(), target);
    } catch (error) {
      if (this.backend instanceof MemoryIndex) throw error;
      this.backend.close();
      this.backend = new MemoryIndex();
      await this.backend.build(this.records());
    }
  }

  // A damaged persisted index is never trusted: it is rebuilt and read
  // again once
  async read(read) {
    const ready = this.ensure();
    await ready;
    try {
      const result = await read();
      if (this.ready === ready) return result;
    } catch (error) {
      if (error?.code !== 'ECORRUPT') throw error;
      if (this.ready === ready) this.invalidate();
    }
    await this.ensure();
    return read();
  }

  lookup(name, query) {
    return this.read(() => {
      if (query.bounds && this.backend.unordered.has(name)) return null;
      return this.backend.lookup(name, query);
    });
  }

  async apply({ id, entity, after, generation, scope }) {
    if (!this.ready) return;
    try {
      await this.backend.apply(
        id,
        this.keysOf(entity, after),
        generation,
        scope,
      );
    } catch {
      this.invalidate();
    }
  }

  // The unique indexes in which another record of the scope holds a key of
  // data: the index is current and answers alone. A record
  // with more keys than an index takes is refused here, before its commit:
  // after it, the failure would disable the index for every collection
  async conflicts(entity, data, id, scope) {
    const definitions = this.definitionsOf(entity);
    for (const definition of definitions) {
      if (definition.kind !== 'text') indexEntries(definition, data);
    }
    const unique = definitions.filter((item) => item.unique);
    if (unique.length === 0) return [];
    return this.read(async () => {
      const found = [];
      for (const definition of unique) {
        const { name } = definition;
        for (const key of uniqueEntries(definition, data)) {
          const ids = await this.backend.conflicts(name, key, id, scope);
          if (ids.length > 0 && !found.includes(name)) found.push(name);
        }
      }
      return found;
    });
  }

  usage() {
    return this.backend.usage();
  }

  close() {
    return this.backend.close();
  }
}

module.exports = {
  normalizeIndexes,
  encodeKey,
  keyBounds,
  inBounds,
  tokenize,
  textTokens,
  indexKeyFilter,
  isScalar,
  isFieldName,
  MemoryIndex,
  IndexSet,
};
