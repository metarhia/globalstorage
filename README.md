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
