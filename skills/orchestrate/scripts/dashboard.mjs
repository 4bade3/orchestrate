#!/usr/bin/env node
// The orchestrate task card. L0 supplies the facts; this script stores, checks and draws them.
// Commands and the data shape: ../references/dashboard.md
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, rmdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const STATUSES = ['Not started', 'Working', 'In review', 'Needs you', 'Blocked', 'On hold', 'Done', 'Dropped'];
const STATES = ['Yes', 'Merged', 'No', 'Partly', 'Old version', 'Skipped', 'Not needed'];
const STEPS = { local: 'Local', feature: 'Feature branch', pr: 'Pull request', main: 'Main', use: 'In use' };
const GROUPS = ['asked', 'extra'];
const fail = message => { throw new Error(message); };
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

// ---- checks ----

// The card may only hold http(s) links: any other kind blanks it in T3.
export function safeUrl(value) {
  if (typeof value !== 'string' || !/^https?:\/\//i.test(value)) return null;
  try {
    const url = new URL(value);
    return url.username || url.password ? null : url.href;
  } catch {
    return null;
  }
}

const text = (value, at) => (typeof value === 'string' && value.trim()
  ? value.replace(/\s+/g, ' ').trim() : fail(`${at} must be text`));
const url = (value, at) => (safeUrl(value) ? value : fail(`${at} must be an http(s) link without a login in it`));
const oneOf = list => (value, at) => (list.includes(value) ? value : fail(`${at} must be one of: ${list.join(', ')}`));
const score = (value, at) => (/^(10|\d(\.\d+)?)\/10$/.test(value) ? value : fail(`${at} must look like 9/10`));
const list = check => (value, at) => (Array.isArray(value)
  ? value.map((item, i) => check(item, `${at}[${i}]`)) : fail(`${at} must be a list`));
const pair = check => (value, at) => (Array.isArray(value) && value.length === 2
  ? [text(value[0], `${at}[0]`), check(value[1], `${at}[1]`)] : fail(`${at} must be a pair`));
const id = (value, at) => (text(value, at).includes('://') ? fail(`${at}: use the thread id, not its link`) : text(value, at));
const session = pair((value, at) => (value === null ? null : id(value, at)));
// One lead may cover several tasks: "6, 8".
const taskIds = value => value.split(/[\s,]+/).filter(Boolean);

function fields(value, at, checks) {
  if (!isObject(value)) fail(`${at} must be an object`);
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key,
    Object.hasOwn(checks, key) ? checks[key](item, `${at}.${key}`) : fail(`${at}.${key} is not a known field`)]));
}

const step = (value, at) => {
  if (!Array.isArray(value) || value.length < 1 || value.length > 3) fail(`${at} must be [state, note, link]`);
  const out = [oneOf(STATES)(value[0], at), value[1] ? text(value[1], at) : ''];
  if (value[2]) out.push(url(value[2], at));
  return out;
};

const round = (value, at) => {
  if (isObject(value) && 'group' in value) return fields(value, at, { group: text });
  const out = fields(value, at, {
    round: (n, where) => text(String(n), where), found: text, built: session, reviewed: session, score,
  });
  for (const key of ['round', 'found', 'built', 'reviewed', 'score']) if (!(key in out)) fail(`${at}.${key} is missing`);
  return out;
};

const TASK = {
  id: text, task: text, status: oneOf(STATUSES), branch: text, built: text, reviewed: text, score,
  asked: text, why: text, result: text, how: text, left: text,
  steps: (value, at) => fields(value, at, Object.fromEntries(Object.keys(STEPS).map(key => [key, step]))),
  sessions: list(session), links: list(pair(url)), rounds: list(round),
};
const LEAD = { task: (value, at) => taskIds(text(value, at)).join(', '), name: text, model: text, status: text, thread: id };

// null clears a detail; a task's id, name and status cannot be cleared.
function patchFields(value, at, checks, fixed) {
  if (!isObject(value)) fail(`${at} must be an object`);
  const cleared = Object.keys(value).filter(key => value[key] === null && Object.hasOwn(checks, key) && !fixed.includes(key));
  const rest = Object.fromEntries(Object.entries(value).filter(([key]) => !cleared.includes(key)));
  return { cleared, set: fields(rest, at, checks) };
}

