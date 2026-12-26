'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { setTimeout: sleep } = require('node:timers/promises');

const { open, Permissions, registerStorage, generateKeys } = require('..');
const { createMemoryFiles } = require('..');
const { Connection, createHost, ROUTES, until } = require('./utils/metacom.js');
const { sessionDigest } = require('../lib/editing.js');

const METHODS = { ...ROUTES, editing: 'public' };
const ALL = [{ read: true, write: true, delete: true }];
const EACCESS = { code: 403, message: 'Access denied' };
const LOCKED = { code: 423, message: 'Storage is locked' };

const schema = {
  entities: {
    Page: { strategy: 'versioned' },
    Doc: { strategy: 'versioned', sync: 'snapshot' },
    Kept: { strategy: 'versioned', conflicts: 'keep-both' },
    Custom: { strategy: 'versioned', conflicts: { custom: 'longest' } },
    Draft: { strategy: 'versioned', sync: 'local' },
    Card: { fields: { title: 'string', owner: 'string' } },
    Vault: { fields: { title: 'string' }, encrypt: 'data' },
  },
};

const byLength = (a, b) => b.length - a.length || a.localeCompare(b);

// Deterministic: each changed field, and the longer title of the two
const longest = ({ heads, base }) => {
  const value = { ...base.value };
  for (const head of heads) {
    for (const [key, field] of Object.entries(head.value)) {
      if (field !== base.value[key]) value[key] = field;
    }
  }
  value.title = heads.map((head) => head.value.title).toSorted(byLength)[0];
  return { value };
};

const openStorage = async (t, options = {}) => {
  const resolvers = { longest };
  const db = await open({ memory: true, schema, resolvers, ...options });
  t.after(() => db.close());
  return db;
};

// A hub with the editing route; `attach` opens one uplink per replica
const hub = async (t, options = {}) => {
  const db = await openStorage(t, options.storage);
  const units = {};
  const permissions = new Permissions();
  const methods = options.methods ?? METHODS;
  const service = registerStorage(createHost(units), db, {
    permissions,
    methods,
  });
  t.after(() => service.close());
  const connect = (rules, grant) => {
    const socket = new Connection(units);
    socket.open();
    t.after(() => socket.close());
    const token = permissions.grant(rules, grant);
    return { socket, token };
  };
  const attach = async (local, replica, rules = ALL, grant = {}) => {
    // The label is no storage id, so the clocks are taken on trust
    const options = { replica, trustClocks: true, ...grant };
    const { socket, token } = connect(rules, options);
    const access = Permissions.local(ALL);
    const settings = { token, peer: 'hub', mode: 'manual', access };
    if (grant.cipher) settings.key = grant.cipher;
    await local.sync.attach(socket, settings);
    return socket;
  };
  // A direct call of the editing route through a grant of its own
  const caller = async (replica, rules = ALL) => {
    const { socket, token } = connect(rules, { replica });
    await socket.load('globalstorage');
    return (request) => {
      const envelope = request;
      return socket.api.globalstorage.editing({ token, envelope });
    };
  };
  return { db, attach, caller, units };
};

// An acknowledgement takes a few round trips through the hub: waits for
// it until a deadline on the monotonic clock, which tests that mock Date
// leave alone
const acknowledged = async (session, ms = 5000) => {
  const deadline = performance.now() + ms;
  while (session.remote !== 'acknowledged') {
    if (performance.now() > deadline) {
      assert.fail(`Session is ${session.remote}, not acknowledged`);
    }
    await sleep(2);
  }
};

const register = (id, entity, options = {}) => ({
  op: 'register',
  session: crypto.randomUUID(),
  id,
  entity,
  scope: 'default',
  base: options.base ?? null,
  duration: 60000,
  reserve: options.reserve ?? false,
});

