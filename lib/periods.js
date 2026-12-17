'use strict';

const { codedError, digest, hasExactKeys, HEX } = require('./format.js');
const { isDigest, isJson, isNatural, isPlainObject } = require('./format.js');
const { isRecordId, isSegment, trimOldest } = require('./format.js');
const { createUuid, runAll } = require('./format.js');
const { readJsonState, writeJsonState } = require('./fsi-common.js');
const { isFilesGone } = require('./fsi-common.js');
const entries = require('./entries.js');
const { ENTRIES_FOLDER, ENTRY_HEAD, BLOCK_ENTRIES, blockOf } = entries;
const { blockName, listFolder, entryList, entryGenesis } = entries;
const { isHead, isBlock, isErased, entryHash, linkTo, skipOf } = entries;
const { entryPath, missingEntry, verifyEntries } = entries;
const { verify } = require('./crypto.js');
const { isLockError, isKeyVersion, keySigner } = require('./keys.js');
const merkle = require('./merkle.js');
const { MERKLE_EMPTY, leafHash, nodeHash, splitOf, merkleRoot } = merkle;
const { inclusionProof, verifyInclusion } = require('./merkle.js');

const PERIODS_FOLDER = 'periods';
const PERIOD_STATE = 'state.json';
const PERIOD_RECORDS = 'periods/records';
const PERIOD_CHILDREN = 'periods/children';
const PERIOD_CHANGES = 'periods/changed';
const PERIOD_MARKS = 'periods/marks';
const PERIOD_TREE = 'periods/tree';
const PERIOD_CHECK_TREE = 'periods/check';
const PERIOD_CHECK = 'check.json';
const PERIOD_DOMAIN = 'gs:period:1';
// Erasure waits until the period of this level that holds the entry is
// closed, or of the nearest level the node produces
const PERIOD_ERASE_LEVEL = 'hour';
// A clock that moves forward by more than a day from the time the node
// trusts holds the periods until an administrator confirms it
const CLOCK_GAP_MS = 86400000;
const PERIOD_DAY_MS = 86400000;
const PERIOD_TIMER_SLACK_MS = 1000;
const PERIOD_TIMER_MAX_MS = 3600000;
// Levels nest: each is made from the records of the one before it. `ms`
// levels are aligned to the Unix epoch, `months` levels to UTC months from
// year 0. A record names its level, so adding a level below or above keeps
// every record valid
const PERIOD_TABLE = Object.freeze([
  Object.freeze({ name: '5m', ms: 300000, months: 0 }),
  Object.freeze({ name: 'hour', ms: 3600000, months: 0 }),
  Object.freeze({ name: 'day', ms: 86400000, months: 0 }),
  Object.freeze({ name: 'month', ms: 0, months: 1 }),
  Object.freeze({ name: 'year', ms: 0, months: 12 }),
]);
// A page holds 16 nodes of one stored layer: four binary levels apart
const TREE_FAN = 16;
const TREE_LAYER = 4;
const TREE_CACHE = 64;
const CLOSE_BATCH = 1024;
const LINK_BLOCKS = 8;
const MAX_PROBLEMS = 100;
const RECORD_FIELDS = [
  'node',
  'level',
  'start',
  'previous',
  'root',
  'count',
  'signerVersion',
];
const SIGNED_RECORD = RECORD_FIELDS.concat('signature');
const CHAIN_FIELDS = ['time', 'size', 'tips', 'versions'];
const VERSION_FIELDS = ['level', 'start', 'version'];
const CLOSING_FIELDS = [...CHAIN_FIELDS, 'closing'];
const MARK_FIELDS = ['entity', 'scope', 'seq', 'mark'];
const LINK_FIELDS = [
  'seq',
  'period',
  'operation',
  'prev',
  'skip',
  'digest',
  'hash',
];
const PROOF_FIELDS = ['entity', 'scope', 'entries', 'steps'];
const STEP_FIELDS = ['index', 'path', 'record'];

const damagedPeriods = (what) =>
  codedError('ECORRUPT', `Period hashes: ${what} is damaged`);

const notCovered = (seq) =>
  codedError('ENOTFOUND', `Entry ${seq} is not in a closed period yet`);

const periodsRequired = () =>
  codedError('ECONFLICT', 'The storage keeps period hashes: pass `periods`');

const periodsLate = () =>
  codedError('ECONFLICT', 'Period hashes start before the first entry');

const closeUnfinished = () =>
  codedError('EBUSY', 'A period close is unfinished: proofs wait for it');

const normalLevel = (level) => ({
  name: level?.name,
  ms: level?.ms ?? 0,
  months: level?.months ?? 0,
});

const isLevel = (level) =>
  isSegment(level.name) &&
  isNatural(level.ms) &&
  isNatural(level.months) &&
  level.ms > 0 !== level.months > 0;

// A fixed level nests in months when it divides a day
const nestsIn = (inner, outer) => {
  if (inner.ms > 0 && outer.ms > 0) {
    return outer.ms > inner.ms && outer.ms % inner.ms === 0;
  }
  if (inner.ms > 0) return PERIOD_DAY_MS % inner.ms === 0;
  if (outer.ms > 0) return false;
  return outer.months > inner.months && outer.months % inner.months === 0;
};

const periodLevels = (table) => {
  if (!Array.isArray(table) || table.length === 0) {
    throw new TypeError('Invalid period levels');
  }
  const levels = table.map(normalLevel);
  const names = new Set();
  for (let i = 0; i < levels.length; i++) {
    const level = levels[i];
    if (!isLevel(level) || names.has(level.name)) {
      throw new TypeError(`Invalid period level: ${level.name}`);
    }
    names.add(level.name);
    if (i > 0 && !nestsIn(levels[i - 1], level)) {
      throw new RangeError(`Level ${level.name} must hold the one before`);
    }
  }
  return Object.freeze(levels.map(Object.freeze));
};

const levelIndex = (levels, name) => {
  const index = levels.findIndex((level) => level.name === name);
  if (index < 0) throw new TypeError(`Unknown period level: ${name}`);
  return index;
};

const monthIndexOf = (timeMs) => {
  const date = new Date(timeMs);
  return date.getUTCFullYear() * 12 + date.getUTCMonth();
};

const monthStartOf = (index) => Date.UTC(Math.floor(index / 12), index % 12);

// Start of the UTC period of `level` that holds `timeMs`
const periodStart = (level, timeMs) => {
  if (level.ms > 0) return Math.floor(timeMs / level.ms) * level.ms;
  const index = monthIndexOf(timeMs);
  return monthStartOf(index - (index % level.months));
};

const periodEnd = (level, start) => {
  if (level.ms > 0) return start + level.ms;
  return monthStartOf(monthIndexOf(start) + level.months);
};

const recordBody = (record) => ({
  node: record.node,
  level: record.level,
  start: record.start,
  previous: record.previous,
  root: record.root,
  count: record.count,
  signerVersion: record.signerVersion,
});

const isRecordBody = (value) =>
  hasExactKeys(value, RECORD_FIELDS) &&
  isRecordId(value.node) &&
  isSegment(value.level) &&
  isNatural(value.start) &&
  (value.previous === null || isDigest(value.previous)) &&
  isDigest(value.root) &&
  isNatural(value.count) &&
  value.count > 0 &&
  isKeyVersion(value.signerVersion);

const isPeriodRecord = (value) =>
  hasExactKeys(value, SIGNED_RECORD) &&
  typeof value.signature === 'string' &&
  isRecordBody(recordBody(value));

const isRecordValue = (value) => isRecordBody(value) || isPeriodRecord(value);

// The value a record is signed and linked by: everything but the signature
const periodHash = (record) => digest(PERIOD_DOMAIN, recordBody(record));

// Two kinds of leaves: the newest entry of a list, and a whole record
const listLeaf = (slot, hash) => leafHash(`list:${slot}`, hash);

const recordLeaf = (hash) => leafHash('period', hash);

const recordLeaves = async (bodies) => {
  const leaves = [];
  for (let i = 0; i < bodies.length; i++) {
    leaves.push(await recordLeaf(await periodHash(bodies[i])));
  }
  return leaves;
};

// The end of a record's period by the table of levels, -1 for a level the
// table does not have
const recordEnd = (levels, record) => {
  const level = levels.find((item) => item.name === record.level);
  return level === undefined ? -1 : periodEnd(level, record.start);
};

// `publicKey` is a key, or a function of the record and the end of its
// period that finds the key of its `signerVersion`, such as the one
// `verifyKeyHistory` returns: null for a version it does not know, false
// for one replaced before the period ended
const keyOfRecord = async (record, publicKey, end) => {
  const isLookup = typeof publicKey === 'function';
  const key = isLookup ? await publicKey(record, end) : publicKey;
  return key === false ? false : key || null;
};

const isRecordSignedWith = async (record, key) => {
  const hash = await periodHash(record);
  return verify(key, PERIOD_DOMAIN, hash, record.signature);
};

// A record of a level the table does not have is refused
const verifyPeriodRecord = async (record, publicKey, options = {}) => {
  if (!isPeriodRecord(record)) return false;
  const levels = periodLevels(options.levels ?? PERIOD_TABLE);
  const end = recordEnd(levels, record);
  if (end < 0) return false;
  const key = await keyOfRecord(record, publicKey, end);
  return Boolean(key) && isRecordSignedWith(record, key);
};

// A version the lookup does not know is not a conflict: the client asks
// for the newer key history
const signatureProblem = async (record, publicKey, levels) => {
  if (!isPeriodRecord(record)) return 'Bad signature';
  const end = recordEnd(levels, record);
  if (end < 0) return 'Unknown level';
  const key = await keyOfRecord(record, publicKey, end);
  if (key === false) return 'Key version replaced before the period';
  if (key === null) return 'Unknown key version';
  const isSigned = await isRecordSignedWith(record, key);
  return isSigned ? '' : 'Bad signature';
};

const slotOfFolder = (folder) => folder.slice(folder.lastIndexOf('/') + 1);

const listOf = (entity, scope) =>
  entryList({ name: entity, encrypt: '' }, scope);

