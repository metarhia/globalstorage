'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { open, createMemoryFiles, Permissions } = require('..');
const { generateKeys } = require('..');
const { Connection, serveStorage } = require('./utils/metacom.js');
const { revisionId } = require('../lib/revisions.js');
const { logicalRevision } = require('../lib/records.js');
const { nodeFolder } = require('./utils/layout.js');
const { crashable } = require('./utils/crash.js');
const { SYNC_STORAGE } = require('../lib/sync.js');
const { nodesFrom } = require('./utils/pages.js');
const { recordProof } = require('../lib/record-auth.js');
const { keySigner } = require('../lib/keys.js');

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
  const { units, permissions, service: server } = serveStorage(b);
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
  const resolver = nodesFrom(a, access);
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
  const revisionNodes = nodesFrom(a, access);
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
  const receive = (storage, cut) =>
    storage.sync.importPage([malformed], {
      access,
      revisionNodes: async () => ({
        nodes: [{ hash, node, cut }],
        cursor: null,
        depth: null,
      }),
    });
  await assert.rejects(receive(b, null), /Invalid revision order/);
  // Called cut, it stands beside the revision it does not follow
  const { storage: d } = await setup();
  t.after(() => d.close());
  await d.sync.importPage(initial.records, { access, revisionNodes });
  await receive(d, parent);
  assert.deepEqual(await d.heads(id), [parent, hash].sort());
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
      revisionNodes: nodesFrom(a, access),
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
    revisionNodes: nodesFrom(a, sourceAccess),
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
  const { units, permissions, service: server } = serveStorage(b);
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
  const { schema } = offer;
  const node = { kind: 'snapshot', schema, parents, depth, data };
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

// The proof a peer has beside an offer, made by a signer both trust
const proofOf = async (message, signer) => {
  const plan = { origin: 'local' };
  const options = { signer: keySigner(signer) };
  const entity = { sign: 'required' };
  const { proof } = await recordProof(message, entity, null, plan, options);
  return proof;
};

test('a received cut leaves the stored history in place', async (t) => {
  for (const retention of ['full', 'bounded']) {
    const bounds = retention === 'bounded' ? { count: 100 } : undefined;
    const Document = { strategy: 'versioned', retention, bounds };
    const db = await open({ memory: true, schema: { entities: { Document } } });
    t.after(() => db.close());
    const access = Permissions.local([{ read: true, write: true }]);
    const id = await db.insert({ count: 0 }, { entity: 'Document' });
    for (let count = 1; count < 4; count++) await db.update(id, { count });
    const { order } = await db.describeHistory(id);
    const page = await db.sync.exportPage(null, { access });
    const [offer] = page.records;
    const [head] = offer.heads;
    const next = await cutKeyframe(offer, head, 4, 4);
    const { message, revisionNodes } = next;
    await db.sync.importPage([message], { access, revisionNodes });
    assert.deepEqual(await db.get(id), { count: 4 });
    const history = await db.describeHistory(id);
    assert.equal(history.order.length, 5);
    assert.deepEqual(history.order.toSorted(), [...order, next.hash].sort());
  }
});

const receiveNext = (db, { message, revisionNodes }) => {
  const access = Permissions.local(rules);
  return db.sync.importPage([message], { access, revisionNodes });
};

// A record of four revisions, a keyframe two above its head and the one
// between them, which the keyframe's sender declares cut
const gapped = async (db) => {
  const access = Permissions.local(rules);
  const id = await db.insert({ count: 0 }, { entity: 'Document' });
  for (let count = 1; count < 4; count++) await db.update(id, { count });
  const [offer] = (await db.sync.exportPage(null, { access })).records;
  const between = await cutKeyframe(offer, offer.heads[0], 4, 4, null);
  const above = await cutKeyframe(offer, between.hash, 5, 5);
  return { id, offer, between, above };
};

test('a parent that arrives after its cut keeps its history', async (t) => {
  for (const retention of ['full', 'bounded']) {
    const bounds = retention === 'bounded' ? { count: 100 } : undefined;
    const Document = { strategy: 'versioned', retention, bounds };
    const options = { schema: { entities: { Document } } };
    const first = await crashable();
    const db = await open({ files: first.files, ...options });
    const { id, between, above } = await gapped(db);
    await receiveNext(db, above);
    assert.equal((await db.heads(id)).length, 2);
    const seed = new Map(first.disk);
    first.crashAfter();
    await receiveNext(db, between);
    const steps = first.changes.length;
    const check = async (storage, files) => {
      await storage.retain();
      assert.deepEqual(await storage.heads(id), [above.hash]);
      assert.deepEqual(await storage.get(id), { count: 5 });
      const { order } = await storage.describeHistory(id);
      assert.equal(order.length, 6);
      const names = await files.list(nodeFolder(id));
      const kept = names.filter((name) => /^[0-9a-f]{64}\./.test(name));
      assert.deepEqual(kept.sort(), order.map((hash) => `${hash}.json`).sort());
    };
    await check(db, first.files);
    await db.close();
    // Stopped after any change, the record has both histories or one
    for (let step = 0; step < steps; step++) {
      const run = await crashable(seed);
      const storage = await open({ files: run.files, ...options });
      run.crashAfter(step);
      await receiveNext(storage, between).catch(() => {});
      run.crashAfter();
      await storage.close().catch(() => {});
      const { files } = await crashable(run.disk);
      const reopened = await open({ files, ...options });
      t.after(() => reopened.close());
      await reopened.retain();
      const history = await reopened.describeHistory(id);
      assert.equal(history.incomplete, false, `step ${step}`);
      assert.ok(history.order.length >= 5, `step ${step}`);
      const isDone = (await reopened.heads(id)).length === 1;
      if (!isDone) await receiveNext(reopened, between);
      await check(reopened, files);
    }
  }
});

test('a local revision under a received cut keeps its history', async (t) => {
  const { storage } = await setup();
  const { storage: twin } = await setup();
  const { storage: other } = await setup();
  t.after(() => Promise.all([storage, twin, other].map((db) => db.close())));
  const access = Permissions.local(rules);
  const move = async (from, to) => {
    const { records } = await from.sync.exportPage(null, { access });
    const revisionNodes = nodesFrom(from, access);
    await to.sync.importPage(records, { access, revisionNodes });
  };
  const { id, offer } = await gapped(storage);
  await move(storage, twin);
  await move(storage, other);
  // The twin makes the change this replica makes later
  await twin.update(id, { count: 4 });
  const [next] = await twin.heads(id);
  await receiveNext(storage, await cutKeyframe(offer, next, 5, 5));
  const change = storage.set(id, { count: 4 }, { parents: offer.heads });
  await assert.rejects(change, { code: 'ECONFLICT' });
  await move(twin, storage);
  await other.update(id, { count: 9 });
  await move(other, storage);
  const { order } = await storage.describeHistory(id);
  assert.ok(order.includes(next));
});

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
      revisionNodes: nodesFrom(other, access),
    },
  );
  assert.equal((await storage.describeHistory(id)).order.length, 3);
  await other.delete(id);
  assert.equal(await other.has(id), false);
});

