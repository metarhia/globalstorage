'use strict';

const { isSegment, isPlainObject, canonical } = require('./format.js');
const { hasExactKeys } = require('./format.js');
const { trimOldest, codedError, isNatural } = require('./format.js');
const { untilAborted } = require('./format.js');
const { readJsonState, writeJsonState } = require('./fsi-common.js');
const { TEMP_PREFIX } = require('./fsi-common.js');
const { KEY_PROFILES, generateKeys, importKey } = require('./crypto.js');
const { exportKey, sealBytes, openBytes, sign } = require('./crypto.js');
const { verify } = require('./crypto.js');
const { assertKey, checkKeyPair, checkPurpose } = require('./crypto.js');
const { cryptoBase64Url, cryptoFromBase64Url } = require('./crypto.js');

const KEYS_FOLDER = 'keys';
const KEYS_SUFFIX = '.json';
const KEYS_CACHE_SIZE = 32;
const KEYS_SEAL_DOMAIN = 'gs:key:2';
const KEYS_ENDORSEMENT_DOMAIN = 'gs:key-endorsement:1';
const UNUSABLE_PUBLIC = ['ENOTFOUND', 'EINVALID', 'EUNTRUSTED'];
const UNENDORSED = Object.freeze({ endorsement: null, proof: null });
const PUBLIC_HISTORY_FIELDS = ['id', 'purpose', 'algorithm', 'versions'];
const PUBLIC_VERSION_FIELDS = [
  'version',
  'created',
  'publicKey',
  'endorsement',
  'proof',
];
const PROTECTION_FILE = 'protection.state';
const PROTECTION_FORMAT = 1;
const PROTECTION_LOCK = 'keys:protection';
const CHECK_BYTES = 16;
const DERIVATION_LIMIT = 4096;

const UNPROTECTED = Object.freeze({
  format: PROTECTION_FORMAT,
  epoch: 0,
  sealed: false,
  check: null,
  derivation: null,
  next: null,
  pending: false,
});

const utf8 = new TextEncoder();

// Keys handed out and the session each one is bound to
const bindings = new WeakMap();
const signers = new WeakSet();

// Lock errors the storage raises itself: a caller can copy the code but
// never the membership
const lockErrors = new WeakSet();
const lockedError = () => {
  const error = codedError('ELOCKED', 'Storage is locked');
  lockErrors.add(error);
  return error;
};
const isLockError = (error) => lockErrors.has(error);
const closedError = () => codedError('ECLOSED', 'Key store is closed');
const keyMissing = (id) => codedError('ENOTFOUND', `Key not found: ${id}`);

const checkSamePurpose = ({ id, purpose }, expected) => {
  if (purpose === expected) return;
  throw codedError('ECONFLICT', `Key ${id} has purpose ${purpose}`);
};

const keyFileName = (id) => {
  const name = `${id}${KEYS_SUFFIX}`;
  if (isSegment(id) && isSegment(name)) return name;
  throw new TypeError(`Invalid key id: ${id}`);
};

const checkUnlockKey = (key) => {
  const algorithm = key?.algorithm;
  const isAes = algorithm?.name === 'AES-GCM' && algorithm.length === 256;
  const isSecret = isAes && key.type === 'secret';
  const usages = isSecret ? key.usages : [];
  if (usages.includes('encrypt') && usages.includes('decrypt')) return;
  throw new TypeError('Unlock key must be an AES-256-GCM encrypt/decrypt key');
};

const isDerivation = (value) => {
  if (value === null) return true;
  try {
    const bytes = utf8.encode(canonical(value));
    return bytes.length <= DERIVATION_LIMIT;
  } catch {
    return false;
  }
};

// The derivation is the application's: stored as given, never interpreted
const checkDerivation = (value, unlockKey) => {
  if (value === null) return null;
  if (unlockKey === null) {
    throw new TypeError('Unprotected keys take no derivation');
  }
  if (!isDerivation(value)) {
    throw new TypeError('Derivation must be JSON of at most 4 KiB');
  }
  return JSON.parse(canonical(value));
};

const isMaterial = (value) => typeof value === 'string' && value.length > 0;

const isProtectionStep = (value) => {
  if (!isPlainObject(value) || !isNatural(value.epoch)) return false;
  const { sealed, check, derivation } = value;
  if (typeof sealed !== 'boolean' || !isDerivation(derivation)) return false;
  if (sealed) return isMaterial(check);
  return check === null && derivation === null;
};

const isProtection = (value) => {
  if (!isProtectionStep(value) || value.format !== PROTECTION_FORMAT) {
    return false;
  }
  const { next, pending } = value;
  if (typeof pending !== 'boolean') return false;
  if (next === null) return true;
  const isNext = isProtectionStep(next) && next.epoch === value.epoch + 1;
  return isNext && !pending;
};

const checkProtection = (value) => {
  if (isProtection(value)) return value;
  throw codedError('ECORRUPT', 'Invalid key protection state');
};

const checkContext = (epoch) => ({
  domain: KEYS_SEAL_DOMAIN,
  part: 'check',
  epoch,
});

const sealCheck = async (unlockKey, epoch) => {
  const bytes = crypto.getRandomValues(new Uint8Array(CHECK_BYTES));
  const frame = await sealBytes(unlockKey, bytes, checkContext(epoch));
  return cryptoBase64Url(frame);
};

const openCheck = async (unlockKey, protection) => {
  const frame = cryptoFromBase64Url(protection.check);
  try {
    await openBytes(unlockKey, frame, checkContext(protection.epoch));
    return true;
  } catch {
    return false;
  }
};

const isPairMaterial = (entry) => {
  const isPublic = isMaterial(entry.publicKey);
  const isPrivate = isMaterial(entry.privateKey);
  return isPublic && isPrivate && entry.secret === null;
};

const isSecretMaterial = (entry) => {
  const isEmpty = entry.publicKey === null && entry.privateKey === null;
  return isEmpty && isMaterial(entry.secret);
};

const isKeyVersion = (value) => Number.isSafeInteger(value) && value > 0;

// A signature over a link of versions, or null where nothing endorses
const isEndorsement = (value) => value === null || isMaterial(value);

const isKeyEntry = (entry, isPair) => {
  if (!isPlainObject(entry)) return false;
  const isVersion = isKeyVersion(entry.version);
  const isCreated = typeof entry.created === 'string';
  const isMeta = isVersion && isCreated && typeof entry.sealed === 'boolean';
  const isLinked =
    isEndorsement(entry.endorsement) && isEndorsement(entry.proof);
  if (!isMeta || !isLinked) return false;
  return isPair ? isPairMaterial(entry) : isSecretMaterial(entry);
};

// Only a later version of a `sign` key carries an endorsement and a proof
const isEndorsedAs = (record) => {
  const entries = record.history.concat([record]);
  const isSign = record.purpose === 'sign';
  for (let i = 0; i < entries.length; i++) {
    const { endorsement, proof } = entries[i];
    const isEndorsable = isSign && i > 0;
    const isEmpty = endorsement === null && proof === null;
    if (!isEndorsable && !isEmpty) return false;
  }
  return true;
};

const isKeyHistory = (history, version, isPair) => {
  if (!Array.isArray(history)) return false;
  let previous = 0;
  for (let i = 0; i < history.length; i++) {
    const entry = history[i];
    if (!isKeyEntry(entry, isPair) || entry.version <= previous) return false;
    previous = entry.version;
  }
  return previous < version;
};

const isShadowEntry = (entry, version, isPair) => {
  if (!isPlainObject(entry) || entry.version !== version) return false;
  const material = isPair ? entry.privateKey : entry.secret;
  const other = isPair ? entry.secret : entry.privateKey;
  return isMaterial(material) && other === undefined;
};

