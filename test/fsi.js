'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdir, symlink, readFile } = require('node:fs/promises');
const path = require('node:path');

const { openFiles } = require('../lib/fsi-node.js');
const { useTemp } = require('./utils/temp.js');
const { runFsiTests } = require('./utils/fsi.js');

test('Node filesystem adapter', async (t) => {
  await runFsiTests(t, async (subtest) => openFiles(await useTemp(subtest)));
});

test('Node adapter rejects symlink traversal below its root', async (t) => {
  const root = await useTemp(t);
  const outside = await useTemp(t);
  await mkdir(path.join(root, 'binaries'));
  await symlink(outside, path.join(root, 'binaries', 'remote'), 'dir');
  const files = await openFiles(root);
  t.after(() => files.close());
  await assert.rejects(
    files.read('binaries/remote', 'item.json'),
    /Not a directory/,
  );
  await assert.rejects(
    files.write('binaries/remote', 'item.json', 'outside'),
    /Not a directory/,
  );
  await assert.rejects(readFile(path.join(outside, 'item.json')), {
    code: 'ENOENT',
  });
});
