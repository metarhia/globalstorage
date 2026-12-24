'use strict';

const { RESERVED_KEYS, isPlainObject, isJson } = require('./format.js');
const {
  isDigest,
  digest,
  digestText,
  isUuid,
  canonical,
} = require('./format.js');
const { hasExactKeys, isSortedDigests } = require('./format.js');
const { canonicalBytes, sameJson, codedError } = require('./format.js');
const { trimOldest, partitionPoint, isNatural } = require('./format.js');

const REVISION_DOMAIN = 'gs:revision:1';
const VERSION_DOMAIN = 'gs:version:1';
const VERSION_STATE_DOMAIN = 'gs:version:state:1';
const REVISION_NODE_KEYS = ['parents', 'kind', 'schema', 'depth', 'data'];
const VERSION_NODE_KEYS = REVISION_NODE_KEYS.concat(['clock', 'digest']);
const CLOCK_KEYS = ['dot', 'seen'];
const CLOCK_REPLICAS = 256;
const CLOCK_INTERVALS = 64;
// The dots of one replica in a clock: closed intervals of counters `[[s, e],
// ...]`, ascending, apart by at least one counter. A gap costs one interval,
// not one entry per later dot; a replica without dots has no entry
const NO_DOTS = [];
const REVISION_MAX_PARENTS = 16;
const REVISION_DEFAULTS = {
  maxDepth: 16,
  maxDeltaBytes: 262144,
  snapshotFactor: 1.5,
  maxSearch: 1024,
};
const REVISION_ABSENT = Symbol('absent');
const REVISION_CACHE = 256;
const REVISION_FRONTIER = 4096;
const REVISION_BLOCK = 4096;
// Merge base search marks: reached from left, from right, below a common
const REVISION_LEFT = 1;
const REVISION_RIGHT = 2;
const REVISION_BOTH = 3;
const REVISION_STALE = 7;

const historyChanged = () =>
  codedError('ECONFLICT', 'Revision history changed');

const revisionBytes = (value) => canonicalBytes(value).length;

// A keyframe snapshot cuts its history: its single parent may be compacted
const isKeyframe = (node) =>
  node.kind === 'snapshot' && node.parents.length === 1;

const revisionLimits = (config) => {
  const limits = { ...REVISION_DEFAULTS, ...config };
  const { maxDepth, maxDeltaBytes, snapshotFactor, maxSearch } = limits;
  const isSizes = isNatural(maxDepth) && isNatural(maxDeltaBytes);
  const isFactor = Number.isFinite(snapshotFactor) && snapshotFactor > 0;
  const isSearch = Number.isSafeInteger(maxSearch) && maxSearch >= 2;
  if (!isSizes || !isFactor || !isSearch) {
    throw new RangeError('Invalid revision limits');
  }
  return limits;
};

// An identity brings the `hash` of its collection, keyed when it is encrypted
const revisionId = (identity, node) => {
  const { id, entity, scope, hash = digestText } = identity;
  return hash(REVISION_DOMAIN, canonical([id, entity, scope, node]));
};

const isRevisionState = (state) => {
  if (!isPlainObject(state) || typeof state.present !== 'boolean') {
    return false;
  }
  const size = Object.keys(state).length;
  if (!state.present) return size === 1;
  return size === 2 && Object.hasOwn(state, 'value') && isJson(state.value);
};

const isRevisionKey = (key) =>
  typeof key === 'string' && isJson(key) && !RESERVED_KEYS.includes(key);

const isRevisionOp = (op) => {
  const isShaped = Array.isArray(op) && (op.length === 1 || op.length === 2);
  if (!isShaped || !Array.isArray(op[0])) return false;
  const path = op[0];
  if (path.length > 64) return false;
  for (let i = 0; i < path.length; i++) {
    if (!isRevisionKey(path[i])) return false;
  }
  if (op.length === 1) return path.length > 0;
  return isJson(op[1]);
};

const isSortedHashes = (list) => isSortedDigests(list, REVISION_MAX_PARENTS);

const isSchemaVersion = (schema) => schema === null || isNatural(schema);

// Depth is one above the deepest parent, so a parent is always shallower
const hasRevisionShape = (node) =>
  isSortedHashes(node.parents) &&
  isSchemaVersion(node.schema) &&
  isNatural(node.depth) &&
  (node.depth === 0) === (node.parents.length === 0);

const hasRevisionData = (node) => {
  if (node.kind === 'snapshot') return isRevisionState(node.data);
  const isDelta = node.kind === 'delta' && node.parents.length === 1;
  return isDelta && Array.isArray(node.data) && node.data.every(isRevisionOp);
};

const isRevisionNode = (node) =>
  hasExactKeys(node, REVISION_NODE_KEYS) &&
  hasRevisionShape(node) &&
  hasRevisionData(node);

const validateNode = async (hash, node, identity) => {
  if (!isDigest(hash)) throw new TypeError('Invalid revision hash');
  if (!isRevisionNode(node)) throw new TypeError('Invalid revision node');
  const expected = await revisionId(identity, node);
  if (expected !== hash) throw new TypeError('Revision digest mismatch');
};

const dotsOf = (seen, replica) =>
  Object.hasOwn(seen, replica) ? seen[replica] : NO_DOTS;

const isInterval = (interval) =>
  Array.isArray(interval) &&
  interval.length === 2 &&
  Number.isSafeInteger(interval[0]) &&
  Number.isSafeInteger(interval[1]) &&
  interval[0] >= 1 &&
  interval[0] <= interval[1];