// Re-encoded material of every entry, history first, at the next epoch
const isShadow = (next, record, isPair) => {
  if (next === null) return true;
  if (!isPlainObject(next) || next.epoch !== record.epoch + 1) return false;
  const { entries } = next;
  const isList = Array.isArray(entries);
  const history = record.history;
  if (typeof next.sealed !== 'boolean' || !isList) return false;
  if (entries.length !== history.length + 1) return false;
  for (let i = 0; i < history.length; i++) {
    if (!isShadowEntry(entries[i], history[i].version, isPair)) return false;
  }
  return isShadowEntry(entries.at(-1), record.version, isPair);
};

const isKeyRecord = (record, id) => {
  if (!isPlainObject(record) || record.id !== id) return false;
  const purpose = record.purpose;
  if (!Object.hasOwn(KEY_PROFILES, purpose)) return false;
  if (record.algorithm !== KEY_PROFILES[purpose]) return false;
  const isPair = purpose !== 'data';
  if (!isNatural(record.epoch) || !isKeyEntry(record, isPair)) return false;
  if (!isKeyHistory(record.history, record.version, isPair)) return false;
  if (!isEndorsedAs(record)) return false;
  return isShadow(record.next, record, isPair);
};

const checkKeyRecord = (id, record) => {
  if (isKeyRecord(record, id)) return record;
  throw codedError('ECORRUPT', `Invalid or incomplete key record: ${id}`);
};

const isSealedAs = (record, sealed) => {
  if (record.sealed !== sealed) return false;
  return record.history.every((entry) => entry.sealed === sealed);
};

const selectEntry = (record, version) => {
  if (version === undefined || version === record.version) return record;
  const history = record.history;
  for (let i = 0; i < history.length; i++) {
    if (history[i].version === version) return history[i];
  }
  throw codedError('ENOTFOUND', `Key ${record.id} has no version ${version}`);
};

const entryOf = (record) => {
  const { version, created, publicKey, privateKey } = record;
  const { secret, sealed, endorsement, proof } = record;
  const material = { publicKey, privateKey, secret };
  return { version, created, ...material, sealed, endorsement, proof };
};

// Public, so nothing sealed or private: a link is checked with the two
// public keys it names
const publicVersion = (entry) => {
  const { version, created, publicKey, endorsement, proof } = entry;
  return { version, created, publicKey, endorsement, proof };
};

const recordOf = (id, purpose, epoch, entry, history) => {
  const algorithm = KEY_PROFILES[purpose];
  const fields = { id, purpose, algorithm, epoch, ...entryOf(entry) };
  return { ...fields, history, next: null };
};

const promoteEntry = (entry, shadow, sealed) => {
  const isPair = entry.privateKey !== null;
  const privateKey = isPair ? shadow.privateKey : null;
  const secret = isPair ? null : shadow.secret;
  return { ...entryOf(entry), privateKey, secret, sealed };
};

// The record as the next epoch's protection has it
const promoteRecord = (record) => {
  const { epoch, sealed, entries } = record.next;
  const history = record.history.map((entry, i) =>
    promoteEntry(entry, entries[i], sealed),
  );
  const current = promoteEntry(record, entries.at(-1), sealed);
  return recordOf(record.id, record.purpose, epoch, current, history);
};

const cacheKeyOf = (record, entry) => {
  const text = canonical(entryOf(entry));
  return `${record.id}\n${record.purpose}\n${record.epoch}\n${text}`;
};

// What a version's endorsement and proof sign: the keys of both versions
// and when each was created, so the end of the older one is fixed too
const linkSide = (entry) => {
  const { version, created, publicKey } = entry;
  return { version, created, publicKey };
};

const endorsedLink = (record, from, to) => {
  const { id, purpose, algorithm } = record;
  const source = linkSide(from);
  const target = linkSide(to);
  return { id, purpose, algorithm, from: source, to: target };
};

// A time a version is created at: an exact ISO string, never before the
// version it follows
const isCreatedTime = (value) => {
  if (typeof value !== 'string') return false;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString() === value;
};

const createdAfter = (time, previous) => {
  const before = previous === null ? 0 : Date.parse(previous.created);
  const created = Math.max(time, Number.isFinite(before) ? before : 0);
  return new Date(created).toISOString();
};

// The version before endorses the new one with its private key, already
// loaded, and the new one proves that it holds its own
const endorse = async (previous, entry, endorser, keys) => {
  if (previous === null || previous.purpose !== 'sign') return UNENDORSED;
  const link = endorsedLink(previous, previous, entry);
  const domain = KEYS_ENDORSEMENT_DOMAIN;
  const endorsement = await sign(endorser.privateKey, domain, link);
  const proof = await sign(keys.privateKey, domain, link);
  return { endorsement, proof };
};

// A verified signature is remembered under its role, so a proof copied into
// the place of an endorsement is not taken for one
const signatureKey = (link, role, signature) =>
  `${role}\n${signature}\n${canonical(link)}`;

// An endorsement the walk does not need stays remembered if it verified
const keepKnown = (link, check, seen) => {
  const key = signatureKey(link, check.role, check.signature);
  if (seen.known.has(key)) seen.verified.add(key);
};

const untrustedError = (id, version) =>
  codedError('EUNTRUSTED', `Key ${id} v${version} is not trusted`);

const materialContext = (record, version, part) => {
  const { id, purpose, epoch } = record;
  return { domain: KEYS_SEAL_DOMAIN, id, purpose, version, part, epoch };
};

// Only `true` confirms; a throw does not
const isConfirmed = (check) => {
  try {
    return check() === true;
  } catch {
    return false;
  }
};

// Without an unlock key, private material is stored as plain base64url
// PKCS#8/raw: fs and OPFS storage is not hardware-bound and is readable
// by any code with access to the same files or origin.
const sealMaterial = async (unlockKey, bytes, context) => {
  if (unlockKey === null) return cryptoBase64Url(bytes);
  const frame = await sealBytes(unlockKey, bytes, context);
  return cryptoBase64Url(frame);
};

const unsealMaterial = async (unlockKey, record, entry, kind) => {
  const text = kind === 'secret' ? entry.secret : entry.privateKey;
  const bytes = cryptoFromBase64Url(text);
  if (!entry.sealed) return bytes;
  if (unlockKey === null) throw lockedError();
  const context = materialContext(record, entry.version, kind);
  try {
    return await openBytes(unlockKey, bytes, context);
  } catch (error) {
    const message = `Cannot unlock key ${record.id}`;
    throw codedError('EKEY', message, { cause: error });
  }
};

// The material of every entry, re-encoded for the next protection
const shadowOf = async (record, fromKey, target, toKey) => {
  const kind = record.purpose === 'data' ? 'secret' : 'private';
  const field = kind === 'secret' ? 'secret' : 'privateKey';
  const entries = record.history.concat([record]);
  const shadows = [];
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    const { version } = entry;
    const bytes = await unsealMaterial(fromKey, record, entry, kind);
    const next = { ...record, epoch: target.epoch };
    const context = materialContext(next, version, kind);
    const material = await sealMaterial(toKey, bytes, context);
    shadows.push({ version, [field]: material });
  }
  return { epoch: target.epoch, sealed: target.sealed, entries: shadows };
};

