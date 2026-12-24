'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { open, Permissions, createMemoryFiles, generateKeys } = require('..');
const { registerStorage } = require('..');
const { versionDigest, versionId } = require('../lib/revisions.js');
const { logicalRevision } = require('../lib/records.js');
const { nodeFolder } = require('./utils/layout.js');
const { useTemp } = require('./utils/temp.js');
const { shareDataKey } = require('./utils/keys.js');
const { Connection, createHost, ROUTES } = require('./utils/metacom.js');
const { exportAll } = require('./utils/pages.js');

const rules = [{ read: true, write: true, delete: true }];
const access = Permissions.local(rules);
const entities = {
  draft: { strategy: 'versioned', sync: 'snapshot' },
  book: { strategy: 'versioned' },
};
const schema = { entities };
const entity = 'draft';
const OUTSIDER = '00000000-0000-4000-8000-0000000000cc';

const openPair = async (t, options = {}) => {
  const a = await open({ memory: true, schema, ...options });
  const b = await open({ memory: true, schema, ...options });
  t.after(() => Promise.all([a.close(), b.close()]));
  return { a, b };
};

const move = async (from, to, grant = access) => {
  const records = await exportAll(from, grant);
  await to.sync.importPage(records, { access: grant });
  return records;
};

const messageOf = async (from, id) => {
  const page = await from.sync.exportPage(null, {
    access,
    selection: { ids: [id] },
  });
  return page.records[0];
};

const clocksOf = async (from, id) => {
  const message = await messageOf(from, id);
  return message.versions.map((version) => version.clock);
};

const versionOf = async (message, state, clock, schemaVersion = 1) => {
  const digest = await versionDigest(state);
  const id = await versionId(message, schemaVersion, clock, digest);
  return { id, schema: schemaVersion, clock, state };
};

// A versions message for the given entries, with a consistent header
const offerOf = async (message, versions) => {
  const sorted = versions.toSorted((x, y) => (x.id < y.id ? -1 : 1));
  const heads = sorted.map((version) => version.id);
  const deleted = sorted.length === 1 && !sorted[0].state.present;
  const header = { ...message, heads, deleted, versions: sorted };
  header.revision = await logicalRevision(header);
  return header;
};

const present = (value) => ({ present: true, value });

const replicaId = (index) =>
  `00000000-0000-4000-8000-${`${index}`.padStart(12, '0')}`;

test('policies default by strategy and refuse other names', async (t) => {
  const db = await open({
    memory: true,
    schema: {
      entities: {
        note: { fields: { text: 'string' } },
        entry: { strategy: 'immutable' },
        book: { strategy: 'versioned' },
        draft: { strategy: 'versioned', sync: 'snapshot' },
        secret: { sync: 'local' },
      },
    },
  });
  t.after(() => db.close());
  const policies = ['note', 'entry', 'book', 'draft', 'secret', 'record'].map(
    (name) => db.entity(name).sync,
  );
  assert.deepEqual(policies, [
    'snapshot',
    'snapshot',
    'history',
    'snapshot',
    'local',
    'snapshot',
  ]);
  const invalid = [
    { note: { sync: 'sync' } },
    { note: { sync: 'history' } },
    { entry: { strategy: 'immutable', sync: 'history' } },
    { draft: { strategy: 'versioned', sync: 'everything' } },
  ];
  for (const definition of invalid) {
    await assert.rejects(
      open({ memory: true, schema: { entities: definition } }),
      {
        code: 'ESCHEMA',
      },
    );
  }
  const note = await db.insert({ text: 'one' }, { entity: 'note' });
  assert.equal((await db.metadata(note)).sync, 'snapshot');
  const events = [];
  db.on('change', (event) => events.push(event.sync));
  const book = await db.insert({ n: 1 }, { entity: 'book' });
  await db.insert({ n: 1 }, { entity: 'draft', sync: 'local' });
  assert.deepEqual(events, ['history', 'local']);
  const wrong = [
    db.insert({ n: 1 }, { entity: 'book', sync: 'snapshot' }),
    db.insert({ n: 1 }, { entity: 'note', sync: 'history' }),
    db.insert({ n: 1 }, { entity: 'note', sync: 'sync' }),
  ];
  for (const write of wrong) await assert.rejects(write, { code: 'ESCHEMA' });
  await assert.rejects(db.setPolicy(note, 'sync'), TypeError);
  await assert.rejects(db.setPolicy(book, 'snapshot'), {
    code: 'ESCHEMA',
    message: 'Synchronization policy differs from the entity',
  });
  const local = await db.setPolicy(book, 'local');
  assert.equal(local, (await db.metadata(book)).revision);
  await assert.rejects(db.setPolicy(book, 'history'), {
    code: 'EPRIVATEHISTORY',
  });
});

