'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const crdt = require('../lib/crdt.js');
const { canonical } = require('../lib/format.js');
const { open, Permissions } = require('..');

const access = Permissions.local([{ read: true, write: true, delete: true }]);

const REPLICAS = ['r1', 'r2', 'r3'];
const same = (a, b) => canonical(a) === canonical(b);

// Deterministic: a fixed seed gives the same run every time
const random = (seed) => {
  let value = seed;
  return (limit) => {
    value = (value * 1103515245 + 12345) % 2147483648;
    // The low bits of this generator cycle quickly: use the high ones
    return (value >>> 8) % limit;
  };
};

// One random change of every CRDT kind; some are refused as arguments
const operations = (next, stamp) => [
  (s, r) => crdt.change(s, ['fields', 'title'], 'lww', `v${next(5)}`, stamp(r)),
  (s, r) =>
    crdt.setAdd(s, ['fields', 'tags'], 'or-set', [`t${next(4)}`], stamp(r)),
  (s, r) =>
    crdt.setRemove(s, ['fields', 'tags'], 'or-set', [`t${next(4)}`], stamp(r)),
  (s, r) =>
    crdt.setAdd(s, ['fields', 'rw'], 'rw-set', [`t${next(4)}`], stamp(r)),
  (s, r) =>
    crdt.setRemove(s, ['fields', 'rw'], 'rw-set', [`t${next(4)}`], stamp(r)),
  (s, r) => crdt.setAdd(s, ['fields', 'g'], 'g-set', [`t${next(4)}`], stamp(r)),
  (s, r) => crdt.change(s, ['fields', 'mv'], 'mv', `m${next(4)}`, stamp(r)),
  (s, r) => {
    const list = s.fields?.list ?? { $rga: { items: {}, removes: [] } };
    const items = crdt.materialize(list) ?? [];
    const at = next(items.length + 1);
    return crdt.rgaInsert(s, ['fields', 'list'], at, [`x${next(9)}`], stamp(r));
  },
  (s, r) => crdt.increment(s, ['fields', 'n'], next(5) - 2, stamp(r)),
  (s, r) => crdt.change(s, ['fields', 'title'], 'lww', undefined, stamp(r)),
];

const shuffle = (list, next) => {
  const result = list.slice();
  for (let i = result.length - 1; i > 0; i--) {
    const j = next(i + 1);
    [result[i], result[j]] = [result[j], result[i]];
  }
  return result;
};

const joinAll = (deltas, start = {}) =>
  deltas.reduce((state, delta) => crdt.merge(state, delta), start);

test('delta joins converge over every kind and delivery order', () => {
  for (const seed of [7, 11, 23]) {
    const next = random(seed);
    const times = { r1: 0, r2: 0, r3: 0 };
    const stamp = (replica) => {
      times[replica] += 1 + next(3);
      return { time: times[replica], replica };
    };
    const ops = operations(next, stamp);
    for (let round = 0; round < 300; round++) {
      const states = { r1: {}, r2: {}, r3: {} };
      const deltas = [];
      for (let step = 0; step < 12; step++) {
        const replica = REPLICAS[next(3)];
        let delta;
        try {
          delta = ops[next(ops.length)](states[replica], replica);
        } catch (error) {
          if (error instanceof TypeError || error instanceof RangeError) {
            continue;
          }
          throw error;
        }
        const after = crdt.merge(states[replica], delta);
        const diff = crdt.diff(states[replica], after);
        assert.ok(same(crdt.merge(states[replica], diff), after), 'diff');
        states[replica] = after;
        deltas.push(delta);
        if (next(4) === 0) {
          const from = REPLICAS[next(3)];
          const to = REPLICAS[next(3)];
          states[to] = crdt.merge(states[to], states[from]);
        }
      }
      const [a, b, c] = REPLICAS.map((replica) => states[replica]);
      const context = `seed ${seed} round ${round}`;
      assert.ok(same(crdt.merge(a, b), crdt.merge(b, a)), context);
      const left = crdt.merge(crdt.merge(a, b), c);
      assert.ok(same(left, crdt.merge(a, crdt.merge(b, c))), context);
      assert.ok(same(crdt.merge(a, a), a), context);
      assert.ok(same(crdt.merge(left, a), left), context);
      const sequential = joinAll(deltas);
      const repeated = deltas.concat(deltas.slice(0, next(deltas.length + 1)));
      const replayed = joinAll(shuffle(repeated, next));
      const view = crdt.materialize;
      assert.ok(same(view(replayed), view(sequential)), context);
      // A joined batch applied to an earlier state equals each delta in turn
      const cut = next(deltas.length + 1);
      const before = joinAll(deltas.slice(0, cut));
      const batch = joinAll(deltas.slice(cut));
      assert.ok(same(crdt.merge(before, batch), sequential), context);
    }
  }
});

