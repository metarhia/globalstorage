'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { open, createMemoryFiles, generateKeys } = require('..');
const { Permissions, SmartContract } = require('..');
const { exportAll } = require('./utils/pages.js');

const access = Permissions.local([{ read: true, write: true, delete: true }]);
const versioned = (options) => ({ strategy: 'versioned', ...options });
const entities = {
  Page: versioned(),
  Kept: versioned({ conflicts: 'keep-both' }),
  Custom: versioned({ conflicts: { custom: 'left' } }),
  Doc: versioned({ sync: 'snapshot' }),
  Signed: versioned({ sign: 'required' }),
};

const createSigner = async (keyId = 'alice') => {
  const keys = await generateKeys('sign');
  return { keyId, ...keys };
};

const resolvers = { left: ({ heads }) => ({ value: heads[0].value }) };
const schema = { entities };

const openStorage = async (t, options) => {
  const db = await open({ memory: true, schema, resolvers, ...options });
  t.after(() => db.close());
  return db;
};

const openSigning = async (t) => {
  const signer = await createSigner();
  return openStorage(t, { signer });
};

// The states of the heads, in the order of their titles
const versionsOf = async (db, id) => {
  const { heads } = await db.conflict(id);
  const values = heads.map((head) => head.value);
  return values.toSorted((a, b) => a.title.localeCompare(b.title));
};

const source = { title: 'a', body: 'x' };
const foreign = { title: 'a', body: 'y' };
const provided = { title: 'b', body: 'x' };

// A session opened on `source`, a change of the body that its user has not
// seen, and the session's own title written with `options`
const branch = async (db, entity, options) => {
  const id = await db.insert(source, { entity });
  const session = await db.edit(id);
  await db.update(id, { body: 'y' });
  const edit = session.session;
  await db.update(id, { title: 'b' }, { edit, ...options });
  return { id, session };
};

const assertUnjoined = async (db, id, versions = [foreign, provided]) => {
  const meta = await db.metadata(id);
  assert.equal(meta.heads.length, 2);
  assert.ok(meta.proofs.length > 0);
  assert.deepEqual(await versionsOf(db, id), versions);
};

test('a signed edit is not merged with an unseen one', async (t) => {
  const db = await openSigning(t);
  for (const entity of ['Page', 'Custom', 'Doc', 'Kept']) {
    const { id } = await branch(db, entity, { sign: true });
    await assertUnjoined(db, id);
  }
  const required = await branch(db, 'Signed');
  await assertUnjoined(db, required.id);
  // The same edits without a signature are merged as before
  const { id } = await branch(db, 'Page');
  assert.deepEqual(await db.get(id), { title: 'b', body: 'y' });
  assert.ok(!(await db.metadata(id)).proof);
});

test('a record signed before keeps later edits apart', async (t) => {
  const db = await openSigning(t);
  const id = await db.insert(source, { entity: 'Page', sign: true });
  const session = await db.edit(id);
  await db.update(id, { body: 'y' });
  await db.update(id, { title: 'b' }, { edit: session.session });
  await assertUnjoined(db, id);
});

test('identical signed edits stay two versions', async (t) => {
  const db = await openSigning(t);
  const id = await db.insert(source, { entity: 'Doc' });
  const session = await db.edit(id);
  await db.update(id, { title: 'b' });
  const options = { edit: session.session, sign: true };
  await db.update(id, { title: 'b' }, options);
  await assertUnjoined(db, id, [provided, provided]);
});

test('who resolves a conflict signs the result', async (t) => {
  const signer = await createSigner();
  const db = await openStorage(t, { signer });
  const signed = await branch(db, 'Page', { sign: true });
  const { key } = await db.conflict(signed.id);
  const value = { title: 'b', body: 'z' };
  await db.resolve(signed.id, { key, strategy: 'manual', value });
  assert.deepEqual(await db.get(signed.id), value);
  assert.equal((await db.metadata(signed.id)).proof.keyId, 'alice');
  // Without a signature on the record the resolver asks for one
  const id = await db.insert(source, { entity: 'Kept' });
  const session = await db.edit(id);
  await db.update(id, { body: 'y' });
  await db.update(id, { title: 'b' }, { edit: session.session });
  assert.ok(!(await db.metadata(id)).proof);
  const kept = await db.conflict(id);
  const options = { key: kept.key, strategy: 'automatic', sign: true };
  await db.resolve(id, options);
  assert.deepEqual(await db.get(id), { title: 'b', body: 'y' });
  assert.equal((await db.metadata(id)).proof.keyId, 'alice');
});

test('a signature leaves out what an earlier save merged', async (t) => {
  const db = await openSigning(t);
  for (const entity of ['Page', 'Doc']) {
    const { id, session } = await branch(db, entity);
    const edit = session.session;
    const joined = { title: 'b', body: 'y' };
    assert.deepEqual(await db.get(id), joined);
    // Saves without a signature go on from the merge
    await db.update(id, { note: 'n' }, { edit });
    assert.deepEqual(await db.get(id), { ...joined, note: 'n' });
    await db.update(id, { title: 'c' }, { edit, sign: true });
    const versions = [
      { ...joined, note: 'n' },
      { title: 'c', body: 'x' },
    ];
    await assertUnjoined(db, id, versions);
    // The session goes on from its signed version
    await db.update(id, { title: 'd' }, { edit, sign: true });
    versions[1].title = 'd';
    await assertUnjoined(db, id, versions);
  }
});

