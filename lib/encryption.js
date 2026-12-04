'use strict';

const AES_CHUNK_LIMIT = 4 * 1024 * 1024;
const AES_TAG_BYTES = 16;
const AES_BASE64_LIMIT = Math.ceil((AES_CHUNK_LIMIT + AES_TAG_BYTES) / 3) * 4;
const AES_BINARY_BLOCK = 16 * 1024;
const aesEncoder = new TextEncoder();
const aesDecoder = new TextDecoder('utf-8', { fatal: true });

const encryptionParameters = (iv, authenticatedData) => {
  if (!(iv instanceof Uint8Array) || iv.length !== 12) {
    throw new TypeError('Invalid AES-GCM nonce');
  }
  if (!(authenticatedData instanceof Uint8Array)) {
    throw new TypeError('AES-GCM metadata must be bytes');
  }
  return { name: 'AES-GCM', iv, additionalData: authenticatedData };
};

const sealBytes = async (key, nonce, bytes, metadata) => {
  const params = encryptionParameters(nonce, metadata);
  return new Uint8Array(await crypto.subtle.encrypt(params, key, bytes));
};

const openBytes = async (key, nonce, bytes, metadata) => {
  const params = encryptionParameters(nonce, metadata);
  return new Uint8Array(await crypto.subtle.decrypt(params, key, bytes));
};

const encryptChunk = async (key, bytes, metadata) => {
  if (!(bytes instanceof Uint8Array) || bytes.length > AES_CHUNK_LIMIT) {
    throw new RangeError('Invalid AES-GCM plaintext chunk');
  }
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  return { nonce, bytes: await sealBytes(key, nonce, bytes, metadata) };
};

const decryptChunk = async (key, chunk, metadata) => {
  const { nonce, bytes } = chunk;
  if (
    !(bytes instanceof Uint8Array) ||
    bytes.length < AES_TAG_BYTES ||
    bytes.length > AES_CHUNK_LIMIT + AES_TAG_BYTES
  ) {
    throw new RangeError('Invalid AES-GCM ciphertext chunk');
  }
  return openBytes(key, nonce, bytes, metadata);
};

const syncEncryption = (options) => {
  if (options === undefined || options === null) return null;
  const { key, context } = options;
  if (
    key?.algorithm?.name !== 'AES-GCM' ||
    typeof context !== 'string' ||
    context.length === 0 ||
    context.length > 256
  ) {
    throw new TypeError('Invalid synchronization encryption configuration');
  }
  return { key, context };
};

const encodeCipher = (bytes) => {
  const blocks = [];
  for (let i = 0; i < bytes.length; i += AES_BINARY_BLOCK) {
    blocks.push(
      String.fromCharCode(...bytes.subarray(i, i + AES_BINARY_BLOCK)),
    );
  }
  return btoa(blocks.join(''));
};

const decodeCipher = (text) => {
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < bytes.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
};

const syncMetadata = (context, frame) =>
  aesEncoder.encode(JSON.stringify(['globalstorage-sync-v1', context, frame]));

const sealSync = async (encryption, records, frame, signal) => {
  signal?.throwIfAborted();
  if (!encryption) return records;
  const { key, context } = encryption;
  const plain = aesEncoder.encode(JSON.stringify(records));
  const { nonce, bytes } = await encryptChunk(
    key,
    plain,
    syncMetadata(context, frame),
  );
  signal?.throwIfAborted();
  return { nonce: encodeCipher(nonce), ciphertext: encodeCipher(bytes) };
};

const openSync = async (encryption, encoded, frame, signal) => {
  signal?.throwIfAborted();
  if (!encryption) return encoded;
  const { nonce, ciphertext } = encoded ?? {};
  if (
    typeof nonce !== 'string' ||
    nonce.length !== 16 ||
    typeof ciphertext !== 'string' ||
    ciphertext.length > AES_BASE64_LIMIT
  ) {
    throw new TypeError('Invalid encrypted synchronization payload');
  }
  const { key, context } = encryption;
  const plain = await decryptChunk(
    key,
    { nonce: decodeCipher(nonce), bytes: decodeCipher(ciphertext) },
    syncMetadata(context, frame),
  );
  signal?.throwIfAborted();
  return JSON.parse(aesDecoder.decode(plain));
};

module.exports = {
  encryptChunk,
  decryptChunk,
  sealBytes,
  openBytes,
  syncEncryption,
  sealSync,
  openSync,
};
