#!/usr/bin/env node
// Orchestrate live dashboard v2: renders one self-contained HTML card for one user request.
//
// Commands (all print one JSON line on stdout):
//   dashboard.mjs changed --state S --threads list.json [--root R] [--since T] [--title X]
//       -> {changed:[threadId], fresh:[threadId], root:boolean, branches:[name], known}  threads whose updatedAt moved
//          (or are new); known = ids/titles of objectives, needsYou and drift already stored, for the watcher to reuse
//   dashboard.mjs merge   --state S --patch patch.json      -> {ok:true, counts}  (patch.watched / patch.unwatched confirm PR watches)
//   dashboard.mjs render  --state S --out F [--standalone] [--no-refresh] [--open]
//   dashboard.mjs render  model.json --out F [...]           (no state: render a hand-written model)
//       -> {out, height, done, end, why, cadenceMs, rows}; with --state also cadenceChanged, watch:[PR url], unwatch:[PR url]
//          (listed again every render until merge confirms them)
//   dashboard.mjs stages  --repo DIR --branches a,b [--main M] [--staging S] [--no-gh]
//       -> {repo, main, staging, branches:[...], where:[...], prs:[...]}  (read-only git/gh)
//   dashboard.mjs snap.json --out F [--state S] [--standalone]   (v1 snapshot; still works)
//
// MODEL (what render draws; counts, ring, elapsed, summaries and pipeline are computed here):
//   {title, now?, since?, rootThreadId?, final?,
//    objectives:[{id, title, short?, status: done|running|waiting|dropped|blocked|todo, stage?, note?, links:[LINK]}],
//    drift:{added:[{id?, title, href?}], dropped:[{id?, title, href?}]},
//    where:[{id, label, stage: local|feature|staging|main, branch?, href?, detail?, settled?, closed?, unpushed?}],
//    needsYou:[{id?, kind: approve|merge|decision|login|review|other, icon?, title, href?, branch?}],
//    team:[{threadId, title, level, status: running|waiting|done|failed, stage?, round?, score?, createdAt?,
//           updatedAt?, elapsedMs?, model?, rounds?:[score], commits?, tests?, openFindings?, doing?,
//           branch?, href?, links?:[LINK], children?:[team row]}],
//    recent:[{ts, status, title, href?}],
//    prs:[{number, url, state: open|merged|closed, ci: pass|fail|running|none,
//          review: approved|changes|pending|none, behind?, conflict?, branch?}],
//    threads?:[t3_thread_list rows]}   (with threads, team rows come from the thread tree and
//                                        `team` entries only add facts by threadId)
//   LINK = {kind: thread|branch|pr|ci|url, label, href?, state?}
// hrefs are kept only when they start with http(s):// or t3-thread://; a markdown link [Title](url) (the
// t3_thread_list `link` form) is reduced to its url first. A thread with waitingForInput adds a Needs-you row
// `input:<threadId>` and counts as user-pending; a row with unpushed:true (in the local main
// only) adds one Needs-you row `push-main`. All text is escaped.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve, basename } from 'node:path';
import { pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';

const RUNNING = new Set(['running', 'starting', 'preparing', 'queued']);
const FAILED = new Set(['failed', 'interrupted', 'rolled_back', 'cancelled']);
export const ROW_H = 28;
export const CADENCE_ACTIVE = 900000;
export const CADENCE_IDLE = 3600000;
export const CADENCE_CONFIRM = 300000; // first end:true render: re-check soon so `done` is confirmed
export const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const ts = v => (typeof v === 'number' ? v : v == null || v === '' ? NaN : Number.isNaN(+v) ? Date.parse(v) : +v);

export function safeHref(h) {
  const s = String(h ?? '').trim();
  return /^(https?:\/\/|t3-thread:\/\/)[^\s"'<>`]+$/i.test(s) ? s : null;
}

// A t3_thread_list `link` is markdown, `[Title](t3-thread://v2/<env>/<threadId>)`; a bare URL also works.
// Returns the sanitised URL (same rules as safeHref) or null.
export function threadHref(link) {
  const s = String(link ?? '').trim();
  const m = /\]\(\s*<?([^\s()<>]+)>?\s*\)$/.exec(s);
  return safeHref(m ? m[1] : s);
}

// ---------- v1 helpers (thread metadata) ----------

export function statusOf(t) {
  const s = String(t.status ?? '').toLowerCase();
  // a lead that ended its turn but still waits on children is not finished
  const p = t.pendingBackgroundTasks;
  if (t.waitingForInput) return 'waiting'; // asked the user something
  if (s === 'completed' && ((Array.isArray(p) ? p.length : Number(p) || 0) > 0 || t.blockedOnThreadWait)) return 'waiting';
  if (RUNNING.has(s)) return 'running';
  if (s === 'waiting') return 'waiting';
  if (FAILED.has(s)) return 'failed';
  if (s === 'completed') return 'done';
  // idle with nothing pending (no background tasks, thread wait or input) has finished its turn
  if (s === 'idle' && !((Array.isArray(p) ? p.length : Number(p) || 0) > 0 || t.blockedOnThreadWait)) return 'done';
  return t.settled ? 'done' : 'waiting';
}

const SCORE_RE = /\s*(?:[·|]\s*|\(\s*)(\d+(?:\.\d+)?)\s*\/\s*10\s*\)?/;

export function parseTitle(title = '') {
  const round = /\b(?:critic\s+)?round\s*#?(\d+)/i.exec(title)?.[1];
  const score = SCORE_RE.exec(title)?.[1];
  return { round: round ? Number(round) : null, score: score ? Number(score) : null };
}

export function shortModel(model = '') {
  return String(model).replace(/^claude-/, '').replace(/^gpt-/, '');
}

function prChips(t) {
  let list = t.pullRequests ?? [];
  if (!list.length && t.linkedPullRequest) list = [t.linkedPullRequest];
  if (list.length) return list.map(p => {
    const raw = String(p.state ?? p.status ?? '').toLowerCase();
    const state = raw.includes('merge') ? 'merged' : raw.includes('clos') ? 'closed' : 'open';
    const num = p.number ?? /(\d+)\/?$/.exec(p.url ?? '')?.[1] ?? '';
    return { key: p.url ?? `${p.repo ?? ''}#${num}`, url: p.url, num, state };
  });
  const open = Number(t.openPullRequestCount) || 0, rest = (Number(t.pullRequestCount) || 0) - open;
  return [
    ...(open > 0 ? [{ key: `${t.threadId}:open`, num: '', state: 'open', n: open }] : []),
    ...(rest > 0 ? [{ key: `${t.threadId}:merged`, num: '', state: 'merged', n: rest }] : []),
  ];
}

const isDashboard = t => String(t.title ?? '').startsWith('📊');

export function buildTree(threads, rootId, since = null, now = Date.now()) {
  const num = v => (Number.isFinite(ts(v)) ? ts(v) : now);
  threads = threads.map(t => ({ ...t, createdAt: num(t.createdAt), updatedAt: num(t.updatedAt) }));
  threads = threads.filter(t => t.threadId === rootId || !isDashboard(t)); // never count the dashboard itself
  const byParent = new Map();
  for (const t of threads) {
    const k = t.parentThreadId ?? '';
    if (!byParent.has(k)) byParent.set(k, []);
    byParent.get(k).push(t);
  }
  const root = threads.find(t => t.threadId === rootId);
  if (!root) throw new Error(`root thread ${rootId} not in snapshot`);
  const rows = [];
  const seen = new Set();
  const walk = (t, depth) => {
    if (seen.has(t.threadId)) return;
    if (depth > 0 && since != null && t.createdAt < since) return;
    seen.add(t.threadId);
    rows.push({ t, depth, status: statusOf(t), ...parseTitle(t.title), prs: prChips(t) });
    for (const k of (byParent.get(t.threadId) ?? []).sort((a, b) => a.createdAt - b.createdAt)) walk(k, depth + 1);
  };
  walk(root, 0);
  return rows;
}

export function fmt(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60);
  if (d) return `${d}d ${h}h`;
  return h ? `${h}h ${String(m).padStart(2, '0')}m` : m ? `${m}m ${String(s % 60).padStart(2, '0')}s` : `${s}s`;
}

// ---------- model ----------

const OBJ = { done: 'ok', running: 'run', waiting: 'wait', blocked: 'bad', dropped: 'off', todo: 'off' };
const TEAM = { done: 'ok', running: 'run', waiting: 'wait', failed: 'bad' };
const STAGES = [['local', 'Local', 'loc'], ['feature', 'Feature', 'feat'], ['staging', 'Staging', 'stg'], ['main', 'Main', 'main']];
const STAGE_CLS = Object.fromEntries(STAGES.map(([k, , c]) => [k, c]));
const ALIASES = { ok: 'done', complete: 'done', completed: 'done', merged: 'done', run: 'running', active: 'running', wait: 'waiting', fail: 'failed', error: 'failed', dropped: 'dropped' };

const normStage = s => { const v = String(s ?? '').toLowerCase(); return v === 'feat' ? 'feature' : v === 'stg' ? 'staging' : v === 'loc' ? 'local' : STAGE_CLS[v] ? v : null; };
const normObj = s => { const v = ALIASES[String(s ?? '').toLowerCase()] ?? String(s ?? '').toLowerCase(); return OBJ[v] ? v : 'todo'; };
const normTeam = s => { const v = String(s ?? '').toLowerCase(); const a = ALIASES[v] ?? v; return TEAM[a] ? a : RUNNING.has(v) ? 'running' : FAILED.has(v) ? 'failed' : 'waiting'; };
const arr = v => (Array.isArray(v) ? v : v && typeof v === 'object' ? Object.values(v) : []);
const asItem = v => (typeof v === 'string' ? { title: v } : v ?? {});

