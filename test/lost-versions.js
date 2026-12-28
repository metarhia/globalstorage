'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fsp = require('node:fs/promises');
const path = require('node:path');

const { open, Permissions, createMemoryFiles, createUuid } = require('..');
const { Connection, serveStorage } = require('./utils/metacom.js');
const { useTemp } = require('./utils/temp.js');

const rules = [{ read: true, write: true, delete: true }];
const access = Permissions.local(rules);
const RETENTIONS = [
  { retention: 'full' },
  { retention: 'state' },
  { retention: 'compact' },
  { retention: 'bounded', bounds: { count: 2 } },
];
const schemaOf = (options) => ({
  entities: { Doc: { strategy: 'versioned', sync: 'history', ...options } },
});
const entity = 'Doc';

const connect = (permissions, units) => {
  const socket = new Connection(units);
  const token = permissions.grant(rules);
  socket.open();
  return { socket, token };
};

// One session with the node; a new one is approved first
const exchangeWith = async (node, db, options = {}) => {
  const { units, permissions, service } = serveStorage(node);
  const attach = async () => {
    const { socket, token } = connect(permissions, units);
    const settings = { access, token, peer: 'node', mode: 'manual' };
    return db.sync.attach(socket, { ...settings, ...options });
  };
  const session = await attach();
  if (session.status === 'suspended') {
    await db.sync.recover({ approve: true, replica: node.replica });
    await db.sync.detach();
    await attach();
  }
  await db.sync.sync();
  await db.sync.detach();
  await service.close();
};

const sessionWith = async (node, db, options = {}) => {
  const { units, permissions, service } = serveStorage(node);
  const { socket, token } = connect(permissions, units);
  const settings = { access, token, peer: 'node', mode: 'manual' };
  await db.sync.attach(socket, { ...settings, ...options });
  const end = async () => {
    await db.sync.detach();
    await service.close();
  };
  return { socket, end };
};

// The pull passes, and the connection breaks before the push. The node makes
// its changes after a whole cycle of the session, which saves more by itself
const pullFrom = async (node, db, change = null) => {
  const { socket, end } = await sessionWith(node, db);
  if (change) {
    await db.sync.sync();
    await change();
  }
  socket.api.globalstorage.importPage = async () => {
    throw new Error('Broken');
  };
  await assert.rejects(db.sync.sync(), { message: 'Broken' });
  await end();
};

const authorsOf = async (db, id) => {
  const conflict = await db.conflict(id);
  if (!conflict) return [(await db.get(id)).by];
  return conflict.heads.map((head) => head.value.by).sort();
};

const goOn = async (db, id, count = 6) => {
  for (let n = 1; n <= count; n++) await db.update(id, { n, by: 'node' });
  await db.compact(id);
};

test('an edit that the restored node lost comes back to it', async (t) => {
  for (const retention of RETENTIONS) {
    const name = retention.retention;
    const root = await useTemp(t);
    const schema = schemaOf(retention);
    const device = await open({ memory: true, schema });
    const colleague = await open({ memory: true, schema });
    t.after(() => Promise.all([device.close(), colleague.close()]));
    const first = await open({ path: path.join(root, 'node'), schema });
    const id = await device.insert({ n: 0, by: 'start' }, { entity });
    await exchangeWith(first, device);
    await exchangeWith(first, colleague);
    await first.close();
    const copy = path.join(root, 'copy');
    await fsp.cp(path.join(root, 'node'), copy, { recursive: true });
    const lost = await open({ path: path.join(root, 'node'), schema });
    await device.update(id, { by: 'device' });
    await exchangeWith(lost, device);
    await lost.close();
    // The colleague brings the restored node past the position it had
    const node = await open({ path: copy, schema });
    t.after(() => node.close());
    await colleague.update(id, { by: 'colleague' });
    await exchangeWith(node, colleague);
    await exchangeWith(node, device);
    const both = ['colleague', 'device'];
    assert.deepEqual(await authorsOf(device, id), both, name);
    await exchangeWith(node, device);
    assert.deepEqual(await authorsOf(node, id), both, name);
  }
});

