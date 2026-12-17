'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { open } = require('..');
const { useTemp } = require('./utils/temp.js');

const Note = { fields: { title: 'string' }, indexes: ['title'] };
const schema = { entities: { Note } };
const note = { entity: 'Note' };

const ids = async (storage, title) => {
  const query = { entity: 'Note', where: { title } };
  const { items } = await storage.query(query);
  return items.map((item) => item.id);
};

test('an index ahead of the files is not trusted later', async (t) => {
  const dir = await useTemp(t);
  const earlier = await useTemp(t);
  const first = await open({ path: dir, schema });
  await first.insert({ title: 'a' }, note);
  assert.equal((await ids(first, 'a')).length, 1);
  await first.close();
  await fs.cp(dir, earlier, { recursive: true });
  const second = await open({ path: dir, schema });
  await second.insert({ title: 'lost' }, note);
  assert.equal((await ids(second, 'lost')).length, 1);
  await second.close();

  // The files lose their last commit, the index keeps it
  const indexes = path.join(earlier, 'indexes');
  await fs.rm(indexes, { recursive: true });
  await fs.cp(path.join(dir, 'indexes'), indexes, { recursive: true });
  const storage = await open({ path: earlier, schema });
  t.after(() => storage.close());
  const id = await storage.insert({ title: 'b' }, note);
  assert.deepEqual(await ids(storage, 'b'), [id]);
  assert.deepEqual(await ids(storage, 'lost'), []);
  assert.equal((await ids(storage, 'a')).length, 1);
});

test('memory and file indexes page a query in one order', async (t) => {
  const dir = await useTemp(t);
  const memory = await open({ memory: true, schema });
  const disk = await open({ path: dir, schema });
  t.after(() => Promise.all([memory.close(), disk.close()]));
  for (let n = 0; n < 60; n++) {
    const id = `note-${n}`;
    const data = { title: n % 3 === 0 ? 'x' : 'y' };
    await memory.insert(data, { ...note, id });
    await disk.insert(data, { ...note, id });
  }
  const walk = async (storage) => {
    const pages = [];
    let cursor;
    do {
      const query = { entity: 'Note', where: { title: 'y' }, limit: 7 };
      const page = await storage.query(cursor ? { ...query, cursor } : query);
      pages.push(page.items.map((item) => item.id));
      cursor = page.cursor;
    } while (cursor);
    return pages;
  };
  const pages = await walk(memory);
  assert.equal(pages.flat().length, 40);
  assert.deepEqual(await walk(disk), pages);
});