// Normalized: ascending intervals, neither overlapping nor adjacent
const isDotEntry = (entry) => {
  if (!Array.isArray(entry)) return false;
  const isSized = entry.length >= 1 && entry.length <= CLOCK_INTERVALS;
  if (!isSized) return false;
  let previous = -1;
  for (let i = 0; i < entry.length; i++) {
    const interval = entry[i];
    if (!isInterval(interval) || interval[0] <= previous + 1) return false;
    previous = interval[1];
  }
  return true;
};

const isClockSeen = (seen) => {
  if (!isPlainObject(seen)) return false;
  const replicas = Object.keys(seen);
  const isSized = replicas.length > 0 && replicas.length <= CLOCK_REPLICAS;
  if (!isSized) return false;
  for (let i = 0; i < replicas.length; i++) {
    const replica = replicas[i];
    if (!isUuid(replica) || !isDotEntry(seen[replica])) return false;
  }
  return true;
};

const clockHas = (seen, dot) => {
  const entry = dotsOf(seen, dot[0]);
  const counter = dot[1];
  for (let i = 0; i < entry.length; i++) {
    const [start, end] = entry[i];
    if (counter < start) return false;
    if (counter <= end) return true;
  }
  return false;
};

const isVersionDot = (dot) =>
  Array.isArray(dot) &&
  dot.length === 2 &&
  isUuid(dot[0]) &&
  Number.isSafeInteger(dot[1]) &&
  dot[1] >= 1;

const isVersionClock = (clock) => {
  if (!hasExactKeys(clock, CLOCK_KEYS) || !isClockSeen(clock.seen)) {
    return false;
  }
  const { dot, seen } = clock;
  return dot === null || (isVersionDot(dot) && clockHas(seen, dot));
};

// Every interval of `mine` lies in one of `theirs`: normalized intervals
// are apart, so a run of counters never spans two of them
const entrySubset = (mine, theirs) => {
  let j = 0;
  for (let i = 0; i < mine.length; i++) {
    const [start, end] = mine[i];
    while (j < theirs.length && theirs[j][1] < start) j++;
    if (j === theirs.length) return false;
    if (theirs[j][0] > start || theirs[j][1] < end) return false;
  }
  return true;
};

// Every dot of `a` is in `b`
const clockSubset = (a, b) => {
  const replicas = Object.keys(a);
  for (let i = 0; i < replicas.length; i++) {
    const replica = replicas[i];
    if (!entrySubset(a[replica], dotsOf(b, replica))) return false;
  }
  return true;
};

// Encodings are normalized, so equal dot sets have equal text
const sameClock = (a, b) => canonical(a) === canonical(b);

const clockBefore = (a, b) => clockSubset(a, b) && !clockSubset(b, a);

// Sorts the intervals and joins overlapping and adjacent ones
const dotEntry = (intervals) => {
  if (intervals.length === 0) return null;
  const sorted = intervals.toSorted((x, y) => x[0] - y[0]);
  const entry = [sorted[0].slice()];
  for (let i = 1; i < sorted.length; i++) {
    const [start, end] = sorted[i];
    const last = entry[entry.length - 1];
    if (start <= last[1] + 1) last[1] = Math.max(last[1], end);
    else entry.push([start, end]);
  }
  return entry;
};

const singleDot = (dot) => ({ [dot[0]]: [[dot[1], dot[1]]] });

const setEntry = (seen, replica, entry) => {
  if (entry !== null) seen[replica] = entry;
};

const joinClocks = (...clocks) => {
  const intervals = new Map();
  for (let i = 0; i < clocks.length; i++) {
    const seen = clocks[i];
    const replicas = Object.keys(seen);
    for (let j = 0; j < replicas.length; j++) {
      const replica = replicas[j];
      const known = intervals.get(replica) ?? [];
      intervals.set(replica, known.concat(seen[replica]));
    }
  }
  const result = {};
  const replicas = Array.from(intervals.keys()).sort();
  for (let i = 0; i < replicas.length; i++) {
    const replica = replicas[i];
    setEntry(result, replica, dotEntry(intervals.get(replica)));
  }
  return result;
};

// The common counters of two normalized entries, by one pass over both
const meetEntries = (left, right) => {
  const common = [];
  let i = 0;
  let j = 0;
  while (i < left.length && j < right.length) {
    const start = Math.max(left[i][0], right[j][0]);
    const end = Math.min(left[i][1], right[j][1]);
    if (start <= end) common.push([start, end]);
    if (left[i][1] < right[j][1]) i++;
    else j++;
  }
  return dotEntry(common);
};

const meetClocks = (a, b) => {
  const result = {};
  const replicas = Object.keys(a).sort();
  for (let i = 0; i < replicas.length; i++) {
    const replica = replicas[i];
    if (!Object.hasOwn(b, replica)) continue;
    setEntry(result, replica, meetEntries(a[replica], b[replica]));
  }
  return result;
};

const isEmptyClock = (seen) => Object.keys(seen).length === 0;

// The highest counter of the replica in the clock, 0 without dots
const clockCounter = (seen, replica) => {
  const entry = dotsOf(seen, replica);
  return entry.length === 0 ? 0 : entry[entry.length - 1][1];
};

const checkClockLimit = (seen) => {
  const replicas = Object.keys(seen);
  const isWide = replicas.length > CLOCK_REPLICAS;
  const isLong = (replica) => seen[replica].length > CLOCK_INTERVALS;
  if (isWide || replicas.some(isLong)) {
    throw codedError('ELIMIT', 'Version clock exceeds its limit');
  }
};

