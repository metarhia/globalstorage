'use strict';

const { installStorageOwner, connectStorageOwner } = require('./lib/owner.js');
const { attachStorageIo, serveStorageIo } = require('./lib/owner.js');
const { KeyStore, verifyKeyHistory } = require('./lib/keys.js');
const { canonical, digest, createUuid } = require('./lib/format.js');
const { compoundId } = require('./lib/format.js');
const { createMemoryFiles } = require('./lib/fsi-memory.js');
const { openFiles } = require('./lib/fsi-node.js');
const crypto = require('./lib/crypto.js');
const { generateKeys, importKey, exportKey, sign, verify } = crypto;
const { sealBytes, openBytes, sealJson, openJson } = crypto;
const { sealEnvelope, openEnvelope, deriveSessionKeys } = crypto;

module.exports = {
  installStorageOwner,
  connectStorageOwner,
  attachStorageIo,
  serveStorageIo,
  KeyStore,
  verifyKeyHistory,
  canonical,
  compoundId,
  digest,
  createUuid,
  createMemoryFiles,
  openFiles,
  generateKeys,
  importKey,
  exportKey,
  sign,
  verify,
  sealBytes,
  openBytes,
  sealJson,
  openJson,
  sealEnvelope,
  openEnvelope,
  deriveSessionKeys,
};
