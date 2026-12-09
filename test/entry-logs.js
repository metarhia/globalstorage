'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { open, createMemoryFiles, Permissions } = require('..');
const { skipOf, entryPath, verifyEntries } = require('..');
const { operationBucket } = require('../lib/entry-index.js');
const { EntryFiles, changeList } = require('../lib/entries.js');
const { crashed, crashable } = require('./utils/crash.js');
const { fill, listFolder, contents } = require('./utils/entries.js');

const schema = { entities: { Message: { strategy: 'log' } } };
const secret = { entities: { Message: { strategy: 'log', encrypt: 'data' } } };

const openMemory = async (t, options = {}) => {
  const storage = await open({
    files: createMemoryFiles(),
    schema,
    ...options,
  });
  t.after(() => storage.close());
  return storage;
};

const range = (first, last) =>
  Array.from({ length: last - first + 1 }, (_, i) => first + i);

const item = (operation, content = { text: operation }) => ({
  operation,
  content,
});

test('skip links are skew binary jumps, exact beyond 32 bits', () => {
  const expected = [0, 0, 1, 0, 3, 4, 3, 0, 7, 8, 7, 10, 11, 10, 7, 0, 15];
  assert.deepEqual(
    expected.map((_, n) => skipOf(n)),
    expected,
  );
  // Myers' rule: a node jumps as far as its parent's jump when the two
  // jumps before it have the same length
  const jumps = [0];
  for (let n = 1; n < 5000; n++) {
    const parent = n - 1;
    const up = jumps[parent];
    const isSame = parent - up === up - jumps[up];
    jumps.push(isSame ? jumps[up] : parent);
    assert.equal(skipOf(n), jumps[n], `skipOf(${n})`);
  }
  assert.equal(skipOf(2 ** 32 - 1), 0);
  assert.equal(skipOf(2 ** 32), 2 ** 32 - 1);
  assert.equal(skipOf(2 ** 53 - 1), 0);
  assert.equal(skipOf(2 ** 53 - 2), 2 ** 52 - 1);
});

test('a path between any two entries takes about 3 log2(n) steps', () => {
  const samples = [2, 3, 100, 4606, 2 ** 20 + 1, 2 ** 31 + 1, 2 ** 32 + 5];
  samples.push(2 ** 45 + 3, 2 ** 53 - 1, 9007199254740880);
  let seed = 7;
  const random = (limit) => {
    seed = (seed * 48271) % 2147483647;
    return Math.floor((seed / 2147483647) * limit);
  };
  for (let i = 0; i < 200; i++) samples.push(2 + random(2 ** 30));
  for (const from of samples) {
    const targets = [1, Math.max(1, Math.floor(from / 3)), from - 1];
    targets.push(1 + random(from - 1));
    for (const to of targets) {
      const path = entryPath(from, to);
      assert.equal(path[0], from);
      assert.equal(path.at(-1), to);
      for (let i = 1; i < path.length; i++) {
        const step = path[i - 1];
        const isLink = path[i] === step - 1 || path[i] === skipOf(step);
        assert.ok(isLink, `${from} to ${to} at ${step}`);
      }
      const bound = 3 * Math.log2(from) + 3;
      assert.ok(path.length <= bound, `${from} to ${to}: ${path.length}`);
    }
  }
  assert.deepEqual(entryPath(5, 5), [5]);
  assert.throws(() => entryPath(3, 4), RangeError);
  assert.throws(() => entryPath(3, 0), RangeError);
});

test('appends are atomic, ordered and idempotent by operation', async (t) => {
  const storage = await openMemory(t);
  const log = storage.entryLog('Message', 'room');
  const empty = await log.head();
  assert.equal(empty.seq, 0);
  assert.equal(empty.period, 0);
  const first = await log.append([item('a'), item('b'), item('a')]);
  assert.equal(first.appended, 2);
  assert.deepEqual(
    first.entries.map((entry) => entry.seq),
    [1, 2, 1],
  );
  const again = await log.append([item('c'), item('b', { other: true })]);
  assert.equal(again.appended, 1);
  assert.equal(again.entries[1].seq, 2);
  assert.deepEqual(again.entries[1].content, { text: 'b' });
  assert.equal(again.head.seq, 3);
  assert.equal((await log.find('b')).seq, 2);
  assert.equal(await log.find('missing'), null);
  await assert.rejects(log.append([]), RangeError);
  const many = Array.from({ length: 1025 }, (_, i) => item(`m${i}`));
  await assert.rejects(log.append(many), RangeError);
  await assert.rejects(log.append({ operation: '', content: 1 }), TypeError);
  await assert.rejects(log.append({ operation: 'x' }), TypeError);
  const content = { nested: [1, 2] };
  const appended = await log.append({ operation: 'copied', content });
  content.nested.push(3);
  assert.deepEqual(appended.entries[0].content, { nested: [1, 2] });
  assert.deepEqual((await log.find('copied')).content, { nested: [1, 2] });
});

