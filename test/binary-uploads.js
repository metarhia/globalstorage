'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { open, createMemoryFiles } = require('..');

const namespace = 'media';
const root = `binaries/${namespace}`;
const bytes = Uint8Array.from({ length: 10 }, (_, i) => i + 1);
const other = Uint8Array.from({ length: 10 }, (_, i) => 20 - i);

const stored = async (files, kind = 'bodies') => ({
  pending: await files.list(`${root}/pending`),
  manifests: await files.list(`${root}/manifests`),
  bodies: await files.binary.bodies(`${root}/${kind}`),
});

const written = async (storage, content, options = {}) => {
  const draft = await storage.binary.open({ namespace, ...options });
  await draft.write(content, 0);
  return draft;
};

const sealed = async (storage, content) => {
  const draft = await written(storage, content);
  const ref = await draft.seal();
  await draft.close();
  return ref;
};

const readAll = async (storage, ref) => {
  const reader = await storage.binary.openSealed(ref);
  try {
    return await reader.read(0, ref.size);
  } finally {
    await reader.close();
  }
};

const openMemory = async (t, options = {}) => {
  const files = createMemoryFiles();
  const binary = { chunkSize: 4, ...options.binary };
  const storage = await open({ ...options, files, binary });
  t.after(() => storage.close());
  return { storage, files };
};

test('a reusing seal keeps the published body, not the draft', async (t) => {
  const { storage, files } = await openMemory(t);
  const ref = await sealed(storage, bytes);
  const [body] = (await stored(files)).bodies;
  const seen = [];
  const draft = await written(storage, bytes);
  const reused = await draft.seal({
    reuse: true,
    published: (published) => seen.push(published),
  });
  assert.deepEqual(reused, ref);
  assert.deepEqual(seen, [ref]);
  assert.deepEqual(await stored(files), {
    pending: [],
    manifests: [],
    bodies: [body],
  });
  // The seal holds the body it kept until the draft closes
  const held = await storage.collectBinary(namespace);
  assert.deepEqual(held.busy, [ref]);
  await draft.close();
  assert.deepEqual(await readAll(storage, ref), bytes);
  // Without the option the draft's bytes replace the published body
  const replacing = await written(storage, bytes);
  await replacing.seal();
  await replacing.close();
  assert.deepEqual(
    (await stored(files)).bodies.sort(),
    [body, replacing.id].sort(),
  );
  const invalid = await written(storage, bytes);
  t.after(() => invalid.close());
  await assert.rejects(invalid.seal({ reuse: 'yes' }), { name: 'TypeError' });
});

test('a reusing seal checks bytes as if nothing were there', async (t) => {
  const failures = [];
  for (const isPresent of [false, true]) {
    const { storage } = await openMemory(t);
    const source = await openMemory(t);
    const ref = await sealed(source.storage, bytes);
    const manifest = await source.storage.binary.manifest(ref);
    if (isPresent) await sealed(storage, bytes);
    const draft = await storage.binary.open({ namespace, manifest });
    const failed = (error) => [error.code, error.message];
    const write = await draft.write(other, 0).catch(failed);
    const seal = await draft.seal({ reuse: true }).catch(failed);
    await draft.close();
    failures.push([write, seal]);
  }
  assert.deepEqual(failures[0], [
    ['EINVALID', 'Binary chunk hash mismatch'],
    ['ECONFLICT', 'Binary has unconfirmed ranges'],
  ]);
  assert.deepEqual(failures[1], failures[0]);
});

test('a reusing seal publishes its bytes when the body went', async (t) => {
  const { storage, files } = await openMemory(t);
  const ref = await sealed(storage, bytes);
  const draft = await written(storage, bytes);
  const removed = await storage.collectBinary(namespace);
  assert.deepEqual(removed.removed, [ref]);
  assert.deepEqual(await draft.seal({ reuse: true }), ref);
  await draft.close();
  assert.deepEqual((await stored(files)).bodies, [draft.id]);
  assert.deepEqual(await readAll(storage, ref), bytes);
});

test('a stop between seal and publication leaves one body', async (t) => {
  const { storage, files } = await openMemory(t);
  const ref = await sealed(storage, bytes);
  const [body] = (await stored(files)).bodies;
  const stopped = new Error('stopped');
  const draft = await written(storage, bytes);
  const fail = () => {
    throw stopped;
  };
  await assert.rejects(draft.seal({ reuse: true, published: fail }), stopped);
  await draft.close();
  // The draft stays sealed and whole: a retry keeps the published body
  const left = await stored(files);
  assert.deepEqual(left.pending, [`${draft.id}.json`]);
  assert.deepEqual(left.bodies.sort(), [body, draft.id].sort());
  const { id } = draft;
  const resumed = await storage.binary.open({ namespace, id, existing: true });
  assert.deepEqual(await resumed.seal({ reuse: true }), ref);
  await resumed.close();
  assert.deepEqual(await stored(files), {
    pending: [],
    manifests: [],
    bodies: [body],
  });
  // Bytes whose removal failed are an orphan for collection
  const failing = await written(storage, bytes);
  const remove = files.binary.remove;
  files.binary.remove = async (folder, name) => {
    if (name === failing.id) throw new Error('disk');
    return remove(folder, name);
  };
  t.after(() => {
    files.binary.remove = remove;
  });
  assert.deepEqual(await failing.seal({ reuse: true }), ref);
  await failing.close();
  files.binary.remove = remove;
  const collected = await storage.collectBinary(namespace);
  assert.deepEqual(collected.removed, [ref]);
  assert.deepEqual(collected.orphans, [failing.id]);
  assert.deepEqual((await stored(files)).bodies, []);
});

test('a reusing seal keeps an encrypted body', async (t) => {
  const encryption = { [namespace]: 'media' };
  const { storage, files } = await openMemory(t, { binary: { encryption } });
  const ref = await sealed(storage, bytes);
  const before = await stored(files, 'ciphertext');
  assert.equal(before.bodies.length, 1);
  const draft = await written(storage, bytes);
  assert.deepEqual(await draft.seal({ reuse: true }), ref);
  await draft.close();
  assert.deepEqual(await stored(files, 'ciphertext'), before);
  assert.deepEqual(await readAll(storage, ref), bytes);
});
