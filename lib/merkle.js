'use strict';

const { canonical, canonicalBytes, fromHex, isDigest } = require('./format.js');
const { codedError, sha256 } = require('./format.js');

const MERKLE_LEAF = 0x00;
const MERKLE_NODE = 0x01;
const MERKLE_EMPTY =
  'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';

const leafHash = (kind, hash) => {
  const text = canonicalBytes([kind, hash]);
  const bytes = new Uint8Array(text.length + 1);
  bytes[0] = MERKLE_LEAF;
  bytes.set(text, 1);
  return sha256(bytes);
};

const nodeHash = (left, right) => {
  const bytes = new Uint8Array(65);
  bytes[0] = MERKLE_NODE;
  bytes.set(fromHex(left), 1);
  bytes.set(fromHex(right), 33);
  return sha256(bytes);
};

// RFC 9162 2.1.1: k is the largest power of two smaller than size
const splitOf = (size) => {
  let k = 1;
  while (k * 2 < size) k *= 2;
  return k;
};

// A memo shared by proofs over the same leaves keeps each subtree root
const subtreeRoot = async (leaves, start, end, memo) => {
  if (end - start === 1) return leaves[start];
  const key = `${start}:${end}`;
  const known = memo?.get(key);
  if (known !== undefined) return known;
  const middle = start + splitOf(end - start);
  const left = await subtreeRoot(leaves, start, middle, memo);
  const right = await subtreeRoot(leaves, middle, end, memo);
  const root = await nodeHash(left, right);
  memo?.set(key, root);
  return root;
};

const merkleRoot = (leafHashes) => {
  if (leafHashes.length === 0) return Promise.resolve(MERKLE_EMPTY);
  return subtreeRoot(leafHashes, 0, leafHashes.length);
};

// RFC 9162 2.1.3.1: siblings ordered from the leaf to the root
const inclusionProof = async (leafHashes, index, memo) => {
  const isIndex = Number.isSafeInteger(index) && index >= 0;
  if (!isIndex || index >= leafHashes.length) {
    throw new RangeError(`Leaf index out of range: ${index}`);
  }
  const siblings = [];
  let start = 0;
  let end = leafHashes.length;
  while (end - start > 1) {
    const middle = start + splitOf(end - start);
    const isLeft = index < middle;
    const from = isLeft ? middle : start;
    const to = isLeft ? end : middle;
    siblings.push(await subtreeRoot(leafHashes, from, to, memo));
    if (isLeft) end = middle;
    else start = middle;
  }
  return siblings.toReversed();
};

// RFC 9162 2.1.3.2
const verifyInclusion = async ({ leaf, index, size, path, root }) => {
  const isRange = Number.isSafeInteger(index) && Number.isSafeInteger(size);
  if (!isRange || index < 0 || index >= size) return false;
  if (!isDigest(leaf) || !isDigest(root) || !Array.isArray(path)) return false;
  let fn = index;
  let sn = size - 1;
  let hash = leaf;
  for (let i = 0; i < path.length; i++) {
    const sibling = path[i];
    if (sn === 0 || !isDigest(sibling)) return false;
    if (fn % 2 === 1 || fn === sn) {
      hash = await nodeHash(sibling, hash);
      while (fn % 2 === 0 && fn !== 0) {
        fn = Math.floor(fn / 2);
        sn = Math.floor(sn / 2);
      }
    } else {
      hash = await nodeHash(hash, sibling);
    }
    fn = Math.floor(fn / 2);
    sn = Math.floor(sn / 2);
  }
  return sn === 0 && hash === root;
};

const leafHashesOf = (leaves) =>
  Promise.all(leaves.map(([kind, hash]) => leafHash(kind, hash)));

const EPOCH_PAGE = 256;

const treeError = () => codedError('EINVALID', 'Invalid epoch tree');

const epochPageName = (depth, number) => `${depth}-${number}.json`;

// Full pages form perfectly balanced RFC 9162 subtrees. The last page
// at each level may be shorter. Combining its root preserves the same
// split points as a single tree over the original ordered leaves.
class EpochPages {
  #files;
  #folder;
  #tree;
  #name;
  #levels = [];
  #numbers = [];
  #count = 0;
  #source;
  #published;

  constructor(files, folder, start, published = false) {
    this.#published = published;
    this.#files = files;
    this.#folder = folder;
    this.#tree = `${folder}/${start}.tree`;
    this.#name = `${start}.leaves.json`;
  }

