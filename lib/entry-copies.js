'use strict';

const { codedError, copyJson, isDigest } = require('./format.js');
const { isNatural, isPlainObject, isRecordId } = require('./format.js');
const { isSortedList, partitionPoint } = require('./format.js');
const entries = require('./entries.js');
const { BLOCK_ENTRIES, ENTRY_HEAD, skipOf } = entries;
const { blockOf, blockName, entryGenesis } = entries;
const { corruptedLog, isStoredEntry, isEntryView, isListFile } = entries;
const { isEmptyHead } = entries;
const { isEntryProofLink, entryProofLink, pathOptions } = entries;
const { entryProblem, verifyEntries, missingEntry } = entries;
const { headView, entryView, entryList, kindError } = entries;
const { ledgerKept, listGrant, replayEntries } = entries;
const { pageRange, pageWindow, pageBudget, checkSeq } = entries;
const { nextPosition, sealEntry, openEntry } = entries;
const { createSalt, checkContentSize, verifyPath } = entries;
const { readJsonState, writeJsonState } = require('./fsi-common.js');
const { operationBucket, OperationIndex } = require('./entry-index.js');
const { runAll } = require('./format.js');

const COPY_HEAD_FIELDS = [
  'entity',
  'scope',
  'copy',
  'seq',
  'hash',
  'period',
  'bitmaps',
  'indexed',
  'salt',
];
const COPY_BLOCK_FIELDS = ['entity', 'scope', 'block', 'entries'];
// The copy's own salt for its operation index on this storage
const INDEX_SALT = /^[0-9a-f]{32}$/;
const BITMAP_FIELDS = ['entity', 'scope', 'bitmap', 'mask'];
// A bitmap marks which of 4,096 blocks (65,536 positions) hold entries, so
// a scan or a drop skips a hole of any size in a few reads
const BITMAP_BLOCKS = 4096;
const BITMAP_DIGITS = BITMAP_BLOCKS / 4;
const BITMAP = /^[0-9a-f]{1024}$/;
// A page of up to 1,024 entries with the skip paths that link it
const MAX_STORE = 2048;

const bitmapOf = (block) => Math.floor(block / BITMAP_BLOCKS);

const bitmapName = (bitmap) => `bitmap-${bitmap}.json`;

const readMask = (text) => {
  const mask = new Uint8Array(BITMAP_DIGITS);
  for (let i = 0; i < BITMAP_DIGITS; i++) mask[i] = parseInt(text[i], 16);
  return mask;
};

const maskText = (mask) => {
  let text = '';
  for (let i = 0; i < BITMAP_DIGITS; i++) text += mask[i].toString(16);
  return text;
};

const markBlock = (mask, index, isStored) => {
  const bit = 1 << (index & 3);
  const digit = index >> 2;
  mask[digit] = isStored ? mask[digit] | bit : mask[digit] & ~bit;
};

const isMarked = (mask, index) => (mask[index >> 2] & (1 << (index & 3))) !== 0;

// The highest marked index at or below `index`, -1 when none
const markedBelow = (mask, index) => {
  for (let i = index; i >= 0; i--) {
    if (isMarked(mask, i)) return i;
  }
  return -1;
};

const isEmptyMask = (mask) => mask.every((digit) => digit === 0);

const isCopyHead = (head, list) =>
  isListFile(head, COPY_HEAD_FIELDS, list) &&
  head.copy === true &&
  isNatural(head.seq) &&
  head.seq >= 1 &&
  isDigest(head.hash) &&
  isNatural(head.period) &&
  isSortedList(head.bitmaps, isNatural) &&
  isNatural(head.indexed) &&
  typeof head.salt === 'string' &&
  INDEX_SALT.test(head.salt);

// Any positions of the block, ascending
const isCopyBlock = (stored, list, block) => {
  if (!isListFile(stored, COPY_BLOCK_FIELDS, list)) return false;
  const items = stored.entries;
  const isSize = Array.isArray(items) && items.length > 0;
  if (stored.block !== block || !isSize || items.length > BLOCK_ENTRIES) {
    return false;
  }
  let previous = block * BLOCK_ENTRIES;
  for (let i = 0; i < items.length; i++) {
    const entry = items[i];
    if (!isStoredEntry(entry) && !isEntryProofLink(entry)) return false;
    if (entry.seq <= previous || blockOf(entry.seq) !== block) return false;
    previous = entry.seq;
  }
  return true;
};

