# Streaming SHA-256 benchmark

Build the freestanding C module using Zig 0.15.2. This uses its C compiler
and WASM linker without a C library or runtime.

```sh
zig cc -target wasm32-freestanding -O3 -g0 -ffreestanding -fno-builtin \
  -nostdlib -Wl,--no-entry -Wl,-z,stack-size=16384 -Wl,--strip-all \
  -o /tmp/globalstorage-sha256.wasm bench/sha256.c
node bench/embed-sha256.js /tmp/globalstorage-sha256.wasm
```

```sh
node --expose-gc bench/compare-sha256.js
node bench/compare-sha256.js /tmp/globalstorage-sha256.html
```

Open the generated HTML in a browser. Both runs verify standard vectors,
UTF-8, incremental padding and copy-buffer boundaries, interleaved hashes,
and a 513 MiB stream. The browser page embeds the expected digests computed
by Node's native SHA-256. Each timed workload checks every resulting digest.

Timings include hash creation, all updates, and hex digest output. The
benchmark alternates candidate order and reports the median of five runs
after one warmup. A separate measurement copies the same inputs and state
and calls the WASM update function with a zero length to estimate boundary
and copy costs with no compression work.

One WASM instance uses 64 KiB of linear memory, including a 32 KiB input
buffer. Each hash retains 112 bytes of typed-array state. The JavaScript
candidate uses 352 bytes of typed-array buffers per hash. These counts
exclude JavaScript object and engine overhead. The optional memory sample
reports process heap deltas for 8,192 active hashes after garbage collection.
Chrome can collect the heap sample with `--js-flags=--expose-gc` and
`--enable-precise-memory-info`. Treat heap deltas as runtime estimates.

The production browser bundle uses WASM. Node uses `node:crypto`.
The JavaScript candidate remains here for reproducing the comparison.

## Measured on Linux

Times are median milliseconds on the same machine. Both Node.js 24.18.0 and
Chromium 157 passed 22 vector and boundary checks.

| Workload                     | Chromium JS | Chromium WASM | Node JS | Node WASM | Node native |
| ---------------------------- | ----------: | ------------: | ------: | --------: | ----------: |
| 8,192 × 256-byte records     |        29.0 |          15.7 |    27.4 |      18.2 |         3.5 |
| 64 × 1 MiB chunks            |       355.4 |         251.3 |   329.8 |     242.9 |        29.5 |
| One 128 MiB incremental file |       735.0 |         554.2 |   696.4 |     486.0 |        60.2 |
| 8,192 × 4 KiB updates        |       182.9 |         133.7 |   177.1 |     126.2 |        15.3 |
| 256 interleaved hashes       |       182.8 |         135.1 |   177.4 |     128.8 |        15.7 |

The Chromium copy-and-call baseline was 0.056 µs at 256 bytes, 0.160 µs at
4 KiB, and 21.25 µs at 1 MiB. In Node the respective times were 0.062 µs,
0.072 µs, and 21.07 µs. The 8,192-instance heap sample was approximately
6.50 MB for JS and 0.17 MB for WASM in Chromium, and 6.84 MB and 3.56 MB in
Node. The WASM heap estimate excludes linear memory and may exclude external
typed-array storage. The separate fixed and per-hash buffer sizes above
account for those allocations.
