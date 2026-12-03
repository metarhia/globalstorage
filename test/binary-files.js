'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash } = require('node:crypto');

const { useTemp } = require('./utils/temp.js');
const { openReplica } = require('./utils/records.js');

const BLOCK = 1024 * 1024;
const CHUNK = BLOCK / 4;
const sha = (bytes) => createHash('sha256').update(bytes).digest();
const hex = (bytes) => sha(bytes).toString('hex');
const allow = () => true;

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

test('Binary: sparse ranges recover, seal and stream', async (t) => {
  const directory = await useTemp(t);
  const first = await openReplica(t, { path: directory });
  const bytes = Buffer.alloc(BLOCK + CHUNK / 2);
  for (let i = 0; i < bytes.length; i++) bytes[i] = i % 251;
  const size = bytes.length;
  const left = sha(Buffer.concat([Buffer.of(0), bytes.subarray(0, BLOCK)]));
  const right = sha(Buffer.concat([Buffer.of(0), bytes.subarray(BLOCK)]));
  const digest = hex(Buffer.concat([Buffer.of(1), left, right]));
  const chunk = (index) => bytes.subarray(index * CHUNK, (index + 1) * CHUNK);
  const chunks = Array.from({ length: 5 }, (_, index) => hex(chunk(index)));
  const manifest = { version: 1, size, chunkSize: CHUNK, chunks, digest };
  const transfer = { id: 'download', namespace: 'account-1', manifest };
  await first.beginBinary(transfer);
  await assert.rejects(
    first.writeBinaryChunk(transfer.id, 0, Buffer.alloc(CHUNK)),
    /digest|bytes/i,
  );
  await first.writeBinaryChunk(transfer.id, 4, chunk(4));
  await first.writeBinaryChunk(transfer.id, 0, chunk(0));
  assert.deepEqual((await first.resumeBinary(transfer.id)).received, [0, 4]);
  assert.equal(await first.read('file'), null);
  const pending = path.join(directory, 'pending');
  const part = path.join(pending, 'p-download.part');
  assert.deepEqual((await fs.readdir(pending)).sort(), [
    'p-download.json',
    'p-download.part',
  ]);
  await first.close();
  const corrupt = await fs.open(part, 'r+');
  try {
    await corrupt.write(Buffer.of(253), 0, 1, 5);
    await corrupt.sync();
  } finally {
    await corrupt.close();
  }
  const restored = await openReplica(t, { path: directory });
  assert.deepEqual((await restored.resumeBinary(transfer.id)).received, [4]);
  await assert.rejects(
    collect(
      restored.readPendingBinary(transfer.id, { offset: CHUNK, length: 1 }),
    ),
    /not available/,
  );
  assert.deepEqual(
    await collect(
      restored.readPendingBinary(transfer.id, { offset: BLOCK, length: 35 }),
    ),
    bytes.subarray(BLOCK, BLOCK + 35),
  );
  for (const index of [3, 2, 0, 1]) {
    await restored.writeBinaryChunk(transfer.id, index, chunk(index));
  }
  const result = await restored.publishBinary(transfer.id, command('file'));
  assert.deepEqual(result.data.binary, {
    namespace: transfer.namespace,
    digest,
    size,
  });
  assert.deepEqual(await fs.readdir(pending), []);
  const blobFiles = await fs.readdir(path.join(directory, 'blobs'), {
    recursive: true,
  });
  assert.equal(blobFiles.filter((name) => name.endsWith('.bin')).length, 1);
  await assert.rejects(
    restored.binaryManifest('file', () => false),
    /unavailable/,
  );
  await assert.rejects(collect(restored.readBinary('file')), /unavailable/);
  const sealed = await restored.binaryManifest('file', allow);
  assert.equal(sealed.digest, digest);
  assert.equal(sealed.chunkSize, BLOCK);
  const offset = BLOCK - 300;
  const length = size - offset;
  assert.deepEqual(
    await collect(restored.readBinary('file', { offset, length }, allow)),
    bytes.subarray(offset),
  );
  await assert.rejects(
    collect(restored.readBinary('file', { offset: size, length: 1 }, allow)),
    /range/i,
  );
  await restored.close();
  const reopened = await openReplica(t, { path: directory });
  assert.deepEqual(await reopened.binaryManifest('file', allow), sealed);
  assert.deepEqual(
    await collect(reopened.readBinary('file', {}, allow)),
    bytes,
  );
});

test('Binary: recording patches and scoped deduplication', async (t) => {
  const directory = await useTemp(t);
  const replica = await openReplica(t, { path: directory });
  const bytes = Buffer.alloc(CHUNK + 20, 64);
  await replica.beginBinary({ id: 'recording', namespace: 'account-1' });
  for (const offset of [0, CHUNK / 2, CHUNK]) {
    const piece = bytes.subarray(offset, offset + CHUNK / 2);
    assert.equal(
      await replica.appendBinary('recording', piece, { offset }),
      offset + piece.length,
    );
  }
  await assert.rejects(
    replica.patchBinary('recording', bytes.length, Buffer.of(42)),
    /extent|exceeds/,
  );
  const patch = Buffer.of(0x1a, 0x45, 0xdf, 0xa3);
  const offset = 64 * 1024 - 2;
  assert.equal(
    await replica.patchBinary('recording', offset, patch),
    bytes.length,
  );
  patch.copy(bytes, offset);
  const recorded = await replica.publishBinary(
    'recording',
    command('recorded'),
  );
  assert.deepEqual(
    await collect(replica.readBinary('recorded', {}, allow)),
    bytes,
  );
  for (const [transfer, namespace] of [
    ['duplicate', 'account-1'],
    ['other', 'account-2'],
  ]) {
    await replica.beginBinary({ id: transfer, namespace });
    await replica.appendBinary(transfer, bytes);
    const result = await replica.publishBinary(transfer, command(transfer));
    assert.equal(result.data.binary.digest, recorded.data.binary.digest);
    assert.equal(result.data.binary.namespace, namespace);
  }
  const blobFiles = await fs.readdir(path.join(directory, 'blobs'), {
    recursive: true,
  });
  assert.equal(blobFiles.filter((name) => name.endsWith('.bin')).length, 2);
  assert.equal(
    await replica.evictUnreferencedBinary(recorded.data.binary),
    false,
  );
  const controller = new AbortController();
  const source = replica.readBinary(
    'recorded',
    { signal: controller.signal },
    allow,
  );
  assert.equal((await source.next()).done, false);
  controller.abort();
  assert.equal((await source.next()).done, true);
});
