'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { open, Permissions, registerStorage, generateKeys } = require('..');
const {
  Connection,
  until,
  createHost,
  ROUTES,
  BINARY_ROUTES,
} = require('./utils/metacom.js');
const rules = [{ scope: 'room', read: true, write: true, delete: true }];

const serve = (db) => {
  const units = {};
  const permissions = new Permissions();
  const service = registerStorage(createHost(units), db, {
    permissions,
    methods: ROUTES,
  });
  const connect = () => {
    const socket = new Connection(units);
    const token = permissions.grant(rules);
    socket.open();
    return {
      socket,
      options: {
        token,
        peer: 'test-node',
        mode: 'manual',
        access: Permissions.local(rules),
      },
    };
  };
  return { connect, service, permissions, units };
};

test('one uplink binds its token to the connection', async (t) => {
  const [local, remote] = await Promise.all([
    open({ memory: true }),
    open({ memory: true }),
  ]);
  const server = serve(remote);
  const { socket, options } = server.connect();
  t.after(async () => {
    await local.close();
    server.service.close();
    await remote.close();
  });
  await local.sync.attach(socket, options);
  await assert.rejects(local.sync.attach(socket, options), {
    code: 'EATTACHED',
  });
  const id = await local.insert({ message: 'hello' }, { scope: 'room' });
  const hidden = await local.insert(
    { message: 'private' },
    { scope: 'room', sync: 'local' },
  );
  await local.sync.sync();
  assert.deepEqual(await remote.get(id), { message: 'hello' });
  assert.equal(await remote.has(hidden), false);
  await remote.update(id, { reply: true });
  await local.sync.sync();
  assert.deepEqual(await local.get(id), { message: 'hello', reply: true });
  const verify = async (meta) => {
    assert.deepEqual(await local.get(meta.id), await remote.get(meta.id));
    return local.sync.confirmed(meta);
  };
  assert.equal(await local.evict(id, { remoteAvailable: verify }), true);
  assert.equal(await local.has(id), false);
  await local.sync.sync();
  assert.deepEqual(await local.get(id), { message: 'hello', reply: true });
  await remote.delete(id);
  await local.sync.sync();
  assert.equal(await local.has(id), false);
  socket.close();
  assert.equal(server.permissions.revoke(options.token), false);
  await local.sync.detach();
});

test('reset reconciles eligible offline records', async (t) => {
  const local = await open({ memory: true });
  const remote = await open({ memory: true });
  const replacement = await open({ memory: true });
  t.after(async () => {
    await local.close();
    await remote.close();
    await replacement.close();
  });
  const original = serve(remote).connect();
  const trusted = { ...original.options, verify: async () => true };
  await local.sync.attach(original.socket, trusted);
  const id = await local.insert({ online: true }, { scope: 'room' });
  const hidden = await local.insert(
    { value: 'local' },
    { scope: 'room', sync: 'local' },
  );
  await local.sync.sync();
  await local.sync.detach();
  original.socket.close();
  const successor = serve(replacement);
  const next = successor.connect();
  const denied = await local.sync.attach(next.socket, next.options);
  assert.deepEqual(denied, { status: 'suspended', reason: 'identity' });
  await local.sync.detach();
  await assert.rejects(local.sync.attach(next.socket, next.options), {
    code: 403,
  });
  const admitted = successor.connect();
  await local.sync.attach(admitted.socket, {
    ...admitted.options,
    verify: async () => true,
  });
  await local.sync.sync();
  assert.equal(await replacement.has(id), true);
  assert.equal(await replacement.has(hidden), false);
  assert.equal(await local.has(hidden), true);
});

test('an idle subscriber wakes when its grant retires', async (t) => {
  const local = await open({ memory: true });
  const remote = await open({ memory: true });
  const server = serve(remote);
  const { socket, options } = server.connect();
  t.after(async () => {
    await local.close();
    server.service.close();
    await remote.close();
  });
  await local.sync.attach(socket, options);
  const next = Promise.withResolvers();
  socket.api.globalstorage.on('change', next.resolve);
  assert.equal(server.permissions.revoke(options.token), true);
  assert.deepEqual(await next.promise, {});
});

