import { Emitter } from 'metautil';

export type JSONSafe =
  | string
  | number
  | boolean
  | null
  | { readonly [key: string]: JSONSafe }
  | readonly JSONSafe[];

export interface KeyPair {
  readonly publicKey: string;
  readonly privateKey: string;
}

export function generateKeys(): Promise<KeyPair>;
export function encrypt(data: unknown, publicKey: string): string;
export function decrypt(data: string, privateKey: string): unknown;
export function loadKeys(basePath: string): Promise<KeyPair>;

export interface KeyFiles {
  read(dir: string, filename: string): Promise<string | null>;
  write(dir: string, filename: string, content: string): Promise<void>;
}

export function memoizeLast<T>(fn: (pem: string) => T): (pem: string) => T;
export function loadKeyPair(
  files: KeyFiles,
  generateKeys: () => Promise<KeyPair>,
  basePath: string,
): Promise<KeyPair>;

export type CrdtDelta = Record<string, unknown>;

export interface CrdtStamp {
  readonly time: number;
  readonly replica: string;
}

export interface LwwRegister {
  readonly $lww: CrdtStamp & { readonly value: JSONSafe };
}

export type CrdtCounts = { readonly [replica: string]: number };

export interface CrdtCounter {
  readonly $counter: { readonly inc?: CrdtCounts; readonly dec?: CrdtCounts };
}

export type CrdtSetItem = string | number | boolean | null;

export type CrdtValue =
  LwwRegister | CrdtCounter | readonly CrdtSetItem[] | CrdtState;

export interface CrdtState {
  readonly [key: string]: CrdtValue;
}

export function diff(source: unknown, target: unknown): CrdtDelta;
export function merge(source: unknown, delta: unknown): unknown;
export function apply(source: unknown, deltas: readonly unknown[]): unknown;
export function materialize(state: unknown): unknown;
export function latestTime(state: unknown): number;
export function assign(
  fields: Record<string, unknown>,
  stamp: CrdtStamp,
): CrdtState;
export function increment(
  state: unknown,
  path: readonly string[],
  amount: number,
  replica: string,
): CrdtState;
export function isDelta(delta: unknown): delta is CrdtState;
export function isJson(value: unknown, depth: number): value is JSONSafe;
export function emitError(emitter: Emitter, error: Error): void;

export type RecordStrategy = 'mutable' | 'immutable' | 'versioned';

export interface RecordIdentity {
  readonly id: string;
  readonly entity: string;
  readonly scope: string;
  readonly strategy: RecordStrategy;
  readonly revision: string;
  readonly deleted: boolean;
}

export interface RecordView extends RecordIdentity {
  readonly data: Record<string, JSONSafe> | null;
  readonly resource: string | null;
  readonly parents: readonly string[];
  readonly historyComplete: boolean;
}

export interface RecordState extends RecordIdentity {
  readonly state: CrdtState;
  readonly resource?: string;
  readonly parents?: readonly string[];
  readonly provenance?: JSONSafe;
}

export interface MutationOptions {
  scope?: string;
  sync?: boolean;
  expectedRevision?: string | null;
  provenance?: JSONSafe;
}

export interface BinaryReference {
  readonly namespace: string;
  readonly digest: string;
  readonly size: number;
}

export interface BinaryManifest {
  readonly version: 1;
  readonly size: number;
  readonly chunkSize: number;
  readonly chunks: readonly string[];
  readonly digest: string;
}

export interface BinaryTransfer {
  id: string;
  namespace: string;
  manifest?: BinaryManifest | null;
}

export interface BinaryProgress {
  readonly id: string;
  readonly namespace: string;
  readonly size: number;
  readonly manifest: BinaryManifest | null;
  readonly received: readonly number[];
  readonly sealed: boolean;
}

export interface BinaryRange {
  offset?: number;
  length?: number;
  signal?: AbortSignal;
}

