import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm, chmod } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  statusOf, parseTitle, shortModel, buildTree, fmt, fmtShort, render, renderModel, normalize, evaluate, stats, safeHref, threadHref, known,
  emptyState, loadState, changed, mergePatch, renderState, stages, prFromGh, fromSnapshot, CADENCE_ACTIVE, CADENCE_IDLE, CADENCE_CONFIRM,
} from './dashboard.mjs';

const script = fileURLToPath(new URL('./dashboard.mjs', import.meta.url));
const NOW = Date.parse('2026-12-21T10:00:00Z');
const at = m => new Date(NOW - m * 60000).toISOString();
const th = (threadId, parentThreadId, title, status, age, extra = {}) =>
  ({ threadId, parentThreadId, title, status, model: 'claude-opus-5-5', createdAt: at(age), updatedAt: at(age - 5), pullRequests: [], settled: false, ...extra });
const snap = (threads, extra = {}) => ({ rootThreadId: 'r', now: NOW, threads, ...extra });
const tmp = async t => { const d = await mkdtemp(join(tmpdir(), 'dash-')); t.after(() => rm(d, { recursive: true, force: true })); return d; };
const cli = (args, input) => spawnSync(process.execPath, [script, ...args], { input, encoding: 'utf8' });
const json = r => { assert.equal(r.status, 0, r.stderr); return JSON.parse(r.stdout); };

// A model where everything is finished; tests break one thing at a time.
const green = () => ({
  title: 'Ship it', now: NOW, since: at(60),
  objectives: [{ id: 'a', title: 'Alpha', status: 'done', stage: 'main' }, { id: 'b', title: 'Beta', status: 'dropped' }],
  where: [{ id: 'w', label: 'feat/a', stage: 'main' }],
  prs: [{ number: 1, url: 'https://github.com/example-org/app/pull/1', state: 'merged', ci: 'pass' }],
  team: [{ threadId: 'l1', title: 'Lead', status: 'done', createdAt: at(50), updatedAt: at(10), children: [{ threadId: 'c', title: 'Critic round 1', status: 'done', score: 9 }] }],
  needsYou: [], recent: [],
});
const ev = m => evaluate(normalize(m, NOW));
const noKnown = ({ known: _k, ...r }) => r;
const stateModelOf = s => ({ ...s.model, now: NOW });

// ---------- v1 helpers ----------

test('statusOf maps thread states to four card states', () => {
  for (const s of ['running', 'starting', 'preparing', 'queued']) assert.equal(statusOf({ status: s }), 'running');
  assert.equal(statusOf({ status: 'waiting' }), 'waiting');
  assert.equal(statusOf({ status: 'completed' }), 'done');
  for (const s of ['failed', 'interrupted', 'cancelled', 'rolled_back']) assert.equal(statusOf({ status: s }), 'failed');
  assert.equal(statusOf({ status: 'idle', settled: true }), 'done');
  assert.equal(statusOf({ status: 'idle', settled: false }), 'done'); // idle, nothing pending
  assert.equal(statusOf({ status: 'idle', pendingBackgroundTasks: [{ taskId: 't1' }] }), 'waiting');
  assert.equal(statusOf({ status: 'idle', pendingBackgroundTasks: 2 }), 'waiting');
  assert.equal(statusOf({ status: 'idle', blockedOnThreadWait: true }), 'waiting');
  assert.equal(statusOf({ status: 'idle', waitingForInput: true }), 'waiting');
  assert.equal(statusOf({ status: 'mystery' }), 'waiting');
  assert.equal(statusOf({ status: 'completed', pendingBackgroundTasks: [{ taskId: 't1' }] }), 'waiting');
  assert.equal(statusOf({ status: 'completed', blockedOnThreadWait: true }), 'waiting');
});

test('parseTitle, shortModel, fmt, fmtShort', () => {
  assert.deepEqual(parseTitle('Critic round 6'), { round: 6, score: null });
  assert.deepEqual(parseTitle('Critic round 2 · 9/10'), { round: 2, score: 9 });
  assert.deepEqual(parseTitle('Review · 8.5 / 10'), { round: null, score: 8.5 });
  assert.deepEqual(parseTitle('Add R2 storage, fix 10/10 spacing'), { round: null, score: null });
  assert.equal(shortModel('claude-opus-5-5'), 'opus-5-5');
  assert.equal(shortModel('gpt-6.2-sol'), '6.2-sol');
  assert.equal(fmt(5000), '5s');
  assert.equal(fmt(125000), '2m 05s');
  assert.equal(fmt(3 * 3600e3 + 7 * 60e3), '3h 07m');
  assert.equal(fmt(52 * 3600e3), '2d 4h');
  assert.equal(fmt(-5), '0s');
  assert.equal(fmtShort(45000), '45s');
  assert.equal(fmtShort(38 * 60e3 + 5000), '38m');
  assert.equal(fmtShort(71 * 60e3), '1h 11m');
});

test('buildTree keeps only the root and its descendants, ordered by start, and survives cycles', () => {
  const rows = buildTree([
    th('r', null, 'root', 'running', 30), th('b', 'r', 'second', 'running', 10), th('a', 'r', 'first', 'running', 20),
    th('a1', 'a', 'leaf', 'completed', 15), th('x', null, 'unrelated', 'running', 5), th('y', 'x', 'child', 'running', 5),
  ], 'r');
  assert.deepEqual(rows.map(r => [r.t.threadId, r.depth]), [['r', 0], ['a', 1], ['a1', 2], ['b', 1]]);
  assert.throws(() => buildTree([th('x', null, 'x', 'running', 1)], 'r'), /not in snapshot/);
  assert.equal(buildTree([th('r', null, 'root', 'running', 3), th('a', 'r', 'a', 'running', 2), th('r2', 'a', 'loop', 'running', 1, { threadId: 'a' })], 'r').length, 2);
});

test('safeHref keeps http(s) and t3-thread links only', () => {
  assert.equal(safeHref('https://github.com/example-org/app/pull/1'), 'https://github.com/example-org/app/pull/1');
  assert.equal(safeHref('t3-thread://thread/abc'), 't3-thread://thread/abc');
  for (const bad of ['javascript:alert(1)', 'JAVASCRIPT:x', 'data:text/html,x', '//evil', '#x', 'https://a b', 'https://x"onmouseover=1', null, undefined, ''])
    assert.equal(safeHref(bad), null, String(bad));
});

// ---------- model render ----------

const full = () => ({ ...green(), needsYou: [{ kind: 'review', title: 'Review PR', href: 'https://github.com/example-org/app/pull/2' }],
  where: [{ label: 'a', stage: 'local' }, { label: 'b', stage: 'main' }], drift: { added: ['x'] },
  objectives: [...green().objectives, { id: 'c', title: 'Gamma', status: 'running' }], recent: [{ ts: NOW, title: 'e' }] });

test('render: model shows every section collapsed, in mockup order', async t => {
  const sample = new URL('../../../docs/dashboard-sample.json', import.meta.url);
  let m = full();
  try { m = JSON.parse(await readFile(sample, 'utf8')); } catch { t.diagnostic('docs sample not here; using a built-in model'); }
  const r = render(m);
  const order = ['class="hero"', 'class="pipe"', 'id="where"', 'class="strip"', 'class="lbls"', 'id="you"', 'id="asked"', 'id="team"', 'id="recent"'].map(s => r.html.indexOf(s));
  for (const i of order) assert.ok(i > 0);
  assert.deepEqual([...order].sort((a, b) => a - b), order);
  assert.doesNotMatch(r.html, /<details[^>]* open/);
  assert.match(renderModel(m, { open: true }).html, /<details open id="team"/);
  assert.equal(r.done, false);
  assert.ok(r.height >= 300 && r.height <= 360, String(r.height));
  assert.deepEqual(Object.keys(render(full())).filter(k => k === 'html').length, 1);
  for (const id of ['id="you"', 'id="asked"', 'class="pipe"', 'class="strip"']) assert.ok(render(full()).html.includes(id), id);
  assert.match(r.html, /<script>/); // click handlers
  assert.doesNotMatch(r.html, /data-live|http-equiv/); // T3 cards stay static
});

