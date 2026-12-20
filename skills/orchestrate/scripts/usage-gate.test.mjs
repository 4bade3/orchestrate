import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, symlink, utimes } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { gate, recommend, shares, summarize, codexSnapshot, claudeSnapshot, hookOutput, MAX_AGE_MS } from './usage-gate.mjs';
const now = Date.now();
const H = 3600;
const reset = Math.floor(now / 1000) + 10 * H;
const record = (used = 20, timestamp = new Date(now).toISOString(), minutes = 10080) => ({ timestamp, type: 'event_msg', payload: { type: 'token_count', rate_limits: { limit_id: 'codex', primary: { used_percent: used, window_minutes: minutes, resets_at: reset } } } });
const event = (used = 0.4, bucket = 'five_hour') => ({ timestamp: new Date(now).toISOString(), type: 'rate_limit_event', rate_limit_info: { rateLimitType: bucket, utilization: used, resetsAt: reset } });
const t3 = (five = 0.05, week = 0.4, weekReset = reset, ts = new Date(now).toISOString(), extra = {}) => `[${ts}] NTIVE: ` + JSON.stringify({ provider: 'claudeAgent', event: { direction: 'incoming', stage: 'decoded', payload: { type: 'rate_limit_event', rate_limit_info: { status: 'allowed', unifiedWindows: { five_hour: { utilization: five, resetsAt: reset, status: 'allowed' }, seven_day: { utilization: week, resetsAt: weekReset, status: 'allowed', ...extra } } } } } });
const p = (usedPct, urgency = 1, blocked = false) => ({ usedPct, urgency, blocked });
async function fixture(t) {
  const home = await mkdtemp(join(tmpdir(), 'usage-gate-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  await mkdir(join(home, '.codex/sessions'), { recursive: true });
  await mkdir(join(home, '.claude/projects/project'), { recursive: true });
  await mkdir(join(home, '.t3/userdata/logs/provider'), { recursive: true });
  return home;
}
const t3file = home => join(home, '.t3/userdata/logs/provider/events.thread.log');

test('missing sources stay unknown; preference is explicit', async t => {
  const result = await gate({ home: await fixture(t), now, prefer: 'claude' });
  assert.equal(result.codex.usedPct, null); assert.equal(result.claude.resetsAt, null); assert.equal(result.recommend, 'claude');
  assert.deepEqual(result.shares, { codex: 0, claude: 1 });
});
test('real session metadata is read, ordinary transcript examples are ignored', async t => {
  const home = await fixture(t);
  await writeFile(join(home, '.codex/sessions/session.jsonl'), JSON.stringify(record()) + '\n');
  await writeFile(join(home, '.claude/projects/project/session.jsonl'), JSON.stringify({ type: 'assistant', message: { usage: { input_tokens: 900000 }, content: [event(1)] } }) + '\n');
  const result = await gate({ home, now });
  assert.equal(result.codex.usedPct, 20); assert.equal(result.claude.usedPct, null);
});
test('Codex windows are named by length; the fullest sets usedPct, weekly sets the plan', () => {
  const r = record(30); r.payload.rate_limits.secondary = { used_percent: 88, window_minutes: 300, resets_at: reset + 7000 };
  const s = codexSnapshot(r, now);
  assert.equal(s.windows.weekly.usedPct, 30); assert.equal(s.windows.five_hour.usedPct, 88);
  const v = summarize(s.windows, s.source, now);
  assert.equal(v.usedPct, 88); assert.equal(v.resetsAt, new Date((reset + 7000) * 1000).toISOString());
  assert.equal(v.remainingPct, 70); assert.equal(v.blocked, false);
});
test('urgency is weekly remaining percent per hour until reset', () => {
  const v = summarize({ weekly: { usedPct: 40, resetsAt: new Date(now + 20 * H * 1000).toISOString() } }, 's', now);
  assert.equal(v.remainingPct, 60); assert.equal(v.hoursToReset, 20); assert.equal(v.urgency, 3);
  const soon = summarize({ weekly: { usedPct: 90, resetsAt: new Date(now + 600 * 1000).toISOString() } }, 's', now);
  assert.equal(soon.urgency, 10, 'under one hour counts as one hour');
});
test('near-limit windows block a provider', () => {
  const later = new Date(now + 5 * H * 1000).toISOString();
  assert.equal(summarize({ five_hour: { usedPct: 90, resetsAt: later }, weekly: { usedPct: 10, resetsAt: later } }, 's', now).blocked, true);
  assert.equal(summarize({ weekly: { usedPct: 98, resetsAt: later } }, 's', now).blocked, true);
  assert.equal(summarize({ weekly: { usedPct: 97, resetsAt: later } }, 's', now).urgency > 0, true);
});
test('stale and future snapshots cannot assert remaining quota', () => {
  assert.equal(codexSnapshot(record(4, new Date(now - MAX_AGE_MS - 1).toISOString()), now), null);
  assert.equal(codexSnapshot(record(4, new Date(now + 120000).toISOString()), now), null);
});
test('expired windows become unknown rather than assumed zero', () => {
  const r = record(); r.payload.rate_limits.primary.resets_at = Math.floor(now / 1000) - 1;
  const s = codexSnapshot(r, now);
  assert.equal(summarize(s.windows, s.source, now).usedPct, null);
});
test('bad percentages and string numbers do not become estimates', () => {
  for (const used of [-1, 101, '0', NaN, null]) {
    const s = codexSnapshot(record(used), now);
    assert.equal(summarize(s.windows, s.source, now).usedPct, null);
  }
});
test('other metered buckets do not masquerade as the general Codex quota', () => {
  const r = record(); r.payload.rate_limits.limit_id = 'other'; assert.equal(codexSnapshot(r, now), null);
});
test('Claude explicit utilization is converted from fraction to percent', () => {
  assert.equal(claudeSnapshot(event(), now).windows.five_hour.usedPct, 40);
  assert.equal(claudeSnapshot(event(0.5, 'seven_day_opus'), now), null);
});
test('Claude ignores unsupported window names in both record shapes', () => {
  for (const name of ['constructor', '__proto__', 'toString', 'weekly']) {
    assert.equal(claudeSnapshot(event(1, name), now), null);
    const report = { ...event(), rate_limit_info: {
      unifiedWindows: { [name]: { utilization: 1, resetsAt: reset } },
    } };
    assert.equal(claudeSnapshot(report, now), null);
  }
  assert.equal(claudeSnapshot(event(1, ['five_hour']), now), null);
});
test('T3 provider log events give both Claude windows', async t => {
  const home = await fixture(t);
  await writeFile(t3file(home), ['[x] other line', t3(0.05, 0.4)].join('\n') + '\n');
  const { claude } = await gate({ home, now });
  assert.equal(claude.windows.five_hour.usedPct, 5); assert.equal(claude.windows.weekly.usedPct, 40);
  assert.equal(claude.remainingPct, 60); assert.match(claude.source, /T3 provider logs/);
});
test('T3 log text that only mentions rate_limit_event is ignored', async t => {
  const home = await fixture(t);
  const quoted = `[${new Date(now).toISOString()}] NTIVE: ` + JSON.stringify({ provider: 'claudeAgent', event: { direction: 'outgoing', payload: { type: 'assistant', text: t3(1, 1) } } });
  const otherProvider = t3(1, 1).replace('"claudeAgent"', '"codex"');
  await writeFile(t3file(home), [quoted, otherProvider].join('\n'));
  assert.equal((await gate({ home, now })).claude.usedPct, null);
});
test('a rejected Claude window counts as full', async t => {
  const home = await fixture(t);
  await writeFile(t3file(home), t3(0.1, 0.5, reset, new Date(now).toISOString(), { status: 'rejected' }));
  const { claude } = await gate({ home, now });
  assert.equal(claude.usedPct, 100); assert.equal(claude.blocked, true);
});
for (const [shape, rateLimitInfo] of [
  ['event-level', { rateLimitType: 'five_hour', status: 'rejected' }],
  ['unified window', { unifiedWindows: { five_hour: { status: 'rejected' } } }],
  ['combined record', { rateLimitType: 'five_hour', status: 'rejected', unifiedWindows: { five_hour: { status: 'rejected' } } }],
]) {
  test(`a fresh ${shape} Claude rejection blocks without a reset`, async t => {
    const home = await fixture(t);
    const path = join(home, '.claude/projects/project/s.jsonl');
    const rejection = { ...event(), rate_limit_info: rateLimitInfo };
    await writeFile(path, JSON.stringify(rejection));

    const result = await gate({ home, now, prefer: 'claude' });
    assert.equal(result.claude.blocked, true);
    assert.equal(result.claude.usedPct, null);
    assert.equal(result.claude.resetsAt, null);
    assert.deepEqual(result.claude.windows, {});
    assert.match(result.claude.source, /rate_limit_event/);
    assert.equal(result.recommend, 'codex');
    assert.deepEqual(result.shares, { codex: 1, claude: 0 });

    rejection.timestamp = new Date(now - MAX_AGE_MS - 1).toISOString();
    await writeFile(path, JSON.stringify(rejection));
    const stale = await gate({ home, now, prefer: 'claude' });
    assert.equal(stale.claude.blocked, false);
    assert.equal(stale.recommend, 'claude');
  });
}
for (const [label, resetsAt, blocked] of [
  ['expired', Math.floor(now / 1000) - 1, false],
  ['future', reset, true],
]) {
  test(`a nested Claude rejection uses the ${label} reset for the same event-level window`, async t => {
    const home = await fixture(t);
    const rejection = event();
    rejection.rate_limit_info = {
      rateLimitType: 'five_hour',
      status: 'rejected',
      resetsAt,
      unifiedWindows: { five_hour: { status: 'rejected' } },
    };
    await writeFile(join(home, '.claude/projects/project/s.jsonl'), JSON.stringify(rejection));

    const result = await gate({ home, now, prefer: 'claude' });
    assert.equal(result.claude.blocked, blocked);
    assert.equal(result.claude.windows.five_hour?.usedPct, blocked ? 100 : undefined);
    assert.equal(result.recommend, blocked ? 'codex' : 'claude');

    rejection.rate_limit_info.status = 'allowed';
    await writeFile(join(home, '.claude/projects/project/s.jsonl'), JSON.stringify(rejection));
    const nestedOnly = await gate({ home, now, prefer: 'claude' });
    assert.equal(nestedOnly.claude.blocked, blocked);
    assert.equal(nestedOnly.claude.windows.five_hour?.usedPct, blocked ? 100 : undefined);
  });
}
test('other Claude windows keep their readings while a rejection has no reset', async t => {
  const home = await fixture(t);
  const path = join(home, '.claude/projects/project/s.jsonl');
  const rejection = event();
  rejection.timestamp = new Date(now - 2000).toISOString();
  rejection.rate_limit_info = { rateLimitType: 'five_hour', status: 'rejected' };
  const weekly = event(0.4, 'seven_day');
  await writeFile(path, [rejection, weekly].map(JSON.stringify).join('\n'));
  const { claude } = await gate({ home, now });
  assert.equal(claude.blocked, true);
  assert.equal(claude.urgency, 0);
  assert.equal(claude.windows.weekly.usedPct, 40);

  await writeFile(path, [rejection, weekly, event(0.2)].map(JSON.stringify).join('\n'));
  assert.equal((await gate({ home, now })).claude.blocked, false);
});
test('a Claude rejection with an invalid reset blocks until the sample ages out', async t => {
  const home = await fixture(t);
  const path = join(home, '.claude/projects/project/s.jsonl');
  for (const resetsAt of ['invalid', false, 9e12]) {
    const rejected = { status: 'rejected', resetsAt };
    for (const rate_limit_info of [
      { rateLimitType: 'five_hour', ...rejected },
      { unifiedWindows: { five_hour: rejected } },
      { rateLimitType: 'five_hour', ...rejected, unifiedWindows: { five_hour: rejected } },
    ]) {
      const rejection = { ...event(), rate_limit_info };
      await writeFile(path, JSON.stringify(rejection));
      const fresh = await gate({ home, now, prefer: 'claude' });
      assert.equal(fresh.claude.blocked, true);
      assert.equal(fresh.claude.resetsAt, null);
      assert.equal(fresh.recommend, 'codex');

      rejection.timestamp = new Date(now - MAX_AGE_MS - 1).toISOString();
      await writeFile(path, JSON.stringify(rejection));
      const stale = await gate({ home, now, prefer: 'claude' });
      assert.equal(stale.claude.blocked, false);
    }
  }
});
test('a valid reset can resolve a malformed reset in the other shape', async t => {
  const home = await fixture(t);
  const path = join(home, '.claude/projects/project/s.jsonl');
  for (const resetsAt of [reset, Math.floor(now / 1000) - 1]) {
    for (const [outer, inner] of [['invalid', resetsAt], [resetsAt, 'invalid']]) {
      const rate_limit_info = {
        rateLimitType: 'five_hour',
        status: outer === 'invalid' ? 'rejected' : 'allowed',
        resetsAt: outer,
        unifiedWindows: {
          five_hour: { status: inner === 'invalid' ? 'rejected' : 'allowed', resetsAt: inner },
        },
      };
      await writeFile(path, JSON.stringify({ ...event(), rate_limit_info }));
      const { claude } = await gate({ home, now });
      assert.equal(claude.blocked, resetsAt === reset);
      assert.equal(claude.windows.five_hour?.usedPct, resetsAt === reset ? 100 : undefined);
    }
  }
});
test('newest snapshot overrides older one even when new window is invalid', async t => {
  const home = await fixture(t); const r = record(90); r.payload.rate_limits.primary.resets_at = 1;
  await writeFile(join(home, '.codex/sessions/s.jsonl'), [record(5, new Date(now - 1000).toISOString()), r].map(JSON.stringify).join('\n'));
  assert.equal((await gate({ home, now })).codex.usedPct, null);
});
test('Claude latest event per window is used', async t => {
  const home = await fixture(t);
  const old = event(0.99); old.timestamp = new Date(now - 1000).toISOString();
  await writeFile(join(home, '.claude/projects/project/s.jsonl'), [old, event(0.2), event(0.7, 'seven_day')].map(JSON.stringify).join('\n'));
  const { claude } = await gate({ home, now });
  assert.equal(claude.windows.five_hour.usedPct, 20); assert.equal(claude.usedPct, 70);
});
test('a file with an older modification time but a newer event is still read', async t => {
  const home = await fixture(t); const dir = join(home, '.t3/userdata/logs/provider');
  for (let i = 0; i < 12; i++) {
    const f = join(dir, `events.${i}.log`);
    await writeFile(f, t3(0.05, 0.9, reset, new Date(now - (i + 2) * 60000).toISOString()));
    const m = new Date(now - i * 60000); await utimes(f, m, m);
  }
  const skewed = join(dir, 'events.skewed.log'); // Newest event, oldest mtime.
  await writeFile(skewed, t3(0.05, 0.3, reset, new Date(now).toISOString()));
  const old = new Date(now - 60 * 60000); await utimes(skewed, old, old);
  assert.equal((await gate({ home, now })).claude.windows.weekly.usedPct, 30);
});
test('both sides blocked means no route and zero shares', async t => {
  const blockedSide = p(99, 0, true);
  assert.equal(recommend(blockedSide, blockedSide, 'claude'), null);
  assert.deepEqual(shares(blockedSide, blockedSide, null), { codex: 0, claude: 0 });
  const home = await fixture(t);
  await writeFile(join(home, '.codex/sessions/s.jsonl'), JSON.stringify(record(99)));
  await writeFile(t3file(home), t3(0.95, 0.2));
  const result = await gate({ home, now });
  assert.equal(result.recommend, null); assert.deepEqual(result.shares, { codex: 0, claude: 0 });
});
test('an invalid window cannot hide a known block', () => {
  const later = new Date(now + 5 * H * 1000).toISOString();
  const a = summarize({ five_hour: { usedPct: 90, resetsAt: later }, weekly: null }, 's', now);
  assert.equal(a.blocked, true); assert.equal(a.urgency, 0);
  const b = summarize({ five_hour: null, weekly: { usedPct: 98, resetsAt: later } }, 's', now);
  assert.equal(b.blocked, true);
  const c = summarize({ five_hour: null, weekly: { usedPct: 50, resetsAt: later } }, 's', now);
  assert.equal(c.usedPct, 50, 'an expired short window does not discard valid weekly data');
  assert.equal(typeof c.urgency, 'number');
  const d = summarize({ five_hour: { usedPct: 50, resetsAt: later }, weekly: null }, 's', now);
  assert.equal(d.usedPct, null, 'an invalid weekly window keeps the provider unknown');
});
test('Claude rejections are kept in both record shapes', () => {
  const unified = { type: 'rate_limit_event', rate_limit_info: { status: 'rejected', rateLimitType: 'five_hour', resetsAt: reset, unifiedWindows: { five_hour: { utilization: 0.5, resetsAt: reset, status: 'allowed' }, seven_day: { utilization: 0.5, resetsAt: reset, status: 'allowed' } } } };
  const s = claudeSnapshot(unified, now, new Date(now).toISOString());
  assert.equal(s.windows.five_hour.usedPct, 100); assert.equal(summarize(s.windows, '', now).blocked, true);
  const noUtil = { type: 'rate_limit_event', rate_limit_info: { unifiedWindows: { five_hour: { resetsAt: reset, status: 'allowed', utilization: 0.1 }, seven_day: { resetsAt: reset, status: 'rejected' } } } };
  assert.equal(claudeSnapshot(noUtil, now, new Date(now).toISOString()).windows.weekly.usedPct, 100);
});
test('T3 lines must use the log format and the incoming Claude envelope', async t => {
  const home = await fixture(t);
  const bare = { type: 'rate_limit_event', rate_limit_info: { unifiedWindows: { five_hour: { utilization: 0.99, resetsAt: reset }, seven_day: { utilization: 0.99, resetsAt: reset } } } };
  const ts = new Date(now).toISOString();
  const copied = `[${ts}] DEBUG: copied example ` + t3(1, 1).slice(t3(1, 1).indexOf('{'));
  await writeFile(t3file(home), [copied, `[${ts}] NTIVE: ` + JSON.stringify(bare)].join('\n'));
  assert.equal((await gate({ home, now })).claude.usedPct, null);
});
test('symlinked source roots and parents are refused', async t => {
  const home = await fixture(t); const elsewhere = await mkdtemp(join(tmpdir(), 'usage-gate-target-'));
  t.after(() => rm(elsewhere, { recursive: true, force: true }));
  await mkdir(join(elsewhere, 'sessions'), { recursive: true });
  await writeFile(join(elsewhere, 'sessions/s.jsonl'), JSON.stringify(record(77)));
  await rm(join(home, '.codex'), { recursive: true }); await symlink(elsewhere, join(home, '.codex'));
  await mkdir(join(elsewhere, 'provider'), { recursive: true });
  await writeFile(join(elsewhere, 'provider/events.x.log'), t3(0.1, 0.77));
  await rm(join(home, '.t3/userdata/logs/provider'), { recursive: true }); await symlink(join(elsewhere, 'provider'), join(home, '.t3/userdata/logs/provider'));
  const result = await gate({ home, now });
  assert.equal(result.codex.usedPct, null); assert.equal(result.claude.usedPct, null);
});
test('source text never echoes raw timestamp text', () => {
  const r = record(10, new Date(Math.floor(now / 1000) * 1000).toUTCString() + ' (LEAK_MARKER)');
  const s = codexSnapshot(r, now);
  assert.ok(s, 'the fixture timestamp must be accepted for this test to mean anything');
  assert.doesNotMatch(s.source, /LEAK_MARKER/);
  assert.match(s.source, /sampled \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z\)/);
});
test('a short window alone gives no urgency score', () => {
  const v = summarize({ five_hour: { usedPct: 10, resetsAt: new Date(now + H * 1000).toISOString() } }, 's', now);
  assert.equal(v.urgency, null); assert.equal(v.blocked, false);
  assert.equal(recommend(v, p(50, 0.5), 'codex'), 'claude');
  assert.equal(summarize({ five_hour: { usedPct: 95, resetsAt: new Date(now + H * 1000).toISOString() } }, 's', now).blocked, true);
});
test('blocking uses full precision, not rounded values', () => {
  const later = new Date(now + 5 * H * 1000).toISOString();
  const v = summarize({ five_hour: { usedPct: 89.999, resetsAt: later }, weekly: { usedPct: 10, resetsAt: later } }, 's', now);
  assert.equal(v.blocked, false);
});
test('malformed lines and missing permissions do not break the gate', async t => {
  const home = await fixture(t); await writeFile(join(home, '.codex/sessions/s.jsonl'), '{"rate_limits":bad}\n');
  await writeFile(t3file(home), '[bad] x: {"rate_limit_event": nope}\n');
  const result = await gate({ home, now });
  assert.equal(result.codex.usedPct, null); assert.equal(result.claude.usedPct, null);
});
test('symlinks and forbidden-looking hidden directories are never followed', async t => {
  const home = await fixture(t); const target = join(home, 'private.jsonl');
  await writeFile(target, JSON.stringify(record(99))); await symlink(target, join(home, '.codex/sessions/linked.jsonl'));
  await mkdir(join(home, '.codex/sessions/.keys')); await writeFile(join(home, '.codex/sessions/.keys/s.jsonl'), JSON.stringify(record(99)));
  assert.equal((await gate({ home, now })).codex.usedPct, null);
});
test('large transcript tails discard partial lines and find final quota record', async t => {
  const home = await fixture(t);
  await writeFile(join(home, '.codex/sessions/s.jsonl'), 'x'.repeat(1024 * 1024 + 200) + '\n' + JSON.stringify(record(42)) + '\n');
  assert.equal((await gate({ home, now })).codex.usedPct, 42);
});
test('recommend picks higher urgency, skips blocked, never treats unknown as zero', () => {
  assert.equal(recommend(p(50, 3), p(10, 1)), 'codex');
  assert.equal(recommend(p(10, 1), p(50, 3)), 'claude');
  assert.equal(recommend(p(20, 2), p(20, 2), 'claude'), 'claude');
  assert.equal(recommend(p(95, 0, true), p(10, 1)), 'claude');
  assert.equal(recommend(p(10, 1), p(null, null)), 'codex');
  assert.equal(recommend(p(null, null), p(10, 1)), 'claude');
  assert.equal(recommend(p(null, null), p(null, null), 'claude'), 'claude');
  assert.equal(recommend(p(100, 0, true), p(null, null)), 'claude');
  assert.equal(recommend(p(null, null), p(100, 0, true), 'claude'), 'codex');
  assert.equal(recommend(p(100, 0, true), p(100, 0, true), 'claude'), null);
});
test('shares split parallel work by urgency', () => {
  assert.deepEqual(shares(p(10, 3), p(10, 1), 'codex'), { codex: 0.75, claude: 0.25 });
  const sh = shares(p(10, 1), p(10, 5.04), 'claude');
  assert.equal(Math.round(sh.codex * 3), 0, 'exact shares: 3 spawns at 0.1656 give Codex none');
  assert.ok(Math.abs(sh.codex + sh.claude - 1) < 1e-12);
  assert.deepEqual(shares(p(10, 3), p(95, 0, true), 'codex'), { codex: 1, claude: 0 });
  assert.deepEqual(shares(p(null, null), p(10, 1), 'claude'), { codex: 0, claude: 1 });
});
test('hook adds context without granting permission or rewriting input', () => {
  const result = hookOutput({ codex: p(null), claude: p(null), recommend: 'codex', shares: { codex: 1, claude: 0 } });
  assert.equal(result.hookSpecificOutput.hookEventName, 'PreToolUse');
  assert.match(result.hookSpecificOutput.additionalContext, /unknown/);
  assert.equal(result.hookSpecificOutput.permissionDecision, undefined);
});
test('CLI emits exactly one JSON line and never emits transcript contents', async t => {
  const home = await fixture(t);
  await writeFile(join(home, '.codex/sessions/s.jsonl'), JSON.stringify({ type: 'response_item', payload: { text: 'PRIVATE_TRANSCRIPT_SENTINEL rate_limits' } }));
  await writeFile(t3file(home), `[${new Date(now).toISOString()}] X: {"provider":"claudeAgent","event":{"payload":{"text":"PRIVATE_TRANSCRIPT_SENTINEL rate_limit_event"}}}`);
  const output = execFileSync(process.execPath, [new URL('./usage-gate.mjs', import.meta.url).pathname], { env: { ...process.env, HOME: home }, encoding: 'utf8' });
  assert.equal(output.trim().split('\n').length, 1); assert.equal(JSON.parse(output).codex.usedPct, null); assert.doesNotMatch(output, /PRIVATE_TRANSCRIPT_SENTINEL/);
});
test('CLI emits JSON through a symlinked skill directory', async t => {
  const home = await fixture(t);
  const skill = join(home, 'linked-skill');
  await symlink(fileURLToPath(new URL('../', import.meta.url)), skill, 'dir');
  const output = execFileSync(process.execPath, [join(skill, 'scripts/usage-gate.mjs'), '--prefer=claude'], {
    env: { ...process.env, HOME: home },
    encoding: 'utf8',
  });
  assert.equal(output.trim().split('\n').length, 1);
  assert.equal(JSON.parse(output).recommend, 'claude');
});
test('CLI emits JSON when the path is typed in a different letter case', async t => {
  const home = await fixture(t);
  const script = fileURLToPath(new URL('./usage-gate.mjs', import.meta.url));
  const swapped = script.replace(/[a-z]+/i, m => m === m.toLowerCase() ? m.toUpperCase() : m.toLowerCase());
  let caseInsensitive = false;
  try { realpathSync(swapped); caseInsensitive = swapped !== script; } catch {}
  if (!caseInsensitive) return t.skip('case-sensitive filesystem');
  const output = execFileSync(process.execPath, [swapped], { env: { ...process.env, HOME: home }, encoding: 'utf8' });
  assert.equal(output.trim().split('\n').length, 1);
  assert.ok(JSON.parse(output).recommend);
});
test('a reported full Codex window remains limited if another window is invalid', () => {
  const r = record(100); r.payload.rate_limits.secondary = { used_percent: 5, window_minutes: 300, resets_at: 1 };
  const s = codexSnapshot(r, now);
  const v = summarize(s.windows, s.source, now);
  assert.equal(v.usedPct, 100); assert.equal(v.blocked, true);
});
test('a reported full Claude window remains limited if another bucket is invalid', async t => {
  const home = await fixture(t); const invalid = event(0.5, 'seven_day'); invalid.rate_limit_info.resetsAt = 1;
  await writeFile(join(home, '.claude/projects/project/s.jsonl'), [event(1), invalid].map(JSON.stringify).join('\n'));
  assert.equal((await gate({ home, now })).claude.usedPct, 100);
});
test('an expired Claude short window keeps the weekly urgency from live-shaped logs', async t => {
  const home = await fixture(t); const line = t3(0.05, 0.4).replace(`"resetsAt":${reset},"status":"allowed"}`, `"resetsAt":${Math.floor(now / 1000) - 60},"status":"allowed"}`);
  await writeFile(t3file(home), line);
  const { claude } = await gate({ home, now });
  assert.equal(claude.windows.weekly.usedPct, 40); assert.equal(claude.windows.five_hour, undefined); assert.equal(typeof claude.urgency, 'number');
});
test('event-level rejection uses the nested reset when the event has none', () => {
  const ev = { type: 'rate_limit_event', rate_limit_info: { status: 'rejected', rateLimitType: 'five_hour', unifiedWindows: { five_hour: { utilization: 0.5, resetsAt: reset, status: 'allowed' }, seven_day: { utilization: 0.5, resetsAt: reset, status: 'allowed' } } } };
  const s = claudeSnapshot(ev, now, new Date(now).toISOString());
  assert.equal(s.windows.five_hour.usedPct, 100); assert.equal(summarize(s.windows, '', now).blocked, true);
});
test('two Codex windows of the same kind cannot hide a full one', () => {
  const r = record(100, new Date(now).toISOString(), 300); r.payload.rate_limits.secondary = { used_percent: 10, window_minutes: 60, resets_at: reset };
  const s = codexSnapshot(r, now);
  assert.equal(summarize(s.windows, s.source, now).blocked, true);
  const r2 = record(95, new Date(now).toISOString(), 300); r2.payload.rate_limits.secondary = { used_percent: 10, window_minutes: 60, resets_at: 1 };
  const s2 = codexSnapshot(r2, now);
  assert.equal(summarize(s2.windows, s2.source, now).blocked, true);
});
test('a symlinked home is refused', async t => {
  const home = await fixture(t); await writeFile(join(home, '.codex/sessions/s.jsonl'), JSON.stringify(record(33)));
  const link = join(await mkdtemp(join(tmpdir(), 'usage-gate-link-')), 'home');
  t.after(() => rm(join(link, '..'), { recursive: true, force: true }));
  await symlink(home, link);
  assert.equal((await gate({ home: link, now })).codex.usedPct, null);
  assert.equal((await gate({ home, now })).codex.usedPct, 33);
});
test('an expired duplicate window does not erase a live weekly score, in either slot', () => {
  for (const order of [0, 1]) {
    const live = { used_percent: 40, window_minutes: 10080, resets_at: reset };
    const dead = { used_percent: 10, window_minutes: 10080, resets_at: 1 };
    const r = record(); [r.payload.rate_limits.primary, r.payload.rate_limits.secondary] = order ? [dead, live] : [live, dead];
    const s = codexSnapshot(r, now); const v = summarize(s.windows, s.source, now);
    assert.equal(v.usedPct, 40); assert.equal(Math.round(v.urgency), 6);
    assert.equal(recommend(v, p(10, 2)), 'codex');
  }
});
