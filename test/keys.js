'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  createMemoryFiles,
  KeyStore,
  generateKeys,
  sign,
  verify,
} = require('..');

test('named keys retain checked versions through rotation', async () => {
  const files = createMemoryFiles();
  const { secretKey: unlockKey } = await generateKeys('data');
  const store = new KeyStore(files, { unlockKey });
  const [first, same] = await Promise.all([
    store.loadOrCreate('vault', 'sign'),
    store.loadOrCreate('vault', 'sign'),
  ]);
  const signature = await sign(first.privateKey, 'test', 'known');
  assert.equal(await verify(same.publicKey, 'test', 'known', signature), true);
  assert.equal(first.privateKey.extractable, false);
  const next = await store.rotate('vault');
  assert.equal(next.version, first.version + 1);
  assert.equal(await verify(next.publicKey, 'test', 'known', signature), false);
  const reopened = new KeyStore(files, { unlockKey });
  assert.equal(
    await verify(
      (await reopened.load('vault', { version: first.version })).publicKey,
      'test',
      'known',
      signature,
    ),
    true,
  );
  const persisted = JSON.parse(await files.read('keys', 'vault.json'));
  assert.equal(persisted.sealed, true);
  persisted.privateKey = persisted.history[0].privateKey;
  const damaged = JSON.stringify(persisted);
  await files.write('keys', 'vault.json', damaged);
  await assert.rejects(store.load('vault'));
  await assert.rejects(store.rotate('vault'));
  assert.equal(await files.read('keys', 'vault.json'), damaged);
});

test('named keys enforce purpose and private material protection', async () => {
  const files = createMemoryFiles();
  const store = new KeyStore(files);
  const { secretKey: unlockKey } = await generateKeys('data');
  const value = await store.loadOrCreate('secret', 'data');
  assert.equal(value.secretKey.extractable, false);
  await assert.rejects(store.export('secret'), { code: 'EINVALID' });
  await assert.rejects(new KeyStore(files, { unlockKey }).load('secret'), {
  });
  await assert.rejects(store.loadOrCreate('secret', 'agree'), {
    code: 'ECONFLICT',
  });
  await assert.rejects(store.rotate('absent'), { code: 'ENOTFOUND' });
  await assert.rejects(
    store.import('signing', 'sign', await generateKeys('agree')),
  );
  await store.remove('secret');
  assert.deepEqual(await store.list(), []);
});
