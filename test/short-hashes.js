'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { digestText, sha256 } = require('../lib/format.js');
const browser = require('../lib/sha256-browser.js');

const encoder = new TextEncoder();

const webDigest = async (bytes) => {
  const hash = await crypto.subtle.digest('SHA-256', bytes);
  return Buffer.from(hash).toString('hex');
};

test('short and long texts have the digests of WebCrypto', async () => {
  const texts = ['', 'a', '\u044f', '\u{1f600}', '\ud800', 'a\udc00b'];
  for (const length of [4090, 4093, 4094, 4095, 4096, 4097, 10000]) {
    texts.push('x'.repeat(length), '\u044f'.repeat(length));
  }
  for (const text of texts) {
    const expected = await webDigest(encoder.encode(`d\n${text}`));
    assert.equal(await digestText('d', text), expected);
    const bytes = encoder.encode(text);
    assert.equal(await sha256(bytes), await webDigest(bytes));
  }
});

test('short texts are hashed without the thread pool', async (t) => {
  const { mock } = t.mock.method(crypto.subtle, 'digest');
  const count = 1280;
  for (let i = 0; i < count; i++) await digestText('d', `${i}`);
  // Now and then one goes there, which lets the event loop turn
  assert.equal(mock.callCount(), count / 128);
  await digestText('d', 'x'.repeat(5000));
  assert.equal(mock.callCount(), count / 128 + 1);
  // Browsers leave every text to WebCrypto
  assert.equal(browser.hashShort('a'), null);
});