// A new entry, sealed for the protection it is created under
const createEntry = async (id, purpose, version, keys, target) => {
  const { epoch, sealed, key, created } = target;
  const record = { id, purpose, epoch };
  if (sealed && key === null) throw lockedError();
  if (purpose === 'data') {
    const raw = await exportKey(keys.secretKey, 'raw');
    const context = materialContext(record, version, 'secret');
    const secret = await sealMaterial(key, raw, context);
    const empty = { publicKey: null, privateKey: null };
    return { version, created, ...empty, secret, sealed, ...UNENDORSED };
  }
  const spki = await exportKey(keys.publicKey, 'spki');
  const pkcs8 = await exportKey(keys.privateKey, 'pkcs8');
  const publicKey = cryptoBase64Url(spki);
  const context = materialContext(record, version, 'private');
  const privateKey = await sealMaterial(key, pkcs8, context);
  const pair = { publicKey, privateKey, secret: null };
  return { version, created, ...pair, sealed, ...UNENDORSED };
};

const toExtractable = (value, purpose, kind) => {
  if (value instanceof CryptoKey) {
    assertKey(value, purpose, kind);
    return value;
  }
  if (value === undefined || value === null) {
    throw new TypeError(`Missing ${kind} key material`);
  }
  return importKey(value, purpose, kind, { extractable: true });
};

const extractableKeys = async (purpose, material) => {
  if (!isPlainObject(material)) throw new TypeError('Invalid key material');
  if (purpose === 'data') {
    const secret = material.secretKey;
    const secretKey = await toExtractable(secret, purpose, 'secret');
    return { publicKey: null, privateKey: null, secretKey };
  }
  const { publicKey, privateKey } = material;
  return {
    publicKey: await toExtractable(publicKey, purpose, 'public'),
    privateKey: await toExtractable(privateKey, purpose, 'private'),
    secretKey: null,
  };
};

const createSession = () => {
  const controller = new AbortController();
  const view = Object.freeze({ signal: controller.signal });
  return { controller, view };
};

// Private and secret parts are readable only while the session that loaded
// them lasts. A reference copied out before cannot be revoked
const bindKeys = (loaded, session) => {
  const { id, purpose, version, publicKey, privateKey, secretKey } = loaded;
  const guarded = (value) => ({
    enumerable: true,
    get() {
      if (session.signal.aborted) throw lockedError();
      return value;
    },
  });
  const named = { id, purpose, version, publicKey };
  Object.defineProperty(named, 'privateKey', guarded(privateKey));
  Object.defineProperty(named, 'secretKey', guarded(secretKey));
  Object.freeze(named);
  bindings.set(named, session);
  return named;
};

const callHooks = (hooks, name) => {
  for (const hook of hooks) {
    try {
      hook[name]?.();
    } catch {
      // A failing hook leaves the others to run
    }
  }
};

let keyAccess = null;

class KeyStore {
  #files = null;
  #initialKey = null;
  #refusal = null;
  #validateUnlock = null;
  #opening = null;
  #isAdopted = false;
  #isUnsettled = false;
  #isClosed = false;
  #protection = UNPROTECTED;
  #isStored = false;
  #state = 'locked';
  #unlockKey = null;
  #keyEpoch = -1;
  #changes = 0;
  #session = createSession();
  #unlocked = Promise.withResolvers();
  #locking = null;
  #generation = 0;
  #lockRequests = 0;
  #inflight = new Set();
  #hooks = new Set();
  #cache = new Map();
  #publicCache = new Map();
  #trusted = new Map();
  #readKeys = new WeakMap();
  #access = null;
  #now = Date.now;

  static {
    keyAccess = (store) => {
      const isStore = Object(store) === store && #access in store;
      return isStore ? store.#access : null;
    };
  }

