'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { open, createMemoryFiles, Permissions, registerStorage } = require('..');
const { Connection, createHost, ROUTES } = require('./utils/metacom.js');
const { revisionId } = require('../lib/revisions.js');
const { logicalRevision } = require('../lib/records.js');
const { nodeFolder } = require('./utils/layout.js');

const rules = [{ read: true, write: true, delete: true }];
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
  const server = registerStorage(createHost(units), b, {
    permissions,
    methods: ROUTES,
  });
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
    .map(({ args }) => args.envelope.nodes)
    .filter(Boolean);
  assert.equal(initial.length, 2);
  assert.equal(initial.flat().length, history);
  socket.calls.length = 0;
  await a.update(id, { count: history });
  source.reset();
  target.reset();
  await a.sync.sync();
  const messages = socket.calls
    .filter(({ method }) => method === 'globalstorage/importPage')
    .flatMap(({ args }) => args.envelope.nodes ?? []);
  assert.equal(messages.length, 1);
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
    depth: 0,
    data: { present: true, value: { count: 999 } },
  };
  const detached = await revisionId(meta, node);
  const dir = nodeFolder(id);
  const text = JSON.stringify({ node, time: Date.now() });
  await raw.write(dir, `${detached}.json`, text);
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
  const resolver = (offer, cursor, request) =>
    a.sync.revisionNodes(offer, cursor, { access, ...request });
  const batch = await resolver(record, null);
  assert.deepEqual(
    batch.nodes.map(({ hash }) => hash),
    meta.heads,
  );
  const forged = detached;
  await assert.rejects(resolver(record, forged), { code: 'EACCESS' });
  await assert.rejects(
    b.sync.importPage([record], {
      access,
      revisionNodes: async () => ({
        ...batch,
        nodes: [...batch.nodes, { hash: detached, node, cut: null }],
      }),
    }),
    /Unrequested revision body/,
  );
  await assert.rejects(
    b.sync.importPage([record], {
      access,
      revisionNodes: async () => ({
        ...batch,
        nodes: batch.nodes.map((entry) => ({ ...entry, cut: detached })),
      }),
    }),
    /Invalid revision body or boundary/,
  );
  assert.equal(await b.has(id), false);
  await b.sync.importPage([record], { access, revisionNodes: resolver });
  assert.deepEqual(await b.get(id), { count: 1 });
});

test('a cut keyframe does not make an orphan parent readable', async (t) => {
  const { storage, raw } = await setup();
  t.after(() => storage.close());
  const id = await storage.insert({ count: 1 }, { entity: 'Document' });
  const [parent] = await storage.heads(id);
  const folder = nodeFolder(id);
  const filename = `${parent}.json`;
  const stale = await raw.read(folder, filename);
  await storage.set(id, { tag: 'different' });
  assert.equal((await storage.compact(id)).removed, 1);
  await raw.write(folder, filename, stale);
  assert.equal(await storage.readRecord(id, { revision: parent }), null);
  assert.deepEqual(await storage.get(id), { tag: 'different' });
});

test('imports verify depths and accept compacted keyframes', async (t) => {
  const { storage: a } = await setup();
  const { storage: b } = await setup();
  const { storage: c } = await setup();
  t.after(() => Promise.all([a.close(), b.close(), c.close()]));
  const access = Permissions.local(rules);
  const id = await a.insert({ count: 0 }, { entity: 'Document' });
  const [parent] = await a.heads(id);
  const initial = await a.sync.exportPage(null, { access });
  const revisionNodes = (offer, cursor, request) =>
    a.sync.revisionNodes(offer, cursor, { access, ...request });
  await b.sync.importPage(initial.records, { access, revisionNodes });

  const [offer] = initial.records;
  const node = {
    kind: 'snapshot',
    schema: 1,
    parents: [parent],
    depth: 2,
    data: { present: true, value: { count: 2 } },
  };
  const hash = await revisionId(offer, node);
  const malformed = { ...offer, heads: [hash] };
  malformed.revision = await logicalRevision(malformed);
  for (const cut of [null, parent]) {
    await assert.rejects(
      b.sync.importPage([malformed], {
        access,
        revisionNodes: async () => ({
          nodes: [{ hash, node, cut }],
          cursor: null,
          depth: null,
        }),
      }),
      /Invalid revision order/,
    );
  }
  assert.deepEqual(await b.heads(id), [parent]);

  await a.set(id, { current: true });
  assert.equal((await a.compact(id)).removed, 1);
  const page = await a.sync.exportPage(initial.cursor, { access });
  for (const storage of [b, c]) {
    await storage.sync.importPage(page.records, { access, revisionNodes });
    assert.deepEqual(await storage.get(id), { current: true });
  }
});