test('an edit of a record that the node evicted stays', async (t) => {
  for (const retention of RETENTIONS) {
    const name = retention.retention;
    const settings = { memory: true, schema: schemaOf(retention) };
    const node = await open(settings);
    const device = await open(settings);
    const colleague = await open(settings);
    t.after(() =>
      Promise.all([node.close(), device.close(), colleague.close()]),
    );
    const id = await device.insert({ n: 0, by: 'start' }, { entity });
    await exchangeWith(node, device);
    await exchangeWith(node, colleague);
    await device.update(id, { by: 'device' });
    await exchangeWith(node, device);
    await colleague.update(id, { by: 'colleague' });
    await node.evict(id, { remoteAvailable: () => true });
    await exchangeWith(node, colleague);
    await exchangeWith(node, device);
    const authors = await authorsOf(device, id);
    assert.deepEqual(authors, ['colleague', 'device'], name);
  }
});

// Its new replica id tells a restored copy from the node it was
test('a copy opened as restored takes nothing as its past', async (t) => {
  for (const retention of RETENTIONS) {
    const name = retention.retention;
    const root = await useTemp(t);
    const schema = schemaOf(retention);
    const device = await open({ memory: true, schema });
    t.after(() => device.close());
    const first = await open({ path: path.join(root, 'node'), schema });
    const id = await device.insert({ n: 0, by: 'start' }, { entity });
    await exchangeWith(first, device);
    await first.close();
    const copy = path.join(root, 'copy');
    await fsp.cp(path.join(root, 'node'), copy, { recursive: true });
    const lost = await open({ path: path.join(root, 'node'), schema });
    await device.update(id, { by: 'device' });
    await exchangeWith(lost, device);
    await lost.close();
    const node = await open({ path: copy, schema, restored: true });
    t.after(() => node.close());
    await goOn(node, id);
    await exchangeWith(node, device);
    assert.deepEqual(await authorsOf(device, id), ['device', 'node'], name);
  }
});

// The device holds the version of the lost node beside an edit of its own
test('what the restored node gave and lost comes back to it', async (t) => {
  const names = RETENTIONS.map(({ retention }) => retention);
  const cases = names.flatMap((name) => [
    [name, false],
    [name, true],
  ]);
  for (const [name, restored] of cases) {
    const label = `${name} ${restored}`;
    const root = await useTemp(t);
    const schema = schemaOf(RETENTIONS[names.indexOf(name)]);
    const device = await open({ memory: true, schema });
    t.after(() => device.close());
    const first = await open({ path: path.join(root, 'node'), schema });
    const id = await device.insert({ n: 0, by: 'start' }, { entity });
    await exchangeWith(first, device);
    await first.close();
    const copy = path.join(root, 'copy');
    await fsp.cp(path.join(root, 'node'), copy, { recursive: true });
    const lost = await open({ path: path.join(root, 'node'), schema });
    await device.update(id, { by: 'device' });
    await lost.update(id, { by: 'lost' });
    await pullFrom(lost, device);
    await lost.close();
    assert.deepEqual(await authorsOf(device, id), ['device', 'lost'], label);
    const node = await open({ path: copy, schema, restored });
    t.after(() => node.close());
    if (restored) {
      await goOn(node, id);
    } else {
      // Past the position it had, with a history that is not cut above
      await node.update(id, { by: 'node' });
      for (let n = 0; n < 4; n++) await node.insert({ n }, { entity });
    }
    await exchangeWith(node, device);
    // The device had read the position of the node's edit before
    await exchangeWith(node, device);
    const all = ['device', 'lost', 'node'];
    assert.deepEqual(await authorsOf(device, id), all, label);
    assert.deepEqual(await authorsOf(node, id), all, label);
  }
});

// The copy ends before what the device pulled, so the device knows it by the
// position that it wrote with the pull
test('a node behind the last pull is not believed', async (t) => {
  for (const retention of RETENTIONS) {
    const name = retention.retention;
    const root = await useTemp(t);
    const schema = schemaOf(retention);
    const files = { ...createMemoryFiles(), close: async () => {} };
    const device = await open({ files, schema });
    t.after(() => device.close());
    const first = await open({ path: path.join(root, 'node'), schema });
    const id = await device.insert({ n: 0, by: 'start' }, { entity });
    await exchangeWith(first, device);
    await first.close();
    const copy = path.join(root, 'copy');
    await fsp.cp(path.join(root, 'node'), copy, { recursive: true });
    const lost = await open({ path: path.join(root, 'node'), schema });
    await pullFrom(lost, device, async () => {
      for (let n = 0; n < 20; n++) await lost.insert({ n }, { entity });
      await lost.update(id, { by: 'lost' });
    });
    await lost.close();
    await device.close();
    const again = await open({ files, schema });
    t.after(() => again.close());
    const node = await open({ path: copy, schema });
    t.after(() => node.close());
    await goOn(node, id);
    await exchangeWith(node, again);
    assert.deepEqual(await authorsOf(again, id), ['lost', 'node'], name);
    assert.deepEqual(await authorsOf(node, id), ['lost', 'node'], name);
  }
});

