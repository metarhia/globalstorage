export type PairPurpose = 'sign' | 'agree' | 'wrap' | 'ed25519' | 'x25519';
export type KeyPurpose = PairPurpose | 'data';
export type KeyKind = 'public' | 'private' | 'secret';
export type KeyBytes = Uint8Array | ArrayBuffer;
export type KeyMaterial = string | JsonWebKey | KeyBytes;
export type KeyEncoding = 'pem' | 'spki' | 'pkcs8' | 'raw' | 'jwk';
export type EncodedKey<F extends KeyEncoding> = F extends 'pem'
  ? string
  : F extends 'jwk'
    ? JsonWebKey
    : Uint8Array;
export interface PairKeys {
  publicKey: CryptoKey;
  privateKey: CryptoKey;
  secretKey: null;
}
export interface SecretKeys {
  publicKey: null;
  privateKey: null;
  secretKey: CryptoKey;
}
export type PurposeKeys<P extends KeyPurpose> = P extends 'data'
  ? SecretKeys
  : PairKeys;
export interface EncryptedEnvelope {
  version: 1;
  key: string;
  frame: string;
}
export const KEY_PROFILES: Readonly<Record<KeyPurpose, string>>;
export function cryptoBase64Url(data: KeyBytes): string;
export function cryptoFromBase64Url(text: string): Uint8Array;
/** Generates extractable Web Crypto keys with usages for the selected purpose. */
export function generateKeys<P extends KeyPurpose>(
  purpose: P,
): Promise<PurposeKeys<P>>;
/** Imports a native CryptoKey. Private and secret keys default to non-extractable. */
export function importKey(
  material: KeyMaterial,
  purpose: KeyPurpose,
  kind: KeyKind,
  options?: { extractable?: boolean },
): Promise<CryptoKey>;
/** Exports an extractable key in a format supported by its algorithm. */
export function exportKey<F extends KeyEncoding>(
  key: CryptoKey,
  format: F,
): Promise<EncodedKey<F>>;
export function sealBytes(
  key: CryptoKey,
  bytes: KeyBytes,
  context: unknown,
): Promise<Uint8Array>;
export function openBytes(
  key: CryptoKey,
  frame: Uint8Array,
  context: unknown,
): Promise<Uint8Array>;
export function sealJson(
  key: CryptoKey,
  value: unknown,
  context: unknown,
): Promise<Uint8Array>;
export function openJson(
  key: CryptoKey,
  frame: Uint8Array,
  context: unknown,
): Promise<unknown>;
export function sealText(
  key: CryptoKey,
  value: unknown,
  context: unknown,
): Promise<string>;
export function openText(
  key: CryptoKey,
  text: string,
  context: unknown,
): Promise<unknown>;
export function sign(
  key: CryptoKey,
  domain: string,
  value: unknown,
): Promise<string>;
export function verify(
  key: CryptoKey,
  domain: string,
  value: unknown,
  signature: string,
): Promise<boolean>;
/** As `sign` and `verify`, by the kind of the key: P-256 or Ed25519. */
export function signAs(
  key: CryptoKey,
  domain: string,
  value: unknown,
): Promise<string>;
export function verifyAs(
  key: CryptoKey,
  domain: string,
  value: unknown,
  signature: string,
): Promise<boolean>;
export function deriveSessionKeys(
  privateKey: CryptoKey,
  peer: CryptoKey,
  transcript: unknown,
  isInitiator: boolean,
): Promise<{ send: CryptoKey; receive: CryptoKey }>;
export function sealEnvelope(
  publicKey: CryptoKey,
  value: unknown,
  context: unknown,
): Promise<EncryptedEnvelope>;
export function openEnvelope(
  privateKey: CryptoKey,
  envelope: EncryptedEnvelope,
  context: unknown,
): Promise<unknown>;
export function checkKeyPair(
  purpose: PairPurpose,
  publicKey: CryptoKey,
  privateKey: CryptoKey,
): Promise<boolean>;
export function assertKey(
  key: unknown,
  purpose: KeyPurpose,
  kind: KeyKind,
): asserts key is CryptoKey;
