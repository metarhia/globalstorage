'use strict';

const { createUuid, isUuid, isPlainObject } = require('./format.js');
const { canonical, canonicalItem, digestText } = require('./format.js');
const { textCost } = require('./format.js');

const JOURNAL_FOLDER = 'journal';
const JOURNAL_DOMAIN = 'gs:journal:1';
const SEGMENT_ENTRIES = 64;
const PAGE_BYTES = 1024 * 1024;
const JOURNAL_DEFAULTS = {
  journalEntries: 2048,
  journalAgeMs: 7 * 86400000,
  journalBytes: 16 * 1024 * 1024,
};

const segmentOf = (seq) => Math.floor((seq - 1) / SEGMENT_ENTRIES);

const segmentName = (segment) => `changes-${segment}.json`;

const segmentNumber = (name) => {
  const match = /^changes-(0|[1-9]\d*)\.json$/.exec(name);
  const segment = match ? Number(match[1]) : -1;
  return Number.isSafeInteger(segment) ? segment : -1;
};

// A segment keeps each entry's canonical and JSON text, so an append
// serializes only its own entry
const entryText = (entry, json = JSON.stringify(entry)) => ({
  canonical: canonicalItem(entry, 2),
  json,
});

const segmentChecksum = (epoch, segment, texts) => {
  const head = canonical([epoch, segment]).slice(0, -1);
  const entries = texts.map((text) => text.canonical).join(',');
  return digestText(JOURNAL_DOMAIN, `${head},[${entries}]]`);
};

// Same bytes as JSON.stringify({ epoch, entries, checksum })
const segmentFile = (epoch, texts, checksum) => {
  const entries = texts.map((text) => text.json).join(',');
  const head = `{"epoch":${JSON.stringify(epoch)},"entries":[`;
  return `${head}${entries}],"checksum":${JSON.stringify(checksum)}}`;
};

const checkJournalOptions = (options) => {
  const { journalEntries, journalAgeMs, journalBytes } = options;
  const isCount = Number.isSafeInteger(journalEntries) && journalEntries > 0;
  const isValid =
    isCount &&
    Number.isSafeInteger(journalAgeMs) &&
    journalAgeMs > 0 &&
    Number.isSafeInteger(journalBytes) &&
    journalBytes > 0;
  if (!isValid) throw new RangeError('Invalid journal configuration');
};

const isJournalEntry = (entry) =>
  isPlainObject(entry) &&
  Number.isSafeInteger(entry.seq) &&
  entry.seq > 0 &&
  Number.isSafeInteger(entry.time) &&
  entry.time >= 0 &&
  isUuid(entry.id) &&
  typeof entry.entity === 'string' &&
  typeof entry.scope === 'string' &&
  typeof entry.strategy === 'string' &&
  typeof entry.kind === 'string' &&
  typeof entry.deleted === 'boolean' &&
  typeof entry.local === 'boolean';

class JournalItem {
  entry = null;
  bytes = 0;

  constructor(entry, bytes) {
    this.entry = entry;
    this.bytes = bytes;
  }
}

class Journal {
  #files = null;
  #limit = 0;
  #ageMs = 0;
  #maxBytes = 0;
  #items = new Map();
  #lastSegment = [];
  #size = 0;
  #loading = null;
  #isUsable = true;
  epoch = '';
  sequence = 0;

  constructor(files, options = {}) {
    const settings = { ...JOURNAL_DEFAULTS, ...options };
    checkJournalOptions(settings);
    this.#files = files;
    this.#limit = settings.journalEntries;
    this.#ageMs = settings.journalAgeMs;
    this.#maxBytes = settings.journalBytes;
  }

  // Storage loads at open and after a reload; readers wait for either
  load(expected) {
    this.#loading ??= this.#load(expected);
    return this.#loading;
  }

  reload(expected) {
    this.#loading = null;
    this.#clear();
    return this.load(expected);
  }

