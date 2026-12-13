'use strict';

const { RESERVED_KEYS, isPlainObject, isJson } = require('./format.js');
const { isSegment, canonical, copyJson } = require('./format.js');
const { hasExactKeys, partitionPoint } = require('./format.js');

const TAG_KINDS = {
  $lww: 'lww',
  $counter: 'counter',
  $gset: 'g-set',
  $orset: 'or-set',
  $rwset: 'rw-set',
  $mv: 'mv',
  $rga: 'rga',
};

const KIND_TAGS = {
  lww: '$lww',
  counter: '$counter',
  'g-counter': '$counter',
  'g-set': '$gset',
  'or-set': '$orset',
  'rw-set': '$rwset',
  mv: '$mv',
  rga: '$rga',
};

const KINDS = Object.keys(KIND_TAGS).concat('map');
const SET_KINDS = ['g-set', 'or-set', 'rw-set'];

const CRDT_TAGS = Object.keys(TAG_KINDS);

// Mismatched kinds join deterministically: the higher rank wins
const TAG_RANKS = {
  '': 0,
  $rga: 1,
  $mv: 2,
  $rwset: 3,
  $orset: 4,
  $gset: 5,
  $counter: 6,
  $lww: 7,
};

// Part names of tagged bodies: 'entries' are dot-keyed immutable maps,
// 'dots' are sorted lists of dots
const TAG_PARTS = {
  $orset: { adds: 'entries', removes: 'dots' },
  $rwset: { adds: 'entries', removes: 'entries' },
  $mv: { values: 'entries', removes: 'dots' },
  $rga: { items: 'entries', removes: 'dots' },
};

// Field generation: the latest deletion and content per creation stamp
const GEN_TAG = '$gen';

const CRDT_MAX_DEPTH = 32;

// JSON levels of maps in a state: a generation puts its parts three levels
// below its node (body, parts, part), so a path of CRDT_MAX_DEPTH keys fits
// through the record generation and a few field generations
const CRDT_MAX_NESTING = 40;

const GEN_LEVELS = 3;

// The JSON level of a state's root where it is stored deepest: the delta of
// a journal entry in a segment. Leaf values are checked at their own level
// below it, so whatever a state holds is journaled within the JSON limit
const STATE_LEVEL = 3;

// Concurrent creations a generation keeps, the latest ones: bounds the size
// of a state and the work of every view
const MAX_GEN_PARTS = 256;

const CRDT_NO_CHANGE = Symbol('no change');

const CRDT_NESTED = Symbol('nested map');

const DOT = /^(0|[1-9]\d*):(0|[1-9]\d*)@(.+)$/;

const STAMP_KEY = /^(0|[1-9]\d*):(.+)$/;

const isCrdtTime = (value) => Number.isSafeInteger(value) && value >= 0;

const isReplica = (value) => isSegment(value) && !RESERVED_KEYS.includes(value);

const isDot = (value) => {
  if (typeof value !== 'string') return false;
  const match = DOT.exec(value);
  if (match === null) return false;
  const time = Number(match[1]);
  const seq = Number(match[2]);
  const isCounted = Number.isSafeInteger(time) && Number.isSafeInteger(seq);
  return isCounted && isReplica(match[3]);
};

const createDot = (time, seq, replica) => `${time}:${seq}@${replica}`;

const dotTime = (dot) => Number(dot.slice(0, dot.indexOf(':')));

const parseDot = (dot) => {
  const colon = dot.indexOf(':');
  const at = dot.indexOf('@');
  const time = Number(dot.slice(0, colon));
  const seq = Number(dot.slice(colon + 1, at));
  const replica = dot.slice(at + 1);
  return { time, seq, replica };
};

const compareCrdtText = (a, b) => {
  if (a === b) return 0;
  return a < b ? -1 : 1;
};

const compareParsedDots = (a, b) => {
  if (a.time !== b.time) return a.time - b.time;
  if (a.seq !== b.seq) return a.seq - b.seq;
  return compareCrdtText(a.replica, b.replica);
};

const compareStamps = (a, b) =>
  a.time - b.time || compareCrdtText(a.replica, b.replica);

// A missing stamp is older than every stamp
const isLater = (stamp, than) => {
  if (stamp === null) return false;
  return than === null || compareStamps(stamp, than) > 0;
};

const stampKey = (stamp) => `${stamp.time}:${stamp.replica}`;

const parseStampKey = (key) => {
  const colon = key.indexOf(':');
  const time = Number(key.slice(0, colon));
  const replica = key.slice(colon + 1);
  return { time, replica };
};

const isBornAfter = (born, removed) =>
  removed === null || compareStamps(parseStampKey(born), removed) > 0;

const isCrdtField = (key) =>
  typeof key === 'string' &&
  isJson(key) &&
  !RESERVED_KEYS.includes(key) &&
  !key.startsWith('$');

const crdtField = (map, key) =>
  Object.hasOwn(map, key) ? map[key] : undefined;

const crdtTag = (node) => {
  if (!isPlainObject(node)) return '';
  if (Object.hasOwn(node, GEN_TAG)) return GEN_TAG;
  for (let i = 0; i < CRDT_TAGS.length; i++) {
    if (Object.hasOwn(node, CRDT_TAGS[i])) return CRDT_TAGS[i];
  }
  return '';
};

const isGen = (node) => isPlainObject(node) && Object.hasOwn(node, GEN_TAG);

const isMapNode = (node) => isPlainObject(node) && crdtTag(node) === '';

// Membership in a sorted list of dots by binary search
const hasSorted = (list, item) => {
  const index = partitionPoint(list, (dot) => dot < item);
  return index < list.length && list[index] === item;
};

const diffDots = (source, target) => {
  const added = [];
  for (let i = 0; i < target.length; i++) {
    const dot = target[i];
    if (!hasSorted(source, dot)) added.push(dot);
  }
  return added.length > 0 ? added : null;
};

// Both lists are sorted: merge them in one pass instead of re-sorting
const mergeSorted = (left, right) => {
  const result = [];
  let i = 0;
  let j = 0;
  while (i < left.length && j < right.length) {
    result.push(left[i] < right[j] ? left[i++] : right[j++]);
  }
  while (i < left.length) result.push(left[i++]);
  while (j < right.length) result.push(right[j++]);
  return result;
};

const joinDots = (source, delta) => {
  const missing = diffDots(source, delta);
  return missing === null ? source : mergeSorted(source, missing);
};

// Equal dots must carry equal entries; a forged collision resolves to the
// larger canonical text so every replica keeps the same entry
const pickEntry = (source, delta) => {
  if (source === delta) return source;
  const before = canonical(source);
  const after = canonical(delta);
  return after > before ? delta : source;
};

