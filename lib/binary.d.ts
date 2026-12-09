import type { FileSystem } from '../globalstorage.js';

export interface BinaryReference {
  readonly namespace: string;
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

export type BinaryHash = 'sha256' | 'tree';

export interface BinaryManifest {
  readonly size: number;
  readonly chunkSize: number;
  readonly digest: string;
  readonly chunks: readonly string[];
  readonly hash?: BinaryHash;
}

export type BinaryRange = readonly [start: number, end: number];

export interface BinaryProgress {
  readonly size: number | null;
  readonly length: number;
  readonly confirmed: number;
  readonly ranges: readonly BinaryRange[];
}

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
  maxBytes?: number;
  maxInflightBytes?: number;
  encryption?: BinaryEncryption;
}

export interface BinaryOpenOptions {
  namespace: string;
  id?: string;
  size?: number;
  manifest?: BinaryManifest;
  hash?: BinaryHash;
  existing?: boolean;
  recover?: boolean;
  signal?: AbortSignal;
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
  authorize?: (
    reference: SealedBinaryReference,
    read: BinaryRead,
  ) => boolean | void | Promise<boolean | void>;
  published?: (reference: SealedBinaryReference) => unknown;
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

export interface BinaryReader extends BinaryReadHandle {
  readonly digest: string;
  blob(options?: BinaryBlobOptions): Promise<Blob>;
}

export interface BinaryPreview extends BinaryReadHandle {
  readonly digest: null;
  blob(options?: BinaryBlobOptions): Promise<Blob>;
}

export interface BinaryDraft extends BinaryDraftReference {
  readonly manifest: BinaryManifest | null;
  readonly recovery: BinaryRecovery;
  read: BinaryRead;
  stream(
    offset?: number,
    length?: number,
    options?: BinaryStreamOptions,
  ): ReadableStream<Uint8Array>;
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
  remoteAvailable(reference: SealedBinaryReference): boolean | Promise<boolean>;
}

export interface BinaryCollectionResult {
  readonly removed: readonly string[];
  readonly orphans: readonly string[];
  readonly busy: readonly string[];
  readonly invalid: readonly string[];
}

export type BinaryMark = (
  namespace: string,
) => Iterable<string> | Promise<Iterable<string>>;

export interface BinaryCollectionOptions {
  digests?: Iterable<string>;
  signal?: AbortSignal;
}

export class BinaryStore {
  constructor(files: FileSystem, options?: BinaryOptions);
  open(options: BinaryOpenOptions): Promise<BinaryDraft>;
  openSealed(reference: BinaryReference): Promise<BinaryReader>;
  openPreview(reference: BinaryPreviewReference): Promise<BinaryPreview>;
  manifest(reference: BinaryReference): Promise<BinaryManifest>;
  has(reference: BinaryReference): Promise<boolean>;
  receive(
    draft: BinaryDraft,
    offset: number,
    bytes: Uint8Array,
    options?: { signal?: AbortSignal },
  ): Promise<BinaryProgress>;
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
