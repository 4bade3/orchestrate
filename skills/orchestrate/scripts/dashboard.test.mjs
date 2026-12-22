import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { fileURLToPath } from 'node:url';
import { applyPatch, duration, escape, fileName, init, load, main, markdown, readTimes, render, safeUrl, threadId, threadUrl, update } from './dashboard.mjs';

const script = fileURLToPath(new URL('./dashboard.mjs', import.meta.url));
const sqlite = process.getBuiltinModule('node:sqlite');
const ENV = 'env-1';

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dashboard-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'tasks', 'root.json');
  init(file, { project: 'Demo', thread: 'root', now: new Date('2026-01-01T00:00:00Z') });
  const set = patch => update(file, data => applyPatch(data, patch));
  return { dir, file, set };
}

// A child process that sees neither the real home folder nor the real T3 data.
const childEnv = (dir, extra) => ({ PATH: process.env.PATH, HOME: dir, USERPROFILE: dir, T3CODE_HOME: join(dir, 't3'), ...extra });
const cli = (dir, args, { input = '', ...extra } = {}) => spawnSync(process.execPath, [script, ...args],
  { encoding: 'utf8', input, env: childEnv(dir, extra) });

// ---- store ----

test('new tasks are appended with their own numbers, and an update keeps the rest', t => {
  const { file, set } = setup(t);
  assert.deepEqual(set({ asked: [{ task: 'One' }, { task: 'Two' }], extra: [{ task: 'Fix', why: 'It broke' }] }), ['1', '2', 'A']);
  assert.deepEqual(set({ asked: [{ id: '2', status: 'Working', branch: 'feat/draft', at: 'Local' }, { task: 'Three' }] }), ['3']);
  set({ asked: [{ id: '2', result: 'x', at: 'PR #1' }] });
  set({ asked: [{ id: '2', result: null }] });
  const data = load(file);
  assert.deepEqual(data.asked.map(task => [task.id, task.task, task.status]),
    [['1', 'One', 'Not started'], ['2', 'Two', 'Working'], ['3', 'Three', 'Not started']]);
  assert.equal(data.asked[1].branch, 'feat/draft');
  assert.equal(data.asked[1].at, 'PR #1');
  assert.equal('result' in data.asked[1], false);
  assert.equal(statSync(file).mode & 0o077, 0);
  assert.deepEqual(readdirSync(join(file, '..')), ['root.json']);
});

test('legacy files keep task identities and upgrade only usable location details', t => {
  const { file, set } = setup(t);
  const old = { ...load(file), latest: 'Old line', next: { asked: 7, extra: 2 },
    asked: [
      { id: '1', task: 'Merge', status: 'Done', branch: 'feat/old', at: 'Pushed', steps: { main: ['Yes'], pr: ['Merged', 'PR #8', 'https://example.com/8'] } },
      { id: '2', task: 'Decide', status: 'On hold', branch: 'feat/next', steps: { pr: ['Partly', 'PR #9'] } },
      { id: '3', task: 'Local', status: 'Working', branch: 'draft', steps: { local: ['Yes'] } },
      { id: '4', task: 'Remote', status: 'Needs you', left: 'Choose a size.', branch: 'feat/remote', steps: { feature: ['Yes'], main: ['Partly'] } },
      { id: '5', task: 'Await', status: 'Needs you' },
      { id: '6', task: 'Unknown branch', status: 'On hold', steps: { pr: ['Yes', 'PR #10'] } },
    ],
    extra: [{ id: 'A', task: 'Cleanup', status: 'Done', why: 'Old files', steps: {} }] };
  const original = JSON.stringify(old);
  writeFileSync(file, original);
  const data = load(file);
  assert.equal(readFileSync(file, 'utf8'), original);
  assert.deepEqual(data.asked.map(({ id, task }) => [id, task]), old.asked.map(({ id, task }) => [id, task]));
  assert.deepEqual(data.asked.map(({ status, branch, at }) => [status, branch, at]),
    [['Done', 'main', undefined], ['Needs you', 'feat/next', 'PR #9'], ['Working', 'draft', 'Local'],
      ['Needs you', 'feat/remote', 'Pushed'], ['Needs you', undefined, undefined], ['Needs you', undefined, undefined]]);
  assert.deepEqual(data.asked[0].links, [['PR #8', 'https://example.com/8']]);
  assert.equal(data.asked[3].left, 'Choose a size.');
  for (const i of [1, 4, 5]) assert.match(data.asked[i].left, /Confirm/);
  assert.deepEqual(data.extra, [{ id: 'A', task: 'Cleanup', status: 'Done', why: 'Old files' }]);
  set({ asked: [{ id: '2', left: 'Pick a plan.' }] });
  assert.doesNotMatch(readFileSync(file, 'utf8'), /"steps"|"latest"|On hold/);
});

