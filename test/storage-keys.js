'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { setTimeout: sleep } = require('node:timers/promises');

const { open, openFiles, createMemoryFiles } = require('..');
const { KeyStore, generateKeys, Permissions } = require('..');
const keyFiles = require('./utils/keys.js');
const { plantVersion, readKeyRecord, writeKeyRecord } = keyFiles;
const { ENDORSEMENT, spkiOf, linkOf } = keyFiles;
const { sign } = require('../lib/crypto.js');
const { useTemp } = require('./utils/temp.js');
const { READ_ENTITY_SNAPSHOT } = require('../lib/views.js');

const LOCKED = { code: 'ELOCKED' };
const DENIED = { code: 'EACCESS' };
const SYNC = Permissions.local([{ read: true, write: true, delete: true }]);

const schema = {
  entities: {
    Note: { text: 'string' },
    Secret: { strategy: 'mutable', encrypt: 'data' },
  },
};

const createUnlockKey = async () => (await generateKeys('data')).secretKey;

// The k-th write to the key folder fails, and every later one with it
const crashKeyWrites = (files, k) => {
  const plan = { count: 0, isArmed: false };
  const write = async (folder, name, text, options) => {
    if (plan.isArmed && folder === 'keys') plan.count++;
    if (plan.isArmed && plan.count >= k) {
      throw new Error('Injected write failure');
    }
    return files.write(folder, name, text, options);
  };
  return { files: { ...files, write }, plan };
};

test('storage open recovers the key store before any record', async (t) => {
  const root = await useTemp(t);
  const first = await createUnlockKey();
  const second = await createUnlockKey();
  const storage = await open({ path: root, schema, unlockKey: first });
  await storage.keys.loadOrCreate('data', 'data');
  const note = await storage.insert({ text: 'plain' }, { entity: 'Note' });
  const secret = await storage.insert({ text: 'hidden' }, { entity: 'Secret' });
  await storage.close();
  // A change of the unlock key stops after its first key file write
  const files = await openFiles(root);
  const crashing = crashKeyWrites(files, 2);
  const keys = new KeyStore(crashing.files, { unlockKey: first });
  await keys.ready();
  crashing.plan.isArmed = true;
  await assert.rejects(keys.protect(second));
  await files.close();
  const reading = await openFiles(root);
  const order = [];
  const read = (folder, name) => {
    order.push(`${folder}/${name}`);
    return reading.read(folder, name);
  };
  const reopened = await open({ files: { ...reading, read }, schema });
  const keysAt = order.indexOf('keys/protection.state');
  const metaAt = order.indexOf('state/meta.json');
  assert.ok(keysAt >= 0 && keysAt < metaAt);
  assert.equal(reopened.keys.state, 'locked');
  assert.equal(await reopened.keys.verify(first), true);
  assert.deepEqual(await reopened.get(note), { text: 'plain' });
  await reopened.keys.unlock(first);
  assert.deepEqual(await reopened.get(secret), { text: 'hidden' });
  await reopened.close();
});

test('validateUnlock is the storage key store check', async () => {
  const files = createMemoryFiles();
  const unlockKey = await createUnlockKey();
  let isAllowed = true;
  const validateUnlock = () => isAllowed;
  const storage = await open({ files, schema, unlockKey, validateUnlock });
  await storage.keys.loadOrCreate('data', 'data');
  assert.equal(storage.keys.state, 'unlocked');
  isAllowed = false;
  await assert.rejects(storage.keys.unlock(unlockKey), LOCKED);
  assert.equal(storage.keys.state, 'locked');
  await storage.close();
});

const settles = async (promise) => {
  const done = promise.then(
    () => 'done',
    () => 'done',
  );
  const pending = sleep(2000).then(() => 'pending');
  const result = await Promise.race([done, pending]);
  return result === 'done';
};

test('a locked encrypted update holds no lock for later writes', async () => {
  const files = createMemoryFiles();
  const unlockKey = await createUnlockKey();
  const storage = await open({ files, schema, unlockKey });
  await storage.keys.loadOrCreate('data', 'data');
  const secret = await storage.insert({ text: 'a' }, { entity: 'Secret' });
  await storage.keys.lock();
  const signal = AbortSignal.timeout(5000);
  const updating = storage.update(secret, { text: 'b' }, { signal });
  updating.catch(() => {});
  const note = storage.insert({ text: 'plain' }, { entity: 'Note' });
  assert.equal(await settles(note), true);
  assert.deepEqual(await storage.get(await note), { text: 'plain' });
  assert.equal(await settles(storage.close()), true);
  await assert.rejects(updating);
});

