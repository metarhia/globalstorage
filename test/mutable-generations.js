'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { setTimeout: sleep } = require('node:timers/promises');

const { open, compoundId, Permissions } = require('..');
const { createMemoryFiles } = require('..');
const { isMutableDelta } = require('../lib/crdt.js');

const access = Permissions.local([{ read: true, write: true, delete: true }]);

const schema = {
  entities: {
    note: {
      strategy: 'mutable',
      fields: {
        title: { type: 'string', required: true },
        body: '?string',
        tags: { type: 'array', crdt: 'or-set', required: false },
        count: { type: 'number', crdt: 'counter', required: false },
      },
    },
    reaction: {
      strategy: 'mutable',
      fields: {
        message: 'string',
        author: 'string',
        reaction: 'string',
        active: 'boolean',
      },
    },
    tree: {
      strategy: 'mutable',
      fields: {
        meta: { type: 'object', crdt: 'map' },
        blob: { type: 'json', required: false },
        list: { type: 'array', crdt: 'or-set', required: false },
      },
    },
  },
};

const NOTE = { entity: 'note', id: 'n1' };

// Stamps follow the wall clock: a pause orders writes on separate replicas
const later = () => sleep(10);

const move = async (from, to) => {
  let cursor = null;
  for (;;) {
    const page = await from.sync.exportPage(cursor, { access, limit: 4 });
    await to.sync.importPage(page.records, { access });
    cursor = page.cursor;
    if (!page.more) return;
  }
};

const replicas = async (t, count) => {
  const list = [];
  for (let i = 0; i < count; i++) {
    list.push(await open({ memory: true, schema, replica: `r${i}` }));
  }
  t.after(() => Promise.all(list.map((db) => db.close())));
  return list;
};

// Every replica sends to every other, then all hold one value and revision
const converge = async (list, id) => {
  for (const from of list) {
    for (const to of list) if (from !== to) await move(from, to);
  }
  const values = await Promise.all(list.map((db) => db.get(id)));
  const metas = await Promise.all(list.map((db) => db.metadata(id)));
  for (let i = 1; i < list.length; i++) {
    assert.deepEqual(values[i], values[0]);
    assert.equal(metas[i]?.revision, metas[0]?.revision);
  }
  return values[0];
};

const sorted = (value) => {
  if (value === null) return null;
  const tags = value.tags?.toSorted();
  return tags ? { ...value, tags } : value;
};

test('a creation later than a concurrent deletion wins whole', async (t) => {
  const [a, b] = await replicas(t, 2);
  await a.insert({ title: 'a' }, NOTE);
  await a.delete('n1', NOTE);
  await later();
  await b.insert({ title: 'b' }, NOTE);
  assert.deepEqual(await converge([a, b], 'n1'), { title: 'b' });
});

test('a deletion later than a concurrent creation wins whole', async (t) => {
  const [a, b] = await replicas(t, 2);
  await b.insert({ title: 'b', body: 'x' }, NOTE);
  await later();
  await a.insert({ title: 'a' }, NOTE);
  await a.delete('n1', NOTE);
  assert.equal(await converge([b, a], 'n1'), null);
  assert.equal((await a.metadata('n1')).deleted, true);
});

test('creations after a deletion merge, earlier ones retire', async (t) => {
  const [a, b, c, d] = await replicas(t, 4);
  await c.insert({ title: 'c', tags: ['c'], count: 5 }, NOTE);
  await later();
  await a.insert({ title: 'a', tags: ['a'], count: 7 }, NOTE);
  await a.delete('n1', NOTE);
  await later();
  await b.insert({ title: 'b', tags: ['b'], count: 2 }, NOTE);
  await later();
  await d.insert({ title: 'd', tags: ['d'], count: 3 }, NOTE);
  const value = await converge([a, b, c, d], 'n1');
  assert.deepEqual(sorted(value), { title: 'd', tags: ['b', 'd'], count: 5 });
});

test('concurrent creations with no deletion still merge', async (t) => {
  const [a, b] = await replicas(t, 2);
  await a.insert({ title: 'a', tags: ['a'], count: 2 }, NOTE);
  await later();
  await b.insert({ title: 'b', body: 'x', tags: ['b'], count: 3 }, NOTE);
  await a.increment('n1', 'count', 1, NOTE);
  await converge([a, b], 'n1');
  // An edit after both creations lands in each, so it counts once
  await a.increment('n1', 'count', 10, NOTE);
  await a.update('n1', { tags: ['b'] }, NOTE);
  const value = await converge([a, b], 'n1');
  const expected = { title: 'b', body: 'x', tags: ['b'], count: 16 };
  assert.deepEqual(sorted(value), expected);
});

