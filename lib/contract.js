'use strict';

const { isIntegerInRange } = require('metautil');

const { codedError } = require('./format.js');
const { copyJson, digest, digestText, isDigest } = require('./format.js');
const { canonical } = require('./format.js');
const { isUuid, isRecordId } = require('./format.js');
const { createUuid, uuidFromDigest } = require('./format.js');

const { isLockError } = require('./keys.js');
const { checkAccess } = require('./permissions.js');
const { verifyEntryProof } = require('./periods.js');

const CONTRACT_DOMAIN = 'gs:contract:1';
const CONTRACT_ENTITY = 'contract';
const CONTRACT_TYPE = 'contract';
const CONTRACT_MAX_READS = 64;
const CONTRACT_MAX_BYTES = 1048576;
const CONTRACT_INTERNAL = Symbol('verified definition');
// Storage operations of a remote call: they fail with ELOCKED at once
// instead of waiting for unlock. Local callers use the storage itself
const IMMEDIATE = Symbol('immediate storage operations');
// The storage commits a call's result or failure only for this module,
// with no method or symbol to find on it: an application cannot add a
// call that never ran to a contract's list
const CONTRACT_COMMITS = new WeakMap();
const CONTRACT_LOCAL = new WeakMap();
const CONTRACT_REGISTRY = new Map();
const contractEncoder = new TextEncoder();

const checkDefinition = (name, version) => {
  if (typeof name !== 'string' || name === '') {
    throw new TypeError('Contract name must be a non-empty string');
  }
  if (typeof version !== 'string' && !Number.isSafeInteger(version)) {
    throw new TypeError('Contract version must be a string or an integer');
  }
};

// Canonical text within the size limit: callers copy and digest this text
const limitedText = (value, label) => {
  const text = canonical(value);
  const size = contractEncoder.encode(text).length;
  if (size <= CONTRACT_MAX_BYTES) return text;
  throw codedError('ELIMIT', `Contract ${label} is too large`);
};

const defineContract = async (procedure, options) => {
  if (typeof procedure !== 'function') {
    throw new TypeError('Contract procedure must be a function');
  }
  const { name, version } = options;
  checkDefinition(name, version);
  const source = Function.prototype.toString.call(procedure);
  const trust = copyJson(options.trust ?? null);
  const definition = { type: CONTRACT_TYPE, name, version, source, trust };
  const text = limitedText(definition, 'definition');
  const hash = await digestText(CONTRACT_DOMAIN, text);
  return { hash, definition };
};

const checkContractRead = async (access, resource, data) => {
  if (!access) return;
  if (!access.canRead) {
    access.assert('read', resource, data);
    return;
  }
  const allowed = await access.canRead(resource, data);
  access.signal?.throwIfAborted();
  if (!allowed) throw codedError('EACCESS', 'Contract read denied');
};

// A lock of the store during the call leaves the invocation undecided:
// only a lock error the storage raised, after the session of the call
// ended. The code alone proves nothing: a procedure can throw any code
const isUndecided = (storage, session, error) => {
  if (!isLockError(error)) return false;
  const current = storage.keys?.session;
  return current !== session || session?.signal.aborted === true;
};

// A failed call is an entry of the contract's list with its status
const commitFailure = async (storage, evidence, error) => {
  const status = error?.code === 'ECONFLICT' ? 'conflict' : 'failed';
  try {
    await CONTRACT_COMMITS.get(storage).failure({ ...evidence, status });
  } catch (failure) {
    const errors = [error, failure];
    const message = 'Contract failure entry failed';
    throw new AggregateError(errors, message, { cause: failure });
  }
};

const REFERENCE_KEYS = ['contract', 'target', 'invocation', 'revision'];

// The call's entry names what the reference names, with its result
const isInvocationOf = (entry, reference) => {
  const content = entry?.content;
  if (content === null || typeof content !== 'object') return false;
  if (content.status !== 'ok' || !isDigest(content.result)) return false;
  for (const key of REFERENCE_KEYS) {
    if (content[key] !== reference[key]) return false;
  }
  const named = reference.entry;
  return entry.seq === named?.seq && entry.hash === named.hash;
};

