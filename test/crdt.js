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
} = require('../lib/crdt.js');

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

test('Node and browser expose explicit CRDT edits beside merge', async () => {
  const node = require('..');
  const browser = await import('../globalstorage.mjs');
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
  const left = increment({}, path, max, 'a');
  const right = increment({}, path, 2, 'b');
  const negative = increment({}, path, -max, 'c');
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
    { field: { $epoch: { time: -1, replica: 'device', node: null } } },
  ];
  for (const value of invalid) assert.equal(isDelta(value), false);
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
