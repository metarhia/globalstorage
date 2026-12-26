'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { open, Permissions } = require('..');
const { createMemoryFiles, createUuid } = require('..');
const { RefusedRecords } = require('../lib/conflicts.js');
const { logicalRevision } = require('../lib/records.js');
const { Connection, serveStorage, until } = require('./utils/metacom.js');
const { useTemp } = require('./utils/temp.js');

const rules = [{ scope: 'room', read: true, write: true, delete: true }];
const general = [{ read: true, write: true, delete: true }];
const plain = Permissions.local(general);

const schema = {
  entities: { Doc: { strategy: 'versioned', retention: 'state' } },
};
const room = { scope: 'room' };
const doc = { entity: 'Doc', scope: 'room' };

// A validator that refuses data marked `bad` while `strict` is set
const refusing = () => {
  const state = { strict: true };
  const validate = (entity, data) => !(state.strict && data?.bad === true);
  return { state, validate };
};

const serve = (db, grant = rules, settings = {}) => {
  const { units, permissions, service } = serveStorage(db, settings);
  const connect = () => {
    const socket = new Connection(units);
    const token = permissions.grant(grant);
    socket.open();
    const access = Permissions.local(rules);
    const options = { token, peer: 'test-node', mode: 'manual', access };
    return { socket, options };
  };
  const unit = () => Object.values(units)[0];
  return { connect, service, unit };
};

// Closing the storage ends its session
const attach = async (local, server) => {
  const { socket, options } = server.connect();
  await local.sync.attach(socket, options);
  return socket;
};

const pushes = (socket) =>
  socket.calls.filter((call) => call.method.endsWith('/importPage'));

test('a pull applies the rest and lists a refused record', async (t) => {
  const dir = await useTemp(t);
  const { state, validate } = refusing();
  const remote = await open({ memory: true, schema });
  const server = serve(remote);
  t.after(async () => {
    await server.service.close();
    await remote.close();
  });
  const good = await remote.insert({ text: 'good' }, room);
  const bad = await remote.insert({ text: 'bad', bad: true }, room);
  const local = await open({ path: dir, schema, validate });
  const events = [];
  local.on('refused', (entry) => events.push(entry));
  await attach(local, server);
  await local.sync.sync();
  assert.deepEqual(await local.get(good), { text: 'good' });
  assert.equal(await local.get(bad), null);
  const { items, cursor } = await local.sync.refused();
  assert.equal(cursor, null);
  assert.equal(items.length, 1);
  const entry = items[0];
  assert.equal(entry.id, bad);
  assert.equal(entry.entity, 'record');
  assert.equal(entry.scope, 'room');
  assert.equal(entry.code, 'ESCHEMA');
  assert.equal(entry.direction, 'pull');
  assert.equal(entry.peer, 'test-node');
  assert.equal(typeof entry.revision, 'string');
  assert.deepEqual(events, items);
  const later = await remote.insert({ text: 'later' }, room);
  await local.sync.sync();
  assert.deepEqual(await local.get(later), { text: 'later' });
  await local.sync.detach();
  await local.close();

  // The list survives a restart, and a new session asks again for it
  state.strict = false;
  const reopened = await open({ path: dir, schema, validate });
  t.after(() => reopened.close());
  assert.equal((await reopened.sync.refused()).items.length, 1);
  await attach(reopened, server);
  await reopened.sync.sync();
  assert.deepEqual(await reopened.get(bad), { text: 'bad', bad: true });
  assert.deepEqual((await reopened.sync.refused()).items, []);
});

test('a page looks up its records, not every refused one', async () => {
  const files = createMemoryFiles();
  let lists = 0;
  const list = (...args) => {
    lists++;
    return files.list(...args);
  };
  const refused = new RefusedRecords({ ...files, list });
  const origin = { peer: 'uplink', source: 'uplink', direction: 'pull' };
  const error = Object.assign(new Error('Refused'), { code: 'EACCESS' });
  const ids = Array.from({ length: 40 }, () => createUuid());
  const kept = ids.filter((id, i) => i % 4 === 0);
  for (const id of kept) {
    await refused.save({ id, entity: 'record', scope: 'room' }, error, origin);
  }
  const found = await refused.listed(ids, 'pull', 'uplink');
  assert.deepEqual([...found], kept);
  assert.equal((await refused.listed(ids, 'push', 'uplink')).size, 0);
  assert.equal(lists, 0);
});

