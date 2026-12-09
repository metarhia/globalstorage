'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { createMemoryFiles, open, openFiles } = require('..');
const { useTemp } = require('./utils/temp.js');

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
