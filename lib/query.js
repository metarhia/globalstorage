'use strict';

const { isPlainObject, partitionPoint, isIntegerInRange } = require('metautil');
const { isHashObject } = require('metautil');

const { readField, fieldPath, copyJson, sameJson } = require('./format.js');
const { isJson, isDigest, isScalar, compareText } = require('./format.js');
const { recordSlot } = require('./records.js');
const { codedError } = require('./format.js');
const { tokenize, textTokens } = require('./indexes.js');
const { isFieldName, keyBounds } = require('./indexes.js');

const QUERY_MAX_LIMIT = 1000;
const QUERY_MAX_OFFSET = 10000;
const QUERY_MAX_TOKENS = 32;
const QUERY_MAX_IN = 1000;
const QUERY_MAX_CANDIDATES = 10000;
const QUERY_BATCH = 16;
const OPERATORS = ['eq', 'ne', 'gt', 'gte', 'lt', 'lte', 'in', 'prefix'];
const RANGE_OPERATORS = ['gt', 'gte', 'lt', 'lte'];
const ELEMENT_OPERATORS = ['in', 'prefix', ...RANGE_OPERATORS];
const RANK_BY_TYPE = { boolean: 2, number: 4, string: 5 };

const queryPath = (field) => {
  if (typeof field !== 'string') throw new TypeError('Invalid query field');
  if (!isFieldName(field)) throw new TypeError('Invalid query field path');
  return fieldPath(field);
};

const isOperatorObject = (value) => {
  if (!isHashObject(value)) return false;
  const keys = Object.keys(value);
  if (keys.length === 0) return false;
  const known = keys.filter((key) => OPERATORS.includes(key));
  if (known.length !== keys.length) {
    if (known.length > 0) throw new TypeError('Mixed operator and field keys');
    return false;
  }
  return true;
};

// The items of an `in`, so that a long list is not walked for each element
const membersOf = (list) => ({
  scalars: new Set(list.filter(isScalar)),
  nested: list.filter((item) => !isScalar(item)),
});

const isMember = (element, { scalars, nested }) =>
  scalars.has(element) || nested.some((item) => sameJson(element, item));

const normalizeCondition = (field, value) => {
  const path = queryPath(field);
  const raw = isOperatorObject(value) ? value : { eq: value };
  const ops = {};
  const keys = Object.keys(raw);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    const operand = raw[key];
    if (!isJson(operand)) throw new TypeError('Invalid query operand');
    ops[key] = copyJson(operand);
  }
  if (ops.in !== undefined) {
    const isList = Array.isArray(ops.in) && ops.in.length <= QUERY_MAX_IN;
    if (!isList) throw new TypeError('Invalid "in" operand');
  }
  if (ops.prefix !== undefined && typeof ops.prefix !== 'string') {
    throw new TypeError('Invalid "prefix" operand');
  }
  for (let i = 0; i < RANGE_OPERATORS.length; i++) {
    const op = RANGE_OPERATORS[i];
    if (Object.hasOwn(ops, op) && (ops[op] === null || !isScalar(ops[op]))) {
      throw new TypeError(`Invalid ${op} operand`);
    }
  }
  const members = ops.in === undefined ? null : membersOf(ops.in);
  return { path, name: path.join('.'), ops, members };
};

const normalizeSort = (sort) => {
  if (sort === undefined || sort === null) return [];
  const list = Array.isArray(sort) ? sort : [sort];
  return list.map((item) => {
    if (typeof item !== 'string' || item === '') {
      throw new TypeError('Invalid sort');
    }
    const isDesc = item[0] === '-';
    const path = queryPath(isDesc ? item.slice(1) : item);
    return { path, isDesc };
  });
};

const normalizeInteger = (value, fallback, max, name) => {
  const result = value ?? fallback;
  if (isIntegerInRange(result, 0, max)) return result;
  throw new RangeError(`Invalid ${name}`);
};

const QUERY_KEYS = [
  'entity',
  'scope',
  'where',
  'sort',
  'fields',
  'text',
  'textMode',
  'cursor',
  'offset',
  'limit',
];