const linkView = (entry) => ({
  seq: entry.seq,
  period: entry.period,
  operation: entry.operation,
  prev: entry.prev,
  skip: entry.skip,
  digest: entry.digest,
  hash: entry.hash,
});

const isLinkView = (value) =>
  hasExactKeys(value, LINK_FIELDS) &&
  isNatural(value.seq) &&
  value.seq > 0 &&
  isNatural(value.period) &&
  isRecordId(value.operation) &&
  isDigest(value.prev) &&
  isDigest(value.skip) &&
  isDigest(value.digest) &&
  isDigest(value.hash);

const isProofStep = (step) =>
  hasExactKeys(step, STEP_FIELDS) &&
  isNatural(step.index) &&
  Array.isArray(step.path) &&
  step.path.every(isDigest) &&
  isRecordValue(step.record);

const isEntryProof = (proof) =>
  hasExactKeys(proof, PROOF_FIELDS) &&
  typeof proof.entity === 'string' &&
  typeof proof.scope === 'string' &&
  isJson(proof.entity) &&
  isJson(proof.scope) &&
  Array.isArray(proof.entries) &&
  proof.entries.length > 0 &&
  proof.entries.every(isLinkView) &&
  Array.isArray(proof.steps) &&
  proof.steps.length > 0 &&
  proof.steps.every(isProofStep);

const refusedProof = (reason) => ({
  valid: false,
  reason,
  record: null,
  proven: null,
});

// What a proof covers of the entry a caller gives: the whole entry when it
// carries its content, which must make its digest, otherwise only the link
// at its position
const provenPart = async (entry, target) => {
  if (entry === undefined) return { problem: '', proven: 'link' };
  const isSame = entry?.seq === target.seq && entry.hash === target.hash;
  const hash = isSame ? await entryHash(entry) : '';
  if (hash !== target.hash) {
    return { problem: 'Proof of another entry', proven: null };
  }
  if (entry.erased !== false) return { problem: '', proven: 'link' };
  const check = await verifyEntries([entry]);
  if (!check.valid) return { problem: check.reason, proven: null };
  return { problem: '', proven: 'entry' };
};

// Each entry of the path is linked by the one before it, newest first
const pathProblem = async (links) => {
  for (let i = 0; i < links.length; i++) {
    const link = links[i];
    const hash = await entryHash(link);
    if (hash !== link.hash) return 'Entry hash mismatch';
    if (i === 0) continue;
    const newer = links[i - 1];
    if (linkTo(newer, link) !== link.hash) return 'Entry is not linked';
    if (link.period > newer.period) return 'Period goes back';
  }
  return '';
};

const isTrustedTop = async (top, options) => {
  if (options.trusted !== undefined) {
    const trusted = await periodHash(options.trusted);
    const hash = await periodHash(top);
    return trusted === hash;
  }
  if (options.publicKey === undefined) return false;
  const { publicKey, levels } = options;
  return verifyPeriodRecord(top, publicKey, { levels });
};

// A proof from a node, checked without a storage: the skip-link path from
// the newest entry of the list in a period down to the entry, the path of
// that list's leaf to the root of the period's record, then the path of
// each record in the record that merged it. The last record is trusted as
// `trusted`, a record the client keeps, or by a signature of `publicKey`
const verifyEntryProof = async (proof, options = {}) => {
  if (!isEntryProof(proof)) return refusedProof('Invalid proof');
  const { entity, scope, entries: links, steps } = proof;
  const problem = await pathProblem(links);
  if (problem !== '') return refusedProof(problem);
  const { problem: refused, proven } = await provenPart(
    options.entry,
    links.at(-1),
  );
  if (refused !== '') return refusedProof(refused);
  const newest = links[0];
  if (newest.period > steps[0].record.start) {
    return refusedProof('Entry is newer than its period');
  }
  const slot = slotOfFolder(listOf(entity, scope).folder);
  let leaf = await listLeaf(slot, newest.hash);
  for (let i = 0; i < steps.length; i++) {
    const { index, path, record } = steps[i];
    const { root, count: size } = record;
    const isIncluded = await verifyInclusion({ leaf, index, size, path, root });
    if (!isIncluded) return refusedProof('Not included in the period');
    leaf = await recordLeaf(await periodHash(record));
  }
  const top = steps.at(-1).record;
  const isTrusted = await isTrustedTop(top, options);
  if (!isTrusted) return refusedProof('Untrusted period record');
  return { valid: true, reason: '', record: top, proven };
};

const comparison = (status, record, reason) => ({ status, record, reason });

// The bodies a node gives for a merged record: its own records of the
// level below in the record's period, in order, each naming the one before
// it as `previous`, that make the record's root
const isChildrenOf = async (bodies, record, parent, child) => {
  const isList = Array.isArray(bodies) && bodies.every(isRecordBody);
  if (!isList || bodies.length !== record.count) return false;
  const leaves = [];
  let before = null;
  for (let i = 0; i < bodies.length; i++) {
    const body = bodies[i];
    const isInside =
      body.node === record.node &&
      body.level === child.name &&
      periodStart(parent, body.start) === record.start;
    if (!isInside) return false;
    const isNext =
      before === null ||
      (body.start > before.start && body.previous === before.hash);
    if (!isNext) return false;
    const hash = await periodHash(body);
    before = { start: body.start, hash };
    leaves.push(await recordLeaf(hash));
  }
  const root = await merkleRoot(leaves);
  return root === record.root;
};

const coverOf = (levels, received, record, end) =>
  received.find(
    (item) =>
      item.level !== record.level &&
      item.start <= record.start &&
      end <= recordEnd(levels, item),
  );

// Goes down from `cover` through the bodies the node gives, one level at
// a time, to the period of the kept record, which must be there unchanged.
// Null when it is, or when the node keeps no bodies further down
const followMerge = async (levels, children, cover, record, hash) => {
  const end = recordEnd(levels, record);
  const bottom = levels.findIndex((level) => level.name === record.level);
  let depth = levels.findIndex((level) => level.name === cover.level);
  let parent = cover;
  while (depth > bottom) {
    const bodies = await children(parent);
    if (bodies === null) return null;
    const below = levels[depth - 1];
    const isMerged = await isChildrenOf(bodies, parent, levels[depth], below);
    if (!isMerged) {
      return comparison('unverifiable', parent, 'Invalid children');
    }
    depth--;
    const body = bodies.find(
      (item) => item.start <= record.start && end <= recordEnd(levels, item),
    );
    if (body === undefined) {
      return comparison('conflict', record, 'Merged without the record');
    }
    parent = body;
  }
  const merged = await periodHash(parent);
  if (merged === hash) return null;
  return comparison('conflict', record, 'Merged another record');
};

// Records of each level in order of their periods
const recordsByLevel = (records) => {
  const byLevel = Map.groupBy(records, (record) => record?.level);
  for (const group of byLevel.values()) {
    group.sort((a, b) => a.start - b.start);
  }
  return byLevel;
};

// The records a node gives are its own and signed, and a node gives every
// record of a level from the oldest it keeps on: in order of their periods
// each names the one before it as `previous`
const receivedProblem = async (byLevel, node, publicKey, levels) => {
  for (const group of byLevel.values()) {
    for (let i = 0; i < group.length; i++) {
      const record = group[i];
      const problem = await signatureProblem(record, publicKey, levels);
      if (problem !== '') return comparison('unverifiable', record, problem);
      if (record.node !== node) {
        return comparison('unverifiable', record, 'Record of another node');
      }
      const before = i === 0 ? null : await periodHash(group[i - 1]);
      if (i > 0 && record.previous !== before) {
        const reason = 'Not linked to the record before';
        return comparison('unverifiable', record, reason);
      }
    }
  }
  return null;
};

// Records a client kept against those a node gives now: each kept record
// must still be there unchanged, or inside a larger record that merged it.
// `children(record)` asks the node for the bodies a merged record was made
// from; a node keeps them beside its retained records, and a kept record
// whose merge cannot be followed further down is not refused
const comparePeriodRecords = async (kept, received, options = {}) => {
  const isLists = Array.isArray(kept) && Array.isArray(received);
  if (!isLists) throw new TypeError('Invalid period records');
  const levels = periodLevels(options.levels ?? PERIOD_TABLE);
  const { publicKey, children = null } = options;
  const node = kept[0]?.node ?? received[0]?.node;
  const byLevel = recordsByLevel(received);
  const refused = await receivedProblem(byLevel, node, publicKey, levels);
  if (refused !== null) return refused;
  const byPeriod = new Map();
  let newest = -1;
  for (let i = 0; i < received.length; i++) {
    const record = received[i];
    byPeriod.set(`${record.level}:${record.start}`, record);
    newest = Math.max(newest, recordEnd(levels, record));
  }
  let isSame = kept.length === received.length;
  for (let i = 0; i < kept.length; i++) {
    const record = kept[i];
    const hash = await periodHash(record);
    const present = byPeriod.get(`${record.level}:${record.start}`);
    if (present !== undefined) {
      const presentHash = await periodHash(present);
      if (presentHash === hash) continue;
      return comparison('conflict', record, 'Another record of the period');
    }
    isSame = false;
    // A level that names no record before its oldest one starts again
    const first = byLevel.get(record.level)?.[0];
    if (first?.previous === null && first.start > record.start) {
      return comparison('conflict', record, 'The level starts again');
    }
    const end = recordEnd(levels, record);
    if (end < 0) return comparison('unverifiable', record, 'Unknown level');
    if (end > newest) return comparison('rollback', record, 'Period is gone');
    const cover = coverOf(levels, received, record, end);
    if (cover === undefined) {
      return comparison('conflict', record, 'No record covers the period');
    }
    if (children === null) continue;
    const merge = await followMerge(levels, children, cover, record, hash);
    if (merge !== null) return merge;
  }
  return comparison(isSame ? 'same' : 'extends', null, '');
};

const markerName = (period, slot) => `${period}-${slot}.json`;

const markerPeriod = (name) => {
  const period = Number(name.slice(0, name.indexOf('-')));
  if (!isNatural(period)) throw damagedPeriods(`change marker ${name}`);
  return period;
};

