'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { open, createMemoryFiles } = require('..');
const { createUnlockKey } = require('./utils/keys.js');

const encrypted = { strategy: 'log', encrypt: 'data' };
const schema = { entities: { Message: encrypted } };

const itemsOf = (count) =>
  Array.from({ length: count }, (_, i) => ({
    operation: `op-${i}`,
    content: { i },
  }));

// Files that tell how often each key file is read
const openCounted = async (t, options) => {
  const raw = createMemoryFiles();
  const counts = { keys: 0 };
  const files = {
    ...raw,
    read(folder, name) {
      if (folder === 'keys') counts.keys++;
      return raw.read(folder, name);
    },
  };
  const db = await open({ files, schema, ...options });
  t.after(() => db.close());
  await db.keys.loadOrCreate('data', 'data');
  const reads = async (operation) => {
    counts.keys = 0;
    const result = await operation();
    return { result, reads: counts.keys };
  };
  return { db, raw, reads };
};

test('a page of an encrypted list reads a key once', async (t) => {
  const { db, reads } = await openCounted(t);
  const other = await openCounted(t);
  const log = db.entryLog('Message', 'room');
  const appended = await reads(() => log.append(itemsOf(200)));
  assert.equal(appended.reads, 1);
  const page = await reads(() => log.read({ limit: 200 }));
  assert.equal(page.reads, 1);
  const { entries } = page.result;
  assert.deepEqual(
    entries.map((entry) => entry.content),
    itemsOf(200).map((item) => item.content),
  );
  assert.equal((await reads(() => log.verify())).reads, 1);
  const copy = other.db.entryCopy('Message', 'room');
  const stored = await other.reads(() => copy.store(page.result));
  assert.equal(stored.reads, 1);
  assert.equal((await other.reads(() => copy.read({ limit: 200 }))).reads, 1);
  assert.equal((await other.reads(() => copy.scan({ limit: 200 }))).reads, 1);
  // Entries of two versions of the key: one read for each
  await db.keys.rotate('data');
  await log.append({ operation: 'rotated', content: { i: 200 } });
  const mixed = await reads(() => log.read({ limit: 200 }));
  assert.equal(mixed.reads, 2);
  assert.deepEqual(mixed.result.entries.at(-1).content, { i: 200 });
});

test('a lock inside a page stops it at the next entry', async (t) => {
  const unlockKey = await createUnlockKey();
  const { db } = await openCounted(t, { unlockKey });
  const log = db.entryLog('Message', 'room');
  await log.append(itemsOf(100));
  const { subtle } = crypto;
  const { decrypt } = subtle;
  let opened = 0;
  const locked = Promise.withResolvers();
  subtle.decrypt = (algorithm, key, data) => {
    if (++opened === 10) locked.resolve(db.keys.lock());
    return decrypt.call(subtle, algorithm, key, data);
  };
  t.after(() => delete subtle.decrypt);
  const reading = log.read({ limit: 100 });
  let isRead = false;
  const settled = reading.then(() => (isRead = true));
  await locked.promise;
  for (let i = 0; i < 100; i++) await new Promise(setImmediate);
  assert.equal(opened, 10);
  assert.equal(isRead, false);
  // The read waits for the unlock and starts again
  await db.keys.unlock(unlockKey);
  assert.equal((await reading).entries.length, 100);
  await settled;
});
