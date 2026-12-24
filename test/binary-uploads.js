'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { setImmediate: tick } = require('node:timers/promises');
const { open, createMemoryFiles, Permissions, registerStorage } = require('..');
const { Connection, createHost, ROUTES } = require('./utils/metacom.js');
const { manifestKey } = require('../lib/sync-transfer.js');

const namespace = 'media';
const root = `binaries/${namespace}`;
const rules = [{ namespace, read: true, write: true, delete: true }];
const bytes = Uint8Array.from({ length: 10 }, (_, i) => i + 1);
const other = Uint8Array.from({ length: 10 }, (_, i) => 20 - i);

const stored = async (files, kind = 'bodies') => ({
  pending: await files.list(`${root}/pending`),
  manifests: await files.list(`${root}/manifests`),
  bodies: await files.binary.bodies(`${root}/${kind}`),
});

const written = async (storage, content, options = {}) => {
  const draft = await storage.binary.open({ namespace, ...options });
  await draft.write(content, 0);
  return draft;
};

const sealed = async (storage, content) => {
  const draft = await written(storage, content);
  const ref = await draft.seal();
  await draft.close();
  return ref;
};

const readAll = async (storage, ref) => {
  const reader = await storage.binary.openSealed(ref);
  try {
    return await reader.read(0, ref.size);
  } finally {
    await reader.close();
  }
};

const openMemory = async (t, options = {}) => {
  const files = createMemoryFiles();
  const binary = { chunkSize: 4, ...options.binary };
  const storage = await open({ ...options, files, binary });
  t.after(() => storage.close());
  return { storage, files };
};

test('a reusing seal keeps the published body, not the draft', async (t) => {
  const { storage, files } = await openMemory(t);
  const ref = await sealed(storage, bytes);
  const [body] = (await stored(files)).bodies;
  const seen = [];
  const draft = await written(storage, bytes);
  const reused = await draft.seal({
    reuse: true,
    published: (published) => seen.push(published),
  });
  assert.deepEqual(reused, ref);
  assert.deepEqual(seen, [ref]);
  assert.deepEqual(await stored(files), {
    pending: [],
    manifests: [],
    bodies: [body],
  });
  // The seal holds the body it kept until the draft closes
  const held = await storage.collectBinary(namespace);
  assert.deepEqual(held.busy, [ref]);
  await draft.close();
  assert.deepEqual(await readAll(storage, ref), bytes);
  // Without the option the draft's bytes replace the published body
  const replacing = await written(storage, bytes);
  await replacing.seal();
  await replacing.close();
  assert.deepEqual(
    (await stored(files)).bodies.sort(),
    [body, replacing.id].sort(),
  );
  const invalid = await written(storage, bytes);
  t.after(() => invalid.close());
  await assert.rejects(invalid.seal({ reuse: 'yes' }), { name: 'TypeError' });
});

test('a reusing seal checks bytes as if nothing were there', async (t) => {
  const failures = [];
  for (const isPresent of [false, true]) {
    const { storage } = await openMemory(t);
    const source = await openMemory(t);
    const ref = await sealed(source.storage, bytes);
    const manifest = await source.storage.binary.manifest(ref);
    if (isPresent) await sealed(storage, bytes);
    const draft = await storage.binary.open({ namespace, manifest });
    const failed = (error) => [error.code, error.message];
    const write = await draft.write(other, 0).catch(failed);
    const seal = await draft.seal({ reuse: true }).catch(failed);
    await draft.close();
    failures.push([write, seal]);
  }
  assert.deepEqual(failures[0], [
    ['EINVALID', 'Binary chunk hash mismatch'],
    ['ECONFLICT', 'Binary has unconfirmed ranges'],
  ]);
  assert.deepEqual(failures[1], failures[0]);
});

test('a reusing seal publishes its bytes when the body went', async (t) => {
  const { storage, files } = await openMemory(t);
  const ref = await sealed(storage, bytes);
  const draft = await written(storage, bytes);
  const removed = await storage.collectBinary(namespace);
  assert.deepEqual(removed.removed, [ref]);
  assert.deepEqual(await draft.seal({ reuse: true }), ref);
  await draft.close();
  assert.deepEqual((await stored(files)).bodies, [draft.id]);
  assert.deepEqual(await readAll(storage, ref), bytes);
});

