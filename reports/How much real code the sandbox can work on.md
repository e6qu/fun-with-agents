# How much real code the sandbox can work on

Fifty popular open-source repositories, each pinned to a commit, were brought into the sandbox and their tests were run the way the agent would run them: with the agent's own tools, in the realm, on the Node host, with no model. **Four of the fifty ran their whole suite with nothing failing: tomli, simplejson, msgpack-python and uuid. Twenty-nine ran partly and seventeen were blocked.** Of the 24 pure-Python libraries, 18 ran at least partly, and 16 of those passed 95% or more of the tests that ran: 42,590 Python tests passed in all, 99% of those that ran to a result. Of the 18 JavaScript and TypeScript repositories, 14 ran at least partly, passing 4,479 tests, 98% of those that ran to a result. In the first run only 2 ran, passing 44 tests: `run_tests` then ran `node:test` files with relative imports only, and nothing installed npm packages. `run_tests` now resolves modules as Node does and has Node's common built-ins and the mocha, jest, vitest, tape and tap interfaces; `npm_install` puts a repository's packages into `node_modules`; and the JavaScript repositories were run again with both (see [The test runner after the first run](#the-test-runner-after-the-first-run) and [npm install](#npm-install)). Most of what still stops JavaScript files is the repositories' build output and `child_process`.

The blockers, by how many repositories each stops something in:

1. **A Python distribution that is not in the Pyodide lock** (14 repositories). `install` takes lock names only, so freezegun, hypothesis, trio, werkzeug and pytest plugins such as pytest-mock and pytest-httpbin cannot be had. Medium fix: let `install` take wheels from PyPI through the egress proxy.
2. **Subprocesses** (14): 8 Python repositories, and 6 JavaScript ones whose files import `node:child_process`. Large fix. commander's 104 test files all import it, so none loads.
3. **Threads** (10): 8 Python repositories, and zod and prettier, which import `node:worker_threads` in one file each. Large fix. Subprocesses or threads appear in 11 of the 18 partly working Python repositories, usually as a handful of tests.
4. **Build output** (5): marked, js-yaml, acorn, dayjs and validator.js test the files their build writes. Large fix: the build tools in the sandbox, running on what `npm_install` installs.
5. **Runner features and built-ins not there yet** (4 each): snapshot files, fake timers and `vi.setConfig` (immer, date-fns, prettier, axios); `node:stream` (axios, qs), `node:vm` (ramda) and `node:v8` (zod). Small to Medium fixes.

With the missing pure-Python wheels fetched from PyPI by the study (a what-if pass that the agent cannot do), itsdangerous and arrow also run clean and flask goes from blocked to 477 passing tests. That makes 5 clean and 17 partial.

