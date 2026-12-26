'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { bytesToBase64url } = require('metautil');
const {
  createMemoryFiles,
  KeyStore,
  generateKeys,
  sign,
  verify,
  verifyKeyHistory,
} = require('..');
const { exportKey } = require('../lib/crypto.js');
const keyFiles = require('./utils/keys.js');
const { ENDORSEMENT, spkiOf, linkOf, plantVersion } = keyFiles;
const { readKeyRecord: readRecord, writeKeyRecord: writeRecord } = keyFiles;

const UNTRUSTED = { code: 'EUNTRUSTED' };
const CORRUPT = { code: 'ECORRUPT' };

test('named keys retain checked versions through rotation', async () => {
  const files = createMemoryFiles();
  const { secretKey: unlockKey } = await generateKeys('data');
  const store = new KeyStore(files, { unlockKey });
  const [first, same] = await Promise.all([
    store.loadOrCreate('vault', 'sign'),
    store.loadOrCreate('vault', 'sign'),
  ]);
  const signature = await sign(first.privateKey, 'test', 'known');
  assert.equal(await verify(same.publicKey, 'test', 'known', signature), true);
  assert.equal(first.privateKey.extractable, false);
  const next = await store.rotate('vault');
  assert.equal(next.version, first.version + 1);
  assert.equal(await verify(next.publicKey, 'test', 'known', signature), false);
  const reopened = new KeyStore(files, { unlockKey });
  assert.equal(
    await verify(
      (await reopened.load('vault', { version: first.version })).publicKey,
      'test',
      'known',
      signature,
    ),
    true,
  );
  const persisted = JSON.parse(await files.read('keys', 'vault.json'));
  assert.equal(persisted.sealed, true);
  persisted.privateKey = persisted.history[0].privateKey;
  const damaged = JSON.stringify(persisted);
  await files.write('keys', 'vault.json', damaged);
  await assert.rejects(store.load('vault'));
  await assert.rejects(store.rotate('vault'));
  assert.equal(await files.read('keys', 'vault.json'), damaged);
});

test('named keys enforce purpose and private material protection', async () => {
  const files = createMemoryFiles();
  const store = new KeyStore(files);
  const { secretKey: unlockKey } = await generateKeys('data');
  const value = await store.loadOrCreate('secret', 'data');
  assert.equal(value.secretKey.extractable, false);
  await assert.rejects(store.export('secret'), { code: 'EINVALID' });
  await assert.rejects(new KeyStore(files, { unlockKey }).load('secret'), {
    code: 'EINVALID',
  });
  await assert.rejects(store.loadOrCreate('secret', 'agree'), {
    code: 'ECONFLICT',
  });
  await assert.rejects(store.rotate('absent'), { code: 'ENOTFOUND' });
  await assert.rejects(
    store.import('signing', 'sign', await generateKeys('agree')),
  );
  await store.remove('secret');
  assert.deepEqual(await store.list(), []);
});

test('each rotated sign version is endorsed by the one before', async () => {
  const files = createMemoryFiles();
  const { secretKey: unlockKey } = await generateKeys('data');
  const store = new KeyStore(files, { unlockKey });
  await store.loadOrCreate('vault', 'sign');
  await store.rotate('vault');
  await store.import('vault', 'sign', await generateKeys('sign'));
  await store.loadOrCreate('box', 'agree');
  await store.rotate('box');
  const record = await readRecord(files, 'vault');
  const entries = record.history.concat([record]);
  assert.equal(entries.length, 3);
  assert.equal(entries[0].endorsement, null);
  assert.equal(entries[0].proof, null);
  for (let i = 1; i < entries.length; i++) {
    const from = entries[i - 1];
    const to = entries[i];
    const previous = await store.loadPublic('vault', { version: i });
    const next = await store.loadPublic('vault', { version: i + 1 });
    assert.equal(from.publicKey, await spkiOf(previous.publicKey));
    const link = linkOf(record, from, to);
    const { endorsement, proof } = to;
    const isEndorsed = await verify(
      previous.publicKey,
      ENDORSEMENT,
      link,
      endorsement,
    );
    const isProven = await verify(next.publicKey, ENDORSEMENT, link, proof);
    assert.deepEqual([isEndorsed, isProven], [true, true]);
  }
  const box = await readRecord(files, 'box');
  assert.deepEqual([box.endorsement, box.proof], [null, null]);
  const [firstBox] = box.history;
  assert.deepEqual([firstBox.endorsement, firstBox.proof], [null, null]);
  // A locked store verifies every version with public keys only
  const locked = new KeyStore(files);
  assert.equal(locked.state, 'locked');
  for (let version = 1; version <= 3; version++) {
    const found = await locked.loadPublic('vault', { version });
    assert.equal(found.version, version);
  }
  assert.match(await locked.export('vault'), /PUBLIC KEY/);
  // Re-protection keeps every endorsement valid
  const { secretKey: nextKey } = await generateKeys('data');
  await store.protect(nextKey);
  const reopened = new KeyStore(files, { unlockKey: nextKey });
  assert.equal((await reopened.load('vault', { version: 2 })).version, 2);
  assert.equal((await reopened.rotate('vault')).version, 4);
  assert.equal((await new KeyStore(files).loadPublic('vault')).version, 4);
});

