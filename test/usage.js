'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');

const { open } = require('..');
const { openFiles } = require('../lib/fsi-node.js');
const { createMemoryFiles } = require('../lib/fsi-memory.js');
const { withTemporary } = require('../lib/fsi-common.js');
const { measureUsage, totalUsage } = require('../lib/usage.js');
const { installMockOpfs } = require('./utils/mock-opfs.js');
const { useTemp } = require('./utils/temp.js');

const LARGE_SIZE = 64 * 1024;

const text = (size) => 'x'.repeat(size);

// One file of known size per area, plus drafts, bodies and strangers
const populate = async (files) => {
  await files.write('records/ab', 'a.json', text(10));
  await files.write('revisions/ab/a', 'h.json', text(20));
  await files.write('periods', 'state.json', text(3));
  await files.write('periods/records/0', '1.json', text(4));
  await files.write('staging', '0.json', text(5));
  await files.write('journal', '0.json', text(6));
  await files.write('keys', 'k.json', text(7));
  await files.write('state', 'meta.json', text(8));
  await files.write('sync', 'peer.json', text(9));
  await files.write('edits', 'session.json', text(18));
  await files.write('conflicts', 'slot.json', text(19));
  const ns = 'binaries/media';
  await files.write(`${ns}/pending`, 'draft.json', text(11));
  await files.binary.write(`${ns}/bodies`, 'draft', 0, new Uint8Array(100));
  await files.binary.write(`${ns}/bodies`, 'sealed', 0, new Uint8Array(200));
  await files.write(`${ns}/sealed`, 's.json', text(12));
  await files.write(`${ns}/manifests`, 'm.json', text(13));
  await files.write(`${ns}/pins`, 'p.json', text(14));
  await files.write(`${ns}/odd`, 'o.json', text(15));
  await files.write('strange/deep/er', 'z.json', text(16));
  await files.write('other', 'root.json', text(17));
};

const expected = {
  records: 10,
  revisions: 20,
  periods: 7,
  journals: 6,
  keys: 7,
  metadata: 8 + 9 + 18 + 19,
  binaries: 200 + 12 + 13 + 14,
  drafts: 11 + 100,
  temporary: 5,
  unrecognized: 15 + 16 + 17,
  indexes: 0,
};

const checkLayout = async (files, isAllocated) => {
  await populate(files);
  const areas = await measureUsage(files);
  for (const [name, bytes] of Object.entries(expected)) {
    assert.equal(areas[name].observable, bytes, name);
    assert.equal(areas[name].logical, bytes, name);
  }
  assert.deepEqual(areas.unrecognized.paths, [
    'binaries/media/odd',
    'other/root.json',
    'strange/deep/er',
  ]);
  assert.equal(areas.records.files, 1);
  assert.equal(areas.binaries.files, 4);
  const allocated = areas.records.allocated;
  if (isAllocated) assert.ok(allocated >= 10, 'allocated blocks');
  else assert.equal(areas.keys.allocated, null);
  const total = totalUsage(areas);
  const sum = Object.values(expected).reduce((a, b) => a + b, 0);
  assert.equal(total.observable, sum);
  assert.equal(total.partial, !isAllocated);
};

test('memory usage maps every folder to one area', async (t) => {
  const files = createMemoryFiles();
  t.after(() => files.close());
  await checkLayout(files, false);
});

test('Node usage reports allocated blocks and temporary files', async (t) => {
  const root = await useTemp(t);
  const files = await openFiles(root);
  t.after(() => files.close());
  await populate(files);
  await fs.writeFile(path.join(root, 'records', '.partial-x'), text(30));
  // NTFS keeps tiny files in its file table, with no blocks of their own
  await files.write('binaries/media/manifests', 'l.json', text(LARGE_SIZE));
  const areas = await measureUsage(files);
  assert.equal(areas.temporary.observable, 35);
  assert.equal(areas.records.observable, 10);
  assert.equal(areas.records.files, 1);
  assert.ok(areas.binaries.allocated >= LARGE_SIZE);
  assert.equal(areas.unrecognized.files, 3);
  const entries = await files.measure('records');
  assert.deepEqual(entries.map((e) => e.name).toSorted(), ['.partial-x', 'ab']);
  assert.deepEqual(await files.measure('absent'), []);
});

test('Node usage keeps the layout totals', async (t) => {
  const files = await openFiles(await useTemp(t));
  t.after(() => files.close());
  await populate(files);
  const areas = await measureUsage(files);
  for (const [name, bytes] of Object.entries(expected)) {
    assert.equal(areas[name].observable, bytes, name);
  }
  assert.notEqual(areas.keys.allocated, null);
  assert.equal(totalUsage(areas).partial, false);
});

