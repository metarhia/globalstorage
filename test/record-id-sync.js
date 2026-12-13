'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { open, Permissions, compoundId } = require('..');
const { recordSlot } = require('../lib/records.js');

const access = Permissions.local([{ read: true, write: true, delete: true }]);
const resolveFrom = (source) => ({
  revisionNodes: (offer, cursor, request) =>
    source.sync.revisionNodes(offer, cursor, { access, ...request }),
});

const ids = [
  compoundId('message', 'hosted:chat:general', 'one'),
  compoundId('message', 'hosted:chat:general', 'two'),
  'plain id',
  'é',
  'é',
  '../../outside',
  'a'.repeat(1024),
  crypto.randomUUID(),
  crypto.randomUUID(),
];

const pair = async (t) => {
  const source = await open({ memory: true });
  const target = await open({ memory: true });
  t.after(() => Promise.all([source.close(), target.close()]));
  for (const id of ids) await source.insert({ id }, { id });
  return { source, target };
};

const exportAll = async (source, options, limit) => {
  const pages = [];
  let cursor = null;
  for (;;) {
    const page = await source.sync.exportPage(cursor, {
      access,
      limit,
      ...options,
    });
    pages.push(page);
    cursor = page.cursor;
    if (!page.more) return pages;
  }
};

test('string ids replicate through a slot-ordered inventory', async (t) => {
  const { source, target } = await pair(t);
  const pages = await exportAll(source, {}, 2);
  assert.ok(pages.length > 1);
  const seen = pages.flatMap((page) => page.records.map((item) => item.id));
  assert.deepEqual(seen.toSorted(), ids.toSorted());
  assert.equal(new Set(seen).size, ids.length);
  const slots = seen.map(recordSlot);
  assert.deepEqual(slots, slots.toSorted());
  for (const page of pages) {
    await target.sync.importPage(page.records, {
      access,
      ...resolveFrom(source),
    });
  }
  for (const id of ids) assert.deepEqual(await target.get(id), { id });
});

test('a selection by string ids exports each record once', async (t) => {
  const { source } = await pair(t);
  const chosen = [ids[0], ids[3], ids[4], ids[6], 'missing id'];
  const pages = await exportAll(source, { selection: { ids: chosen } }, 2);
  const seen = pages.flatMap((page) => page.records.map((item) => item.id));
  assert.deepEqual(seen.toSorted(), chosen.slice(0, 4).toSorted());
  const slots = seen.map(recordSlot);
  assert.deepEqual(slots, slots.toSorted());
});

test('a selection rejects malformed ids and oversized id text', async (t) => {
  const { source } = await pair(t);
  const bad = { name: 'TypeError', message: 'Invalid sync selection' };
  for (const id of ['', 'a'.repeat(1025), '\uD83D', 7, null]) {
    const selection = { ids: ['plain id', id] };
    await assert.rejects(
      source.sync.exportPage(null, { access, selection }),
      bad,
    );
  }
  const long = Array.from({ length: 2000 }, (_, i) => `${i}`.padEnd(1000, 'x'));
  await assert.rejects(
    source.sync.exportPage(null, { access, selection: { ids: long } }),
    { name: 'TypeError', message: 'Too many sync selection ids' },
  );
  const few = Array.from({ length: 4097 }, (_, i) => `id-${i}`);
  await assert.rejects(
    source.sync.exportPage(null, { access, selection: { ids: few } }),
    { name: 'TypeError', message: 'Too many sync selection ids' },
  );
});

test('an inventory cursor must hold a slot or nothing', async (t) => {
  const { source } = await pair(t);
  const first = await source.sync.exportPage(null, { access, limit: 2 });
  assert.equal(first.more, true);
  const horizon = { epoch: crypto.randomUUID(), seq: 0 };
  const invalid = { code: 'EPROTOCOL', message: 'Invalid inventory cursor' };
  const scans = [
    crypto.randomUUID(),
    'plain id',
    'A'.repeat(64),
    'a'.repeat(63),
    'a'.repeat(65),
    7,
    null,
  ];
  for (const scan of scans) {
    await assert.rejects(
      source.sync.exportPage({ scan, horizon }, { access }),
      invalid,
    );
  }
  const slot = recordSlot(ids[0]);
  const bad = { scan: slot, horizon: { epoch: 'x', seq: 0 } };
  await assert.rejects(source.sync.exportPage(bad, { access }), invalid);
});

test('a continuation resumes strictly after its slot', async (t) => {
  const { source } = await pair(t);
  const sorted = ids.toSorted((a, b) =>
    recordSlot(a) < recordSlot(b) ? -1 : 1,
  );
  const first = await source.sync.exportPage(null, { access, limit: 3 });
  assert.deepEqual(
    first.records.map((item) => item.id),
    sorted.slice(0, 3),
  );
  const second = await source.sync.exportPage(first.cursor, { access });
  assert.deepEqual(
    second.records.map((item) => item.id),
    sorted.slice(3),
  );
});

test('a selection is bounded before its ids are examined', async (t) => {
  const { source } = await pair(t);
  const many = { name: 'TypeError', message: 'Too many sync selection ids' };
  const exportWith = (list) =>
    source.sync.exportPage(null, { access, selection: { ids: list } });
  // Neither list would be a valid selection, but the bound is checked first
  await assert.rejects(exportWith(new Array(100000).fill(7)), many);
  await assert.rejects(exportWith(['x'.repeat(5000000)]), many);
  await assert.rejects(exportWith(['ok', 'x'.repeat(2000000), 7]), many);
  await assert.rejects(exportWith(['ok', 7]), {
    name: 'TypeError',
    message: 'Invalid sync selection',
  });
});
