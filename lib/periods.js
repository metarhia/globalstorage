'use strict';

const { codedError, digest, hasExactKeys, HEX } = require('./format.js');
const { canonical } = require('./format.js');
const { isDigest, isJson, isNatural, isPlainObject } = require('./format.js');
const { isRecordId, trimOldest } = require('./format.js');
const { createUuid, isUuid, runAll } = require('./format.js');
const { readJsonState, writeJsonState } = require('./fsi-common.js');
const { isFilesGone } = require('./fsi-common.js');
const entries = require('./entries.js');
const { ENTRIES_FOLDER, ENTRY_HEAD, BLOCK_ENTRIES, PERIOD_MS } = entries;
const { blockOf } = entries;
const { blockName, listFolder, entryList, entryGenesis } = entries;
const { isHead, isBlock, isErased, entryHash, linkTo, skipOf } = entries;
const { entryPath, missingEntry, verifyEntries, isEmptyHead } = entries;
const { otherRoute } = entries;
const { entryProofLink, isEntryProofLink } = entries;
const { CHANGE_ENTITY } = entries;
const { RECORDS_FOLDER } = require('./records.js');
const { verify, signAs, verifyAs } = require('./crypto.js');
const { exportKey, importKey } = require('./crypto.js');
const { cryptoBase64Url, cryptoFromBase64Url } = require('./crypto.js');
const { isLockError, isKeyVersion, keySigner } = require('./keys.js');
const merkle = require('./merkle.js');
const { MERKLE_EMPTY, leafHash, nodeHash, splitOf, merkleRoot } = merkle;
const { verifyInclusion } = require('./merkle.js');

const PERIODS_FOLDER = 'periods';
const PERIOD_STATE = 'state.json';
const PERIOD_RECORDS = 'periods/records';
const PERIOD_CHANGES = 'periods/changed';
const PERIOD_MARKS = 'periods/marks';
const PERIOD_PINNED = 'periods/pinned';
const PERIOD_PINS = 'periods/pins';
const PERIOD_TREE = 'periods/tree';
const PERIOD_CHECK_TREE = 'periods/check';
const PERIOD_CHECK = 'check.json';
const PERIOD_KEYS = 'keys.json';
const PERIOD_HALT = 'halt.json';
const PERIOD_RESTARTS = 'restarts.json';
const PERIOD_OPENINGS = 'openings.json';
// The heads of the last openings, so an administrator can name the record
// a restored disk went back to
const MAX_OPENINGS = 16;
const ED25519_BYTES = 32;
const PERIOD_DOMAIN = 'gs:period:2';
const PERIOD_GENESIS = 'gs:period:genesis:2';
const KEY_LINK_DOMAIN = 'gs:node-key:1';
const KEY_ADMIN_DOMAIN = 'gs:node-key:admin:1';
const RESTART_DOMAIN = 'gs:node-restart:1';
const MAX_REASON = 1024;
// A marked entry keeps its content for an hour of the node's time after
// the step its erasure was asked in
const ERASE_AFTER_MS = 3600000;
// The clock may move ahead of the time the node trusts by a day across a
// restart, and by a minute more than the time that elapsed while it runs;
// a larger jump holds the periods until an administrator confirms it
const CLOCK_GAP_MS = 86400000;
const CLOCK_JUMP_MS = 60000;
// Of each day that elapsed the clock may gain a minute, far more than two
// clocks of one machine drift apart
const CLOCK_GAIN = 1 / 1440;
// A reader refuses a record that ends further ahead of its own clock
const FUTURE_MS = 3600000;
const PERIOD_TIMER_SLACK_MS = 1000;
const PERIOD_TIMER_MAX_MS = 3600000;
const BLOCKS_PER_FOLDER = 4096;
// A page holds 16 nodes of one stored layer: four binary levels apart
const TREE_FAN = 16;
const TREE_LAYER = 4;
const TREE_CACHE = 64;
const CLOSE_BATCH = 1024;
const LINK_BLOCKS = 8;
const MAX_PROBLEMS = 100;
const RECORD_FIELDS = [
  'node',
  'seq',
  'start',
  'end',
  'root',
  'count',
  'signerVersion',
  'prev',
  'skip',
];
const SIGNED_RECORD = RECORD_FIELDS.concat('signature');
const CHAIN_HEAD_FIELDS = ['seq', 'start', 'hash'];
const CHAIN_FIELDS = ['time', 'size', 'head'];
const CLOSING_FIELDS = [...CHAIN_FIELDS, 'closing'];
const MARK_FIELDS = ['entity', 'scope', 'seq', 'period', 'mark'];
const NODE_KEY_FIELDS = [
  'version',
  'publicKey',
  'first',
  'endorsement',
  'proof',
  'admin',
];
const NODE_KEYS_FIELDS = ['node', 'versions'];
const RESTART_FIELDS = ['node', 'seq', 'hash', 'reason', 'at', 'signature'];
const OPENING_FIELDS = ['opening', 'time', 'head'];
const HALT_FIELDS = ['record', 'restarts'];
const REFERENCE_FIELDS = ['seq', 'hash'];
const PIN_FIELDS = ['index', 'seq', 'hash', 'path'];
const PROOF_FIELDS = ['entity', 'scope', 'entries', 'index', 'path', 'record'];

const damagedPeriods = (what) =>
  codedError('ECORRUPT', `Period hashes: ${what} is damaged`);

const notCovered = (seq) =>
  codedError('ENOTFOUND', `Entry ${seq} is not in a closed period yet`);

const periodsRequired = () =>
  codedError('ECONFLICT', 'The storage keeps period hashes: pass `periods`');

const periodsLate = () =>
  codedError('ECONFLICT', 'Period hashes start before the first write');

const closeUnfinished = () =>
  codedError('EBUSY', 'A period close is unfinished: proofs wait for it');

// Start of the step of `PERIOD_MS` that holds `timeMs`, aligned to the
// Unix epoch
const stepOf = (timeMs) => Math.floor(timeMs / PERIOD_MS) * PERIOD_MS;

const recordBody = (record) => ({
  node: record.node,
  seq: record.seq,
  start: record.start,
  end: record.end,
  root: record.root,
  count: record.count,
  signerVersion: record.signerVersion,
  prev: record.prev,
  skip: record.skip,
});

const isRecordBody = (value) =>
  hasExactKeys(value, RECORD_FIELDS) &&
  isRecordId(value.node) &&
  isNatural(value.seq) &&
  value.seq > 0 &&
  isNatural(value.start) &&
  isNatural(value.end) &&
  value.end > value.start &&
  isDigest(value.root) &&
  isNatural(value.count) &&
  value.count > 0 &&
  isKeyVersion(value.signerVersion) &&
  isDigest(value.prev) &&
  isDigest(value.skip);

const isPeriodRecord = (value) =>
  hasExactKeys(value, SIGNED_RECORD) &&
  typeof value.signature === 'string' &&
  isRecordBody(recordBody(value));

// The value a record is signed and linked by: everything but the signature
const periodHash = (record) => digest(PERIOD_DOMAIN, recordBody(record));

// What the first record of a node names as the record before it, and every
// record whose skip link reaches below the first one
const chainGenesis = (node) => digest(PERIOD_GENESIS, [node]);

const periodFolder = (block) =>
  `${PERIOD_RECORDS}/${Math.floor(block / BLOCKS_PER_FOLDER)}`;

// The proofs of pinned lists in the record `seq`, one file per list
const pinFolder = (seq) => `${PERIOD_PINS}/${seq}`;

const isPin = (value) =>
  hasExactKeys(value, PIN_FIELDS) &&
  isNatural(value.index) &&
  isNatural(value.seq) &&
  value.seq > 0 &&
  isDigest(value.hash) &&
  Array.isArray(value.path) &&
  value.path.every(isDigest);

// One kind of leaf: the newest entry of a list
const listLeaf = (slot, hash) => leafHash(`list:${slot}`, hash);

// `publicKey` is a key, or a function of the record that finds the key of
// its `signerVersion`, such as the one `verifyNodeKeys` returns: null for
// a version it does not know, false for a record outside the version.
// `isNewest` tells it the record is the newest of a path
const keyOfRecord = async (record, publicKey, isNewest) => {
  const isLookup = typeof publicKey === 'function';
  const key = isLookup ? await publicKey(record, isNewest) : publicKey;
  return key === false ? false : key || null;
};

// A version the lookup does not know is not a conflict: the reader asks
// for the newer key history. `now` is the reader's clock
const signatureProblem = async (record, publicKey, now, isNewest = false) => {
  if (!isPeriodRecord(record)) return 'Bad signature';
  if (record.end > now() + FUTURE_MS) return 'Record from the future';
  const key = await keyOfRecord(record, publicKey, isNewest);
  if (key === false) return 'Key version does not sign this record';
  if (key === null) return 'Unknown key version';
  const hash = await periodHash(record);
  const isSigned = await verify(key, PERIOD_DOMAIN, hash, record.signature);
  return isSigned ? '' : 'Bad signature';
};

const verifyPeriodRecord = async (record, publicKey, options = {}) => {
  const { now = Date.now } = options;
  const problem = await signatureProblem(record, publicKey, now);
  return problem === '';
};

const slotOfFolder = (folder) => folder.slice(folder.lastIndexOf('/') + 1);

const listOf = (entity, scope, node) =>
  entryList({ name: entity, encrypt: '' }, scope, node);

const isEntryProof = (proof) =>
  hasExactKeys(proof, PROOF_FIELDS) &&
  typeof proof.entity === 'string' &&
  typeof proof.scope === 'string' &&
  isJson(proof.entity) &&
  isJson(proof.scope) &&
  Array.isArray(proof.entries) &&
  proof.entries.length > 0 &&
  proof.entries.every(isEntryProofLink) &&
  isNatural(proof.index) &&
  Array.isArray(proof.path) &&
  proof.path.every(isDigest) &&
  isPeriodRecord(proof.record);

const refusedProof = (reason) => ({
  valid: false,
  reason,
  record: null,
  proven: null,
});

// What a proof covers of the entry a caller gives: the whole entry when it
// carries its content, which must make its digest, otherwise only the link
// at its position
const provenPart = async (entry, target) => {
  if (entry === undefined) return { problem: '', proven: 'link' };
  const isSame = entry?.seq === target.seq && entry.hash === target.hash;
  if (!isSame) {
    return { problem: 'Proof of another entry', proven: null };
  }
  const check = await verifyEntries([entry]);
  if (!check.valid) return { problem: check.reason, proven: null };
  return { problem: '', proven: entry.erased === false ? 'entry' : 'link' };
};

// Each entry of the path is linked by the one before it, newest first. A
// proof takes the one path `entryPath` gives from its newest entry down to
// the entry, and both links of its entries agree, so one record proves one
// entry at a position
const pathProblem = async (links) => {
  const from = links[0].seq;
  const to = links.at(-1).seq;
  if (from < to) return 'Entry is not linked';
  const seqs = entryPath(from, to);
  const isPath =
    seqs.length === links.length &&
    seqs.every((seq, i) => links[i].seq === seq);
  if (!isPath) return 'Not the entry path';
  for (let i = 0; i < links.length; i++) {
    const link = links[i];
    const hash = await entryHash(link);
    if (hash !== link.hash) return 'Entry hash mismatch';
    if (i === 0) continue;
    const newer = links[i - 1];
    if (linkTo(newer, link) !== link.hash) return 'Entry is not linked';
    if (link.period > newer.period) return 'Period goes back';
  }
  return otherRoute(links) > 0 ? 'Links to the entry differ' : '';
};

// '' when `record`, the newest of a path, is `trusted`, a record the
// reader keeps, or carries a signature of `publicKey`
const trustProblem = async (record, options) => {
  if (options.trusted !== undefined) {
    if (!isPeriodRecord(record)) return 'Invalid record';
    const trusted = await periodHash(options.trusted);
    const hash = await periodHash(record);
    return trusted === hash ? '' : 'Untrusted period record';
  }
  if (options.publicKey === undefined) return 'Untrusted period record';
  const { publicKey, now = Date.now } = options;
  return signatureProblem(record, publicKey, now, true);
};

const comparison = (status, record, reason) => ({
  status,
  record,
  reason,
  restart: null,
});

const isSignature = (value) => typeof value === 'string' && value !== '';

const isNodeKey = (value) =>
  hasExactKeys(value, NODE_KEY_FIELDS) &&
  isKeyVersion(value.version) &&
  isSignature(value.publicKey) &&
  isNatural(value.first) &&
  value.first > 0 &&
  (value.endorsement === null || isSignature(value.endorsement)) &&
  isSignature(value.proof) &&
  (value.admin === null || isSignature(value.admin));

// Versions in order, each from a later record than the one before
const isNodeKeys = (value) => {
  if (!hasExactKeys(value, NODE_KEYS_FIELDS)) return false;
  const { node, versions } = value;
  if (typeof node !== 'string' || !Array.isArray(versions)) return false;
  for (let i = 0; i < versions.length; i++) {
    const item = versions[i];
    if (!isNodeKey(item)) return false;
    const before = versions[i - 1];
    if (before === undefined) continue;
    if (item.version <= before.version || item.first <= before.first) {
      return false;
    }
  }
  return versions.length > 0;
};

const keySide = (entry) => {
  const { version, publicKey, first } = entry;
  return { version, publicKey, first };
};