const joinEntries = (source, delta) => {
  let result = source;
  const keys = Object.keys(delta);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    const entry = delta[key];
    const isKnown = Object.hasOwn(source, key);
    const chosen = isKnown ? pickEntry(source[key], entry) : entry;
    if (isKnown && chosen === source[key]) continue;
    if (result === source) result = { ...source };
    result[key] = chosen;
  }
  return result;
};

const diffGset = (source, target) => {
  const items = source.$gset;
  const added = [];
  for (let i = 0; i < target.$gset.length; i++) {
    const item = target.$gset[i];
    const text = canonical(item);
    const index = partitionPoint(items, (known) => canonical(known) < text);
    const isKnown = index < items.length && canonical(items[index]) === text;
    if (!isKnown) added.push(item);
  }
  return added.length > 0 ? { $gset: added } : CRDT_NO_CHANGE;
};

const joinGset = (source, delta) => {
  const items = source.$gset;
  const added = diffGset(source, delta);
  if (added === CRDT_NO_CHANGE) return source;
  const keyed = items
    .concat(added.$gset)
    .map((item) => [canonical(item), item]);
  keyed.sort((a, b) => compareCrdtText(a[0], b[0]));
  return { $gset: keyed.map((pair) => pair[1]) };
};

// Later time wins, then larger replica id, then larger value: every replica
// picks the same register whatever order deltas arrive in
const compareRegisters = (a, b) => {
  if (a.time !== b.time) return a.time - b.time;
  if (a.replica !== b.replica) return compareCrdtText(a.replica, b.replica);
  return compareCrdtText(canonical(a.value), canonical(b.value));
};

const joinRegister = (source, delta) => {
  const isNewer = compareRegisters(delta.$lww, source.$lww) > 0;
  return isNewer ? delta : source;
};

const countsAbove = (source, target) => {
  let result = null;
  const keys = Object.keys(target);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    const count = target[key];
    const current = crdtField(source, key) ?? 0;
    if (count <= current) continue;
    result ??= {};
    result[key] = count;
  }
  return result;
};

const raiseCounts = (source, delta) => {
  const grown = countsAbove(source, delta);
  return grown === null ? source : { ...source, ...grown };
};

const joinCounter = (source, delta) => {
  const before = source.$counter;
  const after = delta.$counter;
  const inc = raiseCounts(before.inc, after.inc);
  const dec = raiseCounts(before.dec, after.dec);
  const isSame = inc === before.inc && dec === before.dec;
  return isSame ? source : { $counter: { inc, dec } };
};

const joinPart = (type, source, delta) => {
  if (type === 'dots') return joinDots(source, delta);
  return joinEntries(source, delta);
};

const joinStructured = (tag, source, delta) => {
  const parts = TAG_PARTS[tag];
  const before = source[tag];
  const after = delta[tag];
  const body = {};
  let isChanged = false;
  const names = Object.keys(parts);
  for (let i = 0; i < names.length; i++) {
    const name = names[i];
    const joined = joinPart(parts[name], before[name], after[name]);
    body[name] = joined;
    if (joined !== before[name]) isChanged = true;
  }
  return isChanged ? { [tag]: body } : source;
};

const diffEntries = (source, target) => {
  let added = null;
  const keys = Object.keys(target);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    const entry = target[key];
    const isKnown = Object.hasOwn(source, key);
    if (isKnown && pickEntry(source[key], entry) === source[key]) continue;
    added ??= {};
    added[key] = entry;
  }
  return added;
};

const emptyPart = (type) => (type === 'dots' ? [] : {});

const diffStructured = (tag, source, target) => {
  const parts = TAG_PARTS[tag];
  const before = source[tag];
  const after = target[tag];
  const body = {};
  let isChanged = false;
  const names = Object.keys(parts);
  for (let i = 0; i < names.length; i++) {
    const name = names[i];
    const type = parts[name];
    const isDots = type === 'dots';
    const differ = isDots ? diffDots : diffEntries;
    const added = differ(before[name], after[name]);
    if (added !== null) isChanged = true;
    body[name] = added ?? emptyPart(type);
  }
  return isChanged ? { [tag]: body } : CRDT_NO_CHANGE;
};

const diffCounter = (source, target) => {
  const before = source.$counter;
  const after = target.$counter;
  const inc = countsAbove(before.inc, after.inc);
  const dec = countsAbove(before.dec, after.dec);
  if (inc === null && dec === null) return CRDT_NO_CHANGE;
  return { $counter: { inc: inc ?? {}, dec: dec ?? {} } };
};

const sumCounts = (counts) => {
  let sum = 0;
  const keys = Object.keys(counts);
  for (let i = 0; i < keys.length; i++) sum += counts[keys[i]];
  return sum;
};

const exactCount = (counts) => {
  let sum = 0n;
  for (const value of Object.values(counts)) sum += BigInt(value);
  return sum;
};

const counterValue = (body) => {
  const positive = sumCounts(body.inc);
  const negative = sumCounts(body.dec);
  if (Number.isSafeInteger(positive) && Number.isSafeInteger(negative)) {
    return positive - negative;
  }
  const total = Number(exactCount(body.inc) - exactCount(body.dec));
  if (!Number.isSafeInteger(total)) throw new RangeError('Counter overflow');
  return total;
};

// Visible values grouped by canonical text: Map text -> { value, dots }
const addVisible = (visible, value, dot) => {
  const text = canonical(value);
  const known = visible.get(text);
  if (known === undefined) visible.set(text, { value, dots: [dot] });
  else known.dots.push(dot);
};

const visibleUnremoved = (entries, removes) => {
  const visible = new Map();
  const dots = Object.keys(entries);
  for (let i = 0; i < dots.length; i++) {
    const dot = dots[i];
    if (!hasSorted(removes, dot)) addVisible(visible, entries[dot], dot);
  }
  return visible;
};

const rwsetRemoved = (body) => {
  const removed = new Map();
  const dots = Object.keys(body.removes);
  for (let i = 0; i < dots.length; i++) {
    const dot = dots[i];
    const text = canonical(body.removes[dot]);
    const list = removed.get(text);
    if (list === undefined) removed.set(text, [dot]);
    else list.push(dot);
  }
  return removed;
};

// Remove wins: an add shows its value only if it observed every remove
const coversAll = (covers, removes) => {
  if (removes === undefined) return true;
  for (let i = 0; i < removes.length; i++) {
    if (!hasSorted(covers, removes[i])) return false;
  }
  return true;
};

