'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { setTimeout: sleep } = require('node:timers/promises');
const fsp = require('node:fs/promises');
const path = require('node:path');

const { open, createMemoryFiles, Permissions } = require('..');
const { logicalRevision } = require('../lib/records.js');
const { revisionId } = require('../lib/revisions.js');
const { isDigest } = require('../lib/format.js');
const { TEMP_PREFIX } = require('../lib/fsi-common.js');
const { nodeFolder } = require('./utils/layout.js');
const { useTemp } = require('./utils/temp.js');
const { openFiles } = require('../lib/fsi-node.js');
const { Connection, serveStorage } = require('./utils/metacom.js');
const { crashed, crashable } = require('./utils/crash.js');
const { nodesFrom } = require('./utils/pages.js');

const schema = { entities: { Doc: { strategy: 'versioned' } } };
const rules = [{ read: true, write: true, delete: true }];
const access = Permissions.local(rules);

const stagedNames = (files) => files.list('staging');

const storedNodes = async (files, id) => {
  const names = await files.list(nodeFolder(id));
  return names.map((name) => name.slice(0, -5)).filter(isDigest);
};

const source = async (t, updates) => {
  const db = await open({ memory: true, schema });
  t.after(() => db.close());
  const id = await db.insert({ n: 0 }, { entity: 'Doc' });
  for (let n = 1; n <= updates; n++) await db.update(id, { n });
  const page = await db.sync.exportPage(null, { access });
  const offer = page.records.find((message) => message.id === id);
  const revisionNodes = nodesFrom(db, access);
  return { db, id, offer, revisionNodes };
};

// Memory files that remember the import ids staging bodies were written for
const receiver = async (t) => {
  const raw = createMemoryFiles();
  const stages = new Set();
  const files = {
    ...raw,
    write(folder, name, ...args) {
      const parts = name.split('.');
      if (folder === 'staging' && parts.length === 3) stages.add(parts[0]);
      return raw.write(folder, name, ...args);
    },
  };
  const db = await open({ files, schema });
  t.after(() => db.close());
  return { db, files, stages };
};

test('staged bodies stay out of revisions until publication', async (t) => {
  const { id, offer, revisionNodes } = await source(t, 69);
  const { db, files } = await receiver(t);
  let calls = 0;
  await db.sync.importPage([offer], {
    access,
    async revisionNodes(message, cursor, request) {
      if (calls++ === 1) {
        assert.ok((await stagedNames(files)).length > 0);
        assert.deepEqual(await storedNodes(files, id), []);
        assert.equal(await db.has(id), false);
      }
      return revisionNodes(message, cursor, request);
    },
  });
  assert.ok(calls > 1);
  assert.deepEqual(await stagedNames(files), []);
  const { order } = await db.describeHistory(id);
  assert.deepEqual((await storedNodes(files, id)).sort(), order.toSorted());
  assert.deepEqual(await db.get(id), { n: 69 });
});

test('a refused import leaves nothing in revisions or staging', async (t) => {
  const { id, offer, revisionNodes } = await source(t, 69);
  const { db, files } = await receiver(t);
  const validate = async () => false;
  const refusing = Permissions.local(rules, { validate });
  await assert.rejects(
    db.sync.importPage([offer], { access: refusing, revisionNodes }),
    { code: 'EACCESS' },
  );
  assert.deepEqual(await storedNodes(files, id), []);
  assert.deepEqual(await stagedNames(files), []);
  assert.equal(await db.has(id), false);
});

test('revision validation holds no exclusive lock', async (t) => {
  const { id, offer, revisionNodes } = await source(t, 20);
  const { db } = await receiver(t);
  const other = await db.insert({ other: true }, { entity: 'Doc' });
  let release = null;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  let entered = null;
  const reached = new Promise((resolve) => {
    entered = resolve;
  });
  let isFirst = true;
  const validate = async () => {
    if (isFirst) {
      isFirst = false;
      entered();
      await gate;
    }
    return true;
  };
  const validating = Permissions.local(rules, { validate });
  const options = { access: validating, revisionNodes };
  const importing = db.sync.importPage([offer], options);
  await reached;
  // A read and a write of another record finish while the validator waits;
  // the write moves the grant fence, so the import validates again
  const within = (pending) =>
    Promise.race([pending, sleep(2000).then(() => 'blocked')]);
  try {
    assert.deepEqual(await within(db.get(other)), { other: true });
    const written = await within(db.update(other, { other: false }));
    assert.notEqual(written, 'blocked');
  } finally {
    release();
  }
  await importing;
  assert.deepEqual(await db.get(id), { n: 20 });
  assert.deepEqual(await db.get(other), { other: false });
});

const isStagedBody = (entry) =>
  entry.startsWith('staging/') && entry.split('.').length > 2;

