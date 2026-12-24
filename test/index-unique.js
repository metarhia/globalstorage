'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { open, createMemoryFiles } = require('..');
const { createFakeIndexedDb } = require('./utils/fake-idb.js');
const { useTemp } = require('./utils/temp.js');
const { MemoryIndex } = require('../lib/indexes.js');
const { DiskIndex } = require('../lib/index-disk.js');
const { IdbIndex } = require('../lib/index-idb.js');

const schema = {
  entities: {
    Note: {
      fields: { slug: 'string' },
      indexes: [{ fields: ['slug'], unique: true }],
    },
  },
};
const entity = 'Note';

const installIdb = (t) => {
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
};

const kept = (files) => ({ ...files, close: async () => {} });

// Every kind of store with the medium of its index; `reopen` when the
// store keeps its records
const STORES = {
  memory: async () => {
    const options = { memory: true, schema };
    return { medium: 'memory', options, reopen: false };
  },
  'memory files': async () => {
    const options = { files: createMemoryFiles(), schema };
    return { medium: 'memory', options, reopen: false };
  },
  'files with a disk index': async () => {
    const files = kept({ ...createMemoryFiles(), root: 'disk' });
    return { medium: 'files', options: { files, schema }, reopen: true };
  },
  path: async (t) => {
    const options = { path: await useTemp(t), schema };
    return { medium: 'files', options, reopen: true };
  },
  indexeddb: async (t) => {
    installIdb(t);
    const files = kept({ ...createMemoryFiles(), indexedDB: true });
    return { medium: 'indexeddb', options: { files, schema }, reopen: true };
  },
};

for (const [kind, prepare] of Object.entries(STORES)) {
  test(`unique keys hold per scope (${kind})`, async (t) => {
    const { medium, options, reopen } = await prepare(t);
    let storage = await open(options);
    t.after(() => storage.close());
    const main = { entity };
    const first = await storage.insert({ slug: 'a' }, main);
    const usage = await storage.usage();
    assert.equal(usage.areas.indexes.medium, medium);
    await assert.rejects(storage.insert({ slug: 'a' }, main), {
      code: 'EUNIQUE',
    });
    const elsewhere = { entity, scope: 'other' };
    const other = await storage.insert({ slug: 'a' }, elsewhere);
    const second = await storage.insert({ slug: 'b' }, main);
    await assert.rejects(storage.update(second, { slug: 'a' }), {
      code: 'EUNIQUE',
    });
    await storage.update(first, { slug: 'a' });
    if (reopen) {
      await storage.close();
      storage = await open(options);
      await assert.rejects(storage.insert({ slug: 'b' }, main), {
        code: 'EUNIQUE',
      });
    }
    await storage.delete(first);
    await storage.update(second, { slug: 'a' });
    const { items } = await storage.query({ entity, where: { slug: 'a' } });
    const ids = items.map((item) => item.id).sort();
    assert.deepEqual(ids, [second, other].sort());
  });
}

test('a unique check reads no record of another scope', async (t) => {
  const { options } = await STORES['files with a disk index'](t);
  const { files } = options;
  let storage = await open(options);
  for (let i = 0; i < 8; i++) {
    await storage.insert({ slug: 'a' }, { entity, scope: `scope ${i}` });
  }
  await storage.close();
  let reads = 0;
  const read = (folder, ...args) => {
    if (folder.startsWith('records')) reads++;
    return files.read(folder, ...args);
  };
  storage = await open({ ...options, files: { ...files, read } });
  t.after(() => storage.close());
  reads = 0;
  await storage.insert({ slug: 'a' }, { entity, scope: 'new' });
  assert.ok(reads <= 2, `${reads} reads`);
});

// Lookups cut after 5 candidates, as real ones are after 10,000
const cutLookups = (t) => {
  for (const { prototype } of [MemoryIndex, DiskIndex, IdbIndex]) {
    const { lookup } = prototype;
    prototype.lookup = function (name, query) {
      const limit = query.bounds ? query.limit : 5;
      return lookup.call(this, name, { ...query, limit });
    };
    t.after(() => {
      prototype.lookup = lookup;
    });
  }
};

for (const kind of ['memory', 'files with a disk index', 'indexeddb']) {
  test(`other scopes do not cut a scoped query (${kind})`, async (t) => {
    const { options } = await STORES[kind](t);
    const Item = {
      fields: { kind: 'string', n: 'number', title: 'string' },
      indexes: ['kind', { fields: ['title'], text: true }],
    };
    const entities = { Item };
    const storage = await open({ ...options, schema: { entities } });
    t.after(() => storage.close());
    cutLookups(t);
    const add = (scope, n) => {
      const data = { kind: 'message', n, title: 'hello' };
      return storage.insert(data, { entity: 'Item', scope });
    };
    for (let n = 0; n < 20; n++) await add('other', n);
    for (let n = 0; n < 4; n++) await add('own', n);
    const own = { entity: 'Item', scope: 'own' };
    for (const query of [
      { where: { kind: 'message' } },
      { where: { kind: { prefix: 'mes' } } },
      { text: 'hello' },
    ]) {
      for (const sort of [undefined, 'n']) {
        const page = await storage.query({ ...own, ...query, sort });
        assert.equal(page.items.length, 4);
        assert.equal(page.truncated, false);
      }
    }
    // Past the cut the default order streams the rows of the scope alone
    for (let n = 4; n < 9; n++) await add('own', n);
    const page = await storage.query({ ...own, text: 'hello' });
    assert.equal(page.items.length, 9);
    assert.ok(page.items.every(({ scope }) => scope === 'own'));
  });
}
