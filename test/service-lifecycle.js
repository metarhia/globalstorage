'use strict';

const test = require('node:test');
const timers = require('node:timers/promises');
const assert = require('node:assert/strict');
const { createMemoryFiles, open, Permissions, registerStorage } = require('..');
const { Emitter } = require('metautil');
const {
  Connection,
  createHost,
  until,
  ROUTES,
  BINARY_ROUTES,
} = require('./utils/metacom.js');
const { manifestKey } = require('../lib/sync-transfer.js');

const media = [{ namespace: 'media', read: true, write: true }];

const setup = async (t) => {
  const storage = await open({ memory: true });
  t.after(() => storage.close());
  return { storage, permissions: new Permissions() };
};

test('only the listed routes are registered', async (t) => {
  const { storage, permissions } = await setup(t);
  const host = createHost();
  const methods = { boundary: 'public', manifest: 'public' };
  const service = registerStorage(host, storage, { permissions, methods });
  t.after(() => service.close());
  assert.deepEqual(Object.keys(host.units.globalstorage).sort(), [
    'boundary',
    'manifest',
  ]);
  assert.equal(host.units.globalstorage.readRanges, undefined);
});

test('routes are grouped by access, one registration each', async (t) => {
  const { storage, permissions } = await setup(t);
  const host = createHost();
  const methods = {
    boundary: 'session',
    confirmed: 'session',
    manifest: 'public',
    release: 'session',
  };
  const service = registerStorage(host, storage, {
    permissions,
    methods,
    unit: 'storage',
  });
  t.after(() => service.close());
  assert.equal(host.registrations.length, 2);
  const sessions = host.registrations.find(
    (r) => r.options.access === 'session',
  );
  const publics = host.registrations.find((r) => r.options.access === 'public');
  assert.equal(sessions.unit, 'storage');
  assert.deepEqual(sessions.names.sort(), ['boundary', 'confirmed', 'release']);
  assert.deepEqual(publics.names, ['manifest']);
});

test('every route name is accepted', async (t) => {
  const { storage, permissions } = await setup(t);
  const host = createHost();
  const authorizeContract = () => true;
  const names = [...Object.keys(ROUTES), 'invokeContract', 'contractEvidence'];
  const methods = Object.fromEntries(names.map((name) => [name, 'public']));
  const service = registerStorage(host, storage, {
    permissions,
    methods,
    authorizeContract,
  });
  t.after(() => service.close());
  assert.equal(names.length, 13);
  assert.deepEqual(Object.keys(host.units.globalstorage).sort(), names.sort());
});

test('invalid route lists throw before anything is registered', async (t) => {
  const { storage, permissions } = await setup(t);
  const attempts = [
    [{}, undefined],
    [{}, {}],
    [{}, []],
    [{}, { nothing: 'public' }],
    [{}, { boundary: 'public', readRange: 'public' }],
    [{}, { boundary: '' }],
    [{}, { boundary: true }],
    [{}, { boundary: undefined }],
    [{ binaryOnly: true }, { boundary: 'public' }],
    [{}, { invokeContract: 'public' }],
    [
      { binaryOnly: true, authorizeContract: () => true },
      { contractEvidence: 'public' },
    ],
  ];
  for (const [extra, methods] of attempts) {
    const host = createHost();
    const options = { permissions, methods, ...extra };
    assert.throws(() => registerStorage(host, storage, options), TypeError);
    assert.equal(host.registrations.length, 0);
  }
  // inherited names are not routes
  const host = createHost();
  const inherited = Object.create({ manifest: 'public' });
  assert.throws(
    () => registerStorage(host, storage, { permissions, methods: inherited }),
    TypeError,
  );
});

test('a changing getter registers what was validated', async (t) => {
  const { storage, permissions } = await setup(t);
  const host = createHost();
  let reads = 0;
  const methods = {
    manifest: 'public',
    get boundary() {
      return ++reads === 1 ? 'first' : '';
    },
  };
  const service = registerStorage(host, storage, { permissions, methods });
  t.after(() => service.close());
  assert.equal(reads, 1);
  const accesses = host.registrations.map(({ options }) => options.access);
  assert.deepEqual(accesses.sort(), ['first', 'public']);
});

