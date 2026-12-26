'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { AsyncLocalStorage } = require('node:async_hooks');
const { Emitter } = require('metautil');
const { open, createMemoryFiles, Permissions } = require('..');
const { recordSlot } = require('../lib/records.js');
const { nodesFrom } = require('./utils/pages.js');

const rules = [{ read: true, write: true, delete: true }];
const staticGrant = Permissions.local(rules);

test('active grants share one Metacom client close observer', async () => {
  const client = new Emitter({ maxListeners: 2 });
  client.on('close', () => {});
  const permissions = new Permissions();
  const tokens = Array.from({ length: 51 }, (_, index) =>
    permissions.grant(rules, index % 2 === 0 ? { client } : {}),
  );
  const grants = tokens.map((token) => permissions.use(token, { client }));
  assert.equal(client.listeners('close').length, 2);
  assert.equal(permissions.use(tokens[0], { client }).signal, grants[0].signal);
  for (const token of tokens.slice(0, -1)) permissions.revoke(token);
  assert.equal(client.listeners('close').length, 2);
  permissions.revoke(tokens.at(-1));
  assert.equal(client.listeners('close').length, 1);

  const bound = permissions.grant(rules, { client });
  const used = permissions.grant(rules);
  const access = permissions.use(used, { client });
  await client.emit('close');
  assert.equal(client.listeners('close').length, 1);
  assert.equal(access.signal.aborted, true);
  assert.throws(() => permissions.use(bound, { client }), { code: 'EACCESS' });
  assert.throws(() => permissions.use(used, { client }), { code: 'EACCESS' });
});

test('a closed client gets no grant', async () => {
  const permissions = new Permissions();
  const client = Object.assign(new Emitter(), { closed: false });
  const bound = permissions.grant(rules, { client });
  const free = permissions.grant(rules);
  permissions.use(bound, { client });
  permissions.revoke(bound);
  client.closed = true;
  await client.emit('close');
  const denied = { code: 'EACCESS' };
  assert.throws(() => permissions.grant(rules, { client }), denied);
  assert.throws(() => permissions.use(free, { client }), denied);
  assert.equal(client.listeners('close').length, 0);
  assert.equal(permissions.revokeClient(client), 0);
  // The grant without a client waits for one that is open
  const open = Object.assign(new Emitter(), { closed: false });
  assert.equal(permissions.use(free, { client: open }).signal.aborted, false);
  // A client without `off` stays watched after its grants went
  const bare = { closed: false, on: () => {} };
  permissions.revoke(permissions.grant(rules, { client: bare }));
  bare.closed = true;
  assert.throws(() => permissions.grant(rules, { client: bare }), denied);
  // Without the property nothing tells that the client has closed
  const plain = new Emitter();
  assert.equal(typeof permissions.grant(rules, { client: plain }), 'string');
});

test('failed close registration leaves the client and token reusable', () => {
  const client = new Emitter({ maxListeners: 1 });
  const blocker = () => {};
  client.on('close', blocker);
  const permissions = new Permissions();
  const token = permissions.grant(rules);
  assert.throws(() => permissions.use(token, { client }), /maxListeners/);
  assert.throws(() => permissions.grant(rules, { client }), /maxListeners/);
  assert.deepEqual(client.listeners('close'), [blocker]);
  client.off('close', blocker);
  assert.equal(permissions.use(token, { client }).signal.aborted, false);
  assert.equal(permissions.revokeClient(client), 1);
  assert.equal(client.listeners('close').length, 0);
});

const database = async (t) => {
  const owned = new AsyncLocalStorage();
  const raw = createMemoryFiles();
  const files = {
    ...raw,
    lock(name, mode, operation) {
      return raw.lock(name, mode, () => owned.run(name, operation));
    },
  };
  const storage = await open({
    files,
    schema: { entities: { Note: {}, Doc: { strategy: 'versioned' } } },
  });
  t.after(() => storage.close());
  return {
    storage,
    outside() {
      assert.notEqual(owned.getStore(), 'records');
    },
  };
};

test('filtered export permits reentrant reads', async (t) => {
  const { storage, outside } = await database(t);
  const id = await storage.insert({ text: 'first' }, { entity: 'Note' });
  let mode = 'hidden';
  let gate;
  const entered = Promise.withResolvers();
  const grant = Permissions.local(rules, {
    async filter(meta) {
      outside();
      const data = await storage.get(meta.id);
      if (gate) {
        entered.resolve();
        await gate.promise;
      }
      return mode === 'visible' && !!data;
    },
  });
  const read = () => storage.sync.exportPage(null, { access: grant, limit: 1 });
  const hidden = await read();
  assert.equal(hidden.records.length, 0);
  assert.ok(!JSON.stringify(hidden.cursor).includes(id));
  mode = 'visible';
  gate = Promise.withResolvers();
  const waiting = read();
  await entered.promise;
  await storage.update(id, { text: 'changed' });
  gate.resolve();
  // The write during the page makes the exporter read it again
  assert.equal((await waiting).records[0].id, id);
  gate = null;
  assert.equal((await read()).records[0].id, id);
  const revoked = new AbortController();
  const blocked = Permissions.local(rules, {
    signal: revoked.signal,
    async filter(meta) {
      outside();
      await storage.get(meta.id);
      revoked.abort();
      return true;
    },
  });
  await assert.rejects(storage.sync.exportPage(null, { access: blocked }));
});

