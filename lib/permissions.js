'use strict';

const { isPlainObject } = require('metautil');

const { isSegment, codedError, isReplicaLabel } = require('./format.js');
const { isScalar } = require('./format.js');
const { binaryIdentity } = require('./binary.js');

const SELECTORS = ['scope', 'entity', 'namespace', 'prefix'];
const RIGHTS = ['read', 'write', 'delete'];
const RULE_KEYS = SELECTORS.concat(RIGHTS, ['ids', 'fields']);

const accessDenied = () => codedError('EACCESS', 'Globalstorage access denied');

// Metacom names the calling connection client on servers and peer on peers
const clientOf = (context) => context?.client ?? context?.peer ?? null;

const checkFields = (fields) => {
  if (!isPlainObject(fields)) return false;
  const keys = Object.keys(fields);
  for (let i = 0; i < keys.length; i++) {
    if (!isScalar(fields[keys[i]])) return false;
  }
  return true;
};

const checkRule = (rule) => {
  if (!isPlainObject(rule)) return false;
  const keys = Object.keys(rule);
  for (let i = 0; i < keys.length; i++) {
    if (!RULE_KEYS.includes(keys[i])) return false;
    // A value that is missing where the rule is built must not widen it
    if (rule[keys[i]] === undefined) return false;
  }
  for (let i = 0; i < SELECTORS.length; i++) {
    const value = rule[SELECTORS[i]];
    if (value !== undefined && typeof value !== 'string') return false;
  }
  for (let i = 0; i < RIGHTS.length; i++) {
    const value = rule[RIGHTS[i]];
    if (value !== undefined && typeof value !== 'boolean') return false;
  }
  const { ids, fields, namespace } = rule;
  const isIds = Array.isArray(ids) && ids.every((id) => typeof id === 'string');
  if (ids !== undefined && !isIds) return false;
  if (fields !== undefined && !checkFields(fields)) return false;
  const isRecordRule = rule.scope !== undefined || rule.entity !== undefined;
  const isMixed =
    namespace !== undefined && (isRecordRule || fields !== undefined);
  return !isMixed;
};

// Sessions keep a private, checked copy of the caller's rules. A rule
// key outside the selectors and rights, such as the removed `sync`, fails
const copyPolicy = (rules) => {
  const policy = Array.isArray(rules) ? structuredClone(rules) : null;
  if (policy === null) throw new TypeError('Permission rules are required');
  if (policy.every(checkRule)) return policy;
  throw new TypeError('Unsupported or invalid permission rule');
};

const matchesRecord = (rule, resource) => {
  if (rule.namespace !== undefined) return false;
  if (rule.entity !== undefined && rule.entity !== resource.entity) {
    return false;
  }
  if (rule.scope !== undefined && rule.scope !== resource.scope) return false;
  if (rule.ids !== undefined && !rule.ids.includes(resource.id)) return false;
  return rule.prefix === undefined || resource.id.startsWith(rule.prefix);
};

const matchesBinary = (rule, resource) => {
  const isRecordRule = rule.entity !== undefined || rule.scope !== undefined;
  if (isRecordRule || rule.fields !== undefined) return false;
  const { namespace } = resource;
  if (rule.namespace !== undefined && rule.namespace !== namespace) {
    return false;
  }
  const id = binaryIdentity(resource);
  if (id === null || (rule.ids !== undefined && !rule.ids.includes(id))) {
    return false;
  }
  return rule.prefix === undefined || id.startsWith(rule.prefix);
};

const matchesFields = (fields, data) => {
  if (!isPlainObject(data)) return false;
  const keys = Object.keys(fields);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    if (!Object.hasOwn(data, key) || data[key] !== fields[key]) return false;
  }
  return true;
};

const grantsRight = (rule, operation) => rule[operation] === true;

// Whether the rule grants the right on the record for some data
const mayAllow = (rule, operation, resource) =>
  grantsRight(rule, operation) && matchesRecord(rule, resource);

// The caller names the category: a resource's own fields never select it
const recordAllows = (rule, operation, resource, data) => {
  if (!mayAllow(rule, operation, resource)) return false;
  if (rule.fields === undefined) return true;
  return data !== undefined && matchesFields(rule.fields, data);
};

const binaryAllows = (rule, operation, ref) =>
  grantsRight(rule, operation) && matchesBinary(rule, ref);

