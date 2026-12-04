'use strict';

const MAX_TEXT_BYTES = 16 * 1024 * 1024;
const MAX_WRITE_BYTES = 4 * 1024 * 1024;
const storageDecoder = new TextDecoder('utf-8', {
  fatal: true,
  ignoreBOM: true,
});

const fileName = (name) => {
  if (
    typeof name !== 'string' ||
    !/^[A-Za-z0-9_.-]{1,255}$/.test(name) ||
    name.endsWith('.') ||
    /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(name)
  ) {
    throw new TypeError('Invalid storage filename');
  }
};

const validateReadLimit = (maxBytes) => {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) {
    throw new RangeError('Invalid storage read limit');
  }
};

const checkReadSize = (size, maxBytes) => {
  if (size > maxBytes) throw new RangeError('Storage file exceeds read limit');
};

const validateStorageText = (content) => {
  if (typeof content !== 'string') throw new TypeError('Expected storage text');
};

const validateRange = (offset, length) => {
  if (
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    !Number.isSafeInteger(length) ||
    length < 0 ||
    !Number.isSafeInteger(offset + length)
  ) {
    throw new RangeError('Invalid storage byte range');
  }
};

const validateWriteRange = (bytes, offset) => {
  if (!(bytes instanceof Uint8Array) || bytes.length > MAX_WRITE_BYTES) {
    throw new TypeError('Expected a bounded storage byte buffer');
  }
  validateRange(offset, bytes.length);
};

const reserveStorageWrite = (
  active,
  key,
  message = 'Storage replacement in progress',
) => {
  if (active.has(key)) throw new Error(message);
  active.add(key);
  return () => active.delete(key);
};

const yieldWorker = () =>
  globalThis.scheduler?.yield?.() ??
  new Promise((resolve) => {
    setTimeout(resolve, 0);
  });

module.exports = {
  MAX_TEXT_BYTES,
  MAX_WRITE_BYTES,
  fileName,
  validateReadLimit,
  checkReadSize,
  storageDecoder,
  validateStorageText,
  validateRange,
  validateWriteRange,
  reserveStorageWrite,
  yieldWorker,
};
