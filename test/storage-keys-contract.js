'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { open } = require('..');
const { SmartContract } = require('..');
const { createUnlockKey } = require('./utils/keys.js');
const schema = {
  entities: {
    Secret: { strategy: 'mutable', encrypt: 'data' },
    Item: { strategy: 'mutable' },
  },
};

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
