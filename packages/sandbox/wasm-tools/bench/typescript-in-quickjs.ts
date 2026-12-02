/**
 * Spike for assumptions V11 and V12 (design section 15): the TypeScript
 * compiler running inside the QuickJS executor.
 *
 *   node packages/sandbox/wasm-tools/bench/typescript-in-quickjs.ts \
 *     [--memory-mib=512] [--stack-kib=256] [--deadline-s=300] [--only=abcd] [--wasm=path/to/other-build.wasm]
 *
 * It measures, each in a fresh QuickJS instance that first loads
 * node_modules/typescript/lib/typescript.js:
 *
 *   (a) parse one source file with ts.createSourceFile and list its top-level declarations
 *   (b) type-check a two-file program with ts.createProgram and an in-memory compiler host
 *   (c) type-check packages/agent/core/src with the repository's compiler options (V11)
 *   (d) parse 1,000 files and extract their top-level declarations (V12)
 *
 * This is a measurement, so nothing is done on the host that the sandbox
 * would have to do itself: the host only hands out file text through
 * `__hostCallSync` (as the workspace's file tools would) and reads the clock.
 * All parsing, binding and checking, including of the lib.*.d.ts files,
 * happens in the guest. Every number printed is from this run.
 */

import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { QuickJs, compileQuickJs, quickJsVersion } from '../src/index.ts';
import type { EvalOutcome, HostCallReply, QuickJsHost, WasmModule } from '../src/index.ts';

// ---------------------------------------------------------------------------
// Arguments
// ---------------------------------------------------------------------------

function numberArgument(name: string, fallback: number): number {
  const prefix = `--${name}=`;
  const given = process.argv.slice(2).find((argument) => argument.startsWith(prefix));
  if (given === undefined) return fallback;
  const value = Number(given.slice(prefix.length));
  if (!Number.isFinite(value) || value <= 0) throw new Error(`--${name} needs a positive number`);
  return value;
}

function textArgument(name: string, fallback: string): string {
  const prefix = `--${name}=`;
  const given = process.argv.slice(2).find((argument) => argument.startsWith(prefix));
  return given === undefined ? fallback : given.slice(prefix.length);
}

const MIB = 1024 * 1024;
const memoryBytes = Math.round(numberArgument('memory-mib', 512) * MIB);
const stackBytes = Math.round(numberArgument('stack-kib', 256) * 1024);
const deadlineMs = numberArgument('deadline-s', 300) * 1000;
/** Which measurements to run: any of the letters a, b, c, d. */
const only = textArgument('only', 'abcd');

// ---------------------------------------------------------------------------
// The files the guest may read: a read-only view of a few real directories
// ---------------------------------------------------------------------------

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '../../../..');
const typescriptLib = join(repoRoot, 'node_modules/typescript/lib');

/** Virtual directory prefix -> directory on disk. */
const mounts: readonly (readonly [string, string])[] = [
  ['/lib/', `${typescriptLib}/`],
  ['/repo/packages/agent/core/', `${join(repoRoot, 'packages/agent/core')}/`],
  ['/repo/packages/sandbox/wasm-tools/src/', `${join(repoRoot, 'packages/sandbox/wasm-tools/src')}/`],
];

