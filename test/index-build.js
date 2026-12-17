'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { createMemoryFiles, open, openFiles } = require('..');
const { useTemp } = require('./utils/temp.js');
const { until } = require('./utils/metacom.js');

const fields = { title: 'string', n: 'number' };
const indexed = { entities: { Note: { fields, indexes: ['title'] } } };
const plain = { entities: { Note: { fields } } };
const note = { entity: 'Note' };

// Files that count the record folders a full scan reads
const counted = (files) => {
  const state = { scans: 0 };
  const { readFolder } = files;
  files.readFolder = (folder, ...args) => {
    if (folder.startsWith('records/')) state.scans++;
    return readFolder(folder, ...args);
  };
  return state;
};

const titled = async (storage, title) => {
  const query = { entity: 'Note', where: { title }, limit: 100 };
  const { items } = await storage.query(query);
  return items.length;
};

const fill = async (storage, count) => {
  for (let n = 0; n < count; n++) {
    await storage.insert({ title: `t${n % 4}`, n }, note);
  }
};

test('a new store indexes every write from the first', async (t) => {
  const files = createMemoryFiles();
  const reads = counted(files);
  const storage = await open({ files, schema: indexed });
  t.after(() => storage.close());
  const opened = reads.scans;
  await fill(storage, 40);
  assert.equal(await titled(storage, 't1'), 10);
  assert.equal(reads.scans, opened);
});

test('a new store on disk keeps its index current on reopen', async (t) => {
  const dir = await useTemp(t);
  const first = await open({ path: dir, schema: indexed });
  await fill(first, 40);
  await first.close();
  const files = await openFiles(dir);
  const reads = counted(files);
  const storage = await open({ files, schema: indexed });
  t.after(async () => {
    await storage.close();
    await files.close();
  });
  assert.equal(await titled(storage, 't2'), 10);
  assert.equal(reads.scans, 0);
});

test('a store without commits still indexes records it has', async (t) => {
  const dir = await useTemp(t);
  const first = await open({ path: dir, schema: plain });
  await fill(first, 8);
  await first.close();
  await fs.rm(path.join(dir, 'state', 'frontier.json'));
  const storage = await open({ path: dir, schema: indexed });
  t.after(() => storage.close());
  assert.equal(await titled(storage, 't1'), 2);
});

test('an index declared over stored records is built once', async (t) => {
  const dir = await useTemp(t);
  const first = await open({ path: dir, schema: plain });
  await fill(first, 40);
  await first.close();
  const files = await openFiles(dir);
  const reads = counted(files);
  const storage = await open({ files, schema: indexed });
  t.after(async () => {
    await storage.close();
    await files.close();
  });
  assert.equal(await titled(storage, 't3'), 10);
  assert.equal(reads.scans > 0, true);
  const built = reads.scans;
  await storage.insert({ title: 't3', n: 40 }, note);
  assert.equal(await titled(storage, 't3'), 11);
  assert.equal(reads.scans, built);
});

// Revision nodes of versioned records are read while a scan materializes
// them: a gate holds those reads to count how many run at once
const versioned = { entities: { Doc: { strategy: 'versioned', fields } } };

const gated = (files) => {
  const state = { armed: false, running: 0, most: 0, held: [], fail: null };
  const { read } = files;
  files.read = async (folder, ...args) => {
    const isNode = state.armed && folder.startsWith('revisions/');
    if (!isNode) return read(folder, ...args);
    state.running++;
    state.most = Math.max(state.most, state.running);
    try {
      const failure = state.fail;
      state.fail = null;
      if (failure) throw failure;
      const gate = Promise.withResolvers();
      state.held.push(gate.resolve);
      await gate.promise;
      return await read(folder, ...args);
    } finally {
      state.running--;
    }
  };
  const release = () => {
    for (const open of state.held.splice(0)) open();
  };
  return { state, release };
};

const docs = async (t, count) => {
  const dir = await useTemp(t);
  const storage = await open({ path: dir, schema: versioned });
  for (let n = 0; n < count; n++) {
    const id = await storage.insert({ title: 'a', n }, { entity: 'Doc' });
    await storage.update(id, { title: 'b', n });
  }
  await storage.close();
  const files = await openFiles(dir);
  const gate = gated(files);
  const reopened = await open({ files, schema: versioned });
  t.after(async () => {
    gate.state.armed = false;
    gate.release();
    await reopened.close();
    await files.close();
  });
  gate.state.armed = true;
  return { storage: reopened, ...gate };
};

test('a scan reads its records in groups of at most 32', async (t) => {
  const { storage, state, release } = await docs(t, 80);
  const query = { entity: 'Doc', where: { title: 'b' }, limit: 100 };
  const scanning = storage.query(query);
  const progress = { isDone: false };
  scanning.then(() => (progress.isDone = true));
  const isWaiting = () => progress.isDone || state.held.length > 0;
  while (!progress.isDone) {
    await until(isWaiting);
    release();
  }
  const { items } = await scanning;
  assert.equal(items.length, 80);
  assert.equal(state.most > 1, true);
  assert.equal(state.most <= 32, true);
});

test('a failed read ends the scan after the others of its group', async (t) => {
  const { storage, state, release } = await docs(t, 40);
  state.fail = new Error('read failed');
  const query = { entity: 'Doc', where: { title: 'b' }, limit: 100 };
  let error = null;
  const scanning = storage.query(query).catch((reason) => {
    error = reason;
  });
  await until(() => state.held.length > 1);
  const held = state.held.length;
  for (let n = 0; n < 4; n++) await new Promise(setImmediate);
  assert.equal(error, null);
  assert.equal(state.held.length >= held, true);
  state.armed = false;
  release();
  await scanning;
  assert.equal(error.message, 'read failed');
  assert.equal(state.running, 0);
});
