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

const subtreeRoot = async (leaves, start, end) => {
  if (end - start === 1) return leaves[start];
  const middle = start + splitOf(end - start);
  const left = await subtreeRoot(leaves, start, middle);
  const right = await subtreeRoot(leaves, middle, end);
  return nodeHash(left, right);
};

const merkleRoot = (leafHashes) => {
  if (leafHashes.length === 0) return Promise.resolve(MERKLE_EMPTY);
  return subtreeRoot(leafHashes, 0, leafHashes.length);
};

// RFC 9162 2.1.3.2
const verifyInclusion = async ({ leaf, index, size, path, root }) => {
  if (!isNatural(index) || !isNatural(size) || index >= size) return false;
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
  verifyInclusion,
};
