import type {
  BinaryStore,
  BinaryOptions,
  BinaryReference,
  SealedBinaryReference,
} from './lib/binary';
import type {
  BinaryCollectionOptions,
  BinaryCollectionResult,
} from './lib/binary';
import type { RecordView, RecordFields, Collection } from './lib/views';
import type { Entity, Schema, RecordStrategy, CrdtKind } from './lib/schema';
import type { SyncPolicy } from './lib/schema';
import type { Query, QueryResult } from './lib/query';
import type { KeyStore, Signer, KeySigner } from './lib/keys';
import type { EntryLog, LogEntry } from './lib/entries';
import type { EntryCopy } from './lib/entry-copies';
import type {
  PeriodChain,
  PeriodClock,
  PeriodOptions,
  PeriodRecord,
} from './lib/periods';

export * from './lib/views';
export type * from './lib/schema';
export type * from './lib/query';
export * from './lib/binary';
export * from './lib/media';
export { SmartContract, DataReader } from './lib/contract';
export type * from './lib/contract';
export { KeyStore, verifyKeyHistory } from './lib/keys';
export type * from './lib/keys';
export { verifyEntries, entryPath, skipOf } from './lib/entries';
export type * from './lib/entries';
export type * from './lib/entry-copies';
export {
  periodHash,
  verifyPeriodRecord,
  verifyEntryProof,
  comparePeriodRecords,
  compareRecordReference,
  verifyNodeKeys,
  nodeKeyLink,
  endorseNodeKey,
  signRestart,
} from './lib/periods';
export type * from './lib/periods';
export {
  generateKeys,
  importKey,
  exportKey,
  sign,
  verify,
  sealBytes,
  openBytes,
  sealJson,
  openJson,
  sealEnvelope,
  openEnvelope,
  deriveSessionKeys,
} from './lib/crypto';
export type * from './lib/crypto';

type Awaitable<T> = T | Promise<T>;
export type StorageOwnerTarget = 'service-worker' | 'tab';
/** The incarnation that owns a browser root, as `files.owner`. */
export interface StorageOwnership {
  readonly id: string;
  readonly generation: number;
  readonly target: StorageOwnerTarget;
  /** Aborts with `ESTALE` on replacement and `ECLOSED` on close. */
  readonly signal: AbortSignal;
  /** Throws `ESTALE` or `ECLOSED` once this incarnation ends. */
  check(): void;
  /**
   * Refuses delegated I/O in a folder and below it until `restore`, waits
   * for started operations and tells executors to drop their state for it.
   */
  invalidate(tag: string): Promise<void>;
  restore(tag: string): void;
  /**
   * Reads the lease: false once it names another owner or a newer
   * generation, which also ends this incarnation with `ESTALE`.
   */
  isCurrent(): Promise<boolean>;
}
export interface StorageOwnerContext {
  files: FileSystem;
  signal: AbortSignal;
  generation: number;
}
export function installStorageOwner<T extends { close(): Awaitable<void> }>(
  name: string,
  openOwner: (context: StorageOwnerContext) => Awaitable<T>,
  dispatch: (
    owner: T,
    command: string,
    input: unknown,
    context: { signal: AbortSignal; transfer: Transferable[] },
  ) => Awaitable<unknown>,
  options?: {
    target?: StorageOwnerTarget;
    /** A tab owner starts its own I/O workers; each runs `serveStorageIo`. */
    executors?: { worker: () => Worker; count?: number };
  },
): {
  ready(): Promise<void>;
  /** Aborts when this ownership incarnation ends. */
  readonly signal: AbortSignal;
  close(): Promise<void>;
};
export function connectStorageOwner(
  name: string,
  options?: { target?: StorageOwnerTarget; signal?: AbortSignal },
): Promise<{
  request(
    command: string,
    input?: unknown,
    options?: {
      signal?: AbortSignal;
      transfer?: Transferable[];
      timeout?: number;
    },
  ): Promise<unknown>;
  close(): Promise<void>;
}>;
/** Gives a page-created Dedicated Worker to the service worker owner. */
export function attachStorageIo(
  name: string,
  worker: { postMessage(message: unknown, transfer: Transferable[]): void },
  options?: { signal?: AbortSignal },
): { detach(): void };
/** Serves delegated binary part writes inside a Dedicated Worker. */
export function serveStorageIo(): { close(): Promise<void> };
export type JSONSafe =
  null | boolean | number | string | JSONSafe[] | { [key: string]: JSONSafe };
export type FileMeasure =
  | { name: string; kind: 'folder' }
  | { name: string; kind: 'file'; size: number; allocated: number | null };
export type StorageUsageArea =
  | 'records'
  | 'revisions'
  | 'entries'
  | 'binaries'
  | 'drafts'
  | 'periods'
  | 'indexes'
  | 'keys'
  | 'journals'
  | 'metadata'
  | 'temporary'
  | 'unrecognized';
