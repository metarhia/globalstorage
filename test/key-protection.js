'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { createMemoryFiles, KeyStore } = require('..');
const { sign, verify } = require('..');
const { keyAccess } = require('../lib/keys.js');
const { createUnlockKey } = require('./utils/keys.js');
const { isPending } = require('./utils/owner.js');

const LOCKED = { code: 'ELOCKED' };

const readRecord = async (files, id) =>
  JSON.parse(await files.read('keys', `${id}.json`));

test('keys are unprotected by default', async () => {
  const files = createMemoryFiles();
  const keys = new KeyStore(files);
  assert.equal(keys.state, 'locked');
  assert.deepEqual(await keys.protection(), {
    sealed: false,
    epoch: 0,
    derivation: null,
  });
  assert.equal(keys.state, 'unprotected');
  assert.equal(await files.read('keys', 'protection.state'), undefined);
  const key = await keys.loadOrCreate('signer', 'sign');
  const state = JSON.parse(await files.read('keys', 'protection.state'));
  assert.equal(state.sealed, false);
  assert.deepEqual(await keys.list(), ['signer']);
  const unlockKey = await createUnlockKey();
  const invalid = { code: 'EINVALID' };
  await assert.rejects(keys.lock(), invalid);
  await assert.rejects(keys.unlock(unlockKey), invalid);
  await assert.rejects(keys.verify(unlockKey), invalid);
  await keys.ready();
  assert.equal(keys.session.signal.aborted, false);
  assert.equal(key.privateKey.type, 'private');
  await assert.rejects(new KeyStore(files, { unlockKey }).list(), invalid);
});

test('a constructor key seals a fresh root; keyless opens locked', async () => {
  const files = createMemoryFiles();
  const unlockKey = await createUnlockKey();
  const owner = new KeyStore(files, { unlockKey });
  const created = await owner.loadOrCreate('signer', 'sign');
  const secret = await owner.loadOrCreate('secret', 'data');
  assert.equal(owner.state, 'unlocked');
  const record = await readRecord(files, 'signer');
  assert.equal(record.sealed, true);
  assert.equal(record.epoch, 0);
  assert.equal(record.next, null);

  const keys = new KeyStore(files);
  assert.equal((await keys.protection()).sealed, true);
  assert.equal(keys.state, 'locked');
  assert.equal(keys.session.signal.aborted, true);
  assert.deepEqual((await keys.list()).toSorted(), ['secret', 'signer']);
  const known = await keys.loadPublic('signer');
  assert.equal(known.version, 1);
  const signature = await sign(created.privateKey, 'test', 'value');
  assert.equal(await verify(known.publicKey, 'test', 'value', signature), true);
  await assert.rejects(keys.loadPublic('secret'), { code: 'EINVALID' });
  assert.equal(await keys.loadPublic('absent'), null);
  assert.match(await keys.export('signer'), /PUBLIC KEY/);
  assert.equal(await keys.load('absent'), null);

  const loading = keys.load('signer');
  const exporting = keys.export('secret', 'raw', { private: true });
  assert.ok(await isPending(loading));
  assert.ok(await isPending(exporting));
  await assert.rejects(keys.unlock(await createUnlockKey()), { code: 'EKEY' });
  assert.equal(await keys.verify(unlockKey), true);
  assert.equal(await keys.verify(await createUnlockKey()), false);
  await keys.unlock(unlockKey);
  assert.equal(keys.state, 'unlocked');
  const loaded = await loading;
  assert.equal(loaded.version, created.version);
  assert.equal((await exporting).byteLength, 32);
  assert.equal(secret.secretKey.type, 'secret');

  const wrong = new KeyStore(files, { unlockKey: await createUnlockKey() });
  await assert.rejects(wrong.list(), { code: 'EKEY' });
  // The refused key is dropped, and the store stays refused
  await assert.rejects(wrong.list(), { code: 'EKEY' });
});

test('a store closed while it opens takes no key', async () => {
  const unlockKey = await createUnlockKey();
  const keys = new KeyStore(createMemoryFiles(), { unlockKey });
  const opening = keys.list();
  keyAccess(keys).close();
  await opening;
  assert.equal(keys.state, 'locked');
});

