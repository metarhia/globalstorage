'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { createHash } = require('node:crypto');
const { BinaryStore, createMemoryFiles, openFiles, serveMedia } = require('..');
const { open, Permissions } = require('..');
const { createHash: browserHash } = require('../lib/sha256-browser.js');
const { Connection, tick } = require('./utils/metacom.js');
const { useTemp } = require('./utils/temp.js');

const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');

test('concurrent downloads share a completed destination', async (t) => {
  const store = await open({ memory: true });
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const digest = hash(new Uint8Array());
  const ref = { namespace: 'media', digest, size: 0 };
  const manifest = { version: 1, chunkSize: 4, chunks: [], digest, size: 0 };
  const connection = new Connection({
    globalstorage: {
      async manifest() {
        entered.resolve();
        await release.promise;
        return manifest;
      },
    },
  });
  connection.open();
  t.after(async () => {
    release.resolve();
    connection.close();
    await store.close();
  });
  const rules = [{ namespace: 'media', write: true, sync: true }];
  const options = { connection, access: Permissions.local(rules) };
  const first = store.sync.download(ref, options);
  await entered.promise;
  const second = store.sync.download(ref, options);
  const controller = new AbortController();
  const cancelled = store.sync.download(ref, {
    ...options,
    signal: controller.signal,
  });
  const stopped = assert.rejects(cancelled, /cancel one waiting transfer/);
  await tick();
  controller.abort(new Error('cancel one waiting transfer'));
  await stopped;
  release.resolve();
  assert.deepEqual(await Promise.all([first, second]), [ref, ref]);
  assert.equal(connection.calls.length, 1);
});

test('temporary downloads discard interrupted ranges', async (t) => {
  const files = createMemoryFiles();
  const store = await open({ files });
  t.after(() => store.close());
  const bytes = Uint8Array.of(1, 2, 3, 4, 5, 6);
  const digest = hash(bytes);
  const ref = { namespace: 'source', digest, size: bytes.length };
  const manifest = {
    version: 1,
    chunkSize: 4,
    size: bytes.length,
    digest,
    chunks: [hash(bytes.subarray(0, 4)), hash(bytes.subarray(4))],
  };
  let interrupted = true;
  const readers = new Map();
  const connection = new Connection({
    globalstorage: {
      manifest: () => manifest,
      readRange({ offset, length, streamId }) {
        if (offset === 4 && interrupted) throw new Error('Interrupted range');
        readers.get(streamId).bytes = bytes.subarray(offset, offset + length);
        return { length };
      },
    },
  });
  connection.createReadable = () => {
    const id = crypto.randomUUID();
    const stream = {
      id,
      async *[Symbol.asyncIterator]() {
        yield stream.bytes;
        readers.delete(id);
      },
      terminate: () => readers.delete(id),
    };
    readers.set(id, stream);
    return stream;
  };
  connection.open();
  t.after(() => connection.close());
  for (const retainPartial of [true, false]) {
    const namespace = retainPartial ? 'resumable' : 'transit';
    const access = Permissions.local([{ namespace, write: true, sync: true }]);
    const destination = { ...ref, namespace };
    const options = { connection, access, destination, retainPartial };
    interrupted = true;
    await assert.rejects(
      store.sync.download(ref, options),
      /Interrupted range/,
    );
    const receipts = await files.list(`binaries/${namespace}/pending`);
    assert.equal(receipts.length, retainPartial ? 1 : 0);
    connection.calls.length = 0;
    interrupted = false;
    assert.deepEqual(await store.sync.download(ref, options), destination);
    const offsets = connection.calls
      .filter(({ method }) => method === 'globalstorage/readRange')
      .map(({ args }) => args.offset);
    assert.deepEqual(offsets, retainPartial ? [4] : [0, 4]);
  }
});

