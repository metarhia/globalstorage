'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { setTimeout: sleep } = require('node:timers/promises');
const { open, Permissions, registerStorage } = require('..');
const { Connection, createHost, ROUTES } = require('./utils/metacom.js');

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
