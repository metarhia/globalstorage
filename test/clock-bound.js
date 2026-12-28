'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { open, Permissions, setAdd } = require('..');
const { latestTime } = require('../lib/crdt.js');
const { useTemp } = require('./utils/temp.js');

const plain = Permissions.local([{ read: true, write: true, delete: true }]);
const DAY = 86400000;

// The newest stamp time of a mutable record, as its export carries it
const stampOf = async (storage, id) => {
  const access = plain;
  const page = await storage.sync.exportPage(null, { access });
  const record = page.records.find((item) => item.id === id);
  return latestTime(record.state);
};

// A record written while the device clock ran `ahead` ms fast
const writtenAhead = async (t, storage, data, ahead) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + ahead });
  try {
    return await storage.insert(data);
  } finally {
    t.mock.timers.reset();
  }
};

test('a received time more than a day ahead is ECLOCK', async (t) => {
  const source = await open({ memory: true });
  const target = await open({ memory: true });
  t.after(() => Promise.all([source.close(), target.close()]));
  const near = await writtenAhead(t, source, { n: 1 }, DAY / 2);
  const far = await writtenAhead(t, source, { n: 2 }, 2 * DAY);
  const page = await source.sync.exportPage(null, { access: plain });
  await assert.rejects(
    target.sync.importPage(page.records, { access: plain }),
    { code: 'ECLOCK' },
  );
  const refused = [];
  const refuse = (record, error) => void refused.push([record.id, error.code]);
  await target.sync.importPage(page.records, { access: plain, refuse });
  assert.deepEqual(refused, [[far, 'ECLOCK']]);
  assert.deepEqual(await target.get(near), { n: 1 });
  assert.equal(await target.get(far), null);
  const id = await target.insert({ n: 3 });
  const time = await stampOf(target, id);
  assert.ok(time <= Date.now());
});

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

test('a record stamped ahead stays writable, others keep time', async (t) => {
  const storage = await open({ memory: true });
  t.after(() => storage.close());
  const ahead = await writtenAhead(t, storage, { n: 1 }, 2 * DAY);
  const first = await stampOf(storage, ahead);
  assert.ok(first > Date.now() + DAY);
  await storage.update(ahead, { n: 2 });
  assert.deepEqual(await storage.get(ahead), { n: 2 });
  const second = await stampOf(storage, ahead);
  assert.ok(second > first);
  // The clock went back while the store was open: other records follow it
  const other = await storage.insert({ n: 3 });
  // A tick after the clock was put back is one ms past the device time
  const time = await stampOf(storage, other);
  assert.ok(time <= Date.now() + 1);
});

test('a damaged saved clock opens with the device time', async (t) => {
  for (const clock of [Number.MAX_SAFE_INTEGER, 'damaged', -1]) {
    const dir = await useTemp(t);
    const storage = await open({ path: dir });
    const id = await storage.insert({ n: 1 });
    await storage.close();
    const file = path.join(dir, 'state', 'frontier.json');
    const frontier = JSON.parse(await fs.readFile(file, 'utf8'));
    await fs.writeFile(file, JSON.stringify({ ...frontier, clock }));
    const reopened = await open({ path: dir });
    assert.deepEqual(await reopened.get(id), { n: 1 });
    const next = await reopened.insert({ n: 2 });
    const time = await stampOf(reopened, next);
    assert.ok(time <= Date.now(), String(clock));
    await reopened.close();
  }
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