test('a compaction after an undone import keeps its own cuts', async (t) => {
  const optionsOf = (retention, bounds) => {
    const Document = { strategy: 'versioned', retention, bounds };
    return { schema: { entities: { Document } } };
  };
  const options = optionsOf('full');
  const bounded = optionsOf('bounded', { count: 2 });
  const first = await crashable();
  const db = await open({ files: first.files, ...options });
  const { id, between, above } = await gapped(db);
  await receiveNext(db, above);
  const seed = new Map(first.disk);
  first.crashAfter();
  await receiveNext(db, between);
  const steps = first.changes.length;
  await db.close();
  let undone = 0;
  for (let step = 0; step < steps; step++) {
    const run = await crashable(seed);
    const storage = await open({ files: run.files, ...options });
    run.crashAfter(step);
    await receiveNext(storage, between).catch(() => {});
    run.crashAfter();
    await storage.close().catch(() => {});
    const next = await crashable(run.disk);
    const reopened = await open({ files: next.files, ...bounded });
    if ((await reopened.heads(id)).length === 2) undone++;
    const { removed } = await reopened.compact(id);
    assert.ok(removed > 0, `step ${step}`);
    const { order } = await reopened.describeHistory(id);
    await reopened.close();
    // No commit between: this open meets the same undone intent again
    const { files } = await crashable(next.disk);
    const again = await open({ files, ...bounded });
    t.after(() => again.close());
    const history = await again.describeHistory(id);
    assert.equal(history.incomplete, false, `step ${step}`);
    assert.deepEqual(history.order, order);
    const access = Permissions.local(rules);
    const [offer] = (await again.sync.exportPage(null, { access })).records;
    const page = await again.sync.revisionNodes(offer, null, { access });
    assert.equal(page.nodes.length, order.length);
  }
  assert.ok(undone > 2);
});

test('an offered head below another is refused', async (t) => {
  const Document = { strategy: 'versioned' };
  const access = Permissions.local(rules);
  const options = { memory: true, schema: { entities: { Document } } };
  const offerBoth = async (db, offer, items) => {
    const heads = items.map(({ hash }) => hash).sort();
    const message = { ...offer, heads };
    message.revision = await logicalRevision(message);
    const pages = await Promise.all(items.map((item) => item.revisionNodes()));
    const nodes = pages.flatMap((page) => page.nodes);
    nodes.sort(
      (a, b) => b.node.depth - a.node.depth || (a.hash < b.hash ? 1 : -1),
    );
    const revisionNodes = async () => ({ nodes, cursor: null, depth: null });
    return db.sync.importPage([message], { access, revisionNodes });
  };
  // Also when the import drops a cut of another revision
  for (const isDropping of [false, true]) {
    const db = await open(options);
    t.after(() => db.close());
    const { id, offer, between, above } = await gapped(db);
    if (isDropping) await receiveNext(db, above);
    const [head] = offer.heads;
    const lower = await cutKeyframe(offer, head, 4, 10, null);
    const upper = await cutKeyframe(offer, lower.hash, 5, 11, null);
    const items = [upper, lower];
    if (isDropping) items.push(between);
    const before = await db.heads(id);
    await assert.rejects(offerBoth(db, offer, items), {
      code: 'EPROTOCOL',
      message: 'Incomplete advertised revision ancestry',
    });
    assert.deepEqual(await db.heads(id), before);
  }
});

test('a revision sent again brings no check of the history', async (t) => {
  const Document = { strategy: 'versioned' };
  const local = Permissions.local(rules);
  const schema = { entities: { Document } };
  for (const isCut of [false, true]) {
    const db = await open({ memory: true, schema });
    t.after(() => db.close());
    const id = await db.insert({ count: 0 }, { entity: 'Document' });
    let old = '';
    for (let count = 1; count < 100; count++) {
      await db.update(id, { count });
      if (count === 95) [old] = await db.heads(id);
    }
    const [offer] = (await db.sync.exportPage(null, { access: local })).records;
    const page = await db.sync.revisionNodes(offer, null, { access: local });
    const resent = page.nodes.find(({ hash }) => hash === old);
    const { depth } = resent.node;
    const next = await cutKeyframe(offer, old, depth + 1, 1000, null);
    const [item] = (await next.revisionNodes()).nodes;
    const fresh = [item];
    if (isCut) {
      const cut = await cutKeyframe(offer, old, depth + 1, 1001);
      fresh.push(...(await cut.revisionNodes()).nodes);
      fresh.sort((a, b) => (a.hash < b.hash ? 1 : -1));
    }
    const heads = fresh.map(({ hash }) => hash).sort();
    const message = { ...offer, heads };
    message.revision = await logicalRevision(message);
    const pages = [
      { nodes: [...fresh, resent], cursor: 'next', depth: depth - 1 },
      { nodes: [], cursor: null, depth: null },
    ];
    let checks = 0;
    const validate = async () => {
      checks++;
      return true;
    };
    const access = Permissions.local(rules, { validate });
    const revisionNodes = async () => pages.shift();
    await db.sync.importPage([message], { access, revisionNodes });
    assert.equal((await db.heads(id)).length, heads.length + 1);
    assert.equal(checks, fresh.length);
  }
});

const moveAll = async (from, to) => {
  const access = Permissions.local(rules);
  const { records } = await from.sync.exportPage(null, { access });
  const revisionNodes = nodesFrom(from, access);
  await to.sync.importPage(records, { access, revisionNodes });
};

// What the storage holds and tells of one record
const stateOf = async (db, id) => {
  const { heads, revision, seq, proof } = await db.metadata(id);
  const { order } = await db.describeHistory(id);
  const cuts = await db[SYNC_STORAGE].records.boundaries(id);
  return { heads, revision, seq, proof, order, cuts };
};

test('equal heads fill the cuts of a full replica only once', async (t) => {
  const full = (await setup()).storage;
  const middle = (await setup()).storage;
  const compact = (await setup()).storage;
  const copy = (await setup()).storage;
  const stores = [full, middle, compact, copy];
  t.after(() => Promise.all(stores.map((db) => db.close())));
  const id = await full.insert({ count: 1 }, { entity: 'Document' });
  await full.set(id, { text: 'updated' });
  await moveAll(full, middle);
  assert.deepEqual(await middle.compact(id), { removed: 1 });
  await full.set(id, { count: 3 });
  await moveAll(full, middle);
  await moveAll(full, compact);
  assert.deepEqual(await compact.compact(id), { removed: 2 });
  await moveAll(compact, copy);
  const first = await stateOf(copy, id);
  assert.equal(first.order.length, 1);
  const stage = t.mock.method(copy[SYNC_STORAGE].records, 'stageNode');
  await moveAll(compact, copy);
  assert.deepEqual(await stateOf(copy, id), first);
  assert.equal(stage.mock.callCount(), 0);
  await moveAll(middle, copy);
  assert.equal(stage.mock.callCount(), 1);
  const second = await stateOf(copy, id);
  assert.equal(second.order.length, 2);
  await moveAll(compact, copy);
  assert.deepEqual(await stateOf(copy, id), second);
  assert.equal(stage.mock.callCount(), 1);
  await moveAll(full, copy);
  assert.equal(stage.mock.callCount(), 2);
  const last = await stateOf(copy, id);
  assert.deepEqual(last.heads, first.heads);
  assert.deepEqual(last.cuts, []);
  assert.deepEqual(last.order, (await full.describeHistory(id)).order);
  assert.equal(last.order.length, 3);
  const access = Permissions.local(rules);
  const { records } = await full.sync.exportPage(null, { access });
  await copy.sync.importPage(records, { access, revisionNodes: assert.fail });
  assert.deepEqual(await stateOf(copy, id), last);
});

test('a pull and a push fill a cut across revision pages', async (t) => {
  for (const direction of ['pull', 'push']) {
    const full = (await setup()).storage;
    const copy = (await setup()).storage;
    const id = await full.insert({ n: 0 }, { entity: 'Document' });
    for (let n = 1; n <= 70; n++) await full.set(id, { [n]: n });
    await moveAll(full, copy);
    assert.deepEqual(await copy.compact(id), { removed: 70 });
    const isPull = direction === 'pull';
    const device = isPull ? copy : full;
    const node = isPull ? full : copy;
    const { units, permissions, service } = serveStorage(node);
    const socket = new Connection(units);
    socket.open();
    t.after(async () => {
      await device.close();
      await service.close();
      socket.close();
      await node.close();
    });
    const token = permissions.grant(rules);
    const access = Permissions.local(rules);
    const options = { access, token, direction, mode: 'manual' };
    await device.sync.attach(socket, options);
    await device.sync.sync();
    const { order } = await copy.describeHistory(id);
    assert.equal(order.length, 71);
    assert.deepEqual(order, (await full.describeHistory(id)).order);
    const calls = () =>
      socket.calls.filter(({ method, args }) =>
        isPull
          ? method === 'globalstorage/revisionNodes'
          : args.envelope?.nodes,
      );
    assert.equal(calls().length, 2);
    socket.calls.length = 0;
    await device.sync.sync();
    assert.equal(calls().length, 0);
  }
});