// Slots of the lists that changed in each of `periods`, in ascending order
const markedSlots = (names, periods) => {
  const marked = new Map(periods.map((period) => [period, []]));
  for (let i = 0; i < names.length; i++) {
    const name = names[i];
    const slots = marked.get(markerPeriod(name));
    if (slots === undefined) continue;
    const slot = name.slice(name.indexOf('-') + 1, -5);
    if (!isDigest(slot)) throw damagedPeriods(`change marker ${name}`);
    slots.push(slot);
  }
  for (const slots of marked.values()) slots.sort();
  return marked;
};

const markName = (start, slot, seq) => `${start}-${slot}-${seq}.json`;

const markStart = (name) => {
  const start = Number(name.slice(0, name.indexOf('-')));
  if (!isNatural(start)) throw damagedPeriods(`erase mark ${name}`);
  return start;
};

const isMark = (value) =>
  hasExactKeys(value, MARK_FIELDS) &&
  typeof value.entity === 'string' &&
  typeof value.scope === 'string' &&
  isNatural(value.seq) &&
  isNatural(value.mark) &&
  value.mark > value.seq;

const isTip = (tip) =>
  hasExactKeys(tip, ['start', 'hash']) &&
  isNatural(tip.start) &&
  isDigest(tip.hash);

const isVersionStep = (step) =>
  hasExactKeys(step, VERSION_FIELDS) &&
  isSegment(step.level) &&
  isNatural(step.start) &&
  isKeyVersion(step.version);

// Where the key version of a level changed, in the order of starts: one
// step per level and rotation
const withVersion = (versions, record) => {
  const { level, start, signerVersion: version } = record;
  const last = versions.findLast((step) => step.level === level);
  if (last?.version === version) return versions;
  return versions.concat({ level, start, version });
};

const versionAt = (versions, level, start) => {
  const at = (step) => step.level === level && step.start <= start;
  return versions.findLast(at)?.version ?? 0;
};

// `closing`: the period whose close changed the tree and is not saved;
// `versions`: steps of the key version, which records made again need
const isChainState = (state) => {
  const isClosing = isPlainObject(state) && Object.hasOwn(state, 'closing');
  const fields = isClosing ? CLOSING_FIELDS : CHAIN_FIELDS;
  if (!hasExactKeys(state, fields)) return false;
  if (isClosing && !isNatural(state.closing)) return false;
  const { time, size, tips, versions } = state;
  if (!isNatural(time) || !isNatural(size) || !isPlainObject(tips)) {
    return false;
  }
  if (!Array.isArray(versions) || !versions.every(isVersionStep)) {
    return false;
  }
  const names = Object.keys(tips);
  for (let i = 0; i < names.length; i++) {
    if (!isTip(tips[names[i]])) return false;
  }
  return true;
};

const recordStartOf = (name) => {
  const start = Number(name.slice(0, -5));
  if (!name.endsWith('.json') || !isNatural(start)) {
    throw damagedPeriods(`record file ${name}`);
  }
  return start;
};

const isLeafItem = (item) =>
  Array.isArray(item) &&
  item.length === 3 &&
  isDigest(item[0]) &&
  isNatural(item[1]) &&
  item[1] > 0 &&
  isDigest(item[2]);

const isTreePage = (page, height) =>
  Array.isArray(page) &&
  page.length <= TREE_FAN &&
  page.every(height === 0 ? isLeafItem : isDigest);

const byNumber = (a, b) => a - b;

const isEarlier = (a, b) =>
  a.period < b.period || (a.period === b.period && a.index < b.index);

const heapPush = (heap, item) => {
  heap.push(item);
  let at = heap.length - 1;
  while (at > 0) {
    const parent = Math.floor((at - 1) / 2);
    if (!isEarlier(heap[at], heap[parent])) return;
    const swap = heap[parent];
    heap[parent] = heap[at];
    heap[at] = swap;
    at = parent;
  }
};

const heapPop = (heap) => {
  const top = heap[0];
  const last = heap.pop();
  if (heap.length === 0) return top;
  heap[0] = last;
  let at = 0;
  for (;;) {
    const left = at * 2 + 1;
    const right = left + 1;
    let least = at;
    if (left < heap.length && isEarlier(heap[left], heap[least])) {
      least = left;
    }
    if (right < heap.length && isEarlier(heap[right], heap[least])) {
      least = right;
    }
    if (least === at) return top;
    const swap = heap[least];
    heap[least] = heap[at];
    heap[at] = swap;
    at = least;
  }
};

const periodProblem = (level, period, reason, list = null, seq = 0) => ({
  level,
  period,
  entity: list?.entity ?? '',
  scope: list?.scope ?? '',
  seq,
  reason,
});

const replayProblem = async (links, entry, cursor, genesis) => {
  const hash = await entryHash(entry);
  if (hash !== entry.hash) return 'Entry hash mismatch';
  if (entry.prev !== cursor.prev) return 'Entry is not linked';
  const position = skipOf(entry.seq);
  const skip = position === 0 ? genesis : (await links.at(position)).hash;
  if (entry.skip !== skip) return 'Skip link mismatch';
  if (entry.period < cursor.last) return 'Period goes back';
  if (!isErased(entry)) return '';
  const mark = entry.body?.mark;
  const isMarked = isNatural(mark) && mark > entry.seq;
  return isMarked && mark <= links.head.seq ? '' : 'Erased without a mark';
};

const compareChildren = async (run, bodies, kept) => {
  for (let i = 0; i < bodies.length; i++) {
    const body = bodies[i];
    const stored = kept.find((item) => item.start === body.start);
    const hash = await periodHash(body);
    const storedHash = stored ? await periodHash(stored) : '';
    if (storedHash === hash) continue;
    const problem = 'Merged record differs from the entries';
    run.report.add(periodProblem(body.level, body.start, problem));
  }
};

// A storage that keeps period hashes never opens without them: its
// appends would mark no list as changed
const loadPeriods = async (files, chain, replica) => {
  if (chain !== null) {
    await chain.load(replica);
    return;
  }
  const text = await files.read(PERIODS_FOLDER, PERIOD_STATE);
  if (text !== undefined) throw periodsRequired();
};

// The stored entries of one list, read by their links only: contents stay
// sealed. Copies of lists of other storages are no part of the periods
class ListLinks {
  #files = null;
  #blocks = new Map();
  list = null;
  head = null;

  constructor(files, list, head) {
    this.#files = files;
    this.list = list;
    this.head = head;
  }

  async #block(block) {
    const known = this.#blocks.get(block);
    if (known) return known;
    const list = this.list;
    const name = blockName(block);
    const stored = await readJsonState(this.#files, list.folder, name);
    if (!isBlock(stored, list, block)) {
      throw damagedPeriods(`block ${block} of ${list.folder}`);
    }
    this.#blocks.set(block, stored.entries);
    trimOldest(this.#blocks, LINK_BLOCKS);
    return stored.entries;
  }

  async at(seq) {
    const head = this.head;
    const sealed = head.seq - head.tail.length;
    if (seq > sealed) return head.tail[seq - sealed - 1];
    const block = blockOf(seq);
    const stored = await this.#block(block);
    return stored[seq - block * BLOCK_ENTRIES - 1];
  }

  // The newest entry accepted in or before `period`, null before the first
  async newest(period) {
    const head = this.head;
    if (head.period <= period) return this.at(head.seq);
    let found = null;
    let low = 1;
    let high = head.seq;
    while (low <= high) {
      const middle = Math.floor((low + high) / 2);
      const entry = await this.at(middle);
      if (entry.period <= period) {
        found = entry;
        low = middle + 1;
      } else {
        high = middle - 1;
      }
    }
    return found;
  }
}

const openLinks = async (files, folder) => {
  const head = await readJsonState(files, folder, ENTRY_HEAD);
  if (head === undefined || head?.copy === true) return null;
  const isNamed = typeof head?.entity === 'string';
  const list = isNamed ? listOf(head.entity, head.scope) : null;
  if (list === null || list.folder !== folder || !isHead(head, list)) {
    throw damagedPeriods(`head of ${folder}`);
  }
  return new ListLinks(files, list, head);
};

// A binary Merkle tree with one leaf per list, in the order lists entered
// the periods, shaped as RFC 9162. Pages of 16 nodes are stored for every
// fourth binary level: the leaves `[slot, seq, hash]`, then the roots of
// complete 16-node pages below. Nodes between them are computed from one
// page, and the right edge of a tree from the complete nodes in it
class ListTree {
  #files = null;
  #folder = '';
  #pages = new Map();

  constructor(files, folder) {
    this.#files = files;
    this.#folder = folder;
  }

  #location(height, number) {
    const folder = `${this.#folder}/${height}/${HEX[number % 256]}`;
    return { folder, name: `${number}.json` };
  }

  #remember(key, page) {
    this.#pages.delete(key);
    this.#pages.set(key, page);
    trimOldest(this.#pages, TREE_CACHE);
  }

  // A cached page is shared: a change copies it first
  async #page(height, number) {
    const key = `${height}:${number}`;
    const cached = this.#pages.get(key);
    if (cached) return cached;
    const { folder, name } = this.#location(height, number);
    const stored = await readJsonState(this.#files, folder, name);
    const page = stored ?? [];
    if (!isTreePage(page, height)) {
      throw damagedPeriods(`tree page ${height}/${number}`);
    }
    this.#remember(key, page);
    return page;
  }

  async #save(height, number, page) {
    const { folder, name } = this.#location(height, number);
    await writeJsonState(this.#files, folder, name, page);
    this.#remember(`${height}:${number}`, page);
  }

