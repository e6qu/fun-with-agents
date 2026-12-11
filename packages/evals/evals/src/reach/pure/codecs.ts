// The wire forms of the reach study: the pinned list it reads, the files it
// writes, and the reports that programs in the sandbox hand back. Every
// JSON text the study reads is parsed here before it is used.

import { err, ok } from '@fwa/core';
import type { Result } from '@fwa/core';
import { boolean, fields, integer, list, number, oneOf, parseJson, refine, string, tagged } from '@fwa/codec';
import type { Codec } from '@fwa/codec';
import { BLOCKER_IDS, GROUPS, RUNNERS } from './types.ts';
import type {
  Blocked,
  BringIn,
  Candidate,
  Candidates,
  Counts,
  Failure,
  Install,
  Pass,
  Repository,
  RepositoryList,
  RepositoryResult,
  Results,
  Suite,
} from './types.ts';

const commit: Codec<string> = refine(
  string,
  (value) => (/^[0-9a-f]{40}$/.test(value) ? ok(value) : err({ brand: 'Commit', expected: 'a full commit id of 40 hex digits', found: value })),
  (value) => value,
);

const relativePath: Codec<string> = refine(
  string,
  (value) => (value !== '' && !value.startsWith('/') && !value.split('/').includes('..') ? ok(value) : err({ brand: 'RelativePath', expected: 'a path inside the checkout', found: value })),
  (value) => value,
);

const suite: Codec<Suite> = tagged<Suite, 'kind'>('kind', {
  Pytest: { paths: list(relativePath), pythonPath: list(string), requirements: list(string), modules: list(string) },
  DjangoRunner: { script: relativePath, labels: relativePath, pythonPath: list(string), requirements: list(string), modules: list(string) },
  NodeTest: { runner: oneOf(RUNNERS), files: list(relativePath), exclude: list(relativePath) },
});

const repository: Codec<Repository> = fields<Repository>({
  name: refine(
    string,
    (value) => (/^[\w.-]+\/[\w.-]+$/.test(value) ? ok(value) : err({ brand: 'RepositoryName', expected: 'owner/name', found: value })),
    (value) => value,
  ),
  remote: string,
  commit,
  group: oneOf(GROUPS),
  ci: string,
  suite,
});

/** The one revision of each file the study writes. */
const revision: Codec<1> = refine(
  integer,
  (value) => (value === 1 ? ok(value) : err({ brand: 'Revision', expected: 'revision 1', found: String(value) })),
  (value) => value,
);

const repositoryList: Codec<RepositoryList> = fields<RepositoryList>({ revision, repositories: list(repository) });

export function parseRepositoryList(text: string): Result<RepositoryList, string> {
  const parsed = parseJson(repositoryList, text);
  return parsed.ok ? parsed : err(`${parsed.error.path}: expected ${parsed.error.expected}, found ${parsed.error.found}`);
}

// --- results ----------------------------------------------------------------------------------------

const count = integer;

const counts: Codec<Counts> = fields<Counts>({
  files: count,
  filesBroken: count,
  filesUnrun: count,
  passed: count,
  failed: count,
  errors: count,
  skipped: count,
  xfailed: count,
  xpassed: count,
});

const failure: Codec<Failure> = fields<Failure>({ scope: oneOf(['Test', 'File', 'Run']), where: string, message: string });

const install: Codec<Install> = fields<Install>({ installed: list(string), missing: list(string), ms: number });

const pass: Codec<Pass> = fields<Pass>({ install, counts, failures: list(failure), runs: count, ms: number });

const blocked: Codec<Blocked> = fields<Blocked>({ blocker: oneOf(BLOCKER_IDS), count, example: string });

const bringIn: Codec<BringIn> = tagged<BringIn, 'kind'>('kind', {
  GitFetch: { ms: number, files: count },
  Imported: { ms: number, files: count, gitFetch: string },
  Failed: { gitFetch: string, importing: string },
});

const outcome = oneOf(['Works', 'Partial', 'Blocked']);

const whatIf: Codec<RepositoryResult['whatIf']> = tagged<RepositoryResult['whatIf'], 'kind'>('kind', {
  NotRun: {},
  Run: { outcome, blockers: list(blocked), supplied: list(string), native: list(string), pass },
});

const repositoryResult: Codec<RepositoryResult> = fields<RepositoryResult>({
  name: string,
  commit,
  group: oneOf(GROUPS),
  ci: string,
  command: string,
  bringIn,
  outcome,
  pass,
  blockers: list(blocked),
  whatIf,
  peakMemoryMiB: number,
  ms: number,
});

const results: Codec<Results> = fields<Results>({ revision, node: string, started: string, repositories: list(repositoryResult) });

const candidates: Codec<Candidates> = fields<Candidates>({
  revision,
  candidates: list(fields<Candidate>({ name: string, remote: string, commit, command: string, tests: count, ms: number })),
});

/** Indented, so that a diff of two runs reads line by line. */
function pretty(text: string): string {
  return `${JSON.stringify(JSON.parse(text), null, 2)}\n`;
}

export function encodeResults(value: Results): string {
  return pretty(results.encode(value));
}