function flattenFacts(team, out = new Map()) {
  for (const r of arr(team)) {
    if (r?.threadId) out.set(r.threadId, { ...(out.get(r.threadId) ?? {}), ...r });
    if (r?.children) flattenFacts(r.children, out);
  }
  return out;
}

function teamFromThreads(model, now) {
  const since = Number.isFinite(ts(model.since)) ? ts(model.since) : null;
  let rows;
  try { rows = buildTree(arr(model.threads), model.rootThreadId, since, now); } catch { return null; }
  const facts = flattenFacts(model.team);
  const out = [];
  let lead = null;
  const mk = (r, level) => {
    const f = facts.get(r.t.threadId) ?? {};
    // thread status is the truth here: a watcher fact like `idle` must not override statusOf
    const { children: _c, status: _s, ...rest } = f;
    return {
      threadId: r.t.threadId, title: String(r.t.title ?? '').replace(SCORE_RE, '').trim(), level,
      status: r.status, round: r.round, score: r.score, createdAt: r.t.createdAt, updatedAt: r.t.updatedAt,
      model: r.t.model, href: threadHref(r.t.link) ?? undefined, input: !!r.t.waitingForInput, prs: r.prs, ...rest, children: [],
    };
  };
  for (const r of rows) {
    if (r.depth === 0) { model._root = { title: r.t.title, status: r.status, createdAt: r.t.createdAt, updatedAt: r.t.updatedAt, prs: r.prs, href: threadHref(r.t.link) ?? undefined, input: !!r.t.waitingForInput }; continue; }
    if (r.depth === 1) { lead = mk(r, 'L1'); out.push(lead); } else if (lead) lead.children.push(mk(r, 'L2'));
  }
  for (const l of out) {
    const scored = l.children.filter(c => c.score != null);
    if (!facts.get(l.threadId)?.rounds && scored.length) l.rounds = scored.map(c => c.score);
    if (l.score == null && scored.length) l.score = scored.at(-1).score;
    if (l.round == null && l.children.some(c => c.round != null)) l.round = Math.max(...l.children.map(c => c.round ?? 0));
  }
  return out;
}

export function normalize(input, now = Date.now()) {
  const m = { ...input };
  m.now = Number.isFinite(ts(m.now)) ? ts(m.now) : now;
  m.objectives = arr(m.objectives).map((o, i) => ({ ...o, id: o.id ?? `o${i + 1}`, status: normObj(o.status), stage: normStage(o.stage), links: arr(o.links) }));
  m.drift = { added: arr(m.drift?.added).map(asItem), dropped: arr(m.drift?.dropped).map(asItem) };
  let where = arr(m.where);
  if (m.pipeline && typeof m.pipeline === 'object' && !Array.isArray(m.pipeline)) // pipeline:{local:[...],...} form
    for (const [k, items] of Object.entries(m.pipeline)) for (const it of arr(items)) where.push({ ...asItem(it), stage: k });
  m.where = where.map(w => ({ ...w, label: w.label ?? w.title ?? w.branch ?? '', stage: normStage(w.stage) })).filter(w => w.stage);
  m.needsYou = arr(m.needsYou).map(asItem);
  m.recent = arr(m.recent).map(asItem);
  m.prs = arr(m.prs);
  const fromThreads = m.threads && m.rootThreadId ? teamFromThreads(m, m.now) : null;
  const fix = r => ({ ...r, status: normTeam(r.status), stage: normStage(r.stage), links: arr(r.links), children: arr(r.children).map(fix) });
  m.team = (fromThreads ?? arr(m.team)).map(fix);
  m.needsYou = withPushNeed(m, withInputNeeds(m));
  if (!m.title && m._root?.title) m.title = m._root.title;
  return m;
}

const flat = team => team.flatMap(r => [r, ...r.children]);

// A thread waiting for the user's input becomes a Needs-you row `input:<threadId>` (unless the
// watcher already added that id); such rows drop out again once the thread no longer waits.
function withInputNeeds(m) {
  const rows = [...(m._root ? [{ ...m._root, threadId: m.rootThreadId }] : []), ...flat(m.team)];
  const waiting = new Map(rows.filter(r => r.input).map(r => [`input:${r.threadId}`, r]));
  const known = new Set(rows.map(r => `input:${r.threadId}`));
  const out = m.needsYou.filter(n => !(String(n.id ?? '').startsWith('input:') && known.has(n.id) && !waiting.has(n.id)));
  for (const [id, r] of waiting) if (!out.some(n => n.id === id))
    out.push({ id, kind: 'decision', title: `Reply to ${String(r.title ?? 'thread').replace(SCORE_RE, '').trim()}`, href: r.href, auto: true });
  return out;
}

// A row whose work is only in the local main (`unpushed`, from `stages`) adds the Needs-you row
// `push-main` once; it drops out again when no row is unpushed any more.
function withPushNeed(m, needs) {
  const rows = m.where.filter(w => w.unpushed && !w.closed);
  const out = needs.filter(n => n.id !== 'push-main' || rows.length);
  if (rows.length && !out.some(n => n.id === 'push-main'))
    out.push({ id: 'push-main', kind: 'merge', icon: '⇧', title: 'Push main', branch: rows.map(w => w.branch ?? w.label).join(', '), auto: true });
  return out;
}

// End condition: true only when the work is truly over. `why` lists what is still open.
export function evaluate(m) {
  const why = [];
  const rows = flat(m.team);
  const open = m.objectives.filter(o => o.status !== 'done' && o.status !== 'dropped');
  if (open.length) why.push(`${open.length} asked open`);
  const active = rows.filter(r => r.status === 'running' || r.status === 'waiting');
  const rootActive = m._root && (m._root.status === 'running' || m._root.status === 'waiting');
  if (active.length || rootActive) why.push(`${active.length + (rootActive ? 1 : 0)} agents active`);
  if (active.some(r => r.round != null || /critic|review/i.test(r.title ?? ''))) why.push('review round open');
  const ciRunning = m.prs.some(p => p.ci === 'running' && p.state !== 'merged' && p.state !== 'closed');
  if (!m.legacy) {
    const off = m.where.filter(w => w.stage !== 'main' && !w.settled && !w.closed);
    if (off.length) why.push(`${off.length} not on main`);
    const openPrs = m.prs.filter(p => (p.state ?? 'open') === 'open');
    if (openPrs.length) why.push(`${openPrs.length} PR open`);
    if (ciRunning) why.push('CI running');
  }
  if (m.needsYou.length) why.push(`${m.needsYou.length} need you`);
  const end = why.length === 0;
  // a thread waiting for the user's input, and leads or a root that only wait on such a thread, are
  // user-pending: they keep the card open but at the 60 min cadence
  const anyInput = rows.some(r => r.input) || !!m._root?.input;
  const busy = r => r.status === 'running' || (r.status === 'waiting' && !r.input && !(r.children ?? []).some(c => c.input));
  const working = rows.some(busy) || (rootActive && !m._root.input && (m._root.status === 'running' || !anyInput)) || ciRunning;
  return { end, why, cadenceMs: end ? 0 : working ? CADENCE_ACTIVE : CADENCE_IDLE };
}

// ---------- html ----------

