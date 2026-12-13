import type { FileSystem } from '../globalstorage';
import type {
  Blockchain,
  ChainHead,
  PrunedBlock,
  KeySigner,
  ResolvePublicKey,
  Signer,
} from './chain';
import type { KeyStore } from './keys';

export type PeriodLevel = 'epoch' | 'hour' | 'day' | 'month' | 'year';
export type RetainedLevel = Exclude<PeriodLevel, 'epoch'>;
export interface Period {
  level: PeriodLevel;
  start: number;
  end: number;
}
export interface Checkpoint extends Period {
  protocol: 1;
  chain: string;
  // The last sealed block, its record root and the anchor after it
  sealed: (ChainHead & { recordRoot: string | null; rotation: string }) | null;
  first: number | null;
  last: number | null;
  count: number;
  root: string;
  previous: string | null;
  prior?: { hash: string; level: PeriodLevel; start: number };
  children?: string[];
  signer: string;
  signerVersion: number;
  // The chain block that announced this key version for the series
  signerTrust: string;
  signature: string;
}
export type LeafKind = 'block' | 'commitment' | 'checkpoint';
export interface ProofStep {
  checkpoint: Checkpoint;
  index: number;
  path: string[];
}
export interface CheckpointProof {
  protocol: 1;
  leaf: { kind: LeafKind; hash: string };
  steps: ProofStep[];
}
// A fixed key is pinned: it verifies whatever version a checkpoint names.
// A lookup is asked for the exact signer version. Without either, a
// `Checkpoints` instance verifies each checkpoint with the key its chain
// announced for it, under a series root the signer or key store trusts.
export type CheckpointKey = CryptoKey | ResolvePublicKey;
export interface CheckpointOptions {
  signer?: Signer | KeySigner;
  // The raw key the series trusts until now: it endorses the announcement
  // of a raw `signer` with another key id or version
  previousSigner?: Signer | null;
  keyStore?: KeyStore;
  publicKey?: CheckpointKey;
  keys?: CheckpointKey;
  folder?: string;
  epochMs?: number;
  maxPendingBytes?: number;
  retention?: { level?: RetainedLevel };
  retainBlock?: (
    hash: string,
    data: unknown,
    isRecord: boolean,
  ) => boolean | Promise<boolean>;
  now?: () => number;
}
export const PERIOD_LEVELS: readonly PeriodLevel[];
export function periodOf(
  level: PeriodLevel,
  timeMs: number,
  epochMs?: number,
): Period;
export function parentPeriod(period: Period): Period | null;
export function leafHash(kind: LeafKind, hash: string): Promise<string>;
export function merkleRoot(leafHashes: readonly string[]): Promise<string>;
export function inclusionProof(
  leafHashes: readonly string[],
  index: number,
): Promise<string[]>;
export function verifyInclusion(options: {
  leaf: string;
  index: number;
  size: number;
  path: readonly string[];
  root: string;
}): Promise<boolean>;
export function hashCheckpoint(
  checkpoint: Omit<Checkpoint, 'signature'>,
): Promise<string>;
export function verifyProof(
  proof: CheckpointProof,
  trusted: Checkpoint,
  publicKey?: CheckpointKey | null,
): Promise<boolean>;
export interface CheckpointIssuer {
  chain: string;
  signer: string;
  publicKey: CryptoKey;
}
export interface AnchorReceipt {
  accepted: true;
  hash: string;
  period: Period;
  proof: CheckpointProof | null;
}
export function verifyCheckpoint(
  checkpoint: Checkpoint,
  issuer: CheckpointIssuer,
): Promise<boolean>;
export function verifyReceipt(
  commitment: Checkpoint,
  proof: CheckpointProof,
  trusted: Checkpoint,
  publicKey: CheckpointKey,
): Promise<boolean>;
export type AnchorComparison =
  'same' | 'extends' | 'rollback' | 'conflict' | 'unverifiable';
export function compareAnchor(
  trusted: Checkpoint,
  presented: Checkpoint,
  options?: {
    publicKey?: CheckpointKey;
    evidence?: readonly (Checkpoint | CheckpointProof)[];
  },
): Promise<AnchorComparison>;
export class Checkpoints {
  constructor(
    files: FileSystem,
    chain: Blockchain,
    options?: CheckpointOptions,
  );
  continuity(
    trusted: Checkpoint,
    presented: Checkpoint,
  ): Promise<(Checkpoint | CheckpointProof)[]>;
  next(after?: number | null): Promise<Checkpoint | null>;
  latest(): Promise<Checkpoint | null>;
  requireTail(): Promise<void>;
  read(level: PeriodLevel, start: number): Promise<Checkpoint | null>;
  seal(nowMs?: number): Promise<Checkpoint[]>;
  admit(
    commitment: Checkpoint,
    options?: {
      publicKey?: CheckpointKey;
      chain?: string;
      signer?: string;
      signal?: AbortSignal;
      evidence?: (Checkpoint | CheckpointProof)[];
      now?: number;
    },
  ): Promise<{ period: Period; accepted: true; hash: string }>;
  proof(blockHash: string): Promise<CheckpointProof | null>;
  receipt(commitmentHash: string): Promise<CheckpointProof | null>;
  invocation(
    reference: import('./contract').InvocationReference,
  ): Promise<import('./contract').EvidenceResponse | null>;
  covers(marker: PrunedBlock): Promise<boolean>;
  prune(options?: {
    before?: number;
    pinned?: readonly string[];
    level?: RetainedLevel;
  }): Promise<{ blocks: number; periods: number; proofs: number }>;
}