test('updates require a user action and use branch and optional progress', t => {
  const { file, set } = setup(t);
  set({ asked: [{ task: 'One', branch: 'feat/start', at: 'Pushed' }] });
  for (const [patch, error] of [
    [{ latest: 'Old format' }, /result.*TLDR/],
    [{ asked: [{ id: '1', steps: null }] }, /use branch and optional at/i],
    [{ asked: [{ id: '1', status: 'On hold' }] }, /Needs you.*Working/],
    [{ asked: [{ id: '1', status: 'Needs you' }] }, /left is missing/],
    [{ asked: [{ id: '1', branch: null, at: 'Local' }] }, /needs a branch/],
    [{ asked: [{ id: '1', at: ['Local'] }] }, /must be Local/],
  ]) assert.throws(() => set(patch), error);
  set({ asked: [{ id: '1', status: 'Needs you', left: 'Pick a date.', branch: 'feat/new' }] });
  assert.equal(load(file).asked[0].at, undefined);
  assert.throws(() => set({ asked: [{ id: '1', left: null }] }), /left is missing/);
  set({ asked: [{ id: '1', branch: 'feat/replacement', at: 'PR #7' }] });
  assert.equal(load(file).asked[0].at, 'PR #7');
  set({ asked: [{ id: '1', branch: 'main', status: 'Done' }] });
  assert.equal(load(file).asked[0].at, undefined);
  set({ asked: [{ id: '1', branch: 'feat/other', at: 'Local' }] });
  set({ asked: [{ id: '1', branch: null }] });
  assert.equal(load(file).asked[0].at, undefined);
});

test('extra tasks go from Z to AA', () => {
  const data = { project: 'P', asked: [], extra: [], team: [], threads: [], next: { asked: 1, extra: 26 } };
  assert.deepEqual(applyPatch(data, { extra: [{ task: 'a', why: 'w' }, { task: 'b', why: 'w' }] }), ['Z', 'AA']);
});

test('a task is never dropped, renamed, renumbered or moved by an update', t => {
  const { file, set } = setup(t);
  set({ asked: [{ task: 'One' }, { task: 'Two' }] });
  const before = readFileSync(file, 'utf8');
  for (const patch of [
    { asked: [{ id: '1', task: 'Uno' }] }, { asked: [{ id: '9', status: 'Done' }] }, { extra: [{ id: '1', why: 'x' }] },
    { asked: [{ id: '1', task: null }] }, { asked: [{ id: '1', status: null }] }, { asked: null },
    { asked: [{ id: '1', remove: true }] }, { asked: [{ task: 'one' }] }, { project: 'Other' }, { next: { asked: 1 } },
  ]) assert.throws(() => set(patch), Error, JSON.stringify(patch));
  // Even a bug or a direct call cannot get past the last check.
  assert.throws(() => update(file, data => { data.asked.pop(); }), /Refused.*task 2/);
  assert.throws(() => update(file, data => { data.asked[0].task = 'Uno'; }), /Refused.*task 1/);
  assert.throws(() => update(file, data => { data.asked[0].id = '7'; }), /Refused.*task 1/);
  assert.equal(readFileSync(file, 'utf8'), before);
});

test('remove and rename need --user-asked, and a removed number is not used again', t => {
  const { file, set } = setup(t);
  set({ asked: [{ task: 'One' }, { task: 'Two' }], team: [{ task: '2', name: 'Lead' }] });
  const run = (...args) => main([...args, '--file', file], { env: {} });
  assert.throws(() => run('remove', '--id', '2'), /explicitly asked/);
  assert.throws(() => run('rename', '--id', '1', '--task', 'Uno'), /explicitly asked/);
  assert.throws(() => run('remove', '--id', '8', '--user-asked'), /no task 8/);
  assert.throws(() => run('rename', '--user-asked'), /needs --id/);
  run('remove', '--id', '2', '--user-asked');
  run('rename', '--id', '1', '--task', 'Uno', '--user-asked');
  run('rename', '--project', 'Demo 2', '--user-asked');
  assert.deepEqual(set({ asked: [{ task: 'Three' }] }), ['3']);
  const data = load(file);
  assert.deepEqual([data.project, data.team, data.asked.map(task => task.task)], ['Demo 2', [], ['Uno', 'Three']]);
});

test('bad details are refused and nothing is written', t => {
  const { file, set } = setup(t);
  set({ asked: [{ task: 'One' }] });
  const before = readFileSync(file, 'utf8');
  const round = { round: 1, found: 'f', built: ['a', null], reviewed: ['b', 'id'], score: '8/10' };
  for (const change of [
    { status: 'Finished' }, { score: '11/10' }, { steps: { later: ['Yes'] } }, { steps: { pr: ['Maybe'] } }, { steps: { pr: 'Yes' } },
    { links: [['x', 'javascript:alert(1)']] }, { links: ['x'] }, { sessions: [['x', 4]] }, { asked: '' }, { built: 5 },
    { rounds: [{ ...round, score: undefined }] }, { rounds: [{ round: 1 }] }, { rounds: 'none' }, { rounds: [null] },
  ]) assert.throws(() => set({ asked: [{ id: '1', ...change }] }), Error, JSON.stringify(change));
  for (const patch of [[], { extra: [{ task: 'No reason' }] }, { asked: [{ status: 'Done' }] }, { asked: ['x'] },
    { team: [{ name: 'x' }] }, { team: [{ name: 'x', task: '5' }] }]) assert.throws(() => set(patch));
  assert.equal(readFileSync(file, 'utf8'), before);
  set({ asked: [{ id: '1', rounds: [{ group: 'Run 1' }, round] }] });
  assert.equal(load(file).asked[0].rounds[1].round, '1');
});

