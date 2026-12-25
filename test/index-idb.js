'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { open, createMemoryFiles } = require('..');
const { IdbIndex } = require('../lib/index-idb.js');
const { IndexSet, normalizeIndexes } = require('../lib/indexes.js');
const { MemoryIndex, encodeKey } = require('../lib/indexes.js');
const { recordSlot } = require('../lib/records.js');
const { compoundId, createUuid } = require('../lib/format.js');
const { createFakeIndexedDb } = require('./utils/fake-idb.js');
const { bySlot } = require('./utils/layout.js');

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

const scopeOf = (n) => (n % 3 === 0 ? 'left' : 'right');

async function* recordsOf(ids) {
  for (let n = 0; n < ids.length; n++) yield [ids[n], keysOf(n), scopeOf(n)];
}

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

// A lookup gives the slot of each id it found, so a query need not hash
const assertSlots = ({ ids, slots }) => {
  for (const id of ids) assert.equal(slots.get(id), recordSlot(id));
};

const same = async (idb, memory, name, query) => {
  const [found, expected] = await Promise.all([
    idb.lookup(name, query),
    memory.lookup(name, query),
  ]);
  if (found.ids.length > 0) assertSlots(found);
  if (expected.ids.length > 0) assertSlots(expected);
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

test('IndexedDB answers for one scope like memory', async (t) => {
  const { idb, memory } = await prepare(t);
  const queries = [
    [KIND, { eq: ['a'] }],
    [KIND, { prefix: [], range: { gte: 'a' } }],
    [KIND, { prefix: [], startsWith: 'a' }],
    [TEXT, { tokens: ['alpha', 'beta'], mode: 'or' }],
    [TEXT, { tokens: ['alpha', 'beta'], mode: 'and' }],
  ];
  for (const scope of ['left', 'right', 'none']) {
    for (const after of [undefined, recordSlot(IDS[20])]) {
      for (const [name, query] of queries) {
        await same(idb, memory, name, { ...query, scope, after });
      }
    }
    const { ids } = await idb.lookup(KIND, { eq: ['a'], scope });
    assert.ok(ids.every((id) => scopeOf(IDS.indexOf(id)) === scope));
    assert.equal(ids.length > 0, scope !== 'none');
  }
});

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
  await same(idb, memory, TEXT, { tokens: ['alpha', 'beta'], mode: 'and' });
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

for (const medium of ['memory', 'indexeddb']) {
  test(`ordered pages filter scope before the cap (${medium})`, async (t) => {
    const { runQuery, normalizeQuery } = require('../lib/query.js');
    const { normalizeSchema } = require('../lib/schema.js');
    const rows = new Map();
    const entity = 'Item';
    const prefix = 'xxii:speech-language:';
    for (let i = 10001; i >= 0; i--) {
      const id = String(i).padStart(5, '0');
      const scope = i === 10001 ? 'last' : 'first';
      const data = { kind: prefix + id };
      rows.set(id, { meta: { entity, id, scope }, data });
    }
    for (let i = 0; i < 18; i++) {
      const id = `watch-${String(i).padStart(2, '0')}`;
      const meta = { entity, id, scope: 'watch' };
      rows.set(id, { meta, data: { kind: prefix + id } });
    }
    let reads = 0;
    const source = {
      generation: () => 1,
      async *scan() {
        yield* rows.values();
      },
      getMany(ids) {
        reads += ids.length;
        return ids.map((id) => rows.get(id));
      },
    };
    const Item = { fields: { kind: 'string' }, indexes: ['kind'] };
    const schema = normalizeSchema({ entities: { Item } });
    const definitions = normalizeIndexes(schema);
    let backend = new MemoryIndex();
    if (medium === 'indexeddb') {
      install(t);
      backend = new IdbIndex(definitions, createUuid());
      backend.replica = createUuid();
    }
    const indexes = new IndexSet(definitions, backend, source);
    t.after(() => indexes.close());
    const page = (scope, offset = 0) => {
      const where = { kind: { gt: '' } };
      const query = { entity, scope, where, sort: 'kind', offset, limit: 64 };
      return runQuery(source, indexes, normalizeQuery(query));
    };
    const first = await page('first');
    assert.equal(indexes.backend, backend);
    assert.equal(first.total, 10001);
    assert.equal(first.truncated, false);
    assert.equal(first.items.length, 64);
    assert.equal(reads, 64);
    const tail = await page('first', 10000);
    assert.equal(tail.items[0].id, '10000');
    assert.equal(tail.total, 10001);
    assert.equal(tail.truncated, false);
    const last = await page('last');
    assert.equal(last.items[0].id, '10001');
    assert.equal(last.total, 1);
    assert.equal(last.truncated, false);
    assert.equal(reads, 66);
    const watch = (gt, permit) => {
      const where = { kind: { gt, prefix } };
      const query = { entity, scope: 'watch', where, sort: 'kind', limit: 17 };
      return runQuery(source, indexes, normalizeQuery(query), { permit });
    };
    const initial = await watch('');
    assert.equal(initial.truncated, false);
    assert.equal(initial.total, 18);
    assert.equal(initial.items.length, 17);
    const next = await watch(initial.items.at(-1).data.kind);
    assert.equal(next.total, 1);
    assert.equal(next.items[0].id, 'watch-17');
    assert.equal(reads, 84);
    // A permit requires hydration, but earlier keys still lie outside the
    // intersection and must not exhaust the candidate limit.
    const allowed = await watch(
      initial.items.at(-2).data.kind,
      (meta) => meta.id === 'watch-17',
    );
    assert.deepEqual(allowed, next);
    assert.equal(reads, 86);
  });

  test(`ordered pages read only selected records (${medium})`, async (t) => {
    if (medium === 'indexeddb') install(t);
    const memory = createMemoryFiles();
    let reads = 0;
    const files = {
      ...memory,
      indexedDB: medium === 'indexeddb',
      read(folder, ...args) {
        if (folder.startsWith('records/')) reads++;
        return memory.read(folder, ...args);
      },
    };
    const entity = 'Item';
    const fields = { kind: '?string', n: 'number' };
    const indexes = ['kind', 'n'];
    const schema = { entities: { Item: { fields, indexes } } };
    const storage = await open({ files, cacheEntries: 0, schema });
    t.after(() => storage.close());
    const ids = [];
    const values = ['a', 'a', 'a', 'a￿', 'b', null, undefined];
    for (const n of [3, 6, 2, 1, 4, 0, 5]) {
      const scope = n === 1 ? 'other' : 'main';
      const id = compoundId('item', scope, String(n));
      const data = n === 6 ? { n } : { kind: values[n], n };
      ids[n] = await storage.insert(data, { entity, scope, id });
    }
    const base = { entity, sort: 'kind', scope: 'main' };
    const query = (options, permit) =>
      storage.query({ ...base, ...options }, { permit });
    const check = async (options, expected, total = expected.length) => {
      reads = 0;
      const result = await query(options);
      assert.deepEqual(
        result.items.map((row) => row.id),
        expected,
      );
      assert.equal(result.total, total);
      assert.equal(result.truncated, false);
      assert.equal(result.cursor, null);
      assert.equal(reads, expected.length);
    };
    const scoped = [ids[0], ids[2]].sort();
    const all = [...scoped, ids[1]].sort();
    await query({ where: { kind: 'a' } });
    assert.equal((await storage.usage()).areas.indexes.medium, medium);
    await check({}, [ids[6], ids[5], ...scoped, ids[3], ids[4]]);
    await check({ scope: null, where: { kind: 'a' } }, all);
    const where = { kind: { gt: '', lt: 'b' } };
    await check({ where, offset: 1, limit: 1 }, [scoped[1]], 3);
    await check({ where, offset: 5 }, [], 3);
    await check({ where, limit: 0 }, [], 3);
    await check({ where: { kind: { prefix: 'a￿' } } }, [ids[3]]);
    await check({ where: { kind: { prefix: 'a', gt: 'a' } } }, [ids[3]]);
    await check({ where: { kind: { prefix: 'a', lte: 'a' } } }, scoped);
    await check({ where: { kind: { prefix: 'a', gte: 'b' } } }, []);
    await check({ where: { kind: { gte: 'b', lt: 'a' } } }, []);
    await check(
      { sort: 'n', where: { n: { gt: 2, lte: 4 } } },
      ids.slice(3, 5),
    );
    const allowed = await query(
      { where, limit: 1 },
      (meta) => meta.id === ids[3],
    );
    assert.equal(allowed.total, 1);
    assert.equal(allowed.items[0].id, ids[3]);
    await storage.update(ids[3], { kind: 'a' });
    await storage.delete(ids[0]);
    await check({ where }, [ids[2], ids[3]].sort());
    await check({ scope: null, where }, ids.slice(1, 4).sort());
  });
}

test('older array values disable index counts across reopens', async (t) => {
  install(t);
  const files = {
    ...createMemoryFiles(),
    indexedDB: true,
    close: async () => {},
  };
  const entity = 'Item';
  const start = (version, kind) => {
    const Item = { version, fields: { kind }, indexes: ['kind'] };
    return open({ files, schema: { entities: { Item } } });
  };
  const source = await start(1, 'array');
  const id = await source.insert({ kind: ['a', 'b'] }, { entity });
  await source.close();
  for (let attempt = 0; attempt < 2; attempt++) {
    const storage = await start(2, 'string');
    if (attempt === 0) await storage.insert({ kind: 'z' }, { entity });
    const page = await storage.query({ entity, sort: 'kind' });
    assert.equal(page.total, 2);
    assert.equal(page.items.length, 2);
    assert.equal(page.items[1].id, id);
    assert.equal((await storage.usage()).areas.indexes.medium, 'indexeddb');
    await storage.close();
  }
});

test('a version 2 index is rebuilt for ordered pages', async (t) => {
  const fake = install(t);
  const root = `root-${createUuid()}`;
  const name = `globalstorage-index-${root}`;
  const legacy = fake.indexedDB.open(name, 2);
  await new Promise((resolve) => {
    legacy.onupgradeneeded = () => {
      const database = legacy.result;
      database.createObjectStore('entries', {
        keyPath: ['index', 'key', 'slot', 'id'],
      });
      database.createObjectStore('meta', { keyPath: 'name' });
    };
    legacy.onsuccess = resolve;
  });
  const old = fake.indexedDB.databases.get(name);
  old.stores.get('entries').rows.push({
    key: [KIND, 'k', recordSlot('old'), 'old'],
    value: { index: KIND, key: 'k', slot: recordSlot('old'), id: 'old' },
  });
  legacy.result.close();
  const idb = new IdbIndex(definitions, root);
  idb.replica = createUuid();
  await idb.open();
  t.after(() => idb.close());
  assert.equal(idb.generation, -1);
  const current = fake.indexedDB.databases.get(name);
  assert.equal(current.version, 4);
  const entries = current.stores.get('entries');
  assert.deepEqual(entries.keyPath, ['index', 'key', 'slot', 'id']);
  assert.equal(entries.rows.length, 0);
  assert.ok(entries.indexes.has('slot'));
  assert.ok(entries.indexes.has('scoped'));
  assert.ok(entries.indexes.has('ordered'));
  assert.ok(!entries.indexes.has('id'));
  await idb.build(recordsOf(IDS.slice(0, 3)), 1);
  const rows = entries.rows.map((row) => row.value);
  assert.ok(rows.every((row) => row.slot === recordSlot(row.id)));
  const names = ['id', 'index', 'key', 'slot', 'space'];
  assert.deepEqual(Object.keys(rows[0]).sort(), names);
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
    space: 'left',
  };
  const key = [foreign.index, foreign.key, foreign.slot, foreign.id];
  entries.rows.push({ key, value: foreign });
  entries.rows.sort((a, b) => fake.compareKeys(a.key, b.key));
  await idb.apply(IDS[0], new Map(), 2);
  assert.ok(entries.rows.some((row) => row.value.id === foreign.id));
  assert.ok(!entries.rows.some((row) => row.value.id === IDS[0]));
});

test('an IndexedDB scan page reads a bounded share of the rows', async (t) => {
  const ids = Array.from({ length: 5000 }, (_, i) => `other ${i}`);
  const { idb } = await prepare(t, ids);
  let pages = 0;
  const observe = (read) => {
    pages++;
    return read();
  };
  const found = [];
  for await (const id of idb.scanIds(KIND, { eq: ['none'] }, observe)) {
    found.push(id);
  }
  assert.deepEqual(found, []);
  assert.ok(pages >= 3, `${pages} pages`);
});
