// `facts_index` (22.4, 22.7): runs a code indexer over files of the agent's
// workspace layer and records what it finds in the project memory. The indexer
// runs in the sandbox (D35), so everything it says is parsed here before any
// of it is used (19.2). The tool reads what the role may read (O1) and runs
// under the executor limits of any program (S7).

import { err, jsonPayload, ok, programSees, utf8Decode } from '@fwa/core';
import type { ActorId, FsReply, FsRequest, IndexedLanguage, Option, ProcessEnd, ProgramAccess, Result, ToolRunOutcome, WorkspacePath } from '@fwa/core';
import { parseJson } from '@fwa/codec';
import {
  factsOfFile,
  indexErrorCodec,
  indexInputCodec,
  indexOutputCodec,
  indexReportCodec,
  indexerFor,
  indexerOutputCodec,
  indexerReads,
  readingsFor,
} from '@fwa/facts/pure';
import type { FailedFile, FileFailure, IndexError, IndexInput, IndexOutput, Indexer } from '@fwa/facts/pure';
import { agentTool, describe, describeProblem } from '../registry/definition.ts';
import type { AgentTool, CallContext } from '../registry/definition.ts';
import { factsCaller } from './facts-tools.ts';
import type { FactsHost } from './facts-tools.ts';

/** How an indexer run ended, as the host saw it. `value` is the sandbox's own word, unparsed. */
export type IndexerRun =
  | { readonly kind: 'Ended'; readonly end: ProcessEnd; readonly value: Option<string>; readonly stderr: Uint8Array }
  /** Nobody waits for the call any more: its deadline passed or its agent stopped. Nothing may be recorded for it. */
  | { readonly kind: 'Abandoned' };

/** The sandbox, as `facts_index` needs it. */
export interface SandboxPort {
  /** What a program started by this agent may read: its role's own path rules (O1). */
  readonly access: (agent: ActorId) => ProgramAccess;
  readonly fs: (request: FsRequest) => Promise<FsReply>;
  /** Runs the indexer for `language` over `files` in the sandbox, with the caller's path rules and process limits. */
  readonly index: (call: CallContext, language: IndexedLanguage, files: readonly WorkspacePath[]) => Promise<IndexerRun>;
}

export interface IndexHost extends FactsHost {
  readonly sandbox: SandboxPort;
}

/** How much of the indexer's error output goes into a failure. */
const STDERR_SHOWN = 2_000;

function shown(stderr: Uint8Array): string {
  const decoded = utf8Decode(stderr);
  const text = decoded.kind === 'Text' ? decoded.text : '(error output that is not text)';
  return text.length > STDERR_SHOWN ? text.slice(text.length - STDERR_SHOWN) : text;
}

/** The files a call names, each once, in the order named. */
async function selected(input: IndexInput, which: Indexer, access: ProgramAccess, host: IndexHost, call: CallContext): Promise<Result<readonly WorkspacePath[], IndexError>> {
  const files = input.files;
  if (files.kind === 'Paths') return ok([...new Set(files.paths)]);
  // A directory the role may not see is, for it, not there (O1).
  if (programSees(access, files.base) === 'Nothing') return err({ kind: 'WorkspaceFailed', error: { kind: 'NotFound', path: files.base } });
  const reply = await host.sandbox.fs({ kind: 'Glob', layer: call.layer, base: files.base, pattern: files.pattern });
  if (reply.kind === 'FsFailed') return err({ kind: 'WorkspaceFailed', error: reply.error });
  if (reply.kind !== 'Globbed') throw new Error(`facts_index: a glob was answered with ${reply.kind}`);
  // A pattern selects among the files this indexer reads and the role may read; a path named outright is answered for by itself.
  return ok(reply.paths.filter((path) => indexerReads(which, path) && programSees(access, path) === 'Whole'));
}

