'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { generateKeys, open, Permissions } = require('..');

const all = [{ read: true, write: true, delete: true }];
const plain = Permissions.local(all);

const schema = {
  entities: {
    Note: { strategy: 'mutable' },
    Secret: { strategy: 'mutable', encrypt: 'data' },
  },
};

const pages = async (storage, access) => {
  const list = [];
  let cursor = null;
  for (;;) {
    const page = await storage.sync.exportPage(cursor, { access });
    list.push(page);
    cursor = page.cursor;
    if (!page.more) return list;
  }
};

test('a page changed under its filter is built 8 times at most', async (t) => {
  const storage = await open({ memory: true, schema });
  t.after(() => storage.close());
  const local = { entity: 'Note', sync: 'local' };
  const marker = await storage.insert({ n: 0 }, local);
  await storage.insert({ n: 1 }, { entity: 'Note' });
  let calls = 0;
  const filter = async () => {
    calls++;
    await storage.update(marker, { n: calls });
    return true;
  };
  const access = Permissions.local(all, { filter });
  await assert.rejects(storage.sync.exportPage(null, { access }), {
    code: 'ECONFLICT',
    message: 'Permissions require a fresh export',
  });
  assert.equal(calls, 8);

  // A write during the third attempt only: the fourth gives the page
  calls = 0;
  const settling = async () => {
    if (++calls < 4) await storage.update(marker, { n: calls });
    return true;
  };
  const settled = Permissions.local(all, { filter: settling });
  const page = await storage.sync.exportPage(null, { access: settled });
  assert.equal(calls, 4);
  assert.equal(page.records.length, 1);
});

test('a page ends after 256 headers, also when it found nothing', async (t) => {
  const storage = await open({ memory: true, schema });
  t.after(() => storage.close());
  for (let n = 0; n < 300; n++) {
    await storage.insert({ n }, { entity: 'Note', scope: 'other' });
  }
  const mine = await storage.insert({ n: 300 }, { scope: 'mine' });
  const access = Permissions.local([{ scope: 'mine', read: true }]);
  const list = await pages(storage, access);
  assert.ok(list.length > 1);
  assert.ok(list.slice(0, -1).every((page) => page.more));
  const ids = list.flatMap((page) => page.records.map((item) => item.id));
  assert.deepEqual(ids, [mine]);
});

test('a deleted record syncs its deletion under a field rule', async (t) => {
  const source = await open({ memory: true, schema });
  const target = await open({ memory: true, schema });
  t.after(() => Promise.all([source.close(), target.close()]));
  const fields = { kind: 'shared' };
  const rule = { read: true, write: true, delete: true, fields };
  const access = Permissions.local([rule]);
  const id = await source.insert({ kind: 'shared' }, { entity: 'Note' });
  const first = await source.sync.exportPage(null, { access: plain });
  await target.sync.importPage(first.records, { access: plain });
  await target.delete(id);
  await source.delete(id);
  const deleted = await source.sync.exportPage(null, { access: plain });
  await target.sync.importPage(deleted.records, { access });
  assert.equal(await target.get(id), null);
  assert.equal(await target.has(id), false);

  // A new id that comes deleted still needs a rule that may delete
  const gone = await source.insert({ kind: 'shared' }, { entity: 'Note' });
  await source.delete(gone);
  const page = await source.sync.exportPage(null, { access: plain });
  const writeOnly = Permissions.local([{ read: true, write: true, fields }]);
  const records = page.records.filter((item) => item.id === gone);
  await assert.rejects(target.sync.importPage(records, { access: writeOnly }), {
    code: 'EACCESS',
  });
});

test('a locked record outside the grant is passed over', async (t) => {
  const { secretKey: unlockKey } = await generateKeys('data');
  const storage = await open({ memory: true, schema, unlockKey });
  t.after(() => storage.close());
  await storage.keys.loadOrCreate('data', 'data');
  const note = await storage.insert(
    { n: 1 },
    { entity: 'Note', scope: 'mine' },
  );
  const secret = { entity: 'Secret', scope: 'other' };
  await storage.insert({ n: 2 }, secret);
  await storage.keys.lock();
  const notes = [{ entity: 'Note', scope: 'mine', read: true }];
  const records = (await pages(storage, Permissions.local(notes))).flatMap(
    (page) => page.records,
  );
  assert.deepEqual(
    records.map((item) => item.id),
    [note],
  );
  await assert.rejects(pages(storage, plain), { code: 'ELOCKED' });
});
