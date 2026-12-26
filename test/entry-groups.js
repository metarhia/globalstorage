'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { setTimeout: delay } = require('node:timers/promises');

const { open, createMemoryFiles, generateKeys } = require('..');
const { crashed, crashable } = require('./utils/crash.js');
const { createUnlockKey } = require('./utils/keys.js');
const { fill, listFolder, contents } = require('./utils/entries.js');

const schema = { entities: { Message: { strategy: 'log' } } };
const FIVE = 300000;
const T0 = Date.UTC(2026, 0, 1);

const openStorage = (files) => open({ files, schema });

const item = (operation, content = { text: operation }) => ({
  operation,
  content,
});

// Memory files that count commits: each shared commit is one `protect`
const protectCounted = () => {
  const files = createMemoryFiles();
  const counts = { protect: 0, heads: 0 };
  const { protect, write } = files;
  files.protect = (task) => {
    counts.protect++;
    return protect(task);
  };
  files.write = (folder, name, ...rest) => {
    if (name === 'head.json' && folder.startsWith('entries/')) counts.heads++;
    return write(folder, name, ...rest);
  };
  return { files, counts };
};

test('appends to many lists share one commit in call order', async (t) => {
  const { files, counts } = protectCounted();
  const storage = await open({ files, schema });
  t.after(() => storage.close());
  counts.protect = 0;
  const first = storage.entryLog('Message', 'first').append(item('alone'));
  const calls = [];
  for (let round = 0; round < 3; round++) {
    for (let i = 0; i < 30; i++) {
      const log = storage.entryLog('Message', `room-${i}`);
      calls.push(log.append([item(`r${round}`), item('same')]));
    }
  }
  assert.equal((await first).head.seq, 1);
  const results = await Promise.all(calls);
  for (let round = 0; round < 3; round++) {
    for (let i = 0; i < 30; i++) {
      const result = results[round * 30 + i];
      const seqs = result.entries.map((entry) => entry.seq);
      const expected = round === 0 ? [1, 2] : [round + 2, 2];
      assert.deepEqual(seqs, expected, `room-${i} round ${round}`);
      assert.equal(result.appended, round === 0 ? 2 : 1);
      assert.equal(result.head.seq, seqs[0] > 2 ? seqs[0] : 2);
    }
  }
  // One commit for the first call, one for the 90 calls that waited
  assert.equal(counts.protect, 2);
  assert.equal(counts.heads, 31);
  for (let i = 0; i < 30; i += 7) {
    const log = storage.entryLog('Message', `room-${i}`);
    assert.equal((await log.verify()).valid, true);
    const found = await contents(log);
    const operations = found.map((entry) => entry[1]);
    assert.deepEqual(operations, ['r0', 'same', 'r1', 'r2']);
  }
});

// The commit of a full group writes at most 64 files at once, the files
// of every list before the first head
test('a commit of 256 lists keeps 64 writes open at most', async (t) => {
  const files = createMemoryFiles();
  const { write } = files;
  const open = { now: 0, most: 0 };
  const events = [];
  files.write = async (folder, name, ...rest) => {
    const isEntries = folder.startsWith('entries/');
    open.now++;
    open.most = Math.max(open.most, open.now);
    if (isEntries) events.push(name === 'head.json' ? 'head' : 'file');
    await new Promise((resolve) => {
      setImmediate(resolve);
    });
    try {
      return await write(folder, name, ...rest);
    } finally {
      open.now--;
    }
  };
  const storage = await openStorage(files);
  t.after(() => storage.close());
  const first = storage.entryLog('Message', 'first').append(item('alone'));
  const calls = [];
  for (let i = 0; i < 256; i++) {
    const log = storage.entryLog('Message', `room-${i}`);
    const batch = Array.from({ length: 20 }, (_, j) => item(`op-${j}`));
    calls.push(log.append(batch));
  }
  await first;
  open.most = 0;
  events.length = 0;
  const results = await Promise.all(calls);
  for (const result of results) assert.equal(result.head.seq, 20);
  assert.equal(open.most, 64);
  assert.equal(events.filter((event) => event === 'head').length, 512);
  // An empty head for each new list that fills a block, a bucket and a
  // block for each list, then the heads
  assert.equal(events.indexOf('file'), 256);
  assert.equal(events.lastIndexOf('file'), 767);
  assert.equal(events.indexOf('head', 256), 768);
});

