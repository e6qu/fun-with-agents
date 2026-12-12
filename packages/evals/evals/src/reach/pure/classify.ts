// What stopped a test, from the words the sandbox or the test left, and what
// a repository's outcome is. Every rule here is a judgement made from
// messages seen in the study; a message no rule knows is a `TestFailure`: the
// test ran and failed for a reason of its own.

import type { Blocked, BlockerId, BringIn, Counts, Failure, FixSize, Outcome, RepositoryResult, Suite } from './types.ts';

export interface BlockerInfo {
  readonly size: FixSize;
  /** What it is, in one sentence. */
  readonly what: string;
  /** What fixing it would take, roughly. */
  readonly fix: string;
}

export const BLOCKERS: { readonly [K in BlockerId]: BlockerInfo } = {
  PackageNotInLock: {
    size: 'Medium',
    what: 'A distribution the tests import is not installed: it is not in the Pyodide lock, and the package index has no pure-Python wheel of it (or the study asked for it by a name the index does not know).',
    fix: 'Let `install` also take wheels built for this interpreter (pyemscripten) from the index, as hypothesis publishes; anything else needs a build.',
  },
  PytestPluginMissing: {
    size: 'Medium',
    what: 'A fixture or command-line option comes from a pytest plugin that is not installed: the test requirements do not name it, or it cannot be installed.',
    fix: 'Install the plugin; when it has no pure-Python wheel, the same as PackageNotInLock.',
  },
  NeedsCompile: {
    size: 'Large',
    what: "The repository's own C, C++ or Cython extension must be compiled before its tests can import it.",
    fix: 'A compiler for Emscripten wheels in or beside the sandbox, or prebuilt wheels of the commit under test.',
  },
  GeneratedVersionFile: {
    size: 'Small',
    what: 'The package imports a version module that its build backend writes (setuptools-scm, hatch-vcs), which a checkout does not have.',
    fix: '`install -e` writes it for setuptools-scm, hatch-vcs, pdm and setuptools-git-versioning; for another backend, write the file.',
  },
  NoPackageMetadata: {
    size: 'Small',
    what: 'The code asks importlib.metadata for its own distribution, which a checkout on sys.path does not have.',
    fix: '`install -e` for a checkout with a [project] table; one with setup.py only needs it read too.',
  },
  Threads: {
    size: 'Large',
    what: 'A test starts a thread: in Python where Pyodide switches no stacks (Cloudflare), or in JavaScript, where `run_tests` loads node:worker_threads but starts no Worker.',
    fix: 'Workers in the test runner would each need an engine of their own; parallel Python threads need SharedArrayBuffer and a pthreads build of the interpreter.',
  },
  Subprocesses: {
    size: 'Large',
    what: 'A test starts a process the sandbox does not run: multiprocessing or os.fork in Python, or any child_process or cluster call in JavaScript (Python\'s subprocess runs the sandbox\'s own programs).',
    fix: 'Run `node` as a child program of the realm, a further test-runner engine; large.',
  },
  EventLoop: {
    size: 'Medium',
    what: 'A test runs asyncio, whose loop would wait on the host after the program ends, so the sandbox refuses it (DESIGN 7.2).',
    fix: 'Run the loop inside the program where Pyodide switches stacks, as threads do.',
  },
  TimeZoneData: {
    size: 'Small',
    what: 'A test needs the IANA time zone database, which Pyodide ships as the tzdata package and Django\'s test requirements name only for Windows.',
    fix: '`install tzdata`, as an agent would on reading the error.',
  },
  Sockets: {
    size: 'Large',
    what: 'A test opens a socket or a local server (in JavaScript, imports node:http, node:net or the like); the tests in the sandbox have no network.',
    fix: 'An in-sandbox loopback network; large.',
  },
  Signals: {
    size: 'Medium',
    what: 'A test uses signal.alarm, setitimer or another signal, which Emscripten does not deliver.',
    fix: 'Few repositories need it; skip such tests.',
  },
  UnlinkedOpenFile: {
    size: 'Small',
    what: "A file that is open and then unlinked cannot be read back (tempfile.TemporaryFile), so pytest's default fd capture fails; the study passes --capture=sys.",
    fix: 'Keep an unlinked file readable through its open descriptors in the workspace file system.',
  },
  ReadOnlyTmp: {
    size: 'Small',
    what: '/tmp is not writable from Python.',
    fix: 'Mount a writable /tmp, or point TMPDIR at the workspace.',
  },
  Symlinks: {
    size: 'Medium',
    what: 'Python cannot make a link in the workspace: os.symlink fails with "Operation not permitted".',
    fix: 'Links in the workspace file system, or a clear refusal the tests can skip on.',
  },
  TimeLimit: {
    size: 'Small',
    what: 'A run was ended at the 120-second limit of a program, inside a test file.',
    fix: 'A larger process wall limit in the configuration, or a test file split; the study resumes the other files in further runs.',
  },
  MemoryLimit: {
    size: 'Small',
    what: 'A run was ended at the 256 MiB memory limit of a program.',
    fix: 'A larger memory limit in the configuration.',
  },
  OutputLimit: {
    size: 'Small',
    what: 'A run printed more than the output limit.',
    fix: 'A larger output limit, or quieter test output.',
  },
  GitPackLimit: {
    size: 'Small',
    what: '`git_fetch` refused a pack larger than the 10 MB limit, so the agent cannot fetch the repository; the study imported it as a user would.',
    fix: 'A larger git.maxPackBytes in the configuration.',
  },
  ImportLimit: {
    size: 'Small',
    what: 'The checkout is over the import limits of files or bytes.',
    fix: 'Larger project.import limits.',
  },
  OtherTestRunner: {
    size: 'Medium',
    what: "The tests are written for a runner `run_tests` does not have (QUnit, ava, uvu or the repository's own); it has node:test, mocha's, jest's and vitest's interfaces, tape and tap.",
    fix: 'The interface of that runner in the test runner; each is a few hundred lines.',
  },
  NpmPackage: {
    size: 'Medium',
    what: 'A test imports an npm package that `npm_install` (7.6) did not put into node_modules, such as a pnpm workspace\'s own package.',
    fix: "Linking a workspace's own packages into node_modules; `run_tests` resolves packages from node_modules already.",
  },
  NodeBuiltin: {
    size: 'Medium',
    what: 'A test uses a Node built-in, or a function of one, that `run_tests` does not have (node:stream, node:zlib, node:vm, crypto beyond hashes, fs.watch, ...).',
    fix: 'That built-in in the test runner, backed by the workspace where it touches files.',
  },
  NodeGlobal: {
    size: 'Small',
    what: 'A test uses a global the test runner does not have (fetch, Request, ReadableStream, a browser DOM, ...).',
    fix: 'The web APIs in the test runner, or a DOM for browser tests.',
  },
  NodeTestHooks: {
    size: 'Small',
    what: 'A test file uses before/after/beforeEach/afterEach from node:test, which `run_tests` does not support.',
    fix: 'Run the hooks around the tests of their suite in the test runner.',
  },
  NodeTestFeature: {
    size: 'Small',
    what: 'A test uses a feature of its test runner the sandbox lacks (snapshots, fake timers, module mocks, test.extend fixtures, ...).',
    fix: 'Add the feature to the test runner.',
  },
  EsModuleOnly: {
    size: 'Small',
    what: 'ES-module-only syntax (import.meta, top-level await) did not load, or a module with top-level await was required.',
    fix: 'Load ES modules as modules in the test runner.',
  },
  ModuleResolution: {
    size: 'Small',
    what: "A package's exports or imports do not list what is imported, or an import names a directory as a file.",
    fix: 'Look at the import and the package.json it goes through.',
  },
  NeedsBuildStep: {
    size: 'Large',
    what: "The tests import a file the checkout does not have: the package's build output, which needs the repository's build (a bundler or tsc with npm packages).",
    fix: 'The build tools in the sandbox, running on what `npm_install` puts into node_modules.',
  },
  Platform: {
    size: 'None',
    what: 'The interpreter is a WebAssembly build (sys.platform "emscripten"), and a test depends on a real OS feature or checks the platform.',
    fix: 'Usually none: the tests assume a desktop OS.',
  },
  StudyBudget: {
    size: 'None',
    what: "The study's own time budget for one repository ran out before every file ran; not a sandbox limit.",
    fix: 'A longer budget.',
  },
  TestFailure: {
    size: 'None',
    what: 'A test ran and failed, for a reason no rule here names.',
    fix: 'Look at the test.',
  },
};

