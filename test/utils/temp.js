'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');

const createTemp = async () => {
  const root = await fs.realpath(os.tmpdir());
  return fs.mkdtemp(path.join(root, 'gs-test-'));
};

const cleanupTemp = async (dir) => {
  const rmOptions = { recursive: true, force: true };
  try {
    await fs.rm(dir, rmOptions);
  } catch {
    // ignore missing or already removed paths
  }
};

const useTemp = async (t) => {
  const dir = await createTemp();
  t.after(() => cleanupTemp(dir));
  return dir;
};

module.exports = { createTemp, cleanupTemp, useTemp };
