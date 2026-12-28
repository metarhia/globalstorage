'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { setTimeout: sleep } = require('node:timers/promises');

const fs = require('node:fs/promises');
const path = require('node:path');

const { open, createMemoryFiles } = require('..');
const { SYNC_STORAGE } = require('../lib/sync.js');
const { EditRegistry, EDIT_REPLICA_LIMIT } = require('../lib/editing.js');
const { useTemp } = require('./utils/temp.js');
const { installStorageBrowser, openOwner } = require('./utils/owner.js');
const { takeOver, within, until } = require('./utils/owner.js');

const UNKNOWN = { name: 'TypeError', message: 'Unknown edit session' };
const UNAVAILABLE = {
  code: 'ECONFLICT',
  message: 'Edit base is no longer available',
};
const POLICIES = ['compact', 'bounded', 'state'];

const entities = {
  Page: { strategy: 'versioned', conflicts: 'keep-both' },
  Draft: { strategy: 'versioned', sync: 'local' },
  Card: { fields: { title: 'string' } },
  Entry: { strategy: 'immutable' },
};
for (const policy of POLICIES) {
  entities[`Kept-${policy}`] = {
    strategy: 'versioned',
    retention: policy,
    bounds: policy === 'bounded' ? { count: 1 } : undefined,
  };
}

const openStorage = (t, options = {}) =>
  open({ memory: true, schema: { entities }, ...options }).then((db) => {
    t.after(() => db.close());
    return db;
  });

const stored = async (db, id) => (await db.describeHistory(id)).order;

const reopenedHeads = async (files, id) => {
  const db = await open({ files, schema: { entities } });
  try {
    return await db.heads(id);
  } finally {
    await db.close();
  }
};

test('an edit session is durable and waits offline', async (t) => {
  const root = await useTemp(t);
  const db = await open({ path: root, schema: { entities } });
  const id = await db.insert({ n: 1 }, { entity: 'Page' });
  const [head] = (await db.metadata(id)).heads;
  const session = await db.edit(id);
  assert.deepEqual(session.base, [head]);
  assert.equal(session.remote, 'pending');
  assert.equal(session.reserve, false);
  assert.deepEqual(session.others, []);
  const draft = await db.insert({ n: 1 }, { entity: 'Draft' });
  const local = await db.edit(draft, { reserve: true });
  assert.equal(local.remote, 'local');
  const names = await fs.readdir(path.join(root, 'edits'));
  const expected = [`${session.session}.json`, `${local.session}.json`];
  assert.deepEqual(names.toSorted(), expected.toSorted());
  await db.close();
  const reopened = await open({ path: root, schema: { entities } });
  t.after(() => reopened.close());
  const [registration] = reopened.editing(id);
  assert.equal(registration.session, session.session);
  assert.equal(registration.origin, 'local');
  const card = await reopened.insert({ title: 'a' }, { entity: 'Card' });
  const reservation = await reopened.edit(card, { reserve: true });
  assert.equal(reservation.base, null);
  const entry = await reopened.insert({ n: 1 }, { entity: 'Entry' });
  await assert.rejects(reopened.edit(entry), { code: 'EIMMUTABLE' });
  await assert.rejects(reopened.edit(id, { entity: 'Card' }), {
    code: 'EENTITY',
  });
});

test('a write with a session uses its base and moves it', async (t) => {
  const db = await openStorage(t);
  const events = [];
  db.on('editing', (event) => events.push(event));
  const id = await db.insert({ title: 'a', body: 'x' }, { entity: 'Page' });
  const session = await db.edit(id, { duration: 60000 });
  const [base] = session.base;
  const { expires } = session;
  await db.update(id, { body: 'y' });
  await sleep(2);
  await db.update(id, { title: 'b' }, { edit: session.session });
  const [revision] = session.base;
  const { heads } = await db.metadata(id);
  assert.equal(heads.length, 2);
  assert.ok(heads.includes(revision));
  const page = await db.readRecord(id, { revision });
  assert.deepEqual(page.data, { title: 'b', body: 'x' });
  const history = await db.describeHistory(id);
  assert.ok(history.order.includes(base));
  assert.ok(session.expires > expires);
  await db.update(id, { title: 'c' }, { edit: session.session });
  const [next] = session.base;
  const page2 = await db.readRecord(id, { revision: next });
  assert.deepEqual(page2.data, { title: 'c', body: 'x' });
  assert.equal(history.order.includes(next), false);
  assert.ok(events.length >= 3);
  assert.deepEqual(Object.keys(events[0]).toSorted(), [
    'entity',
    'id',
    'registrations',
    'scope',
  ]);
  await session.release();
  assert.deepEqual(db.editing(id), []);
  await assert.rejects(
    db.update(id, { title: 'd' }, { edit: session.session }),
    UNKNOWN,
  );
});

