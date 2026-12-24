'use strict';

const { copyJson, codedError } = require('./format.js');
const { isRecordId } = require('./format.js');
const { combinedSignal, trimOldest } = require('./format.js');
const { binaryReference, binaryIdentity } = require('./binary.js');
const { accessDenied, clientOf } = require('./permissions.js');
const { remoteContract } = require('./contract.js');
const { editingRoute } = require('./editing.js');
const { SYNC_STORAGE, SYNC_UNIT, REMOTE_STATUS } = require('./sync-common.js');
const {
  decodeRequest,
  encodeMessage,
  requestNonce,
  pullRequest,
  missingRanges,
  withTransfer,
  binaryGrant,
  transferPlan,
  keyedSignal,
  lanePrefix,
  transfer,
  invalidRanges,
  stopStream,
  forgetUpload,
} = require('./sync-transfer.js');
const {
  isExportable,
  exportSnapshot,
  snapshotDecision,
  currentRead,
  exportPage,
  checkPage,
  readRevisionNodes,
} = require('./sync-export.js');
const {
  pushImports,
  acknowledgeCursor,
  importPage,
} = require('./sync-import.js');

// Remote callers see this text instead of the library message and its ids
const REMOTE_MESSAGE = {
  EACCESS: 'Access denied',
  ECONTRACT: 'Contract request did not complete',
  EPROTOCOL: 'Invalid request',
  ECIPHER: 'Invalid cipher text',
  ESCHEMA: 'Schema violation',
  ECONFLICT: 'Conflict',
  EIMMUTABLE: 'Conflict',
  EUNIQUE: 'Unique constraint violation',
  ECLOCK: 'Record time is ahead of the clock',
  ESCOPE: 'Scope conflict',
  EENTITY: 'Entity conflict',
  ELIMIT: 'Limit exceeded',
  ENOTFOUND: 'Not found',
  EBUSY: 'Resource is busy',
  ELOCKED: 'Storage is locked',
  EUNTRUSTED: 'Not trusted',
  EDETACHED: 'Storage service is closing',
};
// Routes of one storage service. An application lists the ones it exposes
const BINARY_ROUTES = [
  'release',
  'manifest',
  'prepare',
  'readRanges',
  'writeRanges',
  'finish',
];
const RECORD_ROUTES = [
  'boundary',
  'confirmed',
  'exportPage',
  'revisionNodes',
  'importPage',
  'editing',
];
const CONTRACT_ROUTES = ['invokeContract', 'contractEvidence'];

const MAX_TIMER = 2 ** 31 - 1;
const MAX_COUNT = Number.MAX_SAFE_INTEGER;
// Binary handles one grant holds at once, and how long a transfer waits for
// a peer that moves no bytes
const MAX_TRANSFERS = 16;
const TRANSFER_IDLE = 30000;
// Pushed imports one client has open, and how long one waits for its pusher.
// The wait lasts until the whole next page has arrived: up to 2.7 MiB in a
// sealed call, which 80 kbit/s bring in time. The table stays bounded by its
// counts, so a long wait only keeps the staging of an import nobody replaced
const CLIENT_IMPORTS = 2;
const IMPORT_IDLE = 5 * 60 * 1000;
// Stale wake checks one client keeps for its filter, oldest dropped first
const MAX_PENDING_WAKES = 1024;
// How long the notices of one client wait for a check of the application
const NOTICE_WAIT = 30000;

// A refused pushed record is named in the answer by its public message
const publicRefusal = (code) => ({ code, message: REMOTE_MESSAGE[code] });

// Resolves when every task has settled or the time has passed. With `holds`
// the wait keeps the process alive
const settleWithin = async (tasks, ms, holds = true) => {
  let timer = null;
  const expired = new Promise(
    (resolve) => void (timer = setTimeout(resolve, Math.min(ms, MAX_TIMER))),
  );
  if (!holds) timer.unref?.();
  try {
    await Promise.race([Promise.allSettled([...tasks]), expired]);
  } finally {
    clearTimeout(timer);
  }
};