test('a session asks again for a part of the refusals in turn', async (t) => {
  const { state, validate } = refusing();
  const remote = await open({ memory: true, schema });
  const memory = createMemoryFiles();
  let listings = 0;
  const list = (folder) => {
    if (folder === 'refused') listings++;
    return memory.list(folder);
  };
  const files = { ...memory, list };
  const local = await open({ files, schema, validate });
  const server = serve(remote);
  t.after(async () => {
    await server.service.close();
    await Promise.all([local.close(), remote.close()]);
  });
  for (let i = 0; i < 1100; i++) await remote.insert({ bad: true }, room);
  await attach(local, server);
  await local.sync.sync();
  const count = async () => {
    let total = 0;
    const query = { limit: 1000 };
    do {
      const page = await local.sync.refused(query);
      total += page.items.length;
      query.cursor = page.cursor;
    } while (query.cursor !== null);
    return total;
  };
  assert.equal(await count(), 1100);
  // Each retry reads 1,024 of them from one listing a direction, and the
  // next goes on
  state.strict = false;
  listings = 0;
  await local.sync.retry();
  assert.equal(listings, 2);
  assert.equal(await count(), 76);
  listings = 0;
  await local.sync.retry();
  assert.equal(listings, 2);
  assert.equal(await count(), 0);
});

test('retry asks again, dismiss drops an entry', async (t) => {
  const { state, validate } = refusing();
  const remote = await open({ memory: true, schema });
  const local = await open({ memory: true, schema, validate });
  const server = serve(remote);
  t.after(async () => {
    await server.service.close();
    await Promise.all([local.close(), remote.close()]);
  });
  const first = await remote.insert({ bad: true }, room);
  await attach(local, server);
  await local.sync.sync();
  assert.equal(
    (await local.sync.refused({ direction: 'pull' })).items.length,
    1,
  );
  state.strict = false;
  await local.sync.retry();
  assert.deepEqual(await local.get(first), { bad: true });
  assert.deepEqual((await local.sync.refused()).items, []);

  state.strict = true;
  const second = await remote.insert({ bad: true }, room);
  await local.sync.sync();
  assert.equal((await local.sync.refused()).items[0].id, second);
  await assert.rejects(local.sync.dismiss(second, 'sideways'), TypeError);
  await local.sync.dismiss(second, 'pull');
  assert.deepEqual((await local.sync.refused()).items, []);
  assert.equal(await local.get(second), null);
});

test('only a refusal is listed, any other failure stops', async (t) => {
  const source = await open({ memory: true, schema });
  let failure = null;
  const validate = (entity, data) => {
    if (failure && data.fail) throw failure;
    return data.bad !== true;
  };
  const target = await open({ memory: true, schema, validate });
  t.after(() => Promise.all([source.close(), target.close()]));
  const good = await source.insert({ text: 'good' }, room);
  const bad = await source.insert({ bad: true }, room);
  const page = await source.sync.exportPage(null, { access: plain });
  await assert.rejects(
    target.sync.importPage(page.records, { access: plain }),
    { code: 'ESCHEMA' },
  );
  const refused = [];
  const refuse = (record, error) => void refused.push([record.id, error.code]);
  await target.sync.importPage(page.records, { access: plain, refuse });
  assert.deepEqual(refused, [[bad, 'ESCHEMA']]);
  assert.deepEqual(await target.get(good), { text: 'good' });

  failure = new Error('validator failed');
  const failing = await source.insert({ fail: true }, room);
  const next = await source.sync.exportPage(null, { access: plain });
  refused.length = 0;
  const options = { access: plain, refuse };
  await assert.rejects(target.sync.importPage(next.records, options), {
    message: 'validator failed',
  });
  assert.equal(
    refused.some((item) => item[0] === failing),
    false,
  );
  assert.equal(await target.get(failing), null);
});

test('a push goes on past a record the uplink refuses', async (t) => {
  const { state, validate } = refusing();
  const remote = await open({ memory: true, schema, validate });
  const local = await open({ memory: true, schema });
  const server = serve(remote);
  t.after(async () => {
    await server.service.close();
    await Promise.all([local.close(), remote.close()]);
  });
  const events = [];
  local.on('refused', (entry) => events.push(entry));
  await attach(local, server);
  const good = await local.insert({ text: 'good' }, room);
  const bad = await local.insert({ text: 'bad', bad: true }, room);
  await local.sync.sync();
  assert.deepEqual(await remote.get(good), { text: 'good' });
  assert.equal(await remote.get(bad), null);
  const { items } = await local.sync.refused({ direction: 'push' });
  assert.equal(items.length, 1);
  const entry = items[0];
  assert.equal(entry.id, bad);
  assert.equal(entry.code, 'ESCHEMA');
  assert.equal(entry.message, 'Schema violation');
  assert.equal(entry.direction, 'push');
  assert.deepEqual(events, items);
  assert.deepEqual((await local.sync.refused({ direction: 'pull' })).items, []);

  const later = await local.insert({ text: 'later' }, room);
  await local.sync.sync();
  assert.deepEqual(await remote.get(later), { text: 'later' });

  // Its next change is sent, and the record leaves the list once accepted
  state.strict = false;
  await local.update(bad, { text: 'fixed' });
  await local.sync.sync();
  assert.deepEqual(await remote.get(bad), { text: 'fixed', bad: true });
  assert.deepEqual((await local.sync.refused()).items, []);
});

