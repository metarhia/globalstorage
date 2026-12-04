'use strict';

const assert = require('node:assert/strict');
const { createDecipheriv, randomBytes } = require('node:crypto');
const test = require('node:test');

const { assign, Permissions } = require('..');
const { encryptChunk, decryptChunk } = require('../lib/encryption.js');
const {
  openReplica,
  message,
  exported,
  outbound,
} = require('./utils/records.js');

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
    const operation =
      direction === 'read'
        ? replica.exchange(null, { permissions })
        : target.receive(wire, {
            permissions,
            validate() {
              permissions.revoke();
              return true;
            },
          });
    if (direction === 'read') permissions.revoke();
    await assert.rejects(operation, { name: 'AbortError' });
  }
  assert.equal(await target.read('m1'), null);
});

test('Field rules check merged deltas and the existing author', async (t) => {
  const source = await openReplica(t);
  const target = await openReplica(t);
  const permissions = new Permissions([
    {
      entities: ['message'],
      fields: { author: 'ada' },
      operations: ['read', 'write', 'sync'],
    },
  ]);
  await source.assign(
    'message',
    'owned',
    { author: 'ada', text: 'first' },
    { sync: true },
  );
  const position = source.position;
  const { records } = await source.exchange(null, { permissions });
  await target.receive(records, { permissions });
  await source.assign('message', 'owned', { text: 'updated' });
  const { records: delta } = await source.exchange({ position }, outbound);
  assert.deepEqual(Object.keys(delta[0].state), ['text']);
  await target.receive(delta, { permissions });
  assert.equal((await target.get('owned')).text, 'updated');

  await target.assign('message', 'other', { author: 'bob' }, { sync: true });
  await source.assign(
    'message',
    'other',
    { author: 'ada', text: 'forged' },
    { sync: true },
  );
  const next = await source.exchange(null, { permissions });
  const forged = next.records.find(({ id }) => id === 'other');
  await assert.rejects(target.receive([forged], { permissions }), /denied/);
  assert.equal((await target.get('other')).author, 'bob');
});

test('Journal pages deliver current state for content grants', async (t) => {
  for (const rule of [
    { fields: { group: 'shared' } },
    { namespaces: ['shared'] },
  ]) {
    const permissions = new Permissions([
      { ...rule, operations: ['read', 'write', 'sync'] },
    ]);
    const source = await openReplica(t);
    const target = await openReplica(t);
    await message(source, 'boundary', 'start', { sync: false });
    const { cursor } = await source.exchange(null, { permissions });
    const assign = (fields) =>
      source.assign('file', 'attachment', fields, { sync: true });
    const selection = (group) => ({ group, binary: { namespace: group } });
    await assign({ ...selection('local'), title: 'draft', size: 1024 });
    await assign({ title: 'published' });
    await assign(selection('shared'));
    const page = await source.exchange(cursor, { permissions });
    assert.ok(page.records.length > 0);
    for (const record of page.records) {
      assert.equal(record.delta, undefined);
      assert.equal(record.state.title.$lww.value, 'published');
    }
    await target.receive(page.records, { permissions });
    assert.deepEqual(
      await target.get('attachment'),
      await source.get('attachment'),
    );
    await assign(selection('local'));
    const hidden = await source.exchange(page.cursor, { permissions });
    assert.deepEqual(hidden.records, []);
    assert.equal((await target.get('attachment')).group, 'shared');
  }
});

test('Full state grants and validators check the CRDT join', async (t) => {
  const source = await openReplica(t);
  const target = await openReplica(t);
  const join = (replica, fields, time) =>
    replica.mutate([
      {
        op: 'join',
        entity: 'document',
        id: 'doc',
        sync: true,
        delta: assign(fields, { time, replica: 'writer' }),
      },
    ]);
  await join(source, { region: 'shared' }, 1);
  await join(target, { role: 'owner' }, 2);
  await join(source, { role: 'guest' }, 3);
  await join(target, { region: 'local' }, 4);
  const records = await exported(source);
  const operations = ['write', 'sync'];
  const permissions = new Permissions([
    { operations, fields: { region: 'shared' } },
    { operations, fields: { role: 'owner' } },
  ]);
  await assert.rejects(target.receive(records, { permissions }), /denied/);
  await assert.rejects(
    target.receive(records, {
      permissions: new Permissions([{ operations }]),
      validate(record) {
        return record.state.region.$lww.value === 'shared';
      },
    }),
    /session validation/,
  );
  assert.deepEqual(await target.get('doc'), { role: 'owner', region: 'local' });
});

test('Field rules read immutable state as stored', () => {
  const permissions = new Permissions([
    { fields: { owner: 'ada' }, operations: ['read'] },
  ]);
  const target = { strategy: 'immutable', state: { owner: 'ada' } };
  assert.equal(permissions.allows('read', target), true);
  const state = { owner: { $lww: { value: 'ada', time: 0, replica: 'r' } } };
  assert.equal(permissions.allows('read', { ...target, state }), false);
  assert.equal(
    permissions.allows('read', { ...target, state, data: target.state }),
    false,
  );
});

test('Namespace grants cover structured binary references', async (t) => {
  const replica = await openReplica(t);
  const permissions = new Permissions([
    { namespaces: ['shared'], operations: ['read', 'sync'] },
  ]);
  for (const namespace of ['shared', 'private']) {
    const binary = { namespace, digest: 'a'.repeat(64), size: 1 };
    await replica.assign('file', namespace, { binary }, { sync: true });
  }
  const { records } = await replica.exchange(null, { permissions });
  assert.deepEqual(
    records.map(({ id }) => id),
    ['shared'],
  );

  const record = {
    data: { binary: { namespace: 'shared' } },
    namespace: 'private',
  };
  assert.equal(permissions.allows('read', record), false);
  assert.equal(permissions.allows('read', { namespace: 'shared' }), true);
  const inherited = Object.create({ namespace: 'shared' });
  assert.equal(permissions.allows('read', inherited), false);
  assert.equal(
    permissions.allows('read', { data: { binary: inherited } }),
    false,
  );
  assert.equal(
    permissions.allows('read', { data: Object.create(record.data) }),
    false,
  );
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
