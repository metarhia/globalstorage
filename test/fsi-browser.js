'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');

const { installMockOpfs } = require('./utils/mock-opfs.js');
const { runFsiTests } = require('./utils/fsi.js');

const hash = (data) => createHash('sha256').update(data).digest('hex');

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

test('browser adapter writes parts in place and seals across', async (t) => {
  const opfs = installMockOpfs({ sync: true });
  t.after(() => opfs.uninstall());
  const { prototype } = globalThis.FileSystemFileHandle;
  const createSync = prototype.createSyncAccessHandle;
  let syncWrites = 0;
  prototype.createSyncAccessHandle = function () {
    syncWrites++;
    return createSync.call(this);
  };

  const { openFiles } = require('../lib/fsi-browser.js');
  await runFsiTests(t, () => openFiles(`sync-${crypto.randomUUID()}`));
  assert.ok(syncWrites > 0);
  const { BinaryStore } = require('../lib/binary.js');
  const files = await openFiles(`sync-store-${crypto.randomUUID()}`);
  const { partSize } = files;
  const chunkSize = 3 * 1024 * 1024;
  const store = new BinaryStore(files, { chunkSize });
  t.after(async () => {
    await store.close();
    await files.close();
  });
  const size = partSize + 777;
  const bytes = new Uint8Array(size).map((_, i) => (i * 3) % 241);
  const draft = await store.open({ namespace: 'media' });
  await draft.write(bytes.subarray(0, 1000), 0);
  await draft.write(bytes.subarray(1000), 1000);
  const patch = Uint8Array.of(1, 2, 3);
  await draft.write(patch, 10, { overwrite: true });
  bytes.set(patch, 10);
  const ref = await draft.seal();
  await draft.close();
  const manifest = await store.manifest(ref);
  assert.equal(manifest.digest, hash(bytes));
  assert.deepEqual(manifest.chunks, [
    hash(bytes.subarray(0, chunkSize)),
    hash(bytes.subarray(chunkSize)),
  ]);
  const reader = await store.openSealed(ref);
  t.after(() => reader.close());
  const across = bytes.subarray(partSize - 4, partSize + 4);
  assert.deepEqual(await reader.read(partSize - 4, 8), across);
  const blob = await reader.blob({ type: 'video/webm' });
  assert.equal(blob.type, 'video/webm');
  assert.deepEqual(await blob.bytes(), bytes);
  const slice = blob.slice(partSize - 4, partSize + 4);
  assert.deepEqual(await slice.bytes(), across);
});

test('browser part snapshots are reused and stay current', async (t) => {
  const opfs = installMockOpfs();
  t.after(() => opfs.uninstall());

  const { openFiles } = require('../lib/fsi-browser.js');
  const name = `bodies-${crypto.randomUUID()}`;
  const first = await openFiles(name);
  t.after(() => first.close());
  await assert.rejects(openFiles(name), { code: 'EBUSY' });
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
  await first.close();
  const second = await openFiles(name);
  t.after(() => second.close());
  await assert.rejects(first.write(folder, 'stale', 'old'), /Files are closed/);
  await assert.rejects(
    first.binary.write(folder, body, 0, Uint8Array.of(0)),
    /Files are closed/,
  );
  await second.binary.remove(folder, body);
  await second.binary.write(folder, body, 0, Uint8Array.of(7, 7, 7));
  assert.equal(await second.binary.size(folder, body), 3);
  const replaced = await second.binary.read(folder, body, 0, 3);
  assert.deepEqual(replaced, Uint8Array.of(7, 7, 7));
});