test('one lead can cover several tasks, and a link is not a thread id', t => {
  const { file, set } = setup(t);
  set({ asked: [{ task: 'One' }, { task: 'Two' }], team: [{ task: '1,2', name: 'Lead', thread: 'l1' }] });
  assert.equal(load(file).team[0].task, '1, 2');
  for (const patch of [{ team: [{ thread: 'l1', task: '1, 9' }] }, { team: [{ thread: 'l1', task: ',' }] },
    { team: [{ name: 'y', task: '9' }] }]) assert.throws(() => set(patch), /no task/);
  const link = 't3-thread://v2/env/abc';
  for (const patch of [{ team: [{ task: '1', name: 'x', thread: link }] }, { threads: [`[T](${link})`] },
    { asked: [{ id: '1', sessions: [['Lead', 'https://app.t3.codes/threads/a/b']] }] }]) {
    assert.throws(() => set(patch), /not its link/);
  }
  main(['remove', '--id', '1', '--user-asked', '--file', file], { env: {} });
  assert.equal(load(file).team[0].task, '2');
});

test('team rows are matched by thread, and extra threads add up', t => {
  const { file, set } = setup(t);
  set({ asked: [{ task: 'One' }], team: [{ task: '1', name: 'Lead', thread: 'l1', status: 'Working' }], threads: ['b'] });
  set({ team: [{ thread: 'l1', status: 'Done', model: null }], threads: ['b', 'c'], env: 'e' });
  const data = load(file);
  assert.deepEqual(data.team, [{ task: '1', name: 'Lead', thread: 'l1', status: 'Done' }]);
  assert.deepEqual(data.threads, ['b', 'c']);
});

test('a damaged, foreign or missing file is reported and never overwritten', t => {
  const { dir, file, set } = setup(t);
  const task = { id: '1', task: 'x', status: 'Done' };
  const good = JSON.parse(readFileSync(file, 'utf8'));
  for (const source of ['{"asked": [', '', '[]', '{}', JSON.stringify({ ...good, asked: [task, task] }),
    JSON.stringify({ ...good, opened: 'soon' }), JSON.stringify({ ...good, next: {} }),
    JSON.stringify({ ...good, asked: [{ id: '1' }] })]) {
    writeFileSync(file, source);
    assert.throws(() => set({}), /damaged and was left/);
    assert.throws(() => init(file, { project: 'Demo', thread: 'root' }), /damaged and was left/);
    assert.equal(readFileSync(file, 'utf8'), source);
  }
  assert.throws(() => load(join(dir, 'none.json')), /Run init first/);
  assert.throws(() => load(dir), /left as it is/);
});

test('init keeps an existing file, its name and its owner', t => {
  const { file, set } = setup(t);
  set({ asked: [{ task: 'One' }] });
  assert.equal(init(file, { project: 'Demo', thread: 'root' }), false);
  assert.throws(() => init(file, { project: 'New name', thread: 'root' }), /Keep that name/);
  assert.throws(() => init(file, { project: 'Demo', thread: 'other' }), /another thread/);
  assert.equal(load(file).asked.length, 1);
});

test('a held lock stops a write instead of being taken over', t => {
  const { file } = setup(t);
  mkdirSync(`${file}.lock`);
  assert.throws(() => update(file, () => {}, { waitMs: 30 }), /held by another writer/);
  assert.ok(existsSync(`${file}.lock`));
});

test('writes at the same time lose no task', async t => {
  const { dir, file } = setup(t);
  const count = 12;
  const codes = await Promise.all(Array.from({ length: count }, (_, i) => new Promise(done => {
    const child = spawn(process.execPath, [script, 'set', '--file', file], { env: childEnv(dir), stdio: ['pipe', 'ignore', 'inherit'] });
    child.on('close', done);
    child.stdin.end(JSON.stringify({ asked: [{ task: `Task ${i}` }] }));
  })));
  assert.deepEqual(codes, Array(count).fill(0));
  const { asked } = load(file);
  assert.deepEqual(asked.map(task => task.id), Array.from({ length: count }, (_, i) => String(i + 1)));
  assert.equal(new Set(asked.map(task => task.task)).size, count);
});

test('thread ids become safe file names that never collide', () => {
  assert.equal(fileName('4c4b-0a'), '4c4b-0a.json');
  const ids = ['thread:a%3Ab', 'thread:a%3AB', 'thread:a-3ab', '../../etc/x', 'ABC', 'abc', '..', 'x'.repeat(400), 'é'];
  const files = ids.map(fileName);
  assert.equal(new Set(files.map(name => name.toLowerCase())).size, ids.length);
  for (const name of files) assert.match(name, /^[a-z0-9_-]{1,100}\.json$/);
  assert.equal(threadId({ T3CODE_THREAD_ID: 'a', CODEX_THREAD_ID: 'b' }), 'a');
  assert.equal(threadId({ CLAUDE_CODE_SESSION_ID: 'c' }), 'c');
  assert.equal(threadId({}), null);
});

