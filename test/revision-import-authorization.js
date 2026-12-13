'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { open, createMemoryFiles, Permissions, registerStorage } = require('..');
const { Connection, createHost, ROUTES } = require('./utils/metacom.js');

const schema = { entities: { Doc: { strategy: 'versioned' } } };
const rights = { read: true, write: true };
const withDelete = [{ entity: 'Doc', ...rights, delete: true }];
const withoutDelete = [{ entity: 'Doc', ...rights }];
const sourceGrant = Permissions.local(withDelete);

// Every write and removal the storage makes after `watch` is called
const recordedDatabase = async (t) => {
  const raw = createMemoryFiles();
  const changes = [];
  let isWatching = false;
  const files = {
    ...raw,
    write(folder, ...args) {
      if (isWatching) changes.push(folder);
      return raw.write(folder, ...args);
    },
    remove(folder, ...args) {
      if (isWatching) changes.push(folder);
      return raw.remove(folder, ...args);
    },
  };
  const storage = await open({ files, schema });
  t.after(() => storage.close());
  const watch = () => {
    isWatching = true;
  };
  return { storage, changes, watch };
};

const deletedOffer = async (t) => {
  const source = await open({ memory: true, schema });
  t.after(() => source.close());
  const id = await source.insert({ value: 0 }, { entity: 'Doc' });
  await source.update(id, { value: 1 });
  await source.delete(id);
  const page = await source.sync.exportPage(null, { access: sourceGrant });
  const offer = page.records.find((message) => message.id === id);
  assert.equal(offer.deleted, true);
  const revisionNodes = (message, cursor, request) =>
    source.sync.revisionNodes(message, cursor, {
      access: sourceGrant,
      ...request,
    });
  return { source, offer, revisionNodes };
};

test('a deleted head needs the delete right before staging', async (t) => {
  const { offer, revisionNodes } = await deletedOffer(t);
  const { storage, changes, watch } = await recordedDatabase(t);
  watch();
  const denied = Permissions.local(withoutDelete);
  const options = { access: denied, revisionNodes };
  await assert.rejects(storage.sync.importPage([offer], options), {
    code: 'EACCESS',
  });
  assert.deepEqual(changes, []);
  const allowed = Permissions.local(withDelete);
  await storage.sync.importPage([offer], { access: allowed, revisionNodes });
  assert.equal(await storage.has(offer.id), false);
  assert.deepEqual(await storage.heads(offer.id), offer.heads);
});

test('the service route stages no deleted head without delete', async (t) => {
  const { source, offer } = await deletedOffer(t);
  const { storage, changes, watch } = await recordedDatabase(t);
  const units = {};
  const permissions = new Permissions();
  const host = createHost(units);
  const service = registerStorage(host, storage, {
    permissions,
    methods: ROUTES,
  });
  const socket = new Connection(units);
  socket.open();
  t.after(async () => {
    socket.close();
    await service.close();
  });
  await socket.load('globalstorage');
  const remote = socket.api.globalstorage;
  const token = permissions.grant(withoutDelete);
  const page = await source.sync.revisionNodes(offer, null, {
    access: sourceGrant,
  });
  watch();
  await assert.rejects(remote.importPage({ token, envelope: { offer } }), {
    code: 403,
  });
  const nodes = { nodes: page.nodes, depth: page.depth, more: false };
  await assert.rejects(remote.importPage({ token, envelope: nodes }), {
    code: 403,
  });
  assert.deepEqual(changes, []);
});
