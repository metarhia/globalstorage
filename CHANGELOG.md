# Changes

## Unreleased

Breaking changes. These releases change the on-disk format: use a fresh root,
because no migration or reader for earlier roots is provided.

- Entity strategy `log` and `storage.entryLog(entity, scope)`: lists of
  entries per scope with `append`, `head`, `read`, `find`, `erase` and
  `verify`. Entries link to the previous entry and to entry `skipOf(seq)`,
  a skew binary jump, so a path between any two entries takes at most
  about `3 log2(n)` steps; they carry the 5-minute UTC period in which the
  storage accepted them (clock option `now`) and an operation id, covered
  by the entry's hash, that makes appends idempotent, found through
  bucket files of about 128 operations in the list's folder (linear
  hashing over the list's length, under a random salt of the list on each
  storage). Appends that wait for the record lock together share one
  commit across lists, each list and each call with its own result.
  Content over 512 KiB fails with `ELIMIT`. `verifyEntries`, `entryPath`
  and `skipOf` check entries received from elsewhere. `verify({ links: true })`
  returns the proof links of `prove` without opening entry bodies.
  `verifyEntries` accepts whole entries and links together, and refuses
  given entries that reach a position by `prev` and by `skip` with two
  entries (`Links to the entry differ`). A grant with `filter` or
  `validate` fails on a list with `EACCESS`; the grant's signal ends a list
  call, and a write asks the grant again in the record lock. A list whose
  head is missing beside block 0 fails with `ECORRUPT` instead of reading
  as empty; a first append that fills a block writes an empty head before
  it, so a crash there leaves an empty list. `entryLog` is now a reserved
  entity name
- `storage.entryCopy(entity, scope)` keeps a copy of a list another storage
  owns, with holes: `store({ entries, head })` verifies a page and the skip
  paths that link it against the trusted head and the stored entries, and
  a new head must link to the stored one (a join); `read` returns the
  stored entries of a window and its `missing` ranges; `scan` goes back
  over stored entries across holes; `drop` frees a range; `remove`
  deletes the whole copy; `head`, `size`, `find`, `erase` and `verify` as
  on an own list. A rewritten history fails with `EREWRITTEN`, also a page
  whose `prev` or `skip` names another entry at a position than the stored
  entries do by either link, an older
  head with `ECONFLICT`, a broken or unlinked entry with `EUNTRUSTED`,
  content over 512 KiB with `ELIMIT`. A copy keeps proof links, reports
  their positions as missing and fills them when matching entries arrive.
  Erased entries erase stored content
  unless a page is stored with `{ erasures: false }`, meant for pages from
  anyone but the owner. A signed restart never changes the copy's history.
  A list is either own or a copy. `entryCopy` is now a reserved
  entity name
- Period hashes: `open({ periods: { node, signer } })` signs a record
  `{ node, seq, start, end, root, count, signerVersion, prev, skip }` for
  each 5-minute UTC period with entries, over the newest entry of every
  list, updating only the paths of lists marked as changed in a stored
  tree. The records of a node are one list linked like entries, `prev` to
  the record before and `skip` to record `skipOf(seq)`, and the node keeps
  all of them in blocks of 16. A close writes at most one record file,
  keeps a record saved before a crash and never rewrites a full block.
  Verification problems name the affected record in `seq`.
  `log.prove(seq)` with `verifyEntryProof`, and
  `storage.periods` with `head`, `path(from, to)`, `advance`, `verify`,
  `state` and `confirm`; `comparePeriodRecords(kept, path, { publicKey })`
  checks the path from the newest record down to the one a client kept and
  answers `same`, `extends`, `rollback`, `conflict` or `unverifiable`.
  Readers refuse a record that ends more than an hour past their clock
  (`now`). The trusted time moves at most a minute further than the
  elapsed time (option `elapsed`, by default the system uptime in Node.js,
  which counts a suspend, and `performance.now()` in a browser), and a
  start more than a day after the time saved last holds the periods until
  `confirm({ time })` names a time within a minute of the node's clock
  (`ECLOCK` otherwise); events `periods` and `clock`. `erase(seq, { mark })` needs the position of the later
  entry that asks for the erasure, keeps it in place of the content and
  returns `'erased'`, or with period hashes `'marked'`: the first close an
  hour after the 5-minute step of the call erases the entry, once a record
  covers its period. Until then `restore(seq)` takes the mark back, and
  `restoreUntil(seq)` gives the node time it works until; asking again
  keeps the first mark, and the node lists the marks once after it opens.
  A locked key
  store signer holds a close until the unlock, and `log.prove` answers
  `EBUSY` while a close is stopped halfway. A key store signer without a
  version signs with the newest version after a rotation; the node keeps
  its own key history, `storage.periods.keyHistory()`, in which each
  version names `first`, the first record it signs, with a proof by its
  own key, an endorsement by the version before while the key store holds
  it, and `admin`, the signature of a present administrator of
  `periods.admin` that `endorseNodeKey` makes and `periods.endorse(version,
signature)` keeps in place of the one before. `admin` is a key, a list
  of keys or a function, also async, that returns them when needed; a key
  is a P-256 or Ed25519 `CryptoKey`, P-256 SPKI in base64url or `{ ed25519
}` with the raw key, and `endorseNodeKey` and `signRestart` sign by the
  kind of the private key. `verifyNodeKeys(history, { admin })` or `{
trusted }` checks it, and its `publicKey(record)` takes a version only
  for the records of the history's node from its `first` to the next
  one's, and none when the history fails; with `seen`, the highest version
  a reader saw, a history cut below it fails. A path whose key version
  goes back is `unverifiable`. A replaced version signs no newest record
  of a path (`publicKey(record, isNewest)`): its records count only below
  a record of the next version.
  A key in `admin` that fails to import throws a TypeError naming the
  option, even if another key is valid.
  `periods.notice(record)` stops closes and emits `rollback` for a signed
  record of the node that it does not hold and that ends at most an hour
  after the node's clock. `periods.openings()` keeps up
  to 16 openings, giving priority to both sides of a drop in the head.
  `signRestart` signs a restart at a record the node holds.
  `periods.restart(restart)` saves the restart and resumes closes.
  Retrying or reopening finishes this step after a crash. An earlier
  restart cannot clear a later halt. `notice` ignores records above a
  restart's sequence that ended by the administrator's time `at`.
  A new `at` must follow the last restart, cover the newest and halting
  records and be at most a minute ahead of the node's clock or of the
  earliest time these allow (`ECLOCK`), so a restart is always possible.
  `periods.restarts()` lists restarts oldest first.
  `compareRecordReference(kept, { seq, hash }, path)` checks a record
  another device names against the kept one, on a path that holds both
  and may start at a newer record; a path that leaves the kept record
  counts only with its newest record signed or `trusted`. With
  `restarts` and `admin`,
  both comparisons report the newest restart a present administrator
  signed for this node at or below the conflict or rollback, ignoring
  times more than an hour ahead of the reader. The `restart` field is a
  hint for a person and never authorizes acceptance. Otherwise it is null.
  `periods.verify()` checks every signature and names records above the
  saved head. Each opening saves a random id with the state. Once another
  opening saves there, `advance` fails with `EBUSY`, the `superseded`
  event fires and the close saves nothing. `log.pin()` makes the record
  of the open period keep the path of the list, and
  `log.prove(seq, { record })` proves an entry by it. A ledger pins every
  period it has entries in. `verifyEntryProof` checks the
  content of an entry against its digest and says in `proven` whether the
  entry or only its link was proven. A proof's entries must be the path
  `entryPath` gives, with one entry at each position by both links, so a
  record proves one entry at a position. `path` anchors the record below
  a signed, `trusted` or `kept` one, and holds `kept` too when it is
  given. `periods.verify({ limit, cursor })`
  compares each stored record and its links with the entries, in steps
  that hold off closes only while they run and go on after a restart;
  each entry of a change list counts in `limit`.
  Storage usage counts `periods/` as the area `periods`. `periods` is now a
  reserved entity name
