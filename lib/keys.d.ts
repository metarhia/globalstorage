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
  remove(id: string): Promise<void>;
}