test('filling a cut keeps signed deletions and conflicts', async (t) => {
  const keys = await generateKeys('sign');
  const signer = { keyId: 'alice', ...keys };
  const Document = { strategy: 'versioned', sign: 'required' };
  const settings = { memory: true, schema: { entities: { Document } }, signer };
  const full = await open(settings);
  const copy = await open(settings);
  const branch = await open(settings);
  const stores = [full, copy, branch];
  t.after(() => Promise.all(stores.map((db) => db.close())));
  const removed = await full.insert({ n: 1 }, { entity: 'Document' });
  await full.delete(removed);
  const id = await full.insert({ n: 1 }, { entity: 'Document' });
  await full.set(id, { text: 'shared' });
  await moveAll(full, branch);
  await full.set(id, { text: 'left' });
  await branch.set(id, { text: 'right' });
  await moveAll(branch, full);
  await moveAll(full, copy);
  for (const key of [removed, id]) {
    const { removed: count } = await copy.compact(key);
    assert.ok(count > 0);
  }
  const deletion = await copy.metadata(removed);
  const conflict = await copy.conflict(id);
  const proofs = (await copy.metadata(id)).proofs;
  assert.equal(conflict.heads.length, 2);
  await moveAll(full, copy);
  for (const key of [removed, id]) {
    const { order } = await full.describeHistory(key);
    assert.deepEqual((await copy.describeHistory(key)).order, order);
  }
  assert.equal(await copy.get(removed), null);
  assert.deepEqual((await copy.metadata(removed)).proof, deletion.proof);
  assert.deepEqual((await copy.metadata(id)).proofs, proofs);
  assert.deepEqual((await copy.conflict(id)).heads, conflict.heads);
  assert.deepEqual(await copy.validate(), { valid: true });
});

test('filling a cut keeps a newer local edit', async (t) => {
  const full = (await setup()).storage;
  const copy = (await setup()).storage;
  t.after(() => Promise.all([full.close(), copy.close()]));
  const id = await full.insert({ n: 1 }, { entity: 'Document' });
  await full.set(id, { text: 'shared' });
  await moveAll(full, copy);
  await copy.compact(id);
  const access = Permissions.local(rules);
  const { records } = await full.sync.exportPage(null, { access });
  const read = nodesFrom(full, access);
  const revisionNodes = async (...args) => {
    await copy.set(id, { text: 'local' });
    return read(...args);
  };
  await copy.sync.importPage(records, { access, revisionNodes });
  assert.deepEqual(await copy.get(id), { text: 'local' });
  assert.equal((await copy.describeHistory(id)).order.length, 3);
  assert.deepEqual(await copy.validate(), { valid: true });
});

test('no change is made below a received keyframe', async (t) => {
  for (const depth of [1, 4, 5, 500]) {
    const db = (await setup()).storage;
    const twin = (await setup()).storage;
    const peer = (await setup()).storage;
    t.after(() => Promise.all([db, twin, peer].map((each) => each.close())));
    const { id, offer } = await gapped(db);
    await moveAll(db, twin);
    await twin.update(id, { count: 4 });
    const [next] = await twin.heads(id);
    await receiveNext(db, await cutKeyframe(offer, next, depth, 50));
    const parents = offer.heads;
    const edit = db.set(id, { count: 4 }, { parents });
    await assert.rejects(edit, { code: 'ECONFLICT' });
    // Any other edit works, and the record still travels
    await db.set(id, { count: 5 }, { parents });
    const { order, incomplete } = await db.describeHistory(id);
    assert.equal(order.length, 6);
    assert.equal(incomplete, false);
    await moveAll(db, peer);
    const received = await peer.describeHistory(id);
    assert.deepEqual(received.order, order);
    assert.equal(received.incomplete, false);
    // The same edit made elsewhere arrives and hides nothing
    await moveAll(twin, db);
    const all = await db.describeHistory(id);
    assert.equal(all.incomplete, false);
    for (const hash of order) assert.ok(all.order.includes(hash));
  }
});

// Forges a keyframe above the next revision of a record, before it is made
const forgeAbove = async (db, twin, id, offset, change) => {
  const access = Permissions.local(rules);
  await moveAll(db, twin);
  await change(twin);
  const [next] = await twin.heads(id);
  const [offer] = (await twin.sync.exportPage(null, { access })).records;
  const { nodes } = await twin.sync.revisionNodes(offer, null, { access });
  const made = nodes.find(({ hash }) => hash === next);
  const depth = made.node.depth + offset;
  const forged = await cutKeyframe(
    { ...offer, deleted: false },
    next,
    depth,
    66,
  );
  await receiveNext(db, forged);
  return forged.hash;
};

test('no forged keyframe detaches the history of a later edit', async (t) => {
  const changes = {
    delete: (id, parents) => (db) => db.delete(id, { parents }),
    update: (id, parents) => (db) => db.set(id, { count: 9 }, { parents }),
  };
  for (const retention of ['full', 'bounded']) {
    for (const [name, changeOf] of Object.entries(changes)) {
      for (const offset of [1, 9]) {
        const bounds = retention === 'bounded' ? { count: 50 } : undefined;
        const Document = { strategy: 'versioned', retention, bounds };
        const schema = { entities: { Document } };
        const db = await open({ memory: true, schema });
        const twin = (await setup()).storage;
        const peer = (await setup()).storage;
        t.after(() => Promise.all([db, twin, peer].map((it) => it.close())));
        const id = await db.insert({ count: 0 }, { entity: 'Document' });
        for (let count = 1; count < 6; count++) await db.set(id, { count });
        const parents = await db.heads(id);
        const change = changeOf(id, parents);
        const forged = await forgeAbove(db, twin, id, offset, change);
        const label = `${retention} ${name} ${offset}`;
        await assert.rejects(change(db), { code: 'ECONFLICT' }, label);
        const heads = [...parents, forged].sort();
        assert.deepEqual(await db.heads(id), heads, label);
        // The same change is made once it names what it overrules
        await changeOf(id, heads)(db);
        const value = name === 'delete' ? null : { count: 9 };
        assert.deepEqual(await db.get(id), value, label);
        await db.set(id, { text: 'x'.repeat(5000) });
        await db.set(id, { text: 'y' });
        const { order, incomplete } = await db.describeHistory(id);
        assert.equal(incomplete, false, label);
        assert.equal(order.length, 10, label);
        await moveAll(db, peer);
        assert.deepEqual((await peer.describeHistory(id)).order, order, label);
      }
    }
  }
});

