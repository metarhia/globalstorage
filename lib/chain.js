'use strict';

const { codedError, parseJson, withoutSignature } = require('./format.js');
const { canonical, copyJson, digest, isDigest } = require('./format.js');
const { isUuid, createUuid, isSegment } = require('./format.js');
const { sign, verify } = require('./crypto.js');

const BLOCK_DOMAIN = 'gs:block:2';
const BLOCK_DATA_DOMAIN = 'gs:block-data:1';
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

const isSequence = (value) => Number.isSafeInteger(value) && value >= 0;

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
  if (!isSequence(routing.count)) return false;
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

const checkBlock = (block, isHeader) => {
  if (typeof block !== 'object' || block === null) return 'Not an object';
  if (block.pruned !== undefined) return 'Unexpected pruning marker';
  if (!isUuid(block.chain)) return 'Invalid chain id';
  if (!isSequence(block.sequence)) return 'Invalid sequence';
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
  if (isSigned !== (block.signer !== undefined)) return 'Incomplete signature';
  if (isSigned && !isSegment(block.signer)) return 'Invalid signer';
  if ((block.sequence === 0) !== isRoot) return 'Invalid previous link';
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
  #verifiedTail = null;
  #headers = new Map();
  #signer = null;
  #verifiedKey = null;
  #issued = new WeakSet();
  #keys = null;
  #now = null;

  constructor(options) {
    const { files, folder = CHAIN_FOLDER, signer = null } = options;
    const keyStore = options.keyStore ?? null;
    this.#files = files;
    this.#folder = folder;
    this.#lockKey = `chain:${folder}`;
    this.#signer = keySigner(signer, keyStore);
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
      await this.#header(tail.hash, tail.sequence);
    });
  }

  async #createGenesis(chain) {
    const id = chain ?? createUuid();
    if (!isUuid(id)) throw new TypeError('Chain id must be a UUID');
    this.#id = id;
    const block = this.#blockOf(-1, null, GENESIS_DATA, null);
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

  #blockOf(sequence, previous, data, recordRoot) {
    const timestamp = this.#now();
    const next = sequence + 1;
    const body = { chain: this.#id, sequence: next, previous, timestamp };
    if (recordRoot !== undefined) body.recordRoot = recordRoot;
    if (this.#signer) body.signer = this.#signer.keyId;
    return { ...body, data: copyJson(data) };
  }

  async #finish(block) {
    const hash = await hashHeader(block);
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
    this.#headers.delete(hash);
    const folder = blockFolderOf(this.#folder, hash);
    return this.#files.remove(folder, `${hash}.json`);
  }

  async #publish(prepared) {
    const { hash, block } = prepared;
    const { sequence } = block;
    await this.#writeTail({ chain: this.#id, sequence, hash });
    if (this.#verifiedTail === block.previous) this.#verifiedTail = hash;
    this.#tail = { hash, sequence };
    this.#remember(hash, block);
    return hash;
  }

  addBlock(data) {
    return this.#change(async () => {
      const { hash: root } = await this.#root(tail);
      const block = this.#blockOf(tail.sequence, tail.hash, data, root);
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
      const block = this.#blockOf(tail.sequence, tail.hash, data);
      const record = auditRecordData(block.data);
      if (!record) throw new TypeError('Invalid record publication');
      const { id, checksum } = record;
      block.record = true;
      block.routing = await this.#nextRouting(tail, id, checksum);
      block.dataHash = await digest(BLOCK_DATA_DOMAIN, block.data);
      const prepared = await this.#finish(block);
      await this.#writeBlockFile(prepared.hash, prepared.block);
      const result = await callback(copyJson(prepared));
      await this.#publish(prepared);
      return result;
    });
  }

  async prepare(data) {
    const tail = await this.head();
    const { hash: root } = await this.#root(tail);
    const block = this.#blockOf(tail.sequence, tail.hash, data, root);
    return this.#finish(block);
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
      const reason = await this.#check(hash, block);
      const { hash: root } = await this.#root(tail);
      if (reason || block.recordRoot !== root) {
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
    if (!isUuid(id)) return null;
    if (this.#verifiedTail !== this.#tail.hash) await this.verifyTail(null);
    if (!isRecordId(id)) return null;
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

  // Recheck the unsigned suffix once on open. A signed checkpoint commits
  // both its last block and its record root even after detail is pruned.
  async verifyTail(sealed) {
    const head = this.#tail;
    let { hash, sequence } = head;
    const floor = sealed?.sequence ?? -1;
    if (sequence < floor) {
      throw codedError('EINVALID', 'Chain is behind the sealed range');
    }
    while (sequence > floor) {
      const block = await this.#header(hash, sequence);
      if (sequence === 0) break;
      const previous = { hash: block.previous, sequence: sequence - 1 };
      const root = previous.sequence === floor ? sealed.recordRoot : undefined;
      await this.#checkNextRouting(previous, block, root);
      ({ hash, sequence } = previous);
    }
    if (sealed && hash !== sealed.hash) {
      throw codedError('EINVALID', 'Chain does not extend sealed range');
    }
    this.#verifiedTail = head.hash;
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

  // Content-addressed headers stay authentic once verified. Only a fixed
  // key is trusted from memory; a key lookup is asked again every time.
  #remember(hash, block) {
    const own = this.#signer;
    const { signer } = block;
    if (signer !== undefined && !(own?.keyId === signer && own.publicKey)) {
      return;
    }
    this.#headers.delete(hash);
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

  async readBlock(hash) {
    if (!isDigest(hash)) throw new TypeError(`Invalid block hash: ${hash}`);
    const entry = await this.#load(hash);
    if (entry.block) {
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
    const hash = await hashHeader(value);
    const reason = await this.#check(hash, value);
    if (reason) throw codedError('EINVALID', reason);
    await this.#change(async () => {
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
      const actual = await hashHeader(known);
      if (actual === hash) block = known;
    }
    block ??= await this.readBlock(hash);
    if (block.pruned) return;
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
    if (!isSequence(sequence) || sequence > tail.sequence) {
      const reason = `Not a chain member: ${from}`;
      return { hash: from, sequence: -1, reason };
    }
    const isMember = await this.#isMember(from, sequence, tail, checkpoints);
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
    const start = await this.#startOf(from, tail, checkpoints);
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
      const reason = linkError(hash, sequence, entry);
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
