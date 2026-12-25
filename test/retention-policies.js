'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  open,
  Permissions,
  registerStorage,
  createMemoryFiles,
  generateKeys,
} = require('..');
const { retentionPlan } = require('../lib/retention.js');
const { nodeFolder } = require('./utils/layout.js');
const { useTemp } = require('./utils/temp.js');
const { SYNC_STORAGE } = require('../lib/sync.js');
const { Connection, createHost, ROUTES } = require('./utils/metacom.js');
const { exportAll } = require('./utils/pages.js');

const rules = [{ read: true, write: true, delete: true }];
const access = Permissions.local(rules);

// A linear history, children first: snapshots, or deltas between keyframes
const linear = (count, keyframes = null) => {
  const order = [];
  for (let depth = count - 1; depth >= 0; depth--) {
    const isSnapshot = keyframes === null || keyframes.includes(depth);
    order.push({
      hash: `n${depth}`,
      kind: isSnapshot || depth === 0 ? 'snapshot' : 'delta',
      parents: depth === 0 ? [] : [`n${depth - 1}`],
      depth,
      clock: null,
      time: depth * 10,
    });
  }
  return { order, missing: new Set(), cuts: new Set() };
};

const kept = (history, plan) =>
  history.order
    .map((node) => node.hash)
    .filter((hash) => !plan.remove.includes(hash));

test('policies plan what each keeps', () => {
  const snapshots = linear(10);
  const heads = ['n9'];
  const plan = (policy, bounds, now = 120) =>
    retentionPlan(snapshots, heads, { policy, bounds, now });
  assert.equal(plan('full'), null);
  assert.deepEqual(kept(snapshots, plan('state')), ['n9']);
  assert.deepEqual(kept(snapshots, plan('compact')), ['n9']);
  const count = plan('bounded', { count: 3 });
  assert.deepEqual(kept(snapshots, count), ['n9', 'n8', 'n7']);
  // Stored at depth * 10: within 100 ms of 120 are the nodes from depth 2
  const age = plan('bounded', { age: 100 });
  assert.equal(kept(snapshots, age).length, 8);
  const both = plan('bounded', { count: 5, age: 100 });
  assert.deepEqual(kept(snapshots, both), ['n9', 'n8', 'n7', 'n6', 'n5']);
  // An unknown store time is kept
  snapshots.order.find((node) => node.hash === 'n1').time = null;
  assert.ok(kept(snapshots, plan('bounded', { age: 100 })).includes('n1'));
  // A delta needs its chain down to the nearest keyframe
  const deltas = linear(10, [6]);
  const compact = retentionPlan(deltas, heads, { policy: 'compact' });
  assert.deepEqual(kept(deltas, compact), ['n9', 'n8', 'n7', 'n6']);
  const bounded = retentionPlan(deltas, heads, {
    policy: 'bounded',
    bounds: { count: 2 },
  });
  assert.deepEqual(kept(deltas, bounded), ['n9', 'n8', 'n7', 'n6']);
  // Counted back from each head, whatever depth another one claims
  const parted = linear(10);
  const far = { kind: 'snapshot', clock: null, time: 0 };
  parted.order.unshift({ ...far, hash: 'far', parents: ['cut'], depth: 1000 });
  parted.cuts.add('cut');
  const each = retentionPlan(parted, ['far', 'n9'], {
    policy: 'bounded',
    bounds: { count: 3 },
  });
  assert.deepEqual(kept(parted, each), ['far', 'n9', 'n8', 'n7']);
});

const policies = {
  draft: { strategy: 'versioned', sync: 'snapshot', retention: 'state' },
  page: { strategy: 'versioned', retention: 'state' },
  trail: { strategy: 'versioned', retention: 'compact' },
  log: {
    strategy: 'versioned',
    retention: 'bounded',
    bounds: { count: 3 },
  },
};

