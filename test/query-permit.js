'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { open } = require('..');

const rejection = new Error('Denied by the permit');
const DENIALS = [
  { name: 'false', verdict: () => false },
  { name: 'undefined', verdict: () => undefined },
  { name: 'a number', verdict: () => 1 },
  { name: 'a string', verdict: () => 'true' },
  { name: 'an object', verdict: () => ({ allowed: true }) },
  { name: 'a thenable of 1', verdict: () => ({ then: (done) => done(1) }) },
];

test('query releases a row only when permit returns true', async (t) => {
  const storage = await open({ memory: true });
  t.after(() => storage.close());
  const id = await storage.insert({ value: 1 });
  const query = (permit) => storage.query({ entity: 'record' }, { permit });
  for (const { name, verdict } of DENIALS) {
    const { items } = await query(verdict);
    assert.deepEqual(items, [], name);
  }
  const denied = () => Promise.reject(rejection);
  await assert.rejects(query(denied), rejection);
  const allowed = await query(() => true);
  assert.deepEqual(
    allowed.items.map((item) => item.id),
    [id],
  );
  const unchecked = await storage.query({ entity: 'record' });
  assert.equal(unchecked.items.length, 1);
});
