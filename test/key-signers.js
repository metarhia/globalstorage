'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { setTimeout: sleep } = require('node:timers/promises');

const { createMemoryFiles, KeyStore, generateKeys } = require('..');
const { openChain, Checkpoints } = require('..');
const { compareAnchor, verifyCheckpoint, verifyProof } = require('..');
const { hashCheckpoint } = require('../lib/checkpoints.js');
const { MERKLE_EMPTY } = require('../lib/merkle.js');
const { keySigner } = require('../lib/keys.js');
const { verify, sign, exportKey } = require('../lib/crypto.js');
const { cryptoBase64Url } = require('../lib/crypto.js');
const { digest } = require('../lib/format.js');
const { plantVersion } = require('./utils/keys.js');
const { hashBlock } = require('../lib/chain.js');

const LOCKED = { code: 'ELOCKED' };
const EPOCH_MS = 300000;
const DAY_MS = 86400000;
const BLOCK = 'gs:block:2';
const ROTATION = 'gs:key-rotation:1';
const CHECKPOINT = 'gs:checkpoint:1';

const createUnlockKey = async () => (await generateKeys('data')).secretKey;

// A locked append fails without waiting for unlock; one that waited would
// never settle here. The deadline only bounds a broken run
const SETTLE_DEADLINE = 10000;

const isSettled = async (promise) => {
  const marker = Symbol('pending');
  const timer = new AbortController();
  const late = sleep(SETTLE_DEADLINE, marker, { signal: timer.signal });
  late.catch(() => {});
  const settled = promise.then(
    () => true,
    () => true,
  );
  try {
    const result = await Promise.race([settled, late]);
    return result !== marker;
  } finally {
    timer.abort();
  }
};

test('a chain signs with a key store key per block', async () => {
  const files = createMemoryFiles();
  const unlockKey = await createUnlockKey();
  const keys = new KeyStore(files, { unlockKey });
  await keys.loadOrCreate('audit', 'sign');
  const signer = { keyId: 'audit' };
  const chain = await openChain({ files, signer, keyStore: keys });
  await chain.addBlock({ n: 1 });
  const head = await chain.head();
  await keys.lock();
  const appending = chain.addBlock({ n: 2 });
  assert.equal(await isSettled(appending), true);
  await assert.rejects(appending, LOCKED);
  assert.deepEqual(await chain.head(), head);
  assert.equal((await chain.validate()).valid, true);
  const locked = new KeyStore(files);
  const reopened = await openChain({ files, signer, keyStore: locked });
  assert.equal((await reopened.validate()).valid, true);
  await keys.unlock(unlockKey);
  await chain.addBlock({ n: 2 });
  assert.equal((await chain.head()).sequence, head.sequence + 1);
  const unknown = openChain({ files, keys: async () => null });
  await assert.rejects(unknown, { code: 'EINVALID' });
  assert.throws(() => new Checkpoints(files, chain, { signer }), TypeError);
});

test('checkpoints seal with a key store key', async () => {
  let time = 0;
  const now = () => time;
  const files = createMemoryFiles();
  const unlockKey = await createUnlockKey();
  const keys = new KeyStore(files, { unlockKey });
  await keys.loadOrCreate('audit', 'sign');
  await keys.loadOrCreate('audit-checkpoint', 'sign');
  const chain = await openChain({
    files,
    now,
    signer: { keyId: 'audit' },
    keyStore: keys,
  });
  const points = new Checkpoints(files, chain, {
    now,
    signer: { keyId: 'audit-checkpoint' },
    keyStore: keys,
    epochMs: EPOCH_MS,
  });
  await chain.addBlock({ part: 1 });
  time = EPOCH_MS * 2;
  await keys.lock();
  await assert.rejects(points.seal(time), LOCKED);
  await keys.unlock(unlockKey);
  const sealed = await points.seal(time);
  assert.ok(sealed.length > 0);
  await keys.lock();
  const checkpoints = new Checkpoints(files, chain, {
    now,
    signer: { keyId: 'audit-checkpoint' },
    keyStore: new KeyStore(files),
    epochMs: EPOCH_MS,
  });
  const validation = await chain.validate({ checkpoints });
  assert.equal(validation.valid, true);
  assert.deepEqual(await checkpoints.latest(), sealed.at(-1));
});