test('no signature covers a keyframe its signer has not seen', async (t) => {
  const keys = await generateKeys('sign');
  const signer = { keyId: 'alice', ...keys };
  const Document = { strategy: 'versioned', sign: 'optional' };
  const schema = { entities: { Document } };
  for (const offset of [1, 9]) {
    for (const way of ['parents', 'session', 'merge']) {
      for (const sign of [false, true]) {
        const db = await open({ memory: true, schema, signer });
        const twin = (await setup()).storage;
        t.after(() => Promise.all([db.close(), twin.close()]));
        const id = await db.insert({ a: 0, b: 0 }, { entity: 'Document' });
        const parents = await db.heads(id);
        const { session } = await db.edit(id);
        const isMerge = way === 'merge';
        if (isMerge) {
          await db.update(id, { a: 3 });
          await db.update(id, { b: 3 }, { parents });
        }
        // Somebody foresees the merge of the two heads or the next change
        const [left, right] = await db.heads(id);
        const change = (storage, options) =>
          isMerge
            ? storage.merge(id, left, right, options)
            : storage.update(id, { a: 1 }, options);
        await forgeAbove(db, twin, id, offset, change);
        const { order } = await db.describeHistory(id);
        const heads = await db.heads(id);
        const label = `${way} ${offset} ${sign}`;
        const bases = { parents: { parents }, session: { edit: session } };
        const options = { ...bases[way], sign };
        const refused = { code: 'ECONFLICT' };
        await assert.rejects(change(db, options), refused, label);
        assert.deepEqual(await db.heads(id), heads, label);
        assert.equal((await db.metadata(id)).proof, undefined, label);
        for (const head of heads) {
          const value = { text: head.repeat(80) };
          await db.set(id, value, { parents: [head] });
        }
        const after = await db.describeHistory(id);
        assert.equal(after.incomplete, false, label);
        for (const hash of order) assert.ok(after.order.includes(hash), label);
      }
    }
  }
});

test('a false depth above a revision stops no replica', async (t) => {
  const bounds = { count: 100 };
  for (const [retention, depth, isPullFirst] of [
    ['full', 500, false],
    ['full', 500, true],
    ['full', 2, false],
    ['full', 2, true],
    ['bounded', 500, false],
    ['compact', 500, true],
  ]) {
    const Document = { strategy: 'versioned', retention };
    if (retention === 'bounded') Document.bounds = bounds;
    const settings = { memory: true, schema: { entities: { Document } } };
    const node = await open(settings);
    const device = await open(settings);
    const fresh = await open(settings);
    const all = [node, device, fresh];
    t.after(() => Promise.all(all.map((storage) => storage.close())));
    const { id, offer } = await gapped(node);
    await moveAll(node, device);
    await device.update(id, { count: 4 });
    const [guessed] = await device.heads(id);
    const above = await cutKeyframe(offer, guessed, depth, 50);
    await receiveNext(node, above);
    if (isPullFirst) await moveAll(node, device);
    const own = async () => {
      const heads = await device.heads(id);
      return heads.filter((hash) => hash !== above.hash);
    };
    for (let count = 5; count < 8; count++) {
      await device.update(id, { count }, { parents: await own() });
    }
    await moveAll(device, node);
    await moveAll(node, device);
    const left = await own();
    const heads = left.concat(above.hash).sort();
    for (const storage of [node, device]) {
      assert.deepEqual(await storage.heads(id), heads);
    }
    await device.set(id, { count: 9 }, { parents: heads });
    await moveAll(device, node);
    await moveAll(node, fresh);
    for (const storage of all) {
      assert.deepEqual(await storage.get(id), { count: 9 });
      const { incomplete, order } = await storage.describeHistory(id);
      assert.equal(incomplete, false);
      assert.ok(order.length >= (retention === 'compact' ? 2 : 10));
    }
    // A compaction keeps what it left readable for others
    await node.compact(id);
    await node.update(id, { count: 10 });
    const late = await open(settings);
    t.after(() => late.close());
    for (const storage of [late, device, fresh]) {
      await moveAll(node, storage);
      assert.deepEqual(await storage.get(id), { count: 10 });
      assert.equal((await storage.describeHistory(id)).incomplete, false);
    }
  }
});

test('a sender cannot link a keyframe of a false depth', async (t) => {
  const db = (await setup()).storage;
  t.after(() => db.close());
  const { id, offer, between } = await gapped(db);
  const upper = await cutKeyframe(offer, between.hash, 500, 5, null);
  const pages = [await upper.revisionNodes(), await between.revisionNodes()];
  const nodes = pages.flatMap((page) => page.nodes);
  const revisionNodes = async () => ({ nodes, cursor: null, depth: null });
  const { message } = upper;
  const refused = { code: 'EPROTOCOL' };
  await assert.rejects(receiveNext(db, { message, revisionNodes }), refused);
  assert.deepEqual(await db.heads(id), offer.heads);
});

test('a received depth moves no bound of another head', async (t) => {
  const Document = {
    strategy: 'versioned',
    retention: 'bounded',
    bounds: { count: 3 },
  };
  const db = await open({ memory: true, schema: { entities: { Document } } });
  t.after(() => db.close());
  const { id, offer } = await gapped(db);
  const { order: before } = await db.describeHistory(id);
  const above = await cutKeyframe(offer, 'c'.repeat(64), 1000, 1);
  await receiveNext(db, above);
  const child = await cutKeyframe(offer, above.hash, 1001, 2, null);
  await receiveNext(db, child);
  await db.retain();
  const { order } = await db.describeHistory(id);
  for (const hash of before) assert.ok(order.includes(hash));
  await db.compact(id);
  await db.set(id, { count: 9 }, { parents: await db.heads(id) });
  await db.retain();
  const left = await db.describeHistory(id);
  assert.ok(left.order.includes(offer.heads[0]));
});

test('a revision sent again keeps the cut below it', async (t) => {
  const access = Permissions.local(rules);
  const bounds = { count: 3 };
  const open$ = (retention) => {
    const isBounded = retention === 'bounded';
    const Document = { strategy: 'versioned', retention };
    if (isBounded) Document.bounds = bounds;
    return open({ memory: true, schema: { entities: { Document } } });
  };
  const move = async (from, to) => {
    const { records } = await from.sync.exportPage(null, { access });
    const revisionNodes = nodesFrom(from, access);
    await to.sync.importPage(records, { access, revisionNodes });
  };
  for (const retention of ['bounded', 'compact', 'full']) {
    // A full replica takes the compacted record of a bounded one
    const source = await open$(retention === 'full' ? 'bounded' : retention);
    const db = retention === 'full' ? await open$('full') : source;
    const copy = await open$('full');
    const fresh = await open$('full');
    const all = [...new Set([source, db, copy, fresh])];
    t.after(() => Promise.all(all.map((storage) => storage.close())));
    const id = await source.insert({ count: 0 }, { entity: 'Document' });
    await move(source, copy);
    for (let count = 1; count < 16; count++) {
      await source.update(id, { count });
      await move(source, copy);
    }
    await source.compact(id);
    if (db !== source) await move(source, db);
    const [held] = await db.heads(id);
    await db.update(id, { count: 20 });
    // A new edit on the keyframe, sent with the keyframe and all below it
    const [offer] = (await copy.sync.exportPage(null, { access })).records;
    const page = await copy.sync.revisionNodes(offer, null, { access });
    const { depth } = page.nodes[0].node;
    const next = await cutKeyframe(offer, held, depth + 1, 99, null);
    const items = (await next.revisionNodes()).nodes.concat(page.nodes);
    assert.equal(page.nodes[0].hash, held);
    assert.equal((await db.describeHistory(id)).order.length, 2);
    const revisionNodes = async () => ({
      nodes: items,
      cursor: null,
      depth: null,
    });
    await receiveNext(db, { message: next.message, revisionNodes });
    assert.equal((await db.heads(id)).length, 2);
    const { order, incomplete } = await db.describeHistory(id);
    assert.equal(incomplete, false, retention);
    await move(db, fresh);
    assert.deepEqual((await fresh.describeHistory(id)).order, order);
  }
});

test('a head received below a keyframe gives way to it', async (t) => {
  const db = (await setup()).storage;
  const twin = (await setup()).storage;
  const fresh = (await setup()).storage;
  t.after(() => Promise.all([db, twin, fresh].map((each) => each.close())));
  const access = Permissions.local(rules);
  const move = async (from, to) => {
    const { records } = await from.sync.exportPage(null, { access });
    const revisionNodes = nodesFrom(from, access);
    await to.sync.importPage(records, { access, revisionNodes });
  };
  const { id, offer } = await gapped(db);
  await move(db, twin);
  await twin.update(id, { count: 4 });
  const [next] = await twin.heads(id);
  // Another head and a keyframe above the edit that the twin has
  const other = await cutKeyframe(offer, offer.heads[0], 4, 77, null);
  await receiveNext(db, other);
  const above = await cutKeyframe(offer, next, 5, 5);
  await receiveNext(db, above);
  const child = await cutKeyframe(offer, above.hash, 6, 6, null);
  await receiveNext(db, child);
  const heads = [other.hash, child.hash].sort();
  assert.deepEqual(await db.heads(id), heads);
  for (const [peer, length] of [
    [twin, 8],
    [fresh, 7],
  ]) {
    await move(db, peer);
    assert.deepEqual(await peer.heads(id), heads);
    const { order, incomplete } = await peer.describeHistory(id);
    assert.equal(order.length, length);
    assert.equal(incomplete, false);
  }
});