// Cuts an import after each chosen count of changes, then opens what reached
// the disk: no staged body and no unpublished node stays, and the import
// runs again to the same history
const checkCuts = async (t, updates, choose) => {
  const { id, offer, revisionNodes } = await source(t, updates);
  const options = { access, revisionNodes };
  const initial = await crashable();
  const empty = await open({ files: initial.files, schema });
  await empty.close();
  const seed = initial.disk;
  const complete = await crashable(seed);
  const reference = await open({ files: complete.files, schema });
  complete.crashAfter();
  await reference.sync.importPage([offer], options);
  const steps = complete.changes.slice();
  const expected = await reference.metadata(id);
  const nodes = (await storedNodes(complete.files, id)).sort();
  await reference.close();
  assert.ok(steps.some((entry) => entry.startsWith('staging/')));
  assert.ok(steps.some((entry) => entry.startsWith('revisions/')));
  for (const count of choose(steps, complete.moves)) {
    const context = `crash after ${count} of ${steps.length} writes`;
    const run = await crashable(seed);
    const crashing = await open({ files: run.files, schema });
    run.crashAfter(count);
    // Past its commit the import resolves: the removal of its staging and
    // other cleanup is best effort and left to the next open
    const isCommitted = await crashing.sync.importPage([offer], options).then(
      () => true,
      (error) => {
        assert.equal(error, crashed, context);
        return false;
      },
    );
    const record = steps.findLastIndex((entry) => entry.startsWith('records/'));
    if (count <= record) assert.equal(isCommitted, false, context);
    await crashing.close().catch(() => {});
    const reopened = await crashable(run.disk);
    const db = await open({ files: reopened.files, schema });
    try {
      const left = [...reopened.disk.keys()].filter(isStagedBody);
      assert.deepEqual(left, [], context);
      const meta = await db.metadata(id);
      if (isCommitted) assert.notEqual(meta, null, context);
      const stored = (await storedNodes(reopened.files, id)).sort();
      if (meta === null) assert.deepEqual(stored, [], context);
      else assert.deepEqual(stored, nodes, context);
      await db.sync.importPage([offer], options);
      const after = await db.metadata(id);
      assert.equal(after.revision, expected.revision, context);
      assert.deepEqual(after.heads, expected.heads, context);
      const published = (await storedNodes(reopened.files, id)).sort();
      assert.deepEqual(published, nodes, context);
      const staged = [...reopened.disk.keys()].filter(isStagedBody);
      assert.deepEqual(staged, [], context);
    } finally {
      await db.close();
    }
  }
};

test('an import cut at any write leaves nothing partial', async (t) => {
  await checkCuts(t, 66, (steps) => steps.keys());
});

test('a publication cut inside its move chunks leaves nothing', async (t) => {
  await checkCuts(t, 300, (steps, calls) => {
    assert.deepEqual(calls, [256, 45]);
    const moves = [];
    steps.forEach((entry, at) => {
      if (/^revisions\/.*\/[0-9a-f]{64}\.json$/.test(entry)) moves.push(at);
    });
    // Two chunks: 256 entries, then the rest
    assert.equal(moves.length, 301);
    const cuts = [0, 1, 128, 255, 256, 257, 300];
    return [...cuts.map((index) => moves[index]), moves.at(-1) + 1];
  });
});

// A Node.js root cut inside the rename of one entry: the entry is at its
// source or at its target, or at both where a platform writes and removes
const cutRename = async (t, variant) => {
  const { id, offer, revisionNodes } = await source(t, 20);
  const options = { access, revisionNodes };
  const root = await useTemp(t);
  const raw = await openFiles(root);
  let isCrashed = false;
  const live =
    (method) =>
    (...args) =>
      isCrashed ? Promise.reject(crashed) : raw[method](...args);
  const files = {
    ...raw,
    write: live('write'),
    remove: live('remove'),
    async move(fromFolder, toFolder, names, moveOptions) {
      const isPublication = toFolder === nodeFolder(id);
      if (isCrashed || !isPublication) {
        return live('move')(fromFolder, toFolder, names, moveOptions);
      }
      const moved = variant === 'source' ? 5 : 6;
      await raw.move(fromFolder, toFolder, names.slice(0, moved), moveOptions);
      if (variant === 'both') {
        const [from, to] = names[5];
        const target = path.join(root, toFolder, to);
        await fsp.copyFile(target, path.join(root, fromFolder, from));
      }
      isCrashed = true;
      throw crashed;
    },
  };
  const db = await open({ files, schema });
  await assert.rejects(db.sync.importPage([offer], options), crashed);
  await db.close().catch(() => {});
  await raw.close();
  const left = await fsp.readdir(path.join(root, nodeFolder(id)));
  const moved = variant === 'source' ? 5 : 6;
  assert.equal(
    left.filter((name) => isDigest(name.slice(0, -5))).length,
    moved,
  );
  const reopened = await open({ path: root, schema });
  try {
    assert.equal(await reopened.has(id), false);
    // Only the list the uncommitted frontier names stays until a commit
    const kept = await fsp.readdir(path.join(root, 'staging'));
    assert.equal(kept.length, 1);
    assert.equal(kept[0].split('.').length, 2);
    const stored = await fsp.readdir(path.join(root, nodeFolder(id)));
    assert.deepEqual(
      stored.filter((name) => name.endsWith('.json')),
      [],
    );
    await reopened.sync.importPage([offer], options);
    assert.deepEqual(await reopened.get(id), { n: 20 });
    const { order } = await reopened.describeHistory(id);
    const published = await fsp.readdir(path.join(root, nodeFolder(id)));
    const hashes = published.map((name) => name.slice(0, -5));
    assert.deepEqual(hashes.filter(isDigest).sort(), order.toSorted());
    assert.deepEqual(await fsp.readdir(path.join(root, 'staging')), []);
  } finally {
    await reopened.close();
  }
};

test('a Node.js publication cut inside a rename leaves nothing', async (t) => {
  for (const variant of ['source', 'target', 'both']) {
    await t.test(variant, (subtest) => cutRename(subtest, variant));
  }
});

