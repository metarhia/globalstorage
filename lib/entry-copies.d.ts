import type {
  EntryLog,
  EntryReplay,
  EntryValidation,
  LogEntry,
  LogHead,
  LogOptions,
  LogPage,
} from './entries';
import type { EntryProofLink } from './periods';

/**
 * Entries of a list another storage owns, as its `read` and `verify`
 * return them, with the head the caller trusts, from any sender. Up to
 * 2,048 entries in any order: a page and the skip paths that link it.
 */
export interface LogCopyPage {
  entries: readonly (LogEntry | EntryProofLink)[];
  head: LogHead;
}

export interface LogCopyStore {
  /** The trusted head, now stored. */
  readonly head: LogHead;
  /** Newly available entries, including filled links. Links alone add zero. */
  readonly added: number;
  /** Stored entries that lost their content: only with `erasures`. */
  readonly erased: number;
}

/** Positions from `first` to `last`, both included. */
export interface LogRange {
  readonly first: number;
  readonly last: number;
}

export interface LogCopySize {
  readonly files: number;
  readonly bytes: number;
}

export interface LogCopyRead {
  /** The stored entries of the asked window, ascending, with gaps. */
  readonly entries: LogEntry[];
  /** Holes and positions with only a proof link, ascending. */
  readonly missing: LogRange[];
  /**
   * Where the next window starts, past the entries and the holes of this
   * one: pass it as `before`, or as `after` when the window was asked with
   * `after`. Null at the end of the list.
   */
  readonly next: number | null;
  readonly head: LogHead;
}

/**
 * A copy of a `log` entity in one scope that another storage owns, from
 * `storage.entryCopy()`. It keeps the entries it was given, with holes,
 * under the newest head it was given, all of one history. A list is either
 * own or a copy, decided by its first write: `append` on a copy and `store`
 * on an own list fail with `EINVALID`. Locking, encryption and grants are
 * as in `EntryLog`; nothing stays in memory between calls. A copy of a
 * ledger refuses `erase` and `drop` with `EINVALID` and takes no erasures.
 */
export class EntryCopy {
  readonly entity: string;
  readonly scope: string;
  /**
   * Verifies and stores entries with the head the caller trusts. Each new
   * entry must be named by that head, by a link of a newer given entry
   * named itself, or by `prev` of the stored entry after it; the stored
   * entries next to it must link to it. A head past the stored one must
   * name the stored head through the given entries: a page down to it or
   * the skip path from the new head (a join). `EREWRITTEN` when the owner
   * rewrote history (another head, or another entry that is linked, at a
   * stored position, or a link to one with another hash), `ECONFLICT` for a head older than the
   * stored one, `EUNTRUSTED` for an entry that fails its hash, digest,
   * period or links, or a new head not linked to the stored one,
   * `ELIMIT` for content over 512 KiB. Each changes nothing. The same
   * entries again change nothing. Links keep positions until matching
   * entries arrive and never replace an entry. With `erasures: true` (false
   * by default) an erased entry replaces a stored entry or link, or fills a
   * hole. An erased entry never gets
   * content back. `erased` is outside the hash, so pass `erasures: true`
   * only for a page of the list's own node: without it an erased entry never
   * touches a stored one and only links a hole. Needs `write`.
   */
  store(
    page: LogCopyPage,
    options?: LogOptions & { erasures?: boolean },
  ): Promise<LogCopyStore>;
  head(options?: LogOptions): Promise<LogHead>;
  /**
   * The same windows as `EntryLog.read`: the stored entries in them and
   * the ranges missing, to ask the owner for. A window ends early like a
   * page of the owner, and `missing` with it.
   */
  read(
    options?: LogOptions & { before?: number; after?: number; limit?: number },
  ): Promise<LogCopyRead>;
  /**
   * Up to `limit` stored entries (default 50, at most 1,024) before
   * position `before`, newest first, skipping holes and proof links; fewer
   * when their contents take more than 8 MiB in memory.
   */
  scan(
    options?: LogOptions & { before?: number; limit?: number },
  ): Promise<LogPage>;
  /** A stored entry by operation id, null if absent or only a link. */
  find(operation: string, options?: LogOptions): Promise<LogEntry | null>;
  /** As `EntryLog.replay`; `ENOTFOUND` names the first entry not held. */
  replay(
    validate: EntryValidation,
    options?: LogOptions & { after?: number },
  ): Promise<EntryReplay>;
  /**
   * Erases a stored entry here only. `ENOTFOUND` past the head or when the
   * copy does not hold it. Needs `delete`.
   */
  erase(seq: number, options?: LogOptions): Promise<boolean>;
  /**
   * Removes entries and links in a range and counts the entries only.
   * The head stays. Needs `delete`.
   */
  drop(range: LogRange, options?: LogOptions): Promise<number>;
  /**
   * As `EntryLog.verify`. Stored links suffice with `links: true`.
   * Otherwise `ENOTFOUND` names the first missing entry.
   */
  verify: EntryLog['verify'];
  /** Files and bytes of the copy's folder, operation index included. */
  size(options?: LogOptions): Promise<LogCopySize>;
  /**
   * Deletes the whole copy: head, bitmaps, blocks and index; a later
   * `store` starts a new one. After a crash a half-removed copy reads as
   * empty. False when there was nothing. Refused on an own list. Needs
   * `delete`.
   */
  remove(options?: LogOptions): Promise<boolean>;
}