test('a session belongs to its record and sets the parents', async (t) => {
  const db = await openStorage(t);
  const id = await db.insert({ n: 1 }, { entity: 'Page' });
  const other = await db.insert({ n: 1 }, { entity: 'Page' });
  const session = await db.edit(id);
  const edit = session.session;
  await assert.rejects(db.update(other, { n: 2 }, { edit }), UNKNOWN);
  await assert.rejects(db.update(id, { n: 2 }, { edit: 'nope' }), UNKNOWN);
  const { heads } = await db.metadata(id);
  await assert.rejects(db.update(id, { n: 2 }, { edit, parents: heads }), {
    name: 'TypeError',
    message: 'An edit session sets the parents',
  });
  await assert.rejects(db.update(id, { n: 2 }, { edit, entity: 'Draft' }), {
    code: 'EENTITY',
  });
  const card = await db.insert({ title: 'a' }, { entity: 'Card' });
  const reservation = await db.edit(card, { reserve: true });
  const { expires } = reservation;
  await sleep(2);
  await db.update(card, { title: 'b' }, { edit: reservation.session });
  assert.ok(reservation.expires > expires);
  assert.equal(reservation.base, null);
  const fresh = crypto.randomUUID();
  const created = await db.edit(fresh, { entity: 'Page', scope: 'notes' });
  assert.deepEqual(created.base, []);
  await db.set(fresh, { n: 1 }, { edit: created.session });
  const meta = await db.metadata(fresh);
  assert.equal(meta.entity, 'Page');
  assert.equal(meta.scope, 'notes');
});

test('a base survives every retention policy until release', async (t) => {
  const db = await openStorage(t);
  for (const policy of POLICIES) {
    const entity = `Kept-${policy}`;
    const id = await db.insert({ n: 0 }, { entity });
    const kept = await db.edit(id);
    const released = await db.edit(id);
    const [base] = kept.base;
    for (let n = 1; n <= 4; n++) await db.update(id, { n });
    await db.retain();
    await db.compact(id);
    assert.ok((await stored(db, id)).includes(base), policy);
    await released.release();
    await db.retain();
    assert.ok((await stored(db, id)).includes(base), policy);
    // The write branches from the kept base and merges with the head
    await db.update(id, { m: 1 }, { edit: kept.session });
    assert.deepEqual(kept.base, (await db.metadata(id)).heads);
    assert.deepEqual(await db.get(id), { n: 4, m: 1 }, policy);
    await kept.release();
    const { heads } = await db.metadata(id);
    await db.set(id, { n: 9 }, { parents: heads });
    await db.retain();
    // Only snapshots stand alone: other policies keep delta chains
    const isGone = !(await stored(db, id)).includes(base);
    if (policy === 'state') assert.ok(isGone);
  }
});

test('an expired session stops protecting its base', async (t) => {
  const START = Date.UTC(2026, 0, 1);
  t.mock.timers.enable({ apis: ['Date'], now: START });
  const db = await openStorage(t);
  const id = await db.insert({ n: 0 }, { entity: 'Kept-state' });
  const session = await db.edit(id, { duration: 20 });
  const [base] = session.base;
  await db.update(id, { n: 1 });
  assert.ok((await stored(db, id)).includes(base));
  t.mock.timers.setTime(START + 20);
  await db.update(id, { n: 2 });
  await db.compact(id, []);
  assert.equal((await stored(db, id)).includes(base), false);
  const before = await db.metadata(id);
  const late = db.update(id, { n: 3 }, { edit: session.session });
  await assert.rejects(late, UNAVAILABLE);
  assert.deepEqual(await db.metadata(id), before);
  // The sweep drops the expired session
  assert.equal(db.editing(id).length, 0);
  await db.retain();
  assert.equal(session.remote, 'released');
  const renewal = session.renew({ duration: 60000 });
  await assert.rejects(renewal, { message: 'Unknown edit session' });
});

