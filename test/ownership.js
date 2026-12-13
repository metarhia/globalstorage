'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { getEventListeners } = require('node:events');

const { installMockOpfs } = require('./utils/mock-opfs.js');
const { MockSyncFileHandle } = require('./utils/mock-opfs.js');
const { MockIndexedDB } = require('./utils/mock-browser.js');
const { sleep, until, isPending, within } = require('./utils/owner.js');
const { startExecutor, connectExecutor } = require('./utils/owner.js');
const { blockSyncWrites, countSyncWrites } = require('./utils/owner.js');
const { openOwnerFiles } = require('../lib/fsi-browser.js');
const { installOwner, connectStorageOwner } = require('../lib/owner.js');
const { installStorageOwner } = require('../lib/owner.js');
const { attachIo, serveIo } = require('../lib/owner.js');
const { IO_PROTOCOL, LEASE_EXPIRE } = require('../lib/ownership.js');
const { EXECUTOR_FAILURES } = require('../lib/ownership.js');
const { rootLock, leaseDbName } = require('../lib/ownership.js');
const { ownershipOf } = require('../lib/ownership.js');
const { ROOT_PREFIX, errorRecord, errorFrom } = require('../lib/ownership.js');

const FOLDER = 'binaries/media/bodies';

const setup = (t) => {
  const mock = installMockOpfs();
  t.after(() => mock.uninstall());
  return mock.browser;
};

const openOwner = async (t, context, path) => {
  const files = await openOwnerFiles(path, {}, context.platform);
  t.after(() => files.close());
  return files;
};

const rootRequests = (browser, path) =>
  browser.locks.requests.filter(({ name }) => name === rootLock(path));

const isHeldBy = (browser, path, clientId, mode) => {
  const { held } = browser.locks.query();
  const name = rootLock(path);
  return held.some((lock) => {
    const isRoot = lock.name === name && lock.clientId === clientId;
    return isRoot && lock.mode === mode;
  });
};

// A raw exclusive request stands for a contender queued on the root lock
const queueExclusive = (browser, path) => {
  const contender = browser.context('tab');
  const granted = Promise.withResolvers();
  const options = { mode: 'exclusive' };
  contender.platform.locks.request(rootLock(path), options, () => {
    granted.resolve();
  });
  return granted.promise;
};

const holdShared = (browser, path) => {
  const holder = browser.context('tab');
  const held = Promise.withResolvers();
  const release = Promise.withResolvers();
  const options = { mode: 'shared' };
  holder.platform.locks.request(rootLock(path), options, () => {
    held.resolve();
    return release.promise;
  });
  return { held: held.promise, release: release.resolve };
};

const readPort = (port) => {
  const queue = [];
  const waiters = [];
  port.onmessage = ({ data }) => {
    const waiter = waiters.shift();
    if (waiter) waiter(data);
    else queue.push(data);
  };
  return () =>
    queue.length > 0
      ? Promise.resolve(queue.shift())
      : new Promise((resolve) => {
          waiters.push(resolve);
        });
};

const rawExecutor = async (t, browser, path) => {
  const executor = startExecutor(browser);
  t.after(() => executor.server.close());
  const { port1, port2 } = new MessageChannel();
  t.after(() => port2.close());
  const next = readPort(port2);
  executor.post({ protocol: IO_PROTOCOL, type: 'connect', path }, [port1]);
  const hello = await next();
  assert.equal(hello.type, 'hello');
  assert.equal(hello.sync, true);
  return { executor, port: port2, next };
};

const runMessage = (id, token, bytes) => ({
  protocol: IO_PROTOCOL,
  type: 'run',
  id,
  token,
  op: 'parts',
  folder: FOLDER,
  body: 'body',
  parts: [{ index: 0, name: '000000.bin', start: 0, end: 3, position: 0 }],
  bytes,
});

test('joined boundaries never request the root lock again', async (t) => {
  const browser = setup(t);
  const path = `joins-${crypto.randomUUID()}`;
  const files = await openOwner(t, browser.context('tab'), path);
  const before = rootRequests(browser, path).length;
  const bytes = Uint8Array.of(1, 2, 3);
  await files.protect(async () => {
    await Promise.all([
      files.write('state', 'a.json', '{}'),
      files.protect(() => files.write('state', 'b.json', '{}')),
      files.binary.write(FOLDER, 'body', 0, bytes),
    ]);
    await files.protect(() => files.remove('state', 'a.json'));
  });
  assert.equal(rootRequests(browser, path).length - before, 1);
  const writes = [];
  for (let i = 0; i < 8; i++) writes.push(files.write('state', `${i}`, '1'));
  await Promise.all(writes);
  assert.equal(rootRequests(browser, path).length - before, 2);
  const requests = rootRequests(browser, path).slice(before);
  assert.ok(requests.every(({ mode }) => mode === 'shared'));
});

test('an executor refuses while a transition is queued', async (t) => {
  const browser = setup(t);
  const path = `refuse-${crypto.randomUUID()}`;
  const files = await openOwner(t, browser.context('tab'), path);
  await files.binary.write(FOLDER, 'body', 0, Uint8Array.of(0));
  const { port, next } = await rawExecutor(t, browser, path);
  const token = { owner: files.owner.id, generation: files.owner.generation };
  port.postMessage({ protocol: IO_PROTOCOL, type: 'welcome', ...token });
  const holder = holdShared(browser, path);
  await holder.held;
  const transition = queueExclusive(browser, path);
  const bytes = Uint8Array.of(7, 8, 9);
  port.postMessage(runMessage(1, token, bytes), [bytes.buffer]);
  const refused = await next();
  assert.equal(refused.type, 'failed');
  assert.equal(refused.error.code, 'EBUSY');
  assert.deepEqual(refused.bytes, Uint8Array.of(7, 8, 9));
  assert.ok(await isPending(transition));
  holder.release();
  await transition;
});

test('a stale token is refused by the executor and the owner', async (t) => {
  const browser = setup(t);
  const path = `stale-${crypto.randomUUID()}`;
  const owner = browser.context('tab');
  const files = await openOwner(t, owner, path);
  await files.binary.write(FOLDER, 'body', 0, Uint8Array.of(0));
  const { port, next } = await rawExecutor(t, browser, path);
  const { id, generation } = files.owner;
  const stale = { owner: id, generation: generation - 1 };
  port.postMessage(runMessage(1, stale, Uint8Array.of(1, 2, 3)));
  const refused = await next();
  assert.equal(refused.type, 'failed');
  assert.equal(refused.error.code, 'ESTALE');
  const current = { owner: id, generation };
  port.postMessage(runMessage(2, current, Uint8Array.of(4, 5, 6)));
  assert.equal((await next()).type, 'done');
  assert.deepEqual(
    await files.binary.read(FOLDER, 'body', 0, 3),
    Uint8Array.of(4, 5, 6),
  );

  // An owner whose lease expired while it was frozen is replaced; its next
  // boundary reads the lease under the root lock and is fenced
  const name = leaseDbName(path);
  const lease = browser.indexedDB.peek(name, 'lease', 'lease');
  const expired = { ...lease, expires: Date.now() - 1 };
  browser.indexedDB.poke(name, 'lease', 'lease', expired);
  const replacement = await openOwner(t, browser.context('tab'), path);
  assert.equal(replacement.owner.generation, generation + 1);
  await assert.rejects(files.write('state', 'late', 'x'), { code: 'ESTALE' });
  assert.equal(files.owner.signal.reason.code, 'ESTALE');
  await assert.rejects(files.read('state', 'late'), { code: 'ESTALE' });
  assert.equal(await replacement.read('state', 'late'), undefined);
});

