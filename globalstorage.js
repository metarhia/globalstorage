'use strict';

const { installStorageOwner, connectStorageOwner } = require('./lib/owner.js');
const { attachStorageIo, serveStorageIo } = require('./lib/owner.js');
const { canonical, digest, createUuid } = require('./lib/format.js');
const { compoundId } = require('./lib/format.js');
const { createMemoryFiles } = require('./lib/fsi-memory.js');
const { openFiles } = require('./lib/fsi-node.js');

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
};
