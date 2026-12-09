'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { open, createMemoryFiles, Permissions, registerStorage } = require('..');
const { Connection } = require('./utils/metacom.js');
const { revisionId } = require('../lib/revisions.js');

const rules = [{ read: true, write: true, delete: true, sync: true }];
const schema = { entities: { Document: { strategy: 'versioned' } } };
const setup = async () => {
  const raw = createMemoryFiles();
  let reads = 0;
  const files = {
    ...raw,
    read(folder, name) {
      const revision = /^[a-f0-9]{64}\.json$/.test(name);
      if (revision && folder.startsWith('revisions/')) reads++;
      return raw.read(folder, name);
    },
  };
  const storage = await open({ files, schema });
  return {
    storage,
    raw,
    reads: () => reads,
    reset: () => {
      reads = 0;
    },
  };
};

test('uplink exchanges missing nodes in both directions', async (t) => {
  const source = await setup();
  const target = await setup();
  const a = source.storage;
  const b = target.storage;
  const units = {};
  const permissions = new Permissions();
  const server = registerStorage(
    {
      register(name, routes) {
        units[name] = routes;
      },
    },
    b,
    { permissions },
  );
  const socket = new Connection(units);
  socket.open();
  const token = permissions.grant(rules);
  t.after(async () => {
    await a.close();
    server.close();
    socket.close();
    await b.close();
  });
  const history = 70;
  const id = await a.insert({ count: 0 }, { entity: 'Document' });
  for (let count = 1; count < history; count++) await a.update(id, { count });
  const access = Permissions.local(rules);
  await a.sync.attach(socket, {
    access,
    token,
    mode: 'manual',
    peer: 'retained',
  });
  await a.sync.sync();
  assert.deepEqual(await b.get(id), { count: history - 1 });
  const initial = socket.calls
    .filter(({ method }) => method === 'globalstorage/importPage')
    .flatMap(({ args }) => args.envelope.flatMap((item) => item.nodes));
  assert.equal(initial.length, history);
  socket.calls.length = 0;
  await a.update(id, { count: history });
  source.reset();
  target.reset();
  await a.sync.sync();
  const messages = socket.calls
    .filter(({ method }) => method === 'globalstorage/importPage')
    .flatMap(({ args }) => args.envelope);
  assert.equal(messages.flatMap((item) => item.nodes).length, 1);
  assert.ok(
    source.reads() < 24,
    `incremental source scanned retained history: ${source.reads()}`,
  );
  assert.ok(
    target.reads() < 24,
    `incremental receiver scanned retained history: ${target.reads()}`,
  );
  await b.update(id, { count: history + 1 });
  await a.sync.sync();
  assert.deepEqual(await a.get(id), { count: history + 1 });
});

test('exports omit orphans and imports reject unrelated cuts', async (t) => {
  const { storage: a, raw } = await setup();
  const { storage: b } = await setup();
  t.after(() => Promise.all([a.close(), b.close()]));
  const id = await a.insert({ count: 1 }, { entity: 'Document' });
  const meta = await a.metadata(id);
  const node = {
    kind: 'snapshot',
    schema: 1,
    parents: [],
    data: { present: true, value: { count: 999 } },
  };
  const detached = await revisionId(meta, node);
  const dir = `revisions/${id.slice(-2)}/${id}`;
  await raw.write(dir, `${detached}.json`, JSON.stringify(node));
  const [head] = meta.heads;
  assert.equal(await a.readRecord(id, { revision: detached }), null);
  await assert.rejects(a.update(id, { count: 0 }, { parents: [detached] }), {
    code: 'EVERSIONED',
  });
  await assert.rejects(a.merge(id, head, detached), { code: 'EVERSIONED' });
  await assert.rejects(a.merge(id, head, head, { scope: 'other' }), {
    code: 'ESCOPE',
  });
  assert.deepEqual(await a.merge(id, head, head, { revision: null }), {
    hash: null,
    reason: 'stale',
  });
  const access = Permissions.local(rules);
  const page = await a.sync.exportPage(null, { access });
  assert.equal(page.records.length, 1);
  const [record] = page.records;
  assert.deepEqual(
    record.nodes.map(([hash]) => hash),
    meta.heads,
  );
  await assert.rejects(
    b.sync.importPage([{ ...record, boundaries: [detached] }], { access }),
    /compaction boundary/,
  );
  assert.equal(await b.has(id), false);
  await b.sync.importPage([record], { access });
  assert.deepEqual(await b.get(id), { count: 1 });
});

test('missing revision dependencies prevent publication', async (t) => {
  const { storage: a, raw } = await setup();
  t.after(() => a.close());
  const id = await a.insert({ count: 1 }, { entity: 'Document' });
  const first = (await a.heads(id))[0];
  await a.update(id, { count: 2 });
  await raw.remove(`revisions/${id.slice(-2)}/${id}`, `${first}.json`);
  await assert.rejects(
    a.sync.exportPage(null, { access: Permissions.local(rules) }),
    /Missing advertised revision/,
  );
});
