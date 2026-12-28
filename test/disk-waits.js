'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { open, createMemoryFiles, Permissions } = require('..');
const { nodeFolder } = require('./utils/layout.js');
const { crashable, eachCut } = require('./utils/crash.js');
const { nodesFrom } = require('./utils/pages.js');

const schema = { entities: { Doc: { strategy: 'versioned' } } };
const rules = [{ read: true, write: true, delete: true }];
const access = Permissions.local(rules);
const evictOptions = { remoteAvailable: () => true };

// Memory files that note the writes and removals of each folder, those
// that wait for the disk apart from the others, and how many run at once
const recording = () => {
  const raw = createMemoryFiles();
  const calls = [];
  let running = 0;
  const note = (kind, options) => async (folder, name, operation) => {
    const call = { kind, folder, isDurable: options?.durable !== false };
    calls.push(call);
    call.atOnce = ++running;
    await new Promise(setImmediate);
    await operation();
    running--;
  };
  const files = {
    ...raw,
    write: (folder, name, text, options) =>
      note('write', options)(folder, name, () =>
        raw.write(folder, name, text, options),
      ),
    remove: (folder, name, options) =>
      note('remove', options)(folder, name, () =>
        raw.remove(folder, name, options),
      ),
  };
  const take = (kind, folder) => {
    const found = calls.filter(
      (call) => call.kind === kind && call.folder === folder,
    );
    calls.length = 0;
    return found;
  };
  return { files, take };
};

const waits = (calls) => calls.filter((call) => call.isDurable).length;
const atOnce = (calls) => Math.max(...calls.map((call) => call.atOnce));

const fill = async (db, updates) => {
  const id = await db.insert({ n: 0 }, { entity: 'Doc' });
  for (let n = 1; n <= updates; n++) await db.update(id, { n });
  return id;
};

test('an eviction waits for the disk once per folder', async (t) => {
  const { files, take } = recording();
  const db = await open({ files, schema });
  t.after(() => db.close());
  const id = await fill(db, 40);
  take();
  assert.equal(await db.evict(id, evictOptions), true);
  const removals = take('remove', nodeFolder(id));
  assert.equal(removals.length, 42);
  assert.equal(waits(removals), 1);
  assert.equal(removals.at(-1).isDurable, true);
  assert.equal(atOnce(removals), 16);
});

test('an eviction cut at any removal ends at the next open', async () => {
  const initial = await crashable();
  const db = await open({ files: initial.files, schema });
  const id = await fill(db, 20);
  await db.close();
  const steps = await eachCut(initial.disk, {
    start: (files) => open({ files, schema }),
    operation: (storage) => storage.evict(id, evictOptions),
    async check(storage, { context, disk }) {
      const nodes = [...disk.keys()].filter((name) =>
        name.startsWith(nodeFolder(id)),
      );
      if (await storage.has(id)) {
        assert.deepEqual(await storage.get(id), { n: 20 }, context);
        const { order } = await storage.describeHistory(id);
        assert.equal(order.length, 21, context);
      } else {
        assert.deepEqual(nodes, [], context);
      }
    },
  });
  assert.ok(steps.length > 20);
});

test('bodies of a history are flushed side by side', async (t) => {
  const source = await open({ memory: true, schema });
  t.after(() => source.close());
  const id = await fill(source, 60);
  const { records } = await source.sync.exportPage(null, { access });
  const { files, take } = recording();
  const db = await open({ files, schema });
  t.after(() => db.close());
  take();
  const revisionNodes = nodesFrom(source, access);
  await db.sync.importPage(records, { access, revisionNodes });
  const writes = take('write', 'staging');
  assert.deepEqual(await db.get(id), { n: 60 });
  assert.ok(writes.length > 16);
  assert.equal(waits(writes), writes.length);
  assert.equal(atOnce(writes), 16);
});

test('a refused history removes its bodies with one wait', async (t) => {
  const source = await open({ memory: true, schema });
  t.after(() => source.close());
  await fill(source, 40);
  const { records } = await source.sync.exportPage(null, { access });
  const { files, take } = recording();
  const db = await open({ files, schema });
  t.after(() => db.close());
  const refusing = Permissions.local(rules, { validate: async () => false });
  const revisionNodes = nodesFrom(source, access);
  await assert.rejects(
    db.sync.importPage(records, { access: refusing, revisionNodes }),
    { code: 'EACCESS' },
  );
  const removals = take('remove', 'staging');
  assert.ok(removals.length > 16);
  assert.equal(waits(removals), 1);
  assert.deepEqual(await files.list('staging'), []);
});