test('a private snapshot record publishes only its head', async (t) => {
  const { a: source, b: peer } = await openPair(t);
  const id = await source.insert(
    { text: 'private' },
    { entity, sync: 'local' },
  );
  const privateHeads = await source.heads(id);
  await source.update(id, { text: 'published' });
  assert.equal(
    (await source.sync.exportPage(null, { access })).records.length,
    0,
  );
  const revision = await source.setPolicy(id, 'snapshot');
  assert.equal((await source.metadata(id)).sync, 'snapshot');
  assert.equal(revision, (await source.metadata(id)).revision);
  const records = await move(source, peer);
  const wire = JSON.stringify(records);
  assert.equal(wire.includes(privateHeads[0]), false);
  assert.equal(wire.includes('private'), false);
  assert.equal(wire.includes('parents'), false);
  assert.equal(records[0].kind, 'versions');
  assert.deepEqual(await peer.get(id), { text: 'published' });
  assert.deepEqual(await peer.heads(id), await source.heads(id));
  assert.equal((await peer.describeHistory(id)).order.length, 1);
  assert.equal((await source.describeHistory(id)).order.length, 2);
});

test('linear snapshot edits arrive as one version', async (t) => {
  const { a, b } = await openPair(t);
  const id = await a.insert({ n: 0 }, { entity });
  for (let n = 1; n <= 3; n++) await a.update(id, { n });
  await move(a, b);
  assert.deepEqual(await b.get(id), { n: 3 });
  assert.deepEqual(await b.heads(id), await a.heads(id));
  const [left, right] = [await a.metadata(id), await b.metadata(id)];
  assert.equal(left.revision, right.revision);
  assert.equal((await b.describeHistory(id)).order.length, 1);
  const clocks = await clocksOf(a, id);
  assert.deepEqual(clocks, [
    { dot: [a.replica, 4], seen: { [a.replica]: [[1, 4]] } },
  ]);
  const seq = b.generation;
  await move(a, b);
  assert.equal(b.generation, seq);
  await b.update(id, { n: 4 });
  await move(b, a);
  assert.deepEqual(await a.get(id), { n: 4 });
  assert.equal((await a.describeHistory(id)).order.length, 5);
});

test('concurrent disjoint edits converge to one version', async (t) => {
  const { a, b } = await openPair(t);
  const id = await a.insert({ x: 0, y: 0 }, { entity });
  await move(a, b);
  await a.update(id, { x: 1 });
  await b.update(id, { y: 1 });
  await move(a, b);
  assert.deepEqual(await b.get(id), { x: 1, y: 1 });
  await move(b, a);
  assert.deepEqual(await a.get(id), { x: 1, y: 1 });
  assert.deepEqual(await a.heads(id), await b.heads(id));
  // Both replicas merge the same pair before they see each other's merge
  await a.update(id, { x: 2 });
  await b.update(id, { y: 2 });
  const fromA = await exportAll(a, access);
  const fromB = await exportAll(b, access);
  await b.sync.importPage(fromA, { access });
  await a.sync.importPage(fromB, { access });
  assert.notDeepEqual(await a.heads(id), await b.heads(id));
  await move(a, b);
  await move(b, a);
  const heads = await a.heads(id);
  assert.equal(heads.length, 1);
  assert.deepEqual(await b.heads(id), heads);
  assert.deepEqual(await b.get(id), { x: 2, y: 2 });
  const [clock] = await clocksOf(a, id);
  assert.equal(clock.dot, null);
});

test('same-field edits stay competing heads until resolved', async (t) => {
  const { a, b } = await openPair(t);
  const id = await a.insert({ title: 'first' }, { entity });
  await move(a, b);
  await a.update(id, { title: 'left' });
  await b.update(id, { title: 'right' });
  await move(a, b);
  await move(b, a);
  const heads = await a.heads(id);
  assert.equal(heads.length, 2);
  assert.deepEqual(await b.heads(id), heads);
  await assert.rejects(a.get(id), { code: 'ECONFLICT' });
  const merged = await a.merge(id, heads[0], heads[1]);
  assert.equal(merged.reason, 'conflict');
  await a.set(id, { title: 'both' }, { parents: heads });
  await move(a, b);
  assert.deepEqual(await b.get(id), { title: 'both' });
  assert.deepEqual(await b.heads(id), await a.heads(id));
});

test('two replicas creating one id are unrelated', async (t) => {
  const { a, b } = await openPair(t);
  const id = 'shared';
  await a.insert({ from: 'a' }, { id, entity });
  await b.insert({ from: 'b' }, { id, entity });
  await move(a, b);
  const heads = await b.heads(id);
  assert.equal(heads.length, 2);
  assert.equal((await b.merge(id, heads[0], heads[1])).reason, 'unrelated');
});

test('a deletion version prevails over stale versions', async (t) => {
  const { a, b } = await openPair(t);
  const id = await a.insert({ text: 'alive' }, { entity });
  const alive = await exportAll(a, access);
  await move(a, b);
  await a.delete(id);
  await move(a, b);
  assert.equal(await b.has(id), false);
  const seq = b.generation;
  await b.sync.importPage(alive, { access });
  assert.equal(b.generation, seq);
  assert.equal(await b.has(id), false);
  await move(b, a);
  assert.equal(await a.has(id), false);
});

test('a deletion keeps a concurrent edit as a second head', async (t) => {
  const { a, b } = await openPair(t);
  const id = await a.insert({ text: 'alive' }, { entity });
  await move(a, b);
  await a.delete(id);
  await b.update(id, { text: 'edited' });
  await move(a, b);
  await move(b, a);
  assert.equal((await a.heads(id)).length, 2);
  assert.deepEqual(await a.heads(id), await b.heads(id));
});

