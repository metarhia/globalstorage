'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { open, generateKeys, verifyEntryProof } = require('..');
const { recordSlot } = require('../lib/records.js');
const { crashable } = require('./utils/crash.js');

const FIVE = 300000;
const T0 = Date.UTC(2026, 0, 1);
const TEXT = { text: 'string' };
const SCHEMA = {
  entities: {
    Note: { fields: TEXT },
    Draft: { fields: TEXT, sync: 'local' },
    Cache: { fields: TEXT, changes: false },
  },
};
const ROOM = { entity: 'Note', scope: 'room' };

let nodeKeys = null;
const keysOf = () => (nodeKeys ??= generateKeys('sign'));

// A node on memory files that mirror their durable state into `disk`
const openNode = async (options = {}) => {
  const keys = await keysOf();
  const clock = options.clock ?? { time: T0 };
  const crash = await crashable(options.seed);
  const errors = [];
  const storage = await open({
    files: crash.files,
    schema: options.schema ?? SCHEMA,
    signer: { keyId: 'node', ...keys },
    now: () => clock.time,
    elapsed: () => clock.time,
    periods: options.periods === 'none' ? undefined : { node: 'node-1' },
  });
  storage.on('error', (error) => errors.push(error));
  if (storage.periods !== null) await storage.periods.advance();
  return { storage, clock, keys, errors, ...crash };
};

// The id, revision and sequence of each write of a change list
const changesOf = async (storage, scope) => {
  const { entries } = await storage.changes(scope).read();
  return entries.map(({ operation, content }) => ({
    ...content,
    seq: Number(operation),
  }));
};

const writeOf = async (storage, id) => {
  const { revision, seq } = await storage.metadata(id);
  return { id, revision, seq };
};

const reasonsOf = (check) =>
  check.problems.map(({ id, reason }) => `${id}: ${reason}`);

test('a write of a synchronized record goes into its change list', async () => {
  const node = await openNode();
  const { storage } = node;
  const writes = [];
  await storage.insert({ text: 'a' }, { ...ROOM, id: 'n1' });
  writes.push(await writeOf(storage, 'n1'));
  await storage.update('n1', { text: 'b' }, ROOM);
  writes.push(await writeOf(storage, 'n1'));
  // Nothing changed: no commit and no change
  await storage.update('n1', { text: 'b' }, ROOM);
  await storage.insert({ text: 'c' }, { entity: 'Note', id: 'n2' });
  await storage.insert({ text: 'd' }, { entity: 'Draft', id: 'd1' });
  await storage.insert({ text: 'e' }, { entity: 'Cache', id: 'c1' });
  await storage.delete('n1', ROOM);
  writes.push(await writeOf(storage, 'n1'));
  assert.deepEqual(await changesOf(storage, 'room'), writes);
  const other = [await writeOf(storage, 'n2')];
  assert.deepEqual(await changesOf(storage, 'default'), other);
  // Only commits write a change list, and a node keeps what it names
  const room = storage.changes('room');
  const item = { operation: 'x', content: {} };
  await assert.rejects(room.append(item), { code: 'EINVALID' });
  await assert.rejects(room.erase(1, { mark: 2 }), { code: 'EINVALID' });
  await assert.rejects(storage.evict('n2'), { code: 'EINVALID' });
  assert.equal(await storage.evict('d1'), true);
  // A change list is a list of the periods like any other
  node.clock.time = T0 + FIVE;
  await storage.periods.advance();
  const proof = await room.prove(2);
  const { publicKey } = node.keys;
  const proven = await verifyEntryProof(proof, { publicKey });
  assert.equal(proven.valid, true);
  assert.deepEqual((await storage.periods.verify()).problems, []);
  assert.deepEqual(node.errors, []);
  await storage.close();
  // Without period hashes there are none, and a storage with records
  // cannot start them
  const plain = await openNode({ periods: 'none' });
  assert.throws(() => plain.storage.changes('room'), { code: 'EINVALID' });
  await plain.storage.insert({ text: 'a' }, { ...ROOM, id: 'n1' });
  await plain.storage.close();
  await assert.rejects(openNode({ seed: plain.disk }), { code: 'ECONFLICT' });
});

test('a crash at any change of a write keeps it with its change', async () => {
  const first = await openNode();
  await first.storage.insert({ text: 'a' }, { ...ROOM, id: 'n1' });
  const seed = new Map(first.disk);
  await first.storage.close();
  const clean = await openNode({ seed });
  clean.crashAfter();
  await clean.storage.update('n1', { text: 'b' }, ROOM);
  const total = clean.changes.length;
  await clean.storage.close();
  assert.ok(total > 3);
  for (let cut = 0; cut < total; cut++) {
    const node = await openNode({ seed });
    node.crashAfter(cut);
    await node.storage.update('n1', { text: 'b' }, ROOM).catch(() => {});
    await node.storage.close().catch(() => {});
    const restarted = await openNode({ seed: node.disk });
    const { storage } = restarted;
    const where = `cut ${cut} of ${total}`;
    const changes = await changesOf(storage, 'room');
    assert.deepEqual(changes.at(-1), await writeOf(storage, 'n1'), where);
    assert.ok(changes.length <= 2, where);
    // The next write goes on from there
    await storage.update('n1', { text: 'c' }, ROOM);
    const after = await changesOf(storage, 'room');
    assert.deepEqual(after.at(-1), await writeOf(storage, 'n1'), where);
    const check = await storage.periods.verify();
    assert.deepEqual(check.problems, [], where);
    assert.deepEqual(restarted.errors, [], where);
    await storage.close();
  }
});

