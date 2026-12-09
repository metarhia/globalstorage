'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { readFile, writeFile } = require('node:fs/promises');
const path = require('node:path');
const { open, createMemoryFiles } = require('..');
const { Journal } = require('../lib/journal.js');
const { useTemp } = require('./utils/temp.js');

test('record and revision encryption survives key rotation', async (t) => {
  const root = await useTemp(t);
  const options = {
    path: root,
    schema: {
      entities: { Secret: { strategy: 'versioned', encrypt: 'data' } },
    },
  };
  const storage = await open(options);
  await storage.keys.loadOrCreate('data', 'data');
  const id = await storage.insert(
    { text: 'classified initial text' },
    { entity: 'Secret' },
  );
  const initial = (await storage.heads(id))[0];
  await storage.keys.rotate('data');
  await storage.update(id, { text: 'classified new text' });
  await storage.close();

  const shard = id.slice(-2);
  const envelopePath = path.join(root, 'records', shard, `${id}.json`);
  const nodePath = path.join(root, 'revisions', shard, id, `${initial}.json`);
  const envelope = await readFile(envelopePath, 'utf8');
  const node = await readFile(nodePath, 'utf8');
  assert.doesNotMatch(envelope, /classified/);
  assert.doesNotMatch(node, /classified/);

  const reopened = await open(options);
  t.after(() => reopened.close());
  assert.deepEqual(await reopened.get(id), { text: 'classified new text' });
  assert.deepEqual(await reopened.get(id, { revision: initial }), {
    text: 'classified initial text',
  });
  const damaged = JSON.parse(node);
  damaged.frame = damaged.frame.slice(4);
  await writeFile(nodePath, JSON.stringify(damaged));
  await assert.rejects(reopened.get(id, { revision: initial }), {
    code: 'ECORRUPT',
  });
});

test('drafts retain their revision when a record changes', async (t) => {
  const schema = {
    entities: [
      ['Author', { name: 'string' }],
      [
        'Story',
        {
          fields: new Map([
            ['title', 'string'],
            ['author', '?Author'],
          ]),
        },
      ],
    ],
  };
  const storage = await open({ memory: true, schema });
  t.after(() => storage.close());
  const author = await storage.Author.insert({ name: 'Anya' });
  const story = await storage.Story.insert({
    title: 'Before',
    author: author.id,
  });
  assert.equal((await story.author.record()).name, 'Anya');
  story.title = 'Unsaved';
  await storage.update(story.id, { title: 'Concurrent' });
  await assert.rejects(story.save(), { code: 'ECONFLICT' });
  assert.equal(story.title, 'Unsaved');
  assert.deepEqual(story.delta(), { title: 'Unsaved' });
  assert.deepEqual(await storage.Story.get(story.id), {
    title: 'Concurrent',
    author: author.id,
  });
});

test('assignments made during publication stay pending', async (t) => {
  const files = createMemoryFiles();
  const storage = await open({ files });
  t.after(() => storage.close());
  const id = await storage.insert({ title: 'Initial' });
  const record = await storage.record(id);
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const write = files.write;
  files.write = async (folder, name, value, options) => {
    if (name === `${id}.json`) {
      entered.resolve();
      await release.promise;
    }
    return write(folder, name, value, options);
  };
  record.title = 'Saved';
  const saving = record.save();
  await entered.promise;
  record.title = 'Saved';
  release.resolve();
  await saving;
  assert.deepEqual(record.delta(), { title: 'Saved' });
  await record.save();
  assert.deepEqual(record.delta(), {});
});

test('pending field deletions are omitted from record data', async (t) => {
  const storage = await open({ memory: true });
  t.after(() => storage.close());
  const id = await storage.insert({ title: 'Remove', name: 'Keep' });
  const record = await storage.record(id);
  record.title = undefined;
  assert.deepEqual(record.data(), { name: 'Keep' });
  assert.deepEqual(record.delta(), { title: undefined });
  await record.save();
  assert.deepEqual(await storage.get(id), { name: 'Keep' });
});

test('open views keep drafts across competing heads', async (t) => {
  const schema = { entities: { Note: { strategy: 'versioned' } } };
  const storage = await open({ memory: true, schema });
  t.after(() => storage.close());
  const id = await storage.insert(
    { title: 'Original', published: false, notes: '' },
    { entity: 'Note' },
  );
  const [root] = await storage.heads(id);
  await storage.update(id, { title: 'Updated' });
  const record = await storage.record(id);
  record.notes = 'Draft';
  await storage.update(id, { published: true }, { parents: [root] });
  assert.equal((await storage.heads(id)).length, 2);
  const conflict = { code: 'ECONFLICT' };
  await assert.rejects(storage.get(id), conflict);
  assert.throws(() => record.title, conflict);
  assert.throws(() => record.data(), conflict);
  await assert.rejects(record.save(), conflict);
  assert.deepEqual(record.delta(), { notes: 'Draft' });
  const [left, right] = await storage.heads(id);
  await storage.merge(id, left, right);
  assert.deepEqual(record.data(), {
    title: 'Updated',
    published: true,
    notes: 'Draft',
  });
});