test('concurrent deletions end in one head', async (t) => {
  const { a, b } = await openPair(t);
  const id = await a.insert({ text: 'alive' }, { entity });
  await move(a, b);
  await a.delete(id);
  await b.delete(id);
  await move(a, b);
  await move(b, a);
  const heads = await a.heads(id);
  assert.equal(heads.length, 1);
  assert.deepEqual(await b.heads(id), heads);
  assert.equal(await a.has(id), false);
  assert.equal((await a.metadata(id)).deleted, true);
});

test('forged versions are refused and write nothing', async (t) => {
  const { a, b } = await openPair(t);
  const id = await a.insert({ n: 1 }, { entity });
  await move(a, b);
  await b.update(id, { n: 2 });
  const base = await messageOf(a, id);
  const [own] = await clocksOf(b, id);
  const A = a.replica;
  const B = b.replica;
  const valid = await versionOf(base, present({ n: 3 }), {
    dot: [A, 2],
    seen: { [A]: [[1, 2]] },
  });
  const cases = [
    {
      name: 'wrong id',
      code: 'EPROTOCOL',
      message: 'Version digest mismatch',
      offer: async () => {
        const offer = await offerOf(base, [valid]);
        offer.versions[0] = { ...valid, state: present({ n: 99 }) };
        return offer;
      },
    },
    ...[
      [
        'overlapping intervals',
        [
          [1, 2],
          [2, 3],
        ],
      ],
      [
        'descending intervals',
        [
          [4, 4],
          [1, 2],
        ],
      ],
      ['reversed interval', [[2, 1]]],
      ['interval from zero', [[0, 2]]],
      ['floor and extras', [2]],
      [
        '65 intervals',
        Array.from({ length: 65 }, (_, i) => [2 * i + 2, 2 * i + 2]),
      ],
    ].map(([name, entry]) => ({
      name,
      code: 'EPROTOCOL',
      message: 'Invalid version clock',
      clock: { dot: [A, 2], seen: { [A]: entry } },
    })),
    {
      name: 'adjacent intervals',
      code: 'EPROTOCOL',
      message: 'Invalid version clock',
      clock: {
        dot: [A, 2],
        seen: {
          [A]: [
            [1, 1],
            [2, 2],
          ],
        },
      },
    },
    {
      name: 'dot outside seen',
      code: 'EPROTOCOL',
      message: 'Invalid version clock',
      clock: { dot: [A, 3], seen: { [A]: [[1, 2]] } },
    },
    {
      name: 'oversized clock',
      code: 'EPROTOCOL',
      message: 'Invalid version clock',
      clock: () => {
        const seen = { [A]: [[1, 2]] };
        for (let i = 0; i < 256; i++) {
          seen[replicaId(i + 1)] = [[1, 1]];
        }
        return { dot: [A, 2], seen };
      },
    },
    {
      name: 'unseen own counter',
      code: 'EPROTOCOL',
      message: 'Version clock names an unknown local version',
      clock: { dot: [A, 2], seen: { [A]: [[1, 2]], [B]: [[1, 5]] } },
    },
    {
      name: 'own dot not known here',
      code: 'EPROTOCOL',
      message: 'Version clock names an unknown local version',
      clock: { dot: [B, 1], seen: { [A]: [[1, 2]], [B]: [[1, 1]] } },
    },
    {
      name: 'own dot reused',
      code: 'EPROTOCOL',
      message: 'Version dot collision',
      clock: own,
    },
    {
      name: 'dot of a stored version reused',
      code: 'EPROTOCOL',
      message: 'Version dot collision',
      clock: { dot: [A, 1], seen: { [A]: [[1, 1]], [OUTSIDER]: [[1, 1]] } },
    },
    {
      name: 'versions that are not heads',
      code: 'EPROTOCOL',
      message: 'Offered versions are not heads',
      offer: async () => {
        const later = await versionOf(base, present({ n: 4 }), {
          dot: [A, 3],
          seen: { [A]: [[1, 3]] },
        });
        return offerOf(base, [valid, later]);
      },
    },
    {
      name: 'injected parents',
      code: 'EPROTOCOL',
      message: 'Invalid version offer',
      offer: async () => {
        const offer = await offerOf(base, [valid]);
        offer.versions[0] = { ...valid, parents: (await b.heads(id)).slice() };
        return offer;
      },
    },
    {
      name: 'heads that differ from the versions',
      code: 'EPROTOCOL',
      message: 'Invalid version offer',
      offer: async () => {
        const offer = await offerOf(base, [valid]);
        return { ...offer, versions: [] };
      },
    },
    {
      name: 'deletion flag that differs from the state',
      code: 'EPROTOCOL',
      message: 'Revision deletion state mismatch',
      offer: async () => {
        const offer = await offerOf(base, [valid]);
        return { ...offer, deleted: true };
      },
    },
    {
      name: '257 versions',
      code: 'EPROTOCOL',
      message: 'Invalid version offer',
      offer: async () => {
        const versions = [];
        for (let i = 0; i < 257; i++) {
          const replica = replicaId(i + 1);
          const clock = { dot: [replica, 1], seen: { [replica]: [[1, 1]] } };
          versions.push(await versionOf(base, present({ i }), clock));
        }
        return offerOf(base, versions);
      },
    },
    {
      name: 'another schema',
      code: 'ESCHEMA',
      offer: async () => {
        const version = await versionOf(
          base,
          present({ n: 3 }),
          valid.clock,
          2,
        );
        return offerOf(base, [version]);
      },
    },
    {
      name: 'message over the page budget',
      code: 'ELIMIT',
      offer: async () => {
        const large = present({ text: 'x'.repeat(1024 * 1024) });
        return offerOf(base, [await versionOf(base, large, valid.clock)]);
      },
    },
  ];
  const before = await b.metadata(id);
  for (const item of cases) {
    const clock = typeof item.clock === 'function' ? item.clock() : item.clock;
    const offer = item.offer
      ? await item.offer()
      : await offerOf(base, [await versionOf(base, present({ n: 3 }), clock)]);
    const expected = { code: item.code };
    if (item.message) expected.message = item.message;
    await assert.rejects(
      b.sync.importPage([offer], { access }),
      expected,
      item.name,
    );
    assert.deepEqual(await b.metadata(id), before, item.name);
    assert.equal((await b.describeHistory(id)).order.length, 2, item.name);
  }
  await b.sync.importPage([await offerOf(base, [valid])], { access });
  assert.equal((await b.heads(id)).length, 2);
});

