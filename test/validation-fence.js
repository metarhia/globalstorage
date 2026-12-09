'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { open, Permissions, SmartContract, generateKeys } = require('..');
const { registerStorage } = require('..');
const { Connection, createHost, ROUTES } = require('./utils/metacom.js');

const rules = [{ read: true, write: true, delete: true }];

// A validator that holds writes whose `hold` is the held token until
// released, and counts every call per marker
const holdingValidator = () => {
  const calls = new Map();
  let gate = null;
  let token = true;
  let entered = Promise.withResolvers();
  const validate = async (entity, data) => {
    const mark = data.mark ?? '';
    calls.set(mark, (calls.get(mark) ?? 0) + 1);
    if (gate && data.hold === token) {
      entered.resolve();
      await gate.promise;
    }
    return true;
  };
  const hold = (held = true) => {
    token = held;
    gate = Promise.withResolvers();
    entered = Promise.withResolvers();
  };
  const entering = () => entered.promise;
  const release = () => {
    gate?.resolve();
    gate = null;
  };
  return { validate, hold, entering, release, calls };
};

const schema = {
  entities: {
    Note: { strategy: 'mutable' },
    Log: { strategy: 'versioned' },
  },
};

test('unrelated writes during validation do not fail it', async (t) => {
  const checker = holdingValidator();
  const db = await open({ memory: true, schema, validate: checker.validate });
  t.after(() => db.close());
  const id = await db.insert({ n: 0 }, { entity: 'Note' });
  checker.hold();
  const writing = db.update(id, { n: 1, hold: true, mark: 'slow' });
  await checker.entering();
  for (let i = 0; i < 20; i++) {
    const other = await db.insert({ i }, { entity: 'Note' });
    await db.update(other, { i: i + 1 });
  }
  checker.release();
  await writing;
  assert.equal((await db.get(id)).n, 1);
  assert.equal(checker.calls.get('slow'), 1);
});

test('compacting another record during validation keeps it', async (t) => {
  const checker = holdingValidator();
  const db = await open({ memory: true, schema, validate: checker.validate });
  t.after(() => db.close());
  const other = await db.insert({ n: 0 }, { entity: 'Log' });
  for (let n = 1; n < 5; n++) await db.update(other, { n });
  const id = await db.insert({ n: 0 }, { entity: 'Log' });
  checker.hold();
  const writing = db.update(id, { n: 1, hold: true, mark: 'slow' });
  await checker.entering();
  const { removed } = await db.compact(other);
  assert.ok(removed > 0);
  await db.retain();
  checker.release();
  await writing;
  assert.equal((await db.get(id)).n, 1);
  assert.equal(checker.calls.get('slow'), 1);
});

test('a write to the same record during validation restarts it', async (t) => {
  const checker = holdingValidator();
  const db = await open({ memory: true, schema, validate: checker.validate });
  t.after(() => db.close());
  const id = await db.insert({ n: 0 }, { entity: 'Note' });
  checker.hold();
  const writing = db.update(id, { n: 1, hold: true, mark: 'slow' });
  await checker.entering();
  await db.update(id, { other: 1 });
  checker.release();
  await writing;
  assert.deepEqual(await db.get(id), {
    n: 1,
    hold: true,
    mark: 'slow',
    other: 1,
  });
  assert.equal(checker.calls.get('slow'), 2);
  // A restart compares the observed revision again
  const { revision } = await db.metadata(id);
  checker.hold('cas');
  const options = { revision };
  const comparing = db.update(id, { n: 2, hold: 'cas', mark: 'cas' }, options);
  await checker.entering();
  await db.update(id, { other: 2 });
  checker.release();
  assert.equal(await comparing, false);
  assert.equal((await db.get(id)).n, 1);
  assert.equal(checker.calls.get('cas'), 1);
});

test('a record changed during every validation gives up after 8', async (t) => {
  let calls = 0;
  let db = null;
  let id = null;
  const validate = async (entity, data) => {
    if (!data.hot) return true;
    calls++;
    await db.update(id, { side: calls });
    return true;
  };
  db = await open({ memory: true, schema, validate });
  t.after(() => db.close());
  id = await db.insert({ n: 0 }, { entity: 'Note' });
  await assert.rejects(db.update(id, { hot: true }), {
    code: 'ECONFLICT',
    message: 'Storage changed during application validation',
  });
  assert.equal(calls, 8);
  assert.equal((await db.get(id)).hot, undefined);
});

