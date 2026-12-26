import type { KeySigner, Signer } from './keys';
import type { LogEntry } from './entries';

type Awaitable<T> = T | Promise<T>;

/**
 * What a node says about one period of 5 minutes that had changes: one
 * record of its chain, which links every record before it.
 */
export interface PeriodRecordBody {
  node: string;
  /** The node's records count from 1, one per period with changes. */
  seq: number;
  /** Start and end (ms, exclusive) of the period. */
  start: number;
  end: number;
  /**
   * RFC 9162 root over the newest entry of every list of the node up to
   * the end of the period, one leaf `['list:' + slot, hash]` per list in
   * the order lists entered the periods.
   */
  root: string;
  /** Leaves under `root`. */
  count: number;
  /**
   * Version of the node's key history that signed this record, as
   * `verifyNodeKeys` knows it; covered by `periodHash`.
   */
  signerVersion: number;
  /**
   * Hashes of the records `seq - 1` and `skipOf(seq)`, the skew-binary
   * jump of entry lists; the genesis of the node where there is none.
   */
  prev: string;
  skip: string;
}

export interface PeriodRecord extends PeriodRecordBody {
  /** ECDSA P-256 signature of `periodHash()` in the domain `gs:period:2`. */
  signature: string;
}

/** The digest that signs and links a record: all fields but `signature`. */
export function periodHash(record: PeriodRecordBody): Promise<string>;

/**
 * A public key, or a lookup of the key of a record's `signerVersion`,
 * such as `verifyNodeKeys(...).publicKey`. Null for a version it does not
 * know, false for a record outside the version's records. `isNewest` is
 * true for the newest record of a path, which no replaced version signs.
 */
export type PeriodKey =
  | CryptoKey
  | ((
      record: PeriodRecord,
      isNewest?: boolean,
    ) => Awaitable<CryptoKey | null | false>);

/**
 * An administrator's public key: a `CryptoKey` of ECDSA P-256 or
 * Ed25519, the SPKI of a P-256 key in base64url, or `{ ed25519 }` with the
 * 32 raw bytes of an Ed25519 key in base64url. The kind is named, never
 * told by the length.
 */
export type AdminKey = string | CryptoKey | { ed25519: string };

/**
 * A key, a list of keys or a function that returns the present keys.
 * One signature by a present administrator suffices. An empty list means
 * no administrator. Any key that fails to import throws a TypeError
 * naming `admin`, even if another key is valid.
 */
export type AdminKeys =
  | AdminKey
  | readonly AdminKey[]
  | (() => Awaitable<AdminKey | readonly AdminKey[] | null>);

/**
 * A version of a node's key: it signs the records from `first` to the
 * `first` of the next version. `endorsement` is the signature of the
 * version before over the link of both versions, null for the first one
 * or after a lost key store; `proof` is the version's own; `admin` is the
 * administrator's, null until `endorse()`.
 */
export interface NodeKeyVersion {
  version: number;
  /** SPKI in base64url. */
  publicKey: string;
  first: number;
  endorsement: string | null;
  proof: string;
  admin: string | null;
}

export interface NodeKeyHistory {
  node: string;
  versions: NodeKeyVersion[];
}

/** What every signature of a version covers. */
export interface NodeKeyLink {
  node: string;
  from: { version: number; publicKey: string; first: number } | null;
  to: { version: number; publicKey: string; first: number };
}

export interface NodeKeyCheck {
  valid: boolean;
  reason: string;
  versions: {
    version: number;
    publicKey: string;
    first: number;
    endorsed: boolean;
  }[];
  /** False also for a record of a replaced version with `isNewest` */
  publicKey: (
    record: PeriodRecord,
    isNewest?: boolean,
  ) => Promise<CryptoKey | null | false>;
}

/**
 * Checks a node's key history from the administrator's key `admin`, or
 * from a version the reader kept, `trusted`. With `admin` a version counts
 * when the administrator signed its link and it proves its own key, with
 * an endorsement of the version before or, after a lost key store, none;
 * with `trusted` alone, when every link from the trusted version to it is
 * signed by both sides, in either direction. `trusted` with `admin` only
 * reports another key under the trusted version. TypeError without
 * either. A replaced version still signs records in its own range: pass
 * the highest version the reader has seen as `seen`, so a history cut
 * below it is refused. `publicKey` gives null for every record when the
 * history itself fails, as with another key or none under the trusted
 * version, for the records of a version that is not endorsed, and for a
 * record of another node.
 */
