'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { open, Permissions, registerStorage, generateKeys } = require('..');
const { SmartContract } = require('..');
const { Connection, createHost, ROUTES } = require('./utils/metacom.js');
const { createUnlockKey } = require('./utils/keys.js');
const { isSettled } = require('./utils/owner.js');

const rules = [{ read: true, write: true, delete: true }];
const schema = {
  entities: {
    Secret: { strategy: 'mutable', encrypt: 'data' },
    Item: { strategy: 'mutable' },
  },
};
const methods = { ...ROUTES, invokeContract: 'public' };
methods.contractEvidence = 'public';

const increment = async (reader, input, context) => {
  const { count } = await reader.get(context.target);
  return { count: count + input };
};

test('contract routes answer 423 at once while locked', async (t) => {
  const unlockKey = await createUnlockKey();
  const remote = await open({ memory: true, schema, unlockKey });
  const local = await open({ memory: true });
  await remote.keys.loadOrCreate('data', 'data');
  const target = await remote.insert({ count: 1 }, { entity: 'Secret' });
  const definition = { name: 'increment', version: 1 };
  const contract = await SmartContract.save(remote, increment, definition);
  const units = {};
  const permissions = new Permissions();
  const service = registerStorage(createHost(units), remote, {
    permissions,
    methods,
    authorizeContract: () => true,
  });
  const { secretKey: key } = await generateKeys('data');
  const connection = new Connection(units);
  connection.open();
  t.after(async () => {
    await local.close();
    connection.close();
    await remote.close();
  });
  const token = permissions.grant(rules, { cipher: key });
  const access = Permissions.local(rules);
  const options = { token, key, peer: 'remote', mode: 'manual', access };
  await local.sync.attach(connection, options);
  await remote.keys.lock();
  const locked = { code: 423, message: 'Storage is locked' };
  const invoking = local.sync.invokeContract({ contract, target, input: 1 });
  assert.equal(await isSettled(invoking), true);
  await assert.rejects(invoking, locked);
  const evidence = local.sync.contractEvidence({
    contract,
    target,
    invocation: crypto.randomUUID(),
    revision: contract,
  });
  assert.equal(await isSettled(evidence), true);
  await assert.rejects(evidence, locked);
  await remote.keys.unlock(unlockKey);
  const done = await local.sync.invokeContract({ contract, target, input: 1 });
  assert.match(done.blinding, /^[0-9a-f]{32}$/);
  assert.equal(done.target, target);
  assert.deepEqual(await remote.get(target), { count: 2 });
  await remote.keys.lock();
  const waiting = local.sync.invokeContract({ contract, target, input: 1 });
  waiting.catch(() => {});
  const closing = service.close();
  assert.equal(await isSettled(closing), true);
  await closing;
  await local.sync.detach();
});

// The calls of a contract are entries of its list
const callCount = async (storage, contract) =>
  (await storage.invocations(contract).head()).seq;

const lastStatus = async (storage, contract) => {
  const log = storage.invocations(contract);
  const { seq } = await log.head();
  const { entries } = await log.read({ after: seq - 1, limit: 1 });
  return entries[0].content.status;
};

test('a procedure cannot veto its failure audit with ELOCKED', async (t) => {
  const unlockKey = await createUnlockKey();
  const storage = await open({ memory: true, schema, unlockKey });
  t.after(() => storage.close());
  await storage.keys.loadOrCreate('data', 'data');
  const target = await storage.insert({ count: 1 }, { entity: 'Secret' });
  const forged = async () => {
    throw Object.assign(new Error('Storage is locked'), { code: 'ELOCKED' });
  };
  const definition = { name: 'forged', version: 1 };
  const hash = await SmartContract.save(storage, forged, definition);
  const contract = await SmartContract.load(storage, hash);
  const before = await callCount(storage, hash);
  await assert.rejects(contract.execute(storage, { target }), {
    code: 'ELOCKED',
  });
  assert.equal(await callCount(storage, hash), before + 1);
  assert.equal(await lastStatus(storage, hash), 'failed');
});

