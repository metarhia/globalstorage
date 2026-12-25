'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { setTimeout } = require('node:timers/promises');

const { open } = require('..');
const { createMemoryFiles } = require('../lib/fsi-memory.js');
const { Permissions } = require('../lib/permissions.js');
const editing = require('../lib/editing.js');
const { EditRegistry, EditSession, editingRoute, editParents } = editing;
const { EDIT_REPLICA_LIMIT, EDIT_RECORD_LIMIT } = editing;
const { EDIT_MAX_DURATION, sessionDigest } = editing;

const HUB = '00000000-0000-4000-8000-000000000001';
const DEVICE = '00000000-0000-4000-8000-000000000002';
const hash = (value) => value.toString(16).padStart(64, '0');
const draft = (base = [hash(1)]) => ({
  id: 'doc',
  entity: 'Draft',
  scope: 'global',
  base,
  local: false,
});
const TARGETS = new Map([
  ['Draft', { strategy: 'versioned', local: false }],
  ['Note', { strategy: 'mutable', local: false }],
  ['Diary', { strategy: 'versioned', local: true }],
]);

const createClock = (start = 1000) => {
  let time = start;
  const now = () => time;
  now.advance = (ms) => {
    time += ms;
  };
  return now;
};

const createRegistry = async (options = {}) => {
  const files = options.files ?? createMemoryFiles();
  const changes = [];
  const registry = new EditRegistry(files, {
    replica: options.replica ?? DEVICE,
    now: options.now ?? createClock(),
    changed: (resource) => changes.push(resource),
  });
  await registry.load();
  return { registry, files, changes };
};

// A grant's view of the route, as the sync wiring builds it from access
const peerOf = (rules, replica) => {
  const access = Permissions.local(rules);
  return {
    replica,
    canRead: (resource) => access.permit('read', resource),
    canWrite: (resource) => access.permit('write', resource),
    describe: async (resource) => TARGETS.get(resource.entity) ?? null,
  };
};

const writer = (replica) => peerOf([{ read: true, write: true }], replica);

const registerRequest = (session, options = {}) => ({
  op: 'register',
  session,
  id: options.id ?? 'doc',
  entity: options.entity ?? 'Draft',
  scope: 'global',
  base: options.base === undefined ? [hash(1)] : options.base,
  duration: options.duration ?? 60000,
  reserve: options.reserve ?? false,
});

// A client registry whose uplink is a server registry in memory
const connect = (client, server, peer) => {
  const sent = [];
  const send = async (request) => {
    sent.push(request.op);
    return editingRoute(server, request, peer);
  };
  const detach = client.attach(send);
  return { sent, detach };
};

// The uplink is told in the background: waits until it has answered
const eventually = async (check) => {
  for (let i = 0; i < 200 && !check(); i++) await setTimeout(1);
  assert.ok(check());
};

const fileOf = async (files, session) =>
  JSON.parse(await files.read('edits', `${session}.json`));

test('An edit session is a durable local registration', async () => {
  const now = createClock();
  const { registry, files, changes } = await createRegistry({ now });
  const session = await registry.open(
    { ...draft(), local: true },
    { duration: 5000, reserve: true },
  );
  assert.ok(session instanceof EditSession);
  assert.equal(session.remote, 'local');
  assert.deepEqual(session.base, [hash(1)]);
  assert.equal(session.expires, 6000);
  assert.deepEqual(await fileOf(files, session.session), {
    format: 1,
    session: session.session,
    origin: 'local',
    id: 'doc',
    entity: 'Draft',
    scope: 'global',
    replica: DEVICE,
    base: [hash(1)],
    authored: null,
    started: 1000,
    expires: 6000,
    duration: 5000,
    reserve: true,
    remote: 'local',
  });
  assert.deepEqual(changes, [{ id: 'doc', entity: 'Draft', scope: 'global' }]);

  // A local collection never contacts the uplink
  const sent = [];
  registry.attach(async (request) => sent.push(request));
  const local = await registry.open({ ...draft(), local: true });
  await local.renew({ duration: 1000 });
  await local.release();
  await registry.flush();
  assert.deepEqual(sent, []);

  const reopened = await createRegistry({ files, now });
  assert.equal(reopened.registry.size, 1);
  const again = reopened.registry.own(session.session, 'doc');
  assert.deepEqual(again, {
    id: 'doc',
    entity: 'Draft',
    scope: 'global',
    base: [hash(1)],
    authored: null,
  });
  const tooLong = { duration: EDIT_MAX_DURATION + 1 };
  await assert.rejects(registry.open(draft(), tooLong), RangeError);
  await assert.rejects(
    registry.open({ ...draft(), base: [hash(2), hash(1)] }),
    {
      message: 'Invalid edit target',
    },
  );
});

