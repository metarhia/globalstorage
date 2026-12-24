'use strict';

const { codedError, canonical, copyJson, digest } = require('./format.js');
const { canonicalBytes, jsonCost } = require('./format.js');
const { hasExactKeys, isDigest, isJson, isNatural } = require('./format.js');
const { isPlainObject, isRecordId, toHex } = require('./format.js');
const { combinedSignal, runAll } = require('./format.js');
const { readJsonState, writeJsonState } = require('./fsi-common.js');
const { sealText, openText } = require('./crypto.js');
const { loadRecordKey } = require('./records.js');
const { createHash } = require('./sha256-node.js');
const { operationBucket, OperationIndex } = require('./entry-index.js');

const ENTRIES_FOLDER = 'entries';
const ENTRY_STATE_FOLDER = 'state';
const ENTRY_HEAD = 'head.json';
const ENTRY_PERIOD = 'period.json';
const ENTRY_DOMAIN = 'gs:entry:1';
const ENTRY_CONTENT_DOMAIN = 'gs:entry:content:1';
const ENTRY_GENESIS_DOMAIN = 'gs:entry:genesis:1';
const ENTRY_LIST_DOMAIN = 'gs:entry:list:1';
const ENTRY_KEY_DOMAIN = 'gs:entry:ciphertext:1';
// Entries are accepted into 5-minute periods of UTC time
const PERIOD_MS = 300000;
// A list keeps its newest entries in its head and seals every 16 of them
// into a block file of their own
const BLOCK_ENTRIES = 16;
const MAX_APPEND = 1024;
// Lists of one shared commit: its callers wait for all of them
const MAX_GROUP_LISTS = 256;
// Files a shared commit writes side by side: each holds a descriptor and
// a thread of the pool while it flushes, and a process may have only
// 1,024 descriptors
const MAX_WRITES = 64;
const MAX_PAGE = 1024;
const DEFAULT_PAGE = 50;
// What the stored contents of one page cost in memory: at least eight
// entries of the largest content
const ENTRY_PAGE_BUDGET = 8 * 1024 * 1024;
// Entries one checked append stores together against one head
const MAX_CHECKED = 16;
// Canonical content of one entry. The head keeps the up to 15 newest
// entries, so each append writes them again until their block is sealed
const MAX_CONTENT_BYTES = 512 * 1024;
// Entries hashed side by side: a WebCrypto digest is a round trip to the
// thread pool, so one after another a path of 40 waits for 80 of them
const HASHES_AT_ONCE = 16;
const SALT_BYTES = 16;
const SALT = /^[0-9a-f]{32}$/;
const BLOCK_NAME = /^\d+\.json$/;
const LINK_FIELDS = [
  'seq',
  'period',
  'prev',
  'skip',
  'digest',
  'hash',
  'operation',
];
const STORED_ENTRY = LINK_FIELDS.concat('body');
const HEAD_FIELDS = [
  'entity',
  'scope',
  'seq',
  'hash',
  'period',
  'tail',
  'salt',
];
const BLOCK_FIELDS = ['entity', 'scope', 'block', 'entries'];
const EMPTY_FIELDS = ['entity', 'scope', 'seq'];

// The position the second link of entry n names; 0 is the list's start.
// Skew binary jumps (Myers, 1983): n splits into the largest 2^k - 1
// below it and the rest, and a jump of a whole 2^k - 1 goes back to the
// start of that part. A path between any two entries then takes at most
// about 3 log2(n) steps, where clearing low bits takes about log2(n)^2 / 4
const skipOf = (n) => {
  let base = 0;
  let rest = n;
  while (rest > 0) {
    let part = 1;
    while (part * 2 + 1 <= rest) part = part * 2 + 1;
    if (part === rest) return base;
    base += part;
    rest -= part;
  }
  return 0;
};

// Positions from `from` down to `to`, each named by a link of the one
// before it: at most about 3 log2(from) steps through the skip links
const entryPath = (from, to) => {
  const isRange = isNatural(to) && to >= 1 && isNatural(from) && from >= to;
  if (!isRange) throw new RangeError('Invalid entry path');
  const path = [from];
  let at = from;
  while (at > to) {
    const skip = skipOf(at);
    at = skip >= to ? skip : at - 1;
    path.push(at);
  }
  return path;
};

const entryPeriod = (timeMs) => {
  if (!Number.isFinite(timeMs) || timeMs < 0) {
    throw new TypeError('Invalid clock time');
  }
  return Math.floor(timeMs / PERIOD_MS) * PERIOD_MS;
};

const slotOf = (domain, parts) =>
  createHash('sha256')
    .update(`${domain}\n${canonical(parts)}`)
    .digest('hex');

const listFolder = (slot) => `${ENTRIES_FOLDER}/${slot.slice(0, 2)}/${slot}`;

const blockOf = (seq) => Math.floor((seq - 1) / BLOCK_ENTRIES);

const blockName = (block) => `${block}.json`;

const createSalt = () =>
  toHex(crypto.getRandomValues(new Uint8Array(SALT_BYTES)));

// The value of entry 0: the start of the list, bound to its identity, the
// entity, the scope and the node that orders it
const entryGenesis = (list) =>
  digest(ENTRY_GENESIS_DOMAIN, [list.entity, list.scope, list.node]);

// The salt is erased with the content, so the digest of an erased entry
// cannot be matched against guessed contents
const contentDigest = (salt, content) =>
  digest(ENTRY_CONTENT_DOMAIN, [salt, content]);

// The operation is covered, so nobody who forwards entries can exchange
// the operations of two of them; an erased entry keeps it
const entryHash = (entry) => {
  const { seq, period, operation, prev, skip } = entry;
  const parts = [seq, period, operation, entry.digest, prev, skip];
  return digest(ENTRY_DOMAIN, parts);
};

const corruptedLog = (list, reason) => {
  const message = `Entry log ${list.entity} ${list.scope} is corrupted`;
  return codedError('ECORRUPT', `${message}: ${reason}`);
};

const isEntryLinks = (entry) =>
  isNatural(entry.seq) &&
  entry.seq >= 1 &&
  isNatural(entry.period) &&
  isRecordId(entry.operation) &&
  isDigest(entry.prev) &&
  isDigest(entry.skip) &&
  isDigest(entry.digest) &&
  isDigest(entry.hash);

const isStoredEntry = (entry) =>
  hasExactKeys(entry, STORED_ENTRY) &&
  isEntryLinks(entry) &&
  (entry.body === null || isPlainObject(entry.body));

const isEntryProofLink = (entry) =>
  hasExactKeys(entry, LINK_FIELDS) && isEntryLinks(entry);

// An erased body keeps only `mark`: the later entry that asked for it
const isErased = (entry) =>
  entry.body === null || hasExactKeys(entry.body, ['mark']);