- Change lists: with period hashes every write of a synchronized record
  appends `{ id, revision }` under the operation `String(seq)` to the list
  of entity `changes` in its scope, in the commit of the write; recovery
  appends one a crash left out. `storage.changes(scope)` reads, proves and
  verifies them and refuses `append` and `erase` with `EINVALID`. Entity
  option `changes: false` keeps an entity out. `evict` refuses a record a
  change list names, and period hashes no longer start on a storage with
  records (`ECONFLICT`). `periods.verify()` compares the change lists with
  the stored records; a problem names the record in `id`. `changes` is now
  a reserved entity name
- The audit chain and the signed checkpoints are gone: `lib/chain.js`,
  `lib/checkpoints.js`, `openChain`, `Checkpoints`, `storage.chain`,
  `storage.checkpoints`, `storage.seal`, the entity option `audit` (now
  refused with `ESCHEMA`), the storage options `audit`, `checkpoints`,
  `checkpointSigner` and `retention`, the `audit` and `audited` fields of a
  record's meta and the sync anchors (the `anchor` route, `sync.anchor`,
  `anchor` in a boundary and in a recovery, `resolveCheckpointKey`). Period
  hashes and change lists prove what a node holds. `validate({ signal })`
  checks every revision node and returns `{ valid }` or
  `{ valid: false, reason }`. Storage usage has no `audit` or `checkpoints`
  area; `entries` and `periods` hold their lists
- `storage.audit(data, { scope, operation })` appends an application event
  to the system list `audit` of `scope` and returns the entry; the same
  `operation` returns the stored entry. `storage.auditLog(scope)` reads it.
  Audit events are never erased and must hold no personal data
- Contract calls are entries: `storage.invocations(contract)` lists every
  call with `status` `ok`, `conflict` or `failed`. A committed call writes
  its entry after the write of its target commits, from the evidence in
  the write's intent, and recovery appends an entry a crash cut off, so an
  entry never names a write that did not commit. `execute` returns
  `entry` (`{ seq, hash }`), the `contractEvidence` route answers
  `{ entry, proof }` once a record covers the entry or `{ pending: true }`,
  and
  `SmartContract.verifyEvidence(packet, reference, trust, output)` checks
  them against the node's period records. Only a contract call adds an
  entry: the storage has no public method that commits a result or a
  failure
- Entry lists are named by the node that orders them, the `node` of
  `periods` or '': the start of a list is a digest of entity, scope and
  node, `entryCopy(entity, scope, node)` names the owner and
  `verifyEntries` takes `node`. With `head`, `append` stores 1 to 16 entries
  alone, all or none. `validate` requires `head` and runs once before the
  record lock. A different head at either check gives `EPRIOR`.
  If the list holds all the operations, it returns their entries before
  either check. If it holds only some, the call fails with `ECONFLICT`.
  `replay(validate, { after })` runs the same check on each stored entry
  of a list or a copy.
  Entity option `ledger: true` for a `log`: every append names its head,
  and `erase`, and on a copy `erase`, `drop` and erasures from pages, are
  refused
- Node keeps indexes of a file storage in page files under `indexes/`,
  saved by checkpoints and caught up from the journal after a crash,
  instead of building them in memory on the first query of every open. A
  build sorts the rows (in files when they do not fit in memory) and
  writes each page once; checkpoints wait for 1,024 changed pages, 2,048
  commits, half of the journal or a minute. `FileSystem.write` and
  `remove` take `durable: false`. Storage usage has an `entries` area. A
  scan page of an index on disk or in IndexedDB reads about 4,096 rows of
  any index at most, however few of them match
- A pull or a push goes on past a record refused for what it carries and
  lists it without its content, by direction: `sync.refused(query)`,
  `sync.dismiss(id, direction)`, `sync.retry()`, `PeerSession#retry()`, a
  `refused` event and the `refuse` option of `importPage`. The `importPage`
  route answers `refused` beside `ack` and `progress`. A new session asks
  again for what it refused and offers again what the uplink refused. A
  change of a listed record travels whole, not as a delta. Retention keeps
  the history of a record the uplink refused. A differing
  received immutable record is now `EIMMUTABLE`, and concurrent signed
  versions are `EACCESS` under `snapshot` too. A page looks up the refused
  entries of its own records, not the whole list. A session asks again for
  up to 1,024 entries of each direction from one listing, from where the
  last stopped, and in turn for all of them
- A sealed sync call carries a fresh `nonce` that seals its reply, so a
  relay cannot answer a call with an older reply (`ECIPHER`). Both sides
  need this version
- An encrypted binary namespace keeps the plaintext SHA-256 as the name
  of a sealed binary and its readable chunk digests, as documented
- A received or joined record time more than one day ahead of the device
  clock is `ECLOCK`; a store whose saved clock is beyond that, or invalid,
  opens with the device time instead of failing with `ECORRUPT`, and an
  open store whose clock got beyond it stamps other records with the
  device time again
- `open({ restored: true })` gives a copy restored from a backup a new
  replica id
- An export page reads at most 256 record headers and skips, before reading
  it, a record no rule of the grant could match, so a page can be empty
  with `more: true`. A filtered export reads a page again after a
  concurrent write, up to 8 times. A received deletion of a record already
  deleted here no longer fails under a field rule
- A record that would give one index more than 1,000 keys is refused with
  `ELIMIT` before it is stored, instead of disabling the indexes after
  its commit
- `collectBinary` marks records in batches under short locks and settles
  a failed write first; `binary.evict` asks `remoteAvailable` without a
  lock. A journal reset removes the old files before writing its marker,
  so it works on a full disk
- `collectBinary` keeps the binaries that entries of lists and copies name,
  until the entry is erased or dropped. A disposed view of an encrypted
  entity drops its data and throws `ECLOSED`. The unlock key given to
  `open` is kept only while the store is unlocked. A repeated call of the
  function `subscribe` returns does nothing. What listeners of record views
  throw or reject with reaches the storage's `error` event
- Metautil 6 is the only runtime dependency, for now from its branch
  `shared-utilities`, which npm 12 installs with `--allow-git=all`. It
  replaces the local helpers for bytes, checks, caches, signals and ranges.
  Stored data, digests and signatures stay the same