// The receiver keeps only what the current state needs
const compacting = {
  entities: { Doc: { strategy: 'versioned', retention: 'state' } },
};

test('an imported history is compacted after its lock', async (t) => {
  const { id, offer, revisionNodes } = await source(t, 20);
  const raw = createMemoryFiles();
  const events = [];
  let db = null;
  let other = null;
  let reading = null;
  const files = {
    ...raw,
    async write(folder, name, text, options) {
      await raw.write(folder, name, text, options);
      // The import's record write: a read of another record queues there
      const isRecord = folder.startsWith('records');
      if (other !== null && reading === null && isRecord) {
        reading = db.get(other).then(() => events.push('read'));
      }
    },
    async remove(folder, name) {
      if (folder === nodeFolder(id)) events.push('compact');
      return raw.remove(folder, name);
    },
  };
  db = await open({ files, schema: compacting });
  t.after(() => db.close());
  other = await db.insert({ other: true }, { entity: 'Doc' });
  await db.sync.importPage([offer], { access, revisionNodes });
  await reading;
  assert.equal(events[0], 'read');
  assert.ok(events.includes('compact'));
  assert.deepEqual(await db.get(id), { n: 20 });
  assert.ok((await storedNodes(raw, id)).length < 21);
});

test('a crash before the deferred compaction leaves it due', async (t) => {
  const { id, offer, revisionNodes } = await source(t, 20);
  const options = { access, revisionNodes };
  const initial = await crashable();
  const empty = await open({ files: initial.files, schema: compacting });
  await empty.close();
  const complete = await crashable(initial.disk);
  const reference = await open({ files: complete.files, schema: compacting });
  complete.crashAfter();
  await reference.sync.importPage([offer], options);
  const steps = complete.changes.slice();
  const compacted = (await storedNodes(complete.files, id)).sort();
  await reference.close();
  assert.ok(compacted.length < 21);
  // Cut at the first removal of the compaction, after the record write
  const record = steps.findLastIndex((entry) => entry.startsWith('records/'));
  const at = steps.findIndex(
    (entry, index) => index > record && entry.startsWith('revisions/'),
  );
  assert.ok(at > record);
  const cut = await crashable(initial.disk);
  const crashing = await open({ files: cut.files, schema: compacting });
  crashing.on('error', () => {});
  cut.crashAfter(at);
  await crashing.sync.importPage([offer], options);
  await crashing.close().catch(() => {});
  const due = async (compact) => {
    const kept = await crashable(cut.disk);
    const db = await open({ files: kept.files, schema: compacting });
    try {
      assert.equal((await storedNodes(kept.files, id)).length, 21);
      await compact(db);
      const left = await storedNodes(kept.files, id);
      assert.ok(left.length < 21);
    } finally {
      await db.close();
    }
  };
  // The retain() sweep or the next write of the record compacts it
  await due((db) => db.retain());
  await due((db) => db.update(id, { n: 21 }));
});

test('a frontier naming a missing staged list is corrupt', async (t) => {
  const { offer, revisionNodes } = await source(t, 5);
  const initial = await crashable();
  const empty = await open({ files: initial.files, schema });
  await empty.close();
  const run = await crashable(initial.disk);
  const db = await open({ files: run.files, schema });
  run.crashAfter();
  await db.sync.importPage([offer], { access, revisionNodes });
  const steps = run.changes.slice();
  await db.close();
  // Cut right after the frontier that names the list, before any copy
  const at = steps.indexOf('state/frontier.json') + 1;
  const isList = (entry) => /^staging\/[^.]+\.json$/.test(entry);
  assert.ok(isList(steps[at - 2]));
  const cut = await crashable(initial.disk);
  const crashing = await open({ files: cut.files, schema });
  cut.crashAfter(at);
  await assert.rejects(
    crashing.sync.importPage([offer], { access, revisionNodes }),
    crashed,
  );
  await crashing.close().catch(() => {});
  const [list] = [...cut.disk.keys()].filter(isList);
  const kept = await crashable(cut.disk);
  const reopened = await open({ files: kept.files, schema });
  await reopened.close();
  assert.equal(kept.disk.has(list), true);
  const damaged = new Map(cut.disk);
  damaged.delete(list);
  const broken = await crashable(damaged);
  await assert.rejects(open({ files: broken.files, schema }), {
    code: 'ECORRUPT',
    message: 'Invalid publication frontier',
  });
});

test('a list kept at open goes with the next commit', async (t) => {
  const { offer, revisionNodes } = await source(t, 5);
  const initial = await crashable();
  const empty = await open({ files: initial.files, schema });
  await empty.close();
  const run = await crashable(initial.disk);
  const db = await open({ files: run.files, schema });
  run.crashAfter();
  await db.sync.importPage([offer], { access, revisionNodes });
  const steps = run.changes.slice();
  await db.close();
  // Cut right after the frontier that names the list
  const cut = await crashable(initial.disk);
  const crashing = await open({ files: cut.files, schema });
  cut.crashAfter(steps.indexOf('state/frontier.json') + 1);
  await assert.rejects(
    crashing.sync.importPage([offer], { access, revisionNodes }),
    crashed,
  );
  await crashing.close().catch(() => {});
  const kept = await crashable(cut.disk);
  const reopened = await open({ files: kept.files, schema });
  t.after(() => reopened.close());
  assert.equal((await stagedNames(kept.files)).length, 1);
  await reopened.insert({ n: 1 }, { entity: 'Doc' });
  assert.deepEqual(await stagedNames(kept.files), []);
});