const normalizeQuery = (query) => {
  if (!isPlainObject(query)) {
    throw new TypeError('Query is required');
  }
  // A stale or misspelled option must not silently change what is paged
  const unknown = Object.keys(query).find((key) => !QUERY_KEYS.includes(key));
  if (unknown !== undefined) {
    throw new TypeError(`Unknown query option: ${unknown}`);
  }
  if (typeof query.entity !== 'string') throw new TypeError('Entity required');
  const where = query.where ?? {};
  if (!isPlainObject(where)) throw new TypeError('Invalid query filter');
  const conditions = Object.keys(where).map((field) =>
    normalizeCondition(field, where[field]),
  );
  if (query.fields !== undefined && !Array.isArray(query.fields)) {
    throw new TypeError('Invalid query projection');
  }
  const fields = query.fields?.map(queryPath) ?? null;
  const offset = normalizeInteger(query.offset, 0, QUERY_MAX_OFFSET, 'offset');
  const limit = normalizeInteger(query.limit, 100, QUERY_MAX_LIMIT, 'limit');
  const hasText = typeof query.text === 'string';
  if (!hasText && query.text !== undefined) throw new TypeError('Invalid text');
  if (query.textMode !== undefined && !['and', 'or'].includes(query.textMode)) {
    throw new TypeError('Invalid text mode');
  }
  const tokens = hasText ? tokenize(query.text, QUERY_MAX_TOKENS + 1) : [];
  if (tokens.length > QUERY_MAX_TOKENS) {
    throw new RangeError('Too many text tokens');
  }
  const mode = query.textMode === 'or' ? 'or' : 'and';
  const text = hasText ? { tokens, mode } : null;
  const scope = query.scope ?? null;
  if (scope !== null && typeof scope !== 'string') {
    throw new TypeError('Invalid query scope');
  }
  const sort = normalizeSort(query.sort);
  // An opaque position of the default order: the slot of the last record
  const { cursor } = query;
  if (cursor !== undefined && !isDigest(cursor)) {
    throw new TypeError('Invalid query cursor');
  }
  if (cursor !== undefined && sort.length > 0) {
    throw new TypeError('Query cursor requires the default order');
  }
  return {
    entity: query.entity,
    scope,
    conditions,
    sort,
    fields,
    text,
    cursor,
    offset,
    limit,
  };
};

const valueRank = (value) => {
  if (value === undefined) return 0;
  if (value === null) return 1;
  return RANK_BY_TYPE[typeof value] ?? 6;
};

// Typed order shared with the index key encoding
const compareValues = (a, b) => {
  const rankA = valueRank(a);
  const rankB = valueRank(b);
  if (rankA !== rankB) return rankA < rankB ? -1 : 1;
  if (rankA < 2 || rankA === 6) return 0;
  if (a === b) return 0;
  return a < b ? -1 : 1;
};

const isComparable = (a, b) => {
  const type = typeof a;
  const isOrdered =
    type === 'number' || type === 'string' || type === 'boolean';
  return isOrdered && type === typeof b;
};

const matchElement = (element, { ops, members }) => {
  if (isScalar(ops.eq) && element !== ops.eq) return false;
  if (members !== null && !isMember(element, members)) return false;
  if (ops.prefix !== undefined) {
    const isMatch =
      typeof element === 'string' && element.startsWith(ops.prefix);
    if (!isMatch) return false;
  }
  for (let i = 0; i < RANGE_OPERATORS.length; i++) {
    const operator = RANGE_OPERATORS[i];
    const operand = ops[operator];
    if (operand === undefined) continue;
    if (!isComparable(element, operand)) return false;
    const order = compareValues(element, operand);
    if (operator === 'gt' && order <= 0) return false;
    if (operator === 'gte' && order < 0) return false;
    if (operator === 'lt' && order >= 0) return false;
    if (operator === 'lte' && order > 0) return false;
  }
  return true;
};

const hasElementOperators = (ops) =>
  ELEMENT_OPERATORS.some((operator) => ops[operator] !== undefined);

// Arrays: every element operator must hold for the same element
const matchCondition = (value, condition) => {
  const { ops } = condition;
  if (ops.eq !== undefined && !isScalar(ops.eq)) {
    if (!sameJson(value, ops.eq)) return false;
  }
  if (ops.ne !== undefined) {
    const items = Array.isArray(value) ? value : [value];
    const isNested = !isScalar(ops.ne);
    const isEqual = isNested
      ? sameJson(value, ops.ne)
      : items.some((item) => item === ops.ne);
    if (isEqual) return false;
  }
  if (!isScalar(ops.eq) && !hasElementOperators(ops)) return true;
  const elements = Array.isArray(value) ? value : [value];
  for (let i = 0; i < elements.length; i++) {
    if (matchElement(elements[i], condition)) return true;
  }
  return false;
};

