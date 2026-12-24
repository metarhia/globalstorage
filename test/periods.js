'use strict';

const os = require('node:os');
const test = require('node:test');
const assert = require('node:assert/strict');
const { setTimeout: delay } = require('node:timers/promises');

const { open, createMemoryFiles, generateKeys } = require('..');
const { periodHash, verifyPeriodRecord } = require('..');
const { verifyEntryProof, comparePeriodRecords } = require('..');
const { verifyKeyHistory, KeyStore, exportKey } = require('..');
const { verifyNodeKeys, nodeKeyLink, endorseNodeKey } = require('..');
const { signRestart, compareRecordReference } = require('..');
const { ListTree } = require('../lib/periods.js');
const { leafHash, merkleRoot, inclusionProof } = require('../lib/merkle.js');
const { entryList, entryHash } = require('../lib/entries.js');
const { entryGenesis, skipOf } = require('../lib/entries.js');
const { sign } = require('../lib/crypto.js');
const { digest } = require('../lib/format.js');
const { crashable } = require('./utils/crash.js');
const { createUnlockKey } = require('./utils/keys.js');

const MINUTE = 60000;
const FIVE = 300000;
const HOUR = 3600000;
const DAY = 86400000;
const T0 = Date.UTC(2026, 0, 1);
const SCHEMA = { entities: { Message: { strategy: 'log' } } };
const DOMAIN = 'gs:period:2';
const MARKS = 'periods/marks';
const RECORDS = 'periods/records/0';

let nodeKeys = null;
const keysOf = () => (nodeKeys ??= generateKeys('sign'));

// A deterministic generator, so that a failing size can be found again
const prng = (seed) => {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t ^= t + Math.imul(t ^ (t >>> 7), 61 | t);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};

const randomDigest = (random) => {
  let text = '';
  for (let i = 0; i < 32; i++) {
    text += Math.floor(random() * 256)
      .toString(16)
      .padStart(2, '0');
  }
  return text;
};

const folderOf = (scope, node = 'node-1') =>
  entryList({ name: 'Message', encrypt: '' }, scope, node).folder;

const slotOf = (scope) => {
  const folder = folderOf(scope);
  return folder.slice(folder.lastIndexOf('/') + 1);
};

// A node on memory files that mirror their durable state into `disk`
const openNode = async (options = {}) => {
  const keys = await (options.keys ?? keysOf());
  const clock = options.clock ?? { time: T0 };
  const crash = await (options.crash ?? crashable(options.seed));
  const errors = [];
  const periods = options.periods ?? { node: 'node-1' };
  // Time elapses as the clock moves, unless a test moves `clock.elapsed`
  const storage = await open({
    files: crash.files,
    schema: SCHEMA,
    signer: { keyId: 'node', ...keys },
    now: () => clock.time,
    elapsed: () => clock.elapsed ?? clock.time,
    periods: periods === 'none' ? undefined : periods,
    unlockKey: options.unlockKey,
  });
  storage.on('error', (error) => errors.push(error));
  // Settles the pass that the open starts
  const isPass = storage.periods !== null && options.pass !== false;
  if (isPass) await storage.periods.advance();
  const log = (scope) => storage.entryLog('Message', scope);
  return { storage, clock, keys, errors, log, ...crash };
};

const reopen = async (node, options = {}) => {
  await node.storage.close();
  const clock = options.clock ?? node.clock;
  return openNode({ ...options, keys: node.keys, clock, seed: node.disk });
};

const add = async (log, operation, content = operation) => {
  const result = await log.append({ operation, content });
  return result.entries[0];
};

const hashesOf = async (records) => {
  const hashes = [];
  for (const record of records) hashes.push(await periodHash(record));
  return hashes;
};

// Every record of a node, oldest first
const recordsOf = async (periods) => {
  const head = await periods.head();
  const newest = head === null ? 0 : head.seq;
  const records = [];
  for (let seq = 1; seq <= newest; seq++) {
    const [record] = await periods.path(seq, seq);
    records.push(record);
  }
  return records;
};

const outcome = async (node) => {
  const records = await recordsOf(node.storage.periods);
  const check = await node.storage.periods.verify();
  return { hashes: await hashesOf(records), problems: check.problems };
};

const genesisOf = (node) => digest('gs:period:genesis:2', [node]);

const readHead = async (files, scope) => {
  const text = await files.read(folderOf(scope), 'head.json');
  return JSON.parse(text);
};

const writeHead = (files, scope, head) =>
  files.write(folderOf(scope), 'head.json', JSON.stringify(head));

const changeRecord = async (files, seq, change) => {
  const records = JSON.parse(await files.read(RECORDS, '0.json'));
  records[seq - 1] = change(records[seq - 1]);
  await files.write(RECORDS, '0.json', JSON.stringify(records));
};

// Links the entries of a short list again from its start, as a rewrite
// of history by someone who holds the files would
const relink = async (scope, head) => {
  const identity = { entity: 'Message', scope, node: 'node-1' };
  const genesis = await entryGenesis(identity);
  const list = head.tail;
  for (let i = 0; i < list.length; i++) {
    const entry = list[i];
    entry.seq = i + 1;
    entry.prev = i === 0 ? genesis : list[i - 1].hash;
    const position = skipOf(entry.seq);
    entry.skip = position === 0 ? genesis : list[position - 1].hash;
    entry.hash = await entryHash(entry);
  }
  const last = list.at(-1);
  return { ...head, seq: last.seq, hash: last.hash, period: last.period };
};

// A record of `body` signed again: its hash leaves out any signature
const signRecord = async (keys, body) => {
  const hash = await periodHash(body);
  const signature = await sign(keys.privateKey, DOMAIN, hash);
  return { ...body, signature };
};

const headIn = (disk, scope) =>
  JSON.parse(disk.get(`${folderOf(scope)}/head.json`));

test('the stored tree has the root and paths of RFC 9162', async () => {
  const random = prng(20261217);
  const files = createMemoryFiles();
  const tree = new ListTree(files, 'tree');
  const leaves = [];
  const sizes = [1, 2, 3, 15, 16, 17, 31, 33, 255, 256, 257, 300, 1000];
  const targets = sizes.concat([4095, 4096, 4097, 4200]);
  const leafAt = (index) => {
    const slot = leaves[index]?.slot ?? randomDigest(random);
    const seq = (leaves[index]?.seq ?? 0) + 1;
    const leaf = { index, slot, seq, hash: randomDigest(random) };
    leaves[index] = leaf;
    return leaf;
  };
  for (const target of targets) {
    const updates = [];
    const size = leaves.length;
    const changes = Math.min(size, Math.floor(random() * 50));
    for (let i = 0; i < changes; i++) {
      updates.push(leafAt(Math.floor(random() * size)));
    }
    for (let index = size; index < target; index++) {
      updates.push(leafAt(index));
    }
    await tree.setLeaves(updates);
    const touched = new Set(updates.map((item) => Math.floor(item.index / 16)));
    await tree.propagate(touched, target);
    const hashes = [];
    for (const leaf of leaves) {
      hashes.push(await leafHash(`list:${leaf.slot}`, leaf.hash));
    }
    const memo = new Map();
    const root = await merkleRoot(hashes, memo);
    assert.equal(await tree.root(target), root, `root of ${target}`);
    const cold = new ListTree(files, 'tree');
    assert.equal(await cold.root(target), root, `stored root of ${target}`);
    const indexes = new Set([0, target - 1]);
    for (let i = 0; i < 40; i++) indexes.add(Math.floor(random() * target));
    for (const index of indexes) {
      const expected = await inclusionProof(hashes, index, memo);
      const path = await tree.path(index, target);
      assert.deepEqual(path, expected, `path of ${index} in ${target}`);
      const leaf = await cold.leaf(index);
      assert.equal(leaf.hash, leaves[index].hash);
    }
  }
  assert.equal(
    await new ListTree(files, 'empty').root(0),
    await merkleRoot([]),
  );
});

test('a record covers the newest entry of every list', async () => {
  const node = await openNode();
  const { log, storage, keys } = node;
  const newest = new Map();
  const order = [];
  const bySlot = (a, b) => (slotOf(a) < slotOf(b) ? -1 : 1);
  const enter = (scopes) => order.push(...scopes.toSorted(bySlot));
  for (const scope of ['c', 'a', 'e']) {
    newest.set(scope, await add(log(scope), `${scope}1`));
  }
  enter(['c', 'a', 'e']);
  node.clock.time = T0 + FIVE;
  const first = await storage.periods.advance();
  assert.equal(first.length, 1);
  assert.equal(first[0].count, 3);
  assert.equal(first[0].seq, 1);
  const genesis = await genesisOf('node-1');
  assert.equal(first[0].prev, genesis);
  assert.equal(first[0].skip, genesis);
  node.clock.time = T0 + 3 * FIVE;
  assert.deepEqual(await storage.periods.advance(), []);
  for (const scope of ['b', 'a']) {
    newest.set(scope, await add(log(scope), `${scope}2`));
  }
  newest.set('a', await add(log('a'), 'a3'));
  enter(['b']);
  node.clock.time = T0 + 4 * FIVE;
  const second = await storage.periods.advance();
  assert.equal(second.length, 1);
  const record = second[0];
  assert.equal(record.seq, 2);
  assert.equal(record.start, T0 + 3 * FIVE);
  assert.equal(record.end, T0 + 4 * FIVE);
  assert.equal(record.node, 'node-1');
  assert.equal(record.count, 4);
  assert.equal(record.prev, await periodHash(first[0]));
  assert.equal(record.skip, record.prev);
  assert.deepEqual(await storage.periods.head(), record);
  const leaves = [];
  for (const scope of order) {
    const entry = newest.get(scope);
    leaves.push(await leafHash(`list:${slotOf(scope)}`, entry.hash));
  }
  assert.equal(record.root, await merkleRoot(leaves));
  assert.equal(await verifyPeriodRecord(record, keys.publicKey), true);
  const lookup = (item) => (item.node === 'node-1' ? keys.publicKey : null);
  assert.equal(await verifyPeriodRecord(record, lookup), true);
  const other = await generateKeys('sign');
  assert.equal(await verifyPeriodRecord(record, other.publicKey), false);
  const changed = { ...record, count: 5 };
  assert.equal(await verifyPeriodRecord(changed, keys.publicKey), false);
  assert.equal(storage.periods.state().closed, T0 + 3 * FIVE);
  assert.deepEqual(node.errors, []);
  await storage.close();
});

// Opens `seed` at `at`, cuts the files after each change of `step` in
// turn, opens what a crash there leaves at `end`, also with every unflushed
// removal undone, and expects the records and checks of a run without a cut
const crashEachChange = async (seed, at, end, step, check = null) => {
  const keys = await keysOf();
  const clean = await openNode({ keys, seed, clock: { time: at } });
  clean.crashAfter();
  await step(clean);
  const total = clean.changes.length;
  await clean.storage.periods.advance();
  const expected = await outcome(clean);
  assert.deepEqual(expected.problems, []);
  assert.deepEqual(clean.errors, []);
  await check?.(clean, true);
  await clean.storage.close();
  assert.ok(total > 0);
  for (let cut = 0; cut < total; cut++) {
    for (const isLost of [false, true]) {
      const node = await openNode({ keys, seed, clock: { time: at } });
      node.crashAfter(cut);
      await step(node).catch(() => {});
      const disk = new Map(node.disk);
      await node.storage.close().catch(() => {});
      if (isLost) {
        for (const [entry, text] of seed) {
          const isUnflushed = entry.startsWith('periods/changed/');
          if (isUnflushed && !disk.has(entry)) disk.set(entry, text);
        }
      }
      const clock = { time: end };
      const restarted = await openNode({ keys, seed: disk, clock });
      await restarted.storage.periods.advance();
      const result = await outcome(restarted);
      const where = `cut ${cut} of ${total}${isLost ? ', unflushed lost' : ''}`;
      assert.deepEqual(result, expected, where);
      assert.deepEqual(restarted.errors, [], where);
      await check?.(restarted, false, where);
      await restarted.storage.close();
    }
  }
};

const scopeOf = (i) => `list-${`${i}`.padStart(2, '0')}`;

test('a crash at any change of a close gives the same records', async () => {
  const node = await openNode();
  for (let i = 0; i < 20; i++) await add(node.log(scopeOf(i)), 'one');
  node.clock.time = T0 + FIVE;
  await node.storage.periods.advance();
  for (let i = 0; i < 10; i++) await add(node.log(scopeOf(i)), 'two');
  for (let i = 20; i < 40; i++) await add(node.log(scopeOf(i)), 'one');
  const seed = new Map(node.disk);
  await node.storage.close();
  const at = T0 + FIVE + MINUTE;
  const end = T0 + 2 * FIVE;
  const close = async (next) => {
    next.clock.time = end;
    await next.storage.periods.advance();
  };
  const prove = async (next) => {
    const proof = await next.log(scopeOf(39)).prove(1);
    const { publicKey } = next.keys;
    const result = await verifyEntryProof(proof, { publicKey });
    assert.equal(result.valid, true);
    assert.equal(proof.record.count, 40);
  };
  await crashEachChange(seed, at, end, close, prove);
});

test('a crash in a close and an erasure gives the same records', async () => {
  const node = await openNode();
  for (let i = 0; i < 4; i++) {
    node.clock.time = T0 + i * 20 * MINUTE;
    for (let j = 0; j < 5; j++) await add(node.log(`m${j}`), `e${i}`);
  }
  node.clock.time = T0 + HOUR + 2 * MINUTE;
  const mark = await add(node.log('m0'), 'mark');
  assert.equal(await node.log('m0').erase(4, { mark: mark.seq }), 'marked');
  const seed = new Map(node.disk);
  await node.storage.close();
  const at = T0 + HOUR + 3 * MINUTE;
  const end = T0 + 2 * HOUR + FIVE;
  const pass = async (next) => {
    next.clock.time = end;
    await next.storage.periods.advance();
  };
  const erased = async (next, isClean, where) => {
    const page = await next.log('m0').read({ after: 3, limit: 1 });
    assert.equal(page.entries[0].erased, true, where);
    assert.deepEqual(await next.files.list(MARKS), [], where);
    assert.equal((await next.storage.periods.head()).seq, 4, where);
    if (isClean) assert.deepEqual(next.errors, []);
  };
  await crashEachChange(seed, at, end, pass, erased);
});

test('a crash while marking and restoring leaves a mark or none', async () => {
  const node = await openNode();
  const log = node.log('marks');
  for (let i = 1; i <= 4; i++) await add(log, `e${i}`);
  const seed = new Map(node.disk);
  await node.storage.close();
  const at = T0 + MINUTE;
  const change = async (next) => {
    const target = next.log('marks');
    assert.equal(await target.erase(2, { mark: 4 }), 'marked');
    assert.equal(await target.restore(2), true);
    assert.equal(await target.erase(2, { mark: 3 }), 'marked');
  };
  const keys = await keysOf();
  for (let cut = 0; cut <= 3; cut++) {
    const next = await openNode({ keys, seed, clock: { time: at } });
    next.crashAfter(cut);
    await change(next).catch(() => {});
    const disk = new Map(next.disk);
    await next.storage.close().catch(() => {});
    const restarted = await openNode({ keys, seed: disk, clock: { time: at } });
    const marks = await restarted.files.list(MARKS);
    const page = await restarted.log('marks').read({ after: 1, limit: 1 });
    assert.equal(page.entries[0].erased, false);
    restarted.clock.time = T0 + HOUR + MINUTE;
    await restarted.storage.periods.advance();
    const after = await restarted.log('marks').read({ after: 1, limit: 1 });
    assert.equal(after.entries[0].erased, marks.length === 1, `cut ${cut}`);
    assert.deepEqual(await restarted.files.list(MARKS), []);
    const check = await restarted.storage.periods.verify();
    assert.deepEqual(check.problems, []);
    assert.deepEqual(restarted.errors, []);
    await restarted.storage.close();
  }
});

// A node with a record for each of `count` periods of five minutes
const chainNode = async (count) => {
  const node = await openNode();
  const log = node.log('steps');
  for (let i = 0; i < count; i++) {
    node.clock.time = T0 + i * FIVE;
    await add(log, `e${i}`);
    node.clock.time = T0 + (i + 1) * FIVE;
    await node.storage.periods.advance();
  }
  return node;
};

test('a path between two records takes a few of them', async () => {
  const count = 200;
  const node = await chainNode(count);
  const { periods } = node.storage;
  const { publicKey } = node.keys;
  const records = await recordsOf(periods);
  assert.equal(records.length, count);
  for (let i = 0; i < count; i++) {
    const record = records[i];
    assert.equal(record.seq, i + 1);
    assert.equal(record.start, T0 + i * FIVE);
    assert.equal(record.end, T0 + (i + 1) * FIVE);
    const before = i === 0 ? await genesisOf('node-1') : records[i - 1];
    const prev = i === 0 ? before : await periodHash(before);
    assert.equal(record.prev, prev);
    const at = skipOf(record.seq);
    const skip = at === 0 ? before : await periodHash(records[at - 1]);
    assert.equal(record.skip, at === 0 ? await genesisOf('node-1') : skip);
    assert.equal(await verifyPeriodRecord(record, publicKey), true);
  }
  let longest = 0;
  for (const [from, to] of [
    [1, 200],
    [1, 2],
    [7, 8],
    [37, 150],
    [100, 100],
    [64, 127],
  ]) {
    const path = await periods.path(from, to);
    assert.equal(path[0].seq, to);
    assert.equal(path.at(-1).seq, from);
    longest = Math.max(longest, path.length);
    const kept = records[from - 1];
    const result = await comparePeriodRecords(kept, path, { publicKey });
    const status = from === to ? 'same' : 'extends';
    assert.deepEqual(result, {
      status,
      record: path[0],
      reason: '',
      restart: null,
    });
  }
  assert.ok(longest <= 3 * Math.log2(count), `${longest}`);
  assert.deepEqual(
    (await periods.path(150)).map((record) => record.seq),
    [200, 197, 190, 189, 158, 157, 156, 155, 152, 151, 150],
  );
  await assert.rejects(periods.path(1, count + 1), { code: 'ENOTFOUND' });
  await assert.rejects(periods.path(5, 4), RangeError);
  await assert.rejects(periods.path(0), RangeError);
  const proof = await node.log('steps').prove(1);
  assert.equal(proof.record.seq, count);
  const result = await verifyEntryProof(proof, { publicKey });
  assert.equal(result.valid, true);
  const check = await periods.verify();
  assert.deepEqual(check.problems, []);
  assert.deepEqual(node.errors, []);
  await node.storage.close();
});