test('a stop between seal and publication leaves one body', async (t) => {
  const { storage, files } = await openMemory(t);
  const ref = await sealed(storage, bytes);
  const [body] = (await stored(files)).bodies;
  const stopped = new Error('stopped');
  const draft = await written(storage, bytes);
  const fail = () => {
    throw stopped;
  };
  await assert.rejects(draft.seal({ reuse: true, published: fail }), stopped);
  await draft.close();
  // The draft stays sealed and whole: a retry keeps the published body
  const left = await stored(files);
  assert.deepEqual(left.pending, [`${draft.id}.json`]);
  assert.deepEqual(left.bodies.sort(), [body, draft.id].sort());
  const { id } = draft;
  const resumed = await storage.binary.open({ namespace, id, existing: true });
  assert.deepEqual(await resumed.seal({ reuse: true }), ref);
  await resumed.close();
  assert.deepEqual(await stored(files), {
    pending: [],
    manifests: [],
    bodies: [body],
  });
  // Bytes whose removal failed are an orphan for collection
  const failing = await written(storage, bytes);
  const remove = files.binary.remove;
  files.binary.remove = async (folder, name) => {
    if (name === failing.id) throw new Error('disk');
    return remove(folder, name);
  };
  t.after(() => {
    files.binary.remove = remove;
  });
  assert.deepEqual(await failing.seal({ reuse: true }), ref);
  await failing.close();
  files.binary.remove = remove;
  const collected = await storage.collectBinary(namespace);
  assert.deepEqual(collected.removed, [ref]);
  assert.deepEqual(collected.orphans, [failing.id]);
  assert.deepEqual((await stored(files)).bodies, []);
});

test('a reusing seal keeps an encrypted body', async (t) => {
  const encryption = { [namespace]: 'media' };
  const { storage, files } = await openMemory(t, { binary: { encryption } });
  const ref = await sealed(storage, bytes);
  const before = await stored(files, 'ciphertext');
  assert.equal(before.bodies.length, 1);
  const draft = await written(storage, bytes);
  assert.deepEqual(await draft.seal({ reuse: true }), ref);
  await draft.close();
  assert.deepEqual(await stored(files, 'ciphertext'), before);
  assert.deepEqual(await readAll(storage, ref), bytes);
});

// A storage service and grants on it: peers upload through sync, `api`
// calls the routes of its own grant directly
const serve = async (t) => {
  const { storage, files } = await openMemory(t);
  const units = {};
  const permissions = new Permissions();
  const service = registerStorage(createHost(units), storage, {
    permissions,
    methods: ROUTES,
  });
  t.after(() => service.close());
  const connect = () => {
    const connection = new Connection(units);
    connection.open();
    t.after(() => connection.close());
    return connection;
  };
  const peer = (options = {}) => {
    const token = permissions.grant(rules, options);
    const connection = connect();
    return { connection, token, access: Permissions.local(rules) };
  };
  const api = async (options = {}) => {
    const socket = connect();
    await socket.load('globalstorage');
    const token = permissions.grant(rules, options);
    const unit = socket.api.globalstorage;
    return (method, args) => unit[method]({ token, ...args });
  };
  return { storage, files, peer, api };
};

const requireUpload = true;

test('a grant that requires an upload finishes only its own', async (t) => {
  const server = await serve(t);
  const source = await openMemory(t);
  const ref = await sealed(source.storage, bytes);
  const absent = await sealed(source.storage, other);
  await sealed(server.storage, bytes);
  const manifest = await source.storage.binary.manifest(ref);
  const missing = await source.storage.binary.manifest(absent);
  // Nothing tells whether the binary is there
  const call = await server.api({ requireUpload });
  const failures = [];
  for (const reference of [ref, absent]) {
    const failure = await call('finish', { reference }).catch((error) => error);
    failures.push([failure.code, failure.message]);
  }
  assert.equal(failures[0][0], 404);
  assert.deepEqual(failures[1], failures[0]);
  assert.deepEqual(await call('prepare', { reference: ref, manifest }), [
    [0, 10],
  ]);
  assert.deepEqual(
    await call('prepare', { reference: absent, manifest: missing }),
    [[0, 10]],
  );
  // A draft without bytes fails the same way present or not
  const unwritten = [];
  for (const reference of [ref, absent]) {
    const failure = await call('finish', { reference }).catch((error) => error);
    unwritten.push([failure.code, failure.message]);
  }
  assert.equal(unwritten[0][0], 409);
  assert.deepEqual(unwritten[1], unwritten[0]);
  // Without the option a grant publishes what is there
  const shared = await server.api();
  assert.deepEqual(await shared('prepare', { reference: ref, manifest }), []);
  assert.deepEqual(await shared('finish', { reference: ref }), ref);
  await assert.rejects(server.api({ requireUpload: 'yes' }), {
    name: 'TypeError',
  });
});

