#!/usr/bin/env node
// Local quota snapshots only. No network, child processes, credentials, or transcript output.
// Routing rule: send work to the provider whose unused weekly credits expire fastest
// (remaining weekly % divided by hours until the weekly reset), skipping providers near a limit.
import { constants, lstat, open, readdir, realpath } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

// Quota only rises inside a window until it resets, so an older sample understates use.
// Six hours keeps routing possible between sessions; the source shows the sample time.
export const MAX_AGE_MS = 6 * 60 * 60 * 1000;
export const FIVE_HOUR_BLOCK_PCT = 90; // Leave room in the short window for the running turn.
export const WEEKLY_BLOCK_PCT = 98;
const MAX_TAIL_BYTES = 1024 * 1024;
const MAX_FILES = 128;
const SHORT_WINDOW_MAX_MINUTES = 6 * 60;
const round = (n, d = 2) => Math.round(n * 10 ** d) / 10 ** d;
const unknown = source => ({ usedPct: null, resetsAt: null, windows: {}, remainingPct: null, hoursToReset: null, urgency: null, blocked: false, source: `unknown: ${source}` });
const iso = ms => new Date(ms).toISOString();

function epoch(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value * 1000;
  if (typeof value === 'string') return Date.parse(value);
  return NaN;
}
function fresh(timestamp, now) {
  const t = epoch(timestamp);
  return Number.isFinite(t) && t <= now + 60_000 && now - t <= MAX_AGE_MS;
}
// Usage values keep full precision; rounding happens only for display in summarize().
function windowValue(used, resetValue, now) {
  const reset = epoch(resetValue);
  if (typeof used !== 'number' || !Number.isFinite(used) || used < 0 || used > 100 || !Number.isFinite(reset) || reset <= now) return null;
  return { usedPct: used, resetsAt: iso(reset) };
}
// Two windows of the same kind: keep the fuller one. An invalid or expired duplicate is
// dropped, so it can neither hide a block nor erase a live score.
function mergeWindows(a, b) {
  if (a == null || b == null) return a ?? b;
  return a.usedPct >= b.usedPct ? a : b;
}

// Turns per-window values into one provider summary. Known limits are applied first, so an
// invalid window can never hide a block. Otherwise an invalid weekly window makes the provider
// unknown (or, with no weekly window reported, any invalid window does); an invalid short
// window alone does not.
export function summarize(windows, source, now, blockedByRejection = false) {
  const entries = Object.entries(windows);
  if (!entries.length) return unknown('no quota windows reported');
  const known = Object.fromEntries(entries.filter(([, w]) => w != null));
  const blocked = blockedByRejection || Object.values(known).some(w => w.usedPct >= 100)
    || (known.five_hour?.usedPct ?? 0) >= FIVE_HOUR_BLOCK_PCT
    || (known.weekly?.usedPct ?? 0) >= WEEKLY_BLOCK_PCT;
  // The weekly window drives routing. A short window that is missing or has just reset only
  // means its block is unknown; it does not hide valid weekly data.
  if (!blocked && ('weekly' in windows ? windows.weekly == null : entries.some(([, w]) => w == null))) return unknown('quota window missing, invalid, or expired');
  const fullest = Object.values(known).sort((a, b) => b.usedPct - a.usedPct)[0];
  const shown = Object.fromEntries(Object.entries(known).map(([k, w]) => [k, { usedPct: round(w.usedPct), resetsAt: w.resetsAt }]));
  // Urgency needs a weekly window; a short window alone cannot say when credits expire.
  const weekly = known.weekly;
  const remaining = weekly ? 100 - weekly.usedPct : null;
  const hours = weekly ? (epoch(weekly.resetsAt) - now) / 3_600_000 : null;
  const urgency = blocked ? 0 : weekly ? remaining / Math.max(hours, 1) : null;
  return {
    usedPct: fullest ? round(fullest.usedPct) : null, resetsAt: fullest?.resetsAt ?? null, windows: shown,
    remainingPct: remaining === null ? null : round(remaining), hoursToReset: hours === null ? null : round(hours),
    urgency, blocked, source,
  };
}

