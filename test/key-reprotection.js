'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');

const { createMemoryFiles, openFiles, KeyStore, generateKeys } = require('..');
const browser = require('../lib/fsi-browser.js');
const { TEMP_PREFIX } = require('../lib/fsi-common.js');
const { installMockOpfs } = require('./utils/mock-opfs.js');
const { useTemp } = require('./utils/temp.js');

// Three records: a rotated signing pair, a data key and an agreement pair
const RECORDS = 3;
const COMMIT_WRITE = RECORDS + 2;
const TOTAL_WRITES = 2 * RECORDS + 3;
const TRANSITIONS = ['enable', 'change', 'disable'];
const MODES = ['crash', 'once'];

const createUnlockKey = async () => (await generateKeys('data')).secretKey;

const keyIds = async (files) => {
  const names = await files.list('keys');
  const ids = names.filter((name) => name.endsWith('.json'));
  return ids.map((name) => name.slice(0, -5));
};

const readRecords = async (files) => {
  const records = [];
  for (const id of await keyIds(files)) {
    records.push(JSON.parse(await files.read('keys', `${id}.json`)));
  }
  return records;
};

const plainMaterial = async (files) => {
  const texts = [];
  for (const record of await readRecords(files)) {
    for (const entry of record.history.concat([record])) {
      texts.push(entry.privateKey ?? entry.secret);
    }
  }
  return texts;
};

// Every version of every key as private export text
const exportAll = async (keys) => {
  const result = {};
  for (const id of (await keys.list()).toSorted()) {
    const latest = await keys.load(id);
    const isData = latest.purpose === 'data';
    const format = isData ? 'raw' : 'pem';
    const versions = [];
    for (let version = 1; version <= latest.version; version++) {
      const options = { private: true, version };
      const exported = await keys.export(id, format, options);
      versions.push(isData ? Buffer.from(exported).toString('hex') : exported);
    }
    result[id] = versions;
  }
  return result;
};

const walkFiles = async (files, folder, found) => {
  const entries = await files.measure(folder);
  for (const { name, kind } of entries) {
    const path = folder === undefined ? name : `${folder}/${name}`;
    if (kind === 'folder') await walkFiles(files, path, found);
    else found.push(await files.read(folder ?? '', name).catch(() => ''));
  }
  return found;
};

const assertClean = async (files, protection) => {
  const state = JSON.parse(await files.read('keys', 'protection.state'));
  assert.equal(state.next, null);
  assert.equal(state.pending, false);
  assert.equal(state.epoch, protection.epoch);
  assert.equal(state.sealed, protection.sealed);
  for (const record of await readRecords(files)) {
    assert.equal(record.next, null);
    assert.equal(record.epoch, protection.epoch);
    assert.equal(record.sealed, protection.sealed);
    for (const entry of record.history) {
      assert.equal(entry.sealed, protection.sealed);
    }
  }
  const entries = await files.measure('keys');
  const temporaries = entries.filter(({ name }) =>
    name.startsWith(TEMP_PREFIX),
  );
  assert.deepEqual(temporaries, []);
};

const assertNoPlain = async (files, plain) => {
  const texts = await walkFiles(files, undefined, []);
  for (const text of texts) {
    for (const material of plain) assert.equal(text.includes(material), false);
  }
};

const prepare = async (files, transition) => {
  const keys = new KeyStore(files);
  await keys.loadOrCreate('signer', 'sign');
  await keys.rotate('signer');
  await keys.loadOrCreate('secret', 'data');
  await keys.loadOrCreate('agreement', 'agree');
  const plain = await plainMaterial(files);
  const exported = await exportAll(keys);
  const first = await createUnlockKey();
  const second = await createUnlockKey();
  if (transition !== 'enable') await keys.protect(first);
  const from = transition === 'enable' ? null : first;
  const toKeys = { enable: first, change: second, disable: null };
  const to = toKeys[transition];
  const epoch = transition === 'enable' ? 0 : 1;
  return { plain, exported, from, to, epoch };
};