test('a proxy whose keys change registers what was validated', async (t) => {
  const { storage, permissions } = await setup(t);
  const host = createHost();
  const listeners = new Set();
  const { on } = storage;
  t.mock.method(storage, 'on', (name, fn) => {
    if (name === 'change') listeners.add(fn);
    return on.call(storage, name, fn);
  });
  let listed = 0;
  const handler = {
    ownKeys: () => (++listed === 1 ? ['manifest'] : ['manifest', 'boundary']),
    getOwnPropertyDescriptor: () => ({
      value: 'public',
      enumerable: true,
      configurable: true,
    }),
    get: () => 'public',
    has: () => true,
  };
  const methods = new Proxy({}, handler);
  const service = registerStorage(host, storage, { permissions, methods });
  t.after(() => service.close());
  assert.equal(listed, 1);
  assert.deepEqual(Object.keys(host.units.globalstorage), ['manifest']);
  assert.equal(listeners.size, 0);
});

// A route that a host kept after a failed registration answers 503
const assertDetached = async (permissions, units) => {
  const client = new Emitter();
  const context = { client, signal: new AbortController().signal };
  const token = permissions.grant(media);
  for (const handlers of Object.values(units)) {
    for (const handler of Object.values(handlers)) {
      const result = await handler({ token }, context).catch((error) => error);
      assert.ok(result instanceof Error);
      assert.equal(result.code, 503);
    }
  }
};

test('a host that returns no remover is a TypeError', async (t) => {
  const { storage, permissions } = await setup(t);
  const host = createHost();
  const register = host.register.bind(host);
  host.register = (unit, methods, options) => {
    const remove = register(unit, methods, options);
    return options.access === 'session' ? undefined : remove;
  };
  const methods = { boundary: 'public', manifest: 'session' };
  assert.throws(
    () => registerStorage(host, storage, { permissions, methods }),
    TypeError,
  );
  // the group registered first is removed again
  assert.equal(host.removals, 1);
  assert.equal(host.units.globalstorage?.boundary, undefined);
  // the group the host kept answers 503: nothing can close it
  assert.deepEqual(Object.keys(host.units.globalstorage), ['manifest']);
  await assertDetached(permissions, host.units);
});

test('a host that throws after installing leaves no live route', async (t) => {
  const { storage, permissions } = await setup(t);
  const host = createHost();
  const register = host.register.bind(host);
  const failure = new Error('Rejected by host');
  host.register = (unit, methods, options) => {
    const remove = register(unit, methods, options);
    if (options.access === 'session') throw failure;
    return remove;
  };
  const methods = { boundary: 'public', manifest: 'session' };
  assert.throws(
    () => registerStorage(host, storage, { permissions, methods }),
    failure,
  );
  assert.ok(host.units.globalstorage.manifest);
  await assertDetached(permissions, host.units);
});

test('a failing host leaves nothing registered', async (t) => {
  const { storage, permissions } = await setup(t);
  const host = createHost();
  const register = host.register.bind(host);
  const failure = new Error('Rejected by host');
  host.register = (unit, methods, options) => {
    if (options.access === 'session') throw failure;
    return register(unit, methods, options);
  };
  const methods = { boundary: 'public', manifest: 'session' };
  assert.throws(
    () => registerStorage(host, storage, { permissions, methods }),
    failure,
  );
  assert.deepEqual(host.units, {});
});

test('close removes the unit and the service registers again', async (t) => {
  const { storage, permissions } = await setup(t);
  const host = createHost();
  const methods = BINARY_ROUTES;
  const first = registerStorage(host, storage, { permissions, methods });
  assert.equal(Object.keys(host.units.globalstorage).length, 6);
  await first.close();
  assert.deepEqual(host.units, {});
  const second = registerStorage(host, storage, { permissions, methods });
  t.after(() => second.close());
  assert.equal(Object.keys(host.units.globalstorage).length, 6);
});

// Two reads pass, the next four (the transfer concurrency) wait
const BLOCKED = 6;

// A served binary whose reads block after the first two until released
const serveBinary = async (t) => {
  const storage = await open({ memory: true, binary: { chunkSize: 4 } });
  const permissions = new Permissions();
  const host = createHost();
  const service = registerStorage(host, storage, {
    permissions,
    methods: BINARY_ROUTES,
  });
  const socket = new Connection(host.units);
  socket.open();
  const state = { reads: 0, release: null, released: null };
  state.released = new Promise((resolve) => void (state.release = resolve));
  t.after(async () => {
    state.release();
    socket.close();
    await service.close();
    await storage.close();
  });
  const draft = await storage.binary.open({ namespace: 'media' });
  await draft.write(new Uint8Array(64).fill(7), 0);
  const ref = await draft.seal();
  await draft.close();
  const openSealed = storage.binary.openSealed.bind(storage.binary);
  storage.binary.openSealed = async (...args) => {
    const reader = await openSealed(...args);
    const read = async (offset, length) => {
      if (++state.reads > 2) await state.released;
      return reader.read(offset, length);
    };
    const handler = {
      get(target, key) {
        if (key === 'read') return read;
        const value = target[key];
        return typeof value === 'function' ? value.bind(target) : value;
      },
    };
    return new Proxy(reader, handler);
  };
  await socket.load('globalstorage');
  const token = permissions.grant(media);
  const call = (options, streamId = 'stream') => {
    const reference = { ...ref };
    const args = { token, reference, ranges: [[0, 64]], streamId };
    return socket.api.globalstorage.readRanges(args, options);
  };
  return { storage, permissions, host, service, socket, ref, state, call };
};

