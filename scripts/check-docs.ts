/**
 * Offline consistency check between the current docs and the code (`npm run docs:check`).
 *
 * 1. npm scripts: every `npm run <name>` in the docs exists in package.json, and every
 *    package.json script is mentioned in at least one doc.
 * 2. Config keys: every key in the "Claves del YAML" tables of docs/CONFIGURATION.md exists
 *    in src/config/schema.ts with the same default, every schema leaf is documented, and
 *    every config/*.yaml is mentioned in CONFIGURATION.md.
 * 3. Paths and links: every backticked repo path and every relative Markdown link (and its
 *    #anchor, for Markdown targets) resolves, and bare file names exist in the repository.
 * 4. Markdown hygiene: no merge-conflict markers, table rows match their header.
 *
 * docs/history/** and research reports are historical by design and are not scanned.
 * Exits with code 1 and one line per problem.
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { parseBotConfig, resolveConfigLayers } from '../src/config/loadConfig';
import { BotConfigSchema } from '../src/config/schema';

const ROOT = resolve(__dirname, '..');
const problems: string[] = [];
const fail = (file: string, message: string): void => {
  problems.push(`${file}: ${message}`);
};

// ─── scanned docs ───────────────────────────────────────────────────────────
function mdFiles(dir: string): string[] {
  const abs = join(ROOT, dir);
  if (!existsSync(abs)) return [];
  return readdirSync(abs)
    .filter((name) => name.endsWith('.md'))
    .map((name) => join(dir, name));
}
const DOCS = [
  'README.md',
  'AGENTS.md',
  'CONTRIBUTING.md',
  'CHANGELOG.md',
  '.env.example',
  'research/README.md',
  ...mdFiles('docs'),
  ...mdFiles('docs/strategies'),
  ...mdFiles('docs/research'),
  // ADRs are dated decisions (they may name what they removed); only the index is scanned.
  'docs/decisions/README.md',
];
const read = (file: string): string => readFileSync(join(ROOT, file), 'utf8');
const text = new Map(DOCS.map((file) => [file, read(file)]));

// ─── 1. npm scripts ─────────────────────────────────────────────────────────
const pkg = JSON.parse(read('package.json')) as { scripts: Record<string, string> };
const scripts = new Set(Object.keys(pkg.scripts));
const mentioned = new Set<string>();
for (const [file, body] of text) {
  for (const match of body.matchAll(/npm run ([a-z][\w:-]*)/g)) {
    const name = match[1];
    // `npm run research:<name>` style placeholders end in ':' after the regex.
    if (name.endsWith(':')) continue;
    mentioned.add(name);
    if (!scripts.has(name) && !file.startsWith('CHANGELOG'))
      fail(file, `npm script "${name}" does not exist in package.json`);
  }
  for (const match of body.matchAll(/`npm (test|start|ci)\b/g)) mentioned.add(match[1]);
  for (const name of scripts) if (body.includes(`\`${name}\``)) mentioned.add(name);
}
for (const name of scripts)
  if (!mentioned.has(name)) fail('package.json', `script "${name}" is not documented anywhere`);

// ─── 2. config keys ─────────────────────────────────────────────────────────
interface ZodLike {
  _zod: { def: { type: string; innerType?: ZodLike; shape?: Record<string, ZodLike> } };
}
function leaves(schema: ZodLike, prefix: string, out: string[]): string[] {
  const def = schema._zod.def;
  if ((def.type === 'default' || def.type === 'prefault') && def.innerType)
    return leaves(def.innerType, prefix, out);
  if (def.type === 'object' && def.shape) {
    for (const [key, child] of Object.entries(def.shape))
      leaves(child, prefix ? `${prefix}.${key}` : key, out);
    return out;
  }
  out.push(prefix);
  return out;
}
const schemaKeys = leaves(BotConfigSchema as unknown as ZodLike, '', []);
const defaults = BotConfigSchema.parse({}) as unknown as Record<string, unknown>;
const mainnet = parseBotConfig(resolveConfigLayers(join(ROOT, 'config/mainnet.yaml')).raw);
const valueAt = (root: unknown, key: string): unknown =>
  key.split('.').reduce<unknown>((node, part) => (node as Record<string, unknown>)[part], root);
const defaultOf = (key: string): unknown => valueAt(defaults, key);
const show = (value: unknown): string => (Array.isArray(value) ? 'U12' : String(value));

const CONFIG_DOC = 'docs/CONFIGURATION.md';
const configDoc = text.get(CONFIG_DOC) ?? '';
const keysSection = configDoc.split(/^## Claves del YAML$/m)[1]?.split(/^## (?!#)/m)[0] ?? '';
if (!keysSection) fail(CONFIG_DOC, 'section "## Claves del YAML" not found');
const documented = new Set<string>();
let section = '';
let hasMainnetColumn = false;
for (const line of keysSection.split('\n')) {
  const heading = /^### `([\w.]+)`/.exec(line);
  if (heading) section = heading[1];
  if (line.startsWith('| Clave ')) hasMainnetColumn = /\| mainnet \|$/.test(line);
  // Cells are split on unescaped pipes (`a \| b` stays in one cell).
  const cells = line.split(/(?<!\\)\|/).map((cell) => cell.trim());
  const name = /^`([\w.]+)`$/.exec(cells[1] ?? '')?.[1];
  if (!line.startsWith('|') || !name) continue;
  const key = name.startsWith(`${section}.`) ? name : `${section}.${name}`;
  documented.add(key);
  if (!schemaKeys.includes(key)) {
    fail(CONFIG_DOC, `documents "${key}", which is not in src/config/schema.ts`);
    continue;
  }
  const cell = cells[3].replace(/`/g, '').trim();
  const value = defaultOf(key);
  const expected = show(value);
  if (cell !== expected)
    fail(
      CONFIG_DOC,
      `default of "${key}" is "${cell}" in the docs but "${expected}" in the schema`,
    );
  // "mainnet" column: effective value of config/mainnet.yaml, filled only when it differs.
  if (!hasMainnetColumn) continue;
  const mainnetCell = (cells[5] ?? '').replace(/`/g, '').trim();
  const effective = show(valueAt(mainnet, key));
  if (mainnetCell === '' ? effective !== expected : mainnetCell !== effective)
    if (mainnetCell !== 'prohibido' && mainnetCell !== 'U12')
      fail(
        CONFIG_DOC,
        `mainnet column of "${key}" is "${mainnetCell}" but config/mainnet.yaml gives "${effective}"`,
      );
}
for (const key of schemaKeys)
  if (!documented.has(key)) fail(CONFIG_DOC, `schema key "${key}" is not documented`);
for (const name of readdirSync(join(ROOT, 'config')).filter((n) => n.endsWith('.yaml')))
  if (!configDoc.includes(`config/${name}`) && !name.endsWith('.local.yaml'))
    fail(CONFIG_DOC, `config/${name} is not mentioned`);

// ─── 3. paths and links ─────────────────────────────────────────────────────
const ROOT_ENTRIES = new Set(readdirSync(ROOT));
// Runtime or user-provided locations that are not part of the repository.
const RUNTIME_PREFIXES = [
  'data/',
  'logs/',
  'dist/',
  'coverage/',
  'reports/',
  'node_modules/',
  'research/data/cache',
];
// Files that were removed on purpose and may only be named as removed.
const REMOVED_PATHS = new Set([
  'config/testnet-live.yaml',
  'config/bot.testnet-live.yaml',
  'regime_config.live.yaml',
]);
const PLACEHOLDER = /[<>*{}$~]|YYYY|\.\.\.|…/;

function slug(heading: string): string {
  return heading
    .trim()
    .toLowerCase()
    .replace(/<[^>]+>/g, '')
    .replace(/[^\p{L}\p{N}\s_-]/gu, '')
    .replace(/\s/g, '-');
}
const anchorCache = new Map<string, Set<string>>();
function anchors(file: string): Set<string> {
  let set = anchorCache.get(file);
  if (!set) {
    set = new Set();
    const counts = new Map<string, number>();
    let fenced = false;
    for (const line of readFileSync(file, 'utf8').split('\n')) {
      if (line.startsWith('```')) fenced = !fenced;
      const match = !fenced && /^#{1,6} (.+)$/.exec(line);
      if (!match) continue;
      const base = slug(match[1]);
      const n = counts.get(base) ?? 0;
      counts.set(base, n + 1);
      set.add(n === 0 ? base : `${base}-${n}`);
    }
    anchorCache.set(file, set);
  }
  return set;
}

for (const [file, body] of text) {
  const dir = dirname(join(ROOT, file));
  // Relative Markdown links.
  for (const match of body.matchAll(/\]\(([^)\s]+)\)/g)) {
    const target = match[1];
    if (/^(https?:|mailto:)/.test(target)) continue;
    const [path, anchor] = target.split('#');
    const abs = path ? resolve(dir, decodeURIComponent(path)) : join(ROOT, file);
    if (!existsSync(abs)) {
      fail(file, `broken link ${target}`);
      continue;
    }
    if (anchor && abs.endsWith('.md') && !anchors(abs).has(anchor))
      fail(file, `broken anchor ${target}`);
  }
  // Backticked paths (`src/...`, `config/base.yaml`, `docs/...`). Past CHANGELOG entries
  // may name files that no longer exist; its links above must still resolve.
  if (file === 'CHANGELOG.md') continue;
  for (const match of body.matchAll(/`([^`\s]+)`/g)) {
    const token = match[1].replace(/[:,.]+$/, '').replace(/:\d+$/, '');
    if (!token.includes('/') || PLACEHOLDER.test(token) || /^[a-z]+:\/\//.test(token)) continue;
    if (token.startsWith('/') || token.startsWith('-')) continue;
    if (RUNTIME_PREFIXES.some((prefix) => token.startsWith(prefix))) continue;
    if (REMOVED_PATHS.has(token)) continue;
    const first = token.split('/')[0];
    const fromRoot = ROOT_ENTRIES.has(first);
    const fromDir = existsSync(resolve(dir, token));
    if (!fromRoot && !fromDir) continue; // not a repo path (e.g. `GET /fapi/v1/time`)
    if (!(fromRoot && existsSync(join(ROOT, token))) && !fromDir)
      fail(file, `path \`${token}\` does not exist`);
  }
}

// Bare file names (`TrendLiveExecutor.ts`, `server-monitor.yaml`) must exist somewhere.
function walk(dir: string, out: Set<string>): Set<string> {
  for (const entry of readdirSync(join(ROOT, dir), { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'cache') continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) walk(path, out);
    else out.add(entry.name);
  }
  return out;
}
const repoFiles = ['src', 'research', 'scripts', 'config', '.github'].reduce(
  (out, dir) => walk(dir, out),
  new Set(ROOT_ENTRIES),
);
for (const [file, body] of text) {
  if (file === 'CHANGELOG.md') continue;
  for (const match of body.matchAll(/`([\w.-]+\.(?:ts|js|mjs|sh|yaml))`/g))
    if (
      !repoFiles.has(match[1]) &&
      !match[1].startsWith('Foo.') && // CONTRIBUTING examples
      !REMOVED_PATHS.has(match[1]) &&
      !REMOVED_PATHS.has(`config/${match[1]}`)
    )
      fail(file, `file \`${match[1]}\` does not exist in the repository`);
}

// ─── 4. Markdown hygiene ────────────────────────────────────────────────────
// Leftover merge-conflict markers and table rows whose cell count differs from the header.
for (const [file, body] of text) {
  let fenced = false;
  let header: number | undefined;
  body.split('\n').forEach((line, index) => {
    if (line.trimStart().startsWith('```')) fenced = !fenced;
    if (fenced) return;
    if (/^(<{7}|={7}|>{7})( |$)/.test(line)) fail(file, `line ${index + 1}: merge-conflict marker`);
    if (!line.startsWith('|')) {
      header = undefined;
      return;
    }
    const cells = line.trimEnd().split(/(?<!\\)\|/).length - 2;
    if (header === undefined) header = cells;
    else if (cells !== header)
      fail(file, `line ${index + 1}: table row has ${cells} cells, header has ${header}`);
  });
}

// ─── report ─────────────────────────────────────────────────────────────────
if (problems.length > 0) {
  for (const problem of problems) console.error(problem);
  console.error(`docs:check: ${problems.length} problem(s)`);
  process.exit(1);
}
const scanned = DOCS.filter((file) => statSync(join(ROOT, file)).isFile()).length;
console.log(
  `docs:check: ok (${scanned} docs, ${scripts.size} npm scripts, ${schemaKeys.length} config keys)`,
);
