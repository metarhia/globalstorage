import { Emitter } from 'metautil';

export type JSONSafe =
  | string
  | number
  | boolean
  | null
  | { readonly [key: string]: JSONSafe }
  | readonly JSONSafe[];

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
export function canonicalize<T extends JSONSafe>(value: T): T;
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
  readonly state: Record<string, unknown>;
  readonly delta?: true;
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
  size?: number;
  chunkSize?: number;
  digest?: string;
  signal?: AbortSignal;
}

export interface BinaryProgress {
  readonly id: string;
  readonly namespace: string;
  readonly size: number;
  readonly manifest: BinaryManifest | null;
  readonly received: readonly number[];
  readonly ranges: readonly (readonly [number, number])[];
  readonly sealed: boolean;
}

export interface BinaryRange {
  offset?: number;
  length?: number;
  signal?: AbortSignal;
}

export interface SealedBinary {
  readonly reference: BinaryReference;
  read(range?: BinaryRange): AsyncIterableIterator<Uint8Array>;
  manifest(): Promise<BinaryManifest>;
  close(): Promise<void>;
}

export interface OpenBinary {
  readonly id: string;
  progress(): Promise<BinaryProgress>;
  read(range?: BinaryRange): AsyncIterableIterator<Uint8Array>;
  write(
    bytes: Uint8Array,
    offset?: number,
    options?: { signal?: AbortSignal; overwrite?: boolean },
  ): Promise<number>;
  seal(options?: {
    signal?: AbortSignal;
  }): Promise<BinaryReference & { manifest: BinaryManifest }>;
  complete(): Promise<void>;
  abort(): Promise<void>;
  close(): Promise<void>;
}

export interface BinaryStorage {
  open(options: BinaryTransfer): Promise<OpenBinary>;
  open(options: {
    id: string;
    signal?: AbortSignal;
  }): Promise<OpenBinary | null>;
  open(options: {
    reference: BinaryReference;
    signal?: AbortSignal;
  }): Promise<SealedBinary>;
  open(
    options: {
      record: string;
    } & BinaryAccess,
  ): Promise<SealedBinary>;
  reference(id: string, options: BinaryAccess): Promise<BinaryReference>;
  publish(
    file: OpenBinary,
    command: MutationOptions & {
      id: string;
      entity: string;
      fields?: Record<string, JSONSafe>;
      parents?: readonly string[];
    },
    options?: {
      signal?: AbortSignal;
      permissions?: Permissions;
    },
  ): Promise<RecordView>;
  link(
    source: string,
    command: MutationOptions & {
      id: string;
      entity: string;
      fields?: Record<string, JSONSafe>;
    },
    options: BinaryAccess,
  ): Promise<RecordView>;
  pin(
    reference: BinaryReference & { record?: string },
    pinned?: boolean,
  ): Promise<boolean>;
  pins(signal?: AbortSignal): AsyncIterableIterator<{
    record: string;
    reference: BinaryReference;
  }>;
  evict(
    reference: BinaryReference,
    options: { remote: boolean },
  ): Promise<boolean>;
  discard(reference: BinaryReference): Promise<boolean>;
  gc(): Promise<number>;
}

export interface BinaryStreamWriter {
  write(bytes: Uint8Array): boolean;
  drain(): Promise<void>;
  end(): MaybePromise<void>;
  terminate(): MaybePromise<void>;
}

export function sendBinaryStream(
  stream: BinaryStreamWriter,
  source: AsyncIterable<Uint8Array>,
  options?: {
    length?: number;
    signal?: AbortSignal;
    check?(sent: number): MaybePromise<void>;
    finish?(): MaybePromise<void>;
  },
): Promise<void>;

export function receiveBinaryChunk(
  client: {
    createReadable(): AsyncIterable<Uint8Array> & {
      id: string;
      terminate(): Promise<void>;
    };
  },
  request: (stream: string) => Promise<{ id: string; size: number }>,
  length: number,
  options?: { signal?: AbortSignal },
): Promise<Uint8Array>;

export function downloadBinary(
  file: OpenBinary,
  source: (
    index: number,
    length: number,
    signal: AbortSignal,
  ) => Promise<Uint8Array>,
  options?: {
    signal?: AbortSignal;
    concurrency?: number;
    progress?(received: number, total: number): void;
  },
): Promise<void>;

export type PermissionOperation = 'read' | 'write' | 'delete' | 'sync';

export interface PermissionRule {
  operations: readonly PermissionOperation[];
  scopes?: readonly string[];
  namespaces?: readonly string[];
  entities?: readonly string[];
  ids?: readonly string[];
  fields?: Readonly<Record<string, string | number | boolean | null>>;
}

export class Permissions {
  constructor(rules?: readonly PermissionRule[], signal?: AbortSignal);
  readonly signal: AbortSignal;
  allows(
    operation: PermissionOperation,
    target: {
      scope?: string;
      namespace?: string;
      id?: string;
      entity?: string;
      resource?: string;
    },
    sync?: boolean,
  ): boolean;
  revoke(): void;
}

export function sealBytes(
  key: CryptoKey,
  nonce: Uint8Array,
  bytes: Uint8Array,
  metadata: Uint8Array,
): Promise<Uint8Array>;
export function openBytes(
  key: CryptoKey,
  nonce: Uint8Array,
  bytes: Uint8Array,
  metadata: Uint8Array,
): Promise<Uint8Array>;

export interface EncryptedChunk {
  nonce: Uint8Array;
  bytes: Uint8Array;
}