/** Files that exist only in memory: the two-file program of measurement (b). */
const memoryFiles = new Map<string, string>([
  // Without this the compiler treats the files as CommonJS, as it would on disk.
  ['/project/package.json', '{ "type": "module" }\n'],
  [
    '/project/util.ts',
    [
      'export interface Point { readonly x: number; readonly y: number }',
      'export type Shape =',
      "  | { readonly kind: 'Circle'; readonly centre: Point; readonly radius: number }",
      "  | { readonly kind: 'Rectangle'; readonly corner: Point; readonly width: number; readonly height: number };",
      'export function area(shape: Shape): number {',
      '  switch (shape.kind) {',
      "    case 'Circle':",
      '      return Math.PI * shape.radius ** 2;',
      "    case 'Rectangle':",
      '      return shape.width * shape.height;',
      '  }',
      '}',
      'export function total<T>(items: readonly T[], measure: (item: T) => number): number {',
      '  return items.reduce((sum, item) => sum + measure(item), 0);',
      '}',
      '',
    ].join('\n'),
  ],
  [
    '/project/main.ts',
    [
      "import { area, total } from './util.ts';",
      "import type { Shape } from './util.ts';",
      'const shapes: readonly Shape[] = [',
      "  { kind: 'Circle', centre: { x: 0, y: 0 }, radius: 1 },",
      "  { kind: 'Rectangle', corner: { x: 1, y: 1 }, width: 2, height: 3 },",
      '];',
      'const sum: number = total(shapes, area);',
      'const names = new Map<string, number>(shapes.map((shape, index) => [shape.kind, index]));',
      '// The next line is wrong on purpose: the checker has to find it.',
      'const wrong: string = total(shapes, area);',
      'export { names, sum, wrong };',
      '',
    ].join('\n'),
  ],
]);

function diskPath(path: string): string | undefined {
  if (path.includes('/../') || path.endsWith('/..')) return undefined;
  for (const [prefix, directory] of mounts) {
    if (path.startsWith(prefix)) return directory + path.slice(prefix.length);
  }
  return undefined;
}

function readVirtualFile(path: string): string | undefined {
  const inMemory = memoryFiles.get(path);
  if (inMemory !== undefined) return inMemory;
  const onDisk = diskPath(path);
  if (onDisk === undefined) return undefined;
  try {
    return statSync(onDisk).isFile() ? readFileSync(onDisk, 'utf8') : undefined;
  } catch {
    return undefined;
  }
}

function virtualDirectoryExists(path: string): boolean {
  const withSlash = path.endsWith('/') ? path : `${path}/`;
  if (['/', '/project/', '/repo/', '/repo/packages/', '/repo/packages/sandbox/wasm-tools/'].includes(withSlash)) return true;
  const onDisk = diskPath(withSlash);
  if (onDisk === undefined) return false;
  try {
    return statSync(onDisk).isDirectory();
  } catch {
    return false;
  }
}

function listTypeScriptFiles(virtualDirectory: string): string[] {
  const onDisk = diskPath(virtualDirectory);
  if (onDisk === undefined) return [];
  return readdirSync(onDisk, { recursive: true, encoding: 'utf8' })
    .filter((name) => name.endsWith('.ts'))
    .map((name) => virtualDirectory + name.split('\\').join('/'))
    .sort();
}

// ---------------------------------------------------------------------------
// Host side of the sandbox
// ---------------------------------------------------------------------------

interface Counters {
  hostCalls: number;
  bytesToGuest: number;
  interruptPolls: number;
  deadline: number;
  logs: string[];
}

function stringArgument(argsJson: string): string {
  const parsed: unknown = JSON.parse(argsJson);
  if (Array.isArray(parsed) && typeof parsed[0] === 'string') return parsed[0];
  throw new Error(`expected [string], got ${argsJson.slice(0, 80)}`);
}

function makeHost(counters: Counters): QuickJsHost {
  const reply = (value: unknown): HostCallReply => {
    const json = JSON.stringify(value);
    counters.bytesToGuest += json.length;
    return { kind: 'Returned', json };
  };
  return {
    shouldInterrupt: () => {
      counters.interruptPolls += 1;
      return performance.now() > counters.deadline ? 'Interrupt' : 'Continue';
    },
    callSync: (name, argsJson) => {
      counters.hostCalls += 1;
      switch (name) {
        case 'readFile':
          return reply(readVirtualFile(stringArgument(argsJson)) ?? null);
        case 'fileExists':
          return reply(readVirtualFile(stringArgument(argsJson)) !== undefined);
        case 'directoryExists':
          return reply(virtualDirectoryExists(stringArgument(argsJson)));
        case 'listTypeScriptFiles':
          return reply(listTypeScriptFiles(stringArgument(argsJson)));
        default:
          return { kind: 'Threw', message: `no such host function: ${name}` };
      }
    },
    callAsync: () => {
      throw new Error('the spike makes no asynchronous host calls');
    },
    log: (level, text) => {
      counters.logs.push(`[${level}] ${text}`);
    },
    // Fixed, as in a replayable run. The measurements use the host clock outside the sandbox.
    nowMs: () => 1_700_000_000_000,
    random: () => 0.5,
  };
}

