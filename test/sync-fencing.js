'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { open, Permissions, registerStorage, generateKeys } = require('..');
const { createMemoryFiles } = require('../lib/fsi-memory.js');
const { codedError } = require('../lib/format.js');
const { Connection, createHost, ROUTES } = require('./utils/metacom.js');
const { installStorageBrowser, openOwner } = require('./utils/owner.js');
const { takeOver, snapshotRoot, until } = require('./utils/owner.js');
const { leaseDbName } = require('../lib/ownership.js');

const rules = [{ scope: 'room', read: true, write: true, delete: true }];

// The ownership view of a browser root, for memory files. A refused check
// stands for an owner that has not seen its replacement yet
const fakeOwner = () => {
  const controller = new AbortController();
  let failure = null;
  const owner = {
    checks: 0,
    signal: controller.signal,
    check() {
      owner.checks++;
      if (failure) throw failure;
      controller.signal.throwIfAborted();
    },
  };
  const end = (code) => controller.abort(codedError(code, code));
  const refuse = (code) => {
    failure = codedError(code, code);
  };
  return { owner, end, refuse };
};

const serve = async (t) => {
  const remote = await open({ memory: true });
  const units = {};
  const permissions = new Permissions();
  const service = registerStorage(createHost(units), remote, {
    permissions,
    methods: ROUTES,
  });
  const socket = new Connection(units);
  socket.open();
  t.after(async () => {
    socket.close();
    service.close();
    await remote.close();
  });
  const token = permissions.grant(rules);
  const options = {
    token,
    peer: 'test-node',
    mode: 'manual',
    access: Permissions.local(rules),
  };
  return { socket, options, permissions };
};

const releaseAfter = async (t, code) => {
  const { owner, end } = fakeOwner();
  const local = await open({ files: { ...createMemoryFiles(), owner } });
  t.after(() => local.close());
  const { socket, options, permissions } = await serve(t);
  await local.sync.attach(socket, options);
  end(code);
  await local.close();
  const released = socket.calls.some(({ method }) =>
    method.endsWith('release'),
  );
  const isGranted = permissions.revoke(options.token);
  return { released, isGranted };
};

test('a replaced owner never releases its grant', async (t) => {
  const stale = await releaseAfter(t, 'ESTALE');
  assert.deepEqual(stale, { released: false, isGranted: true });
  const closed = await releaseAfter(t, 'ECLOSED');
  assert.deepEqual(closed, { released: true, isGranted: false });
});

// A newer lease that its owner has not announced yet
const supersede = (browser, path) => {
  const name = leaseDbName(path);
  const lease = browser.indexedDB.peek(name, 'lease', 'lease');
  const owner = crypto.randomUUID();
  const generation = lease.generation + 1;
  const next = { ...lease, owner, generation, expires: Date.now() + 60000 };
  browser.indexedDB.poke(name, 'lease', 'lease', next);
};

const closeOwned = async (t, isSuperseded) => {
  const browser = installStorageBrowser(t);
  const path = `release-${crypto.randomUUID()}`;
  const files = await openOwner(t, browser.context('tab'), path);
  const local = await open({ files });
  const { socket, options, permissions } = await serve(t);
  await local.sync.attach(socket, options);
  if (isSuperseded) supersede(browser, path);
  await local.close();
  const released = socket.calls.some(({ method }) =>
    method.endsWith('release'),
  );
  const isGranted = permissions.revoke(options.token);
  const reason = files.owner.signal.reason?.code;
  return { released, isGranted, reason };
};

test('an owner that missed its replacement keeps the grant', async (t) => {
  const stale = await closeOwned(t, true);
  assert.deepEqual(stale, {
    released: false,
    isGranted: true,
    reason: 'ESTALE',
  });
  const current = await closeOwned(t, false);
  assert.equal(current.released, true);
  assert.equal(current.isGranted, false);
});

