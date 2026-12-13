import type { CheckpointProof, CheckpointIssuer } from './checkpoints';
import type { Access, Storage } from '../globalstorage';

export interface ContractOptions {
  name: string;
  version: string | number;
  trust?: unknown;
}
export interface ContractDefinition extends ContractOptions {
  type: 'contract';
  source: string;
  trust: unknown;
}
export interface ReaderOptions {
  access?: Access;
  maxReads?: number;
  signal?: AbortSignal | null;
}
export type ObservedRead = [id: string, revision: string | null | undefined];
export class DataReader {
  constructor(storage: Storage, options?: ReaderOptions);
  readonly observed: ObservedRead[];
  get(id: string): Promise<unknown>;
  entityOf(id: string): Promise<string | null>;
  close(): boolean;
}
export interface ContractContext {
  target: string;
  invocation: string;
  signal: AbortSignal | null;
}
export type ContractProcedure<I = unknown, O = unknown> = (
  reader: DataReader,
  input: I,
  context: ContractContext,
) => O | Promise<O>;
export interface InvocationEvidence {
  contract: string;
  version: string | number;
  invocation: string;
  target: string;
  observed: ObservedRead[];
  result: string;
  status: 'ok';
}
export interface ExecuteOptions<I> extends ReaderOptions {
  target: string;
  entity?: string;
  input?: I;
  /**
   * The target revision the caller observed: with it, at most one
   * invocation commits a change of the target, so a retry after `ESTALE`,
   * `ECONNRESET` or a lost reply must pass it. A result equal to the
   * current state keeps the revision, so such a retry commits a second
   * invocation without changing the target. Without it, a retry is a new
   * invocation on the new state.
   */
  expected?: string;
}
export interface InvokeContract<I = unknown> {
  target: string;
  contract: string;
  input?: I;
  /** As in `ExecuteOptions`: a retry must pass it. */
  expected?: string;
}
export interface InvocationReference {
  target: string;
  contract: string;
  invocation: string;
  revision: string;
  block: string;
}
export interface InvocationPacket {
  signature: string;
  proof: CheckpointProof;
  receipt: InvocationReference & {
    protocol: 1;
    chain: string;
    signer: string;
    version: string | number;
    status: 'ok';
    result: string;
    timestamp: number;
  };
}
export type EvidenceResponse = InvocationPacket | { pending: true };
export interface ContractAuthorization {
  operation: 'invoke' | 'evidence';
  contract: string;
  target: string;
  entity: string;
  scope: string;
}
export class SmartContract<I = unknown, O = unknown> {
  private constructor();
  readonly name: string;
  readonly version: string | number;
  readonly hash: string;
  static verifyEvidence(
    packet: EvidenceResponse,
    reference: InvocationReference,
    issuer: CheckpointIssuer,
    output?: unknown,
  ): Promise<boolean>;
  static register<I, O>(
    procedure: ContractProcedure<I, O>,
    options: ContractOptions,
  ): Promise<string>;
  static unregister(hash: string): boolean;
  static save<I, O>(
    storage: Storage,
    procedure: ContractProcedure<I, O>,
    options: ContractOptions,
  ): Promise<string>;
  static load<I = unknown, O = unknown>(
    storage: Storage,
    hash: string,
    options?: {
      access?: Access;
      loader?: (
        definition: ContractDefinition,
        hash: string,
      ) => ContractProcedure<I, O> | Promise<ContractProcedure<I, O>>;
    },
  ): Promise<SmartContract<I, O>>;
  execute(
    storage: Storage,
    options: ExecuteOptions<I>,
  ): Promise<{
    result: O;
    revision: string;
    block: string;
    evidence: InvocationEvidence;
  }>;
}
