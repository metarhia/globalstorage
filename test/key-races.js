'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');

const { createMemoryFiles, KeyStore, generateKeys } = require('..');
const { keyAccess } = require('../lib/keys.js');
const browser = require('../lib/fsi-browser.js');
const { installMockOpfs } = require('./utils/mock-opfs.js');

const createUnlockKey = async () => (await generateKeys('data')).secretKey;

// The first write that matches waits until released
const holdWrite = (files, matches) => {
  const gate = Promise.withResolvers();
  const reached = Promise.withResolvers();
  let isHeld = false;
  const write = async (folder, name, text, options) => {
    if (!isHeld && matches(folder, name, text)) {
      isHeld = true;
      reached.resolve();
      await gate.promise;
    }
    return files.write(folder, name, text, options);
  };
  const held = { ...files, write };
  return { files: held, reached: reached.promise, release: gate.resolve };
};

const isCommit = (folder, name, text) =>
  name === 'protection.state' && JSON.parse(text).pending === true;

test('unlock never resolves while the store stays locked', async () => {
  const files = createMemoryFiles();
  const from = await createUnlockKey();
  const to = await createUnlockKey();
  const hold = holdWrite(files, isCommit);
  const keys = new KeyStore(hold.files, { unlockKey: from });
  await keys.loadOrCreate('signer', 'sign');
  const protecting = keys.protect(to);
  await hold.reached;
  const locking = keys.lock();
  const unlocking = keys.unlock(from);
  hold.release();
  const outcome = await unlocking.then(
    () => keys.state,
    (error) => error.code,
  );
  assert.ok(['unlocked', 'EKEY'].includes(outcome), outcome);
  await protecting;
  await locking;
  if (keys.state === 'locked') await keys.unlock(to);
  assert.equal(keys.state, 'unlocked');
  assert.equal(await keys.verify(to), true);
});

test('a key published across a lock and unlock is not kept', async () => {
  const files = createMemoryFiles();
  const unlockKey = await createUnlockKey();
  const isRecord = (folder, name) => name === 'signer.json';
  const hold = holdWrite(files, isRecord);
  const keys = new KeyStore(hold.files, { unlockKey });
  await keys.ready();
  const creating = keys.loadOrCreate('signer', 'sign');
  await hold.reached;
  const locking = keys.lock();
  await keys.unlock(unlockKey);
  hold.release();
  const created = await creating;
  assert.equal(created.privateKey.type, 'private');
  const loaded = await keys.load('signer');
  assert.equal(loaded.privateKey.type, 'private');
  await locking;
});

// The commit write is held; a load starts 0..59 microtasks after its
// release, or the write is released that long after the load starts, so
// every order of read, commit and key use runs
const SWEEP = 60;
const ORDERS = ['release', 'load'];

const LOADS = {
  load: (keys) => keys.load('signer'),
  access: (keys) => keyAccess(keys).load('signer'),
  export: (keys) => keys.export('signer', 'pem', { private: true }),
};

const ADAPTERS = {
  memory: async () => createMemoryFiles(),
  opfs: async () => browser.openFiles(`keys-${randomUUID()}`),
};

const sweepCommit = async (files, transition, load, order) => {
  const failures = [];
  const keyOf = (isSealed) => (isSealed ? createUnlockKey() : null);
  let key = await keyOf(transition !== 'enable');
  const optionsOf = (unlockKey) => (unlockKey === null ? {} : { unlockKey });
  await new KeyStore(files, optionsOf(key)).loadOrCreate('signer', 'sign');
  for (let delay = 0; delay < SWEEP; delay++) {
    const to = await keyOf(transition !== 'disable');
    const hold = holdWrite(files, isCommit);
    const keys = new KeyStore(hold.files, optionsOf(key));
    await keys.ready();
    const protecting = keys.protect(to);
    await hold.reached;
    const start = () =>
      LOADS[load](keys).then(
        () => 'ok',
        (error) => error.code,
      );
    const loading = order === 'load' ? start() : null;
    if (order === 'release') hold.release();
    for (let i = 0; i < delay; i++) await null;
    hold.release();
    const outcome = await (loading ?? start());
    await protecting;
    if (outcome !== 'ok') failures.push(`${delay}: ${outcome}`);
    // Back to the state before the transition, for the next delay
    const back = transition === 'change' ? to : key;
    if (transition !== 'change') await keys.protect(back);
    key = back;
  }
  return failures;
};

for (const adapter of Object.keys(ADAPTERS)) {
  test(`a load across a commit pairs record and key: ${adapter}`, async (t) => {
    if (adapter === 'opfs') {
      const opfs = installMockOpfs();
      t.after(() => opfs.uninstall());
    }
    const failures = {};
    for (const transition of ['enable', 'change', 'disable']) {
      for (const load of Object.keys(LOADS)) {
        for (const order of ORDERS) {
          const files = await ADAPTERS[adapter]();
          t.after(() => files.close?.());
          const found = await sweepCommit(files, transition, load, order);
          const name = `${transition} ${load} after ${order}`;
          if (found.length > 0) failures[name] = found;
        }
      }
    }
    assert.deepEqual(failures, {});
  });
}

test('a lock issued during an unlock wins', async () => {
  const files = createMemoryFiles();
  const unlockKey = await createUnlockKey();
  const keys = new KeyStore(files, { unlockKey });
  await keys.loadOrCreate('signer', 'sign');
  await keys.lock();
  const unlocking = keys.unlock(unlockKey);
  const locking = keys.lock();
  await assert.rejects(unlocking, { code: 'ELOCKED' });
  await locking;
  assert.equal(keys.state, 'locked');

  await keys.unlock(unlockKey);
  const first = keys.lock();
  const again = keys.unlock(unlockKey);
  const last = keys.lock();
  await assert.rejects(again, { code: 'ELOCKED' });
  await first;
  await last;
  assert.equal(keys.state, 'locked');
  await keys.unlock(unlockKey);
  assert.equal(keys.state, 'unlocked');
});

// The record text is read, then handed back only after a whole change
const loadAcrossChange = async (load) => {
  const files = createMemoryFiles();
  const from = await createUnlockKey();
  const to = await createUnlockKey();
  await new KeyStore(files, { unlockKey: from }).loadOrCreate('signer', 'sign');
  const gate = Promise.withResolvers();
  const reached = Promise.withResolvers();
  let isArmed = true;
  const read = async (folder, name) => {
    const text = await files.read(folder, name);
    if (isArmed && name === 'signer.json') {
      isArmed = false;
      reached.resolve();
      await gate.promise;
    }
    return text;
  };
  const keys = new KeyStore({ ...files, read }, { unlockKey: from });
  await keys.ready();
  const loading = load(keys);
  await reached.promise;
  await keys.protect(to);
  gate.resolve();
  return loading;
};

test('a load across a whole re-protection reads again', async () => {
  const loaded = await loadAcrossChange((keys) => keys.load('signer'));
  assert.equal(loaded.privateKey.type, 'private');
  const access = (keys) => keyAccess(keys).load('signer');
  assert.equal((await loadAcrossChange(access)).privateKey.type, 'private');
  const options = { private: true };
  const exporting = (keys) => keys.export('signer', 'pem', options);
  assert.match(await loadAcrossChange(exporting), /PRIVATE KEY/);
});
