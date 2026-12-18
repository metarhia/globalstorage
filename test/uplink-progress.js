'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { setTimeout: sleep } = require('node:timers/promises');
const { open, Permissions, registerStorage, openFiles } = require('..');
const { useTemp } = require('./utils/temp.js');
const { Connection, createHost, ROUTES } = require('./utils/metacom.js');
const { SYNC_STORAGE } = require('../lib/sync.js');

const HOUR = 3600000;
const ABSENCE = 30 * 24 * HOUR;
const START = Date.UTC(2026, 0, 1);
const rules = [{ read: true, write: true, delete: true }];

// A hub serving attested replicas; each `attach` is one uplink to it
const hub = async (t, options = {}) => {
  const db = await open({ memory: true, ...options });
  const units = {};
  const permissions = new Permissions();
  const service = registerStorage(createHost(units), db, {
    permissions,
    methods: ROUTES,
  });
  t.after(async () => {
    service.close();
    await db.close();
  });
  const attach = async (local, replica) => {
    const socket = new Connection(units);
    socket.open();
    t.after(() => socket.close());
    const token = permissions.grant(rules, { replica });
    const access = Permissions.local(rules);
    const options = { token, peer: 'hub', mode: 'manual', access };
    await local.sync.attach(socket, options);
  };
  return { db, attach };
};

const replica = async (t, options = {}) => {
  const db = await open({ memory: true, ...options });
  const events = [];
  for (const name of ['stale', 'recovered']) {
    db.on(name, (event) => events.push({ name, ...event }));
  }
  t.after(() => db.close());
  return { db, events };
};

// A client acks the position it presents: the pull after a push brings the
// echo, and the next one acks it
const cycles = async (...replicas) => {
  for (let round = 0; round < 3; round++) {
    for (const db of replicas) await db.sync.sync();
  }
};

const nodes = async (db, id) => (await db.describeHistory(id)).order.length;

test('a replica away past absence recovers by the normal cycle', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: START });
  const doc = { strategy: 'versioned', sync: 'history' };
  const schema = { entities: { doc } };
  const server = await hub(t, { schema });
  const { db: phone, events } = await replica(t, { schema });
  await server.attach(phone, 'phone');
  const note = await phone.insert({ text: 'draft' });
  const page = await phone.insert({ title: 'base' }, { entity: 'doc' });
  await phone.sync.sync();
  assert.deepEqual(events, []);
  // Away: the phone edits both, the hub deletes both later
  t.mock.timers.setTime(START + HOUR);
  await phone.update(note, { text: 'stale edit' });
  await phone.update(page, { title: 'stale edit' });
  const added = await phone.insert({ text: 'unsent' });
  t.mock.timers.setTime(START + 2 * HOUR);
  await server.db.delete(note);
  await server.db.delete(page);
  t.mock.timers.setTime(START + ABSENCE + 3 * HOUR);
  await phone.sync.sync();
  const [stale, recovered] = events;
  assert.equal(events.length, 2);
  const remote = server.db.replica;
  assert.deepEqual(stale, {
    name: 'stale',
    replica: remote,
    since: START,
    reason: 'absence',
    unsent: true,
  });
  assert.deepEqual(recovered, {
    name: 'recovered',
    replica: remote,
    conflicts: [page],
  });
  // The later mutable deletion wins on both sides; the unsent insert lands
  assert.equal(await phone.get(note), null);
  assert.equal(await server.db.get(note), null);
  assert.deepEqual(await server.db.get(added), { text: 'unsent' });
  // A versioned deletion against a stale edit stays a conflict
  for (const db of [phone, server.db]) {
    const heads = await db.heads(page);
    assert.equal(heads.length, 2);
    const merged = await db.merge(page, heads[0], heads[1]);
    assert.equal(merged.reason, 'conflict');
  }
  // A later cycle within absence is not stale
  await phone.sync.sync();
  assert.equal(events.length, 2);
});