test('retry and a new session offer a refused push again', async (t) => {
  const { state, validate } = refusing();
  const remote = await open({ memory: true, schema, validate });
  const local = await open({ memory: true, schema });
  const server = serve(remote);
  t.after(async () => {
    await server.service.close();
    await Promise.all([local.close(), remote.close()]);
  });
  await attach(local, server);
  const first = await local.insert({ bad: true }, room);
  await local.sync.sync();
  assert.equal((await local.sync.refused()).items.length, 1);
  state.strict = false;
  await local.sync.retry();
  assert.deepEqual(await remote.get(first), { bad: true });
  assert.deepEqual((await local.sync.refused()).items, []);

  state.strict = true;
  const second = await local.insert({ bad: true }, room);
  await local.sync.sync();
  assert.equal((await local.sync.refused()).items[0].id, second);
  await local.sync.detach();
  state.strict = false;
  await attach(local, server);
  await local.sync.sync();
  assert.deepEqual(await remote.get(second), { bad: true });
  assert.deepEqual((await local.sync.refused()).items, []);
});

test('an answer that names a record not sent is EPROTOCOL', async (t) => {
  const remote = await open({ memory: true, schema });
  const local = await open({ memory: true, schema });
  const server = serve(remote);
  t.after(async () => {
    await server.service.close();
    await Promise.all([local.close(), remote.close()]);
  });
  local.on('error', () => {});
  const unit = server.unit();
  const { importPage } = unit;
  const foreign = { id: 'foreign', code: 'EACCESS', message: 'Access denied' };
  unit.importPage = async (...args) => {
    const answer = await importPage(...args);
    return { ...answer, refused: [foreign] };
  };
  await attach(local, server);
  await local.insert({ text: 'sent' }, room);
  await assert.rejects(local.sync.sync(), { code: 'EPROTOCOL' });
  assert.deepEqual((await local.sync.refused()).items, []);
});

test('a revision offer is refused at the offer or at a page', async (t) => {
  const { validate } = refusing();
  const remote = await open({ memory: true, schema, validate });
  const local = await open({ memory: true, schema });
  const notes = [{ scope: 'room', entity: 'record', read: true, write: true }];
  const server = serve(remote, notes);
  t.after(async () => {
    await server.service.close();
    await Promise.all([local.close(), remote.close()]);
  });
  const socket = await attach(local, server);
  const denied = await local.insert({ n: 1 }, doc);
  await local.update(denied, { n: 2 });
  await local.sync.sync();
  const offers = pushes(socket).length;
  assert.ok(offers > 0);
  const listed = (await local.sync.refused()).items;
  assert.equal(listed.length, 1);
  assert.equal(listed[0].id, denied);
  assert.equal(listed[0].code, 'EACCESS');
  assert.equal(await remote.has(denied), false);

  // With the right to write, the validator refuses after the nodes arrive
  await local.sync.detach();
  await local.sync.dismiss(denied, 'push');
  const docs = serve(remote);
  const next = await attach(local, docs);
  const bad = await local.insert({ bad: true }, doc);
  await local.update(bad, { bad: true, n: 2 });
  await local.sync.sync();
  const answers = pushes(next).filter((call) => !call.args.envelope.offer);
  assert.ok(answers.length > 0);
  const entries = (await local.sync.refused()).items;
  assert.deepEqual(
    entries.map((entry) => [entry.id, entry.code]),
    [[bad, 'ESCHEMA']],
  );
  assert.equal(await remote.has(bad), false);
  // A dismissed record is offered again only when it changes
  assert.equal(await remote.has(denied), false);
});

test('a history over the limit is sent once until it changes', async (t) => {
  const settings = {
    memory: true,
    schema: { entities: { Doc: { strategy: 'versioned' } } },
  };
  const remote = await open(settings);
  const local = await open(settings);
  // Nine bodies of one block each
  const server = serve(remote, rules, { stagedBytes: 9 * 4096 });
  t.after(async () => {
    await server.service.close();
    await Promise.all([local.close(), remote.close()]);
  });
  const id = await local.insert({ n: 0 }, doc);
  for (let n = 1; n < 10; n++) await local.update(id, { n });
  const sent = async (exchange) => {
    const socket = await attach(local, server);
    await exchange();
    const { length } = pushes(socket);
    const { items } = await local.sync.refused({ direction: 'push' });
    await local.sync.detach();
    return { length, codes: items.map((item) => item.code) };
  };
  const run = () => local.sync.sync();
  const first = await sent(run);
  assert.deepEqual(first, { length: 2, codes: ['ELIMIT'] });
  assert.equal(await remote.has(id), false);
  for (let i = 0; i < 2; i++) {
    assert.deepEqual(await sent(run), { length: 0, codes: ['ELIMIT'] });
  }
  const other = await local.insert({ n: 0 }, doc);
  assert.deepEqual(await sent(run), { length: 2, codes: ['ELIMIT'] });
  assert.deepEqual(await remote.get(other), { n: 0 });
  // Asked to, or once the record changed, it goes again
  const retry = () => local.sync.retry();
  assert.deepEqual(await sent(retry), first);
  await local.update(id, { n: 10 });
  assert.deepEqual(await sent(run), first);
  assert.deepEqual(await sent(run), { length: 0, codes: ['ELIMIT'] });
});