// A check in steps of `limit` lists; `between(step)` runs after each
const checkInSteps = async (periods, limit, between = async () => {}) => {
  let check = await periods.verify({ limit });
  let steps = 1;
  while (check.cursor !== null) {
    await between(steps);
    check = await periods.verify({ limit, cursor: check.cursor });
    steps++;
  }
  return { check, steps };
};

const historyNode = async () => {
  const node = await openNode();
  const { log } = node;
  const steps = [0, 1, 3, 12, 13, 14];
  for (let i = 0; i < steps.length; i++) {
    node.clock.time = T0 + steps[i] * FIVE;
    await node.storage.periods.advance();
    await add(log('a'), `a${i}`);
    await add(log('a'), `a${i}x`);
    if (i % 2 === 0) await add(log('b'), `b${i}`);
  }
  node.clock.time = T0 + 15 * FIVE;
  await node.storage.periods.advance();
  await add(log('a'), 'open');
  return node;
};

test('a check names the period of each forged entry', async () => {
  const node = await historyNode();
  const base = await node.storage.periods.verify();
  assert.deepEqual(base.problems, []);
  const seed = new Map(node.disk);
  const clock = { time: node.clock.time };
  await node.storage.close();
  const keys = await keysOf();
  const tampered = async (change) => {
    const next = await openNode({ keys, seed, clock });
    await change(next.files);
    const check = await next.storage.periods.verify();
    for (const limit of [1, 2]) {
      const stepped = await checkInSteps(next.storage.periods, limit);
      assert.deepEqual(stepped.check, check);
      assert.ok(stepped.steps > 1);
    }
    await next.storage.close();
    return check;
  };
  const has = (check, expected) =>
    check.problems.some((problem) => {
      const keys = Object.keys(expected);
      return keys.every((key) => problem[key] === expected[key]);
    });
  const headA = headIn(seed, 'a');
  const third = headA.tail[2];
  const changed = await tampered(async (files) => {
    const head = await readHead(files, 'a');
    head.tail[2].digest = 'f'.repeat(64);
    await writeHead(files, 'a', head);
  });
  assert.equal(changed.valid, false);
  const hashProblem = {
    seq: 3,
    period: third.period,
    reason: 'Entry hash mismatch',
  };
  assert.ok(
    has(changed, { scope: 'a', ...hashProblem }),
    JSON.stringify(changed),
  );
  const rewritten = await tampered(async (files) => {
    const head = await readHead(files, 'a');
    head.tail[2].digest = 'f'.repeat(64);
    await writeHead(files, 'a', await relink('a', head));
  });
  assert.equal(rewritten.valid, false);
  const covers = (check, period) =>
    check.problems.some((problem) => {
      const isRecord = problem.reason.startsWith('Record differs');
      return isRecord && problem.period === period;
    });
  assert.ok(covers(rewritten, third.period), JSON.stringify(rewritten));
  const removed = await tampered(async (files) => {
    const head = await readHead(files, 'b');
    head.tail.pop();
    await writeHead(files, 'b', await relink('b', head));
  });
  assert.equal(removed.valid, false);
  const lastB = headIn(seed, 'b').tail.at(-1);
  assert.ok(covers(removed, lastB.period), JSON.stringify(removed));
  const middle = await tampered(async (files) => {
    const head = await readHead(files, 'b');
    head.tail.splice(1, 1);
    for (let i = 1; i < head.tail.length; i++) head.tail[i].seq = i + 1;
    head.seq = head.tail.length;
    await writeHead(files, 'b', head);
  });
  assert.equal(middle.valid, false);
  const added = await tampered(async (files) => {
    const head = await readHead(files, 'b');
    const copy = { ...head.tail.at(-1), operation: 'forged' };
    head.tail.push(copy);
    await writeHead(files, 'b', await relink('b', head));
  });
  assert.equal(added.valid, false);
  assert.ok(covers(added, lastB.period), JSON.stringify(added));
  const reordered = await tampered(async (files) => {
    const head = await readHead(files, 'a');
    const swap = head.tail[3];
    head.tail[3] = head.tail[4];
    head.tail[4] = swap;
    await writeHead(files, 'a', head);
  });
  assert.equal(reordered.valid, false);
  const unmarked = await tampered(async (files) => {
    const head = await readHead(files, 'a');
    head.tail[1].body = null;
    await writeHead(files, 'a', head);
  });
  const erasure = { scope: 'a', seq: 2, reason: 'Erased without a mark' };
  assert.ok(has(unmarked, { ...erasure, period: headA.tail[1].period }));
  const marked = await tampered(async (files) => {
    const head = await readHead(files, 'a');
    head.tail[1].body = { mark: 3 };
    await writeHead(files, 'a', head);
  });
  assert.deepEqual(marked.problems, []);
  const recordChanged = await tampered((files) =>
    changeRecord(files, 2, (record) => ({ ...record, root: 'e'.repeat(64) })),
  );
  const reason = 'Record differs from the entries';
  const differs = { period: T0 + FIVE, reason };
  assert.ok(has(recordChanged, differs), JSON.stringify(recordChanged));
  const next = { period: T0 + 3 * FIVE, reason: 'Not linked to the record' };
  assert.ok(has(recordChanged, next), JSON.stringify(recordChanged));
  const recordGone = await tampered((files) =>
    changeRecord(files, 3, () => null),
  );
  const gone = { period: T0 + 3 * FIVE, reason: 'Record is missing' };
  assert.ok(has(recordGone, gone), JSON.stringify(recordGone));
  // Record 6 names record 3 by its skip link
  const relinked = await tampered((files) =>
    changeRecord(files, 6, (record) => ({ ...record, skip: record.prev })),
  );
  const skipped = { period: T0 + 14 * FIVE, reason: 'Wrong skip link' };
  assert.ok(has(relinked, skipped), JSON.stringify(relinked));
  const future = await tampered(async (files) => {
    const head = await readHead(files, 'b');
    const copy = { ...head.tail.at(-1), operation: 'later' };
    copy.period = T0 + DAY;
    head.tail.push(copy);
    await writeHead(files, 'b', await relink('b', head));
  });
  const late = { scope: 'b', seq: 4, period: T0 + DAY };
  assert.ok(has(future, { ...late, reason: 'Period from the future' }));
  const untracked = await tampered(async (files) => {
    const slot = slotOf('b');
    await files.remove(
      `periods/tree/lists/${slot.slice(0, 2)}`,
      `${slot}.json`,
    );
  });
  assert.ok(
    has(untracked, { scope: 'b', reason: 'List is missing from the periods' }),
  );
});

// Every way to change one value of a proof: each string, number and null
// in it altered, each key removed and one key added to each object
const mutations = (proof) => {
  const changed = [];
  const resolve = (copy, steps) => {
    let item = copy;
    for (const step of steps) item = item[step];
    return item;
  };
  const change = (label, steps, edit) => {
    const copy = structuredClone(proof);
    edit(resolve(copy, steps));
    changed.push({ label, proof: copy });
  };
  const other = (old) => {
    if (old === null) return 'a'.repeat(64);
    if (typeof old === 'number') return old + 1;
    const last = old.at(-1) === 'a' ? 'b' : 'a';
    return old.slice(0, -1) + last;
  };
  const walk = (item, steps) => {
    const label = steps.join('.');
    const keys = Object.keys(item);
    for (const key of keys) {
      const value = item[key];
      if (value !== null && typeof value === 'object') {
        walk(value, steps.concat(key));
        continue;
      }
      change(`${label}.${key}`, steps, (target) => {
        target[key] = other(target[key]);
      });
    }
    if (Array.isArray(item)) {
      change(`${label} without its last`, steps, (target) => target.pop());
      return;
    }
    for (const key of keys) {
      change(`${label}.${key} removed`, steps, (target) => {
        delete target[key];
      });
    }
    change(`${label} with a key more`, steps, (target) => {
      target.extra = 1;
    });
  };
  walk(proof, []);
  return changed;
};

test('a proof covers every entry of the closed periods', async () => {
  const node = await historyNode();
  const { publicKey } = node.keys;
  const options = { publicKey };
  const scopes = { a: 13, b: 3 };
  const proveAll = async (seq, open) => {
    for (const [scope, last] of Object.entries(scopes)) {
      const log = node.log(scope);
      const page = await log.read({ after: 0, limit: 100 });
      assert.equal(page.entries.length, last);
      for (const entry of page.entries) {
        const where = `${scope} ${entry.seq}`;
        if (open.has(`${scope}${entry.seq}`)) {
          await assert.rejects(log.prove(entry.seq), { code: 'ENOTFOUND' });
          continue;
        }
        const proof = await log.prove(entry.seq);
        assert.equal(proof.record.seq, seq, where);
        const result = await verifyEntryProof(proof, { ...options, entry });
        assert.equal(result.valid, true, `${where}: ${result.reason}`);
        const other = page.entries.find((item) => item.seq !== entry.seq);
        const wrong = await verifyEntryProof(proof, {
          publicKey,
          entry: other,
        });
        assert.equal(wrong.reason, 'Proof of another entry');
      }
    }
  };
  // The newest record is the record of each proof
  await proveAll(6, new Set(['a13']));
  node.clock.time = T0 + 2 * HOUR + MINUTE;
  await node.storage.periods.advance();
  await proveAll(7, new Set());
  const proof = await node.log('a').prove(5);
  const kept = await verifyEntryProof(proof, { trusted: proof.record });
  assert.equal(kept.valid, true);
  const older = (await node.storage.periods.path(6, 6))[0];
  const stale = await verifyEntryProof(proof, { trusted: older });
  assert.equal(stale.reason, 'Untrusted period record');
  const unsigned = await verifyEntryProof(proof, {});
  assert.equal(unsigned.reason, 'Untrusted period record');
  const other = await generateKeys('sign');
  const foreign = await verifyEntryProof(proof, { publicKey: other.publicKey });
  assert.equal(foreign.reason, 'Bad signature');
  const changes = mutations(proof);
  assert.ok(changes.length > 50);
  const page = await node.log('a').read({ after: 4, limit: 1 });
  const entry = page.entries[0];
  for (const { label, proof: changed } of changes) {
    const result = await verifyEntryProof(changed, { ...options, entry });
    assert.equal(result.valid, false, label);
  }
  assert.equal((await verifyEntryProof(null)).reason, 'Invalid proof');
  assert.deepEqual(node.errors, []);
  await node.storage.close();
});

test('a pinned list is proven by the record of its period', async () => {
  const node = await openNode();
  const { periods } = node.storage;
  const { publicKey } = node.keys;
  const log = node.log('a');
  for (let i = 1; i <= 3; i++) await add(log, `a${i}`);
  assert.equal(await log.pin(), T0);
  node.clock.time = T0 + FIVE + MINUTE;
  await add(log, 'a4');
  await add(node.log('b'), 'b1');
  node.clock.time = T0 + 2 * FIVE + MINUTE;
  await periods.advance();
  assert.equal((await periods.head()).seq, 2);
  const page = await log.read({ after: 0, limit: 10 });
  const proof = await log.prove(2, { record: 1 });
  assert.equal(proof.record.seq, 1);
  const entry = page.entries[1];
  const check = await verifyEntryProof(proof, { publicKey, entry });
  assert.equal(check.valid, true, check.reason);
  // An entry of the period after the pinned head is false
  await assert.rejects(log.prove(4, { record: 1 }), {
    code: 'ENOTFOUND',
    message: 'Entry 4 is after record 1',
  });
  await assert.rejects(log.prove(1, { record: 2 }), { code: 'ENOTFOUND' });
  await assert.rejects(node.log('b').prove(1, { record: 1 }), {
    code: 'ENOTFOUND',
  });
  // Without an entry in the period the newest record keeps the pin
  await log.pin();
  node.clock.time = T0 + 3 * FIVE + MINUTE;
  await periods.advance();
  assert.equal((await periods.head()).seq, 2);
  const kept = await log.prove(4, { record: 2 });
  assert.equal(kept.record.seq, 2);
  const last = page.entries[3];
  const valid = await verifyEntryProof(kept, { publicKey, entry: last });
  assert.equal(valid.valid, true, valid.reason);
  await assert.rejects(log.prove(1, { record: 3 }), { code: 'ENOTFOUND' });
  assert.deepEqual(node.errors, []);
  await node.storage.close();
});

test('a proof shows a period that does not cover the entry', async () => {
  const node = await historyNode();
  const proof = await node.log('a').prove(3);
  const { publicKey } = node.keys;
  const late = structuredClone(proof);
  const period = proof.entries[0].period;
  const earlier = { ...late.record, start: period - FIVE, end: period };
  late.record = await signRecord(node.keys, earlier);
  const result = await verifyEntryProof(late, { publicKey });
  assert.equal(result.reason, 'Entry is newer than its period');
  // Without its last entry the path proves the entry above it
  const shorter = structuredClone(proof);
  shorter.entries.pop();
  const above = await verifyEntryProof(shorter, { publicKey });
  assert.equal(above.valid, true);
  const page = await node.log('a').read({ after: 2, limit: 1 });
  const entry = page.entries[0];
  const cut = await verifyEntryProof(shorter, { publicKey, entry });
  assert.equal(cut.reason, 'Proof of another entry');
  await node.storage.close();
});

test('a record a reader kept is compared with the newest one', async () => {
  const node = await historyNode();
  const { keys, storage } = node;
  const { periods } = storage;
  const { publicKey } = keys;
  const compare = (kept, path, options = {}) =>
    comparePeriodRecords(kept, path, { publicKey, ...options });
  const records = await recordsOf(periods);
  assert.equal(records.length, 6);
  const [first, , third] = records;
  const newest = records[5];
  const accepted = (status) => ({
    status,
    record: newest,
    reason: '',
    restart: null,
  });
  assert.deepEqual(await compare(newest, [newest]), accepted('same'));
  assert.deepEqual(await compare(null, [newest]), accepted('extends'));
  const path = await periods.path(third.seq);
  assert.deepEqual(
    path.map((record) => record.seq),
    [6, 3],
  );
  assert.deepEqual(await compare(third, path), accepted('extends'));
  const trusted = await comparePeriodRecords(third, path, { trusted: newest });
  assert.deepEqual(trusted, accepted('extends'));
  const untrusted = await comparePeriodRecords(third, path, { trusted: third });
  assert.equal(untrusted.reason, 'Untrusted period record');
  // The node has no record as new as the kept one
  const rollback = await compare(newest, [third]);
  assert.deepEqual(rollback, {
    status: 'rollback',
    record: third,
    reason: 'The chain went back',
    restart: null,
  });
  // The same seq with another record: two histories, the kept one and the
  // one the path reaches are the evidence
  const forged = await signRecord(keys, { ...third, root: 'c'.repeat(64) });
  assert.deepEqual(await compare(forged, path), {
    status: 'conflict',
    record: third,
    reason: 'Another record under the kept seq',
    restart: null,
  });
  const toFirst = await periods.path(1);
  assert.deepEqual(
    toFirst.map((record) => record.seq),
    [6, 3, 2, 1],
  );
  assert.deepEqual(await compare(first, toFirst), accepted('extends'));
  const short = await compare(first, path);
  assert.equal(short.reason, 'The path misses the kept record');
  const gap = await compare(first, toFirst.toSpliced(1, 1));
  assert.equal(gap.reason, 'Not linked to the record');
  const changed = await signRecord(keys, { ...third, root: 'd'.repeat(64) });
  const swapped = await compare(first, toFirst.with(1, changed));
  assert.equal(swapped.reason, 'Not linked to the record');
  // A newer record that starts before the older one ends
  const back = { ...newest, start: third.start, end: third.end + FIVE };
  const early = await signRecord(keys, back);
  const goesBack = await compare(third, [early, third]);
  assert.equal(goesBack.reason, 'Period goes back');
  const unsigned = { ...newest, signature: 'x' };
  assert.deepEqual(await compare(third, path.with(0, unsigned)), {
    status: 'unverifiable',
    record: unsigned,
    reason: 'Bad signature',
    restart: null,
  });
  const other = await generateKeys('sign');
  const foreign = await compare(third, path, { publicKey: other.publicKey });
  assert.equal(foreign.reason, 'Bad signature');
  const foreignNode = await signRecord(keys, { ...newest, node: 'other' });
  const strange = await compare(third, [foreignNode, third]);
  assert.equal(strange.reason, 'Record of another node');
  // A chain that starts again names no genesis of the node
  const restarted = await signRecord(keys, { ...first, prev: 'f'.repeat(64) });
  const again = await compare(restarted, [restarted]);
  assert.equal(again.reason, 'Wrong chain start');
  // A reader refuses a record more than an hour ahead of its clock
  const before = (time) => () => newest.end - HOUR - time;
  const ahead = await compare(third, path, { now: before(1) });
  assert.equal(ahead.reason, 'Record from the future');
  assert.equal(
    (await compare(third, path, { now: before(0) })).status,
    'extends',
  );
  assert.equal(
    await verifyPeriodRecord(newest, publicKey, { now: before(1) }),
    false,
  );
  assert.equal((await compare(third, [])).reason, 'No records');
  await assert.rejects(compare({}, path), TypeError);
  await storage.close();
});