test('a reusing seal reads the draft once, published or not', async (t) => {
  const source = await openMemory(t, { binary: { chunkSize: 5 } });
  const known = await sealed(source.storage, bytes);
  const manifest = await source.storage.binary.manifest(known);
  const draftOf = async (isPublished) => {
    const { storage, files } = await openMemory(t);
    if (isPublished) await sealed(storage, bytes);
    let read = 0;
    const { open: openBody } = files.binary;
    files.binary.open = (...args) => {
      const body = openBody(...args);
      const count = (offset, length) => {
        read += length;
        return body.read(offset, length);
      };
      return { ...body, read: count };
    };
    const draft = await written(storage, bytes, { manifest });
    const ref = await draft.seal({ reuse: true });
    await draft.close();
    return { read, ref };
  };
  const absent = await draftOf(false);
  assert.deepEqual(await draftOf(true), absent);
});

test('uploads by two grants at once keep one copy', async (t) => {
  const server = await serve(t);
  const source = await openMemory(t);
  const ref = await sealed(source.storage, bytes);
  const seen = [];
  const verified = [];
  const options = {
    requireUpload,
    async verifyBinary(sealedRef, read) {
      verified.push(await read(0, sealedRef.size));
      return true;
    },
    publishedBinary: (published) => seen.push(published),
  };
  const uploads = [server.peer(options), server.peer(options)].map((peer) =>
    source.storage.sync.upload(ref, peer),
  );
  assert.deepEqual(await Promise.all(uploads), [ref, ref]);
  assert.deepEqual(seen, [ref, ref]);
  assert.deepEqual(verified, [bytes, bytes]);
  const after = await stored(server.files);
  assert.deepEqual([after.pending, after.manifests], [[], []]);
  assert.equal(after.bodies.length, 1);
  // A third grant uploads again and finds the same single body
  const third = server.peer(options);
  assert.deepEqual(await source.storage.sync.upload(ref, third), ref);
  const writes = third.connection.calls.filter((item) =>
    item.method.endsWith('/writeRanges'),
  );
  assert.equal(writes.length, 1);
  // The call lists its stream, for a router between the two sides
  assert.deepEqual(writes[0].options.streams, [writes[0].args.streamId]);
  assert.deepEqual(await stored(server.files), after);
  // One that only finishes after the others gets nothing
  const late = await server.api({ requireUpload });
  await assert.rejects(late('finish', { reference: ref }), { code: 404 });
  assert.deepEqual(await readAll(server.storage, ref), bytes);
});

test('a grant resumes its own draft and no other', async (t) => {
  const server = await serve(t);
  const source = await openMemory(t);
  const ref = await sealed(source.storage, bytes);
  let allow = false;
  const options = { requireUpload, verifyBinary: () => allow };
  const peer = server.peer(options);
  await assert.rejects(source.storage.sync.upload(ref, peer), { code: 403 });
  // A draft of a grant without the option is not this grant's either
  const shared = server.peer({ verifyBinary: () => false });
  await assert.rejects(source.storage.sync.upload(ref, shared), {
    code: 403,
  });
  const writesOf = (connection) =>
    connection.calls.filter((item) => item.method.endsWith('/writeRanges'));
  allow = true;
  const fresh = server.peer(options);
  assert.deepEqual(await source.storage.sync.upload(ref, fresh), ref);
  assert.equal(writesOf(fresh.connection).length, 1);
  // The first grant's draft is whole: it seals without new bytes, keeps
  // the body the fresh grant published and goes
  const before = writesOf(peer.connection).length;
  assert.deepEqual(await source.storage.sync.upload(ref, peer), ref);
  assert.equal(writesOf(peer.connection).length, before);
  const { bodies, pending } = await stored(server.files);
  assert.equal(bodies.length, 2);
  assert.equal(pending.length, 1);
});

// A service whose clients name streams that never move a byte
const serveBinaries = async (t, options = {}) => {
  const { storage } = await openMemory(t, { binary: options.binary });
  const units = {};
  const permissions = new Permissions();
  const service = registerStorage(createHost(units), storage, {
    ...options,
    permissions,
    methods: ROUTES,
  });
  t.after(() => service.close());
  const connect = async () => {
    const connection = new Connection(units);
    connection.open();
    t.after(() => connection.close());
    await connection.load('globalstorage');
    const token = permissions.grant(rules);
    const unit = connection.api.globalstorage;
    const call = (method, args) => unit[method]({ token, ...args });
    const write = ({ reference, prepared }, end) => {
      const stream = connection.createStream('upload', end);
      const streamId = stream.id;
      const args = { reference, prepared, ranges: [[0, end]], streamId };
      return { stream, done: call('writeRanges', args) };
    };
    return { connection, call, write };
  };
  return { storage, connect };
};