test('a crash at each write of a shared commit of three lists', async () => {
  const initial = await crashable();
  const seeding = await open({ files: initial.files, schema });
  for (const scope of ['a', 'b', 'c']) {
    await fill(seeding.entryLog('Message', scope), 0, 30 + scope.length);
  }
  await seeding.close();
  const seed = initial.disk;
  const run = async (files) => {
    const storage = await open({ files, schema });
    const calls = [];
    for (let i = 0; i < 3; i++) {
      for (const scope of ['a', 'b', 'c']) {
        const log = storage.entryLog('Message', scope);
        const batch = Array.from({ length: 12 }, (_, j) =>
          item(`${scope}-${i}-${j}`),
        );
        calls.push(log.append(batch));
      }
    }
    return { storage, settled: await Promise.allSettled(calls) };
  };
  const reference = await crashable(seed);
  reference.crashAfter();
  const done = await run(reference.files);
  await done.storage.close();
  const steps = reference.changes.length;
  assert.ok(steps > 10);
  for (let count = 0; count < steps; count++) {
    const cut = await crashable(seed);
    cut.crashAfter(count);
    const { storage, settled } = await run(cut.files);
    await storage.close().catch(() => {});
    const reopened = await open({
      files: (await crashable(cut.disk)).files,
      schema,
    });
    try {
      for (let k = 0; k < settled.length; k++) {
        const scope = ['a', 'b', 'c'][k % 3];
        const i = Math.floor(k / 3);
        const log = reopened.entryLog('Message', scope);
        const firstOp = await log.find(`${scope}-${i}-0`);
        const lastOp = await log.find(`${scope}-${i}-11`);
        const context = `cut ${count}, call ${k}`;
        assert.equal(firstOp === null, lastOp === null, context);
        if (settled[k].status === 'fulfilled') {
          assert.equal(firstOp.seq, settled[k].value.entries[0].seq, context);
        } else {
          assert.equal(settled[k].reason, crashed, context);
        }
      }
      for (const scope of ['a', 'b', 'c']) {
        const log = reopened.entryLog('Message', scope);
        assert.equal((await log.verify()).valid, true, `cut ${count}`);
      }
    } finally {
      await reopened.close();
    }
  }
});

// Files whose writes fail under the folders in `failing`
const faultyFiles = async (seed) => {
  const crash = await crashable(seed);
  const failing = new Set();
  const write = async (folder, name, text, options) => {
    for (const prefix of failing) {
      if (folder.startsWith(prefix)) throw new Error(`No space: ${name}`);
    }
    return crash.files.write(folder, name, text, options);
  };
  return { files: { ...crash.files, write }, disk: crash.disk, failing };
};

const SCOPES = ['a', 'b', 'c'];

// Each list fails in its own way before any write: a damaged head, a
// copy in its place and a damaged block the append has to read
const breakBefore = async (disk, scope) => {
  const folder = await listFolder(null, 'Message', scope);
  if (scope === 'a') disk.set(`${folder}/head.json`, '{"broken":');
  if (scope === 'b') {
    const head = JSON.parse(disk.get(`${folder}/head.json`));
    disk.set(`${folder}/head.json`, JSON.stringify({ ...head, copy: true }));
  }
  if (scope === 'c') disk.set(`${folder}/0.json`, '[]');
};

const CODES = { a: 'ECORRUPT', b: 'EINVALID', c: 'ECORRUPT' };

