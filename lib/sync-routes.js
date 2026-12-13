'use strict';

const { copyJson, codedError, isUuid } = require('./format.js');
const { binaryReference, binaryIdentity } = require('./binary.js');
const { accessDenied, clientOf } = require('./permissions.js');
const { remoteContract } = require('./contract.js');
const {
  SYNC_STORAGE,
  SYNC_UNIT,
  combinedSignal,
  REMOTE_STATUS,
  anchorResource,
} = require('./sync-common.js');
const {
  decodeMessage,
  encodeMessage,
  missingRanges,
  withTransfer,
  binaryGrant,
  transferPlan,
  keyedSignal,
  lanePrefix,
  transfer,
  invalidRanges,
  stopStream,
} = require('./sync-transfer.js');
const {
  isExportable,
  exportSnapshot,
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
  EUNIQUE: 'Unique constraint violation',
  ELIMIT: 'Limit exceeded',
  ENOTFOUND: 'Not found',
  EBUSY: 'Resource is busy',
  ENOANCHOR: 'Anchoring is off',
  EUNTRUSTED: 'Not trusted',
};

const MAX_TIMER = 2 ** 31 - 1;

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
  const recordOf = async (resource) => {
    const read = () => internal.records.inspect(resource.id);
    const meta = (await internal.observe(read))?.meta;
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
  const entityOf = (name) => {
    try {
      return storage.entity(name);
    } catch {
      return null;
    }
  };
  const describe = async (resource) => {
    const entity = entityOf(resource.entity);
    if (!entity) return null;
    const read = () => internal.records.inspect(resource.id);
    const meta = (await internal.observe(read))?.meta ?? null;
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
  const clients = new Map();
  const revisions = pushImports(storage);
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
  // Only the record's readers hear of a registration, and only its id
  const wakeEditing = (client, access, resource) => {
    Promise.resolve()
      .then(() => editingPeer(storage, access).canRead(resource))
      .then((allowed) => {
        if (allowed !== true) return null;
        return client.emit(`${unit}/editing`, { id: resource.id });
      })
      .catch(() => {});
  };
  const watch = (client, access) => {
    if (clients.has(access.token)) return;
    const forget = () => {
      clients.delete(access.token);
      wake(client);
    };
    access.signal.addEventListener('abort', forget, { once: true });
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
      const task = invoke(method, args, context, releasing);
      active.add(task);
      try {
        return await task;
      } catch (error) {
        const code = error?.code;
        const status = REMOTE_STATUS[code];
        if (status === undefined) {
          throw codedError(500, 'Request failed', { cause: error });
        }
        return codedError(status, REMOTE_MESSAGE[code]);
      } finally {
        active.delete(task);
      }
    };

  const notify = (event) => {
    if (
      event.sync === 'local' ||
      storage.entity(event.entity).sync === 'local'
    ) {
      return;
    }
    const internal = storage[SYNC_STORAGE];
    let snapshot = null;
  };
  const binary = storage.binary;
  const contractRoutes = {};
  if (typeof options.authorizeContract === 'function') {
    for (const name of ['invokeContract', 'contractEvidence']) {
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
      const missing = async (draft) => missingRanges(await draft.progress());
    }),
    readRanges: route(async (args, context, access, signal) => {
      const ref = binaryReference(args.reference);
      const authorize = binaryGrant(access, 'read', ref);
      await authorize();
      try {
        const key = access.cipher;
        const plan = transferPlan(args.ranges, reader.manifest, key);
        const stream = streamsOf(context).createStream(
          binaryIdentity(ref),
          plan.length,
          args.streamId,
        );
        const prefix = lanePrefix(unit, 'download', ref);
        const lane = { prefix, key, authorize, reader };
      } finally {
        await reader.close();
      }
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
        const lane = { prefix, key, authorize, draft };
      };
      try {
      } catch (error) {
        await stopStream(readable);
        throw error;
      }
    }),
    finish: route(async ({ reference }, context, access, signal) => {
      const ref = binaryReference(reference);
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
      const seal = (draft) => draft.seal({ signal, authorize, published });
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
};

module.exports = {
  registerStorage,
};
