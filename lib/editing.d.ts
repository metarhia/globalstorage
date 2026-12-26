/**
 * `local`: a `local` collection, never sent. `pending`: the uplink has not
 * acknowledged the current base and expiry. `acknowledged`: it has.
 * `released`: the session ended.
 */
export type EditRemoteState = 'local' | 'pending' | 'acknowledged' | 'released';

/**
 * `local`: this replica's session. `remote`: a client registered it with
 * this storage. `uplink`: the uplink reported it.
 */
export type EditOrigin = 'local' | 'remote' | 'uplink';

export interface EditOptions {
  /** An advisory reservation of the whole record; never a write lock. */
  reserve?: boolean;
  /** Milliseconds, default 600000, at most 3600000 (else `RangeError`). */
  duration?: number;
  /** Aborts before the session opens. */
  signal?: AbortSignal;
}

export interface EditRenewOptions {
  /** Milliseconds; defaults to the session's previous duration. */
  duration?: number;
}

export interface EditRegistration {
  /**
   * The id of a session of this replica (`origin: 'local'`), else a digest
   * of the id: only its owner can name a session in a request.
   */
  session: string;
  replica: string;
  origin: EditOrigin;
  started: number;
  expires: number;
  reserve: boolean;
}

/**
 * Durable before `storage.edit()` resolves; the uplink is told in the
 * background, so `remote` stays `pending` until it answers. Writes pass
 * `{ edit: session.session }`; a write whose base is gone rejects with
 * `ECONFLICT` ('Edit base is no longer available') and writes nothing.
 * Expiry ends the base's protection and revokes nothing.
 */
export class EditSession {
  private constructor();
  readonly session: string;
  readonly id: string;
  readonly entity: string;
  readonly scope: string;
  /** Revision hashes or version ids; `[]` for a new record; null if mutable. */
  readonly base: string[] | null;
  readonly started: number;
  readonly expires: number;
  readonly reserve: boolean;
  readonly remote: EditRemoteState;
  /** Other known registrations of the record. */
  readonly others: EditRegistration[];
  /** Resolves with the new expiry. */
  renew(options?: EditRenewOptions): Promise<number>;
  /** Resolves with false when the session was already released. */
  release(): Promise<boolean>;
}
