'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { open, createMemoryFiles, generateKeys } = require('..');
const { verifyEntries, verifyEntryProof } = require('..');

const schema = {
  entities: {
    Payment: { strategy: 'log', ledger: true },
    Message: { strategy: 'log' },
  },
};

const openMemory = async (t, options = {}) => {
  const storage = await open({
    files: createMemoryFiles(),
    schema,
    ...options,
  });
  t.after(() => storage.close());
  return storage;
};

const pay = (operation, amount) => ({ operation, content: { amount } });

// The balance after every entry up to `head`, as the application keeps it
// from its own replay: a payment may not take it below zero
const balances = () => {
  const known = new Map([[0, 0]]);
  const validate = async (entry, head) => {
    const balance = known.get(head.seq);
    if (balance === undefined) throw new Error(`Unknown head ${head.seq}`);
    const next = balance + entry.content.amount;
    if (next < 0) throw new RangeError('Not enough on the account');
    if (entry.seq !== undefined) known.set(entry.seq, next);
  };
  const apply = (result) => {
    const [entry] = result.entries;
    const before = known.get(entry.seq - 1);
    known.set(entry.seq, before + entry.content.amount);
  };
  return { known, validate, apply };
};

test('validate needs a head even on a list without a ledger', async (t) => {
  const storage = await openMemory(t);
  const log = storage.entryLog('Message', 'room');
  const item = { operation: 'm1', content: 'hi' };
  const validate = () => assert.fail('Validation ran without a head');
  await assert.rejects(log.append(item, { validate }), {
    name: 'TypeError',
    message: /head/,
  });
  assert.equal((await log.head()).seq, 0);
});

test('validate cannot change the head the author named', async (t) => {
  const storage = await openMemory(t);
  const log = storage.entryLog('Message', 'room');
  const item = { operation: 'm1', content: 'hi' };
  const head = await log.head();
  const move = async (entry, view) => {
    const next = await log.append({ operation: 'm2', content: 'first' });
    Object.assign(view, next.head);
  };
  await assert.rejects(log.append(item, { head, validate: move }), {
    code: 'EPRIOR',
  });
  assert.equal(await log.find('m1'), null);
});

test('a ledger append names the head it was made against', async (t) => {
  const storage = await openMemory(t);
  const log = storage.entryLog('Payment', 'account-1');
  await assert.rejects(log.append(pay('p1', 10)), {
    name: 'TypeError',
    message: 'A ledger append names its head',
  });
  const start = await log.head();
  const first = await log.append(pay('p1', 10), { head: start });
  assert.equal(first.appended, 1);
  await assert.rejects(log.append(pay('p2', -5), { head: start }), {
    code: 'EPRIOR',
  });
  assert.equal((await log.head()).seq, 1);
  const retry = await log.append(pay('p2', -5), { head: first.head });
  assert.equal(retry.appended, 1);
  // A retry that keeps its operation is stored once, whatever head it names
  const again = await log.append(pay('p2', -5), { head: first.head });
  assert.equal(again.appended, 0);
  assert.equal(again.entries[0].seq, 2);
  assert.deepEqual(again.head, retry.head);
  const many = [];
  for (let i = 0; i < 17; i++) many.push(pay(`many-${i}`, 1));
  await assert.rejects(log.append(many, { head: retry.head }), {
    name: 'RangeError',
    message: 'Append 1 to 16 entries with a head',
  });
  const twice = [pay('p3', 1), pay('p3', 1)];
  await assert.rejects(log.append(twice, { head: retry.head }), {
    message: 'Repeated entry operation',
  });
  await assert.rejects(log.append(pay('p3', 1), { head: { seq: 2 } }), {
    message: 'Invalid entry head',
  });
  const validate = 'yes';
  await assert.rejects(
    log.append(pay('p3', 1), { head: retry.head, validate }),
    {
      message: 'Invalid entry validation',
    },
  );
  // Any list takes a head; one without it joins the other appends
  const messages = storage.entryLog('Message', 'room');
  const empty = await messages.head();
  await messages.append({ operation: 'm1', content: 'hi' }, { head: empty });
  await assert.rejects(
    messages.append({ operation: 'm2', content: 'hi' }, { head: empty }),
    { code: 'EPRIOR' },
  );
  await messages.append({ operation: 'm2', content: 'hi' });
  assert.equal((await messages.head()).seq, 2);
});

