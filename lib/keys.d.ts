import type { FileSystem } from '../globalstorage';
import type {
  KeyPurpose,
  KeyMaterial,
  KeyEncoding,
  EncodedKey,
  PurposeKeys,
} from './crypto';

// `privateKey` and `secretKey` throw ELOCKED once the session that loaded
// them ended (lock or close)
export type NamedKeys<P extends KeyPurpose = KeyPurpose> = P extends KeyPurpose
  ? Readonly<PurposeKeys<P> & { id: string; purpose: P; version: number }>
  : never;
export interface PublicKeys<P extends KeyPurpose = KeyPurpose> {
  readonly id: string;
  readonly purpose: P;
  readonly version: number;
  readonly publicKey: CryptoKey;
}
export type ImportedKeys<P extends KeyPurpose> = P extends 'data'
  ? { secretKey: CryptoKey | KeyMaterial }
  : { publicKey: CryptoKey | KeyMaterial; privateKey: CryptoKey | KeyMaterial };
/** A signing key pair the caller holds. */
export interface Signer {
  keyId: string;
  version?: number;
  publicKey: CryptoKey;
  privateKey: CryptoKey;
}
/**
 * A key of the key store, loaded for each signature; fails with ELOCKED
 * while the store is locked. Without `version` the newest one signs.
 */
export interface KeySigner {
  keyId: string;
  version?: number;
  publicKey?: CryptoKey;
  privateKey?: undefined;
}
/**
 * One version of a signing key as anyone may see it. From version 2 on,
 * the version before signs the link of both versions, their public keys
 * and `created` (`endorsement`), and this version signs it too (`proof`);
 * null where nothing does.
 */
export interface PublicKeyVersion {
  version: number;
  /**
   * Exact ISO time the version was made, by the storage's clock and never
   * before the version it follows; with periods, by the time they trust,
   * so every period an older version signed ends by it.
   */
  created: string;
  /** SPKI, base64url. */
  publicKey: string;
  endorsement: string | null;
  proof: string | null;
}
export interface PublicKeyHistory {
  id: string;
  purpose: 'sign';
  algorithm: string;
  /** Oldest first. */
  versions: PublicKeyVersion[];
}
export interface KeyHistoryCheck {
  /** The trusted version is there and every version is endorsed. */
  valid: boolean;
  /** The first problem, '' when valid. */
  reason: string;
  versions: {
    version: number;
    created: string;
    publicKey: string;
    /** Reached from the trusted version through links both sides signed. */
    endorsed: boolean;
  }[];
  /**
   * The key of `record.signerVersion` among the endorsed versions, null
   * for another, for something signed by the time `end`, in milliseconds:
   * a version signs until the next version in the history was created, so
   * false for a later `end` and without one. A later version may sign
   * earlier. A version the history leaves out bounds nothing: keep the
   * newest endorsed version as `trusted`, so a history without it is
   * refused. Period records are not checked with it: their checks take
   * the `publicKey` of `verifyNodeKeys`, which bounds a version by records.
   */
  publicKey(
    record: { signerVersion?: number },
    end: number,
  ): Promise<CryptoKey | null | false>;
}
/**
 * Checks the public history of a `sign` key, as `keys.publicHistory(id)`
 * gives it, from a version the caller kept, forward to the newest and back
 * to the oldest. Works in Node.js and browsers.
 */
export function verifyKeyHistory(
  history: unknown,
  trusted: { version: number; publicKey: string },
): Promise<KeyHistoryCheck>;
export type KeyProtectionState = 'unprotected' | 'locked' | 'unlocked';
export interface KeyProtection {
  sealed: boolean;
  epoch: number;
  derivation: unknown;
}
export interface KeySession {
  readonly signal: AbortSignal;
}
export interface KeyStoreOptions {
  unlockKey?: CryptoKey | null;
  validateUnlock?: (() => boolean) | null;
  /** Milliseconds `created` of a new version is taken from; `Date.now`. */
  now?: () => number;
}
export interface KeyWaitOptions {
  signal?: AbortSignal;
}
export class KeyStore {
  constructor(files: FileSystem, options?: KeyStoreOptions);
  readonly state: KeyProtectionState;
  readonly session: KeySession;
  protection(): Promise<KeyProtection>;
  ready(options?: KeyWaitOptions): Promise<void>;
  unlock(unlockKey: CryptoKey, options?: KeyWaitOptions): Promise<void>;
  lock(): Promise<void>;
  verify(unlockKey: CryptoKey): Promise<boolean>;
  protect(
    unlockKey: CryptoKey | null,
    options?: KeyWaitOptions & { derivation?: unknown },
  ): Promise<void>;
  list(): Promise<string[]>;
  load(
    id: string,
    options?: KeyWaitOptions & { version?: number },
  ): Promise<NamedKeys | null>;
  loadPublic(
    id: string,
    options?: { version?: number },
  ): Promise<PublicKeys | null>;
  loadOrCreate<P extends KeyPurpose>(
    id: string,
    purpose: P,
    options?: KeyWaitOptions,
  ): Promise<NamedKeys<P>>;
  import<P extends KeyPurpose>(
    id: string,
    purpose: P,
    material: ImportedKeys<P>,
    options?: KeyWaitOptions,
  ): Promise<NamedKeys<P>>;
  export<F extends KeyEncoding = 'pem'>(
    id: string,
    format?: F,
    options?: KeyWaitOptions & { version?: number; private?: boolean },
  ): Promise<EncodedKey<F>>;
  rotate(id: string, options?: KeyWaitOptions): Promise<NamedKeys>;
  /** Every version of a `sign` key, public parts only; EINVALID for others. */
  publicHistory(id: string): Promise<PublicKeyHistory | null>;
  remove(id: string): Promise<void>;
}