// What the version before, the version itself and the administrator sign:
// the node and both versions, each with the first record it signs
const keyLink = (node, from, to) => {
  const source = from === null ? null : keySide(from);
  return { node, from: source, to: keySide(to) };
};

// The link of `version` in a node's key history, for the administrator
const nodeKeyLink = (history, version) => {
  if (!isNodeKeys(history)) throw new TypeError('Invalid key history');
  const at = history.versions.findIndex((item) => item.version === version);
  if (at < 0) throw new RangeError(`No key version ${version}`);
  const from = at === 0 ? null : history.versions[at - 1];
  return keyLink(history.node, from, history.versions[at]);
};

// The administrator's signature of a version of a node's key, made on a
// device that holds the administrator's private key: ECDSA P-256 or
// Ed25519, by the kind of that key
const endorseNodeKey = (history, version, privateKey) =>
  signAs(privateKey, KEY_ADMIN_DOMAIN, nodeKeyLink(history, version));

const exportedKey = async (key) =>
  cryptoBase64Url(await exportKey(key, 'spki'));

// The form of a public key in base64url by its purpose: SPKI of a P-256
// key, the 32 raw bytes of an Ed25519 one
const importPublic = (text, purpose) => {
  const bytes = cryptoFromBase64Url(text);
  const isRaw = purpose !== 'ed25519' || bytes.length === ED25519_BYTES;
  if (!isRaw) throw new TypeError('Invalid Ed25519 public key');
  return importKey(bytes, purpose, 'public');
};

// A failed import gives null for an untrusted key in a node's history.
const keyImporter = () => {
  const imported = new Map();
  return (text, purpose = 'sign') => {
    const name = `${purpose}:${text}`;
    let key = imported.get(name);
    if (key === undefined) {
      key = Promise.resolve()
        .then(() => importPublic(text, purpose))
        .catch(() => null);
      imported.set(name, key);
    }
    return key;
  };
};

const never = () => Infinity;

const isSigned = (key, domain, value, signature) => {
  if (key === null || signature === null) return false;
  return verify(key, domain, value, signature).catch(() => false);
};

// A raw Ed25519 key names its kind: a key is never told by its length
const isRawAdminKey = (value) =>
  hasExactKeys(value, ['ed25519']) && isSignature(value.ed25519);

const isPublicSigning = (key) => {
  const { name, namedCurve } = key.algorithm;
  const isEcdsa = name === 'ECDSA' && namedCurve === 'P-256';
  return key.type === 'public' && (name === 'Ed25519' || isEcdsa);
};

// A supplied admin key must import, even when another key signs.
const adminKeys = async (admin, keyOf = keyImporter()) => {
  const value = typeof admin === 'function' ? await admin() : admin;
  if (value === null || value === undefined) return [];
  const list = Array.isArray(value) ? value : [value];
  const keys = [];
  for (const item of list) {
    let key = item;
    if (typeof item === 'string') key = await keyOf(item);
    else if (isRawAdminKey(item)) key = await keyOf(item.ed25519, 'ed25519');
    if (!(key instanceof globalThis.CryptoKey) || !isPublicSigning(key)) {
      throw new TypeError('Invalid key in the admin option');
    }
    keys.push(key);
  }
  return keys;
};

// A signature counts when one of the present administrators made it
const isAdminSigned = async (keys, domain, value, signature) => {
  if (!isSignature(signature)) return false;
  for (const key of keys) {
    const isMade = await verifyAs(key, domain, value, signature).catch(
      () => false,
    );
    if (isMade) return true;
  }
  return false;
};

const keysResult = (reason, history, counted, keyOf) => {
  const { node, versions } = history;
  const list = versions.map((item, i) => {
    const { version, publicKey, first } = item;
    return { version, publicKey, first, endorsed: counted[i] === true };
  });
  // A version signs the records of the history's node from its `first`
  // to the next one's. A history with a problem of its own, as a missing
  // trusted version, signs nothing; one waiting for an endorsement signs
  // by the others. A replaced version signs no newest record of a path:
  // its thief signs in its range too, and only a record of the next
  // version, linked above, tells the node's records from the thief's
  const publicKey = async (record, isNewest = false) => {
    if (reason !== '' || record?.node !== node) return null;
    const version = record.signerVersion;
    const at = list.findIndex((item) => item.version === version);
    if (at < 0 || !list[at].endorsed) return null;
    const next = list[at + 1];
    if (isNewest === true && next !== undefined) return false;
    const isAfter = record.seq >= list[at].first;
    const isBefore = next === undefined || record.seq < next.first;
    return isAfter && isBefore ? keyOf(list[at].publicKey) : false;
  };
  const broken = list.find((item) => !item.endorsed);
  const problem = broken ? `Version ${broken.version} is not endorsed` : '';
  const valid = reason === '' && broken === undefined;
  return { valid, reason: reason || problem, versions: list, publicKey };
};

// Link `at` of a history: the version proves its own key over it, and the
// version before endorsed it, unless nothing did
const linkCheck = async (history, at, keyOf) => {
  const { node, versions } = history;
  const from = at === 0 ? null : versions[at - 1];
  const to = versions[at];
  const link = keyLink(node, from, to);
  const own = await keyOf(to.publicKey);
  const isProven = await isSigned(own, KEY_LINK_DOMAIN, link, to.proof);
  const before = from === null ? null : await keyOf(from.publicKey);
  const signature = to.endorsement;
  const isEndorsed = await isSigned(before, KEY_LINK_DOMAIN, link, signature);
  return { link, isProven, isEndorsed };
};

const isTrustedKey = (value) =>
  isPlainObject(value) &&
  isKeyVersion(value.version) &&
  isSignature(value.publicKey);

// The key history of a node, checked from the administrator's public key
// `admin` or from a version the reader kept, `trusted`. With `admin` a
// version counts when the administrator signed its link and it proves its
// own key, whether the version before endorsed it or, after a lost key
// store, nothing did; with `trusted` alone, when every link from the
// trusted version to it is signed by both sides. `publicKey(record)` gives
// the key of the record's `signerVersion` for the records from its `first`
// to the next version's
const verifyNodeKeys = async (history, options = {}) => {
  const { trusted = null, seen = 0 } = options;
  if (trusted !== null && !isTrustedKey(trusted)) {
    throw new TypeError('Invalid trusted key version');
  }
  if (!isNatural(seen)) throw new TypeError('Invalid seen key version');
  const keyOf = keyImporter();
  const keys = await adminKeys(options.admin, keyOf);
  const admin = keys.length > 0 ? keys : null;
  if (admin === null && trusted === null) {
    throw new TypeError('A key history is checked from admin or trusted');
  }
  if (!isNodeKeys(history)) {
    const none = { node: '', versions: [] };
    return keysResult('Invalid key history', none, [], keyOf);
  }
  const { versions } = history;
  const counted = versions.map(() => false);
  let reason = '';
  // A history cut below a version the reader has seen gives back the
  // records of a replaced key
  if (seen > (versions.at(-1)?.version ?? 0)) {
    reason = `The history ends below version ${seen}`;
  } else if (trusted !== null) {
    const at = versions.findIndex((item) => item.version === trusted.version);
    const isSame = at >= 0 && versions[at].publicKey === trusted.publicKey;
    if (at < 0) {
      reason = 'The trusted version is missing';
    } else if (!isSame) {
      reason = 'Another key under the trusted version';
    } else if (admin === null) {
      counted[at] = true;
      for (let i = at + 1; i < versions.length && counted[i - 1]; i++) {
        const check = await linkCheck(history, i, keyOf);
        counted[i] = check.isProven && check.isEndorsed;
      }
      for (let i = at - 1; i >= 0 && counted[i + 1]; i--) {
        const check = await linkCheck(history, i + 1, keyOf);
        counted[i] = check.isProven && check.isEndorsed;
      }
    }
  }
  if (admin !== null) {
    for (let i = 0; i < versions.length; i++) {
      const check = await linkCheck(history, i, keyOf);
      const signature = versions[i].admin;
      const isAdmitted = await isAdminSigned(
        admin,
        KEY_ADMIN_DOMAIN,
        check.link,
        signature,
      );
      const isFounded = versions[i].endorsement === null || check.isEndorsed;
      counted[i] = isAdmitted && check.isProven && isFounded;
    }
  }
  return keysResult(reason, history, counted, keyOf);
};

const isReason = (value) =>
  typeof value === 'string' && value.length <= MAX_REASON && isJson(value);

const isRestart = (value) =>
  hasExactKeys(value, RESTART_FIELDS) &&
  typeof value.node === 'string' &&
  isNatural(value.seq) &&
  isDigest(value.hash) &&
  isReason(value.reason) &&
  isNatural(value.at) &&
  value.at > 0 &&
  isSignature(value.signature);

const restartBody = (restart) => {
  const { node, seq, hash, reason, at } = restart;
  return { node, seq, hash, reason, at };
};

const isSameRestart = (a, b) =>
  canonical(restartBody(a)) === canonical(restartBody(b));

// The administrator signs where the node resumes after a restore.
const signRestart = async (body, privateKey) => {
  const at = body?.at ?? Date.now();
  const signed = { ...restartBody({ ...body, at }), signature: 'unsigned' };
  if (!isRestart(signed)) throw new TypeError('Invalid restart');
  const value = restartBody(signed);
  const signature = await signAs(privateKey, RESTART_DOMAIN, value);
  return { ...value, signature };
};

const isRestartSigned = (restart, keys) =>
  isAdminSigned(keys, RESTART_DOMAIN, restartBody(restart), restart.signature);

// A hint for the person deciding between histories. It changes no verdict.
const withHint = async (status, record, reason, keys, options) => {
  const result = comparison(status, record, reason);
  const { restarts, now = Date.now } = options;
  if (!Array.isArray(restarts) || keys.length === 0) return result;
  const limit = now() + FUTURE_MS;
  for (const item of restarts) {
    if (!isRestart(item) || item.node !== record.node) continue;
    if (item.seq > record.seq || item.at > limit) continue;
    if (result.restart !== null && result.restart.at >= item.at) continue;
    if (await isRestartSigned(item, keys)) result.restart = item;
  }
  return result;
};

// Each record of a path is named by a link of the one before it, newer
// first, of one node, and ends by the start of the newer one; a first
// record and a skip link below it name the genesis of the node. Key
// versions only grow, so a newer record never names an older version: a
// thief with a replaced version cannot sign above the next one. No link
// jumps over the target of a skip link that starts above it, so each path
// between two records holds the targets of the links on the direct one, and
// comparing both links of every record leaves one history below a record
const chainProblem = async (path, node) => {
  const genesis = await chainGenesis(node);
  const links = [];
  for (let i = 0; i < path.length; i++) {
    const record = path[i];
    if (!isPeriodRecord(record)) return 'Invalid record';
    if (record.node !== node) return 'Record of another node';
    const isFirst = record.seq === 1 && record.prev !== genesis;
    const isLow = skipOf(record.seq) === 0 && record.skip !== genesis;
    if (isFirst || isLow) return 'Wrong chain start';
    const { seq, prev, skip } = record;
    const hash = await periodHash(record);
    links.push({ seq, hash, prev, skip });
    if (i === 0) continue;
    const newer = path[i - 1];
    if (linkTo(newer, record) !== hash) return 'Not linked to the record';
    if (record.end > newer.start) return 'Period goes back';
    if (record.signerVersion > newer.signerVersion) {
      return 'Key version goes back';
    }
  }
  return otherRoute(links) > 0 ? 'Links to the record differ' : '';
};

// The records a node gives from its newest one down to the one a reader
// kept, each named by a link of the one before it, as `path()` gives them.
// The newest is `trusted` or signed by `publicKey`, and `now` is the
// reader's clock. 'same' or 'extends' accept the newest record, which the
// reader keeps instead; 'rollback' when the node has no record as new as
// the kept one; 'conflict' when the path reaches the kept seq with another
// record. Without a kept record only the newest one is checked.
const comparePeriodRecords = async (kept, path, options = {}) => {
  if (kept !== null && !isPeriodRecord(kept)) {
    throw new TypeError('Invalid kept period record');
  }
  const keys = await adminKeys(options.admin);
  if (!Array.isArray(path) || path.length === 0) {
    return comparison('unverifiable', null, 'No records');
  }
  const newest = path[0];
  const untrusted = await trustProblem(newest, options);
  if (untrusted !== '') return comparison('unverifiable', newest, untrusted);
  if (kept === null) return comparison('extends', newest, '');
  if (newest.node !== kept.node) {
    return comparison('unverifiable', newest, 'Record of another node');
  }
  const problem = await chainProblem(path, kept.node);
  if (problem !== '') return comparison('unverifiable', newest, problem);
  const keptHash = await periodHash(kept);
  const onPath = path.find((record) => record.seq === kept.seq);
  const onPathHash = onPath ? await periodHash(onPath) : '';
  if (onPathHash === keptHash) {
    const status = newest.seq === kept.seq ? 'same' : 'extends';
    return comparison(status, newest, '');
  }
  if (onPath !== undefined) {
    const reason = 'Another record under the kept seq';
    return withHint('conflict', onPath, reason, keys, options);
  }
  if (newest.seq < kept.seq) {
    return withHint('rollback', newest, 'The chain went back', keys, options);
  }
  const last = path.at(-1);
  return comparison('unverifiable', last, 'The path misses the kept record');
};

const isRecordReference = (value) =>
  hasExactKeys(value, REFERENCE_FIELDS) &&
  isNatural(value.seq) &&
  value.seq > 0 &&
  isDigest(value.hash);