test('a forged version cannot resurrect a deleted record', async (t) => {
  const { a, b } = await openPair(t);
  const id = await a.insert({ text: 'alive' }, { entity });
  await move(a, b);
  await a.delete(id);
  const deletion = await messageOf(a, id);
  await b.sync.importPage([deletion], { access });
  const before = await b.metadata(id);
  const [tombstone] = deletion.versions;
  const reused = {
    ...tombstone,
    state: present({ text: 'back' }),
  };
  const collision = await versionOf(deletion, present({ text: 'back' }), {
    dot: tombstone.clock.dot,
    seen: { ...tombstone.clock.seen, [OUTSIDER]: [[1, 1]] },
  });
  const concurrent = await versionOf(deletion, present({ text: 'back' }), {
    dot: [OUTSIDER, 1],
    seen: { [OUTSIDER]: [[1, 1]] },
  });
  const tombstoneOffer = await offerOf(deletion, [tombstone]);
  const forged = [
    [{ ...tombstoneOffer, versions: [reused] }, 'Version digest mismatch'],
    [await offerOf(deletion, [collision]), 'Version dot collision'],
  ];
  for (const [offer, message] of forged) {
    const refused = b.sync.importPage([offer], { access });
    await assert.rejects(refused, { code: 'EPROTOCOL', message });
    assert.deepEqual(await b.metadata(id), before);
  }
  // A concurrent edit stays beside the deletion; it never replaces it
  await b.sync.importPage([await offerOf(deletion, [concurrent])], { access });
  const heads = await b.heads(id);
  assert.equal(heads.length, 2);
  assert.ok(heads.includes(tombstone.id));
});

test('revision routes serve history records only', async (t) => {
  const { a, b } = await openPair(t);
  const draft = await a.insert({ n: 1 }, { entity });
  const book = await a.insert({ n: 1 }, { entity: 'book' });
  const hidden = await a.insert({ n: 1 }, { entity: 'book', sync: 'local' });
  const offer = async (id) => ({
    id,
    revision: (await a.metadata(id)).revision,
  });
  for (const id of [draft, hidden]) {
    await assert.rejects(
      a.sync.revisionNodes(await offer(id), null, { access }),
      {
        code: 'EACCESS',
      },
    );
  }
  const page = await a.sync.revisionNodes(await offer(book), null, { access });
  assert.equal(page.nodes.length, 1);
  const header = await messageOf(a, draft);
  const { versions, ...rest } = header;
  assert.equal(versions.length, 1);
  const history = { ...rest, kind: 'revisions' };
  await assert.rejects(b.sync.importPage([history], { access }), {
    code: 'EPROTOCOL',
    message: 'Wrong record message',
  });
  const bookMessage = await messageOf(a, book);
  const swapped = { ...bookMessage, kind: 'versions', versions };
  await assert.rejects(b.sync.importPage([swapped], { access }), {
    code: 'EPROTOCOL',
    message: 'Wrong record message',
  });
  assert.equal(await b.has(draft), false);
  assert.equal(await b.has(book), false);
});

test('history imports refuse version nodes', async (t) => {
  const { a, b } = await openPair(t);
  const id = await a.insert({ n: 1 }, { entity: 'book' });
  const records = await exportAll(a, access);
  const clock = { dot: [a.replica, 1], seen: { [a.replica]: [[1, 1]] } };
  await assert.rejects(
    b.sync.importPage(records, {
      access,
      async revisionNodes(offer, cursor, request) {
        const page = await a.sync.revisionNodes(offer, cursor, {
          access,
          ...request,
        });
        const nodes = page.nodes.map((item) => ({
          ...item,
          node: { ...item.node, clock, digest: '0'.repeat(64) },
        }));
        return { ...page, nodes };
      },
    }),
    { code: 'EPROTOCOL' },
  );
  assert.equal(await b.has(id), false);
});

