'use strict';

const assert = require('node:assert/strict');
const { createDecipheriv, randomBytes } = require('node:crypto');
const test = require('node:test');

const { Permissions, encryptChunk, decryptChunk } = require('..');
const { openReplica, message, exported } = require('./utils/records.js');

test('Synchronization reads require a matching grant', async (t) => {
  const replica = await openReplica(t);
  await message(replica, 'visible', 'one', { scope: 'allowed' });
  await message(replica, 'private', 'two', { scope: 'denied' });
  const permissions = new Permissions([
    { scopes: ['allowed'], ids: ['visible'], operations: ['read', 'sync'] },
    { scopes: ['denied'], operations: ['read'] },
  ]);
  const { records } = await replica.exchange(null, { permissions });
  assert.deepEqual(
    records.map(({ id }) => id),
    ['visible'],
  );
  const empty = await replica.exchange(null, {
    permissions: new Permissions(),
  });
  assert.deepEqual(empty.records, []);
});

test('Revocation blocks disclosure and commit', async (t) => {
  const replica = await openReplica(t);
  const target = await openReplica(t);
  await message(replica, 'm1', 'one');
  const wire = await exported(replica);
  for (const direction of ['read', 'write']) {
    const permissions = new Permissions([{ operations: [direction, 'sync'] }]);
    const authorize = async () => {
      permissions.revoke();
      return { accept: true, sync: true };
    };
    const policy = { permissions, authorize };
    const operation =
      direction === 'read'
        ? replica.exchange(null, policy)
        : target.receive(wire, policy);
    await assert.rejects(operation, { name: 'AbortError' });
  }
  assert.equal(await target.read('m1'), null);
});

test('AES-GCM binds metadata and interoperates with Node', async () => {
  const raw = randomBytes(32);
  const key = await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, [
    'encrypt',
    'decrypt',
  ]);
  const plaintext = Uint8Array.of(1, 2, 3, 4);
  const metadata = Uint8Array.of(5, 6);
  const sealed = await encryptChunk(key, plaintext, metadata);
  const second = await encryptChunk(key, plaintext, metadata);
  assert.notDeepEqual(sealed.nonce, second.nonce);
  assert.deepEqual(await decryptChunk(key, sealed, metadata), plaintext);
  await assert.rejects(decryptChunk(key, sealed, Uint8Array.of(6, 5)));
  const { nonce, bytes } = sealed;
  const decipher = createDecipheriv('aes-256-gcm', raw, nonce);
  decipher.setAuthTag(bytes.slice(-16));
  decipher.setAAD(metadata);
  const decoded = Buffer.concat([
    decipher.update(bytes.slice(0, -16)),
    decipher.final(),
  ]);
  assert.deepEqual(decoded, Buffer.from(plaintext));
});
