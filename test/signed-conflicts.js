'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { open, createMemoryFiles, generateKeys } = require('..');
const { Permissions } = require('..');
const { sign } = require('../lib/crypto.js');
const { compareText } = require('../lib/format.js');
const { logicalRevision } = require('../lib/records.js');
const { exportAll, messageOf, nodesFrom } = require('./utils/pages.js');
const { shareDataKey } = require('./utils/keys.js');
const { Connection, serveStorage } = require('./utils/metacom.js');

const access = Permissions.local([{ read: true, write: true, delete: true }]);
const versioned = (options) => ({ strategy: 'versioned', ...options });
const schema = {
  entities: {
    Graph: versioned(),
    Snapshot: versioned({ sync: 'snapshot' }),
    SignedGraph: versioned({ sign: 'required' }),
    SignedSnapshot: versioned({ sign: 'required', sync: 'snapshot' }),
    SecretGraph: versioned({ sign: 'required', encrypt: 'data' }),
    SecretSnapshot: versioned({
      sign: 'required',
      sync: 'snapshot',
      encrypt: 'data',
    }),
  },
};
const OPTIONAL = ['Graph', 'Snapshot'];
const REQUIRED = ['SignedGraph', 'SignedSnapshot'];
const SECRET = ['SecretGraph', 'SecretSnapshot'];
const DENIED = { code: 'EACCESS' };

const signersFor = async (names) => {
  const signers = {};
  for (const keyId of names) {
    const keys = await generateKeys('sign');
    signers[keyId] = { keyId, ...keys };
  }
  return signers;
};

// Opens stores of named people; each signs with a key of his own
const people = async (t, ...names) => {
  const signers = await signersFor(names);
  const resolveSigner = (keyId) => signers[keyId]?.publicKey ?? null;
  const openStore = async (name, options) => {
    const signer = signers[name];
    const settings = { memory: true, schema, resolveSigner, signer };
    const db = await open({ ...settings, ...options });
    t.after(() => db.close());
    await shareDataKey(db);
    return db;
  };
  return openStore;
};

const receive = (from, to, records) => {
  const revisionNodes = nodesFrom(from, access);
  return to.sync.importPage(records, { access, revisionNodes });
};

const move = async (from, to) =>
  receive(from, to, await exportAll(from, access));

const signersOf = ({ proofs = [] }) =>
  proofs.map((part) => part.proof.keyId).sort();

const titlesOf = async (db, id) => {
  const { heads } = await db.conflict(id);
  return heads.map((head) => head.value.title).sort();
};

const resolveWith = async (db, id, title, sign = true) => {
  const { key } = await db.conflict(id);
  const value = { title, body: 'x' };
  return db.resolve(id, { key, strategy: 'manual', value, sign });
};

const source = { title: 'a', body: 'x' };

test('versions signed apart compete until one signs the choice', async (t) => {
  const openStore = await people(t, 'alice', 'bob');
  for (const entity of [...REQUIRED, ...SECRET]) {
    const raw = createMemoryFiles();
    const files = { ...raw, close: async () => {} };
    const alice = await openStore('alice');
    const bob = await openStore('bob', { memory: false, files });
    const hub = await openStore('hub');
    const id = await alice.insert(source, { entity });
    await move(alice, bob);
    await alice.update(id, { title: 'alice' });
    await bob.update(id, { title: 'bob' });
    await move(alice, hub);
    await move(bob, hub);
    await move(hub, alice);
    await move(hub, bob);
    await bob.close();
    const again = await openStore('bob', { memory: false, files: raw });
    for (const db of [alice, hub, again]) {
      assert.deepEqual(await titlesOf(db, id), ['alice', 'bob'], entity);
      const meta = await db.metadata(id);
      assert.equal(meta.proof, undefined, entity);
      assert.deepEqual(signersOf(meta), ['alice', 'bob'], entity);
    }
    const chosen = await resolveWith(again, id, 'both');
    assert.ok(chosen, entity);
    await move(again, hub);
    await move(hub, alice);
    for (const db of [alice, hub, again]) {
      assert.deepEqual(await db.get(id), { title: 'both', body: 'x' }, entity);
      const { proof, proofs } = await db.metadata(id);
      assert.equal(proof.keyId, 'bob', entity);
      assert.equal(proofs, undefined, entity);
    }
  }
});

