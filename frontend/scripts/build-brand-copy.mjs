// Collects every sentence of the app's own copy that says "HaiVE", for white label:
// features/branding/brandText.ts swaps the name in these sentences only, so a
// customer, deal or message that happens to contain the word is never altered.
//
// Runs as part of `npm run build`; `npm run brand:copy` by hand. The server's
// sentences are read from ../backend and ../python-agent when they are there (not in
// the frontend's Docker build) and otherwise kept as they were last committed.

import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const OUTPUT = join(root, 'src/features/branding/brandCopy.json');

const MENTIONS = /\bHai[vV][eE]\b/;
/** HaiVE's own website and admin panel never appear in white label. */
const SKIP_DIRS = new Set(['marketing', 'admin-haive', 'platform-admin', 'node_modules', 'test', '__pycache__', '.venv']);
const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', rsquo: '’', lsquo: '‘', ldquo: '“', rdquo: '”', mdash: '—', ndash: '–', hellip: '…', middot: '·' };

const normal = (text) => text.replace(/\s+/g, ' ');

function* files(dir, pattern) {
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) yield* files(join(dir, entry.name), pattern);
    } else if (pattern.test(entry.name) && !/\.(test|spec|d)\.tsx?$|^test_/.test(entry.name)) yield join(dir, entry.name);
  }
}

/**
 * What a piece of a sentence is, which decides where in a text it may be recognised:
 * 'whole' is a complete string; 'head' / 'tail' / 'middle' are the parts of one built
 * around a value (`Haive called ${name} back`).
 */
function fromTypeScript(dir, add) {
  for (const file of files(dir, /\.tsx?$/)) {
    const source = readFileSync(file, 'utf8');
    if (!MENTIONS.test(source)) continue;
    const visit = (node) => {
      if (ts.isImportDeclaration(node)) return;
      if (ts.isJsxText(node)) add(node.text.replace(/&(\w+);/g, (all, name) => ENTITIES[name] ?? all), 'whole');
      else if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
        // 'Ask Haive ' + name: the parts of a sentence, like a template's.
        const joined = ts.isBinaryExpression(node.parent) && node.parent.operatorToken.kind === ts.SyntaxKind.PlusToken;
        add(node.text, !joined ? 'whole' : node.parent.left === node && !ts.isBinaryExpression(node.parent.parent) ? 'head' : 'middle');
      } else if (ts.isTemplateHead(node)) add(node.text, 'head');
      else if (ts.isTemplateMiddle(node)) add(node.text, 'middle');
      else if (ts.isTemplateTail(node)) add(node.text, 'tail');
      ts.forEachChild(node, visit);
    };
    visit(ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, file.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS));
  }
}

/** Python: every quoted string that says the name, split at its {values}. */
function fromPython(dir, add) {
  for (const file of files(dir, /\.py$/)) {
    for (const [, , text] of readFileSync(file, 'utf8').matchAll(/(["'])((?:\\.|(?!\1)[^\\\n])*)\1/g)) {
      if (!MENTIONS.test(text)) continue;
      const parts = text.replace(/\\n/g, ' ').replace(/\\(.)/g, '$1').split(/\{[^{}]*\}/);
      parts.forEach((part, i) => add(part, parts.length === 1 ? 'whole' : i === 0 ? 'head' : i === parts.length - 1 ? 'tail' : 'middle'));
    }
  }
}

const words = (text) => text.split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w)).length;

function collect(read) {
  const found = { phrase: new Set(), whole: new Set(), head: new Set(), tail: new Set() };
  const skipped = [];
  read((raw, kind) => {
    if (!MENTIONS.test(raw)) return;
    const text = normal(raw);
    // Header names and the like (X-HaiVE-Key) are what they are.
    if (/^\S*-HaiVE-\S*$/i.test(text)) return;
    const trimmed = text.trim();
    // Four words are enough to be nobody's data by accident: recognised anywhere in a text.
    if (words(trimmed) >= 4) return void found.phrase.add(trimmed);
    if (kind === 'whole') return void found.whole.add(trimmed);
    // A shorter piece needs its place (start or end) and a word besides the name.
    if (words(trimmed) >= 2 && kind !== 'middle') return void found[kind].add(kind === 'head' ? text.trimStart() : text.trimEnd());
    skipped.push(text);
  });
  return { copy: Object.fromEntries(Object.entries(found).map(([k, v]) => [k, [...v].sort()])), skipped };
}

export function buildBrandCopy(previous) {
  const app = collect((add) => fromTypeScript(join(root, 'src'), add));
  const backend = resolve(root, '../backend/src');
  const python = resolve(root, '../python-agent/app');
  const server =
    existsSync(backend) && existsSync(python)
      ? collect((add) => {
          fromTypeScript(backend, add);
          fromPython(python, add);
        }).copy
      : (previous?.server ?? collect(() => undefined).copy);
  return { result: { app: app.copy, server }, skipped: app.skipped };
}

const read = () => (existsSync(OUTPUT) ? readFileSync(OUTPUT, 'utf8') : '{}');

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const before = read();
  const { result, skipped } = buildBrandCopy(JSON.parse(before));
  const after = `${JSON.stringify(result, null, 1)}\n`;
  if (after !== before.replace(/\r\n/g, '\n')) writeFileSync(OUTPUT, after);
  const count = (copy) => Object.values(copy).reduce((n, list) => n + list.length, 0);
  console.log(`Brand copy: ${count(result.app)} sentences in the app, ${count(result.server)} from the server.`);
  if (skipped.length) console.warn(`Not recognisable in white label (write them with brandText()): ${[...new Set(skipped)].map((s) => JSON.stringify(s)).join(', ')}`);
}
