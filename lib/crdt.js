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
  'aw-set': '$orset',
  'rw-set': '$rwset',
  mv: '$mv',
  rga: '$rga',
};

const KINDS = Object.keys(KIND_TAGS).concat('map');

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

const SET_KINDS = ['g-set', 'or-set', 'aw-set', 'rw-set'];

// Record deletion register stored next to user fields
const LIFE_FIELD = '$life';

const CRDT_MAX_DEPTH = 32;

const CRDT_NO_CHANGE = Symbol('no change');

const CRDT_NESTED = Symbol('nested map');

const DOT = /^(0|[1-9]\d*):(0|[1-9]\d*)@(.+)$/;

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

const isCrdtField = (key, isRoot) => {
  const isName =
    typeof key === 'string' && isJson(key) && !RESERVED_KEYS.includes(key);
  if (!isName) return false;
  if (!key.startsWith('$')) return true;
  return isRoot && key === LIFE_FIELD;
};

const crdtField = (map, key) =>
  Object.hasOwn(map, key) ? map[key] : undefined;

const fieldEpoch = (node) => node?.$epoch;

const crdtTag = (node) => {
  if (!isPlainObject(node)) return '';
  if (Object.hasOwn(node, '$epoch')) return '$epoch';
  for (let i = 0; i < CRDT_TAGS.length; i++) {
    if (Object.hasOwn(node, CRDT_TAGS[i])) return CRDT_TAGS[i];
  }
  return '';
};

const isMapNode = (node) => isPlainObject(node) && crdtTag(node) === '';

// Lower bound in a sorted list; textOf maps an item to its sort key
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

const isJsonEntry = (entry) => entry !== undefined && isJson(entry);

const isRwAdd = (entry) => {
  const isShaped = hasExactKeys(entry, ['value', 'covers']);
  return isShaped && isJsonEntry(entry.value) && isDotList(entry.covers);
};

const isRgaItem = (entry, id) => {
  if (!hasExactKeys(entry, ['value', 'after'])) return false;
  const isAnchor =
    entry.after === null ||
    (isDot(entry.after) &&
      compareParsedDots(parseDot(entry.after), parseDot(id)) < 0);
  return isAnchor && isJsonEntry(entry.value);
};

const ENTRY_CHECKS = {
  $orset: { adds: isJsonEntry },
  $rwset: { adds: isRwAdd, removes: isJsonEntry },
  $mv: { values: isJsonEntry },
  $rga: { items: isRgaItem },
};

const isDotEntries = (entries, isEntry) => {
  if (!isPlainObject(entries)) return false;
  const keys = Object.keys(entries);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    if (!isDot(key) || !isEntry(entries[key], key)) return false;
  }
  return true;
};

const isStructured = (tag, body) => {
  const parts = TAG_PARTS[tag];
  const names = Object.keys(parts);
  if (!hasExactKeys(body, names)) return false;
  for (let i = 0; i < names.length; i++) {
    const name = names[i];
    const part = body[name];
    const isDots = parts[name] === 'dots';
    const isValid = isDots
      ? isDotList(part)
      : isDotEntries(part, ENTRY_CHECKS[tag][name]);
    if (!isValid) return false;
  }
  return true;
};

const isGset = (items) => {
  if (!Array.isArray(items)) return false;
  let previous = '';
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (item === undefined || !isJson(item)) return false;
    const text = canonical(item);
    if (i > 0 && previous >= text) return false;
    previous = text;
  }
  return true;
};