const CSS = `
.od{--ok:var(--success,#16a34a);--run:var(--info,#2563eb);--wait:var(--warning,#d97706);--bad:var(--destructive,#dc2626);--mut:var(--muted-foreground,color-mix(in srgb,CanvasText 55%,Canvas));--stg:var(--chart-4,#9333ea);--bg:var(--background,Canvas);--fg:var(--foreground,CanvasText);--sec:var(--secondary,color-mix(in srgb,CanvasText 7%,Canvas));--bd:var(--border,color-mix(in srgb,CanvasText 14%,Canvas));--fs:var(--font-sans,system-ui,-apple-system,"Segoe UI",sans-serif);--fm:var(--font-mono,ui-monospace,SFMono-Regular,Menlo,monospace);color-scheme:light dark;font:13px/1.35 var(--fs);color:var(--fg);max-width:760px}
.od *{box-sizing:border-box}
.od a{color:inherit;text-decoration:none}
.od button{font-family:inherit}
.mono{font-family:var(--fm);font-size:11px}
.d{width:8px;height:8px;border-radius:50%;display:inline-block;flex:none}
.d.ok{background:var(--ok)}.d.run{background:var(--run);animation:p 1.6s infinite}.d.wait{background:var(--wait)}.d.bad{background:var(--bad)}.d.off{border:1.5px solid var(--mut)}
@keyframes p{50%{opacity:.35}}
.chip{font-family:var(--fm);font-size:11px;padding:1px 7px;border-radius:999px;border:1px solid var(--bd);color:var(--mut);white-space:nowrap;display:inline-flex;align-items:center;gap:4px;background:none}
a.chip,button.chip{cursor:pointer}
a.chip:hover,button.chip:hover,.k:hover{border-color:var(--fg);color:var(--fg)}
.chip.pr{color:var(--run);border-color:color-mix(in srgb,var(--run) 50%,transparent)}
.chip.mg{color:var(--ok);border-color:color-mix(in srgb,var(--ok) 50%,transparent)}
.chip.x{color:var(--wait);border-color:color-mix(in srgb,var(--wait) 55%,transparent)}
.chip.bad{color:var(--bad);border-color:color-mix(in srgb,var(--bad) 55%,transparent)}
.br{font-family:var(--fm);font-size:10.5px;display:inline-flex;align-items:center;gap:4px;padding:1px 6px;border-radius:5px;background:var(--sec);color:var(--mut);white-space:nowrap;max-width:100%;overflow:hidden;text-overflow:ellipsis}
.br::before{content:"⑂";opacity:.7}
a.br:hover{color:var(--fg)}
.pipe{display:flex;align-items:center;margin:0 2px 12px}
.pipe .ln{flex:1;height:2px;background:var(--bd);margin:0 4px;min-width:4px}
.stop{display:inline-flex;align-items:center;gap:6px;background:none;border:1px solid var(--bd);border-radius:999px;padding:3px 9px 3px 7px;color:var(--mut);font:11px var(--fs);cursor:default;opacity:.55;white-space:nowrap}
.stop.on{opacity:1;color:var(--fg);cursor:pointer}
.stop.on:hover{border-color:var(--fg)}
.stop .ct{font:600 11px var(--fm)}
.dot{width:9px;height:9px;border-radius:50%;display:inline-block;flex:none}
.dot.loc{background:var(--mut)}.dot.feat{background:var(--run)}.dot.stg{background:var(--stg)}.dot.main{background:var(--ok)}
.hero{display:flex;align-items:center;gap:14px;padding:2px 2px 10px}
.ring{width:46px;height:46px;border-radius:50%;display:grid;place-items:center;flex:none;cursor:pointer;border:0;padding:0}
.ring span{width:36px;height:36px;border-radius:50%;background:var(--bg);color:var(--fg);display:grid;place-items:center;font:600 11px var(--fm)}
.ttl{font-size:15px;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.sub{margin-top:4px;display:flex;gap:6px;align-items:center;flex-wrap:wrap}
.k{display:inline-flex;align-items:center;gap:5px;padding:1px 7px;border-radius:999px;border:1px solid transparent;cursor:pointer;color:var(--mut);background:none;font:11px var(--fm)}
.k b{color:var(--fg);font-weight:600}
.strip{display:flex;gap:3px}
.strip button{flex:1;min-width:0;height:22px;border:0;border-radius:4px;background:color-mix(in srgb,var(--ok) 70%,transparent);color:var(--bg);font:10px var(--fm);cursor:pointer;transition:transform .1s,outline .1s}
.strip button:hover{transform:translateY(-1px);outline:2px solid var(--ring,var(--fg));outline-offset:1px}
.strip button.run{background:var(--run)}.strip button.wait{background:var(--wait)}.strip button.bad{background:color-mix(in srgb,var(--bad) 70%,transparent)}.strip button.off{background:var(--sec);color:var(--mut)}
.lbls{display:flex;gap:3px;margin:3px 0 10px}
.lbls span{flex:1;min-width:0;text-align:center;font-size:10px;color:var(--mut);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.od details{border-top:1px solid var(--bd)}
.od summary{list-style:none;cursor:pointer;display:flex;align-items:center;gap:8px;padding:9px 2px;border-radius:6px;min-width:0}
.od summary::-webkit-details-marker{display:none}
.od summary:hover{background:var(--sec)}
.car{color:var(--mut);width:10px;font-size:9px;transition:transform .15s;flex:none}
details[open]>summary>.car{transform:rotate(90deg)}
.t{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ic{width:16px;text-align:center;flex:none}
.body{padding:0 2px 10px 27px}
.you>summary{color:var(--wait)}
.row{display:flex;align-items:center;gap:8px;padding:5px 4px;border-radius:6px;min-width:0}
a.row:hover{background:var(--sec)}
.go{color:var(--mut);font-size:11px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:45%}
a.row:hover .go{color:var(--fg)}
.mini{display:flex;gap:2px;max-width:84px;overflow:hidden;flex:none}
.mini i{flex:0 1 auto;width:12px;min-width:2px;height:6px;border-radius:2px;background:var(--ok)}
.mini i.run{background:var(--run)}.mini i.wait{background:var(--wait)}.mini i.bad{background:var(--bad)}.mini i.off{background:var(--sec)}
.od details details{border-top:none}
.od details details summary{padding:5px 4px}
.st{display:grid;grid-template-columns:repeat(auto-fit,minmax(92px,1fr));gap:6px;padding:2px 0 6px 19px}
.s{background:var(--sec);border-radius:7px;padding:6px 9px}
.s small{display:block;color:var(--mut);font-size:9px;text-transform:uppercase;letter-spacing:.05em}
.s b{font-size:13px;font-weight:600}
.links{display:flex;gap:6px;flex-wrap:wrap;padding:0 0 10px 19px}
.kids{padding:0 0 8px 15px}
.kids .row{padding:3px 4px}
.spark{display:flex;align-items:flex-end;gap:2px;height:16px;margin-top:2px}
.spark i{width:6px;background:var(--run);border-radius:2px 2px 0 0}.spark i.g{background:var(--ok)}
.tm{color:var(--mut);white-space:nowrap}
.flash{animation:f 1.2s}
@keyframes f{0%,40%{background:color-mix(in srgb,var(--run) 22%,transparent)}100%{background:transparent}}
@media(max-width:480px){.stop{gap:4px;padding:3px 7px 3px 6px}.stop .nm{font-size:10px}.mini{max-width:48px}.hide-s{display:none}}
@media(max-width:360px){.stop .nm{display:none}}
@media(prefers-reduced-motion:reduce){.d.run{animation:none}.flash{animation:none}}
`;
const STANDALONE_CSS = `
:root{--background:#ffffff;--foreground:#18181b;--muted-foreground:#71717a;--secondary:#f4f4f5;--border:#e4e4e7;--success:#16a34a;--warning:#d97706;--destructive:#dc2626;--info:#2563eb;--chart-4:#9333ea;--radius:8px;color-scheme:light}
@media(prefers-color-scheme:dark){:root{--background:#111113;--foreground:#ececee;--muted-foreground:#9a9aa1;--secondary:#232327;--border:#2f2f35;--success:#34d399;--warning:#fbbf24;--destructive:#f87171;--info:#60a5fa;--chart-4:#c084fc;color-scheme:dark}}
body{background:var(--background);margin:0;padding:16px}
`;

const JS = `(function(){var $=function(s,r){return Array.prototype.slice.call((r||document).querySelectorAll(s))};
var open=function(id){var el=document.getElementById(id);if(!el)return;for(var p=el;p;p=p.parentElement)if(p.tagName==='DETAILS')p.open=true;
el.scrollIntoView&&el.scrollIntoView({block:'nearest',behavior:'smooth'});var s=el.querySelector('summary')||el;s.classList.remove('flash');void s.offsetWidth;s.classList.add('flash')};
$('[data-open]').forEach(function(b){b.onclick=function(e){e.preventDefault();open(b.dataset.open);var f=b.dataset.f;
if(f)$('#team details[data-s]').forEach(function(d){d.open=d.dataset.s===f||!!d.querySelector('[data-s="'+f+'"]')})}});
$('[data-obj]').forEach(function(b){b.onclick=function(){open(b.dataset.obj)}});
LIVE})()`;
const LIVE_JS = `var f=function(ms){var s=Math.max(0,Math.floor(ms/1e3)),d=Math.floor(s/86400),h=Math.floor(s%86400/3600),m=Math.floor(s%3600/60);return d?d+"d "+h+"h":h?h+"h "+String(m).padStart(2,"0")+"m":m?m+"m "+String(s%60).padStart(2,"0")+"s":s+"s"},o=Date.now()-NOW;setInterval(function(){$("[data-live]").forEach(function(e){e.textContent=f(Date.now()-o-+e.dataset.st)})},1e3);`;

const NEED_ICON = { approve: '✋', merge: '⤴', decision: '⚖︎', login: '🔑', review: '👁', other: '⚑' };
const arrow = h => (h && h.startsWith('t3-thread:') ? '→' : '↗');
const tgt = h => (h && !h.startsWith('t3-thread:') ? ' target="_blank" rel="noopener"' : '');
const A = (href, cls, inner, extra = '') => {
  const h = threadHref(href);
  return h ? `<a class="${cls}" href="${esc(h)}"${tgt(h)}${extra}>${inner}</a>` : `<span class="${cls}"${extra}>${inner}</span>`;
};

function linkChip(l) {
  const label = esc(l.label ?? l.kind ?? '');
  const h = threadHref(l.href);
  switch (l.kind) {
    case 'branch': return A(h, 'br', label);
    case 'pr': return A(h, `chip ${l.state === 'merged' ? 'mg' : l.state === 'closed' ? 'bad' : 'pr'}`, `${label}${h ? ' ↗' : ''}`);
    case 'ci': return A(h, `chip ${({ pass: 'mg', fail: 'bad', running: 'pr' })[l.state] ?? ''}`.trim(), `${label}${h ? ' ↗' : ''}`);
    default: return A(h, 'chip', `${label}${h ? ' ' + arrow(h) : ''}`);
  }
}

