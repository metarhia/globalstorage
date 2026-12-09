'use strict';

const { MERKLE_EMPTY, nodeHash, splitOf } = require('../../lib/merkle.js');

// The definitions of RFC 9162 over the whole list of leaves, against which
// the tree of the library is checked

// A memo shared by proofs over the same leaves keeps each subtree root
const subtreeRoot = async (leaves, start, end, memo) => {
  if (end - start === 1) return leaves[start];
  const key = `${start}:${end}`;
  const known = memo.get(key);
  if (known !== undefined) return known;
  const middle = start + splitOf(end - start);
  const left = await subtreeRoot(leaves, start, middle, memo);
  const right = await subtreeRoot(leaves, middle, end, memo);
  const root = await nodeHash(left, right);
  memo.set(key, root);
  return root;
};

const treeRoot = async (leaves, memo = new Map()) => {
  if (leaves.length === 0) return MERKLE_EMPTY;
  return subtreeRoot(leaves, 0, leaves.length, memo);
};

// RFC 9162 2.1.3.1: siblings ordered from the leaf to the root
const inclusionProof = async (leaves, index, memo = new Map()) => {
  const siblings = [];
  let start = 0;
  let end = leaves.length;
  while (end - start > 1) {
    const middle = start + splitOf(end - start);
    const isLeft = index < middle;
    const from = isLeft ? middle : start;
    const to = isLeft ? end : middle;
    siblings.push(await subtreeRoot(leaves, from, to, memo));
    if (isLeft) end = middle;
    else start = middle;
  }
  return siblings.toReversed();
};

module.exports = { treeRoot, inclusionProof };
