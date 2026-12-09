'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { setTimeout: sleep } = require('node:timers/promises');

const { open, generateKeys, createMemoryFiles, Permissions } = require('..');
const { SYNC_STORAGE } = require('../lib/sync.js');

const CHANGED = { code: 'ECONFLICT', message: 'Conflict changed' };
const NOT_APPLICABLE = { code: 'EINVALID' };

const pageOf = (options) => ({ strategy: 'versioned', ...options });
const entities = {
  Page: pageOf(),
  Kept: pageOf({ conflicts: 'keep-both' }),
  Custom: pageOf({ conflicts: { custom: 'longest' } }),
  Broken: pageOf({ conflicts: { custom: 'broken' } }),
  Slow: pageOf({ conflicts: { custom: 'slow' } }),
  Doc: pageOf({ sync: 'snapshot' }),
  Audited: pageOf(),
  Secret: pageOf({ encrypt: 'data' }),
  Card: { fields: { title: 'string' } },
};

const byLength = (a, b) => b.length - a.length || a.localeCompare(b);

// Deterministic: each changed field, and the longer title of the two
const longest = ({ heads, base }) => {
  const value = { ...base.value };
  for (const head of heads) {
    for (const [key, field] of Object.entries(head.value)) {
      if (field !== base.value[key]) value[key] = field;
    }
  }
  const titles = heads.map((head) => head.value.title);
  value.title = titles.toSorted(byLength)[0];
  return { value };
};

const openStorage = async (t, options = {}) => {
  const resolvers = {
    longest,
    broken: () => ({ value: undefined }),
    slow: async (input) => {
      await sleep(100);
      return longest(input);
    },
  };
  const db = await open({
    memory: true,
    schema: { entities },
    resolvers,
    ...options,
  });
  t.after(() => db.close());
  return db;
};

// A session opened on { title: 'a', body: 'x' }, then another write of
// `other` to the head, then the session's write of `mine`
const branch = async (db, entity, mine, other) => {
  const id = await db.insert({ title: 'a', body: 'x' }, { entity });
  const session = await db.edit(id);
  await db.update(id, other);
  await db.update(id, mine, { edit: session.session });
  return { id, session };
};

const parentsOf = async (db, id, hash) => {
  const history = await db.describeHistory(id);
  return history.order.includes(hash);
};

test('an edit branch merges compatible changes at once', async (t) => {
  const db = await openStorage(t);
  const changes = [];
  const conflicts = [];
  db.on('change', (event) => changes.push(event));
  db.on('conflict', (event) => conflicts.push(event));
  const { id, session } = await branch(
    db,
    'Page',
    { title: 'b' },
    { body: 'y' },
  );
  const meta = await db.metadata(id);
  assert.equal(meta.heads.length, 1);
  assert.deepEqual(await db.get(id), { title: 'b', body: 'y' });
  assert.deepEqual(session.base, meta.heads);
  assert.equal(conflicts.length, 0);
  assert.equal(changes.length, 3);
  assert.deepEqual((await db.conflicts()).items, []);
  // The same branch made with explicit parents and merged by hand gives
  // the same revision: one merge rule
  const other = await openStorage(t);
  await other.insert({ title: 'a', body: 'x' }, { id, entity: 'Page' });
  const [root] = (await other.metadata(id)).heads;
  await other.update(id, { body: 'y' });
  await other.set(id, { title: 'b', body: 'x' }, { parents: [root] });
  const [left, right] = (await other.metadata(id)).heads;
  const merged = await other.merge(id, left, right);
  assert.deepEqual(meta.heads, [merged.hash]);
});

test('a merged edit write publishes the merged state', async (t) => {
  const db = await open({
    memory: true,
    schema: {
      entities: { Note: { strategy: 'versioned', indexes: ['title'] } },
    },
  });
  t.after(() => db.close());
  const changes = [];
  db.on('change', (event) => changes.push(event));
  const { id } = await branch(db, 'Note', { title: 'b' }, { body: 'y' });
  assert.deepEqual(changes.at(-1).delta, { title: 'b', body: 'y' });
  const query = { entity: 'Note', where: { title: 'b' } };
  const { items } = await db.query(query);
  assert.deepEqual(
    items.map((item) => item.id),
    [id],
  );
});

