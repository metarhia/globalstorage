'use strict';

const { RESERVED_KEYS, isPlainObject, isJson } = require('./format.js');
const { isDigest, digest } = require('./format.js');
const { hasExactKeys, isSortedDigests } = require('./format.js');
const { canonicalBytes, sameJson, codedError } = require('./format.js');

const REVISION_DOMAIN = 'gs:revision:1';
const REVISION_NODE_KEYS = ['parents', 'kind', 'schema', 'depth', 'data'];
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

const revisionBytes = (value) => canonicalBytes(value).length;

// A keyframe snapshot cuts its history: its single parent may be compacted
const isKeyframe = (node) =>
  node.kind === 'snapshot' && node.parents.length === 1;

const revisionLimits = (config) => {
  const limits = { ...REVISION_DEFAULTS, ...config };
  const { maxDepth, maxDeltaBytes, snapshotFactor, maxSearch } = limits;
  const isDepth = Number.isSafeInteger(maxDepth) && maxDepth >= 0;
  const isBytes = Number.isSafeInteger(maxDeltaBytes) && maxDeltaBytes >= 0;
  const isFactor = Number.isFinite(snapshotFactor) && snapshotFactor > 0;
  const isSearch = Number.isSafeInteger(maxSearch) && maxSearch >= 2;
  if (!isDepth || !isBytes || !isFactor || !isSearch) {
    throw new RangeError('Invalid revision limits');
  }
  return limits;
};

const revisionId = (identity, node) => {
  const { id, entity, scope } = identity;
  return digest(REVISION_DOMAIN, [id, entity, scope, node]);
};

const isRevisionState = (state) => {
  if (!isPlainObject(state) || typeof state.present !== 'boolean') {
    return false;
  }
  const size = Object.keys(state).length;
  if (!state.present) return size === 1;
  const hasValue = Object.hasOwn(state, 'value') && state.value !== undefined;
  return size === 2 && hasValue && isJson(state.value);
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
  return op[1] !== undefined && isJson(op[1]);
};

const isSortedHashes = (list) => isSortedDigests(list, REVISION_MAX_PARENTS);

const isSchemaVersion = (schema) =>
  schema === null || (Number.isSafeInteger(schema) && schema >= 0);

// Depth is one above the deepest parent, so a parent is always shallower
const hasRevisionShape = (node) =>
  hasExactKeys(node, REVISION_NODE_KEYS) &&
  isSortedHashes(node.parents) &&
  isSchemaVersion(node.schema) &&
  Number.isSafeInteger(node.depth) &&
  node.depth >= 0 &&
  (node.depth === 0) === (node.parents.length === 0);

const isRevisionNode = (node) => {
  if (!hasRevisionShape(node)) return false;
  if (node.kind === 'snapshot') return isRevisionState(node.data);
  const isDelta = node.kind === 'delta' && node.parents.length === 1;
  return isDelta && Array.isArray(node.data) && node.data.every(isRevisionOp);
};

const validateNode = async (hash, node, identity) => {
  if (!isDigest(hash)) throw new TypeError('Invalid revision hash');
  if (!isRevisionNode(node)) throw new TypeError('Invalid revision node');
  const expected = await revisionId(identity, node);
  if (expected !== hash) throw new TypeError('Revision digest mismatch');
};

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
    if (loaded.size === REVISION_CACHE) {
      loaded.delete(loaded.keys().next().value);
    }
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
    let low = 0;
    let high = queue.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (compareDepth(queue[middle], entry) < 0) low = middle + 1;
      else high = middle;
    }
    queue.splice(low, 0, entry);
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

  pop() {
    const entry = this.queue.pop();
    this.queued.delete(entry.hash);
    this.#tally(entry.flags, -1);
    return entry;
  }

  // Takes the next node and queues its parents, by default with its flags,
  // except a keyframe's cut; `missing` lists the parents that are not stored
  async next(flags = this.top.flags) {
    const entry = this.pop();
    const node = await this.read(entry.hash);
    if (!node) throw codedError('ECONFLICT', 'Revision history changed');
    if (node.depth !== entry.depth) throw invalidOrder();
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
      if (!queued) missing.push(parent);
      else deepest = Math.max(deepest, queued.depth);
    }
    // A compacted keyframe keeps its original depth even without its parent.
    if (
      deepest >= entry.depth ||
      (cut === null && missing.length === 0 && entry.depth !== deepest + 1)
    ) {
      throw invalidOrder();
    }
    return { ...entry, node, missing };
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
      return { anchor: null, deltas, isDeep: true };
    }
    deltas.push(node.data);
    node = await loadRevision(load, node.parents[0]);
  }
  return { anchor: node, deltas, bytes, isDeep: false };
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
    if (node === null) throw new Error(`Unknown revision parent ${parents[i]}`);
    nodes.push(node);
  }
  return nodes;
};

