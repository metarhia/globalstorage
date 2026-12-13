'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { setTimeout: sleep } = require('node:timers/promises');

const { createMemoryFiles, KeyStore, generateKeys } = require('..');
const { BinaryStore } = require('../lib/binary.js');
const { binaryCipherFiles } = require('../lib/binary-encryption.js');
const { ownershipOf } = require('../lib/ownership.js');
const { installStorageBrowser, openOwner } = require('./utils/owner.js');
const { within } = require('./utils/owner.js');

const LOCKED = { code: 'ELOCKED' };
const encryption = { secret: 'media' };

const createUnlockKey = async () => (await generateKeys('data')).secretKey;

const isPending = async (promise) => {
  const marker = Symbol('pending');
  const settled = promise.then(
    () => null,
    () => null,
  );
  const result = await Promise.race([settled, sleep(20).then(() => marker)]);
  return result === marker;
};

const sealBytes = async (store, namespace, bytes) => {
  const draft = await store.open({ namespace });
  await draft.write(bytes);
  const ref = await draft.seal();
  await draft.close();
  return ref;
};

// Writes to one key file wait until released, holding the key mutation
const holdKeyWrite = (files, name) => {
  const gate = Promise.withResolvers();
  const reached = Promise.withResolvers();
  const write = async (folder, file, text, options) => {
    if (folder === 'keys' && file === name) {
      reached.resolve();
      await gate.promise;
    }
    return files.write(folder, file, text, options);
  };
  const held = { ...files, write };
  return { files: held, reached: reached.promise, release: gate.resolve };
};

test('a handle of one session is never usable in the next', async () => {
  const files = createMemoryFiles();
  const unlockKey = await createUnlockKey();
  const hold = holdKeyWrite(files, 'other.json');
  const keys = new KeyStore(hold.files, { unlockKey });
  const store = new BinaryStore(files, { keys, encryption });
  const bytes = Uint8Array.of(1, 2, 3);
  const ref = await sealBytes(store, 'secret', bytes);
  const reader = await store.openSealed(ref);
  const draft = await store.open({ namespace: 'secret' });
  await draft.write(Uint8Array.of(7));
  const mutation = keys.loadOrCreate('other', 'sign');
  await hold.reached;
  const locking = keys.lock();
  await keys.unlock(unlockKey);
  const outcomes = [];
  for (let i = 0; i < 2; i++) {
    const read = reader.read(0, 3).then(
      () => 'plaintext',
      (error) => error.code,
    );
    outcomes.push(await read);
  }
  const relocking = keys.lock();
  await keys.unlock(unlockKey);
  for (let i = 0; i < 2; i++) {
    const read = reader.read(0, 3).then(
      () => 'plaintext',
      (error) => error.code,
    );
    outcomes.push(await read);
  }
  const write = draft.write(Uint8Array.of(8)).then(
    () => 'written',
    (error) => error.code,
  );
  outcomes.push(await write);
  assert.deepEqual(outcomes, [
    'ELOCKED',
    'ELOCKED',
    'ELOCKED',
    'ELOCKED',
    'ELOCKED',
  ]);
  hold.release();
  await mutation;
  await locking;
  await relocking;
  const reopened = await store.openSealed(ref);
  assert.deepEqual(await reopened.read(0, 3), bytes);
  await reopened.close();
  await store.close();
});

test('lock closes handles without asking the encryption policy', async () => {
  const files = createMemoryFiles();
  const unlockKey = await createUnlockKey();
  const keys = new KeyStore(files, { unlockKey });
  let isFailing = false;
  const policy = (namespace) => {
    if (isFailing) throw new Error('Policy unavailable');
    return namespace === 'secret' ? 'media' : null;
  };
  const store = new BinaryStore(files, { keys, encryption: policy });
  const bytes = Uint8Array.of(1, 2, 3);
  const ref = await sealBytes(store, 'secret', bytes);
  const plainRef = await sealBytes(store, 'plain', bytes);
  const reader = await store.openSealed(ref);
  const plain = await store.openSealed(plainRef);
  isFailing = true;
  await keys.lock();
  isFailing = false;
  await keys.unlock(unlockKey);
  await assert.rejects(reader.read(0, 3), LOCKED);
  assert.deepEqual(await plain.read(0, 3), bytes);
  await plain.close();
  await store.close();
});

