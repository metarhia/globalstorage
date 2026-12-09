'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { open, Storage, createMemoryFiles, Permissions } = require('..');
const { useTemp } = require('./utils/temp.js');
const { recordFolder, recordName } = require('./utils/layout.js');
const { nodesFrom } = require('./utils/pages.js');

const mockSchema = {
  entities: {
    Post: { title: 'string', content: 'string', author: '?Author' },
    Author: { name: 'string', email: 'string' },
    Comment: { text: 'string', post: '?Post', author: '?Author' },
  },
};

const memoryStorage = async (t, schema) => {
  const storage = await open({ memory: true, schema });
  t.after(() => storage.close());
  return storage;
};

test('Storage rejects a tampered authoritative body read', async (t) => {
  const root = path.join(await useTemp(t), 'created');
  const storage = await open({ path: root });
  const id = await storage.insert({ ok: true });
  await storage.insert({ other: true });
  await storage.close();
  const target = path.join(root, recordFolder(id), recordName(id));
  const envelope = JSON.parse(await fs.readFile(target, 'utf8'));
  envelope.state = {};
  await fs.writeFile(target, JSON.stringify(envelope));
  const reopened = await open({ path: root });
  t.after(() => reopened.close());
  await assert.rejects(reopened.get(id), { code: 'ECORRUPT' });
});

test('mutate reports the committed prefix on an invalid command', async (t) => {
  const db = await memoryStorage(t);
  const insert = { op: 'insert', id: 'first', data: { n: 1 } };
  const commands = [insert, { op: 'typo' }, { op: 'delete', id: 'first' }];
  const error = await db.mutate(commands).catch((cause) => cause);
  assert.ok(error instanceof TypeError);
  assert.equal(error.message, 'Unknown mutation typo');
  const { revision } = await db.metadata('first');
  assert.deepEqual(error.completed, [{ id: 'first', revision }]);
  assert.deepEqual(await db.get('first'), { n: 1 });
});

test('an ended subscription leaves the others alone', async (t) => {
  const storage = await memoryStorage(t);
  const id = await storage.insert({ n: 0 });
  const seen = [];
  const listener = ({ delta }) => seen.push(delta.n);
  const first = storage.subscribe(id, listener);
  first();
  const second = storage.subscribe(id, listener);
  first();
  await storage.update(id, { n: 1 });
  // One call per event, until both subscriptions of the listener ended
  const third = storage.subscribe(id, listener);
  await storage.update(id, { n: 2 });
  second();
  second();
  await storage.update(id, { n: 3 });
  third();
  await storage.update(id, { n: 4 });
  assert.deepEqual(seen, [1, 2, 3]);
});

test('failing view listeners reach the error event', async (t) => {
  const storage = await memoryStorage(t);
  const errors = [];
  storage.on('error', ({ message }) => errors.push(message));
  const view = await storage.record(await storage.insert({ n: 0 }));
  view.on('change', () => {
    throw new Error('sync');
  });
  view.on('change', async () => {
    throw new Error('async');
  });
  await storage.update(view.id, { n: 1 });
  await new Promise(setImmediate);
  assert.deepEqual(errors, ['sync', 'async']);
});

test('writes refuse amounts and fields they cannot keep', async (t) => {
  const storage = await memoryStorage(t);
  const id = await storage.insert({ n: 5 });
  for (const amount of ['1', 0.5]) {
    await assert.rejects(storage.increment(id, 'n', amount), TypeError);
  }
  const data = JSON.parse('{"a":1,"__proto__":{"b":2}}');
  await assert.rejects(storage.insert(data), TypeError);
  await assert.rejects(storage.set(id, data), TypeError);
  assert.deepEqual(await storage.get(id), { n: 5 });
});

