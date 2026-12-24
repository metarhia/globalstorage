'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { open, openFiles } = require('..');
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
