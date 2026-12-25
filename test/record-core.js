'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { readFile, writeFile } = require('node:fs/promises');
const path = require('node:path');
const { open, createMemoryFiles } = require('..');
const { Journal } = require('../lib/journal.js');
const { useTemp } = require('./utils/temp.js');
const { recordFolder, recordName } = require('./utils/layout.js');
const { recordSlot } = require('../lib/records.js');
const { revisionId, reconstruct } = require('../lib/revisions.js');
const { canonical } = require('../lib/format.js');
const { nodeFolder } = require('./utils/layout.js');

const cmp = (a, b) => Number(a > b) - Number(a < b);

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

  const envelopePath = path.join(root, recordFolder(id), recordName(id));
  const nodePath = path.join(root, nodeFolder(id), `${initial}.json`);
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
    if (name === recordName(id)) {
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

test('queries continue after an opaque cursor in default order', async (t) => {
  const fields = { kind: 'string' };
  const schema = { entities: { Story: { fields, indexes: ['kind'] } } };
  const storage = await open({ memory: true, schema });
  t.after(() => storage.close());
  const entity = 'Story';
  const names = ['d', 'b', 'c', 'a'];
  const idOf = (n) => `story ${n}`;
  for (const n of names) {
    const kind = n === 'c' ? 'other' : 'news';
    await storage.insert({ kind }, { entity, id: idOf(n) });
  }
  const physical = names
    .map(idOf)
    .sort((a, b) => cmp(recordSlot(a), recordSlot(b)));
  const page = (options) => storage.query({ entity, ...options });
  const ids = async (options) =>
    (await page(options)).items.map(({ id }) => id);
  const first = await page({ limit: 1 });
  assert.deepEqual(
    first.items.map(({ id }) => id),
    [physical[0]],
  );
  assert.equal(first.cursor, recordSlot(physical[0]));
  const { cursor } = first;
  assert.deepEqual(await ids({ cursor, limit: 1 }), [physical[1]]);
  const where = { kind: 'news' };
  const news = physical.filter((id) => id !== idOf('c'));
  assert.deepEqual(
    await ids({ cursor, where }),
    news.slice(news.indexOf(physical[0]) + 1),
  );
  await assert.rejects(ids({ cursor: 'bad-cursor' }), {
    name: 'TypeError',
    message: 'Invalid query cursor',
  });
  await assert.rejects(ids({ cursor: physical[0] }), {
    message: 'Invalid query cursor',
  });
  await assert.rejects(ids({ cursor: null }), {
    message: 'Invalid query cursor',
  });
  await assert.rejects(ids({ cursor, sort: 'kind' }), {
    name: 'TypeError',
    message: 'Query cursor requires the default order',
  });
});

test('indexed overflow preserves selective slot pages', async () => {
  const { runQuery, normalizeQuery } = require('../lib/query.js');
  const entity = 'Story';
  const idOf = (n) => `story ${n}`;
  const rows = [];
  for (let n = 10002; n > 0; n--) {
    const meta = { id: idOf(n), entity, deleted: false };
    rows.push({ meta, data: { kind: 'news', visible: n <= 2 } });
  }
  const { MemoryIndex, IndexSet } = require('../lib/indexes.js');
  const definition = {
    name: 'kind',
    entity,
    kind: 'value',
    fields: [['kind']],
  };
  const byId = new Map(rows.map((row) => [row.meta.id, row]));
  const source = {
    generation: () => 1,
    async *scan() {
      yield* rows;
    },
    getMany: (ids) => ids.map((id) => byId.get(id)),
  };
  const indexSet = new IndexSet([definition], new MemoryIndex(), source);
  const page = (cursor, limit = 1) =>
    runQuery(
      source,
      indexSet,
      normalizeQuery({
        entity,
        cursor,
        limit,
        where: { kind: 'news', visible: true },
      }),
    );
  const [low, high] = [idOf(1), idOf(2)].sort((a, b) =>
    cmp(recordSlot(a), recordSlot(b)),
  );
  const first = await page();
  assert.equal(first.items[0].id, low);
  assert.equal(first.cursor, recordSlot(low));
  assert.equal(first.total, null);
  assert.equal((await page(undefined, 3)).total, 2);
  const second = await page(first.cursor);
  assert.equal(second.items[0].id, high);
  const last = await page(second.cursor);
  assert.deepEqual(last.items, []);
  assert.equal(last.cursor, null);
});

test('concurrent view requests use one instance', async (t) => {
  const storage = await open({ memory: true });
  t.after(() => storage.close());
  const id = await storage.insert({ title: 'Original' });
  const [a, b] = await Promise.all([storage.record(id), storage.record(id)]);
  assert.equal(a, b);
});

test('async validation can read storage and reject a write', async (t) => {
  const id = '00000000-0000-7000-8000-000000000001';
  let reads = 0;
  const schema = { entities: { Note: { count: 'number' } } };
  const storage = await open({
    memory: true,
    schema,
    async validate(entity, value, previous) {
      if (previous) {
        assert.equal(await storage.has(id), true);
        reads++;
      }
      return value.count < 3;
    },
  });
  t.after(() => storage.close());
  await storage.insert({ count: 1 }, { entity: 'Note', id });
  await storage.update(id, { count: 2 });
  await assert.rejects(storage.update(id, { count: 3 }), { code: 'ESCHEMA' });
  assert.deepEqual(await storage.get(id), { count: 2 });
  assert.equal(reads, 2);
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
  const page = await journal.changes(initial, () => true, 20);
  assert.deepEqual(
    page.entries.map((entry) => entry.id),
    [id],
  );
  const filename = 'changes-0.json';
  const text = await files.read('journal', filename);
  await files.write('journal', filename, text.replace('private', 'changed'));
  await journal.reload(1);
  assert.equal((await journal.changes(initial, () => true, 20)).reset, true);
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

test('local writes refuse data that is not an object', async (t) => {
  const schema = {
    entities: {
      Mutable: { strategy: 'mutable' },
      Fixed: { strategy: 'immutable' },
      Draft: { strategy: 'versioned' },
    },
  };
  const storage = await open({ memory: true, schema });
  t.after(() => storage.close());
  const refused = { code: 'ESCHEMA', message: 'Record data must be an object' };
  for (const entity of Object.keys(schema.entities)) {
    const id = await storage.insert({ n: 1 }, { entity });
    const before = await storage.metadata(id);
    const fresh = `${entity}-fresh`;
    for (const data of [null, [1], 'text']) {
      const context = `${entity} ${JSON.stringify(data)}`;
      const writes = [
        () => storage.insert(data, { entity }),
        () => storage.insert(data, { entity, id: fresh }),
        () => storage.set(id, data),
        () => storage.set(fresh, data, { entity }),
        () => storage.update(id, data),
        () => storage.mutate([{ op: 'set', id, data }]),
      ];
      if (entity === 'Mutable') {
        writes.push(() => storage.swap(id, data));
        writes.push(() => storage.mutate([{ op: 'swap', id, data }]));
      }
      for (const write of writes) {
        await assert.rejects(write(), refused, context);
      }
      assert.deepEqual(await storage.metadata(id), before, context);
      assert.equal(await storage.has(fresh), false, context);
    }
  }
});

test('a field given as undefined is absent in every strategy', async (t) => {
  const schema = {
    entities: {
      Mutable: { strategy: 'mutable' },
      Draft: { strategy: 'versioned', sync: 'snapshot' },
      Log: { strategy: 'versioned' },
    },
  };
  const storage = await open({ memory: true, schema });
  t.after(() => storage.close());
  for (const entity of Object.keys(schema.entities)) {
    const id = await storage.insert({ a: 1, b: undefined }, { entity });
    assert.deepEqual(await storage.get(id), { a: 1 }, entity);
    await storage.set(id, { a: 2, c: 3, b: undefined });
    assert.deepEqual(await storage.get(id), { a: 2, c: 3 }, entity);
    await storage.mutate([{ op: 'set', id, data: { a: 4, d: undefined } }]);
    assert.deepEqual(await storage.get(id), { a: 4 }, entity);
    await storage.update(id, { a: undefined, e: 5 });
    assert.deepEqual(await storage.get(id), { e: 5 }, entity);
  }
});

test('fields named like Object methods are plain fields', async (t) => {
  const storage = await open({ memory: true });
  t.after(() => storage.close());
  const id = await storage.insert({ a: 1, toString: 'x' });
  await storage.set(id, { a: 2 });
  assert.deepEqual(await storage.get(id), { a: 2 });
  const view = await storage.record(id);
  const changes = [];
  view.on('change', (event) => changes.push(event));
  await storage.update(id, { valueOf: undefined, hasOwnProperty: 3, a: 5 });
  assert.deepEqual(await storage.get(id), { a: 5, hasOwnProperty: 3 });
  await storage.update(id, { toString: 'y', hasOwnProperty: undefined });
  assert.deepEqual(await storage.get(id), { a: 5, toString: 'y' });
  assert.equal(changes.length, 2);
});

test('a delta replays in one copy of the state it changes', async () => {
  const identity = { id: 'wide', entity: 'Document', scope: 'default' };
  const value = {};
  for (let i = 0; i < 2000; i++) value[`k${i}`] = { n: i };
  const data = { present: true, value };
  const snapshot = { parents: [], kind: 'snapshot', schema: 1, depth: 0, data };
  const base = await revisionId(identity, snapshot);
  const added = { n: 0 };
  const ops = [[['value', 'k1']], [['value', 'k2', 'n']]];
  for (let i = 0; i < 6000; i++) {
    ops.push([['value', 'z'], added], [['value', 'z']]);
  }
  ops.push([['value', 'z'], added], [['value', 'z', 'n'], 1]);
  const parents = [base];
  const delta = { parents, kind: 'delta', schema: 1, depth: 1, data: ops };
  const head = await revisionId(identity, delta);
  const nodes = new Map([
    [base, snapshot],
    [head, delta],
  ]);
  const before = canonical([snapshot, delta]);
  const start = performance.now();
  const state = await reconstruct(head, async (hash) => nodes.get(hash));
  // A copy for each removal takes over two seconds
  assert.ok(performance.now() - start < 1000);
  const expected = { ...value, k2: {}, z: { n: 1 } };
  delete expected.k1;
  assert.deepEqual(state, { present: true, value: expected });
  assert.equal(canonical([snapshot, delta]), before);
});

test('a record is stored as the canonical text of its state', async (t) => {
  const files = createMemoryFiles();
  const schema = { entities: { Doc: { strategy: 'mutable' } } };
  const storage = await open({ files, schema });
  t.after(() => storage.close());
  const data = { b: 1, 10: 'x', 9: 'y', a: { d: 1, c: 2 } };
  const id = await storage.insert(data, { entity: 'Doc' });
  const slot = recordSlot(id);
  const text = await files.read(`records/${slot.slice(0, 2)}`, `${slot}.json`);
  const { state } = JSON.parse(text);
  assert.ok(text.endsWith(`"state":${canonical(state)}}`));
  assert.deepEqual(await storage.get(id), data);
});
