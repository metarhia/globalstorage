'use strict';

const { isPlainObject, hasExactKeys, deepFreeze } = require('metautil');
const { isIntegerInRange } = require('metautil');

const { codedError, copyJson, digest, isJson } = require('./format.js');
const { isRecordId, isSortedDigests, jsonStem } = require('./format.js');
const { isDigest, isNatural, sameJson, runAll } = require('./format.js');
const { readJsonOrNull, writeJsonState } = require('./fsi-common.js');
const { recordSlot, isConflicted } = require('./records.js');
const { historyChanged, isRevisionState } = require('./revisions.js');
const { mergeRevisionValue } = require('./revisions.js');
const { schemaError } = require('./schema.js');

const CONFLICT_DOMAIN = 'gs:conflict:1';
const CONFLICTS_FOLDER = 'conflicts';
const CONFLICT_FORMAT = 1;
const CONFLICT_PAGE = 100;
const CONFLICT_MAX_PAGE = 1024;
const CONFLICT_ORIGINS = ['local', 'remote', 'unknown'];
const CONFLICT_ANNOTATION_KEYS = [
  'format',
  'id',
  'heads',
  'origins',
  'stale',
  'kept',
  'since',
];
const REFUSED_FOLDER = 'refused';
// Entries of a page looked up at once
const REFUSED_LOOKUPS = 16;
const REFUSED_TEXT = 1024;
const REFUSED_KEYS = [
  'id',
  'entity',
  'scope',
  'revision',
  'code',
  'message',
  'peer',
  'source',
  'direction',
  'time',
  'dismissed',
];
const REFUSED_DIRECTIONS = ['pull', 'push'];
const UNATTENDED_POLICIES = ['automatic', 'keep-both'];
const INTERACTIVE_POLICIES = ['manual', 'prefer-local', 'prefer-remote'];
// The side a three-way merge takes at a conflicting path
const MERGE_BASE = 0;
const MERGE_LEFT = 1;
const MERGE_RIGHT = 2;
const PREFERRED_ORIGIN = {
  'prefer-local': 'local',
  'prefer-remote': 'remote',
  'prefer-authority': 'local',
};

const conflictChanged = () => codedError('ECONFLICT', 'Conflict changed');

const unresolvedConflict = () =>
  codedError('ECONFLICT', 'Conflict cannot be merged automatically');

const strategyNotApplicable = () =>
  codedError('EINVALID', 'Conflict strategy does not apply');

const ambiguousPreference = () =>
  codedError('EINVALID', 'Preferred version is ambiguous');

// Binds the record to the conflicting versions (D11.9)
const conflictKey = (record, heads) => {
  const { id, entity, scope } = record;
  const sorted = heads.toSorted();
  return digest(CONFLICT_DOMAIN, [id, entity, scope, sorted]);
};

const isOrigins = (origins, heads) => {
  if (!isPlainObject(origins)) return false;
  const keys = Object.keys(origins);
  if (keys.length !== heads.length) return false;
  for (let i = 0; i < heads.length; i++) {
    const origin = origins[heads[i]];
    if (!CONFLICT_ORIGINS.includes(origin)) return false;
  }
  return true;
};

const isAnnotation = (annotation) => {
  if (!hasExactKeys(annotation, CONFLICT_ANNOTATION_KEYS)) return false;
  const { heads, since } = annotation;
  const isHeads = isSortedDigests(heads) && heads.length > 1;
  return (
    annotation.format === CONFLICT_FORMAT &&
    isRecordId(annotation.id) &&
    isHeads &&
    isOrigins(annotation.origins, heads) &&
    typeof annotation.stale === 'boolean' &&
    typeof annotation.kept === 'boolean' &&
    isNatural(since)
  );
};

const sameConflictHeads = (a, b) =>
  a.length === b.length && a.every((head, i) => head === b[i]);

const hasCommonHead = (a, b) => a.some((head) => b.includes(head));

// Paths are reported within the record value; the whole record is `[]`
const valuePath = (path) => (path[0] === 'value' ? path.slice(1) : []);

const mergeConflictStates = (base, left, right, side) => {
  const found = [];
  const pick = (...sides) => sides[side];
  const state = mergeRevisionValue(base, left, right, [], found, pick);
  const paths = found.map(valuePath);
  return { state, paths, isValid: isRevisionState(state) };
};

