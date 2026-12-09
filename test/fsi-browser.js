'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { installMockOpfs } = require('./utils/mock-opfs.js');
const { runFsiTests } = require('./utils/fsi.js');

test('browser filesystem adapter with an OPFS mock', async (t) => {
  const opfs = installMockOpfs();
  t.after(() => opfs.uninstall());

  const { openFiles } = require('../lib/fsi-browser.js');
  await runFsiTests(t, () => openFiles(`fsi-${crypto.randomUUID()}`));
  const files = await openFiles('type-mismatch');
  t.after(() => files.close());
  await files.write('records', 'bad-shard', 'malformed');
  await assert.rejects(files.read('records/bad-shard', 'body.json'), {
    name: 'TypeMismatchError',
  });
  await files.write('records/is-directory', 'file', 'malformed');
  await assert.rejects(files.read('records', 'is-directory'), {
    name: 'TypeMismatchError',
  });
});

test('browser part snapshots are reused and stay current', async (t) => {
  const opfs = installMockOpfs();
  t.after(() => opfs.uninstall());

  const { openFiles } = require('../lib/fsi-browser.js');
  const name = `bodies-${crypto.randomUUID()}`;
  const first = await openFiles(name);
  const second = await openFiles(name);
  t.after(() => Promise.all([first.close(), second.close()]));
  const folder = 'binaries/media/bodies';
  const body = crypto.randomUUID();
  const { partSize } = first;
  const length = partSize + 100;
  const bytes = new Uint8Array(length).map((_, i) => i % 251);
  await first.binary.write(folder, body, 0, bytes);
  const source = first.binary.open(folder, body);
  const handles = Object.getPrototypeOf(await navigator.storage.getDirectory());
  const { getFileHandle } = handles;
  let lookups = 0;
  handles.getFileHandle = function (...args) {
    lookups++;
    return getFileHandle.apply(this, args);
  };
  t.after(() => {
    handles.getFileHandle = getFileHandle;
  });
  for (let at = partSize - 50; at < partSize - 45; at++) {
    assert.deepEqual(await source.read(at, 80), bytes.subarray(at, at + 80));
  }
  const streamed = await new Response(source.stream(0, length, 999)).bytes();
  assert.deepEqual(streamed, bytes);
  assert.ok(lookups <= 2, `a stable body looked up ${lookups} parts`);
  await second.binary.remove(folder, body);
  await second.binary.write(folder, body, 0, Uint8Array.of(7, 7, 7));
  assert.equal(await first.binary.size(folder, body), 3);
  const replaced = await first.binary.read(folder, body, 0, 3);
  assert.deepEqual(replaced, Uint8Array.of(7, 7, 7));
});