test('a settled record keeps what its policy says', async (t) => {
  const files = createMemoryFiles();
  const db = await open({ files, schema: { entities: policies } });
  t.after(() => db.close());
  const ids = {};
  for (const entity of Object.keys(policies)) {
    ids[entity] = await db.insert({ n: 0 }, { entity });
    for (let n = 1; n < 40; n++) await db.update(ids[entity], { n });
  }
  const sizes = {};
  for (const [entity, id] of Object.entries(ids)) {
    const history = await db.describeHistory(id);
    sizes[entity] = history.order.length;
    assert.deepEqual(await db.get(id), { n: 39 });
    assert.equal(history.incomplete, false);
  }
  assert.equal(sizes.draft, 1);
  assert.equal(sizes.page, 1);
  // A head keeps its delta chain down to the nearest keyframe
  assert.ok(sizes.trail >= 1 && sizes.trail <= 17, `${sizes.trail}`);
  assert.ok(sizes.log >= 3 && sizes.log <= 19, `${sizes.log}`);
  // Under `state` every node is a snapshot
  const [head] = await db.heads(ids.page);
  const text = await files.read(nodeFolder(ids.page), `${head}.json`);
  assert.equal(JSON.parse(text).node.kind, 'snapshot');
  assert.deepEqual(await db.retain(), {
    cursor: null,
    compacted: 0,
    removed: 0,
    deferred: 0,
  });
});

const move = async (from, to) => {
  const records = await exportAll(from, access);
  await to.sync.importPage(records, {
    access,
    revisionNodes: (offer, cursor, request) =>
      from.sync.revisionNodes(offer, cursor, { access, ...request }),
  });
};

// A client of `db` attested as `phone`: presenting a journal cursor acks it
const client = async (t, db) => {
  const units = {};
  const permissions = new Permissions();
  const service = registerStorage(createHost(units), db, {
    permissions,
    methods: ROUTES,
  });
  const socket = new Connection(units);
  socket.open();
  t.after(() => {
    socket.close();
    service.close();
  });
  await socket.load('globalstorage');
  const token = permissions.grant(rules, { replica: 'phone' });
  const api = socket.api.globalstorage;
  return (cursor) => api.exportPage({ token, cursor, selection: {} });
};

const position = (db) =>
  db.sync.exportPage(null, { access }).then((page) => page.cursor);

// The record changes after the ack are not settled until the client acks
// again or is forgotten
const lagging = async (t, db) => {
  const ack = await client(t, db);
  await ack(await position(db));
  const [entry] = db.sync.replicas();
  return entry.key;
};

const HOUR = 3600000;
const ABSENCE = 30 * 24 * HOUR;
const nodes = async (db, id) => (await db.describeHistory(id)).order.length;
const log = { strategy: 'versioned', retention: 'state' };

test('a lagging live client holds history until it acks', async (t) => {
  const db = await open({ memory: true, schema: { entities: { log } } });
  t.after(() => db.close());
  const id = await db.insert({ n: 0 }, { entity: 'log' });
  const ack = await client(t, db);
  await ack(await position(db));
  await db.update(id, { n: 1 });
  await db.update(id, { n: 2 });
  assert.equal(await nodes(db, id), 3);
  assert.deepEqual(await db.retain(), {
    cursor: null,
    compacted: 0,
    removed: 0,
    deferred: 1,
  });
  await ack(await position(db));
  const swept = await db.retain();
  assert.deepEqual(swept, {
    cursor: null,
    compacted: 1,
    removed: 2,
    deferred: 0,
  });
  assert.equal(await nodes(db, id), 1);
  assert.deepEqual(await db.get(id), { n: 2 });
});

test('an absent client holds nothing', async (t) => {
  const start = Date.UTC(2026, 0, 1);
  t.mock.timers.enable({ apis: ['Date'], now: start });
  const db = await open({ memory: true, schema: { entities: { log } } });
  t.after(() => db.close());
  const id = await db.insert({ n: 0 }, { entity: 'log' });
  const ack = await client(t, db);
  const first = await position(db);
  await ack(first);
  t.mock.timers.setTime(start + 2 * HOUR);
  await db.update(id, { n: 1 });
  assert.equal(await nodes(db, id), 2);
  // Acked recently, but at a position behind the sequence `absence` ago
  t.mock.timers.setTime(start + 2 * HOUR + ABSENCE + 1);
  await ack(first);
  assert.equal(db.sync.replicas()[0].live, false);
  await db.retain();
  assert.equal(await nodes(db, id), 1);
  // Acked at the current position, then silent for longer than `absence`
  await ack(await position(db));
  assert.equal(db.sync.replicas()[0].live, true);
  await db.update(id, { n: 2 });
  assert.equal(await nodes(db, id), 2);
  t.mock.timers.setTime(start + 2 * HOUR + 2 * ABSENCE + 2);
  assert.equal(db.sync.replicas()[0].live, false);
  await db.retain();
  assert.equal(await nodes(db, id), 1);
});

