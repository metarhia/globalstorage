'use strict';

const SHA256_INITIAL = new Uint32Array([
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c,
  0x1f83d9ab, 0x5be0cd19,
]);

const SHA256_ROUND = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1,
  0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3,
  0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
  0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147,
  0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
  0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
  0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
  0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
  0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

const sha256Encoder = new TextEncoder();
const SHA256_HEX = '0123456789abcdef';
const sha256Rotate = (word, bits) => (word >>> bits) | (word << (32 - bits));

const sha256Compress = (state, words, source, offset) => {
  for (let i = 0; i < 16; i++) words[i] = source.getUint32(offset + i * 4);
  for (let i = 16; i < 64; i++) {
    const x = words[i - 15];
    const y = words[i - 2];
    const s0 = sha256Rotate(x, 7) ^ sha256Rotate(x, 18) ^ (x >>> 3);
    const s1 = sha256Rotate(y, 17) ^ sha256Rotate(y, 19) ^ (y >>> 10);
    words[i] = words[i - 16] + s0 + words[i - 7] + s1;
  }

  let a = state[0];
  let b = state[1];
  let c = state[2];
  let d = state[3];
  let e = state[4];
  let f = state[5];
  let g = state[6];
  let h = state[7];
  for (let i = 0; i < 64; i++) {
    const s1 = sha256Rotate(e, 6) ^ sha256Rotate(e, 11) ^ sha256Rotate(e, 25);
    const choose = (e & f) ^ (~e & g);
    const first = h + s1 + choose + SHA256_ROUND[i] + words[i];
    const s0 = sha256Rotate(a, 2) ^ sha256Rotate(a, 13) ^ sha256Rotate(a, 22);
    const majority = (a & b) ^ (a & c) ^ (b & c);
    const second = s0 + majority;
    h = g;
    g = f;
    f = e;
    e = (d + first) | 0;
    d = c;
    c = b;
    b = a;
    a = (first + second) | 0;
  }

  state[0] += a;
  state[1] += b;
  state[2] += c;
  state[3] += d;
  state[4] += e;
  state[5] += f;
  state[6] += g;
  state[7] += h;
};

class Sha256 {
  #state = SHA256_INITIAL.slice();
  #words = new Uint32Array(64);
  #tail = new Uint8Array(64);
  #tailView = new DataView(this.#tail.buffer);
  #used = 0;
  #bytesLow = 0;
  #bytesHigh = 0;
  #done = false;

  update(input) {
    if (this.#done) throw new Error('Digest already called');
    const bytes =
      typeof input === 'string' ? sha256Encoder.encode(input) : input;
    if (!ArrayBuffer.isView(bytes)) {
      throw new TypeError('Expected a string or an ArrayBuffer view');
    }
    const { buffer, byteOffset, byteLength } = bytes;
    const view = new DataView(buffer, byteOffset, byteLength);
    const source = new Uint8Array(buffer, byteOffset, byteLength);
    const total = this.#bytesLow + byteLength;
    this.#bytesLow = total >>> 0;
    this.#bytesHigh += Math.floor(total / 0x100000000);

    let offset = 0;
    if (this.#used > 0) {
      const count = Math.min(64 - this.#used, byteLength);
      this.#tail.set(source.subarray(0, count), this.#used);
      this.#used += count;
      if (this.#used < 64) return this;
      sha256Compress(this.#state, this.#words, this.#tailView, 0);
      this.#used = 0;
      offset = count;
    }
    for (; offset + 64 <= byteLength; offset += 64) {
      sha256Compress(this.#state, this.#words, view, offset);
    }
    if (offset < byteLength) {
      this.#tail.set(source.subarray(offset));
      this.#used = byteLength - offset;
    }
    return this;
  }

  digest(encoding) {
    if (this.#done) throw new Error('Digest already called');
    if (encoding !== undefined && encoding !== 'hex') {
      throw new TypeError('Expected hex digest encoding');
    }
    this.#done = true;
    this.#tail[this.#used++] = 0x80;
    this.#tail.fill(0, this.#used);
    if (this.#used > 56) {
      sha256Compress(this.#state, this.#words, this.#tailView, 0);
      this.#tail.fill(0);
    }
    // SHA-256 appends the message length in bits as a big-endian 64-bit word.
    const high = (this.#bytesHigh << 3) | (this.#bytesLow >>> 29);
    this.#tailView.setUint32(56, high);
    this.#tailView.setUint32(60, this.#bytesLow << 3);
    sha256Compress(this.#state, this.#words, this.#tailView, 0);

    const result = new Uint8Array(32);
    const output = new DataView(result.buffer);
    for (let i = 0; i < 8; i++) output.setUint32(i * 4, this.#state[i]);
    if (encoding === undefined) return result;
    let hex = '';
    for (const byte of result) {
      hex += SHA256_HEX[byte >>> 4] + SHA256_HEX[byte & 15];
    }
    return hex;
  }
}

const createHash = (algorithm) => {
  if (algorithm !== 'sha256') throw new Error('Expected sha256 algorithm');
  return new Sha256();
};

module.exports = { createHash };
