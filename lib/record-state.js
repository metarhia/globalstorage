'use strict';

const { calculateHash } = require('./crypto-node.js');
const { isDelta, isJson, materialize } = require('./crdt.js');

const RECORD_ID_LIMIT = 128;
const SCOPE_LIMIT = 128;
const PARENT_LIMIT = 16;
const STRATEGIES = new Set(['mutable', 'immutable', 'versioned']);
const DIGEST = /^[a-f0-9]{64}$/;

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

const recordProjection = (record) => ({
  id: record.id,
  entity: record.entity,
  scope: record.scope,
  strategy: record.strategy,
  revision: record.revision,
  deleted: record.deleted,
  resource: record.resource ?? null,
  parents: record.parents?.slice() ?? [],
  historyComplete: record.historyComplete ?? true,
  data: record.deleted
    ? null
    : structuredClone(
        record.strategy === 'immutable' && record.resource === undefined
          ? record.state
          : materialize(record.state),
      ),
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

const validRecordData = ({ resource, strategy, state }, validVersionBody) => {
  if (resource !== undefined) return validVersionBody(state);
  if (strategy !== 'immutable') return isDelta(state);
  return (
    state !== null &&
    typeof state === 'object' &&
    !Array.isArray(state) &&
    isJson(state, 0)
  );
};

const validState = (record, validVersionBody) => {
  if (record === null || typeof record !== 'object') return false;
  return (
    validRecordIdentity(record) &&
    validRevisionLinks(record) &&
    typeof record.deleted === 'boolean' &&
    validRecordData(record, validVersionBody) &&
    isRevision(record.revision) &&
    (record.provenance === undefined || isJson(record.provenance, 0))
  );
};

module.exports = {
  PARENT_LIMIT,
  canonicalize,
  isRecordId,
  isRevision,
  recordProjection,
  recordRevision,
  validRecordIdentity,
  validState,
};