test('a compaction of the record during validation restarts it', async (t) => {
  const checker = holdingValidator();
  const db = await open({ memory: true, schema, validate: checker.validate });
  t.after(() => db.close());
  const id = await db.insert({ n: 0 }, { entity: 'Log' });
  for (let n = 1; n < 5; n++) await db.update(id, { n });
  const before = await db.metadata(id);
  checker.hold();
  const writing = db.update(id, { n: 5, hold: true, mark: 'slow' });
  await checker.entering();
  const { removed } = await db.compact(id);
  assert.ok(removed > 0);
  assert.equal((await db.metadata(id)).seq, before.seq);
  checker.release();
  await writing;
  assert.equal((await db.get(id)).n, 5);
  assert.equal(checker.calls.get('slow'), 2);
});

test('a lock during a protected write keeps it unpublished', async (t) => {
  const unlockKey = (await generateKeys('data')).secretKey;
  const checker = holdingValidator();
  const secret = { entities: { Secret: { encrypt: 'data' } } };
  const db = await open({
    memory: true,
    schema: secret,
    unlockKey,
    validate: checker.validate,
  });
  t.after(() => db.close());
  await db.keys.loadOrCreate('data', 'data');
  const id = await db.insert({ n: 0 }, { entity: 'Secret' });
  checker.hold();
  const writing = db.update(id, { n: 1, hold: true, mark: 'slow' });
  await checker.entering();
  await db.keys.lock();
  const changes = [];
  db.on('change', (change) => changes.push(change));
  checker.release();
  await db.keys.unlock(unlockKey);
  await writing;
  assert.equal((await db.get(id)).n, 1);
  // The publication in the ended session was refused: it ran again after
  // unlock and published once
  assert.equal(checker.calls.get('slow'), 2);
  assert.equal(changes.length, 1);
});

const copy = async (reader, input, ctx) => {
  const value = await reader.get(input.source);
  const { count } = await reader.get(ctx.target);
  const total = count + value.count;
  return input.hold ? { count: total, hold: true } : { count: total };
};

const contractSetup = async (t, options = {}) => {
  const db = await open({ memory: true, schema, ...options });
  t.after(() => db.close());
  const target = await db.insert({ count: 0 }, { entity: 'Note' });
  const source = await db.insert({ count: 5 }, { entity: 'Note' });
  const other = await db.insert({ count: 0 }, { entity: 'Note' });
  const hash = await SmartContract.save(db, copy, {
    name: 'copy',
    version: 1,
  });
  const contract = await SmartContract.load(db, hash);
  return { db, target, source, other, contract };
};

// A grant whose validator holds a write until released
const holdingGrant = (controller) => {
  const entered = Promise.withResolvers();
  const gate = Promise.withResolvers();
  const validate = async () => {
    entered.resolve();
    await gate.promise;
    return true;
  };
  const { signal } = controller;
  const access = Permissions.local(rules, { validate, signal });
  return { access, entered: entered.promise, release: gate.resolve };
};

test('a contract read that changes during authorization rejects', async (t) => {
  const { db, target, source, other, contract } = await contractSetup(t);
  const grant = holdingGrant(new AbortController());
  const input = { source };
  const run = contract.execute(db, { target, input, access: grant.access });
  await grant.entered;
  await db.update(other, { count: 1 });
  await db.update(source, { count: 6 });
  grant.release();
  await assert.rejects(run, {
    code: 'ECONFLICT',
    message: 'Storage changed during contract authorization',
  });
  assert.deepEqual(await db.get(target), { count: 0 });
});

// A grant that allows the write while `other` is zero; its callback holds
// on call `at` of those that judge the source, or of every call
const markerGrant = (db, other, source, callback, at) => {
  const entered = Promise.withResolvers();
  const gate = Promise.withResolvers();
  const state = { calls: 0, entered: entered.promise, release: gate.resolve };
  const check = async (meta) => {
    if (callback === 'filter' && meta.id !== source) return true;
    const { count } = await db.get(other);
    if (++state.calls === at) {
      entered.resolve();
      await gate.promise;
    }
    return count === 0;
  };
  state.access = Permissions.local(rules, { [callback]: check });
  return state;
};

test('a grant callback reading another record fences a contract', async (t) => {
  const { db, target, source, other, contract } = await contractSetup(t);
  const input = { source };
  for (const callback of ['validate', 'filter']) {
    // Hold the last call: the one that authorizes the commit
    const dry = markerGrant(db, other, source, callback, 0);
    await contract.execute(db, { target, input, access: dry.access });
    await db.set(target, { count: 0 });
    const grant = markerGrant(db, other, source, callback, dry.calls);
    const run = contract.execute(db, { target, input, access: grant.access });
    await grant.entered;
    await db.update(other, { count: 1 });
    grant.release();
    const message = 'Storage changed during contract authorization';
    await assert.rejects(run, { code: 'ECONFLICT', message }, callback);
    assert.deepEqual(await db.get(target), { count: 0 }, callback);
    await db.update(other, { count: 0 });
  }
});

