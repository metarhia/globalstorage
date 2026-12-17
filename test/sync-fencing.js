'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { open, Permissions, registerStorage } = require('..');
const { createMemoryFiles } = require('../lib/fsi-memory.js');
const { codedError } = require('../lib/format.js');
const { Connection, createHost, ROUTES } = require('./utils/metacom.js');
const { installStorageBrowser, openOwner } = require('./utils/owner.js');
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
