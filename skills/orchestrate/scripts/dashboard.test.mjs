import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawnSync } from 'node:child_process';
import { statusOf, parseTitle, shortModel, buildTree, summarize, fmt, fold, render, ROW_H } from './dashboard.mjs';

const script = fileURLToPath(new URL('./dashboard.mjs', import.meta.url));
const NOW = Date.parse('2026-12-21T10:00:00Z');
const at = m => new Date(NOW - m * 60000).toISOString();
const th = (threadId, parentThreadId, title, status, age, extra = {}) =>
  ({ threadId, parentThreadId, title, status, model: 'claude-opus-5-5', createdAt: at(age), updatedAt: at(age - 5), pullRequests: [], settled: false, ...extra });
const snap = (threads, extra = {}) => ({ rootThreadId: 'r', now: NOW, threads, ...extra });

test('statusOf maps thread states to four card states', () => {
  for (const s of ['running', 'starting', 'preparing', 'queued']) assert.equal(statusOf({ status: s }), 'running');
  assert.equal(statusOf({ status: 'waiting' }), 'waiting');
  assert.equal(statusOf({ status: 'completed' }), 'done');
  for (const s of ['failed', 'interrupted', 'cancelled', 'rolled_back']) assert.equal(statusOf({ status: s }), 'failed');
  assert.equal(statusOf({ status: 'idle', settled: true }), 'done');
  assert.equal(statusOf({ status: 'idle', settled: false }), 'waiting');
});

test('parseTitle reads round and score', () => {
  assert.deepEqual(parseTitle('Critic round 6'), { round: 6, score: null });
  assert.deepEqual(parseTitle('Critic round 2 · 9/10'), { round: 2, score: 9 });
  assert.deepEqual(parseTitle('Review · 8.5 / 10'), { round: null, score: 8.5 });
  assert.deepEqual(parseTitle('Builder'), { round: null, score: null });
  assert.deepEqual(parseTitle('Add R2 storage, fix 10/10 spacing'), { round: null, score: null });
});

test('shortModel and fmt', () => {
  assert.equal(shortModel('claude-opus-5-5'), 'opus-5-5');
  assert.equal(shortModel('gpt-6.2-sol'), '6.2-sol');
  assert.equal(fmt(5000), '5s');
  assert.equal(fmt(125000), '2m 05s');
  assert.equal(fmt(3 * 3600e3 + 7 * 60e3), '3h 07m');
  assert.equal(fmt(-5), '0s');
});

test('buildTree keeps only the root and its descendants, ordered by start', () => {
  const rows = buildTree([
    th('r', null, 'root', 'running', 30),
    th('b', 'r', 'second', 'running', 10),
    th('a', 'r', 'first', 'running', 20),
    th('a1', 'a', 'leaf', 'completed', 15),
    th('x', null, 'unrelated', 'running', 5),
    th('y', 'x', 'unrelated child', 'running', 5),
  ], 'r');
  assert.deepEqual(rows.map(r => [r.t.threadId, r.depth]), [['r', 0], ['a', 1], ['a1', 2], ['b', 1]]);
  assert.throws(() => buildTree([th('x', null, 'x', 'running', 1)], 'r'), /not in snapshot/);
});

test('buildTree survives parent cycles', () => {
  const rows = buildTree([th('r', null, 'root', 'running', 3), th('a', 'r', 'a', 'running', 2), th('r2', 'a', 'loop', 'running', 1, { threadId: 'a' })], 'r');
  assert.equal(rows.length, 2);
});

test('summarize counts states and dedupes PRs', () => {
  const pr = { number: 7, state: 'open', url: 'u/7' };
  const rows = buildTree([
    th('r', null, 'root', 'running', 30, { pullRequests: [pr] }),
    th('a', 'r', 'a', 'completed', 20, { pullRequests: [pr, { number: 8, state: 'MERGED', url: 'u/8' }] }),
    th('b', 'r', 'b', 'failed', 10),
    th('c', 'r', 'c', 'waiting', 5),
  ], 'r');
  const s = summarize(rows, NOW);
  assert.deepEqual([s.running, s.waiting, s.done, s.failed, s.prOpen, s.prMerged, s.finished], [1, 1, 1, 1, 1, 1, false]);
  assert.equal(s.end, NOW);
});

test('render: running card has live timers, fixed row height and theme variables', () => {
  const r = render(snap([th('r', null, 'Root <task>', 'running', 30), th('a', 'r', 'Critic round 2 · 9/10', 'running', 5)]));
  assert.equal(r.done, false);
  assert.equal(r.rows, 2);
  assert.equal(r.height, 40 + 2 * ROW_H + 16);
  assert.doesNotMatch(r.html, /data-live|<script>/); // T3 cards are static: older cards must not keep counting
  const solo = render(snap([th('r', null, 'root', 'running', 30)]), { standalone: true });
  assert.match(solo.html, /data-live/);
  assert.match(solo.html, /<script>/);
  assert.match(r.html, /var\(--info\)/);
  assert.match(r.html, /9\/10/);
  assert.match(r.html, /Root &lt;task&gt;/);
  assert.doesNotMatch(r.html, /Root <task>/);
  assert.doesNotMatch(r.html, /100vh|height:100%|<meta http-equiv/);
  assert.doesNotMatch(r.html, /body\{[^}]*background/);
});