test('a contender aborts its claim when the lease was renewed', async (t) => {
  const browser = setup(t);
  const path = `renew-${crypto.randomUUID()}`;
  const now = Date.now;
  let offsetMs = 0;
  Date.now = () => now() + offsetMs;
  t.after(() => {
    Date.now = now;
  });
  const first = await openOwner(t, browser.context('tab'), path);
  const contender = browser.context('tab');
  let second = null;
  await first.protect(async () => {
    offsetMs = LEASE_EXPIRE + 10_000;
    second = openOwnerFiles(path, {}, contender.platform);
    const isQueued = () =>
      browser.locks.query().pending.some((lock) => {
        const isContender = lock.clientId === contender.clientId;
        return isContender && lock.name === rootLock(path);
      });
    await until(isQueued);
    await first.write('state', 'renewed', '1');
  });
  assert.ok(await isPending(second));
  const name = leaseDbName(path);
  const lease = browser.indexedDB.peek(name, 'lease', 'lease');
  assert.equal(lease.owner, first.owner.id);
  assert.equal(lease.generation, 1);
  assert.ok(lease.expires > Date.now());
  await first.close();
  const files = await second;
  t.after(() => files.close());
  assert.equal(files.owner.generation, 2);
});

test('a boundary waits for a delegated write after abort', async (t) => {
  const browser = setup(t);
  const path = `abort-${crypto.randomUUID()}`;
  const owner = browser.context('tab');
  const files = await openOwner(t, owner, path);
  const executor = startExecutor(browser);
  t.after(() => executor.server.close());
  await connectExecutor(executor, files, path);
  const blocked = blockSyncWrites();
  t.after(() => blocked.restore());
  const control = new AbortController();
  const { signal } = control;
  const bytes = Uint8Array.of(1, 2, 3, 4);
  const aborted = new Promise((resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason));
  });
  aborted.catch(() => {});
  const task = async () => {
    const writing = files.binary.write(FOLDER, 'body', 0, bytes, { signal });
    await until(() => blocked.started > 0);
    control.abort();
    await Promise.race([writing, aborted]);
  };
  const protecting = files.protect(task, { signal });
  await until(() => signal.aborted);
  assert.ok(await isPending(protecting));
  assert.ok(isHeldBy(browser, path, owner.clientId, 'shared'));
  assert.ok(isHeldBy(browser, path, executor.clientId, 'shared'));
  const transition = queueExclusive(browser, path);
  assert.ok(await isPending(transition));
  blocked.release();
  await assert.rejects(protecting, { name: 'AbortError' });
  assert.equal(blocked.done, 1);
  await transition;
  const read = await files.binary.read(FOLDER, 'body', 0, 4);
  assert.deepEqual(read, bytes);
});

test('executor death re-dispatches to the owner', async (t) => {
  const browser = setup(t);
  const path = `death-${crypto.randomUUID()}`;
  const files = await openOwner(t, browser.context('tab'), path);
  const executor = startExecutor(browser);
  const ownership = await connectExecutor(executor, files, path);
  const blocked = blockSyncWrites();
  t.after(() => blocked.restore());
  const bytes = new Uint8Array(100).map((_, i) => i);
  const writing = files.binary.write(FOLDER, 'body', 10, bytes);
  await until(() => blocked.started > 0);
  executor.kill();
  await writing;
  assert.equal(ownership.hasExecutors(), false);
  assert.equal(blocked.done, 0);
  assert.deepEqual(await files.binary.read(FOLDER, 'body', 10, 100), bytes);
});

test('a lost executor returns a copied view to the owner', async (t) => {
  const browser = setup(t);
  const path = `lost-view-${crypto.randomUUID()}`;
  const files = await openOwner(t, browser.context('tab'), path);
  const executor = startExecutor(browser);
  await connectExecutor(executor, files, path);
  const blocked = blockSyncWrites();
  t.after(() => blocked.restore());
  const whole = new Uint8Array(16).map((_, i) => i);
  const view = whole.subarray(4, 12);
  const writing = files.binary.write(FOLDER, 'view', 0, view);
  const sent = files.binary.write(FOLDER, 'sent', 0, whole.slice(), {
    transfer: true,
  });
  await until(() => blocked.started === 2);
  executor.kill();
  await writing;
  await assert.rejects(sent, { code: 'EUNAVAILABLE' });
  assert.deepEqual(view, whole.subarray(4, 12));
  assert.deepEqual(await files.binary.read(FOLDER, 'view', 0, 8), view);
  assert.equal(blocked.done, 0);
});

test('the P2b shape completes through the owner path', async (t) => {
  const browser = setup(t);
  const path = `p2b-${crypto.randomUUID()}`;
  const owner = browser.context('tab');
  const files = await openOwner(t, owner, path);
  const executor = startExecutor(browser);
  t.after(() => executor.server.close());
  const ownership = await connectExecutor(executor, files, path);
  const syncWrites = countSyncWrites();
  t.after(() => syncWrites.restore());
  const bytes = Uint8Array.of(5, 6, 7);
  let transition = null;
  await files.protect(async () => {
    transition = queueExclusive(browser, path);
    await sleep(5);
    await files.binary.write(FOLDER, 'body', 0, bytes);
  });
  await transition;
  assert.equal(syncWrites.count, 0);
  assert.equal(ownership.hasExecutors(), true);
  assert.deepEqual(await files.binary.read(FOLDER, 'body', 0, 3), bytes);
  await files.binary.write(FOLDER, 'body', 0, Uint8Array.of(1));
  assert.equal(syncWrites.count, 1);
});