test('a refused validation stops an unlock in flight', async () => {
  const files = createMemoryFiles();
  const unlockKey = await createUnlockKey();
  await new KeyStore(files, { unlockKey }).list();
  let isValid = true;
  const validateUnlock = () => isValid;
  const keys = new KeyStore(files, { validateUnlock });
  await keys.list();
  const first = keys.unlock(unlockKey);
  await Promise.resolve();
  isValid = false;
  const second = keys.unlock(unlockKey);
  const results = await Promise.allSettled([first, second]);
  assert.deepEqual(
    results.map(({ reason }) => reason?.code),
    ['ELOCKED', 'ELOCKED'],
  );
  assert.equal(keys.state, 'locked');
});

test('an import without a private part only rejects', async () => {
  const keys = new KeyStore(createMemoryFiles());
  const material = { publicKey: 'garbage' };
  await assert.rejects(keys.import('signer', 'sign', material), TypeError);
  // A rejection nobody handles would fail the test
  await new Promise(setImmediate);
});

test('waits reject with their signal reason', async () => {
  const files = createMemoryFiles();
  const unlockKey = await createUnlockKey();
  await new KeyStore(files, { unlockKey }).loadOrCreate('signer', 'sign');
  const keys = new KeyStore(files);
  const reason = new Error('stop');
  const controller = new AbortController();
  const { signal } = controller;
  const waiting = [
    keys.ready({ signal }),
    keys.load('signer', { signal }),
    keys.loadOrCreate('other', 'data', { signal }),
    keys.rotate('signer', { signal }),
  ];
  for (const promise of waiting) assert.ok(await isPending(promise));
  controller.abort(reason);
  for (const promise of waiting) await assert.rejects(promise, reason);
  assert.deepEqual(await keys.list(), ['signer']);
});

test('lock ends the session and its keys; unlock starts another', async () => {
  const files = createMemoryFiles();
  const unlockKey = await createUnlockKey();
  const keys = new KeyStore(files, { unlockKey });
  const first = await keys.loadOrCreate('signer', 'sign');
  const secret = await keys.loadOrCreate('secret', 'data');
  const session = keys.session;
  await keys.lock();
  await keys.lock();
  assert.equal(keys.state, 'locked');
  assert.equal(session.signal.aborted, true);
  assert.equal(session.signal.reason.code, 'ELOCKED');
  assert.throws(() => first.privateKey, LOCKED);
  assert.throws(() => secret.secretKey, LOCKED);
  assert.equal(first.publicKey.type, 'public');
  const access = keyAccess(keys);
  await assert.rejects(access.load('signer'), LOCKED);
  await assert.rejects(access.loadOrCreate('new', 'data'), LOCKED);
  await assert.rejects(
    access.use(first, () => 'used'),
    LOCKED,
  );
  assert.deepEqual((await keys.list()).toSorted(), ['secret', 'signer']);
  await keys.unlock(unlockKey);
  await keys.unlock(unlockKey);
  assert.notEqual(keys.session, session);
  assert.equal(keys.session.signal.aborted, false);
  const next = await keys.load('signer');
  assert.notEqual(next, first);
  assert.equal(await access.use(next, (named) => named.id), 'signer');
  assert.throws(() => first.privateKey, LOCKED);
});

test('validateUnlock other than true locks before the key use', async () => {
  const files = createMemoryFiles();
  const unlockKey = await createUnlockKey();
  let answer = true;
  const validateUnlock = () => {
    if (answer instanceof Error) throw answer;
    return answer;
  };
  const keys = new KeyStore(files, { unlockKey, validateUnlock });
  const key = await keys.loadOrCreate('signer', 'sign');
  const access = keyAccess(keys);
  answer = 1;
  await assert.rejects(
    access.use(key, () => 'used'),
    LOCKED,
  );
  assert.equal(keys.state, 'locked');
  answer = true;
  await keys.unlock(unlockKey);
  const cached = await access.load('signer');
  answer = new Error('check failed');
  await assert.rejects(access.load('signer'), LOCKED);
  assert.equal(keys.state, 'locked');
  assert.throws(() => cached.privateKey, LOCKED);
  await assert.rejects(keys.unlock(unlockKey), LOCKED);
  answer = false;
  const waiting = keys.load('signer');
  assert.ok(await isPending(waiting));
  answer = true;
  await keys.unlock(unlockKey);
  assert.equal((await waiting).id, 'signer');
  answer = false;
  await assert.rejects(keys.unlock(unlockKey), LOCKED);
  await keys.lock();
  assert.equal(keys.state, 'locked');
});