export function codexSnapshot(record, now) {
  // Never interpret quoted examples, tool output, or ordinary token totals as quota.
  if (record?.type !== 'event_msg' || record.payload?.type !== 'token_count' || !fresh(record.timestamp, now)) return null;
  const limits = record.payload.rate_limits;
  if (!limits || (limits.limit_id && limits.limit_id !== 'codex')) return null;
  const windows = {};
  for (const [slot, w] of [['primary', limits.primary], ['secondary', limits.secondary]]) {
    if (w == null) continue;
    const minutes = w.window_minutes ?? w.windowMinutes;
    const name = typeof minutes === 'number' ? (minutes <= SHORT_WINDOW_MAX_MINUTES ? 'five_hour' : 'weekly') : (slot === 'primary' ? 'five_hour' : 'weekly');
    const value = (w && typeof w === 'object') ? windowValue(w.used_percent ?? w.usedPercent, w.resets_at ?? w.resetsAt, now) : null;
    windows[name] = name in windows ? mergeWindows(windows[name], value) : value;
  }
  const at = epoch(record.timestamp);
  return { timestamp: at, windows, complete: true, source: 'Codex sessions: token_count.rate_limits (sampled ' + iso(at) + ')' };
}

// Reads one Claude rate_limit_event (the Claude Agent SDK message shape).
export function claudeSnapshot(event, now, timestamp = event?.timestamp, via = 'Claude transcripts') {
  if (event?.type !== 'rate_limit_event' || !fresh(timestamp, now)) return null;
  const info = event.rate_limit_info;
  if (!info || typeof info !== 'object') return null;
  const names = { five_hour: 'five_hour', seven_day: 'weekly' };
  const eventType = info.rateLimitType;
  const rejectionsWithoutReset = new Set();
  const read = (name, u, reset, status, fallbackReset) => {
    if (status === 'rejected') {
      // A rejection marks an active window full even when its utilization is missing.
      let resetAt = new Date(epoch(reset));
      if (Number.isNaN(resetAt.getTime())) resetAt = new Date(epoch(fallbackReset));
      if (Number.isNaN(resetAt.getTime())) rejectionsWithoutReset.add(name);
      return resetAt.getTime() > now ? { usedPct: 100, resetsAt: resetAt.toISOString() } : null;
    }
    return typeof u === 'number' && u >= 0 && u <= 1 ? windowValue(u * 100, reset, now) : null;
  };
  const windows = {};
  const unified = info.unifiedWindows;
  if (unified && typeof unified === 'object') {
    for (const [key, name] of Object.entries(names)) {
      const window = Object.hasOwn(unified, key) ? unified[key] : undefined;
      if (window == null) continue;
      const eventReset = eventType === key ? info.resetsAt : undefined;
      windows[name] = read(name, window.utilization, window.resetsAt, window.status, eventReset);
    }
  }
  // The event-level status names the window that triggered it; keep a rejection there.
  if (typeof eventType === 'string' && Object.hasOwn(names, eventType)) {
    const name = names[eventType];
    if (info.status === 'rejected') {
      const nestedReset = unified && Object.hasOwn(unified, eventType) ? unified[eventType]?.resetsAt : undefined;
      windows[name] = read(name, info.utilization, info.resetsAt, info.status, nestedReset) ?? windows[name] ?? null;
    } else if (!(name in windows)) {
      windows[name] = read(name, info.utilization, info.resetsAt, info.status);
    }
  }
  if (!Object.keys(windows).length) return null; // Model-specific buckets are not the whole subscription.
  const at = epoch(timestamp);
  return { timestamp: at, windows, rejectionsWithoutReset, complete: 'five_hour' in windows && 'weekly' in windows, source: via + ': rate_limit_event (sampled ' + iso(at) + ')' };
}