test('sessions outlive an owner takeover, fencing the old one', async (t) => {
  const browser = installStorageBrowser(t);
  const path = `edits-${crypto.randomUUID()}`;
  const options = { close: false };
  const files = await openOwner(t, browser.context('tab'), path, options);
  const schema = { entities };
  const first = await open({ files, schema });
  const id = await first.insert({ n: 1 }, { entity: 'Page' });
  const session = await first.edit(id);
  const next = await within(takeOver(t, browser, path, options));
  await until(() => files.owner.signal.aborted);
  await assert.rejects(session.renew(), { code: 'ESTALE' });
  await assert.rejects(session.release(), { code: 'ESTALE' });
  const second = await open({ files: next, schema });
  t.after(() => second.close());
  const [registration] = second.editing(id);
  assert.equal(registration.session, session.session);
  await second.update(id, { n: 2 }, { edit: session.session });
  const [revision] = (await second.metadata(id)).heads;
  assert.deepEqual((await second.metadata(id)).heads, [revision]);
  const after = await second.edit(id);
  assert.deepEqual(after.base, [revision]);
});

// Each reference to the registry in a library file, by the function or
// route around it
const HEADER = new RegExp(
  [
    '^(?:const (\\w+) =',
    ' {2}(?:async |get |static )?(#?[\\w[\\]]+)\\(',
    ' {4}(\\w+): route\\()',
  ].join('|'),
);

const registryUses = async (name, pattern) => {
  const file = path.join(__dirname, '..', 'lib', name);
  const lines = (await fs.readFile(file, 'utf8')).split('\n');
  const uses = [];
  let scope = '';
  for (const line of lines) {
    const found = HEADER.exec(line);
    if (found) scope = found[1] ?? found[2] ?? found[3];
    for (const call of line.matchAll(pattern)) {
      uses.push(`${scope}:${call[1] ?? 'registry'}`);
    }
  }
  return uses;
};

