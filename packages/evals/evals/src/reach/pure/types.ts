// The reach study's data: the pinned repositories, what the driver saw for
// each, and what the study concluded. Pure types; the wire forms are in
// codecs.ts.

export const GROUPS = ['PurePython', 'NativePython', 'JavaScript', 'Larger'] as const;
export type Group = (typeof GROUPS)[number];

/** The test runner a JavaScript repository's CI uses. Only `NodeTest` is one the sandbox has. */
export const RUNNERS = ['NodeTest', 'Custom', 'Tap', 'Tape', 'Qunit', 'Mocha', 'Vitest', 'Jest'] as const;
export type Runner = (typeof RUNNERS)[number];

/**
 * How a repository's tests are run. Paths are relative to the checkout.
 * `requirements` are distribution names; `modules` are the top-level modules
 * the repository itself provides, so that a missing one is told apart from a
 * missing dependency.
 */
export type Suite =
  | {
      readonly kind: 'Pytest';
      readonly paths: readonly string[];
      readonly pythonPath: readonly string[];
      readonly requirements: readonly string[];
      readonly modules: readonly string[];
    }
  | {
      readonly kind: 'DjangoRunner';
      readonly script: string;
      /** A glob whose matches' directories are the test labels. */
      readonly labels: string;
      readonly pythonPath: readonly string[];
      readonly requirements: readonly string[];
      readonly modules: readonly string[];
    }
  | { readonly kind: 'NodeTest'; readonly runner: Runner; readonly files: readonly string[]; readonly exclude: readonly string[] };

export interface Repository {
  /** owner/name on GitHub. */
  readonly name: string;
  readonly remote: string;
  /** A full commit id. */
  readonly commit: string;
  readonly group: Group;
  /** The command the repository's CI runs, for the reader. */
  readonly ci: string;
  readonly suite: Suite;
}

export interface RepositoryList {
  readonly revision: 1;
  readonly repositories: readonly Repository[];
}

// --- what the driver saw ------------------------------------------------------------------------

/** Test outcomes, summed over the runs of one repository. */
export interface Counts {
  /** Test files the suite names. */
  readonly files: number;
  /** Files that could not be collected or loaded. */
  readonly filesBroken: number;
  /** Files never run to the end: a limit ended the run, or the study's budget ran out. */
  readonly filesUnrun: number;
  readonly passed: number;
  readonly failed: number;
  readonly errors: number;
  readonly skipped: number;
  readonly xfailed: number;
  readonly xpassed: number;
}

/** One thing that went wrong, with the sandbox's or the test's own words. */
export interface Failure {
  readonly scope: 'Test' | 'File' | 'Run';
  /** A test id, a file, or a step. */
  readonly where: string;
  readonly message: string;
}

export type BringIn =
  | { readonly kind: 'GitFetch'; readonly ms: number; readonly files: number }
  /** `git_fetch` failed (its message is kept) and the checkout was imported as a user's project is. */
  | { readonly kind: 'Imported'; readonly ms: number; readonly files: number; readonly gitFetch: string }
  | { readonly kind: 'Failed'; readonly gitFetch: string; readonly importing: string };

export interface Install {
  /** Distributions installed with the `install` tool; for a Node suite, what `npm_install` placed, in one entry. */
  readonly installed: readonly string[];
  /** Distributions the suite needs that `install` does not have; for a Node suite, the native addons `npm_install` named. */
  readonly missing: readonly string[];
  readonly ms: number;
}

/** One pass over a repository's tests. */
export interface Pass {
  readonly install: Install;
  readonly counts: Counts;
  readonly failures: readonly Failure[];
  /** Tool calls that ran tests. */
  readonly runs: number;
  readonly ms: number;
}

/** The what-if pass: the missing pure-Python distributions supplied from PyPI by the study, not by the agent. */
export interface Supplied {
  readonly supplied: readonly string[];
  /** Distributions with no pure-Python wheel on PyPI. */
  readonly native: readonly string[];
  readonly pass: Pass;
}

export type Outcome = 'Works' | 'Partial' | 'Blocked';

export interface Blocked {
  readonly blocker: BlockerId;
  /** Tests, files or runs it stopped. */
  readonly count: number;
  readonly example: string;
}

export interface RepositoryResult {
  readonly name: string;
  readonly commit: string;
  readonly group: Group;
  readonly ci: string;
  /** What the study ran, in words. */
  readonly command: string;
  readonly bringIn: BringIn;
  readonly outcome: Outcome;
  readonly pass: Pass;
  readonly blockers: readonly Blocked[];
  readonly whatIf: { readonly kind: 'NotRun' } | ({ readonly kind: 'Run'; readonly outcome: Outcome; readonly blockers: readonly Blocked[] } & Supplied);
  /** Peak resident memory of the workspace realm's processes, in MiB, from /proc. */
  readonly peakMemoryMiB: number;
  readonly ms: number;
}

export interface Results {
  readonly revision: 1;
  readonly node: string;
  readonly started: string;
  readonly repositories: readonly RepositoryResult[];
}

/** A repository whose tests all pass in the sandbox: a candidate for a benchmark. */
export interface Candidate {
  readonly name: string;
  readonly remote: string;
  readonly commit: string;
  /** What to run, in words a driver or an agent can follow. */
  readonly command: string;
  readonly tests: number;
  readonly ms: number;
}

export interface Candidates {
  readonly revision: 1;
  readonly candidates: readonly Candidate[];
}

// --- blockers ------------------------------------------------------------------------------------

export const BLOCKER_IDS = [
  'PackageNotInLock',
  'PytestPluginMissing',
  'NeedsCompile',
  'GeneratedVersionFile',
  'NoPackageMetadata',
  'Threads',
  'Subprocesses',
  'Sockets',
  'Signals',
  'UnlinkedOpenFile',
  'ReadOnlyTmp',
  'Symlinks',
  'TimeLimit',
  'MemoryLimit',
  'OutputLimit',
  'GitPackLimit',
  'ImportLimit',
  'OtherTestRunner',
  'NpmPackage',
  'NodeBuiltin',
  'NodeGlobal',
  'NodeTestHooks',
  'NodeTestFeature',
  'EsModuleOnly',
  'ModuleResolution',
  'NeedsBuildStep',
  'Platform',
  'StudyBudget',
  'TestFailure',
] as const;
export type BlockerId = (typeof BLOCKER_IDS)[number];

export type FixSize = 'Small' | 'Medium' | 'Large' | 'None';
