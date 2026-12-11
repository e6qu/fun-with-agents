// Enforces the rules for the pure packages (design 5.1, 13, 19.1):
//   - imports only from other pure packages;
//   - no `async`, no `await`;
//   - no clock, no randomness, no host globals;
//   - no `any`, no type assertions, no non-null assertions, no `object`,
//     no index signatures used as domain data;
//   - no JSON outside the boundary files: the codec package, and files named
//     `codec.ts` or `codecs.ts` in a pure directory (they may also use index
//     signatures, to inspect untyped input).
// Run with: node scripts/check-core.ts

import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** Directories whose every file must be pure. */
const PURE_DIRECTORIES = [
  'packages/agent/core/src',
  'packages/agent/codec/src',
  'packages/sandbox/workspace-core/src',
  'packages/agent/codemode/src',
  'packages/agent/self/src',
  'packages/egress/egress/src/pure',
  'packages/agent/facts/src/pure',
  'packages/agent/git/src',
  'packages/agent/npm/src',
  'packages/hosts/host-node/src/websocket/pure',
  'packages/hosts/host-node/src/sandbox/pure',
  'packages/ui/ui-web/src/pure',
  'packages/ui/design/src/pure',
  'packages/ui/site/src/pure',
  'packages/evals/evals/protected/pure',
  'packages/evals/evals/src/reach/pure',
  'packages/sandbox/python/src/install/pure',
];

const PURE_PACKAGES = new Set(['@fwa/core', '@fwa/codec', '@fwa/workspace-core', '@fwa/codemode', '@fwa/self', '@fwa/git', '@fwa/npm']);

/** Files that sit on the wire boundary and may use JSON and inspect untyped input. */
const BOUNDARY = (file: string): boolean => file.startsWith('packages/agent/codec/src/') || file.endsWith('/codec.ts') || file.endsWith('/codecs.ts');

/** The one file where type assertions are permitted: the generic codec combinators. */
const ASSERTIONS_ALLOWED = new Set(['packages/agent/codec/src/combinators/codec.ts']);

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
  // `global` is Node's name for `globalThis` (declared by @types/node, which the tsconfig loads).
  'global',
  'clearTimeout',
  'clearInterval',
  // Code built from text at run time, and a second engine.
  'eval',
  'Function',
  'WebAssembly',
  // The host's locale and time zone, and the garbage collector's timing.
  'Intl',
  'WeakRef',
  'FinalizationRegistry',
]);

/** Methods whose answer depends on the host's locale. */
const LOCALE_METHODS = new Set(['localeCompare', 'toLocaleString', 'toLocaleDateString', 'toLocaleTimeString', 'toLocaleUpperCase', 'toLocaleLowerCase']);

interface Finding {
  readonly file: string;
  readonly line: number;
  readonly rule: string;
  readonly text: string;
}

function walk(directory: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(directory)) {
    const full = join(directory, entry);
    if (statSync(full).isDirectory()) out.push(...walk(full));
    else if (full.endsWith('.ts')) out.push(full);
  }
  return out;
}

function check(file: string, source: ts.SourceFile, checker: ts.TypeChecker): Finding[] {
  const name = relative(root, file);
  const findings: Finding[] = [];
  const add = (node: ts.Node, rule: string): void => {
    const { line } = source.getLineAndCharacterOfPosition(node.getStart(source));
    findings.push({ file: name, line: line + 1, rule, text: node.getText(source).split('\n')[0]?.slice(0, 80) ?? '' });
  };
  const boundary = BOUNDARY(name);
  const pureDirectory = [...PURE_DIRECTORIES, ...extraDirectories].find((directory) => name.startsWith(`${directory}/`)) ?? '';

  const checkImport = (node: ts.Node, target: string): void => {
    if (target.startsWith('.')) {
      const resolved = relative(root, resolve(dirname(file), target));
      if (!resolved.startsWith(`${pureDirectory}/`)) add(node, 'import leaves the pure directory');
    } else if (!PURE_PACKAGES.has(target)) {
      add(node, `import of "${target}" from a pure package`);
    }
  };

  /** True when the identifier resolves to a declaration in this file (a parameter or local called `self`, say), in its own scope. */
  const isDeclared = (node: ts.Identifier): boolean => {
    const parent = node.parent;
    const symbol = ts.isShorthandPropertyAssignment(parent) && parent.name === node ? checker.getShorthandAssignmentValueSymbol(parent) : checker.getSymbolAtLocation(node);
    return symbol?.declarations?.some((declaration) => declaration.getSourceFile() === source) === true;
  };

  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      const specifier = node.moduleSpecifier;
      if (specifier !== undefined && ts.isStringLiteral(specifier)) checkImport(node, specifier.text);
    }
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const specifier = node.arguments[0];
      if (specifier !== undefined && ts.isStringLiteralLike(specifier)) checkImport(node, specifier.text);
      else add(node, 'dynamic import of a computed module name');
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
    if (ts.isPropertyAccessExpression(node) && LOCALE_METHODS.has(node.name.text)) add(node, `host locale "${node.name.text}"`);
    // `import.meta` names the module's place on the host (its URL, its directory).
    if (ts.isMetaProperty(node) && node.keywordToken === ts.SyntaxKind.ImportKeyword) add(node, 'import.meta');
    ts.forEachChild(node, visit);
  };

  visit(source);
  return findings;
}

// `--only <file>...` checks just those files, each as if its own directory were a pure one: the rules' own test uses it.
const only = process.argv[2] === '--only' ? process.argv.slice(3).map((file) => resolve(file)) : undefined;
const extraDirectories = only === undefined ? [] : only.map((file) => relative(root, dirname(file)));
const files: string[] = [];
if (only !== undefined) {
  files.push(...only);
} else {
  for (const directory of PURE_DIRECTORIES) {
    // A listed directory that has moved would otherwise go unchecked without a word.
    if (!existsSync(join(root, directory))) throw new Error(`pure directory not found: ${directory}`);
    files.push(...walk(join(root, directory)));
  }
}

// The type checker resolves each name in its own scope, so a local `process` in one function
// does not hide a use of the host's `process` elsewhere in the file.
const config = ts.readConfigFile(join(root, 'tsconfig.json'), (path) => readFileSync(path, 'utf8'));
if (config.error !== undefined) throw new Error(ts.flattenDiagnosticMessageText(config.error.messageText, '\n'));
const program = ts.createProgram(files, ts.parseJsonConfigFileContent(config.config, ts.sys, root).options);
const checker = program.getTypeChecker();

const findings: Finding[] = [];
for (const file of files) {
  const source = program.getSourceFile(file);
  if (source === undefined) throw new Error(`the type checker did not load ${relative(root, file)}`);
  findings.push(...check(file, source, checker));
}

for (const finding of findings) {
  console.error(`${finding.file}:${finding.line}: ${finding.rule}: ${finding.text}`);
}
if (findings.length > 0) {
  console.error(`\n${findings.length} violation(s) of the pure-package rules in ${files.length} files.`);
  process.exit(1);
}
console.log(`pure-package rules: ${files.length} files, no violations.`);
