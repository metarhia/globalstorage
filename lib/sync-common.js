'use strict';

const SYNC_UNIT = 'globalstorage';

const REMOTE_STATUS = {
  EACCESS: 403,
  ECONTRACT: 422,
  EPROTOCOL: 400,
  ECIPHER: 400,
  ESCHEMA: 422,
  ECONFLICT: 409,
  EIMMUTABLE: 409,
  EUNIQUE: 409,
  ECLOCK: 422,
  ELIMIT: 413,
  ENOTFOUND: 404,
  EBUSY: 423,
  ELOCKED: 423,
  ENOANCHOR: 404,
  EUNTRUSTED: 403,
  EDETACHED: 503,
};

// Codes of a record refused for what it carries: a pull or a push lists it
// and goes on. Any other failure (a lock, an abort, the files, a race)
// stops the page
const REFUSALS = [
  'EACCESS',
  'EPROTOCOL',
  'ESCHEMA',
  'EIMMUTABLE',
  'EUNIQUE',
  'ESCOPE',
  'EENTITY',
  'ELIMIT',
  'ECLOCK',
];

const SYNC_STORAGE = Symbol('storage synchronization');

const anchorResource = () => ({ id: '', entity: 'anchor', scope: 'audit' });

module.exports = {
  REMOTE_STATUS,
  REFUSALS,
  SYNC_STORAGE,
  SYNC_UNIT,
  anchorResource,
};
