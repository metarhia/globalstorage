'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');

const { fsi } = require('../lib/fsi-node.js');
const { Revisions } = require('../lib/revisions.js');
const { RevisionRecords } = require('../lib/revision-records.js');
const { useTemp } = require('./utils/temp.js');

const RESOURCE = 'document';
const padding = 'x'.repeat(500);

test('reopen reconstructs deltas across adaptive snapshots', async (t) => {
  const path = await useTemp(t);
  const options = { maxDepth: 1 };
  const revisions = new Revisions(path, options);
  const first = await revisions.append(RESOURCE, {
    padding,
    nested: { keep: 1, remove: 2 },
    array: [1, 2],
  });
  const secondValue = { padding, nested: { keep: null }, array: [2, 1] };
  const second = await revisions.append(RESOURCE, secondValue);
  assert.deepEqual(second.changes, [
    [['array'], [2, 1]],
    [['nested', 'keep'], null],
    [['nested', 'remove']],
  ]);
  const thirdValue = { ...secondValue, more: true };
  const third = await revisions.append(RESOURCE, thirdValue);
  assert.deepEqual(third.snapshot, thirdValue);

  const reopened = new Revisions(path, options);
  assert.deepEqual(await reopened.heads(RESOURCE), [third.id]);
  assert.deepEqual(await reopened.read(RESOURCE, second.id), secondValue);
  const history = await Array.fromAsync(reopened.history(RESOURCE));
  assert.deepEqual(
    history.map(({ id }) => id),
    [first.id, second.id, third.id],
  );
});

test('three-way merge is deterministic and preserves conflicts', async (t) => {
  const revisions = new Revisions(await useTemp(t));
  const base = await revisions.append(RESOURCE, { padding, left: 0, right: 0 });
  const left = await revisions.append(
    RESOURCE,
    { padding, left: 1, right: 0 },
    { parent: base.id },
  );
  const right = await revisions.append(
    RESOURCE,
    { padding, left: 0, right: 2 },
    { parent: base.id },
  );
  const peer = new Revisions(await useTemp(t));
  for (const envelope of [base, right, left]) {
    await peer.ingest(RESOURCE, envelope);
  }
  const merged = await revisions.merge(RESOURCE, [left.id, right.id]);
  assert.equal((await peer.merge(RESOURCE, [right.id, left.id])).id, merged.id);
  assert.deepEqual(merged.snapshot, { padding, left: 1, right: 2 });

  const conflict = await revisions.append(
    RESOURCE,
    { padding, left: 3 },
    { parent: base.id },
  );
  assert.equal(await revisions.merge(RESOURCE), null);
  assert.deepEqual(
    await revisions.heads(RESOURCE),
    [merged.id, conflict.id].sort(),
  );

  const parents = [left.id, right.id];
  const one = await peer.append(RESOURCE, { one: true }, { parents });
  const two = await peer.append(RESOURCE, { two: true }, { parents });
  assert.equal(await peer.merge(RESOURCE, [one.id, two.id]), null);
});

test('compaction interruption preserves heads and anchors', async (t) => {
  const path = await useTemp(t);
  const options = { maxDepth: 1 };
  const revisions = new Revisions(path, {
    ...options,
    fsi: {
      ...fsi,
      removeDurable: async () => {
        throw new Error('interrupted prune');
      },
    },
  });
  const first = await revisions.append(RESOURCE, { padding, n: 0 });
  const second = await revisions.append(RESOURCE, { padding, n: 1 });
  const anchor = await revisions.append(RESOURCE, { padding, n: 2 });
  const head = await revisions.append(RESOURCE, { padding, n: 3 });
  await assert.rejects(revisions.compact(RESOURCE), /interrupted prune/);

  const reopened = new Revisions(path, options);
  assert.equal(await reopened.get(RESOURCE, first.id), null);
  assert.deepEqual(await reopened.heads(RESOURCE), [head.id]);
  const peer = new Revisions(await useTemp(t), options);
  for await (const envelope of reopened.history(RESOURCE)) {
    await peer.ingest(RESOURCE, envelope);
  }
  assert.deepEqual(anchor.parents, [second.id]);
  assert.deepEqual(await peer.read(RESOURCE, head.id), { padding, n: 3 });
  const other = await peer.append(
    RESOURCE,
    { padding, n: 2, side: true },
    { parent: anchor.id },
  );
  const merged = await peer.merge(RESOURCE, [head.id, other.id]);
  assert.deepEqual(merged.snapshot, { padding, n: 3, side: true });
  assert.deepEqual(await reopened.compact(RESOURCE), []);
});

const recordStore = () => {
  const records = new Map();
  const revisions = new RevisionRecords({
    get: (id, drafts) => drafts?.get(id)?.record ?? records.get(id) ?? null,
    headers: (after, limit, entity) =>
      [...records.values()]
        .filter(
          (record) =>
            record.id > after && (!entity || record.entity === entity),
        )
        .map(({ id }) => ({ id, key: id }))
        .sort((a, b) => (a.key < b.key ? -1 : 1))
        .slice(0, limit),
    stage: (record, _previous, drafts) => drafts.set(record.id, { record }),
  });
  const apply = (drafts) => {
    for (const [id, { record }] of drafts) records.set(id, record);
  };
  return { records, revisions, apply };
};

test('revision records resolve out-of-order deltas for GC', async () => {
  const source = recordStore();
  const peer = recordStore();
  const root = {
    id: RESOURCE,
    entity: 'file',
    scope: '',
    strategy: 'versioned',
    sync: true,
    deleted: false,
  };
  const initialDrafts = new Map();
  const base = await source.revisions.revise(
    { fields: { padding } },
    null,
    root,
    initialDrafts,
  );
  source.apply(initialDrafts);
  const drafts = new Map();
  const binary = { namespace: 'history', digest: 'digest', size: 42 };
  const next = await source.revisions.revise(
    { fields: { padding, binary }, parents: [base.id] },
    source.records.get(RESOURCE),
    root,
    drafts,
  );
  source.apply(drafts);
  const delta = source.records.get(next.id);
  assert.deepEqual(delta.state, { changes: [[['binary'], binary]] });

  const incoming = new Map();
  await peer.revisions.receive(delta, null, incoming);
  peer.apply(incoming);
  assert.equal(await peer.revisions.project(peer.records.get(RESOURCE)), null);
  assert.equal(await peer.revisions.project(delta), null);

  const ancestors = new Map();
  await peer.revisions.receive(source.records.get(base.id), null, ancestors);
  peer.apply(ancestors);
  assert.deepEqual(
    (await peer.revisions.project(peer.records.get(RESOURCE))).data,
    {
      heads: [next.id],
    },
  );
  const history = await Array.fromAsync(peer.revisions.history());
  assert.deepEqual(
    history.find(({ id }) => id === next.id).data.binary,
    binary,
  );
});
