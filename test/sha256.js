'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { createHash: native } = require('node:crypto');
const { createHash } = require('../lib/sha256-browser.js');

test('SHA-256 matches the empty and abc standard vectors', () => {
  const empty = createHash('sha256').digest('hex');
  const abc = createHash('sha256').update('abc').digest('hex');
  assert.equal(empty, native('sha256').digest('hex'));
  const expected =
    'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';
  assert.equal(abc, expected);
});

test('Interleaved SHA-256 instances match native incremental hashing', () => {
  const input = Uint8Array.from({ length: 128001 }, (_, i) => i & 255);
  const left = createHash('sha256');
  const right = createHash('sha256');
  const expected = native('sha256').update(input).digest('hex');
  for (let start = 0; start < input.length; start += 997) {
    left.update(input.subarray(start, start + 997));
    right.update(input.subarray(start, start + 997));
  }
  assert.equal(left.digest('hex'), expected);
  assert.equal(right.digest('hex'), expected);
  assert.throws(() => left.update(input), /digest already called/i);
  assert.equal(createHash('sha256').update(input).digest('hex'), expected);
});