test('missing revision dependencies prevent publication', async (t) => {
  const { storage: a, raw } = await setup();
  t.after(() => a.close());
  const id = await a.insert({ count: 1 }, { entity: 'Document' });
  const first = (await a.heads(id))[0];
  await a.update(id, { count: 2 });
  await raw.remove(nodeFolder(id), `${first}.json`);
  const access = Permissions.local(rules);
  const {
    records: [record],
  } = await a.sync.exportPage(null, { access });
  await assert.rejects(
    a.sync.revisionNodes(record, null, { access }),
    /Missing advertised revision/,
  );
});

test('distant siblings avoid scanning their shared history', async (t) => {
  const source = await setup();
  const target = await setup();
  const a = source.storage;
  const b = target.storage;
  t.after(() => Promise.all([a.close(), b.close()]));
  const access = Permissions.local(rules);
  const id = await a.insert({ count: 0 }, { entity: 'Document' });
  for (let count = 1; count < 90; count++) await a.update(id, { count });
  const move = async (cursor) => {
    const page = await a.sync.exportPage(cursor, { access });
    await b.sync.importPage(page.records, {
      access,
      revisionNodes: (offer, cursor, request) =>
        a.sync.revisionNodes(offer, cursor, { access, ...request }),
    });
    return page.cursor;
  };
  const cursor = await move(null);
  for (let count = 1; count <= 20; count++) {
    await a.update(id, { count: count + 100 });
    await b.update(id, { count: count + 200 });
  }
  const left = await a.heads(id);
  const right = await b.heads(id);
  const competing = left.concat(right).sort();
  source.reset();
  target.reset();
  await move(cursor);
  assert.deepEqual(await b.heads(id), competing);
  assert.ok(source.reads() < 45, `source read ${source.reads()} revisions`);
  assert.ok(target.reads() < 85, `target read ${target.reads()} revisions`);
});

test('revision batches survive unrelated writes and compaction', async (t) => {
  const { storage: a } = await setup();
  const { storage: b } = await setup();
  t.after(() => Promise.all([a.close(), b.close()]));
  const access = Permissions.local(rules);
  const entity = 'Document';
  const id = await a.insert({ count: 0 }, { entity });
  for (let count = 1; count < 70; count++) await a.update(id, { count });
  const sourceOther = await a.insert({ old: true }, { entity });
  const targetOther = await b.insert({ old: true }, { entity });
  await a.set(sourceOther, { current: true });
  await b.set(targetOther, { current: true });
  const selection = { ids: [id] };
  const page = await a.sync.exportPage(null, { access, selection });
  let batches = 0;
  await b.sync.importPage(page.records, {
    access,
    async revisionNodes(offer, cursor, request) {
      if (++batches === 2) {
        assert.equal((await a.compact(sourceOther)).removed, 1);
        assert.equal((await b.compact(targetOther)).removed, 1);
        await a.update(sourceOther, { updated: true });
        await b.update(targetOther, { updated: true });
      }
      return a.sync.revisionNodes(offer, cursor, { access, ...request });
    },
  });
  assert.equal(batches, 2);
  assert.deepEqual(await b.get(id), { count: 69 });
});

test('compaction invalidates a continuation at the same heads', async (t) => {
  const { storage, raw } = await setup();
  t.after(() => storage.close());
  const access = Permissions.local(rules);
  const id = await storage.insert({ count: 0 }, { entity: 'Document' });
  for (let count = 1; count < 70; count++) {
    await storage.update(id, { count });
  }
  const [parent] = await storage.heads(id);
  const folder = nodeFolder(id);
  const file = `${parent}.json`;
  const stale = await raw.read(folder, file);
  await storage.set(id, { current: true });
  const {
    records: [offer],
  } = await storage.sync.exportPage(null, { access });
  const old = await storage.sync.revisionNodes(offer, null, { access });
  assert.equal(typeof old.cursor, 'string');
  assert.equal((await storage.compact(id)).removed, 70);
  await raw.write(folder, file, stale);
  assert.equal((await storage.metadata(id)).revision, offer.revision);
  await assert.rejects(
    storage.sync.revisionNodes(offer, old.cursor, { access }),
    { code: 'ECONFLICT' },
  );
  const batch = await storage.sync.revisionNodes(offer, null, { access });
  assert.deepEqual(
    batch.nodes.map(({ cut }) => cut),
    [parent],
  );
  assert.equal(batch.cursor, null);
});

test('long linear imports validate parent-first across pages', async (t) => {
  const { storage: a } = await setup();
  const { storage: b } = await setup();
  t.after(() => Promise.all([a.close(), b.close()]));
  const sourceAccess = Permissions.local(rules);
  const values = [];
  const access = Permissions.local(rules, {
    validate(meta, value, previous) {
      assert.equal(meta.schema, 1);
      assert.equal(previous, null);
      values.push(value.count);
      return true;
    },
  });
  const history = 300;
  const id = await a.insert({ count: 0 }, { entity: 'Document' });
  for (let count = 1; count < history; count++) {
    await a.update(id, { count });
  }
  const page = await a.sync.exportPage(null, { access: sourceAccess });
  await b.sync.importPage(page.records, {
    access,
    revisionNodes: (offer, cursor, request) =>
      a.sync.revisionNodes(offer, cursor, {
        access: sourceAccess,
        ...request,
      }),
  });
  assert.deepEqual(
    values,
    Array.from({ length: history }, (_, i) => i),
  );
  assert.deepEqual(await b.get(id), { count: history - 1 });
});

