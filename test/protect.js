'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { openFiles } = require('../lib/fsi-node.js');
const { createMemoryFiles } = require('../lib/fsi-memory.js');
const { installMockOpfs } = require('./utils/mock-opfs.js');
const { useTemp } = require('./utils/temp.js');

const checkProtect = async (files) => {
  assert.equal(typeof files.protect, 'function');
  const result = await files.protect(async () => {
    await files.write('state', 'a.json', '{}');
    return 42;
  });
  assert.equal(result, 42);
  assert.equal(await files.read('state', 'a.json'), '{}');
  const failure = new Error('Task failed');
  await assert.rejects(
    files.protect(async () => {
      throw failure;
    }),
    (error) => error === failure,
  );
};

test('memory files expose protect', async () => {
  const files = createMemoryFiles();
  await checkProtect(files);
  await files.close();
});

test('Node files expose protect', async (t) => {
  const files = await openFiles(await useTemp(t));
  t.after(() => files.close());
  await checkProtect(files);
});

test('browser files expose protect', async (t) => {
  const { uninstall } = installMockOpfs();
  t.after(() => uninstall());
  const { openFiles: openBrowser } = require('../lib/fsi-browser.js');
  const files = await openBrowser(`protect-${crypto.randomUUID()}`);
  t.after(() => files.close());
  await checkProtect(files);
});