test('every subset of failing lists fails only its callers', async () => {
  const initial = await crashable();
  const seeding = await open({ files: initial.files, schema });
  for (const scope of SCOPES) {
    await fill(seeding.entryLog('Message', scope), 0, 40);
  }
  await seeding.close();
  for (const phase of ['read', 'write']) {
    for (let mask = 0; mask < 8; mask++) {
      const seed = new Map(initial.disk);
      const broken = SCOPES.filter((_, i) => mask & (1 << i));
      if (phase === 'read') {
        for (const scope of broken) await breakBefore(seed, scope);
      }
      const faulty = await faultyFiles(seed);
      if (phase === 'write') {
        for (const scope of broken) {
          faulty.failing.add(await listFolder(null, 'Message', scope));
        }
      }
      const storage = await open({ files: faulty.files, schema });
      const before = new Map();
      for (const scope of SCOPES) {
        if (broken.includes(scope) && phase === 'read') continue;
        before.set(scope, await contents(storage.entryLog('Message', scope)));
      }
      const calls = [];
      for (let i = 0; i < 2; i++) {
        for (const scope of SCOPES) {
          const log = storage.entryLog('Message', scope);
          calls.push(log.append([item(`new-${i}`), item('op-0')]));
        }
      }
      const settled = await Promise.allSettled(calls);
      const context = `${phase} ${broken.join('')}`;
      for (let k = 0; k < settled.length; k++) {
        const scope = SCOPES[k % 3];
        const isBroken = broken.includes(scope);
        assert.equal(settled[k].status, isBroken ? 'rejected' : 'fulfilled');
        if (!isBroken) {
          const { entries } = settled[k].value;
          assert.deepEqual(
            entries.map((entry) => entry.seq),
            [41 + Math.floor(k / 3), 1],
            context,
          );
        } else if (phase === 'read') {
          assert.equal(settled[k].reason.code, CODES[scope], context);
        } else {
          assert.match(settled[k].reason.message, /No space/, context);
        }
      }
      faulty.failing.clear();
      for (const scope of SCOPES) {
        if (!broken.includes(scope) || phase === 'read') continue;
        // The failed list is as it was, and appends again
        const log = storage.entryLog('Message', scope);
        assert.deepEqual(await contents(log), before.get(scope), context);
        const again = await log.append(item('new-0'));
        assert.equal(again.entries[0].seq, 41, context);
        assert.equal((await log.verify()).valid, true, context);
      }
      await storage.close();
    }
  }
});

// Every head of a new period needs the floor: none lands without it
test('a lost period floor fails the lists of the new period', async () => {
  const clock = { time: T0 };
  const crash = await crashable();
  const failing = { floor: false };
  const write = async (folder, name, text, options) => {
    if (failing.floor && name === 'period.json') throw new Error('No space');
    return crash.files.write(folder, name, text, options);
  };
  const files = { ...crash.files, write };
  const storage = await open({ files, schema, now: () => clock.time });
  const old = storage.entryLog('Message', 'old');
  await old.append(item('first'));
  clock.time = T0 + FIVE;
  failing.floor = true;
  const settled = await Promise.allSettled([
    storage.entryLog('Message', 'x').append(item('one')),
    storage.entryLog('Message', 'y').append(item('one')),
    storage.entryLog('Message', 'z').append(item('one')),
  ]);
  for (const outcome of settled) assert.equal(outcome.status, 'rejected');
  assert.equal((await storage.entryLog('Message', 'y').head()).seq, 0);
  await assert.rejects(old.append(item('second')), { message: 'No space' });
  failing.floor = false;
  const later = await storage.entryLog('Message', 'y').append(item('one'));
  assert.equal(later.entries[0].period, T0 + FIVE);
  await storage.close();
});

// A list fails as a whole: its calls share one commit
test('a refused period fails only the lists with new entries', async () => {
  const clock = { time: T0 };
  const files = createMemoryFiles();
  const storage = await open({ files, schema, now: () => clock.time });
  const old = storage.entryLog('Message', 'old');
  const other = storage.entryLog('Message', 'other');
  await old.append(item('first'));
  await other.append(item('first'));
  clock.time = Number.NaN;
  const settled = await Promise.allSettled([
    old.append(item('first')),
    storage.entryLog('Message', 'new').append(item('one')),
    other.append(item('first')),
    other.append(item('second')),
  ]);
  assert.equal(settled[0].value.appended, 0);
  for (let i = 1; i < 4; i++) assert.ok(settled[i].reason instanceof TypeError);
  clock.time = T0 + FIVE;
  const later = await other.append(item('second'));
  assert.equal(later.entries[0].seq, 2);
  await storage.close();
});

