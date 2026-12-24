'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { open, Permissions, registerStorage, generateKeys } = require('..');
const { SYNC_STORAGE } = require('../lib/sync.js');
const { binaryIdentity } = require('../lib/binary.js');
const { logicalRevision } = require('../lib/records.js');
const { revisionId, versionId } = require('../lib/revisions.js');
const { Connection, createHost, ROUTES } = require('./utils/metacom.js');
const { createUnlockKey, shareDataKey } = require('./utils/keys.js');
const { isPending, isSettled } = require('./utils/owner.js');

const rules = [{ read: true, write: true, delete: true }];
const media = [{ namespace: 'secret', read: true, write: true }];
const schema = {
  entities: {
    Note: { text: 'string' },
    Secret: { strategy: 'mutable', encrypt: 'data' },
    Diary: { strategy: 'versioned', encrypt: 'data' },
  },
};
const binary = { encryption: { secret: 'media' }, chunkSize: 4 };

const serve = (storage) => {
  const units = {};
  const permissions = new Permissions();
  const service = registerStorage(createHost(units), storage, {
    permissions,
    methods: ROUTES,
  });
  const socket = new Connection(units);
  socket.open();
  const load = () => socket.load('globalstorage');
  const call = async (method, args, grant = {}) => {
    await load();
    const token = permissions.grant([...rules, ...media], grant);
    return socket.api.globalstorage[method]({ token, ...args });
  };
  const connect = (grant = {}) => {
    const connection = new Connection(units);
    connection.open();
    const token = permissions.grant([...rules, ...media], grant);
    const access = Permissions.local([...rules, ...media]);
    return { connection, token, access };
  };
  const close = async () => {
    socket.close();
    await service.close();
  };
  return { load, call, connect, close, service, units };
};

const sealed = async (storage, namespace, bytes) => {
  const draft = await storage.binary.open({ namespace });
  await draft.write(Uint8Array.from(bytes), 0);
  const reference = await draft.seal();
  await draft.close();
  return reference;
};

const openProtected = async (unlockKey) => {
  const storage = await open({ memory: true, schema, binary, unlockKey });
  await shareDataKey(storage);
  await storage.keys.loadOrCreate('media', 'data');
  return storage;
};

test('routes answer 423 at once while locked', async (t) => {
  const unlockKey = await createUnlockKey();
  const storage = await openProtected(unlockKey);
  t.after(() => storage.close());
  const server = serve(storage);
  await storage.insert({ text: 'hidden' }, { entity: 'Secret' });
  const reference = await sealed(storage, 'secret', [1, 2, 3, 4, 5]);
  const manifest = await storage.binary.manifest(reference);
  // Loading the API is not part of a route's answer
  await server.load();
  await storage.keys.lock();
  const locked = { code: 423, message: 'Storage is locked' };
  const calls = [
    () => server.call('exportPage', {}),
    () => server.call('readRanges', { reference, ranges: [], streamId: 1 }),
    () => server.call('prepare', { reference, manifest }),
    () => server.call('finish', { reference }),
  ];
  for (const call of calls) {
    const calling = call();
    assert.equal(await isSettled(calling), true);
    await assert.rejects(calling, locked);
  }
  const closing = server.close();
  assert.equal(await isSettled(closing), true);
  await closing;
});

test('a pull pauses on a locked import and resumes once', async (t) => {
  const unlockKey = await createUnlockKey();
  const local = await openProtected(unlockKey);
  const remote = await open({ memory: true, schema });
  await shareDataKey(remote);
  const server = serve(remote);
  t.after(async () => {
    await local.close();
    await server.close();
    await remote.close();
  });
  const ids = [];
  for (let i = 0; i < 3; i++) {
    ids.push(await remote.insert({ text: `n${i}` }, { entity: 'Note' }));
    ids.push(await remote.insert({ text: `s${i}` }, { entity: 'Secret' }));
  }
  await local.keys.lock();
  const { connection, token, access } = server.connect();
  t.after(() => connection.close());
  const options = { token, peer: 'remote', mode: 'manual', access };
  await local.sync.attach(connection, options);
  const syncing = local.sync.sync();
  assert.equal(await isPending(syncing, 30), true);
  assert.ok(local.generation < ids.length);
  await local.keys.unlock(unlockKey);
  await syncing;
  for (let i = 0; i < 3; i++) {
    assert.deepEqual(await local.get(ids[2 * i]), { text: `n${i}` });
    assert.deepEqual(await local.get(ids[2 * i + 1]), { text: `s${i}` });
  }
  assert.equal(local.generation, ids.length);
  await local.sync.sync();
  assert.equal(local.generation, ids.length);
  await local.sync.detach();
});

