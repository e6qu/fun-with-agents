// The conformance suite of the Workspace port (5.2, sections 6 and 7): the
// workspace realm reached over its one message channel. File operations come
// back typed; JavaScript, Python, the shell and the WASI tools run with their
// limits and path rules; a tool call from code leaves the realm as a host call
// and its result goes back in the agent's order; a wheel is checked and
// unpacked into `site-packages` (S10); and a program that will not
// stop is ended by the hard kill, after which the realm opens the same
// database and goes on (7.1, S4).
//
// The subject is a realm that is open, a writable layer of it, and a directory
// in that layer to work under. The realm's prelude must define a tool named
// `read_file` for programs to call (every session's does). The cases share the
// realm, in the order given, each in a directory of its own; run against a
// session's realm, they leave the session's files alone but for one small
// package added to its `site-packages`.
//
// The port's `git` request (24.1) is not in this suite: it needs a remote,
// and its tests run on Node and Deno against a stand-in for one.

import { Count, EffectId, Millis, Sha256, WorkspacePath, hashBytes, jsonPayload, textPayload } from '@fwa/core';
import type { ExecRequest, FsError, FsReply, LayerId, ProgramAccess, ProtectedZone } from '@fwa/core';
import type { HostCallRequest, ProcessResult, Workspace } from '@fwa/ports';
import { branded, caseList, check, equal, fail, show, text } from './expect.ts';
import type { ConformanceCase } from './expect.ts';

export interface WorkspaceUnderTest {
  readonly workspace: Workspace;
  /** A writable layer, with the directories every session has in it: the working directory and `site-packages` (7.2). */
  readonly layer: LayerId;
  /** A directory that exists in `layer`; each case makes a directory of its own inside it. */
  readonly base: WorkspacePath;
}

/** The tool the realm's prelude must define for programs to call. */
export const CONFORMANCE_HOST_TOOL = 'read_file';

const path = (value: string): WorkspacePath => branded(WorkspacePath.parse, value);
const count = (value: number): Count => branded(Count.parse, value);

function expectReply<K extends FsReply['kind']>(reply: FsReply, kind: K): Extract<FsReply, { readonly kind: K }> {
  if (reply.kind !== kind) fail(`expected reply ${kind}, got ${show(reply)}`);
  return reply as Extract<FsReply, { readonly kind: K }>;
}

function expectError(reply: FsReply, kind: FsError['kind']): void {
  const failed = expectReply(reply, 'FsFailed');
  if (failed.error.kind !== kind) fail(`expected error ${kind}, got ${show(failed.error)}`);
}

function exited(result: ProcessResult, what: string): void {
  if (result.end.kind !== 'Exited' || result.end.code !== 0) fail(`${what}: expected a clean exit, got ${show(result.end)}; stderr: ${text(result.stderr)}`);
}