test('a lock during a remote call leaves it unaudited', async (t) => {
  const unlockKey = await createUnlockKey();
  const remote = await open({ memory: true, schema, unlockKey });
  const local = await open({ memory: true });
  await remote.keys.loadOrCreate('data', 'data');
  const target = await remote.insert({ count: 1 }, { entity: 'Secret' });
  const started = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const paused = async (reader, input, context) => {
    const { count } = await reader.get(context.target);
    started.resolve();
    await resume.promise;
    return { count: count + input };
  };
  const definition = { name: 'paused', version: 1 };
  const contract = await SmartContract.save(remote, paused, definition);
  const units = {};
  const permissions = new Permissions();
  const service = registerStorage(createHost(units), remote, {
    permissions,
    methods,
    authorizeContract: () => true,
  });
  const { secretKey: key } = await generateKeys('data');
  const connection = new Connection(units);
  connection.open();
  t.after(async () => {
    await local.sync.detach();
    await local.close();
    connection.close();
    await service.close();
    await remote.close();
  });
  const token = permissions.grant(rules, { cipher: key });
  const access = Permissions.local(rules);
  const options = { token, key, peer: 'remote', mode: 'manual', access };
  await local.sync.attach(connection, options);
  const before = await callCount(remote, contract);
  const invoking = local.sync.invokeContract({ contract, target, input: 1 });
  await started.promise;
  await remote.keys.lock();
  resume.resolve();
  await assert.rejects(invoking, { code: 423 });
  await remote.keys.unlock(unlockKey);
  assert.equal(await callCount(remote, contract), before);
  assert.deepEqual(await remote.get(target), { count: 1 });
});

// A remote store with contract routes and a local client attached to it
const contractPeer = async (t, unlockKey) => {
  const remote = await open({ memory: true, schema, unlockKey });
  const local = await open({ memory: true });
  await remote.keys.loadOrCreate('data', 'data');
  const units = {};
  const permissions = new Permissions();
  const service = registerStorage(createHost(units), remote, {
    permissions,
    methods,
    authorizeContract: () => true,
  });
  const { secretKey: key } = await generateKeys('data');
  const connection = new Connection(units);
  connection.open();
  t.after(async () => {
    await local.sync.detach();
    await local.close();
    connection.close();
    await service.close();
    await remote.close();
  });
  const token = permissions.grant(rules, { cipher: key });
  const access = Permissions.local(rules);
  const options = { token, key, peer: 'remote', mode: 'manual', access };
  await local.sync.attach(connection, options);
  return { remote, local, connection, token };
};

const forgedLock = () =>
  Object.assign(new Error('Storage is locked'), { code: 'ELOCKED' });

test('a forged ELOCKED is audited while the store is locked', async (t) => {
  const unlockKey = await createUnlockKey();
  const storage = await open({ memory: true, schema, unlockKey });
  t.after(() => storage.close());
  await storage.keys.loadOrCreate('data', 'data');
  const target = await storage.insert({ count: 1 }, { entity: 'Item' });
  const forged = async () => {
    throw forgedLock();
  };
  const definition = { name: 'forged', version: 1 };
  const hash = await SmartContract.save(storage, forged, definition);
  const contract = await SmartContract.load(storage, hash);
  await storage.keys.lock();
  const before = await callCount(storage, hash);
  await assert.rejects(contract.execute(storage, { target }), {
    code: 'ELOCKED',
  });
  assert.equal(await callCount(storage, hash), before + 1);
  assert.equal(await lastStatus(storage, hash), 'failed');
});

test('a forged ELOCKED on a locked route is audited', async (t) => {
  const unlockKey = await createUnlockKey();
  const { remote, local } = await contractPeer(t, unlockKey);
  const target = await remote.insert({ count: 1 }, { entity: 'Item' });
  const forged = async () => {
    throw forgedLock();
  };
  const definition = { name: 'forged', version: 1 };
  const contract = await SmartContract.save(remote, forged, definition);
  await remote.keys.lock();
  const before = await callCount(remote, contract);
  const invoking = local.sync.invokeContract({ contract, target });
  await assert.rejects(invoking, { code: 423 });
  assert.equal(await callCount(remote, contract), before + 1);
  assert.equal(await lastStatus(remote, contract), 'failed');
});

test('a forged ELOCKED after a lock cycle is audited', async (t) => {
  const unlockKey = await createUnlockKey();
  const storage = await open({ memory: true, schema, unlockKey });
  t.after(() => storage.close());
  await storage.keys.loadOrCreate('data', 'data');
  const target = await storage.insert({ count: 1 }, { entity: 'Item' });
  const started = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const forged = async () => {
    started.resolve();
    await resume.promise;
    throw forgedLock();
  };
  const definition = { name: 'cycled', version: 1 };
  const hash = await SmartContract.save(storage, forged, definition);
  const contract = await SmartContract.load(storage, hash);
  const before = await callCount(storage, hash);
  const running = contract.execute(storage, { target });
  await started.promise;
  await storage.keys.lock();
  await storage.keys.unlock(unlockKey);
  resume.resolve();
  await assert.rejects(running, { code: 'ELOCKED' });
  assert.equal(await callCount(storage, hash), before + 1);
  assert.equal(await lastStatus(storage, hash), 'failed');
});

