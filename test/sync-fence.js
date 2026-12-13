'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { open, Permissions } = require('..');
const { SYNC_STORAGE } = require('../lib/sync.js');
const { exportSnapshot, canReadSnapshot } = require('../lib/sync-export.js');

const rules = [{ read: true, write: true, delete: true }];

const schema = {
  entities: {
    Note: { strategy: 'mutable' },
    Draft: { strategy: 'versioned', sync: 'snapshot' },
    Log: { strategy: 'versioned' },
  },
};

const pair = async (t, options = {}) => {
  const a = await open({ memory: true, schema });
  const b = await open({ memory: true, schema, ...options });
  t.after(async () => {
    await a.close();
    await b.close();
  });
  return { a, b };
};

test('a filter that reads another record fences its export page', async (t) => {
  const { a } = await pair(t);
  const marker = await a.insert(
    { open: true },
    { entity: 'Note', sync: 'local' },
  );
  const id = await a.insert({ n: 1 }, { entity: 'Note' });
  let calls = 0;
  const filter = async (meta) => {
    if (meta.id !== id) return true;
    const { open: isOpen } = await a.get(marker);
    if (++calls === 1) await a.update(marker, { open: false });
    return isOpen;
  };
  const access = Permissions.local(rules, { filter });
  await assert.rejects(a.sync.exportPage(null, { access }), {
    code: 'ECONFLICT',
    message: 'Permissions require a fresh export',
  });
  const page = await a.sync.exportPage(null, { access });
  assert.equal(
    page.records.some((record) => record.id === id),
    false,
  );
});

test('a static grant confirms a read under unrelated writes', async (t) => {
  const { a } = await pair(t);
  const internal = a[SYNC_STORAGE];
  const fields = [{ read: true, fields: { kind: 'shared' } }];
  const id = await a.insert({ kind: 'shared', n: 1 }, { entity: 'Note' });
  const grants = [Permissions.local(rules), Permissions.local(fields)];
  for (const [n, access] of grants.entries()) {
    const kept = await exportSnapshot(internal, id, null, access);
    await a.insert({ noise: 1 }, { entity: 'Note' });
    assert.equal(await canReadSnapshot(internal, kept, access), true);
    const stale = await exportSnapshot(internal, id, null, access);
    await a.update(id, { n: n + 2 });
    assert.equal(await canReadSnapshot(internal, stale, access), false);
  }
});

test('a filter that reads another record fences a read', async (t) => {
  const { a } = await pair(t);
  const internal = a[SYNC_STORAGE];
  const marker = await a.insert({ open: true }, { entity: 'Note' });
  const id = await a.insert({ n: 1 }, { entity: 'Note' });
  const filter = async () => (await a.get(marker)).open;
  const access = Permissions.local(rules, { filter });
  const snapshot = await exportSnapshot(internal, id, null, access);
  await a.update(marker, { open: false });
  assert.equal(await canReadSnapshot(internal, snapshot, access), false);
});

const plain = Permissions.local(rules);

// Every record of `from` into `to`, imported with `access`
const move = async (from, to, access = plain) => {
  const page = await from.sync.exportPage(null, { access: plain });
  const revisionNodes = (offer, cursor, request) =>
    from.sync.revisionNodes(offer, cursor, { access: plain, ...request });
  await to.sync.importPage(page.records, { access, revisionNodes });
};

// A receiver whose schema validator runs `effect` on every validation of
// an imported value, marked by its `tag`
const validated = async (t, effect) => {
  const state = { calls: 0, effect };
  const validate = async (entity, data) => {
    if (data?.tag !== 'imported') return true;
    state.calls++;
    await state.effect(state.calls);
    return true;
  };
  const { a, b } = await pair(t, { validate });
  return { a, b, state };
};

// Unrelated work on the receiver: a write of another record, the
// compaction of another record's history and a retention sweep
const unrelatedWork = (b, other) => async (n) => {
  await b.insert({ noise: n }, { entity: 'Note' });
  await b.update(other, { n });
  await b.compact(other);
  await b.retain();
};

for (const entity of ['Note', 'Draft', 'Log']) {
  test(`a static ${entity} import outlasts unrelated writes`, async (t) => {
    const { a, b, state } = await validated(t, async () => {});
    const id = await a.insert({ tag: 'imported', n: 1 }, { entity });
    await a.update(id, { n: 2 });
    const other = await b.insert({ n: 0 }, { entity: 'Log' });
    await b.update(other, { n: 1 });
    state.effect = unrelatedWork(b, other);
    await move(a, b);
    assert.deepEqual(await b.get(id), { tag: 'imported', n: 2 });
    // A history import validates each of the two revisions, once
    assert.equal(state.calls, entity === 'Log' ? 2 : 1);
  });
}

test('a change of the imported record in validation restarts', async (t) => {
  const { a, b, state } = await validated(t, async () => {});
  const id = await a.insert({ tag: 'imported', n: 1 }, { entity: 'Note' });
  await move(a, b);
  await a.update(id, { n: 2 });
  state.calls = 0;
  state.effect = async (calls) => {
    if (calls === 1) await b.update(id, { local: 1 });
  };
  await move(a, b);
  assert.deepEqual(await b.get(id), { tag: 'imported', n: 2, local: 1 });
  // The import's validation, the local update's own, then the import's again
  assert.equal(state.calls, 3);
});

test('a revocation during import validation rejects it', async (t) => {
  for (const entity of ['Note', 'Draft', 'Log']) {
    const { a, b } = await pair(t);
    const id = await a.insert({ n: 1 }, { entity });
    const controller = new AbortController();
    const validate = async (meta) => {
      if (meta.id === id) controller.abort();
      return true;
    };
    const { signal } = controller;
    const access = Permissions.local(rules, { validate, signal });
    await assert.rejects(move(a, b, access), { code: 'EACCESS' }, entity);
    assert.equal(await b.has(id), false, entity);
  }
});
