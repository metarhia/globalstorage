'use strict';

const OPERATIONS = new Set(['read', 'write', 'delete', 'sync']);

const selection = (values) => {
  if (values === undefined) return null;
  if (!Array.isArray(values) || !values.every((id) => typeof id === 'string')) {
    throw new TypeError('Permission selections must be arrays of names');
  }
  return new Set(values);
};

const contains = (selected, value) => selected === null || selected.has(value);

class Permissions {
  #rules;
  #controller = new AbortController();
  #signal;

  constructor(rules = [], signal) {
    this.#rules = rules.map(
      ({ operations, scopes, namespaces, entities, ids }) => {
        if (
          !Array.isArray(operations) ||
          !operations.every((op) => OPERATIONS.has(op))
        ) {
          throw new TypeError('Invalid permission operation');
        }
        return {
          operations: new Set(operations),
          scopes: selection(scopes),
          namespaces: selection(namespaces),
          entities: selection(entities),
          ids: selection(ids),
        };
      },
    );
    const local = this.#controller.signal;
    this.#signal = signal ? AbortSignal.any([local, signal]) : local;
  }

  get signal() {
    return this.#signal;
  }

  allows(operation, target, sync = false) {
    this.signal.throwIfAborted();
    const { scope, namespace, entity, id, resource = id } = target;
    return this.#rules.some(
      (rule) =>
        rule.operations.has(operation) &&
        (!sync || rule.operations.has('sync')) &&
        contains(rule.scopes, scope) &&
        contains(rule.namespaces, namespace) &&
        contains(rule.entities, entity) &&
        contains(rule.ids, resource),
    );
  }

  revoke() {
    this.#controller.abort();
  }
}

module.exports = { Permissions };
