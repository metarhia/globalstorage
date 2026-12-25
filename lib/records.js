'use strict';

const { isPlainObject, deepFreeze, chunksOf } = require('metautil');
const { isIntegerInRange } = require('metautil');

const { digest, isRecordId, isDigest, isDigestList } = require('./format.js');
const { isEntityName, HEX } = require('./format.js');
const { codedError, isSortedDigests, digestText } = require('./format.js');
const { copyJson, isSegment, isJson, canonicalItem } = require('./format.js');
const { jsonCost, jsonStem, oldestKey, isNatural } = require('./format.js');
const { runAll, FILE_CHANGES } = require('./format.js');
const { validateNode, memoLoad, RevisionWalk } = require('./revisions.js');
const { validateVersion, compareDepth } = require('./revisions.js');
const { SYNC_POLICIES, hasVersions } = require('./schema.js');
const { readJsonState, writeJsonState } = require('./fsi-common.js');
const { isFilesGone } = require('./fsi-common.js');
const { sealText, openText, keyedDigest } = require('./crypto.js');
const { keyAccess } = require('./keys.js');
const { createHash } = require('./sha256-node.js');

const RECORD_FORMAT = 4;
const RECORDS_FOLDER = 'records';
const REVISIONS_FOLDER = 'revisions';
// Revision bodies an import received, until its commit moves them into
// `revisions/` or its failure or the next open removes them
const STAGING_FOLDER = 'staging';
// Staged nodes a publication moves per file system call: a replaced owner
// is fenced at the next chunk
const MOVE_CHUNK = 256;
const HEADER_PREFIX = '{"meta":';
const STATE_SEPARATOR = ',\n"state":';
const STRATEGIES = ['mutable', 'immutable', 'versioned'];
const RECORD_DOMAIN = 'gs:record:1';
const RECORD_SLOT_DOMAIN = 'gs:record:slot:1';
const BOUNDARY_DOMAIN = 'gs:revision:boundary:1';
const COUNTER_DOMAIN = 'gs:version:counter:1';
const COUNTER_FILE = 'counter.json';
const RECORD_KEY_DOMAIN = 'gs:record:ciphertext:1';
const NODE_KEY_DOMAIN = 'gs:revision:ciphertext:1';
const RECORD_SCAN_BATCH = 8;
// Kept per cached record: more than one full delta chain
const RECENT_NODES = 32;

const recordMetaOf = (fields) => {
  const signed = {};
  if (fields.proof !== undefined) signed.proof = copyJson(fields.proof);
  if (fields.proofs !== undefined) signed.proofs = copyJson(fields.proofs);
  return {
    id: fields.id,
    entity: fields.entity,
    scope: fields.scope,
    strategy: fields.strategy,
    schema: fields.schema ?? null,
    seq: fields.seq,
    deleted: fields.deleted,
    revision: fields.revision ?? '',
    heads: fields.heads?.slice() ?? [],
    sync: fields.sync,
    encrypted: fields.encrypted ?? null,
    ...signed,
    checksum: fields.checksum ?? '',
  };
};

// Without a round trip to WebCrypto, for the names of files and buckets
const textHash = (text) => createHash('sha256').update(text).digest('hex');

// The physical name of a record: 64 hex digits of a domain-separated SHA-256
// of the id. Only a valid id is hashed, because UTF-8 encoding would turn a
// lone surrogate into the replacement character and alias another id
const recordSlot = (id) => {
  if (!isRecordId(id)) throw new TypeError('Invalid record id');
  return textHash(`${RECORD_SLOT_DOMAIN}\n${id}`);
};

// A versioned record with competing heads has no single current value
const isConflicted = (meta) =>
  meta.strategy === 'versioned' && meta.heads.length > 1;

const recordFolder = (slot) => `${RECORDS_FOLDER}/${slot.slice(0, 2)}`;

const nodeFolder = (slot) => `${REVISIONS_FOLDER}/${slot.slice(0, 2)}/${slot}`;

// Flat names: an import's bodies and the list its publication moves
const stagedName = (stage, hash) => `${stage}.${hash}.json`;
const stagedList = (stage) => `${stage}.json`;

const recordHeader = (meta) => {
  const header = {};
  const keys = Object.keys(meta);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    if (key === 'checksum') continue;
    header[key] = meta[key];
  }
  return header;
};

// Record digests end with the state; its canonical text, when the caller
// already has it, is joined in instead of serializing the state again
const recordText = (fields, state, text = canonicalItem(state)) => {
  const items = fields.map((field) => canonicalItem(field));
  return `[${items.join(',')},${text}]`;
};

