'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { open, Permissions, registerStorage } = require('..');
const { Connection, createHost, ROUTES } = require('./utils/metacom.js');
const { recordedDatabase } = require('./utils/recorded.js');

const schema = {
  entities: {
    Note: { strategy: 'immutable' },
    Doc: { strategy: 'versioned' },
    Memo: {},
  },
};
const general = [{ read: true, write: true, delete: true }];
const binaryOnly = [
  { namespace: 'media', read: true, write: true, delete: true },
];
const recordOnly = [{ entity: 'Note', read: true, write: true, delete: true }];
const sourceGrant = Permissions.local(general);

// Record messages that also carry the fields of a binary reference
const disguisedRecords = async (t) => {
  const source = await open({ memory: true, schema });
  t.after(() => source.close());
  const draft = await source.binary.open({ namespace: 'media' });
  await draft.write(new Uint8Array([1, 2, 3]), 0);
  const ref = await draft.seal();
  await draft.close();
  const note = await source.insert({ text: 'note' }, { entity: 'Note' });
  const doc = await source.insert({ value: 0 }, { entity: 'Doc' });
  await source.update(doc, { value: 1 });
  const memo = await source.insert({ text: 'memo' }, { entity: 'Memo' });
  const page = await source.sync.exportPage(null, { access: sourceGrant });
  const binaryFields = {
    namespace: ref.namespace,
    hash: ref.hash,
    digest: ref.digest,
  };
  const disguise = (id) => {
    const record = page.records.find((message) => message.id === id);
    return { ...record, ...binaryFields };
  };
  const revisionNodes = (offer, cursor, request) =>
    source.sync.revisionNodes(offer, cursor, {
      access: sourceGrant,
      ...request,
    });
  const immutable = disguise(note);
  const offer = disguise(doc);
  const mutable = disguise(memo);
  return { source, ref, immutable, offer, mutable, revisionNodes };
};

const serve = (storage) => {
  const units = {};
  const permissions = new Permissions();
  const host = createHost(units);
  const service = registerStorage(host, storage, {
    permissions,
    methods: ROUTES,
  });
  const socket = new Connection(units);
  socket.open();
  const api = async (rules) => {
    await socket.load('globalstorage');
    const token = permissions.grant(rules);
    const unit = socket.api.globalstorage;
    const call = (method, args) => unit[method]({ token, ...args });
    return call;
  };
  const close = async () => {
    socket.close();
    await service.close();
  };
  return { api, close };
};

test('record checks ignore binary fields of the resource', () => {
  const ref = { namespace: 'media', hash: 'sha256', digest: 'a'.repeat(64) };
  const record = { id: 'x', entity: 'Note', scope: 'global', ...ref };
  const binaryAccess = Permissions.local(binaryOnly);
  assert.equal(binaryAccess.permit('write', record, {}), false);
  assert.throws(() => binaryAccess.assert('write', record, {}), {
    code: 'EACCESS',
  });
  assert.equal(binaryAccess.allowHistory(record), false);
  const generalAccess = Permissions.local(general);
  assert.equal(generalAccess.permit('write', record, {}), true);
});

test('a grant names only its categories: no sync right', async (t) => {
  const invalid = { name: 'TypeError', message: /Unsupported or invalid/ };
  const permissions = new Permissions();
  for (const sync of [true, false, undefined, 'yes']) {
    const rules = [{ read: true, sync }];
    assert.throws(() => Permissions.local(rules), invalid);
    assert.throws(() => permissions.grant(rules), invalid);
  }
  const { immutable, ref } = await disguisedRecords(t);
  const record = { id: immutable.id, entity: 'Note', scope: 'global' };
  const reader = Permissions.local([{ read: true }]);
  assert.equal(reader.permit('read', record), true);
  assert.equal(reader.permit('write', record, {}), false);
  assert.equal(reader.permit('delete', record), false);
  await reader.binary('read', ref);
  await assert.rejects(reader.binary('write', ref), { code: 'EACCESS' });
  const { storage } = await recordedDatabase(t, schema);
  await assert.rejects(
    storage.sync.importPage([immutable], { access: reader }),
    {
      code: 'EACCESS',
    },
  );
  const writer = Permissions.local([{ entity: 'Note', write: true }]);
  await storage.sync.importPage([immutable], { access: writer });
  assert.deepEqual(await storage.get(immutable.id), { text: 'note' });
});

test('binary-only grant cannot import disguised records', async (t) => {
  const { immutable, offer, revisionNodes } = await disguisedRecords(t);
  const { storage, changes, watch } = await recordedDatabase(t, schema);
  const access = Permissions.local(binaryOnly);
  watch();
  await assert.rejects(storage.sync.importPage([immutable], { access }), {
    code: 'EACCESS',
  });
  const options = { access, revisionNodes };
  await assert.rejects(storage.sync.importPage([offer], options), {
    code: 'EACCESS',
  });
  assert.deepEqual(changes, []);
  assert.equal(await storage.get(immutable.id), null);
  assert.equal(await storage.get(offer.id), null);
});