test('registrations reach the uplink, and local ones never do', async (t) => {
  const server = await hub(t);
  const phone = await openStorage(t);
  const id = await phone.insert({ title: 'a' }, { entity: 'Page' });
  const draft = await phone.insert({ title: 'a' }, { entity: 'Draft' });
  // Offline: registered here, pending for the uplink
  const offline = await phone.edit(id);
  assert.equal(offline.remote, 'pending');
  const socket = await server.attach(phone, 'phone');
  await acknowledged(offline);
  const online = await phone.edit(id, { reserve: true });
  await acknowledged(online);
  const local = await phone.edit(draft);
  assert.equal(local.remote, 'local');
  const registered = server.db.editing(id).map((item) => item.session);
  const expected = [offline.session, online.session].map(sessionDigest);
  assert.deepEqual(registered.toSorted(), expected.toSorted());
  for (const item of server.db.editing(id)) {
    assert.deepEqual([item.replica, item.origin], ['phone', 'remote']);
  }
  assert.deepEqual(server.db.editing(draft), []);
  const sent = socket.calls.filter(
    (call) => call.method === 'globalstorage/editing',
  );
  assert.equal(
    sent.some((call) => JSON.stringify(call.args).includes(draft)),
    false,
  );
  // A release reaches the uplink; a renewal after the uplink lost the
  // session registers it again
  await online.release();
  await until(() => server.db.editing(id).length === 1);
  await offline.renew({ duration: 120000 });
  await acknowledged(offline);
});

test('without the route a registration stays pending', async (t) => {
  const methods = { ...ROUTES };
  const server = await hub(t, { methods });
  const phone = await openStorage(t);
  const id = await phone.insert({ title: 'a' }, { entity: 'Page' });
  await server.attach(phone, 'phone');
  const session = await phone.edit(id);
  assert.equal(session.remote, 'pending');
  await phone.update(id, { title: 'b' }, { edit: session.session });
  assert.deepEqual(await phone.get(id), { title: 'b' });
});

test('other replicas hear of registrations they may read', async (t) => {
  const server = await hub(t);
  const phone = await openStorage(t);
  const laptop = await openStorage(t);
  const id = await phone.insert({ title: 'a' }, { entity: 'Page' });
  await server.attach(phone, 'phone');
  await phone.sync.sync();
  await server.attach(laptop, 'laptop');
  await laptop.sync.sync();
  const events = [];
  laptop.on('editing', (event) => events.push(event));
  const watching = await laptop.edit(id);
  await acknowledged(watching);
  const reservation = await phone.edit(id, { reserve: true });
  await until(() => reservation.others.length > 0);
  assert.deepEqual(
    reservation.others.map((item) => [item.session, item.replica]),
    [[sessionDigest(watching.session), 'laptop']],
  );
  await until(() =>
    events.some((event) =>
      event.registrations.some((item) => item.origin === 'uplink'),
    ),
  );
  const heard = events.at(-1);
  assert.equal(heard.id, id);
  const remote = heard.registrations.find((item) => item.origin === 'uplink');
  assert.equal(remote.session, sessionDigest(reservation.session));
  assert.equal(remote.replica, 'phone');
  assert.equal(remote.reserve, true);
  assert.equal(laptop.editing(id).length, 2);
});