// ---------------------------------------------------------------------------
// Guest side: what an indexer or a type-check tool would run in the sandbox
// ---------------------------------------------------------------------------

const guestDriver = String.raw`
"use strict";
const hostCall = (name, ...args) => JSON.parse(__hostCallSync(name, JSON.stringify(args)));

function topLevelDeclarations(sourceFile) {
  const out = [];
  for (const statement of sourceFile.statements) {
    const kind = ts.SyntaxKind[statement.kind];
    if (ts.isVariableStatement(statement)) {
      for (const declaration of statement.declarationList.declarations) {
        out.push(kind + " " + declaration.name.getText(sourceFile));
      }
    } else if (ts.isImportDeclaration(statement) || ts.isExportDeclaration(statement)) {
      out.push(kind + " " + (statement.moduleSpecifier ? statement.moduleSpecifier.getText(sourceFile) : "{...}"));
    } else if (statement.name && ts.isIdentifier(statement.name)) {
      out.push(kind + " " + statement.name.text);
    } else {
      out.push(kind);
    }
  }
  return out;
}

function parseOne(path) {
  const text = hostCall("readFile", path);
  if (text === null) throw new Error("no such file: " + path);
  const sourceFile = ts.createSourceFile(path, text, ts.ScriptTarget.ES2023, true);
  return {
    path,
    characters: text.length,
    lines: sourceFile.getLineStarts().length,
    nodes: sourceFile.nodeCount,
    syntaxErrors: sourceFile.parseDiagnostics.length,
    declarations: topLevelDeclarations(sourceFile),
  };
}

function compilerHost() {
  return {
    getSourceFile(fileName, languageVersionOrOptions) {
      const text = hostCall("readFile", fileName);
      return text === null ? undefined : ts.createSourceFile(fileName, text, languageVersionOrOptions);
    },
    getDefaultLibFileName: (options) => "/lib/" + ts.getDefaultLibFileName(options),
    getDefaultLibLocation: () => "/lib",
    writeFile() { throw new Error("the spike does not emit"); },
    getCurrentDirectory: () => "/",
    getCanonicalFileName: (fileName) => fileName,
    useCaseSensitiveFileNames: () => true,
    getNewLine: () => "\n",
    fileExists: (fileName) => hostCall("fileExists", fileName),
    readFile(fileName) {
      const text = hostCall("readFile", fileName);
      return text === null ? undefined : text;
    },
    directoryExists: (directory) => hostCall("directoryExists", directory),
    getDirectories: () => [],
  };
}

function typeCheck(rootNames, optionsJson, basePath) {
  const converted = ts.convertCompilerOptionsFromJson(optionsJson, basePath);
  const program = ts.createProgram({ rootNames, options: converted.options, host: compilerHost() });
  const diagnostics = [...converted.errors, ...ts.getPreEmitDiagnostics(program)];
  const sourceFiles = program.getSourceFiles();
  return {
    rootFiles: rootNames.length,
    sourceFiles: sourceFiles.length,
    libFiles: sourceFiles.filter((file) => file.fileName.startsWith("/lib/")).length,
    sourceCharacters: sourceFiles.reduce((sum, file) => sum + file.text.length, 0),
    nodes: program.getNodeCount(),
    identifiers: program.getIdentifierCount(),
    symbols: program.getSymbolCount(),
    types: program.getTypeCount(),
    diagnosticCount: diagnostics.length,
    diagnostics: diagnostics.slice(0, 10).map((diagnostic) => {
      const message = ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n");
      if (!diagnostic.file || diagnostic.start === undefined) return "TS" + diagnostic.code + ": " + message;
      const position = diagnostic.file.getLineAndCharacterOfPosition(diagnostic.start);
      return diagnostic.file.fileName + ":" + (position.line + 1) + ":" + (position.character + 1) +
        " TS" + diagnostic.code + ": " + message;
    }),
  };
}

function typeCheckDirectory(directory, optionsJson) {
  return typeCheck(hostCall("listTypeScriptFiles", directory), optionsJson, directory);
}

/* What a code indexer does per file: parse, walk the top level, keep only the facts. */
function indexFiles(directories, count) {
  const paths = directories.flatMap((directory) => hostCall("listTypeScriptFiles", directory));
  if (paths.length === 0) throw new Error("nothing to index");
  let characters = 0, lines = 0, nodes = 0, declarations = 0, syntaxErrors = 0;
  for (let i = 0; i < count; i++) {
    const path = paths[i % paths.length];
    const text = hostCall("readFile", path);
    const sourceFile = ts.createSourceFile(path, text, ts.ScriptTarget.ES2023, true);
    characters += text.length;
    lines += sourceFile.getLineStarts().length;
    nodes += sourceFile.nodeCount;
    declarations += topLevelDeclarations(sourceFile).length;
    syntaxErrors += sourceFile.parseDiagnostics.length;
  }
  return { filesParsed: count, distinctFiles: paths.length, characters, lines, nodes, declarations, syntaxErrors };
}
`;

