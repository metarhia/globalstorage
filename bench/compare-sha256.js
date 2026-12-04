'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { createHash: javascript } = require('./sha256-js.js');
const { createHash: wasm } = require('../lib/sha256-browser.js');

const measure = (javascript, wasm, expectedOf) => {
  const workloads = [
    ['records: 8192 × 256 bytes', 256, 1, 8192],
    ['chunks: 64 × 1 MiB', 1024 ** 2, 1, 64],
    ['file: 128 × 1 MiB', 1024 ** 2, 128, 1],
    ['updates: 8192 × 4 KiB', 4096, 8192, 1],
  ];
  const results = {};
  for (const [name, size, updates, repeats] of workloads) {
    const bytes = Uint8Array.from({ length: size }, (_, i) => i & 255);
    const run = (factory) => {
      let digest;
      for (let index = 0; index < repeats; index++) {
        const hash = factory('sha256');
        for (let step = 0; step < updates; step++) hash.update(bytes);
        digest = hash.digest('hex');
      }
      return digest;
    };
    const expected = run(expectedOf);
    const measurements = {};
    for (const [kind, factory] of Object.entries({ javascript, wasm })) {
      const samples = [];
      for (let sample = 0; sample < 4; sample++) {
        const start = performance.now();
        if (run(factory) !== expected) throw new Error(`Wrong digest: ${kind}`);
        if (sample > 0) samples.push(performance.now() - start);
      }
      const median = samples.sort((a, b) => a - b)[1];
      measurements[kind] = Math.round(median * 10) / 10;
    }
    results[name] = measurements;
  }
  return results;
};

const output = process.argv[2];
if (output) {
  const load = (filename) =>
    fs
      .readFileSync(path.resolve(__dirname, filename), 'utf8')
      .replace(/^const .* = require\(.*\);$/gm, '')
      .replace(/^module\.exports = .*;$/gm, '');
  const browser = [
    '<meta charset="utf-8"><pre>Running</pre><script>',
    'const javascript = (() => {',
    load('sha256-js.js'),
    'return createHash; })();',
    'const wasm = (() => {',
    load('../lib/sha256-wasm.js'),
    load('../lib/sha256-browser.js'),
    'return createHash; })();',
    `const measure = ${measure.toString()};`,
    'const results = measure(javascript, wasm, javascript);',
    'document.querySelector("pre").textContent = JSON.stringify(results);',
    '</script>',
  ].join('\n');
  fs.writeFileSync(output, browser);
} else {
  console.table(measure(javascript, wasm, createHash));
}
