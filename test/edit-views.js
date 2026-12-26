'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { open, createMemoryFiles } = require('..');
const { until } = require('./utils/metacom.js');
const { EDIT_DURATION, EDIT_LOCAL_LIMIT } = require('../lib/editing.js');

const schema = {
  entities: {
    Page: {
      strategy: 'versioned',
      fields: { title: 'string', body: 'string' },
    },
    Card: { fields: { title: 'string' } },
    Note: {
      strategy: 'versioned',
      retention: 'state',
      fields: { title: 'string', body: 'string' },
    },
    Kept: {
      strategy: 'versioned',
      conflicts: 'keep-both',
      fields: { title: 'string', body: 'string' },
    },
    Form: { strategy: 'versioned' },
    Memo: {
      strategy: 'versioned',
      fields: { title: 'string', body: '?string' },
    },
  },
};

const openStorage = async (t, options = { memory: true }) => {
  const db = await open({ ...options, schema });
  t.after(() => db.close());
  return db;
};

test('a view saves through a session on the heads it showed', async (t) => {
  const db = await openStorage(t);
  const id = await db.insert({ title: 'a', body: 'x' }, { entity: 'Page' });
  const view = await db.record(id);
  view.title = 'b';
  await db.update(id, { body: 'y' });
  assert.equal(view.body, 'y');
  await view.save();
  assert.deepEqual(await db.get(id), { title: 'b', body: 'y' });
  assert.deepEqual(view.data(), { title: 'b', body: 'y' });
  const [session] = db.editing(id);
  assert.equal(session.origin, 'local');
  assert.equal(session.reserve, false);
  // The session carries on: the next save merges again
  view.body = 'z';
  await db.update(id, { title: 'c' });
  await view.save();
  assert.deepEqual(await db.get(id), { title: 'c', body: 'z' });
  assert.equal(db.editing(id).length, 1);
  view.dispose();
  await until(() => db.editing(id).length === 0);
});

test('an incompatible change leaves the view conflicted', async (t) => {
  const db = await openStorage(t);
  const id = await db.insert({ title: 'a', body: 'x' }, { entity: 'Page' });
  const view = await db.record(id);
  view.title = 'b';
  await db.update(id, { title: 'c' });
  await view.save();
  assert.throws(() => view.data(), { code: 'ECONFLICT' });
  const conflict = await view.conflict();
  assert.deepEqual(conflict.paths, [['title']]);
  const mine = conflict.heads.find((head) => head.origin === 'local');
  assert.equal(mine.value.title, 'b');
  await db.resolve(id, {
    key: conflict.key,
    strategy: 'manual',
    value: { title: 'd', body: 'x' },
  });
  assert.deepEqual(view.data(), { title: 'd', body: 'x' });
  assert.equal(await view.conflict(), null);
});

test('a view reserves its record until disposed', async (t) => {
  const db = await openStorage(t);
  const id = await db.insert({ title: 'a' }, { entity: 'Card' });
  const view = await db.record(id);
  const reservation = await view.reserve({ duration: 60000 });
  assert.equal(reservation.reserve, true);
  assert.equal(reservation.base, null);
  assert.deepEqual(
    db.editing(id).map((item) => item.reserve),
    [true],
  );
  // A reservation is never a lock: other writes go on, and a mutable
  // view keeps its revision check
  view.title = 'c';
  await db.update(id, { title: 'b' });
  await assert.rejects(view.save(), { code: 'ECONFLICT' });
  assert.equal(await view.conflict(), null);
  view.dispose();
  await until(() => db.editing(id).length === 0);
});

test('abandoned view sessions expire and make room', async (t) => {
  const START = Date.UTC(2026, 0, 1);
  t.mock.timers.enable({ apis: ['Date'], now: START });
  const files = createMemoryFiles();
  const db = await openStorage(t, { files });
  const ids = [];
  for (let i = 0; i < EDIT_LOCAL_LIMIT; i++) {
    const id = await db.insert({ title: 'a' }, { entity: 'Card' });
    const view = await db.record(id);
    await view.reserve();
    ids.push(id);
  }
  // Views dropped without dispose: a closed tab, a crash
  const page = await db.insert({ title: 'a', body: 'x' }, { entity: 'Page' });
  await assert.rejects(db.edit(page), { code: 'ELIMIT' });
  t.mock.timers.setTime(START + EDIT_DURATION);
  const session = await db.edit(page);
  const view = await db.record(page);
  view.title = 'b';
  await view.save();
  assert.deepEqual(await db.get(page), { title: 'b', body: 'x' });
  await db.retain();
  assert.deepEqual(db.editing(ids[0]), []);
  const left = await files.list('edits');
  assert.equal(left.length, 2);
  assert.ok(left.includes(`${session.session}.json`));
});