test('an interrupted publication is repaired from its list', async (t) => {
  const { id, offer, revisionNodes } = await source(t, 20);
  const raw = createMemoryFiles();
  let armed = true;
  const files = {
    ...raw,
    // The chunk fails after two of its entries moved
    async move(fromFolder, toFolder, names, options) {
      if (!armed || toFolder !== nodeFolder(id)) {
        return raw.move(fromFolder, toFolder, names, options);
      }
      armed = false;
      await raw.move(fromFolder, toFolder, names.slice(0, 2), options);
      throw new Error('Injected move failure');
    },
  };
  const db = await open({ files, schema });
  t.after(() => db.close());
  await assert.rejects(
    db.sync.importPage([offer], { access, revisionNodes }),
    /Injected move failure/,
  );
  // The bodies went with the import; the list stays for recovery
  const [list, ...rest] = await stagedNames(raw);
  assert.deepEqual(rest, []);
  assert.equal(list.split('.').length, 2);
  // The next operation recovers the cut commit: no moved node stays
  assert.equal(await db.has(id), false);
  assert.deepEqual(await storedNodes(raw, id), []);
  await db.sync.importPage([offer], { access, revisionNodes });
  assert.deepEqual(await db.get(id), { n: 20 });
  const { order } = await db.describeHistory(id);
  assert.deepEqual((await storedNodes(raw, id)).sort(), order.toSorted());
});

// A linear history of keyframes the exporter serves page by page, of a new
// record or of the one that `like` offers
const chainOffer = async (t, count, valueOf, isDelta = false, like = null) => {
  const { offer } = like === null ? await source(t, 0) : like;
  const identity = { id: offer.id, entity: offer.entity, scope: offer.scope };
  const items = [];
  let parent = null;
  for (let depth = 0; depth < count; depth++) {
    // Keyframes rebuild without a replay; deltas past the first node
    // replay down to it
    const isSnapshot = parent === null || !isDelta;
    const value = valueOf(depth);
    const node = {
      parents: parent === null ? [] : [parent],
      kind: isSnapshot ? 'snapshot' : 'delta',
      schema: offer.schema,
      depth,
      data: isSnapshot
        ? { present: true, value: { n: value } }
        : [[['value', 'n'], value]],
    };
    parent = await revisionId(identity, node);
    items.push({ hash: parent, node, cut: null });
  }
  items.reverse();
  const head = { ...offer, heads: [parent] };
  head.revision = await logicalRevision(head);
  const revisionNodes = async (message, cursor) => {
    const start = cursor === null ? 0 : Number(cursor);
    const nodes = [];
    let bytes = 0;
    for (let i = start; i < items.length && nodes.length < 64; i++) {
      const cost = JSON.stringify(items[i]).length * 2;
      if (nodes.length > 0 && bytes + cost > 1000 * 1000) break;
      nodes.push(items[i]);
      bytes += cost;
    }
    const next = start + nodes.length;
    const more = next < items.length;
    return {
      nodes,
      cursor: more ? String(next) : null,
      depth: more ? items[next].node.depth : null,
    };
  };
  return { offer: head, revisionNodes };
};

// A pull page as a sync session sends it: the long history, then another
// record, which a refused history would stall forever
const checkImported = async (t, count, valueOf) => {
  const long = await chainOffer(t, count, valueOf);
  const other = await source(t, 2);
  const { db, files } = await receiver(t);
  const revisionNodes = (message, cursor, request) => {
    const from = message.id === long.offer.id ? long : other;
    return from.revisionNodes(message, cursor, request);
  };
  const page = [long.offer, other.offer];
  await db.sync.importPage(page, { access, revisionNodes });
  assert.deepEqual(await db.get(long.offer.id), { n: valueOf(count - 1) });
  assert.deepEqual(await db.get(other.id), { n: 2 });
  assert.deepEqual(await stagedNames(files), []);
  const stored = await storedNodes(files, long.offer.id);
  assert.equal(stored.length, count);
};

test('a history past 16384 revisions imports with its page', async (t) => {
  await checkImported(t, 16500, (depth) => depth);
});

test('a compaction during a long publication starts it again', async (t) => {
  // Two histories of one record without a common revision: the walk of the
  // second passes the first and is longer than two blocks
  const length = 4200;
  const held = await chainOffer(t, length, (depth) => depth);
  const side = await chainOffer(t, length, (depth) => -1 - depth, false, held);
  const { db, files } = await receiver(t);
  const { id } = held.offer;
  await db.sync.importPage([held.offer], { access, ...held });
  // The deepest states are checked first, with half of the walk to come
  let compaction = null;
  const validate = async () => {
    compaction ??= db.compact(id);
    await compaction;
    return true;
  };
  const grant = Permissions.local(rules, { validate });
  await db.sync.importPage([side.offer], { access: grant, ...side });
  assert.equal((await compaction).removed, length - 1);
  const heads = [held.offer.heads[0], side.offer.heads[0]].sort();
  assert.deepEqual(await db.heads(id), heads);
  assert.equal((await storedNodes(files, id)).length, length + 1);
  assert.deepEqual(await stagedNames(files), []);
});

