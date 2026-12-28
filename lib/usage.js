'use strict';

const { jsonStem, isSegment } = require('./format.js');
const { TEMP_PREFIX, TEMPORARY_FILES } = require('./fsi-common.js');

// Storage consumption by area over the common filesystem interface

const TOP_AREAS = new Map([
  ['records', 'records'],
  ['revisions', 'revisions'],
  ['entries', 'entries'],
  ['periods', 'periods'],
  ['indexes', 'indexes'],
  ['staging', 'temporary'],
  ['journal', 'journals'],
  ['keys', 'keys'],
  ['state', 'metadata'],
  ['sync', 'metadata'],
  ['replicas', 'metadata'],
  ['edits', 'metadata'],
  ['conflicts', 'metadata'],
  ['refused', 'metadata'],
]);

const BINARY_AREAS = new Map([
  ['bodies', 'binaries'],
  ['ciphertext', 'binaries'],
  ['cipher-meta', 'binaries'],
  ['sealed', 'binaries'],
  ['manifests', 'binaries'],
  ['pins', 'binaries'],
  ['pending', 'drafts'],
]);

const MAX_UNRECOGNIZED = 100;

const emptyArea = () => ({
  medium: 'files',
  files: 0,
  logical: 0,
  observable: 0,
  allocated: 0,
  estimated: false,
});

const usageAreas = () => ({
  records: emptyArea(),
  revisions: emptyArea(),
  entries: emptyArea(),
  binaries: emptyArea(),
  drafts: emptyArea(),
  periods: emptyArea(),
  indexes: emptyArea(),
  keys: emptyArea(),
  journals: emptyArea(),
  metadata: emptyArea(),
  temporary: emptyArea(),
  unrecognized: { ...emptyArea(), paths: [] },
});

// Folders with a file or a folder for each body, sealed or still a draft
const BODY_FOLDERS = ['bodies', 'ciphertext', 'cipher-meta'];

// Bodies keep the body id in the folder name, the name or its stem
const bodyIdOf = (parts, name) => parts[3] ?? name.replace(/\.(bin|json)$/, '');

const binaryAreaOf = (parts, name, drafts) => {
  if (parts.length === 2 && name === 'encryption.json') return 'binaries';
  const area = BINARY_AREAS.get(parts[2]) ?? 'unrecognized';
  if (!BODY_FOLDERS.includes(parts[2])) return area;
  return drafts.has(`${parts[1]}/${bodyIdOf(parts, name)}`) ? 'drafts' : area;
};

const areaOf = (parts, name, drafts) => {
  if (name.startsWith(TEMP_PREFIX)) return 'temporary';
  if (parts[0] === 'binaries') return binaryAreaOf(parts, name, drafts);
  return TOP_AREAS.get(parts[0]) ?? 'unrecognized';
};

const addFile = (area, entry) => {
  area.files++;
  area.logical += entry.size;
  area.observable += entry.size;
  const { allocated } = entry;
  const isKnown = area.allocated !== null && Number.isFinite(allocated);
  area.allocated = isKnown ? area.allocated + allocated : null;
};

// Receipts name the bodies that are still drafts, so they are walked first
const pendingFirst = (a, b) =>
  Number(b.name === 'pending') - Number(a.name === 'pending');

// Only the native adapters know their active temporary names. List names
// without fetching file sizes or opening a handle for every stored body.
const removeTemporary = async (files, signal) => {
  const list = files[TEMPORARY_FILES];
  if (!list) return;
  const sweep = async (folder) => {
    signal.throwIfAborted();
    const entries = await list(folder);
    for (let i = 0; i < entries.length; i++) {
      signal.throwIfAborted();
      const { name, kind } = entries[i];
      if (kind === 'folder') {
        if (isSegment(name)) await sweep(`${folder}/${name}`);
      } else {
        await files.remove(folder, name, { durable: false });
      }
    }
  };
  for (const folder of TOP_AREAS.keys()) await sweep(folder);
  await sweep('binaries');
};

const walkFiles = async (files, parts, visit, signal) => {
  signal?.throwIfAborted();
  const entries = await files.measure(
    parts.length > 0 ? parts.join('/') : undefined,
  );
  if (parts[0] === 'binaries' && parts.length === 2) entries.sort(pendingFirst);
  for (const entry of entries) {
    if (entry.kind === 'folder') {
      await walkFiles(files, [...parts, entry.name], visit, signal);
    } else {
      visit(parts, entry);
    }
  }
};

// Measures every file of the root, one directory read at a time and without
// locks: the result is advisory and writers are never blocked
const measureUsage = async (files, { signal } = {}) => {
  const areas = usageAreas();
  const drafts = new Set();
  const unknown = new Set();
  const visit = (parts, entry) => {
    const { name } = entry;
    if (parts[0] === 'binaries' && parts[2] === 'pending') {
      const draft = jsonStem(name);
      if (draft !== '') drafts.add(`${parts[1]}/${draft}`);
    }
    const key = areaOf(parts, name, drafts);
    addFile(areas[key], entry);
    if (key !== 'unrecognized' || unknown.size >= MAX_UNRECOGNIZED) return;
    unknown.add([...parts, name].slice(0, 3).join('/'));
  };
  await walkFiles(files, [], visit, signal);
  areas.unrecognized.paths = [...unknown].sort();
  return areas;
};

const sumKnown = (areas, field) => {
  let total = null;
  for (const area of Object.values(areas)) {
    if (Number.isFinite(area[field])) total = (total ?? 0) + area[field];
  }
  return total;
};

const totalUsage = (areas) => {
  const list = Object.values(areas);
  const fields = ['logical', 'observable', 'allocated'];
  const isPartial = list.some((a) => fields.some((f) => a[f] === null));
  return {
    files: sumKnown(areas, 'files') ?? 0,
    logical: sumKnown(areas, 'logical'),
    observable: sumKnown(areas, 'observable'),
    allocated: sumKnown(areas, 'allocated'),
    estimated: list.some((a) => a.estimated),
    partial: isPartial,
  };
};

module.exports = { measureUsage, totalUsage, removeTemporary };
