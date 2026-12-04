'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');

const { Permissions } = require('..');
const { fsi } = require('../lib/fsi-node.js');
const { useTemp } = require('./utils/temp.js');
const { openReplica, permissions } = require('./utils/records.js');

const BLOCK = 1024 * 1024;
const CHUNK = BLOCK / 4;
const hex = (bytes) => createHash('sha256').update(bytes).digest('hex');

const collect = async (source) => {
  const chunks = [];
  for await (const bytes of source) {
    assert.ok(bytes.length <= BLOCK);
    chunks.push(Buffer.from(bytes));
  }
  return Buffer.concat(chunks);
};

const command = (id) => ({
  id,
  entity: 'attachment',
  scope: 'local:files',
  fields: { name: id },
});

const binCount = async (directory) => {
  const files = await fs.readdir(path.join(directory, 'blobs'), {
    recursive: true,
  });
  return files.filter((name) => name.endsWith('.bin')).length;
};

test('Binary: recover chunks and stream a sealed file', async (t) => {
  const directory = await useTemp(t);
  const first = await openReplica(t, { path: directory });
  const bytes = Buffer.alloc(BLOCK + CHUNK / 2);
  for (let i = 0; i < bytes.length; i++) bytes[i] = i % 251;
  const size = bytes.length;
  const digest = hex(bytes);
  const chunk = (index) => bytes.subarray(index * CHUNK, (index + 1) * CHUNK);
  const chunks = Array.from({ length: 5 }, (_, index) => hex(chunk(index)));
  const manifest = { version: 1, size, chunkSize: CHUNK, chunks, digest };
  const namespace = 'account-1';
  const draft = await first.binary.open({
    id: 'download',
    namespace,
    manifest,
  });
  await assert.rejects(draft.write(Buffer.alloc(CHUNK), 0), /chunk bytes/);
  await assert.rejects(draft.write(chunk(0), 1), /chunk bytes/);
  await draft.write(chunk(4), BLOCK);
  await draft.write(chunk(0), 0);
  assert.deepEqual((await draft.progress()).received, [0, 4]);
  await assert.rejects(draft.seal(), /incomplete/);
  assert.equal(await first.read('file'), null);
  const pending = path.join(directory, 'pending');
  assert.deepEqual((await fs.readdir(pending)).sort(), [
    'p-download.json',
    'p-download.part',
  ]);
  await draft.close();
  await first.close();

  const corrupt = await fs.open(path.join(pending, 'p-download.part'), 'r+');
  try {
    await corrupt.write(Buffer.of(253), 0, 1, 5);
    await corrupt.sync();
  } finally {
    await corrupt.close();
  }

  const restored = await openReplica(t, { path: directory });
  const file = await restored.binary.open({ id: 'download' });
  assert.deepEqual((await file.progress()).received, [4]);
  await assert.rejects(
    collect(file.read({ offset: CHUNK, length: 1 })),
    /not available/,
  );
  assert.deepEqual(
    await collect(file.read({ offset: BLOCK, length: 35 })),
    bytes.subarray(BLOCK, BLOCK + 35),
  );
  for (const index of [3, 2, 0, 1]) {
    await file.write(chunk(index), index * CHUNK);
  }
  const { data } = await restored.binary.publish(file, command('file'));
  assert.deepEqual(data.binary, { namespace, digest, size });
  await file.complete();
  await file.close();
  assert.equal(await restored.binary.open({ id: 'download' }), null);
  assert.deepEqual(await fs.readdir(pending), []);
  assert.equal(await binCount(directory), 1);
  await assert.rejects(
    restored.binary.open({ record: 'file', permissions: new Permissions() }),
    /unavailable/,
  );
  await assert.rejects(
    restored.binary.open({ record: 'file' }),
    /permission session/,
  );
  await restored.close();

  const reopened = await openReplica(t, { path: directory });
  const opens = t.mock.method(fsi, 'openBinary');
  const sealed = await reopened.binary.open({
    record: 'file',
    permissions,
  });
  assert.deepEqual(await sealed.manifest(), manifest);
  const offset = BLOCK - 300;
  assert.deepEqual(
    await collect(sealed.read({ offset })),
    bytes.subarray(offset),
  );
  await assert.rejects(
    collect(sealed.read({ offset: size, length: 1 })),
    /range/i,
  );
  const second = await reopened.binary.open({ record: 'file', permissions });
  await sealed.close();
  assert.deepEqual(await collect(second.read()), bytes);
  assert.equal(opens.mock.callCount(), 1);
  await second.close();
});