test('a clock that jumps is held until it is confirmed', async () => {
  const node = await openNode();
  const { storage, log } = node;
  const held = [];
  storage.on('clock', (state) => held.push(state));
  await add(log('a'), 'one');
  // The clock runs a minute ahead of the time that elapsed
  node.clock.elapsed = T0 + 23 * HOUR;
  node.clock.time = T0 + 23 * HOUR + MINUTE;
  assert.equal(storage.periods.state().held, false);
  const first = await add(log('a'), 'two');
  assert.equal(first.period, T0 + 23 * HOUR);
  // A minute more without time elapsing is a jump, however small
  node.clock.time = T0 + 23 * HOUR + 2 * MINUTE + 1;
  assert.equal(storage.periods.state().held, true);
  node.clock.time = T0 + 3 * DAY;
  const state = storage.periods.state();
  assert.equal(state.held, true);
  assert.equal(state.clock, T0 + 3 * DAY);
  assert.equal(state.trusted, T0 + 23 * HOUR + MINUTE);
  const kept = await add(log('a'), 'three');
  assert.equal(kept.period, T0 + 23 * HOUR);
  const records = await storage.periods.advance();
  assert.deepEqual(
    records.map((record) => record.start),
    [T0],
  );
  assert.equal(storage.periods.state().closed, T0);
  await delay(0);
  assert.equal(held.length, 1);
  assert.equal(held[0].held, true);
  // The administrator names a time read elsewhere
  assert.throws(() => storage.periods.confirm(), {
    message: 'Name the time to confirm',
  });
  const far = { time: T0 + 3 * DAY + 2 * MINUTE };
  await assert.rejects(storage.periods.confirm(far), { code: 'ECLOCK' });
  assert.equal(storage.periods.state().held, true);
  const near = { time: T0 + 3 * DAY - MINUTE };
  const confirmed = await storage.periods.confirm(near);
  assert.equal(confirmed.held, false);
  assert.equal(confirmed.trusted, T0 + 3 * DAY);
  assert.equal(confirmed.closed, T0 + 23 * HOUR);
  const later = await add(log('a'), 'four');
  assert.equal(later.period, T0 + 3 * DAY);
  // A clock that goes back moves no period back
  node.clock.time = T0 + 2 * DAY;
  assert.equal(storage.periods.state().held, false);
  assert.equal(storage.periods.state().trusted, T0 + 3 * DAY);
  const back = await add(log('a'), 'five');
  assert.equal(back.period, T0 + 3 * DAY);
  const behind = await storage.periods.confirm({ time: T0 + 2 * DAY });
  assert.equal(behind.trusted, T0 + 3 * DAY);
  delete node.clock.elapsed;
  node.clock.time = T0 + 3 * DAY + FIVE + MINUTE;
  const closed = await storage.periods.advance();
  assert.equal(closed.at(-1).start, T0 + 3 * DAY);
  assert.equal(closed.at(-1).count, 1);
  const check = await storage.periods.verify();
  assert.deepEqual(check.problems, []);
  // A day without the node is trusted, more than a day is held at open
  node.clock.time = T0 + 4 * DAY;
  const next = await reopen(node);
  assert.equal(next.storage.periods.state().held, false);
  next.clock.time = T0 + 6 * DAY;
  const away = await reopen(next);
  const events = [];
  away.storage.on('clock', (event) => events.push(event));
  assert.equal(away.storage.periods.state().held, true);
  assert.equal(away.storage.periods.state().trusted, T0 + 4 * DAY);
  await delay(0);
  const entry = await add(away.log('a'), 'six');
  assert.equal(entry.period, T0 + 4 * DAY);
  await away.storage.periods.confirm({ time: T0 + 6 * DAY });
  assert.equal((await add(away.log('a'), 'seven')).period, T0 + 6 * DAY);
  // A clock behind the time saved at the close keeps that time
  away.clock.time = T0 + 5 * DAY;
  const behindOpen = await reopen(away);
  assert.equal(behindOpen.storage.periods.state().trusted, T0 + 6 * DAY);
  assert.deepEqual(behindOpen.errors, []);
  await behindOpen.storage.close();
});

test('an invalid clock fails the append and not the periods', async () => {
  const node = await openNode();
  await add(node.log('a'), 'one');
  node.clock.time = Number.NaN;
  await assert.rejects(add(node.log('a'), 'two'), TypeError);
  await assert.rejects(node.storage.periods.advance(), TypeError);
  node.clock.time = T0 + FIVE;
  assert.equal((await node.storage.periods.advance()).length, 1);
  await node.storage.close();
});

const failingFiles = async (seed) => {
  const crash = await crashable(seed);
  // The first `skip` writes into `folder` go through, the next `count` fail
  const failure = { folder: '', count: 0, skip: 0 };
  const write = async (folder, name, text, options) => {
    if (failure.count > 0 && folder.startsWith(failure.folder)) {
      if (failure.skip > 0) {
        failure.skip--;
      } else {
        failure.count--;
        throw new Error('No space left');
      }
    }
    return crash.files.write(folder, name, text, options);
  };
  return { crash: { ...crash, files: { ...crash.files, write } }, failure };
};

test('an erasure waits an hour after the step it was asked in', async () => {
  const { crash, failure } = await failingFiles();
  const node = await openNode({ crash });
  const { storage } = node;
  const log = node.log('a');
  for (let i = 1; i <= 40; i++) await add(log, `e${i}`, { text: `entry ${i}` });
  await assert.rejects(log.erase(2, { mark: 2 }), RangeError);
  await assert.rejects(log.erase(2, { mark: 41 }), { code: 'ENOTFOUND' });
  assert.equal(await log.erase(2, { mark: 40 }), 'marked');
  assert.equal(await log.erase(3, { mark: 40 }), 'marked');
  assert.equal(await log.erase(35, { mark: 40 }), 'marked');
  const read = async (seq) =>
    (await log.read({ after: seq - 1, limit: 1 })).entries[0];
  assert.equal((await read(2)).erased, false);
  assert.equal(await log.restore(3), true);
  assert.equal(await log.restore(3), false);
  assert.equal(await log.restore(4), false);
  node.clock.time = T0 + 30 * MINUTE;
  await storage.periods.advance();
  assert.equal((await read(2)).erased, false);
  assert.deepEqual((await read(2)).content, { text: 'entry 2' });
  const proofBefore = await log.prove(2);
  failure.folder = 'entries/';
  failure.count = 1;
  node.clock.time = T0 + HOUR + MINUTE;
  await storage.periods.advance();
  assert.equal(node.errors.length, 1);
  assert.equal(node.errors[0].message, 'No space left');
  const erasedFirst = [(await read(2)).erased, (await read(35)).erased];
  assert.equal(erasedFirst.filter(Boolean).length, 1);
  assert.equal((await node.files.list(MARKS)).length, 1);
  await storage.periods.advance();
  assert.equal((await read(2)).erased, true);
  assert.equal((await read(2)).content, null);
  assert.equal((await read(35)).erased, true);
  assert.equal((await read(3)).erased, false);
  assert.deepEqual(await node.files.list(MARKS), []);
  assert.equal(await log.restore(2), false);
  assert.equal(await log.restoreUntil(2), null);
  assert.equal(await log.restoreUntil(4), null);
  // Asked again in a later step, an erasure keeps its first mark and hour
  assert.equal(await log.erase(3, { mark: 40 }), 'marked');
  assert.equal(await log.restoreUntil(3), T0 + 2 * HOUR);
  node.clock.time = T0 + HOUR + 20 * MINUTE;
  assert.equal(await log.erase(3, { mark: 40 }), 'marked');
  assert.equal(await log.restoreUntil(3), T0 + 2 * HOUR);
  assert.equal((await node.files.list(MARKS)).length, 1);
  node.clock.time = T0 + 2 * HOUR;
  await storage.periods.advance();
  assert.equal((await read(3)).erased, true);
  assert.equal(await log.erase(3, { mark: 40 }), 'erased');
  assert.deepEqual(await node.files.list(MARKS), []);
  const proof = await log.prove(2);
  const { publicKey } = node.keys;
  assert.equal((await verifyEntryProof(proof, { publicKey })).valid, true);
  assert.deepEqual(proof.entries, proofBefore.entries);
  const check = await storage.periods.verify();
  assert.deepEqual(check.problems, []);
  assert.equal((await log.verify()).valid, true);
  assert.equal(node.errors.length, 1);
  await storage.close();
});

test('an old entry can be restored for an hour after its mark', async () => {
  const node = await openNode();
  const { storage } = node;
  const log = node.log('old');
  for (let i = 1; i <= 3; i++) await add(log, `e${i}`, { text: `entry ${i}` });
  node.clock.time = T0 + 10 * DAY;
  const mark = await add(log, 'mark');
  await storage.periods.advance();
  const read = async (seq) =>
    (await log.read({ after: seq - 1, limit: 1 })).entries[0];
  // Marked, taken back after 50 minutes
  assert.equal(await log.erase(2, { mark: mark.seq }), 'marked');
  assert.equal(await log.restoreUntil(2), T0 + 10 * DAY + HOUR);
  node.clock.time = T0 + 10 * DAY + 50 * MINUTE;
  await storage.periods.advance();
  assert.equal((await read(2)).erased, false);
  assert.equal(await log.restore(2), true);
  assert.equal(await log.restoreUntil(2), null);
  // Marked again: erased an hour later, not at the hour of the first mark
  assert.equal(await log.erase(2, { mark: mark.seq }), 'marked');
  const until = T0 + 10 * DAY + 50 * MINUTE + HOUR;
  assert.equal(await log.restoreUntil(2), until);
  node.clock.time = T0 + 10 * DAY + HOUR + MINUTE;
  await storage.periods.advance();
  assert.equal((await read(2)).erased, false);
  node.clock.time = until - MINUTE;
  await storage.periods.advance();
  assert.equal((await read(2)).erased, false);
  node.clock.time = until;
  assert.equal(await log.restore(2), false);
  await storage.periods.advance();
  assert.equal((await read(2)).erased, true);
  assert.equal((await read(2)).content, null);
  assert.deepEqual((await read(3)).content, { text: 'entry 3' });
  assert.equal(await log.restoreUntil(2), null);
  assert.deepEqual(await node.files.list(MARKS), []);
  const check = await storage.periods.verify();
  assert.deepEqual(check.problems, []);
  assert.deepEqual(node.errors, []);
  await storage.close();
});

test('a mark made while marks are erased is erased later', async () => {
  const crash = await crashable();
  const hook = { after: null };
  const list = async (folder) => {
    const names = await crash.files.list(folder);
    if (folder !== MARKS || hook.after === null) return names;
    const { after } = hook;
    hook.after = null;
    await after();
    return names;
  };
  const files = { ...crash.files, list };
  const node = await openNode({ crash: { ...crash, files } });
  const { storage } = node;
  const log = node.log('a');
  for (let i = 1; i <= 6; i++) await add(log, `e${i}`);
  assert.equal(await log.erase(1, { mark: 6 }), 'marked');
  node.clock.time = T0 + HOUR + MINUTE;
  for (let i = 7; i <= 9; i++) await add(log, `e${i}`);
  // The pass has listed the marks when the next one is made
  let marked = '';
  hook.after = async () => {
    marked = await log.erase(8, { mark: 9 });
  };
  await storage.periods.advance();
  assert.equal(marked, 'marked');
  const read = async (seq) =>
    (await log.read({ after: seq - 1, limit: 1 })).entries[0];
  assert.equal((await read(1)).erased, true);
  assert.equal((await read(8)).erased, false);
  node.clock.time = T0 + 2 * HOUR + MINUTE;
  await storage.periods.advance();
  assert.equal((await read(8)).erased, true);
  assert.deepEqual(await node.files.list(MARKS), []);
  assert.deepEqual(node.errors, []);
  await storage.close();
});

test('appends and proofs go on while a period closes', async () => {
  const node = await openNode();
  const { storage } = node;
  for (let i = 0; i < 300; i++) await add(node.log(`list-${i}`), 'old');
  node.clock.time = T0 + FIVE;
  await storage.periods.advance();
  for (let i = 0; i < 300; i++) await add(node.log(`list-${i}`), 'next');
  node.clock.time = T0 + 2 * FIVE;
  const closing = storage.periods.advance();
  const appended = [];
  const proofs = [];
  for (let i = 0; i < 20; i++) {
    appended.push(add(node.log(`new-${i}`), 'during'));
    appended.push(add(node.log(`list-${i}`), 'during'));
    proofs.push(node.log(`list-${i}`).prove(1));
  }
  const entries = await Promise.all(appended);
  for (const entry of entries) assert.equal(entry.period, T0 + 2 * FIVE);
  const records = await closing;
  assert.equal(records.length, 1);
  assert.equal(records[0].start, T0 + FIVE);
  assert.equal(records[0].count, 300);
  const { publicKey } = node.keys;
  for (const proof of await Promise.all(proofs)) {
    const result = await verifyEntryProof(proof, { publicKey });
    assert.equal(result.valid, true);
    assert.deepEqual(result.record, records[0]);
  }
  await assert.rejects(node.log('new-0').prove(1), { code: 'ENOTFOUND' });
  await assert.rejects(node.log('list-0').prove(3), { code: 'ENOTFOUND' });
  node.clock.time = T0 + 3 * FIVE;
  const next = await storage.periods.advance();
  assert.equal(next[0].count, 320);
  const late = await node.log('new-0').prove(1);
  assert.equal((await verifyEntryProof(late, { publicKey })).valid, true);
  const check = await storage.periods.verify();
  assert.deepEqual(check.problems, []);
  assert.deepEqual(node.errors, []);
  await storage.close();
});

test('periods start with the storage and stay with it', async () => {
  const plain = await openNode({ periods: 'none' });
  assert.equal(plain.storage.periods, null);
  await add(plain.log('a'), 'one');
  await assert.rejects(plain.log('a').prove(1), { code: 'EINVALID' });
  await assert.rejects(plain.log('a').erase(1, { mark: 1 }), RangeError);
  await add(plain.log('a'), 'two');
  assert.equal(await plain.log('a').erase(1, { mark: 2 }), 'erased');
  assert.equal(await plain.log('a').restore(1), false);
  await plain.storage.close();
  const late = openNode({ seed: plain.disk });
  await assert.rejects(late, { code: 'ECONFLICT' });
  const node = await openNode();
  await add(node.log('a'), 'one');
  await node.storage.close();
  const without = openNode({ seed: node.disk, periods: 'none' });
  await assert.rejects(without, { code: 'ECONFLICT' });
  const again = await openNode({ seed: node.disk });
  assert.deepEqual(again.errors, []);
  await again.storage.close();
});

test('a time that fails to save at the close is reported', async () => {
  const { crash, failure } = await failingFiles();
  const node = await openNode({ crash });
  await add(node.log('a'), 'one');
  node.clock.time = T0 + MINUTE;
  failure.folder = 'periods';
  failure.count = 1;
  await node.storage.close();
  assert.equal(node.errors.length, 1);
  assert.equal(node.errors[0].message, 'No space left');
  // The time saved before stays: a clock behind the lost one is trusted
  const clock = { time: T0 };
  const next = await openNode({ keys: node.keys, seed: node.disk, clock });
  assert.equal(next.storage.periods.state().trusted, T0);
  await next.storage.close();
});

test('a storage closes while a period closes', async () => {
  const node = await openNode();
  for (let i = 0; i < 200; i++) await add(node.log(`list-${i}`), 'one');
  node.clock.time = T0 + FIVE;
  const pass = node.storage.periods.advance();
  await node.storage.close();
  const records = await pass;
  assert.equal(records.length, 1);
  assert.equal(records[0].count, 200);
  const next = await openNode({ keys: node.keys, seed: node.disk });
  next.clock.time = T0 + FIVE;
  const kept = await recordsOf(next.storage.periods);
  assert.deepEqual(kept, records);
  const check = await next.storage.periods.verify();
  assert.deepEqual(check.problems, []);
  assert.deepEqual(node.errors, []);
  assert.deepEqual(next.errors, []);
  await next.storage.close();
});

test('a close waits for a locked key store', async () => {
  const unlockKey = await createUnlockKey();
  const signer = { keyId: 'periods' };
  const periods = { node: 'node-1', signer };
  const first = await openNode({ unlockKey, periods });
  await first.storage.keys.loadOrCreate('periods', 'sign');
  const { publicKey } = await first.storage.keys.loadPublic('periods');
  for (const scope of ['a', 'b']) await add(first.log(scope), `${scope}1`);
  first.clock.time = T0 + FIVE;
  const [older] = await first.storage.periods.advance();
  assert.equal(await verifyPeriodRecord(older, publicKey), true);
  for (const scope of ['a', 'c']) await add(first.log(scope), `${scope}2`);
  const seed = new Map(first.disk);
  const keys = first.keys;
  await first.storage.close();
  const at = { time: T0 + 2 * FIVE };
  // The same files closed without a lock
  const twin = await openNode({ keys, seed, unlockKey, periods, clock: at });
  const twins = await recordsOf(twin.storage.periods);
  const expected = twins.find((record) => record.start === T0 + FIVE);
  await twin.storage.close();
  const node = await openNode({ keys, seed, unlockKey, periods });
  node.clock.time = T0 + FIVE + MINUTE;
  await node.storage.keys.lock();
  node.clock.time = T0 + 2 * FIVE;
  await assert.rejects(node.storage.periods.advance());
  assert.deepEqual(await recordsOf(node.storage.periods), [older]);
  const during = await add(node.log('a'), 'a3');
  assert.equal(during.period, T0 + 2 * FIVE);
  const proof = await node.log('b').prove(1);
  const kept = await verifyEntryProof(proof, { publicKey });
  assert.deepEqual(kept.record, older);
  await assert.rejects(node.log('c').prove(1), { code: 'ENOTFOUND' });
  const check = await node.storage.periods.verify();
  assert.deepEqual(check.problems, []);
  // The unlock starts the pass that closes the waiting period
  const storage = node.storage;
  const closing = new Promise((resolve) => {
    storage.on('periods', resolve);
  });
  await node.storage.keys.unlock(unlockKey);
  const [waited] = await closing;
  assert.equal(await periodHash(waited), await periodHash(expected));
  node.clock.time = T0 + 3 * FIVE;
  const closed = await node.storage.periods.advance();
  assert.equal(closed.length, 1);
  assert.equal(closed[0].start, T0 + 2 * FIVE);
  const late = await node.log('a').prove(3);
  assert.equal((await verifyEntryProof(late, { publicKey })).valid, true);
  assert.deepEqual(node.errors, []);
  await node.storage.close();
});