test('an incompatible edit branch is a described conflict', async (t) => {
  const db = await openStorage(t);
  const events = [];
  db.on('conflict', (event) => events.push(event));
  const { id, session } = await branch(
    db,
    'Page',
    { title: 'b' },
    { title: 'c' },
  );
  const meta = await db.metadata(id);
  assert.equal(meta.heads.length, 2);
  const [mine] = session.base;
  const descriptor = await db.conflict(id);
  assert.equal(descriptor.reason, 'conflict');
  assert.deepEqual(descriptor.paths, [['title']]);
  assert.deepEqual(descriptor.base.value, { title: 'a', body: 'x' });
  assert.deepEqual(descriptor.merged, { title: 'a', body: 'x' });
  const origins = descriptor.heads.map((head) => [head.revision, head.origin]);
  assert.deepEqual(new Map(origins).get(mine), 'local');
  assert.deepEqual(events, [
    {
      id,
      entity: 'Page',
      scope: 'default',
      key: descriptor.key,
      stale: false,
    },
  ]);
  const { items } = await db.conflicts({ entity: 'Page' });
  assert.deepEqual(
    items.map((item) => [item.id, item.key, item.kept]),
    [[id, descriptor.key, false]],
  );
  assert.deepEqual((await db.conflicts({ entity: 'Card' })).items, []);
  // A stale decision writes nothing
  const stale = { key: 'f'.repeat(64), strategy: 'manual', value: {} };
  await assert.rejects(db.resolve(id, stale), CHANGED);
  assert.deepEqual(await db.metadata(id), meta);
  await assert.rejects(
    db.resolve(id, { key: descriptor.key, strategy: 'automatic' }),
    { code: 'ECONFLICT', message: 'Conflict cannot be merged automatically' },
  );
  await assert.rejects(
    db.resolve(id, { key: descriptor.key, strategy: 'prefer-remote' }),
    NOT_APPLICABLE,
  );
  await assert.rejects(
    db.resolve(id, { key: descriptor.key, strategy: 'prefer-authority' }),
    NOT_APPLICABLE,
  );
  const kept = await db.resolve(id, {
    key: descriptor.key,
    strategy: 'keep-both',
  });
  assert.equal(kept, null);
  assert.equal((await db.conflicts()).items[0].kept, true);
  assert.equal((await db.conflict(id)).kept, true);
  const head = await db.resolve(id, {
    key: descriptor.key,
    strategy: 'prefer-local',
  });
  const resolved = await db.metadata(id);
  assert.deepEqual(resolved.heads, [head]);
  assert.deepEqual(await db.get(id), { title: 'b', body: 'x' });
  assert.ok(await parentsOf(db, id, meta.heads[0]));
  assert.equal(await db.conflict(id), null);
  assert.deepEqual((await db.conflicts()).items, []);
  await assert.rejects(
    db.resolve(id, { key: descriptor.key, strategy: 'manual', value: {} }),
    CHANGED,
  );
});

test('manual and preferred resolutions write on the heads', async (t) => {
  const db = await openStorage(t);
  const { id } = await branch(
    db,
    'Audited',
    { title: 'b', n: 1 },
    { title: 'c' },
  );
  const { key, heads } = await db.conflict(id);
  await assert.rejects(db.resolve(id, { key, strategy: 'manual' }), {
    name: 'TypeError',
  });
  await assert.rejects(db.resolve(id, { key, strategy: 'unknown' }), {
    name: 'TypeError',
  });
  const remote = heads.find((head) => head.origin !== 'local');
  const head = await db.resolve(id, {
    key,
    strategy: 'prefer-remote',
    prefer: remote.revision,
  });
  assert.deepEqual(await db.get(id), { title: 'c', body: 'x', n: 1 });
  const meta = await db.metadata(id);
  assert.deepEqual(meta.heads, [head]);
  assert.equal((await db.validate()).valid, true);
  const second = await branch(db, 'Page', { title: 'b' }, { title: 'c' });
  const conflict = await db.conflict(second.id);
  await db.resolve(second.id, {
    key: conflict.key,
    strategy: 'manual',
    value: { title: 'd' },
  });
  assert.deepEqual(await db.get(second.id), { title: 'd' });
  const card = await db.insert({ title: 'a' }, { entity: 'Card' });
  assert.equal(await db.conflict(card), null);
  await assert.rejects(db.resolve(card, { key, strategy: 'manual' }), {
    code: 'EVERSIONED',
  });
});

test('a resolution never writes a record without data', async (t) => {
  const db = await openStorage(t);
  const { id } = await branch(db, 'Page', { title: 'b' }, { title: 'c' });
  const { key, heads } = await db.conflict(id);
  for (const value of [null, 5]) {
    await assert.rejects(db.resolve(id, { key, strategy: 'manual', value }), {
      code: 'ESCHEMA',
    });
  }
  assert.equal((await db.conflict(id)).heads.length, heads.length);
});

