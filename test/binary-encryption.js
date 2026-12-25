'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { open, openFiles, createMemoryFiles } = require('..');
const { useTemp } = require('./utils/temp.js');

const PART_SIZE = 4 * 1024 * 1024;

test('encrypted file replays a torn overwrite after rotation', async (t) => {
  const root = await useTemp(t);
  const namespace = 'vault';
  const encryption = { vault: 'media' };
  const files = await openFiles(root);
  let interrupt = false;
  const binary = {
    ...files.binary,
    async write(folder, body, at, data, options) {
      if (interrupt && folder.endsWith('/ciphertext')) {
        interrupt = false;
        await files.binary.write(folder, body, at, data.subarray(0, 33));
        throw new Error('interrupted');
      }
      return files.binary.write(folder, body, at, data, options);
    },
  };
  const first = await open({
    files: { ...files, binary },
    binary: { encryption },
  });
  const expected = Buffer.alloc(100000, 0x41);
  const handle = await first.binary.open({ namespace });
  const { id } = handle;
  await handle.write(expected, 0);
  interrupt = true;
  await assert.rejects(
    handle.write(Uint8Array.of(66), 70, { overwrite: true }),
    /interrupted/,
  );
  await first.close();
  const next = await open({ path: root, binary: { encryption } });
  const resumed = await next.binary.open({ namespace, id, existing: true });
  assert.deepEqual(
    Buffer.from(await resumed.read(0, 70)),
    expected.subarray(0, 70),
  );
  assert.deepEqual(
    Buffer.from(await resumed.read(71, 50)),
    expected.subarray(71, 121),
  );
  await resumed.write(Uint8Array.of(67), 70);
  expected[70] = 67;
  await next.keys.rotate('media');
  const reference = await resumed.seal();
  await resumed.close();
  await next.close();
  const folder = path.join(root, 'binaries', namespace, 'ciphertext');
  assert.deepEqual(await fs.readdir(folder), [`${id}.bin`]);
  const payload = await fs.readFile(path.join(folder, `${id}.bin`));
  assert.equal(payload.includes(Buffer.alloc(50, 65)), false);
  const omitted = await open({ path: root });
  await assert.rejects(omitted.binary.manifest(reference), {
    code: 'ECONFLICT',
    message: /key does not match/,
  });
  await omitted.close();
  const reopened = await open({ path: root, binary: { encryption } });
  t.after(() => reopened.close());
  const reader = await reopened.binary.openSealed(reference);
  assert.deepEqual(
    Buffer.from(await reader.read(0, expected.length)),
    expected,
  );
  payload[6] ^= 1;
  await fs.writeFile(path.join(folder, `${id}.bin`), payload);
  await assert.rejects(reader.read(0, 1));
  await reader.close();
  const result = await reopened.collectBinary(namespace, {
    references: [reference],
  });
  assert.deepEqual(result.removed, [reference]);
  assert.deepEqual(await fs.readdir(folder), []);
  assert.deepEqual(await fs.readdir(path.join(folder, '../cipher-meta')), []);
});

test('encrypted OPFS truncation preserves holes and ranges', async (t) => {
  const { installMockOpfs } = require('./utils/mock-opfs.js');
  const browser = require('../lib/fsi-browser.js');
  const { KeyStore, createUuid } = require('..');
  const { binaryCipherFiles } = require('../lib/binary-encryption.js');
  const opfs = installMockOpfs();
  t.after(() => opfs.uninstall());
  const files = await browser.openFiles('encrypted-parts');
  t.after(() => files.close());
  const { binary } = binaryCipherFiles(files, {
    keys: new KeyStore(files),
    encryption: (name) => (name.startsWith('protected-') ? 'media' : null),
  });
  const folder = 'binaries/protected-private/bodies';
  const id = createUuid();
  const start = PART_SIZE - 64;
  const data = new Uint8Array(256).fill(77);
  await binary.write(folder, id, start, data);
  assert.deepEqual(await binary.read(folder, id, 0, 90), new Uint8Array(90));
  assert.deepEqual(await binary.read(folder, id, start, 256), data);
  await binary.truncate(folder, id, start + 30);
  await binary.truncate(folder, id, start + 256);
  const expected = new Uint8Array(256);
  expected.fill(77, 0, 30);
  assert.deepEqual(await binary.read(folder, id, start, 256), expected);
});

