'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { BinaryStore, createMemoryFiles, serveMedia } = require('..');
const { open, Permissions } = require('..');
const { Connection } = require('./utils/metacom.js');

const namespace = 'media';
const bytes = Uint8Array.of(1, 2, 3);
const rejection = new Error('Denied by the callback');
const DENIALS = [
  { name: 'false', verdict: () => false },
  { name: 'undefined', verdict: () => undefined },
  { name: 'a number', verdict: () => 1 },
  { name: 'a string', verdict: () => 'true' },
  { name: 'an object', verdict: () => ({ allowed: true }) },
  { name: 'a rejection', verdict: () => Promise.reject(rejection) },
];
const allow = () => true;

const settle = (promise) =>
  promise.then(
    (value) => ({ value, error: null }),
    (error) => ({ value: null, error }),
  );

const sealedStore = async (t) => {
  const binary = new BinaryStore(createMemoryFiles());
  t.after(() => binary.close());
  const draft = await binary.open({ namespace });
  await draft.write(bytes, 0);
  const ref = await draft.seal();
  await draft.close();
  return { binary, ref };
};

test('serveMedia serves only when authorize returns true', async (t) => {
  const { binary, ref } = await sealedStore(t);
  const serve = (options) =>
    serveMedia(binary, new Request('http://localhost/'), ref, options);
  for (const { name, verdict } of DENIALS) {
    const denied = await settle(serve({ authorize: verdict }));
    const isDenied = denied.error === rejection || denied.value?.status === 404;
    assert.ok(isDenied, name);
    const reader = await binary.openSealed(ref);
    const owned = await settle(serve({ reader, authorize: verdict }));
    assert.ok(owned.error === rejection || owned.value?.status === 404, name);
    assert.deepEqual(await reader.read(0, bytes.length), bytes);
    await reader.close();
  }
  const allowed = await serve({ authorize: allow });
  assert.equal(allowed.status, 200);
  assert.deepEqual(await allowed.bytes(), bytes);
  const unchecked = await serve();
  assert.deepEqual(await unchecked.bytes(), bytes);
});

test('draft.seal publishes only when authorize returns true', async (t) => {
  const { ref: expected } = await sealedStore(t);
  const binary = new BinaryStore(createMemoryFiles());
  t.after(() => binary.close());
  const published = [];
  const onPublished = (ref) => void published.push(ref);
  const sealWith = (draft, authorize) =>
    settle(draft.seal({ authorize, published: onPublished }));
  for (const { name, verdict } of DENIALS) {
    const draft = await binary.open({ namespace });
    await draft.write(bytes, 0);
    const { error } = await sealWith(draft, verdict);
    assert.ok(error, name);
    assert.equal(await binary.has(expected), false, name);
    await draft.close();
  }
  assert.deepEqual(published, []);

  const draft = await binary.open({ namespace });
  t.after(() => draft.close());
  await draft.write(bytes, 0);
  assert.deepEqual((await sealWith(draft, allow)).value, expected);
  assert.deepEqual(published, [expected]);
  // A sealed draft authorizes again through its reader
  for (const { name, verdict } of DENIALS) {
    const { error } = await sealWith(draft, verdict);
    assert.ok(error, name);
  }
  assert.deepEqual(published, [expected]);
  assert.deepEqual((await sealWith(draft, allow)).value, expected);
  assert.deepEqual(published, [expected, expected]);
});

const boundaryUnit = (anchor) => {
  const boundary = {
    replica: crypto.randomUUID(),
    epoch: crypto.randomUUID(),
    seq: 0,
    anchor,
    evidence: [],
  };
  return {
    globalstorage: {
      boundary: async () => boundary,
      release: async () => true,
    },
  };
};

const attachWith = async (t, anchor, options) => {
  const storage = await open({ memory: true });
  const socket = new Connection(boundaryUnit(anchor));
  socket.open();
  t.after(async () => {
    await storage.sync.detach();
    socket.close();
    await storage.close();
  });
  const access = Permissions.local([{ read: true, write: true }]);
  const base = { token: 'token', peer: 'peer', mode: 'manual', access };
  const attached = await settle(
    storage.sync.attach(socket, { ...base, ...options }),
  );
  return { storage, attached };
};

test('sync trusts a peer only when verify returns true', async (t) => {
  for (const { name, verdict } of DENIALS) {
    const { attached } = await attachWith(t, null, { verify: verdict });
    const { value, error } = attached;
    const isSuspended = value?.reason === 'identity';
    assert.ok(error === rejection || isSuspended, name);
  }
  const { attached } = await attachWith(t, null, { verify: allow });
  assert.equal(attached.value.status, 'active');
});

test('sync keeps an anchor only when verifyAnchor returns true', async (t) => {
  const anchor = { signature: 'anchor' };
  const compareAnchor = () => 'same';
  for (const { name, verdict } of DENIALS) {
    const options = { compareAnchor, verifyAnchor: verdict };
    const { attached } = await attachWith(t, anchor, options);
    const { value, error } = attached;
    const isSuspended = value?.reason === 'unverified';
    assert.ok(error === rejection || isSuspended, name);
  }
  const options = { compareAnchor, verifyAnchor: allow };
  const { attached } = await attachWith(t, anchor, options);
  assert.equal(attached.value.status, 'active');
});

test('sync recovers only when verifyRecovery returns true', async (t) => {
  const anchor = { signature: 'anchor' };
  const recovery = { approve: true, anchor: { signature: 'next' } };
  const unverified = async (verifyRecovery) => {
    const options = {
      compareAnchor: () => 'same',
      verifyAnchor: () => false,
      verifyRecovery,
    };
    const { storage, attached } = await attachWith(t, anchor, options);
    assert.equal(attached.value.reason, 'unverified');
    return storage;
  };
  for (const { name, verdict } of DENIALS) {
    const storage = await unverified(verdict);
    const { error } = await settle(storage.sync.recover(recovery));
    assert.ok(error === rejection || error?.code === 'EACCESS', name);
  }
  const storage = await unverified(allow);
  await storage.sync.recover(recovery);
});
