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

test('an audit chain marks in one scan under the lock', async (t) => {
  const { files, state } = hooked();
  const schema = { entities: { Note: { audit: true } } };
  const storage = await open({ files, schema });
  t.after(() => storage.close());
  const note = { entity: 'Note' };
  const kept = await seal(storage, 1);
  const orphan = await seal(storage, 2);
  await storage.insert({ file: kept }, note);
  for (let n = 0; n < 80; n++) await storage.insert({ n }, note);
  const order = [];
  let writing = null;
  state.reads = 0;
  state.at = 40;
  state.hook = () => {
    writing = storage.insert({ n: 80 }, note);
    writing.then(() => order.push('write'));
  };
  const { removed } = await storage.collectBinary(namespace);
  order.push('collect');
  await writing;
  assert.deepEqual(order, ['collect', 'write']);
  assert.deepEqual(removed, [orphan]);
  assert.equal(await storage.binary.has(kept), true);
  assert.equal((await storage.validate()).valid, true);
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
