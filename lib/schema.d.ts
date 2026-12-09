export type RecordStrategy = 'immutable' | 'mutable' | 'versioned';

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
  | 'aw-set'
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
      multi?: boolean;
      text?: boolean;
    };

export interface EntityOptions {
  fields?: Entries<Field>;
  strategy?: RecordStrategy;
  version?: number;
  indexes?: readonly IndexDeclaration[];
  audit?: boolean;
  sign?: false | 'optional' | 'required';
  encrypt?: string;
  authority?: string | { keyId: string; epoch: number } | null;
  sync?: 'sync' | 'local';
  scope?: string;
  strict?: boolean;
}

/** Flat field declarations take precedence when policy-only shorthand is ambiguous. */
export type SchemaEntity = Entries<Field> | EntityOptions;
export type SchemaEntities = Entries<SchemaEntity>;

export interface Schema {
  entities?: SchemaEntities;
}

export interface Entity {
  readonly name: string;
  readonly strategy: RecordStrategy;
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
  readonly sync: NonNullable<EntityOptions['sync']>;
  readonly scope: string;
  readonly isStrict: boolean;
}
