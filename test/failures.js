'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { open, createMemoryFiles, Permissions } = require('..');
const { registerStorage, comparePeriodRecords } = require('..');
const { installOwner } = require('../lib/owner.js');
const { openOwnerFiles } = require('../lib/fsi-browser.js');
const { installMockOpfs } = require('./utils/mock-opfs.js');
const { Connection, createHost, ROUTES } = require('./utils/metacom.js');

const rules = [{ read: true, write: true, delete: true }];
const access = Permissions.local(rules);
const stop = new Error('stop');
const quick = { timeout: 20000 };

test('appends go on after a failed write', quick, async (t) => {
  const memory = createMemoryFiles();
  let isFailing = false;
  const lock = (key, mode, task, options) => {
    if (isFailing && key === 'records' && mode === 'exclusive') {
      isFailing = false;
      return Promise.reject(new Error('Lock refused'));
    }
    return memory.lock(key, mode, task, options);
  };
  const schema = { entities: { Log: { strategy: 'log' } } };
  const storage = await open({ files: { ...memory, lock }, schema });
  t.after(() => storage.close());
  const log = storage.entryLog('Log');
  isFailing = true;
  const first = { operation: 'a', content: 1 };
  await assert.rejects(log.append(first), { message: 'Lock refused' });
  assert.equal((await log.append(first)).head.seq, 1);
  await storage.close();
  await assert.rejects(log.append(first), { code: 'ECLOSED' });
  await assert.rejects(log.append(first), { code: 'ECLOSED' });
});

test('a malformed record does not stop its page', async (t) => {
  const entities = {
    Note: {},
    Fixed: { strategy: 'immutable' },
    Doc: { strategy: 'versioned', sync: 'history' },
  };
  const options = { memory: true, schema: { entities } };
  const source = await open(options);
  t.after(() => source.close());
  const evil = { title: '\ud800' };
  const forgeries = {
    Note: (record) => ({ ...record, state: evil }),
    Fixed: ({ state, ...record }) => (state ? record : null),
    Doc: (record) => record,
  };
  for (const [entity, forge] of Object.entries(forgeries)) {
    const target = await open(options);
    t.after(() => target.close());
    const bad = await source.insert({ title: 'bad' }, { entity });
    const good = await source.insert({ title: 'good' }, { entity: 'Note' });
    const { records } = await source.sync.exportPage(null, { access });
    const pick = (id) => records.find((record) => record.id === id);
    const refused = [];
    await target.sync.importPage([forge(pick(bad)), pick(good)], {
      access,
      async revisionNodes(offer, cursor, request) {
        const settings = { access, ...request };
        const page = await source.sync.revisionNodes(offer, cursor, settings);
        const nodes = page.nodes.map((item) => ({
          ...item,
          node: { ...item.node, data: 5 },
        }));
        return { ...page, nodes };
      },
      refuse: (record, error) => void refused.push([record.id, error.code]),
    });
    assert.deepEqual(refused, [[bad, 'EPROTOCOL']]);
    assert.equal(await target.has(bad), false);
    assert.deepEqual(await target.get(good), { title: 'good' });
  }
});

test('a detach during a cycle is no error', async () => {
  const remote = await open({ memory: true });
  const local = await open({ memory: true });
  const errors = [];
  local.on('error', (error) => errors.push(error));
  const units = {};
  const permissions = new Permissions();
  const settings = { permissions, methods: ROUTES };
  const service = registerStorage(createHost(units), remote, settings);
  const socket = new Connection(units);
  const token = permissions.grant(rules);
  socket.open();
  await local.sync.attach(socket, { token, peer: 'peer', access });
  await local.insert({ a: 1 });
  await local.sync.detach();
  assert.deepEqual(errors, []);
  await service.close();
  await local.close();
  await remote.close();
});

test('a malformed period path is unverifiable', async () => {
  const record = {
    node: 'node-1',
    seq: 1,
    start: 0,
    end: 300000,
    root: 'a'.repeat(64),
    count: 1,
    signerVersion: 1,
    prev: 'b'.repeat(64),
    skip: 'b'.repeat(64),
    signature: 'c',
  };
  for (const newest of [null, {}, 'x', { ...record, extra: 1 }]) {
    const options = { trusted: record };
    const { status } = await comparePeriodRecords(null, [newest], options);
    assert.equal(status, 'unverifiable');
  }
});

test('a compound index keeps records with object fields', async (t) => {
  const entities = { Item: { indexes: [{ fields: ['kind', 'extra'] }] } };
  const storage = await open({ memory: true, schema: { entities } });
  t.after(() => storage.close());
  const extras = [{ a: 1 }, [{ a: 1 }], [], 'x', null];
  for (const extra of extras) {
    await storage.insert({ kind: 'k', extra }, { entity: 'Item' });
  }
  const query = { entity: 'Item', where: { kind: 'k' } };
  assert.equal((await storage.query(query)).items.length, extras.length);
});

