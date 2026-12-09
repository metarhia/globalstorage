'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { build } = require('metarhia-build');
const api = require('./globalstorage.js');

build(__dirname);
const filename = path.join(__dirname, 'globalstorage.mjs');
const bundle = fs.readFileSync(filename, 'utf8');
const start = bundle.lastIndexOf('\nexport {\n');
if (start < 0) throw new Error('Browser bundle has no exports');
const exportsOf = Object.keys(api)
  .map((name) => `  ${name},\n`)
  .join('');
fs.writeFileSync(
  filename,
  `${bundle.slice(0, start)}\nexport {\n${exportsOf}};\n`,
);
