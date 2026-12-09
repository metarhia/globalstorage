'use strict';

const { installStorageOwner } = require('./lib/root-owner.js');
const { connectStorageOwner } = require('./lib/root-owner.js');
const { attachStorageIo, serveStorageIo } = require('./lib/root-owner.js');
const { KeyStore, verifyKeyHistory } = require('./lib/keys.js');
const { BinaryStore } = require('./lib/binary.js');
const { serveMedia } = require('./lib/media.js');
const { canonical, digest, createUuid } = require('./lib/format.js');
const { compoundId } = require('./lib/format.js');
const { createMemoryFiles } = require('./lib/fsi-memory.js');
const { openFiles } = require('./lib/fsi-node.js');
const { createHash } = require('./lib/sha256-node.js');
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
  BinaryStore,
  serveMedia,
  canonical,
  compoundId,
  digest,
  createUuid,
  createMemoryFiles,
  openFiles,
  createHash,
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