test('pages cover the tail, block edges and both directions', async (t) => {
  const storage = await openMemory(t);
  const log = storage.entryLog('Message', 'room');
  await fill(log, 0, 50);
  const seqs = (page) => page.entries.map((entry) => entry.seq);
  const newest = await log.read({ limit: 20 });
  assert.deepEqual(seqs(newest), range(31, 50));
  assert.equal(newest.head.seq, 50);
  assert.deepEqual(
    seqs(await log.read({ before: 17, limit: 16 })),
    range(1, 16),
  );
  assert.deepEqual(
    seqs(await log.read({ before: 34, limit: 3 })),
    [31, 32, 33],
  );
  assert.deepEqual(seqs(await log.read({ after: 15, limit: 3 })), [16, 17, 18]);
  assert.deepEqual(
    seqs(await log.read({ after: 47, limit: 10 })),
    [48, 49, 50],
  );
  assert.deepEqual(seqs(await log.read({ after: 50 })), []);
  assert.deepEqual(seqs(await log.read({ before: 1 })), []);
  assert.deepEqual(seqs(await log.read({ before: 0 })), []);
  assert.deepEqual(
    seqs(await log.read({ after: 0, limit: 1024 })),
    range(1, 50),
  );
  await assert.rejects(log.read({ limit: 1025 }), RangeError);
  await assert.rejects(log.read({ limit: 0 }), RangeError);
  await assert.rejects(log.read({ before: 3, after: 1 }), TypeError);
  await assert.rejects(log.read({ before: -1 }), TypeError);
  const all = await log.read({ after: 0, limit: 50 });
  const check = await verifyEntries(all.entries, {
    hash: all.head.hash,
    entity: 'Message',
    scope: 'room',
  });
  assert.deepEqual(check, { valid: true, seq: 0, reason: '' });
});

test('verify walks the skip path and reports a damaged file', async (t) => {
  const files = createMemoryFiles();
  const storage = await open({ files, schema });
  t.after(() => storage.close());
  const log = storage.entryLog('Message', 'room');
  assert.deepEqual(await log.verify(), {
    valid: true,
    entries: [],
    seq: 0,
    reason: '',
  });
  await fill(log, 0, 200);
  const whole = await log.verify();
  assert.equal(whole.valid, true);
  assert.deepEqual(
    whole.entries.map((entry) => entry.seq),
    entryPath(200, 1),
  );
  const at = (await log.read({ before: 101, limit: 1 })).entries[0];
  const part = await log.verify({ from: 100, hash: at.hash, to: 7 });
  assert.equal(part.valid, true);
  const forged = await log.verify({ from: 100, hash: whole.entries[0].hash });
  assert.equal(forged.valid, false);
  assert.equal(forged.reason, 'Untrusted newest entry');
  await assert.rejects(log.verify({ from: 100 }), TypeError);
  await assert.rejects(log.verify({ from: 300, hash: at.hash }), {
    code: 'ENOTFOUND',
  });
  const folder = await listFolder(files, 'Message', 'room');
  const block = JSON.parse(await files.read(folder, '3.json'));
  const onPath = entryPath(200, 50).find((seq) => seq <= 64);
  const at3 = onPath - 49;
  block.entries[at3].digest = block.entries[at3 - 1].digest;
  await files.write(folder, '3.json', JSON.stringify(block));
  await assert.rejects(log.read({ before: onPath + 1, limit: 3 }), {
    code: 'ECORRUPT',
  });
  const damaged = await log.verify({ to: 50 });
  assert.equal(damaged.valid, false);
  assert.equal(damaged.seq, onPath);
  const links = await log.verify({ to: 50, links: true });
  assert.deepEqual(links, damaged);
  await files.write(folder, 'head.json', '{"broken":');
  await assert.rejects(log.head(), { code: 'ECORRUPT' });
});

