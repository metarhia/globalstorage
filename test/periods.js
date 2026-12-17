'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { setTimeout: delay } = require('node:timers/promises');

const { open, createMemoryFiles, generateKeys } = require('..');
const { PERIOD_TABLE, periodHash, verifyPeriodRecord } = require('..');
const { periodStart, periodEnd } = require('..');
const { verifyEntryProof, comparePeriodRecords } = require('..');
const { verifyKeyHistory, KeyStore } = require('..');
const { ListTree, periodLevels } = require('../lib/periods.js');
const { leafHash, merkleRoot, inclusionProof } = require('../lib/merkle.js');
const { entryList, entryHash } = require('../lib/entries.js');
const { entryGenesis, skipOf } = require('../lib/entries.js');
const { sign } = require('../lib/crypto.js');
const { crashable } = require('./utils/crash.js');
const { createUnlockKey } = require('./utils/keys.js');

const MINUTE = 60000;
const FIVE = 300000;
const HOUR = 3600000;
const DAY = 86400000;
const T0 = Date.UTC(2026, 0, 1);
const SCHEMA = { entities: { Message: { strategy: 'log' } } };
const DOMAIN = 'gs:period:1';
const MARKS = 'periods/marks';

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

const folderOf = (scope) =>
  entryList({ name: 'Message', encrypt: '' }, scope).folder;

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
  const storage = await open({
    files: crash.files,
    schema: SCHEMA,
    signer: { keyId: 'node', ...keys },
    now: () => clock.time,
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

const outcome = async (node) => {
  const records = await node.storage.periods.records();
  const check = await node.storage.periods.verify();
  return { hashes: await hashesOf(records), problems: check.problems };
};

const readHead = async (files, scope) => {
  const text = await files.read(folderOf(scope), 'head.json');
  return JSON.parse(text);
};

const writeHead = (files, scope, head) =>
  files.write(folderOf(scope), 'head.json', JSON.stringify(head));

// Links the entries of a short list again from its start, as a rewrite
// of history by someone who holds the files would
const relink = async (scope, head) => {
  const genesis = await entryGenesis('Message', scope);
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

const signRecord = async (keys, body) => {
  const hash = await periodHash(body);
  const signature = await sign(keys.privateKey, DOMAIN, hash);
  return { ...body, signature };
};

const recordLeaves = async (records) => {
  const leaves = [];
  for (const record of records) {
    leaves.push(await leafHash('period', await periodHash(record)));
  }
  return leaves;
};

const bodyOfRecord = (record) => ({
  node: record.node,
  level: record.level,
  start: record.start,
  previous: record.previous,
  root: record.root,
  count: record.count,
  signerVersion: record.signerVersion,
});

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

test('a base record covers the newest entry of every list', async () => {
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
  assert.equal(first[0].previous, null);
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
  assert.equal(record.start, T0 + 3 * FIVE);
  assert.equal(record.level, '5m');
  assert.equal(record.node, 'node-1');
  assert.equal(record.count, 4);
  assert.equal(record.previous, await periodHash(first[0]));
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
          const isUnflushed =
            entry.startsWith('periods/changed/') ||
            entry.startsWith('periods/children/');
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
    assert.equal(proof.steps[0].record.count, 40);
  };
  await crashEachChange(seed, at, end, close, prove);
});

test('a crash in merges and erasure gives the same records', async () => {
  const node = await openNode({ clock: { time: Date.UTC(2026, 0, 30, 12) } });
  const times = [
    Date.UTC(2026, 0, 30, 12),
    Date.UTC(2026, 0, 31, 22, 50),
    Date.UTC(2026, 0, 31, 23, 0),
    Date.UTC(2026, 0, 31, 23, 30),
    Date.UTC(2026, 0, 31, 23, 55),
  ];
  for (let i = 0; i < times.length; i++) {
    node.clock.time = times[i];
    await node.storage.periods.confirm();
    for (let j = 0; j < 5; j++) await add(node.log(`m${j}`), `e${i}`);
  }
  node.clock.time = Date.UTC(2026, 0, 31, 23, 56);
  const mark = await add(node.log('m0'), 'mark');
  assert.equal(await node.log('m0').erase(4, { mark: mark.seq }), 'marked');
  const seed = new Map(node.disk);
  await node.storage.close();
  const at = Date.UTC(2026, 0, 31, 23, 57);
  const end = Date.UTC(2026, 1, 1, 0, 1);
  const pass = async (next) => {
    next.clock.time = end;
    await next.storage.periods.advance();
  };
  const erased = async (next, isClean, where) => {
    const page = await next.log('m0').read({ after: 3, limit: 1 });
    assert.equal(page.entries[0].erased, true, where);
    assert.deepEqual(await next.files.list(MARKS), [], where);
    const levels = (await next.storage.periods.records()).map((r) => r.level);
    assert.deepEqual(levels, ['month'], where);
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

test('a hundred years keep 175 records', async () => {
  const start = Date.UTC(2026, 6, 1);
  const node = await openNode({ clock: { time: start } });
  const log = node.log('years');
  let count = 0;
  const at = async (time, size = 1) => {
    node.clock.time = time;
    await node.storage.periods.confirm();
    const items = [];
    for (let i = 0; i < size; i++) {
      count++;
      items.push({ operation: `e${count}`, content: count });
    }
    await log.append(items);
  };
  for (let year = 2026; year < 2126; year++) {
    await at(Date.UTC(year, 6, 1), 100);
  }
  for (let month = 0; month < 11; month++) {
    await at(Date.UTC(2126, month, 15));
  }
  for (let day = 1; day < 31; day++) await at(Date.UTC(2126, 11, day, 12));
  for (let hour = 0; hour < 23; hour++) {
    await at(Date.UTC(2126, 11, 31, hour, 30));
  }
  for (let five = 0; five < 12; five++) {
    await at(Date.UTC(2126, 11, 31, 23, five * 5));
  }
  node.clock.time = Date.UTC(2126, 11, 31, 23, 58);
  await node.storage.periods.advance();
  const records = await node.storage.periods.records();
  const levels = new Map();
  for (const record of records) {
    levels.set(record.level, (levels.get(record.level) ?? 0) + 1);
    assert.equal(await verifyPeriodRecord(record, node.keys.publicKey), true);
  }
  assert.equal(records.length, 175);
  const expected = [
    ['year', 100],
    ['month', 11],
    ['day', 30],
    ['hour', 23],
    ['5m', 11],
  ];
  assert.deepEqual([...levels], expected);
  assert.ok(count > 10000);
  const check = await node.storage.periods.verify();
  assert.deepEqual(check.problems, []);
  const { publicKey } = node.keys;
  for (const seq of [1, 5000, count - 1]) {
    const proof = await log.prove(seq);
    const result = await verifyEntryProof(proof, { publicKey });
    assert.equal(result.valid, true, `proof of ${seq}`);
  }
  await assert.rejects(log.prove(count), { code: 'ENOTFOUND' });
  const oldest = await log.read({ after: 0, limit: 3 });
  assert.deepEqual(
    oldest.entries.map((entry) => entry.content),
    [1, 2, 3],
  );
  assert.equal((await log.verify()).valid, true);
  const kept = records;
  const proof = await log.prove(2);
  // A table with a level above: the years before 2100 merge into one
  const century = { name: 'century', months: 1200 };
  const levelsWithCentury = PERIOD_TABLE.concat(century);
  const periods = { node: 'node-1', levels: levelsWithCentury };
  const larger = await reopen(node, { periods });
  const merged = await larger.storage.periods.records();
  assert.equal(merged.length, 175 - 74 + 1);
  assert.equal(merged[0].level, 'century');
  assert.equal(merged[0].start, Date.UTC(2000, 0, 1));
  assert.equal(merged[0].count, 74);
  const children = (record) =>
    larger.storage.periods.children(record.level, record.start);
  const options = { publicKey, levels: levelsWithCentury, children };
  const compared = await comparePeriodRecords(kept, merged, options);
  assert.equal(compared.status, 'extends');
  for (const record of kept) {
    assert.equal(await verifyPeriodRecord(record, publicKey), true);
  }
  assert.equal((await verifyEntryProof(proof, { publicKey })).valid, true);
  const longer = await larger.log('years').prove(2);
  assert.equal((await verifyEntryProof(longer, { publicKey })).valid, true);
  const again = await larger.storage.periods.verify();
  assert.deepEqual(again.problems, []);
  assert.deepEqual(larger.errors, []);
  await larger.storage.close();
});

test('a level below the base takes the entries of the node', async () => {
  const minute = { name: 'minute', ms: MINUTE };
  const levels = [minute].concat(PERIOD_TABLE);
  const periods = { node: 'node-1', levels };
  const node = await openNode({ periods });
  const log = node.log('fine');
  for (let i = 0; i < 7; i++) {
    node.clock.time = T0 + i * MINUTE;
    await node.storage.periods.advance();
    const entry = await add(log, `e${i}`);
    assert.equal(entry.period, T0 + i * MINUTE);
  }
  node.clock.time = T0 + 7 * MINUTE;
  await node.storage.periods.advance();
  const records = await node.storage.periods.records();
  const names = records.map((record) => `${record.level}:${record.start}`);
  assert.deepEqual(names, [
    `5m:${T0}`,
    `minute:${T0 + 5 * MINUTE}`,
    `minute:${T0 + 6 * MINUTE}`,
  ]);
  const five = records[0];
  assert.equal(five.count, 5);
  const { publicKey } = node.keys;
  for (let seq = 1; seq <= 7; seq++) {
    const proof = await log.prove(seq);
    const result = await verifyEntryProof(proof, { publicKey, levels });
    assert.equal(result.valid, true);
  }
  // A record of a level the client's table does not have is refused
  const unknown = await verifyEntryProof(await log.prove(7), { publicKey });
  assert.equal(unknown.reason, 'Untrusted period record');
  const check = await node.storage.periods.verify();
  assert.deepEqual(check.problems, []);
  const uneven = [
    { name: 'x', ms: 7 * MINUTE },
    { name: 'h', ms: HOUR },
  ];
  assert.throws(() => periodLevels(uneven), RangeError);
  const weekly = [
    { name: 'w', ms: 7 * DAY },
    { name: 'm', months: 1 },
  ];
  assert.throws(() => periodLevels(weekly), RangeError);
  await node.storage.close();
});

// Lists `a` and `b` over two hours and an open period; returns the node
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
      return (
        isRecord &&
        problem.period <= period &&
        period < problem.period + (problem.level === 'hour' ? HOUR : FIVE)
      );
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
  const recordChanged = await tampered(async (files) => {
    const [name] = await files.list('periods/records/5m');
    const record = JSON.parse(await files.read('periods/records/5m', name));
    record.root = 'e'.repeat(64);
    await files.write('periods/records/5m', name, JSON.stringify(record));
  });
  assert.ok(
    has(recordChanged, {
      level: '5m',
      reason: 'Record differs from the entries',
    }),
  );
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
  const proveAll = async (steps, open) => {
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
        assert.equal(proof.steps.length, steps, where);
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
  // The newest 5-minute record is the top of each proof
  await proveAll(1, new Set(['a13']));
  // The hour merged the newest 5-minute record
  node.clock.time = T0 + 2 * HOUR + MINUTE;
  await node.storage.periods.advance();
  await proveAll(2, new Set());
  // The day merged the hour
  node.clock.time = T0 + DAY + MINUTE;
  await node.storage.periods.confirm();
  const records = await node.storage.periods.records();
  assert.deepEqual(
    records.map((record) => record.level),
    ['day'],
  );
  await proveAll(3, new Set());
  const proof = await node.log('a').prove(5);
  const top = proof.steps.at(-1).record;
  const kept = await verifyEntryProof(proof, { trusted: top });
  assert.equal(kept.valid, true);
  const unsigned = await verifyEntryProof(proof, {});
  assert.equal(unsigned.reason, 'Untrusted period record');
  const other = await generateKeys('sign');
  const foreign = await verifyEntryProof(proof, { publicKey: other.publicKey });
  assert.equal(foreign.reason, 'Untrusted period record');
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

test('a proof shows a period that does not cover the entry', async () => {
  const node = await historyNode();
  const proof = await node.log('a').prove(3);
  const { publicKey } = node.keys;
  const late = structuredClone(proof);
  const record = late.steps[0].record;
  const earlier = { ...record, start: proof.entries[0].period - FIVE };
  late.steps[0].record = await signRecord(node.keys, bodyOfRecord(earlier));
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

// Bodies a node rewrote, each naming the one before it again
const relinked = async (bodies) => {
  const result = [bodies[0]];
  for (let i = 1; i < bodies.length; i++) {
    const previous = await periodHash(result[i - 1]);
    result.push({ ...bodies[i], previous });
  }
  return result;
};

// A record over `bodies` as a node that rewrote them would sign it
const forgeMerged = async (keys, record, bodies) => {
  const root = await merkleRoot(await recordLeaves(bodies));
  const body = { ...bodyOfRecord(record), root, count: bodies.length };
  return signRecord(keys, body);
};

test('records kept by a client are compared with the records now', async () => {
  const node = await historyNode();
  const { keys, storage } = node;
  const { publicKey } = keys;
  const kept = await storage.periods.records();
  assert.deepEqual(
    kept.map((record) => record.level),
    ['hour', '5m', '5m', '5m'],
  );
  const compare = (older, newer, options = {}) =>
    comparePeriodRecords(older, newer, { publicKey, ...options });
  const children = (record) =>
    storage.periods.children(record.level, record.start);
  assert.deepEqual(await compare(kept, kept), {
    status: 'same',
    record: null,
    reason: '',
  });
  const same = await compare(kept, kept, { children });
  assert.equal(same.status, 'same');
  node.clock.time = T0 + 2 * HOUR + MINUTE;
  await storage.periods.advance();
  const now = await storage.periods.records();
  assert.deepEqual(
    now.map((record) => record.level),
    ['hour', 'hour'],
  );
  const extended = await compare(kept, now, { children });
  assert.equal(extended.status, 'extends');
  assert.equal((await compare(kept, now)).status, 'extends');
  assert.equal((await compare(kept.slice(0, 1), now)).status, 'extends');
  assert.equal((await compare([], now)).status, 'extends');
  const rollback = await compare(now, kept);
  assert.equal(rollback.status, 'rollback');
  assert.equal(rollback.reason, 'Period is gone');
  assert.equal(rollback.record.start, T0 + HOUR);
  const missing = await compare(kept, kept.slice(1));
  assert.equal(missing.status, 'conflict');
  assert.equal(missing.reason, 'No record covers the period');
  const forged = await signRecord(keys, {
    ...bodyOfRecord(kept[3]),
    root: 'c'.repeat(64),
  });
  const another = kept.with(3, forged);
  const conflict = await compare(kept, another);
  assert.equal(conflict.status, 'conflict');
  assert.equal(conflict.reason, 'Another record of the period');
  assert.deepEqual(conflict.record, kept[3]);
  // A record in the middle changed: the next one no longer names it
  const middle = await signRecord(keys, {
    ...bodyOfRecord(kept[1]),
    root: 'c'.repeat(64),
  });
  const unlinked = await compare(kept, kept.with(1, middle));
  assert.equal(unlinked.status, 'unverifiable');
  assert.equal(unlinked.reason, 'Not linked to the record before');
  assert.deepEqual(unlinked.record, kept[2]);
  const unsigned = now.with(1, { ...now[1], signature: 'x' });
  const bad = await compare(kept, unsigned);
  assert.deepEqual(bad, {
    status: 'unverifiable',
    record: unsigned[1],
    reason: 'Bad signature',
  });
  const other = await generateKeys('sign');
  const foreign = await compare(kept, now, { publicKey: other.publicKey });
  assert.equal(foreign.reason, 'Bad signature');
  const weekly = { ...kept[0], level: 'week' };
  const unknown = await compare([weekly], now);
  assert.equal(unknown.status, 'unverifiable');
  assert.equal(unknown.reason, 'Unknown level');
  const empty = async () => [];
  const invalid = await compare(kept, now, { children: empty });
  assert.equal(invalid.status, 'unverifiable');
  assert.equal(invalid.reason, 'Invalid children');
  assert.equal(invalid.record.start, T0 + HOUR);
  // A node that signs an hour made of another 5-minute record
  const bodies = await children(now[1]);
  const changed = { ...bodies[0], root: 'd'.repeat(64) };
  const swapped = await relinked(bodies.with(0, changed));
  const leaves = await recordLeaves(swapped);
  const hour = await signRecord(keys, {
    ...bodyOfRecord(now[1]),
    root: await merkleRoot(leaves),
  });
  const replaced = now.with(1, hour);
  const answer = async (record) =>
    record.start === hour.start ? swapped : children(record);
  const merged = await compare(kept, replaced, { children: answer });
  assert.equal(merged.status, 'conflict');
  assert.equal(merged.reason, 'Merged another record');
  assert.deepEqual(merged.record, kept[1]);
  // Bodies that no longer name each other make no merged record
  const loose = bodies.with(0, changed);
  const looseHour = await forgeMerged(keys, now[1], loose);
  const unchained = await compare(kept, now.with(1, looseHour), {
    children: async (record) =>
      record.start === looseHour.start ? loose : children(record),
  });
  assert.equal(unchained.status, 'unverifiable');
  assert.equal(unchained.reason, 'Invalid children');
  // The newest record of another node, or over another history before it
  const newest = bodyOfRecord(kept[3]);
  const foreignNode = await signRecord(keys, { ...newest, node: 'other' });
  const strange = await compare(kept, kept.with(3, foreignNode));
  assert.equal(strange.status, 'unverifiable');
  assert.equal(strange.reason, 'Record of another node');
  const elsewhere = await signRecord(keys, {
    ...newest,
    previous: 'f'.repeat(64),
  });
  const rewound = await compare(kept.slice(0, 3), kept.with(3, elsewhere));
  assert.equal(rewound.reason, 'Not linked to the record before');
  // A level that names no record before its oldest one starts again
  const restarted = await signRecord(keys, {
    ...newest,
    start: newest.start + HOUR,
    previous: null,
  });
  const again = await compare([kept[1]], [...now, restarted]);
  assert.equal(again.status, 'conflict');
  assert.equal(again.reason, 'The level starts again');
  assert.equal((await compare([kept[1]], now)).status, 'extends');
  await assert.rejects(compare(null, now), TypeError);
  await assert.rejects(compare(kept, 'records'), TypeError);
  await storage.close();
});

test('a clock that jumps is held until it is confirmed', async () => {
  const node = await openNode();
  const { storage, log } = node;
  const held = [];
  storage.on('clock', (state) => held.push(state));
  await add(log('a'), 'one');
  node.clock.time = T0 + 23 * HOUR;
  assert.equal(storage.periods.state().held, false);
  const first = await add(log('a'), 'two');
  assert.equal(first.period, T0 + 23 * HOUR);
  node.clock.time = T0 + 3 * DAY;
  const state = storage.periods.state();
  assert.equal(state.held, true);
  assert.equal(state.clock, T0 + 3 * DAY);
  assert.equal(state.trusted, T0 + 23 * HOUR);
  const kept = await add(log('a'), 'three');
  assert.equal(kept.period, T0 + 23 * HOUR);
  const records = await storage.periods.advance();
  const closed0 = records.map((record) => `${record.level}:${record.start}`);
  assert.deepEqual(closed0, [`5m:${T0}`, `hour:${T0}`]);
  assert.equal(storage.periods.state().closed, T0);
  await delay(0);
  assert.equal(held.length, 1);
  assert.equal(held[0].held, true);
  const confirmed = await storage.periods.confirm();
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
  const behind = await storage.periods.confirm();
  assert.equal(behind.trusted, T0 + 3 * DAY);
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
  await away.storage.periods.confirm();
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

test('an erasure waits for the close of the hour', async () => {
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
  // A closed hour erases at once
  assert.equal(await log.erase(3, { mark: 40 }), 'erased');
  assert.equal((await read(3)).erased, true);
  assert.equal(await log.erase(3, { mark: 40 }), 'erased');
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

test('months, a leap day and the year end merge in UTC', async () => {
  const [, , day, month, year] = PERIOD_TABLE;
  const leap = Date.UTC(2028, 1, 29, 23, 59);
  assert.equal(periodStart(day, leap), Date.UTC(2028, 1, 29));
  assert.equal(periodStart(month, leap), Date.UTC(2028, 1, 1));
  assert.equal(periodEnd(month, Date.UTC(2028, 1, 1)), Date.UTC(2028, 2, 1));
  assert.equal(periodEnd(month, Date.UTC(2027, 1, 1)), Date.UTC(2027, 2, 1));
  assert.equal(periodEnd(month, Date.UTC(2028, 11, 1)), Date.UTC(2029, 0, 1));
  assert.equal(periodStart(year, leap), Date.UTC(2028, 0, 1));
  assert.equal(periodEnd(year, Date.UTC(2028, 0, 1)), Date.UTC(2029, 0, 1));
  const times = [
    Date.UTC(2028, 1, 28, 23, 58),
    Date.UTC(2028, 1, 29, 12),
    Date.UTC(2028, 1, 29, 23, 59),
    Date.UTC(2028, 2, 1, 0, 0, 1),
    Date.UTC(2028, 11, 31, 23, 59, 59),
    Date.UTC(2029, 0, 1, 0, 0, 1),
  ];
  const node = await openNode({ clock: { time: times[0] } });
  const log = node.log('calendar');
  for (const time of times) {
    node.clock.time = time;
    await node.storage.periods.confirm();
    await add(log, `at ${time}`);
  }
  node.clock.time = Date.UTC(2029, 0, 1, 0, 10);
  await node.storage.periods.advance();
  const records = await node.storage.periods.records();
  const names = records.map((record) => `${record.level}:${record.start}`);
  const five = `5m:${Date.UTC(2029, 0, 1)}`;
  assert.deepEqual(names, [`year:${Date.UTC(2028, 0, 1)}`, five]);
  const months = await node.storage.periods.children('year', records[0].start);
  const starts = months.map((body) => body.start);
  const expected = [Date.UTC(2028, 1), Date.UTC(2028, 2), Date.UTC(2028, 11)];
  assert.deepEqual(starts, expected);
  assert.equal(months[0].count, 2);
  const { publicKey } = node.keys;
  for (let seq = 1; seq <= times.length; seq++) {
    const proof = await log.prove(seq);
    assert.equal((await verifyEntryProof(proof, { publicKey })).valid, true);
  }
  const page = await log.read({ after: 0, limit: 10 });
  const periods = page.entries.map((entry) => entry.period);
  assert.deepEqual(periods, [
    Date.UTC(2028, 1, 28, 23, 55),
    Date.UTC(2028, 1, 29, 12),
    Date.UTC(2028, 1, 29, 23, 55),
    Date.UTC(2028, 2, 1),
    Date.UTC(2028, 11, 31, 23, 55),
    Date.UTC(2029, 0, 1),
  ]);
  const check = await node.storage.periods.verify();
  assert.deepEqual(check.problems, []);
  assert.deepEqual(node.errors, []);
  await node.storage.close();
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
  const kept = await next.storage.periods.records();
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
  const twins = await twin.storage.periods.records();
  const expected = twins.find((record) => record.start === T0 + FIVE);
  await twin.storage.close();
  const node = await openNode({ keys, seed, unlockKey, periods });
  node.clock.time = T0 + FIVE + MINUTE;
  await node.storage.keys.lock();
  node.clock.time = T0 + 2 * FIVE;
  await assert.rejects(node.storage.periods.advance());
  assert.deepEqual(await node.storage.periods.records(), [older]);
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
    const records = await locked.storage.periods.records();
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

test('two nodes combined by hand verify with the same code', async () => {
  const nodes = [];
  for (const name of ['node-2', 'node-1']) {
    const keys = await generateKeys('sign');
    const node = await openNode({ keys, periods: { node: name } });
    for (let i = 0; i < 3; i++) await add(node.log(`${name}-${i}`), name);
    node.clock.time = T0 + FIVE;
    await node.storage.periods.advance();
    nodes.push(node);
  }
  const records = [];
  for (const node of nodes) {
    const own = await node.storage.periods.records();
    records.push(...own);
  }
  // The uplink orders roots by node, then by time
  const byNode = (a, b) => {
    if (a.node === b.node) return a.start - b.start;
    return a.node < b.node ? -1 : 1;
  };
  records.sort(byNode);
  assert.deepEqual(
    records.map((record) => record.node),
    ['node-1', 'node-2'],
  );
  const leaves = await recordLeaves(records);
  const uplinkKeys = await generateKeys('sign');
  const uplink = await signRecord(uplinkKeys, {
    node: 'uplink',
    level: 'hour',
    start: T0,
    previous: null,
    root: await merkleRoot(leaves),
    count: records.length,
    signerVersion: 1,
  });
  const lookup = (record) => {
    if (record.node === 'uplink') return uplinkKeys.publicKey;
    const isOwner = (item) => item.storage.periods.state().node === record.node;
    return nodes.find(isOwner)?.keys.publicKey ?? null;
  };
  for (const record of records) {
    assert.equal(await verifyPeriodRecord(record, lookup), true);
  }
  assert.equal(await verifyPeriodRecord(uplink, lookup), true);
  const publicKey = uplinkKeys.publicKey;
  for (const node of nodes) {
    const name = node.storage.periods.state().node;
    const index = records.findIndex((record) => record.node === name);
    const proof = await node.log(`${name}-1`).prove(1);
    const own = await verifyEntryProof(proof, {
      publicKey: node.keys.publicKey,
    });
    assert.equal(own.valid, true);
    const path = await inclusionProof(leaves, index);
    const combined = structuredClone(proof);
    combined.steps.push({ index, path, record: uplink });
    const result = await verifyEntryProof(combined, { publicKey });
    assert.equal(result.valid, true, name);
    assert.deepEqual(result.record, uplink);
    const nodeKey = { publicKey: node.keys.publicKey };
    const untrusted = await verifyEntryProof(combined, nodeKey);
    assert.equal(untrusted.reason, 'Untrusted period record');
    const moved = structuredClone(combined);
    moved.steps.at(-1).index = 1 - index;
    const wrong = await verifyEntryProof(moved, { publicKey });
    assert.equal(wrong.reason, 'Not included in the period');
    const size = JSON.stringify(uplink).length;
    assert.ok(
      Math.abs(size - JSON.stringify(proof.steps[0].record).length) < 16,
    );
    await node.storage.close();
  }
});

test('a device away for days checks the records it kept', async () => {
  const node = await openNode();
  const { storage, keys } = node;
  const { publicKey } = keys;
  const at = async (time) => {
    node.clock.time = time;
    await storage.periods.confirm();
  };
  for (const minutes of [3 * 60, 10 * 60, 10 * 60 + 5]) {
    await at(T0 + minutes * MINUTE);
    await add(node.log('chat'), `day 1 ${minutes}`);
  }
  await at(T0 + 10 * HOUR + 12 * MINUTE);
  const morning = await storage.periods.records();
  const levels = (records) => records.map((record) => record.level);
  assert.deepEqual(levels(morning), ['hour', '5m', '5m']);
  const lastDay = T0 + 2 * DAY;
  for (const minutes of [23 * 60, 23 * 60 + 5]) {
    await at(lastDay + minutes * MINUTE);
    await add(node.log('chat'), `day 3 ${minutes}`);
  }
  await at(lastDay + 23 * HOUR + 12 * MINUTE);
  const evening = await storage.periods.records();
  await at(T0 + 3 * DAY + MINUTE);
  const now = await storage.periods.records();
  assert.deepEqual(levels(now), ['day', 'day']);
  let asked = 0;
  const children = async (record) => {
    asked++;
    return storage.periods.children(record.level, record.start);
  };
  const compare = (kept, received, answer = children) =>
    comparePeriodRecords(kept, received, { publicKey, children: answer });
  // The hour of the first day is checked in the bodies of its day
  assert.equal((await compare(morning, now)).status, 'extends');
  assert.ok(asked >= 3);
  // The 5-minute records of the last hour: two levels down
  assert.equal((await compare(evening, now)).status, 'extends');
  const dayOne = now[0];
  const hours = await storage.periods.children('day', dayOne.start);
  assert.deepEqual(
    hours.map((body) => body.start),
    [T0 + 3 * HOUR, T0 + 10 * HOUR],
  );
  const forgedWith = (day, bodies) => async (record) =>
    record.start === day.start && record.level === 'day'
      ? bodies
      : storage.periods.children(record.level, record.start);
  const changed = await relinked(
    hours.with(0, { ...hours[0], root: 'd'.repeat(64) }),
  );
  const rewritten = await forgeMerged(keys, dayOne, changed);
  // The next day still names the day it replaces
  const named = await compare(morning, now.with(0, rewritten));
  assert.equal(named.reason, 'Not linked to the record before');
  const another = await compare(
    morning,
    [rewritten],
    forgedWith(rewritten, changed),
  );
  assert.equal(another.status, 'conflict');
  assert.equal(another.reason, 'Merged another record');
  assert.deepEqual(another.record, morning[0]);
  const fewer = hours.slice(1);
  const dropped = await forgeMerged(keys, dayOne, fewer);
  const without = await compare(morning, [dropped], forgedWith(dropped, fewer));
  assert.equal(without.reason, 'Merged without the record');
  assert.deepEqual(without.record, morning[0]);
  // A 5-minute record changed inside the last hour of the last day
  const dayThree = now[1];
  const lastHours = await storage.periods.children('day', dayThree.start);
  const lastHour = lastHours.at(-1);
  const fives = await storage.periods.children('hour', lastHour.start);
  assert.equal(fives.length, 2);
  const fiveChanged = await relinked(fives.with(0, { ...fives[0], count: 9 }));
  const hourRoot = await merkleRoot(await recordLeaves(fiveChanged));
  const hourForged = { ...lastHour, root: hourRoot };
  const daysForged = lastHours.with(-1, hourForged);
  const dayForged = await forgeMerged(keys, dayThree, daysForged);
  const deep = async (record) => {
    if (record.level === 'day') return daysForged;
    if (record.level === 'hour') return fiveChanged;
    return null;
  };
  const kept5m = evening.filter((record) => record.level === '5m');
  const deeper = await compare(kept5m, now.with(1, dayForged), deep);
  assert.equal(deeper.reason, 'Merged another record');
  assert.deepEqual(deeper.record, kept5m[0]);
  await storage.close();
});

// A node whose records a key store signs, without a fixed version
const openRotating = async () => {
  const unlockKey = await createUnlockKey();
  const periods = { node: 'node-1', signer: { keyId: 'periods' } };
  const node = await openNode({ unlockKey, periods });
  await node.storage.keys.loadOrCreate('periods', 'sign');
  const history = await node.storage.periods.keyHistory();
  const [first] = history.versions;
  const trusted = { version: first.version, publicKey: first.publicKey };
  return { ...node, unlockKey, periods, trusted };
};

test('a rotation in the middle of an hour signs the next records', async () => {
  const node = await openRotating();
  const { storage, trusted } = node;
  const before = await verifyKeyHistory(
    await storage.periods.keyHistory(),
    trusted,
  );
  await add(node.log('a'), 'a1');
  node.clock.time = T0 + FIVE;
  const [early] = await storage.periods.advance();
  assert.equal(early.signerVersion, 1);
  await storage.keys.rotate('periods');
  await add(node.log('a'), 'a2');
  await add(node.log('b'), 'b1');
  node.clock.time = T0 + 2 * FIVE;
  const [late] = await storage.periods.advance();
  assert.equal(late.signerVersion, 2);
  assert.equal(late.previous, await periodHash(early));
  const kept = [early, late];
  node.clock.time = T0 + HOUR;
  const merged = await storage.periods.advance();
  const hour = merged.find((record) => record.level === 'hour');
  assert.equal(hour.signerVersion, 2);
  const bodies = await storage.periods.children('hour', T0);
  assert.deepEqual(
    bodies.map((body) => body.signerVersion),
    [1, 2],
  );
  const history = await storage.periods.keyHistory();
  const check = await verifyKeyHistory(history, trusted);
  assert.equal(check.valid, true);
  assert.deepEqual(
    check.versions.map((item) => [item.version, item.endorsed]),
    [
      [1, true],
      [2, true],
    ],
  );
  const { publicKey } = check;
  assert.equal(await verifyPeriodRecord(early, publicKey), true);
  assert.equal(await verifyPeriodRecord(hour, publicKey), true);
  const records = await storage.periods.records();
  const children = (record) =>
    storage.periods.children(record.level, record.start);
  const options = { publicKey, children };
  const compared = await comparePeriodRecords(kept, records, options);
  assert.equal(compared.status, 'extends');
  // A client that knows only the first version asks for the history
  const old = { publicKey: before.publicKey, children };
  const unknown = await comparePeriodRecords(kept, records, old);
  assert.equal(unknown.status, 'unverifiable');
  assert.equal(unknown.reason, 'Unknown key version');
  const proof = await node.log('a').prove(1);
  assert.equal((await verifyEntryProof(proof, { publicKey })).valid, true);
  // A client that first saw the second version trusts the first through it
  const [, second] = history.versions;
  const later = { version: 2, publicKey: second.publicKey };
  const back = await verifyKeyHistory(history, later);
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
  const { storage, trusted } = node;
  await add(node.log('a'), 'a1');
  node.clock.time = T0 + FIVE;
  const [record] = await storage.periods.advance();
  await storage.keys.rotate('periods');
  const history = await storage.periods.keyHistory();
  const { publicKey } = await verifyKeyHistory(history, trusted);
  assert.equal(await verifyPeriodRecord(record, publicKey), true);
  const compare = (forged) => comparePeriodRecords([], [forged], { publicKey });
  // The number changed under the signature, or signed by the old version
  const renamed = { ...record, signerVersion: 2 };
  assert.equal(await verifyPeriodRecord(renamed, publicKey), false);
  assert.equal((await compare(renamed)).reason, 'Bad signature');
  const old = await storage.keys.load('periods', { version: 1 });
  const body = { ...bodyOfRecord(record), signerVersion: 2 };
  const hash = await periodHash(body);
  const signature = await sign(old.privateKey, DOMAIN, hash);
  const claimed = { ...body, signature };
  assert.equal(await verifyPeriodRecord(claimed, publicKey), false);
  assert.equal((await compare(claimed)).status, 'unverifiable');
  assert.equal((await compare(claimed)).reason, 'Bad signature');
  const ahead = { ...record, signerVersion: 7 };
  assert.equal((await compare(ahead)).reason, 'Unknown key version');
  // The node finds a stored record whose number was changed
  const name = `${record.start}.json`;
  await node.files.write('periods/records/5m', name, JSON.stringify(claimed));
  const { problems } = await storage.periods.verify();
  assert.deepEqual(
    problems.map((problem) => problem.reason),
    ['Record differs from the entries'],
  );
  await storage.close();
});

test('a key history shows each version nothing endorses', async () => {
  const node = await openRotating();
  const { storage, trusted } = node;
  await storage.keys.rotate('periods');
  await storage.keys.rotate('periods');
  const history = await storage.periods.keyHistory();
  const fields = ['version', 'created', 'publicKey', 'endorsement', 'proof'];
  for (const item of history.versions) {
    assert.deepEqual(Object.keys(item).sort(), fields.toSorted());
  }
  const endorsedOf = async (versions, from = trusted) => {
    const check = await verifyKeyHistory({ ...history, versions }, from);
    const list = check.versions.map((item) => item.endorsed);
    return { list, reason: check.reason, valid: check.valid, check };
  };
  const whole = await endorsedOf(history.versions);
  assert.deepEqual(whole.list, [true, true, true]);
  const [v1, v2, v3] = history.versions;
  const missing = await endorsedOf([v1, { ...v2, endorsement: null }, v3]);
  assert.deepEqual(missing.list, [true, false, false]);
  assert.equal(missing.valid, false);
  assert.equal(missing.reason, 'Version 2 is not endorsed');
  const record = { signerVersion: 2 };
  const end = Date.parse(v2.created);
  assert.equal(await missing.check.publicKey(record, end), null);
  assert.ok(await whole.check.publicKey(record, end));
  // Without the end of its period no version is found
  assert.equal(await whole.check.publicKey(record), false);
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
  const withoutProof = await endorsedOf([v1, { ...v2, proof: null }, v3]);
  assert.deepEqual(withoutProof.list, [true, false, false]);
  // A version planted after the newest one, signed by its own key only
  const planted = await generateKeys('sign');
  const { exportKey } = require('..');
  const spki = await exportKey(planted.publicKey, 'spki');
  const text = Buffer.from(spki).toString('base64url');
  const fourth = { ...v3, version: 4, publicKey: text };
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
  await assert.rejects(() => verifyKeyHistory(history, null), TypeError);
  await storage.keys.loadOrCreate('data-key', 'data');
  await assert.rejects(() => storage.keys.publicHistory('data-key'), {
    code: 'EINVALID',
  });
  assert.equal(await storage.keys.publicHistory('missing'), null);
  await storage.close();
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
  const [name] = await node.files.list('periods/records/hour');
  const folder = 'periods/records/hour';
  const record = JSON.parse(await node.files.read(folder, name));
  await node.files.write(
    folder,
    name,
    JSON.stringify({ ...record, root: 'e'.repeat(64) }),
  );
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
  const hours = await node.files.list('periods/records/hour');
  assert.ok(hours.length > 1);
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
    const before = await storage.periods.records();
    const state = storage.periods.state();
    Object.assign(failure, { folder, skip, count: 1 });
    node.clock.time = T0 + 2 * FIVE;
    await assert.rejects(storage.periods.advance(), /No space left/);
    assert.equal(failure.count, 0);
    assert.deepEqual(await storage.periods.records(), before, folder);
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
  const records = await node.storage.periods.records();
  assert.ok(records.some((record) => record.level === 'hour'));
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
        !name.startsWith('periods/changed/')) ||
      isLinks(name, 'long') ||
      isLinks(name, 'fresh'),
  );
  assert.ok(names.some((name) => name.startsWith('periods/tree/1/')));
  assert.ok(names.some((name) => name.startsWith('periods/children/')));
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
    for (const record of records) {
      const { level, start } = record;
      const bodies = next.storage.periods.children(level, start);
      const result = await outcomeOf(bodies);
      assert.ok(['ok', 'ECORRUPT'].includes(result), `${name}: ${result}`);
    }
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

test('an old key version signs no period after the next one', async () => {
  const node = await openRotating();
  const { storage, trusted } = node;
  await add(node.log('a'), 'a1');
  node.clock.time = T0 + FIVE + MINUTE;
  const [early] = await storage.periods.advance();
  // A version is created at the time the periods trust
  await storage.keys.rotate('periods');
  const history = await storage.periods.keyHistory();
  const [v1, v2] = history.versions;
  assert.equal(v1.created, new Date(T0).toISOString());
  assert.equal(v2.created, new Date(T0 + FIVE + MINUTE).toISOString());
  const check = await verifyKeyHistory(history, trusted);
  assert.equal(check.valid, true);
  const { publicKey } = check;
  const old = await storage.keys.load('periods', { version: 1 });
  const current = await storage.keys.load('periods');
  const signWith = async (key, fields) => {
    const body = { ...bodyOfRecord(early), ...fields };
    const hash = await periodHash(body);
    return { ...body, signature: await sign(key.privateKey, DOMAIN, hash) };
  };
  // The old key signs a period that starts after the rotation
  const previous = await periodHash(early);
  const after = await signWith(old, { start: T0 + 2 * FIVE, previous });
  assert.equal(await verifyPeriodRecord(after, publicKey), false);
  const options = { publicKey };
  const compared = await comparePeriodRecords([early], [early, after], options);
  assert.equal(compared.status, 'unverifiable');
  assert.equal(compared.reason, 'Key version replaced before the period');
  // A period that ended by the rotation is the old version's, one still
  // open at it is not; a later version may sign an earlier period, as a
  // close that waited
  assert.equal(await verifyPeriodRecord(early, publicKey), true);
  const during = await signWith(old, { start: T0 + FIVE, previous });
  assert.equal(await verifyPeriodRecord(during, publicKey), false);
  const waited = await signWith(current, { signerVersion: 2 });
  assert.equal(await verifyPeriodRecord(waited, publicKey), true);
  // Both signatures of a link cover when each version was created
  const shown = async (versions) => {
    const result = await verifyKeyHistory({ ...history, versions }, trusted);
    return result.versions.map((item) => item.endorsed);
  };
  const later = { ...v2, created: '2099-01-01T00:00:00.000Z' };
  assert.deepEqual(await shown([v1, later]), [true, false]);
  const sooner = { ...v1, created: '2025-12-01T00:00:00.000Z' };
  const fromNewest = { version: 2, publicKey: v2.publicKey };
  const back = await verifyKeyHistory(
    { ...history, versions: [sooner, v2] },
    fromNewest,
  );
  assert.deepEqual(
    back.versions.map((item) => item.endorsed),
    [false, true],
  );
  // A version created before the one it follows, or at no exact time
  const before = { ...v2, created: '2025-12-31T00:00:00.000Z' };
  const reversed = await verifyKeyHistory(
    { ...history, versions: [v1, before] },
    trusted,
  );
  assert.equal(reversed.reason, 'Invalid key history');
  const vague = { ...v2, created: '2026-01-01' };
  const inexact = await verifyKeyHistory(
    { ...history, versions: [v1, vague] },
    trusted,
  );
  assert.equal(inexact.reason, 'Invalid key history');
  // A clock set back dates no version before the periods closed
  node.clock.time = T0;
  await storage.keys.rotate('periods');
  const v3 = (await storage.periods.keyHistory()).versions[2];
  assert.equal(v3.created, v2.created);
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

test('a rotation bounds the old version by the end of a period', async () => {
  const node = await openRotating();
  const { storage, trusted } = node;
  const at = async (time) => {
    node.clock.time = time;
    await storage.periods.confirm();
  };
  const day = (month, date) => Date.UTC(2026, month, date);
  for (const time of [day(0, 5), day(1, 5), day(2, 5)]) {
    await at(time);
    await add(node.log('a'), `before ${time}`);
  }
  const rotation = day(2, 10) + HOUR;
  await at(rotation);
  await storage.keys.rotate('periods');
  await at(day(2, 20));
  await add(node.log('a'), 'after');
  await at(day(3, 2));
  const months = (await storage.periods.records()).filter(
    (record) => record.level === 'month',
  );
  assert.deepEqual(
    months.map((record) => [record.start, record.signerVersion]),
    [
      [day(0, 1), 1],
      [day(1, 1), 1],
      [day(2, 1), 2],
    ],
  );
  const history = await storage.periods.keyHistory();
  assert.equal(history.versions[1].created, new Date(rotation).toISOString());
  const { publicKey } = await verifyKeyHistory(history, trusted);
  for (const record of months) {
    assert.equal(await verifyPeriodRecord(record, publicKey), true);
  }
  // The old key, perhaps stolen, signs periods open at the rotation
  const old = await storage.keys.load('periods', { version: 1 });
  const current = await storage.keys.load('periods');
  const signWith = async (key, fields) => {
    const body = { ...bodyOfRecord(months[2]), ...fields };
    const hash = await periodHash(body);
    return { ...body, signature: await sign(key.privateKey, DOMAIN, hash) };
  };
  const forged = [
    { level: 'month', start: day(2, 1), signerVersion: 1 },
    { level: 'year', start: day(0, 1), signerVersion: 1 },
    { level: 'day', start: day(2, 10), signerVersion: 1 },
  ];
  for (const fields of forged) {
    const record = await signWith(old, fields);
    assert.equal(await verifyPeriodRecord(record, publicKey), false);
    const result = await comparePeriodRecords([], [record], { publicKey });
    assert.equal(result.reason, 'Key version replaced before the period');
  }
  // A period that ended by the rotation is the old version's; a newer
  // version signs an older period, as a close that waited
  const ended = { level: 'day', start: day(2, 9), signerVersion: 1 };
  assert.equal(
    await verifyPeriodRecord(await signWith(old, ended), publicKey),
    true,
  );
  const waited = { level: 'month', start: day(0, 1), signerVersion: 2 };
  assert.equal(
    await verifyPeriodRecord(await signWith(current, waited), publicKey),
    true,
  );
  // A rotation while the year closes, after the signer chose its version:
  // the year ends by the time the next version is created at
  const { keys } = storage;
  let isArmed = true;
  keys.loadPublic = async (...args) => {
    const found = await KeyStore.prototype.loadPublic.apply(keys, args);
    if (isArmed && args[0] === 'periods') {
      isArmed = false;
      await keys.rotate('periods');
    }
    return found;
  };
  const yearEnd = Date.UTC(2027, 0, 1);
  await at(yearEnd + MINUTE);
  delete keys.loadPublic;
  const [year] = await storage.periods.records();
  assert.deepEqual([year.level, year.signerVersion], ['year', 2]);
  const after = await storage.periods.keyHistory();
  const third = after.versions[2];
  assert.equal(third.created, new Date(yearEnd + MINUTE).toISOString());
  const check = await verifyKeyHistory(after, trusted);
  assert.equal(await verifyPeriodRecord(year, check.publicKey), true);
  const children = (record) =>
    storage.periods.children(record.level, record.start);
  const options = { publicKey: check.publicKey, children };
  const compared = await comparePeriodRecords(months, [year], options);
  assert.equal(compared.status, 'extends');
  assert.deepEqual(node.errors, []);
  await storage.close();
});
