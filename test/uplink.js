'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { Emitter } = require('metautil');

const { Permissions, SyncService, Uplink } = require('..');
const { Connection, tick, until } = require('./utils/metacom.js');
const { useTemp } = require('./utils/temp.js');
const {
  openReplica,
  message,
  values,
  scope,
  exported,
  permissions,
} = require('./utils/records.js');

const serverSession = ({ client }) => (client ? permissions : null);
const localSession = () => permissions;

const createServer = async (t, session = serverSession, options, sync) => {
  const replica = await openReplica(t, options);
  const service = new SyncService(replica, { session, relay: true, ...sync });
  t.after(() => service.close());
  return { replica, service, units: { sync: service.api } };
};

const uplinkOptions = (endpoint) => ({ endpoint, session: localSession });

const connect = async (t, server, options = {}) => {
  let { replica } = options;
  replica ??= await openReplica(t);
  const connection = new Connection(server.units);
  const uplink = new Uplink(replica, connection, {
    ...uplinkOptions(options.endpoint ?? 'https://node.example'),
    encryption: options.encryption,
  });
  t.after(() => {
    uplink.stop();
    connection.close();
  });
  uplink.start();
  connection.open();
  assert.equal(await uplink.sync(), true);
  return { replica, connection, uplink };
};

const calls = (connection, name) =>
  connection.calls.filter(({ method }) => method === `sync/${name}`);

const pushIds = (connection) =>
  calls(connection, 'push').flatMap(({ args }) =>
    args.records.map(({ id }) => id),
  );

test('Uplink: clients converge through authorized service', async (t) => {
  const server = await createServer(t);
  const a = await connect(t, server);
  const b = await connect(t, server);
  await message(a.replica, 'm1', 'from a');
  await a.uplink.sync();
  await message(b.replica, 'm2', 'from b');
  await b.uplink.sync();
  await a.uplink.sync();
  const state = await values(server.replica);
  assert.deepEqual(await values(a.replica), state);
  assert.deepEqual(await values(b.replica), state);
  assert.deepEqual(state, {
    m1: { content: 'from a', username: 'ada' },
    m2: { content: 'from b', username: 'ada' },
  });
});

