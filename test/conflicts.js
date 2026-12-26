'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { digest } = require('../lib/format.js');
const { createMemoryFiles } = require('../lib/fsi-memory.js');
const { createRevision, reconstruct } = require('../lib/revisions.js');
const { mergeRevisions } = require('../lib/revisions.js');
const conflicts = require('../lib/conflicts.js');
const { conflictKey, analyzeConflict, conflictDescriptor } = conflicts;
const { decideResolution, reconcile, conflictPolicyOf } = conflicts;
const { ConflictResolvers, ConflictAnnotations } = conflicts;

const identity = { id: 'doc', entity: 'Draft', scope: 'global' };
const present = (value) => ({ present: true, value });
const NONE = new ConflictResolvers();
const SELF = { resolvers: NONE, authority: 'none' };

const ancestorsOf = async (load, hash) => {
  const seen = new Set();
  const stack = [hash];
  let isMissing = false;
  while (stack.length > 0) {
    const current = stack.pop();
    if (seen.has(current)) continue;
    const node = await load(current);
    if (!node) {
      isMissing = true;
      continue;
    }
    seen.add(current);
    for (const parent of node.parents) stack.push(parent);
  }
  return { seen, isMissing };
};

// The strict rule: a unique lowest common ancestor, else a reason
const strictBase = (load) => async (left, right) => {
  const ours = await ancestorsOf(load, left);
  const theirs = await ancestorsOf(load, right);
  if (ours.isMissing || theirs.isMissing) {
    return { base: null, reason: 'missing' };
  }
  const common = [...ours.seen].filter((hash) => theirs.seen.has(hash));
  const lowest = [];
  for (const candidate of common) {
    let isBelow = false;
    for (const other of common) {
      if (other === candidate) continue;
      const { seen } = await ancestorsOf(load, other);
      if (seen.has(candidate)) isBelow = true;
    }
    if (!isBelow) lowest.push(candidate);
  }
  if (lowest.length === 0) return { base: null, reason: 'unrelated' };
  if (lowest.length > 1) return { base: null, reason: 'ambiguous' };
  return { base: lowest[0], reason: '' };
};

// A replica's revision graph in memory, read through the module interface
const createGraph = (record = identity) => {
  const nodes = new Map();
  const load = async (hash) => nodes.get(hash) ?? null;
  const add = async (state, parents = []) => {
    const created = await createRevision(record, state, parents, 1, load);
    nodes.set(created.hash, created.node);
    return created.hash;
  };
  const copy = (other) => {
    for (const [hash, node] of other.nodes) nodes.set(hash, node);
  };
  const graph = {
    base: strictBase(load),
    state: (hash) => reconstruct(hash, load),
  };
  return { nodes, load, add, copy, graph };
};

const fork = async (base, left, right) => {
  const replica = createGraph();
  const root = await replica.add(present(base));
  const ours = await replica.add(present(left), [root]);
  const theirs = await replica.add(present(right), [root]);
  const heads = [ours, theirs].sort();
  const record = { ...identity, heads };
  return { replica, root, ours, theirs, heads, record };
};

const annotate = (heads, origins) => ({
  format: 1,
  id: identity.id,
  heads,
  origins,
  stale: false,
  kept: false,
  since: 5,
});

const commit = async (replica, decision) => {
  const { state, parents } = decision;
  return replica.add(state, parents);
};

test('Conflict key binds the record and its versions', async () => {
  const { heads } = await fork({ a: 1 }, { a: 2 }, { a: 3 });
  const key = await conflictKey(identity, heads);
  const domain = [identity.id, identity.entity, identity.scope, heads];
  assert.equal(key, await digest('gs:conflict:1', domain));
  assert.equal(await conflictKey(identity, heads.toReversed()), key);
  const other = { ...identity, scope: 'other' };
  assert.notEqual(await conflictKey(other, heads), key);
  const fewer = [heads[0], '0'.repeat(64)];
  assert.notEqual(await conflictKey(identity, fewer), key);
});

