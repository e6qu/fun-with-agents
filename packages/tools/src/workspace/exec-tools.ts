// Tools that run programs in the sandbox, and the web fetch tool. The core
// turns each into a workspace or egress effect.

import { err, ok, textPayload } from '@fwa/core';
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
    'Run Python in the sandbox. Every run is a fresh interpreter; state persists only through files in the workspace. There is no network.',
  ),
  fields<CodeInput>({ code: string }),
  (input, _context, tool) => ok({ kind: 'Exec', tool, program: { kind: 'Python', code: input.code } }),
);

interface ShellInput {
  readonly command: string;
}

export const shell = coreTool<ShellInput>(
  describe('shell', 'Mutating', 'Run a command line in the sandbox shell: built-in commands only (cat, ls, grep, find, sed, sort, head, wc and the like; `help` lists them), with pipes, redirections, && and ||, variables and $(...). There are no loops, no conditions and no native binaries: use run_code or run_python for those.'),
  fields<ShellInput>({ command: string }),
  (input, _context, tool) => ok({ kind: 'Exec', tool, program: { kind: 'Shell', command: input.command } }),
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

export const execTools: readonly CoreTool[] = [runCode, runPython, shell, webFetch];
