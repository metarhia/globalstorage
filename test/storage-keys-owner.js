'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { performance } = require('node:perf_hooks');

const { open, generateKeys } = require('..');
const { installStorageBrowser, openOwner } = require('./utils/owner.js');
const { takeOver, within, isPending, until } = require('./utils/owner.js');

const LOCKED = { code: 'ELOCKED' };
const NO_CLOSE = { close: false };
const schema = {
  entities: {
    Log: { fields: { text: 'string' }, audit: true },
    Note: { text: 'string' },
    Secret: { strategy: 'mutable', encrypt: 'data' },
  },
};

const createUnlockKey = async () => (await generateKeys('data')).secretKey;

// Every boundary is timed from its start to its end
const timeBoundaries = (files) => {
  const spans = [];
  const protect = (task, options) =>
    files.protect(async () => {
      const start = performance.now();
      try {
        return await task();
      } finally {
        spans.push(performance.now() - start);
      }
    }, options);
  return { files: { ...files, protect }, spans };
};

test('a locked key fails fast inside a browser boundary', async (t) => {
  const browser = installStorageBrowser(t);
  const path = `keys-${crypto.randomUUID()}`;
  const files = await openOwner(t, browser.context('tab'), path, NO_CLOSE);
  const timed = timeBoundaries(files);
  const unlockKey = await createUnlockKey();
  const signer = { keyId: 'chain' };
  const options = { files: timed.files, schema, signer, unlockKey };
  const storage = await open(options);
  t.after(() => storage.close());
  await storage.keys.loadOrCreate('chain', 'sign');
  await storage.keys.loadOrCreate('data', 'data');
  await storage.insert({ text: 'a' }, { entity: 'Log' });
  await storage.keys.lock();
  timed.spans.length = 0;
  const logging = storage.insert({ text: 'b' }, { entity: 'Log' });
  const hiding = storage.insert({ text: 'b' }, { entity: 'Secret' });
  const note = await within(storage.insert({ text: 'n' }, { entity: 'Note' }));
  assert.equal(await isPending(logging), true);
  assert.equal(await isPending(hiding), true);
  assert.ok(timed.spans.length > 0);
  for (const span of timed.spans) assert.ok(span < 50, `${span} ms`);
  await storage.keys.unlock(unlockKey);
  await within(logging);
  await within(hiding);
  assert.deepEqual(await storage.get(note), { text: 'n' });
  assert.equal((await storage.validate()).valid, true);
});

test('a replaced owner drops its keys at once', async (t) => {
  const browser = installStorageBrowser(t);
  const path = `keys-${crypto.randomUUID()}`;
  const files = await openOwner(t, browser.context('tab'), path, NO_CLOSE);
  const unlockKey = await createUnlockKey();
  const storage = await open({ files, schema, unlockKey });
  const named = await storage.keys.loadOrCreate('data', 'data');
  const secret = await storage.insert({ text: 's' }, { entity: 'Secret' });
  assert.ok(named.secretKey);
  const next = await within(takeOver(t, browser, path, NO_CLOSE));
  await until(() => files.owner.signal.aborted);
  assert.throws(() => named.secretKey, LOCKED);
  const reopened = await open({ files: next, schema, unlockKey });
  t.after(() => reopened.close());
  assert.deepEqual(await reopened.get(secret), { text: 's' });
});

test('a seal waits for unlock and completes after it', async (t) => {
  const unlockKey = await createUnlockKey();
  const hour = 60 * 60 * 1000;
  const storage = await open({ memory: true, schema, unlockKey });
  t.after(() => storage.close());
  await storage.insert({ text: 'a' }, { entity: 'Log' });
  assert.ok((await storage.seal(Date.now() + hour)).length > 0);
  await storage.insert({ text: 'b' }, { entity: 'Log' });
  await storage.keys.lock();
  const sealing = storage.seal(Date.now() + 3 * hour);
  assert.equal(await isPending(sealing), true);
  await storage.keys.unlock(unlockKey);
  assert.ok((await within(sealing)).length > 0);
  assert.equal((await storage.validate()).valid, true);
});