test('a path of links carries no content or erasure state', async (t) => {
  const storage = await openMemory(t);
  const log = storage.entryLog('Message', 'room');
  await fill(log, 0, 35);
  await log.erase(1, { mark: 35 });
  const { seq: from, hash } = await log.head();
  const path = await log.verify({ from, hash, to: 1, links: true });
  assert.equal(path.valid, true);
  const whole = await log.verify();
  const fields = [
    'seq',
    'period',
    'prev',
    'skip',
    'digest',
    'hash',
    'operation',
  ];
  const link = (entry) => Object.fromEntries(fields.map((k) => [k, entry[k]]));
  assert.deepEqual(path.entries, whole.entries.map(link));
  const mixed = path.entries.with(1, whole.entries[1]);
  const options = { hash, entity: 'Message', scope: 'room' };
  assert.equal((await verifyEntries(mixed, options)).valid, true);
  const bad = { ...mixed[1], content: null };
  const check = await verifyEntries(mixed.with(1, bad), options);
  assert.equal(check.reason, 'Content digest mismatch');
  const foreign = await verifyEntries(mixed, { ...options, scope: 'other' });
  assert.equal(foreign.reason, 'Wrong list start');
  await assert.rejects(log.verify({ links: 1 }), TypeError);
});

test('a partial entry cannot pass for a link or an erasure', async (t) => {
  const storage = await openMemory(t);
  const log = storage.entryLog('Message', 'room');
  const { entries } = await log.append(item('one'));
  const [entry] = entries;
  const { content, salt, erased, ...link } = entry;
  for (const extra of [
    { erased: true },
    { content },
    { salt },
    { erased },
    { ...entry, erased: true },
    { body: null },
  ]) {
    const result = await verifyEntries([{ ...link, ...extra }]);
    assert.equal(result.valid, false);
  }
  assert.equal((await verifyEntries([link])).valid, true);
});

test('erasure keeps links, marks and the position', async (t) => {
  const storage = await openMemory(t);
  const log = storage.entryLog('Message', 'room');
  await fill(log, 0, 40);
  assert.equal(await log.erase(5, { mark: 40 }), 'erased');
  assert.equal(await log.erase(38, { mark: 40 }), 'erased');
  assert.equal(await log.erase(5, { mark: 39 }), 'erased');
  await assert.rejects(log.erase(41, { mark: 42 }), { code: 'ENOTFOUND' });
  await assert.rejects(log.erase(5, { mark: 5 }), RangeError);
  await assert.rejects(log.erase(5, { mark: 41 }), { code: 'ENOTFOUND' });
  await assert.rejects(log.erase(5), TypeError);
  const page = await log.read({ after: 0, limit: 40 });
  for (const entry of [page.entries[4], page.entries[37]]) {
    assert.equal(entry.erased, true);
    assert.equal(entry.salt, '');
    assert.equal(entry.content, null);
    assert.equal(entry.operation, `op-${entry.seq - 1}`);
  }
  assert.equal(page.entries[5].erased, false);
  const found = await log.find('op-4');
  assert.equal(found.erased, true);
  assert.equal((await log.verify()).valid, true);
  const repeated = await log.append(item('op-4'));
  assert.equal(repeated.appended, 0);
  assert.equal(repeated.entries[0].erased, true);
});

test('a log refuses records and a copy, and a copy an append', async (t) => {
  const storage = await openMemory(t, {
    schema: {
      entities: {
        Message: { strategy: 'log' },
        Note: { fields: { title: 'string' } },
      },
    },
  });
  assert.throws(() => storage.collection('Message'), { code: 'ESCHEMA' });
  assert.throws(() => storage.entryLog('Note'), { code: 'ESCHEMA' });
  assert.throws(() => storage.entryCopy('Note'), { code: 'ESCHEMA' });
  assert.throws(() => storage.entryLog('Message', 7), TypeError);
  const log = storage.entryLog('Message', 'own');
  await log.append(item('a'));
  const copy = storage.entryCopy('Message', 'own');
  const page = await log.read();
  await assert.rejects(copy.store(page), { code: 'EINVALID' });
  await assert.rejects(copy.read(), { code: 'EINVALID' });
  await assert.rejects(copy.remove(), { code: 'EINVALID' });
  const source = await openMemory(t);
  const remote = source.entryLog('Message', 'copied');
  await remote.append(item('r'));
  const copied = storage.entryCopy('Message', 'copied');
  await copied.store(await remote.read(), { erasures: true });
  const local = storage.entryLog('Message', 'copied');
  await assert.rejects(local.append(item('x')), { code: 'EINVALID' });
  await assert.rejects(local.read(), { code: 'EINVALID' });
});

