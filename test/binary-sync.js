'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { Permissions, SyncService, Uplink } = require('..');
const {
  fetchBinary,
  serveBinaryChunk,
  serveBinaryManifest,
  serveBinaryPut,
  serveBinaryUpload,
  syncBinaryPins,
  uploadBinary,
} = require('../lib/binary-sync.js');

const { Connection, until } = require('./utils/metacom.js');
const { useTemp } = require('./utils/temp.js');
const { openReplica, permissions } = require('./utils/records.js');

const chunkSize = 256 * 1024;
const payload = Buffer.alloc(2 * chunkSize + 23, 57);
const command = {
  id: 'asset',
  entity: 'attachment',
  scope: 'shared',
  sync: true,
};

const record = (replica, reference) =>
  replica.assign(
    command.entity,
    command.id,
    { binary: reference },
    {
      scope: command.scope,
      sync: true,
    },
  );

const publish = async (replica, size, bytes = payload) => {
  const file = await replica.binary.open({
    id: 'original',
    namespace: 'media',
    size: bytes.length,
    chunkSize: size,
  });
  try {
    await file.write(bytes, 0);
    const { data } = await replica.binary.publish(file, command);
    return { record: command.id, reference: data.binary };
  } finally {
    await file.close();
  }
};

const readLocal = async (replica, reference) => {
  const file = await replica.binary.open({ reference });
  try {
    const chunks = await Array.fromAsync(file.read());
    return Buffer.concat(chunks);
  } finally {
    await file.close();
  }
};

// Exercise Metacom's receiver-allocated download IDs and writer-allocated
// upload IDs. Each write waits for the other endpoint to consume the frame.
const streamPair = () => {
  const streams = new Map();
  const sizes = [];
  let next = 0;
  const stream = () => {
    const { readable, writable } = new TransformStream();
    const writer = writable.getWriter();
    const id = String(++next);
    const terminate = () => writer.abort(new Error('Stream terminated'));
    const input = {
      id,
      size: 0,
      terminate,
      [Symbol.asyncIterator]: () => readable[Symbol.asyncIterator](),
    };
    let drain;
    const output = {
      id,
      terminate,
      write(bytes) {
        drain = writer.write(bytes.slice());
        return false;
      },
      drain: () => drain,
      end: () => writer.close(),
    };
    const entry = { input, output };
    streams.set(id, entry);
    return entry;
  };
  const createStream = (_, size, id) => {
    const { input, output } = id ? streams.get(id) : stream();
    input.size = size;
    sizes.push(size);
    return output;
  };
  const receiver = {
    createStream,
    getStream: (id) => streams.get(id).input,
  };
  return {
    receiver,
    sizes,
    client: { createStream, createReadable: () => stream().input },
  };
};

const connect = (replica, options = {}) => {
  const { receiver, client, sizes } = streamPair();
  const policy = { permissions, ...options };
  const api = {
    binaryManifest: (request) => serveBinaryManifest(replica, request, policy),
    binaryChunk: (request) =>
      serveBinaryChunk(replica, receiver, request, policy),
    binaryUpload: (request) => serveBinaryUpload(replica, request, policy),
    binaryPut: (request) => serveBinaryPut(replica, receiver, request, policy),
  };
  return { api, sizes, client };
};

test('Pinned pull resumes across peers', async (t) => {
  const source = await openReplica(t);
  const target = await publish(source, chunkSize);
  const path = await useTemp(t);
  const first = await openReplica(t, { path });
  await record(first, target.reference);

  const { api, client } = connect(source);
  const chunk = api.binaryChunk;
  api.binaryChunk = (args) => {
    if (args.offset > 0) throw new Error('Disconnected');
    return chunk(args);
  };
  await assert.rejects(
    fetchBinary(first, client, api, target, { concurrency: 1, permissions }),
    /Disconnected/,
  );
  await first.close();

  const second = await openReplica(t);
  assert.deepEqual(await publish(second, 2 * chunkSize), target);
  const resumed = await openReplica(t, { path });
  const connection = connect(second);
  const request = connection.api.binaryChunk;
  const offsets = [];
  connection.api.binaryChunk = (args) => {
    offsets.push(args.offset);
    return request(args);
  };
  const unavailable = [];
  const stats = await syncBinaryPins(
    resumed,
    connection.client,
    connection.api,
    [{ ...target, record: 'unknown' }, target],
    {
      permissions,
      concurrency: 1,
      onError: (_, target) => unavailable.push(target.record),
    },
  );
  assert.deepEqual(stats, { available: 1, failed: 1 });
  assert.deepEqual(unavailable, ['unknown']);
  assert.deepEqual(offsets, [chunkSize, 2 * chunkSize]);
  assert.deepEqual(await readLocal(resumed, target.reference), payload);
});