// The k-th write fails without landing. A crash fails every later write
// as well and leaves the payload behind as an adapter temporary
const failWrites = (files, k, mode) => {
  const plan = { count: 0, isArmed: false };
  const write = async (folder, name, text, options) => {
    if (plan.isArmed) plan.count++;
    const isCrash = mode === 'crash' && plan.count >= k;
    const isFailing = plan.isArmed && (isCrash || plan.count === k);
    if (!isFailing) return files.write(folder, name, text, options);
    if (mode === 'crash' && folder === 'keys') {
      await files.write(folder, `${TEMP_PREFIX}${randomUUID()}`, text);
    }
    throw new Error('Injected write failure');
  };
  return { files: { ...files, write }, plan };
};

const reprotect = async (files, transition, k, mode) => {
  const context = await prepare(files, transition);
  const failing = failWrites(files, k, mode);
  const keys = new KeyStore(failing.files, { unlockKey: context.from });
  await keys.ready();
  failing.plan.isArmed = true;
  const failure = await keys.protect(context.to).then(
    () => null,
    (error) => error,
  );
  return { context, keys, failure, count: failing.plan.count };
};

const checkRecovered = async (files, context, isNew) => {
  const { from, to, epoch } = context;
  const expectedKey = isNew ? to : from;
  const otherKey = isNew ? from : to;
  const keys = new KeyStore(files);
  const protection = await keys.protection();
  const sealed = expectedKey !== null;
  const expected = { sealed, epoch: isNew ? epoch + 1 : epoch };
  const { sealed: isSealed, epoch: found } = protection;
  assert.deepEqual({ sealed: isSealed, epoch: found }, expected);
  await assertClean(files, expected);
  if (sealed) {
    assert.equal(keys.state, 'locked');
    if (otherKey) await assert.rejects(keys.unlock(otherKey), { code: 'EKEY' });
    await keys.unlock(expectedKey);
    await assertNoPlain(files, context.plain);
  } else {
    assert.equal(keys.state, 'unprotected');
  }
  assert.deepEqual(await exportAll(keys), context.exported);
};

const runScenario = async (files, transition, k, mode) => {
  const { context, keys, failure } = await reprotect(
    files,
    transition,
    k,
    mode,
  );
  const isCommitted = k > COMMIT_WRITE;
  const isRejected = mode === 'crash' ? k <= TOTAL_WRITES : !isCommitted;
  assert.equal(failure !== null, isRejected, `${transition} ${mode} ${k}`);
  if (failure && transition === 'disable') {
    assert.notEqual(keys.state, 'unprotected');
  }
  if (mode === 'once') {
    const sealed = (isCommitted ? context.to : context.from) !== null;
    const epoch = isCommitted ? context.epoch + 1 : context.epoch;
    await assertClean(files, { sealed, epoch });
  }
  await checkRecovered(files, context, isCommitted);
};

const ADAPTERS = {
  memory: async () => createMemoryFiles(),
  node: async (t) => openFiles(await useTemp(t)),
  opfs: async () => browser.openFiles(`keys-${randomUUID()}`),
};

const runAdapter = async (t, adapter) => {
  if (adapter === 'opfs') {
    const opfs = installMockOpfs();
    t.after(() => opfs.uninstall());
  }
  const open = async () => {
    const files = await ADAPTERS[adapter](t);
    t.after(() => files.close?.());
    return files;
  };
  for (const transition of TRANSITIONS) {
    const files = await open();
    const counted = await reprotect(files, transition, Infinity, 'once');
    assert.equal(counted.failure, null);
    assert.equal(counted.count, TOTAL_WRITES);
    for (const mode of MODES) {
      for (let k = 1; k <= TOTAL_WRITES; k++) {
        await runScenario(await open(), transition, k, mode);
      }
    }
  }
};

