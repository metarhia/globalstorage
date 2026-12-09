'use strict';

const { readField, RESERVED_KEYS, partitionPoint } = require('./format.js');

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
const MAX_FIELDS = 8;
const MAX_TOKEN_LENGTH = 64;
const MAX_TOKENS = 1000;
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
  if (startsWith !== null) {
    lower = head + TAG_STRING + escapeString(startsWith);
    upper = afterKeyPrefix(lower);
    isUpperOpen = true;
  } else if (range) {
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

const elementKeys = (value, isUnique) => {
  const items = Array.isArray(value) ? value : [value];
  const keys = new Set();
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (item !== undefined && !isScalar(item)) continue;
    keys.add(encodeElement(item));
    if (keys.size > MAX_KEYS_PER_RECORD) {
      throw new RangeError('Too many index keys for one record');
    }
  }
  if (keys.size === 0 && Array.isArray(value)) keys.add(TAG_MISSING);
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
    const parts = elementKeys(value, isUnique);
    if (keys.length * parts.length > MAX_KEYS_PER_RECORD) {
      throw new RangeError('Too many index keys for one record');
    }
    const next = [];
    for (let j = 0; j < keys.length; j++) {
      for (let k = 0; k < parts.length; k++) next.push(keys[j] + parts[k]);
    }
    keys = next;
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
      throw new RangeError('Too many reference keys for one record');
    }
  }
  return [...ids].map((id) => encodeKey([id]));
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
  const unique = flags.unique === true;
  const multi = flags.multi === true;
  return { name, entity, fields: paths, unique, multi, kind };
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

const referenceOf = (description) => {
  const isObject = typeof description === 'object' && description !== null;
  if (!isObject) return null;
  if (typeof description.one === 'string') return { many: false };
  if (typeof description.many === 'string') return { many: true };
  return null;
};

const isTextField = (description) =>
  typeof description === 'object' &&
  description !== null &&
  description.text === true;

const textDefinition = (entity, textPaths) => {
  const name = `${entity}.$text`;
  const fields = textPaths;
  return { name, entity, fields, unique: false, multi: true, kind: 'text' };
};

const entityDefinitions = (entity, schema) => {
  const fields = schema.fields ?? {};
  const declared = schema.indexes ?? [];
  const definitions = [];
  const textPaths = [];
  for (let i = 0; i < declared.length; i++) {
    const definition = declaredDefinition(entity, declared[i]);
    if (definition.kind !== 'text') definitions.push(definition);
    else textPaths.push(...definition.fields);
  }
  const names = Object.keys(fields);
  for (let i = 0; i < names.length; i++) {
    const name = names[i];
    if (!isFieldName(name)) throw new TypeError(`Invalid field name ${name}`);
    const reference = referenceOf(fields[name]);
    if (reference) {
      const flags = { multi: reference.many };
      const definition = createDefinition(entity, 'reference', [[name]], flags);
      const isCovered = definitions.some(
        (item) => item.name === definition.name,
      );
      if (!isCovered) definitions.push(definition);
    }
    if (isTextField(fields[name])) textPaths.push([name]);
  }
  const unique = [];
  const seen = new Set();
  for (let i = 0; i < textPaths.length; i++) {
    const text = textPaths[i].join('.');
    if (!seen.has(text)) unique.push(textPaths[i]);
    seen.add(text);
  }
  if (unique.length > 0) definitions.push(textDefinition(entity, unique));
  return definitions;
};

