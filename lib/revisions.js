'use strict';

const { calculateHash } = require('./crypto-node.js');
const { isJson } = require('./crdt.js');
const {
  PARENT_LIMIT,
  canonicalize,
  isRecordId,
  isRevision,
} = require('./record-state.js');

const encoder = new TextEncoder();
const textBytes = (text) => encoder.encode(text).byteLength;
const jsonBytes = (value) => textBytes(JSON.stringify(value));
const jsonObject = (value) =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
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

const comparePath = (a, b) => {
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
  }
  return a.length - b.length;
};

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

const validateChanges = (changes) => {
  if (!Array.isArray(changes)) throw new TypeError('Invalid revision changes');
  let previous;
  for (const change of changes) {
    if (!Array.isArray(change) || change.length < 1 || change.length > 2) {
      throw new TypeError('Invalid revision change');
    }
    const [path, value] = change;
    if (
      !Array.isArray(path) ||
      path.length > 33 ||
      [...path].some(
        (key) => typeof key !== 'string' || !isJson({ [key]: null }, 0),
      ) ||
      (change.length === 1 && path.length === 0) ||
      (change.length === 2 && !isJson(value, path.length))
    ) {
      throw new TypeError('Invalid revision change value or path');
    }
    if (
      previous &&
      (comparePath(previous, path) >= 0 ||
        comparePath(previous, path.slice(0, previous.length)) === 0)
    ) {
      throw new TypeError('Overlapping or unordered revision changes');
    }
    previous = path;
  }
};

