'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { open, createMemoryFiles, compoundId } = require('..');
const { recordSlot } = require('../lib/records.js');

const schema = {
  entities: {
    Item: {
      fields: { kind: 'string', title: 'string' },
      indexes: ['kind', { fields: ['title'], text: true }],
    },
    Plain: { fields: { kind: 'string' } },
  },
};
const bySlot = (a, b) =>
  Number(recordSlot(a) > recordSlot(b)) - Number(recordSlot(a) < recordSlot(b));
const idOf = (n) => compoundId('item', 'scope', `n${n}`);
const PATHS = {
  scan: { entity: 'Plain', where: { kind: 'a' } },
  index: { entity: 'Item', where: { kind: 'a' } },
  text: { entity: 'Item', text: 'alpha' },
};
const dataOf = (name) => {
  const data = { kind: 'a', title: 'alpha beta' };
  return name === 'scan' ? { kind: 'a' } : data;
};

const prepare = async (t, name, count) => {
  const storage = await open({ memory: true, schema });
  t.after(() => storage.close());
  const options = { entity: PATHS[name].entity };
  const ids = [];
  for (let n = 0; n < count; n++) {
    ids.push(idOf(n));
    await storage.insert(dataOf(name), { ...options, id: idOf(n) });
  }
  return { storage, options, ids };
};

for (const name of Object.keys(PATHS)) {
  test(`cursor pages cover every record once (${name})`, async (t) => {
    const { storage, ids } = await prepare(t, name, 23);
    const seen = [];
    let cursor;
    let pages = 0;
    do {
      const page = await storage.query({ ...PATHS[name], limit: 5, cursor });
      seen.push(...page.items.map((item) => item.id));
      cursor = page.cursor;
      pages++;
    } while (cursor !== null);
    assert.deepEqual(seen, ids.toSorted(bySlot));
    // 23 records in pages of 5: the last page is short, so it has no cursor
    assert.equal(pages, 5);
  });

  test(`a full last page yields one empty page (${name})`, async (t) => {
    const { storage } = await prepare(t, name, 6);
    const first = await storage.query({ ...PATHS[name], limit: 3 });
    assert.equal(first.items.length, 3);
    const second = await storage.query({
      ...PATHS[name],
      limit: 3,
      cursor: first.cursor,
    });
    assert.equal(second.items.length, 3);
    assert.notEqual(second.cursor, null);
    const third = await storage.query({
      ...PATHS[name],
      limit: 3,
      cursor: second.cursor,
    });
    assert.deepEqual(third.items, []);
    assert.equal(third.cursor, null);
  });

  test(`pages keep keyset order across changes (${name})`, async (t) => {
    const { storage, options, ids } = await prepare(t, name, 30);
    const sorted = ids.toSorted(bySlot);
    const query = (cursor) =>
      storage.query({ ...PATHS[name], limit: 4, cursor });
    const first = await query();
    const seen = first.items.map((item) => item.id);
    assert.deepEqual(seen, sorted.slice(0, 4));
    const { cursor } = first;
    // delete a returned record and two that are still ahead
    const ahead = [sorted[6], sorted[20]];
    await storage.delete(sorted[1]);
    for (const id of ahead) await storage.delete(id);
    // insert records on both sides of the cursor
    const fresh = Array.from({ length: 40 }, (_, n) => idOf(1000 + n));
    const insertFresh = (id) =>
      storage.insert(dataOf(name), { ...options, id });
    for (const id of fresh) await insertFresh(id);
    const later = [];
    let next = cursor;
    do {
      const page = await query(next);
      later.push(...page.items.map((item) => item.id));
      next = page.cursor;
    } while (next !== null);
    assert.equal(new Set([...seen, ...later]).size, seen.length + later.length);
    const expected = [
      ...sorted.slice(4).filter((id) => !ahead.includes(id)),
      ...fresh.filter((id) => recordSlot(id) > cursor),
    ].sort(bySlot);
    assert.deepEqual(later, expected);
    assert.ok(fresh.some((id) => recordSlot(id) <= cursor));
    assert.ok(later.every((id) => recordSlot(id) > cursor));
  });
}

test('the default order stops the scan once the window is full', async (t) => {
  const memory = createMemoryFiles();
  let reads = 0;
  const files = {
    ...memory,
    async readFolder(folder) {
      const listing = await memory.readFolder(folder);
      const read = (name) => {
        if (folder.startsWith('records/')) reads++;
        return listing.read(name);
      };
      return { ...listing, read };
    },
  };
  const storage = await open({ files, schema });
  t.after(() => storage.close());
  for (let n = 0; n < 300; n++) {
    await storage.insert({ kind: 'a' }, { entity: 'Plain', id: idOf(n) });
  }
  reads = 0;
  const page = await storage.query({ entity: 'Plain', limit: 2 });
  assert.equal(page.items.length, 2);
  assert.equal(page.total, null);
  assert.ok(reads < 100, `read ${reads} of 300 record files`);
  assert.equal(page.cursor, recordSlot(page.items[1].id));
  const all = await storage.query({ entity: 'Plain', limit: 1000 });
  assert.equal(all.total, 300);
  assert.equal(all.cursor, null);
});

test('an explicit sort has no cursor and pages by offset', async (t) => {
  const { storage } = await prepare(t, 'index', 7);
  const page = await storage.query({
    entity: 'Item',
    sort: '-kind',
    limit: 3,
  });
  assert.equal(page.items.length, 3);
  assert.equal(page.cursor, null);
  assert.equal(page.total, 7);
});

