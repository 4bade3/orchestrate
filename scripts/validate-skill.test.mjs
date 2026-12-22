import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { validateSkill } from './validate-skill.mjs';

const skill = 'skills/orchestrate/SKILL.md';
const metadata = 'skills/orchestrate/agents/openai.yaml';
const marketplacePath = '.claude-plugin/marketplace.json';
const pluginPath = '.claude-plugin/plugin.json';
const marketplace = {
  name: 'orchestrate',
  owner: { name: '4bade3' },
  plugins: [{ name: 'orchestrate', source: './' }],
};
const manifest = [
  '---',
  'name: orchestrate',
  'description: Coordinate work.',
  '---',
  '# Orchestrate',
  '[Briefs](references/briefs.md)',
  '',
].join('\n');

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'orchestrate-validator-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  function write(path, content) {
    const target = join(root, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content);
  }

  write(skill, manifest);
  write('skills/orchestrate/references/briefs.md', '# Briefs\n');
  write(metadata, 'interface:\n  display_name: Orchestrate\n  short_description: Coordinate work\n  default_prompt: Use the skill\n');
  write(marketplacePath, JSON.stringify(marketplace));
  write(pluginPath, JSON.stringify({ name: 'orchestrate' }));
  write('README.md', 'Run `/plugin install orchestrate@orchestrate`.\n');
  return { root, write };
}

test('accepts a valid skill with local links, a fragment, and a remote link', t => {
  const { root, write } = fixture(t);
  write(skill, manifest + '[Local](references/briefs.md#briefs) [Jump](#orchestrate) [Spec](https://agentskills.io/)\n');
  assert.deepEqual(validateSkill(root), []);
});

test('validates additional skills and their optional metadata and support files', t => {
  const { root, write } = fixture(t);
  const helper = 'skills/helper';
  write(`${helper}/SKILL.md`, manifest.replace('name: orchestrate', 'name: helper')
    .replace('references/briefs.md', 'scripts/watch'));
  write(`${helper}/scripts/watch`, '#!/bin/sh\n');
  assert.deepEqual(validateSkill(root), []);

  const privatePath = ['', 'Users', 'example', 'work'].join('/');
  write(`${helper}/scripts/watch`, privatePath);
  write(`${helper}/agents/openai.yaml`, 'interface:\n  display_name: Helper\n');
  const result = validateSkill(root).join('\n');
  assert.match(result, /skills.helper.scripts.watch contains a possible personal address or local user path/);
  assert.match(result, /skills.helper: agents.openai.yaml requires interface.default_prompt/);
  assert.ok(!result.includes(privatePath));

  rmSync(join(root, helper, 'SKILL.md'));
  assert.match(validateSkill(root).join('\n'), /Cannot read skills.helper.SKILL.md/);
});

test('rejects missing delimiters, unsupported keys, duplicate keys, and absent heading', t => {
  const { root, write } = fixture(t);
  for (const [source, message] of [
    [manifest.slice(4), /delimited frontmatter/],
    [manifest.replace('description:', 'summary:'), /one name and one description/],
    [manifest.replace('description:', 'name: orchestrate\ndescription:'), /one name and one description/],
    [manifest.replace('# Orchestrate', 'Orchestrate'), /level-one heading/],
  ]) {
    write(skill, source);
    assert.match(validateSkill(root).join('\n'), message);
  }
});

test('rejects directory mismatches, invalid names, and descriptions outside the length range', t => {
  const { root, write } = fixture(t);
  for (const name of ['other-skill', 'Orchestrate', 'a'.repeat(65)]) {
    write(skill, manifest.replace('name: orchestrate', `name: ${name}`));
    assert.match(validateSkill(root).join('\n'), /name must match/);
  }
  for (const description of ['""', 'x'.repeat(1025)]) {
    write(skill, manifest.replace('Coordinate work.', description));
    assert.match(validateSkill(root).join('\n'), /description must contain/);
  }
});