// ---- links, text and times ----

test('only plain http(s) links are allowed', () => {
  assert.equal(safeUrl('https://example.com/a?b=1'), 'https://example.com/a?b=1');
  for (const bad of ['t3-thread://x', 'javascript:alert(1)', ' https://example.com', 'data:text/html,x', '//example.com', 'https://', ['https://user:pw', 'example.com'].join('@'), null, 5]) {
    assert.equal(safeUrl(bad), null, String(bad));
  }
  assert.equal(threadUrl('e/1', "thread:a%3Ab.c~d'"), 'https://app.t3.codes/threads/e%2F1/thread%3Aa%253Ab%2Ec%7Ed%27');
  assert.equal(threadUrl(null, 'x'), null);
  assert.equal(threadUrl('e', null), null);
});

test('durations use the three largest units', () => {
  assert.equal(duration(0), '0s');
  assert.equal(duration(-5), '0s');
  assert.equal(duration(59.9), '59s');
  assert.equal(duration(3600), '1h');
  assert.equal(duration(90061), '1d 1h 1m');
  assert.equal(duration(604800 + 1), '1w 1s');
  assert.equal(duration(4380, 2), '1h 13m');
});

function database(t, { index = true, messageIndex = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dashboard-db-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'statev2.sqlite');
  const db = new sqlite.DatabaseSync(path);
  const P = 'orchestration_v2_projection_';
  db.exec(`CREATE TABLE ${P}threads (thread_id TEXT PRIMARY KEY, created_at TEXT, payload_json TEXT);
    CREATE TABLE ${P}provider_turns (thread_id TEXT, started_at TEXT, completed_at TEXT);
    CREATE TABLE ${P}subagents (child_thread_id TEXT, started_at TEXT, completed_at TEXT, status TEXT,
      origin TEXT, payload_json TEXT);
    CREATE TABLE ${P}runs (run_id TEXT PRIMARY KEY, thread_id TEXT, ordinal INTEGER, status TEXT);
    CREATE TABLE ${P}messages (message_id INTEGER PRIMARY KEY, thread_id TEXT, run_id TEXT, role TEXT,
      streaming INTEGER, created_at TEXT, payload_json TEXT);
    CREATE TABLE ${P}turn_items (thread_id TEXT, run_id TEXT, type TEXT, status TEXT, payload_json TEXT);
    CREATE INDEX turn_message ON ${P}turn_items(thread_id, json_extract(payload_json, '$.messageId'))
      WHERE type = 'assistant_message' AND json_valid(payload_json);
    CREATE UNIQUE INDEX run_order ON ${P}runs(thread_id, ordinal);
    CREATE INDEX a ON ${P}provider_turns(thread_id); CREATE INDEX b ON ${P}subagents(child_thread_id);`);
  if (messageIndex) db.exec(`CREATE INDEX message_order ON ${P}messages(thread_id, created_at, message_id)`);
  if (index) db.exec(`CREATE INDEX c ON ${P}threads(CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.lineage.rootThreadId') END)`);
  const thread = (id, root) => db.prepare(`INSERT INTO ${P}threads VALUES (?, '2026-01-01T00:00:00Z', ?)`).run(id, JSON.stringify({ lineage: { rootThreadId: root } }));
  const add = (table, id, from, to) => db.prepare(`INSERT INTO ${P}${table} (${table === 'subagents' ? 'child_thread_id' : 'thread_id'}, started_at, completed_at) VALUES (?, ?, ?)`).run(id, from, to);
  for (const [id, root] of [['root', 'root'], ['lead', 'root'], ['native', 'root'], ['other', 'other'], ['child', 'other'], ['stranger', 'stranger']]) thread(id, root);
  const at = minute => `2026-01-01T01:${String(minute).padStart(2, '0')}:00Z`;
  add('provider_turns', 'root', at(0), at(1));
  add('provider_turns', 'lead', at(0), at(2));
  add('provider_turns', 'lead', at(10), at(11));
  add('provider_turns', 'lead', null, null);
  add('subagents', 'lead', at(0), at(50)); // has turns, so this span is not counted
  add('subagents', 'native', at(3), at(7));
  add('provider_turns', 'child', at(0), at(5));
  add('provider_turns', 'stranger', at(0), at(59));
  db.close();
  return path;
}

// Run the actual embedded script with queued sibling messages, as in an iframe.
function cardFrames(data) {
  const frames = [];
  const queue = [];
  const flush = () => {
    while (queue.length) queue.shift()();
  };
  function mount(at, thread = data.thread, topLevel = false) {
    const frame = {
      card: { hidden: false },
      old: { hidden: true, lastElementChild: { textContent: 'Show' }, setAttribute() {} },
      links: new Map(),
    };
    const link = (from, to) => {
      if (!from.links.has(to)) from.links.set(to, {
        postMessage: data => queue.push(() => to.receive({ data, source: link(to, from) })),
      });
      return from.links.get(to);
    };
    const window = link(frame, frame);
    const parent = new Proxy({}, {
      get: (_, key) => key === 'length' ? frames.length : link(frame, frames[Number(key)]),
    });
    if (!topLevel) frames.push(frame);
    const { html } = render({ ...data, thread }, { now: new Date(at) });
    assert.match(html, /Older dashboard, replaced by a newer one below/);
    runInNewContext(html.match(/<script>([\s\S]+)<\/script>/)[1], {
      window,
      parent: topLevel ? window : parent,
      document: { getElementById: id => id === 'age' ? { dataset: { t: data.opened } } : frame[id] },
      addEventListener: (_, receive) => { frame.receive = receive; },
      setInterval() {},
    });
    frame.remove = () => frames.splice(frames.indexOf(frame), 1);
    frame.send = (other, data) => link(frame, other).postMessage(data);
    flush();
    return frame;
  }
  return { mount, flush };
}

