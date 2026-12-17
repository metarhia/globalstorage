'use strict';

const {
  codedError,
  createUuid,
  isPlainObject,
  isRecordId,
  isUuid,
  isDigest,
  isNatural,
} = require('./format.js');
const { readJsonState, writeJsonState } = require('./fsi-common.js');
const { isFilesGone } = require('./fsi-common.js');
const { schemaError } = require('./schema.js');
const { RECORD_FORMAT, prepareRecord } = require('./records.js');
const { auditData } = require('./chain.js');
const { Journal } = require('./journal.js');

const STATE_FOLDER = 'state';
const FRONTIER_FILE = 'frontier.json';
// A record time further ahead of this device is refused, so one forged
// stamp cannot move the clock of the store towards its limit
const MAX_AHEAD_MS = 86400000;

const checkTime = (time) => {
  if (time <= Date.now() + MAX_AHEAD_MS) return;
  throw codedError('ECLOCK', 'Record time is ahead of the local clock');
};

const scopeOf = (command, entity, before) =>
  before?.meta.scope ?? command.options.scope ?? entity.scope;

const LOCAL_MODES = ['policy', 'evict'];

// A record is local or follows its collection's policy
const planOf = (command, entity, before, state, isDeleted) => {
  const options = command.options;
  const policy = before?.meta.sync ?? options.sync ?? entity.sync;
  if (policy !== 'local' && policy !== entity.sync) {
    throw schemaError('Invalid synchronization policy for this entity');
  }
  return {
    id: command.id,
    entity,
    scope: scopeOf(command, entity, before),
    state,
    deleted: isDeleted,
    heads: before?.meta.heads ?? [],
    nodes: [],
    // This replica's highest dot counter for a versioned snapshot record,
    // kept before its heads are dropped
    counter: 0,
    sync: policy,
    before,
    signal: options.signal,
    evidence: options.evidence,
    sign: options.sign,
    proof: options.proof,
    origin: options.origin ?? 'local',
    // Policy changes and evictions only rewrite local state
    mode: LOCAL_MODES.includes(command.op) ? command.op : 'write',
  };
};

const auditOperation = (plan, before) => {
  if (plan.mode === 'evict') return 'evict';
  if (plan.deleted) return 'delete';
  return before ? 'update' : 'insert';
};

const auditPayload = (envelope, before, plan) => {
  const { meta } = envelope;
  const payload = auditData({
    id: meta.id,
    entity: meta.entity,
    operation: auditOperation(plan, before),
    previous: before?.meta.revision ?? null,
    revision: meta.revision,
    checksum: plan.mode === 'evict' ? null : meta.checksum,
    schema: meta.schema,
    origin: plan.origin,
    sequence: meta.seq,
  });
  if (plan.evidence) payload.evidence = plan.evidence;
  return payload;
};

// Local changes and imports publish under the same records lock. The
// frontier describes one in-flight write. Only the record file decides
// whether to finish that write or undo its new revision files on recovery.
class Publication {
  #files;
  #records;
  #chain;
  #verifyAudit;
  #report;
  #clock = 0;
  #lists = new Set();
  replica = '';
  block = null;
  sequence = 0;
  eviction = 0;
  interrupted = null;

  constructor(files, records, options, { chain, verifyAudit, report }) {
    this.#files = files;
    this.#records = records;
    this.#chain = chain;
    this.#verifyAudit = verifyAudit;
    this.#report = report;
    this.journal = new Journal(files, options);
  }

  // A record stamped ahead, by this device while its clock ran fast, keeps
  // its order, but the store clock stays within the bound for the others,
  // also when the device clock went back while the store was open
  tick(latest) {
    const limit = Date.now() + MAX_AHEAD_MS;
    const clock = this.#clock <= limit ? this.#clock : Date.now();
    const next = Math.max(clock + 1, Date.now(), latest + 1);
    if (next <= limit) this.#clock = next;
    return next;
  }

  get failure() {
    return this.interrupted?.error;
  }

