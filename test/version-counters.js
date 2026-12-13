'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { open, Permissions, generateKeys } = require('..');
const { versionDigest, versionId } = require('../lib/revisions.js');
const { nextClock, nextDot } = require('../lib/revisions.js');
const { logicalRevision } = require('../lib/records.js');

const rules = [{ read: true, write: true, delete: true }];
const access = Permissions.local(rules);
const entities = { draft: { strategy: 'versioned', sync: 'snapshot' } };
const schema = { entities };
const entity = 'draft';
const remoteAvailable = () => true;

const openMany = async (t, count) => {
  const list = [];
  for (let i = 0; i < count; i++) {
    list.push(await open({ memory: true, schema }));
  }
  t.after(() => Promise.all(list.map((db) => db.close())));
  return list;
};

const exportAll = async (from) => {
  const records = [];
  let cursor = null;
  for (;;) {
    const page = await from.sync.exportPage(cursor, { access });
    records.push(...page.records);
    cursor = page.cursor;
    if (!page.more) return records;
  }
};

const move = async (from, to) => {
  const records = await exportAll(from);
  await to.sync.importPage(records, { access });
};

const messageOf = async (from, id) => {
  const page = await from.sync.exportPage(null, {
    access,
    selection: { ids: [id] },
  });
  return page.records[0];
};

const dotsOf = async (from, id) => {
  const message = await messageOf(from, id);
  return message.versions.map((version) => version.clock.dot);
};

const offerOf = async (message, state, clock) => {
  const digest = await versionDigest(state);
  const hash = await versionId(message, 1, clock, digest);
  const versions = [{ id: hash, schema: 1, clock, state }];
  const header = { ...message, heads: [hash], deleted: false, versions };
  header.revision = await logicalRevision(header);
  return header;
};

// Deterministic: a fixed seed gives the same run every time
const random = (seed) => {
  let value = seed;
  return (limit) => {
    value = (value * 1103515245 + 12345) % 2147483648;
    return value % limit;
  };
};

// Competing heads are merged or resolved by an edit naming them all
const edit = async (db, id, index, step, next) => {
  const { heads } = await db.metadata(id);
  if (heads.length === 2 && next(2) === 0) {
    await db.merge(id, heads[0], heads[1]);
    return;
  }
  const options = heads.length > 1 ? { parents: heads } : {};
  const changes = { [`r${index}`]: step, shared: next(4) };
  await db.update(id, changes, options);
};

test('an evicted replica never reuses its own dots', async (t) => {
  const [a, lag, s] = await openMany(t, 3);
  const id = await a.insert({ n: 1 }, { entity });
  await move(a, lag);
  await a.update(id, { n: 2 });
  await move(a, s);
  assert.equal(await a.evict(id, { remoteAvailable }), true);
  await move(lag, a);
  assert.deepEqual(await a.get(id), { n: 1 });
  await a.update(id, { n: 3, edited: true });
  assert.deepEqual(await dotsOf(a, id), [[a.replica, 3]]);
  await move(s, a);
  await move(a, s);
  await move(s, a);
  const heads = (await a.metadata(id)).heads;
  assert.deepEqual((await s.metadata(id)).heads, heads);
});

test('an evicted replica takes back later copies of its own', async (t) => {
  const [a, lag, s] = await openMany(t, 3);
  const id = await a.insert({ n: 1 }, { entity });
  await move(a, lag);
  await a.update(id, { n: 2 });
  await move(a, s);
  assert.equal(await a.evict(id, { remoteAvailable }), true);
  await move(lag, a);
  await move(s, a);
  assert.deepEqual(await a.get(id), { n: 2 });
  await a.update(id, { n: 4 });
  assert.deepEqual(await dotsOf(a, id), [[a.replica, 3]]);
});

test('a dot counter stops at the safe integer limit', () => {
  const A = '00000000-0000-4000-8000-00000000000a';
  const last = Number.MAX_SAFE_INTEGER;
  assert.deepEqual(nextDot([{ [A]: [[1, 2]] }], A, 5), [A, 6]);
  assert.deepEqual(nextDot([{ [A]: [[1, last - 1]] }], A), [A, last]);
  const limit = { code: 'ELIMIT', message: 'Version clock exceeds its limit' };
  assert.throws(() => nextDot([{ [A]: [[last, last]] }], A), limit);
  assert.throws(() => nextClock([], [], A, last), limit);
});

test('a first copy may not claim dots of this replica', async (t) => {
  const [a, b] = await openMany(t, 2);
  const id = await a.insert({ n: 1 }, { entity });
  const base = await messageOf(a, id);
  const A = a.replica;
  const B = b.replica;
  const claims = [
    { [B]: [[1, Number.MAX_SAFE_INTEGER]] },
    { [B]: [[1000, 1000]] },
  ];
  for (const claim of claims) {
    const clock = { dot: [A, 1], seen: { [A]: [[1, 1]], ...claim } };
    const offer = await offerOf(
      base,
      { present: true, value: { n: 1 } },
      clock,
    );
    await assert.rejects(b.sync.importPage([offer], { access }), {
      code: 'EPROTOCOL',
      message: 'Version clock names an unknown local version',
    });
    assert.equal(await b.has(id), false);
  }
});