const SYNCS = ['history', 'snapshot'];
const RETENTIONS = [
  { retention: 'state' },
  { retention: 'compact' },
  { retention: 'bounded', bounds: { count: 1 } },
  { retention: 'full' },
];

test('heads, merge bases and deletions survive every policy', async (t) => {
  for (const sync of SYNCS) {
    for (const policy of RETENTIONS) {
      const entity = { strategy: 'versioned', sync, ...policy };
      const schema = { entities: { doc: entity } };
      const context = `${sync} ${policy.retention}`;
      const [a, b, c] = await Promise.all(
        [0, 1, 2].map(() => open({ memory: true, schema })),
      );
      t.after(() => Promise.all([a, b, c].map((db) => db.close())));
      const id = await a.insert({ title: 'base', n: 0 }, { entity: 'doc' });
      for (let n = 1; n < 20; n++) await a.update(id, { n });
      await move(a, b);
      await move(a, c);
      // Untracked storages settle at once: each compacts its own edit. A
      // lagging client of `b` keeps the base there until heads compete
      const phone = await lagging(t, b);
      await a.update(id, { title: 'left' });
      await c.update(id, { title: 'right' });
      await move(a, b);
      await move(c, b);
      const heads = await b.heads(id);
      assert.equal(heads.length, 2, context);
      await b.sync.forget(phone);
      await b.retain();
      await b.compact(id);
      assert.deepEqual(await b.heads(id), heads, context);
      const merged = await b.merge(id, heads[0], heads[1]);
      assert.equal(merged.reason, 'conflict', context);
      const removed = await a.insert({ title: 'gone' }, { entity: 'doc' });
      await a.update(removed, { title: 'going' });
      await a.delete(removed);
      await a.retain();
      await a.compact(removed);
      assert.equal(await a.get(removed), null, context);
      assert.equal((await a.metadata(removed)).deleted, true, context);
      assert.equal((await a.describeHistory(removed)).incomplete, false);
    }
  }
});

test('validation passes after retention', async (t) => {
  const schema = {
    entities: { doc: { strategy: 'versioned', retention: 'state' } },
  };
  const db = await open({ memory: true, schema });
  t.after(() => db.close());
  const id = await db.insert({ n: 0 }, { entity: 'doc' });
  for (let n = 1; n < 10; n++) await db.update(id, { n });
  assert.equal((await db.describeHistory(id)).order.length, 1);
  assert.equal((await db.validate()).valid, true);
});

test('encrypted history waits for keys and the sweep goes on', async (t) => {
  const { secretKey: unlockKey } = await generateKeys('data');
  const secret = { strategy: 'versioned', retention: 'state', encrypt: 'data' };
  const schema = { entities: { secret, log } };
  const db = await open({ memory: true, schema, unlockKey });
  t.after(() => db.close());
  await db.keys.loadOrCreate('data', 'data');
  const hidden = await db.insert({ n: 0 }, { entity: 'secret' });
  const plain = await db.insert({ n: 0 }, { entity: 'log' });
  const ack = await client(t, db);
  await ack(await position(db));
  await db.update(hidden, { n: 1 });
  await db.update(plain, { n: 1 });
  await ack(await position(db));
  await db.keys.lock();
  const locked = await db.retain();
  assert.deepEqual(locked, {
    cursor: null,
    compacted: 1,
    removed: 1,
    deferred: 1,
  });
  await db.keys.unlock(unlockKey);
  const unlocked = await db.retain();
  assert.deepEqual(unlocked, {
    cursor: null,
    compacted: 1,
    removed: 1,
    deferred: 0,
  });
  assert.equal(await nodes(db, hidden), 1);
});

