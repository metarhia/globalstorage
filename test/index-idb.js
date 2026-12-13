'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { IdbIndex } = require('../lib/index-idb.js');
const { MemoryIndex, encodeKey } = require('../lib/indexes.js');
const { recordSlot } = require('../lib/records.js');
const { compoundId, createUuid } = require('../lib/format.js');
const { createFakeIndexedDb } = require('./utils/fake-idb.js');

const KIND = 'Item.kind';
const TEXT = 'Item.$text';
const definitions = [
  { name: KIND, entity: 'Item', kind: 'value', fields: [['kind']] },
  { name: TEXT, entity: 'Item', kind: 'text', fields: [['title']] },
];

const install = (t) => {
  const fake = createFakeIndexedDb();
  const saved = {
    indexedDB: globalThis.indexedDB,
    range: globalThis.IDBKeyRange,
  };
  globalThis.indexedDB = fake.indexedDB;
  globalThis.IDBKeyRange = fake.IDBKeyRange;
  t.after(() => {
    globalThis.indexedDB = saved.indexedDB;
    globalThis.IDBKeyRange = saved.range;
  });
  return fake;
};

const IDS = [
  '￿',
  '￿￿',
  '￿'.repeat(40),
  'a',
  'zzzz',
  '\u{1F600}',
  '\u0000',
  '\u0000\u0001',
  '[]',
  '["a"]',
  'a'.repeat(1024),
  compoundId('message', 'hosted:chat:general', 'one'),
  compoundId('message', 'hosted:chat:general', 'two'),
  ...Array.from({ length: 30 }, (_, i) => `item ${i}`),
  ...Array.from({ length: 6 }, () => createUuid()),
];
const KINDS = ['a', 'b', 'a￿', 'a￿x', '', 'z', '￿', 'a b'];
const TITLES = ['alpha beta', 'beta gamma', 'alpha', 'gamma delta alpha'];

const keysOf = (n) => {
  const kind = KINDS[n % KINDS.length];
  const tokens = TITLES[n % TITLES.length].split(' ');
  return new Map([
    [KIND, [encodeKey([kind])]],
    [TEXT, tokens.map((token) => encodeKey([token]))],
  ]);
};

async function* recordsOf(ids) {
  for (let n = 0; n < ids.length; n++) yield [ids[n], keysOf(n)];
}

const bySlot = (a, b) =>
  Number(recordSlot(a) > recordSlot(b)) - Number(recordSlot(a) < recordSlot(b));

const prepare = async (t, ids = IDS) => {
  install(t);
  const idb = new IdbIndex(definitions, `root-${createUuid()}`);
  idb.replica = createUuid();
  await idb.open();
  await idb.build(recordsOf(ids), 7);
  const memory = new MemoryIndex();
  await memory.build(recordsOf(ids));
  t.after(() => idb.close());
  return { idb, memory };
};

const same = async (idb, memory, name, query) => {
  const [found, expected] = await Promise.all([
    idb.lookup(name, query),
    memory.lookup(name, query),
  ]);
  assert.equal(found.truncated, expected.truncated, JSON.stringify(query));
  assert.deepEqual(
    found.ids.toSorted(bySlot),
    expected.ids.toSorted(bySlot),
    JSON.stringify(query),
  );
  const streamed = [];
  for await (const id of idb.scanIds(name, query)) streamed.push(id);
  const reference = [];
  for await (const id of memory.scanIds(name, query)) reference.push(id);
  assert.deepEqual(streamed, reference, `scan ${JSON.stringify(query)}`);
  assert.deepEqual(streamed, streamed.toSorted(bySlot));
};

test('IndexedDB rows are keyed by slot and answer like memory', async (t) => {
  const { idb, memory } = await prepare(t);
  assert.equal(idb.generation, 7);
  const middle = recordSlot(IDS[20]);
  const afters = [undefined, '', middle, recordSlot(IDS[0]), 'f'.repeat(64)];
  for (const after of afters) {
    for (const kind of KINDS) {
      await same(idb, memory, KIND, { eq: [kind], after });
    }
    await same(idb, memory, KIND, { eq: ['missing'], after });
    const ranges = [
      { gte: 'a', lt: 'b' },
      { gt: 'a' },
      { gte: 'a￿' },
      { lte: 'a' },
      { lt: 'a￿x' },
      { gt: 'a', lte: 'a￿x' },
      { gte: 'z', lte: 'z' },
    ];
    for (const range of ranges) {
      await same(idb, memory, KIND, { prefix: [], range, after });
    }
    for (const startsWith of ['a', 'a￿', '', 'z', 'a ']) {
      await same(idb, memory, KIND, { prefix: [], startsWith, after });
    }
    const tokens = ['alpha', 'beta'];
    await same(idb, memory, TEXT, { tokens, mode: 'or', after });
    await same(idb, memory, TEXT, { tokens, mode: 'and', after });
    await same(idb, memory, TEXT, { tokens: ['gamma'], mode: 'and', after });
    await same(idb, memory, TEXT, { tokens: ['nothing'], mode: 'or', after });
  }
});

test('IndexedDB ids that sort above U+FFFF are found', async (t) => {
  const ids = ['￿', '￿￿', '￿'.repeat(300), 'plain'];
  const { idb } = await prepare(t, ids);
  const found = await idb.lookup(KIND, { eq: [KINDS[0]] });
  const all = [];
  for (let n = 0; n < ids.length; n++) {
    const { ids: part } = await idb.lookup(KIND, { eq: [KINDS[n]] });
    all.push(...part);
  }
  assert.deepEqual(all.toSorted(), ids.toSorted());
  assert.deepEqual(found.ids, [ids[0]]);
});

