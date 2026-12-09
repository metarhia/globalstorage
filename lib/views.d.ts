import type { MutationOptions, Storage, StorageEvent } from '../globalstorage';
import type { Query, QueryResult } from './query';

export interface RecordFields {
  [field: string]: unknown;
}

export type RecordView<T extends RecordFields = RecordFields> = Record<T> & T;

export class Reference<T extends RecordFields = RecordFields> {
  constructor(storage: Storage, id: string, entity: string);
  readonly id: string;
  readonly entity: string;
  record(options?: { signal?: AbortSignal }): Promise<RecordView<T> | null>;
  toJSON(): string;
}

export class Record<T extends RecordFields = RecordFields> {
  private constructor();
  readonly id: string;
  readonly entity: string;
  readonly $type: string;
  readonly revision: string;
  readonly isDeleted: boolean;
  /**
   * Throws ECONFLICT while the record has competing revision heads, and
   * ELOCKED after a view of an encrypted entity was locked.
   */
  data(): T;
  delta(): Partial<T>;
  /**
   * A versioned view writes through an edit session on the heads it showed
   * when a change started its pending edits: a concurrent compatible change
   * merges, an incompatible one leaves the view conflicted. An expired or
   * released session is opened again on that base; when it is gone, the
   * save rejects with ECONFLICT and keeps `delta()`. A mutable view writes
   * on its revision.
   */
  save(): Promise<string>;
  /** An advisory reservation, never a write lock; `dispose` releases it. */
  reserve(options?: {
    duration?: number;
    signal?: AbortSignal;
  }): Promise<import('./editing').EditSession>;
  conflict(options?: {
    signal?: AbortSignal;
  }): Promise<import('./conflicts').ConflictDescriptor | null>;
  delete(): Promise<string | false>;
  refresh(options?: { signal?: AbortSignal }): Promise<void>;
  on(event: 'change' | 'delete', listener: (event: StorageEvent) => void): this;
  /**
   * The store locked: the view of an encrypted entity dropped its data and
   * pending changes and is disposed. Read a new view after unlock.
   */
  on(event: 'locked', listener: (event: { id: string }) => void): this;
  off(
    event: 'change' | 'delete' | 'locked',
    listener?: (event: StorageEvent | { id: string }) => void,
  ): this;
  /**
   * Also releases the view's edit session and reservation. A view of an
   * encrypted entity drops its data: reads and edits then throw ECLOSED.
   */
  dispose(): void;
}

export class Collection<T extends RecordFields = RecordFields> {
  constructor(storage: Storage, name: string);
  readonly name: string;
  insert(data: T, options?: MutationOptions): Promise<RecordView<T> | null>;
  get(id: string): Promise<T | null>;
  has(id: string): Promise<boolean>;
  set(id: string, data: T, options?: MutationOptions): Promise<string | false>;
  update(
    id: string,
    delta: Partial<T>,
    options?: MutationOptions,
  ): Promise<string | false>;
  delete(id: string): Promise<boolean>;
  record(
    id: string,
    options?: { signal?: AbortSignal },
  ): Promise<RecordView<T> | null>;
  query(query?: Omit<Query, 'entity'>): Promise<QueryResult<T>>;
}
