'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { createMemoryFiles, KeyStore } = require('..');
const { keySigner } = require('../lib/keys.js');
const { verify } = require('../lib/crypto.js');
const { createUnlockKey } = require('./utils/keys.js');

test('a key store signer pins the version it first resolves', async () => {
  const files = createMemoryFiles();
  const unlockKey = await createUnlockKey();
  const keys = new KeyStore(files, { unlockKey });
  await keys.loadOrCreate('cp', 'sign');
  const signer = keySigner({ keyId: 'cp' }, keys);
  const trusted = await signer.use((used) => used.publicKey);
  await keys.rotate('cp');
  const signature = await signer.sign('gs:test', 'value');
  assert.equal(await verify(trusted, 'gs:test', 'value', signature), true);
  assert.equal(await signer.use((used) => used.version), 1);
  assert.equal(await signer.use((used) => used.publicKey), trusted);

  const later = keySigner({ keyId: 'cp' }, keys);
  const second = await later.sign('gs:test', 'value');
  const current = await later.use((used) => used.publicKey);
  assert.equal(await verify(current, 'gs:test', 'value', second), true);
  assert.equal(await later.use((used) => used.version), 2);

  const mismatched = keySigner({ keyId: 'cp', publicKey: trusted }, keys);
  await assert.rejects(mismatched.sign('gs:test', 'value'), { code: 'EKEY' });
  await keys.loadOrCreate('data', 'data');
  const secret = keySigner({ keyId: 'data' }, keys);
  await assert.rejects(secret.sign('gs:test', 'value'), { code: 'EKEY' });
});

test('a signer key id follows the key id rule', () => {
  const store = new KeyStore(createMemoryFiles());
  const invalid = ['', '../cp', 'a/b', 42, undefined];
  for (const keyId of invalid) {
    assert.throws(() => keySigner({ keyId }, store), TypeError);
    const privateKey = { type: 'private' };
    assert.throws(() => keySigner({ keyId, privateKey }), TypeError);
  }
});

test('a key store signer refuses a key re-created under its id', async () => {
  const files = createMemoryFiles();
  const unlockKey = await createUnlockKey();
  const keys = new KeyStore(files, { unlockKey });
  await keys.loadOrCreate('cp', 'sign');
  const signer = keySigner({ keyId: 'cp' }, keys);
  const trusted = await signer.use((used) => used.publicKey);
  const first = await signer.sign('gs:test', 'value');
  assert.equal(await verify(trusted, 'gs:test', 'value', first), true);
  await keys.remove('cp');
  await keys.loadOrCreate('cp', 'sign');
  await assert.rejects(signer.sign('gs:test', 'value'), { code: 'EKEY' });
  // Refused again: the signer never takes the new key
  await assert.rejects(signer.sign('gs:test', 'value'), { code: 'EKEY' });
});
