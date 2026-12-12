// The Python programs the study runs with `run_python`, as an agent would
// write them. Each run is a fresh interpreter in the workspace, whose files
// are under /workspace.

/** Where the study keeps its own files in the workspace. */
export const STUDY_DIRECTORY = '.reach';
export const REPOSITORY_DIRECTORY = 'repo';
/** Where the what-if pass puts the wheels it supplies, already unpacked. */
export const SUPPLIED_SITE = `${STUDY_DIRECTORY}/site`;

const PYTHON_HEAD = (pythonPath: readonly string[], chdir: string): string => `import json, os, sys
os.chdir(${JSON.stringify(chdir)})
for _entry in reversed(${JSON.stringify(pythonPath)}):
    sys.path.insert(0, _entry)
`;

/** The absolute entries for sys.path: the repository's own, then the supplied wheels when there are any. */
export function pythonPathOf(entries: readonly string[], supplied: boolean): readonly string[] {
  const own = entries.map((entry) => (entry === '.' ? `/workspace/${REPOSITORY_DIRECTORY}` : `/workspace/${REPOSITORY_DIRECTORY}/${entry}`));
  return supplied ? [...own, `/workspace/${SUPPLIED_SITE}`] : own;
}

/**
 * The pytest options the study adds to the repository's own: no cache
 * writes; capture through sys, since fd capture needs an unlinked temporary
 * file to stay readable, which it does not in the sandbox; one quiet line of
 * output; and every file run even when another cannot be collected.
 */
export const PYTEST_OPTIONS = ['-p', 'no:cacheprovider', '--capture=sys', '-qq', '--tb=no', '--no-header', '--continue-on-collection-errors'] as const;

/** Options added when the repository's own addopts name plugins the sandbox does not have. */
export const PYTEST_WITHOUT_ADDOPTS = ['-o', 'addopts=', '-o', 'required_plugins='] as const;

/**
 * Runs pytest on `targets` with a plugin that writes what happened to
 * `output` when the session ends, also when the time limit interrupts it.
 */
export function pytestProgram(pythonPath: readonly string[], targets: readonly string[], options: readonly string[], output: string): string {
  return `${PYTHON_HEAD(pythonPath, `/workspace/${REPOSITORY_DIRECTORY}`)}import pytest

OUTPUT = ${JSON.stringify(`/workspace/${output}`)}

def _last(text):
    lines = [line.strip() for line in str(text).splitlines() if line.strip()]
    marked = [line[1:].strip() for line in lines if line.startswith('E ')]
    return ((marked or lines or [''])[-1])[:300]

class Reach:
    def __init__(self):
        self.items = {}
        self.done = {}
        self.current = ''
        self.interrupted = False
        self.counts = dict(passed=0, failed=0, errors=0, skipped=0, xfailed=0, xpassed=0)
        self.broken = []
        self.failures = []
        self.messages = {}
        self.written = False

    def pytest_collectreport(self, report):
        if report.failed:
            self.broken.append({'where': report.nodeid or str(report.fspath), 'message': _last(report.longrepr)})

    def pytest_collection_finish(self, session):
        for item in session.items:
            name = item.nodeid.split('::')[0]
            self.items[name] = self.items.get(name, 0) + 1

    def pytest_runtest_logstart(self, nodeid, location):
        self.current = nodeid

    @pytest.hookimpl(wrapper=True)
    def pytest_runtest_makereport(self, item, call):
        report = yield
        if call.excinfo is not None and report.failed:
            text = str(call.excinfo.value).strip()
            first = text.splitlines()[0] if text else ''
            self.messages[(item.nodeid, call.when)] = (call.excinfo.typename + (': ' + first if first else ''))[:300]
        return report

    def _add(self, kind, report):
        self.counts[kind] += 1
        if kind in ('failed', 'errors') and len(self.failures) < 2000:
            message = self.messages.get((report.nodeid, report.when)) or _last(report.longreprtext)
            self.failures.append({'where': report.nodeid, 'message': message})

    def pytest_runtest_logreport(self, report):
        if type(report).__name__ != 'TestReport':
            if report.failed:
                self._add('failed', report)
            return
        xfail = hasattr(report, 'wasxfail')
        if report.when == 'call':
            kind = ('xpassed' if xfail else 'passed') if report.passed else 'failed' if report.failed else ('xfailed' if xfail else 'skipped')
        elif report.failed:
            kind = 'errors'
        elif report.skipped and report.when == 'setup':
            kind = 'xfailed' if xfail else 'skipped'
        else:
            return
        self._add(kind, report)

    def pytest_runtest_logfinish(self, nodeid, location):
        name = nodeid.split('::')[0]
        self.done[name] = self.done.get(name, 0) + 1

    def pytest_keyboard_interrupt(self, excinfo):
        self.interrupted = True

    def write(self):
        listed = lambda counts: [{'file': name, 'count': count} for name, count in counts.items()]
        summary = dict(self.counts, interrupted=self.interrupted, items=listed(self.items), done=listed(self.done), current=self.current, broken=self.broken, failures=self.failures)
        os.makedirs(os.path.dirname(OUTPUT), exist_ok=True)
        with open(OUTPUT, 'w') as out:
            json.dump(summary, out)
        self.written = True

    def pytest_sessionfinish(self, session, exitstatus):
        self.write()

reach = Reach()
code = pytest.main(${JSON.stringify([...options, ...targets])}, plugins=[reach])
print('pytest exit code', int(code))
`;
}

/** Django's own runner on some test labels, its report kept in `output`. */
export function djangoProgram(pythonPath: readonly string[], script: string, labels: readonly string[], output: string): string {
  const directory = script.includes('/') ? script.slice(0, script.lastIndexOf('/')) : '.';
  const name = script.slice(script.lastIndexOf('/') + 1);
  return `${PYTHON_HEAD(pythonPath, `/workspace/${REPOSITORY_DIRECTORY}/${directory}`)}import io, runpy
OUTPUT = ${JSON.stringify(`/workspace/${output}`)}
sys.argv = [${JSON.stringify(name)}, '--parallel=1', '--noinput', *${JSON.stringify(labels)}]
_captured = io.StringIO()
_real = sys.stderr
sys.stderr = _captured
try:
    runpy.run_path(${JSON.stringify(name)}, run_name='__main__')
except SystemExit:
    pass
except BaseException as error:
    _captured.write('\\nREACH-ABORT ' + type(error).__name__ + ': ' + str(error)[:300] + '\\n')
finally:
    sys.stderr = _real
    os.makedirs(os.path.dirname(OUTPUT), exist_ok=True)
    with open(OUTPUT, 'w') as out:
        out.write(_captured.getvalue())
`;
}
