#!/usr/bin/env node
// The orchestrate task card. L0 supplies the facts; this script stores, checks and draws them.
// Commands and the data shape: ../references/dashboard.md
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, rmdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const STATUSES = ['Not started', 'Working', 'In review', 'Needs you', 'Blocked', 'Done', 'Dropped'];
// The card groups tasks by who has to act. "Needs you" is always open, the rest start closed.
const SECTIONS = [
  ['Needs you', ['Needs you']],
  ['Working', ['Working', 'In review']],
  ['Others', ['Not started', 'Blocked', 'Dropped']],
  ['Done', ['Done']],
];
const TAGS = { asked: 'OG', extra: 'XTR' };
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

const round = (value, at) => {
  if (isObject(value) && 'group' in value) return fields(value, at, { group: text });
  const out = fields(value, at, {
    round: (n, where) => text(String(n), where), found: text, built: session, reviewed: session, score,
  });
  for (const key of ['round', 'found', 'built', 'reviewed', 'score']) if (!(key in out)) fail(`${at}.${key} is missing`);
  return out;
};

const TASK = {
  id: text, task: text,
  status: (value, at) => (value === 'On hold'
    ? fail(`${at}: there is no "On hold". Use Needs you if the user has to act, or Working if an agent does`) : oneOf(STATUSES)(value, at)),
  branch: text, built: text, reviewed: text, score,
  asked: text, why: text, result: text, how: text, left: text,
  // How far work on `branch` got. Leave it out once the work is merged: then `branch` is main or staging.
  at: (value, where) => (typeof value === 'string' && /^(Local|Pushed|PR #\d+)$/.test(value) ? value : fail(`${where} must be Local, Pushed or PR #<number>`)),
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
  if (data.env !== undefined) text(data.env, 'env');
  list(id)(data.threads, 'threads');
  list((lead, at) => fields(lead, at, LEAD))(data.team, 'team');
  const seen = new Set();
  for (const group of GROUPS) {
    if (!Number.isInteger(data.next[group])) fail(`next.${group} must be a number`);
    list((task, at) => {
      fields(task, at, TASK);
      for (const key of ['id', 'task', 'status']) if (!(key in task)) fail(`${at}.${key} is missing`);
      if (task.status === 'Needs you' && !task.left) fail(`${at}.left is missing: say what the user has to do`);
      if (task.at && !task.branch) fail(`${at}.at needs a branch`);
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

// Keep legacy tasks readable without writing to their file at load time.
function upgrade(task) {
  if (task.status === 'On hold') task.status = 'Needs you';
  if (task.status === 'Needs you' && task.left === undefined) {
    task.left = 'Confirm what should happen next.';
  }
  if (!Object.hasOwn(task, 'steps')) return;
  const steps = task.steps;
  delete task.steps;
  if (!isObject(steps)) return;
  const reached = step => ['Yes', 'Merged', 'Partly'].includes(step?.[0]);
  const pr = typeof steps.pr?.[1] === 'string' ? steps.pr[1].match(/PR #\d+/)?.[0] : null;
  const href = steps.pr?.[2];
  if (reached(steps.pr) && safeUrl(href) && (task.links === undefined || Array.isArray(task.links))) {
    task.links ??= [];
    if (!task.links.some(item => safeUrl(item?.[1]) === safeUrl(href))) task.links.push([pr ?? 'Pull request', href]);
  }
  if (['Yes', 'Merged'].includes(steps.main?.[0])) {
    task.branch = 'main';
    delete task.at;
  } else if (task.branch && !task.at) {
    if (reached(steps.pr) && pr) task.at = pr;
    else if (reached(steps.feature)) task.at = 'Pushed';
    else if (reached(steps.local)) task.at = 'Local';
  }
}

export function load(file) {
  let source;
  try {
    source = readFileSync(file, 'utf8');
  } catch (error) {
    fail(error.code === 'ENOENT' ? `No task file at ${file}. Run init first.` : `Cannot read ${file} (${error.code}). It was left as it is.`);
  }
  try {
    const data = JSON.parse(source);
    for (const group of GROUPS) {
      if (Array.isArray(data?.[group])) for (const task of data[group]) if (isObject(task)) upgrade(task);
    }
    if (isObject(data)) delete data.latest; // older files had a "latest" line
    return validate(data);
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
    }
    else if (key === 'env') data.env = text(value, key);
    else if (key === 'threads') data.threads = [...new Set([...data.threads, ...list(id)(value, key)])];
    else if (key === 'latest') fail('latest was removed. Put the outcome in the task’s result or the reply TLDR.');
    else if (![...GROUPS, 'team'].includes(key)) fail(`${key} is not a known field`);
  }
  for (const group of GROUPS) {
    list((item, at) => {
      if (isObject(item) && Object.hasOwn(item, 'steps')) fail(`${at}.steps was removed. Use branch and optional at.`);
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
      if (cleared.includes('branch') || (set.branch && set.branch !== task.branch)) delete task.at;
      Object.assign(task, set);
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

const lastReview = task => task.rounds?.findLast(item => !item.group)?.reviewed;
const mainThreads = data => new Set([data.thread, ...data.threads ?? []]);
const taskLeads = (data, task) => [
  ...(task.sessions ?? []),
  ...data.team.filter(lead => taskIds(lead.task ?? '').includes(task.id)).map(lead => [lead.name, lead.thread]),
];

const REPORT_LIMIT = 12000;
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
    const query = (sql, ...values) => {
      if (!statements.has(sql)) {
        const plan = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...values);
        if (plan.some(line => /^SCAN/.test(line.detail))) fail('a query has no index');
        statements.set(sql, db.prepare(sql));
      }
      return statements.get(sql).all(...values);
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

    // Reports are optional and independent of the timing queries.
    const roots = mainThreads(data);
    const reports = new Map();
    try {
      const wanted = GROUPS.flatMap(group => data[group] ?? [])
        .flatMap(task => [...taskLeads(data, task).map(item => item[1]), lastReview(task)?.[1]]);
      const child = `SELECT 1 FROM ${T}threads WHERE thread_id = ? AND CASE WHEN json_valid(payload_json) THEN
        json_extract(payload_json, '$.lineage.relationshipToParent') = 'subagent'
        OR json_type(payload_json, '$.delegatedFrom') = 'object' END`;
      const latestRun = `SELECT status FROM ${T}runs WHERE thread_id = ? ORDER BY ordinal DESC LIMIT 1`;
      const pending = ['queued', 'preparing', 'starting', 'running', 'waiting'];
      const active = `SELECT 1 FROM ${T}subagents WHERE child_thread_id = ? AND status IN (${pending.map(status => `'${status}'`).join(', ')}) LIMIT 1`;
      // Some providers omit phase. For those, use the last settled answer of a completed run.
      const message = `SELECT m.created_at AS at,
          substr(json_extract(m.payload_json, '$.text'), 1, ${REPORT_LIMIT + 1}) AS text
        FROM ${T}runs r JOIN ${T}messages m ON m.message_id = (
          SELECT candidate.message_id FROM ${T}messages candidate
          WHERE candidate.thread_id = r.thread_id AND candidate.run_id = r.run_id AND candidate.role = 'assistant'
            AND candidate.streaming = 0
            AND CASE WHEN json_valid(candidate.payload_json) THEN
              json_type(candidate.payload_json, '$.text') = 'text'
              AND trim(json_extract(candidate.payload_json, '$.text'),
                char(9,10,11,12,13,32,160,5760,8192,8193,8194,8195,8196,8197,8198,8199,8200,8201,8202,8232,8233,8239,8287,12288,65279)) <> '' END
            AND EXISTS (
              SELECT 1 FROM ${T}turn_items item
              WHERE item.thread_id = candidate.thread_id AND item.run_id = candidate.run_id
                AND item.type = 'assistant_message' AND item.status = 'completed'
                AND json_valid(item.payload_json)
                AND json_extract(item.payload_json, '$.messageId') = candidate.message_id
                AND (json_extract(item.payload_json, '$.phase') IS NULL
                  OR json_extract(item.payload_json, '$.phase') = 'final_answer')
            )
          ORDER BY candidate.created_at DESC, candidate.message_id DESC LIMIT 1
        )
        WHERE r.thread_id = ? AND r.status = 'completed'
        ORDER BY r.ordinal DESC LIMIT 1`;
      const nativeReport = `SELECT completed_at AS at, CASE WHEN json_valid(payload_json)
          THEN substr(json_extract(payload_json, '$.result'), 1, ${REPORT_LIMIT + 1}) END AS text
        FROM ${T}subagents WHERE child_thread_id = ? AND origin = 'provider_native'
          AND status = 'completed' AND completed_at IS NOT NULL
        ORDER BY completed_at DESC LIMIT 1`;
      for (const id of new Set(wanted.filter(id => id && !roots.has(id)))) {
        try {
          if (!query(child, id).length || query(active, id).length) continue;
          const run = query(latestRun, id)[0];
          if (pending.includes(run?.status)) continue;
          const last = (run && query(message, id)[0]) ?? query(nativeReport, id)[0];
          if (typeof last?.text === 'string' && last.text.trim()) reports.set(id, last);
        } catch { /* An unavailable report leaves the task readable. */ }
      }
    } catch { /* An unavailable report leaves the task readable. */ }

    try {
      const opened = query(`SELECT created_at AS at FROM ${T}threads WHERE thread_id = ?`, data.thread)[0]?.at;
      if (!opened || Number.isNaN(Date.parse(opened))) return reports.size ? { reports } : null;
      const ids = new Set(roots);
      for (const root of roots) for (const row of query(under, root)) ids.add(row.id);
      let seconds = 0;
      for (const id of ids) seconds += worked(id).seconds;
      if (!Number.isFinite(seconds)) return reports.size ? { reports } : null;
      const leads = new Map(data.team.filter(lead => lead.thread).map(lead => [lead.thread, worked(lead.thread).wall]));
      return { opened, seconds, agents: ids.size - roots.size, leads, reports };
    } catch {
      return reports.size ? { reports } : null;
    }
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
:root{--ok:var(--success,#22c55e);--run:var(--info,#3b82f6);--wait:var(--warning,#f59e0b);--mut:var(--muted-foreground,#888);--line:color-mix(in srgb,var(--foreground) 14%,transparent);--soft:color-mix(in srgb,var(--foreground) 5%,transparent);--hover:color-mix(in srgb,var(--foreground) 8%,transparent)}
*{box-sizing:border-box}body{margin:0;font:12.5px/18px var(--font-sans);color:var(--foreground)}
h1{margin:0;padding:0 8px;font-size:20px;line-height:26px;font-weight:600;letter-spacing:-.01em;text-wrap:balance}
.stats{display:grid;grid-template-columns:repeat(var(--n,5),auto);justify-content:space-between;gap:10px 20px;padding:12px 8px 12px}.stats div{display:flex;flex-direction:column;gap:1px}.stats span{color:var(--mut);font-size:11.5px;line-height:16px}.stats b{font-size:15px;line-height:20px;font-weight:600;font-variant-numeric:tabular-nums}.stats .you{color:var(--wait)}
.bar{height:3px;border-radius:2px;background:var(--hover);margin:0 8px 10px;overflow:hidden}.bar i{display:block;height:100%;background:var(--ok)}
.g{display:grid;grid-template-columns:18px minmax(0,1fr) 164px 96px 104px 36px;column-gap:10px;align-items:center;padding:7px 8px}
.g>*{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.cols{padding-block:4px;color:var(--mut);font-size:11.5px}
.sec{margin-top:6px}.sec>summary,.sh{display:flex;align-items:center;gap:8px;height:34px;padding:0 8px;border-radius:6px;background:var(--soft);font-weight:600}.sec>summary:hover{background:var(--hover)}.sec>summary span,.sh span{font-weight:400;color:var(--mut);font-variant-numeric:tabular-nums}.sec>summary::after{content:"Show";margin-left:auto;font-weight:400;color:var(--mut)}.sec[open]>summary::after{content:"Hide"}.sec[open],.sec.you{padding-bottom:6px}.sec .g,.sec .tr:first-of-type{margin-top:2px}
.sec.you>.sh b{color:var(--wait)}
.tk{display:flex;align-items:center;gap:7px;min-width:0}.tk>span:first-child{overflow:hidden;text-overflow:ellipsis}.tag{flex:none;font-size:10px;line-height:14px;font-weight:600;letter-spacing:.03em;padding:0 5px;background:var(--hover);border-radius:4px;color:var(--mut)}.tag.x{color:var(--run)}.sub{flex:none;font-size:11.5px;font-weight:400;color:var(--mut)}
summary{list-style:none;cursor:pointer}summary::-webkit-details-marker{display:none}
.t>summary{border-radius:6px}.t>summary:hover,.t[open]>summary{background:var(--hover)}summary:focus-visible,a:focus-visible{outline:2px solid var(--ring,var(--run));outline-offset:-2px}
.id{color:var(--mut);font-variant-numeric:tabular-nums}.tk{font-weight:500}.n{text-align:right;font-variant-numeric:tabular-nums}
.ok{color:var(--ok)}.c{font-size:12px}.br.main{color:var(--ok)}.br.feat{color:var(--run)}
.panel{padding:12px 8px 14px 36px}
dl{display:grid;grid-template-columns:52px minmax(0,1fr);gap:5px 12px;margin:0;max-width:600px}dt{color:var(--mut)}dd{margin:0}
.ar{width:10px;height:10px;margin-left:5px;opacity:.6}.here{color:var(--mut)}.btns{align-items:center;display:flex;flex-wrap:wrap;gap:6px;margin:12px 0 0}
.br{display:flex;gap:6px;align-items:baseline}.br>span:first-child{overflow:hidden;text-overflow:ellipsis}.at{flex:none;font-size:11px;color:var(--mut)}
.todo{display:flex;gap:10px;padding:7px 10px;border-radius:6px;background:var(--hover);margin-bottom:10px;max-width:none}.todo>span,dd{overflow-wrap:anywhere}.todo b{flex:none;font-weight:600}.g>.todo{grid-column:2/-1;margin:7px 0 3px;white-space:normal;background:color-mix(in srgb,var(--wait) 13%,transparent)}.g>.todo b{color:var(--wait)}
.rv{margin-top:12px;background:var(--soft);border-radius:8px}.rv summary{display:flex;gap:8px;align-items:center;height:32px;padding:0 10px}.rv summary b{font-weight:600}.rv summary span{color:var(--mut)}.rv summary::after{content:"Show";margin-left:auto;color:var(--mut)}.rv[open] summary::after{content:"Hide"}.rv p{margin:0;padding:8px 10px;max-width:620px}
.btn{color:inherit;text-decoration:none;border:1px solid var(--line);border-radius:6px;padding:3px 10px;font-weight:500}.btn.se{background:var(--hover);border-color:transparent}.btn:hover{border-color:var(--mut)}
.rounds{padding-bottom:6px}
.md{padding:2px 10px 10px;max-width:640px;overflow-wrap:anywhere}.md p{margin:0 0 8px;padding:0}.md ul,.md ol{margin:0 0 8px;padding-left:20px}.md li{margin:2px 0}.md code,.md pre{font:11.5px/17px var(--font-mono,monospace)}.md code{background:var(--hover);border-radius:4px;padding:1px 4px}.md pre{margin:0 0 8px;padding:8px 10px;background:var(--hover);border-radius:6px;overflow-x:auto}.md .lk{white-space:normal}
.r{display:grid;grid-template-columns:40px minmax(0,1fr) 74px 74px 36px;column-gap:12px;align-items:baseline;padding:5px 10px}
.rh{color:var(--mut);font-size:11.5px}.rg{padding:7px 10px 5px;font-weight:600}
.lk{color:inherit;text-decoration:underline;text-decoration-color:var(--mut);text-underline-offset:3px;text-decoration-thickness:1px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.lk:hover{text-decoration-color:currentColor}
.tr{display:grid;grid-template-columns:26px minmax(0,1fr) 90px 70px 70px;column-gap:10px;padding:5px 8px}.tr .lk{justify-self:start;max-width:100%}
@media(max-width:600px){.g{grid-template-columns:16px minmax(0,1fr) 104px 36px;column-gap:8px}.g>:nth-child(4),.g>:nth-child(5){display:none}.g .tk{white-space:normal}.stats{grid-template-columns:repeat(3,1fr)}
.panel{padding-left:8px}.rh{display:none}.r{grid-template-columns:14px 1fr auto auto;row-gap:2px}.r .fd{grid-column:2/4}.r .n{grid-column:4;grid-row:1}.r .lk{grid-row:2;justify-self:start}.r .lk:nth-child(3){grid-column:2}.r .lk:nth-child(4){grid-column:3/5;justify-self:end}.r .pn{grid-row:2}.r .pn:nth-child(3){grid-column:2}.r .pn:nth-child(4){grid-column:3/5;justify-self:end}.tr{grid-template-columns:26px minmax(0,1fr) 76px 58px 56px;column-gap:8px}}
`;
// T3 supplies these inside the app; a standalone page needs its own.
const FOLD_CSS = `
[hidden]{display:none!important}#old{display:flex;justify-content:space-between;width:100%;padding:6px 8px;border:0;border-radius:6px;background:var(--soft);color:var(--mut);font:inherit;cursor:pointer}#old:hover{background:var(--hover)}
`;
const PAGE_CSS = `:root{--background:#fff;--foreground:#18181b;--muted-foreground:#71717a;--secondary:#f4f4f5;--border:#e4e4e7;--success:#16a34a;--warning:#b45309;--info:#2563eb;--font-sans:system-ui,sans-serif;color-scheme:light}
@media(prefers-color-scheme:dark){:root{--background:#111113;--foreground:#ececee;--muted-foreground:#9a9aa1;--secondary:#232327;--border:#2f2f35;--success:#34d399;--warning:#fbbf24;--info:#60a5fa;color-scheme:dark}}
html{background:var(--background)}body{max-width:760px;margin:0 auto;padding:16px}
`;
const CLOCK = `(()=>{const a=document.getElementById('age'),t=Date.parse(a.dataset.t),D=${duration};setInterval(()=>{a.textContent=D((Date.now()-t)/1000)},1000)})()`;
// Cards share their draw time with sibling frames. A newer card replies to older arrivals.
const FOLD = `((thread,at)=>{
  if(parent===window)return;
  const card=document.getElementById('card'),old=document.getElementById('old');
  const mine={orchestrateCard:thread,at};
  function show(visible){
    card.hidden=!visible;
    old.lastElementChild.textContent=visible?'Hide':'Show';
    old.setAttribute('aria-expanded',String(visible));
  }
  old.onclick=()=>show(card.hidden);
  function siblings(){
    return Array.from({length:parent.length},(_,index)=>parent[index]).filter(frame=>frame!==window);
  }
  addEventListener('message',({data,source})=>{
    if(!data||data.orchestrateCard!==thread||!Number.isSafeInteger(data.at)||data.at<0
      ||Object.keys(data).length!==2||!Object.hasOwn(data,'orchestrateCard')||!Object.hasOwn(data,'at')
      ||!siblings().includes(source))return;
    if(data.at<at)source.postMessage(mine,'*');
    if(data.at>at&&old.hidden){
      show(false);
      old.hidden=false;
    }
  });
  for(const frame of siblings())frame.postMessage(mine,'*');
})`;
const ARROW = '<svg class="ar" viewBox="0 0 10 10" aria-hidden="true"><path d="M3 7l4-4M3.6 3H7v3.4" fill="none" stroke="currentColor" stroke-width="1.2"/></svg>';

function link(label, href, style, tail = '') {
  const safe = safeUrl(href);
  return safe ? `<a class="${style}" href="${e(safe)}" target="_blank" rel="noopener">${e(label)}${tail}</a>` : null;
}

// Match tokens in raw text and escape their contents exactly once.
export function markdown(source) {
  const tokens = /`([^`]+)`|\*\*([^*]+)\*\*|\[([^\[\]]+)\]\(([^()\s]+)\)/g;
  const inline = value => {
    const parts = [];
    let end = 0;
    for (const match of value.matchAll(tokens)) {
      const [token, code, bold, label, href] = match;
      parts.push(e(value.slice(end, match.index)),
        code !== undefined ? `<code>${e(code)}</code>`
          : bold !== undefined ? `<b>${e(bold)}</b>` : link(label, href, 'lk') ?? e(label));
      end = match.index + token.length;
    }
    return parts.join('') + e(value.slice(end));
  };
  const clipped = source.length > REPORT_LIMIT;
  const lines = source.slice(0, REPORT_LIMIT).split(/\r?\n/);
  const out = [];
  let list = null;
  let fence = null;
  let code = [];
  const pendingJson = [];
  const flushJson = () => out.push(...pendingJson.splice(0));
  const closeList = () => { if (list) out.push(`</${list}>`); list = null; };
  const closeFence = () => {
    const block = `<pre>${e(code.join('\n').trimEnd())}</pre>`;
    if (fence === 'json') pendingJson.push(block);
    else out.push(block);
    fence = null;
    code = [];
  };
  for (const line of lines) {
    const marker = line.match(/^ {0,3}```[ \t]*(\w*)[ \t]*$/);
    if (fence !== null) {
      if (marker && !marker[1]) closeFence();
      else code.push(line);
      continue;
    }
    if (marker) {
      closeList();
      fence = marker[1].toLowerCase();
      if (fence !== 'json') flushJson();
      continue;
    }
    if (line.trim()) flushJson();
    const item = line.match(/^\s*(?:([-*])|\d+[.)])\s+(.*)/);
    if (item) {
      const kind = item[1] ? 'ul' : 'ol';
      if (list !== kind) { closeList(); out.push(`<${kind}>`); list = kind; }
      out.push(`<li>${inline(item[2])}</li>`);
    } else {
      closeList();
      const title = line.match(/^#{1,6}\s+(.*)/);
      if (title) out.push(`<p><b>${inline(title[1])}</b></p>`);
      else if (line.trim()) out.push(`<p>${inline(line)}</p>`);
    }
  }
  closeList();
  if (fence !== null) closeFence();
  if (clipped) out.push('<p><em>Report shortened.</em></p>');
  return out.join('');
}

export function render(data, { env = null, times = null, standalone = false, open = [], now = new Date() } = {}) {
  const here = data.thread;
  const roots = mainThreads(data);
  // A session in this very thread, or one with no known address, is plain text.
  const sessionLink = ([label, id]) => (id !== here && link(label, threadUrl(env, id), 'lk')) || `<span class="pn">${e(label)}</span>`;
  const sessionButton = ([label, id]) => (id === here ? '<span class="here">Built in this thread</span>'
    : link(label, threadUrl(env, id), 'btn se', ARROW) || `<span class="here">${e(label)}</span>`);
  const facts = rows => rows.filter(([, value]) => value).map(([name, value]) => `<dt>${name}</dt><dd>${e(value)}</dd>`).join('');
  const isOpen = id => (open.includes('all') || open.includes(id) ? ' open' : '');

  const reviews = task => {
    const scored = (task.rounds ?? []).filter(item => !item.group);
    if (!scored.length) return '';
    const rows = task.rounds.map(item => (item.group ? `<div class="rg">${e(item.group)}</div>`
      : `<div class="r"><span class="id">${e(item.round)}</span><span class="fd">${e(item.found)}</span>${sessionLink(item.built)}${sessionLink(item.reviewed)}<span class="n${parseFloat(item.score) >= 9 ? ' ok' : ''}">${e(item.score)}</span></div>`)).join('');
    return `<details class="rv"><summary><b>Reviews</b><span>${scored.length} round${scored.length > 1 ? 's' : ''}, last score ${e(scored.at(-1).score)}</span></summary>${task.how ? `<p>${e(task.how)}</p>` : ''}<div class="rounds"><div class="r rh"><span>Round</span><span>What the review found</span><span>Built by</span><span>Reviewed by</span><span class="n">Score</span></div>${rows}</div></details>`;
  };

  // The newest report of the task's leads, or of its last reviewer when this thread did the work.
  const report = task => {
    const from = (list, who) => list.map(([name, id]) => ({ who: who ?? name, id, ...times?.reports?.get(id) }))
      .filter(item => item.text && !roots.has(item.id)).sort((a, b) => b.at.localeCompare(a.at))[0];
    const last = lastReview(task);
    const found = from(taskLeads(data, task)) ?? (last && from([last], 'Reviewer'));
    return found ? `<details class="rv"><summary><b>Report</b><span>${e(found.who)}</span></summary><div class="md">${markdown(found.text)}</div></details>` : '';
  };

  const todo = (task, label) => (task.left ? `<span class="todo"><b>${label}</b><span>${e(task.left)}</span></span>` : '');
  const row = (task, title) => {
    const tag = data.extra.includes(task) ? 'extra' : 'asked';
    const branch = task.branch ?? '–';
    const branchStyle = branch === 'main' ? 'main' : branch.includes('/') ? 'feat' : '';
    const buttons = (task.sessions ?? []).map(sessionButton).join('')
      + (task.links ?? []).map(([label, href]) => link(label, href, 'btn', ARROW) ?? e(label)).join('');
    const about = facts([['Asked', task.asked], ['Why', task.why], ['Result', task.result],
      ['How', !task.rounds?.some(item => !item.group) && task.how]]);
    return `<details class="t"${isOpen(task.id)}><summary class="g"><span class="id">${e(task.id)}</span><span class="tk"><span>${e(task.task)}</span><span class="tag${tag === 'extra' ? ' x' : ''}">${TAGS[tag]}</span>${task.status === title ? '' : `<span class="sub">${e(task.status)}</span>`}</span><span class="c br ${branchStyle}"><span>${e(branch)}</span>${task.at ? `<span class="at">${e(task.at)}</span>` : ''}</span><span class="c">${e(task.built ?? '–')}</span><span class="c">${e(task.reviewed ?? '–')}</span><span class="n">${e(task.score ?? '–')}</span>${title === 'Needs you' ? todo(task, 'For you') : ''}</summary>`
      + `<div class="panel">${title === 'Needs you' ? '' : todo(task, 'Left to do')}<dl>${about}</dl>${buttons && `<div class="btns">${buttons}</div>`}${report(task)}${reviews(task)}</div></details>`;
  };

  const all = [...data.asked, ...data.extra];
  const counted = data.asked.filter(task => task.status !== 'Dropped');
  const done = counted.filter(task => task.status === 'Done').length;
  const you = all.filter(task => task.status === 'Needs you').length;
  const opened = new Date(times?.opened ?? data.opened);
  const stats = [
    ['Open for', `<b id="age" data-t="${opened.toISOString()}">${duration((now - opened) / 1000)}</b>`],
    ...(times?.opened ? [['Total agent time', `<b>${duration(times.seconds)}</b>`], ['Agents used', `<b>${times.agents}</b>`]] : []),
    ['Done', `<b>${done} of ${counted.length}</b>`],
    ['Needs you', `<b class="${you ? 'you' : ''}">${you}</b>`],
  ];
  const team = data.team.map(lead => {
    const wall = times?.leads?.get(lead.thread);
    const time = wall == null ? '–' : wall < 60 ? 'under 1m' : duration(wall - (wall % 60), 2);
    return `<div class="tr"><span class="id">${e(lead.task)}</span>${sessionLink([lead.name, lead.thread])}<span>${e(lead.model ?? '–')}</span><span>${e(lead.status ?? '–')}</span><span class="n">${time}</span></div>`;
  }).join('');
  const sections = SECTIONS.map(([title, statuses]) => {
    const tasks = all.filter(task => statuses.includes(task.status));
    const you = title === 'Needs you';
    if (!tasks.length) {
      return title === 'Others' ? '' : `<div class="sec"><div class="sh"><b>${title}</b><span>${you ? 'Nothing right now' : 0}</span></div></div>\n`;
    }
    const rows = tasks.map(task => row(task, title)).join('');
    if (you) return `<div class="sec you"><div class="sh"><b>${title}</b><span>${tasks.length}</span></div>${rows}</div>\n`;
    return `<details class="sec"${tasks.some(task => isOpen(task.id)) ? ' open' : ''}><summary><b>${title}</b><span>${tasks.length}</span></summary>${rows}</details>\n`;
  }).join('');

  const foldButton = standalone ? '' : '<button id="old" type="button" aria-controls="card" aria-expanded="false" hidden><span>Older dashboard, replaced by a newer one below</span><span>Show</span></button><div id="card">';
  const foldScript = standalone ? '' : `;${FOLD}(${JSON.stringify(data.thread).replace(/</g, '\\u003c')},${now.getTime()})`;
  const html = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${e(data.project)}</title><style>${CSS}${standalone ? PAGE_CSS : FOLD_CSS}</style></head><body>
${foldButton}<h1>${e(data.project)}</h1>
<div class="stats"${times?.opened ? '' : ' style="--n:3"'}>${stats.map(([name, value]) => `<div><span>${name}</span>${value}</div>`).join('')}</div><div class="bar"><i style="width:${counted.length ? (100 * done) / counted.length : 0}%"></i></div>
<div class="g cols"><span>#</span><span>Task</span><span>Branch</span><span>Built by</span><span>Reviewed by</span><span class="n">Score</span></div>
${sections}${team && `<details class="sec"><summary><b>Team</b><span>${data.team.length} lead${data.team.length > 1 ? 's' : ''}</span></summary>${team}</details>\n`}${standalone ? '' : '</div>'}<script>${CLOCK}${foldScript}</script></body></html>
`;
  // Closed height at the 728px desktop width. T3 grows the card when a row is opened.
  const height = (standalone ? 32 : 0) + 26 * Math.ceil(data.project.length / 60) + 61 + 13 + 26
    + 3 * 40 + (all.some(task => SECTIONS[2][1].includes(task.status)) ? 40 : 0) + (you ? 6 + all.filter(task => task.status === 'Needs you')
      .reduce((sum, task) => sum + 34 + (task.left ? 24 + 18 * Math.ceil(task.left.length / 95) : 0), 0) : 6)
    + (team ? 40 : 0);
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