test('binary receipt withdraws only interrupted overwrite bytes', async (t) => {
  const files = createMemoryFiles();
  const binary = new BinaryStore(files, { chunkSize: 4 });
  t.after(() => binary.close());
  const draft = await binary.open({ namespace: 'media' });
  const original = Uint8Array.of(1, 2, 3, 4, 5, 6);
  await draft.write(original);
  const write = files.binary.write;
  files.binary.write = async () => {
    throw new Error('injected overwrite failure');
  };
  const patch = Uint8Array.of(9, 8);
  await assert.rejects(
    draft.write(patch, 2, { overwrite: true }),
    /injected overwrite failure/,
  );
  assert.deepEqual((await draft.progress()).ranges, [
    [0, 2],
    [4, 6],
  ]);
  assert.deepEqual(await draft.read(0, 2), original.subarray(0, 2));
  assert.deepEqual(await draft.read(4, 2), original.subarray(4, 6));
  await assert.rejects(draft.read(2, 2), /not confirmed/);
  files.binary.write = write;
  await draft.write(patch, 2);
  const ref = await draft.seal();
  const expected = Uint8Array.of(1, 2, 9, 8, 5, 6);
  assert.equal(ref.digest, hash(expected));
  assert.deepEqual(await draft.read(0, expected.length), expected);
});

test('verified ranges and frozen publications survive reopening', async (t) => {
  const root = await useTemp(t);
  const namespace = 'media';
  const bytes = Uint8Array.of(0, 1, 2, 3, 4, 5, 6);
  const manifest = {
    size: bytes.length,
    chunkSize: 4,
    digest: hash(bytes),
    chunks: [hash(bytes.subarray(0, 4)), hash(bytes.subarray(4))],
  };
  const files = await openFiles(root);
  const binary = new BinaryStore(files);
  const draft = await binary.open({ namespace, manifest });
  const id = draft.id;
  await binary.receive(draft, 4, bytes.subarray(4));
  assert.deepEqual((await draft.progress()).ranges, [[4, 7]]);
  await assert.rejects(
    binary.receive(draft, 0, Uint8Array.of(1, 1, 1, 1)),
    /chunk hash mismatch/,
  );
  const input = bytes.slice(0, 4);
  const writing = binary.receive(draft, 0, input);
  input.fill(9);
  await writing;
  const ref = { namespace, digest: manifest.digest, size: bytes.length };
  await assert.rejects(
    draft.seal({
      published() {
        throw new Error('injected record publication failure');
      },
    }),
    /injected record publication failure/,
  );
  await draft.close();
  await binary.close();
  await files.close();

  const reopenedFiles = await openFiles(root);
  const reopened = new BinaryStore(reopenedFiles);
  t.after(async () => {
    await reopened.close();
    await reopenedFiles.close();
  });
  const collected = await reopened.gc(namespace, () => []);
  assert.deepEqual(collected.removed, []);
  const pending = await reopened.open({ namespace, id, existing: true });
  const authorize = async (reference, read) => {
    assert.deepEqual(reference, ref);
    assert.deepEqual(await read(0, bytes.length), bytes);
    return true;
  };
  let published;
  const result = await pending.seal({
    authorize,
    published(reference) {
      published = reference;
    },
  });
  assert.deepEqual(result, ref);
  assert.deepEqual(published, ref);
  await pending.close();
  await assert.rejects(reopened.open({ namespace, id, existing: true }), {
    code: 'BINARY_MISSING',
  });
});

const LEAF = 64 * 1024;

const leafHash = (bytes) =>
  createHash('sha256').update(Uint8Array.of(0)).update(bytes).digest();

const nodeHash = (left, right) =>
  createHash('sha256').update(Uint8Array.of(1)).update(left).update(right);

const treeRoot = (hashes) => {
  if (hashes.length === 0) return createHash('sha256').digest();
  if (hashes.length === 1) return hashes[0];
  let k = 1;
  while (k * 2 < hashes.length) k *= 2;
  const left = treeRoot(hashes.slice(0, k));
  return nodeHash(left, treeRoot(hashes.slice(k))).digest();
};

const treeOf = (bytes) => {
  const leaves = [];
  for (let at = 0; at < bytes.length; at += LEAF) {
    leaves.push(leafHash(bytes.subarray(at, at + LEAF)));
  }
  return treeRoot(leaves).toString('hex');
};

const patterned = (size) => {
  const bytes = new Uint8Array(size);
  for (let i = 0; i < size; i++) bytes[i] = (i * 31 + (i >> 9)) & 255;
  return bytes;
};

