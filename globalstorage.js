'use strict';

const {
  downloadBinary,
  receiveBinaryChunk,
  sendBinaryStream,
} = require('./lib/binary-sync.js');
const crypto = require('./lib/crypto-node.js');
const crdt = require('./lib/crdt.js');
const {
  decryptChunk,
  encryptChunk,
  openBytes,
  sealBytes,
} = require('./lib/encryption.js');
const permissions = require('./lib/permissions.js');
const replica = require('./lib/replica.js');
const { canonicalize } = require('./lib/record-state.js');
const sha256 = require('./lib/sha256-node.js');
const sync = require('./lib/sync.js');
const { emitError } = require('./lib/utils.js');

module.exports = {
  downloadBinary,
  receiveBinaryChunk,
  sendBinaryStream,
  ...crdt,
  ...crypto,
  canonicalize,
  decryptChunk,
  encryptChunk,
  openBytes,
  sealBytes,
  ...permissions,
  ...replica,
  ...sha256,
  ...sync,
  emitError,
};
