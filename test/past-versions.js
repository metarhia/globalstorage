'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { open, Permissions, createMemoryFiles, generateKeys } = require('..');
const { nodeFolder } = require('./utils/layout.js');
const { isDigest } = require('../lib/format.js');
const { Connection, serveStorage } = require('./utils/metacom.js');

const rules = [{ read: true, write: true, delete: true }];
const access = Permissions.local(rules);
const RETENTIONS = [
  { retention: 'state' },
  { retention: 'compact' },
  { retention: 'bounded', bounds: { count: 2 } },
];
const schemaOf = (options) => ({
  entities: { Doc: { strategy: 'versioned', sync: 'history', ...options } },
});
const entity = 'Doc';

const storedNodes = async (files, id) => {
  const names = await files.list(nodeFolder(id));
  return names.map((name) => name.slice(0, -5)).filter(isDigest);
};

// A node and a device that has pushed one record to it
const pair = async (t, retention, options = {}) => {
  const schema = schemaOf(retention);
  const { validate, ...rest } = options;
  const node = await open({ ...rest, memory: true, schema, validate });
  const raw = createMemoryFiles();
  const files = { ...raw, close: async () => {} };
  const device = await open({ ...rest, files, schema });
  const { units, permissions, service } = serveStorage(node);
  t.after(async () => {
    await device.close();
    await service.close();
    await node.close();
  });
  const exchange = async (db = device) => {
    const socket = new Connection(units);
    const token = permissions.grant(rules);
    socket.open();
    const peer = 'node';
    await db.sync.attach(socket, { access, token, peer, mode: 'manual' });
    await db.sync.sync();
    await db.sync.detach();
  };
  const id = await device.insert({ n: 0, by: 'device' }, { entity });
  await exchange();
  return { node, device, files, exchange, id };
};

// The node goes on and no longer has what the device knows
const goOn = async (db, id, count = 6) => {
  for (let n = 1; n <= count; n++) await db.update(id, { n, by: 'node' });
  await db.compact(id);
};

test('a version the node has had does not come back', async (t) => {
  for (const retention of RETENTIONS) {
    const name = retention.retention;
    const { node, device, files, exchange, id } = await pair(t, retention);
    await goOn(node, id);
    await exchange();
    const heads = await node.heads(id);
    assert.equal(heads.length, 1, name);
    assert.deepEqual(await device.heads(id), heads, name);
    assert.deepEqual(await device.get(id), { n: 6, by: 'node' }, name);
    assert.equal(await device.conflict(id), null, name);
    // Nor does it stay on the disk once the node has the new state
    await exchange();
    await device.retain();
    const { order } = await device.describeHistory(id);
    const stored = await storedNodes(files, id);
    assert.deepEqual(stored.sort(), order.toSorted(), name);
    assert.deepEqual(await node.heads(id), heads, name);
    // The two go on together
    await device.update(id, { by: 'both' });
    await exchange();
    assert.deepEqual(await node.get(id), { n: 6, by: 'both' }, name);
  }
});

test('a deletion on either side ends the old version', async (t) => {
  for (const retention of RETENTIONS) {
    const name = retention.retention;
    const { node, device, exchange, id } = await pair(t, retention);
    await goOn(node, id);
    await node.delete(id);
    await node.compact(id);
    await exchange();
    assert.equal(await device.get(id), null, name);
    assert.deepEqual(await device.heads(id), await node.heads(id), name);
    // The device deletes, the node hears of it and the record begins again
    const own = await device.insert({ n: 0 }, { entity });
    await exchange();
    await device.delete(own);
    await exchange();
    await node.set(own, { n: 1 });
    await goOn(node, own);
    await exchange();
    assert.deepEqual(await device.get(own), { n: 6, by: 'node' }, name);
    assert.deepEqual(await node.heads(own), await device.heads(own), name);
  }
});

test('an edit the node has not had still conflicts', async (t) => {
  for (const retention of RETENTIONS) {
    const name = retention.retention;
    const { node, device, exchange, id } = await pair(t, retention);
    await device.update(id, { by: 'offline' });
    await goOn(node, id);
    await exchange();
    const { heads } = await device.conflict(id);
    const authors = heads.map((head) => head.value.by).sort();
    assert.deepEqual(authors, ['node', 'offline'], name);
    assert.deepEqual(await node.heads(id), await device.heads(id), name);
  }
});

