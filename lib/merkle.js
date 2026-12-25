'use strict';

const { hexToBytes, concatBytes } = require('metautil');

const { canonicalBytes, isDigest, sha256, isNatural } = require('./format.js');

// Domain separation of RFC 9162: a leaf never hashes like a node
const MERKLE_LEAF = Uint8Array.of(0x00);
const MERKLE_NODE = Uint8Array.of(0x01);
const MERKLE_EMPTY =
  'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';

const leafHash = (kind, hash) =>
  sha256(concatBytes(MERKLE_LEAF, canonicalBytes([kind, hash])));

const nodeHash = (left, right) =>
  sha256(concatBytes(MERKLE_NODE, hexToBytes(left), hexToBytes(right)));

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

const merkleRoot = (leafHashes, memo) => {
  if (leafHashes.length === 0) return Promise.resolve(MERKLE_EMPTY);
  return subtreeRoot(leafHashes, 0, leafHashes.length, memo);
};

// RFC 9162 2.1.3.1: siblings ordered from the leaf to the root
const inclusionProof = async (leafHashes, index, memo) => {
  if (!isNatural(index) || index >= leafHashes.length) {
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

module.exports = {
  MERKLE_EMPTY,
  leafHash,
  nodeHash,
  splitOf,
  merkleRoot,
  inclusionProof,
  verifyInclusion,
};