test('stored nodes follow the collection policy', async (t) => {
  for (const [first, second] of [
    ['history', 'snapshot'],
    ['snapshot', 'history'],
  ]) {
    const path = await useTemp(t);
    const definition = (sync) => ({
      entities: { doc: { strategy: 'versioned', sync } },
    });
    const db = await open({ path, schema: definition(first) });
    const id = await db.insert({ n: 1 }, { entity: 'doc' });
    await db.close();
    const reopened = await open({ path, schema: definition(second) });
    try {
      await assert.rejects(reopened.get(id), { code: 'ECORRUPT' });
    } finally {
      await reopened.close();
    }
  }
});

test('authority versions are adopted and fenced', async (t) => {
  const keys = await generateKeys('sign');
  const signer = { keyId: 'operator', ...keys };
  const otherKeys = await generateKeys('sign');
  const other = { keyId: 'operator', ...otherKeys };
  const claims = {
    entities: {
      claim: { strategy: 'versioned', sync: 'snapshot', authority: 'operator' },
    },
  };
  const options = { memory: true, schema: claims };
  const a = await open({ ...options, signer });
  const b = await open({ ...options, resolveSigner: () => signer.publicKey });
  const c = await open({ ...options, signer: other });
  t.after(() => Promise.all([a.close(), b.close(), c.close()]));
  const id = await a.insert({ owner: 'first' }, { entity: 'claim' });
  const first = await exportAll(a, access);
  await b.sync.importPage(first, { access });
  await assert.rejects(b.update(id, { owner: 'other' }), { code: 'EACCESS' });
  await a.update(id, { owner: 'second' });
  await a.update(id, { owner: 'third' });
  await move(a, b);
  assert.deepEqual(await b.heads(id), await a.heads(id));
  assert.deepEqual(await b.get(id), { owner: 'third' });
  const seq = b.generation;
  await assert.rejects(b.sync.importPage(first, { access }), {
    code: 'EACCESS',
  });
  await c.insert({ owner: 'intruder' }, { id, entity: 'claim' });
  await assert.rejects(move(c, b), { code: 'EACCESS' });
  assert.equal(b.generation, seq);
  assert.deepEqual(await b.get(id), { owner: 'third' });
});

test('concurrent signed versions are refused', async (t) => {
  const aliceKeys = await generateKeys('sign');
  const bobKeys = await generateKeys('sign');
  const alice = { keyId: 'alice', ...aliceKeys };
  const bob = { keyId: 'bob', ...bobKeys };
  const signers = { alice, bob };
  const resolveSigner = (keyId) => signers[keyId]?.publicKey ?? null;
  const signed = {
    entities: {
      draft: { strategy: 'versioned', sync: 'snapshot', sign: 'required' },
    },
  };
  const options = { memory: true, schema: signed, resolveSigner };
  const a = await open({ ...options, signer: alice });
  const b = await open({ ...options, signer: bob });
  t.after(() => Promise.all([a.close(), b.close()]));
  const id = await a.insert({ n: 1 }, { entity });
  await move(a, b);
  await b.update(id, { n: 2 });
  await move(b, a);
  assert.deepEqual(await a.get(id), { n: 2 });
  await a.update(id, { n: 3 });
  await b.update(id, { n: 4 });
  const before = await b.metadata(id);
  await assert.rejects(move(a, b), {
    code: 'EACCESS',
    message: 'Signed versions are concurrent',
  });
  assert.deepEqual(await b.metadata(id), before);
  assert.equal((await b.describeHistory(id)).order.length, 3);
});

test('a tampered delta version is corrupt on read', async (t) => {
  const files = createMemoryFiles();
  const db = await open({ files, schema });
  t.after(() => db.close());
  const id = await db.insert({ text: 'one', size: 10 }, { entity });
  await db.update(id, { text: 'two' });
  const heads = await db.heads(id);
  assert.equal(heads.length, 1);
  const folder = nodeFolder(id);
  const stored = JSON.parse(await files.read(folder, `${heads[0]}.json`));
  assert.equal(stored.node.kind, 'delta');
  stored.node.data = [[['value', 'text'], 'forged']];
  await files.write(folder, `${heads[0]}.json`, JSON.stringify(stored));
  await assert.rejects(db.get(id), { code: 'ECORRUPT' });
});

test('imports authorize each version before it is stored', async (t) => {
  const a = await open({ memory: true, schema });
  const files = createMemoryFiles();
  const b = await open({ files, schema });
  t.after(() => Promise.all([a.close(), b.close()]));
  const id = await a.insert({ n: 1 }, { entity });
  const records = await exportAll(a, access);
  const readOnly = Permissions.local([{ read: true }]);
  const refusing = Permissions.local(rules, { validate: () => false });
  const silent = Permissions.local(rules, { validate: () => undefined });
  for (const grant of [readOnly, refusing, silent]) {
    await assert.rejects(b.sync.importPage(records, { access: grant }), {
      code: 'EACCESS',
    });
    assert.equal(await b.has(id), false);
    assert.deepEqual(await files.list(nodeFolder(id)), []);
  }
  await a.delete(id);
  const deletion = await exportAll(a, access);
  const writer = Permissions.local([{ read: true, write: true }]);
  await b.sync.importPage(records, { access });
  const seq = b.generation;
  await assert.rejects(b.sync.importPage(deletion, { access: writer }), {
    code: 'EACCESS',
  });
  assert.equal(b.generation, seq);
});