// Record operations as storage builds them: a creation only where the
// record is absent, a deletion and edits only where it is present
const recordOperations = (next, stamp) => {
  const title = (state, r) =>
    crdt.change(state, ['fields', 'title'], 'lww', `v${next(5)}`, stamp(r));
  const created = (r) => {
    let fields = title({}, r);
    const tags = [`t${next(3)}`];
    const add = crdt.setAdd({}, ['fields', 'tags'], 'or-set', tags, stamp(r));
    fields = crdt.merge(fields, add);
    const count = crdt.increment({}, ['fields', 'n'], next(4), stamp(r));
    return crdt.merge(fields, count).fields;
  };
  const edits = [
    title,
    (s, r) =>
      crdt.setAdd(s, ['fields', 'tags'], 'or-set', [`t${next(3)}`], stamp(r)),
    (s, r) =>
      crdt.setRemove(
        s,
        ['fields', 'tags'],
        'or-set',
        [`t${next(3)}`],
        stamp(r),
      ),
    (s, r) => crdt.increment(s, ['fields', 'n'], next(5) - 2, stamp(r)),
    (s, r) =>
      crdt.change(s, ['fields', 'body'], 'map', { x: next(3) }, stamp(r)),
    (s, r) => crdt.change(s, ['fields', 'body', 'y'], 'lww', next(3), stamp(r)),
    (s, r) => crdt.change(s, ['fields', 'body'], 'map', undefined, stamp(r)),
    (s, r) =>
      crdt.change(s, ['fields', 'body', 'x'], 'lww', undefined, stamp(r)),
  ];
  return (state, replica, log) => {
    if (!crdt.isPresent(state)) {
      const time = stamp(replica);
      log.created.push(time);
      return crdt.createMutable(created(replica), time);
    }
    if (next(6) === 0) {
      const time = stamp(replica);
      log.deleted.push(time);
      return crdt.deleteMutable(time);
    }
    return edits[next(edits.length)](state, replica);
  };
};

const laterStamp = (a, b) => {
  if (a === null) return b;
  const order = a.time - b.time || (a.replica < b.replica ? -1 : 1);
  return order > 0 ? a : b;
};

const latestOf = (stamps) => stamps.reduce(laterStamp, null);

// Creations, deletions and edits of one record on three replicas, joined
// through merge and diff in random orders: states agree byte for byte and
// the later of the latest creation and deletion decides presence
test('record generations converge over random deliveries', () => {
  for (const seed of [5, 13, 29, 31]) {
    const next = random(seed);
    const clocks = { r1: 0, r2: 0, r3: 0 };
    const states = { r1: {}, r2: {}, r3: {} };
    // A stamp is later than anything its replica holds, as in storage
    const stamp = (replica) => {
      const known = crdt.latestTime(states[replica]);
      const time = Math.max(clocks[replica], known) + 1 + next(3);
      clocks[replica] = time;
      return { time, replica };
    };
    const operate = recordOperations(next, stamp);
    for (let round = 0; round < 250; round++) {
      for (const replica of REPLICAS) states[replica] = {};
      const log = { created: [], deleted: [] };
      const deltas = [];
      const context = `seed ${seed} round ${round}`;
      for (let step = 0; step < 14; step++) {
        const replica = REPLICAS[next(3)];
        const before = states[replica];
        const delta = operate(before, replica, log);
        assert.ok(crdt.isMutableDelta(delta), context);
        const after = crdt.merge(before, delta);
        const diff = crdt.diff(before, after);
        assert.ok(crdt.isMutableDelta(diff), context);
        assert.ok(same(crdt.merge(before, diff), after), context);
        states[replica] = after;
        deltas.push(delta);
        if (next(3) === 0) {
          const from = REPLICAS[next(3)];
          const to = REPLICAS[next(3)];
          const sent = crdt.diff(states[to], states[from]);
          states[to] = crdt.merge(states[to], sent);
        }
      }
      const [a, b, c] = REPLICAS.map((replica) => states[replica]);
      assert.ok(same(crdt.merge(a, b), crdt.merge(b, a)), context);
      const left = crdt.merge(crdt.merge(a, b), c);
      assert.ok(same(left, crdt.merge(a, crdt.merge(b, c))), context);
      assert.ok(same(crdt.merge(a, a), a), context);
      const sequential = joinAll(deltas);
      assert.ok(crdt.isMutableDelta(sequential), context);
      assert.ok(same(left, sequential), context);
      const repeated = deltas.concat(deltas.slice(0, next(deltas.length + 1)));
      const replayed = joinAll(shuffle(repeated, next));
      assert.ok(same(replayed, sequential), context);
      const cut = next(deltas.length + 1);
      const start = joinAll(deltas.slice(0, cut));
      const batch = joinAll(deltas.slice(cut));
      assert.ok(same(crdt.merge(start, batch), sequential), context);
      const created = latestOf(log.created);
      const deleted = latestOf(log.deleted);
      const isPresent =
        deleted === null || laterStamp(created, deleted) !== deleted;
      assert.equal(crdt.isPresent(sequential), isPresent, context);
      const data = crdt.mutableData(sequential);
      assert.equal(data !== null, isPresent, context);
      if (data !== null) assert.equal(typeof data.title, 'string', context);
    }
  }
});

const schema = {
  entities: {
    Note: {
      fields: {
        text: 'string',
        tags: { type: 'array', crdt: 'or-set' },
      },
    },
  },
};

