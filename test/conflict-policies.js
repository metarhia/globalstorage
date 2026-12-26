'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { open } = require('..');

const openSchema = (entities, options = {}) =>
  open({ memory: true, schema: { entities }, ...options });

test('conflict policies fit the strategy and the resolvers', async (t) => {
  const resolvers = { lastWins: () => null };
  const db = await openSchema(
    {
      book: { strategy: 'versioned' },
      shelf: { strategy: 'versioned', conflicts: 'keep-both' },
      page: { strategy: 'versioned', conflicts: { custom: 'lastWins' } },
      note: { fields: { text: 'string' } },
    },
    { resolvers },
  );
  t.after(() => db.close());
  assert.equal(db.entity('book').conflicts, null);
  assert.equal(db.entity('shelf').conflicts, 'keep-both');
  assert.deepEqual(db.entity('page').conflicts, { custom: 'lastWins' });
  const invalid = [
    { note: { fields: { text: 'string' }, conflicts: 'automatic' } },
    { book: { strategy: 'versioned', conflicts: 'manual' } },
    { book: { strategy: 'versioned', conflicts: 'prefer-local' } },
    { book: { strategy: 'versioned', conflicts: 'prefer-remote' } },
    { book: { strategy: 'versioned', conflicts: 'prefer-authority' } },
    { book: { strategy: 'versioned', conflicts: 'everything' } },
    { book: { strategy: 'versioned', conflicts: { custom: 'unknown' } } },
    { book: { strategy: 'versioned', conflicts: { custom: 1 } } },
    {
      book: {
        strategy: 'versioned',
        authority: 'owner',
        conflicts: 'keep-both',
      },
    },
  ];
  for (const entities of invalid) {
    await assert.rejects(openSchema(entities, { resolvers }), {
      code: 'ESCHEMA',
    });
  }
  const signed = await openSchema({
    book: {
      strategy: 'versioned',
      authority: 'owner',
      conflicts: 'prefer-authority',
    },
  });
  await signed.close();
});

test('resolvers are local functions', async () => {
  const book = { strategy: 'versioned' };
  for (const resolvers of [[], { name: 'code' }, { name: null }, 'x']) {
    await assert.rejects(openSchema({ book }, { resolvers }), {
      name: 'TypeError',
      message: 'Invalid conflict resolvers',
    });
  }
});