- The browser module imports `./metautil.js`: serve `metautil.mjs` of the same
  Metautil under that name beside `globalstorage.mjs`. An older one, without
  the shared utilities, fails at import
- `serveMedia` accepts the range unit in any case, as RFC 9110 asks: `Bytes=0-1`
  is answered with 206, it was ignored
- A failed write no longer leaves later appends to entry lists waiting
  forever. A malformed record of a peer is refused with `EPROTOCOL` and its
  page goes on. `resolve` refuses a null value with `ESCHEMA`, `increment`
  an amount that is no safe integer, and `insert` and `set` a `__proto__`
  field with `TypeError`. A save in flight completes when its versioned
  view is disposed. A compound index keeps records whose field holds an
  object: older indexes are rebuilt once. An aborted `signal` also ends a
  wait for the lock of a draft, for the owner of a root and for the unlock
  in `serveMedia`. `usage` counts encrypted binaries. A detach during a
  scheduled cycle is no `error` event
- Grant option `requireUpload`: `prepare`, `writeRanges` and `finish` use
  a draft of the grant alone, and `finish` publishes only bytes it
  received, also when the binary is present, which then keeps its body
  while the draft goes (`draft.seal({ reuse: true })`). The answers do not
  show whether the binary was there. Without it uploads share one draft
  per binary and `finish` publishes a present binary without bytes
- `collectBinary(namespace, { draftsBefore })` and `binary.gc` also remove
  drafts last written before that time that no handle holds open, and list
  them in `drafts`; with `references: []` only drafts, without reading the
  records. A draft receipt keeps the time of its last write. A draft is
  checked for bytes its receipt leaves out after the storage opens, not at
  every `open`: one `open` reads at most 64 MiB of them, and the next goes
  on until the body's end
- A store opened without any commit keeps its indexes current from the
  first write, so its first query no longer rebuilds them from every
  record. A full record scan, an index rebuild among them, reads each
  group of 32 records together
- Object ids must be globally unique across scopes and replicas. The
  generator chooses the format and is responsible for collision risk.
  Record ids are well-formed strings of 1 to 1,024 UTF-8 bytes, compared
  exactly. A UUID is generated by default. `compoundId(...parts)` builds an id
  from strings (JSON array text, at most 1,024 bytes)
- Record and revision files use the SHA-256 slot of the id. A file whose
  id does not match its slot raises `ECORRUPT`. A slot collision never
  merges records. Audit routing follows the 256 bits of the slot
  (`BLOCK_DOMAIN` `gs:block:2`)
- Queries: the default order is unspecified; the `after` option is replaced
  by an opaque `cursor` and `QueryResult.cursor`; a default-order query
  stops once its page is full and then reports no `total`; any unknown
  query option throws `TypeError`; a permitted query that sees the storage
  change in both attempts throws `EBUSY` instead of returning an empty page
- `prefix` permission rules match id text chosen by the writer and are not
  bound to entity or scope
- Pages sorted by one indexed scalar in ascending order can use the scope
  and field bounds directly, with an exact count beyond 10,000 candidates.
  Queries let writers proceed between batches and retry after a commit
- The sync inventory cursor holds a slot, and a selection by `ids` is also
  bounded in text size. The IndexedDB index is `gs:index:5` (version 3)
  and is rebuilt on upgrade
- A partial journal segment uses reusable files until it fills. Existing
  segments remain readable. Single revisions no longer list the full history
  to prepare for crash recovery
- Opening a legacy Storage or Replica root fails before creating a new
  replica identity. Invalid mutation commands report the committed prefix
  in `error.completed`
- A storage route interrupted by its host's shutdown signal preserves the
  503 status without exposing the host error message
- Browser roots are owned under a renewable lease (60 s renewal, 120 s
  expiry) with a monotonic generation. `installStorageOwner` installs a
  service worker or tab owner, a tab owner yields to a later service worker,
  and a replaced or expired owner is fenced with `ESTALE` before the next
  generation writes; Web Locks are never stolen
- A browser file is created complete: its text is written under a temporary
  name and moved, as on Node, so a tab or worker that ends during its first
  write leaves no empty `meta.json` that would keep the storage from opening.
  Writes of one file take turns
- Every file system has `protect(task, { signal })`: browser natives that
  start inside a boundary finish before ownership moves; memory and
  Node.js boundaries are trivial
- Pages give Dedicated Workers to the owner as I/O executors
  (`attachStorageIo`, `serveStorageIo`); part writes use synchronous OPFS
  handles in parallel per file, a refused or failed executor task is
  written by the owner through `createWritable`, and only a lease-confirmed
  `ESTALE` replaces the owner
- `files.owner` exposes `id`, `generation`, `target`, `signal`, `check()`,
  `isCurrent()`, `invalidate(tag)` and `restore(tag)`; `invalidate` refuses
  delegated I/O in a folder until `restore`, and both fail `ECLOSED` after
  close; `isCurrent()` reads the lease
- Storage writes run in ownership boundaries: each commit, recovery step,
  index transaction, binary draft step, seal stage, pin, drop and reclaim,
  key change, chain append, checkpoint write, encryption metadata write and
  sync state write completes before a takeover or never reaches disk. When
  the owner closes or yields, a write in flight may be cut short: recovery
  stays consistent, but the outcome is unknown, so read before retrying an
  insert
- A storage opened on owner files closes itself when the owner ends:
  operations reject with `ESTALE` after replacement and `ECLOSED` after
  close, and `open()` is refused
- A replaced owner's synchronization session sends no further changes and
  does not release its server grant, also when it has not yet heard of its
  successor
- An I/O executor that fails three tasks in a row leaves the pool until it
  connects again; refusals while a transition is queued do not count
- A page serves its I/O worker only while it holds its own page lock,
  matched by `clientId`; a page entering the back/forward cache or frozen
  hands its tasks back and attaches again on return, and the owner runs a
  lost task again when it still has the bytes
- Only the owner creates binary part files; a worker opens existing parts.
  A part another writer holds is retried within about 1.4 seconds, then
  the write fails with `EBUSY`
- The lease store closes when its deletion asks (clearing site data): the
  owner ends as replaced, and contenders reopen the store and contend again
- Contract invocations: with `expected`, at most one invocation commits a
  change of the target; pass it when retrying after `ESTALE`, `ECONNRESET`
  or a lost reply
- Browser `openFiles(path)` and `open({ path })` work without a signal; a
  plain window root writes parts through `createWritable`
- Errors: `ESTALE`, `EBUSY` (refused delegated I/O), `ECLOSED`, `ENOTCONN`,
  `EUNAVAILABLE` (no Web Locks, IndexedDB or `createWritable`, or bytes
  lost with a dead executor), `ECORRUPT` (malformed lease, incomplete part
  write)
- Removed: `holdRoot` and the library-started Blob-URL I/O worker
- Breaking: the entity option `sync` is `'local' | 'snapshot' | 'history'`.
  The default is `history` for versioned and `snapshot` for mutable and
  immutable collections; `'sync'` is removed (`ESCHEMA`), and `history`
  needs the versioned strategy
