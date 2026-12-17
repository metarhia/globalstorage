'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { open, createMemoryFiles, Permissions, entryPath } = require('..');
const { crashed, crashable } = require('./utils/crash.js');
const { fill, listFolder } = require('./utils/entries.js');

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

// The node method of the README: a page with the skip paths that link it
// to the head and to the head the device knows
const serve = async (log, options = {}) => {
  const { known = 0, ...range } = options;
  const found = await log.read(range);
  const { seq, hash } = found.head;
  const entries = found.entries.slice();
  const top = found.entries.at(-1)?.seq ?? 0;
  for (const to of [top, known]) {
    if (to < 1 || to >= seq) continue;
    const path = await log.verify({ from: seq, hash, to });
    for (const entry of path.entries) entries.push(entry);
  }
  return { entries, head: found.head };
};

const shape = (entry) => [
  entry.seq,
  entry.operation,
  entry.content,
  entry.erased,
];

// Everything the copy holds, by windows of `read`
const held = async (copy) => {
  const found = [];
  const { seq } = await copy.head();
  for (let after = 0; after < seq; after += 1024) {
    const page = await copy.read({ after, limit: 1024 });
    for (const entry of page.entries) found.push(shape(entry));
  }
  return found;
};

const source = async (t, count, options = {}) => {
  const storage = await openMemory(t, options);
  if (options.schema === secret) {
    await storage.keys.loadOrCreate('data', 'data');
  }
  const log = storage.entryLog('Message', 'room');
  if (count > 0) await fill(log, 0, count);
  return log;
};

test('a device loads the newest page, catches up, fills holes', async (t) => {
  const log = await source(t, 300);
  const device = await openMemory(t);
  const copy = device.entryCopy('Message', 'room');
  const empty = await copy.read();
  assert.deepEqual(empty.entries, []);
  assert.deepEqual(empty.missing, []);
  assert.equal(empty.head.seq, 0);
  const newest = await copy.store(await serve(log, { limit: 50 }));
  assert.equal(newest.added, 50);
  assert.equal(newest.head.seq, 300);
  const shown = await copy.read({ limit: 60 });
  assert.equal(shown.entries.length, 50);
  assert.deepEqual(shown.missing, [{ first: 241, last: 250 }]);
  await fill(log, 300, 500);
  const known = (await copy.head()).seq;
  const behind = await copy.store(await serve(log, { known, after: 900 }));
  assert.equal(behind.head.seq, 800);
  const joined = await copy.store(await serve(log, { known, after: 300 }));
  assert.ok(joined.added >= 50);
  assert.equal((await copy.head()).seq, 800);
  const before = await copy.store(
    await serve(log, { before: 251, limit: 100 }),
  );
  assert.ok(before.added >= 100);
  const after = await copy.store(await serve(log, { after: 100, limit: 50 }));
  assert.ok(after.added >= 50);
  const middle = await copy.read({ after: 100, limit: 200 });
  assert.deepEqual(middle.missing, []);
  const again = await copy.store(await serve(log, { after: 100, limit: 50 }));
  assert.deepEqual([again.added, again.erased], [0, 0]);
  for (const entry of middle.entries) {
    assert.deepEqual(entry.content, { text: `message ${entry.seq - 1}` });
  }
  assert.equal((await copy.find('op-150')).seq, 151);
  assert.equal(await copy.find('op-50'), null);
  assert.equal(await copy.find('never'), null);
  const at = (await log.read({ before: 201, limit: 1 })).entries[0];
  const part = await copy.verify({ from: 200, hash: at.hash, to: 101 });
  assert.equal(part.valid, true);
  await assert.rejects(copy.verify(), { code: 'ENOTFOUND' });
});

const headOf = (entry) => ({
  seq: entry.seq,
  hash: entry.hash,
  period: entry.period,
});