// The next dot of `replica`: after every counter it issued for the record,
// the ones the clocks show and the `issued` counter kept beside them
const nextDot = (clocks, replica, issued = 0) => {
  let counter = issued;
  for (let i = 0; i < clocks.length; i++) {
    counter = Math.max(counter, clockCounter(clocks[i], replica));
  }
  if (counter >= Number.MAX_SAFE_INTEGER) {
    throw codedError('ELIMIT', 'Version clock exceeds its limit');
  }
  return [replica, counter + 1];
};

const nextClock = (parents, heads, replica, issued = 0) => {
  const dot = nextDot(heads, replica, issued);
  const seen = joinClocks(...parents, singleDot(dot));
  checkClockLimit(seen);
  return { dot, seen };
};

const versionDigest = (state) => digest(VERSION_STATE_DOMAIN, state);

const versionId = (identity, schema, clock, state) => {
  const { id, entity, scope, hash = digestText } = identity;
  const value = [id, entity, scope, schema, clock, state];
  return hash(VERSION_DOMAIN, canonical(value));
};

const isVersionNode = (node) =>
  hasExactKeys(node, VERSION_NODE_KEYS) &&
  hasRevisionShape(node) &&
  hasRevisionData(node) &&
  isVersionClock(node.clock) &&
  isDigest(node.digest);

// A delta version's state is checked when it is rebuilt
const validateVersion = async (hash, node, identity) => {
  if (!isDigest(hash)) throw new TypeError('Invalid revision hash');
  if (!isVersionNode(node)) throw new TypeError('Invalid version node');
  if (node.kind === 'snapshot') {
    const state = await versionDigest(node.data);
    if (state !== node.digest) throw new TypeError('Version state mismatch');
  }
  const { schema, clock } = node;
  const expected = await versionId(identity, schema, clock, node.digest);
  if (expected !== hash) throw new TypeError('Version digest mismatch');
};

// Versions whose clock no other version's clock strictly includes
const maximalVersions = (versions) =>
  versions.filter(
    (version) =>
      !versions.some((other) => clockBefore(version.seen, other.seen)),
  );

const revisionProperty = (object, key) => {
  const isPresent = Object.hasOwn(object, key) && object[key] !== undefined;
  return isPresent ? object[key] : REVISION_ABSENT;
};

const sameRevisionValue = (a, b) => sameJson(a, b, REVISION_ABSENT);

const revisionKeys = (objects) => {
  const keys = new Set();
  for (let i = 0; i < objects.length; i++) {
    const names = Object.keys(objects[i]);
    for (let j = 0; j < names.length; j++) keys.add(names[j]);
  }
  return Array.from(keys).sort();
};

const pushRevisionDiff = (before, after, path, ops) => {
  if (before === after) return;
  const isNested = isPlainObject(before) && isPlainObject(after);
  if (!isNested) {
    if (sameRevisionValue(before, after)) return;
    ops.push(after === REVISION_ABSENT ? [path] : [path, after]);
    return;
  }
  const keys = revisionKeys([before, after]);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    const left = revisionProperty(before, key);
    const right = revisionProperty(after, key);
    pushRevisionDiff(left, right, path.concat(key), ops);
  }
};

// Ops in key order: `[path]` deletes a field, `[path, value]` sets it;
// arrays and scalars are replaced as a whole
const jsonDelta = (base, target) => {
  const ops = [];
  pushRevisionDiff(base, target, [], ops);
  return ops;
};

const omitRevisionKey = (object, key) => {
  const result = {};
  const keys = Object.keys(object);
  for (let i = 0; i < keys.length; i++) {
    const name = keys[i];
    if (name !== key) result[name] = object[name];
  }
  return result;
};

// Copy on write along the path: objects in `owned` were created here and
// may be changed in place, everything else is shared with the inputs
const patchRevision = (node, op, index, owned) => {
  if (!isPlainObject(node)) throw new TypeError('Invalid revision delta path');
  const path = op[0];
  const key = path[index];
  const isLast = index === path.length - 1;
  if (isLast && op.length === 1) {
    if (!Object.hasOwn(node, key)) return node;
    if (owned.has(node)) {
      delete node[key];
      return node;
    }
    const result = omitRevisionKey(node, key);
    owned.add(result);
    return result;
  }
  if (!isLast && !Object.hasOwn(node, key)) {
    throw new TypeError('Invalid revision delta path');
  }
  const result = owned.has(node) ? node : { ...node };
  owned.add(result);
  result[key] = isLast ? op[1] : patchRevision(node[key], op, index + 1, owned);
  return result;
};

const applyDelta = (base, ops) => {
  const owned = new Set();
  let result = base;
  for (let i = 0; i < ops.length; i++) {
    const op = ops[i];
    const isRoot = op[0].length === 0;
    result = isRoot ? op[1] : patchRevision(result, op, 0, owned);
  }
  return result;
};

// Nodes are content-addressed and immutable: an operation shares its reads
// through a small cache, and `remember` adds the nodes it writes
const memoLoad = (load) => {
  const loaded = new Map();
  const remember = (hash, node) => {
    loaded.delete(hash);
    trimOldest(loaded, REVISION_CACHE - 1);
    loaded.set(hash, node);
    return node;
  };
  const read = (hash) => remember(hash, loaded.get(hash) ?? load(hash));
  read.remember = remember;
  return read;
};

