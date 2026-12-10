import type { FileSystem } from '../globalstorage';
import type {
  KeyPurpose,
  KeyMaterial,
  KeyEncoding,
  EncodedKey,
  PurposeKeys,
} from './crypto';

export type NamedKeys<P extends KeyPurpose = KeyPurpose> = P extends KeyPurpose
  ? Readonly<PurposeKeys<P> & { id: string; purpose: P; version: number }>
  : never;
export type ImportedKeys<P extends KeyPurpose> = P extends 'data'
  ? { secretKey: CryptoKey | KeyMaterial }
  : { publicKey: CryptoKey | KeyMaterial; privateKey: CryptoKey | KeyMaterial };
export interface KeyStoreOptions {
  unlockKey?: CryptoKey | null;
}
export class KeyStore {
  constructor(files: FileSystem, options?: KeyStoreOptions);
  list(): Promise<string[]>;
  load(id: string, options?: { version?: number }): Promise<NamedKeys | null>;
  loadOrCreate<P extends KeyPurpose>(
    id: string,
    purpose: P,
  ): Promise<NamedKeys<P>>;
  import<P extends KeyPurpose>(
    id: string,
    purpose: P,
    material: ImportedKeys<P>,
  ): Promise<NamedKeys<P>>;
  export<F extends KeyEncoding = 'pem'>(
    id: string,
    format?: F,
    options?: { version?: number; private?: boolean },
  ): Promise<EncodedKey<F>>;
  rotate(id: string): Promise<NamedKeys>;
  remove(id: string): Promise<void>;
}
