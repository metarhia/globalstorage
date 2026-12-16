'use strict';

const { createMemoryFiles } = require('../..');

const crashed = new Error('crashed');

// Memory files that mirror their durable state into `disk`. After
// crashAfter(count), the next count changes complete; every change after
// them throws, as if the process stopped there
const crashable = async (seed = new Map()) => {
  const files = createMemoryFiles();
  for (const [entry, text] of seed) {
    const at = entry.lastIndexOf('/');
    await files.write(entry.slice(0, at), entry.slice(at + 1), text);
  }
  const disk = new Map(seed);
  const changes = [];
  let limit = Infinity;
  const check = () => {
    if (changes.length < limit) return;
    limit = -1;
    throw crashed;
  };
  const wrapped = { ...files };
  for (const method of ['write', 'remove']) {
    wrapped[method] = async (folder, name, text, options) => {
      check();
      await files[method](folder, name, text, options);
      const entry = `${folder}/${name}`;
      if (method === 'remove') disk.delete(entry);
      else disk.set(entry, text);
      changes.push(entry);
      check();
    };
  }
  // A move is one change per entry, so a cut can fall inside a chunk
  const moves = [];
  wrapped.move = async (fromFolder, toFolder, names, options) => {
    moves.push(names.length);
    for (const [from, to] of names) {
      check();
      await files.move(fromFolder, toFolder, [[from, to]], options);
      const source = `${fromFolder}/${from}`;
      const entry = `${toFolder}/${to}`;
      disk.set(entry, disk.get(source));
      disk.delete(source);
      changes.push(entry);
      check();
    }
  };
  const crashAfter = (count = Infinity) => {
    changes.length = 0;
    limit = count;
  };
  return { files: wrapped, disk, crashAfter, changes, moves };
};

module.exports = { crashed, crashable };
