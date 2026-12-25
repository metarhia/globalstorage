'use strict';

const timers = require('node:timers/promises');

const { Emitter } = require('metautil');
const { Permissions, registerStorage } = require('../..');

const copy = (data) => {
  const json = JSON.stringify(data);
  return json === undefined ? data : JSON.parse(json);
};

const tick = () => timers.setImmediate();

const listed = (names) => Object.fromEntries(names.map((n) => [n, 'public']));

// Routes of a storage service that an application may list
const BINARY_ROUTES = listed([
  'release',
  'manifest',
  'prepare',
  'readRanges',
  'writeRanges',
  'finish',
]);
const ROUTES = {
  ...BINARY_ROUTES,
  ...listed([
    'boundary',
    'confirmed',
    'exportPage',
    'revisionNodes',
    'importPage',
  ]),
};

// A host like Metacom's: register returns a remover that deletes only what
// it installed, while the stored handler is still its own
const createHost = (units = {}) => ({
  units,
  registrations: [],
  removals: 0,
  register(unit, methods, options = {}) {
    const own = { ...methods };
    units[unit] = { ...units[unit], ...own };
    this.registrations.push({ unit, names: Object.keys(own), options });
    let removed = false;
    return () => {
      if (removed) return;
      removed = true;
      this.removals++;
      for (const name of Object.keys(own)) {
        if (units[unit]?.[name] !== own[name]) continue;
        delete units[unit][name];
      }
      if (Object.keys(units[unit]).length === 0) delete units[unit];
    };
  },
});

// Not the one of Metautil: tests mock setTimeout while they wait here
const until = async (check, limit = 5000) => {
  const deadline = performance.now() + limit;
  while (!check()) {
    if (performance.now() > deadline) {
      throw new Error('Condition is not reached');
    }
    await tick();
  }
};

// One in-memory byte stream shared by both ends of a connection
class Stream {
  #chunks = [];
  #wake = null;
  #failure = null;
  #ended = false;

  constructor(id, size) {
    this.id = id;
    this.size = size;
  }

  #notify() {
    this.#wake?.();
    this.#wake = null;
  }

  write(chunk) {
    if (this.#failure) throw this.#failure;
    this.#chunks.push(chunk.slice());
    this.#notify();
    return true;
  }

  end() {
    this.#ended = true;
    this.#notify();
  }

  async terminate() {
    this.#failure ??= new Error('Stream terminated');
    this.#notify();
  }

  async *[Symbol.asyncIterator]() {
    while (!this.#failure) {
      if (this.#chunks.length > 0) yield this.#chunks.shift();
      else if (this.#ended) return;
      else await new Promise((resolve) => void (this.#wake = resolve));
    }
    throw this.#failure;
  }
}

class HubClient extends Emitter {
  #connection = null;

  constructor(connection) {
    super();
    this.#connection = connection;
  }

  emit(name, data) {
    if (name === 'close') return super.emit(name, data);
    this.#connection.deliver(name, data);
    return Promise.resolve();
  }

  getStream(id) {
    return this.#connection.getStream(id);
  }

  createStream(name, size, id) {
    return this.#connection.createStream(name, size, id);
  }
}

class Connection extends Emitter {
  #units = null;
  #client = null;
  api = {};
  active = false;
  calls = [];
  streams = new Map();
  #inflight = new Set();

  constructor(units) {
    super();
    this.#units = units;
  }

  open() {
    this.active = true;
    this.#client = new HubClient(this);
    this.emit('open');
  }

  close() {
    const client = this.#client;
    this.active = false;
    this.#client = null;
    const reason = Object.assign(new Error('Connection reset'), {
      code: 'ECONNRESET',
    });
    for (const call of this.#inflight) {
      call.controller.abort(reason);
      call.reject(reason);
    }
    if (client) client.emit('close');
    this.emit('close');
  }

  // A server stream may fill a readable the client announced by its id
  createStream(name, size, id = crypto.randomUUID()) {
    const stream = this.streams.get(id) ?? new Stream(id, size);
    stream.size = size;
    this.streams.set(id, stream);
    return stream;
  }

  createReadable() {
    return this.createStream('', 0);
  }

  getStream(id) {
    const stream = this.streams.get(id);
    if (!stream) throw new Error(`Stream ${id} is not initialized`);
    return stream;
  }

  async load(...names) {
    if (!this.active) throw new Error('Not connected');
    for (const unit of names) {
      const handlers = this.#units[unit];
      if (!handlers) continue;
      const methods = this.api[unit] ?? new Emitter();
      for (const name in handlers) {
        methods[name] = (args = {}, options = {}) =>
          this.#call(unit, name, args, options);
      }
      this.api[unit] = methods;
    }
  }

  // Like Metacom: a call aborted by its caller is rejected with the reason
  // and its handler gets the cancellation through context.signal
  async #call(unit, name, args, options) {
    const { signal } = options;
    signal?.throwIfAborted();
    if (!this.active) throw new Error('Not connected');
    this.calls.push({ method: `${unit}/${name}`, args: copy(args), options });
    const controller = new AbortController();
    const call = { controller, reject: null };
    const reset = new Promise((resolve, reject) => void (call.reject = reject));
    reset.catch(() => {});
    this.#inflight.add(call);
    const cancel = () => {
      const reason = Object.assign(new Error('Canceled'), {
        code: 'ECANCELED',
      });
      controller.abort(reason);
    };
    const context = { client: this.#client, signal: controller.signal };
    const aborted = new Promise((resolve, reject) => {
      signal?.addEventListener('abort', () => reject(signal.reason), {
        once: true,
      });
    });
    aborted.catch(() => {});
    signal?.addEventListener('abort', cancel, { once: true });
    try {
      await tick();
      const handler = this.#units[unit]?.[name];
      if (!handler) throw Object.assign(new Error('Not found'), { code: 404 });
      const run = async () => {
        const result = await handler(copy(args), context);
        if (result instanceof Error) throw result;
        if (!this.active) throw new Error('Connection closed');
        return copy(result);
      };
      const done = run();
      done.catch(() => {});
      return await Promise.race([done, aborted, reset]);
    } finally {
      signal?.removeEventListener('abort', cancel);
      this.#inflight.delete(call);
    }
  }

  deliver(name, data) {
    const packet = copy(data);
    setImmediate(() => {
      if (!this.active) return;
      const index = name.indexOf('/');
      const unit = name.slice(0, index);
      const event = name.slice(index + 1);
      const methods = this.api[unit];
      if (methods) methods.emit(event, packet);
    });
  }
}

// A storage served to connections made on `units`: the caller closes the
// service, in the order its test needs
const serveStorage = (storage, options = {}) => {
  const units = {};
  const permissions = new Permissions();
  const settings = { permissions, methods: ROUTES, ...options };
  const service = registerStorage(createHost(units), storage, settings);
  return { units, permissions, service };
};

module.exports = {
  Connection,
  tick,
  until,
  createHost,
  serveStorage,
  ROUTES,
  BINARY_ROUTES,
};