// The device stops at its first write of the state or of the position, after a
// push or a pull that the copy of the node does not have
test('a stop between the state and the position loses no edit', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const cases = ['sync', 'replicas'].flatMap((folder) => [
    [folder, false],
    [folder, true],
  ]);
  for (const [folder, isPulled] of cases) {
    const name = `${folder} ${isPulled}`;
    const root = await useTemp(t);
    const schema = schemaOf(RETENTIONS[1]);
    const raw = createMemoryFiles();
    let isWatched = false;
    let isStopped = false;
    const write = async (target, file, ...args) => {
      const isPosition = target === 'replicas' && file !== 'marks.json';
      const isProgress = target === 'sync' || isPosition;
      if (isWatched && isProgress && target === folder) isStopped = true;
      if (isStopped && isProgress) throw new Error('Stopped');
      return raw.write(target, file, ...args);
    };
    const files = { ...raw, write, close: async () => {} };
    const device = await open({ files, schema });
    t.after(() => device.close());
    device.on('error', () => {});
    const first = await open({ path: path.join(root, 'node'), schema });
    const id = await device.insert({ n: 0, by: 'start' }, { entity });
    await exchangeWith(first, device);
    await first.close();
    const copy = path.join(root, 'copy');
    await fsp.cp(path.join(root, 'node'), copy, { recursive: true });
    const lost = await open({ path: path.join(root, 'node'), schema });
    const { end } = await sessionWith(lost, device);
    await device.sync.sync();
    // More changes than the copy makes later
    const db = isPulled ? lost : device;
    for (let n = 0; n < 20; n++) await db.insert({ n }, { entity });
    await db.update(id, { by: 'edit' });
    // The position is written once a minute
    t.mock.timers.tick(61000);
    isWatched = true;
    // A position that is not written fails no cycle
    await device.sync.sync().catch(() => {});
    assert.ok(isStopped, name);
    await end();
    await lost.close();
    await device.close();
    const node = await open({ path: copy, schema });
    t.after(() => node.close());
    await goOn(node, id);
    const again = await open({ files: raw, schema });
    t.after(() => again.close());
    await exchangeWith(node, again);
    assert.deepEqual(await authorsOf(again, id), ['edit', 'node'], name);
    assert.deepEqual(await authorsOf(node, id), ['edit', 'node'], name);
  }
});

// The node refuses the edits, takes them later and goes back to a copy from
// between. The connection breaks before the last of them, or loses the answer
// to each, so that the device hears of an edit when the node has had it
test('the end of a refusal is no claim about a copy', async (t) => {
  const cases = [
    ['both', false],
    ['push', false],
    ['push', true],
  ];
  for (const [direction, isLost] of cases) {
    const name = `${direction} ${isLost}`;
    const root = await useTemp(t);
    const schema = schemaOf(RETENTIONS[1]);
    const device = await open({ memory: true, schema });
    t.after(() => device.close());
    const validate = (entityName, data) => data?.by !== 'device';
    const from = path.join(root, 'node');
    const strict = await open({ path: from, schema, validate });
    const ids = [];
    for (let n = 0; n < 12; n++) {
      ids.push(await device.insert({ n, by: 'start' }, { entity }));
    }
    await exchangeWith(strict, device);
    for (const id of ids) await device.update(id, { by: 'device' });
    await exchangeWith(strict, device);
    const refused = async () => {
      const { items } = await device.sync.refused({ direction: 'push' });
      return items.map((item) => item.id);
    };
    assert.equal((await refused()).length, 12, name);
    await strict.close();
    const copy = path.join(root, 'copy');
    await fsp.cp(from, copy, { recursive: true });
    const lost = await open({ path: from, schema });
    const taken = async () => {
      const records = await Promise.all(ids.map((id) => lost.get(id)));
      return records.filter(({ by }) => by === 'device').length;
    };
    while ((await refused()).length > 1) {
      const { socket, end } = await sessionWith(lost, device, { direction });
      const { globalstorage } = socket.api;
      const { importPage } = globalstorage;
      globalstorage.importPage = async (...args) => {
        const left = await refused();
        if (left.length === 1) throw new Error('Broken');
        const before = await taken();
        const answer = await importPage(...args);
        const after = await taken();
        if (isLost && after > before) throw new Error('Broken');
        return answer;
      };
      await assert.rejects(device.sync.sync(), { message: 'Broken' }, name);
      await end();
    }
    await lost.close();
    const left = await refused();
    const held = ids.find((id) => !left.includes(id));
    const node = await open({ path: copy, schema });
    t.after(() => node.close());
    await goOn(node, held);
    await exchangeWith(node, device);
    const both = ['device', 'node'];
    assert.deepEqual(await authorsOf(device, held), both, name);
    assert.deepEqual(await authorsOf(node, held), both, name);
  }
});

