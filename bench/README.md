# Streaming SHA-256 benchmark

Build the freestanding C module using Zig 0.15.2. This uses its C compiler
and WASM linker without a C library or runtime.

```sh
zig cc -target wasm32-freestanding -O3 -g0 -ffreestanding -fno-builtin \
  -nostdlib -Wl,--no-entry -Wl,-z,stack-size=16384 -Wl,--strip-all \
  -o /tmp/globalstorage-sha256.wasm bench/sha256.c
node bench/embed-sha256.js /tmp/globalstorage-sha256.wasm
```

Run `node bench/compare-sha256.js` to compare the two alternatives in
V8 and check their results against Node's SHA-256. Pass an HTML filename
to produce a self-contained benchmark for a browser. It measures full
update and digest calls, including the WASM boundary and memory copies.
Times are the median of three runs after one warmup. One WASM instance
shares 64 KiB of fixed linear memory and saves 112 bytes of state per hash.

The production browser bundle uses WASM. Node uses `node:crypto`.
The JavaScript candidate remains here for reproducing the comparison.
