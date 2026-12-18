export type RecordStrategy = 'immutable' | 'mutable' | 'versioned';
/**
 * `log` keeps no records: its entries live in lists per scope, read and
 * written through `storage.entryLog()`. A log takes only `encrypt` and
 * `scope` and stays on this storage (`sync: 'local'`).
 */
export type EntityStrategy = RecordStrategy | 'log';

export type ScalarType =
  'string' | 'number' | 'boolean' | 'json' | 'object' | 'array';

export type FieldType = ScalarType | (string & {});

export type CrdtKind =
  | 'lww'
  | 'map'
  | 'counter'
  | 'g-counter'
  | 'g-set'
  | 'or-set'
  | 'rw-set'
  | 'mv'
  | 'rga';

export interface FieldOptions {
  type?: FieldType;
  required?: boolean;
  one?: string;
  many?: string;
  crdt?: CrdtKind;
  text?: boolean;
}

export type Field = FieldType | FieldOptions;
export type Entries<T> =
  | Readonly<Record<string, T>>
  | ReadonlyMap<string, T>
  | ReadonlyArray<readonly [string, T]>;

export type IndexDeclaration =
  | string
  | {
      name?: string;
      fields: readonly string[];
      unique?: boolean;
      text?: boolean;
    };

/**
 * `local`: never synchronized. `snapshot`: current states only; versioned
 * records travel as head versions with causal clocks. `history`: the
 * revision graph, versioned records only.
 */
export type SyncPolicy = 'local' | 'snapshot' | 'history';

/**
 * Editing history kept for versioned records (D11.1): `full` keeps every
 * revision, `compact` each head's chain down to its keyframe, `bounded`
 * what is within `bounds`, `state` the heads only. Heads, merge bases and
 * deletion heads are always kept. Mutable and immutable records accept only
 * `state`.
 */
export type RetentionPolicy = 'full' | 'compact' | 'bounded' | 'state';

/** Positive limits, at least one: revision levels below the heads, and ms. */
export interface RetentionBounds {
  count?: number;
  age?: number;
}

export interface EntityOptions {
  fields?: Entries<Field>;
  strategy?: EntityStrategy;
  version?: number;
  indexes?: readonly IndexDeclaration[];
  sign?: false | 'optional' | 'required';
  encrypt?: string;
  authority?: string | { keyId: string; epoch: number } | null;
  /**
   * Defaults to `history` for versioned records, `local` for logs, else
   * `snapshot`.
   */
  sync?: SyncPolicy;
  /** Defaults to `full` for versioned records, else `state`. */
  retention?: RetentionPolicy;
  /** Required with `bounded`, refused with any other policy. */
  bounds?: RetentionBounds;
  /** Unattended reconciliation of competing versioned heads. */
  conflicts?: import('./conflicts').ConflictPolicy;
  scope?: string;
  strict?: boolean;
  /**
   * False keeps writes of its records out of the change lists of a
   * storage with period hashes. Default true.
   */
  changes?: boolean;
  /**
   * A log whose entries are never erased: every append names the head it
   * was made against, and `erase` refuses, in copies too. Only with
   * strategy `log`.
   */
  ledger?: boolean;
}

/** Flat field declarations take precedence when policy-only shorthand is ambiguous. */
export type SchemaEntity = Entries<Field> | EntityOptions;
export type SchemaEntities = Entries<SchemaEntity>;

export interface Schema {
  entities?: SchemaEntities;
}

export interface Entity {
  readonly name: string;
  readonly strategy: EntityStrategy;
  readonly version: number;
  readonly fields: ReadonlyMap<
    string,
    {
      readonly name: string;
      readonly type: FieldType;
      readonly isNullable: boolean;
      readonly one: string;
      readonly many: string;
      readonly reference: string;
      readonly crdt: CrdtKind;
      readonly isText: boolean;
    }
  >;
  readonly references: readonly string[];
  readonly indexes: readonly IndexDeclaration[];
  readonly isAudited: boolean;
  readonly sign: NonNullable<EntityOptions['sign']>;
  readonly encrypt: string;
  readonly authority: EntityOptions['authority'];
  readonly sync: SyncPolicy;
  readonly retention: RetentionPolicy;
  readonly bounds: Readonly<RetentionBounds> | null;
  /** As configured; null means the default of the strategy. */
  readonly conflicts: import('./conflicts').ConflictPolicy | null;
  readonly scope: string;
  readonly isStrict: boolean;
  readonly hasChanges: boolean;
  readonly isLedger: boolean;
}
