'use strict';

const { codedError } = require('./format.js');
const { copyJson, digest, digestText, isDigest } = require('./format.js');
const { canonical } = require('./format.js');
const { isUuid, isRecordId } = require('./format.js');
const { createUuid, uuidFromDigest } = require('./format.js');

const { verify } = require('./crypto.js');
const { isLockError } = require('./keys.js');
const { verifyProof, INVOCATION_DOMAIN } = require('./checkpoints.js');

const CONTRACT_DOMAIN = 'gs:contract:1';
const CONTRACT_ENTITY = 'contract';
const CONTRACT_TYPE = 'contract';
const CONTRACT_MAX_READS = 64;
const CONTRACT_MAX_BYTES = 1048576;
const CONTRACT_INTERNAL = Symbol('verified definition');
// Storage operations of a remote call: they fail with ELOCKED at once
// instead of waiting for unlock. Local callers use the storage itself
const IMMEDIATE = Symbol('immediate storage operations');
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

const auditFailure = async (storage, evidence, error) => {
  if (!storage.audit) return;
  const status = error?.code === 'ECONFLICT' ? 'conflict' : 'failed';
  const timestamp = Date.now();
  try {
    await storage.audit({ type: 'invocation', ...evidence, status, timestamp });
  } catch (auditError) {
    const errors = [error, auditError];
    const message = 'Contract audit write failed';
    throw new AggregateError(errors, message, { cause: auditError });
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
    if (
      !Number.isSafeInteger(this.#maxReads) ||
      this.#maxReads < 1 ||
      this.#maxReads > CONTRACT_MAX_READS
    ) {
      throw new RangeError('Invalid contract read limit');
    }
    this.#access = options.access ?? null;
    this.#signal = options.signal;
  }

  get observed() {
    return Array.from(this.#reads);
  }

  close() {
    this.#closed = true;
    return this.#active === 0;
  }

  async #read(id) {
    if (this.#closed) throw codedError('ECLOSED', 'Contract reader closed');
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
      if (this.#closed) {
        throw codedError('ECLOSED', 'Contract reader closed');
      }
      await checkContractRead(this.#access, record ?? { id }, record?.data);
      if (this.#closed) {
        throw codedError('ECLOSED', 'Contract reader closed');
      }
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

  static async verifyEvidence(packet, reference, issuer, output) {
    const receipt = packet?.receipt;
    if (
      !reference ||
      !receipt ||
      !issuer?.publicKey ||
      receipt.protocol !== 1 ||
      receipt.status !== 'ok' ||
      receipt.chain !== issuer.chain ||
      receipt.signer !== issuer.signer
    ) {
      return false;
    }
    for (const key of [
      'contract',
      'target',
      'invocation',
      'revision',
      'block',
    ]) {
      if (reference[key] !== receipt[key]) return false;
    }
    if (
      !isDigest(receipt.result) ||
      !isDigest(receipt.block) ||
      !isRecordId(receipt.target) ||
      !isDigest(receipt.contract) ||
      !isDigest(receipt.revision) ||
      !isUuid(receipt.invocation)
    ) {
      return false;
    }
    if (output !== undefined) {
      const actual = await digest('gs:record:1', output);
      if (actual !== receipt.result) return false;
    }
    const signed = await verify(
      issuer.publicKey,
      INVOCATION_DOMAIN,
      receipt,
      packet.signature,
    );
    if (
      !signed ||
      packet.proof?.leaf?.kind !== 'block' ||
      packet.proof.leaf.hash !== receipt.block
    ) {
      return false;
    }
    if (!Array.isArray(packet.proof.steps)) return false;
    const top = packet.proof.steps.at(-1)?.checkpoint;
    if (top?.chain !== issuer.chain || top.signer !== issuer.signer) {
      return false;
    }
    const keyOf = (id) => (id === issuer.signer ? issuer.publicKey : null);
    return verifyProof(packet.proof, top, keyOf);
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
      const { revision, block } = await operations.commitResult(commit);
      return { result, revision, block, evidence };
    } catch (error) {
      if (!isUndecided(storage, session, error)) {
        await auditFailure(operations, base, error);
      }
      throw error;
    } finally {
      reader.close();
    }
  }
}

// The host approves a local procedure and target on this connection.
// A record write grant alone never authorizes invocation. Storage is read
// and written through `immediate` operations, bounded by the call signal
const remoteContract = async (
  storage,
  method,
  request,
  authorize,
  context,
  access,
  { immediate, signal },
) => {
  const invoke = method === 'invokeContract';
  const keys = invoke
    ? ['contract', 'target', 'expected', 'input']
    : ['contract', 'target', 'invocation', 'block', 'revision'];
  if (
    !request ||
    typeof request !== 'object' ||
    Object.keys(request).some((key) => !keys.includes(key)) ||
    !isDigest(request.contract) ||
    !isRecordId(request.target)
  ) {
    throw codedError('EPROTOCOL', 'Invalid contract request');
  }
  if (invoke && request.expected !== undefined && !isDigest(request.expected)) {
    throw codedError('EPROTOCOL', 'Invalid expected revision');
  }
  if (
    !invoke &&
    (!isUuid(request.invocation) ||
      !isDigest(request.block) ||
      !isDigest(request.revision))
  ) {
    throw codedError('EPROTOCOL', 'Invalid invocation identity');
  }
  const { target, contract } = request;
  const allow = async (meta) => {
    access.signal.throwIfAborted();
    const subject = {
      operation: invoke ? 'invoke' : 'evidence',
      contract,
      target,
      entity: meta.entity,
      scope: meta.scope,
    };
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
  const record = await readable();
  if (invoke) {
    access.assert('write', record, record.data);
    const program = await SmartContract.load(storage, contract, {
      access: scoped,
      [IMMEDIATE]: immediate,
    });
    const result = await program.execute(storage, {
      ...request,
      access: scoped,
      signal,
      [IMMEDIATE]: immediate,
    });
    const { invocation } = result.evidence;
    return {
      target,
      contract,
      invocation,
      revision: result.revision,
      block: result.block,
    };
  }
  if (record.revision !== request.revision && !access.allowHistory(record)) {
    throw codedError('EACCESS', 'Historical evidence denied');
  }
  const receipt = await storage.checkpoints?.invocation(request);
  if (!receipt) {
    throw codedError('EUNTRUSTED', 'Invocation evidence unavailable');
  }
  const final = await readable();
  if (final.revision !== request.revision && !access.allowHistory(final)) {
    throw codedError('EACCESS', 'Historical evidence denied');
  }
  limitedText(receipt, 'evidence');
  return receipt;
};

module.exports = {
  DataReader,
  SmartContract,
  remoteContract,
  checkContractRead,
};
