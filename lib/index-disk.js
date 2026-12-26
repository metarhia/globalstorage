'use strict';

const { hasExactKeys, partitionPoint, remember } = require('metautil');
const { isIntegerInRange } = require('metautil');

const { codedError, digest, isNatural, runAll } = require('./format.js');
const { jsonStem } = require('./format.js');
const { compareText, FILE_CHANGES } = require('./format.js');
const { readJsonOrNull, readJsonState } = require('./fsi-common.js');
const { writeJsonState, TEMP_PREFIX } = require('./fsi-common.js');
const indexes = require('./indexes.js');
const { encodeKey, indexKeyFilter, keyBounds, inBounds } = indexes;
const { recordSlot } = require('./records.js');

const DISK_INDEX_FOLDER = 'indexes';
const DISK_INDEX_STATE = 'state.json';
// Sorted runs of an unfinished build; the shards of pages are hexadecimal
const DISK_INDEX_RUNS = 'indexes/runs';
// A new domain when the page layout or the rows change: an older index is
// rebuilt
const DISK_INDEX_DOMAIN = 'gs:index:disk:3';
// Memory holds at most the changed and the cached pages, whatever the
// number of records: about 64 rows a page
const PAGE_ENTRIES = 64;
// More levels than a tree of any size can need
const MAX_TREE_LEVELS = 64;
const PAGE_FOLDERS = 256;
// Page folders listed at once when an open looks for pages no state names
const PAGE_LISTS = 32;

const UNFLUSHED = { durable: false };
const WITH_TEMPORARY = { temporary: true };
const CACHED_PAGES = 256;
// Changed pages stay in memory until one of these limits is reached, the
// storage closes or a build saves its progress. A checkpoint writes every
// changed page once, so with keys spread over the tree it writes about one
// page per changed row, unless it waits: up to 1,024 pages (about 7 MB),
// 2,048 commits (catching up at open applies them again, about 0.2 ms
// each), half of the journal (a gap it no longer holds means a rebuild)
// or a minute
const DIRTY_PAGES = 1024;
const CHECKPOINT_GAP = 2048;
const CHECKPOINT_MS = 60000;
// A build sorts every row before it writes a page, each once: up to
// BUILD_ROWS rows in memory, more in sorted runs of files, merged
// BUILD_FAN_IN at a time and read RUN_CHUNK rows at once
const BUILD_ROWS = 32768;
const RUN_CHUNK = 2048;
const BUILD_FAN_IN = 16;
// Built pages are 7/8 full, so the first inserts into one do not split it
const BUILD_FILL = 56;
// A crash can leave pages of an unfinished checkpoint at ids from the saved
// `next` on. A session starts above them, so one id never names two
// contents, even when a power cut keeps some of them and loses others
const PAGE_ID_RESERVE = 2 ** 24;
const SCAN_BATCH = 200;
// Rows of all indexes one scan page reads under one lock
const SCAN_ROWS = 4096;
// Above every string in a tuple: bounds all extensions of a prefix. Only
// searches use it; it is never stored
const TUPLE_TOP = Symbol('top');
const STATE_FIELDS = [
  'hash',
  'generation',
  'epoch',
  'root',
  'next',
  'pages',
  'obsolete',
  'unordered',
];
const PAGE_FIELDS = ['id', 'leaf', 'keys', 'values', 'children', 'counts'];

const compareParts = (a, b) => {
  if (a === b) return 0;
  if (a === TUPLE_TOP) return 1;
  if (b === TUPLE_TOP) return -1;
  return compareText(a, b);
};

// Element by element; a tuple sorts before its extensions
const compareTuples = (a, b) => {
  const length = Math.min(a.length, b.length);
  for (let i = 0; i < length; i++) {
    const order = compareParts(a[i], b[i]);
    if (order !== 0) return order;
  }
  return a.length - b.length;
};

const firstAtOrAfter = (keys, key) =>
  partitionPoint(keys, (item) => compareTuples(item, key) < 0);

// An inner page keeps one separator between each two children
const childIndex = (page, key) =>
  partitionPoint(page.keys, (item) => compareTuples(item, key) <= 0);

const pageWidth = (page) =>
  page.leaf ? page.keys.length : page.children.length;

const countOf = (page) => {
  if (page.leaf) return page.keys.length;
  let count = 0;
  for (let i = 0; i < page.counts.length; i++) count += page.counts[i];
  return count;
};

const pageFolder = (id) => {
  const shard = (id % PAGE_FOLDERS).toString(16).padStart(2, '0');
  return `${DISK_INDEX_FOLDER}/${shard}`;
};

const pageName = (id) => `${id}.json`;

const isPageId = (value) => isIntegerInRange(value, 1);

const isTuple = (value) =>
  Array.isArray(value) && value.every((part) => typeof part === 'string');

const isLeafValue = (value) => value === null || typeof value === 'string';

const isPage = (page, id) => {
  if (!hasExactKeys(page, PAGE_FIELDS) || page.id !== id) return false;
  const { keys, values, children, counts } = page;
  const isLists = [keys, values, children, counts].every(Array.isArray);
  if (!isLists || !keys.every(isTuple)) return false;
  if (page.leaf === true) {
    const isEntries = keys.length > 0 && values.length === keys.length;
    return isEntries && values.every(isLeafValue) && children.length === 0;
  }
  if (page.leaf !== false || values.length > 0) return false;
  const width = children.length;
  const isShape = width > 0 && counts.length === width;
  if (!isShape || keys.length !== width - 1) return false;
  return children.every(isPageId) && counts.every(isPageId);
};