test('Descriptor reports heads, origins, base, merged and paths', async () => {
  const base = { a: 1, b: 1, c: 1 };
  const left = { a: 2, b: 1, c: 1, d: 'left' };
  const right = { a: 1, b: 2, c: 3, d: 'right' };
  const { replica, root, ours, theirs, record } = await fork(base, left, right);
  const origins = { [ours]: 'local', [theirs]: 'remote' };
  const annotation = annotate(record.heads, origins);
  const analysis = await analyzeConflict(record, annotation, replica.graph);
  const descriptor = conflictDescriptor(analysis);
  assert.equal(descriptor.id, 'doc');
  assert.equal(descriptor.reason, 'conflict');
  assert.equal(descriptor.key, await conflictKey(identity, record.heads));
  assert.equal(descriptor.since, 5);
  assert.deepEqual(descriptor.base, {
    revision: root,
    value: base,
    deleted: false,
  });
  assert.deepEqual(descriptor.merged, { a: 2, b: 2, c: 3 });
  assert.deepEqual(descriptor.paths, [['d']]);
  const byRevision = new Map(
    descriptor.heads.map((head) => [head.revision, head]),
  );
  assert.deepEqual(byRevision.get(ours), {
    revision: ours,
    value: left,
    deleted: false,
    origin: 'local',
  });
  assert.equal(byRevision.get(theirs).origin, 'remote');

  // An annotation of other heads is stale and is not used
  const stale = annotate([ours, root].sort(), {
    [ours]: 'local',
    [root]: 'local',
  });
  const unannotated = await analyzeConflict(record, stale, replica.graph);
  const plain = conflictDescriptor(unannotated);
  assert.ok(plain.heads.every((head) => head.origin === 'unknown'));
  assert.equal(plain.since, null);
});

test('Heads without a strict base have no merged value', async () => {
  const replica = createGraph();
  const left = await replica.add(present({ a: 1 }));
  const right = await replica.add(present({ a: 2 }));
  const record = { ...identity, heads: [left, right].sort() };
  const analysis = await analyzeConflict(record, null, replica.graph);
  const descriptor = conflictDescriptor(analysis);
  assert.equal(descriptor.reason, 'unrelated');
  assert.equal(descriptor.base, null);
  assert.equal(descriptor.merged, null);
  assert.deepEqual(descriptor.paths, [[]]);
  const single = { ...identity, heads: [left] };
  assert.equal(await analyzeConflict(single, null, replica.graph), null);
});

test('A changed key writes nothing', async () => {
  const { replica, record } = await fork({ a: 1 }, { a: 2 }, { a: 3 });
  const files = createMemoryFiles();
  const annotations = new ConflictAnnotations(files);
  await annotations.mark(identity.id, record.heads);
  const before = await files.read(
    'conflicts',
    (await files.list('conflicts'))[0],
  );
  const analysis = await analyzeConflict(record, null, replica.graph);
  const stale = '0'.repeat(64);
  for (const strategy of ['automatic', 'manual', 'keep-both']) {
    const options = { key: stale, strategy, value: { a: 9 } };
    await assert.rejects(decideResolution(analysis, options, SELF), {
      code: 'ECONFLICT',
      message: 'Conflict changed',
    });
  }
  const options = { key: analysis.key, strategy: 'automatic' };
  await assert.rejects(decideResolution(null, options, SELF), {
    code: 'ECONFLICT',
    message: 'Conflict changed',
  });
  const names = await files.list('conflicts');
  assert.equal(names.length, 1);
  assert.equal(await files.read('conflicts', names[0]), before);
  assert.equal(replica.nodes.size, 3);
});