test('a resolved conflict does not come back', async (t) => {
  for (const retention of RETENTIONS) {
    const name = retention.retention;
    const { node, device, exchange, id } = await pair(t, retention);
    await device.update(id, { by: 'offline' });
    await goOn(node, id);
    await exchange();
    assert.equal((await device.heads(id)).length, 2, name);
    const { key } = await node.conflict(id);
    const value = { n: 7, by: 'agreed' };
    assert.ok(await node.resolve(id, { key, strategy: 'manual', value }));
    await goOn(node, id);
    await exchange();
    assert.deepEqual(await device.heads(id), await node.heads(id), name);
    assert.deepEqual(await device.get(id), { n: 6, by: 'node' }, name);
  }
});

test('old versions go together, linked to the new ones or not', async (t) => {
  for (const retention of RETENTIONS) {
    const name = retention.retention;
    const { node, device, exchange, id } = await pair(t, retention);
    await device.update(id, { by: 'offline' });
    await goOn(node, id);
    await exchange();
    const [left, right] = await node.heads(id);
    // One step after the first version, several after the second
    const write = async (parent, n) => {
      const before = await node.heads(id);
      await node.set(id, { n }, { parents: [parent] });
      const after = await node.heads(id);
      return after.find((hash) => !before.includes(hash));
    };
    await write(left, 10);
    let last = right;
    for (let n = 20; n < 26; n++) last = await write(last, n);
    await node.compact(id);
    await exchange();
    const heads = await node.heads(id);
    assert.equal(heads.length, 2, name);
    assert.deepEqual(await device.heads(id), heads, name);
  }
});

test('a version the node refused is not taken for its past', async (t) => {
  const [retention] = RETENTIONS;
  for (const isDismissed of [false, true]) {
    const state = { strict: true };
    const validate = (name, data) => !(state.strict && data?.by === 'refused');
    const made = await pair(t, retention, { validate });
    const { node, device, exchange, id } = made;
    // Only the node has the validator
    await device.close();
    const { files } = made;
    const again = await open({ files, schema: schemaOf(retention) });
    t.after(() => again.close());
    await again.update(id, { by: 'refused' });
    await exchange(again);
    const { items } = await again.sync.refused({ direction: 'push' });
    assert.equal(items.length, 1);
    if (isDismissed) {
      await again.sync.dismiss(id, 'push');
      const left = await again.sync.refused({ direction: 'push' });
      assert.deepEqual(left.items, []);
    }
    await goOn(node, id);
    state.strict = false;
    await exchange(again);
    const { heads } = await again.conflict(id);
    const authors = heads.map((head) => head.value.by).sort();
    assert.deepEqual(authors, ['node', 'refused'], `${isDismissed}`);
  }
});

test('a signed version goes only under a signature', async (t) => {
  const keys = await generateKeys('sign');
  const signer = { keyId: 'person', ...keys };
  const resolveSigner = () => keys.publicKey;
  for (const sign of ['required', 'optional']) {
    const retention = { retention: 'state', sign };
    const options = { signer, resolveSigner };
    const made = await pair(t, retention, options);
    const { node, device, exchange, id } = made;
    if (sign === 'optional') {
      await device.update(id, { by: 'device' }, { sign: true });
      await exchange();
    }
    const [own] = await device.heads(id);
    await goOn(node, id);
    await exchange();
    // Nothing the node says proves that its version follows this one
    const heads = await device.heads(id);
    assert.equal(heads.length, 2, sign);
    assert.ok(heads.includes(own), sign);
  }
});

test('an edit begun on the old version conflicts at its save', async (t) => {
  for (const retention of RETENTIONS) {
    const name = retention.retention;
    const { node, device, files, exchange, id } = await pair(t, retention);
    const { session: edit } = await device.edit(id);
    await goOn(node, id);
    await exchange();
    await exchange();
    await device.retain();
    assert.equal((await device.heads(id)).length, 1, name);
    await device.update(id, { by: 'editor' }, { edit });
    const { heads } = await device.conflict(id);
    const values = heads.map(({ value }) => `${value.by} ${value.n}`);
    assert.deepEqual(values.sort(), ['editor 0', 'node 6'], name);
    await exchange();
    assert.deepEqual(await node.heads(id), await device.heads(id), name);
    // Without a save the old version goes after the session
    const other = await device.insert({ n: 0 }, { entity });
    await exchange();
    const session = await device.edit(other);
    await goOn(node, other);
    await exchange();
    await exchange();
    await device.retain();
    await session.release();
    await device.retain();
    const { order } = await device.describeHistory(other);
    const stored = await storedNodes(files, other);
    assert.deepEqual(stored.sort(), order.toSorted(), name);
  }
});