// Histories of ten and nine bodies, each of one block, fit one at a time
const historiesOf = async (t) => {
  const settings = {
    memory: true,
    schema: { entities: { Doc: { strategy: 'versioned' } } },
  };
  const remote = await open(settings);
  const local = await open(settings);
  const limits = { stagedBytes: 12 * 4096 };
  const server = serve(remote, general, limits);
  t.after(async () => {
    await server.service.close();
    await Promise.all([local.close(), remote.close()]);
  });
  const write = async (scope, count) => {
    const id = await local.insert({ n: 0 }, { entity: 'Doc', scope });
    for (let n = 1; n < count; n++) await local.update(id, { n });
    return id;
  };
  return { remote, local, server, write };
};

test('histories pushed at once on a connection both pass', async (t) => {
  const { remote, local, server, write } = await historiesOf(t);
  const first = await write('a', 10);
  const second = await write('b', 9);
  const { socket, options } = server.connect();
  const other = server.connect().options;
  const session = (settings, scope) => {
    const selection = { scope };
    return { ...settings, access: plain, selection };
  };
  await local.sync.attach(socket, session(options, 'a'));
  const peer = await local.sync.exchange(socket, session(other, 'b'));
  await Promise.all([local.sync.sync(), peer.run()]);
  await peer.close();
  assert.deepEqual(await remote.get(first), { n: 9 });
  assert.deepEqual(await remote.get(second), { n: 8 });
  assert.deepEqual((await local.sync.refused()).items, []);
});

// The uplink answers with a conflict what `isBusy` takes of the messages
const busyFor = async (socket, isBusy) => {
  await socket.load('globalstorage');
  const { importPage } = socket.api.globalstorage;
  const offers = [];
  socket.api.globalstorage.importPage = async (...args) => {
    const [{ envelope: message }] = args;
    if (message.offer) offers.push(message.offer.id);
    if (!isBusy(message)) return importPage(...args);
    throw Object.assign(new Error('Conflict'), { code: 409 });
  };
  return offers;
};

test('a push waits for the room that another import takes', async (t) => {
  const { remote, local, server, write } = await historiesOf(t);
  const id = await write('a', 10);
  const { socket, options } = server.connect();
  let refusals = 0;
  // The first offer finds no room, as beside an import of another program
  await busyFor(socket, () => refusals++ === 0);
  const events = [];
  local.on('error', (error) => events.push(error));
  local.on('refused', (entry) => events.push(entry));
  await local.sync.attach(socket, { ...options, access: plain });
  await local.sync.sync();
  assert.deepEqual(await remote.get(id), { n: 9 });
  assert.deepEqual(events, []);
  assert.deepEqual((await local.sync.refused()).items, []);
});

// Mocked time goes on by small steps until the session has nothing to do
const settle = async (t, task) => {
  let isDone = false;
  const done = task.finally(() => void (isDone = true));
  await until(() => {
    t.mock.timers.tick(10);
    return isDone;
  });
  return done;
};

// Minutes in which the session does by itself what its timers ask for
const passMinutes = async (t, count) => {
  for (let minute = 1; minute <= count; minute++) {
    t.mock.timers.tick(60000);
    for (let i = 0; i < 20; i++) await until(() => true);
  }
};

const idsOf = (items) => items.map((item) => item.id);