async function index(input: IndexInput, host: IndexHost, call: CallContext): Promise<Result<IndexOutput, IndexError>> {
  const which = indexerFor(input.indexer);
  const access = host.sandbox.access(call.agent);
  const asked = await selected(input, which, access, host, call);
  if (!asked.ok) return asked;

  const failures: FailedFile[] = [];
  const failed = (path: WorkspacePath, failure: FileFailure): void => {
    failures.push({ path, failure });
  };
  let unchanged = 0;
  const toRead: WorkspacePath[] = [];
  for (const path of asked.value) {
    if (!indexerReads(which, path)) {
      failed(path, { kind: 'NotForIndexer', extensions: which.extensions });
      continue;
    }
    if (programSees(access, path) !== 'Whole') {
      failed(path, { kind: 'NotReadable' });
      continue;
    }
    const reply = await host.sandbox.fs({ kind: 'Stat', layer: call.layer, path });
    if (reply.kind === 'FsFailed') {
      if (reply.error.kind !== 'NotFound' && reply.error.kind !== 'NotADirectory') return err({ kind: 'WorkspaceFailed', error: reply.error });
      failed(path, { kind: 'NotReadable' });
      continue;
    }
    if (reply.kind !== 'Statted') throw new Error(`facts_index: a stat was answered with ${reply.kind}`);
    if (reply.info.content.kind === 'NoContent') {
      failed(path, { kind: 'NotAFile' });
      continue;
    }
    // D34: this content has been read by this version of the indexer; its facts are there.
    if (host.facts.indexed(which, path, reply.info.content.hash)) unchanged += 1;
    else toRead.push(path);
  }

  let indexed = 0;
  let factsAdded = 0;
  if (toRead.length > 0) {
    const run = await host.sandbox.index(call, input.indexer, toRead);
    if (run.kind === 'Abandoned') return err({ kind: 'IndexerStopped', detail: 'the call was given up on before the indexer had finished' });
    switch (run.end.kind) {
      case 'LimitExceeded':
        return err({ kind: 'LimitExceeded', limit: run.end.limit });
      case 'Killed':
        return err({ kind: 'IndexerStopped', detail: run.end.detail });
      case 'Exited':
        if (run.end.code !== 0) return err({ kind: 'IndexerStopped', detail: `the indexer exited with ${run.end.code}: ${shown(run.stderr)}` });
    }
    if (run.value.kind === 'None') return err({ kind: 'MalformedReport', detail: 'the indexer ended without a report' });
    const report = parseJson(indexReportCodec, run.value.value);
    if (!report.ok) return err({ kind: 'MalformedReport', detail: describeProblem(report.error) });
    // Facts are recorded under the version this build names; an indexer that says it is another one is not it (D34).
    if (report.value.version !== which.version) return err({ kind: 'VersionMismatch', expected: which.version, found: report.value.version });
    const readings = readingsFor(toRead, report.value);
    if (!readings.ok) return err({ kind: 'MalformedReport', detail: readings.error });

    const caller = factsCaller(call);
    for (const { path, reading } of readings.value) {
      if (reading.kind !== 'Read') {
        failed(path, reading);
        continue;
      }
      const output = parseJson(indexerOutputCodec, reading.output);
      if (!output.ok) {
        failed(path, { kind: 'MalformedOutput', detail: describeProblem(output.error) });
        continue;
      }
      if (output.value.kind !== 'Parsed') {
        failed(path, { kind: output.value.kind === 'Unparsable' ? 'SyntaxError' : 'IndexerFailed', detail: output.value.detail });
        continue;
      }
      // The file may have changed since it was looked at: the facts belong to the content the indexer read.
      if (host.facts.indexed(which, path, reading.hash)) {
        unchanged += 1;
        continue;
      }
      const facts = factsOfFile(which, path, reading.hash, output.value.items);
      if (!facts.ok) {
        failed(path, { kind: 'MalformedOutput', detail: facts.error });
        continue;
      }
      const asserted = host.facts.assertIndexed(facts.value, caller);
      if (!asserted.ok) return err({ kind: 'FactsRefused', path, error: asserted.error });
      indexed += 1;
      for (const result of asserted.value.results) if (result.kind === 'Added') factsAdded += 1;
    }
  }
  return ok({ indexer: which.name, version: which.version, indexed, unchanged, factsAdded, failures });
}

export const factsIndexTool: AgentTool<IndexHost> = agentTool<IndexInput, IndexHost>(
  describe(
    'facts_index',
    'Mutating',
    'Run a code indexer over source files of the workspace and record what it finds in the project memory: which file defines which symbols, what it imports, which symbol calls or references which, what a test file tests, and what is part of what. Each fact holds for the content the file had, so a file is read again only when its content has changed. Returns how many files were indexed, how many were unchanged, how many facts were added, and the files that could not be read or parsed. With a glob, the files the pattern matches that this indexer reads.',
  ),
  indexInputCodec,
  async (input, host, call): Promise<ToolRunOutcome> => {
    const result = await index(input, host, call);
    return result.ok ? { kind: 'Succeeded', content: jsonPayload(indexOutputCodec.encode(result.value)) } : { kind: 'Failed', message: indexErrorCodec.encode(result.error) };
  },
);