test('a head sent again below a keyframe keeps its history', async (t) => {
  const access = Permissions.local(rules);
  for (const retention of ['full', 'bounded']) {
    const bounds = retention === 'bounded' ? { count: 100 } : undefined;
    const Document = { strategy: 'versioned', retention, bounds };
    const db = await open({ memory: true, schema: { entities: { Document } } });
    const twin = (await setup()).storage;
    const fresh = (await setup()).storage;
    t.after(() => Promise.all([db, twin, fresh].map((each) => each.close())));
    const move = async (from, to) => {
      const { records } = await from.sync.exportPage(null, { access });
      const revisionNodes = nodesFrom(from, access);
      await to.sync.importPage(records, { access, revisionNodes });
    };
    const { id, offer } = await gapped(db);
    await move(db, twin);
    await twin.update(id, { count: 4 });
    const [next] = await twin.heads(id);
    // A keyframe above the next edit, a head above it, and then that edit
    const above = await cutKeyframe(offer, next, 5, 5);
    await receiveNext(db, above);
    const head = await cutKeyframe(offer, above.hash, 6, 60, null);
    await receiveNext(db, head);
    await move(twin, db);
    assert.deepEqual(await db.heads(id), [head.hash]);
    // All but the first revision come again below another child of the
    // keyframe, after a page that says nothing above the first is left
    const child = await cutKeyframe(offer, above.hash, 6, 6, null);
    const [mine] = (await twin.sync.exportPage(null, { access })).records;
    const { nodes } = await twin.sync.revisionNodes(mine, null, { access });
    const [first] = (await child.revisionNodes()).nodes;
    const [keyframe] = (await above.revisionNodes()).nodes;
    const again = [{ ...keyframe, cut: null }, ...nodes.slice(0, -1)];
    const pages = [
      { nodes: [first], cursor: 'next', depth: 0 },
      { nodes: again, cursor: null, depth: null },
    ];
    const revisionNodes = async () => pages.shift();
    await receiveNext(db, { message: child.message, revisionNodes });
    const heads = [head.hash, child.hash].sort();
    assert.deepEqual(await db.heads(id), heads);
    const { order } = await db.describeHistory(id);
    assert.equal(order.length, 8, retention);
    await move(db, fresh);
    assert.deepEqual((await fresh.describeHistory(id)).order, order);
    await db.set(id, { count: 9 }, { parents: heads });
    await db.retain();
    assert.equal((await db.describeHistory(id)).order.length, 9);
  }
});

// A record of four revisions with two heads: another child of the fourth, and
// a keyframe whose parent, the fifth, only the twin holds
const awaited = async (db, twin) => {
  const { id, offer } = await gapped(db);
  await moveAll(db, twin);
  await twin.update(id, { count: 4 });
  const [next] = await twin.heads(id);
  const other = await cutKeyframe(offer, offer.heads[0], 4, 77, null);
  await receiveNext(db, other);
  const above = await cutKeyframe(offer, next, 5, 5);
  await receiveNext(db, above);
  return { id, next, above, heads: [other.hash, above.hash].sort() };
};

test('a revision received below a keyframe is stored', async (t) => {
  for (const retention of ['full', 'bounded']) {
    const bounds = retention === 'bounded' ? { count: 100 } : undefined;
    const Document = { strategy: 'versioned', retention, bounds };
    const options = { memory: true, schema: { entities: { Document } } };
    const db = await open(options);
    const alone = await open(options);
    const twin = (await setup()).storage;
    const fresh = (await setup()).storage;
    const all = [db, alone, twin, fresh];
    t.after(() => Promise.all(all.map((each) => each.close())));
    const { id, next, above, heads } = await awaited(db, twin);
    assert.equal((await db.merge(id, ...heads)).reason, 'missing');
    // The revision arrives and changes no head
    await moveAll(twin, db);
    assert.deepEqual(await db.heads(id), heads);
    const { order, incomplete } = await db.describeHistory(id);
    assert.equal(order.length, 7, retention);
    assert.ok(order.includes(next));
    assert.equal(incomplete, false);
    // The heads have their base now, and the history travels whole
    assert.equal((await db.merge(id, ...heads)).reason, 'conflict');
    await moveAll(db, fresh);
    assert.deepEqual((await fresh.describeHistory(id)).order, order);
    await db.retain();
    assert.equal((await db.describeHistory(id)).order.length, 7);
    // A replica that took the keyframe alone gets all that is below it
    await receiveNext(alone, above);
    await moveAll(twin, alone);
    assert.deepEqual(await alone.heads(id), [above.hash]);
    assert.equal((await alone.describeHistory(id)).order.length, 6);
    assert.deepEqual(await alone.get(id), { count: 5 });
  }
});

test('a deleted record takes older history after its upgrade', async (t) => {
  const schemaOf = (version) => ({
    entities: { Document: { strategy: 'versioned', version } },
  });
  const source = (await setup()).storage;
  const { id, offer } = await gapped(source);
  await source.close();
  const parent = await cutKeyframe(
    { ...offer, schema: 2 },
    offer.heads[0],
    4,
    4,
  );
  const above = await cutKeyframe(offer, parent.hash, 5, 5);
  const raw = createMemoryFiles();
  const files = { ...raw, close: async () => {} };
  const first = await open({ files, schema: schemaOf(1) });
  await receiveNext(first, above);
  await first.delete(id);
  const deleted = await first.heads(id);
  await first.close();
  const db = await open({ files: raw, schema: schemaOf(2) });
  t.after(() => db.close());
  await assert.rejects(receiveNext(db, parent), { code: 'ESCHEMA' });
  const step = { from: 1, to: 2, transform: assert.fail };
  assert.equal(await db.upgrade('Document', step), 1);
  assert.equal(await db.upgrade('Document', step), 0);
  await receiveNext(db, parent);
  const { schema, heads } = await db.metadata(id);
  assert.equal(schema, 2);
  assert.notDeepEqual(heads, deleted);
  assert.equal(await db.get(id), null);
  assert.ok((await db.describeHistory(id)).order.includes(parent.hash));
  assert.deepEqual(await db.validate(), { valid: true });
});

test('history below a keyframe upgrades no record', async (t) => {
  const schemaOf = (version) => ({
    entities: { Document: { strategy: 'versioned', version } },
  });
  const raw = createMemoryFiles();
  const files = { ...raw, close: async () => {} };
  const source = (await setup()).storage;
  const { id, offer } = await gapped(source);
  await source.close();
  // A keyframe of the first schema on a revision that claims the second
  const [parent] = offer.heads;
  const next = await cutKeyframe({ ...offer, schema: 2 }, parent, 4, 4);
  const above = await cutKeyframe(offer, next.hash, 5, 5);
  const first = await open({ files, schema: schemaOf(1) });
  await receiveNext(first, above);
  await first.close();
  const db = await open({ files: { ...raw }, schema: schemaOf(2) });
  t.after(() => db.close());
  const refused = { code: 'ESCHEMA', message: /upgrade required/ };
  await assert.rejects(receiveNext(db, next), refused);
  assert.equal((await db.metadata(id)).schema, 1);
  await assert.rejects(db.update(id, { count: 6 }), { code: 'ESCHEMA' });
  const transform = (data) => data;
  await db.upgrade('Document', { from: 1, to: 2, transform });
  await receiveNext(db, next);
  const { order } = await db.describeHistory(id);
  assert.equal(order.length, 3);
  assert.ok(order.includes(next.hash));
});