test('IndexedDB lookups cut at the limit and resume by slot', async (t) => {
  const ids = Array.from({ length: 40 }, (_, i) => `row ${i}`);
  install(t);
  const idb = new IdbIndex(definitions, `root-${createUuid()}`);
  idb.replica = createUuid();
  await idb.open();
  t.after(() => idb.close());
  async function* same40() {
    for (const id of ids) {
      yield [id, new Map([[KIND, [encodeKey(['k'])]]])];
    }
  }
  await idb.build(same40(), 1);
  const cut = await idb.lookup(KIND, { eq: ['k'], limit: 10 });
  assert.equal(cut.truncated, true);
  assert.equal(cut.ids.length, 10);
  const streamed = [];
  for await (const id of idb.scanIds(KIND, { eq: ['k'] })) streamed.push(id);
  assert.deepEqual(streamed, ids.toSorted(bySlot));
  const tail = [];
  const after = recordSlot(streamed[24]);
  for await (const id of idb.scanIds(KIND, { eq: ['k'], after })) {
    tail.push(id);
  }
  assert.deepEqual(tail, streamed.slice(25));
});

test('IndexedDB scans more than one batch in slot order', async (t) => {
  const ids = Array.from({ length: 450 }, (_, i) => `many ${i}`);
  const { idb, memory } = await prepare(t, ids);
  await same(idb, memory, KIND, { prefix: [], range: { gte: '' } });
  await same(idb, memory, TEXT, { tokens: ['alpha'], mode: 'or' });
});

test('IndexedDB changes follow apply and removal', async (t) => {
  const { idb, memory } = await prepare(t);
  const id = IDS[3];
  const moved = new Map([[KIND, [encodeKey(['moved'])]]]);
  await idb.apply(id, moved, 8);
  memory.apply(id, moved);
  await idb.apply(IDS[4], new Map(), 9);
  memory.apply(IDS[4], new Map());
  assert.equal(idb.generation, 9);
  for (const kind of [...KINDS, 'moved']) {
    await same(idb, memory, KIND, { eq: [kind] });
  }
  await same(idb, memory, TEXT, { tokens: ['alpha'], mode: 'or' });
  const conflicts = await idb.conflicts(KIND, encodeKey(['moved']), 'other');
  assert.deepEqual(conflicts, [id]);
  assert.deepEqual(await idb.conflicts(KIND, encodeKey(['moved']), id), []);
});

test('a version 1 database is recreated, not migrated', async (t) => {
  const fake = install(t);
  const root = `root-${createUuid()}`;
  const name = `globalstorage-index-${root}`;
  const legacy = fake.indexedDB.open(name, 1);
  await new Promise((resolve) => {
    legacy.onupgradeneeded = () => {
      const database = legacy.result;
      database.createObjectStore('entries', {
        keyPath: ['index', 'key', 'id'],
      });
      database.createObjectStore('meta', { keyPath: 'name' });
    };
    legacy.onsuccess = resolve;
  });
  const old = fake.indexedDB.databases.get(name);
  old.stores.get('entries').rows.push({
    key: [KIND, 'k', 'old'],
    value: { index: KIND, key: 'k', id: 'old' },
  });
  legacy.result.close();
  const idb = new IdbIndex(definitions, root);
  idb.replica = createUuid();
  await idb.open();
  t.after(() => idb.close());
  assert.equal(idb.generation, -1);
  const current = fake.indexedDB.databases.get(name);
  assert.equal(current.version, 2);
  const entries = current.stores.get('entries');
  assert.deepEqual(entries.keyPath, ['index', 'key', 'slot', 'id']);
  assert.equal(entries.rows.length, 0);
  assert.ok(entries.indexes.has('slot'));
  assert.ok(!entries.indexes.has('id'));
  await idb.build(recordsOf(IDS.slice(0, 3)), 1);
  const rows = entries.rows.map((row) => row.value);
  assert.ok(rows.every((row) => row.slot === recordSlot(row.id)));
  assert.deepEqual(Object.keys(rows[0]).sort(), ['id', 'index', 'key', 'slot']);
});

test('IndexedDB apply keeps rows of another id in the slot', async (t) => {
  const fake = install(t);
  const root = `root-${createUuid()}`;
  const idb = new IdbIndex(definitions, root);
  idb.replica = createUuid();
  await idb.open();
  t.after(() => idb.close());
  await idb.build(recordsOf(IDS.slice(0, 3)), 1);
  const entries = fake.indexedDB.databases
    .get(`globalstorage-index-${root}`)
    .stores.get('entries');
  const foreign = {
    index: KIND,
    key: encodeKey(['foreign']),
    slot: recordSlot(IDS[0]),
    id: 'foreign id',
  };
  const key = [foreign.index, foreign.key, foreign.slot, foreign.id];
  entries.rows.push({ key, value: foreign });
  entries.rows.sort((a, b) => fake.compareKeys(a.key, b.key));
  await idb.apply(IDS[0], new Map(), 2);
  assert.ok(entries.rows.some((row) => row.value.id === foreign.id));
  assert.ok(!entries.rows.some((row) => row.value.id === IDS[0]));
});