test('an abort takes a call out of a shared group', async (t) => {
  const storage = await open({ files: createMemoryFiles(), schema });
  t.after(() => storage.close());
  const first = storage.entryLog('Message', 'x').append(item('first'));
  const controller = new AbortController();
  const options = { signal: controller.signal };
  const left = storage.entryLog('Message', 'y').append(item('gone'), options);
  const kept = storage.entryLog('Message', 'z').append(item('kept'));
  const rejected = assert.rejects(left, { message: 'gone' });
  controller.abort(new Error('gone'));
  await rejected;
  await first;
  assert.equal((await kept).head.seq, 1);
  assert.equal((await storage.entryLog('Message', 'y').head()).seq, 0);
});

test('a locked key store holds only the encrypted list', async (t) => {
  const unlockKey = await createUnlockKey();
  const both = {
    entities: {
      Message: { strategy: 'log' },
      Secret: { strategy: 'log', encrypt: 'data' },
    },
  };
  const storage = await open({
    files: createMemoryFiles(),
    schema: both,
    unlockKey,
  });
  t.after(() => storage.close());
  await storage.keys.loadOrCreate('data', 'data');
  const secret = storage.entryLog('Secret', 'vault');
  await secret.append(item('s0'));
  await storage.keys.lock();
  const held = [];
  const settled = [];
  const record = (index) => (value) => {
    settled[index] = value;
  };
  held.push(secret.append(item('s1')));
  const plain = [];
  for (let i = 0; i < 5; i++) {
    plain.push(storage.entryLog('Message', `p${i}`).append(item('m')));
  }
  held.push(secret.append(item('s2')));
  const controller = new AbortController();
  const options = { signal: controller.signal };
  const aborted = secret.append(item('s-aborted'), options);
  held.push(secret.append([item('s3'), item('s1')]));
  for (let i = 0; i < held.length; i++) held[i].then(record(i));
  for (const result of await Promise.all(plain)) {
    assert.equal(result.head.seq, 1);
  }
  const more = await storage.entryLog('Message', 'p0').append(item('n'));
  assert.equal(more.head.seq, 2);
  await delay(20);
  assert.deepEqual(settled, []);
  const gone = assert.rejects(aborted, { message: 'stop' });
  controller.abort(new Error('stop'));
  await gone;
  await storage.keys.unlock(unlockKey);
  const results = await Promise.all(held);
  assert.deepEqual(
    results.map((result) => result.entries.map((entry) => entry.seq)),
    [[2], [3], [4, 2]],
  );
  assert.equal(await secret.find('s-aborted'), null);
  assert.equal((await secret.verify()).valid, true);
});

test('appends to many lists go on while periods close and erase', async () => {
  const keys = await generateKeys('sign');
  const clock = { time: T0 };
  const crash = await crashable();
  const storage = await open({
    files: crash.files,
    schema,
    signer: { keyId: 'node', ...keys },
    now: () => clock.time,
    elapsed: () => clock.time,
    periods: { node: 'node-1' },
  });
  const errors = [];
  storage.on('error', (error) => errors.push(error));
  await storage.periods.advance();
  for (let i = 0; i < 40; i++) {
    await fill(storage.entryLog('Message', `list-${i}`), 0, 5);
  }
  clock.time = T0 + FIVE;
  const closing = storage.periods.advance();
  const erasing = storage.entryLog('Message', 'list-3').erase(2, { mark: 5 });
  const calls = [];
  for (let i = 0; i < 40; i++) {
    const log = storage.entryLog('Message', `list-${i}`);
    calls.push(log.append([item('during'), item('op-1')]));
    calls.push(storage.entryLog('Message', `new-${i}`).append(item('n')));
  }
  const results = await Promise.all(calls);
  for (let i = 0; i < 40; i++) {
    const { entries } = results[2 * i];
    assert.deepEqual(
      entries.map((entry) => entry.seq),
      [6, 2],
    );
    assert.equal(entries[0].period, T0 + FIVE);
  }
  const records = await closing;
  assert.equal(records.length, 1);
  assert.equal(records[0].count, 40);
  assert.ok(['erased', 'marked'].includes(await erasing));
  clock.time = T0 + 2 * FIVE;
  const next = await storage.periods.advance();
  assert.equal(next[0].count, 80);
  const check = await storage.periods.verify();
  assert.deepEqual(check.problems, []);
  for (let i = 0; i < 40; i += 9) {
    const log = storage.entryLog('Message', `list-${i}`);
    assert.equal((await log.verify()).valid, true);
  }
  assert.deepEqual(errors, []);
  await storage.close();
});