const rwsetVisible = (body, removed) => {
  const visible = new Map();
  const dots = Object.keys(body.adds);
  for (let i = 0; i < dots.length; i++) {
    const dot = dots[i];
    const add = body.adds[dot];
    const text = canonical(add.value);
    if (coversAll(add.covers, removed.get(text))) {
      addVisible(visible, add.value, dot);
    }
  }
  return visible;
};

const gsetVisible = (body) => {
  const visible = new Map();
  for (let i = 0; i < body.length; i++) {
    const value = body[i];
    visible.set(canonical(value), { value, dots: [] });
  }
  return visible;
};

const setVisible = (tag, body) => {
  if (tag === '$gset') return gsetVisible(body);
  if (tag === '$orset') return visibleUnremoved(body.adds, body.removes);
  return rwsetVisible(body, rwsetRemoved(body));
};

const sortedCrdtValues = (visible) => {
  const texts = Array.from(visible.keys()).sort();
  const values = new Array(texts.length);
  for (let i = 0; i < texts.length; i++) {
    values[i] = visible.get(texts[i]).value;
  }
  return values;
};

const sortChildren = (children, parsed) => {
  const byDot = (a, b) => compareParsedDots(parsed.get(a), parsed.get(b));
  for (const list of children.values()) list.sort(byDot);
};

// Items form a tree by `after`; siblings go newest first. Items whose
// parent has not arrived are unreachable from the root and stay hidden
const rgaSequence = (body) => {
  const children = new Map();
  const parsed = new Map();
  const ids = Object.keys(body.items);
  for (let i = 0; i < ids.length; i++) {
    const id = ids[i];
    const after = body.items[id].after;
    const parent = after === null ? '' : after;
    const list = children.get(parent);
    if (list === undefined) children.set(parent, [id]);
    else list.push(id);
    parsed.set(id, parseDot(id));
  }
  sortChildren(children, parsed);
  const sequence = [];
  const stack = (children.get('') ?? []).slice();
  while (stack.length > 0) {
    const id = stack.pop();
    if (!hasSorted(body.removes, id)) {
      sequence.push({ id, value: body.items[id].value });
    }
    const list = children.get(id);
    if (list !== undefined) {
      for (let i = 0; i < list.length; i++) stack.push(list[i]);
    }
  }
  return sequence;
};

const latestDot = (dots) => {
  let latest = 0;
  for (let i = 0; i < dots.length; i++) {
    const time = dotTime(dots[i]);
    if (time > latest) latest = time;
  }
  return latest;
};

const latestStructured = (tag, body) => {
  let latest = 0;
  const parts = TAG_PARTS[tag];
  const names = Object.keys(parts);
  for (let i = 0; i < names.length; i++) {
    const part = body[names[i]];
    const dots = parts[names[i]] === 'dots' ? part : Object.keys(part);
    const time = latestDot(dots);
    if (time > latest) latest = time;
  }
  return latest;
};

const isDotList = (list) => {
  if (!Array.isArray(list)) return false;
  for (let i = 0; i < list.length; i++) {
    if (!isDot(list[i])) return false;
    if (i > 0 && list[i - 1] >= list[i]) return false;
  }
  return true;
};

const isCounterSide = (counts) => {
  if (!isPlainObject(counts)) return false;
  const keys = Object.keys(counts);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    const count = counts[key];
    const isCount = Number.isSafeInteger(count) && count > 0;
    if (!isReplica(key) || !isCount) return false;
  }
  return true;
};

// Leaf checks take the JSON level of what they check within a stored state
const isJsonEntry = (entry, level) =>
  entry !== undefined && isJson(entry, level);

const isValueEntry = (entry, id, level) => isJsonEntry(entry, level);

const isRwAdd = (entry, id, level) => {
  const isShaped = hasExactKeys(entry, ['value', 'covers']);
  const isValue = isShaped && isJsonEntry(entry.value, level + 1);
  return isValue && isDotList(entry.covers);
};

const isRgaItem = (entry, id, level) => {
  if (!hasExactKeys(entry, ['value', 'after'])) return false;
  const isAnchor =
    entry.after === null ||
    (isDot(entry.after) &&
      compareParsedDots(parseDot(entry.after), parseDot(id)) < 0);
  return isAnchor && isJsonEntry(entry.value, level + 1);
};

const ENTRY_CHECKS = {
  $orset: { adds: isValueEntry },
  $rwset: { adds: isRwAdd, removes: isValueEntry },
  $mv: { values: isValueEntry },
  $rga: { items: isRgaItem },
};

const isDotEntries = (entries, isEntry, level) => {
  if (!isPlainObject(entries)) return false;
  const keys = Object.keys(entries);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    if (!isDot(key) || !isEntry(entries[key], key, level + 1)) return false;
  }
  return true;
};

const isStructured = (tag, body, level) => {
  const parts = TAG_PARTS[tag];
  const names = Object.keys(parts);
  if (!hasExactKeys(body, names)) return false;
  for (let i = 0; i < names.length; i++) {
    const name = names[i];
    const part = body[name];
    const isDots = parts[name] === 'dots';
    const isValid = isDots
      ? isDotList(part)
      : isDotEntries(part, ENTRY_CHECKS[tag][name], level + 1);
    if (!isValid) return false;
  }
  return true;
};

const isGset = (items, level) => {
  if (!Array.isArray(items)) return false;
  let previous = '';
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (!isJsonEntry(item, level + 1)) return false;
    const text = canonical(item);
    if (i > 0 && previous >= text) return false;
    previous = text;
  }
  return true;
};

const isLwwBody = (body, level) => {
  if (!hasExactKeys(body, ['value', 'time', 'replica'])) return false;
  const isStamped = isCrdtTime(body.time) && isReplica(body.replica);
  return isStamped && isJsonEntry(body.value, level + 1);
};

const isCounterBody = (body) => {
  const isShaped = hasExactKeys(body, ['inc', 'dec']);
  return isShaped && isCounterSide(body.inc) && isCounterSide(body.dec);
};

const structuredOps = (tag, materialize) => ({
  join: (source, delta) => joinStructured(tag, source, delta),
  diff: (source, target) => diffStructured(tag, source, target),
  materialize,
  latest: (body) => latestStructured(tag, body),
  isBody: (body, level) => isStructured(tag, body, level),
});