const describe = async (storage, content) => {
  const reference = await sealed(storage, content);
  const manifest = await storage.binary.manifest(reference);
  return { reference, manifest, prepared: await manifestKey(manifest) };
};

test('one grant holds a share of the binary handles', async (t) => {
  const { storage, connect } = await serveBinaries(t, { maxTransfers: 2 });
  const source = await openMemory(t);
  const target = await describe(source.storage, bytes);
  const first = await connect();
  await first.call('prepare', target);
  const held = [first.write(target, 10), first.write(target, 10)];
  const settled = held.map(({ done }) => done.catch((error) => error.code));
  await assert.rejects(first.write(target, 10).done, { code: 413 });
  await assert.rejects(first.call('prepare', target), { code: 413 });
  // Another grant and the storage's own code are not affected
  const second = await connect();
  const upload = await describe(source.storage, other);
  assert.deepEqual(await second.call('prepare', upload), [[0, 10]]);
  const { stream, done } = second.write(upload, 10);
  stream.write(other);
  stream.end();
  await done;
  const { reference } = upload;
  assert.deepEqual(await second.call('finish', upload), reference);
  assert.deepEqual(await readAll(storage, reference), other);
  for (const { stream } of held) await stream.terminate();
  await Promise.all(settled);
  assert.deepEqual(await first.call('prepare', target), [[0, 10]]);
});

test('a transfer without progress ends', { timeout: 10000 }, async (t) => {
  const { storage, connect } = await serveBinaries(t, { transferIdle: 20 });
  const { connection, call, write } = await connect();
  const source = await openMemory(t);
  const target = await describe(source.storage, bytes);
  await call('prepare', target);
  const upload = write(target, 10);
  upload.stream.write(new Uint8Array(0));
  await assert.rejects(upload.done, { code: 413 });
  // A reader that takes nothing
  const reference = await sealed(storage, other);
  const { createStream } = connection;
  connection.createStream = (...args) => {
    const stream = createStream.apply(connection, args);
    const drained = Promise.withResolvers();
    stream.write = () => false;
    stream.drain = () => drained.promise;
    stream.terminate = async () => drained.reject(new Error('terminated'));
    return stream;
  };
  const args = { reference, ranges: [[0, 10]], streamId: 'download' };
  await assert.rejects(call('readRanges', args), { code: 413 });
});

test('a trickle of bytes is no progress', { timeout: 20000 }, async (t) => {
  const { storage, connect } = await serveBinaries(t, { transferIdle: 50 });
  const { call, write } = await connect();
  const source = await openMemory(t, { binary: { chunkSize: 60000 } });
  const content = new Uint8Array(60000).fill(7);
  const target = await describe(source.storage, content);
  await call('prepare', target);
  const upload = write(target, content.length);
  const refused = assert.rejects(upload.done, { code: 413 });
  const over = { done: false };
  const finish = () => void (over.done = true);
  upload.done.then(finish, finish);
  let sent = 0;
  while (!over.done && sent < content.length) {
    upload.stream.write(content.subarray(sent, ++sent));
    await tick();
  }
  if (!over.done) upload.stream.end();
  await refused;
  assert.ok(sent < content.length);
  // The same bytes in whole frames are taken
  const again = write(target, content.length);
  for (let at = 0; at < content.length; at += 20000) {
    again.stream.write(content.subarray(at, at + 20000));
  }
  again.stream.end();
  await again.done;
  assert.deepEqual(await call('finish', target), target.reference);
  assert.deepEqual(await readAll(storage, target.reference), content);
});

test('remote transfers leave handles to local callers', async (t) => {
  const binary = { reservedHandles: 255 };
  const { storage, connect } = await serveBinaries(t, { binary });
  const { call } = await connect();
  const reference = await sealed(storage, bytes);
  const reader = await storage.binary.openSealed(reference);
  const args = { reference, ranges: [[0, 10]], streamId: 'download' };
  await assert.rejects(call('readRanges', args), { code: 413 });
  assert.deepEqual(await readAll(storage, reference), bytes);
  await reader.close();
  await call('readRanges', args);
});