const isEntryView = (entry) => {
  if (!isPlainObject(entry)) return false;
  if (!Object.hasOwn(entry, 'erased')) return isEntryProofLink(entry);
  if (!isEntryLinks(entry)) return false;
  const { erased, salt, content } = entry;
  if (erased === true) {
    return (salt === '' || salt === null) && content === null;
  }
  return (
    erased === false &&
    typeof salt === 'string' &&
    SALT.test(salt) &&
    isJson(content)
  );
};

// Stored entries of consecutive positions from `first`
const isEntryRun = (entries, first) => {
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (!isStoredEntry(entry) || entry.seq !== first + i) return false;
  }
  return true;
};

const isListFile = (value, fields, list) =>
  hasExactKeys(value, fields) &&
  value.entity === list.entity &&
  value.scope === list.scope;

// `salt` is the list's own for its operation index on this storage
const isHead = (head, list) => {
  if (!isListFile(head, HEAD_FIELDS, list)) return false;
  if (typeof head.salt !== 'string' || !SALT.test(head.salt)) return false;
  const { seq, hash, period, tail } = head;
  const isTip = isNatural(seq) && seq >= 1 && isDigest(hash);
  if (!isTip || !isNatural(period) || !Array.isArray(tail)) return false;
  if (tail.length !== seq % BLOCK_ENTRIES) return false;
  if (!isEntryRun(tail, seq - tail.length + 1)) return false;
  return tail.length === 0 || tail.at(-1).hash === hash;
};

// The head a first append writes before it seals blocks: the list stays
// empty until the append writes its head
const isEmptyHead = (head, list) =>
  isListFile(head, EMPTY_FIELDS, list) && head.seq === 0;

const isBlock = (stored, list, block) =>
  isListFile(stored, BLOCK_FIELDS, list) &&
  stored.block === block &&
  Array.isArray(stored.entries) &&
  stored.entries.length === BLOCK_ENTRIES &&
  isEntryRun(stored.entries, block * BLOCK_ENTRIES + 1);

const invalidEntry = (seq, reason) => ({ valid: false, seq, reason });

// The hash a newer entry links an older one with, '' when it links none
const linkTo = (newer, older) => {
  if (older.seq === newer.seq - 1) return newer.prev;
  if (older.seq === skipOf(newer.seq)) return newer.skip;
  return '';
};

// One head commits through `prev` and `skip` to one entry per position: a
// position that both routes of the given entries reach must hold the same
// entry by each. The position that differs, 0 when none does
const otherRoute = (entries) => {
  const hashes = new Map(entries.map((entry) => [entry.seq, entry.hash]));
  for (const entry of entries) {
    const before = hashes.get(entry.seq - 1);
    if (before !== undefined && before !== entry.prev) return entry.seq - 1;
    const position = skipOf(entry.seq);
    const skipped = position === 0 ? undefined : hashes.get(position);
    if (skipped !== undefined && skipped !== entry.skip) return position;
  }
  return 0;
};

const entryProblem = async (entry, genesis) => {
  const hash = await entryHash(entry);
  if (hash !== entry.hash) return 'Entry hash mismatch';
  if (entry.erased === false) {
    const expected = await contentDigest(entry.salt, entry.content);
    if (expected !== entry.digest) return 'Content digest mismatch';
  }
  if (genesis === '') return '';
  if (entry.seq === 1 && entry.prev !== genesis) return 'Wrong list start';
  const isStart = skipOf(entry.seq) === 0;
  return isStart && entry.skip !== genesis ? 'Wrong list start' : '';
};

// Entries, each named by a link of the next newer one: a contiguous page
// or a path through skip links. The newest one must have the trusted
// `hash` when it is given; `entity`, `scope` and `node` (default '') check
// the list's start
const verifyEntries = async (entries, options = {}) => {
  const isList = Array.isArray(entries) && entries.every(isEntryView);
  if (!isList) return invalidEntry(0, 'Invalid entries');
  const newest = entries.toSorted((a, b) => b.seq - a.seq);
  const { hash, entity, scope, node = '' } = options;
  const hasList = entity !== undefined && scope !== undefined;
  const genesis = hasList ? await entryGenesis({ entity, scope, node }) : '';
  const checks = newest.map((entry) => () => entryProblem(entry, genesis));
  const problems = await runAll(checks, HASHES_AT_ONCE);
  for (let i = 0; i < newest.length; i++) {
    const entry = newest[i];
    const problem = problems[i];
    if (problem !== '') return invalidEntry(entry.seq, problem);
    const isTrusted = i > 0 || hash === undefined || entry.hash === hash;
    if (!isTrusted) return invalidEntry(entry.seq, 'Untrusted newest entry');
    const isLinked = i === 0 || linkTo(newest[i - 1], entry) === entry.hash;
    if (!isLinked) return invalidEntry(entry.seq, 'Entry is not linked');
    if (i > 0 && entry.period > newest[i - 1].period) {
      return invalidEntry(entry.seq, 'Period goes back');
    }
  }
  const differs = otherRoute(newest);
  if (differs > 0) return invalidEntry(differs, 'Links to the entry differ');
  return { valid: true, seq: 0, reason: '' };
};

// Three bytes at most per UTF-16 unit: most contents need no encoding
const checkContentSize = (content) => {
  const text = canonical(content);
  if (text.length * 3 <= MAX_CONTENT_BYTES) return;
  if (canonicalBytes(content).length <= MAX_CONTENT_BYTES) return;
  throw codedError('ELIMIT', 'Entry content is larger than 512 KiB');
};

// One entry or a list of them, as `{ operation, content }`: a well-formed
// id for duplicates and any JSON value, copied before the caller can
// change it
const appendItems = (items) => {
  const list = Array.isArray(items) ? items : [items];
  if (list.length === 0 || list.length > MAX_APPEND) {
    throw new RangeError(`Append 1 to ${MAX_APPEND} entries`);
  }
  return list.map((item) => {
    if (!isPlainObject(item) || !isRecordId(item.operation)) {
      throw new TypeError('Invalid entry operation');
    }
    if (item.content === undefined || !isJson(item.content)) {
      throw new TypeError('Invalid entry content');
    }
    checkContentSize(item.content);
    return { operation: item.operation, content: copyJson(item.content) };
  });
};

// Appends that wait for the record lock together share one commit: the
// files of every list first, then every head. By the storage's run: the
// group open to new calls, and lists parked while their key store is
// locked, each with the calls that wait for it in order
const appendStates = new WeakMap();

const appendState = (run) => {
  let state = appendStates.get(run);
  if (state === undefined) {
    state = { open: null, parked: new Map() };
    appendStates.set(run, state);
  }
  return state;
};

const isWaiting = (call) => !call.settled;

const settleCall = (call, error, value) => {
  if (call.settled) return;
  call.settled = true;
  call.signal?.removeEventListener('abort', call.abort);
  if (error) call.reject(error);
  else call.resolve(value);
};

// In the record lock a call whose grant no longer allows it leaves
const isGranted = (call) => {
  try {
    call.check();
    return true;
  } catch (error) {
    settleCall(call, error);
    return false;
  }
};

