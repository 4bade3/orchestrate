#!/usr/bin/env node
// The orchestrate task card. L0 supplies the facts; this script stores, checks and draws them.
// Commands and the data shape: ../references/dashboard.md
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, rmdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const STATUSES = ['Not started', 'Working', 'In review', 'Needs you', 'Blocked', 'Done', 'Dropped'];
// The card groups tasks by who has to act. "Needs you" starts open.
const SECTIONS = [
  ['Needs you', ['Needs you']],
  ['Working', ['Working', 'In review']],
  ['Others', ['Not started', 'Blocked', 'Dropped']],
  ['Done', ['Done']],
];
const TAGS = { asked: 'OG', extra: 'XTR' };
const STATUS_MARKS = { 'Needs you': '◇', Working: '◔', 'In review': '◑', 'Not started': '○', Blocked: '!', Done: '✓', Dropped: '−' };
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

const nonblankText = (value, at) => (typeof value === 'string' && value.trim()
  ? value : fail(`${at} must be text`));
const text = (value, at) => nonblankText(value, at).replace(/\s+/g, ' ').trim();
const requirementKey = (value, at) => /[\r\n]/.test(value)
  ? value.replace(/\r\n?/g, '\n') : text(value, at).toLowerCase();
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

const decision = (value, at) => {
  const out = fields(value, at, {
    description: text,
    options: list((option, where) => {
      const result = fields(option, where, { label: text, requirement: nonblankText, recommended: (v, loc) => typeof v === 'boolean' ? v : fail(`${loc} must be true or false`), why: text });
      for (const key of ['label', 'requirement', 'recommended']) if (!(key in result)) fail(`${where}.${key} is missing`);
      if (result.recommended && !result.why) fail(`${where}.why is missing`);
      return result;
    }),
  });
  if (!out.description) fail(`${at}.description is missing`);
  if (!out.options || out.options.length !== 3) fail(`${at}.options must contain exactly three options`);
  if (out.options.filter(option => option.recommended).length !== 1) fail(`${at}.options must have exactly one recommendation`);
  const labels = new Set(out.options.map(option => option.label.toLowerCase()));
  const requirements = new Set(out.options.map(option => requirementKey(option.requirement, at)));
  if (labels.size !== 3) fail(`${at}.options must have distinct labels`);
  if (requirements.size !== 3) fail(`${at}.options must have distinct requirements`);
  return out;
};