test('a copy refuses stale, rewritten, forged, unlinked pages', async (t) => {
  const log = await source(t, 120);
  const fork = await source(t, 100);
  await fill(fork, 100, 20, 'other');
  const device = await openMemory(t);
  const copy = device.entryCopy('Message', 'room');
  const page = await serve(log, { limit: 40 });
  await copy.store(page);
  const stale = await copy.store(await serve(log, { limit: 10 }));
  assert.equal(stale.added, 0);
  const old = await log.read({ before: 50, limit: 10 });
  const late = { entries: old.entries, head: headOf(old.entries.at(-1)) };
  await assert.rejects(copy.store(late), { code: 'ECONFLICT' });
  const rewritten = await serve(fork, { limit: 40 });
  await assert.rejects(copy.store(rewritten), { code: 'EREWRITTEN' });
  const lower = await serve(fork, { before: 81, limit: 30 });
  await assert.rejects(copy.store(lower), { code: 'EREWRITTEN' });
  const forkDevice = await openMemory(t);
  const forked = forkDevice.entryCopy('Message', 'room');
  await forked.store(await serve(fork, { limit: 30 }));
  await fill(log, 120, 30);
  const moved = await serve(log, { known: 120, limit: 10 });
  await assert.rejects(forked.store(moved), { code: 'EREWRITTEN' });
  const older = await serve(log, { known: 120, before: 95, limit: 10 });
  await assert.rejects(forked.store(older), { code: 'EREWRITTEN' });
  const tail = (await forked.read({ after: 90 })).entries.map(shape);
  assert.equal(tail[0][2].text, 'message 90');
  assert.equal(tail.at(-1)[2].text, 'other 119');
  const unlinked = await log.read({ limit: 10 });
  await assert.rejects(copy.store(unlinked), { code: 'EUNTRUSTED' });
  const known = 120;
  const joined = await serve(log, { known, limit: 10 });
  const content = joined.entries[3];
  const forged = {
    entries: joined.entries.with(3, { ...content, content: { text: 'x' } }),
    head: joined.head,
  };
  await assert.rejects(copy.store(forged), { code: 'EUNTRUSTED' });
  const hash = '0'.repeat(64);
  const unknown = { entries: joined.entries, head: { ...joined.head, hash } };
  await assert.rejects(copy.store(unknown), { code: 'EUNTRUSTED' });
  const twice = {
    entries: [...joined.entries, { ...joined.entries[0], period: 1 }],
    head: joined.head,
  };
  await assert.rejects(copy.store(twice), { code: 'EUNTRUSTED' });
  const past = { entries: joined.entries, head: page.head };
  await assert.rejects(copy.store(past), { code: 'EUNTRUSTED' });
  const before = await held(copy);
  assert.equal((await copy.head()).seq, 120);
  const stored = await copy.store(joined);
  assert.equal(stored.head.seq, 150);
  assert.ok(stored.added > 10);
  assert.equal((await held(copy)).length, before.length + stored.added);
});

test('erased entries erase a copy only with the option', async (t) => {
  const log = await source(t, 64);
  const device = await openMemory(t);
  const copy = device.entryCopy('Message', 'room');
  await copy.store(await serve(log, { after: 0, limit: 64 }));
  await log.erase(10, { mark: 64 });
  await log.erase(20, { mark: 64 });
  const page = await serve(log, { after: 0, limit: 64 });
  const kept = await copy.store(page);
  assert.deepEqual([kept.added, kept.erased], [0, 0]);
  const before = await copy.read({ before: 11, limit: 1 });
  assert.deepEqual(before.entries[0].content, { text: 'message 9' });
  const erased = await copy.store(page, { erasures: true });
  assert.deepEqual([erased.added, erased.erased], [0, 2]);
  const after = await copy.read({ before: 11, limit: 1 });
  assert.equal(after.entries[0].erased, true);
  assert.equal(after.entries[0].content, null);
  const restored = await copy.store(await serve(log, { after: 0, limit: 64 }));
  assert.equal(restored.erased, 0);
  const content = (await log.read({ after: 0, limit: 64 })).entries;
  const device2 = await openMemory(t);
  const other = device2.entryCopy('Message', 'room');
  const linked = await other.store({ entries: content, head: page.head });
  assert.equal(linked.added, 62);
  assert.deepEqual((await other.read({ after: 0, limit: 64 })).missing, [
    { first: 10, last: 10 },
    { first: 20, last: 20 },
  ]);
  assert.equal((await other.store(page, { erasures: true })).added, 2);
  assert.equal((await other.find('op-9')).erased, true);
  assert.equal(await copy.erase(30), true);
  assert.equal(await copy.erase(30), false);
  await assert.rejects(copy.erase(65), { code: 'ENOTFOUND' });
  await copy.drop({ first: 40, last: 40 });
  await assert.rejects(copy.erase(40), { code: 'ENOTFOUND' });
  assert.equal((await copy.verify()).valid, true);
});