const stateView = (revision, state) => ({
  revision,
  value: state.present ? copyJson(state.value) : null,
  deleted: !state.present,
});

const annotationFor = (annotation, heads) => {
  const isCurrent = annotation && sameConflictHeads(annotation.heads, heads);
  return isCurrent ? annotation : null;
};

const loadHeadStates = async (heads, graph) => {
  const states = new Map();
  for (let i = 0; i < heads.length; i++) {
    const state = await graph.state(heads[i]);
    if (!state) throw historyChanged();
    states.set(heads[i], state);
  }
  return states;
};

// A strict merge base of two heads, else the reason there is none
const findConflictBase = async (heads, graph) => {
  if (heads.length !== 2) {
    return { base: null, state: null, reason: 'ambiguous' };
  }
  const found = await graph.base(heads[0], heads[1]);
  if (!found.base) return { base: null, state: null, reason: found.reason };
  const state = await graph.state(found.base);
  if (!state) return { base: null, state: null, reason: 'missing' };
  return { base: found.base, state, reason: '' };
};

// Everything known about a versioned conflict. `record` is
// `{ id, entity, scope, heads }`; `graph` reads the versions:
// `state(hash)` → `{ present, value }` or null when not stored, and
// `base(left, right)` → `{ base, reason }`, the strict merge base of the
// record's sync policy (the unique LCA under `history`, the witnessed base
// under `snapshot`)
const analyzeConflict = async (record, annotation, graph) => {
  const heads = record.heads.toSorted();
  if (heads.length < 2) return null;
  const key = await conflictKey(record, heads);
  const states = await loadHeadStates(heads, graph);
  const found = await findConflictBase(heads, graph);
  let paths = [[]];
  let merged = null;
  let reason = found.reason;
  if (found.base) {
    const left = states.get(heads[0]);
    const right = states.get(heads[1]);
    const result = mergeConflictStates(found.state, left, right, MERGE_BASE);
    paths = result.isValid ? result.paths : [[]];
    const isPresent = result.isValid && result.state.present;
    merged = isPresent ? result.state : null;
    reason = paths.length > 0 ? 'conflict' : '';
  }
  return {
    record: { id: record.id, entity: record.entity, scope: record.scope },
    key,
    heads,
    states,
    base: found.base,
    baseState: found.state,
    reason,
    paths,
    merged,
    annotation: annotationFor(annotation, heads),
  };
};

const originOf = (analysis, head) =>
  analysis.annotation?.origins[head] ?? 'unknown';

const conflictDescriptor = (analysis) => {
  const { record, key, reason, annotation, base, baseState } = analysis;
  const heads = analysis.heads.map((revision) => {
    const view = stateView(revision, analysis.states.get(revision));
    return { ...view, origin: originOf(analysis, revision) };
  });
  return {
    id: record.id,
    entity: record.entity,
    scope: record.scope,
    key,
    reason,
    stale: annotation?.stale ?? false,
    kept: annotation?.kept ?? false,
    since: annotation?.since ?? null,
    heads,
    base: base ? stateView(base, baseState) : null,
    merged: analysis.merged ? copyJson(analysis.merged.value) : null,
    paths: analysis.paths.map((path) => path.slice()),
  };
};

// The input of a resolver: no time, no replica, no origin, so a
// deterministic resolver gives the same result on every replica
const resolverInput = (analysis) => {
  const { record, base, baseState } = analysis;
  const heads = analysis.heads.map((revision) =>
    stateView(revision, analysis.states.get(revision)),
  );
  return deepFreeze({
    id: record.id,
    entity: record.entity,
    scope: record.scope,
    base: base ? stateView(base, baseState) : null,
    heads,
    paths: analysis.paths.map((path) => path.slice()),
  });
};

const automaticState = (analysis) => {
  const hasMerge = analysis.base !== null && analysis.paths.length === 0;
  if (!hasMerge) return null;
  if (analysis.merged) return analysis.merged;
  return { present: false };
};

// Identical competing states converge under every policy (N4)
const identicalState = (analysis) => {
  const first = analysis.states.get(analysis.heads[0]);
  for (let i = 1; i < analysis.heads.length; i++) {
    const state = analysis.states.get(analysis.heads[i]);
    if (!sameJson(first, state)) return null;
  }
  return first;
};

