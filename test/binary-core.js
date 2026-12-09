'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { createHash } = require('node:crypto');
const { BinaryStore, createMemoryFiles, openFiles, serveMedia } = require('..');
const { open } = require('..');
const { createHash: browserHash } = require('../lib/sha256-browser.js');
const { useTemp } = require('./utils/temp.js');

const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');

test('sparse transfers expose only verified chunks', async (t) => {
  const store = await open({
    memory: true,
    binary: { encryption: { vault: 'media' } },
  });
  t.after(() => store.close());
  const { binary } = store;
  const bytes = Uint8Array.of(1, 2, 3, 4, 5, 6);
  const manifest = {
    hash: 'sha256',
    chunkSize: 4,
    size: bytes.length,
    digest: hash(bytes),
    chunks: [hash(bytes.subarray(0, 4)), hash(bytes.subarray(4))],
  };
  for (const namespace of ['plain', 'vault']) {
    let draft = await binary.open({ namespace, manifest });
    const { id } = draft;
    const fragment = bytes.subarray(1, 5);
    const progress = await draft.write(fragment, 1);
    assert.deepEqual(progress.ranges, []);
    await assert.rejects(draft.read(1, 4), /not confirmed/i);
    await draft.close();
    draft = await binary.open({ namespace, id, existing: true });
    await assert.rejects(draft.write(Uint8Array.of(255), 0), {
      code: 'EINVALID',
      message: /chunk hash mismatch/,
    });
    await draft.write(bytes.subarray(0, 1), 0);
    assert.deepEqual((await draft.progress()).ranges, []);
    await draft.write(bytes.subarray(1, 4), 1);
    await draft.write(Uint8Array.of(255), 2);
    const completed = await draft.write(bytes.subarray(5), 5);
    assert.deepEqual(completed.ranges, [[0, bytes.length]]);
    const ref = await draft.seal();
    assert.equal(ref.digest, manifest.digest);
    await draft.close();
    const reader = await binary.openSealed(ref);
    assert.deepEqual(await reader.read(0, bytes.length), bytes);
    await reader.close();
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
    hash: 'sha256',
    size: bytes.length,
    chunkSize: 4,
    digest: hash(bytes),
    chunks: [hash(bytes.subarray(0, 4)), hash(bytes.subarray(4))],
  };
  const files = await openFiles(root);
  const binary = new BinaryStore(files);
  const draft = await binary.open({ namespace, manifest });
  const id = draft.id;
  await draft.write(bytes.subarray(4), 4);
  assert.deepEqual((await draft.progress()).ranges, [[4, 7]]);
  await assert.rejects(draft.write(Uint8Array.of(1, 1, 1, 1), 0), {
    code: 'EINVALID',
    message: /chunk hash mismatch/,
  });
  const input = bytes.slice(0, 4);
  const writing = draft.write(input, 0);
  input.fill(9);
  await writing;
  const ref = {
    namespace,
    hash: 'sha256',
    digest: manifest.digest,
    size: bytes.length,
  };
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
    code: 'ENOTFOUND',
  });
});

test('pending receipts bind the exact manifest', async (t) => {
  const files = createMemoryFiles();
  const binary = new BinaryStore(files);
  t.after(() => binary.close());
  const namespace = 'media';
  const bytes = Uint8Array.of(1, 2, 3, 4);
  const manifest = {
    hash: 'sha256',
    size: bytes.length,
    chunkSize: 2,
    digest: hash(bytes),
    chunks: [hash(bytes.subarray(0, 2)), hash(bytes.subarray(2))],
  };
  const draft = await binary.open({ namespace, manifest });
  const { id } = draft;
  await draft.write(bytes);
  const pending = `binaries/${namespace}/pending`;
  const manifests = `binaries/${namespace}/manifests`;
  const name = `${id}.json`;
  const receipt = JSON.parse(await files.read(pending, name));
  const changed = { ...receipt, manifest: null };
  await files.write(pending, name, JSON.stringify(changed));
  await assert.rejects(draft.progress(), /manifest is missing or changed/);
  await files.write(pending, name, JSON.stringify(receipt));
  const swapped = { ...manifest, chunks: manifest.chunks.toReversed() };
  await files.write(manifests, name, JSON.stringify(swapped));
  await assert.rejects(draft.seal(), /manifest is missing or changed/);
  await draft.close();
  await assert.rejects(
    binary.open({ namespace, id, existing: true }),
    /manifest is missing or changed/,
  );
  await assert.rejects(
    binary.openPreview({ namespace, id, size: bytes.length }),
    /manifest is missing or changed/,
  );
});

