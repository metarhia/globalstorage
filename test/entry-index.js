'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { createMemoryFiles } = require('..');
const entryIndex = require('../lib/entry-index.js');
const { bucketCount, operationBucket, OperationIndex } = entryIndex;

const list = { entity: 'Message', scope: 'room', folder: 'entries/xx/list' };
const SALT = '5a'.repeat(16);

// The list itself, as the owner of an index rebuilds a bucket from it
const rebuilder = (model, counter) => (bucket, buckets) => {
  counter.rebuilt++;
  const found = new Map();
  for (const [operation, seq] of model) {
    if (operationBucket(SALT, operation, buckets) === bucket) {
      found.set(operation, seq);
    }
  }
  return found;
};

const generator = (seed) => {
  let state = seed;
  return (limit) => {
    state = (state * 48271) % 2147483647;
    return Math.floor((state / 2147483647) * limit);
  };
};

const bucketNames = async (files) =>
  (await files.list(list.folder)).filter((name) =>
    name.startsWith('operations-'),
  );

// Every operation of the model in its bucket, each bucket read once
const checkAll = async (files, count, model) => {
  const buckets = bucketCount(count);
  const stored = [];
  for (let bucket = 0; bucket < buckets; bucket++) {
    const name = `operations-${bucket}.json`;
    const file = JSON.parse(await files.read(list.folder, name));
    const found = new Map();
    for (let i = 0; i < file.operations.length; i++) {
      found.set(file.operations[i], file.seqs[i]);
    }
    stored.push(found);
  }
  for (const [operation, seq] of model) {
    const bucket = operationBucket(SALT, operation, buckets);
    assert.equal(stored[bucket].get(operation), seq, operation);
  }
};

test('linear hashing addresses every bucket and splits one at a time', () => {
  assert.equal(bucketCount(0), 1);
  assert.equal(bucketCount(128), 1);
  assert.equal(bucketCount(129), 2);
  assert.equal(bucketCount(100000), 782);
  const operations = Array.from({ length: 4000 }, (_, i) => `op-${i}`);
  for (let buckets = 1; buckets < 40; buckets++) {
    const used = new Set();
    for (const operation of operations) {
      const bucket = operationBucket(SALT, operation, buckets);
      assert.ok(bucket >= 0 && bucket < buckets);
      used.add(bucket);
      // One more bucket moves an operation only to the new bucket
      const next = operationBucket(SALT, operation, buckets + 1);
      assert.ok(next === bucket || next === buckets, `${operation}`);
    }
    assert.equal(used.size, buckets);
  }
  const sizes = new Map();
  const buckets = bucketCount(operations.length);
  for (const operation of operations) {
    const bucket = operationBucket(SALT, operation, buckets);
    sizes.set(bucket, (sizes.get(bucket) ?? 0) + 1);
  }
  assert.ok(Math.max(...sizes.values()) < 4 * 128);
});

test('an index matches a model over splits of 1 to 9 buckets', async () => {
  const random = generator(31337);
  const files = createMemoryFiles();
  const index = new OperationIndex(files, list, SALT);
  const model = new Map();
  const counter = { rebuilt: 0 };
  const rebuild = rebuilder(model, counter);
  let count = 0;
  const sizes = [1, 127, 1, 1, 130, 1024, 3, 1000, 1024, 600, 5];
  for (let i = 0; i < 40; i++) sizes.push(1 + random(1100));
  for (const size of sizes) {
    const added = [];
    for (let i = 0; i < size; i++) {
      const operation = `op-${count + i}-${random(1000)}`;
      added.push({ operation, seq: count + i + 1 });
    }
    const next = count + size;
    const before = bucketCount(count);
    const writes = await index.plan(count, next, added, rebuild);
    const after = bucketCount(next);
    for (let bucket = count === 0 ? 0 : before; bucket < after; bucket++) {
      assert.ok(writes.has(bucket), `new bucket ${bucket}`);
    }
    await index.write(writes);
    for (const { operation, seq } of added) model.set(operation, seq);
    count = next;
    assert.equal((await bucketNames(files)).length, after);
    const sample = [...model.keys()];
    for (let i = 0; i < 200; i++) {
      const operation = sample[random(sample.length)];
      const seq = await index.lookup(count, operation, rebuild);
      assert.equal(seq, model.get(operation), operation);
    }
    for (let i = 0; i < 20; i++) {
      const absent = `absent-${random(1e9)}`;
      assert.equal(await index.lookup(count, absent, rebuild), 0);
    }
  }
  await checkAll(files, count, model);
  assert.equal(counter.rebuilt, 0);
  assert.equal(await index.lookup(0, 'op-0', rebuild), 0);
});