test('a history that meets conflicts holds up no other', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  const { remote, local, server, write } = await historiesOf(t);
  const id = await write('a', 3);
  const later = await write('b', 1);
  const { socket, options } = server.connect();
  const state = { isBusy: true };
  const isBusy = ({ offer }) => state.isBusy && offer?.id === id;
  const offers = await busyFor(socket, isBusy);
  const count = () => offers.filter((item) => item === id).length;
  const events = [];
  local.on('error', (error) => events.push(error.code));
  local.on('refused', (entry) => events.push(entry.id));
  const settings = { ...options, access: plain, mode: 'live' };
  await settle(t, local.sync.attach(socket, settings));
  assert.deepEqual(await remote.get(later), { n: 0 });
  assert.equal(await remote.has(id), false);
  const listed = async () =>
    (await local.sync.refused({ direction: 'push' })).items;
  const [entry, ...others] = await listed();
  assert.deepEqual([entry.id, entry.code, others], [id, 'ECONFLICT', []]);
  assert.deepEqual(events, [id]);
  assert.equal(count(), 2);
  // Other work does not send it again
  const next = await write('c', 1);
  await settle(t, local.sync.sync());
  assert.deepEqual(await remote.get(next), { n: 0 });
  assert.equal(count(), 2);
  // Each time it waits twice as long, an hour at most
  const tries = [];
  let last = Date.now();
  for (let minute = 1; minute <= 300; minute++) {
    const before = count();
    await passMinutes(t, 1);
    await settle(t, local.sync.sync());
    if (count() === before) continue;
    tries.push(Math.round((Date.now() - last) / 60000));
    last = Date.now();
  }
  assert.deepEqual(tries.slice(0, 6), [1, 2, 4, 8, 16, 32]);
  assert.ok(tries.slice(6).every((pause) => pause >= 60 && pause <= 62));
  assert.ok(tries.length > 7);
  assert.deepEqual(events, [id]);
  state.isBusy = false;
  await settle(t, local.sync.retry());
  assert.deepEqual(await remote.get(id), { n: 2 });
  assert.deepEqual(await listed(), []);
});

test('a page that starts again sends no waiting history', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  const { remote, local, server, write } = await historiesOf(t);
  const { socket, options } = server.connect();
  const state = { isBusy: true };
  const offers = await busyFor(socket, () => state.isBusy);
  await settle(t, local.sync.attach(socket, { ...options, access: plain }));
  await settle(t, local.sync.sync());
  // From here on a page goes in the order of the writes
  const id = await write('a', 3);
  const later = await local.insert({ n: 0 }, { scope: 'a' });
  // Each of the 8 cycles ends at the record that follows in the page
  const conflict = { code: 409 };
  await settle(t, assert.rejects(local.sync.sync(), conflict));
  assert.deepEqual(offers, [id, id]);
  const listed = async () => idsOf((await local.sync.refused()).items);
  assert.deepEqual(await listed(), [id]);
  await settle(t, assert.rejects(local.sync.sync(), conflict));
  await passMinutes(t, 1);
  await settle(t, assert.rejects(local.sync.sync(), conflict));
  assert.deepEqual(offers, [id, id, id]);
  // A change goes at once, and is tried again as the first version was
  await local.update(id, { n: 3 });
  await settle(t, assert.rejects(local.sync.sync(), conflict));
  assert.deepEqual(offers, [id, id, id, id, id]);
  state.isBusy = false;
  await settle(t, local.sync.retry());
  assert.deepEqual(await remote.get(id), { n: 3 });
  assert.deepEqual(await remote.get(later), { n: 0 });
  assert.deepEqual(await listed(), []);
});

test('a waiting history goes with its record or refusal', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  const { local, server, write } = await historiesOf(t);
  const hidden = await write('a', 3);
  const dismissed = await write('a', 3);
  const { socket, options } = server.connect();
  const offers = await busyFor(socket, ({ offer }) => offer !== undefined);
  const settings = { ...options, access: plain, mode: 'live' };
  await settle(t, local.sync.attach(socket, settings));
  const listed = async () =>
    idsOf((await local.sync.refused({ direction: 'push' })).items).sort();
  assert.deepEqual(await listed(), [hidden, dismissed].sort());
  await settle(t, local.setPolicy(hidden, 'local'));
  await settle(t, local.sync.dismiss(dismissed, 'push'));
  await passMinutes(t, 2);
  await settle(t, local.sync.sync());
  const { length } = offers;
  const calls = socket.calls.length;
  // Nothing waits, so nothing runs
  await passMinutes(t, 90);
  assert.equal(offers.length, length);
  assert.equal(socket.calls.length, calls);
  assert.equal((await listed()).includes(dismissed), false);
  // The next version is a refusal of its own
  await settle(t, local.update(dismissed, { n: 3 }));
  await settle(t, local.sync.sync());
  assert.equal((await listed()).includes(dismissed), true);
});

test('a session goes on by itself after a long conflict', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { remote, local, server, write } = await historiesOf(t);
  const { socket, options } = server.connect();
  await socket.load('globalstorage');
  const { exportPage } = socket.api.globalstorage;
  const state = { refusals: 0, isBusy: true };
  socket.api.globalstorage.exportPage = async (...args) => {
    if (!state.isBusy) return exportPage(...args);
    state.refusals++;
    throw Object.assign(new Error('Conflict'), { code: 409 });
  };
  const errors = [];
  local.on('error', (error) => errors.push(error.code));
  const id = await write('a', 1);
  const settings = { ...options, access: plain, mode: 'live' };
  // The first run meets it too: the session is attached all the same
  const attaching = local.sync.attach(socket, settings);
  await until(() => {
    t.mock.timers.tick(1000);
    return errors.length > 0;
  });
  const session = await attaching;
  assert.equal(session.status, 'active');
  assert.deepEqual([state.refusals, errors], [8, [409]]);
  state.isBusy = false;
  t.mock.timers.tick(60000);
  await until(() => local.sync.replicas()[0]?.seq > 0);
  assert.deepEqual(await remote.get(id), { n: 0 });
});