test('a key store signer pins the version it first resolves', async () => {
  const files = createMemoryFiles();
  const unlockKey = await createUnlockKey();
  const keys = new KeyStore(files, { unlockKey });
  await keys.loadOrCreate('cp', 'sign');
  const signer = keySigner({ keyId: 'cp' }, keys);
  const trusted = await signer.loadPublic();
  await keys.rotate('cp');
  const signature = await signer.sign('gs:test', 'value');
  assert.equal(await verify(trusted, 'gs:test', 'value', signature), true);
  assert.equal(await signer.use((used) => used.version), 1);
  assert.equal(await signer.loadPublic(), trusted);

  const later = keySigner({ keyId: 'cp' }, keys);
  const second = await later.sign('gs:test', 'value');
  const current = await later.loadPublic();
  assert.equal(await verify(current, 'gs:test', 'value', second), true);
  assert.equal(await later.use((used) => used.version), 2);

  const mismatched = keySigner({ keyId: 'cp', publicKey: trusted }, keys);
  await assert.rejects(mismatched.sign('gs:test', 'value'), { code: 'EKEY' });
  await keys.loadOrCreate('data', 'data');
  const secret = keySigner({ keyId: 'data' }, keys);
  await assert.rejects(secret.sign('gs:test', 'value'), { code: 'EKEY' });
});

test('checkpoints keep signing with the version they trust', async () => {
  let time = 0;
  const now = () => time;
  const files = createMemoryFiles();
  const unlockKey = await createUnlockKey();
  const keys = new KeyStore(files, { unlockKey });
  await keys.loadOrCreate('cp', 'sign');
  const chain = await openChain({ files, now });
  const options = { now, signer: { keyId: 'cp' }, keyStore: keys };
  const points = new Checkpoints(files, chain, {
    ...options,
    epochMs: EPOCH_MS,
  });
  await chain.addBlock({ part: 1 });
  time = EPOCH_MS * 2;
  assert.ok((await points.seal(time)).length > 0);
  await keys.rotate('cp');
  await chain.addBlock({ part: 2 });
  time = EPOCH_MS * 4;
  assert.ok((await points.seal(time)).length > 0);
  const { publicKey } = await keys.loadPublic('cp', { version: 1 });
  const auditor = new Checkpoints(files, chain, {
    now,
    publicKey,
    epochMs: EPOCH_MS,
  });
  const latest = await points.latest();
  assert.equal(latest.start, EPOCH_MS * 3);
  assert.deepEqual(await auditor.latest(), latest);
});

test('a signer key id follows the key id rule', () => {
  const store = new KeyStore(createMemoryFiles());
  const invalid = ['', '../cp', 'a/b', 42, undefined];
  for (const keyId of invalid) {
    assert.throws(() => keySigner({ keyId }, store), TypeError);
    const privateKey = { type: 'private' };
    assert.throws(() => keySigner({ keyId, privateKey }), TypeError);
  }
});

test('a key store signer refuses a key re-created under its id', async () => {
  const files = createMemoryFiles();
  const unlockKey = await createUnlockKey();
  const keys = new KeyStore(files, { unlockKey });
  await keys.loadOrCreate('cp', 'sign');
  const signer = keySigner({ keyId: 'cp' }, keys);
  const trusted = await signer.loadPublic();
  const first = await signer.sign('gs:test', 'value');
  assert.equal(await verify(trusted, 'gs:test', 'value', first), true);
  await keys.remove('cp');
  await keys.loadOrCreate('cp', 'sign');
  await assert.rejects(signer.sign('gs:test', 'value'), { code: 'EKEY' });
  assert.equal(await signer.loadPublic(), trusted);
});

// An attacker who can write files makes a key of their own the current
// version of an entry; the real current version moves into the history
// The genesis and rotation blocks name who signs the blocks after them
const isAnchor = (block) =>
  block.sequence === 0 || block.data?.type === 'rotation';

const writeBlock = async (files, fields, privateKey = null) => {
  const block = { ...fields };
  const hash = await hashBlock(block);
  if (privateKey) block.signature = await sign(privateKey, BLOCK, hash);
  const folder = `audit/blocks/${hash.slice(0, 2)}`;
  await files.write(folder, `${hash}.json`, JSON.stringify(block));
  return { hash, block };
};

// A block appended after the published tail, moved into place by hand
const appendBlock = async (files, chain, fields, privateKey) => {
  const tail = await chain.head();
  const last = await chain.readBlock(tail.hash);
  const rotation = isAnchor(last) ? tail.hash : last.rotation;
  const block = {
    chain: chain.id,
    sequence: tail.sequence + 1,
    previous: tail.hash,
    timestamp: last.timestamp + 1,
    recordRoot: last.recordRoot ?? null,
    data: { forged: true },
    ...fields,
  };
  if (rotation !== undefined) block.rotation ??= rotation;
  const written = await writeBlock(files, block, privateKey);
  const value = {
    chain: chain.id,
    sequence: block.sequence,
    hash: written.hash,
  };
  await files.write('audit', 'tail.json', JSON.stringify(value));
  return written;
};

const blocksOf = async (chain) => {
  const blocks = [];
  let { hash } = await chain.head();
  while (hash !== null) {
    const block = await chain.readBlock(hash);
    blocks.unshift(block);
    hash = block.previous;
  }
  return blocks;
};

const auditKeys = async () => {
  const files = createMemoryFiles();
  const unlockKey = await createUnlockKey();
  const keys = new KeyStore(files, { unlockKey });
  await keys.loadOrCreate('audit', 'sign');
  const options = { files, signer: { keyId: 'audit' }, keyStore: keys };
  return { files, keys, options };
};