const TASK = {
  id: text, task: text,
  status: (value, at) => (value === 'On hold'
    ? fail(`${at}: there is no "On hold". Use Needs you if the user has to act, or Working if an agent does`) : oneOf(STATUSES)(value, at)),
  branch: text, built: text, reviewed: text, score,
  asked: text, why: text, result: text, how: text, left: text, decision,
  // Record verified release stages explicitly.
  at: (value, where) => (typeof value === 'string' && /^(Local|Pushed|Merged|Staging|Production|PR #\d+)$/.test(value) ? value : fail(`${where} must be Local, Pushed, Merged, Staging, Production or PR #<number>`)),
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
    if (!['Staging', 'Production'].includes(task.at)) task.at = 'Merged';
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
      if ((set.status ?? task?.status) === 'Needs you') {
        if (cleared.includes('left') || !(set.left ?? task?.left)) fail(`${at}.left is missing: say what the user has to do`);
        const entersNeedsYou = task?.status !== 'Needs you';
        const changesPrompt = set.left !== undefined && set.left !== task?.left;
        const removesDecision = task?.decision && cleared.includes('decision');
        if ((entersNeedsYou || changesPrompt || removesDecision) && !set.decision) {
          fail(`${at}.decision is missing: describe the decision and give three options`);
        }
      }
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
const taskSessions = (data, task) => [
  ...taskLeads(data, task),
  ...(task.rounds ?? []).filter(round => !round.group).flatMap(round => [round.built, round.reviewed]),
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
    const end = "coalesce(julianday(completed_at), CASE WHEN completed_at IS NULL THEN julianday('now') END)";
    const start = 'julianday(started_at)';
    const span = `sum((${end} - ${start}) * 86400) AS seconds, (max(${end}) - min(${start})) * 86400 AS wall`;
    const turns = `SELECT ${span} FROM ${T}provider_turns WHERE thread_id = ? AND ${end} >= ${start}`;
    const native = `SELECT ${span} FROM ${T}subagents WHERE child_thread_id = ? AND ${end} >= ${start}`;
    const under = `SELECT thread_id AS id FROM ${T}threads WHERE (CASE WHEN json_valid(payload_json) `
      + "THEN json_extract(payload_json, '$.lineage.rootThreadId') END) = ?";
    // A built-in sub-agent has no turns of its own, so its start and end are used.
    const work = new Map();
    const worked = id => {
      if (!work.has(id)) {
        const turn = query(turns, id)[0];
        work.set(id, turn.seconds === null ? query(native, id)[0] : turn);
      }
      return work.get(id);
    };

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
      const byThread = new Map(Array.from(ids, id => [id, worked(id).seconds]));
      const measured = [...byThread.values()].filter(Number.isFinite);
      const seconds = measured.length ? measured.reduce((sum, time) => sum + time, 0) : null;
      // A recorded team thread can predate this project's lineage. Its time is useful on
      // the task, while the project total still covers only the root threads and their agents.
      for (const task of GROUPS.flatMap(group => data[group] ?? [])) {
        for (const [, id] of taskSessions(data, task)) {
          if (id && !byThread.has(id)) byThread.set(id, worked(id).seconds);
        }
      }
      const leads = new Map(data.team.filter(lead => lead.thread).map(lead => [lead.thread, worked(lead.thread).wall]));
      return { opened, seconds, agents: ids.size - roots.size, projectThreads: ids, byThread, leads, reports };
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
:root{
  --ink:var(--foreground,CanvasText);
  --panel:color-mix(in srgb,var(--ink) 6%,var(--background,Canvas));
  --recess:color-mix(in oklab,var(--panel) 94%,black);
  --line:color-mix(in srgb,var(--ink) 14%,transparent);
  --control-line:color-mix(in srgb,var(--ink) 46%,var(--panel));
  --hover:color-mix(in srgb,var(--ink) 10%,var(--panel));
  --mut:color-mix(in srgb,var(--ink) 67%,transparent);
  --ok:color-mix(in srgb,var(--success,#39be95) 65%,var(--ink));
  --attention:light-dark(#926000,#ffcb70);
  --violet:light-dark(#6942b6,#b9a6ff);
  --lilac:#a58aff;
  --accent-bg:color-mix(in srgb,var(--lilac) 14%,transparent);
  --focus:var(--ring,var(--violet));
  --mono:var(--font-mono,ui-monospace,monospace)
}
*{box-sizing:border-box}[hidden]{display:none!important}body{margin:0;font:13px/18px var(--font-sans,system-ui,sans-serif);color:var(--ink)}
.project-heading{display:flex;align-items:center;gap:10px;padding:8px 0 15px}
.project-heading h1{flex:1;min-width:0;margin:0;font-size:24px;line-height:1.2;font-weight:650;letter-spacing:-.9px;overflow-wrap:anywhere}
.completion-details{position:relative;width:37%;max-width:300px}
.completion-trigger{display:flex;align-items:center;gap:8px;min-height:24px;border-radius:4px}
.completion{display:flex;flex:1;gap:4px;color:var(--lilac)}
.completion-segment{flex:1;min-width:0;height:7px;border-radius:2px;overflow:hidden;background:var(--line)}
.completion-segment::before{content:"";display:block;width:var(--fill);height:100%;background:currentColor}
.completion-segment[data-partial]::before{background:repeating-linear-gradient(120deg,currentColor 0 2px,transparent 2px 4px)}
.completion-percent,.completion-count{font-size:12px;color:var(--mut);font-variant-numeric:tabular-nums}
.completion-count{position:absolute;z-index:1;inset-inline-end:0;top:100%;width:max-content;max-width:70vw;margin:4px 0 0;padding:6px 9px;border:1px solid var(--line);border-radius:5px;background:var(--background,Canvas)}
.visually-hidden{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap}
.header-metrics{display:grid;grid-template-columns:1.25fr repeat(4,minmax(0,1fr));max-width:none;gap:0;padding:13px 0;border-block:1px solid var(--line)}
.header-metrics>div{min-width:0;padding-inline-start:18px;border-inline-start:1px solid var(--line)}
.header-metrics>div:first-child{border:0;padding:0}
.header-metrics dt,.pane-header small,.dashboard-footer{font-size:12px;color:var(--mut)}
.header-metrics b,.metric-value{display:block;font-size:19px;line-height:1.25;font-weight:590;letter-spacing:-.5px;font-variant-numeric:tabular-nums}
.metric,.back,.task-group-toggle,.task-select,.team-select{border:0;background:none;padding:0;color:inherit;font:inherit;text-align:start;cursor:pointer}
.metric{width:100%;display:none}
.is-enhanced .metric{display:block}
.is-enhanced .metric-static{display:none}
.metric small{font-size:12px}
.metric:hover b,.metric[aria-pressed="true"] b,.time-value,.recommended{color:var(--violet)}
.header-metrics .attention,.attention-section .sh h2 span{color:var(--attention)}
.completion-count,.id,.n,.br,.cols,.rh,.tr [data-label="Model"]{font-family:var(--mono);font-variant-numeric:tabular-nums}
@media(forced-colors:active){
  .completion-segment{forced-color-adjust:none;color:CanvasText;background:Canvas;border:1px solid CanvasText}
  .completion-segment[data-partial]::before{width:clamp(1px,var(--fill),calc(100% - 1px))}
  :root{--line:GrayText;--control-line:ButtonText;--mut:CanvasText;--ok:CanvasText;--attention:CanvasText;--violet:LinkText;--focus:Highlight}
  .task-select[aria-pressed="true"]{border-inline-start:3px solid Highlight}
}
.sec{--task-indent:52px;margin-top:10px;padding-inline:10px;border:1px solid var(--line);border-radius:7px;background:var(--panel)}
.sec.empty{border:0;background:none}
.sec:not(.empty)>.sh{margin-inline:-10px;padding-inline:10px;border-radius:6px 6px 0 0;background:var(--recess)}
details.sec:not([open])>.sh{border-radius:6px}
.sec:not(.empty)>div.sh,.sec[open]>summary.sh{border-bottom:1px solid var(--line)}
.sh h2{display:flex;align-items:baseline;gap:8px;min-width:0;margin:0;font-size:14px;line-height:20px;font-weight:650}
.sh h2 span{font-size:11.5px;font-weight:400;color:var(--mut)}
.done-section .sh h2 span{color:var(--ok)}
div.sh{padding-block:7px}
.sec.empty>.sh{padding-block:2px}
summary.sh{display:flex;align-items:center;gap:8px;min-height:35px}
summary{list-style:none;cursor:pointer}summary::-webkit-details-marker{display:none}
summary:focus-visible,a:focus-visible,button:focus-visible,textarea:focus-visible{outline:2px solid var(--focus);outline-offset:2px}
summary.sh:focus-visible{outline-offset:-2px}
summary.sh:hover h2,summary:hover .task-name,.rv summary:hover b{text-decoration:underline;text-underline-offset:3px}
summary.sh::before,.t>summary::before,.rv summary::before{content:"";width:7px;height:7px;margin-inline:2px 3px;border-right:1.5px solid currentColor;border-bottom:1.5px solid currentColor;color:var(--mut);transform:rotate(-45deg);justify-self:center;flex:none}
details[open]>summary.sh::before,.t[open]>summary::before,.rv[open]>summary::before{transform:rotate(45deg)}
.g{display:grid;grid-template-columns:12px 24px minmax(0,1fr) 164px 96px 104px 36px;column-gap:8px;align-items:center;padding:8px 4px 8px 0}
.g>*{min-width:0}
.cols{padding-block:5px;color:var(--mut);font-size:11.5px;border-bottom:1px solid var(--line)}
.cols>span:first-child{grid-column:2}
.t~.t,.tr+.tr{border-top:1px solid var(--line)}
.t>summary .id{grid-column:2;overflow-wrap:anywhere}
.tk{display:flex;align-items:baseline;flex-wrap:wrap;gap:2px 8px;font-weight:500}
.task-name{overflow-wrap:anywhere}
.tag,.sub{font-size:11.5px;font-weight:400;color:var(--mut)}
.id,.br{color:var(--mut)}.n{text-align:right}
.ok{color:var(--ok)}.c{font-size:12px}
.g>.c,.g>.n{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.task-body{padding:4px 0 14px;margin-inline-start:var(--task-indent);min-width:0}
dl{display:grid;grid-template-columns:52px minmax(0,1fr);gap:5px 12px;margin:0;max-width:600px}dt{color:var(--mut)}dd{margin:0;overflow-wrap:anywhere}
.ar{width:10px;height:10px;margin-left:5px;opacity:.6}.here{color:var(--mut);max-width:100%;overflow-wrap:anywhere}.btns{align-items:center;display:flex;flex-wrap:wrap;gap:6px;margin:12px 0 0}
.br{display:flex;gap:6px;align-items:baseline}.br>span:first-child{overflow:hidden;text-overflow:ellipsis}.at{flex:none;font-size:11px;color:var(--mut)}
.todo{display:flex;flex-wrap:wrap;gap:4px 10px;margin:0 0 10px;overflow-wrap:anywhere}.todo b{font-weight:600}
.decision-row>summary{grid-template-columns:12px 24px minmax(0,1fr);align-items:baseline;padding-block:10px}
.decision-row .task-name{font-size:15px;line-height:21px;font-weight:600}
.preview{grid-column:3;color:var(--mut);margin:2px 0 0;overflow-wrap:anywhere;overflow:hidden;display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:2}
.decision-row[open] .preview{display:none}
.decision-row>.task-content>.decision-description,.decision-row>.task-content>.decision-action,.decision-row>.task-content>.option,.decision-row>.task-content>.decision-meta{margin-inline-start:var(--task-indent)}
.decision-description{margin-block:0;padding:10px 0 12px;border-top:1px solid var(--line);overflow-wrap:anywhere}
.decision-action{margin:0 0 12px;color:var(--mut);overflow-wrap:anywhere}
.option{display:grid;grid-template-columns:minmax(0,1fr) auto;align-items:center;gap:0 12px;padding:8px 0 12px;border-top:1px solid var(--line)}
.option-text{min-width:0;overflow-wrap:anywhere}.option p{margin:4px 0 0;color:var(--mut);font-size:12px;overflow-wrap:anywhere}
.option .requirement{white-space:pre-wrap}
.recommended{display:block;margin-bottom:4px;font-size:11px;font-weight:650}
.option.is-recommended .copy{background:light-dark(#6845b4,#b8a6ff);color:light-dark(#fff,#201443);border-color:transparent}
.option.is-recommended .copy:hover{background:light-dark(#523496,#c9bcff)}
.option .reason{color:var(--mut)}
.copy{font:inherit;cursor:pointer;min-width:44px}
.copy-status,.option textarea{grid-column:1/-1}
.copy-status{justify-self:end;font-size:12px}
.copy-status:empty{position:absolute}
.option textarea{width:100%;min-height:96px;margin-top:4px;resize:vertical;color:inherit;background:var(--recess);border:1px solid var(--control-line);font:inherit}
.decision-meta{display:flex;flex-wrap:wrap;gap:4px 16px;padding:8px 0 12px;font-size:11.5px;color:var(--mut);border-top:1px solid var(--line);max-width:none}
.decision-meta div{display:flex;flex-wrap:wrap;gap:0 5px;min-width:0}
.rv{margin-top:10px;border-top:1px solid var(--line)}
.rv summary{display:flex;gap:8px;align-items:center;min-height:34px}
.rv summary b{font-weight:600}.rv summary span{color:var(--mut);overflow-wrap:anywhere}
.rv p{margin:0;padding:4px 0 8px;max-width:620px;overflow-wrap:anywhere}
.btn{color:inherit;text-decoration:none;border:1px solid var(--control-line);border-radius:4px;padding:3px 8px;background:var(--recess);font-size:12px;font-weight:550;max-width:100%;overflow-wrap:anywhere}
.btn.se,.btn:hover{background:var(--hover)}.btn:hover{border-color:var(--mut)}
.rounds{padding-bottom:6px}
.md{padding:2px 0 10px;max-width:640px;overflow-wrap:anywhere}.md p{margin:0 0 8px;padding:0}.md ul,.md ol{margin:0 0 8px;padding-left:20px}.md li{margin:2px 0}.md code,.md pre{font:11.5px/17px var(--mono)}.md code{background:var(--hover);border-radius:4px;padding:1px 4px}.md pre{margin:0 0 8px;padding:8px 10px;background:var(--hover);border-radius:6px;overflow-x:auto}.md .lk{white-space:normal}
.r{display:grid;grid-template-columns:40px minmax(0,1fr) 74px 74px 36px;column-gap:12px;align-items:baseline;padding:5px 0}
.r>.fd,.r>.pn,.tr>*{min-width:0;overflow-wrap:anywhere}
.rh{color:var(--mut);font-size:11.5px}.rg{padding:7px 0 5px;font-weight:600;overflow-wrap:anywhere}
.lk{color:inherit;text-decoration:underline;text-decoration-color:var(--mut);text-underline-offset:3px;text-decoration-thickness:1px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.lk:hover{text-decoration-color:currentColor}
.tr{display:grid;grid-template-columns:26px minmax(0,1fr) 90px 70px 70px;column-gap:10px;padding:7px 0}.tr .lk{justify-self:start;max-width:100%}
#task-layout.is-enhanced{display:grid;grid-template-columns:minmax(0,43fr) minmax(0,57fr);grid-template-rows:445px;border-bottom:1px solid var(--line)}
.task-list,.task-inspector{min-width:0;min-height:0;overflow:auto;scrollbar-width:thin;scrollbar-color:var(--line) transparent;overscroll-behavior:contain}
.task-list{padding-inline-end:14px;border-inline-end:1px solid var(--line)}
.task-inspector{padding:0 5px 10px 21px}
.task-list:focus-visible,.task-inspector:focus-visible,.task-select:focus-visible,.task-group-toggle:focus-visible,.team-select:focus-visible{outline:2px solid var(--focus);outline-offset:-2px}
.pane-header{display:flex;align-items:center;gap:8px;min-height:45px;font-weight:600}
.pane-header small{margin-inline-start:auto;font-weight:450;text-align:end}
.task-group-toggle{display:flex;align-items:center;gap:8px;width:100%;padding:14px 2px;font-weight:600;border-top:1px solid var(--line)}
.task-group:first-child .task-group-toggle{border:0}
.task-group-toggle small{margin-inline-start:auto;color:var(--mut);font-size:12px;font-weight:400}
.task-group-toggle::before{content:"›";font-size:16px;line-height:14px;color:var(--mut)}
.task-group-toggle:not(button)::before{content:none}
.task-group-toggle[aria-expanded="true"]::before{transform:rotate(90deg)}
button.task-group-toggle:hover,.back:hover{color:var(--violet)}
.task-item{padding-bottom:9px;border-bottom:1px solid var(--line)}
.task-item:last-child{border-bottom:0}
.task-item.is-selected{background:var(--accent-bg);box-shadow:inset 3px 0 var(--lilac);border-radius:0 5px 5px 0;border-color:transparent}
.task-select{display:grid;grid-template-columns:15px minmax(0,1fr) auto;align-items:start;gap:10px;width:100%;padding:10px 8px 4px;font-weight:520}
.task-select:hover,.option:hover{background:color-mix(in srgb,var(--lilac) 9%,transparent)}
.task-select .tag{margin-inline-start:6px}
.task-select small{display:block;margin-top:4px;color:var(--mut);font-size:11px;font-weight:400;overflow-wrap:anywhere}
.task-mark{text-align:center;font-size:16px}
.task-status{color:var(--mut);overflow-wrap:anywhere}
.task-status.working,.task-status.in-review{color:var(--violet)}
.task-status.needs-you,.task-status.blocked,.task-group-toggle.needs-you{color:var(--attention)}
.task-time{color:var(--mut);font:11px var(--mono);padding-top:2px;white-space:nowrap}
.team-select{display:flex;align-items:center;gap:5px;width:100%;padding:3px 10px 3px 33px;color:var(--mut);font-size:11.5px}
.team-select .models,.team-select b{color:var(--violet)}
.team-select span{overflow-wrap:anywhere}
.team-select b{margin-inline-start:auto;font-size:16px;line-height:15px}
.team-select:hover{color:var(--ink);text-decoration:underline}
.task-inspector h2{margin:4px 0 9px;font-size:22px;line-height:1.2;font-weight:650;letter-spacing:-.65px;overflow-wrap:anywhere}
.task-inspector .task-body{margin:0;padding:0}
.task-inspector .btns,.inline-tasks .pane-header,.inline-tasks .view-title{display:none}
.task-inspector .view-title{display:block}
.task-inspector .decision-description{border:0;padding-top:0;padding-bottom:8px}
.task-inspector .option{padding:12px 0}
.task-inspector .option:not(.is-recommended) .copy{background:none;border-color:var(--line)}
.task-inspector .inspector-empty,.view-note{margin:0 0 14px;color:var(--mut)}
.task-inspector .rh{display:none}
.task-inspector .r{grid-template-columns:repeat(2,minmax(0,1fr));gap:4px 8px;border-top:1px solid var(--line)}
.task-inspector .r>*::before{content:attr(data-label) ": ";color:var(--mut);font-weight:400}
.task-inspector .r .fd{grid-column:1/-1}
.task-inspector .r .n{grid-column:2;grid-row:1}
.task-inspector .r .lk{white-space:normal}
.task-inspector pre{white-space:pre-wrap;overflow-wrap:anywhere}
.project-links{display:flex;gap:5px 12px;flex-wrap:wrap;font-size:12px;margin:16px 0;overflow-wrap:anywhere}
.project-links a,.person a{color:var(--violet);text-decoration:none;white-space:normal}
.project-links a:hover,.person a:hover{text-decoration:underline}
.people{margin:0 0 13px;border-block:1px solid var(--line);padding:5px 0;list-style:none}
.person{display:grid;grid-template-columns:minmax(65px,86px) minmax(0,1fr) minmax(0,auto);gap:6px;font-size:12px;align-items:baseline;padding:10px 0;overflow-wrap:anywhere}
.person b{font-weight:550}.person small{font-size:11px;color:var(--mut);text-align:end}
.release-route{display:flex;gap:4px;margin:15px 0;color:var(--mut);font-size:11px}
.release-route span{flex:1;min-width:0;overflow-wrap:anywhere;border-top:3px solid var(--line);padding-top:5px}
.release-route [aria-current="step"]{color:var(--violet);border-color:currentColor}
.dashboard-footer{padding-block:12px}
@media(max-width:560px){
  #task-layout.is-enhanced{grid-template-columns:minmax(0,1fr);grid-template-rows:250px 450px}
  .task-list{padding-inline-end:0;border:0}
  .task-inspector{padding:0 3px 10px 0;border-top:1px solid var(--line)}
  .project-heading h1{font-size:21px}
  .completion-details{width:32%}
  .header-metrics>div{padding-inline-start:4px}
  .header-metrics dt,.header-metrics dd small{font-size:10px}
  .header-metrics b,.metric-value{font-size:15px}
  .pane-header{min-height:39px}
  .task-group-toggle{padding:12px 2px}
  .person{grid-template-columns:minmax(60px,76px) minmax(0,1fr) minmax(0,auto)}
}
@media(max-width:600px){
  body{font-size:14px;line-height:21px}
  .completion-trigger{min-height:40px}
  .back{min-height:39px}
  .completion-trigger:focus-visible{outline-offset:-2px}
  .sec{--task-indent:44px}
  .cols{display:none}
  summary.sh,.t>summary,.rv summary{min-height:44px}
  .t>summary.g{grid-template-columns:12px 16px repeat(2,minmax(0,1fr));gap:4px 8px;align-items:baseline}
  .t>summary.g>.tk{grid-column:3/-1}
  .g>.c,.g>.n{display:flex;flex-wrap:wrap;gap:2px 5px;overflow:visible;white-space:normal;overflow-wrap:anywhere;text-align:left;font-size:12px}
  .g>.c::before,.g>.n::before{content:attr(data-label) ":";color:var(--mut)}
  .g>[data-empty]{display:none}
  .g>.br,.g>.n,.preview{grid-column:3/-1}
  .g>[data-label="Built by"]{grid-column:3}
  .g>[data-label="Reviewed by"]{grid-column:4}
  .g>.br>span:first-child{overflow-wrap:anywhere}
  .btns .btn,.copy{min-height:44px;display:inline-flex;align-items:center;justify-content:center;font-size:inherit}
  .btns .btn{text-align:center}
  .rv summary{align-content:center;flex-wrap:wrap;padding-block:8px}
  .rh{display:none}
  .r,.tr{grid-template-columns:repeat(2,minmax(0,1fr));gap:4px 8px;padding:10px 0;border-top:1px solid var(--line)}
  .r>*,.tr>*{min-width:0;overflow-wrap:anywhere;white-space:normal}
  .r>*::before,.tr>*::before{content:attr(data-label) ": ";color:var(--mut);font-weight:400}
  .tr:first-of-type{border-top:0}
  .r .fd,.tr [data-label="Lead"]{grid-column:1/-1}
  .r .n{grid-column:2;grid-row:1}.tr .n{text-align:left}
  .r .lk,.tr .lk{overflow:visible;text-overflow:clip;white-space:normal}
  .tr .lk{justify-self:stretch}
  .md pre{white-space:pre-wrap;overflow-wrap:anywhere}
}

`;
// T3 supplies these inside the app; a standalone page needs its own.
const FOLD_CSS = `
#old{display:flex;justify-content:space-between;width:100%;padding:6px 8px;border:1px solid var(--control-line);border-radius:4px;background:var(--recess);color:var(--mut);font:inherit;cursor:pointer}#old:hover{background:var(--hover)}
@media(max-width:600px){#old{min-height:44px;align-items:center;text-align:left;gap:12px}}
`;
const PAGE_CSS = `:root{--background:#fff;--foreground:#202422;--success:#07805d;--warning:#945312;color-scheme:light}
@media(prefers-color-scheme:dark){:root{--background:#171817;--foreground:#ededeb;--success:#49cba1;--warning:#dbab6d;color-scheme:dark}}
html{background:var(--background)}body{max-width:760px;margin:0 auto;padding:16px}
@media(max-width:560px){body{padding:10px}}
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
const COPY = `(()=>{
  document.addEventListener('click',async event=>{
    const button=event.target.closest('.copy');
    if(!button)return;
    const status=button.parentElement.querySelector('.copy-status');
    const fallback=button.parentElement.querySelector('textarea');
    status.textContent='';
    let copied=false;
    if(navigator.clipboard?.writeText){
      try{
        await navigator.clipboard.writeText(fallback.value);
        copied=true;
      }catch{
        // Sandboxed cards can deny the Clipboard API.
      }
    }
    if(!copied){
      fallback.hidden=false;
      fallback.focus();
      fallback.select();
      try{
        copied=document.execCommand('copy');
      }catch{
        // Leave the selected message available for manual copy.
      }
      if(copied)button.focus();
    }
    fallback.hidden=copied;
    status.textContent=copied?'Copied':'Copy the selected message.';
  });
})()`;

// Move live views so their open reviews and clipboard feedback survive switching panes.
function taskInspector() {
  const layout = document.getElementById('task-layout');
  if (!layout?.querySelector) return;
  const list = layout.querySelector('.task-list');
  const fallback = layout.querySelector('.inline-tasks');
  const panel = layout.querySelector('.task-inspector');
  const groups = [...list.querySelectorAll('.task-group-toggle[aria-expanded]')].map(toggle => toggle.parentElement);
  const metrics = [...document.querySelectorAll('.metric')];
  const tasks = new Map([...fallback.querySelectorAll('.t')].map(row => [row.dataset.task, {
    details: row.querySelector('.task-content'), team: row.querySelector('.team-view'),
  }]));
  const buttons = [...list.querySelectorAll('.task-select')];
  const empty = panel.firstElementChild;
  let selected;
  let origin;
  let detailsScroll = 0;

  function reveal(view) {
    panel.replaceChildren(view);
    panel.scrollTop = 0;
  }

  function back() {
    reveal(selected ? tasks.get(selected.dataset.select).details : empty);
    panel.scrollTop = detailsScroll;
    const previous = origin;
    origin = undefined;
    metrics.forEach(button => button.setAttribute('aria-pressed', 'false'));
    previous.focus();
  }

  function select(button) {
    selected?.setAttribute('aria-pressed', 'false');
    selected?.parentElement.classList.remove('is-selected');
    selected = button;
    selected.setAttribute('aria-pressed', 'true');
    selected.parentElement.classList.add('is-selected');
    origin = undefined;
    metrics.forEach(metric => metric.setAttribute('aria-pressed', 'false'));
    reveal(tasks.get(button.dataset.select).details);
  }

  function alternate(button, view) {
    if (!origin) detailsScroll = panel.scrollTop;
    origin = button;
    metrics.forEach(metric => metric.setAttribute('aria-pressed', String(metric === button)));
    reveal(view);
    (view.querySelector('.back') ?? panel).focus();
  }

  function expand(group) {
    for (const section of groups) {
      section.firstElementChild.setAttribute('aria-expanded', String(section === group));
      section.lastElementChild.hidden = section !== group;
    }
  }

  for (const group of groups) {
    const toggle = group.firstElementChild;
    toggle.addEventListener('click', () => {
      if (toggle.getAttribute('aria-expanded') === 'true') {
        expand(null);
      } else {
        expand(group);
        select(group.contains(selected) ? selected : group.querySelector('.task-select'));
      }
    });
  }
  for (const button of buttons) {
    button.addEventListener('click', event => {
      if (selected !== button || origin) select(button);
      if (!event.detail) panel.focus();
      else if (panel.getBoundingClientRect().top < 0) panel.scrollIntoView({ block: 'start' });
    });
    button.addEventListener('keydown', event => {
      if (event.key !== 'ArrowRight' || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      event.preventDefault();
      button.click();
    });
    const team = button.nextElementSibling;
    team.addEventListener('click', () => {
      if (selected !== button) select(button);
      alternate(team, tasks.get(button.dataset.select).team);
    });
  }

  for (const metric of metrics) {
    const view = document.getElementById(metric.dataset.view);
    metric.addEventListener('click', () => origin === metric ? back() : alternate(metric, view));
  }
  panel.addEventListener('click', event => {
    if (!event.target.closest('.back')) return;
    back();
  });
  panel.addEventListener('keydown', event => {
    if (event.target !== panel || event.key !== 'ArrowLeft' || !selected ||
        event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    event.preventDefault();
    if (origin) back();
    else if (selected.parentElement.parentElement.hidden) selected.closest('.task-group').firstElementChild.focus();
    else selected.focus();
  });

  const preferred = buttons.find(button => button.dataset.select === layout.dataset.preferred);
  const needsYou = groups.find(group => group.firstElementChild.classList.contains('needs-you'));
  expand(preferred?.closest('.task-group') ?? needsYou);
  const initial = preferred ?? needsYou?.querySelector('.task-select') ?? buttons[0];
  if (initial) select(initial);
  layout.classList.add('is-enhanced');
  layout.closest('#card, body').classList.add('is-enhanced');
  fallback.hidden = true;
  list.hidden = false;
  panel.hidden = false;
}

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

function taskPeople(data, task) {
  const people = new Map();
  function record(role, label, id, model, score, status) {
    const key = JSON.stringify([role, id, id ? null : model ?? label]);
    if (!people.has(key)) people.set(key, { role, label, id, models: new Set(), scores: new Set(), status });
    const person = people.get(key);
    if (model) person.models.add(model);
    if (score) person.scores.add(score);
  }

  const leads = data.team.filter(lead => taskIds(lead.task ?? '').includes(task.id));
  for (const lead of leads) record('Lead', lead.name, lead.thread, lead.model, null, lead.status);
  for (const [label, id] of task.sessions ?? []) {
    const name = label.toLowerCase();
    const role = /^(reviewer|critic)(?: |$)/.test(name) ? 'Reviewer'
      : /^builder(?: |$)/.test(name) ? 'Builder' : /^lead(?: |$)/.test(name) ? 'Lead' : 'Session';
    if ((role === 'Lead' || role === 'Session') && id && leads.some(lead => lead.thread === id)) continue;
    record(role, label, id);
  }
  for (const round of task.rounds ?? []) {
    if (round.group) continue;
    record('Builder', 'Builder', round.built[1], round.built[0]);
    record('Reviewer', 'Reviewer', round.reviewed[1], round.reviewed[0], round.score);
  }
  for (const [role, model] of [['Builder', task.built], ['Reviewer', task.reviewed]]) {
    if (model && ![...people.values()].some(person => person.role === role && person.models.has(model))) {
      record(role, role, null, model, role === 'Reviewer' ? task.score : null);
    }
  }
  return [...people.values()];
}

function measuredTime(ids, times) {
  const seconds = [...new Set(ids)].filter(Boolean).map(id => times?.byThread?.get(id)).filter(Number.isFinite);
  return seconds.length ? seconds.reduce((sum, value) => sum + value, 0) : null;
}

function releaseRoute(task) {
  const stage = task.at?.startsWith('PR #') ? 'Pull request' : task.at;
  const stages = ['Local', 'Pushed', 'Pull request', 'Merged', 'Staging', 'Production'];
  if (!stages.includes(stage)) return '';
  return `<div class="release-route" role="group" aria-label="Release stage">${stages.map(label =>
    `<span${label === stage ? ' aria-current="step"' : ''}>${label === stage && task.at?.startsWith('PR #') ? e(task.at) : label}</span>`).join('')}</div>`;
}

export function render(data, { env = null, times = null, standalone = false, open = [], now = new Date() } = {}) {
  const here = data.thread;
  const roots = mainThreads(data);
  // A session in this very thread, or one with no known address, is plain text.
  const sessionLink = ([label, id], field = '') => {
    const value = (id !== here && link(label, threadUrl(env, id), 'lk')) || `<span class="pn">${e(label)}</span>`;
    return field ? value.replace('>', ` data-label="${field}">`) : value;
  };
  const sessionButton = ([label, id]) => (id === here ? '<span class="here">Built in this thread</span>'
    : link(label, threadUrl(env, id), 'btn se', ARROW) || `<span class="here">${e(label)}</span>`);
  const facts = rows => rows.filter(([, value]) => value).map(([name, value]) => `<dt>${name}</dt><dd>${e(value)}</dd>`).join('');
  const isOpen = id => (open.includes('all') || open.includes(id) ? ' open' : '');

  const reviews = task => {
    const scored = (task.rounds ?? []).filter(item => !item.group);
    if (!scored.length) return '';
    const rows = task.rounds.map(item => (item.group ? `<div class="rg">${e(item.group)}</div>`
      : `<div class="r"><span class="id" data-label="Round">${e(item.round)}</span><span class="fd" data-label="Found">${e(item.found)}</span>${sessionLink(item.built, 'Built by')}${sessionLink(item.reviewed, 'Reviewed by')}<span data-label="Score" class="n${parseFloat(item.score) >= 9 ? ' ok' : ''}">${e(item.score)}</span></div>`)).join('');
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

  const decisionContent = task => {
    const options = task.decision.options.map(option => {
      const separator = /[\r\n]/.test(option.requirement) ? '\n' : ' ';
      const message = `Task ${task.id}: ${task.task}\nDashboard: ${data.project} (thread ${data.thread})\nSelected option: ${option.label}${option.recommended ? ' (recommended)' : ''}\nRequirement:${separator}${option.requirement}`;
      return `<div class="option${option.recommended ? ' is-recommended' : ''}"><div class="option-text">${option.recommended ? '<span class="recommended">Recommended</span>' : ''}<b>${e(option.label)}</b><p class="requirement">${e(option.requirement)}</p>${option.recommended ? `<p class="reason">${e(option.why)}</p>` : ''}</div><button class="btn copy" type="button" aria-label="Copy ${e(option.label)} for task ${e(task.id)}">Copy</button><span class="copy-status" role="status"></span><textarea hidden readonly aria-label="Message for ${e(option.label)}">${e(message)}</textarea></div>`;
    }).join('');
    const action = prompt(task);
    const actionText = action && !samePrompt(action, task.decision.description)
      ? `<p class="decision-action">${e(action)}</p>` : '';
    return `<p class="decision-description">${e(task.decision.description)}</p>${actionText}${options}`;
  };
  const decisionMeta = task => {
    const meta = [['Branch', task.branch && [task.branch, task.at].filter(Boolean).join(' · ')],
      ['Built by', task.built], ['Reviewed by', task.reviewed], ['Score', task.score]]
      .filter(([, value]) => value).map(field => `<div>${facts([field])}</div>`).join('');
    return meta ? `<dl class="decision-meta">${meta}</dl>` : '';
  };
  const samePrompt = (left, right) => left.toLowerCase().replace(/[.!?]+$/, '') === right.toLowerCase().replace(/[.!?]+$/, '');
  const prompt = task => task.left && !samePrompt(task.left, task.task) ? task.left : '';
  const all = [...data.asked, ...data.extra];
  const peopleByTask = new Map(all.map(task => [task, taskPeople(data, task)]));
  const timeLabel = seconds => Number.isFinite(seconds) ? duration(seconds, 2) : '';
  const timeByTask = new Map(all.map(task => [task, timeLabel(measuredTime(taskSessions(data, task).map(([, id]) => id), times))]));
  const taskTime = task => timeByTask.get(task);
  const statusClass = status => status.toLowerCase().replaceAll(' ', '-');
  const taskHeader = task => `<div class="pane-header"><span class="task-status ${statusClass(task.status)}">${e(task.status)}</span><small>#${e(task.id)}${taskTime(task) ? ` · ${taskTime(task)} session time` : ''}</small></div><h2 class="view-title">${e(task.task)}</h2>`;
  const back = '<button class="back" type="button">← Back to task</button>';
  const personRow = ({ role, label, id, models, scores, status }, detail = '') => {
    const name = id === here ? `${role} · This thread` : label === role ? role : `${role} · ${label}`;
    const elapsed = timeLabel(times?.byThread?.get(id));
    const wall = role === 'Lead' && !elapsed ? timeLabel(times?.leads?.get(id)) : '';
    const metadata = [...scores, status, elapsed || (wall && wall + ' elapsed'), detail, id ? '' : 'No thread recorded'].filter(Boolean).join(' · ');
    return `<li class="person">${sessionLink([name, id])}<b>${e([...models].join(', '))}</b><small>${e(metadata)}</small></li>`;
  };
  const taskTeam = (task, context = '') => {
    const people = peopleByTask.get(task);
    const links = (task.links ?? []).map(([label, href]) => link(label, href, 'lk', ARROW) ?? `<span>${e(label)}</span>`).join('');
    const location = facts([['Branch', task.branch], ['Location', task.at], ['Score', task.score]]);
    return `<details class="task-team-fallback rv"><summary><b>Team &amp; project links</b></summary><div class="team-view"><div class="pane-header">${back}<small>#${e(task.id)}</small></div><h2 class="view-title">${e(task.task)}</h2><p class="view-note">Team &amp; project links</p>${context}${links ? `<div class="project-links">${links}</div>` : ''}${location ? `<dl>${location}</dl>` : ''}${people.length ? `<ul class="people">${people.map(person => personRow(person)).join('')}</ul>` : ''}${!context && !links && !location && !people.length ? '<p class="view-note">No team or project links recorded.</p>' : ''}${taskTime(task) ? '<p class="view-note">Session time adds up measured work from the recorded threads. A thread can cover several tasks.</p>' : ''}</div></details>`;
  };
  const threads = new Map();
  for (const [task, people] of peopleByTask) {
    for (const person of people) {
      if (!person.id) continue;
      if (!threads.has(person.id)) threads.set(person.id, { roles: new Map(), tasks: new Set() });
      const thread = threads.get(person.id);
      if (!thread.roles.has(person.role)) {
        thread.roles.set(person.role, { ...person, models: new Set(), scores: [], tasks: new Set() });
      }
      const entry = thread.roles.get(person.role);
      thread.tasks.add(task.id);
      entry.tasks.add(task.id);
      for (const model of person.models) entry.models.add(model);
    }
  }
  const roster = role => [...threads.values()].map(thread => thread.roles.get(role)).filter(Boolean);
  const builders = roster('Builder');
  const reviewers = roster('Reviewer');
  const agents = [...times?.projectThreads ?? []].filter(id => Number.isFinite(times.byThread.get(id))).map(id => {
    const thread = threads.get(id);
    const roles = [...thread?.roles.values() ?? []];
    if (roles.length === 1) return roles[0];
    const role = roles.length ? 'Multiple roles' : roots.has(id) ? 'Project thread' : 'Agent';
    const models = roles.map(entry => entry.models.size ? `${entry.role} (${[...entry.models].join(', ')})` : entry.role);
    return { role, label: role, id, models, scores: [], tasks: thread?.tasks ?? new Set() };
  });
  const rosterMetric = (role, records) => {
    const incomplete = [...peopleByTask.values()].some(people =>
      people.some(person => person.role === role && !person.id));
    const count = incomplete ? (records.length ? `${records.length}+` : '—') : records.length;
    const note = incomplete ? 'Some thread IDs are missing, so the total is unknown.' : '';
    return { count, note };
  };
  const builderMetric = rosterMetric('Builder', builders);
  const reviewerMetric = rosterMetric('Reviewer', reviewers);
  const metricView = (id, name, records, note) => `<div id="${id}" class="metric-view"><div class="pane-header">${back}<small>Across ${all.length} ${all.length === 1 ? 'task' : 'tasks'}</small></div><h2>${name}</h2>${records.length ? `<ul class="people">${records.map(person => personRow(person, person.tasks.size ? `${person.tasks.size} ${person.tasks.size === 1 ? 'task' : 'tasks'}` : '')).join('')}</ul>` : '<p class="view-note">No matching threads recorded.</p>'}<p class="view-note">${note}</p></div>`;
  const metric = (id, label, value, style = '') => `<div><dt class="metric-static">${label}</dt><dd><span class="metric-static metric-value ${style}">${value}</span><button class="metric" type="button" data-view="${id}" aria-controls="task-inspector" aria-pressed="false"><small>${label}</small><b class="${style}">${value}</b></button></dd></div>`;
  const row = (task, title) => {
    const needsYou = title === 'Needs you';
    const rowAttributes = ` data-task="${e(task.id)}"${isOpen(task.id)}`;
    const tag = data.extra.includes(task) ? 'extra' : 'asked';
    const taskTag = needsYou && tag === 'asked' ? '' : `<span class="tag${tag === 'extra' ? ' x' : ''}">${TAGS[tag]}</span>`;
    const taskHeading = `<span class="id">${e(task.id)}</span><span class="tk"><span class="task-name">${e(task.task)}</span>${taskTag}${task.status === title ? '' : `<span class="sub">${e(task.status)}</span>`}</span>`;
    const preview = needsYou && prompt(task) ? `<span class="preview">${e(task.left)}</span>` : '';
    const about = facts([['Asked', task.asked], ['Why', task.why], ['Result', task.result],
      ['How', !task.rounds?.some(item => !item.group) && task.how]]);
    if (needsYou && task.decision) {
      const context = releaseRoute(task) + (about ? `<dl>${about}</dl>` : '');
      return `<details class="t decision-row"${rowAttributes}><summary class="g">${taskHeading}${preview}</summary><div class="task-content">${taskHeader(task)}${decisionContent(task)}${report(task)}${reviews(task)}</div>${taskTeam(task, context)}</details>`;
    }

    const branch = task.branch ?? '–';
    const buttons = (task.sessions ?? []).map(sessionButton).join('')
      + (task.links ?? []).map(([label, href]) => link(label, href, 'btn', ARROW) ?? e(label)).join('');
    const todo = task.left ? `<p class="todo"><b>Left to do</b><span>${e(task.left)}</span></p>` : '';
    const body = `${todo}${needsYou ? '<p>Options have not been recorded for this task yet.</p>' : ''}${about && `<dl>${about}</dl>`}${buttons && `<div class="btns">${buttons}</div>`}${report(task)}${reviews(task)}`;
    if (needsYou) {
      return `<details class="t decision-row legacy"${rowAttributes}><summary class="g">${taskHeading}${preview}</summary><div class="task-content">${taskHeader(task)}${releaseRoute(task)}<div class="task-body">${body}</div>${decisionMeta(task)}</div>${taskTeam(task)}</details>`;
    }
    const branchCell = `<span data-label="Branch" class="c br"${task.branch ? '' : ' data-empty'}><span>${e(branch)}</span>${task.at ? `<span class="at">${e(task.at)}</span>` : ''}</span>`;
    const metadata = [['Built by', task.built, 'c'], ['Reviewed by', task.reviewed, 'c'], ['Score', task.score, 'n']]
      .map(([label, value, css]) => `<span data-label="${label}" class="${css}"${value ? '' : ' data-empty'}>${e(value ?? '–')}</span>`).join('');
    return `<details class="t"${rowAttributes}><summary class="g">${taskHeading}${branchCell}${metadata}</summary><div class="task-content">${taskHeader(task)}${releaseRoute(task)}<div class="task-body">${body}</div>${body ? '' : '<p class="inspector-empty">No task details recorded.</p>'}</div>${taskTeam(task)}</details>`;
  };

  const counted = data.asked.filter(task => task.status !== 'Dropped');
  const done = counted.filter(task => task.status === 'Done').length;
  const you = all.filter(task => task.status === 'Needs you').length;
  const opened = new Date(times?.opened ?? data.opened);
  const completion = `${done} of ${counted.length} requested tasks done`;
  const segmentCount = Math.min(counted.length, 8);
  const segments = Array.from({ length: segmentCount }, (_, index) => {
    const completed = done * segmentCount - index * counted.length;
    const fill = 100 * Math.min(1, Math.max(0, completed / counted.length));
    return `<span class="completion-segment" style="--fill:${fill}%"${fill > 0 && fill < 100 ? ' data-partial' : ''}></span>`;
  }).join('');
  const progress = segmentCount
    ? `<details class="completion-details"><summary class="completion-trigger" aria-label="${completion}"><span class="completion" role="progressbar" aria-label="Task completion" aria-valuenow="${done}" aria-valuemax="${counted.length}" aria-valuetext="${completion}" title="${completion}">${segments}</span><span class="completion-percent" aria-hidden="true">${Math.round(100 * done / counted.length)}%</span></summary><p class="completion-count">${completion}</p></details>`
    : `<span class="visually-hidden">${completion}</span>`;
  const team = data.team.map(lead => {
    const wall = times?.leads?.get(lead.thread);
    const time = wall == null ? '–' : wall < 60 ? 'under 1m' : duration(wall - (wall % 60), 2);
    return `<div class="tr"><span class="id" data-label="Task">${e(lead.task)}</span>${sessionLink([lead.name, lead.thread], 'Lead')}<span data-label="Model">${e(lead.model ?? '–')}</span><span data-label="Status">${e(lead.status ?? '–')}</span><span class="n" data-label="Time">${time}</span></div>`;
  }).join('');
  const heading = (title, count) => `<h2>${title}<span>${count}</span></h2>`;
  const columns = '<div class="g cols" aria-hidden="true"><span>#</span><span>Task</span><span>Branch</span><span>Built by</span><span>Reviewed by</span><span class="n">Score</span></div>';
  const sectionTasks = SECTIONS.map(([title, statuses]) => [title, all.filter(task => statuses.includes(task.status))])
    .filter(([title, tasks]) => title !== 'Others' || tasks.length);
  const visibleIds = new Set(sectionTasks.flatMap(([, tasks]) => tasks.map(task => task.id)));
  const preferred = open.find(id => visibleIds.has(id));
  const sections = sectionTasks.map(([title, tasks]) => {
    const needsYou = title === 'Needs you';
    const label = heading(title, needsYou && !tasks.length ? 'Nothing right now' : tasks.length);
    if (!tasks.length) return `<section class="sec empty"><div class="sh">${label}</div></section>\n`;
    const rows = tasks.map(task => row(task, title)).join('');
    if (needsYou) return `<details class="sec attention-section" open><summary class="sh">${label}</summary>${rows}</details>\n`;
    return `<details class="sec${title === 'Done' ? ' done-section' : ''}"${tasks.some(task => isOpen(task.id)) ? ' open' : ''}><summary class="sh">${label}</summary>${columns}${rows}</details>\n`;
  }).join('');
  const listSections = sectionTasks.filter(([title, tasks]) => tasks.length || title === 'Needs you').map(([title, tasks], index) => {
    const groupId = `task-group-${index}`;
    if (!tasks.length) return '<div class="task-group"><div class="task-group-toggle needs-you">Needs you<small>0</small></div></div>';
    const rows = tasks.map((task, taskIndex) => {
      const entryId = groupId + '-entry-' + taskIndex;
      const people = peopleByTask.get(task);
      const summary = ['Builder', 'Reviewer'].map(role => {
        const members = people.filter(person => person.role === role);
        const count = members.filter(person => person.id).length;
        const incomplete = members.some(person => !person.id);
        const models = [...new Set(members.flatMap(person => [...person.models]))].join(', ');
        const label = incomplete && !count ? `${role} count unknown`
          : `${count}${incomplete ? '+' : ''} ${role.toLowerCase()} thread${count === 1 && !incomplete ? '' : 's'}`;
        return models ? `${label} (<span class="models">${e(models)}</span>)` : label;
      }).join(' · ');
      const location = [task.at, task.branch].filter(Boolean).join(' · ');
      const time = taskTime(task);
      const extra = data.extra.includes(task) ? '<span class="tag">Extra</span>' : '';
      return `<div class="task-item"><button class="task-select" type="button" data-select="${e(task.id)}" aria-controls="task-inspector" aria-pressed="false" aria-keyshortcuts="ArrowRight"><span class="task-mark task-status ${statusClass(task.status)}" aria-hidden="true">${STATUS_MARKS[task.status]}</span><span><span class="task-name">${e(task.task)}</span>${extra}<small>${e(task.status)}${location ? ` · ${e(location)}` : ''}</small></span><span class="task-time"><span class="visually-hidden">Task </span>#${e(task.id)}${time ? ` · ${time}` : ''}</span></button><button type="button" class="team-select" aria-label="Team &amp; project links for task ${e(task.id)}" aria-controls="task-inspector" aria-describedby="${entryId}"><span id="${entryId}">${summary}</span><b aria-hidden="true">›</b></button></div>`;
    }).join('');
    return `<div class="task-group"><button class="task-group-toggle ${statusClass(title)}" type="button" aria-controls="${groupId}" aria-expanded="false" aria-label="${title}, ${tasks.length} ${tasks.length === 1 ? 'task' : 'tasks'}">${title}<small>${tasks.length}</small></button><div id="${groupId}" hidden>${rows}</div></div>`;
  }).join('\n');
  const agentTime = timeLabel(times?.seconds);
  const agentNote = agentTime ? `Project agent time totals ${agentTime}, including parallel work.` : 'Measured project agent time is unavailable.';
  const rosterNote = 'Each recorded thread counts once for this role, even when it worked on multiple tasks.';
  const foldButton = standalone ? '' : '<button id="old" type="button" aria-controls="card" aria-expanded="false" hidden><span>Older dashboard, replaced by a newer one below</span><span>Show</span></button><div id="card">';
  const foldScript = standalone ? '' : `;${FOLD}(${JSON.stringify(data.thread).replace(/</g, '\\u003c')},${now.getTime()})`;
  const html = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${e(data.project)}</title><style>${CSS}${standalone ? PAGE_CSS : FOLD_CSS}</style><noscript><style>.option .copy{display:none!important}.option textarea[hidden]{display:block!important}</style></noscript></head><body>
${foldButton}<header class="dashboard-header">
<div class="project-heading"><h1>${e(data.project)}</h1>${progress}</div>
<dl class="header-metrics">
${metric('agent-time-view', 'Agent time', agentTime || '—', 'time-value')}
<div><dt>Elapsed</dt><dd id="age" class="metric-value" data-t="${opened.toISOString()}">${duration((now - opened) / 1000)}</dd></div>
${metric('builders-view', 'Builders', builderMetric.count)}
${metric('reviewers-view', 'Reviewers', reviewerMetric.count)}
<div><dt>Needs you</dt><dd class="metric-value${you ? ' attention' : ''}">${you}</dd></div>
</dl>
</header>
<div id="task-layout"${preferred ? ` data-preferred="${e(preferred)}"` : ''}>
<aside class="task-list" aria-label="Tasks" tabindex="0" hidden>
${listSections}</aside>
<div class="inline-tasks">
${sections}
${team && `<details class="sec"><summary class="sh">${heading('Team', `${data.team.length} lead${data.team.length > 1 ? 's' : ''}`)}</summary>${team}</details>`}</div>
<article id="task-inspector" class="task-inspector" aria-label="Task details" aria-keyshortcuts="ArrowLeft" tabindex="0" hidden><p class="inspector-empty">No tasks yet.</p></article>
</div>
<div hidden>
${metricView('agent-time-view', 'Agent time', agents, agentNote)}
${metricView('builders-view', 'Builders', builders, [rosterNote, builderMetric.note].filter(Boolean).join(' '))}
${metricView('reviewers-view', 'Reviewers', reviewers, [rosterNote, reviewerMetric.note].filter(Boolean).join(' '))}
</div>
<footer class="dashboard-footer">Updated <time datetime="${now.toISOString()}">${now.toISOString().slice(11, 16)} UTC</time></footer>
${standalone ? '' : '</div>'}<script>${CLOCK};${COPY};(${taskInspector})()${foldScript}</script></body></html>
`;
  // Estimate the unenhanced card height. T3 measures the rendered layout.
  const headerHeight = 28 * Math.ceil(data.project.length / 54) + 79 + (segmentCount ? 18 : 0);
  const decisionHeight = all.filter(task => task.status === 'Needs you').reduce((sum, task) => {
    const preview = prompt(task);
    return sum + 20 + 21 * Math.ceil(task.task.length / 84)
      + (preview ? 2 + 18 * Math.min(2, Math.ceil(preview.length / 95)) : 0);
  }, 0);
  const sectionHeight = sectionTasks.reduce((sum, [, tasks]) => sum + (tasks.length ? 47 : 34), team ? 47 : 0);
  const height = (standalone ? 32 : 0) + headerHeight + sectionHeight + decisionHeight;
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
