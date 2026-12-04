'use strict';

const { assign, isJson } = require('./crdt.js');
const { recordProjection, recordRevision } = require('./record-state.js');
const { Revisions, isRevisionBody } = require('./revisions.js');

const HEAD_STAMP = { time: 0, replica: 'globalstorage-heads' };
const HEADER_PAGE = 100;

const isDocument = (value) =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isVersionBody = (state) => {
  if (!isRevisionBody(state)) return false;
  if (Object.hasOwn(state, 'snapshot')) return isDocument(state.snapshot);
  return state.changes.every(([path]) => path.length > 0);
};

const revisionBody = (revision) =>
  Object.hasOwn(revision, 'snapshot')
    ? { snapshot: revision.snapshot }
    : { changes: revision.changes };

const revisionEnvelope = ({ id, resource, parents, provenance, state }) => ({
  id,
  resource,
  parents,
  provenance,
  ...revisionBody(state),
});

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
    state: revisionBody(revision),
  };
  if (provenance !== undefined) record.provenance = provenance;
  record.revision = await recordRevision(record);
  return record;
};

// A resource record owns identity and policy. Its revision records are the
// authority for history and heads across partially committed batches.
class RevisionRecords {
  #get;
  #headers;
  #heads;
  #stage;
  #prune;
  #options;

  constructor({ get, headers, heads, stage, prune, options }) {
    this.#get = get;
    this.#headers = headers;
    this.#heads = heads;
    this.#stage = stage;
    this.#prune = prune;
    this.#options = options;
  }

  async *#records(entity, drafts, resource) {
    let after = '';
    for (;;) {
      const page = await this.#headers(after, HEADER_PAGE, entity, resource);
      for (const header of page) {
        if (drafts?.has(header.id)) continue;
        const record = await this.#get(header.id);
        if (record?.resource !== undefined) yield record;
      }
      if (page.length < HEADER_PAGE) break;
      after = page.at(-1).key;
    }
    for (const { record } of drafts?.values() ?? []) {
      if (
        record.resource !== undefined &&
        (!entity || record.entity === entity)
      ) {
        yield record;
      }
    }
  }

  #graph(root, drafts, put) {
    const records = () => this.#records(root.entity, drafts, root.id);
    const store = {
      heads: () => this.#heads(root.id),
      get: async (_resource, id) => {
        const record = await this.#get(id, drafts);
        if (!belongsTo(record, root)) return null;
        return revisionEnvelope(record);
      },
      put: (_resource, revision) => put(revision),
      async *entries() {
        for await (const record of records()) {
          if (belongsTo(record, root)) yield revisionEnvelope(record);
        }
      },
      prune: async (resource, ids) => {
        if (ids.length === 0) return;
        if (!this.#prune) throw new Error('Revision pruning is unavailable');
        await this.#prune(resource, ids);
      },
    };
    return new Revisions(store, this.#options);
  }

  async #stageRoot(record, current, drafts) {
    const root = { ...record, state: {} };
    root.revision = await recordRevision(root);
    if (
      !current ||
      root.revision !== current.revision ||
      root.sync !== current.sync ||
      root.receiveOnly !== current.receiveOnly ||
      JSON.stringify(root.provenance) !== JSON.stringify(current.provenance)
    ) {
      await this.#stage(root, current, drafts);
    }
  }

  #writing(root, drafts) {
    return this.#graph(root, drafts, async (revision) => {
      const previous = await this.#get(revision.id, drafts);
      if (previous) throw new Error('Revision ID is already in use');
      const record = await versionRecord(revision, root);
      await this.#stage(record, previous, drafts);
    });
  }

  async revise(command, current, record, drafts) {
    if (record.strategy !== 'versioned') {
      throw new Error('Record is not versioned');
    }
    const { fields, parents } = command;
    if (!isDocument(fields) || !isJson(fields, 0)) {
      throw new TypeError('Revision fields must be a JSON object');
    }
    const graph = this.#writing(record, drafts);
    let selected = parents;
    if (selected === undefined) {
      selected = await graph.heads(record.id);
      if (selected.length > 1) throw new Error('Select a revision parent');
    }
    await this.#stageRoot(record, current, drafts);
    let forceSnapshot = false;
    if (record.sync && Array.isArray(selected) && selected.length === 1) {
      const predecessor = await this.#get(selected[0], drafts);
      forceSnapshot = predecessor?.sync === false;
    }
    return graph.append(record.id, fields, {
      parents: selected,
      provenance: record.provenance,
      forceSnapshot,
    });
  }

  async receive(record, current, drafts) {
    const { resource, entity, scope } = record;
    if (
      record.deleted ||
      record.id === resource ||
      !isVersionBody(record.state)
    ) {
      throw new Error('Invalid history revision');
    }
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
    const graph = this.#graph(root, drafts, async () => {
      if (current) throw new Error('Revision ID is already in use');
      await this.#stage(record, current, drafts);
    });
    return graph.ingest(resource, revisionEnvelope(record), {
      allowMissing: true,
    });
  }

  async current(record, drafts) {
    if (record?.strategy !== 'versioned' || record.deleted) return record;
    const heads = await this.#graph(record, drafts).heads(record.id);
    if (heads.length === 0) return null;
    const root = { ...record, state: assign({ heads }, HEAD_STAMP) };
    root.revision = await recordRevision(root);
    return root;
  }

  async project(record, drafts) {
    if (!record || record.evicted) return null;
    if (record.resource === undefined) {
      const current = await this.current(record, drafts);
      return current ? recordProjection(current) : null;
    }
    const root = graphOf(record);
    const data = await this.#graph(root, drafts).readAvailable(
      root.id,
      record.id,
    );
    if (data === undefined) return null;
    const view = recordProjection({ ...record, state: {} });
    return { ...view, data, historyComplete: true };
  }

  async *history(resource) {
    if (resource === undefined) {
      for await (const record of this.#records()) {
        const view = await this.project(record);
        if (view) yield view;
      }
      return;
    }
    const root = await this.#get(resource);
    if (root?.strategy !== 'versioned') return;
    const graph = this.#graph(root);
    for await (const { id } of graph.history(resource)) {
      const view = await this.project(await this.#get(id));
      if (view) yield view;
    }
  }

  async compact(resource, options) {
    const root = await this.#get(resource);
    if (root?.strategy !== 'versioned') return [];
    return this.#graph(root).compact(resource, options);
  }

  async merge(resource, parents, drafts) {
    const root = await this.#get(resource, drafts);
    if (root?.strategy !== 'versioned' || root.deleted) return null;
    return this.#writing(root, drafts).merge(resource, parents);
  }
}

module.exports = { RevisionRecords, isVersionBody };