const newestBefore = (found, before, limit) =>
  found
    .filter((entry) => entry[0] < before)
    .reverse()
    .slice(0, limit);

test('scan and drop cross holes and bitmap borders', async (t) => {
  const border = 4096 * 16;
  const count = border + 200;
  const log = await source(t, count);
  const device = await openMemory(t);
  const copy = device.entryCopy('Message', 'room');
  await copy.store(await serve(log, { limit: 100 }));
  await copy.store(await serve(log, { before: border + 5, limit: 10 }));
  await copy.store(await serve(log, { before: 21, limit: 20 }));
  const all = await held(copy);
  for (const before of [border + 3, border - 4, 30, 2, count + 1]) {
    for (const limit of [1, 6, 50]) {
      const scanned = await copy.scan({ before, limit });
      const expected = newestBefore(all, before, limit);
      assert.deepEqual(scanned.entries.map(shape), expected, `${before}`);
    }
  }
  const dropped = await copy.drop({ first: 10, last: border + 1 });
  const kept = all.filter((entry) => entry[0] < 10 || entry[0] > border + 1);
  assert.equal(dropped, all.length - kept.length);
  assert.deepEqual(await held(copy), kept);
  const rest = await copy.scan({ before: border + 3, limit: 20 });
  assert.deepEqual(rest.entries.map(shape), newestBefore(kept, border + 3, 20));
  assert.equal(rest.entries[1].seq, 9);
  const window = await copy.read({ before: border + 3, limit: 1024 });
  assert.deepEqual(window.missing.at(-1), {
    first: border - 1021,
    last: border + 1,
  });
  await assert.rejects(copy.drop({ first: 1, last: 0 }), TypeError);
  await assert.rejects(copy.drop({ first: 5, last: 4 }), RangeError);
  assert.equal(await copy.drop({ first: count + 1, last: count + 9 }), 0);
  const size = await copy.size();
  assert.ok(size.files > 0 && size.bytes > 0);
  assert.equal(await copy.remove(), true);
  assert.deepEqual(await copy.size(), { files: 0, bytes: 0 });
  assert.equal(await copy.remove(), false);
  assert.equal((await copy.head()).seq, 0);
  assert.equal((await copy.store(await serve(log, { limit: 5 }))).added, 5);
});

test('copies of encrypted lists seal entries with the local key', async (t) => {
  const log = await source(t, 40, { schema: secret });
  const disk = await crashable();
  const device = await open({ files: disk.files, schema: secret });
  await device.keys.loadOrCreate('data', 'data');
  const copy = device.entryCopy('Message', 'room');
  await copy.store(await serve(log, { after: 0, limit: 40 }));
  await device.close();
  const folder = await listFolder(null, 'Message', 'room');
  const block = disk.disk.get(`${folder}/1.json`);
  assert.equal(block.includes('message 20'), false);
  const reopened = await open({
    files: (await crashable(disk.disk)).files,
    schema: secret,
  });
  t.after(() => reopened.close());
  const again = reopened.entryCopy('Message', 'room');
  const page = await again.read({ before: 22, limit: 1 });
  assert.deepEqual(page.entries[0].content, { text: 'message 20' });
  assert.equal((await again.find('op-20')).seq, 21);
});

test('copies check grants and refuse a closed storage', async (t) => {
  const log = await source(t, 10);
  const device = await open({ files: createMemoryFiles(), schema });
  const copy = device.entryCopy('Message', 'room');
  const reader = Permissions.local([
    { entity: 'Message', scope: 'room', read: true },
  ]);
  const writer = Permissions.local([
    { entity: 'Message', scope: 'room', read: true, write: true },
  ]);
  const page = await serve(log);
  await assert.rejects(copy.store(page, { access: reader }), {
    code: 'EACCESS',
  });
  await copy.store(page, { access: writer });
  assert.equal((await copy.read({ access: reader })).entries.length, 10);
  assert.equal((await copy.scan({ access: reader })).entries.length, 10);
  await assert.rejects(copy.drop({ first: 1, last: 2 }, { access: writer }), {
    code: 'EACCESS',
  });
  await assert.rejects(copy.remove({ access: writer }), { code: 'EACCESS' });
  await assert.rejects(copy.erase(3, { access: writer }), { code: 'EACCESS' });
  await device.close();
  await assert.rejects(copy.read(), { code: 'ECLOSED' });
});