  constructor(files, options = {}) {
    const unlockKey = options.unlockKey ?? null;
    const validateUnlock = options.validateUnlock ?? null;
    if (unlockKey !== null) checkUnlockKey(unlockKey);
    if (validateUnlock !== null && typeof validateUnlock !== 'function') {
      throw new TypeError('validateUnlock must be a function');
    }
    const now = options.now ?? Date.now;
    if (typeof now !== 'function') throw new TypeError('Invalid clock');
    this.#files = files;
    this.#initialKey = unlockKey;
    this.#validateUnlock = validateUnlock;
    this.#now = now;
    this.#session.controller.abort(lockedError());
    this.#unlocked.promise.catch(() => {});
    this.#access = Object.freeze({
      recover: () => this.#ready(),
      load: (id, options = {}) => this.#loadNow(id, options.version),
      loadOrCreate: (id, purpose) => this.#loadOrCreateNow(id, purpose),
      use: (named, task) => this.#use(named, task),
      watch: (hooks) => this.#watch(hooks),
      confirm: () => this.#confirm(),
      close: () => this.#close(),
    });
  }

  get state() {
    return this.#state;
  }

  get session() {
    return this.#session.view;
  }

  async protection() {
    await this.#ready();
    const { sealed, epoch, derivation } = this.#protection;
    return { sealed, epoch, derivation: structuredClone(derivation) };
  }

  async ready(options = {}) {
    const { signal } = options;
    signal?.throwIfAborted();
    await this.#ready();
    for (;;) {
      this.#checkOpen();
      if (this.#state === 'unprotected') return;
      if (this.#state === 'unlocked' && this.#isValid()) return;
      await untilAborted(this.#unlocked.promise, signal);
    }
  }

  async unlock(unlockKey, options = {}) {
    checkUnlockKey(unlockKey);
    // A lock asked for while this unlock runs wins over it: lock() calls and
    // refused validations count, a session ended by recovery does not
    const requests = this.#lockRequests;
    const { signal } = options;
    signal?.throwIfAborted();
    await this.#ready();
    this.#checkOpen();
    if (this.#state === 'unprotected' || !this.#protection.sealed) {
      throw codedError('EINVALID', 'Keys are not protected');
    }
    const validateUnlock = this.#validateUnlock;
    const isValid = validateUnlock === null || isConfirmed(validateUnlock);
    if (!isValid) {
      this.#lockRequests++;
      this.#beginLock();
      throw lockedError();
    }
    // A protection change can land during the check: the key is checked
    // again against the protection in force when the check ends
    for (;;) {
      const protection = this.#protection;
      if (this.#state === 'unprotected' || !protection.sealed) {
        throw codedError('EINVALID', 'Keys are not protected');
      }
      const isMatch = await openCheck(unlockKey, protection);
      signal?.throwIfAborted();
      this.#checkOpen();
      if (protection !== this.#protection) continue;
      if (!isMatch) throw codedError('EKEY', 'Wrong unlock key');
      if (this.#lockRequests !== requests) throw lockedError();
      if (this.#keyEpoch === protection.epoch) return;
      // A session whose key is not the committed one ends before this key
      // is installed
      if (this.#state === 'unlocked') this.#endSession();
      this.#begin('unlocked', unlockKey);
      return;
    }
  }

  // Keys are dropped before lock() returns its promise
  lock() {
    this.#lockRequests++;
    if (this.#state === 'unlocked') this.#beginLock();
    return this.#lockSettled();
  }

  async #lockSettled() {
    await this.#ready();
    if (this.#isClosed) return;
    if (this.#state === 'unprotected') {
      throw codedError('EINVALID', 'Keys are not protected');
    }
    if (this.#state === 'unlocked') this.#beginLock();
    await this.#locking;
  }

  async verify(unlockKey) {
    checkUnlockKey(unlockKey);
    await this.#ready();
    if (!this.#protection.sealed) {
      throw codedError('EINVALID', 'Keys are not protected');
    }
    return openCheck(unlockKey, this.#protection);
  }

  async protect(unlockKey, options = {}) {
    if (unlockKey !== null) checkUnlockKey(unlockKey);
    const derivation = checkDerivation(options.derivation ?? null, unlockKey);
    const { signal } = options;
    signal?.throwIfAborted();
    await this.#ready();
    const change = () => this.#reprotect(unlockKey, derivation, signal);
    const lockOptions = { signal };
    return this.#files.lock(PROTECTION_LOCK, 'exclusive', change, lockOptions);
  }

  async list() {
    await this.#ready();
    return this.#ids();
  }

  load(id, options = {}) {
    const load = () => this.#load(id, options.version);
    return this.#waiting(options.signal, load);
  }

  async loadPublic(id, options = {}) {
    await this.#ready();
    const record = await this.#read(id);
    if (record === null) return null;
    const entry = selectEntry(record, options.version);
    if (entry.publicKey === null) {
      throw codedError('EINVALID', `Key ${id} is secret`);
    }
    await this.#checkTrusted(record, entry);
    const publicKey = await this.#publicKeyOf(record, entry);
    const { purpose } = record;
    return Object.freeze({ id, purpose, version: entry.version, publicKey });
  }

  // Every version of a `sign` key with only what a client needs to follow
  // its rotations, oldest first; null for no such key
  async publicHistory(id) {
    await this.#ready();
    const record = await this.#read(id);
    if (record === null) return null;
    if (record.purpose !== 'sign') {
      throw codedError('EINVALID', `Key ${id} is not a signing key`);
    }
    const versions = record.history.concat([record]).map(publicVersion);
    const { purpose, algorithm } = record;
    return { id, purpose, algorithm, versions };
  }

  loadOrCreate(id, purpose, options = {}) {
    keyFileName(id);
    checkPurpose(purpose);
    const load = () => this.#loadOrCreate(id, purpose);
    return this.#waiting(options.signal, load);
  }

  import(id, purpose, material, options = {}) {
    keyFileName(id);
    checkPurpose(purpose);
    const change = () =>
      this.#change(id, async () => {
        const record = await this.#read(id);
        if (record !== null) checkSamePurpose(record, purpose);
        const isNew = record === null;
        const endorser = isNew ? null : await this.#materialize(record, record);
        const keys = await extractableKeys(purpose, material);
        return this.#publish(id, purpose, keys, record, endorser);
      });
    return this.#waiting(options.signal, change);
  }

  async export(id, format = 'pem', options = {}) {
    if (options.private === true) {
      const exported = () => this.#exportPrivate(id, format, options.version);
      return this.#waiting(options.signal, exported);
    }
    const found = await this.loadPublic(id, options);
    if (found === null) throw keyMissing(id);
    return exportKey(found.publicKey, format);
  }

  rotate(id, options = {}) {
    keyFileName(id);
    const change = () =>
      this.#change(id, async () => {
        const record = await this.#read(id);
        if (record === null) throw keyMissing(id);
        const endorser = await this.#materialize(record, record);
        const keys = await generateKeys(record.purpose);
        return this.#publish(id, record.purpose, keys, record, endorser);
      });
    return this.#waiting(options.signal, change);
  }

  remove(id) {
    const name = keyFileName(id);
    const change = () =>
      this.#change(id, async () => {
        await this.#files.remove(KEYS_FOLDER, name);
        this.#forget(id);
      });
    return this.#waiting(undefined, change);
  }

  // Recovery runs before any other call, without a key: once, and again
  // after a transition fails to repair itself
  #ready() {
    this.#opening ??= this.#files
      .lock(PROTECTION_LOCK, 'exclusive', () => this.#recover())
      .catch((error) => {
        if (error !== this.#refusal) this.#opening = null;
        throw error;
      });
    return this.#opening;
  }

  async #recover() {
    const files = this.#files;
    const stored = await readJsonState(files, KEYS_FOLDER, PROTECTION_FILE);
    const ids = await this.#ids();
    if (stored === undefined) {
      if (ids.length > 0) {
        throw codedError('ECORRUPT', 'Key records without protection state');
      }
    } else {
      this.#protection = checkProtection(stored);
      this.#isStored = true;
      await this.#settle(ids);
      await this.#sweep();
      await this.#crossCheck(ids);
    }
    this.#isUnsettled = false;
    if (this.#isAdopted) return void this.#settled();
    await this.#adopt(ids.length > 0);
    this.#initialKey = null;
    this.#isAdopted = true;
  }

  // A state saying unsealed is trusted only if a record agrees: a sealed
  // record under it means the state was replaced, and no key may be
  // written unsealed next to sealed ones. The first record that parses
  // decides; a corrupt one fails only its own loads
  async #crossCheck(ids) {
    if (this.#protection.sealed) return;
    for (let i = 0; i < ids.length; i++) {
      const record = await this.#readStored(ids[i]).catch(() => null);
      if (record === null) continue;
      if (isSealedAs(record, false)) return;
      throw codedError('ECORRUPT', 'Sealed keys under unsealed protection');
    }
  }

  // A transition completed by recovery after a failed commit: a disable
  // leaves the session unprotected; a session whose key does not open the
  // committed protection ends, so nothing is written with that key and the
  // committed key unlocks
  #settled() {
    const { sealed, epoch } = this.#protection;
    if (!sealed) {
      if (this.#state === 'unprotected') return;
      this.#begin('unprotected', null);
      this.#resume();
      return;
    }
    if (this.#state === 'locked' || this.#keyEpoch === epoch) return;
    this.#endSession();
  }

  #endSession() {
    if (this.#state === 'unprotected') this.#state = 'unlocked';
    this.#beginLock();
  }

  // A repair that failed leaves the transition recorded: the next call
  // recovers before anything else
  #unsettle() {
    this.#isUnsettled = true;
    this.#opening = null;
  }

  // A refused constructor key is dropped, and every later call gets the
  // same refusal
  #refuse(error) {
    this.#initialKey = null;
    this.#refusal = error;
    return error;
  }

  // The constructor key unlocks a sealed root or seals a root without keys.
  // It is kept only until then: a failure to read or write tries it again
  async #adopt(hasKeys) {
    const unlockKey = this.#initialKey;
    const protection = this.#protection;
    if (protection.sealed) {
      if (unlockKey === null) return;
      const isMatch = await openCheck(unlockKey, protection);
      if (!isMatch) throw this.#refuse(codedError('EKEY', 'Wrong unlock key'));
      this.#begin('unlocked', unlockKey);
      return;
    }
    if (unlockKey === null) {
      this.#begin('unprotected', null);
      return;
    }
    if (hasKeys) {
      const message = 'Existing keys are not protected';
      throw this.#refuse(codedError('EINVALID', message));
    }
    const epoch = this.#isStored ? protection.epoch + 1 : 0;
    const check = await sealCheck(unlockKey, epoch);
    const sealed = { ...UNPROTECTED, epoch, sealed: true, check };
    await this.#writeProtection(sealed);
    this.#begin('unlocked', unlockKey);
  }

  // A transition cut short is rolled back before its commit and completed
  // after it
  async #settle(ids) {
    const { next, pending } = this.#protection;
    if (next !== null) await this.#rollBack(ids);
    else if (pending) await this.#rollForward(ids);
  }

  async #rollBack(ids) {
    const protection = this.#protection;
    for (let i = 0; i < ids.length; i++) {
      const record = await this.#readStored(ids[i]);
      if (record === null || record.next === null) continue;
      const isShadow = record.next.epoch === protection.next.epoch;
      if (record.epoch !== protection.epoch || !isShadow) {
        throw codedError('ECORRUPT', `Key ${ids[i]} has a foreign epoch`);
      }
      await this.#writeRecord(ids[i], { ...record, next: null });
    }
    await this.#sweep();
    await this.#writeProtection({ ...protection, next: null });
  }

  async #rollForward(ids) {
    const protection = this.#protection;
    for (let i = 0; i < ids.length; i++) {
      const record = await this.#readStored(ids[i]);
      if (record === null) continue;
      const isDone = record.epoch === protection.epoch && record.next === null;
      if (isDone) continue;
      const isPrevious = record.epoch + 1 === protection.epoch;
      if (!isPrevious || record.next?.epoch !== protection.epoch) {
        throw codedError('ECORRUPT', `Key ${ids[i]} has a foreign epoch`);
      }
      await this.#writeRecord(ids[i], promoteRecord(record));
    }
    await this.#sweep();
    await this.#writeProtection({ ...protection, pending: false });
  }

  // A crashed adapter write leaves a temporary that list() hides and that
  // may hold material of the protection being replaced
  async #sweep() {
    const entries = await this.#files.measure(KEYS_FOLDER);
    for (let i = 0; i < entries.length; i++) {
      const { name, kind } = entries[i];
      const isTemporary = kind === 'file' && name.startsWith(TEMP_PREFIX);
      if (isTemporary) await this.#files.remove(KEYS_FOLDER, name);
    }
  }

  // Shadow, commit, strip: every write is one atomic file in a boundary of
  // its own, and new material is sealed before the boundary that writes it
  async #reprotect(unlockKey, derivation, signal) {
    this.#checkOpen();
    if (this.#state === 'locked') throw lockedError();
    await this.#settle(await this.#ids());
    const from = this.#protection;
    const fromKey = this.#unlockKey;
    if (from.sealed && !this.#isValid()) throw lockedError();
    const session = this.#session;
    const epoch = from.epoch + 1;
    const sealed = unlockKey !== null;
    const check = sealed ? await sealCheck(unlockKey, epoch) : null;
    const target = { epoch, sealed, check, derivation };
    const abortReason = () => {
      if (signal?.aborted) return signal.reason;
      if (this.#isClosed) return closedError();
      return session === this.#session && !session.view.signal.aborted
        ? null
        : lockedError();
    };
    const ids = await this.#ids();
    await this.#writeProtection({ ...from, next: target });
    try {
      for (let i = 0; i < ids.length; i++) {
        const before = abortReason();
        if (before !== null) throw before;
        const record = await this.#read(ids[i]);
        if (record === null) continue;
        const next = await shadowOf(record, fromKey, target, unlockKey);
        const after = abortReason();
        if (after !== null) throw after;
        await this.#writeRecord(ids[i], { ...record, next });
      }
      const last = abortReason();
      if (last !== null) throw last;
    } catch (error) {
      await this.#rollBack(ids).catch(() => this.#unsettle());
      throw error;
    }
    // The committed protection and its key take effect in one step, so no
    // load pairs a record of one protection with the key of the other
    const install = () => {
      if (this.#isClosed) return;
      const isKept = sealed && this.#state !== 'locked';
      this.#unlockKey = isKept ? unlockKey : null;
      this.#keyEpoch = isKept ? epoch : -1;
      if (sealed && this.#state === 'unprotected') this.#state = 'unlocked';
      this.#changes++;
      this.#cache.clear();
    };
    const committed = { ...from, ...target, next: null, pending: true };
    await this.#commit(committed, ids, install);
    // A failed strip is repeated once at once; recovery completes it later
    const strip = () => this.#rollForward(ids);
    await strip()
      .catch(strip)
      .catch((error) => {
        this.#unsettle();
        throw error;
      });
    if (!sealed && this.#state !== 'unprotected') {
      this.#begin('unprotected', null);
      this.#resume();
    }
  }

  // The commit write may land and still fail: its outcome is read back
  async #commit(committed, ids, install) {
    try {
      await this.#writeProtection(committed, install);
    } catch (error) {
      const files = this.#files;
      const read = readJsonState(files, KEYS_FOLDER, PROTECTION_FILE);
      const outcome = await read.catch(() => null);
      const isCommitted = outcome?.pending && outcome.epoch === committed.epoch;
      if (!isCommitted) {
        await this.#rollBack(ids).catch(() => this.#unsettle());
        throw error;
      }
      this.#protection = checkProtection(outcome);
      install();
    }
  }

  async #writeProtection(value, install = null) {
    const files = this.#files;
    const write = () =>
      writeJsonState(files, KEYS_FOLDER, PROTECTION_FILE, value);
    await files.protect(write);
    this.#protection = value;
    this.#isStored = true;
    install?.();
  }

  #writeRecord(id, record) {
    const files = this.#files;
    const name = keyFileName(id);
    return files.protect(() =>
      writeJsonState(files, KEYS_FOLDER, name, record),
    );
  }

  async #ids() {
    const names = await this.#files.list(KEYS_FOLDER);
    const ids = [];
    for (let i = 0; i < names.length; i++) {
      const name = names[i];
      const id = name.slice(0, -KEYS_SUFFIX.length);
      if (name.endsWith(KEYS_SUFFIX)) ids.push(id);
    }
    return ids;
  }

  // The key opens the protection in force: its epoch is noted with it. A
  // store closed meanwhile takes no key back
  #begin(state, unlockKey) {
    if (this.#isClosed) return;
    this.#state = state;
    this.#unlockKey = unlockKey;
    this.#keyEpoch = unlockKey === null ? -1 : this.#protection.epoch;
    this.#changes++;
    if (this.#session.view.signal.aborted) {
      this.#session = createSession();
      this.#cache.clear();
    }
    this.#unlocked.resolve();
    this.#unlocked = Promise.withResolvers();
    this.#unlocked.promise.catch(() => {});
    if (state === 'unlocked') this.#resume();
  }

  #dropKey() {
    this.#unlockKey = null;
    this.#keyEpoch = -1;
    this.#changes++;
    this.#session.controller.abort(lockedError());
  }

  // Locking: drop the key and plaintext at once, then drain key use,
  // re-protection and the hooks; a lock never waits inside a key use
  #beginLock() {
    if (this.#state !== 'unlocked') return;
    this.#state = 'locked';
    this.#dropKey();
    callHooks(this.#hooks, 'lock');
    this.#wipe();
    const generation = ++this.#generation;
    const locking = this.#drain(generation).finally(() => {
      if (this.#locking === locking) this.#locking = null;
    });
    this.#locking = locking;
  }

  async #drain(generation) {
    await Promise.allSettled(Array.from(this.#inflight));
    const files = this.#files;
    const repair = () => this.#repair();
    await files.lock(PROTECTION_LOCK, 'exclusive', repair).catch(() => {});
    const drains = [];
    for (const hook of this.#hooks) {
      if (hook.drain) drains.push((async () => hook.drain())());
    }
    await Promise.allSettled(drains);
    const isSame = generation === this.#generation;
    if (this.#state === 'locked' && isSame) this.#wipe();
    else if (this.#state !== 'locked') this.#resume();
  }

  // In the drain's exclusive section, a transition left recorded is settled
  async #repair() {
    const { next, pending } = this.#protection;
    const isRecorded = next !== null || pending;
    if (this.#opening !== null && !isRecorded) return;
    await this.#recover().catch(() => this.#unsettle());
  }

  #wipe() {
    this.#cache.clear();
    callHooks(this.#hooks, 'wipe');
  }

  #resume() {
    callHooks(this.#hooks, 'resume');
  }

  #watch(hooks) {
    const entry = { ...hooks };
    this.#hooks.add(entry);
    return () => {
      this.#hooks.delete(entry);
    };
  }

  #close() {
    if (this.#isClosed) return;
    this.#isClosed = true;
    this.#initialKey = null;
    if (this.#state === 'unlocked') this.#state = 'locked';
    this.#dropKey();
    this.#wipe();
    this.#unlocked.reject(closedError());
    this.#hooks.clear();
  }

  #checkOpen() {
    if (this.#isClosed) throw closedError();
  }

  // Without waiting: keys are usable now, validated like every key use;
  // a refusal locks
  async #confirm() {
    await this.#ready();
    this.#checkOpen();
    if (this.#state === 'unprotected') return;
    if (this.#state !== 'unlocked' || !this.#isValid()) throw lockedError();
  }

  // Only `true` keeps the unlock key; anything else starts a lock
  #isValid() {
    if (this.#state !== 'unlocked' || this.#validateUnlock === null) {
      return true;
    }
    const isValid = isConfirmed(this.#validateUnlock);
    if (isValid) return true;
    this.#lockRequests++;
    this.#beginLock();
    return false;
  }

  // Protected key material is used only unlocked and validated
  #guard(isSealed) {
    this.#checkOpen();
    if (!isSealed) return;
    if (this.#state !== 'unlocked' || !this.#isValid()) throw lockedError();
  }

  // Public entries wait for unlock holding nothing, then try again
  async #waiting(signal, task) {
    signal?.throwIfAborted();
    await this.#ready();
    // Waits only while locked: an ELOCKED in another state is tried again
    // after a state change, or thrown, and never repeated in a loop
    for (;;) {
      const changes = this.#changes;
      try {
        return await task();
      } catch (error) {
        if (error?.code !== 'ELOCKED' || this.#isClosed) throw error;
        if (this.#isUnsettled) {
          await this.#ready();
          continue;
        }
        if (this.#changes !== changes) continue;
        if (this.#state !== 'locked') throw error;
      }
      await this.ready({ signal });
    }
  }

  // Each key mutation is one protected boundary inside its key lock, and
  // excludes re-protection. A mutation queued behind a transition that
  // failed to settle would write under a protection that is no longer the
  // one on disk: it fails with ELOCKED instead, and its caller recovers
  // first. Recovery is not started here, as it needs the exclusive lock
  #change(id, fn) {
    const files = this.#files;
    const key = () => {
      if (this.#isUnsettled) throw lockedError();
      const change = () => files.protect(fn);
      return files.lock(`keys:${id}`, 'exclusive', change);
    };
    return files.lock(PROTECTION_LOCK, 'shared', key);
  }

  async #loadNow(id, version) {
    await this.#ready();
    return this.#load(id, version);
  }

  async #loadOrCreateNow(id, purpose) {
    keyFileName(id);
    checkPurpose(purpose);
    await this.#ready();
    return this.#loadOrCreate(id, purpose);
  }

  async #load(id, version) {
    this.#checkOpen();
    const record = await this.#read(id);
    if (record === null) return null;
    const entry = selectEntry(record, version);
    return this.#materialize(record, entry);
  }

  #loadOrCreate(id, purpose) {
    return this.#change(id, async () => {
      const record = await this.#read(id);
      if (record === null) {
        this.#guard(this.#protection.sealed);
        const keys = await generateKeys(purpose);
        return this.#publish(id, purpose, keys, null);
      }
      checkSamePurpose(record, purpose);
      return this.#materialize(record, record);
    });
  }

  async #exportPrivate(id, format, version) {
    this.#checkOpen();
    const record = await this.#read(id);
    if (record === null) throw keyMissing(id);
    const entry = selectEntry(record, version);
    await this.#checkTrusted(record, entry);
    this.#guard(entry.sealed);
    const session = this.#session;
    const kind = record.purpose === 'data' ? 'secret' : 'private';
    const exporting = (async () => {
      const key = this.#keyOf(record);
      const bytes = await unsealMaterial(key, record, entry, kind);
      const extractable = { extractable: true };
      const imported = await importKey(
        bytes,
        record.purpose,
        kind,
        extractable,
      );
      return exportKey(imported, format);
    })();
    const exported = await this.#track(exporting);
    this.#checkSession(session);
    return exported;
  }

  async #use(named, task) {
    const session = bindings.get(named);
    if (session === undefined) throw new TypeError('Unknown named keys');
    if (this.#state === 'unlocked' && !this.#isValid()) throw lockedError();
    if (!this.#isLive(named)) throw lockedError();
    const result = await this.#track((async () => task(named))());
    if (!this.#isLive(named)) throw lockedError();
    return result;
  }

  // The session some work started in has not ended since
  #checkSession(session) {
    if (session === this.#session && !session.view.signal.aborted) return;
    throw lockedError();
  }

  #isLive(named) {
    const session = bindings.get(named);
    return session === this.#session.view && !session.signal.aborted;
  }

  async #track(pending) {
    this.#inflight.add(pending);
    try {
      return await pending;
    } finally {
      this.#inflight.delete(pending);
    }
  }

  async #readStored(id) {
    const name = keyFileName(id);
    const record = await readJsonState(this.#files, KEYS_FOLDER, name);
    return record === undefined ? null : checkKeyRecord(id, record);
  }

  // A record as the current protection reads it: its own fields, or during
  // a committed transition the shadow it carries. A record read while the
  // protection changed is read again under the new one
  async #read(id) {
    for (;;) {
      const protection = this.#protection;
      const record = await this.#readStored(id);
      if (record === null) return null;
      if (protection === this.#protection) return this.#match(record);
    }
  }

  #match(record) {
    const { id, next } = record;
    const protection = this.#protection;
    const isCurrent = record.epoch === protection.epoch;
    const isShadowed = next !== null;
    const isAllowedShadow = protection.next?.epoch === next?.epoch;
    let found = null;
    if (isCurrent && (!isShadowed || isAllowedShadow)) {
      if (isSealedAs(record, protection.sealed)) found = record;
    }
    const isPromoted =
      protection.pending &&
      record.epoch + 1 === protection.epoch &&
      next?.epoch === protection.epoch &&
      next.sealed === protection.sealed;
    if (isPromoted) found = promoteRecord(record);
    if (found === null) {
      throw codedError('ECORRUPT', `Key ${id} does not match its protection`);
    }
    // The key of the protection this record was read under opens it, even
    // when a commit installs another protection before it is opened
    this.#readKeys.set(found, this.#unlockKey);
    return found;
  }

  #keyOf(record) {
    const key = this.#readKeys.get(record);
    return key === undefined ? this.#unlockKey : key;
  }

  // A later version of a `sign` key is endorsed by the one before it and
  // proven by its own key, in the same write that adds it
  async #publish(id, purpose, keys, previous, endorser = null) {
    this.#guard(this.#protection.sealed);
    const session = this.#session;
    if (!this.#isStored) await this.#writeProtection(this.#protection);
    const version = previous === null ? 1 : previous.version + 1;
    const past = previous === null ? [] : previous.history;
    const history = previous === null ? past : past.concat([entryOf(previous)]);
    // The protection and its key are taken together, once
    const { epoch, sealed } = this.#protection;
    const key = this.#unlockKey;
    // The clock of the storage dates the version, never before the last
    const created = createdAfter(this.#now(), previous);
    const target = { epoch, sealed, key, created };
    const made = await createEntry(id, purpose, version, keys, target);
    const signatures = await endorse(previous, made, endorser, keys);
    const entry = { ...made, ...signatures };
    const record = recordOf(id, purpose, epoch, entry, history);
    const loaded = await this.#importEntry(record, entry, key);
    this.#checkSession(session);
    const name = keyFileName(id);
    await writeJsonState(this.#files, KEYS_FOLDER, name, record);
    this.#forget(id);
    // The record stays written; only a key of the current session is kept
    this.#checkSession(session);
    const named = bindKeys(loaded, session.view);
    this.#remember(cacheKeyOf(record, entry), named);
    return named;
  }

  // The files themselves are not authenticated. Each later version of a
  // `sign` key proves that its own key signed the link from the version
  // before, so a replaced version, the first included, breaks the proof of
  // the next one and the whole key is refused. A version is trusted when,
  // besides, every endorsement from the first version up to it verifies,
  // so a planted later version leaves the earlier ones trusted. Other
  // purposes carry no endorsement and are trusted as stored
  async #checkTrusted(record, entry) {
    if (record.purpose !== 'sign') return;
    const { id } = record;
    const entries = record.history.concat([record]);
    const index = entries.indexOf(entry);
    if (index < 0) throw untrustedError(id, entry.version);
    const known = this.#trusted.get(id) ?? new Set();
    const seen = { known, verified: new Set() };
    try {
      for (let i = 1; i < entries.length; i++) {
        const from = entries[i - 1];
        const to = entries[i];
        const link = endorsedLink(record, from, to);
        const proof = { role: 'proof', signer: to, signature: to.proof };
        const isProven = await this.#isSigned(record, link, proof, seen);
        if (!isProven) throw untrustedError(id, from.version);
        const signature = to.endorsement;
        const endorsed = { role: 'endorsement', signer: from, signature };
        if (i > index) {
          keepKnown(link, endorsed, seen);
          continue;
        }
        const isEndorsed = await this.#isSigned(record, link, endorsed, seen);
        if (!isEndorsed) throw untrustedError(id, to.version);
      }
    } finally {
      // Kept per key id, holding exactly what this file's links verified
      this.#trusted.delete(id);
      this.#trusted.set(id, seen.verified);
      trimOldest(this.#trusted, KEYS_CACHE_SIZE);
    }
  }

  async #isSigned(record, link, check, seen) {
    const { role, signer, signature } = check;
    if (signature === null) return false;
    const key = signatureKey(link, role, signature);
    if (seen.known.has(key)) {
      seen.verified.add(key);
      return true;
    }
    const importing = this.#publicKeyOf(record, signer);
    // A public key that does not import signs nothing
    const publicKey = await importing.catch(() => null);
    if (publicKey === null) return false;
    const domain = KEYS_ENDORSEMENT_DOMAIN;
    const isValid = await verify(publicKey, domain, link, signature);
    if (isValid) seen.verified.add(key);
    return isValid;
  }

  async #materialize(record, entry) {
    await this.#checkTrusted(record, entry);
    this.#guard(entry.sealed);
    const cacheKey = cacheKeyOf(record, entry);
    const cached = this.#cache.get(cacheKey);
    this.#cache.delete(cacheKey);
    if (cached !== undefined && this.#isLive(cached)) {
      this.#cache.set(cacheKey, cached);
      return cached;
    }
    const session = this.#session;
    const loading = this.#importEntry(record, entry, this.#keyOf(record));
    const loaded = await this.#track(loading);
    this.#checkSession(session);
    const named = bindKeys(loaded, session.view);
    this.#remember(cacheKey, named);
    return named;
  }

  async #publicKeyOf(record, entry) {
    const cacheKey = `${record.id}\n${record.purpose}\n${entry.publicKey}`;
    const cached = this.#publicCache.get(cacheKey);
    if (cached !== undefined) return cached;
    const spki = cryptoFromBase64Url(entry.publicKey);
    const publicKey = await importKey(spki, record.purpose, 'public');
    this.#publicCache.set(cacheKey, publicKey);
    trimOldest(this.#publicCache, KEYS_CACHE_SIZE);
    return publicKey;
  }

  async #importEntry(record, entry, unlockKey) {
    const { id, purpose } = record;
    const version = entry.version;
    try {
      if (purpose === 'data') {
        const secret = await unsealMaterial(unlockKey, record, entry, 'secret');
        const secretKey = await importKey(secret, purpose, 'secret');
        const pair = { publicKey: null, privateKey: null };
        return { id, purpose, version, ...pair, secretKey };
      }
      const publicKey = await this.#publicKeyOf(record, entry);
      const pkcs8 = await unsealMaterial(unlockKey, record, entry, 'private');
      const privateKey = await importKey(pkcs8, purpose, 'private');
      const isPair = await checkKeyPair(purpose, publicKey, privateKey);
      if (!isPair) {
        throw codedError('ECORRUPT', 'Public and private keys do not match');
      }
      return { id, purpose, version, publicKey, privateKey, secretKey: null };
    } catch (error) {
      if (error?.code === 'ELOCKED') throw error;
      throw codedError('EKEY', `Cannot load key ${id} v${version}`, {
        cause: error,
      });
    }
  }

  #remember(cacheKey, named) {
    this.#cache.set(cacheKey, named);
    trimOldest(this.#cache, KEYS_CACHE_SIZE);
  }

  #forget(id) {
    const prefix = `${id}\n`;
    const stale = [];
    for (const cacheKey of this.#cache.keys()) {
      if (cacheKey.startsWith(prefix)) stale.push(cacheKey);
    }
    for (let i = 0; i < stale.length; i++) this.#cache.delete(stale[i]);
  }
}

