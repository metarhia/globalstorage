'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { open, Permissions, generateKeys } = require('..');
const { Connection, serveStorage } = require('./utils/metacom.js');
const { exportAll, messageOf } = require('./utils/pages.js');
const { shareDataKey } = require('./utils/keys.js');

const rules = [{ read: true, write: true, delete: true }];
const access = Permissions.local(rules);
const doc = { strategy: 'versioned', sync: 'snapshot' };
const schema = {
  entities: {
    Report: doc,
    Signed: { ...doc, sign: 'required' },
    Secret: { ...doc, sign: 'required', encrypt: 'data' },
  },
};
// Two versions of such a text do not fit in a page of 1 MiB as UTF-16
const text = 'x'.repeat(270000);

const move = async (from, to, options = {}) => {
  const records = await exportAll(from, access);
  await to.sync.importPage(records, { access, ...options });
};

// A node and devices of named people, each with a signer of his own
const team = async (t, names) => {
  const signers = {};
  for (const keyId of ['node', ...names]) {
    const keys = await generateKeys('sign');
    signers[keyId] = { keyId, ...keys };
  }
  const resolveSigner = (keyId) => signers[keyId]?.publicKey ?? null;
  const settings = { memory: true, schema, resolveSigner };
  const node = await open({ ...settings, signer: signers.node });
  await shareDataKey(node);
  const { units, permissions, service } = serveStorage(node);
  const devices = {};
  for (const name of names) {
    devices[name] = await open({ ...settings, signer: signers[name] });
    await shareDataKey(devices[name]);
  }
  t.after(async () => {
    for (const device of Object.values(devices)) await device.close();
    await service.close();
    await node.close();
  });
  const exchange = async (name) => {
    const device = devices[name];
    const { secretKey: key } = await generateKeys('data');
    const { replica } = device;
    const token = permissions.grant(rules, { cipher: key, replica });
    const socket = new Connection(units);
    socket.open();
    const options = { token, key, peer: 'node', mode: 'manual', access };
    await device.sync.attach(socket, options);
    await device.sync.sync();
    await device.sync.detach();
    return socket.calls;
  };
  return { node, devices, exchange };
};

const statesOf = async (db, id) => {
  const { heads } = await db.conflict(id);
  return heads.map((head) => head.value.state).sort();
};

test('a push lists oversized heads without sending them', async (t) => {
  const { node, devices, exchange } = await team(t, ['anna']);
  const { anna } = devices;
  const id = await anna.insert({ text, state: 'new' }, { entity: 'Report' });
  await exchange('anna');
  await anna.update(id, { state: 'local' });
  await node.update(id, { state: 'remote' });
  const calls = await exchange('anna');
  assert.deepEqual(await statesOf(anna, id), ['local', 'remote']);
  assert.ok(!calls.some(({ method }) => method === 'globalstorage/importPage'));
  const { items } = await anna.sync.refused({ direction: 'push' });
  assert.equal(items.length, 1);
  assert.equal(items[0].id, id);
  assert.equal(items[0].code, 'ELIMIT');
  const { key } = await anna.conflict(id);
  const value = { state: 'agreed' };
  await anna.resolve(id, { key, strategy: 'manual', value });
  await exchange('anna');
  assert.deepEqual(await node.get(id), value);
  assert.deepEqual((await anna.sync.refused()).items, []);
});

test('large versions made apart show a conflict to resolve', async (t) => {
  for (const entity of ['Report', 'Signed', 'Secret']) {
    const names = ['anna', 'boris', 'carol'];
    const { node, devices, exchange } = await team(t, names);
    const { anna, boris, carol } = devices;
    const id = await anna.insert({ text, state: 'new' }, { entity });
    for (const name of names) await exchange(name);
    await anna.update(id, { state: 'ready' });
    await boris.update(id, { state: 'refused' });
    await carol.update(id, { state: 'late' });
    for (const name of names) await exchange(name);
    // The node keeps its budget, and who came later sees both versions
    assert.equal((await node.get(id)).state, 'ready', entity);
    assert.deepEqual(await statesOf(boris, id), ['ready', 'refused'], entity);
    assert.deepEqual(await statesOf(carol, id), ['late', 'ready'], entity);
    // What the node gets next takes the place of what it had
    await anna.update(id, { state: 'done' });
    await exchange('anna');
    await exchange('boris');
    assert.deepEqual(await statesOf(boris, id), ['done', 'refused'], entity);
    const { key } = await boris.conflict(id);
    const value = { text, state: 'agreed' };
    assert.ok(await boris.resolve(id, { key, strategy: 'manual', value }));
    await exchange('boris');
    await exchange('anna');
    assert.equal((await node.get(id)).state, 'agreed', entity);
    assert.equal((await anna.get(id)).state, 'agreed', entity);
    const left = await boris.sync.refused();
    assert.deepEqual(left.items, [], entity);
    await exchange('carol');
    assert.deepEqual(await statesOf(carol, id), ['agreed', 'late'], entity);
  }
});