type MutationChange =
  | { op: 'assign'; fields: Record<string, JSONSafe> }
  | { op: 'increment'; path: readonly string[]; amount: number }
  | { op: 'join'; delta: CrdtState }
  | { op: 'delete' }
  | { op: 'policy'; sync: boolean }
  | { op: 'reset-state'; sync: false }
  | { op: 'evict-state'; sync: false }
  | {
      op: 'revise';
      fields: Record<string, JSONSafe>;
      parents?: readonly string[];
    };

export type Mutation = MutationOptions & {
  entity: string;
  id: string;
} & MutationChange;

export interface RecordFilter {
  field: string;
  op: 'eq' | 'ne' | 'lt' | 'lte' | 'gt' | 'gte' | 'exists';
  value: string | number | boolean | null;
}

export interface RecordCursor {
  readonly id: string;
  readonly missing: boolean;
  readonly sort: string | number | boolean | null;
}

export interface QueryOptions {
  entity?: string;
  scope?: string;
  includeDeleted?: boolean;
  filters?: readonly RecordFilter[];
  sort?: { field: string; order: 'asc' | 'desc' };
  cursor?: RecordCursor | null;
  limit?: number;
}

type MaybePromise<T> = T | Promise<T>;

export interface OutboundPolicy {
  authorize(record: RecordState): MaybePromise<boolean>;
  encode?(record: RecordState): MaybePromise<unknown>;
  signal?: AbortSignal;
}

export interface InboundPolicy {
  authorize(
    record: RecordState,
    previous: RecordState | null,
  ): MaybePromise<{ accept: boolean; sync?: boolean }>;
  decode?(record: unknown): MaybePromise<unknown>;
  confirm?(): MaybePromise<void>;
  origin?: string;
  signal?: AbortSignal;
}

export interface ExchangeCursor {
  mode?: 'recent' | 'state';
  key?: string;
  position?: number;
  horizon?: number;
}

export interface ReplicaOptions {
  path: string;
  loading?: 'lazy' | 'eager';
  cacheSize?: number;
  recent?: { segments?: number; segmentBytes?: number; ageMs?: number };
  strategy?: (entity: string) => RecordStrategy;
  validate?: (record: RecordState) => MaybePromise<boolean>;
}

export class Replica extends Emitter {
  constructor(options: ReplicaOptions);
  readonly id: string;
  readonly position: number;
  readonly clock: number;

  open(): Promise<Replica>;
  save(): Promise<void>;
  close(): Promise<void>;
  get(id: string): Promise<RecordView['data']>;
  state(id: string): Promise<CrdtState | null>;
  read(id: string): Promise<RecordView | null>;
  query(
    options?: QueryOptions,
    authorize?: (record: RecordView) => MaybePromise<boolean>,
  ): Promise<{ records: RecordView[]; cursor: RecordCursor | null }>;
  assign(
    entity: string,
    id: string,
    fields: Record<string, JSONSafe>,
    options?: MutationOptions,
  ): Promise<RecordView | null>;
  increment(
    entity: string,
    id: string,
    path: readonly string[],
    amount?: number,
    options?: MutationOptions,
  ): Promise<RecordView | null>;
  mutate(
    commands: readonly Mutation[],
    policy?: {
      signal?: AbortSignal;
      confirm?: () => boolean | void | Promise<boolean | void>;
    },
  ): Promise<RecordView[]>;
  beginBinary(options: BinaryTransfer): Promise<BinaryProgress>;
  appendBinary(
    transfer: string,
    bytes: Uint8Array,
    options?: { offset?: number },
  ): Promise<number>;
  writeBinaryChunk(
    transfer: string,
    index: number,
    bytes: Uint8Array,
  ): Promise<BinaryProgress>;
  patchBinary(
    transfer: string,
    offset: number,
    bytes: Uint8Array,
    options?: { signal?: AbortSignal },
  ): Promise<number>;
  resumeBinary(
    transfer: string,
    options?: { signal?: AbortSignal },
  ): Promise<BinaryProgress | null>;
  abortBinary(transfer: string): Promise<void>;
  sealBinary(
    transfer: string,
    options?: { signal?: AbortSignal },
  ): Promise<BinaryReference & { manifest: BinaryManifest }>;
  readPendingBinary(
    transfer: string,
    options?: BinaryRange,
  ): AsyncIterable<Uint8Array>;
  publishBinary(
    transfer: string,
    command: MutationOptions & {
      id: string;
      entity: string;
      fields?: Record<string, JSONSafe>;
      parents?: readonly string[];
    },
    options?: { signal?: AbortSignal; confirm?(): MaybePromise<void> },
  ): Promise<RecordView>;
  readBinary(
    id: string,
    options: BinaryRange | undefined,
    authorize: (record: RecordView) => MaybePromise<boolean>,
  ): AsyncIterable<Uint8Array>;
  linkBinary(
    source: string,
    command: MutationOptions & {
      id: string;
      entity: string;
      fields?: Record<string, JSONSafe>;
    },
    authorize: (record: RecordView) => MaybePromise<boolean>,
  ): Promise<RecordView>;
  binaryManifest(
    id: string,
    authorize: (record: RecordView) => MaybePromise<boolean>,
  ): Promise<BinaryManifest>;
  evictUnreferencedBinary(reference: BinaryReference): Promise<boolean>;
  exchange(
    cursor: ExchangeCursor | null,
    policy: OutboundPolicy,
  ): Promise<{
    records: unknown[];
    cursor: ExchangeCursor;
    more: boolean;
    isCurrent(): boolean;
  }>;
  receive(
    records: readonly unknown[],
    policy: InboundPolicy,
  ): Promise<RecordView[]>;

