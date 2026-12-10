'use strict';

const { codedError, isSegment } = require('./format.js');

const OWNER_PROTOCOL = 'globalstorage.owner:1';
const OWNER_DISCOVERY_TIMEOUT = 5000;
const OWNER_REQUEST_TIMEOUT = 60_000;

const ownerChannel = (name) =>
  new BroadcastChannel(`${OWNER_PROTOCOL}:${name}`);

const ownerStale = () =>
  codedError('ESTALE', 'Storage owner changed. Reconnect before retrying.');

const ownerClosed = () =>
  codedError('ECLOSED', 'Storage owner connection closed');

const checkOwnerTarget = (name, target) => {
  if (!isSegment(name)) throw new TypeError('Invalid storage name');
  if (target !== 'service-worker' && target !== 'tab') {
    throw new TypeError('Invalid storage owner target');
  }
};

const ownerError = (error) => ({
  name: typeof error?.name === 'string' ? error.name : 'Error',
  message: typeof error?.message === 'string' ? error.message : String(error),
  code: typeof error?.code === 'string' ? error.code : undefined,
});

const ownerErrorOf = ({ name, message, code }) =>
  Object.assign(new Error(message), { name, code });

const ownerMessage = (name, data) =>
  data?.protocol === OWNER_PROTOCOL && data.name === name;

const ownerEnvelope = (name, fields) => ({
  protocol: OWNER_PROTOCOL,
  name,
  ...fields,
});

const installStorageOwner = (name, openOwner, dispatch, options = {}) => {
  const { target = 'service-worker' } = options;
  checkOwnerTarget(name, target);
  if (typeof openOwner !== 'function' || typeof dispatch !== 'function') {
    throw new TypeError('Storage owner requires an opener and command handler');
  }
  const channel = target === 'tab' ? ownerChannel(name) : null;
  const source = channel ?? globalThis;
  const incarnation = crypto.randomUUID();
  const active = new Map();
  let opening = null;
  let closing = null;
  const start = () =>
    (opening ??= Promise.resolve()
      .then(openOwner)
      .catch((error) => {
        opening = null;
        if (channel && error?.code === 'EBUSY') return null;
        throw error;
      }));
  const cancel = (id) => active.get(id)?.controller.abort(ownerClosed());

  const run = async (message, port, controller) => {
    const { id, type, command, input } = message;
    const reply = (result, transfer = []) => {
      const output = ownerEnvelope(name, { id, ...result });
      if (port) port.postMessage(output, transfer);
      else channel.postMessage(output);
    };
    const { signal } = controller;
    try {
      // A worker never opens storage for a stale request. A tab without the
      // root must stay silent, so it checks only after start().
      const stale = type === 'request' && message.owner !== incarnation;
      if (port && stale) throw ownerStale();
      const owner = await start();
      if (owner === null) return;
      signal.throwIfAborted();
      if (stale) throw ownerStale();
      if (type === 'hello') {
        reply({ owner: incarnation });
        return;
      }
      const transfer = [];
      const value = await dispatch(owner, command, input, { signal, transfer });
      signal.throwIfAborted();
      if (!port && transfer.length > 0) {
        throw new TypeError('Storage owner transfer requires a service worker');
      }
      reply({ value }, transfer);
    } catch (error) {
      reply({ error: ownerError(error) });
    }
  };

  const receive = (event) => {
    const message = event.data;
    if (closing !== null || !ownerMessage(name, message)) return;
    const { id, type, command } = message;
    if (typeof id !== 'string') return;
    if (channel && type === 'cancel') {
      if (message.owner === incarnation) cancel(id);
      return;
    }
    const port = event.ports?.[0];
    if (!channel && (!port || typeof event.waitUntil !== 'function')) return;
    const request = type === 'request' && typeof command === 'string';
    if (!request && type !== 'hello') return;
    if (active.has(id)) return;
    const controller = new AbortController();
    if (port) {
      port.onmessage = ({ data }) => {
        if (data === 'cancel') cancel(id);
      };
    }
    const job = run(message, port, controller).finally(() => {
      active.delete(id);
      port?.close();
    });
    active.set(id, { controller, job });
    if (!channel) event.waitUntil(job);
    else job.catch(() => {});
  };

  source.addEventListener('message', receive);
  const finish = async () => {
    source.removeEventListener('message', receive);
    for (const { controller } of active.values()) {
      controller.abort(ownerClosed());
    }
    const jobs = Array.from(active.values(), ({ job }) => job);
    await Promise.allSettled(jobs);
    try {
      const owner = await opening?.catch(() => null);
      await owner?.close();
    } finally {
      if (channel) {
        const owner = incarnation;
        channel.postMessage(ownerEnvelope(name, { type: 'closed', owner }));
        channel.close();
      }
    }
  };
  return {
    close() {
      closing ??= Promise.resolve().then(finish);
      return closing;
    },
  };
};