test('an encrypted commit uses no key after its first write', async () => {
  const unlockKey = await createUnlockKey();
  let isWritten = false;
  let isArmed = false;
  const memory = createMemoryFiles();
  const write = (folder, name, text, options) => {
    if (isArmed) isWritten = true;
    return memory.write(folder, name, text, options);
  };
  const files = { ...memory, write };
  const validateUnlock = () => !isWritten;
  const entities = {
    Draft: { strategy: 'versioned', encrypt: 'data' },
  };
  const options = { files, unlockKey, validateUnlock };
  const storage = await open({ ...options, schema: { entities } });
  await storage.keys.loadOrCreate('data', 'data');
  const id = await storage.insert({ text: 'first' }, { entity: 'Draft' });
  isArmed = true;
  await storage.update(id, { text: 'second' });
  assert.equal(isWritten, true);
  isArmed = false;
  isWritten = false;
  assert.deepEqual(await storage.get(id), { text: 'second' });
  await storage.close();
});

test('a store signer signs unlocked and verifies locked', async (t) => {
  const root = await useTemp(t);
  const unlockKey = await createUnlockKey();
  const entities = { Signed: { fields: { text: 'string' }, sign: 'required' } };
  const signer = { keyId: 'writer' };
  const options = { path: root, schema: { entities }, signer };
  const storage = await open({ ...options, unlockKey });
  await storage.keys.loadOrCreate('writer', 'sign');
  const id = await storage.insert({ text: 'signed' }, { entity: 'Signed' });
  const { proof } = await storage.metadata(id);
  assert.equal(proof.keyId, 'writer');
  assert.equal(proof.version, 1);
  await storage.close();
  const reopened = await open(options);
  assert.equal(reopened.keys.state, 'locked');
  assert.deepEqual(await reopened.get(id), { text: 'signed' });
  const signal = AbortSignal.timeout(100);
  const data = { text: 'later' };
  const inserting = reopened.insert(data, { entity: 'Signed', signal });
  await assert.rejects(inserting);
  await reopened.keys.unlock(unlockKey);
  const next = await reopened.insert(data, { entity: 'Signed', signal: null });
  assert.equal((await reopened.metadata(next)).proof.keyId, 'writer');
  await reopened.close();
});

test('a locked block signer fails before the commit publishes', async () => {
  const unlockKey = await createUnlockKey();
  let isAllowed = true;
  const validateUnlock = () => isAllowed;
  const entities = {
    Log: { fields: { text: 'string' }, audit: true },
    Note: { text: 'string' },
  };
  const storage = await open({
    memory: true,
    schema: { entities },
    signer: { keyId: 'chain' },
    unlockKey,
    validateUnlock,
  });
  await storage.keys.loadOrCreate('chain', 'sign');
  await storage.insert({ text: 'first' }, { entity: 'Log' });
  const generation = storage.generation;
  isAllowed = false;
  const signal = AbortSignal.timeout(100);
  const options = { entity: 'Log', signal };
  const logging = storage.insert({ text: 'second' }, options);
  const noting = storage.insert({ text: 'plain' }, { entity: 'Note' });
  await assert.rejects(logging);
  const note = await noting;
  assert.equal(storage.generation, generation + 1);
  isAllowed = true;
  await storage.keys.unlock(unlockKey);
  await storage.insert({ text: 'third' }, { entity: 'Log' });
  assert.deepEqual(await storage.get(note), { text: 'plain' });
  assert.equal((await storage.validate()).valid, true);
  await storage.close();
});

test('the checkpoint key is created at the first seal', async () => {
  const unlockKey = await createUnlockKey();
  const hour = 60 * 60 * 1000;
  const entities = { Log: { fields: { text: 'string' }, audit: true } };
  const options = { memory: true, schema: { entities }, unlockKey };
  const storage = await open(options);
  await storage.insert({ text: 'first' }, { entity: 'Log' });
  assert.equal(await storage.keys.loadPublic('audit-checkpoint'), null);
  await storage.keys.lock();
  const now = Date.now() + 2 * hour;
  const signal = AbortSignal.timeout(50);
  await assert.rejects(storage.seal(now, { signal }));
  await assert.rejects(storage.seal(now, { wait: false }), LOCKED);
  assert.equal(await storage.keys.loadPublic('audit-checkpoint'), null);
  await storage.keys.unlock(unlockKey);
  const sealed = await storage.seal(now);
  assert.ok(sealed.length > 0);
  const found = await storage.keys.loadPublic('audit-checkpoint');
  assert.equal(found.version, 1);
  await storage.close();
});