test('older cards fold in either load order and can be shown and hidden', t => {
  const { file } = setup(t);
  const data = load(file);
  for (const drawTimes of [[100, 200], [200, 100]]) {
    const { mount } = cardFrames(data);
    const [a, b] = drawTimes.map(at => mount(at));
    const [older, newer] = drawTimes[0] < drawTimes[1] ? [a, b] : [b, a];
    assert.equal(newer.card.hidden, false);
    assert.equal(newer.old.hidden, true);
    assert.equal(older.card.hidden, true);
    assert.equal(older.old.hidden, false);
    older.old.onclick();
    assert.equal(older.card.hidden, false);
    assert.equal(older.old.lastElementChild.textContent, 'Hide');
    mount(300);
    assert.equal(newer.card.hidden, true);
    assert.equal(older.card.hidden, false);
    older.old.onclick();
    assert.equal(older.card.hidden, true);
    assert.equal(older.old.lastElementChild.textContent, 'Show');
  }
});

test('lone cards stay open and ignore unrelated or malformed messages', t => {
  const { file } = setup(t);
  const data = load(file);
  const { mount, flush } = cardFrames(data);
  const card = mount(100);
  assert.equal(card.card.hidden, false);
  const other = mount(200, 'another-thread');
  const standalone = mount(100, data.thread, true);
  assert.equal(standalone.card.hidden, false);
  assert.doesNotMatch(render(data, { standalone: true }).html, /orchestrateCard/);
  for (const invalid of [
    null, {}, { orchestrateCard: data.thread, at: '200' },
    { orchestrateCard: data.thread, at: Infinity }, { orchestrateCard: data.thread, at: NaN },
    { orchestrateCard: data.thread, at: 200, extra: true },
    { orchestrateCard: data.thread, at: 100 },
  ]) other.send(card, invalid);
  standalone.send(card, { orchestrateCard: data.thread, at: 200 });
  flush();
  assert.equal(card.card.hidden, false);
  assert.equal(card.old.hidden, true);
  assert.equal(other.card.hidden, false);
});

test('a reloaded card opens while its newer sibling is absent', t => {
  const { file } = setup(t);
  const { mount } = cardFrames(load(file));
  const older = mount(100);
  const newer = mount(200);
  assert.equal(older.card.hidden, true);
  newer.remove();
  assert.equal(older.card.hidden, true);
  older.remove();
  const reloaded = mount(100);
  assert.equal(reloaded.card.hidden, false);
  mount(200);
  assert.equal(reloaded.card.hidden, true);
});

test('times add up every turn under the root threads', { skip: !sqlite }, t => {
  const path = database(t);
  const data = { thread: 'root', threads: [], team: [{ thread: 'lead' }, { name: 'no thread' }] };
  const one = readTimes(data, path);
  assert.deepEqual([one.opened, Math.round(one.seconds), one.agents], ['2026-01-01T00:00:00Z', 8 * 60, 2]);
  assert.equal(Math.round(one.leads.get('lead')), 11 * 60);
  const two = readTimes({ ...data, threads: ['other', 'root'] }, path);
  assert.deepEqual([Math.round(two.seconds), two.agents], [13 * 60, 3]);
});

test('times are left out when T3 data is missing, changed, slow to read or unavailable', { skip: !sqlite }, t => {
  const data = { thread: 'root', threads: [], team: [] };
  const path = database(t);
  assert.equal(readTimes(data, join(path, '..', 'none.sqlite')), null);
  assert.ok(!existsSync(join(path, '..', 'none.sqlite')));
  assert.equal(readTimes({ ...data, thread: 'unknown' }, path), null);
  assert.equal(readTimes(data, database(t, { index: false })), null);
  const broken = join(path, '..', 'broken.sqlite');
  writeFileSync(broken, 'not a database');
  assert.equal(readTimes(data, broken), null);
  t.mock.method(process, 'getBuiltinModule', () => undefined);
  assert.equal(readTimes(data, path), null);
});