test('Registrations are acknowledged online and pending offline', async () => {
  const now = createClock();
  const server = await createRegistry({ replica: HUB, now });
  const client = await createRegistry({ now });
  const offline = await client.registry.open(draft());
  assert.equal(offline.remote, 'pending');
  assert.equal(server.registry.size, 0);

  const link = connect(client.registry, server.registry, writer(DEVICE));
  await client.registry.flush();
  assert.equal(offline.remote, 'acknowledged');
  const online = await client.registry.open(draft([hash(2)]));
  await eventually(() => online.remote === 'acknowledged');
  assert.deepEqual(server.registry.bases('doc'), [hash(1), hash(2)]);
  const stored = server.registry.registrations('doc', '');
  assert.ok(stored.every((entry) => entry.origin === 'remote'));
  assert.deepEqual(link.sent, ['register', 'register']);

  // A failed send leaves the session pending, a renewal is sent later
  link.detach();
  await online.renew({ duration: 120000 });
  assert.equal(online.remote, 'pending');
  connect(client.registry, server.registry, writer(DEVICE));
  await client.registry.flush();
  assert.equal(online.remote, 'acknowledged');
  const [entry] = server.registry
    .registrations('doc', '')
    .filter((item) => item.session === online.session);
  assert.equal(entry.expires, now() + 120000);

  const failing = async () => {
    throw new Error('offline');
  };
  client.registry.attach(failing);
  const failed = await client.registry.open(draft());
  await setTimeout(5);
  assert.equal(failed.remote, 'pending');

  // A silent uplink delays nothing: the session stays pending
  const hanging = () => new Promise(() => {});
  client.registry.attach(hanging);
  const silent = await client.registry.open(draft());
  assert.equal(silent.remote, 'pending');
  const expires = await silent.renew();
  assert.equal(expires, now() + 600000);
  assert.equal(await silent.release(), true);
  assert.equal(silent.remote, 'released');
});

test('Renewal of an expired remote session registers it again', async () => {
  const now = createClock();
  const server = await createRegistry({ replica: HUB, now });
  const client = await createRegistry({ now });
  const link = connect(client.registry, server.registry, writer(DEVICE));
  const session = await client.registry.open(draft(), { duration: 1000 });
  await eventually(() => session.remote === 'acknowledged');
  now.advance(1500);
  await server.registry.purge();
  assert.equal(server.registry.size, 0);
  await session.renew({ duration: 2000 });
  await eventually(() => link.sent.length === 3);
  assert.deepEqual(link.sent, ['register', 'renew', 'register']);
  await eventually(() => session.remote === 'acknowledged');
  assert.deepEqual(server.registry.bases('doc'), [hash(1)]);
  await assert.rejects(session.renew({ duration: 0 }), RangeError);
});

test('Release is sent, or kept until the uplink hears it', async () => {
  const now = createClock();
  const server = await createRegistry({ replica: HUB, now });
  const client = await createRegistry({ now });
  const never = await client.registry.open(draft());
  assert.equal(await never.release(), true);
  assert.equal(await never.release(), false);
  assert.deepEqual(await client.files.list('edits'), []);

  const link = connect(client.registry, server.registry, writer(DEVICE));
  const sent = await client.registry.open(draft());
  await eventually(() => sent.remote === 'acknowledged');
  link.detach();
  assert.equal(await sent.release(), true);
  assert.equal(sent.remote, 'released');
  const kept = await fileOf(client.files, sent.session);
  assert.equal(kept.remote, 'released');
  assert.deepEqual(client.registry.bases('doc'), []);
  assert.throws(() => client.registry.own(sent.session, 'doc'), TypeError);
  assert.deepEqual(server.registry.bases('doc'), [hash(1)]);

  connect(client.registry, server.registry, writer(DEVICE));
  await client.registry.flush();
  assert.deepEqual(await client.files.list('edits'), []);
  assert.deepEqual(server.registry.bases('doc'), []);
  assert.equal(client.registry.size, 0);
});

