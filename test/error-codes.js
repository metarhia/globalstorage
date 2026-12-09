'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { open, Permissions, registerStorage } = require('..');
const { codedError } = require('../lib/format.js');
const { generateKeys, sealBytes, openBytes } = require('..');
const { openFiles } = require('../lib/fsi-node.js');
const { Connection, createHost, ROUTES } = require('./utils/metacom.js');
const { useTemp } = require('./utils/temp.js');

const general = [{ read: true, write: true, delete: true }];

const serve = (storage) => {
  const units = {};
  const permissions = new Permissions();
  const host = createHost(units);
  const service = registerStorage(host, storage, {
    permissions,
    methods: ROUTES,
  });
  const socket = new Connection(units);
  socket.open();
  const call = async (method, args) => {
    await socket.load('globalstorage');
    const token = permissions.grant(general);
    return socket.api.globalstorage[method]({ token, ...args });
  };
  const close = async () => {
    socket.close();
    await service.close();
  };
  return { call, close };
};

const sealed = async (storage, bytes) => {
  const draft = await storage.binary.open({ namespace: 'media' });
  await draft.write(new Uint8Array(bytes), 0);
  const reference = await draft.seal();
  await draft.close();
  return reference;
};

test('a missing binary is ENOTFOUND and 404 on the route', async (t) => {
  const storage = await open({ memory: true });
  t.after(() => storage.close());
  const server = serve(storage);
  t.after(() => server.close());
  const reference = await sealed(storage, [1, 2, 3]);
  await storage.binary.remove(reference);
  await assert.rejects(storage.binary.openSealed(reference), {
    code: 'ENOTFOUND',
  });
  await assert.rejects(server.call('manifest', { reference }), { code: 404 });
});

test('a busy binary is EBUSY and 423 on the route', async (t) => {
  const storage = await open({ memory: true });
  t.after(() => storage.close());
  const server = serve(storage);
  t.after(() => server.close());
  const reference = await sealed(storage, [1, 2, 3]);
  const reader = await storage.binary.openSealed(reference);
  await assert.rejects(storage.binary.remove(reference), { code: 'EBUSY' });
  // The service reports the failure the library raises while a reader is open
  storage.binary.manifest = (ref) => storage.binary.remove(ref);
  await assert.rejects(server.call('manifest', { reference }), { code: 423 });
  await reader.close();
});

test('closed and sealed drafts name their state', async (t) => {
  const storage = await open({ memory: true });
  t.after(() => storage.close());
  const draft = await storage.binary.open({ namespace: 'media' });
  await draft.write(Uint8Array.of(1, 2, 3), 0);
  await draft.seal();
  await assert.rejects(draft.write(Uint8Array.of(4), 0), {
    code: 'EIMMUTABLE',
  });
  await draft.close();
  await assert.rejects(draft.write(Uint8Array.of(4), 0), { code: 'ECLOSED' });
});

test('a second owner of one Node root is EBUSY', async (t) => {
  const root = await useTemp(t);
  const files = await openFiles(root);
  t.after(() => files.close());
  await assert.rejects(openFiles(root), { code: 'EBUSY' });
});

test('a tampered encrypted frame is ECIPHER', async () => {
  const { secretKey } = await generateKeys('data');
  const frame = await sealBytes(secretKey, Uint8Array.of(1, 2, 3), 'test');
  assert.deepEqual(
    await openBytes(secretKey, frame, 'test'),
    Uint8Array.of(1, 2, 3),
  );
  frame[frame.length - 1] ^= 1;
  await assert.rejects(openBytes(secretKey, frame, 'test'), {
    code: 'ECIPHER',
  });
});

test('closed storage and deleted views have codes', async () => {
  const storage = await open({ memory: true });
  const id = await storage.insert({ title: 'Note' });
  const record = await storage.record(id);
  await storage.delete(id);
  assert.throws(() => (record.title = 'Draft'), { code: 'ENOTFOUND' });
  await storage.close();
  await assert.rejects(storage.insert({ title: 'Late' }), { code: 'ECLOSED' });
});

test('routes send a fixed message for operational errors', async (t) => {
  const storage = await open({ memory: true });
  t.after(() => storage.close());
  const server = serve(storage);
  t.after(() => server.close());
  const reference = await sealed(storage, [1, 2, 3]);
  const detail = 'record 3f2c in /srv/data/records';
  storage.binary.manifest = () => {
    throw codedError('ECONFLICT', detail);
  };
  await assert.rejects(server.call('manifest', { reference }), {
    code: 409,
    message: 'Conflict',
  });
  storage.binary.manifest = () => {
    throw codedError('EACCESS', detail);
  };
  await assert.rejects(server.call('manifest', { reference }), {
    code: 403,
    message: 'Access denied',
  });
});

test('routes hide the detail of every other failure', async (t) => {
  const storage = await open({ memory: true });
  t.after(() => storage.close());
  const server = serve(storage);
  t.after(() => server.close());
  const reference = await sealed(storage, [1, 2, 3]);
  const detail = 'record 3f2c in /srv/data/records';
  const failures = [
    codedError('ECORRUPT', detail),
    codedError('EKEY', detail),
    new TypeError(detail),
    new Error(detail),
  ];
  for (const failure of failures) {
    storage.binary.manifest = () => {
      throw failure;
    };
    await assert.rejects(server.call('manifest', { reference }), (error) => {
      assert.equal(error.code, 500);
      assert.equal(error.message, 'Request failed');
      assert.equal(error.cause, failure);
      return true;
    });
  }
});
