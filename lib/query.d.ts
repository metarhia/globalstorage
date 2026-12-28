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

/**
 * Options other than these throw `TypeError('Unknown query option')`. A query
 * that sees the storage change twice in a row, which a permit callback can
 * cause by committing, rejects with `EBUSY` ('Storage changed during the
 * query'); retry it.
 */
export interface Query {
  entity: string;
  scope?: string | null;
  where?: Readonly<Record<string, QueryValue | QueryCondition>>;
  /** Without `sort` the order is unspecified: use `cursor` to page. */
  sort?: string | readonly string[];
  fields?: readonly string[];
  text?: string;
  textMode?: 'and' | 'or';
  /**
   * Continues the default order after the last record of a previous page:
   * pass `QueryResult.cursor` unchanged. Opaque; never build or parse it.
   * Not allowed with `sort`.
   */
  cursor?: string;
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
  /**
   * The number of matches, or null when it is not known: after a full page
   * in the default order (it would reveal whether more records follow), or
   * when the candidates were capped.
   */
  total: number | null;
  /**
   * True when a sorted query capped its candidates at 10,000. An ascending
   * page on one indexed scalar can use the index directly without a cap
   * when no extra predicates or permission callbacks need row data.
   */
  truncated: boolean;
  /**
   * Opaque position after the last item of a full page in the default
   * order, or null when no more items can follow. A full last page is
   * followed by one empty page. Always null with `sort` and with
   * `limit: 0`.
   */
  cursor: string | null;
  generation: number;
}