const isDiskState = (state) =>
  hasExactKeys(state, STATE_FIELDS) &&
  typeof state.hash === 'string' &&
  isIntegerInRange(state.generation, -1) &&
  typeof state.epoch === 'string' &&
  isNatural(state.root) &&
  isPageId(state.next) &&
  state.next > state.root &&
  isNatural(state.pages) &&
  Array.isArray(state.obsolete) &&
  state.obsolete.every(isPageId) &&
  Array.isArray(state.unordered) &&
  state.unordered.every((name) => typeof name === 'string');

const damagedIndex = (what) =>
  codedError('ECORRUPT', `Index ${what} is damaged`);

const removeChild = (parent, index) => {
  parent.children.splice(index, 1);
  parent.counts.splice(index, 1);
  parent.keys.splice(index > 0 ? index - 1 : 0, 1);
};

const insertChild = (parent, index, split) => {
  parent.children.splice(index, 0, split.page.id);
  parent.counts.splice(index, 0, countOf(split.page));
  parent.keys.splice(index - 1, 0, split.key);
};

// Tuples of one index row of a record, with the value each one keeps:
//   k: index, key, slot, id - lookups by key and slot
//   x: index, scope, key, slot, id - the same within one scope, so rows of
//      other scopes neither cost it time nor count against its limit
//   r: slot, id, index, key - the rows of a record, in slot order
//   o: index, key, id and s: index, scope, key, id - ordered pages
const indexRows = (row, isOrdered) => {
  const { name, key, slot, id, scope } = row;
  const rows = [
    { tuple: ['k', name, key, slot, id], value: null },
    { tuple: ['x', name, scope, key, slot, id], value: null },
    { tuple: ['r', slot, id, name, key], value: scope },
  ];
  if (!isOrdered) return rows;
  rows.push({ tuple: ['o', name, key, id], value: null });
  rows.push({ tuple: ['s', name, scope, key, id], value: null });
  return rows;
};

// The part of a lookup tuple before the key: over every scope, or over one
const lookupHead = (name, { scope = null }) =>
  scope === null ? ['k', name] : ['x', name, scope];

const isUnder = (tuple, head) => {
  for (let i = 0; i < head.length; i++) {
    if (tuple[i] !== head[i]) return false;
  }
  return true;
};

const rowKey = (name, key) => `${name}\u0000${key}`;

const sortRows = (rows) => rows.sort((a, b) => compareTuples(a.tuple, b.tuple));

const runName = (run, chunk) => `${run}-${chunk}.json`;

const isRunChunk = (chunk) =>
  chunk !== null &&
  typeof chunk === 'object' &&
  Array.isArray(chunk.keys) &&
  Array.isArray(chunk.values) &&
  chunk.keys.length === chunk.values.length &&
  chunk.keys.length > 0;

// The files of a folder, without those a write cut short left under
// temporary names, which go
const listWritten = async (files, folder) => {
  const names = await files.list(folder, WITH_TEMPORARY);
  const cut = names.filter((name) => name.startsWith(TEMP_PREFIX));
  if (cut.length === 0) return names;
  const remove = (name) => () => files.remove(folder, name, UNFLUSHED);
  await runAll(cut.map(remove), FILE_CHANGES);
  return names.filter((name) => !name.startsWith(TEMP_PREFIX));
};

const removeRuns = async (files) => {
  const names = await files.list(DISK_INDEX_RUNS, WITH_TEMPORARY);
  const remove = (name) => () => files.remove(DISK_INDEX_RUNS, name, UNFLUSHED);
  await runAll(names.map(remove), FILE_CHANGES);
};

// The next row of a run, read a chunk at a time
class RunCursor {
  #files = null;
  #run = null;
  #chunk = 0;
  #keys = [];
  #values = [];
  #at = 0;

  constructor(files, run) {
    this.#files = files;
    this.#run = run;
  }

  get tuple() {
    return this.#keys[this.#at];
  }

  get value() {
    return this.#values[this.#at];
  }