export function verifyNodeKeys(
  history: unknown,
  options: {
    admin?: AdminKeys;
    trusted?: { version: number; publicKey: string };
    seen?: number;
  },
): Promise<NodeKeyCheck>;

/** The link of `version`, for the administrator to sign. */
export function nodeKeyLink(
  history: NodeKeyHistory,
  version: number,
): NodeKeyLink;

/**
 * The administrator's signature of a version, made where the
 * administrator's private key is, for `periods.endorse()`: ECDSA P-256 or
 * Ed25519 by the kind of `privateKey`.
 */
export function endorseNodeKey(
  history: NodeKeyHistory,
  version: number,
  privateKey: CryptoKey,
): Promise<string>;

/**
 * An administrator signs the record from which the node resumes after a
 * restore, or seq 0 and the genesis hash. Readers use it only as a hint.
 */
export interface PeriodRestart {
  node: string;
  seq: number;
  hash: string;
  /** Up to 1,024 characters. */
  reason: string;
  /** The administrator's time of the restart (ms). */
  at: number;
  /**
   * ECDSA P-256 or Ed25519, by the administrator's key, in the domain
   * `gs:node-restart:1`.
   */
  signature: string;
}

/** `at` defaults to the time of the call. */
export function signRestart(
  body: Omit<PeriodRestart, 'signature' | 'at'> & { at?: number },
  privateKey: CryptoKey,
): Promise<PeriodRestart>;

/** The reader's clock in ms, default `Date.now`. */
export interface PeriodReaderClock {
  now?: () => number;
}

/**
 * A record that ends more than an hour ahead of the reader's clock is
 * refused.
 */
export function verifyPeriodRecord(
  record: unknown,
  publicKey: PeriodKey,
  options?: PeriodReaderClock,
): Promise<boolean>;

/** Only the fields covered by a link. No salt, content or erasure state. */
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

export interface EntryProof {
  entity: string;
  scope: string;
  /**
   * The newest entry of the list in the record's period, then each entry
   * its links name, down to the proven entry.
   */
  entries: EntryProofLink[];
  /** The inclusion path of the list's leaf at `index` under `record`. */
  index: number;
  path: string[];
  /** The node's newest record when it made the proof. */
  record: PeriodRecord;
}

export interface EntryProofCheck {
  valid: boolean;
  reason: string;
  /** The record the proof ends in. */
  record: PeriodRecord | null;
  /**
   * `entry` when the given entry carried its content and that content
   * makes its digest; `link` when only the entry's position, hash and
   * digest are proven: for a link, an erased entry or no entry. Null when
   * the proof is refused.
   */
  proven: 'entry' | 'link' | null;
}

/** How a reader trusts a record: one it keeps, or a signature. */
export interface PeriodTrust extends PeriodReaderClock {
  trusted?: PeriodRecord;
  publicKey?: PeriodKey;
}

export interface EntryProofOptions extends PeriodTrust {
  entry?: LogEntry | EntryProofLink;
  /** A record the reader kept, on `path` or the proof's record itself */
  kept?: PeriodRecord;
  /**
   * Records newest first, each linked to the one before, holding the
   * proof's record. Its newest record is `kept`, `trusted` or signed: a
   * record of a replaced key version needs a path up to a record of the
   * next one, `periods.path(record.seq, upper)`, and below it
   * `periods.path(kept.seq, record.seq).slice(1)` with `kept`.
   */
  path?: readonly PeriodRecord[];
}

/**
 * Checks a proof without a storage. Its entries must be the path
 * `entryPath` gives, the record must equal `trusted` or carry a valid
 * signature of `publicKey`, or `path` anchors it; `entry` must be the
 * proven one. A `LogEntry` that is not erased has its content checked
 * against its digest. A caller that passes a link, and shows content it
 * got elsewhere, checks that content itself, as `verifyEntries` does: the
 * proof covers the digest, not the content.
 */
export function verifyEntryProof(
  proof: unknown,
  options?: EntryProofOptions,
): Promise<EntryProofCheck>;

