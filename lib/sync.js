'use strict';

const { Emitter, generateUUID } = require('metautil');

const { report } = require('./utils.js');
const { Permissions } = require('./permissions.js');

const activeUplinks = new WeakMap();
const MAX_SUBSCRIBERS = 512;
const MAX_EXCHANGE = 32;
const MAX_SCAN_PAGES = 8;
const ACCESS_DENIED = 403;
const MAX_CONFLICT_RETRIES = 3;

class SyncError extends Error {
  constructor(message, code) {
    super(message);
    this.code = code;
  }
}

class SelectionChanged extends SyncError {
  constructor() {
    super('Uplink selection changed', 409);
  }
}

const boundedVersion = (version) =>
  typeof version === 'string' && version.length > 0 && version.length <= 128;

class SyncService {
  #replica;
  #unit;
  #access;
  #clients = new Map();
  #listener;
  #closed = false;
  api;

  constructor(replica, options) {
    const { unit = 'sync', access } = options ?? {};
    if (typeof access !== 'function') {
      throw new TypeError('Sync requires authenticated connection access');
    }
    this.#replica = replica;
    this.#unit = unit;
    this.#access = access;
    this.#listener = (event) => this.#announce(event);
    replica.on('change', this.#listener);
    this.api = {
      subscribe: (args, context) => this.#subscribe(context),
      pull: (args, context) => this.#pull(args, context),
      push: (args, context) => this.#push(args, context),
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
    const abort = new AbortController();
    const link = {
      client,
      abort,
      context,
      close: () => this.#disconnect(client),
      version: '',
      cursor: null,
      token: '',
      subscribed: false,
      busy: false,
      notifying: false,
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

  async #policy(link, direction) {
    const access = await this.#access(link.context);
    const policy = access?.[direction];
    if (
      !boundedVersion(access?.version) ||
      !(policy?.permissions instanceof Permissions)
    ) {
      throw new SyncError('Sync access denied', ACCESS_DENIED);
    }
    link.abort.signal.throwIfAborted();
    return {
      ...policy,
      selection: access.version,
      signal: policy.signal
        ? AbortSignal.any([policy.signal, link.abort.signal])
        : link.abort.signal,
    };
  }

  async #subscribe(context) {
    const link = this.#link(context);
    const policy = await this.#policy(link, 'outbound');
    await this.#replica.open();
    policy.signal.throwIfAborted();
    link.subscribed = true;
    return { source: this.#replica.id };
  }

  async #pull(args, context) {
    const link = this.#link(context);
    if (link.busy) throw new SyncError('Sync request already in progress', 409);
    link.busy = true;
    try {
      const policy = await this.#policy(link, 'outbound');
      const replica = await this.#replica.open();
      const same =
        args?.source === replica.id &&
        args?.cursor === link.token &&
        policy.selection === link.version;
      let cursor = same ? link.cursor : null;
      if (cursor?.mode === 'recent' && cursor.position === cursor.horizon) {
        cursor = { position: cursor.position };
      }
      let page = await replica.exchange(cursor, policy);
      for (
        let i = 1;
        page.records.length === 0 && page.more && i < MAX_SCAN_PAGES;
        i++
      ) {
        page = await replica.exchange(page.cursor, policy);
      }
      await this.#confirmPolicy(link, 'outbound', policy);
      if (!page.isCurrent()) throw new SyncError('Sync state changed', 409);
      link.cursor = page.cursor;
      link.version = policy.selection;
      link.token = generateUUID();
      return {
        source: replica.id,
        cursor: link.token,
        records: page.records,
        more: page.more,
      };
    } finally {
      link.busy = false;
    }
  }

  async #confirmPolicy(link, direction, policy) {
    const latest = await this.#policy(link, direction);
    policy.signal.throwIfAborted();
    latest.signal.throwIfAborted();
    if (latest.selection !== policy.selection) {
      throw new SyncError('Sync selection changed', 409);
    }
  }

  async #push(args, context) {
    const link = this.#link(context);
    if (link.busy) throw new SyncError('Sync request already in progress', 409);
    if (!Array.isArray(args?.records) || args.records.length > MAX_EXCHANGE) {
      throw new SyncError('Invalid incoming records', 400);
    }
    link.busy = true;
    try {
      const policy = await this.#policy(link, 'inbound');
      const origin = policy.origin ?? '';
      const applied = await this.#replica.receive(args.records, {
        ...policy,
        origin,
        confirm: () => this.#confirmPolicy(link, 'inbound', policy),
      });
      return { accepted: true, applied: applied.length };
    } finally {
      link.busy = false;
    }
  }

  #announce(event) {
    for (const link of this.#clients.values()) {
      if (!link.subscribed || link.notifying) continue;
      link.notifying = true;
      const notify = this.#notify(link, event.changes).finally(() => {
        link.notifying = false;
      });
      notify.catch(() => {});
    }
  }

  async #notify(link, changes) {
    const policy = await this.#policy(link, 'outbound');
    const visible = await this.#replica.observable(changes, policy);
    if (!visible) return;
    await this.#confirmPolicy(link, 'outbound', policy);
    await link.client.emit(`${this.#unit}/changed`, null);
  }

  close() {
    if (this.#closed) return;
    this.#closed = true;
    this.#replica.off('change', this.#listener);
    for (const client of this.#clients.keys()) this.#disconnect(client);
  }
}

class Uplink extends Emitter {
  #replica;
  #metacom;
  #options;
  #controller = null;
  #api = null;
  #syncing = null;
  #requested = false;
  #periodic = null;
  #inbound = null;
  #outbound = null;
  #opening = () => this.#connected();
  #closing = () => this.#disconnected();
  #changed = () => this.#request();
  #local = async ({ origin, changes }) => {
    if (origin === this.#options.name) return;
    const eligible = await this.#replica.observable(changes);
    if (eligible) this.#request();
  };

  constructor(replica, metacom, options) {
    super();
    this.#replica = replica;
    this.#configure(metacom, options);
  }

  #configure(metacom, options) {
    const {
      unit = 'sync',
      name = 'uplink',
      access,
      endpoint,
      parent = null,
    } = options ?? {};
    if (
      typeof access !== 'function' ||
      typeof endpoint !== 'string' ||
      !endpoint
    ) {
      throw new TypeError(
        'Uplink requires access policy and a verified endpoint',
      );
    }
    this.#metacom = metacom;
    this.#options = { unit, name, access, endpoint, parent };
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
    this.#replica.on('change', this.#local);
    this.#metacom.on('open', this.#opening);
    this.#metacom.on('close', this.#closing);
    if (this.#metacom.active) this.#connected();
  }

  stop() {
    if (activeUplinks.get(this.#replica) !== this) return;
    this.#disconnected();
    this.#replica.off('change', this.#local);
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
    if (typeof options?.access !== 'function' || !options.endpoint) {
      throw new TypeError(
        'The new uplink has no verified endpoint or access policy',
      );
    }
    this.stop();
    this.#configure(metacom, options);
    this.start();
  }

  #connected() {
    if (this.#controller) return;
    this.#controller = new AbortController();
    this.#periodic = setInterval(this.#changed, 15_000);
    this.#periodic.unref?.();
    this.#request();
  }

  #disconnected() {
    this.#controller?.abort();
    this.#controller = null;
    clearInterval(this.#periodic);
    this.#periodic = null;
    this.#api?.off?.('changed', this.#changed);
    this.#api = null;
    this.#inbound = null;
    this.#outbound = null;
    this.#requested = false;
  }

  #request() {
    if (this.#controller) report(this.sync(), this);
  }

  sync() {
    if (!this.#controller) return Promise.resolve(false);
    this.#requested = true;
    this.#syncing ??= this.#cycle().finally(() => {
      this.#syncing = null;
      if (this.#requested && this.#controller) this.#request();
    });
    return this.#syncing;
  }

  async #cycle() {
    const controller = this.#controller;
    const { signal } = controller;
    let retries = MAX_CONFLICT_RETRIES;
    try {
      do {
        this.#requested = false;
        const api = await this.#load(signal);
        const access = await this.#options.access();
        if (
          !boundedVersion(access?.version) ||
          !access.inbound ||
          !access.outbound
        ) {
          throw new SyncError('Uplink access denied', ACCESS_DENIED);
        }
        const signalFor = (policy) =>
          policy.signal ? AbortSignal.any([signal, policy.signal]) : signal;
        const inbound = {
          ...access.inbound,
          origin: this.#options.name,
          signal: signalFor(access.inbound),
          confirm: () => this.#confirm(access.version, signal),
        };
        const outbound = {
          ...access.outbound,
          signal: signalFor(access.outbound),
        };
        try {
          await this.#pull(api, inbound, access.version);
          await this.#push(api, outbound, access.version);
        } catch (error) {
          if (signal.aborted) return false;
          const outdated =
            inbound.signal.aborted ||
            outbound.signal.aborted ||
            error instanceof SelectionChanged;
          if (!outdated) {
            if (error?.code !== 409 || retries === 0) throw error;
            retries--;
          }
          this.#requested = true;
        }
      } while (this.#requested && !signal.aborted);
      return !signal.aborted;
    } catch (error) {
      if (signal.aborted) return false;
      throw error;
    }
  }

  async #load(signal) {
    if (this.#api) return this.#api;
    await this.#replica.open();
    signal.throwIfAborted();
    const { unit } = this.#options;
    if (!this.#metacom.api[unit]?.pull) await this.#metacom.load(unit);
    signal.throwIfAborted();
    const api = this.#metacom.api[unit];
    if (!api) throw new Error(`Unit ${unit} is not available`);
    await api.subscribe();
    signal.throwIfAborted();
    this.#api = api;
    api.on('changed', this.#changed);
    return api;
  }

  async #confirm(version, signal) {
    const access = await this.#options.access();
    signal.throwIfAborted();
    if (access?.version !== version) {
      throw new SelectionChanged();
    }
  }

  async #pull(api, policy, version) {
    const previous = this.#inbound?.local === version ? this.#inbound : null;
    let next = previous;
    for (;;) {
      const result = await api.pull({
        source: next?.source,
        cursor: next?.cursor,
      });
      policy.signal.throwIfAborted();
      if (
        !boundedVersion(result?.source) ||
        !boundedVersion(result?.cursor) ||
        !Array.isArray(result.records) ||
        result.records.length > MAX_EXCHANGE
      ) {
        throw new SyncError('Invalid uplink reply', 502);
      }
      await this.#replica.receive(result.records, policy);
      next = { source: result.source, cursor: result.cursor, local: version };
      this.#inbound = next;
      if (result.more !== true) return;
    }
  }

  async #push(api, policy, version) {
    let cursor =
      this.#outbound?.local === version ? this.#outbound.cursor : null;
    if (cursor?.mode === 'recent' && cursor.position === cursor.horizon) {
      cursor = { position: cursor.position };
    }
    for (;;) {
      const result = await this.#replica.exchange(cursor, policy);
      await this.#confirm(version, policy.signal);
      if (!result.isCurrent()) throw new SyncError('Sync state changed', 409);
      if (result.records.length > 0) {
        const answer = await api.push({ records: result.records });
        policy.signal.throwIfAborted();
        if (answer?.accepted !== true) {
          throw new SyncError('Uplink rejected batch', 502);
        }
      }
      cursor = result.cursor;
      this.#outbound = { cursor, local: version };
      if (!result.more) return;
    }
  }
}

module.exports = { SyncError, SyncService, Uplink };
