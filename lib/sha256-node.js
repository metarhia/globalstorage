'use strict';

const { createHash } = require('node:crypto');

// A WebCrypto digest is a round trip to the thread pool, which takes longer
// than the hash of a short text itself
const SHORT_LENGTH = 4096;
// On memory files nothing else lets the event loop turn in a long walk: one
// of so many short hashes still goes to the pool and gives way to other work
const HASHES_PER_TURN = 128;
let shortHashes = 0;

// The digest of a short text or bytes in hex, null when WebCrypto makes it
const hashShort = (data) => {
  if (data.length > SHORT_LENGTH) return null;
  shortHashes = (shortHashes + 1) % HASHES_PER_TURN;
  if (shortHashes === 0) return null;
  return createHash('sha256').update(data).digest('hex');
};

module.exports = { createHash, hashShort };
