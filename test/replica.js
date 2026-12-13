'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { open, Permissions, generateKeys } = require('..');

const access = Permissions.local([{ read: true, write: true, delete: true }]);
const resolveFrom = (source) => ({
  revisionNodes: (offer, cursor, request) =>
    source.sync.revisionNodes(offer, cursor, { access, ...request }),
});
const move = async (from, to, cursor = null) => {
  for (;;) {
    const page = await from.sync.exportPage(cursor, { access, limit: 4 });
    await to.sync.importPage(page.records, {
      access,
      ...resolveFrom(from),
    });
    cursor = page.cursor;
    if (!page.more) return cursor;
  }
};

test('concurrent fields converge on repeated pages', async (t) => {
  const a = await open({ memory: true });
  const b = await open({ memory: true });
  t.after(async () => {
    await a.close();
    await b.close();
  });
  const id = await a.insert({ text: 'initial' });
  const cursor = await move(a, b);
  await Promise.all([
    a.update(id, { title: 'offline' }),
    b.update(id, { count: 3 }),
  ]);
  await move(a, b, cursor);
  await move(b, a);
  assert.deepEqual(await a.get(id), {
    text: 'initial',
    title: 'offline',
    count: 3,
  });
  assert.deepEqual(
    (await a.metadata(id)).revision,
    (await b.metadata(id)).revision,
  );
  const seq = b.generation;
  await move(a, b);
  assert.equal(b.generation, seq);
});

test('paged revisions publish complete, concurrent heads', async (t) => {
  const options = {
    memory: true,
    schema: { entities: { draft: { strategy: 'versioned' } } },
  };
  const a = await open(options);
  const b = await open(options);
  t.after(async () => {
    await a.close();
    await b.close();
  });
  const id = await a.insert({ n: 0 }, { entity: 'draft' });
  for (let n = 1; n < 70; n++) await a.update(id, { n });
  const page = await a.sync.exportPage(null, { access });
  let requests = 0;
  await assert.rejects(
    b.sync.importPage(page.records, {
      access,
      ...resolveFrom(a),
      async revisionNodes(offer, cursor, request) {
        assert.equal(await b.has(id), false);
        if (++requests > 1) throw new Error('interrupted transfer');
        return resolveFrom(a).revisionNodes(offer, cursor, request);
      },
    }),
    /interrupted transfer/,
  );
  assert.equal(await b.has(id), false);
  let bodies = 0;
  const source = resolveFrom(a);
  await b.sync.importPage(page.records, {
    access,
    ...source,
    async revisionNodes(offer, cursor, request) {
      const batch = await source.revisionNodes(offer, cursor, request);
      bodies += batch.nodes.filter(({ node }) => node !== null).length;
      return batch;
    },
  });
  // The interrupted transfer starts over: its staging went with it
  assert.equal(bodies, 70);
  assert.deepEqual(await b.get(id), { n: 69 });
  await a.update(id, { left: 'one' });
  await b.update(id, { right: 'two' });
  await move(a, b);
  await move(b, a);
  assert.deepEqual(await b.get(id), { n: 69, left: 'one', right: 'two' });
  assert.deepEqual(await a.heads(id), await b.heads(id));
});

test('a private history publishes as an independent record', async (t) => {
  const schema = { entities: { draft: { strategy: 'versioned' } } };
  const source = await open({ memory: true, schema });
  const peer = await open({ memory: true, schema });
  t.after(() => Promise.all([source.close(), peer.close()]));
  const entity = 'draft';
  const id = await source.insert(
    { text: 'private' },
    { entity, sync: 'local' },
  );
  const privateHeads = await source.heads(id);
  await source.update(id, { text: 'published' });
  await assert.rejects(source.setPolicy(id, 'history'), {
    code: 'EPRIVATEHISTORY',
  });
  const shared = await source.insert(await source.get(id), { entity });
  const page = await source.sync.exportPage(null, { access });
  const wire = JSON.stringify(page);
  assert.equal(wire.includes(id), false);
  assert.equal(wire.includes(privateHeads[0]), false);
  assert.equal(wire.includes('private'), false);
  await peer.sync.importPage(page.records, {
    access,
    ...resolveFrom(source),
  });
  assert.deepEqual(await peer.get(shared), { text: 'published' });
  assert.equal((await peer.describeHistory(shared)).order.length, 1);
});

