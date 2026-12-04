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
const available = new Set(
  bundle
    .slice(start + '\nexport {\n'.length, -3)
    .split(',')
    .map((name) => name.trim()),
);
const names = Object.keys(api);
for (const name of names) {
  if (!available.has(name)) throw new Error(`Missing browser export ${name}`);
}
const exportsOf = names.map((name) => `  ${name},\n`).join('');
fs.writeFileSync(
  filename,
  `${bundle.slice(0, start)}\nexport {\n${exportsOf}};\n`,
);
