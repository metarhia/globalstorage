'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { open, Permissions, createMemoryFiles, generateKeys } = require('..');

const rules = [{ read: true, write: true, delete: true }];
const access = Permissions.local(rules);
const entity = 'draft';
const crashed = new Error('crashed');

// Memory files that mirror their durable state into `disk`; after
// crashAfter(count) every change past the next count throws (as in
// test/recovery.js)
const crashable = async (seed = new Map()) => {
  const files = createMemoryFiles();
  for (const [entry, text] of seed) {
    const at = entry.lastIndexOf('/');
    await files.write(entry.slice(0, at), entry.slice(at + 1), text);
  }
  const disk = new Map(seed);
  const changes = [];
  let limit = Infinity;
  const check = () => {
    if (changes.length < limit) return;
    limit = -1;
    throw crashed;
  };
  const wrapped = { ...files };
  for (const method of ['write', 'remove']) {
    wrapped[method] = async (folder, name, text, options) => {
      check();
      await files[method](folder, name, text, options);
      const entry = `${folder}/${name}`;
      if (method === 'remove') disk.delete(entry);
      else disk.set(entry, text);
      changes.push(entry);
      check();
    };
  }
  const crashAfter = (count = Infinity) => {
    changes.length = 0;
    limit = count;
  };
  return { files: wrapped, disk, crashAfter, changes };
};

const exportAll = async (from) => {
  const page = await from.sync.exportPage(null, { access });
  assert.equal(page.more, false);
  return page.records;
};

const importAll = (to, records) => to.sync.importPage(records, { access });

const EDITS = 70;

// A cut commit must not burn a dot: this replica's clock entry stays one
// interval from its first dot through more edits than a clock holds gaps
const checkEdits = async (db, id, context) => {
  for (let i = 0; i < EDITS; i++) await db.update(id, { edit: i });
  const page = await db.sync.exportPage(null, {
    access,
    selection: { ids: [id] },
  });
  const [version] = page.records[0].versions;
  const own = version.clock.seen[db.replica];
  assert.deepEqual(own, [[1, version.clock.dot[1]]], context);
  assert.equal(version.clock.dot[0], db.replica, context);
};

// Cuts `operation` on a database opened on `seed` after each of its writes,
const checkCuts = async (options, seed, operation, check) => {
  const complete = await crashable(seed);
  const reference = await open({ ...options, files: complete.files });
  complete.crashAfter();
  await operation(reference);
  const steps = complete.changes.slice();
  await reference.close();
  assert.ok(steps.length > 0);
  for (let count = 0; count < steps.length; count++) {
    const context = `crash after ${steps.slice(0, count).join(', ')}`;
    const run = await crashable(seed);
    const crashing = await open({ ...options, files: run.files });
    run.crashAfter(count);
    await assert.rejects(operation(crashing), crashed, context);
    await crashing.close().catch(() => {});
    const db = await open({ ...options, files });
    try {
    } finally {
      await db.close();
    }
  }
};

// The receiver is set up on crashable files, then an import of `offer` is
// cut after every write it makes; a reopened receiver takes the same offer
// and must end where an uninterrupted import ends, a merge with the same dot
const checkTornImports = async (options, prepare) => {
  const initial = await crashable();
  const receiver = await open({ ...options, files: initial.files });
  const offer = await prepare(receiver);
  await receiver.close();
  const seed = initial.disk;
  const complete = await crashable(seed);
  const reference = await open({ ...options, files: complete.files });
  complete.crashAfter();
  await importAll(reference, offer);
  const steps = complete.changes.slice();
  const [{ id }] = offer;
  const expected = await reference.metadata(id);
  const value = await reference.get(id);
  await reference.close();
  assert.ok(steps.some((entry) => entry.startsWith('revisions/')));
  for (let count = 0; count < steps.length; count++) {
    const context = `crash after ${steps.slice(0, count).join(', ')}`;
    const run = await crashable(seed);
    const crashing = await open({ ...options, files: run.files });
    run.crashAfter(count);
    await assert.rejects(importAll(crashing, offer), crashed, context);
    await crashing.close().catch(() => {});
    const { files } = await crashable(run.disk);
    const db = await open({ ...options, files });
    try {
      await importAll(db, offer);
      const meta = await db.metadata(id);
      assert.deepEqual(await db.get(id), value, context);
      assert.deepEqual(meta.heads, expected.heads, context);
      assert.equal(meta.revision, expected.revision, context);
      if (!options.signer) await checkEdits(db, id, context);
    } finally {
      await db.close();
    }
  }
};