const resolutionState = (output) => {
  if (output === null || output === undefined) return null;
  if (hasExactKeys(output, ['deleted']) && output.deleted === true) {
    return { present: false };
  }
  const hasValue =
    hasExactKeys(output, ['value']) && output.value !== undefined;
  if (!hasValue || !isJson(output.value)) {
    throw new TypeError('Invalid conflict resolution');
  }
  return { present: true, value: copyJson(output.value) };
};

const preferredHead = (analysis, origin, prefer) => {
  if (prefer !== undefined) {
    if (!analysis.heads.includes(prefer)) throw strategyNotApplicable();
    return prefer;
  }
  const isPreferred = (head) => originOf(analysis, head) === origin;
  const matching = analysis.heads.filter(isPreferred);
  if (matching.length !== 1) throw ambiguousPreference();
  return matching[0];
};

// Compatible changes first, then the preferred head at each conflicting
// path; without a base, or where the merge cannot hold a state (an edit
// against a deletion), the preferred head as a whole
const preferredState = (analysis, head) => {
  const whole = analysis.states.get(head);
  if (analysis.base === null) return whole;
  const left = analysis.states.get(analysis.heads[0]);
  const right = analysis.states.get(analysis.heads[1]);
  const side = head === analysis.heads[0] ? MERGE_LEFT : MERGE_RIGHT;
  const merged = mergeConflictStates(analysis.baseState, left, right, side);
  return merged.isValid ? merged.state : whole;
};

// `identical`: the heads hold the same state, which converges without
// authorship (a version without a dot under `snapshot`)
const decided = (analysis, state, identical = false) => ({
  kept: false,
  state,
  parents: analysis.heads.slice(),
  identical,
});

const resolveAutomatic = async (analysis) => {
  if (analysis.heads.length !== 2) throw strategyNotApplicable();
  const state = automaticState(analysis);
  if (!state) throw unresolvedConflict();
  return decided(analysis, state);
};

const resolveManual = async (analysis, options) => {
  const { value } = options;
  if (value === undefined || !isJson(value)) {
    throw new TypeError('Manual resolution requires a value');
  }
  return decided(analysis, { present: true, value: copyJson(value) });
};

const resolvePreferred = async (analysis, options) => {
  const origin = PREFERRED_ORIGIN[options.strategy];
  const head = preferredHead(analysis, origin, options.prefer);
  return decided(analysis, preferredState(analysis, head));
};

// Only the authority's own path is built: on the authority replica its
// local heads are the authority's versions; anywhere else it does not apply
const resolveAuthority = async (analysis, options, context) => {
  if (context.authority !== 'self') throw strategyNotApplicable();
  return resolvePreferred(analysis, options);
};

const resolveKeepBoth = async (analysis) => ({
  kept: true,
  state: null,
  parents: analysis.heads.slice(),
  identical: false,
});

const resolveCustom = async (analysis, options, context) => {
  if (analysis.heads.length !== 2) throw strategyNotApplicable();
  const merged = automaticState(analysis);
  if (merged) return decided(analysis, merged);
  const input = resolverInput(analysis);
  const state = await context.resolvers.run(options.resolver, input);
  return state ? decided(analysis, state) : null;
};

const RESOLUTIONS = {
  automatic: resolveAutomatic,
  manual: resolveManual,
  'prefer-local': resolvePreferred,
  'prefer-remote': resolvePreferred,
  'prefer-authority': resolveAuthority,
  'keep-both': resolveKeepBoth,
  custom: resolveCustom,
};

// A user's decision on an analyzed conflict. Resolves with null when a
// resolver keeps the heads, `{ kept: true }` for keep-both, or the state to
// write with `parents` equal to the heads. `context.authority` is 'none',
// 'self' (this replica signs as the collection authority) or 'other'.
// A resolver is application code: call this outside the records lock and
// check the key again under it before writing
const decideResolution = async (analysis, options, context) => {
  const { key, strategy } = options;
  if (!analysis || key !== analysis.key) throw conflictChanged();
  if (!Object.keys(RESOLUTIONS).includes(strategy)) {
    throw new TypeError('Unknown conflict strategy');
  }
  return RESOLUTIONS[strategy](analysis, options, context);
};