  // A copy restored from a backup writes under a new replica id: the old
  // one may have issued stamps, version dots and counters after the backup
  async openMeta(isRestored = false) {
    const files = this.#files;
    const meta = await readJsonState(files, STATE_FOLDER, 'meta.json');
    if (meta !== undefined) {
      if (
        !Number.isSafeInteger(meta?.format) ||
        meta.format < 1 ||
        !isUuid(meta.replica)
      ) {
        throw codedError('ECORRUPT', 'Invalid storage metadata');
      }
      if (meta.format !== RECORD_FORMAT) {
        throw codedError('ECORRUPT', 'Unsupported storage metadata');
      }
      if (isRestored) {
        meta.replica = createUuid();
        await writeJsonState(files, STATE_FOLDER, 'meta.json', meta);
      }
      this.replica = meta.replica;
      return;
    }
    // Consumers give reset instructions for an incompatible format. A
    // damaged current root may still contain recoverable records.
    const entries = await files.measure();
    const has = (kind, name) =>
      entries.some((entry) => entry.kind === kind && entry.name === name);
    if (has('folder', 'records') || has('folder', 'journal')) {
      throw codedError('ECORRUPT', 'Missing storage metadata');
    }
    if (has('file', 'meta.json') || has('folder', 'blockchain')) {
      throw codedError('ECORRUPT', 'Unsupported storage metadata');
    }
    const replica = createUuid();
    const value = { format: RECORD_FORMAT, replica, created: Date.now() };
    await writeJsonState(files, STATE_FOLDER, 'meta.json', value);
    this.replica = replica;
  }

  async open() {
    const { edit, kept } = await this.#recover();
    // No other import survives across opens. Keep the list needed if
    // recovery itself gets interrupted, until a new frontier replaces it.
    const files = this.#files;
    const swept = await files.protect(() => this.#records.sweepStaging(kept));
    if (kept !== null) this.#lists.add(kept);
    await files.protect(() => this.journal.load(this.sequence));
    return { edit, swept };
  }

  async reload() {
    this.#records.forget();
    const { record, edit, kept } = await this.#recover();
    await this.#dropLists(kept);
    await this.#files.protect(() => this.journal.reload(this.sequence));
    return { record, edit };
  }

  // Only the frontier record is read: generation comes from the frontier.
  // Reading it may ask the application to resolve a signer, so the repair
  // that follows is a boundary of its own
  async #recover() {
    const files = this.#files;
    const frontier = await readJsonState(files, STATE_FOLDER, FRONTIER_FILE);
    if (frontier === undefined) {
      this.block = null;
      const audited = await this.#chain(false)?.recordRoot();
      if (this.sequence || audited) {
        throw codedError('ECORRUPT', 'Missing publication frontier');
      }
      return { record: null, edit: null, kept: null };
    }
    if (
      !isPlainObject(frontier) ||
      !isRecordId(frontier.id) ||
      !isDigest(frontier.revision) ||
      (frontier.previous !== null && !isDigest(frontier.previous)) ||
      (frontier.block !== null && !isDigest(frontier.block)) ||
      (frontier.auditBase !== null && !isDigest(frontier.auditBase)) ||
      !Number.isSafeInteger(frontier.seq) ||
      frontier.seq < 1 ||
      !isNatural(frontier.eviction) ||
      frontier.eviction >= frontier.seq ||
      !Array.isArray(frontier.nodes) ||
      !frontier.nodes.every(isDigest) ||
      (frontier.staged !== undefined && !isUuid(frontier.staged))
    ) {
      throw codedError('ECORRUPT', 'Invalid publication frontier');
    }
    const envelope = await this.#records.inspect(frontier.id);
    if (envelope && envelope.meta.seq > frontier.seq) {
      throw codedError('ECORRUPT', 'Record is ahead of its frontier');
    }
    const isCommitted =
      frontier.evicted === true
        ? !envelope
        : envelope?.meta.seq === frontier.seq;
    if (
      !isCommitted &&
      (envelope?.meta.revision ?? null) !== frontier.previous
    ) {
      throw codedError('ECORRUPT', 'Previous record contradicts frontier');
    }
    if (
      isCommitted &&
      envelope &&
      (envelope.meta.revision !== frontier.revision ||
        envelope.meta.audit !== frontier.block)
    ) {
      throw codedError('ECORRUPT', 'Record contradicts publication frontier');
    }
    this.sequence = isCommitted ? frontier.seq : frontier.seq - 1;
    const isStaged = !isCommitted && frontier.staged !== undefined;
    const kept = isStaged ? frontier.staged : null;
    this.eviction = frontier.eviction;
    // Advisory: checked when the registry takes it, never failing recovery
    const hasEdit = isCommitted && frontier.edit !== undefined;
    const edit = hasEdit ? { id: frontier.id, edit: frontier.edit } : null;
    if (isCommitted && frontier.evicted) this.eviction = frontier.seq;
    // A damaged clock starts from the device time: a new stamp is above
    // every one in the record it changes, so no other record needs it
    const now = Date.now();
    const isSane =
      isNatural(frontier.clock) && frontier.clock <= now + MAX_AHEAD_MS;
    this.#clock = isSane ? frontier.clock : now;
    const chain = await this.#chain(Boolean(frontier.block));
    const repair = () => this.#repair(frontier, envelope, isCommitted, chain);
    this.block = await this.#files.protect(repair);
    return { record: isCommitted ? envelope : null, edit, kept };
  }

