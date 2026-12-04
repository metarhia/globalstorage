'use strict';

const { materialize } = require('./crdt.js');

const OPERATIONS = new Set(['read', 'write', 'delete', 'sync']);
const permissionRegistry = Symbol.for('globalstorage.permissionInstances');
globalThis[permissionRegistry] ??= new WeakSet();
const permissionInstances = globalThis[permissionRegistry];

const selection = (values) => {
  if (values === undefined) return null;
  if (
    !Array.isArray(values) ||
    [...values].some((id) => typeof id !== 'string')
  ) {
    throw new TypeError('Permission selections must be arrays of names');
  }
  return new Set(values);
};

const contains = (selected, value) => selected === null || selected.has(value);

const permissionFields = (fields) => {
  if (fields === undefined) return [];
  if (Object.prototype.toString.call(fields) !== '[object Object]') {
    throw new TypeError('Permission fields must be a map of scalar values');
  }
  const entries = Object.entries(fields);
  for (const [, value] of entries) {
    if (
      value !== null &&
      typeof value !== 'string' &&
      typeof value !== 'boolean' &&
      !Number.isFinite(value)
    ) {
      throw new TypeError('Invalid permission field value');
    }
  }
  return entries;
};

const permissionProperty = (target, key) =>
  target !== null && target !== undefined && Object.hasOwn(target, key)
    ? target[key]
    : undefined;

const permissionData = (target) => {
  const state = permissionProperty(target, 'state');
  if (state === undefined) return permissionProperty(target, 'data') ?? {};
  const value = target.strategy === 'mutable' ? materialize(state) : state;
  return value ?? {};
};

const matchesFields = (data, fields) =>
  fields.every(
    ([key, value]) => Object.hasOwn(data, key) && data[key] === value,
  );

class Permissions {
  #rules;
  #controller = new AbortController();
  #signal;

  static [Symbol.hasInstance](value) {
    return permissionInstances.has(value);
  }

  constructor(rules = [], signal) {
    if (!Array.isArray(rules)) throw new TypeError('Invalid permission rules');
    this.#rules = Array.from(
      rules,
      ({ operations, scopes, namespaces, entities, ids, fields }) => {
        if (
          !Array.isArray(operations) ||
          [...operations].some((op) => !OPERATIONS.has(op))
        ) {
          throw new TypeError('Invalid permission operation');
        }
        return {
          operations: new Set(operations),
          scopes: selection(scopes),
          namespaces: selection(namespaces),
          entities: selection(entities),
          ids: selection(ids),
          fields: permissionFields(fields),
        };
      },
    );
    const local = this.#controller.signal;
    this.#signal = signal ? AbortSignal.any([local, signal]) : local;
    permissionInstances.add(this);
  }

  get signal() {
    return this.#signal;
  }

  allows(operation, target, sync = false) {
    this.signal.throwIfAborted();
    const { scope, entity, id, resource } = target;
    let namespace = permissionProperty(target, 'namespace');
    let resolveNamespace = namespace === undefined;
    let data;
    for (const rule of this.#rules) {
      if (
        !rule.operations.has(operation) ||
        (sync && !rule.operations.has('sync')) ||
        !contains(rule.scopes, scope) ||
        !contains(rule.entities, entity) ||
        !contains(rule.ids, resource ?? id)
      ) {
        continue;
      }
      if (rule.namespaces !== null) {
        if (resolveNamespace) {
          data ??= permissionData(target);
          const binary = permissionProperty(data, 'binary');
          namespace = permissionProperty(binary, 'namespace');
          resolveNamespace = false;
        }
        if (!rule.namespaces.has(namespace)) continue;
      }
      if (rule.fields.length === 0) return true;
      data ??= permissionData(target);
      if (matchesFields(data, rule.fields)) return true;
    }
    return false;
  }

  revoke() {
    this.#controller.abort();
  }
}

module.exports = { Permissions };