// Unattended reconciliation of two competing heads under an entity policy:
// `automatic`, `keep-both` or `{ custom }`, without running a resolver.
// Resolves with `{ decision }`, the state to write with `parents` equal to
// the heads, with `{ input }` when a custom resolver should decide over a
// strict base, or null to keep both heads. Takes no lock, and a resolver
// runs where the caller holds none
const reconcilePlan = async (policy, record, graph) => {
  if (record.heads.length !== 2 || policy === 'prefer-authority') return null;
  const analysis = await analyzeConflict(record, null, graph);
  const identical = identicalState(analysis);
  if (identical) return { decision: decided(analysis, identical, true) };
  if (policy === 'keep-both') return null;
  const merged = automaticState(analysis);
  if (merged) return { decision: decided(analysis, merged) };
  if (policy === 'automatic' || analysis.base === null) return null;
  const parents = analysis.heads.slice();
  return { input: resolverInput(analysis), parents, resolver: policy.custom };
};

// A refused automatic merge, reported as `error`: it names the record that
// keeps both heads and carries the refusal as its cause and code
const mergeRefusal = (record, cause) => {
  const message = `Automatic merge of record ${record.id} refused`;
  const error = codedError(cause?.code, message, { cause });
  error.id = record.id;
  error.entity = record.entity;
  return error;
};

// Runs a planned custom resolver: a throw or null keeps both heads, and a
// throw is reported (fail closed)
const runResolver = async (plan, resolvers, onError) => {
  try {
    const state = await resolvers.run(plan.resolver, plan.input);
    if (!state) return null;
    return { kept: false, state, parents: plan.parents, identical: false };
  } catch (error) {
    onError?.(error);
    return null;
  }
};

// `custom` runs only over a strict base: resolvers that disagree leave two
// resolutions with two common ancestors, an ambiguous base, so the next
// pair stays a conflict and nothing loops
const reconcile = async (policy, record, graph, options = {}) => {
  const plan = await reconcilePlan(policy, record, graph);
  if (!plan) return null;
  if (plan.decision) return plan.decision;
  return runResolver(plan, options.resolvers, options.onError);
};

const checkResolver = (resolver) => {
  if (typeof resolver !== 'function') {
    throw new TypeError('Invalid conflict resolvers');
  }
};

// The entity option `conflicts`, checked against the registered resolvers
const conflictPolicyOf = (entity, resolvers) => {
  const { strategy, authority } = entity;
  const conflicts = entity.conflicts ?? undefined;
  if (strategy !== 'versioned') {
    if (conflicts === undefined) return null;
    throw schemaError('Conflict policy requires versioned records');
  }
  if (authority) {
    const isAuthority =
      conflicts === undefined || conflicts === 'prefer-authority';
    if (isAuthority) return 'prefer-authority';
    throw schemaError('Authority collections resolve by their authority');
  }
  if (conflicts === undefined) return 'automatic';
  if (UNATTENDED_POLICIES.includes(conflicts)) return conflicts;
  if (INTERACTIVE_POLICIES.includes(conflicts)) {
    throw schemaError('Conflict policy needs a user');
  }
  const isCustom =
    hasExactKeys(conflicts, ['custom']) && typeof conflicts.custom === 'string';
  if (!isCustom) throw schemaError('Invalid conflict policy');
  if (!resolvers.has(conflicts.custom)) {
    throw schemaError('Unknown conflict resolver');
  }
  return { custom: conflicts.custom };
};

const checkPageCursor = (cursor) => {
  if (cursor === undefined || cursor === null) return '';
  if (isDigest(cursor)) return cursor;
  throw new TypeError('Invalid page cursor');
};

const checkPageLimit = (limit = CONFLICT_PAGE) => {
  const isLimit = isIntegerInRange(limit, 1, CONFLICT_MAX_PAGE);
  if (!isLimit) throw new RangeError('Invalid page limit');
  return limit;
};

// Files `<slot>.json` of a folder in slot order after `after`; `load`
// gives an item or null for one that is gone or damaged
const readSlots = async (files, folder, after, size, load) => {
  const names = await files.list(folder);
  const slots = [];
  for (let i = 0; i < names.length; i++) {
    const slot = jsonStem(names[i]);
    if (isDigest(slot) && slot > after) slots.push(slot);
  }
  const chosen = slots.sort().slice(0, size);
  const items = [];
  for (let i = 0; i < chosen.length; i++) {
    const item = await load(`${chosen[i]}.json`);
    if (item) items.push(item);
  }
  return { items, cursor: slots.length > size ? chosen.at(-1) : null };
};

const slotPage = async (files, folder, query, load) => {
  const after = checkPageCursor(query.cursor);
  const size = checkPageLimit(query.limit);
  return readSlots(files, folder, after, size, load);
};

