'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');

const { Replica, calculateHash, emitError } = require('..');
const { fsi } = require('../lib/fsi-node.js');
const { recordRevision } = require('../lib/record-state.js');
const { useTemp } = require('./utils/temp.js');
const {
  openReplica,
  scope,
  message,
  like,
  values,
  inbound,
  exported,
} = require('./utils/records.js');

const recordPath = (dir, id) => {
  const key = calculateHash(id);
  return path.join(
    dir,
    'records',
    key.slice(0, 2),
    key.slice(2, 4),
    `${key}.json`,
  );
};

test('Replica: durable writes emit committed events', async (t) => {
  const replica = await openReplica(t);
  const events = [];
  replica.on('change', (event) => events.push(event));
  const created = await message(replica, 'm1', 'hello');
  await like(replica, 'm1');
  await like(replica, 'm1');
  assert.deepEqual(await replica.get('m1'), {
    content: 'hello',
    username: 'ada',
    likes: 2,
  });
  assert.equal(await replica.get('missing'), null);
  assert.equal(replica.position, 3);
  assert.equal(events.length, 3);
  assert.deepEqual(events[0], { changes: [created], position: 1, origin: '' });
  assert.equal(created.entity, 'message');
  assert.equal(created.id, 'm1');
});

test('Replica: duplicate and stale state keep position', async (t) => {
  const source = await openReplica(t);
  const target = await openReplica(t);
  await message(source, 'm1', 'old');
  const [old] = await exported(source);
  await message(source, 'm1', 'new');
  await like(source, 'm1');
  const [current] = await exported(source);
  const events = [];
  target.on('change', (event) => events.push(event));
  assert.equal((await target.receive([current], inbound)).length, 1);
  assert.deepEqual(await target.receive([current, old], inbound), []);
  assert.equal(target.position, 1);
  assert.equal(events.length, 1);
  assert.equal(events[0].origin, 'peer');
  assert.deepEqual(await values(target), await values(source));
});

test('Replica: mutable state converges in either delivery order', async (t) => {
  const a = await openReplica(t);
  const b = await openReplica(t);
  await message(a, 'm1', 'from a');
  await like(a, 'm1');
  await message(b, 'm1', 'from b');
  await like(b, 'm1');
  await like(b, 'm1');
  const fromA = await exported(a);
  const fromB = await exported(b);
  const forward = await openReplica(t);
  const backward = await openReplica(t);
  await forward.receive([...fromA, ...fromB], inbound);
  await backward.receive([...fromB, ...fromA], inbound);
  await a.receive(fromB, inbound);
  await b.receive(fromA, inbound);
  const expected = await forward.read('m1');
  for (const replica of [backward, a, b]) {
    const record = await replica.read('m1');
    assert.equal(record.revision, expected.revision);
    assert.deepEqual(record.data, expected.data);
  }
  assert.equal(expected.data.likes, 3);
  assert.notEqual(forward.position, a.position);
});

test('Replica: a later local write follows the observed clock', async (t) => {
  const source = await openReplica(t);
  const target = await openReplica(t);
  await message(source, 'm1', 'remote');
  const [wire] = await exported(source);
  const future = Date.now() + 60000;
  wire.state.content.$lww.time = future;
  wire.revision = await recordRevision(wire);
  await target.receive([wire], inbound);
  await message(target, 'm1', 'local');
  assert.equal((await target.get('m1')).content, 'local');
  assert.ok((await target.state('m1')).content.$lww.time > future);
});

test('Replica: invalid and denied batches are atomic', async (t) => {
  const source = await openReplica(t);
  const target = await openReplica(t, {
    validate: ({ entity }) => entity === 'message',
  });
  await message(source, 'm1', 'valid');
  const [wire] = await exported(source);
  const badRecord = { ...wire, state: { content: 'untrusted' } };
  const badRevision = { ...wire, revision: '0'.repeat(64) };
  assert.throws(() => target.receive('not an array', inbound), /batch size/);
  await assert.rejects(
    target.receive([badRecord], inbound),
    /invalid incoming/i,
  );
  await assert.rejects(target.receive([badRevision], inbound), /revision/i);
  await assert.rejects(
    target.receive([wire], { authorize: () => ({ accept: false }) }),
    /denied/,
  );
  await assert.rejects(target.assign('user', 'ada', {}), /validation/i);
  assert.equal(target.position, 0);
  assert.deepEqual(await values(target), {});
  await target.receive([{ ...wire, sync: true }], {
    authorize: () => ({ accept: true, sync: false }),
  });
  assert.deepEqual(await exported(target), []);
  assert.equal((await target.get('m1')).content, 'valid');
  await target.assign('message', 'm1', { content: 'owned locally' }, { scope });
  await assert.rejects(
    target.receive([{ ...wire, receiveOnly: true }], inbound),
    /conflicts with local policy/,
  );
  assert.equal((await target.get('m1')).content, 'owned locally');
});