test('retention does not restart a validated mutable import', async (t) => {
  const schema = { entities: { log } };
  const [a, b] = await Promise.all(
    [0, 1].map(() => open({ memory: true, schema })),
  );
  t.after(() => Promise.all([a.close(), b.close()]));
  const id = await b.insert({ n: 0 }, { entity: 'log' });
  const ack = await client(t, b);
  await ack(await position(b));
  await b.update(id, { n: 1 });
  await a.insert({ text: 'note' });
  const { records } = await a.sync.exportPage(null, { access });
  let calls = 0;
  const validate = async () => {
    calls++;
    if (calls === 1) {
      await ack(await position(b));
      assert.equal((await b.retain()).removed, 1);
    }
    return true;
  };
  const checked = Permissions.local(rules, { validate });
  await b.sync.importPage(records, { access: checked });
  assert.equal(calls, 1);
});

test('replicas with different policies converge', async (t) => {
  for (const sync of SYNCS) {
    const open$ = (retention) =>
      open({
        memory: true,
        schema: {
          entities: { doc: { strategy: 'versioned', sync, retention } },
        },
      });
    const [full, state] = await Promise.all([open$('full'), open$('state')]);
    t.after(() => Promise.all([full.close(), state.close()]));
    const id = await full.insert({ a: 0, b: 0 }, { entity: 'doc' });
    for (let n = 1; n < 10; n++) await full.update(id, { a: n });
    await move(full, state);
    for (let n = 1; n < 10; n++) await full.update(id, { a: n + 10 });
    await state.update(id, { b: 1 });
    await move(full, state);
    await move(state, full);
    for (const db of [full, state]) {
      const heads = await db.heads(id);
      if (heads.length > 1) await db.merge(id, heads[0], heads[1]);
    }
    await move(state, full);
    await move(full, state);
    assert.deepEqual(await full.get(id), { a: 19, b: 1 }, sync);
    assert.deepEqual(await state.get(id), { a: 19, b: 1 }, sync);
  }
});

test('a collection switched to state merges its existing deltas', async (t) => {
  for (const sync of SYNCS) {
    const root = await useTemp(t);
    const schema = (retention) => ({
      entities: { doc: { strategy: 'versioned', sync, retention } },
    });
    const before = await open({ path: root, schema: schema('full') });
    const id = await before.insert({ a: 0, b: 0 }, { entity: 'doc' });
    for (let n = 1; n < 10; n++) await before.update(id, { a: n });
    const peer = await open({ memory: true, schema: schema('full') });
    t.after(() => peer.close());
    await move(before, peer);
    await before.close();
    const after = await open({ path: root, schema: schema('state') });
    t.after(() => after.close());
    // A lagging client keeps the base, stored as deltas under `full`
    await lagging(t, after);
    await after.update(id, { b: 1 });
    await peer.update(id, { a: 100 });
    await move(peer, after);
    const heads = await after.heads(id);
    if (heads.length > 1) {
      const merged = await after.merge(id, heads[0], heads[1]);
      assert.ok(merged.hash, merged.reason);
    }
    assert.deepEqual(await after.get(id), { a: 100, b: 1 }, sync);
  }
});

test('a corrupt record does not stop the retention sweep', async (t) => {
  const files = createMemoryFiles();
  const db = await open({ files, schema: { entities: { log } } });
  t.after(() => db.close());
  const errors = [];
  db.on('error', (error) => errors.push(error));
  const ack = await client(t, db);
  await ack(await position(db));
  const ids = [];
  for (let i = 0; i < 4; i++) {
    const id = await db.insert({ n: 0 }, { entity: 'log' });
    for (let n = 1; n < 4; n++) await db.update(id, { n });
    ids.push(id);
  }
  await ack(await position(db));
  const [damaged] = ids;
  const { order, heads } = await db.describeHistory(damaged);
  const inner = order.find((hash) => !heads.includes(hash));
  await files.write(nodeFolder(damaged), `${inner}.json`, '{"node":');
  const total = { compacted: 0, deferred: 0, pages: 0 };
  let cursor = null;
  do {
    const page = await db.retain({ cursor, limit: 2 });
    total.compacted += page.compacted;
    total.deferred += page.deferred;
    total.pages++;
    cursor = page.cursor;
  } while (cursor !== null);
  assert.ok(total.pages > 1);
  assert.equal(total.compacted, 3);
  assert.equal(total.deferred, 1);
  assert.deepEqual(
    errors.map((error) => [error.code, error.id]),
    [['ECORRUPT', damaged]],
  );
  for (const id of ids.slice(1)) assert.equal(await nodes(db, id), 1);
});

