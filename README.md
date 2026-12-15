# GlobalStorage

[![NPM Version](https://badge.fury.io/js/globalstorage.svg)](https://badge.fury.io/js/globalstorage)
[![NPM Downloads/Month](https://img.shields.io/npm/dm/globalstorage.svg)](https://www.npmjs.com/package/globalstorage)
[![NPM Downloads](https://img.shields.io/npm/dt/globalstorage.svg)](https://www.npmjs.com/package/globalstorage)

Globalstorage is a local-first database for Node.js and browsers. Open one
Storage for a database root. Records, collections, revision history, binaries
and keys use that instance. Applications can attach synchronization to a
selected Metacom connection.

## Open a database

The Node CommonJS entry is `globalstorage.js`. The browser ES module is
`globalstorage.mjs`. Both export `open`. Pass `{ memory: true }` for a
disposable database, or `{ path }` for a persistent root: a Node directory, or
the name of a browser OPFS root (never a host path). The default is persistent. Use a browser Service Worker to
own the database and its connections. Await `close()` to release resources.

```js
const { open } = require('globalstorage');

const storage = await open({
  path: './library',
  schema: {
    entities: {
      Author: { name: 'string' },
      Book: {
        fields: {
          title: { type: 'string', text: true },
          author: { one: 'Author' },
        },
        indexes: ['author'],
      },
    },
  },
});

try {
  const author = await storage.collection('Author').insert({ name: 'Ada' });
  const book = await storage.collection('Book').insert({
    title: 'Collected notes',
    author: author.id,
  });
  book.title = 'Working notes';
  await book.save();
  const page = await storage.query({
    entity: 'Book',
    text: 'working',
    limit: 20,
  });
  console.log(page.items[0].data, (await book.author.record()).name);
} finally {
  await storage.close();
}
```

Use the example inside an async function in CommonJS. A runnable equivalent is
provided in [example.js](./example.js).

Entity declarations support a flat field map and options such as
`{ sign: 'optional' }`. When a policy name and value also describe a field
type, the flat field declaration takes precedence. Use an explicit `fields`
map to select the policy, for example `{ fields: {}, authority: 'operator' }`.

`open({ files })` also takes a custom file system that implements the
`FileSystem` interface of the declarations; `createMemoryFiles()` and
`openFiles(path)` return the built-in ones. `open` rejects with `TypeError`
a file system that lacks one of its methods. Besides reading, writing,
removing and listing text files, a file system moves them:
`move(fromFolder, toFolder, [[from, to], ...])` moves each entry on its own,
atomically where the platform has a native move (a rename on Node.js,
`FileSystemFileHandle.move` in OPFS). It replaces an existing target, rejects
a missing source with `ENOTFOUND`, settles every entry it started before it
rejects, and on a durable root flushes both folders before it resolves. A
browser without a native move writes each target and then removes its
source, so a crash can leave a file at both names, or its source beside an
empty target, never at neither; a write that fails removes a target it
created.
Revision imports publish their staged nodes through `move`.

## Browser and server ownership

Each browser root has one owner at a time. Register the root in the
application's module Service Worker, the preferred owner. Keep the schema,
keys, subscriptions, Metacom connection and application callbacks in the
owner. Expose the operations that clients need as commands. For example, a
note application can expose its existing indexed query:

```js
import { installStorageOwner, open } from './globalstorage.mjs';

const owner = installStorageOwner(
  'library',
  ({ files }) => open({ path: 'library', files, schema }),
  (storage, command, input) => {
    if (command === 'searchBooks') {
      return storage.query({ entity: 'Book', text: input });
    }
    throw new Error('Unknown library command');
  },
);
owner.signal.addEventListener('abort', () => {
  // Ownership ended (replaced or closed): install again on the next start
});
```

The owner acquires the root before `openOwner` runs and passes it the
fenced `files`, its `signal` and `generation`. A controlled page can call the
worker with a structured-cloneable payload:

```js
import { connectStorageOwner } from './globalstorage.mjs';

const client = await connectStorageOwner('library');
try {
  const { items } = await client.request('searchBooks', 'notes');
  console.log(items);
} finally {
  await client.close();
}
```

Commands accept `signal` and a timeout in milliseconds (60 seconds by
default). A canceled command aborts the owner's `signal` with `ECANCELED`,
closing the owner aborts it with `ECLOSED`, and replacement with `ESTALE`.
Service Worker commands can transfer streams and buffers. A client reconnects
after an `ESTALE` response: the owner changed.

A storage opened on owner files lives as long as that owner. When the owner
is replaced, the storage closes itself and its operations reject with
`ESTALE`; when the owner closes, they reject with `ECLOSED`. On a takeover,
a write that already started finishes before the next owner takes over. When
the owner closes or yields, the remaining steps of a write in flight are
refused. Recovery always leaves the root consistent, but after `ESTALE` or
`ECLOSED` from a close or yield the outcome of that operation is unknown: read
before retrying an insert. A replaced owner's synchronization session sends no
further changes and keeps its server grant, which may already serve the new
owner.

Binary part writes run fastest in Dedicated Workers with synchronous file
access. A Service Worker cannot create one, so each page creates a worker
that runs `serveStorageIo()` and gives it to the owner; the page attaches it
again whenever a new owner announces itself:

```js
// storage-io-worker.js
import { serveStorageIo } from './globalstorage.mjs';
serveStorageIo();

// page
import { attachStorageIo } from './globalstorage.mjs';
const url = new URL('./storage-io-worker.js', import.meta.url);
const worker = new Worker(url, { type: 'module' });
attachStorageIo('library', worker);
```

The owner sends bytes to the worker directly. An I/O worker writes parts
only for the current owner: it never opens a database, publishes or syncs.
Without a worker, or when one stops, the owner writes through
`createWritable`. Text files, removals and reads stay in the owner. A
window that calls `openFiles` or `open({ path })` directly owns the root
the same way but has no I/O workers, so it writes binary parts through
`createWritable`; synchronous part writes need `installStorageOwner`, with
`attachStorageIo` pages or tab `executors`.

A page serves its I/O worker only while it holds its own page lock
(`globalstorage:page:<id>`, matched by the page's `clientId`). A page that
enters the back/forward cache, or is frozen, hands its tasks back to the
owner and attaches again when it returns. Only the owner creates part files;
a worker writes parts that already exist. When another writer still holds a
part, the write retries for about 1.4 seconds (after 5, 20, 80, 320 and
1,000 ms) and then fails with `EBUSY`; an abort ends the wait at once.

When a Service Worker cannot own (no `createWritable` there, `EUNAVAILABLE`),
run the installation in the designated tab with `{ target: 'tab' }` and
optionally `executors: { worker: () => new Worker(url, { type: 'module' }) }`.
Other tabs connect with `{ target: 'tab' }` over a `BroadcastChannel`, without
transfer. A tab owner yields to a Service Worker that starts later. Dedicated
Workers never own a root: browser `openFiles` throws `TypeError` there.

Ownership is a lease in IndexedDB, renewed every 60 seconds and on wake-up,
and expiring after 120 seconds. Every write runs under a shared Web Lock on
the root and checks the owner generation inside it; a new owner takes the
lock exclusively, so it starts only after every older write settled, including
those in I/O workers. Expiry only permits an attempt: a frozen write delays a
takeover for as long as it lasts. A closed or terminated owner is replaced at
once. Browsers suspend timers and freeze pages without notice, so these are
availability limits, not operating-system guarantees. Application Web Locks
must not use the `globalstorage:` prefix. Clearing site data deletes the
lease store: the owner ends as replaced, and waiting contenders reopen the
store and contend again.

In Node, open the root in the designated Impress worker and route application
requests to that worker. Node guards against duplicate opens within the process.
Use a fresh root for this pre-release storage format.

## Data and concurrency

Records have string identities, scopes, schema versions and content revisions.
The default schema includes a general-purpose `record` collection. A mutable
collection can declare LWW registers, maps, grow-only or PN counters,
grow-only, observed-remove, add-wins and remove-wins sets, multi-value
registers and RGA sequences. Immutable records accept identical retries.
`setAdd`, `setRemove` and `rgaInsert` build deltas for `merge` or local
`joinDelta`. `rgaInsert` inserts at an index, even among equal values.
A mutable record keeps its creations apart. A deletion and a concurrent
creation go to the later stamp, whole. An edit belongs to the creations its
writer saw and is retired with them, so an edit concurrent with a deletion
never shows in a later re-creation. Concurrent creations with no deletion
between them still join field by field: registers by stamp, counters and sets
merged. Deleting and re-creating a field follows the same rule per field. A
field deletion lives in the creation it was made in: when a record deletion
retires that creation, the field's value in a concurrent creation that
survives shows again. An RGA insertion anchored to an item of a retired
creation is hidden with that item. A record keeps at most its 256 latest
concurrent creations: a join that would hold more retires the older ones, as
a deletion stamped at the newest one retired would. Maps in a state nest at
most 40 JSON levels, field generations and leaf values included; a received
state that is too deep is refused with `EPROTOCOL`, and a local write of one
fails with a `TypeError` before anything is stored.
Versioned collections retain independently addressed snapshots and deltas.
`heads()`, `describeHistory()`, `merge()` and `compact()` expose the history.
Competing heads raise `ECONFLICT` on record reads and saves. Pending edits on
an open view remain available through `delta()` while the history is resolved.

Only `delete` removes a record: the data of `insert`, `set` and `update`,
and the changes of `swap`, must be a plain object. Anything else, null
included, is `ESCHEMA` and writes nothing.
`set`, `update`, `delete` and `swap` can compare the observed revision under
the writer lock. A failed comparison returns false. Collection record views
keep pending edits until `save` succeeds. Changes appear in subscription
events after publication. A mutation batch reports the successful prefix on
failure. After a native write error, a fresh read verifies the durable
publication and audit tail before returning the stored value. Use that
revision when deciding whether to retry a mutation. Writes already queued
at interruption reject with `ERECOVER`.

The `validate(entity, data, previous)` option of `open` is a schema
validator: it must be a function of its arguments and fixed configuration,
and it may run more than once for one write. It runs outside every storage
lock. A write publishes only when its own record did not change meanwhile
(no commit, no removed revision node, no eviction); otherwise it starts
again from the current state, so `swap` and an observed `revision` are
compared again, up to 8 times before `ECONFLICT` 'Storage changed during
application validation'. Writes of other records never restart it, so
reads of other records inside a schema validator are not fenced: keep
invariants across records in trusted contracts, whose read set is checked
at commit, or in unique indexes. Grant callbacks are different: a grant's
`validate(meta, data, previous)` and `filter(meta, data)` may read storage,
and a write or read they authorize is fenced against any concurrent change
of the store.

To move an existing collection to a new declared schema version,
call `upgrade(entity, { from, to, transform })`. Each transformed record
uses its observed revision and the ordinary validation and audit path.
Versioned records with competing heads are skipped; after the other records
are upgraded, `upgrade` rejects with `ECONFLICT`, the upgraded `count` and
the `conflicts` ids. Merge them and call `upgrade` again.
A schema-only change also publishes a new revision. Historical versioned
nodes retain their original schema and content. A change to an immutable
payload requires a separate immutable record.

OPFS and the native Node filesystem hold authoritative records. Browser
IndexedDB contains rebuildable index entries. Node builds its indexes on
demand. Queries can use compound indexes, external keys, references and
tokenized text fields. Inspect the returned `truncated` flag when a selection
must be complete. Encrypted collections keep record values out of persistent
derived indexes.

## Record ids

Give each distinct object a globally unique id across entities, scopes,
devices and replicas. Updates and replicas of the same object keep its id.
Two different objects with the same id are a collision, even in different
scopes. The generator chooses the format and is responsible for the risk
of collisions. GlobalStorage generates a UUID when you omit `options.id`
on insert. It has no global registry. Check scope and permissions on every
read, even when you know the id.

A record id is any non-empty, well-formed string of at most 1,024 bytes in
UTF-8. GlobalStorage compares ids exactly, without normalization, case
folding, trimming or truncation. For example, `"\u00e9"` and `"e\u0301"`
identify two records. A string with a lone surrogate is rejected.

An invalid id makes a mutation throw `TypeError('Invalid record id')`. Reads
(`get`, `has`, `metadata`, `heads`, `record`) return `null`, `false` or `[]`.
References, permission rules (`ids`, `prefix`), indexes, signatures, revision
identities, contracts and synchronization all use the id you chose.

An id never reaches a path. A record is stored as `records/<xx>/<slot>.json`,
where `slot` is the SHA-256 of a fixed domain line and the id, in 64 hex
digits, and `xx` is its first two digits. Revisions live under
`revisions/<xx>/<slot>/`. The record keeps its id, and every read and scan
checks that the file holds the id its name is the slot of. A mismatch (a
misplaced file, tampering or a hash collision) fails with `ECORRUPT` and never
overwrites or merges records. The audit chain routes by the 256 bits of the
slot, so ids with long common prefixes do not build deep routing paths.

Use a fresh root for this pre-release format. Opening an earlier record
format, a legacy Storage root with a `blockchain/` directory or a Replica
root with a top-level `meta.json` fails with `ECORRUPT` and the message
"Unsupported storage metadata". There is no migration. Missing or invalid
metadata in an existing database also raises `ECORRUPT` with a distinct
diagnostic. Preserve the files for recovery in that case. In browsers the
current OPFS directory is `globalstorage-<path>`. Earlier unprefixed
directories are separate and remain untouched.

### Compound ids

`compoundId(...parts)` builds one storage key from several strings.
When a part identifies an application object, keep that id globally
unique even when the key also includes the entity and scope.

```js
const { compoundId } = require('globalstorage');

const id = compoundId('message', 'hosted:chat:general', 'AbC');
// '["message","hosted:chat:general","AbC"]'
JSON.parse(id); // ['message', 'hosted:chat:general', 'AbC']
```

The result is the JSON array text of the parts. Component boundaries are
kept, so `compoundId('a,b', 'c')` and `compoundId('a', 'b,c')` differ, and
`JSON.parse` returns the parts. Empty parts are allowed. The helper throws
`TypeError` when there are no parts or a part is not a well-formed string, and
`RangeError` when the result is over 1,024 bytes (each `"` and `\` costs two
bytes and each control character six).

The id of `compoundId(a, b)` without its last `]`, plus a comma, is a prefix
of every `compoundId(a, b, ...)`, so a permission `prefix` rule can grant all
records below `a` and `b`. GlobalStorage reserves no namespace, but a compound
id always starts with `["`: an application that mixes compound ids with bare
ids must not use bare ids that begin with `[`, or a bare id can fall under a
compound prefix rule.

`prefix` rules match the id text that the writer chooses. They are not bound
to an entity or a scope, so a writer can create ids under a prefix that it
could not reach through the entity or scope rules. Do not rely on a
prefix-only grant for confidentiality. For writes that arrive from a remote
peer, check in `validate` that `id === compoundId(entity, scope, ...)` for the
expected parts.

### Paging

Without `sort`, the order of query results is unspecified: it is the physical
order of the record slots and has no logical meaning. Page it with an opaque
cursor:

```js
let cursor;
do {
  const page = await storage.query({ entity: 'Book', limit: 100, cursor });
  for (const item of page.items) process(item);
  cursor = page.cursor;
} while (cursor !== null);
```

In the default order, `QueryResult.cursor` is `null` unless the page is full.
A full last page is followed by one empty page. Pass the cursor back
unchanged. Never build or parse it. It survives commits, restarts and
later inserts and deletes. Each record that exists for the whole walk
is returned exactly once. Records added or removed meanwhile appear at
most once. A default-order query stops reading once its page is full and
returns `total: null`. A count would reveal whether any record, even one
the caller cannot read, follows the page.

With `sort`, the cursor is always `null`. Use `offset` to page results.
Ties are broken by id in code-unit order.
An ascending sort on a single indexed string, number or boolean field can
read a page directly from the index. An optional scope and equality, range
or string prefix on that field are applied before paging. A string prefix
can be combined with a range on the same field. Once the index is
built, only the page's records are loaded, and `total` counts all matches.
This requires a declared scalar field and no other predicates or `permit`
callback. Other sorted queries can examine up to 10,000 candidates. Check
`truncated` before treating such a page as complete.

Readers release the shared lock between batches. If a writer commits during
the read, an ordinary query retries once under a single shared lock.
A query with a `permit` callback that sees the storage change during both
of its two attempts rejects with `EBUSY` ("Storage changed during the
query") instead of returning a partial page: retry it, with a backoff, since
sustained writes can keep it failing. A query with `limit: 0` returns no
items and a `null` cursor.

The `cursor` option replaces the earlier `after`. A malformed cursor throws
`TypeError('Invalid query cursor')`, a cursor together with `sort` throws
`TypeError('Query cursor requires the default order')`, and any option the
query does not know, including `after`, throws
`TypeError('Unknown query option: <name>')`.

## Binaries, integrity and synchronization

Open a named binary draft with `storage.binary.open`. Write bytes with
`draft.write(bytes, offset)` or pipe a stream into `draft.writer()`. Sealing
verifies the object SHA-256 and chunk hashes. Publish the returned reference
in a record before discarding its draft receipt. The browser stores physical
fragments and Node uses positional access to one payload file. Use
`openSealed` for bounded reads and `serveMedia` for authorized byte ranges.
Pass an open reader as `serveMedia(..., { reader })` to serve many ranges
without reopening it; the caller closes it. `reader.blob()` returns a lazy
`Blob` over the stored fragments that can be posted to a page or worker. It
is not protected by the reader, so reads fail once the binary is removed.

Sealed references and input manifests require an explicit hash algorithm.
Use the entire sealed reference for publication, downloads, pins and garbage
collection. To grant access to one object, set the rule's `namespace` to
`ref.namespace` and its `ids` to `[ref.hash + '-' + ref.digest]`.
Drafts without a manifest or hash option use `sha256`, which can be checked
against external tools.
Pass `hash: 'tree'` to hash 64 KiB leaves with an RFC 6962 Merkle tree.
Tree chunks are power-of-two multiples of 64 KiB up to 16 MiB. A receiver
verifies their combined root against the requested identity before transfer.
With ordinary SHA-256, the receiver checks incoming chunks against the manifest
and verifies the complete stored bytes against the requested digest at publication.
Resealing an existing identity preserves its published chunk size. If the draft
uses a different chunk size, sealing hashes the new body at the published size
before replacing it.

Call `await storage.binary.estimate()` to query the browser origin's storage
estimate or the Node filesystem's capacity. It returns
`{ usage, quota, available }` in bytes, or `null` when the filesystem has no
native estimate. Allocation failures surface through the native storage error.

Call `await storage.usage()` for the consumption of this storage by area:
`records`, `revisions`, `binaries` (bodies and their sealed, manifest and pin
files), `drafts` (pending bodies and receipts), `audit`, `checkpoints`,
`indexes`, `keys`, `journals`, `metadata` (state and synchronization files),
`temporary` (unpublished writes, revision import staging and checkpoint scan
pages) and `unrecognized`,
which lists any location no area claims in `paths`. It is computed on request,
keeps no counters, holds no lock beyond one directory read and never blocks
writers, so figures under concurrent writes are approximate. Every area
reports `logical` (stored content bytes), `observable` (file sizes) and
`allocated` (disk blocks, Node only) and a `medium`. A figure is `null` when
the backend cannot report it: the memory and browser file systems have no
allocated size, and IndexedDB indexes have no physical size at all, only an
estimated `logical` and `entries`. In-memory indexes report `0` disk bytes.
`estimated` marks areas with estimated figures. `total` sums the known figures
and sets `partial` when an area lacks some. It is separate from
`binary.estimate()`, which reports native capacity.

In the browser, attached I/O workers write fragments in place through
`FileSystemSyncAccessHandle`; the owner itself writes through
`createWritable`.

Use a collection's audit, encryption, signing and authority options to
establish its publication policy. The KeyStore manages named key versions.
Audited mutations link content to a blockchain, and signed checkpoints
summarize elapsed periods. Audited record reads check the persisted checksum
and block hash against the latest commitment for that record id. The audit
chain routes lookups by the bits of the record's hash slot (see Record ids). Pruning keeps the authenticated routing
headers so reads can still detect missing or stale records.
`validate({ from, last, signal })` checks the audit chain. Without `from`
and `last` it also reads every stored revision node of every versioned
record, heads and history alike: a node that does not match its hash, or a
missing head, makes the result `valid: false` with a `reason` naming the
record. Encrypted nodes are read with their key, so on a locked store this
waits for unlock, cancelled by `signal`.
Trusted JavaScript contracts use registered local
implementations and a bounded reader with commit-time read-set validation.
Contracts run trusted JavaScript inside the storage process, without a
sandbox. The contract hash binds the declared definition and the source text
of its functions. It does not bind captured closure state, external
dependencies or the execution environment.
With `expected`, the target revision the caller observed, at most one
invocation commits a change of the target. A caller that retries after
`ESTALE`, `ECONNRESET` or a lost reply must pass it, so that a replaced
owner's late invocation and the new owner's retry cannot both change the
target. `expected` is a content revision: a contract whose result equals the
current state keeps it, so a retry with the same `expected` commits a second
invocation and its evidence without changing the target. Without `expected`,
a retry is a new invocation on the new state.

Without `unlockKey`, the KeyStore keeps key material unsealed beside the data
it encrypts. That does not protect against extraction of the whole root. This
is the accepted default; pass `unlockKey` to seal key material at rest.

Each version of a `sign` key after the first carries an `endorsement` and a
`proof`: signatures of the link from the version before it, by the version
before and by the new version itself. `keys.rotate` and `keys.import` make
both in the same write that adds the version. Every proof in the key file
must verify, so a replaced version, the first one included, makes the whole
key untrusted. `loadPublic`, `load` and `export`, public or private, return
a version of a `sign` key only when, besides, every endorsement from the
first version up to it verifies. Otherwise they fail with `EUNTRUSTED`, and
`rotate` and `import` add nothing on top of such a version; a version
appended by someone without the previous private key leaves the earlier ones
trusted. Endorsements and proofs verify with public keys, so a locked store
checks them too. The store does not detect a replaced key file as a whole,
or a replaced first version with no later version, nor anything written to
a store without `unlockKey`, whose private keys can be read. Keys of the
other purposes (`ed25519`, `x25519`, `agree`, `wrap` and `data`) carry no
endorsement and are trusted as stored. A key file without endorsements and
proofs, written before them, or with either where none belongs, is refused
with `ECORRUPT` (`Invalid or incomplete key record`). There is no migration.

`keys.lock()` drops keys at once and resolves after key uses in flight
settle, including binary seals of encrypted namespaces. A seal's
`authorize` callback must therefore not await `keys.lock()`: the lock would
wait for the seal that waits for it. Call `lock()` there without awaiting it.

A storage opens without its private keys. It settles an interrupted change
of the unlock key first, before reading records, then reads the frontier
record as meta only and checks the audit chain and checkpoints with public
keys. Pass `validateUnlock` to check the session before every protected key
use: anything but `true` locks the store.

While the store is locked, reads, queries, record views and writes of
encrypted entities, writes signed by a key store signer and checkpoint
seals wait for unlock. They wait holding no lock, follow their `signal`,
reject on close, and start again after unlock. Reads and writes of other
entities continue. A storage service answers such calls at once with 423
and the message `Storage is locked`. A sync session keeps the cursor of the
page that met the lock and continues after unlock; transfers of an
encrypted binary namespace stop at the lock and start again after it.

`collectBinary` does not wait: while the store is locked it fails with
`ELOCKED`, so call it again after unlock. `mutate` runs its commands in
order, not as a transaction. When a command fails, the error carries
`completed`, the `{ id, revision }` of each command committed before it.
Without a `validate` callback a batch that meets the lock starts again after
unlock only when nothing committed yet; otherwise it fails with `ELOCKED`
and its `completed` list.

A lock drops private indexes, which are built again on their next use. A
record view of an encrypted entity drops its data and unsaved changes, emits
`locked` once with `{ id }` and is disposed: its fields, `data()`, `save()`
and `refresh()` then throw `ELOCKED`, and the application reads a new view
after unlock. A change of an encrypted
entity that completes after the lock reaches listeners as meta only, with
`delta` set to `null`. Closing the storage, or the end of its owner, drops
its keys. Plaintext and keys that the application copied out stay readable:
a lock cannot revoke them.

A `signer` or `checkpointSigner` may be `{ keyId }` without a private key: it
names a `sign` key of the storage key store and loads it for each signature. Its
version is resolved once per storage. Such a storage opens before the key
exists, and its audited writes fail with `EKEY` until the key is created. The
default checkpoint signer is the key `audit-checkpoint`, created at the first
seal. A new chain of a key store signer starts with the first audited write. A
signer that holds its own private key names version 1 unless it passes
`version`: a raw copy of a key store key at version 2 or later must pass that
version, or what it signs does not verify. Audit blocks and checkpoints name
their signer and, under the signature, its key version (`signerVersion`). Only
the root version is read from the key store: the genesis signer of the chain and
the first key of the checkpoint series. Every later version is announced in the
chain by a rotation block, endorsed by the version it retires and signed by the
new one, and blocks and checkpoints verify only with the announced key: a
version added to the key store files signs nothing. After `keys.rotate` the
older version keeps signing until the storage is reopened, and the next audited
write or seal after that announces the new version first. A `signer` or
`checkpointSigner` with another key id is announced the same way, endorsed by
the retired key from the key store. A storage whose retired key is gone, or that
switches to a raw key, fails with `EUNTRUSTED` and has to start a new audit
root. A raw signer is not rotated in a storage: `open` takes no previous signer,
so a raw signer at another version, or another raw key, fails at `open` with
`EINVALID` (`Signer key unavailable`) when the root of the chain is a raw key. A
new audit root is a new storage: open one with the new signer, copy or sync the
records into it, and keep the old one, opened with its retired key, to verify
the earlier audit. `openChain` and `Checkpoints` take a `previousSigner` that
endorses a raw rotation. The genesis and rotation blocks are never pruned. A
chain opened on its own with `openChain` after checkpoints pruned it appends
only once `Checkpoints#requireTail` has verified its tail, as a storage does
when it opens. A missing, invalid or unannounced version is refused, never
replaced by the current one. A remote verifier keeps the `checkpointKey` it
pinned: it does not follow a rotation, and the application distributes the new
key. Record proofs name their version and verify across rotation, and accept
only authority keys of the `sign` purpose. Without `resolveSigner` they verify
with that version from the key store, so only a version the store endorses
signs a record: a version it refuses, or does not hold, is `EACCESS`. An
authority key in the key store is trusted as its key file is; pin authority
keys through `resolveSigner` against local file writers. A storage without
`unlockKey` reports `keys.state` as `unprotected`, also when its signers hold
their own private keys.

Keys from `generateKeys` and `importKey` are native Web Crypto keys in
Node.js and browsers. The `sign` and `agree` profiles use ECDSA and ECDH on
P-256. Use `ed25519` keys with `crypto.subtle.sign` and `verify`, and
`x25519` keys with `crypto.subtle.deriveBits`. Generated keys are extractable.
Imported private and secret keys default to non-extractable. Pass
`{ extractable: true }` to `importKey` when you need to export them again.

Use the `wrap` profile for RSA-OAEP with SHA-256 and `data` for AES-256-GCM.
The native operations can encrypt a short message and wrap an AES key. The
`false` argument to `unwrapKey` makes the recovered key non-extractable.

```js
import { generateKeys } from 'globalstorage';

const { subtle } = globalThis.crypto;
const { publicKey, privateKey } = await generateKeys('wrap');
const { secretKey } = await generateKeys('data');
const oaep = { name: 'RSA-OAEP' };

const message = new TextEncoder().encode('hello');
const ciphertext = await subtle.encrypt(oaep, publicKey, message);
const plaintext = await subtle.decrypt(oaep, privateKey, ciphertext);

const wrapped = await subtle.wrapKey('raw', secretKey, publicKey, oaep);
const receivedKey = await subtle.unwrapKey(
  'raw',
  wrapped,
  privateKey,
  oaep,
  'AES-GCM',
  false,
  ['encrypt', 'decrypt'],
);
```

See the [Web Crypto examples for wrapping and unwrapping keys](https://nodejs.org/api/webcrypto.html#wrapping-and-unwrapping-keys).

Servers expose `registerStorage` on a Metacom host and issue revocable grants
from `Permissions` after authenticating the connection. Clients use
`storage.sync.attach` with a token, local policy and peer identity.
`detach` retires the current session. Explicit peer exchanges use the same
grant and record formats. Local-only records remain on their installation.
Each acknowledged import saves the remote journal position with the local
outbound cursor. An authenticated restore that moves backward reconciles the
eligible inventory in both directions. A changed identity or conflicting
signed history suspends synchronization for manual recovery. Accepting a
replacement checkpoint requires the configured recovery verifier and retains
the previous anchor.

For a Metacom host, use a build with the route removal and cancellation
support in [Metacom #573](https://github.com/metarhia/metacom/pull/573).
The [WebSocket integration check](bench/README.md#metacom-websocket) exercises
the host, client, binary transfer and service shutdown together.

`registerStorage(host, storage, { permissions, methods })` exposes only the
routes that `methods` lists, each with the access value that the host receives
as `options.access`. The routes are `release`, `manifest`, `prepare`,
`readRanges`, `writeRanges` and `finish` for binaries; `boundary`, `confirmed`,
`exportPage`, `revisionNodes`, `importPage`, `anchor` and `editing` for
records; and
`invokeContract` and `contractEvidence` with `authorizeContract`. A route that
is not listed is never registered, and an unknown name throws `TypeError`. The
host's `register` must return a function that removes the registration. Each
call carries the caller's `context.signal`, so a cancelled range transfer stops.
A remote that `sync.attach` calls must honor `options.signal` and
`options.timeout`.
`service.close({ grace })` refuses new calls with status 503, waits up to `grace`
milliseconds (default 0) for active work and still serves `release` meanwhile,
then cancels the rest, waits until every call has settled and removes the
routes. The same storage can register again at once. Close the storage after
`close()` resolves.
If the host interrupts an active call with its shutdown signal and a 503
reason, the service returns a fixed 503 response once the handler settles.
The status alone cannot tell the caller whether a write committed.

One server thread owns a database root. The deployment must run exactly one
server worker that opens a given root and registers its storage service; other
workers do not open it. Duplicate-open protection covers one isolate only, not
other processes or programs on the same directory, and there is no lock file
or cross-process coordination.

Versioned inventory entries of a `history` collection advertise their heads.
The receiver requests missing ancestors in bounded batches, using an opaque
continuation for each subsequent batch. It stops at revisions already in its
published history.
Received bodies are staged in `staging/` for the import alone: no other
reader, export or retention plan sees them. A history of any length imports;
only the storage quota bounds a whole history, while each batch (64 nodes,
1 MiB) and the set of requested parents stay bounded. Every rebuilt state is
validated outside the storage's exclusive lock. One commit then moves the
validated bodies into `revisions/`, 256 per file system call, and the
collection's retention runs afterwards in a write of its own; a crash before
it leaves the full history to the next write of the record or the next
`retain()`. A write of the same record during the transfer does not restart
it: within one `importPage` call, or one pushed import, the import goes on
where it was, or asks again from the top after a compaction or a new cut, and
validates from scratch. After 8 such changes the record fails with
`ECONFLICT`, and its page with it. The staging goes when the call ends,
whatever the outcome, and the next open removes staging that a crash left. A
failed transfer, a quota error while staging included, thus leaves nothing
behind and starts over in a later call.
An offer whose record changed after its export is stale: `revisionNodes`
answers `ECONFLICT` 'Revision offer is stale', not `EACCESS`, and an uplink
pushing it leaves the record to its next cycle, which runs in the same
`sync()`. A cycle that fails while further changes wait is reported as an
`'error'` event and the next cycle runs, up to 8 failures in a row: `sync()`
resolves once a cycle succeeds and rejects after the eighth failure.
Limits that remain: a storage service holds at most 8 pending pushed imports,
one per grant, each until it publishes, fails, is replaced by a new offer of
its grant or the grant ends; staging has no budget of its own beyond the
storage quota; and on Node.js a crash inside a staging write can leave a
`.partial-` temporary file in `staging/`, which no sweep removes.
A network session performs this exchange automatically. When copying a page
directly between stores, use the exporting grant for the revision resolver.

```js
const page = await source.sync.exportPage(cursor, { access: sourceAccess });
await target.sync.importPage(page.records, {
  access: targetAccess,
  revisionNodes: (offer, cursor, request) =>
    source.sync.revisionNodes(offer, cursor, {
      access: sourceAccess,
      ...request,
    }),
});
```

See [public declarations](./globalstorage.d.ts) for operation arguments,
grants, key management, checkpoint proofs and binary streams.

A peer that serves only byte ranges can register the unit with
`registerStorage(host, storage, { permissions, unit, binaryOnly: true, methods })`,
where `methods` lists only binary routes, for example `manifest`, `readRanges`
and `release`.
The application grants access to each permitted binary reference and manages
its connection lifetime. Await `close({ grace })` to drain inbound work.
The worker uses the same manifest and range methods as the selected uplink.
Each transfer carries its authorized byte ranges on one Metacom stream.
An upload can send disjoint ranges that cross hash-chunk boundaries. The
receiver tracks incomplete fragments separately until it verifies a whole chunk. Ordinary downloads retain confirmed ranges for
resumption. Use `retainPartial: false` when a transient peer transfer must
discard its incomplete local draft on failure.

### Synchronization policies

A collection's `sync` option names what leaves the installation. Grants
decide who may exchange it: each rule names its `read`, `write` and `delete`
rights, and a network operation needs only its own right. A rule with any
other key, such as a `sync` right, is refused with `TypeError`.

| Policy     | Default for        | Mutable and immutable records                | Versioned records                |
| ---------- | ------------------ | -------------------------------------------- | -------------------------------- |
| `local`    | none               | never synchronized                           | never synchronized               |
| `snapshot` | mutable, immutable | delta-state exchange, full states to recover | head versions with causal clocks |
| `history`  | versioned          | not allowed (`ESCHEMA`)                      | the retained revision graph      |

Any other name, including the former `'sync'`, is `ESCHEMA`. A record is
`local` or follows its collection: `sync: 'local'` on a write or
`setPolicy(id, 'local')` keeps one record private. `setPolicy` with a name
outside the three is a `TypeError`, with another collection's policy
`ESCHEMA`. A private versioned record of a `snapshot` collection can be
published with `setPolicy(id, 'snapshot')`: only its head versions leave,
though their clocks show how many edits preceded them. In a `history`
collection the same change is `EPRIVATEHISTORY`, because it would publish
the private graph. To publish such a value, read it with `get` and `insert` it
as a new record. Changing a versioned collection between `snapshot` and
`history` on an existing root is unsupported: its stored nodes then fail
verification with `ECORRUPT`.

In a versioned `snapshot` collection each version carries a clock: the
edits it has seen, by replica. Its id hashes the record identity, schema,
clock and state, not the parents, so the same version has the same id and
record revision on every replica. Each replica keeps its own local history
of the versions it stored. An export sends the current heads with their
states and clocks; `revisionNodes` answers `EACCESS` for these records. The
receiver drops versions that its heads have seen, adopts successors and keeps
concurrent versions as competing heads; `get` then answers `ECONFLICT`. Two
competing heads reconcile automatically only when their states are equal,
or when this replica holds every common version both clocks witnessed and
those agree, and the three-way merge has no field conflict (the collection's
`conflicts` policy, below, can keep them instead). Nothing is decided by
time or replica. Otherwise resolve them with `resolve`, a write that names
the heads as `parents`, or `merge`, whose `reason` says what was missing.
A deletion is a version without a state: versions it has seen cannot bring
the record back, while a concurrent edit stays as a second head.
A clock lists, by replica, the edit counters it has seen as closed intervals
`[[start, end], ...]`: ascending, neither overlapping nor adjacent, so a gap
costs one interval. It holds at most 256 replicas and 64 intervals per
replica; a local edit beyond that is `ELIMIT`, and a received one
`EPROTOCOL`. A resolution whose `parents` cover all heads keeps clocks
compact. The heads witness every edit this replica committed; an eviction
keeps the highest edit counter they show beside the record's nodes. So the
replica never reuses a counter, and an evicted record comes back from any
copy, older or newer; a lineage started on the id after eviction continues
past the kept counter. A copy that claims edits of this replica it never
issued is `EPROTOCOL`.
A received version that reuses the edit of a different version is
`EPROTOCOL` too. Each version is always checked against the current heads
and the other versions of its message; older stored versions are checked
only as far as the bounded search of one message reaches.

With an `authority`, only that key writes, and its signed heads replace the
receiver's when their clocks have seen every local head; a concurrent or
stale authority state is `EACCESS` and changes nothing. Other signed records
adopt only a successor of the local state: concurrent signed versions are
`ECONFLICT` and change nothing. A `resolveSigner` callback receives the
record metadata and must not derive a public key from it: that would let a
message claim the authority.

Content grants, with field rules or a read filter, never receive versioned
records; an export page skips them and sends the rest.

An export page sends each record once: the join of its deltas in that page,
or its full state when an entry carries none. A session keeps its pull
cursor per peer, `selection` and `policyId`. Change `policyId` whenever the
grant's read rules change: a delta already sent under the old rules is not
sent again.

### Retention

A collection's `retention` option says how much editing history its
versioned records keep:

| Policy    | Default for        | Keeps                                                                      |
| --------- | ------------------ | -------------------------------------------------------------------------- |
| `full`    | versioned          | every revision                                                             |
| `compact` | none               | each head and its delta chain down to the nearest snapshot                 |
| `bounded` | none               | revisions within `bounds`: `count` levels below the deepest head, `age` ms |
| `state`   | mutable, immutable | the heads; every revision is written as a snapshot                         |

Mutable and immutable collections accept only `state`, since they have no
editing history. `bounded` requires `bounds: { count, age }` with at least
one positive integer; `bounds` with another policy is `ESCHEMA`. Every policy
keeps heads, deletion heads, the merge bases of competing heads and the base
of every unexpired edit session, local or registered here by another
replica, and `age` keeps a revision whose store time is unknown.

| Data                                          | Kept by                                              |
| --------------------------------------------- | ---------------------------------------------------- |
| Editing history and local `snapshot` versions | the collection's `retention`                         |
| Revision graph exchanged under `history`      | what retention keeps is what is exchanged            |
| Delta exchange buffer                         | `journalEntries`, `journalAgeMs`, `journalBytes`     |
| CRDT causal metadata                          | the record state; never reclaimed                    |
| Deletion markers                              | the record state or a deletion head; never reclaimed |
| Audit blocks and checkpoints                  | the storage `retention` option                       |

The journal packs 64 changes per segment. Until a segment fills, intermediate
changes use up to 62 reusable files. This bounds the bytes rewritten per
segment at the cost of up to 62 extra reads on open. A missing or damaged
journal resets its epoch and peers reconcile from the stored records.

Retention compacts a record only once it is settled: every live replica
holds its last change and, when any uplink is known, one uplink does. A
commit compacts its record at once when it is already settled. Call
`retain({ cursor, limit, signal })` periodically to sweep the rest: each call
scans up to `limit` records (default 256) and returns
`{ cursor, compacted, removed, deferred }`; repeat with `cursor` until it is
null. Records not settled yet and encrypted records while keys are locked
are `deferred` to a later sweep, so `retain` never waits for unlock. An
explicit `compact(id, retain)` ignores the policy and the settled rule but
keeps merge bases and edit session bases. `retain` also drops expired
registrations.

A grant can attest the replica that holds it:
`permissions.grant(rules, { replica: 'phone-1' })`, at most 256 bytes. When
such a client presents a journal cursor to `exportPage`, the server records
it as that replica's progress for that selection. A replica keeps at most 16
selections, and its new ones never displace another replica's entries. An
uplink session records how far the remote acknowledged its pushes. Of 4,096
entries in all, a full table drops the client entry acknowledged longest ago,
never an uplink's. A replica is live while it acknowledged
within `open({ absence })` (default 30 days) and at or past where this
storage was `absence` ago. A replica that stops, or keeps acknowledging an
old position, stops holding history back. Absence revokes nothing. An ack
is recorded for any grant that attests a replica, whatever its rights, and
grants with the same `replica` label and selection share one entry, so one
of them can advance it for another. That only costs the label's own merges:
attest a distinct label for each replica.
`sync.replicas()` lists the entries and `sync.forget(key)` drops one. A
damaged progress file never fails `open()` and is reported as an `error`
event once `open()` has resolved. A damaged client entry is dropped, which
costs only compaction; a damaged uplink entry is kept at position 0, so
changes not yet pushed stay unsettled until the uplink acknowledges them.

An uplink session that starts more than `absence` after its last completed
cycle, or whose pull position the remote journal no longer holds, emits
`stale` with `{ replica, since, reason, unsent }`; `reason` is `absence` or
`horizon` and `unsent` says the uplink lacks local changes. The session then
recovers by its normal cycle, pull before push, and emits `recovered` with
`{ replica, conflicts }`: the versioned records it changed that were left
with competing heads. When the remote compacted the common base, `merge`
answers `missing` and both heads stay until resolved. Conflicts that a
stale recovery leaves are marked `stale: true`.

### Edit sessions

An edit that reads a versioned record and writes later names its base with
an edit session, so a concurrent change is merged, not overwritten:

```js
const session = await storage.edit(id, { duration: 600000 });
await storage.update(id, { title: 'Draft' }, { edit: session.session });
await session.renew();
await session.release();
```

A session is durable at once in `edits/`. Its `base` is the record's heads
(`[]` for a new versioned record, with `entity` and `scope` given to
`edit`), or null for a mutable record. A write with `{ edit }` takes the
base as its parents: when the heads moved meanwhile it branches, and the
collection's policy reconciles the two heads in the same write. The base
then moves to the new head and the session renews. It moves with the commit
even when its file cannot be written (reported as `error`), and an open
after a crash between the commit and that file finds the move; a move naming
nodes the record does not hold, or malformed, is ignored and reported as
`error`. Retention keeps the base until release or expiry; a write whose
base is gone rejects with `ECONFLICT` ('Edit base is no longer available')
and writes nothing, so the draft stays with the caller. `duration` defaults
to 10 minutes and is at most one hour (`RangeError`); `renew()` extends it.
Expiry ends a session, local or remote, whichever process opened it: the
next `retain()` sweep drops it, as does `edit()` when the storage holds
1,024 local sessions, before it refuses with `ELIMIT`. A write through a
dropped session is a `TypeError` ('Unknown edit session').

`set`, `update`, `delete`, `merge` and `resolve` without `edit` are atomic:
they read and write their base under one lock, so they need no session.
Every non-UI path that reads a record and writes it later, such as a job or
an import, uses `edit()` as an editor does.

Unless the record stays `local`, the session is registered with the uplink
when the remote lists the `editing` route. This happens in the background:
`edit`, `renew`, `release` and a view's `save` never wait on the network. A
session's sends go out one after another, so a release never overtakes its
registration; changes made while a send is in flight share one send that
follows it with the session as it is then. `remote` is `acknowledged` once the uplink answered, else
`pending` until it does or the next session start sends it again. A
session's `others`, `storage.editing(id)` and the `editing` event `{ id,
entity, scope, registrations }` show the known registrations of other
replicas. `edit(id, { reserve: true })` makes the session a reservation of
the whole record, which the application shows as "reserved by X until T".

Sessions and reservations are advisory, never locks: no write of this or
any other replica waits for them or is refused because of them, their
expiry revokes nothing, and a reservation made offline only informs the
local application. Writes reach only their own session.

The `editing` route needs a grant with an attested `replica`. Registering
needs `write` on the record; renewing or releasing another replica's session
is `EACCESS`. A registration is shown, in replies, in `list` and in the
`${unit}/editing` notification, only for a record that `exportPage` gives
the grant, at the record's current policy: never in a local collection or a
record made local, a versioned record only to grants that receive its
history, and only to grants that may `read` it. Field rules and read filters
are checked against its current value, and a check that fails denies. While
keys are locked, a check that needs a protected value answers 423. A replica
registers with its uplink only, one hop; a server holds at most 64
registrations per replica and 4,096 in all.

A versioned record view edits through a session on the heads it shows when a
change starts its pending edits, and `save()` writes with it: a compatible
concurrent change merges, an incompatible one leaves the view conflicted.
Edits in the second half of the session renew it; a save on an expired or
released session opens one again on the base of the pending edits, so a
concurrent change to the same field still conflicts. When that base is gone,
the save rejects with `ECONFLICT` ('Edit base is no longer available') and
keeps the edits: read them with `delta()` and apply them to a new view. An
edit made while a save is in flight builds on what that save wrote, unless a
concurrent change that landed after it changed one of its paths: then it
keeps the heads the view showed then as its base, so that change still
conflicts with it. Paths compare as conflict paths do, objects per field.
A view's saves run one after another: each takes the pending edits, base and
session when the saves before it settled, failed ones included, and those
still queued when the view is disposed reject with `ECLOSED` unwritten. A
save on a locked or disposed view queues behind none: it rejects at once.
`view.reserve()` reserves the record and `view.conflict()` describes its
conflict; `dispose()` releases both. Mutable views keep their revision
check.

### Conflicts

A conflict is a versioned record's competing heads. `conflict(id)` describes
it, waiting for unlock: `{ key, reason, stale, kept, since, heads, base,
merged, paths }`, where each head has its `origin` (`local`, `remote` or
`unknown`), `merged` is the strict base with every compatible change and
`paths` are the fields changed on both sides. `conflicts({ entity, scope,
cursor, limit })` pages through conflicted records from headers only, and
the `conflict` event `{ id, entity, scope, key, stale }` follows every
commit that leaves competing heads. Mutable records converge and have no
conflicts. A damaged annotation reads as none: it is reported as `error`,
`conflicts()` skips it and the next write that leaves competing heads writes
it again. A damaged session file never fails `open()`: it is removed and
reported as `error` once `open()` resolved.

`resolve(id, { key, strategy, prefer, value, resolver })` writes the result
on the heads through every write check: validators, rights, signature and
audit. `key` must name the current conflict, else `ECONFLICT` ('Conflict
changed') and nothing is written. It resolves with the new head, or null
when the heads stay.

| Strategy                        | `resolve`                                                                                |
| ------------------------------- | ---------------------------------------------------------------------------------------- |
| `automatic`                     | the three-way merge; `ECONFLICT` when fields conflict                                    |
| `manual`                        | the `value` the user built                                                               |
| `prefer-local`, `prefer-remote` | compatible changes, then the preferred head at each conflicting path; `prefer` names one |
| `prefer-authority`              | the authority's own heads, on the authority replica only                                 |
| `keep-both`                     | keeps the heads and marks the conflict `kept`                                            |
| `custom`                        | the registered `resolver`                                                                |

A preference that matches no single head is `EINVALID`; without a base, or
for an edit against a deletion, the preferred head is taken whole. With
more than two heads only `manual`, `prefer-*` and `keep-both` apply.
`prefer-authority` applies only where this storage signs as the
collection's `authority`, and prefers its heads from before the import;
anywhere else it is `EINVALID`.

The entity option `conflicts` sets the unattended policy for imports and
edit writes: `automatic` (the default) merges equal states and strict
three-way merges, `keep-both` merges only equal states, and `{ custom: name
}` runs `open({ resolvers: { name } })` on what the merge leaves, over a
strict base only. An `authority` implies `prefer-authority`; strategies that
need a user are `ESCHEMA`. Resolvers are local code and get a frozen `{ id,
entity, scope, base, heads, paths }` without time or replica: they should be
deterministic, so replicas that resolve the same pair write the same
revision. They return `{ value }`, `{ deleted: true }` or null; null, a
throw, or a state that the schema, a validator or an importing grant
refuses keeps both heads. A throw or a refusal is reported as `error`: an
`Error` with the record's `id` and `entity`, the refusal as `cause` and its
`code` (none for a throw). Resolvers run outside every storage
lock; an edit write whose resolver or validator ran while another write of
the same record committed starts again from the current state, up to 8
times, before it rejects with `ECONFLICT`.

Concurrent signed versions are still refused: `ECONFLICT` under `snapshot`
and `EACCESS` under `history`. Keeping them would need per-version proofs
or signatures by every receiver, which would change the trust model.

## Development

Run `npm ci`, `npm run build` and `npm test` from the checkout. The build
regenerates the browser module from the shared source. Node.js 22 or later is
required.

## Contributors

See GitHub for full [contributors list](https://github.com/metarhia/globalstorage/graphs/contributors)