// The mock IndexedDB lacks what the IndexedDB index needs: the files
// keep their indexes on disk here
test('copies work on OPFS files', async (t) => {
  const { installMockOpfs } = require('./utils/mock-opfs.js');
  const browser = require('../lib/fsi-browser.js');
  const opfs = installMockOpfs();
  const log = await source(t, 100);
  const opened = await browser.openFiles(`entry-copies-${Date.now()}`);
  const device = await open({ files: { ...opened, indexedDB: false }, schema });
  t.after(async () => {
    await device.close();
    opfs.uninstall();
  });
  const copy = device.entryCopy('Message', 'room');
  await copy.store(await serve(log, { limit: 50 }));
  await copy.store(await serve(log, { before: 51, limit: 50 }));
  assert.equal((await held(copy)).length, 100);
  assert.equal((await copy.find('op-7')).seq, 8);
  assert.equal((await copy.verify()).valid, true);
  assert.equal(await copy.drop({ first: 1, last: 50 }), 50);
  assert.equal(await copy.remove(), true);
});

// A seeded generator, so a failing run repeats
const generator = (seed) => {
  let state = seed;
  return (limit) => {
    state = (state * 48271) % 2147483647;
    return Math.floor((state / 2147483647) * limit);
  };
};

// What the copy should hold after a store, as the documentation says
const expectStore = (model, page, erasures) => {
  const given = new Map();
  for (const entry of page.entries) {
    const known = given.get(entry.seq);
    if (known === undefined || entry.erased === erasures) {
      given.set(entry.seq, entry);
    }
  }
  let added = 0;
  let erased = 0;
  for (const entry of given.values()) {
    if (entry.erased && !erasures) continue;
    const stored = model.copy.get(entry.seq);
    if (stored === undefined) added++;
    else if (entry.erased && !stored[3]) erased++;
    else continue;
    model.copy.set(entry.seq, shape(entry));
  }
  model.head = Math.max(model.head, page.head.seq);
  return { added, erased };
};

const randomRange = (random, head) => {
  const limit = 1 + random(120);
  const kind = random(3);
  if (kind === 0) return { limit };
  if (kind === 1) return { before: 1 + random(head + 1), limit };
  return { after: random(head + 1), limit };
};

const compare = async (copy, model, random, step) => {
  const context = `step ${step}`;
  assert.equal((await copy.head()).seq, model.head, context);
  const range = randomRange(random, model.head);
  const page = await copy.read(range);
  const stored = [];
  for (const entry of page.entries) stored.push(entry.seq);
  for (const seq of stored) {
    const entry = page.entries[stored.indexOf(seq)];
    assert.deepEqual(shape(entry), model.copy.get(seq), context);
  }
  const before = 1 + random(model.head + 1);
  const limit = 1 + random(60);
  const scanned = await copy.scan({ before, limit });
  const expected = [];
  for (let seq = before - 1; seq > 0 && expected.length < limit; seq--) {
    if (model.copy.has(seq)) expected.push(model.copy.get(seq));
  }
  assert.deepEqual(scanned.entries.map(shape), expected, context);
  const seq = 1 + random(model.head + 5);
  const found = await copy.find(`op-${seq - 1}`);
  const entry = model.copy.get(seq) ?? null;
  assert.deepEqual(found && shape(found), entry, context);
};