test('a change on an old revision passes a long history once', async (t) => {
  const length = 4200;
  const long = await chainOffer(t, length, (depth) => depth);
  const raw = createMemoryFiles();
  let reads = 0;
  const files = {
    ...raw,
    read(folder, name) {
      if (folder.startsWith('revisions/')) reads++;
      return raw.read(folder, name);
    },
  };
  const db = await open({ files, schema });
  const peer = await open({ memory: true, schema });
  t.after(() => Promise.all([db.close(), peer.close()]));
  const { offer } = long;
  await db.sync.importPage([offer], { access, ...long });
  // A device that has seen the first revision alone makes a change
  const page = await long.revisionNodes(offer, String(length - 1));
  const old = { ...offer, heads: [page.nodes[0].hash] };
  old.revision = await logicalRevision(old);
  await peer.sync.importPage([old], { access, revisionNodes: () => page });
  await peer.update(offer.id, { n: -1 });
  const { records } = await peer.sync.exportPage(null, { access });
  reads = 0;
  const revisionNodes = nodesFrom(peer, access);
  await db.sync.importPage(records, { access, revisionNodes });
  assert.equal((await db.heads(offer.id)).length, 2);
  // One pass for the request and one for the publication, then a search
  // for the base of the two heads, which gives up
  assert.ok(reads < 3 * length, `${reads} revision reads`);
});

test('a history past 64 MiB imports with its page', async (t) => {
  const blob = 'x'.repeat(480 * 1024);
  await checkImported(t, 80, (depth) => `${depth}${blob}`);
});

test('a peer chain past the replay limits is a protocol error', async (t) => {
  const long = await chainOffer(t, 80, (depth) => depth, true);
  const { db, files } = await receiver(t);
  const options = { access, revisionNodes: long.revisionNodes };
  await assert.rejects(db.sync.importPage([long.offer], options), {
    code: 'EPROTOCOL',
    message: 'Revision replay limit exceeded',
  });
  assert.deepEqual(await stagedNames(files), []);
  assert.equal(await db.has(long.offer.id), false);
});

test('a quota error while staging leaves nothing behind', async (t) => {
  const { id, offer, revisionNodes } = await source(t, 69);
  const other = await source(t, 2);
  const raw = createMemoryFiles();
  let staged = 0;
  const files = {
    ...raw,
    async write(folder, name, text, options) {
      if (folder === 'staging' && ++staged === 10) {
        const error = new Error('Quota exceeded');
        error.name = 'QuotaExceededError';
        throw error;
      }
      return raw.write(folder, name, text, options);
    },
  };
  const db = await open({ files, schema });
  t.after(() => db.close());
  const page = [offer, other.offer];
  await assert.rejects(db.sync.importPage(page, { access, revisionNodes }), {
    name: 'QuotaExceededError',
  });
  assert.deepEqual(await stagedNames(raw), []);
  assert.deepEqual(await storedNodes(raw, id), []);
  assert.equal(await db.has(id), false);
  assert.equal(await db.has(other.id), false);
});

test('concurrent imports of one record publish once', async (t) => {
  const { id, offer, revisionNodes } = await source(t, 69);
  const { db, files, stages } = await receiver(t);
  const options = { access, revisionNodes };
  await Promise.all([
    db.sync.importPage([offer], options),
    db.sync.importPage([offer], options),
    db.sync.importPage([offer], options),
  ]);
  // Each import staged on its own; none left a file behind
  assert.ok(stages.size >= 3);
  assert.deepEqual(await stagedNames(files), []);
  assert.deepEqual(await db.heads(id), offer.heads);
  const { order } = await db.describeHistory(id);
  assert.deepEqual((await storedNodes(files, id)).sort(), order.toSorted());
});

// A receiver that holds the first three revisions of a record the source
// then takes to `last`
const diverged = async (t, last) => {
  const { db: a, id, revisionNodes } = await source(t, 2);
  const raw = createMemoryFiles();
  const writes = new Map();
  const files = {
    ...raw,
    write(folder, name, ...args) {
      if (folder === 'staging') writes.set(name, (writes.get(name) ?? 0) + 1);
      return raw.write(folder, name, ...args);
    },
  };
  const db = await open({ files, schema });
  t.after(() => db.close());
  const first = await a.sync.exportPage(null, { access });
  await db.sync.importPage(first.records, { access, revisionNodes });
  for (let n = 3; n <= last; n++) await a.update(id, { n });
  const { records } = await a.sync.exportPage(null, { access });
  const offer = records.find((message) => message.id === id);
  writes.clear();
  // Staged bodies by their import id, and whether any was staged twice
  const stagings = () => {
    const bodies = [...writes.keys()].filter((name) => name.includes('.'));
    const staged = bodies.filter((name) => name.split('.').length === 3);
    const ids = new Set(staged.map((name) => name.split('.')[0]));
    const isOnce = staged.every((name) => writes.get(name) === 1);
    return { ids: ids.size, isOnce };
  };
  return { db, id, offer, revisionNodes, files, stagings };
};