// Runs a step that fails with ELOCKED again after unlock, holding nothing
// while it waits. It repeats only when the key session changed: an error
// that the session outlived is thrown, as is a failure of a batch that
// committed a part
const retryUnlocked = async (keys, signal, step) => {
  for (;;) {
    const session = keys.session;
    try {
      return await step(session);
    } catch (error) {
      if (error?.code !== 'ELOCKED' || error.completed?.length) throw error;
      await keys.ready({ signal });
      if (keys.session === session) throw error;
    }
  }
};

// A version a key store verifies with: only that endorsed version of a
// `sign` key, never the current one in its place
const storedPublic = async (store, id, version) => {
  if (!isKeyVersion(version)) return null;
  const found = await store.loadPublic(id, { version }).catch((error) => {
    if (UNUSABLE_PUBLIC.includes(error?.code)) return null;
    throw error;
  });
  return found?.purpose === 'sign' ? found.publicKey : null;
};

// A signer with its own private key signs outside password protection;
// one with only a key id loads it from the key store for each signature,
// without waiting for unlock
const rawSigner = (signer) => {
  const { keyId, privateKey, epoch } = signer;
  const version = signer.version ?? 1;
  const publicKey = signer.publicKey ?? null;
  const signWith = (domain, value) => sign(privateKey, domain, value);
  const keys = { version, publicKey, sign: signWith };
  const use = async (task) => task(keys);
  const loadPublic = async () => publicKey;
  const resolve = async () => ({ version, publicKey });
  const fields = { keyId, version, epoch, publicKey, isStored: false };
  return { ...fields, use, loadPublic, resolve };
};

