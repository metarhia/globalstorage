'use strict';

const { isSegment, isPlainObject, canonical } = require('./format.js');
const { trimOldest, codedError } = require('./format.js');
const { readJsonState, writeJsonState } = require('./fsi-common.js');
const { KEY_PROFILES, generateKeys, importKey } = require('./crypto.js');
const { exportKey, sealBytes, openBytes } = require('./crypto.js');
const { assertKey, checkKeyPair, checkPurpose } = require('./crypto.js');
const { cryptoBase64Url, cryptoFromBase64Url } = require('./crypto.js');

const KEYS_FOLDER = 'keys';
const KEYS_SUFFIX = '.json';
const KEYS_CACHE_SIZE = 32;
const KEYS_SEAL_DOMAIN = 'gs:key:1';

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

const isMaterial = (value) => typeof value === 'string' && value.length > 0;

const isPairMaterial = (entry) => {
  const isPublic = isMaterial(entry.publicKey);
  const isPrivate = isMaterial(entry.privateKey);
  return isPublic && isPrivate && entry.secret === null;
};

const isSecretMaterial = (entry) => {
  const isEmpty = entry.publicKey === null && entry.privateKey === null;
  return isEmpty && isMaterial(entry.secret);
};

const isKeyEntry = (entry, isPair) => {
  if (!isPlainObject(entry)) return false;
  const version = entry.version;
  const isVersion = Number.isSafeInteger(version) && version > 0;
  const isCreated = typeof entry.created === 'string';
  const isMeta = isVersion && isCreated && typeof entry.sealed === 'boolean';
  if (!isMeta) return false;
  return isPair ? isPairMaterial(entry) : isSecretMaterial(entry);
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

const isKeyRecord = (record, id) => {
  if (!isPlainObject(record) || record.id !== id) return false;
  const purpose = record.purpose;
  if (!Object.hasOwn(KEY_PROFILES, purpose)) return false;
  if (record.algorithm !== KEY_PROFILES[purpose]) return false;
  const isPair = purpose !== 'data';
  if (!isKeyEntry(record, isPair)) return false;
  return isKeyHistory(record.history, record.version, isPair);
};

const checkKeyRecord = (id, record) => {
  if (isKeyRecord(record, id)) return record;
  throw codedError('ECORRUPT', `Invalid or incomplete key record: ${id}`);
};

const isSealedAs = (record, sealed) => {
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
  const { version, created, publicKey, privateKey, secret, sealed } = record;
  return { version, created, publicKey, privateKey, secret, sealed };
};

const recordOf = (id, purpose, entry, history) => {
  const algorithm = KEY_PROFILES[purpose];
  return { id, purpose, algorithm, ...entryOf(entry), history };
};

const cacheKeyOf = (record, entry) =>
  `${record.id}\n${record.purpose}\n${canonical(entryOf(entry))}`;

const materialContext = (id, purpose, version, part) => {
  const domain = KEYS_SEAL_DOMAIN;
  return { domain, id, purpose, version, part };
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
  const publicPart = toExtractable(material.publicKey, purpose, 'public');
  const privatePart = toExtractable(material.privateKey, purpose, 'private');
  const parts = await Promise.all([publicPart, privatePart]);
  return { publicKey: parts[0], privateKey: parts[1], secretKey: null };
};

class KeyStore {
  #files = null;
  #unlockKey = null;
  #cache = new Map();

  constructor(files, options = {}) {
    const unlockKey = options.unlockKey ?? null;
    if (unlockKey !== null) checkUnlockKey(unlockKey);
    this.#files = files;
    this.#unlockKey = unlockKey;
  }

  async list() {
    const names = await this.#files.list(KEYS_FOLDER);
    const ids = [];
    for (let i = 0; i < names.length; i++) {
      const name = names[i];
      const id = name.slice(0, -KEYS_SUFFIX.length);
      if (name.endsWith(KEYS_SUFFIX)) ids.push(id);
    }
    return ids;
  }

  async load(id, options = {}) {
    const record = await this.#read(id);
    if (record === null) return null;
    const entry = selectEntry(record, options.version);
    return this.#materialize(record, entry);
  }

  loadOrCreate(id, purpose) {
    keyFileName(id);
    checkPurpose(purpose);
    return this.#files.lock(`keys:${id}`, 'exclusive', async () => {
      const record = await this.#read(id);
      if (record === null) {
        const keys = await generateKeys(purpose);
        return this.#publish(id, purpose, keys, null);
      }
      if (record.purpose !== purpose) {
        throw codedError(
          'ECONFLICT',
          `Key ${id} has purpose ${record.purpose}`,
        );
      }
      return this.#materialize(record, record);
    });
  }

  import(id, purpose, material) {
    keyFileName(id);
    checkPurpose(purpose);
    return this.#files.lock(`keys:${id}`, 'exclusive', async () => {
      const record = await this.#read(id);
      if (record !== null && record.purpose !== purpose) {
        throw new Error(`Key ${id} has purpose ${record.purpose}`);
      }
      if (record) await this.#materialize(record, record);
      const keys = await extractableKeys(purpose, material);
      return this.#publish(id, purpose, keys, record);
    });
  }

  async export(id, format = 'pem', options = {}) {
    const record = await this.#read(id);
    if (record === null) throw new Error(`Key not found: ${id}`);
    const entry = selectEntry(record, options.version);
    const purpose = record.purpose;
    if (options.private !== true) {
      if (entry.publicKey === null) throw new Error(`Key ${id} is secret`);
      const bytes = cryptoFromBase64Url(entry.publicKey);
      const publicKey = await importKey(bytes, purpose, 'public');
      return exportKey(publicKey, format);
    if (record === null) throw codedError('ENOTFOUND', `Key not found: ${id}`);
    }
    const kind = purpose === 'data' ? 'secret' : 'private';
    const bytes = await this.#unseal(record, entry, kind);
    const extractable = { extractable: true };
    const key = await importKey(bytes, purpose, kind, extractable);
    return exportKey(key, format);
  }

  rotate(id) {
    keyFileName(id);
    return this.#files.lock(`keys:${id}`, 'exclusive', async () => {
      const record = await this.#read(id);
      if (record === null) throw new Error(`Key not found: ${id}`);
      await this.#materialize(record, record);
      const keys = await generateKeys(record.purpose);
      return this.#publish(id, record.purpose, keys, record);
    });
  }

  remove(id) {
    const name = keyFileName(id);
    return record === undefined ? null : checkKeyRecord(id, record);
  }

  async #read(id) {
    const text = await this.#files.read(KEYS_FOLDER, keyFileName(id));
    if (text === undefined) return null;
    return parseKeyRecord(id, text);
  }

  async #publish(id, purpose, keys, previous) {
    const version = previous === null ? 1 : previous.version + 1;
    const past = previous === null ? [] : previous.history;
    const history = previous === null ? past : past.concat([entryOf(previous)]);
    const entry = await this.#createEntry(id, purpose, version, keys);
    const record = recordOf(id, purpose, entry, history);
    const loaded = await this.#importEntry(record, entry);
    const name = keyFileName(id);
    await writeJsonState(this.#files, KEYS_FOLDER, name, record);
    this.#forget(id);
    this.#remember(cacheKeyOf(record, entry), loaded);
    return loaded;
  }

  async #createEntry(id, purpose, version, keys) {
    const created = new Date().toISOString();
    const sealed = this.#unlockKey !== null;
    if (purpose === 'data') {
      const raw = await exportKey(keys.secretKey, 'raw');
      const context = materialContext(id, purpose, version, 'secret');
      const secret = await this.#protect(raw, context);
      const empty = { publicKey: null, privateKey: null };
      return { version, created, ...empty, secret, sealed };
    }
    const spki = await exportKey(keys.publicKey, 'spki');
    const pkcs8 = await exportKey(keys.privateKey, 'pkcs8');
    const publicKey = cryptoBase64Url(spki);
    const context = materialContext(id, purpose, version, 'private');
    const privateKey = await this.#protect(pkcs8, context);
    return { version, created, publicKey, privateKey, secret: null, sealed };
  }

  // Without an unlock key, private material is stored as plain base64url
  // PKCS#8/raw: fs and OPFS storage is not hardware-bound and is readable
  // by any code with access to the same files or origin.
  async #protect(bytes, context) {
    if (this.#unlockKey === null) return cryptoBase64Url(bytes);
    const frame = await sealBytes(this.#unlockKey, bytes, context);
    return cryptoBase64Url(frame);
  }

  async #unseal(record, entry, kind) {
    const text = kind === 'secret' ? entry.secret : entry.privateKey;
    const bytes = cryptoFromBase64Url(text);
    if (!entry.sealed) {
      if (this.#unlockKey) throw new Error('Expected protected key material');
      return bytes;
    }
    const { id, purpose } = record;
    if (this.#unlockKey === null) throw new Error(`Key ${id} is locked`);
    const context = materialContext(id, purpose, entry.version, kind);
    try {
      return await openBytes(this.#unlockKey, bytes, context);
    } catch (error) {
      throw new Error(`Cannot unlock key ${id}`, { cause: error });
    }
  }

  async #materialize(record, entry) {
    const cacheKey = cacheKeyOf(record, entry);
    const cached = this.#cache.get(cacheKey);
    if (cached !== undefined) {
      this.#cache.delete(cacheKey);
      this.#cache.set(cacheKey, cached);
      return cached;
    }
    const loaded = await this.#importEntry(record, entry);
    this.#remember(cacheKey, loaded);
    return loaded;
  }

  async #importEntry(record, entry) {
    const { id, purpose } = record;
    const version = entry.version;
    try {
      if (purpose === 'data') {
        const secret = await this.#unseal(record, entry, 'secret');
        const secretKey = await importKey(secret, purpose, 'secret');
        const pair = { publicKey: null, privateKey: null };
        return Object.freeze({ id, purpose, version, ...pair, secretKey });
      }
      const spki = cryptoFromBase64Url(entry.publicKey);
      const publicKey = await importKey(spki, purpose, 'public');
      const pkcs8 = await this.#unseal(record, entry, 'private');
      const privateKey = await importKey(pkcs8, purpose, 'private');
      const isPair = await checkKeyPair(purpose, publicKey, privateKey);
      if (!isPair) throw new Error('Public and private keys do not match');
      const keys = { publicKey, privateKey, secretKey: null };
      return Object.freeze({ id, purpose, version, ...keys });
      if (!isPair) {
        throw codedError('ECORRUPT', 'Public and private keys do not match');
      }
    } catch (error) {
      throw codedError('EKEY', `Cannot load key ${id} v${version}`, {
        cause: error,
      });
    }
  }

  #remember(cacheKey, loaded) {
    this.#cache.set(cacheKey, loaded);
    if (this.#cache.size <= KEYS_CACHE_SIZE) return;
    const oldest = this.#cache.keys().next().value;
    this.#cache.delete(oldest);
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

module.exports = { KeyStore };