test('a cancelled readRanges stops the server stream', async (t) => {
  const { socket, state, call } = await serveBinary(t);
  const controller = new AbortController();
  const stopped = call({ signal: controller.signal });
  await until(() => state.reads >= 4);
  const stream = socket.streams.get('stream');
  const reason = new Error('Enough');
  controller.abort(reason);
  await assert.rejects(stopped, reason);
  await until(() => {
    try {
      stream.write(new Uint8Array(1));
      return false;
    } catch {
      return true;
    }
  });
  const reads = state.reads;
  state.release();
  await timers.setTimeout(50);
  assert.equal(state.reads, reads);
});

test('a cancelled readRanges frees the server for new calls', async (t) => {
  const { service, state, call } = await serveBinary(t);
  const controller = new AbortController();
  const stopped = call({ signal: controller.signal });
  await until(() => state.reads >= 4);
  controller.abort(new Error('Enough'));
  await assert.rejects(stopped);
  state.release();
  // no call stays behind: close needs no grace and settles at once
  await service.close();
});

test('release is not skipped by a cancelled call', async (t) => {
  const { storage, permissions } = await setup(t);
  const host = createHost();
  const service = registerStorage(host, storage, {
    permissions,
    methods: { release: 'public' },
  });
  t.after(() => service.close());
  const token = permissions.grant(media);
  const client = new Emitter();
  const context = { client, signal: AbortSignal.abort() };
  permissions.use(token, context);
  await host.units.globalstorage.release({ token }, context);
  assert.throws(() => permissions.use(token, context));
});

test('a call cancelled before it runs does no work', async (t) => {
  const { storage, permissions } = await setup(t);
  const host = createHost();
  const service = registerStorage(host, storage, {
    permissions,
    methods: { exportPage: 'public' },
  });
  t.after(() => service.close());
  const token = permissions.grant([{ read: true }]);
  const client = new Emitter();
  const context = { client, signal: AbortSignal.abort() };
  const args = { token, cursor: null };
  const result = await host.units.globalstorage
    .exportPage(args, context)
    .catch((error) => error);
  assert.equal(result.code, 500);
  assert.equal(result.cause, context.signal.reason);
});

test('sync sessions call with signals and fitting timeouts', async (t) => {
  const [local, remote] = await Promise.all([
    open({ memory: true, binary: { chunkSize: 4 } }),
    open({ memory: true, binary: { chunkSize: 4 } }),
  ]);
  const permissions = new Permissions();
  const host = createHost();
  const service = registerStorage(host, remote, {
    permissions,
    methods: ROUTES,
  });
  const socket = new Connection(host.units);
  socket.open();
  t.after(async () => {
    socket.close();
    await service.close();
    await Promise.all([local.close(), remote.close()]);
  });
  const draft = await remote.binary.open({ namespace: 'media' });
  await draft.write(new Uint8Array(16).fill(3), 0);
  const ref = await draft.seal();
  await draft.close();
  const token = permissions.grant(media);
  const access = Permissions.local(media);
  await local.sync.attach(socket, { access, token, mode: 'manual' });
  await local.sync.download(ref, { access, token });
  await local.sync.detach();
  const byMethod = (name) =>
    socket.calls.filter(({ method }) => method.endsWith(`/${name}`));
  const [manifest] = byMethod('manifest');
  assert.ok(manifest.options.signal instanceof AbortSignal);
  assert.equal(manifest.options.timeout, undefined);
  const [readRanges] = byMethod('readRanges');
  assert.ok(readRanges.options.signal instanceof AbortSignal);
  assert.equal(readRanges.options.timeout, 0);
  const [release] = byMethod('release');
  assert.equal(release.options.timeout, 2000);
});

const settled = (promise) => {
  const outcome = { done: false, value: undefined, error: undefined };
  promise.then(
    (value) => Object.assign(outcome, { done: true, value }),
    (error) => Object.assign(outcome, { done: true, error }),
  );
  return outcome;
};

