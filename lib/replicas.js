'use strict';

const { isPlainObject, isIntegerInRange } = require('metautil');

const { codedError, digest, isDigest, isNatural } = require('./format.js');
const { jsonStem, compareText } = require('./format.js');
const { readJsonOrNull, writeJsonState } = require('./fsi-common.js');

// A client acks the journal cursor it presents to an export. An uplink
// acks this replica's pushes. Memory is authoritative. Files only
// keep older acks after a crash, which means less compaction
const PROGRESS_FOLDER = 'replicas';
const MARKS_FILE = 'marks.json';
const PROGRESS_FORMAT = 1;
const PROGRESS_KINDS = ['client', 'uplink'];
// An uplink entry is named like its peer file, a client entry by a digest
const UPLINK_KEY = /^[0-9a-f]{40}$/;
const kindOfKey = (key) => {
  if (UPLINK_KEY.test(key)) return 'uplink';
  return isDigest(key) ? 'client' : null;
};
const MAX_PROGRESS = 4096;
// One replica's selections never crowd out others
const MAX_REPLICA_ENTRIES = 16;
const MAX_LABEL = 256;
const SEQ_SAVE_MS = 60000;
const MARK_INTERVAL = 3600000;
const DEFAULT_ABSENCE = 30 * 86400000;

const checkAbsence = (absence = DEFAULT_ABSENCE) => {
  if (!isIntegerInRange(absence, 1)) {
    throw new RangeError('Invalid absence interval');
  }
  return absence;
};

const isProgressEntry = (entry) =>
  isPlainObject(entry) &&
  entry.format === PROGRESS_FORMAT &&
  PROGRESS_KINDS.includes(entry.kind) &&
  typeof entry.replica === 'string' &&
  entry.replica.length > 0 &&
  entry.replica.length <= MAX_LABEL &&
  isNatural(entry.seq) &&
  isNatural(entry.acked) &&
  isNatural(entry.seen);

const isMarks = (state) =>
  isPlainObject(state) &&
  state.format === PROGRESS_FORMAT &&
  Array.isArray(state.marks) &&
  state.marks.every(
    (mark, i, marks) =>
      Array.isArray(mark) &&
      mark.length === 2 &&
      isNatural(mark[0]) &&
      isNatural(mark[1]) &&
      (i === 0 || (mark[0] > marks[i - 1][0] && mark[1] >= marks[i - 1][1])),
  );

const progressError = (name) =>
  codedError('ECORRUPT', `Invalid replica progress: ${name}`);

// The entry of one client replica and selection of a grant
const clientKey = (replica, selection) =>
  digest('gs:replica:1', ['client', replica, selection]);

class ReplicaProgress {
  #files = null;
  #absence = DEFAULT_ABSENCE;
  #entries = new Map();
  #saved = new Map();
  #marks = [];
  #queue = Promise.resolve();

  constructor(files, absence) {
    this.#files = files;
    this.#absence = absence;
  }

  get absence() {
    return this.#absence;
  }

  // Damaged files never fail the storage, and each is returned as an
  // ECORRUPT error. A lost client entry or mark costs only compaction and
  // mergeability, so a malformed client entry is removed and malformed
  // marks count as none. A malformed uplink entry becomes one at seq 0, so
  // unsent changes stay unsettled until the uplink acks them again.
  // Loading stops at the table size
  async load() {
    const files = this.#files;
    const problems = [];
    const names = await files.list(PROGRESS_FOLDER);
    for (const name of names.sort()) {
      if (this.#entries.size === MAX_PROGRESS) break;
      if (name === MARKS_FILE) continue;
      const key = jsonStem(name);
      const kind = kindOfKey(key);
      if (kind === null) continue;
      let entry = await readJsonOrNull(files, PROGRESS_FOLDER, name);
      if (!isProgressEntry(entry) || entry.kind !== kind) {
        problems.push(progressError(name));
        if (kind === 'client') {
          await this.#enqueue(() => files.remove(PROGRESS_FOLDER, name));
          continue;
        }
        const now = Date.now();
        const replica = key;
        entry = { format: PROGRESS_FORMAT, kind, replica, seq: 0 };
        Object.assign(entry, { acked: now, seen: now });
        const safe = { ...entry };
        await this.#enqueue(() =>
          writeJsonState(files, PROGRESS_FOLDER, name, safe),
        );
      }
      this.#entries.set(key, entry);
      this.#saved.set(key, { seq: entry.seq, acked: entry.acked });
    }
    const state = await readJsonOrNull(files, PROGRESS_FOLDER, MARKS_FILE);
    if (state === undefined) return problems;
    if (!isMarks(state)) {
      problems.push(progressError(MARKS_FILE));
      return problems;
    }
    // Pruning keeps the marks within absence and one before it; a shorter
    // absence than the marks were kept for drops the oldest
    const limit = Math.ceil(this.#absence / MARK_INTERVAL) + 2;
    this.#marks = state.marks.slice(-limit);
    return problems;
  }

  // Writes run one at a time, each in its own ownership boundary
  #enqueue(write) {
    const task = this.#queue.then(() => this.#files.protect(write));
    this.#queue = task.catch(() => {});
    return task;
  }