test('takeover waits for a dead owner executor write', async (t) => {
  const browser = setup(t);
  const path = `takeover-${crypto.randomUUID()}`;
  const owner = browser.context('tab');
  const files = await openOwner(t, owner, path);
  const executor = startExecutor(browser);
  t.after(() => executor.server.close());
  await connectExecutor(executor, files, path);
  const blocked = blockSyncWrites();
  t.after(() => blocked.restore());
  const bytes = Uint8Array.of(9, 9, 9);
  const writing = files.binary.write(FOLDER, 'body', 0, bytes);
  await until(() => blocked.started > 0);
  owner.kill();
  const contender = browser.context('tab');
  const next = openOwnerFiles(path, {}, contender.platform);
  assert.ok(await isPending(next));
  assert.ok(isHeldBy(browser, path, executor.clientId, 'shared'));
  blocked.release();
  await writing;
  const second = await next;
  t.after(() => second.close());
  assert.equal(second.owner.generation, files.owner.generation + 1);
  await until(() => files.owner.signal.aborted);
  assert.equal(files.owner.signal.reason.code, 'ESTALE');
  const late = files.binary.write(FOLDER, 'body', 0, Uint8Array.of(1));
  await assert.rejects(late, { code: 'ESTALE' });
  assert.deepEqual(await second.binary.read(FOLDER, 'body', 0, 3), bytes);
});

test('owner messaging, cancellation and attached executors', async (t) => {
  const browser = setup(t);
  const path = `messages-${crypto.randomUUID()}`;
  const worker = browser.context('service-worker');
  const reasons = [];
  const dispatch = async (owner, command, input, { signal }) => {
    if (command === 'echo') return input;
    if (command === 'write') {
      await owner.files.binary.write(FOLDER, 'body', 0, input);
      return owner.files.binary.read(FOLDER, 'body', 0, input.byteLength);
    }
    await new Promise((resolve) => {
      signal.addEventListener('abort', resolve, { once: true });
    });
    reasons.push(signal.reason.code);
    return null;
  };
  const openStorage = async ({ files, generation }) => {
    assert.equal(generation, 1);
    return { files, close: async () => {} };
  };
  const handlers = { openOwner: openStorage, dispatch };
  const options = { target: 'service-worker' };
  const installed = installOwner(path, handlers, options, worker.platform);
  t.after(() => installed.close());
  const listeners = new EventTarget();
  const container = {
    controller: {
      postMessage: (data, ports) => worker.post(data, ports),
    },
    addEventListener: listeners.addEventListener.bind(listeners),
    removeEventListener: listeners.removeEventListener.bind(listeners),
  };
  globalThis.navigator.serviceWorker = container;
  const client = await connectStorageOwner(path);
  t.after(() => client.close());
  assert.deepEqual(await client.request('echo', { a: 1 }), { a: 1 });
  const control = new AbortController();
  const waiting = client.request('wait', null, { signal: control.signal });
  await sleep(10);
  control.abort();
  await assert.rejects(waiting, { name: 'AbortError' });
  await until(() => reasons.length === 1);
  assert.deepEqual(reasons, ['ECANCELED']);

  const executor = startExecutor(browser);
  t.after(() => executor.server.close());
  const syncWrites = countSyncWrites();
  t.after(() => syncWrites.restore());
  const page = { postMessage: (data, ports) => executor.post(data, ports) };
  const tab = browser.context('tab');
  const platform = { ...tab.platform, serviceWorker: container };
  const attached = attachIo(path, page, null, platform);
  t.after(() => attached.detach());
  await sleep(30);
  const bytes = Uint8Array.of(3, 1, 4);
  assert.deepEqual(await client.request('write', bytes), bytes);
  assert.equal(syncWrites.count, 1);
  await installed.close();
  assert.equal(installed.signal.reason.code, 'ECLOSED');
  await sleep(10);
  await assert.rejects(client.request('echo', 1), { code: 'ESTALE' });
});

test('a tab owner serves clients over the owner channel', async (t) => {
  const browser = setup(t);
  const path = `tab-${crypto.randomUUID()}`;
  const tab = browser.context('tab');
  const dispatch = async (owner, command, input) => ({ command, input });
  const openStorage = async ({ files }) => ({ files, close: async () => {} });
  const handlers = { openOwner: openStorage, dispatch };
  const installed = installOwner(
    path,
    handlers,
    { target: 'tab' },
    tab.platform,
  );
  t.after(() => installed.close());
  await installed.ready();
  const backup = browser.context('tab');
  const second = installOwner(
    path,
    handlers,
    { target: 'tab' },
    backup.platform,
  );
  t.after(() => second.close());
  const client = await connectStorageOwner(path, { target: 'tab' });
  t.after(() => client.close());
  const result = await client.request('ping', 1);
  assert.deepEqual(result, { command: 'ping', input: 1 });
  assert.ok(await isPending(second.ready()));
  await installed.close();
  await second.ready();
  await sleep(10);
  await assert.rejects(client.request('ping', 2), { code: 'ESTALE' });
  const next = await connectStorageOwner(path, { target: 'tab' });
  t.after(() => next.close());
  assert.deepEqual(await next.request('ping', 3), {
    command: 'ping',
    input: 3,
  });
});

test('a tab owner answers until it closes', async (t) => {
  setup(t);
  const name = `notes-${crypto.randomUUID()}`;
  let closed = 0;
  const owner = installStorageOwner(
    name,
    ({ files }) => ({ files, close: () => void closed++ }),
    (storage, command, input) => ({ command, input }),
    { target: 'tab' },
  );
  t.after(() => owner.close());
  await owner.ready();
  const client = await connectStorageOwner(name, { target: 'tab' });
  t.after(() => client.close());
  const reply = await client.request('echo', [1]);
  assert.deepEqual(reply, { command: 'echo', input: [1] });
  await owner.close();
  assert.equal(closed, 1);
  await sleep(10);
  await assert.rejects(client.request('echo', 2), { code: 'ESTALE' });
});

test('the renewal timer stops on close and on replacement', async (t) => {
  const browser = setup(t);
  const { setInterval: start, clearInterval: clear } = globalThis;
  const timers = new Set();
  globalThis.setInterval = (...args) => {
    const timer = start(...args);
    timers.add(timer);
    return timer;
  };
  globalThis.clearInterval = (timer) => {
    timers.delete(timer);
    clear(timer);
  };
  t.after(() => {
    globalThis.setInterval = start;
    globalThis.clearInterval = clear;
  });
  const path = `timer-${crypto.randomUUID()}`;
  const first = await openOwnerFiles(path, {}, browser.context('tab').platform);
  assert.equal(timers.size, 1);
  await first.close();
  assert.equal(timers.size, 0);

  const owner = await openOwnerFiles(path, {}, browser.context('tab').platform);
  t.after(() => owner.close());
  const name = leaseDbName(path);
  const lease = browser.indexedDB.peek(name, 'lease', 'lease');
  const expired = { ...lease, expires: Date.now() - 1 };
  browser.indexedDB.poke(name, 'lease', 'lease', expired);
  const next = await openOwner(t, browser.context('tab'), path);
  await until(() => owner.owner.signal.aborted);
  assert.equal(owner.owner.signal.reason.code, 'ESTALE');
  assert.equal(timers.size, 1);
  await next.close();
  assert.equal(timers.size, 0);
});