test('record proofs name their key version across rotation', async (t) => {
  const root = await useTemp(t);
  const unlockKey = await createUnlockKey();
  const entities = { Signed: { fields: { text: 'string' }, sign: 'required' } };
  const signer = { keyId: 'writer' };
  const options = { path: root, schema: { entities }, signer, unlockKey };
  const storage = await open(options);
  await storage.keys.loadOrCreate('writer', 'sign');
  const first = await storage.insert({ text: 'a' }, { entity: 'Signed' });
  await storage.keys.rotate('writer');
  // The instance keeps signing with the version it resolved first
  const second = await storage.insert({ text: 'b' }, { entity: 'Signed' });
  assert.equal((await storage.metadata(second)).proof.version, 1);
  await storage.close();
  const reopened = await open(options);
  assert.deepEqual(await reopened.get(first), { text: 'a' });
  const third = await reopened.insert({ text: 'c' }, { entity: 'Signed' });
  assert.equal((await reopened.metadata(third)).proof.version, 2);
  await reopened.close();
});

test('a planted authority key version signs no record', async (t) => {
  const fields = { owner: 'string' };
  const schema = { entities: { Claim: { fields, authority: 'operator' } } };
  const planted = await generateKeys('sign');
  const forging = { keyId: 'operator', version: 2, ...planted };
  const forger = await open({ memory: true, schema, signer: forging });
  t.after(() => forger.close());
  const id = await forger.insert({ owner: 'forged' }, { entity: 'Claim' });
  const page = await forger.sync.exportPage(null, { access: SYNC });
  const unlockKey = await createUnlockKey();
  // The authority itself, and a replica that only holds the authority key
  for (const signer of [{ keyId: 'operator' }, null]) {
    for (const isLocked of [false, true]) {
      const files = createMemoryFiles();
      const victim = await open({ files, schema, signer, unlockKey });
      t.after(() => victim.close());
      await victim.keys.loadOrCreate('operator', 'sign');
      await plantVersion(files, 'operator', planted);
      if (isLocked) await victim.keys.lock();
      const importing = victim.sync.importPage(page.records, { access: SYNC });
      await assert.rejects(importing, DENIED);
      assert.equal(await victim.get(id), null);
    }
  }
});

// The first version replaced by the attacker's key, which endorses the
// second version again
const replaceFirstVersion = async (files, id, attacker) => {
  const record = await readKeyRecord(files, id);
  const publicKey = await spkiOf(attacker.publicKey);
  const root = { ...record.history[0], publicKey };
  const link = linkOf(record, root, record);
  const endorsement = await sign(attacker.privateKey, ENDORSEMENT, link);
  await writeKeyRecord(files, { ...record, history: [root], endorsement });
};

test('a replaced first authority key version signs no record', async (t) => {
  const fields = { owner: 'string' };
  const schema = { entities: { Claim: { fields, authority: 'operator' } } };
  const attacker = await generateKeys('sign');
  const forging = { keyId: 'operator', version: 1, ...attacker };
  const forger = await open({ memory: true, schema, signer: forging });
  t.after(() => forger.close());
  const id = await forger.insert({ owner: 'forged' }, { entity: 'Claim' });
  const page = await forger.sync.exportPage(null, { access: SYNC });
  const unlockKey = await createUnlockKey();
  for (const signer of [{ keyId: 'operator' }, null]) {
    for (const isLocked of [false, true]) {
      const files = createMemoryFiles();
      const victim = await open({ files, schema, signer, unlockKey });
      t.after(() => victim.close());
      await victim.keys.loadOrCreate('operator', 'sign');
      await victim.keys.rotate('operator');
      await replaceFirstVersion(files, 'operator', attacker);
      if (isLocked) await victim.keys.lock();
      const importing = victim.sync.importPage(page.records, { access: SYNC });
      await assert.rejects(importing, DENIED);
      assert.equal(await victim.get(id), null);
    }
  }
});