// Up to 16 events of an account go in at once against one head, checked
// as one batch and stored all or none
test('a ledger batch is checked and stored as one', async (t) => {
  const storage = await openMemory(t);
  const log = storage.entryLog('Payment', 'account-1');
  const start = await log.head();
  const seen = [];
  const validate = (entries, head) => {
    seen.push([entries.map((entry) => entry.operation), head.seq]);
    const total = entries.reduce((sum, entry) => sum + entry.content.amount, 0);
    if (total < 0) throw new RangeError('Not enough on the account');
  };
  const batch = [pay('b1', 10), pay('b2', -4), pay('b3', -3)];
  const first = await log.append(batch, { head: start, validate });
  assert.deepEqual(seen, [[['b1', 'b2', 'b3'], 0]]);
  assert.equal(first.appended, 3);
  assert.deepEqual(
    first.entries.map((entry) => entry.seq),
    [1, 2, 3],
  );
  // A refused batch leaves nothing
  const short = [pay('b4', 1), pay('b5', -10)];
  await assert.rejects(log.append(short, { head: first.head, validate }), {
    message: 'Not enough on the account',
  });
  assert.equal((await log.head()).seq, 3);
  // Every operation known: the stored entries, unchecked
  seen.length = 0;
  const again = await log.append(batch, { head: start, validate });
  assert.deepEqual(again.entries, first.entries);
  assert.equal(again.appended, 0);
  assert.deepEqual(seen, []);
  // Some known and some new: refused, nothing written
  const mixed = [pay('b3', -3), pay('b6', 1)];
  await assert.rejects(log.append(mixed, { head: first.head }), {
    code: 'ECONFLICT',
    message: 'Entry log Payment account-1 holds a part of the batch',
  });
  assert.equal((await log.head()).seq, 3);
  // A batch against an old head is refused whole
  const late = [pay('b7', 1), pay('b8', 1)];
  await assert.rejects(log.append(late, { head: start }), { code: 'EPRIOR' });
  assert.equal(await log.find('b7'), null);
});

test('validate runs before the append lock and on replay', async (t) => {
  const storage = await openMemory(t);
  const log = storage.entryLog('Payment', 'account-1');
  const node = balances();
  const append = async (item, head) => {
    const result = await log.append(item, { head, validate: node.validate });
    if (result.appended === 1) node.apply(result);
    return result;
  };
  let head = await log.head();
  head = (await append(pay('in-1', 10), head)).head;
  head = (await append(pay('out-1', -7), head)).head;
  await assert.rejects(append(pay('out-2', -7), head), {
    name: 'RangeError',
    message: 'Not enough on the account',
  });
  assert.equal((await log.head()).seq, 2);
  // A check holds no lock: it reads the ledger it guards, other lists go
  // on meanwhile, and an append that moved the head first wins
  let release = null;
  const held = new Promise((resolve) => {
    release = resolve;
  });
  const order = [];
  const slow = async (entry, at) => {
    await held;
    const { entries } = await log.read({ limit: 1 });
    assert.equal(entries.length, 1);
    order.push('checked');
    return node.validate(entry, at);
  };
  const checked = log.append(pay('in-2', 5), { head, validate: slow });
  const other = storage.entryLog('Payment', 'account-2');
  const first = await other.append(pay('in-9', 1), {
    head: await other.head(),
  });
  assert.equal(first.appended, 1);
  const plain = storage.entryLog('Payment', 'account-1');
  const quick = await plain.append(pay('in-3', 1), { head });
  node.apply(quick);
  order.push('quick');
  release();
  await assert.rejects(checked, { code: 'EPRIOR' });
  assert.deepEqual(order, ['quick', 'checked']);
  head = quick.head;
  // A retry with the operation already stored gives its entry unchecked
  const never = () => {
    throw new Error('Checked again');
  };
  const again = await plain.append(pay('in-3', 1), { head, validate: never });
  assert.deepEqual(again.entries, quick.entries);
  assert.equal(again.appended, 0);
  // A reader replays the copy it keeps with the same check
  const device = await openMemory(t);
  const copy = device.entryCopy('Payment', 'account-1');
  await copy.store(await log.read());
  const reader = balances();
  const replayed = await copy.replay(reader.validate);
  assert.equal(replayed.valid, true);
  assert.deepEqual(replayed.head, await log.head());
  assert.deepEqual([...reader.known], [...node.known]);
  const later = balances();
  later.known.set(2, node.known.get(2));
  const tail = await log.replay(later.validate, { after: 2 });
  assert.deepEqual([tail.valid, tail.head.seq], [true, 3]);
  assert.equal(later.known.get(3), node.known.get(3));
  const refusing = async (entry) => {
    if (entry.seq === 2) throw new Error('Refused');
  };
  const refused = await log.replay(refusing);
  assert.deepEqual([refused.valid, refused.seq], [false, 2]);
  assert.equal(refused.head.seq, 1);
  assert.equal(refused.error.message, 'Refused');
  await assert.rejects(log.replay(refusing, { after: 4 }), {
    code: 'ENOTFOUND',
  });
});

