'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { open, createMemoryFiles } = require('..');
const { createFakeIndexedDb } = require('./utils/fake-idb.js');
const { useTemp } = require('./utils/temp.js');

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