test('a malformed later authority key is no proof', async (t) => {
  const fields = { owner: 'string' };
  const schema = { entities: { Claim: { fields, authority: 'operator' } } };
  const unlockKey = await createUnlockKey();
  for (const isLocked of [false, true]) {
    const files = createMemoryFiles();
    const victim = await open({ files, schema, unlockKey });
    t.after(() => victim.close());
    const keys = await victim.keys.loadOrCreate('operator', 'sign');
    await victim.keys.rotate('operator');
    // A replica that holds the genuine first version signs a claim
    const { publicKey, privateKey } = keys;
    const genuine = { keyId: 'operator', version: 1, publicKey, privateKey };
    const writer = await open({ memory: true, schema, signer: genuine });
    t.after(() => writer.close());
    await writer.insert({ owner: 'genuine' }, { entity: 'Claim' });
    const page = await writer.sync.exportPage(null, { access: SYNC });
    const record = await readKeyRecord(files, 'operator');
    await writeKeyRecord(files, { ...record, publicKey: 'AAAA' });
    if (isLocked) await victim.keys.lock();
    const importing = victim.sync.importPage(page.records, { access: SYNC });
    await assert.rejects(importing, DENIED);
  }
});

test('an unknown authority key version is no proof', async (t) => {
  const fields = { owner: 'string' };
  const schema = { entities: { Claim: { fields, authority: 'operator' } } };
  const victim = await open({ memory: true, schema });
  t.after(() => victim.close());
  const genuine = await victim.keys.loadOrCreate('operator', 'sign');
  const { publicKey, privateKey } = genuine;
  const forging = { keyId: 'operator', version: 5, publicKey, privateKey };
  const forger = await open({ memory: true, schema, signer: forging });
  t.after(() => forger.close());
  await forger.insert({ owner: 'later' }, { entity: 'Claim' });
  const page = await forger.sync.exportPage(null, { access: SYNC });
  const importing = victim.sync.importPage(page.records, { access: SYNC });
  await assert.rejects(importing, DENIED);
});

test('record proofs of every endorsed version verify locked', async (t) => {
  const fields = { owner: 'string' };
  const schema = { entities: { Claim: { fields, authority: 'operator' } } };
  const root = await useTemp(t);
  const unlockKey = await createUnlockKey();
  const signer = { keyId: 'operator' };
  const options = { path: root, schema, signer, unlockKey };
  const storage = await open(options);
  await storage.keys.loadOrCreate('operator', 'sign');
  const first = await storage.insert({ owner: 'a' }, { entity: 'Claim' });
  await storage.keys.rotate('operator');
  await storage.close();
  const reopened = await open(options);
  const second = await reopened.insert({ owner: 'b' }, { entity: 'Claim' });
  assert.equal((await reopened.metadata(second)).proof.version, 2);
  await reopened.close();
  const locked = await open({ path: root, schema });
  t.after(() => locked.close());
  assert.equal(locked.keys.state, 'locked');
  assert.deepEqual(await locked.get(first), { owner: 'a' });
  assert.deepEqual(await locked.get(second), { owner: 'b' });
});

// Blocks and checkpoints name their key version: a reopened store checks
// the blocks and checkpoints of the older version with that version
test('a rotated audit signer reopens with its earlier audit', async (t) => {
  const hour = 60 * 60 * 1000;
  const entities = { Log: { fields: { text: 'string' }, audit: true } };
  const configs = [
    { keyId: 'chain', signer: { keyId: 'chain' } },
    { keyId: 'audit-checkpoint', signer: undefined },
  ];
  for (const { keyId, signer } of configs) {
    const root = await useTemp(t);
    const unlockKey = await createUnlockKey();
    const schema = { entities };
    const options = { path: root, schema, signer, unlockKey };
    const storage = await open(options);
    await storage.keys.loadOrCreate(keyId, 'sign');
    const first = await storage.insert({ text: 'a' }, { entity: 'Log' });
    const time = Date.now();
    assert.ok((await storage.seal(time + 2 * hour)).length > 0);
    await storage.keys.rotate(keyId);
    await storage.insert({ text: 'b' }, { entity: 'Log' });
    assert.equal((await storage.validate()).valid, true);
    await storage.close();
    const reopened = await open(options);
    assert.equal((await reopened.validate()).valid, true);
    assert.deepEqual(await reopened.get(first), { text: 'a' });
    await reopened.insert({ text: 'c' }, { entity: 'Log' });
    assert.ok((await reopened.seal(time + 4 * hour)).length > 0);
    const latest = await reopened.checkpoints.latest();
    assert.equal(latest.signerVersion, 2);
    const head = await reopened.chain.head();
    const block = await reopened.chain.readBlock(head.hash);
    assert.equal(block.signerVersion, signer ? 2 : undefined);
    assert.equal((await reopened.validate()).valid, true);
    await reopened.close();
  }
});

