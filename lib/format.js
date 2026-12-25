'use strict';

const { bytesToHex, isPlainObject, isIntegerInRange } = require('metautil');

const { hashShort } = require('./sha256-node.js');

const RESERVED_KEYS = ['__proto__', 'constructor', 'prototype'];
const MAX_JSON_DEPTH = 64;
const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const DIGEST = /^[0-9a-f]{64}$/;
const SEGMENT = /^[A-Za-z0-9._-]{1,200}$/;
const ENTITY_NAME = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const HEX = Array.from({ length: 256 }, (_, i) =>
  i.toString(16).padStart(2, '0'),
);
const MAX_RECORD_ID_BYTES = 1024;
const MAX_SCOPE_LENGTH = 255;
const MAX_REPLICA_BYTES = 256;
const formatEncoder = new TextEncoder();

const codedError = (code, message, options) => {
  const error = new Error(message, options);
  error.code = code;
  return error;
};

const isUuid = (value) => typeof value === 'string' && UUID.test(value);

const isDigest = (value) => typeof value === 'string' && DIGEST.test(value);

// Strictly ascending, so without duplicates
const isSortedList = (list, isItem, max = Infinity) => {
  if (!Array.isArray(list) || list.length > max) return false;
  for (let i = 0; i < list.length; i++) {
    if (!isItem(list[i])) return false;
    if (i > 0 && list[i - 1] >= list[i]) return false;
  }
  return true;
};

const isSortedDigests = (list, max) => isSortedList(list, isDigest, max);

const isDigestList = (value) => Array.isArray(value) && value.every(isDigest);

// By UTF-16 code units, the default order of a sort
const compareText = (a, b) => {
  if (a === b) return 0;
  return a < b ? -1 : 1;
};

const isSegment = (value) => {
  const isName = typeof value === 'string' && SEGMENT.test(value);
  return isName && value !== '.' && value !== '..';
};

// The name of an entity or of a field in a schema
const isEntityName = (value) =>
  typeof value === 'string' && ENTITY_NAME.test(value);

// What an index key or the field of a grant holds
const isScalar = (value) => {
  const type = typeof value;
  if (value === null || type === 'boolean' || type === 'string') return true;
  return type === 'number' && Number.isFinite(value);
};

// A string without lone surrogates
const isString = (value) => typeof value === 'string' && value.isWellFormed();

// A counter, size or time: a safe integer from zero
const isNatural = (value) => isIntegerInRange(value);

// A well-formed string of 1 to `max` UTF-8 bytes. A code unit takes three
// bytes at most, so a short text is not encoded
const isBoundedText = (value, max) =>
  typeof value === 'string' &&
  value.length > 0 &&
  value.length <= max &&
  isString(value) &&
  (value.length * 3 <= max || formatEncoder.encode(value).length <= max);

// Record ids are compared exactly: no normalization, folding or trimming
const isRecordId = (value) => isBoundedText(value, MAX_RECORD_ID_BYTES);

// Each journal entry of a record repeats its scope
const isRecordScope = (value) =>
  typeof value === 'string' && value.length <= MAX_SCOPE_LENGTH;

// The label an application attests for a replica that holds a grant
const isReplicaLabel = (value) => isBoundedText(value, MAX_REPLICA_BYTES);

const isJson = (value, depth = 0) => {
  if (value === null || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (typeof value === 'string') return isString(value);
  if (depth > MAX_JSON_DEPTH) return false;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      if (!isJson(value[i], depth + 1)) return false;
    }
    return true;
  }
  if (!isPlainObject(value)) return false;
  const keys = Object.keys(value);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    if (RESERVED_KEYS.includes(key) || !isString(key)) return false;
    if (!isJson(value[key], depth + 1)) return false;
  }
  return true;
};

const canonicalNumber = (value) => {
  if (!Number.isFinite(value)) throw new TypeError('Non-finite number');
  return Object.is(value, -0) ? '0' : JSON.stringify(value);
};

const canonicalString = (value) => {
  if (!isString(value)) throw new TypeError('Malformed Unicode string');
  return JSON.stringify(value);
};

// One recursive function: objects and arrays recurse into canonicalValue
const canonicalValue = (value, depth) => {
  if (value === null) return 'null';
  if (value === true) return 'true';
  if (value === false) return 'false';
  const type = typeof value;
  if (type === 'number') return canonicalNumber(value);
  if (type === 'string') return canonicalString(value);
  if (depth > MAX_JSON_DEPTH) throw new TypeError('JSON nesting too deep');
  if (Array.isArray(value)) {
    const items = new Array(value.length);
    for (let i = 0; i < value.length; i++) {
      const item = value[i];
      if (item === undefined) throw new TypeError('Undefined array item');
      items[i] = canonicalValue(item, depth + 1);
    }
    return `[${items.join(',')}]`;
  }
  if (!isPlainObject(value)) throw new TypeError('Not a plain JSON object');
  const keys = Object.keys(value).sort();
  const pairs = [];
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    if (RESERVED_KEYS.includes(key)) throw new TypeError('Reserved key');
    const item = value[key];
    if (item === undefined) throw new TypeError('Undefined object member');
    pairs.push(`${canonicalString(key)}:${canonicalValue(item, depth + 1)}`);
  }
  return `{${pairs.join(',')}}`;
};

const canonical = (value) => canonicalValue(value, 0);

