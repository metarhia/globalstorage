'use strict';

const { createUuid, isUuid, isRecordId } = require('./format.js');
const { isPlainObject, isNatural } = require('./format.js');
const { canonical, canonicalItem, digestText } = require('./format.js');
const { textCost, codedError } = require('./format.js');
const { readJsonState, writeJsonState } = require('./fsi-common.js');

const JOURNAL_FOLDER = 'journal';
const JOURNAL_DOMAIN = 'gs:journal:1';
const SEGMENT_ENTRIES = 64;
const JOURNAL_READ_BATCH = 16;
const PAGE_BYTES = 1024 * 1024;
const JOURNAL_DEFAULTS = {
  journalEntries: 2048,
  journalAgeMs: 7 * 86400000,
  journalBytes: 16 * 1024 * 1024,
};

const segmentOf = (seq) => Math.floor((seq - 1) / SEGMENT_ENTRIES);

const segmentName = (segment) => `changes-${segment}.json`;

// The first entry establishes the segment. The last seals it in place.
// Intermediate writes reuse one file per position across segments. Only
// an entry matching the current epoch and exact sequence can fill a slot.
const tailName = (seq) => `changes-tail-${(seq - 1) % SEGMENT_ENTRIES}.json`;

const segmentNumber = (name) => {
  const match = /^changes-(0|[1-9]\d*)\.json$/.exec(name);
  const segment = match ? Number(match[1]) : -1;
  return Number.isSafeInteger(segment) ? segment : -1;
};