test('rejects personal addresses and user-specific paths without echoing them', t => {
  const { root, write } = fixture(t);
  const examples = [
    ['person', 'example.test'].join('@'),
    ['', 'Users', 'example', 'work'].join('/'),
    '/home/example/work',
    '~example/work',
    'C:\\Users\\example\\work',
  ];
  for (const example of examples) {
    write(skill, manifest + example);
    const result = validateSkill(root).join('\n');
    assert.match(result, /possible personal address or local user path/);
    assert.ok(!result.includes(example));
  }
});

test('rejects missing local links, unresolved inline paths, and escaping paths', t => {
  const { root, write } = fixture(t);
  write('skills/outside.md', '# Outside\n');
  for (const reference of [
    '[Missing](references/missing.md)',
    '`scripts/missing.mjs`',
    '[Outside](../outside.md)',
    '[Malformed](references/%ZZ.md)',
  ]) {
    write(skill, manifest + reference);
    assert.match(validateSkill(root).join('\n'), /invalid local file reference/);
  }
});

test('checks the nesting and content of interface fields', t => {
  const { root, write } = fixture(t);
  write(metadata, 'display_name: Orchestrate\ninterface:\n  short_description: ""\n  default_prompt: ~\n');
  const result = validateSkill(root).join('\n');
  for (const field of ['display_name', 'short_description', 'default_prompt']) {
    assert.ok(result.includes(`requires interface.${field}`));
  }
});

test('rejects empty manifests and malformed marketplace fields', t => {
  const { root, write } = fixture(t);
  write(marketplacePath, '{}');
  write(pluginPath, '{}');
  assert.deepEqual(validateSkill(root), [
    `${marketplacePath} requires a nonempty name`,
    `${marketplacePath} requires a nonempty owner.name`,
    `${marketplacePath} requires a nonempty plugins array`,
    `${pluginPath} requires a kebab-case name`,
  ]);

  write(pluginPath, JSON.stringify({ name: 'orchestrate' }));
  for (const [fields, message] of [
    [{ name: ' ' }, /nonempty name/],
    [{ owner: '4bade3' }, /nonempty owner\.name/],
    [{ owner: { name: 42 } }, /nonempty owner\.name/],
    [{ plugins: {} }, /nonempty plugins array/],
    [{ plugins: [] }, /nonempty plugins array/],
    [{ plugins: [null] }, /plugins\[0\]\.name/],
    [{ plugins: [{ name: 'orchestrate' }] }, /plugins\[0\]\.source/],
    [{ plugins: [...marketplace.plugins, { name: 'other', source: ' ' }] }, /plugins\[1\]\.source/],
    [{ plugins: [{ name: 'orchestrate', source: {} }] }, /plugins\[0\]\.source/],
  ]) {
    write(marketplacePath, JSON.stringify({ ...marketplace, ...fields }));
    assert.match(validateSkill(root).join('\n'), message);
  }
});

test('requires the documented Claude Code install command to match the marketplace', t => {
  const { root, write } = fixture(t);
  for (const fields of [
    { name: 'other' },
    { plugins: [{ name: 'other', source: './' }] },
  ]) {
    write(marketplacePath, JSON.stringify({ ...marketplace, ...fields }));
    assert.match(validateSkill(root).join('\n'), /README.md must document a \/plugin install command matching/);
  }

  write(marketplacePath, JSON.stringify(marketplace));
  write('README.md', '# Install\n');
  assert.match(validateSkill(root).join('\n'), /README.md must document a \/plugin install command matching/);
});

test('checks the README verification commands against the plugin and marketplace names', t => {
  const { root, write } = fixture(t);
  const install = 'Run `/plugin install orchestrate@orchestrate`.\n';
  for (const command of [
    '/plugin marketplace list',
    '/plugin marketplace update orchestrate',
    '/plugin enable orchestrate',
    '/plugin enable orchestrate@orchestrate',
  ]) {
    write('README.md', install + `Verify with \`${command}\`.\n`);
    assert.deepEqual(validateSkill(root), [], command);
  }

  for (const command of [
    '/plugin enable unknown-plugin',
    '/plugin disable unknown-plugin@orchestrate',
    '/plugin update orchestrate@unknown-market',
    '/plugin marketplace update unknown-market',
  ]) {
    for (const example of [`Verify with \`${command}\`.\n`, `\`\`\`\n${command}\n\`\`\`\n`]) {
      write('README.md', install + example);
      assert.match(validateSkill(root).join('\n'), /README.md .*references an unknown (plugin|marketplace)/, command);
    }
  }
});