test('a second grant sees and changes only what it may', async (t) => {
  const server = await hub(t);
  const id = await server.db.insert({ title: 'a' }, { entity: 'Page' });
  const card = await server.db.insert(
    { title: 'a', owner: 'ann' },
    { entity: 'Card' },
  );
  const other = await server.db.insert(
    { title: 'b', owner: 'bob' },
    { entity: 'Card' },
  );
  const writer = await server.caller('writer');
  const first = register(id, 'Page', { base: await server.db.heads(id) });
  const accepted = await writer(first);
  assert.deepEqual(accepted.others, []);
  // No read right on Page: nothing is shown, nothing is heard
  const cards = [{ entity: 'Card', read: true, write: true }];
  const stranger = await server.caller('stranger', cards);
  const list = await stranger({ op: 'list', ids: [id, card] });
  assert.deepEqual(Object.keys(list), []);
  await assert.rejects(
    stranger(register(id, 'Page', { base: await server.db.heads(id) })),
    EACCESS,
  );
  // Another replica's session can be neither renewed nor released
  const reader = await server.caller('reader');
  const renew = { op: 'renew', session: first.session, duration: 1000 };
  await assert.rejects(reader(renew), EACCESS);
  await assert.rejects(
    reader({ op: 'release', session: first.session }),
    EACCESS,
  );
  const seen = await reader({ op: 'list', ids: [id] });
  assert.deepEqual(
    seen[id].map((item) => item.replica),
    ['writer'],
  );
  // Rules on values are checked against the current record
  const owned = [
    {
      entity: 'Card',
      read: true,
      write: true,
      fields: { owner: 'ann' },
    },
  ];
  const ann = await server.caller('ann', owned);
  await ann(register(card, 'Card'));
  await assert.rejects(ann(register(other, 'Card')), EACCESS);
  await reader(register(other, 'Card'));
  const visible = await ann({ op: 'list', ids: [card, other] });
  assert.deepEqual(Object.keys(visible), [card]);
  // The anonymous grant and a local collection are refused
  const anonymous = await server.caller(undefined);
  await assert.rejects(anonymous(register(id, 'Page')), EACCESS);
  const draft = await server.db.insert({ n: 1 }, { entity: 'Draft' });
  const base = await server.db.heads(draft);
  await assert.rejects(writer(register(draft, 'Draft', { base })), EACCESS);
});

test('the route answers 423 while locked and sends no values', async (t) => {
  const unlockKey = (await generateKeys('data')).secretKey;
  const server = await hub(t, { storage: { unlockKey } });
  await server.db.keys.loadOrCreate('data', 'data');
  const id = await server.db.insert({ title: 'secret' }, { entity: 'Vault' });
  const plain = await server.caller('plain');
  const filtered = [
    {
      entity: 'Vault',
      read: true,
      write: true,
      fields: { title: 'secret' },
    },
  ];
  const ann = await server.caller('ann', filtered);
  await ann(register(id, 'Vault'));
  await server.db.keys.lock();
  // Headers need no key; values do, and are never waited for
  const reply = await plain(register(id, 'Vault'));
  assert.equal(JSON.stringify(reply).includes('secret'), false);
  await assert.rejects(ann({ op: 'list', ids: [id] }), LOCKED);
  await assert.rejects(ann(register(id, 'Vault')), LOCKED);
  await server.db.keys.unlock(unlockKey);
  const list = await ann({ op: 'list', ids: [id] });
  assert.equal(list[id].length, 2);
  assert.equal(JSON.stringify(list).includes('secret'), false);
});

test('registrations travel sealed under the grant cipher', async (t) => {
  const { secretKey: cipher } = await generateKeys('data');
  const server = await hub(t);
  const phone = await openStorage(t);
  const id = await phone.insert({ title: 'a' }, { entity: 'Page' });
  const socket = await server.attach(phone, 'phone', ALL, { cipher });
  const session = await phone.edit(id);
  await acknowledged(session);
  const calls = socket.calls.filter(
    (call) => call.method === 'globalstorage/editing',
  );
  assert.ok(calls.length > 0);
  for (const call of calls) {
    assert.equal(typeof call.args.envelope, 'string');
    assert.equal(call.args.envelope.includes(id), false);
  }
});

test('a foreign reservation blocks no write of any replica', async (t) => {
  const server = await hub(t);
  const phone = await openStorage(t);
  const laptop = await openStorage(t);
  await server.attach(phone, 'phone');
  await server.attach(laptop, 'laptop');
  const page = await phone.insert({ title: 'a' }, { entity: 'Page' });
  const doc = await phone.insert({ title: 'a' }, { entity: 'Doc' });
  const card = await phone.insert(
    { title: 'a', owner: 'ann' },
    { entity: 'Card' },
  );
  await phone.sync.sync();
  await laptop.sync.sync();
  for (const id of [page, doc, card]) {
    const held = await phone.edit(id, { reserve: true });
    await acknowledged(held);
  }
  for (const id of [page, doc, card]) {
    await laptop.update(id, { title: 'laptop' });
    await server.db.update(id, { title: 'hub' });
  }
  await laptop.sync.sync();
  await phone.sync.sync();
  for (const id of [page, doc, card]) {
    assert.equal(server.db.editing(id).length, 1);
    const meta = await server.db.metadata(id);
    assert.ok(meta.revision);
  }
  // Card is mutable: the join converges; versions keep the conflict
  assert.deepEqual(await phone.get(card), await server.db.get(card));
  assert.equal((await server.db.heads(page)).length, 2);
});