test('Automatic resolution merges like the revision merge', async () => {
  const clean = await fork({ a: 1, b: 1 }, { a: 2, b: 1 }, { a: 1, b: 2 });
  const analysis = await analyzeConflict(
    clean.record,
    null,
    clean.replica.graph,
  );
  assert.equal(analysis.reason, '');
  const options = { key: analysis.key, strategy: 'automatic' };
  const decision = await decideResolution(analysis, options, SELF);
  assert.deepEqual(decision.state, present({ a: 2, b: 2 }));
  assert.deepEqual(decision.parents, clean.record.heads);
  const hash = await commit(clean.replica, decision);
  const [left, right] = clean.record.heads;
  const expected = await mergeRevisions(
    identity,
    left,
    right,
    clean.replica.load,
  );
  assert.equal(hash, expected.hash);

  const reconciled = await reconcile(
    'automatic',
    clean.record,
    clean.replica.graph,
  );
  assert.deepEqual(reconciled, decision);

  const conflicting = await fork({ a: 1 }, { a: 2 }, { a: 3 });
  const other = await analyzeConflict(
    conflicting.record,
    null,
    conflicting.replica.graph,
  );
  const attempt = { key: other.key, strategy: 'automatic' };
  await assert.rejects(decideResolution(other, attempt, SELF), {
    code: 'ECONFLICT',
    message: 'Conflict cannot be merged automatically',
  });
  const kept = await reconcile(
    'automatic',
    conflicting.record,
    conflicting.replica.graph,
  );
  assert.equal(kept, null);
});

test('Manual resolution writes the value built by the user', async () => {
  const { replica, record } = await fork({ a: 1 }, { a: 2 }, { a: 3 });
  const analysis = await analyzeConflict(record, null, replica.graph);
  const options = { key: analysis.key, strategy: 'manual', value: { a: 4 } };
  const decision = await decideResolution(analysis, options, SELF);
  assert.deepEqual(decision, {
    kept: false,
    state: present({ a: 4 }),
    parents: record.heads,
    identical: false,
  });
  const missing = { key: analysis.key, strategy: 'manual' };
  await assert.rejects(decideResolution(analysis, missing, SELF), TypeError);
  const unknown = { key: analysis.key, strategy: 'newest' };
  await assert.rejects(decideResolution(analysis, unknown, SELF), {
    message: 'Unknown conflict strategy',
  });
});

test('Preferences apply per path after compatible changes', async () => {
  const base = { a: 1, b: 1, c: 1 };
  const left = { a: 2, b: 1, c: 'left' };
  const right = { a: 1, b: 2, c: 'right' };
  const { replica, ours, theirs, record } = await fork(base, left, right);
  const origins = { [ours]: 'local', [theirs]: 'remote' };
  const annotation = annotate(record.heads, origins);
  const analysis = await analyzeConflict(record, annotation, replica.graph);
  const { key } = analysis;
  const local = await decideResolution(
    analysis,
    { key, strategy: 'prefer-local' },
    SELF,
  );
  assert.deepEqual(local.state, present({ a: 2, b: 2, c: 'left' }));
  const remote = await decideResolution(
    analysis,
    { key, strategy: 'prefer-remote' },
    SELF,
  );
  assert.deepEqual(remote.state, present({ a: 2, b: 2, c: 'right' }));
  const chosen = { key, strategy: 'prefer-local', prefer: theirs };
  const explicit = await decideResolution(analysis, chosen, SELF);
  assert.deepEqual(explicit.state, present({ a: 2, b: 2, c: 'right' }));

  // Without origins, or with an unknown head, the preference is not defined
  const plain = await analyzeConflict(record, null, replica.graph);
  const options = { key, strategy: 'prefer-local' };
  await assert.rejects(decideResolution(plain, options, SELF), {
    code: 'EINVALID',
    message: 'Preferred version is ambiguous',
  });
  const both = annotate(record.heads, { [ours]: 'local', [theirs]: 'local' });
  const twice = await analyzeConflict(record, both, replica.graph);
  await assert.rejects(decideResolution(twice, options, SELF), {
    code: 'EINVALID',
  });
  const stranger = { key, strategy: 'prefer-remote', prefer: '0'.repeat(64) };
  await assert.rejects(decideResolution(analysis, stranger, SELF), {
    code: 'EINVALID',
  });
  for (const policy of ['prefer-local', 'prefer-remote', 'manual']) {
    const entity = { strategy: 'versioned', conflicts: policy };
    assert.throws(() => conflictPolicyOf(entity, NONE), { code: 'ESCHEMA' });
  }
});