// T3 provider log lines look exactly like "[ISO-time] TAG: {json}" and must carry the
// incoming Claude envelope; anything else (quoted text, outgoing traffic) is ignored.
const T3_LINE = /^\[(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z)\] [A-Z]+: (\{.*\})\s*$/;
export function t3Line(line, now) {
  const match = T3_LINE.exec(line);
  if (!match) return null;
  const record = JSON.parse(match[2]);
  if (record?.provider !== 'claudeAgent' || record.event?.direction !== 'incoming' || record.event?.stage !== 'decoded') return null;
  return claudeSnapshot(record.event.payload, now, match[1], 'T3 provider logs');
}
function jsonLine(parser) { return (line, now) => parser(JSON.parse(line), now); }

// Refuses a source root if it, or any directory between home and it, is a symlink.
async function safeRoot(home, directory) {
  try { if (!(await lstat(home)).isDirectory()) return false; } catch { return false; }
  const parts = relative(home, directory).split(sep);
  let path = home;
  for (const part of parts) {
    path = join(path, part);
    try { if (!(await lstat(path)).isDirectory()) return false; } catch { return false; }
  }
  return true;
}

async function filesUnder(directory, now, accept, depth = 0) {
  if (depth > 8) return [];
  let entries;
  try { entries = await readdir(directory, { withFileTypes: true }); } catch { return []; }
  const found = await Promise.all(entries.map(async entry => {
    // Never follow symlinks or enter hidden directories (including credential stores).
    if (entry.isSymbolicLink() || entry.name.startsWith('.')) return [];
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return filesUnder(path, now, accept, depth + 1);
    if (!entry.isFile() || !accept(entry.name)) return [];
    try {
      const stat = await lstat(path);
      return stat.isFile() && stat.mtimeMs >= now - MAX_AGE_MS ? [{ path, modified: stat.mtimeMs }] : [];
    } catch { return []; }
  }));
  return found.flat();
}

async function readSnapshots(path, parse, now, realHome, home) {
  let handle;
  try {
    // O_NOFOLLOW refuses a final symlink. Then the opened file must be the same file as the
    // fully resolved path, and that path must still sit under home: a directory swapped for a
    // symlink after listing makes the resolved path differ, and the file is skipped.
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    const stat = await handle.stat();
    const real = await realpath(path);
    const expected = join(realHome, relative(home, path));
    const now2 = await lstat(real);
    if (real !== expected || now2.ino !== stat.ino || now2.dev !== stat.dev) return [];
    const length = Math.min(stat.size, MAX_TAIL_BYTES);
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, stat.size - length);
    const lines = buffer.subarray(0, bytesRead).toString('utf8').split('\n');
    if (stat.size > length) lines.shift(); // Discard the partial first line.
    const snapshots = [];
    for (const line of lines) {
      // Parse only likely metadata events, and never print the input.
      if (!line.includes('"rate_limits"') && !line.includes('"rate_limit_event"')) continue;
      try {
        const snapshot = parse(line, now);
        if (snapshot) snapshots.push(snapshot);
      } catch { /* Partial/malformed records do not establish usage. */ }
    }
    return snapshots;
  } catch { return []; } finally { await handle?.close(); }
}

// Reads every candidate file (newest 128 by modification time); no early stop, because a
// file's modification time is not a trustworthy upper bound on the events inside it.
async function collect(home, sources, now) {
  let realHome;
  try { realHome = await realpath(home); } catch { return []; }
  const lists = await Promise.all(sources.map(async s => ((await safeRoot(home, s.directory)) ? await filesUnder(s.directory, now, s.accept) : []).map(f => ({ ...f, parse: s.parse }))));
  const files = lists.flat().sort((a, b) => b.modified - a.modified).slice(0, MAX_FILES);
  // Limit open files and memory use on machines with many concurrent sessions.
  const result = [];
  for (let i = 0; i < files.length; i += 8) {
    const batch = await Promise.all(files.slice(i, i + 8).map(f => readSnapshots(f.path, f.parse, now, realHome, home)));
    result.push(...batch.flat());
  }
  return result.sort((a, b) => b.timestamp - a.timestamp);
}