// A record another device checked, as `{ seq, hash }` in an entry it
// signed, against the record this reader kept. `path` holds both records,
// newest first and each linked to the one before, as
// `periods.path(lower, upper)` gives it between the two seqs, or from a
// newer record when a replaced key version signed the upper one. 'same'
// for the kept record; 'extends' when the reference is newer, signed and
// linked down to the kept record, which the reader may keep instead;
// 'behind' when it is older and linked from the kept record; 'conflict'
// when a seq holds another record than the reader or the author checked:
// the node showed two histories. A path that leaves the kept record counts
// only with its newest record `trusted` or signed by the current key
// version. 'unverifiable' otherwise.
const compareRecordReference = async (kept, reference, path, options = {}) => {
  if (!isPeriodRecord(kept)) throw new TypeError('Invalid kept period record');
  if (!isRecordReference(reference)) {
    throw new TypeError('Invalid record reference');
  }
  const keys = await adminKeys(options.admin);
  const keptHash = await periodHash(kept);
  if (reference.seq === kept.seq) {
    if (reference.hash === keptHash) return comparison('same', kept, '');
    const reason = 'Another record under the seq';
    return withHint('conflict', kept, reason, keys, options);
  }
  if (!Array.isArray(path) || path.length === 0) {
    return comparison('unverifiable', null, 'No records');
  }
  const newest = path[0];
  const problem = await chainProblem(path, kept.node);
  if (problem !== '') return comparison('unverifiable', newest, problem);
  const keptOn = path.find((record) => record.seq === kept.seq);
  const referencedOn = path.find((record) => record.seq === reference.seq);
  if (keptOn === undefined || referencedOn === undefined) {
    return comparison('unverifiable', null, 'The path misses the records');
  }
  // Only a signed path shows another history: the newest record is the
  // kept one or carries the node's signature, which covers those below
  const top = await periodHash(newest);
  if (top !== keptHash) {
    const untrusted = await trustProblem(newest, options);
    if (untrusted !== '') return comparison('unverifiable', newest, untrusted);
  }
  const keptAt = await periodHash(keptOn);
  if (keptAt !== keptHash) {
    const reason = 'Another record under the kept seq';
    return withHint('conflict', keptOn, reason, keys, options);
  }
  const referenced = await periodHash(referencedOn);
  if (referenced !== reference.hash) {
    const reason = 'Another record under the seq';
    return withHint('conflict', referencedOn, reason, keys, options);
  }
  const isNewer = reference.seq > kept.seq;
  return comparison(isNewer ? 'extends' : 'behind', referencedOn, '');
};

// The record of a proof stands alone, the newest of its path, or on
// `path`: records newest first, each linked to the one before, as
// `periods.path()` gives them, whose newest record is the `kept` one,
// `trusted` or signed. A replaced key version signs no newest record, so
// its records need a path up to a record of the next version. With `kept`,
// the path holds the kept record too
const anchorProblem = async (record, options) => {
  const { kept, path = [] } = options;
  if (kept !== undefined && !isPeriodRecord(kept)) {
    throw new TypeError('Invalid kept period record');
  }
  if (!Array.isArray(path)) throw new TypeError('Invalid period path');
  const chain = path.length === 0 ? [record] : path;
  const problem =
    path.length === 0 ? '' : await chainProblem(path, record.node);
  if (problem !== '') return problem;
  const hash = await periodHash(record);
  const on = chain.find((item) => item.seq === record.seq);
  const onHash = on === undefined ? '' : await periodHash(on);
  if (onHash !== hash) return 'The path misses the record';
  const top = await periodHash(chain[0]);
  if (kept !== undefined) {
    const keptHash = await periodHash(kept);
    const keptOn = chain.find((item) => item.seq === kept.seq);
    if (keptOn === undefined) return 'The path misses the kept record';
    const keptAt = await periodHash(keptOn);
    if (keptAt !== keptHash) return 'Record does not fit the kept one';
    if (top === keptHash) return '';
  }
  return trustProblem(chain[0], options);
};

// A proof from a node, checked without a storage: the skip-link path from
// the newest entry of the list in a record's period down to the entry,
// then the path of that list's leaf to the record's root
const verifyEntryProof = async (proof, options = {}) => {
  if (!isEntryProof(proof)) return refusedProof('Invalid proof');
  const { entity, scope, entries: links, index, path, record } = proof;
  const problem = await pathProblem(links);
  if (problem !== '') return refusedProof(problem);
  const { problem: refused, proven } = await provenPart(
    options.entry,
    links.at(-1),
  );
  if (refused !== '') return refusedProof(refused);
  const newest = links[0];
  if (newest.period >= record.end) {
    return refusedProof('Entry is newer than its period');
  }
  const slot = slotOfFolder(listOf(entity, scope, record.node).folder);
  const leaf = await listLeaf(slot, newest.hash);
  const { root, count: size } = record;
  const isIncluded = await verifyInclusion({ leaf, index, size, path, root });
  if (!isIncluded) return refusedProof('Not included in the period');
  const untrusted = await anchorProblem(record, options);
  if (untrusted !== '') return refusedProof(untrusted);
  return { valid: true, reason: '', record, proven };
};

const markerName = (period, slot) => `${period}-${slot}.json`;

const markerPeriod = (name) => {
  const period = Number(name.slice(0, name.indexOf('-')));
  if (!isNatural(period)) throw damagedPeriods(`change marker ${name}`);
  return period;
};

// Slots of the lists that changed in each of `periods`, in ascending order
const markedSlots = (names, periods) => {
  const marked = new Map(periods.map((period) => [period, []]));
  for (let i = 0; i < names.length; i++) {
    const name = names[i];
    const slots = marked.get(markerPeriod(name));
    if (slots === undefined) continue;
    const slot = name.slice(name.indexOf('-') + 1, -5);
    if (!isDigest(slot)) throw damagedPeriods(`change marker ${name}`);
    slots.push(slot);
  }
  for (const slots of marked.values()) slots.sort();
  return marked;
};

// A mark is named by the step it was made in, then by its entry
const markOf = (list, seq) => `-${slotOfFolder(list.folder)}-${seq}.json`;

const markName = (step, list, seq) => `${step}${markOf(list, seq)}`;

const markStep = (name) => {
  const step = Number(name.slice(0, name.indexOf('-')));
  if (!isNatural(step)) throw damagedPeriods(`erase mark ${name}`);
  return step;
};

const isMark = (value) =>
  hasExactKeys(value, MARK_FIELDS) &&
  typeof value.entity === 'string' &&
  typeof value.scope === 'string' &&
  isNatural(value.seq) &&
  isNatural(value.period) &&
  isNatural(value.mark) &&
  value.mark > value.seq;

// The newest record: its seq, the start of its period and its hash
const isChainHead = (head) =>
  hasExactKeys(head, CHAIN_HEAD_FIELDS) &&
  isNatural(head.seq) &&
  head.seq > 0 &&
  isNatural(head.start) &&
  isDigest(head.hash);

// `closing`: the period whose close changed the tree and is not saved;
// `opening`: the opening of the root that saved the state
const isChainState = (state) => {
  if (!isPlainObject(state)) return false;
  const { opening, ...rest } = state;
  if (opening !== undefined && !isUuid(opening)) return false;
  const isClosing = Object.hasOwn(rest, 'closing');
  const fields = isClosing ? CLOSING_FIELDS : CHAIN_FIELDS;
  if (!hasExactKeys(rest, fields)) return false;
  if (isClosing && !isNatural(rest.closing)) return false;
  const { time, size, head } = rest;
  if (!isNatural(time) || !isNatural(size)) return false;
  return head === null || isChainHead(head);
};

const isOpening = (value) =>
  hasExactKeys(value, OPENING_FIELDS) &&
  isUuid(value.opening) &&
  isNatural(value.time) &&
  (value.head === null || isChainHead(value.head));

// Keep both sides of a drop in the head and the latest opening. When
// they fill the list the oldest goes first.
const keepOpenings = (list) => {
  if (list.length <= MAX_OPENINGS) return list;
  const seq = (i) => list[i]?.head?.seq ?? 0;
  for (let i = 0; i < list.length - 1; i++) {
    if (seq(i - 1) <= seq(i) && seq(i) <= seq(i + 1)) {
      return list.toSpliced(i, 1);
    }
  }
  return list.slice(1);
};

const isLeafItem = (item) =>
  Array.isArray(item) &&
  item.length === 3 &&
  isDigest(item[0]) &&
  isNatural(item[1]) &&
  item[1] > 0 &&
  isDigest(item[2]);

const isTreePage = (page, height) =>
  Array.isArray(page) &&
  page.length <= TREE_FAN &&
  page.every(height === 0 ? isLeafItem : isDigest);

const byNumber = (a, b) => a - b;

const isEarlier = (a, b) =>
  a.period < b.period || (a.period === b.period && a.index < b.index);

const heapPush = (heap, item) => {
  heap.push(item);
  let at = heap.length - 1;
  while (at > 0) {
    const parent = Math.floor((at - 1) / 2);
    if (!isEarlier(heap[at], heap[parent])) return;
    const swap = heap[parent];
    heap[parent] = heap[at];
    heap[at] = swap;
    at = parent;
  }
};

const heapPop = (heap) => {
  const top = heap[0];
  const last = heap.pop();
  if (heap.length === 0) return top;
  heap[0] = last;
  let at = 0;
  for (;;) {
    const left = at * 2 + 1;
    const right = left + 1;
    let least = at;
    if (left < heap.length && isEarlier(heap[left], heap[least])) {
      least = left;
    }
    if (right < heap.length && isEarlier(heap[right], heap[least])) {
      least = right;
    }
    if (least === at) return top;
    const swap = heap[least];
    heap[least] = heap[at];
    heap[at] = swap;
    at = least;
  }
};

const periodProblem = (period, reason, list = null, seq = 0, id = '') => ({
  period,
  entity: list?.entity ?? '',
  scope: list?.scope ?? '',
  seq,
  id,
  reason,
});

const recordProblem = (record, reason) =>
  periodProblem(record.start, reason, null, record.seq);

const replayProblem = async (links, entry, cursor, genesis) => {
  const hash = await entryHash(entry);
  if (hash !== entry.hash) return 'Entry hash mismatch';
  if (entry.prev !== cursor.prev) return 'Entry is not linked';
  const position = skipOf(entry.seq);
  const skip = position === 0 ? genesis : (await links.at(position)).hash;
  if (entry.skip !== skip) return 'Skip link mismatch';
  if (entry.period < cursor.last) return 'Period goes back';
  if (!isErased(entry)) return '';
  const mark = entry.body?.mark;
  const isMarked = isNatural(mark) && mark > entry.seq;
  return isMarked && mark <= links.head.seq ? '' : 'Erased without a mark';
};

// A node accepts no entry after its open period, and the appends of a
// list follow its newest entry there
const futureProblem = async (links, open) => {
  const { head, list } = links;
  const newest = await links.at(head.seq);
  const period = Math.max(head.period, newest.period);
  if (period <= open) return null;
  const problem = 'Period from the future';
  return periodProblem(period, problem, list, head.seq);
};

// A storage that keeps period hashes never opens without them: its
// appends would mark no list as changed
const loadPeriods = async (files, chain, replica) => {
  if (chain !== null) {
    await chain.load(replica);
    return;
  }
  const text = await files.read(PERIODS_FOLDER, PERIOD_STATE);
  if (text !== undefined) throw periodsRequired();
};

// The stored entries of one list, read by their links only: contents stay
// sealed. Copies of lists of other storages are no part of the periods
class ListLinks {
  #files = null;
  #blocks = new Map();
  list = null;
  head = null;

  constructor(files, list, head) {
    this.#files = files;
    this.list = list;
    this.head = head;
  }

  async #block(block) {
    const known = this.#blocks.get(block);
    if (known) return known;
    const list = this.list;
    const name = blockName(block);
    const stored = await readJsonState(this.#files, list.folder, name);
    if (!isBlock(stored, list, block)) {
      throw damagedPeriods(`block ${block} of ${list.folder}`);
    }
    this.#blocks.set(block, stored.entries);
    trimOldest(this.#blocks, LINK_BLOCKS);
    return stored.entries;
  }

  async at(seq) {
    const head = this.head;
    const sealed = head.seq - head.tail.length;
    if (seq > sealed) return head.tail[seq - sealed - 1];
    const block = blockOf(seq);
    const stored = await this.#block(block);
    return stored[seq - block * BLOCK_ENTRIES - 1];
  }

  // The newest entry accepted in or before `period`, null before the first
  async newest(period) {
    const head = this.head;
    if (head.period <= period) return this.at(head.seq);
    let found = null;
    let low = 1;
    let high = head.seq;
    while (low <= high) {
      const middle = Math.floor((low + high) / 2);
      const entry = await this.at(middle);
      if (entry.period <= period) {
        found = entry;
        low = middle + 1;
      } else {
        high = middle - 1;
      }
    }
    return found;
  }
}

const openLinks = async (files, folder, node) => {
  const head = await readJsonState(files, folder, ENTRY_HEAD);
  if (head === undefined || head?.copy === true) return null;
  const isNamed = typeof head?.entity === 'string';
  const list = isNamed ? listOf(head.entity, head.scope, node) : null;
  const isOwn = list !== null && list.folder === folder;
  if (isOwn && isEmptyHead(head, list)) return null;
  if (!isOwn || !isHead(head, list)) {
    throw damagedPeriods(`head of ${folder}`);
  }
  return new ListLinks(files, list, head);
};

// A binary Merkle tree with one leaf per list, in the order lists entered
// the periods, shaped as RFC 9162. Pages of 16 nodes are stored for every
// fourth binary level: the leaves `[slot, seq, hash]`, then the roots of
// complete 16-node pages below. Nodes between them are computed from one
// page, and the right edge of a tree from the complete nodes in it
class ListTree {
  #files = null;
  #folder = '';
  #pages = new Map();

