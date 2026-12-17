import type { Access, JSONSafe } from '../globalstorage';
import type { EntryProof } from './periods';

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
   * Start of the UTC period (ms) in which this storage accepted the entry:
   * 5 minutes, or the base level of its period hashes. Never goes back
   * within a storage.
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
  /** A grant on the log's entity and scope; record id rules grant nothing. */
  access?: Access;
}

export interface LogPage {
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

export interface LogVerification extends EntryCheck {
  /** The path from the newest entry down, when valid. */
  readonly entries: LogEntry[];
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
   * canonical JSON, fails with `ELIMIT`. Needs `write`.
   */
  append(
    items: LogAppend | readonly LogAppend[],
    options?: LogOptions,
  ): Promise<{ entries: LogEntry[]; appended: number; head: LogHead }>;
  head(options?: LogOptions): Promise<LogHead>;
  /**
   * The newest `limit` entries (default 50, at most 1,024), those before
   * position `before`, or those after position `after`. Each page is
   * checked by its links and by the link of the entry after it.
   */
  read(
    options?: LogOptions & { before?: number; after?: number; limit?: number },
  ): Promise<LogPage>;
  find(operation: string, options?: LogOptions): Promise<LogEntry | null>;
  /**
   * Removes the content of one entry and keeps everything its neighbours
   * link to. `mark` is the position of the later entry that asks for the
   * erasure: the application's signed mark, kept in place of the content.
   * With period hashes, an entry whose hour is not closed yet (the `hour`
   * level, or the nearest level the node produces) is `'marked'`: it keeps
   * its content until the close of that hour erases it, and `restore()`
   * takes the mark back until then.
   * `'erased'` also when it was erased before; `ENOTFOUND` past the head.
   * Needs `delete`.
   */
  erase(
    seq: number,
    options: LogOptions & { mark: number },
  ): Promise<'erased' | 'marked'>;
  /** Takes back a mark before its hour is closed; false without one. */
  restore(seq: number, options?: LogOptions): Promise<boolean>;
  /**
   * A proof of the entry by the newest closed period, for
   * `verifyEntryProof()`. `ENOTFOUND` for an entry appended after it.
   * `EINVALID` in a storage without period hashes. Needs `read`.
   */
  prove(seq: number, options?: LogOptions): Promise<EntryProof>;
  /**
   * Checks the path through skip links from the head, or from `from` with
   * its trusted `hash`, down to `to` (default 1): about 2 log2(n) entries.
   */
  verify(
    options?: LogOptions & { from?: number; to?: number; hash?: string },
  ): Promise<LogVerification>;
}

/** The position the skip link of entry `seq` names; 0 is the list's start. */
export function skipOf(seq: number): number;

/** Positions from `from` down to `to`, each linked by the one before it. */
export function entryPath(from: number, to: number): number[];

/**
 * Checks entries linked newest to oldest: a page or a path through skip
 * links, with the newest one's trusted `hash` when given, and the list's
 * start when `entity` and `scope` are given.
 */
export function verifyEntries(
  entries: readonly LogEntry[],
  options?: { hash?: string; entity?: string; scope?: string },
): Promise<EntryCheck>;