// Every block is checked with the key and version it names, also those of
// a signer the storage no longer uses
test('a storage hands its audit over to a new signer key', async (t) => {
  const root = await useTemp(t);
  const unlockKey = await createUnlockKey();
  const entities = { Log: { fields: { text: 'string' }, audit: true } };
  const options = { path: root, schema: { entities }, unlockKey };
  const storage = await open({ ...options, signer: { keyId: 'old' } });
  await storage.keys.loadOrCreate('old', 'sign');
  await storage.keys.loadOrCreate('new', 'sign');
  await storage.keys.rotate('old');
  await storage.insert({ text: 'a' }, { entity: 'Log' });
  await storage.close();
  const reopened = await open({ ...options, signer: { keyId: 'new' } });
  await reopened.insert({ text: 'b' }, { entity: 'Log' });
  const head = await reopened.chain.head();
  const block = await reopened.chain.readBlock(head.hash);
  const handover = await reopened.chain.readBlock(block.previous);
  const previous = await reopened.chain.readBlock(handover.previous);
  assert.deepEqual([block.signer, block.signerVersion], ['new', 1]);
  assert.deepEqual([handover.signer, handover.signerVersion], ['old', 2]);
  assert.deepEqual(handover.data.from, { key: 'old', version: 2 });
  assert.deepEqual(
    [handover.data.to.key, handover.data.to.version],
    ['new', 1],
  );
  assert.deepEqual([previous.signer, previous.signerVersion], ['old', 2]);
  assert.equal((await reopened.validate()).valid, true);
  await reopened.close();
});

test('a storage without its retired audit key needs a new root', async (t) => {
  const root = await useTemp(t);
  const unlockKey = await createUnlockKey();
  const entities = { Log: { fields: { text: 'string' }, audit: true } };
  const options = { path: root, schema: { entities }, unlockKey };
  const storage = await open({ ...options, signer: { keyId: 'old' } });
  await storage.keys.loadOrCreate('old', 'sign');
  await storage.insert({ text: 'a' }, { entity: 'Log' });
  await storage.close();
  // A raw key is handed over only with the key it retires
  const rawKeys = await generateKeys('sign');
  const raw = { keyId: 'raw', ...rawKeys };
  const handed = await open({ ...options, signer: raw });
  const head = await handed.chain.head();
  const untrusted = { code: 'EUNTRUSTED', message: /new audit root/ };
  await assert.rejects(
    handed.insert({ text: 'b' }, { entity: 'Log' }),
    untrusted,
  );
  assert.deepEqual(await handed.chain.head(), head);
  assert.equal((await handed.validate()).valid, true);
  await handed.close();
  // Without the root key the earlier audit cannot be verified at all
  const owner = await open({ ...options, signer: raw });
  await owner.keys.remove('old');
  await owner.close();
  const removed = { code: 'EINVALID', message: /Signer key unavailable/ };
  await assert.rejects(open({ ...options, signer: raw }), removed);
});

test('a raw audit key is rotated only by a new audit root', async (t) => {
  const root = await useTemp(t);
  const entities = { Log: { fields: { text: 'string' }, audit: true } };
  const options = { path: root, schema: { entities } };
  const firstKeys = await generateKeys('sign');
  const first = { keyId: 'raw', ...firstKeys };
  const storage = await open({ ...options, signer: first });
  await storage.insert({ text: 'a' }, { entity: 'Log' });
  await storage.close();
  // `open` takes no previous signer: the root version cannot be verified
  const next = await generateKeys('sign');
  const signers = [
    { keyId: 'raw', version: 2, ...next },
    { keyId: 'other', ...next },
  ];
  const message = /Signer key unavailable: raw v1; .* new audit root/;
  for (const signer of signers) {
    await assert.rejects(open({ ...options, signer }), {
      code: 'EINVALID',
      message,
    });
  }
  const reopened = await open({ ...options, signer: first });
  assert.equal((await reopened.validate()).valid, true);
  await reopened.close();
});

