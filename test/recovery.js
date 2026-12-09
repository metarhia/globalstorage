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

const hour = 3600000;
const crashed = new Error('crashed');

// Memory files that mirror their durable state into `disk`. After
// crashAfter(count), the next count writes and removals complete; every
// change after them throws, as if the process stopped there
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
  return { files: wrapped, disk, changes, crashAfter };
};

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
