'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createMemoryFiles, digest } = require('..');
const { Journal } = require('../lib/journal.js');

const change = (seq) => ({
  seq,
  time: Date.now(),
  id: `item-${seq}`,
  entity: 'record',
  scope: 'private',
  strategy: 'mutable',
  kind: 'delta',
  deleted: false,
  local: false,
  delta: { message: 'a'.repeat(400) },
});

const readAll = (journal, cursor) => journal.changes(cursor, () => true, 256);

const setup = async (t, options) => {
  const files = createMemoryFiles();
  t.after(() => files.close());
  const journal = new Journal(files, options);
  await journal.load(0);
  return { files, journal, initial: await journal.cursor() };
};

test('the journal writes each change once and packs it once', async (t) => {
  const { files, journal, initial } = await setup(t);
  const { write } = files;
  let written = 0;
  let writes = 0;
  files.write = (dir, name, text) => {
    written += Buffer.byteLength(text);
    writes++;
    return write(dir, name, text);
  };
  const entries = Array.from({ length: 256 }, (_, i) => change(i + 1));
  for (const entry of entries) {
    await journal.append(entry);
    if ([1, 2, 63, 64, 65, 66, 127, 128, 256].includes(entry.seq)) {
      await journal.reload(entry.seq);
      const page = await readAll(journal, initial);
      assert.equal(page.reset, false);
      assert.deepEqual(page.entries, entries.slice(0, entry.seq));
    }
  }
  const payload = Buffer.byteLength(JSON.stringify(entries));
  assert.equal(writes, entries.length);
  assert.ok(written < 3 * payload, `wrote ${written} bytes for ${payload}`);
  assert.ok((await files.list('journal')).length <= 67);
});

test('a partial segment resumes and seals in the same epoch', async (t) => {
  const { files, journal, initial } = await setup(t, { journalEntries: 4 });
  const { epoch } = initial;
  const entries = Array.from({ length: 60 }, (_, i) => change(i + 1));
  const checksum = await digest('gs:journal:1', [epoch, 0, entries]);
  await files.write(
    'journal',
    'changes-0.json',
    JSON.stringify({ epoch, entries, checksum }),
  );
  await journal.reload(60);
  for (let seq = 61; seq <= 70; seq++) {
    const entry = change(seq);
    entries.push(entry);
    await journal.append(entry);
    await journal.reload(seq);
    const current = await readAll(journal, { epoch, seq: seq - 4 });
    assert.deepEqual(current.entries, entries.slice(-4));
    const old = await readAll(journal, { epoch, seq: seq - 5 });
    assert.equal(old.reset, true);
  }
  assert.equal(await files.read('journal', 'changes-0.json'), undefined);
});

test('a missing, damaged or stale slot resets the journal', async (t) => {
  const name = 'changes-tail-1.json';
  for (const damage of [
    'missing',
    'malformed',
    'invalid',
    'checksum',
    'stale',
  ]) {
    const { files, journal, initial } = await setup(t);
    await journal.append(change(1));
    await journal.append(change(2));
    const stale = await files.read('journal', name);
    for (let seq = 3; seq <= 67; seq++) await journal.append(change(seq));
    const text = await files.read('journal', name);
    const checksum = text.replace('private', 'changed');
    const invalid = text.replace('"message"', '"constructor"');
    const replacement = { malformed: '{', invalid, checksum, stale };
    if (damage === 'missing') await files.remove('journal', name);
    else await files.write('journal', name, replacement[damage]);
    await journal.reload(67);
    assert.equal((await readAll(journal, initial)).reset, true, damage);
    assert.notEqual((await journal.cursor()).epoch, initial.epoch);
    assert.deepEqual(await files.list('journal'), ['epoch.json']);
  }
});

// Memory files that refuse a write raising the bytes they hold above
// `quota`, as a full disk does; a removal frees its bytes
const withQuota = (files) => {
  const sizes = new Map();
  const state = { quota: Infinity, used: 0 };
  const { write, remove } = files;
  files.write = async (dir, name, text, options) => {
    const entry = `${dir}/${name}`;
    const size = Buffer.byteLength(text);
    const used = state.used - (sizes.get(entry) ?? 0) + size;
    if (used > state.quota) {
      throw Object.assign(new Error('No space left'), { code: 'ENOSPC' });
    }
    await write(dir, name, text, options);
    sizes.set(entry, size);
    state.used = used;
  };
  files.remove = async (dir, name, options) => {
    const entry = `${dir}/${name}`;
    await remove(dir, name, options);
    state.used -= sizes.get(entry) ?? 0;
    sizes.delete(entry);
  };
  return state;
};

test('a journal on a full disk resets by freeing space first', async (t) => {
  const files = createMemoryFiles();
  t.after(() => files.close());
  const quota = withQuota(files);
  const journal = new Journal(files);
  await journal.load(0);
  const initial = await journal.cursor();
  for (let seq = 1; seq <= 67; seq++) await journal.append(change(seq));
  await files.remove('journal', 'changes-tail-1.json');
  quota.quota = quota.used - 1;
  await journal.reload(67);
  assert.equal((await readAll(journal, initial)).reset, true);
  assert.deepEqual(await files.list('journal'), ['epoch.json']);
  const reopened = new Journal(files);
  await reopened.load(67);
  assert.deepEqual(await reopened.cursor(), await journal.cursor());
});

test('a failed slot read leaves the journal available for retry', async (t) => {
  const { files, journal, initial } = await setup(t);
  await journal.append(change(1));
  await journal.append(change(2));
  const { read } = files;
  files.read = async (dir, name) => {
    if (name === 'changes-tail-1.json') throw new TypeError('read failed');
    return read(dir, name);
  };
  await assert.rejects(journal.reload(2), /read failed/);
  files.read = read;
  await journal.reload(2);
  assert.equal((await readAll(journal, initial)).entries.length, 2);
});

test('a crash at sealing keeps a complete page or resets it', async (t) => {
  for (const cut of ['before', 'after']) {
    const { files, journal, initial } = await setup(t);
    for (let seq = 1; seq <= 63; seq++) await journal.append(change(seq));
    const { write } = files;
    files.write = async (...args) => {
      if (cut === 'after') await write(...args);
      throw new Error('interrupted');
    };
    await assert.rejects(journal.append(change(64)), /interrupted/);
    files.write = write;
    await journal.reload(64);
    const page = await readAll(journal, initial);
    assert.equal(page.reset, cut === 'before');
    assert.equal(page.entries.length, cut === 'before' ? 0 : 64);
    assert.equal(page.cursor.seq, 64);
  }
});