test('a view edits again on the heads it shows now', async (t) => {
  const db = await openStorage(t);
  const id = await db.insert({ title: 'a', body: 'x' }, { entity: 'Page' });
  const view = await db.record(id);
  view.title = 'b';
  await view.save();
  await db.update(id, { title: 'c' });
  assert.equal(view.title, 'c');
  view.title = 'd';
  await view.save();
  assert.equal((await db.heads(id)).length, 1);
  assert.deepEqual(await db.get(id), { title: 'd', body: 'x' });
  assert.deepEqual(view.data(), { title: 'd', body: 'x' });
  assert.equal(db.editing(id).length, 1);
});

test('a view keeps its session alive while it edits', async (t) => {
  const START = Date.UTC(2026, 0, 1);
  t.mock.timers.enable({ apis: ['Date'], now: START });
  const db = await openStorage(t);
  const id = await db.insert({ title: 'a', body: 'x' }, { entity: 'Note' });
  const view = await db.record(id);
  view.title = 'b';
  await view.save();
  const [first] = db.editing(id);
  // Edits in the second half of the session renew it
  view.body = 'y';
  t.mock.timers.setTime(START + EDIT_DURATION * 0.75);
  view.title = 'c';
  await until(() => db.editing(id)[0]?.expires > first.expires);
  await view.save();
  assert.deepEqual(await db.get(id), { title: 'c', body: 'y' });
  view.dispose();
  await until(() => db.editing(id).length === 0);
});

// A view with a pending edit, idle past its session's expiry
const expired = async (t, entity) => {
  const START = Date.UTC(2026, 0, 1);
  t.mock.timers.enable({ apis: ['Date'], now: START });
  const db = await openStorage(t);
  const id = await db.insert({ title: 'a', body: 'x' }, { entity });
  const view = await db.record(id);
  view.title = 'b';
  await until(() => db.editing(id).length === 1);
  const [session] = db.editing(id);
  t.mock.timers.setTime(START + EDIT_DURATION * 2);
  return { db, id, view, session };
};

test('an expired view session reopens on its pending base', async (t) => {
  const { db, id, view, session } = await expired(t, 'Kept');
  await db.update(id, { title: 'c' });
  await db.retain();
  assert.deepEqual(db.editing(id), []);
  // The concurrent change to the same field still conflicts
  await view.save();
  assert.equal((await db.heads(id)).length, 2);
  assert.throws(() => view.data(), { code: 'ECONFLICT' });
  const conflict = await view.conflict();
  const values = conflict.heads.map((head) => head.value.title);
  assert.deepEqual(values.toSorted(), ['b', 'c']);
  const [reopened] = db.editing(id);
  assert.notEqual(reopened.session, session.session);
});

test('an expired session with its base gone keeps the edits', async (t) => {
  const { db, id, view } = await expired(t, 'Note');
  await db.update(id, { body: 'z' });
  await db.retain();
  await assert.rejects(view.save(), {
    code: 'ECONFLICT',
    message: 'Edit base is no longer available',
  });
  assert.deepEqual(view.delta(), { title: 'b' });
  assert.deepEqual(await db.get(id), { title: 'a', body: 'z' });
  assert.equal((await db.heads(id)).length, 1);
});

test('an expired view session saves when nothing changed', async (t) => {
  const { db, id, view } = await expired(t, 'Note');
  await db.retain();
  assert.deepEqual(db.editing(id), []);
  await view.save();
  assert.equal((await db.heads(id)).length, 1);
  assert.deepEqual(await db.get(id), { title: 'b', body: 'x' });
  assert.deepEqual(view.delta(), {});
});

test('an edit made during a save still sees a concurrent change', async (t) => {
  const db = await openStorage(t);
  const id = await db.insert({ title: 'a', body: 'x' }, { entity: 'Page' });
  const view = await db.record(id);
  view.title = 'b';
  const saving = view.save();
  // Typed while the save is in flight, before `theirs` was shown
  view.body = 'mine';
  await db.update(id, { body: 'theirs' });
  await saving;
  assert.deepEqual(await db.get(id), { title: 'b', body: 'theirs' });
  assert.deepEqual(view.delta(), { body: 'mine' });
  await view.save();
  assert.equal((await db.heads(id)).length, 2);
  const conflict = await view.conflict();
  assert.deepEqual(conflict.paths, [['body']]);
  const values = conflict.heads.map((head) => head.value.body);
  assert.deepEqual(values.toSorted(), ['mine', 'theirs']);
});