const matchesConflictQuery = (meta, query) =>
  (query.entity === undefined || query.entity === meta.entity) &&
  (query.scope === undefined || query.scope === meta.scope);

const isText = (value) => typeof value === 'string';

const refusedText = (value) => value.slice(0, REFUSED_TEXT);

const isRefusedEntry = (entry) =>
  hasExactKeys(entry, REFUSED_KEYS) &&
  isRecordId(entry.id) &&
  isText(entry.entity) &&
  isText(entry.scope) &&
  (entry.revision === null || isDigest(entry.revision)) &&
  isText(entry.code) &&
  isText(entry.message) &&
  isText(entry.peer) &&
  isText(entry.source) &&
  REFUSED_DIRECTIONS.includes(entry.direction) &&
  isNatural(entry.time) &&
  typeof entry.dismissed === 'boolean';

const isListed = (entry) => !entry.dismissed;

const publicEntry = (entry) => {
  const item = { ...entry };
  delete item.dismissed;
  return item;
};

// What a damaged file says: some session has refused the record, and nobody
// waits for it. It names no session, so it counts for each of them
const unknownRefusal = (id, direction) => ({
  id,
  entity: '',
  scope: '',
  revision: null,
  code: 'ECORRUPT',
  message: '',
  peer: '',
  source: '',
  direction,
  time: 0,
  dismissed: true,
});

const isRefusedBy = (source) => (entry) =>
  entry.source === source || entry.source === '';

// One file per record and direction: a pull and a push can refuse the same
// record for different reasons
const refusedName = async (id, direction) => {
  const name = await digest('gs:refused:1', [direction, id]);
  return `${name}.json`;
};

// Local application code registered at open: never code from a message
class ConflictResolvers {
  #resolvers = new Map();

  constructor(resolvers = {}) {
    if (!isPlainObject(resolvers)) {
      throw new TypeError('Invalid conflict resolvers');
    }
    const names = Object.keys(resolvers);
    for (let i = 0; i < names.length; i++) {
      const name = names[i];
      checkResolver(resolvers[name]);
      this.#resolvers.set(name, resolvers[name]);
    }
  }

  has(name) {
    return this.#resolvers.has(name);
  }

  async run(name, input) {
    const resolver = this.#resolvers.get(name);
    if (!resolver) throw new TypeError('Unknown conflict resolver');
    return resolutionState(await resolver(input));
  }
}

// `conflicts/<slot>.json`: origins and flags of a record's competing heads.
// Written under the records lock before the commit that leaves more than
// one head; readers match it against the current heads, so a crash can
// leave a stale annotation but never lose one. Takes no lock itself.
// A damaged file reads as none and goes to `onError`: the next write that
// leaves competing heads writes it again from them, and a page skips it
class ConflictAnnotations {
  #files = null;
  #now = null;
  #onError = null;

  constructor(files, options = {}) {
    this.#files = files;
    this.#now = options.now ?? Date.now;
    this.#onError = options.onError ?? null;
  }