// Picks the side whose unused weekly credits run out of time first. Returns null when both
// sides are known to be at a limit: the caller must not spawn and must report it.
export function recommend(codex, claude, prefer = 'codex') {
  const first = prefer === 'claude' ? 'claude' : 'codex';
  const second = first === 'codex' ? 'claude' : 'codex';
  const state = { codex, claude };
  const scored = side => state[side].usedPct !== null && !state[side].blocked && typeof state[side].urgency === 'number';
  if (scored('codex') && scored('claude')) {
    if (codex.urgency === claude.urgency) return first;
    return codex.urgency > claude.urgency ? 'codex' : 'claude';
  }
  if (scored(first)) return first;
  if (scored(second)) return second;
  // Nothing comparable. Unknown is never treated as zero, but it beats a known limit.
  if (!state[first].blocked) return first;
  if (!state[second].blocked) return second;
  return null;
}

// Fraction of a batch of parallel spawns to send to each side, proportional to urgency.
export function shares(codex, claude, pick) {
  const scored = s => s.usedPct !== null && !s.blocked && typeof s.urgency === 'number';
  if (scored(codex) && scored(claude) && codex.urgency + claude.urgency > 0) {
    // Full precision: rounding here can change how a small batch is split.
    const c = codex.urgency / (codex.urgency + claude.urgency);
    return { codex: c, claude: 1 - c };
  }
  return { codex: pick === 'codex' ? 1 : 0, claude: pick === 'claude' ? 1 : 0 };
}

export async function gate({ home = homedir(), now = Date.now(), prefer = 'codex' } = {}) {
  const [cx, cl] = await Promise.all([
    collect(home, [{ directory: join(home, '.codex', 'sessions'), accept: n => n.endsWith('.jsonl'), parse: jsonLine(codexSnapshot) }], now),
    collect(home, [
      { directory: join(home, '.t3', 'userdata', 'logs', 'provider'), accept: n => n.startsWith('events.') && n.endsWith('.log'), parse: t3Line },
      { directory: join(home, '.claude', 'projects'), accept: n => n.endsWith('.jsonl'), parse: jsonLine(claudeSnapshot) },
    ], now),
  ]);
  // Codex reports every window in each record, so the newest record wins outright.
  const codex = cx[0] ? summarize(cx[0].windows, cx[0].source, now) : unknown('no recent Codex quota snapshot in session tails');
  // Claude events may report one window at a time; take the newest report per window.
  const windows = {};
  const sources = [];
  let blockedByRejection = false;
  for (const snapshot of cl) for (const [name, w] of Object.entries(snapshot.windows)) {
    if (name in windows) continue;
    windows[name] = w;
    blockedByRejection ||= snapshot.rejectionsWithoutReset.has(name);
    if (!sources.includes(snapshot.source)) sources.push(snapshot.source);
  }
  const claude = cl.length ? summarize(windows, sources.join('; '), now, blockedByRejection) : unknown('no recent Claude quota event in T3 logs or transcripts');
  const pick = recommend(codex, claude, prefer);
  return { codex, claude, recommend: pick, shares: shares(codex, claude, pick) };
}

export function hookOutput(result) {
  return { hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: 'Local usage gate: ' + JSON.stringify(result) + '. Route to "recommend"; split parallel batches by "shares". If recommend is null, both sides are at a limit: do not spawn, report it. Urgency = weekly credits left (%) per hour until reset; higher means those credits expire sooner. Blocked means a window is near its limit. Null usage means unknown, never zero. This hook adds context and does not reroute the pending call.' } };
}

// Compare both sides with the same resolver so symlinks and path case cannot hide the CLI run.
const sameFile = (a, b) => { try { return realpathSync(a) === realpathSync(b); } catch { return false; } };
if (process.argv[1] && sameFile(fileURLToPath(import.meta.url), process.argv[1])) {
  const prefer = process.argv.includes('--prefer=claude') ? 'claude' : 'codex';
  let result;
  try { result = await gate({ prefer }); }
  catch { result = { codex: unknown('local source unavailable'), claude: unknown('local source unavailable'), recommend: prefer, shares: { codex: prefer === 'codex' ? 1 : 0, claude: prefer === 'claude' ? 1 : 0 } }; }
  console.log(JSON.stringify(process.argv.includes('--hook') ? hookOutput(result) : result));
}