const isBitmapFile = (stored, list, bitmap) =>
  isListFile(stored, BITMAP_FIELDS, list) &&
  stored.bitmap === bitmap &&
  typeof stored.mask === 'string' &&
  BITMAP.test(stored.mask);

const isTrustedHead = (head) =>
  isPlainObject(head) &&
  isNatural(head.seq) &&
  isDigest(head.hash) &&
  isNatural(head.period);

// Entries as `read` and `verify` of the owner return them and the head the
// caller trusts, copied before the caller can change them
const incomingPage = (page) => {
  if (!isPlainObject(page) || !isTrustedHead(page.head)) {
    throw new TypeError('Invalid log head');
  }
  const items = page.entries;
  if (!Array.isArray(items) || items.length > MAX_STORE) {
    throw new RangeError(`Store up to ${MAX_STORE} entries`);
  }
  if (!items.every(isEntryView)) throw new TypeError('Invalid log entry');
  const { seq, hash, period } = page.head;
  const copied = items.map((entry) => {
    if (entry.erased === undefined) return entryProofLink(entry);
    if (entry.erased) return entryView(entry, '', null, true);
    checkContentSize(entry.content);
    return entryView(entry, entry.salt, copyJson(entry.content), false);
  });
  return { entries: copied, head: { seq, hash, period } };
};

const copyRange = (range) => {
  if (!isPlainObject(range)) throw new TypeError('Invalid entry range');
  checkSeq(range.first);
  checkSeq(range.last);
  if (range.first > range.last) throw new RangeError('Invalid entry range');
  return { first: range.first, last: range.last };
};

// Every field the hash covers, so neither of two copies is taken unchecked
const isSameEntry = (stored, entry) =>
  stored.hash === entry.hash &&
  stored.digest === entry.digest &&
  stored.operation === entry.operation &&
  stored.period === entry.period &&
  stored.prev === entry.prev &&
  stored.skip === entry.skip;

// Maximal runs of positions from `first` to `last` without an entry
const absentRanges = (stored, first, last) => {
  const ranges = [];
  let next = first;
  for (let i = 0; i < stored.length; i++) {
    const { seq } = stored[i];
    if (seq > next) ranges.push({ first: next, last: seq - 1 });
    next = seq + 1;
  }
  if (next <= last) ranges.push({ first: next, last });
  return ranges;
};

// Contiguous runs of positions
const runsOf = (views) => {
  const runs = [];
  for (let i = 0; i < views.length; i++) {
    const run = runs.at(-1);
    const isNext = run && run.at(-1).seq === views[i].seq - 1;
    if (isNext) run.push(views[i]);
    else runs.push([views[i]]);
  }
  return runs;
};

const untrusted = (list, reason) => {
  const message = `Entry log ${list.entity} ${list.scope}: ${reason}`;
  return codedError('EUNTRUSTED', message);
};

const untrustedEntry = (list, seq, reason) =>
  untrusted(list, `entry ${seq}: ${reason}`);

// The owner's list no longer extends what the copy holds
const rewrittenLog = (list, reason) => {
  const message = `Entry log ${list.entity} ${list.scope} was rewritten`;
  return codedError('EREWRITTEN', `${message}: ${reason}`);
};

const staleHead = (list) => {
  const message = `Entry log ${list.entity} ${list.scope}: stale head`;
  return codedError('ECONFLICT', `${message}, the copy has a newer one`);
};

const notStored = (seq) =>
  codedError('ENOTFOUND', `Entry ${seq} is not stored in the copy`);

const checkHead = (list, stored, trusted, genesis) => {
  if (trusted.seq === 0) {
    const isStart = trusted.hash === genesis && trusted.period === 0;
    if (!isStart) throw untrusted(list, 'invalid empty head');
  }
  if (stored === null) return;
  if (trusted.seq < stored.seq) throw staleHead(list);
  const isSame =
    trusted.hash === stored.hash && trusted.period === stored.period;
  if (trusted.seq === stored.seq && !isSame) {
    throw rewrittenLog(list, 'another head at the stored position');
  }
  if (trusted.period < stored.period) {
    throw rewrittenLog(list, 'the head period goes back');
  }
};