test('keep-both merges only identical states', async (t) => {
  const db = await openStorage(t);
  const same = await branch(db, 'Kept', { title: 'b' }, { title: 'b' });
  assert.equal((await db.metadata(same.id)).heads.length, 1);
  const apart = await branch(db, 'Kept', { title: 'b' }, { body: 'y' });
  assert.equal((await db.metadata(apart.id)).heads.length, 2);
  const descriptor = await db.conflict(apart.id);
  assert.equal(descriptor.reason, '');
  assert.deepEqual(descriptor.merged, { title: 'b', body: 'y' });
  await db.resolve(apart.id, { key: descriptor.key, strategy: 'automatic' });
  assert.deepEqual(await db.get(apart.id), { title: 'b', body: 'y' });
});

test('a custom resolver runs outside every lock', async (t) => {
  const calls = [];
  const storage = { db: null };
  // A read inside the resolver would wait forever under the write lock
  const resolvers = {
    longest: async (input) => {
      calls.push(Object.isFrozen(input) && Object.isFrozen(input.heads));
      await storage.db.metadata(input.id);
      return longest(input);
    },
    broken: () => ({ value: undefined }),
    slow: () => null,
  };
  const db = await openStorage(t, { resolvers });
  storage.db = db;
  const errors = [];
  db.on('error', (error) => errors.push(error));
  const id = await db.insert({ title: 'a', body: 'x' }, { entity: 'Custom' });
  const session = await db.edit(id);
  await db.update(id, { title: 'ccc' });
  await db.update(id, { title: 'bb', body: 'y' }, { edit: session.session });
  assert.deepEqual(await db.get(id), { title: 'ccc', body: 'y' });
  assert.deepEqual(calls, [true]);
  const broken = await branch(db, 'Broken', { title: 'b' }, { title: 'c' });
  assert.equal((await db.metadata(broken.id)).heads.length, 2);
  assert.equal(errors.length, 1);
  assert.equal(errors[0].cause.name, 'TypeError');
  assert.equal(errors[0].id, broken.id);
  assert.equal(errors[0].entity, 'Broken');
});

test('a validator that refuses the merge leaves both heads', async (t) => {
  const validate = (entity, data) => data.body !== 'y' || data.title !== 'b';
  const db = await openStorage(t, { validate });
  const errors = [];
  db.on('error', (error) => errors.push(error));
  const { id } = await branch(db, 'Page', { title: 'b' }, { body: 'y' });
  assert.equal((await db.metadata(id)).heads.length, 2);
  assert.equal(errors[0].code, 'ESCHEMA');
  assert.equal(errors[0].id, id);
  assert.equal(errors[0].entity, 'Page');
  const custom = await branch(db, 'Custom', { title: 'bb' }, { title: 'c' });
  assert.deepEqual(await db.get(custom.id), { title: 'bb', body: 'x' });
});

test('snapshot conflicts resolve into authored versions', async (t) => {
  const db = await openStorage(t);
  const merged = await branch(db, 'Doc', { title: 'b' }, { body: 'y' });
  assert.deepEqual(await db.get(merged.id), { title: 'b', body: 'y' });
  const { id } = await branch(db, 'Doc', { title: 'b' }, { title: 'c' });
  const descriptor = await db.conflict(id);
  assert.equal(descriptor.reason, 'conflict');
  assert.ok(descriptor.heads.every((head) => head.origin === 'local'));
  await assert.rejects(
    db.resolve(id, { key: descriptor.key, strategy: 'prefer-local' }),
    { code: 'EINVALID', message: 'Preferred version is ambiguous' },
  );
  const head = await db.resolve(id, {
    key: descriptor.key,
    strategy: 'manual',
    value: { title: 'd' },
  });
  assert.deepEqual((await db.metadata(id)).heads, [head]);
  assert.deepEqual(await db.get(id), { title: 'd' });
});

test('identical snapshot branches converge without a dot', async (t) => {
  const db = await openStorage(t);
  const { records } = db[SYNC_STORAGE];
  const clockOf = async (id) => {
    const [head] = (await db.metadata(id)).heads;
    return (await records.readNode(id, head)).clock;
  };
  const same = await branch(db, 'Doc', { title: 'b' }, { title: 'b' });
  assert.equal((await clockOf(same.id)).dot, null);
  const merged = await branch(db, 'Doc', { title: 'b' }, { body: 'y' });
  const { dot } = await clockOf(merged.id);
  assert.deepEqual(dot, [db.replica, 4]);
});

