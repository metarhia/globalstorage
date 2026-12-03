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
  return filters.map(({ field, op, value }) => {
    const validValue =
      op === 'exists' ? typeof value === 'boolean' : scalar(value);
    if (!OPERATORS.has(op) || !validValue) {
      throw new TypeError('Invalid filter');
    }
    const path = pathOf(field);
    return (data) => matches(fieldOf(data, path), op, value);
  });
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
  #after;
  #rows = [];
  #more = false;
  limit;
  entity;
  scope;
  includeDeleted;

  constructor(options) {
    const { entity, scope, includeDeleted = false, filters = [] } = options;
    const { limit = 50, sort, cursor = null } = options;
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
    this.entity = entity;
    this.scope = scope;
    this.limit = limit;
    this.includeDeleted = includeDeleted === true;
    this.#filters = compileFilters(filters);
    if (sort !== undefined && sort.order !== 'asc' && sort.order !== 'desc') {
      throw new TypeError('Invalid query sort order');
    }
    this.#sort = sort === undefined ? null : pathOf(sort.field);
    this.#direction = sort?.order === 'desc' ? -1 : 1;
    if (
      cursor !== null &&
      (!isRecordId(cursor.id) || typeof cursor.missing !== 'boolean')
    ) {
      throw new TypeError('Invalid query cursor');
    }
    if (cursor !== null && !cursor.missing && !scalar(cursor.sort)) {
      throw new TypeError('Invalid query cursor sort value');
    }
    this.#after =
      cursor === null
        ? null
        : {
            id: cursor.id,
            sort: cursor.missing ? undefined : cursor.sort,
          };
  }

  includes(header) {
    return (
      (this.entity === undefined || header.entity === this.entity) &&
      (this.scope === undefined || header.scope === this.scope) &&
      (this.includeDeleted || !header.deleted) &&
      (this.#sort !== null ||
        this.#after === null ||
        this.#after.sort !== undefined ||
        header.id > this.#after.id)
    );
  }

  canSkipBody(header) {
    if (this.#sort !== null || !this.#more) return false;
    return header.id > this.#rows.at(-1).id;
  }

  add(record) {
    if (!this.#filters.every((match) => match(record.data))) return;
    const value =
      this.#sort === null ? undefined : fieldOf(record.data, this.#sort);
    const sort = scalar(value) ? value : undefined;
    const row = { id: record.id, sort, record };
    const direction = this.#direction;
    const after = this.#after;
    if (after !== null && compareRows(row, after, direction) <= 0) return;
    const rows = this.#rows;
    let low = 0;
    let high = rows.length;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      if (compareRows(rows[middle], row, direction) < 0) low = middle + 1;
      else high = middle;
    }
    if (low < this.limit) rows.splice(low, 0, row);
    if (rows.length > this.limit) {
      rows.pop();
      this.#more = true;
    } else if (low === this.limit) {
      this.#more = true;
    }
  }

  result() {
    const last = this.#rows.at(-1);
    const cursor =
      !this.#more || !last
        ? null
        : {
            id: last.id,
            missing: last.sort === undefined,
            sort: last.sort ?? null,
          };
    return { records: this.#rows.map(({ record }) => record), cursor };
  }
}

const isSyncCursor = (cursor) => cursor === '' || isRevision(cursor);

module.exports = { RecordQuery, isSyncCursor };