test('Replica: sharded state, index repair and writer lock', async (t) => {
  const dir = await useTemp(t);
  const replica = await openReplica(t, { path: dir });
  const { id } = replica;
  const other = new Replica({ path: dir });
  await assert.rejects(other.open());
  await other.close();
  await replica.mutate([
    { op: 'assign', entity: 'chat', id: 'c1', fields: { name: 'general' } },
    { op: 'assign', entity: 'message', id: 'm1', fields: { content: 'hello' } },
    { op: 'assign', entity: 'message', id: 'm2', fields: { content: 'there' } },
  ]);
  assert.ok((await fs.stat(recordPath(dir, 'm1'))).isFile());
  const expected = await values(replica);
  await replica.close();
  const shard = calculateHash('m1').slice(0, 2);
  await fs.writeFile(path.join(dir, 'indexes', `${shard}.json`), '{}');
  const lazy = await openReplica(t, { path: dir, cacheSize: 0 });
  assert.equal(lazy.id, id);
  assert.equal(lazy.position, 1);
  assert.deepEqual(await values(lazy), expected);
  const rebuilt = JSON.parse(
    await fs.readFile(path.join(dir, 'indexes', `${shard}.json`), 'utf8'),
  );
  assert.ok(rebuilt.some(({ id }) => id === 'm1'));
  await lazy.close();
  const eager = await openReplica(t, { path: dir, loading: 'eager' });
  assert.deepEqual(await values(eager), expected);
});

test('Replica: pre-open commands await initialization', async (t) => {
  const dir = await useTemp(t);
  const replica = new Replica({ path: dir });
  t.after(() => replica.close());
  const write = message(replica, 'm1', 'queued');
  assert.equal(replica.open(), replica.open());
  await write;
  assert.equal(replica.position, 1);
  assert.equal((await replica.get('m1')).content, 'queued');
});

test('Replica: committed state corruption is reported', async (t) => {
  const dir = await useTemp(t);
  const replica = await openReplica(t, { path: dir });
  await message(replica, 'm1', 'hello');
  const { id } = replica;
  await replica.close();
  const target = recordPath(dir, 'm1');
  await fs.writeFile(target, '{"invalid":true}');
  const restored = await openReplica(t, { path: dir });
  assert.equal(restored.id, id);
  assert.equal(restored.position, 1);
  await assert.rejects(restored.read('m1'), /invalid|corrupt/i);
});

test('Replica: deterministic paging and predicate scans', async (t) => {
  const replica = await openReplica(t);
  await replica.assign('chat', 'c1', { name: 'general' });
  for (const id of ['m6', 'm5', 'm4', 'm3', 'm2', 'm1']) {
    await replica.assign('message', id, {
      group: 1,
      time: id === 'm1' ? null : Number(id.slice(1)) % 2,
    });
  }
  const options = { entity: 'message', limit: 2 };
  const ids = (page) => page.records.map(({ id }) => id);
  const first = await replica.query(options);
  assert.deepEqual(ids(first), ['m1', 'm2']);
  assert.deepEqual(
    ids(await replica.query({ ...options, cursor: first.cursor })),
    ['m3', 'm4'],
  );
  const sorted = await replica.query({
    ...options,
    limit: 6,
    filters: [{ field: 'group', op: 'eq', value: 1 }],
    sort: { field: 'time', order: 'desc' },
  });
  assert.deepEqual(ids(sorted), ['m3', 'm5', 'm2', 'm4', 'm6', 'm1']);
  const observed = new Set();
  const empty = await replica.query(options, ({ id }) => {
    observed.add(id);
    return false;
  });
  assert.deepEqual(empty, { records: [], cursor: null });
  assert.deepEqual([...observed].sort(), ['m1', 'm2', 'm3', 'm4', 'm5', 'm6']);
  await assert.rejects(
    replica.assign('message', 'c1', {}),
    /identity does not match/,
  );
});

test('Replica: uncommitted staging is discarded after restart', async (t) => {
  const dir = await useTemp(t);
  const replica = await openReplica(t, { path: dir });
  await message(replica, 'm1', 'old');
  const commands = [
    {
      op: 'assign',
      entity: 'message',
      id: 'm1',
      fields: { content: 'new' },
      scope,
    },
    {
      op: 'assign',
      entity: 'message',
      id: 'm2',
      fields: { content: 'new' },
      scope,
    },
  ];
  await assert.rejects(
    replica.mutate(commands, { confirm: () => false }),
    /not authorized/,
  );
  assert.equal(replica.position, 1);
  assert.equal((await replica.get('m1')).content, 'old');
  assert.equal(await replica.get('m2'), null);
  const recovery = path.join(dir, 'recovery');
  const staged = await fs.readdir(recovery);
  assert.ok(staged.some((file) => /^\d+\.json$/.test(file)));
  assert.ok(!staged.includes('active.json'));
  await replica.close();
  const next = await openReplica(t, { path: dir });
  assert.equal(next.position, 1);
  assert.equal((await next.get('m1')).content, 'old');
  assert.equal(await next.get('m2'), null);
  assert.deepEqual(await fs.readdir(recovery), []);
});