/** The module a "No module named" message names, if it is one. */
export function missingModule(message: string): string | undefined {
  const match = /No module named '([\w.]+)'/.exec(message);
  return match?.[1];
}

const NODE_GLOBALS = /\b'?(Buffer|process|setTimeout|setInterval|setImmediate|clearTimeout|queueMicrotask|structuredClone|TextEncoder|URL|URLSearchParams|crypto|performance|fetch|global|__dirname|__filename|AbortController|Blob|atob|btoa|Request|Response|Headers|ReadableStream|WritableStream|TransformStream|FormData|File|WebSocket|MessageChannel|BroadcastChannel|navigator|window|document|localStorage|XMLHttpRequest)'? is not defined/;
const RUNNER_GLOBALS = /\b'?(describe|it|test|expect|QUnit|beforeEach|afterEach|beforeAll|afterAll|jest|vi|suite)'? is not defined/;
/** Test runners `run_tests` does not have: a test file importing one is written for another runner. */
const OTHER_RUNNERS = /^(qunit|ava|uvu|jasmine|@vitest\/browser)(\/.*)?$/;
const RUNNER_PACKAGES = /^(vitest|@jest\/globals|jest|tap|tape|qunit|mocha|chai|ava|uvu|@vitest\/.*)$/;
/** What a refused built-in is, by the blocker that names it. */
const PROCESS_MODULES = /^node:(child_process|cluster)$/;
const NETWORK_MODULES = /^node:(net|http|https|http2|dgram|dns|dns\/promises|tls)$/;
/** The features of a test runner that the sandbox's says it lacks. */
const RUNNER_FEATURES = /(Snapshot|snapshot|FakeTimers|fake timers|advanceTimers|runAllTimers|runOnlyPendingTimers|setSystemTime|\b(jest|vi)\.(mock|doMock|unmock|importActual|requireActual|importMock|requireMock|createMockFromModule)|mock\.(module|timers|property)|\.extend\(\)|expect\.poll|setConfig|bench\(\)|inject\(\)|testdir|t\.(before|after)Each|intercept)/;

