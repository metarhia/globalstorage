'use strict';

const { RESERVED_KEYS, isPlainObject, isJson } = require('./format.js');
const { isDigest, digest } = require('./format.js');
const { hasExactKeys, isSortedDigests } = require('./format.js');
const { canonicalBytes, sameJson } = require('./format.js');

const REVISION_DOMAIN = 'gs:revision:1';
const REVISION_NODE_KEYS = ['parents', 'kind', 'schema', 'data'];
const REVISION_MAX_PARENTS = 16;
const REVISION_DEFAULTS = {
  maxDepth: 16,
  maxDeltaBytes: 262144,
  snapshotFactor: 1.5,
  maxSearch: 1024,
};
const REVISION_ABSENT = Symbol('absent');
// Merge base search marks: reached from left, from right, below a common
const REVISION_LEFT = 1;
const REVISION_RIGHT = 2;
const REVISION_BOTH = 3;
const REVISION_STALE = 4;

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

const hasRevisionShape = (node) =>
  hasExactKeys(node, REVISION_NODE_KEYS) &&
  isSortedHashes(node.parents) &&
  isSchemaVersion(node.schema);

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

// Nodes are content-addressed and immutable: one operation reads each once
const memoLoad = (load) => {
  const loaded = new Map();
  return (hash) => {
    if (!loaded.has(hash)) loaded.set(hash, load(hash));
    return loaded.get(hash);
  };
};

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
  const { parents, schema } = snapshot;
  return { parents, kind: 'delta', schema, data: ops };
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
  const snapshot = { parents: sorted, kind: 'snapshot', schema, data: state };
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