test('A base is kept until release or expiry, revoking nothing', async () => {
  const now = createClock();
  const { registry, files } = await createRegistry({ now });
  const first = await registry.open(draft([hash(1)]), { duration: 1000 });
  const second = await registry.open(draft([hash(2), hash(3)]));
  const mutable = await registry.open({ ...draft(null), entity: 'Note' });
  assert.deepEqual(registry.bases('doc'), [hash(1), hash(2), hash(3)]);
  await second.release();
  assert.deepEqual(registry.bases('doc'), [hash(1)]);
  now.advance(1000);
  assert.deepEqual(registry.bases('doc'), []);
  assert.deepEqual(registry.editing('doc').length, 1);

  // Until a purge, the expired session still knows its base
  const isStored = async () => true;
  const parents = await editParents(registry, first.session, 'doc', isStored);
  assert.deepEqual(parents, [hash(1)]);
  assert.ok(await files.read('edits', `${first.session}.json`));
  assert.throws(() => registry.own(first.session, 'other'), {
    message: 'Unknown edit session',
  });

  // Renewal protects the base again; a write moves it
  await first.renew();
  assert.deepEqual(registry.bases('doc'), [hash(1)]);
  await registry.advance(first.session, 'doc', [hash(4)], null);
  assert.deepEqual(first.base, [hash(4)]);
  assert.deepEqual(registry.bases('doc'), [hash(4)]);
  assert.equal(first.expires, now() + 1000);

  // Expiry ends a local session too: a purge drops it and its file
  now.advance(EDIT_MAX_DURATION);
  assert.equal(await registry.purge(), 2);
  assert.equal(first.remote, 'released');
  assert.throws(() => registry.own(first.session, 'doc'), {
    message: 'Unknown edit session',
  });
  assert.throws(() => registry.own(mutable.session, 'doc'), {
    message: 'Unknown edit session',
  });
  assert.deepEqual(await files.list('edits'), []);
  await assert.rejects(first.renew(), { message: 'Unknown edit session' });
});

test('Route checks rights, replicas and limits', async () => {
  const now = createClock();
  const { registry } = await createRegistry({ replica: HUB, now });
  const session = () => crypto.randomUUID();
  const peer = writer(DEVICE);
  const denied = { code: 'EACCESS', message: 'Globalstorage access denied' };

  const anonymous = { ...peer, replica: undefined };
  await assert.rejects(
    editingRoute(registry, registerRequest(session()), anonymous),
    denied,
  );
  const reader = peerOf([{ read: true }], DEVICE);
  await assert.rejects(
    editingRoute(registry, registerRequest(session()), reader),
    denied,
  );
  const diary = registerRequest(session(), { entity: 'Diary' });
  await assert.rejects(editingRoute(registry, diary, peer), denied);
  const unknown = registerRequest(session(), { entity: 'Unknown' });
  await assert.rejects(editingRoute(registry, unknown, peer), denied);

  const invalid = { code: 'EPROTOCOL', message: 'Invalid editing request' };
  const malformed = [
    { op: 'register' },
    { ...registerRequest(session()), extra: true },
    registerRequest('not-a-uuid'),
    registerRequest(session(), { base: null }),
    registerRequest(session(), { entity: 'Note', base: [hash(1)] }),
    registerRequest(session(), { duration: 0 }),
    { op: 'list', ids: [] },
    { op: 'list', ids: Array.from({ length: 65 }, (_, i) => `id-${i}`) },
    { op: 'constructor' },
    { op: 'renew', session: session() },
  ];
  for (const request of malformed) {
    await assert.rejects(editingRoute(registry, request, peer), invalid);
  }
  const note = registerRequest(session(), { entity: 'Note', base: null });
  await editingRoute(registry, note, peer);

  // The 65th registration of one replica
  const limited = {
    code: 'ELIMIT',
    message: 'Edit registration limit reached',
  };
  for (let i = 1; i < EDIT_REPLICA_LIMIT; i++) {
    const id = i < EDIT_RECORD_LIMIT ? 'doc' : `doc-${i}`;
    await editingRoute(registry, registerRequest(session(), { id }), peer);
  }
  const last = registerRequest(session());
  await assert.rejects(editingRoute(registry, last, peer), limited);
  const next = registerRequest(session(), { id: 'doc-next' });
  await assert.rejects(editingRoute(registry, next, peer), limited);
  const other = writer('device-b');
  const reply = await editingRoute(registry, last, other);
  assert.equal(reply.others.length, EDIT_RECORD_LIMIT);

  // Another replica's session: no renewal and no release
  const foreign = registerRequest(session(), { reserve: true });
  await editingRoute(registry, foreign, other);
  const renew = { op: 'renew', session: foreign.session, duration: 1000 };
  const release = { op: 'release', session: foreign.session };
  await assert.rejects(editingRoute(registry, renew, peer), denied);
  await assert.rejects(editingRoute(registry, release, peer), denied);
  await assert.rejects(editingRoute(registry, foreign, peer), denied);
  const missing = { op: 'renew', session: session(), duration: 1000 };
  await assert.rejects(editingRoute(registry, missing, peer), {
    code: 'ENOTFOUND',
    message: 'Edit session not found',
  });
  const unknownRelease = { op: 'release', session: session() };
  assert.equal(await editingRoute(registry, unknownRelease, peer), true);

  // A server's own session is not a client's to change
  const own = await registry.open(draft());
  const takeover = { op: 'release', session: own.session };
  await assert.rejects(editingRoute(registry, takeover, peer), denied);
  const renewed = await editingRoute(registry, renew, other);
  assert.equal(renewed.expires, now() + 1000);
  const capped = { ...renew, duration: EDIT_MAX_DURATION * 2 };
  const clamped = await editingRoute(registry, capped, other);
  assert.equal(clamped.expires, now() + EDIT_MAX_DURATION);
  assert.equal(await editingRoute(registry, release, other), true);
});