test('CRUD and compare-and-swap commit matching changes', async (t) => {
  const storage = await memoryStorage(t);
  const id = await storage.insert({ a: 1, b: 2, tags: ['x'] });
  const deltas = [];
  const release = storage.subscribe(id, ({ delta }) => deltas.push(delta));
  await storage.set(id, { a: 1, tags: ['x', 'y'] });
  await storage.update(id, { a: 2 });
  assert.equal(await storage.swap(id, { a: 3 }, { a: 2 }), true);
  assert.equal(await storage.swap(id, { a: 4 }, { a: 1 }), false);
  assert.deepEqual(await storage.get(id), { a: 3, tags: ['x', 'y'] });
  assert.deepEqual(deltas, [{ b: null, tags: ['x', 'y'] }, { a: 2 }, { a: 3 }]);
  release();
  await assert.rejects(storage.update(crypto.randomUUID(), { x: 1 }), {
    code: 'ENOTFOUND',
  });
  assert.equal(await storage.has(id), true);
  await storage.delete(id);
  assert.equal(await storage.has(id), false);
  assert.equal(await storage.get(id), null);
});

test('collections scope CRUD and derive record type', async (t) => {
  const storage = await memoryStorage(t, mockSchema);
  const author = await storage.Author.insert({
    name: 'Jane',
    email: 'jane@example.com',
  });
  const post = await storage.Post.insert({
    title: 'Draft',
    content: 'Body',
    author: author.id,
  });
  const comment = await storage.Comment.insert({
    text: 'Great post!',
    post: post.id,
    author: author.id,
  });
  assert.equal(post.$type, 'Post');
  assert.equal((await storage.get(post.id)).$type, undefined);
  assert.equal((await storage.Post.record(post.id)).id, post.id);
  assert.equal(await storage.Post.get(author.id), null);
  assert.equal(await storage.Post.delete(author.id), false);
  await assert.rejects(
    storage.Post.update(author.id, { title: 'Wrong collection' }),
    {
      code: 'EENTITY',
    },
  );
  await storage.Post.update(post.id, { title: 'Published' });
  assert.deepEqual(await storage.Post.get(post.id), {
    title: 'Published',
    content: 'Body',
    author: author.id,
  });
  assert.equal((await storage.Comment.get(comment.id)).post, post.id);
  assert.equal(await storage.Comment.delete(comment.id), true);
  assert.equal(await storage.Comment.has(comment.id), false);
});

test('Map schemas enumerate lazy one and many references', async (t) => {
  const schema = {
    entities: new Map([
      ['Author', { fields: { name: { type: 'string' } } }],
      [
        'Chat',
        {
          fields: {
            name: 'string',
            owner: { one: 'Author' },
            members: { many: 'Author' },
          },
        },
      ],
    ]),
  };
  const storage = await memoryStorage(t, schema);
  assert.deepEqual(storage.entity('Chat').references, ['owner', 'members']);
  assert.deepEqual(storage.entity('Author').references, []);
  const author = await storage.Author.insert({ name: 'Ann' });
  const chat = await storage.Chat.insert({
    name: author.id,
    owner: author.id,
    members: [author.id],
  });
  assert.equal(chat.name, author.id);
  assert.equal((await chat.owner.record()).name, 'Ann');
  assert.equal((await chat.members[0].record()).id, author.id);
  await author.delete();
  assert.equal(await chat.owner.record(), null);
});

test('Record save emits one committed change', async (t) => {
  const storage = await memoryStorage(t, mockSchema);
  const post = await storage.Post.insert({ title: 'Draft', content: 'Body' });
  const changes = [];
  post.on('change', (event) => changes.push(event));
  post.title = 'Published';
  assert.deepEqual(post.delta(), { title: 'Published' });
  assert.equal(changes.length, 0);
  const revision = await post.save();
  assert.equal(post.revision, revision);
  assert.equal(changes.length, 1);
  assert.deepEqual(changes[0].delta, { title: 'Published' });
  assert.deepEqual(post.delta(), {});
  assert.equal((await storage.Post.get(post.id)).title, 'Published');
});

