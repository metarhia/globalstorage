'use strict';

const { open, createMemoryFiles } = require('../..');

// Every write and removal the storage makes after `watch` is called
const recordedDatabase = async (t, schema) => {
  const raw = createMemoryFiles();
  const changes = [];
  let isWatching = false;
  const files = {
    ...raw,
    write(folder, ...args) {
      if (isWatching) changes.push(folder);
      return raw.write(folder, ...args);
    },
    remove(folder, ...args) {
      if (isWatching) changes.push(folder);
      return raw.remove(folder, ...args);
    },
  };
  const storage = await open({ files, schema });
  t.after(() => storage.close());
  const watch = () => {
    isWatching = true;
  };
  return { storage, changes, watch };
};

module.exports = { recordedDatabase };