// The JSON array text of the parts: it quotes and escapes each part, so
// component boundaries are kept and JSON.parse returns the parts
const compoundId = (...parts) => {
  if (parts.length === 0) throw new TypeError('Compound id requires parts');
  if (!parts.every(isString)) throw new TypeError('Invalid compound id part');
  const id = canonical(parts);
  if (!isRecordId(id)) {
    throw new RangeError(`Compound id exceeds ${MAX_RECORD_ID_BYTES} bytes`);
  }
  return id;
};

// A list member's canonical text at its nesting depth: a large member is
// serialized once and joined into several digests
const canonicalItem = (item, depth = 1) => {
  if (item === undefined) throw new TypeError('Undefined array item');
  return canonicalValue(item, depth);
};

const copyJson = (value) => JSON.parse(canonical(value));

// Equal values, both checked as JSON before. On others the answer has no
// meaning, and it does not throw as `canonical` does
const sameJson = (a, b) => {
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object') return false;
  if (a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!sameJson(a[i], b[i])) return false;
    }
    return true;
  }
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return false;
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    if (!Object.hasOwn(b, key) || !sameJson(a[key], b[key])) return false;
  }
  return true;
};

const canonicalBytes = (value) => formatEncoder.encode(canonical(value));

// Page budgets count UTF-16 code units of the JSON text, as held in memory
const textCost = (json) => json.length * 2;

const jsonCost = (value) => textCost(JSON.stringify(value));

// What a text takes in a file
const textBytes = (text) => formatEncoder.encode(text).length;

const poolSha256 = async (bytes) => {
  const hash = await crypto.subtle.digest('SHA-256', bytes);
  return bytesToHex(new Uint8Array(hash));
};

const sha256 = async (bytes) => hashShort(bytes) ?? poolSha256(bytes);

const domainBytes = (domain, value) =>
  formatEncoder.encode(`${domain}\n${canonical(value)}`);

const digestText = async (domain, text) => {
  const full = `${domain}\n${text}`;
  return hashShort(full) ?? poolSha256(formatEncoder.encode(full));
};

const digest = (domain, value) => digestText(domain, canonical(value));

// The set a map holds under the key, created when there is none
const nestedSet = (map, key) => {
  let set = map.get(key);
  if (!set) {
    set = new Set();
    map.set(key, set);
  }
  return set;
};

// A failing application callback is reported as uncaught, and the code that
// called it goes on
const throwLater = (error) => {
  queueMicrotask(() => {
    throw error;
  });
};

const oldestKey = (collection) => collection.keys().next().value;

// A file name without its .json extension, or '' for any other file
const jsonStem = (name) => (name.endsWith('.json') ? name.slice(0, -5) : '');

const readField = (value, path) => {
  let node = value;
  for (let i = 0; i < path.length; i++) {
    const key = path[i];
    const isNode = typeof node === 'object' && node !== null;
    node = isNode && Object.hasOwn(node, key) ? node[key] : undefined;
    if (node === undefined) break;
  }
  return node;
};

const fieldPath = (field) => (Array.isArray(field) ? field : field.split('.'));

const createUuid = () => crypto.randomUUID();

// A turn of the event loop: memory files answer without one, so a long
// run of tasks gives way to the work beside it
const nextTurn = () =>
  new Promise((resolve) => {
    const schedule = globalThis.setImmediate ?? globalThis.setTimeout;
    schedule(resolve);
  });

// How many files one step writes or removes side by side: more of them gain
// little on a disk
const FILE_CHANGES = 16;

// Tasks that do not depend on each other, at most `limit` at once (each
// file one holds a descriptor), each after a turn of the event loop. The
// first failure is thrown after all have settled, so nothing runs on
// after it; otherwise their values in order
const runAll = async (tasks, limit = 64) => {
  const values = new Array(tasks.length);
  let failure = null;
  let next = 0;
  const work = async () => {
    while (next < tasks.length) {
      const at = next++;
      await nextTurn();
      try {
        values[at] = await tasks[at]();
      } catch (error) {
        failure ??= { error };
      }
    }
  };
  const workers = [];
  const count = Math.min(limit, tasks.length);
  for (let i = 0; i < count; i++) workers.push(work());
  await Promise.all(workers);
  if (failure !== null) throw failure.error;
  return values;
};

// RFC 9562 version 8: a stable record id for content-addressed definitions
const uuidFromDigest = (hex) => {
  const variant = ((parseInt(hex[16], 16) & 0x3) | 0x8).toString(16);
  const parts = [
    hex.slice(0, 8),
    hex.slice(8, 12),
    `8${hex.slice(13, 16)}`,
    variant + hex.slice(17, 20),
    hex.slice(20, 32),
  ];
  return parts.join('-');
};

module.exports = {
  RESERVED_KEYS,
  FILE_CHANGES,
  runAll,
  HEX,
  codedError,
  MAX_RECORD_ID_BYTES,
  isNatural,
  isUuid,
  isRecordId,
  isRecordScope,
  isReplicaLabel,
  isDigest,
  isSortedList,
  isSortedDigests,
  isDigestList,
  compareText,
  isSegment,
  isEntityName,
  isScalar,
  isJson,
  canonical,
  compoundId,
  canonicalItem,
  copyJson,
  sameJson,
  canonicalBytes,
  textCost,
  jsonCost,
  textBytes,
  nestedSet,
  throwLater,
  oldestKey,
  sha256,
  domainBytes,
  digestText,
  digest,
  jsonStem,
  readField,
  fieldPath,
  createUuid,
  uuidFromDigest,
};