test('an unfinished close keeps proofs back until it is done', async () => {
  const unlockKey = await createUnlockKey();
  const periods = { node: 'node-1', signer: { keyId: 'periods' } };
  const first = await openNode({ unlockKey, periods });
  await first.storage.keys.loadOrCreate('periods', 'sign');
  const { publicKey } = await first.storage.keys.loadPublic('periods');
  for (const scope of ['a', 'b']) await add(first.log(scope), `${scope}1`);
  first.clock.time = T0 + FIVE;
  await first.storage.periods.advance();
  for (const scope of ['a', 'c']) await add(first.log(scope), `${scope}2`);
  const seed = new Map(first.disk);
  const { keys } = first;
  await first.storage.close();
  const start = T0 + FIVE + MINUTE;
  const end = T0 + 2 * FIVE;
  const at = { time: start };
  const clean = await openNode({ keys, seed, unlockKey, periods, clock: at });
  clean.crashAfter();
  clean.clock.time = end;
  const [expected] = await clean.storage.periods.advance();
  const total = clean.changes.length;
  await clean.storage.close();
  const outcomes = new Set();
  for (let cut = 0; cut < total; cut++) {
    const clock = { time: start };
    const node = await openNode({ keys, seed, unlockKey, periods, clock });
    node.crashAfter(cut);
    node.clock.time = end;
    await node.storage.periods.advance().catch(() => {});
    const disk = new Map(node.disk);
    await node.storage.close().catch(() => {});
    const options = { keys, seed: disk, periods, clock, pass: false };
    const locked = await openNode(options);
    const pass = await locked.storage.periods.advance().catch((e) => e);
    const isWaiting = pass instanceof Error;
    const proving = locked.log('b').prove(1);
    const proof = await proving.catch((error) => error.code);
    if (proof === 'EBUSY') outcomes.add('busy');
    else if (isWaiting) outcomes.add('waiting');
    else outcomes.add('closed');
    if (proof !== 'EBUSY') {
      const result = await verifyEntryProof(proof, { publicKey });
      assert.equal(result.valid, true, `cut ${cut}`);
    }
    const check = await locked.storage.periods.verify();
    assert.deepEqual(check.problems, [], `cut ${cut}`);
    await locked.storage.keys.unlock(unlockKey);
    await locked.storage.periods.advance();
    const records = await recordsOf(locked.storage.periods);
    const record = records.find((item) => item.start === T0 + FIVE);
    const hash = await periodHash(record);
    assert.equal(hash, await periodHash(expected), `cut ${cut}`);
    const late = await locked.log('c').prove(1);
    assert.equal((await verifyEntryProof(late, { publicKey })).valid, true);
    assert.deepEqual(locked.errors, []);
    await locked.storage.close();
  }
  assert.deepEqual([...outcomes].sort(), ['busy', 'closed', 'waiting']);
});

test('a device away for days checks the newest record by its own', async () => {
  const node = await openNode();
  const { storage, keys } = node;
  const { publicKey } = keys;
  const at = async (time, text) => {
    node.clock.time = time;
    await add(node.log('chat'), text);
  };
  await at(T0 + 3 * HOUR, 'morning');
  node.clock.time = T0 + 3 * HOUR + FIVE;
  await storage.periods.advance();
  const kept = await storage.periods.head();
  for (let hour = 4; hour < 72; hour += 5) {
    await at(T0 + hour * HOUR, `at ${hour}`);
  }
  node.clock.time = T0 + 3 * DAY;
  await storage.periods.advance();
  const newest = await storage.periods.head();
  assert.equal(newest.seq, 15);
  // Back after three days: the path down to the record it kept
  const path = await storage.periods.path(kept.seq);
  assert.deepEqual(
    path.map((record) => record.seq),
    [15, 14, 7, 6, 3, 2, 1],
  );
  const back = await comparePeriodRecords(kept, path, { publicKey });
  assert.deepEqual(back, {
    status: 'extends',
    record: newest,
    reason: '',
    restart: null,
  });
  // A proof of the morning entry ends in the newest record, which the
  // device now keeps
  const proof = await node.log('chat').prove(1);
  const checked = await verifyEntryProof(proof, { trusted: newest });
  assert.equal(checked.valid, true);
  // A device that kept only the old record checks the proof's record
  // against it through the path between them
  const signed = await verifyEntryProof(proof, { publicKey });
  assert.equal(signed.valid, true);
  const between = await storage.periods.path(kept.seq, proof.record.seq);
  const trusted = { trusted: proof.record };
  const linked = await comparePeriodRecords(kept, between, trusted);
  assert.equal(linked.status, 'extends');
  // A node that rewrote its history from the kept seq on
  const rewritten = await signRecord(keys, { ...kept, root: 'd'.repeat(64) });
  const split = await comparePeriodRecords(rewritten, path, { publicKey });
  assert.equal(split.status, 'conflict');
  assert.deepEqual(split.record, kept);
  await storage.close();
});

// A node whose records a key store signs, without a fixed version
const openRotating = async (options = {}) => {
  const unlockKey = await createUnlockKey();
  const signer = { keyId: 'periods' };
  const periods = { node: 'node-1', signer, ...options.periods };
  const node = await openNode({ unlockKey, periods });
  await node.storage.keys.loadOrCreate('periods', 'sign');
  return { ...node, unlockKey, periods };
};

const trustedOf = (history, at = 0) => {
  const { version, publicKey } = history.versions[at];
  return { version, publicKey };
};

// Closes one period with an entry in it
const closeOne = async (node, step) => {
  await add(node.log('a'), `a${step}`);
  node.clock.time = T0 + step * FIVE;
  const [record] = await node.storage.periods.advance();
  return record;
};

test('a period block takes 16 records and a path reads it once', async (t) => {
  const crash = await crashable();
  const reads = [];
  const read = (folder, name) => {
    if (folder === RECORDS) reads.push(name);
    return crash.files.read(folder, name);
  };
  const files = { ...crash.files, read };
  const node = await openNode({ crash: { ...crash, files } });
  t.after(() => node.storage.close());
  const { periods } = node.storage;
  for (let seq = 1; seq <= 35; seq++) {
    node.crashAfter();
    await closeOne(node, seq);
    const writes = node.changes.filter((name) => name.startsWith(RECORDS));
    const block = Math.floor((seq - 1) / 16);
    assert.deepEqual(writes, [`${RECORDS}/${block}.json`]);
  }
  assert.deepEqual((await files.list(RECORDS)).sort(), [
    '0.json',
    '1.json',
    '2.json',
  ]);
  reads.length = 0;
  const path = await periods.path(1);
  const blocks = path.map(({ seq }) => Math.floor((seq - 1) / 16));
  assert.deepEqual(
    reads,
    [...new Set(blocks)].map((n) => `${n}.json`),
  );
  reads.length = 0;
  assert.deepEqual((await periods.verify()).problems, []);
  assert.deepEqual(reads, ['0.json', '1.json', '2.json']);
});

test('a close refuses a damaged open period block', async (t) => {
  const node = await chainNode(5);
  t.after(() => node.storage.close());
  const { files, storage } = node;
  const name = '0.json';
  const records = JSON.parse(await files.read(RECORDS, name));
  const damaged = { ...records[1], seq: 3 };
  const unsigned = { ...records[1], signature: '' };
  const other = await signRecord(node.keys, {
    ...records[1],
    root: records[0].root,
  });
  await add(node.log('steps'), 'next');
  node.clock.time += FIVE;
  for (const value of [
    records.with(1, damaged),
    records.with(1, unsigned),
    records.with(1, null),
    records.slice(0, 4),
    [],
    {},
    Array(17).fill(records[0]),
    records.with(1, other),
  ]) {
    const text = JSON.stringify(value);
    await files.write(RECORDS, name, text);
    await assert.rejects(storage.periods.advance(), { code: 'ECORRUPT' });
    assert.equal(await files.read(RECORDS, name), text);
  }
  await files.remove(RECORDS, name);
  await assert.rejects(storage.periods.advance(), { code: 'ECORRUPT' });
  assert.equal(await files.read(RECORDS, name), undefined);
  await files.write(RECORDS, name, JSON.stringify(records.with(1, damaged)));
  const { problems } = await storage.periods.verify();
  assert.deepEqual(
    problems.map(({ seq }) => seq),
    [2],
  );
  assert.deepEqual(await storage.periods.path(3, 3), [records[2]]);
  await assert.rejects(storage.periods.path(2, 2), /record 2 is damaged/);
  await files.write(RECORDS, name, JSON.stringify(records));
  assert.equal((await storage.periods.advance())[0].seq, 6);
});

test('a damaged newest record is reported once for all lists', async (t) => {
  const node = await historyNode();
  t.after(() => node.storage.close());
  await changeRecord(node.files, 6, (record) => ({ ...record, node: 'other' }));
  const { problems } = await node.storage.periods.verify();
  assert.deepEqual(
    problems.map(({ seq }) => seq),
    [6],
  );
});

test('a restored head inside a block keeps the records above it', async (t) => {
  const node = await chainNode(14);
  const seed = new Map(node.disk);
  for (let seq = 15; seq <= 19; seq++) {
    await add(node.log('steps'), `e${seq - 1}`);
    node.clock.time += FIVE;
    await node.storage.periods.advance();
  }
  await node.storage.close();
  for (const [name, text] of node.disk) {
    if (name.startsWith(RECORDS)) seed.set(name, text);
  }
  const back = await openNode({ seed, clock: node.clock });
  t.after(() => back.storage.close());
  const { periods } = back.storage;
  const { problems } = await periods.verify();
  assert.deepEqual(
    problems.map(({ seq }) => seq),
    [15, 16, 17, 18, 19],
  );
  await add(back.log('steps'), 'different');
  back.clock.time += FIVE;
  await assert.rejects(periods.advance(), /record 15 is damaged/);
  assert.equal(
    back.changes.some((name) => name.startsWith(RECORDS)),
    false,
  );
});

test('a saved period block survives a crash and a key rotation', async (t) => {
  const node = await openRotating();
  const { storage, files, unlockKey, periods, clock } = node;
  t.after(() => storage.close());
  for (let seq = 1; seq < 16; seq++) await closeOne(node, seq);
  const write = files.write;
  let cut;
  files.write = async (folder, name, text, options) => {
    await write(folder, name, text, options);
    if (folder === RECORDS) cut = new Map(node.disk);
  };
  const saved = await closeOne(node, 16);
  assert.equal(JSON.parse(cut.get('periods/state.json')).head.seq, 15);
  assert.deepEqual(JSON.parse(cut.get(`${RECORDS}/0.json`))[15], saved);
  await storage.keys.rotate('periods');
  for (const [name, text] of node.disk) {
    if (name.startsWith('keys/')) cut.set(name, text);
  }
  const back = await openNode({ seed: cut, unlockKey, periods, clock });
  t.after(() => back.storage.close());
  assert.deepEqual(await back.storage.periods.head(), saved);
  assert.equal(
    back.changes.some((name) => name.startsWith(RECORDS)),
    false,
  );
  assert.equal((await closeOne(back, 17)).signerVersion, 2);
  const history = await back.storage.periods.keyHistory();
  assert.deepEqual(
    history.versions.map(({ first }) => first),
    [1, 17],
  );
  assert.deepEqual((await back.storage.periods.verify()).problems, []);
});

const spkiOf = async (key) =>
  Buffer.from(await exportKey(key, 'spki')).toString('base64url');

test('a rotation signs the records from the next seq', async () => {
  const node = await openRotating();
  const { storage } = node;
  assert.equal(await storage.periods.keyHistory(), null);
  const early = await closeOne(node, 1);
  assert.equal(early.signerVersion, 1);
  const before = await storage.periods.keyHistory();
  const fields = ['version', 'publicKey', 'first', 'endorsement', 'proof'];
  assert.deepEqual(Object.keys(before.versions[0]), [...fields, 'admin']);
  assert.deepEqual(
    before.versions.map((item) => [item.version, item.first]),
    [[1, 1]],
  );
  const trusted = trustedOf(before);
  await storage.keys.rotate('periods');
  await add(node.log('b'), 'b1');
  const late = await closeOne(node, 2);
  assert.equal(late.signerVersion, 2);
  assert.equal(late.prev, await periodHash(early));
  const history = await storage.periods.keyHistory();
  const check = await verifyNodeKeys(history, { trusted });
  assert.equal(check.valid, true);
  assert.deepEqual(
    check.versions.map((item) => [item.version, item.first, item.endorsed]),
    [
      [1, 1, true],
      [2, 2, true],
    ],
  );
  const { publicKey } = check;
  assert.equal(await verifyPeriodRecord(early, publicKey), true);
  assert.equal(await verifyPeriodRecord(late, publicKey), true);
  const path = await storage.periods.path(early.seq);
  const compared = await comparePeriodRecords(early, path, { publicKey });
  assert.equal(compared.status, 'extends');
  // A client that knows only the first version asks for the history
  const old = await verifyNodeKeys(before, { trusted });
  const unknown = await comparePeriodRecords(early, path, {
    publicKey: old.publicKey,
  });
  assert.equal(unknown.status, 'unverifiable');
  assert.equal(unknown.reason, 'Unknown key version');
  const proof = await node.log('a').prove(1);
  assert.equal((await verifyEntryProof(proof, { publicKey })).valid, true);
  // A client that first saw the second version trusts the first through it
  const back = await verifyNodeKeys(history, {
    trusted: trustedOf(history, 1),
  });
  assert.equal(back.valid, true);
  assert.equal(await verifyPeriodRecord(early, back.publicKey), true);
  assert.deepEqual((await storage.periods.verify()).problems, []);
  const again = await reopen(node, { unlockKey: node.unlockKey });
  assert.deepEqual((await again.storage.periods.verify()).problems, []);
  assert.deepEqual(node.errors, []);
  assert.deepEqual(again.errors, []);
  await again.storage.close();
});

test('a forged key version is refused', async () => {
  const node = await openRotating();
  const { storage } = node;
  const record = await closeOne(node, 1);
  await storage.keys.rotate('periods');
  const second = await closeOne(node, 2);
  const history = await storage.periods.keyHistory();
  const trusted = trustedOf(history);
  const { publicKey } = await verifyNodeKeys(history, { trusted });
  assert.equal(await verifyPeriodRecord(record, publicKey), true);
  const compare = (forged) =>
    comparePeriodRecords(null, [forged], { publicKey });
  // The number changed under the signature: version 2 signs from seq 2
  const renamed = { ...record, signerVersion: 2 };
  assert.equal(await verifyPeriodRecord(renamed, publicKey), false);
  const outside = 'Key version does not sign this record';
  assert.equal((await compare(renamed)).reason, outside);
  // The old key signs a record that names the new version
  const old = await storage.keys.load('periods', { version: 1 });
  const hash = await periodHash(second);
  const signature = await sign(old.privateKey, DOMAIN, hash);
  const claimed = { ...second, signature };
  assert.equal(await verifyPeriodRecord(claimed, publicKey), false);
  assert.equal((await compare(claimed)).status, 'unverifiable');
  assert.equal((await compare(claimed)).reason, 'Bad signature');
  const ahead = { ...record, signerVersion: 7 };
  assert.equal((await compare(ahead)).reason, 'Unknown key version');
  // The node finds a stored record whose signature was changed
  await changeRecord(node.files, second.seq, () => claimed);
  const { problems } = await storage.periods.verify();
  assert.deepEqual(
    problems.map((problem) => problem.reason),
    ['Bad signature'],
  );
  await storage.close();
});

