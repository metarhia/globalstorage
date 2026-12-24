'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { open, compoundId } = require('..');
const { crashed, crashable } = require('./utils/crash.js');
const { DiskIndex } = require('../lib/index-disk.js');
const { encodeKey, keyBounds } = require('../lib/indexes.js');

const Item = {
  fields: { kind: 'string', n: 'number', title: 'string' },
  indexes: ['kind', 'n', { fields: ['title'], text: true }],
};
const schema = { entities: { Item } };
const entity = 'Item';
const KINDS = ['a', 'ab', 'b', 'ba', 'c'];
const WORDS = ['alpha', 'beta', 'gamma', 'delta'];

const generator = (seed) => {
  let state = seed;
  return (limit) => {
    state = (state * 48271) % 2147483647;
    return Math.floor((state / 2147483647) * limit);
  };
};

// Memory files read as a disk root: the storage keeps a disk index there
const diskFiles = (files) => ({ ...files, root: 'disk' });

const openDisk = (files) => open({ files: diskFiles(files), schema });

// Page files of a disk index, by their paths
const pageFiles = (disk) =>
  [...disk.keys()].filter((name) => /^indexes\/[0-9a-f]{2}\//.test(name));

const pagePath = (id) =>
  `indexes/${(id % 256).toString(16).padStart(2, '0')}/${id}.json`;

const pageIdOf = (path) => Number(path.split('/')[2].slice(0, -5));

const dataOf = (random) => ({
  kind: KINDS[random(KINDS.length)],
  n: random(50),
  title: `${WORDS[random(4)]} ${WORDS[random(4)]}`,
});

const QUERIES = [
  { where: { kind: 'a' } },
  { where: { kind: { prefix: 'a' } }, scope: null },
  { where: { n: { gt: 10, lte: 30 } }, sort: 'n' },
  { sort: 'kind', scope: 'main', offset: 3, limit: 7 },
  { sort: 'n', limit: 5 },
  { text: 'gamma' },
  { text: 'alpha beta', scope: null },
  { where: { kind: 'a' }, scope: 'other' },
  { where: { kind: { prefix: 'a' } }, scope: 'main', sort: ['n', 'kind'] },
  { text: 'alpha beta', scope: 'other' },
];

// Every page of every query, as ids, totals and flags
const answers = async (storage) => {
  const found = [];
  for (const query of QUERIES) {
    let cursor = null;
    const pages = [];
    do {
      const asked = { entity, ...query, limit: query.limit ?? 9 };
      if (cursor) asked.cursor = cursor;
      const page = await storage.query(asked);
      const ids = page.items.map((item) => item.id);
      pages.push([ids, page.total ?? null, page.truncated]);
      cursor = query.offset === undefined ? page.cursor : null;
    } while (cursor);
    found.push(pages);
  }
  return found;
};

// The same random inserts, updates and deletes on both storages
const mutate = async (storages, random, ids, steps) => {
  for (let step = 0; step < steps; step++) {
    const action = random(10);
    if (action < 5 || ids.length < 3) {
      const scope = random(3) === 0 ? 'other' : 'main';
      const id = compoundId('item', scope, `n${ids.length}-${random(1e6)}`);
      const data = dataOf(random);
      for (const storage of storages) {
        await storage.insert(data, { entity, scope, id });
      }
      ids.push(id);
    } else if (action < 8) {
      const id = ids[random(ids.length)];
      const data = dataOf(random);
      for (const storage of storages) await storage.update(id, data);
    } else {
      const at = random(ids.length);
      const id = ids[at];
      for (const storage of storages) await storage.delete(id);
      ids.splice(at, 1);
    }
  }
};

test('a disk index answers as the memory one under changes', async (t) => {
  const random = generator(9001);
  const memory = await open({ memory: true, schema });
  let run = await crashable();
  let disk = await openDisk(run.files);
  t.after(() => Promise.all([memory.close(), disk.close()]));
  const ids = [];
  for (let round = 0; round < 12; round++) {
    await mutate([memory, disk], random, ids, 60);
    assert.deepEqual(await answers(disk), await answers(memory), `${round}`);
    if (round % 3 === 2) {
      const { generation } = disk;
      await disk.close();
      // A clean close reaches the journal, so the next open sweeps nothing
      const state = JSON.parse(run.disk.get('indexes/state.json'));
      assert.equal(state.generation, generation, `${round}`);
      assert.equal(state.pages, pageFiles(run.disk).length, `${round}`);
      run = await crashable(run.disk);
      disk = await openDisk(run.files);
      const usage = await disk.usage();
      assert.equal(usage.areas.indexes.medium, 'files');
    }
  }
});

test('a disk index catches up from the journal after a crash', async (t) => {
  const random = generator(77);
  const memory = await open({ memory: true, schema });
  const run = await crashable();
  const first = await openDisk(run.files);
  t.after(() => memory.close());
  const ids = [];
  await mutate([memory, first], random, ids, 120);
  await first.close();
  const second = await crashable(run.disk);
  const live = await openDisk(second.files);
  await mutate([memory, live], random, ids, 90);
  assert.deepEqual(await answers(live), await answers(memory));
  // The process stops: the files keep what was written, not the pages
  // waiting for a checkpoint
  const after = await crashable(second.disk);
  const reopened = await openDisk(after.files);
  t.after(() => Promise.all([live.close(), reopened.close()]));
  assert.deepEqual(await answers(reopened), await answers(memory));
  await mutate([memory, reopened], random, ids, 30);
  assert.deepEqual(await answers(reopened), await answers(memory));
});

const seededDisk = async (count) => {
  const random = generator(5);
  const memory = await open({ memory: true, schema });
  const run = await crashable();
  const disk = await openDisk(run.files);
  const ids = [];
  await mutate([memory, disk], random, ids, count);
  await answers(disk);
  await disk.close();
  return { seed: run.disk, memory, ids, random };
};

// Cuts `operation` after each of its writes and checks every answer
// after a reopen against the memory storage. A close may swallow the
// crash: the index is derived and repairs itself
const checkCuts = async (seed, memory, operation) => {
  const reference = await crashable(seed);
  const storage = await openDisk(reference.files);
  reference.crashAfter();
  await operation(storage);
  const steps = reference.changes.slice();
  await storage.close().catch(() => {});
  const expected = await answers(memory);
  for (let count = 0; count < steps.length; count++) {
    const context = `crash after ${steps.slice(0, count).join(', ')}`;
    const run = await crashable(seed);
    const crashing = await openDisk(run.files);
    run.crashAfter(count);
    const failure = await operation(crashing).then(
      () => null,
      (error) => error,
    );
    if (failure !== null && failure !== crashed) throw failure;
    await crashing.close().catch(() => {});
    const reopened = await openDisk((await crashable(run.disk)).files);
    try {
      assert.deepEqual(await answers(reopened), expected, context);
    } finally {
      await reopened.close();
    }
  }
  return steps;
};

test('a crash at each write of a checkpoint keeps the answers', async (t) => {
  const { seed, memory, ids, random } = await seededDisk(200);
  t.after(() => memory.close());
  const run = await crashable(seed);
  const storage = await openDisk(run.files);
  await mutate([memory, storage], random, ids, 40);
  // The process stops before the index saves these changes: the next
  // queries catch up from the journal, the close saves the pages
  const changed = new Map(run.disk);
  await storage.close();
  const steps = await checkCuts(changed, memory, async (disk) => {
    await answers(disk);
    await disk.close();
  });
  assert.ok(steps.some((step) => step === 'indexes/state.json'));
});

test('a crash at each write of a build keeps the answers', async (t) => {
  const { seed, memory } = await seededDisk(150);
  t.after(() => memory.close());
  const stale = new Map(seed);
  for (const name of stale.keys()) {
    if (name.startsWith('indexes/')) stale.delete(name);
  }
  const steps = await checkCuts(stale, memory, async (disk) => {
    await disk.query({ entity, where: { kind: 'a' } });
    await disk.close();
  });
  assert.ok(steps.some((step) => step.startsWith('indexes/')));
});

test('damaged index pages are rebuilt from the records', async (t) => {
  const { seed, memory } = await seededDisk(200);
  t.after(() => memory.close());
  const expected = await answers(memory);
  const pages = [...seed.keys()].filter(
    (name) => name.startsWith('indexes/') && !name.endsWith('state.json'),
  );
  assert.ok(pages.length > 3);
  const damages = [
    (text) => text.slice(0, text.length >> 1),
    (text) => text.replace(/"leaf":(true|false)/, '"leaf":7'),
    () =>
      '{"id":1,"leaf":true,"keys":[],"values":[],"children":[],"counts":[]}',
  ];
  for (let i = 0; i < damages.length; i++) {
    for (const page of [pages[0], pages.at(-1), pages[pages.length >> 1]]) {
      const damaged = new Map(seed);
      damaged.set(page, damages[i](seed.get(page)));
      const run = await crashable(damaged);
      const disk = await openDisk(run.files);
      try {
        assert.deepEqual(await answers(disk), expected, `${page} ${i}`);
      } finally {
        await disk.close();
      }
    }
  }
  const missing = new Map(seed);
  missing.delete(pages[1]);
  const disk = await openDisk((await crashable(missing)).files);
  t.after(() => disk.close());
  assert.deepEqual(await answers(disk), expected);
});

test('an index page that leads back to itself is rebuilt', async (t) => {
  const { seed, memory } = await seededDisk(200);
  t.after(() => memory.close());
  const expected = await answers(memory);
  const { root } = JSON.parse(seed.get('indexes/state.json'));
  const isRoot = (name) => name.endsWith(`/${root}.json`);
  const name = [...seed.keys()].find(isRoot);
  const page = JSON.parse(seed.get(name));
  assert.equal(page.leaf, false);
  const all = page.children.map(() => root);
  const last = page.children.with(-1, root);
  for (const children of [all, last]) {
    const damaged = new Map(seed);
    damaged.set(name, JSON.stringify({ ...page, children }));
    const disk = await openDisk((await crashable(damaged)).files);
    try {
      assert.deepEqual(await answers(disk), expected);
    } finally {
      await disk.close();
    }
  }
});

// Small limits: a few rows in memory, runs of a few chunks merged three at
// a time, so a build of some hundreds of rows sorts in files
const TINY = { buildRows: 40, runChunk: 9, fanIn: 3 };
const DEFINITIONS = [
  { name: 'kind', ordered: true },
  { name: 'n', ordered: true },
  { name: 'words', ordered: false },
];

// Records as an index build reads them, with repeated keys in a record
const recordsOf = (random, count) => {
  const records = [];
  for (let i = 0; i < count; i++) {
    const scope = random(4) === 0 ? 'other' : 'main';
    const id = compoundId('item', scope, `r${i}-${random(1e6)}`);
    const words = [];
    const length = 1 + random(3);
    for (let j = 0; j < length; j++) words.push(encodeKey([WORDS[random(4)]]));
    const keys = new Map([
      ['kind', [encodeKey([KINDS[random(KINDS.length)]])]],
      ['n', [encodeKey([random(40)])]],
      ['words', words],
    ]);
    records.push([id, keys, scope]);
  }
  return records;
};

const streamOf = async function* (records) {
  for (const record of records) yield record;
};

const readState = async (files) =>
  JSON.parse(await files.read('indexes', 'state.json'));

const readPage = async (files, id) => {
  const folder = `indexes/${(id % 256).toString(16).padStart(2, '0')}`;
  return JSON.parse(await files.read(folder, `${id}.json`));
};

// Every row in key order from the saved root, checking counts, separators
// and the depth of the leaves; and the ids of the pages
const savedRows = async (files) => {
  const { root } = await readState(files);
  const rows = [];
  const ids = [];
  const depths = new Set();
  const walk = async (id, depth) => {
    ids.push(id);
    const page = await readPage(files, id);
    if (page.leaf) {
      depths.add(depth);
      for (let i = 0; i < page.keys.length; i++) {
        rows.push([page.keys[i], page.values[i]]);
      }
      return page.keys.length;
    }
    let total = 0;
    for (let i = 0; i < page.children.length; i++) {
      const before = rows.length;
      const count = await walk(page.children[i], depth + 1);
      assert.equal(count, page.counts[i]);
      if (i > 0) {
        const separator = JSON.stringify(page.keys[i - 1]);
        assert.ok(JSON.stringify(rows[before - 1][0]) < separator);
        assert.ok(JSON.stringify(rows[before][0]) >= separator);
      }
      total += count;
    }
    return total;
  };
  if (root !== 0) await walk(root, 0);
  assert.ok(depths.size <= 1);
  return { rows, ids };
};

const runFiles = (disk) =>
  [...disk.keys()].filter((name) => name.startsWith('indexes/runs/'));

const appliedIndex = async (records) => {
  const run = await crashable();
  const index = new DiskIndex(DEFINITIONS, run.files);
  await index.open();
  await index.build(streamOf([]), 0);
  for (let i = 0; i < records.length; i++) {
    const record = records[i];
    await index.apply(record[0], record[1], i + 1, record[2]);
  }
  await index.close();
  return run;
};

const builtIndex = async (records, seed) => {
  const run = await crashable(seed);
  const index = new DiskIndex(DEFINITIONS, run.files, TINY);
  await index.open();
  await index.build(streamOf(records), records.length);
  return { run, index };
};

test('a build from sorted runs gives the rows of inserts', async () => {
  for (const [seed, count] of [
    [1, 0],
    [2, 1],
    [3, 9],
    [4, 120],
    [5, 400],
  ]) {
    const random = generator(seed);
    const records = recordsOf(random, count);
    const applied = await appliedIndex(records);
    const { run, index } = await builtIndex(records);
    const expected = await savedRows(applied.files);
    const built = await savedRows(run.files);
    assert.deepEqual(built.rows, expected.rows, `${count} records`);
    assert.equal((await readState(run.files)).pages, built.ids.length);
    const appliedState = await readState(applied.files);
    assert.equal(appliedState.pages, expected.ids.length);
    assert.deepEqual(runFiles(run.disk), []);
    assert.equal(pageFiles(run.disk).length, built.ids.length);
    if (count > 100) assert.ok(built.ids.length < expected.ids.length);
    // Both answer the same and change the same way afterwards
    const bounds = keyBounds([]);
    const page = { bounds, scope: null, offset: 7, limit: 30 };
    const other = new DiskIndex(DEFINITIONS, applied.files);
    await other.open();
    for (const name of ['kind', 'n']) {
      const asked = await index.lookup(name, page);
      assert.deepEqual(asked, await other.lookup(name, page));
    }
    const changes = recordsOf(generator(seed + 100), 30);
    for (let i = 0; i < records.length; i += 3) {
      changes.push([records[i][0], new Map(), records[i][2]]);
    }
    for (let i = 0; i < changes.length; i++) {
      const [id, keys, scope] = changes[i];
      await index.apply(id, keys, count + i + 1, scope);
      await other.apply(id, keys, count + i + 1, scope);
    }
    await Promise.all([index.close(), other.close()]);
    const left = await savedRows(run.files);
    assert.deepEqual(left.rows, (await savedRows(applied.files)).rows);
  }
});

test('a crash at each write of a build from runs is rebuilt', async () => {
  const records = recordsOf(generator(31), 35);
  const reference = await crashable();
  const complete = new DiskIndex(DEFINITIONS, reference.files, TINY);
  await complete.open();
  reference.crashAfter();
  await complete.build(streamOf(records), 70);
  const steps = reference.changes.length;
  assert.ok(steps > 100);
  assert.ok(reference.changes.some((name) => name.startsWith('indexes/runs')));
  const expected = (await savedRows(reference.files)).rows;
  // An index that was complete, so the build replaces saved pages
  const seed = new Map(reference.disk);
  for (let count = 0; count < steps; count++) {
    const run = await crashable(seed);
    const index = new DiskIndex(DEFINITIONS, run.files, TINY);
    await index.open();
    run.crashAfter(count);
    await assert.rejects(index.build(streamOf(records), 71), crashed);
    const after = await crashable(run.disk);
    const reopened = new DiskIndex(DEFINITIONS, after.files, TINY);
    await reopened.open();
    const context = `crash after ${count} writes`;
    // The index before the build, the built one or none
    if (reopened.generation === 70 || reopened.generation === 71) {
      assert.deepEqual((await savedRows(after.files)).rows, expected, context);
    } else {
      assert.equal(reopened.generation, -1, context);
      await reopened.build(streamOf(records), 71);
    }
    await reopened.close();
    const { rows, ids } = await savedRows(after.files);
    assert.deepEqual(rows, expected, context);
    assert.equal(pageFiles(after.disk).length, ids.length, context);
    assert.deepEqual(runFiles(after.disk), [], context);
  }
});

test('a journal shorter than the gap of checkpoints', async (t) => {
  const random = generator(404);
  const memory = await open({ memory: true, schema });
  const run = await crashable();
  const options = { files: diskFiles(run.files), schema, journalEntries: 16 };
  const live = await open(options);
  const ids = [];
  await mutate([memory, live], random, ids, 20);
  await answers(live);
  run.crashAfter();
  await mutate([memory, live], random, ids, 120);
  const saved = run.changes.filter((name) => name === 'indexes/state.json');
  assert.ok(saved.length >= 120 / 8);
  // The process stops: the next open catches up from 16 entries at most
  const builds = [];
  const { build } = DiskIndex.prototype;
  DiskIndex.prototype.build = function (...args) {
    builds.push(args[1]);
    return build.apply(this, args);
  };
  t.after(() => {
    DiskIndex.prototype.build = build;
  });
  const after = await crashable(run.disk);
  const reopened = await open({ ...options, files: diskFiles(after.files) });
  t.after(() => Promise.all([memory.close(), live.close(), reopened.close()]));
  assert.deepEqual(await answers(reopened), await answers(memory));
  assert.deepEqual(builds, []);
});

test('pages no state names go when the index opens behind', async (t) => {
  const { seed, memory, ids, random } = await seededDisk(200);
  t.after(() => memory.close());
  const state = JSON.parse(seed.get('indexes/state.json'));
  const pages = pageFiles(seed).sort();
  assert.equal(state.pages, pages.length);
  // Removals a power cut undid, of the last checkpoint and an older one,
  // and a page of a checkpoint whose state was lost
  assert.ok(state.obsolete.length > 0);
  const named = new Set([...pages.map(pageIdOf), ...state.obsolete]);
  let lost = 1;
  while (named.has(lost)) lost++;
  const leftovers = [state.obsolete[0], lost, state.next + 3].map(pagePath);
  const withLeftovers = (disk) => {
    const files = new Map(disk);
    for (const path of leftovers) files.set(path, seed.get(pages[0]));
    return files;
  };
  // After a clean end they stay and are never read
  const clean = await crashable(withLeftovers(seed));
  const quiet = await openDisk(clean.files);
  assert.deepEqual(await answers(quiet), await answers(memory));
  await quiet.close();
  const kept = pageFiles(clean.disk).sort();
  assert.deepEqual(kept, [...pages, ...leftovers].sort());
  // The process stops after more commits: the next open is behind
  const live = await crashable(withLeftovers(seed));
  const running = await openDisk(live.files);
  await mutate([memory, running], random, ids, 20);
  const saved = JSON.parse(live.disk.get('indexes/state.json'));
  assert.equal(saved.generation, state.generation);
  const after = await crashable(live.disk);
  const reopened = await openDisk(after.files);
  t.after(() => Promise.all([running.close(), reopened.close()]));
  assert.deepEqual(pageFiles(after.disk).sort(), pages);
  const expected = await answers(memory);
  assert.deepEqual(await answers(reopened), expected);
  // A damaged page found while looking for them means a rebuild
  const damaged = withLeftovers(live.disk);
  damaged.set(pages[1], '{');
  const broken = await crashable(damaged);
  const rebuilt = await openDisk(broken.files);
  t.after(() => rebuilt.close());
  assert.deepEqual(await answers(rebuilt), expected);
  const left = new Set(pageFiles(broken.disk));
  for (const path of [...leftovers, pages[1]]) {
    assert.equal(left.has(path), false, path);
  }
});

test('a scan page reads a bounded share of the rows', async () => {
  const records = recordsOf(generator(9), 3000);
  const { index } = await builtIndex(records);
  let pages = 0;
  const observe = (read) => {
    pages++;
    return read();
  };
  const scan = async (query) => {
    const ids = [];
    for await (const id of index.scanIds('kind', query, observe)) ids.push(id);
    return ids;
  };
  // Rows of other indexes and keys end a page as well as matches do
  assert.deepEqual(await scan({ eq: ['none'] }), []);
  assert.ok(pages >= 3, `${pages} pages`);
  const kind = encodeKey(['a']);
  const expected = records.filter(([, keys]) => keys.get('kind')[0] === kind);
  const found = await scan({ eq: ['a'] });
  assert.deepEqual(found.toSorted(), expected.map(([id]) => id).toSorted());
  await index.close();
});