// Check even duplicates. An allowed erasure wins over content, content
// over a link, and a link over an erasure from another sender.
const newestFirst = async (list, page, erasures, genesis) => {
  const found = new Map();
  const priority = (entry) => {
    if (entry.erased) return erasures ? 3 : 0;
    return entry.erased === false ? 2 : 1;
  };
  for (let i = 0; i < page.entries.length; i++) {
    const entry = page.entries[i];
    if (entry.seq > page.head.seq) {
      throw untrustedEntry(list, entry.seq, 'after the trusted head');
    }
    const problem = await entryProblem(entry, genesis);
    if (problem !== '') throw untrustedEntry(list, entry.seq, problem);
    const known = found.get(entry.seq);
    if (known !== undefined && !isSameEntry(known, entry)) {
      throw untrustedEntry(list, entry.seq, 'given twice, differently');
    }
    if (!known || priority(entry) > priority(known)) {
      found.set(entry.seq, entry);
    }
  }
  return [...found.values()].sort((a, b) => b.seq - a.seq);
};

// A position named by a linked entry: its hash and the newest period an
// entry there may have
const expectLink = (list, expected, seq, hash, period) => {
  if (seq < 1) return;
  const known = expected.get(seq);
  if (known === undefined) return void expected.set(seq, { hash, period });
  if (known.hash !== hash) throw rewrittenLog(list, `links to ${seq} differ`);
  known.period = Math.min(known.period, period);
};

// The positions up to `top` whose skip link names `seq`: `seq` plus a
// part of the skew binary form that ends there, a few per position
const skipSources = (seq, top) => {
  const sources = [];
  for (let part = 1; seq + part <= top; part = part * 2 + 1) {
    if (skipOf(seq + part) === seq) sources.push(seq + part);
  }
  return sources;
};

// A head that moved on must name the stored head through the given entries:
// a page down to it or a skip path from the new head
const checkJoin = (list, expected, head) => {
  const link = expected.get(head.seq);
  if (link === undefined) {
    throw untrusted(list, 'the new head is not linked to the stored head');
  }
  if (link.hash !== head.hash) {
    throw rewrittenLog(list, `entry ${head.seq} is not the stored head`);
  }
};

// The copy a device keeps of a list another storage owns: the entries it
// was given, with holes, under the newest head it was given. Every stored
// entry is linked to that head, so a copy holds one history. The head and
// the bitmaps are written before the blocks they cover, so a crash leaves
// at most a hole. The operation index counts the operations it was given
// in `indexed`, which only grows. Callers hold the record lock
class CopyFiles {
  #files = null;
  #keys = null;
  #added = null;

  // `added` is told of each content before it is written
  constructor(files, keys, added = () => {}) {
    this.#files = files;
    this.#keys = keys;
    this.#added = added;
  }

  #indexOf(list, salt) {
    return new OperationIndex(this.#files, list, salt);
  }

