'use strict';

const { codedError, copyJson, digest } = require('./format.js');
const { hasExactKeys, isPlainObject, isJson } = require('./format.js');
const { isRecordId, isSortedDigests, jsonStem } = require('./format.js');
const { sameJson } = require('./format.js');
const { readJsonState, writeJsonState } = require('./fsi-common.js');
const { recordSlot } = require('./records.js');
const { schemaError } = require('./schema.js');

const CONFLICT_DOMAIN = 'gs:conflict:1';
const CONFLICTS_FOLDER = 'conflicts';
const CONFLICT_FORMAT = 1;
const CONFLICT_PAGE = 100;
const CONFLICT_MAX_PAGE = 1024;
const CONFLICT_SLOT = /^[0-9a-f]{64}$/;
const CONFLICT_ABSENT = Symbol('absent');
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
const CONFLICT_STRATEGIES = [
  'automatic',
  'manual',
  'prefer-local',
  'prefer-remote',
  'prefer-authority',
  'keep-both',
  'custom',
];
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

const historyChanged = () =>
  codedError('ECONFLICT', 'Revision history changed');

// Binds the record to the conflicting versions (D11.9)
const conflictKey = (record, heads) => {
  const { id, entity, scope } = record;
  const sorted = heads.toSorted();
  return digest(CONFLICT_DOMAIN, [id, entity, scope, sorted]);
};

const isConflictState = (state) => {
  if (!isPlainObject(state) || typeof state.present !== 'boolean') {
    return false;
  }
  const size = Object.keys(state).length;
  if (!state.present) return size === 1;
  const hasValue = Object.hasOwn(state, 'value') && state.value !== undefined;
  return size === 2 && hasValue;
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
    Number.isSafeInteger(since) &&
    since >= 0
  );
};

const sameConflictHeads = (a, b) =>
  a.length === b.length && a.every((head, i) => head === b[i]);

const hasCommonHead = (a, b) => a.some((head) => b.includes(head));

const conflictProperty = (object, key) => {
  const isPresent = Object.hasOwn(object, key) && object[key] !== undefined;
  return isPresent ? object[key] : CONFLICT_ABSENT;
};

const sameConflictValue = (a, b) => sameJson(a, b, CONFLICT_ABSENT);

const conflictKeys = (objects) => {
  const keys = new Set();
  for (let i = 0; i < objects.length; i++) {
    const names = Object.keys(objects[i]);
    for (let j = 0; j < names.length; j++) keys.add(names[j]);
  }
  return Array.from(keys).sort();
};

// The three-way merge of `revisions.js`: a side equal to the base yields to
// the other, objects merge per field, anything else changed on both sides is
// a conflicting path, where the merge takes the given side
const mergeConflictValue = (sides, place, paths, side) => {
  const base = sides[MERGE_BASE];
  const left = sides[MERGE_LEFT];
  const right = sides[MERGE_RIGHT];
  if (sameConflictValue(left, right)) return left;
  if (sameConflictValue(left, base)) return right;
  if (sameConflictValue(right, base)) return left;
  const isBaseMergeable = base === CONFLICT_ABSENT || isPlainObject(base);
  const isMergeable = isPlainObject(left) && isPlainObject(right);
  if (!isBaseMergeable || !isMergeable) {
    paths.push(place);
    return sides[side];
  }
  const common = base === CONFLICT_ABSENT ? {} : base;
  const keys = conflictKeys([common, left, right]);
  const result = {};
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    const before = conflictProperty(common, key);
    const ours = conflictProperty(left, key);
    const theirs = conflictProperty(right, key);
    const below = [before, ours, theirs];
    const value = mergeConflictValue(below, place.concat(key), paths, side);
    if (value !== CONFLICT_ABSENT) result[key] = value;
  }
  return result;
};

// Paths are reported within the record value; the whole record is `[]`
const valuePath = (path) => (path[0] === 'value' ? path.slice(1) : []);

