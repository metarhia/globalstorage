'use strict';

const { hasExactKeys, isNatural, isRecordId } = require('./format.js');
const { runAll } = require('./format.js');
const { readJsonOrNull, writeJsonState } = require('./fsi-common.js');
const { createHash } = require('./sha256-node.js');

// About 128 operations per bucket file on average, up to about 256 in a
// bucket the current round of splits has not reached yet
const BUCKET_LOAD = 128;
const OPERATION_INDEX_DOMAIN = 'gs:entry:operation:3';
const OPERATION_INDEX_FIELDS = [
  'entity',
  'scope',
  'bucket',
  'operations',
  'seqs',
];

// Buckets for a list with `count` operations
const bucketCount = (count) => Math.max(1, Math.ceil(count / BUCKET_LOAD));

const highestPower = (value) => {
  let power = 1;
  while (power * 2 <= value) power *= 2;
  return power;
};

// Linear hashing over 52 bits of the operation's digest: buckets before
// the split point use one more bit. The salt is the list's own random one
// on this storage, so ids chosen elsewhere cannot fill one bucket
const operationBucket = (salt, operation, buckets) => {
  const text = `${OPERATION_INDEX_DOMAIN}\n${salt}\n${operation}`;
  const hex = createHash('sha256').update(text).digest('hex');
  const hash = parseInt(hex.slice(0, 13), 16);
  const level = highestPower(buckets);
  const low = hash % level;
  return low < buckets - level ? hash % (level * 2) : low;
};

// The bucket among the first `buckets` that a newer one splits from
const ancestorOf = (bucket, buckets) => {
  let source = bucket;
  while (source >= buckets) source -= highestPower(source);
  return source;
};

const indexName = (bucket) => `operations-${bucket}.json`;

// Waits for every write before it fails: a write left running could land
// after a later one under the next holder of the lock
const isIndexFile = (stored, list, bucket) => {
  if (!hasExactKeys(stored, OPERATION_INDEX_FIELDS)) return false;
  const { operations, seqs } = stored;
  const isFile =
    stored.entity === list.entity &&
    stored.scope === list.scope &&
    stored.bucket === bucket &&
    Array.isArray(operations) &&
    Array.isArray(seqs) &&
    operations.length === seqs.length;
  if (!isFile) return false;
  for (let i = 0; i < seqs.length; i++) {
    if (!isRecordId(operations[i])) return false;
    if (!isNatural(seqs[i]) || seqs[i] < 1) return false;
  }
  return true;
};

// The operation index of a list under its salt: bucket files of operation
// ids with the positions of their entries, addressed by linear hashing
// over the count of operations, so it keeps no state of its own. A bucket
// only names a position: the entry there proves the operation. Every
// bucket of a non-empty index is written when it appears, so a missing or
// damaged one is rebuilt from the list by the caller's `rebuild(bucket,
// buckets)`. A split writes the new bucket before the count that uses it
// is committed; operations left in the old bucket are ignored and go when
// it is next written
class OperationIndex {
  #files = null;
  #list = null;
  #salt = '';

  constructor(files, list, salt) {
    this.#files = files;
    this.#list = list;
    this.#salt = salt;
  }

  // `loaded` keeps the buckets one call has read under one count
  async #bucket(bucket, buckets, rebuild, loaded = null) {
    const known = loaded?.get(bucket);
    if (known !== undefined) return known;
    const found = await this.#read(bucket, buckets, rebuild);
    loaded?.set(bucket, found);
    return found;
  }

  async #read(bucket, buckets, rebuild) {
    const list = this.#list;
    const name = indexName(bucket);
    const stored = await readJsonOrNull(this.#files, list.folder, name);
    if (!isIndexFile(stored, list, bucket)) return rebuild(bucket, buckets);
    const found = new Map();
    const { operations, seqs } = stored;
    for (let i = 0; i < seqs.length; i++) found.set(operations[i], seqs[i]);
    return found;
  }

  // The position the index names for an operation, 0 when none. Lookups
  // and the plan of one call may share `loaded`, buckets by number
  async lookup(count, operation, rebuild, loaded = null) {
    if (count === 0) return 0;
    const buckets = bucketCount(count);
    const bucket = operationBucket(this.#salt, operation, buckets);
    const found = await this.#bucket(bucket, buckets, rebuild, loaded);
    return found.get(operation) ?? 0;
  }

  // Buckets to write when `count` operations become `next` with `added`
  // ones (`{ operation, seq }`): the buckets they go to, every new bucket
  // and the `repairs`, rebuilt buckets by number. Buckets in `loaded`
  // were read under `count` and are not changed
  async plan(count, next, added, rebuild, repairs, loaded = null) {
    const salt = this.#salt;
    const before = count === 0 ? 0 : bucketCount(count);
    const after = next === 0 ? 0 : bucketCount(next);
    const known = new Map(loaded ?? []);
    for (const bucket of repairs?.keys() ?? []) {
      known.set(bucket, repairs.get(bucket));
    }
    const load = (bucket) => this.#bucket(bucket, before, rebuild, known);
    const writes = new Map();
    // An old bucket keeps what it holds under the committed count, so a
    // crash before the commit loses nothing
    const keep = async (bucket) => {
      const found = await load(bucket);
      const kept = new Map();
      for (const operation of found.keys()) {
        if (operationBucket(salt, operation, before) !== bucket) continue;
        kept.set(operation, found.get(operation));
      }
      writes.set(bucket, kept);
    };
    for (const bucket of repairs?.keys() ?? []) await keep(bucket);
    for (let bucket = before; bucket < after; bucket++) {
      const moved = new Map();
      if (before > 0) {
        const found = await load(ancestorOf(bucket, before));
        for (const operation of found.keys()) {
          if (operationBucket(salt, operation, after) !== bucket) continue;
          moved.set(operation, found.get(operation));
        }
      }
      writes.set(bucket, moved);
    }
    for (const { operation, seq } of added) {
      const bucket = operationBucket(salt, operation, after);
      if (!writes.has(bucket)) await keep(bucket);
      writes.get(bucket).set(operation, seq);
    }
    return writes;
  }

  // One write of a bucket file each, to start when the caller chooses
  tasks(writes) {
    const list = this.#list;
    const { entity, scope } = list;
    const files = this.#files;
    const tasks = [];
    for (const bucket of writes.keys()) {
      const found = writes.get(bucket);
      const operations = [...found.keys()];
      const seqs = [...found.values()];
      const value = { entity, scope, bucket, operations, seqs };
      const name = indexName(bucket);
      tasks.push(() => writeJsonState(files, list.folder, name, value));
    }
    return tasks;
  }

  // Buckets are written together; none is read before the commit that
  // follows, so any of them may land without the others
  async write(writes) {
    const tasks = this.tasks(writes);
    await runAll(tasks);
  }
}

module.exports = { bucketCount, operationBucket, OperationIndex };
