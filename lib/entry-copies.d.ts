import type {
  LogEntry,
  LogHead,
  LogOptions,
  LogPage,
  LogVerification,
} from './entries';

/**
 * Entries of a list another storage owns, as its `read` and `verify`
 * return them, with the head the caller trusts, from any sender. Up to
 * 2,048 entries in any order: a page and the skip paths that link it.
 */
export interface LogCopyPage {
  entries: readonly LogEntry[];
  head: LogHead;
}

export interface LogCopyStore {
  /** The trusted head, now stored. */
  readonly head: LogHead;
  /** Entries the copy did not hold before. */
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
  /** Ranges of the window the copy lacks, ascending. */
  readonly missing: LogRange[];
  readonly head: LogHead;
}

/**
 * A copy of a `log` entity in one scope that another storage owns, from
 * `storage.entryCopy()`. It keeps the entries it was given, with holes,
 * under the newest head it was given, all of one history. A list is either
 * own or a copy, decided by its first write: `append` on a copy and `store`
 * on an own list fail with `EINVALID`. Locking, encryption and grants are
 * as in `EntryLog`; nothing stays in memory between calls.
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
   * rewrote history (another head or entry at a stored position, or a link
   * to one with another hash), `ECONFLICT` for a head older than the
   * stored one, `EUNTRUSTED` for an entry that fails its hash, digest,
   * period or links, or a new head not linked to the stored one,
   * `ELIMIT` for content over 512 KiB. Each changes nothing. The same
   * entries again change nothing. `erased` is outside the hash: by
   * default an erased entry never touches a stored one and only links a
   * hole. With `erasures: true`, for pages of the
   * owner only, it erases the stored one or is stored erased; an erased
   * entry never gets content back. Needs `write`.
   */
  store(
    page: LogCopyPage,
    options?: LogOptions & { erasures?: boolean },
  ): Promise<LogCopyStore>;
  head(options?: LogOptions): Promise<LogHead>;
  /**
   * The same windows as `EntryLog.read`: the stored entries in them and
   * the ranges missing, to ask the owner for.
   */
  read(
    options?: LogOptions & { before?: number; after?: number; limit?: number },
  ): Promise<LogCopyRead>;
  /**
   * Up to `limit` stored entries (default 50, at most 1,024) before
   * position `before`, newest first, skipping holes.
   */
  scan(
    options?: LogOptions & { before?: number; limit?: number },
  ): Promise<LogPage>;
  /** A stored entry by its operation id; `null` when not stored. */
  find(operation: string, options?: LogOptions): Promise<LogEntry | null>;
  /**
   * Erases a stored entry here only. `ENOTFOUND` past the head or when the
   * copy does not hold it. Needs `delete`.
   */
  erase(seq: number, options?: LogOptions): Promise<boolean>;
  /**
   * Removes the stored entries of a range, which becomes a hole, and
   * returns how many went. The head stays. Needs `delete`.
   */
  drop(range: LogRange, options?: LogOptions): Promise<number>;
  /**
   * As `EntryLog.verify`; `ENOTFOUND` names the first entry of the path
   * the copy does not hold.
   */
  verify(
    options?: LogOptions & { from?: number; to?: number; hash?: string },
  ): Promise<LogVerification>;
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