/**
 * The blocker a failure points to. `modules` are the repository's own
 * top-level modules: one of them missing means the repository's own code
 * did not load.
 */
export function blockerOf(failure: Failure, modules: readonly string[]): BlockerId {
  const message = failure.message;
  if (/study budget/.test(message)) return 'StudyBudget';
  if (/exceeded its time limit|KeyboardInterrupt/.test(message)) return 'TimeLimit';
  if (/exceeded its memory limit|MemoryError|out of memory/i.test(message)) return 'MemoryLimit';
  if (/exceeded its output limit|output limit/.test(message)) return 'OutputLimit';
  if (/remote's answer is larger than the limit/.test(message)) return 'GitPackLimit';
  if (/over the import limit|too many files|more than \d+ files|more than \d+ bytes/.test(message)) return 'ImportLimit';

  // JavaScript, from run_tests.
  const refused = /cannot import "(node:[^"]+)" in the sandbox: /.exec(message);
  if (refused !== null) {
    const specifier = refused[1] ?? '';
    if (PROCESS_MODULES.test(specifier)) return 'Subprocesses';
    if (NETWORK_MODULES.test(specifier)) return 'Sockets';
    if (specifier === 'node:worker_threads') return 'Threads';
    return 'NodeBuiltin';
  }
  if (/ is not available in the sandbox: the sandbox has no processes/.test(message)) return 'Subprocesses';
  if (/ is not available in the sandbox: the sandbox has no threads/.test(message)) return 'Threads';
  if (/ is not available in the sandbox: /.test(message)) return RUNNER_FEATURES.test(message) ? 'NodeTestFeature' : 'NodeBuiltin';
  if (/ERR_REQUIRE_ASYNC_MODULE|has top-level await; import it instead/.test(message)) return 'EsModuleOnly';
  const notInstalled = /cannot import "([^"]+)" from [^ ]+: there is no node_modules\//.exec(message);
  if (notInstalled !== null) return OTHER_RUNNERS.test(notInstalled[1] ?? '') ? 'OtherTestRunner' : 'NpmPackage';
  if (/cannot import "[^"]+" from [^ ]+: the package at [^ ]+ does not export|does not define it in "imports"/.test(message)) return 'ModuleResolution';
  if (/hooks of node:test are not supported/.test(message)) return 'NodeTestHooks';
  if (/(subtests|async body|registered further tests|mock).* not supported in the sandbox|done callback also returned/.test(message)) return 'NodeTestFeature';
  if (/import\.meta|top-level 'await'|await is only valid|Cannot use import statement outside a module/.test(message)) return 'EsModuleOnly';
  // An .mjs file stays an ES module through transpileModule, so its import statements reach the engine as they are.
  if (/\.m[jt]s$/.test(failure.where) && /^SyntaxError: expecting '\('/.test(message)) return 'EsModuleOnly';
  const imported = /cannot import "([^"]+)" in the sandbox/.exec(message);
  if (imported !== null) {
    const specifier = imported[1] ?? '';
    if (specifier.startsWith('node:')) return 'NodeBuiltin';
    if (RUNNER_PACKAGES.test(specifier)) return 'OtherTestRunner';
    return /^(fs|path|os|util|events|child_process|url|crypto|stream|assert|buffer|process|vm|module|http|https|zlib|tty|worker_threads)(\/.*)?$/.test(specifier) ? 'NodeBuiltin' : 'NpmPackage';
  }
  // The runner follows Node's resolution, so a file it cannot find is one the checkout does not have: the build writes it.
  if (/cannot import \/.*\/(lib|dist|build)\/[^ ]+: |package\.json main \/[^ ]* is not there|cannot import \/[^ ]*: it is not there(?!, or not readable)/.test(message)) return 'NeedsBuildStep';
  // Results gathered before the runner followed Node's resolution say only that a missing extension or index was not there.
  if (/cannot import \/[^ ]*: it is not a file|cannot import \/[^ ]*(\/[^./ ]+|\.json|\.js): it is not there, or not readable/.test(message)) return 'ModuleResolution';
  if (RUNNER_GLOBALS.test(message)) return 'OtherTestRunner';
  if (NODE_GLOBALS.test(message)) return 'NodeGlobal';

  // Python.
  if (/can't start new thread|cannot start new thread|start_new_thread|RuntimeError: can't create new thread/.test(message)) return 'Threads';
  if (/does not support processes|Errno 138|_posixsubprocess|os\.fork|spawn|multiprocessing/.test(message)) return 'Subprocesses';
  if (/the sandbox runs no event loop/.test(message)) return 'EventLoop';
  if (/ZoneInfoNotFoundError|No time zone found with key/.test(message)) return 'TimeZoneData';
  if (/socket|Errno 50|Errno 23\b|getaddrinfo|ConnectionRefused|Network is unreachable|Address family not supported|Errno 97/i.test(message)) return 'Sockets';
  if (/\bsignal\b|alarm|setitimer|SIGALRM|SIGINT/.test(message)) return 'Signals';
  if (/fixture '[\w-]+' not found|FixtureLookupError|unrecognized arguments: --|required plugins|Unknown config option|PytestUnknownMarkWarning/.test(message)) return 'PytestPluginMissing';
  if (/PackageNotFoundError|No package metadata was found/.test(message)) return 'NoPackageMetadata';
  if (/is a required dependency|Failed to import filter module/.test(message)) return 'PackageNotInLock';
  const unbuilt = /cannot import name '\w+' from '([\w.]+)' \(unknown location\)/.exec(message);
  if (unbuilt !== null && modules.includes((unbuilt[1] ?? '').split('.')[0] ?? '')) return 'NeedsCompile';
  const module = missingModule(message);
  if (module !== undefined) {
    const parts = module.split('.');
    const last = parts[parts.length - 1] ?? '';
    if (/version/.test(last) && parts.length > 1) return 'GeneratedVersionFile';
    if (modules.includes(parts[0] ?? '')) return 'NeedsCompile';
    return 'PackageNotInLock';
  }
  if (/C extension: .* not built|partially initialized module .*_libs|_speedups|cannot import name '\w+' from partially initialized/.test(message)) return 'NeedsCompile';
  if (/Operation not permitted: '[^']*' -> '/.test(message)) return 'Symlinks';
  if (/PermissionError.*'\/tmp|\[Errno 2\] .*'\/tmp|Errno 63/.test(message)) return 'ReadOnlyTmp';
  if (/\[Errno 44\] No such file or directory$/.test(message)) return 'UnlinkedOpenFile';
  if (/emscripten|not supported on this platform|unsupported platform|Function not implemented|Errno 52|\[Errno 58\]|Not supported|locale\.Error|unsupported locale/i.test(message)) return 'Platform';
  return 'TestFailure';
}

