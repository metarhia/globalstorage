'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { open, Permissions } = require('..');
const { exportAll } = require('./utils/pages.js');
const { Connection, serveStorage } = require('./utils/metacom.js');

const rules = [{ read: true }];
const context = { client: {} };

test('a grant carries the attested replica and nothing more', () => {
  const permissions = new Permissions();
  const token = permissions.grant(rules, { replica: 'device-1' });
  const access = permissions.use(token, context);
  assert.equal(access.replica, 'device-1');
  assert.equal(access.permit('write', { id: 'x' }), false);
  const anonymous = permissions.use(permissions.grant(rules), { client: {} });
  assert.equal(anonymous.replica, null);
  assert.equal(Permissions.local(rules, { replica: 'peer' }).replica, 'peer');
  assert.equal(Permissions.local(rules).replica, null);
  assert.equal(
    Permissions.local(rules, { replica: 'é'.repeat(128) }).replica.length,
    128,
  );
});

test('a replica label is a short well-formed string', () => {
  const permissions = new Permissions();
  const invalid = ['', 42, null, 'a\ud800', 'x'.repeat(257), 'é'.repeat(129)];
  for (const replica of invalid) {
    assert.throws(() => permissions.grant(rules, { replica }), TypeError);
    assert.throws(() => Permissions.local(rules, { replica }), TypeError);
  }
});

test('a grant takes clocks on trust only when it says so', () => {
  const permissions = new Permissions();
  const { client } = context;
  const trusts = (options) => {
    const token = permissions.grant(rules, options);
    return permissions.use(token, { client }).trustClocks;
  };
  assert.equal(trusts(), false);
  assert.equal(trusts({ replica: 'device-1' }), false);
  assert.equal(trusts({ trustClocks: true }), true);
  assert.equal(Permissions.local(rules).trustClocks, true);
  assert.equal(Permissions.local(rules, { replica: 'a' }).trustClocks, false);
  for (const trustClocks of [null, 1, 'yes']) {
    const invalid = { name: 'TypeError', message: 'Invalid clock option' };
    assert.throws(() => permissions.grant(rules, { trustClocks }), invalid);
    assert.throws(() => Permissions.local(rules, { trustClocks }), invalid);
  }
});

const all = [{ read: true, write: true, delete: true }];
const own = Permissions.local(all);
const refusal = {
  code: 'EACCESS',
  message: 'Versions need a grant with a storage id',
};
const schema = {
  entities: {
    Draft: { strategy: 'versioned', sync: 'snapshot' },
    Book: { strategy: 'versioned' },
    Note: { strategy: 'mutable' },
  },
};

const openStorage = async (t) => {
  const db = await open({ memory: true, schema });
  t.after(() => db.close());
  return db;
};

test('versions need a storage id or trusted clocks', async (t) => {
  const source = await openStorage(t);
  const node = await openStorage(t);
  await source.insert({ n: 1 }, { entity: 'Draft' });
  const records = await exportAll(source, own);
  const denied = [
    Permissions.local(all, { trustClocks: false }),
    Permissions.local(all, { replica: 'phone' }),
    // An access object of an application that says nothing of clocks
    { ...own, trustClocks: undefined },
  ];
  for (const access of denied) {
    await assert.rejects(node.sync.importPage(records, { access }), refusal);
  }
  assert.equal(node.generation, 0);
  const { replica } = source;
  const allowed = [
    Permissions.local(all, { replica }),
    Permissions.local(all, { replica: 'phone', trustClocks: true }),
  ];
  for (const access of allowed) {
    const db = await openStorage(t);
    await db.sync.importPage(records, { access });
    assert.equal(db.generation, 1);
  }
});

test('a peer without a storage id keeps its versions', async (t) => {
  const node = await openStorage(t);
  const phone = await openStorage(t);
  const { units, permissions, service } = serveStorage(node);
  t.after(() => service.close());
  const attach = async (options) => {
    const socket = new Connection(units);
    socket.open();
    t.after(() => socket.close());
    const token = permissions.grant(all, options);
    const settings = { token, peer: 'node', mode: 'manual', access: own };
    await phone.sync.attach(socket, settings);
  };
  const theirs = await node.insert({ n: 0 }, { entity: 'Draft' });
  const draft = await phone.insert({ n: 1 }, { entity: 'Draft' });
  const book = await phone.insert({ n: 2 }, { entity: 'Book' });
  const note = await phone.insert({ n: 3 }, { entity: 'Note' });
  await attach();
  await phone.sync.sync();
  // Pulls, revision graphs and mutable records need no storage id
  assert.deepEqual(await phone.get(theirs), { n: 0 });
  assert.deepEqual(await node.get(book), { n: 2 });
  assert.deepEqual(await node.get(note), { n: 3 });
  assert.equal(await node.get(draft), null);
  const { items } = await phone.sync.refused();
  assert.deepEqual(
    items.map((item) => [item.id, item.direction, item.code]),
    [[draft, 'push', 'EACCESS']],
  );
  // Another session with the id offers it again
  await phone.sync.detach();
  await attach({ replica: phone.replica });
  await phone.sync.sync();
  assert.deepEqual(await node.get(draft), { n: 1 });
});