const pageAfter = (db, cursor) => db.sync.exportPage(cursor, { access });

test('edits between pulls leave as one joined delta per record', async (t) => {
  const a = await open({ memory: true, schema });
  const b = await open({ memory: true, schema });
  t.after(() => Promise.all([a.close(), b.close()]));
  const id = await a.insert({ text: 'x', tags: ['a'] }, { entity: 'Note' });
  const other = await a.insert({ text: 'y', tags: [] }, { entity: 'Note' });
  const first = await pageAfter(a, null);
  await b.sync.importPage(first.records, { access });
  for (let i = 0; i < 5; i++) {
    await a.update(id, { text: `t${i}`, tags: ['a', `b${i}`] });
    await a.update(other, { text: `u${i}` });
  }
  const page = await pageAfter(a, first.cursor);
  assert.deepEqual(
    page.records.map((message) => [message.id, message.kind]),
    [
      [id, 'delta'],
      [other, 'delta'],
    ],
  );
  await b.sync.importPage(page.records, { access });
  assert.deepEqual(await b.get(id), await a.get(id));
  assert.deepEqual(await b.get(other), await a.get(other));
  assert.equal(
    (await b.metadata(id)).revision,
    (await a.metadata(id)).revision,
  );
});

test('an entry without a delta sends the record state', async (t) => {
  const options = { memory: true, schema, journalBytes: 64 * 1024 };
  const a = await open(options);
  const b = await open(options);
  t.after(() => Promise.all([a.close(), b.close()]));
  const id = await a.insert({ text: 'x', tags: [] }, { entity: 'Note' });
  const first = await pageAfter(a, null);
  await b.sync.importPage(first.records, { access });
  await a.update(id, { text: 'one' });
  await a.update(id, { text: 'x'.repeat(4096) });
  await a.update(id, { tags: ['z'] });
  const page = await pageAfter(a, first.cursor);
  assert.deepEqual(
    page.records.map((message) => message.kind),
    ['state'],
  );
  await b.sync.importPage(page.records, { access });
  assert.deepEqual(await b.get(id), await a.get(id));
});

test('a page cut inside a batch never skips a change', async (t) => {
  const a = await open({ memory: true, schema });
  const b = await open({ memory: true, schema });
  t.after(() => Promise.all([a.close(), b.close()]));
  const ids = [];
  for (let i = 0; i < 4; i++) {
    ids.push(await a.insert({ text: `n${i}`, tags: [] }, { entity: 'Note' }));
  }
  let cursor = (await pageAfter(a, null)).cursor;
  for (let i = 0; i < 3; i++) {
    for (const id of ids) await a.update(id, { tags: [`r${i}`] });
  }
  const all = await a.sync.exportPage(null, { access });
  await b.sync.importPage(all.records, { access });
  for (const id of ids) await a.update(id, { text: `last ${id}` });
  for (;;) {
    const page = await a.sync.exportPage(cursor, { access, limit: 1 });
    await b.sync.importPage(page.records, { access });
    cursor = page.cursor;
    if (!page.more) break;
  }
  for (const id of ids) assert.deepEqual(await b.get(id), await a.get(id));
});

// A generation near its bound of parts, born at random from a shared pool
const boundedGen = (next) => {
  const isRemoved = next(3) > 0;
  const removed = isRemoved ? { time: next(120), replica: 'a' } : null;
  const floor = isRemoved ? removed.time + 1 : 1;
  const parts = {};
  for (let i = 200 + next(57); i > 0; i--) {
    const time = floor + next(321 - floor);
    const born = `${time}:${next(2) === 0 ? 'a' : 'b'}`;
    const inc = { [`w${next(3)}`]: 1 + next(4) };
    parts[born] = { c: { $counter: { inc, dec: {} } } };
  }
  return { fields: { $gen: { removed, parts } } };
};

test('generations over their bound of parts still join', () => {
  let capped = 0;
  for (const seed of [3, 17, 41]) {
    const next = random(seed);
    for (let round = 0; round < 40; round++) {
      const context = `seed ${seed} round ${round}`;
      const [a, b, c] = [boundedGen(next), boundedGen(next), boundedGen(next)];
      for (const state of [a, b, c]) {
        assert.ok(crdt.isMutableDelta(state), context);
      }
      const ab = crdt.merge(a, b);
      assert.ok(crdt.isMutableDelta(ab), context);
      assert.ok(same(ab, crdt.merge(b, a)), context);
      const left = crdt.merge(ab, c);
      const right = crdt.merge(a, crdt.merge(b, c));
      assert.ok(same(left, right), context);
      assert.ok(same(crdt.merge(ab, ab), ab), context);
      assert.ok(same(crdt.merge(a, crdt.diff(a, ab)), ab), context);
      assert.ok(same(crdt.merge(ab, crdt.diff(ab, left)), left), context);
      const { removed } = ab.fields.$gen;
      const isRaised = [a, b].every(
        (state) => canonical(state.fields.$gen.removed) !== canonical(removed),
      );
      if (isRaised) capped++;
    }
  }
  assert.ok(capped > 20, `${capped} joins hit the bound`);
});
