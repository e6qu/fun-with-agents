// Tools that run programs in the sandbox, and the web fetch tool. The core
// turns each into a workspace or egress effect.

import { WorkspacePath, err, ok, textPayload } from '@fwa/core';
import type { HttpHeader, HttpMethod, Option, Result, ToolInvocation } from '@fwa/core';
import { fields, list, oneOf, optional, string } from '@fwa/codec';
import { parseHttpsUrl } from '@fwa/egress';
import { coreTool, describe } from '../registry/definition.ts';
import type { CoreTool } from '../registry/definition.ts';

interface CodeInput {
  readonly code: string;
}

/** Code mode's one tool (section 10). */
export const runCode = coreTool<CodeInput>(
  describe(
    'run_code',
    'Mutating',
    'Run JavaScript in the sandbox. The code is the body of an async function: use `await`, and `return` a value to get it back. A `tools` object gives typed access to the tools listed under /tools; read those .d.ts files, or call `tools.search(query)` and `tools.describe(name)`. `console.log` output is captured.',
  ),
  fields<CodeInput>({ code: string }, { code: 'JavaScript. TypeScript type annotations are accepted and stripped.' }),
  (input, _context, tool) => ok({ kind: 'Exec', tool, program: { kind: 'JavaScript', code: input.code } }),
);

export const runPython = coreTool<CodeInput>(
  describe(
    'run_python',
    'Mutating',
    'Run Python in the sandbox. Every run is a fresh interpreter; state persists only through files in the workspace. There is no network and no asyncio event loop. Threads take turns, switching only when one waits. subprocess runs only Python itself (sys.executable), in place.',
  ),
  fields<CodeInput>({ code: string }),
  (input, _context, tool) => ok({ kind: 'Exec', tool, program: { kind: 'Python', code: input.code } }),
);

interface ShellInput {
  readonly command: string;
}

export const shell = coreTool<ShellInput>(
  describe(
    'shell',
    'Mutating',
    'Run a command line in the sandbox shell: built-in commands (cat, ls, grep, find, sed, sort, head, wc and the like) and the WebAssembly tools awk, diff and sqlite3; `help` lists them all. With pipes, redirections, && and ||, variables and $(...). There are no loops, no conditions and no native binaries: use run_code or run_python for those. A tool cannot start another program (no system(), no pipes to commands from inside awk, no .shell in sqlite3). The time limit of a command line cannot stop a tool once it runs: one that never ends is ended with the whole sandbox a while after the limit, and the call is reported as killed.',
  ),
  fields<ShellInput>({ command: string }),
  (input, _context, tool) => ok({ kind: 'Exec', tool, program: { kind: 'Shell', command: input.command } }),
);

interface CommandInput {
  readonly command: string;
  readonly args: readonly string[];
  readonly stdin: Option<string>;
}

/** One WASI tool without the shell (D5): its arguments reach it exactly as given, with nothing to quote. */
export const runCommand = coreTool<CommandInput>(
  describe(
    'run_command',
    'Mutating',
    'Run one of the sandbox\'s WebAssembly command-line tools directly, without the shell: awk (the one true awk), diff (compares two files, or two directories with -r; -u for unified output) or sqlite3 (the SQLite shell). Each argument reaches the tool exactly as given, so an awk program or an SQL statement needs no shell quoting. The tool runs in the working directory and sees the workspace files you may see. It cannot start another program, and it has no time limit it can be made to check: one that never ends is ended with the whole sandbox a while after the time limit of a program, and the call is reported as killed.',
  ),
  fields<CommandInput>(
    { command: string, args: list(string), stdin: optional(string) },
    { command: 'The tool: awk, diff or sqlite3.', args: 'Its arguments, one per element, without the tool\'s name.', stdin: 'What the tool reads as standard input. Empty when omitted.' },
  ),
  (input, _context, tool) =>
    ok({ kind: 'Exec', tool, program: { kind: 'Wasi', tool: input.command, args: input.args, stdin: input.stdin.kind === 'Some' ? input.stdin.value : '' } }),
);

interface TestsInput {
  readonly root: string;
  readonly files: readonly string[];
}

/**
 * The repository's tests in the sandbox (18.3 step 5, V11): test files for
 * `node:test`, mocha, jest, vitest, tape or tap, run in the JavaScript engine
 * with the TypeScript compiler. What a test may import is what the engine has,
 * and the files it writes are written under the caller's path rules.
 */
export const runTests = coreTool<TestsInput>(
  describe(
    'run_tests',
    'Mutating',
    'Run JavaScript or TypeScript test files in the sandbox: node:test, mocha, jest, vitest, tape or tap tests. `root` is the repository\'s directory, or a checkout, from which @fwa/<name> is read as root/packages/<component>/<name>/src/index.ts. Imports are found as Node finds them, packages from node_modules included (it installs nothing; npm_install does). Node\'s fs works on the workspace under your path rules, and path, url, util, events, buffer, assert, timers, os, process and crypto hashes are there; net and http fail at import; child_process, cluster and worker_threads load, but starting a process or a thread throws. The sandbox has no network. Timers run on a virtual clock. Inline snapshots work; snapshot files, fake timers and module mocks are not available. Reports each test as ok or FAIL with its message, and each file that could not be loaded with why. The run fails unless every test passed. What the tests write stays in the workspace.',
  ),
  fields<TestsInput>(
    { root: string, files: list(string) },
    { root: 'The checkout whose packages the tests import, such as /proposals/<proposal>.', files: 'The test files to run, such as <root>/packages/agent/core/test/agent.test.ts.' },
  ),
  (input, context, tool) => {
    const root = WorkspacePath.resolve(context.workingDirectory, input.root);
    if (!root.ok) return err(`root "${input.root}": expected ${root.error.expected}`);
    const files: WorkspacePath[] = [];
    for (const file of input.files) {
      const resolved = WorkspacePath.resolve(context.workingDirectory, file);
      if (!resolved.ok) return err(`path "${file}": expected ${resolved.error.expected}`);
      files.push(resolved.value);
    }
    if (files.length === 0) return err('name at least one test file');
    return ok({ kind: 'Exec', tool, program: { kind: 'Tests', root: root.value, files } });
  },
);

interface FetchInput {
  readonly url: string;
  readonly method: Option<HttpMethod>;
  readonly headers: Option<readonly HttpHeader[]>;
  readonly body: Option<string>;
}

export const webFetch = coreTool<FetchInput>(
  describe(
    'web_fetch',
    'Mutating',
    'Make an HTTPS request through the egress proxy. Only destinations the egress rules allow can be reached; credentials are attached by the proxy and are never yours to send.',
  ),
  fields<FetchInput>(
    {
      url: string,
      method: optional(oneOf(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'])),
      headers: optional(list(fields<HttpHeader>({ name: string, value: string }))),
      body: optional(string),
    },
    { url: 'An https:// URL.', method: 'GET when omitted.' },
  ),
  (input, _context, tool): Result<ToolInvocation, string> => {
    const url = parseHttpsUrl(input.url);
    if (!url.ok) return err(`url: ${url.error.kind}`);
    return ok({
      kind: 'Fetch',
      tool,
      method: input.method.kind === 'Some' ? input.method.value : 'GET',
      url: url.value,
      headers: input.headers.kind === 'Some' ? input.headers.value : [],
      body: input.body.kind === 'Some' ? { kind: 'Body', payload: textPayload(input.body.value) } : { kind: 'NoBody' },
    });
  },
);

export const execTools: readonly CoreTool[] = [runCode, runPython, shell, runCommand, runTests, webFetch];