// The device has pushed an edit to the lost node, or pulled one beside its own
test('a reset that a stop cut short is not forgotten', async (t) => {
  // Before its first write a reset leaves the files as if no session had been
  const steps = ['replicas', 'sync again'];
  const cases = steps.flatMap((step) => [
    [step, false],
    [step, true],
  ]);
  for (const [step, isPulled] of cases) {
    const name = `${step} ${isPulled}`;
    const root = await useTemp(t);
    const schema = schemaOf(RETENTIONS[1]);
    const raw = createMemoryFiles();
    // The writes of the reset, up to the step at which the device stops
    const written = [];
    let isResetting = false;
    const write = async (folder, ...args) => {
      const isProgress = folder === 'sync' || folder === 'replicas';
      if (isResetting && isProgress) {
        const isAgain = folder === 'sync' && written.includes('replicas');
        written.push(isAgain ? 'sync again' : folder);
        if (written.includes(step)) throw new Error('Stopped');
      }
      return raw.write(folder, ...args);
    };
    const files = { ...raw, write, close: async () => {} };
    const device = await open({ files, schema });
    t.after(() => device.close());
    device.on('error', () => {});
    const first = await open({ path: path.join(root, 'node'), schema });
    const id = await device.insert({ n: 0, by: 'start' }, { entity });
    await exchangeWith(first, device);
    await first.close();
    const copy = path.join(root, 'copy');
    await fsp.cp(path.join(root, 'node'), copy, { recursive: true });
    const lost = await open({ path: path.join(root, 'node'), schema });
    await device.update(id, { by: 'device' });
    if (isPulled) {
      await lost.update(id, { by: 'lost' });
      await pullFrom(lost, device);
    } else {
      await exchangeWith(lost, device);
    }
    await lost.close();
    const node = await open({ path: copy, schema });
    t.after(() => node.close());
    isResetting = true;
    const verify = () => true;
    const stopped = exchangeWith(node, device, { verify });
    await assert.rejects(stopped, { message: 'Stopped' }, name);
    await device.close();
    assert.equal(written.at(-1), step, name);
    // The node grows past the position at which the device would know it
    await goOn(node, id);
    const again = await open({ files: raw, schema });
    t.after(() => again.close());
    await exchangeWith(node, again, { verify });
    const kept = isPulled ? ['device', 'lost', 'node'] : ['device', 'node'];
    assert.deepEqual(await authorsOf(again, id), kept, name);
    assert.deepEqual(await authorsOf(node, id), kept, name);
  }
});

test('a peer that is no uplink takes no version away', async (t) => {
  for (const retention of RETENTIONS) {
    const name = retention.retention;
    const settings = { memory: true, schema: schemaOf(retention) };
    const device = await open(settings);
    const peer = await open({ ...settings, schema: schemaOf(RETENTIONS[1]) });
    const { units, permissions, service } = serveStorage(peer);
    t.after(async () => {
      await device.close();
      await service.close();
      await peer.close();
    });
    const exchange = async () => {
      const { socket, token } = connect(permissions, units);
      const options = { access, token, peer: 'peer', mode: 'manual' };
      const session = await device.sync.exchange(socket, options);
      await session.run();
      await session.close();
    };
    const id = await device.insert({ n: 0, by: 'device' }, { entity });
    await exchange();
    // What it gave stays too, beside an edit and alone
    const other = await peer.insert({ n: 0, by: 'given' }, { entity });
    await exchange();
    await goOn(peer, id);
    await goOn(peer, other);
    await exchange();
    assert.deepEqual(await authorsOf(device, id), ['device', 'node'], name);
    assert.deepEqual(await authorsOf(device, other), ['given', 'node'], name);
  }
});

