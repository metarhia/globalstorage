'use strict';

const { codedError, parseJson, withoutSignature } = require('./format.js');
const { isDigestList, HEX } = require('./format.js');
const { canonical, digest, isDigest } = require('./format.js');
const { isUuid, isSegment } = require('./format.js');
const { sign, verify } = require('./crypto.js');

const {
  MERKLE_EMPTY,
  EPOCH_PAGE,
  EpochPages,
  leafHash,
  merkleRoot,
  inclusionProof,
  verifyInclusion,
  leafHashesOf,
} = require('./merkle.js');

const CHECKPOINT_DOMAIN = 'gs:checkpoint:1';
const CHECKPOINT_PROTOCOL = 1;
const INVOCATION_DOMAIN = 'gs:invocation-receipt:1';
const SCAN_DOMAIN = 'gs:checkpoint-scan:1';
const PERIOD_LEVELS = ['epoch', 'hour', 'day', 'month', 'year'];
const PERIOD_SHARD = { epoch: 'day', hour: 'day', day: 'year', month: 'year' };
const LEAF_KINDS = ['block', 'commitment', 'checkpoint'];
const EPOCH_MS = 300000;
const HOUR_MS = 3600000;
const DAY_MS = 86400000;
const MAX_PENDING_BYTES = 1048576;
const BLOCK_SCAN_PAGE = 256;
const fixedPeriod = (timeMs, sizeMs) => {
  const start = Math.floor(timeMs / sizeMs) * sizeMs;
  return { start, end: start + sizeMs };
};

const monthPeriod = (timeMs) => {
  const date = new Date(timeMs);
  const year = date.getUTCFullYear();
  const month = date.getUTCMonth();
  return { start: Date.UTC(year, month, 1), end: Date.UTC(year, month + 1, 1) };
};

const yearPeriod = (timeMs) => {
  const year = new Date(timeMs).getUTCFullYear();
  return { start: Date.UTC(year, 0, 1), end: Date.UTC(year + 1, 0, 1) };
};

const PERIOD_BOUNDS = {
  epoch: fixedPeriod,
  hour: (timeMs) => fixedPeriod(timeMs, HOUR_MS),
  day: (timeMs) => fixedPeriod(timeMs, DAY_MS),
  month: monthPeriod,
  year: yearPeriod,
};

const periodOf = (level, timeMs, epochMs = EPOCH_MS) => {
  const bounds = PERIOD_BOUNDS[level];
  if (!bounds) throw new TypeError(`Unknown period level: ${level}`);
  if (!Number.isFinite(timeMs)) throw new TypeError('Invalid period time');
  const { start, end } = bounds(timeMs, epochMs);
  return { level, start, end };
};

// The next coarser (step 1) or finer (step -1) level, undefined past the ends
const levelAt = (level, step) => {
  const index = PERIOD_LEVELS.indexOf(level);
  return index < 0 ? undefined : PERIOD_LEVELS[index + step];
};

const parentPeriod = (period) => {
  const level = levelAt(period.level, 1);
  return level ? periodOf(level, period.start) : null;
};

const isWithin = (outer, inner) =>
  outer.start <= inner.start && inner.end <= outer.end;

const isParentOf = (parent, child) =>
  levelAt(child.level, 1) === parent.level && isWithin(parent, child);

const hashCheckpoint = (checkpoint) =>
  digest(CHECKPOINT_DOMAIN, withoutSignature(checkpoint));

const isPosition = (value) =>
  value === null || (Number.isSafeInteger(value) && value >= 0);

const isCheckpoint = (value) => {
  if (typeof value !== 'object' || value === null) return false;
  const { level, start, end, count, previous, children } = value;
  const isPeriod = PERIOD_LEVELS.includes(level) && Number.isFinite(start);
  if (!isPeriod || !Number.isFinite(end) || end <= start) return false;
  if (!isUuid(value.chain) || value.protocol !== CHECKPOINT_PROTOCOL) {
    return false;
  }
  if (!Number.isSafeInteger(count) || count < 0 || !isDigest(value.root)) {
    return false;
  }
  const { first, last, signer, sealed } = value;
  if (
    sealed !== null &&
    (!sealed ||
      !Number.isSafeInteger(sealed.sequence) ||
      sealed.sequence < 0 ||
      !isDigest(sealed.hash) ||
      (sealed.recordRoot !== null && !isDigest(sealed.recordRoot)))
  ) {
    return false;
  }
  if (!isSegment(signer) || !isPosition(first) || !isPosition(last)) {
    return false;
  }
  if ((first === null) !== (last === null) || first > last) return false;
  if (
    first !== null &&
    (count === 0 || (level === 'epoch' && last - first >= count))
  ) {
    return false;
  }
  if (count === 0 && value.root !== MERKLE_EMPTY) return false;
  const duration = end - start;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) return false;
  if (level === 'epoch' && HOUR_MS % duration !== 0) return false;
  const period = periodOf(level, start, duration);
  if (period.start !== start || period.end !== end) return false;
  if (previous !== null && !isDigest(previous)) return false;
  if (value.prior !== undefined) {
    const prior = value.prior;
    if (
      !prior ||
      !isDigest(prior.hash) ||
      !PERIOD_LEVELS.includes(prior.level) ||
      !Number.isSafeInteger(prior.start)
    ) {
      return false;
    }
  }
  const hasChildren = children !== undefined;
  if (hasChildren && !isDigestList(children)) return false;
  if (level === 'epoch') return !hasChildren;
  return hasChildren ? children.length === count : count === 0;
};

const isSignedBy = async (checkpoint, hash, publicKey) => {
  const { signature } = checkpoint;
  if (typeof signature !== 'string') return false;
  const key =
    typeof publicKey === 'function'
      ? await publicKey(checkpoint.signer)
      : publicKey;
  return !!key && verify(key, CHECKPOINT_DOMAIN, hash, signature);
};

const verifyCheckpoint = async (checkpoint, issuer) => {
  if (!isCheckpoint(checkpoint) || !issuer?.publicKey) return false;
  const same = checkpoint.chain === issuer.chain;
  if (!same || checkpoint.signer !== issuer.signer) return false;
  return isSignedBy(
    checkpoint,
    await hashCheckpoint(checkpoint),
    issuer.publicKey,
  );
};