interface ComparisonOptions extends PeriodTrust {
  restarts?: readonly PeriodRestart[];
  admin?: AdminKeys;
}

interface Comparison {
  record: PeriodRecord | null;
  reason: string;
  /**
   * On conflict or rollback, the newest restart in `restarts` signed by
   * a present `admin` for this node at or below the returned record's seq.
   * Ignore times more than an hour ahead of `now`. Null otherwise.
   * A hint for the person deciding, never grounds to accept a history.
   */
  restart: PeriodRestart | null;
}

export interface PeriodComparison extends Comparison {
  /**
   * `same` or `extends` accept the newest record, which the reader keeps
   * instead. `rollback`: the node has no record as new as the kept one.
   * `conflict`: the path reaches the kept seq with another record, which
   * with the kept one shows two histories. `unverifiable`: a record or a
   * link fails its check; `Unknown key version` asks for the node's newer
   * key history.
   */
  status: 'same' | 'extends' | 'conflict' | 'rollback' | 'unverifiable';
}

/**
 * The records a node gives, as `path(kept.seq)` gives them, from its newest
 * one down to the one a reader kept, each named by a link of the one before
 * it; a newer record never names an older key version. The newest one
 * must be `trusted` or signed. Without a kept record the newest one is
 * accepted as it is. A path that goes through the kept record extends it.
 * A restart never changes the result of the check.
 */
export function comparePeriodRecords(
  kept: PeriodRecord | null,
  path: readonly PeriodRecord[],
  options: ComparisonOptions,
): Promise<PeriodComparison>;

/** A record by its seq and hash, as an entry a device signed names it. */
export interface PeriodReference {
  seq: number;
  hash: string;
}

export interface ReferenceComparison extends Comparison {
  /**
   * `same`: the kept record. `extends`: the reference is newer, signed and
   * linked down to the kept record, which the reader may keep instead
   * (`record`). `behind`: older and linked from the kept record.
   * `conflict`: a seq holds another record than the reader or the author
   * checked, so the node showed two histories; the author's device holds
   * the signed record. A path that leaves the kept record counts only with
   * its newest record signed or `trusted`. `unverifiable` means the
   * record, a link, a signature or the path failed a check. A restart
   * never changes the result.
   */
  status: 'same' | 'extends' | 'behind' | 'conflict' | 'unverifiable';
}

/**
 * A record another device checked, named in an entry it signed, against
 * the record this reader kept. `path` holds both records, newest first,
 * as `periods.path(lower, upper)` gives them, and may start at a newer
 * record, as a reference by a replaced key version needs. A path that
 * leaves the kept record must start at a record signed by the current
 * version or `trusted`.
 */
export function compareRecordReference(
  kept: PeriodRecord,
  reference: PeriodReference,
  path: readonly PeriodRecord[],
  options?: ComparisonOptions,
): Promise<ReferenceComparison>;

export interface PeriodOptions {
  /** The node that signs the records; default: the storage's replica id. */
  node?: string;
  /**
   * Default: the storage signer. A key store signer without `version`
   * signs each record with the newest version of its key, which joins the
   * node's key history from that record on.
   */
  signer?: Signer | KeySigner;
  /**
   * The present administrators for `endorse()` and `restart()`. Keys are
   * checked at open, or when the function supplies them.
   */
  admin?: AdminKeys | null;
}

export interface PeriodClock {
  node: string;
  /**
   * The clock ran ahead of the time that elapsed by more than a minute, in
   * one jump or in steps that add up (a minute a day is forgiven), or by more than a day while the node was stopped: no period closes
   * until `confirm()`, and new entries stay in the period of `trusted`.
   * The elapsed time is the system uptime in Node.js, which goes on in a
   * suspend, and `performance.now()` in a browser.
   */
  held: boolean;
  /** The clock as it read last (ms). */
  clock: number;
  /** The time the node accepts entries by (ms); never goes back. */
  trusted: number;
  /** The period new entries go into. */
  period: number;
  /** Start of the period of the newest record, -1 before the first. */
  closed: number;
}