// Node files of a record, without its boundaries and counter
const nodeFiles = async (files, id) => {
  const names = await files.list(nodeFolder(id));
  const hashes = names.map((name) => name.slice(0, -'.json'.length));
  return hashes.filter((hash) => /^[0-9a-f]{64}$/.test(hash)).sort();
};

test('a retention cut short leaves no unreachable node', async (t) => {
  for (const sweep of ['retain', 'compact']) {
    const memory = createMemoryFiles();
    const cut = { armed: false, left: 0 };
    const remove = async (folder, name) => {
      if (cut.armed && folder.startsWith('revisions/') && cut.left-- === 0) {
        throw new Error('Injected removal failure');
      }
      return memory.remove(folder, name);
    };
    const files = { ...memory, remove };
    const db = await open({ files, schema: { entities: { log } } });
    t.after(() => db.close());
    const ack = await client(t, db);
    await ack(await position(db));
    const id = await db.insert({ n: 0 }, { entity: 'log' });
    for (let n = 1; n < 10; n++) await db.update(id, { n });
    await ack(await position(db));
    Object.assign(cut, { armed: true, left: 3 });
    const run = () => (sweep === 'retain' ? db.retain() : db.compact(id));
    await assert.rejects(run());
    cut.armed = false;
    await run();
    const { order } = await db.describeHistory(id);
    assert.deepEqual(await nodeFiles(memory, id), [...order].sort(), sweep);
    assert.deepEqual(await db.get(id), { n: 9 });
  }
});

test('a hot record stalls no other import', async (t) => {
  const { recordSlot } = require('../lib/records.js');
  const doc = { strategy: 'versioned', sync: 'history' };
  const schema = { entities: { doc, log } };
  const [a, b] = await Promise.all(
    [0, 1].map(() => open({ memory: true, schema })),
  );
  t.after(() => Promise.all([a.close(), b.close()]));
  const id = await a.insert({ n: 0 }, { entity: 'doc' });
  for (let n = 1; n < 5; n++) await a.update(id, { n });
  // A hot record whose slot shares the first digits with the imported one
  const group = recordSlot(id).slice(0, 3);
  let hot = '';
  for (let i = 0; !hot; i++) {
    if (recordSlot(`hot-${i}`).startsWith(group)) hot = `hot-${i}`;
  }
  await b.insert({ n: 0 }, { id: hot, entity: 'log' });
  let edits = 0;
  const records = await exportAll(a, access);
  await b.sync.importPage(records, {
    access,
    revisionNodes: async (offer, cursor, request) => {
      await b.update(hot, { n: ++edits });
      return a.sync.revisionNodes(offer, cursor, { access, ...request });
    },
  });
  assert.deepEqual(await b.get(id), { n: 4 });
  assert.ok(edits > 0);
});

const cutsOf = (db, id) => db[SYNC_STORAGE].records.boundaries(id);

