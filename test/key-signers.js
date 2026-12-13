'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { setTimeout: sleep } = require('node:timers/promises');

const { createMemoryFiles, KeyStore, generateKeys } = require('..');
const { openChain, Checkpoints } = require('..');
const { plantVersion } = require('./utils/keys.js');

const LOCKED = { code: 'ELOCKED' };
const EPOCH_MS = 300000;

const createUnlockKey = async () => (await generateKeys('data')).secretKey;

// A locked append fails without waiting for unlock; one that waited would
// never settle here. The deadline only bounds a broken run
const SETTLE_DEADLINE = 10000;

const isSettled = async (promise) => {
  const marker = Symbol('pending');
  const timer = new AbortController();
  const late = sleep(SETTLE_DEADLINE, marker, { signal: timer.signal });
  late.catch(() => {});
  const settled = promise.then(
    () => true,
    () => true,
  );
  try {
    const result = await Promise.race([settled, late]);
    return result !== marker;
  } finally {
    timer.abort();
  }
};

test('a chain signs with a key store key per block', async () => {
  const files = createMemoryFiles();
  const unlockKey = await createUnlockKey();
  const keys = new KeyStore(files, { unlockKey });
  await keys.loadOrCreate('audit', 'sign');
  const signer = { keyId: 'audit' };
  const chain = await openChain({ files, signer, keyStore: keys });
  await chain.addBlock({ n: 1 });
  const head = await chain.head();
  await keys.lock();
  const appending = chain.addBlock({ n: 2 });
  assert.equal(await isSettled(appending), true);
  await assert.rejects(appending, LOCKED);
  assert.deepEqual(await chain.head(), head);
  assert.equal((await chain.validate()).valid, true);
  const locked = new KeyStore(files);
  const reopened = await openChain({ files, signer, keyStore: locked });
  assert.equal((await reopened.validate()).valid, true);
  await keys.unlock(unlockKey);
  await chain.addBlock({ n: 2 });
  assert.equal((await chain.head()).sequence, head.sequence + 1);
  const unknown = openChain({ files, keys: async () => null });
  await assert.rejects(unknown, { code: 'EINVALID' });
  assert.throws(() => new Checkpoints(files, chain, { signer }), TypeError);
});

test('checkpoints seal with a key store key', async () => {
  let time = 0;
  const now = () => time;
  const files = createMemoryFiles();
  const unlockKey = await createUnlockKey();
  const keys = new KeyStore(files, { unlockKey });
  await keys.loadOrCreate('audit', 'sign');
  await keys.loadOrCreate('audit-checkpoint', 'sign');
  const chain = await openChain({
    files,
    now,
    signer: { keyId: 'audit' },
    keyStore: keys,
  });
  const points = new Checkpoints(files, chain, {
    now,
    signer: { keyId: 'audit-checkpoint' },
    keyStore: keys,
    epochMs: EPOCH_MS,
  });
  await chain.addBlock({ part: 1 });
  time = EPOCH_MS * 2;
  await keys.lock();
  await assert.rejects(points.seal(time), LOCKED);
  await keys.unlock(unlockKey);
  const sealed = await points.seal(time);
  assert.ok(sealed.length > 0);
  await keys.lock();
  const checkpoints = new Checkpoints(files, chain, {
    now,
    signer: { keyId: 'audit-checkpoint' },
    keyStore: new KeyStore(files),
    epochMs: EPOCH_MS,
  });
  const validation = await chain.validate({ checkpoints });
  assert.equal(validation.valid, true);
  assert.deepEqual(await checkpoints.latest(), sealed.at(-1));
});

test('a key store signer pins the version it first resolves', async () => {
  const files = createMemoryFiles();
  const unlockKey = await createUnlockKey();
  const keys = new KeyStore(files, { unlockKey });
  await keys.loadOrCreate('cp', 'sign');
  const signer = keySigner({ keyId: 'cp' }, keys);
  const trusted = await signer.loadPublic();
  await keys.rotate('cp');
  const signature = await signer.sign('gs:test', 'value');
  assert.equal(await verify(trusted, 'gs:test', 'value', signature), true);
  assert.equal(await signer.use((used) => used.version), 1);
  assert.equal(await signer.loadPublic(), trusted);

  const later = keySigner({ keyId: 'cp' }, keys);
  const second = await later.sign('gs:test', 'value');
  const current = await later.loadPublic();
  assert.equal(await verify(current, 'gs:test', 'value', second), true);
  assert.equal(await later.use((used) => used.version), 2);

  const mismatched = keySigner({ keyId: 'cp', publicKey: trusted }, keys);
  await assert.rejects(mismatched.sign('gs:test', 'value'), { code: 'EKEY' });
  await keys.loadOrCreate('data', 'data');
  const secret = keySigner({ keyId: 'data' }, keys);
  await assert.rejects(secret.sign('gs:test', 'value'), { code: 'EKEY' });
});

test('checkpoints keep signing with the version they trust', async () => {
  let time = 0;
  const now = () => time;
  const files = createMemoryFiles();
  const unlockKey = await createUnlockKey();
  const keys = new KeyStore(files, { unlockKey });
  await keys.loadOrCreate('cp', 'sign');
  const chain = await openChain({ files, now });
  const options = { now, signer: { keyId: 'cp' }, keyStore: keys };
  const points = new Checkpoints(files, chain, {
    ...options,
    epochMs: EPOCH_MS,
  });
  await chain.addBlock({ part: 1 });
  time = EPOCH_MS * 2;
  assert.ok((await points.seal(time)).length > 0);
  await keys.rotate('cp');
  await chain.addBlock({ part: 2 });
  time = EPOCH_MS * 4;
  assert.ok((await points.seal(time)).length > 0);
  const { publicKey } = await keys.loadPublic('cp', { version: 1 });
  const auditor = new Checkpoints(files, chain, {
    now,
    publicKey,
    epochMs: EPOCH_MS,
  });
  const latest = await points.latest();
  assert.equal(latest.start, EPOCH_MS * 3);
  assert.deepEqual(await auditor.latest(), latest);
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
  const trusted = await signer.loadPublic();
  const first = await signer.sign('gs:test', 'value');
  assert.equal(await verify(trusted, 'gs:test', 'value', first), true);
  await keys.remove('cp');
  await keys.loadOrCreate('cp', 'sign');
  await assert.rejects(signer.sign('gs:test', 'value'), { code: 'EKEY' });
  assert.equal(await signer.loadPublic(), trusted);
});