test('a scan retries after a writer commits between batches', async (t) => {
  const files = createMemoryFiles();
  const started = Promise.withResolvers();
  const readFolder = async (folder) => {
    const listing = await files.readFolder(folder);
    if (!folder.startsWith('records/')) return listing;
    const read = (name) => {
      started.resolve();
      return listing.read(name);
    };
    return { ...listing, read };
  };
  const db = await open({ files: { ...files, readFolder }, cacheEntries: 0 });
  t.after(() => db.close());
  for (let i = 0; i < 80; i++) await db.insert({ i });
  const reading = db.query({ entity: 'record' });
  await started.promise;
  const id = await db.insert({ i: 80 });
  const page = await reading;
  assert.equal(page.generation, db.generation);
  assert.equal(page.items.length, 81);
  assert.equal(page.items.filter((item) => item.id === id).length, 1);
});

test(
  'query authorizes rows outside the native read lock and rechecks generation',
  { timeout: 3000 },
  async () => {
    const storage = await open({ memory: true });
    try {
      const id = await storage.insert({ value: 1 });
      let changed = false;
      const permit = async (meta) => {
        if (!changed) {
          changed = true;
          await storage.update(meta.id, { value: 2 });
        }
        return (await storage.get(meta.id)).value === 2;
      };
      const { items, truncated } = await storage.query(
        { entity: 'record' },
        { permit },
      );
      assert.equal(truncated, false);
      assert.equal(items.length, 1);
      assert.equal(items[0].id, id);
      assert.equal(items[0].data.value, 2);
    } finally {
      await storage.close();
    }
  },
);

test('upgrading a mutable deletion keeps its timestamp', async (t) => {
  const schema = (version) => ({
    entities: { Note: { strategy: 'mutable', version } },
  });
  const path = await useTemp(t);
  const source = await open({ path, schema: schema(1) });
  const id = await source.insert({ value: 1 }, { entity: 'Note' });
  await source.delete(id);
  const access = Permissions.local([{ read: true }]);
  const before = await source.sync.exportPage(null, { access });
  await source.close();
  const db = await open({ path, schema: schema(2) });
  t.after(() => db.close());
  const step = { from: 1, to: 2, transform: assert.fail };
  assert.equal(await db.upgrade('Note', step), 1);
  assert.equal(await db.upgrade('Note', step), 0);
  const after = await db.sync.exportPage(null, { access });
  assert.deepEqual(after.records[0].state, before.records[0].state);
  assert.equal((await db.metadata(id)).schema, 2);
  assert.equal(await db.get(id), null);
  await db.set(id, { value: 2 });
  assert.deepEqual(await db.get(id), { value: 2 });
});

test('schema upgrades publish equal values and retain history', async (t) => {
  const root = await useTemp(t);
  const strategies = ['mutable', 'versioned', 'immutable'];
  const schema = (version) => ({
    entities: Object.fromEntries(
      strategies.map((strategy) => [strategy, { version, strategy }]),
    ),
  });
  const source = await open({ path: root, schema: schema(1) });
  const ids = new Map();
  for (const entity of strategies) {
    ids.set(entity, await source.insert({ value: 1 }, { entity }));
  }
  const draft = ids.get('versioned');
  const [oldHead] = await source.heads(draft);
  await source.close();
  const store = await open({ path: root, schema: schema(2) });
  const peer = await open({ memory: true, schema: schema(2) });
  t.after(() => Promise.all([store.close(), peer.close()]));
  for (const [entity, id] of ids) {
    await assert.rejects(store.set(id, { value: 1 }), { code: 'ESCHEMA' });
    const previous = await store.metadata(id);
    const migration = { from: 1, to: 2, transform: (data) => data };
    assert.equal(await store.upgrade(entity, migration), 1);
    assert.equal(await store.upgrade(entity, migration), 0);
    const current = await store.metadata(id);
    assert.equal(current.schema, 2);
    assert.notEqual(current.revision, previous.revision);
  }
  const [head] = await store.heads(draft);
  assert.notEqual(head, oldHead);
  const access = Permissions.local([{ read: true, write: true }]);
  let cursor = null;
  for (;;) {
    const page = await store.sync.exportPage(cursor, { access });
    await peer.sync.importPage(page.records, {
      access,
      revisionNodes: nodesFrom(store, access),
    });
    if (!page.more) break;
    cursor = page.cursor;
  }
  for (const db of [store, peer]) {
    const old = await db.readRecord(draft, { revision: oldHead });
    assert.deepEqual(old.data, { value: 1 });
    assert.equal(old.schema, 1);
    for (const id of ids.values()) {
      assert.equal((await db.readRecord(id)).schema, 2);
    }
  }
});

