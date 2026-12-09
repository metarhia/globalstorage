export * from './lib/binary';
export * from './lib/media';
export { KeyStore, verifyKeyHistory } from './lib/keys';
export type * from './lib/keys';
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