// The entry of a call and its proof by the newest closed period; pending
// until a period covers it
const invocationEvidence = async (storage, request) => {
  if (storage.periods === null) return null;
  const log = storage.invocations(request.contract);
  const entry = await log.find(request.invocation);
  const content = entry?.content;
  const isNamed =
    content?.status === 'ok' &&
    content.target === request.target &&
    content.revision === request.revision;
  if (!isNamed) return null;
  try {
    return { entry, proof: await log.prove(entry.seq) };
  } catch (error) {
    if (error?.code === 'ENOTFOUND') return { pending: true };
    throw error;
  }
};

class DataReader {
  #storage = null;
  #reads = new Map();
  #access = null;
  #signal = null;
  #closed = false;
  #active = 0;
  #maxReads = CONTRACT_MAX_READS;

  constructor(storage, options = {}) {
    this.#storage = options[IMMEDIATE] ?? storage;
    this.#maxReads = options.maxReads ?? CONTRACT_MAX_READS;
    if (!isIntegerInRange(this.#maxReads, 1, CONTRACT_MAX_READS)) {
      throw new RangeError('Invalid contract read limit');
    }
    this.#access = options.access ? checkAccess(options.access) : null;
    this.#signal = options.signal;
  }

  get observed() {
    return Array.from(this.#reads);
  }

  close() {
    this.#closed = true;
    return this.#active === 0;
  }

  #checkOpen() {
    if (this.#closed) throw codedError('ECLOSED', 'Contract reader closed');
  }

  async #read(id) {
    this.#checkOpen();
    if (!isRecordId(id)) throw new TypeError('Invalid contract record id');
    this.#signal?.throwIfAborted();
    const isKnown = this.#reads.has(id);
    if (!isKnown && this.#reads.size >= this.#maxReads) {
      throw codedError('ELIMIT', 'Contract read set limit');
    }
    if (!isKnown) this.#reads.set(id, undefined);
    this.#active++;
    try {
      const signal = this.#signal ?? undefined;
      const record = await this.#storage.readRecord(id, { signal });
      this.#signal?.throwIfAborted();
      this.#checkOpen();
      await checkContractRead(this.#access, record ?? { id }, record?.data);
      this.#checkOpen();
      const revision = record?.revision ?? null;
      const previous = this.#reads.get(id);
      if (previous !== undefined && previous !== revision) {
        throw codedError('ECONFLICT', 'Record changed during reading');
      }
      this.#reads.set(id, revision);
      return record;
    } finally {
      this.#active--;
    }
  }

  async get(id) {
    const record = await this.#read(id);
    return record ? copyJson(record.data) : null;
  }

  async entityOf(id) {
    const record = await this.#read(id);
    return record ? record.entity : null;
  }
}

class SmartContract {
  name = '';
  version = '';
  hash = '';
  #procedure = null;
  #storage = null;
  #access = null;

  constructor(token, hash, definition, procedure, storage, access) {
    if (token !== CONTRACT_INTERNAL) {
      throw codedError('EUNTRUSTED', 'Verified definition required');
    }
    this.#storage = storage;
    this.#access = access;
    this.name = definition.name;
    this.version = definition.version;
    this.hash = hash;
    this.#procedure = procedure;
    Object.freeze(this);
  }

  // The call's entry, proven with its content by a record the node signed
  // or the reader trusts (`issuer` as `verifyEntryProof` takes it), names
  // the reference and, given `output`, its result
  static async verifyEvidence(packet, reference, issuer, output) {
    const { entry, proof } = packet ?? {};
    if (!reference || !isInvocationOf(entry, reference)) return false;
    if (proof?.entity !== 'invocations') return false;
    if (proof.scope !== reference.contract) return false;
    if (output !== undefined) {
      const actual = await digest('gs:record:1', output);
      if (actual !== entry.content.result) return false;
    }
    const check = await verifyEntryProof(proof, { ...issuer, entry });
    return check.valid && check.proven === 'entry';
  }

  static async register(procedure, options) {
    const { hash } = await defineContract(procedure, options);
    CONTRACT_REGISTRY.set(hash, procedure);
    return hash;
  }

  static unregister(hash) {
    return CONTRACT_REGISTRY.delete(hash);
  }

  static async save(storage, procedure, options) {
    const { hash, definition } = await defineContract(procedure, options);
    const id = uuidFromDigest(hash);
    const existing = await storage.readRecord(id);
    if (existing) {
      await SmartContract.#verify(existing, hash);
    } else {
      await storage.saveImmutable(id, CONTRACT_ENTITY, definition);
    }
    const registry = CONTRACT_LOCAL.get(storage) ?? new Map();
    registry.set(hash, procedure);
    CONTRACT_LOCAL.set(storage, registry);
    return hash;
  }

  static async #verify(record, hash) {
    const { data } = record;
    const isRecord =
      record.entity === CONTRACT_ENTITY && record.strategy === 'immutable';
    const isObject = typeof data === 'object' && data !== null;
    if (!isRecord || !isObject || data.type !== CONTRACT_TYPE) {
      throw codedError('EINVALID', 'Not a smart contract record');
    }
    const { name, version, source } = data;
    if (typeof source !== 'string') {
      throw codedError('EINVALID', 'Invalid contract source');
    }
    checkDefinition(name, version);
    const actual = await digest(CONTRACT_DOMAIN, data);
    if (actual !== hash) {
      throw codedError('EINVALID', 'Contract definition hash mismatch');
    }
    return data;
  }

  static async #trusted(storage, hash, definition, loader) {
    const registered =
      CONTRACT_LOCAL.get(storage)?.get(hash) ?? CONTRACT_REGISTRY.get(hash);
    if (registered) return registered;
    if (!loader) throw codedError('EUNTRUSTED', 'Contract is not trusted');
    const procedure = await loader(copyJson(definition), hash);
    if (typeof procedure !== 'function') {
      throw codedError('EUNTRUSTED', 'Contract loader returned no function');
    }
    const loaded = await defineContract(procedure, definition);
    if (loaded.hash !== hash) {
      throw codedError('EUNTRUSTED', 'Loaded contract source differs');
    }
    return procedure;
  }