test('a message cannot change the receiver record policy', async (t) => {
  const { a, b } = await openPair(t);
  const id = 'kept-local';
  await a.insert({ n: 1 }, { id, entity });
  await b.insert({ n: 0 }, { id, entity, sync: 'local' });
  const message = await messageOf(a, id);
  for (const forged of [message, { ...message, sync: 'snapshot' }]) {
    await assert.rejects(b.sync.importPage([forged], { access }), {
      code: 'EACCESS',
    });
  }
  const meta = await b.metadata(id);
  assert.equal(meta.sync, 'local');
  assert.deepEqual(await b.get(id), { n: 0 });
});

test('resolving all heads keeps clocks compact', async (t) => {
  const { a, b } = await openPair(t);
  const id = await a.insert({ title: 'start' }, { entity });
  await move(a, b);
  for (let round = 0; round < 20; round++) {
    await a.update(id, { title: `a${round}` });
    await b.update(id, { title: `b${round}` });
    await move(a, b);
    await move(b, a);
    const { versions } = await messageOf(a, id);
    assert.equal(versions.length, 2);
    const theirs = versions.find((item) => item.clock.dot[0] === b.replica).id;
    // A branch from an older parent leaves a gap in this replica's dots
    await a.set(id, { title: `gap${round}` }, { parents: [theirs] });
    await a.set(id, { title: `r${round}` }, { parents: await a.heads(id) });
    await move(a, b);
    const clocks = await clocksOf(b, id);
    assert.equal(clocks.length, 1);
    for (const entry of Object.values(clocks[0].seen)) {
      assert.equal(entry.length, 1);
    }
  }
});

test('an evicted record returns with its own versions', async (t) => {
  const { a, b } = await openPair(t);
  const id = await a.insert({ n: 1 }, { entity });
  await a.update(id, { n: 2 });
  await move(a, b);
  const remoteAvailable = () => true;
  assert.equal(await a.evict(id, { remoteAvailable }), true);
  assert.equal(await a.has(id), false);
  await move(b, a);
  assert.deepEqual(await a.get(id), { n: 2 });
  await a.update(id, { n: 3 });
  const [clock] = await clocksOf(a, id);
  assert.deepEqual(clock.dot, [a.replica, 3]);
});

test('an uplink exchanges sealed versions both ways', async (t) => {
  const [local, remote] = await Promise.all([
    open({ memory: true, schema }),
    open({ memory: true, schema }),
  ]);
  const units = {};
  const permissions = new Permissions();
  const service = registerStorage(createHost(units), remote, {
    permissions,
    methods: ROUTES,
  });
  const { secretKey: key } = await generateKeys('data');
  const socket = new Connection(units);
  socket.open();
  t.after(async () => {
    await local.close();
    await service.close();
    await remote.close();
  });
  const token = permissions.grant(rules, { cipher: key });
  const options = { token, key, peer: 'node', mode: 'manual', access };
  await local.sync.attach(socket, options);
  const id = await local.insert({ n: 0 }, { entity });
  for (let n = 1; n <= 3; n++) await local.update(id, { n });
  await local.sync.sync();
  assert.deepEqual(await remote.get(id), { n: 3 });
  assert.equal((await remote.describeHistory(id)).order.length, 1);
  assert.equal(await local.sync.confirmed(await local.metadata(id)), true);
  await remote.update(id, { n: 4 });
  await local.sync.sync();
  assert.deepEqual(await local.get(id), { n: 4 });
  assert.deepEqual(await local.heads(id), await remote.heads(id));
  const verify = (meta) => local.sync.confirmed(meta);
  assert.equal(await local.evict(id, { remoteAvailable: verify }), true);
  await local.sync.sync();
  assert.deepEqual(await local.get(id), { n: 4 });
  const sent = socket.calls.filter((call) =>
    call.method.endsWith('/importPage'),
  );
  assert.ok(sent.length > 0);
  assert.equal(JSON.stringify(sent).includes('"versions"'), false);
  const isAsked = ({ method }) => method.endsWith('/confirmed');
  const asked = socket.calls.filter(isAsked);
  assert.ok(asked.length > 0);
  assert.equal(JSON.stringify(asked).includes(id), false);
  await local.sync.detach();
});

test('one versions message searches a bounded local history', async (t) => {
  const raw = createMemoryFiles();
  let reads = 0;
  const files = {
    ...raw,
    read(folder, name) {
      if (folder.startsWith('revisions/')) reads++;
      return raw.read(folder, name);
    },
  };
  const a = await open({ memory: true, schema });
  const b = await open({ files, schema });
  t.after(() => Promise.all([a.close(), b.close()]));
  const id = await a.insert({ n: 0 }, { entity });
  await move(a, b);
  for (let n = 1; n <= 300; n++) await b.update(id, { n });
  const base = await messageOf(a, id);
  const versions = [];
  for (let i = 0; i < 64; i++) {
    const replica = replicaId(i + 1);
    const clock = { dot: [replica, 1], seen: { [replica]: [[1, 1]] } };
    versions.push(await versionOf(base, present({ i }), clock));
  }
  reads = 0;
  await b.sync.importPage([await offerOf(base, versions)], { access });
  assert.equal((await b.heads(id)).length, 65);
  assert.ok(reads < 2048, `${reads} node reads`);
});