const matchWhere = (conditions, data) => {
  for (let i = 0; i < conditions.length; i++) {
    const condition = conditions[i];
    const value = readField(data, condition.path);
    if (!matchCondition(value, condition)) return false;
  }
  return true;
};

const matchText = (definition, text, data) => {
  const tokens = textTokens(definition, data);
  const has = (token) => tokens.includes(token);
  if (text.tokens.length === 0) return false;
  return text.mode === 'or' ? text.tokens.some(has) : text.tokens.every(has);
};

const sortKeys = (sort, data) => sort.map((item) => readField(data, item.path));

// The default order is the physical one: ascending slot, no logical meaning.
// An explicit sort breaks ties by the id, because the public id orders them
const compareSlots = (a, b) => compareText(a.slot, b.slot);

const compareEntries = (sort) => (a, b) => {
  if (sort.length === 0) return compareSlots(a, b);
  for (let i = 0; i < sort.length; i++) {
    const order = compareValues(a.keys[i], b.keys[i]);
    if (order !== 0) return sort[i].isDesc ? -order : order;
  }
  return compareText(a.meta.id, b.meta.id);
};

// Bounded top-K window over a stream of matched entries
class QueryWindow {
  constructor(size, compare) {
    this.size = size;
    this.compare = compare;
    this.items = [];
    this.count = 0;
  }

  isFull() {
    return this.items.length >= this.size;
  }

  offer(entry) {
    this.count++;
    const { items } = this;
    if (this.size === 0) return;
    if (this.isFull() && this.compare(entry, items[items.length - 1]) >= 0) {
      return;
    }
    const after = (item) => this.compare(item, entry) <= 0;
    items.splice(partitionPoint(items, after), 0, entry);
    if (items.length > this.size) items.pop();
  }
}

const eqScalar = (ops) => (isScalar(ops.eq) ? ops.eq : undefined);

// Range operands are non-null scalars after normalization
const rangeOf = (ops) => {
  const operators = RANGE_OPERATORS.filter((op) => ops[op] !== undefined);
  if (operators.length === 0) return null;
  return Object.fromEntries(operators.map((op) => [op, ops[op]]));
};

// Match leading index fields: equality prefix, then optional range/prefix
const matchIndex = (definition, conditions) => {
  const byName = new Map();
  for (let i = 0; i < conditions.length; i++) {
    byName.set(conditions[i].name, conditions[i].ops);
  }
  const prefix = [];
  let range = null;
  let startsWith = null;
  for (let i = 0; i < definition.fields.length; i++) {
    const ops = byName.get(definition.fields[i].join('.'));
    if (!ops) break;
    const value = eqScalar(ops);
    if (value !== undefined) {
      prefix.push(value);
      continue;
    }
    range = rangeOf(ops);
    startsWith = ops.prefix ?? null;
    break;
  }
  if (definition.kind === 'reference') {
    const isId = prefix.length === 1 && typeof prefix[0] === 'string';
    if (!isId) return null;
  }
  const isPartial = prefix.length > 0 || range || startsWith !== null;
  if (!isPartial) return null;
  const isFull = prefix.length === definition.fields.length;
  const isUnique = definition.unique && isFull;
  const score = (isUnique ? 1000 : 0) + prefix.length * 10;
  const rangeScore = range || startsWith !== null ? 1 : 0;
  return {
    definition,
    prefix,
    range,
    startsWith,
    score: score + rangeScore,
    isFull,
  };
};

const pickIndex = (indexSet, entity, conditions) => {
  const definitions = indexSet.definitionsOf(entity);
  let best = null;
  for (let i = 0; i < definitions.length; i++) {
    if (definitions[i].kind === 'text') continue;
    const plan = matchIndex(definitions[i], conditions);
    if (plan && (!best || plan.score > best.score)) best = plan;
  }
  return best;
};

const planLookup = (plan, limit) => {
  if (plan.isFull && !plan.range && plan.startsWith === null) {
    return { eq: plan.prefix, limit };
  }
  const { prefix, range, startsWith } = plan;
  return { prefix, range, startsWith, limit };
};