// Each tag's operations: join and diff take whole leaves, the rest take
// bodies. The structured tags share generic ones driven by TAG_PARTS
const LEAF_OPS = {
  $lww: {
    join: joinRegister,
    diff: (source, target) =>
      joinRegister(source, target) === source ? CRDT_NO_CHANGE : target,
    materialize: (body) => body.value,
    latest: (body) => body.time,
    isBody: isLwwBody,
  },
  $counter: {
    join: joinCounter,
    diff: diffCounter,
    materialize: counterValue,
    latest: () => 0,
    isBody: isCounterBody,
  },
  $gset: {
    join: joinGset,
    diff: diffGset,
    materialize: (body) => body.slice(),
    latest: () => 0,
    isBody: isGset,
  },
  $orset: structuredOps('$orset', (body) =>
    sortedCrdtValues(setVisible('$orset', body)),
  ),
  $rwset: structuredOps('$rwset', (body) =>
    sortedCrdtValues(setVisible('$rwset', body)),
  ),
  $mv: structuredOps('$mv', (body) =>
    sortedCrdtValues(visibleUnremoved(body.values, body.removes)),
  ),
  $rga: structuredOps('$rga', (body) =>
    rgaSequence(body).map((entry) => entry.value),
  ),
};

const keptParts = (parts, removed) => {
  let kept = parts;
  const borns = Object.keys(parts);
  for (let i = 0; i < borns.length; i++) {
    const born = borns[i];
    if (isBornAfter(born, removed)) continue;
    if (kept === parts) kept = { ...parts };
    delete kept[born];
  }
  return kept;
};

// A generation keeps its MAX_GEN_PARTS latest parts: more raise the
// deletion to the born stamp of the latest part beyond them, a deletion any
// writer could have sent, so the join stays a join and the bound holds
const boundGen = (removed, parts) => {
  const borns = Object.keys(parts);
  if (borns.length <= MAX_GEN_PARTS) return { removed, parts };
  const stamps = borns.map(parseStampKey);
  stamps.sort((a, b) => compareStamps(b, a));
  const edge = stamps[MAX_GEN_PARTS];
  return { removed: edge, parts: keptParts(parts, edge) };
};

// The latest deletion wins and parts join per creation stamp; a part born
// no later than the deletion is dropped, so every replica keeps the same
const joinGen = (source, delta, mergeMaps) => {
  const before = source.$gen;
  const after = delta.$gen;
  const isRaised = isLater(after.removed, before.removed);
  const removed = isRaised ? after.removed : before.removed;
  const base = keptParts(before.parts, removed);
  const parts = mergeMaps(base, keptParts(after.parts, removed));
  if (!isRaised && parts === before.parts) return source;
  return { $gen: boundGen(removed, parts) };
};

// Two maps join field by field: the caller recurses on CRDT_NESTED. A
// generation retires plain content, written by edits that saw no deletion
const joinNode = (source, delta, mergeMaps) => {
  const isSourceGen = isGen(source);
  const isDeltaGen = isGen(delta);
  if (isSourceGen && isDeltaGen) return joinGen(source, delta, mergeMaps);
  if (isSourceGen) return source;
  if (isDeltaGen) return delta;
  const sourceTag = crdtTag(source);
  const deltaTag = crdtTag(delta);
  if (sourceTag === deltaTag) {
    if (sourceTag === '') return CRDT_NESTED;
    return LEAF_OPS[sourceTag].join(source, delta);
  }
  return TAG_RANKS[deltaTag] > TAG_RANKS[sourceTag] ? delta : source;
};

// Copy on write: unchanged map is returned as is, so callers can see growth
const mergeCrdtMaps = (source, delta) => {
  let result = source;
  const keys = Object.keys(delta);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    const before = crdtField(source, key);
    const value = delta[key];
    const isNew = before === undefined;
    let joined = isNew ? value : joinNode(before, value, mergeCrdtMaps);
    if (joined === CRDT_NESTED) joined = mergeCrdtMaps(before, value);
    if (joined === before) continue;
    if (result === source) result = { ...source };
    result[key] = joined;
  }
  return result;
};

const merge = (source, delta) => {
  if (!isMapNode(delta)) return source;
  const base = isMapNode(source) ? source : {};
  return mergeCrdtMaps(base, delta);
};

// A later deletion ships alone: parts it drops need nothing
const diffGen = (source, target, diffMaps) => {
  const before = source.$gen;
  const after = target.$gen;
  const isRaised = isLater(after.removed, before.removed);
  const floor = isRaised ? after.removed : before.removed;
  const parts = diffMaps(before.parts, keptParts(after.parts, floor));
  const isChanged = Object.keys(parts).length > 0;
  if (!isRaised && !isChanged) return CRDT_NO_CHANGE;
  const removed = isRaised ? after.removed : null;
  return { $gen: { removed, parts } };
};

// Mismatched kinds, and a generation against plain content, ship whole
// unless the join keeps the source
const diffNode = (source, target) => {
  const tag = crdtTag(source);
  if (tag === GEN_TAG || tag !== crdtTag(target)) {
    const isKnown = joinNode(source, target, mergeCrdtMaps) === source;
    return isKnown ? CRDT_NO_CHANGE : target;
  }
  return tag === '' ? CRDT_NESTED : LEAF_OPS[tag].diff(source, target);
};

const diffCrdtMaps = (source, target) => {
  const delta = {};
  const keys = Object.keys(target);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    const value = target[key];
    const before = crdtField(source, key);
    const isPair = isGen(before) && isGen(value);
    let change = value;
    if (isPair) change = diffGen(before, value, diffCrdtMaps);
    else if (before !== undefined) change = diffNode(before, value);
    if (change === CRDT_NESTED) {
      const nested = diffCrdtMaps(before, value);
      const isEmpty = Object.keys(nested).length === 0;
      change = isEmpty ? CRDT_NO_CHANGE : nested;
    }
    if (change !== CRDT_NO_CHANGE) delta[key] = change;
  }
  return delta;
};

const diff = (source, target) => {
  const before = isMapNode(source) ? source : {};
  const after = isMapNode(target) ? target : {};
  return diffCrdtMaps(before, after);
};

const foldCounts = (target, counts) => {
  const keys = Object.keys(counts);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    const count = counts[key];
    if (count > (crdtField(target, key) ?? 0)) target[key] = count;
  }
};

const foldCounter = (leaves) => {
  const inc = {};
  const dec = {};
  for (let i = 0; i < leaves.length; i++) {
    const body = leaves[i].$counter;
    foldCounts(inc, body.inc);
    foldCounts(dec, body.dec);
  }
  return { $counter: { inc, dec } };
};

const foldGset = (leaves) => {
  const items = new Map();
  for (let i = 0; i < leaves.length; i++) {
    const body = leaves[i].$gset;
    for (let j = 0; j < body.length; j++) {
      const item = body[j];
      items.set(canonical(item), item);
    }
  }
  const texts = Array.from(items.keys()).sort(compareCrdtText);
  return { $gset: texts.map((text) => items.get(text)) };
};