test('browser roots open without a signal', async (t) => {
  const browser = setup(t);
  const locks = browser.context('tab').platform.locks;
  const options = { mode: 'exclusive', signal: null };
  await assert.rejects(
    locks.request('x', options, () => {}),
    TypeError,
  );
  const { openFiles } = require('../lib/fsi-browser.js');
  const path = `no-signal-${crypto.randomUUID()}`;
  const files = await openFiles(path);
  t.after(() => files.close());
  assert.equal(files.owner.generation, 1);
  const second = openFiles(path);
  assert.ok(await isPending(second));
  await files.close();
  const next = await second;
  t.after(() => next.close());
  assert.equal(next.owner.generation, 2);
});

test('a detached executor refuses new writes to the owner path', async (t) => {
  const browser = setup(t);
  const path = `detach-${crypto.randomUUID()}`;
  const files = await openOwner(t, browser.context('tab'), path);
  const executor = startExecutor(browser);
  t.after(() => executor.server.close());
  const ownership = await connectExecutor(executor, files, path);
  const blocked = blockSyncWrites();
  t.after(() => blocked.restore());
  const first = Uint8Array.of(1, 2, 3);
  const held = files.binary.write(FOLDER, 'held', 0, first);
  await until(() => blocked.started > 0);
  executor.post({ protocol: IO_PROTOCOL, type: 'detach', path });
  await sleep(5);
  const second = Uint8Array.of(4, 5, 6);
  await files.binary.write(FOLDER, 'next', 0, second);
  assert.equal(blocked.started, 1);
  blocked.release();
  await held;
  await until(() => !ownership.hasExecutors());
  assert.deepEqual(await files.binary.read(FOLDER, 'held', 0, 3), first);
  assert.deepEqual(await files.binary.read(FOLDER, 'next', 0, 3), second);
});

test('one worker attached twice keeps every write', async (t) => {
  const browser = setup(t);
  const path = `twice-${crypto.randomUUID()}`;
  const files = await openOwner(t, browser.context('tab'), path);
  const executor = startExecutor(browser);
  t.after(() => executor.server.close());
  await connectExecutor(executor, files, path);
  const blocked = blockSyncWrites();
  t.after(() => blocked.restore());
  const first = Uint8Array.of(1, 1, 1);
  const held = files.binary.write(FOLDER, 'first', 0, first);
  await until(() => blocked.started > 0);
  const ownership = await connectExecutor(executor, files, path);
  const writes = [];
  for (let i = 0; i < 6; i++) {
    writes.push(files.binary.write(FOLDER, `w${i}`, 0, Uint8Array.of(i)));
  }
  blocked.release();
  await Promise.all([held].concat(writes));
  assert.deepEqual(await files.binary.read(FOLDER, 'first', 0, 3), first);
  for (let i = 0; i < 6; i++) {
    const read = await files.binary.read(FOLDER, `w${i}`, 0, 1);
    assert.deepEqual(read, Uint8Array.of(i));
  }
  assert.equal(ownership.hasExecutors(), true);
});

test('an executor whose lease store failed falls back', async (t) => {
  const browser = setup(t);
  const path = `broken-${crypto.randomUUID()}`;
  const files = await openOwner(t, browser.context('tab'), path);
  const context = browser.context('');
  const open = () => {
    const request = { error: new Error('IndexedDB unavailable') };
    setTimeout(() => request.onerror());
    return request;
  };
  context.platform.indexedDB = { open };
  const executor = { ...context, server: serveIo(context.platform) };
  t.after(() => executor.server.close());
  await connectExecutor(executor, files, path);
  const syncWrites = countSyncWrites();
  t.after(() => syncWrites.restore());
  const bytes = Uint8Array.of(8, 6, 7);
  await files.binary.write(FOLDER, 'body', 0, bytes);
  await files.binary.write(FOLDER, 'body', 3, bytes);
  assert.equal(syncWrites.count, 0);
  const read = await files.binary.read(FOLDER, 'body', 0, 6);
  assert.deepEqual(read, Uint8Array.of(8, 6, 7, 8, 6, 7));
});

test('an executor that keeps failing leaves the pool', async (t) => {
  const browser = setup(t);
  const path = `failing-${crypto.randomUUID()}`;
  const files = await openOwner(t, browser.context('tab'), path);
  const executor = startExecutor(browser);
  t.after(() => executor.server.close());
  const ownership = await connectExecutor(executor, files, path);
  const { prototype } = MockSyncFileHandle;
  const original = prototype.createSyncAccessHandle;
  prototype.createSyncAccessHandle = async () => {
    throw new Error('Sync access is unavailable');
  };
  t.after(() => {
    prototype.createSyncAccessHandle = original;
  });
  const bytes = Uint8Array.of(8, 6, 7);
  for (let i = 0; i < EXECUTOR_FAILURES; i++) {
    assert.equal(ownership.hasExecutors(), true);
    await files.binary.write(FOLDER, 'body', i * 3, bytes);
  }
  assert.equal(ownership.hasExecutors(), false);
  const read = await files.binary.read(FOLDER, 'body', 0, 9);
  assert.deepEqual(read, Uint8Array.of(8, 6, 7, 8, 6, 7, 8, 6, 7));
  prototype.createSyncAccessHandle = original;
  await connectExecutor(executor, files, path);
  const syncWrites = countSyncWrites();
  t.after(() => syncWrites.restore());
  await files.binary.write(FOLDER, 'body', 9, bytes);
  assert.equal(syncWrites.count, 1);
  assert.equal(ownership.hasExecutors(), true);
});

test('refusals during a queued transition keep the executor', async (t) => {
  const browser = setup(t);
  const path = `busy-${crypto.randomUUID()}`;
  const files = await openOwner(t, browser.context('tab'), path);
  const executor = startExecutor(browser);
  t.after(() => executor.server.close());
  const ownership = await connectExecutor(executor, files, path);
  const syncWrites = countSyncWrites();
  t.after(() => syncWrites.restore());
  const bytes = Uint8Array.of(8, 6, 7);
  let transition = null;
  await files.protect(async () => {
    transition = queueExclusive(browser, path);
    await sleep(5);
    for (let i = 0; i <= EXECUTOR_FAILURES; i++) {
      await files.binary.write(FOLDER, 'body', i * 3, bytes);
    }
  });
  await transition;
  assert.equal(syncWrites.count, 0);
  assert.equal(ownership.hasExecutors(), true);
  await files.binary.write(FOLDER, 'body', 0, bytes);
  assert.equal(syncWrites.count, 1);
});