test('a key load inside a boundary fails fast while locked', async () => {
  const files = createMemoryFiles();
  const unlockKey = await createUnlockKey();
  const keys = new KeyStore(files, { unlockKey });
  await keys.loadOrCreate('signer', 'sign');
  await keys.lock();
  const access = keyAccess(keys);
  const inside = files.protect(() => access.load('signer'));
  assert.equal(await isPending(inside.catch(() => {})), false);
  await assert.rejects(inside, LOCKED);
  const creating = files.protect(() => access.loadOrCreate('new', 'sign'));
  await assert.rejects(creating, LOCKED);
  assert.deepEqual(await keys.list(), ['signer']);
});

test('lock drains key use in flight and discards its result', async () => {
  const files = createMemoryFiles();
  const unlockKey = await createUnlockKey();
  const keys = new KeyStore(files, { unlockKey });
  const key = await keys.loadOrCreate('signer', 'sign');
  const access = keyAccess(keys);
  const release = Promise.withResolvers();
  let isDone = false;
  const using = access.use(key, async (named) => {
    await release.promise;
    isDone = true;
    return sign(named.privateKey, 'test', 'value');
  });
  using.catch(() => {});
  const locking = keys.lock();
  assert.equal(keys.state, 'locked');
  assert.ok(await isPending(locking));
  release.resolve();
  await locking;
  assert.equal(isDone, true);
  await assert.rejects(using, LOCKED);
});

test('protect enables, changes and disables keeping every key', async () => {
  const files = createMemoryFiles();
  const keys = new KeyStore(files);
  const signer = await keys.loadOrCreate('signer', 'sign');
  await keys.rotate('signer');
  await keys.loadOrCreate('secret', 'data');
  const material = await keys.export('secret', 'raw', { private: true });
  const plain = await readRecord(files, 'signer');
  const first = await createUnlockKey();
  const derivation = { name: 'PBKDF2', iterations: 600000, salt: 'c2FsdA' };
  await keys.protect(first, { derivation });
  assert.equal(keys.state, 'unlocked');
  assert.equal(keys.session.signal.aborted, false);
  assert.deepEqual(await keys.protection(), {
    sealed: true,
    epoch: 1,
    derivation,
  });
  const sealed = await readRecord(files, 'signer');
  assert.equal(sealed.epoch, 1);
  assert.equal(sealed.sealed, true);
  assert.equal(sealed.history[0].sealed, true);
  assert.notEqual(sealed.privateKey, plain.privateKey);
  assert.notEqual(sealed.history[0].privateKey, plain.history[0].privateKey);
  assert.equal(sealed.publicKey, plain.publicKey);
  assert.equal(signer.privateKey.type, 'private');

  const second = await createUnlockKey();
  await keys.protect(second);
  assert.equal((await keys.protection()).epoch, 2);
  assert.equal(await keys.verify(first), false);
  assert.equal(await keys.verify(second), true);
  await keys.lock();
  await assert.rejects(keys.protect(null), LOCKED);
  await keys.unlock(second);
  const old = await keys.load('signer', { version: 1 });
  assert.equal(old.version, 1);
  await keys.protect(null);
  assert.equal(keys.state, 'unprotected');
  assert.deepEqual(await keys.protection(), {
    sealed: false,
    epoch: 3,
    derivation: null,
  });
  const reopened = new KeyStore(files);
  const exported = await reopened.export('secret', 'raw', { private: true });
  assert.deepEqual(exported, material);
  const restored = await readRecord(files, 'signer');
  assert.equal(restored.privateKey, plain.privateKey);
  await assert.rejects(keys.protect(null, { derivation }), TypeError);
  const large = { text: 'x'.repeat(5000) };
  await assert.rejects(keys.protect(first, { derivation: large }), TypeError);
});