// Only exact predicates may use the index count and page boundaries.
const orderedBounds = (ops) => {
  if (!ops) return keyBounds([]);
  const keys = Object.keys(ops);
  if (keys.length === 1 && isScalar(ops.eq)) return keyBounds([ops.eq]);
  for (const key of keys) {
    if (key !== 'prefix' && !RANGE_OPERATORS.includes(key)) return null;
  }
  if (ops.gt !== undefined && ops.gte !== undefined) return null;
  if (ops.lt !== undefined && ops.lte !== undefined) return null;
  const low = ops.gt ?? ops.gte;
  const high = ops.lt ?? ops.lte;
  if (low !== undefined && high !== undefined && !isComparable(low, high)) {
    return null;
  }
  return keyBounds([], ops, ops.prefix);
};

const orderedLookup = (indexSet, query) => {
  const { entity, conditions, sort, scope, offset, limit } = query;
  if (sort.length !== 1 || sort[0].isDesc || conditions.length > 1) return null;
  const field = sort[0].path.join('.');
  const [condition] = conditions;
  if (condition && condition.name !== field) return null;
  const definition = indexSet
    .definitionsOf(entity)
    .find((item) => item.ordered && item.fields[0][0] === field);
  if (!definition) return null;
  const bounds = orderedBounds(condition?.ops);
  if (!bounds) return null;
  return { name: definition.name, lookup: { scope, bounds, offset, limit } };
};

// Slots the index read with its ids; a hash per candidate otherwise, at
// most QUERY_MAX_CANDIDATES
const idsBySlot = (ids, slots) => {
  const slotOf = (id) => slots?.get(id) ?? recordSlot(id);
  const pairs = ids.map((id) => ({ id, slot: slotOf(id) }));
  return pairs.sort(compareSlots).map(({ id }) => id);
};

const projectData = (data, fields) => {
  if (!fields) return copyJson(data);
  const result = {};
  for (let i = 0; i < fields.length; i++) {
    const path = fields[i];
    const value = readField(data, path);
    if (value === undefined) continue;
    let node = result;
    for (let j = 0; j < path.length - 1; j++) {
      const isNode =
        typeof node[path[j]] === 'object' && node[path[j]] !== null;
      if (!isNode) node[path[j]] = {};
      node = node[path[j]];
    }
    node[path[path.length - 1]] = copyJson(value);
  }
  return result;
};

class QueryRun {
  constructor(source, indexSet, query, permit, observe) {
    this.source = source;
    this.indexSet = indexSet;
    this.query = query;
    this.permit = permit;
    this.observe = observe;
    const { sort, offset, limit } = query;
    this.isSlotOrder = sort.length === 0;
    this.window = new QueryWindow(offset + limit, compareEntries(sort));
    this.textDefinition = null;
    this.indexTotal = null;
    this.truncated = false;
    this.isComplete = true;
  }

  async accept(item) {
    const { query } = this;
    const { meta, data } = item;
    if (meta.deleted || meta.entity !== query.entity) return;
    if (query.scope !== null && meta.scope !== query.scope) return;
    if (!matchWhere(query.conditions, data)) return;
    const { text } = query;
    if (text && !matchText(this.textDefinition, text, data)) return;
    // A permit releases the row only by returning true
    const verdict = this.permit ? await this.permit(meta, data) : true;
    if (verdict !== true) return;
    const keys = sortKeys(query.sort, data);
    let slot = '';
    if (this.isSlotOrder) slot = item.slot ?? recordSlot(meta.id);
    this.window.offer({ meta, data, keys, slot });
  }

  // The default order is the scan order: once the window is full, no later
  // record can enter it, so reading stops at the next one
  isFilled() {
    if (!this.isSlotOrder || !this.window.isFull()) return false;
    this.isComplete = false;
    return true;
  }

  // An explicit sort needs every match, up to the candidate limit
  async scanAll() {
    const { entity, scope, cursor } = this.query;
    let scanned = 0;
    const filter = { entity, scope, cursor };
    for await (const item of this.source.scan(filter, this.observe)) {
      if (this.isFilled()) break;
      if (!this.isSlotOrder && ++scanned > QUERY_MAX_CANDIDATES) {
        this.truncated = true;
        break;
      }
      await this.accept(item);
    }
  }