test('an uplink adds no more than a page to the versions', async (t) => {
  const { node, devices } = await team(t, ['anna', 'boris', 'carol']);
  const { anna, boris, carol } = devices;
  const id = await anna.insert({ text, state: 'new' }, { entity: 'Report' });
  await move(anna, boris);
  await move(anna, carol);
  await move(anna, node);
  await anna.update(id, { state: 'a' });
  await boris.update(id, { state: 'b' });
  await carol.update(id, { state: 'c' });
  const pull = { pull: true };
  await move(carol, boris, pull);
  assert.deepEqual(await statesOf(boris, id), ['b', 'c']);
  // An honest uplink offers what it offered before, or what follows it
  const before = await boris.metadata(id);
  const message = await messageOf(anna, id, access);
  const over = { code: 'ELIMIT' };
  const receiving = boris.sync.importPage([message], { access, ...pull });
  await assert.rejects(receiving, over);
  assert.deepEqual(await boris.metadata(id), before);
  // Without a pull nobody gets above the page
  await move(carol, node);
  await assert.rejects(move(boris, node), over);
  await assert.rejects(move(anna, node), over);
});

test('only the uplink of a device goes above the page', async (t) => {
  const { devices } = await team(t, ['anna', 'boris']);
  const { anna, boris } = devices;
  const id = await anna.insert({ text, state: 'new' }, { entity: 'Report' });
  await move(anna, boris);
  await anna.update(id, { state: 'a' });
  await boris.update(id, { state: 'b' });
  const { units, permissions, service } = serveStorage(anna);
  t.after(() => service.close());
  const socket = new Connection(units);
  socket.open();
  const token = permissions.grant(rules);
  const options = { token, peer: 'anna', mode: 'manual', access };
  const session = await boris.sync.exchange(socket, options);
  await session.run();
  await session.close();
  const { items } = await boris.sync.refused({ direction: 'pull' });
  assert.deepEqual(
    items.map((item) => item.code),
    ['ELIMIT'],
  );
  assert.equal((await boris.get(id)).state, 'b');
});

test('versions that come back after an eviction all count', async (t) => {
  const { devices } = await team(t, ['anna', 'boris']);
  const { anna, boris } = devices;
  const id = await anna.insert({ text, state: 'new' }, { entity: 'Report' });
  await move(anna, boris);
  await boris.update(id, { state: 'b' });
  const own = await messageOf(boris, id, access);
  await anna.update(id, { state: 'a' });
  await boris.evict(id, { remoteAvailable: () => true });
  await move(anna, boris, { pull: true });
  // Only the uplink says that boris has made this one
  const receiving = boris.sync.importPage([own], { access, pull: true });
  await assert.rejects(receiving, { code: 'ELIMIT' });
  assert.equal((await boris.get(id)).state, 'a');
});

test('what a node takes fits in a page with all signatures', async (t) => {
  const { node, devices } = await team(t, ['alice', 'boris', 'carol']);
  const { alice, boris, carol } = devices;
  let taken = 0;
  let refused = 0;
  // From one that fits beside the first to one that does not
  for (let length = 272000; length <= 273600; length += 200) {
    const entity = 'Signed';
    const id = await alice.insert({ text: '', state: 'new' }, { entity });
    const only = async (from, to) => {
      const message = await messageOf(from, id, access);
      await to.sync.importPage([message], { access });
    };
    await only(alice, boris);
    await alice.update(id, { text: 'a'.repeat(250000) });
    await boris.update(id, { text: 'b'.repeat(length) });
    await only(alice, node);
    try {
      await only(boris, node);
      taken++;
    } catch (error) {
      assert.equal(error.code, 'ELIMIT');
      refused++;
    }
    await only(node, carol);
    assert.deepEqual(await carol.heads(id), await node.heads(id));
  }
  assert.ok(taken > 0);
  assert.ok(refused > 0);
});
