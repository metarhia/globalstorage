import type { FileSystem } from '../globalstorage';
import type { Checkpoint, Checkpoints, Period } from './checkpoints';
import type { KeyStore } from './keys';

// A raw private key signs outside password protection; its blocks and
// checkpoints name `version`, 1 by default
export interface Signer {
  keyId: string;
  version?: number;
  publicKey: CryptoKey;
  privateKey: CryptoKey;
}
// Loaded from the key store for each signature; fails with ELOCKED while
// the store is locked. The version is resolved once: the current one
// unless given
export interface KeySigner {
  keyId: string;
  version?: number;
  publicKey?: CryptoKey;
  privateKey?: undefined;
}
// The public key of exactly this version of the key, or null. A chain asks
// it only for its root version: the genesis signer. A checkpoint lookup
// also receives the checkpoint it verifies.
export type ResolvePublicKey = (
  id: string,
  version: number,
  checkpoint?: Checkpoint,
) => CryptoKey | null | Promise<CryptoKey | null>;
export interface ChainOptions {
  files: FileSystem;
  chain?: string;
  folder?: string;
  signer?: Signer | KeySigner | null;
  // The raw key the chain trusts until now: it endorses the announcement
  // of a raw `signer` with another key id or version
  previousSigner?: Signer | null;
  keys?: ResolvePublicKey;
  keyStore?: KeyStore;
  now?: () => number;
}
export interface ChainHead {
  hash: string;
  sequence: number;
}
export interface RecordRouting {
  count: number;
  id: string;
  checksum: string | null;
  links: [bit: number, hash: string][];
}
export interface BlockHeader {
  chain: string;
  sequence: number;
  previous: string | null;
  timestamp: number;
  // The newest anchor before this block: the genesis or a rotation. Its
  // announced key signs this block. Null only for the genesis.
  rotation: string | null;
  signer?: string;
  signerVersion?: number;
  signature?: string;
}
export type RecordBlockHeader = BlockHeader & {
  record: true;
  routing: RecordRouting;
  dataHash: string;
};
export type Block = (
  | RecordBlockHeader
  | (BlockHeader & {
      record?: undefined;
      recordRoot: string | null;
    })
) & {
  data: unknown;
  pruned?: false;
};
export interface PrunedBlock {
  hash: string;
  sequence?: number;
  pruned: true;
  chain: string;
  timestamp?: number;
  previous?: string | null;
  checkpoint?: string;
  period?: Period;
  header?: RecordBlockHeader;
}
export interface PreparedBlock {
  hash: string;
  block: Block;
}
export interface ChainValidation {
  valid: boolean;
  count: number;
  detail: 'full' | 'summarized' | 'missing';
  reason?: string;
}
export interface ValidationOptions {
  from?: string;
  last?: number;
  checkpoints?: Checkpoints;
}
// A chain walks its tail back to the genesis before it appends. Once
// checkpoints pruned it, it appends only after `Checkpoints#requireTail`
// (or `verifyTail` with the latest sealed range) verified its tail.
export function openChain(options: ChainOptions): Promise<Blockchain>;
export function hashBlock(block: Block): Promise<string>;
// The genesis and rotation blocks: kept from pruning
export function isAnchorBlock(block: Block | BlockHeader): boolean;
// A rotation block's data. A series root has no `from`, `trust` or
// `endorsement`. Both signatures cover `gs:key-rotation:1` over
// `{ chain, previous, series, from, to, trust, until }`.
export interface KeyRotation {
  type: 'rotation';
  series: string;
  from: { key: string; version: number } | null;
  to: { key: string; version: number; publicKey: string };
  trust: string | null;
  endorsement: string | null;
  proof: string;
  // For a checkpoint series rotation: the end of the last period the
  // retired version sealed; it signs no period that ends later
  until: number | null;
}
export interface Announcement {
  hash: string;
  sequence: number;
  key: string;
  version: number;
  publicKey: CryptoKey;
  until: number | null;
}
export interface AnnounceOptions {
  previousSigner?: Signer | null;
  keyStore?: KeyStore | null;
  // Asked inside the chain lock when the announcement retires a version
  until?: number | null | (() => Promise<number | null>);
}
export function chainExists(
  files: FileSystem,
  folder?: string,
): Promise<boolean>;
export interface RecordAudit {
  id: string;
  entity: string;
  operation: string;
  revision?: string | null;
  sequence: number;
  previous?: string | null;
  checksum?: string | null;
  schema?: string | null;
  origin?: string | null;
}
export function auditData(
  options: RecordAudit,
): Required<RecordAudit> & { type: 'record' };
export class Blockchain {
  constructor(options: ChainOptions);
  readonly id: string;
  readonly folder: string;
  readonly tail: ChainHead;
  open(chain?: string): Promise<void>;
  head(): Promise<ChainHead>;
  serialize<T>(fn: () => Promise<T>): Promise<T>;
  addBlock(data: unknown): Promise<string>;
  publishRecord<T>(
    data: unknown,
    callback: (prepared: PreparedBlock) => Promise<T>,
  ): Promise<T>;
  prepare(data: unknown): Promise<PreparedBlock>;
  commit(prepared: PreparedBlock): Promise<string>;
  recover(candidate: string | null, isCommitted: boolean): Promise<ChainHead>;
  latestRecord(
    id: string,
  ): Promise<{ hash: string; checksum: string | null } | null>;
  recordRoot(): Promise<string | null>;
  recordCount(): Promise<number>;
  verifyTail(
    sealed:
      (ChainHead & { recordRoot: string | null; rotation: string }) | null,
  ): Promise<void>;
  announcements(series: string): Promise<Announcement[]>;
  announce(
    series: string,
    signer: Signer | KeySigner,
    options?: AnnounceOptions,
  ): Promise<Announcement>;
  readBlock(hash: string): Promise<Block | PrunedBlock>;
  writeBlock(block: Block): Promise<string>;
  /**
   * @internal Used by `Checkpoints#prune` only. A chain pruned by any other
   * caller has no checkpoints to cover its markers: it can no longer append.
   */
  markPruned(
    hash: string,
    marker: { period: Period; checkpoint: string } | null,
    block?: Block,
  ): Promise<void>;
  validate(options?: ValidationOptions): Promise<ChainValidation>;
}