/** The repository's own compiler options (tsconfig.json), without the Node type package. */
const repositoryOptions = {
  target: 'es2023',
  lib: ['es2023'],
  module: 'nodenext',
  moduleResolution: 'nodenext',
  strict: true,
  noUncheckedIndexedAccess: true,
  exactOptionalPropertyTypes: true,
  noImplicitOverride: true,
  noFallthroughCasesInSwitch: true,
  noImplicitReturns: true,
  noPropertyAccessFromIndexSignature: true,
  verbatimModuleSyntax: true,
  erasableSyntaxOnly: true,
  allowImportingTsExtensions: true,
  noEmit: true,
  skipLibCheck: true,
  types: [],
};

// ---------------------------------------------------------------------------
// Measuring
// ---------------------------------------------------------------------------

function megabytes(bytes: number): string {
  return `${(bytes / MIB).toFixed(1)} MiB`;
}

function describe(outcome: EvalOutcome): { readonly ok: boolean; readonly text: string } {
  switch (outcome.kind) {
    case 'Returned':
      return {
        ok: true,
        text: outcome.value.kind === 'Json' ? JSON.stringify(JSON.parse(outcome.value.json), null, 2) : '(no value)',
      };
    case 'Threw':
      return { ok: false, text: `guest threw ${outcome.error.name}: ${outcome.error.message}\n${outcome.error.stack}` };
    case 'StackOverflow':
      return { ok: false, text: `StackOverflow (detected by the ${outcome.detectedBy.toLowerCase()})` };
    case 'Interrupted':
      return { ok: false, text: `Interrupted: over the ${deadlineMs / 1000} s deadline` };
    case 'OutOfMemory':
      return { ok: false, text: `OutOfMemory: over the ${megabytes(memoryBytes)} limit` };
  }
}

interface Step {
  readonly label: string;
  readonly code: string;
}

