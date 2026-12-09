'use strict';

// Every record a grant exports, page by page
const exportAll = async (from, access) => {
  const records = [];
  let cursor = null;
  for (;;) {
    const page = await from.sync.exportPage(cursor, { access });
    records.push(...page.records);
    cursor = page.cursor;
    if (!page.more) return records;
  }
};

// What one record is exported as
const messageOf = async (from, id, access) => {
  const selection = { ids: [id] };
  const page = await from.sync.exportPage(null, { access, selection });
  return page.records[0];
};

// The `revisionNodes` of an import, answered by the source storage
const nodesFrom = (source, access) => (offer, cursor, request) =>
  source.sync.revisionNodes(offer, cursor, { access, ...request });

module.exports = { exportAll, messageOf, nodesFrom };