const isStarting = (call) => isWaiting(call) && isGranted(call);

// A call may leave only before an attempt starts or between attempts
const watchAbort = (call) => {
  const { signal } = call;
  if (!signal) return;
  call.abort = () => {
    if (call.started) return;
    settleCall(call, signal.reason);
  };
  signal.addEventListener('abort', call.abort, { once: true });
};

const failCalls = (calls, error) => {
  for (const call of calls) settleCall(call, error);
};

// Calls of a list whose key store is locked wait for an unlock outside
// any group, so they hold no other list; later calls of the list queue
// behind them. An attempt unparks the list while it holds the lock, and a
// locked store parks it again for the next attempt
const parkCalls = (run, state, list, calls) => {
  const known = state.parked.get(list.folder);
  if (known) {
    for (const call of calls) known.calls.push(call);
    return;
  }
  const parked = { list, calls: calls.slice() };
  state.parked.set(list.folder, parked);
  const attempt = async (files) => {
    if (state.parked.get(list.folder) === parked) {
      state.parked.delete(list.folder);
    }
    const waiting = parked.calls.filter(isStarting);
    parked.calls = waiting;
    if (waiting.length === 0) return;
    for (const call of waiting) call.started = true;
    const batches = waiting.map((call) => call.batch);
    const outcomes = await files.appendLists([{ list, batches }]);
    const { results, error } = outcomes[0];
    if (error?.code === 'ELOCKED') {
      for (const call of waiting) call.started = false;
      state.parked.set(list.folder, parked);
      throw error;
    }
    for (let i = 0; i < waiting.length; i++) {
      settleCall(waiting[i], error, results?.[i]);
    }
  };
  run.write(undefined, attempt).catch((error) => {
    if (state.parked.get(list.folder) === parked) {
      state.parked.delete(list.folder);
    }
    failCalls(parked.calls, error);
  });
};

// One attempt of a shared group: lists apart from each other, each with
// its own result or error
const startGroup = (run, state, group) => {
  const attempt = async (files) => {
    if (state.open === group) state.open = null;
    const parts = [];
    for (const part of group.lists.values()) {
      const calls = part.calls.filter(isStarting);
      part.calls = [];
      if (calls.length === 0) continue;
      if (state.parked.has(part.list.folder)) {
        parkCalls(run, state, part.list, calls);
        continue;
      }
      part.calls = calls;
      parts.push(part);
    }
    if (parts.length === 0) return;
    for (const part of parts) {
      for (const call of part.calls) call.started = true;
    }
    const batches = parts.map((part) => ({
      list: part.list,
      batches: part.calls.map((call) => call.batch),
    }));
    const outcomes = await files.appendLists(batches);
    for (let i = 0; i < parts.length; i++) {
      const { list, calls } = parts[i];
      const { results, error } = outcomes[i];
      if (error?.code === 'ELOCKED') {
        for (const call of calls) call.started = false;
        parts[i].calls = [];
        parkCalls(run, state, list, calls);
        continue;
      }
      for (let j = 0; j < calls.length; j++) {
        settleCall(calls[j], error, results?.[j]);
      }
    }
  };
  run.write(undefined, attempt).catch((error) => {
    if (state.open === group) state.open = null;
    for (const part of group.lists.values()) failCalls(part.calls, error);
  });
};

// Joins the open group, or opens one that starts at once when the lock is
// free: calls that queue meanwhile form the next group. A group holds up
// to MAX_GROUP_LISTS lists and MAX_APPEND new entries a list
const appendTogether = (run, list, batch, signal, check) =>
  new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const call = {
      batch,
      signal,
      check,
      abort: null,
      started: false,
      settled: false,
      resolve,
      reject,
    };
    const state = appendState(run);
    const parked = state.parked.get(list.folder);
    if (parked) {
      parked.calls.push(call);
      watchAbort(call);
      return;
    }
    let group = state.open;
    let part = group?.lists.get(list.folder);
    const isFull = part
      ? part.size + batch.length > MAX_APPEND
      : group === null || group.lists.size >= MAX_GROUP_LISTS;
    if (isFull) {
      group = { lists: new Map() };
      state.open = group;
      part = undefined;
    }
    if (part === undefined) {
      part = { list, size: 0, calls: [] };
      group.lists.set(list.folder, part);
    }
    part.size += batch.length;
    part.calls.push(call);
    watchAbort(call);
    if (isFull) startGroup(run, state, group);
  });

// A task that gives its error instead of throwing it, null when it is done
const caught = (task) => () =>
  task().then(
    () => null,
    (error) => error,
  );

const isEntryPosition = (value) =>
  value === undefined || (Number.isSafeInteger(value) && value >= 0);

const pageRange = (options) => {
  const { before, after, limit = DEFAULT_PAGE } = options;
  const isLimit = Number.isSafeInteger(limit) && limit > 0;
  if (!isLimit || limit > MAX_PAGE) {
    throw new RangeError(`Read 1 to ${MAX_PAGE} entries`);
  }
  if (!isEntryPosition(before) || !isEntryPosition(after)) {
    throw new TypeError('Invalid entry position');
  }
  if (before !== undefined && after !== undefined) {
    throw new TypeError('Read before or after a position, not both');
  }
  return { before, after, limit };
};

// Positions `read` returns from a list whose newest entry is `last`
const pageWindow = (range, last) => {
  const { before, after, limit } = range;
  if (after !== undefined) {
    return { from: after + 1, to: Math.min(last, after + limit) };
  }
  const to = Math.min(last, (before ?? last + 1) - 1);
  return { from: Math.max(1, to - limit + 1), to };
};

// Where the page beyond `from` to `to` starts, null when there is none
const nextPosition = (isForward, from, to, last) => {
  if (isForward) return to < last ? to : null;
  return from > 1 ? from : null;
};

// Whether a page takes one more stored entry. It always takes the first
// one, so a reader goes on
const pageBudget = () => {
  let left = ENTRY_PAGE_BUDGET;
  let isEmpty = true;
  return (entry) => {
    const cost = jsonCost(entry.body ?? null);
    if (!isEmpty && cost > left) return false;
    isEmpty = false;
    left -= cost;
    return true;
  };
};

const checkSeq = (seq) => {
  if (!Number.isSafeInteger(seq) || seq < 1) {
    throw new TypeError('Invalid entry position');
  }
};

const missingEntry = (seq) =>
  codedError('ENOTFOUND', `Entry ${seq} is not in the log`);

const entryContext = (list, seq, version) => ({
  domain: ENTRY_KEY_DOMAIN,
  entity: list.entity,
  scope: list.scope,
  seq,
  version,
});

const headView = (head, genesis) =>
  head === null
    ? { seq: 0, hash: genesis, period: 0 }
    : { seq: head.seq, hash: head.hash, period: head.period };

const isSameHead = (a, b) => a.seq === b.seq && a.hash === b.hash;