test('only settled reports from indexed child runs are shown, with reviewer fallback', { skip: !sqlite }, t => {
  const { file, set } = setup(t);
  const now = '2026-01-01T01:00:00Z';
  const fixture = path => {
    const db = new sqlite.DatabaseSync(path);
    const P = 'orchestration_v2_projection_';
    const thread = db.prepare(`INSERT OR REPLACE INTO ${P}threads VALUES (?, ?, ?)`);
    const run = db.prepare(`INSERT INTO ${P}runs VALUES (?, ?, ?, ?)`);
    const insertMessage = db.prepare(`INSERT INTO ${P}messages VALUES (NULL, ?, ?, 'assistant', ?, ?, ?)`);
    const turnItem = db.prepare(`INSERT INTO ${P}turn_items VALUES (?, ?, 'assistant_message', 'completed', ?)`);
    const message = (threadId, runId, streaming, at, text, phase) => {
      const { lastInsertRowid: messageId } = insertMessage.run(threadId, runId, streaming, at, JSON.stringify({ text }));
      turnItem.run(threadId, runId, JSON.stringify({ messageId, phase }));
    };
    for (const id of ['old', 'new', 'working', 'active', 'stream', 'reviewer', 'stranger', 'other', 'interrupted']) {
      const lineage = ['stranger', 'other'].includes(id) ? {} : { relationshipToParent: 'subagent' };
      thread.run(id, now, JSON.stringify({ lineage }));
      run.run(id, id, 1, 'completed');
      message(id, id, 0, now, `Interim ${id}`, 'commentary');
      message(id, id, 0, id === 'new' ? '2026-01-01T01:01:00Z' : now, `Final ${id}`,
        id === 'reviewer' ? undefined : 'final_answer');
    }
    run.run('running', 'working', 2, 'running');
    message('working', 'running', 0, now, 'Interim working again', 'commentary');
    run.run('cancelled', 'interrupted', 2, 'interrupted');
    message('interrupted', 'cancelled', 0, now, 'Interim interrupted', 'commentary');
    run.run('commentary-only', 'interrupted', 3, 'completed');
    message('interrupted', 'commentary-only', 0, now, 'Interim commentary', 'commentary');
    message('interrupted', 'commentary-only', 0, now, 'Interim partial answer', 'partial_answer');
    db.exec(`INSERT INTO ${P}subagents (child_thread_id, status) VALUES ('active', 'running')`);
    message('stream', 'stream', 1, now, 'Still streaming', 'final_answer');
    message('new', 'new', 1, '2026-01-01T01:02:00Z', 'Still streaming', 'final_answer');
    message('interrupted', 'interrupted', 0, now, ' \t\n ', 'final_answer');
    db.close();
    return path;
  };
  const round = { round: 1, found: 'Pass', built: ['M', null], reviewed: ['M', 'reviewer'], score: '9/10' };
  set({ threads: ['other'], asked: [
    { task: 'Leads', status: 'In review', sessions: [['Old lead', 'old'], ['Running lead', 'working']] },
    { task: 'Reviewer fallback', sessions: [['Active lead', 'active']], rounds: [round, { group: 'Later' }] },
    { task: 'Main threads', sessions: [['Here', 'root'], ['Other', 'other'], ['Unlisted main', 'stranger']] },
    { task: 'Interrupted follow-up', sessions: [['Lead', 'interrupted']] },
    { task: 'Streaming follow-up', sessions: [['Stream', 'stream']] },
  ], team: [{ task: '1', name: 'New lead', thread: 'new' }] });
  const data = load(file);
  const times = readTimes(data, fixture(database(t)));
  assert.deepEqual([...times.reports.keys()].sort(), ['interrupted', 'new', 'old', 'reviewer', 'stream']);
  const { html } = render(data, { times, open: ['all'] });
  assert.match(html, /<details class="rv"><summary><b>Report<\/b><span>New lead<\/span>.*Final new/);
  assert.match(html, /<details class="rv"><summary><b>Report<\/b><span>Reviewer<\/span>.*Final reviewer/);
  assert.match(html, /<details class="rv"><summary><b>Report<\/b><span>Lead<\/span>.*Final interrupted/);
  assert.match(html, /<b>Report<\/b><span>Stream<\/span>.*Final stream/);
  assert.doesNotMatch(html, /Interim|Still streaming|Final (?:old|working|active|other|stranger)/);
  const reportsOnly = readTimes(data, fixture(database(t, { index: false })));
  assert.ok(render(data, { times: reportsOnly }).html.includes('Final new'));
  assert.ok(!render(data, { times: reportsOnly }).html.includes('Total agent time'));
  const noReports = readTimes(data, fixture(database(t, { messageIndex: false })));
  assert.equal(noReports.reports.size, 0);
});

test('a completed native reviewer can supply a final report without a run row', { skip: !sqlite }, t => {
  const { file, set } = setup(t);
  const path = database(t);
  const db = new sqlite.DatabaseSync(path);
  const P = 'orchestration_v2_projection_';
  db.prepare(`UPDATE ${P}threads SET payload_json = ? WHERE thread_id = 'native'`)
    .run(JSON.stringify({ lineage: { rootThreadId: 'root', relationshipToParent: 'subagent' } }));
  db.prepare(`UPDATE ${P}subagents SET status = 'completed', origin = 'provider_native',
    payload_json = ? WHERE child_thread_id = 'native'`).run(JSON.stringify({ result: 'Native final report' }));
  db.close();
  set({ asked: [{ task: 'Reviewed', rounds: [{ round: 1, found: 'Pass', built: ['M', null],
    reviewed: ['M', 'native'], score: '9/10' }] }] });
  const data = load(file);
  const times = readTimes(data, path);
  assert.equal(times.reports.get('native')?.text, 'Native final report');
  assert.match(render(data, { times, open: ['all'] }).html, /Native final report/);
});

