'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const { useTemp } = require('./temp.js');

const BUNDLE = path.join(__dirname, '..', '..', 'globalstorage.mjs');

// The bundle imports `./metautil.js`, so both files lie in one folder, as
// an application serves them
const importBundle = async (t) => {
  const dir = await useTemp(t);
  const bundle = path.join(dir, 'globalstorage.mjs');
  const metautil = require.resolve('metautil/metautil.mjs');
  await fs.writeFile(path.join(dir, 'package.json'), '{"type":"module"}');
  await fs.copyFile(BUNDLE, bundle);
  await fs.copyFile(metautil, path.join(dir, 'metautil.js'));
  return import(pathToFileURL(bundle));
};

module.exports = { importBundle };