test('a push pauses on a locked export and resumes', async (t) => {
  const unlockKey = await createUnlockKey();
  const local = await openProtected(unlockKey);
  const remote = await open({ memory: true, schema });
  await shareDataKey(remote);
  const server = serve(remote);
  t.after(async () => {
    await local.close();
    await server.close();
    await remote.close();
  });
  const secret = await local.insert({ text: 'hidden' }, { entity: 'Secret' });
  await local.keys.lock();
  const { connection, token, access } = server.connect();
  t.after(() => connection.close());
  const options = { token, peer: 'remote', mode: 'manual', access };
  await local.sync.attach(connection, options);
  const syncing = local.sync.sync();
  assert.equal(await isPending(syncing, 30), true);
  assert.equal(await remote.has(secret), false);
  await local.keys.unlock(unlockKey);
  await syncing;
  assert.deepEqual(await remote.get(secret), { text: 'hidden' });
  await local.sync.detach();
});

test('a download into a locked namespace pauses and resumes', async (t) => {
  const unlockKey = await createUnlockKey();
  const local = await openProtected(unlockKey);
  const remote = await open({ memory: true });
  const server = serve(remote);
  t.after(async () => {
    await local.close();
    await server.close();
    await remote.close();
  });
  const bytes = Array.from({ length: 10 }, (_, i) => i + 1);
  const reference = await sealed(remote, 'secret', bytes);
  const [unit] = Object.values(server.units);
  const readRanges = unit.readRanges;
  const hold = { reached: Promise.withResolvers(), gate: null };
  hold.gate = Promise.withResolvers();
  let ranges = 0;
  unit.readRanges = async (...args) => {
    if (++ranges === 1) {
      hold.reached.resolve();
      await hold.gate.promise;
    }
    return readRanges(...args);
  };
  const peer = server.connect();
  t.after(() => peer.connection.close());
  const downloading = local.sync.download(reference, peer);
  await hold.reached.promise;
  await local.keys.lock();
  hold.gate.resolve();
  assert.equal(await isPending(downloading, 30), true);
  await local.keys.unlock(unlockKey);
  assert.deepEqual(await downloading, reference);
  const reader = await local.binary.openSealed(reference);
  assert.deepEqual(await reader.read(0, bytes.length), Uint8Array.from(bytes));
  await reader.close();
});

// A read filter runs after the page decrypted its records: it locks the
// store once, the first time it meets the entity
const lockingFilter = (storage, entity) => {
  const locked = Promise.withResolvers();
  let isLocked = false;
  const filter = async (meta) => {
    if (meta.entity === entity && !isLocked) {
      isLocked = true;
      await storage.keys.lock();
      locked.resolve();
    }
    return true;
  };
  return { filter, locked: locked.promise };
};

test('an export page decrypted before a lock is not served', async (t) => {
  const unlockKey = await createUnlockKey();
  const storage = await openProtected(unlockKey);
  t.after(() => storage.close());
  const server = serve(storage);
  t.after(() => server.close());
  await storage.insert({ text: 'hidden' }, { entity: 'Secret' });
  const { filter } = lockingFilter(storage, 'Secret');
  const page = server.call('exportPage', { cursor: null }, { filter });
  await assert.rejects(page, { code: 423, message: 'Storage is locked' });
  assert.equal(storage.keys.state, 'locked');
});

test('a push does not send a page decrypted before a lock', async (t) => {
  const unlockKey = await createUnlockKey();
  const local = await openProtected(unlockKey);
  const remote = await open({ memory: true, schema });
  await shareDataKey(remote);
  const server = serve(remote);
  t.after(async () => {
    await local.close();
    await server.close();
    await remote.close();
  });
  const secret = await local.insert({ text: 'hidden' }, { entity: 'Secret' });
  const { connection, token } = server.connect();
  t.after(() => connection.close());
  const { filter, locked } = lockingFilter(local, 'Secret');
  const access = Permissions.local([...rules, ...media], { filter });
  const options = { token, peer: 'remote', mode: 'manual', access };
  await local.sync.attach(connection, options);
  const syncing = local.sync.sync();
  await locked;
  assert.equal(await isPending(syncing, 30), true);
  assert.equal(local.keys.state, 'locked');
  assert.equal(await remote.has(secret), false);
  await local.keys.unlock(unlockKey);
  await syncing;
  assert.deepEqual(await remote.get(secret), { text: 'hidden' });
  await local.sync.detach();
});

