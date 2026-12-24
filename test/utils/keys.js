'use strict';

const { exportKey, cryptoBase64Url, sign } = require('../../lib/crypto.js');
const { generateKeys } = require('../../lib/crypto.js');

const ENDORSEMENT = 'gs:key-endorsement:1';

const createUnlockKey = async () => (await generateKeys('data')).secretKey;

// Storages that synchronize an encrypted entity hold one data key
const shared = generateKeys('data');

const shareDataKey = async (storage) =>
  storage.keys.import('data', 'data', await shared);

const readKeyRecord = async (files, id) =>
  JSON.parse(await files.read('keys', `${id}.json`));

const writeKeyRecord = (files, record) =>
  files.write('keys', `${record.id}.json`, JSON.stringify(record));

const spkiOf = async (publicKey) =>
  cryptoBase64Url(await exportKey(publicKey, 'spki'));

const sideOf = (entry) => {
  const { version, created, publicKey } = entry;
  return { version, created, publicKey };
};

const linkOf = (record, from, to) => {
  const { id, purpose, algorithm } = record;
  return { id, purpose, algorithm, from: sideOf(from), to: sideOf(to) };
};

// A file writer appends a version of its own key after the current one.
// It proves its own key over the link, as it can, and keeps the
// endorsement of the version it displaces, as it cannot sign one
const plantVersion = async (files, id, planted, fields = {}) => {
  const record = await readKeyRecord(files, id);
  const { version, created, sealed, publicKey, privateKey } = record;
  const { endorsement, proof } = record;
  const material = { publicKey, privateKey, secret: null };
  const displaced = { version, created, ...material, sealed };
  record.history.push({ ...displaced, endorsement, proof });
  record.version = version + 1;
  record.publicKey = await spkiOf(planted.publicKey);
  const link = linkOf(record, displaced, record);
  record.proof = await sign(planted.privateKey, ENDORSEMENT, link);
  Object.assign(record, fields);
  await writeKeyRecord(files, record);
  return record;
};

module.exports = {
  ENDORSEMENT,
  createUnlockKey,
  shareDataKey,
  readKeyRecord,
  writeKeyRecord,
  spkiOf,
  linkOf,
  plantVersion,
};