const hhmm = (t, now) => {
  const d = new Date(t), n = new Date(now), p = x => String(x).padStart(2, '0');
  if (!Number.isFinite(+d)) return '';
  return d.toDateString() === n.toDateString() || now - t < 864e5 ? `${p(d.getHours())}:${p(d.getMinutes())}` : `${p(d.getMonth() + 1)}-${p(d.getDate())}`;
};

// short form for rows: 45s, 38m, 1h 11m, 2d 4h
export function fmtShort(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  return s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m` : fmt(ms);
}

function el(start, end) {
  return Number.isFinite(start) ? `<span class="mono tm">${fmtShort(end - start)}</span>` : '';
}

function teamRow(r, now, final) {
  const cls = TEAM[r.status] ?? 'off';
  const live = !final && (r.status === 'running' || r.status === 'waiting');
  const start = ts(r.createdAt), end = live ? now : Number.isFinite(ts(r.updatedAt)) ? ts(r.updatedAt) : now;
  const elapsed = Number.isFinite(+r.elapsedMs) && r.elapsedMs !== null && r.elapsedMs !== '' ? `<span class="mono tm">${fmtShort(+r.elapsedMs)}</span>` : el(start, end);
  const sc = r.score != null && r.score !== '' ? `<span class="chip ${+r.score >= 9 ? 'mg' : 'x'}">${esc(r.score)}/10</span>`
    : r.round != null ? `<span class="chip">r${esc(r.round)}</span>` : '';
  const stage = r.stage ? `<i class="dot ${STAGE_CLS[r.stage]}" title="${r.stage}"></i>` : '';
  return { cls, sc, stage, elapsed };
}

function teamHtml(m, now, final) {
  const L2 = flat(m.team).length - m.team.length;
  const scores = m.team.map(r => r.score).filter(s => s != null && s !== '').map(Number);
  const worst = scores.length ? Math.min(...scores) : null;
  const leads = m.team.map((r, i) => {
    const { cls, sc, stage, elapsed } = teamRow(r, now, final);
    const stats = [];
    const rounds = arr(r.rounds).map(Number).filter(Number.isFinite);
    if (rounds.length) stats.push(['Rounds', `<div class="spark">${rounds.slice(-12).map((s, j, a) => `<i${j === a.length - 1 && s >= 9 ? ' class="g"' : ''} style="height:${Math.max(3, Math.round(16 * Math.min(10, s) / 10))}px" title="${esc(s)}/10"></i>`).join('')}</div>`]);
    if (r.doing) stats.push(['Doing', `<b>${esc(r.doing)}</b>`]);
    if (r.commits != null) stats.push(['Commits', `<b>${esc(r.commits)}</b>`]);
    if (r.tests != null) stats.push(['Tests', `<b>${esc(r.tests)}</b>`]);
    if (r.model) stats.push(['Model', `<b>${esc(shortModel(r.model))}</b>`]);
    if (r.openFindings != null && r.openFindings !== 0) stats.push(['Open', `<b>${esc(r.openFindings)}</b>`]);
    const links = [];
    if (threadHref(r.href)) links.push(linkChip({ kind: 'thread', label: 'Thread', href: r.href }));
    if (r.branch) links.push(linkChip({ kind: 'branch', label: r.branch, href: r.branchHref }));
    for (const p of arr(r.prs)) if (p.url || p.num) links.push(linkChip({ kind: 'pr', label: p.n ? `${p.n} ${p.state}` : `#${p.num}`, href: p.url, state: p.state }));
    for (const l of r.links) links.push(linkChip(l));
    const kids = r.children;
    const hidden = new Set();
    const done = kids.filter(k => k.status === 'done');
    if (done.length > 3) done.slice(0, -3).forEach(k => hidden.add(k));
    const kidRows = kids.filter(k => !hidden.has(k)).map(k => {
      const x = teamRow(k, now, final);
      return A(k.href, 'row', `<span class="d ${x.cls}"></span><span class="t">${esc(k.title)}</span>${x.stage}${x.sc}${x.elapsed}`, ` data-s="${x.cls}"`);
    });
    if (hidden.size) kidRows.unshift(`<div class="row tm"><span class="d ok"></span><span class="t">${hidden.size} earlier done</span></div>`);
    return `<details id="tm-${i}" data-s="${cls}"><summary><span class="car">▶</span><span class="d ${cls}"></span><span class="t">${esc(r.title)}</span>${stage}${sc}${elapsed}</summary>` +
      (stats.length ? `<div class="st">${stats.map(([k, v]) => `<div class="s"><small>${k}</small>${v}</div>`).join('')}</div>` : '') +
      (links.length ? `<div class="links">${links.join('')}</div>` : '') +
      (kidRows.length ? `<div class="kids">${kidRows.join('')}</div>` : '') + `</details>`;
  }).join('');
  return `<details id="team"><summary><span class="car">▶</span><span class="ic">⌥</span><span class="t">Team</span><span class="mono tm">${m.team.length} L1 · ${L2} L2</span>` +
    (worst != null ? `<span class="chip ${worst >= 9 ? 'mg' : 'x'}">${esc(worst)}/10</span>` : '') + `</summary><div class="body">${leads || '<div class="row tm">no agents yet</div>'}</div></details>`;
}

export function stats(m) {
  const now = m.now;
  const rows = flat(m.team);
  const count = s => rows.filter(r => r.status === s).length;
  const objs = m.objectives.filter(o => o.status !== 'dropped');
  const ring = objs.length ? { done: objs.filter(o => o.status === 'done').length, total: objs.length }
    : { done: count('done'), total: rows.length };
  const starts = [ts(m.since), ...rows.map(r => ts(r.createdAt)), ts(m._root?.createdAt)].filter(Number.isFinite);
  const start = Number.isFinite(ts(m.since)) ? ts(m.since) : starts.length ? Math.min(...starts) : now;
  const ends = [...rows.map(r => ts(r.updatedAt)), ts(m._root?.updatedAt), ...m.recent.map(e => ts(e.ts))].filter(Number.isFinite);
  const pipeline = Object.fromEntries(STAGES.map(([k]) => [k, m.where.filter(w => w.stage === k)]));
  // PRs: model prs, else chips from the thread tree (v1)
  let prs = m.prs;
  if (!prs.length) {
    const seen = new Map();
    for (const r of [...(m._root ? [m._root] : []), ...rows]) for (const p of arr(r.prs)) seen.set(p.key, p);
    prs = [...seen.values()].map(p => ({ number: p.num, url: p.url, state: p.state, n: p.n ?? 1 }));
  }
  const n = p => p.n ?? 1;
  const prOpen = prs.filter(p => (p.state ?? 'open') === 'open'), prMerged = prs.filter(p => p.state === 'merged');
  return {
    running: count('running'), waiting: count('waiting'), done: count('done'), failed: count('failed'),
    ring, start, end: ends.length ? Math.max(...ends, start) : now, pipeline, prs, prOpen,
    openCount: prOpen.reduce((a, p) => a + n(p), 0), mergedCount: prMerged.reduce((a, p) => a + n(p), 0),
  };
}

function repoPulls(url) {
  const m = /^(https:\/\/github\.com\/[^/]+\/[^/]+)/.exec(url ?? '');
  return m ? `${m[1]}/pulls` : null;
}

