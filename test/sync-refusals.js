'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { open, Permissions, registerStorage } = require('..');
const { createMemoryFiles, createUuid } = require('..');
const { RefusedRecords } = require('../lib/conflicts.js');
const { logicalRevision } = require('../lib/records.js');
const { Connection, createHost, ROUTES } = require('./utils/metacom.js');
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

const serve = (db, grant = rules) => {
  const units = {};
  const permissions = new Permissions();
  const service = registerStorage(createHost(units), db, {
    permissions,
    methods: ROUTES,
  });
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
  const found = await refused.listed(ids, 'pull');
  assert.deepEqual([...found], kept);
  assert.equal((await refused.listed(ids, 'push')).size, 0);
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
