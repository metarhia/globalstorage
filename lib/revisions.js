'use strict';

const { calculateHash } = require('./crypto-node.js');
const { isJson } = require('./crdt.js');
const {
  PARENT_LIMIT,
  canonicalize,
  isRevision,
  jsonObject,
} = require('./record-state.js');

const encoder = new TextEncoder();
const textBytes = (text) => encoder.encode(text).byteLength;
const jsonBytes = (value) => textBytes(JSON.stringify(value));
const ownField = (object, key) =>
  Object.hasOwn(object, key) ? object[key] : undefined;
const jsonEqual = (a, b) => {
  if (a === b) return true;
  if (jsonObject(a) && jsonObject(b)) {
    const keys = Object.keys(a);
    return (
      keys.length === Object.keys(b).length &&
      keys.every((key) => jsonEqual(a[key], ownField(b, key)))
    );
  }
  return (
    Array.isArray(a) &&
    Array.isArray(b) &&
    JSON.stringify(a) === JSON.stringify(b)
  );
};
const keysOf = (...values) => [...new Set(values.flatMap(Object.keys))].sort();

const diffJson = (before, after, path = [], changes = []) => {
  if (jsonObject(before) && jsonObject(after)) {
    for (const key of keysOf(before, after)) {
      diffJson(
        ownField(before, key),
        ownField(after, key),
        [...path, key],
        changes,
      );
    }
  } else if (!jsonEqual(before, after)) {
    changes.push(after === undefined ? [path] : [path, after]);
  }
  return changes;
};

const applyChanges = (data, changes) => {
  for (const change of changes) {
    const [path, value] = change;
    let target = data;
    for (let i = 0; i < path.length - 1 && jsonObject(target); i++) {
      target = ownField(target, path[i]);
    }
    if (!jsonObject(target)) {
      throw Object.assign(new Error('Revision change needs an object'), {
        code: 'ERR_REVISION_CHANGE_INVALID',
      });
    }
    const key = path.at(-1);
    if (change.length === 1) delete target[key];
    else target[key] = structuredClone(value);
  }
};

const CONFLICT = Symbol('revision conflict');

const mergeJson = (base, left, right) => {
  if (jsonEqual(left, right)) return left;
  if (jsonEqual(base, left)) return right;
  if (jsonEqual(base, right)) return left;
  if (!jsonObject(base) || !jsonObject(left) || !jsonObject(right)) {
    return CONFLICT;
  }
  const merged = {};
  for (const key of keysOf(base, left, right)) {
    const value = mergeJson(
      ownField(base, key),
      ownField(left, key),
      ownField(right, key),
    );
    if (value === CONFLICT) return CONFLICT;
    if (value !== undefined) merged[key] = value;
  }
  return merged;
};

const orderParents = (parents) => {
  if (!Array.isArray(parents) || parents.length > PARENT_LIMIT) {
    throw new TypeError('Invalid revision parents');
  }
  const ordered = [...parents];
  if (!ordered.every(isRevision) || new Set(ordered).size !== ordered.length) {
    throw new TypeError('Invalid revision parents');
  }
  return ordered.sort();
};

const hasSnapshot = ({ state }) => Object.hasOwn(state, 'snapshot');
const needsRevisionParents = (revision) =>
  revision.parents.length > 1 || !hasSnapshot(revision);

const revisionId = (resource, parents, provenance, body) =>
  calculateHash([
    'globalstorage-revision-v1',
    resource,
    parents,
    provenance === undefined ? [] : [provenance],
    body,
  ]);

const missingParent = (id) =>
  Object.assign(new Error(`Missing revision parent ${id}`), {
    code: 'ERR_REVISION_PARENT_MISSING',
    revision: id,
  });

const reconstructionLimit = () =>
  Object.assign(new RangeError('Revision reconstruction limit exceeded'), {
    code: 'ERR_REVISION_RECONSTRUCTION_LIMIT',
  });

const unresolved = (error) =>
  error.code === 'ERR_REVISION_PARENT_MISSING' ||
  error.code === 'ERR_REVISION_CHANGE_INVALID' ||
  error.code === 'ERR_REVISION_RECONSTRUCTION_LIMIT';

