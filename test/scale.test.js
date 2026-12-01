// Large folders: async commit / checkpoint / restore, locked or vanished files, and not blocking the event loop.
const test = require('node:test'); const assert = require('node:assert');
const fs = require('fs'), path = require('path'), os = require('os');
const { Store } = require('../out/core.js');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'snap-scale-'));
const w = (d, f, s) => { fs.mkdirSync(path.dirname(path.join(d, f)), { recursive: true }); fs.writeFileSync(path.join(d, f), s); };
const many = (d, n, v) => { for (let i = 0; i < n; i++) w(d, `d${i % 50}/f${i}.txt`, `line a ${i}\nline ${v} ${i}\n`); };

test('async init + commit of 3000 files gives the same result as the sync engine, without blocking', async () => {
  const d = tmp(); many(d, 3000, 'one'); const s = new Store(d);
  const c0 = await s.initAsync(); assert.equal(Object.keys(c0.files).length, 3000);
  many(d, 3000, 'two'); w(d, 'new.txt', 'n'); fs.unlinkSync(path.join(d, 'd0/f0.txt'));
  let maxGap = 0, last = Date.now(); const iv = setInterval(() => { const n = Date.now(); maxGap = Math.max(maxGap, n - last); last = n; }, 5);
  const seen = []; const c1 = await s.commitAsync('big', { progress: (done, total, phase) => seen.push(phase) });
  clearInterval(iv);
  assert.ok(seen.includes('scan') && seen.includes('save'));
  assert.equal(Object.keys(c1.files).length, 3000); assert.ok(!('d0/f0.txt' in c1.files)); assert.ok('new.txt' in c1.files);
  assert.deepEqual(s.status(), []); assert.deepEqual(s.scan(), await s.scanAsync());
  assert.equal(s.readObject(c1.files['d1/f1.txt']).toString(), 'line a 1\nline two 1\n');
  assert.ok(maxGap < 1000, `event loop blocked for ${maxGap} ms`);
});

test('commitAsync with selected paths only commits those', async () => {
  const d = tmp(); w(d, 'a', '1'); w(d, 'b', '1'); const s = new Store(d); await s.initAsync();
  w(d, 'a', '2'); w(d, 'b', '2'); await s.commitAsync('only a', { paths: ['a'] });
  assert.deepEqual(s.status().map(c => c.path), ['b']);
  await assert.rejects(s.commitAsync('none', { paths: ['zzz'] }), /Nothing to commit/);
});

test('a file that vanishes during the commit is left out and reported, the rest is committed', async () => {
  const d = tmp(); w(d, 'keep', '1'); w(d, 'flaky', '1'); const s = new Store(d); await s.initAsync();
  w(d, 'keep', '2'); w(d, 'flaky', '2');
  const real = fs.promises.readFile;
  fs.promises.readFile = async (p, ...a) => { if (String(p).endsWith('flaky')) { const e = new Error('gone'); e.code = 'ENOENT'; throw e; } return real(p, ...a); };
  const failed = [];
  try { await s.commitAsync('partial', { failed }); } finally { fs.promises.readFile = real; }
  assert.deepEqual(failed.map(f => f.path), ['flaky']);
  assert.deepEqual(s.status().map(c => c.kind + c.path), ['Mflaky']);    // still a change, with its old version kept in the commit
});

test('transient Windows locks (EBUSY / EPERM) are retried instead of failing the commit', async () => {
  const d = tmp(); w(d, 'a', '1'); const s = new Store(d); await s.initAsync(); w(d, 'a', '2');
  const real = fs.promises.rename; let fails = 2;
  fs.promises.rename = async (...a) => { if (fails-- > 0) { const e = new Error('locked'); e.code = 'EPERM'; throw e; } return real(...a); };
  try { await s.commitAsync('locked'); } finally { fs.promises.rename = real; }
  assert.deepEqual(s.status(), []);
  const realSync = fs.renameSync; let n = 1;
  fs.renameSync = (...a) => { if (n-- > 0) { const e = new Error('busy'); e.code = 'EBUSY'; throw e; } return realSync(...a); };
  try { w(d, 'a', '3'); s.commit('sync locked'); } finally { fs.renameSync = realSync; }
  assert.deepEqual(s.status(), []);
});

test('commit and checkpoint started together do not lose each other', async () => {
  const d = tmp(); many(d, 200, 'one'); const s = new Store(d); await s.initAsync(); many(d, 200, 'two');
  const [c, cp] = await Promise.all([s.commitAsync('c'), s.checkpointAsync('cp')]);
  const ids = s.commits().map(x => x.id); assert.ok(ids.includes(c.id)); assert.ok(cp === null || ids.includes(cp.id));
});

