'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { open, registerStorage } = require('..');
const { Permissions, DataReader, SmartContract } = require('..');
const { Connection, createHost, ROUTES } = require('./utils/metacom.js');

const rules = [{ read: true, write: true, delete: true }];
const local = Permissions.local(rules);
const schema = {
  entities: { Note: {}, Message: { strategy: 'log' } },
};
const FLAGS = ['hasReadFilter', 'hasValidator'];

const openStorage = async (t) => {
  const db = await open({ memory: true, schema });
  t.after(() => db.close());
  return db;
};

// An access object of an application without one of the fields
const without = (name) => {
  const access = { ...local, canRead: async () => false };
  delete access[name];
  const message = `Access object needs a boolean ${name}`;
  return { access, error: { name: 'TypeError', message } };
};

test('an access object says whether it filters and validates', async (t) => {
  const db = await openStorage(t);
  await db.insert({ text: 'a' }, { entity: 'Note' });
  const log = db.entryLog('Message', 'room');
  const copy = db.entryCopy('Message', 'other');
  await log.append({ operation: '1', content: 'secret' });
  const code = async () => ({});
  const definition = { name: 'none', version: 1 };
  const hash = await SmartContract.save(db, code, definition);
  const { generation } = db;
  for (const name of FLAGS) {
    const { access, error } = without(name);
    const item = { operation: '2', content: 'b' };
    const offer = { id: 'x', revision: '0'.repeat(64) };
    const uses = [
      () => log.read({ access }),
      () => log.head({ access }),
      () => log.find('1', { access }),
      () => log.append(item, { access }),
      () => copy.read({ access }),
      () => db.sync.exportPage(null, { access }),
      () => db.sync.importPage([], { access }),
      () => db.sync.revisionNodes(offer, null, { access }),
      () => db.sync.attach({}, { access, token: 'x', peer: 'node' }),
      () => SmartContract.load(db, hash, { access }),
      async () => new DataReader(db, { access }),
    ];
    for (const use of uses) await assert.rejects(use, error, `${use}`);
  }
  assert.equal(db.generation, generation);
  assert.equal((await log.head()).seq, 1);
});

test('entry lists refuse an access object with a filter', async (t) => {
  const db = await openStorage(t);
  const log = db.entryLog('Message', 'room');
  await log.append({ operation: '1', content: 'a' });
  for (const name of FLAGS) {
    const access = { ...local, [name]: true };
    const refusal = {
      code: 'EACCESS',
      message: 'Entry lists take no grant with filter or validate',
    };
    await assert.rejects(log.read({ access }), refusal);
  }
  const access = { ...local, hasReadFilter: false, hasValidator: false };
  assert.equal((await log.read({ access })).entries.length, 1);
});

// The host may have permissions of its own: `use` gives the access object
test('storage routes check the access object of a grant', async (t) => {
  const db = await openStorage(t);
  const units = {};
  let access = null;
  const permissions = { use: () => access };
  const options = { permissions, methods: ROUTES };
  const service = registerStorage(createHost(units), db, options);
  t.after(() => service.close());
  const socket = new Connection(units);
  socket.open();
  t.after(() => socket.close());
  await socket.load('globalstorage');
  const { boundary } = socket.api.globalstorage;
  for (const name of FLAGS) {
    ({ access } = without(name));
    await assert.rejects(boundary({ token: 'x' }));
  }
  access = { ...local, token: 'x' };
  assert.equal((await boundary({ token: 'x' })).replica, db.replica);
});
