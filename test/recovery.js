'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { open, createMemoryFiles, createUuid } = require('..');
const { SYNC_STORAGE } = require('../lib/sync.js');
const { nodeFolder } = require('./utils/layout.js');
const { crashed, crashable } = require('./utils/crash.js');

test('a single new revision does not list the full history', async (t) => {
  const schema = {
    entities: { Note: { strategy: 'versioned', retention: 'full' } },
  };
  const files = createMemoryFiles();
  let scans = 0;
  const list = (folder) => {
    if (folder === nodeFolder('note')) scans++;
    return files.list(folder);
  };
  const db = await open({ files: { ...files, list }, schema });
  t.after(() => db.close());
  await db.insert({ n: 0 }, { entity: 'Note', id: 'note' });
  for (let n = 1; n <= 10; n++) await db.update('note', { n });
  assert.equal(scans, 0);
  assert.equal((await files.list(nodeFolder('note'))).length, 11);
});

// Counts reads of the record's revision files
const countingFiles = (id) => {
  const files = createMemoryFiles();
  const state = { reads: 0 };
  const read = (folder, name) => {
    const isNode = folder === nodeFolder(id) && /^[0-9a-f]{64}/.test(name);
    if (isNode) state.reads++;
    return files.read(folder, name);
  };
  return { files: { ...files, read }, state };
};

test('updates reuse the revisions checked by earlier ones', async (t) => {
  const schema = { entities: { Note: { strategy: 'versioned' } } };
  const readsOf = async (options) => {
    const { files, state } = countingFiles('note');
    const db = await open({ files, schema, ...options });
    t.after(() => db.close());
    const text = 'long '.repeat(200);
    await db.insert({ n: 0, text }, { entity: 'Note', id: 'note' });
    for (let n = 1; n <= 40; n++) await db.update('note', { n });
    assert.deepEqual(await db.get('note'), { n: 40, text });
    return state.reads;
  };
  const cached = await readsOf({});
  const uncached = await readsOf({ cacheEntries: 0 });
  // Each update reads the head before it, and probes its own new file
  assert.ok(cached <= 40 * 3, `${cached} reads`);
  assert.ok(uncached > cached * 2, `${uncached} reads`);
});

test('a removed revision leaves the record cache', async (t) => {
  const schema = { entities: { Note: { strategy: 'versioned' } } };
  const db = await open({ memory: true, schema });
  t.after(() => db.close());
  const id = 'note';
  await db.insert({ n: 0 }, { entity: 'Note', id });
  const [first] = await db.heads(id);
  const { records } = db[SYNC_STORAGE];
  const meta = await records.meta(id);
  const node = await records.recentNode(id, first, meta);
  await db.update(id, { n: 1 });
  assert.equal(await records.recentNode(id, first, meta), node);
  assert.ok(Object.isFrozen(node));
  await records.removeNode(id, first);
  assert.equal(await records.recentNode(id, first, meta), null);
});

test('an update survives a crash after any write', async () => {
  const schema = { entities: { Note: { strategy: 'versioned' } } };
  const initial = await crashable();
  const source = await open({ files: initial.files, schema });
  const id = await source.insert({ n: 1 }, { entity: 'Note' });
  const prior = (await source.metadata(id)).revision;
  await source.close();
  const seed = initial.disk;
  const complete = await crashable(seed);
  const reference = await open({ files: complete.files, schema });
  complete.crashAfter();
  await reference.update(id, { n: 2 });
  const steps = complete.changes.slice();
  await reference.close();
  const publish = steps.findIndex((entry) => entry.startsWith('records/'));
  assert.ok(publish > 0);
  for (let count = 0; count <= steps.length; count++) {
    const run = await crashable(seed);
    const crashing = await open({ files: run.files, schema });
    run.crashAfter(count);
    await assert.rejects(crashing.update(id, { n: 2 }), crashed);
    await crashing.close().catch(() => {});
    const { files } = await crashable(run.disk);
    const db = await open({ files, schema });
    try {
      const committed = count > publish;
      const context = `crash after ${steps.slice(0, count).join(', ')}`;
      assert.deepEqual(await db.get(id), { n: committed ? 2 : 1 }, context);
      assert.equal((await db.validate()).valid, true, context);
      if (!committed) assert.equal((await db.metadata(id)).revision, prior);
      await db.update(id, { n: 2 });
      assert.deepEqual(await db.get(id), { n: 2 }, context);
    } finally {
      await db.close();
    }
  }
});