const foldEntries = (target, entries) => {
  const keys = Object.keys(entries);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    const entry = entries[key];
    const known = crdtField(target, key);
    target[key] = known === undefined ? entry : pickEntry(known, entry);
  }
};

const foldStructured = (tag, leaves) => {
  const parts = TAG_PARTS[tag];
  const names = Object.keys(parts);
  const body = {};
  for (let i = 0; i < names.length; i++) {
    const name = names[i];
    const isDots = parts[name] === 'dots';
    const folded = isDots ? new Set() : {};
    for (let j = 0; j < leaves.length; j++) {
      const part = leaves[j][tag][name];
      if (!isDots) foldEntries(folded, part);
      else for (let k = 0; k < part.length; k++) folded.add(part[k]);
    }
    body[name] = isDots ? Array.from(folded).sort() : folded;
  }
  return { [tag]: body };
};

const foldRegister = (leaves) => leaves.reduce(joinRegister);

// Several leaves join in one pass into one accumulator: the highest-ranked
// kind wins, as in a join of each pair, and its bodies merge
const joinLeaves = (leaves) => {
  if (leaves.length === 1) return leaves[0];
  let tag = '';
  for (let i = 0; i < leaves.length; i++) {
    const leafTag = crdtTag(leaves[i]);
    if (TAG_RANKS[leafTag] > TAG_RANKS[tag]) tag = leafTag;
  }
  const same = leaves.filter((leaf) => crdtTag(leaf) === tag);
  if (same.length === 1) return same[0];
  if (tag === '$lww') return foldRegister(same);
  if (tag === '$counter') return foldCounter(same);
  if (tag === '$gset') return foldGset(same);
  return foldStructured(tag, same);
};

const joinContents = (nodes) => {
  const leaves = nodes.filter((node) => !isMapNode(node));
  if (leaves.length > 0) return joinLeaves(leaves);
  let map = nodes[0];
  for (let i = 1; i < nodes.length; i++) map = mergeCrdtMaps(map, nodes[i]);
  return map;
};

const groupPart = (group, born, node) => {
  const nodes = group.parts.get(born);
  if (nodes === undefined) group.parts.set(born, [node]);
  else nodes.push(node);
};

// A plain node joins the part it came from; a generation brings its own
// deletion and parts
const groupNode = (group, born, node) => {
  if (!isGen(node)) return void groupPart(group, born, node);
  const { removed, parts } = node.$gen;
  if (isLater(removed, group.removed)) group.removed = removed;
  const borns = Object.keys(parts);
  for (let i = 0; i < borns.length; i++) {
    groupPart(group, borns[i], parts[borns[i]]);
  }
};

// Leaves of several parts join; maps join key by key, each plain node
// lifted into the part it came from: a deletion in one part then retires
// only the content of another that is older than the deletion. Each node
// is grouped once and each group joined once, so the view stays linear
const combineParts = (parts, borns) => {
  const contents = borns.map((born) => parts[born]);
  const leaves = contents.filter((content) => !isMapNode(content));
  if (leaves.length > 0) return joinLeaves(leaves);
  const groups = new Map();
  for (let i = 0; i < borns.length; i++) {
    const born = borns[i];
    const map = contents[i];
    const keys = Object.keys(map);
    for (let j = 0; j < keys.length; j++) {
      const key = keys[j];
      let group = groups.get(key);
      if (group === undefined) {
        group = { removed: null, parts: new Map() };
        groups.set(key, group);
      }
      groupNode(group, born, map[key]);
    }
  }
  const result = {};
  for (const [key, group] of groups) {
    const kept = {};
    for (const [born, nodes] of group.parts) {
      if (isBornAfter(born, group.removed)) kept[born] = nodes;
    }
    const { removed, parts } = boundGen(group.removed, kept);
    const joined = {};
    const borns = Object.keys(parts);
    for (let i = 0; i < borns.length; i++) {
      joined[borns[i]] = joinContents(parts[borns[i]]);
    }
    result[key] = { $gen: { removed, parts: joined } };
  }
  return result;
};

// What a generation shows: null when every part is retired
const genContent = (node) => {
  const { parts } = node.$gen;
  const borns = Object.keys(parts);
  if (borns.length === 0) return null;
  if (borns.length === 1) return parts[borns[0]];
  return combineParts(parts, borns);
};

// The node a reader sees: null for an absent or retired one
const viewOf = (node) => {
  if (node === undefined) return null;
  return isGen(node) ? genContent(node) : node;
};

const materialize = (state) => {
  if (isGen(state)) {
    const content = genContent(state);
    return content === null ? undefined : materialize(content);
  }
  const tag = crdtTag(state);
  if (tag !== '') return LEAF_OPS[tag].materialize(state[tag]);
  if (!isPlainObject(state)) return state;
  const result = {};
  const keys = Object.keys(state);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    const node = state[key];
    const value = materialize(node);
    if (value !== undefined) result[key] = value;
  }
  return result;
};

const latestTime = (state) => {
  if (isGen(state)) {
    const { removed, parts } = state.$gen;
    let latest = removed === null ? 0 : removed.time;
    const borns = Object.keys(parts);
    for (let i = 0; i < borns.length; i++) {
      const born = borns[i];
      const bornTime = parseStampKey(born).time;
      const time = Math.max(bornTime, latestTime(parts[born]));
      if (time > latest) latest = time;
    }
    return latest;
  }
  const tag = crdtTag(state);
  if (tag !== '') return LEAF_OPS[tag].latest(state[tag]);
  if (!isPlainObject(state)) return 0;
  let latest = 0;
  const keys = Object.keys(state);
  for (let i = 0; i < keys.length; i++) {
    const time = latestTime(state[keys[i]]);
    if (time > latest) latest = time;
  }
  return latest;
};

const kindOf = (node) => {
  const view = viewOf(node);
  const tag = crdtTag(view);
  if (tag !== '') return TAG_KINDS[tag];
  return isPlainObject(view) ? 'map' : undefined;
};

const checkCrdtStamp = (stamp) => {
  const isStamp = isPlainObject(stamp) && isCrdtTime(stamp.time);
  if (!isStamp || !isReplica(stamp.replica)) {
    throw new TypeError('Invalid CRDT stamp');
  }
};

const checkCrdtPath = (path) => {
  if (!Array.isArray(path) || path.length > CRDT_MAX_DEPTH) {
    throw new TypeError('CRDT path must be an array');
  }
  for (let i = 0; i < path.length; i++) {
    if (!isCrdtField(path[i])) {
      throw new TypeError(`Invalid CRDT field name at ${i}`);
    }
  }
};