const signerUnavailable = (keyId) =>
  codedError('EKEY', `Signing key ${keyId} is unavailable`);

const isSamePublicKey = async (a, b) => {
  const left = await exportKey(a, 'spki');
  const right = await exportKey(b, 'spki');
  return cryptoBase64Url(left) === cryptoBase64Url(right);
};

// The version is resolved once, at first use or first public key lookup,
// and every later signature uses exactly that version
const storedSigner = (signer, store) => {
  const access = keyAccess(store);
  if (access === null) {
    throw new TypeError('A signer without a private key needs a key store');
  }
  const { keyId, version, epoch } = signer;
  const publicKey = signer.publicKey ?? null;
  const resolve = async () => {
    const found = await store.loadPublic(keyId, { version }).catch((error) => {
      if (error?.code === 'EINVALID') throw signerUnavailable(keyId);
      throw error;
    });
    if (found === null || found.purpose !== 'sign') return null;
    if (publicKey !== null) {
      const isSame = await isSamePublicKey(publicKey, found.publicKey);
      if (!isSame) throw signerUnavailable(keyId);
    }
    return { version: found.version, publicKey: publicKey ?? found.publicKey };
  };
  let pinning = null;
  const matching = new WeakSet();
  const pin = () => {
    pinning ??= resolve().then(
      (found) => {
        if (found === null) pinning = null;
        return found;
      },
      (error) => {
        pinning = null;
        throw error;
      },
    );
    return pinning;
  };
  const use = async (task) => {
    const pinned = await pin();
    if (pinned === null) throw signerUnavailable(keyId);
    const named = await access.load(keyId, { version: pinned.version });
    if (named?.purpose !== 'sign') throw signerUnavailable(keyId);
    // A key removed and created again under the id is another key
    if (!matching.has(named)) {
      const isSame = await isSamePublicKey(named.publicKey, pinned.publicKey);
      if (!isSame) throw signerUnavailable(keyId);
      matching.add(named);
    }
    return access.use(named, (keys) => {
      const signWith = (domain, value) => sign(keys.privateKey, domain, value);
      const used = { version: pinned.version, publicKey: pinned.publicKey };
      return task({ ...used, sign: signWith });
    });
  };
  const loadPublic = async () => {
    const pinned = await pin();
    return pinned === null ? null : pinned.publicKey;
  };
  const fields = { keyId, version, epoch, publicKey, isStored: true };
  return { ...fields, use, loadPublic, resolve: pin };
};