const movedOn = (list) =>
  codedError('EPRIOR', `Entry log ${list.entity} ${list.scope} moved on`);

const entryProofLink = (entry) => ({
  seq: entry.seq,
  period: entry.period,
  prev: entry.prev,
  skip: entry.skip,
  digest: entry.digest,
  hash: entry.hash,
  operation: entry.operation,
});

const entryView = (entry, salt, content, erased) => ({
  ...entryProofLink(entry),
  salt,
  content,
  erased,
});

// Identity and folder of the list of an entity in a scope that a node
// orders: the node of the periods, '' without them
const entryList = (entity, scope, node = '') => {
  if (typeof scope !== 'string' || !isJson(scope)) {
    throw new TypeError('Invalid log scope');
  }
  if (typeof node !== 'string' || !isJson(node)) {
    throw new TypeError('Invalid log node');
  }
  const slot = slotOf(ENTRY_LIST_DOMAIN, [entity.name, scope, node]);
  const folder = listFolder(slot);
  const { encrypt } = entity;
  const isLedger = entity.isLedger === true;
  return { entity: entity.name, scope, node, encrypt, isLedger, folder };
};

// The writes of synchronized records in one scope, as `{ id, revision }`
// under the sequence of the write, kept by a storage with period hashes
const CHANGE_ENTITY = Object.freeze({ name: 'changes', encrypt: '' });

const changeList = (scope, node) => entryList(CHANGE_ENTITY, scope, node);

// Application events of `storage.audit()`, by scope
const AUDIT_ENTITY = Object.freeze({ name: 'audit', encrypt: '' });

const auditList = (scope, node) => entryList(AUDIT_ENTITY, scope, node);

// The calls of a contract, scoped by its hash: each the result digest and
// the revisions it read, or the status of a failure
const INVOCATION_ENTITY = Object.freeze({ name: 'invocations', encrypt: '' });

const invocationList = (contract, node) =>
  entryList(INVOCATION_ENTITY, contract, node);

// Lists only the storage writes, with their names in a refusal
const SYSTEM_LISTS = new Map([
  [CHANGE_ENTITY.name, 'change lists'],
  [AUDIT_ENTITY.name, 'audit lists'],
  [INVOCATION_ENTITY.name, 'invocation lists'],
]);

// A grant selects a list by entity and scope. A list has no record for
// the grant's `filter` or `validate`, so a grant with either is refused
// rather than taken without them. Its signal ends the call, and `check`
// asks it again in the record lock before a write
const listGrant = (right, list, options) => {
  const { access, signal } = options;
  if (access === undefined) return { signal, check: () => {} };
  if (access.hasReadFilter || access.hasValidator) {
    const message = 'Entry lists take no grant with filter or validate';
    throw codedError('EACCESS', message);
  }
  const resource = { entity: list.entity, scope: list.scope, id: '' };
  const check = () => access.assert(right, resource);
  check();
  return { signal: combinedSignal(signal, access.signal), check };
};

// The position and hash that name an entry, null without one
const entryReference = (entry) =>
  entry === null ? null : { seq: entry.seq, hash: entry.hash };

const kindError = (list, kind) =>
  codedError('EINVALID', `Entry log ${list.entity} ${list.scope} is ${kind}`);

const sealEntry = async (keys, list, seq, plain) => {
  const key = await loadRecordKey(keys, list.encrypt);
  const { version } = key;
  const context = entryContext(list, seq, version);
  const seal = (named) => sealText(named.secretKey, plain, context);
  const frame = await keys.use(key, seal);
  return { version, frame };
};

const unsealEntry = async (keys, list, entry) => {
  const { version, frame } = entry.body;
  const isSealed = Number.isSafeInteger(version) && version > 0;
  if (!isSealed || typeof frame !== 'string') {
    throw corruptedLog(list, `entry ${entry.seq} body`);
  }
  const key = await loadRecordKey(keys, list.encrypt, version);
  const context = entryContext(list, entry.seq, version);
  const open = (named) => openText(named.secretKey, frame, context);
  try {
    return await keys.use(key, open);
  } catch (cause) {
    if (cause?.code === 'ELOCKED' || cause?.code === 'EKEY') throw cause;
    throw corruptedLog(list, `entry ${entry.seq} encryption tag`);
  }
};

// The view of a stored entry, its body opened with the list's key
const openEntry = async (keys, list, entry) => {
  if (isErased(entry)) return entryView(entry, '', null, true);
  const plain = list.encrypt
    ? await unsealEntry(keys, list, entry)
    : entry.body;
  const isPlain =
    hasExactKeys(plain, ['salt', 'content']) &&
    typeof plain.salt === 'string' &&
    SALT.test(plain.salt) &&
    isJson(plain.content);
  if (!isPlain) throw corruptedLog(list, `entry ${entry.seq} body`);
  return entryView(entry, plain.salt, plain.content, false);
};

// Every entry the caller reads is checked by its own hash and content,
// and by the link of the entry after it
const checkedViews = async (list, views, hash) => {
  const { entity, scope, node } = list;
  const result = await verifyEntries(views, { hash, entity, scope, node });
  if (!result.valid) {
    throw corruptedLog(list, `entry ${result.seq}: ${result.reason}`);
  }
  return views;
};

// The blocks of a path read side by side, one entry of each: the other
// entries come from the blocks these reads keep. A failed read is left to
// the walk in path order, which meets it again
const pathViews = async (seqs, viewAt) => {
  const views = new Map();
  const blocks = new Set();
  const reads = [];
  for (let i = 0; i < seqs.length; i++) {
    const seq = seqs[i];
    const block = blockOf(seq);
    if (blocks.has(block)) continue;
    blocks.add(block);
    const read = async () => views.set(seq, await viewAt(seq));
    reads.push(() => read().catch(() => {}));
  }
  await runAll(reads);
  return views;
};

const pathOptions = ({ from, to, hash, links = false }) => {
  if (from !== undefined) checkSeq(from);
  if (to !== undefined) checkSeq(to);
  if (from !== undefined && !isDigest(hash)) {
    throw new TypeError('A path from an entry needs its trusted hash');
  }
  if (typeof links !== 'boolean') throw new TypeError('Invalid links option');
  return { from, to, hash, links };
};

// The skip path from `from` (the head by default) down to `to` (1 by
// default) of an own list or a copy, against the head's hash or the given
// one. `viewAt(seq)` opens the entry of a position; a damaged one makes
// the path invalid at that position
const verifyPath = async (list, head, options, viewAt) => {
  const last = head?.seq ?? 0;
  const from = options.from ?? last;
  const to = options.to ?? 1;
  if (from === 0) return { valid: true, entries: [], seq: 0, reason: '' };
  if (from > last) throw missingEntry(from);
  if (to > from) throw new RangeError('Invalid entry path');
  const hash = options.from === undefined ? head.hash : options.hash;
  const seqs = entryPath(from, to);
  const known = await pathViews(seqs, viewAt);
  const views = [];
  for (const seq of seqs) {
    try {
      const view = known.get(seq) ?? viewAt(seq);
      views.push(await view);
    } catch (error) {
      if (error?.code !== 'ECORRUPT') throw error;
      return { valid: false, entries: [], seq, reason: error.message };
    }
  }
  const { entity, scope, node } = list;
  const result = await verifyEntries(views, { hash, entity, scope, node });
  return { ...result, entries: result.valid ? views : [] };
};

