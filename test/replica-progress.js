'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { createMemoryFiles } = require('..');
const { ReplicaProgress } = require('../lib/replicas.js');

const HOUR = 3600000;
const DAY = 24 * HOUR;
const ABSENCE = 30 * DAY;
const KEY_A = 'a'.repeat(64);
const KEY_B = 'b'.repeat(64);
const KEY_C = 'c'.repeat(64);

test('liveness needs a recent ack past where the storage was', async () => {
  const files = createMemoryFiles();
  const progress = new ReplicaProgress(files, ABSENCE);
  const start = 1000 * DAY;
  await progress.mark(10, start);
  await progress.mark(11, start + HOUR / 2);
  await progress.mark(20, start + 10 * DAY);
  await progress.mark(30, start + 40 * DAY);
  const now = start + 40 * DAY;
  assert.equal(progress.seqAt(now - ABSENCE), 20);
  assert.equal(progress.seqAt(start - 1), 0);
  await progress.ack(KEY_A, 'client', 'phone', 25, now - DAY);
  await progress.ack(KEY_B, 'client', 'laptop', 30, now - ABSENCE - 1);
  await progress.ack(KEY_C, 'client', 'tablet', 19, now);
  const live = progress.list(now).map((entry) => [entry.replica, entry.live]);
  assert.deepEqual(live, [
    ['phone', true],
    ['laptop', false],
    ['tablet', false],
  ]);
  assert.equal(progress.settled(25, now), true);
  assert.equal(progress.settled(26, now), false);
  await progress.ack(KEY_A, 'client', 'phone', 26, now);
  assert.equal(progress.settled(26, now), true);
  // An ack never lowers a position
  await progress.ack(KEY_A, 'client', 'phone', 3, now);
  assert.equal(progress.entry(KEY_A).seq, 26);
});

test('unsent records stay unsettled while an uplink lacks them', async () => {
  const progress = new ReplicaProgress(createMemoryFiles(), ABSENCE);
  const now = 1000 * DAY;
  assert.equal(progress.settled(5, now), true);
  await progress.ack(KEY_A, 'uplink', 'hub', 4, now - 2 * ABSENCE);
  assert.equal(progress.list(now)[0].live, false);
  assert.equal(progress.settled(4, now), true);
  assert.equal(progress.settled(5, now), false);
  await progress.reset(KEY_A);
  assert.equal(progress.entry(KEY_A).seq, 0);
  assert.equal(progress.settled(1, now), false);
});

test('progress files keep new entries, moved positions and marks', async () => {
  const files = createMemoryFiles();
  const progress = new ReplicaProgress(files, ABSENCE);
  const now = 1000 * DAY;
  await progress.ack(KEY_A, 'client', 'phone', 5, now);
  await progress.ack(KEY_A, 'client', 'phone', 6, now + 1000);
  await progress.mark(6, now);
  const early = new ReplicaProgress(files, ABSENCE);
  await early.load();
  assert.equal(early.entry(KEY_A).seq, 5);
  await progress.ack(KEY_A, 'client', 'phone', 7, now + 61000);
  const later = new ReplicaProgress(files, ABSENCE);
  await later.load();
  assert.equal(later.entry(KEY_A).seq, 7);
  assert.equal(later.seqAt(now), 6);
  assert.equal(await later.forget(KEY_A), true);
  assert.equal(await later.forget(KEY_A), false);
  const empty = new ReplicaProgress(files, ABSENCE);
  await empty.load();
  assert.equal(empty.entry(KEY_A), null);
});

test('loading stops at the table size', async () => {
  const files = createMemoryFiles();
  const entry = (i) => ({
    format: 1,
    kind: 'client',
    replica: `r${i}`,
    seq: 1,
    acked: 1,
    seen: 1,
  });
  for (let i = 0; i < 4200; i++) {
    const key = i.toString(16).padStart(64, '0');
    await files.write('replicas', `${key}.json`, JSON.stringify(entry(i)));
  }
  const progress = new ReplicaProgress(files, ABSENCE);
  assert.deepEqual(await progress.load(), []);
  assert.equal(progress.list(Date.now()).length, 4096);
});

test('a shorter absence keeps the newest marks', async () => {
  const files = createMemoryFiles();
  const start = 1000 * DAY;
  const marks = [];
  for (let i = 0; i < 800; i++) marks.push([start + i * HOUR, i + 1]);
  const state = JSON.stringify({ format: 1, marks });
  await files.write('replicas', 'marks.json', state);
  const progress = new ReplicaProgress(files, DAY);
  assert.deepEqual(await progress.load(), []);
  const now = start + 799 * HOUR;
  assert.equal(progress.seqAt(now - DAY), 776);
  assert.equal(progress.seqAt(start), 0);
});