test('a chain announces a rotated key before signing with it', async () => {
  const { files, keys, options } = await auditKeys();
  const chain = await openChain(options);
  await chain.addBlock({ n: 1 });
  await keys.rotate('audit');
  // A crash after the rotation changes nothing: no block names version 2
  const restarted = await openChain(options);
  assert.equal((await restarted.validate()).count, 2);
  await restarted.addBlock({ n: 2 });
  const blocks = await blocksOf(restarted);
  const [genesis, first, rotation, second] = blocks;
  assert.equal(blocks.length, 4);
  assert.equal(first.signerVersion, 1);
  assert.equal(rotation.signerVersion, 1);
  const { from, to, trust, series } = rotation.data;
  assert.deepEqual(
    [series, from, trust],
    ['chain', { key: 'audit', version: 1 }, first.rotation],
  );
  assert.deepEqual([to.key, to.version], ['audit', 2]);
  // The chain announces the version the store endorsed at the rotation
  const record = JSON.parse(await files.read('keys', 'audit.json'));
  assert.equal(to.publicKey, record.publicKey);
  assert.equal(typeof record.endorsement, 'string');
  assert.equal(first.rotation, await hashBlock(genesis));
  assert.equal(second.rotation, await hashBlock(rotation));
  assert.equal(second.signerVersion, 2);
  const auditor = await openChain({ files, keyStore: new KeyStore(files) });
  const reopened = await openChain(options);
  for (const reader of [restarted, auditor, reopened]) {
    const result = await reader.validate();
    assert.deepEqual(result, { valid: true, count: 4, detail: 'full' });
  }
  // The running owner still pins the retired version: it cannot append
  await assert.rejects(chain.addBlock({ n: 3 }), {
    code: 'EUNTRUSTED',
    message: /older than v2/,
  });
  await keys.rotate('audit');
  await keys.rotate('audit');
  await reopened.addBlock({ n: 3 });
  const [, , , , skipped, third] = await blocksOf(reopened);
  assert.deepEqual(skipped.data.from, { key: 'audit', version: 2 });
  assert.equal(skipped.data.to.version, 4);
  assert.equal(third.signerVersion, 4);
  assert.equal((await auditor.validate()).count, 6);
});

test('a planted key version signs no block and no genesis', async () => {
  const { files, options } = await auditKeys();
  const chain = await openChain(options);
  await chain.addBlock({ n: 1 });
  const tail = await chain.head();
  const planted = await generateKeys('sign');
  assert.equal((await plantVersion(files, 'audit', planted)).version, 2);
  const store = new KeyStore(files);
  const unendorsed = { code: 'EUNTRUSTED' };
  await assert.rejects(store.loadPublic('audit', { version: 2 }), unendorsed);
  // The reopened owner cannot announce a key the store does not endorse
  const owner = await openChain(options);
  await assert.rejects(owner.addBlock({ n: 2 }), unendorsed);
  assert.equal((await owner.validate()).count, 2);
  const named = { signer: 'audit', signerVersion: 2 };
  await appendBlock(files, chain, named, planted.privateKey);
  const unannounced = { code: 'EINVALID', message: /Unannounced/ };
  const locked = { files, keyStore: new KeyStore(files) };
  await assert.rejects(openChain(options), unannounced);
  await assert.rejects(openChain(locked), unannounced);
  await assert.rejects(chain.addBlock({ n: 2 }), unannounced);
  const genesis = {
    chain: chain.id,
    sequence: 0,
    previous: null,
    timestamp: 0,
    recordRoot: null,
    rotation: null,
    data: { genesis: true },
    ...named,
  };
  const fake = await writeBlock(files, genesis, planted.privateKey);
  const value = { chain: chain.id, sequence: tail.sequence, hash: tail.hash };
  await files.write('audit', 'tail.json', JSON.stringify(value));
  const auditor = await openChain(locked);
  const foreign = { code: 'EINVALID', message: /Foreign genesis/ };
  for (const reader of [chain, auditor, await openChain(options)]) {
    await assert.rejects(reader.readBlock(fake.hash), foreign);
    const { signature, ...body } = fake.block;
    assert.ok(signature);
    const signed = { ...body, signature };
    await assert.rejects(reader.writeBlock(signed), foreign);
  }
  assert.equal((await auditor.validate()).valid, true);
  await chain.addBlock({ n: 2 });
});

test('an unsigned block after signed ones is refused', async () => {
  const { files, keys, options } = await auditKeys();
  const chain = await openChain(options);
  await chain.addBlock({ n: 1 });
  const auditor = await openChain({ files, keyStore: keys });
  await appendBlock(files, chain, {});
  const missing = { code: 'EINVALID', message: /Missing block signature/ };
  await assert.rejects(openChain(options), missing);
  await assert.rejects(chain.addBlock({ n: 2 }), missing);
  const { reason } = await auditor.validate();
  assert.match(reason, /Missing block signature/);
});

