# GlobalStorage

[![NPM Version](https://badge.fury.io/js/globalstorage.svg)](https://badge.fury.io/js/globalstorage)
[![NPM Downloads/Month](https://img.shields.io/npm/dm/globalstorage.svg)](https://www.npmjs.com/package/globalstorage)
[![NPM Downloads](https://img.shields.io/npm/dt/globalstorage.svg)](https://www.npmjs.com/package/globalstorage)

Globalstorage is a local-first database for Node.js and browsers.

[Metautil](https://github.com/metarhia/metautil) 6 is the only runtime
dependency, for now from its branch `shared-utilities`. npm 12 installs a
dependency from Git with `--allow-git=all`. Bundlers that honor the
`browser` field resolve the browser module's `./metautil.js` import to the
installed Metautil package. When serving files directly, put
`metautil.mjs` from the same package beside `globalstorage.mjs` under the
name `metautil.js`. Service Workers and Dedicated Workers that import it
must be module workers.

## Compound ids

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

## Binaries and integrity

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

## Development

Run `npm ci --allow-git=all`, `npm run build` and `npm test` from the
checkout. The build regenerates the browser module from the shared source.
Node.js 22 or later is required.

## Contributors

See GitHub for full [contributors list](https://github.com/metarhia/globalstorage/graphs/contributors)