test('recovery rejects an inconsistent frontier', async () => {
  const initial = await crashable();
  const db = await open({ files: initial.files });
  await db.insert({ n: 1 });
  await db.close();
  const seed = new Map(initial.disk);
  const frontier = JSON.parse(seed.get('state/frontier.json'));
  frontier.id = createUuid();
  frontier.previous = 'a'.repeat(64);
  seed.set('state/frontier.json', JSON.stringify(frontier));
  const { files } = await crashable(seed);
  await assert.rejects(open({ files }), { code: 'ECORRUPT' });
});

test('the publication frontier always carries its eviction', async () => {
  const initial = await crashable();
  const db = await open({ files: initial.files });
  await db.insert({ n: 1 });
  await db.close();
  const seed = new Map(initial.disk);
  const frontier = JSON.parse(seed.get('state/frontier.json'));
  assert.equal(frontier.eviction, 0);
  delete frontier.eviction;
  seed.set('state/frontier.json', JSON.stringify(frontier));
  const { files } = await crashable(seed);
  await assert.rejects(open({ files }), { code: 'ECORRUPT' });
});

test('validation reports a damaged revision node, head or not', async () => {
  const damages = ['inner', 'swapped', 'head', 'missing head'];
  for (const damage of damages) {
    const files = createMemoryFiles();
    const schema = { entities: { Doc: { strategy: 'versioned' } } };
    const db = await open({ files, schema });
    try {
      const id = await db.insert({ n: 0 }, { entity: 'Doc' });
      for (let n = 1; n < 4; n++) await db.update(id, { n });
      assert.equal((await db.validate()).valid, true, damage);
      const { order, heads } = await db.describeHistory(id);
      const [head] = heads;
      const inner = order.find((hash) => !heads.includes(hash));
      const folder = nodeFolder(id);
      const headText = await files.read(folder, `${head}.json`);
      if (damage === 'inner') {
        await files.write(folder, `${inner}.json`, '{"node":');
      } else if (damage === 'swapped') {
        await files.write(folder, `${inner}.json`, headText);
      } else if (damage === 'head') {
        await files.write(folder, `${head}.json`, '{"node":');
      } else {
        await files.remove(folder, `${head}.json`);
      }
      const result = await db.validate();
      assert.equal(result.valid, false, damage);
      assert.ok(result.reason.includes(id), damage);
    } finally {
      await db.close();
    }
  }
});

test(
  'a node scan lets writers go on while it reads a record',
  { timeout: 10000 },
  async () => {
    const files = createMemoryFiles();
    const schema = { entities: { Doc: { strategy: 'versioned' } } };
    const db = await open({ files, schema });
    try {
      const id = await db.insert({ n: 0 }, { entity: 'Doc' });
      for (let n = 1; n < 4; n++) await db.update(id, { n });
      const other = await db.insert({ n: 0 }, { entity: 'Doc' });
      const folder = nodeFolder(id);
      const { read } = files;
      const entered = Promise.withResolvers();
      const gate = Promise.withResolvers();
      const { heads } = await db.describeHistory(id);
      let armed = true;
      files.read = async (at, name) => {
        const text = await read(at, name);
        const isInner = at === folder && !heads.includes(name.slice(0, -5));
        if (armed && isInner) {
          armed = false;
          entered.resolve();
          await gate.promise;
        }
        return text;
      };
      const validation = db.validate();
      await entered.promise;
      // The scan holds an inner node of `id`: a write of another record and
      // a write of `id` itself both complete before it goes on
      await db.update(other, { n: 1 });
      await db.update(id, { n: 4 });
      gate.resolve();
      assert.equal((await validation).valid, true);
    } finally {
      await db.close();
    }
  },
);
