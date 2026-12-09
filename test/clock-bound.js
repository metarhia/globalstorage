'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { open, setAdd } = require('..');
const { useTemp } = require('./utils/temp.js');
const DAY = 86400000;

test('joinDelta refuses a delta stamped a day ahead', async (t) => {
  const storage = await open({ memory: true });
  t.after(() => storage.close());
  const local = { sync: 'local' };
  const stamp = (time) => ({ time, replica: 'device' });
  const ahead = setAdd(
    {},
    ['tags'],
    'or-set',
    ['x'],
    stamp(Date.now() + 2 * DAY),
  );
  await assert.rejects(storage.joinDelta('tags', ahead, local), {
    code: 'ECLOCK',
  });
  assert.equal(await storage.get('tags'), null);
  const now = setAdd({}, ['tags'], 'or-set', ['y'], stamp(Date.now()));
  await storage.joinDelta('tags', now, local);
  assert.deepEqual(await storage.get('tags'), { tags: ['y'] });
});

test('a restored copy writes under a new replica id', async (t) => {
  const dir = await useTemp(t);
  const copy = await useTemp(t);
  const storage = await open({ path: dir });
  const id = await storage.insert({ n: 1 });
  const { replica } = storage;
  await storage.close();
  await fs.cp(dir, copy, { recursive: true });

  const restored = await open({ path: copy, restored: true });
  assert.notEqual(restored.replica, replica);
  assert.deepEqual(await restored.get(id), { n: 1 });
  const renewed = restored.replica;
  await restored.close();
  const again = await open({ path: copy });
  assert.equal(again.replica, renewed);
  await again.close();
  const original = await open({ path: dir });
  assert.equal(original.replica, replica);
  await original.close();
});
