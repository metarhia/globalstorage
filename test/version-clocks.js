'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const revisions = require('../lib/revisions.js');
const { isVersionClock, joinClocks, meetClocks, nextClock } = revisions;
const { clockSubset, clockBefore, clockCounter } = revisions;
const { createRevision, validateVersion, reconstruct } = revisions;
const { mergeVersions, compactPlan, RevisionWalk } = revisions;
const { CLOCK_REPLICAS, CLOCK_INTERVALS } = revisions;

const A = '00000000-0000-4000-8000-00000000000a';
const B = '00000000-0000-4000-8000-00000000000b';
const C = '00000000-0000-4000-8000-00000000000c';
const identity = { id: 'doc', entity: 'draft', scope: 'default' };

const replicaId = (index) =>
  `00000000-0000-4000-8000-${index.toString(16).padStart(12, '0')}`;

// Versions of one record kept in memory, like a replica's node folder
const graph = (config = undefined) => {
  const nodes = new Map();
  const load = async (hash) => nodes.get(hash) ?? null;
  const add = async (state, parents, clock) => {
    const created = await createRevision(
      identity,
      { present: true, value: state },
      parents,
      1,
      load,
      config,
      clock,
    );
    nodes.set(created.hash, created.node);
    return created.hash;
  };
  const edit = (state, parents, replica) => {
    const seens = parents.map((hash) => nodes.get(hash).clock.seen);
    return add(state, parents, nextClock(seens, seens, replica));
  };
  return { nodes, load, add, edit };
};

test('clocks are normalized intervals of dots', () => {
  assert.deepEqual(joinClocks({ [A]: [[1, 1]] }, { [A]: [[3, 3]] }), {
    [A]: [
      [1, 1],
      [3, 3],
    ],
  });
  assert.deepEqual(
    joinClocks(
      {
        [A]: [
          [1, 1],
          [3, 3],
        ],
      },
      { [A]: [[2, 2]] },
    ),
    { [A]: [[1, 3]] },
  );
  assert.deepEqual(joinClocks({ [B]: [[1, 2]] }, { [A]: [[1, 1]] }), {
    [A]: [[1, 1]],
    [B]: [[1, 2]],
  });
  assert.deepEqual(
    meetClocks(
      {
        [A]: [
          [1, 3],
          [5, 5],
          [7, 7],
        ],
      },
      {
        [A]: [
          [1, 1],
          [5, 5],
          [9, 9],
        ],
      },
    ),
    {
      [A]: [
        [1, 1],
        [5, 5],
      ],
    },
  );
  assert.deepEqual(
    meetClocks(
      {
        [A]: [
          [1, 2],
          [5, 5],
        ],
      },
      { [A]: [[1, 5]], [B]: [[1, 1]] },
    ),
    {
      [A]: [
        [1, 2],
        [5, 5],
      ],
    },
  );
  assert.deepEqual(meetClocks({ [A]: [[4, 4]] }, { [B]: [[1, 1]] }), {});
  assert.equal(
    clockSubset(
      { [A]: [[3, 3]] },
      {
        [A]: [
          [1, 1],
          [3, 3],
        ],
      },
    ),
    true,
  );
  assert.equal(
    clockSubset(
      { [A]: [[1, 2]] },
      {
        [A]: [
          [1, 1],
          [3, 3],
        ],
      },
    ),
    false,
  );
  assert.equal(clockBefore({ [A]: [[1, 1]] }, { [A]: [[1, 1]] }), false);
  assert.equal(
    clockBefore({ [A]: [[1, 1]] }, { [A]: [[1, 1]], [B]: [[1, 1]] }),
    true,
  );
  assert.equal(
    clockCounter(
      {
        [A]: [
          [1, 2],
          [7, 7],
        ],
      },
      A,
    ),
    7,
  );
  assert.equal(clockCounter({ [A]: [[1, 2]] }, B), 0);
});