  // False after the last row
  async next() {
    this.#at++;
    if (this.#at < this.#keys.length) return true;
    if (this.#chunk === this.#run.chunks) return false;
    const name = runName(this.#run.id, this.#chunk++);
    const chunk = await readJsonState(this.#files, DISK_INDEX_RUNS, name);
    if (!isRunChunk(chunk)) throw damagedIndex(`run ${name}`);
    this.#keys = chunk.keys;
    this.#values = chunk.values;
    this.#at = 0;
    return true;
  }
}

// Rows in key order: sorted in memory up to `rows` of them, otherwise in
// sorted runs of chunk files merged `fanIn` at a time. Every row comes out
// once; equal rows come out side by side
class RowSorter {
  #files = null;
  #protect = null;
  #limits = null;
  #rows = [];
  #runs = [];
  #next = 0;

  constructor(files, protect, limits) {
    this.#files = files;
    this.#protect = protect;
    this.#limits = limits;
  }

  async add(tuple, value) {
    this.#rows.push({ tuple, value });
    if (this.#rows.length >= this.#limits.rows) await this.#spill();
  }

  async #spill() {
    const rows = sortRows(this.#rows);
    this.#rows = [];
    const writer = this.#writer();
    for (let i = 0; i < rows.length; i++) {
      await writer.add(rows[i].tuple, rows[i].value);
    }
    this.#runs.push(await writer.end());
  }

  #writer() {
    const files = this.#files;
    const protect = this.#protect;
    const size = this.#limits.chunk;
    const run = { id: this.#next++, chunks: 0 };
    let keys = [];
    let values = [];
    const flush = async () => {
      if (keys.length === 0) return;
      const chunk = { keys, values };
      const name = runName(run.id, run.chunks++);
      const folder = DISK_INDEX_RUNS;
      await protect(() =>
        writeJsonState(files, folder, name, chunk, UNFLUSHED),
      );
      keys = [];
      values = [];
    };
    const add = async (tuple, value) => {
      keys.push(tuple);
      values.push(value);
      if (keys.length >= size) await flush();
    };
    const end = async () => {
      await flush();
      return run;
    };
    return { add, end };
  }

  async #merge(runs, emit) {
    const cursors = [];
    for (let i = 0; i < runs.length; i++) {
      const cursor = new RunCursor(this.#files, runs[i]);
      if (await cursor.next()) cursors.push(cursor);
    }
    while (cursors.length > 0) {
      let least = 0;
      for (let i = 1; i < cursors.length; i++) {
        const order = compareTuples(cursors[i].tuple, cursors[least].tuple);
        if (order < 0) least = i;
      }
      const cursor = cursors[least];
      await emit(cursor.tuple, cursor.value);
      const isLeft = await cursor.next();
      if (!isLeft) cursors.splice(least, 1);
    }
  }

  async #remove(runs) {
    const files = this.#files;
    for (let i = 0; i < runs.length; i++) {
      const { id, chunks } = runs[i];
      for (let chunk = 0; chunk < chunks; chunk++) {
        const name = runName(id, chunk);
        await this.#protect(() =>
          files.remove(DISK_INDEX_RUNS, name, UNFLUSHED),
        );
      }
    }
  }

  // Every row to `emit(tuple, value)` in key order
  async drain(emit) {
    if (this.#runs.length === 0) {
      const rows = sortRows(this.#rows);
      this.#rows = [];
      for (let i = 0; i < rows.length; i++) {
        await emit(rows[i].tuple, rows[i].value);
      }
      return;
    }
    if (this.#rows.length > 0) await this.#spill();
    const { fanIn } = this.#limits;
    while (this.#runs.length > fanIn) {
      const runs = this.#runs.splice(0, fanIn);
      const writer = this.#writer();
      await this.#merge(runs, writer.add);
      this.#runs.push(await writer.end());
      await this.#remove(runs);
    }
    const runs = this.#runs;
    this.#runs = [];
    await this.#merge(runs, emit);
    await this.#remove(runs);
  }
}

// A counted B+ tree of JSON pages, one file each. A saved page never
// changes: a change copies it to a new id up to the root, and the old one
// is removed once a checkpoint saves the state that no longer names it.
// `pages` counts the pages the tree names
class PageTree {
  #files = null;
  #cache = new Map();
  #dirty = new Map();
  obsolete = [];
  root = 0;
  next = 1;
  pages = 0;

  constructor(files, root, next, pages = 0) {
    this.#files = files;
    this.root = root;
    this.next = next;
    this.pages = pages;
  }

  get dirtyCount() {
    return this.#dirty.size;
  }

  async page(id) {
    const dirty = this.#dirty.get(id);
    if (dirty) return dirty;
    const cached = this.#cache.get(id);
    if (cached) return this.#remember(cached);
    const files = this.#files;
    const page = await readJsonState(files, pageFolder(id), pageName(id));
    if (!isPage(page, id)) throw damagedIndex(`page ${id}`);
    return this.#remember(page);
  }

  #remember(page) {
    return remember(this.#cache, page.id, page, CACHED_PAGES);
  }

  create(leaf) {
    const id = this.next++;
    const page = { id, leaf, keys: [], values: [], children: [], counts: [] };
    this.#dirty.set(id, page);
    this.pages++;
    return page;
  }

  #touch(page) {
    if (this.#dirty.get(page.id) === page) return page;
    this.#cache.delete(page.id);
    this.obsolete.push(page.id);
    this.pages--;
    const copy = this.create(page.leaf);
    copy.keys = page.keys.slice();
    copy.values = page.values.slice();
    copy.children = page.children.slice();
    copy.counts = page.counts.slice();
    return copy;
  }

  #drop(page) {
    this.#dirty.delete(page.id);
    this.pages--;
  }

  // A page `level` steps below the root. The tree is far lower, so a page
  // deeper than that is one that leads back to itself
  async #below(level, id) {
    if (level > MAX_TREE_LEVELS) throw damagedIndex(`page ${id}`);
    return this.page(id);
  }

  async #descend(key) {
    const path = [];
    let page = await this.page(this.root);
    while (!page.leaf) {
      const index = childIndex(page, key);
      path.push({ page, index });
      page = await this.#below(path.length, page.children[index]);
    }
    return { path, leaf: page };
  }

  async has(key) {
    if (this.root === 0) return false;
    const { leaf } = await this.#descend(key);
    const at = firstAtOrAfter(leaf.keys, key);
    const found = leaf.keys[at];
    return found !== undefined && compareTuples(found, key) === 0;
  }

  // Inserts or replaces an entry, or removes it when value is undefined;
  // true when the tree changed
  async set(key, value) {
    const isRemove = value === undefined;
    if (this.root === 0) {
      if (isRemove) return false;
      const leaf = this.create(true);
      leaf.keys.push(key);
      leaf.values.push(value);
      this.root = leaf.id;
      return true;
    }
    const { path, leaf } = await this.#descend(key);
    const at = firstAtOrAfter(leaf.keys, key);
    const found = leaf.keys[at];
    const isFound = found !== undefined && compareTuples(found, key) === 0;
    if (isRemove && !isFound) return false;
    if (!isRemove && isFound && leaf.values[at] === value) return false;
    const page = this.#touch(leaf);
    if (isRemove) {
      page.keys.splice(at, 1);
      page.values.splice(at, 1);
    } else if (isFound) {
      page.values[at] = value;
    } else {
      page.keys.splice(at, 0, key);
      page.values.splice(at, 0, value);
    }
    this.#rise(path, page);
    return true;
  }

  // Pages over the limit split and empty ones leave their parents; pages
  // never merge, so a page may stay small after removals
  #rise(path, changed) {
    let child = changed;
    let split = this.#split(child);
    for (let level = path.length - 1; level >= 0; level--) {
      const { page, index } = path[level];
      const parent = this.#touch(page);
      if (pageWidth(child) === 0) {
        this.#drop(child);
        removeChild(parent, index);
      } else {
        parent.children[index] = child.id;
        parent.counts[index] = countOf(child);
        if (split) insertChild(parent, index + 1, split);
      }
      child = parent;
      split = this.#split(child);
    }
    if (split) {
      const root = this.create(false);
      root.children = [child.id, split.page.id];
      root.counts = [countOf(child), countOf(split.page)];
      root.keys = [split.key];
      this.root = root.id;
    } else if (pageWidth(child) === 0) {
      this.#drop(child);
      this.root = 0;
    } else if (!child.leaf && child.children.length === 1) {
      this.#drop(child);
      this.root = child.children[0];
    } else {
      this.root = child.id;
    }
  }

  #split(page) {
    const width = pageWidth(page);
    if (width <= PAGE_ENTRIES) return null;
    const right = this.create(page.leaf);
    const middle = Math.floor(width / 2);
    if (page.leaf) {
      right.keys = page.keys.splice(middle);
      right.values = page.values.splice(middle);
      return { page: right, key: right.keys[0] };
    }
    right.children = page.children.splice(middle);
    right.counts = page.counts.splice(middle);
    const separators = page.keys.splice(middle - 1);
    right.keys = separators.slice(1);
    return { page: right, key: separators[0] };
  }