test('an unsigned version competes with a signed one', async (t) => {
  const openStore = await people(t, 'alice');
  for (const entity of OPTIONAL) {
    const alice = await openStore('alice');
    const bob = await openStore('bob');
    const id = await alice.insert(source, { entity });
    await move(alice, bob);
    await alice.update(id, { title: 'alice' }, { sign: true });
    await bob.update(id, { title: 'bob' });
    await move(bob, alice);
    await move(alice, bob);
    for (const db of [alice, bob]) {
      assert.deepEqual(await titlesOf(db, id), ['alice', 'bob'], entity);
      assert.deepEqual(signersOf(await db.metadata(id)), ['alice'], entity);
    }
    // The record has a signature, so what decides it is signed
    await assert.rejects(resolveWith(bob, id, 'mine', false), DENIED);
    assert.ok(await resolveWith(alice, id, 'agreed', undefined));
    await move(alice, bob);
    assert.deepEqual(await bob.get(id), { title: 'agreed', body: 'x' });
    assert.equal((await bob.metadata(id)).proof.keyId, 'alice', entity);
  }
});

test('a signature names only the version of its signer', async (t) => {
  const openStore = await people(t, 'alice');
  for (const entity of OPTIONAL) {
    const alice = await openStore('alice');
    const bob = await openStore('bob');
    const id = await alice.insert(source, { entity });
    await move(alice, bob);
    // The edit of bob arrives while alice writes hers
    const { session: edit } = await alice.edit(id);
    await bob.update(id, { title: 'bob' });
    await move(bob, alice);
    const [his] = await bob.heads(id);
    const made = await alice.update(
      id,
      { title: 'alice' },
      { edit, sign: true },
    );
    assert.ok(made, entity);
    const { heads, proof, proofs } = await alice.metadata(id);
    const own = heads.filter((hash) => hash !== his);
    assert.equal(proof, undefined, entity);
    assert.deepEqual(
      proofs.map((part) => part.heads),
      [own],
      entity,
    );
    // So he goes on with his own, not knowing of the signature
    await bob.update(id, { title: 'bob again' });
    await move(bob, alice);
    const titles = await titlesOf(alice, id);
    assert.deepEqual(titles, ['alice', 'bob again'], entity);
  }
});

test('nothing unsigned replaces a signed version', async (t) => {
  const openStore = await people(t, 'alice');
  for (const entity of OPTIONAL) {
    const alice = await openStore('alice');
    const mallory = await openStore('mallory');
    const id = await alice.insert(source, { entity, sign: true });
    // Without the signature the record is open to writes that follow it
    const stolen = await messageOf(alice, id, access);
    delete stolen.proof;
    await receive(alice, mallory, [stolen]);
    await mallory.update(id, { title: 'forged' });
    const before = await alice.metadata(id);
    await assert.rejects(move(mallory, alice), DENIED, entity);
    assert.deepEqual(await alice.metadata(id), before, entity);
    // Nor beside another version
    const other = await openStore('other');
    await move(alice, other);
    const claim = await messageOf(mallory, id, access);
    await assert.rejects(receive(mallory, other, [claim]), DENIED, entity);
    assert.deepEqual(await other.heads(id), before.heads, entity);
  }
});

test('a signed choice passes with an unsigned version beside', async (t) => {
  const openStore = await people(t, 'alice', 'carol');
  for (const entity of OPTIONAL) {
    const alice = await openStore('alice');
    const bob = await openStore('bob');
    const carol = await openStore('carol');
    const late = await openStore('late');
    const id = await alice.insert(source, { entity });
    await move(alice, bob);
    await alice.update(id, { title: 'alice' }, { sign: true });
    await move(alice, carol);
    await move(alice, late);
    await carol.update(id, { title: 'carol' });
    await bob.update(id, { title: 'bob' });
    await move(bob, carol);
    // `late` holds the version of alice, which carol's signed one follows
    await move(carol, late);
    assert.deepEqual(await titlesOf(late, id), ['bob', 'carol'], entity);
    assert.deepEqual(signersOf(await late.metadata(id)), ['carol'], entity);
  }
});

