'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  KINDS,
  change,
  setAdd,
  setRemove,
  rgaInsert,
  diff,
  merge,
  materialize,
  latestTime,
  increment,
  isDelta,
  mutableData,
} = require('../lib/crdt.js');
const { importBundle } = require('./utils/bundle.js');

const stamp = (time, replica = 'device-a') => ({ time, replica });
const join = (states) => states.reduce(merge, {});
const path = ['field'];
const samples = {
  lww: ['before', null],
  counter: [3, 0],
  'g-counter': [3, 0],
  'g-set': [['before'], []],
  'or-set': [['before'], []],
  'rw-set': [['before'], []],
  mv: [['before'], []],
  rga: [['before'], []],
  map: [{ before: 1, nested: { left: true } }, {}],
};

for (const kind of KINDS) {
  test(`${kind} converges across field deletion and recreation`, () => {
    const [before, after] = samples[kind];
    const initial = change({}, path, kind, before, stamp(1));
    const deletion = change(initial, path, kind, undefined, stamp(2));
    const removed = merge(initial, deletion);
    assert.deepEqual(materialize(removed), {});
    const creation = change(removed, path, kind, after, stamp(3));
    const complete = join([initial, deletion, creation]);
    assert.deepEqual(materialize(complete), { field: after });
    for (const states of [
      [creation, deletion, initial],
      [deletion, initial, creation],
      [initial, creation, deletion, initial],
    ]) {
      const actual = join(states);
      assert.deepEqual(actual, complete);
      assert.equal(isDelta(actual), true);
      assert.deepEqual(merge(initial, diff(initial, actual)), complete);
      assert.ok(latestTime(actual) >= 2);
    }
  });
}

test('set conventions resolve concurrent adds and removes', () => {
  for (const [kind, expected] of [
    ['or-set', ['x']],
    ['rw-set', []],
  ]) {
    const initial = change({}, path, kind, ['x'], stamp(1));
    const add = setAdd(initial, path, kind, ['x'], stamp(2, 'left'));
    const remove = setRemove(initial, path, kind, ['x'], stamp(2, 'right'));
    const states = [initial, add, remove];
    assert.deepEqual(materialize(join(states)).field, expected);
    assert.deepEqual(join(states), join(states.toReversed()));
  }
});

test('remove-wins sets can remove a value before observing any add', () => {
  const kind = 'rw-set';
  const add = setAdd({}, path, kind, ['x'], stamp(1, 'left'));
  const remove = setRemove({}, path, kind, ['x'], stamp(1, 'right'));
  const removed = join([add, remove]);
  assert.deepEqual(materialize(removed).field, []);
  const readd = setAdd(removed, path, kind, ['x'], stamp(2, 'left'));
  assert.deepEqual(materialize(join([readd, remove, add])).field, ['x']);
});

test('concurrent RGA insertions preserve anchors and stable ordering', () => {
  const initial = change({}, path, 'rga', ['A', 'B'], stamp(1));
  const left = rgaInsert(initial, path, 1, ['L'], stamp(2, 'left'));
  const right = rgaInsert(initial, path, 1, ['R'], stamp(2, 'right'));
  const first = materialize(join([left, initial, right])).field;
  assert.deepEqual(
    first,
    materialize(join([right, initial, left, right])).field,
  );
  assert.equal(first[0], 'A');
  assert.equal(first.at(-1), 'B');
  assert.deepEqual(first.slice(1, -1).sort(), ['L', 'R']);
});

test('RGA insertion anchors at the requested equal occurrence', () => {
  const initial = change({}, path, 'rga', ['x', 'x'], stamp(1));
  const insert = rgaInsert(initial, path, 1, ['x'], stamp(2, 'left'));
  const concurrent = rgaInsert(initial, path, 2, ['tail'], stamp(2, 'right'));
  const [first, second] = Object.keys(initial.field.$rga.items);
  assert.equal(Object.values(insert.field.$rga.items)[0].after, first);
  assert.equal(Object.values(concurrent.field.$rga.items)[0].after, second);
  assert.deepEqual(materialize(join([concurrent, initial, insert])).field, [
    'x',
    'x',
    'x',
    'tail',
  ]);
});

test('Node and browser expose explicit CRDT edits beside merge', async (t) => {
  const node = require('..');
  const browser = await importBundle(t);
  for (const [writer, reader] of [
    [node, browser],
    [browser, node],
  ]) {
    const initial = writer.setAdd({}, ['set'], 'or-set', ['x'], stamp(1));
    const remove = reader.setRemove(
      initial,
      ['set'],
      'or-set',
      ['x'],
      stamp(2),
    );
    const cleared = writer.merge(initial, remove);
    const insert = writer.rgaInsert(cleared, ['list'], 0, ['x', 'x'], stamp(3));
    assert.deepEqual(reader.materialize(reader.merge(cleared, insert)), {
      set: [],
      list: ['x', 'x'],
    });
  }
});