const applyChanges = (data, changes) => {
  for (const change of changes) {
    const [path, value] = change;
    if (path.length === 0) return structuredClone(value);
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
  return data;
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

const hasSnapshot = (revision) => Object.hasOwn(revision, 'snapshot');

const isRevisionBody = (body) => {
  if (!jsonObject(body) || Object.keys(body).length !== 1) return false;
  if (hasSnapshot(body)) return isJson(body.snapshot, 0);
  if (!Object.hasOwn(body, 'changes')) return false;
  try {
    validateChanges(body.changes);
    return true;
  } catch (error) {
    if (error instanceof TypeError) return false;
    throw error;
  }
};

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
    for (const parent of graph.get(id).parents) {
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
  for (const { parents } of graph.values()) {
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
    for (const parent of graph.get(id)?.parents ?? []) pending.push(parent);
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
    for (const parent of graph.get(id)?.parents ?? []) best.delete(parent);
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
  #store;
  #maxDepth;
  #maxDeltaBytes;
  #maxReconstructionBytes;
  #maxRevisionBytes;

  constructor(store, options = {}) {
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
    this.#store = store;
    this.#maxDepth = maxDepth;
    this.#maxDeltaBytes = maxDeltaBytes;
    this.#maxReconstructionBytes = maxReconstructionBytes;
    this.#maxRevisionBytes = maxRevisionBytes;
  }

  async get(resource, id) {
    if (!isRecordId(resource) || !isRevision(id)) {
      throw new TypeError('Invalid revision identity');
    }
    const revision = await this.#store.get(resource, id);
    if (revision && (revision.resource !== resource || revision.id !== id)) {
      throw new Error(`Corrupt revision ${id}`);
    }
    return revision ?? null;
  }

  async #graph(resource) {
    if (!isRecordId(resource)) throw new TypeError('Invalid revision resource');
    const graph = new Map();
    for await (const revision of this.#store.entries(resource)) {
      const { id, parents } = revision;
      if (!isRevision(id) || revision.resource !== resource) {
        throw new Error(`Corrupt revision ${id}`);
      }
      graph.set(id, { parents, snapshot: hasSnapshot(revision) });
    }
    return graph;
  }

  async heads(resource) {
    const tips = await this.#store.heads(resource);
    for (const id of tips) {
      const revision = await this.get(resource, id);
      const available = await this.#available(resource, revision);
      if (!available) {
        return this.#heads(resource, await this.#graph(resource));
      }
    }
    return tips;
  }

  async #available(resource, revision) {
    if (!revision) return false;
    try {
      const anchor = hasSnapshot(revision)
        ? revision
        : (await this.#reconstruct(resource, revision)).anchor;
      if (anchor.parents.length > 1) {
        for (const id of anchor.parents) {
          const data = await this.readAvailable(resource, id);
          if (data === undefined) return false;
        }
      }
    } catch (error) {
      if (!unresolved(error)) throw error;
      return false;
    }
    return true;
  }

  async #heads(resource, graph) {
    const covered = new Set();
    const heads = [];
    for (const id of topological(graph).reverse()) {
      const { parents, snapshot } = graph.get(id);
      if (!covered.has(id)) {
        if (!snapshot) {
          const data = await this.readAvailable(resource, id);
          if (data === undefined) continue;
        }
        heads.push(id);
      }
      if (parents.length > 1) {
        const revision = await this.get(resource, id);
        const available = await this.#available(resource, revision);
        if (!available) continue;
      }
      for (const parent of parents) covered.add(parent);
    }
    return heads.sort();
  }

  async *history(resource) {
    const graph = await this.#graph(resource);
    for (const id of topological(graph)) {
      const revision = await this.get(resource, id);
      if (revision) yield revision;
    }
  }

  async #reconstruct(resource, revision) {
    const deltas = [];
    let deltaBytes = 0;
    let current = revision;
    while (!hasSnapshot(current)) {
      const {
        changes,
        parents: [parent],
      } = current;
      deltaBytes += jsonBytes(changes);
      deltas.push(changes);
      if (deltas.length > this.#maxDepth || deltaBytes > this.#maxDeltaBytes) {
        throw reconstructionLimit();
      }
      current = await this.get(resource, parent);
      if (current === null) throw missingParent(parent);
    }
    const snapshotBytes = jsonBytes(current.snapshot);
    if (snapshotBytes + deltaBytes > this.#maxReconstructionBytes) {
      throw reconstructionLimit();
    }
    let data = structuredClone(current.snapshot);
    for (const changes of deltas.reverse()) data = applyChanges(data, changes);
    return {
      data,
      anchor: current,
      depth: deltas.length,
      snapshotBytes,
      deltaBytes,
    };
  }

  async read(resource, id) {
    const revision = await this.get(resource, id);
    let data;
    if (revision !== null) {
      ({ data } = await this.#reconstruct(resource, revision));
    }
    return data;
  }

  async readAvailable(resource, id) {
    let data;
    try {
      data = await this.read(resource, id);
    } catch (error) {
      if (!unresolved(error)) throw error;
    }
    return data;
  }

  async #save(resource, parents, provenance, body) {
    const id = await revisionId(resource, parents, provenance, body);
    const existing = await this.get(resource, id);
    if (existing !== null) return existing;
    const revision = { resource, id, parents, ...body };
    if (provenance !== undefined) revision.provenance = provenance;
    if (jsonBytes(revision) > this.#maxRevisionBytes) {
      throw new RangeError('Revision is too large');
    }
    await this.#store.put(resource, revision);
    return revision;
  }

  async append(resource, value, options = {}) {
    if (!isRecordId(resource)) throw new TypeError('Invalid revision resource');
    const { parent, parents, provenance, forceSnapshot = false } = options;
    if (parent !== undefined && parents !== undefined) {
      throw new TypeError('Specify one parent or a list of parents');
    }
    if (
      !isJson(value, 0) ||
      (provenance !== undefined && !isJson(provenance, 0))
    ) {
      throw new TypeError('Invalid revision JSON');
    }
    const snapshot = canonicalize(value);
    const meta = canonicalize(provenance);
    const explicit = parent === undefined ? parents : [parent];
    let ordered = explicit === undefined ? undefined : orderParents(explicit);
    if (!ordered || ordered.length === 0) {
      const heads = await this.heads(resource);
      if (
        heads.length === 0 &&
        (await this.#store.heads(resource)).length > 0
      ) {
        throw new Error('Revision history is incomplete');
      }
      if (ordered && heads.length > 0) {
        throw new Error('Revision needs a parent');
      }
      if (heads.length > 1) throw new Error('Select a revision parent');
      ordered ??= heads;
    }
    const snapshotBytes = jsonBytes(snapshot);
    if (snapshotBytes > this.#maxReconstructionBytes) {
      throw reconstructionLimit();
    }
    let previous;
    for (const id of ordered) {
      previous = await this.get(resource, id);
      if (previous === null) throw missingParent(id);
    }
    if (ordered.length === 1 && !forceSnapshot) {
      const base = await this.#reconstruct(resource, previous);
      const changes = diffJson(base.data, snapshot);
      const deltaBytes = jsonBytes(changes);
      const accumulated = base.deltaBytes + deltaBytes;
      if (
        base.depth < this.#maxDepth &&
        accumulated <= this.#maxDeltaBytes &&
        accumulated < snapshotBytes &&
        base.snapshotBytes + accumulated <= this.#maxReconstructionBytes
      ) {
        return this.#save(resource, ordered, meta, { changes });
      }
    }
    return this.#save(resource, ordered, meta, { snapshot });
  }

  async ingest(resource, revision, { allowMissing = false } = {}) {
    if (!isRecordId(resource) || revision?.resource !== resource) {
      throw new TypeError('Invalid revision resource');
    }
    const { id, parents, provenance } = revision;
    const ordered = orderParents(parents);
    if (
      !isRevision(id) ||
      ordered.includes(id) ||
      !ordered.every((parent, i) => parent === parents[i]) ||
      (provenance !== undefined && !isJson(provenance, 0)) ||
      hasSnapshot(revision) === Object.hasOwn(revision, 'changes')
    ) {
      throw new TypeError('Invalid revision envelope');
    }
    const meta = canonicalize(provenance);
    let body;
    if (hasSnapshot(revision)) {
      if (!isJson(revision.snapshot, 0)) {
        throw new TypeError('Invalid snapshot');
      }
      body = { snapshot: canonicalize(revision.snapshot) };
    } else {
      if (ordered.length !== 1) throw new TypeError('A delta needs one parent');
      validateChanges(revision.changes);
      body = { changes: canonicalize(revision.changes) };
    }
    const expected = await revisionId(resource, ordered, meta, body);
    if (expected !== id) {
      throw new Error(`Invalid revision digest ${id}`);
    }
    if (
      jsonBytes({ resource, id, parents: ordered, provenance: meta, ...body }) >
      this.#maxRevisionBytes
    ) {
      throw new RangeError('Revision is too large');
    }
    const existing = await this.get(resource, id);
    if (existing !== null) return existing;
    try {
      await this.#reconstruct(resource, { parents: ordered, ...body });
    } catch (error) {
      if (!allowMissing || error.code !== 'ERR_REVISION_PARENT_MISSING') {
        throw error;
      }
    }
    return this.#save(resource, ordered, meta, body);
  }

  async merge(resource, parents) {
    const ordered =
      parents === undefined
        ? await this.heads(resource)
        : orderParents(parents);
    if (ordered.length !== 2) return null;
    const graph = await this.#graph(resource);
    const base = commonAncestor(graph, ordered);
    if (base === null) return null;
    const ancestor = await this.readAvailable(resource, base);
    const left = await this.readAvailable(resource, ordered[0]);
    const right = await this.readAvailable(resource, ordered[1]);
    if (ancestor === undefined || left === undefined || right === undefined) {
      return null;
    }
    const snapshot = mergeJson(ancestor, left, right);
    if (snapshot === CONFLICT) return null;
    return this.append(resource, snapshot, { parents: ordered });
  }

  async compact(resource, { retain = [] } = {}) {
    const graph = await this.#graph(resource);
    const ordered = topological(graph);
    const tips = graphHeads(graph);
    for (const id of tips) {
      const revision = await this.get(resource, id);
      const available = await this.#available(resource, revision);
      if (!available) return [];
    }
    const keep = new Set(retain);
    for (const id of keep) {
      if (!graph.has(id)) throw new Error(`Unknown retained revision ${id}`);
    }
    // Keep descendants of explicitly retained revisions so archived history
    // continues to reach its original heads across snapshot boundaries.
    for (const id of ordered) {
      if (graph.get(id).parents.some((parent) => keep.has(parent))) {
        keep.add(id);
      }
    }
    for (const id of tips) keep.add(id);
    for (const id of ordered.toReversed()) {
      const { parents, snapshot } = graph.get(id);
      if (!keep.has(id)) continue;
      if (!snapshot || parents.length > 1) {
        for (const parent of parents) keep.add(parent);
      }
    }
    const pruned = ordered.filter((id) => !keep.has(id));
    await this.#store.prune(resource, pruned);
    return pruned;
  }
}

module.exports = { Revisions, isRevisionBody };
