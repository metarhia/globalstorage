# Globalstorage

Globalstorage stores structured records and large binary resources in one
replica. It runs in Node.js and in a Dedicated Worker with OPFS.

```js
const { Replica } = require('globalstorage');

const replica = await new Replica({
  path: './data',
  strategy: { attachment: 'immutable', document: 'versioned' },
  cacheSize: 64,
}).open();

await replica.assign('message', 'hello', { text: 'Hello' });
await replica.increment('message', 'hello', ['views']);
const page = await replica.query({ entity: 'message', limit: 20 });
await replica.close();
```

Mutable entities use delta-state CRDTs. Immutable entities store plain JSON;
repeating the same insert is idempotent. Use a versioned entity for resources
that need revision history. Schema validation is supplied with `validate`.

`query` accepts `entity`, `scope`, field filters, sorting, `offset` and
`limit`. It returns `{ records, nextOffset }`. The field `id` selects the
record identifier and `data.id` selects the field named `id` in its payload.

`mutate(commands)` serializes commands in order. On failure, commands already
committed remain visible and subsequent commands are skipped. Pass
`expectedRevision` to require an exact prior state for a command. Deletion
leaves a synchronized tombstone. Local eviction and reset apply to local
mutable state.

## Binary resources

```js
const file = await replica.binary.open({
  id: 'upload-1',
  namespace: 'messages',
});
try {
  await file.write(bytes);
  await replica.binary.publish(file, {
    id: 'attachment-1',
    entity: 'attachment',
    fields: { name: 'example.bin' },
  });
} finally {
  await file.close();
}
```

A pending handle supports append, positional writes, range reads, progress,
sealing and abort. Close a handle to release resources and retain progress.
Open it again by ID to resume. A transfer with a manifest accepts verified
chunks in any order. A pending read succeeds only for confirmed ranges.
Sealing verifies coverage and computes the whole-file SHA-256 digest. It
deduplicates by digest within a namespace. Publishing writes the structured
reference after sealing.

A sealed handle is opened from its binary reference or an authorized record.
It supports streaming, range reads and manifest lookup. Close handles promptly
when done. Use `binary.pin` to retain offline bytes. Explicit
`binary.evict(reference, { remote: true })` requires the caller to confirm a
remote copy. Use `binary.gc()` to collect unreferenced files. Open and pinned
files are protected.

`receiveBinaryChunk` reads and verifies the length of a Metacom byte stream.
`downloadBinary` requests only missing chunks, verifies them through the
opened transfer and reports progress. A new call after reconnect resumes from
confirmed data.

## Synchronization

`SyncService` exposes subscribe, pull and push handlers for a Metacom unit.
`Uplink` follows a selected endpoint and resumes exchange after reconnection.
A replica can have one active uplink. Applications authenticate connections,
select scopes and issue revocable `Permissions` with read, write, delete and
sync operations. Rules can further restrict entities and resource IDs. The
application can also enforce its own record-specific policies.

A full exchange scans the selected state from a recorded generation and
replays subsequent journal entries. New mutable changes use CRDT deltas.
Expired or inconsistent journal windows trigger a fresh full scan.
Synchronization is idempotent. Structured references and binary transfer
intentions are separate.

AES-GCM helpers accept application-supplied keys and authenticated metadata.
`encryptChunk` generates a random nonce. For protocols that derive their own
unique nonces, `sealBytes` and `openBytes` operate on the protocol nonce.
Applications own key generation, exchange and revocation.

## Storage and ownership

An application assigns a single Node.js worker to a path. Globalstorage
detects duplicate openings within that worker. In the browser, the
application hosts the replica in a Dedicated Worker. A Web Lock protects the
root and active binary transfers use synchronous OPFS access handles.

Records are individual hashed JSON files. The record index is derived and can
be rebuilt. A dirty marker identifies the shard to repair after an interrupted
write and invalidates the old journal window. Binary contents and manifests are
stored individually. Pending transfers retain confirmed range metadata.

Run `npm test` for linting, declaration checks and tests. Run `npm run build`
to regenerate the browser module.
