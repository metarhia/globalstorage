'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { open, createMemoryFiles, compoundId } = require('..');
const { recordSlot } = require('../lib/records.js');
const { recordFolder, recordName, nodeFolder } = require('./utils/layout.js');
const { useTemp } = require('./utils/temp.js');

const store = async (t, options = {}) => {
  const files = createMemoryFiles();
  const storage = await open({ files, ...options });
  t.after(() => storage.close());
  return { files, storage };
};

const readRaw = (files, id) => files.read(recordFolder(id), recordName(id));

test('record slots are 64 hex digits of a domain-separated hash', () => {
  const slot = recordSlot('a');
  assert.match(slot, /^[0-9a-f]{64}$/);
  assert.equal(recordSlot('a'), slot);
  assert.notEqual(recordSlot('b'), slot);
  assert.notEqual(recordSlot('é'), recordSlot('é'));
  for (const id of ['', 'a'.repeat(1025), '\uD83D', '\uDE00x', 1, null]) {
    assert.throws(() => recordSlot(id), {
      name: 'TypeError',
      message: 'Invalid record id',
    });
  }
});

test('insert accepts any valid string id and rejects the rest', async (t) => {
  const { storage } = await store(t);
  const big = '€'.repeat(341);
  const rejected = ['', 'a'.repeat(1025), `${big}€`, '\uD83D', 'x\uDE00'];
  for (const id of rejected) {
    await assert.rejects(storage.insert({ n: 1 }, { id }), {
      name: 'TypeError',
      message: 'Invalid record id',
    });
  }
  const accepted = ['a'.repeat(1024), big, 'x', crypto.randomUUID()];
  for (const id of accepted) {
    assert.equal(await storage.insert({ id }, { id }), id);
    assert.deepEqual(await storage.get(id), { id });
  }
  assert.equal(Buffer.byteLength(big), 1023);
  assert.equal(Buffer.byteLength('a'.repeat(1024)), 1024);
});

test('a scope is a string of at most 255 characters', async (t) => {
  const { storage } = await store(t);
  const scope = 's'.repeat(255);
  const id = await storage.insert({ n: 1 }, { scope });
  await storage.update(id, { n: 2 });
  assert.equal((await storage.metadata(id)).scope, scope);
  for (const invalid of [`${scope}s`, 5]) {
    const options = { scope: invalid };
    await assert.rejects(storage.insert({ n: 1 }, options), {
      code: 'ESCHEMA',
      message: 'Invalid record scope',
    });
    const entities = { Note: { scope: invalid } };
    await assert.rejects(open({ memory: true, schema: { entities } }), {
      code: 'ESCHEMA',
    });
  }
});

test('changing scope cannot reuse a record id', async (t) => {
  const { storage } = await store(t);
  const id = 'opaque/message-73';
  await storage.insert({ n: 1 }, { id, scope: 'a' });
  await assert.rejects(storage.insert({ n: 2 }, { id, scope: 'b' }), {
    code: 'EEXIST',
  });
  await assert.rejects(storage.set(id, { n: 3 }, { scope: 'b' }), {
    code: 'ESCOPE',
  });
  assert.deepEqual(await storage.get(id), { n: 1 });
  const page = await storage.query({ entity: 'record', scope: 'b' });
  assert.deepEqual(page.items, []);
});

test('mutations and reads treat malformed ids as invalid', async (t) => {
  const { storage } = await store(t);
  await storage.insert({ n: 1 }, { id: 'known' });
  for (const id of ['', 'a'.repeat(1025), '\uD83D', 7]) {
    await assert.rejects(storage.set(id, { n: 2 }), { name: 'TypeError' });
    await assert.rejects(storage.update(id, { n: 2 }), { name: 'TypeError' });
    await assert.rejects(storage.delete(id), { name: 'TypeError' });
    await assert.rejects(storage.setPolicy(id, 'local'), {
      name: 'TypeError',
    });
    await assert.rejects(storage.evict(id), { name: 'TypeError' });
    assert.equal(await storage.get(id), null);
    assert.equal(await storage.has(id), false);
    assert.equal(await storage.metadata(id), null);
    assert.deepEqual(await storage.heads(id), []);
    assert.equal(await storage.record(id), null);
  }
});