test('an import restarts when retention removes its node', async (t) => {
  const open$ = (retention) =>
    open({
      memory: true,
      schema: {
        entities: {
          doc: { strategy: 'versioned', sync: 'history', retention },
        },
      },
    });
  const [x, y, z, w] = await Promise.all(
    ['compact', 'state', 'full', 'full'].map(open$),
  );
  t.after(() => Promise.all([x, y, z, w].map((db) => db.close())));
  const id = await z.insert({ n: 0 }, { entity: 'doc' });
  for (let n = 1; n < 5; n++) await z.update(id, { n });
  // A lagging client keeps the whole history of `x` and adds no cut
  const phone = await lagging(t, x);
  await move(z, x);
  await move(z, y);
  // `x` has cut the shared base from the edit of `y` and still holds it, as
  // after a compaction that stopped before its removals: removing the base
  // leaves the cuts as they are, and only the removal count tells the import
  const [base] = await z.heads(id);
  await y.update(id, { side: 'y' });
  await move(y, x);
  await x[SYNC_STORAGE].records.saveBoundaries(id, [base]);
  // `z` branches from that base by one page of nodes. Retention removes the
  // base after the first page, before the page answering the second request
  // arrives
  for (let n = 0; n < 64; n++) await z.update(id, { side: n });
  let calls = 0;
  const records = await exportAll(z, access);
  await x.sync.importPage(records, {
    access,
    revisionNodes: async (offer, cursor, request) => {
      if (calls++ === 1) {
        const before = await cutsOf(x, id);
        await x.sync.forget(phone);
        assert.ok((await x.retain()).removed > 0);
        assert.deepEqual(await cutsOf(x, id), before);
      }
      return z.sync.revisionNodes(offer, cursor, { access, ...request });
    },
  });
  assert.ok(calls > 2);
  assert.equal((await x.heads(id)).length, 2);
  assert.equal((await x.describeHistory(id)).incomplete, false);
  await move(x, w);
  assert.deepEqual(await w.heads(id), await x.heads(id));
});

test('boundaries stay as few as the cuts kept nodes reference', async (t) => {
  const files = createMemoryFiles();
  const db = await open({ files, schema: { entities: { log } } });
  t.after(() => db.close());
  const id = await db.insert({ n: 0 }, { entity: 'log' });
  const cuts = async () => {
    const text = await files.read(nodeFolder(id), 'boundaries.json');
    return text === undefined ? 0 : JSON.parse(text).parents.length;
  };
  const counts = [];
  for (let n = 1; n <= 1000; n++) {
    await db.update(id, { n });
    if (n % 250 === 0) counts.push(await cuts());
  }
  assert.ok(counts[0] <= 1, `${counts}`);
  assert.deepEqual(counts, Array(4).fill(counts[0]));
  assert.equal(await nodes(db, id), 1);
});

// Memory files whose node removals fail after `left` more once armed
const cuttable = () => {
  const memory = createMemoryFiles();
  const cut = { armed: false, left: 0 };
  const remove = async (folder, name) => {
    if (cut.armed && folder.startsWith('revisions/') && cut.left-- === 0) {
      throw new Error('Injected removal failure');
    }
    return memory.remove(folder, name);
  };
  return { memory, cut, files: { ...memory, remove } };
};

test('a revision left below a cut is not a known revision', async (t) => {
  const { memory, cut, files } = cuttable();
  const trail = { strategy: 'versioned', retention: 'compact' };
  const db = await open({ files, schema: { entities: { trail } } });
  t.after(() => db.close());
  const ack = await client(t, db);
  await ack(await position(db));
  const id = await db.insert({ n: 0 }, { entity: 'trail' });
  for (let n = 1; n <= 40; n++) await db.update(id, { n });
  await ack(await position(db));
  Object.assign(cut, { armed: true, left: 3 });
  await assert.rejects(db.retain());
  cut.armed = false;
  const { order } = await db.describeHistory(id);
  const left = (await nodeFiles(memory, id)).filter((h) => !order.includes(h));
  assert.ok(left.length > 0);
  for (const hash of left) {
    await assert.rejects(db.compact(id, [hash]), { code: 'ENOTFOUND' });
  }
  await db.compact(id);
  assert.deepEqual(await nodeFiles(memory, id), [...order].sort());
});

test('an age bound with the clock set back keeps no leftover', async (t) => {
  const start = Date.UTC(2026, 0, 1);
  t.mock.timers.enable({ apis: ['Date'], now: start });
  const { memory, cut, files } = cuttable();
  const recent = {
    strategy: 'versioned',
    retention: 'bounded',
    bounds: { age: HOUR },
  };
  const db = await open({ files, schema: { entities: { recent } } });
  t.after(() => db.close());
  const errors = [];
  db.on('error', (error) => errors.push(error));
  const ack = await client(t, db);
  await ack(await position(db));
  const id = await db.insert({ n: 0 }, { entity: 'recent' });
  for (let n = 1; n <= 10; n++) await db.update(id, { n });
  t.mock.timers.setTime(start + 2 * HOUR);
  await ack(await position(db));
  Object.assign(cut, { armed: true, left: 3 });
  await assert.rejects(db.retain());
  cut.armed = false;
  t.mock.timers.setTime(start);
  await db.retain();
  await db.update(id, { n: 11 });
  assert.deepEqual(errors, []);
  const { order } = await db.describeHistory(id);
  assert.deepEqual(await nodeFiles(memory, id), [...order].sort());
});