const isProof = (proof) => {
  const isObject = typeof proof === 'object' && proof !== null;
  if (!isObject || proof.protocol !== CHECKPOINT_PROTOCOL) return false;
  const { leaf, steps } = proof;
  const isLeaf = typeof leaf === 'object' && leaf !== null;
  if (!isLeaf || !LEAF_KINDS.includes(leaf.kind) || !isDigest(leaf.hash)) {
    return false;
  }
  return (
    Array.isArray(steps) &&
    steps.length > 0 &&
    steps.length <= PERIOD_LEVELS.length &&
    steps.every((step) => step && typeof step === 'object')
  );
};

const checkProofStep = async (step, leaf, previous, publicKey) => {
  const checkpoint = step.checkpoint;
  if (!isCheckpoint(checkpoint)) return null;
  if (previous !== null && !isParentOf(checkpoint, previous)) return null;
  const { index, path } = step;
  const { count: size, root } = checkpoint;
  const isIncluded = await verifyInclusion({ leaf, index, size, path, root });
  if (!isIncluded) return null;
  const hash = await hashCheckpoint(checkpoint);
  if (publicKey) {
    const isValid = await isSignedBy(checkpoint, hash, publicKey);
    if (!isValid) return null;
  }
  return hash;
};

const verifyProof = async (proof, trusted, publicKey = null) => {
  if (!isProof(proof) || !isCheckpoint(trusted)) return false;
  const trustedHash = await hashCheckpoint(trusted);
  if (publicKey) {
    const isTrusted = await isSignedBy(trusted, trustedHash, publicKey);
    if (!isTrusted) return false;
  }
  const { steps } = proof;
  const isCheckpointLeaf = proof.leaf.kind === 'checkpoint';
  if (!isCheckpointLeaf && steps[0].checkpoint?.level !== 'epoch') return false;
  let leaf = await leafHash(proof.leaf.kind, proof.leaf.hash);
  let previous = null;
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    if (step.checkpoint?.chain !== trusted.chain) return false;
    const hash = await checkProofStep(step, leaf, previous, publicKey);
    if (hash === null) return false;
    if (hash === trustedHash) return true;
    leaf = await leafHash('checkpoint', hash);
    previous = step.checkpoint;
  }
  return false;
};

// Match the exact submitted signed child header before trusting its inclusion.
const verifyReceipt = async (commitment, proof, trusted, publicKey) => {
  if (!publicKey || !isCheckpoint(commitment) || !isProof(proof)) return false;
  if (proof.leaf.kind !== 'commitment' || trusted?.chain === commitment.chain) {
    return false;
  }
  const hash = await hashCheckpoint(commitment);
  return proof.leaf.hash === hash && verifyProof(proof, trusted, publicKey);
};

const MAX_CONTINUITY = 128;
const SIGNED_CACHE = 256;

const anchorGraph = async (evidence, key, chain) => {
  const headers = new Map();
  const proofs = new Map();
  for (const item of evidence) {
    if (isProof(item) && item.leaf.kind === 'checkpoint') {
      proofs.set(item.leaf.hash, item);
    } else if (isCheckpoint(item) && item.chain === chain) {
      const hash = await hashCheckpoint(item);
      if (await isSignedBy(item, hash, key)) headers.set(hash, item);
    }
  }
  return { headers, proofs };
};

const ancestorsOf = async (header, hash, proofs, key) => {
  const result = new Map([[hash, header]]);
  const proof = proofs.get(hash);
  if (!proof) return result;
  const top = proof.steps.at(-1).checkpoint;
  const verified = await verifyProof(proof, top, key);
  if (!verified) return result;
  let child = header;
  let digest = hash;
  for (const { checkpoint, index } of proof.steps) {
    if (
      !isParentOf(checkpoint, child) ||
      checkpoint.children?.[index] !== digest
    ) {
      break;
    }
    const slot =
      child.level === 'month'
        ? new Date(child.start).getUTCMonth()
        : Math.floor(
            (child.start - checkpoint.start) / (child.end - child.start),
          );
    if (slot !== index) break;
    digest = await hashCheckpoint(checkpoint);
    result.set(digest, checkpoint);
    child = checkpoint;
  }
  return result;
};

const compareAnchor = async (trusted, presented, options = {}) => {
  const { publicKey = null, evidence = [] } = options;
  if (!isCheckpoint(trusted)) throw new TypeError('Invalid trusted anchor');
  if (!isCheckpoint(presented) || presented.chain !== trusted.chain) {
    return 'unverifiable';
  }
  if (!Array.isArray(evidence) || evidence.length > MAX_CONTINUITY) {
    return 'unverifiable';
  }
  const trustedHash = await hashCheckpoint(trusted);
  const presentedHash = await hashCheckpoint(presented);
  if (publicKey) {
    const signed = await isSignedBy(presented, presentedHash, publicKey);
    if (!signed) return 'unverifiable';
  }
  if (presentedHash === trustedHash) return 'same';
  if (!publicKey) return 'unverifiable';
  const signed = await isSignedBy(trusted, trustedHash, publicKey);
  if (!signed) return 'unverifiable';
  if (presented.level === trusted.level && presented.start === trusted.start) {
    return 'conflict';
  }
  if (presented.end < trusted.end) return 'rollback';
  const { headers, proofs } = await anchorGraph(
    evidence,
    publicKey,
    trusted.chain,
  );
  const known = await ancestorsOf(trusted, trustedHash, proofs, publicKey);
  for (const [hash, header] of known) headers.set(hash, header);
  const queue = [[presentedHash, presented]];
  const checked = new Set();
  let conflict = false;
  while (queue.length) {
    const [hash, head] = queue.pop();
    if (known.has(hash)) return 'extends';
    if (checked.has(hash) || head.end < trusted.end) continue;
    checked.add(hash);
    const older = await ancestorsOf(head, hash, proofs, publicKey);
    for (const [parent, header] of older) {
      if (parent !== hash) queue.push([parent, header]);
    }
    for (const retained of known.values()) {
      if (head.level === retained.level && head.start === retained.start) {
        conflict = true;
      }
    }
    for (const link of [head.previous, head.prior?.hash]) {
      const prev = headers.get(link);
      if (!prev) continue;
      if (
        link === head.previous &&
        (prev.level !== head.level || prev.end > head.start)
      ) {
        continue;
      }
      if (
        link === head.prior?.hash &&
        (prev.level !== head.prior.level ||
          prev.start !== head.prior.start ||
          prev.end > head.end)
      ) {
        continue;
      }
      queue.push([link, prev]);
    }
  }
  return conflict ? 'conflict' : 'unverifiable';
};

const emptyHeads = () => {
  const heads = {};
  for (let i = 0; i < PERIOD_LEVELS.length; i++) {
    heads[PERIOD_LEVELS[i]] = null;
  }
  return heads;
};

