// `typecheck` (30.3): the TypeScript compiler's type check over named files of
// the workspace, or over the project a tsconfig file describes. The compiler
// runs in the sandbox, so its answer is parsed here like any other output of
// it (19.2), and handed to the model as structured diagnostics. Its limits come
// from the configuration's `typecheck` section.

import { WorkspacePath, err, jsonPayload, ok } from '@fwa/core';
import type { NonEmptyArray, Option, Result, ToolRunOutcome, TypecheckTarget } from '@fwa/core';
import { boolean, deferred, fields, integer, list, nonEmptyList, oneOf, optional, parseJson, string, tagged } from '@fwa/codec';
import type { Codec } from '@fwa/codec';
import { agentTool, describe, describeProblem } from '../registry/definition.ts';
import type { AgentTool, CallContext } from '../registry/definition.ts';
import type { IndexerRun } from '../facts/facts-index.ts';

/** The sandbox, as `typecheck` needs it: it runs the check with the caller's path rules and the configured limits. */
export interface TypecheckHost {
  readonly typecheck: (call: CallContext, target: TypecheckTarget) => Promise<IndexerRun>;
}

export type DiagnosticCategory = 'Error' | 'Warning' | 'Suggestion' | 'Message';

export interface TypecheckDiagnostic {
  /** The file the diagnostic is in, or empty for one about the settings or the whole program. */
  readonly file: string;
  /** 1-based; 0 with no file. */
  readonly line: number;
  readonly column: number;
  /** The compiler's error code: 2322 is TS2322. */
  readonly code: number;
  readonly category: DiagnosticCategory;
  readonly message: string;
}

/** What the checker in the sandbox answers (see `typecheck.ts` of the realm). */
export type TypecheckAnswer =
  | { readonly kind: 'Checked'; readonly files: number; readonly total: number; readonly errors: number; readonly diagnostics: readonly TypecheckDiagnostic[] }
  | { readonly kind: 'TooManyFiles'; readonly limit: number }
  | { readonly kind: 'ProjectUnreadable'; readonly detail: string };

const diagnosticCodec: Codec<TypecheckDiagnostic> = fields<TypecheckDiagnostic>({
  file: string,
  line: integer,
  column: integer,
  code: integer,
  category: oneOf(['Error', 'Warning', 'Suggestion', 'Message']),
  message: string,
});

// What the checker answers and what the model is given are built at the first check (3.8).
export const typecheckAnswerCodec: Codec<TypecheckAnswer> = deferred(() =>
  tagged<TypecheckAnswer, 'kind'>('kind', {
    Checked: { files: integer, total: integer, errors: integer, diagnostics: list(diagnosticCodec) },
    TooManyFiles: { limit: integer },
    ProjectUnreadable: { detail: string },
  }),
);

/** What the model is given for a check that ran. */
export interface TypecheckOutput {
  /** True when no diagnostic is an error. */
  readonly passed: boolean;
  /** How many source files of the workspace the program loaded. */
  readonly files: number;
  readonly errors: number;
  /** How many diagnostics there were; `diagnostics` holds the first of them, up to the configured number. */
  readonly total: number;
  readonly diagnostics: readonly TypecheckDiagnostic[];
}

export const typecheckOutputCodec: Codec<TypecheckOutput> = deferred(() =>
  fields<TypecheckOutput>({
    passed: boolean,
    files: integer,
    errors: integer,
    total: integer,
    diagnostics: list(diagnosticCodec),
  }),
);

interface TypecheckInput {
  readonly files: Option<NonEmptyArray<string>>;
  readonly project: Option<string>;
}

const inputCodec: Codec<TypecheckInput> = fields<TypecheckInput>(
  { files: optional(nonEmptyList(string)), project: optional(string) },
  {
    files: 'The files to check, with what they import. Give these or project, not both.',
    project: 'A tsconfig.json: the files it includes, with its compiler options.',
  },
);

function resolved(call: CallContext, path: string): Result<WorkspacePath, string> {
  const found = WorkspacePath.resolve(call.parameters.workingDirectory, path);
  return found.ok ? ok(found.value) : err(`path "${path}": expected ${found.error.expected}`);
}