test('tree hash seals an RFC 6962 root over 64 KiB leaves', async (t) => {
  const chunkSize = 2 * LEAF;
  const binary = new BinaryStore(createMemoryFiles(), { chunkSize });
  const target = new BinaryStore(createMemoryFiles(), { chunkSize });
  t.after(async () => {
    await binary.close();
    await target.close();
  });
  const namespace = 'media';
  const sizes = [0, 1, LEAF, LEAF + 1, chunkSize, 5 * LEAF + 7];
  for (const size of sizes) {
    const bytes = patterned(size);
    const draft = await binary.open({ namespace, hash: 'tree' });
    if (size > 0) await draft.write(bytes, 0);
    const ref = await draft.seal();
    await draft.close();
    assert.equal(ref.digest, treeOf(bytes));
    assert.equal(ref.size, size);
    const manifest = await binary.manifest(ref);
    assert.equal(manifest.hash, 'tree');
    const chunks = [];
    for (let at = 0; at < size; at += chunkSize) {
      chunks.push(treeOf(bytes.subarray(at, at + chunkSize)));
    }
    assert.deepEqual(manifest.chunks, chunks);
    const copy = await target.open({ namespace, manifest });
    for (let at = 0; at < size; at += chunkSize) {
      const chunk = bytes.subarray(at, at + chunkSize);
      if (at === 0) {
        const wrong = chunk.slice();
        wrong[0] ^= 1;
        await assert.rejects(
          target.receive(copy, 0, wrong),
          /chunk hash mismatch/,
        );
      }
      await target.receive(copy, at, chunk);
    }
    assert.deepEqual(await copy.seal(), ref);
    await copy.close();
  }
  const plain = await binary.open({ namespace });
  await plain.write(patterned(10), 0);
  await assert.rejects(
    binary.open({ namespace, id: plain.id, existing: true, hash: 'tree' }),
    /options conflict/,
  );
  const ref = await plain.seal();
  assert.equal(ref.digest, hash(patterned(10)));
  assert.equal((await binary.manifest(ref)).hash, undefined);
  await plain.close();
});

test('tree hash checks chunk sizes, options and recovery', async (t) => {
  const root = await useTemp(t);
  const files = await openFiles(root);
  const namespace = 'media';
  const odd = new BinaryStore(files, { chunkSize: 3 * LEAF });
  await assert.rejects(
    odd.open({ namespace, hash: 'tree' }),
    /power-of-two chunk size/,
  );
  await assert.rejects(odd.open({ namespace, hash: 'md5' }), /Invalid/);
  await odd.close();
  const bytes = patterned(3 * LEAF + 5);
  const chunks = [0, 1].map((i) =>
    treeOf(bytes.subarray(i * 2 * LEAF, (i + 1) * 2 * LEAF)),
  );
  const manifest = {
    size: bytes.length,
    chunkSize: 2 * LEAF,
    digest: treeOf(bytes),
    chunks,
    hash: 'tree',
  };
  const binary = new BinaryStore(files);
  await assert.rejects(
    binary.open({ namespace, manifest: { ...manifest, chunkSize: 3 * LEAF } }),
    /Invalid binary manifest/,
  );
  await assert.rejects(
    binary.open({ namespace, manifest, hash: 'sha256' }),
    /conflicts with its manifest/,
  );
  const draft = await binary.open({ namespace, manifest });
  const { id } = draft;
  await draft.close();
  const bodies = `binaries/${namespace}/bodies`;
  await files.binary.write(bodies, id, 0, bytes);
  const reopened = await binary.open({ namespace, id, existing: true });
  assert.deepEqual(reopened.recovery, {
    checked: 2,
    confirmed: 2,
    bytes: bytes.length,
  });
  const ref = await reopened.seal();
  assert.equal(ref.digest, manifest.digest);
  await reopened.close();
  await binary.close();
  await files.close();
});

test('media ranges and cancellation keep reader protection', async (t) => {
  const files = createMemoryFiles();
  const binary = new BinaryStore(files);
  t.after(() => binary.close());
  const draft = await binary.open({ namespace: 'video' });
  const payload = Uint8Array.of(0, 1, 2, 3, 4, 5);
  const writer = draft.writer().getWriter();
  await writer.write(payload.subarray(0, 2));
  await writer.write(payload.subarray(2));
  await writer.close();
  const ref = await draft.seal();
  await draft.close();

  const url = 'http://localhost/media';
  const head = await serveMedia(
    binary,
    new Request(url, { method: 'HEAD', headers: { Range: 'bytes=-2' } }),
    ref,
  );
  assert.equal(head.status, 206);
  assert.equal(head.headers.get('Content-Range'), 'bytes 4-5/6');
  assert.equal(head.body, null);
  const invalid = await serveMedia(
    binary,
    new Request(url, { headers: { Range: 'bytes=6-' } }),
    ref,
  );
  assert.equal(invalid.status, 416);
  assert.equal(invalid.headers.get('Content-Range'), 'bytes */6');

  let lifetime;
  const control = new AbortController();
  const response = await serveMedia(binary, new Request(url), ref, {
    signal: control.signal,
    waitUntil(promise) {
      lifetime = promise;
    },
  });
  await assert.rejects(binary.remove(ref), { code: 'BINARY_BUSY' });
  control.abort();
  await assert.rejects(response.arrayBuffer(), { name: 'AbortError' });
  await lifetime;
  await binary.pin(ref);
  const available = () => true;
  await assert.rejects(
    binary.evict(ref, { remoteAvailable: available }),
    /Pinned/,
  );
  await binary.pin(ref, false);
  assert.equal(await binary.evict(ref, { remoteAvailable: available }), true);
});

