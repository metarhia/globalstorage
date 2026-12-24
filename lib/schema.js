'use strict';

const { RESERVED_KEYS, isRecordId, isPlainObject } = require('./format.js');
const { copyJson, isJson, isSegment } = require('./format.js');
const { isRecordScope } = require('./format.js');
const { KINDS } = require('./crdt.js');
const { Record } = require('./views.js');
const { RETENTION_POLICIES, isRetentionBounds } = require('./retention.js');

const DEFAULT_ENTITY = 'record';
const SCALAR_TYPES = ['string', 'number', 'boolean', 'json', 'object', 'array'];
const ENTITY_STRATEGIES = ['mutable', 'immutable', 'versioned', 'log'];
const SIGN_POLICIES = [false, 'optional', 'required'];
const SYNC_POLICIES = ['local', 'snapshot', 'history'];
const ARRAY_CRDTS = ['g-set', 'or-set', 'rw-set', 'mv', 'rga'];
const SCHEMA_NAME = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const SYSTEM_ENTITIES = ['contract'];
const ENTITY_OPTIONS = new Set([
  'strategy',
  'version',
  'indexes',
  'strict',
  'sign',
  'encrypt',
  'authority',
  'sync',
  'retention',
  'bounds',
  'conflicts',
  'scope',
  'changes',
  'ledger',
]);
const FIELD_OPTIONS = new Set([
  'type',
  'required',
  'one',
  'many',
  'crdt',
  'text',
]);

const schemaError = (message) => {
  const error = new TypeError(message);
  error.code = 'ESCHEMA';
  return error;
};

const pairsOf = (source) => {
  if (source === undefined || source === null) return [];
  if (Array.isArray(source)) return source;
  if (typeof source.entries === 'function') return Array.from(source.entries());
  if (isPlainObject(source)) return Object.entries(source);
  throw schemaError('Expected a schema definition or entries');
};

const checkSchemaPair = (pair) => {
  if (!Array.isArray(pair) || pair.length !== 2) {
    throw schemaError('Invalid schema entry');
  }
};

class FieldDefinition {
  name = '';
  type = 'json';
  isNullable = true;
  one = '';
  many = '';
  crdt = 'lww';
  isText = false;

  constructor(name, raw) {
    this.name = name;
    if (typeof raw === 'string') {
      this.isNullable = raw.startsWith('?');
      this.type = this.isNullable ? raw.slice(1) : raw;
      return;
    }
    if (!isPlainObject(raw)) throw schemaError(`Invalid field ${name}`);
    const def = raw;
    if (def.required !== undefined && typeof def.required !== 'boolean') {
      throw schemaError(`Invalid required setting for ${name}`);
    }
    if (def.text !== undefined && typeof def.text !== 'boolean') {
      throw schemaError(`Invalid text setting for ${name}`);
    }
    this.one = def.one ?? '';
    this.many = def.many ?? '';
    this.type = def.type ?? (this.one || this.many || 'json');
    if (
      typeof this.type !== 'string' ||
      (this.one !== '' && typeof this.one !== 'string') ||
      (this.many !== '' && typeof this.many !== 'string') ||
      (this.one && this.many)
    ) {
      throw schemaError(`Invalid type of ${name}`);
    }
    const isOptional = this.type.startsWith('?');
    if (isOptional) this.type = this.type.slice(1);
    this.isNullable = isOptional || def.required !== true;
    this.crdt = def.crdt ?? (this.many ? 'or-set' : 'lww');
    this.isText = def.text === true;
  }

  get reference() {
    return this.one || this.many;
  }
}

// Field accessors live on record view prototypes, so a field name must not
// shadow a view member or an Object.prototype member
const checkFieldName = (name) => {
  if (
    typeof name !== 'string' ||
    !SCHEMA_NAME.test(name) ||
    RESERVED_KEYS.includes(name) ||
    name in Record.prototype
  ) {
    throw schemaError(`Invalid field name: ${name}`);
  }
};