// The approval of a remote call is a callback like a grant's own: it may
// read any record, so a write during it fails the call
test('a contract approval reading another record fences it', async (t) => {
  const { db, target, source, other, contract } = await contractSetup(t);
  const entered = Promise.withResolvers();
  const gate = Promise.withResolvers();
  let calls = 0;
  let held = 0;
  const authorizeContract = async () => {
    const { count } = await db.get(other);
    if (++calls === held) {
      entered.resolve();
      await gate.promise;
    }
    return count === 0;
  };
  const units = {};
  const permissions = new Permissions();
  const methods = { ...ROUTES, invokeContract: 'public' };
  const options = { permissions, methods, authorizeContract };
  registerStorage(createHost(units), db, options);
  const local = await open({ memory: true });
  t.after(() => local.close());
  const { secretKey: key } = await generateKeys('data');
  const connection = new Connection(units);
  connection.open();
  t.after(() => connection.close());
  const token = permissions.grant(rules, { cipher: key });
  const access = Permissions.local(rules);
  const peer = { token, key, peer: 'remote', mode: 'manual', access };
  await local.sync.attach(connection, peer);
  const request = { contract: contract.hash, target, input: { source } };
  await local.sync.invokeContract(request);
  assert.deepEqual(await db.get(target), { count: 5 });
  await db.set(target, { count: 0 });
  // Hold the last call: the one that authorizes the commit
  held = calls * 2;
  const run = local.sync.invokeContract(request);
  await entered.promise;
  await db.update(other, { count: 1 });
  gate.resolve();
  await assert.rejects(run, { code: 409 });
  assert.deepEqual(await db.get(target), { count: 0 });
});

test('a revocation during contract validation rejects it', async (t) => {
  const checker = holdingValidator();
  const setup = await contractSetup(t, { validate: checker.validate });
  const { db, target, source, contract } = setup;
  for (const phase of ['grant', 'schema']) {
    const controller = new AbortController();
    const grant = holdingGrant(controller);
    const access =
      phase === 'grant'
        ? grant.access
        : Permissions.local(rules, { signal: controller.signal });
    if (phase === 'schema') {
      checker.hold();
      grant.release();
    }
    const input = { source, hold: true };
    const run = contract.execute(db, { target, input, access });
    await (phase === 'grant' ? grant.entered : checker.entering());
    controller.abort();
    grant.release();
    checker.release();
    await assert.rejects(run, { code: 'EACCESS' }, phase);
    assert.deepEqual(await db.get(target), { count: 0 }, phase);
  }
});

test('a contract input changed in schema validation rejects', async (t) => {
  const checker = holdingValidator();
  const setup = await contractSetup(t, { validate: checker.validate });
  const { db, target, source, other, contract } = setup;
  for (const granted of [true, false]) {
    const access = granted ? Permissions.local(rules) : undefined;
    const input = { source, hold: true };
    checker.hold();
    const unrelated = contract.execute(db, { target, input, access });
    await checker.entering();
    await db.update(other, { count: 1 });
    checker.release();
    assert.deepEqual((await unrelated).result, { count: 5, hold: true });
    await db.set(target, { count: 0 });
    checker.hold();
    const changed = contract.execute(db, { target, input, access });
    await checker.entering();
    await db.update(source, { count: 6 });
    checker.release();
    await assert.rejects(changed, { code: 'ECONFLICT' }, String(granted));
    assert.deepEqual(await db.get(target), { count: 0 }, String(granted));
    await db.update(source, { count: 5 });
  }
});

test('evictions of other records during validation keep it', async (t) => {
  const checker = holdingValidator();
  const db = await open({ memory: true, schema, validate: checker.validate });
  t.after(() => db.close());
  const id = await db.insert({ n: 0 }, { entity: 'Note' });
  checker.hold();
  const writing = db.update(id, { n: 1, hold: true, mark: 'slow' });
  await checker.entering();
  for (const entity of ['Note', 'Log']) {
    const other = await db.insert({ n: 0 }, { entity, sync: 'local' });
    assert.equal(await db.evict(other), true);
  }
  checker.release();
  await writing;
  assert.equal((await db.get(id)).n, 1);
  assert.equal(checker.calls.get('slow'), 1);
});

test('a record created and evicted in validation restarts it', async (t) => {
  const checker = holdingValidator();
  const db = await open({ memory: true, schema, validate: checker.validate });
  t.after(() => db.close());
  const id = 'absent-record';
  checker.hold();
  const data = { n: 1, hold: true, mark: 'slow' };
  const writing = db.insert(data, { entity: 'Note', id });
  await checker.entering();
  // The record is absent again, but not the absent record validated
  await db.insert({ n: 2 }, { entity: 'Note', id, sync: 'local' });
  assert.equal(await db.evict(id), true);
  checker.release();
  await writing;
  assert.equal((await db.get(id)).n, 1);
  assert.equal(checker.calls.get('slow'), 2);
});