test('revision nodes decrypted before a lock are not sent', async (t) => {
  const unlockKey = await createUnlockKey();
  const local = await openProtected(unlockKey);
  const remote = await open({ memory: true, schema });
  await shareDataKey(remote);
  const server = serve(remote);
  t.after(async () => {
    await local.close();
    await server.close();
    await remote.close();
  });
  const id = await local.insert({ text: 'hidden' }, { entity: 'Diary' });
  const { records } = local[SYNC_STORAGE];
  const readNode = records.readNode;
  const locked = Promise.withResolvers();
  let isLocked = false;
  records.readNode = async (...args) => {
    const node = await readNode.apply(records, args);
    if (!isLocked) {
      isLocked = true;
      await local.keys.lock();
      locked.resolve();
    }
    return node;
  };
  const { connection, token, access } = server.connect();
  t.after(() => connection.close());
  const options = { token, peer: 'remote', mode: 'manual', access };
  await local.sync.attach(connection, options);
  const syncing = local.sync.sync();
  await locked.promise;
  assert.equal(await isPending(syncing, 30), true);
  assert.equal(local.keys.state, 'locked');
  assert.equal(await remote.has(id), false);
  await local.keys.unlock(unlockKey);
  await syncing;
  assert.deepEqual(await remote.get(id), { text: 'hidden' });
  await local.sync.detach();
});

test('a download waits for unlock outside its download lock', async (t) => {
  const unlockKey = await createUnlockKey();
  const local = await openProtected(unlockKey);
  const remote = await open({ memory: true });
  const server = serve(remote);
  t.after(async () => {
    await local.close();
    await server.close();
    await remote.close();
  });
  const bytes = [1, 2, 3, 4, 5];
  const reference = await sealed(remote, 'secret', bytes);
  const peer = server.connect();
  t.after(() => peer.connection.close());
  await local.keys.lock();
  const downloading = local.sync.download(reference, peer);
  assert.equal(await isPending(downloading, 30), true);
  const { files } = local[SYNC_STORAGE];
  const key = `sync:download:secret:${binaryIdentity(reference)}`;
  const signal = AbortSignal.timeout(1000);
  const free = await files.lock(key, 'exclusive', () => true, { signal });
  assert.equal(free, true);
  await local.keys.unlock(unlockKey);
  assert.deepEqual(await downloading, reference);
});

test('a transfer keys its signal by the cipher policy', async (t) => {
  const unlockKey = await createUnlockKey();
  const encryption = { secret: 'media' };
  const options = { encryption, chunkSize: 4 };
  const storage = await open({ memory: true, binary: options, unlockKey });
  t.after(() => storage.close());
  await storage.keys.loadOrCreate('media', 'data');
  // The cipher reads the policy object once, at open
  delete encryption.secret;
  encryption.plain = 'media';
  const { binarySession } = storage[SYNC_STORAGE];
  assert.equal(binarySession('secret'), storage.keys.session.signal);
  assert.equal(binarySession('plain'), null);
  const reference = await sealed(storage, 'secret', [1, 2, 3]);
  assert.equal(reference.namespace, 'secret');
  await storage.keys.lock();
  await assert.rejects(storage.binary.openSealed(reference, { wait: false }), {
    code: 'ELOCKED',
  });
});

// Locks the store once while the transport encrypts a page that holds the
// text: the lock resolves before the encryption returns
const lockInTransport = (t, storage, key, text) => {
  const { subtle } = globalThis.crypto;
  const encrypt = subtle.encrypt;
  const locked = Promise.withResolvers();
  let isLocked = false;
  subtle.encrypt = async function (params, used, bytes) {
    const sealed = await encrypt.call(this, params, used, bytes);
    const plain = new TextDecoder().decode(bytes);
    if (used === key && !isLocked && plain.includes(text)) {
      isLocked = true;
      await storage.keys.lock();
      locked.resolve();
    }
    return sealed;
  };
  t.after(() => {
    subtle.encrypt = encrypt;
  });
  return locked.promise;
};

const sealedPush = async (t, entity) => {
  const unlockKey = await createUnlockKey();
  const local = await openProtected(unlockKey);
  const remote = await open({ memory: true, schema });
  await shareDataKey(remote);
  const server = serve(remote);
  t.after(async () => {
    await local.close();
    await server.close();
    await remote.close();
  });
  const id = await local.insert({ text: 'hidden' }, { entity });
  const { secretKey: key } = await generateKeys('data');
  const { connection, token, access } = server.connect({ cipher: key });
  t.after(() => connection.close());
  const locked = lockInTransport(t, local, key, 'hidden');
  const options = { token, key, peer: 'remote', mode: 'manual', access };
  await local.sync.attach(connection, options);
  const syncing = local.sync.sync();
  await locked;
  assert.equal(await isPending(syncing, 30), true);
  assert.equal(local.keys.state, 'locked');
  assert.equal(await remote.has(id), false);
  await local.keys.unlock(unlockKey);
  await syncing;
  assert.deepEqual(await remote.get(id), { text: 'hidden' });
  await local.sync.detach();
};

