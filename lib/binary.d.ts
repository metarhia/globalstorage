import type { FileSystem } from '../globalstorage.js';

export type BinaryHash = 'sha256' | 'tree';

/**
 * A binary is named by namespace, hash scheme and digest: equal digests under
 * different schemes are different binaries.
 */
export interface BinaryReference {
  readonly namespace: string;
  readonly hash: BinaryHash;
  readonly digest: string;
  readonly size?: number;
}

export interface SealedBinaryReference extends BinaryReference {
  readonly size: number;
}

export interface BinaryDraftReference {
  readonly namespace: string;
  readonly id: string;
}

export interface BinaryPreviewReference extends BinaryDraftReference {
  readonly size: number;
}

/**
 * 'sha256' digests the object and each chunk with SHA-256. 'tree' is the
 * RFC 9162 Merkle tree hash over 64 KiB leaves (0x00 leaf and 0x01 node
 * prefixes, SHA-256 of nothing when empty) with power-of-two chunks from
 * 64 KiB to 16 MiB; its chunk digests are subtree roots that combine into
 * the root, which is not the SHA-256 of the object.
 */
export interface BinaryManifest {
  readonly hash: BinaryHash;
  readonly size: number;
  readonly chunkSize: number;
  readonly digest: string;
  readonly chunks: readonly string[];
}

export type BinaryRange = readonly [start: number, end: number];

export interface BinaryProgress {
  readonly size: number | null;
  readonly length: number;
  readonly confirmed: number;
  readonly ranges: readonly BinaryRange[];
}

/**
 * Chunks one `open` checked of the bytes a crash left beyond the receipt:
 * 64 MiB at most, and the next `open` goes on where it stopped.
 */
export interface BinaryRecovery {
  readonly checked: number;
  readonly confirmed: number;
  readonly bytes: number;
}

export type BinaryEncryption =
  | Readonly<Record<string, string>>
  | ((namespace: string) => string | null | undefined);

export interface BinaryOptions {
  chunkSize?: number;
  /**
   * Bytes of all running reads and writes, 64 MiB by default. More of them
   * wait; a quarter, 16 MiB at most, is for reads alone. One operation above
   * the limit is a `RangeError`, as is a `writer()` whose buffer does not fit.
   */
  maxInflightBytes?: number;
  /**
   * Handles of the store's 256 that transfers of a storage service leave to
   * local callers, 32 by default.
   */
  reservedHandles?: number;
  encryption?: BinaryEncryption;
}

export interface BinaryStorageEstimate {
  readonly usage: number;
  readonly quota: number;
  readonly available: number;
}

/**
 * An entry to an encrypted namespace waits for the key store to unlock,
 * holding nothing; `signal` cancels the wait and store close rejects it
 * with ECLOSED. With `wait: false` it fails at once with ELOCKED.
 */
export interface BinaryEntryOptions {
  signal?: AbortSignal;
  wait?: boolean;
  /** Serves a remote caller: fails with ELIMIT before `reservedHandles`. */
  remote?: boolean;
}

export interface BinaryOpenOptions extends BinaryEntryOptions {
  namespace: string;
  id?: string;
  size?: number;
  manifest?: BinaryManifest;
  hash?: BinaryHash;
  existing?: boolean;
  recover?: boolean;
}

export interface BinaryStreamOptions {
  blockSize?: number;
  signal?: AbortSignal;
}

export interface BinaryWriteOptions {
  overwrite?: boolean;
  signal?: AbortSignal;
}

export interface BinaryWriterOptions {
  offset?: number;
  signal?: AbortSignal;
}

export type BinaryRead = (
  offset: number,
  length: number,
) => Promise<Uint8Array>;

export interface BinarySealOptions {
  signal?: AbortSignal;
  /** Publishes the binary only when it returns `true`. */
  authorize?: (
    reference: SealedBinaryReference,
    read: BinaryRead,
  ) => boolean | Promise<boolean>;
  published?: (reference: SealedBinaryReference) => unknown;
  /**
   * When a body is already published under the identity, keeps it and
   * removes the draft with its bytes once `published` has run, instead of
   * publishing the draft's bytes in its place. The bytes are checked as
   * always.
   */
  reuse?: boolean;
}

