# GlobalStorage

[![NPM Version](https://badge.fury.io/js/globalstorage.svg)](https://badge.fury.io/js/globalstorage)
[![NPM Downloads/Month](https://img.shields.io/npm/dm/globalstorage.svg)](https://www.npmjs.com/package/globalstorage)
[![NPM Downloads](https://img.shields.io/npm/dt/globalstorage.svg)](https://www.npmjs.com/package/globalstorage)

Globalstorage is a local-first database for Node.js and browsers.

[Metautil](https://github.com/metarhia/metautil) 6 is the only runtime
dependency, for now from its branch `shared-utilities`. npm 12 installs a
dependency from Git with `--allow-git=all`. Bundlers that honor the
`browser` field resolve the browser module's `./metautil.js` import to the
installed Metautil package. When serving files directly, put
`metautil.mjs` from the same package beside `globalstorage.mjs` under the
name `metautil.js`. Service Workers and Dedicated Workers that import it
must be module workers.

## Development

Run `npm ci --allow-git=all`, `npm run build` and `npm test` from the
checkout. The build regenerates the browser module from the shared source.
Node.js 22 or later is required.

## Contributors

See GitHub for full [contributors list](https://github.com/metarhia/globalstorage/graphs/contributors)