// Routes never wait for unlock: a locked namespace answers ELOCKED at once
const routeEntry = (signal) => ({ wait: false, remote: true, signal });

// A grant that requires an upload of its own transfers into its own drafts
// and never learns whether the binary was there before
const uploadEntry = (signal, access, prepared) => ({
  ...routeEntry(signal),
  uploads: access.uploads,
  prepared,
});

const limitOption = (value, preset, maximum) => {
  if (value === undefined) return preset;
  const isLimit = Number.isSafeInteger(value) && value > 0;
  if (isLimit && value <= maximum) return value;
  throw new RangeError('Invalid storage service limit');
};

// Each grant has a share of the binary handles of the storage
const createShares = (limit) => {
  const counts = new Map();
  return async (token, operation) => {
    const count = counts.get(token) ?? 0;
    if (count >= limit) {
      throw codedError('ELIMIT', 'Binary transfer limit of the grant reached');
    }
    counts.set(token, count + 1);
    try {
      return await operation();
    } finally {
      const left = counts.get(token) - 1;
      if (left > 0) counts.set(token, left);
      else counts.delete(token);
    }
  };
};

const streamsOf = (context) => {
  const hasStreams = typeof context.getStream === 'function';
  return hasStreams ? context : context.client;
};

// A grant's view of edit registrations (N5 3.5): its attested replica,
// `write` to register, `read` to see other registrations. Rules that need
// values and read filters are checked against the current record without
// waiting for keys; any failure but a locked key denies (fail closed)
const editingPeer = (storage, access) => {
  const internal = storage[SYNC_STORAGE];
  const metaOf = (id) => internal.observe(() => internal.records.meta(id));
  const recordOf = async (resource) => {
    const meta = await metaOf(resource.id);
    const isSame =
      meta?.entity === resource.entity && meta.scope === resource.scope;
    return isSame ? meta : null;
  };
  const withData = async (resource, check) => {
    try {
      const meta = await recordOf(resource);
      if (!meta || meta.deleted) return false;
      const snapshot = await internal.immediate.readRecord(resource.id);
      if (snapshot?.revision !== meta.revision) return false;
      const allowed = await check(copyJson(meta), snapshot.data);
      return allowed === true;
    } catch (error) {
      if (error?.code === 'ELOCKED') throw error;
      return false;
    }
  };
  const describe = async (resource) => {
    const entity = internal.entities.get(resource.entity);
    if (!entity) return null;
    const meta = await metaOf(resource.id);
    const isOther =
      meta &&
      (meta.entity !== resource.entity || meta.scope !== resource.scope);
    if (isOther) return null;
    const local = entity.sync === 'local' || meta?.sync === 'local';
    return { strategy: meta?.strategy ?? entity.strategy, local };
  };
  // Only what `exportPage` gives this grant, at the record's current
  // policy: never a local entity or a record made local, and versioned
  // records only to grants that receive their history
  const canRead = async (resource) => {
    const meta = await recordOf(resource);
    if (!meta || !isExportable(internal, meta, access)) return false;
    const isVersioned = meta.strategy === 'versioned';
    if (isVersioned && !access.allowHistory(meta)) return false;
    if (!access.needsData) return access.canRead(copyJson(meta), null);
    return withData(resource, (current, data) => access.canRead(current, data));
  };
  const canWrite = (resource) => {
    if (access.permit('write', resource)) return true;
    return withData(resource, (meta, data) =>
      access.permit('write', meta, data),
    );
  };
  return { replica: access.replica, canRead, canWrite, describe };
};

// Server role: one Metacom unit for record and binary exchange