test('requires local marketplace sources to contain a plugin directory inside the repository', t => {
  const { root, write } = fixture(t);
  write('empty/note.md', 'No plugin here.\n');
  const outside = fixture(t).root;
  symlinkSync(outside, join(root, 'linked'), 'dir');
  for (const source of ['./missing', './empty', './README.md', '../', './linked']) {
    write(marketplacePath, JSON.stringify({
      ...marketplace,
      plugins: [{ name: 'orchestrate', source }],
    }));
    assert.match(validateSkill(root).join('\n'), /plugins\[0\]\.source must point to a plugin directory inside the repository/);
  }
});

test('requires the local plugin manifest name to match its marketplace entry', t => {
  const { root, write } = fixture(t);
  write(pluginPath, JSON.stringify({ name: 'orchestrate-tool' }));
  assert.match(validateSkill(root).join('\n'), /plugin\.json name must match plugins\[0\]\.name/);
});

test('checks the manifest in each local source directory', t => {
  const { root, write } = fixture(t);
  write(marketplacePath, JSON.stringify({
    ...marketplace,
    plugins: [...marketplace.plugins, { name: 'second', source: './second' }],
  }));
  write('second/skills/example/SKILL.md', '# Example\n');
  assert.deepEqual(validateSkill(root), []);

  write(`second/${pluginPath}`, JSON.stringify({ name: 'orchestrate' }));
  assert.match(validateSkill(root).join('\n'), /plugin\.json name must match plugins\[1\]\.name/);

  write(`second/${pluginPath}`, JSON.stringify({ name: 'second' }));
  assert.deepEqual(validateSkill(root), []);
});

test('validates the plugin name and optional semantic version', t => {
  const { root, write } = fixture(t);
  for (const name of ['Orchestrate', 'orchestrate_', 'orchestrate--tool', '-orchestrate', ['orchestrate']]) {
    write(pluginPath, JSON.stringify({ name }));
    assert.match(validateSkill(root).join('\n'), /requires a kebab-case name/);
  }
  for (const version of [null, 1, '1.2', '01.2.3', '1.2.3-01', 'v1.2.3', '1.2.3+', '1.2.3\n']) {
    write(pluginPath, JSON.stringify({ name: 'orchestrate', version }));
    assert.match(validateSkill(root).join('\n'), /version must be a semantic version/);
  }
  for (const version of [undefined, '0.1.0', '1.2.3-rc.1+build.001']) {
    write(pluginPath, JSON.stringify({ name: 'orchestrate', version }));
    assert.deepEqual(validateSkill(root), []);
  }
});

test('reports malformed or missing JSON manifests and returns a nonzero CLI status', t => {
  const { root, write } = fixture(t);
  write('.claude-plugin/marketplace.json', '{');
  write('.claude-plugin/plugin.json', '[]');
  assert.deepEqual(validateSkill(root), [
    '.claude-plugin/marketplace.json must contain valid JSON',
    '.claude-plugin/plugin.json must contain a JSON object',
  ]);

  rmSync(join(root, '.claude-plugin/plugin.json'));
  mkdirSync(join(root, 'scripts'));
  const original = fileURLToPath(new URL('./validate-skill.mjs', import.meta.url));
  const cli = join(root, 'scripts/validate-skill.mjs');
  cpSync(original, cli);
  const result = spawnSync(process.execPath, [cli], { encoding: 'utf8' });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Cannot read .claude-plugin\/plugin.json/);

  for (const file of ['marketplace.json', 'plugin.json']) {
    write(`.claude-plugin/${file}`, readFileSync(new URL(`../.claude-plugin/${file}`, import.meta.url)));
  }
  const repaired = spawnSync(process.execPath, [cli], { encoding: 'utf8' });
  assert.equal(repaired.status, 0);
  assert.match(repaired.stdout, /passed validation/);
});