test('Preferring an edit over a deletion keeps the whole edit', async () => {
  const replica = createGraph();
  const root = await replica.add(present({ a: 1, b: 1 }));
  const edited = await replica.add(present({ a: 2, b: 1 }), [root]);
  const deleted = await replica.add({ present: false }, [root]);
  const record = { ...identity, heads: [edited, deleted].sort() };
  const analysis = await analyzeConflict(record, null, replica.graph);
  assert.equal(analysis.reason, 'conflict');
  assert.deepEqual(conflictDescriptor(analysis).paths, [[]]);
  const { key } = analysis;
  const keepEdit = { key, strategy: 'prefer-remote', prefer: edited };
  const kept = await decideResolution(analysis, keepEdit, SELF);
  assert.deepEqual(kept.state, present({ a: 2, b: 1 }));
  const keepDeletion = { key, strategy: 'prefer-local', prefer: deleted };
  const removed = await decideResolution(analysis, keepDeletion, SELF);
  assert.deepEqual(removed.state, { present: false });
});

test('Keep-both sets kept and turns off the unattended merge', async () => {
  const clean = await fork({ a: 1, b: 1 }, { a: 2, b: 1 }, { a: 1, b: 2 });
  const { record, replica } = clean;
  assert.equal(await reconcile('keep-both', record, replica.graph), null);
  assert.ok(await reconcile('automatic', record, replica.graph));

  const files = createMemoryFiles();
  const annotations = new ConflictAnnotations(files, { now: () => 7 });
  await annotations.mark(identity.id, record.heads, { stale: true });
  const analysis = await analyzeConflict(record, null, replica.graph);
  const options = { key: analysis.key, strategy: 'keep-both' };
  const decision = await decideResolution(analysis, options, SELF);
  assert.deepEqual(decision, {
    kept: true,
    state: null,
    parents: record.heads,
    identical: false,
  });
  const marked = await annotations.keep(identity.id, decision.parents);
  assert.equal(marked.kept, true);
  assert.equal(marked.stale, true);
  const read = await annotations.read(identity.id);
  const descriptor = conflictDescriptor(
    await analyzeConflict(record, read, replica.graph),
  );
  assert.equal(descriptor.kept, true);
  assert.equal(descriptor.stale, true);
  assert.equal(descriptor.since, 7);
  assert.deepEqual(descriptor.merged, { a: 2, b: 2 });

  // Identical competing states still converge
  const twins = createGraph();
  const one = await twins.add(present({ a: 1 }));
  const two = await twins.add(present({ a: 1 }), [one]);
  const three = await twins.add(present({ a: 2 }), [one]);
  const four = await twins.add(present({ a: 1 }), [three]);
  const pair = { ...identity, heads: [two, four].sort() };
  const joined = await reconcile('keep-both', pair, twins.graph);
  assert.deepEqual(joined.state, present({ a: 1 }));
});

