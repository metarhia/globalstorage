'use strict';

const RESERVED_KEYS = ['__proto__', 'constructor', 'prototype'];
const MAX_JSON_DEPTH = 64;
const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const DIGEST = /^[0-9a-f]{64}$/;
const SEGMENT = /^[A-Za-z0-9._-]{1,200}$/;
const HEX = Array.from({ length: 256 }, (_, i) =>
  i.toString(16).padStart(2, '0'),
);
const MAX_RECORD_ID_BYTES = 1024;
const MAX_REPLICA_BYTES = 256;
const formatEncoder = new TextEncoder();

const codedError = (code, message, options) => {
  const error = new Error(message, options);
  error.code = code;
  return error;
};

const isUuid = (value) => typeof value === 'string' && UUID.test(value);

const isDigest = (value) => typeof value === 'string' && DIGEST.test(value);

const isDigestList = (list) => Array.isArray(list) && list.every(isDigest);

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

const isSegment = (value) => {
  const isName = typeof value === 'string' && SEGMENT.test(value);
  return isName && value !== '.' && value !== '..';
};

const isPlainObject = (value) => {
  if (typeof value !== 'object' || value === null) return false;
  const prototype = Object.getPrototypeOf(value);
  if (prototype === null || prototype === Object.prototype) return true;
  if (Object.getPrototypeOf(prototype) !== null) return false;
  const constructor = Object.getOwnPropertyDescriptor(
    prototype,
    'constructor',
  )?.value;
  return (
    typeof constructor === 'function' &&
    Function.prototype.toString.call(constructor) ===
      Function.prototype.toString.call(Object)
  );
};

// A string without lone surrogates
const isString = (value) => typeof value === 'string' && value.isWellFormed();

// A counter, size or time: a safe integer from zero
const isNatural = (value) => Number.isSafeInteger(value) && value >= 0;

// A well-formed string of 1 to `max` UTF-8 bytes
const isBoundedText = (value, max) =>
  typeof value === 'string' &&
  value.length > 0 &&
  value.length <= max &&
  isString(value) &&
  formatEncoder.encode(value).length <= max;

// Record ids are compared exactly: no normalization, folding or trimming
const isRecordId = (value) => isBoundedText(value, MAX_RECORD_ID_BYTES);

// The label an application attests for a replica that holds a grant
const isReplicaLabel = (value) => isBoundedText(value, MAX_REPLICA_BYTES);

const hasExactKeys = (object, names) => {
  if (!isPlainObject(object)) return false;
  if (Object.keys(object).length !== names.length) return false;
  for (let i = 0; i < names.length; i++) {
    if (!Object.hasOwn(object, names[i])) return false;
  }
  return true;
};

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

// Equal JSON values; the caller's absent marker equals only itself
const sameJson = (a, b, absent = undefined) =>
  a === b || (a !== absent && b !== absent && canonical(a) === canonical(b));

// First index whose item is not before the target in a partitioned list
const partitionPoint = (list, isBefore) => {
  let low = 0;
  let high = list.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (isBefore(list[middle])) low = middle + 1;
    else high = middle;
  }
  return low;
};

const canonicalBytes = (value) => formatEncoder.encode(canonical(value));

// Page budgets count UTF-16 code units of the JSON text, as held in memory
const textCost = (json) => json.length * 2;

const jsonCost = (value) => textCost(JSON.stringify(value));

const toHex = (bytes) => {
  let hex = '';
  for (let i = 0; i < bytes.length; i++) hex += HEX[bytes[i]];
  return hex;
};

const fromHex = (hex) => {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
};

const sha256 = async (bytes) => {
  const hash = await crypto.subtle.digest('SHA-256', bytes);
  return toHex(new Uint8Array(hash));
};

const domainBytes = (domain, value) =>
  formatEncoder.encode(`${domain}\n${canonical(value)}`);

const digestText = (domain, text) =>
  sha256(formatEncoder.encode(`${domain}\n${text}`));

const digest = (domain, value) => digestText(domain, canonical(value));

const parseJson = (text) => {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
};

// Self-contained: the browser I/O worker receives its source text. Evicts
// from the front of a Map or Set, which iterates in insertion order
const trimOldest = (collection, capacity) => {
  while (collection.size > capacity) {
    collection.delete(collection.keys().next().value);
  }
};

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

const withoutSignature = (value) => {
  const body = { ...value };
  delete body.signature;
  return body;
};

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

// Settles with the task, or rejects with the abort reason when the signal
// aborts first; a task that ignores the signal is left to settle on its own
const untilAborted = (task, signal) => {
  if (!signal) return Promise.resolve(task);
  return new Promise((resolve, reject) => {
    const stop = () => reject(signal.reason);
    if (signal.aborted) stop();
    else signal.addEventListener('abort', stop, { once: true });
    Promise.resolve(task)
      .then(resolve, reject)
      .finally(() => signal.removeEventListener('abort', stop));
  });
};

// A turn of the event loop: memory files answer without one, so a long
// run of tasks gives way to the work beside it
const nextTurn = () =>
  new Promise((resolve) => {
    const schedule = globalThis.setImmediate ?? globalThis.setTimeout;
    schedule(resolve);
  });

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

// Either signal may be absent; the first wins when both are aborted
const combinedSignal = (first, second) => {
  if (!second || first === second) return first;
  return first ? AbortSignal.any([first, second]) : second;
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
  untilAborted,
  runAll,
  combinedSignal,
  HEX,
  codedError,
  MAX_RECORD_ID_BYTES,
  isNatural,
  isUuid,
  isRecordId,
  isReplicaLabel,
  isDigest,
  isDigestList,
  isSortedList,
  isSortedDigests,
  isSegment,
  isPlainObject,
  hasExactKeys,
  isJson,
  canonical,
  compoundId,
  canonicalItem,
  copyJson,
  sameJson,
  canonicalBytes,
  textCost,
  jsonCost,
  partitionPoint,
  parseJson,
  trimOldest,
  nestedSet,
  throwLater,
  oldestKey,
  withoutSignature,
  toHex,
  fromHex,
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
