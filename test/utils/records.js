'use strict';

const { Permissions, Replica } = require('../..');
const { cleanupTemp, createTemp } = require('./temp.js');

const openReplica = async (t, options = {}) => {
  let { path } = options;
  path ??= await createTemp();
  const replica = new Replica({ ...options, path });
  t.after(async () => {
    await replica.close();
    if (!options.path) await cleanupTemp(path);
  });
  return replica.open();
};

const scope = 'shared';
const message = (replica, id, content, options) =>
  replica.assign(
    'message',
    id,
    { content, username: 'ada' },
    { scope, sync: true, ...options },
  );

const like = (replica, id) =>
  replica.increment('message', id, ['likes'], 1, { scope });

const values = async (replica) => {
  const { records } = await replica.query({ limit: 100 });
  return Object.fromEntries(records.map(({ id, data }) => [id, data]));
};

const permissions = new Permissions([
  { operations: ['read', 'write', 'delete', 'sync'] },
]);
const allow = () => true;
const outbound = { authorize: allow, permissions };
const accept = () => ({ accept: true, sync: true });
const inbound = { authorize: accept, permissions, origin: 'peer' };
const exported = async (replica) => {
  const records = [];
  let cursor = null;
  for (;;) {
    const page = await replica.exchange(cursor, outbound);
    records.push(...page.records);
    if (!page.more) return records;
    cursor = page.cursor;
  }
};

module.exports = {
  openReplica,
  scope,
  message,
  like,
  values,
  permissions,
  outbound,
  inbound,
  exported,
};