test('a lock before an encrypted contract read is not audited', async (t) => {
  const unlockKey = await createUnlockKey();
  const { remote, local } = await contractPeer(t, unlockKey);
  const target = await remote.insert({ count: 1 }, { entity: 'Item' });
  const secret = await remote.insert({ count: 5 }, { entity: 'Secret' });
  const started = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const reading = async (reader, input) => {
    started.resolve();
    await resume.promise;
    const { count } = await reader.get(input);
    return { count };
  };
  const definition = { name: 'reading', version: 1 };
  const contract = await SmartContract.save(remote, reading, definition);
  const before = await callCount(remote, contract);
  const request = { contract, target, input: secret };
  const invoking = local.sync.invokeContract(request);
  await started.promise;
  await remote.keys.lock();
  resume.resolve();
  await assert.rejects(invoking, { code: 423 });
  assert.equal(await callCount(remote, contract), before);
});

test('a sealed contract call runs once', async (t) => {
  const unlockKey = await createUnlockKey();
  const { remote, local, connection } = await contractPeer(t, unlockKey);
  const target = await remote.insert({ count: 1 }, { entity: 'Item' });
  const definition = { name: 'increment', version: 1 };
  const contract = await SmartContract.save(remote, increment, definition);
  const api = connection.api.globalstorage;
  const forward = api.invokeContract;
  const sent = [];
  api.invokeContract = (args, options) => {
    sent.push(args);
    return forward(args, options);
  };
  const invoke = () =>
    local.sync.invokeContract({ contract, target, input: 1 });
  await invoke();
  await invoke();
  for (const args of sent) {
    await assert.rejects(forward(args), { code: 400 });
  }
  const { nonce, ...unnamed } = sent[0];
  assert.equal(typeof nonce, 'string');
  await assert.rejects(forward(unnamed), { code: 400 });
  assert.deepEqual(await remote.get(target), { count: 3 });
  await invoke();
  assert.deepEqual(await remote.get(target), { count: 4 });
});

test('a pull over a sealed grant needs a nonce', async (t) => {
  const unlockKey = await createUnlockKey();
  const { connection, token } = await contractPeer(t, unlockKey);
  const { exportPage } = connection.api.globalstorage;
  const pull = { token, cursor: null, selection: {} };
  await assert.rejects(exportPage(pull), { code: 400 });
  const page = await exportPage({ ...pull, nonce: 'a' });
  assert.equal(typeof page, 'string');
});

test('a grant admits late requests and none twice', () => {
  const permissions = new Permissions();
  const client = {};
  const token = permissions.grant(rules);
  const admit = (order) =>
    permissions.use(token, { client }).admit(order, `nonce ${order}`);
  assert.equal(admit(5000), true);
  assert.equal(admit(4000), true);
  assert.equal(admit(5000), false);
  assert.equal(admit(undefined), false);
  // Far more than a grant remembers one by one
  for (let order = 5001; order < 9000; order++) {
    assert.equal(admit(order), true);
  }
  for (const order of [4000, 4001, 5000, 5001, 8000, 8999]) {
    assert.equal(admit(order), false, `${order}`);
  }
  assert.equal(admit(9001), true);
  assert.equal(admit(9000), true);
});

test('a lock while a call reads a file leaves it unaudited', async (t) => {
  const unlockKey = await createUnlockKey();
  const storage = await open({
    memory: true,
    schema,
    unlockKey,
    binary: { encryption: { secret: 'media' } },
  });
  t.after(() => storage.close());
  await storage.keys.loadOrCreate('data', 'data');
  const target = await storage.insert({ count: 1 }, { entity: 'Secret' });
  const draft = await storage.binary.open({ namespace: 'secret' });
  await draft.write(Uint8Array.of(1, 2, 3));
  const file = await storage.binary.openSealed(await draft.seal());
  await draft.close();
  const started = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const reading = async () => {
    started.resolve();
    await resume.promise;
    const bytes = await file.read(0, 3);
    return { count: bytes.length };
  };
  const definition = { name: 'reading', version: 1 };
  const hash = await SmartContract.save(storage, reading, definition);
  const contract = await SmartContract.load(storage, hash);
  const before = await callCount(storage, hash);
  const calling = contract.execute(storage, { target });
  await started.promise;
  await storage.keys.lock();
  resume.resolve();
  await assert.rejects(calling, { code: 'ELOCKED' });
  await storage.keys.unlock(unlockKey);
  assert.equal(await callCount(storage, hash), before);
});
