'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { BinaryStore, createMemoryFiles, open } = require('..');
const { useTemp } = require('./utils/temp.js');

const namespace = 'clips';
const DAY = 86400000;
const root = `binaries/${namespace}`;
const crashed = new Error('crashed');

const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');

const written = async (storage, bytes, options = {}) => {
  const draft = await storage.binary.open({ namespace, ...options });
  await draft.write(bytes, 0);
  return draft;
};

const stored = async (files) => ({
  pending: await files.list(`${root}/pending`),
  manifests: await files.list(`${root}/manifests`),
  bodies: await files.binary.bodies(`${root}/bodies`),
});

const empty = { pending: [], manifests: [], bodies: [] };

// The manifest of a sealed copy of `bytes` with 64 KiB chunks
const manifestOf = async (bytes) => {
  const source = await open({ memory: true, binary: { chunkSize: 65536 } });
  try {
    const draft = await written(source, bytes);
    const ref = await draft.seal();
    await draft.close();
    return await source.binary.manifest(ref);
  } finally {
    await source.close();
  }
};

test('drafts left before a time go, fresh and open ones stay', async (t) => {
  const start = Date.now();
  t.mock.timers.enable({ apis: ['Date'], now: start });
  const files = createMemoryFiles();
  const storage = await open({ files });
  t.after(() => storage.close());
  const old = await written(storage, Uint8Array.of(1, 2, 3));
  await old.close();
  const held = await written(storage, Uint8Array.of(4, 5));
  t.mock.timers.setTime(start + 2 * DAY);
  const fresh = await written(storage, Uint8Array.of(6));
  await fresh.close();
  const options = { draftsBefore: Date.now() - DAY };

  const plain = await storage.collectBinary(namespace);
  assert.equal(plain.drafts, undefined);
  assert.equal((await stored(files)).pending.length, 3);
  const { drafts: usedBefore } = (await storage.usage()).areas;
  assert.equal(usedBefore.logical > 3 + 2 + 1, true);

  const result = await storage.collectBinary(namespace, options);
  assert.deepEqual(result, {
    removed: [],
    orphans: [],
    busy: [],
    invalid: [],
    drafts: [old.id],
  });
  await assert.rejects(
    storage.binary.open({ namespace, id: old.id, existing: true }),
    { code: 'ENOTFOUND' },
  );
  assert.equal((await held.progress()).length, 2);
  const again = await storage.binary.open({ namespace, id: fresh.id });
  assert.equal((await again.progress()).length, 1);
  await again.close();

  // Closed but not written since, it goes with the next collection
  await held.close();
  const later = await storage.collectBinary(namespace, options);
  assert.deepEqual(later.drafts, [held.id]);
  const files2 = await stored(files);
  assert.deepEqual(files2.bodies, [fresh.id]);
  const { drafts: usedAfter } = (await storage.usage()).areas;
  assert.equal(usedAfter.logical < usedBefore.logical, true);
  assert.equal(usedAfter.files, 2);
});

test('options are checked and drafts go without a mark', async (t) => {
  const store = new BinaryStore(createMemoryFiles());
  t.after(() => store.close());
  let marks = 0;
  const mark = () => {
    marks++;
    return [];
  };
  for (const draftsBefore of [-1, 1.5, '1', undefined, Infinity]) {
    await assert.rejects(store.gc(namespace, mark, { draftsBefore }), {
      name: 'TypeError',
    });
  }
  const draft = await store.open({ namespace });
  await draft.write(Uint8Array.of(1));
  await draft.close();
  const options = { references: [], draftsBefore: Date.now() + 1 };
  const result = await store.gc(namespace, mark, options);
  assert.deepEqual(result.drafts, [draft.id]);
  assert.equal(marks, 0);
  const none = await store.gc(namespace, mark, { references: [] });
  assert.equal(none.drafts, undefined);
});

test('a manifest-bound draft goes with its manifest', async (t) => {
  const bytes = new Uint8Array(65536 * 2 + 7).fill(9);
  const manifest = await manifestOf(bytes);
  const files = createMemoryFiles();
  const storage = await open({ files });
  t.after(() => storage.close());
  const draft = await written(storage, bytes.subarray(0, 65536), {
    manifest,
  });
  await draft.close();
  assert.equal((await stored(files)).manifests.length, 1);
  const options = { references: [], draftsBefore: Date.now() + 1 };
  const result = await storage.collectBinary(namespace, options);
  assert.deepEqual(result.drafts, [draft.id]);
  assert.deepEqual(await stored(files), empty);
});

test('a published body outlives its stale receipt', async (t) => {
  const base = createMemoryFiles();
  let isFailing = false;
  const files = {
    ...base,
    async remove(folder, name, ...args) {
      if (isFailing && folder === `${root}/pending`) {
        isFailing = false;
        throw new Error('remove failed');
      }
      return base.remove(folder, name, ...args);
    },
  };
  const storage = await open({ files });
  t.after(() => storage.close());
  const bytes = Uint8Array.of(7, 7, 7);
  const draft = await written(storage, bytes);
  isFailing = true;
  await assert.rejects(draft.seal(), /remove failed/);
  await draft.close();
  const ref = { namespace, hash: 'sha256', digest: hash(bytes), size: 3 };
  const options = { references: [], draftsBefore: Date.now() + 1 };
  const result = await storage.collectBinary(namespace, options);
  assert.deepEqual(result.drafts, [draft.id]);
  const reader = await storage.binary.openSealed(ref);
  assert.deepEqual(await reader.read(0, 3), bytes);
  await reader.close();
  assert.deepEqual((await stored(files)).pending, []);
});

