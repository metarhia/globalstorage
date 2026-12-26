'use strict';

const { bytesToBase64url, isPlainObject, partitionPoint } = require('metautil');
const { remember, isIntegerInRange } = require('metautil');

const { isSegment, isUuid, createUuid, codedError } = require('./format.js');
const { jsonStem } = require('./format.js');
const { readJsonState, writeJsonState } = require('./fsi-common.js');
const { sealBytes, openBytes, sealText, openText } = require('./crypto.js');
const { cryptoFromBase64Url, CRYPTO_FRAME_OVERHEAD } = require('./crypto.js');
const { keyAccess } = require('./keys.js');

// Each physical slot includes a version byte, a random nonce and the GCM tag.
// Logical sectors align with ordinary stream and transfer block sizes.
const CIPHER_DATA = 65536;
const CIPHER_SLOT = CIPHER_DATA + CRYPTO_FRAME_OVERHEAD;
const CIPHER_GROUP = 16;
// An append touches no stored slot and keeps no copy to replay, so it takes
// more sectors for its two flushes of the metadata
const CIPHER_APPEND = 64;
const CIPHER_DOMAIN = 'gs:binary-at-rest:1';

// On-disk layout of a binary namespace, shared with lib/binary.js
const binaryRoot = (namespace) => {
  if (!isSegment(namespace)) throw new TypeError('Invalid binary namespace');
  return `binaries/${namespace}`;
};

const binaryFolder = (namespace, kind) => `${binaryRoot(namespace)}/${kind}`;

const CIPHER_OPENED = 32;
const POLICY_CACHE = 128;

const sectorOf = (offset) => Math.floor(offset / CIPHER_DATA);
const cipherBytes = (count) => count * CIPHER_SLOT;
const sectorAad = (ctx, index, tag) => [...ctx.aad, index, tag];

const cipherRangeAt = (ranges, index) => {
  const range = ranges[partitionPoint(ranges, (item) => item[1] <= index)];
  return range && range[0] <= index ? range[2] : null;
};

// Replace a run of logical sectors. Its fresh generation authenticates the
// exact ciphertext published for each slot, including after truncation/reuse.
const replaceCipherRange = (ranges, start, end, tag) => {
  const last = ranges.at(-1);
  if (tag !== null && last?.[1] === start && last[2] === tag) {
    return ranges.slice(0, -1).concat([[last[0], end, tag]]);
  }
  const next = [];
  for (const range of ranges) {
    const [from, to, generation] = range;
    if (to <= start || end <= from) {
      next.push(range);
    } else {
      if (from < start) next.push([from, start, generation]);
      if (end < to) next.push([end, to, generation]);
    }
  }
  if (tag !== null) next.push([start, end, tag]);
  return next.sort((a, b) => a[0] - b[0]);
};

// Keys loaded in a session that ended refuse their secret part
const isLive = (key) => {
  try {
    return key.secretKey !== null;
  } catch {
    return false;
  }
};

const cipherState = (length = 0, ranges = [], highWater = 0) => ({
  length,
  ranges,
  highWater,
});