  async #head(list) {
    const files = this.#files;
    const head = await readJsonState(files, list.folder, ENTRY_HEAD);
    if (head === undefined || isEmptyHead(head, list)) return null;
    if (head?.copy !== true) throw kindError(list, 'not a copy');
    if (!isCopyHead(head, list)) throw corruptedLog(list, 'head');
    return head;
  }

  // Stored entries of a block by position, none when it has no file
  async #block(list, block, blocks) {
    const known = blocks.get(block);
    if (known) return known;
    const name = blockName(block);
    const stored = await readJsonState(this.#files, list.folder, name);
    const found = new Map();
    if (stored !== undefined) {
      if (!isCopyBlock(stored, list, block)) {
        throw corruptedLog(list, `block ${block}`);
      }
      const items = stored.entries;
      for (let i = 0; i < items.length; i++) found.set(items[i].seq, items[i]);
    }
    blocks.set(block, found);
    return found;
  }

  async #entryAt(list, seq, blocks) {
    const found = await this.#block(list, blockOf(seq), blocks);
    return found.get(seq) ?? null;
  }

  // A stored entry far from a page: its block is read only when marked as
  // holding entries, which it is before it is written
  async #markedAt(list, head, seq, blocks, masks) {
    const block = blockOf(seq);
    const bitmap = bitmapOf(block);
    if (head === null || !head.bitmaps.includes(bitmap)) return null;
    const mask = await this.#mask(list, bitmap, masks);
    const index = block - bitmap * BITMAP_BLOCKS;
    if (mask === null || !isMarked(mask, index)) return null;
    return this.#entryAt(list, seq, blocks);
  }

  async #mask(list, bitmap, masks) {
    if (masks.has(bitmap)) return masks.get(bitmap);
    const name = bitmapName(bitmap);
    const stored = await readJsonState(this.#files, list.folder, name);
    let mask = null;
    if (stored !== undefined) {
      if (!isBitmapFile(stored, list, bitmap)) {
        throw corruptedLog(list, `bitmap ${bitmap}`);
      }
      mask = readMask(stored.mask);
    }
    masks.set(bitmap, mask);
    return mask;
  }

  // The newest block at or below `block` marked as holding entries, -1
  // when none. A mark may outlive its block after a crash, never the
  // reverse
  async #storedBelow(list, head, block, masks) {
    const listed = head.bitmaps;
    const first = bitmapOf(block);
    const at = partitionPoint(listed, (bitmap) => bitmap <= first) - 1;
    for (let i = at; i >= 0; i--) {
      const bitmap = listed[i];
      const offset = bitmap * BITMAP_BLOCKS;
      const top = bitmap === first ? block - offset : BITMAP_BLOCKS - 1;
      const mask = await this.#mask(list, bitmap, masks);
      const index = mask === null ? -1 : markedBelow(mask, top);
      if (index >= 0) return offset + index;
    }
    return -1;
  }

  // A new entry must be named by the trusted head, by `prev` or `skip` of
  // a newer given entry that is named itself, or by `prev` of the stored
  // entry after it. Entries are taken newest first, since links only point
  // back. Stored entries next to it must agree, or the history was
  // rewritten; nothing is written then
  async #check(list, sorted, trusted, head, blocks) {
    const expected = new Map();
    const masks = new Map();
    const positions = new Set(sorted.map((entry) => entry.seq));
    expectLink(list, expected, trusted.seq, trusted.hash, trusted.period);
    let isJoined = head === null || head.seq === trusted.seq;
    for (let i = 0; i < sorted.length; i++) {
      const entry = sorted[i];
      const { seq } = entry;
      if (!isJoined && seq <= head.seq) {
        checkJoin(list, expected, head);
        isJoined = true;
      }
      const stored = await this.#entryAt(list, seq, blocks);
      if (!positions.has(seq + 1)) {
        const after = await this.#entryAt(list, seq + 1, blocks);
        if (after) expectLink(list, expected, seq, after.prev, after.period);
      }
      // Stored entries whose skip names this position name it too
      for (const source of skipSources(seq, trusted.seq)) {
        if (positions.has(source)) continue;
        const above = await this.#markedAt(list, head, source, blocks, masks);
        if (above) expectLink(list, expected, seq, above.skip, above.period);
      }
      const link = expected.get(seq);
      const isKept = stored !== null && isSameEntry(stored, entry);
      if (link === undefined && !isKept) {
        throw untrustedEntry(list, seq, 'not linked to the head or the copy');
      }
      if (link !== undefined && link.hash !== entry.hash) {
        if (isKept) throw rewrittenLog(list, `links to ${seq} differ`);
        throw untrustedEntry(list, seq, 'not the entry its link names');
      }
      // Anyone can make an entry for a position: another one than the stored
      // is a rewrite only when the head or a linked entry names it
      if (stored !== null && !isKept) {
        throw rewrittenLog(list, `entry ${seq} differs from the stored one`);
      }
      if (link !== undefined && entry.period > link.period) {
        throw untrustedEntry(list, seq, 'period goes back');
      }
      if (seq === trusted.seq && entry.period !== trusted.period) {
        throw untrustedEntry(list, seq, 'period differs from the head');
      }
      expectLink(list, expected, seq - 1, entry.prev, entry.period);
      const position = skipOf(seq);
      expectLink(list, expected, position, entry.skip, entry.period);
      if (position > 0 && !positions.has(position)) {
        const skipped = await this.#markedAt(
          list,
          head,
          position,
          blocks,
          masks,
        );
        if (skipped !== null && skipped.hash !== entry.skip) {
          throw rewrittenLog(list, `entry ${seq} skips to another entry`);
        }
        if (skipped !== null && skipped.period > entry.period) {
          throw untrustedEntry(list, seq, 'period goes back');
        }
      }
      if (seq === 1 || positions.has(seq - 1)) continue;
      const before = await this.#entryAt(list, seq - 1, blocks);
      if (before !== null && before.hash !== entry.prev) {
        throw rewrittenLog(list, `entry ${seq} does not follow the copy`);
      }
      if (before !== null && before.period > entry.period) {
        throw untrustedEntry(list, seq, 'period goes back');
      }
    }
    if (!isJoined) checkJoin(list, expected, head);
  }

  async #bodyOf(list, entry) {
    if (entry.erased) return null;
    this.#added(entry.content);
    const plain = { salt: entry.salt, content: entry.content };
    if (!list.encrypt) return plain;
    return sealEntry(this.#keys, list, entry.seq, plain);
  }

  // A stored link has no body. Content fills it, an erasure replaces
  // either, and nothing replaces an erasure.
  async #merge(list, sorted, blocks, erasures) {
    const changed = new Set();
    const created = new Set();
    const operations = [];
    let added = 0;
    let erased = 0;
    for (let i = 0; i < sorted.length; i++) {
      const entry = sorted[i];
      if (entry.erased && !erasures) continue;
      const block = blockOf(entry.seq);
      const found = await this.#block(list, block, blocks);
      const stored = found.get(entry.seq);
      const isLink = entry.erased === undefined;
      if (stored && isLink) continue;
      if (stored?.body === null) continue;
      if (stored?.body && !entry.erased) continue;
      const value = entryProofLink(entry);
      if (!isLink) {
        value.body = await this.#bodyOf(list, entry);
        if (stored?.body) erased++;
        else added++;
      }
      if (found.size === 0) created.add(block);
      if (!stored) operations.push(entry);
      found.set(entry.seq, value);
      changed.add(block);
    }
    return { changed, created, operations, added, erased };
  }

  // Marks new blocks in their bitmaps; a new bitmap joins the head's list
  async #mark(list, head, created, masks) {
    const bitmaps = head === null ? [] : head.bitmaps.slice();
    const marked = new Set();
    for (const block of created) {
      const bitmap = bitmapOf(block);
      let mask = await this.#mask(list, bitmap, masks);
      if (mask === null) {
        mask = new Uint8Array(BITMAP_DIGITS);
        masks.set(bitmap, mask);
        const at = partitionPoint(bitmaps, (known) => known < bitmap);
        if (bitmaps[at] !== bitmap) bitmaps.splice(at, 0, bitmap);
      }
      markBlock(mask, block - bitmap * BITMAP_BLOCKS, true);
      marked.add(bitmap);
    }
    return { bitmaps, marked };
  }

  async #writeBlock(list, block, found) {
    const { entity, scope } = list;
    const stored = [...found.values()].sort((a, b) => a.seq - b.seq);
    const value = { entity, scope, block, entries: stored };
    await writeJsonState(this.#files, list.folder, blockName(block), value);
  }

  async #writeMask(list, bitmap, mask) {
    const { entity, scope } = list;
    const value = { entity, scope, bitmap, mask: maskText(mask) };
    await writeJsonState(this.#files, list.folder, bitmapName(bitmap), value);
  }

  // Stored entries, ascending, opened and checked by their links; each run
  // also by the stored entry after it or the head
  async #views(list, head, stored, blocks) {
    const views = [];
    for (let i = 0; i < stored.length; i++) {
      views.push(await openEntry(this.#keys, list, stored[i]));
    }
    const { entity, scope, node } = list;
    const runs = runsOf(views);
    for (let i = 0; i < runs.length; i++) {
      const top = runs[i].at(-1).seq;
      const above = top < head.seq ? top + 1 : 0;
      const after = above ? await this.#entryAt(list, above, blocks) : null;
      const hash = above ? after?.prev : head.hash;
      const check = { hash, entity, scope, node };
      const result = await verifyEntries(runs[i], check);
      if (!result.valid) {
        throw corruptedLog(list, `entry ${result.seq}: ${result.reason}`);
      }
    }
    return views;
  }

  // A missing or damaged bucket of the operation index, read again from
  // every stored block
  async #rebuild(list, head, bucket, buckets) {
    const found = new Map();
    const masks = new Map();
    const top = blockOf(head.seq);
    let block = await this.#storedBelow(list, head, top, masks);
    while (block >= 0) {
      const stored = await this.#block(list, block, new Map());
      for (const entry of stored.values()) {
        const at = operationBucket(head.salt, entry.operation, buckets);
        if (at !== bucket) continue;
        found.set(entry.operation, entry.seq);
      }
      block = await this.#storedBelow(list, head, block - 1, masks);
    }
    return found;
  }

  // Everything is checked before the first write; then the operation
  // index, which only names positions, the head, the bitmaps and the
  // blocks are written in turn
  async store(list, page, erasures) {
    const head = await this.#head(list);
    if (head === null) await this.#clear(list);
    const trusted = page.head;
    const genesis = await entryGenesis(list);
    checkHead(list, head, trusted, genesis);
    const sorted = await newestFirst(list, page, erasures, genesis);
    const blocks = new Map();
    await this.#check(list, sorted, trusted, head, blocks);
    const merged = await this.#merge(list, sorted, blocks, erasures);
    const { changed, created, operations, added, erased } = merged;
    const masks = new Map();
    const { bitmaps, marked } = await this.#mark(list, head, created, masks);
    const isMoved = trusted.seq > (head?.seq ?? 0);
    const isListed = bitmaps.length !== (head?.bitmaps.length ?? 0);
    const view = headView(trusted, '');
    const result = { head: view, added, erased };
    if (!isMoved && changed.size === 0) return result;
    const files = this.#files;
    const salt = head?.salt ?? createSalt();
    const index = this.#indexOf(list, salt);
    const count = head?.indexed ?? 0;
    const rebuild = (bucket, buckets) =>
      this.#rebuild(list, head, bucket, buckets);
    // A drop leaves the index alone: an entry given again at a position
    // the index names already is not counted again
    const loaded = new Map();
    const fresh = [];
    for (const entry of operations) {
      const { operation } = entry;
      const seq = await index.lookup(count, operation, rebuild, loaded);
      if (seq !== entry.seq) fresh.push(entry);
    }
    const indexed = count + fresh.length;
    const writes = await index.plan(
      count,
      indexed,
      fresh,
      rebuild,
      null,
      loaded,
    );
    const { entity, scope } = list;
    const { seq, hash, period } = trusted;
    const next = {
      entity,
      scope,
      copy: true,
      seq,
      hash,
      period,
      bitmaps,
      indexed,
      salt,
    };
    // Each step lands before the next; the files of one step go together
    await files.protect(async () => {
      await index.write(writes);
      if (isMoved || isListed || indexed !== count) {
        await writeJsonState(files, list.folder, ENTRY_HEAD, next);
      }
      const marks = [];
      for (const bitmap of marked) {
        marks.push(() => this.#writeMask(list, bitmap, masks.get(bitmap)));
      }
      await runAll(marks);
      const stored = [];
      for (const block of changed) {
        stored.push(() => this.#writeBlock(list, block, blocks.get(block)));
      }
      await runAll(stored);
    });
    return result;
  }

  async head(list) {
    const head = await this.#head(list);
    const genesis = head ? '' : await entryGenesis(list);
    return headView(head, genesis);
  }

  // The stored entries of the window `EntryLog.read` would return,
  // ascending, and the ranges of it the copy lacks. The window ends where
  // the budget of the page is spent
  async read(list, range) {
    const head = await this.#head(list);
    const genesis = await entryGenesis(list);
    const view = headView(head, genesis);
    let { from, to } = pageWindow(range, view.seq);
    if (from > to) return { entries: [], missing: [], next: null, head: view };
    const blocks = new Map();
    const takes = pageBudget();
    const isForward = range.after !== undefined;
    const stored = [];
    const first = blockOf(from);
    const count = blockOf(to) - first + 1;
    let isFull = false;
    for (let i = 0; i < count && !isFull; i++) {
      const block = isForward ? first + i : first + count - 1 - i;
      const found = [...(await this.#block(list, block, blocks)).values()];
      if (!isForward) found.reverse();
      for (const entry of found) {
        const isInside = entry.seq >= from && entry.seq <= to;
        if (!isInside || entry.body === undefined) continue;
        isFull = !takes(entry);
        if (!isFull) stored.push(entry);
        else if (isForward) to = entry.seq - 1;
        else from = entry.seq + 1;
        if (isFull) break;
      }
    }
    if (!isForward) stored.reverse();
    const views = await this.#views(list, head, stored, blocks);
    const missing = absentRanges(stored, from, to);
    const next = nextPosition(isForward, from, to, view.seq);
    return { entries: views, missing, next, head: view };
  }

  // Up to `limit` stored entries before a position, newest first, across
  // holes, fewer when the budget of the page is spent. `next` is the last of
  // them while an older one is stored, else null
  async scan(list, range) {
    const head = await this.#head(list);
    if (head === null) {
      const genesis = await entryGenesis(list);
      return { entries: [], next: null, head: headView(null, genesis) };
    }
    const { before, limit } = range;
    const top = Math.min(head.seq, (before ?? head.seq + 1) - 1);
    const masks = new Map();
    const blocks = new Map();
    const found = [];
    const takes = pageBudget();
    let isMore = false;
    const start = top >= 1 ? blockOf(top) : -1;
    let block = await this.#storedBelow(list, head, start, masks);
    while (block >= 0) {
      const stored = [...(await this.#block(list, block, blocks)).values()];
      for (let i = stored.length - 1; i >= 0; i--) {
        const entry = stored[i];
        if (entry.seq > top || entry.body === undefined) continue;
        isMore = found.length === limit || !takes(entry);
        if (isMore) break;
        found.push(entry);
      }
      if (isMore) break;
      block = await this.#storedBelow(list, head, block - 1, masks);
    }
    const next = isMore ? found.at(-1).seq : null;
    const views = await this.#views(list, head, found.reverse(), blocks);
    return { entries: views.reverse(), next, head: headView(head, '') };
  }

  async find(list, operation) {
    const head = await this.#head(list);
    if (head === null) return null;
    const rebuild = (bucket, buckets) =>
      this.#rebuild(list, head, bucket, buckets);
    const index = this.#indexOf(list, head.salt);
    const seq = await index.lookup(head.indexed, operation, rebuild);
    if (seq === 0 || seq > head.seq) return null;
    const entry = await this.#entryAt(list, seq, new Map());
    if (entry?.body === undefined || entry.operation !== operation) return null;
    const view = await openEntry(this.#keys, list, entry);
    const { entity, scope, node } = list;
    const result = await verifyEntries([view], { entity, scope, node });
    if (!result.valid) throw corruptedLog(list, `entry ${seq}`);
    return view;
  }

  async erase(list, seq) {
    const head = await this.#head(list);
    if (head === null || seq > head.seq) throw missingEntry(seq);
    const block = blockOf(seq);
    const found = await this.#block(list, block, new Map());
    const entry = found.get(seq);
    if (entry === undefined) throw notStored(seq);
    if (entry.body === null) return false;
    entry.body = null;
    await this.#files.protect(() => this.#writeBlock(list, block, found));
    return true;
  }

  // Stored entries of a range go and leave a hole; the head stays. Blocks
  // go before their marks, so a mark may outlive a block, never the reverse
  async drop(list, range) {
    const head = await this.#head(list);
    const last = Math.min(range.last, head?.seq ?? 0);
    if (head === null || range.first > last) return 0;
    const masks = new Map();
    const blocks = new Map();
    const changed = [];
    const emptied = [];
    let removed = 0;
    const lowest = blockOf(range.first);
    let block = await this.#storedBelow(list, head, blockOf(last), masks);
    while (block >= lowest) {
      const found = await this.#block(list, block, blocks);
      const count = found.size;
      for (const entry of found.values()) {
        if (entry.seq < range.first || entry.seq > last) continue;
        found.delete(entry.seq);
        if (entry.body !== undefined) removed++;
      }
      if (found.size === 0) emptied.push(block);
      else if (found.size < count) changed.push(block);
      block = await this.#storedBelow(list, head, block - 1, masks);
    }
    const cleared = new Set();
    for (const empty of emptied) {
      const bitmap = bitmapOf(empty);
      markBlock(masks.get(bitmap), empty - bitmap * BITMAP_BLOCKS, false);
      cleared.add(bitmap);
    }
    if (changed.length === 0 && cleared.size === 0) return 0;
    const files = this.#files;
    const bitmaps = head.bitmaps.slice();
    await files.protect(async () => {
      const gone = [];
      for (const item of changed) {
        gone.push(() => this.#writeBlock(list, item, blocks.get(item)));
      }
      for (const empty of emptied) {
        gone.push(() => files.remove(list.folder, blockName(empty)));
      }
      await runAll(gone);
      const marks = [];
      for (const bitmap of cleared) {
        const mask = masks.get(bitmap);
        if (!isEmptyMask(mask)) {
          marks.push(() => this.#writeMask(list, bitmap, mask));
          continue;
        }
        marks.push(() => files.remove(list.folder, bitmapName(bitmap)));
        bitmaps.splice(bitmaps.indexOf(bitmap), 1);
      }
      await runAll(marks);
      if (bitmaps.length !== head.bitmaps.length) {
        const next = { ...head, bitmaps };
        await writeJsonState(files, list.folder, ENTRY_HEAD, next);
      }
    });
    return removed;
  }

  // Files a removed copy left behind: a new copy starts in an empty folder.
  // A later durable write in the folder makes these removals last
  async #clear(list) {
    const files = this.#files;
    const names = await files.list(list.folder);
    if (names.length === 0) return 0;
    await files.protect(async () => {
      for (let i = 0; i < names.length; i++) {
        await files.remove(list.folder, names[i], { durable: false });
      }
    });
    return names.length;
  }

  // The head goes first and durably: after a crash the copy reads as
  // empty, and the next store or remove clears what is left
  async remove(list) {
    const head = await this.#head(list);
    if (head !== null) {
      const files = this.#files;
      await files.protect(() => files.remove(list.folder, ENTRY_HEAD));
    }
    const count = await this.#clear(list);
    return head !== null || count > 0;
  }

  // The skip path, as in an own list; every entry on it must be stored
  async verify(list, options) {
    const head = await this.#head(list);
    const blocks = new Map();
    const viewAt = async (seq) => {
      const entry = await this.#entryAt(list, seq, blocks);
      if (entry === null) throw notStored(seq);
      if (options.links) return entryProofLink(entry);
      if (entry.body === undefined) throw notStored(seq);
      return openEntry(this.#keys, list, entry);
    };
    return verifyPath(list, head, options, viewAt);
  }

  // Files of the copy's folder: head, blocks, bitmaps and the buckets of
  // its operation index, about one per 128 operations
  async size(list) {
    await this.#head(list);
    const found = await this.#files.measure(list.folder);
    let count = 0;
    let bytes = 0;
    for (let i = 0; i < found.length; i++) {
      if (found[i].kind !== 'file') continue;
      count++;
      bytes += found[i].size;
    }
    return { files: count, bytes };
  }
}

// A copy of one log entity in one scope that another storage owns. A
// grant given as `access` selects it by entity and scope: storing needs
// `write`, erasing, dropping and removing `delete`, everything else `read`
class EntryCopy {
  #run = null;
  #copies = null;
  #list = null;

  constructor(run, copies, entity, scope, node) {
    this.#run = run;
    this.#copies = copies;
    this.#list = entryList(entity, scope, node);
  }

  get entity() {
    return this.#list.entity;
  }

  get scope() {
    return this.#list.scope;
  }

  #read(options, operation) {
    const { signal } = listGrant('read', this.#list, options);
    const isProtected = this.#list.encrypt !== '';
    return this.#run.read(signal, operation, isProtected);
  }

  // The grant is asked again in the record lock, before the write
  #write(right, options, operation) {
    const { signal, check } = listGrant(right, this.#list, options);
    const write = () => {
      check();
      return operation();
    };
    return this.#run.write(signal, write);
  }

  // A page of the list's own node erases what it shows erased, so an
  // erasure reaches every copy that comes back; `erased` is outside the
  // hash, so only the caller can say whose page it is: `erasures: true`
  // for one of the node. A ledger copy keeps every content.
  async store(page, options = {}) {
    const checked = incomingPage(page);
    const { erasures = false } = options;
    if (typeof erasures !== 'boolean') throw new TypeError('Invalid erasures');
    const list = this.#list;
    const isErasing = erasures && !list.isLedger;
    const store = () => this.#copies.store(list, checked, isErasing);
    return this.#write('write', options, store);
  }

  async replay(validate, options = {}) {
    return replayEntries(this, validate, options);
  }

  async head(options = {}) {
    const list = this.#list;
    const copies = this.#copies;
    return this.#read(options, () => copies.head(list));
  }

  async read(options = {}) {
    const range = pageRange(options);
    const list = this.#list;
    const copies = this.#copies;
    return this.#read(options, () => copies.read(list, range));
  }

  async scan(options = {}) {
    if (options.after !== undefined) {
      throw new TypeError('Scan goes back from a position');
    }
    const range = pageRange({ before: options.before, limit: options.limit });
    const list = this.#list;
    const copies = this.#copies;
    return this.#read(options, () => copies.scan(list, range));
  }

  async find(operation, options = {}) {
    if (!isRecordId(operation)) throw new TypeError('Invalid entry operation');
    const list = this.#list;
    const copies = this.#copies;
    return this.#read(options, () => copies.find(list, operation));
  }

  async erase(seq, options = {}) {
    checkSeq(seq);
    const list = this.#list;
    if (list.isLedger) throw ledgerKept();
    const copies = this.#copies;
    return this.#write('delete', options, () => copies.erase(list, seq));
  }

  async drop(range, options = {}) {
    const checked = copyRange(range);
    const list = this.#list;
    if (list.isLedger) throw ledgerKept();
    const copies = this.#copies;
    return this.#write('delete', options, () => copies.drop(list, checked));
  }

  async verify(options = {}) {
    const settings = pathOptions(options);
    const list = this.#list;
    const copies = this.#copies;
    return this.#read(options, () => copies.verify(list, settings));
  }

  async size(options = {}) {
    const list = this.#list;
    const copies = this.#copies;
    return this.#read(options, () => copies.size(list));
  }

  async remove(options = {}) {
    const list = this.#list;
    const copies = this.#copies;
    return this.#write('delete', options, () => copies.remove(list));
  }
}

module.exports = { CopyFiles, EntryCopy };
