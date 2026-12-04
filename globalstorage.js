'use strict';

const binarySync = require('./lib/binary-sync.js');
const crypto = require('./lib/crypto-node.js');
const crdt = require('./lib/crdt.js');
const encryption = require('./lib/encryption.js');
const permissions = require('./lib/permissions.js');
const replica = require('./lib/replica.js');
const sha256 = require('./lib/sha256-node.js');
const sync = require('./lib/sync.js');
const { emitError } = require('./lib/utils.js');

module.exports = {
  ...binarySync,
  ...crdt,
  ...crypto,
  ...encryption,
  ...permissions,
  ...replica,
  ...sha256,
  ...sync,
  emitError,
};