test('imports reconcile under each policy across replicas', async (t) => {
  const server = await hub(t);
  const phone = await openStorage(t);
  const laptop = await openStorage(t);
  await server.attach(phone, 'phone');
  await server.attach(laptop, 'laptop');
  const ids = {};
  for (const entity of ['Page', 'Doc', 'Kept', 'Custom']) {
    ids[entity] = await phone.insert({ title: 'a', body: 'x' }, { entity });
  }
  await phone.sync.sync();
  await laptop.sync.sync();
  for (const entity of ['Page', 'Doc', 'Kept']) {
    await phone.update(ids[entity], { title: 'phone' });
    await laptop.update(ids[entity], { body: 'laptop' });
  }
  await phone.update(ids.Custom, { title: 'phone' });
  await laptop.update(ids.Custom, { title: 'laptop!', body: 'y' });
  for (let round = 0; round < 3; round++) {
    await phone.sync.sync();
    await laptop.sync.sync();
  }
  const merged = { title: 'phone', body: 'laptop' };
  for (const entity of ['Page', 'Doc']) {
    const id = ids[entity];
    assert.deepEqual(await phone.get(id), merged, entity);
    assert.deepEqual(await phone.heads(id), await laptop.heads(id));
    assert.deepEqual(await server.db.heads(id), await laptop.heads(id));
  }
  const custom = ids.Custom;
  assert.deepEqual(await laptop.get(custom), { title: 'laptop!', body: 'y' });
  assert.deepEqual(await phone.heads(custom), await laptop.heads(custom));
  // Keep-both leaves the heads everywhere, with origins per replica
  const kept = ids.Kept;
  for (const db of [phone, laptop, server.db]) {
    assert.equal((await db.heads(kept)).length, 2);
  }
  const conflict = await phone.conflict(kept);
  const origins = conflict.heads.map((head) => head.origin).toSorted();
  assert.deepEqual(origins, ['local', 'remote']);
  const mine = conflict.heads.find((head) => head.origin === 'local');
  assert.equal(mine.value.title, 'phone');
  assert.deepEqual(conflict.merged, merged);
  const [summary] = (await phone.conflicts()).items;
  assert.equal(summary.id, kept);
  assert.equal(summary.stale, false);
});

test('a stale recovery marks the conflicts it leaves', async (t) => {
  const HOUR = 3600000;
  const START = Date.UTC(2026, 0, 1);
  t.mock.timers.enable({ apis: ['Date'], now: START });
  const server = await hub(t);
  const phone = await openStorage(t);
  const recovered = [];
  const conflicts = [];
  phone.on('recovered', (event) => recovered.push(event));
  phone.on('conflict', (event) => conflicts.push(event));
  await server.attach(phone, 'phone');
  const page = await phone.insert({ title: 'base' }, { entity: 'Page' });
  const fresh = await phone.insert({ title: 'base' }, { entity: 'Kept' });
  await phone.sync.sync();
  t.mock.timers.setTime(START + HOUR);
  await phone.update(page, { title: 'stale edit' });
  t.mock.timers.setTime(START + 2 * HOUR);
  await server.db.delete(page);
  t.mock.timers.setTime(START + 31 * 24 * HOUR);
  await phone.sync.sync();
  assert.deepEqual(recovered.at(-1).conflicts, [page]);
  const descriptor = await phone.conflict(page);
  assert.equal(descriptor.stale, true);
  const deleted = descriptor.heads.find((head) => head.deleted);
  assert.equal(deleted.origin, 'remote');
  assert.equal(conflicts.at(-1).stale, true);
  const [summary] = (await phone.conflicts()).items;
  assert.equal(summary.stale, true);
  // A later conflict within absence is not stale
  await server.db.update(fresh, { title: 'hub' });
  await phone.update(fresh, { title: 'phone' });
  await phone.sync.sync();
  assert.equal((await phone.conflict(fresh)).stale, false);
  // Edit against delete takes the preferred head whole
  const head = await phone.resolve(page, {
    key: descriptor.key,
    strategy: 'prefer-local',
  });
  assert.deepEqual(await phone.heads(page), [head]);
  assert.deepEqual(await phone.get(page), { title: 'stale edit' });
});