test('lock closes encrypted readers and drafts; entries wait', async () => {
  const files = createMemoryFiles();
  const unlockKey = await createUnlockKey();
  const keys = new KeyStore(files, { unlockKey });
  const store = new BinaryStore(files, { keys, encryption });
  const bytes = Uint8Array.of(1, 2, 3, 4, 5);
  const ref = await sealBytes(store, 'secret', bytes);
  const spare = await sealBytes(store, 'secret', Uint8Array.of(6));
  const reader = await store.openSealed(ref);
  assert.deepEqual(await reader.read(0, 5), bytes);
  const pending = await store.open({ namespace: 'secret' });
  await pending.write(Uint8Array.of(9, 9));
  const plain = await store.open({ namespace: 'plain' });

  await keys.lock();
  await assert.rejects(reader.read(0, 5), LOCKED);
  await assert.rejects(pending.write(Uint8Array.of(1)), LOCKED);
  await assert.rejects(pending.progress(), LOCKED);
  await plain.write(Uint8Array.of(7));
  const plainRef = await plain.seal();
  await plain.close();
  assert.equal(await store.has(plainRef), true);
  assert.equal(await store.remove(spare), true);

  const opening = store.openSealed(ref);
  const checking = store.has(ref);
  assert.ok(await isPending(opening));
  assert.ok(await isPending(checking));
  const controller = new AbortController();
  const { signal } = controller;
  const drafting = store.open({ namespace: 'secret', signal });
  assert.ok(await isPending(drafting));
  const reason = new Error('stop');
  controller.abort(reason);
  await assert.rejects(drafting, reason);

  await keys.unlock(unlockKey);
  const reopened = await opening;
  assert.deepEqual(await reopened.read(0, 5), bytes);
  assert.equal(await checking, true);
  const existing = { namespace: 'secret', id: pending.id, existing: true };
  const resumed = await store.open(existing);
  assert.equal((await resumed.progress()).length, 2);
  await resumed.close();
  await reopened.close();
  await reader.close();
  await pending.close();

  await keys.lock();
  const closing = store.openSealed(ref);
  await store.close();
  await assert.rejects(closing, { code: 'ECLOSED' });
});

test('an encrypted read in a boundary fails fast while locked', async () => {
  const files = createMemoryFiles();
  const unlockKey = await createUnlockKey();
  const keys = new KeyStore(files, { unlockKey });
  const { binary } = binaryCipherFiles(files, { keys, encryption });
  const folder = 'binaries/secret/bodies';
  const id = crypto.randomUUID();
  await binary.write(folder, id, 0, Uint8Array.of(1, 2, 3));
  const source = binary.open(folder, id);
  assert.deepEqual(await source.read(0, 3), Uint8Array.of(1, 2, 3));
  await keys.lock();
  const inside = files.protect(() => binary.read(folder, id, 0, 3));
  assert.equal(await isPending(inside), false);
  await assert.rejects(inside, LOCKED);
  await assert.rejects(source.read(0, 3), LOCKED);
  const writing = files.protect(() =>
    binary.write(folder, id, 3, Uint8Array.of(4)),
  );
  await assert.rejects(writing, LOCKED);
  await keys.unlock(unlockKey);
  assert.deepEqual(await source.read(0, 3), Uint8Array.of(1, 2, 3));
  await binary.remove(folder, id);
  assert.deepEqual(await binary.bodies(folder), []);
});

test('a lock started by a key use in a write boundary settles', async (t) => {
  const browser = installStorageBrowser(t);
  const path = `lock-${crypto.randomUUID()}`;
  const files = await openOwner(t, browser.context('tab'), path);
  const unlockKey = await createUnlockKey();
  let isValid = true;
  const validateUnlock = () => isValid;
  const keys = new KeyStore(files, { unlockKey, validateUnlock });
  const store = new BinaryStore(files, { keys, encryption });
  t.after(() => store.close());
  const draft = await store.open({ namespace: 'secret' });
  await draft.write(Uint8Array.of(1, 2));
  isValid = false;
  const writing = draft.write(Uint8Array.of(3, 4));
  await assert.rejects(within(writing), LOCKED);
  assert.equal(keys.state, 'locked');
  await within(keys.lock());
  const ownership = ownershipOf(files.owner);
  assert.equal(ownership.tags.has('binaries/secret'), true);
  await assert.rejects(draft.write(Uint8Array.of(5)), LOCKED);
  isValid = true;
  await keys.unlock(unlockKey);
  assert.equal(ownership.tags.has('binaries/secret'), false);
  const existing = { namespace: 'secret', id: draft.id, existing: true };
  const resumed = await store.open(existing);
  assert.equal((await resumed.progress()).length, 2);
  await resumed.write(Uint8Array.of(3, 4));
  const ref = await resumed.seal();
  await resumed.close();
  const reader = await store.openSealed(ref);
  assert.deepEqual(await reader.read(0, 4), Uint8Array.of(1, 2, 3, 4));
  await reader.close();
});