const checkCrdtValues = (values) => {
  if (!Array.isArray(values) || !isJson(values)) {
    throw new TypeError('CRDT values must be a JSON array');
  }
};

// The node a reader sees at the path, null when there is none
const crdtNodeAt = (state, path) => {
  let node = state ?? {};
  for (let i = 0; i < path.length; i++) {
    if (!isMapNode(node)) throw new TypeError('CRDT path crosses a leaf');
    node = viewOf(crdtField(node, path[i]));
    if (node === null) break;
  }
  return node;
};

const bodyOf = (node, tag) => {
  if (node === null) return null;
  if (crdtTag(node) !== tag) throw new TypeError('CRDT field kind mismatch');
  return node[tag];
};

const crdtBodyAt = (state, path, tag) => bodyOf(crdtNodeAt(state, path), tag);

const removalOf = (node, stamp) => {
  if (node === undefined) return null;
  const removed = { time: stamp.time, replica: stamp.replica };
  return { $gen: { removed, parts: {} } };
};

// An edit goes into every part on its path, each a generation the writer
// saw; where none is left it starts one at its own stamp. A write is null
// for a deletion, else a function of the node it lands on
const routeWrite = (node, path, index, write, stamp) => {
  const isEnd = index === path.length;
  if (isEnd && write === null) return removalOf(node, stamp);
  if (isGen(node)) {
    const { parts } = node.$gen;
    const known = Object.keys(parts);
    const borns = known.length > 0 ? known : [stampKey(stamp)];
    const delta = {};
    let isChanged = false;
    for (let i = 0; i < borns.length; i++) {
      const born = borns[i];
      const part = crdtField(parts, born);
      const change = routeWrite(part, path, index, write, stamp);
      if (change === null) continue;
      delta[born] = change;
      isChanged = true;
    }
    return isChanged ? { $gen: { removed: null, parts: delta } } : null;
  }
  if (isEnd) return write(node);
  if (node !== undefined && !isMapNode(node)) {
    throw new TypeError('CRDT path crosses a leaf');
  }
  const key = path[index];
  const child = node === undefined ? undefined : crdtField(node, key);
  const delta = routeWrite(child, path, index + 1, write, stamp);
  return delta === null ? null : { [key]: delta };
};

// A write nests as deep as the state it lands in, so a delta within the
// limit keeps the joined state within it
const isWithinNesting = (map, depth) => {
  if (depth > CRDT_MAX_NESTING) return false;
  const isNodeWithin = (node, level) => {
    if (isMapNode(node)) return isWithinNesting(node, level);
    if (!isGen(node)) return isJson(node, STATE_LEVEL + level);
    const { parts } = node.$gen;
    const borns = Object.keys(parts);
    for (let i = 0; i < borns.length; i++) {
      if (!isNodeWithin(parts[borns[i]], level + GEN_LEVELS)) return false;
    }
    return true;
  };
  const keys = Object.keys(map);
  for (let i = 0; i < keys.length; i++) {
    if (!isNodeWithin(map[keys[i]], depth + 1)) return false;
  }
  return true;
};

const checkNesting = (delta) => {
  if (!isWithinNesting(delta, 0)) throw new TypeError('CRDT state too deep');
  return delta;
};

const routeAt = (state, path, write, stamp) => {
  const delta = routeWrite(state ?? {}, path, 0, write, stamp) ?? {};
  return checkNesting(delta);
};

const constantWrite = (leaf) => (leaf === null ? null : () => leaf);

const createDots = (stamp) => {
  let seq = 0;
  return () => createDot(stamp.time, seq++, stamp.replica);
};

// Map text -> value copied from that text, keys in canonical order
const uniqueCrdtValues = (values) => {
  const texts = Array.from(new Set(values.map(canonical))).sort();
  return new Map(texts.map((text) => [text, JSON.parse(text)]));
};

const changeLww = (body, value, context) => {
  if (!isJson(value)) throw new TypeError('LWW value must be JSON');
  const text = canonical(value);
  if (body !== null && canonical(body.value) === text) return null;
  const { time, replica } = context.stamp;
  return { $lww: { value: JSON.parse(text), time, replica } };
};

const counterDelta = (body, amount, replica) => {
  if (amount === 0) return null;
  const side = amount < 0 ? 'dec' : 'inc';
  const counts = body === null ? {} : body[side];
  const current = crdtField(counts, replica) ?? 0;
  const count = current + Math.abs(amount);
  if (!Number.isSafeInteger(count)) throw new RangeError('Counter overflow');
  const counter = { inc: {}, dec: {} };
  counter[side] = { [replica]: count };
  return { $counter: counter };
};

const counterBodyOf = (node) =>
  crdtTag(node) === '$counter' ? node.$counter : null;

// Each part keeps its own counts, so a write raises the counts of the part
// it lands on: joined parts then never count an increment twice
const counterWrite = (amount, replica) => (node) =>
  counterDelta(counterBodyOf(node), amount, replica);

const changeCounter = (body, value, context) => {
  if (!Number.isSafeInteger(value)) {
    throw new TypeError('Counter value must be a safe integer');
  }
  const current = body === null ? 0 : counterValue(body);
  const amount = value - current;
  if (amount === 0) {
    const empty = { $counter: { inc: {}, dec: {} } };
    return body === null ? constantWrite(empty) : null;
  }
  if (amount < 0 && context.kind === 'g-counter') {
    throw new RangeError('G-Counter cannot decrease');
  }
  return counterWrite(amount, context.stamp.replica);
};

const setLeaf = (tag, body, adds, removes, nextDot) => {
  if (adds.size === 0 && removes.length === 0) return null;
  if (tag === '$gset') return { $gset: Array.from(adds.values()) };
  const added = {};
  if (tag === '$orset') {
    for (const value of adds.values()) added[nextDot()] = value;
    return { $orset: { adds: added, removes: removes.toSorted() } };
  }
  const removed = body === null || adds.size === 0 ? null : rwsetRemoved(body);
  for (const [text, value] of adds) {
    const covers = (removed?.get(text) ?? []).toSorted();
    added[nextDot()] = { value, covers };
  }
  const removing = {};
  for (let i = 0; i < removes.length; i++) {
    removing[nextDot()] = removes[i];
  }
  return { $rwset: { adds: added, removes: removing } };
};

// Removal targets for observed-remove sets are the visible add dots, for
// remove-wins sets they are the values themselves
const removalsOf = (tag, entries) => {
  const removes = [];
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (tag === '$rwset') {
      removes.push(entry.value);
      continue;
    }
    for (let j = 0; j < entry.dots.length; j++) removes.push(entry.dots[j]);
  }
  return removes;
};

