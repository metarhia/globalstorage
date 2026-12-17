import type { KeySigner, Signer } from './chain';
import type { LogEntry } from './entries';
import type { PublicKeyHistory } from './keys';

type Awaitable<T> = T | Promise<T>;

/**
 * A level of period hashes: a fixed length in `ms` aligned to the Unix
 * epoch, or a number of UTC `months` aligned to year 0. Each level holds
 * whole periods of the one before it.
 */
export interface PeriodTableLevel {
  readonly name: string;
  readonly ms: number;
  readonly months: number;
}

/** 5 minutes, hour, day, month and year. */
export const PERIOD_TABLE: readonly PeriodTableLevel[];

/** Start (ms) of the UTC period of `level` that holds `timeMs`. */
export function periodStart(level: PeriodTableLevel, timeMs: number): number;
export function periodEnd(level: PeriodTableLevel, start: number): number;

/** What a node says about one period; the same form at every level. */
export interface PeriodRecordBody {
  node: string;
  level: string;
  start: number;
  /** Hash of the newest earlier record of this level, null for the first. */
  previous: string | null;
  /**
   * RFC 9162 root. The base level: over the newest entry of every list of
   * the node up to this period, one leaf `['list:' + slot, hash]` per list
   * in the order lists entered the periods. A larger level: over the
   * records it merged, one leaf `['period', periodHash(record)]` each.
   */
  root: string;
  /** Leaves under `root`. */
  count: number;
  /**
   * Version of the node's signing key that signed this record, as
   * `verifyKeyHistory` knows it; covered by `periodHash`.
   */
  signerVersion: number;
}

export interface PeriodRecord extends PeriodRecordBody {
  /** ECDSA P-256 signature of `periodHash()` in the domain `gs:period:1`. */
  signature: string;
}

/** The digest that signs and links a record: all fields but `signature`. */
export function periodHash(record: PeriodRecordBody): Promise<string>;

/**
 * A public key, or a lookup of the key of a record's node and
 * `signerVersion`, such as `verifyKeyHistory(...).publicKey`. The checks
 * pass the end of the record's period by their table of levels. Null for
 * a version it does not know, false for one replaced before the period
 * ended.
 */
export type PeriodKey =
  | CryptoKey
  | ((
      record: PeriodRecord,
      end: number,
    ) => Awaitable<CryptoKey | null | false>);

/**
 * A record of a level that `levels` (default `PERIOD_TABLE`) does not
 * have is refused; pass the node's table.
 */
export function verifyPeriodRecord(
  record: unknown,
  publicKey: PeriodKey,
  options?: { levels?: readonly Partial<PeriodTableLevel>[] },
): Promise<boolean>;

/** An entry without its content: what links and hashes cover. */
export interface EntryProofLink {
  seq: number;
  period: number;
  /** The entry's operation id: its hash covers it. */
  operation: string;
  prev: string;
  skip: string;
  digest: string;
  hash: string;
}

/**
 * The inclusion path of one leaf: the list's newest entry in the first
 * step, the record of the step before in each later step.
 */
export interface EntryProofStep {
  index: number;
  path: string[];
  record: PeriodRecordBody | PeriodRecord;
}

export interface EntryProof {
  entity: string;
  scope: string;
  /**
   * The newest entry of the list in the first record's period, then each
   * entry its links name, down to the proven entry.
   */
  entries: EntryProofLink[];
  /** The last step's record is one the node keeps and signed. */
  steps: EntryProofStep[];
}

export interface EntryProofCheck {
  valid: boolean;
  reason: string;
  /** The record the proof ends in. */
  record: PeriodRecordBody | PeriodRecord | null;
  /**
   * `entry` when the given entry carried its content and that content
   * makes its digest; `link` when only the entry's position, hash and
   * digest are proven: for a link, an erased entry or no entry. Null when
   * the proof is refused.
   */
  proven: 'entry' | 'link' | null;
}

/**
 * Checks a proof without a storage. The last record must equal `trusted`
 * or carry a valid signature of `publicKey`; `entry` must be the proven
 * one. A `LogEntry` that is not erased has its content checked against its
 * digest. A caller that passes a link, and shows content it got elsewhere,
 * checks that content itself, as `verifyEntries` does: the proof covers
 * the digest, not the content.
 */
export function verifyEntryProof(
  proof: unknown,
  options?: {
    entry?: LogEntry | EntryProofLink;
    trusted?: PeriodRecordBody;
    publicKey?: PeriodKey;
    /** The node's table; a signed last record must be of one of its levels. */
    levels?: readonly Partial<PeriodTableLevel>[];
  },
): Promise<EntryProofCheck>;