test('Binary: an interrupted overwrite withdraws confirmation', async (t) => {
  const directory = await useTemp(t);
  const first = await openReplica(t, { path: directory });
  const open = fsi.openBinary;
  let interrupted = false;
  const mock = t.mock.method(fsi, 'openBinary', async (...args) => {
    const writer = await open(...args);
    return {
      ...writer,
      async write(bytes, offset) {
        if (!interrupted) return writer.write(bytes, offset);
        await writer.write(bytes.subarray(0, 2), offset);
        throw new Error('Interrupted write');
      },
    };
  });
  const draft = await first.binary.open({
    id: 'recording',
    namespace: 'account',
  });
  const bytes = Buffer.from('abcdefgh');
  assert.equal(await draft.write(bytes.subarray(4), 4), bytes.length);
  assert.deepEqual((await draft.progress()).ranges, [[4, 8]]);
  await assert.rejects(collect(draft.read()), /not available/);
  await draft.write(bytes.subarray(0, 4), 0);
  assert.equal(await draft.write(bytes.subarray(1, 3), 1), bytes.length);
  await assert.rejects(draft.write(Buffer.of(0), 1), /conflicts/);
  await assert.rejects(
    draft.write(Buffer.of(0), bytes.length, { overwrite: true }),
    /extent/,
  );
  const replacement = Buffer.from('1234');
  interrupted = true;
  await assert.rejects(draft.write(Buffer.from('xyz')), /Interrupted write/);
  assert.equal((await draft.progress()).size, bytes.length);
  await assert.rejects(
    draft.write(replacement, 2, { overwrite: true }),
    /Interrupted write/,
  );
  await draft.close();
  await first.close();
  mock.mock.restore();

  const next = await openReplica(t, { path: directory });
  const recovered = await next.binary.open({ id: 'recording' });
  assert.equal((await recovered.progress()).size, bytes.length);
  assert.deepEqual((await recovered.progress()).ranges, [
    [0, 2],
    [6, 8],
  ]);
  await assert.rejects(
    collect(recovered.read({ offset: 2, length: 4 })),
    /not available/,
  );
  await assert.rejects(recovered.seal(), /incomplete/);
  assert.equal(
    await recovered.write(replacement, 2, { overwrite: true }),
    bytes.length,
  );
  replacement.copy(bytes, 2);
  assert.deepEqual(await collect(recovered.read()), bytes);
  const { data } = await next.binary.publish(recovered, command('recorded'));
  assert.equal(data.binary.digest, hex(bytes));
  await recovered.close();
});

test('Binary: scoped deduplication, pins, and eviction', async (t) => {
  const directory = await useTemp(t);
  const first = await openReplica(t, { path: directory });
  const bytes = Buffer.alloc(CHUNK + 20, 64);
  for (const [id, namespace] of [
    ['recorded', 'account-1'],
    ['duplicate', 'account-1'],
    ['other', 'account-2'],
  ]) {
    const file = await first.binary.open({ id, namespace, size: bytes.length });
    await file.write(bytes.subarray(0, CHUNK));
    await file.write(bytes.subarray(CHUNK));
    const { data } = await first.binary.publish(file, command(id));
    assert.deepEqual(data.binary, {
      digest: hex(bytes),
      size: bytes.length,
      namespace,
    });
    await file.close();
  }
  assert.equal(await binCount(directory), 2);
  const {
    data: { binary: reference },
  } = await first.read('recorded');
  await first.binary.pin(reference);
  assert.equal(await first.binary.gc(), 0);
  await first.close();

  const replica = await openReplica(t, { path: directory });
  assert.equal(await replica.binary.evict(reference, { remote: true }), false);
  await replica.binary.pin(reference, false);
  assert.equal(await replica.binary.evict(reference), false);
  const request = new AbortController();
  const source = await replica.binary.open({
    record: 'recorded',
    permissions,
    signal: request.signal,
  });
  const read = source.read();
  assert.equal((await read.next()).done, false);
  assert.equal(await replica.binary.evict(reference, { remote: true }), false);
  request.abort();
  assert.equal((await read.next()).done, true);
  await assert.rejects(source.manifest(), { name: 'AbortError' });
  assert.equal(await replica.binary.evict(reference, { remote: true }), false);
  await source.close();
  assert.equal(await replica.binary.evict(reference, { remote: true }), true);
  assert.deepEqual((await replica.read('recorded')).data.binary, reference);
  await assert.rejects(
    replica.binary.open({ record: 'duplicate', permissions }),
    /missing/,
  );
  assert.equal(await binCount(directory), 1);
});