test('a ledger keeps its entries, in copies too', async (t) => {
  const storage = await openMemory(t);
  const log = storage.entryLog('Payment', 'account-1');
  let head = await log.head();
  for (let i = 1; i <= 3; i++) {
    head = (await log.append(pay(`p${i}`, i), { head })).head;
  }
  await assert.rejects(log.erase(1, { mark: 3 }), {
    code: 'EINVALID',
    message: 'A ledger keeps its entries',
  });
  const device = await openMemory(t);
  const copy = device.entryCopy('Payment', 'account-1');
  const page = await log.read();
  // `erased` is outside the hash: a ledger copy keeps the content anyway
  const forged = structuredClone(page);
  Object.assign(forged.entries[1], { erased: true, salt: null, content: null });
  const stored = await copy.store(forged, { erasures: true });
  assert.equal(stored.added, 2);
  await copy.store(page);
  const held = await copy.read();
  assert.deepEqual(
    held.entries.map((entry) => entry.content),
    [{ amount: 1 }, { amount: 2 }, { amount: 3 }],
  );
  await assert.rejects(copy.erase(2), { code: 'EINVALID' });
  await assert.rejects(copy.drop({ first: 1, last: 2 }), { code: 'EINVALID' });
  const invalid = { entities: { A: { strategy: 'log', ledger: 1 } } };
  await assert.rejects(open({ files: createMemoryFiles(), schema: invalid }), {
    message: /Invalid settings of A/,
  });
  const records = { entities: { A: { fields: {}, ledger: true } } };
  await assert.rejects(open({ files: createMemoryFiles(), schema: records }), {
    message: /A ledger is a log: A/,
  });
});

test('a list is named by the node that orders it', async (t) => {
  const keys = await generateKeys('sign');
  const signer = { keyId: 'node', ...keys };
  const periods = { node: 'node-1' };
  const storage = await openMemory(t, { signer, periods });
  const log = storage.entryLog('Message', 'room');
  for (let i = 1; i <= 3; i++) {
    await log.append({ operation: `m${i}`, content: i });
  }
  const page = await log.read();
  const plain = await openMemory(t);
  const other = plain.entryLog('Message', 'room');
  await other.append({ operation: 'm1', content: 1 });
  const [own] = (await other.read()).entries;
  assert.notEqual(own.prev, page.entries[0].prev);
  const device = await openMemory(t);
  const copy = device.entryCopy('Message', 'room', 'node-1');
  assert.equal((await copy.store(page)).added, 3);
  const unnamed = device.entryCopy('Message', 'room');
  await assert.rejects(unnamed.store(page));
  const check = { entity: 'Message', scope: 'room', node: 'node-1' };
  assert.equal((await verifyEntries(page.entries, check)).valid, true);
  const without = { entity: 'Message', scope: 'room' };
  const wrong = await verifyEntries(page.entries, without);
  assert.deepEqual([wrong.valid, wrong.reason], [false, 'Wrong list start']);
});

test('a ledger is proven by the record of each period', async (t) => {
  const keys = await generateKeys('sign');
  const signer = { keyId: 'node', ...keys };
  const clock = { time: Date.UTC(2026, 0, 1) };
  const now = () => clock.time;
  const periods = { node: 'node-1' };
  const options = { signer, periods, now, elapsed: now };
  const storage = await openMemory(t, options);
  await storage.periods.advance();
  const log = storage.entryLog('Payment', 'account-1');
  const step = 5 * 60000;
  for (let i = 1; i <= 3; i++) {
    const head = await log.head();
    await log.append(pay(`p${i}`, 10), { head });
    clock.time += step;
    await storage.periods.advance();
  }
  const { entries } = await log.read();
  const { publicKey } = keys;
  for (const entry of entries) {
    const proof = await log.prove(entry.seq, { record: entry.seq });
    assert.equal(proof.record.start, entry.period);
    const check = await verifyEntryProof(proof, { publicKey, entry });
    assert.equal(check.valid, true, check.reason);
  }
  await assert.rejects(log.prove(3, { record: 2 }), { code: 'ENOTFOUND' });
});