test('Replica: committed intent recovers a batch once', async (t) => {
  const dir = await useTemp(t);
  const replica = await openReplica(t, { path: dir });
  await message(replica, 'shared', 'old');
  const { id } = replica;
  const original = fsi.writeDurable;
  let intended = false;
  const mock = t.mock.method(
    fsi,
    'writeDurable',
    async (root, name, content) => {
      if (root === dir && name === 'meta.json' && intended) {
        throw new Error('Interrupted after intent');
      }
      await original(root, name, content);
      if (name === 'active.json' && path.relative(dir, root) === 'recovery') {
        intended = true;
      }
    },
  );
  const events = [];
  replica.on('change', (event) => events.push(event));
  await assert.rejects(
    replica.mutate([
      {
        op: 'assign',
        entity: 'message',
        id: 'shared',
        scope,
        fields: { content: 'new' },
      },
      {
        op: 'assign',
        entity: 'message',
        id: 'local',
        scope,
        fields: { content: 'private' },
      },
    ]),
    /Interrupted after intent/,
  );
  assert.deepEqual(events, []);
  assert.equal(replica.position, 1);
  assert.equal(
    JSON.parse(await fs.readFile(recordPath(dir, 'shared'), 'utf8')).generation,
    2,
  );
  mock.mock.restore();
  await replica.close();
  const restored = await openReplica(t, { path: dir });
  assert.equal(restored.id, id);
  assert.equal(restored.position, 2);
  assert.deepEqual(await values(restored), {
    shared: { content: 'new', username: 'ada' },
    local: { content: 'private' },
  });
  assert.deepEqual(
    (await exported(restored)).map(({ id }) => id),
    ['shared'],
  );
  assert.deepEqual(await fs.readdir(path.join(dir, 'recovery')), []);
  await restored.close();
  const again = await openReplica(t, { path: dir });
  assert.equal(again.position, 2);
  assert.equal((await again.get('shared')).content, 'new');
});

test('Replica: immutable values and version branches', async (t) => {
  const strategy = (entity) => (entity === 'file' ? 'versioned' : 'immutable');
  const first = await openReplica(t, { strategy });
  const peer = await openReplica(t, { strategy });
  const receiver = await openReplica(t, { strategy });
  const note = await first.assign('note', 'memo', { text: 'same' });
  const duplicate = await first.assign('note', 'memo', { text: 'same' });
  assert.equal(duplicate.revision, note.revision);
  await assert.rejects(
    first.assign('note', 'memo', { text: 'other' }),
    /immutable/i,
  );
  const revise = async (replica, text, parents) => {
    await replica.mutate([
      {
        op: 'revise',
        entity: 'file',
        id: 'asset',
        sync: true,
        fields: { text },
        parents,
      },
    ]);
    return (await replica.get('asset')).heads;
  };
  const [initial] = await revise(first, 'base');
  const [base] = await exported(first);
  await peer.receive([base], inbound);
  const [a] = await revise(first, 'left', [initial]);
  const [b] = await revise(peer, 'right', [initial]);
  const left = (await exported(first)).find(({ id }) => id === a);
  const right = (await exported(peer)).find(({ id }) => id === b);
  const readOnly = { authorize: () => ({ accept: true, sync: false }) };
  await receiver.receive([left], readOnly);
  assert.equal(await receiver.get('asset'), null);
  await receiver.receive([base], readOnly);
  assert.deepEqual((await receiver.get('asset')).heads, [a]);
  await receiver.receive([right], readOnly);
  assert.deepEqual((await receiver.get('asset')).heads, [a, b].sort());
  assert.deepEqual(await exported(receiver), []);
  const [resolved] = await revise(receiver, 'merged', [a, b]);
  assert.deepEqual((await receiver.read(resolved)).parents, [a, b].sort());
  assert.equal((await receiver.get(resolved)).text, 'merged');
});

test('emitError reports only to listeners', async (t) => {
  const replica = await openReplica(t);
  const error = new Error('boom');
  assert.doesNotThrow(() => emitError(replica, error));
  const errors = [];
  replica.on('error', (reported) => errors.push(reported));
  emitError(replica, error);
  assert.deepEqual(errors, [error]);
});