**Update, later on 2026-12-11.** `install` now takes pure-Python wheels from a configured package index through the egress proxy, and `install -e` installs a checkout (a dist-info, a `.pth`, and the version file of setuptools-scm or hatch-vcs). The 31 Python repositories were rerun with the agent's own `install` doing what the what-if pass did: **7 clean (itsdangerous, attrs, tomli, packaging, arrow, simplejson, msgpack-python), 17 partly and 26 blocked across all fifty, with 105,308 Python tests passing, up from 42,590.** No repository is blocked by a missing distribution any more; the what-if pass had nothing left to supply except wheels that have no pure-Python build (watchdog, brotlicffi, greenlet). The tables and `results.json` hold the rerun; the text below describes the first run.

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
| hukkin/tomli | PurePython | **Works** | 17 passed, 1 skipped | 100% | 3 | 15 s | 382 MiB |  |  |
| simplejson/simplejson | PurePython | **Works** | 569 passed, 54 skipped | 100% | 34 | 17 s | 300 MiB |  |  |
| msgpack/msgpack-python | PurePython | **Works** | 176 passed, 4 skipped | 100% | 17 | 16 s | 331 MiB |  |  |
| uuidjs/uuid | JavaScript | **Works** | 83 passed | 100% | 10 | 21 s | 392 MiB |  |  |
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
| ai/nanoid | JavaScript | **Partial** | 75 passed, 2 failed | 97% | 4, 1 broken | 16 s | 329 MiB | Subprocesses (1); other failures (2) |  |
| chalk/chalk | JavaScript | **Partial** | 42 passed | 100% | 6, 2 broken | 26 s | 335 MiB | Subprocesses (2) |  |
| nodeca/js-yaml | JavaScript | **Partial** | 19 passed, 4 failed | 82% | 32, 28 broken | 23 s | 352 MiB | NeedsBuildStep (32) |  |
| npm/node-semver | JavaScript | **Partial** | 132 passed | 100% | 54, 2 broken | 49 s | 387 MiB | Subprocesses (2); other failures (1) |  |
| ramda/ramda | JavaScript | **Partial** | 1244 passed, 9 failed | 99% | 272, 3 broken | 262 s | 568 MiB | NodeBuiltin (1); Subprocesses (1); other failures (10) |  |
| date-fns/date-fns | JavaScript | **Partial** | 322 passed, 9 failed, 5 skipped | 97% | 253, 195 broken | 62 s | 384 MiB | NpmPackage (195); NodeTestFeature (8); other failures (1) |  |
| colinhacks/zod | JavaScript | **Partial** | 1555 passed, 6 failed | 99% | 91, 3 broken | 221 s | 687 MiB | NodeBuiltin (3); NodeGlobal (3); MemoryLimit (1); Threads (1); other failures (1) |  |
| immerjs/immer | JavaScript | **Partial** | 312 passed, 14 failed, 8 skipped | 95% | 29, 3 broken | 63 s | 467 MiB | NodeTestFeature (17) |  |
| iamkun/dayjs | JavaScript | **Partial** | 296 passed, 2 failed | 99% | 93, 58 broken | 51 s | 551 MiB | NeedsBuildStep (57); other failures (3) |  |
| ljharb/qs | JavaScript | **Partial** | 7 passed, 1 failed | 87% | 4, 2 broken | 19 s | 333 MiB | GitPackLimit (1); NodeBuiltin (2); other failures (1) |  |
| validatorjs/validator.js | JavaScript | **Partial** | 56 passed | 100% | 15, 3 broken | 23 s | 325 MiB | NeedsBuildStep (3) |  |
| prettier/prettier | Larger | **Partial** | 132 passed, 23 failed | 85% | 23, 4 broken | 94 s | 439 MiB | NodeTestFeature (3); Threads (1); other failures (23) |  |
| axios/axios | Larger | **Partial** | 204 passed, 3 failed | 98% | 16, 11 broken | 27 s | 336 MiB | NodeBuiltin (8); NodeTestFeature (2); Sockets (2); NodeGlobal (1) |  |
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
| markedjs/marked | JavaScript | **Blocked** | 0 passed | 0% | 6, 6 broken | 22 s | 378 MiB | NeedsBuildStep (6) |  |
| tj/commander.js | JavaScript | **Blocked** | 0 passed | 0% | 104, 104 broken | 35 s | 573 MiB | Subprocesses (104) |  |
| acornjs/acorn | JavaScript | **Blocked** | 0 passed | 0% | 1, 1 broken | 17 s | 357 MiB | NeedsBuildStep (1) |  |
| jashkenas/underscore | JavaScript | **Blocked** | 0 passed | 0% | 10, 8 broken | 17 s | 328 MiB | OtherTestRunner (8) |  |

Notes on single repositories:

- **click**: one test file ends the interpreter part-way. The next runs report `the interpreter failed: [object Object]`, so the realm turns a non-Error exception into text without its contents (`describe` in `sandbox/python/src/runtime/interpreter.ts`). Ten files were not run because of it.
- **requests**: its 205 errors are the `httpbin` fixture from pytest-httpbin. With that plugin supplied (what-if), httpbin needs brotlicffi and greenlet, which have no pure wheel, and nothing ran.
- **tqdm**: 14 of its 22 failures are `TypeError: 'NoneType' object does not support the context manager protocol` in `thread_map`. tqdm's lock is None when `multiprocessing` cannot make one, so these are most likely the Subprocesses blocker again. With pytest-timeout supplied, pytest stops at start: the plugin calls `signal.setitimer`, which Pyodide lacks.
- **pyparsing**: `tests/test_unit.py` (about 2,000 tests) runs into the 256 MiB limit. In the first run it finished in a run of its own (2,172 passed). In the rerun it did not, and was recorded as not run. Memory near the limit makes this repository vary between runs.
- **networkx**: collecting the whole package takes more than 120 s. It ran at 9,194 passed, 1 failed in 10 runs of 1 to 68 files, one of which met the memory limit and was split.
- **django**: `git_fetch` refused its pack (over 10 MB), and the checkout was imported (7,107 files). Its test runner then fails before any test: `django.utils.version.get_git_changeset` runs `git log` with `subprocess.run`, and the sandbox has no processes. That counts as Subprocesses. After three labels failed the same way, the other 211 were not tried.
- **sympy** and **numpy-financial** need hypothesis. In late 2026, hypothesis publishes compiled wheels only, among them `cp314-pyemscripten_2026_0_wasm32`, the sandbox's own platform. So `install` from PyPI would need to take platform wheels, not only pure ones.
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

Ranked by how many repositories each stops at least one test, file or run in, then by how many it is the largest blocker of. Ordinary test failures and the study's own budget are left out; neither ran out. Fix sizes are rough:

- **Small**: a change in one module, a few days at most.
- **Medium**: a new piece of an existing component.
- **Large**: a new capability of the sandbox.

| # | Blocker | Repositories it stops something in | Largest blocker in | Tests, files or steps stopped | Fix size | What it is | What a fix takes |
|---|---|---|---|---|---|---|---|
| 1 | PackageNotInLock | 14 | 9 | 50 | Medium | A distribution the tests import is not in the Pyodide lock, and nothing in the sandbox can install another: `install` takes lock names only, `web_fetch` returns no binary bodies, and Python has no network. | Let `install` take pure-Python wheels from PyPI through the egress proxy (a `py3-none-any` wheel needs no build), with hashes from the index. |
| 2 | Subprocesses | 14 | 8 | 135 | Large | A test starts a process (subprocess, multiprocessing, os.fork, node:child_process), which the sandbox does not have. | Run a further interpreter as a child program of the realm; large. |
| 3 | Threads | 10 | 3 | 66 | Large | Python in the sandbox cannot start a thread, and a JavaScript test cannot import node:worker_threads. | Threads in Pyodide need SharedArrayBuffer and a pthreads build of the interpreter; workers in the test runner would each need an engine of their own. |
| 4 | NeedsBuildStep | 5 | 5 | 99 | Large | The tests import a file the checkout does not have: the package's build output, which needs the repository's build (a bundler or tsc with npm packages). | The build tools in the sandbox, running on what `npm_install` puts into node_modules. |
| 5 | PytestPluginMissing | 4 | 3 | 233 | Medium | A fixture or command-line option comes from a pytest plugin that is not in the lock. | The same as PackageNotInLock: the plugins are pure Python. |
| 6 | NodeBuiltin | 4 | 3 | 14 | Medium | A test uses a Node built-in, or a function of one, that `run_tests` does not have (node:stream, node:zlib, node:vm, crypto beyond hashes, fs.watch, ...). | That built-in in the test runner, backed by the workspace where it touches files. |
| 7 | NodeTestFeature | 4 | 2 | 30 | Small | A test uses a feature of its test runner the sandbox lacks (snapshots, fake timers, module mocks, test.extend fixtures, ...). | Add the feature to the test runner. |
| 8 | GitPackLimit | 3 | 3 | 3 | Small | `git_fetch` refused a pack larger than the 10 MB limit, so the agent cannot fetch the repository; the study imported it as a user would. | A larger git.maxPackBytes in the configuration. |
| 9 | NeedsCompile | 3 | 2 | 5 | Large | The repository's own C, C++ or Cython extension must be compiled before its tests can import it. | A compiler for Emscripten wheels in or beside the sandbox, or prebuilt wheels of the commit under test. |
| 10 | NoPackageMetadata | 3 | 2 | 5 | Small | The code asks importlib.metadata for its own distribution, which a checkout on sys.path does not have. | Write a .dist-info for the checkout (an editable install). |
| 11 | GeneratedVersionFile | 2 | 2 | 39 | Small | The package imports a version module that its build backend writes (setuptools-scm, hatch-vcs), which a checkout does not have. | An agent can write the file; a helper that runs the build hook, or an `install -e` for a checkout, would do it for every repository. |
| 12 | MemoryLimit | 2 | 1 | 2 | Small | A run was ended at the 256 MiB memory limit of a program. | A larger memory limit in the configuration. |
| 13 | NodeGlobal | 2 | 0 | 4 | Small | A test uses a global the test runner does not have (fetch, Request, ReadableStream, a browser DOM, ...). | The web APIs in the test runner, or a DOM for browser tests. |
| 14 | NpmPackage | 1 | 1 | 195 | Medium | A test imports an npm package that `npm_install` (7.6) did not put into node_modules, such as a pnpm workspace's own package. | Linking a workspace's own packages into node_modules; `run_tests` resolves packages from node_modules already. |
| 15 | UnlinkedOpenFile | 1 | 1 | 18 | Small | A file that is open and then unlinked cannot be read back (tempfile.TemporaryFile), so pytest's default fd capture fails; the study passes --capture=sys. | Keep an unlinked file readable through its open descriptors in the workspace file system. |
| 16 | OtherTestRunner | 1 | 1 | 8 | Medium | The tests are written for a runner `run_tests` does not have (QUnit, ava, uvu or the repository's own); it has node:test, mocha's, jest's and vitest's interfaces, tape and tap. | The interface of that runner in the test runner; each is a few hundred lines. |
| 17 | Sockets | 1 | 0 | 2 | Large | A test opens a socket or a local server (in JavaScript, imports node:http, node:net or the like); the tests in the sandbox have no network. | An in-sandbox loopback network; large. |
| 18 | Platform | 1 | 0 | 1 | None | The interpreter is a WebAssembly build (sys.platform "emscripten"), and a test depends on a real OS feature or checks the platform. | Usually none: the tests assume a desktop OS. |
| 19 | Symlinks | 1 | 0 | 1 | Medium | Python cannot make a link in the workspace: os.symlink fails with "Operation not permitted". | Links in the workspace file system, or a clear refusal the tests can skip on. |

Taken together:

- **For Python, the fix with the most reach is `install` from PyPI.** It is the top blocker in 9 repositories, and the what-if pass shows it alone would make itsdangerous and arrow run clean and flask run 477 tests. Covering hypothesis needs platform wheels as well as pure ones (see sympy above). PytestPluginMissing is the same fix.
- **The rest of the Python failures are threads and subprocesses.** These are a few tests in each of most partly working repositories (cachetools: 20 threading tests; more-itertools: 9). They are large to fix. A benchmark can deselect them.
- **For JavaScript, the fixes in the test runner are done** (below), and `npm_install` puts the packages in place. What is left is mostly Large: the repositories' builds (5 repositories) and processes (6). The Small and Medium ones left are `node:stream` (axios, qs), runner features (snapshot files and fake timers, in immer, prettier, date-fns and axios), web globals (`File`, `Request`, `Headers`), and linking a pnpm workspace's own packages (date-fns). `Intl` (prettier, dayjs, date-fns) is missing from the engine.

## npm install

`npm_install` (DESIGN 7.6) was added after the first run. In the JavaScript rerun the driver called it as the agent would, once on `/workspace/repo` before `run_tests`, from registry.npmjs.org through the egress proxy, for every JavaScript repository. 17 of the 18 installs succeeded inside the 60-second tool deadline:

| Repository | From | Packages | Unpacked | Not usable | Time | Passed without it | With it |
|---|---|---|---|---|---|---|---|
| ai/nanoid | resolved | 50 | 15.9 MB | | 3.4 s | 75 | 75 |
| markedjs/marked | `package-lock.json` | 500 | 189.5 MB | | 16.7 s | 0 | 0 |
| uuidjs/uuid | `package-lock.json` | 885 | 217.2 MB | @parcel/watcher 2.6.0 | 16.0 s | 83 | 83 |
| tj/commander.js | `package-lock.json` | 215 | 96.9 MB | | 6.2 s | 0 | 0 |
| chalk/chalk | resolved | 427 | 110.0 MB | | 14.4 s | 42 | 42 |
| nodeca/js-yaml | `package-lock.json` | 395 | 95.8 MB | | 7.9 s | 19 | 19 |
| acornjs/acorn | `package-lock.json` | 420 | 81.9 MB | | 8.2 s | 0 | 0 |
| npm/node-semver | resolved | (stopped) | | | 21.7 s | 132 | 132 |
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

**node-semver's install stopped** after placing 736 of 755 packages: `node_modules/tap/node_modules/balanced-match is already there and was not put there by npm_install`. The checkout has no `node_modules`, and tap 16 publishes its dependencies bundled inside its own tarball, so this is most likely `npm_install` placing a bundled dependency a second time. Its tests do not need the packages, and ran as before.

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
| hukkin/tomli | 18 | 6 s |
| simplejson/simplejson | 623 | 8 s |
| msgpack/msgpack-python | 180 | 10 s |
| uuidjs/uuid | 83 | 2 s |

Eleven more pass 95% or more of the tests that ran, and every failure or broken file in them is a named sandbox blocker:

- more-itertools, toolz, six, cachetools and arrow, whose failures are threads, subprocesses, a missing plugin or missing package metadata;
- networkx, with 1 threading test;
- idna, packaging, jsonschema and chardet, which also have files broken by a missing package or a generated version file;
- itsdangerous, which works with freezegun supplied.

A benchmark that deselects those tests, or supplies those packages, could use them. click, pyparsing and sqlparse are close, but have failures that no rule names. Of the JavaScript repositories, node-semver (132 passed; 2 files import `child_process`), chalk (42 passed; 2 files import `child_process` through execa) and validator.js (56 passed; 3 files need the build) pass every test that runs.

## What was not verified

- **Each repository ran once.** pyparsing shows that a repository near the memory limit can come out differently on another run.
- **The CI expectation is the CI command, not CI's own result for the commit.** The study did not read the repositories' CI runs, so a test that also fails upstream is counted as a failure here.
- **The JavaScript repositories were not given a build.** The sandbox has none, so a file that tests build output is counted as NeedsBuildStep. Files that got past one blocker may hit another.
- **The what-if pass's wheels were fetched by the host, not by the sandbox.** It shows what the tests need, not that `install` would deliver it.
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
