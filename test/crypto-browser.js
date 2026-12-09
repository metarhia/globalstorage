'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const node = require('..');

const verifyCrypto = async (writer, reader) => {
  const { privateKey, publicKey } = await writer.generateKeys('sign');
  const pem = await writer.exportKey(publicKey, 'pem');
  const verifier = await reader.importKey(pem, 'sign', 'public');
  const value = { count: 7, flags: [true, false] };
  const signature = await writer.sign(privateKey, 'gs:example:1', value);
  assert.equal(
    await reader.verify(verifier, 'gs:example:1', value, signature),
    true,
  );
  assert.equal(
    await reader.verify(verifier, 'gs:other:1', value, signature),
    false,
  );
  const alphabet =
    'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  const last = alphabet.indexOf(signature.at(-1));
  const alias = signature.slice(0, -1) + alphabet[last + 1];
  assert.equal(
    await reader.verify(verifier, 'gs:example:1', value, alias),
    false,
  );
  const { secretKey } = await writer.generateKeys('data');
  const raw = await writer.exportKey(secretKey, 'raw');
  const decryptionKey = await reader.importKey(raw, 'data', 'secret');
  const context = { purpose: 'archive', id: 1 };
  const frame = await writer.sealJson(secretKey, value, context);
  assert.deepEqual(await reader.openJson(decryptionKey, frame, context), value);
  await assert.rejects(
    reader.openJson(decryptionKey, frame, { ...context, id: 2 }),
  );
  frame[frame.length - 1] ^= 1;
  await assert.rejects(reader.openJson(decryptionKey, frame, context));
};

test('Node and the browser bundle cross-verify and decrypt', async () => {
  const browser = await import('../globalstorage.mjs');
  await verifyCrypto(node, browser);
  await verifyCrypto(browser, node);
});

test('directional session keys and OAEP interoperate', async () => {
  const browser = await import('../globalstorage.mjs');
  const alice = await node.generateKeys('agree');
  const bob = await browser.generateKeys('agree');
  const left = await node.deriveSessionKeys(
    alice.privateKey,
    bob.publicKey,
    'transcript',
    true,
  );
  const right = await browser.deriveSessionKeys(
    bob.privateKey,
    alice.publicKey,
    'transcript',
    false,
  );
  const frame = await node.sealJson(left.send, { hello: true }, 'channel');
  assert.deepEqual(await browser.openJson(right.receive, frame, 'channel'), {
    hello: true,
  });
  await assert.rejects(node.openJson(left.receive, frame, 'channel'));
  const recipient = await browser.generateKeys('wrap');
  const large = 'hello'.repeat(1024);
  const envelope = await node.sealEnvelope(
    recipient.publicKey,
    large,
    'document',
  );
  assert.equal(
    await browser.openEnvelope(recipient.privateKey, envelope, 'document'),
    large,
  );
  await assert.rejects(
    browser.openEnvelope(recipient.privateKey, envelope, 'elsewhere'),
  );
});