- `setPolicy(id, policy)` takes the new names: another name is a
  `TypeError`, another collection's policy is `ESCHEMA`, and only a
  versioned `local → history` change is `EPRIVATEHISTORY`; a private
  versioned record of a `snapshot` collection can be published
- Versioned `snapshot` collections synchronize head versions with causal
  clocks (sync record kind `versions`, domains `gs:version:1` and
  `gs:version:state:1`): successors replace older versions, concurrent
  versions stay competing heads, and two heads reconcile only when their
  states are equal or over a witnessed, complete base. A clock entry is a
  list of counter intervals, at most 64 per replica and 256 replicas
- A replica keeps its highest own edit counter of an evicted record, so
  counters are never reused and an evicted record comes back from any
  copy; a copy claiming edits this replica never issued is `EPROTOCOL`
- Authority heads are adopted only when they cover every local head; a
  concurrent or stale authority state is `EACCESS`. Concurrent signed
  versions are `ECONFLICT`
- `revisionNodes` and revision offers serve `history` records only
- `merge` on versions reports `unrelated`, `limit`, `missing`, `ambiguous`,
  `conflict` or `stale`
- Export pages for field- or filter-restricted grants skip versioned
  records instead of failing
- Local versioned writes refuse null data with `ESCHEMA`, as imports do
- Fix: sealed record pushes (`importPage` with a cipher) no longer fail
- Roots written before these changes are not supported; start from a fresh
  root
- Key store protection: `state`, `session`, `protection()`, `ready()`,
  `unlock()`, `lock()`, `verify()`, `protect()` and `loadPublic()`, and a
  `validateUnlock` option (only `true` allows). Private keys are sealed
  under an unlock key, with crash-safe re-protection and recovery at the
  first call; a lock issued during an unlock wins
- Private-key methods wait for unlock, cancellable by `signal`; inside a
  write boundary key use fails fast with `ELOCKED`
- Lock ends the key session: loaded private keys stop working, encrypted
  binary readers and drafts close with `ELOCKED`, and new opens wait for
  unlock. `open`, `openSealed`, `openPreview` and `has` take
  `{ signal, wait }`; `wait: false` fails at once with `ELOCKED`, and
  `openPreview` is async
- Chain blocks and checkpoints can sign with a key store key given by
  `keyId` and `keyStore`; such a signer pins the key version it first
  resolves, and an invalid `keyId` is a `TypeError`
- Breaking: a constructor unlock key on an unprotected store that already
  has keys is `EINVALID`; key records use the seal domain `gs:key:2`
- Storage opens without private keys: key store recovery runs first,
  encrypted frontier records are read as meta only, and chain and
  checkpoint keys come from `loadPublic`. New option `validateUnlock`
- Reads, queries, views and writes of encrypted entities, writes signed by
  a key store signer and checkpoint seals wait for unlock outside every
  lock. They follow `signal`, are rejected by close, and repeat only when
  the key session changed. `has`, `metadata`, `heads`, `record`, `compact`,
  `describeHistory`, `audit` and a view's `refresh` accept `{ signal }`
- Storage routes, contract calls included, answer `ELOCKED` at once as 423
  `Storage is locked`. Sync pauses on a locked page without advancing its
  cursor and resumes after unlock; a page or revision-node batch decrypted
  before a lock is never served or sent, also when the lock lands during
  transport encryption. Encrypted binary transfers stop at a lock and
  restart after it, and a download waits for unlock outside its lock
- `signer` and `checkpointSigner` may be key store signers `{ keyId }`,
  with the version resolved once per storage; such a signer opens before
  its key exists, and audited writes fail with `EKEY` until it does. The
  default checkpoint key `audit-checkpoint` is created at the first seal,
  and `seal(now, { signal, wait })` takes options. A rotated chain or
  checkpoint key signs only after the chain announces it (see below)
- Commits seal revision nodes before publication. A lock resets private
  indexes and sends later changes of encrypted entities as meta only
  (`delta: null`). Record views of encrypted entities drop their data and
  unsaved changes on lock, emit `locked` once and then throw `ELOCKED`.
  Close and owner end drop the keys
- A contract failure is audited unless the storage's own key session ended
  during the call; an `ELOCKED` thrown by the procedure is audited as
  failed
- `collectBinary` fails with `ELOCKED` while locked: retry after unlock. A
  failed `mutate` lists its committed commands in `error.completed`, and a
  batch without `validate` restarts only if nothing committed
- `keys.state` reads `unprotected` for a storage without `unlockKey`, also
  with raw signers; record proofs accept only `sign`-purpose authority keys
- Fix: a new encrypted binary namespace creates its key before any boundary
- An export page sends each record once: the joined delta of its entries in
  the page, or its full state
- Collection `retention` (`full`, `compact`, `bounded`, `state`) and
  `bounds { count, age }`: versioned collections default to `full`, others
  to `state`. Replicas with different policies merge and import each other's
  revisions
- `storage.retain({ signal, cursor, limit })` returns
  `{ cursor, compacted, removed, deferred }`. A settled versioned record is
  compacted after each commit; encrypted history waits for unlock and a
  record with corrupt history is skipped, both counted as `deferred`, the
  latter with an `ECORRUPT` `error` event carrying its `id`
- Compaction finishes a compaction that was cut short, removes parents
  first, prunes `boundaries.json` to the cuts that kept nodes reference and
  keeps its cuts while a node of the history is missing. A revision import
  restarts when nodes of its own record were removed meanwhile
  ("Permissions or storage changed throughout import" after the retries)
- Grants can attest a `replica`. Presented journal cursors and acknowledged
  pushes record replica progress (`sync.replicas()`, `sync.forget(key)`),
  with an `absence` storage option (default 30 days). A full progress table
  never drops an uplink entry for a client
- Damaged `replicas/` files no longer fail `open()`: they are reported as
  `error` events after open, a damaged uplink entry is kept at position 0,
  a damaged client entry is dropped, progress loading is bounded to 4,096
  entries and marks to the current `absence`
- `stale { replica, since, reason, unsent }` and
  `recovered { replica, conflicts }` events for uplink sessions
- Node files are now `{ node, time }`; the `replicas/` folder counts as
  metadata in `usage()`
- Edit sessions: `storage.edit(id, { reserve, duration })` opens this
  replica's session on the record's heads; a write with `{ edit }` takes that
  base as its parents and moves the session to its new head; a base that is
  gone is `ECONFLICT`. `renew()` and `release()` never wait on the network,
  expired sessions are dropped whichever process opened them, and retention
  and `compact` keep the bases of unexpired sessions
- The publication frontier may carry the edit move of its last write; after
  a crash it moves a session only to the record's current heads, anything
  else is reported as `ECORRUPT` and ignored
- Registrations: with the `editing` route listed, sessions register with the
  uplink in the background (one hop) under the grant cipher; `register`
  needs `write`, list and notifications show only records the grant receives
  through `exportPage`, and a locked key answers 423. A session's sends go
  out in order, at most one running and one waiting. A server holds at most
  64 registrations per replica and 4,096 in all. Registrations and
  reservations are advisory: they never block, delay or fail a write
