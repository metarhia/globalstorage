'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createMemoryFiles, open } = require('..');
const { recordSlot } = require('../lib/records.js');

const namespace = 'clips';

const seal = async (storage, byte) => {
  const draft = await storage.binary.open({ namespace });
  await draft.write(Uint8Array.of(byte));
  const ref = await draft.seal();
  await draft.close();
  return ref;
};

const item = (operation) => ({ operation, content: null });

// Memory files that call `hook` on the given read of a record folder
const hooked = () => {
  const files = createMemoryFiles();
  const state = { at: Infinity, reads: 0, hook: null };
  const { readFolder } = files;
  files.readFolder = (folder, ...args) => {
    if (folder.startsWith('records/') && ++state.reads === state.at) {
      state.hook();
    }
    return readFolder(folder, ...args);
  };
  return { files, state };
};

test('a collection settles a failed write first', async (t) => {
  const base = createMemoryFiles();
  let failAt = '';
  const files = {
    ...base,
    async write(folder, name, ...args) {
      if (failAt && `${folder}/${name}`.startsWith(failAt)) {
        failAt = '';
        throw new DOMException('Store is full', 'QuotaExceededError');
      }
      return base.write(folder, name, ...args);
    },
  };
  const storage = await open({ files });
  t.after(() => storage.close());
  const kept = await seal(storage, 1);
  const orphan = await seal(storage, 2);
  const id = await storage.insert({ file: kept, n: 0 });
  failAt = 'journal';
  await assert.rejects(storage.update(id, { file: kept, n: 1 }), {
    name: 'QuotaExceededError',
  });
  const { removed } = await storage.collectBinary(namespace);
  assert.deepEqual(removed, [orphan]);
  assert.deepEqual(await storage.get(id), { file: kept, n: 1 });
});

test('a write during the mark goes first and is not swept', async (t) => {
  const { files, state } = hooked();
  const storage = await open({ files });
  t.after(() => storage.close());
  for (let n = 0; n < 80; n++) await storage.insert({ n });
  const fresh = await seal(storage, 1);
  const orphan = await seal(storage, 2);
  const order = [];
  let writing = null;
  state.reads = 0;
  state.at = 40;
  // A record in the first slot folder, which the scan has passed
  const id = Array.from({ length: 4096 }, (_, n) => `early-${n}`).find((name) =>
    recordSlot(name).startsWith('00'),
  );
  state.hook = () => {
    writing = storage.insert({ file: fresh }, { id });
    writing.then(() => order.push('write'));
  };
  const { removed } = await storage.collectBinary(namespace);
  order.push('collect');
  await writing;
  assert.deepEqual(order, ['write', 'collect']);
  assert.deepEqual(removed, [orphan]);
  assert.equal(await storage.binary.has(fresh), true);
  assert.deepEqual(await storage.get(id), { file: fresh });
});

test('entries of lists and copies keep their binaries', async (t) => {
  const entities = {
    Message: { strategy: 'log' },
    Secret: { strategy: 'log', encrypt: 'data' },
  };
  const options = { memory: true, schema: { entities } };
  const owner = await open(options);
  t.after(() => owner.close());
  const device = await open(options);
  t.after(() => device.close());
  for (const name of ['Message', 'Secret']) {
    for (const storage of [owner, device]) {
      await storage.keys.loadOrCreate('data', 'data');
    }
    const log = owner.entryLog(name, 'room');
    // Entry 1 is in a sealed block, entry 20 in the head
    const refs = [await seal(owner, 1), await seal(owner, 2)];
    const items = Array.from({ length: 20 }, (_, n) => ({
      operation: `${n + 1}`,
      content: {},
    }));
    items[0].content.file = refs[0];
    items[19].content.file = refs[1];
    await log.append(items);
    const orphan = await seal(owner, 3);
    const collected = await owner.collectBinary(namespace);
    assert.deepEqual(collected.removed, [orphan]);

    const kept = await seal(device, 1);
    const copy = device.entryCopy(name, 'room');
    await copy.store(await log.read({ limit: 20 }));
    assert.deepEqual((await device.collectBinary(namespace)).removed, []);
    await copy.drop({ first: 1, last: 1 });
    assert.deepEqual((await device.collectBinary(namespace)).removed, [kept]);

    await log.erase(1, { mark: 20 });
    const { removed } = await owner.collectBinary(namespace);
    assert.deepEqual(removed, [refs[0]]);
    await log.erase(20, { mark: (await log.append(item('last'))).head.seq });
    assert.deepEqual((await owner.collectBinary(namespace)).removed, [refs[1]]);
  }
});

test('an entry added during the mark keeps its binary', async (t) => {
  const { files, state } = hooked();
  const schema = { entities: { Message: { strategy: 'log' } } };
  const storage = await open({ files, schema });
  t.after(() => storage.close());
  for (let n = 0; n < 80; n++) {
    await storage.insert({ n }, { entity: 'record' });
  }
  const fresh = await seal(storage, 1);
  const orphan = await seal(storage, 2);
  let writing = null;
  // The list exists only after the scan of records started
  state.reads = 0;
  state.at = 40;
  state.hook = () => {
    const entry = { operation: 'a', content: { file: fresh } };
    writing = storage.entryLog('Message', 'room').append(entry);
  };
  const { removed } = await storage.collectBinary(namespace);
  await writing;
  assert.deepEqual(removed, [orphan]);
  assert.equal(await storage.binary.has(fresh), true);
});

test('remoteAvailable may read the storage', { timeout: 10000 }, async (t) => {
  const storage = await open({ memory: true });
  t.after(() => storage.close());
  const ref = await seal(storage, 1);
  const id = await storage.insert({ n: 1 });
  const remoteAvailable = async (current) => {
    assert.equal(current.digest, ref.digest);
    assert.deepEqual(await storage.get(id), { n: 1 });
    await storage.update(id, { n: 2 });
    return true;
  };
  assert.equal(await storage.binary.evict(ref, { remoteAvailable }), true);
  assert.equal(await storage.binary.has(ref), false);
  assert.deepEqual(await storage.get(id), { n: 2 });

  // A pin taken while the callback waits still stops the eviction
  const other = await seal(storage, 2);
  const pinning = async () => {
    await storage.binary.pin(other);
    return true;
  };
  await assert.rejects(
    storage.binary.evict(other, { remoteAvailable: pinning }),
    { code: 'ECONFLICT', message: 'Pinned binary cannot be evicted' },
  );
  assert.equal(await storage.binary.has(other), true);
});
