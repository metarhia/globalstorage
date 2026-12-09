'use strict';

const { recordSlot } = require('../../lib/records.js');

// Where a record and its revision nodes live: files are named by the slot
const recordFolder = (id) => `records/${recordSlot(id).slice(0, 2)}`;

const recordName = (id) => `${recordSlot(id)}.json`;

const nodeFolder = (id) => {
  const slot = recordSlot(id);
  return `revisions/${slot.slice(0, 2)}/${slot}`;
};

module.exports = { recordFolder, recordName, nodeFolder };