test('a node key history shows each version nothing endorses', async () => {
  const node = await openRotating();
  const { storage } = node;
  await closeOne(node, 1);
  await storage.keys.rotate('periods');
  await closeOne(node, 2);
  // Two rotations between closes: the newest joins, endorsed by the last
  await storage.keys.rotate('periods');
  await storage.keys.rotate('periods');
  await closeOne(node, 3);
  const history = await storage.periods.keyHistory();
  const trusted = trustedOf(history);
  const endorsedOf = async (versions, from = trusted) => {
    const check = await verifyNodeKeys(
      { ...history, versions },
      { trusted: from },
    );
    const list = check.versions.map((item) => item.endorsed);
    return { list, reason: check.reason, valid: check.valid, check };
  };
  const whole = await endorsedOf(history.versions);
  assert.deepEqual(whole.list, [true, true, true]);
  const [v1, v2, v3] = history.versions;
  assert.deepEqual([v3.version, v3.first], [3, 3]);
  const missing = await endorsedOf([v1, { ...v2, endorsement: null }, v3]);
  assert.deepEqual(missing.list, [true, false, false]);
  assert.equal(missing.valid, false);
  assert.equal(missing.reason, 'Version 2 is not endorsed');
  const record = { node: history.node, signerVersion: 2, seq: 2 };
  assert.equal(await missing.check.publicKey(record), null);
  assert.ok(await whole.check.publicKey(record));
  // The key of one node signs no record of another
  const foreign = { ...record, node: `${history.node}-other` };
  assert.equal(await whole.check.publicKey(foreign), null);
  // A version signs only the records from its first to the next one's
  assert.equal(await whole.check.publicKey({ ...record, seq: 1 }), false);
  assert.equal(await whole.check.publicKey({ ...record, seq: 3 }), false);
  const fromNewest = { version: 3, publicKey: v3.publicKey };
  const missingBack = await endorsedOf(
    [v1, { ...v2, endorsement: null }, v3],
    fromNewest,
  );
  assert.deepEqual(missingBack.list, [false, true, true]);
  // A signature of another link, or the proof in the endorsement's place
  const copied = await endorsedOf([v1, v2, { ...v3, endorsement: v2.proof }]);
  assert.deepEqual(copied.list, [true, true, false]);
  const swapped = await endorsedOf([v1, { ...v2, endorsement: v2.proof }, v3]);
  assert.deepEqual(swapped.list, [true, false, false]);
  const otherProof = await endorsedOf([v1, { ...v2, proof: v1.proof }, v3]);
  assert.deepEqual(otherProof.list, [true, false, false]);
  // Both signatures cover the first record of each version
  const moved = await endorsedOf([
    v1,
    { ...v2, first: 2 },
    { ...v3, first: 9 },
  ]);
  assert.deepEqual(moved.list, [true, true, false]);
  // A version planted after the newest one, signed by its own key only
  const planted = await generateKeys('sign');
  const text = await spkiOf(planted.publicKey);
  const fourth = { ...v3, version: 4, first: 4, publicKey: text };
  const plantedCheck = await endorsedOf([v1, v2, v3, fourth]);
  assert.deepEqual(plantedCheck.list, [true, true, true, false]);
  assert.equal(plantedCheck.reason, 'Version 4 is not endorsed');
  const other = { version: 1, publicKey: text };
  const replaced = await endorsedOf(history.versions, other);
  assert.equal(replaced.reason, 'Another key under the trusted version');
  assert.deepEqual(replaced.list, [false, false, false]);
  const gone = await endorsedOf([v2, v3]);
  assert.equal(gone.reason, 'The trusted version is missing');
  const secret = { ...v2, privateKey: 'x' };
  const leaked = await endorsedOf([v1, secret, v3]);
  assert.equal(leaked.reason, 'Invalid key history');
  const early = await endorsedOf([v1, { ...v2, first: 1 }, v3]);
  assert.equal(early.reason, 'Invalid key history');
  // A reader that saw version 3 refuses a history cut below it, where the
  // replaced version 2 would sign on
  const cut = { ...history, versions: [v1, v2] };
  const seen = await verifyNodeKeys(cut, { trusted, seen: 3 });
  assert.equal(seen.reason, 'The history ends below version 3');
  assert.equal(await seen.publicKey({ ...record, seq: 3 }), null);
  const kept = await verifyNodeKeys(history, { trusted, seen: 3 });
  assert.equal(kept.valid, true);
  await assert.rejects(verifyNodeKeys(history, { trusted, seen: -1 }), {
    message: 'Invalid seen key version',
  });
  await assert.rejects(() => verifyNodeKeys(history), TypeError);
  await assert.rejects(() => verifyNodeKeys(history, { trusted: 1 }), {
    message: 'Invalid trusted key version',
  });
  assert.deepEqual(node.errors, []);
  await storage.close();
});

test('an administrator endorses every version of the node key', async () => {
  const admin = await generateKeys('sign');
  const node = await openRotating({ periods: { admin: admin.publicKey } });
  const { storage } = node;
  const record = await closeOne(node, 1);
  let history = await storage.periods.keyHistory();
  const adminKey = await spkiOf(admin.publicKey);
  const unendorsed = await verifyNodeKeys(history, { admin: adminKey });
  assert.equal(unendorsed.reason, 'Version 1 is not endorsed');
  const refused = await comparePeriodRecords(null, [record], {
    publicKey: unendorsed.publicKey,
  });
  assert.equal(refused.reason, 'Unknown key version');
  const stranger = await generateKeys('sign');
  const forged = await endorseNodeKey(history, 1, stranger.privateKey);
  await assert.rejects(storage.periods.endorse(1, forged), {
    code: 'EUNTRUSTED',
  });
  const first = await endorseNodeKey(history, 1, admin.privateKey);
  await assert.rejects(storage.periods.endorse(9, first), {
    code: 'ENOTFOUND',
  });
  await storage.periods.endorse(1, first);
  await storage.keys.rotate('periods');
  const second = await closeOne(node, 2);
  history = await storage.periods.keyHistory();
  const before = await verifyNodeKeys(history, { admin: adminKey });
  assert.deepEqual(
    before.versions.map((item) => item.endorsed),
    [true, false],
  );
  await storage.periods.endorse(
    2,
    await endorseNodeKey(history, 2, admin.privateKey),
  );
  history = await storage.periods.keyHistory();
  const check = await verifyNodeKeys(history, { admin: admin.publicKey });
  assert.equal(check.valid, true);
  assert.equal(await verifyPeriodRecord(record, check.publicKey), true);
  assert.equal(await verifyPeriodRecord(second, check.publicKey), true);
  const [v1, v2] = history.versions;
  // A thief with the current key makes the next version itself
  const current = await storage.keys.load('periods');
  const thief = await generateKeys('sign');
  const stolen = { version: 3, publicKey: await spkiOf(thief.publicKey) };
  const made = {
    ...stolen,
    first: 3,
    endorsement: null,
    proof: '',
    admin: null,
  };
  const link = nodeKeyLink(
    { ...history, versions: [v1, v2, { ...made, proof: 'x' }] },
    3,
  );
  made.endorsement = await sign(current.privateKey, 'gs:node-key:1', link);
  made.proof = await sign(thief.privateKey, 'gs:node-key:1', link);
  const own = { ...history, versions: [v1, v2, made] };
  const byAdmin = await verifyNodeKeys(own, { admin: adminKey });
  assert.deepEqual(
    byAdmin.versions.map((item) => item.endorsed),
    [true, true, false],
  );
  const copied = {
    ...history,
    versions: [v1, v2, { ...made, admin: v2.admin }],
  };
  const copiedCheck = await verifyNodeKeys(copied, { admin: adminKey });
  assert.equal(copiedCheck.reason, 'Version 3 is not endorsed');
  // Without the administrator the stolen key's own chain holds
  const byTrust = await verifyNodeKeys(own, { trusted: trustedOf(history) });
  assert.equal(byTrust.valid, true);
  // A key store lost: a new key founded by the administrator alone
  const founded = { ...made, endorsement: null };
  const foundedLink = nodeKeyLink(
    { ...history, versions: [v1, v2, founded] },
    3,
  );
  founded.admin = await sign(
    admin.privateKey,
    'gs:node-key:admin:1',
    foundedLink,
  );
  const refounded = { ...history, versions: [v1, v2, founded] };
  const afterLoss = await verifyNodeKeys(refounded, { admin: adminKey });
  assert.equal(afterLoss.valid, true);
  const withoutAdmin = await verifyNodeKeys(refounded, {
    trusted: trustedOf(history),
  });
  assert.equal(withoutAdmin.reason, 'Version 3 is not endorsed');
  const plain = await openRotating();
  await closeOne(plain, 1);
  await assert.rejects(plain.storage.periods.endorse(1, first), {
    code: 'EINVALID',
  });
  await plain.storage.close();
  assert.deepEqual(node.errors, []);
  await storage.close();
});

test('only the newest signed restart up to the split is a hint', async (t) => {
  const node = await chainNode(3);
  t.after(() => node.storage.close());
  const [first, second, third] = await recordsOf(node.storage.periods);
  const other = await signRecord(node.keys, { ...second, root: first.root });
  const admin = await generateKeys('sign');
  const now = () => third.end;
  const signed = async (record, at) => {
    const { node, seq } = record;
    const hash = await periodHash(record);
    const reason = 'Restored';
    return signRestart({ node, seq, hash, at, reason }, admin.privateKey);
  };
  const limit = now() + HOUR;
  const older = await signed(first, now());
  const latest = await signed(second, limit);
  const future = await signed(first, limit + 1);
  const higher = await signed(third, limit);
  const foreign = await signed({ ...first, node: 'another' }, limit);
  const forged = { ...latest, reason: 'Changed' };
  const invalid = [higher, foreign, forged, future];
  const options = {
    publicKey: node.keys.publicKey,
    now,
    admin: admin.publicKey,
  };
  const reference = { seq: second.seq, hash: await periodHash(other) };
  const path = [third, second];
  const compare = (opts) => comparePeriodRecords(other, path, opts);
  const check = (opts) => compareRecordReference(third, reference, path, opts);
  const newer = { seq: third.seq, hash: await periodHash(third) };
  const kept = (opts) => compareRecordReference(other, newer, path, opts);
  for (const read of [compare, check, kept]) {
    const plain = await read({ ...options, restarts: invalid });
    assert.equal(plain.status, 'conflict');
    assert.equal(plain.restart, null);
    const restarts = [...invalid, older, latest, older];
    assert.deepEqual(await read({ ...options, restarts }), {
      ...plain,
      restart: latest,
    });
    const earlier = await read({ ...options, restarts: [future, older] });
    assert.deepEqual(earlier.restart, older);
  }
});

test('an invalid administrator key names the admin option', async (t) => {
  const admin = 'not a public key';
  const invalid = { name: 'TypeError', message: /\badmin\b/ };
  const node = await openNode({
    periods: { node: 'node-1', admin: () => admin },
  });
  t.after(() => node.storage.close());
  const { periods } = node.storage;
  const first = await closeOne(node, 1);
  const other = await signRecord(node.keys, { ...first, root: 'a'.repeat(64) });
  const reference = { seq: 1, hash: await periodHash(other) };
  const restart = await signRestart(
    {
      node: first.node,
      seq: 0,
      hash: await genesisOf(first.node),
      reason: 'Restored',
      at: first.end,
    },
    node.keys.privateKey,
  );
  const { publicKey } = node.keys;
  const options = { publicKey, admin, restarts: [restart] };
  await assert.rejects(comparePeriodRecords(other, [first], options), invalid);
  await assert.rejects(
    compareRecordReference(first, reference, [], options),
    invalid,
  );
  const history = await periods.keyHistory();
  const trusted = trustedOf(history);
  await assert.rejects(verifyNodeKeys(history, { admin, trusted }), invalid);
  await assert.rejects(periods.endorse(1, 'signature'), invalid);
  await assert.rejects(periods.restart(restart), invalid);
  await assert.rejects(openNode({ periods: { admin } }), invalid);
});

test('a retry or an open finishes a restart cut after its write', async (t) => {
  const admin = await generateKeys('sign');
  const options = { node: 'node-1', admin: admin.publicKey };
  const node = await openNode({ periods: options });
  const first = await closeOne(node, 1);
  const seed = new Map(node.disk);
  const lost = await closeOne(node, 2);
  const later = await closeOne(node, 3);
  await node.storage.close();
  const clock = { time: lost.end };
  const back = await openNode({ seed, clock, periods: options });
  t.after(() => back.storage.close());
  const { periods } = back.storage;
  assert.equal(await periods.notice(lost), true);
  await add(back.log('a'), 'pending');
  const body = {
    node: first.node,
    seq: first.seq,
    hash: await periodHash(first),
    reason: 'Disk restored',
    at: lost.end,
  };
  const restart = await signRestart(body, admin.privateKey);
  back.crashAfter(1);
  await assert.rejects(periods.restart(restart), { message: 'crashed' });
  assert.deepEqual(back.changes, ['periods/restarts.json']);
  const cut = new Map(back.disk);
  assert.ok(cut.has('periods/halt.json'));
  back.crashAfter();
  await periods.restart(restart);
  clock.time = later.end;
  const opened = await openNode({ seed: cut, clock, periods: options });
  t.after(() => opened.storage.close());
  for (const copy of [back, opened]) {
    const chain = copy.storage.periods;
    await chain.advance();
    assert.equal(copy.disk.has('periods/halt.json'), false);
    assert.equal((await chain.head()).seq, 2);
    assert.deepEqual(await chain.restarts(), [restart]);
    assert.equal(await chain.notice(lost), false);
  }
  // The same restart cannot release a later halt.
  assert.equal(await periods.notice(later), true);
  await periods.restart(restart);
  assert.ok(back.disk.has('periods/halt.json'));
  const halted = await openNode({ seed: back.disk, clock, periods: options });
  t.after(() => halted.storage.close());
  assert.ok(halted.disk.has('periods/halt.json'));
  assert.equal(await closeOne(halted, 4), undefined);
});

test('a new restart at a disputed head resumes closes', async (t) => {
  const admin = await generateKeys('sign');
  const options = { node: 'node-1', admin: admin.publicKey };
  const node = await openNode({ periods: options });
  t.after(() => node.storage.close());
  const { periods } = node.storage;
  const head = await closeOne(node, 1);
  const other = await signRecord(node.keys, { ...head, root: 'a'.repeat(64) });
  const body = {
    node: head.node,
    seq: head.seq,
    hash: await periodHash(head),
    reason: 'Keep this head',
    at: head.end,
  };
  const restart = await signRestart(body, admin.privateKey);
  assert.equal(await periods.notice(other), true);
  await periods.restart(restart);
  assert.equal(node.disk.has('periods/halt.json'), false);
  // Another conflicting record at the same position needs a new decision.
  const next = await signRecord(node.keys, { ...head, root: 'b'.repeat(64) });
  assert.equal(await periods.notice(next), true);
  await periods.restart(restart);
  assert.ok(node.disk.has('periods/halt.json'));
  const back = await reopen(node, { periods: options });
  t.after(() => back.storage.close());
  assert.ok(back.disk.has('periods/halt.json'));
  const later = await signRestart(
    { ...body, at: head.end + 1 },
    admin.privateKey,
  );
  await back.storage.periods.restart(later);
  assert.equal((await closeOne(back, 2)).seq, 2);
});

test('openings keep a lower head across repeated starts', async (t) => {
  let node = await openNode();
  t.after(() => node.storage.close());
  await closeOne(node, 1);
  const seed = new Map(node.disk);
  await closeOne(node, 2);
  node = await reopen(node);
  await node.storage.close();
  // The opening log survived the restore of the rest of the disk.
  const name = 'periods/openings.json';
  seed.set(name, node.disk.get(name));
  node = await openNode({ seed, clock: node.clock });
  const restored = (await node.storage.periods.openings()).at(-1);
  assert.equal(restored.head.seq, 1);
  await closeOne(node, 3);
  for (let i = 0; i < 32; i++) node = await reopen(node);
  const openings = await node.storage.periods.openings();
  assert.ok(openings.length <= 16);
  assert.equal(openings.at(-1).head.seq, 2);
  assert.ok(openings.some((item) => item.opening === restored.opening));
});

test('a node shown a newer record of its own waits for a restart', async () => {
  const admin = await generateKeys('sign');
  const node = await openRotating({ periods: { admin: admin.publicKey } });
  const { storage } = node;
  const first = await closeOne(node, 1);
  const backup = new Map(node.disk);
  await closeOne(node, 2);
  const kept = await closeOne(node, 3);
  const history = await storage.periods.keyHistory();
  await storage.periods.endorse(
    1,
    await endorseNodeKey(history, 1, admin.privateKey),
  );
  const { publicKey } = await verifyNodeKeys(
    await storage.periods.keyHistory(),
    { admin: admin.publicKey },
  );
  await storage.close();
  // The disk comes back from the backup, key store included
  const back = await openNode({
    keys: node.keys,
    seed: backup,
    clock: { time: T0 + 3 * FIVE },
    unlockKey: node.unlockKey,
    periods: node.periods,
  });
  const periods = back.storage.periods;
  assert.equal((await periods.head()).seq, 1);
  const stranger = { ...kept, signature: first.signature };
  assert.equal(await periods.notice(stranger), false);
  assert.equal(await periods.notice(first), false);
  const seen = [];
  back.storage.on('rollback', (record) => seen.push(record.seq));
  assert.equal(await periods.notice(kept), true);
  assert.equal(await periods.notice(kept), true);
  assert.equal(await periods.notice(stranger), false);
  assert.equal(await periods.notice(first), false);
  assert.deepEqual(seen, [3]);
  await add(back.log('a'), 'after the restore');
  back.clock.time = T0 + 5 * FIVE;
  assert.deepEqual(await periods.advance(), []);
  // The administrator answers with a restart at the newest record
  const body = {
    node: 'node-1',
    seq: 1,
    hash: await periodHash(first),
    reason: 'Disk restored from a backup',
    at: T0 + 5 * FIVE,
  };
  const restart = await signRestart(body, admin.privateKey);
  const other = await signRestart(
    body,
    (await generateKeys('sign')).privateKey,
  );
  await assert.rejects(periods.restart(other), { code: 'EUNTRUSTED' });
  const behind = await signRestart({ ...body, seq: 0 }, admin.privateKey);
  await assert.rejects(periods.restart(behind), { code: 'ECONFLICT' });
  await assert.rejects(periods.restart({ ...restart, seq: -1 }), TypeError);
  // The wait survives a restart of the process
  const again = await reopen(back, {
    unlockKey: node.unlockKey,
    periods: node.periods,
  });
  assert.deepEqual(await again.storage.periods.advance(), []);
  await again.storage.periods.restart(restart);
  assert.deepEqual(await again.storage.periods.restarts(), [restart]);
  again.clock.time = T0 + 6 * FIVE;
  const [next] = await again.storage.periods.advance();
  assert.equal(next.seq, 2);
  // The restart explains the rollback to the reader.
  const path = await again.storage.periods.path(1);
  const plain = await comparePeriodRecords(kept, path, { publicKey });
  assert.equal(plain.status, 'rollback');
  const restarts = await again.storage.periods.restarts();
  const options = { publicKey, restarts, admin: admin.publicKey };
  const compared = await comparePeriodRecords(kept, path, options);
  assert.deepEqual(compared, { ...plain, restart });
  const unsigned = [{ ...restart, reason: 'Another reason' }];
  const forged = { ...options, restarts: unsigned };
  assert.equal((await comparePeriodRecords(kept, path, forged)).restart, null);
  // Any present administrator counts; none present is as no administrator
  const someone = await generateKeys('sign');
  const present = async () => [someone.publicKey, admin.publicKey];
  const several = { ...options, admin: present };
  const byAny = await comparePeriodRecords(kept, path, several);
  assert.deepEqual(byAny, compared);
  const gone = { ...options, admin: () => [someone.publicKey] };
  assert.deepEqual(await comparePeriodRecords(kept, path, gone), plain);
  const nobody = { ...options, admin: () => [] };
  assert.deepEqual(await comparePeriodRecords(kept, path, nobody), plain);
  assert.deepEqual((await again.storage.periods.verify()).problems, []);
  assert.deepEqual(back.errors, []);
  await again.storage.close();
});