test('a copy matches a model of pages, drops and erasures', async (t) => {
  const random = generator(20261217);
  const log = await source(t, 0);
  const device = await open({ files: createMemoryFiles(), schema });
  t.after(() => device.close());
  const copy = device.entryCopy('Message', 'room');
  const model = { copy: new Map(), head: 0, appended: 0 };
  for (let step = 0; step < 400; step++) {
    const action = random(100);
    if (action < 22 || model.appended < 2) {
      const count = 1 + random(random(4) === 0 ? 300 : 30);
      await fill(log, model.appended, count);
      model.appended += count;
    } else if (action < 30) {
      const seq = 1 + random(model.appended - 1);
      await log.erase(seq, { mark: model.appended });
    } else if (action < 70) {
      const range = randomRange(random, model.appended);
      const page = await serve(log, { known: model.head, ...range });
      const erasures = random(2) === 0;
      const expected = expectStore(model, page, erasures);
      const result = await copy.store(page, { erasures });
      const context = `store at step ${step}`;
      assert.deepEqual(
        [result.added, result.erased],
        [expected.added, expected.erased],
        context,
      );
    } else if (action < 82 && model.head > 0) {
      const first = 1 + random(model.head);
      const last = first + random(random(3) === 0 ? 2000 : 60);
      let gone = 0;
      for (const seq of [...model.copy.keys()]) {
        if (seq < first || seq > last) continue;
        model.copy.delete(seq);
        gone++;
      }
      assert.equal(await copy.drop({ first, last }), gone, `drop ${step}`);
    } else if (action < 90 && model.head > 0) {
      const seq = 1 + random(model.head);
      const stored = model.copy.get(seq);
      if (stored === undefined) {
        await assert.rejects(copy.erase(seq), { code: 'ENOTFOUND' });
      } else {
        assert.equal(await copy.erase(seq), !stored[3], `erase ${step}`);
        model.copy.set(seq, [seq, stored[1], null, true]);
      }
    } else if (action < 92) {
      const had = model.head > 0 || model.copy.size > 0;
      assert.equal(await copy.remove(), had, `remove ${step}`);
      model.copy.clear();
      model.head = 0;
    }
    await compare(copy, model, random, step);
    if (step % 50 === 49) {
      const all = [...model.copy.values()].sort((a, b) => a[0] - b[0]);
      assert.deepEqual(await held(copy), all, `step ${step}`);
      if (model.head > 0) {
        const path = entryPath(model.head, 1);
        const isWhole = path.every((seq) => model.copy.has(seq));
        if (isWhole) assert.equal((await copy.verify()).valid, true);
        else await assert.rejects(copy.verify(), { code: 'ENOTFOUND' });
      }
    }
  }
});

// Runs `operation` on a copy cut after each of its writes, and checks
// that the copy then reads whole and the operation repeated completes it
const checkCuts = async (seed, operation, check) => {
  const complete = await crashable(seed);
  const reference = await open({ files: complete.files, schema });
  complete.crashAfter();
  await operation(reference.entryCopy('Message', 'room'));
  const steps = complete.changes.slice();
  const expected = await held(reference.entryCopy('Message', 'room'));
  await reference.close();
  assert.ok(steps.length > 0);
  for (let count = 0; count < steps.length; count++) {
    const context = `crash after ${steps.slice(0, count).join(', ')}`;
    const run = await crashable(seed);
    const crashing = await open({ files: run.files, schema });
    run.crashAfter(count);
    const copy = crashing.entryCopy('Message', 'room');
    await assert.rejects(operation(copy), crashed, context);
    await crashing.close().catch(() => {});
    const { files } = await crashable(run.disk);
    const storage = await open({ files, schema });
    try {
      const reopened = storage.entryCopy('Message', 'room');
      const found = await held(reopened);
      for (const entry of found) {
        const op = await reopened.find(entry[1]);
        assert.deepEqual(op && shape(op), entry, context);
      }
      await check(reopened, found, context);
      await operation(reopened);
      assert.deepEqual(await held(reopened), expected, context);
    } finally {
      await storage.close();
    }
  }
  return steps;
};

const seededCopy = async (t, log, pages) => {
  const initial = await crashable();
  const storage = await open({ files: initial.files, schema });
  const copy = storage.entryCopy('Message', 'room');
  for (const page of pages) await copy.store(page, { erasures: true });
  await storage.close();
  return initial.disk;
};

test('a crash at every write of a store keeps one whole copy', async (t) => {
  const log = await source(t, 200);
  const first = await serve(log, { limit: 100 });
  await fill(log, 200, 300);
  await log.erase(150, { mark: 500 });
  const seed = await seededCopy(t, log, [first]);
  const page = await serve(log, { known: 200, after: 120, limit: 380 });
  const steps = await checkCuts(
    seed,
    (copy) => copy.store(page, { erasures: true }),
    async (copy, found, context) => {
      const { seq } = await copy.head();
      assert.ok(seq === 200 || seq === 500, context);
      assert.ok(
        found.some((entry) => entry[0] === 150),
        context,
      );
    },
  );
  const names = steps.map((step) => step.slice(step.lastIndexOf('/') + 1));
  assert.ok(names.includes('operations-3.json'), 'the store splits');
  assert.ok(names.includes('bitmap-0.json'));
});

