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

[Metautil](https://github.com/metarhia/metautil) 6 is the only runtime
dependency, for now from its branch `shared-utilities`. npm 12 installs a
dependency from Git with `--allow-git=all`. Bundlers that honor the
`browser` field resolve the browser module's `./metautil.js` import to the
installed Metautil package. When serving files directly, put
`metautil.mjs` from the same package beside `globalstorage.mjs` under the
name `metautil.js`. Service Workers and Dedicated Workers that import it
must be module workers.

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
`list(folder)` gives the names of the files. A file system that writes under
temporary names of its own leaves them out, and lists them as well when it is
called as `list(folder, { temporary: true })`: the storage finds in this way
what a stopped process left. One that writes in place ignores the option.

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
registers and RGA sequences. Immutable records accept identical retries;
a received copy that differs is refused with `EIMMUTABLE`.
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
The stamps of a mutable record carry the time of the device that wrote
them. A received state or a `joinDelta` with a time more than one day ahead
of this device's clock is refused with `ECLOCK`, so a forged time cannot
move the store's clock towards its limit. A record this device stamped
ahead while its clock ran fast stays writable: its next stamp follows its
own, while other records keep the device time. A store whose saved clock
is more than one day ahead, or is not a time, opens with the device time.
Versioned collections retain independently addressed snapshots and deltas.
`heads()`, `describeHistory()`, `merge()` and `compact()` expose the history.
Competing heads raise `ECONFLICT` on record reads and saves. Pending edits on
an open view remain available through `delta()` while the history is resolved.

Only `delete` removes a record: the data of `insert`, `set` and `update`,
and the changes of `swap`, must be a plain object. Anything else, null
included, is `ESCHEMA` and writes nothing. The order of its fields is not
kept: a record is stored with them in alphabetical order, and an application
sees them so after a restart.
`set`, `update`, `delete` and `swap` can compare the observed revision under
the writer lock. A failed comparison returns false. Collection record views
keep pending edits until `save` succeeds. Changes appear in subscription
events after publication. A mutation batch reports the successful prefix on
failure. After a native write error, a fresh read verifies the durable
publication before returning the stored value. Use that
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
uses its observed revision and the ordinary validation path.
Deleted records also count toward the upgrade. They stay deleted and
skip `transform`. A mutable deletion keeps its original timestamp.
Versioned records with competing heads are skipped; after the other records
are upgraded, `upgrade` rejects with `ECONFLICT`, the upgraded `count` and
the `conflicts` ids. Merge them and call `upgrade` again.
A schema-only change also publishes a new revision. Historical versioned
nodes retain their original schema and content. A change to an immutable
payload requires a separate immutable record.

OPFS and the native Node filesystem hold authoritative records. Indexes are
derived data. The browser keeps them in IndexedDB. Node keeps them in page
files under `indexes/` of the storage root, so an opened storage reads an
index from disk instead of rebuilding it. A `{ memory: true }` storage keeps
its indexes in memory. Queries can use compound indexes, external keys,
references and tokenized text fields. Inspect the returned `truncated` flag
when a selection must be complete. Encrypted collections keep record values
out of persistent derived indexes. A record that would give one index more
than 1,000 keys, such as an indexed array or a `many` reference with more
elements, a key of more than 1,024 characters, or keys of more than 256 K
characters together, is refused with `ELIMIT` before anything is stored, also
when it arrives by synchronization. A string takes three characters more than
its length, and a compound index repeats it for each value beside it. A text
field keeps its first 1,000 tokens instead.

A file index is a B+ tree of JSON pages, `indexes/<xx>/<id>.json`, named by
`indexes/state.json`. A changed page gets a new id, so a saved page never
changes. Pages hold up to 64 rows, and memory keeps at most 256 cached and
1,024 changed pages (about 7 MB) whatever the number of records. A
checkpoint saves the changes at 1,024 changed pages, 2,048 commits, half of
the entries the journal keeps (`journalEntries`, `journalBytes`) or a minute
of commits, and at close. It writes the changed pages without flushing, then
flushes the state that names them, then removes the pages that state no
longer names. The state keeps the generation it reached and the journal
epoch. After a crash the index applies the current values of the records
changed since then, from the journal: with the default journal at most
1,024 commits, about 0.3 s. A power cut may keep the state and lose pages
it names; the first query that misses one rebuilds the index, with the
same answers. Pages that no state names, such as those whose removal a
power cut undid, go when the index next opens behind the journal (a close
saves the generation it reached, so a clean open costs nothing here): it
lists the page folders and reads the tree only when more pages are left
than the state counts. A cut right after a checkpoint that reached the
journal may leave such pages until the next open after a crash or a
build; they are never read. A build sorts
the rows of every record, up to 32,768 in memory and more in sorted runs
under `indexes/runs/`, and writes each page once, bottom up and 7/8 full.
A state of another layout, replica or schema, a journal that no longer
covers the gap, an index ahead of the records or a damaged or missing page
means a rebuild on the next query; a damaged page found by a query
rebuilds the index and runs the query again. A rebuild reads every record
and holds writers back until it ends. A store opened without any commit,
in memory, IndexedDB or files, builds its indexes at open, which normally
finds no records, and adds each write to them, so its first query reads no
records, however many were written before it. A rebuild reads the records
in groups of 32 at a time.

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

A scope is a string of at most 255 characters. A longer one makes a write
fail with `ESCHEMA`, and a received record with it is refused (`EPROTOCOL`).

An id never reaches a path. A record is stored as `records/<xx>/<slot>.json`,
where `slot` is the SHA-256 of a fixed domain line and the id, in 64 hex
digits, and `xx` is its first two digits. Revisions live under
`revisions/<xx>/<slot>/`. The record keeps its id, and every read and scan
checks that the file holds the id its name is the slot of. A mismatch (a
misplaced file, tampering or a hash collision) fails with `ECORRUPT` and never
overwrites or merges records.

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
`truncated` before treating such a page as complete. With `scope` the index
gives candidates of that scope alone. A `permit` is asked about candidates of
every scope, so name the scope beside it where records of others could fill
the 10,000.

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

## Entry logs

A `log` entity keeps lists of entries instead of records, one list per
scope: chat messages, events or any other history that only grows. Writing
an entry, reading the newest page and opening the storage cost the same
however long the list is. A log takes only `encrypt` and `scope`, and stays
on this storage.

```js
const storage = await open({
  path: './chat',
  schema: { entities: { Message: { strategy: 'log', encrypt: 'chat' } } },
});
await storage.keys.loadOrCreate('chat', 'data');
const log = storage.entryLog('Message', 'room-1');
const { entries, appended } = await log.append([
  { operation: 'client-7:41', content: { text: 'Hello' } },
  { operation: 'client-7:42', content: { text: 'Are you there?' } },
]);
const newest = await log.read({ limit: 50 });
const older = await log.read({ before: newest.entries[0].seq, limit: 50 });
```

`append` takes one entry or up to 1,024 and writes them atomically. Each
entry names a caller's `operation` id, a record id string; an id the list
already holds, or one repeated in the call, appends nothing and returns the
stored entry, so a retried request is safe. `find(operation)` returns that
entry. `read` returns entries in ascending order with the `head`: the newest
`limit` entries (default 50, at most 1,024), those before a position, or
those after one. Stored contents that take more than 8 MiB in memory end a
page early, with one entry at least, so its length does not tell the end.
`next` does: pass it as `before`, or as `after` in a page asked with
`after`, to go on in the same direction; it is null when nothing is left.
`head()` returns `{ seq, hash, period }`.

Each entry has a position `seq` from 1, the start of the 5-minute UTC
`period` in which this storage accepted it, links `prev` and `skip` to the
hashes of the previous entry and of entry `skipOf(seq)`, the `digest` of a
random salt and the content, and its `hash` over `seq`, `period`,
`operation`, `digest`, `prev` and `skip`. Entry 1 and entries whose skip position is 0 link to the
list's start, a digest of entity, scope and the node that orders the list:
the `node` of `periods`, or '' without them. A list of another node is a
copy, which names that node. `skipOf(n)` makes skew binary
jumps: `n` splits into the largest `2^k - 1` not above it and the rest, and
a jump covers a whole `2^k - 1`, so a path from any entry to any older one
takes at most about `3 log2(n)` steps, 105 to entry 1 from `2^53 - 1`. The
period comes from
the `now` option of `open` (default `Date.now`) and never goes back within a
storage: after the clock goes back, entries keep the newest period already
accepted.

`read` checks the entries it returns by their hashes, contents and links,
and by the link of the entry after the page or the head.
`verify({ from, to, hash })` checks a path through skip links. By default
it returns whole entries from the head down to entry 1. With
`links: true` every position on the path, including both ends, returns the
same `EntryProofLink` as `prove`, with just `seq`, `period`, `operation`,
`prev`, `skip`, `digest` and `hash`. A link says nothing about erasure.
It has no `erased`, `salt` or `content` field, even for an erased entry.
The node checks the entry hashes, links, list start where reached, period
order and trusted hash. It does not open or validate the bodies, check
authentication tags or compare content with its digest. Use `read` or the
default `verify` to check the content too.

`entryPath(from, to)` gives the positions. A reader can mix whole entries
and links on that path in `verifyEntries(entries, { hash, entity, scope,
node })`. It checks any supplied content against its digest. Only a whole
entry with `erased: false` supplies content, which can itself be `null`.
One head names one entry at each position, by `prev` and by `skip`. A
reader of one path sees only the route that path takes: a node that signs
a head over two entries at a position, one reached through `prev` and one
through `skip`, can show either to a reader without a copy. Where the given
entries reach a position by both routes, `verifyEntries` refuses another
entry by either (`Links to the entry differ`). A copy compares each page
with the entries it holds, by both routes, and refuses the second entry
with `EREWRITTEN`. A proof has one path, the one `entryPath` gives, so one
record proves one entry at a position. Two heads that differ, in two
records, can still show two entries at a position: only a reader with a
copy or a kept record sees that.

`erase(seq, { mark })` removes the content and salt of one entry and keeps
its position, period, operation, digests and links, so its neighbours still
verify. `mark` is the position of a later entry, the signed request to
erase that the application appended; it stays in place of the content, and
the check of period hashes reports an erased entry without one. With period
hashes the erasure waits for the hour (see below). A damaged file rejects
with `ECORRUPT`.

An `access` option from `Permissions` checks rights on the log's entity and
scope: `write` to append, `delete` to erase and `read` for the rest. Rules
with record `ids` or `prefix` grant nothing on a log. A list has no record
for a grant's `filter` or `validate` to look at: a grant with either fails
with `EACCESS` (`Entry lists take no grant with filter or validate`) rather
than going without them. A revoked grant ends a call that waits, and a
write asks the grant again in the record lock. Entries of an
encrypted log are sealed with the entity's data key and wait for unlock like
encrypted records. Log calls share the record lock: appends serialize with
record writes. Appends that wait for the lock together share one commit,
on one list or on many: the files of every list are written together, then
every head together. An append that finds the lock free starts at once;
the calls that queue meanwhile form the next commit. The entries of one
list follow in call order, each call gets the result it would get alone,
with the head after its own entries, and a crash loses only calls that got
no result. Each list keeps its own result: an error in one list, such as a
damaged file, a copy in its place or a refused period, fails only the
calls to it and leaves nothing of it behind. An encrypted list whose key
store is locked waits for the unlock outside the commit, with the later
calls to it queued behind, and holds no other list. A call whose `signal`
aborts before its commit starts leaves it; a commit holds up to 256 lists
and up to 1,024 new entries a list.

A commit writes at most 64 files at once, so it stays well within a limit
of 1,024 open files. Node.js flushes files in its thread pool of 4 threads
by default, and the library sets nothing there. A server with many lists
should start with `UV_THREADPOOL_SIZE=64`: on btrfs on NVMe a commit of 200
lists then takes 0.3-0.4 s instead of 2 s, and 20 lists about 80-110 ms
instead of 200 ms.

The files of a list live under `entries/<xx>/<list>/`: `head.json` holds the
newest entry's position, hash and period with the up to 15 entries after
the last full block, and `<block>.json` holds 16 entries each. The content
of an entry, as canonical JSON, may take up to 512 KiB; more fails an
append, or a page given to a copy, with `ELIMIT`. As the head keeps the
newest entries until their block is full, each append writes them again:
an entry of 512 KiB is written up to 16 times. Put large content into
binaries and keep their references in the entries.
`operations-<n>.json` are the buckets of the operation index: about 128
operation ids each with their positions, addressed by linear hashing over
the length of the list, so the index keeps no state of its own. The bucket
of an id is a hash of the id under a random salt of the list's head, made
on this storage, so ids chosen elsewhere cannot fill one bucket; the salt
is in no entry, hash, page or view. A bucket
only names a position; the entry there proves the operation, and a missing
or damaged bucket is rebuilt by reading the list. The head is written last,
after the blocks and the buckets, including the new bucket of a split, so a
crash leaves the list as it was; the files before the head are written
together, so a commit waits for two flushes whatever its size. A list
whose head is missing while block 0 is there fails with `ECORRUPT` (`head
is missing`) instead of reading as empty, so no append writes over its
history. A first append that fills a block writes an empty head
`{ entity, scope, seq: 0 }` before its blocks, at the cost of a third
flush, so a crash in it leaves an empty list that takes the append again;
a first append of fewer than 16 entries writes only its head.
The operation ids and periods of an encrypted list stay readable on disk:
the head, the blocks and the index name them in the clear, and only the
content and its salt are sealed. Choose ids that tell nothing, such as
random UUIDs.
`state/period.json` keeps the newest period accepted.

At 1,000,000 entries the index takes about 7,800 files of about 6 KiB with
UUID operation ids, about 50 MB. An append reads and rewrites one bucket,
and every 128 appends a split reads one more and writes the new one; a
lookup reads one bucket and the entry it names.

With `head`, an append takes 1 to 16 entries against the head its author
named and stores all or none. A ledger and any append with `validate`
require `head`. Omitting it throws a TypeError before validation.
When the list holds every operation of the call, their stored entries
return before either check. If it holds only some, the call fails with
`ECONFLICT`. A different head gives `EPRIOR`.

`validate(entry, head)` runs once before the record lock, so the check
can read the storage. It receives `{ operation, content }`, or an array
of these in order when `items` is an array, and the head they follow.
If the check throws, the error reaches the caller and nothing is written.
Under the lock the node checks the operations and the original head again.
If another append moved the head, the caller gets `EPRIOR` and can review
the new head before trying again with the same operation ids.

`replay(validate, { after })`, on a list or a copy, calls the check for
each entry in order with the head before it. The result names the first
refused entry with the error, or holds `valid` and the head.

```js
const ledger = storage.entryLog('Payment', `account-${payer}`);
const validate = (entry, head) => {
  if (balanceAt(head) + entry.content.amount < 0) throw new Error('Funds');
};
const head = await ledger.head();
const paymentResult = await ledger.append(payment, { head, validate });
// A transfer and its fee, against one head, stored together or not at all
const both = (entries, at) => entries.forEach((entry) => validate(entry, at));
await ledger.append([transfer, fee], {
  head: paymentResult.head,
  validate: both,
});
const { valid, seq, error } = await copy.replay(validate);
```

A `log` entity declared with `ledger: true` is a ledger: its entries are
never erased. Every append names its head, `erase` refuses with
`EINVALID`, and a copy refuses `erase` and `drop` and takes no erasures
from pages. Keep amounts, ids and digests in a ledger and any personal text
in a list that can be erased.

### Copies of a list

A device keeps a copy of a list another storage owns, usually its node,
with `storage.entryCopy(entity, scope, node)`, where `node` is the name
the owner gives in `periods`. The copy holds the entries it was given,
exactly as given and with holes, under the newest head it was given; it
never needs the whole history. A list is either own or a copy, decided by
its first write: `append` on a copy and `store` on an own list fail with
`EINVALID`.

```js
// Node: a server method serves a page with the skip paths that link it
// to the head and to the head the device remembers (`known`)
const page = async ({ room, before, after, limit, known }) => {
  const log = storage.entryLog('Message', room);
  const found = await log.read({ before, after, limit });
  const { seq, hash } = found.head;
  const entries = [...found.entries];
  for (const to of [found.entries.at(-1)?.seq ?? 0, known ?? 0]) {
    if (to < 1 || to >= seq) continue;
    const path = await log.verify({ from: seq, hash, to, links: true });
    if (!path.valid) throw new Error('Damaged log');
    entries.push(...path.entries);
  }
  return { entries, head: found.head };
};

// Device: the newest page first, then older pages on demand
const copy = storage.entryCopy('Message', 'room-1', 'node-1');
// Pages of the node may erase; pages from another device must not
const ask = async (options) => {
  const known = (await copy.head()).seq;
  const page = await api.chat.page({ room: 'room-1', known, ...options });
  return copy.store(page, { erasures: true });
};
await ask({ limit: 50 });
const shown = await copy.read({ limit: 50 });
for (const { first, last } of shown.missing) {
  await ask({ before: last + 1, limit: Math.min(1024, last - first + 1) });
}
```

`store({ entries, head })` takes up to 2,048 entries and links in any order,
as `read` and `verify` of the owner return them, with the head the caller
trusts. Before writing, it checks each hash, any supplied content against
its digest, and the list's start. Each new entry must be named by the
trusted head, a newer entry already linked to it, or `prev` of the stored
entry after it. Stored neighbours must agree and periods must never go
back. A head past the stored one must link back to it through the given
page or a skip path (a join), which the server above adds for `known`.
So a copy always holds one history.

- `EREWRITTEN`: the owner rewrote history. Another head, or another entry
  that the head or a linked entry names, at a stored position, or a link to
  the stored head or a stored entry that names another hash.
- `ECONFLICT`: the head is older than the stored one, as with a late
  response.
- `EUNTRUSTED`: an entry fails its hash, digest, list start, period or
  links, is past the head or is linked to nothing, or a new head is not
  linked to the stored head.

Each changes nothing. The same page again changes nothing. `erased` is not
covered by the hash, so any sender could mark an entry erased. By default an
erased entry therefore never touches a stored one, and one for a hole only
serves as a link: the hole stays. Store the pages of the owner, the node,
with `{ erasures: true }`: an erased entry then erases the stored one with
the same hash, or is stored erased in a hole, and never gets its content
back, so an erasure reaches every copy, also one that comes back after a
year.

The copy keeps proof links. A matching whole entry fills a link, even in
the same page, and a link never replaces an entry. An allowed erasure
wins over both. `store` returns the head, `added` for newly available
entries (including erased ones) and `erased` for entries that lost content.
Links alone count for neither.

After the owner restores a backup, a page may give an older head or
different entries at positions the copy holds. `store` still refuses it
with `ECONFLICT` or `EREWRITTEN` and leaves the copy intact, even if an
administrator signed a restart.

`read` takes the windows of an own list and returns the stored entries of
the window, ascending, its `missing` ranges `{ first, last }`, the head and
`next`, which goes on past the holes too.
Positions with only a link are in `missing` along with holes. `scan` skips
them, `find` returns null and `replay` stops with `ENOTFOUND` at the first
missing entry.
A device back after weeks stores the newest page with the join; the
positions between its old head and that page then read as missing until it
asks for them. Holes fill from either side in pages: `before` the stored
entry above a hole, or `after` the one below it with the path to the head.
`scan({ before, limit })` returns up to `limit` stored entries before a
position, newest first, skipping holes, for a search, and ends early like
`read`; pass `next` as `before` for the next page until it is null. `drop({ first, last })` removes the entries
and links of a range to free space and counts only the entries. They become
a hole and the head stays. `size()` returns the `files` and `bytes` of the
copy's folder. `remove()` deletes the whole copy and returns whether there
was one; a later `store` starts a new copy. It removes the head first, so
after a crash a half-removed copy reads as empty, and the next `store` or
`remove` clears what is left. It needs `delete` and is refused on an own
list.

`find`, `head`, `erase` and `verify` work as on an own list, over what is
stored; the operation index of a copy counts the operations it was given
in `head.json`, since its head is not its length.
`verify` needs every entry of its path stored and otherwise fails with
`ENOTFOUND` naming the first one missing. With `links: true`, a stored
link suffices at any position. `erase` and `drop` change only
this copy and need `delete`; `store` needs `write`. Encryption with the
entity's key, locking and usage are as on an own list, and nothing about a
copy stays in memory between calls, so a device may keep thousands.

A copy's `head.json` holds `copy: true`, the trusted head, the numbers of
its bitmaps and the count of indexed operations. A drop leaves the index
alone: a bucket may name a position that no longer holds the entry, which
a lookup checks, and a store counts only operations the index does not
already name at their position, so dropping and storing a page again does
not grow it. Each `<block>.json` holds
only the stored entries of its 16 positions, and each `bitmap-<n>.json`
marks which of 4,096 blocks hold entries, so a scan or a drop skips a hole
of any size in a few reads. A store writes the operation index, the head,
the bitmaps and the blocks in that order, and a drop removes blocks before
their marks, so a crash leaves at most a hole. Storing, reading or
scanning a page touches the blocks of its positions, their neighbours, the
head and a few bitmaps, however long the list is and however many holes it
has; storing a page also rewrites the index buckets of new operations, up
to one per entry.

### Period hashes

A node opened with `periods` signs, for every 5-minute UTC period in which
any of its lists got entries, one record over the newest entry of every
list. The newest entry links to all older ones, so the newest record covers
the whole history.

```js
const storage = await open({
  path: './chat',
  schema,
  signer: nodeSigner,
  periods: { node: 'node-1' },
});
storage.on('periods', (records) => announce(records));
const proof = await storage.entryLog('Message', 'room-1').prove(seq);
// On a client, without a storage
const { valid } = await verifyEntryProof(proof, { entry, publicKey });
```

A record is
`{ node, seq, start, end, root, count, signerVersion, prev, skip, signature }`.
The records of a node are one list numbered from 1, linked like the
entries of a list. `start` and `end` bound the 5-minute period. `root` is an
RFC 9162 tree with one leaf `['list:<list>', hash]` per list, the hash of
its newest entry by the end of the period, in the order lists got their
first entry, and `count` is the number of leaves. `prev` is the hash of
record `seq - 1` and `skip` that of an older record chosen as for entries,
both the genesis `digest('gs:period:genesis:2', [node])` where there is no
such record, so any two records are joined by a path of about 3 log2 of
their distance: at most 47 records over a century of 5-minute periods.
`signature` signs `periodHash(record)`, a digest of all fields but the
signature, and `signerVersion` names the version of the node's key that
signed it. A period without entries costs nothing and has no record. The
node keeps every record, at most about 105,000 a year.

A close never reads all lists. An append that puts a list into a new period
leaves a marker, and the close updates the leaves of the marked lists and
their paths in a stored tree with pages of 16 nodes for every fourth level.
With 100,000 lists of which 1,000 changed, a close reads 1,000 heads and
about 1,000 tree pages and holds at most 1,024 lists in memory. Reads and
writes that do not depend on each other run side by side, at most 64 at
once; on a real disk the 4 threads of Node.js limit them unless
`UV_THREADPOOL_SIZE` is raised. The state that names the new pages is saved
after all of them. The signed record reaches disk before `state.json`
names it. Closing again after a crash keeps the saved signature and key
version. A different body at that position is damage.

Records are in the periods through change lists. Every write of a
synchronized record appends `{ id, revision }` to the change list of its
scope, an ordinary list of entity `changes` under the operation
`String(seq)` of the write, in the commit of the write: a crash after the
record file leaves the entry to the next open, which appends it once. So
the tree has one kind of leaf, the newest entry of a list, and a reader
sees every write of a scope in order, every state in between and a record
written in every period. `storage.changes(scope)` reads, finds, proves and
verifies a change list and refuses `append` and `erase`. `local` records
have none, nor the records of an entity declared with `changes: false`.
An entity that drops `changes: false` later has no entries for its older
records: the check names each of them `Record is not in its change list`
until it is written again, and an open fills in only the last write, so
an upgrade that wants them listed writes them again. A node answers for every write its change lists name: `evict` refuses such a
record with `EINVALID`, and a storage that holds records cannot start
period hashes. A write then costs about two more files: on a local disk
about 1.3 ms instead of 0.55 ms, in memory 0.4 ms instead of 0.1 ms.

`log.prove(seq)` returns the skip-link path from the newest entry of the
list in the newest record down to `seq`, the path of the list's leaf to the
record's root, and the record. `verifyEntryProof(proof, { entry, publicKey
})`, or `trusted` with a record the client keeps, checks it without a
storage. Its `proven` is `entry` when `entry` carried its content and the
content makes its digest, and `link` when only the position, hash and
digest are proven: a caller that passes a link checks the content it shows
itself. The proof's entries must be the path `entryPath` gives. A `path`
of records newest first, each linked to the one before, must hold the
proof's record; its newest record must be signed, `trusted` or the `kept`
one, and with `kept` the path holds the kept record too. A replaced key
version may be its thief's, so it signs no newest record: a record it
signed needs a path up to a record of the next version,
`periods.path(record.seq, upper)`. The thief signs no record of the next
version, so a record closed before the replacement still proves its
entries to a reader who was away. A reader that kept a record adds
`periods.path(kept.seq, record.seq).slice(1)` below it.

The newest record proves that an entry is in the list, not that it was
there when its period closed: a node can append an entry later with an old
period. Where the period decides whether an entry counts, the record of
that period does. The tree keeps only its newest paths, so a list is
pinned first: `log.pin()` makes the record that closes the open period, or
the newest one when nothing else changes, keep the path of the list's
leaf, and `log.prove(seq, { record })` proves an entry by it, with
`ENOTFOUND` for an entry after the list's head in it or a record that did
not pin the list. A ledger pins every period it has entries in. A chat
pins its lists when it removes a member, and a device that comes back
after a long time checks each entry of an author removed in the gap by
the record of the removal, one proof per removal, not every record of the
gap.

A client keeps the newest record it checked. `storage.periods.head()`
returns the newest record, and `storage.periods.path(from, to)` the records
from `to`, by default the newest, down to `from`, each named by a link of
the one before it. `comparePeriodRecords(kept, path, { publicKey })` checks
the path down to the kept record's `seq` and returns `{ status, record,
reason, restart }`. With `same` or `extends` the client keeps the newest
record. A `rollback` gives the node's newest record, older than the kept
one. A `conflict` gives the other record at the kept sequence number,
evidence of two histories. A failed signature, link or field check gives
`unverifiable` and a reason. Without a kept record, `null`, the
newest record of the path is checked alone. `trusted` in place of
`publicKey` names the record the path must start with. Every reader refuses
a record whose `end` is more than an hour past its own clock, `now`
(default `Date.now`), as `Record from the future`.

`storage.periods.verify()` reads every list, checks each entry's hash,
links, period order and erase mark, makes every period again from the
entries, compares each with the stored record, its links and its
signature by the key history, and names each record that differs, is
missing or is not signed, each list missing from the periods and each
entry in a period after the open one. It also compares the
change lists with the records: an entry names a write its record holds or
has gone past, and each record of a change list finds its write there.
Problems name the record in `id`: `Record is missing`, `Record is older
than its change list`, `Record differs from its change list`, `Record is
not in its change list`.

One call holds off closes until it ends. On a large node the check goes in
steps: `verify({ limit: 1000 })` reads about a thousand lists, change
entries or records, a list once for each period with its entries, holds
off closes only
meanwhile and returns `cursor`, which the next step passes as
`verify({ limit, cursor })` until it is null; `valid` holds only then. The
check compares the entries with the records, newest record and size the
node had when it started, so closes, appends and erasures between steps
add no problem, and a forgery there all along is found as by one
call. The cursor goes on after a restart: the first step after one reads
where each list stood, and a step cut by a crash starts the check again
under the same cursor. A call without `cursor` starts a new check and
drops the old one, whose cursor then fails with `ENOTFOUND`.

Erasure waits an hour after it is asked, however old the entry is.
`erase(seq, { mark })` returns `'marked'` and keeps the content under a
mark named by the 5-minute step of the call. The first close an hour after
that step erases the entry, once a record covers the entry's period; until
then `restore(seq)` takes the mark back, and `restoreUntil(seq)` returns
the node time in ms it works until, or null without a mark. Asking again
in a later step keeps the first mark and its hour and adds none. The node
lists the marks once after it opens and then looks up the marks of one
entry, so these calls cost the same however many marks wait.

Periods never go back. The node trusts its clock while it runs ahead of the
elapsed time, `elapsed`, by no more than a minute. Small steps add up, and a
gain of a minute a day is forgiven as drift. A clock further ahead, or
a start more than a day after the time it saved last, holds the periods:
entries go on into the last open period and no period closes until an
administrator calls `storage.periods.confirm({ time })` with the time read
elsewhere, as on the administrator's device. The node confirms only when
its clock is within a minute of it and refuses with `ECLOCK` otherwise.
`storage.periods.state()` returns `{ node, held, clock, trusted, period,
closed }` and a `clock` event reports a jump. Each open trusts a day of
gap, so a clock moved on by up to a day at each restart is never held:
whoever restarts the node watches its clock. A storage with period hashes
opens only with `periods`, and one that has entries cannot start them.

By default `elapsed` counts a suspend. In Node.js it is the system uptime,
`os.uptime()`. Its documentation says only that it returns the uptime in
seconds, in whole seconds on Windows. libuv, under Node.js, reads it on
Linux from `/proc/uptime` or `CLOCK_BOOTTIME`, which count a suspend, on
macOS from `CLOCK_MONOTONIC`, which `clock_gettime(3)` says goes on while
the system sleeps, and on Windows from `GetTickCount64`, the time since the
system started. A wall clock that moved on in a sleep is then not taken
for a jump. In a browser it is `performance.now()`, which may stand still
in a suspend: a page that slept holds its periods until a confirm.

Records are signed with `periods.signer`, by default the storage signer. A
key store signer without a `version` reads the newest version of its key
before each record it signs. The node keeps its own key history,
`storage.periods.keyHistory()`: `{ node, versions }`, each version with its
number, public key and `first`, the first record it signs, which it signs
up to the `first` of the next version. The first record signed after
`keys.rotate(id)` adds the new version with that record's seq. Each
version carries a `proof` by its own key and, while the key store still
holds the version before, an `endorsement` by it, both over the link of the
two versions with their keys and `first`; `admin` is the administrator's
signature of the same link. A version number counts the node's keys, not
the key store's, and the creation time of a key is not in it. Nothing
private or sealed is in it.

`verifyNodeKeys(history, { admin })` checks it in Node.js and browsers
from the keys of the present administrators: a key, a list of keys, or a
function, also async, that returns them when they are needed. A key is a
`CryptoKey` of ECDSA P-256 or Ed25519, the SPKI of a P-256 key in
base64url, or `{ ed25519 }` with the 32 raw bytes of an Ed25519 key in
base64url; the kind is named, never told by the length. A signature counts
when one present key made it. An empty list means no administrator.
Any invalid key, even one among other valid keys, throws a TypeError
naming `admin`. The node checks fixed keys at open and checks each list
returned by an administrator lookup. The same rule applies to
`verifyNodeKeys` and both comparisons. A version counts when a present
administrator signed its link and it proves its key, with an endorsement
of the version before or none. So a stolen key
cannot make the next version itself, and a node that lost its key store is
founded again by the administrator alone. `verifyNodeKeys(history, {
trusted })` checks from a version a client kept instead, through
endorsements in both directions, as for a node without an administrator.
Its `publicKey` finds the key of a record's `signerVersion` for
`verifyPeriodRecord`, `verifyEntryProof` and `comparePeriodRecords`: a
version it does not know makes a record `unverifiable` with `Unknown key
version`, and a record outside the version's seqs with `Key version does not
sign this record`, whatever the clock said at the rotation. The node is
opened with `periods: { node, admin }`; the administrator signs a version
with `endorseNodeKey(history, version, privateKey)` on the device that
holds the private key, ECDSA P-256 or Ed25519 by the kind of that key, and
the node keeps the signature with `storage.periods.endorse(version,
signature)`, in place of the one it kept before. Records of a version wait
for its signature on readers that check from `admin`. Administrators come
and go with their devices: the node never falls back to a signature that
no present key made, so a reader then sees the version as not endorsed
until a present administrator signs it again. `publicKey` gives null for
the records of such a version, and for every record when the history
itself fails, as with another key or none under the trusted version, and
for a record of another node. A
newer record of a path never names an older key version, so a thief with
the key of a replaced version cannot sign on above a record of the next
one, whatever history a reader is shown. Inside its own range a replaced
version still signs, so it signs no newest record of a path: the
`publicKey(record, isNewest)` of `verifyNodeKeys` gives false for such a
record with `isNewest` true, and its records count only on a path up to a
record of the next version. A reader keeps the highest version it has
seen and passes it as `seen`, so a history cut below it fails (`The
history ends below version N`).

The administrator signs the bytes of `gs:node-key:admin:1` or
`gs:node-restart:1`, a newline and the canonical JSON of the value. The
same key may sign for an application that starts its signed bytes with a
domain of its own: the bytes of one never equal those of the other.

When a device shows the node a record its own key signed, the node
checks whether it holds the same record at that sequence number. A newer
record or a different one at that position can mean the disk went back
or the key signs elsewhere. `storage.periods.notice(record)` then returns
true and emits `rollback` once with the record. The node still accepts
entries but stops closing periods, even across process restarts. A record
that ends more than an hour after the node's clock is refused, as readers
refuse it, so it cannot hold the node past any restart.

`storage.periods.openings()` lists up to 16 openings, oldest first, with
the head at each opening. It keeps the newest opening and gives priority
to both sides of a drop in the head sequence. When those fill the list,
the oldest goes first. This helps the administrator find the record a
restored disk went back to after the node has run on.

The administrator calls `signRestart({ node, seq, hash, reason, at },
privateKey)` with a record the node holds, or seq 0 and the genesis
hash. The time `at` defaults to the administrator's device time.
`storage.periods.restart(restart)` saves the signed restart and lets
the node close periods again. If a crash interrupts these steps, retrying
the restart or reopening storage completes them. Repeating a restart
cannot clear a later halt. After a restart, `notice` ignores records
above its sequence that ended by `at`.

A new restart must come after the last restart and no earlier than the
end of the newest record or of the record that stopped the node. A time
outside those bounds, or more than a minute ahead of both the node's clock
and the earliest time they allow, gives `ECLOCK`: the earliest time is
always taken, so the administrator can restart a node whatever record
stopped it. A record the node does not hold gives `ECONFLICT`.
A present administrator can sign a listed restart again to replace its
signature. `storage.periods.restarts()` lists the restarts oldest first.

An entry a device signs can name `{ seq, hash }` of the newest record it
checked. A reader asks the node for `path(lower, upper)` between that
record and its own. `compareRecordReference(kept, reference, path,
{ publicKey })` answers `same`, `extends` with a newer record to keep,
`behind` for an older record, `conflict` when the records disagree at
either end, or `unverifiable` when the check fails. The path holds both
records and may start at a newer one, as a reference by a replaced key
version needs. A path that leaves the kept record counts only with its
newest record signed by the current version or `trusted`, so records
nobody signed show no conflict. A reference names a record its
author checked: `conflict` against the node's signed path tells that the
node and that author disagree, and the author's device holds the record.

Both comparisons take `restarts` and `admin` as options. On
`conflict` or `rollback`, the `restart` field gives the newest restart by
`at` that a present administrator signed for this node at or below the
returned record's `seq`. Readers ignore restarts more than an hour ahead
of their clock (`now`). The field is null in all other cases. **A restart
is a hint for the person deciding between histories.** It never changes
the comparison or authorizes a reader to accept a different history.

Keep the conflicting records as evidence. An application can keep a
write in its outbox until a checked record covers it, as `prove` and
`verifyEntryProof` show. A reader checks every reference of a ledger
entry before accepting the entry, and others in a daily check.

One root is opened by one process. There is no lock file, which a crash
would leave behind, above all in a container. Each opening writes a random
id into `state.json`, and every save of the state reads it first: once
another opening saved there, this one stops closing periods, `advance`
fails with `EBUSY`, the `superseded` event gives the other opening's id,
and its close saves nothing, so the newer opening's state is never
overwritten by an older one. A save of the other opening that falls
between this one's read and write is not caught; the check of the periods
then names the records above the newest one of the state.

A key store signer that is locked holds the close back while appends go on,
and the close runs right after the unlock with the same records. Only a
close stopped halfway, by a lock in that moment or a crash, makes
`log.prove` answer `EBUSY` until it is done.

The files live under `periods/`: `state.json` with the time saved, the size
of the tree, the `seq`, start and hash of the newest record, the period of
an unfinished close and the id of the opening that saved it, up to 16
openings in `openings.json`, records `records/<folder>/<block>.json`, markers
`changed/<period>-<list>.json`, erase marks
`marks/<step>-<list>-<seq>.json`, pins `pinned/<period>-<list>.json` and
the paths they keep `pins/<seq>/<list>.json`, the key history in
`keys.json`, the record that stopped closes and the number of restarts
at that point in `halt.json`, the restarts in `restarts.json`, the tree
in `tree/<height>/` with the leaf of each list in `tree/lists/`, and a
check in steps in `check.json` with its scratch tree in `check/`.

Each record file holds an array of up to 16 signed records. Block zero
holds records 1 through 16, block one holds 17 through 32, and each
folder holds up to 4,096 blocks, numbered from zero across folders.
A close checks the records it will write again against their signatures
and the previous head, then writes the growing block once. Full blocks
never change. A path reads each block once. In a verification problem
about a period record, `seq` names the record.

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
A draft with a manifest counts bytes its receipt leaves out only when they
make a manifest chunk hash, and a hole of a sparse body never does. Writes
keep the receipt, so only a crash leaves such bytes: a draft is checked for
them after the storage opens, at most 64 MiB in one `open`, and the next
`open` goes on where the last stopped until the body's end. `recovery`
counts the chunks one `open` checked.

An encrypted namespace seals bytes and chunks, not names: a sealed binary
and its manifest are named by the SHA-256 of the plaintext, and the
manifest keeps its chunk digests readable. Whoever has the files can tell
whether they hold a binary he knows. Leave out of encrypted namespaces the
binaries whose bare existence must stay hidden. It is written in sectors of
64 KiB: a draft bound to a manifest with several chunks below that size is
refused with `ELIMIT`, and local callers should write whole sectors.

Call `await storage.binary.estimate()` to query the browser origin's storage
estimate or the Node filesystem's capacity. It returns
`{ usage, quota, available }` in bytes, or `null` when the filesystem has no
native estimate. Allocation failures surface through the native storage error.

Call `await storage.usage()` for the consumption of this storage by area:
`records`, `revisions`, `binaries` (bodies and their sealed, manifest and pin
files), `drafts` (pending bodies and receipts), `entries` (entry lists, the
audit and change lists among them), `periods`, `indexes`, `keys`,
`journals`, `metadata` (state and synchronization files), `temporary`
(unpublished writes and revision import staging) and `unrecognized`,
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

Use a collection's encryption, signing and authority options to establish its
publication policy. The KeyStore manages named key versions. What a node holds
is proven by its period hashes and change lists above. `validate({ signal })`
reads every stored revision node of every versioned record, heads and history
alike, and checks the signatures of every record that has or needs one: a node
that does not match its hash, a missing head, a record without an accepted
signature, or a versioned or signed record of a collection that the schema lacks
makes the result `valid: false`. It stops at the first one, and `reason` names
the record. The body of a mutable or immutable record is not checked here but by
each read of it: an encrypted one is not opened, and one without a signature is
not read at all. Encrypted nodes are read with their key, so on a locked store
this waits for unlock, cancelled by `signal`.

After a successful scan, `validate()` also removes files named
`.partial-<uuid>` left by interrupted writes in the storage directories.
This applies to the built-in Node.js and OPFS adapters, which track writes in
progress. It leaves ongoing writes and staged imports alone.

`storage.audit(data, { scope, operation })` keeps an application event as
an entry of the system list `audit` in `scope` (default `default`) and
returns it; a retry with the same `operation` returns the stored entry.
`storage.auditLog(scope)` reads, finds, proves and verifies them as any
list; only `audit` writes it. With period hashes a record covers each event
as any entry. Audit events are never erased, so they must hold no personal
data: keep ids and digests there, and the text in a list that can be
erased.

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

Every invocation is an entry of the system list `invocations` of its
contract, `storage.invocations(contract)`. A committed call writes its entry
`{ ..., status: 'ok', result, revision }` after the write of the target
commits, from the evidence the write's intent holds. A cut before the
commit undoes the target and writes no entry; a cut after it leaves the
intent, and recovery appends the entry from it, as it does the write's
change entry. So a target never stands without its entry, and an entry
never names a write that did not commit. This holds for the public API:
code that loads the library's internal files is trusted like a contract.
A conflict or a failure of the procedure is an entry with
`status: 'conflict'` or `'failed'` and no result. `execute` returns `{ result,
revision, entry, evidence, blinding }`, where `entry` is `{ seq, hash }`. Once
a record covers the entry, the `contractEvidence` route answers `{ entry,
proof, blinding }`, to a caller who may read every record the call read
(`EACCESS` otherwise), and before that `{ pending: true }`.
`SmartContract.verifyEvidence(packet, reference, trust, output)` checks the
proof against the node's period records, then that the entry is the call of
`reference` with the digest of `output`.

The digest in an entry mixes the output with `blinding`, 16 random bytes in hex,
so a reader of the list cannot test guesses of a short output such as yes or no
when the target is encrypted: its `revision` in the entry is keyed as well. For
a target without encryption the output is not protected. The `revision` ties the
call to the state it wrote and anyone can compute it from the record, so it
confirms a guess of the output. Encrypt the entity whose results are secret.
`execute` and `invokeContract` give the value to the caller. The entry keeps it
only for a target of an encrypted entity, sealed with the data key, and the
evidence route opens it for whoever may read the target. For any other target
the entry has `blinding: null`: the caller keeps the value and passes it on to a
verifier in `reference.blinding`. Without a value `verifyEvidence` confirms the
call and answers false for any `output`.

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

`keys.publicHistory(id)` gives the public versions of a `sign` key with
their endorsements and proofs. `verifyKeyHistory(history, trusted)` checks
them from a version a reader kept, `{ version, publicKey }`, forward and
back. Its `publicKey(record, end)` gives the key of `record.signerVersion`
for something signed by the time `end`, in milliseconds: false when the
next version was created before then, or without `end`, and null for a
version that is not endorsed. Period records take the `publicKey` of
`verifyNodeKeys` instead, which bounds each version by records.

`keys.lock()` drops keys at once and resolves after key uses in flight
settle, including binary seals of encrypted namespaces. A seal's
`authorize` callback must therefore not await `keys.lock()`: the lock would
wait for the seal that waits for it. Call `lock()` there without awaiting it.

A storage opens without its private keys. It settles an interrupted change
of the unlock key first, before reading records, then reads the frontier
record as meta only and checks its period records with public keys. Pass
`validateUnlock` to check the session before every protected key use:
anything but `true` locks the store.

While the store is locked, reads, queries, record views and writes of
encrypted entities and writes signed by a key store signer wait for unlock.
They wait holding no lock, follow their `signal`, reject on close, and
start again after unlock. Reads and writes of other
entities continue. A storage service answers such calls at once with 423
and the message `Storage is locked`. A sync session keeps the cursor of the
page that met the lock and continues after unlock; transfers of an
encrypted binary namespace stop at the lock and start again after it.

`collectBinary` does not wait: while the store is locked it fails with
`ELOCKED`, so call it again after unlock. It first settles a write that
failed, for example on a full disk, so it can free space when nothing else
runs. It reads the records in batches of 32, each under a short shared lock,
so a write waits for one batch, not for the whole scan; under the lock of
its sweep it reads again only the records the journal lists as changed
meanwhile. A store whose journal was reset during the scan reads every
record under that lock. The contents of entry lists, own and copied, keep
the binaries they name as records do, until the entry is erased or dropped.
The scan reads every list the same way, in batches of 32 blocks, and marks
entries added meanwhile as they are written. `storage.audit` events are
never erased, so name a binary there by its digest, not its reference.

A transfer that stops before its seal leaves its draft, the receipt, the
manifest and the bytes received, so that it can resume. Collection keeps
every draft unless it gets `draftsBefore`, a time in ms since the epoch:
then it also removes each draft last written before that time that no
handle, draft or preview, holds open, and lists the removed ids in
`drafts`. Every write of a draft already rewrites its receipt, which keeps
the time of that write on every file system and across restarts; a
receipt saved before the time was kept counts as written long ago. The
time is read again under the draft's locks, which the collection only
tries and never waits for: a transfer that resumes meanwhile keeps its
draft, and one that resumes later finds none and starts again from the
first byte. The receipt goes first, so a crash during the removal leaves
at most bytes or a manifest that the next collection reclaims. A body
that a seal published before its receipt was retired stays published.
`collectBinary(namespace, { references: [], draftsBefore })` removes only
drafts, without reading the records.

`mutate` runs its commands in order, not as a transaction. When a command
fails, the error carries `completed`, the `{ id, revision }` of each command
committed before it.
Without a `validate` callback a batch that meets the lock starts again after
unlock only when nothing committed yet; otherwise it fails with `ELOCKED`
and its `completed` list.

A lock drops private indexes, which are built again on their next use. A
record view of an encrypted entity drops its data and unsaved changes, emits
`locked` once with `{ id }` and is disposed: its fields, `data()`, `save()`
and `refresh()` then throw `ELOCKED`, and the application reads a new view
after unlock. A view of an encrypted entity disposed by the application
drops its data at once, and the same calls throw `ECLOSED`. A change of an
encrypted entity that completes after the lock reaches listeners as meta
only, with `delta` set to `null`. Closing the storage, or the end of its owner, drops
its keys. Plaintext and keys that the application copied out stay readable:
a lock cannot revoke them.

A `signer` may be `{ keyId }` without a private key: it names a `sign` key
of the storage key store and loads it for each signature. Its version is
resolved once per storage. Such a storage opens before the key exists, and
its signed writes fail with `EKEY` until the key is created. A signer that
holds its own private key names version 1 unless it passes `version`: a raw
copy of a key store key at version 2 or later must pass that version, or
what it signs does not verify. After `keys.rotate` the older version keeps
signing until the storage is reopened. Period records name the version of
the node key under their signature, and the node key history above lets a
verifier follow a rotation. Record proofs name their version and verify
across rotation, and accept only authority keys of the `sign` purpose.
Without `resolveSigner` they verify with that version from the key store,
so only a version the store endorses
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
`storage.sync.attach` with a token, local policy and peer identity. `detach`
retires the current session. Explicit peer exchanges use the same grant and
record formats. Local-only records remain on their installation. The remote
journal position is saved with the local outbound cursor in `sync/<key>.json`,
one file for each uplink, before anything is written that says what the uplink
holds: the acknowledged position, or the end of a refusal. Its optional field
`offered` lists up to 1,024 records, each with up to 16 heads that the uplink
has had: `[[id, [hash, ...]], ...]`. They are the heads it gave of records whose
state it has not acknowledged yet, and those of records with competing heads. A
complete push takes the other records out of the list, but for those that the
uplink refused. A pull-only session keeps this bounded list to recognize
versions the uplink has already supplied. Before asking for another page,
a pull saves the cursor and the entire list together and flushes any
acknowledgement that took the place of a list entry. This rewrites even
an unchanged list with each advancing cursor. In the four-record test in
`test/past-versions.js`, one record per page, the four scan cursors and
the final journal position cost five writes with lists, about 3.4 KB in
all. The next idle cycle writes nothing. When only the last sync time
changes, the session saves it once a minute, at most `absence` apart, and
at detach. A crash can leave that time up to a minute behind.
A reset, a recovery and another node in the place of the uplink
clear it. A list of another shape counts as none. An authenticated restore that
moves backward reconciles the eligible inventory in both directions. A changed
identity suspends synchronization for manual recovery.

For a Metacom host, use a build with the route removal and cancellation
support in [Metacom #573](https://github.com/metarhia/metacom/pull/573).
The [WebSocket integration check](bench/README.md#metacom-websocket) exercises
the host, client, binary transfer and service shutdown together.

`registerStorage(host, storage, { permissions, methods })` exposes only the
routes that `methods` lists, each with the access value that the host receives
as `options.access`. The routes are `release`, `manifest`, `prepare`,
`readRanges`, `writeRanges` and `finish` for binaries; `boundary`, `confirmed`,
`exportPage`, `revisionNodes`, `importPage` and `editing` for records; and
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
published history. A receiver with `retention: 'full'` and a cut in that
history makes an exception when offered the same heads. It asks for one
paged walk from those heads to recover missing ancestors. This transfers
the shared part again, even from another compacted copy. The receiver
stages only the missing part. A walk that adds nothing leaves the record
and its journal position alone. Once the cuts are filled the same offer
needs no bodies. A direct `importPage` needs a `revisionNodes` callback
to fill cuts.
A keyframe whose sender compacted its parent away keeps
that cut only on a receiver without the parent in its own history: what a
replica stores leaves by its own retention alone. When the parent arrives
later, it is stored below the keyframe with what came with it and the cut ends,
also when no head changes: the record is then committed again with the same
heads and revision. A `compact` or `bounded` replica does not take what its
retention would cut again at once. A record whose heads would all stay on an
earlier schema version refuses the import with `ESCHEMA`; after `upgrade`, a
later session asks for it again. The depth of a keyframe without its parent is
a claim of its sender. When a replica holds both and the depths do not follow
one another, the keyframe is not linked to that parent on any replica: it
stands for a history of its own, and the two stay competing heads.

A keyframe can also name a revision that this replica would make only later:
another device made the same change and went on, or a writer foresaw it. That
write or merge is refused with `ECONFLICT` ('A received revision follows this
change'), whatever depth the keyframe claims, since its author has not seen what
already follows it. Nothing is written or signed. The record then has competing
heads: read them, and write the change with all of them as `parents` (16 in one
write, more in steps), or save it in an edit session opened now. The refused
call gives the same answer each time; a refused `merge()` is replaced by such a
write.

A replica that takes a compacted record can hold an older head it cannot place
below the new one: a tablet that was off for longer than `absence`, say, while
the others changed the record more often than `bounded` or `compact` keeps. In a
session with its uplink the replica drops such a head for the ones the uplink
offers, when two things show that the uplink has it below: it has acknowledged
this very state of the record, or gave this head itself, and what it offers was
cut above the head. A conflict that it has seen resolved goes in the same way.
An unsent edit stays, and the version that the uplink gave beside it still goes,
also when the edit follows one head of a conflict that both sides had, and when
the connection broke or the process stopped between the pull and the push. When
one head that the uplink has had must stay, as the cases below say, the others
that it has had stay with it. The dropped versions leave the disk with the next
retention of the record; `full` keeps them, though nothing leads to them. An
edit session opened on one keeps it, and its save conflicts with the new
version.

Both stay heads in the other cases:

- the head is a change that the uplink has not acknowledged, was refused, or was
  never offered, as in a session that only pulls, or one whose access may not
  read the record. This is a real edit made apart. A session remembers only the
  newest change that it passed over unread, and what the uplink acknowledged
  before that shows nothing;
- the uplink took the edit, but the connection broke before its answer came. The
  replica cannot tell this from an edit that never arrived. When the uplink then
  cuts its history above the edit before the next push, the old version returns
  as a conflict, on some replicas only, and one resolution may not end it on the
  others;
- the uplink gave the head, but the replica does not remember it: after 1,024
  newer records in the list, for a record with more than 16 such heads, or
  when a process stops before saving the page it is applying. The next pull
  resumes from the saved cursor and may receive that page again;
- the uplink offers a history that is whole, or cut only below the older head.
  It lost the edit, as a node restored from a backup does, or one that evicted
  the record, and gets it back;
- another node has taken the place of the one that acknowledged;
- the older head is signed: only a signature that follows it can replace it,
  and what the uplink says is none;
- the other side is no uplink: a peer of `sync.exchange()`, or pages that two
  storages exchange directly.

One loss stays unseen. A node that went back to a backup and has since passed
the position that the device knows, or one that evicted the record, answers as
one that has the edit below when its history is cut above the lost edit. The
device drops it then, also from beside an unsent edit of the record, whether the
node had acknowledged the lost edit or given it. After a pull that broke off,
the position it knows is the one at the start of that session's cycle, so a
version that the node made during the pull is covered from there only. Open a
restored copy with `{ restored: true }`: its new replica id tells the devices
that it is not the node that acknowledged, and they keep and send what it lacks.
Evict a record on a node only when its uplink holds it.

All of this trusts the uplink about its own past. A node that names a version as
given and then sends a history cut above it makes a device give that version up,
if it is not signed. It gains nothing by it: a version sent as the child of the
other has the same effect.

The conflict then reaches the uplink and every replica without the whole
history. The import does not ask a peer for the history between the two, as one
small change could then cost the whole history each time. For such heads
`merge()` answers `missing`, however often it is asked: a person decides with
`resolve`, or a write with all heads as `parents` joins them on every replica.

Received bodies are staged in `staging/` for the import alone: no other reader,
export or retention plan sees them. Only the storage quota bounds a history that
is pulled, and `stagedBytes` below one that is pushed, while each batch (64
nodes, 1 MiB) and the set of requested parents stay bounded. Every rebuilt state
is validated outside the storage's exclusive lock. One commit then moves the
validated bodies into `revisions/`, 256 per file system call, and the
collection's retention runs afterwards in a write of its own; a crash before it
leaves the full history to the next write of the record or the next `retain()`.
A write of the same record during the transfer does not restart it: within one
`importPage` call, or one pushed import, the import goes on where it was, or
asks again from the top after a compaction or a new cut, and validates from
scratch. After 8 such changes the record fails with `ECONFLICT`, and its page
with it. The staging goes when the call ends, whatever the outcome, and the next
open removes staging that a crash left. A failed transfer, a quota error while
staging included, thus leaves nothing behind and starts over in a later call. An
offer whose record changed after its export is stale: `revisionNodes` answers
`ECONFLICT` 'Revision offer is stale', not `EACCESS`, and an uplink pushing it
leaves the record to its next cycle, which runs in the same `sync()`. A cycle
that fails while further changes wait is reported as an `'error'` event and the
next cycle runs, up to 8 failures in a row: `sync()` resolves once a cycle
succeeds and rejects after the eighth failure. When the uplink answers a call
with a conflict, the cycle runs again without a change too, after 0.1 seconds
and then after twice as long each time. After the eighth failure a `live`
session emits `'error'` and tries again in a minute, also when that was its
first run: `attach` does not reject then.

A conflict over one pushed history, such as one that finds no room beside other
imports, holds up nothing else: the other records go on, and the history goes
once more after them. When that fails too, it is in `sync.refused()` with the
code `ECONFLICT`, and the uplink does not count as having it. The session sends
it again after a minute, then after twice as long each time, up to an hour; a
session that is not `live` does so in the first `sync()` after that time. A
change of the record, `sync.retry()` or a new session sends it at once, and the
times start anew. A push that fails for another reason and starts again passes
over a history that waits. A dismissed one waits for a change of the record.

Limits that remain: a storage service holds at most `maxImports` (64 by default)
pending pushed imports, one per grant and `clientImports` (2 by default) per
client, each until it publishes, fails, is replaced by a new offer of its grant,
waits longer than `importIdle` milliseconds (300,000 by default) until its next
page has arrived whole, or the grant ends. The timeout of the pusher's calls
bounds a page as well, so clients on slow links need a longer one there too. An
offer over a limit takes the place of the import that waited longest, whose
pusher starts that record again in its next cycle. The bodies that all open
imports of one client have staged take at most `stagedBytes` (256 MiB by
default) of the disk. Each body is a file of its own and counts as whole blocks
of 4 KiB, however short it is. So the default admits a history of up to 65,536
revisions when each takes up to 4 KiB, and 256 MiB of longer ones; the same
number bounds the hashes an import holds in memory. A history above it is
refused with `ELIMIT`, its staging is removed at once, and the pusher lists the
record as refused. One that would fit alone and only finds the room taken by
other imports is answered with a conflict and sent again as above; the sessions
of one connection push their histories one after another, so they do not meet
there. The pusher of a refused history does not upload the same history again in
later sessions: the record goes again once it has changed there, after
`sync.retry()`, or when the uplink was reset. After raising the limit of a node,
call `sync.retry()` on its clients. A client is one connection, so a user with
many connections has that much on each, and a service can hold up to
`maxImports` times `stagedBytes` of unfinished histories. A pull has no such
limit: the client trusts its uplink. A network session performs this exchange
automatically. When copying a page directly between stores, use the exporting
grant for the revision resolver.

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
grants, key management, period proofs and binary streams.

A peer that serves only byte ranges can register the unit with
`registerStorage(host, storage, { permissions, unit, binaryOnly: true, methods })`,
where `methods` lists only binary routes, for example `manifest`, `readRanges`
and `release`.
One grant holds at most `maxTransfers` binary handles at once (16 by default)
across `prepare`, `readRanges`, `writeRanges` and `finish`, and a range
transfer ends when it waits for its peer for `transferIdle` milliseconds
(30,000 by default) and receives less than 64 KiB in them. Both are options of
`registerStorage`, and both answer status 413. Transfers of all services leave
`binary.reservedHandles` of the 256 handles of a storage (32 by default) to its
local callers.
The application grants access to each permitted binary reference and manages
its connection lifetime. Await `close({ grace })` to drain inbound work.
The worker uses the same manifest and range methods as the selected uplink.
Each transfer carries its authorized byte ranges on one Metacom stream.
An upload can send disjoint ranges that cross hash-chunk boundaries. The
receiver tracks incomplete fragments separately until it verifies a whole chunk.
One transfer has at most 64 parts more than the manifest has chunks
(`EPROTOCOL`), and a draft keeps at most 256 disjoint fragments and, with
chunks below 64 KiB, 1,024 disjoint ranges (`ELIMIT`). Ordinary downloads retain confirmed ranges for
resumption. Use `retainPartial: false` when a transient peer transfer must
discard its incomplete local draft on failure.

Uploads of one binary with one manifest share a draft whatever grant sends
them, so a transfer resumes under a new grant. `writeRanges` and `finish` name
the manifest by the digest in `prepared`. Another manifest of the same binary
has a draft of its own, so a wrong one does not stop the right one, and a
draft whose chunks match a manifest with the wrong digest is removed by its
seal. Also `prepare` answers no missing
ranges and `finish` publishes at once when the binary is already present.
So whoever knows a digest can publish it under a write grant without its
bytes. `permissions.grant(rules, { requireUpload: true })` closes that:
`prepare` opens a draft of this grant alone and answers the ranges it
misses, `writeRanges` writes into it and `finish` seals only it, checking
the received bytes against the reference. When the binary is present by
then, the seal keeps the published body and removes the draft with its
bytes (`draft.seal({ reuse: true })`), so the disk holds one copy, and
`verifyBinary` and `publishedBinary` run as for a new body. Nothing in the
answers shows whether the binary was there: `finish` without such a draft
fails with `ENOTFOUND`, and with a draft missing bytes with `ECONFLICT`, in
both cases. The drafts live with the grant: a new grant uploads again, and
`collectBinary(namespace, { draftsBefore })` removes those left behind.

`permissions.grant(rules, { cipher })` with the same key as `key` in
`sync.attach` seals an exchange end to end over a peer that forwards it:
records, revisions, edit registrations, contract calls and the bytes of
binaries. The forwarding peer still sees the token, the arguments of pulls
and binary calls, and manifests. A sealed reply belongs to one request, and a
sealed request is served once: a repeated one is refused with `EPROTOCOL`, as
is one without a `nonce`. A request may arrive after up to 1,024 later ones;
one that is overtaken by more may be refused the same way.

### Synchronization policies

A collection's `sync` option names what leaves the installation. Grants
decide who may exchange it: each rule names its `read`, `write` and `delete`
rights, and a network operation needs only its own right. A rule with any
other key, such as a `sync` right, or with a key whose value is `undefined`
is refused with `TypeError`.

Record ids are one namespace for the whole storage: `scope` and `entity` in a
rule do not divide it. A grant with `write` on one scope can create a record
under any id that is still free, also one that another scope would derive
later, and the id then belongs to the first scope for good. Where ids can be
derived or guessed, name them in the rule by `prefix` or `ids`, or bind the
id to the scope in the grant's `validate`.

`permissions.grant(rules, { client })` revokes the grant when the client
closes. A client that has closed before the call, as its `closed` property
says, is refused with `EACCESS`, also when it uses a grant without a client
for the first time. Metacom's clients have the property. For another client
object without it a grant after an `await` can outlive the connection: pass a
`signal` that aborts with the connection as well.

| Policy     | Default for        | Mutable and immutable records                | Versioned records                |
| ---------- | ------------------ | -------------------------------------------- | -------------------------------- |
| `local`    | none               | never synchronized                           | never synchronized               |
| `snapshot` | mutable, immutable | delta-state exchange, full states to recover | head versions with causal clocks |
| `history`  | versioned          | not allowed (`ESCHEMA`)                      | the retained revision graph      |

An application may pass an access object of its own instead of one made by
`Permissions`. It says with booleans whether its `canRead` filters by more
than rules (`hasReadFilter`) and whether its `validate` can refuse
(`hasValidator`). Without either field the first operation that gets the
object throws a `TypeError` that names it, before anything is read. An entry
list has no record to filter or validate, so it refuses an object where
either is true, as it refuses a grant with `filter` or `validate`.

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
concurrent versions as competing heads; `get` then answers `ECONFLICT`.

The heads of a record have to fit in one page together: 1 MiB as UTF-16, about
524,000 characters. A version of more never leaves its replica, and of a record
above about 262,000 characters a node cannot hold two versions, however small
the edits. It keeps the one that came first and refuses the other with
`ELIMIT`. When the heads together exceed the page budget, a push lists the
refusal locally without sending the oversized message.
The replica whose edit was refused takes the version of its uplink
beside its own all the same: its person sees the conflict, and the resolution,
one version again, goes to the node and to everyone. Until then the others see
the first version alone, and the refused one is in `sync.refused()` there. A
pull from the uplink can leave on a record the versions this replica made and
one page of versions of others; one beyond that is refused. Versions of this
replica that come back from the uplink after an eviction count with the others,
and so does everything a peer of `sync.exchange()` sends. Keep long documents
and images in binaries.

Two competing heads reconcile automatically only when their states are equal,
or when this replica holds every common version both clocks witnessed and
those agree, and the three-way merge has no field conflict (the collection's
`conflicts` policy, below, can keep them instead). Nothing is decided by
time or replica. Otherwise resolve them with `resolve`, a write that names
the heads as `parents`, or `merge`, whose `reason` says what was missing.
A deletion is a version without a state: versions it has seen cannot bring
the record back, while a concurrent edit stays as a second head.

Records of an encrypted entity synchronize only between replicas that hold
its data key: an export reads them in a key session, and a page waits for
the unlock. So concurrent versions are merged by a replica that reads
them. A node without the key has no versions to compare: it could keep only
one sealed state of a record two devices changed apart, so the other
change would be lost without a word, and a sealed state it stored before
could be served again as the newest. Do not give a node an encrypted
collection whose records several devices change without its key; an entry
list, which never merges, can be stored by such a node.

The revisions of an encrypted entity are HMACs under a key derived from the
first version of its data key. So a reader of the files cannot check a guess
of a record against its revision, and every replica with the key names the
same content alike, also after a rotation. A record whose revision was made
with another key, or by a replica that keeps the entity unencrypted, is
refused with `EPROTOCOL`. Give a replica the key before its first record,
every version from the first in order: `keys.export(id, 'raw', { private:
true, version })` on one side, `importKey(bytes, 'data', 'secret', {
extractable: true })` and `keys.import(id, 'data', { secretKey })` on the
other.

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
issued is `EPROTOCOL`. A copy restored from a backup has not seen what the
original issued after the backup: open it once with `{ restored: true }`,
which gives it a new replica id. Its edits then never reuse a stamp, a
version dot or a counter, its persisted indexes are rebuilt, and its peers
reconcile with a new replica.
The clock of a received version is a claim: nothing signs it, and versions it
has seen are dropped, so its writers have to be trusted with it. A grant whose
`replica` is the id of the client's storage (`storage.replica`, a UUID) is held
to its own edits: its versions may name edits of other replicas only when the
receiver's heads have seen them, and are `EPROTOCOL` otherwise, whatever else
the message carries. The price is that such a client cannot bring what another
replica wrote, or its own edits on top of it, before that replica did; the
session lists them as refused and offers them again. After the receiver lost
records (an older backup, an eviction) they have to come back under a grant
with `trustClocks: true`. Under any other label, or none, a grant brings no
versions of these collections: each is refused with `EACCESS` ('Versions need
a grant with a storage id'), and the session lists it as refused. Records of
other kinds, and the revision graphs of `history` collections, need no id.

`permissions.grant(rules, { trustClocks: true })` takes versions without this
check, for a peer that brings the edits of others or restores lost ones. It
gives up what the check is for: such a peer can claim to have seen any edit of
a colleague, and its version then replaces that edit without a conflict and
without a trace. Give it to a node you trust as your own, never to a user. An
access object of the application's own needs `trustClocks: true` or a storage
id as `replica` too. The clocks a client pulls are not checked: it trusts its
uplink, and `Permissions.local(rules)` without a `replica` trusts them unless
told `trustClocks: false`. No version is signed by the replica that made it.

So a device trusts its own node, for `snapshot` and for `history` alike. A
compromised node can say that a version has seen an edit of the device, also one
of a `snapshot` collection that the device has not sent yet, since those are
numbered in a row. The device then replaces that edit without a conflict, and
the application gets an ordinary `change` from outside. The replaced version
stays in the local history under `retention: 'full'`. An honest node cannot do
this by mistake, and neither can another client through an honest node. A node
can also withhold edits or offer old ones, which no check on a device finds. For
an application whose node is not trusted, sign the records (`sign: 'required'`
or an `authority`): a node cannot make a signed version, nor put an unsigned one
in its place.

A received version that reuses the edit of a different version is
`EPROTOCOL` too. Each version is always checked against the current heads
and the other versions of its message; older stored versions are checked
only as far as the bounded search of one message reaches.

With an `authority`, only that key writes, and its signed heads replace the
receiver's when their clocks have seen every local head; a concurrent or
stale authority state is `EACCESS` and changes nothing. In other signed records
concurrent versions compete (see
[Conflicts and signatures](#conflicts-and-signatures)).

Each signature of an authority has a higher `serial` than the one before. Who
holds its key can name the highest there is, 9007199254740991: every replica
takes that state as the last, and each later write is refused with `ELIMIT`
where it is made. The key can also delete or change any record of the
collection, so guard it as the collection itself.

A `resolveSigner` callback answers with the public key of a signer it accepts,
or with null for one it does not know. It receives the record metadata and must
not derive a public key from it: that would let a message claim the authority. A
signed write asks it for its own signature too and is `EACCESS` when that one is
not accepted. An open does not ask it, so a storage opens whatever happened to a
key: each read of a record checks its signatures, and `validate()` those of the
whole storage. A version that only a refused key has signed cannot be read
(`EACCESS`), and a query or an export that meets it fails. Nor does it take a
successor: a pull refuses the next version with `EACCESS` and lists it, also one
signed by an accepted key. The way out is `storage.evict` with a
`remoteAvailable`, which does not check the signature: the next session, or
`sync.retry()`, then takes a version that was refused as a new device does.
`sync.confirmed` answers false while the uplink has a newer version than this
one, so here the application decides by itself. When a member leaves, better go
on accepting his key for what he signed before, and take away his right to write
instead.

Content grants, with field rules or a read filter, never receive versioned
records; an export page skips them and sends the rest.

A deleted record has no data. A grant whose read rule has field conditions
never exports a deletion, and a read filter sees one with `data` null: a
peer that reads by content keeps its copy unless the filter lets the
deletion through. A received deletion of a record the receiver holds is
judged by the `delete` rule against the data it replaces; one of a record
the receiver no longer holds needs only a `delete` rule that could match.

An export page sends each record once: the join of its deltas in that page,
or its full state when an entry carries none. A session keeps its pull
cursor per peer, `selection` and `policyId`. Change `policyId` whenever the
grant's read rules change: a delta already sent under the old rules is not
sent again.

An export page reads at most 256 record headers past its cursor. An id of
`selection.ids` counts whether or not it has a record, so a page does not
tell. A header that no read rule of the grant could match is skipped before its record is
read, so a page never decrypts a record outside the grant. A page can thus
come back empty with `more: true`: ask again with its cursor. Under a read
filter, a write during the page makes the exporter read the page again, up
to 8 times before `ECONFLICT` 'Permissions require a fresh export'.

The path of a record through synchronization:

| Step      | Where                                  | Decides                                  |
| --------- | -------------------------------------- | ---------------------------------------- |
| grant     | `Permissions#grant(rules, options)`    | rights by entity, scope, ids and fields  |
| access    | `Permissions#use(token, context)`      | the grant's checks for one connection    |
| selection | `attach` or `exportPage` option        | the entities, scopes and ids to exchange |
| cursor    | `exportPage` result, kept per session  | where the next page starts               |
| export    | `exportPage` on the sending side       | the records the access may read          |
| import    | `importPage` on the receiving side     | the records the access may write         |
| refused   | `sync.refused()` on the receiving side | the records a pull did not apply         |