export function workspaceConformanceCases(open: () => Promise<WorkspaceUnderTest>, unique: string): readonly ConformanceCase[] {
  const { cases, add } = caseList();
  let opened: Promise<WorkspaceUnderTest> | undefined;
  let serial = 0;

  /** The realm, opened once for the suite, and a new directory in it for the calling case. */
  const subject = async (): Promise<WorkspaceUnderTest & { readonly dir: string; readonly fs: (request: FsRequestOf) => Promise<FsReply>; readonly run: Run }> => {
    opened ??= open();
    const realm = await opened;
    serial += 1;
    const dir = `${realm.base === '/' ? '' : realm.base}/conformance-${unique}-${serial}`;
    const fs = (request: FsRequestOf): Promise<FsReply> => realm.workspace.fs({ ...request, layer: realm.layer } as Parameters<Workspace['fs']>[0]);
    expectReply(await fs({ kind: 'MakeDirectory', path: path(dir) }), 'DirectoryMade');
    const run: Run = (program, options = {}) => {
      serial += 1;
      const request: ExecRequest = {
        execution: branded(EffectId.parse, `conformance-${unique}#${serial}:exec`),
        layer: realm.layer,
        cwd: path(dir),
        program,
        access: options.access ?? { readable: [path('/')], writable: [path(dir)], protected: [] },
        limits: { wallMs: count(30_000), memoryBytes: count(128 * 1024 * 1024), outputBytes: count(64 * 1024), hostCalls: count(50), ...options.limits },
        seed: { time: branded(Millis.parse, 1_700_000_000_000), random: 42 },
      };
      return { request, result: realm.workspace.exec(request, (call) => (options.onHostCall ?? (() => undefined))(call, request)) };
    };
    return { ...realm, dir, fs, run };
  };

  add('Workspace: file operations reach the realm and come back typed (section 6)', async () => {
    const { dir, fs } = await subject();
    const file = path(`${dir}/notes.txt`);
    equal(expectReply(await fs({ kind: 'Write', path: file, content: textPayload('one\ntwo\n'), mode: 'Create', protected: [], guard: { kind: 'Unguarded' } }), 'Written').change.kind, 'Added', 'a new file');
    expectError(await fs({ kind: 'Write', path: file, content: textPayload('again'), mode: 'Create', protected: [], guard: { kind: 'Unguarded' } }), 'AlreadyExists');
    const read = expectReply(await fs({ kind: 'Read', path: file, range: { kind: 'Whole' } }), 'ReadDone');
    equal(text(read.content.bytes), 'one\ntwo\n', 'its content');
    equal(read.info.size, 8, 'its size');
    equal(expectReply(await fs({ kind: 'Edit', path: file, find: 'two', replace: 'three', occurrence: 'ExactlyOne', guard: { kind: 'Unguarded' } }), 'Edited').replacements, 1, 'an edit');
    equal(text(expectReply(await fs({ kind: 'Read', path: file, range: { kind: 'Lines', from: 2, count: 1 } }), 'ReadDone').content.bytes), 'three\n', 'a line range');
    expectReply(await fs({ kind: 'MakeDirectory', path: path(`${dir}/sub`) }), 'DirectoryMade');
    expectReply(await fs({ kind: 'Move', from: file, to: path(`${dir}/sub/moved.txt`), protected: [] }), 'Moved');
    equal(expectReply(await fs({ kind: 'List', path: path(dir), depth: count(2) }), 'Listed').entries.map((entry) => entry.path), [`${dir}/sub`, `${dir}/sub/moved.txt`], 'a listing');
    equal(expectReply(await fs({ kind: 'Glob', base: path(dir), pattern: '**/*.txt' }), 'Globbed').paths, [`${dir}/sub/moved.txt`], 'a glob');
    const grep = expectReply(
      await fs({ kind: 'Grep', base: path(dir), pattern: 'thr', caseSensitive: true, glob: { kind: 'AllFiles' }, limits: { maxMatches: count(10), maxLineLength: count(200) } }),
      'Grepped',
    );
    equal(grep.matches.map((match) => [match.path, match.line, match.text]), [[`${dir}/sub/moved.txt`, 2, 'three']], 'a search');
    expectError(await fs({ kind: 'Read', path: file, range: { kind: 'Whole' } }), 'NotFound');
    expectError(await fs({ kind: 'Remove', path: path(`${dir}/sub`), recursive: false, protected: [] }), 'DirectoryNotEmpty');
    expectReply(await fs({ kind: 'Remove', path: path(`${dir}/sub`), recursive: true, protected: [] }), 'Removed');
    expectError(await fs({ kind: 'Stat', path: path(`${dir}/sub`) }), 'NotFound');
  });

  add('Workspace: JavaScript runs with its output, its value, TypeScript types removed, and the seed for clock and randomness (10, T6)', async () => {
    const { run } = await subject();
    const program = { kind: 'JavaScript' as const, code: 'console.log("hi"); const x: number = 20; return { sum: x + 22, now: Date.now(), r: Math.random() };' };
    const first = await run(program).result;
    const second = await run(program).result;
    exited(first, 'the program');
    equal(text(first.stdout), 'hi\n', 'its output');
    if (first.value.kind !== 'Some' || second.value.kind !== 'Some') return fail('the program returned no value');
    equal((JSON.parse(first.value.value) as { sum: number }).sum, 42, 'its value');
    equal(second.value.value, first.value.value, 'the same seed gives the same clock and random values');
  });

  add('Workspace: a tool call from code leaves the realm as a host call; results reach the program in the agent\'s order (T6)', async () => {
    const { workspace, run } = await subject();
    const calls: string[] = [];
    const code = `const [a, b] = await Promise.all([tools.${CONFORMANCE_HOST_TOOL}({ path: "one" }), tools.${CONFORMANCE_HOST_TOOL}({ path: "two" })]);
let thrown = ""; try { await tools.${CONFORMANCE_HOST_TOOL}({ path: "fails" }); } catch (error) { thrown = error.message; }
const denied = await tools.${CONFORMANCE_HOST_TOOL}({ path: "denied" });
return { a, b, thrown, denied: denied.kind };`;
    const answer = (call: HostCallRequest, request: ExecRequest): void => {
      const args = text(call.args.bytes);
      calls.push(`${call.index} ${call.tool} ${args}`);
      if (args.includes('"fails"')) workspace.hostReturn(request.execution, call.index, call.index, { kind: 'Failed', content: textPayload('it broke') });
      else if (args.includes('"denied"')) workspace.hostReturn(request.execution, call.index, call.index, { kind: 'Denied', denial: { kind: 'ToolNotInManifest', tool: CONFORMANCE_HOST_TOOL } });
      // The second call's result arrives first, and is recorded first: the program is given it first.
      else if (call.index === 1) {
        workspace.hostReturn(request.execution, 1, 0, { kind: 'Returned', content: jsonPayload('"second"') });
        workspace.hostReturn(request.execution, 0, 1, { kind: 'Returned', content: jsonPayload('"first"') });
      }
    };
    const result = await run({ kind: 'JavaScript', code }, { onHostCall: answer }).result;
    exited(result, 'the program');
    equal(calls, [`0 ${CONFORMANCE_HOST_TOOL} {"path":"one"}`, `1 ${CONFORMANCE_HOST_TOOL} {"path":"two"}`, `2 ${CONFORMANCE_HOST_TOOL} {"path":"fails"}`, `3 ${CONFORMANCE_HOST_TOOL} {"path":"denied"}`], 'the calls, numbered');
    if (result.value.kind !== 'Some') return fail('no value');
    equal(JSON.parse(result.value.value), { a: 'first', b: 'second', thrown: 'it broke', denied: 'Denied' }, 'what the program was given');
  });

  add('Workspace: a text result reaches the program as a string even when it looks like JSON; a JSON result as a value (section 10)', async () => {
    const { workspace, run } = await subject();
    const code = `const file = await tools.${CONFORMANCE_HOST_TOOL}({ path: "file" });
const number = await tools.${CONFORMANCE_HOST_TOOL}({ path: "number" });
const structured = await tools.${CONFORMANCE_HOST_TOOL}({ path: "structured" });
return { file: typeof file, fileText: file, number: typeof number, structured: typeof structured, a: structured.a };`;
    const answer = (call: HostCallRequest, request: ExecRequest): void => {
      const args = text(call.args.bytes);
      const content = args.includes('"file"') ? textPayload('{"a":1}') : args.includes('"number"') ? textPayload('42') : jsonPayload('{"a":1}');
      workspace.hostReturn(request.execution, call.index, call.index, { kind: 'Returned', content });
    };
    const result = await run({ kind: 'JavaScript', code }, { onHostCall: answer }).result;
    exited(result, 'the program');
    if (result.value.kind !== 'Some') return fail('no value');
    equal(JSON.parse(result.value.value), { file: 'string', fileText: '{"a":1}', number: 'string', structured: 'object', a: 1 }, 'what the program was given');
  });

  add('Workspace: Python runs against the same files, and the run reports what it changed (7.2)', async () => {
    const { dir, fs, run } = await subject();
    expectReply(await fs({ kind: 'Write', path: path(`${dir}/in.txt`), content: textPayload('from the agent'), mode: 'Create', protected: [], guard: { kind: 'Unguarded' } }), 'Written');
    const result = await run({ kind: 'Python', code: 'import os\nprint(open("in.txt").read())\nopen("out.txt", "w").write("from python")\nprint(sorted(os.listdir(".")))' }).result;
    exited(result, 'the program');
    equal(text(result.stdout), "from the agent\n['in.txt', 'out.txt']\n", 'its output');
    equal(result.changes.map((change) => [change.kind, change.path]), [['Added', `${dir}/out.txt`]], 'what it changed');
    equal(text(expectReply(await fs({ kind: 'Read', path: path(`${dir}/out.txt`), range: { kind: 'Whole' } }), 'ReadDone').content.bytes), 'from python', 'the file, read through the port');
  });

  add('Workspace: the shell and the WASI tools run, with their exit status (7.4, D5)', async () => {
    const { dir, fs, run } = await subject();
    const shell = await run({ kind: 'Shell', command: 'printf "b,2\\na,1\\n" > data.csv && sort data.csv | awk -F, \'{ n += $2 } END { print n }\'; false || echo "status $?"' }).result;
    exited(shell, 'the shell');
    equal(text(shell.stdout), '3\nstatus 1\n', 'a pipeline through a built-in and a tool');
    equal(text(expectReply(await fs({ kind: 'Read', path: path(`${dir}/data.csv`), range: { kind: 'Whole' } }), 'ReadDone').content.bytes), 'b,2\na,1\n', 'a redirection wrote a file');
    const failing = await run({ kind: 'Shell', command: 'exit 3' }).result;
    equal(failing.end, { kind: 'Exited', code: 3 }, 'an exit status');
    const tool = await run({ kind: 'Wasi', tool: 'awk', args: ['{ print toupper($0) }'], stdin: 'hello\n' }).result;
    exited(tool, 'awk run by name');
    equal(text(tool.stdout), 'HELLO\n', 'its output');
  });

  add('Workspace: a program sees and writes only the paths its caller may (L1, O1)', async () => {
    const { dir, fs, run } = await subject();
    for (const sub of ['pub', 'pub/out', 'private']) expectReply(await fs({ kind: 'MakeDirectory', path: path(`${dir}/${sub}`) }), 'DirectoryMade');
    expectReply(await fs({ kind: 'Write', path: path(`${dir}/pub/readme`), content: textPayload('public'), mode: 'Create', protected: [], guard: { kind: 'Unguarded' } }), 'Written');
    expectReply(await fs({ kind: 'Write', path: path(`${dir}/private/key`), content: textPayload('secret'), mode: 'Create', protected: [], guard: { kind: 'Unguarded' } }), 'Written');
    const access: ProgramAccess = { readable: [path(`${dir}/pub`)], writable: [path(`${dir}/pub/out`)], protected: [] };
    const code = [
      'import os',
      'def attempt(run):',
      '    try:',
      '        return run()',
      '    except OSError as error:',
      '        return type(error).__name__',
      `print(open("${dir}/pub/readme").read())`,
      `print(attempt(lambda: open("${dir}/private/key").read()))`,
      `print(attempt(lambda: open("${dir}/pub/readme", "w").write("x")))`,
      `print(open("${dir}/pub/out/result", "w").write("made"))`,
    ].join('\n');
    const result = await run({ kind: 'Python', code }, { access }).result;
    exited(result, 'the program');
    const lines = text(result.stdout).trim().split('\n');
    equal(lines[0], 'public', 'a readable file');
    equal(lines[1], 'FileNotFoundError', 'a path outside what it may read does not exist for it');
    check((lines[2] ?? '').endsWith('Error'), `a readable path outside its write scope cannot be written (got ${lines[2] ?? ''})`);
    equal(lines[3], '4', 'a writable path');
    equal(result.changes.map((change) => change.path), [`${dir}/pub/out/result`], 'the one change');
    equal(text(expectReply(await fs({ kind: 'Read', path: path(`${dir}/pub/readme`), range: { kind: 'Whole' } }), 'ReadDone').content.bytes), 'public', 'untouched');
  });

  add('Workspace: a file in a read-only zone is not written, truncated, renamed, removed or chmodded by a program, and a directory holding one is not moved or removed whole (18.4, 30.1)', async () => {
    const { dir, fs, run } = await subject();
    for (const sub of ['kept', 'kept/deep', 'free']) expectReply(await fs({ kind: 'MakeDirectory', path: path(`${dir}/${sub}`) }), 'DirectoryMade');
    for (const file of ['kept/deep/CODEOWNERS', 'free/notes']) expectReply(await fs({ kind: 'Write', path: path(`${dir}/${file}`), content: textPayload('as it was\n'), mode: 'Create', protected: [], guard: { kind: 'Unguarded' } }), 'Written');
    const zones: readonly ProtectedZone[] = [{ kind: 'Project', root: path(dir), readOnly: ['**/CODEOWNERS'] }];
    // The workspace's own operations: what a directory holds is checked, where it is and where it would go.
    for (const request of [
      { kind: 'Move', from: path(`${dir}/kept`), to: path(`${dir}/elsewhere`), protected: zones },
      { kind: 'Move', from: path(`${dir}/free/notes`), to: path(`${dir}/free/CODEOWNERS`), protected: zones },
      { kind: 'Remove', path: path(`${dir}/kept`), recursive: true, protected: zones },
    ] as const) {
      const refused = await fs(request);
      check(refused.kind === 'FsFailed' && refused.error.kind === 'ProtectedPath', `${request.kind} is refused for the zone (got ${show(refused)})`);
    }
    expectReply(await fs({ kind: 'Move', from: path(`${dir}/free/notes`), to: path(`${dir}/free/moved`), protected: zones }), 'Moved');
    // A program, however it goes about it, with the same zones in its access.
    const access: ProgramAccess = { readable: [path('/')], writable: [path(dir)], protected: zones };
    const code = [
      'import os',
      'def attempt(run):',
      '    try:',
      '        run()',
      '        return "changed"',
      '    except OSError as error:',
      '        return type(error).__name__',
      `target = "${dir}/kept/deep/CODEOWNERS"`,
      'def append():',
      '    with open(target, "a") as appended:',
      '        appended.write("x")',
      'print(open(target).read().strip())',
      'print(attempt(lambda: open(target, "w").write("x")))',
      // Buffered: the write reaches the workspace when the file is closed.
      'print(attempt(append))',
      'print(attempt(lambda: os.rename(target, target + ".old")))',
      'print(attempt(lambda: os.remove(target)))',
      'print(attempt(lambda: os.chmod(target, 0o600)))',
      `print(attempt(lambda: os.rename("${dir}/kept", "${dir}/gone")))`,
      `print(attempt(lambda: open("${dir}/free/made", "w").write("made")))`,
    ].join('\n');
    const result = await run({ kind: 'Python', code }, { access }).result;
    exited(result, 'the program');
    const lines = text(result.stdout).trim().split('\n');
    equal(lines[0], 'as it was', 'a file in a zone is read');
    for (const [index, what] of ['a write', 'an append', 'a rename', 'a removal', 'a chmod', 'a rename of the directory holding it'].entries()) {
      check((lines[index + 1] ?? '').endsWith('Error'), `${what} is refused (got ${lines[index + 1] ?? ''})`);
    }
    equal(lines[7], 'changed', 'a file outside the zone is written');
    check(text(result.stderr).includes(`fwa: refused: ${dir}/kept/deep/CODEOWNERS is read-only: project.protectedPaths protects it ("**/CODEOWNERS")`), `the error output names the path and the setting (got ${text(result.stderr)})`);
    const shell = await run({ kind: 'Shell', command: 'echo x > kept/deep/CODEOWNERS; echo status $?' }, { access }).result;
    equal(text(shell.stdout), 'status 1\n', 'a redirection into the zone fails');
    check(text(shell.stderr).includes(`fwa: refused: ${dir}/kept/deep/CODEOWNERS is read-only`), `the shell's error output names it (got ${text(shell.stderr)})`);
    equal(text(expectReply(await fs({ kind: 'Read', path: path(`${dir}/kept/deep/CODEOWNERS`), range: { kind: 'Whole' } }), 'ReadDone').content.bytes), 'as it was\n', 'untouched');
  });

  add('Workspace: where a zone lets the agent only add files, a new file is made and written, and one that was there is not written, renamed or removed, by a tool or a program (18.4)', async () => {
    const { dir, fs, run } = await subject();
    for (const sub of ['p.1', 'p.1/docs', 'p.1/test']) expectReply(await fs({ kind: 'MakeDirectory', path: path(`${dir}/${sub}`) }), 'DirectoryMade');
    for (const file of ['p.1/test/old.test.ts', 'p.1/docs/a.test.ts']) expectReply(await fs({ kind: 'Write', path: path(`${dir}/${file}`), content: textPayload('as it was\n'), mode: 'Create', protected: [], guard: { kind: 'Unguarded' } }), 'Written');
    const zones: readonly ProtectedZone[] = [{ kind: 'SelfCheckout', root: path(dir), writable: ['docs/**'], createOnly: ['test/**'], denied: [] }];
    const old = path(`${dir}/p.1/test/old.test.ts`);
    // The workspace's own operations.
    for (const mode of ['CreateOrOverwrite', 'Overwrite'] as const) {
      const refused = await fs({ kind: 'Write', path: old, content: textPayload('changed'), mode, protected: zones, guard: { kind: 'Unguarded' } });
      check(refused.kind === 'FsFailed' && refused.error.kind === 'ProtectedPath', `a ${mode} write of a file that is there is refused (got ${show(refused)})`);
    }
    for (const request of [
      { kind: 'Move', from: old, to: path(`${dir}/p.1/test/renamed.test.ts`), protected: zones },
      { kind: 'Remove', path: old, recursive: false, protected: zones },
      { kind: 'Remove', path: path(`${dir}/p.1/test`), recursive: true, protected: zones },
    ] as const) {
      const refused = await fs(request);
      check(refused.kind === 'FsFailed' && refused.error.kind === 'ProtectedPath', `${request.kind} is refused for the zone (got ${show(refused)})`);
    }
    expectReply(await fs({ kind: 'Write', path: path(`${dir}/p.1/test/new.test.ts`), content: textPayload('new'), mode: 'CreateOrOverwrite', protected: zones, guard: { kind: 'Unguarded' } }), 'Written');
    expectReply(await fs({ kind: 'Move', from: path(`${dir}/p.1/docs/a.test.ts`), to: path(`${dir}/p.1/test/moved.test.ts`), protected: zones }), 'Moved');
    // A program, with the same zones in its access: what it makes it may go on writing.
    const access: ProgramAccess = { readable: [path('/')], writable: [path(dir)], protected: zones };
    const code = [
      'import os',
      'def attempt(run):',
      '    try:',
      '        run()',
      '        return "changed"',
      '    except OSError as error:',
      '        return type(error).__name__',
      `old = "${dir}/p.1/test/old.test.ts"`,
      `made = "${dir}/p.1/test/made.test.ts"`,
      'def make():',
      '    with open(made, "w") as file:',
      '        file.write("one")',
      'def append():',
      '    with open(made, "a") as file:',
      '        file.write(" two")',
      'print(attempt(make))',
      'print(attempt(append))',
      'print(attempt(lambda: open(old, "w").write("x")))',
      'print(attempt(lambda: os.rename(old, old + ".gone")))',
      'print(attempt(lambda: os.remove(old)))',
      'print(open(made).read())',
    ].join('\n');
    const result = await run({ kind: 'Python', code }, { access }).result;
    exited(result, 'the program');
    const lines = text(result.stdout).trim().split('\n');
    equal(lines[0], 'changed', 'a new file is made');
    equal(lines[1], 'changed', 'the file this run made is written again');
    for (const [index, what] of ['a write', 'a rename', 'a removal'].entries()) {
      check((lines[index + 2] ?? '').endsWith('Error'), `${what} of a file that was there is refused (got ${lines[index + 2] ?? ''})`);
    }
    equal(lines[5], 'one two', 'what the program wrote');
    check(text(result.stderr).includes(`fwa: refused: ${dir}/p.1/test/old.test.ts is a file that is there already`), `the error output names the path (got ${text(result.stderr)})`);
    equal(text(expectReply(await fs({ kind: 'Read', path: old, range: { kind: 'Whole' } }), 'ReadDone').content.bytes), 'as it was\n', 'untouched');
  });

  add('Workspace: a wheel is checked against its hash, unpacked into site-packages, imported, and not unpacked twice (S10)', async () => {
    const { workspace, layer, run } = await subject();
    const module = `conformance_${unique}_${serial}`;
    const fileName = `${module}-1.0-py3-none-any.whl`;
    const wheel = storedZip([
      [`${module}/__init__.py`, 'VALUE = 42\n'],
      [`${module}-1.0.dist-info/METADATA`, `Metadata-Version: 2.1\nName: ${module}\nVersion: 1.0\n`],
      [`${module}-1.0.dist-info/RECORD`, ''],
    ]);
    const refused = await workspace.installWheel({ layer, target: 'SitePackages', fileName, sha256: branded(Sha256.parse, '0'.repeat(64)), wheel, record: 'name: numpy\n' });
    equal(refused.kind, 'InstallFailed', 'a wheel whose bytes are not the ones the hash names');
    const installed = await workspace.installWheel({ layer, target: 'SitePackages', fileName, sha256: hashBytes(wheel), wheel, record: 'name: numpy\n' });
    equal(installed.kind, 'Installed', `the wheel (${show(installed)})`);
    equal((await workspace.installWheel({ layer, target: 'SitePackages', fileName, sha256: hashBytes(wheel), wheel, record: 'name: numpy\n' })).kind, 'AlreadyInstalled', 'the same wheel again');
    const imported = await run({ kind: 'Python', code: `import ${module}\nprint(${module}.VALUE)` }).result;
    exited(imported, 'the import');
    equal(text(imported.stdout), '42\n', 'what the package defines');
  });

  add('Workspace: each limit ends a program with a reported end (S7)', async () => {
    const { run } = await subject();
    equal((await run({ kind: 'JavaScript', code: 'for (;;) {}' }, { limits: { wallMs: count(300) } }).result).end, { kind: 'LimitExceeded', limit: 'Time' }, 'time');
    equal(
      (await run({ kind: 'JavaScript', code: 'const a = []; for (;;) a.push(new Array(1e5).fill(1));' }, { limits: { memoryBytes: count(16 * 1024 * 1024) } }).result).end,
      { kind: 'LimitExceeded', limit: 'Memory' },
      'memory',
    );
    const noisy = await run({ kind: 'JavaScript', code: 'for (;;) console.log("x".repeat(1000));' }, { limits: { outputBytes: count(4096) } }).result;
    equal(noisy.end, { kind: 'LimitExceeded', limit: 'Output' }, 'output');
    equal(noisy.stdout.length, 4096, 'output is cut at the cap');
  });

  add('Workspace: a program that will not stop is ended by the hard kill; what was committed is there and the next request is served (7.1, S4)', async () => {
    const { dir, fs, run } = await subject();
    expectReply(await fs({ kind: 'Write', path: path(`${dir}/kept.txt`), content: textPayload('written before the kill'), mode: 'Create', protected: [], guard: { kind: 'Unguarded' } }), 'Written');
    // A Python sleep cannot be interrupted from inside the realm: only the hard kill ends it.
    const stuck = await run({ kind: 'Python', code: 'import time\ntime.sleep(120)' }, { limits: { wallMs: count(8_000) } }).result;
    equal(stuck.end.kind, 'Killed', 'the end');
    equal(text(expectReply(await fs({ kind: 'Read', path: path(`${dir}/kept.txt`), range: { kind: 'Whole' } }), 'ReadDone').content.bytes), 'written before the kill', 'a new realm opened the same database');
    exited(await run({ kind: 'JavaScript', code: 'return 1;' }).result, 'the next program');
  });

  return cases;
}