const isPendingEntry = (entry) => {
  const isObject = typeof entry === 'object' && entry !== null;
  const isEntry = isObject && isDigest(entry.hash);
  return isEntry && Number.isFinite(entry.start);
};

// A period is sealed by its own checkpoint or by an empty one above it
const isSealed = (heads, depth, end) => {
  for (let i = depth; i < PERIOD_LEVELS.length; i++) {
    const head = heads[PERIOD_LEVELS[i]];
    if (head !== null && head.end >= end) return true;
  }
  return false;
};

const byArrival = (a, b) => {
  if (a.start !== b.start) return a.start - b.start;
  if (a.arrival !== b.arrival) return a.arrival - b.arrival;
  return a.hash < b.hash ? -1 : 1;
};

const epochContent = async (period, pages, blocks, position, pending) => {
  const sealed = [];
  let first = null;
  let tip = null;
  while (blocks.current && blocks.current.timestamp < period.end) {
    const { hash, sequence, recordRoot } = blocks.current;
    await pages.append(['block', hash]);
    if (first === null) first = sequence;
    tip = { sequence, hash, recordRoot };
    await blocks.advance();
  }
  let item = position;
  while (item < pending.length && pending[item].start < period.end) {
    const entry = pending[item++];
    await pages.append(['commitment', entry.hash]);
    sealed.push(entry);
  }
  const last = tip?.sequence ?? null;
  const tree = await pages.finish();
  const content = { ...tree, first, last, sealed: tip };
  return { content, entries: sealed, pending: item };
};

class Checkpoints {
  #files = null;
  #chain = null;
  #folder = '';
  #signer = null;
  #publicKey = null;
  #signed = new Set();
  #isPairVerified = false;
  #epochMs = EPOCH_MS;
  #retention = null;
  #retainBlock = null;
  #maxPendingBytes = MAX_PENDING_BYTES;
  #now = null;
  #pending = null;
  #pendingBytes = 0;
  #arrival = 0;

  constructor(files, chain, options = {}) {
    const { signer = null, folder = 'audit/periods' } = options;
    const epochMs = options.epochMs ?? EPOCH_MS;
    const isEpoch = Number.isSafeInteger(epochMs) && epochMs > 0;
    if (!isEpoch || HOUR_MS % epochMs !== 0) {
      throw new RangeError('Epoch must divide one hour');
    }
    this.#files = files;
    this.#chain = chain;
    this.#folder = folder;
    this.#signer = signer;
    this.#publicKey =
      options.keys ?? options.publicKey ?? signer?.publicKey ?? null;
    this.#epochMs = epochMs;
    this.#retention = options.retention ?? { level: 'day' };
    this.#retainBlock = options.retainBlock ?? null;
    this.#maxPendingBytes = options.maxPendingBytes ?? MAX_PENDING_BYTES;
    this.#now = options.now ?? Date.now;
  }

  #periodOf(level, timeMs) {
    return periodOf(level, timeMs, this.#epochMs);
  }

