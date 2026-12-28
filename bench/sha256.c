#include <stddef.h>
#include <stdint.h>

static const uint32_t initial[8] = {
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c,
  0x1f83d9ab, 0x5be0cd19,
};

static const uint32_t rounds[64] = {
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
};

typedef struct {
  uint32_t state[8];
  uint64_t bytes;
  uint8_t tail[64];
  uint32_t used;
} Sha256;

static Sha256 context;
static uint8_t input[32 * 1024];

static uint32_t rotate(uint32_t word, unsigned bits) {
  return (word >> bits) | (word << (32 - bits));
}

static void compress(const uint8_t *source) {
  uint32_t words[64];
  for (unsigned i = 0; i < 16; i++, source += 4) {
    words[i] = ((uint32_t)source[0] << 24) | ((uint32_t)source[1] << 16) |
      ((uint32_t)source[2] << 8) | source[3];
  }
  for (unsigned i = 16; i < 64; i++) {
    uint32_t x = words[i - 15], y = words[i - 2];
    uint32_t s0 = rotate(x, 7) ^ rotate(x, 18) ^ (x >> 3);
    uint32_t s1 = rotate(y, 17) ^ rotate(y, 19) ^ (y >> 10);
    words[i] = words[i - 16] + s0 + words[i - 7] + s1;
  }

  uint32_t *state = context.state;
  uint32_t a = state[0], b = state[1], c = state[2], d = state[3];
  uint32_t e = state[4], f = state[5], g = state[6], h = state[7];
  for (unsigned i = 0; i < 64; i++) {
    uint32_t s1 = rotate(e, 6) ^ rotate(e, 11) ^ rotate(e, 25);
    uint32_t choose = (e & f) ^ (~e & g);
    uint32_t first = h + s1 + choose + rounds[i] + words[i];
    uint32_t s0 = rotate(a, 2) ^ rotate(a, 13) ^ rotate(a, 22);
    uint32_t majority = (a & b) ^ (a & c) ^ (b & c);
    uint32_t second = s0 + majority;
    h = g;
    g = f;
    f = e;
    e = d + first;
    d = c;
    c = b;
    b = a;
    a = first + second;
  }

  state[0] += a;
  state[1] += b;
  state[2] += c;
  state[3] += d;
  state[4] += e;
  state[5] += f;
  state[6] += g;
  state[7] += h;
}

__attribute__((export_name("sha256_context"))) Sha256 *sha256_context(void) { return &context; }
__attribute__((export_name("sha256_context_size"))) size_t sha256_context_size(void) { return sizeof(context); }
__attribute__((export_name("sha256_input"))) uint8_t *sha256_input(void) { return input; }
__attribute__((export_name("sha256_input_size"))) size_t sha256_input_size(void) { return sizeof(input); }

__attribute__((export_name("sha256_reset"))) void sha256_reset(void) {
  for (unsigned i = 0; i < 8; i++) context.state[i] = initial[i];
  context.bytes = 0;
  context.used = 0;
}

__attribute__((export_name("sha256_push"))) void sha256_push(size_t length) {
  const uint8_t *source = input;
  context.bytes += length;
  if (context.used != 0) {
    while (length != 0 && context.used < 64) {
      context.tail[context.used++] = *source++;
      length--;
    }
    if (context.used < 64) return;
    compress(context.tail);
    context.used = 0;
  }
  while (length >= 64) {
    compress(source);
    source += 64;
    length -= 64;
  }
  while (length != 0) {
    context.tail[context.used++] = *source++;
    length--;
  }
}

__attribute__((export_name("sha256_finish"))) void sha256_finish(void) {
  context.tail[context.used++] = 0x80;
  if (context.used > 56) {
    while (context.used < 64) context.tail[context.used++] = 0;
    compress(context.tail);
    context.used = 0;
  }
  while (context.used < 56) context.tail[context.used++] = 0;
  uint64_t bits = context.bytes << 3;
  for (unsigned i = 0; i < 8; i++) context.tail[63 - i] = (uint8_t)(bits >> (i * 8));
  compress(context.tail);
  for (unsigned i = 0; i < 8; i++) {
    uint32_t word = context.state[i];
    input[i * 4] = (uint8_t)(word >> 24);
    input[i * 4 + 1] = (uint8_t)(word >> 16);
    input[i * 4 + 2] = (uint8_t)(word >> 8);
    input[i * 4 + 3] = (uint8_t)word;
  }
}
