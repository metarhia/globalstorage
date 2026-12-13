'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { open } = require('../lib/storage.js');
const { BinaryStore } = require('../lib/binary.js');
const { KeyStore } = require('../lib/keys.js');
const { openChain } = require('../lib/chain.js');
const { createMemoryFiles } = require('../lib/fsi-memory.js');
const { codedError } = require('../lib/format.js');
const { installStorageBrowser, openOwner } = require('./utils/owner.js');
const { holdsRoot, takeOver, blockWrites } = require('./utils/owner.js');
const { snapshotRoot, within, until, isPending } = require('./utils/owner.js');

const openStorage = async (t, files, options = {}) => {
  const storage = await open({ ...options, files });
  t.after(() => storage.close());
  return storage;
};

// The replaced storage is not closed here: its files are
const openReplaced = (files, options = {}) => open({ ...options, files });

const NO_CLOSE = { close: false };

test('an in-flight commit completes before a takeover', async (t) => {
  const browser = installStorageBrowser(t);
  const path = `commit-${crypto.randomUUID()}`;
  const owner = browser.context('tab');
  const files = await openOwner(t, owner, path);
  const storage = await openReplaced(files);
  const blocked = blockWrites((name) => name.startsWith('changes-'));
  t.after(() => blocked.restore());
  const inserting = storage.insert({ title: 'kept' });
  await until(() => blocked.started > 0);
  assert.ok(holdsRoot(browser, path, owner.clientId));
  const takeover = takeOver(t, browser, path, NO_CLOSE);
  assert.ok(await isPending(takeover));
  blocked.release();
  const id = await inserting;
  const next = await within(takeover);
  assert.equal(next.owner.generation, files.owner.generation + 1);
  await assert.rejects(storage.insert({ title: 'stale' }), { code: 'ESTALE' });
  const recovered = await openStorage(t, next);
  assert.equal(recovered.generation, 1);
  assert.deepEqual(await recovered.get(id), { title: 'kept' });
});

test('a validator awaiting a transition runs outside boundaries', async (t) => {
  const browser = installStorageBrowser(t);
  const path = `validate-${crypto.randomUUID()}`;
  const owner = browser.context('tab');
  const files = await openOwner(t, owner, path);
  let next = null;
  const validate = async () => {
    await within(until(() => !holdsRoot(browser, path, owner.clientId)));
    next = await within(takeOver(t, browser, path, NO_CLOSE));
    return true;
  };
  const storage = await openReplaced(files, { validate });
  const before = await snapshotRoot(browser, path);
  const inserting = storage.insert({ title: 'late' });
  await assert.rejects(inserting, { code: 'ESTALE' });
  assert.deepEqual(await snapshotRoot(browser, path), before);
  const recovered = await openStorage(t, next);
  assert.equal(recovered.generation, 0);
});

test('a stale owner writes neither records nor index entries', async (t) => {
  const browser = installStorageBrowser(t);
  const path = `stale-${crypto.randomUUID()}`;
  const files = await openOwner(t, browser.context('tab'), path);
  const schema = {
    entities: { Note: { fields: { title: 'string' }, indexes: ['title'] } },
  };
  const storage = await openReplaced(files, { schema });
  const id = await storage.insert({ title: 'a' }, { entity: 'Note' });
  const found = await storage.query({ entity: 'Note', where: { title: 'a' } });
  assert.deepEqual(
    found.items.map((item) => item.id),
    [id],
  );
  const next = await takeOver(t, browser, path, NO_CLOSE);
  await until(() => files.owner.signal.aborted);
  const before = await snapshotRoot(browser, path);
  const update = storage.update(id, { title: 'b' });
  await assert.rejects(update, { code: 'ESTALE' });
  assert.deepEqual(await snapshotRoot(browser, path), before);
  const recovered = await openStorage(t, next, { schema });
  const query = { entity: 'Note', where: { title: 'a' } };
  const items = (await recovered.query(query)).items;
  assert.deepEqual(
    items.map((item) => item.id),
    [id],
  );
});

const sealAcross = async (t, stage) => {
  const browser = installStorageBrowser(t);
  const path = `seal-${stage}-${crypto.randomUUID()}`;
  const owner = browser.context('tab');
  const files = await openOwner(t, owner, path);
  const store = new BinaryStore(files);
  const id = crypto.randomUUID();
  const bytes = Uint8Array.of(1, 2, 3, 4, 5);
  const draft = await store.open({ namespace: 'media', id });
  await draft.write(bytes);
  let next = null;
  let paused = null;
  const transition = async () => {
    await within(until(() => !holdsRoot(browser, path, owner.clientId)));
    paused = await snapshotRoot(browser, path);
    next = await within(takeOver(t, browser, path));
    return true;
  };
  const options = { [stage]: transition };
  await assert.rejects(draft.seal(options), { code: 'ESTALE' });
  assert.deepEqual(await snapshotRoot(browser, path), paused);
  await draft.close();
  const recovered = new BinaryStore(next);
  const existing = { namespace: 'media', id, existing: true };
  const reopened = await recovered.open(existing);
  const ref = await reopened.seal();
  await reopened.close();
  assert.equal(await recovered.has(ref), true);
  assert.deepEqual(await next.list('binaries/media/pending'), []);
  const reader = await recovered.openSealed(ref);
  assert.deepEqual(await reader.read(0, bytes.length), bytes);
  await reader.close();
};