for (const adapter of Object.keys(ADAPTERS)) {
  const title = `re-protection survives a failed write at any step: ${adapter}`;
  test(title, (t) => runAdapter(t, adapter));
}

test('a constructor key seals the state before the first record', async () => {
  const files = createMemoryFiles();
  const order = [];
  const write = files.write;
  files.write = (folder, name, text, options) => {
    order.push(name);
    return write(folder, name, text, options);
  };
  const unlockKey = await createUnlockKey();
  const keys = new KeyStore(files, { unlockKey });
  await keys.loadOrCreate('signer', 'sign');
  assert.deepEqual(order, ['protection.state', 'signer.json']);
  const plain = new KeyStore(createMemoryFiles());
  await plain.loadOrCreate('signer', 'sign');
  assert.equal(keys.state, 'unlocked');
  assert.equal(plain.state, 'unprotected');
});

// A crash from write k on fails the transition and its own repair; the
// store repairs itself at the next call or in the drain of the next lock
const failRepair = async (transition, k) => {
  const files = createMemoryFiles();
  const context = await prepare(files, transition);
  const failing = failWrites(files, k, 'crash');
  const options = context.from === null ? {} : { unlockKey: context.from };
  const keys = new KeyStore(failing.files, options);
  await keys.ready();
  failing.plan.isArmed = true;
  await assert.rejects(keys.protect(context.to));
  failing.plan.isArmed = false;
  const isNew = k > COMMIT_WRITE;
  const key = isNew ? context.to : context.from;
  const expected = {
    sealed: key !== null,
    epoch: isNew ? context.epoch + 1 : context.epoch,
  };
  return { files, keys, context, expected };
};

test('a failed rollback or strip is repaired by the next call', async () => {
  const cases = [
    ['disable', 3],
    ['change', 3],
    ['enable', COMMIT_WRITE + 1],
    ['change', COMMIT_WRITE + 1],
    ['disable', COMMIT_WRITE + 1],
  ];
  for (const [transition, k] of cases) {
    const { files, keys, context, expected } = await failRepair(transition, k);
    await keys.list();
    await assertClean(files, expected);
    if (expected.sealed) await assertNoPlain(files, context.plain);
    const state = expected.sealed ? 'unlocked' : 'unprotected';
    assert.equal(keys.state, state);
    assert.deepEqual(await exportAll(keys), context.exported);
  }
});

test('a lock repairs a failed transition in its drain', async () => {
  const { files, keys, expected } = await failRepair('disable', 3);
  await keys.lock();
  await assertClean(files, expected);
});

// The commit lands but reports failure, its read-back fails and so does
// the rollback: the next call finds the transition committed
const landUnseen = (files) => {
  const plan = { isArmed: false, isFailing: false };
  const write = async (folder, name, text, options) => {
    if (plan.isFailing) throw new Error('Injected write failure');
    await files.write(folder, name, text, options);
    const isState = plan.isArmed && name === 'protection.state';
    if (isState && JSON.parse(text).pending === true) {
      plan.isFailing = true;
      throw new Error('Injected lost acknowledgement');
    }
  };
  const read = async (folder, name) => {
    const isState = name === 'protection.state';
    if (plan.isFailing && isState) throw new Error('Injected read failure');
    return files.read(folder, name);
  };
  return { files: { ...files, write, read }, plan };
};