test('record-only grant cannot use binaries', async (t) => {
  const { ref } = await disguisedRecords(t);
  const access = Permissions.local(recordOnly);
  await assert.rejects(access.binary('read', ref), { code: 'EACCESS' });
  await assert.rejects(access.binary('write', ref), { code: 'EACCESS' });
});

test('general grant covers records and binaries', async (t) => {
  const { immutable, offer, ref, revisionNodes } = await disguisedRecords(t);
  const { storage } = await recordedDatabase(t, schema);
  const seen = [];
  const access = Permissions.local(general, {
    validate(meta) {
      seen.push(Object.keys(meta).sort());
      return true;
    },
  });
  await access.binary('read', ref);
  await access.binary('write', ref);
  const options = { access, revisionNodes };
  await storage.sync.importPage([immutable, offer], options);
  assert.deepEqual(await storage.get(immutable.id), { text: 'note' });
  assert.deepEqual(await storage.get(offer.id), { value: 1 });
  assert.ok(seen.length > 0);
  for (const keys of seen) {
    for (const field of ['namespace', 'hash', 'digest', 'state', 'kind']) {
      assert.equal(keys.includes(field), false);
    }
  }
});

test('service route keeps record and binary grants apart', async (t) => {
  const { source, immutable, offer, ref } = await disguisedRecords(t);
  const { storage, changes, watch } = await recordedDatabase(t, schema);
  const server = serve(storage);
  t.after(() => server.close());
  const draft = await storage.binary.open({ namespace: 'media' });
  await draft.write(new Uint8Array([1, 2, 3]), 0);
  assert.deepEqual(await draft.seal(), ref);
  await draft.close();

  const binaryCall = await server.api(binaryOnly);
  assert.equal((await binaryCall('manifest', { reference: ref })).size, 3);
  const page = await source.sync.revisionNodes(offer, null, {
    access: sourceGrant,
  });
  watch();
  // A record the grant does not cover is named in the answer, not stored
  const refusal = { code: 'EACCESS', message: 'Access denied' };
  const pushed = await binaryCall('importPage', { envelope: [immutable] });
  assert.deepEqual(pushed.refused, [{ id: immutable.id, ...refusal }]);
  const offered = await binaryCall('importPage', { envelope: { offer } });
  assert.deepEqual(offered.progress.refused, refusal);
  const nodes = { nodes: page.nodes, depth: page.depth, more: false };
  await assert.rejects(binaryCall('importPage', { envelope: nodes }), {
    code: 403,
  });
  assert.deepEqual(changes, []);
  assert.equal(await storage.get(immutable.id), null);
  assert.equal(await storage.get(offer.id), null);

  const recordCall = await server.api(recordOnly);
  const reference = ref;
  await assert.rejects(recordCall('manifest', { reference }), { code: 403 });
  await assert.rejects(recordCall('prepare', { reference, manifest: {} }), {
    code: 403,
  });
  await assert.rejects(recordCall('finish', { reference }), { code: 403 });

  const generalCall = await server.api(general);
  assert.equal((await generalCall('manifest', { reference })).size, 3);
  await generalCall('importPage', { envelope: [immutable] });
  assert.deepEqual(await storage.get(immutable.id), { text: 'note' });
});

test('direct validators receive public record metadata', async (t) => {
  const { immutable, mutable } = await disguisedRecords(t);
  const { storage } = await recordedDatabase(t, schema);
  const seen = [];
  // Without a declared validator the import calls validate directly
  const access = {
    ...Permissions.local(general),
    hasValidator: false,
    async validate(meta) {
      seen.push(Object.keys(meta).sort());
    },
  };
  await storage.sync.importPage([immutable, mutable], { access });
  assert.deepEqual(await storage.get(mutable.id), { text: 'memo' });
  const header = ['deleted', 'entity', 'heads', 'id', 'revision', 'schema'];
  const expected = header.concat('scope', 'strategy');
  assert.deepEqual(seen, [expected, expected]);
});

test('a rule with a missing value is refused', () => {
  const invalid = { name: 'TypeError', message: /Unsupported or invalid/ };
  const keys = ['scope', 'entity', 'namespace', 'prefix', 'ids', 'fields'];
  for (const key of keys) {
    const rules = [{ [key]: undefined, read: true }];
    assert.throws(() => Permissions.local(rules), invalid, key);
  }
  assert.throws(() => Permissions.local([{ read: undefined }]), invalid);
});