const normalizeFields = (source) => {
  const fields = new Map();
  const pairs = pairsOf(source);
  for (let i = 0; i < pairs.length; i++) {
    const pair = pairs[i];
    checkSchemaPair(pair);
    const name = pair[0];
    checkFieldName(name);
    if (fields.has(name)) throw schemaError(`Duplicate field ${name}`);
    fields.set(name, new FieldDefinition(name, pair[1]));
  }
  return fields;
};

const isFieldDeclaration = (value, names) => {
  if (typeof value === 'string') {
    const type = value.startsWith('?') ? value.slice(1) : value;
    return SCALAR_TYPES.includes(type) || names.has(type);
  }
  return (
    isPlainObject(value) &&
    Object.keys(value).every((key) => FIELD_OPTIONS.has(key))
  );
};

const entityOptions = (raw, names) => {
  if (raw?.fields && typeof raw.fields === 'object') return raw;
  if (isPlainObject(raw)) {
    const pairs = Object.entries(raw);
    const hasOnlyOptions = pairs.every(([key]) => ENTITY_OPTIONS.has(key));
    if (
      hasOnlyOptions &&
      pairs.some(([, value]) => !isFieldDeclaration(value, names))
    ) {
      return raw;
    }
  }
  return { fields: raw ?? {} };
};

class EntityDefinition {
  name = '';
  strategy = 'mutable';
  version = 1;
  fields = new Map();
  references = [];
  indexes = [];
  sign = false;
  encrypt = '';
  authority = null;
  sync = 'snapshot';
  retention = 'state';
  bounds = null;
  conflicts = null;
  scope = 'default';
  isStrict = false;
  // Writes of its synchronized records go into the change lists
  hasChanges = true;
  // A log whose entries are never erased, appended against a named head
  isLedger = false;

  constructor(name, raw, names = new Set()) {
    this.name = name;
    const options = entityOptions(raw, names);
    const { strict, changes, ledger } = options;
    if (
      (strict !== undefined && typeof strict !== 'boolean') ||
      (changes !== undefined && typeof changes !== 'boolean') ||
      (ledger !== undefined && typeof ledger !== 'boolean')
    ) {
      throw schemaError(`Invalid settings of ${name}`);
    }
    // The audit chain is gone: a collection kept as audited would not be
    if (options.audit !== undefined) {
      throw schemaError(`Removed option audit of ${name}`);
    }
    this.strategy = options.strategy ?? 'mutable';
    this.version = options.version ?? 1;
    if (options.indexes !== undefined && !Array.isArray(options.indexes)) {
      throw schemaError(`Invalid indexes of ${name}`);
    }
    this.indexes = copyJson(options.indexes ?? []);
    this.sign = options.sign ?? false;
    this.encrypt = options.encrypt ?? '';
    this.authority = options.authority ?? null;
    const isVersioned = this.strategy === 'versioned';
    const isLog = this.strategy === 'log';
    const sync = isVersioned ? 'history' : 'snapshot';
    this.sync = options.sync ?? (isLog ? 'local' : sync);
    this.retention = options.retention ?? (isVersioned ? 'full' : 'state');
    this.bounds = options.bounds ?? null;
    // Checked at open against the registered resolvers (conflicts.js)
    const conflicts = options.conflicts ?? null;
    const isPolicy = isPlainObject(conflicts);
    this.conflicts = isPolicy ? Object.freeze({ ...conflicts }) : conflicts;
    this.scope = options.scope ?? 'default';
    this.isStrict = options.strict === true;
    this.hasChanges = changes !== false;
    this.isLedger = ledger === true;
    this.fields = normalizeFields(options.fields);
  }
}

const validAuthority = (policy) => {
  if (policy === null || isSegment(policy)) return true;
  return (
    isPlainObject(policy) &&
    Object.keys(policy).length === 2 &&
    isSegment(policy.keyId) &&
    Number.isSafeInteger(policy.epoch) &&
    policy.epoch > 0
  );
};