const isLwwBody = (body) => {
  if (!hasExactKeys(body, ['value', 'time', 'replica'])) return false;
  const isStamped = isCrdtTime(body.time) && isReplica(body.replica);
  return isStamped && isJsonEntry(body.value);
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
  isBody: (body) => isStructured(tag, body),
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

// Two maps join field by field: the caller recurses on CRDT_NESTED
const joinNode = (source, delta, mergeMaps) => {
  const before = fieldEpoch(source);
  const after = fieldEpoch(delta);
  if (before || after) {
    if (!before) return delta;
    if (!after) return source;
    const order =
      before.time - after.time ||
      compareCrdtText(before.replica, after.replica);
    if (order !== 0) return order > 0 ? source : delta;
    if (before.node === null) return after.node === null ? source : delta;
    if (after.node === null) return source;
    let node = joinNode(before.node, after.node, mergeMaps);
    if (node === CRDT_NESTED) node = mergeMaps(before.node, after.node);
    return node === before.node ? source : { $epoch: { ...before, node } };
  }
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

const diffNode = (source, target) => {
  if (fieldEpoch(source) || fieldEpoch(target)) {
    return joinNode(source, target, mergeCrdtMaps) === source
      ? CRDT_NO_CHANGE
      : target;
  }
  const sourceTag = crdtTag(source);
  const targetTag = crdtTag(target);
  if (sourceTag !== targetTag) {
    const isKnown = joinNode(source, target, mergeCrdtMaps) === source;
    return isKnown ? CRDT_NO_CHANGE : target;
  }
  if (targetTag !== '') return LEAF_OPS[targetTag].diff(source, target);
  return CRDT_NESTED;
};

const diffCrdtMaps = (source, target) => {
  const delta = {};
  const keys = Object.keys(target);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    const value = target[key];
    const before = crdtField(source, key);
    let change = before === undefined ? value : diffNode(before, value);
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

const materialize = (state) => {
  const epoch = fieldEpoch(state);
  if (epoch) return epoch.node === null ? undefined : materialize(epoch.node);
  const tag = crdtTag(state);
  if (tag !== '') return LEAF_OPS[tag].materialize(state[tag]);
  if (!isPlainObject(state)) return state;
  const result = {};
  const keys = Object.keys(state);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    if (key === LIFE_FIELD) continue;
    const node = state[key];
    const value = materialize(node);
    if (value !== undefined) result[key] = value;
  }
  return result;
};

const latestTime = (state) => {
  const epoch = fieldEpoch(state);
  if (epoch) return Math.max(epoch.time, latestTime(epoch.node));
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
  const epoch = fieldEpoch(node);
  if (epoch) return kindOf(epoch.node);
  const tag = crdtTag(node);
  if (tag !== '') return TAG_KINDS[tag];
  return isPlainObject(node) ? 'map' : undefined;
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
    if (!isCrdtField(path[i], i === 0)) {
      throw new TypeError(`Invalid CRDT field name at ${i}`);
    }
  }
};

const checkCrdtValues = (values) => {
  if (!Array.isArray(values) || !isJson(values)) {
    throw new TypeError('CRDT values must be a JSON array');
  }
};

const crdtNodeAt = (state, path) => {
  let node = state ?? {};
  for (let i = 0; i < path.length; i++) {
    if (fieldEpoch(node)) node = node.$epoch.node ?? {};
    if (!isMapNode(node)) throw new TypeError('CRDT path crosses a leaf');
    node = crdtField(node, path[i]);
    if (node === undefined) break;
  }
  return node;
};

const crdtBodyAt = (state, path, tag) => {
  const raw = crdtNodeAt(state, path);
  const node = fieldEpoch(raw) ? raw.$epoch.node : raw;
  if (node === undefined || node === null) return null;
  if (crdtTag(node) !== tag) throw new TypeError('CRDT field kind mismatch');
  return node[tag];
};

// A deletion starts a new field generation. Later operations that saw the
// deletion carry its stamp. Delayed operations from older generations cannot
// repopulate a deleted counter, list, map or set.
const wrapCrdtPath = (state, path, leaf) => {
  if (leaf === null) return {};
  let delta = leaf;
  const epochs = [];
  let current = state;
  for (const key of path) {
    current &&= crdtField(current, key);
    const epoch = fieldEpoch(current);
    epochs.push(epoch);
    if (epoch) current = epoch.node;
  }
  for (let i = path.length - 1; i >= 0; i--) {
    const epoch = epochs[i];
    if (epoch && !fieldEpoch(delta)) {
      delta = { $epoch: { ...epoch, node: delta } };
    }
    delta = { [path[i]]: delta };
  }
  return delta;
};

const createDots = (stamp) => {
  let seq = 0;
  return () => createDot(stamp.time, seq++, stamp.replica);
};

// Map text -> value with copied values, keys in canonical order
const uniqueCrdtValues = (values) => {
  const unique = new Map();
  for (let i = 0; i < values.length; i++) {
    const value = copyJson(values[i]);
    unique.set(canonical(value), value);
  }
  const texts = Array.from(unique.keys()).sort();
  const sorted = new Map();
  for (let i = 0; i < texts.length; i++) {
    sorted.set(texts[i], unique.get(texts[i]));
  }
  return sorted;
};

const changeLww = (body, value, context) => {
  if (!isJson(value)) throw new TypeError('LWW value must be JSON');
  const copy = copyJson(value);
  const isSame = body !== null && canonical(body.value) === canonical(copy);
  if (isSame) return null;
  const { time, replica } = context.stamp;
  return { $lww: { value: copy, time, replica } };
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

const changeCounter = (body, value, context) => {
  if (!Number.isSafeInteger(value)) {
    throw new TypeError('Counter value must be a safe integer');
  }
  const current = body === null ? 0 : counterValue(body);
  const amount = value - current;
  if (amount === 0) {
    return body === null ? { $counter: { inc: {}, dec: {} } } : null;
  }
  if (amount < 0 && context.kind === 'g-counter') {
    throw new RangeError('G-Counter cannot decrease');
  }
  return counterDelta(body, amount, context.stamp.replica);
};

const setLeaf = (tag, body, adds, removes, nextDot) => {
  if (adds.size === 0 && removes.length === 0) return null;
  if (tag === '$gset') return { $gset: Array.from(adds.values()) };
  const added = {};
  if (tag === '$orset') {
    for (const value of adds.values()) added[nextDot()] = value;
    return { $orset: { adds: added, removes: removes.toSorted() } };
  }
  const removed = body === null ? new Map() : rwsetRemoved(body);
  for (const text of adds.keys()) {
    const covers = (removed.get(text) ?? []).toSorted();
    added[nextDot()] = { value: adds.get(text), covers };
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

const editSet = (body, values, context, mode) => {
  const { tag } = context;
  checkCrdtValues(values);
  const target = uniqueCrdtValues(values);
  const visible = body === null ? new Map() : setVisible(tag, body);
  const adds = new Map();
  const leaving = [];
  if (mode !== 'remove') {
    for (const text of target.keys()) {
      if (!visible.has(text) || (mode === 'add' && tag !== '$gset')) {
        adds.set(text, target.get(text));
      }
    }
  }
  for (const text of visible.keys()) {
    const isListed = target.has(text);
    const isLeaving = mode === 'remove' ? isListed : !isListed;
    if (mode !== 'add' && isLeaving) leaving.push(visible.get(text));
  }
  if (tag === '$gset' && leaving.length > 0) {
    throw new RangeError('G-Set values cannot be removed');
  }
  if (mode === 'remove' && tag === '$rwset') {
    for (const text of target.keys()) {
      if (!visible.has(text)) leaving.push({ value: target.get(text) });
    }
  }
  if (mode === 'replace' && body === null && target.size === 0) {
    if (tag === '$gset') return { $gset: [] };
    return { [tag]: { adds: {}, removes: tag === '$orset' ? [] : {} } };
  }
  const removes = removalsOf(tag, leaving);
  return setLeaf(tag, body, adds, removes, context.nextDot);
};

const changeSet = (body, values, context) =>
  editSet(body, values, context, 'replace');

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

const rgaItems = (anchor, values, nextDot) => {
  const items = {};
  let after = anchor;
  for (let i = 0; i < values.length; i++) {
    const id = nextDot();
    items[id] = { value: copyJson(values[i]), after };
    after = id;
  }
  return items;
};

const rgaLeaf = (items, removes) => {
  const isEmpty = removes.length === 0 && Object.keys(items).length === 0;
  return isEmpty ? null : { $rga: { items, removes: removes.toSorted() } };
};

const rgaIds = (sequence, start, end) => {
  const ids = [];
  for (let i = start; i < end; i++) ids.push(sequence[i].id);
  return ids;
};

const anchorOf = (sequence, index) =>
  index > 0 ? sequence[index - 1].id : null;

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
  const removes = rgaIds(sequence, prefix, sequence.length - suffix);
  const inserted = values.slice(prefix, values.length - suffix);
  const anchor = anchorOf(sequence, prefix);
  const items = rgaItems(anchor, inserted, context.nextDot);
  return rgaLeaf(items, removes);
};

const LEAF_CHANGES = {
  lww: changeLww,
  counter: changeCounter,
  'g-counter': changeCounter,
  'g-set': changeSet,
  'or-set': changeSet,
  'aw-set': changeSet,
  'rw-set': changeSet,
  mv: changeMv,
  rga: changeRga,
};

const changeMap = (map, value, context, changeField) => {
  if (!isPlainObject(value) || !isJson(value)) {
    throw new TypeError('Map value must be a JSON object');
  }
  if (map !== undefined && map !== null && !isMapNode(map)) {
    throw new TypeError('CRDT field kind mismatch');
  }
  const before = map ?? {};
  const keys = new Set(Object.keys(before).concat(Object.keys(value)));
  let delta = {};
  for (const key of keys) {
    if (!isCrdtField(key, false)) throw new TypeError('Invalid map field');
    const next = crdtField(value, key);
    const previous = crdtField(before, key);
    const kind = kindOf(previous) ?? (isPlainObject(next) ? 'map' : 'lww');
    delta = merge(delta, changeField(before, [key], kind, next, context.stamp));
  }
  return map === undefined || map === null || Object.keys(delta).length
    ? delta
    : null;
};

const checkCrdtKind = (kind, kinds) => {
  if (!kinds.includes(kind)) throw new TypeError(`Unknown CRDT kind ${kind}`);
};

const createCrdtContext = (kind, stamp) => {
  checkCrdtStamp(stamp);
  const tag = KIND_TAGS[kind] ?? '';
  const nextDot = createDots(stamp);
  return { kind, tag, stamp, nextDot };
};

const change = (state, path, kind, value, stamp) => {
  checkCrdtPath(path);
  checkCrdtKind(kind, KINDS);
  const context = createCrdtContext(kind, stamp);
  const raw = crdtNodeAt(state, path);
  const node = fieldEpoch(raw) ? raw.$epoch.node : raw;
  if (value === undefined) {
    if (node === undefined || node === null) return {};
    const leaf = {
      $epoch: { time: stamp.time, replica: stamp.replica, node: null },
    };
    return wrapCrdtPath(state, path, leaf);
  }
  if (kind === 'map') {
    const leaf = changeMap(node, value, context, change);
    return wrapCrdtPath(state, path, leaf);
  }
  const body = crdtBodyAt(state, path, context.tag);
  const leaf = LEAF_CHANGES[kind](body, value, context);
  return wrapCrdtPath(state, path, leaf);
};

const setAdd = (state, path, kind, values, stamp) => {
  checkCrdtPath(path);
  checkCrdtKind(kind, SET_KINDS);
  const context = createCrdtContext(kind, stamp);
  const body = crdtBodyAt(state, path, context.tag);
  return wrapCrdtPath(state, path, editSet(body, values, context, 'add'));
};

const setRemove = (state, path, kind, values, stamp) => {
  checkCrdtPath(path);
  checkCrdtKind(kind, SET_KINDS);
  if (kind === 'g-set') throw new RangeError('G-Set values cannot be removed');
  const context = createCrdtContext(kind, stamp);
  const body = crdtBodyAt(state, path, context.tag);
  return wrapCrdtPath(state, path, editSet(body, values, context, 'remove'));
};

const checkRgaRange = (index, count, length) => {
  const isIndex = Number.isSafeInteger(index) && index >= 0;
  const isCount = Number.isSafeInteger(count) && count >= 0;
  if (!isIndex || !isCount || index + count > length) {
    throw new RangeError('RGA index out of range');
  }
};

const rgaInsert = (state, path, index, values, stamp) => {
  checkCrdtPath(path);
  checkCrdtValues(values);
  const context = createCrdtContext('rga', stamp);
  const body = crdtBodyAt(state, path, '$rga');
  const sequence = body === null ? [] : rgaSequence(body);
  checkRgaRange(index, 0, sequence.length);
  const anchor = anchorOf(sequence, index);
  const items = rgaItems(anchor, values, context.nextDot);
  return wrapCrdtPath(state, path, rgaLeaf(items, []));
};

const emptyMutable = () => ({ life: {}, fields: {} });

const isPresent = (state) => materialize(state.life ?? {}).present === true;

// Live data of a mutable record state, null when deleted or never written
const mutableData = (state) =>
  isPresent(state) ? materialize(state.fields ?? {}) : null;

const assign = (fields, stamp) => {
  checkCrdtStamp(stamp);
  const { time, replica } = stamp;
  const delta = {};
  const keys = Object.keys(fields);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    const field = fields[key];
    if (field === undefined) continue;
    if (!isCrdtField(key, true)) throw new TypeError('Invalid field name');
    const value = copyJson(field);
    delta[key] = { $lww: { value, time, replica } };
  }
  return delta;
};

// Each replica raises only its own entry: a delta carries the new total
// for this replica, so it can be merged many times and in any order
const increment = (state, path, amount, replica) => {
  checkCrdtPath(path);
  if (!Number.isSafeInteger(amount)) {
    throw new TypeError('Counter amount must be a safe integer');
  }
  if (!isReplica(replica)) throw new TypeError('Invalid CRDT replica');
  const body = crdtBodyAt(state, path, '$counter');
  return wrapCrdtPath(state, path, counterDelta(body, amount, replica));
};

const leafTag = (node) => {
  const keys = Object.keys(node);
  const tag = keys.length === 1 ? keys[0] : '';
  return Object.hasOwn(TAG_KINDS, tag) ? tag : '';
};

const isCrdtMap = (map, depth, isRoot) => {
  if (!isPlainObject(map) || depth > CRDT_MAX_DEPTH) return false;
  const keys = Object.keys(map);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    const node = map[key];
    if (!isCrdtField(key, isRoot) || !isPlainObject(node)) return false;
    let value = node;
    const epoch = fieldEpoch(node);
    if (Object.hasOwn(node, '$epoch')) {
      if (
        !hasExactKeys(node, ['$epoch']) ||
        !hasExactKeys(epoch, ['time', 'replica', 'node'])
      ) {
        return false;
      }
      if (!isCrdtTime(epoch.time) || !isReplica(epoch.replica)) return false;
      value = epoch.node;
      if (value === null) continue;
      if (!isPlainObject(value)) return false;
    }
    const tag = leafTag(value);
    if (key === LIFE_FIELD && tag !== '$lww') return false;
    const valid = tag
      ? LEAF_OPS[tag].isBody(value[tag])
      : isCrdtMap(value, depth + 1, false);
    if (!valid) return false;
  }
  return true;
};

// Deltas and states share one format: maps of tagged leaves; anything
// malformed is rejected before it reaches a join
const isDelta = (delta) => isCrdtMap(delta, 0, true);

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
  increment,
  isDelta,
};
