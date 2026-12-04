'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');

const { useTemp } = require('./utils/temp.js');
const { openReplica, inbound, exported } = require('./utils/records.js');

const RESOURCE = 'document';
const padding = 'x'.repeat(500);
const strategy = { article: 'versioned' };

const revise = async (replica, fields, parents) => {
  const views = await replica.mutate([
    {
      id: RESOURCE,
      entity: 'article',
      op: 'revise',
      sync: true,
      fields,
      parents,
    },
  ]);
  return views.find(({ resource }) => resource === RESOURCE);
};

test('reopen reconstructs deltas across adaptive snapshots', async (t) => {
  const path = await useTemp(t);
  const options = { path, strategy, revisions: { maxDepth: 1 } };
  const replica = await openReplica(t, options);
  const first = await revise(replica, {
    padding,
    nested: { keep: 1, remove: 2 },
    array: [1, 2],
  });
  const secondValue = { padding, nested: { keep: null }, array: [2, 1] };
  const second = await revise(replica, secondValue);
  const thirdValue = { ...secondValue, more: true };
  const third = await revise(replica, thirdValue);
  const records = await exported(replica);
  assert.deepEqual(records.find(({ id }) => id === second.id).state, {
    changes: [
      [['array'], [2, 1]],
      [['nested', 'keep'], null],
      [['nested', 'remove']],
    ],
  });
  assert.deepEqual(records.find(({ id }) => id === third.id).state, {
    snapshot: thirdValue,
  });
  await replica.close();

  const reopened = await openReplica(t, options);
  assert.deepEqual(await reopened.get(RESOURCE), { heads: [third.id] });
  assert.deepEqual(await reopened.get(second.id), secondValue);
  const history = await Array.fromAsync(reopened.revisions.history(RESOURCE));
  assert.deepEqual(
    history.map(({ id }) => id),
    [first.id, second.id, third.id],
  );
});

test('implicit saves preserve alternatives and merges converge', async (t) => {
  const replica = await openReplica(t, { strategy });
  const before = {
    padding,
    nested: { left: 0, right: 0, gone: true },
    list: [0],
  };
  const base = await revise(replica, before);
  const left = await revise(
    replica,
    { ...before, nested: { left: 1, right: 0 } },
    [base.id],
  );
  const right = await revise(
    replica,
    { ...before, nested: { ...before.nested, right: 2 } },
    [base.id],
  );
  const peer = await openReplica(t, { strategy });
  await peer.receive((await exported(replica)).reverse(), inbound);
  await assert.rejects(revise(replica, before), /Select a revision parent/);
  const advanced = await revise(replica, { ...left.data, list: [1] }, [
    left.id,
  ]);
  assert.deepEqual(await replica.get(RESOURCE), {
    heads: [advanced.id, right.id].sort(),
  });
  const records = await exported(replica);
  await peer.receive([records.find(({ id }) => id === advanced.id)], inbound);
  const merged = await replica.revisions.merge(RESOURCE);
  assert.equal(
    (await peer.revisions.merge(RESOURCE, [right.id, advanced.id])).id,
    merged.id,
  );
  assert.deepEqual(merged.data, {
    padding,
    list: [1],
    nested: { left: 1, right: 2 },
  });

  const alternative = await revise(replica, { ...before, list: [2] }, [
    base.id,
  ]);
  assert.equal(await replica.revisions.merge(RESOURCE), null);
  assert.deepEqual(await replica.get(RESOURCE), {
    heads: [merged.id, alternative.id].sort(),
  });
});

test('a deferred merge cannot cover an available branch', async (t) => {
  const replica = await openReplica(t, {
    strategy,
    revisions: { maxDepth: 1 },
  });
  const value = { padding, left: 0, right: 0 };
  const base = await revise(replica, value);
  const left = await revise(replica, { ...value, left: 1 }, [base.id]);
  const right = await revise(replica, { ...value, right: 2 }, [base.id]);
  const merged = await replica.revisions.merge(RESOURCE);
  const child = await revise(replica, { ...merged.data, child: true });
  const checkpoint = await revise(replica, { ...child.data, checkpoint: true });
  const records = await exported(replica);
  const select = (...ids) => records.filter(({ id }) => ids.includes(id));
  assert.deepEqual(select(checkpoint.id)[0].state, {
    snapshot: checkpoint.data,
  });
  const peer = await openReplica(t, { strategy });
  await peer.receive(select(base.id, left.id), inbound);
  await peer.receive(select(merged.id, child.id), inbound);
  assert.deepEqual(await peer.get(RESOURCE), {
    heads: [child.id, left.id].sort(),
  });
  await peer.receive(select(checkpoint.id), inbound);
  assert.deepEqual(await peer.get(RESOURCE), {
    heads: [checkpoint.id, left.id].sort(),
  });
  assert.equal(await peer.revisions.merge(RESOURCE), null);
  assert.deepEqual(await peer.revisions.compact(RESOURCE), []);
  assert.deepEqual(await peer.get(left.id), left.data);
  await peer.receive(select(right.id), inbound);
  await peer.receive(records, inbound);
  assert.deepEqual(await peer.get(RESOURCE), { heads: [checkpoint.id] });
});

test('GC keeps retained and concurrently published binaries', async (t) => {
  const replica = await openReplica(t, { strategy });
  const stage = async (id) => {
    const file = await replica.binary.open({ id, namespace: 'versions' });
    await file.write(Buffer.from(id));
    return file;
  };
  const orphan = await stage('orphan');
  await orphan.seal();
  await orphan.complete();
  await orphan.close();

  const history = await stage('history');
  const pending = await stage('pending');
  t.after(async () => {
    await Promise.all([history.close(), pending.close()]);
  });
  const historical = await history.seal();
  const referenced = { entity: 'article', id: RESOURCE, sync: true };
  await replica.binary.publish(history, referenced);
  await history.close();
  await revise(replica, { padding });

  const reference = { ...historical };
  const discard = replica.binary.discard(reference);
  reference.digest = 'a'.repeat(64);
  assert.equal(await discard, false);

  const publishing = await pending.seal();
  const publication = replica.binary.publish(pending, {
    ...referenced,
    id: 'new-document',
  });
  const [removed] = await Promise.all([replica.binary.gc(), publication]);
  assert.equal(removed, 1);
  for (const reference of [historical, publishing]) {
    const file = await replica.binary.open({ reference });
    await file.close();
  }
});