function targetOf(input: TypecheckInput, call: CallContext): Result<TypecheckTarget, string> {
  if (input.files.kind === 'Some' && input.project.kind === 'Some') return err('give files or project, not both');
  if (input.project.kind === 'Some') {
    const tsconfig = resolved(call, input.project.value);
    return tsconfig.ok ? ok({ kind: 'Project', tsconfig: tsconfig.value }) : tsconfig;
  }
  if (input.files.kind === 'None') return err('give the files to check, or a project');
  const [first, ...rest] = input.files.value;
  const head = resolved(call, first);
  if (!head.ok) return head;
  const others: WorkspacePath[] = [];
  for (const file of rest) {
    const path = resolved(call, file);
    if (!path.ok) return path;
    others.push(path.value);
  }
  return ok({ kind: 'Files', files: [head.value, ...others] });
}

async function check(input: TypecheckInput, host: TypecheckHost, call: CallContext): Promise<Result<TypecheckOutput, string>> {
  const target = targetOf(input, call);
  if (!target.ok) return target;
  const run = await host.typecheck(call, target.value);
  if (run.kind === 'Abandoned') return err('the call was given up on before the check had finished');
  switch (run.end.kind) {
    case 'LimitExceeded':
      return err(
        run.end.limit === 'Memory'
          ? 'the check needed more memory than it may use (typecheck.memoryBytes); check fewer files'
          : 'the check did not finish within its time limit (typecheck.wallMs); check fewer files',
      );
    case 'Killed':
      return err(`the check was stopped: ${run.end.detail}`);
    case 'Exited':
      if (run.end.code !== 0) return err(`the checker exited with ${run.end.code}`);
  }
  if (run.value.kind === 'None') return err('the checker ended without an answer');
  const answer = parseJson(typecheckAnswerCodec, run.value.value);
  if (!answer.ok) return err(`the checker's answer is malformed: ${describeProblem(answer.error)}`);
  const found = answer.value;
  switch (found.kind) {
    case 'TooManyFiles':
      return err(`the check loads more source files than one check may (typecheck.maxFiles is ${found.limit}); check fewer files, or a tsconfig that includes fewer`);
    case 'ProjectUnreadable':
      return err(`the project could not be read: ${found.detail}`);
    case 'Checked':
      return ok({ passed: found.errors === 0, files: found.files, errors: found.errors, total: found.total, diagnostics: found.diagnostics });
  }
}

const TYPECHECK_DESCRIPTION =
  'Type-check TypeScript with the TypeScript compiler, in the sandbox, and get the diagnostics back as data: for each, the file, line and column (1-based), the code (2322 is TS2322), the category and the message, with how many errors there were in all and whether the check passed. Give `files` to check those files and what they import, with strict settings, current ECMAScript, bundler-style imports (a .ts extension may be written) and no ambient types; or give `project`, a tsconfig.json, to check what it includes with its own options. The check reads files and writes nothing, so nothing is emitted whatever the project says. Imports resolve inside the workspace only, so a package must be in a node_modules directory of the workspace to be found. A check that loads too many files, or runs too long, fails and says so: check fewer files.';

/**
 * `typecheck` on a host whose sandbox cannot check types (30.3, P7). It keeps
 * its name and input, so a model that knows the tool is not left guessing: its
 * description says it does not run here and why, and so does every call.
 */
export function typecheckRefused(reason: string): AgentTool<TypecheckHost> {
  const refusal = `typecheck does not run on this host: ${reason}.`;
  return agentTool<TypecheckInput, TypecheckHost>(
    describe('typecheck', 'ReadOnly', `${refusal} Every call fails with this reason. Where it runs, it type-checks TypeScript with the TypeScript compiler and gives the diagnostics as data.`),
    inputCodec,
    (): Promise<ToolRunOutcome> => Promise.resolve({ kind: 'Failed', message: refusal }),
  );
}

export const typecheckTool: AgentTool<TypecheckHost> = agentTool<TypecheckInput, TypecheckHost>(
  describe('typecheck', 'ReadOnly', TYPECHECK_DESCRIPTION),
  inputCodec,
  async (input, host, call): Promise<ToolRunOutcome> => {
    const result = await check(input, host, call);
    return result.ok ? { kind: 'Succeeded', content: jsonPayload(typecheckOutputCodec.encode(result.value)) } : { kind: 'Failed', message: result.error };
  },
);
