'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { open } = require('..');
const { generateKeys, sealBytes, openBytes } = require('..');
const { openFiles } = require('../lib/fsi-node.js');
const { useTemp } = require('./utils/temp.js');

test('closed and sealed drafts name their state', async (t) => {
  const storage = await open({ memory: true });
  t.after(() => storage.close());
  const draft = await storage.binary.open({ namespace: 'media' });
  await draft.write(Uint8Array.of(1, 2, 3), 0);
  await draft.seal();
  await assert.rejects(draft.write(Uint8Array.of(4), 0), {
    code: 'EIMMUTABLE',
  });
  await draft.close();
  await assert.rejects(draft.write(Uint8Array.of(4), 0), { code: 'ECLOSED' });
});

test('a second owner of one Node root is EBUSY', async (t) => {
  const root = await useTemp(t);
  const files = await openFiles(root);
  t.after(() => files.close());
  await assert.rejects(openFiles(root), { code: 'EBUSY' });
});

test('a tampered encrypted frame is ECIPHER', async () => {
  const { secretKey } = await generateKeys('data');
  const frame = await sealBytes(secretKey, Uint8Array.of(1, 2, 3), 'test');
  assert.deepEqual(
    await openBytes(secretKey, frame, 'test'),
    Uint8Array.of(1, 2, 3),
  );
  frame[frame.length - 1] ^= 1;
  await assert.rejects(openBytes(secretKey, frame, 'test'), {
    code: 'ECIPHER',
  });
});

test('closed storage and deleted views have codes', async () => {
  const storage = await open({ memory: true });
  const id = await storage.insert({ title: 'Note' });
  const record = await storage.record(id);
  await storage.delete(id);
  assert.throws(() => (record.title = 'Draft'), { code: 'ENOTFOUND' });
  await storage.close();
  await assert.rejects(storage.insert({ title: 'Late' }), { code: 'ECLOSED' });
});
