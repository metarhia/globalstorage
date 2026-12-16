'use strict';

const { codedError, parseJson, withoutSignature } = require('./format.js');
const { canonical, copyJson, digest, isDigest } = require('./format.js');
const { isUuid, isRecordId, createUuid } = require('./format.js');
const { isSegment, trimOldest, isNatural } = require('./format.js');
const { recordSlot } = require('./records.js');
const { verify, importKey, exportKey } = require('./crypto.js');
const { cryptoBase64Url, cryptoFromBase64Url } = require('./crypto.js');
const { keySigner, publicKeysOf, isKeyVersion } = require('./keys.js');
const { signerUnavailable } = require('./keys.js');

const BLOCK_DOMAIN = 'gs:block:2';
const BLOCK_DATA_DOMAIN = 'gs:block-data:1';
const ROTATION_DOMAIN = 'gs:key-rotation:1';
const CHAIN_SERIES = 'chain';
const SERIES_LENGTH = 256;
const ROTATION_FIELDS = [
  'type',
  'series',
  'from',
  'to',
  'trust',
  'endorsement',
  'proof',
  'until',
];
const TAIL_FILE = 'tail.json';
const CHAIN_FOLDER = 'audit';
const GENESIS_DATA = { genesis: true };
const HEADER_CACHE = 256;
const SLOT_BITS = 256;
const MARKER_FIELDS = ['chain', 'sequence', 'previous', 'timestamp'];

const blockFolderOf = (folder, hash) => `${folder}/blocks/${hash.slice(0, 2)}`;

const withoutData = (block) => {
  const header = { ...block };
  delete header.data;
  return header;
};

const hashHeader = (block) => {
  const body = block.record === true ? withoutData(block) : block;
  return digest(BLOCK_DOMAIN, withoutSignature(body));
};

// Hash the supplied payload even if a caller changed it after reading a block.
const hashBlock = async (block) => {
  if (block.record !== true) return hashHeader(block);
  const dataHash = await digest(BLOCK_DATA_DOMAIN, block.data);
  return hashHeader({ ...block, dataHash });
};

// A pruning marker repeats the position of the record header it keeps
const isMarkerOf = (marker, hash, header) =>
  marker.hash === hash &&
  header.data === undefined &&
  MARKER_FIELDS.every((key) => marker[key] === header[key]);

// The authenticated header distinguishes record publication from arbitrary
// payloads on the same chain.
const auditRecordData = (data) => {
  const eviction = data?.operation === 'evict';
  const valid = eviction ? data.checksum === null : isDigest(data?.checksum);
  return data?.type === 'record' && isRecordId(data.id) && valid ? data : null;
};

const checkRouting = (routing) => {
  if (!routing || !isRecordId(routing.id)) return false;
  if (routing.checksum !== null && !isDigest(routing.checksum)) return false;
  if (!isNatural(routing.count)) return false;
  const { links } = routing;
  if (!Array.isArray(links) || links.length > SLOT_BITS) return false;
  let depth = -1;
  for (const link of links) {
    if (!Array.isArray(link) || link.length !== 2) return false;
    const [bit, hash] = link;
    if (!Number.isInteger(bit) || bit <= depth || bit >= SLOT_BITS) {
      return false;
    }
    if (!isDigest(hash)) return false;
    depth = bit;
  }
  return true;
};

// The first differing bit of two slots, from the high bit of the first
// digit; SLOT_BITS when they are equal
const slotSplit = (left, right) => {
  let bit = 0;
  for (let i = 0; i < left.length; i++) {
    const different = parseInt(left[i], 16) ^ parseInt(right[i], 16);
    if (different !== 0) return bit + Math.clz32(different) - 28;
    bit += 4;
  }
  return SLOT_BITS;
};

const isSeries = (value) =>
  typeof value === 'string' &&
  value.length > 0 &&
  value.length <= SERIES_LENGTH;

const hasFields = (value, count) =>
  typeof value === 'object' &&
  value !== null &&
  Object.keys(value).length === count;

const isKeyName = (value, count) =>
  hasFields(value, count) &&
  isSegment(value.key) &&
  isKeyVersion(value.version);

// A rotation names the version trusted until now, signed by it, and the
// next one, signed by itself. A series root has no previous version.
const checkRotation = (data) => {
  if (!hasFields(data, ROTATION_FIELDS.length)) return 'Invalid rotation';
  if (!ROTATION_FIELDS.every((key) => Object.hasOwn(data, key))) {
    return 'Invalid rotation';
  }
  const { series, from, to, trust, endorsement, proof, until } = data;
  if (!isSeries(series)) return 'Invalid rotation series';
  const isBound = Number.isSafeInteger(until);
  const isPeriodic = from !== null && series !== CHAIN_SERIES;
  if (until !== null && (!isBound || !isPeriodic)) {
    return 'Invalid rotation bound';
  }
  if (!isKeyName(to, 3) || typeof to.publicKey !== 'string') {
    return 'Invalid rotation key';
  }
  if (typeof proof !== 'string') return 'Invalid rotation proof';
  if (from === null) {
    const isRoot = trust === null && endorsement === null;
    return isRoot && series !== CHAIN_SERIES ? '' : 'Invalid rotation source';
  }
  if (!isKeyName(from, 2) || !isDigest(trust)) {
    return 'Invalid rotation source';
  }
  if (typeof endorsement !== 'string') return 'Invalid rotation endorsement';
  const isOlder = from.key === to.key && to.version <= from.version;
  return isOlder ? 'Invalid rotation order' : '';
};

const isRotationData = (data) =>
  typeof data === 'object' && data !== null && data.type === 'rotation';

// The genesis and rotation blocks decide who signs the blocks after them
const isAnchorBlock = (block) =>
  block.sequence === 0 || (block.record !== true && isRotationData(block.data));

// Every block after the genesis names the newest anchor before it
const anchorAfter = (hash, block) =>
  isAnchorBlock(block) ? hash : block.rotation;

// Both rotation signatures bind the announcement to its chain position
// and to the end of the periods the retired checkpoint version sealed
const rotationDigest = (block) => {
  const { series, from, to, trust, until } = block.data;
  const { chain, previous } = block;
  const body = { chain, previous, series, from, to, trust, until };
  return digest(ROTATION_DOMAIN, body);
};

// The end of the last period a retired checkpoint version sealed, asked
// inside the chain lock; null when it sealed none
const boundOf = async (until) => {
  const value = typeof until === 'function' ? await until() : until;
  if (value === null || value === undefined) return null;
  if (!Number.isSafeInteger(value)) throw new TypeError('Invalid bound');
  return value;
};

