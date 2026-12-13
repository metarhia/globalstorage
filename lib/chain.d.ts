import type { FileSystem } from '../globalstorage';
import type { Checkpoints, Period } from './checkpoints';
import type { KeyStore } from './keys';

export interface Signer {
  keyId: string;
  publicKey: CryptoKey;
  privateKey: CryptoKey;
}
// Loaded from the key store for each signature; fails with ELOCKED while
export interface KeySigner {
  keyId: string;
  version?: number;
  publicKey?: CryptoKey;
  privateKey?: undefined;
}
export type ResolvePublicKey = (
  id: string,
) => CryptoKey | null | Promise<CryptoKey | null>;
export interface ChainOptions {
  files: FileSystem;
  chain?: string;
  folder?: string;
  signer?: Signer | KeySigner | null;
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
  signer?: string;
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
export function openChain(options: ChainOptions): Promise<Blockchain>;
export function hashBlock(block: Block): Promise<string>;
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
    sealed: (ChainHead & { recordRoot: string | null }) | null,
  ): Promise<void>;
  readBlock(hash: string): Promise<Block | PrunedBlock>;
  writeBlock(block: Block): Promise<string>;
  markPruned(
    hash: string,
    marker: { period: Period; checkpoint: string } | null,
    block?: Block,
  ): Promise<void>;
  validate(options?: ValidationOptions): Promise<ChainValidation>;
}