// A segment keeps each entry's canonical and JSON text, so an append
// serializes only its own entry
const entryText = (entry, json) => ({
  canonical: canonicalItem(entry, 2),
  json: json ?? JSON.stringify(entry),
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
  isNatural(entry.time) &&
  isRecordId(entry.id) &&
  typeof entry.entity === 'string' &&
  typeof entry.scope === 'string' &&
  typeof entry.strategy === 'string' &&
  typeof entry.kind === 'string' &&
  typeof entry.deleted === 'boolean' &&
  typeof entry.local === 'boolean';

class Journal {
  #files = null;
  #limit = 0;
  #ageMs = 0;
  #maxBytes = 0;
  #items = new Map();
  #lastSegment = [];
  #size = 0;
  #loading = null;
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

  // Entries kept: a reader behind by more of them has to start again
  get retained() {
    return this.sequence - this.#earliest + 1;
  }

  #clear() {
    this.#items.clear();
    this.#lastSegment = [];
    this.#size = 0;
  }

  async #readPart(segment, seq = 0) {
    const name = seq ? tailName(seq) : segmentName(segment);
    const part = await readJsonState(this.#files, JOURNAL_FOLDER, name);
    if (part?.epoch !== this.epoch) return null;
    const { entries, checksum } = part;
    if (
      !Array.isArray(entries) ||
      entries.length === 0 ||
      entries.length > SEGMENT_ENTRIES ||
      !entries.every(isJournalEntry)
    ) {
      throw codedError('ECORRUPT', 'Invalid journal entries');
    }
    if (seq) {
      if (segmentOf(entries[0].seq) < segment) return null;
      if (entries.length !== 1 || entries[0].seq !== seq) {
        throw codedError('ECORRUPT', 'Invalid journal tail');
      }
    }
    let texts;
    try {
      texts = entries.map((entry) => entryText(entry));
    } catch (cause) {
      throw codedError('ECORRUPT', 'Invalid journal content', { cause });
    }
    const hash = await segmentChecksum(this.epoch, segment, texts);
    if (checksum !== hash) {
      throw codedError('ECORRUPT', 'Journal checksum mismatch');
    }
    return { entries, texts };
  }

  // Only the newest segment may be unfinished. Read through the expected
  // entry and one more slot to detect a journal ahead of the record.
  async #readSegment(segment, expected) {
    const part = await this.#readPart(segment);
    if (!part || segment !== segmentOf(expected)) return part;
    const end = Math.min(expected + 1, (segment + 1) * SEGMENT_ENTRIES - 1);
    const lastSeq = part.entries.at(-1).seq;
    if (segmentOf(lastSeq) !== segment) {
      throw codedError('ECORRUPT', 'Invalid journal segment');
    }
    for (let seq = lastSeq + 1; seq <= end; seq += JOURNAL_READ_BATCH) {
      const reads = [];
      const last = Math.min(end, seq + JOURNAL_READ_BATCH - 1);
      for (let n = seq; n <= last; n++) {
        reads.push(this.#readPart(segment, n));
      }
      const slots = await Promise.all(reads);
      for (const slot of slots) {
        if (!slot) continue;
        part.entries.push(slot.entries[0]);
        part.texts.push(slot.texts[0]);
      }
    }
    return part;
  }

  async #restore(segments, expected) {
    const marker = await readJsonState(
      this.#files,
      JOURNAL_FOLDER,
      'epoch.json',
    );
    const { epoch, start } = marker ?? {};
    if (!isUuid(epoch) || !isNatural(start) || start > expected) return false;
    this.epoch = epoch;
    this.sequence = start;
    const oldest = segmentOf(Math.max(1, expected - this.#limit + 1));
    const retained = segments.filter((segment) => segment >= oldest);
    for (let i = 0; i < retained.length; i += JOURNAL_READ_BATCH) {
      const batch = retained.slice(i, i + JOURNAL_READ_BATCH);
      const loaded = await Promise.all(
        batch.map((segment) => this.#readSegment(segment, expected)),
      );
      for (let j = 0; j < batch.length; j++) {
        if (!loaded[j]) continue;
        const { entries, texts } = loaded[j];
        const segment = batch[j];
        // Retention may remove earlier segments, but not a gap inside one.
        if (this.#lastSegment.length === 0) {
          this.sequence = Math.max(start, segment * SEGMENT_ENTRIES);
        }
        for (let k = 0; k < entries.length; k++) {
          const entry = entries[k];
          if (
            entry.seq !== this.sequence + 1 ||
            segmentOf(entry.seq) !== segment
          ) {
            return false;
          }
          this.#keep(entry, textCost(texts[k].json));
        }
        this.#lastSegment = texts;
      }
    }
    return this.sequence === expected;
  }

  async #load(expected) {
    const names = await this.#files.list(JOURNAL_FOLDER);
    const segments = names.map(segmentNumber).filter((n) => n >= 0);
    segments.sort((a, b) => a - b);
    let valid = false;
    try {
      valid = await this.#restore(segments, expected);
    } catch (error) {
      if (error.code !== 'ECORRUPT') throw error;
    }
    if (!valid) await this.#reset(expected);
    else await this.#discard(segments);
  }

  // The old marker goes first and the new one last: on a full disk only the
  // last step needs space, after the old segments freed it, and a crash
  // between the steps leaves no marker, so the next open resets again
  async #reset(sequence) {
    this.epoch = createUuid();
    this.sequence = sequence;
    this.#clear();
    await this.#files.remove(JOURNAL_FOLDER, 'epoch.json');
    const names = await this.#files.list(JOURNAL_FOLDER);
    for (let i = 0; i < names.length; i++) {
      const name = names[i];
      if (segmentNumber(name) >= 0 || /^changes-tail-\d+\.json$/.test(name)) {
        await this.#files.remove(JOURNAL_FOLDER, name);
      }
    }
    const marker = { epoch: this.epoch, start: sequence };
    await writeJsonState(this.#files, JOURNAL_FOLDER, 'epoch.json', marker);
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
    const item = { entry, bytes };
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

  async append(entry) {
    await this.#loading;
    if (!isJournalEntry(entry) || entry.seq !== this.sequence + 1) {
      throw codedError('ECONFLICT', 'Out-of-order journal update');
    }
    // A large mutable delta is optional: readers fall back to the full state
    const maxEntryBytes = this.#maxBytes / SEGMENT_ENTRIES;
    let json = JSON.stringify(entry);
    if (entry.delta !== undefined && textCost(json) > maxEntryBytes) {
      entry = { ...entry };
      delete entry.delta;
      json = JSON.stringify(entry);
    }
    const bytes = textCost(json);
    if (bytes > maxEntryBytes) {
      await this.#reset(entry.seq);
      return;
    }
    // A failed append fails the commit, and storage reloads the journal
    // from its files before the next read or write
    const segment = segmentOf(entry.seq);
    const before = segmentOf(Math.max(1, this.#earliest));
    const isNewSegment = segment !== segmentOf(this.sequence);
    const previous = isNewSegment ? [] : this.#lastSegment;
    const item = entryText(entry, json);
    const tail = previous.length > 0 && entry.seq % SEGMENT_ENTRIES !== 0;
    const texts = tail ? [item] : previous.concat([item]);
    const name = tail ? tailName(entry.seq) : segmentName(segment);
    const { epoch } = this;
    const checksum = await segmentChecksum(epoch, segment, texts);
    const text = segmentFile(epoch, texts, checksum);
    await this.#files.write(JOURNAL_FOLDER, name, text);
    if (tail) previous.push(item);
    else this.#lastSegment = texts;
    this.#keep(entry, bytes);
    const after = segmentOf(Math.max(1, this.#earliest));
    for (let index = before; index < after; index++) {
      await this.#files.remove(JOURNAL_FOLDER, segmentName(index));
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
    if (cursor?.epoch !== this.epoch) return true;
    const { seq } = cursor;
    if (!isNatural(seq) || seq > this.sequence) return true;
    if (seq < this.#earliest - 1) return true;
    const first = this.#items.get(seq + 1)?.entry;
    return Boolean(first && first.time < Date.now() - this.#ageMs);
  }

  // Every entry after `seq` in the journal of `epoch`, or null when the
  // journal no longer keeps all of them
  async since(epoch, seq) {
    await this.#loading;
    if (epoch !== this.epoch || !isNatural(seq)) return null;
    if (seq > this.sequence || seq < this.#earliest - 1) return null;
    const entries = [];
    for (let next = seq + 1; next <= this.sequence; next++) {
      entries.push(this.#items.get(next).entry);
    }
    return entries;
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
    // Retention only removes a prefix. A valid cursor can seek directly.
    while (seq < end.seq) {
      const { entry, bytes } = this.#items.get(seq + 1);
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
}

module.exports = { Journal };