test('Unicode forms and path-like ids are separate records', async (t) => {
  const { files, storage } = await store(t);
  const ids = [
    'é',
    'é',
    'E',
    'e',
    '../x',
    '..',
    '.',
    'a/b',
    'a\\b',
    'a\u0000b',
    'CON',
    'con',
    ' a',
    'a ',
    'records/00/x.json',
  ];
  for (const id of ids) await storage.insert({ id }, { id });
  for (const id of ids) assert.deepEqual(await storage.get(id), { id });
  assert.equal(new Set(ids.map(recordSlot)).size, ids.length);
  const folders = new Set();
  for (const id of ids) {
    const text = await readRaw(files, id);
    assert.equal(JSON.parse(text).meta.id, id);
    folders.add(recordFolder(id));
  }
  for (const folder of folders) {
    for (const name of await files.list(folder)) {
      assert.match(name, /^[0-9a-f]{64}\.json$/);
    }
  }
  const found = await storage.query({ entity: 'record', limit: 100 });
  assert.equal(found.items.length, ids.length);
  assert.deepEqual(
    found.items.map((item) => item.id).toSorted(),
    ids.toSorted(),
  );
});

test('revision nodes of a string id live under its slot', async (t) => {
  const schema = { entities: { Doc: { strategy: 'versioned' } } };
  const { files, storage } = await store(t, { schema });
  const id = compoundId('Doc', 'scope', 'a/../b');
  await storage.insert({ n: 1 }, { id, entity: 'Doc' });
  await storage.update(id, { n: 2 });
  const [head] = await storage.heads(id);
  const names = await files.list(nodeFolder(id));
  assert.ok(names.includes(`${head}.json`));
  assert.equal((await storage.describeHistory(id)).heads.length, 1);
  assert.deepEqual(await storage.get(id), { n: 2 });
});

test('a record planted under a foreign slot is not merged', async (t) => {
  const { files, storage } = await store(t);
  await storage.insert({ owner: 'b' }, { id: 'b' });
  const foreign = await readRaw(files, 'b');
  const [folder, name] = [recordFolder('a'), recordName('a')];
  await files.write(folder, name, foreign);
  await assert.rejects(storage.get('a'), { code: 'ECORRUPT' });
  await assert.rejects(storage.insert({ owner: 'a' }, { id: 'a' }), {
    code: 'ECORRUPT',
  });
  await assert.rejects(storage.set('a', { owner: 'a' }), { code: 'ECORRUPT' });
  await assert.rejects(storage.update('a', { owner: 'a' }), {
    code: 'ECORRUPT',
  });
  await assert.rejects(storage.delete('a'), { code: 'ECORRUPT' });
  await assert.rejects(storage.setPolicy('a', 'local'), { code: 'ECORRUPT' });
  assert.equal(await files.read(folder, name), foreign);
  assert.deepEqual(await storage.get('b'), { owner: 'b' });
  assert.equal(await readRaw(files, 'b'), foreign);
});

test('a scan refuses a file that is not its record slot', async (t) => {
  const { files, storage } = await store(t);
  await storage.insert({ n: 1 }, { id: 'one' });
  await storage.insert({ n: 2 }, { id: 'two' });
  const wrong = recordSlot('three');
  const text = await readRaw(files, 'two');
  await files.write(`records/${wrong.slice(0, 2)}`, `${wrong}.json`, text);
  await assert.rejects(storage.query({ entity: 'record' }), {
    code: 'ECORRUPT',
  });
});

test('a scan ignores files that are not slot names', async (t) => {
  const { files, storage } = await store(t);
  await storage.insert({ n: 1 }, { id: 'one' });
  const text = await readRaw(files, 'one');
  const slot = recordSlot('one');
  await files.write(`records/${slot.slice(0, 2)}`, 'notes.json', text);
  await files.write(
    `records/${slot.slice(0, 2)}`,
    `${slot.toUpperCase()}.json`,
    text,
  );
  const found = await storage.query({ entity: 'record' });
  assert.equal(found.items.length, 1);
});

test('legacy roots keep their original identity', async (t) => {
  for (const marker of ['blockchain/.blockchain.json', 'meta.json']) {
    const root = await useTemp(t);
    const file = path.join(root, marker);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, '{}');
    await assert.rejects(open({ path: root }), {
      code: 'ECORRUPT',
      message: 'Unsupported storage metadata',
    });
    assert.equal(await fs.readFile(file, 'utf8'), '{}');
    await assert.rejects(fs.stat(path.join(root, 'state', 'meta.json')), {
      code: 'ENOENT',
    });
  }
});

test('metadata damage is distinct from an unsupported format', async (t) => {
  const root = await useTemp(t);
  const db = await open({ path: root });
  const id = await db.insert({ n: 1 });
  await db.close();
  const file = path.join(root, 'state', 'meta.json');
  const original = await fs.readFile(file, 'utf8');
  await fs.unlink(file);
  await assert.rejects(open({ path: root }), {
    code: 'ECORRUPT',
    message: 'Missing storage metadata',
  });
  await assert.rejects(fs.stat(file), { code: 'ENOENT' });
  const invalid = { ...JSON.parse(original), replica: 'broken' };
  for (const text of ['null', '{}', '{', JSON.stringify(invalid)]) {
    await fs.writeFile(file, text);
    await assert.rejects(open({ path: root }), (error) => {
      assert.equal(error.code, 'ECORRUPT');
      assert.notEqual(error.message, 'Unsupported storage metadata');
      return true;
    });
    assert.equal(await fs.readFile(file, 'utf8'), text);
  }
  await fs.writeFile(file, original);
  const recovered = await open({ path: root });
  t.after(() => recovered.close());
  assert.deepEqual(await recovered.get(id), { n: 1 });
});

