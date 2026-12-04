'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { createHash: javascript } = require('./sha256-js.js');
const { createHash: wasm } = require('../lib/sha256-browser.js');
const { sha256Wasm } = require('../lib/sha256-wasm.js');
const {
  messageOf,
  vectorsOf,
  digestOf,
  inputsOf,
  interleaved,
} = require('./sha256-vectors.js');

const workloads = [
  ['small records', 256, 1, 8192],
  ['binary chunks', 1024 ** 2, 1, 64],
  ['large file', 1024 ** 2, 128, 1],
  ['frequent updates', 4096, 8192, 1],
  ['interleaved instances', 4096, 32, 256, true],
];

const runWorkload = (factory, [, size, updates, repeats, interleave]) => {
  const bytes = messageOf(size);
  if (interleave) {
    return () => {
      const hashes = Array.from({ length: repeats }, () => factory('sha256'));
      for (let step = 0; step < updates; step++) {
        for (let i = 0; i < repeats; i++) {
          bytes[0] = i & 255;
          hashes[i].update(bytes);
        }
      }
      return hashes.map((hash) => hash.digest('hex'));
    };
  }
  return () => {
    const digests = new Array(repeats);
    for (let index = 0; index < repeats; index++) {
      bytes[0] = index & 255;
      const hash = factory('sha256');
      for (let step = 0; step < updates; step++) hash.update(bytes);
      digests[index] = hash.digest('hex');
    }
    return digests;
  };
};

const verify = (actual, expected, label) => {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(`Incorrect SHA-256 result for ${label}`);
  }
};

const median = (samples) => {
  const sorted = samples.toSorted((left, right) => left - right);
  return Number(sorted[Math.floor(sorted.length / 2)].toFixed(3));
};

const references = () => {
  const vectors = vectorsOf(true).map((vector) => {
    const digest = digestOf(createHash, vector);
    if (vector.digest) verify(digest, vector.digest, vector.name);
    return digest;
  });
  const distinct = inputsOf().map((bytes) =>
    digestOf(createHash, { parts: [bytes] }),
  );
  const work = workloads.map((spec) => runWorkload(createHash, spec)());
  return { vectors, distinct, work };
};

const measure = (factories, expected) => {
  const vectors = vectorsOf(true);
  const candidates = Object.entries(factories);
  for (const [name, factory] of candidates) {
    for (let index = 0; index < vectors.length; index++) {
      const vector = vectors[index];
      verify(digestOf(factory, vector), expected.vectors[index], vector.name);
    }
    verify(interleaved(factory), expected.distinct, `${name} interleaved`);
  }
  const results = {};
  for (const [index, spec] of workloads.entries()) {
    const runs = candidates.map(([, factory]) => runWorkload(factory, spec));
    const samples = candidates.map(() => []);
    for (let sample = 0; sample < 6; sample++) {
      for (let offset = 0; offset < runs.length; offset++) {
        const turn = (sample + offset) % runs.length;
        const start = performance.now();
        const digests = runs[turn]();
        const elapsed = performance.now() - start;
        verify(digests, expected.work[index], candidates[turn][0]);
        if (sample > 0) samples[turn].push(elapsed);
      }
    }
    const [label, updateBytes, updatesPerHash, hashes] = spec;
    results[label] = {
      updateBytes,
      updatesPerHash,
      hashes,
      medianMs: Object.fromEntries(
        candidates.map(([name], index) => [name, median(samples[index])]),
      ),
    };
  }
  return { vectorCases: vectors.length + 1, workloads: results };
};