test('a binary peer exposes only the shared transfer methods', async (t) => {
  const storage = await open({ memory: true });
  t.after(() => storage.close());
  const permissions = new Permissions();
  let methods;
  const host = {
    register(unit, api) {
      assert.equal(unit, 'peerbinary');
      methods = api;
      return () => {};
    },
  };
  const service = registerStorage(host, storage, {
    unit: 'peerbinary',
    binaryOnly: true,
    permissions,
    methods: BINARY_ROUTES,
  });
  t.after(() => service.close());
  assert.deepEqual(Object.keys(methods).sort(), [
    'finish',
    'manifest',
    'prepare',
    'readRanges',
    'release',
    'writeRanges',
  ]);
});

test('sealed ranges cross chunks on one encrypted stream', async (t) => {
  const binary = { chunkSize: 4 };
  const [source, remote, target] = await Promise.all(
    [0, 1, 2].map(() => open({ memory: true, binary })),
  );
  const server = serve(remote);
  t.after(async () => {
    await server.service.close();
    await Promise.all([source, remote, target].map((db) => db.close()));
  });
  const rules = [{ namespace: 'media', read: true, write: true }];
  const { secretKey: key } = await generateKeys('data');
  const bytes = Uint8Array.from({ length: 10 }, (_, i) => i + 1);
  const draft = await source.binary.open({ namespace: 'media' });
  await draft.write(bytes, 0);
  const ref = await draft.seal();
  await draft.close();
  const peer = () => {
    const connection = new Connection(server.units);
    connection.open();
    t.after(() => connection.close());
    const token = server.permissions.grant(rules, { cipher: key });
    return { connection, token, key, access: Permissions.local(rules) };
  };
  assert.deepEqual(await source.sync.upload(ref, peer()), ref);
  assert.deepEqual(await target.sync.download(ref, peer()), ref);
  const reader = await target.binary.openSealed(ref);
  t.after(() => reader.close());
  assert.deepEqual(await reader.read(0, bytes.length), bytes);
});

test('an interrupted pull resumes after reconnect', async (t) => {
  const [local, remote] = await Promise.all([
    open({ memory: true }),
    open({ memory: true }),
  ]);
  const server = serve(remote);
  t.after(async () => {
    await local.close();
    server.service.close();
    await remote.close();
  });
  const ids = [];
  for (let i = 0; i < 5; i++) {
    ids.push(await remote.insert({ i }, { scope: 'room' }));
  }
  const [unit] = Object.values(server.units);
  const exportPage = unit.exportPage;
  let pages = 0;
  unit.exportPage = (args, ...rest) => {
    if (++pages === 2) throw new Error('Connection dropped');
    return exportPage({ ...args, limit: 2 }, ...rest);
  };
  const first = server.connect();
  await local.sync.attach(first.socket, first.options);
  await assert.rejects(local.sync.sync());
  await local.sync.detach();
  const second = server.connect();
  await local.sync.attach(second.socket, second.options);
  await local.sync.sync();
  const pulls = second.socket.calls.filter((call) =>
    call.method.endsWith('/exportPage'),
  );
  assert.equal(typeof pulls[0].args.cursor?.continuation, 'string');
  for (const id of ids) assert.equal(await local.has(id), true);
  await local.sync.detach();
});

test('a peer exchange closes with its connection', async (t) => {
  const [local, remote] = await Promise.all([
    open({ memory: true }),
    open({ memory: true }),
  ]);
  const server = serve(remote);
  t.after(async () => {
    await local.sync.detach();
    await local.close();
    server.service.close();
    await remote.close();
  });
  const { socket, options } = server.connect();
  const peer = await local.sync.exchange(socket, options);
  assert.equal(peer.status, 'active');
  socket.close();
  await until(() => peer.status === 'detached');
});

test('a sealed uplink pushes record pages', async (t) => {
  const [local, remote] = await Promise.all([
    open({ memory: true }),
    open({ memory: true }),
  ]);
  const server = serve(remote);
  const { socket, options } = server.connect();
  const { secretKey: key } = await generateKeys('data');
  const token = server.permissions.grant(rules, { cipher: key });
  t.after(async () => {
    await local.close();
    server.service.close();
    await remote.close();
  });
  await local.sync.attach(socket, { ...options, token, key });
  const id = await local.insert({ sealed: true }, { scope: 'room' });
  await local.sync.sync();
  assert.deepEqual(await remote.get(id), { sealed: true });
  const pushed = socket.calls.filter((call) =>
    call.method.endsWith('/importPage'),
  );
  assert.equal(pushed.length, 1);
  assert.equal(JSON.stringify(pushed).includes('sealed'), false);
  await local.sync.detach();
});