test('a silent uplink delays no session and no save', async (t) => {
  const server = await hub(t);
  const heard = [];
  const second = Promise.withResolvers();
  server.units.globalstorage.editing = (args) => {
    if (heard.push(args) === 2) second.resolve('heard');
    return new Promise(() => {});
  };
  const phone = await openStorage(t);
  const id = await phone.insert({ title: 'a' }, { entity: 'Page' });
  await server.attach(phone, 'phone');
  const late = () => sleep(1000, 'late', { ref: false });
  const session = await Promise.race([phone.edit(id), late()]);
  assert.notEqual(session, 'late');
  assert.equal(session.remote, 'pending');
  const expires = await Promise.race([session.renew(), late()]);
  assert.equal(typeof expires, 'number');
  const view = await phone.record(id);
  view.title = 'b';
  assert.notEqual(await Promise.race([view.save(), late()]), 'late');
  assert.deepEqual(await phone.get(id), { title: 'b' });
  assert.equal(await Promise.race([second.promise, late()]), 'heard');
  view.dispose();
  assert.equal(await Promise.race([session.release(), late()]), true);
});

test('the route reveals only what exportPage gives the grant', async (t) => {
  const server = await hub(t);
  const { db } = server;
  const phone = await openStorage(t);
  await server.attach(phone, 'phone');
  const draft = await db.insert({ title: 'a' }, { entity: 'Draft' });
  const page = await db.insert({ title: 'a' }, { entity: 'Page' });
  const hidden = await db.insert({ title: 'a' }, { entity: 'Page' });
  const later = await db.insert({ title: 'a' }, { entity: 'Page' });
  await db.setPolicy(hidden, 'local');
  await phone.sync.sync();
  for (const id of [draft, page, hidden, later]) await db.edit(id);
  const ids = [draft, page, hidden, later];
  const reader = await server.caller('reader');
  const visible = async (caller) => {
    const reply = await caller({ op: 'list', ids });
    return Object.keys(reply).toSorted();
  };
  assert.deepEqual(await visible(reader), [page, later].toSorted());
  // Made local after sessions registered: hidden from then on
  const mine = await phone.edit(later);
  const editing = await phone.edit(page);
  await acknowledged(mine);
  await acknowledged(editing);
  await db.setPolicy(later, 'local');
  assert.deepEqual(await visible(reader), [page]);
  const writer = await server.caller('writer');
  const base = await db.heads(page);
  const reply = await writer(register(page, 'Page', { base }));
  assert.equal(reply.others.length, 2);
  // Content grants never receive versioned records, nor their sessions
  const content = await server.caller('content', [
    { entity: 'Page', read: true, fields: { title: 'a' } },
  ]);
  assert.deepEqual(await visible(content), []);
  // Nor is a client told of a record made local
  const heard = new Set();
  phone.on('editing', (event) => {
    const isUplink = event.registrations.some(
      (item) => item.origin === 'uplink',
    );
    if (isUplink) heard.add(event.id);
  });
  await db.edit(later);
  await db.edit(page);
  await until(() => heard.has(page));
  await phone.sync.sync();
  assert.equal(heard.has(later), false);
});

// Memory files whose next session file write waits until released
const heldFiles = () => {
  const files = createMemoryFiles();
  const { write } = files;
  const hold = { isArmed: false, release: null };
  files.write = async (folder, name, text, options) => {
    if (folder === 'edits' && hold.isArmed) {
      hold.isArmed = false;
      await new Promise((resolve) => {
        hold.release = resolve;
      });
    }
    return write(folder, name, text, options);
  };
  return { files, hold };
};