const changeSet = (body, values, context) => {
  const { tag } = context;
  checkCrdtValues(values);
  const target = uniqueCrdtValues(values);
  const visible = body === null ? new Map() : setVisible(tag, body);
  const adds = new Map();
  for (const [text, value] of target) {
    if (!visible.has(text)) adds.set(text, value);
  }
  const leaving = [];
  for (const [text, entry] of visible) {
    if (!target.has(text)) leaving.push(entry);
  }
  if (tag === '$gset' && leaving.length > 0) {
    throw new RangeError('G-Set values cannot be removed');
  }
  if (body === null && target.size === 0) {
    if (tag === '$gset') return { $gset: [] };
    return { [tag]: { adds: {}, removes: tag === '$orset' ? [] : {} } };
  }
  const removes = removalsOf(tag, leaving);
  return setLeaf(tag, body, adds, removes, context.nextDot);
};

const changeMv = (body, values, context) => {
  checkCrdtValues(values);
  const target = uniqueCrdtValues(values);
  const visible =
    body === null ? new Map() : visibleUnremoved(body.values, body.removes);
  let isSame = target.size === visible.size;
  for (const text of target.keys()) {
    if (!visible.has(text)) isSame = false;
  }
  if (isSame && body !== null) return null;
  const removes = removalsOf('$mv', Array.from(visible.values())).sort();
  const added = {};
  for (const value of target.values()) added[context.nextDot()] = value;
  return { $mv: { values: added, removes } };
};

// Inserted items chain after the anchor, each parsed from its canonical text
const rgaItems = (anchor, texts, nextDot) => {
  const items = {};
  let after = anchor;
  for (let i = 0; i < texts.length; i++) {
    const id = nextDot();
    items[id] = { value: JSON.parse(texts[i]), after };
    after = id;
  }
  return items;
};

const changeRga = (body, values, context) => {
  checkCrdtValues(values);
  if (body === null && !values.length) {
    return { $rga: { items: {}, removes: [] } };
  }
  const sequence = body === null ? [] : rgaSequence(body);
  const before = sequence.map((entry) => canonical(entry.value));
  const after = values.map((value) => canonical(value));
  const limit = Math.min(before.length, after.length);
  let prefix = 0;
  while (prefix < limit && before[prefix] === after[prefix]) prefix++;
  let suffix = 0;
  while (suffix < limit - prefix) {
    const left = before[before.length - 1 - suffix];
    const right = after[after.length - 1 - suffix];
    if (left !== right) break;
    suffix++;
  }
  const removed = sequence.slice(prefix, sequence.length - suffix);
  const inserted = after.slice(prefix, after.length - suffix);
  if (removed.length === 0 && inserted.length === 0) return null;
  const anchor = prefix > 0 ? sequence[prefix - 1].id : null;
  const items = rgaItems(anchor, inserted, context.nextDot);
  const removes = removed.map((entry) => entry.id).sort();
  return { $rga: { items, removes } };
};

const writeOf = (changeLeaf) => (body, value, context) =>
  constantWrite(changeLeaf(body, value, context));

// Each kind's change gives null or a write for routeWrite
const LEAF_WRITES = {
  lww: writeOf(changeLww),
  counter: changeCounter,
  'g-counter': changeCounter,
  'g-set': writeOf(changeSet),
  'or-set': writeOf(changeSet),
  'rw-set': writeOf(changeSet),
  mv: writeOf(changeMv),
  rga: writeOf(changeRga),
};

const createEmptyMap = () => ({});

// Each field changes on its own path; their deltas join into one
const changeMap = (state, path, map, value, stamp, changeField) => {
  if (!isPlainObject(value) || !isJson(value)) {
    throw new TypeError('Map value must be a JSON object');
  }
  if (map !== null && !isMapNode(map)) {
    throw new TypeError('CRDT field kind mismatch');
  }
  const before = map ?? {};
  const isCreated = map === null;
  let delta = isCreated ? routeAt(state, path, createEmptyMap, stamp) : {};
  const keys = new Set(Object.keys(before).concat(Object.keys(value)));
  for (const key of keys) {
    if (!isCrdtField(key)) throw new TypeError('Invalid map field');
    const next = crdtField(value, key);
    const previous = crdtField(before, key);
    const kind = kindOf(previous) ?? (isPlainObject(next) ? 'map' : 'lww');
    const field = path.concat(key);
    delta = merge(delta, changeField(state, field, kind, next, stamp));
  }
  return delta;
};

const createCrdtContext = (kind, stamp) => {
  checkCrdtStamp(stamp);
  const tag = KIND_TAGS[kind] ?? '';
  const nextDot = createDots(stamp);
  return { kind, tag, stamp, nextDot };
};

const change = (state, path, kind, value, stamp) => {
  checkCrdtPath(path);
  if (!KINDS.includes(kind)) throw new TypeError(`Unknown CRDT kind ${kind}`);
  const context = createCrdtContext(kind, stamp);
  const node = crdtNodeAt(state, path);
  if (value === undefined) {
    if (node === null) return {};
    return routeAt(state, path, null, stamp);
  }
  if (kind === 'map') {
    return changeMap(state, path, node, value, stamp, change);
  }
  const body = bodyOf(node, context.tag);
  const write = LEAF_WRITES[kind](body, value, context);
  return write === null ? {} : routeAt(state, path, write, stamp);
};

const checkSetKind = (kind) => {
  if (!SET_KINDS.includes(kind)) {
    throw new TypeError(`Unknown CRDT kind ${kind}`);
  }
};

const setAdd = (state, path, kind, values, stamp) => {
  checkCrdtPath(path);
  checkSetKind(kind);
  const { tag, nextDot } = createCrdtContext(kind, stamp);
  const body = crdtBodyAt(state, path, tag);
  checkCrdtValues(values);
  const adds = uniqueCrdtValues(values);
  // Removable sets record a fresh add even if the value is already visible.
  if (tag === '$gset' && body !== null) {
    for (const value of body) adds.delete(canonical(value));
  }
  const leaf = setLeaf(tag, body, adds, [], nextDot);
  return leaf === null ? {} : routeAt(state, path, () => leaf, stamp);
};

const setRemove = (state, path, kind, values, stamp) => {
  checkCrdtPath(path);
  checkSetKind(kind);
  if (kind === 'g-set') throw new RangeError('G-Set values cannot be removed');
  const { tag, nextDot } = createCrdtContext(kind, stamp);
  const body = crdtBodyAt(state, path, tag);
  checkCrdtValues(values);
  const target = uniqueCrdtValues(values);
  // Remove-wins sets record removals even for values not currently visible.
  let removes;
  if (tag === '$rwset') {
    removes = [...target.values()];
  } else {
    const leaving = [];
    if (body !== null) {
      for (const [text, entry] of setVisible(tag, body)) {
        if (target.has(text)) leaving.push(entry);
      }
    }
    removes = removalsOf(tag, leaving);
  }
  const leaf = setLeaf(tag, body, new Map(), removes, nextDot);
  return leaf === null ? {} : routeAt(state, path, () => leaf, stamp);
};