test('a pull cursor past the remote journal is stale', async (t) => {
  const server = await hub(t, { journalEntries: 2 });
  const { db: phone, events } = await replica(t);
  await server.attach(phone, 'phone');
  const first = await server.db.insert({ n: 0 });
  await phone.sync.sync();
  const before = Date.now();
  for (let n = 1; n < 6; n++) await server.db.update(first, { n });
  await phone.sync.sync();
  assert.deepEqual(
    events.map(({ name, reason, unsent }) => [name, reason, unsent]),
    [
      ['stale', 'horizon', false],
      ['recovered', undefined, undefined],
    ],
  );
  assert.ok(events[0].since <= before);
  assert.deepEqual(await phone.get(first), { n: 5 });
});

test('unsent edits are kept while the only uplink is absent', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: START });
  const log = { strategy: 'versioned', retention: 'state' };
  const schema = { entities: { log } };
  const server = await hub(t, { schema });
  const { db: phone } = await replica(t, { schema });
  await server.attach(phone, 'phone');
  const id = await phone.insert({ n: 0 }, { entity: 'log' });
  await phone.sync.sync();
  const [uplink] = phone.sync.replicas();
  assert.equal(uplink.kind, 'uplink');
  await phone.update(id, { n: 1 });
  await phone.update(id, { n: 2 });
  t.mock.timers.setTime(START + 2 * ABSENCE);
  assert.equal(phone.sync.replicas()[0].live, false);
  const swept = await phone.retain();
  assert.equal(swept.deferred, 1);
  assert.equal(await nodes(phone, id), 3);
  await phone.sync.sync();
  await phone.retain();
  assert.equal(await nodes(phone, id), 1);
  assert.deepEqual(await server.db.get(id), { n: 2 });
});

test('hub retention waits for live replicas, not absent ones', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: START });
  const doc = { strategy: 'versioned', sync: 'history', retention: 'state' };
  const schema = { entities: { doc } };
  const server = await hub(t, { schema });
  const [writer, live, away] = await Promise.all([
    replica(t, { schema }),
    replica(t, { schema }),
    replica(t, { schema }),
  ]);
  await server.attach(writer.db, 'writer');
  await server.attach(live.db, 'live');
  await server.attach(away.db, 'away');
  const id = await writer.db.insert(
    { title: 'base', body: 'base' },
    { entity: 'doc' },
  );
  const [base] = await writer.db.heads(id);
  await cycles(writer.db, live.db, away.db);
  assert.equal(server.db.sync.replicas().length, 3);
  // Both replicas edit the body offline while the writer edits the title
  await live.db.update(id, { body: 'live' });
  await away.db.update(id, { body: 'away' });
  t.mock.timers.setTime(START + HOUR);
  await writer.db.update(id, { title: 'one' });
  await cycles(writer.db);
  // Both lag behind the edit, so the hub keeps the base
  assert.equal((await server.db.retain()).deferred, 1);
  assert.ok((await server.db.describeHistory(id)).order.includes(base));
  t.mock.timers.setTime(START + 2 * HOUR);
  await live.db.sync.sync();
  // The live replica returns: the base is still at the hub, so the pull
  // reconciles both edits
  assert.equal((await live.db.heads(id)).length, 1);
  assert.deepEqual(await live.db.get(id), { title: 'one', body: 'live' });
  assert.deepEqual(live.events, []);
  // Long after, the hub compacts past the absent replica's base
  await cycles(live.db, writer.db);
  t.mock.timers.setTime(START + ABSENCE + 3 * HOUR);
  await writer.db.update(id, { title: 'two' });
  await cycles(writer.db, live.db);
  await server.db.retain();
  const kept = (await server.db.describeHistory(id)).order;
  assert.equal(kept.includes(base), false);
  await away.db.sync.sync();
  const heads = await away.db.heads(id);
  assert.equal(heads.length, 2);
  assert.equal((await away.db.merge(id, heads[0], heads[1])).reason, 'missing');
  assert.deepEqual(
    away.events.map(({ name, reason, conflicts }) => [name, reason, conflicts]),
    [
      ['stale', 'absence', undefined],
      ['recovered', undefined, [id]],
    ],
  );
});