// Every way a revision comes below heads of the first schema: with a proof,
// and beside the parent that it replaces as a head
test('no import gives an old value the new schema', async (t) => {
  const keys = await generateKeys('sign');
  const signer = { keyId: 'alice', ...keys };
  const resolveSigner = () => keys.publicKey;
  const schemaOf = (version) => ({
    entities: { Document: { strategy: 'versioned', version } },
  });
  const source = (await setup()).storage;
  const { id, offer } = await gapped(source);
  await source.close();
  const parent = await cutKeyframe(offer, 'f'.repeat(64), 3, 3);
  const next = await cutKeyframe({ ...offer, schema: 2 }, parent.hash, 4, 4);
  const above = await cutKeyframe(offer, next.hash, 5, 5);
  for (const isBeside of [false, true]) {
    for (const isSigned of [false, true]) {
      const raw = createMemoryFiles();
      const files = { ...raw, close: async () => {} };
      const options = { signer, resolveSigner };
      const first = await open({ ...options, files, schema: schemaOf(1) });
      if (isBeside) await receiveNext(first, parent);
      await receiveNext(first, above);
      const heads = await first.heads(id);
      assert.equal(heads.length, isBeside ? 2 : 1);
      await first.close();
      const db = await open({ ...options, files: raw, schema: schemaOf(2) });
      t.after(() => db.close());
      const message = { ...next.message };
      if (isSigned) message.proof = await proofOf(message, signer);
      const { seq } = await db.metadata(id);
      await assert.rejects(receiveNext(db, { ...next, message }), {
        code: 'ESCHEMA',
      });
      const meta = await db.metadata(id);
      assert.deepEqual([meta.schema, meta.seq], [1, seq]);
      assert.deepEqual(meta.heads, heads);
      if (isBeside) continue;
      const transform = ({ count }) => ({ count, isNew: true });
      const step = { from: 1, to: 2, transform };
      assert.equal(await db.upgrade('Document', step), 1);
      assert.deepEqual(await db.get(id), { count: 5, isNew: true });
    }
  }
});

test('a revision that waited for an upgrade is asked for again', async (t) => {
  const schemaOf = (version) => ({
    entities: { Document: { strategy: 'versioned', version } },
  });
  const seed = (await setup()).storage;
  const { id, offer } = await gapped(seed);
  await seed.close();
  const root = await cutKeyframe({ ...offer, schema: 2 }, 'f'.repeat(64), 4, 4);
  const above = await cutKeyframe(offer, root.hash, 5, 5);
  const raw = createMemoryFiles();
  const files = { ...raw, close: async () => {} };
  const first = await open({ files, schema: schemaOf(1) });
  await receiveNext(first, above);
  await first.close();
  const db = await open({ files: raw, schema: schemaOf(2) });
  const peer = await open({ memory: true, schema: schemaOf(2) });
  await receiveNext(peer, root);
  const { units, permissions, service } = serveStorage(peer);
  t.after(async () => {
    await service.close();
    await Promise.all([db.close(), peer.close()]);
  });
  // The receiver may only read there, so the source never changes
  const reading = [{ read: true }];
  const access = Permissions.local(rules);
  const exchange = async () => {
    const socket = new Connection(units);
    const token = permissions.grant(reading);
    socket.open();
    await db.sync.attach(socket, { access, token, mode: 'manual' });
    await db.sync.sync().catch(() => {});
    await db.sync.detach();
  };
  await exchange();
  const { items } = await db.sync.refused({ direction: 'pull' });
  assert.deepEqual(
    items.map((item) => item.id),
    [id],
  );
  assert.deepEqual((await db.describeHistory(id)).order, [above.hash]);
  const transform = (data) => data;
  await db.upgrade('Document', { from: 1, to: 2, transform });
  await exchange();
  const { order } = await db.describeHistory(id);
  assert.ok(order.includes(root.hash));
  const left = await db.sync.refused({ direction: 'pull' });
  assert.deepEqual(left.items, []);
});

test('an offer sent again below a keyframe commits nothing', async (t) => {
  const keys = await generateKeys('sign');
  const signer = { keyId: 'alice', ...keys };
  const policies = [
    { retention: 'full' },
    { retention: 'compact' },
    { retention: 'bounded', bounds: { count: 1 } },
    { retention: 'bounded', bounds: { count: 2 } },
    { retention: 'bounded', bounds: { count: 100 } },
    { retention: 'bounded', bounds: { age: 3600000 } },
  ];
  for (const isSigned of [false, true]) {
    for (const policy of policies) {
      for (const isCompeting of [false, true]) {
        const label = JSON.stringify([isSigned, policy, isCompeting]);
        const Document = { strategy: 'versioned', ...policy };
        if (isSigned) Document.sign = 'required';
        const options = { memory: true, schema: { entities: { Document } } };
        if (isSigned) options.signer = signer;
        const db = await open(options);
        t.after(() => db.close());
        const source = (await setup()).storage;
        const { id, offer } = await gapped(source);
        await source.close();
        const proved = async (made) => {
          if (!isSigned) return made;
          const proof = await proofOf(made.message, signer);
          return { ...made, message: { ...made.message, proof } };
        };
        const low = await cutKeyframe(offer, 'f'.repeat(64), 3, 3);
        const next = await cutKeyframe(offer, low.hash, 4, 4, null);
        const above = await cutKeyframe(offer, next.hash, 5, 5);
        const beside = await cutKeyframe(offer, 'e'.repeat(64), 9, 9);
        await receiveNext(db, await proved(above));
        if (isCompeting) {
          const heads = [above.hash, beside.hash].sort();
          const message = { ...offer, heads };
          message.revision = await logicalRevision(message);
          const made = [above, beside].map(({ hash }) => keyframes.get(hash));
          made.sort((a, b) => b.node.depth - a.node.depth);
          const revisionNodes = async (offered, cursor, { known }) => ({
            nodes: made.filter(({ hash }) => !known.includes(hash)),
            cursor: null,
            depth: null,
          });
          await receiveNext(db, await proved({ message, revisionNodes }));
        }
        const before = await stateOf(db, id);
        assert.equal(before.heads.length, isCompeting ? 2 : 1, label);
        const events = [];
        db.on('change', () => events.push('change'));
        db.on('conflict', () => events.push('conflict'));
        const older = await proved(next);
        await receiveNext(db, older);
        const once = await stateOf(db, id);
        const { count = 100 } = policy.bounds ?? {};
        const levels = policy.retention === 'compact' ? 1 : count;
        const isStored = levels > 1;
        assert.equal(once.order.includes(next.hash), isStored, label);
        assert.equal(once.order.includes(low.hash), levels > 2, label);
        assert.deepEqual(once.heads, before.heads, label);
        assert.deepEqual(once.proof, before.proof, label);
        assert.equal(once.seq, before.seq + (isStored ? 1 : 0), label);
        if (!isStored) assert.deepEqual(once, before, label);
        const expected = isCompeting ? ['change', 'conflict'] : ['change'];
        assert.deepEqual(events, isStored ? expected : [], label);
        // Also when the peer ignores that the revisions are held already
        const { hash } = next;
        const nodes = [hash, low.hash].map((name) => keyframes.get(name));
        const page = { nodes, cursor: null, depth: null };
        const rude = { ...older, revisionNodes: async () => page };
        for (const again of [older, rude, older, rude]) {
          await receiveNext(db, again).catch(({ code }) => {
            assert.equal(code, 'EPROTOCOL', `${label} ${hash}`);
          });
          await db.retain();
          assert.deepEqual(await stateOf(db, id), once, label);
        }
        assert.equal(events.length, isStored ? expected.length : 0, label);
        assert.equal((await db.validate()).valid, true, label);
      }
    }
  }
});