test('retention keeps the history of a refused push', async (t) => {
  const { validate } = refusing();
  const remote = await open({ memory: true, schema, validate });
  const local = await open({ memory: true, schema });
  const server = serve(remote);
  t.after(async () => {
    await server.service.close();
    await Promise.all([local.close(), remote.close()]);
  });
  await attach(local, server);
  // Once the uplink has acknowledged a push, new edits wait for the next
  await local.sync.sync();
  const kept = await local.insert({ bad: true, n: 0 }, doc);
  const sent = await local.insert({ n: 0 }, doc);
  for (const id of [kept, sent]) {
    await local.update(id, { bad: id === kept, n: 1 });
    await local.update(id, { bad: id === kept, n: 2 });
  }
  await local.sync.sync();
  const listed = (await local.sync.refused({ direction: 'push' })).items;
  assert.deepEqual(
    listed.map((entry) => entry.id),
    [kept],
  );
  const order = async (id) => (await local.describeHistory(id)).order.length;
  await local.retain();
  assert.equal(await order(sent), 1);
  assert.equal(await order(kept), 3);
  await local.sync.dismiss(kept, 'push');
  await local.retain();
  assert.equal(await order(kept), 1);
});

test('retention waits for a refusal as long as for a replica', async (t) => {
  const { validate } = refusing();
  const remote = await open({ memory: true, schema, validate });
  const local = await open({ memory: true, schema, absence: 86400000 });
  const server = serve(remote);
  t.after(async () => {
    await server.service.close();
    await Promise.all([local.close(), remote.close()]);
  });
  await attach(local, server);
  await local.sync.sync();
  const id = await local.insert({ bad: true, n: 0 }, doc);
  await local.update(id, { n: 1 });
  await local.sync.sync();
  await local.sync.detach();
  const order = async () => (await local.describeHistory(id)).order.length;
  const now = Date.now();
  t.mock.timers.enable({ apis: ['Date'], now: now + 80000000 });
  await local.retain();
  assert.equal(await order(), 2);
  t.mock.timers.setTime(now + 90000000);
  await local.retain();
  assert.equal(await order(), 1);
  const { items } = await local.sync.refused();
  assert.deepEqual(idsOf(items), [id]);
});

test('a refused record that changes is pulled again whole', async (t) => {
  const { state, validate } = refusing();
  const remote = await open({ memory: true, schema });
  const local = await open({ memory: true, schema, validate });
  const server = serve(remote);
  t.after(async () => {
    await server.service.close();
    await Promise.all([local.close(), remote.close()]);
  });
  const id = await remote.insert({ text: 'first', bad: true }, room);
  await attach(local, server);
  await local.sync.sync();
  assert.equal((await local.sync.refused()).items.length, 1);
  state.strict = false;
  await remote.update(id, { text: 'second' });
  await local.sync.sync();
  assert.deepEqual(await local.get(id), { text: 'second', bad: true });
  assert.deepEqual((await local.sync.refused()).items, []);
});

test('a received scope over its limit leaves the journal', async (t) => {
  const source = await open({ memory: true });
  const target = await open({ memory: true });
  t.after(() => Promise.all([source.close(), target.close()]));
  const id = await source.insert({ text: 'x' });
  const page = await source.sync.exportPage(null, { access: plain });
  const [record] = page.records;
  const before = await target.sync.exportPage(null, { access: plain });
  for (const length of [256, 140000]) {
    const message = { ...record, scope: 's'.repeat(length) };
    message.revision = await logicalRevision(message, message.state);
    await assert.rejects(target.sync.importPage([message], { access: plain }), {
      code: 'EPROTOCOL',
    });
  }
  assert.equal(await target.has(id), false);
  const after = await target.sync.exportPage(null, { access: plain });
  assert.deepEqual(after.cursor, before.cursor);
});

// A session whose uplink answers each pull with the next of its pages
const pullFrom = async (t, pages, selection) => {
  const files = createMemoryFiles();
  const local = await open({ files, schema });
  t.after(() => local.close());
  const replica = createUuid();
  const position = { epoch: createUuid(), seq: 1 };
  const socket = new Connection({
    globalstorage: {
      boundary: async () => ({ replica, ...position }),
      async exportPage() {
        const records = pages.shift() ?? [];
        return { records, cursor: position, more: pages.length > 0 };
      },
      async importPage() {
        return { ack: position, progress: null, refused: [] };
      },
    },
  });
  socket.open();
  const access = Permissions.local(rules);
  const options = { token: 'token', peer: 'node', mode: 'manual', access };
  await local.sync.attach(socket, { ...options, selection });
  return { local, files };
};