test('a sealed push sends no records encrypted after a lock', (t) =>
  sealedPush(t, 'Secret'));

test('a sealed push sends no revision nodes encrypted after a lock', (t) =>
  sealedPush(t, 'Diary'));

// A relay keeps the sealed replies it carries and answers a later call
// of the same route with one of them
const relayed = async (connection) => {
  await connection.load('globalstorage');
  const api = connection.api.globalstorage;
  const relay = { replay: false };
  for (const method of ['importPage', 'exportPage']) {
    const forward = api[method];
    let kept = null;
    api[method] = async (args, options) => {
      if (relay.replay && kept !== null) return kept;
      kept = await forward(args, options);
      return kept;
    };
  }
  return relay;
};

test('a relay cannot answer a sealed call with an older reply', async (t) => {
  const local = await open({ memory: true, schema });
  const remote = await open({ memory: true, schema });
  const server = serve(remote);
  t.after(async () => {
    await local.close();
    await server.close();
    await remote.close();
  });
  const { secretKey: key } = await generateKeys('data');
  const { connection, token, access } = server.connect({ cipher: key });
  t.after(() => connection.close());
  const relay = await relayed(connection);
  const options = { token, key, peer: 'remote', mode: 'manual', access };
  await local.sync.attach(connection, options);
  const first = await local.insert({ text: 'a' }, { entity: 'Note' });
  await local.sync.sync();
  // The push of the next record gets the acknowledgement of the first
  const next = await local.insert({ text: 'b' }, { entity: 'Note' });
  relay.replay = true;
  await assert.rejects(local.sync.sync(), { code: 'ECIPHER' });
  relay.replay = false;
  await local.sync.sync();
  assert.equal(await remote.has(first), true);
  assert.equal(await remote.has(next), true);
  // A pull gets the page of another request
  const later = await remote.insert({ text: 'c' }, { entity: 'Note' });
  relay.replay = true;
  await assert.rejects(local.sync.sync(), { code: 'ECIPHER' });
  relay.replay = false;
  await local.sync.sync();
  assert.equal(await local.has(later), true);
  await local.sync.detach();
});

// What a reader of the files computes from a guessed state
const plainRevision = async (storage, id) => {
  const { records } = storage[SYNC_STORAGE];
  const { meta, state } = await records.read(id);
  const [head] = meta.heads;
  if (!head) return [meta.revision, await logicalRevision(meta, state)];
  const node = await records.readNode(id, head, meta);
  const { schema: version, clock, digest } = node;
  const plain = clock
    ? await versionId(meta, version, clock, digest)
    : await revisionId(meta, node);
  return [head, plain];
};

test('a guess of an encrypted record cannot be checked', async (t) => {
  const encrypt = 'data';
  const entities = {
    Mutable: { encrypt },
    Immutable: { strategy: 'immutable', encrypt },
    History: { strategy: 'versioned', encrypt },
    Snapshot: { strategy: 'versioned', sync: 'snapshot', encrypt },
    Open: { strategy: 'versioned' },
  };
  const storage = await open({ memory: true, schema: { entities } });
  t.after(() => storage.close());
  await shareDataKey(storage);
  for (const entity of Object.keys(entities)) {
    const id = await storage.insert({ pin: 4821 }, { entity });
    const [stored, plain] = await plainRevision(storage, id);
    assert.equal(stored === plain, entity === 'Open', entity);
  }
});

test('one data key gives one revision, also after a rotation', async (t) => {
  const entities = { Vote: { strategy: 'immutable', encrypt: 'data' } };
  const options = { memory: true, schema: { entities } };
  const storages = await Promise.all([1, 2, 3].map(() => open(options)));
  t.after(() => Promise.all(storages.map((storage) => storage.close())));
  const [first, rotated, foreign] = storages;
  await shareDataKey(first);
  await shareDataKey(rotated);
  await rotated.keys.rotate('data');
  await foreign.keys.loadOrCreate('data', 'data');
  const revisions = [];
  for (const storage of storages) {
    await storage.insert({ choice: 'no' }, { id: 'vote', entity: 'Vote' });
    revisions.push((await storage.metadata('vote')).revision);
    assert.deepEqual(await storage.get('vote'), { choice: 'no' });
  }
  assert.equal(revisions[0], revisions[1]);
  assert.notEqual(revisions[0], revisions[2]);
});