test('sealing checks durable chunks after reopening', async (t) => {
  const root = await useTemp(t);
  const namespace = 'media';
  const bytes = Uint8Array.of(1, 2, 3, 4);
  const manifest = {
    hash: 'sha256',
    size: bytes.length,
    chunkSize: 4,
    digest: hash(bytes),
    chunks: [hash(bytes)],
  };
  const files = await openFiles(root);
  const binary = new BinaryStore(files);
  const draft = await binary.open({ namespace, manifest });
  const { id } = draft;
  await draft.write(bytes);
  await binary.close();
  await files.close();

  const reopenedFiles = await openFiles(root);
  const reopened = new BinaryStore(reopenedFiles);
  t.after(async () => {
    await reopened.close();
    await reopenedFiles.close();
  });
  const bodies = `binaries/${namespace}/bodies`;
  await reopenedFiles.binary.write(bodies, id, 0, Uint8Array.of(255));
  const pending = await reopened.open({ namespace, id, existing: true });
  await assert.rejects(pending.seal(), {
    code: 'EINVALID',
    message: /does not match its manifest/,
  });
  assert.deepEqual(
    await reopenedFiles.list(`binaries/${namespace}/sealed`),
    [],
  );
});

test('seal scans within a one-chunk budget', async (t) => {
  const files = createMemoryFiles();
  const binary = new BinaryStore(files, {
    chunkSize: 4,
    maxInflightBytes: 4,
  });
  t.after(() => binary.close());
  const namespace = 'media';
  const first = Uint8Array.of(1, 2, 3, 4);
  const second = Uint8Array.of(5);
  const digest = hash(Uint8Array.of(1, 2, 3, 4, 5));
  for (const reopen of [false, true]) {
    let draft = await binary.open({ namespace });
    await draft.write(first);
    await draft.write(second);
    if (reopen) {
      const { id } = draft;
      await draft.close();
      draft = await binary.open({ namespace, id, existing: true });
    }
    assert.equal((await draft.seal()).digest, digest);
    await draft.close();
  }
});

