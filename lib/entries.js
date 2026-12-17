'use strict';

const { codedError, canonical, copyJson, digest } = require('./format.js');
const { canonicalBytes } = require('./format.js');
const { hasExactKeys, isDigest, isJson, isNatural } = require('./format.js');
const { isPlainObject, isRecordId, toHex } = require('./format.js');
const { runAll } = require('./format.js');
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
// Canonical content of one entry. The head keeps the up to 15 newest
// entries, so each append writes them again until their block is sealed
const MAX_CONTENT_BYTES = 512 * 1024;
// Entries hashed side by side: a WebCrypto digest is a round trip to the
// thread pool, so one after another a path of 40 waits for 80 of them
const HASHES_AT_ONCE = 16;
const SALT_BYTES = 16;
const SALT = /^[0-9a-f]{32}$/;
const STORED_ENTRY = [
  'seq',
  'period',
  'prev',
  'skip',
  'digest',
  'hash',
  'operation',
  'body',
];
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

// The value of entry 0: the start of the list, bound to its identity
const entryGenesis = (entity, scope) =>
  digest(ENTRY_GENESIS_DOMAIN, [entity, scope]);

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

// An erased body keeps only `mark`: the later entry that asked for it
const isErased = (entry) =>
  entry.body === null || hasExactKeys(entry.body, ['mark']);