test('a retired version mints neither versions nor blocks', async () => {
  const { files, keys, options } = await auditKeys();
  await (await openChain(options)).addBlock({ n: 1 });
  await keys.rotate('audit');
  const chain = await openChain(options);
  await chain.addBlock({ n: 2 });
  const tail = await chain.head();
  const [, first] = await blocksOf(chain);
  // The compromised version 1 key signs a block after its retirement
  const retired = await keys.load('audit', { version: 1 });
  const old = { signer: 'audit', signerVersion: 1 };
  const reset = () =>
    files.write(
      'audit',
      'tail.json',
      JSON.stringify({ chain: chain.id, ...tail }),
    );
  await appendBlock(files, chain, old, retired.privateKey);
  const unannounced = { code: 'EINVALID', message: /Unannounced/ };
  await assert.rejects(openChain(options), unannounced);
  await reset();
  const skipping = { ...old, rotation: first.rotation };
  await appendBlock(files, chain, skipping, retired.privateKey);
  const auditor = await openChain({ files, keyStore: new KeyStore(files) });
  assert.match((await auditor.validate()).reason, /Invalid rotation link/);
  const owner = await openChain(options);
  await assert.rejects(owner.addBlock({ n: 3 }), /Invalid rotation link/);
  await reset();
  // A rotation endorsed by the retired version
  const minted = await generateKeys('sign');
  const publicKey = cryptoBase64Url(await exportKey(minted.publicKey, 'spki'));
  const head = await chain.readBlock(tail.hash);
  const data = {
    type: 'rotation',
    series: 'chain',
    from: { key: 'audit', version: 1 },
    to: { key: 'audit', version: 3, publicKey },
    trust: first.rotation,
    until: null,
  };
  const body = { chain: chain.id, previous: tail.hash, ...data };
  delete body.type;
  const signed = await digest(ROTATION, body);
  data.endorsement = await sign(retired.privateKey, ROTATION, signed);
  data.proof = await sign(minted.privateKey, ROTATION, signed);
  const current = await keys.load('audit', { version: 2 });
  const fields = { signer: 'audit', signerVersion: 2, data };
  assert.equal(head.signerVersion, 2);
  await appendBlock(files, chain, fields, current.privateKey);
  await assert.rejects(openChain(options), /Unannounced rotation source/);
});

test('a rotation append interrupted by a crash is rolled back', async () => {
  const { files, keys, options } = await auditKeys();
  await (await openChain(options)).addBlock({ n: 1 });
  await keys.rotate('audit');
  let crashed = false;
  const crashing = Object.create(files);
  crashing.write = async (folder, name, text) => {
    const isPublish = name === 'tail.json' && !text.includes('candidate');
    if (isPublish && !crashed) {
      crashed = true;
      throw new Error('Crash');
    }
    return files.write(folder, name, text);
  };
  const chain = await openChain({ ...options, files: crashing });
  await assert.rejects(chain.addBlock({ n: 2 }), /Crash/);
  const reopened = await openChain(options);
  assert.equal((await reopened.validate()).count, 2);
  await reopened.addBlock({ n: 2 });
  const blocks = await blocksOf(reopened);
  assert.equal(blocks.length, 4);
  assert.equal(blocks[2].data.type, 'rotation');
  assert.equal((await reopened.validate()).count, 4);
});

test('a key id handover is announced or refused', async () => {
  const { files, keys, options } = await auditKeys();
  await keys.loadOrCreate('next', 'sign');
  await (await openChain(options)).addBlock({ n: 1 });
  const handed = { ...options, signer: { keyId: 'next' } };
  const chain = await openChain(handed);
  await chain.addBlock({ n: 2 });
  const [, , rotation, block] = await blocksOf(chain);
  assert.deepEqual(rotation.data.from, { key: 'audit', version: 1 });
  assert.deepEqual([rotation.signer, rotation.signerVersion], ['audit', 1]);
  assert.equal(rotation.data.to.key, 'next');
  assert.deepEqual([block.signer, block.signerVersion], ['next', 1]);
  assert.equal((await chain.validate()).count, 4);
  // A raw key hands over only with the key it retires
  const raw = await generateKeys('sign');
  const rawSigner = { keyId: 'raw', ...raw };
  const refused = openChain({ files, signer: rawSigner, keyStore: keys });
  const untrusted = { code: 'EUNTRUSTED', message: /new audit root/ };
  await assert.rejects((await refused).addBlock({ n: 3 }), untrusted);
  const next = await keys.load('next');
  const previousSigner = { keyId: 'next', ...next };
  const accepted = await openChain({
    files,
    signer: rawSigner,
    previousSigner,
    keyStore: keys,
  });
  await accepted.addBlock({ n: 3 });
  assert.equal((await accepted.validate()).count, 6);
  const bumpedKeys = await generateKeys('sign');
  const rawNext = { keyId: 'raw', version: 2, ...bumpedKeys };
  const bumped = await openChain({ files, signer: rawNext, keyStore: keys });
  await assert.rejects(bumped.addBlock({ n: 4 }), untrusted);
  // Without the retired key in the store the chain needs a new root
  await keys.remove('next');
  const lost = await openChain({ ...options, signer: { keyId: 'audit' } });
  await assert.rejects(lost.addBlock({ n: 4 }), untrusted);
});

