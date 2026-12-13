'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { setTimeout: sleep } = require('node:timers/promises');

const { open, Permissions, registerStorage, generateKeys } = require('..');
const { SmartContract } = require('..');
const { Connection, createHost, ROUTES } = require('./utils/metacom.js');

const rules = [{ read: true, write: true, delete: true }];
const schema = {
  entities: {
    Secret: { strategy: 'mutable', encrypt: 'data' },
    Item: { strategy: 'mutable' },
  },
};
const methods = { ...ROUTES, invokeContract: 'public' };
methods.contractEvidence = 'public';

const createUnlockKey = async () => (await generateKeys('data')).secretKey;

// Settles within the time a route takes without waiting for anything
const isPrompt = async (promise) => {
  const marker = Symbol('late');
  const settled = promise.then(
    () => null,
    () => null,
  );
  const result = await Promise.race([settled, sleep(50).then(() => marker)]);
  return result !== marker;
};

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
  assert.equal(await isPrompt(invoking), true);
  await assert.rejects(invoking, locked);
  const evidence = local.sync.contractEvidence({
    contract,
    target,
    invocation: crypto.randomUUID(),
    block: contract,
    revision: contract,
  });
  assert.equal(await isPrompt(evidence), true);
  await assert.rejects(evidence, locked);
  await remote.keys.unlock(unlockKey);
  const done = await local.sync.invokeContract({ contract, target, input: 1 });
  assert.equal(done.target, target);
  assert.deepEqual(await remote.get(target), { count: 2 });
  await remote.keys.lock();
  const waiting = local.sync.invokeContract({ contract, target, input: 1 });
  waiting.catch(() => {});
  const closing = service.close();
  assert.equal(await isPrompt(closing), true);
  await closing;
  await local.sync.detach();
});

const auditBlocks = async (storage) => (await storage.chain.head()).sequence;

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
  const before = await auditBlocks(storage);
  await assert.rejects(contract.execute(storage, { target }), {
    code: 'ELOCKED',
  });
  assert.equal(await auditBlocks(storage), before + 1);
  const { hash: head } = await storage.chain.head();
  const { data } = await storage.chain.readBlock(head);
  assert.equal(data.status, 'failed');
  assert.equal(data.contract, hash);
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
  const before = await auditBlocks(remote);
  const invoking = local.sync.invokeContract({ contract, target, input: 1 });
  await started.promise;
  await remote.keys.lock();
  resume.resolve();
  await assert.rejects(invoking, { code: 423 });
  await remote.keys.unlock(unlockKey);
  assert.equal(await auditBlocks(remote), before);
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
  return { remote, local };
};

const forgedLock = () =>
  Object.assign(new Error('Storage is locked'), { code: 'ELOCKED' });

const lastStatus = async (storage) => {
  const { hash } = await storage.chain.head();
  return (await storage.chain.readBlock(hash)).data.status;
};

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
  const before = await auditBlocks(storage);
  await assert.rejects(contract.execute(storage, { target }), {
    code: 'ELOCKED',
  });
  assert.equal(await auditBlocks(storage), before + 1);
  assert.equal(await lastStatus(storage), 'failed');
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
  const before = await auditBlocks(remote);
  const invoking = local.sync.invokeContract({ contract, target });
  await assert.rejects(invoking, { code: 423 });
  assert.equal(await auditBlocks(remote), before + 1);
  assert.equal(await lastStatus(remote), 'failed');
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
  const before = await auditBlocks(storage);
  const running = contract.execute(storage, { target });
  await started.promise;
  await storage.keys.lock();
  await storage.keys.unlock(unlockKey);
  resume.resolve();
  await assert.rejects(running, { code: 'ELOCKED' });
  assert.equal(await auditBlocks(storage), before + 1);
  assert.equal(await lastStatus(storage), 'failed');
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
  const before = await auditBlocks(remote);
  const request = { contract, target, input: secret };
  const invoking = local.sync.invokeContract(request);
  await started.promise;
  await remote.keys.lock();
  resume.resolve();
  await assert.rejects(invoking, { code: 423 });
  assert.equal(await auditBlocks(remote), before);
});