test('Deterministic resolvers converge, disagreeing ones stop', async () => {
  const base = { a: 1, list: ['x'] };
  const left = { a: 2, list: ['x', 'left'] };
  const right = { a: 1, list: ['x', 'right'] };
  const first = await fork(base, left, right);
  const second = createGraph();
  second.copy(first.replica);
  const union = (input) => {
    assert.ok(Object.isFrozen(input) && Object.isFrozen(input.heads[0]));
    assert.deepEqual(Object.keys(input).sort(), [
      'base',
      'entity',
      'heads',
      'id',
      'paths',
      'scope',
    ]);
    assert.deepEqual(input.paths, [['list']]);
    const items = input.heads.flatMap((head) => head.value.list);
    const value = { ...input.heads[0].value, a: 2 };
    value.list = Array.from(new Set(items)).sort();
    return { value };
  };
  const resolvers = new ConflictResolvers({ union });
  const policy = conflictPolicyOf(
    { strategy: 'versioned', conflicts: { custom: 'union' } },
    resolvers,
  );
  const options = { resolvers };
  const ours = await reconcile(
    policy,
    first.record,
    first.replica.graph,
    options,
  );
  const theirs = await reconcile(policy, first.record, second.graph, options);
  const hashA = await commit(first.replica, ours);
  const hashB = await commit(second, theirs);
  assert.equal(hashA, hashB);
  assert.deepEqual(ours.parents, first.record.heads);

  // Each replica's resolver answers differently: two resolutions remain
  let calls = 0;
  const label = (name) => () => {
    calls++;
    return { value: { a: name, list: [] } };
  };
  const policyA = { custom: 'mine' };
  const optionsA = { resolvers: new ConflictResolvers({ mine: label('A') }) };
  const optionsB = { resolvers: new ConflictResolvers({ mine: label('B') }) };
  const atA = await reconcile(
    policyA,
    first.record,
    first.replica.graph,
    optionsA,
  );
  const atB = await reconcile(policyA, first.record, second.graph, optionsB);
  const resolvedA = await commit(first.replica, atA);
  const resolvedB = await commit(second, atB);
  assert.notEqual(resolvedA, resolvedB);
  assert.equal(calls, 2);
  first.replica.copy(second);
  const pair = { ...identity, heads: [resolvedA, resolvedB].sort() };
  const analysis = await analyzeConflict(pair, null, first.replica.graph);
  assert.equal(analysis.reason, 'ambiguous');
  for (let i = 0; i < 3; i++) {
    const again = await reconcile(policyA, pair, first.replica.graph, optionsA);
    assert.equal(again, null);
  }
  assert.equal(calls, 2);
});

test('A failing resolver keeps the conflict and reports it', async () => {
  const { replica, record } = await fork({ a: 1 }, { a: 2 }, { a: 3 });
  const errors = [];
  const onError = (error) => errors.push(error);
  const resolvers = new ConflictResolvers({
    fail: () => {
      throw new Error('resolver failed');
    },
    invalid: () => ({ value: { a: 1 }, extra: true }),
    keep: () => null,
  });
  for (const custom of ['fail', 'invalid', 'keep']) {
    const options = { resolvers, onError };
    const result = await reconcile({ custom }, record, replica.graph, options);
    assert.equal(result, null);
  }
  assert.equal(errors.length, 2);
  assert.equal(errors[0].message, 'resolver failed');
  assert.equal(errors[1].message, 'Invalid conflict resolution');

  const analysis = await analyzeConflict(record, null, replica.graph);
  const context = { resolvers, authority: 'none' };
  const kept = { key: analysis.key, strategy: 'custom', resolver: 'keep' };
  assert.equal(await decideResolution(analysis, kept, context), null);
  const unknown = { key: analysis.key, strategy: 'custom', resolver: 'none' };
  await assert.rejects(decideResolution(analysis, unknown, context), {
    message: 'Unknown conflict resolver',
  });
  const deleted = new ConflictResolvers({ drop: () => ({ deleted: true }) });
  const drop = { key: analysis.key, strategy: 'custom', resolver: 'drop' };
  const decision = await decideResolution(analysis, drop, {
    resolvers: deleted,
  });
  assert.deepEqual(decision.state, { present: false });
});

test('Prefer-authority applies only on the authority replica', async () => {
  const { replica, ours, theirs, record } = await fork(
    { a: 1 },
    { a: 2 },
    { a: 3 },
  );
  const origins = { [ours]: 'local', [theirs]: 'remote' };
  const annotation = annotate(record.heads, origins);
  const analysis = await analyzeConflict(record, annotation, replica.graph);
  const options = { key: analysis.key, strategy: 'prefer-authority' };
  for (const authority of ['none', 'other']) {
    const context = { resolvers: NONE, authority };
    await assert.rejects(decideResolution(analysis, options, context), {
      code: 'EINVALID',
      message: 'Conflict strategy does not apply',
    });
  }
  const context = { resolvers: NONE, authority: 'self' };
  const decision = await decideResolution(analysis, options, context);
  assert.deepEqual(decision.state, present({ a: 2 }));
});