test('an edit concurrent with a deletion is retired', async (t) => {
  const [a, b] = await replicas(t, 2);
  await a.insert({ title: 't', body: 'x' }, NOTE);
  await move(a, b);
  await a.delete('n1', NOTE);
  await later();
  await b.update('n1', { body: 'edit', title: 'u' }, NOTE);
  assert.equal(await converge([a, b], 'n1'), null);
  await later();
  await a.set('n1', { title: 'again' }, NOTE);
  assert.deepEqual(await converge([a, b], 'n1'), { title: 'again' });
});

test('a stale edit of a field the deleter never knew is retired', async (t) => {
  const [a, b] = await replicas(t, 2);
  await a.insert({ title: 't' }, NOTE);
  await move(a, b);
  await b.update('n1', { body: 'edit' }, NOTE);
  await a.delete('n1', NOTE);
  await later();
  await a.set('n1', { title: 'again' }, NOTE);
  assert.deepEqual(await converge([a, b], 'n1'), { title: 'again' });
});

test('compound-id LWW toggles keep whole records', async (t) => {
  const [a, b] = await replicas(t, 2);
  const options = { entity: 'reaction' };
  const id = compoundId('message', 'author', 'like');
  const toggle = { message: 'message', author: 'author', reaction: 'like' };
  await a.set(id, { ...toggle, active: true }, options);
  await later();
  await b.set(id, { ...toggle, active: false }, options);
  assert.deepEqual(await converge([a, b], id), { ...toggle, active: false });
  await a.set(id, { ...toggle, active: true }, options);
  assert.deepEqual(await converge([a, b], id), { ...toggle, active: true });
  // A first toggle on a device that never saw a concurrent deletion
  const other = compoundId('message', 'author', 'heart');
  await a.set(other, { ...toggle, reaction: 'heart', active: true }, options);
  await a.delete(other, options);
  await later();
  await b.set(other, { ...toggle, reaction: 'heart', active: true }, options);
  const value = await converge([a, b], other);
  assert.deepEqual(value, { ...toggle, reaction: 'heart', active: true });
});

test('a mutable state outside the record format is refused', async (t) => {
  const [a, b] = await replicas(t, 2);
  await a.insert({ title: 't' }, NOTE);
  const page = await a.sync.exportPage(null, { access });
  const record = page.records.find((message) => message.id === 'n1');
  const forged = [
    { fields: { title: { $lww: { value: 'x', time: 1, replica: 'r0' } } } },
    { ...record.state, extra: {} },
    {
      fields: {
        $gen: {
          removed: null,
          parts: { '1:r0': { $lww: { value: 'x', time: 1, replica: 'r0' } } },
        },
      },
    },
  ];
  for (const state of forged) {
    const records = [{ ...record, kind: 'delta', state }];
    await assert.rejects(b.sync.importPage(records, { access }), {
      code: 'EPROTOCOL',
      message: 'Invalid delta',
    });
  }
  assert.equal(await b.get('n1'), null);
});

test('a record over the bound of creations is refused', async (t) => {
  const [a, b] = await replicas(t, 2);
  await a.insert({ title: 't' }, NOTE);
  const page = await a.sync.exportPage(null, { access });
  const record = page.records.find((message) => message.id === 'n1');
  const [content] = Object.values(record.state.fields.$gen.parts);
  const parts = {};
  for (let i = 0; i < 257; i++) parts[`${i + 1}:r${i}`] = content;
  const fields = { $gen: { removed: null, parts } };
  const records = [{ ...record, kind: 'delta', state: { fields } }];
  await assert.rejects(b.sync.importPage(records, { access }), {
    code: 'EPROTOCOL',
    message: 'Invalid delta',
  });
  assert.equal(await b.get('n1'), null);
});

test('imports past the bound keep the latest creations', async (t) => {
  const [a, b, c] = await replicas(t, 3);
  await a.insert({ title: 't' }, NOTE);
  const page = await a.sync.exportPage(null, { access });
  const record = page.records.find((message) => message.id === 'n1');
  const borns = Object.keys(record.state.fields.$gen.parts);
  await move(a, b);
  for (let start = 0; start < 1024; start += 256) {
    const parts = {};
    for (let i = start; i < start + 256; i++) {
      const time = 1000 + i;
      const title = { $lww: { value: `t${i}`, time, replica: `p${i}` } };
      parts[`${time}:p${i}`] = { title };
      borns.push(`${time}:p${i}`);
    }
    const fields = { $gen: { removed: null, parts } };
    const records = [{ ...record, kind: 'delta', state: { fields } }];
    await b.sync.importPage(records, { access });
  }
  await move(b, c);
  const relayed = await c.sync.exportPage(null, { access });
  const { state } = relayed.records.find((message) => message.id === 'n1');
  assert.ok(isMutableDelta(state));
  // The creation on a is the latest; the attempts follow by stamp
  const latest = borns.slice(0, 1).concat(borns.slice(-255));
  const kept = Object.keys(state.fields.$gen.parts);
  assert.deepEqual(kept.toSorted(), latest.toSorted());
  assert.deepEqual(await c.get('n1'), await b.get('n1'));
});

