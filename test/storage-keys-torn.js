'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { open, createMemoryFiles, generateKeys } = require('..');

const TRANSITIONS = ['enable', 'change', 'disable'];
const schema = {
  entities: {
    Log: { fields: { text: 'string' }, audit: true },
    Secret: { strategy: 'mutable', encrypt: 'data' },
  },
};
const binary = { encryption: { secret: 'media' } };
const signer = { keyId: 'chain' };
const BYTES = Uint8Array.of(1, 2, 3, 4, 5);

const createUnlockKey = async () => (await generateKeys('data')).secretKey;

// From the k-th write on, every write fails: a crash at that write
const crashWrites = (files, k) => {
  const plan = { count: 0, isArmed: false, onWrite: null };
  const write = async (folder, name, text, options) => {
    if (plan.isArmed) plan.count++;
    if (plan.isArmed) plan.onWrite?.(plan.count);
    if (plan.isArmed && plan.count >= k) {
      throw new Error('Injected write failure');
    }
    return files.write(folder, name, text, options);
  };
  return { files: { ...files, write }, plan };
};

const prepare = async (memory, transition, k) => {
  const first = await createUnlockKey();
  const second = await createUnlockKey();
  const from = transition === 'enable' ? null : first;
  const to = { enable: first, change: second, disable: null }[transition];
  const crashing = crashWrites(memory, k);
  const options = { files: crashing.files, schema, binary, signer };
  if (from) options.unlockKey = from;
  const storage = await open(options);
  await storage.keys.loadOrCreate('chain', 'sign');
  await storage.keys.loadOrCreate('data', 'data');
  await storage.keys.loadOrCreate('media', 'data');
  const secret = await storage.insert({ text: 's' }, { entity: 'Secret' });
  const log = await storage.insert({ text: 'l' }, { entity: 'Log' });
  const draft = await storage.binary.open({ namespace: 'secret' });
  await draft.write(BYTES, 0);
  const reference = await draft.seal();
  await draft.close();
  crashing.plan.isArmed = true;
  const failure = await storage.keys.protect(to).then(
    () => null,
    (error) => error,
  );
  crashing.plan.isArmed = false;
  const count = crashing.plan.count;
  return { from, to, secret, log, reference, failure, count };
};

const checkReopened = async (memory, context) => {
  const { from, to, secret, log, reference } = context;
  const storage = await open({ files: { ...memory }, schema, binary, signer });
  try {
    const { sealed } = await storage.keys.protection();
    if (sealed) {
      const candidates = [from, to].filter(Boolean);
      const matches = [];
      for (const key of candidates) {
        if (await storage.keys.verify(key)) matches.push(key);
      }
      assert.equal(matches.length, 1);
      assert.equal(storage.keys.state, 'locked');
      assert.deepEqual(await storage.get(log), { text: 'l' });
      await storage.keys.unlock(matches[0]);
    } else {
      assert.equal(storage.keys.state, 'unprotected');
    }
    assert.deepEqual(await storage.get(secret), { text: 's' });
    assert.deepEqual(await storage.get(log), { text: 'l' });
    const reader = await storage.binary.openSealed(reference);
    assert.deepEqual(await reader.read(0, BYTES.length), BYTES);
    await reader.close();
    assert.equal((await storage.validate()).valid, true);
    await storage.insert({ text: 'next' }, { entity: 'Secret' });
  } finally {
    await storage.close();
  }
};

for (const transition of TRANSITIONS) {
  const title = `storage survives a crash at any write: ${transition}`;
  test(title, async () => {
    const counted = await prepare(createMemoryFiles(), transition, Infinity);
    assert.equal(counted.failure, null);
    assert.ok(counted.count > 0);
    for (let k = 1; k <= counted.count; k++) {
      const memory = createMemoryFiles();
      const context = await prepare(memory, transition, k);
      assert.ok(context.failure);
      await checkReopened(memory, context);
    }
  });
}

// A lock lands at each write of two commits, and that write fails with
// every later one: each commit is recovered whole or not at all
test('a commit cut by a crash during a lock recovers', async () => {
  const run = async (k) => {
    const memory = createMemoryFiles();
    const unlockKey = await createUnlockKey();
    const crashing = crashWrites(memory, k);
    const options = { files: crashing.files, schema, binary, signer };
    const storage = await open({ ...options, unlockKey });
    await storage.keys.loadOrCreate('chain', 'sign');
    await storage.keys.loadOrCreate('data', 'data');
    const secret = await storage.insert({ text: 'a' }, { entity: 'Secret' });
    const log = await storage.insert({ text: 'a' }, { entity: 'Log' });
    let locking = null;
    crashing.plan.onWrite = (count) => {
      if (count === k) locking = storage.keys.lock();
    };
    crashing.plan.isArmed = true;
    // Writes that wait for unlock are cancelled once the lock settled
    const controller = new AbortController();
    const { signal } = controller;
    const updating = storage.update(secret, { text: 'b' }, { signal });
    const logging = storage.update(log, { text: 'b' }, { signal });
    const results = await Promise.allSettled([updating, logging]);
    await locking;
    controller.abort(new Error('Cancelled'));
    crashing.plan.isArmed = false;
    const reopened = await open({
      files: { ...memory },
      schema,
      binary,
      signer,
    });
    try {
      assert.equal(reopened.keys.state, 'locked');
      const logged = await reopened.get(log);
      assert.ok(['a', 'b'].includes(logged.text));
      await reopened.keys.unlock(unlockKey);
      const value = await reopened.get(secret);
      assert.ok(['a', 'b'].includes(value.text));
      assert.equal((await reopened.validate()).valid, true);
      await reopened.update(secret, { text: 'c' });
      assert.deepEqual(await reopened.get(secret), { text: 'c' });
    } finally {
      await reopened.close();
    }
    return { count: crashing.plan.count, results };
  };
  const counted = await run(Infinity);
  assert.ok(counted.count > 0);
  for (let k = 1; k <= counted.count; k++) await run(k);
});
