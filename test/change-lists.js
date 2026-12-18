'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { open, generateKeys, verifyEntryProof, Permissions } = require('..');
const { recordSlot, recordRevision } = require('../lib/records.js');
const { crashable } = require('./utils/crash.js');

const FIVE = 300000;
const HOUR = 3600000;
const DAY = 86400000;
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

// D2: replicas that join the same writes, in any order and in any
// groups, hold one state and one revision. Writers stamp from clocks a
// month apart, records are deleted and made again, and more creations
// than a generation keeps arrive after a deletion
const NOTES = {
  entities: {
    note: {
      fields: {
        title: { type: 'string', required: true },
        body: '?string',
        tags: { type: 'array', crdt: 'or-set', required: false },
        count: { type: 'number', crdt: 'counter', required: false },
      },
    },
  },
};
const NOTE = { entity: 'note' };
const ID = 'n1';
const access = Permissions.local([{ read: true, write: true, delete: true }]);

// A deterministic generator, so that a failing run can be found again
const prng = (seed) => {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t ^= t + Math.imul(t ^ (t >>> 7), 61 | t);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};

const shuffled = (items, random) => {
  const list = items.slice();
  for (let i = list.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [list[i], list[j]] = [list[j], list[i]];
  }
  return list;
};

const realNow = Date.now;

// A writer whose clock is `offset` away from the others
const at = async (offset, task) => {
  Date.now = () => realNow() + offset;
  try {
    return await task();
  } finally {
    Date.now = realNow;
  }
};

const messageOf = async (storage) => {
  const page = await storage.sync.exportPage(null, { access });
  return page.records.find((message) => message.id === ID) ?? null;
};

const stateOf = async (storage) => ({
  value: await storage.get(ID),
  revision: (await storage.metadata(ID))?.revision ?? null,
});

const writeAt = async (storage, random) => {
  const pick = Math.floor(random() * 6);
  const meta = await storage.metadata(ID);
  const isLive = meta !== null && !meta.deleted;
  const tag = `t${Math.floor(random() * 4)}`;
  if (!isLive || pick === 0) {
    const title = `title ${Math.floor(random() * 100)}`;
    await storage.set(ID, { title, tags: [tag] }, NOTE);
  } else if (pick === 1) {
    await storage.delete(ID, NOTE);
  } else if (pick === 2) {
    await storage.update(ID, { body: `body ${random()}` }, NOTE);
  } else if (pick === 3) {
    await storage.increment(ID, 'count', 1, NOTE);
  } else {
    const value = await storage.get(ID);
    const tags = value.tags ?? [];
    const next = tags.includes(tag)
      ? tags.filter((item) => item !== tag)
      : [...tags, tag];
    await storage.update(ID, { tags: next }, NOTE);
  }
};

// Creations born after every deletion above, from 384 writers: more than
// the 256 a generation keeps, in groups of 128
const creationsAfter = (message, time) => {
  const groups = [];
  for (let start = 0; start < 384; start += 128) {
    const parts = {};
    for (let i = start; i < start + 128; i++) {
      const stamp = time + i * 1000;
      const title = { $lww: { value: `p${i}`, time: stamp, replica: `p${i}` } };
      parts[`${stamp}:p${i}`] = { title };
    }
    const fields = { $gen: { removed: null, parts } };
    groups.push({ ...message, kind: 'delta', state: { fields } });
  }
  return groups;
};

test('replicas that join the same writes hold one revision', async (t) => {
  const random = prng(20261217);
  const offsets = [0, -30 * DAY, 12 * HOUR];
  const writers = [];
  for (let i = 0; i < offsets.length; i++) {
    writers.push(await open({ memory: true, schema: NOTES, replica: `w${i}` }));
  }
  const fresh = [];
  t.after(() => Promise.all([...writers, ...fresh].map((db) => db.close())));
  const pool = [];
  await writers[0].set(ID, { title: 'first' }, NOTE);
  const base = await messageOf(writers[0]);
  for (let step = 0; step < 60; step++) {
    const index = Math.floor(random() * writers.length);
    const writer = writers[index];
    if (random() < 0.3) {
      const from = writers[Math.floor(random() * writers.length)];
      const message = await messageOf(from);
      if (message !== null && from !== writer) {
        await writer.sync.importPage([message], { access });
      }
    }
    await at(offsets[index], () => writeAt(writer, random));
    pool.push(await messageOf(writer));
  }
  pool.push(...creationsAfter(base, realNow() + 13 * HOUR));
  // Every replica joins the whole pool in its own order
  const states = [];
  for (let run = 0; run < 4; run++) {
    const db = await open({ memory: true, schema: NOTES, replica: `j${run}` });
    fresh.push(db);
    await db.sync.importPage([base], { access });
    for (const message of shuffled(pool, random)) {
      await db.sync.importPage([message], { access });
    }
    states.push(await stateOf(db));
  }
  for (let i = 1; i < states.length; i++) {
    assert.deepEqual(states[i], states[0], `order ${i}`);
  }
  // The generation kept the latest creations after a deletion
  const { state } = await messageOf(fresh[0]);
  const { removed, parts } = state.fields.$gen;
  assert.notEqual(removed, null);
  assert.equal(Object.keys(parts).length, 256);
  // The revision is the state's and the record's identity, schema
  // included: replicas on two versions of a schema differ
  const meta = await fresh[0].metadata(ID);
  const fields = { ...meta, schema: 1 };
  assert.equal((await recordRevision(fields, state)).revision, meta.revision);
  const upgraded = await recordRevision({ ...fields, schema: 2 }, state);
  assert.notEqual(upgraded.revision, meta.revision);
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