test('media reuses a caller reader and readers make blobs', async (t) => {
  const files = createMemoryFiles();
  const binary = new BinaryStore(files);
  t.after(() => binary.close());
  const draft = await binary.open({ namespace: 'video' });
  const payload = Uint8Array.of(9, 8, 7, 6, 5, 4, 3);
  await draft.write(payload, 0);
  const ref = await draft.seal();
  await draft.close();

  const reader = await binary.openSealed(ref);
  const url = 'http://localhost/media';
  const ranges = [
    ['bytes=0-2', Uint8Array.of(9, 8, 7)],
    ['bytes=4-', Uint8Array.of(5, 4, 3)],
  ];
  for (const [range, expected] of ranges) {
    const request = new Request(url, { headers: { Range: range } });
    const response = await serveMedia(binary, request, ref, { reader });
    assert.equal(response.status, 206);
    assert.deepEqual(await response.bytes(), expected);
  }
  assert.deepEqual(await reader.read(1, 2), Uint8Array.of(8, 7));
  const other = { ...ref, digest: hash(Uint8Array.of(1)) };
  await assert.rejects(
    serveMedia(binary, new Request(url), other, { reader }),
    /does not match/,
  );
  const blob = await reader.blob({ type: 'video/mp4' });
  assert.equal(blob.type, 'video/mp4');
  assert.deepEqual(await blob.bytes(), payload);
  await assert.rejects(binary.remove(ref), { code: 'BINARY_BUSY' });
  await reader.close();
  assert.equal(await binary.remove(ref), true);
});

test('embedded WebAssembly SHA-256 preserves interleaved hash context', () => {
  const left = browserHash('sha256');
  const right = browserHash('sha256');
  const a = new Uint8Array(65_537).fill(42);
  const b = Uint8Array.of(0, 4, 192, 255);
  left.update(a.subarray(0, 32_769));
  right.update(b.subarray(0, 3));
  left.update(a.subarray(32_769));
  right.update(b.subarray(3));
  assert.equal(left.digest('hex'), hash(a));
  assert.equal(right.digest('hex'), hash(b));
});

test('collection keeps shared bodies and retained history', async (t) => {
  const schema = {
    entities: {
      Asset: { strategy: 'mutable' },
      Edit: { strategy: 'versioned' },
    },
  };
  const storage = await open({ memory: true, schema });
  t.after(() => storage.close());
  const namespace = 'clips';
  const make = async (byte) => {
    const draft = await storage.binary.open({ namespace });
    await draft.write(Uint8Array.of(byte));
    const ref = await draft.seal();
    await draft.close();
    return ref;
  };
  const before = await make(1);
  const after = await make(2);
  const orphan = await make(3);
  const original = await storage.insert(
    { binary: before },
    { entity: 'Asset' },
  );
  const shared = await storage.insert(
    { related: [before] },
    { entity: 'Asset' },
  );
  const edit = await storage.insert({ binary: before }, { entity: 'Edit' });
  await storage.update(edit, { binary: after });
  await storage.delete(original);
  const digests = [before.digest, after.digest];
  const selected = await storage.collectBinary(namespace, { digests });
  assert.deepEqual(selected.removed, []);
  assert.equal(await storage.binary.has(orphan), true);
  await storage.delete(shared);
  const garbage = await storage.collectBinary(namespace);
  assert.deepEqual(garbage.removed, [orphan.digest]);
  assert.equal(await storage.binary.has(before), true);
  assert.equal(await storage.binary.has(after), true);
});