  #indexLocation(slot) {
    const folder = `${this.#folder}/lists/${slot.slice(0, 2)}`;
    return { folder, name: `${slot}.json` };
  }

  // The leaf of a list, -1 when it has none
  async index(slot) {
    const { folder, name } = this.#indexLocation(slot);
    const stored = await readJsonState(this.#files, folder, name);
    if (stored === undefined) return -1;
    if (!hasExactKeys(stored, ['index']) || !isNatural(stored.index)) {
      throw damagedPeriods(`leaf index of ${slot}`);
    }
    return stored.index;
  }

  setIndex(slot, index) {
    const { folder, name } = this.#indexLocation(slot);
    return writeJsonState(this.#files, folder, name, { index });
  }

  async leaf(index) {
    const page = await this.#page(0, Math.floor(index / TREE_FAN));
    const item = page[index % TREE_FAN];
    if (item === undefined) throw damagedPeriods(`tree leaf ${index}`);
    return { slot: item[0], seq: item[1], hash: item[2] };
  }

  // One write per page, side by side; new leaves extend a page from its
  // end
  async setLeaves(updates) {
    const pageOf = (item) => Math.floor(item.index / TREE_FAN);
    const pages = Map.groupBy(updates, pageOf);
    const writes = [];
    for (const number of pages.keys()) {
      const items = pages.get(number).sort((a, b) => a.index - b.index);
      const page = (await this.#page(0, number)).slice();
      for (let i = 0; i < items.length; i++) {
        const { index, slot, seq, hash } = items[i];
        const position = index % TREE_FAN;
        if (position > page.length) throw damagedPeriods(`tree leaf ${index}`);
        page[position] = [slot, seq, hash];
      }
      writes.push(() => this.#save(0, number, page));
    }
    await runAll(writes);
  }

  async #layer(height, number) {
    const page = await this.#page(height, number);
    if (height > 0) return page;
    const hashes = [];
    for (let i = 0; i < page.length; i++) {
      hashes.push(await listLeaf(page[i][0], page[i][2]));
    }
    return hashes;
  }

  // The stored nodes above the changed leaf pages, layer by layer. A node
  // is stored once every leaf below it exists
  async propagate(touched, size) {
    let numbers = [...touched].sort(byNumber);
    for (let height = 1; numbers.length > 0; height++) {
      const span = TREE_FAN ** height;
      const parents = new Map();
      for (let i = 0; i < numbers.length; i++) {
        const number = numbers[i];
        if ((number + 1) * span > size) continue;
        const layer = await this.#layer(height - 1, number);
        if (layer.length !== TREE_FAN) {
          throw damagedPeriods(`tree page ${height - 1}/${number}`);
        }
        const hash = await merkleRoot(layer);
        const parent = Math.floor(number / TREE_FAN);
        const changes = parents.get(parent) ?? [];
        changes.push({ position: number % TREE_FAN, hash });
        parents.set(parent, changes);
      }
      const writes = [];
      for (const parent of parents.keys()) {
        const page = (await this.#page(height, parent)).slice();
        const changes = parents.get(parent);
        for (let i = 0; i < changes.length; i++) {
          const { position, hash } = changes[i];
          if (position > page.length) {
            throw damagedPeriods(`tree page ${height}/${parent}`);
          }
          page[position] = hash;
        }
        writes.push(() => this.#save(height, parent, page));
      }
      await runAll(writes);
      numbers = [...parents.keys()];
    }
  }

  async #stored(height, index) {
    const page = await this.#page(height, Math.floor(index / TREE_FAN));
    const item = page[index % TREE_FAN];
    if (item === undefined) {
      throw damagedPeriods(`tree node ${height}/${index}`);
    }
    return height === 0 ? listLeaf(item[0], item[2]) : item;
  }

  // The root of the complete subtree `index` of 2 ** depth leaves
  async #complete(depth, index) {
    const height = Math.floor(depth / TREE_LAYER);
    const width = 2 ** (depth % TREE_LAYER);
    const hashes = [];
    for (let i = 0; i < width; i++) {
      hashes.push(await this.#stored(height, index * width + i));
    }
    return merkleRoot(hashes);
  }

  async #range(start, size) {
    const depth = Math.log2(size);
    const isComplete = Number.isInteger(depth) && start % size === 0;
    if (isComplete) return this.#complete(depth, start / size);
    const split = splitOf(size);
    const left = await this.#range(start, split);
    const right = await this.#range(start + split, size - split);
    return nodeHash(left, right);
  }

  root(size) {
    return size === 0 ? Promise.resolve(MERKLE_EMPTY) : this.#range(0, size);
  }

  // Siblings from the leaf up, as RFC 9162 inclusion proofs list them
  async path(index, size) {
    const siblings = [];
    let start = 0;
    let count = size;
    while (count > 1) {
      const split = splitOf(count);
      if (index < start + split) {
        siblings.push(await this.#range(start + split, count - split));
        count = split;
      } else {
        siblings.push(await this.#range(start, split));
        start += split;
        count -= split;
      }
    }
    return siblings.toReversed();
  }

  // Removes the pages of a tree of `size` leaves, without flushing
  async clear(size) {
    const files = this.#files;
    let count = size;
    for (let height = 0; count > 0; height++) {
      const pages = Math.ceil(count / TREE_FAN);
      for (let number = 0; number < pages; number++) {
        const { folder, name } = this.#location(height, number);
        await files.remove(folder, name, { durable: false });
      }
      count = Math.floor(count / TREE_FAN);
    }
    this.#pages.clear();
  }
}

class PeriodReport {
  problems = [];
  count = 0;

  add(problem) {
    this.count++;
    if (this.problems.length < MAX_PROBLEMS) this.problems.push(problem);
  }
}

// A check in steps: what the node had when it started, the replay of the
// periods so far, the cursor of each list that joined, and where the scan
// of list folders stopped
const blankCheck = (id, levels) => ({
  id,
  phase: 'replay',
  limit: -1,
  size: 0,
  live: {},
  retained: new Map(),
  seen: new Set(),
  tips: new Map(),
  groups: levels.map(() => ({ start: -1, bodies: [] })),
  report: new PeriodReport(),
  signal: undefined,
  heap: [],
  next: null,
  joined: 0,
  period: -1,
  done: -1,
  updates: [],
  touched: new Set(),
  prefix: 0,
  after: '',
  scratch: null,
});

// The heap is not saved: a step after a restart reads it again from the
// scratch tree and the updates of the period a step left open
const checkState = (run) => ({
  id: run.id,
  phase: run.phase === 'rebuild' ? 'replay' : run.phase,
  limit: run.limit,
  size: run.size,
  live: run.live,
  retained: [...run.retained],
  seen: [...run.seen],
  tips: [...run.tips],
  groups: run.groups,
  problems: run.report.problems,
  count: run.report.count,
  joined: run.joined,
  period: run.period,
  done: run.done,
  updates: run.updates,
  prefix: run.prefix,
  after: run.after,
});

const CHECK_FIELDS = Object.keys(checkState(blankCheck('', [])));

const isPeriodStart = (value) => Number.isSafeInteger(value) && value >= -1;

const isHashPair = (pair) =>
  Array.isArray(pair) &&
  pair.length === 2 &&
  typeof pair[0] === 'string' &&
  isDigest(pair[1]);

const isLeafUpdate = (item) =>
  hasExactKeys(item, ['index', 'slot', 'seq', 'hash']) &&
  isNatural(item.index) &&
  isDigest(item.slot) &&
  isNatural(item.seq) &&
  isDigest(item.hash);

const isCheckGroup = (group) =>
  hasExactKeys(group, ['start', 'bodies']) &&
  isPeriodStart(group.start) &&
  Array.isArray(group.bodies);

const isCheckState = (state) => {
  if (!hasExactKeys(state, CHECK_FIELDS)) return false;
  const { live, retained, seen, tips, groups, updates } = state;
  const isPhase = state.phase === 'replay' || state.phase === 'stray';
  const isPlace =
    isPeriodStart(state.limit) &&
    isNatural(state.size) &&
    isNatural(state.joined) &&
    state.joined <= state.size &&
    isPeriodStart(state.period) &&
    isPeriodStart(state.done) &&
    isNatural(state.prefix) &&
    typeof state.after === 'string';
  if (!isPhase || !isPlace || !isPlainObject(live)) return false;
  if (!Object.values(live).every(isTip)) return false;
  const isLists =
    Array.isArray(retained) &&
    retained.every(isHashPair) &&
    Array.isArray(seen) &&
    seen.every((key) => typeof key === 'string') &&
    Array.isArray(tips) &&
    tips.every(isHashPair) &&
    Array.isArray(groups) &&
    groups.every(isCheckGroup) &&
    Array.isArray(updates) &&
    updates.every(isLeafUpdate);
  return isLists && Array.isArray(state.problems) && isNatural(state.count);
};

// `valid` holds once the cursor is null
const checkResult = (run) => {
  const { count } = run.report;
  const problems = run.report.problems.slice();
  const cursor = run.phase === 'done' ? null : run.id;
  return { valid: cursor === null && count === 0, count, problems, cursor };
};

// Period hashes of one node of one tier. An append marks its list as
// changed in its period. When a base period ends, the tree over the newest
// entry of every list is updated along the paths of changed lists, and its
// root goes into a signed record; a period without changes has no record.
// A larger period is made from the records of the level below, which then
// go. Closes, merges and proofs hold the `periods` lock and take the record
// lock inside it; appends hold the record lock and never take this one
class PeriodChain {
  #files = null;
  #levels = null;
  #from = 0;
  #to = 0;
  #erase = 0;
  #node = '';
  #signer = null;
  #signing = null;
  #hooks = null;
  #tree = null;
  #state = null;
  #trusted = 0;
  #clock = 0;
  #isHeld = false;
  #pending = new Set();
  // Marks made, and those a pass found erased: the first pass looks
  #marked = 1;
  #swept = 0;
  #timer = null;
  #isStopped = false;
  #check = null;
  #checking = Promise.resolve();

  // `hooks`: `now()`, the record lock `write(operation)`, an entry log
  // `erase(list, seq, mark)`, `emit(name, event)` and the key store `keys`
  // of the storage
  constructor(files, options, hooks) {
    const levels = periodLevels(options.levels ?? PERIOD_TABLE);
    const from = levelIndex(levels, options.from ?? levels[0].name);
    const to = levelIndex(levels, options.to ?? levels.at(-1).name);
    if (to < from) throw new RangeError('Invalid range of period levels');
    const { node = '' } = options;
    if (node !== '' && !isRecordId(node)) {
      throw new TypeError('Invalid period node');
    }
    if (!options.signer) throw new TypeError('Period records need a signer');
    if (typeof hooks.now !== 'function') throw new TypeError('Invalid clock');
    const hour = levels.findIndex(({ name }) => name === PERIOD_ERASE_LEVEL);
    this.#files = files;
    this.#levels = levels;
    this.#from = from;
    this.#to = to;
    this.#erase = hour < 0 ? to : Math.min(Math.max(hour, from), to);
    this.#node = node;
    this.#signer = options.signer;
    this.#hooks = hooks;
    this.#tree = new ListTree(files, PERIOD_TREE);
  }

  get #base() {
    return this.#levels[this.#from];
  }

  get #eraseLevel() {
    return this.#levels[this.#erase];
  }

  #lock(mode, task) {
    return this.#files.lock('periods', mode, task);
  }

  async #save(state) {
    await writeJsonState(this.#files, PERIODS_FOLDER, PERIOD_STATE, state);
    this.#state = state;
  }

  #readClock() {
    const time = this.#hooks.now();
    if (!Number.isFinite(time) || time < 0) {
      throw new TypeError('Invalid clock time');
    }
    this.#clock = time;
    return time;
  }

  // Every period with changes that is not closed yet: the node trusts at
  // least the newest of them and the time it saved last
  async load(replica) {
    if (this.#node === '') this.#node = replica;
    const files = this.#files;
    const stored = await readJsonState(files, PERIODS_FOLDER, PERIOD_STATE);
    const names = await files.list(PERIOD_CHANGES);
    for (let i = 0; i < names.length; i++) {
      this.#pending.add(markerPeriod(names[i]));
    }
    const time = this.#readClock();
    if (stored === undefined) {
      const lists = await files.measure(ENTRIES_FOLDER);
      if (lists.length > 0 || names.length > 0) throw periodsLate();
      this.#trusted = time;
      await this.#save({ time, size: 0, tips: {}, versions: [] });
      return;
    }
    if (!isChainState(stored)) throw damagedPeriods('state');
    this.#state = stored;
    const known = Math.max(stored.time, ...this.#pending);
    const isGap = time - known > CLOCK_GAP_MS;
    this.#trusted = isGap ? known : Math.max(known, time);
    if (isGap) this.#hold();
  }

  // Reported once the caller can listen, as other problems of an open
  #hold() {
    this.#isHeld = true;
    const state = this.#clockState();
    setTimeout(() => this.#hooks.emit('clock', state), 0);
  }

  // The time the node trusts: the clock, unless it moved forward by more
  // than a day; then new entries stay in the last open period and no
  // period closes until an administrator confirms the clock
  observe() {
    const time = this.#readClock();
    if (this.#isHeld || time <= this.#trusted) return this.#trusted;
    if (time - this.#trusted <= CLOCK_GAP_MS) {
      this.#trusted = time;
      return time;
    }
    this.#hold();
    return this.#trusted;
  }

  // The time a new version of a key is created at: every period the node
  // has signed ends by it, so no record is signed by a version that the
  // key history says was replaced before the record's period
  keyTime() {
    return this.#state === null ? this.#readClock() : this.observe();
  }

  // The base period that new entries are accepted in
  period() {
    return periodStart(this.#base, this.observe());
  }

  #clockState() {
    const period = periodStart(this.#base, this.#trusted);
    const tip = this.#state?.tips[this.#base.name];
    return {
      node: this.#node,
      held: this.#isHeld,
      clock: this.#clock,
      trusted: this.#trusted,
      period,
      closed: tip === undefined ? -1 : tip.start,
    };
  }

  state() {
    this.observe();
    return this.#clockState();
  }

  // The administrator accepts the clock as it reads now; a clock behind
  // the trusted time moves nothing back
  confirm() {
    return this.#lock('exclusive', async () => {
      const time = this.#readClock();
      this.#trusted = Math.max(this.#trusted, time);
      this.#isHeld = false;
      await this.#save({ ...this.#state, time: this.#trusted });
      await this.#advance();
      return this.#clockState();
    });
  }

  // In the append that first puts a list into `period`, before its head
  changed(list, period) {
    const slot = slotOfFolder(list.folder);
    this.#pending.add(period);
    const name = markerName(period, slot);
    return writeJsonState(this.#files, PERIOD_CHANGES, name, {});
  }

  // The first pass completes a close that a crash interrupted
  start() {
    this.#tick();
  }

  // A key store that is locked fails a signature: the period closes at a
  // later pass, so that failure is not reported every five minutes. A
  // storage that is closing fails the record lock
  async #tick() {
    this.#timer = null;
    try {
      await this.advance();
    } catch (error) {
      const isClosing = this.#isStopped || isFilesGone(error);
      if (!isClosing && !isLockError(error)) this.#hooks.emit('error', error);
    }
    if (this.#isStopped) return;
    const time = this.#hooks.now();
    const base = this.#base;
    const end = periodEnd(base, periodStart(base, time));
    const wait = end - time + PERIOD_TIMER_SLACK_MS;
    const isWait = Number.isFinite(wait);
    const due = isWait ? Math.max(wait, 0) : PERIOD_TIMER_MAX_MS;
    const delay = Math.min(due, PERIOD_TIMER_MAX_MS);
    // A wake can run a pass beside the timer's: one timer stays
    if (this.#timer !== null) clearTimeout(this.#timer);
    this.#timer = setTimeout(() => this.#tick(), delay);
    this.#timer.unref?.();
  }

  // A pass at once, as after an unlock of the key store; the hook that
  // calls it does not wait for the pass
  wake() {
    if (this.#isStopped || this.#state === null) return;
    if (this.#timer !== null) clearTimeout(this.#timer);
    this.#timer = null;
    this.#tick();
  }

  // A time that is not saved only makes the next open trust an earlier
  // time, so a failure is reported and the close goes on
  async stop() {
    this.#isStopped = true;
    if (this.#timer !== null) clearTimeout(this.#timer);
    this.#timer = null;
    if (this.#state === null) return;
    const save = () => this.#save({ ...this.#state, time: this.#trusted });
    try {
      await this.#lock('exclusive', save);
    } catch (error) {
      if (!isFilesGone(error)) this.#hooks.emit('error', error);
    }
  }

  // Closes the base periods that ended and have changes, merges the larger
  // periods that ended, and erases the entries marked in closed periods.
  // Returns the records made
  advance() {
    return this.#lock('exclusive', () => this.#advance());
  }

  // The time is saved first: after a crash the node trusts at least it, so
  // no entry enters a period whose close or merge may have begun
  async #advance() {
    // In the record lock: every append that took an earlier time is done
    const time = await this.#hooks.write(() => this.observe());
    if (time > this.#state.time) await this.#save({ ...this.#state, time });
    const limit = periodStart(this.#base, time);
    const published = [];
    const due = [...this.#pending].filter((period) => period < limit);
    due.sort(byNumber);
    // Markers of these periods are all written: one listing serves them
    const names = due.length > 0 ? await this.#files.list(PERIOD_CHANGES) : [];
    const marked = markedSlots(names, due);
    for (let i = 0; i < due.length; i++) {
      const record = await this.#closeBase(due[i], marked.get(due[i]));
      if (record !== null) published.push(record);
      this.#pending.delete(due[i]);
    }
    await this.#mergeLevels(limit, published);
    if (this.#marked !== this.#swept) await this.#eraseMarked();
    if (published.length > 0) this.#hooks.emit('periods', published);
    return published;
  }

  #body(level, start, root, count) {
    const tip = this.#state.tips[level.name];
    const previous = tip === undefined ? null : tip.hash;
    const node = this.#node;
    return { node, level: level.name, start, previous, root, count };
  }

  async #readRecord(level, start) {
    const folder = `${PERIOD_RECORDS}/${level}`;
    const record = await readJsonState(this.#files, folder, `${start}.json`);
    if (record === undefined) return null;
    const isOwn = isPeriodRecord(record) && record.level === level;
    if (!isOwn || record.start !== start) {
      throw damagedPeriods(`record ${level} ${start}`);
    }
    return record;
  }

  async #readChildren(level, start) {
    const folder = `${PERIOD_CHILDREN}/${level}`;
    const bodies = await readJsonState(this.#files, folder, `${start}.json`);
    if (bodies === undefined) return null;
    const isList = Array.isArray(bodies) && bodies.every(isRecordBody);
    if (!isList) throw damagedPeriods(`children of ${level} ${start}`);
    return bodies;
  }

  async #recordStarts(level) {
    const names = await this.#files.list(`${PERIOD_RECORDS}/${level}`);
    return names.map(recordStartOf).sort(byNumber);
  }

  // Closing a period again makes the same body: a record saved before a
  // crash is kept with its signature and key version
  async #publish(body) {
    const stored = await this.#readRecord(body.level, body.start);
    if (stored !== null) {
      const { signerVersion } = stored;
      const hash = await periodHash({ ...body, signerVersion });
      const storedHash = await periodHash(stored);
      if (storedHash === hash) return { record: stored, hash };
      throw damagedPeriods(`record ${body.level} ${body.start}`);
    }
    const signer = await this.#signerNow();
    const signed = await signer.use(async (keys) => {
      const value = { ...body, signerVersion: keys.version };
      const hash = await periodHash(value);
      const signature = await keys.sign(PERIOD_DOMAIN, hash);
      return { record: { ...value, signature }, hash };
    });
    const { record } = signed;
    const folder = `${PERIOD_RECORDS}/${body.level}`;
    await writeJsonState(this.#files, folder, `${body.start}.json`, record);
    return signed;
  }

  // A key store signer without a fixed version signs each record with the
  // newest trusted version: the first record after a rotation names it
  async #signerNow() {
    const signer = this.#signer;
    const store = this.#hooks.keys ?? null;
    if (!signer.isStored || signer.version !== undefined) return signer;
    if (store === null) return signer;
    const found = await store.loadPublic(signer.keyId);
    if (found === null || found.version === this.#signing?.version) {
      return this.#signing ?? signer;
    }
    const { keyId } = signer;
    const { version } = found;
    this.#signing = keySigner({ keyId, version }, store);
    return this.#signing;
  }

  async #removeMarkers(slots, period) {
    const files = this.#files;
    const remove = (slot) => () => {
      const name = markerName(period, slot);
      return files.remove(PERIOD_CHANGES, name, { durable: false });
    };
    await runAll(slots.map(remove));
  }

  // The leaves of the lists changed in `period`, written in batches. A
  // crash anywhere leaves the markers and the state as they were, and the
  // next pass writes the same leaves, nodes and record. Null when no entry
  // is in the period
  async #closeBase(period, slots) {
    const state = this.#state;
    const base = this.#base;
    const files = this.#files;
    const tip = state.tips[base.name];
    if (tip !== undefined && tip.start >= period) {
      await this.#removeMarkers(slots, period);
      return null;
    }
    // A locked key store stops the close before the tree changes, unless
    // the record was saved before a crash. A close that fails later keeps
    // proofs back until it is done
    const saved = await this.#readRecord(base.name, period);
    if (saved === null) {
      const signer = await this.#signerNow();
      await signer.use(() => null);
    }
    await this.#save({ ...state, closing: period });
    const tree = this.#tree;
    const touched = new Set();
    let size = state.size;
    const read = (slot) => async () => {
      const links = await openLinks(files, listFolder(slot));
      const entry = links === null ? null : await links.newest(period);
      if (entry === null || entry.period !== period) return null;
      const { seq, hash } = entry;
      return { index: await tree.index(slot), slot, seq, hash };
    };
    for (let i = 0; i < slots.length; i += CLOSE_BATCH) {
      const batch = slots.slice(i, i + CLOSE_BATCH);
      const found = await runAll(batch.map(read));
      const updates = found.filter((update) => update !== null);
      // New lists take the next leaves in the order of slots
      const joins = [];
      for (let j = 0; j < updates.length; j++) {
        const update = updates[j];
        if (update.index < 0 || update.index >= state.size) {
          update.index = size++;
          joins.push(update);
        }
        touched.add(Math.floor(update.index / TREE_FAN));
      }
      const join =
        ({ slot, index }) =>
        () =>
          tree.setIndex(slot, index);
      await runAll(joins.map(join));
      await tree.setLeaves(updates);
    }
    if (touched.size === 0) {
      const { time, size: same, tips: kept, versions } = state;
      await this.#save({ time, size: same, tips: kept, versions });
      await this.#removeMarkers(slots, period);
      return null;
    }
    await tree.propagate(touched, size);
    const root = await tree.root(size);
    const body = this.#body(base, period, root, size);
    const { record, hash } = await this.#publish(body);
    const tips = { ...state.tips, [base.name]: { start: period, hash } };
    const versions = withVersion(state.versions, record);
    await this.#save({ time: this.#trusted, size, tips, versions });
    await this.#removeMarkers(slots, period);
    return record;
  }

  // Smallest level first: a larger period is made once every record of
  // the level below it exists
  async #mergeLevels(limit, published) {
    for (let i = this.#from + 1; i <= this.#to; i++) {
      const level = this.#levels[i];
      const child = this.#levels[i - 1];
      const starts = await this.#recordStarts(child.name);
      const groups = Map.groupBy(starts, (start) => periodStart(level, start));
      for (const parent of groups.keys()) {
        if (periodEnd(level, parent) > limit) continue;
        const group = groups.get(parent);
        const record = await this.#merge(level, child, parent, group);
        if (record !== null) published.push(record);
      }
    }
  }

  // The larger record and the bodies it was made from are saved before the
  // smaller records go
  async #merge(level, child, parent, starts) {
    const files = this.#files;
    const tip = this.#state.tips[level.name];
    let record = null;
    if (tip === undefined || tip.start < parent) {
      const bodies = [];
      for (let i = 0; i < starts.length; i++) {
        const stored = await this.#readRecord(child.name, starts[i]);
        bodies.push(recordBody(stored));
      }
      const root = await merkleRoot(await recordLeaves(bodies));
      const body = this.#body(level, parent, root, bodies.length);
      const folder = `${PERIOD_CHILDREN}/${level.name}`;
      await writeJsonState(files, folder, `${parent}.json`, bodies);
      const published = await this.#publish(body);
      record = published.record;
      const value = { start: parent, hash: published.hash };
      const tips = { ...this.#state.tips, [level.name]: value };
      const versions = withVersion(this.#state.versions, record);
      await this.#save({ ...this.#state, tips, versions });
    }
    const folder = `${PERIOD_RECORDS}/${child.name}`;
    const remove = (start) => () => files.remove(folder, `${start}.json`);
    await runAll(starts.map(remove));
    await this.#pruneChildren(child);
    return record;
  }

  // Bodies stay beside every retained record, for clients that compare
  // the records they kept, and beside the newest record of each level:
  // the path of a proof from the newest base record passes through those
  async #pruneChildren(level) {
    const files = this.#files;
    const folder = `${PERIOD_CHILDREN}/${level.name}`;
    const names = await files.list(folder);
    if (names.length === 0) return;
    const starts = await this.#recordStarts(level.name);
    const kept = new Set(starts.map((start) => `${start}.json`));
    const tip = this.#state.tips[level.name];
    if (tip !== undefined) kept.add(`${tip.start}.json`);
    const stale = names.filter((name) => !kept.has(name));
    const remove = (name) => () =>
      files.remove(folder, name, { durable: false });
    await runAll(stale.map(remove));
  }

  #isClosed(period) {
    const level = this.#eraseLevel;
    const tip = this.#state.tips[level.name];
    return tip !== undefined && tip.start >= periodStart(level, period);
  }

  #markOf(list, entry) {
    const start = periodStart(this.#eraseLevel, entry.period);
    return markName(start, slotOfFolder(list.folder), entry.seq);
  }

  // In the record lock: an entry of a period that is not closed yet keeps
  // its content and gets a mark that the close erases; until then the
  // mark can be taken back. False when it can be erased now
  async hold(list, entry, mark) {
    if (this.#isClosed(entry.period)) return false;
    const { entity, scope } = list;
    const value = { entity, scope, seq: entry.seq, mark };
    const name = this.#markOf(list, entry);
    await writeJsonState(this.#files, PERIOD_MARKS, name, value);
    this.#marked++;
    return true;
  }

  // In the record lock: false when there is no mark or its period closed
  async release(list, entry) {
    if (this.#isClosed(entry.period)) return false;
    const files = this.#files;
    const name = this.#markOf(list, entry);
    const text = await files.read(PERIOD_MARKS, name);
    if (text === undefined) return false;
    await files.remove(PERIOD_MARKS, name);
    return true;
  }

  // Erase calls that saw the earlier state wrote their marks before the
  // barrier; a failed erasure keeps its mark for the next pass, and so
  // does a mark made after the list
  async #eraseMarked() {
    const files = this.#files;
    await this.#hooks.write(() => {});
    const marked = this.#marked;
    const names = await files.list(PERIOD_MARKS);
    let waiting = 0;
    for (let i = 0; i < names.length; i++) {
      const name = names[i];
      if (!this.#isClosed(markStart(name))) {
        waiting++;
        continue;
      }
      try {
        const mark = await readJsonState(files, PERIOD_MARKS, name);
        if (!isMark(mark)) throw damagedPeriods(`erase mark ${name}`);
        const list = listOf(mark.entity, mark.scope);
        const { seq } = mark;
        const erase = () => this.#hooks.erase(list, seq, mark.mark);
        await this.#hooks.write(erase);
        await files.remove(PERIOD_MARKS, name);
      } catch (error) {
        waiting++;
        this.#hooks.emit('error', error);
      }
    }
    if (waiting === 0) this.#swept = marked;
  }

  // The public versions of the key the records are signed with; null for a
  // signer with its own private key
  keyHistory() {
    const signer = this.#signer;
    const store = this.#hooks.keys ?? null;
    if (!signer.isStored || store === null) return Promise.resolve(null);
    return store.publicHistory(signer.keyId);
  }

  // Every retained record, in the order of starts: those of a level from
  // the oldest one kept on, so each names the one before it, without those
  // that a merge stopped by a crash left
  records() {
    return this.#lock('shared', async () => {
      const records = [];
      const { tips } = this.#state;
      for (let i = this.#to; i >= this.#from; i--) {
        const { name } = this.#levels[i];
        const starts = await this.#recordStarts(name);
        for (let j = 0; j < starts.length; j++) {
          if (!this.#isRetained(tips, i, starts[j])) continue;
          records.push(await this.#readRecord(name, starts[j]));
        }
      }
      return records.sort((a, b) => a.start - b.start);
    });
  }

  // The bodies the newest record of a level was made from, null for others
  children(level, start) {
    if (!isSegment(level) || !isNatural(start)) {
      throw new TypeError('Invalid period');
    }
    return this.#lock('shared', () => this.#keptChildren(level, start));
  }

  // A record above the base level that is kept, or the newest of its
  // level, always has its bodies: a missing file is damage
  async #keptChildren(level, start) {
    const bodies = await this.#readChildren(level, start);
    if (bodies !== null) return bodies;
    const index = this.#levels.findIndex((item) => item.name === level);
    if (index <= this.#from || index > this.#to) return null;
    const isTip = this.#state.tips[level]?.start === start;
    const record = isTip ? null : await this.#readRecord(level, start);
    if (isTip || record !== null) {
      throw damagedPeriods(`children of ${level} ${start}`);
    }
    return null;
  }

  // The record of a base period, or the bodies that lead from it to the
  // retained record that merged it
  async #chainOf(start) {
    const chain = [];
    let at = start;
    for (let i = this.#from; ; i++) {
      const level = this.#levels[i];
      const child = { level: level.name, start: at };
      const record = await this.#readRecord(level.name, at);
      if (record !== null) {
        chain.push({ record, position: -1, siblings: null });
        return chain;
      }
      if (i === this.#to) throw damagedPeriods(`record ${level.name} ${at}`);
      const parent = this.#levels[i + 1];
      const parentStart = periodStart(parent, at);
      const siblings = await this.#readChildren(parent.name, parentStart);
      const position = (siblings ?? []).findIndex(
        (body) => body.level === child.level && body.start === child.start,
      );
      if (position < 0) throw damagedPeriods(`record ${level.name} ${at}`);
      chain.push({ record: siblings[position], position, siblings });
      at = parentStart;
    }
  }

  prove(list, seq) {
    return this.#lock('shared', () => this.#prove(list, seq));
  }

  // The newest base record covers every entry: the proof starts at the
  // newest entry of the list in it
  async #prove(list, seq) {
    if (this.#state.closing !== undefined) throw closeUnfinished();
    const { size, tips } = this.#state;
    const tip = tips[this.#base.name];
    const slot = slotOfFolder(list.folder);
    const index = tip === undefined ? -1 : await this.#tree.index(slot);
    const links = await openLinks(this.#files, list.folder);
    if (index < 0 || index >= size) {
      const first = links === null ? null : await links.at(1);
      const isClosed = tip !== undefined && first?.period <= tip.start;
      if (isClosed) throw damagedPeriods(`leaf index of ${slot}`);
      throw notCovered(seq);
    }
    // A list that a closed period covers is damage when a file is missing
    const leaf = await this.#tree.leaf(index);
    if (leaf.slot !== slot) throw damagedPeriods(`tree leaf ${index}`);
    if (links === null) throw damagedPeriods(`list of tree leaf ${index}`);
    if (seq > leaf.seq) {
      if (seq > links.head.seq) throw missingEntry(seq);
      const entry = await links.at(seq);
      if (entry.period <= tip.start) throw damagedPeriods(`tree leaf ${index}`);
      throw notCovered(seq);
    }
    const positions = entryPath(leaf.seq, seq);
    const path = [];
    for (let i = 0; i < positions.length; i++) {
      path.push(linkView(await links.at(positions[i])));
    }
    const chain = await this.#chainOf(tip.start);
    const treePath = await this.#tree.path(index, size);
    const steps = [{ index, path: treePath, record: chain[0].record }];
    for (let i = 1; i < chain.length; i++) {
      const { position, siblings } = chain[i - 1];
      const leaves = await recordLeaves(siblings);
      const record = chain[i].record;
      const siblingPath = await inclusionProof(leaves, position);
      steps.push({ index: position, path: siblingPath, record });
    }
    const { entity, scope } = list;
    const proof = { entity, scope, entries: path, steps };
    const trusted = steps.at(-1).record;
    const check = await verifyEntryProof(proof, { trusted });
    if (!check.valid) throw damagedPeriods(`proof of ${seq}: ${check.reason}`);
    return proof;
  }

  // The whole storage: every list in the tree is read in order and checked
  // link by link, every period is made again from the entries and compared
  // with the records kept, the bodies beside them and the newest record of
  // each level. With `limit` a step reads about that many lists, a list
  // once for each period with its entries and once in the scan, holds the
  // lock only meanwhile and returns the `cursor` the next step goes on
  // with, also after a restart; null once the check is done. The records,
  // the newest ones and the size are taken when the check starts, so
  // closes, merges, appends and erasures between steps find nothing
  verify(options = {}) {
    const { limit = Infinity, cursor = null, signal } = options;
    const isCount = Number.isSafeInteger(limit) && limit > 0;
    if (limit !== Infinity && !isCount) {
      throw new TypeError('Invalid check limit');
    }
    if (cursor !== null && typeof cursor !== 'string') {
      throw new TypeError('Invalid check cursor');
    }
    const step = () =>
      this.#lock('shared', () => this.#verifyStep(cursor, limit, signal));
    const running = this.#checking.then(step, step);
    this.#checking = running.catch(() => {});
    return running;
  }

  async #verifyStep(cursor, limit, signal) {
    let run = this.#check;
    this.#check = null;
    if (cursor === null) {
      await this.#dropCheck(run);
      run = await this.#startCheck(createUuid());
    } else if (run?.id !== cursor) {
      run = await this.#resumeCheck(cursor);
    }
    run.signal = signal;
    const isStepped = limit !== Infinity;
    run = await this.#checkLists(run, { left: limit });
    if (run.phase === 'done') {
      await this.#files.remove(PERIODS_FOLDER, PERIOD_CHECK);
      return checkResult(run);
    }
    if (isStepped) {
      const state = checkState(run);
      await writeJsonState(this.#files, PERIODS_FOLDER, PERIOD_CHECK, state);
      this.#check = run;
    } else {
      await this.#dropCheck(run);
    }
    signal?.throwIfAborted();
    return checkResult(run);
  }

  // A rebuilt check whose scratch tree is ahead of its saved state, after
  // a crash in a step, starts again under the same cursor
  async #checkLists(start, budget) {
    let run = start;
    if (run.phase === 'rebuild') {
      // Damage that stops the replay leaves only the scan of the lists
      const isRebuilt = await this.#rebuildCheck(run).catch(async (error) => {
        if (error?.code !== 'ECORRUPT') throw error;
        run.report.add(periodProblem(this.#base.name, -1, error.message));
        await run.scratch.clear(run.size);
        run.heap = [];
        run.next = null;
        run.phase = 'stray';
        return true;
      });
      if (!isRebuilt) {
        await this.#dropCheck(run);
        run = await this.#startCheck(run.id);
        run.signal = start.signal;
      }
    }
    if (run.phase === 'replay') await this.#replaySteps(run, budget);
    if (run.phase === 'stray') await this.#findStray(run, budget);
    return run;
  }

  async #startCheck(id) {
    const state = this.#state;
    const tip = state.tips[this.#base.name];
    const run = {
      ...blankCheck(id, this.#levels),
      limit: tip === undefined ? -1 : tip.start,
      size: state.size,
      live: state.tips,
      scratch: new ListTree(this.#files, PERIOD_CHECK_TREE),
      next: undefined,
    };
    run.retained = await this.#retainedHashes(run.report);
    return run;
  }

  // A check that is replaced or ends leaves no scratch tree
  async #dropCheck(run) {
    const files = this.#files;
    const stored = await readJsonState(files, PERIODS_FOLDER, PERIOD_CHECK);
    const size = Math.max(run?.size ?? 0, stored?.size ?? 0);
    const dropping = run ?? (stored === undefined ? null : stored);
    if (dropping === null) return;
    await new ListTree(files, PERIOD_CHECK_TREE).clear(size);
    if (stored !== undefined) await files.remove(PERIODS_FOLDER, PERIOD_CHECK);
  }

  async #resumeCheck(id) {
    const files = this.#files;
    const stored = await readJsonState(files, PERIODS_FOLDER, PERIOD_CHECK);
    if (stored?.id !== id) {
      throw codedError('ENOTFOUND', 'The period check is gone: start again');
    }
    if (!isCheckState(stored)) throw damagedPeriods('check');
    const run = {
      ...blankCheck(id, this.#levels),
      ...stored,
      retained: new Map(stored.retained),
      seen: new Set(stored.seen),
      tips: new Map(stored.tips),
      report: new PeriodReport(),
      scratch: new ListTree(files, PERIOD_CHECK_TREE),
    };
    run.report.problems = stored.problems;
    run.report.count = stored.count;
    for (let i = 0; i < run.updates.length; i++) {
      run.touched.add(Math.floor(run.updates[i].index / TREE_FAN));
    }
    if (run.phase === 'replay') run.phase = 'rebuild';
    return run;
  }

  // The cursor of each list that joined, from its leaf in the scratch tree
  // or its update in the period that a step left open, all in the first
  // step after a restart; false when a leaf is newer than the saved state
  async #rebuildCheck(run) {
    const updates = new Map(run.updates.map((item) => [item.index, item]));
    for (let index = 0; index < run.joined; index++) {
      run.signal?.throwIfAborted();
      const update = updates.get(index);
      const leaf = update === undefined ? run.scratch.leaf(index) : update;
      const cursor = await this.#cursorAfter(index, await leaf);
      if (update === undefined && cursor.last > run.done) return false;
      if (cursor.period !== Infinity) heapPush(run.heap, cursor);
    }
    const isLast = run.joined === run.size;
    const unseen = new PeriodReport();
    run.next = isLast ? null : await this.#enter(run.joined, null, unseen);
    run.phase = 'replay';
    return true;
  }

  async #cursorAfter(index, known) {
    const { slot, seq, hash } = known;
    const links = await openLinks(this.#files, listFolder(slot));
    if (links === null) throw damagedPeriods(`list of tree leaf ${index}`);
    const entry = await links.at(seq);
    const following = seq < links.head.seq ? await links.at(seq + 1) : null;
    const period = following === null ? Infinity : following.period;
    return {
      index,
      slot,
      seq: seq + 1,
      period,
      last: entry.period,
      prev: hash,
    };
  }

  async #replaySteps(run, budget) {
    const { report } = run;
    try {
      if (run.next === undefined) {
        const isEmpty = run.size === 0;
        run.next = isEmpty ? null : await this.#enter(0, null, report);
      }
      const isEnded = await this.#replay(run, budget);
      if (!isEnded) return;
      const live = run.live;
      const isMerged = (level, start) =>
        (live[level.name]?.start ?? -1) >= start;
      await this.#replayFlush(run, isMerged);
      this.#compareTips(run);
    } catch (error) {
      if (error?.code !== 'ECORRUPT') throw error;
      report.add(periodProblem(this.#base.name, -1, error.message));
    }
    await run.scratch.clear(run.size);
    run.heap = [];
    run.next = null;
    run.phase = 'stray';
  }

  // A damaged record is a problem; the replay reports it as missing too
  async #retainedHashes(report) {
    const retained = new Map();
    for (let i = this.#from; i <= this.#to; i++) {
      const { name } = this.#levels[i];
      const starts = await this.#recordStarts(name);
      for (let j = 0; j < starts.length; j++) {
        const start = starts[j];
        try {
          const record = await this.#readRecord(name, start);
          retained.set(`${name}:${start}`, await periodHash(record));
        } catch (error) {
          if (error?.code !== 'ECORRUPT') throw error;
          report.add(periodProblem(name, start, error.message));
        }
      }
    }
    return retained;
  }

  #compareTips(run) {
    const { report } = run;
    for (let i = this.#from; i <= this.#to; i++) {
      const { name } = this.#levels[i];
      const live = run.live[name];
      const made = run.tips.get(name);
      if (live?.hash === made) continue;
      const period = live?.start ?? -1;
      report.add(periodProblem(name, period, 'Newest record differs'));
    }
    for (const key of run.retained.keys()) {
      if (run.seen.has(key)) continue;
      const separator = key.indexOf(':');
      const level = key.slice(0, separator);
      const period = Number(key.slice(separator + 1));
      report.add(periodProblem(level, period, 'Record without entries'));
    }
  }

  // A list joins the replay at its first period, in the order of leaves
  async #enter(index, previous, report) {
    const leaf = await this.#tree.leaf(index);
    const links = await openLinks(this.#files, listFolder(leaf.slot));
    if (links === null) throw damagedPeriods(`list of tree leaf ${index}`);
    const first = await links.at(1);
    const { entity, scope } = links.list;
    const prev = await entryGenesis(entity, scope);
    const { slot } = leaf;
    const period = first.period;
    const cursor = { index, slot, seq: 1, period, last: 0, prev };
    const isOrdered =
      previous === null ||
      previous.period < period ||
      (previous.period === period && previous.slot < slot);
    if (!isOrdered) {
      const base = this.#base.name;
      report.add(periodProblem(base, period, 'Leaf order', links.list));
    }
    return cursor;
  }

  // Checks the entries of the list up to the end of `period`; the update
  // of its leaf, or null when it has no entry in the period
  async #advanceList(cursor, period, report) {
    const links = await openLinks(this.#files, listFolder(cursor.slot));
    if (links === null) {
      throw damagedPeriods(`list of tree leaf ${cursor.index}`);
    }
    const { list, head } = links;
    const genesis = await entryGenesis(list.entity, list.scope);
    const base = this.#base.name;
    let entry = null;
    cursor.period = Infinity;
    while (cursor.seq <= head.seq) {
      const current = await links.at(cursor.seq);
      if (current.period > period) {
        cursor.period = current.period;
        break;
      }
      const problem = await replayProblem(links, current, cursor, genesis);
      if (problem !== '') {
        const at = current.period;
        report.add(periodProblem(base, at, problem, list, current.seq));
      }
      entry = current;
      cursor.prev = current.hash;
      cursor.last = current.period;
      cursor.seq++;
    }
    if (entry === null) return null;
    const { index, slot } = cursor;
    return { index, slot, seq: entry.seq, hash: entry.hash };
  }

  // Every base period is closed again over a scratch tree, one list at a
  // time; a heap orders the lists by the period of their next entry. A
  // period's leaves go into the tree once all its lists are read. False
  // when the budget ends first
  async #replay(run, budget) {
    const { heap, report } = run;
    for (;;) {
      if (run.period < 0) {
        const waiting = heap.length > 0 ? heap[0].period : Infinity;
        const joining = run.next === null ? Infinity : run.next.period;
        const period = Math.min(waiting, joining);
        if (period > run.limit) return true;
        if (budget.left <= 0 || run.signal?.aborted) return false;
        const isEnded = (level, start) => periodEnd(level, start) <= period;
        await this.#replayFlush(run, isEnded);
        run.period = period;
      }
      const { period } = run;
      const isJoining = run.next !== null && run.next.period === period;
      const isWaiting = heap.length > 0 && heap[0].period === period;
      if (!isJoining && !isWaiting) {
        await this.#replayClose(run);
        continue;
      }
      if (budget.left <= 0 || run.signal?.aborted) return false;
      budget.left--;
      const cursor = isJoining ? await this.#join(run) : heapPop(heap);
      const update = await this.#advanceList(cursor, period, report);
      if (update !== null) {
        run.updates.push(update);
        run.touched.add(Math.floor(update.index / TREE_FAN));
      }
      if (cursor.period !== Infinity) heapPush(heap, cursor);
    }
  }

  async #join(run) {
    const cursor = run.next;
    run.joined++;
    const isLast = run.joined === run.size;
    run.next = isLast
      ? null
      : await this.#enter(run.joined, cursor, run.report);
    return cursor;
  }

  async #replayClose(run) {
    const { scratch, period, joined } = run;
    await scratch.setLeaves(run.updates);
    await scratch.propagate(run.touched, joined);
    const root = await scratch.root(joined);
    const base = this.#base;
    const previous = run.tips.get(base.name) ?? null;
    const node = this.#node;
    const level = base.name;
    const count = joined;
    const signerVersion = versionAt(this.#state.versions, level, period);
    const fields = { node, level, start: period, previous, root, count };
    await this.#replayAdd(run, this.#from, { ...fields, signerVersion });
    run.done = period;
    run.period = -1;
    run.updates = [];
    run.touched = new Set();
  }

  // A record made again: compared with the record kept for its period, and
  // added to the open period of the level above
  async #replayAdd(run, index, body) {
    const level = this.#levels[index];
    const hash = await periodHash(body);
    run.tips.set(level.name, hash);
    const key = `${level.name}:${body.start}`;
    const kept = run.retained.get(key);
    if (kept !== undefined) {
      run.seen.add(key);
      if (kept !== hash) {
        const problem = 'Record differs from the entries';
        run.report.add(periodProblem(level.name, body.start, problem));
      }
    } else if (this.#isRetained(run.live, index, body.start)) {
      const problem = 'Record is missing';
      run.report.add(periodProblem(level.name, body.start, problem));
    }
    if (index === this.#to) return;
    const group = run.groups[index + 1];
    const parent = periodStart(this.#levels[index + 1], body.start);
    if (group.start !== parent) {
      group.start = parent;
      group.bodies = [];
    }
    group.bodies.push(body);
  }

  // A record stays until the level above merges its period
  #isRetained(tips, index, start) {
    if (index === this.#to) return true;
    const parent = this.#levels[index + 1];
    const merged = tips[parent.name]?.start ?? -1;
    return merged < periodStart(parent, start);
  }

  // Makes the larger records that `isDue(level, start)` names, smallest
  // level first, and compares their bodies with those kept beside them
  async #replayFlush(run, isDue) {
    for (let i = this.#from + 1; i <= this.#to; i++) {
      const level = this.#levels[i];
      const group = run.groups[i];
      const { start, bodies } = group;
      if (bodies.length === 0 || !isDue(level, start)) continue;
      group.bodies = [];
      const kept = await this.#readChildren(level.name, start);
      if (kept !== null) await compareChildren(run, bodies, kept);
      else await this.#missingChildren(run, level.name, start);
      const root = await merkleRoot(await recordLeaves(bodies));
      const previous = run.tips.get(level.name) ?? null;
      const node = this.#node;
      const count = bodies.length;
      const { name } = level;
      const signerVersion = versionAt(this.#state.versions, name, start);
      const fields = { node, level: name, start, previous, root, count };
      await this.#replayAdd(run, i, { ...fields, signerVersion });
    }
  }

  // Bodies of a record kept when the check started and still kept now
  async #missingChildren(run, level, start) {
    if (!run.retained.has(`${level}:${start}`)) return;
    const record = await this.#readRecord(level, start);
    if (record === null) return;
    const problem = 'Bodies of the record are missing';
    run.report.add(periodProblem(level, start, problem));
  }

  // A node accepts no entry after its open period, and the appends of a
  // list follow its newest entry there
  async #futureProblem(links, open) {
    const { head, list } = links;
    const newest = await links.at(head.seq);
    const period = Math.max(head.period, newest.period);
    if (period <= open) return null;
    const problem = 'Period from the future';
    return periodProblem(this.#base.name, period, problem, list, head.seq);
  }

  // Lists with entries in a closed period but without a leaf
  async #missingProblem(slot, links, limit) {
    const size = this.#state.size;
    const index = await this.#tree.index(slot);
    if (index >= 0 && index < size) return this.#pathProblem(slot, index);
    const first = await links.at(1);
    if (first.period > limit) return null;
    const problem = 'List is missing from the periods';
    return periodProblem(this.#base.name, first.period, problem, links.list);
  }

  // The leaf of a list and the stored pages above it lead to the root of
  // the newest base record, as a proof does; a close stopped halfway has
  // pages ahead of that record
  async #pathProblem(slot, index) {
    const { size, tips, closing } = this.#state;
    const base = this.#base.name;
    const tip = tips[base];
    if (closing !== undefined || tip === undefined) return null;
    const record = await this.#readRecord(base, tip.start);
    if (record === null) return null;
    const leaf = await this.#tree.leaf(index);
    const path = await this.#tree.path(index, size);
    const hash = await listLeaf(leaf.slot, leaf.hash);
    const { root } = record;
    const proof = { leaf: hash, index, size, path, root };
    if (leaf.slot === slot) {
      const isIncluded = await verifyInclusion(proof);
      if (isIncluded) return null;
    }
    return periodProblem(base, tip.start, 'Leaf is not in the newest record');
  }

  // Every list folder in the order of names, from where a step stopped:
  // lists of other storages are copies and skipped
  async #findStray(run, budget) {
    const files = this.#files;
    const base = this.#base.name;
    const open = periodStart(this.#base, this.#trusted);
    const { report } = run;
    for (; run.prefix < HEX.length; run.prefix++) {
      const items = await files.measure(`${ENTRIES_FOLDER}/${HEX[run.prefix]}`);
      const names = items
        .filter(({ name, kind }) => kind === 'folder' && isDigest(name))
        .map(({ name }) => name)
        .filter((name) => name > run.after)
        .sort();
      for (let j = 0; j < names.length; j++) {
        if (budget.left <= 0 || run.signal?.aborted) return;
        budget.left--;
        const name = names[j];
        run.after = name;
        try {
          const links = await openLinks(files, listFolder(name));
          if (links === null) continue;
          const late = await this.#futureProblem(links, open);
          if (late !== null) report.add(late);
          const missing = await this.#missingProblem(name, links, run.limit);
          if (missing !== null) report.add(missing);
        } catch (error) {
          if (error?.code !== 'ECORRUPT') throw error;
          report.add(periodProblem(base, -1, error.message));
        }
      }
      run.after = '';
    }
    run.phase = 'done';
  }
}

module.exports = {
  PERIOD_TABLE,
  periodLevels,
  periodStart,
  periodEnd,
  periodHash,
  verifyPeriodRecord,
  verifyEntryProof,
  comparePeriodRecords,
  loadPeriods,
  ListTree,
  PeriodChain,
};
