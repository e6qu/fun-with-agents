# How much real code the sandbox can work on

Fifty popular open-source repositories, each pinned to a commit, were brought into the sandbox and their tests were run the way the agent would run them: with the agent's own tools, in the realm, on the Node host, with no model. **Eight of the fifty now run their whole suite with nothing failing: itsdangerous, attrs, tomli, packaging, arrow, simplejson, msgpack-python and uuid. Twenty-eight run partly and fourteen are blocked.** In the first run, on the morning of 2026-12-11, the numbers were 3, 18 and 29 (uuid was added after the first rerun). Two changes made the difference, and the repositories they concern were run again after each:

- **Python:** `install` now takes pure-Python wheels from a configured package index through the egress proxy, and `install -e` installs a checkout (see [Python, after the first run](#python-after-the-first-run)). 105,308 Python tests passed, up from 42,590, 99.7% of those that ran to a result. No repository is blocked by a missing distribution any more; what the what-if pass supplied in the first run, the agent's own `install` now does, except wheels that have no pure-Python build (watchdog, brotlicffi, greenlet).
- **JavaScript and TypeScript:** `run_tests` now resolves modules as Node does and has Node's common built-ins and the mocha, jest, vitest, tape and tap interfaces, and `npm_install` puts a repository's packages into `node_modules` (see [The test runner after the first run](#the-test-runner-after-the-first-run) and [npm install](#npm-install)). 14 of the 18 run at least partly, passing 4,479 tests, 98% of those that ran to a result. In the first run only 2 ran, passing 44 tests.

What still stops something, by how many repositories:

1. **Subprocesses** (14): 8 Python repositories, and 6 JavaScript ones whose files import `node:child_process`. Large fix. commander's 104 test files all import it, so none loads.
2. **Threads** (11): Python repositories, and zod and prettier, which import `node:worker_threads` in one file each. Large fix.
3. **Build output** (5): marked, js-yaml, acorn, dayjs and validator.js test the files their build writes. Large fix: the build tools in the sandbox, running on what `npm_install` installs.
4. **pytest plugins** (5) that the test requirements do not name (pytest-cov, pytest-benchmark) or that cannot be installed (pytest-httpbin needs brotlicffi).
5. **Node built-ins and runner features not there yet** (4 each): `node:stream`, `node:vm`, `node:v8`; snapshot files, fake timers and `vi.setConfig`. **Extensions to compile** (4).

The tables and `results.json` hold the latest run of each repository. The sections below describe the method and the first run, and then what changed.

## What was done

**The repositories** are listed in [`packages/evals/evals/reach/repositories.json`](../packages/evals/evals/reach/repositories.json), each with its full commit id and the command its CI runs. The commits were the default-branch heads on 2026-12-11. There are four groups:

- 24 pure-Python libraries (pytest or unittest);
- 3 with native code: ultrajson and shapely are C extensions, and numpy-financial needs numpy;
- 7 larger ones: networkx, sympy, httpx, django, pandas, prettier and axios;
- 16 JavaScript and TypeScript libraries.

**The driver** ([`packages/evals/evals/src/reach/`](../packages/evals/evals/src/reach/)) opens one session per repository with `openNodeSession`, as `fwa` does. A steering model provider then makes the tool calls an agent would make, and only those: `git_fetch`, `glob`, `install`, `npm_install`, `run_python` and `run_tests`. Nothing runs repository code on the host. For each repository it does the following:

1. **Brings the repository in** with `git_fetch` of the pinned commit over HTTPS through the egress proxy, into `/workspace/repo`. When `git_fetch` refuses, the host clones the commit and imports the checkout as a user's project is imported (`fwa import`'s path: `scanDirectory`, then `project.importFiles`), and the refusal is recorded as a blocker.
2. **Installs** what the tests need.
   - Python: the test requirements that the lock has, with one `install` call; the rest are recorded as not installable. When a run reports a missing module that the lock does provide (pytest's own `packaging`, for one), it installs that and runs again, as an agent would.
   - JavaScript: the repository's npm dependencies, with one `npm_install` call on `/workspace/repo`, from registry.npmjs.org through the egress proxy. Packages it names as native addons are recorded as not installable.
3. **Runs the tests**:
   - pytest goes through `run_python` (`pytest.main([...])`). A small plugin writes a JSON summary to the workspace as it goes: tests by outcome, files that would not collect, and the test running when the run was ended. When the 120-second limit ends a run, the next run takes the files that had not started. A run that makes no progress is retried on fewer files. A file that still makes none is recorded as not run, with the sandbox's reason.
   - Django's own runner goes through `run_python`, label by label.
   - JavaScript test files go through `run_tests`, ten files a call.
4. **Classifies** each failure by its message into a blocker ([`pure/classify.ts`](../packages/evals/evals/src/reach/pure/classify.ts)). A message no rule knows counts as an ordinary test failure.
5. For Python repositories with missing distributions, runs **a what-if pass**. The host fetches the missing distributions' pure-Python wheels (`py3-none-any`) from PyPI with their sha256 checked, and also those wheels' own requirements. It unpacks them into a directory, imports that into the workspace and puts it on `sys.path`. Then the tests run again, for up to three rounds of newly missing modules. This shows what `install` from PyPI would unlock. The agent cannot do it today.

**Outcomes:**

- **Works**: every test file loaded and ran to the end, and no test failed or erred (skips are allowed).
- **Partial**: some tests passed.
- **Blocked**: none did.

Counts are pytest's (or `run_tests`'s) own, so a parametrised case is one test. "Pass rate" is passed over passed, failed and erred.

**Time** is wall time for the whole repository, both passes. **Peak memory** is the largest resident set (VmHWM) among the processes the study started, mostly the realm, sampled every 2 seconds from `/proc`.

**The study's configuration** is the example configuration with two changes:

- **github.com is allowed for GET and POST**, as `git_fetch` needs.
- **The turn and session bounds and the loop checks are raised.** Those limit a model, and the study's long runs of the same tool call would trip them; they are not limits of the sandbox.

What the sandbox itself allows is unchanged:

- per program: 120 s, 256 MiB, 200 KB of output;
- `git_fetch`: packs up to 10 MB, depth 1.

**Two settings were chosen to get past known faults**, and the faults are counted as blockers:

- pytest runs with `--capture=sys`, because its default fd capture fails in the sandbox (see UnlinkedOpenFile);
- `-p no:cacheprovider`.

When pytest refused the repository's own `addopts` (coverage flags with no pytest-cov, or a `timeout` option with no pytest-timeout), the run was repeated without them, and the refusal was counted as PytestPluginMissing.

**The whole study ran on 2026-12-11, from 13:10 to 14:01 UTC.** It ran one repository at a time on a shared four-core machine, under Node 26.15.0, Pyodide 314.0.8 and Python 3.14.2, at commit 8da71ee plus this change. Five repositories were rerun after fixes to the driver: networkx after a fix to reading long `glob` results, pyparsing after a fix to the what-if pass's map from module to distribution, tqdm and toolz after a fix to the what-if pass's handling of standard-library modules, and js-yaml after the `.mjs` fix below. The time per repository was 5 s to 6 min 18 s, 37 minutes in all.

**The 18 JavaScript repositories were run again from 17:50 to 18:07 UTC**, after the changes to `run_tests` below and with `npm_install` before their tests, at commit b91e14b plus this change, on the same machine with other jobs running. dayjs was run once more at 18:12, after a fix its tests showed (`jest.genMockFunction`, below). The time per JavaScript repository, with its install, was 16 s to 4 min 22 s.

## The repositories

Grouped by outcome. "Blockers" names what stopped tests, files or runs, with how many. "Other failures" are failures no rule matched: the test ran and failed for a reason of its own, or for a sandbox reason the study could not name. The last column is the what-if pass. Each repository's commit, what was installed and not, and the exact command are in the setup table of [`reach/tables.md`](../packages/evals/evals/reach/tables.md).

| Repository | Kind | Outcome | Tests | Pass rate | Files | Time | Peak memory | Blockers (tests or files stopped) | With PyPI wheels supplied (what-if) |
|---|---|---|---|---|---|---|---|---|---|
| pallets/itsdangerous | PurePython | **Works** | 297 passed | 100% | 5 | 11 s | 333 MiB |  |  |
| python-attrs/attrs | PurePython | **Works** | 1427 passed, 6 skipped | 100% | 25 | 34 s | 474 MiB |  |  |
| hukkin/tomli | PurePython | **Works** | 17 passed, 1 skipped | 100% | 3 | 9 s | 389 MiB |  |  |
| pypa/packaging | PurePython | **Works** | 64210 passed, 1 skipped | 100% | 18 | 81 s | 595 MiB |  |  |
| arrow-py/arrow | PurePython | **Works** | 1902 passed | 100% | 7 | 20 s | 459 MiB | PytestPluginMissing (1) |  |
| simplejson/simplejson | PurePython | **Works** | 569 passed, 54 skipped | 100% | 34 | 9 s | 334 MiB |  |  |
| msgpack/msgpack-python | PurePython | **Works** | 176 passed, 4 skipped | 100% | 17 | 11 s | 346 MiB |  |  |
| uuidjs/uuid | JavaScript | **Works** | 83 passed | 100% | 10 | 21 s | 392 MiB |  |  |
| more-itertools/more-itertools | PurePython | **Partial** | 770 passed, 9 failed | 98% | 2 | 32 s | 405 MiB | Threads (9) |  |
| pallets/click | PurePython | **Partial** | 2521 passed, 34 failed, 28 skipped | 98% | 43, 10 unrun | 41 s | 429 MiB | UnlinkedOpenFile (18); Subprocesses (5); Threads (4); Platform (1); other failures (16) |  |
| pallets/flask | PurePython | **Partial** | 478 passed, 16 failed | 96% | 22 | 15 s | 356 MiB | Threads (1); other failures (15) |  |
| psf/requests | PurePython | **Partial** | 382 passed, 32 failed, 205 errors, 16 skipped | 61% | 9 | 25 s | 432 MiB | PytestPluginMissing (205); Threads (25); other failures (7) | Blocked: 0 passed (6 supplied; no pure wheel: brotlicffi, greenlet) |
| pyparsing/pyparsing | PurePython | **Partial** | 179 passed, 1 failed, 27 skipped | 99% | 9, 1 unrun | 303 s | 696 MiB | MemoryLimit (1); other failures (1) |  |
| andialbrecht/sqlparse | PurePython | **Partial** | 539 passed, 3 failed, 2 skipped, 1 xpassed | 99% | 10, 4 unrun | 19 s | 419 MiB | Subprocesses (3); other failures (4) |  |
| pytoolz/toolz | PurePython | **Partial** | 191 passed, 2 failed | 98% | 15 | 9 s | 347 MiB | Subprocesses (1); other failures (1) |  |
| benjaminp/six | PurePython | **Partial** | 180 passed, 1 failed, 17 skipped | 99% | 1 | 8 s | 310 MiB | Subprocesses (1) |  |
| kjd/idna | PurePython | **Partial** | 6472 passed, 4 failed, 1 skipped | 99% | 10 | 37 s | 478 MiB | Subprocesses (3); Threads (1) |  |
| tkem/cachetools | PurePython | **Partial** | 500 passed, 20 failed | 96% | 12 | 9 s | 317 MiB | Threads (20) |  |
| chardet/chardet | PurePython | **Partial** | 3252 passed, 20 failed, 4 skipped | 99% | 58, 1 broken | 48 s | 493 MiB | Subprocesses (17); Threads (3); Symlinks (1) |  |
| python-jsonschema/jsonschema | PurePython | **Partial** | 7677 passed, 5 failed, 847 skipped | 99% | 8 | 25 s | 379 MiB | Subprocesses (3); Threads (1); other failures (1) |  |
| python-humanize/humanize | PurePython | **Partial** | 732 passed, 15 errors, 147 skipped | 97% | 6 | 11 s | 353 MiB | PytestPluginMissing (15) |  |
| networkx/networkx | Larger | **Partial** | 9194 passed, 1 failed, 816 skipped | 99% | 261 | 357 s | 681 MiB | Threads (1) |  |
| sympy/sympy | Larger | **Partial** | 3643 passed, 217 skipped | 100% | 625, 468 unrun | 1289 s | 718 MiB | StudyBudget (467); TimeLimit (1) |  |
| ai/nanoid | JavaScript | **Partial** | 75 passed, 2 failed | 97% | 4, 1 broken | 16 s | 329 MiB | Subprocesses (1); other failures (2) |  |
| chalk/chalk | JavaScript | **Partial** | 42 passed | 100% | 6, 2 broken | 26 s | 335 MiB | Subprocesses (2) |  |
| nodeca/js-yaml | JavaScript | **Partial** | 19 passed, 4 failed | 82% | 32, 28 broken | 23 s | 352 MiB | NeedsBuildStep (32) |  |
| npm/node-semver | JavaScript | **Partial** | 132 passed | 100% | 54, 2 broken | 53 s | 395 MiB | Subprocesses (2) |  |
| ramda/ramda | JavaScript | **Partial** | 1244 passed, 9 failed | 99% | 272, 3 broken | 262 s | 568 MiB | NodeBuiltin (1); Subprocesses (1); other failures (10) |  |
| date-fns/date-fns | JavaScript | **Partial** | 322 passed, 9 failed, 5 skipped | 97% | 253, 195 broken | 62 s | 384 MiB | NpmPackage (195); NodeTestFeature (8); other failures (1) |  |
| colinhacks/zod | JavaScript | **Partial** | 1555 passed, 6 failed | 99% | 91, 3 broken | 221 s | 687 MiB | NodeBuiltin (3); NodeGlobal (3); MemoryLimit (1); Threads (1); other failures (1) |  |
| immerjs/immer | JavaScript | **Partial** | 312 passed, 14 failed, 8 skipped | 95% | 29, 3 broken | 63 s | 467 MiB | NodeTestFeature (17) |  |
| iamkun/dayjs | JavaScript | **Partial** | 296 passed, 2 failed | 99% | 93, 58 broken | 51 s | 551 MiB | NeedsBuildStep (57); other failures (3) |  |
| ljharb/qs | JavaScript | **Partial** | 7 passed, 1 failed | 87% | 4, 2 broken | 19 s | 333 MiB | GitPackLimit (1); NodeBuiltin (2); other failures (1) |  |
| validatorjs/validator.js | JavaScript | **Partial** | 56 passed | 100% | 15, 3 broken | 23 s | 325 MiB | NeedsBuildStep (3) |  |
| prettier/prettier | Larger | **Partial** | 132 passed, 23 failed | 85% | 23, 4 broken | 94 s | 439 MiB | NodeTestFeature (3); Threads (1); other failures (23) |  |
| axios/axios | Larger | **Partial** | 204 passed, 3 failed | 98% | 16, 11 broken | 27 s | 336 MiB | NodeBuiltin (8); NodeTestFeature (2); Sockets (2); NodeGlobal (1) |  |
| pallets/jinja | PurePython | **Blocked** | 0 passed | 0% | 1, 1 unrun | 10 s | 317 MiB | Platform (2) |  |
| pallets/werkzeug | PurePython | **Blocked** | 0 passed | 0% | 1, 1 unrun | 11 s | 370 MiB | Sockets (2) |  |
| dateutil/dateutil | PurePython | **Blocked** | 0 passed | 0% | 1, 1 unrun | 15 s | 333 MiB | PytestPluginMissing (2) |  |
| tqdm/tqdm | PurePython | **Blocked** | 0 passed | 0% | 1, 1 unrun | 18 s | 363 MiB | Signals (2); PytestPluginMissing (1); other failures (1) | Blocked: 0 passed (0 supplied) |
| ultrajson/ultrajson | NativePython | **Blocked** | 0 passed | 0% | 1, 1 broken | 10 s | 314 MiB | NeedsCompile (1) |  |
| numpy/numpy-financial | NativePython | **Blocked** | 0 passed | 0% | 1, 1 broken | 11 s | 332 MiB | NeedsCompile (1) |  |
| shapely/shapely | NativePython | **Blocked** | 0 passed | 0% | 1, 1 unrun | 8 s | 327 MiB | NeedsCompile (2) |  |
| encode/httpx | Larger | **Blocked** | 0 passed | 0% | 1, 1 unrun | 19 s | 352 MiB | Platform (2) |  |
| django/django | Larger | **Blocked** | 0 passed | 0% | 214, 214 unrun | 43 s | 325 MiB | GitPackLimit (1); Subprocesses (4) |  |
| pandas-dev/pandas | Larger | **Blocked** | 0 passed | 0% | 1, 1 unrun | 32 s | 324 MiB | GitPackLimit (1); NeedsCompile (2) |  |
| markedjs/marked | JavaScript | **Blocked** | 0 passed | 0% | 6, 6 broken | 22 s | 378 MiB | NeedsBuildStep (6) |  |
| tj/commander.js | JavaScript | **Blocked** | 0 passed | 0% | 104, 104 broken | 35 s | 573 MiB | Subprocesses (104) |  |
| acornjs/acorn | JavaScript | **Blocked** | 0 passed | 0% | 1, 1 broken | 17 s | 357 MiB | NeedsBuildStep (1) |  |
| jashkenas/underscore | JavaScript | **Blocked** | 0 passed | 0% | 10, 8 broken | 17 s | 328 MiB | OtherTestRunner (8) |  |

Notes on single repositories:

- **click**: `tests/test_utils/test_echo_via_pager.py` ends the interpreter with an `EACCES` from Pyodide's file system; the cause was not found. In the first run, the next runs then reported `the interpreter failed: [object Object]`; the realm now says what was thrown, also when it is not an Error.
- **requests**: its 205 errors are the `httpbin` fixture from pytest-httpbin, which needs brotlicffi and greenlet; neither has a pure-Python wheel.
- **tqdm**: in the first run, 14 of its 22 failures were `TypeError: 'NoneType' object does not support the context manager protocol` in `thread_map` (tqdm's lock is None when `multiprocessing` cannot make one). Now that `install` brings pytest-timeout, which tqdm's configuration uses, pytest stops at start on `signal.setitimer`, so it is blocked.
- **pyparsing**: `tests/test_unit.py` (about 2,000 tests) runs into the 256 MiB limit. In the first run it finished in a run of its own (2,172 passed). In the rerun it did not, and was recorded as not run. Memory near the limit makes this repository vary between runs.
- **networkx**: collecting the whole package takes more than 120 s. It ran at 9,194 passed, 1 failed in 10 runs of 1 to 68 files, one of which met the memory limit and was split.
- **django**: `git_fetch` refused its pack (over 10 MB), and the checkout was imported (7,107 files). Its test runner then fails before any test: `django.utils.version.get_git_changeset` runs `git log` with `subprocess.run`, and the sandbox has no processes. That counts as Subprocesses. After three labels failed the same way, the other 211 were not tried.
- **sympy** and **numpy-financial** need hypothesis, which in late 2026 publishes compiled wheels only, among them `cp314-pyemscripten_2026_0_wasm32`, the sandbox's own platform. `install` takes that wheel. sympy now runs 3,643 tests, with 468 files not reached in the study's time budget.
- **shapely** and **pandas** import their own unbuilt C extensions (`shapely.lib`, `pandas._libs.pandas_parser`), and **ultrajson** is all C.
- **qs**: `git_fetch` refused a 55-file repository: the one commit's pack is 11 MB, mostly images in `logos/`. From the imported checkout, 7 tests pass; 2 files import `node:stream`, and 1 test fails with `class constructors must be invoked with 'new'`.
- **js-yaml**: 19 tests pass. Its other files import the package by its own name, and its `exports` point into `dist/`, which the build writes.
- **commander**: every test file imports `node:child_process` through a shared helper, so none loads. In a trial where `child_process` failed when called rather than when imported, 1,321 of its tests passed and 36 failed, 33 of them for want of `spawn`, `execFile` or `spawnSync`. The runner refuses it at import, as decided, so the study counts 0.
- **ramda**: 1,244 tests pass, with `sanctuary` and `fast-check` installed. Its 9 failures and one broken file need its Babel transform, which turns `export default` into `module.exports`; its tests `require` ES-module sources and call the result. One file imports `node:child_process` and one `node:vm`.
- **zod**: 1,555 tests pass. It imports its own source through the `@zod/source` condition that its `tsconfig.json` names in `customConditions`. Of its 6 failures, 3 need web globals (`File`, `Request`), 1 a sha384 hash, 1 hits the 256 MiB limit in a regular expression over 14 MB of base64, and 1 is the engine's own `JSON.parse` error message in an inline snapshot. 2 files import `node:v8` and 1 `node:worker_threads`.
- **nanoid**: its 2 failures are the engine's message for a negative typed-array length (`invalid array index`, where V8 says `Invalid typed array length`).
- **underscore** is written for QUnit, which `run_tests` does not have.
- **dayjs**: 296 tests pass. 57 of its files import the package's root, whose `main` is the built `dayjs.min.js`, and 1 needs `Intl`. Its suite is pinned to jest 22 and calls `jest.genMockFunction()`, the old name of `jest.fn()`; the runner now has it, which took dayjs from 269 passing and 20 failing to 296 and 2.
- **prettier**: 132 tests pass. 20 of its 23 failures have one cause: its `InvalidDocError` builds its message with `Intl.ListFormat`, and the engine has no `Intl`, so the test's `toThrow(InvalidDocError)` sees a ReferenceError. 3 use snapshot files. Of its 4 broken files, 2 call `realpath` on `os.tmpdir()`, which is `/tmp`, and the workspace has no `/tmp`; 1 imports `node:worker_threads`; and 1 needs a native addon.
- **date-fns**: 322 tests pass. 195 files import `@date-fns/tz` or `@date-fns/utc`, packages of its own pnpm workspace, which `npm_install` does not link.
- **axios**: 204 tests pass. 8 files import `node:stream`, 2 `node:http` and 1 `node:child_process`.

## Blockers, ranked

Ranked by how many repositories each stops at least one test, file or run in, then by how many it is the largest blocker of, in the latest run of each repository. Ordinary test failures and the study's own budget are left out; neither ran out. Fix sizes are rough:

- **Small**: a change in one module, a few days at most.
- **Medium**: a new piece of an existing component.
- **Large**: a new capability of the sandbox.

| # | Blocker | Repositories it stops something in | Largest blocker in | Tests, files or steps stopped | Fix size | What it is | What a fix takes |
|---|---|---|---|---|---|---|---|
| 1 | Subprocesses | 14 | 10 | 148 | Large | A test starts a process (subprocess, multiprocessing, os.fork, node:child_process), which the sandbox does not have. | Run a further interpreter as a child program of the realm; large. |
| 2 | Threads | 11 | 4 | 67 | Large | Python in the sandbox cannot start a thread, and a JavaScript test cannot import node:worker_threads. | Threads in Pyodide need SharedArrayBuffer and a pthreads build of the interpreter; workers in the test runner would each need an engine of their own. |
| 3 | NeedsBuildStep | 5 | 5 | 99 | Large | The tests import a file the checkout does not have: the package's build output, which needs the repository's build (a bundler or tsc with npm packages). | The build tools in the sandbox, running on what `npm_install` puts into node_modules. |
| 4 | PytestPluginMissing | 5 | 4 | 224 | Medium | A fixture or command-line option comes from a pytest plugin that is not installed: the test requirements do not name it, or it cannot be installed. | Install the plugin; when it has no pure-Python wheel, the same as PackageNotInLock. |
| 5 | NodeBuiltin | 4 | 3 | 14 | Medium | A test uses a Node built-in, or a function of one, that `run_tests` does not have (node:stream, node:zlib, node:vm, crypto beyond hashes, fs.watch, ...). | That built-in in the test runner, backed by the workspace where it touches files. |
| 6 | NeedsCompile | 4 | 3 | 6 | Large | The repository's own C, C++ or Cython extension must be compiled before its tests can import it. | A compiler for Emscripten wheels in or beside the sandbox, or prebuilt wheels of the commit under test. |
| 7 | NodeTestFeature | 4 | 2 | 30 | Small | A test uses a feature of its test runner the sandbox lacks (snapshots, fake timers, module mocks, test.extend fixtures, ...). | Add the feature to the test runner. |
| 8 | GitPackLimit | 3 | 3 | 3 | Small | `git_fetch` refused a pack larger than the 10 MB limit, so the agent cannot fetch the repository; the study imported it as a user would. | A larger git.maxPackBytes in the configuration. |
| 9 | Platform | 3 | 2 | 5 | None | The interpreter is a WebAssembly build (sys.platform "emscripten"), and a test depends on a real OS feature or checks the platform. | Usually none: the tests assume a desktop OS. |
| 10 | Sockets | 2 | 1 | 4 | Large | A test opens a socket or a local server (in JavaScript, imports node:http, node:net or the like); the tests in the sandbox have no network. | An in-sandbox loopback network; large. |
| 11 | MemoryLimit | 2 | 1 | 2 | Small | A run was ended at the 256 MiB memory limit of a program. | A larger memory limit in the configuration. |
| 12 | NodeGlobal | 2 | 0 | 4 | Small | A test uses a global the test runner does not have (fetch, Request, ReadableStream, a browser DOM, ...). | The web APIs in the test runner, or a DOM for browser tests. |
| 13 | NpmPackage | 1 | 1 | 195 | Medium | A test imports an npm package that `npm_install` (7.6) did not put into node_modules, such as a pnpm workspace's own package. | Linking a workspace's own packages into node_modules; `run_tests` resolves packages from node_modules already. |
| 14 | UnlinkedOpenFile | 1 | 1 | 18 | Small | A file that is open and then unlinked cannot be read back (tempfile.TemporaryFile), so pytest's default fd capture fails; the study passes --capture=sys. | Keep an unlinked file readable through its open descriptors in the workspace file system. |
| 15 | OtherTestRunner | 1 | 1 | 8 | Medium | The tests are written for a runner `run_tests` does not have (QUnit, ava, uvu or the repository's own); it has node:test, mocha's, jest's and vitest's interfaces, tape and tap. | The interface of that runner in the test runner; each is a few hundred lines. |
| 16 | Signals | 1 | 1 | 2 | Medium | A test uses signal.alarm, setitimer or another signal, which Emscripten does not deliver. | Few repositories need it; skip such tests. |
| 17 | TimeLimit | 1 | 1 | 1 | Small | A run was ended at the 120-second limit of a program, inside a test file. | A larger process wall limit in the configuration, or a test file split; the study resumes the other files in further runs. |
| 18 | Symlinks | 1 | 0 | 1 | Medium | Python cannot make a link in the workspace: os.symlink fails with "Operation not permitted". | Links in the workspace file system, or a clear refusal the tests can skip on. |

Taken together:

- **For Python, `install` from a package index was the fix with the most reach** (it was the top blocker of 9 repositories in the first run), and it is done ([Python, after the first run](#python-after-the-first-run)).
- **The rest of the Python failures are threads and subprocesses.** These are a few tests in each of most partly working repositories (cachetools: 20 threading tests; more-itertools: 9). They are large to fix. A benchmark can deselect them.
- **For JavaScript, the fixes in the test runner are done** (below), and `npm_install` puts the packages in place. What is left is mostly Large: the repositories' builds (5 repositories) and processes (6). The Small and Medium ones left are `node:stream` (axios, qs), runner features (snapshot files and fake timers, in immer, prettier, date-fns and axios), web globals (`File`, `Request`, `Headers`), and linking a pnpm workspace's own packages (date-fns). `Intl` (prettier, dayjs, date-fns) is missing from the engine.

## npm install

`npm_install` (DESIGN 7.6) was added after the first run. In the JavaScript rerun the driver called it as the agent would, once on `/workspace/repo` before `run_tests`, from registry.npmjs.org through the egress proxy, for every JavaScript repository. 17 of the 18 installs succeeded inside the 60-second tool deadline; the 18th, node-semver's, succeeded once a bug was fixed and the repository was run again (below):

| Repository | From | Packages | Unpacked | Not usable | Time | Passed without it | With it |
|---|---|---|---|---|---|---|---|
| ai/nanoid | resolved | 50 | 15.9 MB | | 3.4 s | 75 | 75 |
| markedjs/marked | `package-lock.json` | 500 | 189.5 MB | | 16.7 s | 0 | 0 |
| uuidjs/uuid | `package-lock.json` | 885 | 217.2 MB | @parcel/watcher 2.6.0 | 16.0 s | 83 | 83 |
| tj/commander.js | `package-lock.json` | 215 | 96.9 MB | | 6.2 s | 0 | 0 |
| chalk/chalk | resolved | 427 | 110.0 MB | | 14.4 s | 42 | 42 |
| nodeca/js-yaml | `package-lock.json` | 395 | 95.8 MB | | 7.9 s | 19 | 19 |
| acornjs/acorn | `package-lock.json` | 420 | 81.9 MB | | 8.2 s | 0 | 0 |
| npm/node-semver | resolved | 749 | 219.4 MB | | 24.0 s | 132 | 132 |
| jashkenas/underscore | `package-lock.json` | 1,071 | 84.3 MB | | 11.9 s | 0 | 0 |
| ramda/ramda | `package-lock.json` | 970 | 100.3 MB | | 12.3 s | 1,097 | 1,244 |
| date-fns/date-fns | resolved | 38 | 23.1 MB | | 3.4 s | 322 | 322 |
| colinhacks/zod | resolved | 456 | 261.5 MB | | 26.5 s | 1,381 | 1,555 |
| immerjs/immer | resolved | 1,227 | 302.8 MB | | 38.9 s | 301 | 312 |
| iamkun/dayjs | `package-lock.json` | 1,801 | 243.0 MB | uws 9.14.0 (a native addon) | 23.1 s | 4 | 296 |
| ljharb/qs | resolved | 710 | 66.8 MB | | 12.2 s | 0 | 7 |
| validatorjs/validator.js | resolved | 542 | 48.8 MB | | 9.6 s | 56 | 56 |
| prettier/prettier | resolved | 1,034 | 305.7 MB | @parcel/watcher 2.6.0 (a native addon) | 28.4 s | 11 | 132 |
| axios/axios | `package-lock.json` | 626 | 105.5 MB | | 8.9 s | 130 | 204 |

"Resolved" means the repository has no `package-lock.json` or `npm-shrinkwrap.json`, so the ranges in `package.json` were resolved against the registry. "Passed without it" is the same runner without the install, in a run an hour earlier (dayjs's 4 is before the `jest.genMockFunction` fix).

**node-semver's install stopped** at first after placing 736 of 755 packages: `node_modules/tap/node_modules/balanced-match is already there and was not put there by npm_install`. tap 16 bundles ink, treport and react, and its tarball brings what they need under its own `node_modules`, glob 7 and minimatch 3 among them. tap also needs glob 7 and minimatch 3 itself, and the project's other packages hold the top places with newer ones, so the resolved tree put them inside `node_modules/tap`, where the bundle had already written them. npm keeps the bundle's copy at such a place (arborist's reify unpacks a bundling package first and keeps what its tarball brought in place of what it resolved), and `npm_install` now does too: it left 6 of the 755 (balanced-match, brace-expansion, glob, minimatch, minipass, yallist) as tap's tarball has them and placed `which`, which the bundle lacks. Rerun alone with `pnpm run reach --only npm/node-semver`, the install placed 749 packages in 24.0 s. The tests did not need them: 132 passed, as before, and the 2 files that import `child_process` still cannot load.

**The install added 826 passing tests** in seven repositories, and NpmPackage went from 11 repositories to 1. What it left:

- **date-fns** imports packages of its own pnpm workspace (`@date-fns/tz`, `@date-fns/utc`) in 195 files. The study installs the root `package.json`, and `npm_install` does not link workspace packages.
- **Files that load now meet the next blocker**: `node:stream` in axios and qs, `node:child_process` through execa in chalk, and `Intl` in prettier.

## Fixed in this change

**`run_tests` could not load an `.mjs` or `.mts` file.** TypeScript's `transpileModule` leaves a file with those extensions as an ES module, whatever module kind is asked for. Its `import` statements then reached QuickJS's `new Function` and failed with `SyntaxError: expecting '('`. The runner now names the file `.js` or `.ts` to the compiler, so it is turned into CommonJS like every other file. This is one line in `sandbox/workspace-host/src/realm/test-runner.ts`. The new test in `sandbox/workspace-host/test/test-runner.test.ts` fails without it and passes with it. After the fix, js-yaml went from 32 broken files to 19 passing tests.

## The test runner after the first run

The first run found six blockers in `run_tests` that the test runner could fix. All six are fixed, and the JavaScript repositories were run again:

| Blocker | Repositories, first run | Now | What `run_tests` does now |
|---|---|---|---|
| ModuleResolution | 7 | 0 | Resolves as Node does: extensions, a `.js` import served by its `.ts` source, directories, JSON, the package's own name, `imports`, and `node_modules` up the tree with `exports` (and the conditions a `tsconfig.json` names) and `main`. |
| NodeBuiltin | 9 | 4 | `fs` and `fs/promises` on the workspace, under the caller's path rules; `path`, `url`, `util`, `events`, `buffer`, `assert`, `timers`, `os`, `process`, `module`, `crypto` hashes. `child_process`, `net`, `http` and `worker_threads` fail at import with the reason, counted as Subprocesses, Sockets or Threads. Left: `stream` (axios, qs), `vm` (ramda) and `v8` (zod). |
| OtherTestRunner | 9 | 1 | mocha's, jest's and vitest's globals and imports, `expect` and its matchers, `jest.fn`/`vi.fn` (and jest's older `genMockFunction`), inline snapshots, tape and tap. Only QUnit (underscore) is left. |
| EsModuleOnly | 6 | 0 | `import.meta.url`, `dirname` and `filename`, and top-level await. |
| NodeGlobal | 3 | 2 | `Buffer`, `process`, timers on a virtual clock, `queueMicrotask`, `structuredClone`, `TextEncoder`. The web's `File`, `Request` and `Headers` are left. |
| NodeTestHooks | 1 | 0 | `before`, `after`, `beforeEach` and `afterEach`; an async `describe` body no longer leaks its tests into the next file. |

What fills the gaps they leave: NeedsBuildStep went from 1 repository to 5, because files that now load meet the build output they test. A file the runner cannot find after following Node's resolution is now counted as build output, not as ModuleResolution. NpmPackage went from 8 to 1 with `npm_install` ([npm install](#npm-install)), and NodeTestFeature (snapshot files, fake timers, `vi.setConfig`) is new, at 4.

## Python, after the first run

In the first run, `install` took names from the Pyodide lock only. PackageNotInLock was the top Python blocker (14 repositories), and the what-if pass showed that fetching pure-Python wheels would make itsdangerous and arrow run clean and flask run 477 tests. Now:

- **`install` takes pure-Python wheels from a package index** (`pythonWheels.index` in the configuration: `None`, or the addresses of a simple API and of its files, both reached only under egress rules). The index's sha256 is checked before a wheel is unpacked, and each installed wheel records where it came from. Requirements are resolved greedily, with no backtracking; source distributions are refused.
- **`install -e` installs a checkout**: a dist-info, a `.pth` file, and the version file that setuptools-scm or hatch-vcs would write. This fixes NoPackageMetadata and GeneratedVersionFile.

The 31 Python repositories were rerun with the driver calling these as the agent would:

| Repository | First run | Rerun |
|---|---|---|
| itsdangerous | Partial, 66 | **Works, 297** |
| attrs | Blocked | **Works, 1,427** |
| packaging | Partial, 10,291 (22 files broken) | **Works, 64,210** |
| arrow | Partial, 1,887 | **Works, 1,902** |
| flask | Blocked | Partial, 478 |
| humanize | Blocked | Partial, 732 (15 errors: pytest-benchmark) |
| chardet | Partial, 1,038 (27 files broken) | Partial, 3,252 |
| sympy | Blocked | Partial, 3,643 (468 files not run in the study's time budget) |
| click | Partial, 2,477 | Partial, 2,521 |
| jsonschema, idna, pyparsing | 7,553, 6,455, 167 | 7,677, 6,472, 179 |
| tqdm | Partial, 138 | Blocked: it now installs pytest-timeout, which uses `signal.setitimer` |
| jinja, httpx | Blocked (missing packages) | Blocked: trio raises "unsupported platform" |
| werkzeug | Blocked | Blocked: sockets |
| dateutil | Blocked | Blocked: the pytest-cov mark `no_cover` |

What is left for Python:

- **Packages with no pure-Python wheel:** watchdog, brotlicffi and greenlet. pytest-httpbin needs brotlicffi, so requests still has 205 errors.
- **`install -e` cannot replace an installed package.** When a test dependency pulls in the released version first (hypothesis needs attrs; freezegun needs python-dateutil), the checkout has to go first on `sys.path`, as the study does.
- **A checkout's version from git is `0.1.dev1+g<commit>`**, because `git_fetch` brings no tags, and that can fail a dependency's lower bound.
- Checkouts with only `setup.py`, and pyparsing's version expression, are not handled.
- Threads, subprocesses, signals and sockets, as before.

## Other findings

- **pytest's own `packaging` dependency is missing from the lock's pytest.** A repository with `minversion` in its pytest configuration fails with `No module named 'packaging'` until `install packaging`.
- **pytest's default capture fails**: `tempfile.TemporaryFile` is unlinked once opened, and the workspace file system cannot read an unlinked file back (`[Errno 44]`). `--capture=sys` avoids it. click's `test_capture_fd_os_write` tests show the fault directly (UnlinkedOpenFile).
- **An async `describe` body that the runner refused kept running.** In the runner's own unit test, its late `it` landed in the next file's test and failed it (`a test registered further tests while it ran`). The runner now builds an async suite before the file's tests run, so its tests stay in its file.
- **The driver lost a report when a test printed an object.** It read `run_tests`' report up to the last `}` of the result, which is in the tests' own output when they print one; zod's files then counted as not run. It now reads the report's own line.
- **When the driver was built, three more limits showed:**
  - `/tmp` is not writable from Python;
  - `web_fetch` returns a placeholder instead of a binary body;
  - Python has no network.

  Any of them would stop an agent from getting a wheel by hand.
- **Peak memory per repository** was 300 to 775 MiB, with a median of 383 MiB. Most of it is the realm process with QuickJS and Pyodide loaded. networkx was the largest; of the JavaScript repositories, zod (687 MiB).

## Benchmark candidates

[`packages/evals/evals/reach/candidates.json`](../packages/evals/evals/reach/candidates.json) lists the repositories that work as shipped: `{ "revision": 1, "candidates": [{ "name", "remote", "commit", "command", "tests", "ms" }] }`. `command` is what the study ran, `tests` the tests that ran to a result, and `ms` the time of the test runs. The candidates are:

| Repository | Tests | Test time |
|---|---|---|
| pallets/itsdangerous | 297 | 5 s |
| python-attrs/attrs | 1,433 | 27 s |
| hukkin/tomli | 18 | 4 s |
| pypa/packaging | 64,211 | 75 s |
| arrow-py/arrow | 1,902 | 14 s |
| simplejson/simplejson | 623 | 5 s |
| msgpack/msgpack-python | 180 | 6 s |
| uuidjs/uuid | 83 | 2 s |

In the first run, eleven more passed 95% or more of the tests that ran, with every failure or broken file a named sandbox blocker: more-itertools, toolz, six, cachetools, networkx (1 threading test), idna, jsonschema and chardet, and three that now work (arrow, packaging, itsdangerous). A benchmark that deselects those tests, or supplies those packages, could use them. click, pyparsing and sqlparse are close, but have failures that no rule names. Of the JavaScript repositories, node-semver (132 passed; 2 files import `child_process`), chalk (42 passed; 2 files import `child_process` through execa) and validator.js (56 passed; 3 files need the build) pass every test that runs.

## What was not verified

- **Each repository ran once.** pyparsing shows that a repository near the memory limit can come out differently on another run.
- **The CI expectation is the CI command, not CI's own result for the commit.** The study did not read the repositories' CI runs, so a test that also fails upstream is counted as a failure here.
- **The JavaScript repositories were not given a build.** The sandbox has none, so a file that tests build output is counted as NeedsBuildStep. Files that got past one blocker may hit another.
- **The first run's what-if pass fetched wheels on the host, not in the sandbox.** The Python rerun replaced it with the agent's own `install`.
- **Only the Node host was used.**
- **The JavaScript repositories were all run through `run_tests`, whatever their runner.** It has their interfaces, not the runners themselves, so a runner's configuration file (setup files, globals, aliases) is not read. The repository list records which runner each one's CI uses.
- **The JavaScript rerun shared the machine** with other jobs, so its times and peak memory are higher than on an idle machine.

## Rerunning

```
export PATH=/opt/tools/node/bin:/opt/tools/bin:$PATH FWA_PYODIDE_WHEEL_CACHE=/opt/tools/wheels
pnpm run reach                                  # all 50, about 40 minutes
pnpm run reach --only pallets/click,ai/nanoid   # replace these results, keep the rest
pnpm run reach --resume                         # skip what results.json has; with nothing left, only rewrites the outputs
pnpm run reach --budget-minutes 10 --no-what-if
```

It needs the network (github.com, PyPI and files.pythonhosted.org, the Pyodide CDN and registry.npmjs.org), so it is not part of `pnpm test`. It writes `results.json`, `candidates.json` and `tables.md` next to the repository list. Blockers are worked out again from the recorded failures each time the files are written, so a change to the rules applies without a rerun. The pure parts (classification, the readers of pytest's and unittest's output, the tables) are tested in `packages/evals/evals/test/reach-classify.test.ts`.