  // Entries before `key`
  async rank(key) {
    if (this.root === 0) return 0;
    const { path, leaf } = await this.#descend(key);
    let rank = firstAtOrAfter(leaf.keys, key);
    for (let i = 0; i < path.length; i++) {
      const { page, index } = path[i];
      for (let j = 0; j < index; j++) rank += page.counts[j];
    }
    return rank;
  }

  async count() {
    if (this.root === 0) return 0;
    return countOf(await this.page(this.root));
  }

  // Leaves in key order from the first entry at or after `key`, each with
  // the position of its first entry to read
  async *leaves(key) {
    if (this.root === 0) return;
    const { path, leaf } = await this.#descend(key);
    yield* this.#follow(path, leaf, firstAtOrAfter(leaf.keys, key));
  }

  // The same from the entry at a rank
  async *leavesAt(rank) {
    if (this.root === 0) return;
    const stack = [];
    let page = await this.page(this.root);
    let rest = rank;
    while (!page.leaf) {
      let index = 0;
      const last = page.counts.length - 1;
      while (index < last && rest >= page.counts[index]) {
        rest -= page.counts[index];
        index++;
      }
      stack.push({ page, index });
      page = await this.#below(stack.length, page.children[index]);
    }
    yield* this.#follow(stack, page, rest);
  }