test('a lock during protect rolls it back', async () => {
  const files = createMemoryFiles();
  const first = await createUnlockKey();
  const keys = new KeyStore(files, { unlockKey: first });
  for (let i = 0; i < 8; i++) await keys.loadOrCreate(`key-${i}`, 'data');
  const blocked = Promise.withResolvers();
  const written = Promise.withResolvers();
  const write = files.write;
  files.write = async (folder, name, text, options) => {
    if (name === 'key-0.json') {
      written.resolve();
      await blocked.promise;
    }
    return write(folder, name, text, options);
  };
  const protecting = keys.protect(await createUnlockKey());
  await written.promise;
  const locking = keys.lock();
  blocked.resolve();
  await assert.rejects(protecting, LOCKED);
  await locking;
  files.write = write;
  assert.equal((await keys.protection()).epoch, 0);
  const state = JSON.parse(await files.read('keys', 'protection.state'));
  assert.equal(state.next, null);
  for (const id of await keys.list()) {
    assert.equal((await readRecord(files, id)).next, null);
  }
  await keys.unlock(first);
  assert.equal((await keys.load('key-7')).id, 'key-7');
});

test('records and state that disagree are corrupt', async () => {
  const files = createMemoryFiles();
  const keys = new KeyStore(files);
  await keys.loadOrCreate('signer', 'sign');
  const record = await readRecord(files, 'signer');
  const corrupt = { code: 'ECORRUPT' };
  const moved = JSON.stringify({ ...record, epoch: 4 });
  await files.write('keys', 'signer.json', moved);
  await assert.rejects(new KeyStore(files).load('signer'), corrupt);
  await files.write('keys', 'signer.json', JSON.stringify(record));
  await files.remove('keys', 'protection.state');
  await assert.rejects(new KeyStore(files).list(), corrupt);
  await files.write('keys', 'protection.state', '{"format":1}');
  await assert.rejects(new KeyStore(files).list(), corrupt);
});

test('an unsealed state over sealed records is corrupt', async () => {
  const files = createMemoryFiles();
  const unlockKey = await createUnlockKey();
  const keys = new KeyStore(files, { unlockKey });
  await keys.loadOrCreate('signer', 'sign');
  const stored = JSON.parse(await files.read('keys', 'protection.state'));
  const forged = { ...stored, sealed: false, check: null, derivation: null };
  await files.write('keys', 'protection.state', JSON.stringify(forged));
  const reopened = new KeyStore(files);
  await assert.rejects(reopened.list(), { code: 'ECORRUPT' });
  const creating = reopened.loadOrCreate('fresh', 'sign');
  await assert.rejects(creating, { code: 'ECORRUPT' });
  assert.deepEqual(await files.list('keys'), [
    'protection.state',
    'signer.json',
  ]);
});

test('a derivation is capped at 4 KiB of UTF-8', async () => {
  const keys = new KeyStore(createMemoryFiles());
  await keys.ready();
  const unlockKey = await createUnlockKey();
  const wide = { salt: '€'.repeat(1400) };
  await assert.rejects(
    keys.protect(unlockKey, { derivation: wide }),
    TypeError,
  );
  const narrow = { salt: 'a'.repeat(4000) };
  await keys.protect(unlockKey, { derivation: narrow });
  assert.deepEqual((await keys.protection()).derivation, narrow);
});

test('a corrupt record leaves other keys of an unsealed store', async () => {
  const files = createMemoryFiles();
  const keys = new KeyStore(files);
  await keys.loadOrCreate('a', 'sign');
  await keys.loadOrCreate('b', 'sign');
  await files.write('keys', 'a.json', '{"broken":');
  const reopened = new KeyStore(files);
  assert.equal((await reopened.protection()).sealed, false);
  assert.deepEqual((await reopened.list()).toSorted(), ['a', 'b']);
  assert.equal((await reopened.load('b')).id, 'b');
  await assert.rejects(reopened.load('a'), { code: 'ECORRUPT' });

  const sealedFiles = createMemoryFiles();
  const unlockKey = await createUnlockKey();
  const sealed = new KeyStore(sealedFiles, { unlockKey });
  await sealed.loadOrCreate('b', 'sign');
  await sealedFiles.write('keys', 'a.json', '{"broken":');
  const text = await sealedFiles.read('keys', 'protection.state');
  const state = JSON.parse(text);
  const forged = { ...state, sealed: false, check: null, derivation: null };
  await sealedFiles.write('keys', 'protection.state', JSON.stringify(forged));
  const forgedStore = new KeyStore(sealedFiles);
  await assert.rejects(forgedStore.list(), { code: 'ECORRUPT' });
});