test('protected conflicts wait for unlock, listing does not', async (t) => {
  const unlockKey = (await generateKeys('data')).secretKey;
  const db = await openStorage(t, { unlockKey });
  await db.keys.loadOrCreate('data', 'data');
  const { id } = await branch(db, 'Secret', { title: 'b' }, { title: 'c' });
  await db.keys.lock();
  const { items } = await db.conflicts();
  assert.deepEqual(
    items.map((item) => item.id),
    [id],
  );
  const describing = db.conflict(id);
  const marker = Symbol('pending');
  const raced = await Promise.race([describing, sleep(20, marker)]);
  assert.equal(raced, marker);
  await db.keys.unlock(unlockKey);
  const descriptor = await describing;
  assert.equal(descriptor.heads.length, 2);
});

test('damaged edit and conflict files cost only themselves', async (t) => {
  const files = createMemoryFiles();
  files.close = async () => {};
  const first = await openStorage(t, { files, memory: false });
  const kept = await branch(first, 'Kept', { title: 'b' }, { title: 'c' });
  const other = await branch(first, 'Kept', { body: 'y' }, { body: 'z' });
  const { session } = kept;
  await first.close();
  // Torn and malformed files of both kinds
  await files.write('edits', `${crypto.randomUUID()}.json`, '{"format":1}');
  await files.write('edits', `${crypto.randomUUID()}.json`, '{"sess');
  const slots = await files.list('conflicts');
  assert.equal(slots.length, 2);
  await files.write('conflicts', slots[0], '{"format":1,"id":');
  await files.write('conflicts', slots[1], '{"format":1}');
  const db = await openStorage(t, { files, memory: false });
  const errors = [];
  db.on('error', (error) => errors.push(error));
  await sleep(5);
  assert.equal(errors.length, 2);
  assert.ok(errors.every((error) => error.code === 'ECORRUPT'));
  assert.deepEqual(
    db.editing(kept.id).map((item) => item.session),
    [session.session],
  );
  // Listing skips the damage; a write that leaves heads writes it again
  assert.deepEqual((await db.conflicts()).items, []);
  assert.equal(errors.length, 4);
  const conflict = await db.conflict(kept.id);
  assert.ok(conflict.heads.every((head) => head.origin === 'unknown'));
  await db.update(kept.id, { title: 'd' }, { edit: session.session });
  await db.resolve(other.id, {
    key: (await db.conflict(other.id)).key,
    strategy: 'keep-both',
  });
  const listed = (await db.conflicts()).items.map((item) => item.id);
  assert.deepEqual(listed.toSorted(), [kept.id, other.id].toSorted());
  const descriptor = await db.conflict(kept.id);
  assert.equal(descriptor.heads.length, 2);
  const mine = descriptor.heads.find((head) => head.origin === 'local');
  assert.equal(mine.value.title, 'd');
});

test('an unrelated write never fails an edit being resolved', async (t) => {
  const db = await openStorage(t);
  const id = await db.insert({ title: 'a', body: 'x' }, { entity: 'Slow' });
  const session = await db.edit(id);
  await db.update(id, { title: 'bb' });
  const edit = { edit: session.session };
  const writing = db.update(id, { title: 'ccc', body: 'y' }, edit);
  await sleep(20);
  await db.insert({ title: 'u' }, { entity: 'Card' });
  await writing;
  assert.equal((await db.heads(id)).length, 1);
  assert.deepEqual(await db.get(id), { title: 'ccc', body: 'y' });
  assert.deepEqual(session.base, await db.heads(id));
});

test('a refused merge of an import names its record', async (t) => {
  const rules = [{ read: true, write: true, delete: true }];
  const plain = Permissions.local(rules);
  const move = async (from, to, access) => {
    const page = await from.sync.exportPage(null, { access: plain });
    const revisionNodes = (offer, cursor, request) =>
      from.sync.revisionNodes(offer, cursor, { access: plain, ...request });
    await to.sync.importPage(page.records, { access, revisionNodes });
  };
  // The grant refuses only the merged state
  const validate = (meta, data) => data?.title !== 'b' || data.body !== 'y';
  const refusing = Permissions.local(rules, { validate });
  for (const entity of ['Page', 'Doc']) {
    const a = await openStorage(t);
    const b = await openStorage(t);
    const errors = [];
    b.on('error', (error) => errors.push(error));
    const id = await a.insert({ title: 'a', body: 'x' }, { entity });
    await move(a, b, plain);
    await a.update(id, { title: 'b' });
    await b.update(id, { body: 'y' });
    await move(a, b, refusing);
    assert.equal((await b.metadata(id)).heads.length, 2, entity);
    assert.equal(errors.length, 1, entity);
    assert.equal(errors[0].code, 'EACCESS', entity);
    assert.equal(errors[0].id, id, entity);
    assert.equal(errors[0].entity, entity, entity);
  }
});