const checkCrdtField = (entity, field) => {
  const { crdt, type, name, many } = field;
  if (!KINDS.includes(crdt)) {
    throw schemaError(`Unknown CRDT of ${entity.name}.${name}`);
  }
  if (entity.strategy !== 'mutable' || crdt === 'lww' || type === 'json') {
    return;
  }
  if (crdt === 'map' && type === 'object') return;
  if ((crdt === 'counter' || crdt === 'g-counter') && type === 'number') return;
  if (ARRAY_CRDTS.includes(crdt) && (type === 'array' || many)) return;
  throw schemaError(`Incompatible CRDT of ${entity.name}.${name}`);
};

// Retention is checked apart from sync and conflicts; records without an
// editing history keep their state only
const checkRetention = (entity) => {
  const { name, retention, bounds } = entity;
  if (!RETENTION_POLICIES.includes(retention)) {
    throw schemaError(`Invalid retention policy of ${name}`);
  }
  if (retention !== 'state' && entity.strategy !== 'versioned') {
    throw schemaError(`Retention policy requires versioned records: ${name}`);
  }
  const isBounded = retention === 'bounded';
  if (isBounded ? !isRetentionBounds(bounds) : bounds !== null) {
    throw schemaError(`Invalid retention bounds of ${name}`);
  }
  if (bounds) entity.bounds = Object.freeze({ ...bounds });
};

// Log entries are opaque contents in lists of their own: encryption is
// the only option they take, and they stay on this storage
const checkLog = (entity) => {
  const isPlain =
    entity.fields.size === 0 &&
    entity.indexes.length === 0 &&
    !entity.isStrict &&
    entity.sign === false &&
    entity.authority === null &&
    entity.conflicts === null &&
    entity.sync === 'local' &&
    entity.retention === 'state';
  if (isPlain) return;
  throw schemaError(`A log takes only encryption: ${entity.name}`);
};

const checkEntity = (entity, names) => {
  if (!ENTITY_STRATEGIES.includes(entity.strategy)) {
    throw schemaError(`Unknown strategy of ${entity.name}`);
  }
  if (entity.strategy === 'log') checkLog(entity);
  if (entity.isLedger && entity.strategy !== 'log') {
    throw schemaError(`A ledger is a log: ${entity.name}`);
  }
  const isVersion = Number.isSafeInteger(entity.version) && entity.version > 0;
  if (!isVersion) throw schemaError(`Invalid version of ${entity.name}`);
  if (!SIGN_POLICIES.includes(entity.sign)) {
    throw schemaError(`Invalid signature policy of ${entity.name}`);
  }
  if (!SYNC_POLICIES.includes(entity.sync)) {
    throw schemaError(`Invalid sync policy of ${entity.name}`);
  }
  if (entity.sync === 'history' && entity.strategy !== 'versioned') {
    throw schemaError(
      `History policy requires versioned records: ${entity.name}`,
    );
  }
  checkRetention(entity);
  if (entity.encrypt !== '' && !isSegment(entity.encrypt)) {
    throw schemaError(`Invalid encryption policy of ${entity.name}`);
  }
  if (!validAuthority(entity.authority)) {
    throw schemaError(`Invalid authority policy of ${entity.name}`);
  }
  entity.authority = copyJson(entity.authority);
  if (!isRecordScope(entity.scope) || !isJson(entity.scope)) {
    throw schemaError(`Invalid scope of ${entity.name}`);
  }
  for (const field of entity.fields.values()) {
    const { reference, type } = field;
    if (reference && !names.has(reference)) {
      throw schemaError(`Unknown reference ${entity.name}.${field.name}`);
    }
    const isKnown = SCALAR_TYPES.includes(type) || names.has(type);
    if (!isKnown) {
      throw schemaError(`Unknown type ${entity.name}.${field.name}`);
    }
    const isManyArray = field.many && type === 'array';
    if (reference && type !== reference && !isManyArray) {
      throw schemaError(`Conflicting reference ${entity.name}.${field.name}`);
    }
    if (names.has(type) && !reference) field.one = type;
    checkCrdtField(entity, field);
  }
};