test('boundaries leave no listeners on a long-lived signal', async (t) => {
  const browser = setup(t);
  const path = `listeners-${crypto.randomUUID()}`;
  const files = await openOwner(t, browser.context('tab'), path);
  const control = new AbortController();
  const { signal } = control;
  for (let i = 0; i < 70; i++) {
    await files.write('state', `${i}`, '1', { signal });
    await files.protect(async () => {}, { signal });
  }
  assert.equal(getEventListeners(signal, 'abort').length, 0);
});

test('a failing app close on replacement is not unhandled', async (t) => {
  const browser = setup(t);
  const unhandled = [];
  const record = (reason) => unhandled.push(reason);
  process.on('unhandledRejection', record);
  t.after(() => process.off('unhandledRejection', record));
  const path = `close-fails-${crypto.randomUUID()}`;
  const worker = browser.context('service-worker');
  const failure = new Error('Application close failed');
  const openStorage = async ({ files }) => ({
    files,
    close: async () => {
      throw failure;
    },
  });
  const handlers = { openOwner: openStorage, dispatch: async () => null };
  const options = { target: 'service-worker' };
  const installed = installOwner(path, handlers, options, worker.platform);
  await installed.ready();
  const name = leaseDbName(path);
  const lease = browser.indexedDB.peek(name, 'lease', 'lease');
  const expired = { ...lease, expires: Date.now() - 1 };
  browser.indexedDB.poke(name, 'lease', 'lease', expired);
  await openOwner(t, browser.context('tab'), path);
  await until(() => installed.signal.aborted);
  assert.equal(installed.signal.reason.code, 'ESTALE');
  await assert.rejects(installed.close(), (error) => error === failure);
  await sleep(20);
  assert.deepEqual(unhandled, []);
});

test('a contender waits once for a far expiry', async (t) => {
  const browser = setup(t);
  const path = `far-${crypto.randomUUID()}`;
  const first = await openOwner(t, browser.context('tab'), path);
  const name = leaseDbName(path);
  const lease = browser.indexedDB.peek(name, 'lease', 'lease');
  const far = { ...lease, expires: Date.now() + 2 ** 33 };
  browser.indexedDB.poke(name, 'lease', 'lease', far);
  const holder = `:owner:${first.owner.id}`;
  const waits = () =>
    browser.locks.requests.filter(({ name }) => name.endsWith(holder)).length;
  const before = waits();
  const control = new AbortController();
  t.after(() => control.abort());
  const options = { signal: control.signal };
  const { platform } = browser.context('tab');
  const contending = openOwnerFiles(path, options, platform);
  contending.catch(() => {});
  await sleep(60);
  assert.equal(waits() - before, 1);
  control.abort();
  await assert.rejects(contending, { name: 'AbortError' });
});

test('an executor ESTALE does not demote a valid owner', async (t) => {
  const browser = setup(t);
  const path = `report-${crypto.randomUUID()}`;
  const files = await openOwner(t, browser.context('tab'), path);
  const context = browser.context('');
  context.platform.indexedDB = new MockIndexedDB();
  const executor = { ...context, server: serveIo(context.platform) };
  t.after(() => executor.server.close());
  await connectExecutor(executor, files, path);
  const bytes = Uint8Array.of(2, 7, 1);
  await files.binary.write(FOLDER, 'body', 0, bytes);
  assert.equal(files.owner.signal.aborted, false);
  assert.deepEqual(await files.binary.read(FOLDER, 'body', 0, 3), bytes);
});

test('a malformed lease record is ECORRUPT', async (t) => {
  const browser = setup(t);
  const path = `malformed-${crypto.randomUUID()}`;
  const first = await openOwner(t, browser.context('tab'), path);
  await first.close();
  const name = leaseDbName(path);
  for (const value of [null, 7, 'lease']) {
    browser.indexedDB.poke(name, 'lease', 'lease', value);
    const opening = openOwnerFiles(path, {}, browser.context('tab').platform);
    await assert.rejects(opening, { code: 'ECORRUPT' });
  }
});

test('invalidate and restore after close fail with ECLOSED', async (t) => {
  const browser = setup(t);
  const path = `closed-tags-${crypto.randomUUID()}`;
  const files = await openOwner(t, browser.context('tab'), path);
  await files.owner.invalidate('binaries/secret');
  files.owner.restore('binaries/secret');
  await files.close();
  const closed = { code: 'ECLOSED' };
  await assert.rejects(files.owner.invalidate('binaries/secret'), closed);
  assert.throws(() => files.owner.restore('binaries/secret'), closed);
});

test('an executor refuses a token without an owner', async (t) => {
  const browser = setup(t);
  const path = `ownerless-${crypto.randomUUID()}`;
  const files = await openOwnerFiles(path, {}, browser.context('tab').platform);
  await files.binary.write(FOLDER, 'body', 0, Uint8Array.of(0, 0, 0));
  const { generation } = files.owner;
  await files.close();
  const { port, next } = await rawExecutor(t, browser, path);
  const token = { owner: null, generation };
  port.postMessage(runMessage(1, token, Uint8Array.of(1, 2, 3)));
  const refused = await next();
  assert.equal(refused.type, 'failed');
  assert.equal(refused.error.code, 'ESTALE');
});

test('ports that reach a closing owner are closed', async (t) => {
  const browser = setup(t);
  const path = `closing-${crypto.randomUUID()}`;
  const worker = browser.context('service-worker');
  const openStorage = async ({ files }) => ({ files, close: async () => {} });
  const handlers = { openOwner: openStorage, dispatch: async () => null };
  const options = { target: 'service-worker' };
  const installed = installOwner(path, handlers, options, worker.platform);
  await installed.ready();
  const attach = new MessageChannel();
  const attachClosed = new Promise((resolve) => {
    attach.port2.once('close', resolve);
  });
  const hello = new MessageChannel();
  const reply = new Promise((resolve) => {
    hello.port2.onmessage = ({ data }) => resolve(data);
  });
  const closing = installed.close();
  const envelope = (fields) => ({
    protocol: 'globalstorage.owner:2',
    name: path,
    ...fields,
  });
  worker.post(envelope({ type: 'attach' }), [attach.port1]);
  worker.post(envelope({ type: 'hello', id: 'h1' }), [hello.port1]);
  await attachClosed;
  const answer = await reply;
  assert.equal(answer.error.code, 'ECLOSED');
  hello.port2.close();
  await closing;
});

test('an empty write completes while a transition is queued', async (t) => {
  const browser = setup(t);
  const path = `empty-${crypto.randomUUID()}`;
  const files = await openOwner(t, browser.context('tab'), path);
  const executor = startExecutor(browser);
  t.after(() => executor.server.close());
  await connectExecutor(executor, files, path);
  let transition = null;
  await files.protect(async () => {
    transition = queueExclusive(browser, path);
    await sleep(5);
    await files.binary.write(FOLDER, 'empty', 0, new Uint8Array(0));
  });
  await transition;
  assert.equal(await files.binary.size(FOLDER, 'empty'), 0);
});

