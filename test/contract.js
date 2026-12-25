'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  open,
  createMemoryFiles,
  createUuid,
  DataReader,
  SmartContract,
} = require('..');

const setup = () =>
  open({ files: createMemoryFiles(), schema: { entities: { Item: {} } } });

test('contracts bind verified local code to its store', async (t) => {
  const storage = await setup();
  const other = await setup();
  t.after(() => Promise.all([storage.close(), other.close()]));
  const target = await storage.insert({ count: 2 }, { entity: 'Item' });
  const increment = async (reader, input, ctx) => {
    const { count } = await reader.get(ctx.target);
    return { count: count + input };
  };
  const hash = await SmartContract.save(storage, increment, {
    name: 'increment',
    version: 1,
  });
  const contract = await SmartContract.load(storage, hash);
  const result = await contract.execute(storage, { target, input: 3 });
  assert.deepEqual(result.result, { count: 5 });
  assert.equal((await storage.readRecord(target)).revision, result.revision);
  assert.equal(result.evidence.observed.length, 1);
  await assert.rejects(contract.execute(other, { target }), {
    code: 'EUNTRUSTED',
  });
  const copied = { readRecord: (id) => storage.readRecord(id) };
  await assert.rejects(SmartContract.load(copied, hash), {
    code: 'EUNTRUSTED',
  });
  await assert.rejects(
    SmartContract.load(copied, hash, { loader: () => () => ({ count: 9 }) }),
    { code: 'EUNTRUSTED' },
  );
  assert.equal(
    (await SmartContract.load(copied, hash, { loader: () => increment })).hash,
    hash,
  );
});

test('reader bounds concurrent reads and enforces grants', async (t) => {
  const storage = await setup();
  t.after(() => storage.close());
  const id = await storage.insert({ field: 1 }, { entity: 'Item' });
  const limited = new DataReader(storage, { maxReads: 1 });
  const reading = limited.get(id);
  await assert.rejects(limited.get(createUuid()), { code: 'ELIMIT' });
  assert.deepEqual(await reading, { field: 1 });
  await storage.update(id, { field: 2 });
  await assert.rejects(limited.get(id), { code: 'ECONFLICT' });
  limited.close();
  await assert.rejects(limited.get(id), { code: 'ECLOSED' });
  const reader = new DataReader(storage, {
    access: {
      hasReadFilter: true,
      hasValidator: false,
      canRead: async () => false,
    },
  });
  await assert.rejects(reader.get(id), { code: 'EACCESS' });
});

test('a contract conflict is an entry of its calls', async (t) => {
  const storage = await setup();
  t.after(() => storage.close());
  const target = await storage.insert({ count: 0 }, { entity: 'Item' });
  const source = await storage.insert({ count: 5 }, { entity: 'Item' });
  const read = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const procedure = async (reader) => {
    const value = await reader.get(source);
    read.resolve();
    await resume.promise;
    return value;
  };
  const hash = await SmartContract.save(storage, procedure, {
    name: 'copy',
    version: 1,
  });
  const contract = await SmartContract.load(storage, hash);
  const pending = contract.execute(storage, { target });
  await read.promise;
  await storage.update(source, { count: 6 });
  resume.resolve();
  await assert.rejects(pending, { code: 'ECONFLICT' });
  assert.deepEqual(await storage.get(target), { count: 0 });
  const { entries } = await storage.invocations(hash).read();
  assert.equal(entries.length, 1);
  const { content } = entries[0];
  assert.equal(content.status, 'conflict');
  assert.equal(content.target, target);
  assert.equal(content.result, undefined);
  assert.equal(content.error, undefined);
});