test('render: final card has no timers, no refresh and says Done', () => {
  const r = render(snap([th('r', null, 'root', 'completed', 30), th('a', 'r', 'a', 'completed', 20)]), { standalone: true });
  assert.equal(r.done, true);
  assert.doesNotMatch(r.html, /data-live|<script>|http-equiv/);
  assert.match(r.html, /Done/);
});

test('render: failed child shows failed count, not Done', () => {
  const r = render(snap([th('r', null, 'root', 'completed', 30), th('a', 'r', 'a', 'failed', 20)]));
  assert.equal(r.done, true);
  assert.doesNotMatch(r.html, /<b>Done<\/b>/);
  assert.match(r.html, /class="c failed"/);
});

test('render: PR chips and standalone extras', () => {
  const threads = [th('r', null, 'root', 'running', 9, { pullRequests: [{ number: 3, state: 'merged' }, { number: 4, state: 'open' }] })];
  const t3 = render(snap(threads));
  assert.match(t3.html, /#3 merged/);
  assert.match(t3.html, /#4 open/);
  assert.doesNotMatch(t3.html, /--background:#/);
  const solo = render(snap(threads), { standalone: true });
  assert.match(solo.html, /http-equiv="refresh" content="30"/);
  assert.match(solo.html, /--background:#/);
  assert.doesNotMatch(render(snap(threads), { standalone: true, noRefresh: true }).html, /http-equiv/);
});

test('render accepts numeric timestamps', () => {
  const r = render(snap([{ ...th('r', null, 'root', 'running', 1), createdAt: NOW - 60000, updatedAt: NOW }]));
  assert.match(r.html, />1m 00s</);
});

test('cli: reads a file and writes html, prints one JSON line', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'dash-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 's.json'), JSON.stringify(snap([th('r', null, 'root', 'running', 3)])));
  const out = join(dir, 'sub', 'o.html');
  const line = JSON.parse(execFileSync(process.execPath, [script, join(dir, 's.json'), '--out', out, '--standalone'], { encoding: 'utf8' }));
  assert.deepEqual([line.out, line.done, line.rows], [out, false, 1]);
  assert.match(await readFile(out, 'utf8'), /^<!doctype html>/);
});

test('cli: reads stdin and fails cleanly on a missing root', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'dash-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const ok = spawnSync(process.execPath, [script, '-', '--out', join(dir, 'o.html')], { input: JSON.stringify(snap([th('r', null, 'root', 'completed', 3)])), encoding: 'utf8' });
  assert.equal(ok.status, 0);
  assert.equal(JSON.parse(ok.stdout).done, true);
  const bad = spawnSync(process.execPath, [script, '-', '--out', join(dir, 'b.html')], { input: JSON.stringify({ rootThreadId: 'nope', threads: [] }), encoding: 'utf8' });
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /not in snapshot/);
});

test('since drops earlier requests and starts the clock at the request', () => {
  const threads = [th('r', null, 'root', 'running', 600), th('old', 'r', 'old request', 'completed', 500), th('a', 'r', 'new', 'running', 20)];
  const r = render(snap(threads, { since: at(25) }));
  assert.equal(r.rows, 2);
  assert.doesNotMatch(r.html, /old request/);
  assert.match(r.html, />25m 00s</);
});

test('fold shows the latest finished worker plus one summary row', () => {
  const kids = [1, 2, 3, 4, 5].map(i => th(`k${i}`, 'a', `Critic round ${i} · ${i + 4}/10`, 'completed', 30 - i));
  const rows = buildTree([th('r', null, 'root', 'running', 40), th('a', 'r', 'lead', 'running', 35), ...kids, th('w', 'a', 'live', 'running', 2)], 'r');
  const out = fold(rows);
  assert.equal(out.length, 5);
  assert.equal(out.find(r => r.summary).t.title, '4 done');
  assert.equal(out.find(r => r.summary).score, 8);
  const r = render(snap([th('r', null, 'root', 'running', 40), th('a', 'r', 'lead', 'running', 35), ...kids, th('w', 'a', 'live', 'running', 2)]));
  assert.match(r.html, /<b>5<\/b>/); // header still counts every finished thread
});

test('height is capped for html_render and rows are capped', () => {
  const threads = [th('r', null, 'root', 'running', 900)];
  for (let i = 0; i < 150; i++) threads.push(th(`a${i}`, 'r', `lead ${i}`, 'running', 800 - i));
  const r = render(snap(threads));
  assert.ok(r.height <= 2000);
  assert.ok(r.rows <= 66);
});

test('bad input cannot inject script or print NaN', () => {
  const r = render({ rootThreadId: 'r', now: '0;alert(1)//', threads: [{ threadId: 'r', title: 'root', status: 'running' }] });
  assert.doesNotMatch(r.html, /alert\(1\)/);
  assert.doesNotMatch(r.html, /NaN/);
});

test('cli --state merges ticks by threadId', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'dash-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const state = join(dir, 'state.json'), out = join(dir, 'o.html');
  const run = threads => JSON.parse(execFileSync(process.execPath, [script, '-', '--state', state, '--out', out], { input: JSON.stringify(snap(threads)), encoding: 'utf8' }));
  assert.equal(run([th('r', null, 'root', 'running', 9), th('a', 'r', 'a', 'running', 5)]).rows, 2);
  const second = run([th('a', 'r', 'a', 'completed', 5)]);
  assert.equal(second.rows, 2);
  assert.equal(JSON.parse(await readFile(state, 'utf8')).threads.find(x => x.threadId === 'a').status, 'completed');
});

