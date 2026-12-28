'use strict';

const { createHash } = require('node:crypto');
const { open, createMemoryFiles } = require('../..');
const { canonical } = require('../../lib/format.js');

const BATCH = 1024;

// A storage in memory that closes after the test
const openMemory = async (t, options) => {
  const storage = await open({ files: createMemoryFiles(), ...options });
  t.after(() => storage.close());
  return storage;
};

// Appends `count` entries `op-<i>` from `from`, in batches
const fill = async (log, from, count, text = 'message') => {
  let head = null;
  for (let at = from; at < from + count; at += BATCH) {
    const size = Math.min(BATCH, from + count - at);
    const items = Array.from({ length: size }, (_, i) => ({
      operation: `op-${at + i}`,
      content: { text: `${text} ${at + i}` },
    }));
    head = (await log.append(items)).head;
  }
  return head;
};

// The folder of a list, as `lib/entries.js` names it
const listFolder = async (files, entity, scope, node = '') => {
  const parts = canonical([entity, scope, node]);
  const text = `gs:entry:list:1\n${parts}`;
  const slot = createHash('sha256').update(text).digest('hex');
  return `entries/${slot.slice(0, 2)}/${slot}`;
};

// Operations, contents and erasure of every entry, in order
const contents = async (log) => {
  const found = [];
  let after = 0;
  for (;;) {
    const page = await log.read({ after, limit: BATCH });
    if (page.entries.length === 0) return found;
    for (const entry of page.entries) {
      found.push([entry.seq, entry.operation, entry.content, entry.erased]);
    }
    after = page.entries.at(-1).seq;
  }
};

// Counts reads, writes, removals and listings of the wrapped files
const counted = (files) => {
  const counts = { read: 0, write: 0, remove: 0, list: 0 };
  const wrapped = { ...files };
  for (const method of Object.keys(counts)) {
    wrapped[method] = (...args) => {
      counts[method]++;
      return files[method](...args);
    };
  }
  const take = () => {
    const taken = { ...counts };
    for (const method of Object.keys(counts)) counts[method] = 0;
    return taken;
  };
  return { files: wrapped, take };
};

module.exports = { BATCH, openMemory, fill, listFolder, contents, counted };