test('a retention failure after a commit names its record', async (t) => {
  const files = createMemoryFiles();
  const db = await open({ files, schema: { entities: { log } } });
  t.after(() => db.close());
  const errors = [];
  db.on('error', (error) => errors.push(error));
  const ack = await client(t, db);
  await ack(await position(db));
  const id = await db.insert({ n: 0 }, { entity: 'log' });
  for (let n = 1; n < 4; n++) await db.update(id, { n });
  const { order, heads } = await db.describeHistory(id);
  const inner = order.find((hash) => !heads.includes(hash));
  await files.write(nodeFolder(id), `${inner}.json`, '{"node":');
  await db.sync.forget(db.sync.replicas()[0].key);
  await db.update(id, { n: 4 });
  assert.deepEqual(
    errors.map((error) => [error.code, error.id]),
    [['ECORRUPT', id]],
  );
  assert.deepEqual(await db.get(id), { n: 4 });
});

test('a missing node keeps the cuts until it returns', async (t) => {
  const files = createMemoryFiles();
  const trail = { strategy: 'versioned', retention: 'compact' };
  const schema = { entities: { trail } };
  const db = await open({ files, schema });
  const peer = await open({ memory: true, schema });
  t.after(() => Promise.all([db.close(), peer.close()]));
  const id = await db.insert({ n: 0 }, { entity: 'trail' });
  for (let n = 1; n <= 40; n++) await db.update(id, { n });
  const text = await files.read(nodeFolder(id), 'boundaries.json');
  const cuts = JSON.parse(text).parents;
  assert.ok(cuts.length > 0);
  // A delta between the head and its keyframe goes missing for a while
  const { order, heads } = await db.describeHistory(id);
  const gone = order.find((hash) => !heads.includes(hash));
  const node = await files.read(nodeFolder(id), `${gone}.json`);
  await files.remove(nodeFolder(id), `${gone}.json`);
  await db.retain();
  const kept = await files.read(nodeFolder(id), 'boundaries.json');
  assert.deepEqual(JSON.parse(kept).parents, cuts);
  await files.write(nodeFolder(id), `${gone}.json`, node);
  assert.equal((await db.describeHistory(id)).incomplete, false);
  await move(db, peer);
  assert.deepEqual(await peer.get(id), { n: 40 });
});

test('a full replica completes what a compacted one sent', async (t) => {
  const open$ = (retention) => {
    const doc = { strategy: 'versioned', sync: 'history', retention };
    return open({ memory: true, schema: { entities: { doc } } });
  };
  const [node, full, compacted] = await Promise.all(
    ['full', 'full', 'state'].map(open$),
  );
  t.after(() => Promise.all([node, full, compacted].map((db) => db.close())));
  const id = await full.insert({ n: 0 }, { entity: 'doc' });
  for (let n = 1; n < 4; n++) await full.update(id, { n });
  await move(full, node);
  for (let n = 4; n < 7; n++) await full.update(id, { n });
  await move(full, compacted);
  await compacted.update(id, { n: 7 });
  await compacted.compact(id);
  assert.equal(await nodes(compacted, id), 1);
  await move(compacted, node);
  await move(full, node);
  assert.deepEqual(await node.heads(id), await compacted.heads(id));
  assert.equal(await nodes(node, id), 8);
  assert.equal((await node.describeHistory(id)).incomplete, false);
});