test('a manifest of small chunks is refused at rest', async (t) => {
  const storage = await open({
    memory: true,
    binary: { chunkSize: 1024, encryption: { vault: 'media' } },
  });
  t.after(() => storage.close());
  const { binary } = storage;
  const manifestOf = async (size) => {
    const draft = await binary.open({ namespace: 'plain' });
    await draft.write(new Uint8Array(size).fill(1));
    const ref = await draft.seal();
    await draft.close();
    return binary.manifest(ref);
  };
  const several = await manifestOf(2048);
  await assert.rejects(binary.open({ namespace: 'vault', manifest: several }), {
    code: 'ELIMIT',
  });
  const bound = [
    ['plain', several],
    ['vault', await manifestOf(1000)],
  ];
  for (const [namespace, manifest] of bound) {
    const draft = await binary.open({ namespace, manifest });
    await draft.write(new Uint8Array(manifest.size).fill(1), 0);
    assert.equal((await draft.seal()).digest, manifest.digest);
    await draft.close();
  }
});

// Memory files that outlive a storage. After `limit` changes the next one
// stops, a write of bytes in its middle, and so does everything after it
const cuttable = () => {
  const raw = createMemoryFiles();
  raw.close = async () => {};
  const state = { limit: Infinity, count: 0, writes: [] };
  const cut = async (operation, partial = async () => {}) => {
    if (state.count === state.limit) {
      state.limit = -1;
      await partial();
    }
    if (state.limit === -1) throw new Error('crashed');
    state.count++;
    return operation();
  };
  const binary = {
    ...raw.binary,
    write(folder, body, at, data, options) {
      if (folder.endsWith('/ciphertext')) state.writes.push(data.length);
      const half = data.slice(0, data.length >> 1);
      return cut(
        () => raw.binary.write(folder, body, at, data, options),
        () => raw.binary.write(folder, body, at, half),
      );
    },
  };
  const write = (...args) => cut(() => raw.write(...args));
  return { raw, state, files: { ...raw, write, binary } };
};

test('an append of a whole part is cut at any write', async () => {
  const encryption = { vault: 'media' };
  const options = { namespace: 'vault', chunkSize: 1024 * 1024 };
  const head = new Uint8Array(1024 * 1024).fill(1);
  const tail = new Uint8Array(PART_SIZE + 70000).fill(2);
  const expected = Buffer.concat([head, tail]);
  // Writes `tail` after `head`, stopped after `limit` changes
  const append = async (limit) => {
    const { raw, state, files } = cuttable();
    const db = await open({ files, binary: { encryption } });
    const draft = await db.binary.open(options);
    await draft.write(head, 0);
    Object.assign(state, { limit, count: 0, writes: [] });
    const failure = await draft.write(tail, head.length).then(
      () => null,
      (error) => error,
    );
    await draft.close().catch(() => {});
    await db.close().catch(() => {});
    return { raw, state, id: draft.id, failure };
  };
  const whole = await append(Infinity);
  assert.equal(whole.failure, null);
  // One portion of 64 sectors and the rest
  const slot = whole.state.writes[0] / 64;
  assert.ok(slot > 65536 && slot < 65600);
  assert.deepEqual(whole.state.writes, [slot * 64, slot * 2]);
  for (let limit = 0; limit < whole.state.count; limit++) {
    const { raw, id, failure } = await append(limit);
    assert.match(failure.message, /crashed/);
    const db = await open({ files: raw, binary: { encryption } });
    const draft = await db.binary.open({ ...options, id, existing: true });
    const kept = await draft.read(0, head.length);
    assert.equal(Buffer.compare(kept, head), 0, `cut after ${limit}`);
    await draft.write(tail, head.length);
    const reference = await draft.seal();
    await draft.close();
    const reader = await db.binary.openSealed(reference);
    const stored = await reader.read(0, expected.length);
    assert.equal(Buffer.compare(stored, expected), 0, `cut after ${limit}`);
    await reader.close();
    await db.close();
  }
});

test('an overwrite keeps the replay copy of its portion small', async (t) => {
  const { state, files } = cuttable();
  const encryption = { vault: 'media' };
  const db = await open({ files, binary: { encryption } });
  t.after(() => db.close());
  const draft = await db.binary.open({ namespace: 'vault' });
  const bytes = new Uint8Array(PART_SIZE);
  await draft.write(bytes, 0);
  assert.equal(state.writes.length, 1);
  state.writes.length = 0;
  await draft.write(bytes, 0, { overwrite: true });
  assert.equal(state.writes.length, 4);
  await draft.close();
});
