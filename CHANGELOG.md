# Changes

## Local-first implementation

- Open a memory, Node filesystem or browser OPFS database through `open`.
  The browser keeps derived query indexes in IndexedDB. Node builds its
  indexes when first used.
- Use schema-aware collections, editable record views, lazy references and
  revision-checked mutations. Collections can select immutable, field CRDT or
  versioned records. Explicit schema upgrades preserve existing revision nodes.
- Publish binary drafts with positional writes, resumable range receipts and
  SHA-256 verification. A draft's chunk manifest is stored once beside its
  receipt, so each chunk rewrites only the small range receipt. Browser
  readers stream across physical fragments. Node stores each payload in one
  file.
- Browser binary access keeps folder handles and, for open readers, part
  snapshots. Streams return exact blocks, sealed opens read the descriptor
  once under protection, and sealing hashes chunks with WebCrypto.
- Browser fragments are written in place with sync access handles, through a
  dedicated I/O worker in a window or directly in a dedicated worker.
  Readers return lazy blobs, and `serveMedia` accepts a caller-owned reader.
- Binary drafts opened with `hash: 'tree'` seal with an RFC 6962 Merkle tree
  hash over 64 KiB leaves and power-of-two chunks; SHA-256 stays the default.
- Attach a selected Metacom connection to the open database. Replication
  checks scoped grants, handles ordinary remote reset and suspends on
  conflicting audit history. Binary-only peer registration uses the same
  manifest and range methods.
- Use named keys, encrypted collections, record signatures, audit chains,
  calendar checkpoints and trusted contract execution when selected by the
  application. Trusted contract RPC requires explicit server authorization.
- The former Replica and emulation paths have been removed. Use a fresh root for the local-first on-disk format.