// Checkpoints sealed with version 1 of `cp`, then with version 2 by a
// new instance after the rotation
const sealAcrossRotation = async () => {
  let time = 0;
  const now = () => time;
  const files = createMemoryFiles();
  const unlockKey = await createUnlockKey();
  const keys = new KeyStore(files, { unlockKey });
  await keys.loadOrCreate('cp', 'sign');
  const chain = await openChain({ files, now });
  const signer = { keyId: 'cp' };
  const options = { now, signer, keyStore: keys, epochMs: EPOCH_MS };
  const points = new Checkpoints(files, chain, options);
  const block = await chain.addBlock({ part: 1 });
  time = EPOCH_MS * 2;
  const older = await points.seal(time);
  await keys.rotate('cp');
  const rotated = new Checkpoints(files, chain, options);
  await chain.addBlock({ part: 2 });
  time = EPOCH_MS * 4;
  const newer = await rotated.seal(time);
  const setTime = (value) => {
    time = value;
  };
  const sealed = { files, keys, chain, options, points, rotated };
  return { ...sealed, block, older, newer, setTime };
};

const announcedKeys = (chain) => async (id, version) => {
  const list = await chain.announcements('audit/periods');
  const entry = list.find(
    (item) => item.key === id && item.version === version,
  );
  return entry?.publicKey ?? null;
};

test('a checkpoint series is rooted and rotated in the chain', async () => {
  const sealed = await sealAcrossRotation();
  const { files, chain, options, points, rotated } = sealed;
  const { block, older, newer } = sealed;
  assert.ok(older.length > 0 && newer.length > 0);
  const [root, rotation] = await chain.announcements('audit/periods');
  assert.deepEqual([root.key, root.version, rotation.version], ['cp', 1, 2]);
  assert.ok(older.every((item) => item.signerTrust === root.hash));
  assert.ok(newer.every((item) => item.signerTrust === rotation.hash));
  assert.ok(newer.every((item) => item.signerVersion === 2));
  const announcement = await chain.readBlock(rotation.hash);
  assert.equal(announcement.data.trust, root.hash);
  const locked = new KeyStore(files);
  const auditor = new Checkpoints(files, chain, {
    ...options,
    keyStore: locked,
  });
  const resolve = announcedKeys(chain);
  for (const reader of [points, rotated, auditor]) {
    assert.equal((await reader.next()).signerVersion, 1);
    assert.deepEqual(await reader.latest(), newer.at(-1));
    const proof = await reader.proof(block);
    const top = proof.steps.at(-1).checkpoint;
    assert.equal(await verifyProof(proof, top, resolve), true);
  }
  // The instance pinned to version 1 no longer seals
  sealed.setTime(EPOCH_MS * 6);
  await assert.rejects(points.seal(EPOCH_MS * 6), { code: 'EUNTRUSTED' });
});

test('a planted or retired checkpoint version is refused', async () => {
  const sealed = await sealAcrossRotation();
  const { files, keys, chain, options, rotated, older } = sealed;
  sealed.setTime(EPOCH_MS * 6);
  const covering = await rotated.seal(EPOCH_MS * 6);
  const [, rotation] = await chain.announcements('audit/periods');
  const last = covering.at(-1);
  assert.ok(last.sealed.sequence >= rotation.sequence);
  const planted = await generateKeys('sign');
  assert.equal((await plantVersion(files, 'cp', planted)).version, 3);
  const retired = await keys.load('cp', { version: 1 });
  const [first] = older;
  const forgeries = [
    [first, { signerVersion: 3 }, planted.privateKey],
    [
      first,
      { signerVersion: 3, signerTrust: rotation.hash },
      planted.privateKey,
    ],
    [
      last,
      { signerVersion: 1, signerTrust: older[0].signerTrust },
      retired.privateKey,
    ],
  ];
  const refused = { code: 'EINVALID', message: 'Invalid checkpoint signature' };
  for (const [original, fields, privateKey] of forgeries) {
    const { signature, ...body } = { ...original, ...fields };
    assert.ok(signature);
    const hash = await hashCheckpoint(body);
    const forged = {
      ...body,
      signature: await sign(privateKey, CHECKPOINT, hash),
    };
    const { level, start } = original;
    const folder = `audit/periods/${level}/0`;
    const text = await files.read(folder, `${start}.json`);
    await files.write(folder, `${start}.json`, JSON.stringify(forged));
    const locked = new KeyStore(files);
    const readers = [
      rotated,
      new Checkpoints(files, chain, options),
      new Checkpoints(files, chain, { ...options, keyStore: locked }),
    ];
    for (const reader of readers) {
      const read = original === first ? reader.next() : reader.latest();
      const message =
        original === first ? refused.message : /Invalid checkpoint/;
      await assert.rejects(read, { code: 'EINVALID', message });
    }
    await files.write(folder, `${start}.json`, text);
  }
});