const ROOT_HINT = 'open the chain with its root key, or start a new audit root';

const UNSIGNED = Object.freeze({ key: null, version: null, publicKey: null });

const rootName = (state) => `${state.key}\n${state.version}`;

// The version a signer signs with now, and its public key
const stateOf = async (signer) => {
  const pinned = await signer.resolve();
  if (pinned === null) throw signerUnavailable(signer.keyId);
  const { version, publicKey } = pinned;
  return { key: signer.keyId, version, publicKey };
};

const isSameSigner = (left, right) =>
  left.key === right.key && left.version === right.version;

const isSignatureOf = async (publicKey, hash, signature) => {
  if (!publicKey || typeof signature !== 'string') return false;
  try {
    return await verify(publicKey, ROTATION_DOMAIN, hash, signature);
  } catch {
    return false;
  }
};

const importPublic = async (text) => {
  try {
    return await importKey(cryptoFromBase64Url(text), 'sign', 'public');
  } catch {
    return null;
  }
};

const exportPublic = async (publicKey) =>
  cryptoBase64Url(await exportKey(publicKey, 'spki'));

const checkBlock = (block, isHeader) => {
  if (typeof block !== 'object' || block === null) return 'Not an object';
  if (block.pruned !== undefined) return 'Unexpected pruning marker';
  if (!isUuid(block.chain)) return 'Invalid chain id';
  if (!isNatural(block.sequence)) return 'Invalid sequence';
  const isRoot = block.previous === null;
  if (!isRoot && !isDigest(block.previous)) return 'Invalid previous link';
  if (!Number.isFinite(block.timestamp)) return 'Invalid timestamp';
  if (!isHeader && block.data === undefined) return 'Missing data';
  if (block.record === true) {
    const { routing, dataHash } = block;
    if (
      isRoot ||
      block.recordRoot !== undefined ||
      !checkRouting(routing) ||
      !isDigest(dataHash)
    ) {
      return 'Invalid record routing header';
    }
    if (!isHeader) {
      const data = auditRecordData(block.data);
      if (data?.id !== routing.id || data.checksum !== routing.checksum) {
        return 'Invalid record commitment';
      }
    }
  } else if (
    isHeader ||
    block.record !== undefined ||
    block.routing !== undefined ||
    block.dataHash !== undefined ||
    (block.recordRoot !== null && !isDigest(block.recordRoot))
  ) {
    return 'Invalid record routing root';
  }
  const isSigned = block.signature !== undefined;
  const names = block.signer !== undefined || block.signerVersion !== undefined;
  if (isSigned !== names) return 'Incomplete signature';
  if (isSigned && !isSegment(block.signer)) return 'Invalid signer';
  if (isSigned && !isKeyVersion(block.signerVersion)) {
    return 'Invalid signer version';
  }
  if ((block.sequence === 0) !== isRoot) return 'Invalid previous link';
  if (isRoot ? block.rotation !== null : !isDigest(block.rotation)) {
    return 'Invalid rotation link';
  }
  if (!isHeader && block.record !== true && isRotationData(block.data)) {
    const reason = checkRotation(block.data);
    if (reason) return reason;
  }
  if (
    isRoot &&
    (block.recordRoot !== null ||
      canonical(block.data) !== canonical(GENESIS_DATA))
  ) {
    return 'Invalid genesis';
  }
  return '';
};

// A loaded entry must be the verified block at this position
const linkError = (hash, sequence, entry) => {
  if (entry.reason) return entry.reason;
  if (!entry.block) return `Block unavailable: ${hash}`;
  if (entry.block.sequence !== sequence) return `Sequence mismatch: ${hash}`;
  return '';
};

const checkTail = (tail) => {
  const isObject = typeof tail === 'object' && tail !== null;
  const isTail = isObject && isUuid(tail.chain) && isNatural(tail.sequence);
  const hasCandidate = isObject && tail.candidate !== undefined;
  if (!isTail || !isDigest(tail.hash)) return false;
  return !hasCandidate || isDigest(tail.candidate);
};

const auditData = (options) => {
  const { id, entity, operation, revision, sequence } = options;
  if (typeof id !== 'string') throw new TypeError('Audit id must be a string');
  if (typeof operation !== 'string') throw new TypeError('Invalid operation');
  const previous = options.previous ?? null;
  const checksum = options.checksum ?? null;
  const schema = options.schema ?? null;
  const origin = options.origin ?? null;
  const next = revision ?? null;
  const record = { id, entity, operation, previous, revision: next };
  return { type: 'record', ...record, checksum, schema, origin, sequence };
};

// The retired version endorses its successor: a given previous signer,
// or, for a key store signer, that exact version from the key store
const endorserOf = async (prior, options) => {
  const { signer, own, previous, store } = options;
  const named = previous ? await previous.resolve() : null;
  if (previous?.keyId === prior.key && named?.version === prior.version) {
    return previous;
  }
  if (signer.isStored && store) {
    const { key: keyId, version } = prior;
    const stored = keySigner({ keyId, version }, store);
    const found = await stored.resolve().catch((error) => {
      const isMissing = error?.code === 'ENOTFOUND' || error?.code === 'EKEY';
      if (isMissing) return null;
      throw error;
    });
    if (found) return stored;
  }
  const message =
    `Audit key ${prior.key} v${prior.version} is unavailable to announce ` +
    `${own.key} v${own.version}; without it the storage must start a new ` +
    'audit root';
  throw codedError('EUNTRUSTED', message);
};

class Blockchain {
  #files = null;
  #folder = '';
  #lockKey = '';
  #id = '';
  #tail = null;
  #verifiedTail = null;
  #confirmed = null;
  #floor = null;
  #headers = new Map();
  #signer = null;
  #previousSigner = null;
  #keyStore = null;
  #verifiedKey = null;
  #issued = new WeakSet();
  #keys = null;
  #rootKeys = new Map();
  #anchors = new Map();
  #members = null;
  #now = null;

  constructor(options) {
    const { files, folder = CHAIN_FOLDER, signer = null } = options;
    const keyStore = options.keyStore ?? null;
    this.#files = files;
    this.#folder = folder;
    this.#lockKey = `chain:${folder}`;
    this.#signer = keySigner(signer, keyStore);
    this.#previousSigner = keySigner(options.previousSigner, keyStore);
    this.#keyStore = keyStore;
    this.#keys = options.keys ?? (keyStore ? publicKeysOf(keyStore) : null);
    this.#now = options.now ?? Date.now;
  }

  get id() {
    return this.#id;
  }

  get folder() {
    return this.#folder;
  }

