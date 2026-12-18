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

module.exports = { exportAll };