  static async load(storage, hash, options = {}) {
    if (!isDigest(hash)) throw new TypeError(`Invalid contract hash: ${hash}`);
    if (options.access) checkAccess(options.access);
    const operations = options[IMMEDIATE] ?? storage;
    const record = await operations.readRecord(uuidFromDigest(hash));
    if (!record) {
      throw codedError('ENOTFOUND', `Contract not found: ${hash}`);
    }
    await checkContractRead(options.access, record, record.data);
    const definition = await SmartContract.#verify(record, hash);
    const { loader } = options;
    const procedure = await SmartContract.#trusted(
      storage,
      hash,
      definition,
      loader,
    );
    return new SmartContract(
      CONTRACT_INTERNAL,
      hash,
      definition,
      procedure,
      storage,
      options.access,
    );
  }

  async #run(reader, input, context) {
    const { signal } = context;
    signal?.throwIfAborted();
    const result = await this.#procedure(reader, input, context);
    signal?.throwIfAborted();
    return limitedText(result, 'result');
  }

  async execute(storage, options) {
    const { target, input = null, signal = null } = options;
    if (!isRecordId(target)) throw new TypeError('Invalid target id');
    if (storage !== this.#storage) {
      throw codedError('EUNTRUSTED', 'Different contract store');
    }
    const inputText = limitedText(input, 'input');
    const invocation = createUuid();
    const contract = this.hash;
    const base = { contract, version: this.version, invocation, target };
    const access = this.#access ?? options.access;
    const operations = options[IMMEDIATE] ?? storage;
    const reader = new DataReader(storage, { ...options, access });
    const session = storage.keys?.session;
    try {
      if (access) await reader.entityOf(uuidFromDigest(contract));
      const current = await reader.entityOf(target);
      if (options.expected !== undefined) {
        const pair = reader.observed.find(([id]) => id === target);
        if (options.expected !== pair?.[1]) {
          throw codedError('ECONFLICT', 'Target revision changed');
        }
      }
      const entity = options.entity ?? current;
      if (!entity) throw new TypeError('Contract target entity is unknown');
      const context = { target, invocation, signal };
      const text = await this.#run(reader, JSON.parse(inputText), context);
      const result = JSON.parse(text);
      if (!reader.close()) {
        throw codedError('EBUSY', 'Pending contract reads');
      }
      const observed = reader.observed;
      const digested = await digestText('gs:record:1', text);
      const evidence = { ...base, observed, result: digested, status: 'ok' };
      const commit = {
        id: target,
        entity,
        data: result,
        observed,
        evidence,
        signal,
        access,
      };
      signal?.throwIfAborted();
      const commits = CONTRACT_COMMITS.get(operations);
      const { revision, entry } = await commits.result(commit);
      return { result, revision, entry, evidence };
    } catch (error) {
      if (!isUndecided(storage, session, error)) {
        await commitFailure(operations, base, error);
      }
      throw error;
    } finally {
      reader.close();
    }
  }
}