test('a new node has none of what the earlier acknowledged', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  for (const retention of RETENTIONS) {
    const name = retention.retention;
    const settings = { memory: true, schema: schemaOf(retention) };
    const node = await open(settings);
    const next = await open(settings);
    t.after(() => Promise.all([node.close(), next.close()]));
    const raw = createMemoryFiles();
    let isFailing = false;
    const write = async (folder, ...args) => {
      const isProgress = folder === 'replicas';
      if (isFailing && isProgress) throw new Error('Injected failure');
      return raw.write(folder, ...args);
    };
    const files = { ...raw, write, close: async () => {} };
    const { schema } = settings;
    const device = await open({ files, schema });
    const id = await device.insert({ n: 0, by: 'start' }, { entity });
    await exchangeWith(node, device);
    await exchangeWith(next, node);
    await device.update(id, { by: 'device' });
    // The position is written once a minute
    t.mock.timers.tick(61000);
    await exchangeWith(node, device);
    await goOn(next, id);
    // The reset of the progress fails, and the device stops there
    const { units, permissions, service } = serveStorage(next);
    const { socket, token } = connect(permissions, units);
    const options = { access, token, peer: 'node', mode: 'manual' };
    const session = await device.sync.attach(socket, options);
    assert.equal(session.reason, 'identity');
    isFailing = true;
    const { replica } = next;
    await device.sync.recover({ approve: true, replica }).catch(() => {});
    isFailing = false;
    await device.close();
    await service.close();
    const again = await open({ files: raw, schema });
    t.after(() => again.close());
    await exchangeWith(next, again);
    assert.deepEqual(await authorsOf(again, id), ['device', 'node'], name);
  }
});

test('what a peer takes is still refused by the node', async (t) => {
  const state = { strict: true };
  const validate = (name, data) => !(state.strict && data?.by === 'refused');
  for (const retention of RETENTIONS) {
    state.strict = true;
    const name = retention.retention;
    const settings = { memory: true, schema: schemaOf(retention) };
    const node = await open({ ...settings, validate });
    const peer = await open(settings);
    const device = await open(settings);
    const { units, permissions, service } = serveStorage(peer);
    t.after(async () => {
      await device.close();
      await service.close();
      await Promise.all([node.close(), peer.close()]);
    });
    const id = await device.insert({ n: 0, by: 'start' }, { entity });
    await exchangeWith(node, device);
    await device.update(id, { by: 'refused' });
    await exchangeWith(node, device);
    const { socket, token } = connect(permissions, units);
    const options = { access, token, peer: 'peer', mode: 'manual' };
    const session = await device.sync.exchange(socket, options);
    await session.run();
    await session.close();
    assert.equal((await peer.get(id)).by, 'refused');
    const { items } = await device.sync.refused({ direction: 'push' });
    assert.deepEqual(
      items.map((item) => item.peer),
      ['node'],
    );
    await goOn(node, id);
    await exchangeWith(node, device);
    assert.deepEqual(await authorsOf(device, id), ['node', 'refused'], name);
    state.strict = false;
    await exchangeWith(node, device);
    assert.deepEqual(await authorsOf(node, id), ['node', 'refused'], name);
  }
});

test('an edit that a session may not read is never offered', async (t) => {
  const filter = () => false;
  const blinds = [
    Permissions.local([{ entity: 'Other', read: true }]),
    Permissions.local(rules, { filter }),
  ];
  for (const blind of blinds) {
    for (const retention of RETENTIONS) {
      const name = retention.retention;
      const settings = { memory: true, schema: schemaOf(retention) };
      const node = await open(settings);
      const device = await open(settings);
      t.after(() => Promise.all([device.close(), node.close()]));
      const id = await device.insert({ n: 0, by: 'start' }, { entity });
      await exchangeWith(node, device);
      await device.update(id, { by: 'device' });
      await exchangeWith(node, device, { access: blind });
      await goOn(node, id);
      await exchangeWith(node, device);
      assert.deepEqual(await authorsOf(device, id), ['device', 'node'], name);
    }
  }
});