test('an import goes on through commits to its record', async (t) => {
  const { db, id, offer, revisionNodes, files, stagings } = await diverged(
    t,
    300,
  );
  let calls = 0;
  let served = 0;
  await db.sync.importPage([offer], {
    access,
    async revisionNodes(message, cursor, request) {
      // Local edits between pages make the import stale three times
      calls++;
      if (calls === 2 || calls === 3 || calls === 5) {
        await db.update(id, { side: calls });
      }
      const page = await revisionNodes(message, cursor, request);
      served += page.nodes.length;
      return page;
    },
  });
  // Every new revision came once, under one staging that is gone now
  assert.equal(served, 298);
  assert.deepEqual(stagings(), { ids: 1, isOnce: true });
  assert.deepEqual(await stagedNames(files), []);
  assert.deepEqual(await db.get(id), { n: 300, side: 5 });
  const { order } = await db.describeHistory(id);
  assert.deepEqual((await storedNodes(files, id)).sort(), order.toSorted());
  assert.equal((await db.validate()).valid, true);
});

test('an import starts over within its call after a compaction', async (t) => {
  const { db, id, offer, revisionNodes, files, stagings } = await diverged(
    t,
    150,
  );
  let calls = 0;
  let served = 0;
  await db.sync.importPage([offer], {
    access,
    async revisionNodes(message, cursor, request) {
      // A local edit, which keyframes the head, and then a compaction of
      // the history below it
      if (++calls === 2) {
        await db.update(id, { n: 1000 });
        const { removed } = await db.compact(id);
        assert.ok(removed > 0);
      }
      const page = await revisionNodes(message, cursor, request);
      served += page.nodes.length;
      return page;
    },
  });
  // Bodies came again from the top, but none was staged twice
  assert.ok(served > 148);
  assert.deepEqual(stagings(), { ids: 1, isOnce: true });
  assert.deepEqual(await stagedNames(files), []);
  const { order } = await db.describeHistory(id);
  assert.ok(order.includes(offer.heads[0]));
  assert.equal((await db.validate()).valid, true);
});

test('a compaction before the walk is no fault of the peer', async (t) => {
  const { db, id, offer, revisionNodes, stagings } = await diverged(t, 300);
  let compacted = null;
  const compact = async () => {
    // A local edit keyframes the head, so the compaction takes the bases
    // the offered history rests on
    await db.update(id, { n: 1000 });
    const { removed } = await db.compact(id);
    compacted = removed;
  };
  let isFirst = true;
  await db.sync.importPage([offer], {
    access,
    async revisionNodes(message, cursor, request) {
      const page = await revisionNodes(message, cursor, request);
      // The transfer ends with this page; the compaction runs before the walk
      if (page.cursor === null && isFirst) {
        isFirst = false;
        setImmediate(compact);
      }
      return page;
    },
  });
  assert.equal(compacted, 3);
  assert.deepEqual(stagings(), { ids: 1, isOnce: true });
  const { order } = await db.describeHistory(id);
  assert.ok(order.includes(offer.heads[0]));
  assert.equal((await db.validate()).valid, true);
});

test('an import that stays stale fails its page as before', async (t) => {
  const { db, id, offer, revisionNodes, files } = await diverged(t, 600);
  let edits = 0;
  await assert.rejects(
    db.sync.importPage([offer], {
      access,
      async revisionNodes(message, cursor, request) {
        await db.update(id, { side: ++edits });
        return revisionNodes(message, cursor, request);
      },
    }),
    {
      code: 'ECONFLICT',
      message: 'Permissions or storage changed throughout import',
    },
  );
  assert.equal(edits, 8);
  assert.deepEqual(await stagedNames(files), []);
  assert.deepEqual(await db.get(id), { n: 2, side: 8 });
});

test('a pushed import goes on through commits to its record', async (t) => {
  const { db, id, offer, revisionNodes, files } = await diverged(t, 140);
  const { units, permissions, service } = serveStorage(db);
  const socket = new Connection(units);
  socket.open();
  t.after(async () => {
    socket.close();
    await service.close();
  });
  await socket.load('globalstorage');
  const remote = socket.api.globalstorage;
  const token = permissions.grant(rules);
  let { progress } = await remote.importPage({ token, envelope: { offer } });
  let cursor = null;
  let edits = 0;
  while (progress.more) {
    const page = await revisionNodes(offer, cursor, progress);
    cursor = page.cursor;
    if (edits < 2) await db.update(id, { side: ++edits });
    const more = cursor !== null;
    const { nodes, depth } = page;
    const envelope = { id: progress.id, nodes, depth, more };
    ({ progress } = await remote.importPage({ token, envelope }));
  }
  assert.deepEqual(await db.get(id), { n: 140, side: 2 });
  assert.deepEqual(await stagedNames(files), []);
});

test('a pushed import drops its staging when it ends', async (t) => {
  const { offer, revisionNodes } = await source(t, 69);
  const { db: storage, files } = await receiver(t);
  const { units, permissions, service } = serveStorage(storage);
  const socket = new Connection(units);
  socket.open();
  let isClosed = false;
  const close = async () => {
    if (isClosed) return;
    isClosed = true;
    socket.close();
    await service.close();
  };
  t.after(close);
  await socket.load('globalstorage');
  const remote = socket.api.globalstorage;
  const token = permissions.grant(rules);
  const reply = await remote.importPage({ token, envelope: { offer } });
  const started = reply.progress;
  assert.equal(started.more, true);
  const page = await revisionNodes(offer, null, started);
  const { id } = started;
  const nodes = { id, nodes: page.nodes, depth: page.depth, more: true };
  const { progress } = await remote.importPage({ token, envelope: nodes });
  assert.equal(progress.more, true);
  assert.ok((await stagedNames(files)).length > 0);
  // The service closes with the import pending: its staging goes
  await close();
  assert.deepEqual(await stagedNames(files), []);
  assert.deepEqual(await storedNodes(files, offer.id), []);
});

