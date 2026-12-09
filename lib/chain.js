'use strict';

const { codedError, parseJson, withoutSignature } = require('./format.js');
const { canonical, copyJson, digest, isDigest } = require('./format.js');
const { isUuid, createUuid, isSegment } = require('./format.js');
const { sign, verify } = require('./crypto.js');

const BLOCK_DOMAIN = 'gs:block:1';
const TAIL_FILE = 'tail.json';
const CHAIN_FOLDER = 'audit';
const GENESIS_DATA = { genesis: true };

const blockFolderOf = (folder, hash) => `${folder}/blocks/${hash.slice(0, 2)}`;

const hashBlock = (block) => digest(BLOCK_DOMAIN, withoutSignature(block));

const isSequence = (value) => Number.isSafeInteger(value) && value >= 0;

const checkBlock = (block) => {
  if (typeof block !== 'object' || block === null) return 'Not an object';
  if (!isUuid(block.chain)) return 'Invalid chain id';
  if (!isSequence(block.sequence)) return 'Invalid sequence';
  const isRoot = block.previous === null;
  if (!isRoot && !isDigest(block.previous)) return 'Invalid previous link';
  if (!Number.isFinite(block.timestamp)) return 'Invalid timestamp';
  if (block.data === undefined) return 'Missing data';
  const isSigned = block.signature !== undefined;
  if (isSigned !== (block.signer !== undefined)) return 'Incomplete signature';
  if (isSigned && !isSegment(block.signer)) return 'Invalid signer';
  if ((block.sequence === 0) !== isRoot) return 'Invalid previous link';
  if (isRoot && canonical(block.data) !== canonical(GENESIS_DATA)) {
    return 'Invalid genesis';
  }
  return '';
};

