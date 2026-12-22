import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const skillName = /^[a-z0-9-]{1,64}$/;
const pluginName = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const versionNumber = '(?:0|[1-9][0-9]*)';
const prereleaseId = `(?:${versionNumber}|[0-9]*[a-zA-Z-][0-9a-zA-Z-]*)`;
const buildId = '[0-9a-zA-Z-]+';
const semver = new RegExp(
  `^${versionNumber}\\.${versionNumber}\\.${versionNumber}` +
  `(?:-${prereleaseId}(?:\\.${prereleaseId})*)?` +
  `(?:\\+${buildId}(?:\\.${buildId})*)?$`,
);
const personalInfo = [
  /\b[\w.+-]+@[\w.-]+\.[a-z]{2,}\b/i,
  /(?:\x2fUsers|\x2fhome)\/[^\s/<>"'\x60]+\b/,
  /\b[A-Za-z]:\\Users\\[^\s\\<>]+/i,
  /(?:^|[\s"'(\x60])~[a-z_][a-z0-9_-]*\//im,
];

function scalar(value) {
  return value.replace(/^(["'])(.*)\1$/, '$2').trim();
}

function validateFrontmatter(source, directory, errors) {
  const match = /^---\n([\s\S]*?)\n---(?:\n|$)/.exec(source);
  if (!match) {
    errors.push('SKILL.md must start with delimited frontmatter');
    return source;
  }

  const fields = new Map();
  for (const line of match[1].split('\n')) {
    const field = /^(name|description):[ \t]+(.+)$/.exec(line);
    if (!field || fields.has(field[1])) {
      errors.push('SKILL.md frontmatter must contain one name and one description as single-line values');
      break;
    }
    fields.set(field[1], scalar(field[2]));
  }

  const name = fields.get('name') ?? '';
  if (!skillName.test(name) || name !== basename(directory)) {
    errors.push('SKILL.md name must match the skill directory and use 1–64 lowercase letters, digits, or hyphens');
  }
  const description = fields.get('description') ?? '';
  if (!description || [...description].length > 1024 || /^[|>]/.test(description)) {
    errors.push('SKILL.md description must contain 1–1024 characters of text');
  }

  const body = source.slice(match[0].length);
  if (!/^#\s+\S/m.test(body)) {
    errors.push('SKILL.md body must include a level-one heading');
  }
  return body;
}

function validateReferences(body, directory, errors) {
  const markdownLinks = /\]\(<?([^\s>)]+)>?(?:\s+"[^"]*")?\)/g;
  const codePaths = /`((?:\.\/)?(?:references|scripts|agents)\/[\w./-]+)`/g;
  const targets = new Set([...body.matchAll(markdownLinks), ...body.matchAll(codePaths)].map(match => match[1]));

  for (const target of targets) {
    if (/^(?:https?:|mailto:|#)/i.test(target)) continue;
    try {
      const path = decodeURIComponent(target.split(/[?#]/, 1)[0]);
      const resolved = realpathSync(resolve(directory, path));
      const location = relative(realpathSync(directory), resolved);
      if (isAbsolute(path) || location === '..' || location.startsWith('../') || location.startsWith('..\\') || isAbsolute(location) || !statSync(resolved).isFile()) {
        throw new Error('Expected a file inside the skill directory');
      }
    } catch {
      errors.push('SKILL.md contains a missing or invalid local file reference');
    }
  }
}

function validateInterface(source, errors) {
  const interfaceBody = /^interface:\s*$\n((?:^[ \t]+[^\n]+\n?)*)/m.exec(source)?.[1] ?? '';
  const fields = new Map([...interfaceBody.matchAll(/^  ([a-z_]+):[ \t]+([^\n]+)$/gm)]
    .map(([, key, value]) => [key, scalar(value)]));
  for (const key of ['display_name', 'short_description', 'default_prompt']) {
    if (!fields.get(key) || /^(?:null|~|[|>])$/i.test(fields.get(key))) {
      errors.push(`agents/openai.yaml requires interface.${key}`);
    }
  }
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasText(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function resolveInside(directory, path) {
  if (isAbsolute(path)) throw new Error('Expected a relative path');
  const target = realpathSync(resolve(directory, path));
  const location = relative(directory, target);
  if (isAbsolute(location) || location === '..' || location.startsWith(`..${sep}`)) {
    throw new Error('Expected a relative path inside the directory');
  }
  return target;
}

function localPluginManifest(root, source) {
  const directory = resolveInside(root, source);
  if (!statSync(directory).isDirectory()) throw new Error('Expected a plugin directory');

  const manifest = '.claude-plugin/plugin.json';
  if (existsSync(resolve(directory, manifest))) {
    if (!statSync(resolveInside(directory, manifest)).isFile()) throw new Error('Expected a plugin manifest file');
    return relative(root, resolve(directory, manifest));
  }
  if (!statSync(resolveInside(directory, 'skills')).isDirectory()) throw new Error('Expected a skills directory');
  return null;
}

function validateMarketplace(manifest, errors) {
  const path = '.claude-plugin/marketplace.json';
  if (!hasText(manifest.name)) {
    errors.push(`${path} requires a nonempty name`);
  }
  if (!isObject(manifest.owner) || !hasText(manifest.owner.name)) {
    errors.push(`${path} requires a nonempty owner.name`);
  }
  if (!Array.isArray(manifest.plugins) || manifest.plugins.length === 0) {
    errors.push(`${path} requires a nonempty plugins array`);
    return;
  }
  for (const [index, plugin] of manifest.plugins.entries()) {
    if (!isObject(plugin) || !hasText(plugin.name)) {
      errors.push(`${path} requires a nonempty plugins[${index}].name`);
    }
    const source = plugin?.source;
    if (!hasText(source) && !(isObject(source) && hasText(source.source))) {
      errors.push(`${path} requires a path or source object in plugins[${index}].source`);
    }
  }
}

function validatePlugin(manifest, errors) {
  const path = '.claude-plugin/plugin.json';
  if (typeof manifest.name !== 'string' || !pluginName.test(manifest.name)) {
    errors.push(`${path} requires a kebab-case name`);
  }
  if (Object.hasOwn(manifest, 'version') && (typeof manifest.version !== 'string' || !semver.test(manifest.version))) {
    errors.push(`${path} version must be a semantic version`);
  }
}

function validateReadme(source, marketplace, errors) {
  const names = new Set(marketplace.plugins.map(plugin => plugin.name));
  const ids = new Set([...names].map(name => `${name}@${marketplace.name}`));
  const documentedIds = [...source.matchAll(/`\/plugin install[ \t]+([^`\s]+)`/g)]
    .map(([, id]) => id);
  if (documentedIds.length === 0 || documentedIds.some(id => !ids.has(id))) {
    errors.push('README.md must document a /plugin install command matching .claude-plugin/marketplace.json');
  }

  // Read slash commands in inline code and on their own lines, including code blocks.
  for (const [, command] of source.matchAll(/(?:`|^[ \t]*)\/plugin[ \t]+([^`\n]+)/gm)) {
    const [action, argument, target] = command.trim().split(/\s+/);
    if (action === 'marketplace' || action === 'market') {
      if (/^(list|update|remove|rm)$/.test(argument) && target && !target.startsWith('-') && target !== marketplace.name) {
        errors.push('README.md /plugin marketplace command references an unknown marketplace');
      }
    } else if (/^(install|i|enable|disable|uninstall|remove|rm|update|list|details|configure)$/.test(action)) {
      if (argument && !argument.startsWith('-') && !names.has(argument) && !ids.has(argument)) {
        errors.push('README.md /plugin command references an unknown plugin or marketplace');
      }
    }
  }
}

export function validateSkill(root) {
  const errors = [];

  function read(path, check, label = path) {
    let source;
    try {
      source = readFileSync(resolve(root, path), 'utf8').replace(/\r\n/g, '\n');
    } catch {
      errors.push(`Cannot read ${label}`);
      return;
    }
    if (personalInfo.some(pattern => pattern.test(source))) {
      errors.push(`${label} contains a possible personal address or local user path`);
    }
    check(source);
  }

  function validateDirectory(path) {
    const directory = resolve(root, path);
    const skillPath = join(path, 'SKILL.md');
    read(skillPath, source => {
      const skillErrors = [];
      validateReferences(validateFrontmatter(source, directory, skillErrors), directory, skillErrors);
      errors.push(...skillErrors.map(error => `${path}: ${error}`));
    });

    const interfacePath = join(path, 'agents/openai.yaml');
    if (basename(path) === 'orchestrate' || existsSync(resolve(root, interfacePath))) {
      read(interfacePath, source => {
        const interfaceErrors = [];
        validateInterface(source, interfaceErrors);
        errors.push(...interfaceErrors.map(error => `${path}: ${error}`));
      });
    }

    function scanSupportFiles(folder) {
      for (const entry of readdirSync(resolve(root, folder), { withFileTypes: true })) {
        const child = join(folder, entry.name);
        if (entry.isDirectory()) scanSupportFiles(child);
        else if (entry.isSymbolicLink()) errors.push(`${path} must contain only self-contained files`);
        else if (entry.isFile() && child !== skillPath && child !== interfacePath) read(child, () => {});
      }
    }

    scanSupportFiles(path);
  }

  const skills = resolve(root, 'skills');
  if (!existsSync(skills) || !statSync(skills).isDirectory()) {
    errors.push('Cannot read skills directory');
  } else {
    const entries = readdirSync(skills, { withFileTypes: true });
    if (!entries.some(entry => entry.name === 'orchestrate' && entry.isDirectory())) {
      errors.push('Cannot read skills/orchestrate');
    }
    for (const entry of entries) {
      if (entry.isDirectory()) validateDirectory(join('skills', entry.name));
      else if (entry.isSymbolicLink()) errors.push('Skills must be self-contained directories');
    }
  }

  function readManifest(path, check, label = path) {
    read(path, source => {
      let manifest;
      try {
        manifest = JSON.parse(source);
      } catch {
        errors.push(`${label} must contain valid JSON`);
        return;
      }
      if (!isObject(manifest)) {
        errors.push(`${label} must contain a JSON object`);
        return;
      }
      check(manifest);
    }, label);
  }

  let plugins = [];
  const pluginPath = '.claude-plugin/plugin.json';
  let bundledName;
  readManifest('.claude-plugin/marketplace.json', manifest => {
    const previousErrors = errors.length;
    validateMarketplace(manifest, errors);
    if (errors.length !== previousErrors) return;
    plugins = manifest.plugins;

    read('README.md', source => validateReadme(source, manifest, errors));
  });
  readManifest(pluginPath, manifest => {
    validatePlugin(manifest, errors);
    bundledName = manifest.name;
  });

  for (const [index, plugin] of plugins.entries()) {
    if (typeof plugin.source !== 'string') continue;
    const entry = `plugins[${index}]`;
    let path;
    try {
      path = localPluginManifest(realpathSync(root), plugin.source);
    } catch {
      errors.push(`.claude-plugin/marketplace.json ${entry}.source must point to a plugin directory inside the repository`);
      continue;
    }
    if (!path) continue;
    const checkName = name => {
      if (name !== plugin.name) {
        errors.push(`plugin.json name must match ${entry}.name in .claude-plugin/marketplace.json`);
      }
    };
    if (resolve(root, path) === resolve(root, pluginPath)) checkName(bundledName);
    else readManifest(path, manifest => checkName(manifest.name), `plugin.json for ${entry}`);
  }

  return errors;
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const errors = validateSkill(root);
  for (const error of errors) console.error(error);
  if (errors.length) {
    process.exitCode = 1;
  } else {
    console.log('Skills and plugin manifests passed validation.');
  }
}