function validate(data) {
  if (!isObject(data) || typeof data.thread !== 'string' || !isObject(data.next)) fail('not a task file');
  text(data.project, 'project');
  if (Number.isNaN(Date.parse(data.opened))) fail('opened must be a date');
  if (data.latest !== undefined) text(data.latest, 'latest');
  if (data.env !== undefined) text(data.env, 'env');
  list(id)(data.threads, 'threads');
  list((lead, at) => fields(lead, at, LEAD))(data.team, 'team');
  const seen = new Set();
  for (const group of GROUPS) {
    if (!Number.isInteger(data.next[group])) fail(`next.${group} must be a number`);
    list((task, at) => {
      fields(task, at, TASK);
      for (const key of ['id', 'task', 'status']) if (!(key in task)) fail(`${at}.${key} is missing`);
      if (seen.has(task.id)) fail(`task ${task.id} is there twice`);
      seen.add(task.id);
    })(data[group], group);
  }
  return data;
}

// ---- the task file ----

const tasksDir = () => join(homedir(), '.agents', 'orchestrate', 'tasks');

export function threadId(env = process.env) {
  return env.T3CODE_THREAD_ID || env.CODEX_THREAD_ID || env.CLAUDE_CODE_SESSION_ID || null;
}

// Plain lower-case ids stay readable. Others get a hash, so two ids never share a file,
// not even on a disk that ignores case.
export function fileName(thread) {
  if (/^[a-z0-9][a-z0-9-]{0,79}$/.test(thread)) return `${thread}.json`;
  const slug = thread.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+/, '').slice(-60).replace(/^-+|-+$/g, '');
  return `${slug || 'thread'}_${createHash('sha256').update(thread).digest('hex').slice(0, 16)}.json`;
}

export function load(file) {
  let source;
  try {
    source = readFileSync(file, 'utf8');
  } catch (error) {
    fail(error.code === 'ENOENT' ? `No task file at ${file}. Run init first.` : `Cannot read ${file} (${error.code}). It was left as it is.`);
  }
  try {
    return validate(JSON.parse(source));
  } catch (error) {
    return fail(`${file} is damaged and was left as it is: ${error.message}. Fix it by hand or ask the user.`);
  }
}

function writeAtomic(file, content) {
  const temp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    writeFileSync(temp, content, { mode: 0o600, flag: 'wx' });
    renameSync(temp, file);
  } finally {
    rmSync(temp, { force: true });
  }
}