test('a revision below a keyframe comes whole or not at all', async (t) => {
  const first = await crashable();
  const db = await open({ files: first.files, schema });
  const twin = (await setup()).storage;
  t.after(() => twin.close());
  const { id, next, heads } = await awaited(db, twin);
  const seed = new Map(first.disk);
  first.crashAfter();
  await moveAll(twin, db);
  const steps = first.changes.length;
  await db.close();
  assert.ok(steps > 4);
  for (let step = 0; step < steps; step++) {
    const run = await crashable(seed);
    const storage = await open({ files: run.files, schema });
    run.crashAfter(step);
    await moveAll(twin, storage).catch(() => {});
    run.crashAfter();
    await storage.close().catch(() => {});
    const { files } = await crashable(run.disk);
    const reopened = await open({ files, schema });
    t.after(() => reopened.close());
    const stored = async () => {
      const { order, incomplete } = await reopened.describeHistory(id);
      assert.equal(incomplete, false, `step ${step}`);
      assert.deepEqual(await reopened.heads(id), heads, `step ${step}`);
      const names = await files.list(nodeFolder(id));
      const kept = names.filter((name) => /^[0-9a-f]{64}\./.test(name));
      const expected = order.map((hash) => `${hash}.json`).sort();
      assert.deepEqual(kept.sort(), expected, `step ${step}`);
      return order;
    };
    const order = await stored();
    assert.equal(order.length, order.includes(next) ? 7 : 6, `step ${step}`);
    await moveAll(twin, reopened);
    assert.equal((await stored()).length, 7, `step ${step}`);
  }
});

test('history received below a signed keyframe keeps its proof', async (t) => {
  const keys = await generateKeys('sign');
  const signer = { keyId: 'alice', ...keys };
  const access = Permissions.local(rules);
  const open$ = (retention) => {
    const Document = { strategy: 'versioned', sign: 'required', retention };
    return open({ memory: true, signer, schema: { entities: { Document } } });
  };
  const source = await open$('full');
  const compact = await open$('compact');
  const db = await open$('full');
  t.after(() => Promise.all([source, compact, db].map((each) => each.close())));
  const id = await source.insert({ count: 0 }, { entity: 'Document' });
  for (let count = 1; count < 4; count++) await source.update(id, { count });
  await moveAll(source, compact);
  await compact.set(id, { text: 'x'.repeat(300) });
  await compact.compact(id);
  await moveAll(compact, db);
  const { proof } = await db.metadata(id);
  assert.equal((await db.describeHistory(id)).order.length, 1);
  // The offer is signed for another head: nothing of it is refused
  const { records } = await source.sync.exportPage(null, { access });
  const revisionNodes = nodesFrom(source, access);
  const refuse = (record, error) => assert.fail(error);
  await db.sync.importPage(records, { access, revisionNodes, refuse });
  assert.equal((await db.describeHistory(id)).order.length, 5);
  assert.deepEqual((await db.metadata(id)).proof, proof);
  assert.equal((await db.validate()).valid, true);
});

test('a change made again on older parents is no new head', async (t) => {
  const db = (await setup()).storage;
  const peer = (await setup()).storage;
  t.after(() => Promise.all([db.close(), peer.close()]));
  const id = await db.insert({ count: 0 }, { entity: 'Document' });
  const parents = await db.heads(id);
  const session = await db.edit(id);
  await db.update(id, { count: 1 });
  const [made] = await db.heads(id);
  await db.update(id, { count: 2 });
  const heads = await db.heads(id);
  const { revision } = await db.metadata(id);
  const check = async () => {
    assert.deepEqual(await db.heads(id), heads);
    assert.deepEqual(await db.get(id), { count: 2 });
    await moveAll(db, peer);
    assert.deepEqual(await peer.heads(id), heads);
  };
  assert.equal(await db.update(id, { count: 1 }, { parents }), revision);
  await check();
  const edit = session.session;
  assert.equal(await db.update(id, { count: 1 }, { edit }), revision);
  assert.deepEqual(session.base, [made]);
  await check();
  await session.release();
  // The same for a merge that was made before
  const branch = { parents: heads };
  await db.set(id, { count: 2, left: 1 });
  await db.set(id, { count: 2, right: 1 }, branch);
  const [left, right] = await db.heads(id);
  const merged = await db.merge(id, left, right);
  await db.update(id, { count: 3 });
  const last = await db.heads(id);
  assert.deepEqual(await db.merge(id, left, right), { hash: merged.hash });
  // Nothing is signed quietly, or left unsigned
  const signed = db.merge(id, left, right, { sign: true });
  await assert.rejects(signed, { code: 'ECONFLICT' });
  assert.deepEqual(await db.heads(id), last);
});

// A `full` hub and a `bounded` replica of a long record with a second branch
// that starts from nothing, so it lies below every cut; the hub can lack it
const branched = async (t, length, isShared) => {
  const openAs = async (retention) => {
    const bounds = retention === 'bounded' ? { count: 5 } : undefined;
    const Document = { strategy: 'versioned', retention, bounds };
    const db = await open({ memory: true, schema: { entities: { Document } } });
    t.after(() => db.close());
    return db;
  };
  const hub = await openAs('full');
  const db = await openAs('bounded');
  const id = await hub.insert({ count: 0 }, { entity: 'Document' });
  for (let count = 1; count < length; count++) await hub.set(id, { count });
  await moveAll(hub, db);
  const [offer] = (
    await hub.sync.exportPage(null, { access: Permissions.local(rules) })
  ).records;
  const data = { present: true, value: { side: 0 } };
  const node = { kind: 'snapshot', schema: 1, parents: [], depth: 0, data };
  const hash = await revisionId(offer, node);
  const message = { ...offer, heads: [hash] };
  message.revision = await logicalRevision(message);
  const page = {
    nodes: [{ hash, node, cut: null }],
    cursor: null,
    depth: null,
  };
  const from = { message, revisionNodes: async () => page };
  if (isShared) await receiveNext(hub, from);
  await receiveNext(db, from);
  return { hub, db, id };
};

test('changes beside another branch fetch no history again', async (t) => {
  for (const isShared of [true, false]) {
    const { hub, db, id } = await branched(t, 100, isShared);
    const access = Permissions.local(rules);
    for (let round = 0; round < 3; round++) {
      const heads = await hub.heads(id);
      for (const head of heads) {
        await hub.set(id, { round, head }, { parents: [head] });
      }
      const [offer] = (await hub.sync.exportPage(null, { access })).records;
      let sent = 0;
      const revisionNodes = async (message, cursor, request) => {
        const options = { access, ...request };
        const page = await hub.sync.revisionNodes(message, cursor, options);
        sent += page.nodes.length;
        return page;
      };
      await db.sync.importPage([offer], { access, revisionNodes });
      assert.equal((await db.heads(id)).length, 2);
      assert.equal(sent, heads.length);
    }
  }
});

test('an offer reads no history', async (t) => {
  const db = (await setup()).storage;
  t.after(() => db.close());
  const access = Permissions.local(rules);
  const id = await db.insert({ count: 0 }, { entity: 'Document' });
  const [offer] = (await db.sync.exportPage(null, { access })).records;
  // A long history above a cut, and a head below that cut
  const lowest = await cutKeyframe(offer, 'c'.repeat(64), 5, 1);
  await receiveNext(db, lowest);
  let parents = [lowest.hash];
  for (let count = 0; count < 100; count++) {
    const before = await db.heads(id);
    await db.set(id, { count, long: true }, { parents });
    const isNew = (hash) => !before.includes(hash);
    parents = (await db.heads(id)).filter(isNew);
  }
  const { records } = db[SYNC_STORAGE];
  const { readNode } = records;
  const count = { reads: 0 };
  t.mock.method(records, 'readNode', (...args) => {
    count.reads++;
    return readNode.apply(records, args);
  });
  const offerHeads = async (heads) => {
    const message = { ...offer, heads };
    message.revision = await logicalRevision(message);
    const revisionNodes = async () => {
      throw new Error('Enough');
    };
    count.reads = 0;
    await db.sync.importPage([message], { access, revisionNodes });
  };
  const invented = offerHeads(['d'.repeat(64)]);
  await assert.rejects(invented, { message: 'Enough' });
  assert.ok(count.reads < 20, `${count.reads}`);
  // The sender has the main head and not the one below the cut
  await offerHeads(parents);
  assert.ok(count.reads < 20, `${count.reads}`);
});

