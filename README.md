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

## Revisions

Use a `revise` mutation with the document in `fields`. For a new resource,
omit `parents`. With one head, the same call advances that head. When there
are alternatives, read `data.heads` and name a parent to advance its branch.
Use `replica.revisions.merge(id)` to try a deterministic three-way merge,
or explicitly supply the resolved document and its parent heads. A conflict
or unresolved ancestor leaves the alternatives available.

Read a revision by its ID to reconstruct its document. `revisions.history(id)`
iterates retained history. `revisions.compact(id, { retain })` prunes history
explicitly and keeps the heads, their reconstruction dependencies, and the
requested revisions. An interruption can leave a safe prefix pruned.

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
The record form of `binary.open` requires `Permissions` and accepts
`expectedRevision` to bind the lookup to an observed record. Close handles when
done. Explicit `binary.evict(reference, { remote: true })` requires the caller
to confirm a remote copy. `binary.gc()` marks references from current records
and retained history, then sweeps the binary store. Open and pinned files
are protected. Incomplete history defers collection.

## Synchronization

`SyncService.api` exposes subscribe, pull, push, and binary transfer handlers
for a Metacom unit. A service takes `session(context, signal)`, which returns
`Permissions` for the authenticated connection. `Uplink` takes the selected
endpoint and a local `session(signal)` resolver. A replica has one active
uplink. Revoke a permission object when its grants change. Affected operations
stop and the next session discovers its selection again.

Rules cover read, write, delete, and sync, with selectors for scope,
namespace, entity, and resource ID. Rules can also require exact scalar
fields, such as the author of a record. Protocol and schema validation
belong in the application's validator.

A full exchange scans selected state from a recorded generation and replays
subsequent journal entries. Identity-based grants can send mutable CRDT deltas.
For mutable and plain immutable records selected by fields or binary namespace,
the sender checks and sends the current state. Version history exchanges use
the resource identity and immutable revision envelopes. A newly eligible peer can reconstruct the
record from that state. Revocation stops future transfers. A peer retains data
it received earlier. Expired or inconsistent journals trigger a fresh scan.

Use `uplink.binary.upload(id)` and `uplink.binary.download(id)` after
synchronizing the record that references the content. They use Metacom streams
and confirm each chunk against the pending transfer manifest. A temporary
disconnect preserves confirmed chunks and resumes the operation on reconnect.
Pass an abort signal to cancel it or a progress callback to observe confirmed
chunks.

`uplink.binary.pin(id)` persists retention even if the bytes are missing.
The uplink checks pins on reconnect and when an authorized source reports a
change. Use `uplink.binary.pin(id, false)` to release retention. Record
synchronization alone leaves binary data on demand.

Set `encryption: { key, context }` on both ends of a synchronization session
to encrypt record batches and binary chunks using AES-GCM. The context binds
messages to the application protocol and authenticated metadata binds binary
ranges to their record and digest. The application owns key generation,
exchange, and revocation. A relay without the key can store and forward
application-created opaque immutable records and binaries.

## Storage and ownership

An application assigns a single Node.js worker to a path. Globalstorage
detects duplicate openings within that worker. In the browser, the
application hosts the replica in a Dedicated Worker. A Web Lock protects the
root and active binary transfers use synchronous OPFS access handles.

Records and revisions are individual hashed JSON files. The record indexes
and revision tips are derived from those files. A small position marker
identifies interrupted writes and recovery invalidates inconsistent journal
windows. Ordinary field updates leave index shards untouched. Binary
contents and manifests are stored individually. Pending transfers retain
confirmed ranges.

Run `npm test` for linting, declaration checks and tests. Run `npm run build`
to regenerate the browser module.