### Refused records

A pull or a push goes on past a record refused for what it carries: a
grant that does not cover it (`EACCESS`), a malformed or forged message
(`EPROTOCOL`), the schema or a validator (`ESCHEMA`), a changed immutable
record (`EIMMUTABLE`), a unique key held by another record (`EUNIQUE`), an
entity or scope that differs from the stored record (`EENTITY`, `ESCOPE`),
a limit such as the index keys of one record (`ELIMIT`), or a time more
than one day ahead of the receiver's clock (`ECLOCK`). The receiver keeps
its state of the record, or stays without it. Any other failure, such as a
lock, a revoked grant, a closing store, a race with a local write or a
file error, still stops the page, and it is sent again later. A storage
service applies the rest of a pushed page, revision offers included, and
names each refused record in its answer by id, code and the fixed public
message of the code.

A received state of a mutable or immutable record is refused with `ELIMIT`
when it takes more than `maxStateBytes` in memory, two bytes for a character
(8 MiB by default, an option of `open`), and so is a change that would make
the stored state larger than that. The default admits everything one text
message of Metacom holds with its default limit of 4 MiB. Local writes are not
limited, so an application keeps the records it synchronizes below the limits
of its connection; large content belongs in a binary. A record that several
write fills up for all of them: one writer can bring its state close to the
limit, and then every received change that makes it larger is refused. Clearing
a large value passes, but removing many small fields is refused as well, since
a mutable state remembers each removed field. A deletion of the record always
passes and gives the room back. Two replicas that each add a large value to
one record can both stay below the limit while the joined state is above it.
Each then refuses the change of the other with `ELIMIT`, and they differ until
one of them clears its value or deletes the record.

