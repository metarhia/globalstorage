'use strict';

const { createHash } = require('node:crypto');

const calculateHash = (data) =>
  createHash('sha256').update(JSON.stringify(data)).digest('hex');

module.exports = { calculateHash };