test('signatures of competing versions are checked', async (t) => {
  const openStore = await people(t, 'alice', 'bob');
  for (const entity of REQUIRED) {
    const alice = await openStore('alice');
    const bob = await openStore('bob');
    const id = await alice.insert(source, { entity });
    await move(alice, bob);
    await alice.update(id, { title: 'alice' });
    await bob.update(id, { title: 'bob' });
    await move(alice, bob);
    const message = await messageOf(bob, id, access);
    const { proofs } = message;
    const [first, second] = proofs;
    const swapped = { ...first, heads: second.heads };
    const wrong = [
      undefined,
      null,
      [],
      {},
      [first],
      [first, first],
      [first, second, second],
      [swapped, second],
      [{ ...first, deleted: true }, second],
      [{ ...first, schema: 2 }, second],
      [{ ...first, extra: 1 }, second],
      [{ ...first, proof: null }, second],
    ];
    const fresh = await openStore('fresh');
    for (const parts of wrong) {
      const forged = { ...message, proofs: parts };
      const label = `${entity} ${JSON.stringify(parts)}`;
      await assert.rejects(receive(bob, fresh, [forged]), DENIED, label);
    }
    const both = { ...message, proof: first.proof };
    await assert.rejects(receive(bob, fresh, [both]), DENIED, entity);
    assert.equal(await fresh.has(id), false, entity);
    await receive(bob, fresh, [message]);
    assert.deepEqual(await titlesOf(fresh, id), ['alice', 'bob'], entity);
  }
});

test('a signature covers the same version of another alone', async (t) => {
  const openStore = await people(t, 'alice', 'bob', 'carol');
  for (const entity of ['Graph', 'SignedGraph']) {
    const alice = await openStore('alice');
    const bob = await openStore('bob');
    const carol = await openStore('carol');
    const hub = await openStore('hub');
    const id = await alice.insert(source, { entity, sign: true });
    await move(alice, bob);
    await move(alice, carol);
    const { session: edit } = await alice.edit(id);
    await bob.update(id, { title: 'done' });
    await carol.update(id, { title: 'carol' });
    const [same] = await bob.heads(id);
    const [other] = await carol.heads(id);
    await move(bob, alice);
    await move(carol, alice);
    await alice.update(id, { title: 'done' }, { edit, sign: true });
    const expected = [
      ['alice', [same]],
      ['bob', [same]],
      ['carol', [other]],
    ];
    const signed = async (db) => {
      const { proofs } = await db.metadata(id);
      return proofs
        .map((part) => [part.proof.keyId, part.heads])
        .sort(([a], [b]) => compareText(a, b));
    };
    assert.deepEqual(await signed(alice), expected, entity);
    // Every replica gets all three, in whatever order they come
    await move(bob, hub);
    await move(alice, hub);
    await move(carol, hub);
    await move(hub, bob);
    await move(bob, carol);
    for (const db of [hub, bob, carol]) {
      assert.deepEqual(await signed(db), expected, entity);
    }
    await resolveWith(bob, id, 'both');
    await move(bob, alice);
    assert.equal((await alice.metadata(id)).proof.keyId, 'bob', entity);
  }
});

test('two people sign one version that they made the same', async (t) => {
  const openStore = await people(t, 'alice', 'bob');
  const alice = await openStore('alice');
  const bob = await openStore('bob');
  const id = await alice.insert(source, { entity: 'SignedGraph' });
  await move(alice, bob);
  await alice.update(id, { title: 'done' });
  await bob.update(id, { title: 'done' });
  await move(alice, bob);
  await move(bob, alice);
  for (const db of [alice, bob]) {
    const meta = await db.metadata(id);
    assert.equal(meta.heads.length, 1);
    assert.deepEqual(signersOf(meta), ['alice', 'bob']);
    assert.deepEqual(await db.get(id), { title: 'done', body: 'x' });
  }
  const before = await bob.metadata(id);
  await move(alice, bob);
  assert.deepEqual(await bob.metadata(id), before);
  await bob.update(id, { title: 'next' });
  await move(bob, alice);
  assert.equal((await alice.metadata(id)).proof.keyId, 'bob');
});