  async *#follow(stack, leaf, start) {
    yield { page: leaf, start };
    for (;;) {
      let top = stack.at(-1);
      while (top && top.index + 1 >= top.page.children.length) {
        stack.pop();
        top = stack.at(-1);
      }
      if (!top) return;
      top.index++;
      let page = await this.page(top.page.children[top.index]);
      while (!page.leaf) {
        stack.push({ page, index: 0 });
        page = await this.#below(stack.length, page.children[0]);
      }
      yield { page, start: 0 };
    }
  }

  // Unflushed: the state written next is flushed and names them. A power
  // cut may keep that state and lose some of them, and a query that
  // misses one rebuilds the index
  async writePages() {
    const files = this.#files;
    const write = (page) => () => {
      const folder = pageFolder(page.id);
      const name = pageName(page.id);
      return writeJsonState(files, folder, name, page, UNFLUSHED);
    };
    const pages = [...this.#dirty.values()];
    await runAll(pages.map(write), FILE_CHANGES);
  }

  // After the state naming them is saved, changed pages are saved pages
  settle() {
    for (const page of this.#dirty.values()) this.#remember(page);
    this.#dirty.clear();
  }

  async removePages(ids) {
    const files = this.#files;
    const remove = (id) => () => {
      this.#cache.delete(id);
      return files.remove(pageFolder(id), pageName(id), UNFLUSHED);
    };
    await runAll(ids.map(remove), FILE_CHANGES);
  }

  // Ids of every page file; the folders are listed side by side
  async pageIds() {
    const files = this.#files;
    const lists = [];
    for (let shard = 0; shard < PAGE_FOLDERS; shard++) {
      lists.push(() => listWritten(files, pageFolder(shard)));
    }
    const found = await runAll(lists, PAGE_LISTS);
    const ids = [];
    for (let shard = 0; shard < found.length; shard++) {
      const names = found[shard];
      for (let i = 0; i < names.length; i++) {
        const id = Number(jsonStem(names[i]));
        if (isPageId(id) && names[i] === pageName(id)) ids.push(id);
      }
    }
    return ids;
  }

  // Ids of the pages the tree names; fails on a damaged page
  async named() {
    const ids = new Set();
    if (this.root === 0) return ids;
    const pending = [this.root];
    while (pending.length > 0) {
      const id = pending.pop();
      if (ids.has(id)) throw damagedIndex(`page ${id}`);
      ids.add(id);
      const page = await this.page(id);
      for (let i = 0; i < page.children.length; i++) {
        pending.push(page.children[i]);
      }
    }
    return ids;
  }

  // Every page file; returns the next free id above them
  async removeAll() {
    const files = this.#files;
    let next = this.next;
    await listWritten(files, DISK_INDEX_FOLDER);
    for (let shard = 0; shard < PAGE_FOLDERS; shard++) {
      const folder = pageFolder(shard);
      const names = await files.list(folder, WITH_TEMPORARY);
      const removals = [];
      for (let i = 0; i < names.length; i++) {
        const name = names[i];
        const id = Number(jsonStem(name));
        if (isPageId(id)) next = Math.max(next, id + 1);
        removals.push(() => files.remove(folder, name, UNFLUSHED));
      }
      await runAll(removals, FILE_CHANGES);
    }
    this.#cache.clear();
    return next;
  }
}

const openPage = () => ({
  keys: [],
  values: [],
  children: [],
  counts: [],
  first: null,
});

// Pages of a tree written bottom up from rows in key order. Each level
// keeps one open page; a full page is saved and becomes a child of the
// open page above. The first row of a child separates it from the one
// before, as a split leaves it. `saved()` runs after each page
class PageBuilder {
  #tree = null;
  #saved = null;
  #levels = [openPage()];
  #last = null;

  constructor(tree, saved) {
    this.#tree = tree;
    this.#saved = saved;
  }

  // A row equal to the one before replaces its value
  async add(tuple, value) {
    const last = this.#last;
    if (last !== null && compareTuples(last, tuple) === 0) {
      const leaf = this.#levels[0];
      leaf.values[leaf.values.length - 1] = value;
      return;
    }
    if (this.#levels[0].keys.length >= BUILD_FILL) await this.#close(0);
    const leaf = this.#levels[0];
    leaf.keys.push(tuple);
    leaf.values.push(value);
    this.#last = tuple;
  }

  #save(level) {
    const open = this.#levels[level];
    const page = this.#tree.create(level === 0);
    page.keys = open.keys;
    page.values = open.values;
    page.children = open.children;
    page.counts = open.counts;
    this.#levels[level] = openPage();
    const first = level === 0 ? open.keys[0] : open.first;
    return { id: page.id, count: countOf(page), first };
  }

  async #close(level) {
    const { id, count, first } = this.#save(level);
    await this.#saved();
    await this.#adopt(level + 1, id, count, first);
  }

  async #adopt(level, id, count, first) {
    if (level === this.#levels.length) this.#levels.push(openPage());
    if (this.#levels[level].children.length >= BUILD_FILL) {
      await this.#close(level);
    }
    const open = this.#levels[level];
    if (open.children.length === 0) open.first = first;
    else open.keys.push(first);
    open.children.push(id);
    open.counts.push(count);
  }

  // The root: the open page of the top level, or its only child; 0 for no
  // rows
  async finish() {
    const levels = this.#levels;
    if (levels[0].keys.length === 0) return 0;
    for (let level = 0; ; level++) {
      const isTop = level === levels.length - 1;
      const width = levels[level].children.length;
      if (isTop && level > 0 && width === 1) return levels[level].children[0];
      if (isTop) return this.#save(level).id;
      await this.#close(level);
    }
  }
}

// Index rows in a page tree under `indexes/` of the storage files, with the
// methods of the memory and IndexedDB indexes. Changes stay in memory and
// are saved by checkpoints: pages unflushed, then the flushed state that
// names them. The state keeps the journal epoch and generation it reached,
// so after a crash the index catches up from the journal; a state from
// another layout, replica or schema, or a damaged or missing page, means a
// rebuild. A power cut may lose pages the state names, so it may mean a
// rebuild too: the answers stay right, and pages are not flushed one by one
class DiskIndex {
  #files = null;
  #tree = null;
  #hash = '';
  #saved = -1;
  #savedAt = 0;
  #journalEpoch = null;
  #retained = null;
  #limits = null;