test('writes reuse unique keys when IndexedDB cannot open', async (t) => {
  const fail = () => {
    const request = { error: new Error('IndexedDB unavailable') };
    queueMicrotask(() => request.onerror());
    return request;
  };
  const property = Object.getOwnPropertyDescriptor(globalThis, 'indexedDB');
  Object.defineProperty(globalThis, 'indexedDB', {
    configurable: true,
    value: { open: fail, deleteDatabase: fail },
  });
  t.after(() => {
    if (property) Object.defineProperty(globalThis, 'indexedDB', property);
    else Reflect.deleteProperty(globalThis, 'indexedDB');
  });
  let lists = 0;
  const memory = createMemoryFiles();
  const files = {
    ...memory,
    indexedDB: true,
    readFolder(folder) {
      if (folder.startsWith('records/')) lists++;
      return memory.readFolder(folder);
    },
  };
  const schema = {
    entities: {
      Note: { indexes: [{ fields: ['slug'], unique: true }] },
    },
  };
  const storage = await open({ files, schema });
  t.after(() => storage.close());
  const entity = 'Note';
  await storage.insert({ slug: 'a' }, { entity });
  const initial = lists;
  assert.ok(initial > 0);
  await storage.insert({ slug: 'b' }, { entity });
  await assert.rejects(storage.insert({ slug: 'a' }, { entity }), {
    code: 'EUNIQUE',
  });
  assert.equal(lists, initial);
});

test('storage owns a supplied filesystem until it closes', async () => {
  let closed = 0;
  const files = {
    ...createMemoryFiles(),
    close: async () => {
      closed++;
    },
  };
  const owner = await open({ files });
  const other = new Storage(files, {});
  const controller = owner.sync;
  assert.equal(controller, owner.sync);
  assert.throws(() => other.sync, /closed/);
  assert.equal(await owner.open(), owner);
  await assert.rejects(open({ files }), { code: 'EBUSY' });
  await assert.rejects(other.open(), { code: 'EBUSY' });
  assert.throws(() => other.sync, /closed/);
  await other.close();
  assert.equal(closed, 0);
  const id = await owner.insert({ owned: true });
  assert.deepEqual(await owner.get(id), { owned: true });
  await owner.close();
  await assert.rejects(controller.attach({}), /closed/);
  await assert.rejects(controller.exchange({}), /closed/);
  const next = await open({ files });
  assert.deepEqual(await next.get(id), { owned: true });
  await next.close();
  assert.equal(closed, 2);
});

test('concurrent close waits for an active native reader', async () => {
  const base = createMemoryFiles();
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  let waiting = false;
  const files = {
    ...base,
    lock: (key, mode, run, options) =>
      base.lock(
        key,
        mode,
        async () => {
          if (waiting && mode === 'shared') {
            entered.resolve();
            await release.promise;
          }
          return run();
        },
        options,
      ),
  };
  const db = await open({ files });
  const id = await db.insert({ n: 1 });
  waiting = true;
  const reading = db.get(id);
  await entered.promise;
  const closed = db.close();
  assert.equal(closed, db.close());
  release.resolve();
  assert.deepEqual(await reading, { n: 1 });
  await closed;
  await assert.rejects(db.get(id), /closed/);
});

