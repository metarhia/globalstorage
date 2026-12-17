import type { BinaryReference, SealedBinaryReference } from './lib/binary';
import type { RecordFields } from './lib/views';
import type { CrdtKind } from './lib/schema';
export * from './lib/views';
export type * from './lib/schema';
export type * from './lib/query';
export * from './lib/binary';
export * from './lib/media';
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