test('a permit decides which entries enter the cursor window', async (t) => {
  const { storage, ids } = await prepare(t, 'scan', 12);
  const sorted = ids.toSorted(bySlot);
  const denied = new Set(sorted.slice(0, 3));
  const permit = (meta) => !denied.has(meta.id);
  const page = await storage.query({ ...PATHS.scan, limit: 2 }, { permit });
  assert.deepEqual(
    page.items.map((item) => item.id),
    sorted.slice(3, 5),
  );
  assert.equal(page.cursor, recordSlot(sorted[4]));
});

test('a cursor continues an indexed listing', async (t) => {
  const { storage, ids } = await prepare(t, 'index', 9);
  const first = await storage.query({ ...PATHS.index, limit: 4 });
  const rest = await storage.query({
    ...PATHS.index,
    limit: 100,
    cursor: first.cursor,
  });
  const expected = ids.toSorted(bySlot).slice(4);
  assert.deepEqual(
    rest.items.map((item) => item.id),
    expected,
  );
});

test('a query rejects an option it does not know', async (t) => {
  const { storage } = await prepare(t, 'index', 3);
  const base = { entity: 'Item', where: { kind: 'a' } };
  const first = await storage.query({ ...base, limit: 1 });
  const unknown = (key) => ({
    name: 'TypeError',
    message: `Unknown query option: ${key}`,
  });
  // The removed continuation option must not page the first page forever
  await assert.rejects(
    storage.query({ ...base, after: first.items[0].id }),
    unknown('after'),
  );
  await assert.rejects(storage.query({ ...base, limt: 1 }), unknown('limt'));
  await assert.rejects(storage.query({ ...base, permit: () => true }), {
    message: 'Unknown query option: permit',
  });
  await assert.rejects(
    storage.Item.query({ where: { kind: 'a' }, after: 'x' }),
    {
      message: 'Unknown query option: after',
    },
  );
  const known = {
    entity: 'Item',
    scope: null,
    where: { kind: 'a' },
    fields: ['kind'],
    text: 'alpha',
    textMode: 'and',
    offset: 0,
    limit: 2,
    cursor: first.cursor,
  };
  assert.ok((await storage.query(known)).items.length >= 0);
  const sorted = { entity: 'Item', sort: 'kind' };
  assert.equal((await storage.query(sorted)).items.length, 3);
});

const slotAbove = (ids) => {
  const top = ids.map(recordSlot).sort().at(-1);
  for (let n = 0; ; n++) {
    const id = `hidden ${n}`;
    if (recordSlot(id) > top) return id;
  }
};

test('a full default-order page hides whether a record follows', async (t) => {
  const visible = Array.from({ length: 3 }, (_, n) => idOf(n));
  const hidden = slotAbove(visible);
  const run = async (isHiddenStored, name, extra = {}) => {
    const { storage, options } = await prepare(t, name, 0);
    for (const id of visible) {
      await storage.insert(dataOf(name), { ...options, id });
    }
    if (isHiddenStored) {
      await storage.insert(dataOf(name), { ...options, id: hidden });
    }
    const permit = (meta) => meta.id !== hidden;
    const query = { ...PATHS[name], limit: 3, ...extra };
    return storage.query(query, { permit });
  };
  for (const name of Object.keys(PATHS)) {
    const without = await run(false, name);
    const withHidden = await run(true, name);
    assert.equal(without.items.length, 3);
    assert.equal(without.total, null, name);
    assert.deepEqual(withHidden.total, without.total, name);
    assert.deepEqual(withHidden.cursor, without.cursor, name);
    const idsOf = (page) => page.items.map((item) => item.id);
    assert.deepEqual(idsOf(withHidden), idsOf(without), name);
    assert.equal(withHidden.truncated, without.truncated, name);
  }
  // a page that is not full still counts what it holds
  const short = await run(true, 'index', { limit: 10 });
  assert.equal(short.total, 3);
  assert.equal(short.cursor, null);
});

test('limit 0 in the default order reports no total', async (t) => {
  for (const name of Object.keys(PATHS)) {
    const empty = await prepare(t, name, 0);
    const filled = await prepare(t, name, 20);
    const results = [];
    for (const { storage } of [empty, filled]) {
      const query = { ...PATHS[name], limit: 0 };
      const plain = await storage.query(query);
      const denied = await storage.query(query, { permit: () => false });
      const forged = await storage.query({ ...query, cursor: 'f'.repeat(64) });
      results.push([plain, denied, forged]);
    }
    for (const page of results.flat()) {
      assert.deepEqual(page.items, []);
      assert.equal(page.total, null, name);
      assert.equal(page.cursor, null, name);
    }
  }
});

test('a query that keeps seeing commits fails, not pages empty', async (t) => {
  for (const sort of [undefined, 'kind']) {
    const { storage, options } = await prepare(t, 'index', 5);
    let n = 0;
    const permit = async () => {
      await storage.insert(dataOf('index'), { ...options, id: `busy ${n++}` });
      return true;
    };
    const query = { ...PATHS.index, limit: 2, sort };
    await assert.rejects(storage.query(query, { permit }), {
      code: 'EBUSY',
      message: 'Storage changed during the query',
    });
  }
});