test('a crash at every write of a drop leaves a hole or entries', async (t) => {
  const log = await source(t, 400);
  const pages = [await serve(log, { after: 0, limit: 400 })];
  const seed = await seededCopy(t, log, pages);
  await checkCuts(
    seed,
    (copy) => copy.drop({ first: 30, last: 370 }),
    async (copy, found, context) => {
      assert.equal((await copy.head()).seq, 400, context);
      const seqs = new Set(found.map((entry) => entry[0]));
      for (let seq = 1; seq < 30; seq++) assert.ok(seqs.has(seq), context);
    },
  );
});

test('a crash at every write of a remove leaves an empty copy', async (t) => {
  const log = await source(t, 300);
  const seed = await seededCopy(t, log, [await serve(log, { limit: 300 })]);
  const page = await serve(log, { limit: 20 });
  await checkCuts(
    seed,
    (copy) => copy.remove(),
    async (copy, found, context) => {
      const { seq } = await copy.head();
      assert.ok(seq === 0 || found.length === 300, context);
      if (seq === 0) assert.equal(await copy.find('op-150'), null, context);
    },
  );
  await checkCuts(
    seed,
    async (copy) => {
      await copy.remove();
      return copy.store(page);
    },
    async (copy, found, context) => {
      const { seq } = await copy.head();
      assert.ok(found.length === 300 || found.length <= 20, context);
      assert.ok(seq === 0 || seq === 300, context);
    },
  );
});

test('operations of two entries cannot be exchanged', async (t) => {
  const node = await openMemory(t);
  const device = await openMemory(t);
  const log = node.entryLog('Message', 'room');
  await log.append([
    { operation: 'op-1', content: { text: 'pay 1' } },
    { operation: 'op-2', content: { text: 'pay 2' } },
  ]);
  const honest = await log.read({ limit: 50 });
  const forged = structuredClone(honest);
  forged.entries[0].operation = 'op-2';
  forged.entries[1].operation = 'op-1';
  const copy = device.entryCopy('Message', 'room');
  await assert.rejects(copy.store(forged), { code: 'EUNTRUSTED' });
  assert.equal((await copy.store(honest)).added, 2);
  assert.deepEqual((await copy.find('op-1')).content, { text: 'pay 1' });
  // An erased entry keeps its operation and still verifies
  const marked = await log.erase(1, { mark: 2 });
  assert.ok(['erased', 'marked'].includes(marked));
  const path = await log.verify();
  assert.equal(path.valid, true);
});

test('a page dropped and stored again keeps the index size', async (t) => {
  const node = await openMemory(t);
  const files = createMemoryFiles();
  const device = await open({ files, schema });
  t.after(() => device.close());
  const log = node.entryLog('Message', 'room');
  await fill(log, 0, 1024);
  const page = await log.read({ limit: 1024 });
  const copy = device.entryCopy('Message', 'room');
  const folder = await listFolder(null, 'Message', 'room');
  const index = async () => {
    const names = await files.list(folder);
    const head = JSON.parse(await files.read(folder, 'head.json'));
    const buckets = names.filter((name) => name.startsWith('operations-'));
    return { buckets: buckets.length, indexed: head.indexed };
  };
  await copy.store(page, { erasures: true });
  const first = await index();
  assert.equal(first.indexed, 1024);
  for (let cycle = 0; cycle < 3; cycle++) {
    assert.equal(await copy.drop({ first: 1, last: 1024 }), 1024);
    assert.equal(await copy.find('op-7'), null);
    await copy.store(page, { erasures: true });
    assert.deepEqual(await index(), first);
  }
  assert.equal((await copy.find('op-7')).seq, 8);
  assert.equal((await copy.size()).files, (await files.list(folder)).length);
});

test('content over 512 KiB fails an append and a store', async (t) => {
  const node = await openMemory(t);
  const device = await openMemory(t);
  const log = node.entryLog('Message', 'room');
  const limit = 512 * 1024;
  // Canonical JSON of a string adds its quotes; two bytes a letter here
  const fits = 'я'.repeat(limit / 2 - 1);
  const over = 'я'.repeat(limit / 2);
  await assert.rejects(log.append({ operation: 'big', content: over }), {
    code: 'ELIMIT',
  });
  await log.append({ operation: 'fits', content: fits });
  assert.equal((await log.head()).seq, 1);
  const page = await log.read({ limit: 1 });
  const copy = device.entryCopy('Message', 'room');
  const large = structuredClone(page);
  large.entries[0].content = over;
  await assert.rejects(copy.store(large), { code: 'ELIMIT' });
  assert.equal((await copy.store(page)).added, 1);
});
