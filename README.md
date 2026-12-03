# GlobalStorage

[![NPM Version](https://badge.fury.io/js/globalstorage.svg)](https://badge.fury.io/js/globalstorage)
[![NPM Downloads/Month](https://img.shields.io/npm/dm/globalstorage.svg)](https://www.npmjs.com/package/globalstorage)
[![NPM Downloads](https://img.shields.io/npm/dt/globalstorage.svg)](https://www.npmjs.com/package/globalstorage)

## The Concept

📦 `globalstorage` is a modular distributed database for JavaScript and the Web—featuring blockchain integrity, local-first sync, CRDTs, and smart contracts.

### Key Features

- **Distributed architecture** with global unique IDs and deterministic replication
- **Blockchain log** for tamper-proof operation history
- **JavaScript Smart Contracts** executed within your app
- **CRDT synchronization** for offline-first and P2P support
- **Local-first storage**: supports `fs`, `IndexedDB`, and `OPFS`
- **Metaschema-driven domain modeling** for validation and sync
- **CAS operations** for consistency and concurrency safety
- **Web-ready**: works in Web browsers and Node.js runtime
- **Secure transport** via `metacom` protocol and WebSocket
- **Crypto support**: RSA, SHA-256, and more
- **Built-in integration** with [Impress Application Server](https://github.com/metarhia/impress)

### Install

Requires **Node.js 22+**.

```bash
npm install globalstorage
```

### Usage

- **Node.js** loads the CommonJS entry `globalstorage.js`.
- **Browser** exports `globalstorage.mjs` (ESM).
- **TypeScript** types for development are maintained in [`globalstorage.d.ts`](./globalstorage.d.ts).

### CRDT

Records are synchronized with delta-state CRDT: a delta is a part of a
record state, and `merge(state, delta)` joins them. For CRDT values the join
is idempotent, commutative, and associative, so replicas reach the same state
when they receive the same deltas, repeated or in any order. A full state is a
delta too.

| Value    | Shape                                        | Join                       | `materialize`           |
| -------- | -------------------------------------------- | -------------------------- | ----------------------- |
| Register | `{ $lww: { value, time, replica } }`         | later `time`, then replica | `value`, `null` removes |
| Counter  | `{ $counter: { inc: { r1: 3 }, dec: { } } }` | maximum for each replica   | sum of `inc` - `dec`    |
| Set      | `[1, 'a', true]` primitives                  | sorted union               | array                   |
| Map      | `{ key: value }` of values above             | join for each key          | object                  |

Plain values outside CRDT shapes follow merge patch rules: the delta replaces
them and `undefined` removes a key. They never replace a register or counter.

```js
const { assign, increment, merge, materialize, diff } = globalStorage;

const stamp = { time: Date.now(), replica: 'r1' };
let state = merge({}, assign({ title: 'Hello' }, stamp));
const previous = state;
state = merge(state, increment(state, ['likes'], 1, 'r1'));
materialize(state); // { title: 'Hello', likes: 1 }
diff(previous, state); // { likes: { $counter: { inc: { r1: 1 }, dec: {} } } }
```

| Function                                  | Result                                       |
| ----------------------------------------- | -------------------------------------------- |
| `merge(state, delta)`                     | Joined state, `state` itself when unchanged  |
| `apply(state, deltas)`                    | State after merging deltas in order          |
| `diff(source, target)`                    | Delta of what `target` adds to `source`      |
| `materialize(state)`                      | Plain JSON value of a state                  |
| `assign(fields, { time, replica })`       | Delta with a register for each field         |
| `increment(state, path, amount, replica)` | Delta raising this replica's counter entry   |
| `latestTime(state)`                       | Latest register time, for a hybrid clock     |
| `isDelta(value)`                          | Whether a value from network is a CRDT delta |

### Replica

Open a replica with a filesystem path on Node.js or an origin-private
filesystem path in a browser worker. Each root has one writer. Give a new
installation its own root. A root written in the previous replica-log format
needs a separate export and import workflow.

```js
const replica = await new Replica({ path: './data' }).open();
const scope = 'workspace-1';
await replica.assign('note', 'note-12', { title: 'Meeting notes' }, { scope });
const note = await replica.read('note-12');
const page = await replica.query({ entity: 'note', scope });
await replica.close();
```

Mutations resolve after commit and emit a `change` event with the affected
views, local generation, and origin. Use `mutate` to commit related records
together. Use `expectedRevision` for a conditional update at this writer.
A mutation batch also accepts an abort signal and a final authorization callback
that must complete before the durable intent is published.
`read` returns the materialized value and revision metadata, and `state`
returns the canonical CRDT state. Register values support JSON strings, finite
numbers, booleans, null, arrays, and plain objects. A null LWW value removes
the corresponding field from the materialized view.

The `strategy(entity)` option selects mutable, immutable, or versioned state.
Versioned resources retain immutable revisions with predecessor IDs and expose
current heads. A reconciliation revision can explicitly name multiple parents.
Revision hashes identify canonical state. Use a synchronization policy or
independent signature when authority matters.

Records are sharded JSON files. Rebuildable indexes narrow queries by scope
and entity, and a bounded recovery intent makes interrupted commits
recoverable. The default lazy mode loads record bodies as needed. Eager mode
preloads the initial cache. Node uses flushed staged files and atomic
replacements on supported local filesystems. Browser durability follows
completed OPFS writes and its platform guarantees.

Field filters support scalar equality, inequality, range, and existence.
Sorting uses a record-ID tie-breaker and orders null and missing values after
other scalar values. Pages represent the current committed data at each read.
A changing record can move between pages. Pass an authorization callback
before using queries to answer remote callers.

### Binary resources

Start a local recording with `beginBinary` and append bytes with
`appendBinary`. To receive a file, supply its verified manifest at begin,
write verified chunks by index, and use `resumeBinary` to recheck progress.
`publishBinary` seals the bytes and commits a logical reference in a record.
Authorized reads and manifest requests use the record ID. For a versioned
file, provide the desired immutable revision ID.

Finalized bytes are native files shared by identical content inside a
namespace. Transfer chunks use SHA-256. Whole-file identifiers use a
SHA-256 Merkle tree with fixed 1 MiB leaves, so identifiers are independent
of the transfer chunk size. Manifests live in bounded sidecars. The
maximum file size is 64 GiB. A browser service worker can attach a dedicated
worker to write the same OPFS partial file through exclusive sync access
handles. When the helper is unavailable, completed writable streams provide
the durability boundary and the browser may stage a copy on each flush.
Disk space and throughput depend on the browser and filesystem.

### Sync over Metacom

`SyncService` serves one replica over an existing Metacom unit.
`Uplink` uses one active connection for that replica. Supply an access
callback that returns a policy version and per-direction authorizers for
each verified counterparty. Outbound and inbound policies can encode and
decode protected records. Application code owns proof verification, E2EE,
identity, resource selection, and revocation.

```js
const service = new SyncService(replica, { unit: 'sync', access });
const uplink = new Uplink(replica, metacom, {
  unit: 'sync',
  endpoint: verifiedEndpoint,
  access: accessForUplink,
});
uplink.start();
```

Records begin locally eligible for local reads only. An application sets
`sync: true` when its local rules allow replication. The record must also pass
the current link's selection and authorization policy to leave the
installation. A new connection, changed selection, or a cursor outside the
recent cache reconciles authorized CRDT state in bounded pages. Each push is
acknowledged after durable acceptance. The `changed` event carries a hint
for authorized records, while pulls use opaque connection-local cursors. In
Replica options, `recent` bounds the recent-state cache. It accepts up to
16 segments, up to 2 MiB per segment, and a maximum age of 24 hours. The
defaults are 16 segments, 2 MiB and 10 minutes. Setting a limit to zero
uses materialized state reconciliation for missed changes.

### Ideal For

- Local-first apps
- Real-time collaboration tools
- P2P distributed systems
- Full-stack JavaScript projects
- Blockchain-based data pipelines

### Additional features

- Built-in database engine will minimize interprocess communication to access data
- Minimize data transformations: all data should be stored, transmitted, handled and placed in RAM in the same format
- Maximum memory usage, read-ahead and lazy-write, minimizing data conversion
- Using metadata everywhere, special declarative format for subject domein representation (including fields, relations, and indices), memory structures, GUI, API, etc.
- The same API for client-side runtime and server-side runtime:
  - server-side storage engine
  - client-side storage engine (multiple implementations for different platforms including mobile, desktop and browser)
  - sharding for distributed storage of large data amounts, geo-distribution, save backup copies, access load balancing
  - allows user to exchange data in P2P mode
- Synchronization between client and server in realtime (close to realtime) and in lazy mode
- Offline-first approach: applications can work in online and offline (with locally stored data)
- Bidirectional data sync with CRDT and hierarchical versioning like git have
- Global data structures unification for applications working with [Metarhia](https://github.com/metarhia/Metarhia) technological stack and [Impress](https://github.com/metarhia/impress) application server
- Ability to work with non-unified data structures (custom schemas), specific to certain subject domain
- Data structures have global distributed identification system, so data can be inserted anywhere and will not bring ID conflicts
- Data reliability is provided by distributed storage facilities, so each data structure should have master server and multiple backup and cache servers; using those servers globalstorage supports addressing, versioning and branching

## Contributors

See GitHub for full [contributors list](https://github.com/metarhia/globalstorage/graphs/contributors)
