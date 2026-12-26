'use strict';

const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { resolve } = require('node:path');
const test = require('node:test');

const { generateKeys, open, Permissions, registerStorage } = require('..');
const { ROUTES } = require('../test/utils/metacom.js');
const { METACOM_PATH } = process.env;
const { Metacom, Server } = require(
  METACOM_PATH ? resolve(METACOM_PATH) : 'metacom',
);

const checkRecords = async (connection, permissions, local, remote) => {
  const rules = [{ scope: 'room', read: true, write: true }];
  await local.sync.attach(connection, {
    token: permissions.grant(rules),
    access: Permissions.local(rules),
    mode: 'manual',
  });
  const id = await local.insert({ text: 'hello' }, { scope: 'room' });
  await local.sync.sync();
  assert.deepEqual(await remote.get(id), { text: 'hello' });
  await remote.update(id, { received: true });
  await local.sync.sync();
  assert.deepEqual(await local.get(id), { text: 'hello', received: true });
  await local.sync.detach();
};

const checkBinary = async (connection, permissions, local, target) => {
  const { secretKey: key } = await generateKeys('data');
  const rules = [{ namespace: 'media', read: true, write: true }];
  const peer = () => ({
    connection,
    token: permissions.grant(rules, { cipher: key }),
    access: Permissions.local(rules),
    key,
  });
  // Span several chunks and end in a partial frame.
  const bytes = Uint8Array.from({ length: 2 ** 21 + 123 }, (_, i) => i % 251);
  const draft = await local.binary.open({ namespace: 'media' });
  let ref;
  try {
    await draft.write(bytes, 0);
    ref = await draft.seal();
  } finally {
    await draft.close();
  }
  assert.deepEqual(await local.sync.upload(ref, peer()), ref);
  assert.deepEqual(await target.sync.download(ref, peer()), ref);
  const reader = await target.binary.openSealed(ref);
  try {
    assert.deepEqual(await reader.read(0, bytes.length), bytes);
  } finally {
    await reader.close();
  }
};

test('GlobalStorage over Metacom WebSocket', { timeout: 30000 }, async (t) => {
  const server = new Server(
    { console },
    { host: '127.0.0.1', port: 0, protocol: 'http', generateId: randomUUID },
  );
  await server.listen();
  const binary = { chunkSize: 256 * 1024 };
  const stores = [];
  let connection = null;
  let service = null;
  t.after(async () => {
    connection?.close();
    await server.close();
    await service?.close();
    await Promise.all(stores.map((store) => store.close()));
  });
  for (let i = 0; i < 3; i++) stores.push(await open({ memory: true, binary }));
  const [local, remote, target] = stores;
  const permissions = new Permissions();
  service = registerStorage(server, remote, { permissions, methods: ROUTES });
  const { port } = server.httpServer.address();
  connection = await Metacom.connect(`ws://127.0.0.1:${port}/`);
  await checkRecords(connection, permissions, local, remote);
  await checkBinary(connection, permissions, local, target);
  await service.close();
  // The client still has its loaded stub. A removed route must be absent.
  const routes = connection.api[service.unit];
  await assert.rejects(routes.boundary({}), { code: 404 });
});