test('an edit made after a change it was shown merges', async (t) => {
  const db = await openStorage(t);
  const id = await db.insert({ title: 'a', body: 'x' }, { entity: 'Page' });
  const view = await db.record(id);
  view.title = 'b';
  const saving = view.save();
  await db.update(id, { body: 'theirs' });
  await until(() => view.body === 'theirs');
  view.body = 'mine';
  await saving;
  await view.save();
  assert.equal((await db.heads(id)).length, 1);
  assert.deepEqual(await db.get(id), { title: 'b', body: 'mine' });
});

test('an edit during a save keeps its delta if its base is gone', async (t) => {
  const db = await openStorage(t);
  const id = await db.insert({ title: 'a', body: 'x' }, { entity: 'Note' });
  const view = await db.record(id);
  view.title = 'b';
  await until(() => db.editing(id).length === 1);
  const saving = view.save();
  view.body = 'mine';
  await db.update(id, { body: 'theirs' });
  await saving;
  await db.retain();
  await assert.rejects(view.save(), {
    code: 'ECONFLICT',
    message: 'Edit base is no longer available',
  });
  assert.deepEqual(view.delta(), { body: 'mine' });
  assert.deepEqual(await db.get(id), { title: 'b', body: 'theirs' });
});

test('an overlapping save still sees a concurrent change', async (t) => {
  const db = await openStorage(t);
  const id = await db.insert({ title: 'a', body: 'x' }, { entity: 'Page' });
  const view = await db.record(id);
  view.title = 'b';
  const first = view.save();
  view.body = 'mine';
  // An autosave or a double click: a second save before the first settles
  const second = view.save();
  await db.update(id, { body: 'theirs' });
  await Promise.all([first, second]);
  assert.equal((await db.heads(id)).length, 2);
  const conflict = await view.conflict();
  assert.deepEqual(conflict.paths, [['body']]);
  const values = conflict.heads.map((head) => head.value.body);
  assert.deepEqual(values.toSorted(), ['mine', 'theirs']);
});

test('back-to-back saves land in order', async (t) => {
  const db = await openStorage(t);
  const id = await db.insert({ title: 'a', body: 'x' }, { entity: 'Page' });
  const view = await db.record(id);
  const deltas = [];
  db.on('change', (event) => deltas.push(event.delta));
  const settled = [];
  const saves = [];
  const edits = [{ title: '1' }, { body: '2' }, { title: '3', body: '3' }];
  for (let i = 0; i < edits.length; i++) {
    Object.assign(view, edits[i]);
    saves.push(view.save().then((revision) => settled.push(i) && revision));
  }
  await Promise.all(saves);
  // Each save took what was pending when its turn came, after the one
  // before it settled
  assert.deepEqual(settled, [0, 1, 2]);
  assert.deepEqual(deltas, [{ title: '1' }, { body: '3', title: '3' }]);
  assert.deepEqual(await db.get(id), { title: '3', body: '3' });
  assert.equal((await db.heads(id)).length, 1);
  assert.deepEqual(view.delta(), {});
});

test('a disposed view settles its queued saves unwritten', async (t) => {
  const db = await openStorage(t);
  const id = await db.insert({ title: 'a', body: 'x' }, { entity: 'Page' });
  const view = await db.record(id);
  view.title = 'b';
  const first = view.save();
  view.body = 'y';
  const queued = view.save();
  view.dispose();
  await Promise.allSettled([first]);
  await assert.rejects(queued, { code: 'ECLOSED' });
  assert.equal((await db.get(id)).body, 'x');
  await assert.rejects(view.save(), { code: 'ECLOSED' });
});

test('a save in flight outlives its disposed view', async (t) => {
  const db = await openStorage(t);
  for (const entity of ['Memo', 'Card']) {
    const view = await db.collection(entity).insert({ title: 'a' });
    view.title = 'b';
    const saving = view.save();
    view.dispose();
    await saving;
    assert.equal((await db.get(view.id)).title, 'b');
    await until(() => db.editing(view.id).length === 0);
  }
});

test('a disposed view leaves no session open', async (t) => {
  const db = await openStorage(t);
  const view = await db.collection('Memo').insert({ title: 'a' });
  const reserving = view.reserve();
  view.dispose();
  await reserving;
  assert.deepEqual(db.editing(view.id), []);
  view.title = 'b';
  await assert.rejects(view.save(), { code: 'ECLOSED' });
  await db.get(view.id);
  assert.deepEqual(db.editing(view.id), []);
});