const connectStorageOwner = async (name, options = {}) => {
  const { signal } = options;
  const serviceWorker = globalThis.navigator?.serviceWorker;
  const target =
    options.target ?? (serviceWorker?.controller ? 'service-worker' : 'tab');
  checkOwnerTarget(name, target);
  const controller =
    target === 'service-worker' ? serviceWorker?.controller : null;
  const channel = target === 'tab' ? ownerChannel(name) : null;
  if (!controller && !channel) {
    throw codedError('ENOTCONN', 'No active storage service worker controller');
  }
  const pending = new Map();
  let incarnation = null;
  const lifetime = new AbortController();
  const close = (reason = ownerClosed()) => {
    lifetime.abort(reason);
    channel?.close();
  };
  const changed = () => close(ownerStale());
  const receive = ({ data }) => {
    if (!ownerMessage(name, data)) return;
    if (data.type === 'closed' && data.owner === incarnation) changed();
    else pending.get(data.id)?.(data);
  };
  if (channel) channel.onmessage = receive;
  if (controller) {
    const options = { signal: lifetime.signal };
    serviceWorker.addEventListener('controllerchange', changed, options);
  }

  const exchange = (type, data, transfer, timeout, outer) => {
    const signals = [lifetime.signal, AbortSignal.timeout(timeout)];
    if (outer) signals.push(outer);
    const signal = AbortSignal.any(signals);
    signal.throwIfAborted();
    if (channel && transfer.length > 0) {
      throw new TypeError('Storage owner transfer requires a service worker');
    }
    const id = crypto.randomUUID();
    const result = Promise.withResolvers();
    const ports = controller ? new MessageChannel() : null;
    const message = ownerEnvelope(name, { id, type, ...data });
    const stop = ports
      ? 'cancel'
      : ownerEnvelope(name, { id, type: 'cancel', owner: incarnation });
    const cancel = () => {
      try {
        (ports?.port1 ?? channel).postMessage(stop);
      } catch {
        // The endpoint may already have closed.
      }
      result.reject(signal.reason);
    };
    const handle = (reply) => {
      if (reply.error) {
        const error = ownerErrorOf(reply.error);
        if (error.code === 'ESTALE') close(error);
        else result.reject(error);
      } else {
        result.resolve(type === 'hello' ? reply.owner : reply.value);
      }
    };
    pending.set(id, handle);
    signal.addEventListener('abort', cancel, { once: true });
    try {
      if (ports) {
        ports.port1.onmessage = receive;
        controller.postMessage(message, [ports.port2, ...transfer]);
      } else {
        channel.postMessage(message);
      }
    } catch (error) {
      ports?.port2.close();
      result.reject(error);
    }
    return result.promise.finally(() => {
      pending.delete(id);
      signal.removeEventListener('abort', cancel);
      ports?.port1.close();
    });
  };
  try {
    const timeout = OWNER_DISCOVERY_TIMEOUT;
    incarnation = await exchange('hello', {}, [], timeout, signal);
    if (typeof incarnation !== 'string') throw ownerStale();
  } catch (error) {
    close(error);
    throw error;
  }
  return {
    async request(command, input, options = {}) {
      if (typeof command !== 'string' || command.length === 0) {
        throw new TypeError('Invalid storage owner command');
      }
      const { signal, transfer = [] } = options;
      const { timeout = OWNER_REQUEST_TIMEOUT } = options;
      const data = { owner: incarnation, command, input };
      return exchange('request', data, transfer, timeout, signal);
    },
    async close() {
      close();
    },
  };
};

module.exports = { installStorageOwner, connectStorageOwner };
