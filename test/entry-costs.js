'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { open, createMemoryFiles } = require('..');
const { fill, counted } = require('./utils/entries.js');

const schema = { entities: { Message: { strategy: 'log' } } };
const SIZES = [1000, 100000];
const REPEAT = 20;

// The most file calls one operation made in REPEAT tries
const worst = async (take, operation) => {
  const most = { read: 0, write: 0, remove: 0, list: 0 };
  for (let i = 0; i < REPEAT; i++) {
    await operation(i);
    const counts = take();
    for (const key of Object.keys(most)) {
      most[key] = Math.max(most[key], counts[key]);
    }
  }
  return most;
};

// File calls of the operations on a list of `size` entries and on a copy
// of its newest pages
const measure = async (size) => {
  const wrapped = counted(createMemoryFiles());
  const storage = await open({ files: wrapped.files, schema });
  const log = storage.entryLog('Message', 'room');
  await fill(log, 0, size);
  const take = wrapped.take;
  take();
  const middle = Math.floor(size / 2);
  const costs = {};
  costs.append = await worst(take, (i) =>
    log.append({ operation: `single-${i}`, content: { i } }),
  );
  costs.batch = await worst(take, (i) => {
    const items = Array.from({ length: 50 }, (_, j) => ({
      operation: `batch-${i}-${j}`,
      content: { j },
    }));
    return log.append(items);
  });
  costs.repeated = await worst(take, (i) =>
    log.append({ operation: `op-${middle + i * 7}`, content: {} }),
  );
  costs.newest = await worst(take, () => log.read({ limit: 50 }));
  costs.page = await worst(take, (i) =>
    log.read({ before: middle - i * 10, limit: 50 }),
  );
  costs.lookup = await worst(take, (i) => log.find(`op-${middle + i * 13}`));
  costs.absent = await worst(take, (i) => log.find(`absent-${i}`));
  const device = counted(createMemoryFiles());
  const copyStorage = await open({ files: device.files, schema });
  const copy = copyStorage.entryCopy('Message', 'room');
  device.take();
  costs.copyNewest = await worst(device.take, async (i) => {
    if (i > 0) await copy.remove();
    device.take();
    const page = await log.read({ limit: 50 });
    return copy.store(page);
  });
  // Older pages, each anchored by the stored entry after it
  costs.copyPage = await worst(device.take, async () => {
    const shown = await copy.read({ limit: 50 });
    const first = shown.entries[0].seq;
    const page = await log.read({ before: first, limit: 50 });
    device.take();
    return copy.store(page);
  });
  costs.copyFind = await worst(device.take, async () => {
    const { seq } = await copy.head();
    return copy.find(`batch-${REPEAT - 1}-${seq % 50}`);
  });
  costs.copyScan = await worst(device.take, () => copy.scan({ limit: 50 }));
  await copyStorage.close();
  await storage.close();
  return costs;
};

test('file calls per operation stay flat up to 100,000 entries', async () => {
  const small = await measure(SIZES[0]);
  const large = await measure(SIZES[1]);
  for (const name of Object.keys(small)) {
    if (name === 'batch') continue;
    for (const kind of ['read', 'write', 'remove', 'list']) {
      const context = `${name} ${kind}: ${small[name][kind]} at 1,000`;
      assert.ok(large[name][kind] <= small[name][kind], context);
    }
  }
  // A batch touches a bucket per entry at most, read once and written
  // with its blocks before the head
  assert.ok(large.batch.read <= 50 + 10);
  assert.ok(large.batch.write <= 50 + Math.ceil(50 / 16) + 2);
  assert.equal(large.append.write, small.append.write);
});
