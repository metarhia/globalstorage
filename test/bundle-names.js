'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { build } = require('metarhia-build');
const { browser, main } = require('../package.json');
const { useTemp } = require('./utils/temp.js');

const root = path.join(__dirname, '..');

test('browser builds resolve GlobalStorage and its Metautil import', () => {
  assert.equal(browser[`./${main}`], './globalstorage.mjs');
  assert.equal(browser['./metautil.js'], 'metautil');
});

// The modules of build.json share one scope in the browser bundle: a name
// declared by two of them fails there, though Node.js loads both. The
// bundle is built into a temporary folder, never over the tracked one,
// without the export list that build.js replaces
test('the browser modules declare each top-level name once', async (t) => {
  const dir = await useTemp(t);
  await fs.symlink(path.join(root, 'lib'), path.join(dir, 'lib'));
  for (const name of ['build.json', 'package.json']) {
    await fs.copyFile(path.join(root, name), path.join(dir, name));
  }
  build(dir);
  const bundle = path.join(dir, 'globalstorage.mjs');
  const text = await fs.readFile(bundle, 'utf8');
  const end = text.lastIndexOf('\nexport {\n');
  await fs.writeFile(bundle, end < 0 ? text : text.slice(0, end + 1));
  const check = promisify(execFile)(process.execPath, ['--check', bundle]);
  await assert.doesNotReject(check);
});
