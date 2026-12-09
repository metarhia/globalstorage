'use strict';

const { combinedSignal } = require('./format.js');
const { binaryStream, binaryServed } = require('./binary.js');

const MEDIA_BLOCK = 1024 * 1024;
const MEDIA_RANGE = /^bytes=(\d*)-(\d*)$/;
const MEDIA_METHODS = ['GET', 'HEAD'];
const MEDIA_TYPE = 'application/octet-stream';

// RFC 9110: an invalid or multi-range header is ignored (200), a valid range
// beyond the representation is unsatisfiable (416)
const mediaRange = (header, size) => {
  const whole = { status: 200, start: 0, end: size };
  if (header === null) return whole;
  const match = MEDIA_RANGE.exec(header.trim());
  if (match === null) return whole;
  const first = match[1];
  const last = match[2];
  const unsatisfiable = { status: 416, start: 0, end: 0 };
  if (first === '' && last === '') return whole;
  if (first === '') {
    const suffix = Number(last);
    if (suffix === 0 || size === 0) return unsatisfiable;
    return { status: 206, start: Math.max(0, size - suffix), end: size };
  }
  const start = Number(first);
  const stop = last === '' ? Infinity : Number(last);
  if (stop < start) return whole;
  if (start >= size) return unsatisfiable;
  return { status: 206, start, end: Math.min(stop + 1, size) };
};

const mediaOpen = async (binary, ref, pending, options) => {
  try {
    return await (pending
      ? binary.openPreview(ref, options)
      : binary.openSealed(ref, options));
  } catch (error) {
    if (error.code === 'ENOTFOUND') return null;
    throw error;
  }
};

const mediaRespond = (reader, request, contentType) => {
  const { size } = reader;
  const range = mediaRange(request.headers.get('Range'), size);
  const type = {
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'no-store',
    'Content-Type': contentType,
  };
  const headers = new Headers(type);
  if (range.status === 416) {
    headers.set('Content-Range', `bytes */${size}`);
    headers.set('Content-Length', '0');
    return { status: 416, headers, length: 0, start: 0 };
  }
  const length = range.end - range.start;
  headers.set('Content-Length', `${length}`);
  if (range.status === 206) {
    const content = `bytes ${range.start}-${range.end - 1}/${size}`;
    headers.set('Content-Range', content);
  }
  const { status, start } = range;
  return { status, headers, length, start };
};

// The request names one resource. A caller's reader serves it only when this
// store issued it, it is still open and it reads exactly that resource, and
// authorization sees that resource; reusing a reader never reuses a decision
const serveMedia = async (binary, request, ref, options = {}) => {
  const { contentType = MEDIA_TYPE, authorize, waitUntil } = options;
  const pending = options.pending === true;
  const signal = combinedSignal(request.signal, options.signal);
  signal.throwIfAborted();
  if (!MEDIA_METHODS.includes(request.method)) {
    const headers = { Allow: 'GET, HEAD' };
    return new Response(null, { status: 405, headers });
  }
  const owned = options.reader ?? null;
  let reader = owned;
  reader ??= await mediaOpen(binary, ref, pending, { signal });
  if (reader === null) return new Response(null, { status: 404 });
  const release = () => (owned ? undefined : reader.close());
  try {
    const resource = binaryServed(binary, reader, ref, pending);
    if (resource === null) {
      throw new TypeError('Media reader does not match its reference');
    }
    // A supplied callback permits only by returning true
    const isChecked = authorize !== undefined;
    const verdict = isChecked ? await authorize(resource) : true;
    if (verdict !== true) {
      await release();
      return new Response(null, { status: 404 });
    }
    signal.throwIfAborted();
    const { status, headers, length, start } = mediaRespond(
      reader,
      request,
      contentType,
    );
    const isEmpty = request.method === 'HEAD' || length === 0;
    if (isEmpty) {
      await release();
      return new Response(null, { status, headers });
    }
    const lifetime = Promise.withResolvers();
    waitUntil?.(lifetime.promise);
    const close = async () => {
      try {
        await release();
      } finally {
        lifetime.resolve();
      }
    };
    const read = (position, size) => reader.read(position, size);
    const open = () => ({ read, position: start, end: start + length });
    const body = binaryStream(open, { blockSize: MEDIA_BLOCK, signal, close });
    return new Response(body, { status, headers });
  } catch (error) {
    await release();
    throw error;
  }
};

module.exports = { serveMedia };