// A checkpoint written by hand and made the latest one in the state
const forgeLatest = async (files, body, privateKey) => {
  const hash = await hashCheckpoint(body);
  const signature = await sign(privateKey, CHECKPOINT, hash);
  const shard = Math.floor(body.start / DAY_MS) * DAY_MS;
  const folder = `audit/periods/${body.level}/${shard}`;
  const forged = JSON.stringify({ ...body, signature });
  await files.write(folder, `${body.start}.json`, forged);
  const state = JSON.parse(await files.read('audit/periods', 'state.json'));
  const { level, start, end, sealed } = body;
  state.heads[level] = { end, hash };
  state.cursor = Math.max(state.cursor, end);
  state.tip = { hash, level, start };
  Object.assign(state, sealed);
  await files.write('audit/periods', 'state.json', JSON.stringify(state));
};

const emptyEpoch = { first: null, last: null, count: 0, root: MERKLE_EMPTY };

test('a retired checkpoint version signs no later period', async () => {
  const sealed = await sealAcrossRotation();
  const { files, keys, chain, options, rotated, older } = sealed;
  sealed.setTime(EPOCH_MS * 6);
  const latest = (await rotated.seal(EPOCH_MS * 6)).at(-1);
  assert.equal(latest.level, 'epoch');
  const [root, rotation] = await chain.announcements('audit/periods');
  const old = older.at(-1).sealed;
  assert.ok(old.sequence < rotation.sequence);
  // The retired key seals a period after the rotation at an old position
  const retired = await keys.load('cp', { version: 1 });
  const { signature, prior, ...header } = latest;
  assert.ok(signature && prior);
  const body = {
    ...header,
    ...emptyEpoch,
    start: latest.end,
    end: latest.end + EPOCH_MS,
    previous: await hashCheckpoint(latest),
    sealed: old,
    signerVersion: 1,
    signerTrust: root.hash,
  };
  await forgeLatest(files, body, retired.privateKey);
  const readers = [
    rotated,
    new Checkpoints(files, chain, options),
    new Checkpoints(files, chain, {
      ...options,
      keyStore: new KeyStore(files),
    }),
  ];
  const refused = { code: 'EINVALID', message: 'Invalid checkpoint head' };
  for (const reader of readers) {
    await assert.rejects(reader.latest(), refused);
    await assert.rejects(reader.requireTail(), refused);
  }
});

// An unsigned fork after the rotation names the anchor before it, and the
// retired key seals it at the floor or just below a genuine floor
test('a rotation bound follows the signed checkpoints', async () => {
  let time = 0;
  const now = () => time;
  const files = createMemoryFiles();
  const keys = new KeyStore(files, { unlockKey: await createUnlockKey() });
  await keys.loadOrCreate('cp', 'sign');
  const chain = await openChain({ files, now });
  const signer = { keyId: 'cp' };
  const options = { now, signer, keyStore: keys, epochMs: EPOCH_MS };
  const points = new Checkpoints(files, chain, options);
  await chain.addBlock({ part: 1 });
  time = EPOCH_MS * 2;
  // Sealing ahead of the chain clock is genuine
  const ahead = await points.seal(EPOCH_MS * 20);
  const end = Math.max(...ahead.map((item) => item.end));
  assert.equal(end, EPOCH_MS * 20);
  await keys.rotate('cp');
  // A file writer raises the cursor before the announcing seal
  const text = await files.read('audit/periods', 'state.json');
  const raised = { ...JSON.parse(text), cursor: EPOCH_MS * 1000 };
  await files.write('audit/periods', 'state.json', JSON.stringify(raised));
  const rotated = new Checkpoints(files, chain, options);
  await assert.rejects(rotated.seal(EPOCH_MS * 22), {
    code: 'EINVALID',
    message: /contradicts its signed range/,
  });
  assert.equal((await chain.announcements('audit/periods')).length, 1);
  await files.write('audit/periods', 'state.json', text);
  await chain.addBlock({ part: 2 });
  const newer = await rotated.seal(EPOCH_MS * 24);
  const [, rotation] = await chain.announcements('audit/periods');
  assert.equal(rotation.until, end);
  const locked = { ...options, keyStore: new KeyStore(files) };
  const auditor = new Checkpoints(files, chain, locked);
  await auditor.requireTail();
  const latest = await auditor.latest();
  assert.ok(newer.length > 0);
  assert.deepEqual([latest.end, latest.signerVersion], [EPOCH_MS * 24, 2]);
  assert.equal((await auditor.next()).signerVersion, 1);
});