// `resolve` gives the version every signature names and its public key,
// null while the key store has no such key
const keySigner = (signer, store = null) => {
  if (signer === null || signer === undefined) return null;
  if (signers.has(signer)) return signer;
  if (Object(signer) !== signer) throw new TypeError('Invalid signer');
  keyFileName(signer.keyId);
  if (signer.version !== undefined && !isKeyVersion(signer.version)) {
    throw new TypeError('Signer version must be a positive integer');
  }
  const base = signer.privateKey
    ? rawSigner(signer)
    : storedSigner(signer, store);
  const signValue = (domain, value) =>
    base.use((keys) => keys.sign(domain, value));
  const normalized = Object.freeze({ ...base, sign: signValue });
  signers.add(normalized);
  return normalized;
};

const isPublicVersion = (value) =>
  hasExactKeys(value, PUBLIC_VERSION_FIELDS) &&
  isKeyVersion(value.version) &&
  isCreatedTime(value.created) &&
  isMaterial(value.publicKey) &&
  isEndorsement(value.endorsement) &&
  isEndorsement(value.proof);

// Versions in order, none created before the one it follows
const isPublicHistory = (history) => {
  if (!hasExactKeys(history, PUBLIC_HISTORY_FIELDS)) return false;
  const { id, purpose, algorithm, versions } = history;
  if (!isSegment(id) || purpose !== 'sign') return false;
  if (algorithm !== KEY_PROFILES.sign || !Array.isArray(versions)) return false;
  let previous = 0;
  let time = 0;
  for (let i = 0; i < versions.length; i++) {
    const item = versions[i];
    if (!isPublicVersion(item) || item.version <= previous) return false;
    const created = Date.parse(item.created);
    if (created < time) return false;
    previous = item.version;
    time = created;
  }
  return versions.length > 0;
};