const anyRule = (rules, allows, operation, resource, data) => {
  for (let i = 0; i < rules.length; i++) {
    if (allows(rules[i], operation, resource, data)) return true;
  }
  return false;
};

// The application attests which replica holds a grant (D11.3); the label
// grants nothing and is never read from a message
const replicaOf = (options) => {
  const { replica } = options;
  if (replica === undefined) return null;
  if (!isReplicaLabel(replica)) throw new TypeError('Invalid replica');
  return replica;
};

// A grant that requires an upload of its own keeps the drafts of its
// transfers by namespace, identity and size, so they are its own
const uploadsOf = (options) => {
  const { requireUpload } = options;
  if (requireUpload === undefined || requireUpload === false) return null;
  if (requireUpload === true) return new Map();
  throw new TypeError('Invalid upload option');
};

// Whether the clocks of pushed versions are taken on trust. A grant says so
// itself, and a local access without a replica is the caller's own
const trustsClocks = (options, preset) => {
  const { trustClocks = preset } = options;
  if (typeof trustClocks === 'boolean') return trustClocks;
  throw new TypeError('Invalid clock option');
};

// Which sealed requests a grant has served. Requests may overtake each other,
// so the last ones are remembered one by one; below them, the order alone
// refuses a request, and the memory of a grant stays bounded
const REQUEST_WINDOW = 1024;

class RequestWindow {
  #floor = 0;
  #seen = new Map();

