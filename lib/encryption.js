'use strict';

const AES_CHUNK_LIMIT = 4 * 1024 * 1024;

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
  if (!(bytes instanceof Uint8Array) || bytes.length > AES_CHUNK_LIMIT + 16) {
    throw new RangeError('Invalid AES-GCM ciphertext chunk');
  }
  return openBytes(key, nonce, bytes, metadata);
};

module.exports = { encryptChunk, decryptChunk, sealBytes, openBytes };