export interface BinaryReadHandle {
  readonly namespace: string;
  readonly size: number;
  read: BinaryRead;
  stream(
    offset?: number,
    length?: number,
    options?: BinaryStreamOptions,
  ): ReadableStream<Uint8Array>;
  close(): Promise<void>;
}

export interface BinaryBlobOptions {
  type?: string;
}

export interface BinaryBlobHandle extends BinaryReadHandle {
  /** Plain OPFS returns a lazy blob whose data is protected while open. */
  blob(options?: BinaryBlobOptions): Promise<Blob>;
}

export interface BinaryReader
  extends BinaryBlobHandle, Readonly<SealedBinaryReference> {
  readonly manifest: BinaryManifest;
}

export interface BinaryPreview
  extends BinaryBlobHandle, Readonly<BinaryPreviewReference> {}

export interface BinaryDraft extends BinaryDraftReference {
  readonly manifest: BinaryManifest | null;
  readonly recovery: BinaryRecovery;
  read: BinaryRead;
  stream(
    offset?: number,
    length?: number,
    options?: BinaryStreamOptions,
  ): ReadableStream<Uint8Array>;
  /**
   * A manifest-bound draft confirms whole chunks; unaligned pieces are kept
   * until they cover a chunk, which is then verified.
   */
  write(
    bytes: Uint8Array,
    offset?: number,
    options?: BinaryWriteOptions,
  ): Promise<BinaryProgress>;
  writer(options?: BinaryWriterOptions): WritableStream<Uint8Array>;
  truncate(size: number): Promise<BinaryProgress>;
  progress(): Promise<BinaryProgress>;
  seal(options?: BinarySealOptions): Promise<SealedBinaryReference>;
  close(): Promise<void>;
}

export interface BinaryEviction {
  /** Runs without a storage lock, so it may read the storage. */
  remoteAvailable(reference: SealedBinaryReference): boolean | Promise<boolean>;
}

export interface BinaryCollectionResult {
  readonly removed: readonly SealedBinaryReference[];
  readonly orphans: readonly string[];
  readonly busy: readonly SealedBinaryReference[];
  readonly invalid: readonly string[];
  /** Ids of the drafts removed, present only with `draftsBefore`. */
  readonly drafts?: readonly string[];
}

/** Identity keys `${hash}-${digest}` of the referenced binaries. */
export type BinaryMark = (
  namespace: string,
) => Iterable<string> | Promise<Iterable<string>>;

export interface BinaryCollectionOptions {
  /** Collect only these binaries of the namespace. */
  references?: Iterable<BinaryReference>;
  /**
   * Also removes drafts last written before this time, in ms since the
   * epoch, that no handle holds open. With `references: []` only drafts
   * are collected, without the reference scan.
   */
  draftsBefore?: number;
  signal?: AbortSignal;
}

export class BinaryStore {
  constructor(files: FileSystem, options?: BinaryOptions);
  estimate(): Promise<BinaryStorageEstimate | null>;
  validateManifest(
    reference: BinaryReference,
    manifest: BinaryManifest,
  ): Promise<BinaryManifest>;
  open(options: BinaryOpenOptions): Promise<BinaryDraft>;
  openSealed(
    reference: BinaryReference,
    options?: BinaryEntryOptions,
  ): Promise<BinaryReader>;
  openPreview(
    reference: BinaryPreviewReference,
    options?: BinaryEntryOptions,
  ): Promise<BinaryPreview>;
  manifest(reference: BinaryReference): Promise<BinaryManifest>;
  has(
    reference: BinaryReference,
    options?: BinaryEntryOptions,
  ): Promise<boolean>;
  pin(reference: BinaryReference, pinned?: boolean): Promise<boolean>;
  pins(namespace: string): Promise<BinaryReference[]>;
  evict(reference: BinaryReference, options: BinaryEviction): Promise<boolean>;
  remove(reference: BinaryReference): Promise<boolean>;
  discard(reference: BinaryDraftReference): Promise<boolean>;
  gc(
    namespace: string,
    mark: BinaryMark,
    options?: BinaryCollectionOptions,
  ): Promise<BinaryCollectionResult>;
  close(): Promise<void>;
}