test('a root laid out for UUID names is refused', async () => {
  const files = createMemoryFiles();
  await files.write(
    'state',
    'meta.json',
    JSON.stringify({ format: 1, replica: crypto.randomUUID(), created: 1 }),
  );
  await assert.rejects(open({ files }), {
    code: 'ECORRUPT',
    message: 'Unsupported storage metadata',
  });
});

test('references accept any record id string', async (t) => {
  const schema = {
    entities: {
      Author: { name: 'string' },
      Post: { title: 'string', author: '?Author' },
    },
  };
  const { storage } = await store(t, { schema });
  const author = compoundId('Author', 'x', 'jane');
  await storage.Author.insert({ name: 'Jane' }, { id: author });
  const post = await storage.Post.insert({ title: 'T', author });
  assert.equal(post.author.id, author);
  assert.equal((await post.author.record()).name, 'Jane');
  await assert.rejects(storage.Post.insert({ title: 'T', author: '' }));
});

test('string ids reach the disk as slot names and reopen', async (t) => {
  const root = path.join(await useTemp(t), 'root');
  const ids = ['../../escape', 'a/b', '\u{1F600}', 'e\u0301', '\u00e9'];
  const storage = await open({ path: root });
  for (const id of ids) await storage.insert({ id }, { id });
  await storage.close();
  const shards = await fs.readdir(path.join(root, 'records'));
  assert.ok(shards.every((name) => /^[0-9a-f]{2}$/.test(name)));
  let count = 0;
  for (const shard of shards) {
    const names = await fs.readdir(path.join(root, 'records', shard));
    for (const name of names) {
      assert.match(name, /^[0-9a-f]{64}\.json$/);
      assert.ok(name.startsWith(shard));
      count++;
    }
  }
  assert.equal(count, ids.length);
  const reopened = await open({ path: root });
  t.after(() => reopened.close());
  for (const id of ids) assert.deepEqual(await reopened.get(id), { id });
  const found = await reopened.query({ entity: 'record', limit: 100 });
  assert.equal(found.items.length, ids.length);
  assert.deepEqual(await fs.readdir(path.dirname(root)), ['root']);
});

test('records with string ids stay valid through every write', async (t) => {
  const schema = { entities: { Note: {} } };
  const { storage } = await store(t, { schema });
  const ids = [
    compoundId('note', 'scope', 'a'),
    compoundId('note', 'scope', 'b'),
    'é',
    'é',
    '../audited',
    'x'.repeat(1024),
    crypto.randomUUID(),
  ];
  for (const id of ids) await storage.insert({ id }, { id, entity: 'Note' });
  await storage.update(ids[0], { changed: true });
  for (const id of ids) {
    assert.equal((await storage.metadata(id)).id, id);
    assert.deepEqual(
      await storage.get(id),
      id === ids[0] ? { id, changed: true } : { id },
    );
  }
  assert.equal((await storage.validate()).valid, true);
  await storage.delete(ids[1]);
  assert.equal((await storage.validate()).valid, true);
  assert.equal(
    await storage.evict(ids[2], { remoteAvailable: () => true }),
    true,
  );
  assert.equal((await storage.validate()).valid, true);
});

test('contracts address records by string id', async (t) => {
  const { DataReader, SmartContract } = require('..');
  const { storage } = await store(t, {
    schema: { entities: { Item: {} } },
  });
  const target = compoundId('Item', 'scope', 'target');
  await storage.insert({ count: 2 }, { entity: 'Item', id: target });
  const read = async (reader, input, ctx) => {
    const { count } = await reader.get(ctx.target);
    return { count: count + input };
  };
  const hash = await SmartContract.save(storage, read, {
    name: 'read',
    version: 1,
  });
  const contract = await SmartContract.load(storage, hash);
  const result = await contract.execute(storage, { target, input: 3 });
  assert.deepEqual(result.result, { count: 5 });
  for (const bad of ['', 'a'.repeat(1025), '\uD83D', 7]) {
    await assert.rejects(contract.execute(storage, { target: bad }), {
      name: 'TypeError',
      message: 'Invalid target id',
    });
  }
  assert.equal(typeof DataReader, 'function');
});
