'use strict';

const { assign } = require('./crdt.js');
const { recordProjection, recordRevision } = require('./record-state.js');
const { Revisions } = require('./revisions.js');

const HEAD_STAMP = { time: 0, replica: 'globalstorage-heads' };

const graphOf = (record) => ({
  id: record.resource ?? record.id,
  entity: record.entity,
  scope: record.scope,
});

const policyOf = ({ sync, receiveOnly }) =>
  receiveOnly ? { sync, receiveOnly } : { sync };

const belongsTo = (record, root) =>
  record?.resource === root.id &&
  record.entity === root.entity &&
  record.scope === root.scope &&
  record.strategy === 'immutable' &&
  !record.deleted;

const versionRecord = async (revision, root) => {
  const { id, resource, parents, provenance } = revision;
  const { entity, scope } = root;
  const record = {
    id,
    resource,
    entity,
    scope,
    parents,
    strategy: 'immutable',
    deleted: false,
    ...policyOf(root),
    state: revision.state,
  };
  if (provenance !== undefined) record.provenance = provenance;
  record.revision = await recordRevision(record);
  return record;
};

// A resource record owns identity and policy. Its revision records are the
// authority for history and heads across partially committed batches.
class RevisionRecords {
  #get;
  #all;
  #heads;
  #stage;
  #prune;
  #options;

  constructor({ get, entries, heads, stage, prune, options }) {
    this.#get = get;
    this.#all = entries;
    this.#heads = heads;
    this.#stage = stage;
    this.#prune = prune;
    this.#options = options;
  }

  async *#entries(entity, resource, scope) {
    for await (const header of this.#all(entity, resource)) {
      if (
        header.resource !== undefined &&
        (scope === undefined || header.scope === scope) &&
        !header.deleted &&
        !header.evicted
      ) {
        yield header;
      }
    }
  }

  #graph(root, drafts, put) {
    return new Revisions(
      root.id,
      {
        heads: () => this.#heads(root.id),
        get: async (id) => {
          const record = await this.#get(id, drafts);
          return belongsTo(record, root) ? record : null;
        },
        put,
        entries: () => this.#entries(root.entity, root.id, root.scope),
        prune: (ids, graph) => this.#prune(root.id, ids, graph),
      },
      this.#options,
    );
  }

  async #stageRoot(record, current, drafts) {
    const root = { ...record, state: {} };
    root.revision = await recordRevision(root);
    if (
      !current ||
      root.revision !== current.revision ||
      root.sync !== current.sync ||
      root.receiveOnly !== current.receiveOnly
    ) {
      await this.#stage(root, current, drafts);
    }
  }

  #writing(root, drafts) {
    return this.#graph(root, drafts, async (revision) => {
      const previous = await this.#get(revision.id, drafts);
      if (belongsTo(previous, root)) return previous;
      if (previous) throw new Error('Revision ID is already in use');
      const record = await versionRecord(revision, root);
      await this.#stage(record, previous, drafts);
      return record;
    });
  }

  async revise(command, current, record, drafts) {
    if (record.strategy !== 'versioned') {
      throw new Error('Record is not versioned');
    }
    const { fields, parents } = command;
    await this.#stageRoot(record, current, drafts);
    return this.#writing(record, drafts).append(
      fields,
      parents,
      record.provenance,
      record.sync,
    );
  }

  async receive(record, current, drafts) {
    const { resource, entity, scope } = record;
    let root = await this.#get(resource, drafts);
    if (root) {
      if (
        root.entity !== entity ||
        root.scope !== scope ||
        root.strategy !== 'versioned' ||
        (!root.sync && !root.receiveOnly && !root.evicted)
      ) {
        throw new Error('History revision conflicts with its resource');
      }
    } else {
      root = {
        id: resource,
        entity,
        scope,
        strategy: 'versioned',
        deleted: false,
        ...policyOf(record),
      };
      await this.#stageRoot(root, null, drafts);
    }
    if (belongsTo(current, root) && current.revision === record.revision) {
      return;
    }
    await this.#graph(root, drafts).verify(record);
    if (current) throw new Error('Revision ID is already in use');
    await this.#stage(record, current, drafts);
  }

  async current(record) {
    if (record?.strategy !== 'versioned' || record.deleted) return record;
    const heads = await this.#graph(record).heads();
    if (heads.length === 0) return null;
    const root = { ...record, state: assign({ heads }, HEAD_STAMP) };
    root.revision = await recordRevision(root);
    return root;
  }

  async project(record) {
    if (!record || record.evicted) return null;
    if (record.resource === undefined) {
      const current = await this.current(record);
      return current ? recordProjection(current) : null;
    }
    const data = await this.#graph(graphOf(record)).read(record);
    return data === undefined ? null : recordProjection(record, data);
  }

  async *history(resource) {
    if (resource === undefined) {
      for await (const { id } of this.#entries()) {
        const view = await this.project(await this.#get(id));
        if (view) yield view;
      }
      return;
    }
    const root = await this.#get(resource);
    if (root?.strategy !== 'versioned') return;
    const graph = this.#graph(root);
    for await (const record of graph.history()) {
      const data = await graph.read(record);
      if (data !== undefined) yield recordProjection(record, data);
    }
  }

  async compact(resource, options) {
    const root = await this.#get(resource);
    if (root?.strategy !== 'versioned') return [];
    return this.#graph(root).compact(options);
  }

  async merge(resource, parents, drafts) {
    const root = await this.#get(resource, drafts);
    if (root?.strategy !== 'versioned' || root.deleted) return null;
    return this.#writing(root, drafts).merge(parents);
  }
}

module.exports = { RevisionRecords };