test('edits during a save build on it past unrelated changes', async (t) => {
  const db = await openStorage(t);
  const id = await db.insert({ title: 'a', body: 'x' }, { entity: 'Page' });
  const view = await db.record(id);
  view.body = 'v1';
  const first = view.save();
  // Typed on what the first save writes, while another field changes
  view.body = 'v2';
  await db.update(id, { title: 'c' });
  await first;
  await view.save();
  assert.equal((await db.heads(id)).length, 1);
  assert.deepEqual(await db.get(id), { title: 'c', body: 'v2' });
  assert.deepEqual(view.delta(), {});
});

test('an edit during a save may add a field', async (t) => {
  const db = await openStorage(t);
  const id = await db.insert({ title: 'a' }, { entity: 'Memo' });
  const view = await db.record(id);
  view.title = 'b';
  const first = view.save();
  view.body = 'new';
  await db.update(id, { title: 'b' });
  await first;
  await view.save();
  assert.equal((await db.heads(id)).length, 1);
  assert.deepEqual(await db.get(id), { title: 'b', body: 'new' });
});

test('edits during a save compare with changes by nested path', async (t) => {
  const db = await openStorage(t);
  const edit = async (theirs) => {
    const value = { a: { x: 1, y: 1 }, n: 0 };
    const id = await db.insert(value, { entity: 'Form' });
    const view = await db.record(id);
    view.n = 1;
    const first = view.save();
    view.a = { x: 1, y: 2 };
    await db.update(id, { a: theirs });
    await first;
    await view.save();
    return id;
  };
  const merged = await edit({ x: 2, y: 1 });
  assert.equal((await db.heads(merged)).length, 1);
  assert.deepEqual(await db.get(merged), { a: { x: 2, y: 2 }, n: 1 });
  const conflicted = await edit({ x: 1, y: 3 });
  assert.equal((await db.heads(conflicted)).length, 2);
  const conflict = await db.conflict(conflicted);
  assert.deepEqual(conflict.paths, [['a', 'y']]);
});

test('a field rebuilt after a save emits one change', async (t) => {
  const db = await openStorage(t);
  const edit = async (theirs) => {
    const value = { a: { x: 1, y: 1 }, n: 0 };
    const id = await db.insert(value, { entity: 'Form' });
    const view = await db.record(id);
    const shown = [];
    view.on('change', (event) => shown.push({ ...event, a: view.a }));
    view.n = 1;
    const first = view.save();
    view.a = { x: 1, y: 2 };
    await db.update(id, theirs);
    await first;
    return { view, shown };
  };
  // Each revision the view takes emits once; a rebuild once more, on the
  // revision it already shows
  const rebuilt = await edit({ a: { x: 2, y: 1 } });
  const revisions = new Set(rebuilt.shown.map((event) => event.revision));
  assert.equal(rebuilt.shown.length, revisions.size + 1);
  const last = rebuilt.shown.at(-1);
  assert.deepEqual(last.a, { x: 2, y: 2 });
  assert.deepEqual(rebuilt.shown.at(-2).a, { x: 1, y: 2 });
  assert.deepEqual(Object.keys(last).toSorted(), ['a', 'id', 'revision']);
  assert.deepEqual(rebuilt.view.a, { x: 2, y: 2 });
  // Another field changed: nothing is rebuilt, no extra change
  const kept = await edit({ n: 1 });
  const taken = new Set(kept.shown.map((event) => event.revision));
  assert.equal(kept.shown.length, taken.size);
  assert.deepEqual(kept.view.a, { x: 1, y: 2 });
});

test('edits during a save that conflicts stay on what it wrote', async (t) => {
  const { db, id, view } = await expired(t, 'Page');
  await db.update(id, { title: 'c' });
  await db.retain();
  const saving = view.save();
  view.body = 'late';
  await saving;
  assert.equal((await db.heads(id)).length, 2);
  // The session expires again before the pending edit is saved
  t.mock.timers.setTime(Date.now() + EDIT_DURATION * 2);
  await db.retain();
  assert.deepEqual(db.editing(id), []);
  await assert.rejects(view.save(), { code: 'ECONFLICT' });
  const { key } = await view.conflict();
  const value = { title: 'd', body: 'x' };
  assert.ok(await db.resolve(id, { key, strategy: 'manual', value }));
  await view.save();
  assert.deepEqual(await db.get(id), { title: 'd', body: 'late' });
});

test('a view starts no edit on competing heads', async (t) => {
  const { db, id, view } = await expired(t, 'Page');
  await db.update(id, { title: 'c' });
  await view.save();
  const change = () => {
    view.body = 'late';
  };
  assert.throws(change, { code: 'ECONFLICT' });
  assert.deepEqual(view.delta(), {});
});