const compareDepth = (a, b) =>
  a.depth - b.depth || (a.hash < b.hash ? -1 : Number(a.hash > b.hash));

const invalidOrder = () => codedError('EPROTOCOL', 'Invalid revision order');

// The compacted parent of a keyframe, which walks do not follow
const cutOf = (node, cuts) =>
  isKeyframe(node) && cuts.has(node.parents[0]) ? node.parents[0] : null;

// Visits a revision graph in descending (depth, hash) order. Parents are
// shallower than children, so each node comes once, after every child the
// walk reaches, and only the queue stays in memory. Flags record where an
// entry was reached from and combine where paths meet
class RevisionWalk {
  constructor(read, cuts = new Set()) {
    this.read = read;
    this.cuts = cuts;
    this.queue = [];
    this.queued = new Map();
    this.counts = new Map();
  }

  get size() {
    return this.queue.length;
  }

  get top() {
    return this.queue[this.queue.length - 1];
  }

  // Queued entries reached with exactly these flags
  count(flags) {
    return this.counts.get(flags) ?? 0;
  }

  #tally(flags, delta) {
    this.counts.set(flags, this.count(flags) + delta);
  }

  #insert(entry) {
    const { queue } = this;
    if (queue.length === REVISION_FRONTIER) {
      throw codedError('ELIMIT', 'Revision frontier exceeds its limit');
    }
    const at = partitionPoint(queue, (item) => compareDepth(item, entry) < 0);
    queue.splice(at, 0, entry);
    this.queued.set(entry.hash, entry);
    this.#tally(entry.flags, 1);
  }

  // Resolves the queued entry, or null for a node that is not stored
  async push(hash, flags = 1) {
    const queued = this.queued.get(hash);
    if (queued) {
      this.#tally(queued.flags, -1);
      queued.flags |= flags;
      this.#tally(queued.flags, 1);
      return queued;
    }
    const node = await this.read(hash);
    if (!node) return null;
    const entry = { depth: node.depth, hash, flags };
    this.#insert(entry);
    return entry;
  }

  // Queues hashes with these flags, returns those that are not stored
  async pushAll(hashes, flags = 1) {
    const missing = [];
    for (const hash of hashes) {
      const entry = await this.push(hash, flags);
      if (entry === null) missing.push(hash);
    }
    return missing;
  }

  // The stored parent that a keyframe names but does not follow, or null. The
  // depth is part of the hash, so one that contradicts its parent was forged
  // while the parent was absent: it starts a history of its own here and on
  // every replica that has both. A version's depth is this replica's own
  async unlinkedOf(node) {
    if (!isKeyframe(node) || node.clock) return null;
    const parent = node.parents[0];
    let base = this.queued.get(parent);
    if (!base) base = await this.read(parent);
    const isLinked = !base || node.depth === base.depth + 1;
    return isLinked ? null : parent;
  }

  pop() {
    const entry = this.queue.pop();
    this.queued.delete(entry.hash);
    this.#tally(entry.flags, -1);
    return entry;
  }

  // Takes the next node and queues its parents, by default with its flags,
  // except a keyframe's cut or unlinked one; `missing` lists the parents that
  // are not stored
  async next(flags = this.top.flags) {
    const entry = this.pop();
    const node = await this.read(entry.hash);
    if (!node) throw historyChanged();
    if (node.depth !== entry.depth) throw invalidOrder();
    const unlinked = await this.unlinkedOf(node);
    if (unlinked !== null) return { ...entry, node, missing: [], unlinked };
    const cut = cutOf(node, this.cuts);
    const missing = [];
    let deepest = -1;
    for (const parent of node.parents) {
      if (parent === cut) {
        const base = await this.read(parent);
        if (base && entry.depth !== base.depth + 1) throw invalidOrder();
        continue;
      }
      const queued = await this.push(parent, flags);
      if (!queued) {
        missing.push(parent);
        continue;
      }
      deepest = Math.max(deepest, queued.depth);
      if (node.clock) await this.#checkVersionEdge(node, parent);
    }
    // A compacted keyframe keeps its original depth even without its parent.
    if (
      deepest >= entry.depth ||
      (cut === null && missing.length === 0 && entry.depth !== deepest + 1)
    ) {
      throw invalidOrder();
    }
    return { ...entry, node, missing, unlinked };
  }

  // A version's local parent is causally before it
  async #checkVersionEdge(node, hash) {
    const parent = await this.read(hash);
    const seen = parent?.clock?.seen;
    if (!seen || !clockBefore(seen, node.clock.seen)) {
      throw codedError('ECORRUPT', 'Version clock does not follow its parent');
    }
  }

  save() {
    return this.queue.map(({ depth, hash, flags }) => [depth, hash, flags]);
  }

  restore(saved) {
    this.queue = [];
    this.queued.clear();
    this.counts.clear();
    for (const [depth, hash, flags] of saved) {
      this.#insert({ depth, hash, flags });
    }
  }
}

// Yields the next `count` steps last first. Each halving adds a pass over
// half the steps and keeps one saved frontier until both halves finish.
async function* replayWalk(walk, step, count) {
  if (count <= REVISION_BLOCK) {
    const steps = [];
    for (let i = 0; i < count; i++) steps.push(await step());
    yield* steps.reverse();
    return;
  }
  const start = walk.save();
  const half = Math.floor(count / 2);
  for (let i = 0; i < half; i++) await step();
  yield* replayWalk(walk, step, count - half);
  walk.restore(start);
  yield* replayWalk(walk, step, half);
}