test('a sweep that cannot remove a file reports it and opens', async (t) => {
  // Closing memory files empties them: each open is seeded again
  const raw = createMemoryFiles();
  const name = `${crypto.randomUUID()}.${'a'.repeat(64)}.json`;
  const seed = () => raw.write('staging', name, '{}');
  await seed();
  const failing = (code) => ({
    ...raw,
    async remove(folder, file) {
      if (folder !== 'staging') return raw.remove(folder, file);
      throw Object.assign(new Error(`Injected ${code}`), { code });
    },
  });
  const db = await open({ files: failing('EBUSY'), schema });
  const errors = [];
  db.on('error', (error) => errors.push(error));
  await sleep(10);
  assert.deepEqual(
    errors.map(({ code, message }) => [code, message]),
    [['EBUSY', 'Injected EBUSY']],
  );
  assert.deepEqual(await raw.list('staging'), [name]);
  await db.close();
  // A replaced owner stops the open
  await seed();
  await assert.rejects(open({ files: failing('ESTALE'), schema }), {
    code: 'ESTALE',
  });
  await seed();
  const clean = await open({ files: raw, schema });
  t.after(() => clean.close());
  assert.deepEqual(await raw.list('staging'), []);
});

test('an open removes what a cut staging write left', async (t) => {
  const root = await useTemp(t);
  const staging = path.join(root, 'staging');
  await fsp.mkdir(staging, { recursive: true });
  // A body staged whole, and one whose write stopped before its rename
  const stage = crypto.randomUUID();
  const body = `${stage}.${'a'.repeat(64)}.json`;
  await fsp.writeFile(path.join(staging, body), '{}');
  const partial = `${TEMP_PREFIX}${crypto.randomUUID()}`;
  await fsp.writeFile(path.join(staging, partial), '{"node":');
  const db = await open({ path: root, schema });
  t.after(() => db.close());
  assert.deepEqual(await fsp.readdir(staging), []);
});

test('lists of interrupted publications go with the next commit', async (t) => {
  const { id, offer, revisionNodes } = await source(t, 20);
  const raw = createMemoryFiles();
  let failures = 5;
  const files = {
    ...raw,
    async move(fromFolder, toFolder, names, options) {
      if (failures === 0 || toFolder !== nodeFolder(id)) {
        return raw.move(fromFolder, toFolder, names, options);
      }
      failures--;
      await raw.move(fromFolder, toFolder, names.slice(0, 2), options);
      throw new Error('Injected move failure');
    },
  };
  const db = await open({ files, schema });
  t.after(() => db.close());
  for (let i = 0; i < 5; i++) {
    await assert.rejects(
      db.sync.importPage([offer], { access, revisionNodes }),
      /Injected move failure/,
    );
    // Recovery may keep only the list its frontier names
    assert.equal(await db.has(id), false);
    assert.ok((await stagedNames(raw)).length <= 1);
  }
  await db.sync.importPage([offer], { access, revisionNodes });
  assert.deepEqual(await db.get(id), { n: 20 });
  assert.deepEqual(await stagedNames(raw), []);
});

// Clients that offer a history of their own and wait for its first request
const pushers = async (t, options = {}) => {
  const { offer, revisionNodes } = await source(t, 2);
  const { db, files } = await receiver(t);
  const { units, permissions, service } = serveStorage(db, { ...options });
  t.after(() => service.close());
  const connect = async () => {
    const socket = new Connection(units);
    socket.open();
    t.after(() => socket.close());
    await socket.load('globalstorage');
    const remote = socket.api.globalstorage;
    // Another grant of the same client
    const pusher = () => {
      const token = permissions.grant(rules);
      return async (envelope) => {
        const { progress } = await remote.importPage({ token, envelope });
        return progress;
      };
    };
    const start = async () => {
      const push = pusher();
      const progress = await push({ offer });
      assert.equal(progress.more, true);
      const finish = async () => {
        const { nodes, depth } = await revisionNodes(offer, null, progress);
        return push({ id: progress.id, nodes, depth, more: false });
      };
      return { finish };
    };
    return { start, pusher };
  };
  return { connect, db, files, offer };
};

test('an offer replaces the pushed import that waits longest', async (t) => {
  for (const maxImports of [undefined, 3]) {
    const { connect, db, offer } = await pushers(t, { maxImports });
    const places = maxImports ?? 64;
    const waiting = [];
    for (let i = 0; i <= places; i++) {
      const client = await connect();
      waiting.push(await client.start());
    }
    await assert.rejects(waiting[0].finish(), { code: 403 });
    assert.equal((await waiting[1].finish()).more, false);
    assert.equal((await waiting[places].finish()).more, false);
    assert.deepEqual(await db.get(offer.id), { n: 2 });
  }
  await assert.rejects(pushers(t, { maxImports: 0 }), RangeError);
});