const INVOKE_KEYS = ['contract', 'target', 'expected', 'input'];

const checkRemoteRequest = (request, keys) => {
  if (
    !request ||
    typeof request !== 'object' ||
    Object.keys(request).some((key) => !keys.includes(key)) ||
    !isDigest(request.contract) ||
    !isRecordId(request.target)
  ) {
    throw codedError('EPROTOCOL', 'Invalid contract request');
  }
};

// What a remote call may reach. The host approves a local procedure and
// target on this connection: a record write grant alone never authorizes an
// invocation. `scoped` is the grant with that approval, and `readable` gives
// the target when both allow it. Storage is read and written through
// `immediate` operations, bounded by the call signal
const remoteScope = (operation, request, options) => {
  const { authorize, context, access, immediate, signal } = options;
  const { target, contract } = request;
  const allow = async (meta) => {
    access.signal.throwIfAborted();
    const { entity, scope } = meta;
    const subject = { operation, contract, target, entity, scope };
    const accepted = await authorize(subject, context, access);
    if (accepted !== true) {
      throw codedError('EACCESS', 'Contract access denied');
    }
    access.signal.throwIfAborted();
  };
  const scoped = {
    ...access,
    async canRead(meta, data) {
      // commitResult supplies the authoritative metadata for revalidation.
      const current = meta.sync ? meta : await immediate.metadata(meta.id);
      if (
        !current ||
        current.sync === 'local' ||
        current.revision !== meta.revision
      ) {
        return false;
      }
      return access.canRead(current, data);
    },
    // The approval may read any record, as a grant's own validator may
    hasValidator: true,
    async validate(meta, data, previous) {
      await access.validate(meta, data, previous);
      await allow(meta);
    },
  };
  const readable = async () => {
    signal.throwIfAborted();
    const record = await immediate.readRecord(target);
    const permitted = record
      ? await scoped.canRead(record, record.data)
      : false;
    if (!permitted) {
      throw codedError('EACCESS', 'Contract access denied');
    }
    await allow(record);
    return record;
  };
  return { scoped, readable };
};

const remoteInvoke = async (storage, request, options) => {
  checkRemoteRequest(request, INVOKE_KEYS);
  if (request.expected !== undefined && !isDigest(request.expected)) {
    throw codedError('EPROTOCOL', 'Invalid expected revision');
  }
  const { access, immediate, signal } = options;
  const { target, contract } = request;
  const { scoped, readable } = remoteScope('invoke', request, options);
  const record = await readable();
  access.assert('write', record, record.data);
  const operations = { access: scoped, [IMMEDIATE]: immediate };
  const program = await SmartContract.load(storage, contract, operations);
  const call = { ...request, ...operations, signal };
  const { revision, entry, evidence } = await program.execute(storage, call);
  const { invocation } = evidence;
  return { target, contract, invocation, revision, entry };
};

const remoteEvidence = async (storage, request, options) => {
  checkRemoteRequest(request, REFERENCE_KEYS);
  if (!isUuid(request.invocation) || !isDigest(request.revision)) {
    throw codedError('EPROTOCOL', 'Invalid invocation identity');
  }
  const { access, immediate } = options;
  const { target, contract, revision } = request;
  const { scoped, readable } = remoteScope('evidence', request, options);
  // The target is asked again after the evidence was read
  const checkTarget = async () => {
    const record = await readable();
    if (record.revision !== revision && !access.allowHistory(record)) {
      throw codedError('EACCESS', 'Historical evidence denied');
    }
  };
  await checkTarget();
  const receipt = await invocationEvidence(storage, request);
  if (!receipt) {
    throw codedError('EUNTRUSTED', 'Invocation evidence unavailable');
  }
  // The entry names every record the call read. The target is checked here
  // and the caller named the contract; the others need the caller's own read
  if (receipt.entry) {
    const named = [target, uuidFromDigest(contract)];
    for (const [id] of receipt.entry.content.observed) {
      if (named.includes(id)) continue;
      const seen = await immediate.readRecord(id);
      await checkContractRead(scoped, seen ?? { id }, seen?.data);
    }
  }
  await checkTarget();
  limitedText(receipt, 'evidence');
  return receipt;
};

module.exports = {
  CONTRACT_COMMITS,
  DataReader,
  SmartContract,
  remoteInvoke,
  remoteEvidence,
  checkContractRead,
};
