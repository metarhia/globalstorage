'use strict';

const { compactPlan } = require('./revisions.js');

// Editing history kept by a versioned collection (D11.1). `full` keeps every
// revision; `compact` keeps each head's chain to its keyframe; `bounded`
// keeps what is within `bounds`; `state` keeps only the heads
const RETENTION_POLICIES = ['full', 'compact', 'bounded', 'state'];
const BOUNDS_KEYS = ['count', 'age'];

const isBound = (value) =>
  value === undefined || (Number.isSafeInteger(value) && value > 0);

// `count` revision levels and `age` in ms: positive, at least one present
const isRetentionBounds = (bounds) => {
  if (bounds === null || typeof bounds !== 'object') return false;
  if (Array.isArray(bounds)) return false;
  const keys = Object.keys(bounds);
  if (keys.length === 0 || !keys.every((key) => BOUNDS_KEYS.includes(key))) {
    return false;
  }
  return isBound(bounds.count) && isBound(bounds.age);
};

// Nodes within every configured bound: `count` levels below the deepest
// head, and stored within `age` of `now`. An unknown store time is kept
const boundedKeep = (order, heads, bounds, now) => {
  const { count, age } = bounds;
  const headSet = new Set(heads);
  let top = 0;
  for (const node of order) {
    if (headSet.has(node.hash)) top = Math.max(top, node.depth);
  }
  const keep = [];
  for (const node of order) {
    if (node.beyond) continue;
    const isRecent = count === undefined || node.depth > top - count;
    const isYoung =
      age === undefined || node.time === null || node.time >= now - age;
    if (isRecent && isYoung) keep.push(node.hash);
  }
  return keep;
};

// The compaction of one record's history under its policy (D11.1), or null
// when the policy keeps everything. `compactPlan` adds the heads, the merge
// bases of competing heads, descendants of kept nodes and the delta chains
// kept nodes need, so `keep` only ever adds
const retentionPlan = (history, heads, options) => {
  const { policy, bounds = null, keep = [], now = Date.now() } = options;
  if (policy === 'full') return null;
  const policyKeep =
    policy === 'bounded' ? boundedKeep(history.order, heads, bounds, now) : [];
  return compactPlan(history, heads, keep.concat(policyKeep));
};

// Records under `state` are written as snapshots only, so their heads stand
// alone. It configures node creation, never replay: stored deltas written
// under another policy or by another replica replay with default limits
const revisionConfig = (entity) =>
  entity.retention === 'state' ? { maxDepth: 0 } : undefined;

module.exports = {
  RETENTION_POLICIES,
  isRetentionBounds,
  retentionPlan,
  revisionConfig,
};