test('a planted sign version is refused by every key read', async () => {
  const files = createMemoryFiles();
  const { secretKey: unlockKey } = await generateKeys('data');
  const store = new KeyStore(files, { unlockKey });
  await store.loadOrCreate('vault', 'sign');
  await store.rotate('vault');
  const genuine = await readRecord(files, 'vault');
  const planted = await generateKeys('sign');
  await plantVersion(files, 'vault', planted);
  const stores = [
    store,
    new KeyStore(files, { unlockKey }),
    new KeyStore(files),
  ];
  for (const reader of stores) {
    await assert.rejects(reader.loadPublic('vault'), UNTRUSTED);
    const options = { version: 3 };
    await assert.rejects(reader.loadPublic('vault', options), UNTRUSTED);
    await assert.rejects(reader.export('vault'), UNTRUSTED);
    await assert.rejects(reader.export('vault', 'pem', options), UNTRUSTED);
    assert.equal((await reader.loadPublic('vault', { version: 2 })).version, 2);
  }
  const unlocked = stores[1];
  const privately = { private: true, version: 3 };
  await assert.rejects(unlocked.load('vault'), UNTRUSTED);
  await assert.rejects(unlocked.export('vault', 'pem', privately), UNTRUSTED);
  assert.equal((await unlocked.load('vault', { version: 2 })).version, 2);
  // Nothing is endorsed on top of a planted version
  const before = await files.read('keys', 'vault.json');
  await assert.rejects(unlocked.rotate('vault'), UNTRUSTED);
  await assert.rejects(unlocked.import('vault', 'sign', planted), UNTRUSTED);
  assert.equal(await files.read('keys', 'vault.json'), before);
  // An endorsement by any key but the version before is no endorsement
  const record = await readRecord(files, 'vault');
  const link = linkOf(record, record.history[1], record);
  const forged = await sign(planted.privateKey, ENDORSEMENT, link);
  await writeRecord(files, { ...record, endorsement: forged });
  await assert.rejects(unlocked.loadPublic('vault'), UNTRUSTED);
  // A planted version that does not prove its key refuses the whole key
  await writeRecord(files, genuine);
  await plantVersion(files, 'vault', planted, { proof: genuine.proof });
  for (let version = 1; version <= 3; version++) {
    const options = { version };
    await assert.rejects(unlocked.loadPublic('vault', options), UNTRUSTED);
  }
  // A replaced earlier version refuses the whole key, itself included
  const first = { ...genuine.history[0], publicKey: record.publicKey };
  await writeRecord(files, { ...genuine, history: [first] });
  await assert.rejects(unlocked.loadPublic('vault'), UNTRUSTED);
  const original = { version: 1 };
  await assert.rejects(unlocked.loadPublic('vault', original), UNTRUSTED);
});

test('a replaced version cannot be endorsed again', async () => {
  const files = createMemoryFiles();
  const { secretKey: unlockKey } = await generateKeys('data');
  const store = new KeyStore(files, { unlockKey });
  await store.loadOrCreate('vault', 'sign');
  await store.rotate('vault');
  await store.rotate('vault');
  const genuine = await readRecord(files, 'vault');
  const attacker = await generateKeys('sign');
  const attackerKey = await spkiOf(attacker.publicKey);
  const signLink = (record, from, to) =>
    sign(attacker.privateKey, ENDORSEMENT, linkOf(record, from, to));
  const refusesAll = async () => {
    for (const reader of [
      new KeyStore(files, { unlockKey }),
      new KeyStore(files),
    ]) {
      await assert.rejects(reader.loadPublic('vault'), UNTRUSTED);
      for (let version = 1; version <= 3; version++) {
        const options = { version };
        await assert.rejects(reader.loadPublic('vault', options), UNTRUSTED);
      }
    }
  };
  // The first version replaced, the second endorsed again by the attacker
  const root = { ...genuine.history[0], publicKey: attackerKey };
  const second = { ...genuine.history[1] };
  second.endorsement = await signLink(genuine, root, second);
  await writeRecord(files, { ...genuine, history: [root, second] });
  await refusesAll();
  // The second version replaced, proven by the attacker, and the third
  // endorsed again by it
  const [genuineRoot] = genuine.history;
  const planted = { ...genuine.history[1], publicKey: attackerKey };
  planted.proof = await signLink(genuine, genuineRoot, planted);
  const third = { ...genuine };
  third.endorsement = await signLink(genuine, planted, third);
  await writeRecord(files, { ...third, history: [genuineRoot, planted] });
  await refusesAll();
  // A proof copied into the place of an endorsement is no endorsement
  const copied = { ...genuine, endorsement: genuine.proof };
  await writeRecord(files, copied);
  const reader = new KeyStore(files);
  await assert.rejects(reader.loadPublic('vault'), UNTRUSTED);
  assert.equal((await reader.loadPublic('vault', { version: 2 })).version, 2);
  // A first version replaced with no later version is served: only an
  // external pin detects it
  await writeRecord(files, { ...genuine, ...root, history: [], id: 'alone' });
  const alone = await reader.loadPublic('alone');
  assert.equal(await spkiOf(alone.publicKey), attackerKey);
});