test('close from a synchronous abort listener runs once', async (t) => {
  const browser = setup(t);
  const path = `reenter-${crypto.randomUUID()}`;
  const worker = browser.context('service-worker');
  let closed = 0;
  const openStorage = async ({ files }) => ({
    files,
    close: async () => {
      closed++;
    },
  });
  const handlers = { openOwner: openStorage, dispatch: async () => null };
  const options = { target: 'service-worker' };
  const first = installOwner(path, handlers, options, worker.platform);
  await first.ready();
  first.signal.addEventListener('abort', () => {
    first.close();
  });
  await first.close();
  assert.equal(closed, 1);

  const second = installOwner(path, handlers, options, worker.platform);
  await second.ready();
  second.signal.addEventListener('abort', () => {
    second.close();
  });
  const name = leaseDbName(path);
  const lease = browser.indexedDB.peek(name, 'lease', 'lease');
  const expired = { ...lease, expires: Date.now() - 1 };
  browser.indexedDB.poke(name, 'lease', 'lease', expired);
  await openOwner(t, browser.context('tab'), path);
  await until(() => second.signal.aborted);
  await second.close();
  assert.equal(closed, 2);

  const files = await openOwnerFiles(`${path}-files`, {}, worker.platform);
  const ownership = ownershipOf(files.owner);
  const finish = ownership.finish.bind(ownership);
  let finished = 0;
  ownership.finish = (reason) => {
    finished++;
    return finish(reason);
  };
  files.owner.signal.addEventListener('abort', () => {
    ownership.close();
  });
  await files.close();
  assert.equal(finished, 1);
});

// Deleting a database asks each open connection to close with versionchange
// and completes once all have closed; an open waits for a pending delete.
// A deleted lease store opens again empty, as browsers do
const deletableIndexedDB = (indexedDB) => {
  const connections = new Map();
  const deletes = new Map();
  const openOf = (name) => {
    let open = connections.get(name);
    if (!open) {
      open = new Set();
      connections.set(name, open);
    }
    return open;
  };
  const settle = (name) => {
    const deleting = deletes.get(name);
    if (!deleting || openOf(name).size > 0) return;
    deletes.delete(name);
    indexedDB.poke(name, 'lease', 'lease', undefined);
    deleting.resolve();
  };
  const connect = (name, version, outer) => {
    const inner = indexedDB.open(name, version);
    inner.onupgradeneeded = () => {
      outer.result = inner.result;
      outer.onupgradeneeded?.();
    };
    inner.onerror = () => {
      outer.error = inner.error;
      outer.onerror?.();
    };
    inner.onsuccess = () => {
      const db = inner.result;
      const close = db.close.bind(db);
      db.close = () => {
        close();
        openOf(name).delete(db);
        settle(name);
      };
      openOf(name).add(db);
      outer.result = db;
      outer.onsuccess?.();
    };
  };
  const open = (name, version) => {
    const outer = { result: null, error: null };
    const pending = deletes.get(name)?.promise ?? Promise.resolve();
    pending.then(() => connect(name, version, outer));
    return outer;
  };
  const deleteDatabase = (name) => {
    const deleting = deletes.get(name) ?? Promise.withResolvers();
    deletes.set(name, deleting);
    for (const db of Array.from(openOf(name))) db.onversionchange?.();
    settle(name);
    return deleting.promise;
  };
  // Closes every connection without an event, as a store lost under its
  // owner would leave it
  const drop = (name) => {
    for (const db of Array.from(openOf(name))) db.close();
  };
  return { open, deleteDatabase, drop };
};

const contextWith = (browser, kind, indexedDB) => {
  const context = browser.context(kind);
  context.platform.indexedDB = indexedDB;
  return context;
};

test('clearing site data closes every lease store connection', async (t) => {
  const browser = setup(t);
  const path = `clear-${crypto.randomUUID()}`;
  const indexedDB = deletableIndexedDB(browser.indexedDB);
  const owner = contextWith(browser, 'tab', indexedDB);
  const files = await openOwner(t, owner, path);
  const context = contextWith(browser, '', indexedDB);
  const executor = { ...context, server: serveIo(context.platform) };
  t.after(() => executor.server.close());
  await connectExecutor(executor, files, path);
  const syncWrites = countSyncWrites();
  t.after(() => syncWrites.restore());
  await files.binary.write(FOLDER, 'body', 0, Uint8Array.of(1, 2, 3));
  assert.equal(syncWrites.count, 1);
  await within(indexedDB.deleteDatabase(leaseDbName(path)));
  assert.equal(files.owner.signal.reason?.code, 'ESTALE');
  assert.equal(await files.owner.isCurrent(), false);
  const late = files.binary.write(FOLDER, 'body', 0, Uint8Array.of(9));
  await assert.rejects(late, { code: 'ESTALE' });
  const next = await openOwner(t, contextWith(browser, 'tab', indexedDB), path);
  assert.equal(next.owner.generation, 1);
  await connectExecutor(executor, next, path);
  const bytes = Uint8Array.of(4, 5, 6);
  await next.binary.write(FOLDER, 'body', 0, bytes);
  assert.equal(syncWrites.count, 2);
  assert.deepEqual(await next.binary.read(FOLDER, 'body', 0, 3), bytes);
});

test('an owner whose lease store closed fails closed', async (t) => {
  const browser = setup(t);
  const path = `dropped-${crypto.randomUUID()}`;
  const indexedDB = deletableIndexedDB(browser.indexedDB);
  const files = await openOwner(
    t,
    contextWith(browser, 'tab', indexedDB),
    path,
  );
  await files.write('state', 'a.json', '{}');
  indexedDB.drop(leaseDbName(path));
  const writing = files.write('state', 'b.json', '{}');
  await assert.rejects(writing, { code: 'ESTALE' });
  assert.equal(files.owner.signal.reason?.code, 'ESTALE');

  const other = `closed-${crypto.randomUUID()}`;
  const second = await openOwner(
    t,
    contextWith(browser, 'tab', indexedDB),
    other,
  );
  ownershipOf(second.owner).db.onclose();
  assert.equal(second.owner.signal.reason?.code, 'ESTALE');
  await assert.rejects(second.write('state', 'c.json', '{}'), {
    code: 'ESTALE',
  });
});