test('host shutdown waits for a range write before 503', async (t) => {
  const files = createMemoryFiles();
  const gate = Promise.withResolvers();
  const { write } = files.binary;
  let started = false;
  let finished = false;
  const binary = {
    ...files.binary,
    async write(...args) {
      const target = args[0].startsWith('binaries/media/');
      if (target) {
        started = true;
        await gate.promise;
      }
      await write(...args);
      if (target) finished = true;
    },
  };
  const storage = await open({
    files: { ...files, binary },
    binary: { chunkSize: 4 },
  });
  const host = createHost();
  const permissions = new Permissions();
  const service = registerStorage(host, storage, {
    permissions,
    methods: BINARY_ROUTES,
  });
  const client = new Connection(host.units);
  client.open();
  t.after(async () => {
    gate.resolve();
    client.close();
    await service.close();
    await storage.close();
  });
  const bytes = new Uint8Array(8).fill(7);
  const draft = await storage.binary.open({ namespace: 'source' });
  await draft.write(bytes, 0);
  const source = await draft.seal();
  await draft.close();
  const reader = await storage.binary.openSealed(source);
  const { manifest } = reader;
  await reader.close();
  const reference = { ...source, namespace: 'media' };
  const token = permissions.grant(media);
  const controller = new AbortController();
  const context = { client, signal: controller.signal };
  const api = host.units.globalstorage;
  const ranges = await api.prepare({ token, reference, manifest }, context);
  const stream = client.createStream('upload', bytes.length);
  const prepared = await manifestKey(manifest);
  const args = { token, reference, prepared, ranges, streamId: stream.id };
  const running = settled(api.writeRanges(args, context));
  stream.write(bytes.subarray(0, 4));
  await until(() => started);
  const reason = Object.assign(new Error('Private host detail'), { code: 503 });
  controller.abort(reason);
  await timers.setImmediate();
  assert.equal(running.done, false);
  gate.resolve();
  await until(() => running.done);
  assert.equal(finished, true);
  assert.equal(running.error, undefined);
  assert.equal(running.value.code, 503);
  assert.equal(running.value.message, 'Storage service is closing');
  assert.equal(running.value.cause, undefined);
  assert.equal(await storage.binary.has(reference), false);
});

test('only the host shutdown reason is translated to 503', async (t) => {
  const { storage, permissions } = await setup(t);
  const host = createHost();
  const methods = { boundary: 'public' };
  const service = registerStorage(host, storage, { permissions, methods });
  t.after(() => service.close());
  const client = new Emitter();
  const reason = Object.assign(new Error('Shutdown'), { code: 503 });
  const other = Object.assign(new Error('Storage fault'), { code: 503 });
  permissions.use = () => {
    throw other;
  };
  const { boundary } = host.units.globalstorage;
  const context = { client, signal: AbortSignal.abort(reason) };
  await assert.rejects(boundary({}, context), {
    code: 500,
    message: 'Request failed',
    cause: other,
  });
});

test('close refuses new calls and lets work finish in the grace', async (t) => {
  const { host, service, state, call } = await serveBinary(t);
  const running = call();
  await until(() => state.reads === BLOCKED);
  const closed = settled(service.close({ grace: 5000 }));
  await assert.rejects(call({}, 'late'), {
    code: 503,
    message: 'Storage service is closing',
  });
  // the unit stays while a call is active
  assert.ok(host.units.globalstorage);
  await timers.setTimeout(30);
  assert.equal(closed.done, false);
  state.release();
  await running;
  await until(() => closed.done);
  assert.equal(closed.error, undefined);
  assert.equal(state.reads, 16);
  assert.deepEqual(host.units, {});
});

test('close cancels the remaining work after the grace', async (t) => {
  const { host, service, state, call } = await serveBinary(t);
  const running = settled(call());
  await until(() => state.reads === BLOCKED);
  const closed = settled(service.close({ grace: 20 }));
  await timers.setTimeout(80);
  // cancelled work settles first: a blocked write is never abandoned
  assert.equal(closed.done, false);
  assert.equal(running.done, false);
  assert.ok(host.units.globalstorage);
  await assert.rejects(call({}, 'late'), { code: 503 });
  state.release();
  await until(() => closed.done);
  assert.equal(closed.error, undefined);
  assert.equal(running.error.code, 503);
  assert.equal(state.reads, BLOCKED);
  assert.deepEqual(host.units, {});
});

test('close without a grace cancels at once', async (t) => {
  const { host, service, state, call } = await serveBinary(t);
  const running = settled(call());
  await until(() => state.reads === BLOCKED);
  const closed = settled(service.close());
  await timers.setTimeout(20);
  state.release();
  await until(() => closed.done);
  assert.equal(running.error.code, 503);
  assert.equal(state.reads, BLOCKED);
  assert.deepEqual(host.units, {});
});