// A route name is one of the known ones, with a host access value; routes
// that this service cannot serve are an error, not a silent omission.
// The caller's object is read once: only the returned entries are used
const checkRoutes = (methods, options) => {
  const isObject = methods && typeof methods === 'object';
  if (!isObject || Array.isArray(methods)) {
    throw new TypeError('Storage routes are required');
  }
  const names = Object.keys(methods);
  if (names.length === 0) throw new TypeError('Storage routes are required');
  const entries = [];
  const known = new Set(BINARY_ROUTES);
  if (!options.binaryOnly) {
    for (const name of RECORD_ROUTES) known.add(name);
    if (typeof options.authorizeContract === 'function') {
      for (const name of CONTRACT_ROUTES) known.add(name);
    }
  }
  for (const name of names) {
    if (!known.has(name)) throw new TypeError(`Unknown storage route ${name}`);
    const access = methods[name];
    if (typeof access !== 'string' || access === '') {
      throw new TypeError(`Invalid access of storage route ${name}`);
    }
    entries.push([name, access]);
  }
  return entries;
};

// Routes are registered once per access value; a failure removes the rest
const registerRoutes = (host, unit, entries, table) => {
  const groups = new Map();
  for (const [name, access] of entries) {
    const group = groups.get(access) ?? {};
    group[name] = table[name];
    groups.set(access, group);
  }
  const removers = [];
  try {
    for (const [access, group] of groups) {
      const remove = host.register(unit, group, { access });
      if (typeof remove !== 'function') {
        throw new TypeError('Host register must return an unregister function');
      }
      removers.push(remove);
    }
  } catch (error) {
    for (const remove of removers) {
      try {
        remove();
      } catch {
        // The registration failure is the one to report
      }
    }
    throw error;
  }
  return removers;
};