test('import validation fences stale writes', async (t) => {
  const { storage: source } = await database(t);
  const { storage: receiver, outside } = await database(t);
  const marker = await receiver.insert(
    { version: 1 },
    { entity: 'Note', sync: 'local' },
  );
  const id = await source.insert({ count: 1 }, { entity: 'Note' });
  const doc = await source.insert({ value: 0 }, { entity: 'Doc' });
  await source.update(doc, { value: 1 });
  const page = await source.sync.exportPage(null, { access: staticGrant });
  const mutable = page.records.filter((record) => record.id === id);
  const versions = page.records.filter((record) => record.id === doc);
  const entered = Promise.withResolvers();
  const resume = Promise.withResolvers();
  let gated = true;
  const grant = Permissions.local(rules, {
    async validate(meta, value) {
      outside();
      assert.equal(typeof meta.revision, 'string');
      const current = await receiver.get(marker);
      if (current.version === 2) return false;
      if (gated) {
        entered.resolve();
        await resume.promise;
      }
      if (value) value.changedByCallback = true;
      return true;
    },
  });
  const importPage = (records) =>
    receiver.sync.importPage(records, {
      access: grant,
      revisionNodes: nodesFrom(source, staticGrant),
    });
  const waiting = importPage(mutable);
  await entered.promise;
  await receiver.update(marker, { version: 2 });
  gated = false;
  resume.resolve();
  await assert.rejects(waiting, { code: 'EACCESS' });
  assert.equal(await receiver.get(id), null);
  await receiver.update(marker, { version: 3 });
  let validations = 0;
  const coalesced = Permissions.local(rules, {
    async validate() {
      outside();
      if (++validations === 1) await receiver.update(marker, { version: 4 });
      return true;
    },
  });
  await receiver.sync.importPage(mutable, { access: coalesced });
  assert.equal(validations, 2);
  await importPage(versions);
  assert.deepEqual(await receiver.get(id), { count: 1 });
  assert.deepEqual(await receiver.get(doc), { value: 1 });
  const cancel = new AbortController();
  const revoked = Permissions.local(rules, {
    signal: cancel.signal,
    async validate() {
      outside();
      await receiver.get(marker);
      cancel.abort();
      return true;
    },
  });
  await source.update(id, { count: 2 });
  const updated = await source.sync.exportPage(null, {
    access: staticGrant,
    selection: { ids: [id] },
  });
  await assert.rejects(
    receiver.sync.importPage(updated.records, { access: revoked }),
  );
  assert.deepEqual(await receiver.get(id), { count: 1 });
});

test('inventory positions keep denied UUIDs private', async (t) => {
  const { storage } = await database(t);
  // The inventory runs in slot order, so the middle record is the hidden one
  const ids = [1, 2, 3]
    .map((i) => `00000000-0000-4000-8000-00000000000${i}`)
    .sort((a, b) => (recordSlot(a) < recordSlot(b) ? -1 : 1));
  const text = 'a'.repeat(270000);
  for (const [i, id] of ids.entries()) {
    const scope = i === 1 ? 'hidden' : 'visible';
    await storage.insert({ text }, { id, entity: 'Note', scope });
  }
  const grant = Permissions.local([{ scope: 'visible', read: true }]);
  const options = { access: grant, snapshots: true };
  const page = await storage.sync.exportPage(null, options);
  assert.deepEqual(
    page.records.map((record) => record.id),
    [ids[0]],
  );
  assert.ok(page.cursor.continuation);
  assert.ok(!JSON.stringify(page.cursor).includes(ids[1]));
  const rest = await storage.sync.exportPage(page.cursor, options);
  assert.deepEqual(
    rest.records.map((record) => record.id),
    [ids[2]],
  );
});

test('a refusal does not tell where an id is taken', async (t) => {
  const entities = { Note: {}, Card: {} };
  const options = { memory: true, schema: { entities } };
  const node = await open(options);
  const peer = await open(options);
  t.after(() => Promise.all([node.close(), peer.close()]));
  const all = Permissions.local([{ read: true, write: true }]);
  await node.insert({ n: 1 }, { id: 'note', entity: 'Note', scope: 'alice' });
  await node.insert({ n: 1 }, { id: 'card', entity: 'Card', scope: 'alice' });
  const probe = { entity: 'Note', scope: 'bob' };
  for (const id of ['note', 'card', 'free']) {
    await peer.insert({ n: 2 }, { id, ...probe });
  }
  const { records } = await peer.sync.exportPage(null, { access: all });
  const refusals = async (rules) => {
    const access = Permissions.local(rules);
    const codes = {};
    const refuse = ({ id }, { code }) => {
      codes[id] = code;
    };
    await node.sync.importPage(records, { access, refuse });
    return codes;
  };
  const code = 'EACCESS';
  const reader = [{ ...probe, read: true }];
  const denied = { note: code, card: code, free: code };
  assert.deepEqual(await refusals(reader), denied);
  // Whoever may read the stored record learns of the conflict
  const known = [...reader, { entity: 'Note', scope: 'alice', read: true }];
  const conflict = { ...denied, note: 'EPROTOCOL' };
  assert.deepEqual(await refusals(known), conflict);
  assert.deepEqual(await node.get('note'), { n: 1 });
});