export function encryptChunk(
  key: CryptoKey,
  bytes: Uint8Array,
  metadata: Uint8Array,
): Promise<EncryptedChunk>;
export function decryptChunk(
  key: CryptoKey,
  chunk: EncryptedChunk,
  metadata: Uint8Array,
): Promise<Uint8Array>;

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

export interface QueryOptions {
  entity?: string;
  scope?: string;
  includeDeleted?: boolean;
  filters?: readonly RecordFilter[];
  sort?: { field: string; order: 'asc' | 'desc' };
  offset?: number;
  limit?: number;
  permissions?: Permissions;
}

type MaybePromise<T> = T | Promise<T>;

export interface RecordAccess {
  permissions: Permissions;
  signal?: AbortSignal;
}

export interface BinaryAccess extends RecordAccess {
  expectedRevision?: string;
  sync?: boolean;
  operation?: 'read' | 'write';
}

export interface ReceiveOptions extends RecordAccess {
  validate?(
    record: RecordState,
    previous: RecordState | null,
  ): MaybePromise<boolean>;
  relay?: boolean;
  origin?: string;
}

export interface ExchangeCursor {
  mode?: 'recent' | 'state';
  key?: string;
  position?: number;
  horizon?: number;
}

export interface ReplicaOptions {
  path: string;
  cacheSize?: number;
  recordBytes?: number;
  binary?: { maxFileSize?: number; chunkSize?: number };
  recent?: { segments?: number; segmentBytes?: number; ageMs?: number };
  revisions?: {
    maxDepth?: number;
    maxDeltaBytes?: number;
    maxReconstructionBytes?: number;
    maxRevisionBytes?: number;
  };
  strategy?: Record<string, RecordStrategy>;
  validate?: (record: RecordState) => MaybePromise<boolean>;
}

export class Replica extends Emitter {
  constructor(options: ReplicaOptions);
  readonly id: string;
  readonly position: number;
  readonly clock: number;
  readonly binary: BinaryStorage;
  readonly revisions: {
    history(
      resource: string,
      options?: RecordAccess,
    ): AsyncIterableIterator<RecordView>;
    merge(
      resource: string,
      parents?: readonly string[],
      options?: { signal?: AbortSignal },
    ): Promise<RecordView | null>;
    compact(
      resource: string,
      options?: { retain?: readonly string[] },
    ): Promise<string[]>;
  };

  open(): Promise<Replica>;
  close(): Promise<void>;
  get(id: string): Promise<RecordView['data']>;
  state(id: string): Promise<RecordState['state'] | null>;
  read(id: string, permissions?: Permissions): Promise<RecordView | null>;
  query(
    options?: QueryOptions,
    matches?: (record: RecordView) => MaybePromise<boolean>,
  ): Promise<{ records: RecordView[]; nextOffset: number | null }>;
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
    options?: { signal?: AbortSignal },
  ): Promise<RecordView[]>;
  exchange(
    cursor: ExchangeCursor | null,
    options: RecordAccess,
  ): Promise<{
    records: unknown[];
    cursor: ExchangeCursor;
    more: boolean;
  }>;
  receive(
    records: readonly unknown[],
    options: ReceiveOptions,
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

export function calculateHash(data: JSONSafe): string;
export interface IncrementalHash {
  update(input: string | Uint8Array): this;
  digest(encoding: 'hex'): string;
}
export function createHash(algorithm: 'sha256'): IncrementalHash;

export interface PullReply {
  readonly source: string;
  readonly cursor: string;
  readonly records: SyncRecords;
  readonly more: boolean;
}

type SyncRecords = readonly unknown[] | { nonce: string; ciphertext: string };

export interface SyncEncryption {
  key: CryptoKey;
  context: string;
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
    args: { records: SyncRecords },
    context: SyncContext,
  ): Promise<PushReply>;
  binaryManifest(
    args: BinarySyncResource,
    context: SyncContext,
  ): Promise<{ manifest: BinaryManifest }>;
  binaryChunk(
    args: BinarySyncResource & {
      stream: string;
      offset: number;
      length: number;
    },
    context: SyncContext,
  ): Promise<BinarySyncReceipt>;
  binaryUpload(
    args: BinarySyncResource & { manifest: BinaryManifest },
    context: SyncContext,
  ): Promise<{ missing: number[]; complete: boolean }>;
  binaryPut(
    args: BinarySyncResource & { stream: string; index: number },
    context: SyncContext,
  ): Promise<BinarySyncReceipt>;
}

export interface BinarySyncResource {
  record: string;
  digest: string;
}

export interface BinarySyncReceipt {
  id: string;
  size: number;
}

export interface BinarySyncOptions {
  signal?: AbortSignal;
  concurrency?: number;
  progress?(received: number, total: number): void;
}

export interface SyncServiceOptions {
  unit?: string;
  session(
    context: SyncContext,
    signal: AbortSignal,
  ): MaybePromise<Permissions | null>;
  relay?: boolean;
  encryption?: SyncEncryption;
  validate?(
    record: RecordState,
    previous: RecordState | null,
    context: SyncContext,
  ): MaybePromise<boolean>;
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
  session(signal: AbortSignal): MaybePromise<Permissions | null>;
  relay?: boolean;
  encryption?: SyncEncryption;
  maxTransfers?: number;
  validate?: ReceiveOptions['validate'];
}

export class Uplink extends Emitter {
  constructor(replica: Replica, metacom: MetacomLike, options: UplinkOptions);
  readonly link: { endpoint: string; parent: string | null };
  readonly binary: {
    download(id: string, options?: BinarySyncOptions): Promise<BinaryReference>;
    upload(id: string, options?: BinarySyncOptions): Promise<BinaryReference>;
    pin(id: string, pinned?: boolean): Promise<boolean>;
  };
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