// One writer at a time. A lock is never taken over: that could lose the other writer's tasks.
function locked(file, work, waitMs = 10_000) {
  const lock = `${file}.lock`;
  const until = Date.now() + waitMs;
  for (;;) {
    try {
      mkdirSync(lock);
      break;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      if (Date.now() > until) fail(`${lock} is held by another writer. If no dashboard command is running, delete that folder and retry.`);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
  }
  try {
    return work();
  } finally {
    rmdirSync(lock);
  }
}

const names = data => new Map(GROUPS.flatMap(group => data[group].map(task => [task.id, `${group}: ${task.task}`])));

// Every write goes through here. `gone` is the one id the user asked to remove or rename.
export function update(file, change, { gone, waitMs } = {}) {
  load(file); // a missing or damaged file is reported before any lock is made
  return locked(file, () => {
    const before = load(file);
    const after = structuredClone(before);
    const result = change(after);
    validate(after);
    const kept = names(after);
    for (const [id, name] of names(before)) {
      if (id !== gone && kept.get(id) !== name) fail(`Refused: this would drop or rename task ${id}. Only the user can ask for that.`);
    }
    writeAtomic(file, `${JSON.stringify(after, null, 1)}\n`);
    return result;
  }, waitMs);
}

export function init(file, { project, thread, threads = [], now = new Date() }) {
  const data = {
    thread, project: text(project, 'project'), opened: now.toISOString(), threads,
    next: { asked: 1, extra: 1 }, asked: [], extra: [], team: [],
  };
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  return locked(file, () => {
    if (existsSync(file)) {
      const old = load(file);
      if (old.thread !== thread) fail(`${file} belongs to another thread.`);
      if (old.project !== data.project) fail(`This thread already has a task file, for "${old.project}". Keep that name and add tasks to it.`);
      return false;
    }
    writeAtomic(file, `${JSON.stringify(validate(data), null, 1)}\n`);
    return true;
  });
}

// 1, 2, 3 for asked tasks; A, B .. Z, AA for extra ones. A number is never used twice.
function nextId(data, group) {
  let n = data.next[group]++;
  if (group === 'asked') return String(n);
  let id = '';
  for (; n > 0; n = Math.floor((n - 1) / 26)) id = String.fromCharCode(65 + ((n - 1) % 26)) + id;
  return id;
}

export function applyPatch(data, patch) {
  if (!isObject(patch)) fail('The update must be an object');
  const added = [];
  for (const [key, value] of Object.entries(patch)) {
    if (key === 'project') {
      if (value !== data.project) fail(`Refused: the project is named "${data.project}". Only the user can ask to rename it.`);
    } else if (key === 'latest') data.latest = text(value, key);
    else if (key === 'env') data.env = text(value, key);
    else if (key === 'threads') data.threads = [...new Set([...data.threads, ...list(id)(value, key)])];
    else if (![...GROUPS, 'team'].includes(key)) fail(`${key} is not a known field`);
  }
  for (const group of GROUPS) {
    list((item, at) => {
      const { set, cleared } = patchFields(item, at, TASK, ['id', 'task', 'status']);
      let task = data[group].find(other => other.id === set.id);
      if (set.id && !task) fail(`There is no task ${set.id} under ${group}. To add a task, leave out id.`);
      if (task && set.task && set.task !== task.task) fail(`Refused: task ${task.id} is named "${task.task}". Only the user can ask to rename it.`);
      if (!task) {
        if (!set.task) fail(`${at}.task is missing`);
        if (group === 'extra' && !set.why) fail(`${at}.why is missing: say why this extra work is needed`);
        const same = GROUPS.flatMap(name => data[name]).find(other => other.task.toLowerCase() === set.task.toLowerCase());
        if (same) fail(`"${set.task}" is already task ${same.id}. Send its id to update it.`);
        task = { id: nextId(data, group), task: set.task, status: 'Not started' };
        data[group].push(task);
        added.push(task.id);
      }
      Object.assign(task, set, set.steps && { steps: { ...task.steps, ...set.steps } });
      for (const key of cleared) delete task[key];
    })(patch[group] === undefined ? [] : patch[group], group);
  }
  list((item, at) => {
    const { set, cleared } = patchFields(item, at, LEAD, ['task', 'name']);
    let lead = data.team.find(other => (set.thread ? other.thread === set.thread : other.name === set.name));
    if (!lead) {
      if (!set.name || !set.task) fail(`${at} needs a name and a task`);
      data.team.push(lead = {});
    }
    Object.assign(lead, set);
    for (const key of cleared) delete lead[key];
    const missing = taskIds(lead.task).find(wanted => !GROUPS.some(group => data[group].some(task => task.id === wanted)));
    if (missing || !lead.task) fail(`${at}.task: there is no task ${missing ?? ''}`);
  })(patch.team === undefined ? [] : patch.team, 'team');
  return added;
}

// ---- times, from T3's own records ----

const t3Data = env => join(env.T3CODE_HOME || join(homedir(), '.t3'), 'userdata');

// T3's database is private to T3, live and large. It is opened read-only, every query must use an
// index, and any problem at all means "no stats", never a broken card.
export function readTimes(data, dbPath) {
  const warn = process.emitWarning;
  let db;
  try {
    process.emitWarning = () => {}; // node:sqlite prints an experimental warning
    const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
    db = new DatabaseSync(dbPath, { readOnly: true });
    db.exec('PRAGMA busy_timeout = 2000');
    const statements = new Map();
    const query = (sql, value) => {
      if (!statements.has(sql)) {
        const plan = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(value);
        if (plan.some(line => /^SCAN/.test(line.detail))) fail('a query has no index');
        statements.set(sql, db.prepare(sql));
      }
      return statements.get(sql).all(value);
    };
    const T = 'orchestration_v2_projection_';
    const span = "sum((julianday(coalesce(completed_at, 'now')) - julianday(started_at)) * 86400) AS seconds, "
      + "(julianday(max(coalesce(completed_at, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')))) - julianday(min(started_at))) * 86400 AS wall, count(*) AS n";
    const turns = `SELECT ${span} FROM ${T}provider_turns WHERE thread_id = ? AND started_at IS NOT NULL`;
    const native = `SELECT ${span} FROM ${T}subagents WHERE child_thread_id = ? AND started_at IS NOT NULL`;
    const under = `SELECT thread_id AS id FROM ${T}threads WHERE (CASE WHEN json_valid(payload_json) `
      + "THEN json_extract(payload_json, '$.lineage.rootThreadId') END) = ?";
    // A built-in sub-agent has no turns of its own, so its start and end are used.
    const worked = id => [turns, native].map(sql => query(sql, id)[0]).find(row => row.n) ?? { seconds: 0, wall: null };

    const opened = query(`SELECT created_at AS at FROM ${T}threads WHERE thread_id = ?`, data.thread)[0]?.at;
    if (!opened || Number.isNaN(Date.parse(opened))) return null;
    const roots = new Set([data.thread, ...data.threads]);
    const ids = new Set(roots);
    for (const root of roots) for (const row of query(under, root)) ids.add(row.id);
    let seconds = 0;
    for (const id of ids) seconds += worked(id).seconds;
    if (!Number.isFinite(seconds)) return null;
    const leads = new Map(data.team.filter(lead => lead.thread).map(lead => [lead.thread, worked(lead.thread).wall]));
    return { opened, seconds, agents: ids.size - roots.size, leads };
  } catch {
    return null;
  } finally {
    process.emitWarning = warn;
    try { db?.close(); } catch { /* already closed */ }
  }
}

function readEnv(env) {
  try {
    return readFileSync(join(t3Data(env), 'environment-id'), 'utf8').trim() || null;
  } catch {
    return null;
  }
}

// ---- drawing ----

export const escape = value => String(value).replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
const e = escape;
const encode = value => encodeURIComponent(value).replace(/[!'()*.~]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
export const threadUrl = (env, thread) => (env && thread ? `https://app.t3.codes/threads/${encode(env)}/${encode(thread)}` : null);

export function duration(seconds, parts = 3) {
  let rest = Math.max(0, Math.floor(seconds));
  const out = [];
  for (const [unit, size] of [['w', 604800], ['d', 86400], ['h', 3600], ['m', 60], ['s', 1]]) {
    const n = Math.floor(rest / size);
    if (n) out.push(n + unit);
    rest -= n * size;
    if (out.length === parts) break;
  }
  return out.join(' ') || '0s';
}

const CSS = `
:root{--ok:var(--success,#22c55e);--run:var(--info,#3b82f6);--wait:var(--warning,#f59e0b);--mut:var(--muted-foreground,#888)}
*{box-sizing:border-box}body{margin:0;font:12.5px/18px var(--font-sans);color:var(--foreground)}
h1{margin:0;padding:0 8px;font-size:20px;line-height:26px;font-weight:600;letter-spacing:-.01em;text-wrap:balance}
.stats{display:grid;grid-template-columns:repeat(var(--n,5),auto);justify-content:space-between;gap:10px 20px;padding:12px 8px 12px}.stats div{display:flex;flex-direction:column;gap:1px}.stats span{color:var(--mut);font-size:11.5px;line-height:16px}.stats b{font-size:15px;line-height:20px;font-weight:600;font-variant-numeric:tabular-nums}.stats .you{color:var(--wait)}
.bar{height:3px;border-radius:2px;background:var(--secondary);margin:0 8px 10px;overflow:hidden}.bar i{display:block;height:100%;background:var(--ok)}
.g{display:grid;grid-template-columns:18px minmax(0,1fr) 72px 120px 100px 104px 36px;column-gap:10px;align-items:center;padding:0 8px;height:32px}
.g>*{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.cols{height:26px;color:var(--mut);font-size:11.5px;border-bottom:1px solid var(--border)}
.grp{padding:12px 8px 5px;font-weight:600;border-bottom:1px solid var(--border)}.grp span{font-weight:400;color:var(--mut);margin-left:6px}
details{border-bottom:1px solid var(--border)}summary{list-style:none;cursor:pointer}summary::-webkit-details-marker{display:none}
summary:hover,details[open]>summary{background:var(--secondary)}summary:focus-visible,a:focus-visible{outline:2px solid var(--ring,var(--run));outline-offset:-2px}
.id{color:var(--mut);font-variant-numeric:tabular-nums}.tk{font-weight:500}.n{text-align:right;font-variant-numeric:tabular-nums}
.ok{color:var(--ok)}.s.you{color:var(--wait);font-weight:600}.s.run{color:var(--run)}.c{font-size:12px}.br.main{color:var(--ok)}.br.feat{color:var(--run)}
.panel{padding:12px 8px 14px 36px}
dl{display:grid;grid-template-columns:52px minmax(0,1fr);gap:5px 12px;margin:0;max-width:600px}dt{color:var(--mut)}dd{margin:0}
.left{margin-top:12px}.ar{width:10px;height:10px;margin-left:5px;opacity:.6}.here{color:var(--mut)}.btns{align-items:center;display:flex;flex-wrap:wrap;gap:6px;margin:12px 0 0}
.stands{display:grid;grid-template-columns:repeat(5,minmax(0,1fr));margin-top:12px;border:1px solid var(--border);border-radius:8px;overflow:hidden}
.st{padding:8px 10px;display:flex;flex-direction:column;gap:1px;min-width:0}.st+.st{border-left:1px solid var(--border)}
.sn,.sd{color:var(--mut);font-size:11.5px;line-height:16px}.st b{font-weight:600}.st.ok b{color:var(--ok)}.st.part b{color:var(--wait)}.st.na b{color:var(--mut);font-weight:400}
.rv{margin-top:12px;border:1px solid var(--border);border-radius:8px;overflow:hidden}.rv summary{display:flex;gap:8px;align-items:center;height:32px;padding:0 10px}.rv summary b{font-weight:600}.rv summary span{color:var(--mut)}.rv summary::after{content:"Show";margin-left:auto;color:var(--mut)}.rv[open] summary::after{content:"Hide"}.rv p{margin:0;padding:8px 10px;max-width:620px}
.btn{color:inherit;text-decoration:none;border:1px solid var(--border);border-radius:6px;padding:3px 10px;font-weight:500}.btn.se{background:var(--secondary);border-color:transparent}.btn:hover{border-color:var(--mut)}
.rounds{border-top:1px solid var(--border)}
.r{display:grid;grid-template-columns:40px minmax(0,1fr) 74px 74px 36px;column-gap:12px;align-items:baseline;padding:5px 10px}.r+.r{border-top:1px solid var(--border)}
.rh{color:var(--mut);font-size:11.5px}.rg{padding:7px 10px 5px;font-weight:600;background:var(--secondary)}.rg+.r{border-top:0}
.lk{color:inherit;text-decoration:underline;text-decoration-color:var(--mut);text-underline-offset:3px;text-decoration-thickness:1px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.lk:hover{text-decoration-color:currentColor}
.team{margin-top:16px;border-top:1px solid var(--border)}.team summary{display:flex;align-items:center;gap:8px;height:32px;padding:0 8px;font-weight:600}.team summary span{font-weight:400;color:var(--mut)}.team summary::after{content:"Show";margin-left:auto;font-weight:400;color:var(--mut)}.team[open] summary::after{content:"Hide"}
.tr{display:grid;grid-template-columns:26px minmax(0,1fr) 90px 70px 70px;column-gap:10px;padding:5px 8px}.tr .lk{justify-self:start;max-width:100%}
.last{padding:10px 8px 0;color:var(--mut)}.last b{color:var(--foreground);font-weight:600}
@media(max-width:600px){.g{grid-template-columns:16px minmax(0,1fr) 72px 84px 36px;column-gap:8px;height:auto;min-height:34px;padding-block:7px}.cols{min-height:0;padding-block:3px}.g>:nth-child(5),.g>:nth-child(6){display:none}.g .tk{white-space:normal}.stats{grid-template-columns:repeat(3,1fr)}
.panel{padding-left:8px}.stands{grid-template-columns:1fr}.st{display:grid;grid-template-columns:92px 84px minmax(0,1fr);gap:8px;padding:5px 10px;align-items:baseline}.st+.st{border-left:0;border-top:1px solid var(--border)}.rh{display:none}.r{grid-template-columns:14px 1fr auto auto;row-gap:2px}.r .fd{grid-column:2/4}.r .n{grid-column:4;grid-row:1}.r .lk{grid-row:2;justify-self:start}.r .lk:nth-child(3){grid-column:2}.r .lk:nth-child(4){grid-column:3/5;justify-self:end}.r .pn{grid-row:2}.r .pn:nth-child(3){grid-column:2}.r .pn:nth-child(4){grid-column:3/5;justify-self:end}.tr{grid-template-columns:26px minmax(0,1fr) 76px 58px 56px;column-gap:8px}}
`;
// T3 supplies these inside the app; a standalone page needs its own.
const PAGE_CSS = `:root{--background:#fff;--foreground:#18181b;--muted-foreground:#71717a;--secondary:#f4f4f5;--border:#e4e4e7;--success:#16a34a;--warning:#b45309;--info:#2563eb;--font-sans:system-ui,sans-serif;color-scheme:light}
@media(prefers-color-scheme:dark){:root{--background:#111113;--foreground:#ececee;--muted-foreground:#9a9aa1;--secondary:#232327;--border:#2f2f35;--success:#34d399;--warning:#fbbf24;--info:#60a5fa;color-scheme:dark}}
html{background:var(--background)}body{max-width:760px;margin:0 auto;padding:16px}
`;
const CLOCK = `(()=>{const a=document.getElementById('age'),t=Date.parse(a.dataset.t),D=${duration};setInterval(()=>{a.textContent=D((Date.now()-t)/1000)},1000)})()`;
const ARROW = '<svg class="ar" viewBox="0 0 10 10" aria-hidden="true"><path d="M3 7l4-4M3.6 3H7v3.4" fill="none" stroke="currentColor" stroke-width="1.2"/></svg>';

function link(label, href, style, tail = '') {
  const safe = safeUrl(href);
  return safe ? `<a class="${style}" href="${e(safe)}" target="_blank" rel="noopener">${e(label)}${tail}</a>` : null;
}

export function render(data, { env = null, times = null, standalone = false, open = [], now = new Date() } = {}) {
  const here = data.thread;
  // A session in this very thread, or one with no known address, is plain text.
  const sessionLink = ([label, id]) => (id !== here && link(label, threadUrl(env, id), 'lk')) || `<span class="pn">${e(label)}</span>`;
  const sessionButton = ([label, id]) => (id === here ? '<span class="here">Built in this thread</span>'
    : link(label, threadUrl(env, id), 'btn se', ARROW) || `<span class="here">${e(label)}</span>`);
  const facts = rows => rows.filter(([, value]) => value).map(([name, value]) => `<dt>${name}</dt><dd>${e(value)}</dd>`).join('');
  const isOpen = id => (open.includes('all') || open.includes(id) ? ' open' : '');

  const steps = task => Object.entries(STEPS).map(([key, name]) => {
    const [state, note, href] = task.steps?.[key] ?? ['No', ''];
    const style = { Yes: 'ok', Merged: 'ok', No: 'no', Partly: 'part', 'Old version': 'part' }[state] ?? 'na';
    return `<div class="st ${style}"><span class="sn">${name}</span><b>${e(state)}</b><span class="sd">${(href && link(note || 'Open', href, 'lk')) || e(note)}</span></div>`;
  }).join('');

  const reviews = task => {
    const scored = (task.rounds ?? []).filter(item => !item.group);
    if (!scored.length) return '';
    const rows = task.rounds.map(item => (item.group ? `<div class="rg">${e(item.group)}</div>`
      : `<div class="r"><span class="id">${e(item.round)}</span><span class="fd">${e(item.found)}</span>${sessionLink(item.built)}${sessionLink(item.reviewed)}<span class="n${parseFloat(item.score) >= 9 ? ' ok' : ''}">${e(item.score)}</span></div>`)).join('');
    return `<details class="rv"${isOpen(task.id)}><summary><b>Reviews</b><span>${scored.length} round${scored.length > 1 ? 's' : ''}, last score ${e(scored.at(-1).score)}</span></summary>${task.how ? `<p>${e(task.how)}</p>` : ''}<div class="rounds"><div class="r rh"><span>Round</span><span>What the review found</span><span>Built by</span><span>Reviewed by</span><span class="n">Score</span></div>${rows}</div></details>`;
  };

  const row = task => {
    const style = { Done: 'ok', 'Needs you': 'you', Working: 'run', 'In review': 'run' }[task.status] ?? '';
    const branch = task.branch ?? '–';
    const branchStyle = branch === 'main' ? 'main' : branch.includes('/') ? 'feat' : '';
    const buttons = (task.sessions ?? []).map(sessionButton).join('')
      + (task.links ?? []).map(([label, href]) => link(label, href, 'btn', ARROW) ?? e(label)).join('');
    const about = facts([['Asked', task.asked], ['Why', task.why], ['Result', task.result],
      ['How', !task.rounds?.some(item => !item.group) && task.how]]);
    return `<details class="t"${isOpen(task.id)}><summary class="g"><span class="id">${e(task.id)}</span><span class="tk">${e(task.task)}</span><span class="s ${style}">${e(task.status)}</span><span class="c br ${branchStyle}">${e(branch)}</span><span class="c">${e(task.built ?? '–')}</span><span class="c">${e(task.reviewed ?? '–')}</span><span class="n">${e(task.score ?? '–')}</span></summary>`
      + `<div class="panel"><dl>${about}</dl><div class="stands">${steps(task)}</div>${task.left ? `<dl class="left">${facts([['Left', task.left]])}</dl>` : ''}${buttons && `<div class="btns">${buttons}</div>`}${reviews(task)}</div></details>`;
  };

  const all = [...data.asked, ...data.extra];
  const counted = data.asked.filter(task => task.status !== 'Dropped');
  const done = counted.filter(task => task.status === 'Done').length;
  const you = all.filter(task => task.status === 'Needs you').length;
  const opened = new Date(times?.opened ?? data.opened);
  const stats = [
    ['Open for', `<b id="age" data-t="${opened.toISOString()}">${duration((now - opened) / 1000)}</b>`],
    ...(times ? [['Total agent time', `<b>${duration(times.seconds)}</b>`], ['Agents used', `<b>${times.agents}</b>`]] : []),
    ['Done', `<b>${done} of ${counted.length}</b>`],
    ['Needs you', `<b class="${you ? 'you' : ''}">${you}</b>`],
  ];
  const team = data.team.map(lead => {
    const wall = times?.leads.get(lead.thread);
    const time = wall == null ? '–' : wall < 60 ? 'under 1m' : duration(wall - (wall % 60), 2);
    return `<div class="tr"><span class="id">${e(lead.task)}</span>${sessionLink([lead.name, lead.thread])}<span>${e(lead.model ?? '–')}</span><span>${e(lead.status ?? '–')}</span><span class="n">${time}</span></div>`;
  }).join('');
  const group = (title, tasks, note = '') => (tasks.length ? `<div class="grp">${title}${note}</div>${tasks.map(row).join('')}\n` : '');

  const html = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${e(data.project)}</title><style>${CSS}${standalone ? PAGE_CSS : ''}</style></head><body>
<h1>${e(data.project)}</h1>
<div class="stats"${times ? '' : ' style="--n:3"'}>${stats.map(([name, value]) => `<div><span>${name}</span>${value}</div>`).join('')}</div><div class="bar"><i style="width:${counted.length ? (100 * done) / counted.length : 0}%"></i></div>
<div class="g cols"><span>#</span><span>Task</span><span>Status</span><span>Branch</span><span>Built by</span><span>Reviewed by</span><span class="n">Score</span></div>
${group('You asked for', data.asked)}${group('Extra', data.extra, '<span>not something you asked for</span>')}${team && `<details class="team"><summary>Team <span>${data.team.length} lead${data.team.length > 1 ? 's' : ''}</span></summary>${team}</details>\n`}${data.latest ? `<div class="last"><b>Latest:</b> ${e(data.latest)}</div>` : ''}<script>${CLOCK}</script></body></html>
`;
  // Closed height at the 728px desktop width. T3 grows the card when a row is opened.
  const height = 16 + 26 * Math.ceil(data.project.length / 60) + 61 + 13 + 26
    + GROUPS.filter(name => data[name].length).length * 36 + all.length * 33
    + (team ? 50 : 0) + (data.latest ? 10 + 18 * Math.ceil((data.latest.length + 8) / 105) : 0);
  return { html, height: Math.min(2000, Math.max(80, height)) };
}

// ---- command line ----

const FLAGS = ['standalone', 'user-asked'];
const OPTIONS = ['project', 'thread', 'file', 'out', 'open', 'id', 'task'];

function parseArgs(argv) {
  const [command, ...rest] = argv;
  const options = { _: [] };
  while (rest.length) {
    const arg = rest.shift();
    const name = arg.replace(/^--/, '');
    if (!arg.startsWith('--')) options._.push(arg);
    else if (FLAGS.includes(name)) options[name] = true;
    else if (OPTIONS.includes(name) && rest.length) options[name] = rest.shift();
    else fail(`${arg} is not a known option, or its value is missing`);
  }
  return { command, options };
}

function known() {
  try {
    return readdirSync(tasksDir()).filter(name => name.endsWith('.json')).map(name => {
      try {
        const data = load(join(tasksDir(), name));
        return `\n  --thread ${data.thread}  (${data.project})`;
      } catch {
        return `\n  ${name} (damaged)`;
      }
    }).join('');
  } catch {
    return '';
  }
}

export function main(argv, { env = process.env, stdin = () => readFileSync(0, 'utf8') } = {}) {
  const { command, options } = parseArgs(argv);
  let thread = options.thread ?? threadId(env);
  if (!thread && command === 'init') thread = `local-${randomBytes(6).toString('hex')}`;
  if (!thread && !options.file) fail(`No thread id here. Pass the --thread that init printed. Known task files:${known() || ' none'}`);
  const file = options.file ? resolve(options.file) : join(tasksDir(), fileName(thread));
  const asked = () => options['user-asked'] || fail('Refused: only for something the user explicitly asked for. Then add --user-asked.');

  if (command === 'init') return { file, thread, created: init(file, { project: options.project, thread: thread ?? file }) };
  if (command === 'set') {
    const source = options._[0] && options._[0] !== '-' ? readFileSync(options._[0], 'utf8') : stdin();
    let patch;
    try { patch = JSON.parse(source); } catch (error) { fail(`The update is not valid JSON: ${error.message}`); }
    return { file, added: update(file, data => applyPatch(data, patch)) };
  }
  if (command === 'show') return { file, ...load(file) };
  if (command === 'remove') {
    asked();
    update(file, data => {
      const group = GROUPS.find(name => data[name].some(task => task.id === options.id)) ?? fail(`There is no task ${options.id}`);
      data[group] = data[group].filter(task => task.id !== options.id);
      data.team = data.team.flatMap(lead => {
        const left = taskIds(lead.task).filter(task => task !== options.id);
        return left.length ? [{ ...lead, task: left.join(', ') }] : [];
      });
    }, { gone: options.id });
    return { file, removed: options.id };
  }
  if (command === 'rename') {
    asked();
    if (!options.project && !(options.id && options.task)) fail('rename needs --id and --task, or --project');
    update(file, data => {
      if (options.project) data.project = options.project;
      if (options.id) {
        const task = GROUPS.flatMap(name => data[name]).find(item => item.id === options.id) ?? fail(`There is no task ${options.id}`);
        task.task = text(options.task, '--task');
      }
    }, { gone: options.id });
    return { file, renamed: options.id ?? 'project' };
  }
  if (command === 'render') {
    const data = load(file);
    const out = resolve(options.out ?? file.replace(/(\.json)?$/, '.html'));
    if (out === file) fail('--out must not be the task file');
    const card = render(data, {
      env: data.env ?? readEnv(env), times: readTimes(data, join(t3Data(env), 'statev2.sqlite')),
      standalone: options.standalone, open: options.open?.split(',') ?? [],
    });
    writeAtomic(out, card.html);
    return { out, height: card.height, title: data.project };
  }
  return fail('Commands: init, set, show, render, remove, rename. See references/dashboard.md.');
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  try {
    console.log(JSON.stringify(main(process.argv.slice(2))));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