test('authorize runs outside the root lock; recovery resumes the seal', (t) =>
  sealAcross(t, 'authorize'));

test('published runs outside the root lock; recovery retires receipts', (t) =>
  sealAcross(t, 'published'));

test('a stale owner writes no draft bytes and no pin', async (t) => {
  const browser = installStorageBrowser(t);
  const path = `draft-${crypto.randomUUID()}`;
  const files = await openOwner(t, browser.context('tab'), path);
  const store = new BinaryStore(files);
  const draft = await store.open({ namespace: 'media' });
  await draft.write(Uint8Array.of(1, 2));
  const ref = await draft.seal();
  await draft.close();
  const pending = await store.open({ namespace: 'media' });
  await takeOver(t, browser, path);
  await until(() => files.owner.signal.aborted);
  const before = await snapshotRoot(browser, path);
  const write = pending.write(Uint8Array.of(3), 0);
  await assert.rejects(write, { code: 'ESTALE' });
  await assert.rejects(store.pin(ref), { code: 'ESTALE' });
  assert.deepEqual(await snapshotRoot(browser, path), before);
  await pending.close();
});

test('a key rotation in flight completes before a takeover', async (t) => {
  const browser = installStorageBrowser(t);
  const path = `keys-${crypto.randomUUID()}`;
  const owner = browser.context('tab');
  const files = await openOwner(t, owner, path);
  const keys = new KeyStore(files);
  await keys.loadOrCreate('signer', 'sign');
  const blocked = blockWrites((name) => name === 'signer.json');
  t.after(() => blocked.restore());
  const rotating = keys.rotate('signer');
  await until(() => blocked.started > 0);
  const takeover = takeOver(t, browser, path);
  assert.ok(await isPending(takeover));
  blocked.release();
  const rotated = await rotating;
  const next = await within(takeover);
  await until(() => files.owner.signal.aborted);
  const before = await snapshotRoot(browser, path);
  await assert.rejects(keys.rotate('signer'), { code: 'ESTALE' });
  await assert.rejects(keys.loadOrCreate('other', 'data'), {
    code: 'ESTALE',
  });
  assert.deepEqual(await snapshotRoot(browser, path), before);
  const loaded = await new KeyStore(next).load('signer');
  assert.equal(loaded.version, rotated.version);
});

test('a stale owner appends no block and no encrypted bytes', async (t) => {
  const browser = installStorageBrowser(t);
  const path = `chain-${crypto.randomUUID()}`;
  const files = await openOwner(t, browser.context('tab'), path);
  const chain = await openChain({ files });
  await chain.addBlock({ n: 1 });
  const keys = new KeyStore(files);
  const encryption = { secret: 'media-key' };
  const store = new BinaryStore(files, { keys, encryption });
  const draft = await store.open({ namespace: 'secret' });
  await draft.write(Uint8Array.of(1, 2, 3));
  await takeOver(t, browser, path);
  await until(() => files.owner.signal.aborted);
  const before = await snapshotRoot(browser, path);
  await assert.rejects(chain.addBlock({ n: 2 }), { code: 'ESTALE' });
  await assert.rejects(draft.write(Uint8Array.of(4), 3), { code: 'ESTALE' });
  assert.deepEqual(await snapshotRoot(browser, path), before);
  await draft.close();
});

test('a replaced owner closes its storage', async (t) => {
  const browser = installStorageBrowser(t);
  const path = `lifetime-${crypto.randomUUID()}`;
  const files = await openOwner(t, browser.context('tab'), path);
  const storage = await openReplaced(files);
  const id = await storage.insert({ title: 'kept' });
  const next = await takeOver(t, browser, path, NO_CLOSE);
  await until(() => files.owner.signal.aborted);
  const stale = { code: 'ESTALE' };
  await assert.rejects(storage.insert({ title: 'lost' }), stale);
  await assert.rejects(storage.get(id), stale);
  await assert.rejects(storage.open(), stale);
  await storage.close();
  const recovered = await openStorage(t, next);
  assert.equal((await recovered.get(id)).title, 'kept');
});

test('storage closes with its owner and never opens after', async () => {
  const controller = new AbortController();
  const owner = { signal: controller.signal, check() {} };
  const storage = await open({ files: { ...createMemoryFiles(), owner } });
  const id = await storage.insert({ title: 'one' });
  controller.abort(codedError('ECLOSED', 'Files are closed'));
  const closed = { code: 'ECLOSED' };
  await assert.rejects(storage.get(id), closed);
  await assert.rejects(storage.insert({ title: 'two' }), closed);
  await storage.close();
  const late = open({ files: { ...createMemoryFiles(), owner } });
  await assert.rejects(late, closed);
});
