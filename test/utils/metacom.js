'use strict';

const timers = require('node:timers/promises');

const { Emitter } = require('metautil');

const copy = (data) => {
  const json = JSON.stringify(data);
  return json === undefined ? data : JSON.parse(json);
};

const tick = () => timers.setImmediate();

const until = async (check, attempts = 200) => {
  for (let i = 0; i < attempts; i++) {
    if (check()) return;
    await tick();
  }
  throw new Error('Condition is not reached');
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
        methods[name] = (args = {}) => this.#call(unit, name, args);
      }
      this.api[unit] = methods;
    }
  }

  async #call(unit, name, args) {
    if (!this.active) throw new Error('Not connected');
    this.calls.push({ method: `${unit}/${name}`, args: copy(args) });
    const handler = this.#units[unit][name];
    const context = { client: this.#client };
    await tick();
    const result = await handler(copy(args), context);
    if (result instanceof Error) throw result;
    if (!this.active) throw new Error('Connection closed');
    return copy(result);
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

module.exports = { Connection, tick, until };