const mergeConflictStates = (base, left, right, side) => {
  const found = [];
  const sides = [base, left, right];
  const state = mergeConflictValue(sides, [], found, side);
  const paths = found.map(valuePath);
  return { state, paths, isValid: isConflictState(state) };
};

const stateView = (revision, state) => ({
  revision,
  value: state.present ? copyJson(state.value) : null,
  deleted: !state.present,
});

const freezeConflictInput = (value) => {
  if (value === null || typeof value !== 'object') return value;
  const values = Object.values(value);
  for (let i = 0; i < values.length; i++) freezeConflictInput(values[i]);
  return Object.freeze(value);
};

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
  return freezeConflictInput({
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
  return resolvePreferred(analysis, options, context);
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
  if (!CONFLICT_STRATEGIES.includes(strategy)) {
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

// Runs a planned custom resolver: a throw or null keeps both heads, and a
// throw is reported (fail closed)
// A refused automatic merge, reported as `error`: it names the record that
// keeps both heads and carries the refusal as its cause and code
const mergeRefusal = (record, cause) => {
  const message = `Automatic merge of record ${record.id} refused`;
  const error = codedError(cause?.code, message, { cause });
  error.id = record.id;
  error.entity = record.entity;
  return error;
};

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

const checkConflictCursor = (cursor) => {
  if (cursor === undefined || cursor === null) return '';
  if (typeof cursor === 'string' && CONFLICT_SLOT.test(cursor)) return cursor;
  throw new TypeError('Invalid conflict cursor');
};

const checkConflictLimit = (limit = CONFLICT_PAGE) => {
  const isLimit =
    Number.isSafeInteger(limit) && limit > 0 && limit <= CONFLICT_MAX_PAGE;
  if (!isLimit) throw new RangeError('Invalid conflict limit');
  return limit;
};

const matchesConflictQuery = (meta, query) =>
  (query.entity === undefined || query.entity === meta.entity) &&
  (query.scope === undefined || query.scope === meta.scope);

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
    let annotation;
    try {
      annotation = await readJsonState(this.#files, CONFLICTS_FOLDER, name);
    } catch (error) {
      if (error?.code !== 'ECORRUPT') throw error;
      annotation = null;
    }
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
  // and `stale`, and `kept` while the heads are the same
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
      const origin = given[head] ?? earlier ?? 'unknown';
      if (!CONFLICT_ORIGINS.includes(origin)) {
        throw new TypeError('Invalid conflict origin');
      }
      origins[head] = origin;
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

  // A page of annotations in slot order after `cursor`
  async page(cursor, limit) {
    const after = checkConflictCursor(cursor);
    const size = checkConflictLimit(limit);
    const names = await this.#files.list(CONFLICTS_FOLDER);
    const slots = [];
    for (let i = 0; i < names.length; i++) {
      const slot = jsonStem(names[i]);
      if (CONFLICT_SLOT.test(slot) && slot > after) slots.push(slot);
    }
    const chosen = slots.sort().slice(0, size);
    const items = [];
    for (let i = 0; i < chosen.length; i++) {
      const annotation = await this.#load(`${chosen[i]}.json`);
      if (annotation) items.push(annotation);
    }
    const isFull = chosen.length === size && slots.length > size;
    return { items, cursor: isFull ? chosen[size - 1] : null };
  }

  // Conflicted records with their flags, `readMeta(id)` giving current
  // metadata or null. A page is bounded by `limit` annotations read
  async list(readMeta, query = {}) {
    const { items, cursor } = await this.page(query.cursor, query.limit);
    const found = [];
    for (let i = 0; i < items.length; i++) {
      const meta = await readMeta(items[i].id);
      const isConflict =
        meta?.strategy === 'versioned' && meta.heads.length > 1;
      if (!isConflict || !matchesConflictQuery(meta, query)) continue;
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

module.exports = {
  CONFLICT_STRATEGIES,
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
};
