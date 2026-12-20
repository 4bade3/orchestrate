#!/usr/bin/env node
// Renders one self-contained HTML card of an orchestrate team tree (L0 -> L1 -> L2).
// Usage: node dashboard.mjs [snapshot.json|-] [--out file.html] [--state file.json] [--standalone [--no-refresh]]
// --state merges this snapshot's threads into a saved file by threadId (later ticks send only new data).
// Snapshot: {"rootThreadId", "title", "since": <request start, ISO or ms, optional>, "now": <ms, optional>, "threads": [<t3_thread_list items>]}
// stdout: one JSON line {out,height,done,rows}; pass `height` to html_render.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const RUNNING = new Set(['running', 'starting', 'preparing', 'queued']);
const FAILED = new Set(['failed', 'interrupted', 'rolled_back', 'cancelled']);
export const ROW_H = 28;
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

const ts = v => (typeof v === 'number' ? v : Date.parse(v)); // NaN when missing

export function statusOf(t) {
  const s = String(t.status ?? '').toLowerCase();
  if (RUNNING.has(s)) return 'running';
  if (s === 'waiting') return 'waiting';
  if (FAILED.has(s)) return 'failed';
  if (s === 'completed') return 'done';
  return t.settled ? 'done' : 'waiting'; // idle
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
  return (t.pullRequests ?? []).map(p => {
    const raw = String(p.state ?? p.status ?? '').toLowerCase();
    const state = raw.includes('merge') ? 'merged' : raw.includes('clos') ? 'closed' : 'open';
    const num = p.number ?? /(\d+)\/?$/.exec(p.url ?? '')?.[1] ?? '';
    return { key: p.url ?? `${p.repo ?? ''}#${num}`, num, state };
  });
}

export function buildTree(threads, rootId, since = null, now = Date.now()) {
  const num = v => (Number.isFinite(ts(v)) ? ts(v) : now);
  threads = threads.map(t => ({ ...t, createdAt: num(t.createdAt), updatedAt: num(t.updatedAt) }));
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
    rows.push({ t: depth === 0 && since != null ? { ...t, createdAt: since } : t, depth, status: statusOf(t), ...parseTitle(t.title), prs: prChips(t) });
    const kids = (byParent.get(t.threadId) ?? []).sort((a, b) => a.createdAt - b.createdAt);
    for (const k of kids) walk(k, depth + 1);
  };
  walk(root, 0);
  return rows;
}

export function summarize(rows, now) {
  const n = s => rows.filter(r => r.status === s).length;
  const prs = new Map();
  for (const r of rows) for (const p of r.prs) prs.set(p.key, p.state);
  const start = Math.min(...rows.map(r => ts(r.t.createdAt)));
  const active = rows.some(r => r.status === 'running' || r.status === 'waiting');
  const end = active ? now : Math.max(...rows.map(r => ts(r.t.updatedAt)));
  return {
    running: n('running'), waiting: n('waiting'), done: n('done'), failed: n('failed'),
    prOpen: [...prs.values()].filter(s => s === 'open').length,
    prMerged: [...prs.values()].filter(s => s === 'merged').length,
    start, end, finished: !active,
  };
}

export function fmt(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60);
  return h ? `${h}h ${String(m).padStart(2, '0')}m` : m ? `${m}m ${String(s % 60).padStart(2, '0')}s` : `${s}s`;
}