test('restoreCommitAsync / restoreFilesAsync put files back', async () => {
  const d = tmp(); many(d, 300, 'one'); const s = new Store(d); const c0 = await s.initAsync();
  many(d, 300, 'two'); w(d, 'extra', 'x'); await s.commitAsync('two');
  const r = await s.restoreCommitAsync(c0.id); assert.equal(r.written, 300); assert.equal(r.deleted, 1);
  assert.equal(fs.readFileSync(path.join(d, 'd3/f3.txt'), 'utf8'), 'line a 3\nline one 3\n'); assert.ok(!fs.existsSync(path.join(d, 'extra')));
  await s.restoreFilesAsync(s.status().map(c => c.path)); assert.deepEqual(s.status(), []);
});

test('commits.json is cached but sees writes from another process', () => {
  const d = tmp(); w(d, 'a', '1'); const s = new Store(d); s.init();
  const other = new Store(d); w(d, 'a', '2'); other.commit('from elsewhere');
  assert.equal(s.head().message, 'from elsewhere');
});

test('line counts of big entries: cached-only lookup, then computed without blocking', async () => {
  const d = tmp(); many(d, 400, 'one'); const s = new Store(d); await s.initAsync(); many(d, 400, 'two');
  const c = await s.commitAsync('big'); const fresh = new Store(d); const e = fresh.getCommit(c.id);
  assert.equal(fresh.cachedEntryStats(e), undefined);
  assert.deepEqual(await fresh.entryStatsAsync(e), { add: 400, del: 400 });
  assert.deepEqual(fresh.cachedEntryStats(e), { add: 400, del: 400 });
});

test('cleanup started during a checkpoint waits for it, so no object it needs is deleted', async () => {
  const d = tmp(); many(d, 500, 'one'); const s = new Store(d); await s.initAsync(); many(d, 500, 'two');
  const cp = s.checkpointAsync('cp'); const pr = s.pruneAsync({}); await Promise.all([cp, pr]);
  for (const c of s.commits()) for (const sha of Object.values(c.files)) assert.ok(s.hasObject(sha), `missing object ${sha}`);
});

test('a folder that cannot be read is not recorded as deleted', async () => {
  const d = tmp(); w(d, 'sub/a', '1'); w(d, 'sub/b', '1'); w(d, 'top', '1'); const s = new Store(d); await s.initAsync(); w(d, 'top', '2');
  const real = fs.promises.readdir;
  fs.promises.readdir = async (p, ...a) => { if (String(p).endsWith('sub')) { const e = new Error('denied'); e.code = 'EACCES'; throw e; } return real(p, ...a); };
  const failed = []; let st;
  try { st = await s.statusAsync(); await s.commitAsync('c', { failed }); } finally { fs.promises.readdir = real; }
  assert.deepEqual(st.changes.map(c => c.kind + c.path), ['Mtop']);
  assert.ok('sub/a' in s.head().files && 'sub/b' in s.head().files);
});

test('old commits.json history is read, then converted to commits.jsonl on the next commit (old file kept as .bak)', () => {
  const d = tmp(); w(d, 'a', '1'); const s = new Store(d); s.init(); w(d, 'a', '2'); const c1 = s.commit('second');
  const dir = path.join(d, '.snaptrack'), list = s.commits();
  fs.unlinkSync(path.join(dir, 'commits.jsonl')); fs.writeFileSync(path.join(dir, 'commits.json'), JSON.stringify(list, null, 1));   // what 1.4.0 and older wrote
  const old = new Store(d); assert.ok(old.exists()); assert.equal(old.head().id, c1.id); assert.equal(old.log().length, 2);
  w(d, 'a', '3'); const c2 = old.commit('third');
  assert.ok(fs.existsSync(path.join(dir, 'commits.jsonl'))); assert.ok(fs.existsSync(path.join(dir, 'commits.json.bak'))); assert.ok(!fs.existsSync(path.join(dir, 'commits.json')));
  assert.deepEqual(new Store(d).log().map(c => c.id), [c2.id, c1.id, list[0].id]);
});

test('old commits.json too long for one string is read entry by entry', () => {
  const d = tmp(); w(d, 'a', '1'); const s = new Store(d); s.init(); w(d, 'a', '2'); s.commit('second');
  const dir = path.join(d, '.snaptrack'), list = s.commits(); fs.unlinkSync(path.join(dir, 'commits.jsonl'));
  // a damaged first entry makes JSON.parse of the whole array fail, so the entry-by-entry reader is used
  fs.writeFileSync(path.join(dir, 'commits.json'), JSON.stringify(list, null, 1).replace('"parent"', '"parent" BROKEN'));
  assert.deepEqual(new Store(d).commits().map(c => c.message), ['second']);
});

test('a history line cut short by a crash does not break the next commit', () => {
  const d = tmp(); w(d, 'a', '1'); const s = new Store(d); const c0 = s.init();
  fs.appendFileSync(path.join(d, '.snaptrack', 'commits.jsonl'), '{"id":"half-writ');
  w(d, 'a', '2'); const c1 = s.commit('after crash');
  assert.deepEqual(new Store(d).log().map(c => c.id), [c1.id, c0.id]);
});