test('resealing repairs a body and preserves its manifest', async (t) => {
  const files = createMemoryFiles();
  const original = new BinaryStore(files, { chunkSize: 4 });
  const replacement = new BinaryStore(files, { chunkSize: 2 });
  t.after(() => Promise.all([original.close(), replacement.close()]));
  const namespace = 'media';
  const bytes = Uint8Array.of(1, 2, 3, 4, 5);
  const draft = await original.open({ namespace });
  await draft.write(bytes);
  const ref = await draft.seal();
  const manifest = await original.manifest(ref);
  await draft.close();
  const reader = await original.openSealed(ref);
  const damaged = Uint8Array.of(255);
  await files.binary.write(
    `binaries/${namespace}/bodies`,
    draft.id,
    0,
    damaged,
  );

  const next = await replacement.open({ namespace });
  await next.write(bytes);
  await assert.rejects(next.seal({ authorize: () => false }), {
    code: 'EACCESS',
    message: /not authorized/,
  });
  const stillDamaged = await original.openSealed(ref);
  assert.deepEqual(await stillDamaged.read(0, 1), damaged);
  await stillDamaged.close();
  const { open } = files.binary;
  const reads = [];
  files.binary.open = (folder, body) => {
    const source = open(folder, body);
    const read = (offset, length) => {
      reads.push([body, offset, length]);
      return source.read(offset, length);
    };
    return { ...source, read };
  };
  assert.deepEqual(await next.seal(), ref);
  assert.deepEqual(reads, [
    [next.id, 0, bytes.length],
    [next.id, 0, bytes.length],
  ]);
  files.binary.open = open;
  assert.deepEqual(await replacement.manifest(ref), manifest);
  assert.deepEqual(await next.read(0, bytes.length), bytes);
  await next.close();

  const marks = () => [`${ref.hash}-${ref.digest}`];
  assert.deepEqual((await original.gc(namespace, marks)).orphans, []);
  await reader.close();
  assert.deepEqual((await original.gc(namespace, marks)).orphans, [draft.id]);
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
        await assert.rejects(copy.write(wrong, 0), {
          code: 'EINVALID',
          message: /chunk hash mismatch/,
        });
      }
      await copy.write(chunk, at);
    }
    assert.deepEqual(await copy.seal(), ref);
    await copy.close();
  }
  const plain = await binary.open({ namespace });
  await plain.write(patterned(10), 0);
  await assert.rejects(
    binary.open({ namespace, id: plain.id, existing: true, hash: 'tree' }),
    { code: 'ECONFLICT', message: /options conflict/ },
  );
  const ref = await plain.seal();
  assert.equal(ref.digest, hash(patterned(10)));
  assert.equal((await binary.manifest(ref)).hash, 'sha256');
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
  await assert.rejects(binary.open({ namespace, manifest, hash: 'sha256' }), {
    code: 'ECONFLICT',
    message: /conflicts with its manifest/,
  });
  const validated = await binary.validateManifest(
    { namespace, ...manifest },
    manifest,
  );
  const draft = await binary.open({ namespace, manifest: validated });
  const { id } = draft;
  await draft.close();
  const another = await binary.open({
    namespace: 'other',
    id,
    manifest: validated,
  });
  await another.close();
  const sameId = await binary.open({ namespace: 'other', id, existing: true });
  assert.deepEqual(sameId.manifest, validated);
  await sameId.close();
  const bodies = `binaries/${namespace}/bodies`;
  await files.binary.write(bodies, id, 0, bytes);
  // Writes keep the receipt, so only a crash leaves bytes it leaves out: a
  // draft is recovered once after the files are opened
  const same = await binary.open({ namespace, id, existing: true });
  assert.deepEqual(same.recovery, { checked: 0, confirmed: 0, bytes: 0 });
  await same.close();
  await binary.close();
  await files.close();
  const restarted = await openFiles(root);
  const after = new BinaryStore(restarted);
  const reopened = await after.open({ namespace, id, existing: true });
  assert.deepEqual(reopened.recovery, {
    checked: 2,
    confirmed: 2,
    bytes: bytes.length,
  });
  const ref = await reopened.seal();
  assert.equal(ref.digest, manifest.digest);
  await reopened.close();
  await after.close();
  await restarted.close();
});

test('each open recovers a bounded part of a sparse draft', async (t) => {
  const root = await useTemp(t);
  const namespace = 'media';
  const chunkSize = 4 * 1024 * 1024;
  const count = 20;
  const last = new Uint8Array(chunkSize).fill(7);
  const chunks = [];
  for (let i = 1; i < count; i++) chunks.push(hash(Uint8Array.of(i)));
  chunks.push(hash(last));
  const digest = hash(Uint8Array.of(0));
  const size = count * chunkSize;
  const manifest = { hash: 'sha256', size, chunkSize, digest, chunks };
  const files = await openFiles(root);
  const binary = new BinaryStore(files);
  const draft = await binary.open({ namespace, manifest });
  const { id } = draft;
  await draft.write(last, (count - 1) * chunkSize);
  await draft.close();
  await binary.close();
  await files.close();
  // The holes read as zeros and confirm nothing; an open after a restart
  // reads 64 MiB of them at most, and the next one goes on
  const restarted = await openFiles(root);
  const after = new BinaryStore(restarted);
  const checked = [];
  for (let i = 0; i < 3; i++) {
    const reopened = await after.open({ namespace, id, existing: true });
    checked.push(reopened.recovery.checked);
    assert.equal(reopened.recovery.confirmed, 0);
    await reopened.close();
  }
  assert.deepEqual(checked, [16, 3, 0]);
  await after.close();
  await restarted.close();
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
  await assert.rejects(binary.remove(ref), { code: 'EBUSY' });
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
  await assert.rejects(binary.remove(ref), { code: 'EBUSY' });
  await reader.close();
  assert.equal(await binary.remove(ref), true);
});