test('Registrations are shown only to readers of the record', async () => {
  const now = createClock();
  const { registry, changes } = await createRegistry({ replica: HUB, now });
  const reservation = registerRequest(crypto.randomUUID(), { reserve: true });
  const reserved = await editingRoute(registry, reservation, writer(DEVICE));
  assert.deepEqual(reserved.others, []);

  // A second grant may write but not read: it learns nothing
  const blind = peerOf([{ entity: 'Draft', write: true }], 'b');
  const request = registerRequest(crypto.randomUUID());
  const reply = await editingRoute(registry, request, blind);
  assert.deepEqual(reply.others, []);
  const listed = await editingRoute(
    registry,
    { op: 'list', ids: ['doc'] },
    blind,
  );
  assert.deepEqual(Object.keys(listed), []);

  // A reader sees both, reservations first, without bases
  const reader = peerOf([{ entity: 'Draft', read: true }], 'c');
  const visible = await editingRoute(
    registry,
    { op: 'list', ids: ['doc', 'other', 'doc'] },
    reader,
  );
  assert.deepEqual(Object.keys(visible), ['doc']);
  assert.equal(visible.doc.length, 2);
  assert.deepEqual(visible.doc[0], {
    session: sessionDigest(reservation.session),
    replica: DEVICE,
    started: 1000,
    expires: 61000,
    reserve: true,
  });
  const otherRecords = peerOf([{ entity: 'Note', read: true }], 'd');
  const hidden = await editingRoute(
    registry,
    { op: 'list', ids: ['doc'] },
    otherRecords,
  );
  assert.deepEqual(Object.keys(hidden), []);
  assert.ok(changes.every((change) => change.id === 'doc'));
  assert.equal(changes.length, 2);
});