// Administrators are accounts whose devices change, and there may be
// several: the periods ask for the present keys when they need them
test('a present administrator signs again what a former one did', async () => {
  const first = await generateKeys('sign');
  const second = await generateKeys('sign');
  let present = [first.publicKey];
  const admin = async () => present;
  const node = await openRotating({ periods: { admin } });
  const { storage } = node;
  const record = await closeOne(node, 1);
  let history = await storage.periods.keyHistory();
  const signed = await endorseNodeKey(history, 1, first.privateKey);
  await storage.periods.endorse(1, signed);
  history = await storage.periods.keyHistory();
  const both = [await spkiOf(second.publicKey), first.publicKey];
  assert.equal((await verifyNodeKeys(history, { admin: both })).valid, true);
  const byNew = await verifyNodeKeys(history, { admin: second.publicKey });
  assert.equal(byNew.reason, 'Version 1 is not endorsed');
  // The first device leaves: its signature counts no more
  present = [second.publicKey];
  await assert.rejects(storage.periods.endorse(1, signed), {
    code: 'EUNTRUSTED',
  });
  const renewed = await endorseNodeKey(history, 1, second.privateKey);
  await storage.periods.endorse(1, renewed);
  history = await storage.periods.keyHistory();
  assert.equal(history.versions[0].admin, renewed);
  const check = await verifyNodeKeys(history, { admin: () => present });
  assert.equal(check.valid, true);
  assert.equal(await verifyPeriodRecord(record, check.publicKey), true);
  const byOld = await verifyNodeKeys(history, { admin: first.publicKey });
  assert.equal(byOld.reason, 'Version 1 is not endorsed');
  // A listed restart takes the signature of a present administrator
  const body = {
    node: 'node-1',
    seq: 1,
    hash: await periodHash(record),
    reason: 'Disk restored from a backup',
    at: T0 + FIVE,
  };
  present = [first.publicKey];
  await storage.periods.restart(await signRestart(body, first.privateKey));
  await closeOne(node, 2);
  present = [second.publicKey];
  const again = await signRestart(body, second.privateKey);
  await storage.periods.restart(again);
  assert.deepEqual(await storage.periods.restarts(), [again]);
  // No present administrator is as none
  present = [];
  await assert.rejects(storage.periods.endorse(1, renewed), {
    code: 'EINVALID',
  });
  await assert.rejects(storage.periods.restart(again), { code: 'EINVALID' });
  await assert.rejects(() => verifyNodeKeys(history, { admin }), TypeError);
  const trusted = trustedOf(history);
  const byTrust = await verifyNodeKeys(history, { admin, trusted });
  assert.equal(byTrust.valid, true);
  await assert.rejects(() => verifyNodeKeys(history, { admin: [1] }), {
    message: /\badmin\b/,
  });
  assert.deepEqual(node.errors, []);
  await storage.close();
});

// A node restored from a backup that ran on before anyone noticed: the
// administrator reads the head of the restored opening and restarts there
test('a restart at the restore point leaves readers in conflict', async () => {
  const admin = await generateKeys('sign');
  const node = await openRotating({ periods: { admin: admin.publicKey } });
  const { storage } = node;
  const first = await closeOne(node, 1);
  const history = await storage.periods.keyHistory();
  const endorsed = await endorseNodeKey(history, 1, admin.privateKey);
  await storage.periods.endorse(1, endorsed);
  const backup = new Map(node.disk);
  const old2 = await closeOne(node, 2);
  const old3 = await closeOne(node, 3);
  await storage.close();
  const back = await openNode({
    keys: node.keys,
    seed: backup,
    clock: { time: T0 + 3 * FIVE },
    unlockKey: node.unlockKey,
    periods: node.periods,
  });
  const periods = back.storage.periods;
  const new2 = await closeOne(back, 4);
  assert.equal(new2.seq, 2);
  assert.equal(await periods.notice(old3), true);
  // The restored opening started at record 1
  const openings = await periods.openings();
  assert.ok(openings.length >= 2);
  const restored = openings.at(-1);
  assert.equal(restored.head.seq, 1);
  assert.equal(restored.head.hash, await periodHash(first));
  const body = {
    node: 'node-1',
    seq: restored.head.seq,
    hash: restored.head.hash,
    reason: 'Disk restored from a backup',
    at: T0 + 4 * FIVE,
  };
  const restart = await signRestart(body, admin.privateKey);
  await periods.restart(restart);
  // Records of the lost history stop the node no more
  assert.equal(await periods.notice(old2), false);
  assert.equal(await periods.notice(old3), false);
  const new3 = await closeOne(back, 5);
  assert.equal(new3.seq, 3);
  const { publicKey } = await verifyNodeKeys(await periods.keyHistory(), {
    admin: admin.publicKey,
  });
  const restarts = await periods.restarts();
  const options = { publicKey, restarts, admin: admin.publicKey };
  const path = await periods.path(1);
  for (const kept of [old2, old3]) {
    const result = await comparePeriodRecords(kept, path, options);
    assert.equal(result.status, 'conflict', `record ${kept.seq}`);
    assert.deepEqual(result.restart, restart);
    assert.equal(result.record.seq, kept.seq);
  }
  // A device that kept a record of the new history goes on with it
  const onward = await comparePeriodRecords(new2, path, options);
  assert.equal(onward.status, 'extends');
  assert.equal(onward.restart, null);
  assert.equal((await periods.head()).seq, 3);
  assert.deepEqual((await periods.verify()).problems, []);
  assert.deepEqual(back.errors, []);
  await back.storage.close();
});

// The administrator's clock is checked against what the node knows
test('a restart is refused with a time it cannot have', async () => {
  const admin = await generateKeys('sign');
  const node = await openRotating({ periods: { admin: admin.publicKey } });
  const { storage } = node;
  const first = await closeOne(node, 1);
  const backup = new Map(node.disk);
  const old2 = await closeOne(node, 2);
  await storage.close();
  const back = await openNode({
    keys: node.keys,
    seed: backup,
    clock: { time: T0 + 3 * FIVE },
    unlockKey: node.unlockKey,
    periods: node.periods,
  });
  const periods = back.storage.periods;
  assert.equal(await periods.notice(old2), true);
  const body = {
    node: 'node-1',
    seq: 1,
    hash: await periodHash(first),
    reason: 'Disk restored from a backup',
  };
  const signed = (at) => signRestart({ ...body, at }, admin.privateKey);
  // Before the end of the record that stopped the node
  const behind = await signed(old2.end - 1);
  await assert.rejects(periods.restart(behind), {
    code: 'ECLOCK',
    message: 'A restart is signed before a record it follows',
  });
  const ahead = await signed(T0 + 3 * FIVE + 2 * MINUTE);
  await assert.rejects(periods.restart(ahead), {
    code: 'ECLOCK',
    message: 'A restart is signed ahead of the node clock',
  });
  const restart = await signed(T0 + 3 * FIVE);
  await periods.restart(restart);
  // A later restart needs a later time; the same one takes a new signature
  const again = await signed(T0 + 3 * FIVE);
  await assert.rejects(
    periods.restart({ ...again, reason: 'Another reason' }),
    { code: 'EUNTRUSTED' },
  );
  const same = await signRestart(
    { ...body, at: restart.at, reason: 'x' },
    admin.privateKey,
  );
  await assert.rejects(periods.restart(same), {
    code: 'ECLOCK',
    message: 'A restart is not later than the last one',
  });
  await periods.restart(again);
  assert.deepEqual(await periods.restarts(), [again]);
  const missing = await signRestart(
    { ...body, seq: 2, hash: await periodHash(old2), at: T0 + 3 * FIVE + 1 },
    admin.privateKey,
  );
  await assert.rejects(periods.restart(missing), { code: 'ECONFLICT' });
  // No record of the node ends past the clock and the readers' allowance
  const key = await back.storage.keys.load('periods');
  const body2 = { ...old2 };
  delete body2.signature;
  const far = await signRecord(key, { ...body2, end: 2 ** 45 });
  assert.equal(await periods.notice(far), false);
  // A record that ends ahead within it halts; a restart at its end is
  // possible though the clock is further back than a minute
  const near = await signRecord(key, {
    ...body2,
    root: 'c'.repeat(64),
    end: T0 + 3 * FIVE + 50 * MINUTE,
  });
  assert.equal(await periods.notice(near), true);
  const atClock = await signed(T0 + 3 * FIVE + 2);
  await assert.rejects(periods.restart(atClock), {
    message: 'A restart is signed before a record it follows',
  });
  const afterEnd = await signed(near.end + 1);
  await assert.rejects(periods.restart(afterEnd), {
    message: 'A restart is signed ahead of the node clock',
  });
  await periods.restart(await signed(near.end));
  assert.equal(await periods.notice(near), false);
  await assert.rejects(signRestart({ ...body, at: 0 }, admin.privateKey), {
    message: 'Invalid restart',
  });
  assert.deepEqual(back.errors, []);
  await back.storage.close();
});

test('forks during and after a halt both stay in conflict', async () => {
  const admin = await generateKeys('sign');
  const node = await openRotating({ periods: { admin: admin.publicKey } });
  const { storage } = node;
  const first = await closeOne(node, 1);
  const history = await storage.periods.keyHistory();
  const endorsed = await endorseNodeKey(history, 1, admin.privateKey);
  await storage.periods.endorse(1, endorsed);
  const backup = new Map(node.disk);
  const old2 = await closeOne(node, 2);
  await storage.close();
  const back = await openNode({
    keys: node.keys,
    seed: backup,
    clock: { time: T0 + 2 * FIVE },
    unlockKey: node.unlockKey,
    periods: node.periods,
  });
  const periods = back.storage.periods;
  assert.equal(await periods.notice(old2), true);
  // A copy taken in the halt
  const inHalt = new Map(back.disk);
  // Entries pile up in the halt and close after the restart
  await add(back.log('a'), 'piled');
  back.clock.time = T0 + 3 * FIVE;
  assert.deepEqual(await periods.advance(), []);
  const body = {
    node: 'node-1',
    seq: 1,
    hash: await periodHash(first),
    reason: 'Disk restored from a backup',
    at: T0 + 3 * FIVE,
  };
  const restart = await signRestart(body, admin.privateKey);
  await periods.restart(restart);
  const atRestart = new Map(back.disk);
  await add(back.log('a'), 'after');
  back.clock.time = T0 + 4 * FIVE;
  const [piled, after] = await periods.advance();
  assert.equal(piled.seq, 2);
  assert.ok(piled.end <= restart.at);
  assert.equal(after.seq, 3);
  assert.ok(after.end > restart.at);
  const { publicKey } = await verifyNodeKeys(await periods.keyHistory(), {
    admin: admin.publicKey,
  });
  const keyed = { publicKey, admin: admin.publicKey };
  await back.storage.close();
  // The copy at the restart makes another history from it
  const forked = await openNode({
    keys: node.keys,
    seed: atRestart,
    clock: { time: T0 + 3 * FIVE },
    unlockKey: node.unlockKey,
    periods: node.periods,
  });
  await add(forked.log('a'), 'forked');
  forked.clock.time = T0 + 4 * FIVE;
  await forked.storage.periods.advance();
  // The piled period closes with the same body there
  const [same] = await forked.storage.periods.path(2, 2);
  assert.equal(await periodHash(same), await periodHash(piled));
  const forkPath = await forked.storage.periods.path(1);
  const forkOptions = {
    ...keyed,
    restarts: await forked.storage.periods.restarts(),
  };
  const plain = await comparePeriodRecords(after, forkPath, forkOptions);
  assert.equal(plain.status, 'conflict');
  assert.deepEqual(plain.restart, restart);
  await forked.storage.close();
  // The copy taken in the halt gets the restart too and fills the piled
  // period with other entries
  const halted = await openNode({
    keys: node.keys,
    seed: inHalt,
    clock: { time: T0 + 2 * FIVE + MINUTE },
    unlockKey: node.unlockKey,
    periods: node.periods,
  });
  await add(halted.log('a'), 'piled otherwise');
  halted.clock.time = T0 + 3 * FIVE;
  await halted.storage.periods.restart(restart);
  halted.clock.time = T0 + 4 * FIVE;
  const [other] = await halted.storage.periods.advance();
  assert.equal(other.seq, 2);
  assert.notEqual(await periodHash(other), await periodHash(piled));
  const haltPath = await halted.storage.periods.path(1);
  const haltOptions = {
    ...keyed,
    restarts: await halted.storage.periods.restarts(),
  };
  const again = await comparePeriodRecords(piled, haltPath, haltOptions);
  assert.equal(again.status, 'conflict');
  assert.deepEqual(again.restart, restart);
  await halted.storage.close();
});

// A thief with an older key signs on from a record of a newer one: a
// history cut below the newer version does not let the record through
test('a key version never goes back along a path', async () => {
  const admin = await generateKeys('sign');
  const node = await openRotating({ periods: { admin: admin.publicKey } });
  const { storage } = node;
  await closeOne(node, 1);
  let history = await storage.periods.keyHistory();
  const one = await endorseNodeKey(history, 1, admin.privateKey);
  await storage.periods.endorse(1, one);
  const stolen = await storage.keys.load('periods', { version: 1 });
  await storage.keys.rotate('periods');
  const kept = await closeOne(node, 2);
  assert.equal(kept.signerVersion, 2);
  history = await storage.periods.keyHistory();
  const two = await endorseNodeKey(history, 2, admin.privateKey);
  await storage.periods.endorse(2, two);
  history = await storage.periods.keyHistory();
  const genesis = await digest('gs:period:genesis:2', ['node-1']);
  const body = {
    node: 'node-1',
    seq: 3,
    start: kept.end,
    end: kept.end + FIVE,
    root: 'f'.repeat(64),
    count: 1,
    signerVersion: 1,
    prev: await periodHash(kept),
    skip: skipOf(3) === 0 ? genesis : await periodHash(kept),
  };
  const signature = await sign(
    stolen.privateKey,
    DOMAIN,
    await periodHash(body),
  );
  const forged = { ...body, signature };
  const now = () => node.clock.time;
  const path = [forged, kept];
  const full = await verifyNodeKeys(history, { admin: admin.publicKey });
  const byFull = await comparePeriodRecords(kept, path, {
    publicKey: full.publicKey,
    now,
  });
  assert.equal(byFull.status, 'unverifiable');
  // The history without version 2 checks the forged record by version 1
  const cut = { node: history.node, versions: [history.versions[0]] };
  const byCut = await verifyNodeKeys(cut, { admin: admin.publicKey });
  assert.equal(byCut.valid, true);
  const onCut = await comparePeriodRecords(kept, path, {
    publicKey: byCut.publicKey,
    now,
  });
  assert.equal(onCut.status, 'unverifiable');
  assert.equal(onCut.reason, 'Key version goes back');
  // A history that misses the trusted version signs nothing
  const trusted = { version: 2, publicKey: history.versions[1].publicKey };
  const both = await verifyNodeKeys(cut, { admin: admin.publicKey, trusted });
  assert.equal(both.valid, false);
  assert.equal(await both.publicKey(forged), null);
  assert.equal(await both.publicKey(kept), null);
  // A version waiting for an endorsement signs nothing, the others do
  const unendorsed = {
    ...history,
    versions: [history.versions[0], { ...history.versions[1], admin: null }],
  };
  const waiting = await verifyNodeKeys(unendorsed, { admin: admin.publicKey });
  assert.equal(waiting.reason, 'Version 2 is not endorsed');
  assert.equal(await waiting.publicKey(kept), null);
  assert.notEqual(await waiting.publicKey(forged), null);
  assert.deepEqual(node.errors, []);
  await storage.close();
});

test('an Ed25519 administrator endorses keys and signs restarts', async () => {
  const admin = await generateKeys('ed25519');
  const raw = await exportKey(admin.publicKey, 'raw');
  const ed25519 = Buffer.from(raw).toString('base64url');
  const node = await openRotating({ periods: { admin: { ed25519 } } });
  const { storage } = node;
  const first = await closeOne(node, 1);
  const history = await storage.periods.keyHistory();
  const signed = await endorseNodeKey(history, 1, admin.privateKey);
  await storage.periods.endorse(1, signed);
  const endorsedHistory = await storage.periods.keyHistory();
  for (const key of [{ ed25519 }, admin.publicKey, [{ ed25519 }]]) {
    const check = await verifyNodeKeys(endorsedHistory, { admin: key });
    assert.equal(check.valid, true);
  }
  // The kind is named, never told by the length: the raw key read as
  // SPKI is an invalid admin option
  await assert.rejects(
    () => verifyNodeKeys(endorsedHistory, { admin: ed25519 }),
    { name: 'TypeError', message: /\badmin\b/ },
  );
  await assert.rejects(
    () => verifyNodeKeys(endorsedHistory, { admin: { ed25519, x: 1 } }),
    { message: /\badmin\b/ },
  );
  const agree = await generateKeys('agree');
  await assert.rejects(
    () => verifyNodeKeys(endorsedHistory, { admin: agree.publicKey }),
    { message: /\badmin\b/ },
  );
  const short = { ed25519: ed25519.slice(0, 20) };
  const other = await generateKeys('sign');
  await assert.rejects(
    verifyNodeKeys(endorsedHistory, { admin: [other.publicKey, short] }),
    { name: 'TypeError', message: /\badmin\b/ },
  );
  const body = {
    node: 'node-1',
    seq: 1,
    hash: await periodHash(first),
    reason: 'Key store lost',
    at: T0 + FIVE,
  };
  const restart = await signRestart(body, admin.privateKey);
  await storage.periods.restart(restart);
  assert.deepEqual(await storage.periods.restarts(), [restart]);
  assert.deepEqual(node.errors, []);
  await storage.close();
});