  constructor(files, folder) {
    this.#files = files;
    this.#folder = folder;
  }

  #location(height, number) {
    const folder = `${this.#folder}/${height}/${HEX[number % 256]}`;
    return { folder, name: `${number}.json` };
  }

  #remember(key, page) {
    this.#pages.delete(key);
    this.#pages.set(key, page);
    trimOldest(this.#pages, TREE_CACHE);
  }

  // A cached page is shared: a change copies it first
  async #page(height, number) {
    const key = `${height}:${number}`;
    const cached = this.#pages.get(key);
    if (cached) return cached;
    const { folder, name } = this.#location(height, number);
    const stored = await readJsonState(this.#files, folder, name);
    const page = stored ?? [];
    if (!isTreePage(page, height)) {
      throw damagedPeriods(`tree page ${height}/${number}`);
    }
    this.#remember(key, page);
    return page;
  }

  async #save(height, number, page) {
    const { folder, name } = this.#location(height, number);
    await writeJsonState(this.#files, folder, name, page);
    this.#remember(`${height}:${number}`, page);
  }

  #indexLocation(slot) {
    const folder = `${this.#folder}/lists/${slot.slice(0, 2)}`;
    return { folder, name: `${slot}.json` };
  }

  // The leaf of a list, -1 when it has none
  async index(slot) {
    const { folder, name } = this.#indexLocation(slot);
    const stored = await readJsonState(this.#files, folder, name);
    if (stored === undefined) return -1;
    if (!hasExactKeys(stored, ['index']) || !isNatural(stored.index)) {
      throw damagedPeriods(`leaf index of ${slot}`);
    }
    return stored.index;
  }

  setIndex(slot, index) {
    const { folder, name } = this.#indexLocation(slot);
    return writeJsonState(this.#files, folder, name, { index });
  }

  async leaf(index) {
    const page = await this.#page(0, Math.floor(index / TREE_FAN));
    const item = page[index % TREE_FAN];
    if (item === undefined) throw damagedPeriods(`tree leaf ${index}`);
    return { slot: item[0], seq: item[1], hash: item[2] };
  }

  // One write per page, side by side; new leaves extend a page from its
  // end
  async setLeaves(updates) {
    const pageOf = (item) => Math.floor(item.index / TREE_FAN);
    const pages = Map.groupBy(updates, pageOf);
    const writes = [];
    for (const number of pages.keys()) {
      const items = pages.get(number).sort((a, b) => a.index - b.index);
      const page = (await this.#page(0, number)).slice();
      for (let i = 0; i < items.length; i++) {
        const { index, slot, seq, hash } = items[i];
        const position = index % TREE_FAN;
        if (position > page.length) throw damagedPeriods(`tree leaf ${index}`);
        page[position] = [slot, seq, hash];
      }
      writes.push(() => this.#save(0, number, page));
    }
    await runAll(writes);
  }

  async #layer(height, number) {
    const page = await this.#page(height, number);
    if (height > 0) return page;
    const hashes = [];
    for (let i = 0; i < page.length; i++) {
      hashes.push(await listLeaf(page[i][0], page[i][2]));
    }
    return hashes;
  }

  // The stored nodes above the changed leaf pages, layer by layer. A node
  // is stored once every leaf below it exists
  async propagate(touched, size) {
    let numbers = [...touched].sort(byNumber);
    for (let height = 1; numbers.length > 0; height++) {
      const span = TREE_FAN ** height;
      const parents = new Map();
      for (let i = 0; i < numbers.length; i++) {
        const number = numbers[i];
        if ((number + 1) * span > size) continue;
        const layer = await this.#layer(height - 1, number);
        if (layer.length !== TREE_FAN) {
          throw damagedPeriods(`tree page ${height - 1}/${number}`);
        }
        const hash = await merkleRoot(layer);
        const parent = Math.floor(number / TREE_FAN);
        const changes = parents.get(parent) ?? [];
        changes.push({ position: number % TREE_FAN, hash });
        parents.set(parent, changes);
      }
      const writes = [];
      for (const parent of parents.keys()) {
        const page = (await this.#page(height, parent)).slice();
        const changes = parents.get(parent);
        for (let i = 0; i < changes.length; i++) {
          const { position, hash } = changes[i];
          if (position > page.length) {
            throw damagedPeriods(`tree page ${height}/${parent}`);
          }
          page[position] = hash;
        }
        writes.push(() => this.#save(height, parent, page));
      }
      await runAll(writes);
      numbers = [...parents.keys()];
    }
  }

  async #stored(height, index) {
    const page = await this.#page(height, Math.floor(index / TREE_FAN));
    const item = page[index % TREE_FAN];
    if (item === undefined) {
      throw damagedPeriods(`tree node ${height}/${index}`);
    }
    return height === 0 ? listLeaf(item[0], item[2]) : item;
  }

  // The root of the complete subtree `index` of 2 ** depth leaves
  async #complete(depth, index) {
    const height = Math.floor(depth / TREE_LAYER);
    const width = 2 ** (depth % TREE_LAYER);
    const hashes = [];
    for (let i = 0; i < width; i++) {
      hashes.push(await this.#stored(height, index * width + i));
    }
    return merkleRoot(hashes);
  }

  async #range(start, size) {
    const depth = Math.log2(size);
    const isComplete = Number.isInteger(depth) && start % size === 0;
    if (isComplete) return this.#complete(depth, start / size);
    const split = splitOf(size);
    const left = await this.#range(start, split);
    const right = await this.#range(start + split, size - split);
    return nodeHash(left, right);
  }

  root(size) {
    return size === 0 ? Promise.resolve(MERKLE_EMPTY) : this.#range(0, size);
  }

  // Siblings from the leaf up, as RFC 9162 inclusion proofs list them
  async path(index, size) {
    const siblings = [];
    let start = 0;
    let count = size;
    while (count > 1) {
      const split = splitOf(count);
      if (index < start + split) {
        siblings.push(await this.#range(start + split, count - split));
        count = split;
      } else {
        siblings.push(await this.#range(start, split));
        start += split;
        count -= split;
      }
    }
    return siblings.toReversed();
  }

  // Removes the pages of a tree of `size` leaves, without flushing
  async clear(size) {
    const files = this.#files;
    let count = size;
    for (let height = 0; count > 0; height++) {
      const pages = Math.ceil(count / TREE_FAN);
      for (let number = 0; number < pages; number++) {
        const { folder, name } = this.#location(height, number);
        await files.remove(folder, name, { durable: false });
      }
      count = Math.floor(count / TREE_FAN);
    }
    this.#pages.clear();
  }
}

class PeriodReport {
  problems = [];
  count = 0;

  add(problem) {
    this.count++;
    if (this.problems.length < MAX_PROBLEMS) this.problems.push(problem);
  }
}

// A check in steps: what the node had when it started, the replay of the
// periods so far with the seq and hash of the last stored record it
// passed, the cursor of each list that joined, and where the scans of list
// folders, of a change list (-1 outside one) and of records stopped
const blankCheck = (id) => ({
  id,
  phase: 'replay',
  limit: -1,
  size: 0,
  head: null,
  seq: 0,
  tip: '',
  report: new PeriodReport(),
  signal: undefined,
  heap: [],
  next: null,
  joined: 0,
  period: -1,
  done: -1,
  updates: [],
  touched: new Set(),
  prefix: 0,
  after: '',
  changes: -1,
  record: '',
  scratch: null,
});

// The heap is not saved: a step after a restart reads it again from the
// scratch tree and the updates of the period a step left open
const checkState = (run) => ({
  id: run.id,
  phase: run.phase === 'rebuild' ? 'replay' : run.phase,
  limit: run.limit,
  size: run.size,
  head: run.head,
  seq: run.seq,
  tip: run.tip,
  problems: run.report.problems,
  count: run.report.count,
  joined: run.joined,
  period: run.period,
  done: run.done,
  updates: run.updates,
  prefix: run.prefix,
  after: run.after,
  changes: run.changes,
  record: run.record,
});

const CHECK_FIELDS = Object.keys(checkState(blankCheck('')));

// The periods made again, the scan of list folders, then the records
const CHECK_PHASES = ['replay', 'stray', 'records'];

const isPeriodStart = (value) => Number.isSafeInteger(value) && value >= -1;

const isLeafUpdate = (item) =>
  hasExactKeys(item, ['index', 'slot', 'seq', 'hash']) &&
  isNatural(item.index) &&
  isDigest(item.slot) &&
  isNatural(item.seq) &&
  isDigest(item.hash);

const isCheckState = (state) => {
  if (!hasExactKeys(state, CHECK_FIELDS)) return false;
  const { head, seq, tip, updates } = state;
  const isPhase = CHECK_PHASES.includes(state.phase);
  const isPlace =
    isPeriodStart(state.limit) &&
    isNatural(state.size) &&
    isNatural(state.joined) &&
    state.joined <= state.size &&
    isPeriodStart(state.period) &&
    isPeriodStart(state.done) &&
    isNatural(state.prefix) &&
    typeof state.after === 'string' &&
    isPeriodStart(state.changes) &&
    typeof state.record === 'string';
  if (!isPhase || !isPlace) return false;
  const isHead = head === null || isChainHead(head);
  const isRecords = isNatural(seq) && (tip === '' || isDigest(tip));
  if (!isHead || !isRecords || seq > (head?.seq ?? 0)) return false;
  const isUpdates = Array.isArray(updates) && updates.every(isLeafUpdate);
  return isUpdates && Array.isArray(state.problems) && isNatural(state.count);
};

// `valid` holds once the cursor is null
const checkResult = (run) => {
  const { count } = run.report;
  const problems = run.report.problems.slice();
  const cursor = run.phase === 'done' ? null : run.id;
  return { valid: cursor === null && count === 0, count, problems, cursor };
};

// Period hashes of one node of one tier. An append marks its list as
// changed in its period. When a period ends, the tree over the newest
// entry of every list is updated along the paths of changed lists, and its
// root goes into a signed record that names the record before it and one
// further back; a period without changes has no record. Every record is
// kept. Closes and proofs hold the `periods` lock and take the record lock
// inside it; appends hold the record lock and never take this one
class PeriodChain {
  #files = null;
  #node = '';
  #admin = null;
  #signer = null;
  #signing = null;
  // The public versions of the node's key, each with the first record it
  // signs; null before the first record
  #keyList = null;
  #ownKeys = null;
  // The disputed record and the number of restarts when closes stopped.
  #halt = null;
  #hooks = null;
  #tree = null;
  #state = null;
  #trusted = 0;
  // The elapsed time when the trusted time last moved with the clock
  #elapsed = 0;
  // How far the trusted time ran ahead of the elapsed time
  #lead = 0;
  #clock = 0;
  #isHeld = false;
  #pending = new Set();
  // Marks made, and those a pass found erased: the first pass looks
  #marked = 1;
  #swept = 0;
  // The steps of the marks of each entry by `markOf`, the oldest first:
  // the folder is listed once, then each mark written or removed counts
  #marks = null;
  #timer = null;
  #isStopped = false;
  #check = null;
  #checking = Promise.resolve();
  // This opening of the root, saved with the state; the error once another
  // opening saved there
  #opening = createUuid();
  #superseded = null;

  // `hooks`: the clock `now()` and the monotonic clock `elapsed()` in ms,
  // the record lock `write(operation)`, an entry log `erase(list, seq,
  // mark)`, `emit(name, event)` and the key store `keys` of the storage
  constructor(files, options, hooks) {
    const { node = '', admin = null } = options;
    if (node !== '' && !isRecordId(node)) {
      throw new TypeError('Invalid period node');
    }
    if (!options.signer) throw new TypeError('Period records need a signer');
    const isClocks =
      typeof hooks.now === 'function' && typeof hooks.elapsed === 'function';
    if (!isClocks) throw new TypeError('Invalid clock');
    this.#files = files;
    this.#node = node;
    this.#admin = admin;
    this.#signer = options.signer;
    this.#hooks = hooks;
    this.#tree = new ListTree(files, PERIOD_TREE);
  }

  // The node that orders the lists, also when it was taken from the replica
  get node() {
    return this.#node;
  }

  #lock(mode, task) {
    return this.#files.lock('periods', mode, task);
  }

  // Every save reads the state first: another opening of the root that
  // saved there took the periods over, and this one stops closing them
  // instead of saving an older state. No lock file: a stale one would
  // stop a restart, above all in containers
  async #save(state) {
    await this.#owned();
    const value = { ...state, opening: this.#opening };
    await writeJsonState(this.#files, PERIODS_FOLDER, PERIOD_STATE, value);
    this.#state = value;
  }

  async #owned() {
    if (this.#superseded !== null) throw this.#superseded;
    const files = this.#files;
    const stored = await readJsonState(files, PERIODS_FOLDER, PERIOD_STATE);
    const opening = stored?.opening;
    if (stored === undefined || opening === this.#opening) return;
    const message = 'Another opening of the root closes the periods';
    this.#superseded = codedError('EBUSY', message);
    this.#hooks.emit('superseded', { opening });
    throw this.#superseded;
  }

  // The head at each of the last openings, the oldest first
  async #readOpenings() {
    const files = this.#files;
    const list = await readJsonState(files, PERIODS_FOLDER, PERIOD_OPENINGS);
    if (list === undefined) return [];
    const isList =
      Array.isArray(list) &&
      list.length <= MAX_OPENINGS &&
      list.every(isOpening);
    if (!isList) throw damagedPeriods('openings');
    return list;
  }

  // This opening takes the periods over and is listed with its head
  async #take(state, time) {
    const files = this.#files;
    const opening = this.#opening;
    const value = { ...state, opening };
    await writeJsonState(files, PERIODS_FOLDER, PERIOD_STATE, value);
    this.#state = value;
    const earlier = await this.#readOpenings();
    const head = state.head;
    const openings = [...earlier, { opening, time, head }];
    const kept = keepOpenings(openings);
    await writeJsonState(files, PERIODS_FOLDER, PERIOD_OPENINGS, kept);
  }

  #readClock() {
    const time = this.#hooks.now();
    if (!Number.isFinite(time) || time < 0) {
      throw new TypeError('Invalid clock time');
    }
    this.#clock = time;
    return time;
  }

  #readElapsed() {
    const elapsed = this.#hooks.elapsed();
    if (!Number.isFinite(elapsed)) throw new TypeError('Invalid elapsed time');
    return elapsed;
  }

  // Every period with changes that is not closed yet: the node trusts at
  // least the newest of them and the time it saved last
  async load(replica) {
    if (typeof this.#admin !== 'function') {
      this.#admin = await adminKeys(this.#admin);
    }
    if (this.#node === '') this.#node = replica;
    const files = this.#files;
    const stored = await readJsonState(files, PERIODS_FOLDER, PERIOD_STATE);
    const names = await files.list(PERIOD_CHANGES);
    for (let i = 0; i < names.length; i++) {
      this.#pending.add(markerPeriod(names[i]));
    }
    const time = this.#readClock();
    this.#elapsed = this.#readElapsed();
    if (stored === undefined) {
      // Every write of a synchronized record is in a change list
      const lists = await files.measure(ENTRIES_FOLDER);
      const records = await files.measure(RECORDS_FOLDER);
      const isWritten = lists.length > 0 || records.length > 0;
      if (isWritten || names.length > 0) throw periodsLate();
      this.#trusted = time;
      await this.#take({ time, size: 0, head: null }, time);
      return;
    }
    if (!isChainState(stored)) throw damagedPeriods('state');
    await this.#take(stored, time);
    const keys = await readJsonState(files, PERIODS_FOLDER, PERIOD_KEYS);
    const isOwnKeys = isNodeKeys(keys) && keys.node === this.#node;
    if (keys !== undefined && !isOwnKeys) throw damagedPeriods('key history');
    this.#keyList = keys ?? null;
    const halt = await readJsonState(files, PERIODS_FOLDER, PERIOD_HALT);
    if (halt !== undefined) {
      const isHalt =
        hasExactKeys(halt, HALT_FIELDS) &&
        isPeriodRecord(halt.record) &&
        isNatural(halt.restarts);
      if (!isHalt) throw damagedPeriods('halt');
      this.#halt = halt;
      await this.#resume(await this.#readRestarts());
    }
    const known = Math.max(stored.time, ...this.#pending);
    const isGap = time - known > CLOCK_GAP_MS;
    this.#trusted = isGap ? known : Math.max(known, time);
    if (isGap) this.#hold();
  }

  // Reported once the caller can listen, as other problems of an open
  #hold() {
    this.#isHeld = true;
    const state = this.#clockState();
    setTimeout(() => this.#hooks.emit('clock', state), 0);
  }

  // The time the node trusts: the clock, unless it ran ahead of the time
  // that elapsed by more than a minute; then new entries stay in the last
  // open period and no period closes until an administrator confirms the
  // clock. Small steps add up in the lead, which falls only as time elapses
  observe() {
    const time = this.#readClock();
    const elapsed = this.#readElapsed();
    if (this.#isHeld || time <= this.#trusted) return this.#trusted;
    const passed = (elapsed - this.#elapsed) * (1 + CLOCK_GAIN);
    const lead = Math.max(0, this.#lead + time - this.#trusted - passed);
    if (lead <= CLOCK_JUMP_MS) {
      this.#trusted = time;
      this.#elapsed = elapsed;
      this.#lead = lead;
      return time;
    }
    this.#hold();
    return this.#trusted;
  }

  // The period that new entries are accepted in
  period() {
    return stepOf(this.observe());
  }

  #clockState() {
    const head = this.#state?.head ?? null;
    return {
      node: this.#node,
      held: this.#isHeld,
      clock: this.#clock,
      trusted: this.#trusted,
      period: stepOf(this.#trusted),
      closed: head === null ? -1 : head.start,
    };
  }

  state() {
    this.observe();
    return this.#clockState();
  }

  // The administrator accepts the clock as it reads now, naming the time
  // read elsewhere: the node confirms only when its clock is within a
  // minute of it. A clock behind the trusted time moves nothing back
  confirm(options = {}) {
    const { time: named } = options;
    if (!Number.isFinite(named) || named < 0) {
      throw new TypeError('Name the time to confirm');
    }
    return this.#lock('exclusive', async () => {
      const time = this.#readClock();
      if (Math.abs(time - named) > CLOCK_JUMP_MS) {
        const message = 'The clock is not within a minute of the named time';
        throw codedError('ECLOCK', message);
      }
      this.#trusted = Math.max(this.#trusted, time);
      this.#elapsed = this.#readElapsed();
      this.#lead = 0;
      this.#isHeld = false;
      await this.#save({ ...this.#state, time: this.#trusted });
      await this.#advance();
      return this.#clockState();
    });
  }

  // In the append that first puts a list into `period`, before its head
  async changed(list, period) {
    const slot = slotOfFolder(list.folder);
    this.#pending.add(period);
    const name = markerName(period, slot);
    const files = this.#files;
    await writeJsonState(files, PERIOD_CHANGES, name, {});
    if (list.isLedger) await writeJsonState(files, PERIOD_PINNED, name, {});
  }

  // The record of the open period keeps a proof of the list, so a reader
  // checks an entry by the record of the period that decides it: a ledger
  // pins each period it has entries in. The record is made when any list
  // has an entry in the period
  async pin(list) {
    const period = this.period();
    const slot = slotOfFolder(list.folder);
    this.#pending.add(period);
    const name = markerName(period, slot);
    await writeJsonState(this.#files, PERIOD_CHANGES, name, {});
    await writeJsonState(this.#files, PERIOD_PINNED, name, {});
    return period;
  }

  // The first pass completes a close that a crash interrupted
  start() {
    this.#tick();
  }

  // A key store that is locked fails a signature: the period closes at a
  // later pass, so that failure is not reported every five minutes. A
  // storage that is closing fails the record lock
  async #tick() {
    this.#timer = null;
    try {
      await this.advance();
    } catch (error) {
      const isClosing = this.#isStopped || isFilesGone(error);
      const isKnown = isLockError(error) || error === this.#superseded;
      if (!isClosing && !isKnown) this.#hooks.emit('error', error);
    }
    // Another opening closes the periods: no pass runs here again
    if (this.#isStopped || this.#superseded !== null) return;
    const time = this.#hooks.now();
    const end = stepOf(time) + PERIOD_MS;
    const wait = end - time + PERIOD_TIMER_SLACK_MS;
    const isWait = Number.isFinite(wait);
    const due = isWait ? Math.max(wait, 0) : PERIOD_TIMER_MAX_MS;
    const delay = Math.min(due, PERIOD_TIMER_MAX_MS);
    // A wake can run a pass beside the timer's: one timer stays
    if (this.#timer !== null) clearTimeout(this.#timer);
    this.#timer = setTimeout(() => this.#tick(), delay);
    this.#timer.unref?.();
  }

  // A pass at once, as after an unlock of the key store; the hook that
  // calls it does not wait for the pass
  wake() {
    if (this.#isStopped || this.#state === null) return;
    if (this.#timer !== null) clearTimeout(this.#timer);
    this.#timer = null;
    this.#tick();
  }

  // A time that is not saved only makes the next open trust an earlier
  // time, so a failure is reported and the close goes on
  async stop() {
    this.#isStopped = true;
    if (this.#timer !== null) clearTimeout(this.#timer);
    this.#timer = null;
    if (this.#state === null || this.#superseded !== null) return;
    const save = () => this.#save({ ...this.#state, time: this.#trusted });
    try {
      await this.#lock('exclusive', save);
    } catch (error) {
      const isKnown = isFilesGone(error) || error === this.#superseded;
      if (!isKnown) this.#hooks.emit('error', error);
    }
  }

  // Closes the periods that ended and have changes and erases the entries
  // whose marks are due. Returns the records made
  advance() {
    return this.#lock('exclusive', () => this.#advance());
  }

  // The time is saved first: after a crash the node trusts at least it, so
  // no entry enters a period whose close may have begun
  async #advance() {
    // In the record lock: every append that took an earlier time is done
    const time = await this.#hooks.write(() => this.observe());
    if (time > this.#state.time) await this.#save({ ...this.#state, time });
    const limit = stepOf(time);
    const published = [];
    const isHalted = this.#halt !== null;
    const pending = isHalted ? [] : [...this.#pending];
    const due = pending.filter((period) => period < limit);
    due.sort(byNumber);
    // Markers of these periods are all written: one listing serves them
    const isDue = due.length > 0;
    const names = isDue ? await this.#files.list(PERIOD_CHANGES) : [];
    const marked = markedSlots(names, due);
    const pinNames = isDue ? await this.#files.list(PERIOD_PINNED) : [];
    const pinned = markedSlots(pinNames, due);
    for (let i = 0; i < due.length; i++) {
      const slots = { changed: marked.get(due[i]), pinned: pinned.get(due[i]) };
      const record = await this.#close(due[i], slots);
      if (record !== null) published.push(record);
      this.#pending.delete(due[i]);
    }
    if (this.#marked !== this.#swept) await this.#eraseMarked();
    if (published.length > 0) this.#hooks.emit('periods', published);
    return published;
  }

  // The next record names the newest one and the one at its skip position
  async #body(start, root, count, blocks) {
    const { head } = this.#state;
    const seq = head === null ? 1 : head.seq + 1;
    const genesis = await chainGenesis(this.#node);
    const prev = head === null ? genesis : head.hash;
    const position = skipOf(seq);
    const skip =
      position === 0
        ? genesis
        : await periodHash(await this.#keptRecord(position, blocks));
    const node = this.#node;
    const end = start + PERIOD_MS;
    return { node, seq, start, end, root, count, prev, skip };
  }

  // Check each record where it is used, so damage to one leaves its
  // neighbours readable. Only the last, incomplete block can grow.
  async #recordBlock(block, blocks = new Map()) {
    const known = blocks.get(block);
    if (known) return known;
    const folder = periodFolder(block);
    const stored = await readJsonState(this.#files, folder, blockName(block));
    const isBlock =
      Array.isArray(stored) &&
      stored.length > 0 &&
      stored.length <= BLOCK_ENTRIES;
    if (stored !== undefined && !isBlock) {
      throw damagedPeriods(`record block ${block}`);
    }
    const records = stored ?? [];
    blocks.set(block, records);
    trimOldest(blocks, LINK_BLOCKS);
    return records;
  }

  async #readRecord(seq, blocks) {
    const block = blockOf(seq);
    const records = await this.#recordBlock(block, blocks);
    const record = records[seq - block * BLOCK_ENTRIES - 1];
    if (record === undefined || record === null) return null;
    const isOwn = isPeriodRecord(record) && record.node === this.#node;
    if (!isOwn || record.seq !== seq) throw damagedPeriods(`record ${seq}`);
    return record;
  }

  // Closing a period again makes the same body: a record saved before a
  // crash is kept with its signature and key version
  async #publish(body, blocks) {
    const block = blockOf(body.seq);
    const records = await this.#recordBlock(block, blocks);
    const first = block * BLOCK_ENTRIES + 1;
    if (records.length > body.seq - first) {
      const stored = await this.#keptRecord(body.seq, blocks);
      const { signerVersion } = stored;
      const hash = await periodHash({ ...body, signerVersion });
      const storedHash = await periodHash(stored);
      const problem = await this.#signedProblem(stored);
      if (storedHash !== hash || problem !== '') {
        throw damagedPeriods(`record ${body.seq}`);
      }
      return { record: stored, hash };
    }
    // Check the prefix back from the head before writing it again.
    let expected = body.prev;
    for (let seq = body.seq - 1; seq >= first; seq--) {
      const record = await this.#keptRecord(seq, blocks);
      const hash = await periodHash(record);
      const problem = await this.#signedProblem(record);
      if (hash !== expected || problem !== '') {
        throw damagedPeriods(`record ${seq}`);
      }
      expected = record.prev;
    }
    const signer = await this.#signerNow();
    const signerVersion = await this.#keyFor(signer, body.seq);
    const signed = await signer.use(async (keys) => {
      const value = { ...body, signerVersion };
      const hash = await periodHash(value);
      const signature = await keys.sign(PERIOD_DOMAIN, hash);
      return { record: { ...value, signature }, hash };
    });
    records.push(signed.record);
    const folder = periodFolder(block);
    await writeJsonState(this.#files, folder, blockName(block), records);
    return signed;
  }

  async #saveKeys(list) {
    await writeJsonState(this.#files, PERIODS_FOLDER, PERIOD_KEYS, list);
    this.#keyList = list;
    this.#ownKeys = null;
  }

  // Every version of the own key history counts for the node itself
  #keyLookup() {
    const list = this.#keyList;
    if (list === null) return null;
    if (this.#ownKeys === null) {
      const counted = list.versions.map(() => true);
      this.#ownKeys = keysResult('', list, counted, keyImporter());
    }
    return this.#ownKeys.publicKey;
  }

  // A stored record is signed by the version of the key history that
  // signs its seq
  async #signedProblem(record) {
    const lookup = this.#keyLookup();
    if (lookup === null) return 'Key history is missing';
    return signatureProblem(record, lookup, never);
  }

  // The version of the node's key history that signs record `seq`: the
  // signer's key, which joins the history from `seq` when it is new,
  // proven by itself and endorsed by the version before while the key
  // store still holds it. A replaced version signs nothing new
  async #keyFor(signer, seq) {
    const list = this.#keyList;
    const last = list?.versions.at(-1) ?? null;
    const node = this.#node;
    const found = await signer.use(async (keys) => {
      if (keys.publicKey === null) {
        throw codedError('EKEY', 'Period records need a signer public key');
      }
      const publicKey = await exportedKey(keys.publicKey);
      const known = list?.versions.find((item) => item.publicKey === publicKey);
      if (known !== undefined) return { known, entry: null, link: null };
      const version = (last?.version ?? 0) + 1;
      const fields = { endorsement: null, proof: '', admin: null };
      const entry = { version, publicKey, first: seq, ...fields };
      const link = keyLink(node, last, entry);
      entry.proof = await keys.sign(KEY_LINK_DOMAIN, link);
      return { known: null, entry, link };
    });
    if (found.known !== null) {
      if (found.known === last) return last.version;
      throw codedError('EKEY', 'A replaced key version signs no new record');
    }
    const { entry, link } = found;
    if (last !== null) entry.endorsement = await this.#endorsed(last, link);
    const known = list?.versions ?? [];
    const versions = [...known, entry];
    await this.#saveKeys({ node, versions });
    return entry.version;
  }

  // The version before signs the link while the key store holds it
  async #endorsed(last, link) {
    const signer = this.#signer;
    const store = this.#hooks.keys ?? null;
    if (!signer.isStored || store === null) return null;
    const history = await store.publicHistory(signer.keyId);
    const held = history?.versions.find((v) => v.publicKey === last.publicKey);
    if (held === undefined) return null;
    const before = keySigner(
      { keyId: signer.keyId, version: held.version },
      store,
    );
    return before.use((keys) => keys.sign(KEY_LINK_DOMAIN, link));
  }

  // A key store signer without a fixed version signs each record with the
  // newest version: the first record after a rotation names it
  async #signerNow() {
    const signer = this.#signer;
    const store = this.#hooks.keys ?? null;
    if (!signer.isStored || signer.version !== undefined) return signer;
    if (store === null) return signer;
    const found = await store.loadPublic(signer.keyId);
    if (found === null || found.version === this.#signing?.version) {
      return this.#signing ?? signer;
    }
    const { keyId } = signer;
    const { version } = found;
    this.#signing = keySigner({ keyId, version }, store);
    return this.#signing;
  }

  async #removeMarkers(slots, period) {
    const files = this.#files;
    const remove = (folder) => (slot) => () => {
      const name = markerName(period, slot);
      return files.remove(folder, name, { durable: false });
    };
    const changed = slots.changed.map(remove(PERIOD_CHANGES));
    const pinned = slots.pinned.map(remove(PERIOD_PINNED));
    await runAll([...changed, ...pinned]);
  }

  // The path of each pinned list's leaf under the record of the period,
  // for a proof of its entries by that record
  async #pin(slots, seq, size) {
    const tree = this.#tree;
    const files = this.#files;
    const write = (slot) => async () => {
      const index = await tree.index(slot);
      if (index < 0 || index >= size) return;
      const leaf = await tree.leaf(index);
      const path = await tree.path(index, size);
      const value = { index, seq: leaf.seq, hash: leaf.hash, path };
      await writeJsonState(files, pinFolder(seq), `${slot}.json`, value);
    };
    await runAll(slots.map(write));
  }

  // The leaves of the lists changed in `period`, written in batches. A
  // crash anywhere leaves the markers and the state as they were, and the
  // next pass writes the same leaves, nodes and record. Null when no entry
  // is in the period
  async #close(period, marked) {
    const slots = marked.changed;
    const state = this.#state;
    const files = this.#files;
    const { head } = state;
    if (head !== null && head.start >= period) {
      await this.#removeMarkers(marked, period);
      return null;
    }
    // A locked key store stops the close before the tree changes, unless
    // the record was saved before a crash. A close that fails later keeps
    // proofs back until it is done
    const blocks = new Map();
    const saved = await this.#readRecord((head?.seq ?? 0) + 1, blocks);
    if (saved === null) {
      const signer = await this.#signerNow();
      await signer.use(() => null);
    }
    await this.#save({ ...state, closing: period });
    const tree = this.#tree;
    const touched = new Set();
    let size = state.size;
    const read = (slot) => async () => {
      const links = await openLinks(files, listFolder(slot), this.#node);
      const entry = links === null ? null : await links.newest(period);
      if (entry === null || entry.period !== period) return null;
      const { seq, hash } = entry;
      return { index: await tree.index(slot), slot, seq, hash };
    };
    for (let i = 0; i < slots.length; i += CLOSE_BATCH) {
      const batch = slots.slice(i, i + CLOSE_BATCH);
      const found = await runAll(batch.map(read));
      const updates = found.filter((update) => update !== null);
      // New lists take the next leaves in the order of slots
      const joins = [];
      for (let j = 0; j < updates.length; j++) {
        const update = updates[j];
        if (update.index < 0 || update.index >= state.size) {
          update.index = size++;
          joins.push(update);
        }
        touched.add(Math.floor(update.index / TREE_FAN));
      }
      const join =
        ({ slot, index }) =>
        () =>
          tree.setIndex(slot, index);
      await runAll(joins.map(join));
      await tree.setLeaves(updates);
    }
    // Without a record the newest one has the same tree and keeps the pins
    if (touched.size === 0) {
      const { time, size: same } = state;
      if (head !== null) await this.#pin(marked.pinned, head.seq, same);
      await this.#save({ time, size: same, head });
      await this.#removeMarkers(marked, period);
      return null;
    }
    await tree.propagate(touched, size);
    const root = await tree.root(size);
    const body = await this.#body(period, root, size, blocks);
    const { record, hash } = await this.#publish(body, blocks);
    await this.#pin(marked.pinned, record.seq, size);
    const next = { seq: record.seq, start: period, hash };
    await this.#save({ time: this.#trusted, size, head: next });
    await this.#removeMarkers(marked, period);
    return record;
  }

  // An erasure is due an hour after the step it was asked in, once a
  // record covers the period of its entry
  #isDue(period, step) {
    const { head } = this.#state;
    const isCovered = head !== null && head.start >= period;
    return isCovered && this.#trusted >= step + ERASE_AFTER_MS;
  }

  async #markIndex() {
    if (this.#marks !== null) return this.#marks;
    const names = await this.#files.list(PERIOD_MARKS);
    const marks = new Map();
    for (const name of names) {
      const step = markStep(name);
      const key = name.slice(name.indexOf('-'));
      const steps = marks.get(key);
      if (steps === undefined) marks.set(key, [step]);
      else steps.push(step);
    }
    for (const steps of marks.values()) steps.sort(byNumber);
    this.#marks = marks;
    return marks;
  }

  // The marks of an entry, the oldest first: the oldest decides
  async #marksOf(list, seq) {
    const marks = await this.#markIndex();
    return marks.get(markOf(list, seq)) ?? [];
  }

  // Writes a mark, `value`, or removes it, null. A write or removal that
  // fails may have reached the folder, which is listed again then
  async #changeMark(name, value) {
    const marks = await this.#markIndex();
    this.#marks = null;
    const files = this.#files;
    if (value === null) await files.remove(PERIOD_MARKS, name);
    else await writeJsonState(files, PERIOD_MARKS, name, value);
    const key = name.slice(name.indexOf('-'));
    const step = markStep(name);
    const steps = (marks.get(key) ?? []).filter((item) => item !== step);
    if (value !== null) steps.push(step);
    if (steps.length > 0) marks.set(key, steps.sort(byNumber));
    else marks.delete(key);
    this.#marks = marks;
  }

  // In the record lock: the entry keeps its content under a mark that a
  // pass erases an hour after this step; until then `release` takes it
  // back. An erasure asked again keeps the mark it has
  async hold(list, entry, mark) {
    const step = stepOf(this.observe());
    const { entity, scope } = list;
    const { seq, period } = entry;
    const known = await this.#marksOf(list, seq);
    if (known.length > 0) return;
    const value = { entity, scope, seq, period, mark };
    await this.#changeMark(markName(step, list, seq), value);
    this.#marked++;
  }

  // In the record lock: false when there is no mark or it is due
  async release(list, entry) {
    const steps = await this.#marksOf(list, entry.seq);
    this.observe();
    if (steps.length === 0 || this.#isDue(entry.period, steps[0])) {
      return false;
    }
    for (const step of steps.slice()) {
      await this.#changeMark(markName(step, list, entry.seq), null);
    }
    return true;
  }

  // The time until which `release` takes the erasure back, null without a
  // mark. Later when no record covers the entry by then
  async releaseUntil(list, entry) {
    const steps = await this.#marksOf(list, entry.seq);
    return steps.length === 0 ? null : steps[0] + ERASE_AFTER_MS;
  }

  // Erase calls that saw the earlier state wrote their marks before the
  // barrier; a failed erasure keeps its mark for the next pass, and so
  // does a mark made after the list
  async #eraseMarked() {
    const files = this.#files;
    await this.#hooks.write(() => {});
    const marked = this.#marked;
    const names = await files.list(PERIOD_MARKS);
    let waiting = 0;
    for (let i = 0; i < names.length; i++) {
      const name = names[i];
      if (this.#trusted < markStep(name) + ERASE_AFTER_MS) {
        waiting++;
        continue;
      }
      try {
        const isErased = await this.#hooks.write(() => this.#eraseMark(name));
        if (!isErased) waiting++;
      } catch (error) {
        waiting++;
        this.#hooks.emit('error', error);
      }
    }
    if (waiting === 0) this.#swept = marked;
  }

  // In the record lock: false while no record covers the entry. A mark
  // taken back after the list is gone
  async #eraseMark(name) {
    const files = this.#files;
    const mark = await readJsonState(files, PERIOD_MARKS, name);
    if (mark === undefined) return true;
    if (!isMark(mark)) throw damagedPeriods(`erase mark ${name}`);
    if (!this.#isDue(mark.period, markStep(name))) return false;
    const list = listOf(mark.entity, mark.scope, this.#node);
    await this.#hooks.erase(list, mark.seq, mark.mark);
    await this.#changeMark(name, null);
    return true;
  }

  // The public versions of the node's key, each with the first record it
  // signs, for `verifyNodeKeys`; null before the first record
  keyHistory() {
    return this.#lock('shared', async () => structuredClone(this.#keyList));
  }

  // The keys of the present administrators, read before any lock is taken;
  // `EINVALID` when there are none
  async #adminKeys() {
    const admin = this.#admin;
    const keys = typeof admin === 'function' ? await adminKeys(admin) : admin;
    if (keys.length > 0) return keys;
    throw codedError('EINVALID', 'The periods have no administrator key');
  }

  // Keeps the signature of a version that a present administrator made
  // with `endorseNodeKey`, in place of any earlier one
  async endorse(version, signature) {
    const keys = await this.#adminKeys();
    return this.#lock('exclusive', async () => {
      const list = this.#keyList;
      const at = list?.versions.findIndex((item) => item.version === version);
      if (list === null || at < 0) {
        throw codedError('ENOTFOUND', `No key version ${version}`);
      }
      const link = nodeKeyLink(list, version);
      const isAdmitted = await isAdminSigned(
        keys,
        KEY_ADMIN_DOMAIN,
        link,
        signature,
      );
      if (!isAdmitted) {
        throw codedError('EUNTRUSTED', 'Not signed by the administrator');
      }
      const versions = list.versions.slice();
      versions[at] = { ...versions[at], admin: signature };
      await this.#saveKeys({ node: list.node, versions });
    });
  }

  // A signed record missing from this node stops closes until a restart.
  notice(record) {
    return this.#lock('exclusive', async () => {
      if (record?.node !== this.#node) return false;
      const problem = await this.#signedProblem(record);
      if (problem !== '') return false;
      // No record of the node ends past its clock and the allowance of
      // readers: one that does would hold closes beyond any restart
      const clock = Math.max(this.#trusted, this.#readClock());
      if (record.end > clock + FUTURE_MS) return false;
      const own = await this.#readRecord(record.seq);
      if (own !== null) {
        const hash = await periodHash(record);
        const stored = await periodHash(own);
        if (hash === stored) return false;
      }
      const restarts = await this.#readRestarts();
      const isLeft = (item) => item.seq < record.seq && record.end <= item.at;
      if (restarts.some(isLeft)) return false;
      if (this.#halt !== null) return true;
      const halt = { record, restarts: restarts.length };
      await writeJsonState(this.#files, PERIODS_FOLDER, PERIOD_HALT, halt);
      this.#halt = halt;
      this.#hooks.emit('rollback', record);
      return true;
    });
  }

  // Only a restart added after the halt releases it. A new signature on
  // an earlier restart leaves the count unchanged.
  async #resume(restarts) {
    if (this.#halt === null || restarts.length <= this.#halt.restarts) return;
    await this.#files.remove(PERIODS_FOLDER, PERIOD_HALT);
    this.#halt = null;
  }

  async #readRestarts() {
    const files = this.#files;
    const list = await readJsonState(files, PERIODS_FOLDER, PERIOD_RESTARTS);
    if (list === undefined) return [];
    const isOwn = (item) => isRestart(item) && item.node === this.#node;
    const isList = Array.isArray(list) && list.every(isOwn);
    if (!isList) throw damagedPeriods('restarts');
    return list;
  }

  // A listed restart signed again takes the new signature.
  async restart(restart) {
    const keys = await this.#adminKeys();
    if (!isRestart(restart) || restart.node !== this.#node) {
      throw new TypeError('Invalid restart');
    }
    return this.#lock('exclusive', async () => {
      const isAdmitted = await isRestartSigned(restart, keys);
      if (!isAdmitted) {
        throw codedError('EUNTRUSTED', 'Not signed by the administrator');
      }
      const files = this.#files;
      const restarts = await this.#readRestarts();
      const at = restarts.findIndex((item) => isSameRestart(item, restart));
      if (at < 0) {
        await this.#checkRestart(restart, restarts.at(-1));
        restarts.push(restart);
      } else {
        restarts[at] = restart;
      }
      await writeJsonState(files, PERIODS_FOLDER, PERIOD_RESTARTS, restarts);
      await this.#resume(restarts);
    });
  }

  // `at` follows the last restart, the newest record and the record that
  // stopped the node, and is at most a minute ahead of the node's clock,
  // unless what it follows is: the administrator can always restart
  async #checkRestart(restart, last) {
    if (last !== undefined && restart.at <= last.at) {
      throw codedError('ECLOCK', 'A restart is not later than the last one');
    }
    const { head } = this.#state;
    const end = head === null ? 0 : head.start + PERIOD_MS;
    const follows = Math.max(end, this.#halt?.record.end ?? 0);
    const earliest = Math.max(follows, (last?.at ?? -1) + 1);
    const latest = Math.max(this.#readClock() + CLOCK_JUMP_MS, earliest);
    if (restart.at > latest) {
      const message = 'A restart is signed ahead of the node clock';
      throw codedError('ECLOCK', message);
    }
    if (restart.at < follows) {
      const message = 'A restart is signed before a record it follows';
      throw codedError('ECLOCK', message);
    }
    const { seq, hash } = restart;
    if (seq <= (head?.seq ?? 0)) {
      const expected =
        seq === 0
          ? await chainGenesis(this.#node)
          : await periodHash(await this.#keptRecord(seq));
      if (hash === expected) return;
    }
    throw codedError('ECONFLICT', 'A restart must name a record of the node');
  }

  // Up to 16 openings, oldest first.
  openings() {
    return this.#lock('shared', () => this.#readOpenings());
  }

  // The restarts of this node, oldest first
  restarts() {
    return this.#lock('shared', () => this.#readRestarts());
  }

  // The newest record, null before the first
  head() {
    return this.#lock('shared', async () => {
      const { head } = this.#state;
      return head === null ? null : this.#keptRecord(head.seq);
    });
  }

  // The records from `to` (default: the newest) down to `from`, each named
  // by a link of the one before it: about 3 log2 of the distance at most
  path(from, to) {
    return this.#lock('shared', async () => {
      const newest = this.#state.head?.seq ?? 0;
      const top = to ?? newest;
      if (!isNatural(from) || !isNatural(top) || from < 1 || top < from) {
        throw new RangeError('Invalid period path');
      }
      if (top > newest) {
        throw codedError('ENOTFOUND', `Period record ${top} is not made yet`);
      }
      const positions = entryPath(top, from);
      const blocks = new Map();
      const records = [];
      for (let i = 0; i < positions.length; i++) {
        records.push(await this.#keptRecord(positions[i], blocks));
      }
      return records;
    });
  }

  // Every record up to the newest one is kept: a missing file is damage
  async #keptRecord(seq, blocks) {
    const record = await this.#readRecord(seq, blocks);
    if (record === null) throw damagedPeriods(`record ${seq}`);
    return record;
  }

  prove(list, seq, record) {
    const prove = record === undefined ? this.#prove : this.#provePinned;
    return this.#lock('shared', () => prove.call(this, list, seq, record));
  }

  // A proof by the record `at`, which kept the list's leaf path: ENOTFOUND
  // when it did not, or for an entry after the list's head in that record
  async #provePinned(list, seq, at) {
    const { head } = this.#state;
    const slot = slotOfFolder(list.folder);
    const files = this.#files;
    const isKnown = head !== null && at <= head.seq;
    const pin = isKnown
      ? await readJsonState(files, pinFolder(at), `${slot}.json`)
      : undefined;
    if (pin === undefined) {
      throw codedError('ENOTFOUND', `Record ${at} keeps no proof of the list`);
    }
    if (!isPin(pin)) throw damagedPeriods(`pin of ${slot} in record ${at}`);
    if (seq > pin.seq) {
      throw codedError('ENOTFOUND', `Entry ${seq} is after record ${at}`);
    }
    const links = await openLinks(files, list.folder, this.#node);
    if (links === null) throw damagedPeriods(`list of pin ${slot}`);
    const positions = entryPath(pin.seq, seq);
    const entries = [];
    for (let i = 0; i < positions.length; i++) {
      entries.push(entryProofLink(await links.at(positions[i])));
    }
    const record = await this.#keptRecord(at);
    const { entity, scope } = list;
    const { index, path } = pin;
    const proof = { entity, scope, entries, index, path, record };
    const check = await verifyEntryProof(proof, { trusted: record });
    if (!check.valid) throw damagedPeriods(`proof of ${seq}: ${check.reason}`);
    return proof;
  }

  // The newest record covers every entry: the proof starts at the newest
  // entry of the list in it
  async #prove(list, seq) {
    if (this.#state.closing !== undefined) throw closeUnfinished();
    const { size, head } = this.#state;
    const slot = slotOfFolder(list.folder);
    const index = head === null ? -1 : await this.#tree.index(slot);
    const links = await openLinks(this.#files, list.folder, this.#node);
    if (index < 0 || index >= size) {
      const first = links === null ? null : await links.at(1);
      const isClosed = head !== null && first?.period <= head.start;
      if (isClosed) throw damagedPeriods(`leaf index of ${slot}`);
      throw notCovered(seq);
    }
    // A list that a closed period covers is damage when a file is missing
    const leaf = await this.#tree.leaf(index);
    if (leaf.slot !== slot) throw damagedPeriods(`tree leaf ${index}`);
    if (links === null) throw damagedPeriods(`list of tree leaf ${index}`);
    if (seq > leaf.seq) {
      if (seq > links.head.seq) throw missingEntry(seq);
      const entry = await links.at(seq);
      if (entry.period <= head.start) {
        throw damagedPeriods(`tree leaf ${index}`);
      }
      throw notCovered(seq);
    }
    const positions = entryPath(leaf.seq, seq);
    const entries = [];
    for (let i = 0; i < positions.length; i++) {
      entries.push(entryProofLink(await links.at(positions[i])));
    }
    const record = await this.#keptRecord(head.seq);
    const path = await this.#tree.path(index, size);
    const { entity, scope } = list;
    const proof = { entity, scope, entries, index, path, record };
    const check = await verifyEntryProof(proof, { trusted: record });
    if (!check.valid) throw damagedPeriods(`proof of ${seq}: ${check.reason}`);
    return proof;
  }

  // The whole storage: every list in the tree is read in order and checked
  // link by link, every period is made again from the entries and compared
  // with the record kept for it, which must name the one before it; each
  // change list is compared with the stored records, and each stored
  // record with its change list. With `limit` a step reads about that many
  // lists or records, a list once for each period with its entries and
  // once in the scan, holds the lock only meanwhile and returns the
  // `cursor` the next step goes on with, also after a restart; null once
  // the check is done. The newest record and the size are taken when the
  // check starts, so closes, appends and erasures between steps find
  // nothing
  verify(options = {}) {
    const { limit = Infinity, cursor = null, signal } = options;
    const isCount = Number.isSafeInteger(limit) && limit > 0;
    if (limit !== Infinity && !isCount) {
      throw new TypeError('Invalid check limit');
    }
    if (cursor !== null && typeof cursor !== 'string') {
      throw new TypeError('Invalid check cursor');
    }
    const step = () =>
      this.#lock('shared', () => this.#verifyStep(cursor, limit, signal));
    const running = this.#checking.then(step, step);
    this.#checking = running.catch(() => {});
    return running;
  }

  async #verifyStep(cursor, limit, signal) {
    let run = this.#check;
    this.#check = null;
    if (cursor === null) {
      await this.#dropCheck(run);
      run = await this.#startCheck(createUuid());
    } else if (run?.id !== cursor) {
      run = await this.#resumeCheck(cursor);
    }
    run.signal = signal;
    run.blocks = new Map();
    const isStepped = limit !== Infinity;
    run = await this.#checkLists(run, { left: limit });
    if (run.phase === 'done') {
      await this.#files.remove(PERIODS_FOLDER, PERIOD_CHECK);
      return checkResult(run);
    }
    if (isStepped) {
      const state = checkState(run);
      await writeJsonState(this.#files, PERIODS_FOLDER, PERIOD_CHECK, state);
      this.#check = run;
    } else {
      await this.#dropCheck(run);
    }
    signal?.throwIfAborted();
    return checkResult(run);
  }

  // A rebuilt check whose scratch tree is ahead of its saved state, after
  // a crash in a step, starts again under the same cursor
  async #checkLists(start, budget) {
    let run = start;
    if (run.phase === 'rebuild') {
      // Damage that stops the replay leaves only the scan of the lists
      const isRebuilt = await this.#rebuildCheck(run).catch(async (error) => {
        if (error?.code !== 'ECORRUPT') throw error;
        run.report.add(periodProblem(-1, error.message));
        await run.scratch.clear(run.size);
        run.heap = [];
        run.next = null;
        run.phase = 'stray';
        return true;
      });
      if (!isRebuilt) {
        await this.#dropCheck(run);
        run = await this.#startCheck(run.id);
        run.signal = start.signal;
      }
    }
    if (run.phase === 'replay') await this.#replaySteps(run, budget);
    if (run.phase === 'stray') await this.#findStray(run, budget);
    if (run.phase === 'records') await this.#checkRecords(run, budget);
    return run;
  }

  async #startCheck(id) {
    const { head, size } = this.#state;
    return {
      ...blankCheck(id),
      limit: head === null ? -1 : head.start,
      size,
      head,
      scratch: new ListTree(this.#files, PERIOD_CHECK_TREE),
      next: undefined,
    };
  }

  // A check that is replaced or ends leaves no scratch tree
  async #dropCheck(run) {
    const files = this.#files;
    const stored = await readJsonState(files, PERIODS_FOLDER, PERIOD_CHECK);
    const size = Math.max(run?.size ?? 0, stored?.size ?? 0);
    const dropping = run ?? (stored === undefined ? null : stored);
    if (dropping === null) return;
    await new ListTree(files, PERIOD_CHECK_TREE).clear(size);
    if (stored !== undefined) await files.remove(PERIODS_FOLDER, PERIOD_CHECK);
  }

  async #resumeCheck(id) {
    const files = this.#files;
    const stored = await readJsonState(files, PERIODS_FOLDER, PERIOD_CHECK);
    if (stored?.id !== id) {
      throw codedError('ENOTFOUND', 'The period check is gone: start again');
    }
    if (!isCheckState(stored)) throw damagedPeriods('check');
    const run = {
      ...blankCheck(id),
      ...stored,
      report: new PeriodReport(),
      scratch: new ListTree(files, PERIOD_CHECK_TREE),
    };
    run.report.problems = stored.problems;
    run.report.count = stored.count;
    for (let i = 0; i < run.updates.length; i++) {
      run.touched.add(Math.floor(run.updates[i].index / TREE_FAN));
    }
    if (run.phase === 'replay') run.phase = 'rebuild';
    return run;
  }

  // The cursor of each list that joined, from its leaf in the scratch tree
  // or its update in the period that a step left open, all in the first
  // step after a restart; false when a leaf is newer than the saved state
  async #rebuildCheck(run) {
    const updates = new Map(run.updates.map((item) => [item.index, item]));
    for (let index = 0; index < run.joined; index++) {
      run.signal?.throwIfAborted();
      const update = updates.get(index);
      const leaf = update === undefined ? run.scratch.leaf(index) : update;
      const cursor = await this.#cursorAfter(index, await leaf);
      if (update === undefined && cursor.last > run.done) return false;
      if (cursor.period !== Infinity) heapPush(run.heap, cursor);
    }
    const isLast = run.joined === run.size;
    const unseen = new PeriodReport();
    run.next = isLast ? null : await this.#enter(run.joined, null, unseen);
    run.phase = 'replay';
    return true;
  }

  async #cursorAfter(index, known) {
    const { slot, seq, hash } = known;
    const links = await openLinks(this.#files, listFolder(slot), this.#node);
    if (links === null) throw damagedPeriods(`list of tree leaf ${index}`);
    const entry = await links.at(seq);
    const following = seq < links.head.seq ? await links.at(seq + 1) : null;
    const period = following === null ? Infinity : following.period;
    return {
      index,
      slot,
      seq: seq + 1,
      period,
      last: entry.period,
      prev: hash,
    };
  }

  async #replaySteps(run, budget) {
    const { report } = run;
    try {
      if (run.next === undefined) {
        const isEmpty = run.size === 0;
        run.next = isEmpty ? null : await this.#enter(0, null, report);
      }
      const isEnded = await this.#replay(run, budget);
      if (!isEnded) return;
      await this.#replayEnd(run);
    } catch (error) {
      if (error?.code !== 'ECORRUPT') throw error;
      report.add(periodProblem(-1, error.message));
    }
    await run.scratch.clear(run.size);
    run.heap = [];
    run.next = null;
    run.phase = 'stray';
  }

  // A stored record, null when it is missing or damaged, which is reported
  async #checkedRecord(run, seq, period) {
    try {
      const record = await this.#readRecord(seq, run.blocks);
      if (record !== null) {
        const problem = await this.#signedProblem(record);
        if (problem !== '') run.report.add(recordProblem(record, problem));
        return record;
      }
      run.report.add(periodProblem(period, 'Record is missing', null, seq));
    } catch (error) {
      if (error?.code !== 'ECORRUPT') throw error;
      run.report.add(periodProblem(period, error.message, null, seq));
    }
    return null;
  }

  // The links of the next stored record: '' when they name the record
  // before it and the one at its skip position, or when those are unknown
  async #linkProblem(run, record) {
    const genesis = await chainGenesis(this.#node);
    const prev = record.seq === 1 ? genesis : run.tip;
    if (prev !== '' && record.prev !== prev) return 'Not linked to the record';
    const position = skipOf(record.seq);
    if (position === 0) return record.skip === genesis ? '' : 'Wrong skip link';
    // A damaged record is reported where the replay passes it
    const skipped = await this.#readRecord(position, run.blocks).catch(
      (error) => {
        if (error?.code === 'ECORRUPT') return null;
        throw error;
      },
    );
    if (skipped === null) return '';
    const skip = await periodHash(skipped);
    return record.skip === skip ? '' : 'Wrong skip link';
  }

  // A period made again from the entries, against the next stored record
  // up to the newest one when the check started. Stored records of earlier
  // periods have no entries and are passed
  async #replayRecord(run, made) {
    const { report, head } = run;
    for (;;) {
      const seq = run.seq + 1;
      if (seq > head.seq) {
        report.add(periodProblem(made.start, 'Record is missing', null, seq));
        return;
      }
      const record = await this.#checkedRecord(run, seq, made.start);
      if (record !== null && record.start > made.start) {
        report.add(periodProblem(made.start, 'Record is missing', null, seq));
        return;
      }
      run.seq = seq;
      if (record === null) {
        run.tip = '';
        return;
      }
      const problem = await this.#linkProblem(run, record);
      if (problem !== '') report.add(recordProblem(record, problem));
      run.tip = await periodHash(record);
      if (record.start < made.start) {
        report.add(recordProblem(record, 'Record without entries'));
        continue;
      }
      const isSame =
        record.end === made.end &&
        record.root === made.root &&
        record.count === made.count;
      if (!isSame) {
        const reason = 'Record differs from the entries';
        report.add(recordProblem(record, reason));
      }
      return;
    }
  }

  // Stored records after the last period with entries have none, and the
  // last record passed is the newest one when the check started
  async #replayEnd(run) {
    const { head, report } = run;
    await this.#aboveHead(run);
    if (head === null) return;
    for (let seq = run.seq + 1; seq <= head.seq; seq++) {
      const record = await this.#checkedRecord(run, seq, -1);
      if (record === null) continue;
      report.add(recordProblem(record, 'Record without entries'));
    }
    if (run.seq === head.seq && run.tip !== '' && run.tip !== head.hash) {
      report.add(recordProblem(head, 'Newest record differs'));
    }
  }

  // Records above the newest one of the state, up to 16: an older state
  // was saved over them, as by another opening of the root. A close cut
  // off by a crash may leave the record of the period it closes
  async #aboveHead(run) {
    const state = this.#state;
    const isClosing = Object.hasOwn(state, 'closing');
    const first = (state.head?.seq ?? 0) + (isClosing ? 2 : 1);
    for (let seq = first; seq < first + MAX_OPENINGS; seq++) {
      const block = blockOf(seq);
      const records = await this.#recordBlock(block, run.blocks);
      const record = records[seq - block * BLOCK_ENTRIES - 1];
      if (record === undefined) return;
      const period = isPeriodRecord(record) ? record.start : -1;
      const reason = `Record ${seq} is above the head`;
      run.report.add(periodProblem(period, reason, null, seq));
    }
  }

  // A list joins the replay at its first period, in the order of leaves
  async #enter(index, previous, report) {
    const leaf = await this.#tree.leaf(index);
    const links = await openLinks(
      this.#files,
      listFolder(leaf.slot),
      this.#node,
    );
    if (links === null) throw damagedPeriods(`list of tree leaf ${index}`);
    const first = await links.at(1);
    const prev = await entryGenesis(links.list);
    const { slot } = leaf;
    const period = first.period;
    const cursor = { index, slot, seq: 1, period, last: 0, prev };
    const isOrdered =
      previous === null ||
      previous.period < period ||
      (previous.period === period && previous.slot < slot);
    if (!isOrdered) {
      report.add(periodProblem(period, 'Leaf order', links.list));
    }
    return cursor;
  }

  // Checks the entries of the list up to the end of `period`; the update
  // of its leaf, or null when it has no entry in the period
  async #advanceList(cursor, period, report) {
    const links = await openLinks(
      this.#files,
      listFolder(cursor.slot),
      this.#node,
    );
    if (links === null) {
      throw damagedPeriods(`list of tree leaf ${cursor.index}`);
    }
    const { list, head } = links;
    const genesis = await entryGenesis(list);
    let entry = null;
    cursor.period = Infinity;
    while (cursor.seq <= head.seq) {
      const current = await links.at(cursor.seq);
      if (current.period > period) {
        cursor.period = current.period;
        break;
      }
      const problem = await replayProblem(links, current, cursor, genesis);
      if (problem !== '') {
        const at = current.period;
        report.add(periodProblem(at, problem, list, current.seq));
      }
      entry = current;
      cursor.prev = current.hash;
      cursor.last = current.period;
      cursor.seq++;
    }
    if (entry === null) return null;
    const { index, slot } = cursor;
    return { index, slot, seq: entry.seq, hash: entry.hash };
  }

  // Every period is closed again over a scratch tree, one list at a time;
  // a heap orders the lists by the period of their next entry. A period's
  // leaves go into the tree once all its lists are read. False when the
  // budget ends first
  async #replay(run, budget) {
    const { heap, report } = run;
    for (;;) {
      if (run.period < 0) {
        const waiting = heap.length > 0 ? heap[0].period : Infinity;
        const joining = run.next === null ? Infinity : run.next.period;
        const period = Math.min(waiting, joining);
        if (period > run.limit) return true;
        if (budget.left <= 0 || run.signal?.aborted) return false;
        run.period = period;
      }
      const { period } = run;
      const isJoining = run.next !== null && run.next.period === period;
      const isWaiting = heap.length > 0 && heap[0].period === period;
      if (!isJoining && !isWaiting) {
        await this.#replayClose(run);
        continue;
      }
      if (budget.left <= 0 || run.signal?.aborted) return false;
      budget.left--;
      const cursor = isJoining ? await this.#join(run) : heapPop(heap);
      const update = await this.#advanceList(cursor, period, report);
      if (update !== null) {
        run.updates.push(update);
        run.touched.add(Math.floor(update.index / TREE_FAN));
      }
      if (cursor.period !== Infinity) heapPush(heap, cursor);
    }
  }

  async #join(run) {
    const cursor = run.next;
    run.joined++;
    const isLast = run.joined === run.size;
    run.next = isLast
      ? null
      : await this.#enter(run.joined, cursor, run.report);
    return cursor;
  }

  async #replayClose(run) {
    const { scratch, period, joined } = run;
    await scratch.setLeaves(run.updates);
    await scratch.propagate(run.touched, joined);
    const root = await scratch.root(joined);
    const end = period + PERIOD_MS;
    await this.#replayRecord(run, { start: period, end, root, count: joined });
    run.done = period;
    run.period = -1;
    run.updates = [];
    run.touched = new Set();
  }

  // Lists with entries in a closed period but without a leaf
  async #missingProblem(slot, links, run) {
    const size = this.#state.size;
    const index = await this.#tree.index(slot);
    if (index >= 0 && index < size) {
      if (run.seq === this.#state.head?.seq && run.tip === '') return null;
      return this.#pathProblem(slot, index, run.blocks);
    }
    const first = await links.at(1);
    if (first.period > run.limit) return null;
    const problem = 'List is missing from the periods';
    return periodProblem(first.period, problem, links.list);
  }

  // The leaf of a list and the stored pages above it lead to the root of
  // the newest record, as a proof does; a close stopped halfway has pages
  // ahead of that record
  async #pathProblem(slot, index, blocks) {
    const { size, head, closing } = this.#state;
    if (closing !== undefined || head === null) return null;
    const record = await this.#readRecord(head.seq, blocks);
    if (record === null) return null;
    const leaf = await this.#tree.leaf(index);
    const path = await this.#tree.path(index, size);
    const hash = await listLeaf(leaf.slot, leaf.hash);
    const { root } = record;
    const proof = { leaf: hash, index, size, path, root };
    if (leaf.slot === slot) {
      const isIncluded = await verifyInclusion(proof);
      if (isIncluded) return null;
    }
    return periodProblem(head.start, 'Leaf is not in the newest record');
  }

  // Every list folder in the order of names, from where a step stopped:
  // lists of other storages are copies and skipped
  async #findStray(run, budget) {
    const files = this.#files;
    if (run.changes >= 0) {
      const isDone = await this.#strayList(run, budget, false);
      if (!isDone) return;
    }
    for (; run.prefix < HEX.length; run.prefix++) {
      const items = await files.measure(`${ENTRIES_FOLDER}/${HEX[run.prefix]}`);
      const names = items
        .filter(({ name, kind }) => kind === 'folder' && isDigest(name))
        .map(({ name }) => name)
        .filter((name) => name > run.after)
        .sort();
      for (let j = 0; j < names.length; j++) {
        if (budget.left <= 0 || run.signal?.aborted) return;
        budget.left--;
        run.after = names[j];
        const isDone = await this.#strayList(run, budget, true);
        if (!isDone) return;
      }
      run.after = '';
    }
    run.phase = 'records';
  }

  // The list folder `run.after`, then a change list a page at a time from
  // `run.changes`, each entry one of the budget: false when the budget
  // ends inside it
  async #strayList(run, budget, isNew) {
    const { report } = run;
    try {
      const folder = listFolder(run.after);
      const links = await openLinks(this.#files, folder, this.#node);
      if (links === null) return true;
      const { list } = links;
      if (isNew) {
        const late = await futureProblem(links, stepOf(this.#trusted));
        if (late !== null) report.add(late);
        const missing = await this.#missingProblem(run.after, links, run);
        if (missing !== null) report.add(missing);
        if (list.entity !== CHANGE_ENTITY.name) return true;
        run.changes = 0;
      }
      const { changes } = this.#hooks;
      for (;;) {
        if (budget.left <= 0 || run.signal?.aborted) return false;
        const found = await changes.list(list, run.changes, budget.left);
        budget.left -= found.count;
        for (const { seq, id, reason } of found.problems) {
          report.add(periodProblem(-1, reason, list, seq, id));
        }
        if (found.after === null) break;
        run.changes = found.after;
      }
    } catch (error) {
      if (error?.code !== 'ECORRUPT') throw error;
      report.add(periodProblem(-1, error.message));
    }
    run.changes = -1;
    return true;
  }

  // Every stored record of a change list has its newest write there, from
  // the record where a step stopped; damage that stops the scan ends it
  async #checkRecords(run, budget) {
    const { report } = run;
    const { records } = this.#hooks.changes;
    while (budget.left > 0 && !run.signal?.aborted) {
      const found = await records(run.record, budget.left).catch((error) => {
        if (error?.code !== 'ECORRUPT') throw error;
        report.add(periodProblem(-1, error.message));
        return { problems: [], after: null, count: 0 };
      });
      budget.left -= found.count;
      for (const { scope, id, reason } of found.problems) {
        const list = { entity: CHANGE_ENTITY.name, scope };
        report.add(periodProblem(-1, reason, list, 0, id));
      }
      if (found.after === null) {
        run.phase = 'done';
        return;
      }
      run.record = found.after;
    }
  }
}

module.exports = {
  periodHash,
  verifyPeriodRecord,
  verifyEntryProof,
  comparePeriodRecords,
  compareRecordReference,
  verifyNodeKeys,
  nodeKeyLink,
  endorseNodeKey,
  signRestart,
  loadPeriods,
  ListTree,
  PeriodChain,
};