const draft = { strategy: 'versioned', sync: 'snapshot' };
const schema = { entities: { draft } };

test('a torn first copy of versions lands on retry', async (t) => {
  const source = await open({ memory: true, schema });
  t.after(() => source.close());
  const id = await source.insert({ n: 1 }, { entity });
  await source.update(id, { n: 2 });
  const offer = await exportAll(source);
  await checkTornImports({ schema }, async () => offer);
});

test('a torn versions import onto a record lands on retry', async (t) => {
  const source = await open({ memory: true, schema });
  t.after(() => source.close());
  const id = await source.insert({ n: 1 }, { entity });
  await checkTornImports({ schema }, async (receiver) => {
    await importAll(receiver, await exportAll(source));
    await source.update(id, { n: 2 });
    return exportAll(source);
  });
});

test('a torn versions import with a merge lands on retry', async (t) => {
  const source = await open({ memory: true, schema });
  t.after(() => source.close());
  const id = await source.insert({ x: 1, y: 1 }, { entity });
  await checkTornImports({ schema }, async (receiver) => {
    await importAll(receiver, await exportAll(source));
    await receiver.update(id, { x: 2, y: 1 });
    await source.update(id, { x: 1, y: 2 });
    return exportAll(source);
  });
});

test('a torn signed versions import lands on retry', async (t) => {
  const aliceKeys = await generateKeys('sign');
  const bobKeys = await generateKeys('sign');
  const signers = {
    alice: { keyId: 'alice', ...aliceKeys },
    bob: { keyId: 'bob', ...bobKeys },
  };
  const resolveSigner = (keyId) => signers[keyId]?.publicKey ?? null;
  const signed = { entities: { draft: { ...draft, sign: 'required' } } };
  const options = { schema: signed, resolveSigner };
  const source = await open({
    ...options,
    memory: true,
    signer: signers.alice,
  });
  t.after(() => source.close());
  const id = await source.insert({ n: 1 }, { entity });
  await checkTornImports({ ...options, signer: signers.bob }, async (b) => {
    await importAll(b, await exportAll(source));
    await source.update(id, { n: 2 });
    return exportAll(source);
  });
});

test('a cut local edit burns no dot', async () => {
  const initial = await crashable();
  const db = await open({ schema, files: initial.files });
  const id = await db.insert({ n: 1 }, { entity });
  await db.close();
  const edit = (target) => target.update(id, { n: 2 });
  await checkCuts({ schema }, initial.disk, edit, async (reopened, context) => {
    await checkEdits(reopened, id, context);
  });
});

test('a cut eviction burns no dot', async (t) => {
  const peer = await open({ memory: true, schema });
  t.after(() => peer.close());
  const initial = await crashable();
  const db = await open({ schema, files: initial.files });
  const id = await db.insert({ n: 1 }, { entity });
  await db.update(id, { n: 2 });
  await importAll(peer, await exportAll(db));
  await db.close();
  const remoteAvailable = () => true;
  const evict = async (target) => {
    assert.equal(await target.evict(id, { remoteAvailable }), true);
  };
  await checkCuts(
    { schema },
    initial.disk,
    evict,
    async (reopened, context) => {
      await importAll(reopened, await exportAll(peer));
      assert.deepEqual(await reopened.get(id), { n: 2 }, context);
      await checkEdits(reopened, id, context);
    },
  );
});
