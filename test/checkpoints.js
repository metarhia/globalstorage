'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  open,
  Checkpoints,
  compareAnchor,
  verifyProof,
  openChain,
  createMemoryFiles,
  generateKeys,
} = require('..');
const {
  leafHash,
  merkleRoot,
  inclusionProof,
  verifyInclusion,
  periodOf,
} = require('../lib/checkpoints.js');

const hour = 3600000;

test('Merkle proofs bind unbalanced and singleton positions', async () => {
  const source = await Promise.all(
    Array.from({ length: 11 }, (_, index) =>
      leafHash('block', index.toString(16).padStart(64, '0')),
    ),
  );
  for (const length of [1, 2, 3, 7, 8, 11]) {
    const leaves = source.slice(0, length);
    const root = await merkleRoot(leaves);
    for (const [index, leaf] of leaves.entries()) {
      const path = await inclusionProof(leaves, index);
      const options = { leaf, path, root, size: leaves.length, index };
      assert.equal(await verifyInclusion(options), true);
      assert.equal(
        await verifyInclusion({ ...options, index: index + 1 }),
        false,
      );
      assert.equal(
        await verifyInclusion({ ...options, path: [...path, root] }),
        false,
      );
    }
  }
});

test('signed rollups preserve pinned and summarized blocks', async () => {
  let time = 0;
  const now = () => time;
  const files = createMemoryFiles();
  const signer = Object.assign({ keyId: 'host' }, await generateKeys('sign'));
  const chain = await openChain({ files, now, signer });
  const points = new Checkpoints(files, chain, {
    now,
    signer,
    epochMs: 300000,
  });
  const first = await chain.addBlock({ part: 1 });
  const second = await chain.addBlock({ part: 2 });
  time = 300001;
  await points.seal();
  const prior = await points.latest();
  await chain.addBlock({ part: 3 });
  time = 3600000;
  await points.seal();
  const hour = await points.read('hour', 0);
  const options = { publicKey: signer.publicKey };
  const proof = await points.proof(second);
  assert.equal(await verifyProof(proof, hour, options.publicKey), true);
  assert.equal(
    await verifyProof(
      { ...proof, leaf: { kind: 'block', hash: first } },
      hour,
      options.publicKey,
    ),
    false,
  );
  const next = await points.read('epoch', 300000);
  assert.equal(await compareAnchor(prior, next), 'unverifiable');
  assert.equal(await compareAnchor(prior, next, options), 'extends');
  assert.equal(await compareAnchor(next, prior, options), 'rollback');
  await points.prune({
    level: 'hour',
    before: time,
    pinned: [first],
  });
  assert.equal(
    await verifyProof(await points.proof(first), hour, options.publicKey),
    true,
  );
  assert.equal((await chain.readBlock(second)).pruned, true);
  assert.equal(
    (await chain.validate({ checkpoints: points })).detail,
    'summarized',
  );
  const marker = await chain.readBlock(second);
  assert.equal(
    await points.covers({ ...marker, sequence: marker.sequence + 1 }),
    false,
  );
});

