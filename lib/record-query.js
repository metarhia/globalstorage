'use strict';

const { isRecordId, isRevision } = require('./record-state.js');

const MAX_PAGE = 100;
const OPERATORS = new Set(['eq', 'ne', 'lt', 'lte', 'gt', 'gte', 'exists']);

const scalar = (value) =>
  value === null ||
  typeof value === 'boolean' ||
  typeof value === 'string' ||
  Number.isFinite(value);

const pathOf = (field) => {
  if (typeof field !== 'string' || field.length > 128) {
    throw new TypeError('Invalid query field');
  }
  const path = field.split('.');
  if (path.length > 8 || path.some((part) => part === '')) {
    throw new TypeError('Invalid query field path');
  }
  return path;
};

const fieldOf = (data, path) => {
  let result = data;
  for (const key of path) {
    if (
      result === null ||
      typeof result !== 'object' ||
      !Object.hasOwn(result, key)
    ) {
      result = undefined;
      break;
    }
    result = result[key];
  }
  return result;
};

const fieldSelector = (field) => {
  if (field === 'id') return (record) => record.id;
  const path = pathOf(field === 'data.id' ? 'id' : field);
  return (record) => fieldOf(record.data, path);
};

const rank = (value) => {
  if (typeof value === 'boolean') return 0;
  if (typeof value === 'number') return 1;
  if (typeof value === 'string') return 2;
  if (value === null) return 3;
  return 4;
};

const compare = (a, b) => {
  const difference = rank(a) - rank(b);
  if (difference !== 0) return difference;
  if (a === b || rank(a) >= 3) return 0;
  return a < b ? -1 : 1;
};

const matches = (actual, op, value) => {
  if (op === 'exists') return (actual !== undefined) === value;
  if (!scalar(actual)) return false;
  if (op === 'eq') return actual === value;
  if (op === 'ne') return actual !== value;
  if (actual === null || typeof actual !== typeof value) return false;
  if (op === 'lt') return actual < value;
  if (op === 'lte') return actual <= value;
  if (op === 'gt') return actual > value;
  return actual >= value;
};

const compileFilters = (filters) => {
  if (!Array.isArray(filters) || filters.length > 8) {
    throw new TypeError('Invalid query filters');
  }
  const header = [];
  const body = [];
  for (const { field, op, value } of filters) {
    const validValue =
      op === 'exists' ? typeof value === 'boolean' : scalar(value);
    if (!OPERATORS.has(op) || !validValue) {
      throw new TypeError('Invalid filter');
    }
    const select = fieldSelector(field);
    const predicates = field === 'id' ? header : body;
    predicates.push((record) => matches(select(record), op, value));
  }
  return { header, body };
};

const compareRows = (a, b, direction) => {
  const order = compare(a.sort, b.sort);
  if (order !== 0) {
    return rank(a.sort) >= 3 || rank(b.sort) >= 3 ? order : direction * order;
  }
  return compare(a.id, b.id);
};

class RecordQuery {
  #filters;
  #sort;
  #direction;
  #offset;
  #count;
  #rows = [];
  #more = false;
  entity;
  scope;
  includeDeleted;

  constructor(options) {
    const { entity, scope, includeDeleted = false, filters = [] } = options;
    const { limit = 50, offset = 0, sort } = options;
    if (entity !== undefined && !isRecordId(entity)) {
      throw new TypeError('Invalid query entity');
    }
    if (
      scope !== undefined &&
      (typeof scope !== 'string' || scope.length > 128)
    ) {
      throw new TypeError('Invalid query scope');
    }
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_PAGE) {
      throw new RangeError('Invalid query page size');
    }
    if (
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      !Number.isSafeInteger(offset + limit)
    ) {
      throw new RangeError('Invalid query offset');
    }
    this.entity = entity;
    this.scope = scope;
    this.#offset = offset;
    this.#count = offset + limit;
    this.includeDeleted = includeDeleted === true;
    this.#filters = compileFilters(filters);
    if (sort !== undefined && sort.order !== 'asc' && sort.order !== 'desc') {
      throw new TypeError('Invalid query sort order');
    }
    this.#sort = sort === undefined ? null : fieldSelector(sort.field);
    this.#direction = sort?.order === 'desc' ? -1 : 1;
  }

  includes(header) {
    return (
      (this.entity === undefined || header.entity === this.entity) &&
      (this.scope === undefined || header.scope === this.scope) &&
      (this.includeDeleted || !header.deleted) &&
      this.#filters.header.every((match) => match(header))
    );
  }

  canSkipBody(header) {
    if (this.#sort !== null || !this.#more) return false;
    return header.id > this.#rows.at(-1).id;
  }

  add(record) {
    if (!this.#filters.body.every((match) => match(record))) return;
    const value = this.#sort?.(record);
    const sort = scalar(value) ? value : undefined;
    const row = { id: record.id, sort, record };
    const direction = this.#direction;
    const rows = this.#rows;
    let low = 0;
    let high = rows.length;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      if (compareRows(rows[middle], row, direction) < 0) low = middle + 1;
      else high = middle;
    }
    const count = this.#count;
    if (low < count) rows.splice(low, 0, row);
    if (rows.length > count) {
      rows.pop();
      this.#more = true;
    } else if (low === count) {
      this.#more = true;
    }
  }

  result() {
    const records = this.#rows.slice(this.#offset).map(({ record }) => record);
    const nextOffset = this.#more ? this.#count : null;
    return { records, nextOffset };
  }
}

const isSyncCursor = (cursor) => cursor === '' || isRevision(cursor);

module.exports = { RecordQuery, isSyncCursor };