test('edits during a save build on it past synced changes', async (t) => {
  const server = await hub(t);
  const { files, hold } = heldFiles();
  const phone = await openStorage(t, { files });
  const laptop = await openStorage(t);
  await server.attach(phone, 'phone');
  await server.attach(laptop, 'laptop');
  for (const entity of ['Page', 'Doc']) {
    const id = await phone.insert({ title: 'a', body: 'x' }, { entity });
    await phone.sync.sync();
    await laptop.sync.sync();
    await laptop.update(id, { title: 'c' });
    await laptop.sync.sync();
    const view = await phone.record(id);
    // The first save waits for its session while the import lands
    hold.isArmed = true;
    view.body = 'v1';
    const first = view.save();
    view.body = 'v2';
    await phone.sync.sync();
    assert.equal(view.title, 'c', entity);
    hold.release();
    await first;
    await view.save();
    view.dispose();
    assert.equal((await phone.heads(id)).length, 1, entity);
    assert.deepEqual(await phone.get(id), { title: 'c', body: 'v2' }, entity);
  }
});

test('requests during a check of a client share the next one', async (t) => {
  const server = await hub(t);
  const card = { title: 'a', owner: 'b' };
  const id = await server.db.insert(card, { entity: 'Card' });
  const laptop = await openStorage(t);
  const entered = Promise.withResolvers();
  const gate = Promise.withResolvers();
  let isHeld = false;
  let checks = 0;
  const filter = async () => {
    if (!isHeld) return true;
    checks++;
    entered.resolve();
    await gate.promise;
    return true;
  };
  const socket = await server.attach(laptop, 'laptop', ALL, { filter });
  const heard = [];
  socket.api.globalstorage.on('editing', (event) => heard.push(event.id));
  isHeld = true;
  const writer = await server.caller('phone');
  const first = register(id, 'Card', { base: null });
  await writer(first);
  await entered.promise;
  const renew = { op: 'renew', session: first.session, duration: 1000 };
  for (let i = 0; i < 10; i++) await writer(renew);
  gate.resolve();
  await until(() => heard.length >= 2);
  assert.equal(checks, 2);
  assert.deepEqual(heard, [id, id]);
});

test('a check that never ends holds back no later notice', async (t) => {
  const server = await hub(t);
  const card = { title: 'a', owner: 'b' };
  const id = await server.db.insert(card, { entity: 'Card' });
  const laptop = await openStorage(t);
  const entered = Promise.withResolvers();
  const gate = Promise.withResolvers();
  let isHeld = false;
  const filter = async () => {
    if (!isHeld) return true;
    isHeld = false;
    entered.resolve();
    return gate.promise;
  };
  const socket = await server.attach(laptop, 'laptop', ALL, { filter });
  const heard = [];
  socket.api.globalstorage.on('editing', (event) => heard.push(event.id));
  const writer = await server.caller('phone');
  const first = register(id, 'Card', { base: null });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  // Whether each wait for a check keeps the process alive
  const waits = [];
  const { setTimeout: start } = globalThis;
  t.mock.method(globalThis, 'setTimeout', (callback, ms, ...args) => {
    const timer = start(callback, ms, ...args);
    if (ms !== 30000) return timer;
    const at = waits.push(true) - 1;
    return {
      [Symbol.toPrimitive]: () => timer,
      unref: () => {
        waits[at] = false;
      },
    };
  });
  isHeld = true;
  await writer(first);
  await entered.promise;
  await writer({ op: 'renew', session: first.session, duration: 1000 });
  assert.deepEqual(heard, []);
  assert.deepEqual(waits, [false]);
  t.mock.timers.tick(30000);
  t.mock.timers.reset();
  await until(() => heard.length === 1);
  gate.resolve(true);
  await until(() => heard.length === 2);
  assert.deepEqual(heard, [id, id]);
});