/** Failures grouped by blocker, the largest first; ties by name, so the order is stable. */
export function summarise(failures: readonly Failure[], modules: readonly string[]): readonly Blocked[] {
  const groups = new Map<BlockerId, { count: number; example: string }>();
  for (const failure of failures) {
    const blocker = blockerOf(failure, modules);
    const group = groups.get(blocker);
    if (group === undefined) groups.set(blocker, { count: 1, example: `${failure.where}: ${failure.message}` });
    else group.count += 1;
  }
  return [...groups.entries()]
    .map(([blocker, group]) => ({ blocker, count: group.count, example: group.example.slice(0, 300) }))
    .sort((a, b) => b.count - a.count || (a.blocker < b.blocker ? -1 : a.blocker > b.blocker ? 1 : 0));
}

/** The top-level modules a repository provides itself. */
export function modulesOf(suite: Suite): readonly string[] {
  return suite.kind === 'NodeTest' ? [] : suite.modules;
}

/** A repository's blockers: how it was brought in, then its tests'. */
export function blockersOf(bringIn: BringIn, failures: readonly Failure[], modules: readonly string[]): readonly Blocked[] {
  const fetched = bringIn.kind === 'GitFetch' ? [] : summarise([{ scope: 'Run', where: 'git_fetch', message: bringIn.gitFetch }], []);
  return [...fetched, ...summarise(failures, modules)];
}