// Runs a walk until `step` returns null, then yields parents before children.
// Within one block each step runs once. Beyond that, replay takes
// O(n log(1 + n/B)) steps and holds O(B + F log(1 + n/B)) entries for
// n steps, block size B, and maximum frontier F.
async function* reverseWalk(walk, step) {
  const start = walk.save();
  const steps = [];
  let count = 0;
  for (let result = await step(); result !== null; result = await step()) {
    if (count++ < REVISION_BLOCK) steps.push(result);
  }
  if (count <= REVISION_BLOCK) {
    yield* steps.reverse();
    return;
  }
  steps.length = 0;
  walk.restore(start);
  yield* replayWalk(walk, step, count);
}

const loadRevision = async (load, hash) => {
  const node = await load(hash);
  return node ?? null;
};

// Walks delta parents down to a snapshot, at most maxDepth deltas
const readRevisionChain = async (head, load, limits) => {
  let bytes = 0;
  const deltas = [];
  let node = head;
  while (node !== null && node.kind === 'delta') {
    bytes += revisionBytes(node.data);
    if (deltas.length >= limits.maxDepth || bytes > limits.maxDeltaBytes) {
      return { anchor: null, deltas };
    }
    deltas.push(node.data);
    node = await loadRevision(load, node.parents[0]);
  }
  return { anchor: node, deltas, bytes };
};

const replayRevisionChain = (chain) => {
  let state = chain.anchor.data;
  for (let i = chain.deltas.length - 1; i >= 0; i--) {
    state = applyDelta(state, chain.deltas[i]);
  }
  return state;
};

// Adaptive keyframe: a delta only while the chain stays shallow, small
// and cheaper to replay than a fresh snapshot
const keyframeRevision = async (snapshot, parent, load, limits) => {
  const chain = await readRevisionChain(parent, load, limits);
  const depth = chain.deltas.length;
  if (chain.anchor === null || depth + 1 > limits.maxDepth) return snapshot;
  const base = replayRevisionChain(chain);
  const ops = jsonDelta(base, snapshot.data);
  const changeBytes = revisionBytes(ops);
  const snapshotBytes = revisionBytes(snapshot.data);
  const totalBytes = chain.bytes + changeBytes;
  const isInBudget = totalBytes <= limits.maxDeltaBytes;
  const isSmaller = changeBytes < snapshotBytes;
  const isCheaper = totalBytes <= snapshotBytes * limits.snapshotFactor;
  if (!isInBudget || !isSmaller || !isCheaper) return snapshot;
  return { ...snapshot, kind: 'delta', data: ops };
};

const sortRevisionParents = (parents) => {
  if (!Array.isArray(parents)) throw new TypeError('Invalid revision parents');
  const sorted = Array.from(new Set(parents)).sort();
  if (!isSortedHashes(sorted)) throw new TypeError('Invalid revision parents');
  return sorted;
};

const loadRevisionParents = async (parents, load) => {
  const nodes = [];
  for (let i = 0; i < parents.length; i++) {
    const node = await loadRevision(load, parents[i]);
    if (node === null) {
      throw codedError('ENOTFOUND', `Unknown revision parent ${parents[i]}`);
    }
    nodes.push(node);
  }
  return nodes;
};

const checkVersionParents = (nodes, clock) => {
  for (let i = 0; i < nodes.length; i++) {
    const seen = nodes[i].clock?.seen;
    if (!seen || !clockBefore(seen, clock.seen)) {
      throw new TypeError('Version clock must follow its parents');
    }
  }
};

// With a clock, the node is a version: its id hashes the clock and the
// state digest instead of the node
const createRevision = async (
  identity,
  state,
  parents,
  schema,
  load,
  config,
  clock = null,
) => {
  if (!isRevisionState(state)) {
    throw new TypeError('Invalid versioned record state');
  }
  if (!isSchemaVersion(schema)) throw new TypeError('Invalid schema version');
  if (clock !== null && !isVersionClock(clock)) {
    throw new TypeError('Invalid version clock');
  }
  const limits = revisionLimits(config);
  const sorted = sortRevisionParents(parents);
  const nodes = await loadRevisionParents(sorted, load);
  if (clock !== null) checkVersionParents(nodes, clock);
  let depth = 0;
  for (const { depth: below } of nodes) depth = Math.max(depth, below + 1);
  const snapshot = {
    parents: sorted,
    kind: 'snapshot',
    schema,
    depth,
    data: state,
  };
  if (clock !== null) {
    snapshot.clock = clock;
    snapshot.digest = await versionDigest(state);
  }
  // A merge keeps its parents, so a delta on one would keep all history below:
  // a snapshot there is where retention can cut
  const isLinear = sorted.length === 1 && nodes[0].parents.length < 2;
  const node = isLinear
    ? await keyframeRevision(snapshot, nodes[0], load, limits)
    : snapshot;
  const hash =
    clock === null
      ? await revisionId(identity, node)
      : await versionId(identity, schema, clock, snapshot.digest);
  return { hash, node };
};

