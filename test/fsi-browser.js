'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');

const { installMockOpfs } = require('./utils/mock-opfs.js');
const { runFsiTests, checkMoves } = require('./utils/fsi.js');
const { startExecutor, connectExecutor } = require('./utils/owner.js');
const { countSyncWrites, isPending } = require('./utils/owner.js');

const PART_SIZE = 4 * 1024 * 1024;

const hash = (data) => createHash('sha256').update(data).digest('hex');

test('browser filesystem adapter with an OPFS mock', async (t) => {
  const opfs = installMockOpfs();
  t.after(() => opfs.uninstall());

  const { openFiles } = require('../lib/fsi-browser.js');
  const open = () => openFiles(`fsi-${crypto.randomUUID()}`);
  await runFsiTests(t, open, PART_SIZE);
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

test('a browser without a native move writes and removes', async (t) => {
  const opfs = installMockOpfs();
  t.after(() => opfs.uninstall());
  const { MockFileHandle } = require('./utils/mock-opfs.js');
  const native = Object.getOwnPropertyDescriptor(
    MockFileHandle.prototype,
    'move',
  );
  delete MockFileHandle.prototype.move;
  t.after(() =>
    Object.defineProperty(MockFileHandle.prototype, 'move', native),
  );
  const { openFiles } = require('../lib/fsi-browser.js');
  const files = await openFiles(`fsi-${crypto.randomUUID()}`);
  t.after(() => files.close());
  await checkMoves(files);
});

test('a failed fallback move leaves no empty target', async (t) => {
  const opfs = installMockOpfs();
  t.after(() => opfs.uninstall());
  const { MockFileHandle } = require('./utils/mock-opfs.js');
  const { prototype } = MockFileHandle;
  const native = Object.getOwnPropertyDescriptor(prototype, 'move');
  const writable = prototype.createWritable;
  delete prototype.move;
  t.after(() => {
    Object.defineProperty(prototype, 'move', native);
    prototype.createWritable = writable;
  });
  const { openFiles } = require('../lib/fsi-browser.js');
  const files = await openFiles(`fsi-${crypto.randomUUID()}`);
  t.after(() => files.close());
  await files.write('staging', 'a.json', 'A');
  await files.write('target', 'b.json', 'old');
  // Every write into the target fails before it is committed
  prototype.createWritable = async function (...args) {
    const stream = await writable.apply(this, args);
    const failed = () => Promise.reject(new Error('Injected write failure'));
    return { ...stream, close: failed };
  };
  const moves = [
    ['a.json', 'a.json'],
    ['a.json', 'b.json'],
  ];
  for (const entry of moves) {
    await assert.rejects(files.move('staging', 'target', [entry]), {
      message: 'Injected write failure',
    });
  }
  // A target the move created goes; one that was there keeps its text
  assert.deepEqual(await files.list('target'), ['b.json']);
  assert.equal(await files.read('target', 'b.json'), 'old');
  assert.equal(await files.read('staging', 'a.json'), 'A');
});

test('a first write cut short leaves no file behind', async (t) => {
  const opfs = installMockOpfs();
  t.after(() => opfs.uninstall());
  const { MockFileHandle } = require('./utils/mock-opfs.js');
  const { prototype } = MockFileHandle;
  const writable = prototype.createWritable;
  t.after(() => {
    prototype.createWritable = writable;
  });
  const { openFiles } = require('../lib/fsi-browser.js');
  const files = await openFiles(`fsi-${crypto.randomUUID()}`);
  t.after(() => files.close());
  const look = async () => ({
    names: await files.list('state'),
    text: await files.read('state', 'meta.json'),
  });
  // What a next start finds when the context ends before the text is written
  const seen = [];
  prototype.createWritable = async function (...args) {
    seen.push(await look());
    return writable.apply(this, args);
  };
  await files.write('state', 'meta.json', 'first');
  await files.write('state', 'meta.json', 'second');
  assert.deepEqual(seen, [
    { names: [], text: undefined },
    { names: ['meta.json'], text: 'first' },
  ]);
  assert.deepEqual(await look(), { names: ['meta.json'], text: 'second' });
  prototype.createWritable = async () => {
    throw new Error('Injected write failure');
  };
  await assert.rejects(files.write('state', 'other.json', 'text'), {
    message: 'Injected write failure',
  });
  const entries = await files.measure('state');
  assert.deepEqual(
    entries.map(({ name }) => name),
    ['meta.json'],
  );
});

test('overlapping first writes of one file all succeed', async (t) => {
  const opfs = installMockOpfs();
  t.after(() => opfs.uninstall());
  const { openFiles } = require('../lib/fsi-browser.js');
  const files = await openFiles(`fsi-${crypto.randomUUID()}`);
  t.after(() => files.close());
  const texts = ['a', 'b', 'c', 'd'];
  await Promise.all(texts.map((text) => files.write('keys', 'one', text)));
  assert.equal(await files.read('keys', 'one'), 'd', 'the last one stays');
  const entries = await files.measure('keys');
  assert.equal(entries.length, 1);
  const { KeyStore } = require('../lib/keys.js');
  const keys = new KeyStore(files);
  const ids = ['first', 'second', 'third', 'fourth'];
  await Promise.all(ids.map((id) => keys.loadOrCreate(id, 'data')));
  const reopened = new KeyStore(files);
  for (const id of ids) assert.equal((await reopened.load(id)).version, 1);
});

test('browser executors write parts in place and seal across', async (t) => {
  const { uninstall, browser } = installMockOpfs();
  t.after(() => uninstall());
  const executor = startExecutor(browser);
  t.after(() => executor.server.close());
  const syncWrites = countSyncWrites();
  t.after(() => syncWrites.restore());

  const { openFiles } = require('../lib/fsi-browser.js');
  const openAttached = async () => {
    const path = `sync-${crypto.randomUUID()}`;
    const files = await openFiles(path);
    await connectExecutor(executor, files, path);
    return files;
  };
  await runFsiTests(t, openAttached, PART_SIZE);
  assert.ok(syncWrites.count > 0);
  const { BinaryStore } = require('../lib/binary.js');
  const files = await openAttached();
  const before = syncWrites.count;
  const chunkSize = 3 * 1024 * 1024;
  const store = new BinaryStore(files, { chunkSize });
  t.after(async () => {
    await store.close();
    await files.close();
  });
  const size = PART_SIZE + 777;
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
  const across = bytes.subarray(PART_SIZE - 4, PART_SIZE + 4);
  assert.deepEqual(await reader.read(PART_SIZE - 4, 8), across);
  const blob = await reader.blob({ type: 'video/webm' });
  assert.equal(blob.type, 'video/webm');
  assert.deepEqual(await blob.bytes(), bytes);
  const slice = blob.slice(PART_SIZE - 4, PART_SIZE + 4);
  assert.deepEqual(await slice.bytes(), across);
  assert.ok(syncWrites.count > before);
});

test('browser part snapshots are reused and stay current', async (t) => {
  const opfs = installMockOpfs();
  t.after(() => opfs.uninstall());

  const { openFiles } = require('../lib/fsi-browser.js');
  const name = `bodies-${crypto.randomUUID()}`;
  const first = await openFiles(name);
  t.after(() => first.close());
  assert.equal(first.owner.generation, 1);
  const contender = openFiles(name);
  assert.ok(await isPending(contender));
  const folder = 'binaries/media/bodies';
  const body = crypto.randomUUID();
  const length = PART_SIZE + 100;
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
  for (let at = PART_SIZE - 50; at < PART_SIZE - 45; at++) {
    assert.deepEqual(await source.read(at, 80), bytes.subarray(at, at + 80));
  }
  assert.deepEqual(await source.read(0, length), bytes);
  assert.ok(lookups <= 2, `a stable body looked up ${lookups} parts`);
  await first.close();
  const second = await contender;
  t.after(() => second.close());
  assert.equal(second.owner.generation, 2);
  assert.equal(first.owner.signal.reason.code, 'ECLOSED');
  const closed = { code: 'ECLOSED', message: /Files are closed/ };
  await assert.rejects(first.write(folder, 'stale', 'old'), closed);
  await assert.rejects(
    first.binary.write(folder, body, 0, Uint8Array.of(0)),
    closed,
  );
  await second.binary.remove(folder, body);
  await second.binary.write(folder, body, 0, Uint8Array.of(7, 7, 7));
  assert.equal(await second.binary.size(folder, body), 3);
  const replaced = await second.binary.read(folder, body, 0, 3);
  assert.deepEqual(replaced, Uint8Array.of(7, 7, 7));
});