// `hash` is that of the collection, keyed when it is encrypted. Heads are
// digests of it already, so the revision over them needs no key
const logicalRevision = (meta, state, text, hash = digestText) => {
  const { id, entity, scope, strategy, schema, deleted, heads } = meta;
  if (strategy === 'versioned') return digest(RECORD_DOMAIN, [id, heads]);
  const identity = [id, entity, scope, strategy, schema, deleted];
  return hash(RECORD_DOMAIN, recordText(identity, state, text));
};

const recordChecksum = (meta, state, text) =>
  digestText(RECORD_DOMAIN, recordText([recordHeader(meta)], state, text));

// `text` is the canonical text of the state, the one its checksum covers
const serializeRecord = (meta, text) =>
  `${HEADER_PREFIX + JSON.stringify(meta) + STATE_SEPARATOR + text}}`;

const parseHeader = (text) => {
  const end = text.indexOf(STATE_SEPARATOR);
  const isHeader = text.startsWith(HEADER_PREFIX) && end > 0;
  if (!isHeader) throw codedError('ECORRUPT', 'Invalid record header');
  return JSON.parse(text.slice(HEADER_PREFIX.length, end));
};

const corrupted = (id, reason, cause) =>
  codedError('ECORRUPT', `Record ${id} is corrupted: ${reason}`, { cause });

const checkMeta = (meta, id) => {
  if (!isPlainObject(meta)) throw corrupted(id, 'metadata');
  if (meta.id !== id || !isRecordId(meta.id)) throw corrupted(id, 'identity');
  if (!isEntityName(meta.entity)) throw corrupted(id, 'entity');
  if (typeof meta.scope !== 'string' || !isJson(meta.scope)) {
    throw corrupted(id, 'scope');
  }
  if (!STRATEGIES.includes(meta.strategy)) throw corrupted(id, 'strategy');
  if (!isIntegerInRange(meta.seq, 1)) {
    throw corrupted(id, 'generation');
  }
  const schema = meta.schema;
  if (schema !== null && !isIntegerInRange(schema, 1)) {
    throw corrupted(id, 'schema');
  }
  if (typeof meta.deleted !== 'boolean' || !isDigest(meta.revision)) {
    throw corrupted(id, 'revision');
  }
  const { heads, sync, encrypted, checksum } = meta;
  if (
    !isSortedDigests(heads) ||
    (meta.strategy === 'versioned') !== !!heads.length
  ) {
    throw corrupted(id, 'heads');
  }
  const isHistory = sync === 'history' && meta.strategy !== 'versioned';
  if (!SYNC_POLICIES.includes(sync) || isHistory) {
    throw corrupted(id, 'policy');
  }
  if (encrypted !== null && !isSegment(encrypted)) {
    throw corrupted(id, 'encryption key');
  }
  if (meta.proof !== undefined && !isPlainObject(meta.proof)) {
    throw corrupted(id, 'signed proof');
  }
  if (meta.proofs !== undefined && !Array.isArray(meta.proofs)) {
    throw corrupted(id, 'signed proofs');
  }
  if (!isDigest(checksum)) throw corrupted(id, 'checksum');
};

const storedHeader = (slot, text) => {
  try {
    const meta = parseHeader(text);
    const id = meta?.id;
    if (!isRecordId(id) || recordSlot(id) !== slot) {
      throw corrupted(slot, 'identity');
    }
    checkMeta(meta, id);
    return { slot, meta, text };
  } catch (cause) {
    if (cause.code === 'ECORRUPT') throw cause;
    throw corrupted(slot, 'header', cause);
  }
};

const parseRecord = async (text, id) => {
  try {
    const envelope = JSON.parse(text);
    const { meta, state } = envelope;
    checkMeta(meta, id);
    const fields = Object.keys(envelope);
    const known = Object.keys(recordMetaOf(meta));
    if (
      fields.length !== 2 ||
      !Object.hasOwn(envelope, 'state') ||
      Object.keys(meta).length !== known.length
    ) {
      throw corrupted(id, 'envelope fields');
    }
    const stateText = canonicalItem(state);
    const expected = await recordChecksum(meta, state, stateText);
    if (expected !== meta.checksum) throw corrupted(id, 'checksum');
    return { meta, state, stateText };
  } catch (cause) {
    if (cause.code === 'ECORRUPT') throw cause;
    throw corrupted(id, 'envelope', cause);
  }
};

const recordContext = (meta, version) => ({
  domain: RECORD_KEY_DOMAIN,
  meta: recordHeader(meta),
  version,
});

const nodeContext = (identity, hash, key, version, schema) => ({
  domain: NODE_KEY_DOMAIN,
  id: identity.id,
  entity: identity.entity,
  scope: identity.scope,
  hash,
  key,
  version,
  schema,
});

const recordKeyError = (key, cause) =>
  codedError('EKEY', `Record encryption key ${key} is unavailable`, { cause });

