'use strict';

const assert = require('node:assert/strict');

// Entries move one by one: a missing source rejects after the entries
// before it moved, and an existing target is replaced
const checkMoves = async (files) => {
  const target = 'revisions/ab/abcd';
  await files.write('staging', 'a.json', 'A');
  await files.write('staging', 'b.json', 'B');
  await files.write(target, '2.json', 'old');
  await files.move('staging', target, [
    ['a.json', '1.json'],
    ['b.json', '2.json'],
  ]);
  assert.equal(await files.read(target, '1.json'), 'A');
  assert.equal(await files.read(target, '2.json'), 'B');
  assert.deepEqual(await files.list('staging'), []);
  await files.write('staging', 'c.json', 'C');
  await assert.rejects(
    files.move('staging', target, [
      ['c.json', '3.json'],
      ['missing.json', '4.json'],
    ]),
    { code: 'ENOTFOUND' },
  );
  assert.equal(await files.read(target, '3.json'), 'C');
  assert.equal(await files.read(target, '4.json'), undefined);
  await assert.rejects(files.move('nowhere', target, [['x.json', 'x.json']]), {
    code: 'ENOTFOUND',
  });
  await assert.rejects(files.move('staging', target, [['../a', 'b']]), {
    name: 'TypeError',
  });
  await files.write('staging', 'd.json', 'D');
  const control = new AbortController();
  control.abort();
  const options = { signal: control.signal };
  await assert.rejects(
    files.move('staging', target, [['d.json', '5.json']], options),
    { name: 'AbortError' },
  );
  assert.equal(await files.read('staging', 'd.json'), 'D');
  await files.move('staging', target, []);
  assert.deepEqual((await files.list(target)).toSorted(), [
    '1.json',
    '2.json',
    '3.json',
  ]);
};

// A backend that splits bodies into parts passes the part size, so the
// positional test crosses a part boundary
const runFsiTests = async (t, open, partSize = Infinity) => {
  await t.test('writes, replaces and removes files', async (subtest) => {
    const files = await open(subtest);
    subtest.after(() => files.close());
    assert.equal(await files.read('state', 'a.txt'), undefined);
    await files.write('state', 'a.txt', 'hello');
    assert.equal(await files.read('state', 'a.txt'), 'hello');
    await files.write('state', 'a.txt', 'new');
    assert.equal(await files.read('state', 'a.txt'), 'new');
    await files.remove('state', 'a.txt');
    assert.equal(await files.read('state', 'a.txt'), undefined);
    await files.remove('state', 'nope.txt');
    await files.remove('missing', 'nope.txt');
  });

  await t.test(
    'creates nested directories and lists files',
    async (subtest) => {
      const files = await open(subtest);
      subtest.after(() => files.close());
      assert.deepEqual(await files.list('x/y'), []);
      await Promise.all([
        files.write('x/y', 'a.json', '{}'),
        files.write('x/y', 'b.json', '{}'),
      ]);
      await files.write('x/y/z', 'c.json', '{}');
      assert.equal(await files.read('x/y', 'a.json'), '{}');
      assert.deepEqual((await files.list('x/y')).toSorted(), [
        'a.json',
        'b.json',
      ]);
      // What a write cut short left is named on request, to be removed
      await files.write('x/y', '.partial-1', '{');
      const names = await files.list('x/y', { temporary: true });
      assert.deepEqual(names.toSorted(), ['.partial-1', 'a.json', 'b.json']);
    },
  );

  await t.test('abort leaves a committed file readable', async (subtest) => {
    const files = await open(subtest);
    subtest.after(() => files.close());
    await files.write('state', 'a.json', '{}');
    const control = new AbortController();
    control.abort();
    const options = { signal: control.signal };
    await assert.rejects(files.write('state', 'a.json', '[]', options), {
      name: 'AbortError',
    });
    assert.equal(await files.read('state', 'a.json'), '{}');
  });

  await t.test(
    'positional binary writes and sources cross a part',
    async (subtest) => {
      const files = await open(subtest);
      subtest.after(() => files.close());
      const { binary } = files;
      const position = Number.isFinite(partSize) ? partSize - 2 : 4;
      const folder = 'binaries/media';
      const body = 'recording';
      const payload = Uint8Array.of(1, 2, 3, 4);
      assert.equal(await binary.size(folder, body), -1);
      await binary.write(folder, body, position, payload);
      await binary.write(folder, body, position + 1, Uint8Array.of(9, 8));
      const expected = Uint8Array.of(1, 9, 8, 4);
      assert.deepEqual(await binary.read(folder, body, position, 4), expected);
      const source = binary.open?.(folder, body);
      if (source) {
        assert.deepEqual(
          await source.read(position + 1, 2),
          Uint8Array.of(9, 8),
        );
        await source.close?.();
      }
      assert.equal(await binary.size(folder, body), position + 4);
      await binary.truncate(folder, body, position + 1);
      assert.equal(await binary.size(folder, body), position + 1);
      assert.deepEqual(await binary.bodies(folder), [body]);
      await binary.remove(folder, body);
      assert.equal(await binary.size(folder, body), -1);
    },
  );

  await t.test('moves files between folders', async (subtest) => {
    const files = await open(subtest);
    subtest.after(() => files.close());
    await checkMoves(files);
  });
};

module.exports = { runFsiTests, checkMoves };