const normalizeIndexes = (entities) => {
  const definitions = [];
  const names = new Set();
  for (const entity of entities.keys()) {
    const items = entityDefinitions(entity, entities.get(entity));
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

class MemoryTable {
  constructor() {
    this.entries = new Map();
    this.sorted = null;
  }

  add(key, id) {
    const ids = this.entries.get(key);
    if (ids) return void ids.add(id);
    this.entries.set(key, new Set([id]));
    if (!this.sorted) return;
    this.sorted.splice(keyIndex(this.sorted, key), 0, key);
  }

  remove(key, id) {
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
}

const finishLookup = (ids, limit) => {
  const truncated = ids.length > limit;
  return { ids: truncated ? ids.slice(0, limit) : ids, truncated };
};

class MemoryIndex {
  constructor(definitions) {
    this.isShared = false;
    this.generation = -1;
    this.byEntity = Map.groupBy(definitions, (item) => item.entity);
    this.tables = new Map();
    this.owned = new Map();
    for (let i = 0; i < definitions.length; i++) {
      this.tables.set(definitions[i].name, new MemoryTable());
    }
  }

  open() {
    return Promise.resolve();
  }

  clear() {
    this.generation = -1;
    this.owned.clear();
    for (const table of this.tables.values()) {
      table.entries.clear();
      table.sorted = null;
    }
  }

  // IndexSet serializes build and apply on its queue
  async build(source, generation) {
    this.clear();
    try {
      const filter = { entities: this.byEntity };
      for await (const item of source.scan(filter)) {
        if (item.meta.deleted) continue;
        this.replace(item.meta.id, item.meta.entity, item.data);
      }
    } catch (error) {
      this.clear();
      throw error;
    }
    this.generation = generation;
  }

  // Touches only the keys that changed: sorted key lists splice per change
  replace(id, entity, data) {
    const old = this.owned.get(id);
    const definitions = data ? this.byEntity.get(entity) : null;
    const created = new Map();
    for (const definition of definitions ?? []) {
      created.set(definition.name, indexEntries(definition, data));
    }
    if (old) {
      for (const [name, keys] of old) {
        const table = this.tables.get(name);
        const kept = new Set(created.get(name));
        for (const key of keys) if (!kept.has(key)) table.remove(key, id);
      }
    }
    for (const [name, keys] of created) {
      const table = this.tables.get(name);
      const had = new Set(old?.get(name));
      for (const key of keys) if (!had.has(key)) table.add(key, id);
    }
    if (created.size > 0) this.owned.set(id, created);
    else this.owned.delete(id);
  }

  apply(change) {
    if (this.generation < 0) return false;
    this.replace(change.id, change.entity, change.after);
    if (change.generation > this.generation) {
      this.generation = change.generation;
    }
    return true;
  }

  applyMany(changes, generation) {
    if (this.generation < 0) return false;
    for (let i = 0; i < changes.length; i++) {
      const change = changes[i];
      this.replace(change.id, change.entity, change.after);
    }
    this.generation = generation;
    return true;
  }

  textLookup(table, query, limit) {
    const sets = [];
    for (let i = 0; i < query.tokens.length; i++) {
      const ids = table.entries.get(encodeKey([query.tokens[i]]));
      if (ids) sets.push(ids);
      else if (query.mode !== 'or') return [];
    }
    if (query.mode === 'or') {
      const found = new Set();
      for (let i = 0; i < sets.length; i++) {
        for (const id of sets[i]) {
          found.add(id);
          if (found.size > limit) return [...found];
        }
      }
      return [...found];
    }
    const smallest = sets.toSorted((a, b) => a.size - b.size);
    const ids = [];
    for (const id of smallest[0] ?? []) {
      if (smallest.every((set) => set.has(id))) ids.push(id);
      if (ids.length > limit) break;
    }
    return ids;
  }

  lookup(name, query) {
    const table = this.tables.get(name);
    if (!table) throw new RangeError(`Unknown index ${name}`);
    const limit = query.limit ?? Infinity;
    if (query.tokens) {
      return finishLookup(this.textLookup(table, query, limit), limit);
    }
    if (query.eq) {
      const ids = table.entries.get(encodeKey(query.eq));
      return finishLookup(
        ids ? Array.from(ids.values().take(limit + 1)) : [],
        limit,
      );
    }
    const bounds = keyBounds(query.prefix ?? [], query.range, query.startsWith);
    const sorted = table.keys();
    const { lower, isLowerOpen } = bounds;
    const start = isLowerOpen
      ? partitionPoint(sorted, (item) => item <= lower)
      : keyIndex(sorted, lower);
    const found = new Set();
    for (let i = start; i < sorted.length; i++) {
      if (!inBounds(sorted[i], bounds)) break;
      for (const id of table.entries.get(sorted[i])) {
        found.add(id);
        if (found.size > limit) break;
      }
      if (found.size > limit) break;
    }
    return finishLookup([...found], limit);
  }

  conflicts(name, key, id) {
    const ids = this.tables.get(name).entries.get(key);
    if (!ids) return [];
    return [...ids].filter((item) => item !== id);
  }

  close() {
    this.clear();
  }
}

const CATCH_UP_MAX_IDS = 5000;
const SYNC_ATTEMPTS = 3;
const HYDRATE_BATCH = 16;

class IndexSet {
  constructor(definitions, backend) {
    this.backend = backend;
    this.byEntity = Map.groupBy(definitions, (item) => item.entity);
    this.isStale = false;
    this.pending = null;
    this.tail = Promise.resolve();
  }

  definitionsOf(entity) {
    return this.byEntity.get(entity) ?? [];
  }

  invalidate() {
    this.isStale = true;
  }

  isReady() {
    return !this.isStale && this.backend.generation >= 0;
  }

  enqueue(task) {
    const result = this.tail.then(task);
    this.tail = result.catch(() => {});
    return result;
  }

  ensure(source) {
    if (this.pending) return this.pending;
    const run = () => this.sync(source);
    this.pending = this.enqueue(run).finally(() => {
      this.pending = null;
    });
    return this.pending;
  }

  async sync(source) {
    await this.backend.open();
    for (let attempt = 0; attempt < SYNC_ATTEMPTS; attempt++) {
      const target = await source.generation();
      const current = this.backend.generation;
      if (!this.isStale && current === target) return true;
      const canCatchUp = !this.isStale && current >= 0 && current < target;
      const caught = canCatchUp
        ? await this.catchUp(source, current, target)
        : false;
      if (caught) continue;
      this.isStale = true;
      await this.backend.build(source, target);
      this.isStale = false;
    }
    const last = await source.generation();
    return !this.isStale && this.backend.generation === last;
  }

  async catchUp(source, from, target) {
    const changed = await source.changedIds(from);
    if (!changed.complete || changed.ids.length > CATCH_UP_MAX_IDS) {
      return false;
    }
    const changes = [];
    for (let i = 0; i < changed.ids.length; i += HYDRATE_BATCH) {
      const ids = changed.ids.slice(i, i + HYDRATE_BATCH);
      const items = await source.getMany(ids);
      for (let j = 0; j < ids.length; j++) {
        const item = items[j];
        const isLive = item && !item.meta.deleted;
        const entity = item ? item.meta.entity : null;
        const after = isLive ? item.data : null;
        changes.push({ id: ids[j], entity, generation: target, after });
      }
    }
    return this.backend.applyMany(changes, target);
  }

  apply(change) {
    if (this.pending || !this.isReady()) return Promise.resolve(false);
    const run = async () => {
      const { backend } = this;
      if (this.isStale || backend.generation < 0) return;
      if (change.previous !== backend.generation) return;
      try {
        await backend.apply(change);
      } catch {
        this.isStale = true;
      }
    };
    return this.enqueue(run);
  }

  async lookup(name, query) {
    return this.backend.lookup(name, query);
  }

  async conflictsFor(source, entity, data, id, scope, ready = false) {
    const definitions = this.definitionsOf(entity);
    const found = [];
    if (!ready) {
      const isReady = await this.ensure(source);
      if (!isReady) throw new Error('Index is not ready');
    }
    for (let i = 0; i < definitions.length; i++) {
      const definition = definitions[i];
      if (!definition.unique) continue;
      const keys = uniqueEntries(definition, data);
      for (let j = 0; j < keys.length; j++) {
        const { name } = definition;
        const ids = await this.backend.conflicts(name, keys[j], id);
        const verified = await this.verify(
          source,
          definition,
          keys[j],
          ids,
          scope,
        );
        if (verified.length > 0) {
          found.push({ index: definition.name, ids: verified });
        }
      }
    }
    return found;
  }

  async verify(source, definition, key, ids, scope) {
    const verified = [];
    for (let i = 0; i < ids.length; i++) {
      const item = await source.get(ids[i]);
      if (!item || item.meta.deleted) continue;
      if (item.meta.entity !== definition.entity) continue;
      if (scope !== undefined && item.meta.scope !== scope) continue;
      if (uniqueEntries(definition, item.data).includes(key)) {
        verified.push(ids[i]);
      }
    }
    return verified;
  }

  close() {
    return this.backend.close();
  }
}

// Unique keys held only in memory, for entities whose values may not be
// written to an index; each record's keys are replaced as it changes
class UniqueKeys {
  #definitions = [];
  #owners = new Map();
  #keys = new Map();

  constructor(definitions) {
    this.#definitions = definitions.filter((definition) => definition.unique);
  }

  #keysOf(scope, data) {
    const keys = [];
    for (const definition of this.#definitions) {
      const { name } = definition;
      for (const key of uniqueEntries(definition, data)) {
        keys.push({ name, key: JSON.stringify([name, scope, key]) });
      }
    }
    return keys;
  }

  set(id, scope, data) {
    this.delete(id);
    if (data === null) return;
    const keys = this.#keysOf(scope, data).map(({ key }) => key);
    for (const key of keys) {
      const owners = this.#owners.get(key);
      if (owners) owners.add(id);
      else this.#owners.set(key, new Set([id]));
    }
    this.#keys.set(id, keys);
  }

  delete(id) {
    const keys = this.#keys.get(id);
    if (!keys) return;
    this.#keys.delete(id);
    for (const key of keys) {
      const owners = this.#owners.get(key);
      owners.delete(id);
      if (owners.size === 0) this.#owners.delete(key);
    }
  }

  // Names of unique definitions whose keys another record already holds
  conflicts(id, scope, data) {
    const names = new Set();
    for (const { name, key } of this.#keysOf(scope, data)) {
      const owners = this.#owners.get(key);
      if (owners && (owners.size > 1 || !owners.has(id))) names.add(name);
    }
    return Array.from(names);
  }
}

module.exports = {
  normalizeIndexes,
  encodeKey,
  keyBounds,
  tokenize,
  textTokens,
  indexEntries,
  uniqueEntries,
  isScalar,
  isFieldName,
  MemoryIndex,
  IndexSet,
  UniqueKeys,
};