A session lists a refused record without its content, one entry per record id,
direction and session, `{ id, entity, scope, revision, code, message, peer,
source, direction, time }`, and emits `refused` with it on the storage.
`direction` is `pull` for a record this replica refused and `push` for one the
other side refused; `peer` names the other side and `source` is the session key,
as `sync.replicas()` lists it. What one session gets through says nothing of
another: a record that a peer of `sync.exchange()` takes is still refused by the
uplink. `sync.refused({ entity, scope, source, direction, cursor, limit })`
pages through the entries. An entry goes when its record passes later: a pull
applies it, or a push of its next change is accepted. A change of a listed
record is pulled or pushed with its whole state, since the other side does not
hold the state a delta would follow. Every new session, and `sync.retry()` on
the active one, first asks the uplink again for the records it refused and
offers it again the records it refused, by id, from their current state: an
entry stays while its record is refused again, and goes when the record passes.
It also goes when the uplink no longer offers the record, or this replica no
longer has it to push; one that the grant of the session may not read stays
listed. One session reads up to 1,024 entries of each direction from one listing
of the folder and saves where it stopped; the next goes on there and starts
again after the last, so every entry is asked for again in turn. Fixing the
cause, such as a grant, the schema or a device clock, therefore needs no other
step, except for a history that the uplink refused for its size (`ELIMIT`): only
`sync.retry()` or a change of the record sends it again. `sync.dismiss(id,
direction)` drops the entries of all sessions, keeping the record as this
replica has it; that the uplink lacks this state stays known, so its next
version conflicts with it. When the uplink refuses the same version again with
the same code, it stays dismissed. A store keeps every entry until it goes.
There is no limit on their number for records this replica holds; of others a
session adds 10,000 at most and then its pull stops with `ELIMIT`, since the
uplink alone decides how many it sends. An entry keeps 1,024 characters of
`entity`, `scope` and `message` each. A record outside the selection of the
session is not listed: it stops the pull with `EPROTOCOL`. Entries of an earlier
session with another selection or `policyId`, or of a peer that does not come
back, stay until dismissed, also when the record has passed since in another
session. A damaged file of entries is not listed; it goes when the record passes
in any session, and `dismiss` replaces a damaged one of a push.

