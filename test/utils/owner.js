'use strict';

const { setTimeout: sleep } = require('node:timers/promises');

const { serveIo } = require('../../lib/owner.js');
const { openOwnerFiles } = require('../../lib/fsi-browser.js');
const { IO_PROTOCOL, ownershipOf } = require('../../lib/ownership.js');
const { ROOT_PREFIX, rootLock } = require('../../lib/ownership.js');
const { leaseDbName } = require('../../lib/ownership.js');
const { MockFileHandle, MockSyncFileHandle } = require('./mock-opfs.js');
const { installMockOpfs } = require('./mock-opfs.js');
const { createFakeIndexedDb } = require('./fake-idb.js');

const until = async (predicate, timeoutMs = 3000) => {
  const start = Date.now();
  for (;;) {
    const isDone = await predicate();
    if (isDone) return;
    if (Date.now() - start > timeoutMs) throw new Error('Condition timed out');
    await sleep(2);
  }
};

const isPending = async (promise, ms = 20) => {
  const marker = Symbol('pending');
  const settled = promise.then(
    () => null,
    () => null,
  );
  const result = await Promise.race([settled, sleep(ms).then(() => marker)]);
  return result === marker;
};

// A call that fails fast settles without waiting for anything; one that
// waited for unlock would never settle. The deadline only bounds a broken
// run, so a loaded machine cannot fail a correct one
const SETTLE_DEADLINE = 10000;

const isSettled = async (promise) => {
  const marker = Symbol('pending');
  const timer = new AbortController();
  const late = sleep(SETTLE_DEADLINE, marker, { signal: timer.signal });
  late.catch(() => {});
  const settled = promise.then(
    () => null,
    () => null,
  );
  try {
    const result = await Promise.race([settled, late]);
    return result !== marker;
  } finally {
    timer.abort();
  }
};

const startExecutor = (browser) => {
  const context = browser.context('');
  const server = serveIo(context.platform);
  return { ...context, server };
};

// The owner end of the port goes to the owner as an attach message would
const connectExecutor = async (executor, files, path) => {
  const { port1, port2 } = new MessageChannel();
  const ownership = ownershipOf(files.owner);
  ownership.attach(port2);
  executor.post({ protocol: IO_PROTOCOL, type: 'connect', path }, [port1]);
  await until(() => ownership.hasExecutors());
  return ownership;
};

// Sync access handles that wait until the test releases them
const blockSyncWrites = () => {
  const { prototype } = MockSyncFileHandle;
  const original = prototype.createSyncAccessHandle;
  const release = Promise.withResolvers();
  const state = { started: 0, done: 0, release: release.resolve };
  prototype.createSyncAccessHandle = async function () {
    state.started++;
    await release.promise;
    const access = await original.call(this);
    state.done++;
    return access;
  };
  state.restore = () => {
    prototype.createSyncAccessHandle = original;
  };
  return state;
};

const countSyncWrites = () => {
  const { prototype } = MockSyncFileHandle;
  const original = prototype.createSyncAccessHandle;
  const state = { count: 0 };
  prototype.createSyncAccessHandle = function () {
    state.count++;
    return original.call(this);
  };
  state.restore = () => {
    prototype.createSyncAccessHandle = original;
  };
  return state;
};

// A browser origin for storage tests: the lease store stays the mock, the
// index store is the fake IndexedDB the index backend needs
const installStorageBrowser = (t) => {
  const mock = installMockOpfs();
  const fake = createFakeIndexedDb();
  const saved = {
    indexedDB: globalThis.indexedDB,
    range: globalThis.IDBKeyRange,
  };
  globalThis.indexedDB = fake.indexedDB;
  globalThis.IDBKeyRange = fake.IDBKeyRange;
  t.after(() => {
    globalThis.indexedDB = saved.indexedDB;
    globalThis.IDBKeyRange = saved.range;
    mock.uninstall();
  });
  return mock.browser;
};

// A storage opened on these files closes them itself: pass `close: false`
const openOwner = async (t, context, path, { close = true } = {}) => {
  const files = await openOwnerFiles(path, {}, context.platform);
  if (close) t.after(() => files.close());
  return files;
};

const holdsRoot = (browser, path, clientId) => {
  const name = rootLock(path);
  const { held } = browser.locks.query();
  return held.some((lock) => lock.name === name && lock.clientId === clientId);
};

// Another context takes the root once the lease has expired: the owner stays
// alive, so only fencing keeps its later writes out
const takeOver = async (t, browser, path, options) => {
  const name = leaseDbName(path);
  const lease = browser.indexedDB.peek(name, 'lease', 'lease');
  browser.indexedDB.poke(name, 'lease', 'lease', { ...lease, expires: 0 });
  return openOwner(t, browser.context('tab'), path, options);
};

// Text writes of matching files wait until the test releases them: a file
// that exists before its new text, a new one before it gets its name
const blockWrites = (matches) => {
  const { prototype } = MockFileHandle;
  const { createWritable, move } = prototype;
  const release = Promise.withResolvers();
  const state = { started: 0, release: release.resolve };
  const hold = async (name) => {
    if (!matches(name)) return;
    state.started++;
    await release.promise;
  };
  prototype.createWritable = async function (...args) {
    await hold(this.name);
    return createWritable.apply(this, args);
  };
  prototype.move = async function (directory, name = this.name) {
    await hold(name);
    return move.call(this, directory, name);
  };
  state.restore = () => {
    Object.assign(prototype, { createWritable, move });
  };
  return state;
};

// Every file of a root as hex text, by its path
const snapshotRoot = async (browser, path) => {
  const storage = browser.storageOf();
  const top = await storage.getDirectory();
  const root = await top.getDirectoryHandle(ROOT_PREFIX + path);
  const files = {};
  const walk = async (directory, prefix) => {
    for await (const entry of directory.values()) {
      const name = `${prefix}/${entry.name}`;
      if (entry.kind === 'directory') {
        await walk(entry, name);
      } else {
        const file = await entry.getFile();
        files[name] = Buffer.from(await file.arrayBuffer()).toString('hex');
      }
    }
  };
  await walk(root, '');
  return files;
};

// Fails instead of hanging when a wait never ends
const within = async (promise, timeoutMs = 2000) => {
  const marker = Symbol('timeout');
  const timer = new AbortController();
  const timeout = sleep(timeoutMs, marker, { signal: timer.signal });
  timeout.catch(() => {});
  try {
    const result = await Promise.race([promise, timeout]);
    if (result === marker) throw new Error('Wait timed out');
    return result;
  } finally {
    timer.abort();
  }
};

module.exports = {
  installStorageBrowser,
  openOwner,
  holdsRoot,
  takeOver,
  blockWrites,
  snapshotRoot,
  within,
  sleep,
  until,
  isPending,
  isSettled,
  startExecutor,
  connectExecutor,
  blockSyncWrites,
  countSyncWrites,
};