test('a malformed public key of another version is no trust', async () => {
  const files = createMemoryFiles();
  const store = new KeyStore(files);
  await store.loadOrCreate('vault', 'sign');
  await store.rotate('vault');
  await store.rotate('vault');
  const genuine = await readRecord(files, 'vault');
  const malformed = 'AAAA';
  const [first, second] = genuine.history;
  const broken = [
    { ...genuine, history: [{ ...first, publicKey: malformed }, second] },
    { ...genuine, history: [first, { ...second, publicKey: malformed }] },
    { ...genuine, publicKey: malformed },
  ];
  for (const record of broken) {
    await writeRecord(files, record);
    const reader = new KeyStore(files);
    await assert.rejects(reader.loadPublic('vault'), UNTRUSTED);
    const options = { version: 2 };
    await assert.rejects(reader.loadPublic('vault', options), UNTRUSTED);
  }
});

test('a long key history verifies each signature once', async (t) => {
  const files = createMemoryFiles();
  const store = new KeyStore(files);
  await store.loadOrCreate('vault', 'sign');
  for (let i = 1; i < 150; i++) await store.rotate('vault');
  await store.loadOrCreate('other', 'sign');
  await store.rotate('other');
  const { subtle } = globalThis.crypto;
  const original = subtle.verify;
  const counter = { calls: 0 };
  subtle.verify = (...args) => {
    counter.calls++;
    return original.apply(subtle, args);
  };
  t.after(() => {
    subtle.verify = original;
  });
  await store.loadPublic('vault');
  await store.loadPublic('other', { version: 1 });
  assert.notEqual(counter.calls, 0);
  counter.calls = 0;
  for (const version of [150, 1, 75, undefined]) {
    await store.loadPublic('vault', { version });
    await store.loadPublic('other', { version: 1 });
  }
  assert.equal(counter.calls, 0);
});

test('an unprotected store refuses a planted plaintext pair', async () => {
  const files = createMemoryFiles();
  const store = new KeyStore(files);
  await store.loadOrCreate('vault', 'sign');
  const planted = await generateKeys('sign');
  const pkcs8 = await exportKey(planted.privateKey, 'pkcs8');
  const privateKey = bytesToBase64url(pkcs8);
  await plantVersion(files, 'vault', planted, { privateKey });
  const reader = new KeyStore(files);
  await assert.rejects(reader.load('vault'), UNTRUSTED);
  const privately = { private: true };
  await assert.rejects(reader.export('vault', 'pem', privately), UNTRUSTED);
  await assert.rejects(reader.rotate('vault'), UNTRUSTED);
  assert.equal((await reader.load('vault', { version: 1 })).version, 1);
});

test('a key file outside the endorsement format is refused', async () => {
  const files = createMemoryFiles();
  const store = new KeyStore(files);
  await store.loadOrCreate('vault', 'sign');
  await store.rotate('vault');
  await store.loadOrCreate('secret', 'data');
  const vault = await readRecord(files, 'vault');
  const secret = await readRecord(files, 'secret');
  const variants = [
    { ...vault, endorsement: undefined },
    { ...vault, history: [{ ...vault.history[0], endorsement: undefined }] },
    { ...vault, history: [{ ...vault.history[0], endorsement: 'x' }] },
    { ...vault, endorsement: 42 },
    { ...vault, proof: undefined },
    { ...vault, history: [{ ...vault.history[0], proof: vault.proof }] },
    { ...secret, endorsement: vault.endorsement },
    { ...secret, proof: vault.proof },
  ];
  for (const variant of variants) {
    await writeRecord(files, JSON.parse(JSON.stringify(variant)));
    const reader = new KeyStore(files);
    await assert.rejects(reader.loadPublic(variant.id), CORRUPT);
    await assert.rejects(reader.load(variant.id), CORRUPT);
  }
});

test('a malformed key text makes a history not valid', async () => {
  const store = new KeyStore(createMemoryFiles());
  await store.loadOrCreate('vault', 'sign');
  await store.rotate('vault');
  const history = await store.publicHistory('vault');
  const [first, second] = history.versions;
  const trusted = { version: 2, publicKey: second.publicKey };
  assert.equal((await verifyKeyHistory(history, trusted)).valid, true);
  for (const publicKey of ['!!!', 'A', 'AB', 'AAAA']) {
    const versions = [{ ...first, publicKey }, second];
    const result = await verifyKeyHistory({ ...history, versions }, trusted);
    assert.equal(result.valid, false, publicKey);
  }
});

test('a file named only by its extension is not a key', async () => {
  const files = createMemoryFiles();
  const store = new KeyStore(files);
  await store.loadOrCreate('data', 'data');
  await files.write('keys', '.json', '{}');
  assert.deepEqual(await store.list(), ['data']);
});
