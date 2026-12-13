'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const records = require('../lib/records.js');

// Two different ids can't be made to share a real SHA-256 slot, so the
// slot function of the chain's own module copy is replaced before it loads
const SHARED = 'f'.repeat(64);
const { recordSlot } = records;
records.recordSlot = (id) => (id.startsWith('twin-') ? SHARED : recordSlot(id));
const { createMemoryFiles, openChain } = require('..');

test('equal slots of different ids collide in the audit routing', async () => {
  const chain = await openChain({ files: createMemoryFiles() });
  const checksum = 'a'.repeat(64);
  const publish = (id) =>
    chain.publishRecord(
      { type: 'record', operation: 'insert', id, checksum },
      ({ hash }) => hash,
    );
  const first = await publish('twin-1');
  await publish('other');
  await assert.rejects(publish('twin-2'), {
    code: 'EINVALID',
    message: 'Audit routing identity collision',
  });
  assert.equal(await chain.recordCount(), 2);
  await assert.rejects(chain.latestRecord('twin-2'), {
    code: 'EINVALID',
    message: 'Audit routing identity collision',
  });
  assert.deepEqual(await chain.latestRecord('twin-1'), {
    hash: first,
    checksum,
  });
});
