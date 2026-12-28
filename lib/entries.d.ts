import type { Access, JSONSafe } from '../globalstorage';
import type { EntryProof, EntryProofLink } from './periods';

/**
 * An entry of a log. `hash` covers `seq`, `period`, `operation`, `digest`,
 * `prev` and `skip`; `digest` covers `salt` and `content`. An erased entry keeps its
 * position, period, operation, digests and links, with `salt: ''` and
 * `content: null`.
 */
export interface LogEntry {
  /** Position in the list, from 1. */
  readonly seq: number;
  /**
   * Start of the 5-minute UTC period (ms) in which this storage accepted
   * the entry. Never goes back within a storage.
   */
  readonly period: number;
  /** Hash of the previous entry, or the list's start for entry 1. */
  readonly prev: string;
  /** Hash of entry `skipOf(seq)`, or the list's start when that is 0. */
  readonly skip: string;
  /** Digest of salt and content. */
  readonly digest: string;
  readonly hash: string;
  /** The caller's operation id: one entry per id in a list. */
  readonly operation: string;
  /** 32 hex digits, `''` once erased. */
  readonly salt: string;
  readonly content: JSONSafe | null;
  readonly erased: boolean;
}

/** The newest entry; an empty list has `seq: 0` and the hash of its start. */
export interface LogHead {
  readonly seq: number;
  readonly hash: string;
  readonly period: number;
}

export interface LogAppend {
  /** A record id: a well-formed string of 1 to 1,024 UTF-8 bytes. */
  operation: string;
  content: JSONSafe;
}

export interface LogOptions {
  signal?: AbortSignal;
  /**
   * A grant on the log's entity and scope; record id rules grant nothing.
   * A list has no record for a grant's `filter` or `validate`: a grant
   * with either fails with `EACCESS`. Its revocation ends the call, and a
   * write asks the grant again in the record lock.
   */
  access?: Access;
}

export interface LogPage {
  /**
   * To go on, pass it as `before`, or as `after` when the page was asked
   * with `after`; null when nothing is left. A page can be shorter than its
   * `limit` and still have a next one.
   */
  readonly next: number | null;
  /** Ascending positions. */
  readonly entries: LogEntry[];
  readonly head: LogHead;
}

export interface EntryCheck {
  readonly valid: boolean;
  /** The first entry found invalid, 0 when valid. */
  readonly seq: number;
  readonly reason: string;
}

export interface LogVerification<
  Links extends boolean = false,
> extends EntryCheck {
  /** The path from the newest entry down, when valid. */
  readonly entries: (Links extends true ? EntryProofLink : LogEntry)[];
}

/**
 * A deterministic check of an entry against the entries up to `head`:
 * `{ operation, content }` on append, the stored entry on replay. A
 * checked append of a list of entries gets them all, in order, with the
 * head before the first. It throws to refuse.
 */
export type EntryValidation = (
  entry: LogAppend | LogEntry | LogAppend[],
  head: LogHead,
) => void | Promise<void>;

export interface EntryReplay {
  readonly valid: boolean;
  /** The refused entry, 0 when valid. */
  readonly seq: number;
  /** What `validate` threw, null when valid. */
  readonly error: unknown;
  /** The head after the last entry that passed. */
  readonly head: LogHead;
}

/**
 * The entries of a `log` entity in one scope, from `storage.entryLog()`.
 * Every call runs under the storage's record lock: appends and erasures
 * serialize with record writes. Entries of an encrypted log wait for
 * unlock like encrypted records.
 */