test('A foreign reservation never refuses or delays this replica', async () => {
  const now = createClock();
  const server = await createRegistry({ replica: HUB, now });
  const other = await createRegistry({ replica: 'device-b', now });
  connect(other.registry, server.registry, writer('device-b'));
  const theirs = await other.registry.open(draft(), { reserve: true });
  await eventually(() => theirs.remote === 'acknowledged');

  const client = await createRegistry({ now });
  connect(client.registry, server.registry, writer(DEVICE));
  const mine = await client.registry.open(draft(), { reserve: true });
  await eventually(() => mine.remote === 'acknowledged');
  assert.deepEqual(
    mine.others.map((item) => [item.replica, item.reserve, item.origin]),
    [['device-b', true, 'uplink']],
  );

  // A write reaches only its own session, which says nothing of others
  const own = client.registry.own(mine.session, 'doc');
  const known = ['authored', 'base', 'entity', 'id', 'scope'];
  assert.deepEqual(Object.keys(own).sort(), known);
  assert.throws(() => client.registry.own(theirs.session, 'doc'), TypeError);
  assert.throws(() => server.registry.own(theirs.session, 'doc'), TypeError);
  const parents = await editParents(
    client.registry,
    mine.session,
    'doc',
    async () => true,
  );
  assert.deepEqual(parents, [hash(1)]);

  // Retention keeps more for the foreign base and nothing else changes
  assert.deepEqual(server.registry.bases('doc'), [hash(1)]);
  await client.registry.advance(mine.session, 'doc', [hash(2)], null);
  await setTimeout(5);
  assert.deepEqual(server.registry.bases('doc'), [hash(1), hash(2)]);
  assert.equal(mine.remote, 'acknowledged');

  // Expiry of the reservation revokes nothing on either side
  now.advance(EDIT_MAX_DURATION);
  assert.deepEqual(server.registry.editing('doc'), []);
  assert.deepEqual(other.registry.own(theirs.session, 'doc').base, [hash(1)]);
  await client.registry.refresh(['doc']);
  assert.deepEqual(mine.others, []);

  // The registry offers write paths nothing that consults other replicas
  const methods = Object.getOwnPropertyNames(EditRegistry.prototype).sort();
  assert.deepEqual(methods, [
    'advance',
    'attach',
    'bases',
    'constructor',
    'editing',
    'flush',
    'load',
    'localTarget',
    'open',
    'own',
    'purge',
    'refresh',
    'registerRemote',
    'registrations',
    'release',
    'releaseRemote',
    'remember',
    'remoteEntry',
    'renew',
    'renewRemote',
    'replica',
    'sessionOf',
    'settle',
    'size',
  ]);
});

test('A storage write with a foreign reservation succeeds', async (t) => {
  const schema = { entities: { Draft: { strategy: 'versioned' } } };
  const storage = await open({ memory: true, schema });
  t.after(() => storage.close());
  const id = 'doc';
  await storage.insert({ title: 'first' }, { id, entity: 'Draft' });
  const heads = await storage.heads(id);
  const server = await createRegistry({ replica: HUB });
  const reservation = registerRequest(crypto.randomUUID(), {
    base: heads,
    reserve: true,
  });
  await editingRoute(server.registry, reservation, writer('device-b'));
  const session = await server.registry.open({ ...draft(heads), local: false });
  const isStored = async (revision) =>
    (await storage.describeHistory(id)).order.includes(revision);
  const parents = await editParents(
    server.registry,
    session.session,
    id,
    isStored,
  );
  const revision = await storage.update(id, { title: 'second' }, { parents });
  assert.ok(revision);
  assert.ok(await storage.delete(id));
  assert.equal(server.registry.editing(id).length, 2);
});

test('A late save after its base is compacted writes nothing', async (t) => {
  const schema = { entities: { Draft: { strategy: 'versioned' } } };
  const storage = await open({ memory: true, schema });
  t.after(() => storage.close());
  const id = 'doc';
  await storage.insert({ step: 0 }, { id, entity: 'Draft' });
  const base = await storage.heads(id);
  const { registry } = await createRegistry({ replica: storage.replica });
  const session = await registry.open({ ...draft(base), local: true });
  for (let step = 1; step <= 20; step++) await storage.update(id, { step });
  await storage.compact(id);
  const history = await storage.describeHistory(id);
  assert.equal(history.order.includes(base[0]), false);
  const before = await storage.metadata(id);
  const isStored = async (revision) =>
    (await storage.describeHistory(id)).order.includes(revision);
  await assert.rejects(editParents(registry, session.session, id, isStored), {
    code: 'ECONFLICT',
    message: 'Edit base is no longer available',
  });
  assert.deepEqual(await storage.metadata(id), before);
  assert.deepEqual(registry.own(session.session, id).base, base);
});

