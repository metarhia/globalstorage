'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { open } = require('..');

const openSchema = (entities) => open({ memory: true, schema: { entities } });

test('retention defaults follow the strategy', async (t) => {
  const db = await openSchema({
    note: { fields: { text: 'string' } },
    entry: { strategy: 'immutable' },
    book: { strategy: 'versioned' },
    draft: { strategy: 'versioned', retention: 'state' },
    log: {
      strategy: 'versioned',
      retention: 'bounded',
      bounds: { count: 100, age: 90 * 86400000 },
    },
    page: { strategy: 'versioned', retention: 'compact' },
  });
  t.after(() => db.close());
  const names = ['note', 'entry', 'book', 'draft', 'log', 'page', 'record'];
  const policies = names.map((name) => db.entity(name).retention);
  assert.deepEqual(policies, [
    'state',
    'state',
    'full',
    'state',
    'bounded',
    'compact',
    'state',
  ]);
  assert.deepEqual(db.entity('log').bounds, { count: 100, age: 90 * 86400000 });
  assert.equal(db.entity('book').bounds, null);
});

test('retention fits the strategy and its bounds', async () => {
  const invalid = [
    ['note', { fields: { text: 'string' }, retention: 'compact' }],
    ['entry', { strategy: 'immutable', retention: 'full' }],
    ['note', { fields: { text: 'string' }, retention: 'bounded' }],
    ['book', { strategy: 'versioned', retention: 'forever' }],
    ['book', { strategy: 'versioned', retention: 'bounded' }],
    ['book', { strategy: 'versioned', retention: 'bounded', bounds: {} }],
    [
      'book',
      { strategy: 'versioned', retention: 'bounded', bounds: { count: 0 } },
    ],
    [
      'book',
      { strategy: 'versioned', retention: 'bounded', bounds: { age: 1.5 } },
    ],
    [
      'book',
      { strategy: 'versioned', retention: 'bounded', bounds: { size: 1 } },
    ],
    [
      'book',
      { strategy: 'versioned', retention: 'state', bounds: { count: 1 } },
    ],
    ['book', { strategy: 'versioned', bounds: { count: 1 } }],
  ];
  for (const [name, definition] of invalid) {
    await assert.rejects(openSchema({ [name]: definition }), {
      code: 'ESCHEMA',
    });
  }
  await assert.rejects(
    openSchema({ note: { fields: { text: 'string' }, retention: 'compact' } }),
    { message: 'Retention policy requires versioned records: note' },
  );
});