export interface PeriodProblem {
  /** Start of the period, -1 when none applies. */
  period: number;
  entity: string;
  scope: string;
  /** Position of the entry or period record, 0 when none applies. */
  seq: number;
  /** The record, '' when none applies. */
  id: string;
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

export interface PeriodOpening {
  /** A random id of the opening, saved with the state. */
  opening: string;
  /** The node's clock at the opening (ms). */
  time: number;
  /** The newest record at the opening; null before the first. */
  head: { seq: number; start: number; hash: string } | null;
}

/**
 * Period hashes of a storage opened with `periods`, as `storage.periods`.
 * A timer closes each period of 5 minutes with changes after it ends.
 */
export class PeriodChain {
  state(): PeriodClock;
  /**
   * The administrator accepts the clock as it reads now, naming `time`
   * read elsewhere (ms): `ECLOCK` when the clock is more than a minute
   * off it, TypeError without it.
   */
  confirm(options: { time: number }): Promise<PeriodClock>;
  /**
   * Closes the periods that ended; the records made. `EBUSY` once another
   * opening of the root saved the state, as another process: this one
   * then closes no more and saves nothing at its close, and the event
   * `superseded` gives `{ opening }` once.
   */
  advance(): Promise<PeriodRecord[]>;
  /** The newest record; null before the first. */
  head(): Promise<PeriodRecord | null>;
  /**
   * The records from `to` (default: the newest) down to `from`, newest
   * first, each named by a link of the one before it: at most about 3 log2
   * of the distance, 47 for any two records of a century of 5 minutes.
   * Reads each block of 16 records once. ENOTFOUND for a `to` above the
   * newest record.
   */
  path(from: number, to?: number): Promise<PeriodRecord[]>;
  /**
   * The versions of the node's key, each with the first record it signs;
   * null before the first record.
   */
  keyHistory(): Promise<NodeKeyHistory | null>;
  /**
   * Keeps a present administrator's signature of `version` from
   * `endorseNodeKey`, in place of the one kept before. `EUNTRUSTED` when
   * no present key verifies it, `ENOTFOUND` for a version not in the
   * history, `EINVALID` without a present administrator.
   */
  endorse(version: number, signature: string): Promise<void>;
  /**
   * A record of this node that it did not make, newer than its newest or
   * another under a seq it holds, signed by its key history: closes stop
   * until `restart()`, also across restarts, and the event `rollback`
   * gives the record. False for any other record, for one that ends more
   * than an hour after the node's clock, and for one above a listed
   * restart that ended by its `at`.
   */
  notice(record: unknown): Promise<boolean>;
  /**
   * A new restart signed by a present administrator resumes closes.
   * After a crash, retrying or opening storage finishes this step.
   * Signing a listed restart again updates its signature. It cannot
   * clear a later halt.
   * `ECONFLICT` when it names a record the node does not hold, `ECLOCK`
   * when its `at` is not later than the last restart's, before the end of
   * the node's newest record or of the record that stopped it, or more
   * than a minute ahead of the node's clock and of those times: a restart
   * at the latest of them is always taken. `EUNTRUSTED` when no present
   * key verifies it, `EINVALID` without a present administrator.
   */
  restart(restart: PeriodRestart): Promise<void>;
  /** The restarts of this node, oldest first, for readers. */
  restarts(): Promise<PeriodRestart[]>;
  /**
   * Up to 16 openings, oldest first. Keeps the newest opening and
   * gives priority to both sides of a drop in the head sequence.
   */
  openings(): Promise<PeriodOpening[]>;
  /**
   * Reads every list and makes every period again from the entries, as
   * the node had them when the check started, against the record kept for
   * each period and its links; then compares each change list with the
   * stored records and each stored record with its change list. Without
   * `limit` one call does it all and holds off closes meanwhile. With
   * `limit` a step reads about that many lists or records, a list once for
   * each period with its entries and once in the scan of list folders,
   * holds off closes only for that step, and
   * returns `cursor` for the next step, which also goes on after a
   * restart; the first step after one reads where each list stood. A
   * call without `cursor` starts a new check and drops the old one, whose
   * cursor then fails with ENOTFOUND, as does one of a finished check.
   * The check names up to 16 records above the newest one of the state,
   * which an older state saved over them leaves.
   */
  verify(options?: {
    limit?: number;
    cursor?: string | null;
    signal?: AbortSignal;
  }): Promise<PeriodCheck>;
}