test('write paths reach the registry only by their session', async () => {
  const allowed = new Set([
    // Opening loads the registry and its files
    '#open:registry',
    '#open:load',
    // A write: its own session, then the move of that session's base
    '#editCommand:own',
    '#advanceEdit:advance',
    '#parentsOf:registry',
    // Recovery: the move a committed write's frontier names
    '#settleEdit:registry',
    '#settleEdit:settle',
    // Retention only keeps more
    '#editBases:bases',
    '#purgeEdits:purge',
    // The edit API itself
    '#openEdit:open',
    '[OPEN_VIEW_EDIT]:own',
    '[OPEN_VIEW_EDIT]:advance',
    'editing:editing',
    '#editingChanged:editing',
    // Handed to the editing route and the uplink session only
    '[SYNC_STORAGE]:registry',
  ]);
  const uses = await registryUses('storage.js', /this\.#edits(?:\.(\w+)|\b)/g);
  assert.ok(uses.length >= allowed.size);
  for (const use of uses) assert.ok(allowed.has(use), use);
  // Sync imports never see it: only the route and the uplink session do
  const routes = new Set([
    'editing:registry',
    '#attachEdits:registry',
    '#refreshEditing:registry',
  ]);
  const served = await registryUses('sync-routes.js', /\.edits\(\)/g);
  const session = await registryUses('sync.js', /\.edits\(\)/g);
  assert.deepEqual(new Set([...served, ...session]), routes);
});

test('a purge holds the edits lock for one removal at a time', async (t) => {
  const START = Date.UTC(2026, 0, 1);
  t.mock.timers.enable({ apis: ['Date'], now: START });
  const files = createMemoryFiles();
  // Probe: edit files removed within one hold of the edits lock
  let held = 0;
  let heldRemovals = 0;
  let mostPerHold = 0;
  let removed = 0;
  const firstRemoval = Promise.withResolvers();
  const { lock, remove } = files;
  files.lock = (name, mode, task) => {
    if (name !== 'edits') return lock(name, mode, task);
    return lock(name, mode, async () => {
      held++;
      heldRemovals = 0;
      try {
        return await task();
      } finally {
        held--;
        mostPerHold = Math.max(mostPerHold, heldRemovals);
      }
    });
  };
  // A removal takes a turn of the event loop, as a disk would
  files.remove = async (folder, name) => {
    if (folder === 'edits') {
      if (held > 0) heldRemovals++;
      firstRemoval.resolve();
      await new Promise(setImmediate);
      removed++;
    }
    return remove(folder, name);
  };
  const db = await openStorage(t, { files });
  const id = await db.insert({ title: 'a' }, { entity: 'Page' });
  const session = await db.edit(id);
  const registry = db[SYNC_STORAGE].edits();
  for (let replica = 0; replica < 64; replica++) {
    for (let i = 0; i < EDIT_REPLICA_LIMIT; i++) {
      await registry.registerRemote(`device-${replica}`, {
        session: crypto.randomUUID(),
        id: crypto.randomUUID(),
        entity: 'Page',
        scope: 'default',
        base: [],
        duration: 1000,
        reserve: true,
      });
    }
  }
  const total = 64 * EDIT_REPLICA_LIMIT;
  t.mock.timers.setTime(START + 1000);
  const sweep = db.retain();
  await firstRemoval.promise;
  // An edit write, an unrelated write and a read while files go
  await db.update(id, { title: 'b' }, { edit: session.session });
  await db.insert({ title: 'c' }, { entity: 'Page' });
  assert.deepEqual(await db.get(id), { title: 'b' });
  const removedMeanwhile = removed;
  await sweep;
  assert.equal(mostPerHold, 1);
  assert.ok(removedMeanwhile < total);
  assert.equal(removed, total);
  assert.deepEqual(await files.list('edits'), [`${session.session}.json`]);
});

test('a purge never removes a file stored again meanwhile', async () => {
  const files = createMemoryFiles();
  let time = 1000;
  const errors = [];
  const registry = new EditRegistry(files, {
    replica: 'hub',
    now: () => time,
    onError: (error) => errors.push(error),
  });
  await registry.load();
  const requestOf = () => ({
    session: crypto.randomUUID(),
    id: crypto.randomUUID(),
    entity: 'Page',
    scope: 'default',
    base: [],
    duration: 1000,
    reserve: false,
  });
  const first = requestOf();
  const again = requestOf();
  const lost = requestOf();
  for (const request of [first, again, lost]) {
    await registry.registerRemote('phone', request);
  }
  time += 1000;
  // The first removal stalls, the last one fails, and so would a third
  // write of the session stored again
  const gate = Promise.withResolvers();
  const reached = Promise.withResolvers();
  const { remove, write } = files;
  let rewrites = 0;
  files.write = async (folder, name, text) => {
    if (name === `${again.session}.json` && rewrites++ > 1) {
      throw new Error('disk full');
    }
    return write(folder, name, text);
  };
  files.remove = async (folder, name) => {
    if (name === `${first.session}.json`) {
      reached.resolve();
      await gate.promise;
    }
    if (name === `${lost.session}.json`) throw new Error('read-only');
    return remove(folder, name);
  };
  const purge = registry.purge();
  await reached.promise;
  // Stored again while the purge goes: its file is never removed
  const storing = registry.registerRemote('phone', again);
  gate.resolve();
  const stored = await storing;
  assert.equal(await purge, 3);
  const name = `${again.session}.json`;
  assert.deepEqual(JSON.parse(await files.read('edits', name)), stored);
  assert.equal(registry.registrations(again.id, '').length, 1);
  // A failed removal is reported, never swallowed
  assert.deepEqual(
    errors.map((error) => error.message),
    ['read-only'],
  );
});

// Edit files fail to write while `failing.on` holds; the files outlive
// a storage closed on them, as a disk does
const failingFiles = () => {
  const files = createMemoryFiles();
  files.close = async () => {};
  const failing = { on: false, count: 0 };
  const { write } = files;
  files.write = async (folder, name, text, options) => {
    if (folder === 'edits' && failing.on) {
      failing.count++;
      throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
    }
    return write(folder, name, text, options);
  };
  return { files, failing };
};

test('a session advances with its write when its file fails', async (t) => {
  const { files, failing } = failingFiles();
  const db = await openStorage(t, { files });
  const errors = [];
  db.on('error', (error) => errors.push(error));
  const id = await db.insert({ title: 'a' }, { entity: 'Page' });
  const session = await db.edit(id);
  failing.on = true;
  await db.update(id, { title: 'b' }, { edit: session.session });
  assert.equal(failing.count, 1);
  assert.equal(errors.at(-1).code, 'ENOSPC');
  assert.deepEqual(session.base, await db.heads(id));
  failing.on = false;
  await db.update(id, { title: 'c' }, { edit: session.session });
  assert.equal((await db.heads(id)).length, 1);
  assert.deepEqual(await db.get(id), { title: 'c' });
});

test('a restart finds the base its last write moved to', async (t) => {
  const { files, failing } = failingFiles();
  const first = await open({ files, schema: { entities } });
  const id = await first.insert({ title: 'a' }, { entity: 'Page' });
  const session = await first.edit(id);
  // As a crash right after the commit: the session file keeps the old base
  failing.on = true;
  await first.update(id, { title: 'b' }, { edit: session.session });
  failing.on = false;
  await first.close();
  const stale = JSON.parse(
    await files.read('edits', `${session.session}.json`),
  );
  assert.notDeepEqual(stale.base, await reopenedHeads(files, id));
  const db = await openStorage(t, { files });
  assert.deepEqual(db.editing(id).length, 1);
  await db.update(id, { title: 'c' }, { edit: session.session });
  assert.equal((await db.heads(id)).length, 1);
  assert.deepEqual(await db.get(id), { title: 'c' });
});

// A write through a session on a storage that closes, then the frontier
// as `change` leaves it
const editedFrontier = async (change) => {
  const { files } = failingFiles();
  const first = await open({ files, schema: { entities } });
  const id = await first.insert({ title: 'a' }, { entity: 'Page' });
  const session = await first.edit(id);
  await first.update(id, { title: 'b' }, { edit: session.session });
  const base = session.base;
  await first.close();
  const frontier = JSON.parse(await files.read('state', 'frontier.json'));
  const edit = { session: session.session, base, authored: null };
  assert.deepEqual(frontier.edit, edit);
  change(frontier);
  await files.write('state', 'frontier.json', JSON.stringify(frontier));
  return { files, id, session, base };
};

const reopen = async (t, files) => {
  const db = await openStorage(t, { files });
  const errors = [];
  db.on('error', (error) => errors.push(error));
  await sleep(5);
  return { db, errors };
};

test('a frontier edit naming no stored base is ignored', async (t) => {
  const forged = 'f'.repeat(64);
  const opened = await editedFrontier((frontier) => {
    frontier.edit.base = [forged];
  });
  const { db, errors } = await reopen(t, opened.files);
  assert.deepEqual(
    errors.map((error) => error.code),
    ['ECORRUPT'],
  );
  const [session] = db.editing(opened.id);
  assert.equal(session.session, opened.session.session);
  await db.update(opened.id, { title: 'c' }, { edit: session.session });
  assert.deepEqual(await db.get(opened.id), { title: 'c' });
  assert.equal((await db.heads(opened.id)).length, 1);
});

test('a malformed frontier edit is reported, not fatal', async (t) => {
  const opened = await editedFrontier((frontier) => {
    frontier.edit = { session: 'not a session' };
  });
  const { db, errors } = await reopen(t, opened.files);
  assert.deepEqual(
    errors.map((error) => error.code),
    ['ECORRUPT'],
  );
  assert.deepEqual(await db.get(opened.id), { title: 'b' });
  assert.equal(db.editing(opened.id).length, 1);
});

test('a frontier edit cannot move a session to an older node', async (t) => {
  const { files } = failingFiles();
  const first = await open({ files, schema: { entities } });
  const id = await first.insert({ title: 'a' }, { entity: 'Page' });
  const old = await first.heads(id);
  await first.update(id, { title: 'b' });
  const other = await first.edit(id);
  const shown = other.base;
  const writer = await first.edit(id);
  await first.update(id, { title: 'c' }, { edit: writer.session });
  await first.close();
  // The frontier names the other unreleased session and a stored old node
  const frontier = JSON.parse(await files.read('state', 'frontier.json'));
  frontier.edit = { session: other.session, base: old, authored: null };
  await files.write('state', 'frontier.json', JSON.stringify(frontier));
  const { db, errors } = await reopen(t, files);
  assert.deepEqual(
    errors.map((error) => error.code),
    ['ECORRUPT'],
  );
  assert.equal(db.editing(id).length, 2);
  const stored = await files.read('edits', `${other.session}.json`);
  assert.deepEqual(JSON.parse(stored).base, shown);
});