test('draft calls stop waiting when aborted', quick, async (t) => {
  const storage = await open({ memory: true });
  t.after(() => storage.close());
  const { binary } = storage;
  const namespace = 'clips';
  const draft = await binary.open({ namespace });
  await draft.write(new Uint8Array(8));
  const { id } = draft;
  // A preview holds the lock of the draft
  const preview = await binary.openPreview({ namespace, id, size: 8 });
  const calls = [
    (signal) => binary.open({ namespace, id, signal }),
    (signal) => draft.write(new Uint8Array(1), 8, { signal }),
    (signal) => draft.seal({ signal }),
  ];
  for (const call of calls) {
    const controller = new AbortController();
    const pending = call(controller.signal);
    setImmediate(() => controller.abort(stop));
    await assert.rejects(pending, stop);
  }
  await preview.close();
  assert.equal((await draft.progress()).length, 8);
  await draft.close();
});

test('an abort ends a wait for the owner that just began', quick, async (t) => {
  const { browser, uninstall } = installMockOpfs();
  t.after(uninstall);
  const owner = await openOwnerFiles('r', {}, browser.context('tab').platform);
  t.after(() => owner.close());
  const { platform } = browser.context('tab');
  const controller = new AbortController();
  const { query } = platform.locks;
  platform.locks.query = async () => {
    const held = await query();
    controller.abort(stop);
    return held;
  };
  const options = { signal: controller.signal };
  await assert.rejects(openOwnerFiles('r', options, platform), stop);
});

test('a worker that fails to start leaves nothing behind', async (t) => {
  const { browser, uninstall } = installMockOpfs();
  t.after(uninstall);
  const counts = { made: 0, terminated: 0, closed: 0 };
  const worker = () => {
    if (counts.made === 1) throw new Error('Worker failed');
    counts.made++;
    return { postMessage() {}, terminate: () => counts.terminated++ };
  };
  const openOwner = async () => ({ close: async () => counts.closed++ });
  const owner = installOwner(
    'r',
    { openOwner, dispatch() {} },
    { target: 'tab', executors: { worker, count: 2 } },
    browser.context('tab').platform,
  );
  await assert.rejects(owner.ready(), { message: 'Worker failed' });
  assert.deepEqual(counts, { made: 1, terminated: 1, closed: 1 });
  await owner.close();
});

test('usage knows the files of encrypted binaries', async (t) => {
  const storage = await open({
    memory: true,
    binary: { encryption: { secret: 'data' } },
  });
  t.after(() => storage.close());
  await storage.keys.loadOrCreate('data', 'data');
  const draft = await storage.binary.open({ namespace: 'secret' });
  await draft.write(new Uint8Array(1000));
  const pending = (await storage.usage()).areas;
  assert.deepEqual(pending.unrecognized.paths, []);
  assert.ok(pending.drafts.logical >= 1000);
  await draft.seal();
  await draft.close();
  const { areas } = await storage.usage();
  assert.deepEqual(areas.unrecognized.paths, []);
  assert.ok(areas.binaries.logical >= 1000);
});

test('an abort during a commit fails no other write', quick, async (t) => {
  const memory = createMemoryFiles();
  let onFrontier = null;
  const write = async (folder, name, ...args) => {
    await memory.write(folder, name, ...args);
    if (folder !== 'state' || name !== 'frontier.json') return;
    const hook = onFrontier;
    onFrontier = null;
    hook?.();
  };
  const schema = { entities: { Doc: { strategy: 'versioned' } } };
  const storage = await open({ files: { ...memory, write }, schema });
  t.after(() => storage.close());
  const record = await storage.insert({ n: 0 });
  const doc = await storage.insert({ n: 0 }, { entity: 'Doc' });
  const remoteAvailable = () => true;
  const change = (signal) => [
    () => storage.set(record, { n: 1 }, { signal }),
    () => storage.update(doc, { n: 1 }, { signal }),
    () => storage.evict(record, { signal, remoteAvailable }),
  ];
  for (let i = 0; i < 3; i++) {
    const controller = new AbortController();
    let other = null;
    onFrontier = () => {
      controller.abort(stop);
      other = storage.insert({ other: i });
    };
    await change(controller.signal)[i]();
    assert.equal(controller.signal.aborted, true);
    assert.deepEqual(await storage.get(await other), { other: i });
  }
  // The commits that had begun are whole, one aborted before is not made
  assert.deepEqual(await storage.get(doc), { n: 1 });
  assert.equal(await storage.metadata(record), null);
  const signal = AbortSignal.abort(stop);
  await assert.rejects(storage.set(doc, { n: 2 }, { signal }), stop);
  assert.deepEqual(await storage.get(doc), { n: 1 });
});
