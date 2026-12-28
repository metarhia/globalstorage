# Manual checks and browser build

Run these commands from the GlobalStorage repository root. The integration
checks use a temporary port on `127.0.0.1`.

## Browser storage

Build the browser module and run the same check in each available browser.

```sh
npm run build
node bench/index-concurrency.js google-chrome
node bench/index-concurrency.js firefox
```

Each run starts a headless browser with a temporary profile. It checks OPFS
reads, exclusive ownership across frames, indexed queries by scope, concurrent
inserts under a unique index and IndexedDB recovery after invalid metadata.

## Entry logs and file indexes

Append entries to one log scope, then reopen the storage and read it. Pass
the number of entries (default 200,000) and of indexed records (default
40,000). Run with `--expose-gc` for steadier heap figures.

```sh
node --expose-gc bench/entries.js 200000 40000
```

The first and the last 1,000 appends, the newest and the oldest page, the
skip path from the head, a lookup by operation and the first query after a
reopen should not depend on the number of entries or records. Appends run
on an unflushed root; `durableAppendMs` samples 100 appends on a flushed
one. `entryFiles` and `entryBytes` give the size of the list with its
operation index. The copy part stores the newest 200 pages of 50 entries
into a copy on another storage, newest first; its first and last pages
should cost the same.

## Metacom WebSocket

Use a Metacom checkout supporting [registration cleanup and call
cancellation](https://github.com/metarhia/metacom/pull/573). The server's
`register()` must return a removal function. Set `METACOM_PATH` to the checkout
directory or omit it to use a locally installed `metacom` package.

```sh
METACOM_PATH=/path/to/metacom node --test bench/metacom.js
```

The test synchronizes records in both directions and uploads and downloads
an encrypted binary across several chunks. It checks the bytes and closes
the service. The last call must receive a 404 for the removed route.

## Browser SHA-256 build

The browser uses the freestanding C SHA-256 implementation and Node uses
`node:crypto`. Build the browser module with Zig 0.15.2 and regenerate the
embedded module with Node.js.

```sh
zig cc -target wasm32-freestanding -O3 -g0 -ffreestanding -fno-builtin \
  -nostdlib -Wl,--no-entry -Wl,-z,stack-size=16384 -Wl,--strip-all \
  -o /tmp/globalstorage-sha256.wasm bench/sha256.c
node bench/embed-sha256.js /tmp/globalstorage-sha256.wasm
```

The WebAssembly instance uses 64 KiB of linear memory, including the
32 KiB input buffer. Each incremental hash owns its own 112-byte context
and copies it into the instance for each synchronous update.