// The folders of every list, own or copied
const listFolders = async (files) => {
  const folders = [];
  for (const { name } of await files.measure(ENTRIES_FOLDER)) {
    const group = `${ENTRIES_FOLDER}/${name}`;
    const lists = await files.measure(group);
    for (const list of lists) folders.push(`${group}/${list.name}`);
  }
  return folders;
};

const isBlockName = (name) => BLOCK_NAME.test(name);

// The contents of entries as a head or a block of `list` stores them.
// Links and erased entries have none
const storedContents = async (keys, list, entries) => {
  if (!Array.isArray(entries)) throw corruptedLog(list, 'entries');
  const contents = [];
  for (const entry of entries) {
    if (isEntryProofLink(entry)) continue;
    if (!isStoredEntry(entry)) throw corruptedLog(list, 'entry');
    const { content } = await openEntry(keys, list, entry);
    contents.push(content);
  }
  return contents;
};

// Entry lists of one storage: files, links and encryption. Callers hold
// the storage's records lock: shared for reads, exclusive for writes
class EntryFiles {
  #files = null;
  #keys = null;
  #now = null;
  #periods = null;
  #added = null;
  // The newest period any entry was accepted in: periods never go back
  #floor = -1;

  // `periods` gives the period of new entries, is told of each list that
  // enters a period, and may hold an erasure until its period is closed.
  // `added` is told of each content before it is written
  constructor(files, keys, now, periods = null, added = () => {}) {
    this.#files = files;
    this.#keys = keys;
    this.#now = now;
    this.#periods = periods;
    this.#added = added;
  }

  #indexOf(list, salt) {
    return new OperationIndex(this.#files, list, salt);
  }