// Rebuilds a revision from its nearest ancestor with a known state, as for
// a page of nodes sent parents first. The result carries its delta depth
// and bytes, so it can serve as a known base in turn under the same limits
const rebuildRevision = async (hash, load, known, config) => {
  const limits = revisionLimits(config);
  const deltas = [];
  let bytes = 0;
  let current = hash;
  let target = null;
  let base = known.get(current);
  while (!base) {
    const node = await loadRevision(load, current);
    if (node === null) return null;
    target ??= node;
    if (node.kind !== 'delta') {
      base = { state: node.data, depth: 0, bytes: 0 };
      break;
    }
    bytes += revisionBytes(node.data);
    if (deltas.length >= limits.maxDepth || bytes > limits.maxDeltaBytes) {
      throw new RangeError('Revision replay limit exceeded');
    }
    deltas.push(node.data);
    current = node.parents[0];
    base = known.get(current);
  }
  const depth = base.depth + deltas.length;
  const total = base.bytes + bytes;
  if (depth > limits.maxDepth || total > limits.maxDeltaBytes) {
    throw new RangeError('Revision replay limit exceeded');
  }
  let state = base.state;
  for (let i = deltas.length - 1; i >= 0; i--) {
    state = applyDelta(state, deltas[i]);
  }
  if (!isRevisionState(state)) {
    throw new TypeError('Invalid versioned record state');
  }
  if (target?.digest !== undefined && target.kind === 'delta') {
    const expected = await versionDigest(state);
    if (expected !== target.digest) {
      throw codedError('ECORRUPT', 'Version state digest mismatch');
    }
  }
  return { state, depth, bytes: total };
};

const NO_STATES = new Map();

const reconstruct = async (hash, load, config) => {
  const rebuilt = await rebuildRevision(hash, load, NO_STATES, config);
  return rebuilt === null ? null : rebuilt.state;
};

// Rebuilds revisions parent first, keeping the latest states as bases
const replayStates = (read) => {
  const states = new Map();
  return async (hash) => {
    const rebuilt = await rebuildRevision(hash, read, states);
    if (!rebuilt) throw historyChanged();
    if (!states.has(hash)) {
      trimOldest(states, REVISION_DEFAULTS.maxDepth - 1);
      states.set(hash, rebuilt);
    }
    return rebuilt;
  };
};

const nextHeads = (heads, hash, node) => {
  const result = [hash];
  for (let i = 0; i < heads.length; i++) {
    const head = heads[i];
    const isReplaced = head === hash || node.parents.includes(head);
    if (!isReplaced) result.push(head);
  }
  return result.sort();
};

// history: a walk from the record heads, children first, with the parents
// it could not read. A node is readable when its dependencies are, and the
// heads are the readable nodes that no readable node replaces
const describeGraph = ({ order, missing, cuts }) => {
  const complete = new Set();
  const covered = new Set();
  for (let i = order.length - 1; i >= 0; i--) {
    const node = order[i];
    const cut = cutOf(node, cuts);
    const isReadable = node.parents.every(
      (parent) => parent === cut || complete.has(parent),
    );
    if (!isReadable) continue;
    complete.add(node.hash);
    for (const parent of node.parents) covered.add(parent);
  }
  const ids = order.map(({ hash }) => hash).reverse();
  const isHead = (id) => complete.has(id) && !covered.has(id);
  return {
    heads: ids.filter(isHead).sort(),
    order: ids,
    missing: Array.from(missing).sort(),
    incomplete: complete.size !== ids.length,
  };
};

// Paint-down search in depth order: a node reached from both heads and from
// no common descendant is a lowest common ancestor, and what lies below it
// is stale. The walk ends once only stale nodes are left, so it does not
// scan history below the lowest common ancestors
const findMergeBase = async (left, right, load) => {
  const { maxSearch } = REVISION_DEFAULTS;
  const walk = new RevisionWalk(load);
  await walk.push(left, REVISION_LEFT);
  await walk.push(right, REVISION_RIGHT);
  const lost = new Map();
  const isLive = () =>
    Array.from(lost.values()).some((mark) => mark !== REVISION_STALE);
  const isSettled = () => walk.size === walk.count(REVISION_STALE) && !isLive();
  const commons = [];
  for (let visited = 0; walk.size > 0 && !isSettled(); visited++) {
    if (visited === maxSearch) return { base: null, reason: 'limit' };
    const isCommon = walk.top.flags === REVISION_BOTH;
    const mark = isCommon ? REVISION_STALE : walk.top.flags;
    const { hash, missing } = await walk.next(mark);
    if (isCommon) commons.push(hash);
    for (const parent of missing) lost.set(parent, lost.get(parent) | mark);
  }
  if (isLive()) return { base: null, reason: 'missing' };
  if (commons.length === 0) return { base: null, reason: 'unrelated' };
  if (commons.length > 1) return { base: null, reason: 'ambiguous' };
  return { base: commons[0], reason: '' };
};

// Three-way merge: a side equal to the base yields to the other side;
// objects merge per field, anything else changed on both sides is a
// conflicting path, where `pick` chooses among the three values
const mergeRevisionValue = (
  base,
  left,
  right,
  path,
  conflicts,
  pick = (_base, ours) => ours,
) => {
  if (sameRevisionValue(left, right)) return left;
  if (sameRevisionValue(left, base)) return right;
  if (sameRevisionValue(right, base)) return left;
  const isBaseMergeable = base === REVISION_ABSENT || isPlainObject(base);
  const isMergeable = isPlainObject(left) && isPlainObject(right);
  if (!isBaseMergeable || !isMergeable) {
    conflicts.push(path);
    return pick(base, left, right);
  }
  const common = base === REVISION_ABSENT ? {} : base;
  const keys = revisionKeys([common, left, right]);
  const result = {};
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    const before = revisionProperty(common, key);
    const ours = revisionProperty(left, key);
    const theirs = revisionProperty(right, key);
    const place = path.concat(key);
    const value = mergeRevisionValue(
      before,
      ours,
      theirs,
      place,
      conflicts,
      pick,
    );
    if (value !== REVISION_ABSENT) result[key] = value;
  }
  return result;
};

