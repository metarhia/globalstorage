'use strict';

const hashEncoder = new TextEncoder();

const calculateHash = async (data) => {
  const input = hashEncoder.encode(JSON.stringify(data));
  const digest = await crypto.subtle.digest('SHA-256', input);
  let hex = '';
  for (const byte of new Uint8Array(digest)) {
    hex += byte.toString(16).padStart(2, '0');
  }
  return hex;
};

module.exports = { calculateHash };