test('a remote reset or a recovery pushes everything again', async (t) => {
  const units = {};
  const permissions = new Permissions();
  const serve = async () => {
    const db = await open({ memory: true });
    const service = registerStorage(createHost(units), db, {
      permissions,
      methods: ROUTES,
    });
    t.after(async () => {
      service.close();
      await db.close();
    });
    return { db, service };
  };
  const { db: phone } = await replica(t);
  const connect = async (options = {}) => {
    const socket = new Connection(units);
    socket.open();
    t.after(() => socket.close());
    const access = Permissions.local(rules);
    const verify = () => true;
    const token = permissions.grant(rules);
    const base = { token, peer: 'hub', mode: 'manual', access, verify };
    return phone.sync.attach(socket, { ...base, ...options });
  };
  const pushed = () => phone.sync.replicas()[0].seq;
  const first = await serve();
  await connect();
  await phone.insert({ n: 1 });
  await phone.sync.sync();
  assert.equal(pushed(), 1);
  await phone.sync.detach();
  first.service.close();
  await serve();
  await connect();
  assert.equal(pushed(), 0);
  await phone.sync.sync();
  assert.equal(pushed(), 1);
  await phone.sync.detach();
  await serve();
  const state = await connect({ allowReset: false });
  assert.equal(state.reason, 'reset');
  assert.equal(pushed(), 1);
  await phone.sync.recover({ approve: true });
  assert.equal(pushed(), 0);
});

test('a full table of clients never displaces the uplink', async (t) => {
  const log = { strategy: 'versioned', retention: 'state' };
  const schema = { entities: { log } };
  const server = await hub(t, { schema });
  const { db: phone } = await replica(t, { schema });
  await server.attach(phone, 'phone');
  const id = await phone.insert({ n: 0 }, { entity: 'log' });
  await phone.sync.sync();
  await phone.update(id, { n: 1 });
  await phone.update(id, { n: 2 });
  // 256 attested clients with 16 selections each, all holding everything
  const { progress, sequence } = phone[SYNC_STORAGE];
  const seq = sequence();
  for (let client = 0; client < 256; client++) {
    for (let selection = 0; selection < 16; selection++) {
      const key = `${client}-${selection}`.padStart(64, '0');
      await progress.ack(key, 'client', `client-${client}`, seq);
    }
  }
  const entries = phone.sync.replicas();
  assert.equal(entries.length, 4096);
  assert.equal(entries.filter(({ kind }) => kind === 'uplink').length, 1);
  assert.equal((await phone.retain()).deferred, 1);
  assert.equal(await nodes(phone, id), 3);
});

test('a damaged uplink entry keeps unsent edits unsettled', async (t) => {
  const log = { strategy: 'versioned', retention: 'state' };
  const schema = { entities: { log } };
  const server = await hub(t, { schema });
  const root = await useTemp(t);
  const first = await open({ path: root, schema });
  await server.attach(first, 'phone');
  const id = await first.insert({ n: 0 }, { entity: 'log' });
  await first.sync.sync();
  for (let n = 1; n <= 5; n++) await first.update(id, { n });
  const [uplink] = first.sync.replicas();
  await first.close();
  const files = await openFiles(root);
  await files.write('replicas', `${uplink.key}.json`, 'damaged');
  await files.close();
  const phone = await open({ path: root, schema });
  t.after(() => phone.close());
  const errors = [];
  phone.on('error', (error) => errors.push(error.code));
  await sleep(10);
  assert.deepEqual(errors, ['ECORRUPT']);
  const [kept] = phone.sync.replicas();
  assert.deepEqual([kept.key, kept.kind, kept.seq], [uplink.key, 'uplink', 0]);
  assert.equal((await phone.retain()).deferred, 1);
  assert.equal(await nodes(phone, id), 6);
});