test('reports escape markup, allow only safe links and hide trailing JSON fences', () => {
  const md = markdown([
    '# Summary', '**It worked**', '- See [docs](https://example.com/?a=1&b=2)',
    '- [<img src=x>](javascript:alert)', '- `[code](https://example.com)`',
    '```json', '{"visible":"example"}', '```', 'More detail.',
    '```JSON', '{"rounds":"hidden"}', '```', '', '```json', '{"more":"hidden"}', '```', ' ',
  ].join('\n'));
  assert.match(md, /<p><b>Summary<\/b><\/p><p><b>It worked<\/b><\/p><ul>/);
  assert.ok(md.includes('href="https://example.com/?a=1&#38;b=2"'));
  assert.ok(md.includes('&#60;img src=x&#62;'));
  assert.ok(md.includes('<code>[code](https://example.com)</code>'));
  assert.ok(md.includes('example') && md.includes('visible'));
  assert.doesNotMatch(md, /<img|href="javascript|hidden/);
  assert.match(markdown('<svg onload=attack>'), /&#60;svg/);
  for (const value of ['['.repeat(1000000), '*'.repeat(1000000), '[link](' + 'a'.repeat(1000000),
    '\n```json\n' + 'private-rounds'.repeat(100000)]) {
    const rendered = markdown(value);
    assert.match(rendered, /Report shortened/);
    assert.doesNotMatch(rendered, /private-rounds/);
    assert.ok(rendered.length < 15000);
  }
});

// ---- drawing ----

const NOW = new Date('2026-01-01T01:02:03Z');

test('the card groups tasks in order, with only the decisions visible by default', t => {
  const { file, set } = setup(t);
  set({
    asked: [{ task: 'Shipped', status: 'Done', branch: 'main', score: '9/10', built: 'M1' },
      { task: 'Decide', status: 'Needs you', branch: 'feat/x', left: 'Choose a limit.' },
      { task: 'Unused', status: 'Dropped' }, { task: 'Drafting', status: 'Working' },
      { task: 'Checking', status: 'In review', left: 'Finish review.' }],
    extra: [{ task: 'Fix clock', why: 'It broke', status: 'Blocked' }, { task: 'Later', why: 'Follow up' }],
    team: [{ task: '1', name: 'Lead', thread: 'lead', model: 'M1', status: 'Done' }],
  });
  const times = { opened: '2026-01-01T00:00:00Z', seconds: 61, agents: 4, leads: new Map([['lead', 95]]) };
  const { html, height } = render(load(file), { env: ENV, times, now: NOW });
  for (const part of ['<b>1 of 4</b>', '<b class="you">1</b>', '>1h 2m 3s</b>', '<b>1m 1s</b>', '<b>4</b>', 'width:25%',
    '<div class="sec you">', '>For you</b><span>Choose a limit.', '<div class="panel"><span class="todo"><b>Left to do</b>',
    '<span class="tag">OG</span>', '<span class="tag x">XTR</span>', '<dt>Why</dt><dd>It broke</dd>', '<span class="n">1m</span>']) {
    assert.ok(html.includes(part), part);
  }
  assert.deepEqual([...html.matchAll(/<(?:div class="sh"|summary)><b>(Needs you|Working|Others|Done|Team)<\/b><span>(\d+)/g)]
    .map(match => match.slice(1)), [['Needs you', '1'], ['Working', '2'], ['Others', '3'], ['Done', '1'], ['Team', '1']]);
  assert.ok(!/<details[^>]* open|>Status<|var\(--border|border-(top|bottom):/.test(html));
  assert.ok(height >= 380 && height <= 425);
});

test('without T3 records the card still draws and leaves those stats out', t => {
  const { file } = setup(t);
  const { html, height } = render(load(file), { now: NOW });
  for (const part of ['Total agent time', 'Agents used', '<b>Others</b>', '<b>Team</b>', 'Latest:', 'NaN', 'undefined']) assert.ok(!html.includes(part), part);
  assert.ok(html.includes('Open for') && html.includes('>1h 2m 3s</b>') && html.includes('0 of 0'));
  assert.ok(height >= 80);
});

test('sessions link to T3, except this thread and sessions with no known address', t => {
  const { file, set } = setup(t);
  set({ asked: [{ task: 'One', how: 'Fast', sessions: [['Mine', 'root'], ['Lead', 'thread:l1']], links: [['PR #1', 'https://example.com/1']],
    branch: 'main',
    rounds: [{ group: 'Run 1' }, { round: 1, found: 'Bug', built: ['M1', 'root'], reviewed: ['M2', 'thread:c1'], score: '7/10' },
      { round: 2, found: 'Passed', built: ['M1', null], reviewed: ['M2', 'thread:c2'], score: '9/10' }] }] });
  const data = load(file);
  const { html } = render(data, { env: ENV, open: ['1'] });
  assert.ok(html.includes('Built in this thread') && !html.includes('Mine'));
  assert.ok(html.includes('href="https://app.t3.codes/threads/env-1/thread%3Al1"'));
  assert.ok(html.includes('<span class="pn">M1</span>') && html.includes('2 rounds, last score 9/10'));
  assert.ok(html.includes('<p>Fast</p>') && !html.includes('<dt>How</dt>'));
  assert.equal(html.match(/<details[^>]* open/g).length, 2);
  assert.match(html, /<details class="rv"><summary><b>Reviews<\/b>/);
  assert.doesNotMatch(html, /Latest:|In use|>Where</);
  const plain = render(data).html;
  assert.ok(!plain.includes('app.t3.codes') && plain.includes('<span class="here">Lead</span>'));
  assert.ok(!/href="(?!https?:)/.test(html + plain));
});

test('all text is escaped, and a bad link in memory is drawn as text', () => {
  const evil = '"><script>alert(1)</script>\'&';
  assert.equal(escape(evil), '&#34;&#62;&#60;script&#62;alert(1)&#60;/script&#62;&#39;&#38;');
  const task = { id: evil, task: evil, status: 'Done', branch: evil, built: evil, reviewed: evil, score: evil, asked: evil, result: evil, how: evil, left: evil,
    sessions: [[evil, evil]], links: [[evil, 'javascript:x']],
    rounds: [{ group: evil }, { round: evil, found: evil, built: [evil, evil], reviewed: [evil, null], score: evil }] };
  const data = { project: evil, thread: 'root', opened: NOW.toISOString(), asked: [task], extra: [{ ...task, why: evil }],
    team: [{ task: evil, name: evil, model: evil, status: evil, thread: evil }] };
  const { html } = render(data, { env: evil, now: NOW });
  assert.equal(html.match(/<script/g).length, 1);
  assert.ok(!html.includes('alert(1)</script>') && !html.includes('t3-thread:') && !html.includes('javascript:'));
});

// ---- command line ----

test('the commands work end to end from the thread id alone', t => {
  const { dir } = setup(t);
  mkdirSync(join(dir, 't3', 'userdata'), { recursive: true });
  writeFileSync(join(dir, 't3', 'userdata', 'environment-id'), `${ENV}\n`);
  const env = { T3CODE_THREAD_ID: 'thread:Main%3A1' };
  const run = (args, input) => {
    const result = cli(dir, args, { ...env, input });
    assert.equal(result.stderr, '');
    return JSON.parse(result.stdout);
  };
  const { file, created } = run(['init', '--project', 'Demo']);
  assert.ok(created && file.startsWith(join(dir, '.agents', 'orchestrate', 'tasks')));
  assert.deepEqual(run(['set'], '{"asked":[{"task":"One","sessions":[["Lead","l1"]]}]}').added, ['1']);
  const patch = join(dir, 'patch.json');
  writeFileSync(patch, '{"asked":[{"id":"1","status":"Done"}]}');
  run(['set', patch]);
  assert.equal(run(['show']).asked[0].status, 'Done');
  const card = run(['render', '--standalone', '--open', 'all']);
  const html = readFileSync(card.out, 'utf8');
  assert.ok(html.includes(`/threads/${ENV}/l1`) && html.includes('--background:#fff') && card.height >= 80);
  assert.equal(card.title, 'Demo');
  assert.ok(run(['render', '--out', join(dir, 'x.html')]).out.endsWith('x.html'));
  const other = cli(dir, ['show'], { T3CODE_THREAD_ID: 'thread:main%3a1' });
  assert.equal(other.status, 1);
  assert.match(other.stderr, /Run init first/);
});

test('without any thread id, init makes one and later commands ask for it', t => {
  const { dir } = setup(t);
  const { thread } = JSON.parse(cli(dir, ['init', '--project', 'Offline']).stdout);
  writeFileSync(join(dir, '.agents', 'orchestrate', 'tasks', 'bad.json'), '{');
  const lost = cli(dir, ['show']);
  assert.equal(lost.status, 1);
  assert.ok(lost.stderr.includes(`--thread ${thread}  (Offline)`) && lost.stderr.includes('bad.json (damaged)'));
  assert.equal(JSON.parse(cli(dir, ['show', '--thread', thread]).stdout).project, 'Offline');
});

test('bad commands fail with a short message, also through a symlink', t => {
  const { dir, file } = setup(t);
  assert.throws(() => main(['show'], { env: {} }), /No thread id/);
  assert.throws(() => main(['draw', '--file', file], { env: {} }), /Commands:/);
  assert.throws(() => main(['show', '--nope'], { env: {} }), /not a known option/);
  assert.throws(() => main(['show', '--file'], { env: {} }), /value is missing/);
  assert.throws(() => main(['set', '--file', file], { env: {}, stdin: () => '{' }), /not valid JSON/);
  assert.throws(() => main(['render', '--file', file, '--out', file], { env: {} }), /must not be the task file/);
  const linked = join(dir, 'linked.mjs');
  symlinkSync(script, linked);
  const result = spawnSync(process.execPath, [linked, 'draw', '--file', file], { encoding: 'utf8', env: childEnv(dir) });
  assert.deepEqual([result.status, result.stdout], [1, '']);
  assert.match(result.stderr, /^Commands:/);
});
