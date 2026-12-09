'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { compoundId } = require('..');
const { isRecordId, MAX_RECORD_ID_BYTES } = require('../lib/format.js');

const LONE_HIGH = '\uD83D';
const LONE_LOW = '\uDE00';

test('a record id is a well-formed string of 1 to 1,024 bytes', () => {
  assert.equal(MAX_RECORD_ID_BYTES, 1024);
  assert.equal(isRecordId(crypto.randomUUID()), true);
  assert.equal(isRecordId('plain'), true);
  assert.equal(isRecordId('../../etc/passwd'), true);
  assert.equal(isRecordId('a'.repeat(1024)), true);
  assert.equal(isRecordId('a'.repeat(1025)), false);
  assert.equal(isRecordId(''), false);
  assert.equal(isRecordId(), false);
  assert.equal(isRecordId(null), false);
  assert.equal(isRecordId(12), false);
  assert.equal(isRecordId(['a']), false);
  assert.equal(isRecordId(new String('a')), false);
});

test('a record id counts UTF-8 bytes, not characters', () => {
  const two = 'é';
  const three = '€';
  const four = '\u{1F600}';
  assert.equal(isRecordId(two.repeat(512)), true);
  assert.equal(isRecordId(two.repeat(513)), false);
  assert.equal(isRecordId(`${two.repeat(511)}a`), true);
  assert.equal(isRecordId(`${two.repeat(511)}aa`), true);
  assert.equal(isRecordId(`${two.repeat(511)}aaa`), false);
  assert.equal(isRecordId(three.repeat(341)), true);
  assert.equal(isRecordId(three.repeat(342)), false);
  assert.equal(isRecordId(four.repeat(256)), true);
  assert.equal(isRecordId(four.repeat(257)), false);
  assert.equal(isRecordId(`${four.repeat(255)}${three}a`), true);
  assert.equal(isRecordId(`${four.repeat(255)}${three}aa`), false);
});

test('a record id with a lone surrogate is rejected, never repaired', () => {
  assert.equal(isRecordId(LONE_HIGH), false);
  assert.equal(isRecordId(LONE_LOW), false);
  assert.equal(isRecordId(`a${LONE_HIGH}b`), false);
  assert.equal(isRecordId(`${LONE_LOW}${LONE_HIGH}`), false);
  assert.equal(isRecordId(`${LONE_HIGH}${LONE_HIGH}${LONE_LOW}`), false);
  assert.equal(isRecordId(`${LONE_HIGH}${LONE_LOW}`), true);
});

test('equivalent Unicode forms are different record ids', () => {
  const nfc = 'é';
  const nfd = 'é';
  assert.equal(nfc.normalize('NFD'), nfd);
  assert.notEqual(nfc, nfd);
  assert.equal(isRecordId(nfc), true);
  assert.equal(isRecordId(nfd), true);
  assert.notEqual(compoundId(nfc), compoundId(nfd));
  assert.equal(compoundId('A'), '["A"]');
  assert.notEqual(compoundId('A'), compoundId('a'));
  assert.notEqual(compoundId(' a'), compoundId('a'));
});

test('compoundId joins parts into JSON array text', () => {
  assert.equal(compoundId('a'), '["a"]');
  assert.equal(compoundId('message', 'scope', 'x'), '["message","scope","x"]');
  assert.equal(compoundId('', ''), '["",""]');
  assert.equal(compoundId('a,b', 'c'), '["a,b","c"]');
  assert.notEqual(compoundId('a,b', 'c'), compoundId('a', 'b,c'));
  assert.notEqual(compoundId('ab', 'c'), compoundId('a', 'bc'));
  assert.notEqual(compoundId('a'), compoundId('a', ''));
  assert.equal(isRecordId(compoundId('a', 'b')), true);
});

test('compoundId round-trips every part through JSON', () => {
  const parts = [
    'plain',
    '',
    'quo"te',
    'back\\slash',
    'new\nline',
    '\u0000\u001f',
    '[",]',
    '\u{1F600}',
    'é',
  ];
  assert.deepEqual(JSON.parse(compoundId(...parts)), parts);
  for (const part of parts) {
    assert.deepEqual(JSON.parse(compoundId(part)), [part]);
  }
});

test('compoundId keeps a shared prefix for permission rules', () => {
  const head = compoundId('message', 'scope');
  const prefix = `${head.slice(0, -1)},`;
  assert.equal(compoundId('message', 'scope', 'x').startsWith(prefix), true);
  assert.equal(compoundId('message', 'scoped', 'x').startsWith(prefix), false);
});

test('compoundId rejects missing and malformed parts', () => {
  assert.throws(() => compoundId(), {
    name: 'TypeError',
    message: 'Compound id requires parts',
  });
  const invalid = { name: 'TypeError', message: 'Invalid compound id part' };
  assert.throws(() => compoundId(1), invalid);
  assert.throws(() => compoundId('a', undefined), invalid);
  assert.throws(() => compoundId('a', null), invalid);
  assert.throws(() => compoundId(['a']), invalid);
  assert.throws(() => compoundId('a', {}), invalid);
  assert.throws(() => compoundId(`a${LONE_HIGH}`), invalid);
  assert.throws(() => compoundId(LONE_LOW, 'a'), invalid);
});

test('compoundId enforces the 1,024-byte limit on its result', () => {
  // Brackets, quotes and commas: 2 + 2 per part + 1 per separator
  const fits = 'a'.repeat(1024 - 4);
  assert.equal(Buffer.byteLength(compoundId(fits)), 1024);
  const size = {
    name: 'RangeError',
    message: 'Compound id exceeds 1024 bytes',
  };
  assert.throws(() => compoundId(`${fits}a`), size);
  const half = 'a'.repeat(1024 - 7);
  assert.equal(Buffer.byteLength(compoundId('', half)), 1024);
  assert.throws(() => compoundId('b', half), size);
  // Escapes count: a quote costs two bytes, a control character six
  assert.equal(Buffer.byteLength(compoundId('"'.repeat(510))), 1024);
  assert.throws(() => compoundId('"'.repeat(511)), size);
  assert.equal(Buffer.byteLength(compoundId('\u0001'.repeat(170))), 1024);
  assert.throws(() => compoundId('\u0001'.repeat(171)), size);
  // Multibyte characters count by bytes
  assert.throws(() => compoundId('€'.repeat(341)), size);
  assert.equal(Buffer.byteLength(compoundId('€'.repeat(340))), 1024);
});