const HOUR_MS = 3600000;

// Seals an hour of epochs with version 1 of `cp`; `crashAt` stops the
// seal at that checkpoint write, -1 lets it finish and counts the writes
const sealCrashing = async (crashAt) => {
  let time = 0;
  const now = () => time;
  const files = createMemoryFiles();
  const keys = new KeyStore(files, { unlockKey: await createUnlockKey() });
  await keys.loadOrCreate('cp', 'sign');
  const chain = await openChain({ files, now });
  const signer = { keyId: 'cp' };
  const options = { now, signer, keyStore: keys, epochMs: EPOCH_MS };
  await new Checkpoints(files, chain, options).seal(0);
  await chain.addBlock({ part: 1 });
  time = HOUR_MS + 1;
  await chain.addBlock({ part: 2 });
  let writes = 0;
  const crashing = Object.create(files);
  crashing.write = async (folder, name, text) => {
    if (folder.startsWith('audit/periods') && writes++ === crashAt) {
      throw new Error('Crash');
    }
    return files.write(folder, name, text);
  };
  time = HOUR_MS + EPOCH_MS * 2;
  const points = new Checkpoints(crashing, chain, options);
  const sealing = points.seal(time);
  if (crashAt < 0) await sealing;
  else await assert.rejects(sealing, /Crash/);
  const setTime = (value) => {
    time = value;
  };
  return { files, keys, options, writes, setTime };
};

test('a seal stopped by a crash survives a rotation', async () => {
  const { writes } = await sealCrashing(-1);
  assert.ok(writes > 4);
  for (let crashAt = 0; crashAt < writes; crashAt++) {
    const { files, keys, options, setTime } = await sealCrashing(crashAt);
    await keys.rotate('cp');
    const chain = await openChain({ files, now: options.now });
    const rotated = new Checkpoints(files, chain, options);
    await rotated.requireTail();
    setTime(DAY_MS + 1);
    await chain.addBlock({ part: 3 });
    setTime(DAY_MS * 2);
    const sealed = await rotated.seal(DAY_MS * 2);
    const isRotated = sealed.every((item) => item.signerVersion === 2);
    assert.ok(isRotated, `crash at write ${crashAt}`);
    const counts = await rotated.prune({ level: 'day', before: DAY_MS * 2 });
    assert.ok(counts.blocks > 0);
    await chain.addBlock({ part: 4 });
    const reopened = await openChain({ files, now: options.now });
    const locked = { ...options, keyStore: new KeyStore(files) };
    const auditor = new Checkpoints(files, reopened, locked);
    await auditor.requireTail();
    const validation = await reopened.validate({ checkpoints: auditor });
    assert.equal(validation.valid, true);
  }
});

// A file writer puts back an earlier genuine state before the rotation
test('a stale checkpoint state does not lower a rotation bound', async () => {
  const { files, keys, options, setTime } = await sealCrashing(-1);
  const stale = await files.read('audit/periods', 'state.json');
  const chain = await openChain({ files, now: options.now });
  await chain.addBlock({ part: 3 });
  setTime(HOUR_MS * 2);
  const genuine = await new Checkpoints(files, chain, options).seal();
  const end = Math.max(...genuine.map((item) => item.end));
  assert.ok(end > JSON.parse(stale).cursor);
  await files.write('audit/periods', 'state.json', stale);
  await keys.rotate('cp');
  const rotated = new Checkpoints(files, chain, options);
  await chain.addBlock({ part: 4 });
  setTime(HOUR_MS * 3);
  const sealed = await rotated.seal();
  assert.ok(sealed.every((item) => item.signerVersion === 2));
  const [, rotation] = await chain.announcements('audit/periods');
  assert.equal(rotation.until, end);
  const reopened = await openChain({ files, now: options.now });
  const locked = { ...options, keyStore: new KeyStore(files) };
  const auditor = new Checkpoints(files, reopened, locked);
  await auditor.requireTail();
  const validation = await reopened.validate({ checkpoints: auditor });
  assert.equal(validation.valid, true);
});