  constructor(definitions, files, options = {}) {
    this.definitions = definitions;
    this.ordered = new Set(
      definitions.filter((item) => item.ordered).map((item) => item.name),
    );
    this.unordered = new Set();
    this.replica = null;
    this.generation = -1;
    this.epoch = '';
    this.protect = options.protect ?? ((task) => task());
    this.#files = files;
    this.#journalEpoch = options.epoch ?? (() => '');
    this.#retained = options.retained ?? (() => Infinity);
    this.#limits = {
      rows: options.buildRows ?? BUILD_ROWS,
      chunk: options.runChunk ?? RUN_CHUNK,
      fanIn: options.fanIn ?? BUILD_FAN_IN,
    };
  }

  // IndexSet serializes opening and gives the journal's generation
  async open(target) {
    if (this.#tree) return;
    const definitions = this.definitions;
    this.#hash = await digest(DISK_INDEX_DOMAIN, [this.replica, definitions]);
    const files = this.#files;
    const folder = DISK_INDEX_FOLDER;
    const state = await readJsonOrNull(files, folder, DISK_INDEX_STATE);
    const isValid = isDiskState(state) && state.hash === this.#hash;
    const next = isPageId(state?.next) ? state.next : 1;
    const root = isValid ? state.root : 0;
    const pages = isValid ? state.pages : 0;
    this.#tree = new PageTree(files, root, next + PAGE_ID_RESERVE, pages);
    this.generation = isValid ? state.generation : -1;
    this.epoch = isValid ? state.epoch : '';
    this.unordered = new Set(isValid ? state.unordered : []);
    this.#saved = this.generation;
    this.#savedAt = Date.now();
    const isBehind = this.generation >= 0 && this.generation < target;
    if (!isValid || !isBehind) return;
    const isSwept = await this.protect(() => this.#sweep(state));
    if (isSwept) return;
    this.#tree = new PageTree(files, 0, next + PAGE_ID_RESERVE);
    this.generation = -1;
    this.#saved = -1;
    this.epoch = '';
  }

  // Removes the pages the state does not name, only when the index opens
  // behind the journal, so the last end was not clean (a close saves the
  // generation it reached): those the state made obsolete, those of a
  // checkpoint whose state was lost (at or above its `next`) and, when
  // more pages remain than the state counts, those whose removal a power
  // cut undid, found by reading the tree. One listing of the page folders
  // when nothing else is left over, and only listed files are removed (the
  // checkpoint has usually removed its obsolete pages); false when the
  // tree cannot be read. A cut right after a checkpoint that reached the
  // journal may leave such pages until the next open behind it or a build:
  // no state names them, so they are never read, and a session takes ids
  // above them
  async #sweep(state) {
    const tree = this.#tree;
    const obsolete = new Set(state.obsolete);
    await listWritten(this.#files, DISK_INDEX_FOLDER);
    const ids = await tree.pageIds();
    const stray = [];
    const kept = [];
    for (let i = 0; i < ids.length; i++) {
      const id = ids[i];
      const isStray = id >= state.next || obsolete.has(id);
      if (isStray) stray.push(id);
      else kept.push(id);
    }
    await tree.removePages(stray);
    if (kept.length === state.pages) return true;
    try {
      const named = await tree.named();
      await tree.removePages(kept.filter((id) => !named.has(id)));
      return true;
    } catch (error) {
      if (error?.code === 'ECORRUPT') return false;
      throw error;
    }
  }

  #state(generation, obsolete) {
    const tree = this.#tree;
    return {
      hash: this.#hash,
      generation,
      epoch: this.#journalEpoch(),
      root: tree.root,
      next: tree.next,
      pages: tree.pages,
      obsolete,
      unordered: [...this.unordered],
    };
  }

  // A failed checkpoint fails the apply or build that started it, and the
  // index set rebuilds: pages it wrote are never written again under the
  // same ids with other contents
  async #checkpoint(generation) {
    const tree = this.#tree;
    const files = this.#files;
    await this.protect(async () => {
      await tree.writePages();
      const obsolete = tree.obsolete;
      tree.obsolete = [];
      const state = this.#state(generation, obsolete);
      await writeJsonState(files, DISK_INDEX_FOLDER, DISK_INDEX_STATE, state);
      tree.settle();
      this.#saved = generation;
      this.epoch = state.epoch;
      this.#savedAt = Date.now();
      await tree.removePages(obsolete);
    });
  }

  #isDue() {
    if (this.#tree.dirtyCount >= DIRTY_PAGES) return true;
    const gap = this.generation - this.#saved;
    if (gap === 0) return false;
    if (gap >= CHECKPOINT_GAP || 2 * gap >= this.#retained()) return true;
    return Date.now() - this.#savedAt >= CHECKPOINT_MS;
  }

  async #insert(row) {
    const isOrdered = this.ordered.has(row.name);
    const rows = indexRows(row, isOrdered);
    for (let i = 0; i < rows.length; i++) {
      await this.#tree.set(rows[i].tuple, rows[i].value);
    }
  }

  async #remove(row) {
    const isOrdered = this.ordered.has(row.name);
    const rows = indexRows(row, isOrdered);
    for (let i = 0; i < rows.length; i++) {
      await this.#tree.set(rows[i].tuple, undefined);
    }
  }

  // Rows of a record as `{ name, key, slot, id, scope }`
  async #owned(slot, id) {
    const rows = [];
    const owner = ['r', slot, id];
    for await (const { page, start } of this.#tree.leaves(owner)) {
      for (let i = start; i < page.keys.length; i++) {
        const tuple = page.keys[i];
        const isOwned = tuple[0] === 'r' && tuple[1] === slot;
        if (!isOwned || tuple[2] !== id) return rows;
        const scope = page.values[i];
        rows.push({ name: tuple[3], key: tuple[4], slot, id, scope });
      }
    }
    return rows;
  }

  // Sorts the rows of every record, then writes each page once, bottom up.
  // Until the state that names the root, the saved state says -1: a crash
  // means a new build, which removes the pages and runs left
  async build(records, generation) {
    this.generation = -1;
    this.unordered.clear();
    const files = this.#files;
    this.#tree = new PageTree(files, 0, this.#tree.next);
    const tree = this.#tree;
    const reset = async () => {
      const state = this.#state(-1, []);
      await writeJsonState(files, DISK_INDEX_FOLDER, DISK_INDEX_STATE, state);
      tree.next = await tree.removeAll();
      await removeRuns(files);
    };
    await this.protect(reset);
    this.#saved = -1;
    const sorter = new RowSorter(files, this.protect, this.#limits);
    for await (const record of records) {
      const id = record[0];
      const slot = recordSlot(id);
      const scope = record[2];
      for (const entry of record[1]) {
        const name = entry[0];
        const keys = entry[1];
        const isOrdered = this.ordered.has(name);
        for (let i = 0; i < keys.length; i++) {
          const row = { name, key: keys[i], slot, id, scope };
          const rows = indexRows(row, isOrdered);
          for (let j = 0; j < rows.length; j++) {
            await sorter.add(rows[j].tuple, rows[j].value);
          }
        }
      }
    }
    const saved = async () => {
      if (tree.dirtyCount >= DIRTY_PAGES) await this.#checkpoint(-1);
    };
    const builder = new PageBuilder(tree, saved);
    await sorter.drain((tuple, value) => builder.add(tuple, value));
    tree.root = await builder.finish();
    await this.protect(() => removeRuns(files));
    await this.#checkpoint(generation);
    this.generation = generation;
  }

  // Touches only the rows that changed; a changed scope moves every row
  async apply(id, keys, generation, scope) {
    const slot = recordSlot(id);
    const wanted = new Map();
    for (const entry of keys) {
      const name = entry[0];
      const list = entry[1];
      for (let i = 0; i < list.length; i++) {
        const key = list[i];
        wanted.set(rowKey(name, key), { name, key, slot, id, scope });
      }
    }
    const owned = await this.#owned(slot, id);
    for (let i = 0; i < owned.length; i++) {
      const row = owned[i];
      const name = rowKey(row.name, row.key);
      if (row.scope === scope && wanted.delete(name)) continue;
      await this.#remove(row);
    }
    for (const row of wanted.values()) await this.#insert(row);
    this.generation = generation;
    if (this.#isDue()) await this.#checkpoint(generation);
  }

  // Distinct ids of lookup rows from `from` while `isInside` holds, with a
  // slot after `after`, until more than `limit` are found: id to slot, so
  // no reader hashes an id again. A lookup tuple ends with slot and id
  async #collect(from, isInside, after, limit, found = new Map()) {
    for await (const { page, start } of this.#tree.leaves(from)) {
      const { keys } = page;
      for (let i = start; i < keys.length; i++) {
        const tuple = keys[i];
        if (!isInside(tuple)) return found;
        const slot = tuple.at(-2);
        if (after === undefined || slot > after) found.set(tuple.at(-1), slot);
        if (found.size > limit) return found;
      }
    }
    return found;
  }

  #exact(head, key, after, limit, found) {
    const row = [...head, key];
    const from = after === undefined ? row : [...row, after, TUPLE_TOP];
    const isInside = (tuple) => isUnder(tuple, row);
    return this.#collect(from, isInside, after, limit, found);
  }

  // Rows of one key with a slot after `after`
  async #width(head, key, after) {
    const tree = this.#tree;
    const from = [...head, key];
    if (after !== undefined) from.push(after, TUPLE_TOP);
    const end = await tree.rank([...head, key, TUPLE_TOP]);
    const start = await tree.rank(from);
    return end - start;
  }

  async #textLookup(head, query, limit) {
    const { after } = query;
    const keys = query.tokens.map((token) => encodeKey([token]));
    if (query.mode === 'or') {
      const found = new Map();
      for (let i = 0; i < keys.length && found.size <= limit; i++) {
        await this.#exact(head, keys[i], after, limit, found);
      }
      const ids = [...found.keys()];
      const truncated = ids.length > limit;
      return { ids: ids.slice(0, limit), truncated, slots: found };
    }
    if (keys.length === 0) return { ids: [], truncated: false, slots: null };
    const widths = [];
    for (let i = 0; i < keys.length; i++) {
      widths.push(await this.#width(head, keys[i], after));
    }
    const smallest = keys[widths.indexOf(Math.min(...widths))];
    const slots = await this.#exact(head, smallest, after, limit);
    const sample = [...slots.keys()];
    const ids = [];
    for (let i = 0; i < sample.length && i < limit; i++) {
      const id = sample[i];
      const slot = slots.get(id);
      let isMatch = true;
      for (let j = 0; j < keys.length && isMatch; j++) {
        isMatch = await this.#tree.has([...head, keys[j], slot, id]);
      }
      if (isMatch) ids.push(id);
    }
    return { ids, truncated: sample.length > limit, slots };
  }

  #rangeLookup(head, query, limit) {
    const { prefix = [], range, startsWith } = query;
    const bounds = keyBounds(prefix, range, startsWith);
    const from = [...head, bounds.lower];
    if (bounds.isLowerOpen) from.push(TUPLE_TOP);
    const isInside = (tuple) =>
      isUnder(tuple, head) && inBounds(tuple[head.length], bounds);
    return this.#collect(from, isInside, query.after, limit);
  }

  async #orderedPage(name, query) {
    const { scope, bounds, offset, limit } = query;
    const prefix = scope === null ? ['o', name] : ['s', name, scope];
    const lower = prefix.concat([bounds.lower]);
    const upper = prefix.concat([bounds.upper]);
    if (bounds.isLowerOpen) lower.push(TUPLE_TOP);
    if (!bounds.isUpperOpen) upper.push(TUPLE_TOP);
    const tree = this.#tree;
    const first = await tree.rank(lower);
    const last = await tree.rank(upper);
    const total = Math.max(0, last - first);
    const count = Math.min(limit, total - offset);
    const ids = [];
    if (count <= 0) return { ids, total };
    for await (const { page, start } of tree.leavesAt(first + offset)) {
      const { keys } = page;
      for (let i = start; i < keys.length && ids.length < count; i++) {
        ids.push(keys[i].at(-1));
      }
      if (ids.length >= count) break;
    }
    return { ids, total };
  }

  async lookup(name, query) {
    if (query.bounds) return this.#orderedPage(name, query);
    const limit = query.limit ?? Infinity;
    const head = lookupHead(name, query);
    if (query.tokens) return this.#textLookup(head, query, limit);
    const slots = query.eq
      ? await this.#exact(head, encodeKey(query.eq), query.after, limit)
      : await this.#rangeLookup(head, query, limit);
    const ids = [...slots.keys()];
    return { ids: ids.slice(0, limit), truncated: ids.length > limit, slots };
  }

  // Up to SCAN_BATCH distinct ids in slot order after the `r` tuple `from`,
  // from about SCAN_ROWS rows of any index at most: a page ends between
  // slots, at `last`, and `more` tells whether rows follow
  async #slotPage(from, name, scope, matches) {
    const ids = [];
    let last = '';
    let rows = 0;
    for await (const { page, start } of this.#tree.leaves(from)) {
      const { keys, values } = page;
      for (let i = start; i < keys.length; i++) {
        const tuple = keys[i];
        if (tuple[0] !== 'r') return { ids, last, more: false };
        const slot = tuple[1];
        const isFull = ids.length >= SCAN_BATCH || rows >= SCAN_ROWS;
        if (isFull && slot !== last) return { ids, last, more: true };
        rows++;
        last = slot;
        const isScope = scope === null || values[i] === scope;
        const isMatch = isScope && tuple[3] === name && matches(tuple[4]);
        if (isMatch && tuple[2] !== ids.at(-1)) ids.push(tuple[2]);
      }
    }
    return { ids, last, more: false };
  }

  async *scanIds(name, query, observe = (read) => read()) {
    const matches = indexKeyFilter(query);
    const { scope = null } = query;
    let after = query.after;
    for (;;) {
      const from = after === undefined ? ['r'] : ['r', after, TUPLE_TOP];
      const read = () => this.#slotPage(from, name, scope, matches);
      const page = await observe(read);
      yield* page.ids;
      if (!page.more) return;
      after = page.last;
    }
  }

  // Ids of other records of the scope with the key
  async conflicts(name, key, id, scope) {
    const head = lookupHead(name, { scope });
    const found = await this.#exact(head, key, undefined, Infinity);
    return [...found.keys()].filter((item) => item !== id);
  }

  // Rows of every kind; the files themselves are measured with the storage
  async usage() {
    const entries = this.#tree ? await this.#tree.count() : 0;
    return {
      medium: 'files',
      entries,
      logical: null,
      observable: null,
      allocated: null,
    };
  }

  // Saves what the last checkpoint left out. Never fails: an unsaved index
  // catches up from the journal or rebuilds at the next open
  async close() {
    const tree = this.#tree;
    if (tree === null) return;
    const isUnsaved = this.generation >= 0 && this.generation !== this.#saved;
    try {
      if (isUnsaved) await this.#checkpoint(this.generation);
    } catch {
      // derived data: the next open repairs it
    }
    this.#tree = null;
    this.generation = -1;
  }
}

module.exports = { DiskIndex };