const CSS = `
.od{font:13px/1.2 var(--font-sans,system-ui,sans-serif);color:var(--foreground);max-width:720px}
.od *{box-sizing:border-box}
.hd{display:flex;gap:12px;align-items:center;height:32px;padding:0 2px;border-bottom:1px solid var(--border);font-variant-numeric:tabular-nums;white-space:nowrap;overflow:hidden}
.hd b{font-weight:600}.hd .sp{flex:1}
.c{display:flex;align-items:center;gap:6px}.c i{display:block}
.c.running .d{background:var(--info);animation:p 1.6s ease-in-out infinite}.c.waiting .d{background:var(--warning)}.c.done .d{background:var(--success)}.c.failed .d{background:var(--destructive)}
.r{display:flex;align-items:center;gap:8px;height:${ROW_H}px;white-space:nowrap}
.r .tr{flex:none;display:flex;align-self:stretch}
.r .tr i{width:16px;border-left:1px solid var(--border)}
.d{flex:none;width:8px;height:8px;border-radius:50%}
.running .d{background:var(--info);animation:p 1.6s ease-in-out infinite}
.waiting .d{background:var(--warning)}
.done .d{background:var(--success)}
.failed .d{background:var(--destructive)}
.l0 .t{font-weight:600}
.t{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis}
.done:not(.l0) .t{color:var(--muted-foreground,var(--muted))}
.b{flex:none;font:11px var(--font-mono,monospace);padding:2px 6px;border-radius:calc(var(--radius,8px)/2);background:var(--secondary,transparent);border:1px solid var(--border);color:var(--muted-foreground,var(--muted))}
.b.s{color:var(--foreground)}
.b.pr{border-color:var(--info);color:var(--info)}
.b.pr.merged{border-color:var(--success);color:var(--success)}
.b.pr.closed{border-color:var(--destructive);color:var(--destructive)}
.e{flex:none;width:58px;text-align:right;font-variant-numeric:tabular-nums;color:var(--muted-foreground,var(--muted))}
@keyframes p{50%{opacity:.35}}
@media(max-width:480px){.b.mo{display:none}.e{width:50px}}
@media(prefers-reduced-motion:reduce){.running .d{animation:none}}
`;
const STANDALONE_CSS = `
:root{--background:#fff;--foreground:#1a1a1a;--muted-foreground:#6b6b6b;--secondary:#f4f4f5;--border:#e4e4e7;--success:#16a34a;--warning:#d97706;--destructive:#dc2626;--info:#2563eb;--radius:8px}
@media(prefers-color-scheme:dark){:root{--background:#161618;--foreground:#ececec;--muted-foreground:#9a9a9f;--secondary:#232326;--border:#34343a;--success:#4ade80;--warning:#fbbf24;--destructive:#f87171;--info:#60a5fa}}
body{background:var(--background);margin:0;padding:16px}
`;

const MAX_ROWS = 66; // html_render allows 2000px: 40 + rows * 28 + 16

// Keep the card short: when a lead has more than 3 finished worker rows, show the
// latest one plus a single "N done" row. Running, waiting and failed rows always show.
export function fold(rows) {
  const parentOf = new Map(rows.map(r => [r.t.threadId, r.t.parentThreadId]));
  const groups = new Map();
  for (const r of rows) if (r.depth >= 2 && r.status === 'done') {
    const k = parentOf.get(r.t.threadId);
    groups.set(k, [...(groups.get(k) ?? []), r]);
  }
  const hide = new Set();
  const summaries = new Map();
  for (const g of groups.values()) {
    if (g.length <= 3) continue;
    const gone = g.slice(0, -1);
    gone.forEach(r => hide.add(r.t.threadId));
    const best = Math.max(...gone.map(r => r.score ?? -1));
    summaries.set(gone[0].t.threadId, { t: { threadId: `${gone[0].t.threadId}+`, title: `${gone.length} done`, createdAt: gone[0].t.createdAt, updatedAt: gone[0].t.updatedAt }, depth: gone[0].depth, status: 'done', round: null, score: best >= 0 ? best : null, prs: [], summary: true });
  }
  let out = [];
  for (const r of rows) {
    if (summaries.has(r.t.threadId)) out.push(summaries.get(r.t.threadId));
    if (!hide.has(r.t.threadId)) out.push(r);
  }
  for (let i = 1; out.length > MAX_ROWS && i < out.length;) out[i].status === 'done' && out[i].depth > 0 ? out.splice(i, 1) : i++;
  return out.slice(0, MAX_ROWS);
}