test('Many sessions leave no files or entries behind', async () => {
  const now = createClock();
  const { registry, files } = await createRegistry({ replica: HUB, now });
  for (let i = 0; i < 2000; i++) {
    const session = await registry.open({
      ...draft(),
      id: `doc-${i}`,
      local: true,
    });
    await session.release();
  }
  assert.equal(registry.size, 0);
  assert.deepEqual(await files.list('edits'), []);
  assert.deepEqual(registry.editing('doc-0'), []);

  for (let replica = 0; replica < 40; replica++) {
    const peer = writer(`device-${replica}`);
    for (let i = 0; i < EDIT_REPLICA_LIMIT; i++) {
      const request = registerRequest(crypto.randomUUID(), {
        id: `doc-${i}`,
        duration: 1000,
      });
      await editingRoute(registry, request, peer);
    }
  }
  assert.equal(registry.size, 40 * EDIT_REPLICA_LIMIT);
  now.advance(1000);
  // A full replica purges expired entries before refusing
  const peer = writer('device-0');
  await editingRoute(registry, registerRequest(crypto.randomUUID()), peer);
  assert.equal(registry.size, 1);
  now.advance(60000);
  assert.equal(await registry.purge(), 1);
  assert.equal(registry.size, 0);
  assert.deepEqual(await files.list('edits'), []);

  // What the uplink reports is bounded and expires
  for (let i = 0; i < 1500; i++) {
    registry.remember(`doc-${i}`, [
      {
        session: sessionDigest(crypto.randomUUID()),
        replica: 'device-b',
        started: now(),
        expires: now() + 1000,
        reserve: false,
      },
    ]);
  }
  assert.deepEqual(registry.editing('doc-0'), []);
  assert.equal(registry.editing('doc-1499').length, 1);
  now.advance(1000);
  assert.deepEqual(registry.editing('doc-1499'), []);

  const reopened = new EditRegistry(files, { replica: HUB, now });
  await reopened.load();
  assert.equal(reopened.size, 0);
});

test('Load purges expired entries and drops damaged files', async () => {
  const now = createClock();
  const { registry, files } = await createRegistry({ replica: HUB, now });
  const request = registerRequest(crypto.randomUUID(), { duration: 1000 });
  await editingRoute(registry, request, writer(DEVICE));
  const local = await registry.open(draft(), { duration: 1000 });
  now.advance(1000);
  const reopened = await createRegistry({ files, replica: HUB, now });
  assert.equal(reopened.registry.size, 0);
  assert.equal(local.remote, 'pending');
  assert.deepEqual(await files.list('edits'), []);
  // Damaged files are removed and returned, and the load goes on
  const kept = await reopened.registry.open(draft());
  await files.write('edits', `${crypto.randomUUID()}.json`, '{"format":1}');
  await files.write('edits', `${crypto.randomUUID()}.json`, '{"form');
  const damaged = new EditRegistry(files, { replica: HUB, now });
  const problems = await damaged.load();
  assert.deepEqual(
    problems.map((error) => error.code),
    ['ECORRUPT', 'ECORRUPT'],
  );
  assert.deepEqual(await files.list('edits'), [`${kept.session}.json`]);
  assert.equal(damaged.size, 1);
  assert.throws(() => new EditRegistry(files, { replica: '' }), TypeError);
});

test('No lock is held across a remote call or the records lock', async () => {
  const now = createClock();
  const { registry, files } = await createRegistry({ now });
  const pending = Promise.withResolvers();
  const calls = [];
  registry.attach((request) => {
    calls.push(request.op);
    return pending.promise;
  });
  const session = await registry.open(draft());
  assert.equal(session.remote, 'pending');
  assert.deepEqual(calls, ['register']);

  // While the uplink is silent, every other operation completes
  const other = await registry.open({ ...draft(), local: true });
  await other.renew();
  assert.deepEqual(registry.bases('doc'), [hash(1)]);
  await files.lock('records', 'exclusive', async () => {
    await registry.advance(other.session, 'doc', [hash(5)], null);
    assert.deepEqual(registry.own(other.session, 'doc').base, [hash(5)]);
  });
  await other.release();
  pending.resolve({ expires: now() + 1000, others: [] });
  await eventually(() => session.remote === 'acknowledged');

  // A malformed reply is not an acknowledgement
  const malformed = Promise.withResolvers();
  registry.attach(async () => {
    malformed.resolve();
    return { expires: 1, others: [{ session: 'x' }] };
  });
  const refused = await registry.open(draft());
  await malformed.promise;
  await setTimeout(5);
  assert.equal(refused.remote, 'pending');
  registry.attach(async () => ({ doc: [{ session: 'x' }] }));
  await assert.rejects(registry.refresh(['doc']), { code: 'EPROTOCOL' });
  registry.attach(async () => ({ unasked: [] }));
  await assert.rejects(registry.refresh(['doc']), { code: 'EPROTOCOL' });
});