test('a root of an earlier record format is refused', async () => {
  for (const format of [2, 3]) {
    const files = createMemoryFiles();
    const replica = crypto.randomUUID();
    const meta = JSON.stringify({ format, replica, created: 1 });
    await files.write('state', 'meta.json', meta);
    const refused = {
      code: 'ECORRUPT',
      message: 'Unsupported storage metadata',
    };
    await assert.rejects(open({ files }), refused);
  }
});

test('a locked store opens its signed chain and checkpoints', async (t) => {
  const root = await useTemp(t);
  const unlockKey = await createUnlockKey();
  const hour = 60 * 60 * 1000;
  const entities = {
    Log: { fields: { text: 'string' }, audit: true },
    Secret: { strategy: 'mutable', encrypt: 'data' },
  };
  const signer = { keyId: 'chain' };
  const options = { path: root, schema: { entities }, signer };
  const storage = await open({ ...options, unlockKey });
  await storage.keys.loadOrCreate('chain', 'sign');
  await storage.keys.loadOrCreate('data', 'data');
  const log = await storage.insert({ text: 'a' }, { entity: 'Log' });
  await storage.insert({ text: 'b' }, { entity: 'Secret' });
  assert.ok((await storage.seal(Date.now() + 2 * hour)).length > 0);
  await storage.close();
  const reopened = await open(options);
  assert.equal(reopened.keys.state, 'locked');
  assert.equal((await reopened.validate()).valid, true);
  assert.deepEqual(await reopened.get(log), { text: 'a' });
  assert.ok(await reopened.checkpoints.latest());
  await reopened.close();
});

const isPending = async (promise) => {
  const marker = Symbol('pending');
  const settled = promise.then(
    () => null,
    () => null,
  );
  const result = await Promise.race([settled, sleep(30).then(() => marker)]);
  return result === marker;
};

test('a locked encrypted write waits and repeats after unlock', async () => {
  const unlockKey = await createUnlockKey();
  const storage = await open({ memory: true, schema, unlockKey });
  await storage.keys.loadOrCreate('data', 'data');
  const secret = await storage.insert({ text: 'a' }, { entity: 'Secret' });
  await storage.keys.lock();
  const updating = storage.update(secret, { text: 'b' });
  const reading = storage.get(secret);
  const note = await storage.insert({ text: 'plain' }, { entity: 'Note' });
  assert.deepEqual(await storage.get(note), { text: 'plain' });
  assert.equal(await isPending(updating), true);
  assert.equal(await isPending(reading), true);
  await storage.keys.unlock(unlockKey);
  await updating;
  assert.ok(['a', 'b'].includes((await reading).text));
  assert.deepEqual(await storage.get(secret), { text: 'b' });
  await storage.keys.lock();
  const waiting = storage.get(secret);
  await storage.close();
  await assert.rejects(waiting, { code: 'ECLOSED' });
});

test('every entry that waits for unlock follows its signal', async () => {
  const unlockKey = await createUnlockKey();
  const entities = {
    Secret: { strategy: 'mutable', encrypt: 'data' },
    Diary: { strategy: 'versioned', encrypt: 'data' },
  };
  const storage = await open({
    memory: true,
    schema: { entities },
    signer: { keyId: 'chain' },
    unlockKey,
  });
  await storage.keys.loadOrCreate('data', 'data');
  await storage.keys.loadOrCreate('chain', 'sign');
  const secret = await storage.insert({ text: 'a' }, { entity: 'Secret' });
  const diary = await storage.insert({ text: 'a' }, { entity: 'Diary' });
  await storage.keys.lock();
  const entries = {
    has: (signal) => storage.has(secret, { signal }),
    metadata: (signal) => storage.metadata(secret, { signal }),
    heads: (signal) => storage.heads(secret, { signal }),
    record: (signal) => storage.record(secret, { signal }),
    snapshot: (signal) =>
      storage[READ_ENTITY_SNAPSHOT](secret, 'Secret', signal),
    compact: (signal) => storage.compact(diary, [], { signal }),
    describeHistory: (signal) => storage.describeHistory(diary, { signal }),
    audit: (signal) => storage.audit({ note: 'later' }, { signal }),
  };
  for (const [name, entry] of Object.entries(entries)) {
    const controller = new AbortController();
    const reason = new Error(`Cancel ${name}`);
    const waiting = entry(controller.signal);
    assert.equal(await isPending(waiting), true, name);
    controller.abort(reason);
    await assert.rejects(waiting, reason, name);
  }
  await storage.keys.unlock(unlockKey);
  assert.equal(await storage.has(secret), true);
  await storage.close();
});