  on(
    event: 'change',
    listener: (event: {
      changes: readonly RecordView[];
      position: number;
      origin: string;
    }) => void,
  ): void;
  on(event: 'error', listener: (error: Error) => void): void;
  on(event: string, listener: (...args: any[]) => void): void;
}

export interface Block<T = unknown> {
  prev: string;
  timestamp: number;
  data: T;
}

export function calculateHash(data: JSONSafe): string;

export interface Blockchain {
  readonly path: string;
  tailHash: string;

  writeChain(): Promise<void>;
  addBlock(data: unknown): Promise<string>;
  writeBlock(block: Block): Promise<string>;
  readBlock(hash: string): Promise<Block>;
  validate(options?: { last?: number; from?: string }): Promise<boolean>;
}

export interface BlockchainConstructor {
  readonly prototype: Blockchain;
  new (basePath: string): Promise<Blockchain>;
}

export const Blockchain: BlockchainConstructor;

export interface ContractContext {
  storage: Storage;
  chain?: Blockchain;
}

export type ContractExecuteArgs = { id: string } & Record<string, unknown>;

export type ContractProcedure = (
  reader: DataReader,
  args: ContractExecuteArgs,
) => unknown | Promise<unknown>;

export class DataReader {
  constructor(storage: Storage);
  get(id: string): Promise<unknown>;
}

export class SmartContract {
  constructor(name: string, proc: ContractProcedure, context: ContractContext);
  readonly name: string;

  execute(args: ContractExecuteArgs): Promise<unknown>;

  static save(
    name: string,
    chain: Blockchain,
    proc: ContractProcedure,
  ): Promise<string>;
  static load(hash: string, context: ContractContext): Promise<SmartContract>;
}

export type SchemaEntity = { readonly [fieldName: string]: unknown };
export type SchemaEntities =
  { readonly [entityName: string]: SchemaEntity } | Map<string, SchemaEntity>;

export interface Schema {
  entities?: SchemaEntities;
  readonly [key: string]: unknown;
}

export interface StorageOptions {
  path?: string;
  name?: string;
  schema?: Schema;
}

export interface StorageDataOptions {
  encrypted?: boolean;
}

export interface PullReply {
  readonly source: string;
  readonly cursor: string;
  readonly records: readonly unknown[];
  readonly more: boolean;
}

export interface PushReply {
  readonly accepted: true;
  readonly applied: number;
}

export interface SyncClient {
  emit(name: string, data: unknown): unknown;
  on(name: 'close', listener: () => void): void;
  off?(name: 'close', listener: () => void): void;
}

export interface SyncContext {
  client?: SyncClient | null;
}

