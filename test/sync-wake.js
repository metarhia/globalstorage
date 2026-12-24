'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { setTimeout: sleep } = require('node:timers/promises');
const { setImmediate: tick } = require('node:timers/promises');
const { open, Permissions, registerStorage } = require('..');
const { Connection, createHost, ROUTES, until } = require('./utils/metacom.js');

const rules = [{ scope: 'room', read: true, write: true, delete: true }];

// A server whose one client holds a grant with `filter`
const serveFiltered = async (t, filter) => {
  const local = await open({ memory: true });
  const remote = await open({ memory: true });
  const units = {};
  const permissions = new Permissions();
  const service = registerStorage(createHost(units), remote, {
    permissions,
    methods: ROUTES,
  });
  t.after(async () => {
    await local.close();
    service.close();
    await remote.close();
  });
  const token = permissions.grant(rules, { filter });
  const socket = new Connection(units);
  socket.open();
  await local.sync.attach(socket, {
    token,
    peer: 'test-node',
    mode: 'manual',
    access: Permissions.local(rules),
  });
  return { remote, socket };
};

test(
  'a filter check made stale by a commit still wakes',
  { timeout: 10000 },
  async (t) => {
    const records = { shared: null, hidden: null };
    const entered = Promise.withResolvers();
    const gate = Promise.withResolvers();
    let holding = false;
    // The client reads every record but `hidden`; the check of `shared`
    // holds until released
    const filter = async (meta) => {
      if (meta.id === records.hidden) return false;
      if (holding && meta.id === records.shared) {
        holding = false;
        entered.resolve();
        await gate.promise;
      }
      return true;
    };
    const { remote, socket } = await serveFiltered(t, filter);
    records.shared = await remote.insert({ n: 0 }, { scope: 'room' });
    records.hidden = await remote.insert({ n: 0 }, { scope: 'room' });
    const woken = Promise.withResolvers();
    socket.api.globalstorage.on('change', woken.resolve);
    holding = true;
    await remote.update(records.shared, { n: 1 });
    await entered.promise;
    // A commit the client may not read lands during the check
    await remote.update(records.hidden, { n: 1 });
    gate.resolve();
    assert.deepEqual(await woken.promise, {});
  },
);

test(
  'stale checks follow commits, not a busy loop',
  {
    timeout: 10000,
  },
  async (t) => {
    const records = { shared: null, hidden: null };
    const entered = Promise.withResolvers();
    const gate = Promise.withResolvers();
    let holding = false;
    let checks = 0;
    // Slower than the gap between commits, so every recheck is stale while
    // the writes go on
    const filter = async (meta) => {
      if (meta.id === records.hidden) return false;
      if (meta.id !== records.shared) return true;
      checks++;
      if (holding) {
        holding = false;
        entered.resolve();
        await gate.promise;
      }
      await sleep(5);
      return true;
    };
    const { remote, socket } = await serveFiltered(t, filter);
    records.shared = await remote.insert({ n: 0 }, { scope: 'room' });
    records.hidden = await remote.insert({ n: 0 }, { scope: 'room' });
    const woken = Promise.withResolvers();
    holding = true;
    await remote.update(records.shared, { n: 1 });
    await entered.promise;
    socket.api.globalstorage.on('change', woken.resolve);
    checks = 0;
    const commits = 20;
    await remote.update(records.hidden, { n: 1 });
    gate.resolve();
    for (let n = 2; n <= commits; n++) {
      await sleep(2);
      await remote.update(records.hidden, { n });
    }
    assert.deepEqual(await woken.promise, {});
    // One check per commit at most, and the one after the last commit
    assert.ok(checks <= commits + 1, `${checks} checks`);
  },
);