test('PR counts show when the list row has no PR array', () => {
  const r = render(snap([th('r', null, 'root', 'running', 9, { pullRequests: [], pullRequestCount: 3, openPullRequestCount: 1 })]));
  assert.match(r.html, /1 open/);
  assert.match(r.html, /2 done/);
  assert.doesNotMatch(r.html, /2 merged/); // header must not call count-only PRs merged
  const l = render(snap([th('r', null, 'root', 'running', 9, { linkedPullRequest: { number: 5, state: 'merged' } })]));
  assert.match(l.html, /#5 merged/);
});

test('a completed lead with pending work is waiting, not done', () => {
  assert.equal(statusOf({ status: 'completed', pendingBackgroundTasks: [{ taskId: 't1' }] }), 'waiting');
  assert.equal(statusOf({ status: 'completed', blockedOnThreadWait: true }), 'waiting');
  assert.equal(render(snap([th('r', null, 'root', 'completed', 9, { pendingBackgroundTasks: [{ taskId: 'a' }, { taskId: 'b' }] })])).done, false);
});

test('the dashboard thread is not part of the tree', () => {
  const r = render(snap([th('r', null, 'root', 'completed', 9), th('d', 'r', '📊 task dashboard', 'running', 8)]));
  assert.equal(r.rows, 1);
  assert.equal(r.done, true);
});

test('overflow shows a +N more row', () => {
  const threads = [th('r', null, 'root', 'running', 900)];
  for (let i = 0; i < 90; i++) threads.push(th(`a${i}`, 'r', `lead ${i}`, 'running', 800 - i));
  const r = render(snap(threads));
  assert.equal(r.rows, 66);
  assert.match(r.html, /\+26 more/);
});

test('cli: done needs two finished ticks; stale threads are pruned', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'dash-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const state = join(dir, 'state.json'), out = join(dir, 'o.html');
  const run = threads => JSON.parse(execFileSync(process.execPath, [script, '-', '--state', state, '--out', out], { input: JSON.stringify(snap(threads, { since: at(60) })), encoding: 'utf8' }));
  const fin = [th('r', null, 'root', 'completed', 30), th('a', 'r', 'a', 'completed', 20), th('other', 'zzz', 'other team', 'running', 10), th('old', 'r', 'old', 'running', 90)];
  assert.equal(run(fin).done, false);
  assert.equal(run(fin).done, true);
  assert.deepEqual(JSON.parse(await readFile(state, 'utf8')).threads.map(x => x.threadId).sort(), ['a', 'r']);
  assert.equal(run([th('r', null, 'root', 'running', 30)]).done, false);
  assert.equal(JSON.parse(await readFile(state, 'utf8')).finishedTicks, 0);
});

test('cli rejects a bad since and a missing --out value', () => {
  const bad = spawnSync(process.execPath, [script, '-', '--out', '/tmp/x-unused.html'], { input: JSON.stringify(snap([th('r', null, 'r', 'running', 1)], { since: '<SINCE>' })), encoding: 'utf8' });
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /since is not a time/);
  const noOut = spawnSync(process.execPath, [script, '-', '--out'], { input: '{}', encoding: 'utf8' });
  assert.equal(noOut.status, 1);
  assert.match(noOut.stderr, /--out needs/);
});

test('an L1 spawned just before since is lost, so docs say to capture since first', () => {
  const r = render(snap([th('r', null, 'root', 'running', 10), th('a', 'r', 'lead', 'running', 10.01)], { since: at(10) }));
  assert.equal(r.rows, 1); // documents the behavior: SINCE must be captured before the first spawn
});

test('cli: a new request resets the done count; --state needs a value', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'dash-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const state = join(dir, 's.json'), out = join(dir, 'o.html');
  const run = (threads, since) => JSON.parse(execFileSync(process.execPath, [script, '-', '--state', state, '--out', out], { input: JSON.stringify(snap(threads, { since })), encoding: 'utf8' }));
  const fin = [th('r', null, 'root', 'completed', 30)];
  run(fin, at(60)); assert.equal(run(fin, at(60)).done, true);
  assert.equal(run(fin, at(5)).done, false);
  assert.equal(spawnSync(process.execPath, [script, '-', '--state'], { input: '{}', encoding: 'utf8' }).status, 1);
});
