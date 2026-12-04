'use strict';

const messageOf = (length, seed = 19) =>
  Uint8Array.from({ length }, (_, index) => (index * seed) ^ (index >>> 8));

const vectorsOf = (long = false) => {
  const vectors = [
    {
      name: 'empty',
      parts: [],
      digest:
        'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    },
    {
      name: 'abc',
      parts: ['', 'ab', 'c'],
      digest:
        'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    },
    {
      name: 'standard two-block padding',
      parts: ['abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq'],
      digest:
        '248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1',
    },
    {
      name: 'million a',
      parts: [new Uint8Array(1000).fill(97)],
      repeats: 1000,
      digest:
        'cdc76e5c9914fb9281a1c7e284d73e67f1809a48a497200e046d39ccc7112cd0',
    },
    { name: 'UTF-8', parts: ['XXII ', 'Київ ', '🌻'] },
  ];
  const lengths = [1, 55, 56, 63, 64, 65, 119, 120, 127, 128, 129];
  lengths.push(32767, 32768, 32769, 1024 ** 2 + 17);
  for (const length of lengths) {
    const bytes = messageOf(length + 9).subarray(5, length + 5);
    const parts = [bytes.subarray(0, 3), bytes.subarray(3, 57)];
    parts.push(bytes.subarray(57), bytes.subarray(0, 0));
    vectors.push({ name: `${length} bytes in offset views`, parts });
  }
  if (long) {
    vectors.push({
      name: '513 MiB streamed across the 32-bit bit count boundary',
      parts: [messageOf(1024 ** 2)],
      repeats: 513,
    });
  }
  return vectors;
};

const digestOf = (factory, { parts, repeats = 1 }) => {
  const hash = factory('sha256');
  for (let repeat = 0; repeat < repeats; repeat++) {
    for (const part of parts) hash.update(part);
  }
  return hash.digest('hex');
};

const inputsOf = () => [messageOf(98313), messageOf(65557, 31)];

const interleaved = (factory) => {
  const inputs = inputsOf();
  const left = factory('sha256');
  const right = factory('sha256');
  for (let at = 0; at < inputs[0].length; at += 997) {
    left.update(inputs[0].subarray(at, at + 997));
    right.update(inputs[1].subarray(at, at + 997));
  }
  const rightDigest = right.digest('hex');
  return [left.digest('hex'), rightDigest];
};

module.exports = { messageOf, vectorsOf, digestOf, inputsOf, interleaved };