  #location(period) {
    const shardLevel = PERIOD_SHARD[period.level];
    const shard = shardLevel ? periodOf(shardLevel, period.start).start : 0;
    return `${this.#folder}/${period.level}/${shard}`;
  }

  #hashFolder(kind, hash) {
    return `${this.#folder}/${kind}/${hash.slice(0, 2)}`;
  }

  async #readJson(folder, name) {
    const text = await this.#files.read(folder, name);
    if (text === undefined) return null;
    const value = parseJson(text);
    if (value !== null) return value;
    throw codedError('EINVALID', `Corrupted file: ${folder}/${name}`);
  }

  #writeJson(folder, name, value) {
    return this.#files.write(folder, name, canonical(value));
  }

  async read(level, start) {
    const folder = this.#location(this.#periodOf(level, start));
    const checkpoint = await this.#readJson(folder, `${start}.json`);
    if (checkpoint === null) return null;
    const isSame = checkpoint.level === level && checkpoint.start === start;
    if (isCheckpoint(checkpoint) && isSame) return checkpoint;
    const message = `Corrupted checkpoint: ${level} ${start}`;
    throw codedError('EINVALID', message);
  }

  #pages(period, published = false) {
    return new EpochPages(
      this.#files,
      this.#location(period),
      period.start,
      published,
    );
  }

  async #loadState() {
    const state = await this.#readJson(this.#folder, 'state.json');
    if (state !== null && state.chain !== this.#chain.id) {
      throw codedError('EINVALID', 'Checkpoints belong to another chain');
    }
    return state;
  }

  async #saveState(state) {
    await this.#writeJson(this.#folder, 'state.json', state);
    return state;
  }

  async requireTail() {
    const state = await this.#loadState();
    const checkpoint = state ? await this.latest() : null;
    const sealed = checkpoint?.sealed ?? null;
    if (
      state &&
      (state.sequence !== (sealed?.sequence ?? -1) ||
        state.hash !== (sealed?.hash ?? null) ||
        state.recordRoot !== (sealed?.recordRoot ?? null))
    ) {
      throw codedError(
        'EINVALID',
        'Checkpoint state contradicts its signed range',
      );
    }
    await this.#chain.verifyTail(sealed);
  }

  // Select the earliest remaining signed period with retained detail.
  async next(after = null) {
    const state = await this.#loadState();
    if (!state) return null;
    const start = after ?? state.origin;
    if (!Number.isSafeInteger(start) || start < state.origin) {
      throw new RangeError('Invalid checkpoint cursor');
    }
    if (start >= state.cursor) return null;
    for (const level of PERIOD_LEVELS) {
      const period = this.#periodOf(level, start);
      const checkpoint = await this.read(level, period.start);
      if (!checkpoint || checkpoint.end <= start) continue;
      const valid = await this.#isVerified(checkpoint);
      if (!valid) {
        throw codedError('EINVALID', 'Invalid checkpoint signature');
      }
      return checkpoint;
    }
    throw codedError('EINVALID', 'Missing sealed checkpoint');
  }

  // A peer may have missed periods or retained a child of a pruned rollup.
  // Signed predecessor links and membership paths use the same trust key.
  async continuity(trusted, presented) {
    if (!isCheckpoint(trusted) || !isCheckpoint(presented)) return [];
    if (
      trusted.chain !== this.#chain.id ||
      presented.chain !== this.#chain.id
    ) {
      return [];
    }
    const hash = await hashCheckpoint(trusted);
    const signed = await this.#isSigned(trusted, hash);
    if (!signed) return [];
    const current = await hashCheckpoint(presented);
    if (
      current === hash ||
      presented.previous === hash ||
      presented.prior?.hash === hash
    ) {
      return [];
    }
    const desired = new Set([hash]);
    const result = [];
    const checked = new Set();
    const added = new Set();
    const queue = [presented];
    const promote = async (header, digest, initial) => {
      let steps;
      try {
        steps = await this.#extend([
          { checkpoint: header, index: 0, path: [] },
        ]);
      } catch (error) {
        if (error.code === 'EINVALID') return;
        throw error;
      }
      steps.shift();
      if (!steps.length) return;
      result.push({
        protocol: CHECKPOINT_PROTOCOL,
        leaf: { kind: 'checkpoint', hash: digest },
        steps,
      });
      for (const { checkpoint } of steps) {
        if (initial) desired.add(await hashCheckpoint(checkpoint));
        else queue.push(checkpoint);
      }
    };
    if (presented.end < trusted.end) return result;
    let calls = 0;
    await promote(trusted, hash, true);
    while (
      queue.length &&
      result.length < MAX_CONTINUITY - 2 &&
      calls++ < MAX_CONTINUITY
    ) {
      queue.sort(
        (a, b) =>
          PERIOD_LEVELS.indexOf(a.level) - PERIOD_LEVELS.indexOf(b.level) ||
          b.end - a.end,
      );
      const head = queue.pop();
      const digest = await hashCheckpoint(head);
      if (
        desired.has(digest) ||
        desired.has(head.previous) ||
        desired.has(head.prior?.hash)
      ) {
        break;
      }
      if (checked.has(digest) || head.end < trusted.end) continue;
      checked.add(digest);
      await promote(head, digest, false);
      const previous = this.#periodOf(head.level, head.start - 1);
      const links = [
        head.prior,
        head.previous && { ...previous, hash: head.previous },
      ];
      for (const link of links) {
        if (!link || added.has(link.hash)) continue;
        const prev = await this.read(link.level, link.start);
        if (!prev || prev.end < trusted.end) continue;
        const actual = await hashCheckpoint(prev);
        if (actual !== link.hash) continue;
        result.push(prev);
        added.add(link.hash);
        queue.push(prev);
      }
    }
    return result;
  }

  // Finest sealed checkpoint: the anchor a peer compares on reconnect
  async latest() {
    const state = await this.#loadState();
    if (state === null) return null;
    const levels = PERIOD_LEVELS.filter((level) => state.heads[level]);
    levels.sort((a, b) => state.heads[b].end - state.heads[a].end);
    for (const level of levels) {
      const head = state.heads[level];
      const period = this.#periodOf(level, head.end - 1);
      const checkpoint = await this.read(level, period.start);
      if (!checkpoint) continue;
      const hash = await hashCheckpoint(checkpoint);
      const valid = await this.#isVerified(checkpoint, hash);
      if (hash !== head.hash || !valid) {
        throw codedError('EINVALID', 'Invalid checkpoint head');
      }
      return checkpoint;
    }
    return null;
  }

  async #unsealedBlocks(state) {
    const head = await this.#chain.head();
    const stop = state ? state.sequence : -1;
    if (head.sequence < stop) {
      throw codedError('EINVALID', 'Chain is behind the sealed range');
    }
    // Audit links run backward. Spill only verified headers when the backlog
    // exceeds one page, then consume them forward across epoch boundaries.
    const scratch = `${this.#folder}/scan`;
    let hash = head.hash;
    let page = [];
    let next = null;
    let pages = 0;
    for (let sequence = head.sequence; sequence > stop; sequence--) {
      if (page.length === BLOCK_SCAN_PAGE) {
        const name = `${String(pages++)}.json`;
        const packet = { next, blocks: page.reverse() };
        next = await digest(SCAN_DOMAIN, packet);
        await this.#writeJson(scratch, name, packet);
        page = [];
      }
      const block = await this.#chain.readBlock(hash);
      if (block.pruned || block.sequence !== sequence) {
        const message = `Unsealed block unavailable: ${hash}`;
        throw codedError('EINVALID', message);
      }
      const recordRoot = block.record === true ? hash : block.recordRoot;
      page.push({ hash, sequence, recordRoot, timestamp: block.timestamp });
      hash = block.previous;
    }
    const sealed = state ? state.hash : null;
    if (hash !== sealed) {
      throw codedError('EINVALID', 'Chain does not extend sealed range');
    }
    page.reverse();
    let position = 0;
    const files = this.#files;
    const advance = async () => {
      position++;
      if (position < page.length || !pages) return;
      const name = `${String(--pages)}.json`;
      const packet = await this.#readJson(scratch, name);
      const checksum = packet ? await digest(SCAN_DOMAIN, packet) : null;
      if (checksum !== next) {
        throw codedError('EINVALID', 'Invalid checkpoint scan page');
      }
      next = packet.next;
      page = packet.blocks;
      position = 0;
      await files.remove(scratch, name);
    };
    return {
      get current() {
        return page[position];
      },
      advance,
      async close() {
        while (pages) await files.remove(scratch, `${String(--pages)}.json`);
      },
    };
  }

  #initialState(first) {
    const origin = periodOf('year', first.timestamp).start;
    const chain = this.#chain.id;
    const heads = emptyHeads();
    const pruned = emptyHeads();
    const sealed = { sequence: -1, hash: null, recordRoot: null };
    return { chain, origin, cursor: origin, pruned, ...sealed, heads };
  }

  async #loadPending() {
    const folder = `${this.#folder}/pending`;
    const names = await this.#files.list(folder);
    const pending = new Map();
    let bytes = 0;
    let arrival = 0;
    for (let i = 0; i < names.length; i++) {
      const text = await this.#files.read(folder, names[i]);
      const entry = text === undefined ? null : parseJson(text);
      if (!isPendingEntry(entry)) {
        throw codedError('EINVALID', 'Corrupted pending commitment');
      }
      pending.set(entry.hash, entry);
      bytes += text.length;
      arrival = Math.max(arrival, entry.arrival);
    }
    this.#pending = pending;
    this.#pendingBytes = bytes;
    this.#arrival = arrival;
    return pending;
  }

  async #settlePending(entries) {
    const folder = `${this.#folder}/pending`;
    for (let i = 0; i < entries.length; i++) {
      const { hash, start } = entries[i];
      const receipts = this.#hashFolder('receipts', hash);
      await this.#writeJson(receipts, `${hash}.json`, { start });
      await this.#files.remove(folder, `${hash}.json`);
      this.#pendingBytes -= canonical(entries[i]).length;
      this.#pending.delete(hash);
    }
  }

  // Pending entries before the cursor were sealed into their own epoch
  async #settleSealed(state) {
    const sealed = [];
    for (const entry of this.#pending.values()) {
      if (entry.start < state.cursor) sealed.push(entry);
    }
    await this.#settlePending(sealed);
  }

  #pendingList() {
    return Array.from(this.#pending.values()).sort(byArrival);
  }

  #nextPeriod(cursor, limit, nextMs) {
    for (let i = PERIOD_LEVELS.length - 1; i > 0; i--) {
      const period = this.#periodOf(PERIOD_LEVELS[i], cursor);
      const isAligned = period.start === cursor && period.end <= limit;
      const isEmpty = nextMs >= period.end;
      if (isAligned && isEmpty) return period;
    }
    return this.#periodOf('epoch', cursor);
  }

  async #sign(body) {
    const hash = await hashCheckpoint(body);
    if (!isSegment(this.#signer?.keyId) || !this.#publicKey) {
      throw codedError(
        'EUNTRUSTED',
        'Checkpoint signer and trusted key required',
      );
    }
    const { privateKey } = this.#signer;
    const signature = await sign(privateKey, CHECKPOINT_DOMAIN, hash);
    const checkpoint = { ...body, signature };
    // The signer's private key matches a fixed trusted key once and for all
    if (!this.#isPairVerified) {
      const valid = await isSignedBy(checkpoint, hash, this.#publicKey);
      if (!valid) {
        throw codedError(
          'EUNTRUSTED',
          'Checkpoint signer does not match trusted key',
        );
      }
      this.#isPairVerified = typeof this.#publicKey !== 'function';
    }
    this.#remember(hash, signature);
    return { hash, checkpoint };
  }

  // A fixed trusted key gives the same answer for the same signed hash, so
  // successes are kept; a key lookup can change and is asked every time
  #remember(hash, signature) {
    if (typeof this.#publicKey === 'function') return;
    if (this.#signed.size >= SIGNED_CACHE) {
      this.#signed.delete(this.#signed.values().next().value);
    }
    this.#signed.add(`${hash}:${signature}`);
  }

  async #isSigned(checkpoint, hash) {
    if (this.#signed.has(`${hash}:${checkpoint.signature}`)) return true;
    const signed = await isSignedBy(checkpoint, hash, this.#publicKey);
    if (signed) this.#remember(hash, checkpoint.signature);
    return signed;
  }

  async #publish(
    state,
    period,
    content,
    prior = this.read(period.level, period.start),
  ) {
    const { level, start, end } = period;
    const { leaves, first, last, children } = content;
    const root = content.root || merkleRoot(await leafHashesOf(leaves));
    const count = content.count ?? leaves.length;
    const previous = state.heads[level]?.hash ?? null;
    const signer = this.#signer?.keyId;
    const header = {
      level,
      start,
      end,
      chain: state.chain,
      protocol: CHECKPOINT_PROTOCOL,
    };
    const range = { first, last, count, root: await root, previous };
    if (!signer) {
      throw codedError('EUNTRUSTED', 'Checkpoint signer required');
    }
    const existing = await prior;
    const { sequence, hash: lastHash, recordRoot } = state;
    const sealed = content.sealed ?? { sequence, hash: lastHash, recordRoot };
    const body = {
      ...header,
      ...range,
      sealed: sealed.sequence < 0 ? null : sealed,
      signer,
    };
    if (state.tip && (!existing || existing.prior)) body.prior = state.tip;
    if (children !== undefined) body.children = children;
    const folder = this.#location(period);
    const hash = await hashCheckpoint(body);
    const known = existing ? await hashCheckpoint(existing) : '';
    const isSame = known === hash;
    if (existing && !isSame) {
      throw codedError('ECONFLICT', 'Sealed checkpoint differs');
    }
    const signed = isSame ? { checkpoint: existing } : await this.#sign(body);
    const valid = isSame ? await this.#isVerified(existing, known) : true;
    if (!valid) {
      throw codedError('EINVALID', 'Invalid checkpoint signature');
    }
    if (!isSame) {
      await this.#writeJson(folder, `${start}.json`, signed.checkpoint);
    }
    const heads = { ...state.heads, [level]: { end, hash } };
    const cursor = Math.max(state.cursor, end);
    const tip = { hash, level, start };
    const next = { ...state, cursor, heads, tip, ...sealed };
    await this.#saveState(next);
    return { state: next, checkpoint: signed.checkpoint };
  }

  async #childrenOf(period) {
    const level = levelAt(period.level, -1);
    const children = [];
    let first = null;
    let last = null;
    let time = period.start;
    while (time < period.end) {
      const child = this.#periodOf(level, time);
      const checkpoint = await this.read(level, child.start);
      if (checkpoint === null) {
        throw codedError('EINVALID', `Missing child: ${level} ${time}`);
      }
      const valid = await this.#isVerified(checkpoint);
      if (!valid) {
        throw codedError('EINVALID', 'Invalid child checkpoint');
      }
      children.push(await hashCheckpoint(checkpoint));
      if (first === null) first = checkpoint.first;
      if (checkpoint.last !== null) last = checkpoint.last;
      time = child.end;
    }
    const leaves = children.map((hash) => ['checkpoint', hash]);
    return { leaves, first, last, children };
  }

  async #rollUp(state, published) {
    let next = state;
    for (let i = 1; i < PERIOD_LEVELS.length; i++) {
      const level = PERIOD_LEVELS[i];
      const period = this.#periodOf(level, next.cursor - 1);
      if (period.end !== next.cursor || period.start < next.origin) break;
      if (isSealed(next.heads, i, period.end)) continue;
      const content = await this.#childrenOf(period);
      const result = await this.#publish(next, period, content);
      published.push(result.checkpoint);
      next = result.state;
    }
    return next;
  }

  seal(nowMs = this.#now()) {
    return this.#chain.serialize(async () => {
      const published = [];
      const stored = await this.#loadState();
      const blocks = await this.#unsealedBlocks(stored);
      try {
        let state = stored ?? this.#initialState(blocks.current);
        await this.#loadPending();
        await this.#settleSealed(state);
        state = await this.#rollUp(state, published);
        const pending = this.#pendingList();
        const limit = this.#periodOf('epoch', nowMs).start;
        let position = 0;
        while (state.cursor < limit) {
          const nextBlock = blocks.current?.timestamp ?? Infinity;
          const nextEntry = pending[position]?.start ?? Infinity;
          const nextMs = Math.min(nextBlock, nextEntry);
          const period = this.#nextPeriod(state.cursor, limit, nextMs);
          const isEpoch = period.level === 'epoch';
          const empty = { leaves: [], first: null, last: null };
          const prior = await this.read(period.level, period.start);
          const pages = this.#pages(period, !!prior);
          const epoch = isEpoch
            ? await epochContent(period, pages, blocks, position, pending)
            : null;
          const content = epoch ? epoch.content : empty;
          const result = await this.#publish(state, period, content, prior);
          published.push(result.checkpoint);
          if (epoch) {
            await this.#settlePending(epoch.entries);
            position = epoch.pending;
          }
          state = await this.#rollUp(result.state, published);
        }
        return published;
      } finally {
        await blocks.close();
      }
    });
  }

  async #checkCommitment(commitment, publicKey, nowMs) {
    if (!isCheckpoint(commitment)) {
      throw codedError('EINVALID', 'Invalid commitment');
    }
    if (commitment.chain === this.#chain.id) {
      throw codedError('EINVALID', 'Commitment of the own chain');
    }
    if (commitment.end > nowMs) {
      throw codedError('EINVALID', 'Commitment from the future');
    }
    const hash = await hashCheckpoint(commitment);
    const isSigned = publicKey
      ? await isSignedBy(commitment, hash, publicKey)
      : false;
    if (!isSigned) {
      throw codedError('EUNTRUSTED', 'Invalid commitment signature');
    }
    return hash;
  }

  #receiptOf(hash, start) {
    const period = this.#periodOf('epoch', start);
    return { period, accepted: true, hash };
  }

  async admit(commitment, options = {}) {
    const { publicKey = null, chain: expected, signer, signal } = options;
    signal?.throwIfAborted();
    if (
      (expected && commitment?.chain !== expected) ||
      (signer && commitment?.signer !== signer)
    ) {
      throw codedError('EUNTRUSTED', 'Commitment identity mismatch');
    }
    const nowMs = options.now ?? this.#now();
    const hash = await this.#checkCommitment(commitment, publicKey, nowMs);
    return this.#chain.serialize(async () => {
      const pending = await this.#loadPending();
      signal?.throwIfAborted();
      const known = pending.get(hash);
      if (known) return this.#receiptOf(hash, known.start);
      const receipts = this.#hashFolder('receipts', hash);
      const sealed = await this.#readJson(receipts, `${hash}.json`);
      if (sealed) return this.#receiptOf(hash, sealed.start);
      const { chain, level } = commitment;
      const children = `${this.#folder}/children`;
      const name = `${chain}.json`;
      const saved = await this.#readJson(children, name);
      const heads = saved ?? {};
      const last = heads.latest ?? heads[level];
      if (last && last.hash !== hash && last.header?.end > commitment.end) {
        throw codedError('ECONFLICT', 'Conflicting or stale child commitment');
      }
      if (last?.header && last.hash !== hash) {
        const digest = await hashCheckpoint(last.header);
        const prior = await isSignedBy(last.header, last.hash, publicKey);
        const evidence = options.evidence ?? [];
        if (!Array.isArray(evidence) || evidence.length > MAX_CONTINUITY) {
          throw codedError('ELIMIT', 'Child continuity evidence limit');
        }
        const result = await compareAnchor(last.header, commitment, {
          publicKey,
          evidence,
        });
        if (digest !== last.hash || !prior || result !== 'extends') {
          throw codedError(
            'ECONFLICT',
            'Child checkpoint continuity is unverified',
          );
        }
      }
      const state = await this.#loadState();
      const open = this.#periodOf('epoch', nowMs).start;
      const start = state ? Math.max(open, state.cursor) : open;
      const child = { chain: commitment.chain, level: commitment.level };
      const arrival = this.#arrival + 1;
      const entry = { hash, start, arrival, child };
      const text = canonical(entry);
      if (this.#pendingBytes + text.length > this.#maxPendingBytes) {
        throw codedError('ELIMIT', 'Pending commitments limit');
      }
      const folder = `${this.#folder}/pending`;
      const slot = { start: commitment.start, hash, header: commitment };
      signal?.throwIfAborted();
      await this.#files.write(
        children,
        name,
        canonical({ ...heads, [level]: slot, latest: slot }),
        { signal },
      );
      signal?.throwIfAborted();
      await this.#files.write(folder, `${hash}.json`, text, { signal });
      this.#arrival = arrival;
      this.#pendingBytes += text.length;
      pending.set(hash, entry);
      return this.#receiptOf(hash, start);
    });
  }

  async #extend(steps) {
    const result = steps.slice();
    let child = result[result.length - 1].checkpoint;
    let period = parentPeriod(child);
    while (period) {
      const parent = await this.read(period.level, period.start);
      if (parent === null || !parent.children) break;
      const hash = await hashCheckpoint(child);
      const index = parent.children.indexOf(hash);
      if (index < 0) {
        throw codedError('EINVALID', `Child not in parent: ${hash}`);
      }
      const leaves = parent.children.map((item) => ['checkpoint', item]);
      const path = await inclusionProof(await leafHashesOf(leaves), index);
      result.push({ checkpoint: parent, index, path });
      child = parent;
      period = parentPeriod(child);
    }
    return result;
  }

  async #storedProof(hash) {
    if (!isDigest(hash)) throw new TypeError('Invalid proof digest');
    const folder = this.#hashFolder('proofs', hash);
    const proof = await this.#readJson(folder, `${hash}.json`);
    if (proof === null) return null;
    if (!isProof(proof) || proof.leaf.hash !== hash) {
      throw codedError('EINVALID', 'Corrupted proof');
    }
    const steps = await this.#extend(proof.steps);
    return { ...proof, steps };
  }

  async #proveLeaf(kind, hash, epoch, position) {
    if (epoch === null) return null;
    const pages = this.#pages(epoch);
    let offset =
      position ?? (epoch.first === null ? 0 : epoch.last - epoch.first + 1);
    while (offset < epoch.count) {
      const number = Math.floor(offset / EPOCH_PAGE);
      const page = await pages.page(epoch, number);
      const start = offset % EPOCH_PAGE;
      const found =
        position === undefined
          ? page.leaves.findIndex(
              ([type, item], i) => i >= start && type === kind && item === hash,
            )
          : start;
      if (
        position !== undefined &&
        (page.leaves[found][0] !== kind || page.leaves[found][1] !== hash)
      ) {
        return null;
      }
      if (found >= 0) {
        return this.#pageProof(epoch, page, number * EPOCH_PAGE, found);
      }
      if (position !== undefined) return null;
      offset = (number + 1) * EPOCH_PAGE;
    }
    return null;
  }

  // Proof of leaf i of an epoch page, extended up to the newest checkpoint
  // Steps above the epoch are the same for each of its leaves: a caller
  // proving many leaves passes them in with a memo for the page tree
  async #pageProof(checkpoint, page, base, i, upper = null, memo = undefined) {
    const [kind, hash] = page.leaves[i];
    const inner = await inclusionProof(page.hashes, i, memo);
    const path = inner.concat(page.path);
    const first = { checkpoint, index: base + i, path };
    const steps = upper ? [first, ...upper] : await this.#extend([first]);
    return { protocol: CHECKPOINT_PROTOCOL, leaf: { kind, hash }, steps };
  }

  // End of an empty checkpoint written directly above the given level
  async #emptyCover(timeMs, depth) {
    for (let i = depth + 1; i < PERIOD_LEVELS.length; i++) {
      const period = this.#periodOf(PERIOD_LEVELS[i], timeMs);
      const checkpoint = await this.read(period.level, period.start);
      if (checkpoint && !checkpoint.children) return checkpoint.end;
    }
    return -1;
  }

  async #epochOf(block, state, maxPeriods) {
    const { sequence } = block;
    const from = this.#periodOf('epoch', block.timestamp).start;
    let time = Math.max(from, state.origin);
    let checked = 0;
    while (time < state.cursor) {
      if (++checked > maxPeriods) {
        throw codedError('ELIMIT', 'Proof lookup limit');
      }
      const epoch = await this.read('epoch', time);
      if (epoch === null) {
        const end = await this.#emptyCover(time, 0);
        time = end < 0 ? time + this.#epochMs : end;
        continue;
      }
      const isAfter = epoch.first !== null && epoch.first <= sequence;
      if (isAfter && sequence <= epoch.last) {
        return epoch;
      }
      time = epoch.end;
    }
    return null;
  }

  proof(blockHash) {
    return this.#findProof(blockHash, Infinity);
  }

  async #findProof(blockHash, maxPeriods) {
    const stored = await this.#storedProof(blockHash);
    if (stored?.leaf.kind === 'block') return stored;
    const block = await this.#chain.readBlock(blockHash);
    if (block.pruned) {
      throw codedError('EPRUNED', `Block detail was pruned: ${blockHash}`);
    }
    const state = await this.#loadState();
    if (!state || block.sequence > state.sequence) return null;
    const period = await this.#epochOf(block, state, maxPeriods);
    if (period === null) return null;
    return this.#proveLeaf(
      'block',
      blockHash,
      period,
      block.sequence - period.first,
    );
  }

  async receipt(commitmentHash) {
    const stored = await this.#storedProof(commitmentHash);
    if (stored?.leaf.kind === 'commitment') return stored;
    const folder = this.#hashFolder('receipts', commitmentHash);
    const index = await this.#readJson(folder, `${commitmentHash}.json`);
    if (index === null) return null;
    const epoch = await this.read('epoch', index.start);
    return this.#proveLeaf('commitment', commitmentHash, epoch);
  }

  async invocation(reference) {
    const { block: hash, target, contract, invocation, revision } = reference;
    const block = await this.#chain.readBlock(hash);
    const record = block.data;
    const evidence = record?.evidence;
    if (
      block.record !== true ||
      record?.type !== 'record' ||
      record.id !== target ||
      record.revision !== revision ||
      evidence?.status !== 'ok' ||
      evidence.contract !== contract ||
      evidence.invocation !== invocation ||
      evidence.target !== target ||
      !isDigest(evidence.result)
    ) {
      return null;
    }
    const proof = await this.#findProof(hash, MAX_CONTINUITY);
    if (!proof) return { pending: true };
    const top = proof.steps.at(-1).checkpoint;
    const verified = await verifyProof(proof, top, this.#publicKey);
    if (!verified) {
      throw codedError('EINVALID', 'Invalid invocation inclusion');
    }
    const receipt = {
      protocol: CHECKPOINT_PROTOCOL,
      chain: this.#chain.id,
      signer: this.#signer.keyId,
      contract,
      version: evidence.version,
      target,
      invocation,
      revision,
      block: hash,
      result: evidence.result,
      status: 'ok',
      timestamp: block.timestamp,
    };
    const signature = await sign(
      this.#signer.privateKey,
      INVOCATION_DOMAIN,
      receipt,
    );
    return { receipt, signature, proof };
  }

  async covers(marker) {
    if (!isDigest(marker.hash) || marker.chain !== this.#chain.id) return false;
    const proof = await this.#storedProof(marker.hash);
    if (proof?.leaf.kind !== 'block') return false;
    const { index, checkpoint } = proof.steps[0];
    if (
      checkpoint.first === null ||
      checkpoint.first + index !== marker.sequence ||
      checkpoint.last < marker.sequence
    ) {
      return false;
    }
    const top = proof.steps[proof.steps.length - 1].checkpoint;
    const trusted = await this.read(top.level, top.start);
    return (
      !!trusted &&
      !!this.#publicKey &&
      verifyProof(proof, trusted, this.#publicKey)
    );
  }

  async #isVerified(checkpoint, knownHash) {
    const hash =
      knownHash === undefined ? await hashCheckpoint(checkpoint) : knownHash;
    const { children } = checkpoint;
    if (children) {
      const leaves = children.map((item) => ['checkpoint', item]);
      const root = await merkleRoot(await leafHashesOf(leaves));
      if (root !== checkpoint.root) return false;
    }
    if (!this.#publicKey || checkpoint.chain !== this.#chain.id) return false;
    return this.#isSigned(checkpoint, hash);
  }

  async #pinProofs(pinned) {
    let count = 0;
    for (let i = 0; i < pinned.length; i++) {
      const hash = pinned[i];
      const folder = this.#hashFolder('proofs', hash);
      let proof = await this.#storedProof(hash);
      proof ??= await this.receipt(hash);
      proof ??= await this.#blockProof(hash);
      if (proof === null) {
        throw codedError('EPRUNED', `Requested proof unavailable: ${hash}`);
      }
      const top = proof.steps[proof.steps.length - 1].checkpoint;
      const isValid = await verifyProof(proof, top, this.#publicKey);
      if (!isValid) throw codedError('EINVALID', `Invalid proof: ${hash}`);
      await this.#writeJson(folder, `${hash}.json`, proof);
      count++;
    }
    return count;
  }

  async #blockProof(hash) {
    try {
      return await this.proof(hash);
    } catch (error) {
      if (error.code === 'ENOTFOUND' || error.code === 'EPRUNED') return null;
      throw error;
    }
  }

  // The epoch's first proof is verified in full up to the top checkpoint;
  // the steps above the epoch are then shared, and every later leaf only
  // needs its inclusion in the signed epoch root
  async #pruneEpoch(checkpoint, pinned, marker, counts) {
    const pages = this.#pages(checkpoint);
    const head = await this.#chain.head();
    const epoch = { checkpoint, head, pinned, marker, counts, upper: null };
    for (let offset = 0; offset < checkpoint.count; offset += EPOCH_PAGE) {
      const number = Math.floor(offset / EPOCH_PAGE);
      const page = await pages.page(checkpoint, number);
      await this.#prunePage(epoch, page, offset);
    }
  }

  async #isProven(epoch, proof, index) {
    if (epoch.upper) {
      const { count: size, root } = epoch.checkpoint;
      const leaf = await leafHash(proof.leaf.kind, proof.leaf.hash);
      const { path } = proof.steps[0];
      return verifyInclusion({ leaf, index, size, path, root });
    }
    const top = proof.steps[proof.steps.length - 1].checkpoint;
    const isValid = await verifyProof(proof, top, this.#publicKey);
    if (isValid) epoch.upper = proof.steps.slice(1);
    return isValid;
  }

  async #prunePage(epoch, page, offset) {
    const { checkpoint, head, pinned, marker, counts } = epoch;
    const { leaves } = page;
    const memo = new Map();
    const kept = new Set();
    const read = new Map();
    for (const [kind, hash] of leaves) {
      if (kind !== 'block' || pinned.has(hash)) continue;
      if (hash === head.hash) {
        kept.add(hash);
      } else if (this.#retainBlock) {
        const block = await this.#chain.readBlock(hash);
        if (block.pruned) continue;
        const keep = await this.#retainBlock(
          hash,
          block.data,
          block.record === true,
        );
        if (keep) kept.add(hash);
        else read.set(hash, block);
      }
    }
    for (let i = 0; i < leaves.length; i++) {
      const [kind, hash] = leaves[i];
      if (pinned.has(hash)) continue;
      const next = leaves[i + 1];
      const boundary =
        !next ||
        next[0] !== 'block' ||
        pinned.has(next[1]) ||
        kept.has(next[1]);
      if (kind === 'commitment' || kept.has(hash) || boundary) {
        const { upper } = epoch;
        const proof = await this.#pageProof(
          checkpoint,
          page,
          offset,
          i,
          upper,
          memo,
        );
        const valid = await this.#isProven(epoch, proof, offset + i);
        if (!valid) {
          throw codedError('EINVALID', 'Invalid pruning proof');
        }
        await this.#writeJson(
          this.#hashFolder('proofs', hash),
          `${hash}.json`,
          proof,
        );
        counts.proofs++;
      }
      if (kind === 'block' && !kept.has(hash)) {
        const block = read.get(hash);
        read.delete(hash);
        await this.#chain.markPruned(hash, boundary ? marker : null, block);
        counts.blocks++;
      }
    }
  }

  async #pruneTree(checkpoint, pinned, marker, counts) {
    const level = levelAt(checkpoint.level, -1);
    let time = checkpoint.start;
    for (let i = 0; time < checkpoint.end; i++) {
      const period = this.#periodOf(level, time);
      time = period.end;
      const child = await this.read(level, period.start);
      if (child === null) {
        if (level === 'epoch') {
          await this.#pages(period).remove();
        }
        continue;
      }
      const hash = await hashCheckpoint(child);
      if (hash !== checkpoint.children[i]) {
        throw codedError('EINVALID', `Child mismatch: ${hash}`);
      }
      if (level === 'epoch') {
        await this.#pruneEpoch(child, pinned, marker, counts);
      } else if (child.children) {
        await this.#pruneTree(child, pinned, marker, counts);
      }
      await this.#files.remove(this.#location(period), `${period.start}.json`);
      if (level === 'epoch') {
        await this.#pages(period).remove();
      }
      counts.periods++;
    }
  }

  prune(options = {}) {
    const { before = this.#now(), pinned = [] } = options;
    const level = options.level ?? this.#retention.level ?? 'day';
    const depth = PERIOD_LEVELS.indexOf(level);
    if (depth < 1) {
      throw new RangeError(`Cannot retain level: ${level}`);
    }
    return this.#chain.serialize(async () => {
      const counts = { periods: 0, blocks: 0, proofs: 0 };
      const stored = await this.#loadState();
      if (!stored) return counts;
      const limit = Math.min(before, stored.cursor);
      let state = stored;
      let time = state.pruned[level] ?? state.origin;
      const first = this.#periodOf(level, time);
      const eligible = isSealed(state.heads, depth, first.end);
      if (first.end > limit || !eligible) return counts;
      // Re-anchor proofs already promised by an earlier pruning pass before
      // deleting the intermediate signed checkpoints they depend on.
      const retain = new Set(pinned);
      for (const prefix of HEX) {
        const names = await this.#files.list(
          `${this.#folder}/proofs/${prefix}`,
        );
        for (const name of names) {
          const hash = name.slice(0, -5);
          if (isDigest(hash)) retain.add(hash);
        }
      }
      counts.proofs += await this.#pinProofs(Array.from(retain));
      const kept = new Set(pinned);
      while (time < limit) {
        const period = this.#periodOf(level, time);
        const isPublished = isSealed(state.heads, depth, period.end);
        if (period.end > limit || !isPublished) break;
        const checkpoint = await this.read(level, period.start);
        const cover = checkpoint
          ? period.end
          : await this.#emptyCover(time, depth);
        if (cover < 0) break;
        time = cover;
        if (checkpoint?.children) {
          const isValid = await this.#isVerified(checkpoint);
          if (!isValid) {
            throw codedError('EINVALID', 'Unverified checkpoint');
          }
          const hash = await hashCheckpoint(checkpoint);
          const marker = { period, checkpoint: hash };
          await this.#pruneTree(checkpoint, kept, marker, counts);
        }
        const pruned = { ...state.pruned, [level]: Math.min(time, limit) };
        state = await this.#saveState({ ...state, pruned });
      }
      return counts;
    });
  }
}

module.exports = {
  INVOCATION_DOMAIN,
  PERIOD_LEVELS,
  periodOf,
  parentPeriod,
  leafHash,
  merkleRoot,
  inclusionProof,
  verifyInclusion,
  hashCheckpoint,
  verifyProof,
  verifyReceipt,
  verifyCheckpoint,
  compareAnchor,
  Checkpoints,
};