test('Uplink authenticates encrypted records before applying', async (t) => {
  const key = await crypto.subtle.generateKey(
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
  const encryption = { key, context: 'private-replica-sync' };
  const server = await createServer(t, serverSession, {}, { encryption });
  await message(server.replica, 'server', 'server plaintext');
  const { connection, replica, uplink } = await connect(t, server, {
    encryption,
  });
  assert.equal((await replica.get('server')).content, 'server plaintext');
  const pulled = calls(connection, 'pull').filter(({ reply }) => reply);
  assert.ok(
    pulled.every(({ reply }) => typeof reply.records.ciphertext === 'string'),
  );
  assert.ok(!JSON.stringify(pulled).includes('server plaintext'));
  await message(replica, 'client', 'client plaintext');
  await uplink.sync();
  assert.equal(
    (await server.replica.get('client')).content,
    'client plaintext',
  );
  const sent = calls(connection, 'push').at(-1).args.records;
  assert.ok(!JSON.stringify(sent).includes('client plaintext'));
  const replacement = sent.ciphertext.startsWith('A') ? 'B' : 'A';
  const corrupted = {
    ...sent,
    ciphertext: replacement + sent.ciphertext.slice(1),
  };
  const position = server.replica.position;
  await assert.rejects(connection.api.sync.push({ records: corrupted }));
  assert.equal(server.replica.position, position);
});

test('Uplink: offline changes and missed wakeups reconcile', async (t) => {
  const server = await createServer(t, serverSession, {
    recent: { segments: 1 },
  });
  const client = await connect(t, server);
  client.connection.close();
  assert.equal(await client.uplink.sync(), false);
  await message(server.replica, 'm1', 'online');
  await message(client.replica, 'm2', 'offline');
  assert.equal(await client.replica.get('m1'), null);
  assert.equal(await server.replica.get('m2'), null);
  client.connection.open();
  await client.uplink.sync();
  assert.deepEqual(await values(client.replica), await values(server.replica));
  client.connection.isDropping = true;
  await message(server.replica, 'm3', 'missed event');
  await message(server.replica, 'm4', 'expired journal window');
  assert.equal(await client.replica.get('m3'), null);
  await client.uplink.sync();
  assert.deepEqual(await values(client.replica), await values(server.replica));
});

test('Uplink: a pending flush follows the current selection', async (t) => {
  const selected = (id, operations) =>
    new Permissions([{ ids: [id], operations: [...operations, 'sync'] }]);
  let remoteGrant = selected('old', ['read']);
  let localGrant = selected('old', ['write']);
  let remoteSessions = 0;
  let localSessions = 0;
  const server = await createServer(t, () => {
    remoteSessions++;
    return remoteGrant;
  });
  await message(server.replica, 'old', 'former selection');
  await message(server.replica, 'new', 'current selection');
  const replica = await openReplica(t);
  const entered = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const remote = server.units.sync;
  const pull = remote.pull;
  let first = true;
  let conflict = true;
  remote.pull = async (args, context) => {
    if (!first && conflict) {
      conflict = false;
      throw Object.assign(new Error('Sync state changed'), { code: 409 });
    }
    const reply = await pull(args, context);
    if (first) {
      first = false;
      entered.resolve();
      await resume.promise;
    }
    return reply;
  };
  const connection = new Connection(server.units);
  const uplink = new Uplink(replica, connection, {
    endpoint: 'https://node.example',
    session() {
      localSessions++;
      return localGrant;
    },
  });
  t.after(() => {
    resume.resolve();
    uplink.stop();
    connection.close();
  });
  uplink.start();
  connection.open();
  const flushed = uplink.sync();
  await entered.promise;
  remoteGrant.revoke();
  localGrant.revoke();
  remoteGrant = selected('new', ['read']);
  localGrant = selected('new', ['write']);
  resume.resolve();
  assert.equal(await flushed, true);
  assert.equal(conflict, false);
  assert.equal(remoteSessions, 2);
  assert.equal(localSessions, 2);
  assert.equal(await replica.get('old'), null);
  assert.equal((await replica.get('new')).content, 'current selection');
});

test('Uplink: read-only and local-only rows stay private', async (t) => {
  const server = await createServer(t);
  await message(server.replica, 'remote', 'from server');
  const client = await connect(t, server);
  assert.deepEqual(pushIds(client.connection), []);
  const before = calls(client.connection, 'pull').length;
  await message(client.replica, 'private', 'keep local', { sync: false });
  await tick();
  assert.equal(calls(client.connection, 'pull').length, before);
  await message(client.replica, 'local', 'from client');
  await client.uplink.sync();
  assert.deepEqual(pushIds(client.connection), ['local']);
  assert.equal(await server.replica.get('private'), null);
  assert.equal((await server.replica.get('local')).content, 'from client');
});

test('Uplink: full state exchange uses bounded pages', async (t) => {
  const server = await createServer(t, serverSession, {
    recent: { segments: 1 },
  });
  for (let offset = 0; offset < 66; offset += 22) {
    const batch = Array.from({ length: 22 }, (_, index) => ({
      op: 'assign',
      id: `m${offset + index}`,
      entity: 'message',
      scope,
      sync: true,
      fields: { content: 'history' },
    }));
    await server.replica.mutate(batch);
  }
  const client = await connect(t, server);
  const pulls = calls(client.connection, 'pull');
  const counts = pulls
    .map(({ reply }) => reply.records.length)
    .filter((count) => count > 0);
  assert.deepEqual(counts, [32, 32, 2]);
  assert.deepEqual(pulls[0].args, {});
  for (const { args } of pulls.slice(1)) {
    assert.equal(args.source, server.replica.id);
    assert.equal(typeof args.cursor, 'string');
  }
  assert.deepEqual(await values(client.replica), await values(server.replica));
});

test('Uplink: only one link and an approved endpoint switch', async (t) => {
  const first = await createServer(t);
  const second = await createServer(t);
  const client = await connect(t, first);
  const { replica, uplink } = client;
  await message(replica, 'mine', 'my data');
  await uplink.sync();
  await message(first.replica, 'old', 'from old node');
  await uplink.sync();
  const connection = new Connection(second.units);
  t.after(() => connection.close());
  const options = uplinkOptions('https://new-node.example');
  const another = new Uplink(replica, connection, options);
  assert.throws(() => another.start(), /already active/);
  await assert.rejects(
    uplink.switch(connection, options, () => false),
    /not approved/,
  );
  assert.equal(uplink.link.endpoint, 'https://node.example');
  assert.equal(client.connection.listenerCount('open'), 1);
  connection.open();
  await uplink.switch(
    connection,
    options,
    (endpoint) => endpoint === options.endpoint,
  );
  await uplink.sync();
  assert.equal(client.connection.listenerCount('open'), 0);
  assert.equal(uplink.link.endpoint, options.endpoint);
  assert.equal((await second.replica.get('mine')).content, 'my data');
  assert.equal(await second.replica.get('old'), null);
  assert.equal((await replica.get('old')).content, 'from old node');
});

test('Uplink: restart uses a new authorized cursor', async (t) => {
  const directory = await useTemp(t);
  const server = await createServer(t);
  await message(server.replica, 'm1', 'before restart');
  const replica = await openReplica(t, { path: directory });
  const first = await connect(t, server, { replica });
  assert.equal(replica.position, 1);
  first.uplink.stop();
  first.connection.close();
  await replica.close();
  await message(server.replica, 'm1', 'updated after restart');
  await message(server.replica, 'm2', 'after restart');
  const restored = await openReplica(t, { path: directory });
  const second = await connect(t, server, { replica: restored });
  assert.deepEqual(calls(second.connection, 'pull')[0].args, {});
  assert.deepEqual(pushIds(second.connection), []);
  assert.equal(restored.position, 3);
  assert.deepEqual(await values(restored), await values(server.replica));
});

test('Uplink: stopping retires service and replica listeners', async (t) => {
  const server = await createServer(t);
  const { replica, connection, uplink } = await connect(t, server);
  uplink.stop();
  assert.equal(await uplink.sync(), false);
  assert.equal(connection.listenerCount('open'), 0);
  assert.equal(connection.api.sync.listenerCount('changed'), 0);
  await message(server.replica, 'remote', 'not received');
  await message(replica, 'local', 'not sent');
  await tick();
  assert.equal(await replica.get('remote'), null);
  assert.equal(await server.replica.get('local'), null);
});

class Subscriber extends Emitter {
  events = [];

  emit(name, data) {
    if (name === 'close') return super.emit(name, data);
    this.events.push({ name, data });
    return Promise.resolve();
  }
}

test('SyncService: scoped wakeups and explicit close', async (t) => {
  const client = new Subscriber();
  const denied = new Subscriber();
  const other = new Subscriber();
  const session = ({ client: target }) => {
    if (target === denied) return null;
    return new Permissions(
      target === client
        ? [{ scopes: ['allowed'], operations: ['read', 'sync'] }]
        : [],
    );
  };
  const { service, replica } = await createServer(t, session);
  assert.deepEqual(await service.api.subscribe({}, { client }), {
    source: replica.id,
  });
  await service.api.subscribe({}, { client });
  await service.api.subscribe({}, { client: other });
  await assert.rejects(service.api.subscribe({}, {}), { code: 403 });
  await assert.rejects(service.api.subscribe({}, { client: denied }), {
    code: 403,
  });
  await message(replica, 'm1', 'allowed', { scope: 'allowed' });
  await until(() => client.events.length === 1);
  assert.deepEqual(client.events, [{ name: 'sync/changed', data: null }]);
  assert.deepEqual(other.events, []);
  await client.emit('close');
  await message(replica, 'm2', 'after disconnect', { scope: 'allowed' });
  service.close();
  await message(replica, 'm3', 'after service close', { scope: 'allowed' });
  assert.equal(client.events.length, 1);
  assert.deepEqual(other.events, []);
});

test('Releasing version history wakes its authorized subscriber', async (t) => {
  const allowed = new Subscriber();
  const denied = new Subscriber();
  const session = ({ client }) =>
    client === allowed ? permissions : new Permissions();
  const { replica, service } = await createServer(t, session, {
    strategy: { article: 'versioned' },
  });
  const root = { id: 'book', entity: 'article' };
  const [revision] = (
    await replica.mutate([
      { ...root, op: 'revise', fields: { title: 'Book' }, sync: true },
    ])
  ).filter((view) => view.resource);
  await replica.mutate([{ ...root, op: 'policy', sync: false }]);
  await service.api.subscribe({}, { client: allowed });
  await service.api.subscribe({}, { client: denied });
  const before = await service.api.pull({}, { client: allowed });
  assert.deepEqual(before.records, []);
  await replica.mutate([{ ...root, op: 'policy', sync: true }]);
  await until(() => allowed.events.length === 1);
  assert.deepEqual(denied.events, []);
  const after = await service.api.pull(before, { client: allowed });
  assert.deepEqual(
    after.records.map(({ id }) => id),
    [revision.id],
  );
});

test('SyncService: hidden changes preserve visible wakeups', async (t) => {
  const client = new Subscriber();
  const permissions = new Permissions([
    { scopes: ['allowed'], operations: ['read', 'sync'] },
  ]);
  const { service, replica } = await createServer(t, () => permissions);
  const observable = replica.observable.bind(replica);
  const started = Promise.withResolvers();
  const resume = Promise.withResolvers();
  replica.observable = async (changes, grant) => {
    if (changes[0].scope === 'hidden') {
      started.resolve();
      await resume.promise;
    }
    return observable(changes, grant);
  };
  await service.api.subscribe({}, { client });
  try {
    await message(replica, 'hidden', 'hidden', { scope: 'hidden' });
    await started.promise;
    await message(replica, 'visible', 'visible', { scope: 'allowed' });
    await until(() => client.events.length === 1);
    assert.deepEqual(client.events, [{ name: 'sync/changed', data: null }]);
  } finally {
    resume.resolve();
  }
});

test('SyncService: new selections reconcile tombstones', async (t) => {
  const a = { client: new Subscriber() };
  const b = { client: new Subscriber() };
  const selected = (scopes) =>
    new Permissions([{ scopes, operations: ['read', 'sync'] }]);
  let aGrant = selected(['alpha']);
  const bGrant = selected(['beta']);
  const session = ({ client }) => (client === a.client ? aGrant : bGrant);
  const { replica, service } = await createServer(t, session);
  await message(replica, 'alpha', 'a', { scope: 'alpha' });
  await message(replica, 'beta', 'b', { scope: 'beta' });
  await message(replica, 'local', 'private', { scope: 'beta', sync: false });
  const pull = (context, cursor) => service.api.pull(cursor, context);
  const first = await pull(a);
  const second = await pull(b);
  const ids = (page) => page.records.map(({ id }) => id);
  assert.deepEqual(ids(first), ['alpha']);
  assert.deepEqual(ids(second), ['beta']);
  await replica.mutate([
    { op: 'delete', entity: 'message', id: 'beta', scope: 'beta' },
  ]);
  const previous = { source: first.source, cursor: first.cursor };
  const unchanged = await pull(a, previous);
  assert.deepEqual(ids(unchanged), []);
  aGrant.revoke();
  aGrant = selected(['beta']);
  const changed = await pull(a, {
    source: unchanged.source,
    cursor: unchanged.cursor,
  });
  assert.deepEqual(ids(changed), ['beta']);
  assert.equal(changed.records[0].deleted, true);
  aGrant.revoke();
  aGrant = new Permissions();
  const revoked = await pull(a, {
    source: changed.source,
    cursor: changed.cursor,
  });
  assert.deepEqual(ids(revoked), []);
});

test('SyncService: stale grants deny reads and writes', async (t) => {
  const context = { client: new Subscriber() };
  let entered = Promise.withResolvers();
  let release = Promise.withResolvers();
  let grant = new Permissions([{ operations: ['read', 'write', 'sync'] }]);
  const pause = async () => {
    entered.resolve();
    await release.promise;
  };
  const { replica, service } = await createServer(t, () => grant, undefined, {
    async validate(record, previous, authenticated) {
      assert.equal(authenticated, context);
      assert.equal(record.id, 'incoming');
      assert.equal(previous, null);
      await pause();
      return true;
    },
  });
  await message(replica, 'visible', 'before');
  const exchange = replica.exchange.bind(replica);
  const reading = t.mock.method(replica, 'exchange', async (...args) => {
    const page = await exchange(...args);
    await pause();
    return page;
  });
  const pulling = service.api.pull({}, context);
  const rejected = assert.rejects(pulling, { code: 409 });
  await entered.promise;
  grant.revoke();
  release.resolve();
  await rejected;
  reading.mock.restore();
  grant = new Permissions([{ operations: ['write', 'sync'] }]);
  const source = await openReplica(t);
  await message(source, 'incoming', 'from source');
  const records = await exported(source);
  entered = Promise.withResolvers();
  release = Promise.withResolvers();
  const pushing = service.api.push({ records }, context);
  const refused = assert.rejects(pushing, { code: 409 });
  await entered.promise;
  grant.revoke();
  release.resolve();
  await refused;
  assert.equal(await replica.get('incoming'), null);
  assert.equal(replica.position, 1);
});

test('SyncService: atomic inbound validation and local policy', async (t) => {
  const accepted = new Subscriber();
  const grant = new Permissions([
    { scopes: ['allowed'], operations: ['write', 'sync'] },
    { operations: ['read', 'sync'] },
  ]);
  const session = ({ client }) => (client === accepted ? grant : null);
  const { replica, service } = await createServer(t, session, undefined, {
    relay: false,
  });
  const source = await openReplica(t);
  await message(source, 'good', 'incoming', { scope: 'allowed' });
  await message(source, 'bad', 'forbidden', { scope: 'denied' });
  const wire = await exported(source);
  const good = wire.find(({ id }) => id === 'good');
  const bad = wire.find(({ id }) => id === 'bad');
  const context = { client: accepted };
  await assert.rejects(
    service.api.push({ records: [good, bad] }, context),
    /denied/,
  );
  assert.equal(replica.position, 0);
  assert.equal(await replica.get('good'), null);
  await assert.rejects(service.api.push({ records: 'x' }, context), {
    code: 400,
  });
  await assert.rejects(
    service.api.push({ records: Array(33).fill(good) }, context),
    { code: 400 },
  );
  await assert.rejects(
    service.api.push({ records: [good] }, { client: new Subscriber() }),
    { code: 403 },
  );
  const result = await service.api.push(
    { records: [{ ...good, sync: true }] },
    context,
  );
  assert.deepEqual(result, { accepted: true, applied: 1 });
  assert.equal((await replica.get('good')).content, 'incoming');
  assert.deepEqual((await service.api.pull({}, context)).records, []);
});
