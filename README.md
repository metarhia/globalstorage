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
disposable database, `{ path }` for a Node directory, or `{ name }` for a
browser OPFS root. The default is persistent. Use a browser Service Worker to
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

## Data and concurrency

Records have UUID identities, scopes, schema versions and content revisions.
The default schema includes a general-purpose `record` collection. A mutable
collection can declare LWW registers, maps, grow-only or PN counters,
grow-only, observed-remove, add-wins and remove-wins sets, multi-value
registers and RGA sequences. Immutable records accept identical retries.
Versioned collections retain independently addressed snapshots and deltas.
`heads()`, `describeHistory()`, `merge()` and `compact()` expose the history.
Competing heads raise `ECONFLICT` on record reads and saves. Pending edits on
an open view remain available through `delta()` while the history is resolved.

`set`, `update`, `delete` and `swap` can compare the observed revision under
the writer lock. A failed comparison returns false. Collection record views
keep pending edits until `save` succeeds. Changes appear in subscription
events after publication. A mutation batch reports the successful prefix on
failure. After a native write error, a fresh read verifies the durable
publication and audit tail before returning the stored value. Use that
revision when deciding whether to retry a mutation. Writes already queued
at interruption reject with `ERECOVER`.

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

Pass `hash: 'tree'` to `binary.open` to seal with an RFC 6962 Merkle tree
hash, SHA-256 over 64 KiB leaves, instead of SHA-256 of the whole object.
Each chunk digest is the root of its subtree, so the chunk size must be a
power of two from 64 KiB to 16 MiB, and sealing hashes chunks independently,
about three times faster in a browser. The manifest records `hash: 'tree'`
and references keep their shape, but the digest no longer equals SHA-256 of
the bytes: keep the default where an application checks that.

In a window, the browser adapter writes fragments in place through
`FileSystemSyncAccessHandle` in its own dedicated I/O worker, and it uses
the handles directly when it runs inside a dedicated worker. Service workers
cannot start workers, so they keep writing through `createWritable`.

Use a collection's audit, encryption, signing and authority options to
establish its publication policy. The KeyStore manages named key versions.
Audited mutations link content to a blockchain, and signed checkpoints
summarize elapsed periods. Trusted JavaScript contracts use registered local
implementations and a bounded reader with commit-time read-set validation.

Servers expose `registerStorage` on a Metacom host and issue revocable grants
from `Permissions` after authenticating the connection. Clients use
`storage.sync.attach` with a token, local policy and peer identity.
`detach` retires the current session. Explicit peer exchanges use the same
grant and record formats. Local-only records remain on their installation.
A private versioned record keeps its private history. To publish its current
value, read it with `get` and `insert` that value under the public entity and
scope. The new record has its own UUID and an independent initial revision.
Each acknowledged import saves the remote journal position with the local
outbound cursor. An authenticated restore that moves backward reconciles the
eligible inventory in both directions. A changed identity or conflicting
signed history suspends synchronization for manual recovery. Accepting a
replacement checkpoint requires the configured recovery verifier and retains
the previous anchor.

See [public declarations](./globalstorage.d.ts) for operation arguments,
grants, key management, checkpoint proofs and binary streams.

A peer that serves only byte ranges can register the unit with
`registerStorage(host, storage, { permissions, unit, binaryOnly: true })`.
The application grants access to each permitted binary reference and manages
its connection lifetime. The worker calls the same manifest and range methods
as the selected uplink. Ordinary downloads retain confirmed ranges for
resumption. Use `retainPartial: false` when a transient peer transfer must
discard its incomplete local draft on failure.

## Development

Run `npm ci`, `npm run build` and `npm test` from the checkout. The build
regenerates the browser module from the shared source. Node.js 22 or later is
required.

## Contributors

See GitHub for full [contributors list](https://github.com/metarhia/globalstorage/graphs/contributors)