// What a member with a key of his own can sign: `change` gets the only part
const craft = async (message, signer, change) => {
  const part = { heads: message.heads, schema: 1, deleted: false };
  const { proof } = message;
  part.proof = { ...proof, keyId: signer.keyId };
  change(part);
  const revision = await logicalRevision({ ...message, ...part });
  const { version, epoch, serial, parent } = part.proof;
  const data = [message.id, message.entity, message.scope, 'versioned'];
  data.push(part.schema, revision, part.deleted, part.heads);
  data.push(signer.keyId, version, epoch, serial, parent);
  const { privateKey } = signer;
  part.proof.signature = await sign(privateKey, 'gs:record-signature:1', data);
  const { proof: whole, ...rest } = message;
  assert.ok(whole);
  return { ...rest, proofs: [part] };
};

test('a crafted signature leaves the store of another open', async (t) => {
  const signers = await signersFor(['alice', 'mallory']);
  const resolveSigner = (keyId) => signers[keyId]?.publicKey ?? null;
  const bogus = Array.from({ length: 1023 }, (_, i) =>
    i.toString(16).padStart(64, '0'),
  );
  const naming = (count) => (part) => {
    part.heads = [...part.heads, ...bogus.slice(0, count)].sort();
  };
  const last = (part) => {
    part.proof.serial = Number.MAX_SAFE_INTEGER;
  };
  const crafts = [
    [naming(1023), false],
    [naming(16), false],
    [naming(15), true],
    [last, true],
  ];
  for (const entity of REQUIRED) {
    for (const [change, isTaken] of crafts) {
      const files = createMemoryFiles();
      const shared = { schema, resolveSigner };
      const settings = { ...shared, signer: signers.alice };
      const kept = { ...files, close: async () => {} };
      const alice = await open({ ...settings, files: kept });
      const mallory = await open({
        ...shared,
        memory: true,
        signer: signers.mallory,
      });
      t.after(() => mallory.close());
      const id = await alice.insert(source, { entity });
      await move(alice, mallory);
      const { session: edit } = await alice.edit(id);
      await mallory.update(id, { title: 'mallory' });
      const honest = await messageOf(mallory, id, access);
      const crafted = await craft(honest, signers.mallory, change);
      const receiving = receive(mallory, alice, [crafted]);
      if (isTaken) await receiving;
      else await assert.rejects(receiving, DENIED);
      await alice.update(id, { title: 'alice' }, { edit });
      const { heads } = await alice.metadata(id);
      assert.equal(heads.length, isTaken ? 2 : 1);
      // Her signature passes elsewhere, and her store opens again
      const peer = await open({ ...shared, memory: true });
      await move(alice, peer);
      assert.deepEqual(await peer.heads(id), heads);
      await peer.close();
      await alice.close();
      const again = await open({ ...settings, files });
      assert.deepEqual(await again.heads(id), heads);
      await again.close();
    }
  }
});

test('a store opens on a record nobody accepts any more', async (t) => {
  const keys = await generateKeys('sign');
  const signer = { keyId: 'alice', ...keys };
  const files = createMemoryFiles();
  const kept = { ...files, close: async () => {} };
  const settings = { schema, signer };
  const db = await open({ ...settings, files: kept });
  const other = await db.insert(source, { entity: 'Graph' });
  const id = await db.insert(source, { entity: 'SignedGraph' });
  await db.close();
  const resolveSigner = () => null;
  const again = await open({ ...settings, files, resolveSigner });
  t.after(() => again.close());
  assert.deepEqual(await again.get(other), source);
  await assert.rejects(again.get(id), DENIED);
  // Nor does it write what it would not read
  const entity = 'SignedGraph';
  await assert.rejects(again.insert(source, { entity }), DENIED);
});

// The message with the signature of `signer` beside the one it has
const joinSignature = async (message, signer) => {
  const { heads, schema, deleted, proof } = message;
  const crafted = await craft(message, signer, () => {});
  const own = { heads, schema, deleted, proof };
  return { ...crafted, proofs: [own, ...crafted.proofs] };
};