const collectReferences = (entity) => {
  const names = [];
  for (const field of entity.fields.values()) {
    if (field.reference) names.push(field.name);
  }
  return names;
};

const checkEntityName = (name, reserved) => {
  if (typeof name !== 'string' || !SCHEMA_NAME.test(name)) {
    throw schemaError(`Invalid entity name: ${String(name)}`);
  }
  if (SYSTEM_ENTITIES.includes(name)) {
    throw schemaError(`Reserved entity name: ${name}`);
  }
  if (reserved.includes(name) || Object.hasOwn(Object.prototype, name)) {
    throw schemaError(`Entity name collides with Storage API: ${name}`);
  }
};

const normalizeSchema = (schema, reserved = []) => {
  const entities = new Map();
  const pairs = pairsOf(schema?.entities);
  const names = new Set();
  for (let i = 0; i < pairs.length; i++) {
    const pair = pairs[i];
    checkSchemaPair(pair);
    const name = pair[0];
    checkEntityName(name, reserved);
    if (names.has(name)) throw schemaError(`Duplicate entity ${name}`);
    names.add(name);
  }
  names.add(DEFAULT_ENTITY);
  for (let i = 0; i < pairs.length; i++) {
    const pair = pairs[i];
    const name = pair[0];
    const entity = new EntityDefinition(name, pair[1], names);
    checkEntity(entity, names);
    entity.references = collectReferences(entity);
    entities.set(name, entity);
  }
  if (!entities.has(DEFAULT_ENTITY)) {
    entities.set(DEFAULT_ENTITY, new EntityDefinition(DEFAULT_ENTITY, {}));
  }
  for (let i = 0; i < SYSTEM_ENTITIES.length; i++) {
    const name = SYSTEM_ENTITIES[i];
    const options = { fields: {}, strategy: 'immutable' };
    entities.set(name, new EntityDefinition(name, options));
  }
  return entities;
};

const TYPE_CHECKS = {
  string: (value) => typeof value === 'string',
  number: (value) => Number.isFinite(value),
  boolean: (value) => typeof value === 'boolean',
  json: () => true,
  object: (value) => isPlainObject(value),
  array: (value) => Array.isArray(value),
};

const isReferenceValue = (field, value) => {
  if (!field.many) return isRecordId(value);
  return Array.isArray(value) && value.every(isRecordId);
};

const checkValue = (entity, field, value) => {
  if (value === null || value === undefined) {
    if (field.isNullable) return;
    throw schemaError(`${entity.name}.${field.name} is required`);
  }
  if (field.reference) {
    if (isReferenceValue(field, value)) return;
    throw schemaError(`${entity.name}.${field.name} must reference ids`);
  }
  const check = TYPE_CHECKS[field.type] ?? TYPE_CHECKS.json;
  if (!check(value)) {
    throw schemaError(`${entity.name}.${field.name} must be ${field.type}`);
  }
};

// Versioned records of a snapshot collection are versions with clocks
const hasVersions = (entity) =>
  entity.strategy === 'versioned' && entity.sync === 'snapshot';

const validateData = (entity, data) => {
  if (!isPlainObject(data)) throw schemaError('Record data must be an object');
  if (!isJson(data) || Object.hasOwn(data, '$type')) {
    throw schemaError('Invalid record data');
  }
  for (const field of entity.fields.values()) {
    checkValue(entity, field, data[field.name]);
  }
  if (!entity.isStrict) return;
  const keys = Object.keys(data);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    if (!entity.fields.has(key)) {
      throw schemaError(`Unknown field ${entity.name}.${key}`);
    }
  }
};

module.exports = {
  DEFAULT_ENTITY,
  SYNC_POLICIES,
  schemaError,
  hasVersions,
  normalizeSchema,
  validateData,
};