const rgaInsert = (state, path, index, values, stamp) => {
  checkCrdtPath(path);
  checkCrdtValues(values);
  const { nextDot } = createCrdtContext('rga', stamp);
  const body = crdtBodyAt(state, path, '$rga');
  const sequence = body === null ? [] : rgaSequence(body);
  if (!Number.isSafeInteger(index) || index < 0 || index > sequence.length) {
    throw new RangeError('RGA index out of range');
  }
  if (values.length === 0) return {};
  const anchor = index > 0 ? sequence[index - 1].id : null;
  const items = rgaItems(anchor, values.map(canonical), nextDot);
  const leaf = { $rga: { items, removes: [] } };
  return routeAt(state, path, () => leaf, stamp);
};

// A mutable record state is { fields }: a generation whose parts are the
// record's creations. A creation starts a part at its own stamp, a deletion
// raises the removal stamp, and an edit lands in the parts its writer saw,
// so a creation and a deletion compete by stamp and an edit dies with the
// creations it saw
const emptyMutable = () => ({});

const isPresent = (state) => {
  const { fields } = state;
  return isGen(fields) && Object.keys(fields.$gen.parts).length > 0;
};

// Live data of a mutable record state, null when deleted or never written
const mutableData = (state) =>
  isPresent(state) ? materialize(state.fields) : null;

const createMutable = (fields, stamp) => {
  checkCrdtStamp(stamp);
  const parts = { [stampKey(stamp)]: fields };
  return checkNesting({ fields: { $gen: { removed: null, parts } } });
};

const deleteMutable = (stamp) => {
  checkCrdtStamp(stamp);
  const removed = { time: stamp.time, replica: stamp.replica };
  return { fields: { $gen: { removed, parts: {} } } };
};

// A fields delta built outside the record joins the creations it sees
const joinMutable = (state, fields, stamp) => {
  if (!isPresent(state)) return createMutable(fields, stamp);
  return routeAt(state, ['fields'], () => fields, stamp);
};

const assign = (fields, stamp) => {
  checkCrdtStamp(stamp);
  const { time, replica } = stamp;
  const delta = {};
  const keys = Object.keys(fields);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    const field = fields[key];
    if (field === undefined) continue;
    if (!isCrdtField(key)) throw new TypeError('Invalid field name');
    const value = copyJson(field);
    delta[key] = { $lww: { value, time, replica } };
  }
  return delta;
};

// Each replica raises only its own entry: a delta carries the new total
// for this replica, so it can be merged many times and in any order
const increment = (state, path, amount, stamp) => {
  checkCrdtPath(path);
  if (!Number.isSafeInteger(amount)) {
    throw new TypeError('Counter amount must be a safe integer');
  }
  checkCrdtStamp(stamp);
  crdtBodyAt(state, path, '$counter');
  if (amount === 0) return {};
  const write = counterWrite(amount, stamp.replica);
  return routeAt(state, path, write, stamp);
};

const leafTag = (node) => {
  const keys = Object.keys(node);
  const tag = keys.length === 1 ? keys[0] : '';
  return Object.hasOwn(TAG_KINDS, tag) ? tag : '';
};

const isStamp = (value) => {
  const isShaped = hasExactKeys(value, ['time', 'replica']);
  return isShaped && isCrdtTime(value.time) && isReplica(value.replica);
};

const isStampKey = (key) => {
  const match = STAMP_KEY.exec(key);
  if (match === null) return false;
  return Number.isSafeInteger(Number(match[1])) && isReplica(match[2]);
};

// A generation is kept normalized: no part as old as its deletion, and
// never empty, so equal joins keep equal bytes
const isGenBody = (body, isPart) => {
  if (!hasExactKeys(body, ['removed', 'parts'])) return false;
  const { removed, parts } = body;
  if (removed !== null && !isStamp(removed)) return false;
  if (!isPlainObject(parts)) return false;
  const borns = Object.keys(parts);
  if (removed === null && borns.length === 0) return false;
  if (borns.length > MAX_GEN_PARTS) return false;
  for (let i = 0; i < borns.length; i++) {
    const born = borns[i];
    if (!isStampKey(born) || !isBornAfter(born, removed)) return false;
    if (!isPart(parts[born])) return false;
  }
  return true;
};

const isCrdtMap = (map, depth) => {
  if (!isPlainObject(map) || depth > CRDT_MAX_NESTING) return false;
  const isNodeAt = (node, level) => {
    const tag = leafTag(node);
    if (tag) return LEAF_OPS[tag].isBody(node[tag], STATE_LEVEL + level + 1);
    return isCrdtMap(node, level);
  };
  const partLevel = depth + 1 + GEN_LEVELS;
  const isPart = (node) => isPlainObject(node) && isNodeAt(node, partLevel);
  const keys = Object.keys(map);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    const node = map[key];
    if (!isCrdtField(key) || !isPlainObject(node)) return false;
    const isValid = isGen(node)
      ? hasExactKeys(node, [GEN_TAG]) && isGenBody(node.$gen, isPart)
      : isNodeAt(node, depth + 1);
    if (!isValid) return false;
  }
  return true;
};

// Deltas and states share one format: maps of tagged leaves; anything
// malformed is rejected before it reaches a join
const isDelta = (delta) => isCrdtMap(delta, 0);

// A mutable record holds only its generation of field maps
const isMutableDelta = (delta) => {
  if (!isDelta(delta)) return false;
  const keys = Object.keys(delta);
  if (keys.length === 0) return true;
  if (keys.length > 1 || keys[0] !== 'fields') return false;
  const { fields } = delta;
  if (!isGen(fields)) return false;
  const { parts } = fields.$gen;
  const borns = Object.keys(parts);
  for (let i = 0; i < borns.length; i++) {
    if (!isMapNode(parts[borns[i]])) return false;
  }
  return true;
};

module.exports = {
  KINDS,
  diff,
  merge,
  materialize,
  latestTime,
  kindOf,
  crdtNodeAt,
  change,
  setAdd,
  setRemove,
  rgaInsert,
  assign,
  emptyMutable,
  isPresent,
  mutableData,
  createMutable,
  deleteMutable,
  joinMutable,
  increment,
  isDelta,
  isMutableDelta,
};