test('Binary: recover a seal and collect an abandoned blob', async (t) => {
  const directory = await useTemp(t);
  const first = await openReplica(t, { path: directory });
  const bytes = Buffer.from('publication');
  const namespace = 'account-1';
  const transfer = await first.binary.open({ id: 'draft', namespace });
  await transfer.write(bytes);
  const save = fsi.writeDurable;
  const mock = t.mock.method(fsi, 'writeDurable', async (dir, name, value) => {
    if (dir.includes('/blobs/')) throw new Error('Interrupted seal');
    await save(dir, name, value);
  });
  await assert.rejects(
    first.binary.publish(transfer, command('file')),
    /Interrupted seal/,
  );
  assert.equal(await first.read('file'), null);
  await transfer.close();
  await first.close();
  mock.mock.restore();

  const replica = await openReplica(t, { path: directory });
  assert.equal(await replica.binary.gc(), 0);
  const draft = await replica.binary.open({ id: 'draft' });
  assert.equal((await draft.progress()).sealed, true);
  const { digest, size } = await draft.seal();
  assert.equal(digest, hex(bytes));
  const reference = { digest, size, namespace };
  assert.equal(await replica.binary.evict(reference, { remote: true }), false);
  await Promise.all([draft.abort(), draft.abort()]);
  assert.equal(await replica.binary.gc(), 0);
  await draft.close();
  assert.equal(await replica.binary.gc(), 1);
  assert.equal(await binCount(directory), 0);
});

test('Binary: a blocked transfer leaves other operations live', async (t) => {
  const replica = await openReplica(t);
  const open = fsi.openBinary;
  const blocked = Promise.withResolvers();
  const resume = Promise.withResolvers();
  t.mock.method(fsi, 'openBinary', async (dir, name, options) => {
    const writer = await open(dir, name, options);
    if (name !== 'p-slow.part') return writer;
    return {
      ...writer,
      async flush() {
        blocked.resolve();
        await resume.promise;
        await writer.flush();
      },
    };
  });
  const namespace = 'account-1';
  const slow = await replica.binary.open({ id: 'slow', namespace });
  const same = await replica.binary.open({ id: 'slow' });
  const fast = await replica.binary.open({ id: 'fast', namespace });
  const writing = slow.write(Buffer.from('a'));
  try {
    await blocked.promise;
    assert.equal((await same.progress()).size, 0);
    const queued = same.write(Buffer.from('b'));
    const independent = Promise.all([
      fast.write(Buffer.from('c')),
      replica.assign(
        'attachment',
        'record',
        { name: 'available' },
        { scope: 'local:files' },
      ),
    ]);
    const [size, record] = await Promise.race([
      independent,
      delay(2000, undefined, { ref: false }).then(() => {
        throw new Error('Independent transfer or record was blocked');
      }),
    ]);
    assert.equal(size, 1);
    assert.equal(record.data.name, 'available');
    assert.equal((await same.progress()).size, 0);
    resume.resolve();
    assert.equal(await writing, 1);
    assert.equal(await queued, 2);
    assert.deepEqual(await collect(same.read()), Buffer.from('ab'));
  } finally {
    resume.resolve();
    await Promise.all([slow.close(), same.close(), fast.close()]);
  }
});