test('a false depth detaches no other child of its parent', async (t) => {
  const access = Permissions.local(rules);
  const bounds = { count: 2 };
  const Document = { strategy: 'versioned', retention: 'bounded', bounds };
  const schema = { entities: { Document } };
  const source = await open({ memory: true, schema });
  const db = (await setup()).storage;
  t.after(() => Promise.all([source.close(), db.close()]));
  const id = await source.insert({ count: 0 }, { entity: 'Document' });
  await moveAll(source, db);
  for (let count = 1; count < 4; count++) await source.update(id, { count });
  await source.compact(id);
  await moveAll(source, db);
  const [compacted] = await source.heads(id);
  await db.set(id, { count: 4 }, { parents: [compacted] });
  const [offer] = (await db.sync.exportPage(null, { access })).records;
  const { nodes } = await db.sync.revisionNodes(offer, null, { access });
  for (const item of nodes) keyframes.set(item.hash, item);
  const made = nodes.find(({ node }) => node.parents[0] === compacted);
  const depth = made.node.depth + 1;
  const child = await cutKeyframe(offer, made.hash, depth, 5, null);
  await receiveNext(db, child);
  const { order } = await db.describeHistory(id);
  assert.ok(order.includes(made.hash));
  // The peer sends the parent again, for one more child that does fit
  const other = await cutKeyframe(offer, made.hash, depth + 40, 6);
  const next = await cutKeyframe(offer, made.hash, depth, 7, null);
  const message = { ...offer, heads: [next.hash, other.hash].sort() };
  message.revision = await logicalRevision(message);
  const sent = [other.hash, next.hash, made.hash, compacted];
  const page = sent.map((hash) => keyframes.get(hash));
  const revisionNodes = async () => ({
    nodes: page,
    cursor: null,
    depth: null,
  });
  await db.sync.importPage([message], { access, revisionNodes });
  const now = await db.describeHistory(id);
  assert.ok(now.order.includes(other.hash));
  for (const hash of order) assert.ok(now.order.includes(hash), hash);
});

// A long line of keyframes, and a forged one on `target` levels above its end
const lined = async (t, retention, target) => {
  const bounds = retention === 'bounded' ? { count: 100 } : undefined;
  const Document = { strategy: 'versioned', retention, bounds };
  const db = await open({ memory: true, schema: { entities: { Document } } });
  t.after(() => db.close());
  const access = Permissions.local(rules);
  // Another field each time, so that a snapshot is smaller than a delta
  const id = await db.insert({ f0: 0 }, { entity: 'Document' });
  for (let n = 1; n < 9; n++) await db.set(id, { [`f${n}`]: n });
  const [offer] = (await db.sync.exportPage(null, { access })).records;
  const { nodes } = await db.sync.revisionNodes(offer, null, { access });
  assert.ok(nodes.every(({ node }) => node.kind === 'snapshot'));
  for (const item of nodes) keyframes.set(item.hash, item);
  return { db, id, offer, nodes, held: nodes[target] };
};

const sendAll = async (db, offer, heads, items) => {
  const message = { ...offer, heads: [...heads].sort() };
  message.revision = await logicalRevision(message);
  const nodes = items.map((item) => keyframes.get(item) ?? item);
  nodes.sort(
    (a, b) => b.node.depth - a.node.depth || (a.hash < b.hash ? 1 : -1),
  );
  const revisionNodes = async () => ({ nodes, cursor: null, depth: null });
  await receiveNext(db, { message, revisionNodes });
};

test('a false depth hides no history below a held revision', async (t) => {
  for (const retention of ['full', 'bounded']) {
    // How far above the forged one's parent the new honest child stands
    for (const height of [1, 2, 4]) {
      for (const offset of [-1, 3, 400]) {
        const line = await lined(t, retention, 6);
        const { db, id, offer, nodes, held } = line;
        const { order } = await db.describeHistory(id);
        const { depth } = held.node;
        const forged = await cutKeyframe(
          offer,
          held.hash,
          depth + 1 + offset,
          1,
        );
        const seat = nodes[6 - height];
        const above = seat.node.depth + 1;
        const child = await cutKeyframe(offer, seat.hash, above, 2, null);
        // The peer sends the parent again, by way of what is held above it
        const path = nodes.slice(6 - height).map(({ hash }) => hash);
        const heads = [forged.hash, child.hash];
        await sendAll(db, offer, heads, [...heads, ...path]);
        const label = `${retention} ${height} ${offset}`;
        const now = await db.describeHistory(id);
        assert.equal(now.order.length, order.length + 2, label);
        for (const hash of order) assert.ok(now.order.includes(hash), label);
        await db.set(id, { all: 1 }, { parents: await db.heads(id) });
        await db.retain();
        const fresh = (await setup()).storage;
        t.after(() => fresh.close());
        await moveAll(db, fresh);
        const copy = await fresh.describeHistory(id);
        assert.equal(copy.order.length, order.length + 3, label);
        assert.equal(copy.incomplete, false, label);
      }
    }
  }
});

test('a false depth below a received cut leaves no gap', async (t) => {
  const { db: full, id, offer, nodes, held } = await lined(t, 'full', 6);
  const access = Permissions.local(rules);
  for (const offset of [2, 400]) {
    const db = (await setup()).storage;
    t.after(() => db.close());
    // This replica has the upper half alone
    const [top] = nodes;
    const cut = nodes[3].hash;
    const upper = nodes.slice(0, 3).concat({ ...nodes[3] });
    upper[3].cut = nodes[4].hash;
    const page = { nodes: upper, cursor: null, depth: null };
    await db.sync.importPage([offer], {
      access,
      revisionNodes: async () => page,
    });
    assert.equal((await db.describeHistory(id)).order.length, 4);
    const { depth } = held.node;
    const forged = await cutKeyframe(offer, held.hash, depth + offset, 1);
    const above = nodes[2].node.depth + 1;
    const child = await cutKeyframe(offer, nodes[2].hash, above, 2, null);
    const path = nodes.slice(2).map(({ hash }) => hash);
    const heads = [forged.hash, child.hash];
    await sendAll(db, offer, heads, [...heads, ...path]);
    const now = await db.describeHistory(id);
    assert.equal(now.incomplete, false);
    assert.deepEqual(now.missing, []);
    for (const hash of [top.hash, cut, ...heads]) {
      assert.ok(now.order.includes(hash));
    }
    const { order } = await full.describeHistory(id);
    for (const hash of order) assert.ok(now.order.includes(hash));
  }
});

test('each keyframe of a false depth has to declare its cut', async (t) => {
  const { db, id, offer, nodes, held } = await lined(t, 'full', 6);
  const before = await db.describeHistory(id);
  const { depth } = held.node;
  // One declares the parent cut, the other claims to follow it
  const declared = await cutKeyframe(offer, held.hash, depth + 5, 1);
  const other = await cutKeyframe(offer, held.hash, depth + 9, 2, null);
  const heads = [declared.hash, other.hash];
  const path = nodes.slice(6).map(({ hash }) => hash);
  const sent = sendAll(db, offer, heads, [...heads, ...path]);
  const message = 'Invalid revision order';
  await assert.rejects(sent, { code: 'EPROTOCOL', message });
  assert.deepEqual(await db.describeHistory(id), before);
});