test('limits of binary transfers are checked', async (t) => {
  const invalid = [0, -1, 1.5, '16'];
  for (const value of invalid) {
    await assert.rejects(serveBinaries(t, { maxTransfers: value }), RangeError);
    await assert.rejects(serveBinaries(t, { transferIdle: value }), RangeError);
  }
  await assert.rejects(
    openMemory(t, { binary: { reservedHandles: 256 } }),
    RangeError,
  );
});

// The digest of `content` with the chunk digests of other bytes
const forgedManifest = async (storage, content) => {
  const { manifest } = await describe(storage, content);
  const { manifest: wrong } = await describe(storage, other);
  return { ...manifest, chunks: wrong.chunks };
};

test('a wrong manifest does not block an upload', async (t) => {
  const server = await serve(t);
  const source = await openMemory(t);
  const { storage } = source;
  const { reference, manifest } = await describe(storage, bytes);
  const forged = await forgedManifest(storage, bytes);
  const prepared = await manifestKey(forged);
  const { connection, token } = server.peer();
  await connection.load('globalstorage');
  const api = connection.api.globalstorage;
  await api.prepare({ token, reference, manifest: forged });
  const ranges = [[0, 10]];
  const write = (stream, key) => {
    const args = { reference, prepared: key, ranges, streamId: stream.id };
    return api.writeRanges({ token, ...args });
  };
  const unnamed = connection.createStream('upload', 10);
  await assert.rejects(write(unnamed, undefined), { code: 400 });
  const stream = connection.createStream('upload', 10);
  const done = write(stream, prepared);
  stream.write(other);
  stream.end();
  await done;
  assert.deepEqual(await api.prepare({ token, reference, manifest }), ranges);
  assert.equal((await stored(server.files)).pending.length, 2);
  // The seal proves the manifest wrong and removes its draft alone
  await assert.rejects(api.finish({ token, reference, prepared }));
  assert.equal((await stored(server.files)).pending.length, 1);
  assert.equal(await server.storage.binary.has(reference), false);
  assert.deepEqual(
    await storage.sync.upload(reference, server.peer()),
    reference,
  );
  assert.deepEqual(await readAll(server.storage, reference), bytes);
  assert.deepEqual((await stored(server.files)).pending, []);
});

test('a wrong manifest does not block a download', async (t) => {
  const server = await serve(t);
  const reference = await sealed(server.storage, bytes);
  const forged = await forgedManifest(server.storage, bytes);
  const device = await openMemory(t);
  const hostile = new Connection({
    globalstorage: {
      manifest: async () => forged,
      readRanges: async ({ streamId }, { client }) => {
        const stream = client.createStream('download', 10, streamId);
        stream.write(other);
        stream.end();
      },
      release: async () => true,
    },
  });
  hostile.open();
  t.after(() => hostile.close());
  const access = Permissions.local(rules);
  const { sync } = device.storage;
  await assert.rejects(
    sync.download(reference, { connection: hostile, token: 'token', access }),
    { code: 'EINVALID' },
  );
  const empty = { pending: [], manifests: [], bodies: [] };
  assert.deepEqual(await stored(device.files), empty);
  assert.deepEqual(await sync.download(reference, server.peer()), reference);
  assert.deepEqual(await readAll(device.storage, reference), bytes);
});

test('a transfer in many small pieces is refused', async (t) => {
  const { connect } = await serveBinaries(t);
  const { connection, call } = await connect();
  const source = await openMemory(t, { binary: { chunkSize: 1024 } });
  const content = new Uint8Array(2048).fill(7);
  const target = await describe(source.storage, content);
  const { reference, prepared } = target;
  await call('prepare', target);
  const send = async (first, count) => {
    const ranges = [];
    for (let i = first; i < first + count; i++) ranges.push([2 * i, 2 * i + 1]);
    const stream = connection.createStream('upload', count);
    stream.write(content.subarray(0, count));
    stream.end();
    const args = { reference, prepared, ranges, streamId: stream.id };
    await call('writeRanges', args);
  };
  // Two chunks and the pieces allowed beside them
  await assert.rejects(send(0, 67), { code: 400 });
  for (let i = 0; i < 4; i++) await send(i * 64, 64);
  await assert.rejects(send(256, 1), { code: 413 });
  // Whole chunks still complete the draft
  const stream = connection.createStream('upload', 2048);
  stream.write(content);
  stream.end();
  const args = { reference, prepared, ranges: [[0, 2048]] };
  await call('writeRanges', { ...args, streamId: stream.id });
  assert.deepEqual(await call('finish', { reference, prepared }), reference);
});