export function renderModel(input, { standalone = false, noRefresh = false, open = false, final: forceFinal } = {}) {
  const m = input._normalized ? input : normalize(input);
  const now = m.now;
  const final = forceFinal ?? !!m.final;
  const st = stats(m);
  const O = open ? ' open' : '';
  // hero
  const pct = st.ring.total ? Math.round(100 * st.ring.done / st.ring.total) : 0;
  const ringTxt = st.ring.total ? `${st.ring.done}/${st.ring.total}` : '–';
  const hasAsked = m.objectives.length > 0;
  const k = (f, cls, n, word) => n ? `<button class="k" data-open="team" data-f="${f}"><span class="d ${cls}"></span><b>${n}</b> ${word}</button>` : '';
  const clockEnd = final ? st.end : now;
  const clock = `<button class="k" data-open="recent" title="elapsed">⏱ <b${!final && standalone ? ` data-live data-st="${st.start}"` : ''}>${fmt(clockEnd - st.start)}</b></button>`;
  let prChip = '';
  if (st.openCount) {
    const ci = st.prOpen.some(p => p.ci === 'fail') ? ' ✗' : st.prOpen.some(p => p.ci === 'running') ? ' ◐' : st.prOpen.every(p => p.ci === 'pass') ? ' ✓' : '';
    const bad = st.prOpen.some(p => p.ci === 'fail' || p.conflict) ? 'bad' : st.prOpen.some(p => p.behind) ? 'x' : 'pr';
    const href = st.prOpen.length === 1 && st.openCount === 1 ? st.prOpen[0].url : repoPulls(st.prOpen.find(p => p.url)?.url);
    prChip = A(href, `chip ${bad}`, `${st.openCount} PR${ci}${threadHref(href) ? ' ↗' : ''}`);
  }
  if (st.mergedCount) {
    const merged = st.prs.filter(p => p.state === 'merged');
    const href = merged.length === 1 ? merged[0].url : repoPulls(merged.find(p => p.url)?.url)?.concat('?q=is%3Amerged');
    prChip += A(href, 'chip mg hide-s', `${st.mergedCount} merged${threadHref(href) ? ' ↗' : ''}`);
  }
  const flag = m.needsYou.length ? `<button class="chip x" data-open="you" title="needs you">⚑ ${m.needsYou.length}</button>`
    : final ? `<button class="chip ${st.failed ? 'x' : 'mg'}" data-open="recent">${st.failed ? 'Ended' : '✓ Done'}</button>` : '';
  const hero = `<div class="hero"><button class="ring" ${hasAsked ? 'data-open="asked"' : 'data-open="team"'} title="${hasAsked ? 'Asked' : 'Team'}: ${st.ring.done} of ${st.ring.total} done" style="background:conic-gradient(var(--ok) ${pct}%,var(--sec) 0)"><span>${ringTxt}</span></button>` +
    `<div style="flex:1;min-width:0"><div class="ttl">${esc(m.title ?? 'Team')}</div><div class="sub">` +
    k('run', 'run', st.running, 'running') + k('wait', 'wait', st.waiting, 'waiting') + k('ok', 'ok', st.done, 'done') + k('bad', 'bad', st.failed, 'failed') +
    clock + prChip + `</div></div>${flag}</div>`;
  // pipeline + where
  let pipe = '', where = '';
  if (m.where.length) {
    const ids = new Map();
    m.where.forEach((w, i) => { if (!ids.has(w.stage)) ids.set(w.stage, `w-${i}`); });
    pipe = `<div class="pipe">${STAGES.map(([key, name, cls]) => {
      const n = st.pipeline[key].length;
      return n ? `<button class="stop on" data-open="${ids.get(key)}" title="${name}"><i class="dot ${cls}"></i><span class="nm">${name}</span><span class="ct">${n}</span></button>`
        : `<button class="stop" disabled title="${name}"><i class="dot ${cls}"></i><span class="nm">${name}</span><span class="ct">–</span></button>`;
    }).join('<span class="ln"></span>')}</div>`;
    const order = [...m.where.entries()].sort((a, b) => STAGES.findIndex(s => s[0] === a[1].stage) - STAGES.findIndex(s => s[0] === b[1].stage));
    where = `<details id="where" style="border-top:none"${O}><summary style="display:none"></summary><div class="body" style="padding-left:2px">${order.map(([i, w]) => {
      const go = w.detail ?? w.branch ?? '';
      const h = threadHref(w.href);
      return A(h, 'row', `<i class="dot ${STAGE_CLS[w.stage]}"></i><span class="t">${esc(w.label)}${w.closed ? ' <span class="tm">(closed)</span>' : ''}</span><span class="go">${esc(go)}${h ? ' ' + arrow(h) : ''}</span>`, ` id="w-${i}"`);
    }).join('')}</div></details>`;
  }
  // objective strip
  const GLYPH = { done: '✓', running: '◐', waiting: '◔', blocked: '!', dropped: '−', todo: '·' };
  const strip = hasAsked ? `<div class="strip">${m.objectives.map((o, i) => `<button class="${o.status === 'done' ? '' : OBJ[o.status]}" data-obj="o-${i}" title="${esc(o.title)} · ${o.status}">${GLYPH[o.status]}</button>`).join('')}</div>` +
    `<div class="lbls">${m.objectives.map(o => `<span>${esc(o.short ?? o.title)}</span>`).join('')}</div>` : '';
  // needs you
  const you = m.needsYou.length ? `<details class="you" id="you"${O}><summary><span class="car">▶</span><span class="ic">⚑</span><span class="t">Needs you</span><span class="chip x">${m.needsYou.length}</span></summary><div class="body">${m.needsYou.map(n => {
    const h = threadHref(n.href);
    return A(h, 'row', `<span class="ic">${esc(n.icon ?? NEED_ICON[n.kind] ?? '⚑')}</span><span class="t">${esc(n.title)}</span>${n.branch ? `<span class="br hide-s">${esc(n.branch)}</span>` : ''}<span class="go">${h ? arrow(h) : ''}</span>`);
  }).join('')}</div></details>` : '';
  // asked
  let asked = '';
  if (hasAsked || m.drift.added.length || m.drift.dropped.length) {
    const mini = `<span class="mini">${m.objectives.slice(0, 24).map(o => `<i${o.status === 'done' ? '' : ` class="${OBJ[o.status]}"`}></i>`).join('')}</span>`;
    const dchips = (m.drift.added.length ? `<span class="chip x" title="done but not asked">+${m.drift.added.length}</span>` : '') +
      (m.drift.dropped.length ? `<span class="chip bad" title="asked but dropped or blocked">−${m.drift.dropped.length}</span>` : '');
    const objs = m.objectives.map((o, i) => {
      const links = o.links.map(linkChip);
      if (o.note) links.push(`<span class="chip">${esc(o.note)}</span>`);
      return `<details id="o-${i}"${O}><summary><span class="car">▶</span><span class="d ${OBJ[o.status]}"></span><span class="t">${esc(o.title)}</span>${o.stage ? `<i class="dot ${STAGE_CLS[o.stage]}" title="${o.stage}"></i>` : ''}</summary>` +
        `<div class="links">${links.join('') || `<span class="chip">${o.status}</span>`}</div></details>`;
    }).join('');
    const drift = m.drift.added.length || m.drift.dropped.length ? `<div class="row" style="flex-wrap:wrap">${m.drift.added.map(d => A(d.href, 'chip x', `＋ ${esc(d.title)}`)).join('')}${m.drift.dropped.map(d => A(d.href, 'chip bad', `− ${esc(d.title)}`)).join('')}</div>` : '';
    asked = `<details id="asked"${O}><summary><span class="car">▶</span><span class="ic">◎</span><span class="t">Asked</span>${mini}${dchips}</summary><div class="body">${objs}${drift}</div></details>`;
  }
  const team = teamHtml(m, now, final);
  // recent
  const ev = [...m.recent].filter(e => e.title).sort((a, b) => (ts(b.ts) || 0) - (ts(a.ts) || 0)).slice(0, 8);
  const recent = `<details id="recent"${O}><summary><span class="car">▶</span><span class="ic">↻</span><span class="t">Recent</span><span class="mono tm hide-s">${ev[0] ? `${hhmm(ts(ev[0].ts), now)} · ${esc(String(ev[0].title).slice(0, 28))}` : ''}</span></summary><div class="body mono">${ev.map(e => {
    const h = threadHref(e.href);
    return A(h, 'row', `<span class="tm">${hhmm(ts(e.ts), now)}</span><span class="d ${TEAM[normTeam(e.status)] ?? 'ok'}"></span><span class="t">${esc(e.title)}</span><span class="go">${h ? arrow(h) : ''}</span>`);
  }).join('') || '<div class="row tm">nothing yet</div>'}</div></details>`;
  const teamOut = open ? team.replace(/<details /g, '<details open ') : team;

  const head = (standalone && !final && !noRefresh ? '<meta http-equiv="refresh" content="30">' : '') +
    '<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">';
  const script = `<script>${JS.replace('LIVE', standalone && !final ? LIVE_JS.replace('NOW', String(now)) : '')}</script>`;
  const html = `<!doctype html><html><head>${head}<title>${esc(m.title ?? 'team')}</title><style>${CSS}${standalone ? STANDALONE_CSS : ''}</style></head>` +
    `<body><div class="od">${hero}${pipe}${where}${strip}${you}${asked}${teamOut}${recent}</div>${script}</body></html>`;
  // collapsed height: hero 62, pipeline 40, strip+labels 51, each section 39; +20 for wrapping on narrow cards
  const sections = [you, asked, team, recent].filter(Boolean).length;
  const height = Math.min(2000, Math.max(80, 62 + (pipe ? 40 : 0) + (strip ? 51 : 0) + sections * 39 + 20 + (standalone ? 32 : 0)));
  return { html, height, final, rows: flat(m.team).length };
}

// v1 snapshot {rootThreadId,title,since,now,threads[]} -> model
export function fromSnapshot(snap) {
  return { legacy: true, title: snap.title, now: snap.now, since: snap.since, rootThreadId: snap.rootThreadId, threads: snap.threads ?? [] };
}

export function render(input, opts = {}) {
  const isV1 = Array.isArray(input.threads) && !input.objectives && !input.team && !input.where;
  const m = normalize(isV1 ? fromSnapshot(input) : input, Date.now());
  if (isV1 && !m.team.length && !m._root) throw new Error(`root thread ${input.rootThreadId} not in snapshot`);
  m._normalized = true;
  const ev = evaluate(m);
  const final = opts.final ?? (isV1 ? ev.end : !!m.final);
  const r = renderModel(m, { ...opts, final });
  return { ...r, done: final, ...ev };
}

// ---------- state ----------

const KEYS = { objectives: o => o.id ?? o.title, team: t => t.threadId, prs: p => p.url ?? (p.number != null ? String(p.number) : null), needsYou: n => n.id ?? n.title, where: w => w.id ?? w.branch ?? w.label };
const META = ['threadId', 'parentThreadId', 'title', 'status', 'model', 'createdAt', 'updatedAt', 'link', 'pullRequests', 'linkedPullRequest', 'pullRequestCount', 'openPullRequestCount', 'settled', 'pendingBackgroundTasks', 'blockedOnThreadWait', 'waitingForInput'];

export function emptyState() {
  return { v: 2, rootThreadId: null, title: null, since: null, seen: {}, threads: {}, model: { objectives: [], drift: { added: [], dropped: [] }, where: [], needsYou: [], team: [], recent: [], prs: [] }, endTicks: 0, cadenceMs: null, watched: [] };
}

