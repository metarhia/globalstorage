'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { open, Permissions } = require('..');

const schema = {
  entities: {
    note: { fields: { room: 'string' } },
    draft: { strategy: 'versioned', sync: 'snapshot' },
    book: { strategy: 'versioned' },
  },
};

test('restricted export pages skip versioned records', async (t) => {
  const db = await open({ memory: true, schema });
  t.after(() => db.close());
  const note = await db.insert({ room: 'a' }, { entity: 'note' });
  const draft = await db.insert({ room: 'a' }, { entity: 'draft' });
  const book = await db.insert({ room: 'a' }, { entity: 'book' });
  await db.insert({ room: 'b' }, { entity: 'note' });
  const fields = [{ fields: { room: 'a' }, read: true }];
  const rules = [{ read: true }];
  const grants = [
    Permissions.local(fields),
    Permissions.local(rules, { filter: (meta, data) => data?.room === 'a' }),
  ];
  for (const access of grants) {
    const page = await db.sync.exportPage(null, { access });
    const ids = page.records.map((record) => record.id);
    assert.deepEqual(ids, [note]);
    const wire = JSON.stringify(page);
    assert.equal(wire.includes(draft), false);
    assert.equal(wire.includes(book), false);
    const kinds = page.records.map((record) => record.kind);
    assert.deepEqual(kinds, ['state']);
  }
  const identity = Permissions.local(rules);
  const page = await db.sync.exportPage(null, { access: identity });
  assert.equal(page.records.length, 4);
});