const binaryCipherFiles = (files, options) => {
  const { encryption = {}, keys } = options;
  const access = keys ? keyAccess(keys) : null;
  const decide = typeof encryption === 'function' ? encryption : null;
  if (!decide && !isPlainObject(encryption)) {
    throw new TypeError('Invalid binary encryption policy');
  }
  const bindings = new Map(decide ? [] : Object.entries(encryption));
  const policies = new Map();
  const namespaceOf = (folder) => folder.split('/')[1];
  const keyFor = (name) => {
    const key = decide ? decide(name) : bindings.get(name);
    if (key === undefined || key === null) return null;
    if (!isSegment(key) || !access) {
      throw new TypeError('Invalid binary encryption key');
    }
    return key;
  };
  const policy = async (folder, create) => {
    const namespace = namespaceOf(folder);
    const root = binaryRoot(namespace);
    const keyId = keyFor(namespace);
    if (policies.has(namespace)) {
      if (keyId !== policies.get(namespace)) {
        throw codedError('ECONFLICT', 'Binary encryption policy changed');
      }
      return keyId;
    }
    // Deciding on a namespace's policy and writing it is one boundary
    const decide = async () => {
      const stored = await readJsonState(files, root, 'encryption.json');
      if (stored === undefined) {
        const metas = binaryFolder(namespace, 'cipher-meta');
        const encrypted = await files.list(metas);
        if (encrypted.length) {
          throw codedError('ECORRUPT', 'Binary encryption policy is missing');
        }
        if (!create) return keyId;
        if (keyId) {
          const folderOf = (kind) => binaryFolder(namespace, kind);
          const clear = await files.binary.bodies(folderOf('bodies'));
          const pending = await files.list(folderOf('pending'));
          const sealed = await files.list(folderOf('sealed'));
          if (clear.length || pending.length || sealed.length) {
            throw codedError(
              'ECONFLICT',
              'Existing binary namespace is unencrypted',
            );
          }
          // Prepared before the boundary where possible; here it fails
          // fast with ELOCKED and never waits
          await access.loadOrCreate(keyId, 'data');
        }
        await writeJsonState(files, root, 'encryption.json', { keyId });
      } else if (stored?.keyId !== keyId) {
        throw codedError(
          'ECONFLICT',
          'Binary encryption key does not match namespace',
        );
      }
      return remember(policies, namespace, keyId, POLICY_CACHE);
    };
    const lock = `binary-policy:${namespace}`;
    return files.lock(lock, 'exclusive', () => files.protect(decide));
  };

  const binary = files.binary;
  const readKey = async (keyId, version) => {
    const key = await access.load(keyId, { version });
    if (key?.purpose !== 'data') {
      throw codedError('EKEY', 'Binary encryption key unavailable');
    }
    return key;
  };

  // Metadata opened or written here is reused while its file keeps the
  // same text: every write seals a fresh nonce, so a change is never missed
  const opened = new Map();
  const keepOpened = (ctx, state, text) => {
    const key = `${ctx.meta}/${ctx.name}`;
    if (state.redo) opened.delete(key);
    else remember(opened, key, { ctx, state, text }, CIPHER_OPENED);
  };

  // Every seal and open is a guarded key use: it fails with ELOCKED once
  // the session that loaded the key ended, so a reader re-checks per read
  const withKey = (ctx, task) =>
    access.use(ctx.key, ({ secretKey }) => task(secretKey));

  const writeMeta = async (ctx, state) => {
    const frame = await withKey(ctx, (key) => sealText(key, state, ctx.aad));
    const text = JSON.stringify({ version: ctx.key.version, frame });
    await files.write(ctx.meta, ctx.name, text);
    keepOpened(ctx, state, text);
  };

  const replay = async (ctx, state) => {
    const transaction = state.redo;
    if (!transaction) return state;
    if (transaction.frames) {
      await binary.write(
        ctx.physical,
        ctx.body,
        transaction.offset,
        cryptoFromBase64Url(transaction.frames),
      );
    }
    if (transaction.trim !== undefined) {
      await binary.truncate(ctx.physical, ctx.body, transaction.trim);
    }
    const done = cipherState(state.length, state.ranges, state.highWater);
    await writeMeta(ctx, done);
    return done;
  };

  const openBody = async (folder, body, keyId, create) => {
    if (!isUuid(body)) throw new TypeError('Invalid encrypted body id');
    const namespace = namespaceOf(folder);
    const root = binaryRoot(namespace);
    const meta = binaryFolder(namespace, 'cipher-meta');
    const physical = binaryFolder(namespace, 'ciphertext');
    const name = `${body}.json`;
    const text = await files.read(meta, name);
    const known = opened.get(`${meta}/${name}`);
    const isKnown = text !== undefined && known?.text === text;
    if (isKnown && isLive(known.ctx.key)) return known;
    if (text === undefined) {
      const bytes = await binary.size(physical, body);
      if (bytes >= 0) {
        throw codedError('ECORRUPT', 'Missing encrypted body metadata');
      }
      if (!create) return null;
    }
    const header = text === undefined ? null : JSON.parse(text);
    if (header === null && text !== undefined) {
      throw codedError('ECORRUPT', 'Invalid encrypted body metadata');
    }
    if (header && !isIntegerInRange(header.version, 1)) {
      throw codedError('ECORRUPT', 'Invalid encrypted body version');
    }
    const key = await readKey(keyId, header?.version);
    const aad = [CIPHER_DOMAIN, root, body, keyId, key.version];
    const ctx = { meta, physical, name, body, key, aad };
    let state = cipherState();
    if (header) {
      const frame = header.frame;
      state = await withKey(ctx, (secret) => openText(secret, frame, aad));
      // A read finishes an interrupted write in a boundary of its own
      if (state.redo) state = await files.protect(() => replay(ctx, state));
      else keepOpened(ctx, state, text);
    } else {
      await writeMeta(ctx, state);
    }
    return { ctx, state };
  };

  const readSector = async (ctx, index, tag) => {
    if (!tag) return new Uint8Array(CIPHER_DATA);
    const frame = await binary.read(
      ctx.physical,
      ctx.body,
      cipherBytes(index),
      CIPHER_SLOT,
    );
    const aad = sectorAad(ctx, index, tag);
    return withKey(ctx, (key) => openBytes(key, frame, aad));
  };

  const writeGroup = async (ctx, state, offset, input, length, trim) => {
    const first = sectorOf(offset);
    const end = sectorOf(offset + input.length - 1) + 1;
    const last = state.ranges.at(-1);
    const extend = first >= state.highWater && last?.[1] === first;
    const tag = extend ? last[2] : createUuid();
    const sectors = [];
    let overwrite = false;
    for (let index = first; index < end; index++) {
      const base = index * CIPHER_DATA;
      const from = Math.max(base, offset);
      const to = Math.min(base + CIPHER_DATA, offset + input.length);
      const bytes = input.subarray(from - offset, to - offset);
      const whole = bytes.length === CIPHER_DATA;
      const previous = cipherRangeAt(state.ranges, index);
      if (previous) overwrite = true;
      const plain = whole ? bytes : await readSector(ctx, index, previous);
      if (!whole) plain.set(bytes, from - base);
      sectors.push(plain);
    }
    const frames = new Uint8Array(cipherBytes(end - first));
    const sealSector = async (plain, i) => {
      const aad = sectorAad(ctx, first + i, tag);
      const frame = await withKey(ctx, (key) => sealBytes(key, plain, aad));
      frames.set(frame, cipherBytes(i));
    };
    await Promise.all(sectors.map(sealSector));
    let ranges = replaceCipherRange(state.ranges, first, end, tag);
    if (trim !== undefined) {
      ranges = replaceCipherRange(ranges, end, Infinity, null);
    }
    if (ranges.length > 65536) {
      throw new RangeError('Encrypted binary extent limit');
    }
    const next = cipherState(length, ranges, Math.max(state.highWater, end));
    const position = cipherBytes(first);
    if (overwrite || trim !== undefined) {
      // A torn positional write can affect neighbors in the same sector.
      // Publish its authenticated ciphertext redo before touching that slot.
      const redo = { offset: position, frames: bytesToBase64url(frames) };
      if (trim !== undefined) redo.trim = trim;
      const staged = { ...next, redo };
      await writeMeta(ctx, staged);
      return replay(ctx, staged);
    }
    if (extend) {
      // Reserve this high-water mark before reusing the adjacent extent tag.
      // Recovery of a failed append will choose a fresh tag for these slots.
      await writeMeta(ctx, cipherState(state.length, state.ranges, end));
    }
    await binary.write(ctx.physical, ctx.body, position, frames);
    await writeMeta(ctx, next);
    return next;
  };

  // A mutation and its metadata, redo record included, is one boundary
  const operate = async (folder, body, create, plain, encrypted) => {
    const keyId = await policy(folder, create);
    if (!keyId) return plain();
    const run = async () => {
      const opened = await openBody(folder, body, keyId, create);
      return encrypted(opened);
    };
    const step = create ? () => files.protect(run) : run;
    const lock = `cipher:${namespaceOf(folder)}:${body}`;
    return files.lock(lock, 'exclusive', step);
  };

  // Runs of up to a group of present sectors are read and opened together
  const readOpened = async (opened, offset, length) => {
    if (!opened || offset + length > opened.state.length) {
      throw codedError('ECORRUPT', 'Encrypted binary range unavailable');
    }
    const { ctx, state } = opened;
    const result = new Uint8Array(length);
    const end = Math.ceil((offset + length) / CIPHER_DATA);
    for (let first = sectorOf(offset); first < end;) {
      const tags = [];
      for (let index = first; index < end && tags.length < CIPHER_GROUP;) {
        const tag = cipherRangeAt(state.ranges, index++);
        if (!tag) break;
        tags.push(tag);
      }
      if (tags.length === 0) {
        first++;
        continue;
      }
      const encrypted = await binary.read(
        ctx.physical,
        ctx.body,
        cipherBytes(first),
        cipherBytes(tags.length),
      );
      const openAll = (key) => {
        const opens = tags.map((tag, i) => {
          const frame = encrypted.subarray(cipherBytes(i), cipherBytes(i + 1));
          const aad = sectorAad(ctx, first + i, tag);
          return openBytes(key, frame, aad);
        });
        return Promise.all(opens);
      };
      const blocks = await withKey(ctx, openAll);
      for (let i = 0; i < blocks.length; i++) {
        const base = (first + i) * CIPHER_DATA;
        const from = Math.max(base, offset);
        const to = Math.min(base + CIPHER_DATA, offset + length);
        result.set(blocks[i].subarray(from - base, to - base), from - offset);
      }
      first += tags.length;
    }
    return result;
  };

  const read = (folder, body, offset, length) =>
    operate(
      folder,
      body,
      false,
      () => binary.read(folder, body, offset, length),
      (opened) => readOpened(opened, offset, length),
    );

  const write = (folder, body, offset, bytes, settings = {}) =>
    operate(
      folder,
      body,
      true,
      () => binary.write(folder, body, offset, bytes, settings),
      async ({ ctx, state }) => {
        let next = state;
        let position = offset;
        while (position < offset + bytes.length) {
          settings.signal?.throwIfAborted();
          const sector = sectorOf(position);
          const isAppend =
            position === sector * CIPHER_DATA && sector >= next.highWater;
          const count = isAppend ? CIPHER_APPEND : CIPHER_GROUP;
          const boundary = (sector + count) * CIPHER_DATA;
          const end = Math.min(boundary, offset + bytes.length);
          const part = bytes.subarray(position - offset, end - offset);
          next = await writeGroup(
            ctx,
            next,
            position,
            part,
            Math.max(next.length, end),
          );
          position = end;
        }
      },
    );

  const truncate = (folder, body, size) =>
    operate(
      folder,
      body,
      true,
      () => binary.truncate(folder, body, size),
      async ({ ctx, state }) => {
        if (size >= state.length) {
          if (size !== state.length) {
            await writeMeta(
              ctx,
              cipherState(size, state.ranges, state.highWater),
            );
          }
          return;
        }
        const end = Math.ceil(size / CIPHER_DATA);
        const trim = cipherBytes(Math.min(end, state.ranges.at(-1)?.[1] ?? 0));
        const tail = size % CIPHER_DATA;
        if (tail && cipherRangeAt(state.ranges, end - 1)) {
          await writeGroup(
            ctx,
            state,
            size,
            new Uint8Array(CIPHER_DATA - tail),
            size,
            trim,
          );
          return;
        }
        const ranges = replaceCipherRange(state.ranges, end, Infinity, null);
        const staged = {
          ...cipherState(size, ranges, state.highWater),
          redo: { trim },
        };
        await writeMeta(ctx, staged);
        await replay(ctx, staged);
      },
    );

  const size = (folder, body) =>
    operate(
      folder,
      body,
      false,
      () => binary.size(folder, body),
      async (opened) => {
        if (!opened) return -1;
        const { state, ctx } = opened;
        const allocated = state.ranges.at(-1)?.[1] ?? 0;
        const physical = allocated ? await binary.size(ctx.physical, body) : 0;
        if (physical < cipherBytes(allocated)) {
          throw codedError('ECORRUPT', 'Encrypted binary payload is truncated');
        }
        return state.length;
      },
    );
  // Removal needs no key, so it continues while keys are locked
  const remove = async (folder, body) => {
    const keyId = await policy(folder, false);
    if (!keyId) return binary.remove(folder, body);
    if (!isUuid(body)) throw new TypeError('Invalid encrypted body id');
    const namespace = namespaceOf(folder);
    const meta = binaryFolder(namespace, 'cipher-meta');
    const physical = binaryFolder(namespace, 'ciphertext');
    const name = `${body}.json`;
    const drop = async () => {
      await binary.remove(physical, body);
      await files.remove(meta, name);
      opened.delete(`${meta}/${name}`);
    };
    const step = () => files.protect(drop);
    return files.lock(`cipher:${namespace}:${body}`, 'exclusive', step);
  };
  const bodies = async (folder) => {
    const protectedKey = await policy(folder, false);
    if (!protectedKey) return binary.bodies(folder);
    const metas = binaryFolder(namespaceOf(folder), 'cipher-meta');
    const names = await files.list(metas);
    return names.map(jsonStem).filter((body) => body !== '');
  };
  // A body that does not change while its source is open has its metadata
  // opened once, and its sectors are read without the per-body lock
  const open = (folder, body) => {
    if (!keyFor(namespaceOf(folder))) return binary.open(folder, body);
    let opening = null;
    const read = async (offset, length) => {
      opening ??= operate(
        folder,
        body,
        false,
        () => null,
        (value) => value,
      );
      const current = opening;
      try {
        return await readOpened(await current, offset, length);
      } catch (error) {
        // Metadata opened in an ended session is opened again after unlock
        if (error?.code === 'ELOCKED' && opening === current) opening = null;
        throw error;
      }
    };
    return { read };
  };

  // Lock drops opened metadata and policies; the namespaces whose policy
  // was read as encrypted are the ones in use
  const cipher = {
    isEncrypted: (namespace) => keyFor(namespace) !== null,
    // The key of a namespace without a stored policy is created before
    // any boundary, so its policy boundary only finds it
    async prepare(namespace) {
      const keyId = keyFor(namespace);
      if (!keyId || policies.has(namespace)) return;
      const root = binaryRoot(namespace);
      const stored = await readJsonState(files, root, 'encryption.json');
      if (stored === undefined) await access.loadOrCreate(keyId, 'data');
    },
    namespaces() {
      const found = [];
      for (const entry of policies) if (entry[1]) found.push(entry[0]);
      return found;
    },
    wipe() {
      opened.clear();
      policies.clear();
    },
  };

  // Descriptor access establishes the persistent namespace policy before any
  // pending/sealed handle is exposed, including plaintext streaming handles.
  const checked =
    (method, create) =>
    async (folder, ...args) => {
      await policy(folder, create);
      return files[method](folder, ...args);
    };
  return {
    ...files,
    read: checked('read', false),
    write: checked('write', true),
    list: checked('list', false),
    remove: checked('remove', false),
    binary: { read, write, open, size, truncate, remove, bodies },
    cipher,
  };
};

module.exports = { binaryCipherFiles, binaryRoot, binaryFolder };