const mergedSchema = (left, right) => {
  if (left === right || right === null) return left;
  if (left === null) return right;
  return Math.max(left, right);
};

const noMerge = (reason) => ({ conflicts: [[]], reason });

const mergeRevisions = async (identity, left, right, load) => {
  const leftNode = await loadRevision(load, left);
  const rightNode = await loadRevision(load, right);
  if (leftNode === null || rightNode === null) return noMerge('missing');
  if (left === right) return { hash: left, node: leftNode };
  const { base, reason } = await findMergeBase(left, right, load);
  if (base === null) return noMerge(reason);
  if (base === left) return { hash: right, node: rightNode };
  if (base === right) return { hash: left, node: leftNode };
  const ancestor = await reconstruct(base, load);
  const ours = await reconstruct(left, load);
  const theirs = await reconstruct(right, load);
  const isMissing = ancestor === null || ours === null || theirs === null;
  if (isMissing) return noMerge('missing');
  const conflicts = [];
  const state = mergeRevisionValue(ancestor, ours, theirs, [], conflicts);
  if (conflicts.length > 0) return { conflicts, reason: 'conflict' };
  if (!isRevisionState(state)) return noMerge('conflict');
  const schema = mergedSchema(leftNode.schema, rightNode.schema);
  const parents = [left, right];
  return createRevision(identity, state, parents, schema, load);
};

const isVersionBase = (hash, node, pair, meet) => {
  const { dot } = node.clock;
  const isPair = hash === pair[0] || hash === pair[1];
  return !isPair && dot !== null && clockHas(meet, dot);
};

// The maximal stored dotted versions whose dot both heads witnessed, found
// by a walk from the heads that does not descend below a found version.
// Valid only when their clocks join to the meet and their states agree
const findVersionBase = async (pair, meet, load, maxSearch) => {
  const walk = new RevisionWalk(load);
  await walk.pushAll(pair);
  const found = [];
  let joined = {};
  for (let visited = 0; walk.size > 0; visited++) {
    if (clockSubset(meet, joined)) break;
    if (visited === maxSearch) return { base: null, reason: 'limit' };
    const { hash } = walk.top;
    const node = await load(hash);
    if (!node) throw historyChanged();
    if (!isVersionBase(hash, node, pair, meet)) {
      await walk.next();
      continue;
    }
    walk.pop();
    const { seen } = node.clock;
    found.push({ hash, seen, digest: node.digest, schema: node.schema });
    joined = joinClocks(joined, seen);
  }
  if (!sameClock(joined, meet)) return { base: null, reason: 'missing' };
  const bases = maximalVersions(found);
  const first = bases[0];
  const isAgreed = bases.every(
    (base) => base.digest === first.digest && base.schema === first.schema,
  );
  if (!isAgreed) return { base: null, reason: 'ambiguous' };
  return { base: first.hash, reason: '' };
};

// The witnessed base of two versions under the base rule (N4 3.7), for a
// conflict view or a resolution: `{ base, reason }`. A causal successor
// has no base of its own: the pair is not a conflict
const versionMergeBase = async (left, right, load) => {
  const leftNode = await loadRevision(load, left);
  const rightNode = await loadRevision(load, right);
  if (leftNode === null || rightNode === null) {
    return { base: null, reason: 'missing' };
  }
  const meet = meetClocks(leftNode.clock.seen, rightNode.clock.seen);
  if (isEmptyClock(meet)) return { base: null, reason: 'unrelated' };
  const { maxSearch } = REVISION_DEFAULTS;
  return findVersionBase([left, right], meet, load, maxSearch);
};

const rebuiltStates = async (hashes, load, limits) => {
  const states = [];
  for (let i = 0; i < hashes.length; i++) {
    states.push(await reconstruct(hashes[i], load, limits));
  }
  return states;
};

// Merges two versions of a versioned snapshot record (N4 3.7). A causal
// successor wins; equal states reconcile into a version without a dot;
// otherwise a three-way merge over a witnessed, complete base authors a
// version with `dot`, a counter this replica has not issued for the record
const mergeVersions = async (identity, left, right, load, dot, config) => {
  const limits = revisionLimits(config);
  const leftNode = await loadRevision(load, left);
  const rightNode = await loadRevision(load, right);
  if (leftNode === null || rightNode === null) return noMerge('missing');
  if (left === right) return { hash: left, node: leftNode };
  const leftSeen = leftNode.clock.seen;
  const rightSeen = rightNode.clock.seen;
  if (clockBefore(leftSeen, rightSeen)) return { hash: right, node: rightNode };
  if (clockBefore(rightSeen, leftSeen)) return { hash: left, node: leftNode };
  // Equal clocks with different ids: honest clocks never make them
  if (sameClock(leftSeen, rightSeen)) return noMerge('ambiguous');
  const seen = joinClocks(leftSeen, rightSeen);
  const parents = [left, right];
  const schema = mergedSchema(leftNode.schema, rightNode.schema);
  const isSameState =
    leftNode.digest === rightNode.digest &&
    leftNode.schema === rightNode.schema;
  if (isSameState) {
    const state = await reconstruct(left, load, limits);
    if (state === null) return noMerge('missing');
    const clock = { dot: null, seen };
    return createRevision(
      identity,
      state,
      parents,
      schema,
      load,
      limits,
      clock,
    );
  }
  const meet = meetClocks(leftSeen, rightSeen);
  if (isEmptyClock(meet)) return noMerge('unrelated');
  const search = await findVersionBase(parents, meet, load, limits.maxSearch);
  if (search.base === null) return noMerge(search.reason);
  const hashes = [search.base, left, right];
  const states = await rebuiltStates(hashes, load, limits);
  if (states.includes(null)) return noMerge('missing');
  const conflicts = [];
  const state = mergeRevisionValue(
    states[0],
    states[1],
    states[2],
    [],
    conflicts,
  );
  if (conflicts.length > 0) return { conflicts, reason: 'conflict' };
  if (!isRevisionState(state)) return noMerge('conflict');
  const merged = joinClocks(seen, singleDot(dot));
  checkClockLimit(merged);
  const clock = { dot, seen: merged };
  return createRevision(identity, state, parents, schema, load, limits, clock);
};

