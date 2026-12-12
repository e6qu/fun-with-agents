import assert from 'node:assert/strict';
import { test } from 'node:test';
import { emptyTrees, run, text } from './support/harness.ts';

const PROGRAM = String.raw`
import os, subprocess, sys

ran = subprocess.run([sys.executable, '-c', 'import sys; print("hi", sys.argv[1:]); print("err", file=sys.stderr)', 'a', 'b'], capture_output=True)
print('code', ran.returncode, ran.stdout, ran.stderr)

os.makedirs('tools', exist_ok=True)
open('tools/__init__.py', 'w').write('')
open('tools/report.py', 'w').write('import sys\nprint(__name__, sys.argv[1:])\nsys.exit(3)\n')
ran = subprocess.run([sys.executable, '-m', 'tools.report', 'x'], capture_output=True, text=True)
print('module', ran.returncode, repr(ran.stdout))
print('left behind', 'tools.report' in sys.modules)

ran = subprocess.run(['python3', '-'], input=b'print(6 * 7)', stdout=subprocess.PIPE)
print('stdin', ran.stdout)

try:
    subprocess.check_output([sys.executable, '-c', 'raise SystemExit(5)'])
except subprocess.CalledProcessError as error:
    print('check', error.returncode)

ran = subprocess.run([sys.executable, '-c', 'import sys; print("o"); print("e", file=sys.stderr)'], stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
print('merged', ran.stdout)

ran = subprocess.run([sys.executable, '-c', '1/0'], capture_output=True, text=True)
print('raised', ran.returncode, ran.stderr.splitlines()[-1])

child = subprocess.Popen([sys.executable, '-c', 'import sys; print(sys.stdin.read().upper())'], stdin=subprocess.PIPE, stdout=subprocess.PIPE)
print('communicate', child.communicate(b'abc')[0], child.returncode)

ran = subprocess.run([sys.executable, '-c', 'import os; print(os.getcwd(), os.environ.get("X"))'], cwd='tools', env={'X': 'y'}, capture_output=True, text=True)
print('cwd and env', ran.stdout.strip(), os.getcwd(), os.environ.get('X'))

print('os._exit', subprocess.run([sys.executable, '-c', 'import os; os._exit(4)']).returncode)
print('system', os.system(f"{sys.executable} -c 'print(123)'"))
`;

test('processes: the sandbox runs its own Python as a child, in place, with its arguments, streams, status, directory and environment', async (t) => {
  const result = await run({ ...emptyTrees(t), code: PROGRAM });
  assert.equal(text(result.stderr), '');
  assert.deepEqual(result.end, { kind: 'Exited', code: 0 });
  assert.equal(
    text(result.stdout),
    [
      `code 0 b"hi ['a', 'b']\\n" b'err\\n'`,
      `module 3 "__main__ ['x']\\n"`,
      'left behind False',
      "stdin b'42\\n'",
      'check 5',
      "merged b'o\\ne\\n'",
      'raised 1 ZeroDivisionError: division by zero',
      "communicate b'ABC\\n' 0",
      'cwd and env /workspace/tools y /workspace None',
      'os._exit 4',
      '123',
      'system 0',
      '',
    ].join('\n'),
  );
});

test('processes: any other program is not found, and under a shell that is status 127', async (t) => {
  const result = await run({
    ...emptyTrees(t),
    code: String.raw`
import errno, subprocess, sys
try:
    subprocess.run(['ls'])
except FileNotFoundError as error:
    print('not found', error.errno == errno.ENOENT, error.filename)
for command in ['ls -la', 'echo $HOME', 'python3 -c "print(1)" | cat', "python3 -c 'print(\"a|b\")'"]:
    ran = subprocess.run(command, shell=True, capture_output=True, text=True)
    print(ran.returncode, repr(ran.stdout), repr(ran.stderr))
ran = subprocess.run([sys.executable, '-Z'], capture_output=True, text=True)
print(ran.returncode, repr(ran.stderr))
`,
  });
  assert.deepEqual(result.end, { kind: 'Exited', code: 0 }, text(result.stderr));
  assert.equal(
    text(result.stdout),
    [
      'not found True ls',
      `127 '' '/bin/sh: 1: ls: not found\\n'`,
      `127 '' '/bin/sh: the sandbox runs one python command, with no shell syntax\\n'`,
      `127 '' '/bin/sh: the sandbox runs one python command, with no shell syntax\\n'`,
      `0 'a|b\\n' ''`,
      `2 'Unknown option: -Z\\n'`,
      '',
    ].join('\n'),
  );
});

test('processes: a child counts against the run, so the time limit stops it', async (t) => {
  const result = await run({
    ...emptyTrees(t),
    code: "import subprocess, sys\nsubprocess.run([sys.executable, '-c', 'while True: pass'])",
    wallMs: 2_000,
  });
  assert.deepEqual(result.end, { kind: 'LimitExceeded', limit: 'Time' });
});