export function loadState(file) {
  let s;
  try { s = JSON.parse(readFileSync(file, 'utf8')); } catch { return emptyState(); }
  const e = emptyState();
  return { ...e, ...s, model: { ...e.model, ...(s.model ?? {}) } };
}

function saveJson(file, data) {
  mkdirSync(dirname(resolve(file)), { recursive: true });
  writeFileSync(file, JSON.stringify(data));
}

const isObj = v => v && typeof v === 'object' && !Array.isArray(v);
function deep(a, b) {
  if (!isObj(a) || !isObj(b)) return b;
  const o = { ...a };
  for (const [k, v] of Object.entries(b)) o[k] = isObj(v) && isObj(a[k]) ? deep(a[k], v) : v;
  return o;
}
const slug = t => String(t ?? '').toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || null;
// Merges by key; with `alt` an item that has no key match falls back to the same title, and new
// items get id = slug(title) so the next tick can reuse it (see `known`).
function mergeKeyed(list, patch, key, alt) {
  const out = [...arr(list)];
  for (const raw of arr(patch)) {
    const p = { ...asItem(raw) }, k = key(p);
    let i = k == null ? -1 : out.findIndex(x => key(x) === k);
    if (i < 0 && alt && alt(p) != null) i = out.findIndex(x => alt(x) === alt(p));
    if (alt && p.id == null && i < 0 && !p._remove) {
      let id = slug(p.title), n = 2;
      while (id && out.some(x => x.id === id)) id = `${slug(p.title)}-${n++}`;
      if (id) p.id = id;
    }
    if (p._remove) { if (i >= 0) out.splice(i, 1); continue; }
    if (i >= 0) out[i] = deep(out[i], p); else out.push(p);
  }
  return out;
}

const byTitle = x => (x?.title == null ? null : String(x.title).trim().toLowerCase());
export function mergePatch(state, patch) {
  for (const k of ['rootThreadId', 'title', 'since']) if (patch[k] != null) state[k] = patch[k];
  if (patch.final != null) state.model.final = !!patch.final;
  for (const [k, key] of Object.entries(KEYS)) {
    if (patch[k] == null) continue;
    const items = k === 'team' ? [...flattenFacts(patch.team).values()].map(({ children: _c, ...r }) => r) : patch[k];
    state.model[k] = mergeKeyed(state.model[k], items, key, k === 'objectives' || k === 'needsYou' ? byTitle : null);
  }
  if (patch.pipeline && isObj(patch.pipeline)) {
    const items = Object.entries(patch.pipeline).flatMap(([stage, l]) => arr(l).map(it => ({ ...asItem(it), stage })));
    state.model.where = mergeKeyed(state.model.where, items, KEYS.where);
  }
  if (patch.drift) for (const side of ['added', 'dropped'])
    state.model.drift[side] = mergeKeyed(state.model.drift[side], arr(patch.drift[side]).map(asItem), d => d.id ?? null, byTitle);
  if (patch.recent) addRecent(state, arr(patch.recent).map(asItem));
  // PR watch confirmations: render keeps listing a url in watch/unwatch until it is confirmed here
  const watched = new Set(arr(state.watched));
  for (const u of arr(patch.watched)) watched.add(u);
  for (const u of arr(patch.unwatched)) watched.delete(u);
  state.watched = [...watched];
  return state;
}

function addRecent(state, events) {
  const r = arr(state.model.recent);
  for (const e of events) if (e.title && !r.some(x => x.title === e.title && ts(x.ts) === ts(e.ts))) r.push(e);
  state.model.recent = r.sort((a, b) => (ts(a.ts) || 0) - (ts(b.ts) || 0)).slice(-50);
}

// Records t3_thread_list rows in the state; returns the in-scope threads whose updatedAt changed or are new.
export function changed(state, list, { root, since, title } = {}) {
  if (root) state.rootThreadId = root;
  if (since) state.since = since;
  if (title) state.title = title;
  const items = arr(Array.isArray(list) ? list : list?.threads ?? list?.items);
  const all = new Map(Object.entries(state.threads));
  for (const t of items) if (t?.threadId) all.set(t.threadId, { ...(all.get(t.threadId) ?? {}), ...pick(t) });
  const sinceMs = ts(state.since);
  const keep = new Set(state.rootThreadId ? [state.rootThreadId] : []);
  for (let grew = true; grew;) {
    grew = false;
    for (const t of all.values()) if (!keep.has(t.threadId) && keep.has(t.parentThreadId) && !isDashboard(t) && !(ts(t.createdAt) < sinceMs)) { keep.add(t.threadId); grew = true; }
  }
  const out = { changed: [], fresh: [], root: false };
  const events = [];
  for (const t of items) {
    if (!t?.threadId || !keep.has(t.threadId)) continue;
    const prev = state.threads[t.threadId];
    const u = String(t.updatedAt ?? '');
    if (state.seen[t.threadId] !== u) {
      out.changed.push(t.threadId);
      if (t.threadId === state.rootThreadId) out.root = true;
      else if (!prev) { out.fresh.push(t.threadId); events.push({ ts: t.createdAt, status: 'running', title: `▶ ${t.title ?? t.threadId}`, href: threadHref(t.link) ?? undefined }); }
      const was = prev ? statusOf(prev) : null, is = statusOf(t);
      if (t.threadId !== state.rootThreadId && (is === 'done' || is === 'failed') && was !== is)
        events.push({ ts: t.updatedAt, status: is, title: `${is === 'done' ? '✓' : '✗'} ${t.title ?? t.threadId}`, href: threadHref(t.link) ?? undefined });
    }
    state.seen[t.threadId] = u;
  }
  state.threads = Object.fromEntries([...all].filter(([id]) => keep.has(id)));
  for (const id of Object.keys(state.seen)) if (!keep.has(id)) delete state.seen[id];
  addRecent(state, events);
  // branches still on their way to main, and Main rows still waiting for a push of main, so each
  // tick re-checks them with `stages` (a push changes no thread, so nothing else would clear them)
  const recheck = w => !!w.unpushed || (normStage(w.stage) !== 'main' && !w.settled);
  // `<repo>:<branch>` when the row came from `stages`, so other repos skip it
  const refOf = w => (String(w.id ?? '').endsWith(`:${w.branch}`) ? w.id : w.branch);
  out.branches = [...new Set(arr(state.model.where).filter(w => w.branch && !w.closed && recheck(w)).map(refOf))];
  out.known = known(state);
  return out;
}

// What the board already holds, so a fresh watcher session reuses ids instead of adding copies.
export function known(state) {
  let needs = arr(state.model.needsYou);
  try { needs = normalize(stateModel(state)).needsYou; } catch { /* no root yet */ }
  const d = side => arr(state.model.drift?.[side]).map(x => ({ id: x.id, title: x.title }));
  return {
    objectives: arr(state.model.objectives).map(o => ({ id: o.id, title: o.title, status: o.status })),
    needsYou: needs.map(n => ({ id: n.id, title: n.title })),
    drift: { added: d('added'), dropped: d('dropped') },
  };
}
const pick = t => Object.fromEntries(META.filter(k => t[k] !== undefined).map(k => [k, k === 'link' ? threadHref(t[k]) ?? undefined : t[k]]).filter(([, v]) => v !== undefined));

export function stateModel(state) {
  return { ...state.model, title: state.title ?? state.model.title, since: state.since, rootThreadId: state.rootThreadId, threads: Object.values(state.threads) };
}

// Renders from the state; the card turns final only after two end:true ticks in a row.
export function renderState(state, opts = {}) {
  const m = normalize(stateModel(state), opts.now ?? Date.now());
  m._normalized = true;
  const ev = evaluate(m);
  state.endTicks = ev.end ? (Number(state.endTicks) || 0) + 1 : 0;
  const final = state.endTicks >= 2 || !!state.model.final;
  const r = renderModel(m, { ...opts, final });
  const prev = state.cadenceMs;
  // 0 only once done; while end is true but unconfirmed, tick again in 5 min to confirm it
  state.cadenceMs = final ? 0 : ev.end ? CADENCE_CONFIRM : ev.cadenceMs;
  // PR watches: list each open PR until merge gets {"watched":[url]}; list merged or closed ones (all
  // of them at the end) until merge gets {"unwatched":[url]}. Render itself never marks them.
  const watched = new Set(arr(state.watched));
  const prs = arr(state.model.prs).filter(p => safeHref(p.url));
  const watch = final ? [] : prs.filter(p => (p.state ?? 'open') === 'open' && !watched.has(p.url)).map(p => p.url);
  const unwatch = final ? [...watched] : prs.filter(p => p.state === 'merged' || p.state === 'closed').map(p => p.url).filter(u => watched.has(u));
  return { ...r, done: final, end: ev.end, why: ev.why, cadenceMs: state.cadenceMs, cadenceChanged: prev !== state.cadenceMs, watch, unwatch };
}

// ---------- stages (read-only git/gh) ----------