  get tail() {
    const { hash, sequence } = this.#tail;
    return { hash, sequence };
  }

  // Reads the published tail without recovery, safe inside serialize
  async head() {
    const tail = await this.#readTail();
    if (tail === null || tail.chain !== this.#id) {
      throw codedError('EINVALID', 'Chain tail is unavailable');
    }
    return { hash: tail.hash, sequence: tail.sequence };
  }

  serialize(fn) {
    return this.#files.lock(this.#lockKey, 'exclusive', fn);
  }

  // A chain mutation is one protected boundary inside the chain lock
  #change(fn) {
    const files = this.#files;
    return this.serialize(() => files.protect(fn));
  }

  open(chain) {
    return this.#change(async () => {
      const tail = await this.#readTail();
      if (tail === null) {
        await this.#createGenesis(chain);
        return;
      }
      if (chain && chain !== tail.chain) {
        throw codedError('EINVALID', `Chain id mismatch: ${tail.chain}`);
      }
      this.#id = tail.chain;
      await this.#settleTail(tail);
      const { head } = await this.#establish(this.#tail);
      if (this.#signer && head.signing.key === null) {
        throw codedError('EINVALID', `Missing block signature: ${tail.hash}`);
      }
    });
  }

  async #createGenesis(chain) {
    const id = chain ?? createUuid();
    if (!isUuid(id)) throw new TypeError('Chain id must be a UUID');
    this.#id = id;
    const signer = this.#signer;
    const signing = signer ? await stateOf(signer) : UNSIGNED;
    if (signer) {
      if (!signing.publicKey) {
        throw codedError('EUNTRUSTED', 'Audit signer public key required');
      }
      this.#rootKeys.set(rootName(signing), signing.publicKey);
    }
    const genesis = { hash: null, sequence: -1 };
    const block = this.#blockOf(genesis, GENESIS_DATA, null, null, signing);
    const prepared = await this.#finish(block, signer, signing);
    await this.#writeBlockFile(prepared.hash, prepared.block);
    await this.#publish(prepared);
  }

  async #readTail() {
    const text = await this.#files.read(this.#folder, TAIL_FILE);
    if (text === undefined) return null;
    const tail = parseJson(text);
    if (checkTail(tail)) return tail;
    throw codedError('EINVALID', 'Corrupted chain tail');
  }

  async #writeTail(tail) {
    await this.#files.write(this.#folder, TAIL_FILE, canonical(tail));
  }

  // A standalone append leaves the candidate in the tail before the block
  // write: an interrupted append is rolled back and its block unlinked
  async #settleTail(tail) {
    const { chain, sequence, hash, candidate } = tail;
    if (candidate !== undefined) {
      await this.#header(hash, sequence);
      const block = await this.#readCandidate(candidate);
      if (block) {
        if (block.previous !== hash || block.sequence !== sequence + 1) {
          throw codedError('EINVALID', 'Invalid standalone append intent');
        }
        await this.#removeBlockFile(candidate);
      }
      await this.#writeTail({ chain, sequence, hash });
    }
    this.#tail = { hash, sequence };
    return this.#tail;
  }

  async #refresh() {
    const tail = await this.#readTail();
    if (tail === null) throw codedError('EINVALID', 'Chain tail is missing');
    if (tail.chain !== this.#id) {
      throw codedError('EINVALID', `Foreign chain tail: ${tail.chain}`);
    }
    return this.#settleTail(tail);
  }

  // A block names the newest anchor before it and the key version that
  // anchor expects, under the signature
  #blockOf(tail, data, recordRoot, rotation, signing) {
    const timestamp = this.#now();
    const sequence = tail.sequence + 1;
    const previous = tail.hash;
    const body = { chain: this.#id, sequence, previous, timestamp };
    if (recordRoot !== undefined) body.recordRoot = recordRoot;
    body.rotation = rotation;
    if (signing.key !== null) {
      body.signer = signing.key;
      body.signerVersion = signing.version;
    }
    return { ...body, data: copyJson(data) };
  }

  async #finish(block, signer, signing) {
    const hash = await hashHeader(block);
    if (signing.key === null) return { hash, block: copyJson(block) };
    if (!signer) throw codedError('EUNTRUSTED', 'Audit signer required');
    const signature = await signer.sign(BLOCK_DOMAIN, hash);
    const { publicKey } = signing;
    // The private key matches the announced key once and for all
    const isOwn = signer === this.#signer;
    let verified = isOwn && !!publicKey && publicKey === this.#verifiedKey;
    if (publicKey && !verified) {
      verified = await verify(publicKey, BLOCK_DOMAIN, hash, signature);
    }
    if (!verified) {
      throw codedError('EUNTRUSTED', 'Audit signer does not match trusted key');
    }
    if (isOwn) this.#verifiedKey = publicKey;
    return { hash, block: { ...block, signature } };
  }

  #writeBlockFile(hash, block) {
    const folder = blockFolderOf(this.#folder, hash);
    return this.#files.write(folder, `${hash}.json`, canonical(block));
  }

  #removeBlockFile(hash) {
    this.#headers.delete(hash);
    const folder = blockFolderOf(this.#folder, hash);
    return this.#files.remove(folder, `${hash}.json`);
  }

  async #publish(prepared) {
    const { hash, block } = prepared;
    const { sequence } = block;
    await this.#writeTail({ chain: this.#id, sequence, hash });
    if (this.#verifiedTail === block.previous) {
      this.#verifiedTail = hash;
      this.#confirmed = { hash, sequence };
    }
    this.#tail = { hash, sequence };
    this.#remember(hash, block);
    return hash;
  }

  // A standalone append is rolled back at open until the tail names it
  async #appendStandalone(tail, block, signer, signing) {
    const prepared = await this.#finish(block, signer, signing);
    const { hash, sequence } = tail;
    const candidate = prepared.hash;
    await this.#writeTail({ chain: this.#id, sequence, hash, candidate });
    await this.#writeBlockFile(prepared.hash, prepared.block);
    return this.#publish(prepared);
  }

  // The verified tail, with the own key announced first when the chain
  // still expects another key or version
  async #ready() {
    let tail = await this.#refresh();
    await this.#confirm(tail);
    let { head } = await this.#establish(tail);
    const signer = this.#signer;
    if (!signer) {
      if (head.signing.key !== null) {
        throw codedError('EUNTRUSTED', 'Audit signer required');
      }
      const rotation = await this.#pointer(tail);
      return { tail, rotation, signing: UNSIGNED };
    }
    const own = await stateOf(signer);
    if (!isSameSigner(head.signing, own)) {
      const previous = this.#previousSigner;
      const store = this.#keyStore;
      const options = { signer, own, previous, store };
      await this.#rotate(tail, CHAIN_SERIES, options);
      tail = this.#tail;
      ({ head } = await this.#establish(tail));
    }
    const rotation = await this.#pointer(tail);
    return { tail, rotation, signing: head.signing };
  }

  async #pointer(tail) {
    return anchorAfter(tail.hash, await this.#header(tail.hash, tail.sequence));
  }

  // Appends a rotation of `series` to the own state. The block is signed
  // by the chain's current key: for the chain series, the one it retires.
  async #rotate(tail, series, options) {
    const { signer, own } = options;
    const { head } = await this.#establish(tail);
    const { signing } = head;
    const trust = head.heads.get(series) ?? null;
    const prior = trust === null ? null : this.#anchors.get(trust);
    if (prior?.key === null) {
      throw codedError('EUNTRUSTED', 'An unsigned audit chain stays unsigned');
    }
    if (prior && prior.key === own.key && own.version < prior.version) {
      const named = `${own.key} v${own.version}`;
      const message = `Audit key ${named} is older than v${prior.version}`;
      throw codedError('EUNTRUSTED', message);
    }
    if (!own.publicKey) {
      throw codedError('EUNTRUSTED', 'Audit signer public key required');
    }
    const endorser = prior ? await endorserOf(prior, options) : null;
    const from = prior ? { key: prior.key, version: prior.version } : null;
    const publicKey = await exportPublic(own.publicKey);
    const to = { key: own.key, version: own.version, publicKey };
    const isPeriodic = prior !== null && series !== CHAIN_SERIES;
    const until = isPeriodic ? await boundOf(options.until) : null;
    const data = { type: 'rotation', series, from, to, trust, until };
    const { hash: root } = await this.#root(tail);
    const rotation = await this.#pointer(tail);
    const blockSigning = series === CHAIN_SERIES ? prior : signing;
    const blockSigner = series === CHAIN_SERIES ? endorser : this.#signer;
    const block = this.#blockOf(tail, data, root, rotation, blockSigning);
    const hash = await rotationDigest(block);
    let endorsement = null;
    if (endorser) {
      endorsement = await endorser.sign(ROTATION_DOMAIN, hash);
      const valid = await isSignatureOf(prior.publicKey, hash, endorsement);
      if (!valid) {
        const named = `${prior.key} v${prior.version}`;
        const message = `Audit key ${named} differs from the announced key`;
        throw codedError('EUNTRUSTED', message);
      }
    }
    const proof = await signer.sign(ROTATION_DOMAIN, hash);
    const isProven = await isSignatureOf(own.publicKey, hash, proof);
    if (!isProven) {
      throw codedError('EUNTRUSTED', 'Audit signer does not match its key');
    }
    block.data = { ...data, endorsement, proof };
    return this.#appendStandalone(tail, block, blockSigner, blockSigning);
  }

  addBlock(data) {
    if (isRotationData(data)) throw new TypeError('Reserved rotation data');
    return this.#change(async () => {
      const { tail, rotation, signing } = await this.#ready();
      const { hash: root } = await this.#root(tail);
      const block = this.#blockOf(tail, data, root, rotation, signing);
      return this.#appendStandalone(tail, block, this.#signer, signing);
    });
  }

  // The record frontier remains the sole recovery intent. A candidate is
  // durable before the callback publishes the referencing record.
  publishRecord(data, callback) {
    return this.#change(async () => {
      const { tail, rotation, signing } = await this.#ready();
      const block = this.#blockOf(tail, data, undefined, rotation, signing);
      const record = auditRecordData(block.data);
      if (!record) throw new TypeError('Invalid record publication');
      const { id, checksum } = record;
      block.record = true;
      block.routing = await this.#nextRouting(tail, id, checksum);
      block.dataHash = await digest(BLOCK_DATA_DOMAIN, block.data);
      const prepared = await this.#finish(block, this.#signer, signing);
      await this.#writeBlockFile(prepared.hash, prepared.block);
      const result = await callback(copyJson(prepared));
      await this.#publish(prepared);
      return result;
    });
  }

  // Announces the own key first when the chain expects another one
  async prepare(data) {
    if (isRotationData(data)) throw new TypeError('Reserved rotation data');
    const ready = await this.#change(() => this.#ready());
    const { tail, rotation, signing } = ready;
    const { hash: root } = await this.#root(tail);
    const block = this.#blockOf(tail, data, root, rotation, signing);
    return this.#finish(block, this.#signer, signing);
  }

  commit(prepared) {
    return this.#change(async () => {
      const { hash, block } = copyJson(prepared);
      const tail = await this.#refresh();
      if (tail.hash === hash) return hash;
      const isNext = tail.sequence + 1 === block.sequence;
      if (!isNext || tail.hash !== block.previous) {
        throw codedError('ECONFLICT', 'Chain tail moved since prepare');
      }
      await this.#confirm(tail);
      const reason = await this.#check(hash, block);
      const { hash: root } = await this.#root(tail);
      const pointer = await this.#pointer(tail);
      const isLinked = block.rotation === pointer;
      const isValid = !reason && block.recordRoot === root && isLinked;
      if (!isValid || isRotationData(block.data)) {
        throw codedError('EINVALID', 'Prepared block is not valid');
      }
      await this.#writeBlockFile(hash, block);
      return this.#publish({ hash, block });
    });
  }

  recover(candidate, isCommitted, options = {}) {
    return this.#change(async () => {
      const tail = await this.#refresh();
      if (!candidate) return this.tail;
      if (!isDigest(candidate)) {
        throw codedError('EINVALID', 'Invalid audit hash');
      }
      if (tail.hash === candidate) {
        const entry = await this.#load(candidate);
        const reason = linkError(candidate, tail.sequence, entry);
        if (reason) throw codedError('EINVALID', reason);
        if (!isCommitted) {
          throw codedError('EINVALID', 'Audit tail is ahead of the record');
        }
        options.verify?.(entry.block.data, entry.block);
        return this.tail;
      }
      const block = await this.#readCandidate(candidate);
      const isNext = block !== null && block.sequence === tail.sequence + 1;
      const isLinked = isNext && block.previous === tail.hash;
      if (isCommitted) {
        if (block) options.verify?.(block.data, block);
        if (isLinked) {
          await this.#checkNextRouting(tail, block);
          const pointer = await this.#pointer(tail);
          if (block.rotation !== pointer) {
            throw codedError('EINVALID', `Invalid rotation link: ${candidate}`);
          }
          await this.#publish({ hash: candidate, block });
        } else if (!block) {
          throw codedError('EINVALID', 'Committed audit block is missing');
        } else if ((await this.#root(tail)).hash !== candidate) {
          // Only plain blocks may follow the latest record publication
          const reason = 'Committed audit block is not the record root';
          throw codedError('ECORRUPT', reason);
        }
        return this.tail;
      }
      const isAhead = block === null || block.sequence > tail.sequence;
      if (isAhead) {
        await this.#removeBlockFile(candidate);
        return this.tail;
      }
      const isMember = await this.#isMember(candidate, block.sequence);
      if (!isMember) return this.tail;
      throw codedError('EINVALID', 'Uncommitted audit block is linked');
    });
  }

  async #readCandidate(hash) {
    const entry = await this.#load(hash);
    if (entry.reason || entry.marker) {
      throw codedError('EINVALID', entry.reason || 'Candidate block is pruned');
    }
    return entry.block;
  }

  async #isMember(hash, sequence, tail = this.#tail, checkpoints) {
    let current = tail.hash;
    let position = tail.sequence;
    while (position > sequence) {
      const entry = await this.#load(current);
      if (entry.marker && checkpoints) {
        const isCovered = await this.#checkMarker(
          current,
          entry.marker,
          position,
          checkpoints,
        );
        return (
          isCovered && checkpoints.covers({ hash, sequence, chain: this.#id })
        );
      }
      const reason = linkError(current, position, entry);
      if (reason || entry.block.previous === null) return false;
      current = entry.block.previous;
      position--;
    }
    return position === sequence && current === hash;
  }

  // The latest record block heads the routing; a plain block names it
  async #root(tail) {
    const header = await this.#header(tail.hash, tail.sequence);
    if (header.record === true) return { hash: tail.hash, header };
    const hash = header.recordRoot;
    if (hash === null) return { hash, header: null };
    return { hash, header: await this.#routing(hash, tail.sequence) };
  }

  // A routing link names an older record block of this chain
  async #routing(hash, below) {
    const header = await this.#header(hash);
    if (header.record !== true || header.sequence >= below) {
      throw codedError('EINVALID', 'Invalid audit routing link');
    }
    return header;
  }

  // Only the link for the first differing bit of the slots can lead to the
  // target. Every step must match at least one more bit and follow an older
  // block. Equal slots of different ids are a hash collision: never merged
  async #path(tail, id, root) {
    const target = recordSlot(id);
    let { hash, header } =
      root === undefined
        ? await this.#root(tail)
        : { hash: root, header: null };
    let below = tail.sequence + 1;
    let depth = -1;
    const steps = [];
    while (hash !== null) {
      header ??= await this.#routing(hash, below);
      const { routing } = header;
      const split = slotSplit(target, recordSlot(routing.id));
      if (split <= depth) {
        throw codedError('EINVALID', 'Invalid audit routing prefix');
      }
      if (split === SLOT_BITS && routing.id !== id) {
        throw codedError('EINVALID', 'Audit routing identity collision');
      }
      steps.push({ hash, routing, depth, split });
      if (split === SLOT_BITS) break;
      hash = routing.links.find(([bit]) => bit === split)?.[1] ?? null;
      below = header.sequence;
      depth = split;
      header = null;
    }
    return steps;
  }

  // Re-root the index at the new record. Links encountered before its
  // split keep their subtrees. The old node heads the opposite subtree.
  async #nextRouting(tail, id, checksum, root) {
    const links = [];
    let count = 0;
    const steps = await this.#path(tail, id, root);
    for (const { hash, routing, depth, split } of steps) {
      if (depth === -1) count = routing.count;
      if (split === SLOT_BITS && routing.checksum !== null) count--;
      for (const link of routing.links) {
        const [bit] = link;
        if (bit > depth && bit < split) links.push(link);
      }
      if (split < SLOT_BITS) links.push([split, hash]);
    }
    if (checksum !== null) count++;
    return { id, checksum, count, links };
  }

  async #checkNextRouting(tail, block, root) {
    if (block.record === true) {
      const { id, checksum } = block.routing;
      const expected = await this.#nextRouting(tail, id, checksum, root);
      if (canonical(block.routing) === canonical(expected)) return;
    } else {
      const expected =
        root === undefined ? (await this.#root(tail)).hash : root;
      if (block.recordRoot === expected) return;
    }
    throw codedError('EINVALID', 'Invalid next audit routing commitment');
  }

  async latestRecord(id) {
    if (!isRecordId(id)) return null;
    await this.#confirm(this.#tail);
    const last = (await this.#path(this.#tail, id)).at(-1);
    if (last?.split !== SLOT_BITS) return null;
    return { hash: last.hash, checksum: last.routing.checksum };
  }

  async recordRoot() {
    return (await this.#root(this.#tail)).hash;
  }

  async recordCount() {
    const { header } = await this.#root(this.#tail);
    return header ? header.routing.count : 0;
  }

  // Walks the tail back to the last verified position, or to the sealed
  // floor named by `verifyTail`, or to the genesis
  // A chain pruned by checkpoints is walked to their sealed floor only:
  // `Checkpoints#requireTail` names it. Without it the walk cannot tell a
  // pruned block from deleted detail, and refuses.
  async #confirm(tail) {
    if (this.#verifiedTail === tail.hash) return;
    try {
      await this.verifyTail(this.#floor);
    } catch (error) {
      const isPruned = error.message?.startsWith('Audit header unavailable');
      if (!isPruned || this.#floor !== null) throw error;
      const hint = 'verify a pruned chain with Checkpoints#requireTail first';
      throw codedError('EINVALID', `${error.message}: ${hint}`);
    }
  }

  // Recheck the unsealed suffix once on open. A signed checkpoint commits
  // its last block, its record root and the anchor after it even after
  // detail is pruned. Each block names the anchor its predecessor leads to.
  async verifyTail(sealed) {
    const head = this.#tail;
    let { hash, sequence } = head;
    const floor = sealed?.sequence ?? -1;
    if (sequence < floor) {
      throw codedError('EINVALID', 'Chain is behind the sealed range');
    }
    await this.#establish(head);
    const stop = this.#confirmed;
    let block = await this.#header(hash, sequence);
    let isStopped = false;
    while (sequence > floor) {
      if (stop?.sequence === sequence) {
        if (stop.hash !== hash) {
          throw codedError('EINVALID', 'Verified audit history changed');
        }
        isStopped = true;
        break;
      }
      if (sequence === 0) break;
      const previous = { hash: block.previous, sequence: sequence - 1 };
      const isFloor = previous.sequence === floor;
      const root = isFloor ? sealed.recordRoot : undefined;
      await this.#checkNextRouting(previous, block, root);
      const prior = isFloor
        ? null
        : await this.#header(previous.hash, previous.sequence);
      const expected = isFloor
        ? sealed.rotation
        : anchorAfter(previous.hash, prior);
      if (block.rotation !== expected) {
        throw codedError('EINVALID', `Invalid rotation link: ${hash}`);
      }
      ({ hash, sequence } = previous);
      block = prior;
    }
    if (sealed && !isStopped && hash !== sealed.hash) {
      throw codedError('EINVALID', 'Chain does not extend sealed range');
    }
    // A floor checked once stays checked: its header is content-addressed,
    // and checkpoint pruning may later leave only a marker of it
    const isChecked =
      sealed?.hash === this.#floor?.hash &&
      sealed?.sequence === this.#floor?.sequence &&
      sealed?.rotation === this.#floor?.rotation;
    if (sealed && !isChecked) await this.#checkFloor(sealed);
    this.#floor = sealed ?? null;
    this.#verifiedTail = head.hash;
    this.#confirmed = { hash: head.hash, sequence: head.sequence };
  }

  // A checkpoint names the anchor after its floor. The floor, which
  // pruning keeps, must lead to it, and follow its predecessor while kept.
  async #checkFloor(sealed) {
    const header = await this.#keptHeader(sealed.hash);
    const unavailable = `Sealed floor unavailable: ${sealed.hash}`;
    if (header === null) throw codedError('EINVALID', unavailable);
    const after = anchorAfter(sealed.hash, header);
    if (header.sequence !== sealed.sequence || after !== sealed.rotation) {
      const reason = `Sealed range names another anchor: ${sealed.hash}`;
      throw codedError('EINVALID', reason);
    }
    if (header.previous === null) return;
    const prior = await this.#keptHeader(header.previous);
    if (prior && header.rotation !== anchorAfter(header.previous, prior)) {
      const reason = `Invalid rotation link: ${sealed.hash}`;
      throw codedError('EINVALID', reason);
    }
  }

  // The authenticated header of a block or of its kept marker; null when
  // nothing kept it
  async #keptHeader(hash) {
    const known = this.#headers.get(hash);
    if (known) return known;
    const entry = await this.#load(hash);
    if (entry.reason) throw codedError('EINVALID', entry.reason);
    return entry.block ?? entry.marker?.header ?? null;
  }

  // The anchors the tail leads to, oldest first: the member genesis and
  // every rotation of every series. Each is verified once, by hash.
  async #establish(tail) {
    const members = this.#members;
    if (members?.tail === tail.hash) return members;
    const header = await this.#header(tail.hash, tail.sequence);
    const head = await this.#anchor(anchorAfter(tail.hash, header));
    const genesis = members?.list[0].hash ?? head.genesis;
    if (head.genesis !== genesis) {
      throw codedError('EINVALID', 'Audit chain root changed');
    }
    const list = [head];
    while (list[0].sequence > 0) {
      list.unshift(this.#anchors.get(list[0].previous));
    }
    const next = new Map();
    for (let i = 0; i < list.length; i++) {
      next.set(list[i].hash, list[i + 1] ?? null);
    }
    // A later tail never drops an anchor this instance already knew
    for (const known of members?.list ?? []) {
      if (known.sequence <= tail.sequence && !next.has(known.hash)) {
        const reason = `Audit anchor withdrawn: ${known.hash}`;
        throw codedError('EINVALID', reason);
      }
    }
    this.#members = { tail: tail.hash, head, list, next };
    return this.#members;
  }

  // A verified anchor: who signs the blocks after it
  async #anchor(hash) {
    const known = this.#anchors.get(hash);
    if (known) return known;
    const invalid = `Invalid rotation link: ${hash}`;
    if (!isDigest(hash)) throw codedError('EINVALID', invalid);
    const entry = await this.#load(hash);
    const { block } = entry;
    if (!block || !isAnchorBlock(block)) {
      throw codedError('EINVALID', entry.reason || invalid);
    }
    const anchor =
      block.sequence === 0
        ? await this.#genesisAnchor(hash, block)
        : await this.#rotationAnchor(hash, block);
    this.#anchors.set(hash, anchor);
    return anchor;
  }

  async #genesisAnchor(hash, block) {
    const key = block.signer ?? null;
    const version = block.signerVersion ?? null;
    const publicKey = key === null ? null : await this.#rootKey(key, version);
    const anchor = { hash, sequence: 0, previous: null, series: CHAIN_SERIES };
    Object.assign(anchor, { key, version, publicKey, genesis: hash });
    anchor.until = null;
    anchor.heads = new Map([[CHAIN_SERIES, hash]]);
    anchor.signing = anchor;
    return anchor;
  }

  // The announcement continues the series it names: the version that
  // series trusts at this position endorses it, and the new key proves
  // itself. A series root only proves its key.
  async #rotationAnchor(hash, block) {
    const base = await this.#anchor(block.rotation);
    const { series, from, to, trust, endorsement, proof } = block.data;
    const fail = (reason) => codedError('EINVALID', `${reason}: ${hash}`);
    const current = base.heads.get(series) ?? null;
    const prior = current === null ? null : this.#anchors.get(current);
    if (from === null ? prior !== null : prior === null) {
      throw fail('Unannounced rotation source');
    }
    if (prior && (trust !== current || !isSameSigner(from, prior))) {
      throw fail('Unannounced rotation source');
    }
    const signed = await rotationDigest(block);
    if (prior) {
      const { publicKey } = prior;
      const isEndorsed = await isSignatureOf(publicKey, signed, endorsement);
      if (!isEndorsed) throw fail('Invalid rotation endorsement');
    }
    const publicKey = await importPublic(to.publicKey);
    const isProven = await isSignatureOf(publicKey, signed, proof);
    if (!isProven) throw fail('Invalid rotation proof');
    const { sequence } = block;
    const anchor = { hash, sequence, previous: block.rotation, series };
    Object.assign(anchor, { key: to.key, version: to.version, publicKey });
    anchor.until = block.data.until;
    anchor.genesis = base.genesis;
    anchor.heads = new Map(base.heads).set(series, hash);
    anchor.signing = series === CHAIN_SERIES ? anchor : base.signing;
    return anchor;
  }

  // The root version is the one key read from outside the chain, pinned
  // for the life of this instance: the own key, a given previous one, or
  // the key store's public entry
  async #rootKey(key, version) {
    const name = rootName({ key, version });
    const known = this.#rootKeys.get(name);
    if (known) return known;
    let publicKey = null;
    for (const signer of [this.#signer, this.#previousSigner]) {
      if (publicKey || signer?.keyId !== key || !signer.publicKey) continue;
      const pinned = await signer.resolve();
      if (pinned?.version === version) publicKey = pinned.publicKey;
    }
    if (!publicKey && this.#keys && isKeyVersion(version)) {
      const found = await this.#keys(key, version);
      publicKey = found ?? null;
    }
    if (publicKey) this.#rootKeys.set(name, publicKey);
    return publicKey;
  }

  // The signer a block's anchor expects at its position
  async #signingOf(hash, block) {
    if (block.sequence === 0) {
      const genesis = this.#members?.list[0].hash ?? hash;
      if (hash !== genesis) return { reason: `Foreign genesis: ${hash}` };
      const key = block.signer ?? null;
      if (key === null) return { signing: UNSIGNED };
      const version = block.signerVersion;
      const publicKey = await this.#rootKey(key, version);
      return { signing: { key, version, publicKey } };
    }
    try {
      const anchor = await this.#anchor(block.rotation);
      if (anchor.sequence >= block.sequence) {
        return { reason: `Invalid rotation link: ${hash}` };
      }
      return { signing: anchor.signing };
    } catch (error) {
      if (error.code === 'EINVALID') return { reason: error.message };
      throw error;
    }
  }

  // A single block outside a walk belongs to this chain's anchors, within
  // the era of the anchor it names
  async #checkMember(hash, header, head = null) {
    const tail = head === null ? await this.head() : head;
    const members = await this.#establish(tail);
    if (header.sequence === 0) {
      if (hash === members.list[0].hash) return;
      throw codedError('EINVALID', `Foreign genesis: ${hash}`);
    }
    const isMember = members.next.has(header.rotation);
    const after = members.next.get(header.rotation);
    if (!isMember || (after && header.sequence > after.sequence)) {
      throw codedError('EINVALID', `Unannounced block signer: ${hash}`);
    }
  }

  // Reads and authenticates a block, or the record header its pruning
  // marker keeps. A pruned block without a header is returned unverified.
  async #load(hash) {
    const folder = blockFolderOf(this.#folder, hash);
    const text = await this.#files.read(folder, `${hash}.json`);
    if (text === undefined) {
      const pruned = await this.#files.read(folder, `${hash}.pruned`);
      const marker =
        pruned === '' ? { pruned: true, hash, chain: this.#id } : null;
      const reason = pruned ? `Invalid pruning marker: ${hash}` : '';
      return { block: null, marker, reason };
    }
    const value = parseJson(text);
    if (typeof value !== 'object' || value === null) {
      return { block: null, marker: null, reason: `Corrupted block: ${hash}` };
    }
    const isMarker = value.pruned === true;
    const header = isMarker ? value.header : value;
    if (isMarker && header === undefined) {
      return { block: null, marker: value, reason: '' };
    }
    let reason = await this.#check(hash, header, isMarker);
    if (isMarker && !reason && !isMarkerOf(value, hash, header)) {
      reason = `Invalid pruned audit routing header: ${hash}`;
    }
    if (reason) return { block: null, marker: null, reason };
    this.#remember(hash, header);
    if (isMarker) return { block: null, marker: value, reason: '' };
    return { block: value, marker: null, reason: '' };
  }

  // Content-addressed headers stay authentic once verified: announced
  // keys are content-addressed too and the root key is pinned. Anchors
  // keep their data, which names the keys they announce.
  #remember(hash, block) {
    const header = isAnchorBlock(block) ? block : withoutData(block);
    this.#headers.delete(hash);
    this.#headers.set(hash, copyJson(header));
    trimOldest(this.#headers, HEADER_CACHE);
  }

  // Routing and tail reads need only the authenticated header
  async #header(hash, sequence) {
    let header = this.#headers.get(hash);
    if (header) {
      this.#headers.delete(hash);
      this.#headers.set(hash, header);
    } else {
      const entry = await this.#load(hash);
      header = entry.block ?? entry.marker?.header;
      if (!header) {
        const reason = `Audit header unavailable: ${hash}`;
        throw codedError('EINVALID', entry.reason || reason);
      }
    }
    if (sequence !== undefined && header.sequence !== sequence) {
      throw codedError('EINVALID', `Sequence mismatch: ${hash}`);
    }
    return header;
  }

  // A walk that holds the chain lock passes the head it has read
  async readBlock(hash, head) {
    if (!isDigest(hash)) throw new TypeError(`Invalid block hash: ${hash}`);
    const entry = await this.#load(hash);
    if (entry.block) {
      await this.#checkMember(hash, entry.block, head);
      this.#issued.add(entry.block);
      return entry.block;
    }
    if (entry.marker?.hash === hash) {
      const { header } = entry.marker;
      if (header) await this.#checkMember(hash, header, head);
      return entry.marker;
    }
    if (entry.reason) throw codedError('EINVALID', entry.reason);
    throw codedError('ENOTFOUND', `Block not found: ${hash}`);
  }

  // Content-addressed write, the block does not become a chain member
  async writeBlock(block) {
    const isObject = typeof block === 'object' && block !== null;
    if (!isObject || Object.hasOwn(block, 'pruned')) {
      throw new TypeError('Block must be a plain object without pruned mark');
    }
    const value = copyJson(block);
    const hash = await hashHeader(value);
    const reason = await this.#check(hash, value);
    if (reason) throw codedError('EINVALID', reason);
    await this.#checkMember(hash, value);
    await this.#change(async () => {
      const existing = await this.#load(hash);
      if (existing.marker || existing.block) return;
      if (existing.reason) throw codedError('EINVALID', existing.reason);
      await this.#writeBlockFile(hash, value);
    });
    return hash;
  }

  // The keys announced for a series, oldest first, as the tail leads to
  // them. A checkpoint series starts with its root announcement.
  async announcements(series) {
    const members = await this.#establish(await this.head());
    const result = [];
    for (const anchor of members.list) {
      if (anchor.series !== series) continue;
      const { hash, sequence, key, version, publicKey, until } = anchor;
      result.push({ hash, sequence, key, version, publicKey, until });
    }
    return result;
  }

  // Announces a series signer at the tail unless the series already trusts
  // exactly its version: a root announcement for a new series, otherwise a
  // rotation endorsed by the version it retires
  announce(series, signer, options = {}) {
    if (!isSeries(series) || series === CHAIN_SERIES) {
      throw new TypeError('Invalid announcement series');
    }
    const store = options.keyStore ?? this.#keyStore;
    const own = keySigner(signer, store);
    if (!own) throw new TypeError('Announcement signer required');
    const previous = keySigner(options.previousSigner ?? null, store);
    return this.#change(async () => {
      const { tail } = await this.#ready();
      const state = await stateOf(own);
      const { head } = await this.#establish(tail);
      const current = this.#anchors.get(head.heads.get(series));
      if (!current || !isSameSigner(current, state)) {
        const { until } = options;
        const rotating = { signer: own, own: state, previous, store, until };
        await this.#rotate(tail, series, rotating);
      }
      return (await this.announcements(series)).at(-1);
    });
  }

  // Replaces a block by a pruned marker; used by checkpoint pruning only
  // A block this chain returned from readBlock may be passed back: it is
  // checked against its hash instead of being read and verified again
  async markPruned(hash, marker, known = undefined) {
    let block = null;
    if (this.#issued.delete(known)) {
      const actual = await hashHeader(known);
      if (actual === hash) block = known;
    }
    block ??= await this.readBlock(hash);
    if (block.pruned) return;
    if (isAnchorBlock(block)) {
      throw codedError('EINVALID', `Audit anchors are never pruned: ${hash}`);
    }
    const folder = blockFolderOf(this.#folder, hash);
    if (block.record !== true) this.#headers.delete(hash);
    if (!marker && block.record !== true) {
      // The filename identifies deliberately unavailable detail. Only a
      // validation boundary needs sequence metadata and a signed proof.
      await this.#files.protect(async () => {
        await this.#files.write(folder, `${hash}.pruned`, '');
        await this.#removeBlockFile(hash);
      });
      return;
    }
    const { chain, sequence, previous, timestamp } = block;
    const head = { pruned: true, hash, chain, sequence, previous, timestamp };
    if (block.record === true) head.header = withoutData(block);
    const text = canonical({ ...marker, ...head });
    await this.#files.write(folder, `${hash}.json`, text);
  }

  // A block is signed exactly as its anchor expects: by the announced
  // key and version, or unsigned in an unsigned chain
  async #checkSignature(hash, block) {
    const { signing, reason } = await this.#signingOf(hash, block);
    if (reason) return reason;
    const { signer, signerVersion, signature } = block;
    if (signing.key === null) {
      return signature === undefined ? '' : `Unexpected signature: ${hash}`;
    }
    if (signature === undefined) return `Missing block signature: ${hash}`;
    if (signer !== signing.key || signerVersion !== signing.version) {
      return `Unannounced block signer: ${signer} v${signerVersion}`;
    }
    if (!signing.publicKey) {
      // Only the root version is read from outside the chain
      const named = `${signer} v${signerVersion}`;
      return `Signer key unavailable: ${named}; ${ROOT_HINT}`;
    }
    const isValid = await verify(
      signing.publicKey,
      BLOCK_DOMAIN,
      hash,
      signature,
    );
    return isValid ? '' : 'Invalid block signature';
  }

  // Structure, identity, content and signature of a block or kept header
  async #check(hash, block, isHeader = false) {
    const reason = checkBlock(block, isHeader);
    if (reason) return `${reason}: ${hash}`;
    if (block.chain !== this.#id) return `Foreign chain block: ${hash}`;
    const actual = await hashHeader(block);
    if (actual !== hash) return `Block hash mismatch: ${hash}`;
    if (!isHeader && block.record === true) {
      const dataHash = await digest(BLOCK_DATA_DOMAIN, block.data);
      if (block.dataHash !== dataHash) {
        return `Block data hash mismatch: ${hash}`;
      }
    }
    return this.#checkSignature(hash, block);
  }

  async #checkMarker(hash, marker, sequence, checkpoints) {
    if (marker.hash !== hash) return false;
    const isOwn = marker.chain === this.#id && marker.sequence === sequence;
    if (!isOwn) return false;
    if (!checkpoints) return false;
    return checkpoints.covers(marker);
  }

  async #startOf(from, tail, checkpoints) {
    if (!from) return { hash: tail.hash, sequence: tail.sequence, reason: '' };
    const entry = await this.#load(from);
    const sequence = entry.block?.sequence ?? entry.marker?.sequence;
    if (!isNatural(sequence) || sequence > tail.sequence) {
      const reason = `Not a chain member: ${from}`;
      return { hash: from, sequence: -1, reason };
    }
    const isMember = await this.#isMember(from, sequence, tail, checkpoints);
    const reason = isMember ? '' : `Not a chain member: ${from}`;
    return { hash: from, sequence, reason };
  }

  async validate(options = {}) {
    const { last = Infinity, from = null, checkpoints = null } = options;
    if (last !== Infinity && (!isNatural(last) || !last)) {
      throw new RangeError('Invalid validation length');
    }
    if (from !== null && !isDigest(from)) {
      throw new TypeError('Invalid start hash');
    }
    const tail = await this.#readTail();
    if (tail === null || tail.chain !== this.#id) {
      return { valid: false, count: 0, detail: 'missing', reason: 'No tail' };
    }
    const start = await this.#startOf(from, tail, checkpoints);
    let { hash, sequence } = start;
    let count = 0;
    const result = (valid, detail, reason) =>
      reason ? { valid, count, detail, reason } : { valid, count, detail };
    if (start.reason) return result(false, 'missing', start.reason);
    let later = null;
    while (count < last) {
      const entry = await this.#load(hash);
      if (entry.marker) {
        const { marker } = entry;
        const covers = this.#checkMarker(hash, marker, sequence, checkpoints);
        const isCovered = await covers;
        if (isCovered) return result(true, 'summarized', '');
        const reason = `Pruned block is not covered by a checkpoint: ${hash}`;
        return result(false, 'missing', reason);
      }
      const isMissing = !entry.block && !entry.reason;
      const absent = `Block not found: ${hash}`;
      if (isMissing) return result(false, 'missing', absent);
      const reason = linkError(hash, sequence, entry);
      if (reason) return result(false, 'full', reason);
      if (later && later.block.rotation !== anchorAfter(hash, entry.block)) {
        const link = `Invalid rotation link: ${later.hash}`;
        return result(false, 'full', link);
      }
      count++;
      if (sequence === 0) break;
      later = { hash, block: entry.block };
      hash = entry.block.previous;
      sequence--;
    }
    return result(true, 'full', '');
  }
}

const openChain = async (options) => {
  const chain = new Blockchain(options);
  await chain.open(options.chain);
  return chain;
};

const chainExists = async (files, folder = CHAIN_FOLDER) => {
  const tail = await files.read(folder, TAIL_FILE);
  return tail !== undefined;
};

module.exports = {
  auditData,
  hashBlock,
  isAnchorBlock,
  anchorAfter,
  openChain,
  chainExists,
  Blockchain,
};