test('More than two heads accept only whole-head strategies', async () => {
  const replica = createGraph();
  const root = await replica.add(present({ a: 1 }));
  const heads = [];
  for (const value of [2, 3, 4]) {
    heads.push(await replica.add(present({ a: value }), [root]));
  }
  heads.sort();
  const record = { ...identity, heads };
  const origins = Object.fromEntries(heads.map((head) => [head, 'remote']));
  origins[heads[1]] = 'local';
  const annotation = annotate(heads, origins);
  const analysis = await analyzeConflict(record, annotation, replica.graph);
  assert.equal(analysis.reason, 'ambiguous');
  const { key } = analysis;
  const context = { resolvers: new ConflictResolvers({ any: () => null }) };
  for (const strategy of ['automatic', 'custom']) {
    const options = { key, strategy, resolver: 'any' };
    await assert.rejects(decideResolution(analysis, options, context), {
      code: 'EINVALID',
    });
  }
  const local = await decideResolution(
    analysis,
    { key, strategy: 'prefer-local' },
    context,
  );
  const expected = await reconstruct(heads[1], replica.load);
  assert.deepEqual(local.state, expected);
  assert.deepEqual(local.parents, heads);
  const manual = { key, strategy: 'manual', value: { a: 9 } };
  const decision = await decideResolution(analysis, manual, context);
  const hash = await commit(replica, decision);
  assert.deepEqual(replica.nodes.get(hash).parents, heads);
  const kept = await decideResolution(
    analysis,
    { key, strategy: 'keep-both' },
    context,
  );
  assert.equal(kept.kept, true);
  assert.equal(await reconcile('automatic', record, replica.graph), null);
});

test('Conflict policies are checked per entity', () => {
  const resolvers = new ConflictResolvers({ merge: () => null });
  const policyOf = (entity) => conflictPolicyOf(entity, resolvers);
  const versioned = { strategy: 'versioned' };
  assert.equal(policyOf(versioned), 'automatic');
  assert.equal(policyOf({ ...versioned, conflicts: 'keep-both' }), 'keep-both');
  const custom = { ...versioned, conflicts: { custom: 'merge' } };
  assert.deepEqual(policyOf(custom), { custom: 'merge' });
  const authority = { ...versioned, authority: 'hub' };
  assert.equal(policyOf(authority), 'prefer-authority');
  const explicit = { ...authority, conflicts: 'prefer-authority' };
  assert.equal(policyOf(explicit), 'prefer-authority');
  assert.equal(policyOf({ strategy: 'mutable' }), null);
  const invalid = [
    { strategy: 'mutable', conflicts: 'automatic' },
    { ...versioned, conflicts: 'prefer-authority' },
    { ...authority, conflicts: 'keep-both' },
    { ...versioned, conflicts: { custom: 'unknown' } },
    { ...versioned, conflicts: { custom: 'merge', extra: 1 } },
    { ...versioned, conflicts: 'newest' },
  ];
  for (const entity of invalid) {
    assert.throws(() => policyOf(entity), { code: 'ESCHEMA' });
  }
  assert.throws(() => new ConflictResolvers({ merge: 1 }), TypeError);
  assert.throws(() => new ConflictResolvers([]), TypeError);
});