  async #head(list) {
    const files = this.#files;
    const head = await readJsonState(files, list.folder, ENTRY_HEAD);
    if (head === undefined) return this.#noHead(list);
    if (head?.copy === true) throw kindError(list, 'a copy');
    if (isEmptyHead(head, list)) return null;
    if (!isHead(head, list)) throw corruptedLog(list, 'head');
    return head;
  }

  // A list without a head is empty while it has no block: a block without
  // a head is history whose head was lost, which an append would write
  // over. A first append writes an empty head before any block, so a
  // crash in it never leaves a block without a head
  async #noHead(list) {
    const block = await this.#files.read(list.folder, blockName(0));
    if (block !== undefined) throw corruptedLog(list, 'head is missing');
    return null;
  }

  async #block(list, block, blocks) {
    const known = blocks.get(block);
    if (known) return known;
    const name = blockName(block);
    const stored = await readJsonState(this.#files, list.folder, name);
    if (!isBlock(stored, list, block)) {
      throw corruptedLog(list, `block ${block}`);
    }
    blocks.set(block, stored.entries);
    return stored.entries;
  }

  // A stored entry of a committed position; `blocks` keeps the blocks one
  // call reads
  async #entryAt(list, head, seq, blocks) {
    const sealed = head.seq - head.tail.length;
    if (seq > sealed) return head.tail[seq - sealed - 1];
    const block = blockOf(seq);
    const entries = await this.#block(list, block, blocks);
    return entries[seq - block * BLOCK_ENTRIES - 1];
  }

  #seal(list, seq, plain) {
    return sealEntry(this.#keys, list, seq, plain);
  }

  #view(list, entry) {
    return openEntry(this.#keys, list, entry);
  }

  // The operation index names a position; only an entry there with the
  // same operation counts. The index counts one operation per entry
  async #lookup(list, head, operation, blocks, reads = null) {
    if (head === null) return null;
    const repairs = reads?.repairs ?? null;
    const rebuild = (bucket, buckets) =>
      this.#rebuild(list, head, bucket, buckets, repairs);
    const index = this.#indexOf(list, head.salt);
    const loaded = reads?.loaded ?? null;
    const seq = await index.lookup(head.seq, operation, rebuild, loaded);
    if (seq === 0 || seq > head.seq) return null;
    const entry = await this.#entryAt(list, head, seq, blocks);
    return entry.operation === operation ? entry : null;
  }

  // A missing or damaged bucket of the operation index, read again from
  // the whole list; `repairs` keeps it to be written by the next append
  async #rebuild(list, head, bucket, buckets, repairs) {
    const known = repairs?.get(bucket);
    if (known) return known;
    const found = new Map();
    let blocks = new Map();
    for (let seq = 1; seq <= head.seq; seq++) {
      if (seq % BLOCK_ENTRIES === 1) blocks = new Map();
      const entry = await this.#entryAt(list, head, seq, blocks);
      const at = operationBucket(head.salt, entry.operation, buckets);
      if (at !== bucket) continue;
      found.set(entry.operation, seq);
    }
    repairs?.set(bucket, found);
    return found;
  }

  async #acceptedPeriod(head) {
    if (this.#floor < 0) {
      const files = this.#files;
      const folder = ENTRY_STATE_FOLDER;
      const stored = await readJsonState(files, folder, ENTRY_PERIOD);
      const floor = stored === undefined ? 0 : stored?.period;
      if (!isNatural(floor)) {
        throw codedError('ECORRUPT', 'Invalid accepted period');
      }
      this.#floor = floor;
    }
    const periods = this.#periods;
    const now = periods ? periods.period() : entryPeriod(this.#now());
    return Math.max(now, this.#floor, head?.period ?? 0);
  }

  async #hashAt(list, head, seq, created, blocks) {
    const stored = head?.seq ?? 0;
    if (seq > stored) return created[seq - stored - 1].hash;
    return (await this.#entryAt(list, head, seq, blocks)).hash;
  }

  async #create(list, head, items, period) {
    const created = [];
    const plains = [];
    const blocks = new Map();
    const genesis = await entryGenesis(list);
    let seq = head?.seq ?? 0;
    let prev = head?.hash ?? genesis;
    for (const item of items) {
      seq++;
      this.#added(item.content);
      const plain = { salt: createSalt(), content: item.content };
      const digestValue = await contentDigest(plain.salt, plain.content);
      const body = list.encrypt ? await this.#seal(list, seq, plain) : plain;
      const position = skipOf(seq);
      const skip =
        position === 0
          ? genesis
          : await this.#hashAt(list, head, position, created, blocks);
      const entry = {
        seq,
        period,
        prev,
        skip,
        digest: digestValue,
        hash: '',
        operation: item.operation,
        body,
      };
      entry.hash = await entryHash(entry);
      created.push(entry);
      plains.push(plain);
      prev = entry.hash;
    }
    return { created, plains };
  }

  // The head after `created` and the files that go before it: completed
  // blocks, the buckets of the operation index and the marker of a list
  // that enters a period. A file past the head is never read and is
  // written again later
  async #plan(list, head, created, period, reads) {
    const files = this.#files;
    const open = (head?.tail ?? []).concat(created);
    const last = created.at(-1);
    const first = last.seq - open.length + 1;
    const sealedCount = open.length - (last.seq % BLOCK_ENTRIES);
    const { entity, scope } = list;
    const salt = head?.salt ?? createSalt();
    const next = {
      entity,
      scope,
      seq: last.seq,
      hash: last.hash,
      period,
      tail: open.slice(sealedCount),
      salt,
    };
    const { repairs, loaded } = reads;
    const rebuild = (bucket, buckets) =>
      this.#rebuild(list, head, bucket, buckets, repairs);
    const count = head?.seq ?? 0;
    const index = this.#indexOf(list, salt);
    const writes = await index.plan(
      count,
      last.seq,
      created,
      rebuild,
      repairs,
      loaded,
    );
    const tasks = index.tasks(writes);
    for (let i = 0; i < sealedCount; i += BLOCK_ENTRIES) {
      const block = blockOf(first + i);
      const entries = open.slice(i, i + BLOCK_ENTRIES);
      const stored = { entity, scope, block, entries };
      const name = blockName(block);
      tasks.push(() => writeJsonState(files, list.folder, name, stored));
    }
    const periods = this.#periods;
    if (periods && head?.period !== period) {
      tasks.push(async () => periods.changed(list, period));
    }
    // A first append that seals blocks writes an empty head before them
    const isFirst = head === null && sealedCount > 0;
    const empty = isFirst ? { entity, scope, seq: 0 } : null;
    return { list, next, tasks, empty };
  }

  // The empty heads of first appends go first, then the files before the
  // heads of every list and the period floor together, then the heads
  // together. A list whose files fail keeps its head and gets its error;
  // null for a list committed
  async #commitAll(commits) {
    const files = this.#files;
    const failures = commits.map(() => null);
    const write = async () => {
      const firsts = [];
      for (let i = 0; i < commits.length; i++) {
        if (commits[i].empty !== null) firsts.push(i);
      }
      const empties = firsts.map((i) => () => {
        const { list, empty } = commits[i];
        return writeJsonState(files, list.folder, ENTRY_HEAD, empty);
      });
      const started = await runAll(empties.map(caught), MAX_WRITES);
      for (let i = 0; i < started.length; i++) failures[firsts[i]] = started[i];
      const floor = this.#floor;
      let period = floor;
      for (let i = 0; i < commits.length; i++) {
        period = Math.max(period, commits[i].next.period);
      }
      const isRaised = period > floor;
      const tasks = [];
      const owners = [];
      if (isRaised) {
        const value = { period };
        const folder = ENTRY_STATE_FOLDER;
        tasks.push(() => writeJsonState(files, folder, ENTRY_PERIOD, value));
        owners.push(-1);
      }
      for (let i = 0; i < commits.length; i++) {
        if (failures[i] !== null) continue;
        const listTasks = commits[i].tasks;
        for (let j = 0; j < listTasks.length; j++) {
          tasks.push(listTasks[j]);
          owners.push(i);
        }
      }
      const errors = await runAll(tasks.map(caught), MAX_WRITES);
      const lost = isRaised ? errors[0] : null;
      const isFloorLost = lost !== null;
      if (isRaised && !isFloorLost) this.#floor = period;
      for (let i = 0; i < errors.length; i++) {
        const owner = owners[i];
        if (owner >= 0 && errors[i] !== null) failures[owner] ??= errors[i];
      }
      const heads = [];
      const writers = [];
      for (let i = 0; i < commits.length; i++) {
        const { list, next } = commits[i];
        if (failures[i] !== null) continue;
        if (isFloorLost && next.period > floor) {
          failures[i] = lost;
          continue;
        }
        heads.push(() => writeJsonState(files, list.folder, ENTRY_HEAD, next));
        writers.push(i);
      }
      const written = await runAll(heads.map(caught), MAX_WRITES);
      for (let i = 0; i < written.length; i++) {
        if (written[i] !== null) failures[writers[i]] = written[i];
      }
    };
    await files.protect(write);
    return failures;
  }

  // Before validation and again in the lock. A retry of a stored batch
  // needs neither validation nor a matching head.
  async priorView(list, items, expected) {
    const head = await this.#head(list);
    const isStored = await this.#storedBatch(list, head, items);
    if (isStored) return null;
    const view = headView(head, await entryGenesis(list));
    if (!isSameHead(expected, view)) throw movedOn(list);
    return view;
  }

  // Whether the list holds every operation of a batch, which then gives
  // its stored entries; `ECONFLICT` when it holds only some
  async #storedBatch(list, head, items) {
    const blocks = new Map();
    let count = 0;
    for (let i = 0; i < items.length; i++) {
      const { operation } = items[i];
      const stored = await this.#lookup(list, head, operation, blocks);
      if (stored !== null) count++;
    }
    if (count === 0 || count === items.length) return count > 0;
    const message = `Entry log ${list.entity} ${list.scope} holds a part`;
    throw codedError('ECONFLICT', `${message} of the batch`);
  }

  async appendChecked(list, items, expected) {
    await this.priorView(list, items, expected);
    const parts = [{ list, batches: [items] }];
    const [outcome] = await this.appendLists(parts);
    if (outcome.error !== null) throw outcome.error;
    return outcome.results[0];
  }

  // Calls to several lists in one commit. Each list gets the results of
  // its calls, or the error that failed them all and left it as it was.
  // The calls of one list come in their order, each with the result it
  // would have alone: its entries, how many it appended and the head
  // after it. An operation the list holds, or one of an earlier call, is
  // not appended again: its stored entry is returned in its place
  async appendLists(parts) {
    const outcomes = [];
    const commits = [];
    const owners = [];
    for (let i = 0; i < parts.length; i++) {
      const { list, batches } = parts[i];
      try {
        const prepared = await this.#prepare(list, batches);
        outcomes.push({ results: prepared.results, error: null });
        if (prepared.commit === null) continue;
        commits.push(prepared.commit);
        owners.push(i);
      } catch (error) {
        outcomes.push({ results: null, error });
      }
    }
    if (commits.length === 0) return outcomes;
    const failures = await this.#commitAll(commits);
    for (let i = 0; i < failures.length; i++) {
      if (failures[i] === null) continue;
      outcomes[owners[i]] = { results: null, error: failures[i] };
    }
    return outcomes;
  }

  // Reads one list, creates its new entries and plans their commit: the
  // results of its calls, and the commit or null when nothing is new
  async #prepare(list, batches) {
    const head = await this.#head(list);
    const blocks = new Map();
    const reads = { repairs: new Map(), loaded: new Map() };
    const known = new Map();
    const fresh = new Map();
    const owners = new Map();
    for (let call = 0; call < batches.length; call++) {
      const items = batches[call];
      for (let i = 0; i < items.length; i++) {
        const item = items[i];
        const { operation } = item;
        if (known.has(operation) || fresh.has(operation)) continue;
        const stored = await this.#lookup(list, head, operation, blocks, reads);
        if (stored) {
          known.set(operation, await this.#view(list, stored));
          continue;
        }
        fresh.set(operation, item);
        owners.set(operation, call);
      }
    }
    const genesis = await entryGenesis(list);
    let last = headView(head, genesis);
    let created = [];
    let commit = null;
    if (fresh.size > 0) {
      const period = await this.#acceptedPeriod(head);
      const pending = [...fresh.values()];
      const made = await this.#create(list, head, pending, period);
      created = made.created;
      commit = await this.#plan(list, head, created, period, reads);
      for (let i = 0; i < created.length; i++) {
        const entry = created[i];
        const { salt, content } = made.plains[i];
        known.set(entry.operation, entryView(entry, salt, content, false));
      }
    }
    const results = [];
    let at = 0;
    for (let call = 0; call < batches.length; call++) {
      const start = at;
      while (
        at < created.length &&
        owners.get(created[at].operation) === call
      ) {
        last = headView(created[at], '');
        at++;
      }
      const entries = batches[call].map((item) => known.get(item.operation));
      results.push({ entries, appended: at - start, head: last });
    }
    return { results, commit };
  }

  async head(list) {
    const head = await this.#head(list);
    const genesis = head ? '' : await entryGenesis(list);
    return headView(head, genesis);
  }

  // Entries in ascending order: the newest page, the page before a
  // position or the page after one, each shorter when its budget is spent.
  // `next` goes on from there in the same direction, null at the end
  async read(list, range) {
    const head = await this.#head(list);
    const genesis = await entryGenesis(list);
    const view = headView(head, genesis);
    const { from, to } = pageWindow(range, view.seq);
    if (from > to) return { entries: [], next: null, head: view };
    const blocks = new Map();
    const takes = pageBudget();
    const isForward = range.after !== undefined;
    const step = isForward ? 1 : -1;
    const views = [];
    for (
      let seq = isForward ? from : to;
      seq >= from && seq <= to;
      seq += step
    ) {
      const entry = await this.#entryAt(list, head, seq, blocks);
      if (!takes(entry)) break;
      views.push(await this.#view(list, entry));
    }
    if (!isForward) views.reverse();
    const top = views.at(-1).seq;
    const anchor =
      top === view.seq
        ? head.hash
        : (await this.#entryAt(list, head, top + 1, blocks)).prev;
    const entries = await checkedViews(list, views, anchor);
    const next = nextPosition(isForward, views[0].seq, top, view.seq);
    return { entries, next, head: view };
  }

  async find(list, operation) {
    const head = await this.#head(list);
    const entry = await this.#lookup(list, head, operation, new Map());
    if (entry === null) return null;
    const views = await checkedViews(list, [await this.#view(list, entry)]);
    return views[0];
  }

  // The body goes; position, period, operation, digests and links stay,
  // so the entries around it still verify. The body keeps `mark`, the
  // later entry that asked for the erasure; with periods the erasure
  // waits under a mark of theirs, and `eraseMarked` makes it
  erase(list, seq, mark) {
    return this.#erase(list, seq, mark, this.#periods !== null);
  }

  eraseMarked(list, seq, mark) {
    return this.#erase(list, seq, mark, false);
  }

  async #erase(list, seq, mark, isHeld) {
    const head = await this.#head(list);
    if (head === null || seq > head.seq) throw missingEntry(seq);
    if (mark > head.seq) throw missingEntry(mark);
    const files = this.#files;
    const sealed = head.seq - head.tail.length;
    if (seq > sealed) {
      const entry = head.tail[seq - sealed - 1];
      if (isErased(entry)) return 'erased';
      if (isHeld) return this.#hold(list, entry, mark);
      entry.body = { mark };
      const write = () => writeJsonState(files, list.folder, ENTRY_HEAD, head);
      await files.protect(write);
      return 'erased';
    }
    const block = blockOf(seq);
    const entries = await this.#block(list, block, new Map());
    const entry = entries[seq - block * BLOCK_ENTRIES - 1];
    if (isErased(entry)) return 'erased';
    if (isHeld) return this.#hold(list, entry, mark);
    entry.body = { mark };
    const { entity, scope } = list;
    const stored = { entity, scope, block, entries };
    const name = blockName(block);
    await files.protect(() => writeJsonState(files, list.folder, name, stored));
    return 'erased';
  }

  async #hold(list, entry, mark) {
    await this.#periods.hold(list, entry, mark);
    return 'marked';
  }

  // Takes back an erasure the periods hold; false when there is none
  async restore(list, seq) {
    const entry = await this.#marked(list, seq);
    return entry === null ? false : this.#periods.release(list, entry);
  }

  // Until when `restore` works, null when there is nothing to restore
  async restoreUntil(list, seq) {
    const entry = await this.#marked(list, seq);
    return entry === null ? null : this.#periods.releaseUntil(list, entry);
  }

  // An entry whose erasure the periods may still hold
  async #marked(list, seq) {
    const head = await this.#head(list);
    if (head === null || seq > head.seq) throw missingEntry(seq);
    const entry = await this.#entryAt(list, head, seq, new Map());
    return isErased(entry) || this.#periods === null ? null : entry;
  }

  // The path from the newest entry, or from `from` with its trusted
  // `hash`, down to `to` through skip links. A damaged file is reported
  // as an invalid entry
  async verify(list, options) {
    const head = await this.#head(list);
    const blocks = new Map();
    const viewAt = async (seq) => {
      const entry = await this.#entryAt(list, head, seq, blocks);
      return options.links ? entryProofLink(entry) : this.#view(list, entry);
    };
    return verifyPath(list, head, options, viewAt);
  }
}