  async #load(name) {
    const files = this.#files;
    const annotation = await readJsonOrNull(files, CONFLICTS_FOLDER, name);
    if (annotation === undefined || isAnnotation(annotation)) {
      return annotation ?? null;
    }
    const message = `Conflict annotation is malformed: ${name}`;
    this.#onError?.(codedError('ECORRUPT', message));
    return null;
  }

  async read(id) {
    const name = `${recordSlot(id)}.json`;
    const annotation = await this.#load(name);
    return annotation?.id === id ? annotation : null;
  }

  async #write(annotation) {
    const name = `${recordSlot(annotation.id)}.json`;
    await writeJsonState(this.#files, CONFLICTS_FOLDER, name, annotation);
    return annotation;
  }

  // Annotates these heads. `origins` names 'local' or 'remote' heads; a
  // conflict that goes on (a head in common) keeps its origins, `since`
  // and `stale`, and `kept` while the heads are the same. A head it already
  // has keeps the origin of its arrival: what came by one import is not
  // this replica's own at the next
  async mark(id, heads, options = {}) {
    const sorted = heads.toSorted();
    const isHeads = isSortedDigests(sorted) && sorted.length > 1;
    if (!isHeads) throw new TypeError('Invalid conflict heads');
    const given = options.origins ?? {};
    const previous = await this.read(id);
    const isOngoing =
      previous !== null && hasCommonHead(previous.heads, sorted);
    const origins = {};
    for (let i = 0; i < sorted.length; i++) {
      const head = sorted[i];
      const earlier = isOngoing ? previous.origins[head] : undefined;
      const origin = given[head] ?? 'unknown';
      if (!CONFLICT_ORIGINS.includes(origin)) {
        throw new TypeError('Invalid conflict origin');
      }
      origins[head] = earlier ?? origin;
    }
    const isSame = isOngoing && sameConflictHeads(previous.heads, sorted);
    return this.#write({
      format: CONFLICT_FORMAT,
      id,
      heads: sorted,
      origins,
      stale: options.stale === true || (isOngoing && previous.stale),
      kept: isSame && previous.kept,
      since: isOngoing ? previous.since : this.#now(),
    });
  }

  async keep(id, heads) {
    const stored = await this.read(id);
    const current = annotationFor(stored, heads.toSorted());
    if (current) return this.#write({ ...current, kept: true });
    const marked = await this.mark(id, heads);
    return this.#write({ ...marked, kept: true });
  }

  clear(id) {
    return this.#files.remove(CONFLICTS_FOLDER, `${recordSlot(id)}.json`);
  }

  // Conflicted records with their flags, `readMeta(id)` giving current
  // metadata or null. A page is bounded by `limit` annotations read
  async list(readMeta, query = {}) {
    const load = (name) => this.#load(name);
    const page = await slotPage(this.#files, CONFLICTS_FOLDER, query, load);
    const { items, cursor } = page;
    const found = [];
    for (let i = 0; i < items.length; i++) {
      const meta = await readMeta(items[i].id);
      if (!meta || !isConflicted(meta)) continue;
      if (!matchesConflictQuery(meta, query)) continue;
      const annotation = annotationFor(items[i], meta.heads);
      found.push({
        id: meta.id,
        entity: meta.entity,
        scope: meta.scope,
        key: await conflictKey(meta, meta.heads),
        heads: meta.heads.slice(),
        stale: annotation?.stale ?? false,
        kept: annotation?.kept ?? false,
        since: annotation?.since ?? null,
      });
    }
    return { items: found, cursor };
  }
}

// `refused/<digest>.json`: the last refusal of a record in one direction by
// each session, without its content. The exchange goes on, so its cursor means
// "applied or listed here". An entry goes when the record passes in the same
// session later, which says nothing of the others; when a retry finds that the
// uplink no longer offers it or that this replica no longer has it to push; or
// on a dismissal. The other side chose the texts of a record that was refused,
// so each is kept up to REFUSED_TEXT characters
class RefusedRecords {
  #files = null;

  constructor(files) {
    this.#files = files;
  }

  // The entries of a file, null for a damaged one
  async #load(name) {
    const stored = await readJsonOrNull(this.#files, REFUSED_FOLDER, name);
    if (stored === undefined) return [];
    const isKept = Array.isArray(stored) && stored.length > 0;
    return isKept && stored.every(isRefusedEntry) ? stored : null;
  }