// A page with its own lock client and window events: its controller passes
// the owner end of each port it attaches straight to the owner
const attachPage = (browser, path, executor, ownership) => {
  const page = browser.context('tab');
  const container = new EventTarget();
  container.controller = {
    postMessage: (data, ports) => ownership.attach(ports[0]),
  };
  const document = new EventTarget();
  const platform = { ...page.platform, serviceWorker: container, document };
  const worker = { postMessage: (data, ports) => executor.post(data, ports) };
  const attached = attachIo(path, worker, null, platform);
  const dispatch = (type, persisted) => {
    const event = Object.assign(new Event(type), { persisted });
    page.target.dispatchEvent(event);
  };
  const lifecycle = (type) => document.dispatchEvent(new Event(type));
  return { ...page, container, attached, dispatch, lifecycle };
};

const ioLocks = (browser) => {
  const { held, pending } = browser.locks.query();
  const isIo = ({ name }) =>
    name.startsWith('globalstorage:io:') ||
    name.startsWith('globalstorage:page:');
  return { held: held.filter(isIo), pending: pending.filter(isIo) };
};

test('a page hidden into the cache hands its tasks back', async (t) => {
  const browser = setup(t);
  const path = `hidden-${crypto.randomUUID()}`;
  const files = await openOwner(t, browser.context('tab'), path);
  const ownership = ownershipOf(files.owner);
  const executor = startExecutor(browser);
  t.after(() => executor.server.close());
  const page = attachPage(browser, path, executor, ownership);
  t.after(() => page.attached.detach());
  await until(() => ownership.hasExecutors());
  const blocked = blockSyncWrites();
  t.after(() => blocked.restore());
  const first = Uint8Array.of(1, 2, 3);
  const writing = files.binary.write(FOLDER, 'body', 0, first);
  await until(() => blocked.started > 0);
  page.dispatch('pagehide', true);
  // A write that never returns must not keep the root busy after the test
  await within(writing).catch((error) => {
    blocked.release();
    throw error;
  });
  assert.equal(ownership.hasExecutors(), false);
  assert.deepEqual(await files.binary.read(FOLDER, 'body', 0, 3), first);
  const newer = Uint8Array.of(7, 8, 9);
  await files.binary.write(FOLDER, 'body', 0, newer);
  blocked.release();
  await until(() => ioLocks(browser).held.length === 0);
  assert.equal(blocked.done, 1);
  assert.deepEqual(await files.binary.read(FOLDER, 'body', 0, 3), newer);
  blocked.restore();
  page.dispatch('pageshow', true);
  await until(() => ownership.hasExecutors());
  const syncWrites = countSyncWrites();
  t.after(() => syncWrites.restore());
  const shown = Uint8Array.of(4, 5, 6);
  await files.binary.write(FOLDER, 'shown', 0, shown);
  assert.equal(syncWrites.count, 1);
  assert.deepEqual(await files.binary.read(FOLDER, 'shown', 0, 3), shown);
});

test('a hidden page that never returns leaves nothing held', async (t) => {
  const browser = setup(t);
  const path = `gone-${crypto.randomUUID()}`;
  const files = await openOwner(t, browser.context('tab'), path);
  const ownership = ownershipOf(files.owner);
  const executor = startExecutor(browser);
  t.after(() => executor.server.close());
  const page = attachPage(browser, path, executor, ownership);
  t.after(() => page.attached.detach());
  await until(() => ownership.hasExecutors());
  page.dispatch('pagehide', false);
  await sleep(10);
  assert.equal(ownership.hasExecutors(), true);
  assert.equal(ioLocks(browser).held.length, 2);
  page.lifecycle('freeze');
  await until(() => !ownership.hasExecutors());
  page.container.dispatchEvent(new Event('controllerchange'));
  await until(() => ioLocks(browser).held.length === 0);
  await sleep(10);
  assert.equal(ownership.hasExecutors(), false);
  assert.deepEqual(ioLocks(browser), { held: [], pending: [] });
  page.lifecycle('resume');
  await until(() => ownership.hasExecutors());
  page.dispatch('pagehide', true);
  page.lifecycle('freeze');
  await until(() => ioLocks(browser).held.length === 0);
  page.kill();
  executor.kill();
  assert.deepEqual(ioLocks(browser), { held: [], pending: [] });
  const bytes = Uint8Array.of(3, 3, 3);
  await files.binary.write(FOLDER, 'body', 0, bytes);
  assert.deepEqual(await files.binary.read(FOLDER, 'body', 0, 3), bytes);
});

// An executor that pauses before it opens the next part, as a worker frozen
// there would, until the test lets it go on
const pausedExecutor = (browser) => {
  const context = browser.context('');
  const gate = Promise.withResolvers();
  const pause = { isArmed: false, started: 0, release: gate.resolve };
  const wrap = (directory) => ({
    kind: 'directory',
    name: directory.name,
    getDirectoryHandle: async (name, options) =>
      wrap(await directory.getDirectoryHandle(name, options)),
    getFileHandle: async (name, options) => {
      if (pause.isArmed) {
        pause.isArmed = false;
        pause.started++;
        await gate.promise;
      }
      return directory.getFileHandle(name, options);
    },
  });
  const { storage } = context.platform;
  const getDirectory = async () => wrap(await storage.getDirectory());
  context.platform.storage = { ...storage, getDirectory };
  const executor = { ...context, server: serveIo(context.platform) };
  return { executor, pause };
};

test('a thawed worker does not bring back a removed part', async (t) => {
  const browser = setup(t);
  const path = `removed-${crypto.randomUUID()}`;
  const files = await openOwner(t, browser.context('tab'), path);
  const ownership = ownershipOf(files.owner);
  const { executor, pause } = pausedExecutor(browser);
  t.after(() => executor.server.close());
  const page = attachPage(browser, path, executor, ownership);
  t.after(() => page.attached.detach());
  await until(() => ownership.hasExecutors());
  pause.isArmed = true;
  const offset = 4 * 1024 * 1024;
  const writing = files.binary.write(FOLDER, 'body', offset, Uint8Array.of(1));
  await until(() => pause.started === 1);
  page.dispatch('pagehide', true);
  await within(writing).catch((error) => {
    pause.release();
    throw error;
  });
  await files.binary.truncate(FOLDER, 'body', 0);
  pause.release();
  await until(() => ioLocks(browser).held.length === 0);
  assert.equal(await files.binary.size(FOLDER, 'body'), 0);
});

// An executor whose check under a part's sync access handle is answered
// only when the test lets it go on, as a worker still running would be
const slowCheckExecutor = (browser) => {
  const context = browser.context('');
  const { locks } = context.platform;
  const gate = Promise.withResolvers();
  const state = { calls: 0, release: gate.resolve };
  const query = async () => {
    state.calls++;
    if (state.calls === 2) await gate.promise;
    return locks.query();
  };
  context.platform.locks = { ...locks, query };
  const executor = { ...context, server: serveIo(context.platform) };
  return { executor, state };
};