  // First retained sequence, or the next one when nothing is retained
  get #earliest() {
    const first = this.#items.keys().next();
    return first.done ? this.sequence + 1 : first.value;
  }

  #clear() {
    this.#items.clear();
    this.#lastSegment = [];
    this.#size = 0;
  }

  async #readSegment(segment) {
    const text = await this.#files.read(JOURNAL_FOLDER, segmentName(segment));
    return text === undefined ? null : JSON.parse(text);
  }

  async #load(expected) {
    const marker = await this.#files.read(JOURNAL_FOLDER, 'epoch.json');
    const names = await this.#files.list(JOURNAL_FOLDER);
    const segments = names.map(segmentNumber).filter((n) => n >= 0);
    segments.sort((a, b) => a - b);
    const oldest = segmentOf(Math.max(1, expected - this.#limit + 1));
    const retained = segments.filter((segment) => segment >= oldest);
    let isValid = marker !== undefined;
    try {
      const state = isValid ? JSON.parse(marker) : null;
      this.epoch = state?.epoch ?? '';
      this.sequence = state?.start ?? 0;
      const start = this.sequence;
      if (
        !isUuid(this.epoch) ||
        !Number.isSafeInteger(start) ||
        start < 0 ||
        start > expected
      ) {
        isValid = false;
      }
      let hasEntries = false;
      const reads = isValid ? retained.map((n) => this.#readSegment(n)) : [];
      const loaded = await Promise.all(reads);
      for (let i = 0; isValid && i < retained.length; i++) {
        const segment = retained[i];
        const contents = loaded[i];
        if (contents?.epoch !== this.epoch) continue;
        const { entries, checksum } = contents;
        const isArray =
          Array.isArray(entries) &&
          entries.length > 0 &&
          entries.length <= SEGMENT_ENTRIES;
        if (!isArray || !entries.every(isJournalEntry)) {
          isValid = false;
          break;
        }
        const texts = entries.map((entry) => entryText(entry));
        const hash = await segmentChecksum(this.epoch, segment, texts);
        if (checksum !== hash) {
          isValid = false;
          break;
        }
        if (!hasEntries) {
          const first = entries[0].seq;
          // Retention may remove earlier segments, but not a gap inside one.
          this.sequence = Math.max(start, segment * SEGMENT_ENTRIES);
          if (first !== this.sequence + 1) {
            isValid = false;
            break;
          }
          hasEntries = true;
        }
        for (let j = 0; j < entries.length; j++) {
          const entry = entries[j];
          const isNext = entry.seq === this.sequence + 1;
          if (!isNext || segmentOf(entry.seq) !== segment) {
            isValid = false;
            break;
          }
          this.#keep(entry, textCost(texts[j].json));
        }
        this.#lastSegment = texts;
      }
    } catch {
      isValid = false;
    }
    if (!isValid || this.sequence !== expected) await this.#reset(expected);
    else await this.#discard(segments);
  }

  async #reset(sequence) {
    this.epoch = createUuid();
    this.sequence = sequence;
    this.#clear();
    this.#isUsable = true;
    const marker = JSON.stringify({ epoch: this.epoch, start: sequence });
    await this.#files.write(JOURNAL_FOLDER, 'epoch.json', marker);
    const names = await this.#files.list(JOURNAL_FOLDER);
    for (let i = 0; i < names.length; i++) {
      const name = names[i];
      if (segmentNumber(name) >= 0) {
        await this.#files.remove(JOURNAL_FOLDER, name);
      }
    }
  }

  async #discard(segments) {
    const first = Math.max(1, Math.min(this.#earliest, this.sequence));
    const earliest = segmentOf(first);
    for (let i = 0; i < segments.length; i++) {
      const segment = segments[i];
      if (segment >= earliest) continue;
      await this.#files.remove(JOURNAL_FOLDER, segmentName(segment));
    }
  }

  #isOverLimit(item, now) {
    if (this.#items.size > this.#limit) return true;
    if (this.#size > this.#maxBytes) return true;
    return item.entry.time < now - this.#ageMs;
  }

  #keep(entry, bytes) {
    const item = new JournalItem(entry, bytes);
    this.sequence = entry.seq;
    this.#items.set(entry.seq, item);
    this.#size += item.bytes;
    const now = Date.now();
    for (const seq of this.#items.keys()) {
      const oldest = this.#items.get(seq);
      if (!this.#isOverLimit(oldest, now)) break;
      this.#items.delete(seq);
      this.#size -= oldest.bytes;
    }
  }

  #invalidate(seq) {
    this.#isUsable = false;
    this.sequence = seq;
    this.#clear();
    this.epoch = createUuid();
  }

  async append(entry) {
    await this.#loading;
    if (!isJournalEntry(entry) || entry.seq !== this.sequence + 1) {
      throw new Error('Out-of-order journal update');
    }
    // A large mutable delta is optional: readers fall back to the full state
    const maxEntryBytes = this.#maxBytes / 64;
    let json = JSON.stringify(entry);
    if (entry.delta !== undefined && textCost(json) > maxEntryBytes) {
      entry = { ...entry };
      delete entry.delta;
      json = JSON.stringify(entry);
    }
    const bytes = textCost(json);
    if (!this.#isUsable || bytes > maxEntryBytes) {
      await this.#reset(entry.seq);
      return;
    }
    const segment = segmentOf(entry.seq);
    const before = segmentOf(Math.max(1, this.#earliest));
    try {
      const isNewSegment = segment !== segmentOf(this.sequence);
      const previous = isNewSegment ? [] : this.#lastSegment;
      const texts = previous.concat([entryText(entry, json)]);
      const { epoch } = this;
      const checksum = await segmentChecksum(epoch, segment, texts);
      const text = segmentFile(epoch, texts, checksum);
      await this.#files.write(JOURNAL_FOLDER, segmentName(segment), text);
      this.#lastSegment = texts;
      this.#keep(entry, bytes);
      const after = segmentOf(Math.max(1, this.#earliest));
      for (let index = before; index < after; index++) {
        await this.#files.remove(JOURNAL_FOLDER, segmentName(index));
      }
    } catch (error) {
      this.#invalidate(entry.seq);
      throw error;
    }
  }

  async cursor() {
    await this.#loading;
    return this.#cursor();
  }

  #cursor() {
    return { epoch: this.epoch, seq: this.sequence };
  }

  #isStale(cursor) {
    if (!this.#isUsable || cursor?.epoch !== this.epoch) return true;
    const { seq } = cursor;
    if (!Number.isSafeInteger(seq) || seq < 0 || seq > this.sequence) {
      return true;
    }
    if (seq < this.#earliest - 1) return true;
    const first = this.#items.get(seq + 1)?.entry;
    return Boolean(first && first.time < Date.now() - this.#ageMs);
  }

  async changes(cursor, select, limit) {
    await this.#loading;
    const end = this.#cursor();
    if (this.#isStale(cursor)) {
      return { reset: true, cursor: end, entries: [], more: false };
    }
    const entries = [];
    let seq = cursor.seq;
    let pageBytes = 0;
    for (const item of this.#items.values()) {
      const { entry, bytes } = item;
      if (entry.seq <= seq) continue;
      if (select(entry)) {
        if (entries.length > 0 && pageBytes + bytes > PAGE_BYTES) break;
        entries.push(entry);
        pageBytes += bytes;
      }
      seq = entry.seq;
      if (entries.length >= limit) break;
    }
    const next = { epoch: end.epoch, seq };
    return { reset: false, cursor: next, entries, more: seq < end.seq };
  }

  async changedIds(fromSeq) {
    await this.#loading;
    const isComplete = !this.#isStale({ epoch: this.epoch, seq: fromSeq });
    if (!isComplete) return { complete: false, ids: [] };
    const ids = new Set();
    for (const item of this.#items.values()) {
      if (item.entry.seq > fromSeq) ids.add(item.entry.id);
    }
    return { complete: true, ids: Array.from(ids) };
  }
}

module.exports = { Journal };