test('grants select the log by entity and scope', async (t) => {
  const storage = await openMemory(t);
  const log = storage.entryLog('Message', 'room');
  const reader = Permissions.local([
    { entity: 'Message', scope: 'room', read: true },
  ]);
  const writer = Permissions.local([
    { entity: 'Message', scope: 'room', read: true, write: true },
  ]);
  const other = Permissions.local([
    { entity: 'Message', scope: 'other', read: true, write: true },
  ]);
  const byId = Permissions.local([
    { entity: 'Message', ids: ['room'], read: true, write: true },
  ]);
  await assert.rejects(log.append(item('a'), { access: reader }), {
    code: 'EACCESS',
  });
  await log.append(item('a'), { access: writer });
  assert.equal((await log.read({ access: reader })).entries.length, 1);
  await assert.rejects(log.read({ access: other }), { code: 'EACCESS' });
  await assert.rejects(log.append(item('b'), { access: byId }), {
    code: 'EACCESS',
  });
  await assert.rejects(log.erase(1, { mark: 1, access: writer }), RangeError);
  await log.append(item('b'), { access: writer });
  await assert.rejects(log.erase(1, { mark: 2, access: writer }), {
    code: 'EACCESS',
  });
});

test('a list refuses grant callbacks, asks a grant in the lock', async (t) => {
  const storage = await openMemory(t);
  const log = storage.entryLog('Message', 'room');
  await log.append(item('private'));
  const rules = [{ entity: 'Message', scope: 'room', read: true, write: true }];
  // A list has no record for a filter or a validation to look at
  const callbacks = { filter: () => false, validate: () => false };
  const filtered = Permissions.local(rules, callbacks);
  const refused = { code: 'EACCESS', message: /no grant with filter/ };
  await assert.rejects(log.read({ access: filtered }), refused);
  await assert.rejects(log.append(item('b'), { access: filtered }), refused);
  const copy = storage.entryCopy('Message', 'copied');
  await assert.rejects(copy.read({ access: filtered }), refused);
  const permissions = new Permissions();
  const client = { on() {}, off() {} };
  const use = () => permissions.use(permissions.grant(rules), { client });
  // Revoked while its validation runs, before the record lock
  const early = use();
  const head = await log.head();
  const validate = async () => permissions.revoke(early.token);
  await assert.rejects(
    log.append(item('c'), { access: early, head, validate }),
    {
      code: 'EACCESS',
    },
  );
  // Revoked while a shared append waits for the lock
  const queued = use();
  const writing = log.append(item('d'));
  const access = queued;
  const waiting = assert.rejects(log.append(item('e'), { access }), {
    code: 'EACCESS',
  });
  permissions.revoke(queued.token);
  await writing;
  await waiting;
  assert.equal((await log.head()).seq, 2);
});

test('a lost head with blocks is damage, not an empty list', async (t) => {
  const files = createMemoryFiles();
  const storage = await open({ files, schema });
  t.after(() => storage.close());
  const log = storage.entryLog('Message', 'room');
  await fill(log, 0, 20);
  const folder = await listFolder(files, 'Message', 'room');
  await files.remove(folder, 'head.json');
  const damaged = { code: 'ECORRUPT', message: /head is missing/ };
  await assert.rejects(log.head(), damaged);
  await assert.rejects(log.append(item('new')), damaged);
  await assert.rejects(log.read(), damaged);
  const block = await files.read(folder, '0.json');
  assert.equal(typeof block, 'string');
  // A list that never had a block is empty
  const fresh = storage.entryLog('Message', 'fresh');
  assert.equal((await fresh.head()).seq, 0);
});