test('render: ring, counts, PR chip and flag are computed from the model', () => {
  const m = green();
  m.objectives.push({ id: 'c', title: 'Gamma', status: 'running' }, { id: 'd', title: 'Delta', status: 'blocked' });
  m.team.push({ threadId: 'l2', title: 'Lead 2', status: 'running', round: 2, createdAt: at(20) });
  m.prs.push({ number: 2, url: 'https://github.com/example-org/app/pull/2', state: 'open', ci: 'running' });
  m.needsYou = [{ kind: 'approve', title: 'Approve merge', href: 'https://github.com/example-org/app/pull/2' }];
  const { html } = render(m);
  assert.match(html, /<span>1\/3<\/span>/); // dropped objective is not counted
  assert.match(html, /conic-gradient\(var\(--ok\) 33%/);
  assert.match(html, /data-f="run"><span class="d run"><\/span><b>1<\/b> running/);
  assert.match(html, /data-f="ok"><span class="d ok"><\/span><b>2<\/b> done/);
  assert.match(html, /href="https:\/\/github.com\/example-org\/app\/pull\/2"[^>]*>1 PR ◐ ↗/);
  assert.match(html, /1 merged/);
  assert.match(html, /data-open="you"[^>]*>⚑ 1/);
  assert.match(html, /data-open="recent"/);
  assert.match(html, /data-open="asked"/);
  assert.match(html, /⏱ <b>1h 00m<\/b>/);
  assert.match(html, /<span class="chip">r2<\/span>/);
  const s = stats(normalize(m, NOW));
  assert.deepEqual([s.ring.done, s.ring.total, s.openCount, s.mergedCount], [1, 3, 1, 1]);
});

test('render: pipeline counts per stage, stops open their rows, rows use stage dots', () => {
  const m = green();
  m.where = [{ label: 'loc', stage: 'local' }, { label: 'f1', stage: 'feature', href: 'https://github.com/example-org/app/tree/f1', branch: 'f1' }, { label: 'f2', stage: 'feat' }, { label: 'm', stage: 'main' }, { label: 'junk', stage: 'nowhere' }];
  const { html } = render(m);
  assert.match(html, /data-open="w-1"[^>]*><i class="dot feat"><\/i><span class="nm">Feature<\/span><span class="ct">2<\/span>/);
  assert.match(html, /disabled title="Staging"><i class="dot stg"><\/i><span class="nm">Staging<\/span><span class="ct">–/);
  assert.match(html, /<a class="row" href="https:\/\/github.com\/example-org\/app\/tree\/f1"[^>]* id="w-1"><i class="dot feat">/);
  assert.doesNotMatch(html, /junk/);
});

test('render: drift chips, objective links and team stats', () => {
  const m = green();
  m.drift = { added: ['extra work'], dropped: [{ title: 'old ask', href: 't3-thread://thread/r' }] };
  m.objectives[0].links = [{ kind: 'thread', label: 'L1', href: 't3-thread://thread/l1' }, { kind: 'branch', label: 'feat/a' }, { kind: 'ci', label: 'CI', href: 'https://ci.example/1', state: 'fail' }];
  Object.assign(m.team[0], { rounds: [6, 8, 9], commits: 4, tests: '12 ✓', model: 'claude-sonnet-5-5', openFindings: '1 minor', doing: 'fix', href: 't3-thread://thread/l1', branch: 'feat/a' });
  const { html } = render(m);
  assert.match(html, /<span class="chip x" title="done but not asked">\+1<\/span>/);
  assert.match(html, /<span class="chip bad" title="asked but dropped or blocked">−1<\/span>/);
  assert.match(html, /＋ extra work/);
  assert.match(html, /href="t3-thread:\/\/thread\/r"[^>]*>− old ask/);
  assert.match(html, /<a class="chip" href="t3-thread:\/\/thread\/l1">L1 →<\/a>/); // T3 links open in place
  assert.match(html, /<span class="br">feat\/a<\/span>/);
  assert.match(html, /chip bad" href="https:\/\/ci.example\/1" target="_blank"/);
  assert.match(html, /<small>Rounds<\/small><div class="spark">(<i[^>]*><\/i>){3}/);
  assert.match(html, /class="g" style="height:14px"/);
  for (const s of ['Commits', 'Tests', 'Model', 'Open', 'Doing']) assert.match(html, new RegExp(`<small>${s}</small>`));
  assert.match(html, /sonnet-5-5/);
});

test('render: escapes all text and drops unsafe hrefs', () => {
  const m = green();
  m.title = '<img src=x onerror=alert(1)>';
  m.objectives[0].title = '"><script>alert(2)</script>';
  m.needsYou = [{ title: 'click <b>me</b>', href: 'javascript:alert(3)' }];
  m.recent = [{ ts: NOW, title: "it's & done", href: 'data:text/html,x' }];
  m.team[0].href = 'javascript:alert(4)';
  const { html } = render(m);
  assert.doesNotMatch(html, /<img src=x|<script>alert|javascript:|data:text/);
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.match(html, /it&#39;s &amp; done/);
  assert.match(html, /<span class="row"><span class="ic">⚑<\/span><span class="t">click &lt;b&gt;me&lt;\/b&gt;/);
});

test('render: L2 rows fold to the last three finished plus a count, live ones always show', () => {
  const m = green();
  m.team[0].children = [1, 2, 3, 4, 5].map(i => ({ threadId: `c${i}`, title: `Critic round ${i}`, status: 'done', score: i + 4 }))
    .concat({ threadId: 'w', title: 'Builder live', status: 'running' });
  const { html } = render(m);
  assert.match(html, /2 earlier done/);
  assert.doesNotMatch(html, /Critic round 2</);
  assert.match(html, /Critic round 5/);
  assert.match(html, /data-s="run"><span class="d run"><\/span><span class="t">Builder live/);
  assert.match(html, /1 L1 · 6 L2/);
});

test('render: final card says Done, standalone extras only when live', () => {
  const m = { ...green(), final: true };
  const fin = render(m, { standalone: true });
  assert.equal(fin.done, true);
  assert.match(fin.html, /✓ Done/);
  assert.doesNotMatch(fin.html, /data-live|http-equiv/);
  const live = render({ ...green(), team: [{ threadId: 'x', title: 'x', status: 'running', createdAt: at(3) }] }, { standalone: true });
  assert.match(live.html, /http-equiv="refresh" content="30"/);
  assert.match(live.html, /data-live/);
  assert.match(live.html, /prefers-color-scheme:dark/);
  assert.match(live.html, /--background:#ffffff/);
  assert.doesNotMatch(render(green()).html, /--background:#/);
  assert.doesNotMatch(render(green(), { standalone: true, noRefresh: true }).html, /http-equiv/);
  assert.doesNotMatch(render(green()).html, /100vh|height:100%|body\{[^}]*background/);
});

test('render: empty model still draws a card', () => {
  const r = render({ title: 'Nothing yet', now: NOW, team: [] });
  assert.match(r.html, /no agents yet/);
  assert.match(r.html, /<span>–<\/span>/);
  assert.doesNotMatch(r.html, /class="pipe"|class="strip"|id="you"|id="asked"/);
  assert.doesNotMatch(r.html, /NaN|undefined/);
});

// ---------- end condition + cadence ----------

test('end: all green ends; each open condition keeps it going', () => {
  assert.deepEqual(ev(green()), { end: true, why: [], cadenceMs: 0 });
  const cases = [
    [m => { m.objectives[0].status = 'running'; }, /asked open/, CADENCE_IDLE],
    [m => { m.objectives[0].status = 'blocked'; }, /asked open/, CADENCE_IDLE],
    [m => { m.objectives[0].status = 'todo'; }, /asked open/, CADENCE_IDLE],
    [m => { m.where[0].stage = 'feature'; }, /not on main/, CADENCE_IDLE],
    [m => { m.where[0].stage = 'local'; }, /not on main/, CADENCE_IDLE],
    [m => { m.team[0].status = 'running'; }, /agents active/, CADENCE_ACTIVE],
    [m => { m.team[0].children[0].status = 'waiting'; m.team[0].children[0].round = 1; }, /review round open/, CADENCE_ACTIVE],
    [m => { m.prs[0].state = 'open'; m.prs[0].ci = 'running'; }, /CI running/, CADENCE_ACTIVE],
    [m => { m.prs[0].state = 'open'; m.prs[0].ci = 'pass'; }, /PR open/, CADENCE_IDLE],
  ];
  for (const [mut, re, cad] of cases) {
    const m = green(); mut(m);
    const r = ev(m);
    assert.equal(r.end, false, String(re));
    assert.match(r.why.join(','), re);
    assert.equal(r.cadenceMs, cad, String(re));
  }
});

test('end: settled local work and closed PR branches do not block; user-only items keep it at 60 min', () => {
  const m = green();
  m.where.push({ label: 'skill files', stage: 'local', settled: true }, { label: 'old', stage: 'feature', closed: true });
  assert.equal(ev(m).end, true);
  m.needsYou = [{ title: 'Approve the release', kind: 'approve' }];
  assert.deepEqual(ev(m), { end: false, why: ['1 need you'], cadenceMs: CADENCE_IDLE });
});

// ---------- v1 snapshot compatibility ----------

test('v1 snapshot converts to a model: team from threads, PR chips, since, dashboard thread hidden', () => {
  const threads = [
    th('r', null, 'Root <task>', 'running', 600, { pullRequests: [{ number: 3, state: 'merged', url: 'https://github.com/example-org/app/pull/3' }] }),
    th('old', 'r', 'old request', 'completed', 500),
    th('a', 'r', 'Lead A', 'running', 20, { link: 't3-thread://thread/a' }),
    th('c', 'a', 'Critic round 2 · 8/10', 'completed', 10),
    th('d', 'r', '📊 task dashboard', 'running', 19),
  ];
  const r = render(snap(threads, { since: at(25) }));
  assert.equal(r.rows, 2);
  assert.doesNotMatch(r.html, /old request|📊/);
  assert.match(r.html, /Root &lt;task&gt;/);
  assert.match(r.html, /⏱ <b>25m 00s<\/b>/);
  assert.match(r.html, /href="t3-thread:\/\/thread\/a"/);
  assert.match(r.html, /8\/10/);
  assert.match(r.html, /1 merged/);
  assert.equal(r.done, false);
  assert.equal(fromSnapshot(snap(threads)).legacy, true);
});

test('v1 snapshot: finished tree is final; failures say Ended; pending lead is not done', () => {
  const done = render(snap([th('r', null, 'root', 'completed', 30), th('a', 'r', 'a', 'completed', 20)]));
  assert.equal(done.done, true);
  assert.match(done.html, /✓ Done/);
  const failed = render(snap([th('r', null, 'root', 'completed', 30), th('a', 'r', 'a', 'failed', 20)]));
  assert.equal(failed.done, true);
  assert.match(failed.html, />Ended</);
  assert.match(failed.html, /<b>1<\/b> failed/);
  assert.equal(render(snap([th('r', null, 'root', 'completed', 9, { pendingBackgroundTasks: [{ taskId: 'a' }] })])).done, false);
  // an open PR known only from thread metadata does not keep a v1 card alive
  assert.equal(render(snap([th('r', null, 'root', 'completed', 9, { pullRequestCount: 2, openPullRequestCount: 1 })])).done, true);
});

test('bad input cannot inject script or print NaN', () => {
  const r = render({ rootThreadId: 'r', now: '0;alert(1)//', threads: [{ threadId: 'r', title: 'root', status: 'running' }] });
  assert.doesNotMatch(r.html, /alert\(1\)/);
  assert.doesNotMatch(r.html, /NaN/);
});

// ---------- state helpers ----------

test('changed: reports new and moved threads in scope only, and logs starts and finishes', () => {
  const s = emptyState();
  const list = [th('r', null, 'root', 'running', 90), th('a', 'r', 'Lead', 'running', 20, { link: 't3-thread://thread/a', extra: 'dropped' }),
    th('old', 'r', 'old', 'completed', 80), th('x', null, 'other', 'running', 5), th('d', 'r', '📊 dash', 'running', 10)];
  const r1 = changed(s, { threads: list }, { root: 'r', since: at(30), title: 'T' });
  assert.deepEqual(noKnown(r1), { changed: ['r', 'a'], fresh: ['a'], root: true, branches: [] });
  assert.deepEqual(Object.keys(s.threads).sort(), ['a', 'r']);
  assert.equal(s.threads.a.extra, undefined); // only list metadata is kept
  assert.equal(s.model.recent.at(-1).title, '▶ Lead');
  assert.deepEqual(noKnown(changed(s, list)), { changed: [], fresh: [], root: false, branches: [] });
  mergePatch(s, { where: [{ id: 'f', branch: 'feat/f', stage: 'feature' }, { id: 'm', branch: 'feat/m', stage: 'main' }, { id: 's', branch: 'loc', stage: 'local', settled: true }] });
  const moved = list.map(t => (t.threadId === 'a' ? { ...t, status: 'completed', title: 'Lead', updatedAt: at(1) } : t));
  assert.deepEqual(noKnown(changed(s, moved)), { changed: ['a'], fresh: [], root: false, branches: ['feat/f'] });
  assert.equal(s.model.recent.at(-1).title, '✓ Lead');
  assert.equal(s.model.recent.at(-1).href, 't3-thread://thread/a');
  // a child of a known thread arriving alone is still in scope
  assert.deepEqual(changed(s, [th('a1', 'a', 'Critic round 1', 'running', 2)]).fresh, ['a1']);
});

test('changed prints known ids; merge reuses them, removes with _remove and never duplicates', () => {
  const s = emptyState();
  changed(s, [th('r', null, 'root', 'running', 40)], { root: 'r', since: at(45), title: 'T' });
  mergePatch(s, { objectives: [{ id: 'fix-links', title: 'Fix links', status: 'running' }, { title: 'Add Tests', status: 'todo' }],
    needsYou: [{ id: 'merge-1', kind: 'merge', title: 'Merge #1' }], drift: { added: [{ title: 'Extra docs' }], dropped: ['Old idea'] } });
  const k = changed(s, [th('r', null, 'root', 'running', 40, { updatedAt: at(1) })]).known;
  assert.deepEqual(k, {
    objectives: [{ id: 'fix-links', title: 'Fix links', status: 'running' }, { id: 'add-tests', title: 'Add Tests', status: 'todo' }],
    needsYou: [{ id: 'merge-1', title: 'Merge #1' }],
    drift: { added: [{ id: 'extra-docs', title: 'Extra docs' }], dropped: [{ id: 'old-idea', title: 'Old idea' }] },
  });
  assert.deepEqual(known(s), k);
  // a fresh session reuses ids (reworded titles update in place), a title-only repeat matches by title
  mergePatch(s, { objectives: [{ id: 'fix-links', title: 'Fix all thread links', status: 'done' }, { title: 'add tests', status: 'running' }],
    needsYou: [{ title: 'Merge #1' }], drift: { added: [{ id: 'extra-docs', title: 'More docs' }, { title: 'Extra docs' }] } });
  assert.deepEqual(s.model.objectives.map(o => [o.id, o.title, o.status]), [['fix-links', 'Fix all thread links', 'done'], ['add-tests', 'add tests', 'running']]);
  assert.equal(s.model.needsYou.length, 1);
  assert.deepEqual(s.model.drift.added.map(d => [d.id, d.title]), [['extra-docs', 'More docs'], ['extra-docs-2', 'Extra docs']]);
  // _remove by id for objectives, needsYou and drift; by title as a fallback
  mergePatch(s, { objectives: [{ id: 'add-tests', _remove: true }], needsYou: [{ id: 'merge-1', _remove: true }],
    drift: { added: [{ id: 'extra-docs-2', _remove: true }], dropped: [{ title: 'Old idea', _remove: true }] } });
  assert.deepEqual(s.model.objectives.map(o => o.id), ['fix-links']);
  assert.deepEqual([s.model.needsYou, s.model.drift.added.map(d => d.id), s.model.drift.dropped], [[], ['extra-docs'], []]);
  // no running copy left behind, so the end condition is not blocked by a duplicate
  const r = renderState(s, { now: NOW });
  assert.ok(!r.why.includes('1 asked open'));
});

test('a thread waiting for input is user-pending: auto Needs-you row, 60 min cadence, removed when answered', () => {
  const s = emptyState();
  const link = MD('Lead · ask', 't3-thread://v2/abc/thread:a');
  changed(s, [th('r', null, 'root', 'completed', 40, { pendingBackgroundTasks: [{ taskId: 'a' }] }), th('a', 'r', 'Lead', 'waiting', 30, { link, waitingForInput: true })],
    { root: 'r', since: at(45), title: 'T' });
  assert.equal(s.threads.a.waitingForInput, true);
  let r = renderState(s, { now: NOW });
  assert.deepEqual([r.end, r.cadenceMs], [false, CADENCE_IDLE]);
  assert.ok(r.why.includes('1 need you'));
  assert.match(r.html, /<a class="row" href="t3-thread:\/\/v2\/abc\/thread:a">.*Reply to Lead/);
  assert.deepEqual(known(s).needsYou, [{ id: 'input:a', title: 'Reply to Lead' }]);
  // the watcher adding the same id does not duplicate it
  mergePatch(s, { needsYou: [{ id: 'input:a', kind: 'approve', title: 'Approve plan', href: link }] });
  assert.equal(normalize({ ...s.model, rootThreadId: 'r', threads: Object.values(s.threads) }, NOW).needsYou.length, 1);
  // something else running keeps the 15 min cadence
  changed(s, [th('b', 'r', 'Other', 'running', 5)]);
  assert.equal(renderState(s, { now: NOW }).cadenceMs, CADENCE_ACTIVE);
  // answered: the row goes away, also the copy the watcher stored
  changed(s, [th('a', 'r', 'Lead', 'running', 30, { link, waitingForInput: false, updatedAt: at(1) }), th('b', 'r', 'Other', 'completed', 5, { updatedAt: at(1) })]);
  r = renderState(s, { now: NOW });
  assert.ok(!r.why.some(w => w.includes('need you')));
  assert.equal(r.cadenceMs, CADENCE_ACTIVE);
});

test('merge: keyed deep merge, removal, drift union, recent dedupe, team children flattened', () => {
  const s = emptyState();
  mergePatch(s, { rootThreadId: 'r', title: 'T', since: at(30), objectives: [{ id: 'a', title: 'A', status: 'running', links: [{ kind: 'thread', label: 'x' }] }],
    needsYou: [{ id: 'n1', title: 'Approve' }, { title: 'Login' }], drift: { added: ['x'] }, recent: [{ ts: NOW, title: 'e' }],
    team: [{ threadId: 'l1', commits: 2, children: [{ threadId: 'c1', score: 7 }] }], pipeline: { feature: [{ id: 'b', label: 'feat/b' }] } });
  mergePatch(s, { objectives: [{ id: 'a', status: 'done' }, { id: 'b', title: 'B' }], needsYou: [{ id: 'n1', _remove: true }],
    drift: { added: ['x', 'y'], dropped: [{ title: 'z' }] }, recent: [{ ts: NOW, title: 'e' }, { ts: NOW + 1, title: 'f' }],
    team: [{ threadId: 'l1', tests: '9 ✓' }], where: [{ id: 'b', stage: 'main' }], prs: [{ number: 5, state: 'open' }], final: false });
  assert.deepEqual([s.rootThreadId, s.title], ['r', 'T']);
  assert.deepEqual(s.model.objectives.map(o => [o.id, o.status ?? null]), [['a', 'done'], ['b', null]]);
  assert.equal(s.model.objectives[0].links.length, 1);
  assert.deepEqual(s.model.needsYou.map(n => n.title), ['Login']);
  assert.deepEqual(s.model.drift.added.map(d => d.title), ['x', 'y']);
  assert.deepEqual(s.model.drift.dropped.map(d => d.title), ['z']);
  assert.deepEqual(s.model.recent.map(e => e.title), ['e', 'f']);
  assert.deepEqual(s.model.team.map(t => [t.threadId, t.commits, t.tests, t.score]), [['l1', 2, '9 ✓', undefined], ['c1', undefined, undefined, 7]]);
  assert.equal(s.model.where[0].stage, 'main');
  assert.equal(s.model.prs[0].number, 5);
});

test('renderState: team from threads plus facts; two end ticks in a row make it final', () => {
  const s = emptyState();
  changed(s, [th('r', null, 'root', 'completed', 40), th('a', 'r', 'Lead', 'running', 30), th('c', 'a', 'Critic round 1 · 7/10', 'completed', 20), th('c2', 'a', 'Critic round 2 · 9/10', 'completed', 10)], { root: 'r', since: at(45), title: 'T' });
  mergePatch(s, { team: [{ threadId: 'a', commits: 3, stage: 'feature' }], objectives: [{ id: 'o', title: 'O', status: 'running' }] });
  let r = renderState(s, { now: NOW });
  assert.deepEqual([r.done, r.end, r.cadenceMs, r.cadenceChanged], [false, false, CADENCE_ACTIVE, true]);
  assert.match(r.html, /<small>Commits<\/small><b>3<\/b>/);
  assert.match(r.html, /class="g" style="height:14px"/); // rounds sparkline from critic titles
  assert.match(r.html, /<span class="chip mg">9\/10<\/span>/);
  changed(s, [th('a', 'r', 'Lead', 'completed', 30, { updatedAt: at(1) })]);
  mergePatch(s, { objectives: [{ id: 'o', status: 'done' }] });
  r = renderState(s, { now: NOW });
  assert.deepEqual([r.end, r.done, s.endTicks, r.cadenceMs, r.cadenceChanged], [true, false, 1, CADENCE_CONFIRM, true]); // re-check soon
  r = renderState(s, { now: NOW });
  assert.deepEqual([r.end, r.done, r.cadenceMs, r.cadenceChanged], [true, true, 0, true]);
  assert.match(r.html, /✓ Done/);
  mergePatch(s, { needsYou: [{ title: 'Merge #9' }] });
  r = renderState(s, { now: NOW });
  assert.deepEqual([r.end, r.done, s.endTicks, r.cadenceMs], [false, false, 0, CADENCE_IDLE]);
});

test('a watcher fact status cannot override the thread status (idle fact on a running thread)', () => {
  const m = normalize(snap([th('r', null, 'root', 'running', 40), th('a', 'r', 'Lead', 'running', 30), th('b', 'r', 'Done lead', 'idle', 30)],
    { team: [{ threadId: 'a', status: 'idle', commits: 2 }, { threadId: 'b', status: 'running' }] }), NOW);
  assert.deepEqual(m.team.map(r => [r.threadId, r.status, r.commits]), [['a', 'running', 2], ['b', 'done', undefined]]);
});

test('renderState: PR watch and unwatch are listed until merge confirms them', () => {
  const s = emptyState();
  const [p1, p2] = ['https://github.com/example-org/app/pull/1', 'https://github.com/example-org/app/pull/2'];
  mergePatch(s, { title: 'T', objectives: [{ id: 'o', title: 'O', status: 'running' }],
    prs: [{ url: p1, state: 'open', ci: 'running' }, { url: p2, state: 'open' }, { url: 'javascript:x', state: 'open' }] });
  let r = renderState(s, { now: NOW });
  assert.deepEqual(r.watch, [p1, p2]);
  assert.deepEqual(renderState(s, { now: NOW }).watch, [p1, p2]); // not confirmed yet: listed again
  mergePatch(s, { watched: [p1] });
  assert.deepEqual(renderState(s, { now: NOW }).watch, [p2]);
  mergePatch(s, { watched: [p2] });
  assert.deepEqual(renderState(s, { now: NOW }).watch, []);
  mergePatch(s, { prs: [{ url: p1, state: 'merged', ci: 'pass' }] });
  r = renderState(s, { now: NOW });
  assert.deepEqual([r.watch, r.unwatch], [[], [p1]]);
  assert.deepEqual(renderState(s, { now: NOW }).unwatch, [p1]); // until confirmed
  mergePatch(s, { unwatched: [p1] });
  assert.deepEqual(renderState(s, { now: NOW }).unwatch, []);
  mergePatch(s, { final: true });
  r = renderState(s, { now: NOW });
  assert.deepEqual([r.done, r.unwatch], [true, [p2]]);
  mergePatch(s, { unwatched: [p2] });
  assert.deepEqual([renderState(s, { now: NOW }).unwatch, s.watched], [[], []]);
});

// ---------- thread links (t3_thread_list `link` is markdown) ----------

const MD = (title, url) => `[${title}](${url})`;

test('threadHref takes the url out of a markdown link or a bare url, sanitised', () => {
  assert.equal(threadHref(MD('Critic round 1 · 9/10', 't3-thread://v2/abc/thread:x')), 't3-thread://v2/abc/thread:x');
  assert.equal(threadHref(MD('L1: fix [C1] (links) & "quotes" <b>', 't3-thread://v2/abc/thread:delegated-task:command%3Amcp%3A1')), 't3-thread://v2/abc/thread:delegated-task:command%3Amcp%3A1');
  assert.equal(threadHref(MD('a](b) c', 't3-thread://v2/abc/thread:y')), 't3-thread://v2/abc/thread:y');
  assert.equal(threadHref('t3-thread://v2/abc/thread:z'), 't3-thread://v2/abc/thread:z');
  assert.equal(threadHref(MD('PR', 'https://github.com/example-org/app/pull/1')), 'https://github.com/example-org/app/pull/1');
  assert.equal(threadHref(MD('x', 'javascript:alert(1)')), null);
  assert.equal(threadHref(MD('x', 'javascript:alert')), null);
  assert.equal(threadHref('javascript:alert(1)'), null);
  assert.equal(threadHref(MD('x', 'file:///etc/passwd')), null);
  assert.equal(threadHref('[no url]'), null);
  assert.equal(threadHref(null), null);
});

test('markdown thread links become clickable everywhere: team, children, recent, objectives, needsYou, drift', () => {
  const s = emptyState();
  const L = id => MD(`Critic round 1 · 9/10 [${id}] (x) & <y>`, `t3-thread://v2/abc/thread:${id}`);
  changed(s, [th('r', null, 'root', 'running', 40, { link: L('r') }), th('a', 'r', 'Lead [one]', 'running', 30, { link: L('a') }),
    th('c', 'a', 'Critic round 1 · 9/10', 'completed', 20, { link: L('c') }), th('j', 'r', 'Evil', 'running', 10, { link: MD('x', 'javascript:alert(1)') })],
  { root: 'r', since: at(45), title: 'T' });
  assert.equal(s.threads.a.link, 't3-thread://v2/abc/thread:a'); // stored as a bare url
  assert.equal(s.threads.j.link, undefined);
  assert.equal(s.model.recent.find(e => e.title === '▶ Lead [one]').href, 't3-thread://v2/abc/thread:a');
  mergePatch(s, {
    objectives: [{ id: 'o', title: 'O', status: 'running', links: [{ kind: 'thread', label: 'L1', href: L('a') }] }],
    needsYou: [{ id: 'n', kind: 'approve', title: 'Approve', href: L('n') }], drift: { added: [{ title: 'extra', href: L('d') }] },
    recent: [{ ts: NOW, title: 'note', href: L('e') }], team: [{ threadId: 'a', href: L('a') }],
  });
  const { html } = renderState(s, { now: NOW, open: true });
  for (const id of ['a', 'c', 'n', 'd', 'e']) assert.ok(html.includes(`href="t3-thread://v2/abc/thread:${id}"`), id);
  assert.ok(!html.includes('javascript:'));
  assert.ok(!html.includes('](')); // no raw markdown in an href
});

// ---------- stages ----------

const git = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' } });
async function repoPair(t) {
  const d = await tmp(t);
  const origin = join(d, 'origin.git'), work = join(d, 'work');
  git(d, 'init', '-q', '--bare', '-b', 'main', origin);
  git(d, 'clone', '-q', origin, work);
  git(work, 'checkout', '-q', '-b', 'main');
  const commit = async (f, msg) => { await writeFile(join(work, f), msg); git(work, 'add', f); git(work, 'commit', '-q', '-m', msg); };
  await commit('a.txt', 'base');
  git(work, 'push', '-q', '-u', 'origin', 'main');
  git(work, 'remote', 'set-head', 'origin', 'main');
  return { d, work, commit };
}

test('stages: local, feature, staging and main from a temp repo', async t => {
  const { work, commit } = await repoPair(t);
  git(work, 'checkout', '-q', '-b', 'merged'); await commit('m.txt', 'merged work');
  git(work, 'push', '-q', '-u', 'origin', 'merged'); git(work, 'checkout', '-q', 'main'); git(work, 'merge', '-q', '--ff-only', 'merged'); git(work, 'push', '-q', 'origin', 'main');
  git(work, 'checkout', '-q', '-b', 'staging'); git(work, 'push', '-q', '-u', 'origin', 'staging');
  git(work, 'checkout', '-q', '-b', 'stg-work'); await commit('s.txt', 'stg work'); git(work, 'push', '-q', '-u', 'origin', 'stg-work');
  git(work, 'checkout', '-q', 'staging'); git(work, 'merge', '-q', '--ff-only', 'stg-work'); git(work, 'push', '-q', 'origin', 'staging');
  git(work, 'checkout', '-q', 'main'); git(work, 'checkout', '-q', '-b', 'pushed'); await commit('p.txt', 'pushed'); git(work, 'push', '-q', '-u', 'origin', 'pushed');
  git(work, 'checkout', '-q', 'main'); git(work, 'checkout', '-q', '-b', 'unpushed'); await commit('u.txt', 'unpushed');
  git(work, 'checkout', '-q', 'main'); git(work, 'checkout', '-q', '-b', 'dirty'); await writeFile(join(work, 'a.txt'), 'edited');
  const r = stages(work, ['merged', 'stg-work', 'pushed', 'unpushed', 'dirty', 'ghost'], { gh: false });
  const by = Object.fromEntries(r.branches.map(b => [b.branch, b]));
  assert.deepEqual([r.main, r.staging], ['main', 'staging']);
  assert.equal(by.merged.stage, 'main');
  assert.equal(by['stg-work'].stage, 'staging');
  assert.deepEqual([by.pushed.stage, by.pushed.pushed, by.pushed.commits], ['feature', true, 1]);
  assert.deepEqual([by.unpushed.stage, by.unpushed.ahead], ['local', 1]);
  assert.deepEqual([by.dirty.stage, by.dirty.dirty], ['local', true]);
  assert.deepEqual([by.ghost.exists, by.ghost.stage, by.ghost.gone], [false, null, true]);
  assert.equal(r.where.filter(w => w.stage).length, 5);
  assert.deepEqual(r.where.find(w => w.branch === 'ghost'), { id: 'work:ghost', branch: 'ghost', _remove: true });
  assert.ok(r.where.every(w => !w.href)); // no GitHub remote, no links
  assert.throws(() => stages(join(work, '..'), ['x'], { gh: false }), /not a git repo/);
});

test('stages: squash merges count as Main, a new empty branch is Local, a deleted remote with a merged PR is Main', async t => {
  const { d, work, commit } = await repoPair(t);
  // squash-merged into main, never pushed
  git(work, 'checkout', '-q', '-b', 'sq'); await commit('q1.txt', 'one'); await commit('q2.txt', 'two');
  git(work, 'checkout', '-q', 'main'); git(work, 'merge', '-q', '--squash', 'sq'); git(work, 'commit', '-q', '-m', 'squash sq');
  // squash-merged, then main changed the same file again (merge-tree conflicts; patch-id still matches)
  git(work, 'checkout', '-q', '-b', 'sq2'); await commit('a.txt', 'v2');
  git(work, 'checkout', '-q', 'main'); git(work, 'merge', '-q', '--squash', 'sq2'); git(work, 'commit', '-q', '-m', 'squash sq2');
  await commit('a.txt', 'v3');
  // pushed, squash-merged, remote branch deleted, local still "ahead"
  git(work, 'checkout', '-q', '-b', 'gone'); await commit('g.txt', 'gone'); git(work, 'push', '-q', '-u', 'origin', 'gone');
  git(work, 'checkout', '-q', 'main'); git(work, 'merge', '-q', '--squash', 'gone'); git(work, 'commit', '-q', '-m', 'squash gone');
  git(work, 'push', '-q', 'origin', 'main'); git(work, 'push', '-q', 'origin', '--delete', 'gone');
  // brand-new branch with no commits; real unmerged work stays Local
  git(work, 'branch', 'fresh'); git(work, 'checkout', '-q', '-b', 'wip'); await commit('w.txt', 'wip'); git(work, 'checkout', '-q', 'main');
  const r = stages(work, ['sq', 'sq2', 'gone', 'fresh', 'wip'], { gh: false });
  const by = Object.fromEntries(r.branches.map(b => [b.branch, b.stage]));
  assert.deepEqual(by, { sq: 'main', sq2: 'main', gone: 'main', fresh: 'local', wip: 'local' });
  // with gh: a merged PR and no remote ref wins over Local, even when content checks would not
  git(work, 'checkout', '-q', '-b', 'pr-gone'); await commit('x.txt', 'x'); git(work, 'push', '-q', '-u', 'origin', 'pr-gone');
  git(work, 'push', '-q', 'origin', '--delete', 'pr-gone'); git(work, 'checkout', '-q', 'main');
  const bin = join(d, 'bin');
  execFileSync('mkdir', ['-p', bin]);
  await writeFile(join(bin, 'gh'), `#!/bin/sh\necho '${JSON.stringify([{ number: 3, url: 'https://github.com/example-org/app/pull/3', state: 'MERGED', baseRefName: 'main', headRefName: 'pr-gone' }])}'\n`);
  await chmod(join(bin, 'gh'), 0o755);
  const out = json(spawnSync(process.execPath, [script, 'stages', '--repo', work, '--branches', 'pr-gone'], { encoding: 'utf8', env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } }));
  assert.equal(out.branches[0].stage, 'main');
  assert.ok(out.branches[0].ahead > 0);
});

test('stages: never-pushed branches merged locally (fast-forward or --no-ff) are Main; a deleted branch is removed', async t => {
  const { work, commit } = await repoPair(t);
  git(work, 'checkout', '-q', '-b', 'ff'); await commit('f.txt', 'ff');
  git(work, 'checkout', '-q', 'main'); git(work, 'merge', '-q', '--ff-only', 'ff');
  git(work, 'checkout', '-q', '-b', 'noff'); await commit('n.txt', 'noff');
  git(work, 'checkout', '-q', 'main'); git(work, 'merge', '-q', '--no-ff', '-m', 'merge noff', 'noff');
  git(work, 'checkout', '-q', '-b', 'del'); await commit('d.txt', 'del');
  git(work, 'checkout', '-q', 'main'); git(work, 'merge', '-q', '--no-ff', '-m', 'merge del', 'del');
  git(work, 'branch', 'fresh'); // created after the merges, no commit of its own
  const s = emptyState();
  mergePatch(s, { where: stages(work, ['ff', 'noff', 'del', 'fresh'], { gh: false }).where });
  assert.deepEqual(s.model.where.map(w => [w.branch, w.stage]), [['ff', 'main'], ['noff', 'main'], ['del', 'main'], ['fresh', 'local']]);
  git(work, 'branch', '-q', '-d', 'del');
  const r = stages(work, ['del', 'fresh'], { gh: false });
  assert.deepEqual(r.branches.map(b => [b.branch, b.stage, !!b.gone]), [['del', null, true], ['fresh', 'local', false]]);
  // the deleted branch's row leaves the board, so `changed` stops listing it
  mergePatch(s, { where: [{ id: 'work:del', branch: 'del', stage: 'local' }] });
  mergePatch(s, { where: r.where });
  // local main is still ahead of origin, so a repo-level main row keeps Push main for the gone branch
  assert.deepEqual(s.model.where.map(w => w.branch), ['ff', 'noff', 'fresh', 'main']);
  // ff and noff are Main only in the local main (unpushed), so they are re-checked too
  assert.deepEqual(changed(s, []).branches, ['work:ff', 'work:noff', 'work:fresh', 'work:main']);
  mergePatch(s, { where: [{ id: 'work:fresh', settled: true }] }); // local-only work meant to stay
  assert.deepEqual(changed(s, []).branches, ['work:ff', 'work:noff', 'work:main']);
});

test('stages: a branch that only synced to main or had its commit reset away stays Local; an amended commit merged is Main', async t => {
  const { work, commit } = await repoPair(t);
  for (const b of ['ffsync', 'rbsync', 'rst']) git(work, 'branch', b);
  await commit('m1.txt', 'main moves on');
  git(work, 'checkout', '-q', 'ffsync'); git(work, 'merge', '-q', 'main'); // fast-forward sync
  git(work, 'checkout', '-q', 'rbsync'); git(work, 'rebase', '-q', 'main'); // rebase sync
  git(work, 'checkout', '-q', 'rst'); await commit('r.txt', 'undone'); git(work, 'reset', '-q', '--hard', 'HEAD~1');
  git(work, 'merge', '-q', 'main');
  git(work, 'checkout', '-q', 'main'); git(work, 'checkout', '-q', '-b', 'amend'); await commit('x.txt', 'first');
  await writeFile(join(work, 'x.txt'), 'second'); git(work, 'commit', '-q', '-a', '--amend', '-m', 'amended');
  git(work, 'checkout', '-q', 'main'); git(work, 'merge', '-q', '--ff-only', 'amend');
  const by = Object.fromEntries(stages(work, ['ffsync', 'rbsync', 'rst', 'amend'], { gh: false }).branches.map(b => [b.branch, b.stage]));
  assert.deepEqual(by, { ffsync: 'local', rbsync: 'local', rst: 'local', amend: 'main' });
});

test('stages: worktree branches from origin/main use their own tree; local-only Main rows ask for a push', async t => {
  const { d, work } = await repoPair(t);
  const wt = n => join(d, n);
  const wcommit = async (n, f) => { await writeFile(join(wt(n), f), n); git(wt(n), 'add', f); git(wt(n), 'commit', '-q', '-m', n); };
  for (const n of ['wt-new', 'wt-dirty', 'wt-done']) git(work, 'worktree', 'add', '-q', '-b', n, wt(n), 'origin/main');
  assert.equal(git(work, 'config', '--get', 'branch.wt-new.merge').trim(), 'refs/heads/main');
  await wcommit('wt-dirty', 'dw.txt'); await wcommit('wt-done', 'd.txt');
  git(work, 'merge', '-q', '--ff-only', 'wt-dirty'); git(work, 'merge', '-q', '--no-ff', '-m', 'merge wt-done', 'wt-done');
  await writeFile(join(wt('wt-dirty'), 'dw.txt'), 'edited');
  let r = stages(work, ['wt-new', 'wt-dirty', 'wt-done'], { gh: false });
  assert.deepEqual(r.branches.map(b => [b.branch, b.stage, b.dirty]), [['wt-new', 'local', false], ['wt-dirty', 'local', true], ['wt-done', 'main', false]]);
  assert.equal(r.where.find(w => w.branch === 'wt-done').unpushed, true);
  const s = emptyState();
  mergePatch(s, { where: r.where, needsYou: [{ id: 'push-main', title: 'Push main' }] });
  let needs = normalize(stateModelOf(s), NOW).needsYou;
  assert.deepEqual(needs.filter(n => n.id === 'push-main').length, 1); // not doubled
  git(work, 'push', '-q', 'origin', 'main');
  r = stages(work, ['wt-done'], { gh: false });
  assert.equal(r.where[0].unpushed, false);
  mergePatch(s, { where: r.where });
  needs = normalize(stateModelOf(s), NOW).needsYou;
  assert.equal(needs.some(n => n.id === 'push-main'), false);
  mergePatch(s, { needsYou: [{ id: 'push-main', _remove: true }] });
  mergePatch(s, { where: [{ id: 'x', label: 'y', stage: 'main', unpushed: true }] });
  needs = normalize(stateModelOf(s), NOW).needsYou;
  assert.deepEqual(needs.map(n => [n.id, n.title, n.auto]), [['push-main', 'Push main', true]]);
});

test('tick: after the user pushes main, the next tick clears unpushed and Push main, and the board can end', async t => {
  const { work, commit } = await repoPair(t);
  git(work, 'checkout', '-q', '-b', 'feat'); await commit('f.txt', 'feat');
  git(work, 'checkout', '-q', 'main'); git(work, 'merge', '-q', '--no-ff', '-m', 'merge feat', 'feat');
  const s = emptyState();
  changed(s, [th('r', null, 'root', 'completed', 40), th('a', 'r', 'Lead', 'completed', 30)], { root: 'r', since: at(45), title: 'T' });
  mergePatch(s, { objectives: [{ id: 'o', title: 'O', status: 'done' }] });
  // tick N: the lead's thread moved, so the watcher saw `feat` in its messages and ran stages
  mergePatch(s, { where: stages(work, ['feat'], { gh: false }).where });
  assert.deepEqual(s.model.where.map(w => [w.branch, w.stage, w.unpushed]), [['feat', 'main', true]]);
  let r = renderState(s, { now: NOW });
  assert.equal(r.end, false);
  assert.ok(normalize(stateModelOf(s), NOW).needsYou.some(n => n.id === 'push-main'));
  // the user pushes main; no thread changes, but `changed` still hands `feat` to stages
  git(work, 'push', '-q', 'origin', 'main');
  const c = changed(s, []);
  assert.deepEqual([c.changed, c.branches], [[], ['work:feat']]);
  mergePatch(s, { where: stages(work, c.branches, { gh: false }).where });
  assert.deepEqual(s.model.where.map(w => [w.branch, w.stage, w.unpushed]), [['feat', 'main', false]]);
  assert.equal(normalize(stateModelOf(s), NOW).needsYou.some(n => n.id === 'push-main'), false);
  assert.deepEqual(changed(s, []).branches, []); // nothing left to re-check
  r = renderState(s, { now: NOW });
  assert.deepEqual([r.end, r.done], [true, false]);
  r = renderState(s, { now: NOW });
  assert.deepEqual([r.end, r.done], [true, true]);
  // a closed unpushed row is not re-checked; a settled one is (settled does not hide Push main)
  mergePatch(s, { where: [{ id: 'x', branch: 'x', stage: 'main', unpushed: true, closed: true }, { id: 'y', branch: 'y', stage: 'main', unpushed: true, settled: true }] });
  assert.deepEqual(changed(s, []).branches, ['y']);
});

test('stages: a branch pushed or only on the remote at main tip, with no work, is Feature, never Main', async t => {
  const { work, commit } = await repoPair(t);
  git(work, 'switch', '-q', '-c', 'empty-pushed'); git(work, 'push', '-q', '-u', 'origin', 'empty-pushed'); // no commits yet
  git(work, 'switch', '-q', '-c', 'empty-dirty'); git(work, 'push', '-q', '-u', 'origin', 'empty-dirty');
  git(work, 'switch', '-q', 'main');
  git(work, 'push', '-q', 'origin', 'main:refs/heads/remote-only'); git(work, 'fetch', '-q', 'origin');
  // real work: pushed, then fast-forwarded into main and pushed
  git(work, 'switch', '-q', '-c', 'done-pushed'); await commit('dp.txt', 'dp'); git(work, 'push', '-q', '-u', 'origin', 'done-pushed');
  git(work, 'switch', '-q', 'main'); git(work, 'merge', '-q', '--ff-only', 'done-pushed'); git(work, 'push', '-q', 'origin', 'main');
  git(work, 'switch', '-q', 'empty-dirty'); await writeFile(join(work, 'a.txt'), 'edited');
  const by = Object.fromEntries(stages(work, ['empty-pushed', 'empty-dirty', 'remote-only', 'done-pushed'], { gh: false }).branches.map(b => [b.branch, b.stage]));
  assert.deepEqual(by, { 'empty-pushed': 'feature', 'empty-dirty': 'local', 'remote-only': 'feature', 'done-pushed': 'main' });
});

test('stages: work that landed and was then reset away still counts as Main', async t => {
  const { work, commit } = await repoPair(t);
  // squash-merged, later main edits the same file (content checks of each commit alone conflict), then the branch resets to main
  git(work, 'checkout', '-q', '-b', 'sqr'); await commit('a.txt', 'A'); await commit('a.txt', 'B');
  git(work, 'checkout', '-q', 'main'); git(work, 'merge', '-q', '--squash', 'sqr'); git(work, 'commit', '-q', '-m', 'squash sqr');
  await commit('a.txt', 'C');
  git(work, 'checkout', '-q', 'sqr'); git(work, 'reset', '-q', '--hard', 'main'); git(work, 'checkout', '-q', 'main');
  // commits A and B, reset to A, fast-forward main to A (B was dropped on purpose)
  git(work, 'checkout', '-q', '-b', 'ab'); await commit('ab.txt', 'A'); await commit('ab.txt', 'B');
  git(work, 'reset', '-q', '--hard', 'HEAD~1'); git(work, 'checkout', '-q', 'main'); git(work, 'merge', '-q', '--ff-only', 'ab');
  // a commit reset away unmerged, then a sync, stays Local (unchanged rule)
  git(work, 'checkout', '-q', '-b', 'drop'); await commit('dr.txt', 'dropped'); git(work, 'reset', '-q', '--hard', 'main'); git(work, 'checkout', '-q', 'main');
  const by = Object.fromEntries(stages(work, ['sqr', 'ab', 'drop'], { gh: false }).branches.map(b => [b.branch, b.stage]));
  assert.deepEqual(by, { sqr: 'main', ab: 'main', drop: 'local' });
});

test('stages: a tag named like a branch or like main does not change the stage', async t => {
  const { work, commit } = await repoPair(t);
  git(work, 'tag', 'amb'); // tag at main's tip
  git(work, 'checkout', '-q', '-b', 'amb'); await commit('amb.txt', 'amb work'); git(work, 'checkout', '-q', 'main');
  git(work, 'checkout', '-q', '-b', 'pamb'); await commit('pamb.txt', 'pushed amb'); git(work, 'push', '-q', '-u', 'origin', 'pamb');
  git(work, 'checkout', '-q', 'main'); git(work, 'tag', 'pamb'); git(work, 'tag', 'origin/pamb', 'pamb');
  git(work, 'tag', 'main', 'pamb'); // a tag "main" that contains pamb's work
  const r = stages(work, ['amb', 'pamb'], { gh: false });
  assert.deepEqual(r.branches.map(b => [b.branch, b.stage, b.commits, b.ahead]), [['amb', 'local', 1, 1], ['pamb', 'feature', 1, 0]]);
});

test('stages: reads PR state from gh and tolerates a missing gh', async t => {
  const { d, work, commit } = await repoPair(t);
  git(work, 'remote', 'set-url', '--push', 'origin', join(d, 'origin.git'));
  git(work, 'checkout', '-q', '-b', 'feat/x'); await commit('x.txt', 'x'); git(work, 'push', '-q', '-u', 'origin', 'feat/x');
  git(work, 'config', 'remote.origin.url', 'git@github.com:example-org/app.git');
  const bin = join(d, 'bin');
  await execFileSync('mkdir', ['-p', bin]);
  const pr = [{ number: 7, url: 'https://github.com/example-org/app/pull/7', state: 'OPEN', baseRefName: 'main', headRefName: 'feat/x', reviewDecision: 'REVIEW_REQUIRED', mergeStateStatus: 'BEHIND', statusCheckRollup: [{ status: 'COMPLETED', conclusion: 'SUCCESS' }, { status: 'IN_PROGRESS', conclusion: '' }] }];
  await writeFile(join(bin, 'gh'), `#!/bin/sh\necho '${JSON.stringify(pr)}'\n`);
  await chmod(join(bin, 'gh'), 0o755);
  const out = spawnSync(process.execPath, [script, 'stages', '--repo', work, '--branches', 'feat/x'], { encoding: 'utf8', env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } });
  const r = json(out);
  assert.equal(r.repo, 'https://github.com/example-org/app');
  assert.deepEqual(r.prs[0], { number: 7, url: 'https://github.com/example-org/app/pull/7', state: 'open', ci: 'running', review: 'pending', behind: true, conflict: false, base: 'main', branch: 'feat/x' });
  assert.deepEqual(r.where[0], { id: 'app:feat/x', label: 'feat/x', branch: 'feat/x', stage: 'feature', unpushed: false, href: 'https://github.com/example-org/app/pull/7' });
  // a broken gh is ignored
  await writeFile(join(bin, 'gh'), '#!/bin/sh\nexit 1\n');
  const r2 = json(spawnSync(process.execPath, [script, 'stages', '--repo', work, '--branches', 'feat/x'], { encoding: 'utf8', env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } }));
  assert.deepEqual([r2.prs.length, r2.where[0].href], [0, 'https://github.com/example-org/app/tree/feat/x']);
});

test('prFromGh maps merged, failing and conflicting PRs', () => {
  assert.equal(prFromGh(null), null);
  const p = prFromGh({ number: 1, state: 'MERGED', statusCheckRollup: [{ state: 'SUCCESS' }], reviewDecision: 'APPROVED', mergeStateStatus: 'CLEAN' });
  assert.deepEqual([p.state, p.ci, p.review, p.behind, p.conflict], ['merged', 'pass', 'approved', false, false]);
  const f = prFromGh({ number: 2, state: 'CLOSED', statusCheckRollup: [{ conclusion: 'FAILURE' }], reviewDecision: 'CHANGES_REQUESTED', mergeStateStatus: 'DIRTY' });
  assert.deepEqual([f.state, f.ci, f.review, f.conflict], ['closed', 'fail', 'changes', true]);
  assert.equal(prFromGh({ number: 3, state: 'OPEN' }).ci, 'none');
});

// ---------- CLI ----------

test('cli: changed, merge, render with state', async t => {
  const d = await tmp(t);
  const S = join(d, 'state.json'), L = join(d, 'list.json'), P = join(d, 'patch.json'), O = join(d, 'out', 'card.html');
  await writeFile(L, JSON.stringify({ threads: [th('r', null, 'root', 'running', 40), th('a', 'r', 'Lead', 'running', 30)] }));
  assert.deepEqual(json(cli(['changed', '--state', S, '--threads', L, '--root', 'r', '--since', at(45), '--title', 'Task'])), { changed: ['r', 'a'], fresh: ['a'], root: true, branches: [], known: { objectives: [], needsYou: [], drift: { added: [], dropped: [] } } });
  await writeFile(P, JSON.stringify({ objectives: [{ id: 'o', title: 'Do it', status: 'running' }] }));
  assert.equal(json(cli(['merge', '--state', S, '--patch', P])).objectives, 1);
  const r = json(cli(['render', '--state', S, '--out', O]));
  assert.deepEqual([r.out, r.done, r.end, r.cadenceMs], [O, false, false, CADENCE_ACTIVE]);
  assert.ok(r.why.includes('1 asked open'));
  assert.ok(Number.isInteger(r.height));
  assert.match(await readFile(O, 'utf8'), /^<!doctype html>.*Task/s);
  assert.equal((await loadState(S)).cadenceMs, CADENCE_ACTIVE);
});

test('cli: render a model file, standalone, and errors', async t => {
  const d = await tmp(t);
  const M = join(d, 'm.json'), O = join(d, 'o.html');
  await writeFile(M, JSON.stringify(green()));
  const r = json(cli(['render', M, '--out', O, '--standalone']));
  assert.deepEqual([r.done, r.end, r.cadenceMs], [false, true, 0]);
  assert.match(await readFile(O, 'utf8'), /http-equiv="refresh"/);
  assert.match(cli(['render', '--state', join(d, 'none.json'), '--out', O]).stderr, /no root/);
  assert.match(cli(['changed', '--threads', M]).stderr, /--state is required/);
  assert.match(cli(['merge', '--state']).stderr, /--state needs a value/);
  assert.match(cli(['stages', '--repo', d]).stderr, /--branches is required/);
});

test('cli v1: snapshot file or stdin, --state merges ticks, done needs two finished ticks', async t => {
  const d = await tmp(t);
  await writeFile(join(d, 's.json'), JSON.stringify(snap([th('r', null, 'root', 'running', 3), th('a', 'r', 'a', 'running', 2)])));
  const out = join(d, 'sub', 'o.html');
  const line = json(cli([join(d, 's.json'), '--out', out, '--standalone']));
  assert.deepEqual([line.out, line.done, line.rows], [out, false, 1]);
  assert.match(await readFile(out, 'utf8'), /^<!doctype html>/);
  const bad = cli(['-', '--out', join(d, 'b.html')], JSON.stringify({ rootThreadId: 'nope', threads: [] }));
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /not in snapshot/);
  assert.match(cli(['-', '--out', join(d, 'b.html')], JSON.stringify(snap([th('r', null, 'r', 'running', 1)], { since: '<SINCE>' }))).stderr, /since is not a time/);
  assert.match(cli(['-', '--out'], '{}').stderr, /--out needs a value/);
  const state = join(d, 'state.json');
  const run = (threads, since = at(60)) => json(cli(['-', '--state', state, '--out', out], JSON.stringify(snap(threads, { since }))));
  const fin = [th('r', null, 'root', 'completed', 30), th('a', 'r', 'a', 'completed', 20), th('other', 'zzz', 'other', 'running', 10), th('old', 'r', 'old', 'running', 90)];
  assert.equal(run(fin).done, false);
  assert.equal(run([th('a', 'r', 'a', 'completed', 20)]).done, true); // merged by threadId with the saved root
  assert.deepEqual(JSON.parse(await readFile(state, 'utf8')).threads.map(x => x.threadId).sort(), ['a', 'r']);
  assert.equal(run(fin, at(5)).done, false); // a new request resets the count
  assert.equal(run([th('r', null, 'root', 'running', 30)]).done, false);
  assert.equal(JSON.parse(await readFile(state, 'utf8')).finishedTicks, 0);
});

test('tick: a branch merged into the unpushed local main and then deleted keeps Push main until main is pushed', async t => {
  const { work, commit } = await repoPair(t);
  git(work, 'checkout', '-q', '-b', 'featA'); await commit('fa.txt', 'featA');
  git(work, 'checkout', '-q', 'main'); git(work, 'merge', '-q', '--no-ff', '-m', 'merge featA', 'featA');
  const s = emptyState();
  changed(s, [th('r', null, 'root', 'completed', 40), th('a', 'r', 'Lead', 'completed', 30)], { root: 'r', since: at(45), title: 'T' });
  mergePatch(s, { objectives: [{ id: 'o', title: 'O', status: 'done' }] });
  mergePatch(s, { where: stages(work, ['featA'], { gh: false }).where });
  git(work, 'branch', '-q', '-d', 'featA'); // usual cleanup, work only in the unpushed local main
  let r = stages(work, changed(s, []).branches, { gh: false });
  assert.deepEqual(r.where.map(w => [w.id, w.stage, w.unpushed, !!w._remove]), [['work:featA', undefined, undefined, true], ['work:main', 'main', true, false]]);
  mergePatch(s, { where: r.where });
  assert.deepEqual(s.model.where.map(w => [w.branch, w.stage, w.unpushed]), [['main', 'main', true]]);
  assert.ok(normalize(stateModelOf(s), NOW).needsYou.some(n => n.id === 'push-main'));
  assert.equal(renderState(s, { now: NOW }).end, false);
  // still ahead next tick: the main row is re-checked and keeps asking
  assert.deepEqual(changed(s, []).branches, ['work:main']);
  mergePatch(s, { where: stages(work, ['main'], { gh: false }).where });
  assert.equal(renderState(s, { now: NOW }).end, false);
  git(work, 'push', '-q', 'origin', 'main');
  mergePatch(s, { where: stages(work, changed(s, []).branches, { gh: false }).where });
  assert.deepEqual(s.model.where.map(w => [w.branch, w.stage, w.unpushed]), [['main', 'main', false]]);
  assert.equal(normalize(stateModelOf(s), NOW).needsYou.some(n => n.id === 'push-main'), false);
  assert.deepEqual(changed(s, []).branches, []);
  r = renderState(s, { now: NOW });
  assert.equal(r.end, true);
  // with main not ahead, a deleted branch only drops its row
  assert.deepEqual(stages(work, ['featA'], { gh: false }).where, [{ id: 'work:featA', branch: 'featA', _remove: true }]);
});

test('stages: without gh, a branch merged with a merge commit is Main by first-parent evidence; no-work branches stay Feature', async t => {
  const { d, work, commit } = await repoPair(t);
  const other = join(d, 'other');
  git(d, 'clone', '-q', join(d, 'origin.git'), other);
  const ocommit = async (f, msg) => { await writeFile(join(other, f), msg); git(other, 'add', f); git(other, 'commit', '-q', '-m', msg); };
  // made and merged (merge commit) in another clone: remote-only here, no reflog
  git(other, 'switch', '-q', '-c', 'mc-remote'); await ocommit('mr.txt', 'mr'); git(other, 'push', '-q', '-u', 'origin', 'mc-remote');
  // made in another clone, checked out here (reflog only "Created from"), then merged with a merge commit
  git(other, 'switch', '-q', 'main'); git(other, 'switch', '-q', '-c', 'mc-local'); await ocommit('ml.txt', 'ml'); git(other, 'push', '-q', '-u', 'origin', 'mc-local');
  git(work, 'fetch', '-q', 'origin'); git(work, 'switch', '-q', 'mc-local'); git(work, 'switch', '-q', 'main');
  // fast-forwarded into main by someone else: tip on main's first-parent chain, stays Feature
  git(other, 'switch', '-q', 'main'); git(other, 'switch', '-q', '-c', 'ff-other'); await ocommit('fo.txt', 'fo'); git(other, 'push', '-q', '-u', 'origin', 'ff-other');
  git(other, 'switch', '-q', 'main');
  git(other, 'merge', '-q', '--ff-only', 'ff-other');
  git(other, 'merge', '-q', '--no-ff', '-m', "Merge branch 'mc-remote'", 'mc-remote');
  git(other, 'merge', '-q', '--no-ff', '-m', 'Merge pull request #7 from example-org/mc-local', 'mc-local');
  // created from a merged branch's tip with no work, and pushed: its tip is a second parent but no merge names it
  git(other, 'switch', '-q', '-c', 'from-merged', 'mc-remote'); git(other, 'push', '-q', '-u', 'origin', 'from-merged');
  git(other, 'switch', '-q', 'main'); git(other, 'push', '-q', 'origin', 'main');
  git(other, 'push', '-q', 'origin', 'main:refs/heads/at-tip'); // a branch whose tip equals main's tip
  git(work, 'fetch', '-q', 'origin'); git(work, 'merge', '-q', '--ff-only', 'origin/main');
  git(work, 'switch', '-q', '-c', 'fresh-pushed'); git(work, 'push', '-q', '-u', 'origin', 'fresh-pushed'); git(work, 'switch', '-q', 'main');
  const by = Object.fromEntries(stages(work, ['mc-remote', 'mc-local', 'ff-other', 'from-merged', 'at-tip', 'fresh-pushed'], { gh: false }).branches.map(b => [b.branch, b.stage]));
  assert.deepEqual(by, { 'mc-remote': 'main', 'mc-local': 'main', 'ff-other': 'feature', 'from-merged': 'feature', 'at-tip': 'feature', 'fresh-pushed': 'feature' });
});

test('stages: a never-pushed branch whose net change is empty (commit then revert, or a --no-ff merge of main) is not Main', async t => {
  const { work, commit } = await repoPair(t);
  git(work, 'checkout', '-q', '-b', 'reverted'); await commit('rv.txt', 'rv'); git(work, 'revert', '--no-edit', 'HEAD');
  git(work, 'checkout', '-q', 'main'); git(work, 'checkout', '-q', '-b', 'synced');
  git(work, 'checkout', '-q', 'main'); await commit('m2.txt', 'main moves'); git(work, 'push', '-q', 'origin', 'main');
  git(work, 'checkout', '-q', 'synced'); git(work, 'merge', '-q', '--no-ff', '-m', 'sync main', 'main');
  git(work, 'checkout', '-q', '-b', 'synced-pushed'); git(work, 'push', '-q', '-u', 'origin', 'synced-pushed');
  // squash-merged work, then the branch merges main back: its net change is empty but its commit landed
  git(work, 'checkout', '-q', 'main'); git(work, 'checkout', '-q', '-b', 'sqsync'); await commit('ss.txt', 'ss');
  git(work, 'checkout', '-q', 'main'); git(work, 'merge', '-q', '--squash', 'sqsync'); git(work, 'commit', '-q', '-m', 'squash sqsync');
  git(work, 'checkout', '-q', 'sqsync'); git(work, 'merge', '-q', '--no-ff', '-m', 'sync', 'main'); git(work, 'checkout', '-q', 'main');
  const r = stages(work, ['reverted', 'synced', 'synced-pushed', 'sqsync'], { gh: false });
  assert.deepEqual(r.branches.map(b => [b.branch, b.stage]), [['reverted', 'local'], ['synced', 'local'], ['synced-pushed', 'feature'], ['sqsync', 'main']]);
  assert.equal(r.where.find(w => w.branch === 'sqsync').unpushed, true); // squash only in the local main
  git(work, 'push', '-q', 'origin', 'main');
  assert.equal(stages(work, ['sqsync'], { gh: false }).where[0].unpushed, false);
});

test('a user who never pushes main closes the Main rows to drop Push main for good', async t => {
  const { work, commit } = await repoPair(t);
  git(work, 'checkout', '-q', '-b', 'keep'); await commit('k.txt', 'k');
  git(work, 'checkout', '-q', 'main'); git(work, 'merge', '-q', '--no-ff', '-m', 'merge keep', 'keep');
  const s = emptyState();
  changed(s, [th('r', null, 'root', 'completed', 40)], { root: 'r', since: at(45), title: 'T' });
  const r = stages(work, ['keep'], { gh: false });
  mergePatch(s, { where: r.where });
  assert.equal(renderState(s, { now: NOW }).end, false);
  // the way out: {id, "closed":true} on each unpushed Main row (here the row from stages)
  mergePatch(s, { where: r.where.filter(w => w.unpushed).map(w => ({ id: w.id, closed: true })) });
  assert.equal(normalize(stateModelOf(s), NOW).needsYou.some(n => n.id === 'push-main'), false);
  assert.deepEqual(changed(s, []).branches, []);
  // a later stages row for the same branch does not reopen it
  mergePatch(s, { where: stages(work, ['keep'], { gh: false }).where });
  assert.equal(normalize(stateModelOf(s), NOW).needsYou.some(n => n.id === 'push-main'), false);
  assert.equal(renderState(s, { now: NOW }).end, true);
  // settled does not hide it, and removing the Needs-you row alone brings it back
  const s2 = emptyState();
  mergePatch(s2, { where: r.where.map(w => ({ ...w, settled: true })), needsYou: [{ id: 'push-main', _remove: true }] });
  assert.ok(normalize(stateModelOf(s2), NOW).needsYou.some(n => n.id === 'push-main'));
});

test('stages: main itself with uncommitted changes is Local, clean and ahead is Main and unpushed', async t => {
  const { work, commit } = await repoPair(t);
  const row = () => { const w = stages(work, ['main'], { gh: false }).where[0]; return [w.stage, w.unpushed]; };
  await writeFile(join(work, 'a.txt'), 'edited');
  assert.deepEqual(row(), ['local', false]);
  const s = emptyState();
  changed(s, [th('r', null, 'root', 'completed', 40)], { root: 'r', since: at(45), title: 'T' });
  mergePatch(s, { where: stages(work, ['main'], { gh: false }).where });
  assert.equal(renderState(s, { now: NOW }).end, false);
  git(work, 'checkout', '-q', '--', 'a.txt'); await commit('b.txt', 'b');
  assert.deepEqual(row(), ['main', true]);
  // dirty and ahead: Local, and settling the leftover edits does not hide Push main
  await writeFile(join(work, 'a.txt'), 'edited');
  assert.deepEqual(row(), ['local', true]);
  mergePatch(s, { where: [{ ...stages(work, ['main'], { gh: false }).where[0], settled: true }] });
  assert.ok(normalize(stateModelOf(s), NOW).needsYou.some(n => n.id === 'push-main'));
  assert.deepEqual(changed(s, []).branches, ['work:main']);
  git(work, 'push', '-q', 'origin', 'main');
  mergePatch(s, { where: stages(work, changed(s, []).branches, { gh: false }).where });
  assert.equal(renderState(s, { now: NOW }).end, true);
});

test('stages: merge evidence needs the whole branch name and a branch older than the merge', async t => {
  const { d, work } = await repoPair(t);
  const other = join(d, 'other');
  git(d, 'clone', '-q', join(d, 'origin.git'), other);
  const names = ['feat/x', 'bb', 'remote-x', 'reused'];
  for (const [i, b] of names.entries()) {
    git(other, 'switch', '-q', 'main'); git(other, 'switch', '-q', '-c', b);
    await writeFile(join(other, `${i}.txt`), b); git(other, 'add', '.'); git(other, 'commit', '-q', '-m', b);
  }
  git(other, 'push', '-q', 'origin', ...names, 'feat/x:refs/heads/x'); // x: same tip as feat/x, no work of its own
  git(other, 'switch', '-q', 'main');
  git(other, 'merge', '-q', '--no-ff', '-m', "Merge branch 'feat/x' into 'main'", 'feat/x');
  git(other, 'merge', '-q', '--no-ff', '-m', 'Merged in bb (pull request #3)', 'bb');
  git(other, 'merge', '-q', '--no-ff', '-m', "Merge remote-tracking branch 'origin/remote-x'", 'remote-x');
  git(other, 'merge', '-q', '--no-ff', '-m', "Merge branch 'reused'", 'reused');
  git(other, 'push', '-q', 'origin', 'main');
  git(work, 'fetch', '-q', 'origin');
  const run = bs => Object.fromEntries(stages(work, bs, { gh: false }).branches.map(b => [b.branch, b.stage]));
  assert.deepEqual(run(['x', ...names]), { x: 'feature', 'feat/x': 'main', bb: 'main', 'remote-x': 'main', reused: 'main' });
  // a new task starts on the old name later: no commit yet, so not Main
  execFileSync('git', ['branch', '-q', 'reused', 'origin/reused'], { cwd: work, env: { ...process.env, GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com', GIT_COMMITTER_DATE: `${Math.floor(Date.now() / 1000) + 3600} +0000` } });
  assert.equal(run(['reused']).reused, 'feature');
});

test('stages: <repo>:<branch> entries count only in their own repo', async t => {
  const { work, commit } = await repoPair(t);
  await commit('b.txt', 'main ahead');
  assert.deepEqual(stages(work, ['elsewhere:feat'], { gh: false }).where, []); // no false Push main here
  assert.deepEqual(stages(work, ['work:feat'], { gh: false }).where.map(w => [w.id, !!w._remove]), [['work:feat', true], ['work:main', false]]);
});