test('the owner waits for a part a hidden worker still holds', async (t) => {
  const browser = setup(t);
  const path = `held-part-${crypto.randomUUID()}`;
  const files = await openOwner(t, browser.context('tab'), path);
  const ownership = ownershipOf(files.owner);
  const { executor, state } = slowCheckExecutor(browser);
  t.after(() => executor.server.close());
  t.after(() => state.release());
  const page = attachPage(browser, path, executor, ownership);
  t.after(() => page.attached.detach());
  await until(() => ownership.hasExecutors());
  const bytes = Uint8Array.of(6, 5, 4);
  const writing = files.binary.write(FOLDER, 'body', 0, bytes);
  await until(() => state.calls === 2);
  page.dispatch('pagehide', true);
  await until(() => !ownership.hasExecutors());
  setTimeout(state.release, 30);
  await within(writing);
  assert.deepEqual(await files.binary.read(FOLDER, 'body', 0, 3), bytes);
});

test('a part locked for good fails the owner write with EBUSY', async (t) => {
  const browser = setup(t);
  const path = `locked-part-${crypto.randomUUID()}`;
  const files = await openOwner(t, browser.context('tab'), path);
  await files.binary.write(FOLDER, 'body', 0, Uint8Array.of(1));
  const { storage } = browser.context('').platform;
  let directory = await storage.getDirectory();
  const names = [ROOT_PREFIX + path, ...FOLDER.split('/'), 'body'];
  for (const name of names) {
    directory = await directory.getDirectoryHandle(name);
  }
  const part = await directory.getFileHandle('000000.bin');
  const access = await part.createSyncAccessHandle();
  t.after(() => access.close());
  const writing = files.binary.write(FOLDER, 'body', 0, Uint8Array.of(2));
  const error = await within(
    writing.catch((reason) => reason),
    3000,
  );
  assert.equal(error.code, 'EBUSY');
  assert.equal(error.cause.name, 'NoModificationAllowedError');
  assert.equal(errorFrom(errorRecord(error)).code, 'EBUSY');
  access.close();
  await files.binary.write(FOLDER, 'body', 0, Uint8Array.of(3));
  assert.deepEqual(
    await files.binary.read(FOLDER, 'body', 0, 1),
    Uint8Array.of(3),
  );
});

test('a waiting contender claims a root whose store was deleted', async (t) => {
  const browser = setup(t);
  const path = `contend-clear-${crypto.randomUUID()}`;
  const indexedDB = deletableIndexedDB(browser.indexedDB);
  const holder = contextWith(browser, 'tab', indexedDB);
  const first = await openOwnerFiles(path, {}, holder.platform);
  const contender = contextWith(browser, 'tab', indexedDB);
  const contending = openOwnerFiles(path, {}, contender.platform);
  contending.catch(() => {});
  assert.ok(await isPending(contending));
  await within(indexedDB.deleteDatabase(leaseDbName(path)));
  assert.equal(first.owner.signal.reason?.code, 'ESTALE');
  await first.close();
  const second = await within(contending);
  t.after(() => second.close());
  assert.equal(second.owner.generation, 1);
  const bytes = Uint8Array.of(5, 5, 5);
  await second.binary.write(FOLDER, 'body', 0, bytes);
  assert.deepEqual(await second.binary.read(FOLDER, 'body', 0, 3), bytes);
});

test('another holder of the page lock name does not count', async (t) => {
  const browser = setup(t);
  const path = `impostor-${crypto.randomUUID()}`;
  const files = await openOwner(t, browser.context('tab'), path);
  const ownership = ownershipOf(files.owner);
  const executor = startExecutor(browser);
  t.after(() => executor.server.close());
  const page = attachPage(browser, path, executor, ownership);
  t.after(() => page.attached.detach());
  await until(() => ownership.hasExecutors());
  const { held } = ioLocks(browser);
  const { name } = held.find((lock) =>
    lock.name.startsWith('globalstorage:page:'),
  );
  const blocked = blockSyncWrites();
  t.after(() => blocked.restore());
  const first = Uint8Array.of(1, 2, 3);
  const writing = files.binary.write(FOLDER, 'body', 0, first);
  await until(() => blocked.started > 0);
  page.dispatch('pagehide', true);
  await within(writing).catch((error) => {
    blocked.release();
    throw error;
  });
  const other = browser.context('tab');
  const impostor = Promise.withResolvers();
  t.after(() => impostor.resolve());
  other.platform.locks.request(name, {}, () => impostor.promise);
  const newer = Uint8Array.of(7, 8, 9);
  await files.binary.write(FOLDER, 'body', 0, newer);
  blocked.release();
  await until(() => blocked.done === 1);
  await until(
    () =>
      !ioLocks(browser).held.some((lock) =>
        lock.name.startsWith('globalstorage:io:'),
      ),
  );
  assert.deepEqual(await files.binary.read(FOLDER, 'body', 0, 3), newer);
});

test('a lost executor keeps a transferred view the owner copied', async (t) => {
  const browser = setup(t);
  const path = `lost-copy-${crypto.randomUUID()}`;
  const files = await openOwner(t, browser.context('tab'), path);
  const executor = startExecutor(browser);
  await connectExecutor(executor, files, path);
  const blocked = blockSyncWrites();
  t.after(() => blocked.restore());
  const whole = new Uint8Array(16).map((_, i) => i);
  const view = whole.subarray(2, 10);
  const options = { transfer: true };
  const writing = files.binary.write(FOLDER, 'view', 0, view, options);
  await until(() => blocked.started === 1);
  executor.kill();
  await writing;
  assert.deepEqual(await files.binary.read(FOLDER, 'view', 0, 8), view);
  assert.equal(blocked.done, 0);
});

test('an executor opens its lease store again after a failure', async (t) => {
  const browser = setup(t);
  const path = `reopen-${crypto.randomUUID()}`;
  const files = await openOwner(t, browser.context('tab'), path);
  const context = browser.context('');
  let failures = 1;
  const open = (name, version) => {
    if (failures === 0) return browser.indexedDB.open(name, version);
    failures--;
    const request = { error: new Error('IndexedDB unavailable') };
    setTimeout(() => request.onerror());
    return request;
  };
  context.platform.indexedDB = { open };
  const executor = { ...context, server: serveIo(context.platform) };
  t.after(() => executor.server.close());
  await connectExecutor(executor, files, path);
  const syncWrites = countSyncWrites();
  t.after(() => syncWrites.restore());
  assert.equal(failures, 0);
  await files.binary.write(FOLDER, 'first', 0, Uint8Array.of(1));
  assert.equal(syncWrites.count, 1);
  await files.binary.write(FOLDER, 'second', 0, Uint8Array.of(2));
  assert.equal(syncWrites.count, 2);
  assert.deepEqual(
    await files.binary.read(FOLDER, 'second', 0, 1),
    Uint8Array.of(2),
  );
});
