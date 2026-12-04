'use strict';

const assert = require('node:assert');
const path = require('node:path');

const runFsiTests = async (t, fsi, options = {}) => {
  const { getRoot, afterEach } = options;
  const joinPath = options.joinPath ?? path.join;

  const finish = async (dir) => {
    await afterEach?.(dir);
  };

  await t.test('write read exists and remove', async () => {
    const dir = await getRoot();
    try {
      assert.strictEqual(await fsi.exists(dir, 'a.txt'), false);
      await fsi.writeDurable(dir, 'a.txt', 'hello');
      assert.strictEqual(await fsi.exists(dir, 'a.txt'), true);
      assert.strictEqual(await fsi.readDurable(dir, 'a.txt'), 'hello');
      await fsi.removeDurable(dir, 'a.txt');
      assert.strictEqual(await fsi.exists(dir, 'a.txt'), false);
    } finally {
      await finish(dir);
    }
  });

  await t.test('write creates nested directories', async () => {
    const root = await getRoot();
    try {
      const nested = joinPath(root, 'x', 'y');
      await fsi.writeDurable(nested, 'f.json', '{}');
      assert.strictEqual(await fsi.exists(nested, 'f.json'), true);
      assert.strictEqual(await fsi.readDurable(nested, 'f.json'), '{}');
    } finally {
      await finish(root);
    }
  });

  await t.test('remove when missing does not throw', async () => {
    const dir = await getRoot();
    try {
      await fsi.removeDurable(dir, 'nope.txt');
      assert.strictEqual(await fsi.exists(dir, 'nope.txt'), false);
    } finally {
      await finish(dir);
    }
  });

  await t.test('list returns file names', async () => {
    const root = await getRoot();
    try {
      const dir = joinPath(root, 'list');
      assert.deepStrictEqual(await Array.fromAsync(fsi.entries(dir)), []);
      await fsi.writeDurable(dir, 'a.json', '{}');
      await fsi.writeDurable(dir, 'b.json', '{}');
      const names = await Array.fromAsync(fsi.entries(dir));
      assert.deepStrictEqual(names.toSorted(), ['a.json', 'b.json']);
    } finally {
      await finish(root);
    }
  });

  await t.test('read when missing returns null', async () => {
    const dir = await getRoot();
    try {
      assert.strictEqual(await fsi.readDurable(dir, 'missing.txt'), null);
    } finally {
      await finish(dir);
    }
  });
};

module.exports = { runFsiTests };