export interface StorageUsageFigures {
  /** Where the bytes live: files of the backend, process memory or IndexedDB. */
  medium: 'files' | 'memory' | 'indexeddb';
  /** Files counted, or 0 for indexes. */
  files: number;
  /**
   * Index rows, only for the `indexes` area. A file index counts the rows
   * of its page tree: key, record and order rows.
   */
  entries?: number;
  /** Stored content bytes, `null` when unavailable. */
  logical: number | null;
  /** File sizes as the backend reports them, `null` when unavailable. */
  observable: number | null;
  /** Disk space allocated, `null` when the backend cannot tell. */
  allocated: number | null;
  /** True when any figure of the area is an estimate. */
  estimated: boolean;
}
export interface StorageUsage {
  root: string;
  areas: Record<StorageUsageArea, StorageUsageFigures> & {
    /** Top-level locations (up to three segments) that no area claims. */
    unrecognized: StorageUsageFigures & { paths: string[] };
  };
  /** Sums of the known figures; `partial` when an area lacks some. */
  total: {
    files: number;
    logical: number | null;
    observable: number | null;
    allocated: number | null;
    estimated: boolean;
    partial: boolean;
  };
}
export interface FileSystem {
  readonly root: string;
  /** Capacity of the backend, or `null` when it has no capacity information. */
  estimate(): Promise<import('./lib/binary').BinaryStorageEstimate | null>;
  readonly indexedDB?: boolean;
  read(folder: string, name: string): Promise<string | undefined>;
  /**
   * `durable: false` asks a durable root not to flush the file and its
   * folder: derived data that a later durable write commits. Backends
   * without flushing ignore it.
   */
  write(
    folder: string,
    name: string,
    text: string,
    options?: { signal?: AbortSignal; durable?: boolean },
  ): Promise<void>;
  remove(
    folder: string,
    name: string,
    options?: { durable?: boolean },
  ): Promise<void>;
  /**
   * Moves text files from one folder to another, each `[from, to]` entry on
   * its own. An entry moves atomically where the platform has a native move
   * (a rename on Node.js, `FileSystemFileHandle.move` in OPFS); without one
   * it is written and then removed, so a crash may leave it at both names,
   * or its source beside an empty target, never at neither. An existing
   * target is replaced, and a missing source rejects with `ENOTFOUND`. The
   * call as a whole is not atomic, but every entry it started has settled
   * when it rejects. On a durable root both folders are flushed before it
   * resolves.
   */
  move(
    fromFolder: string,
    toFolder: string,
    names: ReadonlyArray<readonly [from: string, to: string]>,
    options?: { signal?: AbortSignal },
  ): Promise<void>;
  /**
   * Names of the files in a folder. With `temporary`, also the files that a
   * write cut short left under a temporary name (`.partial-` and a UUID), so
   * that the caller can remove them.
   */
  list(folder: string, options?: { temporary?: boolean }): Promise<string[]>;
  /**
   * Direct children of a folder (the root when omitted), one directory read
   * and no lock. A file reports the size seen by the file system and the disk
   * space allocated to it, or `null` where the backend cannot tell.
   */
  measure(folder?: string): Promise<FileMeasure[]>;
  readFolder(folder: string): Promise<{
    names: string[];
    read(name: string): Promise<string | undefined>;
  }>;
  lock<T>(
    key: string,
    mode: 'exclusive' | 'shared',
    fn: () => Awaitable<T>,
    options?: { signal?: AbortSignal },
  ): Promise<T>;
  tryLock<T>(key: string, fn: (held: boolean) => Awaitable<T>): Promise<T>;
  /**
   * Runs a protected boundary: in the browser it holds the root lock shared,
   * checks the owner generation and ends after every native operation
   * started in it settled. Custom file systems implement it as `task()`.
   */
  protect<T>(
    task: () => Awaitable<T>,
    options?: { signal?: AbortSignal },
  ): Promise<T>;
  /** Present on browser roots. */
  readonly owner?: StorageOwnership;
  binary: {
    read(
      folder: string,
      id: string,
      offset: number,
      length: number,
    ): Promise<Uint8Array>;
    write(
      folder: string,
      id: string,
      offset: number,
      bytes: Uint8Array,
      options?: { signal?: AbortSignal; transfer?: boolean },
    ): Promise<void>;
    /** Reads a body that does not change until the source is closed. */
    open(
      folder: string,
      id: string,
    ): {
      read(offset: number, length: number): Promise<Uint8Array>;
      blob?(size: number, type: string): Promise<Blob>;
      close?(): Awaitable<void>;
    };
    size(folder: string, id: string): Promise<number>;
    truncate(folder: string, id: string, size: number): Promise<void>;
    remove(folder: string, id: string): Promise<void>;
    bodies(folder: string): Promise<string[]>;
  };
  close(): Promise<void>;
}
export function createMemoryFiles(): FileSystem;
export function openFiles(
  path: string,
  options?: StorageOptions & {
    /** Browser only: the owner kind of this context. */
    target?: StorageOwnerTarget;
    /** Browser only: stops waiting for ownership. */
    signal?: AbortSignal;
  },
): Promise<FileSystem>;
export interface StorageOptions {
  /** A directory in Node.js, an OPFS root name in the browser. */
  path?: string;
  memory?: boolean;
  durable?: boolean;
  files?: FileSystem;
  schema?: Schema;
  unlockKey?: CryptoKey;
  /**
   * Runs before every protected key use; anything but `true` locks the key
   * store and the use fails with `ELOCKED`.
   */
  validateUnlock?: () => boolean;
  /**
   * A signer with its own private key signs outside password protection.
   * A key store signer names a `sign` key of `keys`; its version is
   * resolved once per storage, and a locked store fails its signature with
   * `ELOCKED`.
   */
  signer?: (Signer | KeySigner) & { epoch?: number; version?: number };
  /**
   * The public key of a signer this storage accepts, or null: his signatures
   * then do not count, and a version without any other is `EACCESS`.
   */
  resolveSigner?: (
    id: string,
    version: number,
    meta: RecordMeta,
    epoch: number,
  ) => Awaitable<CryptoKey | null>;
  binary?: BinaryOptions;
  cacheEntries?: number;
  cacheBytes?: number;
  journalEntries?: number;
  journalAgeMs?: number;
  journalBytes?: number;
  /**
   * Bytes a received state of a mutable or immutable record may take in
   * memory (two for a character), alone and joined into the stored one,
   * 8 MiB by default. A larger one is refused with `ELIMIT`. Local writes
   * are not limited.
   */
  maxStateBytes?: number;
  /**
   * Clock of entry periods in ms (default `Date.now`): an entry is
   * accepted into the 5-minute UTC period of this time, or of the newest
   * period accepted before when the clock went back or is held.
   */
  now?: () => number;
  /**
   * Clock of elapsed time in ms: `periods` hold when `now` runs ahead of
   * it by more than a minute. Default: the system uptime in Node.js, which
   * goes on in a suspend, `performance.now` in a browser.
   */
  elapsed?: () => number;
  /**
   * Signed hashes of periods over every entry log. A storage that has
   * them opens only with this option; one with entries and without them
   * cannot start them (`ECONFLICT`).
   */
  periods?: PeriodOptions;
  /**
   * How long a replica may go without acknowledging progress before it is
   * absent (ms, default 30 days): retention stops keeping history for it.
   */
  absence?: number;
  /**
   * Pass `true` at the first open of a copy restored from a backup: it
   * takes a new replica id, so its edits never reuse stamps, version dots
   * or counters that the original issued after the backup. Its persisted
   * indexes are rebuilt and its peers reconcile with a new replica.
   */
  restored?: boolean;
  /**
   * Local conflict resolvers that an entity names with
   * `conflicts: { custom: name }`, or `resolve()` with `resolver`. Never
   * code from a message; they should be deterministic.
   */
  resolvers?: Record<string, import('./lib/conflicts').ConflictResolver>;
  /**
   * A function of its arguments: it may run more than once for one write,
   * and reads of other records inside it are not fenced.
   */
  validate?: (
    entity: string,
    data: RecordFields,
    previous: RecordFields | null,
  ) => Awaitable<boolean | void>;
}
export interface Snapshot<T extends RecordFields = RecordFields> {
  id: string;
  entity: string;
  scope: string;
  strategy: RecordStrategy;
  schema: number;
  revision: string;
  heads: string[];
  data: T;
}
export interface RecordMeta extends Omit<Snapshot, 'data'> {
  seq: number;
  /** `local`, or the policy of the record's collection. */
  sync: SyncPolicy;
  deleted: boolean;
  checksum: string;
  encrypted: string | null;
  /** The only signature of the record; it names all heads. */
  proof?: RecordProof;
  /**
   * Instead of `proof`, when versions made apart compete and nobody has
   * signed them together, or when several people signed the same version: each
   * signature with the heads it names, 16 at most. A head that no part names
   * is not signed.
   */
  proofs?: {
    heads: string[];
    schema: number;
    deleted: boolean;
    proof: RecordProof;
  }[];
}
export interface RecordProof {
  keyId: string;
  version: number;
  epoch: number;
  serial: number;
  parent: string | null;
  signature: string;
}
export interface MutationOptions {
  /**
   * Globally unique object id across scopes and replicas. The generator
   * chooses the format and is responsible for collision risk. Accepts any
   * well-formed string of 1 to 1,024 UTF-8 bytes, compared exactly.
   * Insert generates a UUID when absent. Invalid ids throw
   * `TypeError('Invalid record id')`.
   */
  id?: string;
  entity?: string;
  scope?: string;
  revision?: string | null;
  /**
   * Published revisions a versioned write follows. An `update` takes one that
   * holds a value; over several it is `ECONFLICT`, `set` writes the whole value.
   */
  parents?: string[];
  /**
   * This replica's edit session of the record (`session.session`): a
   * versioned write takes the session's base as its parents, and a new
   * record the session's entity and scope. Not with `parents`.
   */
  edit?: string;
  /** `local`, or the collection's policy; anything else is `ESCHEMA`. */
  sync?: SyncPolicy;
  /**
   * Signs the record. No conflict policy runs under a signature: a signed
   * write with `edit` never takes in a concurrent change, both heads stay.
   */
  sign?: boolean;
  signal?: AbortSignal;
}
export interface StorageEvent {
  id: string;
  entity: string;
  scope: string;
  revision: string;
  deleted: boolean;
  sync: SyncPolicy;
  origin: string;
  /**
   * `null` for a deletion, a conflict, or a change of an encrypted entity
   * that ended after its key session: such a change carries meta only.
   */
  delta: RecordFields | null;
}
export interface Mutation {
  op: 'insert' | 'set' | 'update' | 'delete' | 'increment' | 'swap';
  /** A record id: a well-formed string of 1 to 1,024 UTF-8 bytes. */
  id?: string;
  data?: unknown;
  options?: MutationOptions;
}
export function open(options?: StorageOptions): Promise<Storage>;
export class Storage {
  referenceFields(name: string): string[];
  constructor(files: FileSystem, options: StorageOptions);
  open(): Promise<this>;
  readonly replica: string;
  readonly generation: number;
  readonly schema: Schema | null;
  readonly binary: BinaryStore;
  readonly keys: KeyStore;
  /** Null unless opened with `periods`. */
  readonly periods: PeriodChain | null;
  readonly sync: Synchronization;
  /** Refuses a `log` entity with `ESCHEMA`. */
  collection<T extends RecordFields = RecordFields>(
    name: string,
  ): Collection<T>;
  /**
   * The entries of a `log` entity in a scope, by default the entity's. The
   * node of `periods` orders the list, '' without them: the node, entity
   * and scope name the list and its start.
   */
  entryLog(entity: string, scope?: string): EntryLog;
  /**
   * A copy of a list of a `log` entity that `node` (default '') orders,
   * as it names itself in `periods`.
   */
  entryCopy(entity: string, scope?: string, node?: string): EntryCopy;
  /**
   * With period hashes, the writes of synchronized records in a scope:
   * `{ id, revision }` under the operation `String(seq)` of each write,
   * appended in its commit. Entity `changes`; read, find, prove and verify
   * it as a list. `EINVALID` in a storage without period hashes.
   */
  changes(scope?: string): EntryLog;
  entity(name: string): Entity;
  /**
   * Record ids are well-formed strings of 1 to 1,024 UTF-8 bytes, compared
   * exactly. Reads of an invalid id return `null`, `false` or `[]`;
   * mutations throw `TypeError('Invalid record id')`.
   */
  readRecord<T extends RecordFields = RecordFields>(
    id: string,
    options?: { revision?: string; signal?: AbortSignal },
  ): Promise<Snapshot<T> | null>;
  get<T extends RecordFields = RecordFields>(
    id: string,
    options?: { revision?: string; signal?: AbortSignal },
  ): Promise<T | null>;
  has(id: string, options?: { signal?: AbortSignal }): Promise<boolean>;
  metadata(
    id: string,
    options?: { signal?: AbortSignal },
  ): Promise<RecordMeta | null>;
  heads(id: string, options?: { signal?: AbortSignal }): Promise<string[]>;
  insert(data: RecordFields, options?: MutationOptions): Promise<string>;
  set(
    id: string,
    data: RecordFields,
    options?: MutationOptions,
  ): Promise<string | false>;
  update(
    id: string,
    fields: RecordFields,
    options?: MutationOptions,
  ): Promise<string | false>;
  delete(id: string, options?: MutationOptions): Promise<string | false>;
  increment(
    id: string,
    field: string,
    amount?: number,
    options?: MutationOptions,
  ): Promise<string | false>;
  swap(
    id: string,
    changes: RecordFields,
    expected?: RecordFields,
    options?: MutationOptions,
  ): Promise<boolean>;
  /**
   * Runs the commands in order, not as a transaction. A failure carries
   * `completed`: the commands committed before it.
   */
  mutate(
    commands: readonly Mutation[],
    options?: { signal?: AbortSignal },
  ): Promise<Array<{ id: string; revision: string | false }>>;
  joinDelta(
    id: string,
    delta: CrdtState,
    options: MutationOptions & { sync: 'local' },
  ): Promise<string | false>;
  /**
   * A record is `local` or follows its collection. Another name is a
   * `TypeError`, another collection's policy `ESCHEMA`; a versioned record
   * becoming `history` is `EPRIVATEHISTORY`.
   */
  setPolicy(
    id: string,
    policy: SyncPolicy,
    options?: MutationOptions,
  ): Promise<string | false>;
  /**
   * Drops a record from this replica, also one whose signature is no longer
   * accepted: a session then takes the version it refused. `EINVALID` for a
   * record that a change list names: a storage with period hashes keeps those.
   */
  evict(
    id: string,
    options?: MutationOptions & {
      remoteAvailable?: (meta: RecordMeta) => Awaitable<boolean>;
    },
  ): Promise<boolean>;
  on(name: 'change', listener: (event: StorageEvent) => void): this;
  on(name: 'stale', listener: (event: StaleEvent) => void): this;
  on(name: 'recovered', listener: (event: RecoveredEvent) => void): this;
  on(name: 'editing', listener: (event: EditingEvent) => void): this;
  on(name: 'conflict', listener: (event: ConflictEvent) => void): this;
  on(
    name: 'refused',
    listener: (event: import('./lib/conflicts').RefusedRecord) => void,
  ): this;
  /** Records made by a pass that closed periods. */
  on(name: 'periods', listener: (records: PeriodRecord[]) => void): this;
  /** The clock jumped ahead: periods wait for confirm. */
  on(name: 'clock', listener: (state: PeriodClock) => void): this;
  /**
   * A signed record of this node is missing or differs at the same
   * sequence number. Periods wait for an administrator's restart.
   */
  on(name: 'rollback', listener: (record: PeriodRecord) => void): this;
  /**
   * Another opening of the root, as another process, saved the period
   * state: this storage closes no more periods.
   */
  on(name: 'superseded', listener: (event: { opening: string }) => void): this;
  /** Also what listeners of the storage and of record views throw. */
  on(name: 'error', listener: (error: Error | MergeRefusal) => void): this;
  on(name: string, listener: (event: any) => void): this;
  off(name: string, listener: (event: any) => void): this;
  /** The returned function ends this subscription only, once. */
  subscribe(id: string, listener: (event: StorageEvent) => void): () => void;
  record<T extends RecordFields = RecordFields>(
    id: string,
    options?: { signal?: AbortSignal },
  ): Promise<RecordView<T> | null>;
  /**
   * Without `sort` the order is unspecified: page with `cursor`. An unknown
   * query option throws `TypeError('Unknown query option: <name>')`.
   */
  query<T extends RecordFields = RecordFields>(
    query: Query,
    options?: {
      permit?: (
        meta: Pick<
          RecordMeta,
          | 'id'
          | 'entity'
          | 'scope'
          | 'strategy'
          | 'schema'
          | 'revision'
          | 'deleted'
        >,
        data: T,
      ) => Awaitable<boolean>;
      signal?: AbortSignal;
    },
  ): Promise<QueryResult<T>>;
  /**
   * Without a merge, `reason` says why: `unrelated` (no common history),
   * `limit` (search exhausted), `missing` (the base is not stored here),
   * `ambiguous` (bases disagree), `conflict` (fields changed on both sides),
   * `stale` (the target revision changed, or a head already covers it).
   */
  merge(
    id: string,
    left: string,
    right: string,
    options?: MutationOptions,
  ): Promise<{ hash?: string | null; conflicts?: unknown[]; reason?: string }>;
  /**
   * Compacts one page of settled versioned records under their collection's
   * retention policy. Encrypted history waits for unlock as `deferred`;
   * call again with the returned cursor until it is null.
   */
  retain(options?: RetainOptions): Promise<RetainResult>;
  /**
   * Opens an edit session (D11.5): a durable local registration whose base
   * retention keeps, sent to the uplink unless the record stays local. It
   * never refuses or delays any write. A non-UI edit that reads, then
   * writes later uses a session too.
   */
  edit(
    id: string,
    options?: import('./lib/editing').EditOptions & {
      /** For a new record. */
      entity?: string;
      scope?: string;
    },
  ): Promise<import('./lib/editing').EditSession>;
  /**
   * The competing heads of a versioned record, null without a conflict.
   * Waits for unlock to read protected values.
   */
  conflict(
    id: string,
    options?: { signal?: AbortSignal },
  ): Promise<import('./lib/conflicts').ConflictDescriptor | null>;
  /** Annotated conflicts; reads headers only, so no key is needed. */
  conflicts(
    query?: import('./lib/conflicts').ConflictQuery,
  ): Promise<import('./lib/conflicts').ConflictPage>;
  /**
   * Writes a resolution on the competing heads through every write check;
   * `key` must name the current conflict (else `ECONFLICT`). Resolves with
   * the new head, or null when the heads stay (`keep-both`, or a resolver
   * that keeps them). Mutable records have no conflicts: `EVERSIONED`.
   */
  resolve(
    id: string,
    options: import('./lib/conflicts').ResolveOptions,
  ): Promise<string | null>;
  /** Known unexpired registrations: reservations first, then by start. */
  editing(id: string): import('./lib/editing').EditRegistration[];
  /**
   * Ignores the retention policy and the settled gate; keeps merge bases
   * and the bases of unexpired edit sessions.
   */
  compact(
    id: string,
    retain?: string[],
    options?: { signal?: AbortSignal },
  ): Promise<{ removed: number }>;
  /** Does not wait for unlock: fails with ELOCKED while locked. */
  collectBinary(
    namespace: string,
    options?: BinaryCollectionOptions,
  ): Promise<BinaryCollectionResult>;
  describeHistory(
    id: string,
    options?: { signal?: AbortSignal },
  ): Promise<{
    heads: string[];
    order: string[];
    missing: string[];
    incomplete: boolean;
  }>;
  upgrade(
    entity: string,
    options: {
      from: number;
      to: number;
      transform(data: RecordFields): RecordFields;
    },
  ): Promise<number>;
  /**
   * An application event: an entry of the list `audit` in `scope`
   * (default `default`), under `operation` (default a new UUID); a retry
   * with the same operation returns the stored entry. With period hashes
   * a record covers it as any entry. JSON up to 512 KiB.
   */
  audit(
    data: unknown,
    options?: { scope?: string; operation?: string; signal?: AbortSignal },
  ): Promise<LogEntry>;
  /** The events of `audit()` in a scope, to read, find, prove and verify. */
  auditLog(scope?: string): EntryLog;
  /**
   * The calls of a contract, scoped by its hash, under their invocation
   * ids: `{ contract, version, invocation, target, observed, result,
   * revision, status: 'ok' }` written after the target commits, or a
   * failure with `status` `failed` or `conflict` and no result.
   */
  invocations(contract: string): EntryLog;
  usage(options?: { signal?: AbortSignal }): Promise<StorageUsage>;
  /**
   * Reads every stored revision node and checks the signatures of every
   * record that has or needs one. Reports the first damaged node, missing
   * head, record without an accepted signature, or versioned or signed
   * record of a collection that the schema lacks. Bodies of mutable and
   * immutable records are left to their reads. Encrypted nodes wait for
   * unlock, cancelled by `signal`. After a successful check the Node.js
   * and OPFS adapters remove temporary files left by interrupted writes.
   */
  validate(options?: {
    signal?: AbortSignal;
  }): Promise<{ valid: boolean; reason?: string }>;
  /**
   * Also runs when `files.owner` ends: operations then reject with `ESTALE`
   * after replacement and `ECLOSED` after close.
   */
  close(): Promise<void>;
}