test('an entry repeats ELOCKED only after a session change', async () => {
  let calls = 0;
  const validate = () => {
    calls++;
    throw Object.assign(new Error('Undecided'), { code: 'ELOCKED' });
  };
  const storage = await open({ memory: true, schema, validate });
  const data = { text: 'plain' };
  await assert.rejects(storage.insert(data, { entity: 'Note' }), LOCKED);
  assert.equal(calls, 1);
  await storage.close();
});

test('a read decrypted before a lock is not returned', async () => {
  const unlockKey = await createUnlockKey();
  const pair = await generateKeys('sign');
  const signer = { keyId: 'writer', ...pair };
  const hold = { isArmed: false, reached: null, gate: null };
  // The proof is checked after the body is opened
  const resolveSigner = async () => {
    if (hold.isArmed) {
      hold.isArmed = false;
      hold.reached.resolve();
      await hold.gate.promise;
    }
    return signer.publicKey;
  };
  const entities = {
    Secret: { strategy: 'mutable', encrypt: 'data', sign: 'required' },
  };
  const storage = await open({
    memory: true,
    schema: { entities },
    signer,
    resolveSigner,
    unlockKey,
  });
  await storage.keys.loadOrCreate('data', 'data');
  const secret = await storage.insert({ text: 'a' }, { entity: 'Secret' });
  hold.reached = Promise.withResolvers();
  hold.gate = Promise.withResolvers();
  hold.isArmed = true;
  const reading = storage.get(secret);
  await hold.reached.promise;
  const locking = storage.keys.lock();
  hold.gate.resolve();
  await locking;
  assert.equal(await isPending(reading), true);
  await storage.keys.unlock(unlockKey);
  assert.deepEqual(await reading, { text: 'a' });
  await storage.close();
});

test('a lock during validation repeats the write after unlock', async () => {
  const unlockKey = await createUnlockKey();
  let calls = 0;
  let storage = null;
  const validate = () => {
    calls++;
    if (calls === 1) storage.keys.lock();
    return true;
  };
  storage = await open({ memory: true, schema, unlockKey, validate });
  await storage.keys.loadOrCreate('data', 'data');
  calls = 2;
  const secret = await storage.insert({ text: 'a' }, { entity: 'Secret' });
  calls = 0;
  const updating = storage.update(secret, { text: 'b' });
  assert.equal(await isPending(updating), true);
  assert.equal(storage.keys.state, 'locked');
  await storage.keys.unlock(unlockKey);
  await updating;
  assert.equal(calls, 2);
  assert.deepEqual(await storage.get(secret), { text: 'b' });
  await storage.close();
});

test('a lock resets private indexes and disposes views', async () => {
  const unlockKey = await createUnlockKey();
  const entities = {
    Secret: {
      strategy: 'mutable',
      encrypt: 'data',
      fields: { text: 'string' },
      indexes: ['text'],
    },
  };
  const options = { memory: true, schema: { entities }, unlockKey };
  const storage = await open(options);
  await storage.keys.loadOrCreate('data', 'data');
  const id = await storage.insert({ text: 'a' }, { entity: 'Secret' });
  const query = { entity: 'Secret', where: { text: 'a' } };
  assert.equal((await storage.query(query)).items.length, 1);
  assert.ok((await storage.usage()).areas.indexes.entries > 0);
  const view = await storage.record(id);
  const changes = [];
  view.on('change', (event) => changes.push(event));
  await storage.keys.lock();
  assert.equal((await storage.usage()).areas.indexes.entries, 0);
  await storage.keys.unlock(unlockKey);
  await storage.update(id, { text: 'b' });
  assert.deepEqual(changes, []);
  const next = await storage.record(id);
  assert.notEqual(next, view);
  assert.equal(next.text, 'b');
  const found = await storage.query({ entity: 'Secret', where: { text: 'b' } });
  assert.equal(found.items.length, 1);
  await storage.close();
});