test('A release never overtakes its registration at the uplink', async () => {
  const now = createClock();
  const server = await createRegistry({ replica: HUB, now });
  const client = await createRegistry({ now });
  // The hub answers a registration later than anything else
  let inflight = 0;
  client.registry.attach(async (request) => {
    inflight++;
    try {
      if (request.op === 'register') await setTimeout(20);
      return await editingRoute(server.registry, request, writer(DEVICE));
    } finally {
      inflight--;
    }
  });
  const first = await client.registry.open(draft());
  await setTimeout(1);
  await first.release();
  const second = await client.registry.open(draft());
  await setTimeout(1);
  await second.renew({ duration: 120000 });
  await second.release();
  await eventually(() => client.registry.size === 0 && inflight === 0);
  assert.deepEqual(server.registry.registrations('doc', ''), []);
});

test('Sends behind a hung one join a single waiting send', async () => {
  const now = createClock();
  const client = await createRegistry({ now });
  // The first send hangs; once it ends the uplink fails every call, so the
  // session stays pending and each queued send would go out again
  let calls = 0;
  let end = null;
  const hung = new Promise((resolve) => {
    end = resolve;
  });
  client.registry.attach(async () => {
    calls++;
    if (calls === 1) await hung;
    throw Object.assign(new Error('Offline'), { code: 'ECONNRESET' });
  });
  const session = await client.registry.open(draft());
  await eventually(() => calls === 1);
  for (let i = 0; i < 100; i++) {
    await client.registry.advance(session.session, 'doc', [hash(i + 10)], null);
    await session.renew();
  }
  end();
  await setTimeout(20);
  await client.registry.flush();
  // One send for all 200 requests, and one for the flush
  assert.ok(calls - 1 <= 2, `${calls - 1} calls after the hang`);
  assert.equal(client.registry.sessionOf(session.session).remote, 'pending');
});

test('an expired registration still belongs to its replica', async () => {
  const now = createClock();
  const { registry } = await createRegistry({ replica: HUB, now });
  const owner = writer(DEVICE);
  const other = writer('device-b');
  const request = registerRequest(crypto.randomUUID());
  const { session } = request;
  await editingRoute(registry, request, owner);
  const own = await registry.open(draft(), { duration: 60000 });
  now.advance(60000);
  const denied = { code: 'EACCESS' };
  const taken = registerRequest(own.session);
  for (const theirs of [request, taken]) {
    const release = { op: 'release', session: theirs.session };
    await assert.rejects(editingRoute(registry, theirs, other), denied);
    await assert.rejects(editingRoute(registry, release, other), denied);
  }
  assert.equal(registry.own(own.session, 'doc').id, 'doc');
  await editingRoute(registry, request, owner);
  const list = { op: 'list', ids: ['doc'] };
  const { doc } = await editingRoute(registry, list, other);
  assert.deepEqual(
    doc.map((item) => item.session),
    [sessionDigest(session)],
  );
});

test('one replica leaves room for others in a record', async () => {
  const { registry } = await createRegistry({ replica: HUB });
  const crowd = writer(DEVICE);
  const other = writer('device-b');
  const plain = registerRequest(crypto.randomUUID());
  await editingRoute(registry, plain, other);
  const reserve = () => registerRequest(crypto.randomUUID(), { reserve: true });
  for (let i = 0; i < 4; i++) await editingRoute(registry, reserve(), crowd);
  const limited = { code: 'ELIMIT' };
  await assert.rejects(editingRoute(registry, reserve(), crowd), limited);
  // The node's own sessions have no such limit, a reply still does
  for (let i = 0; i < 70; i++) {
    await registry.open(draft(), { reserve: true });
  }
  const list = { op: 'list', ids: ['doc'] };
  const { doc } = await editingRoute(registry, list, other);
  const replicas = doc.map((item) => item.replica);
  assert.equal(replicas.length, 9);
  assert.equal(replicas.at(-1), 'device-b');
});