test('a replaced owner dispatches no mutating call', async (t) => {
  const { owner, refuse } = fakeOwner();
  const local = await open({ files: { ...createMemoryFiles(), owner } });
  t.after(() => local.close());
  const { socket, options } = await serve(t);
  await local.sync.attach(socket, options);
  await local.insert({ text: 'first' }, { scope: 'room' });
  await local.sync.sync();
  const methods = () => socket.calls.map(({ method }) => method.split('/')[1]);
  assert.ok(methods().includes('importPage'));
  assert.ok(owner.checks > 0);
  await local.insert({ text: 'second' }, { scope: 'room' });
  refuse('ESTALE');
  const pushed = methods().filter((name) => name === 'importPage').length;
  await assert.rejects(local.sync.sync(), { code: 'ESTALE' });
  const after = methods().filter((name) => name === 'importPage').length;
  assert.equal(after, pushed);
});

const signerOf = async (keyId) => {
  const pair = await generateKeys('sign');
  return { keyId, ...pair };
};

const anchorService = (t, parent, identity) => {
  const units = {};
  const permissions = new Permissions();
  const service = registerStorage(createHost(units), parent, {
    permissions,
    methods: ROUTES,
    resolveCheckpointKey: async () => identity,
  });
  t.after(() => service.close());
  const connect = () => {
    const socket = new Connection(units);
    socket.open();
    t.after(() => socket.close());
    const token = permissions.grant([
      { write: true, entity: 'anchor', scope: 'audit' },
    ]);
    return { socket, token };
  };
  const unit = Object.keys(units).find((name) => units[name].anchor);
  return { connect, routes: units[unit] };
};

test('a new owner retries an anchor its predecessor sent', async (t) => {
  const browser = installStorageBrowser(t);
  const path = `anchor-${crypto.randomUUID()}`;
  const parentSigner = await signerOf('host');
  const childSigner = await signerOf('child');
  const files = await openOwner(t, browser.context('tab'), path);
  const settings = { audit: true, signer: childSigner };
  const child = await open({ files, ...settings });
  const parent = await open({
    memory: true,
    audit: true,
    signer: parentSigner,
  });
  t.after(() => parent.close());
  const identity = {
    chain: child.chain.id,
    signer: childSigner.keyId,
    publicKey: childSigner.publicKey,
  };
  const server = anchorService(t, parent, identity);
  const options = {
    access: Permissions.local([
      { read: true, entity: 'anchor', scope: 'audit' },
    ]),
    mode: 'manual',
    peer: 'node-a',
    anchorIssuer: {
      chain: parent.chain.id,
      signer: parentSigner.keyId,
      publicKey: parentSigner.publicKey,
    },
  };
  const attach = async (storage) => {
    const { socket, token } = server.connect();
    await storage.sync.attach(socket, { ...options, token });
  };
  await child.seal(Date.now() + 300000);
  await attach(child);
  const accepted = await child.sync.anchor();
  assert.equal(accepted.proof, null);
  await parent.seal(Date.now() + 300000);
  // The parent receives the retry, but its reply reaches a replaced owner
  const { anchor } = server.routes;
  const replied = Promise.withResolvers();
  const delivered = Promise.withResolvers();
  server.routes.anchor = async (...args) => {
    const result = await anchor(...args);
    delivered.resolve();
    await replied.promise;
    return result;
  };
  const late = assert.rejects(child.sync.anchor(), { code: 'ESTALE' });
  await delivered.promise;
  const next = await takeOver(t, browser, path, { close: false });
  await until(() => files.owner.signal.aborted);
  const before = await snapshotRoot(browser, path);
  replied.resolve();
  await late;
  assert.deepEqual(await snapshotRoot(browser, path), before);
  server.routes.anchor = anchor;
  const recovered = await open({ files: next, ...settings });
  t.after(() => recovered.close());
  await attach(recovered);
  const final = await recovered.sync.anchor();
  assert.equal(final.hash, accepted.hash);
  assert.notEqual(final.proof, null);
  assert.notEqual(await parent.checkpoints.receipt(final.hash), null);
});