test('child checkpoint receipts survive parent restart', async () => {
  let time = 0;
  const now = () => time;
  const files = createMemoryFiles();
  const make = async (folder) => {
    const signer = Object.assign({ keyId: folder }, await generateKeys('sign'));
    const chain = await openChain({ files, folder, now });
    const options = {
      folder: `${folder}/periods`,
      epochMs: 300000,
      signer,
      now,
    };
    return {
      signer,
      chain,
      options,
      points: new Checkpoints(files, chain, options),
    };
  };
  const child = await make('child');
  const host = await make('host');
  time = 300000;
  await child.points.seal();
  const original = await child.points.latest();
  const { publicKey } = child.signer;
  await assert.rejects(host.points.admit(original), { code: 'EUNTRUSTED' });
  await assert.rejects(host.points.admit(original, { publicKey, now: 0 }), {
    code: 'EINVALID',
  });
  const accepted = await host.points.admit(original, { publicKey });
  assert.equal(await host.points.receipt(accepted.hash), null);
  const reopened = new Checkpoints(files, host.chain, host.options);
  assert.deepEqual(await reopened.admit(original, { publicKey }), accepted);
  // Without the last admitted header, continuity cannot be checked
  const heads = 'host/periods/children';
  const name = `${original.chain}.json`;
  const saved = await files.read(heads, name);
  const { hash } = accepted;
  for (const broken of [{}, { epoch: { hash, start: 0 } }]) {
    await files.write(heads, name, JSON.stringify(broken));
    const fresh = new Checkpoints(files, host.chain, host.options);
    const later = await child.points.latest();
    await files.remove('host/periods/pending', `${hash}.json`);
    await assert.rejects(fresh.admit(later, { publicKey }), {
      code: 'ECORRUPT',
    });
  }
  await files.write(heads, name, saved);
  await new Checkpoints(files, host.chain, host.options).admit(original, {
    publicKey,
  });
  time += 300000;
  await reopened.seal();
  const proof = await reopened.receipt(accepted.hash);
  assert.equal(
    await verifyProof(proof, await reopened.latest(), host.signer.publicKey),
    true,
  );
  const mismatched = new Checkpoints(files, child.chain, {
    ...child.options,
    publicKey: host.signer.publicKey,
  });
  await assert.rejects(mismatched.seal(), { code: 'EUNTRUSTED' });
});

test('receipts bind the submitted leaf and pinned issuer', async (t) => {
  const {
    Permissions,
    registerStorage,
    verifyReceipt,
    verifyCheckpoint,
  } = require('..');
  const { Connection, createHost, ROUTES } = require('./utils/metacom.js');
  const parentSigner = Object.assign(
    { keyId: 'host' },
    await generateKeys('sign'),
  );
  const childSigner = Object.assign(
    { keyId: 'child' },
    await generateKeys('sign'),
  );
  const localFiles = createMemoryFiles();
  const child = await open({
    files: localFiles,
    audit: true,
    signer: childSigner,
  });
  const parent = await open({
    memory: true,
    audit: true,
    signer: parentSigner,
  });
  const localIdentity = {
    chain: child.chain.id,
    signer: childSigner.keyId,
    publicKey: childSigner.publicKey,
  };
  const parentIdentity = {
    chain: parent.chain.id,
    signer: parentSigner.keyId,
    publicKey: parentSigner.publicKey,
  };
  const units = {};
  const permissions = new Permissions();
  let who = localIdentity;
  const server = registerStorage(createHost(units), parent, {
    permissions,
    methods: ROUTES,
    resolveCheckpointKey: async () => who,
  });
  const socket = new Connection(units);
  socket.open();
  const localRights = Permissions.local([
    { read: true, entity: 'anchor', scope: 'audit' },
  ]);
  const grant = () =>
    permissions.grant([{ write: true, entity: 'anchor', scope: 'audit' }]);
  const options = {
    access: localRights,
    mode: 'manual',
    peer: 'node-a',
    anchorIssuer: parentIdentity,
  };
  t.after(async () => {
    await child.close();
    server.close();
    socket.close();
    await parent.close();
  });
  await child.seal(Date.now() + 300000);
  await child.sync.attach(socket, { ...options, token: grant() });
  who = { ...localIdentity, chain: parent.chain.id };
  await assert.rejects(child.sync.anchor());
  who = localIdentity;
  const accepted = await child.sync.anchor();
  assert.equal(accepted.proof, null);
  await child.sync.detach();
  await parent.seal(Date.now() + 300000);
  await child.sync.attach(socket, { ...options, token: grant() });
  const final = await child.sync.anchor();
  assert.equal(final.hash, accepted.hash);
  const { proof } = final;
  const trusted = proof.steps.at(-1).checkpoint;
  const commitment = await child.checkpoints.next();
  assert.equal(await verifyCheckpoint(trusted, parentIdentity), true);
  assert.equal(
    await verifyReceipt(commitment, proof, trusted, parentSigner.publicKey),
    true,
  );
  assert.equal(
    await verifyReceipt(commitment, proof, trusted, childSigner.publicKey),
    false,
  );
  assert.equal(
    await verifyReceipt(
      { ...commitment, count: commitment.count + 1 },
      proof,
      trusted,
      parentSigner.publicKey,
    ),
    false,
  );
  await child.sync.detach();
  await child.sync.attach(socket, {
    ...options,
    token: grant(),
    anchorIssuer: { ...parentIdentity, publicKey: childSigner.publicKey },
  });
  await assert.rejects(
    child.sync.anchor(),
    /Invalid checkpoint inclusion receipt/,
  );
});