export function parseResults(text: string): Result<Results, string> {
  const parsed = parseJson(results, text);
  return parsed.ok ? parsed : err(`${parsed.error.path}: expected ${parsed.error.expected}, found ${parsed.error.found}`);
}

export function encodeCandidates(value: Candidates): string {
  return pretty(candidates.encode(value));
}

// --- what programs in the sandbox hand back -----------------------------------------------------------

/** What the study's pytest plugin writes when a session ends, interrupted or not. */
export interface PytestSummary {
  readonly interrupted: boolean;
  /** Collected tests by file. */
  readonly items: readonly FileCount[];
  /** Tests that finished, by file. */
  readonly done: readonly FileCount[];
  readonly current: string;
  readonly passed: number;
  readonly failed: number;
  readonly errors: number;
  readonly skipped: number;
  readonly xfailed: number;
  readonly xpassed: number;
  /** Files that could not be collected, with the last line of why. */
  readonly broken: readonly FileProblem[];
  readonly failures: readonly FileProblem[];
}

export interface FileCount {
  readonly file: string;
  readonly count: number;
}

export interface FileProblem {
  readonly where: string;
  readonly message: string;
}

const fileCount: Codec<FileCount> = fields<FileCount>({ file: string, count });
const fileProblem: Codec<FileProblem> = fields<FileProblem>({ where: string, message: string });

const pytestSummary: Codec<PytestSummary> = fields<PytestSummary>({
  interrupted: boolean,
  items: list(fileCount),
  done: list(fileCount),
  current: string,
  passed: count,
  failed: count,
  errors: count,
  skipped: count,
  xfailed: count,
  xpassed: count,
  broken: list(fileProblem),
  failures: list(fileProblem),
});

export function parsePytestSummary(text: string): Result<PytestSummary, string> {
  const parsed = parseJson(pytestSummary, text);
  return parsed.ok ? parsed : err(`pytest summary ${parsed.error.path}: expected ${parsed.error.expected}, found ${parsed.error.found}`);
}

/** The JSON report `run_tests` returns. */
export interface TestReport {
  readonly revision: number;
  readonly files: readonly TestFile[];
}

export interface TestFile {
  readonly path: string;
  readonly loaded: boolean;
  readonly problem: string;
  readonly tests: readonly { readonly name: string; readonly outcome: 'Passed' | 'Failed' | 'Skipped'; readonly message: string }[];
}

const testReport: Codec<readonly TestFile[]> = list(
    fields<TestFile>({
      path: string,
      loaded: boolean,
      problem: string,
      tests: list(fields({ name: string, outcome: oneOf(['Passed', 'Failed', 'Skipped']), message: string })),
    }),
);

const testReportFile: Codec<TestReport> = fields<TestReport>({ revision: integer, files: testReport });

/** Reads the report out of `run_tests`'s result text: the JSON after `returned:`. */
export function parseTestReport(text: string): Result<TestReport['files'], string> {
  const at = text.indexOf('{"revision"');
  if (at < 0) return err(`no report in the run_tests result: ${text.slice(0, 300)}`);
  // The report is one line; the tests' own stdout and stderr follow it, and may hold braces of their own.
  const end = text.indexOf('\n', at);
  const parsed = parseJson(testReportFile, text.slice(at, end < 0 ? text.length : end).trimEnd());
  return parsed.ok ? ok(parsed.value.files) : err(`run_tests report ${parsed.error.path}: expected ${parsed.error.expected}, found ${parsed.error.found}`);
}

/** The parts of PyPI's JSON API for one project that the what-if pass reads. */
export interface PypiRelease {
  readonly version: string;
  readonly files: readonly { readonly filename: string; readonly url: string; readonly sha256: string }[];
}

type Bag = { readonly [key: string]: unknown };

function isBag(value: unknown): value is Bag {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Reads PyPI's answer leniently: it has many fields the study does not read, and `fields` refuses unknown ones. */
export function parsePypiRelease(text: string): Result<PypiRelease, string> {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (cause) {
    return err(`PyPI's answer is not JSON: ${cause instanceof Error ? cause.message : 'malformed'}`);
  }
  if (!isBag(raw)) return err("PyPI's answer is not a structure");
  const info = raw['info'];
  const urls = raw['urls'];
  if (!isBag(info) || !Array.isArray(urls)) return err("PyPI's answer has no info or urls");
  const version = info['version'];
  if (typeof version !== 'string') return err("PyPI's answer has no version");
  const files: { filename: string; url: string; sha256: string }[] = [];
  for (const entry of urls) {
    if (!isBag(entry)) return err("a file in PyPI's answer is not a structure");
    const digests = entry['digests'];
    const filename = entry['filename'];
    const url = entry['url'];
    if (typeof filename !== 'string' || typeof url !== 'string' || !isBag(digests)) return err("a file in PyPI's answer lacks a name, url or digests");
    const sha256 = digests['sha256'];
    if (typeof sha256 !== 'string') return err(`${filename} has no sha256 on PyPI`);
    files.push({ filename, url, sha256 });
  }
  return ok({ version, files });
}