const ledgerKept = () => codedError('EINVALID', 'A ledger keeps its entries');

// Keep the head the author named apart from the view given to validate.
const priorHead = (list, batch, head, validate) => {
  if (head === undefined || head === null) {
    if (list.isLedger) throw new TypeError('A ledger append names its head');
    throw new TypeError('An append with validate needs a head');
  }
  if (batch.length > MAX_CHECKED) {
    throw new RangeError(`Append 1 to ${MAX_CHECKED} entries with a head`);
  }
  const operations = new Set(batch.map((item) => item.operation));
  if (operations.size !== batch.length) {
    throw new TypeError('Repeated entry operation');
  }
  const isHead =
    isPlainObject(head) && isNatural(head.seq) && isDigest(head.hash);
  if (!isHead) throw new TypeError('Invalid entry head');
  if (validate !== undefined && typeof validate !== 'function') {
    throw new TypeError('Invalid entry validation');
  }
  return { seq: head.seq, hash: head.hash };
};

// Calls `validate(entry, head)` for each entry after `after` up to the
// head at the start, in order, with the head before the entry as an
// append calls it. A refusal ends the replay with the error it threw
const replayEntries = async (log, validate, options) => {
  if (typeof validate !== 'function') {
    throw new TypeError('Invalid entry validation');
  }
  const { after = 0, access, signal } = options;
  if (!isNatural(after)) throw new TypeError('Invalid entry position');
  const reading = { access, signal };
  const last = await log.head(reading);
  if (after > last.seq) throw missingEntry(after);
  let head = after === 0 ? null : last;
  if (after > 0 && after < last.seq) {
    const page = await log.read({ ...reading, after: after - 1, limit: 1 });
    const entry = page.entries[0];
    if (entry?.seq !== after) throw missingEntry(after);
    head = { seq: entry.seq, hash: entry.hash, period: entry.period };
  }
  let seq = after;
  while (seq < last.seq) {
    const limit = Math.min(MAX_PAGE, last.seq - seq);
    const page = await log.read({ ...reading, after: seq, limit });
    for (const entry of page.entries) {
      if (entry.seq !== seq + 1) throw missingEntry(seq + 1);
      head ??= { seq: 0, hash: entry.prev, period: 0 };
      try {
        await validate(entry, head);
      } catch (error) {
        return { valid: false, seq: entry.seq, error, head };
      }
      head = { seq: entry.seq, hash: entry.hash, period: entry.period };
      seq++;
    }
    if (page.entries.length === 0) throw missingEntry(seq + 1);
  }
  return { valid: true, seq: 0, error: null, head: head ?? last };
};