test('a full replica takes a compacted head beside an old one', async (t) => {
  const open$ = (retention) => {
    const doc = { strategy: 'versioned', sync: 'history', retention };
    return open({ memory: true, schema: { entities: { doc } } });
  };
  const [node, full, compacted] = await Promise.all(
    ['full', 'full', 'state'].map(open$),
  );
  t.after(() => Promise.all([node, full, compacted].map((db) => db.close())));
  const id = await full.insert({ n: 0 }, { entity: 'doc' });
  for (let n = 1; n < 4; n++) await full.update(id, { n });
  await move(full, node);
  for (let n = 4; n < 7; n++) await full.update(id, { n });
  await move(full, compacted);
  await compacted.update(id, { n: 7 });
  await compacted.compact(id);
  await move(compacted, node);
  assert.equal((await node.heads(id)).length, 2);
  await move(node, full);
  assert.deepEqual(await full.heads(id), await compacted.heads(id));
  assert.deepEqual(await full.get(id), { n: 7 });
  assert.equal(await nodes(full, id), 8);
  assert.equal((await full.describeHistory(id)).incomplete, false);
});

test('a cut that only the sender has refuses no heads', async (t) => {
  const open$ = (retention) => {
    const doc = { strategy: 'versioned', sync: 'history', retention };
    return open({ memory: true, schema: { entities: { doc } } });
  };
  const [full, compacted, late] = await Promise.all(
    ['full', 'state', 'full'].map(open$),
  );
  t.after(() => Promise.all([full, compacted, late].map((db) => db.close())));
  const id = await full.insert({ n: 0 }, { entity: 'doc' });
  await move(full, late);
  for (let n = 1; n < 4; n++) await full.update(id, { n });
  await move(full, compacted);
  await compacted.update(id, { n: 4 });
  await compacted.compact(id);
  // Both edit the third revision, and each has the edit of the other: the
  // full replica above the whole history, the compacted one above a cut
  await full.update(id, { n: 5 });
  await move(compacted, full);
  await move(full, compacted);
  // It merges them, and an old head comes back beside the merge
  const heads = await compacted.heads(id);
  assert.equal(heads.length, 2);
  await compacted.update(id, { n: 6 }, { parents: heads });
  await move(late, compacted);
  assert.equal((await compacted.heads(id)).length, 2);
  await move(compacted, full);
  assert.deepEqual(await full.get(id), { n: 6 });
  assert.equal((await full.heads(id)).length, 1);
  assert.equal((await full.describeHistory(id)).order.length, 7);
});

test('merges with a late branch leave a bounded history bounded', async (t) => {
  const doc = {
    strategy: 'versioned',
    sync: 'history',
    retention: 'bounded',
    bounds: { count: 20 },
  };
  const db = await open({ memory: true, schema: { entities: { doc } } });
  t.after(() => db.close());
  const id = await db.insert({ a: 0, b: 0 }, { entity: 'doc' });
  let n = 0;
  let line = await db.heads(id);
  for (let round = 0; round < 10; round++) {
    for (let i = 0; i < 10; i++) {
      await db.update(id, { a: ++n });
      line = line.concat(await db.heads(id));
    }
    // A device that lags edits an old revision, then the two are merged
    if (line.length > 15) {
      await db.update(id, { b: ++n }, { parents: [line.at(-15)] });
      await db.update(id, { a: ++n }, { parents: await db.heads(id) });
      line = line.concat(await db.heads(id));
    }
    await db.retain();
    const count = await nodes(db, id);
    assert.ok(count <= 30, `round ${round}: ${count}`);
  }
});

test('a change on a merge lets the history below go', async (t) => {
  for (const [retention, most] of [
    ['bounded', 14],
    ['compact', 6],
  ]) {
    const bounds = retention === 'bounded' ? { count: 6 } : undefined;
    const doc = { strategy: 'versioned', sync: 'history', retention, bounds };
    const db = await open({ memory: true, schema: { entities: { doc } } });
    t.after(() => db.close());
    const id = await db.insert({ a: 0, b: 0 }, { entity: 'doc' });
    for (let round = 1; round <= 12; round++) {
      await db.update(id, { a: round });
      const { order } = await db.describeHistory(id);
      // Another device edits the oldest revision that is kept
      await db.update(id, { b: round }, { parents: [order[0]] });
      const parents = await db.heads(id);
      await db.set(id, { a: round, b: round }, { parents });
      await db.retain();
      const count = await nodes(db, id);
      assert.ok(count <= most, `${retention} ${round}: ${count}`);
    }
  }
});