export function render(snapshot, { standalone = false, noRefresh = false } = {}) {
  const now0 = Number.isFinite(+snapshot.now) ? +snapshot.now : Date.now();
  const since = snapshot.since != null && Number.isFinite(ts(snapshot.since)) ? ts(snapshot.since) : null;
  const now = now0;
  const all = buildTree(snapshot.threads ?? [], snapshot.rootThreadId, since, now);
  const sum = summarize(all, now);
  const rows = fold(all);
  const el = (start, end, live) =>
    `<span class="e" data-s="${start}"${live ? ' data-live' : ''}>${fmt((live ? now : end) - start)}</span>`;
  const body = rows.map(({ t, depth, status, round, score, prs, summary }) => {
    const start = ts(t.createdAt), live = status === 'running' || status === 'waiting';
    const shown = String(t.title ?? '').replace(SCORE_RE, '').trim();
    const rs = [round != null && !/round/i.test(t.title) ? `r${round}` : '', score != null ? `${score}/10` : ''].filter(Boolean).join(' · ');
    const model = t.model ? shortModel(t.model) : '';
    return `<div class="r ${status} l${Math.min(depth, 2)}" title="${esc(t.title)} (${status})">` +
      `<span class="tr">${'<i></i>'.repeat(depth)}</span><span class="d"></span><span class="t">${esc(shown)}</span>` +
      (rs ? `<span class="b s">${esc(rs)}</span>` : '') +
      prs.map(p => `<span class="b pr ${p.state}">${p.num ? '#' + esc(p.num) + ' ' : ''}${p.state}</span>`).join('') +
      (model ? `<span class="b mo">${esc(model)}</span>` : '') +
      (summary ? '<span class="e"></span>' : el(start, ts(t.updatedAt), live)) + `</div>`;
  }).join('');
  const cnt = (k, n) => n ? `<span class="c ${k}" title="${k}"><i class="d"></i><b>${n}</b></span>` : '';
  const allDone = sum.finished && !sum.failed;
  const hd = `<div class="hd">` +
    (allDone ? `<span class="c done"><i class="d"></i><b>Done</b></span>` :
      cnt('running', sum.running) + cnt('waiting', sum.waiting) + cnt('done', sum.done) + cnt('failed', sum.failed)) +
    `<span class="sp"></span>` +
    (sum.prOpen ? `<span class="b pr">${sum.prOpen} open</span>` : '') +
    (sum.prMerged ? `<span class="b pr merged">${sum.prMerged} merged</span>` : '') +
    `<span class="e" style="width:auto" data-s="${sum.start}"${sum.finished ? '' : ' data-live'}>${fmt(sum.end - sum.start)}</span></div>`;
  const final = sum.finished;
  const head = (standalone && !final && !noRefresh ? '<meta http-equiv="refresh" content="30">' : '') +
    '<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">';
  const script = final ? '' :
    `<script>(function(){var f=function(ms){var s=Math.max(0,Math.floor(ms/1e3)),h=Math.floor(s/3600),m=Math.floor(s%3600/60);return h?h+"h "+String(m).padStart(2,"0")+"m":m?m+"m "+String(s%60).padStart(2,"0")+"s":s+"s"},o=Date.now()-${now};setInterval(function(){document.querySelectorAll("[data-live]").forEach(function(e){e.textContent=f(Date.now()-o-+e.dataset.s)})},1e3)})()</script>`;
  const html = `<!doctype html><html><head>${head}<title>${esc(snapshot.title ?? 'team')}</title><style>${CSS}${standalone ? STANDALONE_CSS : ''}</style></head><body><div class="od">${hd}${body}</div>${script}</body></html>`;
  return { html, height: Math.min(2000, 40 + rows.length * ROW_H + 16), done: final, rows: rows.length };
}

function main(argv) {
  const args = argv.filter(a => !a.startsWith('--'));
  const flag = n => argv.includes(`--${n}`);
  const oi = argv.indexOf('--out');
  const out = oi >= 0 ? argv[oi + 1] : null;
  const stateFile = argv.indexOf('--state') >= 0 ? argv[argv.indexOf('--state') + 1] : null;
  const input = args.filter(a => a !== out && a !== stateFile)[0] ?? '-';
  const snap = JSON.parse(readFileSync(input === '-' ? 0 : input, 'utf8'));
  const si = argv.indexOf('--state');
  if (si >= 0) { // merge this tick's threads into the saved ones (by threadId); keeps last known values
    const f = resolve(argv[si + 1]);
    let old = [];
    try { old = JSON.parse(readFileSync(f, 'utf8')).threads ?? []; } catch { /* first tick */ }
    const m = new Map(old.map(t => [t.threadId, t]));
    for (const t of snap.threads ?? []) m.set(t.threadId, t);
    const since = Number.isFinite(ts(snap.since)) ? ts(snap.since) : null;
    snap.threads = [...m.values()].filter(t => t.threadId === snap.rootThreadId || since == null || !(ts(t.createdAt) < since));
    mkdirSync(dirname(f), { recursive: true });
    writeFileSync(f, JSON.stringify(snap));
  }
  const r = render(snap, { standalone: flag('standalone'), noRefresh: flag('no-refresh') });
  const dest = resolve(out ?? 'dashboard.html');
  mkdirSync(dirname(dest), { recursive: true });
  writeFileSync(dest, r.html);
  console.log(JSON.stringify({ out: dest, height: r.height, done: r.done, rows: r.rows }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { main(process.argv.slice(2)); } catch (e) { console.error(e.message); process.exit(1); }
}