test('compound prefix lookup and scoped uniqueness', async (t) => {
  const schema = {
    entities: {
      Story: {
        fields: {},
        indexes: [{ fields: ['kind', 'name'], unique: true }],
      },
    },
  };
  const storage = await open({ memory: true, schema });
  t.after(() => storage.close());
  const data = { kind: 'document', name: 'a\uffffx' };
  const options = { entity: 'Story', scope: 'one' };
  const id = await storage.insert(data, options);
  await storage.insert(data, { ...options, scope: 'two' });
  await assert.rejects(storage.insert(data, options), { code: 'EUNIQUE' });
  const page = await storage.query({
    ...options,
    where: {
      kind: 'document',
      name: { prefix: 'a' },
    },
  });
  assert.deepEqual(
    page.items.map((item) => item.id),
    [id],
  );
  await assert.rejects(
    storage.query({ ...options, fields: ['__proto__.unsafe'] }),
  );
});

test('queries can continue after a UUID in default order', async (t) => {
  const fields = { kind: 'string' };
  const schema = { entities: { Story: { fields, indexes: ['kind'] } } };
  const storage = await open({ memory: true, schema });
  t.after(() => storage.close());
  const entity = 'Story';
  const idOf = (n) => `00000000-0000-7000-8000-00000000000${n}`;
  for (const n of [4, 2, 3, 1]) {
    const kind = n === 3 ? 'other' : 'news';
    await storage.insert({ kind }, { entity, id: idOf(n) });
  }
  const ids = async (options) => {
    const { items } = await storage.query({ entity, ...options });
    return items.map(({ id }) => id);
  };
  const after = idOf(2);
  assert.deepEqual(await ids({ after, limit: 1 }), [idOf(3)]);
  const where = { kind: 'news' };
  assert.deepEqual(await ids({ after, where }), [idOf(4)]);
  await assert.rejects(ids({ after: 'bad-id' }), /continuation/);
  await assert.rejects(ids({ after, sort: 'kind' }), /continuation/);
});

test('schema options coexist with flat field declarations', async (t) => {
  const schema = {
    entities: {
      operator: { name: 'string' },
      Review: { authority: 'operator', sign: 'string' },
      Note: { sign: 'optional' },
      Policy: { authority: 'reviewer' },
      Explicit: { fields: {}, authority: 'operator' },
      Hidden: { indexes: ['kind'], sync: 'local' },
    },
  };
  const storage = await open({ memory: true, schema });
  t.after(() => storage.close());
  assert.equal(storage.entity('Note').sign, 'optional');
  assert.equal(storage.entity('Policy').authority, 'reviewer');
  assert.equal(storage.entity('Explicit').authority, 'operator');
  assert.equal(storage.entity('Hidden').sync, 'local');
  const owner = await storage.operator.insert({ name: 'Ada' });
  const review = await storage.Review.insert({
    authority: owner.id,
    sign: 'A',
  });
  assert.equal(review.authority.id, owner.id);
  assert.equal(review.sign, 'A');
  assert.equal(storage.entity('Review').authority, null);
});

test('journal rotates after segment checksum corruption', async () => {
  const files = createMemoryFiles();
  const journal = new Journal(files);
  await journal.load(0);
  const initial = await journal.cursor();
  const id = crypto.randomUUID();
  await journal.append({
    seq: 1,
    time: Date.now(),
    id,
    entity: 'record',
    scope: 'private',
    strategy: 'mutable',
    kind: 'delta',
    deleted: false,
    local: true,
  });
  assert.deepEqual(await journal.changedIds(0), { complete: true, ids: [id] });
  const filename = 'changes-0.json';
  const text = await files.read('journal', filename);
  await files.write('journal', filename, text.replace('private', 'changed'));
  await journal.reload(1);
  assert.equal((await journal.changes(initial, () => true, 20)).reset, true);
  assert.deepEqual(await journal.changedIds(0), { complete: false, ids: [] });
  await files.close();
});

test('journal keeps its epoch for an oversized mutable delta', async () => {
  const files = createMemoryFiles();
  const journal = new Journal(files, { journalBytes: 64 * 1024 });
  await journal.load(0);
  const initial = await journal.cursor();
  const id = crypto.randomUUID();
  await journal.append({
    seq: 1,
    time: Date.now(),
    id,
    entity: 'record',
    scope: 'private',
    strategy: 'mutable',
    kind: 'delta',
    deleted: false,
    local: false,
    delta: { fields: { text: 'x'.repeat(4096) } },
  });
  assert.equal((await journal.cursor()).epoch, initial.epoch);
  const page = await journal.changes(initial, () => true, 20);
  assert.equal(page.reset, false);
  assert.equal(page.entries.length, 1);
  assert.equal(page.entries[0].id, id);
  assert.equal(Object.hasOwn(page.entries[0], 'delta'), false);
  await files.close();
});