const topological = (graph) => {
  const pending = new Map();
  const children = new Map();
  const ordered = [];
  for (const id of [...graph.keys()].sort()) {
    let count = 0;
    for (const parent of graph.get(id)) {
      if (!graph.has(parent)) continue;
      if (!children.has(parent)) children.set(parent, []);
      children.get(parent).push(id);
      count++;
    }
    pending.set(id, count);
    if (count === 0) ordered.push(id);
  }
  for (const id of ordered) {
    for (const child of children.get(id) ?? []) {
      const count = pending.get(child) - 1;
      pending.set(child, count);
      if (count === 0) ordered.push(child);
    }
  }
  if (ordered.length !== graph.size) {
    throw new Error('Revision graph has a cycle');
  }
  return ordered;
};

const graphHeads = (graph) => {
  const heads = new Set(graph.keys());
  for (const parents of graph.values()) {
    for (const parent of parents) heads.delete(parent);
  }
  return [...heads].sort();
};

const ancestors = (graph, start, stop) => {
  const seen = new Set();
  const pending = [start];
  while (pending.length > 0) {
    const id = pending.pop();
    if (id === stop || seen.has(id)) continue;
    seen.add(id);
    for (const parent of graph.get(id) ?? []) pending.push(parent);
  }
  return seen;
};

const commonAncestor = (graph, [left, right]) => {
  const leftAncestors = ancestors(graph, left);
  const rightAncestors = ancestors(graph, right);
  const common = new Set();
  for (const id of leftAncestors) {
    if (rightAncestors.has(id)) common.add(id);
  }
  // A common node's known parents cannot be best common ancestors.
  const best = new Set(common);
  for (const id of common) {
    for (const parent of graph.get(id) ?? []) best.delete(parent);
  }
  if (best.size !== 1) return null;
  const [base] = best;
  if (!graph.has(base)) return null;
  for (const head of [left, right]) {
    for (const id of ancestors(graph, head, base)) {
      if (!graph.has(id)) return null;
    }
  }
  return base;
};

class Revisions {
  #resource;
  #store;
  #maxDepth;
  #maxDeltaBytes;
  #maxReconstructionBytes;
  #maxRevisionBytes;

  constructor(resource, store, options = {}) {
    const {
      maxDepth = 32,
      maxDeltaBytes = 256 * 1024,
      maxReconstructionBytes = 2 * 1024 * 1024,
      maxRevisionBytes = 1024 * 1024,
    } = options;
    if (
      ![
        maxDepth,
        maxDeltaBytes,
        maxReconstructionBytes,
        maxRevisionBytes,
      ].every((limit) => Number.isSafeInteger(limit) && limit > 0)
    ) {
      throw new RangeError('Invalid revision limits');
    }
    this.#resource = resource;
    this.#store = store;
    this.#maxDepth = maxDepth;
    this.#maxDeltaBytes = maxDeltaBytes;
    this.#maxReconstructionBytes = maxReconstructionBytes;
    this.#maxRevisionBytes = maxRevisionBytes;
  }