test('Annotations follow the heads, list conflicts, skip damage', async () => {
  const files = createMemoryFiles();
  let time = 10;
  const annotations = new ConflictAnnotations(files, { now: () => time });
  const digests = (...values) =>
    values.map((value) => value.toString(16).padStart(64, '0'));
  const [a, b, c] = digests(1, 2, 3);
  const first = await annotations.mark('doc', [b, a], {
    origins: { [a]: 'local', [b]: 'remote' },
  });
  assert.deepEqual(first.heads, [a, b]);
  assert.equal(first.since, 10);
  await annotations.keep('doc', [a, b]);
  time = 20;
  // A third head continues the conflict and resets the decision
  const next = await annotations.mark('doc', [a, b, c], { stale: true });
  assert.deepEqual(next.origins, {
    [a]: 'local',
    [b]: 'remote',
    [c]: 'unknown',
  });
  assert.equal(next.since, 10);
  assert.equal(next.kept, false);
  assert.equal(next.stale, true);
  await assert.rejects(annotations.mark('doc', [a]), TypeError);
  await assert.rejects(
    annotations.mark('doc', [a, b], { origins: { [a]: 'mine' } }),
    TypeError,
  );

  const metas = new Map();
  const store = async (id, entity, heads) => {
    metas.set(id, {
      id,
      entity,
      scope: 'global',
      strategy: 'versioned',
      heads,
    });
    await annotations.mark(id, heads.length > 1 ? heads : [a, b]);
  };
  metas.set('doc', { ...identity, strategy: 'versioned', heads: [a, b, c] });
  for (let i = 0; i < 5; i++) await store(`draft-${i}`, 'Draft', [a, c]);
  await store('note', 'Note', [b, c]);
  await store('settled', 'Draft', [c]);
  const readMeta = async (id) => metas.get(id) ?? null;
  const seen = [];
  let cursor = null;
  do {
    const page = await annotations.list(readMeta, {
      entity: 'Draft',
      cursor,
      limit: 2,
    });
    assert.ok(page.items.length <= 2);
    seen.push(...page.items);
    cursor = page.cursor;
  } while (cursor);
  const ids = seen.map((item) => item.id).sort();
  assert.deepEqual(ids, [
    'doc',
    'draft-0',
    'draft-1',
    'draft-2',
    'draft-3',
    'draft-4',
  ]);
  const doc = seen.find((item) => item.id === 'doc');
  assert.equal(doc.key, await conflictKey(identity, [a, b, c]));
  assert.equal(doc.stale, true);
  const drafts = seen.filter((item) => item.id !== 'doc');
  assert.ok(drafts.every((item) => item.since === 20 && !item.stale));
  const invalid = { cursor: 'cursor', limit: 2 };
  await assert.rejects(annotations.list(readMeta, invalid), TypeError);
  await assert.rejects(annotations.list(readMeta, { limit: 0 }), RangeError);

  await annotations.clear('doc');
  assert.equal(await annotations.read('doc'), null);
  // A damaged file is reported and skipped, and reads as none
  const errors = [];
  const reported = new ConflictAnnotations(files, {
    now: () => time,
    onError: (error) => errors.push(error),
  });
  const listed = async () => {
    const { items } = await reported.list(readMeta, { limit: 100 });
    return items.map((item) => item.id);
  };
  const before = await listed();
  const names = await files.list('conflicts');
  await files.write('conflicts', names[0], '{"format":1}');
  await files.write('conflicts', names[1], '{"format":1,"id":');
  const after = await listed();
  assert.ok(after.every((id) => before.includes(id)));
  assert.ok(after.length >= before.length - 2);
  assert.deepEqual(
    errors.map((error) => error.code),
    ['ECORRUPT', 'ECORRUPT'],
  );
});

test('a head keeps the origin it arrived with', async () => {
  const annotations = new ConflictAnnotations(createMemoryFiles());
  const [mine, first, second] = ['1', '2', '3'].map((digit) =>
    digit.repeat(64),
  );
  await annotations.mark('doc', [mine, first], {
    origins: { [mine]: 'local', [first]: 'remote' },
  });
  // The next import finds the first one here
  const next = await annotations.mark('doc', [first, second], {
    origins: { [first]: 'local', [second]: 'remote' },
  });
  assert.deepEqual(next.origins, { [first]: 'remote', [second]: 'remote' });
});
