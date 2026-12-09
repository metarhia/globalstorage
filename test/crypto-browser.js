'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const node = require('..');
const { importBundle } = require('./utils/bundle.js');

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
  assert.equal(secretKey.extractable, true);
  assert.equal(decryptionKey.extractable, false);
  assert.deepEqual(decryptionKey.usages, ['encrypt', 'decrypt']);
  const context = { purpose: 'archive', id: 1 };
  const frame = await writer.sealJson(secretKey, value, context);
  assert.deepEqual(await reader.openJson(decryptionKey, frame, context), value);
  await assert.rejects(
    reader.openJson(decryptionKey, frame, { ...context, id: 2 }),
  );
  frame[frame.length - 1] ^= 1;
  await assert.rejects(reader.openJson(decryptionKey, frame, context));
};

test('Node and the browser bundle cross-verify and decrypt', async (t) => {
  const browser = await importBundle(t);
  await verifyCrypto(node, browser);
  await verifyCrypto(browser, node);
});

test('Ed25519 and X25519 keys interoperate across entries', async (t) => {
  const browser = await importBundle(t);
  const { subtle } = globalThis.crypto;
  const signer = await node.generateKeys('ed25519');
  const raw = await node.exportKey(signer.publicKey, 'raw');
  const verifier = await browser.importKey(raw, 'ed25519', 'public');
  const message = new Uint8Array([1, 2, 3]);
  assert.deepEqual(signer.privateKey.usages, ['sign']);
  assert.deepEqual(verifier.usages, ['verify']);
  const signed = await subtle.sign('Ed25519', signer.privateKey, message);
  assert.equal(await subtle.verify('Ed25519', verifier, signed, message), true);

  const alice = await browser.generateKeys('x25519');
  const bob = await node.generateKeys('x25519');
  const aliceRaw = await browser.exportKey(alice.publicKey, 'raw');
  const imported = await node.importKey(aliceRaw, 'x25519', 'public');
  assert.deepEqual(alice.privateKey.usages, ['deriveBits']);
  assert.deepEqual(imported.usages, []);
  const exchange = { name: 'X25519', public: bob.publicKey };
  const left = await subtle.deriveBits(exchange, alice.privateKey, 256);
  const right = await subtle.deriveBits(
    { ...exchange, public: imported },
    bob.privateKey,
    256,
  );
  assert.deepEqual(left, right);
});

test('directional session keys and OAEP interoperate', async (t) => {
  const browser = await importBundle(t);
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

  const { subtle } = globalThis.crypto;
  const oaep = { name: 'RSA-OAEP' };
  const pem = await browser.exportKey(recipient.publicKey, 'pem');
  const publicKey = await node.importKey(pem, 'wrap', 'public');
  const pkcs8 = await browser.exportKey(recipient.privateKey, 'pkcs8');
  const privateKey = await node.importKey(pkcs8, 'wrap', 'private');
  assert.equal(publicKey.extractable, true);
  assert.equal(privateKey.extractable, false);
  assert.deepEqual(publicKey.usages, ['encrypt', 'wrapKey']);
  assert.deepEqual(privateKey.usages, ['decrypt', 'unwrapKey']);
  await assert.rejects(node.exportKey(privateKey, 'pkcs8'));
  const message = new Uint8Array([1, 2, 3]);
  const ciphertext = await subtle.encrypt(oaep, publicKey, message);
  const plain = await subtle.decrypt(oaep, privateKey, ciphertext);
  assert.deepEqual(new Uint8Array(plain), message);
  const { secretKey } = await node.generateKeys('data');
  const wrapped = await subtle.wrapKey('raw', secretKey, publicKey, oaep);
  const unwrapped = await subtle.unwrapKey(
    'raw',
    wrapped,
    privateKey,
    oaep,
    'AES-GCM',
    false,
    ['encrypt', 'decrypt'],
  );
  assert.equal(unwrapped.algorithm.length, 256);
  assert.equal(unwrapped.extractable, false);
  await assert.rejects(browser.exportKey(unwrapped, 'raw'));
  const sealed = await node.sealBytes(secretKey, message, 'native wrapping');
  assert.deepEqual(
    await browser.openBytes(unwrapped, sealed, 'native wrapping'),
    message,
  );
});