// Rebuilds every revision once, parents first: a delta applies to its
// parent's state, which is kept only until its last delta child is rebuilt.
// Limits match reconstruct; false means a node or parent is missing.
const replayRevisions = async (order, load, visit, config) => {
  const limits = revisionLimits(config);
  const nodes = new Map();
  const children = new Map();
  for (const hash of order) {
    const node = await load(hash);
    if (!node) return false;
    nodes.set(hash, node);
    if (node.kind !== 'delta') continue;
    const [parent] = node.parents;
    children.set(parent, (children.get(parent) ?? 0) + 1);
  }
  const states = new Map();
  for (const hash of order) {
    const node = nodes.get(hash);
    let entry = { state: node.data, depth: 0, bytes: 0 };
    if (node.kind === 'delta') {
      const [parent] = node.parents;
      const base = states.get(parent);
      if (!base) return false;
      const depth = base.depth + 1;
      const bytes = base.bytes + revisionBytes(node.data);
      if (depth > limits.maxDepth || bytes > limits.maxDeltaBytes) {
        throw new RangeError('Revision replay limit exceeded');
      }
      entry = { state: applyDelta(base.state, node.data), depth, bytes };
      const left = children.get(parent) - 1;
      children.set(parent, left);
      if (left === 0) states.delete(parent);
    }
    if (!isRevisionState(entry.state)) {
      throw new TypeError('Invalid versioned record state');
    }
    visit(hash, entry.state);
    if (children.has(hash)) states.set(hash, entry);
  }
  return true;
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

const isCompleteRevision = (node, nodes, complete, boundary) => {
  const { parents } = node;
  const isCut = isKeyframe(node);
  for (let i = 0; i < parents.length; i++) {
    const parent = parents[i];
    if (complete.has(parent)) continue;
    const isCompacted = !nodes.has(parent) && boundary.has(parent);
    if (!isCut || !isCompacted) return false;
  }
  return true;
};

// nodes: Map hash -> { parents, kind }; boundaries: compacted parents of
// keyframe snapshots. A node missing a dependency stays unreadable without
// hiding the parent it would cover, and a merge with incomplete branches
// cannot hide them either
const describeGraph = (nodes, boundaries = []) => {
  const boundary = new Set(boundaries);
  const ids = Array.from(nodes.keys()).sort();
  const children = new Map();
  const waiting = new Map();
  const missing = new Set();
  const order = [];
  for (let i = 0; i < ids.length; i++) {
    const id = ids[i];
    const { parents } = nodes.get(id);
    let count = 0;
    for (let j = 0; j < parents.length; j++) {
      const parent = parents[j];
      if (!nodes.has(parent)) {
        if (!boundary.has(parent)) missing.add(parent);
        continue;
      }
      count++;
      const list = children.get(parent);
      if (list === undefined) children.set(parent, [id]);
      else list.push(id);
    }
    waiting.set(id, count);
    if (count === 0) order.push(id);
  }
  const complete = new Set();
  const covered = new Set();
  for (let i = 0; i < order.length; i++) {
    const id = order[i];
    const node = nodes.get(id);
    if (isCompleteRevision(node, nodes, complete, boundary)) {
      complete.add(id);
      for (const parent of node.parents) covered.add(parent);
    }
    const list = children.get(id) ?? [];
    for (let j = 0; j < list.length; j++) {
      const child = list[j];
      const count = waiting.get(child) - 1;
      waiting.set(child, count);
      if (count === 0) order.push(child);
    }
  }
  const isAcyclic = order.length === ids.length;
  if (!isAcyclic) throw new Error('Revision graph has a cycle');
  const isHead = (id) => complete.has(id) && !covered.has(id);
  const heads = ids.filter(isHead);
  const incomplete = complete.size !== ids.length;
  return { heads, incomplete, order, missing: Array.from(missing).sort() };
};

const isActiveMark = (mark) => (mark & REVISION_STALE) === 0;

const liveCommons = (commons, flags) => {
  const live = [];
  for (const hash of commons) {
    if (isActiveMark(flags.get(hash))) live.push(hash);
  }
  return live;
};

const hasLiveMissing = (missing, flags) => {
  for (const hash of missing) {
    if (isActiveMark(flags.get(hash))) return true;
  }
  return false;
};

// Paint-down search: marks spread from both heads, a node reached from both
// is a common ancestor and marks everything below it stale. The walk stops
// once nothing active is left and the candidates are settled, so it does not
// scan history below the lowest common ancestors
const findMergeBase = async (left, right, heads, load, maxSearch) => {
  const nodes = new Map();
  nodes.set(left, heads.left);
  nodes.set(right, heads.right);
  const flags = new Map();
  const pending = new Set();
  const queue = [];
  const commons = new Set();
  const missing = new Set();
  let active = 0;
  const enqueue = (hash, mark) => {
    const before = flags.get(hash) ?? 0;
    const after = before | mark;
    if (after === before) return;
    flags.set(hash, after);
    if (!pending.has(hash)) {
      pending.add(hash);
      queue.push(hash);
      if (isActiveMark(after)) active++;
    } else if (isActiveMark(before) && !isActiveMark(after)) {
      active--;
    }
  };
  const isSettled = () => {
    if (active > 0) return false;
    const isSingle = liveCommons(commons, flags).length <= 1;
    return isSingle && !hasLiveMissing(missing, flags);
  };
  enqueue(left, REVISION_LEFT);
  enqueue(right, REVISION_RIGHT);
  let cursor = 0;
  while (cursor < queue.length && !isSettled()) {
    const hash = queue[cursor];
    cursor++;
    pending.delete(hash);
    const mark = flags.get(hash);
    if (isActiveMark(mark)) active--;
    if (!nodes.has(hash)) {
      if (nodes.size >= maxSearch) return { base: null, reason: 'limit' };
      nodes.set(hash, await loadRevision(load, hash));
    }
    const node = nodes.get(hash);
    if (node === null) {
      missing.add(hash);
      continue;
    }
    const isCommon =
      (mark & REVISION_BOTH) === REVISION_BOTH && isActiveMark(mark);
    if (isCommon) commons.add(hash);
    const inherited = isCommon ? mark | REVISION_STALE : mark;
    for (let i = 0; i < node.parents.length; i++) {
      enqueue(node.parents[i], inherited);
    }
  }
  if (hasLiveMissing(missing, flags)) return { base: null, reason: 'missing' };
  const candidates = liveCommons(commons, flags);
  if (candidates.length === 0) return { base: null, reason: 'unrelated' };
  if (candidates.length > 1) return { base: null, reason: 'ambiguous' };
  return { base: candidates[0], reason: '' };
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
  const heads = { left: leftNode, right: rightNode };
  const search = await findMergeBase(
    left,
    right,
    heads,
    load,
    limits.maxSearch,
  );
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

// Deltas and merges cannot be planned around a dependency that is absent
const hasMissingDependency = (nodes) => {
  for (const node of nodes.values()) {
    if (isKeyframe(node)) continue;
    for (let i = 0; i < node.parents.length; i++) {
      if (!nodes.has(node.parents[i])) return true;
    }
  }
  return false;
};

const revisionAncestry = (nodes, hashes) => {
  const seen = new Set();
  const stack = hashes.slice();
  while (stack.length > 0) {
    const hash = stack.pop();
    if (seen.has(hash) || !nodes.has(hash)) continue;
    seen.add(hash);
    const { parents } = nodes.get(hash);
    for (let i = 0; i < parents.length; i++) stack.push(parents[i]);
  }
  return seen;
};

const lowestCommon = (nodes, left, right) => {
  const ours = revisionAncestry(nodes, [left]);
  const shared = [];
  for (const hash of revisionAncestry(nodes, [right])) {
    if (ours.has(hash)) shared.push(hash);
  }
  const superseded = new Set();
  for (let i = 0; i < shared.length; i++) {
    const { parents } = nodes.get(shared[i]);
    for (let j = 0; j < parents.length; j++) superseded.add(parents[j]);
  }
  return shared.filter((hash) => !superseded.has(hash));
};

// Competing heads keep their merge bases so they stay mergeable
const mergeBases = (nodes, heads) => {
  let bases = [];
  for (let i = 0; i < heads.length; i++) {
    for (let j = i + 1; j < heads.length; j++) {
      bases = bases.concat(lowestCommon(nodes, heads[i], heads[j]));
    }
  }
  return bases;
};

const compactPlan = (nodes, heads, retain = []) => {
  checkKnownRevisions(nodes, heads);
  checkKnownRevisions(nodes, retain);
  if (hasMissingDependency(nodes)) return { remove: [], boundaries: [] };
  // An advertised head may have a competing branch that has not arrived.
  // Never discard that branch or detach the paths to its merge base.
  const graph = describeGraph(nodes);
  const { order } = graph;
  if (graph.heads.some((hash) => !heads.includes(hash))) {
    return { remove: [], boundaries: [] };
  }
  const keep = new Set(retain.concat(mergeBases(nodes, heads)));
  for (let i = 0; i < order.length; i++) {
    const id = order[i];
    if (nodes.get(id).parents.some((parent) => keep.has(parent))) keep.add(id);
  }
  for (const head of heads) keep.add(head);
  for (let i = order.length - 1; i >= 0; i--) {
    const id = order[i];
    if (!keep.has(id)) continue;
    const node = nodes.get(id);
    if (isKeyframe(node)) continue;
    for (let j = 0; j < node.parents.length; j++) keep.add(node.parents[j]);
  }
  const remove = order.filter((id) => !keep.has(id));
  const boundary = new Set();
  for (const id of keep) {
    const { parents } = nodes.get(id);
    for (let i = 0; i < parents.length; i++) {
      if (!keep.has(parents[i])) boundary.add(parents[i]);
    }
  }
  return { remove, boundaries: Array.from(boundary).sort() };
};

module.exports = {
  revisionId,
  isKeyframe,
  memoLoad,
  validateNode,
  createRevision,
  reconstruct,
  rebuildRevision,
  replayRevisions,
  nextHeads,
  describeGraph,
  mergeRevisions,
  compactPlan,
};