test('a locked view drops its data and emits locked once', async () => {
  const unlockKey = await createUnlockKey();
  const entities = {
    Note: { fields: { text: 'string' } },
    Secret: {
      strategy: 'mutable',
      encrypt: 'data',
      fields: { text: 'string' },
    },
  };
  const options = { memory: true, schema: { entities }, unlockKey };
  const storage = await open(options);
  await storage.keys.loadOrCreate('data', 'data');
  const id = await storage.insert({ text: 'a' }, { entity: 'Secret' });
  const noteId = await storage.insert({ text: 'n' }, { entity: 'Note' });
  const view = await storage.record(id);
  const note = await storage.record(noteId);
  view.text = 'unsaved';
  const events = [];
  view.on('locked', (event) => events.push(event));
  note.on('locked', (event) => events.push(event));
  await storage.keys.lock();
  assert.deepEqual(events, [{ id }]);
  const locked = { code: 'ELOCKED' };
  assert.throws(() => view.text, locked);
  assert.throws(() => view.data(), locked);
  assert.throws(() => view.delta(), locked);
  assert.throws(() => (view.text = 'b'), locked);
  await assert.rejects(view.save(), locked);
  await assert.rejects(view.refresh(), locked);
  assert.equal(note.text, 'n');
  await storage.keys.unlock(unlockKey);
  await storage.keys.lock();
  await storage.keys.unlock(unlockKey);
  assert.deepEqual(events, [{ id }]);
  assert.deepEqual(await storage.get(id), { text: 'a' });
  assert.equal((await storage.record(id)).text, 'a');
  await storage.close();
});

test('a save on a locked view rejects at once', async () => {
  const unlockKey = await createUnlockKey();
  const entities = {
    Secret: {
      strategy: 'mutable',
      encrypt: 'data',
      fields: { text: 'string' },
    },
  };
  const options = { memory: true, schema: { entities }, unlockKey };
  const storage = await open(options);
  await storage.keys.loadOrCreate('data', 'data');
  const id = await storage.insert({ text: 'a' }, { entity: 'Secret' });
  const view = await storage.record(id);
  view.text = 'b';
  // The lock comes while the save is in flight
  const first = view.save();
  first.catch(() => {});
  await storage.keys.lock();
  const later = view.save();
  const timeout = sleep(1000, 'pending');
  const outcome = await Promise.race([
    later.then(
      () => 'saved',
      (error) => error.code,
    ),
    timeout,
  ]);
  assert.equal(outcome, 'ELOCKED');
  await storage.close();
});

test('a commit that ends after a lock reports meta only', async () => {
  const unlockKey = await createUnlockKey();
  const memory = createMemoryFiles();
  const hold = { isArmed: false, reached: null, gate: null };
  const write = async (folder, name, text, options) => {
    if (hold.isArmed && name === 'frontier.json') {
      hold.isArmed = false;
      hold.reached.resolve();
      await hold.gate.promise;
    }
    return memory.write(folder, name, text, options);
  };
  const files = { ...memory, write };
  const storage = await open({ files, schema, unlockKey });
  await storage.keys.loadOrCreate('data', 'data');
  const id = await storage.insert({ text: 'a' }, { entity: 'Secret' });
  const events = [];
  storage.on('change', (event) => events.push(event));
  const subscribed = [];
  storage.subscribe(id, (event) => subscribed.push(event));
  hold.reached = Promise.withResolvers();
  hold.gate = Promise.withResolvers();
  hold.isArmed = true;
  const updating = storage.update(id, { text: 'b' });
  await hold.reached.promise;
  const locking = storage.keys.lock();
  hold.gate.resolve();
  await updating;
  await locking;
  assert.equal(events.length, 1);
  assert.equal(events[0].delta, null);
  assert.equal(subscribed[0].delta, null);
  await storage.keys.unlock(unlockKey);
  assert.deepEqual(await storage.get(id), { text: 'b' });
  await storage.update(id, { text: 'c' });
  assert.deepEqual(events[1].delta, { text: 'c' });
  await storage.close();
});

test('storage close drops the keys of its key store', async () => {
  const unlockKey = await createUnlockKey();
  const storage = await open({ memory: true, schema, unlockKey });
  const named = await storage.keys.loadOrCreate('data', 'data');
  const { keys } = storage;
  assert.ok(named.secretKey);
  await storage.close();
  assert.throws(() => named.secretKey, LOCKED);
  await assert.rejects(keys.ready(), { code: 'ECLOSED' });
});