// Record keys load without waiting for unlock: a locked store fails the
// read or write with ELOCKED, which its entry repeats after unlock
const loadRecordKey = async (access, id, version) => {
  try {
    const key = await access?.load(id, { version });
    if (key?.purpose !== 'data') throw recordKeyError(id);
    return key;
  } catch (cause) {
    if (cause.code === 'EKEY' || cause.code === 'ELOCKED') throw cause;
    throw recordKeyError(id, cause);
  }
};

// Files of one folder that go together, in no order: the last removal
// flushes the folder for all of them
const removeAll = async (names, remove) => {
  if (names.length === 0) return;
  const last = names.length - 1;
  const task = (name) => () => remove(name, { durable: false });
  await runAll(names.slice(0, last).map(task), FILE_CHANGES);
  await remove(names[last]);
};

// The keys one call needs, each read from its file once. Every use still asks
// the store, so a lock acts at once
const loadedKeys = (access) => {
  const loaded = new Map();
  return {
    load(id, { version }) {
      const name = `${version} ${id}`;
      let key = loaded.get(name);
      if (key === undefined) {
        key = access?.load(id, { version });
        loaded.set(name, key);
      }
      return key;
    },
    use: (key, task) => access.use(key, task),
  };
};

const sealRecordValue = (access, key, state, context) =>
  access.use(key, (named) => sealText(named.secretKey, state, context));

const openRecordValue = (access, key, frame, context) =>
  access.use(key, async (named) => {
    const { secretKey } = named;
    try {
      return await openText(secretKey, frame, context);
    } catch (cause) {
      throw corrupted(context.id ?? context.meta.id, 'encryption tag', cause);
    }
  });

// Always with the first version of the key: a rotation renames no revision,
// and replicas that hold the key name the same content alike
const keyedHash = (access, id) => async (domain, text) => {
  const key = await loadRecordKey(access, id, 1);
  return access.use(key, (named) => keyedDigest(named.secretKey, domain, text));
};

const checkRecordState = async (meta, state, text, hash) => {
  const { id, strategy, revision } = meta;
  if (strategy === 'versioned' && state !== null) {
    throw corrupted(id, 'versioned state');
  }
  if (strategy === 'mutable' && !isPlainObject(state)) {
    throw corrupted(id, 'mutable state');
  }
  const expected = await logicalRevision(meta, state, text, hash);
  if (expected !== revision) throw corrupted(id, 'revision digest');
};

// A created envelope, checked and ready for RecordFiles.write
const prepareRecord = (envelope) => {
  const { meta, state, text } = envelope;
  checkMeta(meta, meta.id);
  return {
    envelope: deepFreeze({ meta, state }),
    text: serializeRecord(meta, text),
  };
};

class RecordFiles {
  #files = null;
  #cache = new Map();
  // Node removals of records that revision imports watch, by slot: an
  // import that staged nodes across locks sees when any may have gone
  #watched = new Map();
  #cacheLimit = 0;
  #cacheBytes = 0;
  #compactions = 0;
  #byteLimit = 0;
  #access = null;
  #entities = null;
  #verifyRecord = null;

  constructor(files, options = {}) {
    this.#files = files;
    this.#cacheLimit = options.cacheEntries ?? 256;
    this.#byteLimit = options.cacheBytes ?? 8 * 1024 * 1024;
    this.#access = options.keys ? keyAccess(options.keys) : null;
    this.#entities = options.entities ?? null;
    this.#verifyRecord = options.verifyRecord ?? null;
    if (!isNatural(this.#cacheLimit) || !isNatural(this.#byteLimit)) {
      throw new RangeError('Invalid record cache configuration');
    }
  }

  #forget(id) {
    const entry = this.#cache.get(id);
    if (!entry) return;
    this.#cache.delete(id);
    this.#cacheBytes -= entry.bytes;
  }