/** A result with its blockers worked out again from its failures, so that a change to the rules applies to results already gathered. */
export function reclassified(result: RepositoryResult, suite: Suite): RepositoryResult {
  const modules = modulesOf(suite);
  const whatIf = result.whatIf.kind === 'Run' ? { ...result.whatIf, blockers: blockersOf(result.bringIn, result.whatIf.pass.failures, modules) } : result.whatIf;
  return { ...result, blockers: blockersOf(result.bringIn, result.pass.failures, modules), whatIf };
}

/** Tests that ran to an outcome. */
export function ran(counts: Counts): number {
  return counts.passed + counts.failed + counts.errors + counts.skipped + counts.xfailed + counts.xpassed;
}

/**
 * Works: every file loaded and ran to the end, and no test failed or erred.
 * Partial: some tests passed. Blocked: none did.
 */
export function outcomeOf(counts: Counts): Outcome {
  if (counts.passed === 0) return 'Blocked';
  const clean = counts.filesBroken === 0 && counts.filesUnrun === 0 && counts.failed === 0 && counts.errors === 0;
  return clean ? 'Works' : 'Partial';
}

/** The share of tests that passed, of those that ran and were not skipped, in percent, rounded down. */
export function passRate(counts: Counts): number {
  const decided = counts.passed + counts.failed + counts.errors + counts.xpassed;
  return decided === 0 ? 0 : Math.floor((100 * (counts.passed + counts.xpassed)) / decided);
}

export interface RankedBlocker {
  readonly blocker: BlockerId;
  readonly info: BlockerInfo;
  /** Repositories it stops at least one test, file or step of. */
  readonly repositories: readonly string[];
  /** Repositories where it is the largest blocker. */
  readonly first: readonly string[];
  /** Tests, files and steps it stopped, summed. */
  readonly count: number;
}

/** The blockers that are about the sandbox, not the tests or the study. */
export function isSandboxBlocker(blocker: BlockerId): boolean {
  return blocker !== 'TestFailure' && blocker !== 'StudyBudget';
}

/** The blockers, by how many repositories each stops something in, then by how many it is the largest blocker of. */
export function rankBlockers(results: readonly RepositoryResult[]): readonly RankedBlocker[] {
  const ranked = new Map<BlockerId, { repositories: string[]; first: string[]; count: number }>();
  for (const result of results) {
    const blockers = result.blockers;
    const largest = blockers.find((blocked) => isSandboxBlocker(blocked.blocker));
    for (const blocked of blockers) {
      const entry = ranked.get(blocked.blocker) ?? { repositories: [], first: [], count: 0 };
      entry.repositories.push(result.name);
      if (largest !== undefined && largest.blocker === blocked.blocker) entry.first.push(result.name);
      entry.count += blocked.count;
      ranked.set(blocked.blocker, entry);
    }
  }
  return [...ranked.entries()]
    .map(([blocker, entry]) => ({ blocker, info: BLOCKERS[blocker], repositories: entry.repositories, first: entry.first, count: entry.count }))
    .sort(
      (a, b) =>
        b.repositories.length - a.repositories.length ||
        b.first.length - a.first.length ||
        b.count - a.count ||
        (a.blocker < b.blocker ? -1 : a.blocker > b.blocker ? 1 : 0),
    );
}

/** Python requirement lines from a wheel's METADATA that apply to CPython 3.14 on any platform, without extras, by name. */
export function requiredDistributions(metadata: string): readonly string[] {
  const names: string[] = [];
  for (const line of metadata.split('\n')) {
    const match = /^Requires-Dist:\s*([A-Za-z0-9][A-Za-z0-9._-]*)([^;]*)(?:;(.*))?$/.exec(line.trim());
    if (match === null) continue;
    const marker = match[3] ?? '';
    if (/extra\s*==/.test(marker)) continue;
    if (/python_version\s*<|python_full_version\s*<|sys_platform\s*==\s*["']win32|platform_system\s*==\s*["']Windows|implementation_name\s*==\s*["']pypy|platform_python_implementation\s*==\s*["']PyPy/.test(marker)) continue;
    names.push(match[1] ?? '');
  }
  return names;
}