test('dense epochs seal in scan pages and prune their trees', async () => {
  let time = 0;
  const now = () => time;
  const signer = Object.assign({ keyId: 'node' }, await generateKeys('sign'));
  const files = createMemoryFiles();
  const chain = await openChain({ files, now });
  const points = new Checkpoints(files, chain, { signer, now });
  const rows = [(await chain.head()).hash];
  for (let i = 0; i < 320; i++) {
    time = i * 1000;
    rows.push(await chain.addBlock(i));
  }
  time = 300000;
  const [epoch] = await points.seal();
  assert.equal(epoch.first, 0);
  assert.equal(epoch.last, 300);
  const leaves = rows.slice(0, 301).map((hash) => leafHash('block', hash));
  assert.equal(epoch.root, await merkleRoot(await Promise.all(leaves)));
  assert.equal(await points.proof(rows.at(-1)), null);
  time = 3600000;
  await points.seal();
  const top = await points.read('hour', 0);
  for (const index of [0, 255, 256, 300, 320]) {
    const proof = await points.proof(rows[index]);
    assert.equal(await verifyProof(proof, top, signer.publicKey), true);
  }
  assert.deepEqual(await files.list('audit/periods/scan'), []);
  const tree = 'audit/periods/epoch/0/0.tree';
  assert.notDeepEqual(await files.list(tree), []);
  await points.prune({ level: 'hour', before: time });
  assert.deepEqual(await files.list(tree), []);
});

test('reconnect verifies missed periods', async (t) => {
  const { Permissions, registerStorage, verifyCheckpoint } = require('..');
  const { Connection, createHost, ROUTES } = require('./utils/metacom.js');
  t.mock.timers.enable({ apis: ['Date'], now: 0 });
  const epoch = 300000;
  const signer = Object.assign({ keyId: 'host' }, await generateKeys('sign'));
  const parent = await open({ memory: true, signer, audit: true });
  const guest = await open({ memory: true });
  const issuer = {
    chain: parent.chain.id,
    signer: signer.keyId,
    publicKey: signer.publicKey,
  };
  const rules = [{ read: true }];
  const permissions = new Permissions();
  const units = {};
  const server = registerStorage(createHost(units), parent, {
    permissions,
    methods: ROUTES,
  });
  const channel = new Connection(units);
  channel.open();
  const unanchored = {
    peer: 'parent',
    mode: 'manual',
    policyId: 'stable',
    access: Permissions.local(rules),
  };
  const verifyAnchor = (header) => verifyCheckpoint(header, issuer);
  const uncompared = { ...unanchored, verifyAnchor };
  const options = { ...uncompared, checkpointKey: signer.publicKey };
  const attach = () =>
    guest.sync.attach(channel, { ...options, token: permissions.grant(rules) });
  t.after(async () => {
    await guest.close();
    server.close();
    channel.close();
    await parent.close();
  });
  await parent.audit({ sample: 0 });
  t.mock.timers.setTime(epoch);
  await parent.seal();
  const trusted = await parent.checkpoints.latest();
  await assert.rejects(
    guest.sync.attach(channel, {
      ...uncompared,
      token: permissions.grant(rules),
    }),
    { message: /compareAnchor or checkpointKey/ },
  );
  await guest.sync.attach(channel, {
    ...unanchored,
    token: permissions.grant(rules),
  });
  assert.equal(guest.sync.state.reason, 'unverified');
  await guest.sync.detach();
  await attach();
  await guest.sync.sync();
  await guest.sync.detach();
  for (let i = 1; i <= 4; i++) {
    await parent.audit({ sample: i });
    t.mock.timers.setTime((i + 1) * epoch);
    await parent.seal();
  }
  const next = await parent.checkpoints.latest();
  const base = { publicKey: signer.publicKey };
  const evidence = await parent.checkpoints.continuity(trusted, next);
  assert.equal(await compareAnchor(trusted, next, base), 'unverifiable');
  assert.equal(
    await compareAnchor(trusted, next, { ...base, evidence }),
    'extends',
  );
  const [binding] = Object.values(units);
  const boundary = binding.boundary;
  binding.boundary = async (...args) => {
    const packet = await boundary(...args);
    return {
      ...packet,
      evidence: packet.evidence.map((header) => ({
        ...header,
        signature: 'AAAA',
      })),
    };
  };
  await attach();
  assert.equal(guest.sync.state.status, 'suspended');
  assert.equal(guest.sync.state.reason, 'unverified');
  await guest.sync.detach();
  binding.boundary = boundary;
  await attach();
  assert.equal(guest.sync.state.status, 'active');
  await guest.sync.detach();
  t.mock.timers.setTime(3600000);
  await parent.seal();
  const upper = await parent.checkpoints.read('hour', 0);
  await parent.checkpoints.prune({ level: 'hour', before: 3600000 });
  assert.equal(await parent.checkpoints.read('epoch', trusted.start), null);
  const cover = await parent.checkpoints.continuity(trusted, upper);
  assert.equal(
    await compareAnchor(trusted, upper, { ...base, evidence: cover }),
    'extends',
  );
  assert.equal(await compareAnchor(trusted, upper, base), 'unverifiable');
});