test('a grant is checked before the received state is viewed', async (t) => {
  const [a, b] = await replicas(t, 2);
  await a.insert({ title: 't' }, NOTE);
  await move(a, b);
  const page = await a.sync.exportPage(null, { access });
  const record = page.records.find((message) => message.id === 'n1');
  const [born] = Object.keys(record.state.fields.$gen.parts);
  // A valid delta whose view overflows the counter
  const max = Number.MAX_SAFE_INTEGER;
  const count = { $counter: { inc: { a: max, b: max }, dec: {} } };
  const parts = { [born]: { count } };
  const state = { fields: { $gen: { removed: null, parts } } };
  assert.ok(isMutableDelta(state));
  const reader = Permissions.local([{ read: true }]);
  const records = [{ ...record, kind: 'delta', state }];
  await assert.rejects(b.sync.importPage(records, { access: reader }), {
    code: 'EACCESS',
  });
});

test('a new id is refused before its state is viewed', async (t) => {
  const [a, b] = await replicas(t, 2);
  await a.insert({ title: 't' }, NOTE);
  const page = await a.sync.exportPage(null, { access });
  const record = page.records.find((message) => message.id === 'n1');
  const [born] = Object.keys(record.state.fields.$gen.parts);
  const max = Number.MAX_SAFE_INTEGER;
  const count = { $counter: { inc: { a: max, b: max }, dec: {} } };
  const parts = {
    [born]: { title: record.state.fields.$gen.parts[born].title, count },
  };
  const state = { fields: { $gen: { removed: null, parts } } };
  const records = [{ ...record, kind: 'delta', state }];
  for (const rules of [
    [{ read: true }],
    [{ read: true, delete: true }],
    [{ read: true, write: true, entity: 'reaction' }],
  ]) {
    const grant = Permissions.local(rules);
    await assert.rejects(b.sync.importPage(records, { access: grant }), {
      code: 'EACCESS',
    });
  }
  // A rule on the data still lets the id in: the data decides
  const titled = Permissions.local([
    { read: true, write: true, fields: { title: 't' } },
  ]);
  await b.sync.importPage(page.records, { access: titled });
  assert.deepEqual(await b.get('n1'), { title: 't' });
  // A deletion of a new id needs only the delete right
  const removed = { time: Date.now() + 1000, replica: 'zz' };
  const tombstone = { fields: { $gen: { removed, parts: {} } } };
  const deleter = Permissions.local([{ read: true, delete: true }]);
  const deletion = { ...record, id: 'n2', kind: 'delta', state: tombstone };
  await b.sync.importPage([deletion], { access: deleter });
  assert.equal((await b.metadata('n2'))?.deleted, true);
});

test('a deleted record is refused before its state is viewed', async (t) => {
  const [a, b] = await replicas(t, 2);
  await a.insert({ title: 't' }, NOTE);
  await move(a, b);
  await b.delete('n1', NOTE);
  await later();
  const page = await a.sync.exportPage(null, { access });
  const record = page.records.find((message) => message.id === 'n1');
  // A creation later than the deletion, whose view overflows its counter
  const born = `${Date.now() + 1000}:zz`;
  const title = {
    $lww: { value: 'again', time: Date.now() + 1000, replica: 'zz' },
  };
  const max = Number.MAX_SAFE_INTEGER;
  const count = { $counter: { inc: { a: max, b: max }, dec: {} } };
  const revive = (part) => [
    {
      ...record,
      kind: 'delta',
      state: { fields: { $gen: { removed: null, parts: { [born]: part } } } },
    },
  ];
  for (const rules of [[{ read: true }], [{ read: true, delete: true }]]) {
    const grant = Permissions.local(rules);
    await assert.rejects(
      b.sync.importPage(revive({ title, count }), { access: grant }),
      { code: 'EACCESS' },
    );
  }
  assert.equal((await b.metadata('n1')).deleted, true);
  await b.sync.importPage(revive({ title }), { access });
  assert.deepEqual(await b.get('n1'), { title: 'again' });
});

