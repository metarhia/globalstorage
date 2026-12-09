'use strict';

const { installStorageOwner } = require('./lib/root-owner.js');
const { connectStorageOwner } = require('./lib/root-owner.js');
const { attachStorageIo, serveStorageIo } = require('./lib/root-owner.js');
const { canonical, digest, createUuid } = require('./lib/format.js');
const { compoundId } = require('./lib/format.js');
const { createMemoryFiles } = require('./lib/fsi-memory.js');
const { openFiles } = require('./lib/fsi-node.js');
const { createHash } = require('./lib/sha256-node.js');

module.exports = {
  installStorageOwner,
  connectStorageOwner,
  attachStorageIo,
  serveStorageIo,
  canonical,
  compoundId,
  digest,
  createUuid,
  createMemoryFiles,
  openFiles,
  createHash,
};