test('a crash at any step of a removal leaves no damaged draft', async () => {
  const bytes = new Uint8Array(65536 * 2 + 7).fill(5);
  const manifest = await manifestOf(bytes);
  const part = bytes.subarray(0, 65536);
  for (let step = 0; ; step++) {
    const base = createMemoryFiles();
    const state = { left: Infinity, dead: false };
    const change = (call) =>
      async function (...args) {
        if (state.dead) throw crashed;
        if (state.left-- === 0) {
          state.dead = true;
          throw crashed;
        }
        return call(...args);
      };
    // Closing memory files empties them: the reopened storage shares them
    const close = async () => {};
    const files = { ...base, close, binary: { ...base.binary } };
    for (const name of ['write', 'remove', 'move']) {
      files[name] = change(base[name]);
    }
    for (const name of ['write', 'truncate', 'remove']) {
      files.binary[name] = change(base.binary[name]);
    }
    const first = await open({ files });
    const draft = await written(first, part, { manifest });
    await draft.close();
    const options = { references: [], draftsBefore: Date.now() + 1 };
    state.left = step;
    const removing = first.collectBinary(namespace, options);
    const isDone = await removing.then(
      () => true,
      (error) => {
        assert.equal(error, crashed);
        return false;
      },
    );
    await first.close().catch(() => {});
    Object.assign(state, { left: Infinity, dead: false });

    const storage = await open({ files });
    const reopen = storage.binary.open({
      namespace,
      id: draft.id,
      existing: true,
    });
    const resumed = await reopen.catch((error) => {
      assert.equal(error.code, 'ENOTFOUND', `step ${step}`);
      return null;
    });
    if (resumed) {
      assert.equal(isDone, false);
      assert.equal((await resumed.progress()).confirmed, 65536);
      await resumed.write(bytes.subarray(65536), 65536);
      const ref = await resumed.seal();
      assert.equal(ref.digest, hash(bytes), `step ${step}`);
      await resumed.close();
    } else {
      const swept = await storage.collectBinary(namespace);
      assert.equal(swept.invalid.length, 0);
      assert.deepEqual(await stored(files), empty, `step ${step}`);
    }
    await storage.close();
    await base.close();
    if (isDone) {
      assert.equal(step > 0, true);
      return;
    }
  }
});

test('a transfer resumed just before the removal keeps it', async (t) => {
  const start = Date.now();
  t.mock.timers.enable({ apis: ['Date'], now: start });
  const base = createMemoryFiles();
  let resume = null;
  const files = {
    ...base,
    async read(folder, name, ...args) {
      const text = await base.read(folder, name, ...args);
      const task = resume;
      if (task && folder === `${root}/pending`) {
        resume = null;
        await task();
      }
      return text;
    },
  };
  const storage = await open({ files });
  t.after(() => storage.close());
  const draft = await written(storage, Uint8Array.of(1, 2));
  await draft.close();
  t.mock.timers.setTime(start + 2 * DAY);
  // Read as stale, then written before the collection takes its locks
  resume = async () => {
    const again = await storage.binary.open({ namespace, id: draft.id });
    await again.write(Uint8Array.of(3), 2);
    await again.close();
  };
  const options = { draftsBefore: Date.now() - DAY };
  const result = await storage.collectBinary(namespace, options);
  assert.equal(resume, null);
  assert.deepEqual(result.drafts, []);
  const kept = await storage.binary.open({ namespace, id: draft.id });
  assert.deepEqual(await kept.read(0, 3), Uint8Array.of(1, 2, 3));
  await kept.close();
});

test('a transfer resumed after the removal starts again', async (t) => {
  const storage = await open({ memory: true });
  t.after(() => storage.close());
  const bytes = Uint8Array.of(1, 2, 3, 4);
  const draft = await written(storage, bytes.subarray(0, 2));
  await draft.close();
  const options = { references: [], draftsBefore: Date.now() + 1 };
  const result = await storage.collectBinary(namespace, options);
  assert.deepEqual(result.drafts, [draft.id]);
  const { id } = draft;
  await assert.rejects(storage.binary.open({ namespace, id, existing: true }), {
    code: 'ENOTFOUND',
  });
  const again = await storage.binary.open({ namespace, id });
  assert.equal((await again.progress()).length, 0);
  await again.write(bytes, 0);
  const ref = await again.seal();
  await again.close();
  assert.equal(ref.digest, hash(bytes));
});

test('the time of a draft survives a restart', async (t) => {
  const dir = await useTemp(t);
  const start = Date.now();
  t.mock.timers.enable({ apis: ['Date'], now: start });
  const first = await open({ path: dir });
  const old = await written(first, Uint8Array.of(1));
  await old.close();
  await first.close();
  t.mock.timers.setTime(start + 2 * DAY);
  const storage = await open({ path: dir });
  t.after(() => storage.close());
  const fresh = await written(storage, Uint8Array.of(2));
  await fresh.close();
  const options = { references: [], draftsBefore: Date.now() - DAY };
  const result = await storage.collectBinary(namespace, options);
  assert.deepEqual(result.drafts, [old.id]);
});

test('a receipt saved without a time counts as old', async (t) => {
  const files = createMemoryFiles();
  const storage = await open({ files });
  t.after(() => storage.close());
  const draft = await written(storage, Uint8Array.of(1));
  await draft.close();
  const name = `${draft.id}.json`;
  const receipt = JSON.parse(await files.read(`${root}/pending`, name));
  delete receipt.time;
  await files.write(`${root}/pending`, name, JSON.stringify(receipt));
  const options = { references: [], draftsBefore: 1 };
  const result = await storage.collectBinary(namespace, options);
  assert.deepEqual(result.drafts, [draft.id]);
});