// The wall clock moves on in a sleep: the default clock of jumps, the
// system uptime, moves with it
test('the default check of clock jumps goes on in a suspend', async () => {
  const uptime = os.uptime;
  let up = 1000;
  os.uptime = () => up;
  try {
    const clock = { time: T0 };
    const keys = await keysOf();
    const storage = await open({
      files: createMemoryFiles(),
      schema: SCHEMA,
      signer: { keyId: 'node', ...keys },
      now: () => clock.time,
      periods: { node: 'node-1' },
    });
    const log = storage.entryLog('Message', 'a');
    await add(log, 'before');
    clock.time += 2 * MINUTE;
    up += 120;
    await add(log, 'after a sleep');
    assert.equal(storage.periods.state().held, false);
    // A wall clock that moves alone still holds the periods
    clock.time += 2 * MINUTE;
    await add(log, 'after a jump');
    assert.equal(storage.periods.state().held, true);
    await storage.close();
  } finally {
    os.uptime = uptime;
  }
});

// A second opening of the root, as by another process, takes the periods
// over: the first stops closing instead of saving an older state
test('a second opening of the root stops the first from closing', async () => {
  const crash = await crashable();
  const first = await openNode({ crash });
  await add(first.log('a'), 'by the first');
  const superseded = [];
  first.storage.on('superseded', (event) => superseded.push(event));
  // The same files under another object, as another process opens them
  const shared = new Proxy(crash.files, {
    get: (target, name) => {
      const value = Reflect.get(target, name);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  const twin = { ...crash, files: shared };
  const second = await openNode({ crash: twin, clock: first.clock });
  await add(second.log('b'), 'by the second');
  first.clock.time = T0 + FIVE;
  const made = await second.storage.periods.advance();
  assert.equal(made.length, 1);
  await assert.rejects(first.storage.periods.advance(), {
    code: 'EBUSY',
    message: 'Another opening of the root closes the periods',
  });
  assert.equal(superseded.length, 1);
  await assert.rejects(first.storage.periods.advance(), { code: 'EBUSY' });
  assert.equal(superseded.length, 1);
  await add(second.log('b'), 'later');
  first.clock.time = T0 + 2 * FIVE;
  assert.equal((await second.storage.periods.advance()).length, 1);
  assert.deepEqual((await second.storage.periods.verify()).problems, []);
  const head = (await second.storage.periods.head()).seq;
  await second.storage.close();
  // The first saves no state at its close
  await first.storage.close();
  assert.deepEqual(first.errors, []);
  assert.deepEqual(second.errors, []);
  const disk = new Map(crash.disk);
  const after = await openNode({ seed: new Map(disk), clock: first.clock });
  assert.equal((await after.storage.periods.head()).seq, head);
  await after.storage.close();
  // A state saved over records is named by the check
  const state = JSON.parse(disk.get('periods/state.json'));
  disk.set(
    'periods/state.json',
    JSON.stringify({ ...state, head: null, size: 0 }),
  );
  const stale = await openNode({ seed: disk, clock: first.clock });
  const check = await stale.storage.periods.verify();
  const reasons = check.problems.map((problem) => problem.reason);
  for (let seq = 1; seq <= head; seq++) {
    assert.ok(reasons.includes(`Record ${seq} is above the head`), reasons);
  }
  await stale.storage.close();
});

// A device signed an entry naming a record of the history a restart left
test('a restart leaves a reference in conflict', async () => {
  const admin = await generateKeys('sign');
  const node = await openRotating({ periods: { admin: admin.publicKey } });
  const { storage } = node;
  const first = await closeOne(node, 1);
  const history = await storage.periods.keyHistory();
  const endorsed = await endorseNodeKey(history, 1, admin.privateKey);
  await storage.periods.endorse(1, endorsed);
  const backup = new Map(node.disk);
  const old2 = await closeOne(node, 2);
  const reference = { seq: old2.seq, hash: await periodHash(old2) };
  await storage.close();
  const back = await openNode({
    keys: node.keys,
    seed: backup,
    clock: { time: T0 + 2 * FIVE },
    unlockKey: node.unlockKey,
    periods: node.periods,
  });
  const periods = back.storage.periods;
  await periods.notice(old2);
  const body = {
    node: 'node-1',
    seq: 1,
    hash: await periodHash(first),
    reason: 'Disk restored from a backup',
    at: T0 + 2 * FIVE,
  };
  const restart = await signRestart(body, admin.privateKey);
  await periods.restart(restart);
  await closeOne(back, 3);
  const kept = await closeOne(back, 4);
  const { publicKey } = await verifyNodeKeys(await periods.keyHistory(), {
    admin: admin.publicKey,
  });
  const now = () => back.clock.time;
  const path = await periods.path(reference.seq, kept.seq);
  const plain = await compareRecordReference(kept, reference, path, {
    publicKey,
    now,
  });
  assert.equal(plain.status, 'conflict');
  const restarts = await periods.restarts();
  const options = { publicKey, now, restarts, admin: admin.publicKey };
  const result = await compareRecordReference(kept, reference, path, options);
  assert.deepEqual(result, { ...plain, restart });
  const same = { seq: 2, hash: reference.hash };
  const keptTwo = (await periods.path(2, 2))[0];
  const atSeq = await compareRecordReference(keptTwo, same, [], options);
  assert.equal(atSeq.status, 'conflict');
  assert.deepEqual(atSeq.restart, restart);
  const gone = { ...options, admin: () => [] };
  const noAdmin = await compareRecordReference(kept, reference, path, gone);
  assert.deepEqual(noAdmin, plain);
  await back.storage.close();
});

test('a record another device checked is compared with the kept', async () => {
  const node = await openNode();
  const records = [];
  for (let step = 1; step <= 6; step++) {
    await add(node.log('a'), `a${step}`);
    node.clock.time = T0 + step * FIVE;
    const made = await node.storage.periods.advance();
    records.push(...made);
  }
  const { periods } = node.storage;
  const { publicKey } = node.keys;
  const kept = records[2];
  const referenceOf = async (record) => ({
    seq: record.seq,
    hash: await periodHash(record),
  });
  const newer = await referenceOf(records[4]);
  const up = await compareRecordReference(
    kept,
    newer,
    await periods.path(3, 5),
    {
      publicKey,
    },
  );
  assert.deepEqual([up.status, up.record.seq], ['extends', 5]);
  const older = await referenceOf(records[1]);
  const down = await compareRecordReference(
    kept,
    older,
    await periods.path(2, 3),
  );
  assert.deepEqual([down.status, down.record.seq], ['behind', 2]);
  const same = await compareRecordReference(kept, await referenceOf(kept), []);
  assert.equal(same.status, 'same');
  // The author checked another record under a seq: two histories
  const other = { ...newer, hash: older.hash };
  const split = await compareRecordReference(
    kept,
    other,
    await periods.path(3, 5),
    {
      publicKey,
    },
  );
  assert.deepEqual([split.status, split.record.seq], ['conflict', 5]);
  const twin = { seq: 3, hash: older.hash };
  assert.equal(
    (await compareRecordReference(kept, twin, [])).status,
    'conflict',
  );
  const below = { seq: 2, hash: newer.hash };
  const lower = await compareRecordReference(
    kept,
    below,
    await periods.path(2, 3),
  );
  assert.equal(lower.status, 'conflict');
  // The node gives a path that does not reach the kept record
  const short = await compareRecordReference(
    kept,
    newer,
    await periods.path(4, 5),
    {
      publicKey,
    },
  );
  assert.equal(short.reason, 'The path misses the records');
  const unsigned = await compareRecordReference(
    kept,
    newer,
    await periods.path(3, 5),
  );
  assert.equal(unsigned.status, 'unverifiable');
  // Records nobody signed show no other history
  const keptFour = records[3];
  const forgedFour = { ...keptFour, root: 'a'.repeat(64) };
  const link = await periodHash(forgedFour);
  const forgedFive = { ...records[4], prev: link, skip: link };
  const forgedPath = [forgedFive, forgedFour];
  const forged = { seq: 5, hash: await periodHash(forgedFive) };
  const trust = { publicKey };
  const byReference = await compareRecordReference(
    keptFour,
    forged,
    forgedPath,
    trust,
  );
  assert.deepEqual(
    [byReference.status, byReference.reason],
    ['unverifiable', 'Bad signature'],
  );
  const byPath = await comparePeriodRecords(keptFour, forgedPath, trust);
  assert.equal(byPath.status, 'unverifiable');
  await assert.rejects(
    () => compareRecordReference(kept, { seq: 0, hash: newer.hash }, []),
    TypeError,
  );
  await node.storage.close();
});

// Eight lists over an hour and a half, every period closed
const busyNode = async (options = {}) => {
  const node = await openNode(options);
  for (let i = 0; i < 18; i++) {
    node.clock.time = T0 + i * FIVE + MINUTE;
    await node.storage.periods.advance();
    for (let j = 0; j < 8; j++) {
      if ((i + j) % 3 !== 0) await add(node.log(`s${j}`), `s${j}-${i}`);
    }
  }
  node.clock.time = T0 + 18 * FIVE + MINUTE;
  await node.storage.periods.advance();
  return node;
};

test('a check in steps goes on across closes and erasures', async () => {
  const node = await busyNode();
  const { storage } = node;
  const head = await readHead(node.files, 's1');
  head.tail[1].digest = 'f'.repeat(64);
  await writeHead(node.files, 's1', head);
  await changeRecord(node.files, 5, (record) => ({
    ...record,
    root: 'e'.repeat(64),
  }));
  const whole = await storage.periods.verify();
  const reasons = whole.problems.map((problem) => problem.reason);
  assert.ok(reasons.includes('Entry hash mismatch'), JSON.stringify(whole));
  assert.ok(reasons.includes('Record differs from the entries'));
  let erased = 0;
  const between = async (step) => {
    node.clock.time += FIVE;
    await add(node.log('s0'), `between-${step}`);
    await add(node.log(`new-${step}`), `between-${step}`);
    if (step % 3 === 0) {
      const log = node.log('s2');
      const { entries } = await log.append({
        operation: `erase-${step}`,
        content: step,
      });
      const outcome = await log.erase(erased + 1, { mark: entries[0].seq });
      assert.ok(['erased', 'marked'].includes(outcome));
      erased++;
    }
    await storage.periods.advance();
  };
  const { check, steps } = await checkInSteps(storage.periods, 3, between);
  assert.ok(steps > 10);
  assert.deepEqual(check, whole);
  assert.ok(node.clock.time > T0 + 2 * HOUR);
  assert.ok(erased > 2);
  assert.ok((await storage.periods.head()).seq > 18);
  // A check that starts now sees the same forgeries and no other problem
  const after = await storage.periods.verify();
  assert.deepEqual(after.problems, whole.problems);
  assert.deepEqual(node.errors, []);
  await storage.close();
});

test('a check in steps goes on after a restart and a crash', async () => {
  const first = await busyNode();
  const head = await readHead(first.files, 's3');
  head.tail[2].digest = 'f'.repeat(64);
  await writeHead(first.files, 's3', head);
  const whole = await first.storage.periods.verify();
  assert.equal(whole.valid, false);
  let node = first;
  let check = await node.storage.periods.verify({ limit: 4 });
  for (let step = 1; check.cursor !== null; step++) {
    if (step % 2 === 0) node = await reopen(node);
    const options = { limit: 4, cursor: check.cursor };
    check = await node.storage.periods.verify(options);
  }
  assert.deepEqual(check, whole);
  // A crash at each change of a step: the check goes on or starts again
  // under the same cursor
  const seed = new Map(node.disk);
  const clock = { time: node.clock.time };
  await node.storage.close();
  const keys = await keysOf();
  const started = await openNode({ keys, seed, clock });
  const { cursor } = await started.storage.periods.verify({ limit: 5 });
  const middle = new Map(started.disk);
  await started.storage.close();
  for (let cut = 0; cut < 12; cut++) {
    const crashed = await openNode({ keys, seed: middle, clock });
    crashed.crashAfter(cut);
    const options = { limit: 30, cursor };
    await crashed.storage.periods.verify(options).catch(() => null);
    await crashed.storage.close().catch(() => null);
    const after = await openNode({ keys, seed: crashed.disk, clock });
    const ended = await checkInSteps(after.storage.periods, 7);
    let resumed = await after.storage.periods
      .verify({ limit: 7, cursor })
      .catch((error) => error);
    if (resumed.code === 'ENOTFOUND') resumed = ended.check;
    while (resumed.cursor !== null) {
      const next = { limit: 7, cursor: resumed.cursor };
      resumed = await after.storage.periods.verify(next);
    }
    assert.deepEqual(ended.check, whole, `cut ${cut}`);
    assert.deepEqual(resumed, whole, `cut ${cut}`);
    await after.storage.close();
  }
});

test('a check cursor names one check', async () => {
  const node = await busyNode();
  const { periods } = node.storage;
  assert.throws(() => periods.verify({ limit: 0 }), TypeError);
  assert.throws(() => periods.verify({ limit: 1.5 }), TypeError);
  assert.throws(() => periods.verify({ cursor: 5 }), TypeError);
  await assert.rejects(periods.verify({ limit: 2, cursor: 'gone' }), {
    code: 'ENOTFOUND',
  });
  const first = await periods.verify({ limit: 2 });
  assert.equal(typeof first.cursor, 'string');
  assert.equal(first.valid, false);
  const second = await periods.verify({ limit: 2 });
  assert.notEqual(second.cursor, first.cursor);
  await assert.rejects(periods.verify({ limit: 2, cursor: first.cursor }), {
    code: 'ENOTFOUND',
  });
  // Concurrent steps of one check take turns
  const [a, b] = await Promise.all([
    periods.verify({ limit: 2, cursor: second.cursor }),
    periods.verify({ limit: 2, cursor: second.cursor }),
  ]);
  assert.equal(a.cursor, second.cursor);
  assert.equal(b.cursor, second.cursor);
  const rest = await periods.verify({ cursor: second.cursor });
  assert.deepEqual(rest, { valid: true, count: 0, problems: [], cursor: null });
  assert.deepEqual(await node.files.list('periods/check/0'), []);
  assert.equal(await node.files.read('periods', 'check.json'), undefined);
  await node.storage.close();
});

// 50 lists closed once, then 30 of them changed and 100 new: more than
// a close reads and writes at once
const wideSeed = async () => {
  const node = await openNode();
  for (let i = 0; i < 50; i++) await add(node.log(`w${i}`), 'one');
  node.clock.time = T0 + FIVE;
  await node.storage.periods.advance();
  for (let i = 0; i < 30; i++) await add(node.log(`w${i}`), 'two');
  for (let i = 50; i < 150; i++) await add(node.log(`w${i}`), 'one');
  const seed = new Map(node.disk);
  await node.storage.close();
  return seed;
};

test('a crash while writes of a close run side by side', async () => {
  const seed = await wideSeed();
  const keys = await keysOf();
  const at = T0 + FIVE + MINUTE;
  const end = T0 + 2 * FIVE;
  const clean = await openNode({ keys, seed, clock: { time: at } });
  clean.crashAfter();
  clean.clock.time = end;
  const [record] = await clean.storage.periods.advance();
  assert.equal(record.count, 150);
  const total = clean.changes.length;
  const expected = await outcome(clean);
  assert.deepEqual(expected.problems, []);
  await clean.storage.close();
  assert.ok(total > 150);
  for (let cut = 0; cut < total; cut += 7) {
    const node = await openNode({ keys, seed, clock: { time: at } });
    node.crashAfter(cut);
    node.clock.time = end;
    await node.storage.periods.advance().catch(() => {});
    const disk = new Map(node.disk);
    await node.storage.close().catch(() => {});
    const restarted = await openNode({
      keys,
      seed: disk,
      clock: { time: end },
    });
    await restarted.storage.periods.advance();
    const where = `cut ${cut} of ${total}`;
    assert.deepEqual(await outcome(restarted), expected, where);
    assert.deepEqual(restarted.errors, [], where);
    await restarted.storage.close();
  }
});

test('a failed write among those of a close keeps the state', async () => {
  const seed = await wideSeed();
  const keys = await keysOf();
  const at = T0 + FIVE + MINUTE;
  const twin = await openNode({ keys, seed, clock: { time: at } });
  twin.clock.time = T0 + 2 * FIVE;
  const [expected] = await twin.storage.periods.advance();
  await twin.storage.close();
  const cases = [
    { folder: 'periods/tree/lists', skip: 37 },
    { folder: 'periods/tree/0', skip: 3 },
  ];
  for (const { folder, skip } of cases) {
    const { crash, failure } = await failingFiles(seed);
    const node = await openNode({ keys, crash, clock: { time: at } });
    const { storage } = node;
    const before = await recordsOf(storage.periods);
    const state = storage.periods.state();
    Object.assign(failure, { folder, skip, count: 1 });
    node.clock.time = T0 + 2 * FIVE;
    await assert.rejects(storage.periods.advance(), /No space left/);
    assert.equal(failure.count, 0);
    assert.deepEqual(await recordsOf(storage.periods), before, folder);
    assert.equal(storage.periods.state().closed, state.closed, folder);
    await assert.rejects(node.log('w60').prove(1), { code: 'EBUSY' });
    const [record] = await storage.periods.advance();
    assert.equal(await periodHash(record), await periodHash(expected));
    assert.deepEqual((await storage.periods.verify()).problems, [], folder);
    await storage.close();
  }
});

test('a missing file of a closed period is damage', async () => {
  const node = await openNode();
  for (let i = 0; i < 20; i++) await add(node.log(`m${i}`), 'one');
  for (let i = 0; i < 40; i++) await add(node.log('long'), `long-${i}`);
  for (let k = 1; k <= 3; k++) {
    node.clock.time = T0 + k * FIVE;
    await node.storage.periods.advance();
    await add(node.log(`m${k}`), `again-${k}`);
  }
  node.clock.time = T0 + HOUR + FIVE;
  await node.storage.periods.advance();
  await add(node.log('fresh'), 'newest');
  await add(node.log('m4'), 'newest');
  node.clock.time = T0 + HOUR + 2 * FIVE;
  await node.storage.periods.advance();
  await add(node.log('open'), 'not closed');
  assert.equal((await node.storage.periods.head()).seq, 5);
  assert.deepEqual((await node.storage.periods.verify()).problems, []);
  const seed = new Map(node.disk);
  const clock = { time: node.clock.time };
  await node.storage.close();
  const keys = await keysOf();
  const longFolder = folderOf('long');
  // The head and blocks of two lists, not the index of their operations
  const isLinks = (name, scope) => {
    const prefix = `${folderOf(scope)}/`;
    const file = name.slice(prefix.length);
    return name.startsWith(prefix) && /^(head|\d+)\.json$/.test(file);
  };
  const names = [...seed.keys()].filter(
    (name) =>
      (name.startsWith('periods/') &&
        name !== 'periods/state.json' &&
        name !== 'periods/openings.json' &&
        !name.startsWith('periods/changed/')) ||
      isLinks(name, 'long') ||
      isLinks(name, 'fresh'),
  );
  assert.ok(names.some((name) => name.startsWith('periods/tree/1/')));
  assert.ok(names.some((name) => name.startsWith('periods/records/')));
  assert.ok(names.some((name) => name.startsWith(`${longFolder}/`)));
  const outcomeOf = (promise) =>
    promise.then(
      () => 'ok',
      (error) => error.code,
    );
  for (const name of names) {
    const disk = new Map(seed);
    disk.delete(name);
    const next = await openNode({ keys, seed: disk, clock });
    const proofs = [
      await outcomeOf(next.log('long').prove(1)),
      await outcomeOf(next.log('fresh').prove(1)),
      await outcomeOf(next.log('m2').prove(2)),
    ];
    for (const result of proofs) {
      assert.ok(['ok', 'ECORRUPT'].includes(result), `${name}: ${result}`);
    }
    const path = await outcomeOf(next.storage.periods.path(1));
    assert.ok(['ok', 'ECORRUPT'].includes(path), `${name}: ${path}`);
    if (name.startsWith('periods/records/')) assert.equal(path, 'ECORRUPT');
    const check = await next.storage.periods.verify();
    assert.equal(check.valid, false, name);
    const stepped = await checkInSteps(next.storage.periods, 3);
    assert.deepEqual(stepped.check, check, name);
    const isOnPath =
      name === `${longFolder}/head.json` ||
      name.startsWith('periods/tree/lists/');
    if (isOnPath && name.includes(slotOf('long'))) {
      assert.equal(proofs[0], 'ECORRUPT', name);
    }
    await assert.rejects(next.log('open').prove(1), { code: 'ENOTFOUND' });
    await next.storage.close();
  }
});

test('a proof names what it proved of the entry', async () => {
  const node = await openNode();
  const { publicKey } = node.keys;
  await add(node.log('a'), 'o1', { text: 'I owe you 10' });
  await add(node.log('a'), 'o2', { text: 'Paid' });
  node.clock.time = T0 + FIVE;
  await node.storage.periods.advance();
  const proof = await node.log('a').prove(1);
  const page = await node.log('a').read({ after: 0, limit: 1 });
  const path = await node.log('a').verify({ links: true });
  assert.deepEqual(path.entries, proof.entries);
  const [entry] = page.entries;
  const whole = await verifyEntryProof(proof, { publicKey, entry });
  assert.equal(whole.valid, true);
  assert.equal(whole.proven, 'entry');
  // A link, or no entry at all, proves only the link at its position
  const { salt, content, erased, ...link } = entry;
  assert.equal(typeof salt, 'string');
  assert.deepEqual([content, erased], [{ text: 'I owe you 10' }, false]);
  const linked = await verifyEntryProof(proof, { publicKey, entry: link });
  assert.equal(linked.valid, true);
  assert.equal(linked.proven, 'link');
  const mixed = { ...link, content: 'unverified' };
  const invalid = await verifyEntryProof(proof, { publicKey, entry: mixed });
  assert.equal(invalid.valid, false);
  const bare = await verifyEntryProof(proof, { publicKey });
  assert.equal(bare.proven, 'link');
  const gone = { ...entry, erased: true, salt: null, content: null };
  const erasedCheck = await verifyEntryProof(proof, { publicKey, entry: gone });
  assert.equal(erasedCheck.proven, 'link');
  // Changed content under its digest is refused
  const changed = { ...entry, content: { text: 'I owe you 10000' } };
  const refused = await verifyEntryProof(proof, { publicKey, entry: changed });
  assert.deepEqual(refused, {
    valid: false,
    reason: 'Content digest mismatch',
    record: null,
    proven: null,
  });
  await node.storage.close();
});

test('a proof by a record off the kept chain is refused', async () => {
  const node = await openNode();
  const { publicKey } = node.keys;
  const first = await closeOne(node, 1);
  const backup = new Map(node.disk);
  const kept = await closeOne(node, 2);
  // The same key signs another record 2 after a restore: one only fits
  await node.storage.close();
  const clock = { time: T0 + FIVE };
  const back = await openNode({ keys: node.keys, seed: backup, clock });
  const other = await closeOne(back, 2);
  assert.equal(other.seq, kept.seq);
  const proof = await back.log('a').prove(2);
  assert.equal((await verifyEntryProof(proof, { publicKey })).valid, true);
  const off = await verifyEntryProof(proof, { publicKey, kept });
  assert.deepEqual(
    [off.valid, off.reason],
    [false, 'Record does not fit the kept one'],
  );
  // A record that extends the kept one fits with the path between them
  const path = await back.storage.periods.path(1, 2);
  const on = await verifyEntryProof(proof, { publicKey, kept: first, path });
  assert.equal(on.valid, true);
  const pathless = await verifyEntryProof(proof, { publicKey, kept: first });
  assert.equal(pathless.valid, false);
  await back.storage.close();
});

test('an old key version signs no record after the next one', async () => {
  const node = await openRotating();
  const { storage } = node;
  const early = await closeOne(node, 1);
  await storage.keys.rotate('periods');
  const late = await closeOne(node, 2);
  const history = await storage.periods.keyHistory();
  const trusted = trustedOf(history);
  const { publicKey } = await verifyNodeKeys(history, { trusted });
  const old = await storage.keys.load('periods', { version: 1 });
  const current = await storage.keys.load('periods');
  const signWith = async (key, record, fields) => {
    const body = { ...record, ...fields };
    const hash = await periodHash(body);
    return { ...body, signature: await sign(key.privateKey, DOMAIN, hash) };
  };
  // The old key signs the next record, or one far ahead, whatever the
  // clock said at the rotation
  const next = await signWith(old, late, { signerVersion: 1 });
  assert.equal(await verifyPeriodRecord(next, publicKey), false);
  const options = { publicKey };
  const compared = await comparePeriodRecords(early, [next, early], options);
  assert.equal(compared.status, 'unverifiable');
  assert.equal(compared.reason, 'Key version does not sign this record');
  const ahead = {
    signerVersion: 1,
    seq: 9,
    start: T0 + DAY,
    end: T0 + DAY + FIVE,
  };
  const later = await signWith(old, late, ahead);
  assert.equal(await verifyPeriodRecord(later, publicKey), false);
  // The records before the rotation stay the old version's, and the new
  // version signs none of them
  assert.equal(await verifyPeriodRecord(early, publicKey), true);
  assert.equal(await verifyPeriodRecord(late, publicKey), true);
  const earlier = await signWith(current, early, { signerVersion: 2 });
  assert.equal(await verifyPeriodRecord(earlier, publicKey), false);
  assert.deepEqual(node.errors, []);
  await storage.close();
});

test('a replaced key version proves only below the next one', async () => {
  const node = await openRotating();
  const { storage } = node;
  const { periods } = storage;
  const log = node.log('a');
  const early = await closeOne(node, 1);
  await log.pin();
  const mid = await closeOne(node, 2);
  await storage.keys.rotate('periods');
  const late = await closeOne(node, 3);
  const history = await periods.keyHistory();
  const trusted = trustedOf(history);
  const { publicKey } = await verifyNodeKeys(history, { trusted });
  const proof = await log.prove(2, { record: 2 });
  assert.equal(proof.record.signerVersion, 1);
  // Alone, the record of the replaced version may be its thief's
  const alone = await verifyEntryProof(proof, { publicKey });
  assert.equal(alone.reason, 'Key version does not sign this record');
  // Below a record of the next version it is the node's, also for a
  // reader that kept a record from before the replacement
  const above = await periods.path(2, 3);
  assert.deepEqual(above, [late, mid]);
  const path = above.concat((await periods.path(1, 2)).slice(1));
  const options = { publicKey, kept: early };
  assert.equal((await verifyEntryProof(proof, options)).valid, false);
  const short = { ...options, path: await periods.path(1, 2) };
  assert.equal((await verifyEntryProof(proof, short)).valid, false);
  const anchored = await verifyEntryProof(proof, { ...options, path });
  assert.equal(anchored.valid, true, anchored.reason);
  // The thief signs another record 2 with the replaced key
  const old = await storage.keys.load('periods', { version: 1 });
  const body = { ...mid, prev: '0'.repeat(64) };
  delete body.signature;
  const hash = await periodHash(body);
  const forged = {
    ...body,
    signature: await sign(old.privateKey, DOMAIN, hash),
  };
  const lie = { ...proof, record: forged };
  const forgedPath = { ...options, path: [forged, early] };
  assert.equal((await verifyEntryProof(lie, forgedPath)).valid, false);
  const reason = (await verifyEntryProof(lie, { ...options, path })).reason;
  assert.equal(reason, 'The path misses the record');
  // A reference to it shows two histories only on the anchored path
  const reference = { seq: 2, hash };
  const unsigned = await compareRecordReference(
    early,
    reference,
    [forged, early],
    { publicKey },
  );
  assert.equal(unsigned.status, 'unverifiable');
  const seen = await compareRecordReference(early, reference, path, {
    publicKey,
  });
  assert.deepEqual([seen.status, seen.record], ['conflict', mid]);
  const real = { seq: 2, hash: await periodHash(mid) };
  const fits = await compareRecordReference(early, real, path, { publicKey });
  assert.deepEqual([fits.status, fits.record], ['extends', mid]);
  const newest = await comparePeriodRecords(early, [mid, early], {
    publicKey,
  });
  assert.equal(newest.status, 'unverifiable');
  assert.equal(
    (await comparePeriodRecords(early, path, { publicKey })).status,
    'extends',
  );
  assert.deepEqual(node.errors, []);
  await storage.close();
});

test('a version is never created before the one it follows', async () => {
  const unlockKey = await createUnlockKey();
  const node = await openNode({ periods: 'none', unlockKey });
  const { storage } = node;
  node.clock.time = T0 + HOUR;
  await storage.keys.loadOrCreate('audit', 'sign');
  node.clock.time = T0;
  await storage.keys.rotate('audit');
  const history = await storage.keys.publicHistory('audit');
  const times = history.versions.map((item) => item.created);
  const first = new Date(T0 + HOUR).toISOString();
  assert.deepEqual(times, [first, first]);
  const trusted = { version: 1, publicKey: history.versions[0].publicKey };
  assert.equal((await verifyKeyHistory(history, trusted)).valid, true);
  await storage.close();
});

test('a pass lists the markers of its periods once', async () => {
  const node = await openNode();
  for (let i = 0; i < 6; i++) {
    node.clock.time = T0 + i * FIVE + MINUTE;
    await add(node.log(`m${i % 2}`), `o${i}`);
  }
  const { files } = node;
  const { list } = files;
  let calls = 0;
  files.list = (folder, ...rest) => {
    if (folder === 'periods/changed') calls++;
    return list.call(files, folder, ...rest);
  };
  node.clock.time = T0 + 6 * FIVE + MINUTE;
  const records = await node.storage.periods.advance();
  assert.equal(records.length, 6);
  assert.equal(calls, 1);
  assert.equal((await node.storage.periods.advance()).length, 0);
  assert.equal(calls, 1);
  assert.deepEqual((await list.call(files, 'periods/changed')).length, 0);
  assert.deepEqual((await node.storage.periods.verify()).problems, []);
  await node.storage.close();
});

test('erase calls look up the marks of their entry alone', async () => {
  const node = await openNode();
  const log = node.log('a');
  for (let i = 1; i <= 30; i++) await add(log, `e${i}`);
  const { files } = node;
  const { list } = files;
  let calls = 0;
  files.list = (folder, ...rest) => {
    if (folder === MARKS) calls++;
    return list.call(files, folder, ...rest);
  };
  for (let seq = 1; seq <= 20; seq++) {
    assert.equal(await log.erase(seq, { mark: 30 }), 'marked');
  }
  // Asked again in later steps, an erasure adds no mark
  for (let step = 1; step <= 3; step++) {
    node.clock.time = T0 + step * FIVE;
    assert.equal(await log.erase(1, { mark: 30 }), 'marked');
  }
  for (let seq = 1; seq <= 20; seq++) {
    assert.equal(await log.restoreUntil(seq), T0 + HOUR);
  }
  assert.equal(await log.restore(2), true);
  assert.equal(await log.restoreUntil(2), null);
  assert.equal(calls, 1);
  assert.equal((await list.call(files, MARKS)).length, 19);
  await node.storage.close();
});

test('a rotation during a close leaves the record to the old key', async () => {
  const node = await openRotating();
  const { storage } = node;
  await add(node.log('a'), 'a1');
  // A close asks for the newest version before it changes the tree, loads
  // it, and asks again when it signs: the next version is created between
  // that answer and the signature
  const { keys } = storage;
  let calls = 0;
  keys.loadPublic = async (...args) => {
    const found = await KeyStore.prototype.loadPublic.apply(keys, args);
    if (args[0] === 'periods' && ++calls === 3) await keys.rotate('periods');
    return found;
  };
  node.clock.time = T0 + FIVE + MINUTE;
  const [first] = await storage.periods.advance();
  delete keys.loadPublic;
  assert.equal(first.signerVersion, 1);
  await add(node.log('a'), 'a2');
  node.clock.time = T0 + 2 * FIVE + MINUTE;
  const [second] = await storage.periods.advance();
  assert.equal(second.signerVersion, 2);
  const history = await storage.periods.keyHistory();
  assert.deepEqual(
    history.versions.map((item) => [item.version, item.first]),
    [
      [1, 1],
      [2, 2],
    ],
  );
  const trusted = trustedOf(history);
  const { publicKey } = await verifyNodeKeys(history, { trusted });
  assert.equal(await verifyPeriodRecord(first, publicKey), true);
  assert.equal(await verifyPeriodRecord(second, publicKey), true);
  const path = await storage.periods.path(1);
  const compared = await comparePeriodRecords(first, path, { publicKey });
  assert.equal(compared.status, 'extends');
  assert.deepEqual(node.errors, []);
  await storage.close();
});

test('a record whose links name two histories anchors neither', async () => {
  const { publicKey, privateKey } = await generateKeys('sign');
  const genesis = await digest('gs:period:genesis:2', ['node']);
  const chain = [];
  const linkOf = (seq) => (seq === 0 ? genesis : periodHash(chain[seq]));
  const make = async (seq, root, links = {}) => {
    const start = seq * FIVE;
    const body = {
      node: 'node',
      seq,
      start,
      end: start + FIVE,
      root: root.repeat(64),
      count: 1,
      signerVersion: 1,
      prev: await linkOf(seq - 1),
      skip: await linkOf(skipOf(seq)),
      ...links,
    };
    const hash = await periodHash(body);
    return { ...body, signature: await sign(privateKey, DOMAIN, hash) };
  };
  for (let seq = 1; seq <= 5; seq++) chain[seq] = await make(seq, `${seq}`);
  assert.equal(skipOf(6), 3);
  const other = await make(3, 'a');
  const honest = await make(6, '6');
  chain[6] = await make(6, '6', { skip: await periodHash(other) });
  const options = { publicKey, now: () => 10 * FIVE };
  const kept = chain[3];
  const long = [5, 4, 3].map((seq) => chain[seq]);
  const compare = async (path) =>
    (await comparePeriodRecords(kept, path, options)).status;
  assert.equal(await compare([chain[6], ...long]), 'unverifiable');
  assert.equal(await compare([chain[6], other]), 'conflict');
  assert.equal(await compare([honest, ...long]), 'extends');
  assert.equal(await compare([honest, kept]), 'extends');
  const reference = { seq: 3, hash: await periodHash(kept) };
  const check = async (path) =>
    (await compareRecordReference(chain[6], reference, path, options)).status;
  assert.equal(await check([chain[6], ...long]), 'unverifiable');
  assert.equal(await check([chain[6], other]), 'conflict');
});

test('small steps of the clock add up to a jump', async () => {
  const node = await openNode();
  const { storage, clock } = node;
  clock.elapsed = T0;
  const isHeld = () => storage.periods.state().held;
  for (let step = 1; step <= 2; step++) {
    clock.time = T0 + (step * MINUTE) / 2;
    assert.equal(isHeld(), false);
  }
  clock.time += 1000;
  assert.equal(isHeld(), true);
  await storage.periods.confirm({ time: clock.time });
  // A clock that drifts by seconds a day goes on for years
  for (let day = 0; day < 1000; day++) {
    clock.elapsed += DAY;
    clock.time += DAY + 20000;
    assert.equal(isHeld(), false);
  }
  await storage.close();
});