/**
 * `scope` and `entity` do not reserve ids: a `write` right can create a
 * record under any free id unless `ids`, `prefix` or `validate` names it
 */
export interface GrantRule {
  scope?: string;
  entity?: string;
  namespace?: string;
  /** For binaries, prefixes and IDs match the algorithm-qualified hash key. */
  prefix?: string;
  ids?: readonly string[];
  fields?: Record<string, string | number | boolean | null>;
  read?: boolean;
  write?: boolean;
  delete?: boolean;
}
type Right = 'read' | 'write' | 'delete';
type RecordResource = { id: string; scope?: string; entity?: string };
export interface GrantOptions {
  signal?: AbortSignal;
  /**
   * The replica that holds the grant, attested by the application from its
   * own authentication (well-formed, 1 to 256 UTF-8 bytes). It grants no right; without
   * it the grant is anonymous and its progress is not recorded. When it is
   * the id of the client's storage (`storage.replica`, a UUID), a pushed
   * version has to be its own and may name edits of other replicas only when
   * the heads here have seen them. Without such an id versions of a
   * versioned `snapshot` collection are refused, see `trustClocks`.
   */
  replica?: string;
  /**
   * Takes pushed versions of versioned `snapshot` collections without
   * checking what their clocks say of other replicas, for a relay or a
   * recovery. The peer can then replace any edit without a conflict. Default
   * false for a grant, and true for `Permissions.local` without `replica`.
   */
  trustClocks?: boolean;
  /**
   * Binds the grant to a client and revokes it when the client closes. A
   * client whose `closed` is true is refused with `EACCESS`. One without
   * the property emits nothing after its close: after an `await`, pass a
   * `signal` too
   */
  client?: object;
  /** Seals what `SyncOptions.key` names, with the same key on both sides */
  cipher?: CryptoKey;
  validate?(
    meta: RecordResource,
    data: unknown,
    previous: unknown,
  ): Awaitable<boolean>;
  filter?(meta: RecordResource, data: unknown): Awaitable<boolean>;
  resource?(right: Right, ref: BinaryReference): Awaitable<boolean>;
  verifyBinary?(
    ref: SealedBinaryReference,
    read: import('./lib/binary').BinaryRead,
  ): Awaitable<boolean>;
  publishedBinary?(ref: SealedBinaryReference): Awaitable<void>;
  /**
   * `finish` publishes only bytes this grant uploaded into a draft of its
   * own, checked against the reference, also when the binary is already
   * present: that body is kept and the draft removed. `prepare` answers
   * the ranges this grant's draft misses, and `finish` without such a
   * draft fails with `ENOTFOUND`, whether the binary is present or not.
   */
  requireUpload?: boolean;
}
export interface Access {
  readonly token: string;
  readonly replica: string | null;
  /** Versions are taken without it only when `replica` is a storage id. */
  readonly trustClocks?: boolean;
  readonly signal: AbortSignal;
  readonly needsData: boolean;
  /**
   * Whether `canRead` asks more than rules by entity, scope and id. Entry
   * lists refuse such an access, and an export runs the filter outside its
   * lock. Required: an access object without it is a `TypeError` at its
   * first use.
   */
  readonly hasReadFilter: boolean;
  /** Whether `validate` can refuse. Required, as `hasReadFilter`. */
  readonly hasValidator: boolean;
  readonly cipher: CryptoKey | null;
  permit(right: Right, resource: RecordResource, data?: unknown): boolean;
  /** Whether some rule could grant the right on the record, for any data */
  mayPermit(right: Right, resource: RecordResource): boolean;
  assert(right: Right, resource: RecordResource, data?: unknown): void;
  canRead(meta: RecordResource, data?: unknown): Promise<boolean>;
  validate(
    meta: RecordResource,
    data: unknown,
    previous: unknown,
  ): Promise<void>;
  allowHistory(meta: RecordResource): boolean;
  binary(right: Right, ref: BinaryReference): Promise<void>;
}
export class Permissions {
  grant(rules: readonly GrantRule[], options?: GrantOptions): string;
  revoke(token: string): boolean;
  revokeClient(client: object): number;
  use(token: string, context: { client?: object; peer?: object }): Access;
  static local(rules: readonly GrantRule[], options?: GrantOptions): Access;
}
export interface Selection {
  scope?: string;
  entity?: string;
  ids?: string[];
  prefix?: string;
}
export interface RevisionOffer {
  readonly id: string;
  readonly revision: string;
}
export interface RevisionBatch {
  readonly nodes: readonly {
    readonly hash: string;
    readonly node: unknown;
    readonly cut: string | null;
  }[];
  readonly cursor: string | null;
  readonly depth: number | null;
}
export interface RevisionRequest {
  readonly known: readonly string[];
  readonly floor: number;
}
export type FetchRevisionNodes = (
  offer: RevisionOffer,
  cursor: string | null,
  request: RevisionRequest,
) => Promise<RevisionBatch>;
export interface SyncPage {
  /** Can be empty while `more` is true: a page reads at most 256 headers. */
  records: unknown[];
  cursor: object;
  more: boolean;
}
/** Durable remote journal position returned by a successful import RPC. */
export interface SyncWatermark {
  epoch: string;
  seq: number;
}
export interface SyncBoundary extends SyncWatermark {
  replica: string;
}
export interface SyncRecovery {
  approve: true;
  replica?: string;
}
export interface SyncOptions {
  access: Access;
  token: string;
  selection?: Selection;
  peer?: string;
  policyId?: string;
  unit?: string;
  /**
   * Seals records, revisions, edit registrations, contract calls and binary
   * bytes, the grant's `cipher` on the other side. Manifests and the
   * arguments of pulls and binary calls stay readable to a relay. A reply is
   * sealed with the fresh `nonce` of its request, so a relay cannot answer a
   * call with an older reply, and a sealed request is served once.
   */
  key?: CryptoKey;
  direction?: 'push' | 'pull' | 'both';
  mode?: 'manual' | 'live';
  interval?: number;
  verify?(boundary: SyncBoundary): Awaitable<boolean>;
  allowReset?: boolean;
}
export interface SyncState {
  status: 'detached' | 'attaching' | 'active' | 'suspended' | 'closing';
  reason: string;
}
export interface PeerSession extends SyncState {
  readonly signal: AbortSignal;
  run(): Promise<void>;
  /**
   * Asks again for what this session refused, offers again what the
   * uplink refused, then synchronizes: up to 1,024 kept refusals of each
   * direction, from where the last retry or session stopped. A history
   * refused for its size goes again only here or once the record changed,
   * and one that met conflicts goes at once.
   */
  retry(): Promise<void>;
  close(): Promise<void>;
}
type BinaryTransferConnection =
  | { connection?: undefined }
  | {
      connection: object;
      access: Access;
      token: string;
      unit?: string;
      key?: CryptoKey;
    };