  async hydrate(ids) {
    const items = await this.observe(() => this.source.getMany(ids));
    for (let i = 0; i < items.length; i++) {
      if (items[i]) await this.accept(items[i]);
    }
  }

  lookupPlan() {
    const { indexSet, query } = this;
    const { cursor, scope } = query;
    const limit = QUERY_MAX_CANDIDATES;
    if (query.text) {
      const { tokens, mode } = query.text;
      return {
        name: this.textDefinition.name,
        lookup: { tokens, mode, limit, scope, after: cursor },
      };
    }
    // A permit must see each candidate before offset, limit or count.
    const ordered = !this.permit && orderedLookup(indexSet, query);
    if (ordered) return ordered;
    const plan = pickIndex(indexSet, query.entity, query.conditions);
    if (!plan) return null;
    return {
      name: plan.definition.name,
      lookup: { ...planLookup(plan, limit), scope, after: cursor },
    };
  }

  // Candidate ids, in slot order for the default order; null to scan
  async candidates() {
    const { indexSet } = this;
    const plan = this.lookupPlan();
    if (!plan) return null;
    const read = () => indexSet.lookup(plan.name, plan.lookup);
    const found = await this.observe(read).catch(() => null);
    if (!found) return null;
    if (plan.lookup.bounds) {
      this.indexTotal = found.total;
      return found.ids;
    }
    if (!this.isSlotOrder) {
      this.truncated = found.truncated;
      return found.ids;
    }
    if (!found.truncated) return idsBySlot(found.ids, found.slots);
    // Key order can omit earlier slots. Stream distinct matching ids in slot
    // order and let the bounded result window select the requested page.
    const { backend } = indexSet;
    const observe = (read) => this.observe(() => indexSet.read(read));
    return backend.scanIds(plan.name, plan.lookup, observe);
  }

  async execute() {
    const { query, indexSet } = this;
    if (query.text) {
      const definitions = indexSet.definitionsOf(query.entity);
      this.textDefinition = definitions.find((item) => item.kind === 'text');
      if (!this.textDefinition) {
        throw new TypeError('Entity has no text fields');
      }
      if (query.text.tokens.length === 0) return;
    }
    const ids = await this.candidates();
    if (!ids) {
      await this.scanAll();
      return;
    }
    let batch = [];
    for await (const id of ids) {
      if (this.isFilled()) return;
      batch.push(id);
      if (batch.length === QUERY_BATCH) {
        await this.hydrate(batch);
        batch = [];
      }
    }
    if (batch.length > 0) await this.hydrate(batch);
  }

  page() {
    const { query, window } = this;
    const offset = this.indexTotal === null ? query.offset : 0;
    const items = window.items.slice(offset).map(({ meta, data }) => {
      const { id, entity, scope, revision } = meta;
      const projected = projectData(data, query.fields);
      return { id, entity, scope, revision, data: projected };
    });
    // A full window in the default order never reports a total: whether the
    // scan stopped early would tell whether any record, readable or not,
    // follows the page
    const isFull = this.isSlotOrder && window.isFull();
    const isTotal = this.isComplete && !this.truncated && !isFull;
    const total = this.indexTotal ?? (isTotal ? window.count : null);
    const last = window.items.at(-1);
    const cursor = isFull && items.length > 0 ? last.slot : null;
    return { items, total, truncated: this.truncated, cursor };
  }
}

const directRead = (read) => read();

// Let a waiting writer proceed between batches. If it commits, retry once
// under one shared lock. An application permit must always run outside that
// lock, so its retry takes the same generation check as its first attempt.
const runQuery = async (source, indexSet, query, options = {}) => {
  const { permit = null, observe = directRead } = options;
  const attempt = async (read) => {
    const generation = await read(source.generation);
    const run = new QueryRun(source, indexSet, query, permit, read);
    await run.execute();
    const after = await read(source.generation);
    return after === generation ? { ...run.page(), generation } : null;
  };
  const page = await attempt(observe);
  if (page) return page;
  const retry = permit
    ? await attempt(observe)
    : await observe(() => attempt(directRead));
  if (retry) return retry;
  // An empty page with no cursor would end a paging loop silently
  throw codedError('EBUSY', 'Storage changed during the query');
};

module.exports = {
  normalizeQuery,
  runQuery,
};
