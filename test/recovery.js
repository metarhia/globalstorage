'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  open,
  Checkpoints,
  createMemoryFiles,
  createUuid,
  generateKeys,
  openChain,
  verifyProof,
} = require('..');
const { SYNC_STORAGE } = require('../lib/sync.js');
const { recordFolder, recordName, nodeFolder } = require('./utils/layout.js');
const { crashed, crashable } = require('./utils/crash.js');

const hour = 3600000;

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

test('an audited update survives a crash after any write', async () => {
  const schema = { entities: { Note: { strategy: 'versioned', audit: true } } };
  const initial = await crashable();
  const source = await open({ files: initial.files, schema });
  const id = await source.insert({ n: 1 }, { entity: 'Note' });
  const prior = (await source.metadata(id)).revision;
  const base = (await source.chain.head()).sequence;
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
      const head = (await db.chain.head()).sequence;
      assert.equal(head, base + Number(committed), context);
      assert.equal((await db.validate()).valid, true, context);
      if (!committed) assert.equal((await db.metadata(id)).revision, prior);
      await db.update(id, { n: 2 });
      assert.equal((await db.chain.head()).sequence, base + 1, context);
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

test('cold reads reject stale records across pruning', async (t) => {
  let time = Date.now();
  t.mock.method(Date, 'now', () => time);
  const schema = { entities: { Note: { fields: {}, audit: true } } };
  const initial = await crashable();
  const source = await open({ files: initial.files, schema });
  const id = await source.insert({ n: 1 }, { entity: 'Note' });
  const folder = recordFolder(id);
  const name = recordName(id);
  const old = await initial.files.read(folder, name);
  const audit = (await source.metadata(id)).audit;
  const auditFile = (hash) => `audit/blocks/${hash.slice(0, 2)}/${hash}.json`;
  await source.update(id, { n: 2 });
  let current = await initial.files.read(folder, name);
  let expected = 2;
  const genuine = (await source.chain.readBlock(audit)).data;
  await source.audit(genuine);
  await source.insert({ n: 3 }, { entity: 'Note' });
  const expectCurrent = async (seed) => {
    const { files } = await crashable(seed);
    const store = await open({ files, schema });
    try {
      assert.deepEqual(await store.get(id), { n: expected });
    } finally {
      await store.close();
    }
  };
  await expectCurrent(initial.disk);
  for (let pass = 0; pass < 3; pass++) {
    const seed = new Map(initial.disk);
    for (const text of [old, undefined]) {
      if (text === undefined) seed.delete(`${folder}/${name}`);
      else seed.set(`${folder}/${name}`, text);
      const { files } = await crashable(seed);
      const reopened = await open({ files, schema });
      try {
        await assert.rejects(reopened.get(id), { code: 'ECORRUPT' });
      } finally {
        await reopened.close();
      }
    }
    if (pass === 2) break;
    if (pass === 1) {
      time += hour;
      expected = 4;
      await source.update(id, { n: expected });
      current = await initial.files.read(folder, name);
      await source.audit({ event: 'next period' });
      await source.insert({ n: 5 }, { entity: 'Note' });
    }
    const end = (Math.floor(time / hour) + 1) * hour;
    await source.seal(end);
    await source.checkpoints.prune({ level: 'hour', before: end });
    assert.equal((await source.chain.readBlock(audit)).pruned, true);
    assert.equal(await initial.files.read(folder, name), current);
    await expectCurrent(initial.disk);
  }
  const currentAudit = (await source.metadata(id)).audit;
  const replay = new Map(initial.disk);
  replay.set(auditFile(currentAudit), replay.get(auditFile(audit)));
  const { files } = await crashable(replay);
  const reopened = await open({ files, schema });
  try {
    await assert.rejects(reopened.get(id), { code: 'ECORRUPT' });
  } finally {
    await reopened.close();
  }
  await source.close();
});

test('binary collection rejects a missing audited owner', async (t) => {
  const files = createMemoryFiles();
  const schema = { entities: { Note: { audit: true } } };
  const storage = await open({ files, schema });
  t.after(() => storage.close());
  const namespace = 'clips';
  const draft = await storage.binary.open({ namespace });
  await draft.write(Uint8Array.of(3), 0);
  const ref = await draft.seal();
  await draft.close();
  const id = await storage.insert({ clip: ref }, { entity: 'Note' });
  await storage.update(id, { note: 'published' });
  const end = (Math.floor(Date.now() / hour) + 1) * hour;
  await storage.seal(end);
  await storage.checkpoints.prune({ level: 'hour', before: end });
  await storage.insert({ unrelated: true });
  await files.remove(recordFolder(id), recordName(id));
  await assert.rejects(storage.collectBinary(namespace), { code: 'ECORRUPT' });
  assert.equal(await storage.binary.has(ref), true);
});

test('a detached audit block with matching data is rejected', async () => {
  const initial = await crashable();
  const schema = { entities: { Note: { fields: {}, audit: true } } };
  const db = await open({ files: initial.files, schema });
  const id = await db.insert({ n: 1 }, { entity: 'Note' });
  const { audit } = await db.metadata(id);
  const block = await db.chain.readBlock(audit);
  await db.audit({ event: 'later publication' });
  await db.insert({ n: 2 });
  await db.close();
  const { files } = await crashable(initial.disk);
  const chain = await openChain({ files });
  const detached = await chain.prepare(block.data);
  await chain.writeBlock(detached.block);
  const folder = recordFolder(id);
  const filename = recordName(id);
  const { meta, state } = JSON.parse(await files.read(folder, filename));
  const rebound = { ...meta, audit: detached.hash };
  await files.write(
    folder,
    filename,
    `{"meta":${JSON.stringify(rebound)},\n"state":${JSON.stringify(state)}}`,
  );
  const reopened = await open({ files, schema });
  try {
    await assert.rejects(reopened.get(id), { code: 'ECORRUPT' });
  } finally {
    await reopened.close();
  }
});

test('receipt, rollup and pruning resume at every cutoff', async () => {
  const key = await generateKeys('sign');
  const signer = { ...key, keyId: 'node' };
  let time = 0;
  const now = () => time;
  const options = { now, signer, epochMs: hour / 2 };
  const connect = async ({ files }) => {
    const chain = await openChain({ files, now });
    return { chain, points: new Checkpoints(files, chain, options) };
  };
  const base = await crashable();
  const original = await connect(base);
  const interior = await original.chain.addBlock({ event: 'interior' });
  await original.chain.addBlock({ event: 'older boundary' });
  const pin = await original.chain.addBlock({ event: 'retained' });
  const boundary = await original.chain.addBlock({ event: 'summarized' });
  const childFiles = createMemoryFiles();
  const childChain = await openChain({ files: childFiles, now });
  const childKey = await generateKeys('sign');
  const child = new Checkpoints(childFiles, childChain, {
    ...options,
    signer: { ...childKey, keyId: 'child' },
  });
  time = hour / 2;
  await child.seal();
  const commitment = await child.latest();
  await original.chain.addBlock({ event: 'tail' });
  let admitted;
  const actions = [
    async (points) => {
      admitted = await points.admit(commitment, {
        publicKey: childKey.publicKey,
      });
    },
    (points) => points.seal(time),
    (points) => points.prune({ level: 'hour', pinned: [pin], before: time }),
  ];
  let seed = base.disk;
  for (const [stage, apply] of actions.entries()) {
    if (stage === 1) time = hour;
    const expected = await crashable(seed);
    const ready = await connect(expected);
    expected.crashAfter();
    await apply(ready.points);
    const writes = expected.changes.length;
    assert.ok(writes > 0);
    for (let count = 0; count <= writes; count++) {
      const run = await crashable(seed);
      const service = await connect(run);
      run.crashAfter(count);
      await assert.rejects(apply(service.points), crashed);
      const { chain, points } = await connect(await crashable(run.disk));
      await apply(points);
      const receipt = await points.receipt(admitted.hash);
      if (stage === 0) {
        assert.equal(receipt, null);
        continue;
      }
      const top = await points.read('hour', 0);
      assert.deepEqual(receipt.leaf, {
        kind: 'commitment',
        hash: admitted.hash,
      });
      assert.equal(await verifyProof(receipt, top, signer.publicKey), true);
      const proof = await points.proof(pin);
      assert.equal(await verifyProof(proof, top, signer.publicKey), true);
      const result = await chain.validate({ checkpoints: points });
      assert.equal(result.valid, true);
      if (stage === 2) {
        assert.equal(result.detail, 'summarized');
        assert.equal((await chain.readBlock(boundary)).pruned, true);
        assert.equal((await chain.readBlock(interior)).pruned, true);
        await assert.rejects(points.proof(interior), { code: 'EPRUNED' });
      }
    }
    seed = expected.disk;
  }
});

test('validation reports a damaged revision node, head or not', async () => {
  const damages = ['inner', 'swapped', 'head', 'missing head'];
  for (const audit of [true, false]) {
    for (const damage of damages) {
      const context = `${damage}, audit ${audit}`;
      const files = createMemoryFiles();
      const schema = { entities: { Doc: { strategy: 'versioned', audit } } };
      const db = await open({ files, schema });
      try {
        const id = await db.insert({ n: 0 }, { entity: 'Doc' });
        for (let n = 1; n < 4; n++) await db.update(id, { n });
        assert.equal((await db.validate()).valid, true, context);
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
        assert.equal(result.valid, false, context);
        assert.ok(result.reason.includes(id), context);
        const partial = await db.validate({ last: 1 });
        assert.equal(partial.valid, true, context);
      } finally {
        await db.close();
      }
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