test('a sealed floor names the anchor its blocks lead to', async () => {
  for (const isForgedFloor of [false, true]) {
    const sealed = await sealAcrossRotation();
    const { files, keys, chain, options, rotated } = sealed;
    sealed.setTime(EPOCH_MS * 6);
    const latest = (await rotated.seal(EPOCH_MS * 6)).at(-1);
    const [root, rotation] = await chain.announcements('audit/periods');
    assert.ok(latest.sealed.sequence >= rotation.sequence);
    const fork = await appendBlock(files, chain, { rotation: root.hash });
    const floor = isForgedFloor
      ? { ...latest.sealed, sequence: fork.block.sequence, hash: fork.hash }
      : latest.sealed;
    const retired = await keys.load('cp', { version: 1 });
    const { signature, prior, ...header } = latest;
    assert.ok(signature && prior);
    const body = {
      ...header,
      ...emptyEpoch,
      start: latest.end,
      end: latest.end + EPOCH_MS,
      previous: await hashCheckpoint(latest),
      sealed: { ...floor, rotation: root.hash },
      signerVersion: 1,
      signerTrust: root.hash,
    };
    await forgeLatest(files, body, retired.privateKey);
    const locked = { ...options, keyStore: new KeyStore(files) };
    const reopened = await openChain({ files });
    const auditor = new Checkpoints(files, reopened, locked);
    const message = isForgedFloor
      ? /Invalid rotation link/
      : /Sealed range names another anchor/;
    await assert.rejects(auditor.requireTail(), { code: 'EINVALID', message });
    // A running instance already knew the rotation the fork drops
    const withdrawn = { code: 'EINVALID', message: /Audit anchor withdrawn/ };
    await assert.rejects(rotated.latest(), withdrawn);
    await assert.rejects(rotated.requireTail(), withdrawn);
  }
});

// The instance verified its tail down to an early floor; another seal
// and pruning later leave only a marker of that floor
test('a confirmed floor stays confirmed after pruning', async () => {
  let time = 0;
  const now = () => time;
  const files = createMemoryFiles();
  const key = await generateKeys('sign');
  const signer = { keyId: 'cp', ...key };
  const options = { now, signer, epochMs: EPOCH_MS };
  const first = await openChain({ files, now });
  const floor = await first.addBlock({ part: 1 });
  time = EPOCH_MS * 2;
  await new Checkpoints(files, first, options).seal();
  const chain = await openChain({ files, now });
  const points = new Checkpoints(files, chain, options);
  await points.requireTail();
  time = EPOCH_MS * 3;
  await chain.addBlock({ part: 2 });
  time = DAY_MS * 2;
  await points.seal();
  const counts = await points.prune({ level: 'day', before: time });
  assert.ok(counts.blocks > 0);
  assert.equal((await chain.readBlock(floor)).pruned, true);
  const other = await openChain({ files, now });
  await new Checkpoints(files, other, options).requireTail();
  await other.addBlock({ part: 3 });
  await chain.addBlock({ part: 4 });
  assert.equal(await chain.latestRecord('absent'), null);
  assert.equal((await chain.head()).sequence, (await other.head()).sequence);
});

test('rotations stay verifiable after pruning', async () => {
  const sealed = await sealAcrossRotation();
  const { files, chain, options, rotated, newer } = sealed;
  for (let i = 0; i < 3; i++) await chain.addBlock({ part: 3 + i });
  const day = 24 * 3600 * 1000;
  sealed.setTime(day * 2);
  await rotated.seal(day * 2);
  const counts = await rotated.prune({ level: 'day', before: day * 2 });
  assert.ok(counts.blocks > 0);
  const blocks = [];
  for (const entry of await chain.announcements('audit/periods')) {
    blocks.push(await chain.readBlock(entry.hash));
  }
  assert.ok(blocks.every((block) => block.data.type === 'rotation'));
  // A bare chain cannot tell pruned blocks from deleted ones on its own
  const bare = await openChain({ files, now: options.now });
  const unverified = /verify a pruned chain with Checkpoints#requireTail/;
  await assert.rejects(bare.addBlock({ part: 8 }), unverified);
  const reopened = await openChain({ files, now: options.now });
  const auditor = new Checkpoints(files, reopened, {
    ...options,
    keyStore: new KeyStore(files),
  });
  await auditor.requireTail();
  const latest = await auditor.latest();
  assert.equal(latest.signerVersion, 2);
  const validation = await reopened.validate({ checkpoints: auditor });
  assert.equal(validation.valid, true);
  assert.equal(validation.detail, 'summarized');
  assert.ok(newer.length > 0);
  await reopened.addBlock({ part: 9 });
});

// The rotated publisher still serves what version 1 signed; a verifier
// pinned to version 1 accepts only that until it is given the new key
test('a pinned checkpoint key does not follow a rotation', async () => {
  const { keys, chain, rotated, older, newer } = await sealAcrossRotation();
  const { publicKey } = await keys.loadPublic('cp', { version: 1 });
  const issuer = { chain: chain.id, signer: 'cp', publicKey };
  const trusted = older.at(-1);
  const latest = newer.at(-1);
  const served = await rotated.next();
  assert.equal(served.signerVersion, 1);
  assert.equal(await verifyCheckpoint(served, issuer), true);
  assert.equal(await verifyCheckpoint(trusted, issuer), true);
  assert.equal(await verifyCheckpoint(latest, issuer), false);
  assert.equal(await compareAnchor(trusted, trusted, { publicKey }), 'same');
  const presented = await compareAnchor(trusted, latest, { publicKey });
  assert.equal(presented, 'unverifiable');
  const current = await keys.loadPublic('cp');
  const renewed = { ...issuer, publicKey: current.publicKey };
  assert.equal(await verifyCheckpoint(latest, renewed), true);
});