const checkKnownRevisions = (nodes, hashes) => {
  for (let i = 0; i < hashes.length; i++) {
    if (!nodes.has(hashes[i])) {
      throw codedError('ENOTFOUND', `Unknown revision ${hashes[i]}`);
    }
  }
};

// The same paint-down as findMergeBase, over a history walked children first
const lowestCommon = (order, left, right) => {
  const marks = new Map([
    [left, REVISION_LEFT],
    [right, REVISION_RIGHT],
  ]);
  const bases = [];
  for (const { hash, parents } of order) {
    const mark = marks.get(hash);
    if (!mark) continue;
    if (mark === REVISION_BOTH) bases.push(hash);
    const next = mark === REVISION_BOTH ? REVISION_STALE : mark;
    for (const parent of parents) marks.set(parent, marks.get(parent) | next);
  }
  return bases;
};

// The versions findVersionBase can reach without passing a base, over a
// history walked children first; a superset of the base set is kept
const versionBases = (order, left, right) => {
  const nodes = new Map(order.map((node) => [node.hash, node]));
  const meet = meetClocks(
    nodes.get(left).clock.seen,
    nodes.get(right).clock.seen,
  );
  const pair = [left, right];
  const reached = new Set(pair);
  const bases = [];
  for (const node of order) {
    const { hash } = node;
    if (!reached.has(hash)) continue;
    if (isVersionBase(hash, node, pair, meet)) {
      bases.push(hash);
      continue;
    }
    for (const parent of node.parents) reached.add(parent);
  }
  return bases;
};

// Competing heads keep their merge bases so they stay mergeable
const mergeBases = (order, heads) => {
  const isVersioned = Boolean(order[0]?.clock);
  const basesOf = isVersioned ? versionBases : lowestCommon;
  let bases = [];
  for (let i = 0; i < heads.length; i++) {
    for (let j = i + 1; j < heads.length; j++) {
      bases = bases.concat(basesOf(order, heads[i], heads[j]));
    }
  }
  return bases;
};

// history: as for describeGraph, children first
// Nodes `beyond` the cuts are leftovers no head reaches: never a revision
// to retain, and kept only as merge bases or their descendants
const compactPlan = ({ order, missing, cuts }, heads, retain = []) => {
  const nodes = new Map(order.map((node) => [node.hash, node]));
  const reached = new Map(
    order.filter(({ beyond }) => !beyond).map((node) => [node.hash, node]),
  );
  checkKnownRevisions(reached, heads);
  checkKnownRevisions(reached, retain);
  // Deltas and merges cannot be planned around a dependency that is absent
  if (missing.size > 0) return { remove: [], boundaries: [...cuts].sort() };
  const keep = new Set(retain.concat(mergeBases(order, heads)));
  for (let i = order.length - 1; i >= 0; i--) {
    const { hash, parents } = order[i];
    if (parents.some((parent) => keep.has(parent))) keep.add(hash);
  }
  for (const head of heads) keep.add(head);
  for (const node of order) {
    if (!keep.has(node.hash) || isKeyframe(node)) continue;
    for (const parent of node.parents) {
      if (nodes.has(parent)) keep.add(parent);
    }
  }
  const remove = order.map(({ hash }) => hash).filter((id) => !keep.has(id));
  const boundaries = new Set(cuts);
  for (const id of keep) {
    const { parents, unlinked } = nodes.get(id);
    const named = unlinked ? [unlinked] : parents;
    for (const parent of named) {
      if (!keep.has(parent)) boundaries.add(parent);
    }
  }
  return { remove, boundaries: Array.from(boundaries).sort() };
};

module.exports = {
  REVISION_FRONTIER,
  historyChanged,
  CLOCK_REPLICAS,
  CLOCK_INTERVALS,
  revisionId,
  isRevisionState,
  isVersionClock,
  clockSubset,
  clockBefore,
  joinClocks,
  meetClocks,
  clockCounter,
  nextDot,
  nextClock,
  versionDigest,
  versionId,
  validateVersion,
  maximalVersions,
  isKeyframe,
  memoLoad,
  compareDepth,
  invalidOrder,
  cutOf,
  RevisionWalk,
  reverseWalk,
  validateNode,
  createRevision,
  reconstruct,
  replayStates,
  nextHeads,
  describeGraph,
  findMergeBase,
  versionMergeBase,
  mergeRevisionValue,
  mergeRevisions,
  mergeVersions,
  compactPlan,
};
