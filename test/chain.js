'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createMemoryFiles, openChain, generateKeys } = require('..');
const { hashBlock } = require('../lib/chain.js');

test('serialized record and standalone chain recovery', async () => {
  const files = createMemoryFiles();
  const chain = await openChain({ files });
  const genesis = await chain.head();
  let pending;
  const publish = async (value) => {
    pending = value;
    assert.deepEqual(await chain.readBlock(value.hash), value.block);
    assert.deepEqual(await chain.head(), genesis);
    throw new Error('frontier persisted');
  };
  await assert.rejects(
    chain.publishRecord(
      {
        type: 'record',
        operation: 'insert',
        id: '00000000-0000-4000-8000-000000000001',
        checksum: 'a'.repeat(64),
      },
      publish,
    ),
    /frontier persisted/,
  );
  const reopened = await openChain({ files, chain: chain.id });
  assert.deepEqual(await reopened.head(), genesis);
  assert.equal((await reopened.recover(pending.hash, true)).hash, pending.hash);
  const prepared = await reopened.prepare({ id: 2 });
  const standalone = await reopened.addBlock({ event: 'closed' });
  assert.equal((await reopened.readBlock(standalone)).previous, pending.hash);
  await assert.rejects(reopened.commit(prepared), { code: 'ECONFLICT' });
  assert.deepEqual(await reopened.validate(), {
    valid: true,
    count: 3,
    detail: 'full',
  });
});

test('signed chain checks contents, identity and membership', async () => {
  const files = createMemoryFiles();
  const signer = Object.assign({ keyId: 'audit' }, await generateKeys('sign'));
  const chain = await openChain({ files, signer });
  const bound = await chain.prepare({ name: 'approved' });
  const { signer: ignored, signature, ...unsigned } = bound.block;
  assert.equal(ignored, signer.keyId);
  assert.ok(signature);
  await assert.rejects(chain.writeBlock(unsigned), /Missing block signature/);
  await assert.rejects(
    chain.writeBlock({ ...bound.block, data: 99 }),
    /signature/,
  );
  const foreign = await openChain({ files, signer, folder: 'other' });
  await assert.rejects(foreign.writeBlock(bound.block), /Foreign chain/);
  await chain.writeBlock(bound.block);
  assert.equal((await chain.validate({ from: bound.hash })).valid, false);
  assert.equal(await chain.commit(bound), bound.hash);
  assert.equal((await chain.validate({ last: 1 })).count, 1);
});

test('standalone recovery preserves an earlier committed member', async () => {
  const files = createMemoryFiles();
  const chain = await openChain({ files });
  const previous = await chain.addBlock({ event: 'prior' });
  const tail = await chain.addBlock({ event: 'current' });
  const intent = {
    chain: chain.id,
    hash: tail,
    sequence: 2,
    candidate: previous,
  };
  await files.write(chain.folder, 'tail.json', JSON.stringify(intent));
  await assert.rejects(openChain({ files }), { code: 'EINVALID' });
  assert.deepEqual((await chain.readBlock(previous)).data, { event: 'prior' });
});

test('record routes survive pruning and reject a forged root', async () => {
  const files = createMemoryFiles();
  const chain = await openChain({ files });
  const id = (prefix) => `${prefix}0000000-0000-4000-8000-000000000000`;
  const checksum = 'a'.repeat(64);
  const publish = (prefix) =>
    chain.publishRecord(
      {
        type: 'record',
        operation: 'insert',
        id: id(prefix),
        checksum,
      },
      ({ hash }) => hash,
    );
  const older = await publish('9');
  const payload = await chain.readBlock(older);
  assert.equal(await hashBlock(payload), older);
  payload.data.operation = 'changed';
  assert.notEqual(await hashBlock(payload), older);
  const pruned = await publish('8');
  await publish('c');
  await chain.markPruned(pruned, null);
  assert.equal((await chain.readBlock(pruned)).pruned, true);

  const { block } = await chain.prepare({ event: 'forged' });
  block.recordRoot = older;
  const hash = await hashBlock(block);
  await assert.rejects(chain.commit({ hash, block }), { code: 'EINVALID' });

  await publish('a');
  const reopened = await openChain({ files });
  assert.deepEqual(await reopened.latestRecord(id('9')), {
    hash: older,
    checksum,
  });
  assert.equal(await reopened.latestRecord(id('b')), null);
  const folder = `audit/blocks/${pruned.slice(0, 2)}`;
  const name = `${pruned}.json`;
  const marker = JSON.parse(await files.read(folder, name));
  marker.header.routing.links = [];
  await files.write(folder, name, JSON.stringify(marker));
  const tampered = await openChain({ files });
  await assert.rejects(tampered.latestRecord(id('9')), { code: 'EINVALID' });
});
