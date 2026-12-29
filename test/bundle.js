'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs/promises');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const { build } = require('metarhia-build');

const { installMockOpfs } = require('./utils/mock-opfs.js');
const { useTemp } = require('./utils/temp.js');

const ROOT = path.join(__dirname, '..');
const BUNDLE = 'globalstorage.mjs';
const INPUTS = ['lib', 'build.json', 'package.json'];
const METAUTIL = path.dirname(require.resolve('metautil'));

const buildBundle = async (dir) => {
  for (const name of INPUTS) {
    const target = path.join(dir, name);
    await fs.cp(path.join(ROOT, name), target, { recursive: true });
  }
  build(dir);
  const metautil = path.join(METAUTIL, 'metautil.mjs');
  await fs.copyFile(metautil, path.join(dir, 'metautil.js'));
  const manifest = JSON.stringify({ type: 'module' });
  await fs.writeFile(path.join(dir, 'package.json'), manifest);
  return path.join(dir, BUNDLE);
};

test('browser bundle', async (t) => {
  const opfs = installMockOpfs();
  t.after(() => opfs.uninstall());
  const dir = await useTemp(t);
  const file = await buildBundle(dir);

  await t.test('committed file matches its sources', async () => {
    const built = await fs.readFile(file, 'utf8');
    const committed = await fs.readFile(path.join(ROOT, BUNDLE), 'utf8');
    assert.ok(built === committed, 'Run npm run build');
  });

  await t.test('stores plain and encrypted data', async () => {
    const { open } = await import(pathToFileURL(file));
    const storage = await open({ path: 'bundle' });
    const plain = { title: 'plain' };
    const secret = { title: 'secret' };
    await storage.saveData('plain', plain);
    await storage.saveData('secret', secret, { encrypted: true });
    assert.deepStrictEqual(await storage.loadData('plain'), plain);
    assert.deepStrictEqual(await storage.loadData('secret'), secret);
    assert.strictEqual(await storage.validate(), true);
  });

  await t.test('merges replica deltas', async () => {
    const { merge, increment } = await import(pathToFileURL(file));
    const state = merge({ title: 'old', votes: 1 }, { title: 'new' });
    assert.deepStrictEqual(state, { title: 'new', votes: 1 });
    assert.strictEqual(typeof increment, 'function');
  });
});