export class EntryLog {
  readonly entity: string;
  readonly scope: string;
  /**
   * Appends 1 to 1,024 entries atomically. An operation id the list holds,
   * or one repeated in the call, appends nothing: the stored entry is
   * returned in its place. Appends that wait for the record lock together
   * share one commit, on one list or many; the calls to one list follow
   * in call order, each gets its own result with the head after its
   * entries, and a crash loses only calls that got none. An error in one
   * list fails only the calls to it. A `signal` that aborts before the
   * commit starts takes the call out of it. Content over 512 KiB, as
   * canonical JSON, fails with `ELIMIT`. Needs `write`. A change list
   * refuses it with `EINVALID`: only commits of records write it.
   *
   * With `head` the call appends 1 to 16 entries alone, all or none
   * (RangeError for more). A ledger or a call with `validate` requires
   * `head` (TypeError without it). A different head gives `EPRIOR`.
   * `validate(entries, head)` runs once before the record lock with
   * `{ operation, content }`, as an array when `items` is one, and the
   * head they follow. The lock protects the final check of the operations
   * and the original head. An error from `validate` refuses the call and
   * reaches the caller. When the list holds every operation of the call
   * their stored entries return before either check, so a retry that
   * keeps its operations is stored once; when it holds only some,
   * `ECONFLICT` and nothing is written.
   */
  append(
    items: LogAppend | readonly LogAppend[],
    options?: LogOptions &
      (
        | { head?: never; validate?: never }
        | { head: { seq: number; hash: string }; validate?: EntryValidation }
      ),
  ): Promise<{ entries: LogEntry[]; appended: number; head: LogHead }>;
  /**
   * Calls `validate(entry, head)` for each entry after `after` (default 0)
   * up to the head at the start, in order, with the head before the entry,
   * as `append` calls it. The first error it throws ends the replay:
   * `valid` false with the entry's `seq`, the error and the head before it.
   * Needs `read`.
   */
  replay(
    validate: EntryValidation,
    options?: LogOptions & { after?: number },
  ): Promise<EntryReplay>;
  head(options?: LogOptions): Promise<LogHead>;
  /**
   * The newest `limit` entries (default 50, at most 1,024), those before
   * position `before`, or those after position `after`. Each page is
   * checked by its links and by the link of the entry after it. It ends
   * early, with one entry at least, when the contents take more than 8 MiB
   * in memory.
   */
  read(
    options?: LogOptions & { before?: number; after?: number; limit?: number },
  ): Promise<LogPage>;
  find(operation: string, options?: LogOptions): Promise<LogEntry | null>;
  /**
   * Removes the content of one entry and keeps everything its neighbours
   * link to. `mark` is the position of the later entry that asks for the
   * erasure: the application's signed mark, kept in place of the content.
   * With period hashes, an entry is `'marked'`: it keeps its content until
   * the first close an hour after the 5-minute step of the call, once a
   * record covers the entry's period, and `restore()` takes the mark back
   * until then. A call in a later step keeps the earlier hour. A change
   * list or a ledger refuses it with `EINVALID`. `'erased'` also when it was erased
   * before; `ENOTFOUND` past the head. Needs `delete`.
   */
  erase(
    seq: number,
    options: LogOptions & { mark: number },
  ): Promise<'erased' | 'marked'>;
  /** Takes back a mark before its erasure is due; false without one. */
  restore(seq: number, options?: LogOptions): Promise<boolean>;
  /**
   * The node time in ms until which `restore()` takes the erasure back,
   * null when the entry has no mark; later when no record covers the
   * entry's period by then. Needs `read`.
   */
  restoreUntil(seq: number, options?: LogOptions): Promise<number | null>;
  /**
   * A proof of the entry by the newest closed period, for
   * `verifyEntryProof()`, or by the record `record` that pinned the list.
   * `ENOTFOUND` for an entry appended after it, or a record that did not
   * pin the list. `EINVALID` in a storage without period hashes. Needs
   * `read`.
   */
  prove(
    seq: number,
    options?: LogOptions & { record?: number },
  ): Promise<EntryProof>;
  /**
   * The record that closes the open period, or the newest one when none
   * does, keeps a proof of the list for `prove(seq, { record })`, so a
   * reader checks an entry by the period that decides it. A ledger pins
   * each period it has entries in. Returns the period. Needs `write`.
   */
  pin(options?: LogOptions): Promise<number>;
  /**
   * Checks the path through skip links from the head, or from `from` with
   * its trusted `hash`, down to `to` (default 1). With `links: true` every
   * position, including both ends, gives only an `EntryProofLink`. The
   * check then skips decryption, authentication tags and content digests.
   */
  verify<Links extends boolean = false>(
    options?: LogOptions & {
      from?: number;
      to?: number;
      hash?: string;
      links?: Links;
    },
  ): Promise<LogVerification<Links>>;
}

/** The position the skip link of entry `seq` names; 0 is the list's start. */
export function skipOf(seq: number): number;

/** Positions from `from` down to `to`, each linked by the one before it. */
export function entryPath(from: number, to: number): number[];

/**
 * Checks a page or skip path of entries and proof links, including any
 * supplied content against its digest. Checks the newest entry against
 * `hash` when given, and the list's start when `entity` and `scope` are
 * given, with the `node` that orders the list (default '').
 */
export function verifyEntries(
  entries: readonly (LogEntry | EntryProofLink)[],
  options?: { hash?: string; entity?: string; scope?: string; node?: string },
): Promise<EntryCheck>;