test('encrypted entries are sealed at rest and checked on open', async (t) => {
  const initial = await crashable();
  const storage = await open({ files: initial.files, schema: secret });
  await storage.keys.loadOrCreate('data', 'data');
  const log = storage.entryLog('Message', 'vault');
  await fill(log, 0, 20, 'hidden text');
  await storage.close();
  const folder = await listFolder(null, 'Message', 'vault');
  const block = initial.disk.get(`${folder}/0.json`);
  const head = initial.disk.get(`${folder}/head.json`);
  assert.equal(block.includes('hidden text'), false);
  assert.equal(head.includes('hidden text'), false);
  const { files } = await crashable(initial.disk);
  const reopened = await open({ files, schema: secret });
  t.after(() => reopened.close());
  const again = reopened.entryLog('Message', 'vault');
  const page = await again.read({ after: 0, limit: 20 });
  assert.equal(page.entries[3].content.text, 'hidden text 3');
  const stored = JSON.parse(block);
  const frame = stored.entries[2].body.frame;
  const flipped = frame[10] === 'A' ? 'B' : 'A';
  stored.entries[2].body.frame = frame.slice(0, 10) + flipped + frame.slice(11);
  await files.write(folder, '0.json', JSON.stringify(stored));
  await assert.rejects(again.read({ after: 0, limit: 5 }), {
    code: 'ECORRUPT',
  });
  const from = 3;
  const { hash } = stored.entries[2];
  assert.equal((await again.verify({ from, hash })).valid, false);
  const path = await again.verify({ from, hash, links: true });
  assert.equal(path.valid, true);
  assert.equal('content' in path.entries[0], false);
});

test('periods never go back when the clock does', async (t) => {
  const times = [10 * 300000 + 5, 9 * 300000, 12 * 300000 + 1, 3];
  let call = 0;
  const now = () => times[Math.min(call++, times.length - 1)];
  const storage = await openMemory(t, { now });
  const log = storage.entryLog('Message', 'room');
  const periods = [];
  for (let i = 0; i < 4; i++) {
    const { entries } = await log.append(item(`p${i}`));
    periods.push(entries[0].period);
  }
  assert.deepEqual(periods, [3000000, 3000000, 3600000, 3600000]);
  const other = storage.entryLog('Message', 'later');
  const { entries } = await other.append(item('q'));
  assert.equal(entries[0].period, 3600000);
});

test('appends run beside record writes and finish before close', async () => {
  const storage = await open({
    files: createMemoryFiles(),
    schema: {
      entities: {
        Message: { strategy: 'log' },
        Note: { fields: { title: 'string' } },
      },
    },
  });
  const log = storage.entryLog('Message', 'room');
  const notes = storage.collection('Note');
  const tasks = [];
  for (let i = 0; i < 20; i++) {
    tasks.push(log.append(item(`a${i}`)));
    tasks.push(notes.insert({ title: `n${i}` }));
  }
  const pending = log.append(item('last'));
  await Promise.all(tasks);
  await storage.close();
  assert.equal((await pending).head.seq, 21);
  await assert.rejects(log.append(item('closed')), { code: 'ECLOSED' });
  assert.throws(() => storage.entryLog('Message', 'room'), {
    code: 'ECLOSED',
  });
});

const checkCuts = async (seed, operation, check) => {
  const complete = await crashable(seed);
  const reference = await open({ files: complete.files, schema });
  complete.crashAfter();
  await operation(reference);
  const steps = complete.changes.slice();
  const expected = await contents(reference.entryLog('Message', 'room'));
  await reference.close();
  assert.ok(steps.length > 0);
  for (let count = 0; count < steps.length; count++) {
    const context = `crash after ${steps.slice(0, count).join(', ')}`;
    const run = await crashable(seed);
    const crashing = await open({ files: run.files, schema });
    run.crashAfter(count);
    await assert.rejects(operation(crashing), crashed, context);
    await crashing.close().catch(() => {});
    const { files } = await crashable(run.disk);
    const storage = await open({ files, schema });
    try {
      await check(storage, context);
      await operation(storage);
      const log = storage.entryLog('Message', 'room');
      assert.deepEqual(await contents(log), expected, context);
      assert.equal((await log.verify()).valid, true, context);
    } finally {
      await storage.close();
    }
  }
  return steps;
};

const seeded = async (count) => {
  const initial = await crashable();
  const storage = await open({ files: initial.files, schema });
  await fill(storage.entryLog('Message', 'room'), 0, count);
  await storage.close();
  return initial.disk;
};

test('a crash at every write of an append keeps the list whole', async () => {
  const seed = await seeded(127);
  const batch = Array.from({ length: 40 }, (_, i) => item(`new-${i}`));
  const steps = await checkCuts(
    seed,
    (storage) => storage.entryLog('Message', 'room').append(batch),
    async (storage, context) => {
      const log = storage.entryLog('Message', 'room');
      const head = await log.head();
      assert.ok(head.seq === 127 || head.seq === 167, context);
      assert.equal((await log.verify()).valid, true, context);
      const found = await log.find('new-3');
      assert.equal(found === null, head.seq === 127, context);
      assert.equal((await log.find('op-100')).seq, 101, context);
    },
  );
  const names = steps.map((step) => step.slice(step.lastIndexOf('/') + 1));
  assert.ok(names.includes('operations-1.json'), 'the append splits');
  assert.equal(names.at(-1), 'head.json');
});

