'use strict';

const { Storage, open } = require('./lib/storage.js');
const { installStorageOwner, connectStorageOwner } = require('./lib/owner.js');
const { attachStorageIo, serveStorageIo } = require('./lib/owner.js');
const { Reference, Record, Collection } = require('./lib/views.js');
const { Blockchain, openChain } = require('./lib/chain.js');
const { Checkpoints, compareAnchor } = require('./lib/checkpoints.js');
const {
  verifyProof,
  verifyInclusion,
  verifyCheckpoint,
  verifyReceipt,
} = require('./lib/checkpoints.js');
const { SmartContract, DataReader } = require('./lib/contract.js');
const { KeyStore, verifyKeyHistory } = require('./lib/keys.js');
const { BinaryStore } = require('./lib/binary.js');
const { serveMedia } = require('./lib/media.js');
const { Permissions } = require('./lib/permissions.js');
const { verifyEntries, entryPath, skipOf } = require('./lib/entries.js');
const periods = require('./lib/periods.js');
const { PERIOD_TABLE, periodStart, periodEnd, periodHash } = periods;
const { verifyPeriodRecord, verifyEntryProof } = periods;
const { comparePeriodRecords } = periods;
const { registerStorage } = require('./lib/sync.js');
const { canonical, digest, createUuid } = require('./lib/format.js');
const { compoundId } = require('./lib/format.js');
const { createMemoryFiles } = require('./lib/fsi-memory.js');
const { openFiles } = require('./lib/fsi-node.js');
const { KINDS, diff, merge, materialize } = require('./lib/crdt.js');
const { setAdd, setRemove, rgaInsert } = require('./lib/crdt.js');
const { createHash } = require('./lib/sha256-node.js');
const { assign, latestTime, isDelta } = require('./lib/crdt.js');
const crypto = require('./lib/crypto.js');
const { generateKeys, importKey, exportKey, sign, verify } = crypto;
const { sealBytes, openBytes, sealJson, openJson } = crypto;
const { sealEnvelope, openEnvelope, deriveSessionKeys } = crypto;

module.exports = {
  Storage,
  open,
  installStorageOwner,
  connectStorageOwner,
  attachStorageIo,
  serveStorageIo,
  Reference,
  Record,
  Collection,
  Blockchain,
  openChain,
  Checkpoints,
  compareAnchor,
  verifyProof,
  verifyInclusion,
  verifyCheckpoint,
  verifyReceipt,
  SmartContract,
  DataReader,
  KeyStore,
  verifyKeyHistory,
  BinaryStore,
  serveMedia,
  Permissions,
  verifyEntries,
  entryPath,
  skipOf,
  PERIOD_TABLE,
  periodStart,
  periodEnd,
  periodHash,
  verifyPeriodRecord,
  verifyEntryProof,
  comparePeriodRecords,
  registerStorage,
  canonical,
  compoundId,
  digest,
  createUuid,
  createMemoryFiles,
  openFiles,
  KINDS,
  diff,
  merge,
  setAdd,
  setRemove,
  rgaInsert,
  materialize,
  isDelta,
  assign,
  latestTime,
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