/** A zip archive of stored (uncompressed) entries: the smallest valid wheel. */
function storedZip(entries: readonly (readonly [string, string])[]): Uint8Array {
  const encoder = new TextEncoder();
  const u16 = (value: number): number[] => [value & 0xff, (value >>> 8) & 0xff];
  const u32 = (value: number): number[] => [value & 0xff, (value >>> 8) & 0xff, (value >>> 16) & 0xff, (value >>> 24) & 0xff];
  const parts: number[] = [];
  const directory: number[] = [];
  for (const [name, content] of entries) {
    const nameBytes = [...encoder.encode(name)];
    const data = [...encoder.encode(content)];
    const common = [...u16(20), ...u16(0x0800), ...u16(0), ...u16(0), ...u16(0x21), ...u32(crc32(data)), ...u32(data.length), ...u32(data.length), ...u16(nameBytes.length)];
    directory.push(...u32(0x02014b50), ...u16((3 << 8) | 20), ...common, ...u16(0), ...u16(0), ...u16(0), ...u16(0), ...u32(((0o100000 | 0o644) << 16) >>> 0), ...u32(parts.length), ...nameBytes);
    parts.push(...u32(0x04034b50), ...common, ...u16(0), ...nameBytes, ...data);
  }
  return Uint8Array.from([...parts, ...directory, ...u32(0x06054b50), ...u16(0), ...u16(0), ...u16(entries.length), ...u16(entries.length), ...u32(directory.length), ...u32(parts.length), ...u16(0)]);
}

function crc32(bytes: readonly number[]): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/** A file request without its layer: the suite works in the subject's one layer. */
type FsRequestOf = DistributiveOmit<Parameters<Workspace['fs']>[0], 'layer'>;
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

interface RunOptions {
  readonly access?: ProgramAccess;
  readonly limits?: Partial<ExecRequest['limits']>;
  readonly onHostCall?: (call: HostCallRequest, request: ExecRequest) => void;
}

type Run = (program: ExecRequest['program'], options?: RunOptions) => { readonly request: ExecRequest; readonly result: Promise<ProcessResult> };