const registerStorage = (host, storage, options = {}) => {
  const permissions = options.permissions;
  if (!permissions) throw new TypeError('Permissions are required');
  const entries = checkRoutes(options.methods, options);
  const unit = options.unit ?? SYNC_UNIT;
  const { maxTransfers, transferIdle } = options;
  const share = createShares(
    limitOption(maxTransfers, MAX_TRANSFERS, MAX_COUNT),
  );
  const idle = limitOption(transferIdle, TRANSFER_IDLE, MAX_TIMER);
  const clients = new Map();
  const { clientImports, importIdle } = options;
  const revisions = pushImports(storage, {
    clientImports: limitOption(clientImports, CLIENT_IMPORTS, MAX_COUNT),
    idle: limitOption(importIdle, IMPORT_IDLE, MAX_TIMER),
  });
  const controller = new AbortController();
  const lifetime = combinedSignal(
    controller.signal,
    storage[SYNC_STORAGE].signal,
  );
  const sessions = new WeakMap();
  const active = new Set();
  let closing = null;
  let refusing = false;
  lifetime.throwIfAborted();

  const wake = (client) => {
    Promise.resolve()
      .then(() => client.emit(`${unit}/change`, {}))
      .catch(() => {});
  };
  const tellEditing = async ({ client, access }, resource) => {
    const allowed = await editingPeer(storage, access).canRead(resource);
    if (allowed !== true) return;
    const sent = client.emit(`${unit}/editing`, { id: resource.id });
    Promise.resolve(sent).catch(() => {});
  };
  const watch = (client, access) => {
    if (clients.has(access.token)) return;
    const forget = () => {
      clients.delete(access.token);
      wake(client);
    };
    access.signal.addEventListener('abort', forget, { once: true });
    const pending = new Set();
    const editing = new Map();
    const entry = {
      client,
      access,
      forget,
      pending,
      settling: false,
      dirty: false,
      editing,
      telling: false,
    };
    clients.set(access.token, entry);
  };

  const invoke = async (method, args, context, releasing) => {
    // Releasing a grant only reduces privilege, so it is served until the
    // lifetime signal aborts
    if (refusing && !releasing) {
      throw codedError('EDETACHED', 'Storage service closing');
    }
    lifetime.throwIfAborted();
    const access = permissions.use(args?.token, context);
    let session = sessions.get(access.signal);
    if (!session) {
      session = combinedSignal(lifetime, access.signal);
      sessions.set(access.signal, session);
    }
    session.throwIfAborted();
    // The session signal outlives a call. The call signal also follows the
    // caller's cancel; releasing a grant is never skipped by a cancel
    const signal = releasing
      ? session
      : combinedSignal(session, context?.signal);
    signal.throwIfAborted();
    const result = await method(
      args ?? {},
      context,
      { ...access, signal: session },
      signal,
    );
    if (!releasing) signal.throwIfAborted();
    return result;
  };

  // Operational failures are returned with their status and a fixed message,
  // anything else is a generic failure whose cause stays on the server
  const route =
    (method, releasing = false) =>
    async (args, context) => {
      const signal = context?.signal;
      const task = invoke(method, args, context, releasing);
      active.add(task);
      try {
        return await task;
      } catch (error) {
        // A host can stop an active call during shutdown. Only its own
        // abort reason warrants a public 503, never an arbitrary exception.
        const shutdown =
          signal?.aborted && error === signal.reason && error?.code === 503;
        const code = shutdown ? 'EDETACHED' : error?.code;
        const status = REMOTE_STATUS[code];
        if (status === undefined) {
          throw codedError(500, 'Request failed', { cause: error });
        }
        return codedError(status, REMOTE_MESSAGE[code]);
      } finally {
        active.delete(task);
      }
    };

  // A check that a commit made stale is never dropped: the record stays
  // pending for the client and is checked again from the current state
  // until it is allowed (the client is woken and its pull reads
  // everything), denied or the client is gone. A check is stale only when
  // another commit landed during it, and every commit notifies, so passes
  // follow commits: one pass per notice, coalesced while one runs, and
  // ids still stale wait for the next commit. Waking on a stale check
  // would tell the client of a commit no single state of the store let it
  // read, when the filter read other records at different moments
  const isWatching = (entry) =>
    !lifetime.aborted && clients.get(entry.access.token) === entry;
  // The decision on one record, or null when its check outlasts the wait. A
  // later answer is still told; one that a commit made stale is asked again,
  // so there are no more checks than commits
  const settleCheck = async (entry, id) => {
    const { client, access } = entry;
    const internal = storage[SYNC_STORAGE];
    const decide = () =>
      exportSnapshot(internal, id, null, access)
        .then((shared) => snapshotDecision(internal, shared, access))
        .catch(() => 'denied');
    let result = null;
    let isLate = false;
    const check = async () => {
      result = await decide();
      if (!isLate) return;
      let decision = result;
      while (decision === 'stale' && isWatching(entry)) {
        decision = await decide();
      }
      if (decision === 'allowed' && isWatching(entry)) wake(client);
    };
    await settleWithin([check()], NOTICE_WAIT, false);
    isLate = result === null;
    return result;
  };
  const settlePass = async (entry) => {
    const { client, pending } = entry;
    for (const id of [...pending]) {
      if (!isWatching(entry)) return;
      if (!pending.has(id)) continue;
      // Taken out first: a request that comes during the check stays
      pending.delete(id);
      const decision = await settleCheck(entry, id);
      if (decision === 'stale') {
        pending.add(id);
        trimOldest(pending, MAX_PENDING_WAKES);
      }
      if (decision === 'allowed') {
        pending.clear();
        wake(client);
        return;
      }
    }
  };
  const settle = async (entry) => {
    entry.settling = true;
    try {
      do {
        entry.dirty = false;
        await settlePass(entry);
      } while (entry.dirty && entry.pending.size > 0 && isWatching(entry));
    } finally {
      entry.settling = false;
    }
  };
  const schedule = (entry) => {
    if (entry.settling) entry.dirty = true;
    else if (entry.pending.size > 0) settle(entry).catch(() => {});
  };
  // The commit that made the check stale may have notified before the id
  // was pending, so adding it takes that commit's pass. A wake is a hint
  // and the client's next pull reads everything, so dropping the oldest
  // id past the cap only delays a wake and tells the client nothing
  const recheck = (entry, id) => {
    const { pending } = entry;
    pending.delete(id);
    pending.add(id);
    trimOldest(pending, MAX_PENDING_WAKES);
    schedule(entry);
  };

  const notify = (event) => {
    // Every commit moves the store on: pending checks get their pass
    for (const entry of clients.values()) schedule(entry);
    if (
      event.sync === 'local' ||
      storage.entity(event.entity).sync === 'local'
    ) {
      return;
    }
    const internal = storage[SYNC_STORAGE];
    let snapshot = null;
    for (const entry of clients.values()) {
      const { client, access } = entry;
      if (access.needsData) {
        snapshot ??= exportSnapshot(internal, event.id, null, access);
        snapshot
          .then((shared) => snapshotDecision(internal, shared, access))
          .then((decision) => {
            if (decision === 'allowed') wake(client);
            if (decision === 'stale') recheck(entry, event.id);
          })
          .catch(() => {});
        continue;
      }
      if (access.permit('read', event)) wake(client);
    }
  };
  // Only the record's readers hear of a registration, and only its id. One
  // check runs at a time for a client, and requests made meanwhile for one
  // record share the next
  // A check that never ends must not end the notices of its client: after
  // the wait the next one starts, and a late answer is still told
  const settleEditing = async (entry) => {
    const { editing } = entry;
    for (const [id, resource] of editing) {
      if (!isWatching(entry)) break;
      editing.delete(id);
      await settleWithin([tellEditing(entry, resource)], NOTICE_WAIT, false);
    }
    entry.telling = false;
  };
  const notifyEditing = (event) => {
    if (storage.entity(event.entity).sync === 'local') return;
    const { id, entity, scope } = event;
    const resource = { id, entity, scope };
    for (const entry of clients.values()) {
      const { editing } = entry;
      editing.delete(id);
      editing.set(id, resource);
      trimOldest(editing, MAX_PENDING_WAKES);
      if (entry.telling) continue;
      entry.telling = true;
      Promise.resolve().then(() => settleEditing(entry));
    }
  };
  const binary = storage.binary;
  const contractRoutes = {};
  if (typeof options.authorizeContract === 'function') {
    for (const name of CONTRACT_ROUTES) {
      contractRoutes[name] = route(async (args, context, access, signal) => {
        const tag = [unit, name, access.token, requestNonce(args)];
        try {
          const sent = [...tag, 'request'];
          const request = await decodeRequest(access, sent, args);
          const result = await remoteContract(
            storage,
            name,
            request,
            options.authorizeContract,
            context,
            access,
            { immediate: storage[SYNC_STORAGE].immediate, signal },
          );
          signal.throwIfAborted();
          return encodeMessage(access.cipher, [...tag, 'reply'], result);
        } catch (error) {
          const code = REMOTE_STATUS[error.code] ? error.code : 'ECONTRACT';
          throw codedError(code, 'Contract request did not complete');
        }
      });
    }
  }
  const binaryRoutes = {
    release: route(
      (_args, _context, access) => permissions.revoke(access.token),
      true,
    ),
    manifest: route(async ({ reference }, context, access) => {
      const ref = binaryReference(reference);
      await access.binary('read', ref);
      return binary.manifest(ref);
    }),
    prepare: route(async (args, context, access, signal) => {
      const ref = binaryReference(args.reference);
      await access.binary('write', ref);
      const manifest = await binary.validateManifest(ref, args.manifest);
      const target = { ...ref, size: manifest.size };
      if (!access.uploads) {
        const isPresent = await binary.has(target, routeEntry(signal));
        if (isPresent) return [];
      }
      const missing = async (draft) => missingRanges(await draft.progress());
      const settings = uploadEntry(signal, access);
      return share(access.token, () =>
        withTransfer(binary, target, manifest, missing, settings),
      );
    }),
    readRanges: route(async (args, context, access, signal) => {
      const ref = binaryReference(args.reference);
      const authorize = binaryGrant(access, 'read', ref);
      await authorize();
      const send = async () => {
        const reader = await binary.openSealed(ref, routeEntry(signal));
        try {
          const key = access.cipher;
          const plan = transferPlan(args.ranges, reader.manifest, key);
          const keyed = keyedSignal(storage, ref.namespace, signal);
          keyed.throwIfAborted();
          const stream = streamsOf(context).createStream(
            binaryIdentity(ref),
            plan.length,
            args.streamId,
          );
          const prefix = lanePrefix(unit, 'download', ref);
          const lane = { prefix, key, authorize, idle, reader };
          await transfer(stream, plan, lane, keyed);
        } finally {
          await reader.close();
        }
      };
      return share(access.token, send);
    }),
    writeRanges: route(async (args, context, access, signal) => {
      const ref = binaryReference(args.reference);
      const authorize = binaryGrant(access, 'write', ref);
      await authorize();
      if (ref.size === undefined) throw invalidRanges();
      const readable = streamsOf(context).getStream(args.streamId);
      const receive = async (draft) => {
        const key = access.cipher;
        const { manifest } = draft;
        if (!manifest) throw invalidRanges();
        const plan = transferPlan(args.ranges, manifest, key);
        if (readable.size !== plan.length) {
          throw codedError('EPROTOCOL', 'Invalid transfer length');
        }
        const prefix = lanePrefix(unit, 'upload', ref);
        const lane = { prefix, key, authorize, idle, draft };
        const keyed = keyedSignal(storage, ref.namespace, signal);
        await transfer(readable, plan, lane, keyed);
      };
      try {
        const settings = uploadEntry(signal, access, args.prepared);
        return await share(access.token, () =>
          withTransfer(binary, ref, undefined, receive, settings),
        );
      } catch (error) {
        await stopStream(readable);
        throw error;
      }
    }),
    finish: route(async (args, context, access, signal) => {
      const ref = binaryReference(args.reference);
      await access.binary('write', ref);
      if (ref.size === undefined) throw invalidRanges();
      const publish = options.publishBinary;
      const verify =
        access.verifyBinary ??
        (publish && ((sealed, read) => publish(sealed, context, read)));
      const authorize = async (sealed, read) => {
        await access.binary('write', sealed);
        const allowed = verify ? await verify(sealed, read) : true;
        if (allowed !== true) throw accessDenied();
        await access.binary('write', sealed);
        return true;
      };
      const published = access.publishedBinary;
      const reuse = Boolean(access.uploads);
      const finish = async () => {
        const isPresent = reuse
          ? false
          : await binary.has(ref, routeEntry(signal));
        if (isPresent) {
          const reader = await binary.openSealed(ref, routeEntry(signal));
          try {
            const sealed = { ...ref, size: reader.size };
            await authorize(sealed, (offset, length) =>
              reader.read(offset, length),
            );
            await published?.(sealed);
            return sealed;
          } finally {
            await reader.close();
          }
        }
        const seal = (draft) =>
          draft.seal({ signal, authorize, published, reuse });
        const settings = uploadEntry(signal, access, args.prepared);
        const sealed = await withTransfer(
          binary,
          ref,
          undefined,
          seal,
          settings,
        );
        forgetUpload(access.uploads, ref);
        return sealed;
      };
      return share(access.token, finish);
    }),
  };
  const recordRoutes = {
    boundary: route(async (_args, context, access) => {
      watch(clientOf(context), access);
      const internals = storage[SYNC_STORAGE];
      const cursor = await internals.journal.cursor();
      return { replica: storage.replica, ...cursor };
    }),
    confirmed: route(async (args, context, access, signal) => {
      const tag = [unit, 'confirmed', access.token, requestNonce(args)];
      const sent = [...tag, 'request'];
      const request = await decodeRequest(access, sent, args);
      const { id, revision } = request ?? {};
      const grant = { ...access, signal };
      const isCurrent = await currentRead(storage, id, revision, grant);
      return encodeMessage(access.cipher, [...tag, 'reply'], isCurrent);
    }),
    exportPage: route(async (args, context, access, signal) => {
      const { cursor, selection, limit, snapshots } = args;
      const request = pullRequest(args, access.cipher);
      await acknowledgeCursor(storage, access, cursor, selection);
      const page = await exportPage(storage, cursor, {
        access: { ...access, signal },
        selection,
        limit,
        snapshots,
      });
      const tag = [unit, 'pull', access.token, request];
      const reply = await encodeMessage(access.cipher, tag, page);
      checkPage(page);
      return reply;
    }),
    revisionNodes: route(async (args, context, access, signal) => {
      const { cipher, token } = access;
      const nonce = requestNonce(args);
      const sent = [unit, 'revision-request', token, nonce];
      const input = await decodeRequest(access, sent, args);
      const { offer, cursor, known, floor } = input;
      const page = await readRevisionNodes(storage, offer, cursor, {
        access: { ...access, signal },
        known,
        floor,
      });
      const tag = [unit, 'revision-response', token, nonce];
      const reply = await encodeMessage(cipher, tag, page);
      checkPage(page);
      return reply;
    }),
    importPage: route(async (args, context, access, signal) => {
      const nonce = requestNonce(args);
      const sent = [unit, 'push', access.token, nonce];
      const message = await decodeRequest(access, sent, args);
      const internal = storage[SYNC_STORAGE];
      // The rest of a page is applied, and the pusher lists what is named
      const refused = [];
      const refuse = (record, error) => {
        if (!isRecordId(record?.id)) throw error;
        refused.push({ id: record.id, ...publicRefusal(error.code) });
      };
      let progress = null;
      if (Array.isArray(message)) {
        await importPage(storage, message, { access, signal, refuse });
      } else {
        const client = clientOf(context);
        progress = await revisions.exchange(message, access, client);
        const code = progress.refused;
        if (code) progress = { ...progress, refused: publicRefusal(code) };
      }
      const ack = await internal.observe(() => internal.journal.cursor());
      const tag = [unit, 'ack', access.token, nonce];
      return encodeMessage(access.cipher, tag, {
        ack,
        progress,
        refused,
      });
    }),
    // Advisory registrations (D11.5, D11.6): never a lock on any write
    editing: route(async (args, context, access, signal) => {
      const tag = [unit, 'editing', access.token, requestNonce(args)];
      const sent = [...tag, 'request'];
      const request = await decodeRequest(access, sent, args);
      signal.throwIfAborted();
      const registry = storage[SYNC_STORAGE].edits();
      const peer = editingPeer(storage, access);
      const reply = await editingRoute(registry, request, peer);
      signal.throwIfAborted();
      return encodeMessage(access.cipher, [...tag, 'reply'], reply);
    }),
  };
  const table = Object.assign(
    Object.create(null),
    binaryRoutes,
    contractRoutes,
    recordRoutes,
  );
  let removers = null;
  try {
    removers = registerRoutes(host, unit, entries, table);
  } catch (error) {
    // A group that the host kept is still callable and nobody can close it
    controller.abort(codedError('EDETACHED', 'Storage service closed'));
    throw error;
  }
  // Only the boundary route watches changes
  const watches = entries.some(([name]) => name === 'boundary');
  const isEditing = entries.some(([name]) => name === 'editing');
  const hearsEditing = watches && isEditing;
  if (watches) storage.on('change', notify);
  if (hearsEditing) storage.on('editing', notifyEditing);

  // Calls that are still active when the grace ends are cancelled, and the
  // closing waits for each of them: a write is never abandoned half done
  const shutdown = async (grace) => {
    refusing = true;
    if (grace > 0 && active.size > 0) await settleWithin(active, grace);
    controller.abort(codedError('EDETACHED', 'Storage service closed'));
    await Promise.allSettled(active);
    await revisions.clear();
    if (watches) storage.off('change', notify);
    if (hearsEditing) storage.off('editing', notifyEditing);
    for (const { access, forget } of clients.values()) {
      access.signal.removeEventListener('abort', forget);
    }
    clients.clear();
    const failures = [];
    for (const remove of removers) {
      try {
        remove();
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length > 0) throw failures[0];
  };

  return {
    unit,
    close({ grace = 0 } = {}) {
      if (closing) return closing;
      const isValid = Number.isFinite(grace) && grace >= 0;
      if (!isValid) return Promise.reject(new TypeError('Invalid grace'));
      closing = shutdown(grace);
      return closing;
    },
  };
};

module.exports = {
  registerStorage,
};