const isTrustedVersion = (value) =>
  isPlainObject(value) &&
  isKeyVersion(value.version) &&
  isMaterial(value.publicKey);

// One import per public key of a history; a key that does not import
// signs nothing
const publicKeyCache = () => {
  const imported = new Map();
  return (text) => {
    let key = imported.get(text);
    if (key === undefined) {
      const load = async () =>
        importKey(cryptoFromBase64Url(text), 'sign', 'public');
      key = load().catch(() => null);
      imported.set(text, key);
    }
    return key;
  };
};

const isLinkSigned = async (key, link, signature) => {
  if (key === null || signature === null) return false;
  const domain = KEYS_ENDORSEMENT_DOMAIN;
  return verify(key, domain, link, signature).catch(() => false);
};

// The earlier version endorses the later one and the later one proves it
// holds its key: both sign the link of their public keys
const isLinked = async (history, from, to, keyOf) => {
  const link = endorsedLink(history, from, to);
  const endorser = await keyOf(from.publicKey);
  const isEndorsed = await isLinkSigned(endorser, link, to.endorsement);
  if (!isEndorsed) return false;
  return isLinkSigned(await keyOf(to.publicKey), link, to.proof);
};

const historyResult = (reason, versions, endorsed, keyOf) => {
  const list = versions.map((item, i) => {
    const { version, created, publicKey } = item;
    return { version, created, publicKey, endorsed: endorsed[i] === true };
  });
  // A version signs what was signed, at `end`, by the time the next one
  // was created; a later version may sign earlier. False for a version
  // replaced before `end`, or without one
  const publicKey = async (record, end) => {
    const version = record?.signerVersion;
    const at = list.findIndex((item) => item.version === version);
    if (at < 0 || !list[at].endorsed) return null;
    const next = list[at + 1];
    const limit = next === undefined ? Infinity : Date.parse(next.created);
    if (!Number.isFinite(end) || end > limit) return false;
    return keyOf(list[at].publicKey);
  };
  const broken = list.find((item) => !item.endorsed);
  const problem = broken ? `Version ${broken.version} is not endorsed` : '';
  const valid = reason === '' && broken === undefined;
  return { valid, reason: reason || problem, versions: list, publicKey };
};

// The public history of a `sign` key, checked from `trusted`, a version
// the client kept with its public key, in both directions: a later version
// counts when every link from the trusted one up to it is signed by both
// sides, an earlier one when every link down to it is. Each version says
// whether it is endorsed, and `publicKey(record, end)` finds the key of a
// `signerVersion` among the endorsed ones. Period records take the lookup
// of `verifyNodeKeys` instead
const verifyKeyHistory = async (history, trusted) => {
  if (!isTrustedVersion(trusted)) {
    throw new TypeError('Invalid trusted key version');
  }
  const keyOf = publicKeyCache();
  if (!isPublicHistory(history)) {
    return historyResult('Invalid key history', [], [], keyOf);
  }
  const { versions } = history;
  const at = versions.findIndex((item) => item.version === trusted.version);
  const endorsed = versions.map(() => false);
  if (at < 0) {
    const reason = 'The trusted version is missing';
    return historyResult(reason, versions, endorsed, keyOf);
  }
  if (versions[at].publicKey !== trusted.publicKey) {
    const reason = 'Another key under the trusted version';
    return historyResult(reason, versions, endorsed, keyOf);
  }
  endorsed[at] = true;
  for (let i = at + 1; i < versions.length && endorsed[i - 1]; i++) {
    endorsed[i] = await isLinked(history, versions[i - 1], versions[i], keyOf);
  }
  for (let i = at - 1; i >= 0 && endorsed[i + 1]; i--) {
    endorsed[i] = await isLinked(history, versions[i], versions[i + 1], keyOf);
  }
  return historyResult('', versions, endorsed, keyOf);
};

module.exports = {
  KeyStore,
  keyAccess,
  isKeyVersion,
  keySigner,
  storedPublic,
  verifyKeyHistory,
  retryUnlocked,
  lockedError,
  isLockError,
};