- Conflicts: entities take a `conflicts` policy (`automatic`, `keep-both` or
  `{ custom }`) and `open({ resolvers })` checks them (`ESCHEMA`). A commit
  that leaves competing heads writes an annotation and emits `conflict`;
  edit writes and imports reconcile under the policy, custom resolvers run
  outside every lock, and a resolution that went stale starts again up to 8
  times. `conflict(id)`, `conflicts()` and `resolve()` (an ordinary authorized
  write) describe, list and settle them; concurrent signed versions stay
  `ECONFLICT`
- Versioned record views edit through sessions on the heads they show:
  `save()` merges a compatible concurrent change or leaves the view
  conflicted; saves run one after another; an expired session reopens on the
  pending base, and a base that is gone rejects with `ECONFLICT` keeping
  `delta()`; an edit made during a save conflicts only with a concurrent
  change to its own paths; a save on a locked or disposed view rejects at
  once. Adds `view.reserve()` and `view.conflict()`
- Damaged `edits/` and `conflicts/` files are dropped and reported as
  `error` events; `usage()` counts both folders as metadata
- Identical snapshot branches converge without a new dot
- The publication frontier lists the revision nodes a commit adds
  (`nodes`, required), and recovery removes exactly those when the commit
  did not land; roots written before this fail to open with `ECORRUPT`
- Local `insert`, `set`, `update` and `swap` refuse data that is not a
  plain object with `ESCHEMA` on every strategy; versioned `insert` and
  `set` leave out fields set to `undefined`
- A whole `validate()` also checks every stored revision node against its
  hash and requires heads, without blocking writers; new `signal` option
- Writes with a schema validator, and sync imports and statically granted
  reads without grant callbacks, are fenced on their own record and
  restart only when it changes (up to 8 times). Grant callbacks
  (`validate`, `filter`) keep the store-wide fence for the writes, imports,
  contracts and exports they authorize. A contract publishing after a
  schema validator rejects with `ECONFLICT` when an input changed. Schema
  validators must depend only on their arguments
- A remote contract call rejects with `ECONFLICT` when any record changed
  while `authorizeContract` approved its commit; before, it could commit on
  an approval that no longer held
- Versioned updates keep recently checked revisions with the cached record,
  within `cacheBytes`, so they read far fewer files. Damage to such a file
  shows once it is read from disk again. Encrypted records are not cached
- `Permissions.grant` and `Permissions.local` reject a `replica` label with
  a lone surrogate, which the `editing` route refused later
- Admitting a child commitment after a child head file without its last
  signed header fails with `ECORRUPT`; before, continuity went unchecked
- Sync clients whose grant has a read filter are no longer missed for a
  wake when another commit lands during the filter check; rechecks follow
  commits, and each client keeps at most 1,024 pending checks
- `error` events for refused automatic merges carry the record's `id` and
  `entity`, with the refusal as `cause` and its `code`
- Evictions of other records no longer restart validated writes, imports
  or contracts
- Mutable records keep their creations apart. A deletion and a concurrent
  creation go to the later stamp, whole; before, a later creation kept the
  record present but lost the fields the deleter knew (`ESCHEMA` on both
  sides for a required field). An edit is retired with the creations its
  writer saw. Concurrent creations with no deletion between them still join
  field by field, and a record keeps at most its 256 latest
- Field deletions use `$gen { removed, parts }` in place of `$epoch`, so a
  re-created field and a concurrent deletion compete by stamp. An imported
  mutable state must be a generation of field maps, otherwise `EPROTOCOL`
- Received states are checked for depth through leaf values, and a mutable
  import checks the write grant on the stored record before it builds the
  received view
- Storage format 4: roots written by earlier releases are refused with
  `ECORRUPT` "Unsupported storage metadata"
- Breaking: the `sync` right is removed. A network operation needs its own
  `read`, `write` or `delete` right, and a rule that names `sync` fails with
  `TypeError` at grant and at `Permissions.local`
- Audit key rotations are announced in the chain: a rotation block,
  endorsed by the retired version and signed by the new one, comes before
  the first block or checkpoint the new version signs. Only the root
  version is read from the key store, so a version added to the key store
  files signs nothing
- A `signer` or `checkpointSigner` with another key id is announced the same
  way, endorsed by the retired key from the key store; without it the
  storage fails with `EUNTRUSTED` and needs a new audit root. Raw signers
  rotate with `previousSigner`, and a raw signer without `version` names
  version 1
- Block headers name their `rotation` anchor, checkpoints name
  `signerTrust`, and their `sealed` range names its `rotation`. The genesis
  and rotation blocks are never pruned, and checkpoint pruning keeps the
  sealed floor
- A checkpoint key rotation names `until`, the end of the newest verified
  checkpoint after adopting the periods a seal stopped by a crash signed;
  a retired checkpoint key signs no period that ends after it. The
  announcing seal fails with `EINVALID` when the checkpoint state's cursor
  contradicts the signed checkpoints
- A tail check refuses a sealed floor that names another anchor, and a
  running chain refuses a tail that drops a known anchor. A chain opened
  alone after pruning appends once `Checkpoints#requireTail` has verified
  its tail
- Key store: each later version of a `sign` key carries an `endorsement` by
  the version before it and a `proof` by itself, both over the link between
  the two public keys (`gs:key-endorsement:1`), made by `rotate` and
  `import` in the write that adds the version
- Every proof in a `sign` key file must verify, so a replaced version, the
  first one included, makes the whole key `EUNTRUSTED`. `loadPublic`,
  `load` and both `export` forms also require every endorsement up to the
  requested version, and `rotate` and `import` build nothing on such a key.
  A version appended without the previous private key leaves the earlier
  versions trusted. Locked stores check endorsements and proofs too
- Not detected: a key file replaced as a whole, or a replaced first version
  with no later version. Authority keys in the key store are trusted as
  their files are; pin them through `resolveSigner` against local file
  writers
- Record proofs verify only with trusted key store versions: a refused,
  unknown or malformed version is `EACCESS`, where it used to leak
  `ENOTFOUND` or a raw error