The uplink's acknowledged position passes a record it refused, so retention also
asks the list: a record with a `push` entry is not settled, and keeps its
history until the record passes, the entry is dismissed or no session has met
the refusal again for `absence` (30 days by default), as for a replica that
stays away. The entry itself stays in the list. An entry whose file is damaged
holds no history. Eviction asks the application's `remoteAvailable`;
`sync.confirmed(meta)` answers false for a revision the uplink refused, since it
does not hold it.

### Retention

A collection's `retention` option says how much editing history its
versioned records keep:

| Policy    | Default for        | Keeps                                                                              |
| --------- | ------------------ | ---------------------------------------------------------------------------------- |
| `full`    | versioned          | every revision                                                                     |
| `compact` | none               | each head and its delta chain down to the nearest snapshot                         |
| `bounded` | none               | revisions within `bounds`: `count` back from the heads that lead to them, `age` ms |
| `state`   | mutable, immutable | the heads; every revision is written as a snapshot                                 |

Mutable and immutable collections accept only `state`, since they have no
editing history. `bounded` requires `bounds: { count, age }` with at least
one positive integer; `bounds` with another policy is `ESCHEMA`. Every policy
keeps heads, deletion heads, the merge bases of competing heads and the base
of every unexpired edit session, local or registered here by another
replica, and `age` keeps a revision whose store time is unknown.