test('browser usage walks body parts without allocated sizes', async (t) => {
  const opfs = installMockOpfs();
  t.after(() => opfs.uninstall());
  const { openFiles: openBrowser } = require('../lib/fsi-browser.js');
  const files = await openBrowser(`usage-${crypto.randomUUID()}`);
  t.after(() => files.close());
  await checkLayout(files, false);
  assert.deepEqual(await files.measure('absent'), []);
  const root = await files.measure();
  assert.ok(root.some((e) => e.name === 'records' && e.kind === 'folder'));
});

test('measure rejects unsafe folders', async (t) => {
  const files = createMemoryFiles();
  t.after(() => files.close());
  await assert.rejects(files.measure('../x'), TypeError);
});

const checkInterruptedWrites = async (t, files) => {
  const storage = await open({ files });
  t.after(() => storage.close());
  const id = await storage.insert({ content: 'kept' });
  const folders = [
    'records/ab',
    'revisions/ab/item',
    'state',
    'journal',
    'sync',
    'entries/ab/list',
    'binaries/media/pending',
  ];
  const cut = `.partial-${crypto.randomUUID()}`;
  for (const folder of folders) await files.write(folder, cut, 'cut');
  await files.write('unrelated', cut, 'kept');
  await files.write('state', '.partial-note', 'kept');
  await files.write('staging', 'import.json', 'kept');
  const signal = AbortSignal.abort();
  await assert.rejects(storage.validate({ signal }), { name: 'AbortError' });
  assert.equal(await files.read('state', cut), 'cut');
  await withTemporary(async (name) => {
    await files.write('sync', name, 'in progress');
    assert.deepEqual(await storage.validate(), { valid: true });
    assert.equal(await files.read('sync', name), 'in progress');
    await files.remove('sync', name);
  });
  for (const folder of folders) {
    assert.equal(await files.read(folder, cut), undefined, folder);
  }
  assert.equal(await files.read('unrelated', cut), 'kept');
  assert.equal(await files.read('state', '.partial-note'), 'kept');
  assert.equal(await files.read('staging', 'import.json'), 'kept');
  assert.deepEqual(await storage.get(id), { content: 'kept' });
};

test('validation removes abandoned Node writes', async (t) => {
  const files = await openFiles(await useTemp(t));
  await checkInterruptedWrites(t, files);
});

test('validation removes abandoned OPFS writes', async (t) => {
  const opfs = installMockOpfs();
  t.after(() => opfs.uninstall());
  const { openFiles: openBrowser } = require('../lib/fsi-browser.js');
  const files = await openBrowser(`cleanup-${crypto.randomUUID()}`);
  await checkInterruptedWrites(t, { ...files, indexedDB: false });
});

test('storage.usage reports areas and in-memory indexes', async (t) => {
  const schema = { entities: { Post: { title: 'string' } } };
  const storage = await open({ memory: true, schema });
  t.after(() => storage.close());
  const empty = await storage.usage();
  assert.equal(empty.root, 'memory');
  assert.equal(empty.areas.indexes.medium, 'memory');
  await storage.insert({ ok: true });
  const usage = await storage.usage();
  assert.ok(usage.areas.records.files >= 1);
  assert.ok(usage.areas.records.logical > 0);
  assert.equal(usage.areas.indexes.allocated, 0);
  assert.equal(usage.areas.unrecognized.files, 0);
  assert.equal(usage.total.partial, true);
  const control = new AbortController();
  control.abort();
  await assert.rejects(storage.usage({ signal: control.signal }), {
    name: 'AbortError',
  });
});

test('storage.usage on disk leaves nothing unrecognized', async (t) => {
  const root = await useTemp(t);
  const storage = await open({ path: root });
  const id = await storage.insert({ ok: true });
  await storage.edit(id, { reserve: true });
  await storage.audit({ event: 'x' });
  const usage = await storage.usage();
  const { areas } = usage;
  assert.deepEqual(areas.unrecognized.paths, []);
  assert.ok(areas.records.observable > 0);
  assert.ok(areas.entries.observable > 0);
  assert.ok(areas.metadata.observable > 0);
  assert.ok(areas.records.allocated >= areas.records.observable);
  assert.equal(usage.total.partial, false);
  await storage.close();
  await assert.rejects(storage.usage(), /closed/);
});