- Breaking: key files written by earlier releases are `ECORRUPT` ("Invalid
  or incomplete key record") for every purpose; there is no migration
- A `FileSystem` must implement `move(fromFolder, toFolder, names)`: it
  moves `[from, to]` text files one by one, atomically where the platform
  has a native move, replaces an existing target, rejects a missing source
  with `ENOTFOUND` and settles every entry it started before it rejects.
  `open` now rejects with `TypeError` a file system that lacks any method
  of the contract, binary ones included.
- Storage format: revision imports stage received bodies in a new
  top-level `staging/` folder (usage area `temporary`), and a publication
  frontier may carry `staged`, naming the list of the nodes it moves.
- `RevisionRequest.have` and the `have` option of `revisionNodes` are
  removed: an interrupted transfer starts over in a later call.
- `Access.mayPermit(right, resource)` is required. A mutable import of a
  new or deleted record is refused with `EACCESS` before its state is built
  when no rule could grant the write (or, for a deletion, the delete).
- Revision imports accept histories of any length: there is no per-import
  cap. A quota error while staging fails the import with its staging
  removed, and a refused, aborted or interrupted import leaves nothing in
  `revisions/`; the next open removes any staging left behind.
- Publication moves the validated bodies into `revisions/`, 256 per
  `move` call, instead of copying them, so the exclusive boundary of a long
  import is short (on OPFS about 1.3 s at 4,096 nodes, 4.6 s at 16,384).
- An import's retention runs in its own write after the commit; a crash
  before it leaves the history to the next write or `retain()`.
- An import follows changes of its record within one pull or push call,
  keeping what it staged, and validates again from scratch; after 8
  changes it fails with `ECONFLICT` as before. A pushed import no longer
  fails at the first change. A compaction that removes bases under an
  import is such a change, not `EPROTOCOL` 'Missing revision base'.
- A peer chain past the replay limits is `EPROTOCOL` 'Revision replay
  limit exceeded' instead of an uncoded `RangeError`.
- An offer whose record changed after its export is stale:
  `revisionNodes` answers `ECONFLICT` 'Revision offer is stale' instead of
  `EACCESS`, and an uplink push leaves the record to its next cycle in
  the same `sync()`. A sync cycle that fails while changes wait is
  reported as an `error` event and run again, up to 8 failures in a row;
  `sync()` then resolves once a cycle succeeds
- A sweep on open that cannot remove a staged file reports it as an
  `error` event and opens; the next open sweeps again.
- Storage format: every publication frontier now carries `eviction`, starting
  at `0`. A frontier without it is rejected as corrupt.
- `open` locates a persistent root only by `path`. The `name` option is
  removed. In the browser `path` names one OPFS root, never a host path.
- `Storage.Record`, `Storage.Collection` and `Storage.Reference` are removed.
  Use the top-level `Record`, `Collection` and `Reference` exports.
- `Synchronization` is no longer exported at runtime and cannot be
  constructed. Use `storage.sync`; the `Synchronization` type stays in the
  typings.
- The `aw-set` CRDT kind is removed. Use `or-set`, which keeps the add-wins
  behavior. `counter` and `g-counter` stay.
- A `FileSystem` must implement `estimate` (returning `null` without capacity
  information), `readFolder` and `binary.open`. The `partSize` and `durable`
  properties of a filesystem are removed.
- Malformed ordinary JSON state files (storage metadata, publication
  frontier, key records, binary encryption policy, compaction boundaries,
  per-peer synchronization state, binary pins and draft receipts) are
  reported as `ECORRUPT`.
- Authorization categories are explicit. Record checks (`access.permit`,
  `access.assert`, `allowHistory`, `canRead`) and binary checks
  (`access.binary`) use separate matchers chosen by the caller; a resource's
  fields, such as `namespace`, no longer select the category. A `namespace`
  rule grants binaries only, a `scope`, `entity` or `fields` rule grants
  records only, and a rule with none of these grants both. Received records
  are authorized and validated by their public metadata. A versioned offer
  is authorized before any revision body is staged, and an offer whose head
  is deleted also needs the `delete` right. The `Access` and `GrantOptions`
  record hooks are typed with record identities only. This closes a bypass
  where a binary-only grant could write immutable or versioned records that
  carried binary reference fields.
- Authorization callbacks fail closed. The `authorize` callbacks of
  `serveMedia` and `draft.seal`, the `permit` callback of `storage.query` and
  the sync trust callbacks `verify`, `verifyAnchor` and `verifyRecovery`
  permit only when they return `true`. `false`, `undefined`, any other value
  and a rejection deny. An omitted callback still adds no check. The typings
  no longer accept `void` as success.
- Operational errors carry codes. `BINARY_MISSING` is now `ENOTFOUND` and
  `BINARY_BUSY` is now `EBUSY`; over service routes they still answer 404
  and 423. Binary, key, storage, record and revision failures use
  `ECLOSED`, `ECONFLICT`, `ECORRUPT`, `EINVALID`, `EACCESS`, `EIMMUTABLE`,
  `ELIMIT`, `EKEY`, `ECIPHER`, `EBUSY`, `ENOTFOUND` and `EUNAVAILABLE`.
  Messages are unchanged. A binary `mark` callback that returns a
  non-identity now throws `TypeError`.
- Service routes answer an operational error with its status and a fixed
  message, and any other failure with a generic 500 `Request failed`; record
  ids, key ids and paths no longer reach remote callers. `ENOTFOUND`,
  `EBUSY`, `ECIPHER` and `EACCESS` now have remote statuses (404, 423, 400,
  403), including on contract routes.
- `registerStorage(host, storage, { permissions, methods })` requires
  `methods: { [route]: access }` and registers only the listed routes,
  grouped by access through `host.register`, which must return a remover.
  Unknown routes, record routes with `binaryOnly` and contract routes
  without `authorizeContract` throw `TypeError`; a registration that fails
  part-way closes the service.
- Route handlers receive the call's `context.signal` and stop range
  streams and page loops when it aborts. The sync client passes
  `{ signal }` to the remote instead of abandoning the wait, and uses
  `timeout: 0` for range transfers and `timeout: 2000` for `release`; a
  remote used by `sync.attach` must honor `options.signal` and
  `options.timeout`.
- `service.close({ grace = 0 })` refuses new calls with `EDETACHED`
  (status 503), still serves `release` during the grace, cancels the
  remaining calls when it ends, waits for every call to settle, then
  removes the registered routes. The storage can register again at once.
- `storage.usage()` reports storage consumption on request by area (records,
  revisions, binaries, drafts, audit, checkpoints, indexes, keys, journals,
  metadata, temporary, unrecognized), with logical, observable and allocated
  sizes; unavailable figures are `null` and estimates are marked. A
  `FileSystem` must implement `measure(folder)`.
- Limit the binary handles of one grant with `maxTransfers` (16) and end a
  range transfer without progress after `transferIdle` (30 seconds), both
  options of `registerStorage`; keep `binary.reservedHandles` (32) of the
  handles of a storage for local callers
- Keep the stored history of a record when a received keyframe names one of
  its revisions as compacted away: a cut counts only for a parent the
  replica does not hold
- Refuse a received revision whose depth is above the current time in
  milliseconds plus one day (`EPROTOCOL`)
- Limit the scope of a record and the default scope of an entity to 255
  characters (`ESCHEMA`; a received record is refused with `EPROTOCOL`)
- Drop a pushed revision import that waits longer than `importIdle` (5
  minutes) for its next page, let a new offer replace the one that waited
  longest when 8 are open, and limit the open imports of a client with
  `clientImports` (2), both options of `registerStorage`
- Replay a revision delta in time linear in its size: removals of keys no
  longer copy the object each time
- Refuse a pushed version of another replica, or one whose clock names edits
  of others that the heads have not seen (`EPROTOCOL`), when the grant attests
  the id of the client's storage as its `replica`. Such a client cannot
  relay what another replica wrote, or its own edits on top of it, before that
  replica did
- Finish a commit whose caller aborts after its first write to the disk,
  instead of leaving it to a recovery that fails the writes queued behind it
- Keep a transfer draft per manifest, so a wrong SHA-256 manifest no longer
  blocks a binary, and remove a draft whose seal proves its manifest wrong;
  `writeRanges` and `finish` carry the digest of the manifest in `prepared`
- Let binary reads and writes wait for in-flight bytes instead of failing,
  keep a part of the bytes for reads, and take none for a write that waits
  for its draft
- Bound the pieces of a binary transfer: 64 parts more than chunks in one
  request, 256 disjoint fragments and, with chunks below 64 KiB, 1,024
  disjoint ranges in a draft
- Refuse a draft bound to a manifest with several chunks below 64 KiB in an
  encrypted binary namespace (`ELIMIT`)
- Refuse a received version with which the heads of its record would no longer
  fit in one page (`ELIMIT`)
- Read at most 256 local revisions for one page of a revision import, in the
  read lock: the write lock is held only to stage received bodies
- Stop a pull that brings a record outside its selection (`EPROTOCOL`) or
  more than 10,000 refused records this replica does not hold (`ELIMIT`), and
  keep at most 1,024 characters of each text of a refusal
- Refuse a record that gives an index a key above 1,024 characters or keys
  above 256 K characters together (`ELIMIT`, before the commit)
- Look up the records of one scope in the index: records of other scopes no
  longer count against the 10,000 candidates of a query, and a unique check
  reads no record. Persisted indexes are rebuilt once
- Serve a request sealed by a grant `cipher` once: it names its order, and a
  repeated one or one without a nonce is refused with `EPROTOCOL`
- Compute the revisions of an encrypted entity as HMACs under a key derived
  from the first version of its data key: replicas that synchronize it need
  the same key. Seal `confirmed` under a grant `cipher`
- Compare both links of every period record on a path, so a record whose
  links name two histories is `unverifiable` instead of accepted
- Refuse a record whose id is taken in another entity or scope with
  `EACCESS` unless the grant has a right on the stored record
- End a page of `selection.ids` by the ids asked for, stored or not, read
  only the headers of records outside the grant, and refuse an inventory
  cursor that this replica did not seal (`EPROTOCOL`)
- Refuse a permission rule that has a key with the value `undefined`; it was
  taken as absent and widened the rule
- Give contract evidence only to a caller who may read every record the call
  read: its entry names them
- Refuse a record proof that has members its signature does not cover
- Answer `valid: false` for a key history with a key text that does not
  decode, instead of throwing
- End a page of an entry list early when its contents take more than 8 MiB
  in memory: `read` of lists and copies and `scan` of copies. Each returns
  `next`, the position to go on from, null at the end
- Answer an entry of a page that differs from the stored one with
  `EUNTRUSTED` unless the trusted head or a linked entry names it; only then
  it is a rewrite (`EREWRITTEN`)
- Store a page into a copy without its erasures by default: pass
  `{ erasures: true }` for a page of the list's own node
- Read a draft once in a seal with `reuse`, also when the published body has
  another chunk size, so its time does not tell that the binary was there
- Keep an edit registration with the replica that made it also after its
  expiry, and show others a digest of the session id instead of the id
- Hold at most 4 edit registrations of one replica in one record, and show
  at most as many of each in a reply
- Keep the origin of a conflict head from its first arrival, so a later
  import does not turn a `remote` head into a `local` one
- Check the readers of an edit registration one at a time for each client;
  requests made meanwhile for one record share the next check, which waits at
  most 30 seconds for the one before it
- Rebuild a file index with a page that leads back to itself, instead of
  following it for ever
- Hold the periods when the clock runs ahead of the elapsed time by more than
  a minute in small steps too, not only in one jump
- Join the history below a received cut when its parent arrives later: a cut
  names only a revision this replica does not hold
- Count the revisions that `bounded` keeps back from the heads that lead to
  them, by the longest way, instead of by depth below the deepest head, so a
  received head no longer shortens the history of another
- Link a received keyframe to a parent this replica holds only when its depth
  follows that parent's. Otherwise both stay competing heads, instead of a
  refusal of the exchange that brings the parent
- Refuse a write or a merge with `ECONFLICT` when a received keyframe already
  names its revision as a parent, whatever depth the keyframe claims. With a
  fitting depth it was written, and the next change detached all history below
- Take an offer whose sender has cut the history between two of its heads,
  instead of refusing it as incomplete: a full replica that holds that history
  drops the older head
- Drop a local head when an import shows that a received keyframe follows it,
  so an offer never names a head beside its own descendant
- Limit a received state of a mutable or immutable record, alone and joined
  into the stored one, with `maxStateBytes` (8 MiB in memory), an option of
  `open`; a larger one is refused with `ELIMIT`
- Leave the heads as they are when a write or a merge gives a revision they
  already follow, instead of making it a head beside its own descendants
- Store a change made on a merge as a snapshot, so `bounded` and `compact` can
  cut the history below it: a record merged in every round no longer grows
- End a range transfer whose peer sends less than 64 KiB in `transferIdle`
  milliseconds of waiting; one byte in that time kept its handle
- Go on with the wakes of a client after 30 seconds when a read filter does
  not answer, and tell its late answer
- Name the stream of an upload in its `writeRanges` call, so that a worker
  between a tab and the node can route it
- Store a revision that arrives below a held keyframe also when the heads
  stay as they are; it was dropped, so a `full` replica never got it and its
  heads stayed without a merge base. The record is committed again with the
  same heads and value: `seq` grows by one, the journal gets an entry, and
  there is one more `change` event, with competing heads also a `conflict`
  event. Revisions that `compact` or `bounded` would cut again at once are not
  taken and commit nothing. A signed offer for older heads of an unsigned
  record is no longer refused with `EACCESS`; its proof is not taken
- Refuse with `ESCHEMA` an import that would leave a record without a head of
  the current schema version: the record took the new version with a value
  that no `upgrade` had transformed. The refused record is asked for again by
  a later session
- Start the publication of an import again when a compaction removes a
  revision that its walk has still to read; a walk of more than 8,192 steps
  failed the page with `ECONFLICT` ('Revision history changed')
- Remove the temporary file that a crash inside a staging write leaves in
  `staging/` at the next open, with the rest of the staging
- Pass the local history once when an import publishes: a walk of more than
  4,096 steps was made up to three more times, also for one new revision
- Keep both heads when a signed edit meets a concurrent change. The policy
  of the collection joined them, so a signature covered a change its signer
  had not seen. It no longer runs under a signature: for a write with
  `sign: true`, of an entity with `sign: 'required'` or of a record signed
  before, equal states and a custom resolver included, nor for an import into
  a signed record. A signed save after an unsigned one that the policy joined
  starts from the session's own version. `resolve` takes `sign: true`. Files
  in `edits/` have a new field, `authored`
- Refuse versions of a versioned `snapshot` collection with `EACCESS` under a
  grant whose `replica` is not the id of a storage: nothing checked what their
  clocks claimed to have seen, so a client could replace an edit of another
  without a conflict. `permissions.grant(rules, { trustClocks: true })` takes
  them without the check, for a relay or a recovery
- Hold up to 64 pending pushed imports in a storage service, option
  `maxImports` of `registerStorage`; there were 8, so a few clients could keep
  replacing the import of another
- Limit the bodies that the unfinished pushed imports of one client have
  staged, option `stagedBytes` of `registerStorage`, 256 MiB by default, in
  whole blocks of 4 KiB: up to 65,536 short revisions. A history above it is
  refused with `ELIMIT` and its staging removed; it could fill the disk. A
  session does not upload that history again until its record changes or
  `sync.retry()` is called. One that only finds no room beside other imports
  gets `ECONFLICT`: the session goes on with the other records, sends it again
  by itself, later each time, and lists it meanwhile, until the refusal is
  dismissed. Sessions of one connection push their histories one after another.
  A conflict in the first run of a
  `live` session no longer rejects `sync.attach`
- Mix a random value into the digest of a contract output, so that a reader of
  the `invocations` list cannot find a short output of an encrypted record by
  guessing; the `revision` in an entry still confirms a guess for a target that
  is not encrypted. `execute`, `invokeContract` and `contractEvidence` return it
  as `blinding`, `verifyEvidence` needs it to check an output, and an entry of a
  call has the new field `blinding`: the value sealed with the data key of the
  target, null when the target is not encrypted
- Refuse a grant for a client that has closed (`closed` is true) with
  `EACCESS`, in `permissions.grant` and at the first use of a grant without a
  client: its `close` event had passed, so the grant stayed until the end of
  the process
- Require `hasReadFilter` and `hasValidator` in an access object of an
  application's own: a `TypeError` names the missing one at its first use, in
  synchronization, entry lists and contracts. Entry lists took an object
  without them for one that has no filter and showed every entry
- Hash texts of up to 4 KiB with `node:crypto` in Node.js: a WebCrypto digest
  takes a round trip to the thread pool. The digests are the same
- Read a data key once for a page of an encrypted list, a path of its entries
  or an append, instead of once for each entry. A lock still stops the call at
  the next entry; a key removed meanwhile is noticed by the next call
- Write an encrypted file in portions of 4 MiB while it grows, instead of
  1 MiB: each portion waits for the disk three times. An append then holds up
  to 4 MiB of sealed bytes; overwrites keep portions of 1 MiB
- Wait less for the disk: an eviction and the cleanup of a received history
  flush their folder once, the bodies of a received page and the pages of the
  disk index are written and removed up to 16 at a time. A stopped process
  may leave more temporary files, so the disk index now removes them when it
  opens behind the journal or is built again
- Add the option `temporary` to `files.list`: a files implementation that
  writes under temporary names lists them with it
- Store a record as the canonical text of its state, which the write has
  already made for the checksum: its fields go in alphabetical order
- Leave a contract call undecided when a lock stops it while it reads a file,
  as when it reads a record, instead of noting it as failed
- Name the reason when a lookup in a list copy finds a damaged entry, ignore a
  service file whose whole name is `.json`, and drop the repeats of a grow-only
  set in an invalid state when it is merged
- Refuse an `update` over competing heads, or on a version without a value,
  with `ECONFLICT`: in an edit session opened on a conflict and with several
  `parents` it dropped every field it did not name, and could sign the result.
  `set` writes the whole value. A conflicted record view starts no edit, and
  edits made during a save that conflicts stay on the version it wrote
- Keep signed versions that people made apart as competing heads, under
  `snapshot` and `history`, whether both are signed or one. Each side refused
  the other with `EACCESS`, and the two devices stayed apart. A write signs only
  the version it makes: while heads compete, the metadata and the messages have
  `proofs`, a list of `{ heads, schema, deleted, proof }`, in place of `proof`.
  Two people who sign the same version are both named, and a key that is not
  accepted takes away its own signature alone. An unsigned version still cannot
  replace a signed one
- Open a storage whose last record has a signature that is no longer accepted,
  as after its key was withdrawn: `open()` failed with `EACCESS`. Reads of the
  record still do, and `validate()` names a record without an accepted
  signature, and a signed one of a collection that the schema lacks. A pull that
  brings the next version lists its refusal, where it stopped for good, and
  `evict` takes such a record away, so that the version can come. A signed write
  checks its own signature before it is stored, and a member can no longer end
  the signatures of others by naming the highest `serial` in his own; a write
  after the highest of an `authority` is `ELIMIT`
- Drop an old version for the one of the uplink when what the uplink sends was
  cut by retention above it and the same uplink had acknowledged the old one, or
  given it. A device that was away longer than `absence` brought it back as a
  conflict for everyone, and so it did with a resolved one. This holds beside an
  unsent edit, which stays, and after a connection that broke or a process that
  stopped between the pull and the push: `sync/<key>.json` lists what the uplink
  has had, up to 1,024 records, in the optional field `offered`. Signed versions
  still compete, and so does an edit whose answer from the uplink was lost
- Write the position of the uplink before the position that it acknowledged and
  before the end of a refusal, and find a reset again that a stop cut short. A
  stop between the two writes could hide that the node went back to a copy, and
  the device then dropped an edit that the node had lost
- Take the version of the uplink beside one's own in a versioned `snapshot`
  collection also when both do not fit in a page of 1 MiB. Each side refused
  the other, and neither showed a conflict
- List a refused record once for each session: one that a peer of
  `sync.exchange()` took left the list although the uplink had refused it. A
  dismissed push refusal stays in its file, out of the list, so that the
  record is not taken for one the uplink holds. A session that may not read a
  refused record leaves it in the list. Retention waits for a refused record no
  longer than `absence`, and not at all when the file of refusals is damaged
- Reject `sync.recover()` when the acknowledged position cannot be reset, and
  start that position anew when another node takes the place of the uplink: what
  the earlier node had acknowledged could count for the new one. A peer of
  `sync.exchange()` has a position of its own, also under the name of the uplink

## Local-first implementation

- Open a memory, Node filesystem or browser OPFS database through `open`.
  The browser keeps derived query indexes in IndexedDB. Node builds its
  indexes when first used.
- Hold one browser Web Lock per open root. Clients send commands to the
  Service Worker or designated tab. A restarted worker reopens durable state.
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
  once under protection, and sealing rereads only chunks that were not
  verified before a durable write.
- Browser fragments are written in place with sync access handles, through a
  dedicated I/O worker in a window or directly in a dedicated worker.
  Readers return lazy blobs, and `serveMedia` accepts a caller-owned reader.
- Binary drafts opened with `hash: 'tree'` seal with an RFC 6962 Merkle tree
  hash over 64 KiB leaves and power-of-two chunks. Sealed references, storage
  paths and grants include the hash algorithm. Check free space on demand with
  `storage.binary.estimate()`.
- Attach a selected Metacom connection to the open database. Replication
  checks scoped grants, handles ordinary remote reset and suspends on
  conflicting audit history. Revision histories move deepest first, each node
  once, in bounded batches with no total history limit. Binary transfers send
  requested ranges over one ordered Metacom stream.
- Use named keys, encrypted collections, record signatures, audit chains,
  calendar checkpoints and trusted contract execution when selected by the
  application. Trusted contract RPC requires explicit server authorization.
- The former Replica and emulation paths have been removed. Use a fresh root for the local-first on-disk format.
