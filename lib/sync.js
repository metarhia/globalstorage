'use strict';

const { Emitter, generateUUID } = require('metautil');

const { report } = require('./utils.js');
const { Permissions } = require('./permissions.js');
const { syncEncryption, sealSync, openSync } = require('./encryption.js');
const {
  serveBinaryManifest,
  serveBinaryChunk,
  serveBinaryUpload,
  serveBinaryPut,
  fetchBinary,
  uploadBinary,
  syncBinaryPins,
} = require('./binary-sync.js');

const activeUplinks = new WeakMap();
const MAX_SUBSCRIBERS = 512;
const MAX_EXCHANGE = 32;
const MAX_SCAN_PAGES = 8;
const ACCESS_DENIED = 403;
const SYNC_CONFLICT = 409;
const MAX_CONFLICT_RETRIES = 3;

class SyncError extends Error {
  constructor(message, code) {
    super(message);
    this.code = code;
  }
}

const sessionChanged = () =>
  new SyncError('Sync session changed', SYNC_CONFLICT);

const checkSession = (signal) => {
  if (signal.aborted) throw sessionChanged();
};

const syncToken = (value) =>
  typeof value === 'string' && value.length > 0 && value.length <= 128;

const resumeExchange = (cursor) =>
  cursor?.mode === 'recent' && cursor.position === cursor.horizon
    ? { position: cursor.position }
    : cursor;

class SyncService {
  #replica;
  #unit;
  #session;
  #relay;
  #validate;
  #encryption;
  #clients = new Map();
  #listener;
  #closed = false;
  api;