const checkTail = (tail) => {
  const isObject = typeof tail === 'object' && tail !== null;
  const isTail = isObject && isUuid(tail.chain) && isSequence(tail.sequence);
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

class Blockchain {
  #files = null;
  #folder = '';
  #lockKey = '';
  #id = '';
  #tail = null;
  #signer = null;
  #verifiedKey = null;
  #issued = new WeakSet();
  #keys = null;
  #now = null;

  constructor(options) {
    const {
      files,
      folder = CHAIN_FOLDER,
      signer = null,
      keys = null,
    } = options;
    this.#files = files;
    this.#folder = folder;
    this.#lockKey = `chain:${folder}`;
    this.#signer = signer && Object.freeze({ ...signer });
    this.#keys = keys;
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

  open(chain) {
    return this.serialize(async () => {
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
      const entry = await this.#load(tail.hash);
      await this.#requireLink(tail.hash, tail.sequence, entry);
    });
  }

  async #createGenesis(chain) {
    const id = chain ?? createUuid();
    if (!isUuid(id)) throw new TypeError('Chain id must be a UUID');
    this.#id = id;
    const block = this.#blockOf(-1, null, GENESIS_DATA);
    const prepared = await this.#finish(block);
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
      await this.#requireLink(hash, sequence, await this.#load(hash));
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

  #blockOf(sequence, previous, data) {
    const timestamp = this.#now();
    const next = sequence + 1;
    const body = { chain: this.#id, sequence: next, previous, timestamp };
    if (this.#signer) body.signer = this.#signer.keyId;
    return { ...body, data: copyJson(data) };
  }

  async #finish(block) {
    const hash = await hashBlock(block);
    if (!this.#signer) return { hash, block: copyJson(block) };
    const { privateKey, keyId } = this.#signer;
    const signature = await sign(privateKey, BLOCK_DOMAIN, hash);
    const publicKey = await this.#publicKeyOf(keyId);
    // The private key matches a trusted key once and for all: a key lookup
    // is still asked every time, and a different key is checked again
    let verified = !!publicKey && publicKey === this.#verifiedKey;
    if (publicKey && !verified) {
      verified = await verify(publicKey, BLOCK_DOMAIN, hash, signature);
    }
    if (!verified) {
      throw codedError('EUNTRUSTED', 'Audit signer does not match trusted key');
    }
    this.#verifiedKey = publicKey;
    return { hash, block: { ...block, signature } };
  }

  #writeBlockFile(hash, block) {
    const folder = blockFolderOf(this.#folder, hash);
    return this.#files.write(folder, `${hash}.json`, canonical(block));
  }

  #removeBlockFile(hash) {
    const folder = blockFolderOf(this.#folder, hash);
    return this.#files.remove(folder, `${hash}.json`);
  }

  async #publish(prepared) {
    const { hash, block } = prepared;
    const { sequence } = block;
    await this.#writeTail({ chain: this.#id, sequence, hash });
    this.#tail = { hash, sequence };
    return hash;
  }

  addBlock(data) {
    return this.serialize(async () => {
      const tail = await this.#refresh();
      const block = this.#blockOf(tail.sequence, tail.hash, data);
      const prepared = await this.#finish(block);
      const { hash, sequence } = tail;
      const candidate = prepared.hash;
      await this.#writeTail({ chain: this.#id, sequence, hash, candidate });
      await this.#writeBlockFile(prepared.hash, prepared.block);
      return this.#publish(prepared);
    });
  }

  // The record frontier remains the sole recovery intent. A candidate is
  // durable before the callback publishes the referencing record.
  publishRecord(data, callback) {
    return this.serialize(async () => {
      const tail = await this.#refresh();
      const prepared = await this.#finish(
        this.#blockOf(tail.sequence, tail.hash, data),
      );
      await this.#writeBlockFile(prepared.hash, prepared.block);
      const result = await callback(copyJson(prepared));
      await this.#publish(prepared);
      return result;
    });
  }

  async prepare(data) {
    const tail = await this.head();
    const block = this.#blockOf(tail.sequence, tail.hash, data);
    return this.#finish(block);
  }

  commit(prepared) {
    return this.serialize(async () => {
      const { hash, block } = prepared;
      const tail = await this.#refresh();
      if (tail.hash === hash) return hash;
      const isNext = tail.sequence + 1 === block.sequence;
      if (!isNext || tail.hash !== block.previous) {
        throw codedError('ECONFLICT', 'Chain tail moved since prepare');
      }
      const actual = await hashBlock(block);
      const reason = await this.#checkLink(hash, block.sequence, { block });
      if (actual !== hash || reason) {
        throw codedError('EINVALID', 'Prepared block is not valid');
      }
      await this.#writeBlockFile(hash, block);
      return this.#publish(prepared);
    });
  }

  recover(candidate, isCommitted) {
    return this.serialize(async () => {
      const tail = await this.#refresh();
      if (!candidate) return this.tail;
      if (!isDigest(candidate)) {
        throw codedError('EINVALID', 'Invalid audit hash');
      }
      if (tail.hash === candidate) {
        const entry = await this.#load(candidate);
        await this.#requireLink(candidate, tail.sequence, entry);
        if (isCommitted) return this.tail;
        throw codedError('EINVALID', 'Audit tail is ahead of the record');
      }
      const block = await this.#readCandidate(candidate);
      const isNext = block !== null && block.sequence === tail.sequence + 1;
      const isLinked = isNext && block.previous === tail.hash;
      if (isCommitted) {
        if (isLinked) await this.#publish({ hash: candidate, block });
        else await this.#checkMember(candidate, block);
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
    if (!entry.block) return null;
    await this.#requireLink(hash, entry.block.sequence, entry);
    return entry.block;
  }

  async #checkMember(hash, block) {
    const isMember = block ? await this.#isMember(hash, block.sequence) : false;
    if (isMember) return;
    throw codedError('EINVALID', 'Committed audit block is missing');
  }

  async #isMember(hash, sequence, tail = this.#tail) {
    let current = tail.hash;
    let position = tail.sequence;
    while (position > sequence) {
      const entry = await this.#load(current);
      const reason = await this.#checkLink(current, position, entry);
      if (reason || entry.block.previous === null) return false;
      current = entry.block.previous;
      position--;
    }
    return position === sequence && current === hash;
  }

  async #load(hash) {
    const folder = blockFolderOf(this.#folder, hash);
    const text = await this.#files.read(folder, `${hash}.json`);
    if (text === undefined) {
      const pruned = await this.#files.read(folder, `${hash}.pruned`);
      const marker =
        pruned === '' ? { pruned: true, hash, chain: this.#id } : null;
      return {
        block: null,
        marker,
        reason: (pruned && 'Invalid pruning marker') || '',
      };
    }
    const value = parseJson(text);
    if (value !== null && value.pruned === true) {
      return { block: null, marker: value, reason: '' };
    }
    if (typeof value !== 'object' || value === null) {
      return { block: null, marker: null, reason: 'Corrupted block' };
    }
    const actual = await hashBlock(value);
    if (actual !== hash) {
      return { block: null, marker: null, reason: 'Block hash mismatch' };
    }
    return { block: value, marker: null, reason: '' };
  }

  async readBlock(hash) {
    if (!isDigest(hash)) throw new TypeError(`Invalid block hash: ${hash}`);
    const entry = await this.#load(hash);
    if (entry.block) {
      await this.#requireLink(hash, entry.block.sequence, entry);
      this.#issued.add(entry.block);
      return entry.block;
    }
    if (entry.marker?.hash === hash) return entry.marker;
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
    const hash = await hashBlock(value);
    await this.#requireLink(hash, value.sequence, { block: value });
    await this.serialize(async () => {
      const existing = await this.#load(hash);
      if (existing.marker || existing.block) return;
      if (existing.reason) throw codedError('EINVALID', existing.reason);
      await this.#writeBlockFile(hash, value);
    });
    return hash;
  }

  // Replaces a block by a pruned marker; used by checkpoint pruning only
  // A block this chain returned from readBlock may be passed back: it is
  // checked against its hash instead of being read and verified again
  async markPruned(hash, marker, known = undefined) {
    let block = null;
    if (this.#issued.delete(known)) {
      const actual = await hashBlock(known);
      if (actual === hash) block = known;
    }
    block ??= await this.readBlock(hash);
    if (block.pruned) return;
    const folder = blockFolderOf(this.#folder, hash);
    if (!marker) {
      // The filename identifies deliberately unavailable detail. Only a
      // validation boundary needs sequence metadata and a signed proof.
      await this.#files.write(folder, `${hash}.pruned`, '');
      await this.#removeBlockFile(hash);
      return;
    }
    const { chain, sequence, previous, timestamp } = block;
    const head = { pruned: true, hash, chain, sequence, previous, timestamp };
    const text = canonical({ ...marker, ...head });
    await this.#files.write(folder, `${hash}.json`, text);
  }

  async #publicKeyOf(keyId) {
    const signer = this.#signer;
    const isOwn = signer && signer.keyId === keyId && signer.publicKey;
    if (isOwn) return signer.publicKey;
    if (!this.#keys) return null;
    const publicKey = await this.#keys(keyId);
    return publicKey ?? null;
  }

  async #checkSignature(hash, block) {
    if (block.signature === undefined) {
      return this.#signer ? 'Missing block signature' : '';
    }
    const publicKey = await this.#publicKeyOf(block.signer);
    if (!publicKey) return `Signer key unavailable: ${block.signer}`;
    const { signature } = block;
    const isValid = await verify(publicKey, BLOCK_DOMAIN, hash, signature);
    return isValid ? '' : 'Invalid block signature';
  }

  async #checkLink(hash, sequence, entry) {
    if (entry.reason) return `${entry.reason}: ${hash}`;
    const block = entry.block;
    const reason = checkBlock(block);
    if (reason) return `${reason}: ${hash}`;
    if (block.chain !== this.#id) return `Foreign chain block: ${hash}`;
    if (block.sequence !== sequence) return `Sequence mismatch: ${hash}`;
    return this.#checkSignature(hash, block);
  }

  async #requireLink(hash, sequence, entry) {
    const reason = await this.#checkLink(hash, sequence, entry);
    if (reason) throw codedError('EINVALID', reason);
  }

  async #checkMarker(hash, marker, sequence, checkpoints) {
    if (marker.hash !== hash) return false;
    const isOwn = marker.chain === this.#id && marker.sequence === sequence;
    if (!isOwn) return false;
    if (!checkpoints) return false;
    return checkpoints.covers(marker);
  }

  async #startOf(from, tail) {
    if (!from) return { hash: tail.hash, sequence: tail.sequence, reason: '' };
    const entry = await this.#load(from);
    const sequence = entry.block?.sequence ?? entry.marker?.sequence;
    if (!isSequence(sequence) || sequence > tail.sequence) {
      const reason = `Not a chain member: ${from}`;
      return { hash: from, sequence: -1, reason };
    }
    const isMember = await this.#isMember(from, sequence, tail);
    const reason = isMember ? '' : `Not a chain member: ${from}`;
    return { hash: from, sequence, reason };
  }

  async validate(options = {}) {
    const { last = Infinity, from = null, checkpoints = null } = options;
    if (last !== Infinity && (!isSequence(last) || !last)) {
      throw new RangeError('Invalid validation length');
    }
    if (from !== null && !isDigest(from)) {
      throw new TypeError('Invalid start hash');
    }
    const tail = await this.#readTail();
    if (tail === null || tail.chain !== this.#id) {
      return { valid: false, count: 0, detail: 'missing', reason: 'No tail' };
    }
    const start = await this.#startOf(from, tail);
    let { hash, sequence } = start;
    let count = 0;
    const result = (valid, detail, reason) =>
      reason ? { valid, count, detail, reason } : { valid, count, detail };
    if (start.reason) return result(false, 'missing', start.reason);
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
      const reason = await this.#checkLink(hash, sequence, entry);
      if (reason) return result(false, 'full', reason);
      count++;
      if (sequence === 0) break;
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

module.exports = { auditData, hashBlock, openChain, chainExists, Blockchain };