  #remember(envelope, bytes) {
    const { id } = envelope.meta;
    const nodes = this.#cache.get(id)?.nodes ?? new Map();
    this.#forget(id);
    if (
      this.#cacheLimit === 0 ||
      envelope.meta.encrypted ||
      bytes > this.#byteLimit
    ) {
      return;
    }
    const entry = { envelope, bytes, head: null, nodes };
    for (const kept of nodes.values()) entry.bytes += kept.bytes;
    this.#cache.set(id, entry);
    this.#cacheBytes += entry.bytes;
    this.#trim();
  }

  #trim() {
    while (
      this.#cache.size > this.#cacheLimit ||
      this.#cacheBytes > this.#byteLimit
    ) {
      this.#forget(oldestKey(this.#cache));
    }
  }

  // A versioned head is content-addressed, so its rebuilt value is kept
  // with the cached envelope, frozen like it, and dropped with it
  async headValue(envelope, rebuild) {
    const entry = this.#cache.get(envelope.meta.id);
    if (entry?.envelope !== envelope) return rebuild();
    if (entry.head) return entry.head.value;
    const value = deepFreeze(await rebuild());
    const bytes = jsonCost(value);
    if (this.#cache.get(envelope.meta.id) !== entry || entry.head) return value;
    if (bytes > this.#byteLimit) return value;
    entry.head = { value };
    entry.bytes += bytes;
    this.#cacheBytes += bytes;
    this.#trim();
    return value;
  }

  // As readNode, but a node once read and checked stays with the cached
  // record through its writes: each edit replays much the same few nodes.
  // Encrypted records are never cached, and so neither are their nodes
  async recentNode(id, hash, record) {
    const entry = this.#cache.get(id);
    const known = entry?.nodes.get(hash);
    if (known) {
      entry.nodes.delete(hash);
      entry.nodes.set(hash, known);
      return known.node;
    }
    const node = await this.readNode(id, hash, record);
    if (node === null || !entry || this.#cache.get(id) !== entry) return node;
    const bytes = jsonCost(node);
    if (entry.bytes + bytes > this.#byteLimit) return node;
    if (entry.nodes.size === RECENT_NODES) {
      this.#dropNode(id, oldestKey(entry.nodes));
    }
    this.#dropNode(id, hash);
    entry.nodes.set(hash, { node: deepFreeze(node), bytes });
    entry.bytes += bytes;
    this.#cacheBytes += bytes;
    this.#trim();
    return node;
  }

  #dropNode(id, hash) {
    const entry = this.#cache.get(id);
    const kept = entry?.nodes.get(hash);
    if (!kept) return;
    entry.nodes.delete(hash);
    entry.bytes -= kept.bytes;
    this.#cacheBytes -= kept.bytes;
  }

  forget() {
    this.#cache.clear();
    this.#cacheBytes = 0;
  }

  #policy(entity) {
    return this.#entities?.get(entity)?.encrypt || null;
  }

  // What names the revisions of a collection. A plain digest beside a sealed
  // state would confirm a guess of it to a reader of the files
  #hashOf(entity) {
    const policy = this.#policy(entity);
    return policy ? keyedHash(this.#access, policy) : digestText;
  }

  // The identity of a record with the hash that names its revisions
  identityOf({ id, entity, scope }) {
    return { id, entity, scope, hash: this.#hashOf(entity) };
  }

  revisionOf(meta, state, text) {
    return logicalRevision(meta, state, text, this.#hashOf(meta.entity));
  }

  // A write knows its revision before sealing, so an unchanged one stops
  // early; the state's canonical text then goes on into the envelope
  async prepareRevision(fields, state) {
    const text = canonicalItem(state);
    const revision = await this.revisionOf(fields, state, text);
    return { revision, text };
  }

  // The collection's policy selects the node rules, never the node's shape
  #validateNode(hash, node, identity) {
    const entity = this.#entities?.get(identity.entity);
    const isVersion = entity !== undefined && hasVersions(entity);
    const validate = isVersion ? validateVersion : validateNode;
    return validate(hash, node, identity);
  }

  async read(id, stored) {
    if (!isRecordId(id)) return null;
    const cached = this.#cache.get(id);
    if (cached) {
      this.#cache.delete(id);
      this.#cache.set(id, cached);
      return cached.envelope;
    }
    let text = stored;
    if (text === undefined) {
      const slot = recordSlot(id);
      text = await this.#files.read(recordFolder(slot), `${slot}.json`);
    }
    const envelope = text === undefined ? null : await this.#open(text, id);
    if (envelope !== null) this.#remember(envelope, text.length * 2);
    return envelope;
  }

  // Recovery reads without keys: an encrypted record is checked up to its
  // envelope checksum and proof, and returned as meta only, without state.
  // With `isTrusted` the proof is left to the reads of the record
  async inspect(id, isTrusted = false) {
    if (!isRecordId(id)) return null;
    const slot = recordSlot(id);
    const text = await this.#files.read(recordFolder(slot), `${slot}.json`);
    return text === undefined ? null : this.#open(text, id, true, isTrusted);
  }

  // The record with its state and all signatures it has, none of them checked:
  // enough to take it away, and for nothing else
  async unverified(id) {
    const cached = this.#cache.get(id);
    if (cached) return cached.envelope;
    const slot = recordSlot(id);
    const text = await this.#files.read(recordFolder(slot), `${slot}.json`);
    return text === undefined ? null : this.#open(text, id, false, true);
  }

  // The current metadata alone, without keys: from memory when the record
  // is cached, else from its checked file
  async meta(id) {
    let envelope = this.#cache.get(id)?.envelope;
    envelope ??= await this.inspect(id);
    return envelope?.meta ?? null;
  }

  async #open(text, id, isInspection = false, isTrusted = false) {
    const verify = isTrusted ? null : this.#verifyRecord;
    // With the signatures that count: the check leaves out the others
    const signedMeta = async (meta) => (verify ? verify({ meta }) : meta);
    const parsed = await parseRecord(text, id);
    const { meta, state } = parsed;
    const policy = this.#policy(meta.entity);
    if (policy !== meta.encrypted) throw corrupted(id, 'encryption policy');
    let value = state;
    let { stateText } = parsed;
    if (policy) {
      if (
        !isIntegerInRange(state?.version, 1) ||
        typeof state.frame !== 'string' ||
        Object.keys(state).length !== 2
      ) {
        throw corrupted(id, 'encrypted body');
      }
      if (isInspection) {
        return deepFreeze({ meta: await signedMeta(meta) });
      }
      const { version, frame } = state;
      const access = this.#access;
      const key = await loadRecordKey(access, policy, version);
      const context = recordContext(meta, version);
      value = await openRecordValue(access, key, frame, context);
      stateText = undefined;
    }
    await checkRecordState(meta, value, stateText, this.#hashOf(meta.entity));
    return deepFreeze({ meta: await signedMeta(meta), state: value });
  }

  async createEnvelope(fields, state, text = canonicalItem(state)) {
    const meta = recordMetaOf(fields);
    const value = JSON.parse(text);
    meta.revision ||= await this.revisionOf(meta, value, text);
    meta.encrypted = this.#policy(meta.entity);
    let stored = value;
    let storedText = text;
    if (meta.encrypted) {
      const access = this.#access;
      const key = await loadRecordKey(access, meta.encrypted);
      const { version } = key;
      const context = recordContext(meta, version);
      const frame = await sealRecordValue(access, key, value, context);
      stored = { version, frame };
      storedText = canonicalItem(stored);
    }
    meta.checksum = await recordChecksum(meta, stored, storedText);
    return { meta, state: value, text: storedText };
  }

  async write({ envelope, text }) {
    const { id } = envelope.meta;
    const slot = recordSlot(id);
    const folder = recordFolder(slot);
    await this.#files.write(folder, `${slot}.json`, text);
    this.#remember(envelope, text.length * 2);
  }

  // An evicted record leaves no header to compare, so its watchers count
  // the eviction as a removal: an absent record created and evicted
  // meanwhile is not the absent record they saw
  async evict(id) {
    const slot = recordSlot(id);
    const watched = this.#watched.get(slot);
    if (watched) watched.removals++;
    await this.#files.remove(recordFolder(slot), `${slot}.json`);
    this.#forget(id);
  }

  async boundaries(id) {
    const folder = nodeFolder(recordSlot(id));
    const stored = await readJsonState(this.#files, folder, 'boundaries.json');
    if (stored === undefined) return [];
    const { parents, checksum } = stored;
    if (!isDigestList(parents)) {
      throw corrupted(id, 'invalid compaction boundaries');
    }
    const expected = await digest(BOUNDARY_DOMAIN, [id, parents]);
    if (checksum !== expected) {
      throw corrupted(id, 'invalid compaction boundaries');
    }
    return parents;
  }

  async saveBoundaries(id, parents) {
    const checksum = await digest(BOUNDARY_DOMAIN, [id, parents]);
    const folder = nodeFolder(recordSlot(id));
    const state = { parents, checksum };
    await writeJsonState(this.#files, folder, 'boundaries.json', state);
  }

  // The highest dot counter this replica issued for a versioned record. It
  // sits beside the nodes and outlives eviction, purging and compaction
  async counter(id, replica) {
    const folder = nodeFolder(recordSlot(id));
    const stored = await readJsonState(this.#files, folder, COUNTER_FILE);
    if (stored === undefined || stored.replica !== replica) return 0;
    const { counter, checksum } = stored;
    if (!isIntegerInRange(counter, 1)) {
      throw corrupted(id, 'invalid version counter');
    }
    const expected = await digest(COUNTER_DOMAIN, [id, replica, counter]);
    if (checksum !== expected) throw corrupted(id, 'invalid version counter');
    return counter;
  }

  async saveCounter(id, replica, counter) {
    const checksum = await digest(COUNTER_DOMAIN, [id, replica, counter]);
    const folder = nodeFolder(recordSlot(id));
    const state = { replica, counter, checksum };
    await writeJsonState(this.#files, folder, COUNTER_FILE, state);
  }

  // In no order: until the next commit the frontier names the eviction, and
  // an open repeats a purge cut short. The last removal flushes the folder
  // for all of them
  async purgeNodes(id) {
    const hashes = await this.listNodes(id);
    const options = { durable: false };
    const remove = (hash) => () => this.removeNode(id, hash, options);
    await runAll(hashes.map(remove), FILE_CHANGES);
    await this.#files.remove(nodeFolder(recordSlot(id)), 'boundaries.json');
  }

  async readNode(id, hash, record) {
    const entry = await this.readNodeEntry(id, hash, record);
    return entry?.node ?? null;
  }

  // A node with the time this replica first stored it: local metadata
  // outside the hash and the seal. A missing or invalid time is unknown
  async readNodeEntry(id, hash, record) {
    if (!isRecordId(id) || !isDigest(hash)) return null;
    const folder = nodeFolder(recordSlot(id));
    const text = await this.#files.read(folder, `${hash}.json`);
    if (text === undefined) return null;
    return this.#openNode(id, hash, text, record);
  }

  // Stored text opens the same in `revisions/` and in staging: it is bound
  // to the record and the hash, not to its path
  async #openNode(id, hash, text, record) {
    const meta = record ?? (await this.read(id))?.meta;
    if (!meta) return null;
    const { entity, scope } = meta;
    const identity = this.identityOf({ id, entity, scope });
    const policy = this.#policy(identity.entity);
    try {
      const stored = JSON.parse(text);
      if (!isPlainObject(stored)) throw corrupted(id, `revision ${hash}`);
      const hasTime = Object.hasOwn(stored, 'time');
      const size = Object.keys(stored).length - Number(hasTime);
      const time = isNatural(stored.time) ? stored.time : null;
      let node = stored.node;
      if (!policy && (size !== 1 || !Object.hasOwn(stored, 'node'))) {
        throw corrupted(id, `revision ${hash}`);
      }
      if (policy) {
        const { version, schema, frame } = stored;
        if (
          typeof frame !== 'string' ||
          !isIntegerInRange(version, 1) ||
          size !== 3
        ) {
          throw corrupted(id, 'encrypted revision');
        }
        const access = this.#access;
        const key = await loadRecordKey(access, policy, version);
        const context = nodeContext(identity, hash, policy, version, schema);
        node = await openRecordValue(access, key, frame, context);
      }
      await this.#validateNode(hash, node, identity);
      return { node, time };
    } catch (cause) {
      const { code } = cause;
      if (code === 'EKEY' || code === 'ECORRUPT' || code === 'ELOCKED') {
        throw cause;
      }
      throw corrupted(id, `revision ${hash}`, cause);
    }
  }

  // The stored text of a node, sealed when its collection is encrypted.
  // Commits seal before publication, so no key is used inside a boundary
  async sealNode(id, hash, node, record) {
    const meta = record ?? (await this.read(id))?.meta;
    if (!meta) throw corrupted(id, 'missing revision owner');
    const { entity, scope } = meta;
    const identity = this.identityOf({ id, entity, scope });
    await this.#validateNode(hash, node, identity);
    const policy = this.#policy(identity.entity);
    const time = Date.now();
    if (!policy) return JSON.stringify({ node, time });
    const access = this.#access;
    const key = await loadRecordKey(access, policy);
    const { version } = key;
    const { schema } = node;
    const context = nodeContext(identity, hash, policy, version, schema);
    const frame = await sealRecordValue(access, key, node, context);
    return JSON.stringify({ version, schema, frame, time });
  }

  writeSealedNode(id, hash, text) {
    const folder = nodeFolder(recordSlot(id));
    return this.#files.write(folder, `${hash}.json`, text);
  }

  // Staging belongs to one import, named by `stage`: only that import reads
  // it, and every other reader sees `revisions/` alone
  stageNode(stage, hash, text) {
    return this.#files.write(STAGING_FOLDER, stagedName(stage, hash), text);
  }

  async readStagedNode(stage, id, hash, record) {
    const entry = await this.#readStagedEntry(stage, id, hash, record);
    return entry?.node ?? null;
  }

  async #readStagedEntry(stage, id, hash, record) {
    if (!isRecordId(id) || !isDigest(hash)) return null;
    const name = stagedName(stage, hash);
    const text = await this.#files.read(STAGING_FOLDER, name);
    if (text === undefined) return null;
    return this.#openNode(id, hash, text, record);
  }

  // The list names the nodes a publication moves, before any move: a
  // commit cut short of its record write removes exactly them
  writeStagedList(stage, id, added) {
    const list = { id, added };
    return writeJsonState(this.#files, STAGING_FOLDER, stagedList(stage), list);
  }

  async readStagedList(stage, id) {
    const name = stagedList(stage);
    const list = await readJsonState(this.#files, STAGING_FOLDER, name);
    const isList =
      isPlainObject(list) && list.id === id && isDigestList(list.added);
    if (!isList) throw codedError('ECORRUPT', 'Invalid publication frontier');
    return list.added;
  }

  // Staged texts move unchanged, with their seal and first-stored time, a
  // chunk at a time; each chunk settles before the next one starts
  async publishStaged(stage, id, hashes) {
    const folder = nodeFolder(recordSlot(id));
    for (const chunk of chunksOf(hashes, MOVE_CHUNK)) {
      const names = chunk.map((hash) => [
        stagedName(stage, hash),
        `${hash}.json`,
      ]);
      try {
        await this.#files.move(STAGING_FOLDER, folder, names);
      } catch (error) {
        if (error?.code !== 'ENOTFOUND') throw error;
        throw corrupted(id, 'staged revision', error);
      }
    }
  }

  // Removes the import's bodies, and its list once the frontier no longer
  // needs it
  async dropStaged(stage, withList) {
    const names = await this.#files.list(STAGING_FOLDER);
    const prefix = `${stage}.`;
    const list = stagedList(stage);
    const own = names.filter(
      (name) => name.startsWith(prefix) && (withList || name !== list),
    );
    await removeAll(own, (name, options) =>
      this.#files.remove(STAGING_FOLDER, name, options),
    );
  }

  dropStagedList(stage) {
    return this.#files.remove(STAGING_FOLDER, stagedList(stage));
  }

  // Every staged file but the list an interrupted publication still needs,
  // with the temporary files of writes a crash cut short, which `list` hides.
  // Best effort: a file that stays is reported and swept by the next open,
  // but a replaced owner or closed files stop it
  async sweepStaging(stage) {
    const failures = [];
    const attempt = async (operation) => {
      try {
        return await operation();
      } catch (error) {
        if (isFilesGone(error)) throw error;
        failures.push(error);
        return [];
      }
    };
    const entries = await attempt(() => this.#files.measure(STAGING_FOLDER));
    const kept = stage === null ? null : stagedList(stage);
    const names = [];
    for (const { name, kind } of entries) {
      if (kind === 'file' && name !== kept) names.push(name);
    }
    await removeAll(names, (name, options) =>
      attempt(() => this.#files.remove(STAGING_FOLDER, name, options)),
    );
    return failures;
  }

  // Grows with each compaction of any record: who read revisions of several
  // records sees that some of them may be gone
  get compactions() {
    return this.#compactions;
  }

  // Writes a compaction inside one boundary. Boundaries come first, so
  // every node to remove is already below a cut; removals then go parents
  // first, so a cut short leaves a chain still reachable from a cut, which
  // the next plan over the history `beyond` cuts removes. Null saves no cuts
  async compactNodes(id, { boundaries, remove, pruned }) {
    this.#compactions++;
    await this.#files.protect(async () => {
      if (boundaries !== null) await this.saveBoundaries(id, boundaries);
      for (let i = remove.length - 1; i >= 0; i--) {
        await this.removeNode(id, remove[i]);
      }
      if (pruned !== null) await this.saveBoundaries(id, pruned);
    });
  }

  async removeNode(id, hash, options) {
    if (!isRecordId(id) || !isDigest(hash)) return;
    const slot = recordSlot(id);
    const watched = this.#watched.get(slot);
    if (watched) watched.removals++;
    this.#dropNode(id, hash);
    await this.#files.remove(nodeFolder(slot), `${hash}.json`, options);
  }

  // Counts node removals and evictions of the record until every watcher
  // unwatches it; a counter, not a lock. Returns the count so far
  watch(id) {
    const slot = recordSlot(id);
    let watched = this.#watched.get(slot);
    if (!watched) {
      watched = { watchers: 0, removals: 0 };
      this.#watched.set(slot, watched);
    }
    watched.watchers++;
    return watched.removals;
  }

  unwatch(id) {
    const slot = recordSlot(id);
    const watched = this.#watched.get(slot);
    if (!watched) return;
    watched.watchers--;
    if (watched.watchers === 0) this.#watched.delete(slot);
  }

  // Changes whenever a node of a watched record may have been removed or
  // the record evicted
  removals(id) {
    return this.#watched.get(recordSlot(id))?.removals ?? 0;
  }

  // Under a record lock, a watched id changes position on publication,
  // eviction or removal of a revision. A repeated revision alone cannot
  // distinguish an evicted record from a new copy.
  async position(id) {
    const meta = await this.meta(id);
    return `${meta?.seq ?? 0}:${this.removals(id)}`;
  }

  // Loads the record's stored nodes, each of them once while it is cached
  loader(id, meta) {
    return memoLoad((hash) => this.readNode(id, hash, meta));
  }

  // The same for a write, through the nodes kept from the writes before it
  recentLoader(id, meta) {
    return memoLoad((hash) => this.recentNode(id, hash, meta));
  }

  async hasNode(id, hash) {
    const folder = nodeFolder(recordSlot(id));
    const text = await this.#files.read(folder, `${hash}.json`);
    return text !== undefined;
  }

  async listNodes(id) {
    if (!isRecordId(id)) return [];
    const names = await this.#files.list(nodeFolder(recordSlot(id)));
    const hashes = [];
    for (let i = 0; i < names.length; i++) {
      const hash = jsonStem(names[i]);
      if (isDigest(hash)) hashes.push(hash);
    }
    return hashes;
  }

  // Whether every target is one of the record's heads or their ancestor.
  // The walk ends below the shallowest target, not at the oldest revision
  async reaches(meta, targets, load = undefined) {
    const read = load ?? this.loader(meta.id, meta);
    const pending = new Set(targets);
    let lowest = Infinity;
    for (const hash of pending) {
      const node = await read(hash);
      if (!node) return false;
      lowest = Math.min(lowest, node.depth);
    }
    const cuts = new Set(await this.boundaries(meta.id));
    const walk = new RevisionWalk(read, cuts);
    await walk.pushAll(meta.heads);
    while (pending.size > 0 && walk.size > 0 && walk.top.depth >= lowest) {
      pending.delete((await walk.next()).hash);
    }
    return pending.size === 0;
  }

  // The whole ancestry of the record's heads, children first, with parents
  // that are not stored; for compaction and history descriptions. A keyframe
  // unlinked from its parent has none and names it in `unlinked`
  // With `beyond`, the order also holds the stored nodes below the cuts: a
  // compaction cut short, or a base an import cut, leaves them, and only a
  // plan that sees them can keep or remove them. Their absent parents are
  // not missing, since no head needs them. With `staged`, the history is as it
  // will be once an import published those bodies with their boundaries
  async history(id, options = {}) {
    const { beyond = false, staged = null } = options;
    const meta = (await this.read(id))?.meta;
    const stored = await this.boundaries(id);
    const cuts = new Set(staged?.boundaries ?? stored);
    const fresh = new Set(staged?.hashes);
    const times = new Map();
    const read = memoLoad(async (hash) => {
      const entry = fresh.has(hash)
        ? await this.#readStagedEntry(staged.stage, id, hash, meta)
        : await this.readNodeEntry(id, hash, meta);
      if (entry) times.set(hash, entry.time);
      return entry?.node ?? null;
    });
    const order = [];
    const visit = ({ hash, node, unlinked }, isBeyond = false) => {
      const { kind, depth } = node;
      const parents = unlinked === null ? node.parents : [];
      const clock = node.clock ?? null;
      const time = times.get(hash) ?? null;
      const local = { unlinked, clock, time, beyond: isBeyond };
      order.push({ hash, kind, parents, depth, ...local });
    };
    const walk = new RevisionWalk(read, cuts);
    const missing = new Set(await walk.pushAll(meta?.heads ?? []));
    while (walk.size > 0) {
      const step = await walk.next();
      visit(step);
      for (const parent of step.missing) missing.add(parent);
    }
    if (!beyond || cuts.size === 0) return { order, missing, cuts };
    const listed = new Set(order.map(({ hash }) => hash));
    const below = new RevisionWalk(read);
    await below.pushAll(cuts);
    while (below.size > 0) {
      const step = await below.next();
      if (!listed.has(step.hash)) visit(step, true);
    }
    order.sort((a, b) => compareDepth(b, a));
    return { order, missing, cuts };
  }

  // The header of one record as `scan` gives it with text, without keys and
  // the state's checks; null when no record has the id
  async header(id) {
    const slot = recordSlot(id);
    const cached = this.#cache.get(id);
    if (cached) return { slot, meta: cached.envelope.meta, text: undefined };
    const text = await this.#files.read(recordFolder(slot), `${slot}.json`);
    return text === undefined ? null : storedHeader(slot, text);
  }

  // Header-only scan in slot order, strictly after the slot `after`. Every
  // file must hold the record its name is the slot of
  async *scan(after = '', withText = false) {
    const start = after.slice(0, 2);
    for (let i = 0; i < HEX.length; i++) {
      const shard = HEX[i];
      if (shard < start) continue;
      const folder = `${RECORDS_FOLDER}/${shard}`;
      const { names, read } = await this.#files.readFolder(folder);
      names.sort();
      for (const batch of chunksOf(names, RECORD_SCAN_BATCH)) {
        const page = batch.filter((name) => {
          const slot = jsonStem(name);
          return isDigest(slot) && slot.startsWith(shard) && slot > after;
        });
        const texts = await Promise.all(page.map(read));
        for (let k = 0; k < page.length; k++) {
          const text = texts[k];
          if (text === undefined) continue;
          const slot = jsonStem(page[k]);
          const header = storedHeader(slot, text);
          yield withText ? header : { slot, meta: header.meta };
        }
      }
    }
  }
}

module.exports = {
  RECORD_FORMAT,
  RECORDS_FOLDER,
  textHash,
  recordSlot,
  loadRecordKey,
  loadedKeys,
  RecordFiles,
  prepareRecord,
  logicalRevision,
  isConflicted,
};