test('a signature that counts no more takes no version away', async (t) => {
  const entities = [...OPTIONAL, ...REQUIRED, ...SECRET];
  for (const entity of entities) {
    const signers = await signersFor(['alice', 'mallory']);
    const known = new Set(['alice', 'mallory']);
    const resolveSigner = (keyId) =>
      known.has(keyId) ? signers[keyId].publicKey : null;
    const settings = { schema, resolveSigner, signer: signers.alice };
    const files = createMemoryFiles();
    const kept = { ...files, close: async () => {} };
    const alice = await open({ ...settings, files: kept });
    await shareDataKey(alice);
    const id = await alice.insert(source, { entity, sign: true });
    const other = await alice.insert(source, { entity, sign: true });
    const honest = await messageOf(alice, id, access);
    const joined = await joinSignature(honest, signers.mallory);
    await receive(alice, alice, [joined]);
    assert.deepEqual(signersOf(await alice.metadata(id)), ['alice', 'mallory']);
    // One who does not know the key takes the version without its signature,
    // and nothing new when it comes again
    const strange = (keyId) =>
      keyId === 'alice' ? signers.alice.publicKey : null;
    const carol = await open({
      ...settings,
      memory: true,
      resolveSigner: strange,
    });
    t.after(() => carol.close());
    await shareDataKey(carol);
    await move(alice, carol);
    const taken = await carol.metadata(id);
    assert.equal(taken.proof.keyId, 'alice', entity);
    await move(alice, carol);
    assert.deepEqual(await carol.metadata(id), taken, entity);
    await alice.close();

    known.delete('mallory');
    const again = await open({ ...settings, files });
    t.after(() => again.close());
    assert.deepEqual(await again.get(id), source, entity);
    const { proof, proofs } = await again.metadata(id);
    assert.deepEqual([proof.keyId, proofs], ['alice', undefined], entity);
    const { items } = await again.query({ entity });
    assert.equal(items.length, 2, entity);
    assert.deepEqual(await again.validate(), { valid: true }, entity);
    const peer = await open({ ...settings, memory: true });
    t.after(() => peer.close());
    await shareDataKey(peer);
    await move(again, peer);
    assert.deepEqual(await peer.get(id), source, entity);
    await again.update(id, { title: 'b' });
    assert.equal((await again.metadata(id)).proof.keyId, 'alice', entity);
    assert.ok(await again.evict(other, { remoteAvailable: () => true }));
  }
});

test('a head without a signature that counts is refused', async (t) => {
  const openStore = await people(t, 'alice', 'mallory');
  for (const entity of REQUIRED) {
    const alice = await openStore('alice');
    const id = await alice.insert(source, { entity });
    const mallory = await openStore('mallory');
    await move(alice, mallory);
    await mallory.update(id, { title: 'mallory' });
    const bob = await openStore('alice', {
      resolveSigner: () => null,
    });
    await assert.rejects(move(mallory, bob), DENIED);
    // A signature of an accepted key has to be valid beside another too
    const honest = await messageOf(alice, id, access);
    const { mallory: signer } = await signersFor(['mallory']);
    const forged = await joinSignature(honest, signer);
    await assert.rejects(receive(alice, bob, [forged]), DENIED);
    await assert.rejects(receive(alice, mallory, [forged]), DENIED);
  }
});

test('evict clears the way for a version that counts', async (t) => {
  const signers = await signersFor(['alice', 'mallory']);
  const known = new Set(['alice', 'mallory']);
  const accept = (keyId) => signers[keyId]?.publicKey ?? null;
  for (const entity of [...REQUIRED, ...SECRET]) {
    known.add('mallory');
    const openAs = async (name, options = {}) => {
      const signer = signers[name];
      const settings = { memory: true, schema, resolveSigner: accept, signer };
      const db = await open({ ...settings, ...options });
      t.after(() => db.close());
      await shareDataKey(db);
      return db;
    };
    const node = await openAs('alice');
    const mallory = await openAs('mallory');
    const { units, permissions, service } = serveStorage(node);
    t.after(() => service.close());
    const attach = async (db) => {
      const socket = new Connection(units);
      socket.open();
      const token = permissions.grant([{ read: true, write: true }]);
      const options = { token, peer: 'node', mode: 'manual', access };
      await db.sync.attach(socket, options);
    };
    const id = await mallory.insert(source, { entity });
    await move(mallory, node);
    const files = createMemoryFiles();
    const resolveSigner = (keyId) => (known.has(keyId) ? accept(keyId) : null);
    const kept = { ...files, close: async () => {} };
    const settings = { memory: false, resolveSigner };
    const first = await openAs('alice', { ...settings, files: kept });
    await attach(first);
    await first.sync.sync();
    assert.deepEqual(await first.get(id), source, entity);
    await first.close();

    known.delete('mallory');
    await node.update(id, { title: 'alice' });
    const other = await node.insert(source, { entity });
    const device = await openAs('alice', { ...settings, files });
    // The refusal is listed, and the rest of the page comes
    await attach(device);
    await device.sync.sync();
    assert.deepEqual(await device.get(other), source, entity);
    const { items } = await device.sync.refused();
    const refusals = items.map((item) => [item.id, item.code, item.direction]);
    assert.deepEqual(refusals, [[id, 'EACCESS', 'pull']], entity);
    await assert.rejects(device.get(id), DENIED);
    assert.equal(await device.evict(id, { remoteAvailable: () => true }), true);
    await device.sync.retry();
    assert.equal((await device.get(id)).title, 'alice', entity);
    assert.deepEqual((await device.sync.refused()).items, [], entity);
    assert.deepEqual(await device.validate(), { valid: true }, entity);
  }
});