test('counter sums stay exact through reordered joins', () => {
  const max = Number.MAX_SAFE_INTEGER;
  const left = increment({}, path, max, stamp(1, 'a'));
  const right = increment({}, path, 2, stamp(1, 'b'));
  const negative = increment({}, path, -max, stamp(1, 'c'));
  assert.deepEqual(materialize(join([left, right, right, negative])), {
    field: 2,
  });
  assert.deepEqual(materialize(join([negative, right, left])), { field: 2 });
  assert.throws(() => materialize(join([left, right])), /overflow/);
});

test('invalid or unsafe CRDT wire content is rejected before joining', () => {
  const invalid = [
    null,
    [],
    { field: 'plain' },
    { field: { $lww: { value: 1, time: 'later', replica: 'a' } } },
    { field: { $counter: { inc: { a: -1 }, dec: {} } } },
    JSON.parse('{"__proto__":{"$gset":[]}}'),
    { field: { $epoch: { time: 1, replica: 'device', node: null } } },
  ];
  for (const value of invalid) assert.equal(isDelta(value), false);
});

test('malformed field generations fail closed', () => {
  const lww = { $lww: { value: 1, time: 3, replica: 'a' } };
  const removed = { time: 2, replica: 'a' };
  const gen = (body) => ({ field: { $gen: body } });
  assert.equal(isDelta(gen({ removed, parts: { '3:a': lww } })), true);
  assert.equal(isDelta(gen({ removed: null, parts: { '3:a': lww } })), true);
  assert.equal(isDelta(gen({ removed, parts: {} })), true);
  const invalid = [
    gen({ removed: null, parts: {} }),
    gen({ removed, parts: { '2:a': lww } }),
    gen({ removed, parts: { '1:z': lww } }),
    gen({ removed, parts: { '03:a': lww } }),
    gen({ removed, parts: { 3: lww } }),
    gen({ removed, parts: { '3:': lww } }),
    gen({ removed, parts: { '3:a b': lww } }),
    gen({ removed, parts: { '3:a': 'plain' } }),
    gen({ removed, parts: { '3:a': { $gen: { removed, parts: {} } } } }),
    gen({ removed, parts: { '3:a': { $lww: { value: 1 } } } }),
    gen({ removed, parts: JSON.parse('{"__proto__":{}}') }),
    gen({ removed: { time: 2 }, parts: {} }),
    gen({ removed: { time: -1, replica: 'a' }, parts: {} }),
    gen({ removed: { ...removed, node: null }, parts: {} }),
    gen({ removed }),
    gen({ removed, parts: [] }),
    gen({ removed, parts: {}, extra: 1 }),
    { field: { $gen: { removed, parts: {} }, $lww: lww.$lww } },
    { $life: { $gen: { removed, parts: {} } } },
  ];
  for (const value of invalid) assert.equal(isDelta(value), false);
});

// Every creation of a record in its own part, as concurrent replicas leave
const creations = (count, build) => {
  const parts = {};
  for (let i = 0; i < count; i++) {
    const at = stamp(10 + i, `r${i}`);
    parts[`${at.time}:${at.replica}`] = build(at, i);
  }
  return { $gen: { removed: null, parts } };
};

test('a generation holds a bounded number of parts', () => {
  const lww = (at) => ({ $lww: { value: 1, ...at } });
  assert.equal(isDelta({ field: creations(256, lww) }), true);
  assert.equal(isDelta({ field: creations(257, lww) }), false);
});

test('a generation keeps its latest creations past the bound', () => {
  const lww = (at) => ({ $lww: { value: 1, ...at } });
  const left = creations(200, lww);
  const right = { $gen: { removed: null, parts: {} } };
  for (let time = 10; time < 210; time++) {
    right.$gen.parts[`${time}:q`] = lww(stamp(time, 'q'));
  }
  const { removed, parts } = merge({ field: left }, { field: right }).field
    .$gen;
  // Two creations each millisecond, r<n> later than q: the 256 latest
  // span 128 milliseconds
  const kept = [];
  for (let time = 82; time < 210; time++) {
    kept.push(`${time}:q`, `${time}:r${time - 10}`);
  }
  assert.deepEqual(Object.keys(parts).toSorted(), kept.toSorted());
  assert.deepEqual(removed, stamp(81, 'r71'));
  assert.equal(isDelta({ field: { $gen: { removed, parts } } }), true);
});

test('a view of many concurrent creations stays linear', () => {
  const entries = 128;
  const fields = creations(256, (at, i) => {
    const values = Array.from({ length: entries }, (_, j) => `${i}-${j}`);
    const tags = setAdd({}, ['tags'], 'or-set', values, at);
    return merge(tags, increment({}, ['count'], 1, at));
  });
  assert.equal(isDelta({ fields }), true);
  const start = performance.now();
  const data = mutableData({ fields });
  const elapsed = performance.now() - start;
  assert.equal(data.tags.length, 256 * entries);
  assert.equal(data.count, 256);
  // A pairwise join takes seconds here; one pass takes a fraction of one
  assert.ok(elapsed < 2000, `view took ${Math.round(elapsed)} ms`);
});

