'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdir, symlink, readFile } = require('node:fs/promises');
const path = require('node:path');

const { openFiles } = require('../lib/fsi-node.js');
const { createMemoryFiles } = require('../lib/fsi-memory.js');
const { readJsonState, writeJsonState } = require('../lib/fsi-common.js');
const { useTemp } = require('./utils/temp.js');
const { runFsiTests, checkMoves } = require('./utils/fsi.js');

test('Node filesystem adapter', async (t) => {
  await runFsiTests(t, async (subtest) => openFiles(await useTemp(subtest)));
});

test('memory files move between folders', async () => {
  await checkMoves(createMemoryFiles());
});

test('Node adapter rejects symlink traversal below its root', async (t) => {
  const root = await useTemp(t);
  const outside = await useTemp(t);
  await mkdir(path.join(root, 'binaries'));
  await symlink(outside, path.join(root, 'binaries', 'remote'), 'dir');
  const files = await openFiles(root);
  t.after(() => files.close());
  await assert.rejects(files.read('binaries/remote', 'item.json'), {
    code: 'ECORRUPT',
    message: /Not a directory/,
  });
  await assert.rejects(files.write('binaries/remote', 'item.json', 'outside'), {
    code: 'ECORRUPT',
    message: /Not a directory/,
  });
  await assert.rejects(readFile(path.join(outside, 'item.json')), {
    code: 'ENOENT',
  });
});

test('JSON state files are missing or corrupt', async () => {
  const files = createMemoryFiles();
  assert.equal(await readJsonState(files, 'state', 'a.json'), undefined);
  await writeJsonState(files, 'state', 'a.json', { epoch: 1 });
  assert.equal(await files.read('state', 'a.json'), '{"epoch":1}');
  assert.deepEqual(await readJsonState(files, 'state', 'a.json'), { epoch: 1 });
  await files.write('state', 'a.json', '{"epoch":');
  await assert.rejects(readJsonState(files, 'state', 'a.json'), {
    code: 'ECORRUPT',
  });
});

test('open refuses a file system without a contract member', async () => {
  const { open } = require('..');
  const files = createMemoryFiles();
  await assert.rejects(open({ files: { ...files, move: undefined } }), {
    name: 'TypeError',
    message: 'File system lacks move()',
  });
  const binary = { ...files.binary, bodies: undefined };
  await assert.rejects(open({ files: { ...files, binary } }), {
    name: 'TypeError',
    message: 'File system lacks binary.bodies()',
  });
  const storage = await open({ files });
  await storage.close();
});
