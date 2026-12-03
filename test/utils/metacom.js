'use strict';

const timers = require('node:timers/promises');

const { Emitter } = require('metautil');

const copy = (data) => {
  const json = JSON.stringify(data);
  return json === undefined ? data : JSON.parse(json);
};

const tick = () => timers.setImmediate();

const until = async (check, timeout = 5000) => {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (await check()) return;
    await timers.setTimeout(10);
  }
  throw new Error('Condition is not reached');
};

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
}

class Connection extends Emitter {
  #units = null;
  #client = null;
  api = {};
  active = false;
  isDropping = false;
  calls = [];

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
    const call = { method: `${unit}/${name}`, args: copy(args), reply: null };
    this.calls.push(call);
    const handler = this.#units[unit][name];
    const context = { client: this.#client };
    await tick();
    const result = await handler(copy(args), context);
    if (!this.active || this.#client !== context.client) {
      throw new Error('Connection closed');
    }
    call.reply = copy(result);
    return copy(result);
  }

  deliver(name, data) {
    const packet = copy(data);
    setImmediate(() => {
      if (!this.active || this.isDropping) return;
      const index = name.indexOf('/');
      const unit = name.slice(0, index);
      const event = name.slice(index + 1);
      const methods = this.api[unit];
      if (methods) methods.emit(event, packet);
    });
  }
}

module.exports = { Connection, tick, until };
