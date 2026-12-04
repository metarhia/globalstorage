'use strict';

const { calculateHash } = require('./crypto-node.js');
const { isDelta, isJson, materialize } = require('./crdt.js');

const RECORD_ID_LIMIT = 128;
const SCOPE_LIMIT = 128;
const PARENT_LIMIT = 16;
const STRATEGIES = new Set(['mutable', 'immutable', 'versioned']);
const DIGEST = /^[a-f0-9]{64}$/;

const jsonObject = (value) =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isRecordId = (id) =>
  typeof id === 'string' && id.length > 0 && id.length <= RECORD_ID_LIMIT;

const isRevision = (id) => typeof id === 'string' && DIGEST.test(id);

const canonicalize = (value) => {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((key) => [key, canonicalize(value[key])]),
  );
};

const recordRevision = (record) => {
  const { id, entity, scope, strategy, resource, parents, state, deleted } =
    record;
  return calculateHash([
    'globalstorage-record-v1',
    id,
    entity,
    scope,
    strategy,
    resource ?? null,
    parents ?? [],
    canonicalize(record.provenance ?? null),
    deleted,
    canonicalize(state),
  ]);
};

const recordProjection = (record, data) => ({
  id: record.id,
  entity: record.entity,
  scope: record.scope,
  strategy: record.strategy,
  revision: record.revision,
  deleted: record.deleted,
  resource: record.resource ?? null,
  parents: record.parents?.slice() ?? [],
  data:
    data ??
    (record.deleted
      ? null
      : structuredClone(
          record.strategy === 'immutable'
            ? record.state
            : materialize(record.state),
        )),
});

const validRecordIdentity = ({ id, entity, scope, strategy }) =>
  isRecordId(id) &&
  isRecordId(entity) &&
  typeof scope === 'string' &&
  scope.length <= SCOPE_LIMIT &&
  STRATEGIES.has(strategy);

const validRevisionLinks = ({ id, resource, parents, strategy }) => {
  if (resource === undefined && parents === undefined) return true;
  if (strategy !== 'immutable' || !isRevision(id) || !isRecordId(resource)) {
    return false;
  }
  if (!Array.isArray(parents) || parents.length > PARENT_LIMIT) return false;
  let previous = '';
  for (const parent of parents) {
    if (!isRevision(parent) || parent === id || parent <= previous) {
      return false;
    }
    previous = parent;
  }
  return true;
};

const comparePath = (a, b) => {
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
  }
  return a.length - b.length;
};

const validVersionBody = (state, parents) => {
  if (!jsonObject(state) || Object.keys(state).length !== 1) return false;
  if (Object.hasOwn(state, 'snapshot')) {
    return jsonObject(state.snapshot) && isJson(state.snapshot, 0);
  }
  if (parents.length !== 1 || !Array.isArray(state.changes)) return false;
  let previous;
  for (const change of state.changes) {
    if (!Array.isArray(change) || change.length < 1 || change.length > 2) {
      return false;
    }
    const [path, value] = change;
    if (
      !Array.isArray(path) ||
      path.length === 0 ||
      path.length > 33 ||
      (change.length === 2 && !isJson(value, path.length))
    ) {
      return false;
    }
    for (const key of path) {
      if (typeof key !== 'string' || !isJson({ [key]: null }, 0)) return false;
    }
    if (
      previous &&
      (comparePath(previous, path) >= 0 ||
        previous.every((key, index) => key === path[index]))
    ) {
      return false;
    }
    previous = path;
  }
  return true;
};

const validRecordData = ({
  id,
  resource,
  parents,
  strategy,
  state,
  deleted,
}) => {
  if (resource !== undefined) {
    return !deleted && id !== resource && validVersionBody(state, parents);
  }
  if (strategy !== 'immutable') return isDelta(state);
  return jsonObject(state) && isJson(state, 0);
};

const validState = (record) => {
  if (record === null || typeof record !== 'object') return false;
  return (
    validRecordIdentity(record) &&
    validRevisionLinks(record) &&
    typeof record.deleted === 'boolean' &&
    validRecordData(record) &&
    isRevision(record.revision) &&
    (record.provenance === undefined || isJson(record.provenance, 0))
  );
};

module.exports = {
  PARENT_LIMIT,
  canonicalize,
  isRecordId,
  isRevision,
  jsonObject,
  recordProjection,
  recordRevision,
  validRecordIdentity,
  validState,
};