  async #entries(id, direction) {
    const entries = await this.#load(await refusedName(id, direction));
    return entries ?? [unknownRefusal(id, direction)];
  }

  // Sessions change the entries of one file in turn. `change` gets them and
  // gives the new ones, or the same list to leave the file
  async #change(id, direction, change) {
    const files = this.#files;
    const name = await refusedName(id, direction);
    const update = async () => {
      const stored = await this.#entries(id, direction);
      const entries = change(stored);
      if (entries === stored) return;
      const write = () =>
        entries.length > 0
          ? writeJsonState(files, REFUSED_FOLDER, name, entries)
          : files.remove(REFUSED_FOLDER, name);
      await files.protect(write);
    };
    await files.lock(`${REFUSED_FOLDER}/${name}`, 'exclusive', update);
  }

  // `record` is the refused message, `origin` names the session. Gives the
  // entry, or null for a state whose same refusal was dismissed: it stays so
  async save(record, error, origin) {
    const { id, entity, scope, revision } = record ?? {};
    const isNamed = isRecordId(id) && isText(entity) && isText(scope);
    if (!isNamed) throw error;
    const { peer, source, direction } = origin;
    const entry = {
      id,
      entity: refusedText(entity),
      scope: refusedText(scope),
      revision: isDigest(revision) ? revision : null,
      code: error.code,
      message: isText(error.message) ? refusedText(error.message) : '',
      peer,
      source,
      direction,
      time: Date.now(),
      dismissed: false,
    };
    const { code } = entry;
    const isSame = (item) =>
      item.revision !== null &&
      item.revision === revision &&
      item.code === code;
    await this.#change(id, direction, (entries) => {
      const last = entries.find((item) => item.source === source);
      entry.dismissed = Boolean(last?.dismissed) && isSame(last);
      return [...entries.filter((item) => item !== last), entry];
    });
    return isListed(entry) ? publicEntry(entry) : null;
  }

  // The record has gone from this replica: nobody waits for it
  forget(id, direction) {
    const change = (entries) => (entries.length > 0 ? [] : entries);
    return this.#change(id, direction, change);
  }

  // The record passed in the session `source`
  remove(id, direction, source) {
    const isOwn = isRefusedBy(source);
    const change = (entries) =>
      entries.some(isOwn) ? entries.filter((entry) => !isOwn(entry)) : entries;
    return this.#change(id, direction, change);
  }

  async find(id, direction, source) {
    const entries = await this.#entries(id, direction);
    const isOwn = (entry) => isListed(entry) && entry.source === source;
    return entries.find(isOwn) ?? null;
  }

  async isDismissed(id, direction, source) {
    const entries = await this.#entries(id, direction);
    const isOwn = (entry) => !isListed(entry) && entry.source === source;
    return entries.some(isOwn);
  }

  // A dismissed push refusal leaves the list and stays in its file: the
  // other side still lacks this state, until the record passes later
  dismiss(id, direction) {
    if (direction === 'pull') return this.forget(id, direction);
    const dismissed = (entry) => ({ ...entry, dismissed: true });
    const change = (entries) =>
      entries.length > 0 ? entries.map(dismissed) : entries;
    return this.#change(id, direction, change);
  }

  // Whether the record may still pass in a session that refused it: the push
  // refusal was not dismissed and is not older than `since`. A session with
  // another policy or peer may never come back to take its own away
  async isAwaited(id, since) {
    const entries = await this.#entries(id, 'push');
    return entries.some((entry) => isListed(entry) && entry.time >= since);
  }

  // The ids of `ids` that have an entry of the session, each looked up by its
  // name: a page costs the same however many entries are kept
  async listed(ids, direction, source) {
    const tasks = ids.map((id) => () => this.has(id, direction, source));
    const isKept = await runAll(tasks, REFUSED_LOOKUPS);
    return new Set(ids.filter((id, i) => isKept[i]));
  }

  async has(id, direction, source) {
    const entries = await this.#entries(id, direction);
    return entries.some(isRefusedBy(source));
  }

  // A step of a session's retry, from one listing: up to `count` files in name
  // order after the name `after`, the ids of the records among them that the
  // session has listed, and the name the next step goes on from, null at the
  // end. `after` comes from the state of the session, and a damaged one is a
  // text like any other, no error
  async step({ source, direction, after, count }) {
    const load = async (name) => {
      const entries = await this.#load(name);
      const isOwn = (entry) =>
        isListed(entry) &&
        entry.source === source &&
        entry.direction === direction;
      return entries?.find(isOwn)?.id ?? null;
    };
    const files = this.#files;
    const page = await readSlots(files, REFUSED_FOLDER, after, count, load);
    return { ids: page.items, cursor: page.cursor };
  }

  // Entries in name order, filtered by `entity`, `scope`, `source` and
  // `direction`; a page is bounded by `limit` records read
  async list(query = {}) {
    const load = async (name) => {
      const entries = await this.#load(name);
      return entries ?? [];
    };
    const page = await slotPage(this.#files, REFUSED_FOLDER, query, load);
    const { source, direction } = query;
    const matches = (entry) =>
      isListed(entry) &&
      matchesConflictQuery(entry, query) &&
      (source === undefined || source === entry.source) &&
      (direction === undefined || direction === entry.direction);
    const items = page.items.flat().filter(matches).map(publicEntry);
    return { items, cursor: page.cursor };
  }
}

module.exports = {
  conflictChanged,
  conflictKey,
  analyzeConflict,
  conflictDescriptor,
  decideResolution,
  reconcilePlan,
  mergeRefusal,
  runResolver,
  reconcile,
  conflictPolicyOf,
  ConflictResolvers,
  ConflictAnnotations,
  RefusedRecords,
};
