'use strict';

const { codedError } = require('./format.js');
const { checkFolder, checkName, createLocks } = require('./fsi-common.js');
const { checkMoves, missingFile } = require('./fsi-common.js');

const encoder = new TextEncoder();

const createMemoryFiles = () => {
  const folders = new Map();
  const bodies = new Map();
  const locks = createLocks();

  const folderOf = (folder) => {
    let names = folders.get(checkFolder(folder));
    if (!names) {
      names = new Map();
      folders.set(folder, names);
    }
    return names;
  };

  const bodyKey = (folder, body) => `${checkFolder(folder)}/${checkName(body)}`;

  // Bodies grow geometrically: appends stay linear in total bytes
  const binaryRead = async (folder, body, offset, length) => {
    const item = bodies.get(bodyKey(folder, body));
    if (!item || offset + length > item.length) {
      throw codedError('ECORRUPT', 'Confirmed binary bytes are missing');
    }
    return item.buffer.slice(offset, offset + length);
  };

  const reserve = (key, size) => {
    const item = bodies.get(key) ?? { buffer: new Uint8Array(0), length: 0 };
    if (size > item.buffer.length) {
      const capacity = Math.max(size, item.buffer.length * 2, 1024);
      const buffer = new Uint8Array(capacity);
      buffer.set(item.buffer.subarray(0, item.length));
      item.buffer = buffer;
    }
    bodies.set(key, item);
    return item;
  };

  const binary = {
    async write(folder, body, offset, data) {
      const key = bodyKey(folder, body);
      const end = offset + data.length;
      const item = reserve(key, end);
      if (offset > item.length) item.buffer.fill(0, item.length, offset);
      item.buffer.set(data, offset);
      item.length = Math.max(item.length, end);
    },
    read: binaryRead,
    open: (folder, body) => ({
      read: (offset, length) => binaryRead(folder, body, offset, length),
    }),
    async size(folder, body) {
      const item = bodies.get(bodyKey(folder, body));
      return item ? item.length : -1;
    },
    async truncate(folder, body, size) {
      const key = bodyKey(folder, body);
      const item = reserve(key, size);
      if (size > item.length) item.buffer.fill(0, item.length, size);
      item.length = size;
    },
    async remove(folder, body) {
      bodies.delete(bodyKey(folder, body));
    },
    async bodies(folder) {
      const prefix = `${checkFolder(folder)}/`;
      const result = [];
      for (const key of bodies.keys()) {
        if (key.startsWith(prefix)) result.push(key.slice(prefix.length));
      }
      return result;
    },
  };

  const read = async (folder, name) =>
    folders.get(checkFolder(folder))?.get(checkName(name));

  const list = async (folder) => {
    const names = folders.get(checkFolder(folder));
    return names ? Array.from(names.keys()) : [];
  };

  // Direct children of a folder (the root by default). Bodies are listed
  // beside the text files of their folder. Nothing is on disk here.
  const measure = async (folder) => {
    const prefix = folder === undefined ? '' : `${checkFolder(folder)}/`;
    const found = new Map();
    const note = (path, size) => {
      if (!path.startsWith(prefix)) return;
      const rest = path.slice(prefix.length);
      const slash = rest.indexOf('/');
      if (slash < 0) {
        found.set(rest, { name: rest, kind: 'file', size, allocated: null });
        return;
      }
      const name = rest.slice(0, slash);
      if (!found.has(name)) found.set(name, { name, kind: 'folder' });
    };
    // Names hold no slash: only folders under the prefix have its files
    for (const [path, names] of folders) {
      if (!`${path}/`.startsWith(prefix)) continue;
      for (const [name, text] of names) {
        note(`${path}/${name}`, encoder.encode(text).length);
      }
    }
    for (const [path, item] of bodies) note(path, item.length);
    return Array.from(found.values());
  };

  return {
    root: 'memory',
    estimate: async () => null,
    measure,
    read,
    async write(folder, name, text, options = {}) {
      options.signal?.throwIfAborted();
      folderOf(folder).set(checkName(name), text);
    },
    async remove(folder, name) {
      folders.get(checkFolder(folder))?.delete(checkName(name));
    },
    async move(fromFolder, toFolder, names, options = {}) {
      checkMoves(names);
      const source = folders.get(checkFolder(fromFolder));
      checkFolder(toFolder);
      for (const [from, to] of names) {
        options.signal?.throwIfAborted();
        const text = source?.get(from);
        if (text === undefined) throw missingFile(fromFolder, from);
        if (fromFolder === toFolder && from === to) continue;
        folderOf(toFolder).set(to, text);
        source.delete(from);
      }
    },
    list,
    async readFolder(folder) {
      const names = await list(folder);
      return { names, read: (name) => read(folder, name) };
    },
    lock: locks.lock,
    tryLock: locks.tryLock,
    protect: async (task) => task(),
    binary,
    async close() {
      folders.clear();
      bodies.clear();
    },
  };
};

module.exports = { createMemoryFiles };
