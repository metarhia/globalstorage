'use strict';

const { mkdtemp, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { performance } = require('node:perf_hooks');

const { open } = require('../globalstorage.js');

const WINDOW = 1000;
const DURABLE_SAMPLE = 100;
const PAGE = 50;
const COPY_PAGES = 200;
const SCHEMA = {
  entities: {
    Message: { strategy: 'log' },
    Note: { fields: { title: 'string', group: 'string' }, indexes: ['group'] },
  },
};

const heapMb = () => {
  globalThis.gc?.();
  return Math.round(process.memoryUsage().heapUsed / 1048576);
};

const timed = async (task) => {
  const start = performance.now();
  const value = await task();
  return { value, ms: performance.now() - start };
};

const perCall = (ms, count) => Number((ms / count).toFixed(3));

const average = (times) => {
  let sum = 0;
  for (let i = 0; i < times.length; i++) sum += times[i];
  return perCall(sum, times.length);
};

const appendWindow = async (log, from, count) => {
  const start = performance.now();
  for (let i = from; i < from + count; i++) {
    const operation = `op-${i}`;
    await log.append({ operation, content: { text: `message ${i}` } });
  }
  return perCall(performance.now() - start, count);
};

// Stores the newest pages of a list into a copy on another storage, newest
// first, as a device loads a chat; the first and the last pages should
// cost the same
const measureCopy = async (log, path, total) => {
  const storage = await open({ path, durable: false, schema: SCHEMA });
  const copy = storage.entryCopy('Message', 'room');
  const times = [];
  const pages = Math.min(COPY_PAGES, Math.floor(total / PAGE));
  let before;
  for (let i = 0; i < pages; i++) {
    const page = await log.read({ before, limit: PAGE });
    const start = performance.now();
    await copy.store(page, { erasures: true });
    times.push(performance.now() - start);
    before = page.entries[0].seq;
  }
  const window = Math.ceil(pages / 10);
  const scanned = await timed(() => copy.scan({ limit: PAGE }));
  const found = await timed(() => copy.find(`op-${total - 100}`));
  const size = await copy.size();
  await storage.close();
  return {
    copyEntries: pages * PAGE,
    copyFirstPagesMs: average(times.slice(0, window)),
    copyLastPagesMs: average(times.slice(-window)),
    copyScanMs: Number(scanned.ms.toFixed(2)),
    copyFindMs: Number(found.ms.toFixed(2)),
    copyFiles: size.files,
    copyBytes: size.bytes,
  };
};

// Appends to one scope; the first and the last windows of appends should
// cost the same, and so should reading the newest page after a reopen
const measureLog = async (path, copyPath, total) => {
  const report = { entries: total };
  let storage = await open({ path, durable: false, schema: SCHEMA });
  let log = storage.entryLog('Message', 'room');
  report.firstAppendMs = await appendWindow(log, 0, WINDOW);
  report.heapAt1000Mb = heapMb();
  const middle = total - 2 * WINDOW;
  for (let i = WINDOW; i < WINDOW + middle; i += WINDOW) {
    await appendWindow(log, i, WINDOW);
  }
  report.lastAppendMs = await appendWindow(log, WINDOW + middle, WINDOW);
  report.heapAtEndMb = heapMb();
  await storage.close();
  const reopened = await timed(() =>
    open({ path, durable: false, schema: SCHEMA }),
  );
  storage = reopened.value;
  report.openMs = Number(reopened.ms.toFixed(1));
  log = storage.entryLog('Message', 'room');
  const newest = await timed(() => log.read({ limit: 50 }));
  report.lastPageMs = Number(newest.ms.toFixed(2));
  const oldest = await timed(() => log.read({ after: 0, limit: 50 }));
  report.firstPageMs = Number(oldest.ms.toFixed(2));
  const found = await timed(() => log.find('op-7'));
  report.findMs = Number(found.ms.toFixed(2));
  const absent = await timed(() => log.find('op-absent'));
  report.findAbsentMs = Number(absent.ms.toFixed(2));
  const path0 = await timed(() => log.verify());
  report.verifyMs = Number(path0.ms.toFixed(2));
  report.verifySteps = path0.value.entries.length;
  report.heapAfterOpenMb = heapMb();
  const usage = await storage.usage();
  report.entryFiles = usage.areas.entries.files;
  report.entryBytes = usage.areas.entries.observable;
  Object.assign(report, await measureCopy(log, copyPath, total));
  await storage.close();
  return report;
};

const measureDurable = async (path) => {
  const storage = await open({ path, schema: SCHEMA });
  const log = storage.entryLog('Message', 'room');
  const appendMs = await appendWindow(log, 0, DURABLE_SAMPLE);
  await storage.close();
  return { durableAppendMs: appendMs };
};

// The first query after a reopen reads the saved index instead of
// building one in memory
const measureIndex = async (path, count) => {
  let storage = await open({ path, durable: false, schema: SCHEMA });
  const notes = storage.collection('Note');
  for (let i = 0; i < count; i++) {
    await notes.insert({ title: `note ${i}`, group: `g${i % 100}` });
  }
  await storage.close();
  storage = await open({ path, durable: false, schema: SCHEMA });
  const query = { entity: 'Note', where: { group: 'g7' }, limit: 20 };
  const first = await timed(() => storage.query(query));
  const second = await timed(() => storage.query(query));
  const usage = await storage.usage();
  await storage.close();
  return {
    records: count,
    firstQueryMs: Number(first.ms.toFixed(1)),
    nextQueryMs: Number(second.ms.toFixed(1)),
    indexFiles: usage.areas.indexes.files,
    indexBytes: usage.areas.indexes.observable,
  };
};

const main = async () => {
  const total = Number(process.argv[2] ?? 200000);
  const records = Number(process.argv[3] ?? 40000);
  if (!Number.isSafeInteger(total) || total < 2 * WINDOW) {
    throw new RangeError(`Use at least ${2 * WINDOW} entries`);
  }
  const root = await mkdtemp(join(tmpdir(), 'gs-entries-'));
  try {
    const copyPath = join(root, 'copy');
    const log = await measureLog(join(root, 'log'), copyPath, total);
    const durable = await measureDurable(join(root, 'durable'));
    const index = await measureIndex(join(root, 'index'), records);
    console.log(JSON.stringify({ ...log, ...durable, index }, null, 2));
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  }
};

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