const unknownRecord = (scope, entity = 'record') => ({
  id: createUuid(),
  entity,
  scope,
  strategy: 'mutable',
  revision: 'a'.repeat(64),
});

test('a pull stops at a record outside its selection', async (t) => {
  const page = [unknownRecord('elsewhere')];
  const { local, files } = await pullFrom(t, [page], room);
  await assert.rejects(local.sync.sync(), {
    code: 'EPROTOCOL',
    message: 'Record is outside the selection',
  });
  assert.deepEqual(await files.list('refused'), []);
});

test('a session lists a bounded number of unknown records', async (t) => {
  const pages = [];
  for (let i = 0; i < 80; i++) {
    pages.push(Array.from({ length: 128 }, () => unknownRecord('elsewhere')));
  }
  pages[0][0] = unknownRecord('s'.repeat(5000), 'e'.repeat(5000));
  const { id } = pages[0][0];
  const { local, files } = await pullFrom(t, pages);
  await assert.rejects(local.sync.sync(), {
    code: 'ELIMIT',
    message: 'Too many refused records',
  });
  assert.equal((await files.list('refused')).length, 10000);
  let entry = null;
  let cursor = null;
  do {
    const page = await local.sync.refused({ cursor, limit: 1024 });
    entry ??= page.items.find((item) => item.id === id) ?? null;
    cursor = page.cursor;
  } while (entry === null && cursor !== null);
  assert.equal(entry.entity.length, 1024);
  assert.equal(entry.scope.length, 1024);
});

test('a received state fits its budget, also once joined', async (t) => {
  const entities = {
    Note: { strategy: 'mutable' },
    Fact: { strategy: 'immutable' },
  };
  const source = await open({ memory: true, schema: { entities } });
  const target = await open({
    memory: true,
    schema: { entities },
    maxStateBytes: 8192,
  });
  t.after(() => Promise.all([source.close(), target.close()]));
  const refused = [];
  const refuse = (record, error) =>
    void refused.push([record.kind, error.code]);
  const move = async (cursor = null, options = {}) => {
    const page = await source.sync.exportPage(cursor, {
      access: plain,
      ...options,
    });
    await target.sync.importPage(page.records, { access: plain, refuse });
    return page.cursor;
  };
  const text = (length) => 'x'.repeat(length);
  const note = await source.insert({ a: text(2000) }, { entity: 'Note' });
  const fact = await source.insert({ a: text(3000) }, { entity: 'Fact' });
  const cursor = await move();
  assert.deepEqual(refused, []);
  assert.deepEqual(await target.get(fact), { a: text(3000) });
  // Each change fits, the state they add up to does not
  await source.update(note, { b: text(2200) });
  await move(cursor);
  assert.deepEqual(refused, [['delta', 'ELIMIT']]);
  assert.deepEqual(await target.get(note), { a: text(2000) });
  await source.update(note, { a: 'short' });
  refused.length = 0;
  await move(null, { snapshots: true });
  assert.deepEqual(refused, []);
  assert.deepEqual(await target.get(note), { a: 'short', b: text(2200) });
  // One message past the budget, whatever its kind
  await source.insert({ a: text(5000) }, { entity: 'Note' });
  await source.insert({ a: text(5000) }, { entity: 'Fact' });
  await move(cursor);
  await move(null, { snapshots: true });
  assert.deepEqual(refused.map(([kind]) => kind).sort(), [
    'delta',
    'immutable',
    'immutable',
    'state',
  ]);
  assert.ok(refused.every(([, code]) => code === 'ELIMIT'));
  // A state made larger here can still shrink, and nothing local is refused
  await target.update(note, { c: text(9000) });
  await source.update(note, { b: 'short' });
  refused.length = 0;
  await move(null, { snapshots: true, selection: { ids: [note] } });
  assert.deepEqual(refused, []);
  assert.equal((await target.get(note)).b, 'short');
  await assert.rejects(open({ memory: true, maxStateBytes: 0 }), RangeError);
});

test('a full record is opened again by a deletion alone', async (t) => {
  const entities = { Note: { strategy: 'mutable' } };
  const schema = { entities };
  const server = await open({ memory: true, schema, maxStateBytes: 8192 });
  const writer = await open({ memory: true, schema });
  const user = await open({ memory: true, schema });
  const all = [server, writer, user];
  t.after(() => Promise.all(all.map((storage) => storage.close())));
  const refused = [];
  const refuse = (record, error) => void refused.push(error.code);
  const move = async (from, to) => {
    const options = { access: plain, snapshots: true };
    const { records } = await from.sync.exportPage(null, options);
    await to.sync.importPage(records, { access: plain, refuse });
  };
  const id = await server.insert({ a: 1 }, { entity: 'Note' });
  await move(server, writer);
  await writer.update(id, { junk: 'x'.repeat(3700) });
  await move(writer, server);
  await move(server, user);
  assert.deepEqual(refused, []);
  await user.update(id, { mine: 'y'.repeat(300) });
  await move(user, server);
  assert.deepEqual(refused, ['ELIMIT']);
  refused.length = 0;
  await user.delete(id);
  await move(user, server);
  assert.deepEqual(refused, []);
  assert.equal(await server.get(id), null);
  await server.set(id, { a: 2 });
  await move(server, user);
  await user.update(id, { mine: 'y'.repeat(300) });
  await move(user, server);
  assert.deepEqual(refused, []);
  assert.equal((await server.get(id)).a, 2);
});