// Every cut of a first append leaves an empty list, never a damaged one,
// and the same append then stores what it stores without a crash
const cutFirst = async (start, append, read) => {
  const complete = await crashable();
  const reference = await start(complete.files);
  complete.crashAfter();
  await append(reference);
  const steps = complete.changes.slice();
  const expected = await read(reference);
  await reference.close();
  for (let count = 0; count < steps.length; count++) {
    const context = `crash after ${steps.slice(0, count).join(', ')}`;
    const run = await crashable();
    const crashing = await start(run.files);
    run.crashAfter(count);
    await assert.rejects(append(crashing), crashed, context);
    await crashing.close().catch(() => {});
    const { files } = await crashable(run.disk);
    const target = await start(files);
    try {
      assert.deepEqual(await read(target), [], context);
      await append(target);
      assert.deepEqual(await read(target), expected, context);
    } finally {
      await target.close();
    }
  }
  return steps.map((step) => step.slice(step.lastIndexOf('/') + 1));
};

const ledgers = {
  entities: { Payment: { strategy: 'log', ledger: true } },
};

test('a crash in a first append leaves an empty list', async () => {
  const room = (storage) => storage.entryLog('Message', 'room');
  const start = (files) => open({ files, schema });
  const read = (storage) => contents(room(storage));
  const batch = (size) =>
    Array.from({ length: size }, (_, i) => item(`first-${i}`));
  const steps = await cutFirst(
    start,
    (storage) => room(storage).append(batch(40)),
    read,
  );
  // The empty head goes before the blocks, the head after them
  assert.equal(steps[0], 'head.json');
  assert.ok(steps.indexOf('0.json') > 0 && steps.indexOf('1.json') > 0);
  assert.equal(steps.at(-1), 'head.json');
  // A ledger takes 16 entries at most, which fill a block
  const account = (storage) => storage.entryLog('Payment', 'account');
  const sealed = await cutFirst(
    (files) => open({ files, schema: ledgers }),
    async (storage) => {
      const log = account(storage);
      return log.append(batch(16), { head: await log.head() });
    },
    (storage) => contents(account(storage)),
  );
  assert.deepEqual(
    sealed.filter((name) => name === 'head.json'),
    ['head.json', 'head.json'],
  );
  // A change list gets one entry for each write, but its files keep any
  // first append the same way
  const list = changeList('room', 'node-1');
  const changes = await cutFirst(
    async (files) => ({
      entries: new EntryFiles(files, null, () => 3e12, null),
      close: async () => {},
    }),
    async ({ entries }) => {
      const part = { list, batches: [batch(40)] };
      const [outcome] = await entries.appendLists([part]);
      if (outcome.error !== null) throw outcome.error;
    },
    async ({ entries }) => {
      const page = await entries.read(list, { after: 0, limit: 64 });
      return page.entries.map(({ seq, operation }) => [seq, operation]);
    },
  );
  assert.equal(changes[0], 'head.json');
  // The usual first append fills no block and writes its head once
  const usual = await crashable();
  const storage = await start(usual.files);
  usual.crashAfter();
  await room(storage).append(batch(15));
  await storage.close();
  const heads = usual.changes.filter((step) => step.endsWith('/head.json'));
  assert.equal(heads.length, 1);
});

test('a crash at every write of an erasure keeps or erases', async () => {
  const seed = await seeded(40);
  for (const seq of [7, 35]) {
    await checkCuts(
      seed,
      (storage) => storage.entryLog('Message', 'room').erase(seq, { mark: 40 }),
      async (storage, context) => {
        const log = storage.entryLog('Message', 'room');
        const page = await log.read({ before: seq + 1, limit: 1 });
        const entry = page.entries[0];
        const text = `message ${seq - 1}`;
        const expected = entry.erased ? null : { text };
        assert.deepEqual(entry.content, expected, context);
        assert.equal((await log.verify()).valid, true, context);
      },
    );
  }
});