test('an authority has a last serial', async (t) => {
  const { alice: signer } = await signersFor(['alice']);
  const strategies = ['versioned', 'mutable'];
  for (const strategy of strategies) {
    const entity = 'Law';
    const settings = {
      memory: true,
      schema: { entities: { Law: { strategy, authority: 'alice' } } },
      resolveSigner: () => signer.publicKey,
      signer,
    };
    const alice = await open(settings);
    const second = await open(settings);
    t.after(() => Promise.all([alice.close(), second.close()]));
    const id = await alice.insert(source, { entity });
    const message = await messageOf(alice, id, access);
    const { version, epoch, parent } = message.proof;
    const serial = Number.MAX_SAFE_INTEGER;
    const { schema: number, revision, deleted, heads } = message;
    const data = [id, entity, message.scope, strategy, number, revision];
    data.push(deleted, heads, 'alice', version, epoch, serial, parent);
    const purpose = 'gs:record-signature:1';
    const signature = await sign(signer.privateKey, purpose, data);
    const proof = { ...message.proof, serial, signature };
    await receive(alice, second, [{ ...message, proof }]);
    const updating = second.update(id, { title: 'b' });
    await assert.rejects(updating, { code: 'ELIMIT' }, strategy);
    assert.deepEqual(await second.get(id), source, strategy);
  }
});

test('validation reports a signature that is not accepted', async (t) => {
  const signers = await signersFor(['alice', 'other']);
  const state = { publicKey: signers.alice.publicKey };
  const entities = {
    Mutable: { strategy: 'mutable', sign: 'required' },
    Immutable: { strategy: 'immutable', sign: 'required' },
    Graph: versioned({ sign: 'required' }),
    Free: { strategy: 'mutable' },
  };
  for (const entity of Object.keys(entities)) {
    state.publicKey = signers.alice.publicKey;
    const files = createMemoryFiles();
    const settings = {
      schema: { entities },
      resolveSigner: () => state.publicKey,
      signer: signers.alice,
    };
    const kept = { ...files, close: async () => {} };
    const db = await open({ ...settings, files: kept });
    const id = await db.insert(source, { entity, sign: true });
    assert.deepEqual(await db.validate(), { valid: true }, entity);
    await db.close();
    state.publicKey = signers.other.publicKey;
    const again = await open({ ...settings, files });
    t.after(() => again.close());
    const { valid, reason } = await again.validate();
    assert.equal(valid, false, entity);
    assert.ok(reason.includes(id), entity);
  }
});

test('validation names a collection that the schema lacks', async (t) => {
  const { alice: signer } = await signersFor(['alice']);
  const resolveSigner = () => signer.publicKey;
  for (const strategy of ['mutable', 'immutable', 'versioned']) {
    const files = createMemoryFiles();
    const kept = { ...files, close: async () => {} };
    const openWith = (name, options) => {
      const entities = { [name]: { strategy } };
      const settings = { schema: { entities }, resolveSigner, signer };
      return open({ ...settings, ...options });
    };
    const db = await openWith('Former', { files: kept });
    const id = await db.insert(source, { entity: 'Former', sign: true });
    await db.close();
    const again = await openWith('Present', { files });
    t.after(() => again.close());
    const reason = `Record ${id}: Unknown entity Former`;
    assert.deepEqual(await again.validate(), { valid: false, reason });
  }
});