test('a write deeper than a state may nest is refused', () => {
  const born = stamp(5, 'a');
  const gen = (content) => ({
    $gen: { removed: null, parts: { '5:a': content } },
  });
  let state = { x: { $lww: { value: 1, ...born } } };
  const path = [];
  for (let i = 0; i < 9; i++) {
    state = { [`g${i}`]: gen(state) };
    path.unshift(`g${i}`);
  }
  assert.equal(isDelta(state), true);
  const write = change(state, path.concat('y'), 'lww', 1, stamp(6, 'a'));
  assert.equal(isDelta(merge(state, write)), true);
  const deep = path.concat(['m', 'n', 'o', 'p', 'q', 'y']);
  assert.throws(() => change(state, deep, 'lww', 1, stamp(6, 'a')), {
    name: 'TypeError',
    message: 'CRDT state too deep',
  });
});

test('a re-created field competes with a deletion by stamp', () => {
  const initial = change({}, path, 'lww', 'first', stamp(1, 'a'));
  const removed = merge(
    initial,
    change(initial, path, 'lww', undefined, stamp(2, 'a')),
  );
  const created = change(removed, path, 'lww', 'again', stamp(5, 'a'));
  for (const [time, expected] of [
    [4, { field: 'again' }],
    [6, {}],
  ]) {
    const concurrent = change(
      initial,
      path,
      'lww',
      undefined,
      stamp(time, 'b'),
    );
    const states = [initial, removed, created, concurrent];
    assert.deepEqual(materialize(join(states)), expected);
    assert.deepEqual(join(states), join(states.toReversed()));
  }
});

test('a write lands in every visible part with its own counts', () => {
  const initial = change({}, path, 'counter', 1, stamp(1, 'a'));
  const removal = change(initial, path, 'counter', undefined, stamp(2, 'a'));
  const removed = merge(initial, removal);
  const left = change(removed, path, 'counter', 3, stamp(5, 'a'));
  const right = change(removed, path, 'counter', 10, stamp(7, 'b'));
  const both = join([removed, left, right]);
  assert.deepEqual(materialize(both), { field: 13 });
  const raised = increment(both, path, 1, stamp(8, 'a'));
  const later = join([both, raised]);
  assert.deepEqual(Object.keys(raised.field.$gen.parts).sort(), ['5:a', '7:b']);
  assert.deepEqual(materialize(later), { field: 14 });
  // A deletion between the two creations drops the first one's counts
  const between = change(initial, path, 'counter', undefined, stamp(6, 'c'));
  assert.deepEqual(materialize(join([later, between])), { field: 11 });
  assert.deepEqual(materialize(join([between, raised, left, right])), {
    field: 11,
  });
});

test('a field deletion in one part retires older content of another', () => {
  const doc = ['doc'];
  const initial = change({}, doc, 'map', { x: 'old' }, stamp(1, 'a'));
  const removal = change(initial, doc, 'map', undefined, stamp(2, 'a'));
  const removed = merge(initial, removal);
  const left = merge(
    removed,
    change(removed, doc, 'map', { x: 'a' }, stamp(5, 'a')),
  );
  const cut = change(left, ['doc', 'x'], 'lww', undefined, stamp(6, 'a'));
  for (const [time, expected] of [
    [7, { doc: { x: 'b' } }],
    [3, { doc: {} }],
  ]) {
    const right = change(removed, doc, 'map', { x: 'b' }, stamp(time, 'b'));
    const states = [left, cut, right];
    assert.deepEqual(materialize(join(states)), expected);
    assert.deepEqual(join(states), join(states.toReversed()));
  }
});

test('or-set is the only add-wins set kind', async () => {
  assert.equal(KINDS.includes('aw-set'), false);
  assert.throws(() => change({}, path, 'aw-set', ['x'], stamp(1)), TypeError);
  assert.throws(() => setAdd({}, path, 'aw-set', ['x'], stamp(1)), TypeError);
  const { open } = require('..');
  const fields = { tags: { type: 'array', crdt: 'aw-set' } };
  const schema = { entities: { Note: { fields } } };
  const message = /Unknown CRDT of Note.tags/;
  await assert.rejects(open({ memory: true, schema }), message);
});

test('a join drops the repeats of a set that is not valid', () => {
  const joined = merge(
    { tags: { $gset: ['a', 'a', 'c'] } },
    { tags: { $gset: ['b'] } },
  );
  assert.deepEqual(joined, { tags: { $gset: ['a', 'b', 'c'] } });
});