test('a missing or damaged index bucket is read from the list', async (t) => {
  const files = createMemoryFiles();
  const storage = await open({ files, schema });
  t.after(() => storage.close());
  const log = storage.entryLog('Message', 'room');
  await fill(log, 0, 300);
  const folder = await listFolder(files, 'Message', 'room');
  const names = (await files.list(folder)).filter((name) =>
    name.startsWith('operations-'),
  );
  assert.deepEqual(names.toSorted(), [
    'operations-0.json',
    'operations-1.json',
    'operations-2.json',
  ]);
  for (const name of names) await files.remove(folder, name);
  assert.equal((await log.find('op-250')).seq, 251);
  const repeated = await log.append([item('op-17'), item('fresh')]);
  assert.equal(repeated.appended, 1);
  assert.equal(repeated.entries[0].seq, 18);
  const rewritten = (await files.list(folder)).filter((name) =>
    name.startsWith('operations-'),
  );
  assert.ok(rewritten.length > 0);
  await files.write(folder, 'operations-1.json', '[1,');
  await files.write(folder, 'operations-2.json', '{"bucket":7}');
  for (let i = 0; i < 300; i += 7) {
    assert.equal((await log.find(`op-${i}`)).seq, i + 1, `op-${i}`);
  }
  const again = await log.append(
    Array.from({ length: 300 }, (_, i) => item(`op-${i}`)),
  );
  assert.equal(again.appended, 0);
  assert.equal((await log.head()).seq, 301);
});

// Memory files that count the writes of list heads
const headCounted = () => {
  const files = createMemoryFiles();
  const counts = { heads: 0 };
  const write = files.write;
  files.write = (folder, name, ...rest) => {
    if (name === 'head.json' && folder.startsWith('entries/')) counts.heads++;
    return write(folder, name, ...rest);
  };
  return { files, counts };
};

test('appends that wait together share one commit', async (t) => {
  const { files, counts } = headCounted();
  const storage = await open({ files, schema });
  t.after(() => storage.close());
  const log = storage.entryLog('Message', 'room');
  const other = storage.entryLog('Message', 'other');
  const calls = [];
  for (let i = 0; i < 40; i++) {
    calls.push(log.append(item(`c${i}`)));
    if (i % 10 === 0) calls.push(other.append(item(`o${i}`)));
  }
  calls.push(log.append([item('c3'), item('late')]));
  calls.push(log.append(item('late')));
  const results = await Promise.all(calls);
  const own = results.filter(
    (result) => result.entries[0].operation[0] !== 'o',
  );
  for (let i = 0; i < 40; i++) {
    const { entries, appended, head } = own[i];
    assert.deepEqual([entries[0].seq, appended, head.seq], [i + 1, 1, i + 1]);
    assert.equal(head.hash, entries[0].hash);
  }
  const mixed = own[40];
  assert.deepEqual(
    mixed.entries.map((entry) => entry.seq),
    [4, 41],
  );
  assert.deepEqual([mixed.appended, mixed.head.seq], [1, 41]);
  assert.deepEqual([own[41].appended, own[41].head.seq], [0, 41]);
  assert.equal(own[41].entries[0].seq, 41);
  assert.ok(counts.heads < 20, `${counts.heads} head writes`);
  assert.equal((await log.verify()).valid, true);
  assert.equal((await other.head()).seq, 4);
  const page = await log.read({ after: 0, limit: 41 });
  assert.deepEqual(
    page.entries.map((entry) => entry.operation),
    Array.from({ length: 40 }, (_, i) => `c${i}`).concat('late'),
  );
});

test('a call leaves its group when aborted before the commit', async (t) => {
  const storage = await openMemory(t);
  const log = storage.entryLog('Message', 'room');
  const first = log.append(item('first'));
  const controller = new AbortController();
  const waiting = [
    log.append(item('a')),
    log.append(item('b'), { signal: controller.signal }),
    log.append(item('c')),
  ];
  const left = assert.rejects(waiting[1], { message: 'gone' });
  controller.abort(new Error('gone'));
  const aborted = AbortSignal.abort(new Error('early'));
  await assert.rejects(log.append(item('d'), { signal: aborted }), {
    message: 'early',
  });
  await first;
  await left;
  const done = await Promise.all([waiting[0], waiting[2]]);
  assert.deepEqual(
    done.map((result) => result.head.seq),
    [2, 3],
  );
  assert.equal(await log.find('b'), null);
  assert.equal(await log.find('d'), null);
});

