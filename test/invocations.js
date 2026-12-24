'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { open, createMemoryFiles, generateKeys } = require('..');
const { Permissions, SmartContract } = require('..');
const { remoteContract } = require('../lib/contract.js');
const { crashable } = require('./utils/crash.js');

const schema = { entities: { Item: {} } };
const T0 = Date.UTC(2026, 0, 1);
const STEP = 300000;

const increment = async (reader, input, context) => {
  const { count } = await reader.get(context.target);
  return { count: count + input };
};

test('an audit event is an entry of a system list', async (t) => {
  const storage = await open({ files: createMemoryFiles() });
  t.after(() => storage.close());
  const first = await storage.audit({ event: 'login' });
  assert.equal(first.seq, 1);
  const again = await storage.audit({ event: 'x' }, { operation: 'op-1' });
  const retry = await storage.audit({ event: 'y' }, { operation: 'op-1' });
  assert.deepEqual(retry, again);
  const other = await storage.audit({ event: 'z' }, { scope: 'room' });
  assert.equal(other.seq, 1);
  const log = storage.auditLog();
  const { entries } = await log.read();
  assert.deepEqual(
    entries.map((entry) => entry.content),
    [{ event: 'login' }, { event: 'x' }],
  );
  await assert.rejects(log.append({ operation: 'op-2', content: 1 }), {
    code: 'EINVALID',
    message: 'The storage writes its audit lists',
  });
  await assert.rejects(storage.audit(undefined), { name: 'TypeError' });
  assert.throws(() => storage.invocations('x'), { name: 'TypeError' });
  const entities = { Log: { fields: { text: 'string' }, audit: true } };
  await assert.rejects(open({ memory: true, schema: { entities } }), {
    code: 'ESCHEMA',
    message: 'Removed option audit of Log',
  });
});

test('a contract entry follows the target commit', async (t) => {
  const keys = await generateKeys('sign');
  const clock = { time: T0 };
  const now = () => clock.time;
  const storage = await open({
    files: createMemoryFiles(),
    schema,
    signer: { keyId: 'node', ...keys },
    periods: { node: 'node-1' },
    now,
    elapsed: now,
  });
  t.after(() => storage.close());
  await storage.periods.advance();
  const target = await storage.insert({ count: 1 }, { entity: 'Item' });
  const definition = { name: 'increment', version: 1 };
  const hash = await SmartContract.save(storage, increment, definition);
  const contract = await SmartContract.load(storage, hash);
  const done = await contract.execute(storage, { target, input: 2 });
  assert.deepEqual(done.result, { count: 3 });
  const log = storage.invocations(hash);
  const entry = await log.find(done.evidence.invocation);
  assert.deepEqual(done.entry, { seq: entry.seq, hash: entry.hash });
  assert.equal(entry.content.status, 'ok');
  assert.equal(entry.content.revision, done.revision);
  assert.equal(entry.content.result, done.evidence.result);
  const reference = {
    target,
    contract: hash,
    invocation: done.evidence.invocation,
    revision: done.revision,
    entry: done.entry,
  };
  const access = {
    signal: new AbortController().signal,
    assert: () => {},
    canRead: () => true,
    validate: () => {},
    allowHistory: () => true,
  };
  const immediate = {
    readRecord: (id) => storage.readRecord(id),
    metadata: (id) => storage.metadata(id),
  };
  const { entry: named, ...request } = reference;
  assert.equal(named.seq, entry.seq);
  const ask = () =>
    remoteContract(
      storage,
      'contractEvidence',
      request,
      () => true,
      {},
      access,
      { immediate, signal: access.signal },
    );
  assert.deepEqual(await ask(), { pending: true });
  clock.time = T0 + 2 * STEP;
  await storage.periods.advance();
  const packet = await ask();
  const issuer = { publicKey: keys.publicKey };
  const output = { count: 3 };
  const check = (value, ref = reference, out = output) =>
    SmartContract.verifyEvidence(value, ref, issuer, out);
  assert.equal(await check(packet), true);
  assert.equal(await check(packet, reference, { count: 4 }), false);
  const revision = '0'.repeat(64);
  assert.equal(await check(packet, { ...reference, revision }), false);
  const forged = structuredClone(packet);
  forged.entry.content.result = revision;
  assert.equal(await check(forged, reference, undefined), false);
  const other = await generateKeys('sign');
  const foreign = { publicKey: other.publicKey };
  const signed = await SmartContract.verifyEvidence(packet, reference, foreign);
  assert.equal(signed, false);
  // Only a contract call adds an entry: none is made for a call never run
  assert.equal(storage.commitFailure, undefined);
  assert.equal(storage.commitResult, undefined);
  const prototype = Object.getPrototypeOf(storage);
  const symbols = Object.getOwnPropertySymbols(prototype);
  const commits = symbols.filter((symbol) => /commit/.test(String(symbol)));
  assert.deepEqual(commits, []);
  const failing = await SmartContract.load(storage, hash);
  const stale = { target, input: 1, expected: '1'.repeat(64) };
  const failed = failing.execute(storage, stale);
  await assert.rejects(failed, { code: 'ECONFLICT' });
  const page = await log.read({ limit: 10 });
  const statuses = page.entries.map((item) => item.content.status);
  assert.deepEqual(statuses, ['ok', 'conflict']);
});