test('a record cannot publish a device-local collection', async (t) => {
  const schema = { entities: { Secret: { fields: {}, sync: 'local' } } };
  const db = await open({ memory: true, schema });
  t.after(() => db.close());
  await assert.rejects(
    db.insert({ key: 1 }, { entity: 'Secret', sync: 'snapshot' }),
    {
      code: 'ESCHEMA',
    },
  );
  const id = await db.insert({ key: 1 }, { entity: 'Secret' });
  await assert.rejects(db.setPolicy(id, 'snapshot'), {
    code: 'ESCHEMA',
    message: 'Local-only entity',
  });
  assert.equal((await db.sync.exportPage(null, { access })).records.length, 0);
});

test('optional record signatures propagate on unchanged values', async (t) => {
  const keys = await generateKeys('sign');
  const signer = { keyId: 'alice', ...keys };
  const schema = {
    entities: {
      Note: { sign: 'optional' },
      Entry: { strategy: 'immutable', sign: 'optional' },
    },
  };
  const a = await open({ memory: true, schema, signer });
  const b = await open({
    memory: true,
    schema,
    resolveSigner: () => signer.publicKey,
  });
  t.after(() => Promise.all([a.close(), b.close()]));
  for (const entity of ['Note', 'Entry']) {
    const data = { amount: 1 };
    const id = await a.insert(data, { entity });
    const cursor = await move(a, b);
    assert.equal((await b.metadata(id)).proof, undefined);
    await a.set(id, data, { sign: true });
    await move(a, b, cursor);
    const meta = await b.metadata(id);
    assert.equal(meta.proof.keyId, 'alice');
    assert.equal(meta.proof.serial, 1);
  }
});

test('declared authority fences stale signed state', async (t) => {
  const keys = await generateKeys('sign');
  const signer = { keyId: 'operator', ...keys };
  const schema = { entities: { Claim: { authority: 'operator' } } };
  const a = await open({ memory: true, schema, signer });
  const b = await open({
    memory: true,
    schema,
    resolveSigner: () => signer.publicKey,
  });
  t.after(() => Promise.all([a.close(), b.close()]));
  const id = await a.insert({ owner: 'first' }, { entity: 'Claim' });
  const page = await a.sync.exportPage(null, { access });
  await b.sync.importPage(page.records, { access });
  await assert.rejects(b.update(id, { owner: 'other' }), { code: 'EACCESS' });
  await a.update(id, { owner: 'second' });
  await move(a, b);
  const seq = b.generation;
  await assert.rejects(b.sync.importPage(page.records, { access }), {
    code: 'EACCESS',
  });
  assert.equal(b.generation, seq);
  assert.deepEqual(await b.get(id), { owner: 'second' });
});

test('export cursors resume in a new grant session', async (t) => {
  const a = await open({ memory: true });
  t.after(() => a.close());
  for (let i = 0; i < 6; i++) await a.insert({ i });
  const rules = [{ read: true }];
  const exportFrom = (cursor, options = {}) =>
    a.sync.exportPage(cursor, {
      access: Permissions.local(rules),
      limit: 2,
      ...options,
    });
  const idsOf = (page) => page.records.map((record) => record.id);
  const first = await exportFrom(null);
  assert.equal(first.more, true);
  assert.equal(typeof first.cursor.continuation, 'string');
  const seen = idsOf(first);
  const second = await exportFrom(first.cursor);
  assert.equal(second.records.length, 2);
  assert.ok(idsOf(second).every((id) => !seen.includes(id)));
  const unknown = { continuation: crypto.randomUUID() };
  assert.deepEqual(idsOf(await exportFrom(unknown)), seen);
  const rebound = await exportFrom(first.cursor, {
    selection: { prefix: '' },
  });
  assert.deepEqual(idsOf(rebound), seen);
});
