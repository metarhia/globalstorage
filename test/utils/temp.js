'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');

const useTemp = async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gs-test-'));
  const options = { recursive: true, force: true };
  t.after(() => fs.rm(dir, options).catch(() => {}));
  return dir;
};

module.exports = { useTemp };