// A pushing uplink whose remote runs `hook` once, as it receives the first
// revision offer of `id`, before it answers
const hookedUplink = async (t, hook) => {
  const a = (await setup()).storage;
  const target = await setup();
  const b = target.storage;
  const id = await a.insert({ count: 0 }, { entity: 'Document' });
  for (let count = 1; count < 40; count++) await a.update(id, { count });
  let armed = false;
  const files = target.raw;
  const read = files.read;
  files.read = async (folder, name) => {
    if (armed && folder.startsWith('records')) {
      armed = false;
      await hook({ a, b, id });
    }
    return read(folder, name);
  };
  const units = {};
  const permissions = new Permissions();
  const server = registerStorage(createHost(units), b, {
    permissions,
    methods: ROUTES,
  });
  const socket = new Connection(units);
  socket.open();
  t.after(async () => {
    await a.close();
    server.close();
    socket.close();
    await b.close();
  });
  const access = Permissions.local(rules);
  const token = permissions.grant(rules);
  await a.sync.attach(socket, { access, token, mode: 'manual' });
  const arm = () => {
    armed = true;
  };
  return { a, b, id, arm };
};

test('a record written after its offer goes with the next cycle', async (t) => {
  let written = false;
  const { a, b, id, arm } = await hookedUplink(t, async ({ a: source, id }) => {
    await source.update(id, { count: 100 });
    written = true;
  });
  arm();
  await a.sync.sync();
  assert.equal(written, true);
  assert.deepEqual(await b.get(id), { count: 100 });
  const [head] = (await a.metadata(id)).heads;
  assert.deepEqual((await b.metadata(id)).heads, [head]);
});

test('a cycle that fails after a new request runs again', async (t) => {
  const { a, b, id, arm } = await hookedUplink(t, async ({ a: source }) => {
    // Another sync() joins the running drain and marks it dirty
    source.sync.sync().catch(() => {});
    throw new Error('Injected remote failure');
  });
  const errors = [];
  a.on('error', (error) => errors.push(error));
  arm();
  await a.sync.sync();
  assert.equal(errors.length, 1);
  assert.deepEqual(await b.get(id), { count: 39 });
});

// An offer of one keyframe on top of `parent`, which its sender declares cut
// A keyframe and a peer that offers it: as an exporter, the peer also sends
// each parent it made here that is neither cut nor known to the importer
const keyframes = new Map();
const cutKeyframe = async (offer, parent, depth, count, cut = parent) => {
  const data = { present: true, value: { count } };
  const parents = [parent];
  const node = { kind: 'snapshot', schema: 1, parents, depth, data };
  const hash = await revisionId(offer, node);
  const message = { ...offer, heads: [hash] };
  message.revision = await logicalRevision(message);
  keyframes.set(hash, { hash, node, cut });
  const revisionNodes = async (offered, cursor, request) => {
    const known = request?.known ?? [parent];
    const nodes = [keyframes.get(hash)];
    while (nodes.at(-1).cut === null) {
      const [next] = nodes.at(-1).node.parents;
      if (known.includes(next) || !keyframes.has(next)) break;
      nodes.push(keyframes.get(next));
    }
    return { nodes, cursor: null, depth: null };
  };
  return { hash, message, revisionNodes };
};

test('a received revision depth leaves room for changes', async (t) => {
  const { storage } = await setup();
  const { storage: other } = await setup();
  t.after(() => Promise.all([storage.close(), other.close()]));
  const access = Permissions.local(rules);
  const id = await storage.insert({ count: 0 }, { entity: 'Document' });
  const page = await storage.sync.exportPage(null, { access });
  const [offer] = page.records;
  const absent = 'c'.repeat(64);
  const receive = async (depth) => {
    const next = await cutKeyframe(offer, absent, depth, 1);
    const { message, revisionNodes } = next;
    await other.sync.importPage([message], { access, revisionNodes });
  };
  for (const depth of [Number.MAX_SAFE_INTEGER, 2 ** 48]) {
    await assert.rejects(receive(depth), { code: 'EPROTOCOL' });
  }
  assert.equal(await other.has(id), false);
  // The deepest keyframe accepted still takes changes that others accept
  await receive(Date.now());
  await other.update(id, { count: 2 });
  await storage.sync.importPage(
    (await other.sync.exportPage(null, { access })).records,
    {
      access,
      revisionNodes: (message, cursor, request) =>
        other.sync.revisionNodes(message, cursor, { access, ...request }),
    },
  );
  assert.equal((await storage.describeHistory(id)).order.length, 3);
  await other.delete(id);
  assert.equal(await other.has(id), false);
});
