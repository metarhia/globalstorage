'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { Permissions } = require('..');

const rules = [{ read: true }];
const context = { client: {} };

test('a grant carries the attested replica and nothing more', () => {
  const permissions = new Permissions();
  const token = permissions.grant(rules, { replica: 'device-1' });
  const access = permissions.use(token, context);
  assert.equal(access.replica, 'device-1');
  assert.equal(access.permit('write', { id: 'x' }), false);
  const anonymous = permissions.use(permissions.grant(rules), { client: {} });
  assert.equal(anonymous.replica, null);
  assert.equal(Permissions.local(rules, { replica: 'peer' }).replica, 'peer');
  assert.equal(Permissions.local(rules).replica, null);
  assert.equal(
    Permissions.local(rules, { replica: 'é'.repeat(128) }).replica.length,
    128,
  );
});

test('a replica label is a short well-formed string', () => {
  const permissions = new Permissions();
  const invalid = ['', 42, null, 'a\ud800', 'x'.repeat(257), 'é'.repeat(129)];
  for (const replica of invalid) {
    assert.throws(() => permissions.grant(rules, { replica }), TypeError);
    assert.throws(() => Permissions.local(rules, { replica }), TypeError);
  }
});