test('locked entries take a signal, may fail fast, hold no slot', async () => {
  const files = createMemoryFiles();
  const unlockKey = await createUnlockKey();
  const keys = new KeyStore(files, { unlockKey });
  const store = new BinaryStore(files, { keys, encryption });
  const bytes = Uint8Array.of(1, 2, 3);
  const ref = await sealBytes(store, 'secret', bytes);
  const draft = await store.open({ namespace: 'secret' });
  await draft.write(bytes);
  await draft.close();
  const preview = { namespace: 'secret', id: draft.id, size: 3 };
  await keys.lock();

  const entries = [
    (options) => store.has(ref, options),
    (options) => store.openSealed(ref, options),
    (options) => store.openPreview(preview, options),
    (options) => store.open({ namespace: 'secret', ...options }),
  ];
  for (const enter of entries) {
    await assert.rejects(enter({ wait: false }), LOCKED);
    const controller = new AbortController();
    const waiting = enter({ signal: controller.signal });
    assert.ok(await isPending(waiting));
    const reason = new Error('cancelled');
    controller.abort(reason);
    await assert.rejects(waiting, reason);
  }

  const controller = new AbortController();
  const { signal } = controller;
  const waiters = [];
  for (let i = 0; i < 300; i++) {
    const waiter = store.openSealed(ref, { signal });
    waiters.push(waiter.catch((error) => error));
  }
  const plain = await store.open({ namespace: 'plain' });
  await plain.close();
  const checking = store.has(ref);
  const closing = store.close();
  assert.equal(await isPending(closing), false);
  await assert.rejects(checking, { code: 'ECLOSED' });
  for (const error of await Promise.all(waiters)) {
    assert.equal(error.code, 'ECLOSED');
  }
});

test('a fail-fast entry asks validateUnlock and locks on refusal', async () => {
  const files = createMemoryFiles();
  const unlockKey = await createUnlockKey();
  let isValid = true;
  const validateUnlock = () => isValid;
  const keys = new KeyStore(files, { unlockKey, validateUnlock });
  const store = new BinaryStore(files, { keys, encryption });
  const ref = await sealBytes(store, 'secret', Uint8Array.of(1, 2, 3));
  isValid = false;
  await assert.rejects(store.has(ref, { wait: false }), LOCKED);
  assert.equal(keys.state, 'locked');
  isValid = true;
  await keys.unlock(unlockKey);
  isValid = false;
  await assert.rejects(store.openSealed(ref, { wait: false }), LOCKED);
  assert.equal(keys.state, 'locked');
  await store.close();
});

// A key is created in its own boundary, never nested in the policy one
test('a new encrypted namespace uses no key inside its boundary', async () => {
  const memory = createMemoryFiles();
  let depth = 0;
  const depths = [];
  const protect = async (task, options) =>
    memory.protect(async () => {
      depth++;
      try {
        return await task();
      } finally {
        depth--;
      }
    }, options);
  const write = (folder, name, text, options) => {
    if (folder === 'keys' && name === 'media.json') depths.push(depth);
    return memory.write(folder, name, text, options);
  };
  const files = { ...memory, protect, write };
  const unlockKey = await createUnlockKey();
  const keys = new KeyStore(files, { unlockKey });
  const store = new BinaryStore(files, { keys, encryption });
  const ref = await sealBytes(store, 'secret', Uint8Array.of(1, 2, 3));
  assert.equal(ref.size, 3);
  assert.deepEqual(depths, [1]);
  await store.close();
});