test('compaction keeps the version a session signs from', async (t) => {
  const db = await openSigning(t);
  const { id, session } = await branch(db, 'Page');
  const edit = session.session;
  await db.update(id, { note: 'n' });
  await db.compact(id);
  await db.update(id, { title: 'c' }, { edit, sign: true });
  const merged = { title: 'b', body: 'y', note: 'n' };
  await assertUnjoined(db, id, [merged, { title: 'c', body: 'x' }]);
});

// The session file fails after the commit, as in a crash right after it:
// the frontier alone tells the next open what the save merged
test('a restart remembers what an earlier save merged', async (t) => {
  for (const isTorn of [false, true]) {
    const files = createMemoryFiles();
    // The files outlive the storage, as a disk does
    files.close = async () => {};
    const signer = await createSigner();
    const options = { files, schema, resolvers, signer };
    const first = await open(options);
    const id = await first.insert(source, { entity: 'Page' });
    const { session: edit } = await first.edit(id);
    await first.update(id, { body: 'y' });
    const { write } = files;
    if (isTorn) {
      files.write = async (folder, ...args) => {
        if (folder === 'edits') throw new Error('No space');
        return write.call(files, folder, ...args);
      };
      first.on('error', () => {});
    }
    await first.update(id, { title: 'b' }, { edit });
    files.write = write;
    await first.close();
    const db = await openStorage(t, options);
    assert.deepEqual(await db.get(id), { title: 'b', body: 'y' });
    await db.update(id, { title: 'c' }, { edit, sign: true });
    const versions = [
      { title: 'b', body: 'y' },
      { title: 'c', body: 'x' },
    ];
    await assertUnjoined(db, id, versions);
  }
});

test('a view signs the version it shows', async (t) => {
  const db = await openSigning(t);
  const id = await db.insert(source, { entity: 'Signed' });
  const view = await db.record(id);
  t.after(() => view.dispose());
  view.title = 'b';
  await db.update(id, { body: 'y' });
  await view.save();
  await assertUnjoined(db, id);
});

test('a view signs what an earlier save merged once it is shown', async (t) => {
  const db = await openSigning(t);
  const id = await db.insert(source, { entity: 'Page' });
  const view = await db.record(id);
  t.after(() => view.dispose());
  view.title = 'b';
  await db.update(id, { body: 'y' });
  await view.save();
  assert.deepEqual(view.data(), { title: 'b', body: 'y' });
  await db.update(id, { note: 'n' }, { sign: true });
  await view.refresh();
  view.title = 'c';
  await view.save();
  assert.deepEqual(await db.get(id), { title: 'c', body: 'y', note: 'n' });
  assert.ok((await db.metadata(id)).proof);
});

test('a signed conflict is not merged by an unsigned offer', async (t) => {
  const signer = await createSigner();
  const db = await openStorage(t, { signer });
  const { id } = await branch(db, 'Doc', { sign: true });
  const before = await db.metadata(id);
  const offered = await exportAll(db, access);
  assert.equal(offered.length, 1);
  offered[0].proof = null;
  await db.sync.importPage(offered, { access });
  assert.deepEqual(await db.metadata(id), before);
});

test('a contract does not decide a signed conflict', async (t) => {
  const db = await openSigning(t);
  const { id: target } = await branch(db, 'Page', { sign: true });
  const code = async () => ({ title: 'made' });
  const definition = { name: 'titles', version: 1 };
  const hash = await SmartContract.save(db, code, definition);
  const contract = await SmartContract.load(db, hash);
  const running = contract.execute(db, { target });
  await assert.rejects(running, { code: 'ECONFLICT' });
  await assertUnjoined(db, target);
});

test('an update never starts from nothing', async (t) => {
  const db = await openSigning(t);
  const refused = { code: 'ECONFLICT' };
  for (const entity of ['Page', 'Kept', 'Doc', 'Signed']) {
    for (const sign of [false, true]) {
      const { id } = await branch(db, entity, { sign: true });
      const before = await db.metadata(id);
      const parents = before.heads;
      const { session: edit } = await db.edit(id);
      for (const way of [{ edit }, { parents }, {}]) {
        const label = `${entity} ${sign} ${Object.keys(way)}`;
        const options = { ...way, sign };
        const changing = db.update(id, { title: 'c' }, options);
        await assert.rejects(changing, refused, label);
        const command = { op: 'update', id, data: { title: 'c' }, options };
        await assert.rejects(db.mutate([command]), refused, label);
      }
      assert.deepEqual(await db.metadata(id), before, entity);
      // A named version or a whole value says what the result holds
      const [left] = parents;
      await db.update(id, { note: 'n' }, { parents: [left], sign: true });
      const values = await versionsOf(db, id);
      const noted = values.find((value) => value.note === 'n');
      assert.ok(noted.title && noted.body, entity);
      const heads = await db.heads(id);
      const whole = { title: 'all', body: 'z' };
      await db.set(id, whole, { parents: heads, sign: true });
      assert.deepEqual(await db.get(id), whole, entity);
    }
  }
});

test('an update on a base without a value is refused', async (t) => {
  const db = await openStorage(t);
  const refused = { code: 'ECONFLICT' };
  // The record did not exist when the session began
  const id = 'later';
  const { session: edit } = await db.edit(id, { entity: 'Page' });
  await db.insert(source, { id, entity: 'Page' });
  await assert.rejects(db.update(id, { title: 'b' }, { edit }), refused);
  assert.deepEqual(await db.get(id), source);
  // One of its versions is a deletion
  const root = await db.heads(id);
  await db.update(id, { title: 'b' });
  await db.delete(id, { parents: root });
  const { heads } = await db.conflict(id);
  const deletion = heads.find((head) => head.deleted);
  const parents = [deletion.revision];
  await assert.rejects(db.update(id, { title: 'c' }, { parents }), refused);
  assert.equal((await db.heads(id)).length, 2);
});