test('interrupted commits recover once', async (t) => {
  const base = createMemoryFiles();
  let failAt = '';
  const files = {
    ...base,
    async write(folder, name, ...args) {
      if (failAt && `${folder}/${name}`.startsWith(failAt)) {
        failAt = '';
        throw new DOMException('Store is full', 'QuotaExceededError');
      }
      return base.write(folder, name, ...args);
    },
  };
  const schema = {
    entities: { Note: { fields: {}, indexes: ['count'] } },
  };
  const db = await open({ files, schema });
  t.after(() => db.close());
  const id = await db.insert({ count: 0 }, { entity: 'Note' });
  const view = await db.record(id);
  const generations = [];
  const changes = [];
  db.on('recover', (event) => generations.push(event.generation));
  view.on('change', (event) => changes.push(event));
  const query = (count) => db.query({ entity: 'Note', where: { count } });
  assert.equal((await query(0)).items[0].id, id);
  for (const [stage, count] of [
    ['records/', 0],
    ['journal', 1],
  ]) {
    failAt = stage;
    const failed = db.update(id, { count: 1 });
    const pending = db.update(id, { count: 99 });
    await Promise.all([
      assert.rejects(failed, { name: 'QuotaExceededError' }),
      assert.rejects(pending, { code: 'ERECOVER' }),
    ]);
    if (count === 1) {
      failAt = 'journal/epoch.json';
      await assert.rejects(db.get(id), { name: 'QuotaExceededError' });
      assert.equal(view.count, 0);
      assert.deepEqual(generations, []);
    }
    assert.deepEqual(await db.get(id), { count });
    assert.equal((await db.validate()).valid, true);
  }
  assert.deepEqual(generations, [db.generation]);
  assert.equal(view.count, 1);
  assert.equal(changes.length, 1);
  assert.equal(changes[0].origin, 'recovery');
  assert.equal((await query(0)).items.length, 0);
  assert.equal((await query(1)).items[0].id, id);
  const stable = db.generation;
  await db.update(id, { count: 1 });
  assert.equal(db.generation, stable);
  await db.update(id, { count: 2 });
  assert.deepEqual(await db.get(id), { count: 2 });
});

test('recovered eviction retires a view across entity reuse', async (t) => {
  const base = createMemoryFiles();
  let fail = false;
  const files = {
    ...base,
    async write(folder, name, ...args) {
      if (fail && folder === 'journal') {
        fail = false;
        throw new DOMException('Store is full', 'QuotaExceededError');
      }
      return base.write(folder, name, ...args);
    },
  };
  const schema = {
    entities: { Note: { fields: {} }, Draft: { strategy: 'versioned' } },
  };
  const db = await open({ files, schema });
  t.after(() => db.close());
  const old = await db.Note.insert({ title: 'old' }, { sync: 'local' });
  const { id } = old;
  const deletions = [];
  old.on('delete', (event) => deletions.push(event));

  fail = true;
  await assert.rejects(db.evict(id), { name: 'QuotaExceededError' });
  assert.equal(await db.has(id), false);
  assert.equal(old.isDeleted, true);
  assert.equal(deletions.length, 1);
  assert.equal(deletions[0].origin, 'recovery');
  const current = await db.Draft.insert({ title: 'new' }, { id });
  assert.equal(current.entity, 'Draft');
  assert.equal(old.isDeleted, true);
  await old.refresh();
  assert.deepEqual(old.data(), {});

  const [head] = await db.heads(id);
  await db.update(id, { title: 'left' });
  await db.update(id, { title: 'right' }, { parents: [head] });
  await assert.rejects(current.refresh(), { code: 'ECONFLICT' });
  await old.refresh();
  assert.equal(old.isDeleted, true);
  assert.equal(deletions.length, 1);
});

test('delayed refresh preserves newer view changes', async (t) => {
  const base = createMemoryFiles();
  let hold;
  const files = {
    ...base,
    async lock(key, mode, operation, options) {
      const pending = mode === 'shared' && key === 'records' ? hold : null;
      if (pending) hold = null;
      const result = await base.lock(key, mode, operation, options);
      if (pending) {
        pending.read.resolve();
        await pending.release.promise;
      }
      return result;
    },
  };
  const db = await open({ files });
  t.after(() => db.close());
  const id = await db.insert({ value: 1 });
  const view = await db.record(id);
  const writes = [() => db.update(id, { value: 2 }), () => db.delete(id)];
  for (const write of writes) {
    const read = Promise.withResolvers();
    const release = Promise.withResolvers();
    hold = { read, release };
    const refresh = view.refresh();
    await read.promise;
    try {
      await write();
    } finally {
      release.resolve();
    }
    await refresh;
    const data = await db.get(id);
    assert.deepEqual(view.data(), data ?? {});
  }
  assert.equal(view.isDeleted, true);
});