  constructor(replica, options) {
    const {
      unit = 'sync',
      session,
      relay = false,
      validate,
      encryption,
    } = options ?? {};
    if (typeof session !== 'function') {
      throw new TypeError('Sync requires an authenticated session resolver');
    }
    if (validate !== undefined && typeof validate !== 'function') {
      throw new TypeError('Invalid sync record validator');
    }
    this.#replica = replica;
    this.#unit = unit;
    this.#session = session;
    this.#relay = relay;
    this.#validate = validate;
    this.#encryption = syncEncryption(encryption);
    this.#listener = (event) => this.#announce(event);
    replica.on('change', this.#listener);
    this.api = {
      subscribe: (args, context) => this.#subscribe(context),
      pull: (args, context) => this.#pull(args, context),
      push: (args, context) => this.#push(args, context),
      binaryManifest: async (args, context) => {
        const grant = await this.#grant(this.#link(context), context);
        return serveBinaryManifest(this.#replica, args, {
          ...grant,
          encryption: this.#encryption,
        });
      },
      binaryChunk: async (args, context) => {
        const link = this.#link(context);
        const grant = await this.#grant(link, context);
        return serveBinaryChunk(this.#replica, link.client, args, {
          ...grant,
          encryption: this.#encryption,
        });
      },
      binaryUpload: async (args, context) => {
        const link = this.#link(context);
        const grant = await this.#grant(link, context);
        const result = await serveBinaryUpload(this.#replica, args, grant);
        if (result.complete) this.#announce({ changes: [{ id: args.record }] });
        return result;
      },
      binaryPut: async (args, context) => {
        const link = this.#link(context);
        const grant = await this.#grant(link, context);
        return serveBinaryPut(this.#replica, link.client, args, {
          ...grant,
          encryption: this.#encryption,
        });
      },
    };
  }

  #link(context) {
    const client = context?.client;
    if (this.#closed || !client || typeof client.on !== 'function') {
      throw new SyncError('Sync connection is unavailable', ACCESS_DENIED);
    }
    const known = this.#clients.get(client);
    if (known) return known;
    if (this.#clients.size >= MAX_SUBSCRIBERS) {
      throw new SyncError('Too many sync connections', 503);
    }
    const link = {
      client,
      abort: new AbortController(),
      close: () => this.#disconnect(client),
      grant: null,
      granting: null,
      cursor: null,
      token: '',
      subscribed: false,
      busy: false,
      notifying: false,
      wakeup: null,
    };
    this.#clients.set(client, link);
    client.on('close', link.close);
    return link;
  }

  #disconnect(client) {
    const link = this.#clients.get(client);
    if (!link) return;
    this.#clients.delete(client);
    client.off?.('close', link.close);
    link.abort.abort();
  }

  #grant(link, context) {
    if (link.grant?.signal.aborted) {
      link.grant = null;
      link.cursor = null;
      link.token = '';
    }
    if (link.grant) return link.grant;
    link.granting ??= this.#openGrant(link, context).finally(() => {
      link.granting = null;
    });
    return link.granting;
  }

  async #openGrant(link, context) {
    const lifecycle = link.abort.signal;
    const permissions = await this.#session(context, lifecycle);
    checkSession(lifecycle);
    if (!(permissions instanceof Permissions)) {
      this.#disconnect(link.client);
      throw new SyncError('Sync access denied', ACCESS_DENIED);
    }
    const signal = AbortSignal.any([lifecycle, permissions.signal]);
    checkSession(signal);
    const validate = this.#validate
      ? (record, previous) => this.#validate(record, previous, context)
      : undefined;
    const grant = { permissions, signal, validate };
    link.grant = grant;
    return grant;
  }

  async #subscribe(context) {
    const link = this.#link(context);
    const { signal } = await this.#grant(link, context);
    await this.#replica.open();
    checkSession(signal);
    link.subscribed = true;
    return { source: this.#replica.id };
  }

  async #run(context, action) {
    const link = this.#link(context);
    if (link.busy) {
      throw new SyncError('Sync request already in progress', SYNC_CONFLICT);
    }
    link.busy = true;
    let grant;
    try {
      grant = await this.#grant(link, context);
      checkSession(grant.signal);
      return await action(link, grant);
    } catch (error) {
      if (grant) checkSession(grant.signal);
      throw error;
    } finally {
      link.busy = false;
    }
  }

  #pull(args, context) {
    return this.#run(context, async (link, { permissions, signal }) => {
      const replica = await this.#replica.open();
      checkSession(signal);
      const same = args?.source === replica.id && args?.cursor === link.token;
      const cursor = same ? resumeExchange(link.cursor) : null;
      const options = { permissions, signal };
      let page = await replica.exchange(cursor, options);
      for (
        let i = 1;
        page.records.length === 0 && page.more && i < MAX_SCAN_PAGES;
        i++
      ) {
        checkSession(signal);
        page = await replica.exchange(page.cursor, options);
      }
      checkSession(signal);
      const token = generateUUID();
      const records = await sealSync(
        this.#encryption,
        page.records,
        ['pull', replica.id, token, page.more],
        signal,
      );
      checkSession(signal);
      link.cursor = page.cursor;
      link.token = token;
      return {
        source: replica.id,
        cursor: link.token,
        records,
        more: page.more,
      };
    });
  }

  async #push(args, context) {
    return this.#run(context, async (link, grant) => {
      const records = await openSync(
        this.#encryption,
        args?.records,
        ['push'],
        grant.signal,
      );
      if (!Array.isArray(records) || records.length > MAX_EXCHANGE) {
        throw new SyncError('Invalid incoming records', 400);
      }
      const applied = await this.#replica.receive(records, {
        ...grant,
        relay: this.#relay,
      });
      checkSession(grant.signal);
      return { accepted: true, applied: applied.length };
    });
  }

  #announce(event) {
    for (const link of this.#clients.values()) {
      const grant = link.grant;
      if (!link.subscribed || !grant || grant.signal.aborted) {
        continue;
      }
      this.#notify(link, grant, event.changes).catch(() => {});
    }
  }

  async #notify(link, grant, changes) {
    const { permissions, signal } = grant;
    const visible = await this.#replica.observable(changes, permissions);
    if (!visible || signal.aborted) return;
    link.wakeup = grant;
    if (link.notifying) return;
    link.notifying = true;
    try {
      while (link.wakeup) {
        const next = link.wakeup;
        link.wakeup = null;
        if (next.signal.aborted) continue;
        try {
          await link.client.emit(`${this.#unit}/changed`, null);
        } catch {
          continue;
        }
      }
    } finally {
      link.notifying = false;
    }
  }

  close() {
    if (this.#closed) return;
    this.#closed = true;
    this.#replica.off('change', this.#listener);
    for (const client of this.#clients.keys()) this.#disconnect(client);
  }
}

const uplinkOptions = (options) => {
  const {
    unit = 'sync',
    name = 'uplink',
    endpoint,
    parent = null,
    session,
    relay = false,
    validate,
    encryption,
    maxTransfers = 8,
  } = options ?? {};
  if (
    typeof session !== 'function' ||
    typeof endpoint !== 'string' ||
    !endpoint
  ) {
    throw new TypeError(
      'Uplink requires a session resolver and a verified endpoint',
    );
  }
  if (validate !== undefined && typeof validate !== 'function') {
    throw new TypeError('Invalid sync record validator');
  }
  if (!Number.isSafeInteger(maxTransfers) || maxTransfers < 1) {
    throw new RangeError('Invalid uplink transfer limit');
  }
  return {
    unit,
    name,
    endpoint,
    parent,
    session,
    relay,
    validate,
    maxTransfers,
    encryption: syncEncryption(encryption),
  };
};

const openUplinkGrant = async (link) => {
  link.inbound = null;
  link.outbound = null;
  const lifecycle = link.abort.signal;
  const permissions = await link.options.session(lifecycle);
  lifecycle.throwIfAborted();
  if (!(permissions instanceof Permissions)) {
    throw new SyncError('Uplink access denied', ACCESS_DENIED);
  }
  const signal = AbortSignal.any([lifecycle, permissions.signal]);
  checkSession(signal);
  const grant = { permissions, signal };
  link.grant = grant;
  link.pinsRequested = true;
  return grant;
};

const uplinkGrant = (link) => {
  if (link.grant && !link.grant.signal.aborted) return link.grant;
  link.granting ??= openUplinkGrant(link).finally(() => {
    link.granting = null;
  });
  return link.granting;
};

class Uplink extends Emitter {
  #replica;
  #metacom;
  #options;
  #connection = null;
  #lifetime = null;
  #ready = Promise.withResolvers();
  #transfers = 0;
  #opening = () => this.#connected();
  #closing = () => this.#disconnected();
  #changed = () => {
    this.#request();
    this.#requestPins();
  };
  #pinned = () => this.#requestPins();
  #local = async ({ origin, changes }) => {
    const link = this.#connection;
    if (!link || origin === this.#options.name) return;
    const grant = link.grant;
    const permissions = grant?.signal.aborted ? undefined : grant?.permissions;
    try {
      const visible = await this.#replica.observable(changes, permissions);
      if (visible && this.#connection === link) this.#request();
    } catch (error) {
      if (!grant?.signal.aborted && !link.abort.signal.aborted) throw error;
    }
  };

  constructor(replica, metacom, options) {
    super();
    this.#replica = replica;
    this.#metacom = metacom;
    this.#options = uplinkOptions(options);
    this.binary = Object.freeze({
      download: (id, options) => this.#transfer(fetchBinary, id, options),
      upload: (id, options) => this.#transfer(uploadBinary, id, options),
      pin: (id, pinned) => this.#pin(id, pinned),
    });
  }

  get link() {
    const { endpoint, parent } = this.#options;
    return { endpoint, parent };
  }

  start() {
    const active = activeUplinks.get(this.#replica);
    if (active === this) return;
    if (active) throw new Error('An uplink is already active');
    activeUplinks.set(this.#replica, this);
    this.#lifetime = new AbortController();
    this.#replica.on('change', this.#local);
    this.#replica.on('pin', this.#pinned);
    this.#metacom.on('open', this.#opening);
    this.#metacom.on('close', this.#closing);
    if (this.#metacom.active) this.#connected();
  }

  stop() {
    if (activeUplinks.get(this.#replica) !== this) return;
    this.#lifetime.abort();
    this.#disconnected();
    this.#replica.off('change', this.#local);
    this.#replica.off('pin', this.#pinned);
    this.#metacom.off('open', this.#opening);
    this.#metacom.off('close', this.#closing);
    activeUplinks.delete(this.#replica);
  }

  async switch(metacom, options, approve) {
    const decision =
      typeof approve === 'function' && approve(options?.endpoint);
    const approved = await decision;
    if (!approved) {
      throw new Error('Uplink switch was not approved');
    }
    const next = uplinkOptions(options);
    this.stop();
    this.#metacom = metacom;
    this.#options = next;
    this.start();
  }

  #connected() {
    if (this.#connection) return;
    const periodic = setInterval(() => this.#request(), 15_000);
    periodic.unref?.();
    this.#connection = {
      abort: new AbortController(),
      periodic,
      metacom: this.#metacom,
      options: this.#options,
      api: null,
      loading: null,
      grant: null,
      granting: null,
      inbound: null,
      outbound: null,
      syncing: null,
      requested: false,
      checkingPins: null,
      pinsRequested: true,
    };
    this.#ready.resolve();
    this.#request();
  }

  #disconnected() {
    const link = this.#connection;
    if (!link) return;
    this.#connection = null;
    this.#ready = Promise.withResolvers();
    link.abort.abort();
    clearInterval(link.periodic);
    link.api?.off?.('changed', this.#changed);
  }

  #request() {
    if (this.#connection) report(this.sync(), this);
  }

  sync() {
    const link = this.#connection;
    if (!link) return Promise.resolve(false);
    link.requested = true;
    link.syncing ??= this.#cycle(link).finally(() => {
      link.syncing = null;
      if (link.requested && this.#connection === link) this.#request();
    });
    return link.syncing;
  }

  async #cycle(link) {
    const lifecycle = link.abort.signal;
    let retries = MAX_CONFLICT_RETRIES;
    do {
      link.requested = false;
      let grant;
      try {
        grant = await uplinkGrant(link);
        const api = await this.#load(link, grant.signal);
        await this.#pull(link, api, grant);
        await this.#push(link, api, grant);
        this.#runPins(link, api, grant);
      } catch (error) {
        if (lifecycle.aborted) return false;
        const retryable =
          grant?.signal.aborted || error?.code === SYNC_CONFLICT;
        if (!retryable || retries === 0) throw error;
        retries--;
        link.requested = true;
      }
    } while (link.requested && !lifecycle.aborted);
    return !lifecycle.aborted;
  }

  #load(link, signal) {
    if (link.api) return Promise.resolve(link.api);
    link.loading ??= this.#subscribe(link, signal).finally(() => {
      link.loading = null;
    });
    return link.loading;
  }

  async #subscribe(link, signal) {
    await this.#replica.open();
    signal.throwIfAborted();
    const {
      metacom,
      options: { unit },
    } = link;
    if (!metacom.api[unit]?.pull) await metacom.load(unit);
    signal.throwIfAborted();
    const api = metacom.api[unit];
    if (!api) throw new Error(`Unit ${unit} is not available`);
    await api.subscribe();
    signal.throwIfAborted();
    link.api = api;
    api.on('changed', this.#changed);
    return api;
  }

  async #pin(record, pinned = true) {
    const view = await this.#replica.read(record);
    const reference = view?.data?.binary;
    if (!reference) throw new SyncError('Binary resource is unavailable', 404);
    return this.#replica.binary.pin({ record, ...reference }, pinned);
  }

  #requestPins() {
    const link = this.#connection;
    if (!link) return;
    link.pinsRequested = true;
    if (link.api && link.grant) this.#runPins(link, link.api, link.grant);
  }

  #runPins(link, api, grant) {
    if (
      !link.pinsRequested ||
      link.checkingPins ||
      grant.signal.aborted ||
      typeof api.binaryManifest !== 'function'
    ) {
      return;
    }
    link.pinsRequested = false;
    const pins = this.#replica.binary.pins(grant.signal);
    link.checkingPins = syncBinaryPins(this.#replica, link.metacom, api, pins, {
      ...grant,
      encryption: link.options.encryption,
    }).finally(() => {
      link.checkingPins = null;
      this.#runPins(link, api, grant);
    });
    report(link.checkingPins, this);
  }

  async #waitForConnection(signal) {
    if (this.#connection) return this.#connection;
    const aborted = Promise.withResolvers();
    const cancel = () => aborted.reject(signal.reason);
    signal.addEventListener('abort', cancel, { once: true });
    try {
      signal.throwIfAborted();
      await Promise.race([this.#ready.promise, aborted.promise]);
      signal.throwIfAborted();
      return this.#connection;
    } finally {
      signal.removeEventListener('abort', cancel);
    }
  }

  async #transfer(run, record, { signal, progress, concurrency } = {}) {
    const own = this.#lifetime?.signal;
    if (!own || own.aborted) throw new SyncError('Uplink is stopped', 409);
    if (this.#transfers >= this.#options.maxTransfers) {
      throw new SyncError('Uplink transfers are busy', 503);
    }
    const active = signal ? AbortSignal.any([signal, own]) : own;
    this.#transfers++;
    try {
      const view = await this.#replica.read(record);
      const reference = view?.data?.binary;
      if (!reference) {
        throw new SyncError('Binary resource is unavailable', 404);
      }
      for (;;) {
        active.throwIfAborted();
        const link = await this.#waitForConnection(active);
        if (!link) continue;
        try {
          const grant = await uplinkGrant(link);
          const api = await this.#load(link, grant.signal);
          return await run(
            this.#replica,
            link.metacom,
            api,
            { record, reference },
            {
              permissions: grant.permissions,
              signal: AbortSignal.any([active, grant.signal]),
              progress,
              concurrency,
              encryption: link.options.encryption,
            },
          );
        } catch (error) {
          if (!link.abort.signal.aborted) throw error;
          active.throwIfAborted();
        }
      }
    } finally {
      this.#transfers--;
    }
  }

  async #pull(link, api, grant) {
    const { name: origin, relay, validate, encryption } = link.options;
    const { signal } = grant;
    const options = { ...grant, origin, relay, validate };
    for (;;) {
      signal.throwIfAborted();
      const previous = link.inbound;
      const result = await api.pull({
        source: previous?.source,
        cursor: previous?.cursor,
      });
      signal.throwIfAborted();
      if (
        !syncToken(result?.source) ||
        !syncToken(result?.cursor) ||
        typeof result.more !== 'boolean'
      ) {
        throw new SyncError('Invalid uplink reply', 502);
      }
      const records = await openSync(
        encryption,
        result.records,
        ['pull', result.source, result.cursor, result.more],
        signal,
      );
      if (!Array.isArray(records) || records.length > MAX_EXCHANGE) {
        throw new SyncError('Invalid uplink records', 502);
      }
      await this.#replica.receive(records, options);
      signal.throwIfAborted();
      link.inbound = { source: result.source, cursor: result.cursor };
      if (!result.more) return;
    }
  }

  async #push(link, api, grant) {
    const { signal } = grant;
    let cursor = resumeExchange(link.outbound);
    for (;;) {
      signal.throwIfAborted();
      const result = await this.#replica.exchange(cursor, grant);
      signal.throwIfAborted();
      if (result.records.length > 0) {
        const records = await sealSync(
          link.options.encryption,
          result.records,
          ['push'],
          signal,
        );
        const answer = await api.push({ records });
        signal.throwIfAborted();
        if (answer?.accepted !== true) {
          throw new SyncError('Uplink rejected batch', 502);
        }
      }
      cursor = result.cursor;
      link.outbound = cursor;
      if (!result.more) return;
    }
  }
}

module.exports = { SyncError, SyncService, Uplink };