test('PUT resumes and authenticates encrypted ranges', async (t) => {
  const source = await openReplica(t);
  const destination = await openReplica(t);
  const target = await publish(source, chunkSize);
  await record(destination, target.reference);
  const key = await crypto.subtle.generateKey(
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
  const encryption = { key, context: 'media-session' };
  const writer = new Permissions([{ operations: ['write', 'sync'] }]);
  const { api, client, sizes } = connect(destination, {
    permissions: writer,
    encryption,
  });
  const put = api.binaryPut;
  api.binaryPut = (args) => {
    if (args.index > 0) throw new Error('Disconnected');
    return put(args);
  };
  const options = { concurrency: 1, permissions, encryption };
  await assert.rejects(
    uploadBinary(source, client, api, target, options),
    /Disconnected/,
  );

  const indices = [];
  api.binaryPut = (args) => {
    indices.push(args.index);
    return put(args);
  };
  const invalid = { ...options, encryption: { key, context: 'wrong-context' } };
  await assert.rejects(uploadBinary(source, client, api, target, invalid));
  assert.deepEqual(indices, [1]);
  indices.length = 0;
  const reference = await uploadBinary(source, client, api, target, options);
  assert.deepEqual(reference, target.reference);
  assert.deepEqual(indices, [1, 2]);
  assert.equal(sizes[0], chunkSize + 28);
  assert.equal(sizes.at(-1), 23 + 28);
  assert.deepEqual(await readLocal(destination, reference), payload);

  const copy = await openReplica(t);
  await record(copy, target.reference);
  const pull = connect(destination, { encryption });
  await fetchBinary(copy, pull.client, pull.api, target, options);
  assert.deepEqual(await readLocal(copy, reference), payload);
});

test('Transfers require sync grants and support empty files', async (t) => {
  const source = await openReplica(t);
  const dest = await openReplica(t);
  const target = await publish(source, chunkSize, Buffer.alloc(0));
  await record(dest, target.reference);
  const grant = new Permissions([{ operations: ['read', 'write'] }]);
  const denied = connect(dest, { permissions: grant });
  await assert.rejects(
    uploadBinary(source, denied.client, denied.api, target),
    {
      code: 404,
    },
  );
  const download = connect(source, { permissions: grant });
  await assert.rejects(
    fetchBinary(dest, download.client, download.api, target),
    {
      code: 404,
    },
  );

  const { api, client, sizes } = connect(dest);
  await uploadBinary(source, client, api, target);
  assert.deepEqual(await readLocal(dest, target.reference), Buffer.alloc(0));
  assert.deepEqual(sizes, []);
});

test('A local-only record is unavailable to a sync session', async (t) => {
  const source = await openReplica(t);
  const destination = await openReplica(t);
  const target = await publish(source, chunkSize);
  await destination.assign(
    'attachment',
    target.record,
    {
      binary: target.reference,
    },
    {
      scope: command.scope,
      sync: false,
    },
  );
  const pull = connect(source);
  await assert.rejects(
    fetchBinary(destination, pull.client, pull.api, target, { permissions }),
    { code: 404 },
  );
  const put = connect(destination);
  await assert.rejects(
    uploadBinary(source, put.client, put.api, target, { permissions }),
    { code: 404 },
  );
  assert.deepEqual(put.sizes, []);
});

test('Uplink fetches an offline pin on reconnect', async (t) => {
  const source = await openReplica(t);
  const bytes = Buffer.from('offline pin');
  const target = await publish(source, chunkSize, bytes);
  const replica = await openReplica(t);
  const service = new SyncService(source, { session: () => permissions });
  const { client, receiver } = streamPair();
  const handlers = Object.fromEntries(
    Object.entries(service.api).map(([name, handler]) => [
      name,
      (args, context) => {
        Object.assign(context.client, receiver);
        return handler(args, context);
      },
    ]),
  );
  const connection = Object.assign(new Connection({ sync: handlers }), client);
  const uplink = new Uplink(replica, connection, {
    endpoint: 'pin-peer',
    session: () => permissions,
  });
  t.after(() => {
    uplink.stop();
    connection.close();
    service.close();
  });
  uplink.start();
  connection.open();
  assert.equal(await uplink.sync(), true);
  connection.close();
  assert.equal(await uplink.binary.pin(target.record), true);
  await assert.rejects(readLocal(replica, target.reference), /is missing/);
  connection.open();
  await until(async () => {
    try {
      return (await readLocal(replica, target.reference)).equals(bytes);
    } catch (error) {
      if (error.message === 'Sealed binary file is missing') return false;
      throw error;
    }
  });
  const chunks = connection.calls.filter(
    ({ method }) => method === 'sync/binaryChunk',
  );
  assert.equal(chunks.length, 1);
});