test('a re-created mutable record starts without deleted fields', async (t) => {
  const storage = await memoryStorage(t);
  const peer = await memoryStorage(t);
  const access = Permissions.local([{ read: true, write: true }]);
  const id = await storage.insert({ a: 1, b: 2 });
  await storage.increment(id, 'n', 5);
  await storage.delete(id);
  await storage.set(id, { a: 5 });
  assert.deepEqual(await storage.get(id), { a: 5 });
  await storage.delete(id);
  await storage.insert({ c: 3 }, { id });
  await storage.increment(id, 'n', 2);
  assert.deepEqual(await storage.get(id), { c: 3, n: 2 });
  await storage.delete(id);
  await storage.set(id, { d: 4 });
  assert.deepEqual(await storage.get(id), { d: 4 });
  const page = await storage.sync.exportPage(null, { access });
  await peer.sync.importPage(page.records, { access });
  assert.deepEqual(await peer.get(id), { d: 4 });
});

test('undeclared fields keep the CRDT kind they have', async (t) => {
  const storage = await memoryStorage(t);
  const id = await storage.insert({ n: 1, title: 'A' });
  await storage.increment(id, 'n', 2);
  assert.deepEqual(await storage.get(id), { n: 3, title: 'A' });
  await storage.increment(id, 'c', 2);
  await storage.update(id, { c: 10 });
  await storage.increment(id, 'c', 1);
  assert.deepEqual(await storage.get(id), { n: 3, title: 'A', c: 11 });
  await storage.set(id, { n: 4, title: 'B', c: 7 });
  assert.deepEqual(await storage.get(id), { n: 4, title: 'B', c: 7 });
  await assert.rejects(storage.increment(id, 'title', 1), {
    code: 'ESCHEMA',
  });
});

test('upgrade skips competing heads and reports them', async (t) => {
  const root = await useTemp(t);
  const schema = (version) => ({
    entities: { Draft: { version, strategy: 'versioned' } },
  });
  const source = await open({ path: root, schema: schema(1) });
  const entity = 'Draft';
  const forked = await source.insert({ value: 1 }, { entity });
  const plain = await source.insert({ value: 2 }, { entity });
  const [base] = await source.heads(forked);
  await source.update(forked, { value: 3 });
  await source.update(forked, { value: 4 }, { parents: [base] });
  await source.close();
  const store = await open({ path: root, schema: schema(2) });
  t.after(() => store.close());
  const migration = { from: 1, to: 2, transform: (data) => data };
  await assert.rejects(store.upgrade(entity, migration), {
    code: 'ECONFLICT',
    count: 1,
    conflicts: [forked],
  });
  assert.equal((await store.metadata(plain)).schema, 2);
  assert.equal((await store.metadata(forked)).schema, 1);
});

test('argument errors reject the returned promise', async (t) => {
  const storage = await memoryStorage(t);
  const id = await storage.insert({ a: 1 });
  await assert.rejects(storage.setPolicy(id, 'bogus'), TypeError);
  await assert.rejects(storage.joinDelta(id, {}, {}), { code: 'ESCHEMA' });
});

test('a persistent root is located only by path', async (t) => {
  await assert.rejects(open({ path: '' }), /needs a path/);
  const root = await useTemp(t);
  const previous = process.cwd();
  process.chdir(root);
  t.after(() => process.chdir(previous));
  const storage = await open({ name: 'library' });
  await storage.close();
  assert.deepEqual(await fs.readdir(root), ['gs']);
});