test('encrypted snapshot collections store sealed versions', async (t) => {
  const sealed = {
    entities: {
      secret: { strategy: 'versioned', sync: 'snapshot', encrypt: 'data' },
    },
  };
  const files = createMemoryFiles();
  const a = await open({ memory: true, schema: sealed });
  const b = await open({ files, schema: sealed });
  t.after(() => Promise.all([a.close(), b.close()]));
  await shareDataKey(a);
  await shareDataKey(b);
  const id = await a.insert({ text: 'classified' }, { entity: 'secret' });
  await a.update(id, { text: 'classified again' });
  await move(a, b);
  assert.deepEqual(await b.get(id), { text: 'classified again' });
  const [head] = await b.heads(id);
  const node = await files.read(nodeFolder(id), `${head}.json`);
  assert.doesNotMatch(node, /classified/);
  await b.update(id, { text: 'answered' });
  await move(b, a);
  assert.deepEqual(await a.get(id), { text: 'answered' });
  assert.deepEqual(await a.heads(id), await b.heads(id));
});

test('compaction keeps what a version merge needs', async (t) => {
  const { a, b } = await openPair(t);
  const id = await a.insert({ title: 'start', n: 0 }, { entity });
  for (let n = 1; n <= 40; n++) await a.update(id, { n });
  await move(a, b);
  await a.update(id, { title: 'left' });
  await b.update(id, { title: 'right' });
  await move(b, a);
  const heads = await a.heads(id);
  assert.equal(heads.length, 2);
  const { removed } = await a.compact(id);
  assert.ok(removed > 0);
  assert.equal((await a.merge(id, heads[0], heads[1])).reason, 'conflict');
  await a.set(id, { title: 'both', n: 40 }, { parents: heads });
  await move(a, b);
  assert.deepEqual(await b.get(id), { title: 'both', n: 40 });
});

test('a present version with a null value needs valid data', async (t) => {
  const { a, b } = await openPair(t);
  const id = await a.insert({ n: 1 }, { entity });
  await move(a, b);
  const base = await messageOf(a, id);
  const clock = { dot: [a.replica, 2], seen: { [a.replica]: [[1, 2]] } };
  const version = await versionOf(base, { present: true, value: null }, clock);
  const before = await b.metadata(id);
  await assert.rejects(
    b.sync.importPage([await offerOf(base, [version])], { access }),
    { code: 'ESCHEMA' },
  );
  assert.deepEqual(await b.metadata(id), before);
  assert.deepEqual(await b.get(id), { n: 1 });
});

test('offered versions may not share a dot', async (t) => {
  const { a, b } = await openPair(t);
  const id = await a.insert({ n: 1 }, { entity });
  const base = await messageOf(a, id);
  const dot = [OUTSIDER, 1];
  const versions = [
    await versionOf(base, present({ n: 2 }), {
      dot,
      seen: { [OUTSIDER]: [[1, 1]], [a.replica]: [[1, 1]] },
    }),
    await versionOf(base, present({ n: 3 }), {
      dot,
      seen: { [OUTSIDER]: [[1, 1]], [replicaId(7)]: [[1, 1]] },
    }),
  ];
  await assert.rejects(
    b.sync.importPage([await offerOf(base, versions)], { access }),
    { code: 'EPROTOCOL', message: 'Version dot collision' },
  );
  assert.equal(await b.has(id), false);
});

test('null record data is refused locally as on import', async (t) => {
  const { a, b } = await openPair(t);
  const refused = { code: 'ESCHEMA', message: 'Record data must be an object' };
  for (const name of ['draft', 'book']) {
    const id = await a.insert({ n: 1 }, { entity: name });
    const before = await a.metadata(id);
    await assert.rejects(a.set(id, null), refused, name);
    await assert.rejects(a.insert(null, { entity: name }), refused, name);
    assert.deepEqual(await a.metadata(id), before, name);
  }
  const id = await a.insert({ n: 1 }, { entity });
  const base = await messageOf(a, id);
  await b.sync.importPage([base], { access });
  const clock = {
    dot: [a.replica, 2],
    seen: { [a.replica]: [[1, 2]] },
  };
  const version = await versionOf(base, { present: true, value: null }, clock);
  await assert.rejects(
    b.sync.importPage([await offerOf(base, [version])], { access }),
    refused,
  );
});