test('only normalized, bounded clocks are valid', () => {
  const valid = {
    dot: [A, 3],
    seen: {
      [A]: [
        [1, 1],
        [3, 3],
      ],
    },
  };
  assert.equal(isVersionClock(valid), true);
  assert.equal(isVersionClock({ dot: null, seen: { [A]: [[1, 2]] } }), true);
  const invalid = [
    { dot: null, seen: {} },
    { dot: null, seen: { [A]: [] } },
    {
      dot: null,
      seen: {
        [A]: [
          [1, 1],
          [2, 2],
        ],
      },
    },
    {
      dot: null,
      seen: {
        [A]: [
          [1, 1],
          [4, 4],
          [3, 3],
        ],
      },
    },
    {
      dot: null,
      seen: {
        [A]: [
          [1, 3],
          [2, 5],
        ],
      },
    },
    { dot: null, seen: { [A]: [[3, 1]] } },
    { dot: null, seen: { [A]: [[0, 2]] } },
    { dot: null, seen: { [A]: [[1, 2, 3]] } },
    { dot: null, seen: { [A]: [[1, 1.5]] } },
    { dot: null, seen: { [A]: [2] } },
    { dot: null, seen: { [A]: [-1] } },
    { dot: null, seen: { 'not-a-uuid': [[1, 1]] } },
    {
      dot: [A, 2],
      seen: {
        [A]: [
          [1, 1],
          [3, 3],
        ],
      },
    },
    { dot: [B, 1], seen: { [A]: [[1, 1]] } },
    { dot: [A, 0], seen: { [A]: [[1, 1]] } },
    { dot: [A, 1], seen: { [A]: [[1, 1]] }, extra: true },
  ];
  for (const clock of invalid) assert.equal(isVersionClock(clock), false);
  const intervals = (count) =>
    Array.from({ length: count }, (_, i) => [1 + 2 * i, 1 + 2 * i]);
  const full = { dot: null, seen: { [A]: intervals(CLOCK_INTERVALS) } };
  assert.equal(isVersionClock(full), true);
  const long = { dot: null, seen: { [A]: intervals(CLOCK_INTERVALS + 1) } };
  assert.equal(isVersionClock(long), false);
  const wide = {};
  for (let i = 0; i <= CLOCK_REPLICAS; i++) wide[replicaId(i + 1)] = [[1, 1]];
  assert.equal(isVersionClock({ dot: null, seen: wide }), false);
});

test('a local clock beyond its bounds is ELIMIT', () => {
  const wide = {};
  for (let i = 0; i < CLOCK_REPLICAS; i++) wide[replicaId(i + 1)] = [[1, 1]];
  const outsider = replicaId(CLOCK_REPLICAS + 1);
  assert.throws(() => nextClock([wide], [wide], outsider), {
    code: 'ELIMIT',
  });
  const intervals = Array.from({ length: CLOCK_INTERVALS }, (_, i) => [
    1 + 2 * i,
    1 + 2 * i,
  ]);
  const long = { [A]: intervals };
  assert.throws(() => nextClock([long], [{ [A]: [[1, 1000]] }], A), {
    code: 'ELIMIT',
  });
});

test('a new dot follows every counter of the replica in the heads', () => {
  const parent = { [A]: [[1, 1]], [B]: [[1, 1]] };
  const head = { [A]: [[1, 4]] };
  assert.deepEqual(nextClock([parent], [parent, head], A), {
    dot: [A, 5],
    seen: {
      [A]: [
        [1, 1],
        [5, 5],
      ],
      [B]: [[1, 1]],
    },
  });
});

test('a version id binds clock and state, not local parents', async () => {
  const a = graph();
  const b = graph();
  const clock = { dot: [A, 1], seen: { [A]: [[1, 1]] } };
  const first = await a.add({ text: 'one' }, [], clock);
  assert.equal(await b.add({ text: 'one' }, [], clock), first);
  const other = { dot: [B, 1], seen: { [B]: [[1, 1]] } };
  assert.notEqual(await b.add({ text: 'one' }, [], other), first);
  const second = await a.edit({ text: 'one', more: 'two' }, [first], A);
  const node = a.nodes.get(second);
  assert.equal(node.kind, 'delta');
  await validateVersion(second, node, identity);
  const copy = await b.add(
    { text: 'one', more: 'two' },
    [],
    structuredClone(node.clock),
  );
  assert.equal(copy, second);
  assert.equal(b.nodes.get(copy).kind, 'snapshot');
  await assert.rejects(validateVersion(second, node, { ...identity, id: 'x' }));
  const forged = { ...node, clock: { dot: [A, 2], seen: { [A]: [[1, 3]] } } };
  await assert.rejects(validateVersion(second, forged, identity), TypeError);
});

test('a tampered delta version fails its state digest', async () => {
  const a = graph();
  const first = await a.add({ text: 'one' }, [], {
    dot: [A, 1],
    seen: { [A]: [[1, 1]] },
  });
  const second = await a.edit({ text: 'two' }, [first], A);
  const node = a.nodes.get(second);
  assert.equal(node.kind, 'delta');
  a.nodes.set(second, { ...node, data: [[['value', 'text'], 'forged']] });
  await validateVersion(second, a.nodes.get(second), identity);
  await assert.rejects(reconstruct(second, a.load), { code: 'ECORRUPT' });
});

test('a walk refuses a local parent that is not causally before', async () => {
  const a = graph();
  const first = await a.add({ n: 1 }, [], {
    dot: [A, 1],
    seen: { [A]: [[1, 1]] },
  });
  const second = await a.edit({ n: 2 }, [first], A);
  const node = a.nodes.get(second);
  a.nodes.set(second, { ...node, clock: a.nodes.get(first).clock });
  const walk = new RevisionWalk(a.load);
  await walk.push(second);
  await assert.rejects(walk.next(), { code: 'ECORRUPT' });
});

