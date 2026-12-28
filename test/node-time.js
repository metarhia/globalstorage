'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { open, createMemoryFiles } = require('..');
const { nodeFolder } = require('./utils/layout.js');

const schema = {
  entities: {
    book: { strategy: 'versioned' },
    secret: { strategy: 'versioned', encrypt: 'data' },
  },
};

const storedNode = async (files, id, hash) =>
  JSON.parse(await files.read(nodeFolder(id), `${hash}.json`));

const rewrite = (files, id, hash, stored) =>
  files.write(nodeFolder(id), `${hash}.json`, JSON.stringify(stored));

test('a node file keeps when this replica stored the node', async (t) => {
  const files = createMemoryFiles();
  const db = await open({ files, schema });
  t.after(() => db.close());
  await db.keys.loadOrCreate('data', 'data');
  const before = Date.now();
  const id = await db.insert({ n: 1 }, { entity: 'book' });
  const [head] = await db.heads(id);
  const plain = await storedNode(files, id, head);
  assert.deepEqual(Object.keys(plain).sort(), ['node', 'time']);
  assert.ok(plain.time >= before && plain.time <= Date.now());
  const secret = await db.insert({ text: 'classified' }, { entity: 'secret' });
  const [sealed] = await db.heads(secret);
  const stored = await storedNode(files, secret, sealed);
  const keys = ['frame', 'schema', 'time', 'version'];
  assert.deepEqual(Object.keys(stored).sort(), keys);
  assert.ok(stored.time >= before);
  // The time is outside the hash and the seal: an unknown one still reads
  for (const time of [undefined, 'later', -1, 1.5]) {
    await rewrite(files, id, head, { ...plain, time });
    await rewrite(files, secret, sealed, { ...stored, time });
    assert.deepEqual(await db.get(id, { revision: head }), { n: 1 });
    const text = await db.get(secret, { revision: sealed });
    assert.deepEqual(text, { text: 'classified' });
  }
});

test('a bad node wrapper is corrupt', async (t) => {
  const files = createMemoryFiles();
  const db = await open({ files, schema });
  t.after(() => db.close());
  const id = await db.insert({ n: 1 }, { entity: 'book' });
  const [head] = await db.heads(id);
  const { node, time } = await storedNode(files, id, head);
  const wrappers = [node, { node, time, more: true }, { time }, [node], 7];
  for (const wrapper of wrappers) {
    await rewrite(files, id, head, wrapper);
    await assert.rejects(db.get(id, { revision: head }), { code: 'ECORRUPT' });
  }
});