test('a commit found by recovery ends a session of the old key', async () => {
  for (const transition of TRANSITIONS) {
    const files = createMemoryFiles();
    const context = await prepare(files, transition);
    const failing = landUnseen(files);
    const options = context.from === null ? {} : { unlockKey: context.from };
    const keys = new KeyStore(failing.files, options);
    await keys.ready();
    failing.plan.isArmed = true;
    await assert.rejects(keys.protect(context.to));
    failing.plan.isArmed = false;
    failing.plan.isFailing = false;
    await keys.list();
    const expected = { sealed: context.to !== null, epoch: context.epoch + 1 };
    await assertClean(files, expected);
    if (context.to === null) {
      assert.equal(keys.state, 'unprotected');
    } else {
      assert.equal(keys.state, 'locked');
      if (context.from) {
        await assert.rejects(keys.unlock(context.from), { code: 'EKEY' });
      }
      await keys.unlock(context.to);
    }
    assert.deepEqual(await exportAll(keys), context.exported);
    await keys.loadOrCreate('fresh', 'sign');
    const reopenOptions = context.to === null ? {} : { unlockKey: context.to };
    const reopened = new KeyStore(files, reopenOptions);
    const fresh = await reopened.export('fresh', 'pem', { private: true });
    assert.equal(fresh, await keys.export('fresh', 'pem', { private: true }));
    const { fresh: created, ...rest } = await exportAll(reopened);
    assert.equal(created.length, 1);
    assert.deepEqual(rest, context.exported);
  }
});

test('the first unlock after a recovered commit succeeds', async () => {
  for (const transition of ['enable', 'change']) {
    const files = createMemoryFiles();
    const context = await prepare(files, transition);
    const failing = landUnseen(files);
    const options = context.from === null ? {} : { unlockKey: context.from };
    const keys = new KeyStore(failing.files, options);
    await keys.ready();
    failing.plan.isArmed = true;
    await assert.rejects(keys.protect(context.to));
    failing.plan.isArmed = false;
    failing.plan.isFailing = false;
    await keys.unlock(context.to);
    assert.equal(keys.state, 'unlocked');
    assert.deepEqual(await exportAll(keys), context.exported);
  }
});

// The commit lands unseen and the read-back and the first rollback write
// fail; storage then works again for the mutations queued behind it
const landUnseenOnce = (files) => {
  const plan = { gate: Promise.withResolvers(), reached: null, phase: '' };
  plan.reached = Promise.withResolvers();
  const write = async (folder, name, text, options) => {
    if (plan.phase === 'down') {
      plan.phase = 'up';
      throw new Error('Injected write failure');
    }
    const isState = plan.phase === 'armed' && name === 'protection.state';
    const isCommit = isState && JSON.parse(text).pending === true;
    if (isCommit) {
      plan.reached.resolve();
      await plan.gate.promise;
    }
    await files.write(folder, name, text, options);
    if (isCommit) {
      plan.phase = 'down';
      throw new Error('Injected lost acknowledgement');
    }
  };
  const read = async (folder, name) => {
    const isState = name === 'protection.state';
    if (plan.phase === 'down' && isState) throw new Error('Injected read');
    return files.read(folder, name);
  };
  return { files: { ...files, write, read }, plan };
};

test('mutations queued behind an unsettled change wait for it', async () => {
  for (const transition of ['enable', 'change']) {
    const files = createMemoryFiles();
    const context = await prepare(files, transition);
    const failing = landUnseenOnce(files);
    const options = context.from === null ? {} : { unlockKey: context.from };
    const keys = new KeyStore(failing.files, options);
    await keys.ready();
    failing.plan.phase = 'armed';
    const protecting = keys.protect(context.to);
    await failing.plan.reached.promise;
    const queued = [
      keys.loadOrCreate('queued', 'sign'),
      keys.rotate('signer'),
      keys.remove('agreement'),
    ];
    const settled = Promise.allSettled(queued);
    failing.plan.gate.resolve();
    await assert.rejects(protecting);
    await keys.unlock(context.to);
    for (const outcome of await settled) {
      assert.equal(outcome.status, 'fulfilled', outcome.reason?.message);
    }
    const expected = { sealed: true, epoch: context.epoch + 1 };
    await assertClean(files, expected);
    const reopened = new KeyStore(files, { unlockKey: context.to });
    const all = await exportAll(reopened);
    assert.deepEqual(Object.keys(all), ['queued', 'secret', 'signer']);
    assert.equal(all.signer.length, context.exported.signer.length + 1);
    assert.deepEqual(all.secret, context.exported.secret);
  }
});