test(
  'a client keeps at most 1024 stale checks, the newest',
  { timeout: 30000 },
  async (t) => {
    const count = 1030;
    const batch = new Set();
    const held = Promise.withResolvers();
    const passing = Promise.withResolvers();
    const first = Promise.withResolvers();
    const rechecked = new Set();
    let phase = 'hold';
    // Every first check of the batch holds until all of it is committed;
    // the rechecks then deny, and the first one holds the pass while the
    // stale ids are added
    const filter = async (meta) => {
      if (!batch.has(meta.id)) return false;
      if (phase === 'hold') {
        await held.promise;
        return true;
      }
      rechecked.add(meta.id);
      if (rechecked.size === 1) {
        first.resolve();
        await passing.promise;
      }
      return false;
    };
    const { remote } = await serveFiltered(t, filter);
    const ids = [];
    for (let i = 0; i < count; i++) {
      const id = `room-record-${String(i).padStart(4, '0')}`;
      batch.add(id);
      ids.push(id);
      await remote.insert({ i }, { scope: 'room', id });
    }
    await remote.insert({ last: true }, { scope: 'room' });
    phase = 'count';
    held.resolve();
    await first.promise;
    // Every stale id is added while the first recheck holds its pass
    await sleep(200);
    passing.resolve();
    let size = -1;
    while (size !== rechecked.size) {
      size = rechecked.size;
      await sleep(100);
    }
    // The pass that held, and the newest 1024 ids
    assert.ok(rechecked.size <= 1025, `${rechecked.size} rechecked`);
    assert.ok(rechecked.has(ids.at(-1)));
  },
);

test(
  'a check that never ends holds back no later wake',
  { timeout: 10000 },
  async (t) => {
    const records = { stuck: null, free: null, hidden: null };
    const gate = Promise.withResolvers();
    const late = Promise.withResolvers();
    const asked = [];
    let isArmed = false;
    // The first checks of both records wait for the gate, the second check of
    // `stuck` for ever
    const filter = async (meta) => {
      if (!isArmed) return true;
      if (meta.id === records.hidden) return false;
      asked.push(meta.id);
      const times = asked.filter((id) => id === meta.id).length;
      if (times === 1) await gate.promise;
      else if (meta.id === records.stuck) await late.promise;
      return true;
    };
    const { remote, socket } = await serveFiltered(t, filter);
    const woken = [];
    socket.api.globalstorage.on('change', () => void woken.push(1));
    for (const name of Object.keys(records)) {
      woken.length = 0;
      records[name] = await remote.insert({ n: 0 }, { scope: 'room' });
      await until(() => woken.length > 0);
    }
    woken.length = 0;
    isArmed = true;
    await remote.update(records.stuck, { n: 1 });
    await until(() => asked.length === 1);
    await remote.update(records.free, { n: 1 });
    await until(() => asked.length === 2);
    // A commit the client may not read makes both checks stale
    await remote.update(records.hidden, { n: 1 });
    t.mock.timers.enable({ apis: ['setTimeout'] });
    gate.resolve();
    await until(() => asked.length === 3);
    assert.equal(asked[2], records.stuck);
    assert.equal(woken.length, 0);
    t.mock.timers.tick(30000);
    t.mock.timers.reset();
    await until(() => woken.length === 1);
    assert.equal(asked[3], records.free);
    // A late answer is still told
    late.resolve();
    await until(() => woken.length === 2);
  },
);

test(
  'a request during a check that never ends is not lost',
  { timeout: 10000 },
  async (t) => {
    const records = { shared: null, hidden: null };
    const gates = [];
    let isArmed = false;
    let asked = 0;
    // The first three checks of the record wait, each for its own gate
    const filter = async (meta) => {
      if (!isArmed) return true;
      if (meta.id === records.hidden) return false;
      const gate = gates[asked++];
      if (gate) await gate.promise;
      return true;
    };
    const { remote, socket } = await serveFiltered(t, filter);
    const woken = [];
    socket.api.globalstorage.on('change', () => void woken.push(1));
    for (const name of Object.keys(records)) {
      woken.length = 0;
      records[name] = await remote.insert({ n: 0 }, { scope: 'room' });
      await until(() => woken.length > 0);
    }
    woken.length = 0;
    for (let i = 0; i < 3; i++) gates.push(Promise.withResolvers());
    isArmed = true;
    const change = (n) => remote.update(records.shared, { n });
    const hide = (n) => remote.update(records.hidden, { n });
    await change(1);
    await until(() => asked === 1);
    await hide(1);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    // Stale: the second check starts and never ends
    gates[0].resolve();
    await until(() => asked === 2);
    // A newer change is checked beside it and becomes stale as well
    await change(2);
    await until(() => asked === 3);
    await hide(2);
    gates[2].resolve();
    for (let i = 0; i < 20; i++) await tick();
    assert.equal(woken.length, 0);
    assert.equal(asked, 3);
    t.mock.timers.tick(30000);
    t.mock.timers.reset();
    await until(() => woken.length === 1);
    assert.equal(asked, 4);
  },
);
