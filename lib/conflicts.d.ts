export type ConflictStrategy =
  | 'automatic'
  | 'manual'
  | 'prefer-local'
  | 'prefer-remote'
  | 'prefer-authority'
  | 'keep-both'
  | 'custom';

/**
 * Entity option `conflicts`, versioned records only. Default `automatic`;
 * an `authority` implies `prefer-authority`. Strategies that need a user
 * (`manual`, `prefer-local`, `prefer-remote`) are `ESCHEMA` here.
 */
export type ConflictPolicy =
  'automatic' | 'keep-both' | 'prefer-authority' | { custom: string };

export type ConflictOrigin = 'local' | 'remote' | 'unknown';

/** '' when the heads merge without conflict. */
export type ConflictReason =
  '' | 'conflict' | 'missing' | 'ambiguous' | 'unrelated' | 'limit';

export interface ConflictVersion {
  revision: string;
  value: unknown;
  deleted: boolean;
}

export interface ConflictHead extends ConflictVersion {
  origin: ConflictOrigin;
}

export interface ConflictDescriptor {
  id: string;
  entity: string;
  scope: string;
  /** Pass to `resolve`: a changed conflict rejects with ECONFLICT. */
  key: string;
  reason: ConflictReason;
  stale: boolean;
  kept: boolean;
  since: number | null;
  heads: ConflictHead[];
  base: ConflictVersion | null;
  /** The base with every non-conflicting change; null without a base. */
  merged: unknown;
  /** Conflicting paths within the value; `[]` is the whole record. */
  paths: string[][];
}

export interface ConflictSummary {
  id: string;
  entity: string;
  scope: string;
  key: string;
  heads: string[];
  stale: boolean;
  kept: boolean;
  since: number | null;
}

export interface ConflictQuery {
  entity?: string;
  scope?: string;
  /** Opaque: pass `ConflictPage.cursor` unchanged. */
  cursor?: string | null;
  /** 1 to 1024, default 100. */
  limit?: number;
}

export interface ConflictPage {
  items: ConflictSummary[];
  cursor: string | null;
}

export type RefusalDirection = 'pull' | 'push';

/**
 * A record a pull did not apply, or a pushed one the uplink did not, because
 * of what it carries; its content is not kept. One entry per record id,
 * direction and session: a later refusal in the same session replaces it.
 */
export interface RefusedRecord {
  id: string;
  entity: string;
  scope: string;
  /** The refused revision, or null when the message named none. */
  revision: string | null;
  /**
   * `EACCESS`, `EPROTOCOL`, `ESCHEMA`, `EIMMUTABLE`, `EUNIQUE`, `ESCOPE`,
   * `EENTITY`, `ELIMIT` or `ECLOCK`; `ECONFLICT` for a pushed history that
   * the uplink had no room for, which the session sends again by itself.
   */
  code: string;
  message: string;
  /** The uplink's `peer` option, else its URL. */
  peer: string;
  /** The uplink session's key, as `sync.replicas()` lists it. */
  source: string;
  /** `pull`: refused here; `push`: refused by the uplink. */
  direction: RefusalDirection;
  /** When it was refused, ms since the epoch. */
  time: number;
}

export interface RefusedQuery {
  entity?: string;
  scope?: string;
  source?: string;
  direction?: RefusalDirection;
  /** Opaque: pass `RefusedPage.cursor` unchanged. */
  cursor?: string | null;
  /** Entries read, 1 to 1024, default 100; filters apply after. */
  limit?: number;
}

export interface RefusedPage {
  items: RefusedRecord[];
  cursor: string | null;
}

export interface ResolveOptions {
  key: string;
  strategy: ConflictStrategy;
  /** The preferred head for `prefer-*`, instead of the origins. */
  prefer?: string;
  /** The value built by the user for `manual`. */
  value?: unknown;
  /** The registered resolver for `custom`. */
  resolver?: string;
  /** Signs the result; a record with a signature is signed without it. */
  sign?: boolean;
  signal?: AbortSignal;
}

/** Deep-frozen; no time, replica or origin. */
export interface ResolverInput {
  readonly id: string;
  readonly entity: string;
  readonly scope: string;
  readonly base: Readonly<ConflictVersion> | null;
  readonly heads: readonly Readonly<ConflictVersion>[];
  readonly paths: readonly (readonly string[])[];
}

/** null keeps the heads. */
export type ResolverOutput = { value: unknown } | { deleted: true } | null;

/**
 * Local code registered with `open({ resolvers })`. Used unattended it must
 * be deterministic in its input; a throw or null keeps the conflict.
 */
export type ConflictResolver = (
  input: ResolverInput,
) => ResolverOutput | Promise<ResolverOutput>;
