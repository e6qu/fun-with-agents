// Enforces the rules for the pure packages (design 5.1, 13, 19.1):
//   - imports only from other pure packages;
//   - no `async`, no `await`;
//   - no clock, no randomness, no host globals;
//   - no `any`, no type assertions, no non-null assertions, no `object`,
//     no index signatures used as domain data;
//   - no JSON outside the codec package.
// Run with: node scripts/check-core.ts

import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** Directories whose every file must be pure. */
const PURE_DIRECTORIES = [
  'packages/core/src',
  'packages/codec/src',
  'packages/workspace-core/src',
  'packages/codemode/src',
  'packages/self/src',
  'packages/egress/src/pure',
  'packages/facts/src/pure',
  'packages/tools/src/git/pure',
  'packages/host-node/src/websocket/pure',
  'packages/host-node/src/sandbox/pure',
  'packages/ui-web/src/pure',
  'packages/evals/protected/pure',
];

const PURE_PACKAGES = new Set(['@fwa/core', '@fwa/codec', '@fwa/workspace-core', '@fwa/codemode', '@fwa/self']);

/** Files that sit on the wire boundary and may use JSON and inspect untyped input. */
const BOUNDARY = (file: string): boolean => file.startsWith('packages/codec/src/') || file.endsWith('/codec.ts') || file.endsWith('/codecs.ts');

/** The one file where type assertions are permitted: the generic codec combinators. */
const ASSERTIONS_ALLOWED = new Set(['packages/codec/src/combinators/codec.ts']);

const BANNED_GLOBALS = new Set([
  'Date',
  'performance',
  'process',
  'globalThis',
  'window',
  'self',
  'setTimeout',
  'setInterval',
  'setImmediate',
  'queueMicrotask',
  'fetch',
  'console',
  'crypto',
  'navigator',
  'require',
  'Promise',
  'XMLHttpRequest',
  'WebSocket',
  'localStorage',
  'Buffer',
]);

interface Finding {
  readonly file: string;
  readonly line: number;
  readonly rule: string;
  readonly text: string;
}

function walk(directory: string): string[] {
  const out: string[] = [];
  let entries: string[];
  try {
    entries = readdirSync(directory);
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = join(directory, entry);
    if (statSync(full).isDirectory()) out.push(...walk(full));
    else if (full.endsWith('.ts')) out.push(full);
  }
  return out;
}

function check(file: string): Finding[] {
  const name = relative(root, file);
  const source = ts.createSourceFile(name, readFileSync(file, 'utf8'), ts.ScriptTarget.ES2023, true);
  const findings: Finding[] = [];
  const add = (node: ts.Node, rule: string): void => {
    const { line } = source.getLineAndCharacterOfPosition(node.getStart(source));
    findings.push({ file: name, line: line + 1, rule, text: node.getText(source).split('\n')[0]?.slice(0, 80) ?? '' });
  };
  const boundary = BOUNDARY(name);
  const pureDirectory = PURE_DIRECTORIES.find((directory) => name.startsWith(`${directory}/`)) ?? '';

  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      const specifier = node.moduleSpecifier;
      if (specifier !== undefined && ts.isStringLiteral(specifier)) {
        const target = specifier.text;
        if (target.startsWith('.')) {
          const resolved = relative(root, resolve(dirname(file), target));
          if (!resolved.startsWith(`${pureDirectory}/`)) add(node, 'import leaves the pure directory');
        } else if (!PURE_PACKAGES.has(target)) {
          add(node, `import of "${target}" from a pure package`);
        }
      }
    }
    if (ts.isAwaitExpression(node)) add(node, 'await');
    if (ts.canHaveModifiers(node) && ts.getModifiers(node)?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword)) add(node, 'async function');
    if (node.kind === ts.SyntaxKind.AnyKeyword) add(node, 'any');
    if (node.kind === ts.SyntaxKind.ObjectKeyword && !ASSERTIONS_ALLOWED.has(name)) add(node, 'object type');
    if (ts.isNonNullExpression(node)) add(node, 'non-null assertion');
    if ((ts.isAsExpression(node) || ts.isTypeAssertionExpression(node)) && !ASSERTIONS_ALLOWED.has(name)) {
      const isConst = ts.isAsExpression(node) && ts.isTypeReferenceNode(node.type) && node.type.getText(source) === 'const';
      if (!isConst) add(node, 'type assertion');
    }
    if (ts.isIndexSignatureDeclaration(node) && !boundary) add(node, 'index signature as domain data');
    if (ts.isIdentifier(node)) {
      const parent = node.parent;
      const isPropertyName =
        (ts.isPropertyAccessExpression(parent) && parent.name === node) ||
        (ts.isPropertyAssignment(parent) && parent.name === node) ||
        (ts.isPropertySignature(parent) && parent.name === node) ||
        (ts.isMethodDeclaration(parent) && parent.name === node) ||
        (ts.isBindingElement(parent) && parent.propertyName === node) ||
        ts.isImportSpecifier(parent) ||
        ts.isExportSpecifier(parent) ||
        ts.isTypeReferenceNode(parent) ||
        ts.isQualifiedName(parent);
      if (!isPropertyName) {
        if (BANNED_GLOBALS.has(node.text) && !isDeclared(node)) add(node, `host global "${node.text}"`);
        if (node.text === 'JSON' && !boundary) add(node, 'JSON outside a codec');
      }
    }
    if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'Math' && node.name.text === 'random') {
      add(node, 'Math.random');
    }
    ts.forEachChild(node, visit);
  };

  /** True when the identifier names something declared in this file (a parameter or local called `self`, say). */
  const declared = new Set<string>();
  const collect = (node: ts.Node): void => {
    if ((ts.isVariableDeclaration(node) || ts.isParameter(node) || ts.isFunctionDeclaration(node) || ts.isBindingElement(node)) && node.name !== undefined && ts.isIdentifier(node.name)) {
      declared.add(node.name.text);
    }
    ts.forEachChild(node, collect);
  };
  collect(source);
  const isDeclared = (node: ts.Identifier): boolean => declared.has(node.text);

  visit(source);
  return findings;
}

const findings: Finding[] = [];
let files = 0;
for (const directory of PURE_DIRECTORIES) {
  for (const file of walk(join(root, directory))) {
    files++;
    findings.push(...check(file));
  }
}

for (const finding of findings) {
  console.error(`${finding.file}:${finding.line}: ${finding.rule}: ${finding.text}`);
}
if (findings.length > 0) {
  console.error(`\n${findings.length} violation(s) of the pure-package rules in ${files} files.`);
  process.exit(1);
}
console.log(`pure-package rules: ${files} files, no violations.`);