// The entry follows the committed write: a crash anywhere leaves an 'ok'
// entry exactly when the target holds the result, and none for a write
// that recovery undid
test('a contract result and its entry stand or fall together', async () => {
  const initial = await crashable();
  const source = await open({ files: initial.files, schema });
  const target = await source.insert({ count: 1 }, { entity: 'Item' });
  const definition = { name: 'increment', version: 1 };
  const hash = await SmartContract.save(source, increment, definition);
  await SmartContract.register(increment, definition);
  await source.close();
  const seed = initial.disk;
  const complete = await crashable(seed);
  const reference = await open({ files: complete.files, schema });
  const loaded = await SmartContract.load(reference, hash);
  complete.crashAfter();
  await loaded.execute(reference, { target, input: 1 });
  const steps = complete.changes.length;
  await reference.close();
  for (let count = 0; count < steps; count++) {
    const run = await crashable(seed);
    const crashing = await open({ files: run.files, schema });
    const contract = await SmartContract.load(crashing, hash);
    run.crashAfter(count);
    await assert.rejects(contract.execute(crashing, { target, input: 1 }));
    await crashing.close().catch(() => {});
    const { files } = await crashable(run.disk);
    const db = await open({ files, schema });
    try {
      const { count: value } = await db.get(target);
      const { entries } = await db.invocations(hash).read();
      const revision = (await db.metadata(target)).revision;
      const ok = entries.filter((entry) => entry.content.status === 'ok');
      const at = `crash after ${count} writes`;
      assert.equal(ok.length, value === 2 ? 1 : 0, at);
      if (ok.length > 0) assert.equal(ok[0].content.revision, revision, at);
    } finally {
      await db.close();
    }
  }
  assert.ok(steps > 2);
});

test('evidence needs the right to read what the call read', async (t) => {
  const keys = await generateKeys('sign');
  const clock = { time: T0 };
  const now = () => clock.time;
  const storage = await open({
    files: createMemoryFiles(),
    schema,
    signer: { keyId: 'node', ...keys },
    periods: { node: 'node-1' },
    now,
    elapsed: now,
  });
  t.after(() => storage.close());
  await storage.periods.advance();
  const own = { entity: 'Item', scope: 'own' };
  const target = await storage.insert({ count: 1 }, own);
  const rate = { entity: 'Item', scope: 'other' };
  const source = await storage.insert({ count: 5 }, rate);
  const copy = async (reader, input) => reader.get(input);
  const definition = { name: 'copy', version: 1 };
  const contract = await SmartContract.save(storage, copy, definition);
  const program = await SmartContract.load(storage, contract);
  const done = await program.execute(storage, { target, input: source });
  clock.time = T0 + 2 * STEP;
  await storage.periods.advance();
  const { invocation } = done.evidence;
  const request = { contract, target, invocation, revision: done.revision };
  const immediate = {
    readRecord: (id) => storage.readRecord(id),
    metadata: (id) => storage.metadata(id),
  };
  const ask = (rules) => {
    const access = Permissions.local(rules);
    const { signal } = access;
    const options = { immediate, signal };
    const method = 'contractEvidence';
    const allow = () => true;
    return remoteContract(storage, method, request, allow, {}, access, options);
  };
  const narrow = [{ scope: 'own', read: true }];
  await assert.rejects(ask(narrow), { code: 'EACCESS' });
  const wide = [...narrow, { scope: 'other', read: true }];
  const { entry } = await ask(wide);
  assert.ok(entry.content.observed.some(([id]) => id === source));
});
