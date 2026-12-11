# How much real code the sandbox can work on

Fifty popular open-source repositories, each pinned to a commit, were brought into the sandbox and their tests were run the way the agent would run them: with the agent's own tools, in the realm, on the Node host, with no model. **Three of the fifty ran their whole suite with nothing failing: tomli, simplejson and msgpack-python. Eighteen ran partly and twenty-nine were blocked.** The split follows the language. Of the 24 pure-Python libraries, 18 ran at least partly, and 16 of those passed 95% or more of the tests that ran: 42,590 Python tests passed in all, 99% of those that ran to a result. Of the 18 JavaScript and TypeScript repositories, 2 ran at all, passing 44 tests between them. `run_tests` runs `node:test` files with relative imports only, and real JavaScript test suites import npm packages, Node built-ins and other test runners.

The blockers, by how many repositories each stops something in:

1. **A Python distribution that is not in the Pyodide lock** (14 repositories). `install` takes lock names only, so freezegun, hypothesis, trio, werkzeug and pytest plugins such as pytest-mock and pytest-httpbin cannot be had. Medium fix: let `install` take wheels from PyPI through the egress proxy.
2. **JavaScript tests written for another runner** (9): vitest, jest, mocha, tap, tape, QUnit. Medium fix: shims in the test runner.
3. **Node built-ins** (9): `assert`, `fs`, `node:events`, `node:process`, `util`. Medium fix.
4. **npm packages** (8). `npm_install` now puts them into `node_modules` (see [npm install](#npm-install)); what is left is Node's package resolution in the test runner. Medium fix.
5. **Subprocesses** (8) and **threads** (8) in Python. Large fixes. One or both appear in 11 of the 18 partly working repositories, usually as a handful of tests.
6. **Relative imports that need Node's resolution** (7): `./parse.js` for `parse.ts`, a directory for its `index.js`, a missing extension. Small fix.

With the missing pure-Python wheels fetched from PyPI by the study (a what-if pass that the agent cannot do), itsdangerous and arrow also run clean and flask goes from blocked to 477 passing tests. That makes 5 clean and 17 partial.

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

**The whole study ran on 2026-12-11, from 13:10 to 14:01 UTC.** It ran one repository at a time on a shared four-core machine, under Node 26.15.0, Pyodide 314.0.8 and Python 3.14.2, at commit 8da71ee plus this change. Five repositories were rerun after fixes to the driver: networkx after a fix to reading long `glob` results, pyparsing after a fix to the what-if pass's map from module to distribution, tqdm and toolz after a fix to the what-if pass's handling of standard-library modules, and js-yaml after the `.mjs` fix below. The eight JavaScript repositories that import npm packages were run again from 16:07 to 16:15 UTC, at commit d42a3d3 plus the npm change, with `npm_install` before their tests ([npm install](#npm-install)); the other ten JavaScript results are from the first run, without it. The time per repository was 5 s to 6 min 18 s, 39 minutes in all.

## The repositories

Grouped by outcome. "Blockers" names what stopped tests, files or runs, with how many. "Other failures" are failures no rule matched: the test ran and failed for a reason of its own, or for a sandbox reason the study could not name. The last column is the what-if pass. Each repository's commit, what was installed and not, and the exact command are in the setup table of [`reach/tables.md`](../packages/evals/evals/reach/tables.md).

| Repository | Kind | Outcome | Tests | Pass rate | Files | Time | Peak memory | Blockers (tests or files stopped) | With PyPI wheels supplied (what-if) |
|---|---|---|---|---|---|---|---|---|---|
| hukkin/tomli | PurePython | **Works** | 17 passed, 1 skipped | 100% | 3 | 15 s | 382 MiB |  |  |
| simplejson/simplejson | PurePython | **Works** | 569 passed, 54 skipped | 100% | 34 | 17 s | 300 MiB |  |  |
| msgpack/msgpack-python | PurePython | **Works** | 176 passed, 4 skipped | 100% | 17 | 16 s | 331 MiB |  |  |
| more-itertools/more-itertools | PurePython | **Partial** | 770 passed, 9 failed | 98% | 2 | 54 s | 394 MiB | Threads (9) |  |
| pallets/click | PurePython | **Partial** | 2477 passed, 34 failed, 28 skipped | 98% | 43, 1 broken, 10 unrun | 74 s | 440 MiB | UnlinkedOpenFile (18); Subprocesses (5); Threads (4); NoPackageMetadata (1); other failures (16) |  |
| pallets/itsdangerous | PurePython | **Partial** | 66 passed | 100% | 5, 2 broken | 25 s | 414 MiB | PackageNotInLock (2) | Works: 297 passed (1 supplied) |
| psf/requests | PurePython | **Partial** | 382 passed, 32 failed, 205 errors, 16 skipped | 61% | 9 | 41 s | 385 MiB | PytestPluginMissing (205); Threads (25); other failures (7) | Blocked: 0 passed (9 supplied; no pure wheel: brotlicffi, greenlet, brotlicffi) |
| pyparsing/pyparsing | PurePython | **Partial** | 167 passed, 1 failed, 27 skipped | 99% | 9, 1 broken, 1 unrun | 273 s | 615 MiB | MemoryLimit (1); PackageNotInLock (1); other failures (1) | Partial: 179 passed, 1 failed, 27 skipped (2 supplied) |
| andialbrecht/sqlparse | PurePython | **Partial** | 539 passed, 3 failed, 2 skipped, 1 xpassed | 99% | 10, 4 unrun | 26 s | 359 MiB | Subprocesses (3); other failures (4) |  |
| pytoolz/toolz | PurePython | **Partial** | 191 passed, 2 failed | 98% | 15 | 14 s | 345 MiB | NoPackageMetadata (1); Subprocesses (1) |  |
| benjaminp/six | PurePython | **Partial** | 180 passed, 1 failed, 17 skipped | 99% | 1 | 17 s | 402 MiB | Subprocesses (1) |  |
| kjd/idna | PurePython | **Partial** | 6455 passed, 4 failed, 1 skipped | 99% | 10, 1 broken | 39 s | 422 MiB | Subprocesses (3); PackageNotInLock (1); Threads (1) | Partial: 6455 passed, 4 failed, 1 skipped (0 supplied; no pure wheel: hypothesis) |
| pypa/packaging | PurePython | **Partial** | 10291 passed | 100% | 35, 22 broken | 147 s | 620 MiB | PackageNotInLock (22) | Partial: 64210 passed, 1 skipped (2 supplied; no pure wheel: hypothesis) |
| tkem/cachetools | PurePython | **Partial** | 500 passed, 20 failed | 96% | 12 | 20 s | 357 MiB | Threads (20) |  |
| chardet/chardet | PurePython | **Partial** | 1038 passed, 5 failed, 1 skipped | 99% | 58, 27 broken | 42 s | 380 MiB | GeneratedVersionFile (31); Symlinks (1) |  |
| python-jsonschema/jsonschema | PurePython | **Partial** | 7553 passed, 4 failed, 847 skipped | 99% | 8, 2 broken | 83 s | 387 MiB | NoPackageMetadata (3); PackageNotInLock (1); Subprocesses (1); Threads (1) | Partial: 7628 passed, 4 failed, 847 skipped (1 supplied) |
| tqdm/tqdm | PurePython | **Partial** | 138 passed, 22 failed, 1 errors, 17 skipped | 85% | 18 | 25 s | 381 MiB | Subprocesses (6); Threads (3); PytestPluginMissing (1); other failures (14) | Blocked: 0 passed (1 supplied) |
| arrow-py/arrow | PurePython | **Partial** | 1887 passed, 14 errors, 1 skipped | 99% | 7 | 64 s | 454 MiB | PytestPluginMissing (15) | Works: 1902 passed (3 supplied) |
| networkx/networkx | Larger | **Partial** | 9194 passed, 1 failed, 816 skipped | 99% | 261 | 378 s | 775 MiB | Threads (1) |  |
| ai/nanoid | JavaScript | **Partial** | 25 passed, 22 failed | 53% | 4, 2 broken | 8 s | 325 MiB | NodeGlobal (22); EsModuleOnly (1); NodeTestHooks (1) |  |
| nodeca/js-yaml | JavaScript | **Partial** | 19 passed | 100% | 32, 29 broken | 16 s | 394 MiB | NpmPackage (27); NodeBuiltin (1); other failures (1) |  |
| pallets/jinja | PurePython | **Blocked** | 0 passed | 0% | 1, 1 unrun | 18 s | 332 MiB | PackageNotInLock (2) | Blocked: 0 passed (3 supplied) |
| pallets/flask | PurePython | **Blocked** | 0 passed | 0% | 1, 1 unrun | 26 s | 389 MiB | PackageNotInLock (2) | Partial: 477 passed, 17 failed (5 supplied) |
| pallets/werkzeug | PurePython | **Blocked** | 0 passed | 0% | 1, 1 unrun | 25 s | 360 MiB | PackageNotInLock (2) | Blocked: 0 passed (2 supplied; no pure wheel: watchdog) |
| python-attrs/attrs | PurePython | **Blocked** | 0 passed | 0% | 1, 1 unrun | 19 s | 397 MiB | PackageNotInLock (2) | Blocked: 0 passed (1 supplied; no pure wheel: hypothesis) |
| dateutil/dateutil | PurePython | **Blocked** | 0 passed | 0% | 17, 6 broken, 11 unrun | 37 s | 394 MiB | PytestPluginMissing (12); PackageNotInLock (6) | Blocked: 0 passed (1 supplied; no pure wheel: hypothesis) |
| python-humanize/humanize | PurePython | **Blocked** | 0 passed | 0% | 6, 12 broken | 25 s | 355 MiB | GeneratedVersionFile (8); PackageNotInLock (4) | Blocked: 0 passed (1 supplied) |
| ultrajson/ultrajson | NativePython | **Blocked** | 0 passed | 0% | 1, 1 broken | 20 s | 361 MiB | NeedsCompile (1) |  |
| numpy/numpy-financial | NativePython | **Blocked** | 0 passed | 0% | 1, 1 broken | 23 s | 372 MiB | PackageNotInLock (1) | Blocked: 0 passed (0 supplied; no pure wheel: hypothesis) |
| shapely/shapely | NativePython | **Blocked** | 0 passed | 0% | 1, 1 unrun | 14 s | 310 MiB | NeedsCompile (2) |  |
| sympy/sympy | Larger | **Blocked** | 0 passed | 0% | 1, 1 unrun | 29 s | 486 MiB | PackageNotInLock (2) | Blocked: 0 passed (0 supplied; no pure wheel: hypothesis) |
| encode/httpx | Larger | **Blocked** | 0 passed | 0% | 1, 1 unrun | 22 s | 377 MiB | PackageNotInLock (2) | Blocked: 0 passed (9 supplied) |
| django/django | Larger | **Blocked** | 0 passed | 0% | 214, 214 unrun | 46 s | 343 MiB | GitPackLimit (1); Subprocesses (4) | Blocked: 0 passed (2 supplied) |
| pandas-dev/pandas | Larger | **Blocked** | 0 passed | 0% | 1, 1 unrun | 31 s | 384 MiB | GitPackLimit (1); NeedsCompile (2) |  |
| markedjs/marked | JavaScript | **Blocked** | 0 passed | 0% | 6, 6 broken | 7 s | 332 MiB | NeedsBuildStep (5); EsModuleOnly (1) |  |
| uuidjs/uuid | JavaScript | **Blocked** | 0 passed | 0% | 10, 10 broken | 5 s | 341 MiB | ModuleResolution (10) |  |
| tj/commander.js | JavaScript | **Blocked** | 0 passed | 0% | 104, 104 broken | 79 s | 341 MiB | NodeBuiltin (96); EsModuleOnly (8) |  |
| chalk/chalk | JavaScript | **Blocked** | 0 passed | 0% | 6, 6 broken | 17 s | 321 MiB | NpmPackage (3); EsModuleOnly (2); NodeBuiltin (1) |  |
| acornjs/acorn | JavaScript | **Blocked** | 0 passed | 0% | 1, 1 broken | 9 s | 332 MiB | ModuleResolution (1) |  |
| npm/node-semver | JavaScript | **Blocked** | 0 passed | 0% | 54, 54 broken | 11 s | 374 MiB | OtherTestRunner (52); ModuleResolution (1); NodeGlobal (1) |  |
| jashkenas/underscore | JavaScript | **Blocked** | 0 passed | 0% | 10, 8 broken | 8 s | 340 MiB | ModuleResolution (6); NodeBuiltin (1); OtherTestRunner (1) |  |
| ramda/ramda | JavaScript | **Blocked** | 0 passed | 0% | 272, 272 broken | 196 s | 335 MiB | NodeBuiltin (264); NpmPackage (8) |  |
| date-fns/date-fns | JavaScript | **Blocked** | 0 passed | 0% | 253, 253 broken | 43 s | 435 MiB | NpmPackage (173); OtherTestRunner (80) |  |
| colinhacks/zod | JavaScript | **Blocked** | 0 passed | 0% | 91, 91 broken | 67 s | 455 MiB | OtherTestRunner (85); NodeBuiltin (3); NpmPackage (3) |  |
| immerjs/immer | JavaScript | **Blocked** | 0 passed | 0% | 29, 29 broken | 50 s | 415 MiB | ModuleResolution (21); OtherTestRunner (7); NpmPackage (1) |  |
| iamkun/dayjs | JavaScript | **Blocked** | 0 passed | 0% | 93, 93 broken | 47 s | 385 MiB | NpmPackage (85); ModuleResolution (6); NodeBuiltin (2) |  |
| ljharb/qs | JavaScript | **Blocked** | 0 passed | 0% | 4, 3 broken | 12 s | 357 MiB | GitPackLimit (1); OtherTestRunner (3) |  |
| validatorjs/validator.js | JavaScript | **Blocked** | 0 passed | 0% | 15, 15 broken | 8 s | 325 MiB | ModuleResolution (7); NodeBuiltin (7); OtherTestRunner (1) |  |
| prettier/prettier | Larger | **Blocked** | 0 passed | 0% | 23, 23 broken | 42 s | 444 MiB | NpmPackage (14); OtherTestRunner (5); NodeBuiltin (2); EsModuleOnly (1) |  |
| axios/axios | Larger | **Blocked** | 0 passed | 0% | 16, 16 broken | 10 s | 360 MiB | OtherTestRunner (15); EsModuleOnly (1) |  |

Notes on single repositories:

- **click**: one test file ends the interpreter part-way. The next runs report `the interpreter failed: [object Object]`, so the realm turns a non-Error exception into text without its contents (`describe` in `sandbox/python/src/runtime/interpreter.ts`). Ten files were not run because of it.
- **requests**: its 205 errors are the `httpbin` fixture from pytest-httpbin. With that plugin supplied (what-if), httpbin needs brotlicffi and greenlet, which have no pure wheel, and nothing ran.
- **tqdm**: 14 of its 22 failures are `TypeError: 'NoneType' object does not support the context manager protocol` in `thread_map`. tqdm's lock is None when `multiprocessing` cannot make one, so these are most likely the Subprocesses blocker again. With pytest-timeout supplied, pytest stops at start: the plugin calls `signal.setitimer`, which Pyodide lacks.
- **pyparsing**: `tests/test_unit.py` (about 2,000 tests) runs into the 256 MiB limit. In the first run it finished in a run of its own (2,172 passed). In the rerun it did not, and was recorded as not run. Memory near the limit makes this repository vary between runs.
- **networkx**: collecting the whole package takes more than 120 s. It ran at 9,194 passed, 1 failed in 10 runs of 1 to 68 files, one of which met the memory limit and was split.
- **django**: `git_fetch` refused its pack (over 10 MB), and the checkout was imported (7,107 files). Its test runner then fails before any test: `django.utils.version.get_git_changeset` runs `git log` with `subprocess.run`, and the sandbox has no processes. That counts as Subprocesses. After three labels failed the same way, the other 211 were not tried.
- **sympy** and **numpy-financial** need hypothesis. In late 2026, hypothesis publishes compiled wheels only, among them `cp314-pyemscripten_2026_0_wasm32`, the sandbox's own platform. So `install` from PyPI would need to take platform wheels, not only pure ones.
- **shapely** and **pandas** import their own unbuilt C extensions (`shapely.lib`, `pandas._libs.pandas_parser`), and **ultrajson** is all C.
- **qs**: `git_fetch` refused a 55-file repository: the one commit's pack is 11 MB, mostly images in `logos/`.
- **js-yaml**: 19 tests pass. 27 of its files import the package by its own name (`js-yaml`, Node's self-reference through `exports`), which counts as NpmPackage. One file declares `require` at the top level, which clashes with the runner's CommonJS wrapper (`invalid redefinition of parameter name`).

## Blockers, ranked

Ranked by how many repositories each stops at least one test, file or run in, then by how many it is the largest blocker of. Ordinary test failures and the study's own budget are left out; neither ran out. Fix sizes are rough:

- **Small**: a change in one module, a few days at most.
- **Medium**: a new piece of an existing component.
- **Large**: a new capability of the sandbox.

| # | Blocker | Repositories it stops something in | Largest blocker in | Tests, files or steps stopped | Fix size | What it is | What a fix takes |
|---|---|---|---|---|---|---|---|
| 1 | PackageNotInLock | 14 | 9 | 50 | Medium | A distribution the tests import is not in the Pyodide lock, and nothing in the sandbox can install another: `install` takes lock names only, `web_fetch` returns no binary bodies, and Python has no network. | Let `install` take pure-Python wheels from PyPI through the egress proxy (a `py3-none-any` wheel needs no build), with hashes from the index. |
| 2 | OtherTestRunner | 9 | 3 | 249 | Medium | The tests are written for a runner other than node:test (mocha, jest, vitest, tap, tape, QUnit or the repository's own), which `run_tests` does not have. | Shims for describe/it/expect and the tape and QUnit interfaces in the test runner; each runner is a few hundred lines. |
| 3 | NodeBuiltin | 9 | 2 | 377 | Medium | A test imports a Node built-in other than node:test and node:assert (node:fs, node:process, node:child_process, ...). | Built-ins backed by the workspace (fs, path, util, events, process) in the test runner; child_process stays out. |
| 4 | NpmPackage | 8 | 5 | 314 | Medium | A test imports an npm package. `npm_install` puts the dependencies into node_modules through the egress proxy (7.6), but `run_tests` resolves only relative paths and @fwa/*. | Node's package resolution in the test runner: node_modules up the directories, a package's `exports`, `imports` and `main`, and its own name. The install is done; a pnpm workspace's own packages also need linking. |
| 5 | Subprocesses | 8 | 4 | 24 | Large | A test starts a process (subprocess, multiprocessing, os.fork), which the sandbox does not have. | Run a further interpreter as a child program of the realm; large. |
| 6 | Threads | 8 | 3 | 64 | Large | Python in the sandbox cannot start a thread. | Threads in Pyodide need SharedArrayBuffer and a pthreads build of the interpreter. |
| 7 | ModuleResolution | 7 | 5 | 52 | Small | `run_tests` loads a relative import only by its exact path: it does not add `.js`, map a `.js` import to its `.ts` source, look for `index.js` in a directory, or load JSON. | Follow Node's CommonJS resolution for relative paths in the test runner. |
| 8 | EsModuleOnly | 6 | 0 | 14 | Small | `run_tests` transpiles every file to CommonJS, so ES-module-only syntax (import.meta, top-level await) does not load. | Load ES modules as modules in the test runner, or rewrite import.meta.url to the file path. |
| 9 | PytestPluginMissing | 4 | 3 | 233 | Medium | A fixture or command-line option comes from a pytest plugin that is not in the lock. | The same as PackageNotInLock: the plugins are pure Python. |
| 10 | GitPackLimit | 3 | 3 | 3 | Small | `git_fetch` refused a pack larger than the 10 MB limit, so the agent cannot fetch the repository; the study imported it as a user would. | A larger git.maxPackBytes in the configuration. |
| 11 | NeedsCompile | 3 | 2 | 5 | Large | The repository's own C, C++ or Cython extension must be compiled before its tests can import it. | A compiler for Emscripten wheels in or beside the sandbox, or prebuilt wheels of the commit under test. |
| 12 | NoPackageMetadata | 3 | 2 | 5 | Small | The code asks importlib.metadata for its own distribution, which a checkout on sys.path does not have. | Write a .dist-info for the checkout (an editable install). |
| 13 | NodeGlobal | 3 | 1 | 24 | Small | A test uses a Node global the engine does not have (Buffer, process, setTimeout, ...). | Small shims for Buffer, process and timers in the test runner. |
| 14 | GeneratedVersionFile | 2 | 2 | 39 | Small | The package imports a version module that its build backend writes (setuptools-scm, hatch-vcs), which a checkout does not have. | An agent can write the file; a helper that runs the build hook, or an `install -e` for a checkout, would do it for every repository. |
| 15 | UnlinkedOpenFile | 1 | 1 | 18 | Small | A file that is open and then unlinked cannot be read back (tempfile.TemporaryFile), so pytest's default fd capture fails; the study passes --capture=sys. | Keep an unlinked file readable through its open descriptors in the workspace file system. |
| 16 | NeedsBuildStep | 1 | 1 | 5 | Large | The tests import the package's build output, which needs the repository's build (a bundler or tsc with npm packages). | The build tools in the sandbox, running on what `npm_install` puts into node_modules. |
| 17 | MemoryLimit | 1 | 1 | 1 | Small | A run was ended at the 256 MiB memory limit of a program. | A larger memory limit in the configuration. |
| 18 | NodeTestHooks | 1 | 0 | 1 | Small | A test file uses before/after/beforeEach/afterEach from node:test, which `run_tests` does not support. | Run the hooks around the tests of their suite in the test runner. |
| 19 | Platform | 1 | 0 | 1 | None | The interpreter is a WebAssembly build (sys.platform "emscripten"), and a test depends on a real OS feature or checks the platform. | Usually none: the tests assume a desktop OS. |
| 20 | Symlinks | 1 | 0 | 1 | Medium | Python cannot make a link in the workspace: os.symlink fails with "Operation not permitted". | Links in the workspace file system, or a clear refusal the tests can skip on. |

Taken together:

- **For Python, the fix with the most reach is `install` from PyPI.** It is the top blocker in 9 repositories, and the what-if pass shows it alone would make itsdangerous and arrow run clean and flask run 477 tests. Covering hypothesis needs platform wheels as well as pure ones (see sympy above). PytestPluginMissing is the same fix.
- **The rest of the Python failures are threads and subprocesses.** These are a few tests in each of most partly working repositories (cachetools: 20 threading tests; more-itertools: 9). They are large to fix. A benchmark can deselect them.
- **For JavaScript, there are five Small or Medium fixes in the test runner:** Node's relative resolution, Node's package resolution, the common Node built-ins, a describe/it/expect shim, and real ES-module loading. Together they would let many files load. date-fns, dayjs, chalk and prettier import npm packages in most files; `npm_install` now installs all eight repositories' packages, and the runner does not yet look for them.

## npm install

`npm_install` (DESIGN 7.6) was added after the first run. The eight repositories with NpmPackage failures were run again with it, as the agent would use it: one call on `/workspace/repo`, from registry.npmjs.org through the egress proxy, before `run_tests`. Every install succeeded inside the 60-second tool deadline:

| Repository | From | Packages | Unpacked | Not usable | Time |
|---|---|---|---|---|---|
| nodeca/js-yaml | `package-lock.json` | 395 | 95.8 MB | | 6.9 s |
| ramda/ramda | `package-lock.json` | 970 | 100.3 MB | | 11.7 s |
| iamkun/dayjs | `package-lock.json` | 1,801 | 243.0 MB | uws 9.14.0 (a native addon) | 29.5 s |
| chalk/chalk | resolved | 427 | 110.0 MB | | 12.5 s |
| date-fns/date-fns | resolved | 38 | 23.1 MB | | 3.0 s |
| colinhacks/zod | resolved | 456 | 261.5 MB | | 34.1 s |
| immerjs/immer | resolved | 1,227 | 302.8 MB | | 39.2 s |
| prettier/prettier | resolved | 1,034 | 305.7 MB | @parcel/watcher 2.6.0 (a native addon) | 28.7 s |

"Resolved" means the repository has no `package-lock.json` or `npm-shrinkwrap.json`, so the ranges in `package.json` were resolved against the registry. zod and immer ran while a type check was using the same machine.

**No outcome changed.** Every file that NpmPackage stopped is stopped the same way, because `run_tests` resolves only relative paths and `@fwa/*`. The 314 imports it stopped fall into four kinds:

- **108 name a package that is now in `node_modules`**: dayjs's `mockdate` (61) and `moment` (24), prettier's 10, ramda's `sanctuary` and `fast-check` (8), zod's 3, js-yaml's and immer's 1 each. These need only node_modules resolution in the runner.
- **173 in date-fns** name packages of its own pnpm workspace (`@date-fns/tz` 168, `@date-fns/utc` 4) or a development dependency of the workspace package `pkgs/core` (`fp-ts` 1). The study installs the root `package.json`, and `npm_install` does not link workspace packages.
- **26 in js-yaml** import the package by its own name, which Node maps through its `exports`.
- **7 in chalk and prettier** use `package.json` `imports` (`#ansi-styles`, `#universal`).

Resolving these would not by itself make the suites run. Most other files of date-fns, zod and immer import `vitest`, which is installed but counts as OtherTestRunner, and ramda's other 264 files import `assert` (NodeBuiltin). Some installed packages will also need Node built-ins or ES-module loading.

## Fixed in this change

**`run_tests` could not load an `.mjs` or `.mts` file.** TypeScript's `transpileModule` leaves a file with those extensions as an ES module, whatever module kind is asked for. Its `import` statements then reached QuickJS's `new Function` and failed with `SyntaxError: expecting '('`. The runner now names the file `.js` or `.ts` to the compiler, so it is turned into CommonJS like every other file. This is one line in `sandbox/workspace-host/src/realm/test-runner.ts`. The new test in `sandbox/workspace-host/test/test-runner.test.ts` fails without it and passes with it. After the fix, js-yaml went from 32 broken files to 19 passing tests.

## Other findings

- **pytest's own `packaging` dependency is missing from the lock's pytest.** A repository with `minversion` in its pytest configuration fails with `No module named 'packaging'` until `install packaging`.
- **pytest's default capture fails**: `tempfile.TemporaryFile` is unlinked once opened, and the workspace file system cannot read an unlinked file back (`[Errno 44]`). `--capture=sys` avoids it. click's `test_capture_fd_os_write` tests show the fault directly (UnlinkedOpenFile).
- **An async `describe` body that the runner refused keeps running.** In the runner's own unit test, its late `it` landed in the next file's test and failed it (`a test registered further tests while it ran`). The new `.mjs` case had to be placed before that file.
- **When the driver was built, three more limits showed:**
  - `/tmp` is not writable from Python;
  - `web_fetch` returns a placeholder instead of a binary body;
  - Python has no network.

  Any of them would stop an agent from getting a wheel by hand.
- **Peak memory per repository** was 300 to 775 MiB, with a median of 379 MiB. Most of it is the realm process with QuickJS and Pyodide loaded. networkx was the largest.

## Benchmark candidates

[`packages/evals/evals/reach/candidates.json`](../packages/evals/evals/reach/candidates.json) lists the repositories that work as shipped: `{ "revision": 1, "candidates": [{ "name", "remote", "commit", "command", "tests", "ms" }] }`. `command` is what the study ran, `tests` the tests that ran to a result, and `ms` the time of the test runs. The candidates are:

| Repository | Tests | Test time |
|---|---|---|
| hukkin/tomli | 18 | 6 s |
| simplejson/simplejson | 623 | 8 s |
| msgpack/msgpack-python | 180 | 10 s |

Eleven more pass 95% or more of the tests that ran, and every failure or broken file in them is a named sandbox blocker:

- more-itertools, toolz, six, cachetools and arrow, whose failures are threads, subprocesses, a missing plugin or missing package metadata;
- networkx, with 1 threading test;
- idna, packaging, jsonschema and chardet, which also have files broken by a missing package or a generated version file;
- itsdangerous, which works with freezegun supplied.

A benchmark that deselects those tests, or supplies those packages, could use them. click, pyparsing and sqlparse are close, but have failures that no rule names.

## What was not verified

- **Each repository ran once.** pyparsing shows that a repository near the memory limit can come out differently on another run.
- **The CI expectation is the CI command, not CI's own result for the commit.** The study did not read the repositories' CI runs, so a test that also fails upstream is counted as a failure here.
- **The JavaScript repositories were not given a build.** The sandbox has none. Eight were given an npm install, but the runner cannot load what it installed, so their blockers are the first thing each file hit. Files that got past one blocker may hit another.
- **The what-if pass's wheels were fetched by the host, not by the sandbox.** It shows what the tests need, not that `install` would deliver it.
- **Only the Node host was used.**
- **The 16 JavaScript repositories were all run through `run_tests`, whatever their runner.** The repository list records which runner each one's CI uses.

## Rerunning

```
export PATH=/opt/tools/node/bin:/opt/tools/bin:$PATH FWA_PYODIDE_WHEEL_CACHE=/opt/tools/wheels
pnpm run reach                                  # all 50, about 40 minutes
pnpm run reach --only pallets/click,ai/nanoid   # replace these results, keep the rest
pnpm run reach --resume                         # skip what results.json has; with nothing left, only rewrites the outputs
pnpm run reach --budget-minutes 10 --no-what-if
```

It needs the network (github.com, PyPI and files.pythonhosted.org, the Pyodide CDN and registry.npmjs.org), so it is not part of `pnpm test`. It writes `results.json`, `candidates.json` and `tables.md` next to the repository list. Blockers are worked out again from the recorded failures each time the files are written, so a change to the rules applies without a rerun. The pure parts (classification, the readers of pytest's and unittest's output, the tables) are tested in `packages/evals/evals/test/reach-classify.test.ts`.