test('versions merge over a witnessed, complete base only', async () => {
  const a = graph();
  const base = await a.add({ x: 0, y: 0 }, [], {
    dot: [A, 1],
    seen: { [A]: [[1, 1]] },
  });
  const left = await a.edit({ x: 1, y: 0 }, [base], A);
  const right = await a.edit({ x: 0, y: 1 }, [base], B);
  const merged = await mergeVersions(identity, left, right, a.load, [A, 3]);
  assert.deepEqual(merged.node.data, { present: true, value: { x: 1, y: 1 } });
  assert.deepEqual(merged.node.clock, {
    dot: [A, 3],
    seen: { [A]: [[1, 3]], [B]: [[1, 1]] },
  });
  const swapped = await mergeVersions(identity, right, left, a.load, [A, 3]);
  assert.equal(swapped.hash, merged.hash);
  const same = await mergeVersions(identity, left, left, a.load, [A, 3]);
  assert.equal(same.hash, left);
  const later = await mergeVersions(identity, base, left, a.load, [A, 3]);
  assert.equal(later.hash, left);
  const clash = await a.edit({ x: 2, y: 0 }, [base], C);
  const conflict = await mergeVersions(identity, left, clash, a.load, [A, 3]);
  assert.equal(conflict.reason, 'conflict');
  const limited = await mergeVersions(identity, left, right, a.load, [A, 3], {
    maxSearch: 2,
  });
  assert.equal(limited.reason, 'limit');
});

test('identical concurrent states reconcile without a dot', async () => {
  const a = graph();
  const b = graph();
  const left = await a.add({ v: 1 }, [], {
    dot: [A, 1],
    seen: { [A]: [[1, 1]] },
  });
  const right = await a.add({ v: 1 }, [], {
    dot: [B, 1],
    seen: { [B]: [[1, 1]] },
  });
  for (const hash of [left, right]) b.nodes.set(hash, a.nodes.get(hash));
  const first = await mergeVersions(identity, left, right, a.load, [A, 2]);
  const second = await mergeVersions(identity, right, left, b.load, [B, 2]);
  assert.equal(first.hash, second.hash);
  assert.deepEqual(first.node.clock, {
    dot: null,
    seen: { [A]: [[1, 1]], [B]: [[1, 1]] },
  });
});

test('merge reasons name what the base rule lacks', async () => {
  const a = graph();
  const one = await a.add({ v: 1 }, [], {
    dot: [A, 1],
    seen: { [A]: [[1, 1]] },
  });
  const two = await a.add({ v: 2 }, [], {
    dot: [B, 1],
    seen: { [B]: [[1, 1]] },
  });
  const unrelated = await mergeVersions(identity, one, two, a.load, [A, 2]);
  assert.equal(unrelated.reason, 'unrelated');
  // Both saw A1, but this replica does not hold it
  const left = await a.add({ v: 3 }, [], {
    dot: [B, 2],
    seen: { [A]: [[1, 1]], [B]: [[2, 2]] },
  });
  const right = await a.add({ v: 4 }, [], {
    dot: [C, 1],
    seen: { [A]: [[1, 1]], [C]: [[1, 1]] },
  });
  a.nodes.delete(one);
  const missing = await mergeVersions(identity, left, right, a.load, [A, 2]);
  assert.equal(missing.reason, 'missing');
  // Two maximal bases with different states
  const b = graph();
  const x = await b.add({ v: 'x' }, [], {
    dot: [A, 1],
    seen: { [A]: [[1, 1]] },
  });
  const y = await b.add({ v: 'y' }, [], {
    dot: [B, 1],
    seen: { [B]: [[1, 1]] },
  });
  const seen = { [A]: [[1, 1]], [B]: [[1, 1]] };
  const l = await b.add({ v: 'l' }, [x, y], {
    dot: [A, 2],
    seen: { ...seen, [A]: [[1, 2]] },
  });
  const r = await b.add({ v: 'r' }, [x, y], {
    dot: [C, 1],
    seen: { ...seen, [C]: [[1, 1]] },
  });
  const ambiguous = await mergeVersions(identity, l, r, b.load, [A, 3]);
  assert.equal(ambiguous.reason, 'ambiguous');
});

test('compaction keeps the base set of competing versions', async () => {
  const a = graph({ maxDepth: 0 });
  const root = await a.add({ x: 0 }, [], {
    dot: [A, 1],
    seen: { [A]: [[1, 1]] },
  });
  const base = await a.edit({ x: 0, y: 0 }, [root], A);
  const left = await a.edit({ x: 1, y: 0 }, [base], A);
  const right = await a.edit({ x: 1, y: 1 }, [base], B);
  const order = [left, right, base, root].map((hash) => {
    const { kind, parents, clock } = a.nodes.get(hash);
    return { hash, kind, parents, clock };
  });
  const history = { order, missing: new Set(), cuts: new Set() };
  assert.equal(a.nodes.get(left).kind, 'snapshot');
  const plan = compactPlan(history, [left, right].sort());
  assert.deepEqual(plan.remove, [root]);
});