test('calendar rollups cover leap day and year boundaries', async () => {
  let time = Date.UTC(2024, 1, 29, 23, 59);
  const now = () => time;
  const files = createMemoryFiles();
  const key = await generateKeys('sign');
  const signer = { ...key, keyId: 'calendar' };
  const chain = await openChain({ files, now });
  const points = new Checkpoints(files, chain, { signer, now });
  const hash = await chain.addBlock({ date: 'leap day' });
  time = Date.UTC(2025, 0, 1);
  await points.seal();
  const year = await points.read('year', Date.UTC(2024, 0, 1));
  const february = await points.read('month', Date.UTC(2024, 1, 1));
  assert.equal(february.children.length, 29);
  assert.equal(year.children.length, 12);
  assert.equal(year.end, time);
  assert.equal(periodOf('month', Date.UTC(2024, 1, 29)).end, february.end);
  const proof = await points.proof(hash);
  assert.equal(await verifyProof(proof, year, signer.publicKey), true);
  const bad = structuredClone(proof);
  bad.steps[0].path[0] = '0'.repeat(64);
  assert.equal(await verifyProof(bad, year, signer.publicKey), false);
});

test('storage pruning retains proofs for current audited records', async () => {
  const db = await open({
    memory: true,
    schema: { entities: { Note: { fields: {}, audit: true } } },
  });
  try {
    const id = await db.insert({ count: 1 }, { entity: 'Note' });
    const old = (await db.metadata(id)).audit;
    await db.update(id, { count: 2 });
    const current = (await db.metadata(id)).audit;
    await db.audit({ event: 'later' });
    const end = periodOf('hour', Date.now()).end;
    await db.seal(end);
    const top = await db.checkpoints.read('hour', end - hour);
    await db.checkpoints.prune({ level: 'hour', before: end });
    assert.equal((await db.chain.readBlock(old)).pruned, true);
    assert.equal((await db.chain.readBlock(current)).data.id, id);
    const proof = await db.checkpoints.proof(current);
    assert.equal(proof.leaf.hash, current);
    const { publicKey } = await db.keys.load('audit-checkpoint');
    assert.equal(await verifyProof(proof, top, publicKey), true);
  } finally {
    await db.close();
  }
});