  async #graph() {
    const graph = new Map();
    for await (const { id, parents } of this.#store.entries()) {
      graph.set(id, parents);
    }
    return graph;
  }

  async heads() {
    return this.#availableHeads(await this.#store.heads());
  }

  async #availableHeads({ heads, required }) {
    if (required.length > 0) return this.#heads(await this.#graph());
    for (const id of heads) {
      const available = await this.#available(await this.#store.get(id));
      if (!available) {
        return this.#heads(await this.#graph());
      }
    }
    return heads;
  }

  async #available(revision) {
    if (!revision) return false;
    try {
      const { anchor } = await this.#reconstruct(revision, false);
      if (anchor.parents.length > 1) {
        for (const id of anchor.parents) {
          const parent = await this.#store.get(id);
          if (!parent) return false;
          await this.#reconstruct(parent, false);
        }
      }
      return true;
    } catch (error) {
      if (!unresolved(error)) throw error;
      return false;
    }
  }

  async #heads(graph) {
    const covered = new Set();
    const heads = [];
    for (const id of topological(graph).reverse()) {
      const parents = graph.get(id);
      const uncovered = !covered.has(id);
      if (uncovered || parents.length > 1) {
        const revision = await this.#store.get(id);
        if (!revision) continue;
        if (uncovered) {
          if (!hasSnapshot(revision)) {
            const data = await this.read(revision, false);
            if (data === undefined) continue;
          }
          heads.push(id);
        }
        if (parents.length > 1) {
          const available = await this.#available(revision);
          if (!available) continue;
        }
      }
      for (const parent of parents) covered.add(parent);
    }
    return heads.sort();
  }

  async *history() {
    for (const id of topological(await this.#graph())) {
      const revision = await this.#store.get(id);
      if (revision) yield revision;
    }
  }

  async #reconstruct(revision, copy = true) {
    const deltas = [];
    let deltaBytes = 0;
    let current = revision;
    while (!hasSnapshot(current)) {
      const {
        state: { changes },
        parents: [parent],
      } = current;
      deltaBytes += jsonBytes(changes);
      deltas.push(changes);
      if (deltas.length > this.#maxDepth || deltaBytes > this.#maxDeltaBytes) {
        throw reconstructionLimit();
      }
      current = await this.#store.get(parent);
      if (current === null) throw missingParent(parent);
    }
    const { snapshot } = current.state;
    const snapshotBytes = jsonBytes(snapshot);
    if (snapshotBytes + deltaBytes > this.#maxReconstructionBytes) {
      throw reconstructionLimit();
    }
    const data = copy || deltas.length ? structuredClone(snapshot) : snapshot;
    for (const changes of deltas.reverse()) applyChanges(data, changes);
    return {
      data,
      anchor: current,
      depth: deltas.length,
      snapshotBytes,
      deltaBytes,
    };
  }

  async read(revision, copy = true) {
    let data;
    try {
      ({ data } = await this.#reconstruct(revision, copy));
    } catch (error) {
      if (!unresolved(error)) throw error;
    }
    return data;
  }

  #checkSize({ id, resource, parents, provenance, state }) {
    if (
      jsonBytes({ id, resource, parents, provenance, ...state }) >
      this.#maxRevisionBytes
    ) {
      throw new RangeError('Revision is too large');
    }
  }

  async #save(parents, provenance, state) {
    const resource = this.#resource;
    const id = await revisionId(resource, parents, provenance, state);
    const revision = { id, resource, parents, provenance, state };
    this.#checkSize(revision);
    return this.#store.put(revision);
  }

  async append(value, parents, provenance, sync) {
    if (
      !jsonObject(value) ||
      !isJson(value, 0) ||
      (provenance !== undefined && !isJson(provenance, 0))
    ) {
      throw new TypeError('Revision fields and provenance must be JSON');
    }
    const snapshot = canonicalize(value);
    const meta = canonicalize(provenance);
    let ordered = parents === undefined ? undefined : orderParents(parents);
    if (!ordered?.length) {
      const index = await this.#store.heads();
      const heads = await this.#availableHeads(index);
      if (heads.length === 0 && index.heads.length > 0) {
        throw new Error('Revision history is incomplete');
      }
      if (ordered && heads.length > 0) {
        throw new Error('Revision needs a parent');
      }
      if (heads.length > 1) throw new Error('Select a revision parent');
      ordered = heads;
    }
    const snapshotBytes = jsonBytes(snapshot);
    if (snapshotBytes > this.#maxReconstructionBytes) {
      throw reconstructionLimit();
    }
    let previous;
    for (const id of ordered) {
      previous = await this.#store.get(id);
      if (!previous) throw missingParent(id);
    }
    if (ordered.length === 1 && !(sync && previous.sync === false)) {
      const base = await this.#reconstruct(previous, false);
      const changes = diffJson(base.data, snapshot);
      const accumulated = base.deltaBytes + jsonBytes(changes);
      if (
        base.depth < this.#maxDepth &&
        accumulated <= this.#maxDeltaBytes &&
        accumulated < snapshotBytes &&
        base.snapshotBytes + accumulated <= this.#maxReconstructionBytes
      ) {
        return this.#save(ordered, meta, { changes });
      }
    }
    return this.#save(ordered, meta, { snapshot });
  }

  async verify(revision) {
    const { id, resource, parents, provenance, state } = revision;
    const expected = await revisionId(
      resource,
      parents,
      canonicalize(provenance),
      canonicalize(state),
    );
    if (expected !== id) throw new Error(`Invalid revision digest ${id}`);
    this.#checkSize(revision);
    try {
      await this.#reconstruct(revision, false);
    } catch (error) {
      if (error.code !== 'ERR_REVISION_PARENT_MISSING') throw error;
    }
  }

  async #mergeBase(heads) {
    const [left, right] = heads;
    if (
      left.parents.length === 1 &&
      right.parents.length === 1 &&
      left.parents[0] === right.parents[0]
    ) {
      return this.#store.get(left.parents[0]);
    }
    const graph = new Map(heads.map(({ id, parents }) => [id, parents]));
    const visited = new Set(graph.keys());
    const pending = heads.flatMap(({ parents }) => parents);
    for (const id of pending) {
      if (visited.has(id)) continue;
      visited.add(id);
      const revision = await this.#store.get(id);
      if (!revision) continue;
      graph.set(id, revision.parents);
      for (const parent of revision.parents) pending.push(parent);
    }
    const base = commonAncestor(graph, [left.id, right.id]);
    if (base === null) return null;
    return heads.find(({ id }) => id === base) ?? this.#store.get(base);
  }

  async merge(parents) {
    const ordered =
      parents === undefined ? await this.heads() : orderParents(parents);
    if (ordered.length !== 2) return null;
    const heads = await Promise.all(ordered.map((id) => this.#store.get(id)));
    if (heads.some((revision) => !revision)) return null;
    const root = await this.#mergeBase(heads);
    if (!root) return null;
    const [ancestor, left, right] = await Promise.all([
      this.read(root, false),
      ...heads.map((head) => this.read(head, false)),
    ]);
    if (ancestor === undefined || left === undefined || right === undefined) {
      return null;
    }
    const snapshot = mergeJson(ancestor, left, right);
    if (snapshot === CONFLICT) return null;
    const state = { snapshot: canonicalize(snapshot) };
    if (jsonBytes(state.snapshot) > this.#maxReconstructionBytes) {
      throw reconstructionLimit();
    }
    return this.#save(ordered, undefined, state);
  }

  async compact({ retain = [] } = {}) {
    const graph = await this.#graph();
    const ordered = topological(graph);
    const tips = graphHeads(graph);
    // A later snapshot can stand alone while an earlier merge still has
    // unresolved parents. Compaction must preserve that merge and its branches.
    const check = new Set(tips);
    for (const [id, parents] of graph) {
      if (parents.length > 1) check.add(id);
    }
    for (const id of check) {
      const available = await this.#available(await this.#store.get(id));
      if (!available) return [];
    }
    const keep = new Set(retain);
    for (const id of keep) {
      if (!graph.has(id)) throw new Error(`Unknown retained revision ${id}`);
    }
    // Keep descendants of explicitly retained revisions so archived history
    // continues to reach its original heads across snapshot boundaries.
    for (const id of ordered) {
      if (graph.get(id).some((parent) => keep.has(parent))) {
        keep.add(id);
      }
    }
    for (const id of tips) keep.add(id);
    for (const id of ordered.toReversed()) {
      if (!keep.has(id)) continue;
      const parents = graph.get(id);
      if (parents.length === 0) continue;
      if (parents.length === 1) {
        const revision = await this.#store.get(id);
        if (!revision) return [];
        if (!needsRevisionParents(revision)) continue;
      }
      for (const parent of parents) keep.add(parent);
    }
    const pruned = ordered.filter((id) => !keep.has(id));
    await this.#store.prune(pruned, graph);
    return pruned;
  }
}

module.exports = { Revisions, needsRevisionParents };