/**
 * An uplink session found this replica stale (D11.4): away longer than
 * `absence`, or its pull cursor behind the remote journal. The cycle
 * recovers as usual, pull before push; `unsent` says this replica holds
 * changes the uplink has not acknowledged.
 */
export interface StaleEvent {
  replica: string;
  /** End of the last completed cycle, or null when never synced. */
  since: number | null;
  reason: 'absence' | 'horizon';
  unsent: boolean;
}
/** The stale cycle completed; `conflicts` lists versioned records it left
 * with competing heads. */
export interface RecoveredEvent {
  replica: string;
  conflicts: string[];
}
export interface ConflictEvent {
  id: string;
  entity: string;
  scope: string;
  key: string;
  stale: boolean;
}
/**
 * An `error` for an automatic merge that a resolver, the schema, a
 * validator or a grant refused: the record keeps both heads.
 */
export interface MergeRefusal extends Error {
  /** The refusal's code, such as `ESCHEMA` or `EACCESS`; none for a throw */
  code: string | undefined;
  id: string;
  entity: string;
  /** What the resolver threw or the check refused with */
  cause: unknown;
}
export interface EditingEvent {
  id: string;
  entity: string;
  scope: string;
  registrations: import('./lib/editing').EditRegistration[];
}
export interface RetainOptions {
  signal?: AbortSignal;
  /** A cursor returned by the previous page, or null to start. */
  cursor?: string | null;
  /** Records scanned per page, 1 to 4096 (default 256). */
  limit?: number;
}
export interface RetainResult {
  cursor: string | null;
  compacted: number;
  removed: number;
  /** Records not settled yet, or encrypted while keys are locked. */
  deferred: number;
}
/**
 * A replica's acknowledged position in this storage's sequence: a client
 * acks the journal cursor it presents, an uplink acks this replica's pushes.
 */