test('close is idempotent and checks its grace', async (t) => {
  const { host, service } = await serveBinary(t);
  for (const grace of [-1, NaN, Infinity, '5', null]) {
    await assert.rejects(service.close({ grace }), TypeError);
  }
  assert.ok(host.units.globalstorage);
  const first = service.close({ grace: 10 });
  assert.equal(service.close(), first);
  await first;
  assert.equal(host.removals, 1);
});

test('a closed service registers again and serves new calls', async (t) => {
  const { storage, permissions, host, service, socket } = await serveBinary(t);
  await service.close();
  assert.deepEqual(host.units, {});
  const again = registerStorage(host, storage, {
    permissions,
    methods: BINARY_ROUTES,
  });
  t.after(() => again.close());
  await socket.load('globalstorage');
  const token = permissions.grant(media);
  const reference = { namespace: 'media', size: 64 };
  const failure = await socket.api.globalstorage
    .manifest({ token, reference })
    .catch((error) => error);
  // the call reached the new service, not a 404 of the removed one
  assert.notEqual(failure.code, 404);
});

test('close detaches the change subscription', async (t) => {
  const { storage, permissions } = await setup(t);
  const listeners = new Set();
  const { on, off } = storage;
  t.mock.method(storage, 'on', (name, fn) => {
    if (name === 'change') listeners.add(fn);
    return on.call(storage, name, fn);
  });
  t.mock.method(storage, 'off', (name, fn) => {
    if (name === 'change') listeners.delete(fn);
    return off.call(storage, name, fn);
  });
  const quiet = registerStorage(createHost(), storage, {
    permissions,
    methods: { manifest: 'public' },
  });
  assert.equal(listeners.size, 0);
  await quiet.close();
  const watching = registerStorage(createHost(), storage, {
    permissions,
    methods: { boundary: 'public' },
  });
  assert.equal(listeners.size, 1);
  await watching.close();
  assert.equal(listeners.size, 0);
});

test('a failing remover does not keep the others registered', async (t) => {
  const { storage, permissions } = await setup(t);
  const host = createHost();
  const register = host.register.bind(host);
  const failure = new Error('Remover failed');
  host.register = (unit, methods, options) => {
    const remove = register(unit, methods, options);
    if (options.access !== 'session') return remove;
    return () => {
      remove();
      throw failure;
    };
  };
  const service = registerStorage(host, storage, {
    permissions,
    methods: { boundary: 'session', manifest: 'public' },
  });
  await assert.rejects(service.close(), failure);
  assert.deepEqual(host.units, {});
});

test('release is served in the grace and refused after it', async (t) => {
  const { permissions, service, socket, state, call } = await serveBinary(t);
  const first = permissions.grant(media);
  const second = permissions.grant(media);
  const running = settled(call());
  await until(() => state.reads === BLOCKED);
  const closed = settled(service.close({ grace: 60 }));
  const { release } = socket.api.globalstorage;
  assert.equal(await release({ token: first }), true);
  assert.throws(() => permissions.use(first, { client: socket }));
  // a grace that is over: the lifetime signal is aborted, release answers 503
  await timers.setTimeout(150);
  assert.equal(closed.done, false);
  await assert.rejects(release({ token: second }), { code: 503 });
  assert.equal(permissions.use(second, { client: socket }) !== undefined, true);
  state.release();
  await until(() => closed.done && running.done);
  assert.equal(closed.error, undefined);
});

test('a cancelled exportPage stops asking the grant filter', async (t) => {
  const { storage, permissions } = await setup(t);
  const host = createHost();
  const service = registerStorage(host, storage, {
    permissions,
    methods: { exportPage: 'public' },
  });
  t.after(() => service.close());
  for (let i = 0; i < 5; i++) await storage.insert({ i }, { scope: 'room' });
  let asked = 0;
  let open = null;
  const gate = new Promise((resolve) => void (open = resolve));
  const filter = async () => {
    asked++;
    await gate;
    return true;
  };
  const token = permissions.grant([{ read: true }], { filter });
  const controller = new AbortController();
  const context = { client: new Emitter(), signal: controller.signal };
  const running = settled(
    host.units.globalstorage.exportPage({ token, cursor: null }, context),
  );
  await until(() => asked === 1);
  controller.abort(new Error('Enough'));
  open();
  await until(() => running.done);
  assert.ok(running.value instanceof Error || running.error);
  assert.equal(asked, 1);
});