test('a crash between new buckets and the commit loses nothing', async () => {
  const random = generator(4242);
  const files = createMemoryFiles();
  const index = new OperationIndex(files, list, SALT);
  const model = new Map();
  const counter = { rebuilt: 0 };
  const rebuild = rebuilder(model, counter);
  const positions = [];
  let count = 0;
  for (let round = 0; round < 60; round++) {
    const size = 1 + random(random(2) === 0 ? 40 : 700);
    const added = [];
    for (let i = 0; i < size; i++) {
      added.push({ operation: `r${round}-${i}`, seq: count + i + 1 });
    }
    const writes = await index.plan(count, count + size, added, rebuild);
    const isCrash = random(3) === 0;
    if (isCrash) {
      // Any prefix of the writes lands, the count is not committed
      const names = [...writes.keys()];
      const landed = new Map();
      const cut = random(names.length + 1);
      for (let i = 0; i < cut; i++) landed.set(names[i], writes.get(names[i]));
      await index.write(landed);
    } else {
      await index.write(writes);
      for (const { operation, seq } of added) {
        model.set(operation, seq);
        positions.push(operation);
      }
      count += size;
    }
    if (count > 0) await checkAll(files, count, model);
    const sample = [...model.keys()];
    for (let i = 0; i < 50 && sample.length > 0; i++) {
      const operation = sample[random(sample.length)];
      const found = await index.lookup(count, operation, rebuild);
      assert.equal(found, model.get(operation), `${operation} in ${round}`);
    }
    // A leftover may name a position: the entry there disproves it
    for (const { operation } of added) {
      if (model.has(operation)) continue;
      const seq = await index.lookup(count, operation, rebuild);
      const isDisproved =
        seq === 0 || seq > count || positions[seq - 1] !== operation;
      assert.ok(isDisproved, operation);
    }
  }
  assert.equal(counter.rebuilt, 0);
});

test('missing and damaged buckets are rebuilt and planned again', async () => {
  const files = createMemoryFiles();
  const index = new OperationIndex(files, list, SALT);
  const model = new Map();
  const counter = { rebuilt: 0 };
  const rebuild = rebuilder(model, counter);
  const added = [];
  for (let i = 0; i < 1000; i++) added.push({ operation: `m${i}`, seq: i + 1 });
  await index.write(await index.plan(0, 1000, added, rebuild));
  for (const { operation, seq } of added) model.set(operation, seq);
  await files.remove(list.folder, 'operations-2.json');
  await files.write(list.folder, 'operations-3.json', '{"bad":');
  const other = JSON.parse(await files.read(list.folder, 'operations-4.json'));
  await files.write(list.folder, 'operations-5.json', JSON.stringify(other));
  for (const [operation, seq] of model) {
    assert.equal(await index.lookup(1000, operation, rebuild), seq);
  }
  assert.ok(counter.rebuilt > 0);
  const repairs = new Map();
  for (const bucket of [2, 3, 5]) {
    repairs.set(bucket, rebuild(bucket, bucketCount(1000)));
  }
  const more = [{ operation: 'extra', seq: 1001 }];
  const writes = await index.plan(1000, 1001, more, rebuild, repairs);
  for (const bucket of [2, 3, 5]) assert.ok(writes.has(bucket));
  await index.write(writes);
  model.set('extra', 1001);
  counter.rebuilt = 0;
  for (const [operation, seq] of model) {
    assert.equal(await index.lookup(1001, operation, rebuild), seq);
  }
  assert.equal(counter.rebuilt, 0);
});
