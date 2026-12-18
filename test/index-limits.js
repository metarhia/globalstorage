'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { open, Permissions } = require('..');

const plain = Permissions.local([{ read: true, write: true, delete: true }]);
const unique = [{ fields: ['name'], unique: true }];
const User = { fields: { name: 'string' }, indexes: unique };

const tags = (count) => Array.from({ length: count }, (_, i) => `t${i}`);

test('more than 1000 index keys refuse the record before commit', async (t) => {
  const schema = { entities: { Note: { indexes: ['tags'] }, User } };
  const storage = await open({ memory: true, schema });
  t.after(() => storage.close());
  const note = { entity: 'Note' };
  const many = storage.insert({ tags: tags(1001) }, note);
  await assert.rejects(many, { code: 'ELIMIT' });
  const { items } = await storage.query({ entity: 'Note' });
  assert.deepEqual(items, []);
  const id = await storage.insert({ tags: tags(1000) }, note);
  await assert.rejects(storage.update(id, { tags: tags(1001) }), {
    code: 'ELIMIT',
  });
  assert.equal((await storage.get(id)).tags.length, 1000);

  // Other collections keep their indexes
  await storage.insert({ name: 'ann' }, { entity: 'User' });
  await assert.rejects(storage.insert({ name: 'ann' }, { entity: 'User' }), {
    code: 'EUNIQUE',
  });
});

test('an import over the key limit is refused, the page goes on', async (t) => {
  const loose = { entities: { Note: {}, User } };
  const strict = { entities: { Note: { indexes: ['tags'] }, User } };
  const source = await open({ memory: true, schema: loose });
  const target = await open({ memory: true, schema: strict });
  t.after(() => Promise.all([source.close(), target.close()]));
  const note = { entity: 'Note' };
  const big = await source.insert({ tags: tags(1001) }, note);
  const small = await source.insert({ tags: tags(2) }, note);
  const page = await source.sync.exportPage(null, { access: plain });
  const refused = [];
  const refuse = (record, error) => void refused.push([record.id, error.code]);
  await target.sync.importPage(page.records, { access: plain, refuse });
  assert.deepEqual(refused, [[big, 'ELIMIT']]);
  assert.deepEqual(await target.get(small), { tags: ['t0', 't1'] });
  assert.equal(await target.has(big), false);
  await target.insert({ name: 'bob' }, { entity: 'User' });
  await assert.rejects(target.insert({ name: 'bob' }, { entity: 'User' }), {
    code: 'EUNIQUE',
  });
});