// The file of a record on the disk of a node
const recordFile = (id) => {
  const slot = recordSlot(id);
  return `records/${slot.slice(0, 2)}/${slot}.json`;
};

test('a check compares the records with their change lists', async () => {
  const node = await openNode();
  const { storage } = node;
  await storage.insert({ text: 'a' }, { ...ROOM, id: 'n1' });
  const older = node.disk.get(recordFile('n1'));
  await storage.update('n1', { text: 'b' }, ROOM);
  await storage.insert({ text: 'c' }, { entity: 'Note', id: 'n2' });
  for (let i = 0; i < 6; i++) {
    await storage.insert({ text: `${i}` }, { ...ROOM, id: `m${i}` });
  }
  assert.deepEqual((await storage.periods.verify()).problems, []);
  const seed = new Map(node.disk);
  await storage.close();
  // A record file put back from before its last write, one lost, and
  // records an entity kept out of its change list until now. Opening
  // puts only the last write, if committed, into its change list
  seed.set(recordFile('n1'), older);
  seed.delete(recordFile('n2'));
  const kept = await openNode({ seed });
  const cache = { entity: 'Cache', id: 'c1', scope: 'room' };
  await kept.storage.insert({ text: 'x' }, cache);
  await kept.storage.insert({ text: 'y' }, { entity: 'Draft', id: 'd1' });
  const disk = new Map(kept.disk);
  await kept.storage.close();
  const { Cache, ...rest } = SCHEMA.entities;
  const entities = { ...rest, Cache: { fields: Cache.fields } };
  const later = await openNode({ seed: disk, schema: { entities } });
  const { periods } = later.storage;
  const whole = await periods.verify();
  assert.deepEqual(reasonsOf(whole).toSorted(), [
    'c1: Record is not in its change list',
    'n1: Record is older than its change list',
    'n2: Record is missing',
  ]);
  const missing = whole.problems.find((problem) => problem.id === 'n2');
  assert.deepEqual(missing, {
    period: -1,
    entity: 'changes',
    scope: 'default',
    seq: 1,
    id: 'n2',
    reason: 'Record is missing',
  });
  // In steps of one list or record the check finds the same
  let check = await periods.verify({ limit: 1 });
  let steps = 1;
  while (check.cursor !== null) {
    check = await periods.verify({ limit: 1, cursor: check.cursor });
    steps++;
  }
  assert.deepEqual(check, whole);
  assert.ok(steps > 10, `${steps}`);
  await later.storage.close();
});

test('a check step reads a change list a part at a time', async () => {
  const keys = await keysOf();
  const clock = { time: T0 };
  const { files } = await crashable();
  const reads = { records: 0 };
  const read = (folder, name) => {
    if (folder.startsWith('records/')) reads.records++;
    return files.read(folder, name);
  };
  const storage = await open({
    files: { ...files, read },
    schema: SCHEMA,
    signer: { keyId: 'node', ...keys },
    now: () => clock.time,
    elapsed: () => clock.time,
    periods: { node: 'node-1' },
  });
  await storage.periods.advance();
  for (let i = 0; i < 40; i++) {
    await storage.insert({ text: `${i}` }, { ...ROOM, id: `w${i}` });
  }
  clock.time += 2 * FIVE;
  await storage.periods.advance();
  // Each entry of the change list counts in the limit of a step
  let check = null;
  let steps = 0;
  let most = 0;
  do {
    const before = reads.records;
    const cursor = check?.cursor ?? undefined;
    check = await storage.periods.verify({ limit: 1, cursor });
    most = Math.max(most, reads.records - before);
    steps++;
  } while (check.cursor !== null);
  assert.equal(check.valid, true);
  assert.ok(steps > 80, `${steps}`);
  assert.ok(most <= 2, `${most}`);
  await storage.close();
});

test('a list a cut first append left empty passes a check', async () => {
  const entities = { ...SCHEMA.entities, Message: { strategy: 'log' } };
  const schema = { entities };
  const items = Array.from({ length: 40 }, (_, i) => ({
    operation: `m${i}`,
    content: { text: `${i}` },
  }));
  for (const cut of [1, 2, 4]) {
    const first = await openNode({ schema });
    first.crashAfter(cut);
    const log = first.storage.entryLog('Message', 'room');
    await assert.rejects(log.append(items), { message: 'crashed' });
    await first.storage.close().catch(() => {});
    const node = await openNode({ schema, seed: first.disk });
    const { storage } = node;
    assert.deepEqual((await storage.periods.verify()).problems, []);
    const again = storage.entryLog('Message', 'room');
    assert.equal((await again.head()).seq, 0);
    assert.equal((await again.append(items)).head.seq, 40);
    node.clock.time = T0 + 2 * FIVE;
    await storage.periods.advance();
    const check = await storage.periods.verify();
    assert.deepEqual(check.problems, [], `cut ${cut}`);
    await storage.close();
  }
});