test('a client has a share of the staging', async (t) => {
  const { offer, revisionNodes } = await source(t, 100);
  // Each body counts as a block of a disk, however short it is
  const stagedBytes = 100 * 4096;
  const { connect, db, files } = await pushers(t, { stagedBytes });
  // Pushes pages of the history until it ends or `count` have gone
  const history = [offer, revisionNodes];
  const send = async (push, count = Infinity, from = history) => {
    const [message, read] = from;
    let progress = await push({ offer: message });
    let cursor = null;
    for (let i = 0; i < count && progress.more; i++) {
      const page = await read(message, cursor, progress);
      cursor = page.cursor;
      const { nodes, depth } = page;
      const more = cursor !== null;
      progress = await push({ id: progress.id, nodes, depth, more });
    }
    return progress;
  };
  const client = await connect();
  const refused = await send(client.pusher());
  assert.equal(refused.refused.code, 'ELIMIT');
  assert.equal(refused.more, false);
  assert.deepEqual(await stagedNames(files), []);
  assert.equal(await db.has(offer.id), false);
  // Imports of one client add up, whatever grants they have
  const held = await send(client.pusher(), 1);
  assert.equal(held.more, true);
  const staged = (await stagedNames(files)).length;
  assert.ok(staged > 50 && staged <= 100, `${staged}`);
  // One that would fit alone is no refusal: it may pass later
  await assert.rejects(send(client.pusher(), 1), { code: 409 });
  // Another client has a share of its own
  const other = await connect();
  assert.equal((await send(other.pusher(), 1)).more, true);
  // A history of as many revisions as there are blocks passes
  const whole = await source(t, 99);
  const last = await connect();
  const passed = await send(last.pusher(), Infinity, [
    whole.offer,
    whole.revisionNodes,
  ]);
  assert.deepEqual([passed.more, passed.refused], [false, undefined]);
  assert.deepEqual(await db.get(whole.offer.id), { n: 99 });
  await assert.rejects(pushers(t, { stagedBytes: 0 }), RangeError);
});

test('a client has a share of the pushed imports', async (t) => {
  const { connect } = await pushers(t, { clientImports: 1 });
  const other = await connect();
  const kept = await other.start();
  const client = await connect();
  const first = await client.start();
  const second = await client.start();
  await assert.rejects(first.finish(), { code: 403 });
  assert.equal((await second.finish()).more, false);
  assert.equal((await kept.finish()).more, false);
});

test('a pushed import that waits too long ends', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { connect } = await pushers(t, { importIdle: 1000 });
  const client = await connect();
  const slow = await client.start();
  t.mock.timers.tick(999);
  const { finish } = await client.start();
  t.mock.timers.tick(1);
  await assert.rejects(slow.finish(), { code: 403 });
  assert.equal((await finish()).more, false);
  await assert.rejects(pushers(t, { importIdle: 0 }), RangeError);
});

test('an import passes a long local history in short steps', async (t) => {
  const raw = createMemoryFiles();
  let isExclusive = false;
  let exclusive = 0;
  let reads = 0;
  const lock = (key, mode, task, options) => {
    if (key !== 'records') return raw.lock(key, mode, task, options);
    const run = async () => {
      isExclusive = mode === 'exclusive';
      try {
        return await task();
      } finally {
        isExclusive = false;
      }
    };
    return raw.lock(key, mode, run, options);
  };
  const read = (folder, ...args) => {
    if (folder.startsWith('revisions/')) {
      reads++;
      if (isExclusive) exclusive++;
    }
    return raw.read(folder, ...args);
  };
  const db = await open({ files: { ...raw, lock, read }, schema });
  const peer = await open({ memory: true, schema });
  t.after(() => Promise.all([db.close(), peer.close()]));
  const id = await peer.insert({ n: 0 }, { entity: 'Doc' });
  const transfer = async () => {
    const page = await peer.sync.exportPage(null, { access });
    const steps = [];
    reads = 0;
    exclusive = 0;
    const revisionNodes = (offer, cursor, request) => {
      steps.push(reads);
      reads = 0;
      const options = { access, ...request };
      return peer.sync.revisionNodes(offer, cursor, options);
    };
    await db.sync.importPage(page.records, { access, revisionNodes });
    return steps;
  };
  await transfer();
  for (let i = 1; i <= 1000; i++) await db.update(id, { n: i });
  await peer.update(id, { other: true });
  const steps = await transfer();
  assert.ok(steps.length >= 4, `${steps.length} requests`);
  // A window of 256 revisions and the ones read to start
  assert.ok(Math.max(...steps) <= 300, `${steps} reads`);
  assert.deepEqual(await db.get(id), { n: 1000, other: true });
  assert.ok(exclusive < 50, `${exclusive} reads in the write lock`);
});

test('an import goes on after a commit behind its staging', async (t) => {
  const { db, id, offer, revisionNodes, files } = await diverged(t, 300);
  const { write } = files;
  let edits = 0;
  let pending = null;
  files.write = (folder, name, ...args) => {
    // The edit waits for the lock the staging holds and goes next
    if (folder === 'staging' && pending === null) {
      pending = db.update(id, { side: ++edits });
    }
    return write(folder, name, ...args);
  };
  await db.sync.importPage([offer], {
    access,
    async revisionNodes(...args) {
      await pending;
      pending = null;
      return revisionNodes(...args);
    },
  });
  files.write = write;
  assert.ok(edits >= 3, `${edits} edits`);
  assert.deepEqual(await db.get(id), { n: 300, side: edits });
  assert.equal((await db.validate()).valid, true);
});

test('a pushed import waits for a page over a slow link', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { connect } = await pushers(t);
  const gone = await (await connect()).start();
  t.mock.timers.tick(5 * 60 * 1000);
  await assert.rejects(gone.finish(), { code: 403 });
  const slow = await (await connect()).start();
  t.mock.timers.tick(4 * 60 * 1000);
  assert.equal((await slow.finish()).more, false);
});