test('an access without mayPermit cannot import a new id', async (t) => {
  const [a, b] = await replicas(t, 2);
  await a.insert({ title: 't' }, NOTE);
  const page = await a.sync.exportPage(null, { access });
  const { mayPermit, ...partial } = access;
  assert.equal(typeof mayPermit, 'function');
  await assert.rejects(b.sync.importPage(page.records, { access: partial }), {
    name: 'TypeError',
  });
  assert.equal(await b.metadata('n1'), null);
});

// Field generations nested under a map field, plain maps below them
const nested = (gens, plain) => {
  const gen = (content) => ({
    $gen: { removed: null, parts: { '5:r0': content } },
  });
  let node = { $lww: { value: { a: [1] }, time: 5, replica: 'r0' } };
  for (let i = 0; i < plain; i++) node = { [`p${i}`]: node };
  for (let i = 0; i < gens; i++) node = gen({ [`g${i}`]: node });
  return { fields: gen({ meta: node }) };
};

test('the deepest state a record accepts is journaled', async (t) => {
  const [a, b] = await replicas(t, 2);
  await a.insert({ meta: { x: 1 } }, { entity: 'tree', id: 't0' });
  const page = await a.sync.exportPage(null, { access });
  const template = page.records.find((message) => message.id === 't0');
  for (const gens of [0, 4, 8]) {
    let plain = 0;
    while (isMutableDelta(nested(gens, plain + 1))) plain++;
    const id = `t${gens + 1}`;
    const accepted = { ...template, id, kind: 'delta' };
    const deeper = { ...accepted, state: nested(gens, plain + 1) };
    await assert.rejects(b.sync.importPage([deeper], { access }), {
      code: 'EPROTOCOL',
      message: 'Invalid delta',
    });
    accepted.state = nested(gens, plain);
    await b.sync.importPage([accepted], { access });
    assert.notEqual(await b.get(id), null);
  }
});

// A JSON value nested in arrays to the given depth
const deepValue = (depth) => {
  let value = 1;
  for (let i = 0; i < depth; i++) value = [value];
  return value;
};

test('the deepest leaf value a record accepts is journaled', async (t) => {
  const [a, b] = await replicas(t, 2);
  await a.insert({ meta: { x: 1 } }, { entity: 'tree', id: 't0' });
  const page = await a.sync.exportPage(null, { access });
  const template = page.records.find((message) => message.id === 't0');
  const [born] = Object.keys(template.state.fields.$gen.parts);
  const time = Number(born.slice(0, born.indexOf(':')));
  const leaves = {
    blob: (value) => ({ $lww: { value, time, replica: 'zz' } }),
    list: (value) => ({
      $orset: { adds: { [`${time}:0@zz`]: value }, removes: [] },
    }),
  };
  for (const [field, leaf] of Object.entries(leaves)) {
    const state = (depth) => {
      const part = { [field]: leaf(deepValue(depth)) };
      return { fields: { $gen: { removed: null, parts: { [born]: part } } } };
    };
    let depth = 1;
    while (isMutableDelta(state(depth + 1))) depth++;
    const accepted = { ...template, id: `t-${field}`, kind: 'delta' };
    const deeper = { ...accepted, state: state(depth + 1) };
    await assert.rejects(b.sync.importPage([deeper], { access }), {
      code: 'EPROTOCOL',
      message: 'Invalid delta',
    });
    accepted.state = state(depth);
    await b.sync.importPage([accepted], { access });
    assert.notEqual(await b.get(accepted.id), null);
  }
});

test('a local value too deep to journal is refused whole', async (t) => {
  const [a, b] = await replicas(t, 2);
  let depth = 1;
  for (;;) {
    const id = `t${depth + 1}`;
    const data = { meta: {}, blob: deepValue(depth + 1) };
    const insert = a.insert(data, { entity: 'tree', id });
    const result = await insert.then(
      () => null,
      (error) => error,
    );
    if (result !== null) {
      assert.equal(result.name, 'TypeError');
      assert.equal(await a.metadata(id), null);
      break;
    }
    depth++;
  }
  assert.ok(depth > 32, `values nest ${depth} deep`);
  await move(a, b);
  assert.notEqual(await b.get(`t${depth}`), null);
});

test('a root of the format before record generations is refused', async () => {
  const files = createMemoryFiles();
  const replica = crypto.randomUUID();
  const meta = { format: 2, replica, created: 1 };
  await files.write('state', 'meta.json', JSON.stringify(meta));
  await assert.rejects(open({ files, schema }), {
    code: 'ECORRUPT',
    message: 'Unsupported storage metadata',
  });
});