  async #repair(frontier, envelope, isCommitted, chain) {
    if (frontier.block) {
      const verify = (data, block) => {
        if (
          block.record !== true ||
          data?.type !== 'record' ||
          data.id !== frontier.id ||
          data.sequence !== frontier.seq ||
          data.revision !== frontier.revision ||
          data.previous !== frontier.previous ||
          (data.operation === 'evict') !== (frontier.evicted === true)
        ) {
          throw codedError(
            'ECORRUPT',
            'Audit block contradicts publication frontier',
          );
        }
      };
      await chain.recover(frontier.block, isCommitted, { verify });
    }
    const expectedRoot = (isCommitted && frontier.block) || frontier.auditBase;
    const currentRoot = await chain?.recordRoot();
    if ((currentRoot ?? null) !== expectedRoot) {
      throw codedError('ECORRUPT', 'Audit root contradicts the frontier');
    }
    await this.#verifyAudit(frontier.id, envelope);
    // A commit cut before its record write leaves only the nodes it added,
    // which nothing reaches; a node stored before it is never listed. Those
    // it moved from an import's staging are named in the staged list
    if (!isCommitted) {
      const { id } = frontier;
      const staged = frontier.staged;
      const moved = staged
        ? await this.#records.readStagedList(staged, id)
        : [];
      for (const hash of frontier.nodes.concat(moved)) {
        await this.#records.removeNode(id, hash);
      }
    }
    if (isCommitted && frontier.evicted && frontier.strategy === 'versioned') {
      await this.#records.purgeNodes(frontier.id);
    }
    return expectedRoot;
  }

  // Best effort: a list left behind is swept by the next open
  async #dropLists(kept) {
    for (const stage of [...this.#lists]) {
      if (stage === kept) continue;
      try {
        await this.#records.dropStagedList(stage);
        this.#lists.delete(stage);
      } catch (error) {
        if (isFilesGone(error)) return;
        this.#report(error);
      }
    }
  }

  // Seal nodes before the first persistent effect. Recovery removes only
  // newly added nodes. For a single edit, probing the proposed hash avoids
  // enumerating the record's entire history on every write.
  async prepareNodes(plan, fields) {
    const { id, staged } = plan;
    if (!plan.nodes.length && !staged?.hashes.length) return null;
    const nodes = [];
    for (const [hash, node] of plan.nodes) {
      const text = await this.#records.sealNode(id, hash, node, fields);
      nodes.push([hash, text]);
    }
    if (nodes.length === 1 && !staged) {
      const hash = nodes[0][0];
      const exists = await this.#records.hasNode(id, hash);
      return { nodes, added: exists ? [] : [hash], moved: [] };
    }
    const stored = new Set(await this.#records.listNodes(id));
    const fresh = (hash) => !stored.has(hash);
    const added = nodes.map(([hash]) => hash).filter(fresh);
    const moved = staged?.hashes.filter(fresh) ?? [];
    return { nodes, added, moved };
  }

  async #publish({ plan, envelope, nodes: changes }, block) {
    const { id, entity, before, staged } = plan;
    const { seq } = envelope.meta;
    const isEvict = plan.mode === 'evict';
    const { nodes = [], added = [], moved = [] } = changes ?? {};
    const frontier = {
      id,
      seq,
      previous: before?.meta.revision ?? null,
      revision: envelope.meta.revision,
      block,
      auditBase: this.block,
      clock: this.#clock,
      eviction: this.eviction,
      nodes: added,
    };
    if (isEvict) {
      Object.assign(frontier, { evicted: true, strategy: entity.strategy });
    }
    if (plan.edit) frontier.edit = plan.edit;
    if (moved.length > 0) frontier.staged = staged.stage;
    const record = isEvict ? null : prepareRecord(envelope, frontier.block);
    plan.signal?.throwIfAborted();
    const files = this.#files;
    if (moved.length > 0) {
      this.#lists.add(staged.stage);
      await this.#records.writeStagedList(staged.stage, id, moved);
    }
    await writeJsonState(files, STATE_FOLDER, FRONTIER_FILE, frontier);
    this.block = frontier.block ?? frontier.auditBase;
    // Every chunk settled before the record write, and a durable root
    // flushed the record's node folder
    if (moved.length > 0) {
      await this.#records.publishStaged(staged.stage, id, moved);
    }
    for (let i = 0; i < nodes.length; i++) {
      const [hash, text] = nodes[i];
      await this.#records.writeSealedNode(id, hash, text);
    }
    if (plan.counter > 0) {
      await this.#records.saveCounter(id, this.replica, plan.counter);
    }
    if (plan.boundaries) {
      await this.#records.saveBoundaries(id, plan.boundaries);
    }
    if (isEvict) {
      envelope.meta.audit = frontier.block;
      await this.#records.evict(id, plan.signal);
    } else {
      await this.#records.write(record, plan.signal);
    }
  }

  async #append(plan, meta, entry) {
    const { id, entity } = plan;
    const { seq } = meta;
    const isLocal = plan.sync === 'local';
    const { delta, ...details } = entry;
    const journalEntry = {
      seq,
      time: Date.now(),
      id,
      entity: entity.name,
      scope: plan.scope,
      strategy: entity.strategy,
      deleted: plan.deleted,
      local: isLocal,
      ...details,
    };
    if (!isLocal && !entity.encrypt && !meta.proof && delta) {
      journalEntry.delta = delta;
    }
    await this.journal.append(journalEntry);
    if (plan.mode === 'evict' && entity.strategy === 'versioned') {
      await this.#records.purgeNodes(id);
    }
  }

  // The owner holds one boundary from the frontier through the derived
  // indexes. A locked signer can fail before any of the write reached disk.
  async commit(write, index) {
    const { plan, envelope, entry } = write;
    const { meta } = envelope;
    let started = false;
    const publish = (prepared) => {
      started = true;
      return this.#publish(write, prepared?.hash ?? null);
    };
    const interrupt = (cause) => {
      if (cause?.code !== 'ELOCKED' || started) {
        const message = 'Commit interrupted, verify the persisted revision';
        const error = codedError('ERECOVER', message, { cause });
        this.interrupted = { meta, error };
      }
      throw cause;
    };
    let chain;
    try {
      if (meta.audited) chain = await this.#chain(true);
    } catch (error) {
      interrupt(error);
    }
    const step = async () => {
      try {
        if (chain) {
          const payload = auditPayload(envelope, plan.before, plan);
          await chain.publishRecord(payload, publish);
        } else {
          await publish(null);
        }
        await this.#append(plan, meta, entry);
      } catch (error) {
        interrupt(error);
      }
      this.sequence = meta.seq;
      if (plan.mode === 'evict') this.eviction = meta.seq;
      await index();
    };
    await this.#files.protect(step, { signal: plan.signal });
    await this.#dropLists(null);
  }
}

module.exports = { Publication, planOf, scopeOf, checkTime };