test('each session has a refusal of its own', async () => {
  const refused = new RefusedRecords(createMemoryFiles());
  const id = createUuid();
  const record = { id, entity: 'Doc', scope: 'room' };
  const save = (source, code) => {
    const error = Object.assign(new Error('Refused'), { code });
    const origin = { peer: source, source, direction: 'push' };
    return refused.save(record, error, origin);
  };
  const codes = async () =>
    (await refused.list()).items.map((item) => item.code).sort();
  await Promise.all([save('a', 'ESCHEMA'), save('b', 'ELIMIT')]);
  assert.deepEqual(await codes(), ['ELIMIT', 'ESCHEMA']);
  assert.equal((await refused.find(id, 'push', 'a')).code, 'ESCHEMA');
  await save('a', 'EACCESS');
  assert.deepEqual(await codes(), ['EACCESS', 'ELIMIT']);
  await refused.remove(id, 'push', 'b');
  assert.deepEqual(await codes(), ['EACCESS']);
  assert.equal(await refused.has(id, 'push', 'b'), false);
  assert.equal(await refused.has(id, 'push', 'a'), true);
  assert.equal(await refused.isAwaited(id, 0), true);
  // Dismissed for the person, and still a state the other side lacks
  await save('b', 'ELIMIT');
  await refused.dismiss(id, 'push');
  assert.deepEqual(await codes(), []);
  assert.equal(await refused.isAwaited(id, 0), false);
  assert.equal(await refused.has(id, 'push', 'a'), true);
  assert.equal(await refused.has(id, 'push', 'b'), true);
  await refused.forget(id, 'push');
  assert.equal(await refused.has(id, 'push', 'a'), false);
});

test('a refusal dismissed stays so for the same state', async () => {
  const refused = new RefusedRecords(createMemoryFiles());
  const origin = { peer: 'a', source: 'a', direction: 'push' };
  const id = createUuid();
  const save = (revision, code) => {
    const error = Object.assign(new Error('Refused'), { code });
    const record = { id, entity: 'Doc', scope: 'room', revision };
    return refused.save(record, error, origin);
  };
  const [first, second] = ['a'.repeat(64), 'b'.repeat(64)];
  assert.equal((await save(first, 'ECONFLICT')).id, id);
  await refused.dismiss(id, 'push');
  assert.equal(await save(first, 'ECONFLICT'), null);
  assert.deepEqual((await refused.list()).items, []);
  assert.equal(await refused.isAwaited(id, 0), false);
  assert.equal(await refused.has(id, 'push', 'a'), true);
  assert.equal((await save(first, 'ELIMIT')).code, 'ELIMIT');
  await refused.dismiss(id, 'push');
  assert.equal((await save(second, 'ELIMIT')).revision, second);
});

test('a damaged file of refusals goes and holds nothing', async () => {
  const files = createMemoryFiles();
  const refused = new RefusedRecords(files);
  const id = createUuid();
  const record = { id, entity: 'Doc', scope: 'room' };
  const error = Object.assign(new Error('Refused'), { code: 'EACCESS' });
  const origin = { peer: 'a', source: 'a', direction: 'push' };
  const damage = async () => {
    await refused.save(record, error, origin);
    const [name] = await files.list('refused');
    await files.write('refused', name, '{"broken":');
  };
  await damage();
  // Some session was refused: which one is not known
  assert.equal(await refused.has(id, 'push', 'a'), true);
  assert.equal(await refused.has(id, 'push', 'b'), true);
  assert.equal(await refused.isAwaited(id, 0), false);
  assert.deepEqual((await refused.list()).items, []);
  await refused.remove(id, 'push', 'a');
  assert.deepEqual(await files.list('refused'), []);
  await damage();
  await refused.dismiss(id, 'push');
  const [name] = await files.list('refused');
  const text = await files.read('refused', name);
  assert.equal(JSON.parse(text)[0].dismissed, true);
  assert.equal(await refused.has(id, 'push', 'b'), true);
  assert.equal((await refused.save(record, error, origin)).code, 'EACCESS');
  assert.equal((await refused.list()).items.length, 1);
  await refused.remove(id, 'push', 'a');
  assert.deepEqual(await files.list('refused'), []);
});
