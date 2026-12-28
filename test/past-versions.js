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

const names = ({ heads }) => heads.map((head) => head.value.by).sort();

// A node and a device that has pushed one record to it
const pair = async (t, retention, options = {}) => {
  const schema = schemaOf(retention);
  const { validate, ...rest } = options;
  const node = await open({ ...rest, memory: true, schema, validate });
  const raw = createMemoryFiles();
  const files = { ...raw, close: async () => {} };
  // Nothing the device writes after a stop reaches its files
  let isStopped = false;
  const stop = () => {
    isStopped = true;
  };
  const write = async (...args) => {
    if (!isStopped) await raw.write(...args);
  };
  const device = await open({ ...rest, files: { ...files, write }, schema });
  const { units, permissions, service } = serveStorage(node);
  t.after(async () => {
    await device.close();
    await service.close();
    await node.close();
  });
  const attach = async (db, direction) => {
    const socket = new Connection(units);
    const token = permissions.grant(rules);
    socket.open();
    const peer = 'node';
    const options = { access, token, peer, direction, mode: 'manual' };
    await db.sync.attach(socket, options);
    return socket;
  };
  const exchange = async (db = device) => {
    await attach(db);
    await db.sync.sync();
    await db.sync.detach();
  };
  // The pull passes, and the connection breaks before the push
  const pull = async (db = device, onBreak = () => {}) => {
    const socket = await attach(db);
    socket.api.globalstorage.importPage = async () => {
      onBreak();
      throw Object.assign(new Error('Broken'), { code: 'EBROKEN' });
    };
    await assert.rejects(db.sync.sync(), { code: 'EBROKEN' });
    await db.sync.detach();
  };
  const id = await device.insert({ n: 0, by: 'device' }, { entity });
  await exchange();
  return { node, device, files, attach, exchange, pull, stop, id };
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

test('a version that the node gave does not go back to it', async (t) => {
  for (const retention of RETENTIONS) {
    const name = retention.retention;
    const { node, device, exchange, pull, id } = await pair(t, retention);
    await node.update(id, { by: 'old' });
    await pull();
    assert.deepEqual(await device.get(id), { n: 0, by: 'old' }, name);
    await goOn(node, id);
    await exchange();
    const heads = await node.heads(id);
    assert.equal(heads.length, 1, name);
    assert.deepEqual(await device.heads(id), heads, name);
    assert.deepEqual(await device.get(id), { n: 6, by: 'node' }, name);
  }
});

test('an unsent edit stays when the version beside it goes', async (t) => {
  for (const retention of RETENTIONS) {
    for (const isReopened of [false, true]) {
      const name = `${retention.retention} ${isReopened}`;
      const made = await pair(t, retention);
      const { node, files, exchange, pull, id } = made;
      let { device } = made;
      await device.update(id, { by: 'offline' });
      await node.update(id, { by: 'old' });
      await pull();
      const both = ['offline', 'old'];
      assert.deepEqual(names(await device.conflict(id)), both, name);
      if (isReopened) {
        await device.close();
        device = await open({ files, schema: schemaOf(retention) });
        t.after(() => device.close());
      }
      await goOn(node, id);
      await exchange(device);
      const left = ['node', 'offline'];
      assert.deepEqual(names(await device.conflict(id)), left, name);
      assert.deepEqual(await node.heads(id), await device.heads(id), name);
    }
  }
});

// The state of the one session that a device has with the node
const sessionState = async (files) => {
  const [name] = await files.list('sync');
  const read = async () => JSON.parse(await files.read('sync', name));
  const write = (state) => files.write('sync', name, JSON.stringify(state));
  return { read, write };
};

test('idle cycles save the time periodically and on detach', async (t) => {
  const start = Date.now();
  t.mock.timers.enable({ apis: ['Date'], now: start });
  const retention = RETENTIONS[0];
  const { attach, node, id } = await pair(t, retention);
  for (const direction of ['pull', 'push', 'both']) {
    const raw = createMemoryFiles();
    let writes = 0;
    const write = async (folder, ...args) => {
      if (folder === 'sync') writes++;
      await raw.write(folder, ...args);
    };
    const files = { ...raw, write };
    const local = await open({ files, schema: schemaOf(retention) });
    t.after(() => local.close());
    const connect = () => attach(local, direction);
    await connect();
    await local.sync.sync();
    const state = await sessionState(files);
    const saved = await state.read();
    if (direction === 'pull') {
      assert.deepEqual(saved.offered, [[id, await node.heads(id)]]);
    }
    writes = 0;
    const now = saved.synced;
    for (const delay of [1, 5000, 59999]) {
      t.mock.timers.setTime(now + delay);
      await local.sync.sync();
    }
    assert.equal(writes, 0, direction);
    t.mock.timers.setTime(now + 60000);
    await local.sync.sync();
    assert.equal(writes, 1, direction);
    assert.deepEqual(await state.read(), { ...saved, synced: now + 60000 });
    t.mock.timers.setTime(now + 65000);
    await local.sync.sync();
    await local.sync.detach();
    assert.equal(writes, 2, direction);
    assert.deepEqual(await state.read(), { ...saved, synced: now + 65000 });
    await connect();
    await local.sync.sync();
    assert.equal(writes, 2, direction);
    await local.sync.detach();
  }
});

test('what the node gave is kept until a complete push', async (t) => {
  const [retention] = RETENTIONS;
  const { node, device, files, exchange, pull, id } = await pair(t, retention);
  const state = await sessionState(files);
  assert.equal((await state.read()).offered, undefined);
  await device.update(id, { by: 'offline' });
  await node.update(id, { by: 'old' });
  const other = await node.insert({ by: 'old' }, { entity });
  const [old] = await node.heads(id);
  await pull();
  const { offered } = await state.read();
  const given = [
    [id, [old]],
    [other, await node.heads(other)],
  ];
  assert.deepEqual(new Map(offered), new Map(given));
  // Competing heads stay in it until they are one
  await exchange();
  const heads = await device.heads(id);
  assert.equal(heads.length, 2);
  assert.deepEqual((await state.read()).offered, [[id, heads]]);
  const { key } = await node.conflict(id);
  const value = { by: 'agreed' };
  await node.resolve(id, { key, strategy: 'manual', value });
  await exchange();
  assert.equal((await state.read()).offered, undefined);
});

// The device edits one head of a conflict that both sides have, and the node
// ends the conflict
test('an edit of one head does not keep the other', async (t) => {
  for (const retention of RETENTIONS) {
    for (const by of ['offline', 'old']) {
      for (const count of [1, 2]) {
        const name = `${retention.retention} ${by} ${count}`;
        const { node, device, exchange, id } = await pair(t, retention);
        await device.update(id, { by: 'offline' });
        await node.update(id, { by: 'old' });
        for (let i = 0; i < count; i++) await exchange();
        const { heads } = await device.conflict(id);
        const edited = heads.find(({ value }) => value.by === by);
        const parents = [edited.revision];
        await device.set(id, { n: 0, by: 'edit' }, { parents });
        const { key } = await node.conflict(id);
        const value = { n: 0, by: 'agreed' };
        await node.resolve(id, { key, strategy: 'manual', value });
        await goOn(node, id);
        await exchange();
        const left = ['edit', 'node'];
        assert.deepEqual(names(await device.conflict(id)), left, name);
        assert.deepEqual(await node.heads(id), await device.heads(id), name);
      }
    }
  }
});

test('a pulled conflict goes also beside an edit of one head', async (t) => {
  for (const retention of RETENTIONS) {
    const name = retention.retention;
    const { node, device, exchange, id } = await pair(t, retention);
    const colleague = await open({ memory: true, schema: schemaOf(retention) });
    t.after(() => colleague.close());
    await exchange(colleague);
    await colleague.update(id, { by: 'left' });
    await node.update(id, { by: 'right' });
    await exchange(colleague);
    await exchange();
    const { heads } = await device.conflict(id);
    const edited = [heads[0].revision];
    await device.set(id, { by: 'edit' }, { parents: edited });
    const { key } = await node.conflict(id);
    const value = { n: 0, by: 'agreed' };
    await node.resolve(id, { key, strategy: 'manual', value });
    await goOn(node, id);
    await exchange();
    const left = ['edit', 'node'];
    assert.deepEqual(names(await device.conflict(id)), left, name);
    assert.deepEqual(await node.heads(id), await device.heads(id), name);
  }
});

test('what was pulled is known after a stop behind the pull', async (t) => {
  for (const retention of RETENTIONS) {
    for (const isEdited of [false, true]) {
      const name = `${retention.retention} ${isEdited}`;
      const made = await pair(t, retention);
      const { node, device, files, exchange, pull, stop, id } = made;
      if (isEdited) await device.update(id, { by: 'offline' });
      await node.update(id, { by: 'old' });
      await pull(device, stop);
      await device.close();
      const again = await open({ files, schema: schemaOf(retention) });
      t.after(() => again.close());
      await goOn(node, id);
      await exchange(again);
      const heads = await again.heads(id);
      assert.equal(heads.length, isEdited ? 2 : 1, name);
      if (isEdited) {
        const left = ['node', 'offline'];
        assert.deepEqual(names(await again.conflict(id)), left, name);
      }
      assert.deepEqual(await node.heads(id), heads, name);
    }
  }
});

test('a stopped pull remembers what each completed page gave', async (t) => {
  for (const isEdited of [false, true]) {
    const retention = RETENTIONS[0];
    const made = await pair(t, retention);
    const { node, device, files, exchange, attach, stop, id } = made;
    if (isEdited) await device.update(id, { by: 'offline' });
    await node.update(id, { by: 'old' });
    for (let n = 1; n <= 4; n++) await node.insert({ n }, { entity });
    const socket = await attach(device);
    const api = socket.api.globalstorage;
    const read = api.exportPage;
    const state = await sessionState(files);
    let pages = 0;
    api.exportPage = async (args, options) => {
      if (pages === 3) {
        stop();
        throw Object.assign(new Error('Broken'), { code: 'EBROKEN' });
      }
      const page = await read({ ...args, limit: 1 }, options);
      if (page.records.length) pages++;
      return page;
    };
    await assert.rejects(device.sync.sync(), { code: 'EBROKEN' });
    await device.close();
    const saved = await state.read();
    if (isEdited) {
      assert.deepEqual(new Map(saved.offered).get(id), await node.heads(id));
    }
    const again = await open({ files, schema: schemaOf(retention) });
    t.after(() => again.close());
    await goOn(node, id);
    await exchange(again);
    assert.equal((await again.heads(id)).length, isEdited ? 2 : 1);
    if (isEdited) {
      assert.deepEqual(names(await again.conflict(id)), ['node', 'offline']);
    }
    assert.deepEqual(await node.heads(id), await again.heads(id));
  }
});

test('a pull checkpoints the offered heads once per page', async (t) => {
  const retention = RETENTIONS[0];
  const { node, attach } = await pair(t, retention);
  for (let n = 1; n <= 3; n++) await node.insert({ n }, { entity });
  const raw = createMemoryFiles();
  const checkpoints = [];
  const write = async (folder, name, text, options) => {
    if (folder === 'sync') checkpoints.push(text);
    return raw.write(folder, name, text, options);
  };
  const files = { ...raw, write };
  const device = await open({ files, schema: schemaOf(retention) });
  t.after(() => device.close());
  const socket = await attach(device, 'pull');
  const api = socket.api.globalstorage;
  const read = api.exportPage;
  api.exportPage = (args, options) => read({ ...args, limit: 1 }, options);
  checkpoints.length = 0;
  await device.sync.sync();
  const lists = checkpoints.filter((text) => JSON.parse(text).offered);
  const counts = lists.map((text) => JSON.parse(text).offered.length);
  assert.deepEqual(counts, [1, 2, 3, 4, 4]);
  const sizes = lists.map((text) => Buffer.byteLength(text));
  t.diagnostic(`Checkpoint sizes in bytes: ${sizes.join(', ')}`);
  assert.ok(sizes.every((bytes) => bytes < 2048));
  checkpoints.length = 0;
  await device.sync.sync();
  assert.equal(checkpoints.length, 0);
});

test('a damaged list of given versions counts as none', async (t) => {
  const [retention] = RETENTIONS;
  const alien = 'f'.repeat(64);
  const damage = [
    () => 'text',
    () => ({ length: 1 }),
    ([[id]]) => [[id]],
    ([[id]]) => [[id, []]],
    ([[id]]) => [[id, ['text']]],
    ([[id, heads]]) => [[id, [...heads, ...heads]]],
    ([entry]) => [entry, [7, entry[1]]],
    ([entry]) => new Array(1025).fill(entry),
    // Well formed, but no head of the record
    ([[id]]) => [[id, [alien]]],
  ];
  for (const change of damage) {
    const name = change.toString();
    const made = await pair(t, retention);
    const { node, device, files, exchange, pull, id } = made;
    await device.update(id, { by: 'offline' });
    await node.update(id, { by: 'old' });
    await pull();
    const state = await sessionState(files);
    const saved = await state.read();
    await state.write({ ...saved, offered: change(saved.offered) });
    await goOn(node, id);
    await exchange();
    const all = ['node', 'offline', 'old'];
    assert.deepEqual(names(await device.conflict(id)), all, name);
    assert.deepEqual(await node.heads(id), await device.heads(id), name);
  }
});

test('versions beyond the bound of the list stay as edits', async (t) => {
  const [retention] = RETENTIONS;
  const { node, device, files, exchange, pull, id } = await pair(t, retention);
  await device.update(id, { by: 'offline' });
  const ids = [];
  for (let n = 0; n < 1026; n++) {
    ids.push(await node.insert({ n, by: 'old' }, { entity }));
  }
  await pull();
  const state = await sessionState(files);
  const { offered } = await state.read();
  assert.equal(new Map(offered).size, 1024);
  const kept = new Set(offered.map(([given]) => given));
  const forgotten = ids.filter((given) => !kept.has(given));
  assert.equal(forgotten.length, 2);
  const [last] = offered.at(-1);
  for (const given of [...forgotten, last]) await goOn(node, given);
  await exchange();
  assert.equal((await device.heads(last)).length, 1);
  for (const given of forgotten) {
    assert.deepEqual(names(await device.conflict(given)), ['node', 'old']);
    assert.deepEqual(await node.heads(given), await device.heads(given));
  }
});

test('what the node has taken is known after a restart', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  for (const retention of RETENTIONS) {
    const name = retention.retention;
    const made = await pair(t, retention);
    const { node, device, files, attach, exchange, stop, id } = made;
    // The clock stands still and the position is written once a minute, so the
    // stop leaves the last push in the state of the session alone
    await device.update(id, { by: 'device again' });
    await attach(device);
    await device.sync.sync();
    stop();
    await device.close();
    const again = await open({ files, schema: schemaOf(retention) });
    t.after(() => again.close());
    await goOn(node, id);
    await exchange(again);
    const heads = await node.heads(id);
    assert.equal(heads.length, 1, name);
    assert.deepEqual(await again.heads(id), heads, name);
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