const isEntryView = (entry) => {
  if (!isPlainObject(entry) || !isEntryLinks(entry)) return false;
  if (entry.erased === true) return true;
  return entry.erased === false && SALT.test(entry.salt);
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

const entryProblem = async (entry, genesis) => {
  const hash = await entryHash(entry);
  if (hash !== entry.hash) return 'Entry hash mismatch';
  if (!entry.erased) {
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
// `hash` when it is given; `entity` and `scope` check the list's start
const verifyEntries = async (entries, options = {}) => {
  const isList = Array.isArray(entries) && entries.every(isEntryView);
  if (!isList) return invalidEntry(0, 'Invalid entries');
  const newest = entries.toSorted((a, b) => b.seq - a.seq);
  const { hash, entity, scope } = options;
  const hasList = entity !== undefined && scope !== undefined;
  const genesis = hasList ? await entryGenesis(entity, scope) : '';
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
    const waiting = parked.calls.filter(isWaiting);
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
      const calls = part.calls.filter(isWaiting);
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
    for (const part of group.lists.values()) failCalls(part.calls, error);
  });
};

// Joins the open group, or opens one that starts at once when the lock is
// free: calls that queue meanwhile form the next group. A group holds up
// to MAX_GROUP_LISTS lists and MAX_APPEND new entries a list
const appendTogether = (run, list, batch, signal) =>
  new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const call = {
      batch,
      signal,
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

const entryView = (entry, salt, content, erased) => ({
  seq: entry.seq,
  period: entry.period,
  prev: entry.prev,
  skip: entry.skip,
  digest: entry.digest,
  hash: entry.hash,
  operation: entry.operation,
  salt,
  content,
  erased,
});

// Identity and folder of the list of an entity in a scope
const entryList = (entity, scope) => {
  if (typeof scope !== 'string' || !isJson(scope)) {
    throw new TypeError('Invalid log scope');
  }
  const slot = slotOf(ENTRY_LIST_DOMAIN, [entity.name, scope]);
  const folder = listFolder(slot);
  return { entity: entity.name, scope, encrypt: entity.encrypt, folder };
};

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
  const { entity, scope } = list;
  const result = await verifyEntries(views, { hash, entity, scope });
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
  const { entity, scope } = list;
  const result = await verifyEntries(views, { hash, entity, scope });
  return { ...result, entries: result.valid ? views : [] };
};

// Entry lists of one storage: files, links and encryption. Callers hold
// the storage's records lock: shared for reads, exclusive for writes
class EntryFiles {
  #files = null;
  #keys = null;
  #now = null;
  #periods = null;
  // The newest period any entry was accepted in: periods never go back
  #floor = -1;

  // `periods` gives the period of new entries, is told of each list that
  // enters a period, and may hold an erasure until its period is closed
  constructor(files, keys, now, periods = null) {
    this.#files = files;
    this.#keys = keys;
    this.#now = now;
    this.#periods = periods;
  }

  #indexOf(list, salt) {
    return new OperationIndex(this.#files, list, salt);
  }

  async #head(list) {
    const files = this.#files;
    const head = await readJsonState(files, list.folder, ENTRY_HEAD);
    if (head === undefined) return null;
    if (head?.copy === true) throw kindError(list, 'a copy');
    if (!isHead(head, list)) throw corruptedLog(list, 'head');
    return head;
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
    const genesis = await entryGenesis(list.entity, list.scope);
    let seq = head?.seq ?? 0;
    let prev = head?.hash ?? genesis;
    for (const item of items) {
      seq++;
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
    return { list, next, tasks };
  }

  // The files before the heads of every list and the period floor go
  // together, then the heads together. A list whose files fail keeps its
  // head and gets its error; null for a list committed
  async #commitAll(commits) {
    const files = this.#files;
    const failures = commits.map(() => null);
    const write = async () => {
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
    const genesis = await entryGenesis(list.entity, list.scope);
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
    const genesis = head ? '' : await entryGenesis(list.entity, list.scope);
    return headView(head, genesis);
  }

  // Entries in ascending order: the newest page, the page before a
  // position or the page after one
  async read(list, range) {
    const head = await this.#head(list);
    const genesis = await entryGenesis(list.entity, list.scope);
    const view = headView(head, genesis);
    const { from, to } = pageWindow(range, view.seq);
    if (from > to) return { entries: [], head: view };
    const blocks = new Map();
    const views = [];
    for (let seq = from; seq <= to; seq++) {
      const entry = await this.#entryAt(list, head, seq, blocks);
      views.push(await this.#view(list, entry));
    }
    const anchor =
      to === view.seq
        ? head.hash
        : (await this.#entryAt(list, head, to + 1, blocks)).prev;
    const entries = await checkedViews(list, views, anchor);
    return { entries, head: view };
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
  // later entry that asked for the erasure; the periods may hold the
  // erasure until the period of the entry is closed
  async erase(list, seq, mark) {
    const head = await this.#head(list);
    if (head === null || seq > head.seq) throw missingEntry(seq);
    if (mark > head.seq) throw missingEntry(mark);
    const files = this.#files;
    const sealed = head.seq - head.tail.length;
    if (seq > sealed) {
      const entry = head.tail[seq - sealed - 1];
      if (isErased(entry)) return 'erased';
      if (await this.#periods?.hold(list, entry, mark)) return 'marked';
      entry.body = { mark };
      const write = () => writeJsonState(files, list.folder, ENTRY_HEAD, head);
      await files.protect(write);
      return 'erased';
    }
    const block = blockOf(seq);
    const entries = await this.#block(list, block, new Map());
    const entry = entries[seq - block * BLOCK_ENTRIES - 1];
    if (isErased(entry)) return 'erased';
    if (await this.#periods?.hold(list, entry, mark)) return 'marked';
    entry.body = { mark };
    const { entity, scope } = list;
    const stored = { entity, scope, block, entries };
    const name = blockName(block);
    await files.protect(() => writeJsonState(files, list.folder, name, stored));
    return 'erased';
  }

  // Takes back an erasure the periods hold; false when there is none
  async restore(list, seq) {
    const head = await this.#head(list);
    if (head === null || seq > head.seq) throw missingEntry(seq);
    const entry = await this.#entryAt(list, head, seq, new Map());
    if (isErased(entry) || this.#periods === null) return false;
    return this.#periods.release(list, entry);
  }

  // The path from the newest entry, or from `from` with its trusted
  // `hash`, down to `to` through skip links. A damaged file is reported
  // as an invalid entry
  async verify(list, options) {
    const head = await this.#head(list);
    const blocks = new Map();
    const viewAt = async (seq) => {
      const entry = await this.#entryAt(list, head, seq, blocks);
      return this.#view(list, entry);
    };
    return verifyPath(list, head, options, viewAt);
  }
}

// The entries of one log entity in one scope. A grant given as `access`
// selects the log by entity and scope: appends need `write`, erasure
// `delete`, everything else `read`
class EntryLog {
  #run = null;
  #list = null;

  constructor(run, entity, scope) {
    this.#run = run;
    this.#list = entryList(entity, scope);
  }

  get entity() {
    return this.#list.entity;
  }

  get scope() {
    return this.#list.scope;
  }

  #allow(right, access) {
    if (access === undefined) return;
    const { entity, scope } = this.#list;
    access.assert(right, { entity, scope, id: '' });
  }

  #read(options, operation) {
    this.#allow('read', options.access);
    const isProtected = this.#list.encrypt !== '';
    return this.#run.read(options.signal, operation, isProtected);
  }

  async append(items, options = {}) {
    const batch = appendItems(items);
    this.#allow('write', options.access);
    const list = this.#list;
    return appendTogether(this.#run, list, batch, options.signal);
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
    this.#allow('delete', options.access);
    const list = this.#list;
    const erase = (files) => files.erase(list, seq, mark);
    return this.#run.write(options.signal, erase);
  }

  async restore(seq, options = {}) {
    checkSeq(seq);
    this.#allow('delete', options.access);
    const list = this.#list;
    const restore = (files) => files.restore(list, seq);
    return this.#run.write(options.signal, restore);
  }

  // A proof of the entry in the newest closed period
  async prove(seq, options = {}) {
    checkSeq(seq);
    this.#allow('read', options.access);
    return this.#run.prove(options.signal, this.#list, seq);
  }

  async verify(options = {}) {
    const { from, to, hash } = options;
    if (from !== undefined) checkSeq(from);
    if (to !== undefined) checkSeq(to);
    if (from !== undefined && !isDigest(hash)) {
      throw new TypeError('A path from an entry needs its trusted hash');
    }
    const list = this.#list;
    const settings = { from, to, hash };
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
  entryPeriod,
  listFolder,
  blockOf,
  blockName,
  createSalt,
  entryGenesis,
  entryHash,
  corruptedLog,
  isStoredEntry,
  isErased,
  isEntryView,
  isListFile,
  isHead,
  isBlock,
  linkTo,
  entryProblem,
  verifyEntries,
  pageRange,
  pageWindow,
  checkSeq,
  checkContentSize,
  verifyPath,
  missingEntry,
  headView,
  entryView,
  entryList,
  kindError,
  sealEntry,
  openEntry,
  EntryFiles,
  EntryLog,
};