  async #save(folder, name, value) {
    const text = canonical(value);
    if (this.#published) {
      const stored = await this.#files.read(folder, name);
      if (stored !== text) throw treeError();
    } else {
      await this.#files.write(folder, name, text);
    }
  }

  async #flush(depth) {
    const page = this.#levels[depth];
    const number = this.#numbers[depth] ?? 0;
    const name = epochPageName(depth, number);
    await this.#save(this.#tree, name, page);
    const hashes = depth === 0 ? await leafHashesOf(page) : page;
    const root = await merkleRoot(hashes);
    this.#numbers[depth] = number + 1;
    this.#levels[depth] = [];
    await this.#push(depth + 1, root);
  }

  async #push(depth, value) {
    this.#levels[depth] ??= [];
    const page = this.#levels[depth];
    page.push(value);
    if (page.length === EPOCH_PAGE) await this.#flush(depth);
  }

  async append(row) {
    this.#count++;
    await this.#push(0, row);
  }

  async finish() {
    const count = this.#count;
    if (!count) return { count, root: MERKLE_EMPTY };
    if (count < EPOCH_PAGE) {
      const rows = this.#levels[0];
      await this.#save(this.#folder, this.#name, rows);
      return { count, root: await merkleRoot(await leafHashesOf(rows)) };
    }
    let depth = 0;
    while (true) {
      const page = this.#levels[depth];
      if (depth > 0 && !this.#numbers[depth] && page.length === 1) {
        await this.#save(this.#folder, this.#name, { count });
        return { count, root: page[0] };
      }
      if (page.length) await this.#flush(depth);
      depth++;
    }
  }

  async #manifest() {
    if (this.#source === undefined) {
      const raw = await this.#files.read(this.#folder, this.#name);
      this.#source = raw === undefined ? null : JSON.parse(raw);
    }
    return this.#source;
  }

  async #page(depth, number, total) {
    const manifest = await this.#manifest();
    const width = Math.ceil(total / EPOCH_PAGE ** depth);
    const size = Math.min(EPOCH_PAGE, width - number * EPOCH_PAGE);
    if (size < 1) throw treeError();
    if (Array.isArray(manifest)) {
      if (manifest.length !== total) throw treeError();
      const start = number * EPOCH_PAGE;
      if (!depth) return manifest.slice(start, start + size);
      // Compatibility with existing unsplit leaf sets. Newly sealed
      // epochs persist the upper rows and never reconstruct them here.
      const roots = [];
      for (let i = start; i < start + size; i++) {
        const children = await this.#page(depth - 1, i, total);
        const hashes = depth === 1 ? await leafHashesOf(children) : children;
        roots.push(await merkleRoot(hashes));
      }
      return roots;
    }
    if (manifest?.count !== total) throw treeError();
    const text = await this.#files.read(
      this.#tree,
      epochPageName(depth, number),
    );
    const page = text === undefined ? null : JSON.parse(text);
    if (!Array.isArray(page) || page.length !== size) throw treeError();
    return page;
  }

  async page(checkpoint, number) {
    const { count } = checkpoint;
    const leaves = await this.#page(0, number, count);
    const hashes = await leafHashesOf(leaves);
    let root = await merkleRoot(hashes);
    let width = Math.ceil(count / EPOCH_PAGE);
    const path = [];
    let cursor = number;
    for (let depth = 1; width > 1; depth++) {
      const index = cursor % EPOCH_PAGE;
      cursor = Math.floor(cursor / EPOCH_PAGE);
      const upper = await this.#page(depth, cursor, count);
      if (upper[index] !== root) throw treeError();
      const siblings = await inclusionProof(upper, index);
      path.push(...siblings);
      root = await merkleRoot(upper);
      width = Math.ceil(width / EPOCH_PAGE);
    }
    if (root !== checkpoint.root) throw treeError();
    return { leaves, hashes, path };
  }

  async remove() {
    const manifest = await this.#manifest();
    if (manifest && !Array.isArray(manifest)) {
      let width = manifest.count;
      if (!Number.isSafeInteger(width) || width < EPOCH_PAGE) throw treeError();
      for (let depth = 0; width > 1; depth++) {
        width = Math.ceil(width / EPOCH_PAGE);
        for (let page = 0; page < width; page++) {
          await this.#files.remove(this.#tree, epochPageName(depth, page));
        }
      }
    }
    await this.#files.remove(this.#folder, this.#name);
  }
}

module.exports = {
  MERKLE_EMPTY,
  EPOCH_PAGE,
  EpochPages,
  leafHash,
  merkleRoot,
  inclusionProof,
  verifyInclusion,
  leafHashesOf,
};
