import type { RecordFields } from './views';

export type QueryValue =
  | null
  | boolean
  | number
  | string
  | readonly QueryValue[]
  | { readonly [key: string]: QueryValue };

export interface QueryCondition {
  eq?: QueryValue;
  ne?: QueryValue;
  gt?: string | number | boolean;
  gte?: string | number | boolean;
  lt?: string | number | boolean;
  lte?: string | number | boolean;
  in?: readonly QueryValue[];
  prefix?: string;
}

export interface Query {
  entity: string;
  scope?: string | null;
  where?: Readonly<Record<string, QueryValue | QueryCondition>>;
  sort?: string | readonly string[];
  fields?: readonly string[];
  text?: string;
  textMode?: 'and' | 'or';
  /** Exclusive UUID continuation in default ascending record-ID order. */
  after?: string;
  offset?: number;
  limit?: number;
}

export interface QueryItem<T extends RecordFields = RecordFields> {
  id: string;
  entity: string;
  scope: string;
  revision: string;
  data: T;
}

export interface QueryResult<T extends RecordFields = RecordFields> {
  items: QueryItem<T>[];
  total: number | null;
  truncated: boolean;
  generation: number;
}