`count` is a depth, the steps back from a head, not a number of revisions. A
revision of several parents keeps them, so retention never cuts right below a
merge and a history with merges holds more than `count`:

- a merge and an ordinary edit in turn: about 31 revisions at `count: 20`;
- merges one on another, without an edit between them: two more for each,
  without end. A device that only pushes (`direction: 'push'`) does this, when
  someone else has changed the record: each of its edits is merged.

The edit after a merge is stored as a snapshot, where retention can cut.
`compact` is back to its size with the first ordinary edit, `bounded` with as
many as `count`. What bounds the rest is the quota of the disk.

| Data                                          | Kept by                                              |
| --------------------------------------------- | ---------------------------------------------------- |
| Editing history and local `snapshot` versions | the collection's `retention`                         |
| Revision graph exchanged under `history`      | what retention keeps is what is exchanged            |
| Delta exchange buffer                         | `journalEntries`, `journalAgeMs`, `journalBytes`     |
| CRDT causal metadata                          | the record state; never reclaimed                    |
| Deletion markers                              | the record state or a deletion head; never reclaimed |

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
keeps merge bases and edit session bases. With `full`, a later exchange
with a peer holding the same heads can bring back the history removed by
that explicit compaction. `retain` also drops expired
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

A session is durable at once in `edits/`. Its `base` is the record's heads (`[]`
for a new versioned record, with `entity` and `scope` given to `edit`), or null
for a mutable record. A write with `{ edit }` takes the base as its parents:
when the heads moved meanwhile it branches, and the collection's policy
reconciles the two heads in the same write, unless the write is signed (see
[Conflicts and signatures](#conflicts-and-signatures)). The base then moves to
the new head and the session renews. It moves with the commit even when its file
cannot be written (reported as `error`), and an open after a crash between the
commit and that file finds the move; a move naming nodes the record does not
hold, or malformed, is ignored and reported as `error`. Retention keeps the base
until release or expiry; a write whose base is gone rejects with `ECONFLICT`
('Edit base is no longer available') and writes nothing, so the draft stays with
the caller. An `update` changes one version: in a session opened on competing
heads, or on a record that was not there, it rejects with `ECONFLICT`, since it
would drop every field it does not name. Resolve the conflict and open a new
session, since this one stays on the versions it was opened on, or write the
whole value with `set`: after a resolution that conflicts with it. The same
holds for an `update` with several `parents`. `duration` defaults to 10 minutes
and is at most one hour (`RangeError`); `renew()` extends it. Expiry ends a
session, local or remote, whichever process opened it: the next `retain()` sweep
drops it, as does `edit()` when the storage holds 1,024 local sessions, before
it refuses with `ELIMIT`. A write through a dropped session is a `TypeError`
('Unknown edit session').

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
needs `write` on the record; registering, renewing or releasing the session
of another replica is `EACCESS`, also after it expired. Others see a digest
of the session's id, never the id. A registration is shown, in replies, in `list` and in the
`${unit}/editing` notification, only for a record that `exportPage` gives
the grant, at the record's current policy: never in a local collection or a
record made local, a versioned record only to grants that receive its
history, and only to grants that may `read` it. Field rules and read filters
are checked against its current value, and a check that fails denies. While
keys are locked, a check that needs a protected value answers 423. A replica
registers with its uplink only, one hop; a server holds at most 4
registrations per replica and record, 64 per replica and 4,096 in all.

A versioned record view edits through a session on the heads it shows when a
change starts its pending edits, and `save()` writes with it: a compatible
concurrent change merges, an incompatible one leaves the view conflicted. Edits
in the second half of the session renew it; a save on an expired or released
session opens one again on the base of the pending edits, so a concurrent change
to the same field still conflicts. When that base is gone, the save rejects with
`ECONFLICT` ('Edit base is no longer available') and keeps the edits: read them
with `delta()` and apply them to a new view. An edit made while a save is in
flight builds on what that save wrote, unless a concurrent change that landed
after it changed one of its paths: then it keeps the heads the view showed then
as its base, so that change still conflicts with it. A conflicted view starts no
edit: assigning a field throws `ECONFLICT` until the conflict is resolved, and
edits already pending stay. Paths compare as conflict paths do, objects per
field. A view's saves run one after another: each takes the pending edits, base
and session when the saves before it settled, failed ones included, and those
still queued when the view is disposed reject with `ECLOSED` unwritten. A save
on a locked or disposed view queues behind none: it rejects at once.
`view.reserve()` reserves the record and `view.conflict()` describes its
conflict; `dispose()` releases both. Mutable views keep their revision check.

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
on the heads through every write check: validators, rights and signature.
`key` must name the current conflict, else `ECONFLICT` ('Conflict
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

### Conflicts and signatures

A signature covers only what its signer provided. A write is signed when it
has `{ sign: true }`, when the entity has `sign: 'required'` or an
`authority`, or when the record already has a signature. No policy runs
under a signature: a signed write with an edit session whose base is behind
leaves both heads, also when their states are equal or a resolver is
registered, and an import never joins heads when the stored record or the
offered one is signed: versions that people made apart on two devices compete,
whether both signed or one. The person who saw both versions resolves them:

```js
const { key, heads } = await storage.conflict(id);
const value = { ...heads[0].value, title: 'Agreed' };
await storage.resolve(id, { key, strategy: 'manual', value, sign: true });
```

`resolve` and `merge` name the versions they join, so the caller answers for
the result. Both sign it when the record already has a signature and take
`sign: true` otherwise. When the policy has joined an earlier save of the
session without a signature, a signed save starts from the session's own
version before that join, and the conflict shows the difference; a new
session, or a record view that has shown the joined value, starts from it.

While heads compete, each keeps the signatures it came with, and a write signs
only the version it makes. The metadata then has `proofs`, a list of `{ heads,
schema, deleted, proof }`, in place of `proof`; a head that no part names has no
signature. In a `history` collection two people who make the same change make
the same version: both sign it, and `proofs` names both, also when it is the
only head. One signature names 16 heads at most, and a record has 256
signatures at most; an offer beyond that is refused with `EACCESS`.

The signers of a version are the keys in the parts that name its head, each of
which vouches for that version by itself. Only signatures whose key is accepted
count: those of a member who left, or of one not known on this device yet, are
left out of the metadata and of what is stored next. So nobody can take a
version away by signing it too: it stays readable and writable while one of its
signatures is accepted. `EACCESS` is the answer to a version that has
signatures and none accepted, and to an invalid signature of an accepted key.
With `sign: 'required'` every head needs one accepted signature, whoever gave
it, and an offer that lacks any is refused with `EACCESS`.

A signature that was left out does not go on from here: a node that does not
know a new member yet drops his signature for every device behind it, without a
refusal to him, and gets it only with the next change of the record. Make a new
key known to the nodes first.

A resolution is signed as one version: it has `proof` again and replaces the
others on every replica. A device without a signer shows such a conflict and
cannot resolve it (`EACCESS`). A signed version goes only under a signature: an
unsigned one that claims to follow it is refused with `EACCESS`, and an offer
without the signature takes none away. An `authority` signs all heads itself,
and its concurrent states are refused. A signed `update` without `edit`,
`parents` or `revision` changes the value stored at that moment, whoever wrote
it, and signs the result: name the `revision` the user has seen. In a mutable
record concurrent fields are one state by design, and a signature covers that
whole state: keep content that people sign in versioned records.

## Development

Run `npm ci --allow-git=all`, `npm run build` and `npm test` from the
checkout. The build regenerates the browser module from the shared source.
Node.js 22 or later is required.

## Contributors

See GitHub for full [contributors list](https://github.com/metarhia/globalstorage/graphs/contributors)