export interface ReplicaProgressEntry {
  readonly key: string;
  readonly kind: 'client' | 'uplink';
  readonly replica: string;
  readonly seq: number;
  readonly acked: number;
  /** Acked within `absence`, and past where this storage was then. */
  readonly live: boolean;
}
export interface Synchronization {
  replicas(): ReplicaProgressEntry[];
  /** Drops an entry, so retention stops keeping history for it. */
  forget(key: string): Promise<boolean>;
  /** Records a pull or a push did not apply; reads the entries only. */
  refused(
    query?: import('./lib/conflicts').RefusedQuery,
  ): Promise<import('./lib/conflicts').RefusedPage>;
  /**
   * Removes the entries of all sessions: the record stays as this replica
   * has it, or absent. A dismissed push refusal lets retention compact the
   * record's history; the next version of the uplink still conflicts with it.
   * The same refusal of the same version is not listed again. Without this,
   * retention waits for the record until the refusal is `absence` old.
   */
  dismiss(
    id: string,
    direction: import('./lib/conflicts').RefusalDirection,
  ): Promise<void>;
  /**
   * Asks the uplink again for the records this replica refused, offers it
   * again those it refused, then synchronizes. A new session does that by
   * itself, except for a history the uplink refused for its size.
   * `EDETACHED` without an uplink.
   */
  retry(): Promise<void>;
  invokeContract(
    request: import('./lib/contract').InvokeContract,
  ): Promise<import('./lib/contract').InvocationReference>;
  contractEvidence(
    request: import('./lib/contract').InvocationReference,
  ): Promise<import('./lib/contract').EvidenceResponse>;
  readonly state: SyncState;
  attach(connection: object, options: SyncOptions): Promise<SyncState>;
  switch(connection: object, options: SyncOptions): Promise<SyncState>;
  detach(): Promise<void>;
  sync(): Promise<void>;
  recover(options: SyncRecovery): Promise<void>;
  exchange(connection: object, options: SyncOptions): Promise<PeerSession>;
  exportPage(
    cursor: object | null,
    options: {
      access: Access;
      selection?: Selection;
      snapshots?: boolean;
      limit?: number;
    },
  ): Promise<SyncPage>;
  revisionNodes(
    offer: RevisionOffer,
    cursor: string | null,
    options: {
      access: Access;
      known?: readonly string[];
      floor?: number;
    },
  ): Promise<RevisionBatch>;
  /**
   * Imports a page in order. A revision history of any length imports: its
   * bodies are staged in `staging/` (the `temporary` usage area) until one
   * commit moves the validated ones into `revisions/`. A record that changes
   * during its transfer is followed, up to 8 times before `ECONFLICT`. Any
   * failure, a quota error while staging included, rejects the page with
   * nothing of the failed record stored and its staging removed; the
   * transfer starts over in a later call.
   */
  importPage(
    records: unknown[],
    options: {
      access: Access;
      signal?: AbortSignal;
      selection?: Selection;
      revisionNodes?: FetchRevisionNodes;
      /**
       * Called for a record refused for what it carries (the codes of
       * `RefusedRecord`); the page goes on. Without it the page rejects.
       */
      refuse?: (record: unknown, error: Error) => Awaitable<void>;
    },
  ): Promise<boolean>;
  confirmed(
    record: Pick<RecordMeta, 'id' | 'entity' | 'scope' | 'revision'>,
  ): Promise<boolean>;
  download(
    reference: BinaryReference,
    options?: BinaryTransferConnection & {
      destination?: BinaryReference;
      /** Keep incomplete receipt ranges for a retry. Defaults to true. */
      retainPartial?: boolean;
      signal?: AbortSignal;
      published?(ref: SealedBinaryReference): Awaitable<void>;
    },
  ): Promise<SealedBinaryReference>;
  upload(
    reference: BinaryReference,
    options?: BinaryTransferConnection & {
      source?: BinaryReference;
      signal?: AbortSignal;
    },
  ): Promise<SealedBinaryReference>;
}
/**
 * Binary routes serve byte ranges, record routes serve synchronization and
 * contract routes serve contract requests.
 */
