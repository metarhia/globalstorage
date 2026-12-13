'use strict';

const SYNC_UNIT = 'globalstorage';

const REMOTE_STATUS = {
  EACCESS: 403,
  ECONTRACT: 422,
  EPROTOCOL: 400,
  ECIPHER: 400,
  ESCHEMA: 422,
  ECONFLICT: 409,
  EUNIQUE: 409,
  ELIMIT: 413,
  ENOTFOUND: 404,
  EBUSY: 423,
  ELOCKED: 423,
  ENOANCHOR: 404,
  EUNTRUSTED: 403,
  EDETACHED: 503,
};

const combinedSignal = (first, second) =>
  second && first !== second ? AbortSignal.any([first, second]) : first;

const SYNC_STORAGE = Symbol('storage synchronization');

const anchorResource = () => ({ id: '', entity: 'anchor', scope: 'audit' });

module.exports = {
  REMOTE_STATUS,
  SYNC_STORAGE,
  SYNC_UNIT,
  anchorResource,
  combinedSignal,
};