test('a peer acknowledges nothing in the name of the node', async (t) => {
  for (const retention of RETENTIONS) {
    const name = retention.retention;
    const settings = { memory: true, schema: schemaOf(retention) };
    const node = await open(settings);
    const peer = await open(settings);
    const device = await open(settings);
    const served = serveStorage(peer);
    t.after(async () => {
      await device.close();
      await served.service.close();
      await Promise.all([node.close(), peer.close()]);
    });
    const id = await device.insert({ n: 0, by: 'start' }, { entity });
    // Neither side has a name
    await exchangeWith(node, device, { peer: undefined });
    await device.update(id, { by: 'device' });
    const page = await node.sync.exportPage(null, { access });
    const ack = page.cursor;
    const methods = served.units.globalstorage;
    const units = {
      globalstorage: {
        ...methods,
        boundary: async () => ({ replica: node.replica, ...ack }),
        importPage: async (...args) => {
          const answer = await methods.importPage(...args);
          return { ...answer, ack };
        },
      },
    };
    const { socket, token } = connect(served.permissions, units);
    const options = { access, token, mode: 'manual', direction: 'push' };
    const session = await device.sync.exchange(socket, options);
    await session.run();
    await session.close();
    assert.equal((await peer.get(id)).by, 'device');
    await goOn(node, id);
    await exchangeWith(node, device, { peer: undefined });
    assert.deepEqual(await authorsOf(device, id), ['device', 'node'], name);
  }
});

test('a refusal outlives a session that may not read it', async (t) => {
  const [retention] = RETENTIONS;
  const state = { strict: true };
  const validate = (name, data) => !(state.strict && data?.by === 'refused');
  const schema = schemaOf(retention);
  const node = await open({ memory: true, schema, validate });
  const device = await open({ memory: true, schema });
  t.after(() => Promise.all([device.close(), node.close()]));
  const id = await device.insert({ n: 0, by: 'start' }, { entity });
  await exchangeWith(node, device);
  await device.update(id, { by: 'refused' });
  await exchangeWith(node, device);
  const refused = async () => {
    const { items } = await device.sync.refused({ direction: 'push' });
    return items.map((item) => item.id);
  };
  assert.deepEqual(await refused(), [id]);
  const blind = Permissions.local([{ entity: 'Other', read: true }]);
  await exchangeWith(node, device, { access: blind });
  assert.deepEqual(await refused(), [id]);
  await goOn(node, id);
  await exchangeWith(node, device);
  assert.deepEqual(await authorsOf(device, id), ['node', 'refused']);
  // Once the node takes it, it leaves the list
  state.strict = false;
  await exchangeWith(node, device);
  assert.deepEqual(await refused(), []);
  assert.deepEqual(await authorsOf(node, id), ['node', 'refused']);
});

test('a reset that failed is found again by the next run', async (t) => {
  const raw = createMemoryFiles();
  let isFailing = false;
  const write = async (folder, ...args) => {
    if (isFailing && folder === 'replicas') throw new Error('Injected failure');
    return raw.write(folder, ...args);
  };
  const schema = schemaOf(RETENTIONS[0]);
  const device = await open({ files: { ...raw, write }, schema });
  t.after(() => device.close());
  const replica = createUuid();
  const position = { epoch: createUuid(), seq: 1 };
  // The node moves on between its boundary and its page
  let ahead = 4;
  const globalstorage = {
    boundary: async () => ({ replica, ...position }),
    exportPage: async () => ({
      records: [],
      cursor: { ...position, seq: position.seq + ahead },
      more: false,
    }),
    importPage: async () => ({ ack: position, progress: null, refused: [] }),
  };
  const socket = new Connection({ globalstorage });
  socket.open();
  const resets = [];
  device.on('reset', (event) => resets.push(event.replica));
  const options = { token: 'token', peer: 'node', mode: 'manual', access };
  const settings = { ...options, verify: () => true };
  await device.sync.attach(socket, settings);
  await device.sync.sync();
  assert.deepEqual(resets, []);
  // Restored from a copy that the last page was ahead of
  ahead = 0;
  position.seq = 2;
  isFailing = true;
  await assert.rejects(device.sync.sync(), /Injected failure/);
  isFailing = false;
  await device.sync.sync();
  assert.deepEqual(resets, [replica]);
});