/** Runs the steps in one fresh instance, after loading the compiler into it. */
function measure(title: string, module: WasmModule, typescriptSource: string, steps: readonly Step[]): void {
  console.log(`\n=== ${title} ===`);
  const counters: Counters = { hostCalls: 0, bytesToGuest: 0, interruptPolls: 0, deadline: 0, logs: [] };
  const started = performance.now();
  const quickJs = QuickJs.instantiate(module, { memoryBytes, stackBytes }, makeHost(counters));
  console.log(`instantiate: ${(performance.now() - started).toFixed(1)} ms`);

  const run = (label: string, code: string, fileName: string, show: boolean): boolean => {
    const before = { hostCalls: counters.hostCalls, bytes: counters.bytesToGuest, polls: counters.interruptPolls };
    const start = performance.now();
    counters.deadline = start + deadlineMs;
    const outcome = quickJs.evalScript(code, fileName);
    const wall = performance.now() - start;
    const result = describe(outcome);
    const finished = outcome.kind === 'Interrupted' || (outcome.kind === 'StackOverflow' && outcome.detectedBy === 'Host');
    const memory = finished
      ? 'memory not readable (the instance is finished)'
      : `QuickJS heap ${megabytes(quickJs.memoryUsedBytes())}, wasm memory ${megabytes(quickJs.wasmMemoryBytes())}`;
    console.log(
      `${label}: ${result.ok ? 'ok' : 'FAILED'}, wall ${wall.toFixed(0)} ms, ${memory}, ` +
        `${counters.hostCalls - before.hostCalls} host calls carrying ${megabytes(counters.bytesToGuest - before.bytes)}, ` +
        `${counters.interruptPolls - before.polls} interrupt polls`,
    );
    if (show || !result.ok) console.log(result.text.split('\n').map((line) => `    ${line}`).join('\n'));
    return result.ok;
  };

  // The bundle declares the global "ts" itself. The trailing statement keeps
  // the completion value small: the binding returns it as JSON.
  const loaded =
    run('load typescript.js', `${typescriptSource}\n;void 0;`, 'typescript.js', false) &&
    run('load the driver', `${guestDriver}\n;ts.version`, 'driver.js', true);
  if (loaded) {
    for (const step of steps) {
      if (!run(step.label, step.code, 'step.js', true)) break;
    }
  }
  for (const line of counters.logs) console.log(`    guest ${line}`);
  quickJs.dispose();
}

const typescriptSource = readFileSync(join(typescriptLib, 'typescript.js'), 'utf8');
/** Another build of the same shim can be measured for comparison; the pinned one is the default. */
const wasmPath = resolve(textArgument('wasm', join(here, '../dist/quickjs.wasm')));
const wasmBytes = readFileSync(wasmPath);
const module = await compileQuickJs(wasmBytes);

console.log(`QuickJS ${quickJsVersion} (${wasmPath}, ${wasmBytes.length} bytes)`);
console.log(`host: Node ${process.version} on ${process.platform}-${process.arch}`);
console.log(`typescript.js: ${typescriptSource.length} characters`);
console.log(
  `limits: memory ${megabytes(memoryBytes)}, stack ${stackBytes / 1024} KiB, deadline ${deadlineMs / 1000} s per step`,
);

interface Measurement {
  readonly letter: string;
  readonly title: string;
  readonly steps: readonly Step[];
}

const options = JSON.stringify(repositoryOptions);
const measurements: readonly Measurement[] = [
  {
    letter: 'a',
    title: '(a) parse one file, list its top-level declarations',
    steps: [
      { label: '(a) createSourceFile', code: 'parseOne("/repo/packages/sandbox/wasm-tools/src/quickjs/quickjs.ts")' },
      { label: '(a) again, warm', code: 'parseOne("/repo/packages/sandbox/wasm-tools/src/quickjs/quickjs.ts").nodes' },
    ],
  },
  {
    letter: 'b',
    title: '(b) type-check a two-file program, in-memory compiler host',
    steps: [
      {
        label: '(b) createProgram + getPreEmitDiagnostics',
        code: `typeCheck(["/project/main.ts"], ${options}, "/project")`,
      },
      {
        label: '(b) again, same instance',
        code: `typeCheck(["/project/main.ts"], ${options}, "/project").diagnosticCount`,
      },
    ],
  },
  {
    letter: 'c',
    title: '(c) V11: type-check packages/agent/core/src with the repository options',
    steps: [
      {
        label: '(c) createProgram + getPreEmitDiagnostics',
        code: `typeCheckDirectory("/repo/packages/agent/core/src/", ${options})`,
      },
    ],
  },
  {
    letter: 'd',
    title: '(d) V12: parse 1,000 files and extract top-level declarations',
    steps: [
      {
        label: '(d) index 1,000 files',
        code: 'indexFiles(["/repo/packages/agent/core/src/", "/repo/packages/sandbox/wasm-tools/src/"], 1000)',
      },
    ],
  },
];

for (const measurement of measurements) {
  if (only.includes(measurement.letter)) measure(measurement.title, module, typescriptSource, measurement.steps);
}