test('a crash in a shared commit loses only unanswered calls', async () => {
  const seed = await seeded(30);
  const reference = await crashable(seed);
  const storage = await open({ files: reference.files, schema });
  reference.crashAfter();
  const tasks = [];
  for (let i = 0; i < 12; i++) {
    const log = storage.entryLog('Message', 'room');
    tasks.push(log.append([item(`g${i}`), item(`h${i}`)]));
  }
  await Promise.all(tasks);
  await storage.close();
  const steps = reference.changes.length;
  for (let count = 0; count < steps; count++) {
    const run = await crashable(seed);
    const crashing = await open({ files: run.files, schema });
    run.crashAfter(count);
    const calls = [];
    for (let i = 0; i < 12; i++) {
      const log = crashing.entryLog('Message', 'room');
      calls.push(log.append([item(`g${i}`), item(`h${i}`)]));
    }
    const settled = await Promise.allSettled(calls);
    await crashing.close().catch(() => {});
    const reopened = await open({
      files: (await crashable(run.disk)).files,
      schema,
    });
    try {
      const log = reopened.entryLog('Message', 'room');
      for (let i = 0; i < 12; i++) {
        const isAnswered = settled[i].status === 'fulfilled';
        const found = await log.find(`g${i}`);
        const pair = await log.find(`h${i}`);
        if (isAnswered) {
          assert.equal(found.seq, settled[i].value.entries[0].seq);
        }
        assert.equal(found === null, pair === null, `call ${i}`);
        if (!isAnswered) assert.equal(settled[i].reason, crashed);
      }
      assert.equal((await log.verify()).valid, true);
    } finally {
      await reopened.close();
    }
  }
});

test('the index salt is the list own and stays on the storage', async (t) => {
  const first = await crashable();
  const second = await crashable();
  const a = await open({ files: first.files, schema });
  const b = await open({ files: second.files, schema });
  t.after(() => Promise.all([a.close(), b.close()]));
  const logs = [a.entryLog('Message', 'room'), b.entryLog('Message', 'room')];
  const shown = [];
  for (const log of logs) {
    await fill(log, 0, 300);
    shown.push(await log.append(item('op-3')));
    shown.push(await log.head());
    shown.push(await log.read({ after: 0, limit: 300 }));
    shown.push(await log.find('op-200'));
    shown.push(await log.verify());
  }
  const folder = await listFolder(null, 'Message', 'room');
  const salts = [first, second].map(
    (crash) => JSON.parse(crash.disk.get(`${folder}/head.json`)).salt,
  );
  assert.match(salts[0], /^[0-9a-f]{32}$/);
  assert.notEqual(salts[0], salts[1]);
  const buckets = [first, second].map((crash) =>
    crash.disk.get(`${folder}/operations-0.json`),
  );
  assert.notEqual(buckets[0], buckets[1]);
  const text = JSON.stringify(shown);
  for (const salt of salts) assert.equal(text.includes(salt), false);
  const source = a.entryLog('Message', 'copied');
  await fill(source, 0, 60);
  const copy = b.entryCopy('Message', 'copied');
  await copy.store(await source.read({ limit: 50 }));
  const copyFolder = await listFolder(null, 'Message', 'copied');
  const copySalt = JSON.parse(second.disk.get(`${copyFolder}/head.json`)).salt;
  assert.match(copySalt, /^[0-9a-f]{32}$/);
  assert.notEqual(copySalt, salts[1]);
  const read = JSON.stringify([await copy.read(), await copy.head()]);
  assert.equal(read.includes(copySalt), false);
});

test('ids chosen to fill one bucket spread under the list salt', async (t) => {
  const crash = await crashable();
  const storage = await open({ files: crash.files, schema });
  t.after(() => storage.close());
  const log = storage.entryLog('Message', 'room');
  const guessed = '0'.repeat(32);
  const chosen = [];
  for (let i = 0; chosen.length < 512; i++) {
    const operation = `crafted-${i}`;
    if (operationBucket(guessed, operation, 4) === 0) chosen.push(operation);
  }
  await log.append(chosen.map((operation) => item(operation)));
  const folder = await listFolder(null, 'Message', 'room');
  const sizes = [];
  for (let bucket = 0; bucket < 4; bucket++) {
    const name = `${folder}/operations-${bucket}.json`;
    sizes.push(JSON.parse(crash.disk.get(name)).operations.length);
  }
  assert.equal(
    sizes.reduce((sum, size) => sum + size, 0),
    512,
  );
  assert.ok(Math.max(...sizes) < 200, `${sizes}`);
  const repeated = await log.append(item(chosen[100]));
  assert.equal(repeated.appended, 0);
});