test('a grant of a replica names no unknown edits of others', async (t) => {
  const { a, b: node } = await openPair(t);
  const c = await open({ memory: true, schema });
  t.after(() => c.close());
  const grantOf = (replica) => Permissions.local(rules, { replica });
  const id = await a.insert({ n: 1 }, { entity });
  await move(a, node, grantOf(a.replica));
  const base = await messageOf(a, id);
  const top = Number.MAX_SAFE_INTEGER;
  const own = { [OUTSIDER]: [[1, 1]] };
  const clocks = [
    { dot: [a.replica, 2], seen: { [a.replica]: [[1, 2]] } },
    { dot: [OUTSIDER, 1], seen: { ...own, [a.replica]: [[1, top]] } },
    { dot: [OUTSIDER, 1], seen: { ...own, [a.replica]: [[1, 2]] } },
    { dot: null, seen: { [a.replica]: [[1, 2]] } },
    { dot: [OUTSIDER, 1], seen: { ...own, [replicaId(7)]: [[1, 1]] } },
  ];
  const before = await node.metadata(id);
  for (const clock of clocks) {
    const forged = await versionOf(base, present({ n: 99 }), clock);
    const offer = await offerOf(base, [forged]);
    await assert.rejects(
      node.sync.importPage([offer], { access: grantOf(OUTSIDER) }),
      { code: 'EPROTOCOL', message: 'Version clock names unknown versions' },
    );
  }
  assert.deepEqual(await node.metadata(id), before);
  // What a grant of one replica relays waits for the replica that made it
  await move(node, c);
  await a.update(id, { n: 2 });
  await move(a, c);
  await c.update(id, { n: 3 });
  const relay = () => move(c, node, grantOf(c.replica));
  await assert.rejects(relay(), { code: 'EPROTOCOL' });
  await move(a, node, grantOf(a.replica));
  assert.deepEqual(await node.get(id), { n: 2 });
  await relay();
  assert.deepEqual(await node.get(id), { n: 3 });
  // Another content under an edit the heads have seen
  const seen = { [a.replica]: [[1, 2]], [c.replica]: [[1, 1]] };
  for (const dot of [
    [a.replica, 2],
    [a.replica, 1],
  ]) {
    const other = await versionOf(base, present({ n: 99 }), { dot, seen });
    await assert.rejects(
      node.sync.importPage([await offerOf(base, [other])], {
        access: grantOf(OUTSIDER),
      }),
      { code: 'EPROTOCOL', message: 'Version of another replica differs' },
    );
  }
  assert.deepEqual(await node.get(id), { n: 3 });
});

test('a page of edits under the name of a replica hides none', async (t) => {
  const { a, b: node } = await openPair(t);
  const grantOf = (replica) => Permissions.local(rules, { replica });
  const id = await a.insert({ n: 1 }, { entity });
  await move(a, node, grantOf(a.replica));
  const base = await messageOf(a, id);
  const offers = [];
  for (let n = 2; n <= 5; n++) {
    const clock = { dot: [a.replica, n], seen: { [a.replica]: [[1, n]] } };
    const version = await versionOf(base, present({ n: 90 + n }), clock);
    offers.push(await offerOf(base, [version]));
  }
  const seen = { [a.replica]: [[1, 5]], [OUTSIDER]: [[1, 1]] };
  const clock = { dot: [OUTSIDER, 1], seen };
  const last = await versionOf(base, present({ n: 99 }), clock);
  offers.push(await offerOf(base, [last]));
  const refused = [];
  const refuse = (message, error) => refused.push(error.code);
  await node.sync.importPage(offers, { access: grantOf(OUTSIDER), refuse });
  assert.deepEqual(refused, Array(5).fill('EPROTOCOL'));
  for (let n = 2; n <= 4; n++) {
    await a.update(id, { n });
    await move(a, node, grantOf(a.replica));
    assert.deepEqual(await node.get(id), { n });
  }
});

test('competing heads fit in one page together', async (t) => {
  const { a, b } = await openPair(t);
  const id = await a.insert({ text: '' }, { entity });
  const base = await messageOf(a, id);
  const offers = [];
  for (let i = 1; i <= 4; i++) {
    const clock = {
      dot: [replicaId(i), 1],
      seen: { [replicaId(i)]: [[1, 1]] },
    };
    const state = present({ text: `${i}`.repeat(150 * 1024) });
    offers.push(await offerOf(base, [await versionOf(base, state, clock)]));
  }
  for (const offer of offers.slice(0, 3)) {
    await b.sync.importPage([offer], { access });
  }
  const refused = { code: 'ELIMIT' };
  await assert.rejects(b.sync.importPage([offers[3]], { access }), refused);
  assert.equal((await b.metadata(id)).heads.length, 3);
  // Whoever reads the record can import it, and a resolution makes room
  const c = await open({ memory: true, schema });
  t.after(() => c.close());
  await move(b, c);
  const { heads } = await c.metadata(id);
  assert.equal(heads.length, 3);
  await c.set(id, { text: 'resolved' }, { parents: heads });
  await move(c, b);
  await b.sync.importPage([offers[3]], { access });
  assert.equal((await b.metadata(id)).heads.length, 2);
});

test('a proof carries nothing its signature does not cover', async (t) => {
  const claim = { strategy: 'immutable', authority: 'operator' };
  const signed = { entities: { claim } };
  const keys = await generateKeys('sign');
  const signer = { keyId: 'operator', ...keys };
  const a = await open({ memory: true, schema: signed, signer });
  const resolveSigner = () => keys.publicKey;
  const b = await open({ memory: true, schema: signed, resolveSigner });
  t.after(() => Promise.all([a.close(), b.close()]));
  const id = await a.insert({ n: 1 }, { entity: 'claim' });
  const { records } = await a.sync.exportPage(null, { access });
  const [message] = records;
  const proof = { ...message.proof, note: 'unsigned' };
  const padded = [{ ...message, proof }];
  await assert.rejects(b.sync.importPage(padded, { access }), {
    code: 'EACCESS',
  });
  assert.equal(await b.has(id), false);
  await b.sync.importPage(records, { access });
  assert.deepEqual((await b.metadata(id)).proof, message.proof);
});