  #save(key) {
    const entry = this.#entries.get(key);
    if (!entry) return Promise.resolve();
    this.#saved.set(key, { seq: entry.seq, acked: entry.acked });
    const text = { ...entry };
    const name = `${key}.json`;
    return this.#enqueue(() =>
      writeJsonState(this.#files, PROGRESS_FOLDER, name, text),
    );
  }

  #remove(key) {
    this.#entries.delete(key);
    this.#saved.delete(key);
    const name = `${key}.json`;
    return this.#enqueue(() => this.#files.remove(PROGRESS_FOLDER, name));
  }

  // The entry of the kind acked longest ago, null without one
  #oldest(kind) {
    let oldest = null;
    let oldestAcked = Infinity;
    for (const [key, entry] of this.#entries) {
      if (entry.kind === kind && entry.acked < oldestAcked) {
        oldest = key;
        oldestAcked = entry.acked;
      }
    }
    return oldest;
  }

  // A full table drops the client entry acked longest ago: that replica is
  // absent. Clients never displace an uplink, whose entry keeps unsent
  // changes unsettled
  async #admit(kind, replica) {
    if (kind === 'client') {
      let count = 0;
      for (const entry of this.#entries.values()) {
        if (entry.kind === 'client' && entry.replica === replica) count++;
      }
      if (count >= MAX_REPLICA_ENTRIES) return false;
    }
    if (this.#entries.size < MAX_PROGRESS) return true;
    const isUplink = kind === 'uplink';
    const oldest =
      this.#oldest('client') ?? (isUplink ? this.#oldest('uplink') : null);
    if (oldest === null) return false;
    await this.#remove(oldest);
    return true;
  }

  // Records `seq` as acknowledged, never lowering it for the same replica: a
  // reset does, and another uplink in the place of the earlier starts anew
  async ack(key, kind, replica, seq, now = Date.now()) {
    const known = this.#entries.get(key);
    if (!known) {
      const admitted = await this.#admit(kind, replica);
      if (!admitted) return false;
      if (this.#entries.has(key)) return this.ack(key, kind, replica, seq, now);
      const entry = { format: PROGRESS_FORMAT, kind, replica, seq };
      Object.assign(entry, { acked: now, seen: now });
      this.#entries.set(key, entry);
      await this.#save(key);
      return true;
    }
    const isOther = known.replica !== replica;
    known.seq = isOther ? seq : Math.max(known.seq, seq);
    known.replica = replica;
    known.acked = Math.max(known.acked, now);
    const saved = this.#saved.get(key);
    const moved = known.seq > saved.seq && now - saved.acked >= SEQ_SAVE_MS;
    const isOld = known.acked - saved.acked >= MARK_INTERVAL;
    if (moved || isOld || isOther) await this.#save(key);
    return true;
  }

  // Writes a position that `ack` keeps in memory for up to a minute
  async flush(key) {
    const seq = this.#entries.get(key)?.seq;
    if (seq === undefined || seq === this.#saved.get(key).seq) return;
    await this.#save(key);
  }

  async reset(key) {
    const entry = this.#entries.get(key);
    if (!entry) return;
    // Written again also at 0: an earlier write of it may have failed
    entry.seq = 0;
    await this.#save(key);
  }

  async forget(key) {
    if (!this.#entries.has(key)) return false;
    await this.#remove(key);
    return true;
  }

  entry(key) {
    const entry = this.#entries.get(key);
    return entry ? { ...entry } : null;
  }

  // Hourly marks of this storage's sequence: `seqAt` answers where it was
  async mark(sequence, now = Date.now()) {
    const marks = this.#marks;
    const last = marks.at(-1);
    if (last && (now - last[0] < MARK_INTERVAL || sequence <= last[1])) return;
    marks.push([now, sequence]);
    const floor = now - this.#absence;
    let keep = 0;
    for (let i = 0; i < marks.length; i++) if (marks[i][0] <= floor) keep = i;
    if (keep > 0) marks.splice(0, keep);
    const state = { format: PROGRESS_FORMAT, marks: marks.slice() };
    await this.#enqueue(() =>
      writeJsonState(this.#files, PROGRESS_FOLDER, MARKS_FILE, state),
    );
  }

  seqAt(time) {
    let seq = 0;
    for (const [at, value] of this.#marks) {
      if (at > time) break;
      seq = value;
    }
    return seq;
  }

  // Live: acked within `absence`, and past where this storage was then
  isLive(entry, now = Date.now()) {
    const since = now - this.#absence;
    return entry.acked >= since && entry.seq >= this.seqAt(since);
  }

  // Every live replica holds `seq`, and an uplink holds it when one is known
  settled(seq, now = Date.now()) {
    let hasUplink = false;
    let isSent = false;
    for (const entry of this.#entries.values()) {
      if (entry.kind === 'uplink') {
        hasUplink = true;
        if (entry.seq >= seq) isSent = true;
      }
      if (entry.seq < seq && this.isLive(entry, now)) return false;
    }
    return !hasUplink || isSent;
  }

  list(now = Date.now()) {
    const items = [];
    for (const [key, entry] of this.#entries) {
      const { kind, replica, seq, acked } = entry;
      const live = this.isLive(entry, now);
      items.push({ key, kind, replica, seq, acked, live });
    }
    return items.sort((a, b) => compareText(a.key, b.key));
  }

  // Pending writes end before the storage closes its files
  drain() {
    return this.#queue;
  }
}

module.exports = {
  ReplicaProgress,
  checkAbsence,
  clientKey,
};