export interface PeriodComparison {
  /**
   * `same` or `extends` accept the node's records. `conflict` names a
   * kept record the node now contradicts, `rollback` one newer than all
   * it gives, `unverifiable` a record or children that fail their check;
   * `Unknown key version` asks for the node's newer key history.
   */
  status: 'same' | 'extends' | 'conflict' | 'rollback' | 'unverifiable';
  record: PeriodRecordBody | PeriodRecord | null;
  reason: string;
}

/**
 * Records a client kept against the node's `records()` now. Each kept
 * record must be there unchanged or be merged into a larger one; with
 * `children` the merge is followed down through the bodies the node keeps.
 *
 * Every received record and body must be of the node of the kept records
 * (of the first received one when nothing is kept). A node gives every
 * record of a level from the oldest it keeps on, so each received record
 * names the one before it as `previous`, and so does each body of a merged
 * record that the walk reads. A level whose oldest record names no record
 * before it must not have a kept record older than that one. Unchecked
 * stay the `previous` of the oldest received record of each level and of
 * the first body of each merged record: the record they name is merged or
 * pruned, and the client sees it only when it kept it.
 */
export function comparePeriodRecords(
  kept: readonly PeriodRecord[],
  received: readonly PeriodRecord[],
  options: {
    publicKey: PeriodKey;
    levels?: readonly Partial<PeriodTableLevel>[];
    children?: (record: PeriodRecord) => Awaitable<PeriodRecordBody[] | null>;
  },
): Promise<PeriodComparison>;

export interface PeriodOptions {
  /** The node that signs the records; default: the storage's replica id. */
  node?: string;
  /**
   * Default: the storage signer. A key store signer without `version`
   * signs each record with the newest version of its key.
   */
  signer?: Signer | KeySigner;
  /** Default `PERIOD_TABLE`; levels may be added below and above. */
  levels?: readonly { name: string; ms?: number; months?: number }[];
  /** The smallest level the node produces: entries take its periods. */
  from?: string;
  /** The largest level the node produces; it is never merged. */
  to?: string;
}

export interface PeriodClock {
  node: string;
  /**
   * The clock moved forward by more than a day, or the node was stopped
   * that long: no period closes until `confirm()`, and new entries stay
   * in the period of `trusted`.
   */
  held: boolean;
  /** The clock as it read last (ms). */
  clock: number;
  /** The time the node accepts entries by (ms); never goes back. */
  trusted: number;
  /** The base period new entries go into. */
  period: number;
  /** Start of the newest closed base period, -1 before the first. */
  closed: number;
}

export interface PeriodProblem {
  level: string;
  /** Start of the period, -1 when none applies. */
  period: number;
  entity: string;
  scope: string;
  /** The entry, 0 when none applies. */
  seq: number;
  reason: string;
}

export interface PeriodCheck {
  /** No problem; true only once `cursor` is null. */
  valid: boolean;
  count: number;
  /** The first 100 problems found so far. */
  problems: PeriodProblem[];
  /** Passed to the next step; null when the check is done. */
  cursor: string | null;
}

/**
 * Period hashes of a storage opened with `periods`, as `storage.periods`.
 * A timer closes each base period after it ends.
 */
export class PeriodChain {
  state(): PeriodClock;
  /** The administrator accepts the clock as it reads now. */
  confirm(): Promise<PeriodClock>;
  /** Closes and merges the periods that ended; the records made. */
  advance(): Promise<PeriodRecord[]>;
  /** Every record kept: at most one per period of each level. */
  records(): Promise<PeriodRecord[]>;
  /** The public history of a key store signer's key; null for others. */
  keyHistory(): Promise<PublicKeyHistory | null>;
  /**
   * Bodies a retained record, or the newest of its level, was made from;
   * null for others.
   */
  children(level: string, start: number): Promise<PeriodRecordBody[] | null>;
  /**
   * Reads every list and makes every period again from the entries, as
   * the node had them when the check started. Without `limit` one call
   * does it all and holds off closes meanwhile. With `limit` a step reads
   * about that many lists, a list once for each period with its entries
   * and once in the final scan, holds off closes only for that step, and
   * returns `cursor` for the next step, which also goes on after a
   * restart; the first step after one reads where each list stood. A
   * call without `cursor` starts a new check and drops the old one, whose
   * cursor then fails with ENOTFOUND, as does one of a finished check.
   */
  verify(options?: {
    limit?: number;
    cursor?: string | null;
    signal?: AbortSignal;
  }): Promise<PeriodCheck>;
}