function githubWeb(url) {
  const m = /github\.com[:/]+([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/.exec(url ?? '');
  return m ? `https://github.com/${m[1]}/${m[2]}` : null;
}

function ciOf(rollup) {
  const list = arr(rollup);
  if (!list.length) return 'none';
  const st = list.map(c => String(c.conclusion || c.state || c.status || '').toUpperCase());
  if (st.some(s => ['FAILURE', 'ERROR', 'TIMED_OUT', 'CANCELLED', 'ACTION_REQUIRED', 'STARTUP_FAILURE'].includes(s))) return 'fail';
  if (st.some(s => ['', 'PENDING', 'IN_PROGRESS', 'QUEUED', 'EXPECTED', 'WAITING', 'REQUESTED'].includes(s))) return 'running';
  return 'pass';
}

export function prFromGh(p) {
  if (!p) return null;
  const state = String(p.state ?? '').toLowerCase();
  return {
    number: p.number, url: p.url, state: state === 'merged' ? 'merged' : state === 'closed' ? 'closed' : 'open',
    ci: ciOf(p.statusCheckRollup), review: ({ APPROVED: 'approved', CHANGES_REQUESTED: 'changes', REVIEW_REQUIRED: 'pending' })[p.reviewDecision] ?? 'none',
    behind: p.mergeStateStatus === 'BEHIND', conflict: p.mergeStateStatus === 'DIRTY', base: p.baseRefName, branch: p.headRefName,
  };
}

export function stages(repo, branches, { gh = true, main, staging } = {}) {
  const run = (cmd, args, input) => { try { return execFileSync(cmd, args, { cwd: repo, encoding: 'utf8', input, stdio: [input == null ? 'ignore' : 'pipe', 'pipe', 'ignore'], timeout: 20000, maxBuffer: 64 << 20 }).trim(); } catch { return null; } };
  const git = (...a) => run('git', a);
  const has = ref => git('rev-parse', '--verify', '-q', ref) != null;
  const count = range => Number(git('rev-list', '--count', range)) || 0;
  const patchId = diff => (diff ? run('git', ['patch-id', '--stable'], diff)?.split(/\s/)[0] || null : null);
  // Read-only "is this branch's change already in base?" for squash or rebase merges: merging it
  // into base would leave base's tree unchanged, or its whole diff matches one commit on base.
  // A ref whose net change from the merge base is empty (commit then revert, a merge of main) has
  // nothing to land, so it is never "in" base by content.
  const contentIn = (ref, base) => {
    if (!base) return false;
    const mb0 = git('merge-base', base, ref);
    if (!mb0 || git('diff', '--name-only', mb0, ref) === '') return false;
    const tree = git('merge-tree', '--write-tree', base, ref)?.split('\n')[0];
    if (tree && tree === git('rev-parse', `${base}^{tree}`)) return true;
    const mb = git('merge-base', base, ref);
    const id = mb && patchId(git('diff', mb, ref));
    if (!id) return false;
    for (const c of (git('rev-list', '--max-count=300', `${mb}..${base}`) ?? '').split('\n').filter(Boolean))
      if (patchId(git('show', '--format=', c)) === id) return true;
    return false;
  };
  if (git('rev-parse', '--git-dir') == null) throw new Error(`not a git repo: ${repo}`);
  const remotes = (git('remote') ?? '').split('\n').filter(Boolean);
  const remote = remotes.includes('origin') ? 'origin' : remotes[0] ?? null;
  const web = githubWeb(remote ? git('remote', 'get-url', remote) : null);
  const head = remote ? git('symbolic-ref', '--short', `refs/remotes/${remote}/HEAD`) : null;
  const mainName = main ?? head?.slice(remote.length + 1) ?? ['main', 'master'].find(b => has(`refs/heads/${b}`) || (remote && has(`refs/remotes/${remote}/${b}`))) ?? 'main';
  // fully qualified refs everywhere, so a tag named like a branch never wins
  const R = b => (remote && has(`refs/remotes/${remote}/${b}`) ? `refs/remotes/${remote}/${b}` : has(`refs/heads/${b}`) ? `refs/heads/${b}` : null);
  const mainRef = R(mainName);
  // local worktree merges land in the local main before any push, so it counts as Main too
  const mainRefs = [...new Set([mainRef, has(`refs/heads/${mainName}`) ? `refs/heads/${mainName}` : null].filter(Boolean))];
  const stagingName = staging ?? ['staging', 'develop', 'dev'].find(b => remote && has(`refs/remotes/${remote}/${b}`)) ?? null;
  const stagingRef = stagingName ? R(stagingName) : null;
  const current = git('rev-parse', '--abbrev-ref', 'HEAD');
  // each branch's own worktree (T3 worktree threads live there), so dirty work anywhere stays Local
  const trees = new Map();
  for (const blk of (git('worktree', 'list', '--porcelain') ?? '').split(/\n\n+/)) {
    const wt = /^worktree (.+)$/m.exec(blk)?.[1], br = /^branch refs\/heads\/(.+)$/m.exec(blk)?.[1];
    if (wt && br) trees.set(br, wt);
  }
  const dirtyIn = b => {
    const wt = trees.get(b) ?? (b === current ? repo : null);
    return !!wt && !!run('git', ['-C', wt, 'status', '--porcelain']);
  };
  // local main ahead of its remote: rows that reach Main only through it still need a push
  const localMain = has(`refs/heads/${mainName}`) ? `refs/heads/${mainName}` : null;
  const mainAhead = !!(localMain && mainRef && mainRef !== localMain && count(`${mainRef}..${localMain}`) > 0);
  const isAnc = (c, r) => git('merge-base', '--is-ancestor', c, r) != null;
  // merged with a merge commit: the tip is a later parent of a merge on main's first-parent chain
  // whose subject names the branch ("Merge branch 'x'", "Merge pull request #N from o/x"). A branch
  // only created from a merged tip, or fast-forwarded into main, has no such merge.
  const reEsc = x => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const secs = v => (/^\d+$/.test(v ?? '') ? Number(v) : null);
  const merges = new Map();
  const mergedByCommit = (b, tip, m) => {
    if (!merges.has(m)) merges.set(m, (git('log', '--first-parent', '--merges', '--max-count=500', '--format=%P%x09%ct%x09%s', m) ?? '').split('\n').filter(Boolean)
      .map(l => { const [ps, ct, ...rest] = l.split('\t'); return { parents: ps.split(' ').slice(1), at: Number(ct), subject: rest.join('\t').replace(/ into \S+$/, '') }; }));
    // whole names only: 'x' or 'origin/x', "from <owner>/x", "Merged in x (", never the x of feat/x
    const n = reEsc(b), re = new RegExp(`'(?:${reEsc(remote ?? 'origin')}/)?${n}'|^Merge pull request #\\d+ from [^\\s/]+/${n}$|^Merged in ${n} \\(`);
    // a local branch created after that merge reuses an old name (stale origin/x): no work yet
    const born = has(`refs/heads/${b}`) ? secs(/@\{(\d+)\}$/.exec((git('reflog', 'show', '--date=unix', '--format=%gd', `refs/heads/${b}`) ?? '').split('\n').pop())?.[1]) : null;
    return merges.get(m).some(x => x.parents.includes(tip) && re.test(x.subject) && (born == null || born <= x.at));
  };
  const OWN = /^(commit( \([^)]*\))?|cherry-pick|revert|am):|^(merge|pull)\b[^:]*: Merge made by/;
  const name = web ? web.split('/').pop() : basename(resolve(repo));
  const out = { repo: web ?? name, main: mainName, staging: stagingName, branches: [], where: [], prs: [] };
  // `<repo>:<branch>` (the form `changed` prints) counts only in its own repo; ':' is illegal in a branch name
  branches = [...new Set(branches.map(x => { const i = x.lastIndexOf(':'); return i < 0 ? x : x.slice(0, i) === name ? x.slice(i + 1) : null; }).filter(Boolean))];
  for (const b of branches) {
    const localRef = has(`refs/heads/${b}`) ? `refs/heads/${b}` : null, local = !!localRef;
    const remoteRef = remote && has(`refs/remotes/${remote}/${b}`) ? `refs/remotes/${remote}/${b}` : null;
    const ref = localRef ?? remoteRef;
    let pr = null;
    if (gh) {
      const raw = run('gh', ['pr', 'list', '--head', b, '--state', 'all', '--limit', '1', '--json', 'number,url,state,baseRefName,headRefName,reviewDecision,mergeStateStatus,statusCheckRollup']);
      try { pr = prFromGh(JSON.parse(raw ?? '[]')[0]); } catch { pr = null; }
    }
    const info = { branch: b, exists: !!ref, dirty: local && dirtyIn(b), pushed: !!remoteRef, ahead: 0, commits: 0, stage: null, pr };
    if (ref) {
      info.ahead = local ? (remoteRef ? count(`${remoteRef}..${ref}`) : mainRef ? count(`${mainRef}..${ref}`) : 1) : 0;
      info.commits = mainRef ? count(`${mainRef}..${ref}`) : 0;
      const prStage = pr?.state === 'merged' ? (pr.base && pr.base === stagingName ? 'staging' : 'main') : null;
      // A branch with nothing ahead of main (and no merged PR) reaches Main only through its own
      // commits: reflog entries that recorded a commit made on it (commit, amend, cherry-pick, a real
      // merge). It is Main when one of them is still in its history (so in main) or, if all were
      // reset away, when one of them landed in main by content (squash, then `reset --hard main`).
      // A branch that only synced (fast-forward merge/pull, rebase), had its commits reset away
      // unmerged, has no reflog (core.logAllRefUpdates off) or exists only on the remote is not
      // Main: Local while never pushed, Feature once pushed (`git switch -c x; git push -u`).
      // An upstream counts as "pushed" only when it is the same-name remote branch, not main
      // (`git worktree add -b X <path> origin/main`).
      const own = mainRefs.length ? Math.min(...mainRefs.map(m => count(`${m}..${ref}`))) : 0;
      const wasPushed = !!remoteRef || git('config', '--get', `branch.${b}.merge`) === `refs/heads/${b}`;
      // commits ahead of main that add nothing to a main (commit then revert, a --no-ff merge of main,
      // or work squashed into main and then synced back): judged like a branch with nothing ahead,
      // but only own commits that landed in a main count as work
      const netEmpty = own > 0 && mainRefs.length > 0 && mainRefs.some(m => { const mb = git('merge-base', m, ref); return !!mb && git('diff', '--name-only', mb, ref) === ''; });
      let noWork = false, landedIn = null;
      if (b === mainName) { /* the main branch itself: Main unless dirty, see below */ }
      else if (mainRefs.length && (own === 0 || netEmpty) && !prStage) {
        let shas = [];
        if (local) {
          // newest first; a commit replaced by the `commit (amend)` right after it no longer counts
          const log = (git('reflog', 'show', '--format=%H %gs', ref) ?? '').split('\n')
            .map(l => /^([0-9a-f]{40}) (.*)$/.exec(l)).filter(Boolean);
          shas = [...new Set(log.filter((x, i) => OWN.test(x[2]) && !(i > 0 && log[i - 1][2].startsWith('commit (amend)'))).map(x => x[1]))];
        }
        const tip = git('rev-parse', ref);
        landedIn = mainRefs.filter(m => shas.some(c => isAnc(c, m) || contentIn(c, m)));
        const evidence = own === 0
          ? shas.some(c => isAnc(c, ref)) || landedIn.length > 0 || mainRefs.some(m => isAnc(ref, m) && mergedByCommit(b, tip, m))
          : landedIn.length > 0;
        noWork = !evidence;
        if (own === 0) landedIn = null; // in main by ancestry: the usual checks below apply
      }
      const unpushed = remoteRef ? info.ahead > 0 : local && info.commits > 0;
      const inMain = mainRefs.some(m => isAnc(ref, m) || (count(`${m}..${ref}`) > 0 && contentIn(ref, m)));
      const inStaging = stagingRef && (isAnc(ref, stagingRef) || contentIn(ref, stagingRef));
      info.stage = info.dirty ? 'local' : b === mainName ? 'main'
        : noWork && !wasPushed ? 'local' : noWork ? 'feature'
        // merged PR whose remote branch is gone (or matches): main/staging even if a squash left it "ahead"
          : prStage && (!remoteRef || info.ahead === 0) ? prStage
            : remoteRef && info.ahead > 0 ? 'local'
              : landedIn?.length ? 'main'
                : inMain ? 'main' : inStaging ? 'staging' : unpushed ? 'local' : 'feature';
      // in the local main only (not yet in its remote): still Main, flagged so render asks for a push
      if (b === mainName) info.unpushed = mainAhead;
      else if (info.stage === 'main' && mainAhead && !prStage)
        info.unpushed = landedIn?.length ? !landedIn.includes(mainRef) : !isAnc(ref, mainRef) && !contentIn(ref, mainRef);
    } else if (pr?.state === 'merged') info.stage = pr.base && pr.base === stagingName ? 'staging' : 'main';
    // deleted locally and on the remote with no merged PR: merged-then-deleted or abandoned work.
    // Its old tip is unknown, so the board drops its row (merged work is already on main). If the
    // local main is ahead of its remote, the work may live only there (`merge --no-ff x; branch -d x`),
    // so a repo-level row for main (unpushed) takes its place and keeps "Push main" until main is
    // pushed; never the gone branch's own row as Main, since it may have been abandoned.
    else info.gone = true;
    out.branches.push(info);
    if (info.gone) {
      out.where.push({ id: `${name}:${b}`, branch: b, _remove: true });
      if (mainAhead && !branches.includes(mainName) && !out.where.some(w => w.id === `${name}:${mainName}`))
        out.where.push({ id: `${name}:${mainName}`, label: mainName, branch: mainName, stage: dirtyIn(mainName) ? 'local' : 'main', unpushed: true, ...(web ? { href: web } : {}) });
    }
    if (info.stage) out.where.push({
      id: `${name}:${b}`, label: b, branch: b, stage: info.stage, ...(pr?.state === 'closed' ? { closed: true } : {}),
      unpushed: !!info.unpushed,
      ...(web ? { href: info.stage === 'main' && !pr ? web : pr?.url ?? `${web}/tree/${b}` } : {}),
    });
    if (pr) out.prs.push({ ...pr, branch: b });
  }
  return out;
}

// ---------- CLI ----------

function parseArgs(argv) {
  const opts = {}, pos = [];
  const FLAGS = new Set(['standalone', 'no-refresh', 'open', 'no-gh']);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) { pos.push(a); continue; }
    const k = a.slice(2);
    if (FLAGS.has(k)) { opts[k] = true; continue; }
    const v = argv[i + 1];
    if (v == null || v.startsWith('--')) throw new Error(`--${k} needs a value`);
    opts[k] = v; i++;
  }
  return { opts, pos };
}
const readJson = f => JSON.parse(readFileSync(f === '-' ? 0 : f, 'utf8'));
const need = (opts, k) => { if (!opts[k]) throw new Error(`--${k} is required`); return opts[k]; };
const writeOut = (out, html) => { const dest = resolve(out ?? 'dashboard.html'); mkdirSync(dirname(dest), { recursive: true }); writeFileSync(dest, html); return dest; };
const print = o => console.log(JSON.stringify(o));
const renderOpts = o => ({ standalone: !!o.standalone, noRefresh: !!o['no-refresh'], open: !!o.open });