  admit(order, nonce) {
    if (!Number.isSafeInteger(order) || order <= this.#floor) return false;
    if (this.#seen.has(nonce)) return false;
    this.#seen.set(nonce, order);
    if (this.#seen.size === REQUEST_WINDOW * 2) this.#trim();
    return true;
  }

  #trim() {
    const rows = [...this.#seen].sort((a, b) => a[1] - b[1]);
    this.#floor = rows[REQUEST_WINDOW - 1][1];
    this.#seen = new Map(rows.slice(REQUEST_WINDOW));
  }
}

class GrantSession {
  token = '';
  replica = null;
  trustClocks = false;
  client = null;
  cipher = null;
  rules = [];
  uploads = null;
  requests = new RequestWindow();
  controller = new AbortController();
  release = null;

  constructor(token, rules, options, isTrusted = false) {
    this.token = token;
    this.replica = replicaOf(options);
    this.trustClocks = trustsClocks(options, isTrusted);
    this.uploads = uploadsOf(options);
    this.rules = rules;
    this.validate = options.validate;
    this.filter = options.filter;
    this.resource = options.resource;
    this.verifyBinary = options.verifyBinary;
    this.publishedBinary = options.publishedBinary;
    this.client = options.client ?? null;
    this.cipher = options.cipher ?? null;
  }
}

const createAccess = (session) => {
  const { signal } = session.controller;
  const { rules } = session;
  const permit = (operation, resource, data) => {
    if (signal.aborted) return false;
    return anyRule(rules, recordAllows, operation, resource, data);
  };
  // Whether some rule grants the right on the record for some data: a check
  // that needs no data, never stricter than permit
  const mayPermit = (operation, resource) => {
    if (signal.aborted) return false;
    return anyRule(rules, mayAllow, operation, resource, undefined);
  };
  const permitBinary = (operation, ref) => {
    if (signal.aborted) return false;
    return anyRule(rules, binaryAllows, operation, ref, undefined);
  };
  // Content grants release only the checked current snapshot; ancestry and
  // historical deltas need an identity grant
  const allowHistory = (resource) =>
    !session.filter && permit('read', resource, undefined);
  const needsData =
    Boolean(session.filter) ||
    rules.some((rule) => rule.read && rule.fields !== undefined);
  const assert = (operation, resource, data) => {
    if (!permit(operation, resource, data)) throw accessDenied();
  };
  const token = session.token;
  const cipher = session.cipher;
  const canRead = async (meta, data) => {
    if (!permit('read', meta, data)) return false;
    const allowed = session.filter ? await session.filter(meta, data) : true;
    return allowed === true && !signal.aborted;
  };
  const validate = async (meta, data, previous) => {
    if (session.validate) {
      const ok = await session.validate(meta, data, previous);
      if (ok !== true) throw accessDenied();
    }
    signal.throwIfAborted();
  };
  const binary = async (operation, ref) => {
    if (!isSegment(ref?.namespace)) throw accessDenied();
    if (!permitBinary(operation, ref)) throw accessDenied();
    if (session.resource) {
      const ok = await session.resource(operation, ref);
      if (ok !== true) throw accessDenied();
    }
    signal.throwIfAborted();
  };
  return {
    token,
    replica: session.replica,
    trustClocks: session.trustClocks,
    signal,
    cipher,
    permit,
    mayPermit,
    canRead,
    hasReadFilter: !!session.filter,
    hasValidator: !!session.validate,
    allowHistory,
    needsData,
    assert,
    validate,
    binary,
    verifyBinary: session.verifyBinary,
    publishedBinary: session.publishedBinary,
    uploads: session.uploads,
    admit: (order, nonce) => session.requests.admit(order, nonce),
  };
};

// An application may pass an access object of its own. One that does not say
// whether its `canRead` filters by content or its `validate` has a say would
// have them skipped where static rules are enough, so it is refused
const ACCESS_FLAGS = ['hasReadFilter', 'hasValidator'];

const checkAccess = (access) => {
  if (!access) throw accessDenied();
  for (let i = 0; i < ACCESS_FLAGS.length; i++) {
    const name = ACCESS_FLAGS[i];
    if (typeof access[name] === 'boolean') continue;
    throw new TypeError(`Access object needs a boolean ${name}`);
  }
  return access;
};

class Permissions {
  #sessions = new Map();
  #clients = new WeakMap();

  #watch(client) {
    if (typeof client?.on !== 'function') return;
    // Its `close` event has passed: nothing would revoke the grant
    if (client.closed === true) throw accessDenied();
    const watched = this.#clients.get(client);
    if (watched) {
      watched.count++;
      return;
    }
    const close = () => this.revokeClient(client);
    try {
      client.on('close', close);
    } catch (error) {
      // Metacom's emitter can add the listener before it rejects the call.
      client.off?.('close', close);
      throw error;
    }
    this.#clients.set(client, { count: 1, close });
  }

  #unwatch(client) {
    const watched = this.#clients.get(client);
    if (!watched || --watched.count > 0 || !client.off) return;
    this.#clients.delete(client);
    client.off('close', watched.close);
  }

  grant(rules, options = {}) {
    if (rules?.length === 0) {
      throw new TypeError('Permission rules are required');
    }
    const policy = copyPolicy(rules);
    options.signal?.throwIfAborted();
    const token = crypto.randomUUID() + crypto.randomUUID();
    const session = new GrantSession(token, policy, options);
    this.#watch(session.client);
    this.#sessions.set(token, session);
    const { signal } = options;
    if (signal) {
      const revoke = () => this.revoke(token);
      signal.addEventListener('abort', revoke, { once: true });
      session.release = () => signal.removeEventListener('abort', revoke);
    }
    return token;
  }

  revoke(token) {
    const session = this.#sessions.get(token);
    if (!session) return false;
    this.#sessions.delete(token);
    if (session.release) session.release();
    this.#unwatch(session.client);
    session.controller.abort(accessDenied());
    return true;
  }

  revokeClient(client) {
    let count = 0;
    for (const session of this.#sessions.values()) {
      if (session.client === client && this.revoke(session.token)) count++;
    }
    return count;
  }

  use(token, context) {
    const session = this.#sessions.get(token);
    const client = clientOf(context);
    if (!session || client === null) throw accessDenied();
    if (session.client !== null && session.client !== client) {
      throw accessDenied();
    }
    if (session.client === null) {
      this.#watch(client);
      session.client = client;
    }
    return createAccess(session);
  }

  // Local access object for a direct peer attached without a token exchange
  static local(rules, options = {}) {
    options.signal?.throwIfAborted();
    const policy = copyPolicy(rules);
    const isTrusted = options.replica === undefined;
    const session = new GrantSession('', policy, options, isTrusted);
    if (options.signal) {
      // Capture only the controller: a long-lived signal must not pin rules
      const { controller } = session;
      const abort = () => controller.abort(accessDenied());
      options.signal.addEventListener('abort', abort, { once: true });
    }
    return createAccess(session);
  }
}

module.exports = {
  accessDenied,
  matchesRecord,
  clientOf,
  checkAccess,
  Permissions,
};