// The entries of one log entity in one scope. A grant given as `access`
// selects the log by entity and scope: appends need `write`, erasure
// `delete`, everything else `read`
class EntryLog {
  #run = null;
  #list = null;

  constructor(run, entity, scope, node) {
    this.#run = run;
    this.#list = entryList(entity, scope, node);
  }

  get entity() {
    return this.#list.entity;
  }

  get scope() {
    return this.#list.scope;
  }

  // Only the storage writes its system lists
  #allow(right, options) {
    const system = SYSTEM_LISTS.get(this.#list.entity);
    if (right !== 'read' && system !== undefined) {
      throw codedError('EINVALID', `The storage writes its ${system}`);
    }
    return listGrant(right, this.#list, options);
  }

  #read(options, operation) {
    const { signal } = this.#allow('read', options);
    const isProtected = this.#list.encrypt !== '';
    return this.#run.read(signal, operation, isProtected);
  }

  // The grant is asked again in the record lock, before the write
  #write(right, options, operation) {
    const { signal, check } = this.#allow(right, options);
    const write = (files) => {
      check();
      return operation(files);
    };
    return this.#run.write(signal, write);
  }

  // Validation runs before the record lock, so it may read this list.
  async append(items, options = {}) {
    const batch = appendItems(items);
    const grant = this.#allow('write', options);
    const list = this.#list;
    const { head, validate } = options;
    const { signal, check } = grant;
    const isChecked =
      head !== undefined || validate !== undefined || list.isLedger;
    if (!isChecked) {
      return appendTogether(this.#run, list, batch, signal, check);
    }
    const expected = priorHead(list, batch, head, validate);
    if (validate !== undefined) {
      const look = (files) => files.priorView(list, batch, expected);
      const view = await this.#run.read(signal, look, list.encrypt !== '');
      if (view !== null) {
        const value = Array.isArray(items) ? batch : batch[0];
        await validate(copyJson(value), view);
      }
    }
    const append = (files) => files.appendChecked(list, batch, expected);
    return this.#write('write', options, append);
  }

  async replay(validate, options = {}) {
    return replayEntries(this, validate, options);
  }

  async head(options = {}) {
    const list = this.#list;
    return this.#read(options, (files) => files.head(list));
  }

  async read(options = {}) {
    const range = pageRange(options);
    const list = this.#list;
    return this.#read(options, (files) => files.read(list, range));
  }

  async find(operation, options = {}) {
    if (!isRecordId(operation)) throw new TypeError('Invalid entry operation');
    const list = this.#list;
    return this.#read(options, (files) => files.find(list, operation));
  }

  // `mark` is the position of the later entry that asks for the erasure
  async erase(seq, options = {}) {
    const { mark } = options;
    checkSeq(seq);
    checkSeq(mark);
    if (mark <= seq) throw new RangeError('A mark is a later entry');
    const list = this.#list;
    if (list.isLedger) throw ledgerKept();
    const erase = (files) => files.erase(list, seq, mark);
    return this.#write('delete', options, erase);
  }

  async restore(seq, options = {}) {
    checkSeq(seq);
    const list = this.#list;
    const restore = (files) => files.restore(list, seq);
    return this.#write('delete', options, restore);
  }

  async restoreUntil(seq, options = {}) {
    checkSeq(seq);
    const list = this.#list;
    return this.#read(options, (files) => files.restoreUntil(list, seq));
  }

  // A proof of the entry in the newest closed period, or by the record
  // `options.record` that pinned the list
  async prove(seq, options = {}) {
    checkSeq(seq);
    const { record } = options;
    if (record !== undefined) checkSeq(record);
    const { signal } = this.#allow('read', options);
    return this.#run.prove(signal, this.#list, seq, record);
  }

  // The record that closes the open period keeps a proof of the list, for
  // a check by the period that decides an entry. Returns the period
  async pin(options = {}) {
    const { signal, check } = this.#allow('write', options);
    return this.#run.pin(signal, this.#list, check);
  }

  async verify(options = {}) {
    const settings = pathOptions(options);
    const list = this.#list;
    return this.#read(options, (files) => files.verify(list, settings));
  }
}

module.exports = {
  ENTRIES_FOLDER,
  ENTRY_HEAD,
  PERIOD_MS,
  BLOCK_ENTRIES,
  skipOf,
  entryPath,
  listFolder,
  blockOf,
  blockName,
  createSalt,
  entryGenesis,
  entryHash,
  corruptedLog,
  isStoredEntry,
  isErased,
  isEntryProofLink,
  isEntryView,
  isListFile,
  isHead,
  isEmptyHead,
  isBlock,
  linkTo,
  entryProblem,
  verifyEntries,
  otherRoute,
  pageRange,
  pageWindow,
  pageBudget,
  nextPosition,
  checkSeq,
  checkContentSize,
  pathOptions,
  verifyPath,
  missingEntry,
  headView,
  entryProofLink,
  entryView,
  entryList,
  CHANGE_ENTITY,
  changeList,
  AUDIT_ENTITY,
  auditList,
  INVOCATION_ENTITY,
  invocationList,
  entryReference,
  appendItems,
  ledgerKept,
  listGrant,
  replayEntries,
  kindError,
  sealEntry,
  openEntry,
  listFolders,
  isBlockName,
  storedContents,
  EntryFiles,
  EntryLog,
};