export type StorageRoute =
  | 'release'
  | 'manifest'
  | 'prepare'
  | 'readRanges'
  | 'writeRanges'
  | 'finish'
  | 'boundary'
  | 'confirmed'
  | 'exportPage'
  | 'revisionNodes'
  | 'importPage'
  | 'editing'
  | 'invokeContract'
  | 'contractEvidence';
export interface StorageHost {
  /** Returns a function that removes what this call registered. */
  register(
    unit: string,
    methods: object,
    options?: { access?: string },
  ): () => void;
}
export function registerStorage(
  host: StorageHost,
  storage: Storage,
  options: {
    /**
     * Allow only the binary routes in `methods` and skip the change
     * subscription: the unit serves grants and shared byte ranges.
     */
    binaryOnly?: boolean;
    permissions: Permissions;
    /**
     * Routes to expose, each with the host access value passed to
     * `host.register` as `options.access`. A route that is not listed is
     * never registered. `contractEvidence` and `invokeContract` need
     * `authorizeContract`; with `binaryOnly` only binary routes are allowed.
     */
    methods: { [route in StorageRoute]?: string };
    unit?: string;
    /** Binary handles one grant holds at once, 16 by default. */
    maxTransfers?: number;
    /**
     * Milliseconds a range transfer waits for its peer for each 64 KiB
     * before it fails with status 413, 30000 by default.
     */
    transferIdle?: number;
    /**
     * Pushed revision imports the service has open, 64 by default. One more
     * takes the place of the one that waited longest for its pusher.
     */
    maxImports?: number;
    /** Pushed revision imports one client has open, 2 by default. */
    clientImports?: number;
    /**
     * Bytes of disk that the revision bodies the open imports of one client
     * have staged take together, 256 MiB by default. Each body counts as whole
     * blocks of 4 KiB, so it also bounds their number: 65,536 by default. A
     * record above it is refused with `ELIMIT` and its staging removed. One
     * that finds no room beside other imports gets a conflict, and a session
     * sends it again by itself.
     */
    stagedBytes?: number;
    /**
     * Milliseconds a pushed revision import waits until its next page has
     * arrived whole, 300000 by default. Then it is dropped.
     */
    importIdle?: number;
    authorizeContract?(
      request: import('./lib/contract').ContractAuthorization,
      context: object,
      access: Access,
    ): Awaitable<boolean>;
    publishBinary?(
      ref: BinaryReference,
      context: object,
      read: (offset: number, length: number) => Promise<Uint8Array>,
    ): Awaitable<boolean>;
  },
): {
  unit: string;
  /**
   * Refuses new calls (`EDETACHED`, status 503), waits up to `grace`
   * milliseconds (default 0) for active calls, cancels the rest, waits for
   * every call to settle, then removes the registered routes. `release` is
   * still served during the grace. An invalid `grace` rejects with
   * `TypeError`. Closing twice returns the same promise.
   */
  close(options?: { grace?: number }): Promise<void>;
};
export type CrdtState = Record<string, unknown>;
export interface CrdtStamp {
  time: number;
  replica: string;
}
export const KINDS: CrdtKind[];
export function diff(source: CrdtState, target: CrdtState): CrdtState;
export function merge(source: CrdtState, delta: CrdtState): CrdtState;
type RemovableSetKind = 'or-set' | 'rw-set';
export function setAdd(
  state: CrdtState,
  path: readonly string[],
  kind: 'g-set' | RemovableSetKind,
  values: readonly unknown[],
  stamp: CrdtStamp,
): CrdtState;
export function setRemove(
  state: CrdtState,
  path: readonly string[],
  kind: RemovableSetKind,
  values: readonly unknown[],
  stamp: CrdtStamp,
): CrdtState;
export function rgaInsert(
  state: CrdtState,
  path: readonly string[],
  index: number,
  values: readonly unknown[],
  stamp: CrdtStamp,
): CrdtState;
export function materialize(state: CrdtState): RecordFields;
export function isDelta(value: unknown): value is CrdtState;
export function assign(fields: RecordFields, stamp: CrdtStamp): CrdtState;
export function latestTime(state: CrdtState): number;
export function createUuid(): string;
/**
 * Builds a record id from strings: the JSON array text of the parts, so
 * component boundaries are kept and `JSON.parse(compoundId(...parts))`
 * returns the parts. Throws `TypeError` for no parts or a part that is not a
 * well-formed string, and `RangeError` when the result exceeds 1,024 UTF-8
 * bytes.
 */
export function compoundId(...parts: string[]): string;
export function canonical(value: unknown): string;
export function digest(domain: string, value: unknown): Promise<string>;
export interface Hash {
  update(chunk: string | Uint8Array): this;
  digest(format: 'hex'): string;
}
export function createHash(algorithm: 'sha256'): Hash;