const wasmOverhead = () => {
  const binary = Uint8Array.from(atob(sha256Wasm), (byte) =>
    byte.charCodeAt(0),
  );
  const { exports: engine } = new WebAssembly.Instance(
    new WebAssembly.Module(binary),
  );
  const { buffer } = engine.memory;
  const state = new Uint8Array(
    buffer,
    engine.sha256_context(),
    engine.sha256_context_size(),
  );
  const scratch = new Uint8Array(
    buffer,
    engine.sha256_input(),
    engine.sha256_input_size(),
  );
  engine.sha256_reset();
  const context = state.slice();
  const overhead = {};
  for (const [size, updates] of [
    [256, 100000],
    [4096, 50000],
    [1024 ** 2, 2000],
  ]) {
    const bytes = messageOf(size);
    const samples = [];
    for (let sample = 0; sample < 6; sample++) {
      const start = performance.now();
      for (let index = 0; index < updates; index++) {
        state.set(context);
        for (let offset = 0; offset < bytes.length; offset += scratch.length) {
          scratch.set(bytes.subarray(offset, offset + scratch.length));
          engine.sha256_push(0);
        }
        context.set(state);
      }
      const elapsed = performance.now() - start;
      if (sample > 0) samples.push((elapsed * 1000) / updates);
    }
    overhead[size] = median(samples);
  }
  return {
    binaryBytes: binary.byteLength,
    linearMemoryBytes: engine.memory.buffer.byteLength,
    scratchBytes: scratch.byteLength,
    stateBytesPerHash: context.byteLength,
    copyAndCallMedianMicrosecondsPerUpdate: overhead,
  };
};

const retainedMemory = (factories, snapshot) => {
  if (typeof globalThis.gc !== 'function' || typeof snapshot !== 'function') {
    return null;
  }
  const results = {};
  const hashes = 8192;
  const input = messageOf(63);
  for (const [name, factory] of Object.entries(factories)) {
    factory('sha256').update(input).digest('hex');
    globalThis.gc();
    const before = snapshot();
    const active = Array.from({ length: hashes }, () =>
      factory('sha256').update(input),
    );
    globalThis.gc();
    const after = snapshot();
    verify(active[0].digest('hex'), active.at(-1).digest('hex'), name);
    active.length = 0;
    results[name] = Object.fromEntries(
      Object.entries(after).map(([key, value]) => [key, value - before[key]]),
    );
  }
  return { hashes, retainedBytes: results };
};

const report = (factories, expected, snapshot) => {
  const { javascript, wasm } = factories;
  const memory = retainedMemory({ javascript, wasm }, snapshot);
  return { ...measure(factories, expected), wasm: wasmOverhead(), memory };
};

const output = process.argv[2];
if (output) {
  const load = (filename) =>
    fs
      .readFileSync(path.resolve(__dirname, filename), 'utf8')
      .replace(/^const .* = require\(.*\);$/gm, '')
      .replace(/^module\.exports = .*;$/gm, '');
  const browser = [
    '<meta charset="utf-8"><pre id="result">Running</pre><script>',
    load('sha256-vectors.js'),
    load('../lib/sha256-wasm.js'),
    'const javascript = (() => {',
    load('sha256-js.js'),
    'return createHash; })();',
    'const wasm = (() => {',
    load('../lib/sha256-browser.js'),
    'return createHash; })();',
    `const workloads = ${JSON.stringify(workloads)};`,
    `const expected = ${JSON.stringify(references())};`,
    ...[
      runWorkload,
      verify,
      median,
      measure,
      wasmOverhead,
      retainedMemory,
      report,
    ].map((fn) => `const ${fn.name} = ${fn.toString()};`),
    'const result = document.querySelector("#result");',
    'const memory = performance.memory && (() => ({',
    '  usedJSHeapSize: performance.memory.usedJSHeapSize,',
    '}));',
    'try {',
    '  const measured = report({ javascript, wasm }, expected, memory);',
    '  const ua = navigator.userAgent;',
    '  result.textContent = JSON.stringify({ ua, ...measured });',
    '} catch (error) {',
    '  result.textContent = error.stack;',
    '}',
    '</script>',
  ].join('\n');
  fs.writeFileSync(output, browser);
} else {
  const snapshot = () => ({ heapUsed: process.memoryUsage().heapUsed });
  const measured = report(
    { javascript, wasm, native: createHash },
    references(),
    snapshot,
  );
  console.log(JSON.stringify({ node: process.version, ...measured }, null, 2));
}