export interface SyncApi {
  subscribe(args: unknown, context: SyncContext): Promise<{ source: string }>;
  pull(
    args: { source?: string; cursor?: string },
    context: SyncContext,
  ): Promise<PullReply>;
  push(
    args: { records: readonly unknown[] },
    context: SyncContext,
  ): Promise<PushReply>;
}

export interface SyncAccess {
  version: string;
  inbound?: InboundPolicy;
  outbound?: OutboundPolicy;
}

export interface SyncServiceOptions {
  unit?: string;
  access(context: SyncContext): MaybePromise<SyncAccess | null>;
}

export class SyncError extends Error {
  constructor(message: string, code: number);
  readonly code: number;
}

export class SyncService {
  constructor(replica: Replica, options: SyncServiceOptions);
  readonly api: SyncApi;
  close(): void;
}

export interface MetacomUnitLike {
  on(name: string, listener: (data: never) => void): void;
  off(name: string, listener?: (data: never) => void): void;
  readonly [method: string]: unknown;
}

export interface MetacomLike {
  readonly active: boolean;
  readonly api: { readonly [unit: string]: MetacomUnitLike };
  load(...units: string[]): Promise<void>;
  on(name: 'open' | 'close', listener: () => void): void;
  off(name: 'open' | 'close', listener?: () => void): void;
}

export interface UplinkOptions {
  unit?: string;
  name?: string;
  endpoint: string;
  parent?: string | null;
  access(): MaybePromise<SyncAccess | null>;
}

export class Uplink extends Emitter {
  constructor(replica: Replica, metacom: MetacomLike, options: UplinkOptions);
  readonly link: { endpoint: string; parent: string | null };
  start(): void;
  stop(): void;
  switch(
    metacom: MetacomLike,
    options: UplinkOptions,
    approve: (endpoint: string) => MaybePromise<boolean>,
  ): Promise<void>;
  sync(): Promise<boolean>;
  on(event: 'error', listener: (error: Error) => void): void;
  on(event: string, listener: (...args: any[]) => void): void;
}

export interface Storage {
  readonly schema: Schema | null;
  readonly chain: Blockchain;

  saveData(
    id: string,
    data: unknown,
    options?: StorageDataOptions,
  ): Promise<void>;
  loadData(id: string): Promise<unknown | null>;
  validate(options?: { last?: number; from?: string }): Promise<boolean>;
  insert(data: unknown): Promise<string>;
  has(id: string): Promise<boolean>;
  get(id: string): Promise<unknown>;
  set(id: string, data: unknown): Promise<void>;
  delete(id: string): Promise<void>;
  update(id: string, delta: unknown): Promise<void>;
  swap(id: string, changes: unknown, prev: unknown): Promise<boolean>;
  record(id: string): Promise<Storage.StorageRecord>;
  hasRecord(id: string): boolean;
  referenceFields(type: string): string[];
}

export interface RecordUpdate {
  data: unknown;
  delta: Record<string, unknown>;
}

export interface GsRecord {
  readonly id: string;
  on(event: 'update', listener: (event: RecordUpdate) => void): void;
  data(): Promise<unknown>;
  delta(): Record<string, unknown>;
  save(): Promise<void>;
  delete(): Promise<void>;
}

declare class GsCollection {
  constructor(storage: Storage, name: string);
  readonly name: string;
  insert(data: unknown): Promise<GsRecord>;
  get(id: string): Promise<unknown | null>;
  delete(id: string): Promise<void>;
  update(id: string, delta: unknown): Promise<void>;
  record(id: string): Promise<GsRecord>;
}

declare const GsRecordCtor: {
  readonly prototype: GsRecord;
  new (id: string, storage: Storage): Promise<GsRecord>;
};

export interface StorageConstructor {
  readonly prototype: Storage;
  new (options?: StorageOptions): Promise<Storage>;
  Collection: typeof GsCollection;
  Record: typeof GsRecordCtor;
}

export const Storage: StorageConstructor;

export namespace Storage {
  export type StorageRecord = GsRecord;
  export type StorageCollection = GsCollection;
}

export function open(options?: StorageOptions): Promise<Storage>;