test('replicas that evict and re-import converge', async (t) => {
  const SEEDS = 8;
  const STEPS = 300;
  for (let seed = 1; seed <= SEEDS; seed++) {
    const replicas = await openMany(t, 3);
    const next = random(seed);
    const id = await replicas[0].insert({ step: 0 }, { entity });
    for (const target of replicas.slice(1)) await move(replicas[0], target);
    for (let step = 1; step <= STEPS; step++) {
      const index = next(3);
      const db = replicas[index];
      const other = replicas[(index + 1 + next(2)) % 3];
      const action = next(10);
      if (action < 5) {
        if (await db.has(id)) await edit(db, id, index, step, next);
      } else if (action < 9) {
        await move(db, other);
      } else if (await db.has(id)) {
        // The other replica holds every head before this one lets go
        await move(db, other);
        await db.evict(id, { remoteAvailable });
      }
    }
    for (let round = 0; round < 4; round++) {
      for (const from of replicas) {
        for (const to of replicas) if (from !== to) await move(from, to);
      }
    }
    const heads = await Promise.all(
      replicas.map(async (db) => (await db.metadata(id))?.heads),
    );
    assert.ok(heads[0], `seed ${seed}`);
    assert.deepEqual(heads[1], heads[0], `seed ${seed}`);
    assert.deepEqual(heads[2], heads[0], `seed ${seed}`);
  }
});

test('an authority state must cover every local head', async (t) => {
  const keys = await generateKeys('sign');
  const signer = { keyId: 'operator', ...keys };
  const claims = {
    entities: {
      claim: { strategy: 'versioned', sync: 'snapshot', authority: 'operator' },
    },
  };
  const options = { memory: true, schema: claims, signer };
  const [a, b, c] = await Promise.all([
    open(options),
    open(options),
    open(options),
  ]);
  t.after(() => Promise.all([a.close(), b.close(), c.close()]));
  const claim = { entity: 'claim' };
  const id = await a.insert({ owner: 'first' }, claim);
  await move(a, b);
  for (let i = 0; i < 3; i++) await a.update(id, { owner: `a${i}` });
  await b.update(id, { owner: 'b' });
  const before = await b.metadata(id);
  const seq = b.generation;
  await assert.rejects(move(a, b), { code: 'EACCESS' });
  assert.equal(b.generation, seq);
  assert.deepEqual(await b.metadata(id), before);
  await move(b, c);
  await c.update(id, { owner: 'c' });
  await move(c, b);
  assert.deepEqual(await b.get(id), { owner: 'c' });
  for (let i = 0; i < 70; i++) await b.update(id, { owner: `b${i}` });
  const [version] = (await messageOf(b, id)).versions;
  assert.deepEqual(version.clock.dot, [b.replica, 71]);
  assert.deepEqual(version.clock.seen[b.replica], [[1, 71]]);
});

const ownEntry = async (db, id) => {
  const message = await messageOf(db, id);
  assert.equal(message.versions.length, 1);
  const [{ clock }] = message.versions;
  assert.equal(clock.dot[0], db.replica);
  return clock.seen[db.replica];
};

// Edits past the interval limit on a lineage that starts after kept dots
const editMany = async (db, id, count = 200) => {
  for (let i = 0; i < count; i++) await db.update(id, { edit: i });
};

// Competing heads of two lineages, resolved by an edit naming both
const resolve = async (db, id) => {
  const parents = await db.heads(id);
  assert.equal(parents.length, 2);
  await db.set(id, { resolved: true }, { parents });
};

test('a local record inserted after eviction keeps editing', async (t) => {
  const [a] = await openMany(t, 1);
  const id = await a.insert({ n: 1 }, { entity, sync: 'local' });
  await a.update(id, { n: 2 });
  assert.equal(await a.evict(id), true);
  await a.insert({ n: 3 }, { id, entity, sync: 'local' });
  await editMany(a, id);
  await a.setPolicy(id, 'snapshot');
  assert.deepEqual(await ownEntry(a, id), [[3, 203]]);
  await a.delete(id);
  assert.equal(await a.get(id), null);
});

test('a record created after eviction meets the old one', async (t) => {
  const [a, peer] = await openMany(t, 2);
  const id = await a.insert({ n: 1 }, { entity });
  await a.update(id, { n: 2 });
  await move(a, peer);
  assert.equal(await a.evict(id, { remoteAvailable }), true);
  await a.insert({ n: 3 }, { id, entity });
  await editMany(a, id);
  assert.deepEqual(await ownEntry(a, id), [[3, 203]]);
  await move(peer, a);
  await resolve(a, id);
  assert.deepEqual(await ownEntry(a, id), [[1, 204]]);
  await move(a, peer);
  assert.deepEqual(await peer.heads(id), await a.heads(id));
});

test('an unrelated lineage taken after eviction keeps editing', async (t) => {
  const [a, peer, other] = await openMany(t, 3);
  const id = await a.insert({ n: 1 }, { entity });
  await a.update(id, { n: 2 });
  await move(a, peer);
  assert.equal(await a.evict(id, { remoteAvailable }), true);
  await other.insert({ n: 3 }, { id, entity });
  await move(other, a);
  await editMany(a, id);
  assert.deepEqual(await ownEntry(a, id), [[3, 202]]);
  await move(peer, a);
  await resolve(a, id);
  assert.deepEqual(await ownEntry(a, id), [[1, 203]]);
  await move(a, peer);
  await move(a, other);
  assert.deepEqual(await peer.heads(id), await a.heads(id));
  assert.deepEqual(await other.heads(id), await a.heads(id));
});