const createRevision = async (
  identity,
  state,
  parents,
  schema,
  load,
  config,
) => {
  if (!isRevisionState(state)) {
    throw new TypeError('Invalid versioned record state');
  }
  if (!isSchemaVersion(schema)) throw new TypeError('Invalid schema version');
  const limits = revisionLimits(config);
  const sorted = sortRevisionParents(parents);
  const nodes = await loadRevisionParents(sorted, load);
  let depth = 0;
  for (const { depth: below } of nodes) depth = Math.max(depth, below + 1);
  const snapshot = {
    parents: sorted,
    kind: 'snapshot',
    schema,
    depth,
    data: state,
  };
  const isLinear = sorted.length === 1;
  const node = isLinear
    ? await keyframeRevision(snapshot, nodes[0], load, limits)
    : snapshot;
  const hash = await revisionId(identity, node);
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
  let base = known.get(current);
  while (!base) {
    const node = await loadRevision(load, current);
    if (node === null) return null;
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
  return { state, depth, bytes: total };
};

const NO_STATES = new Map();

const reconstruct = async (hash, load, config) => {
  const rebuilt = await rebuildRevision(hash, load, NO_STATES, config);
  return rebuilt === null ? null : rebuilt.state;
};

// Rebuilds revisions parent first, keeping the latest states as bases
const replayStates = (read, config) => {
  const states = new Map();
  return async (hash) => {
    const rebuilt = await rebuildRevision(hash, read, states, config);
    if (!rebuilt) throw codedError('ECONFLICT', 'Revision history changed');
    if (!states.has(hash)) {
      if (states.size === REVISION_DEFAULTS.maxDepth) {
        states.delete(states.keys().next().value);
      }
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
const findMergeBase = async (left, right, load, maxSearch) => {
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
// objects merge per field, anything else changed on both sides conflicts
const mergeRevisionValue = (base, left, right, path, conflicts) => {
  if (sameRevisionValue(left, right)) return left;
  if (sameRevisionValue(left, base)) return right;
  if (sameRevisionValue(right, base)) return left;
  const isBaseMergeable = base === REVISION_ABSENT || isPlainObject(base);
  const isMergeable = isPlainObject(left) && isPlainObject(right);
  if (!isBaseMergeable || !isMergeable) {
    conflicts.push(path);
    return left;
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
    const value = mergeRevisionValue(before, ours, theirs, place, conflicts);
    if (value !== REVISION_ABSENT) result[key] = value;
  }
  return result;
};

const mergedSchema = (left, right) => {
  if (left === right || right === null) return left;
  if (left === null) return right;
  return Math.max(left, right);
};

const mergeRevisions = async (identity, left, right, load, config) => {
  const limits = revisionLimits(config);
  const leftNode = await loadRevision(load, left);
  const rightNode = await loadRevision(load, right);
  if (leftNode === null || rightNode === null) {
    return { conflicts: [[]], reason: 'missing' };
  }
  if (left === right) return { hash: left, node: leftNode };
  const search = await findMergeBase(left, right, load, limits.maxSearch);
  const { base, reason } = search;
  if (base === null) return { conflicts: [[]], reason };
  if (base === left) return { hash: right, node: rightNode };
  if (base === right) return { hash: left, node: leftNode };
  const ancestor = await reconstruct(base, load, limits);
  const ours = await reconstruct(left, load, limits);
  const theirs = await reconstruct(right, load, limits);
  const isMissing = ancestor === null || ours === null || theirs === null;
  if (isMissing) return { conflicts: [[]], reason: 'missing' };
  const conflicts = [];
  const state = mergeRevisionValue(ancestor, ours, theirs, [], conflicts);
  if (conflicts.length > 0) return { conflicts, reason: 'conflict' };
  if (!isRevisionState(state)) return { conflicts: [[]], reason: 'conflict' };
  const schema = mergedSchema(leftNode.schema, rightNode.schema);
  const parents = [left, right];
  return createRevision(identity, state, parents, schema, load, limits);
};

const checkKnownRevisions = (nodes, hashes) => {
  for (let i = 0; i < hashes.length; i++) {
    if (!nodes.has(hashes[i])) {
      throw new Error(`Unknown revision ${hashes[i]}`);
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

// Competing heads keep their merge bases so they stay mergeable
const mergeBases = (order, heads) => {
  let bases = [];
  for (let i = 0; i < heads.length; i++) {
    for (let j = i + 1; j < heads.length; j++) {
      bases = bases.concat(lowestCommon(order, heads[i], heads[j]));
    }
  }
  return bases;
};

// history: as for describeGraph, children first
const compactPlan = ({ order, missing, cuts }, heads, retain = []) => {
  const nodes = new Map(order.map((node) => [node.hash, node]));
  checkKnownRevisions(nodes, heads);
  checkKnownRevisions(nodes, retain);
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
    for (const parent of node.parents) keep.add(parent);
  }
  const remove = order.map(({ hash }) => hash).filter((id) => !keep.has(id));
  const boundaries = new Set(cuts);
  for (const id of keep) {
    for (const parent of nodes.get(id).parents) {
      if (!keep.has(parent)) boundaries.add(parent);
    }
  }
  return { remove, boundaries: Array.from(boundaries).sort() };
};

module.exports = {
  REVISION_FRONTIER,
  revisionId,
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
  mergeRevisions,
  compactPlan,
};