function legacy(pos, opts) {
  const snap = readJson(pos[0] ?? '-');
  let stateTarget = null;
  if (opts.state) { // v1: merge this tick's threads into the saved ones (by threadId)
    const f = resolve(opts.state);
    let prevState = {};
    try { prevState = JSON.parse(readFileSync(f, 'utf8')); } catch { /* first tick */ }
    const m = new Map((prevState.threads ?? []).map(t => [t.threadId, t]));
    for (const t of snap.threads ?? []) m.set(t.threadId, t);
    const since = Number.isFinite(ts(snap.since)) ? ts(snap.since) : null;
    const live = [...m.values()].filter(t => t.threadId === snap.rootThreadId || since == null || !(ts(t.createdAt) < since));
    const keep = new Set([snap.rootThreadId]);
    for (let grew = true; grew;) { grew = false; for (const t of live) if (!keep.has(t.threadId) && keep.has(t.parentThreadId)) { keep.add(t.threadId); grew = true; } }
    snap.threads = live.filter(t => keep.has(t.threadId));
    snap.finishedTicks = ts(prevState.since) === ts(snap.since) ? Number(prevState.finishedTicks) || 0 : 0;
    stateTarget = f;
  }
  if (snap.since != null && !Number.isFinite(ts(snap.since))) throw new Error(`since is not a time: ${snap.since}`);
  const r = render(snap, renderOpts(opts));
  let confirmed = r.done;
  if (stateTarget) { // stop only after two finished ticks in a row
    snap.finishedTicks = r.done ? (snap.finishedTicks ?? 0) + 1 : 0;
    confirmed = snap.finishedTicks >= 2;
    saveJson(stateTarget, snap);
  }
  print({ out: writeOut(opts.out, r.html), height: r.height, done: confirmed, rows: r.rows });
}

export function main(argv) {
  const [cmd, ...rest] = argv;
  const { opts, pos } = parseArgs(['changed', 'merge', 'render', 'stages'].includes(cmd) ? rest : argv);
  switch (cmd) {
    case 'changed': {
      const f = need(opts, 'state'), s = loadState(f);
      const r = changed(s, readJson(need(opts, 'threads')), { root: opts.root, since: opts.since, title: opts.title });
      saveJson(f, s); return print(r);
    }
    case 'merge': {
      const f = need(opts, 'state'), s = mergePatch(loadState(f), readJson(need(opts, 'patch')));
      saveJson(f, s);
      return print({ ok: true, objectives: s.model.objectives.length, team: s.model.team.length, where: s.model.where.length, needsYou: s.model.needsYou.length, prs: s.model.prs.length });
    }
    case 'render': {
      if (opts.state) {
        const s = loadState(opts.state);
        if (!s.rootThreadId && !s.model.team.length && !s.model.objectives.length) throw new Error('state has no root, team or objectives yet');
        const r = renderState(s, renderOpts(opts));
        saveJson(opts.state, s);
        const { html: _h, final: _f, ...o } = r;
        return print({ out: writeOut(opts.out, r.html), ...o });
      }
      const r = render(readJson(pos[0] ?? '-'), renderOpts(opts));
      return print({ out: writeOut(opts.out, r.html), height: r.height, done: r.done, end: r.end, why: r.why, cadenceMs: r.cadenceMs, rows: r.rows });
    }
    case 'stages':
      return print(stages(resolve(need(opts, 'repo')), need(opts, 'branches').split(',').map(s => s.trim()).filter(Boolean), { gh: !opts['no-gh'], main: opts.main, staging: opts.staging }));
    default:
      return legacy(pos, opts);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { main(process.argv.slice(2)); } catch (e) { console.error(e.message); process.exit(1); }
}