test('a media reader serves only its own resource', async (t) => {
  const files = createMemoryFiles();
  const binary = new BinaryStore(files);
  const twin = new BinaryStore(files);
  t.after(() => Promise.all([binary.close(), twin.close()]));
  const namespace = 'video';
  const write = async (byte) => {
    const draft = await binary.open({ namespace });
    await draft.write(new Uint8Array(8).fill(byte), 0);
    await draft.close();
    return { namespace, id: draft.id, size: 8 };
  };
  const first = await write(1);
  const second = await write(2);
  const authorized = [];
  const serve = (ref, reader) =>
    serveMedia(binary, new Request('http://localhost/'), ref, {
      pending: true,
      reader,
      authorize(resource) {
        authorized.push(resource);
        return true;
      },
    });
  const reader = await binary.openPreview(second);
  await assert.rejects(serve(first, reader), /does not match/);
  const foreign = await twin.openPreview(first);
  await assert.rejects(serve(first, foreign), /does not match/);
  await foreign.close();
  const response = await serve(second, reader);
  assert.deepEqual(await response.bytes(), new Uint8Array(8).fill(2));
  assert.deepEqual(authorized, [second]);
  await reader.close();
  await assert.rejects(serve(second, reader), /does not match/);
});

test('binary close releases previews before pending opens', async () => {
  const files = createMemoryFiles();
  const started = Promise.withResolvers();
  const lock = files.lock;
  let isWaiting = false;
  files.lock = (key, mode, task, options) => {
    if (isWaiting && mode === 'exclusive') started.resolve();
    return lock(key, mode, task, options);
  };
  const binary = new BinaryStore(files);
  const namespace = 'media';
  const draft = await binary.open({ namespace });
  const { id } = draft;
  await draft.write(Uint8Array.of(1));
  await draft.close();
  const preview = await binary.openPreview({ namespace, id, size: 1 });
  isWaiting = true;
  const pending = assert.rejects(
    binary.open({ namespace, id, existing: true }),
    { code: 'ECLOSED', message: /Binary store is closed/ },
  );
  await started.promise;
  const closing = binary.close();
  assert.equal(binary.close(), closing);
  await closing;
  await pending;
  await assert.rejects(preview.read(0, 1), /closed/);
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
  const garbage = await storage.collectBinary(namespace);
  assert.deepEqual(garbage.removed, [orphan]);
  await storage.delete(shared);
  assert.deepEqual((await storage.collectBinary(namespace)).removed, []);
  assert.equal(await storage.binary.has(before), true);
  assert.equal(await storage.binary.has(after), true);
});

test('targeted collection distinguishes hash schemes', async (t) => {
  const storage = await open({ memory: true });
  t.after(() => storage.close());
  const namespace = 'clips';
  const sealEmpty = async (hash) => {
    const draft = await storage.binary.open({ namespace, hash });
    const reference = await draft.seal();
    await draft.close();
    return reference;
  };
  const plain = await sealEmpty('sha256');
  const tree = await sealEmpty('tree');
  assert.equal(plain.digest, tree.digest);

  for (const options of [
    { digests: [tree.digest] },
    { references: undefined },
  ]) {
    await assert.rejects(storage.collectBinary(namespace, options), TypeError);
  }
  const empty = await storage.collectBinary(namespace, { references: [] });
  assert.deepEqual(empty.removed, []);
  assert.equal(await storage.binary.has(tree), true);

  const result = await storage.collectBinary(namespace, { references: [tree] });
  assert.deepEqual(result.removed, [tree]);
  assert.equal(await storage.binary.has(plain), true);
  assert.equal(await storage.binary.has(tree), false);
});
