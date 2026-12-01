// The shell (T8) through a real realm: the command language, the built-in
// commands, the path rules and the limits.

import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { Count, EffectId, Millis, WorkspacePath, textPayload, utf8Decode } from '@fwa/core';
import type { ExecRequest, LayerId } from '@fwa/core';
import { NodeWorkspace } from '../src/index.ts';
import { tempDirectory, workspaceOptions } from './support.ts';

function must<T>(result: { ok: true; value: T } | { ok: false }): T {
  if (result.ok) return result.value;
  throw new Error('test value did not parse');
}
const path = (text: string) => must(WorkspacePath.parse(text));
const count = (n: number) => must(Count.parse(n));
const text = (bytes: Uint8Array): string => {
  const decoded = utf8Decode(bytes);
  return decoded.kind === 'Text' ? decoded.text : '<binary>';
};

let counter = 0;
const EVERYTHING: ExecRequest['access'] = { readable: [path('/')], writable: [path('/workspace')] };
function request(layer: LayerId, command: string, limits: Partial<ExecRequest['limits']> = {}, access: ExecRequest['access'] = EVERYTHING, cwd = '/workspace'): ExecRequest {
  return {
    execution: must(EffectId.parse(`main#${++counter}:exec`)),
    layer,
    cwd: path(cwd),
    program: { kind: 'Shell', command },
    access,
    limits: { wallMs: count(20_000), memoryBytes: count(32 * 1024 * 1024), outputBytes: count(64 * 1024), hostCalls: count(50), ...limits },
    seed: { time: must(Millis.parse(1_700_000_000_000)), random: 42 },
  };
}

const directory = tempDirectory('shell');
const { workspace, root } = await NodeWorkspace.open(workspaceOptions(directory, ''));
after(() => workspace.terminate());

interface Ran {
  readonly code: number;
  readonly out: string;
  readonly err: string;
}

async function sh(command: string): Promise<Ran> {
  const result = await workspace.exec(request(root, command), () => undefined);
  if (result.end.kind !== 'Exited') throw new Error(`"${command}" ended ${JSON.stringify(result.end)}: ${text(result.stderr)}`);
  return { code: result.end.code, out: text(result.stdout), err: text(result.stderr) };
}

/** Runs a command that must succeed and gives what it printed. */
async function out(command: string): Promise<string> {
  const ran = await sh(command);
  assert.equal(ran.code, 0, `"${command}" failed: ${ran.err}`);
  assert.equal(ran.err, '', command);
  return ran.out;
}

async function read(name: string): Promise<string> {
  const reply = await workspace.fs({ kind: 'Read', layer: root, path: path(name), range: { kind: 'Whole' } });
  if (reply.kind !== 'ReadDone') throw new Error(`${name} could not be read`);
  return text(reply.content.bytes);
}

test('T8: output, quoting, variables and the exit status', async () => {
  assert.equal(await out('echo hello   world'), 'hello world\n');
  assert.equal(await out(`echo 'a   b' "c   d"`), 'a   b c   d\n');
  assert.equal(await out('NAME=agent; echo "hi $NAME" \'$NAME\' ${NAME}s'), 'hi agent $NAME agents\n');
  assert.equal(await out('X="a   b"; echo $X; echo "$X"'), 'a b\na   b\n', 'an unquoted value splits at white space');
  assert.equal(await out('echo -n no-newline'), 'no-newline');
  assert.equal(await out('printf "%s=%d\\n" a 1 b 2'), 'a=1\nb=2\n');
  assert.equal(await out('false; echo $?; true; echo $?'), '1\n0\n');
  assert.equal(await out('echo $UNSET_VARIABLE.'), '.\n');
  assert.equal(await out('pwd'), '/workspace\n');
  assert.deepEqual(await sh('exit 7'), { code: 7, out: '', err: '' });
  assert.equal((await sh('false')).code, 1);
  assert.equal((await sh('true && false || exit 3; echo not reached')).code, 3);
});

test('T8: && || ; and ! follow the status', async () => {
  assert.equal(await out('true && echo yes || echo no'), 'yes\n');
  assert.equal(await out('false && echo yes || echo no'), 'no\n');
  assert.equal(await out('! false && echo negated'), 'negated\n');
  assert.equal(await out('false; echo still runs'), 'still runs\n');
});

test('T8: files, redirections and here-documents', async () => {
  assert.equal(await out('mkdir -p a/b/c && echo one > a/b/c/f.txt && echo two >> a/b/c/f.txt && cat a/b/c/f.txt'), 'one\ntwo\n');
  assert.equal(await read('/workspace/a/b/c/f.txt'), 'one\ntwo\n');
  const refused = await sh('cat <<END > doc.txt\nline $((0))\nEND');
  assert.equal(refused.code, 2, 'arithmetic in a here-document is refused');
  assert.match(refused.err, /arithmetic/);
});

test('T8: here-documents expand variables unless the word is quoted', async () => {
  assert.equal(await out('W=world; cat <<END > doc.txt\nhello $W\nEND\ncat doc.txt'), 'hello world\n');
  assert.equal(await out("W=world; cat <<'END'\nhello $W\nEND"), 'hello $W\n');
  assert.equal(await out('cat <<< "from a string"'), 'from a string\n');
  assert.equal(await out('wc -l < doc.txt'), '1\n');
  assert.equal(await out('ls nowhere 2> errors.txt; cat errors.txt | wc -l'), '1\n');
  assert.equal(await out('ls nowhere 2>&1 | wc -l'), '1\n');
  assert.equal(await out('echo quiet > /dev/null'), '');
  assert.equal((await sh('echo to-stderr >&2')).err, 'to-stderr\n');
});

test('T8: cp, mv, rm, touch, ls and find', async () => {
  await out('mkdir -p tree/sub && echo x > tree/one.txt && echo y > tree/sub/two.md && touch tree/.hidden');
  assert.equal(await out('ls tree'), 'one.txt\nsub\n');
  assert.equal(await out('ls -a tree'), '.hidden\none.txt\nsub\n');
  assert.match(await out('ls -l tree/one.txt'), /^- +2 tree\/one\.txt\n$/);
  assert.equal(await out('cp -r tree copy && find copy -type f | sort'), 'copy/.hidden\ncopy/one.txt\ncopy/sub/two.md\n');
  assert.equal(await out('find tree -name "*.md"'), 'tree/sub/two.md\n');
  assert.equal(await out('find tree -maxdepth 1 -type d'), 'tree\ntree/sub\n');
  assert.equal(await out('mv copy/one.txt copy/sub/ && ls copy/sub'), 'one.txt\ntwo.md\n');
  assert.equal(await out('mv copy moved && ls -d moved'), 'moved\n');
  const refused = await sh('rm moved');
  assert.equal(refused.code, 1);
  assert.match(refused.err, /is a directory/);
  assert.equal(await out('rm -rf moved && test ! -e moved && echo gone'), 'gone\n');
  assert.equal(await out('rm -f never-existed'), '');
  assert.equal((await sh('rm never-existed')).code, 1);
  assert.equal((await sh('cp tree elsewhere')).code, 1, 'a directory needs -r');
});

test('T8: file-name patterns match files, skip dot files, and stay as written when nothing matches', async () => {
  await out('mkdir -p pat && touch pat/a.ts pat/b.ts pat/c.md pat/.d.ts');
  assert.equal(await out('echo pat/*.ts'), 'pat/a.ts pat/b.ts\n');
  assert.equal(await out('echo pat/.*.ts'), 'pat/.d.ts\n');
  assert.equal(await out('echo pat/*.zip'), 'pat/*.zip\n');
  assert.equal(await out('echo "pat/*.ts"'), 'pat/*.ts\n', 'a quoted pattern is not matched');
  assert.equal(await out('cd pat && echo *.md'), 'c.md\n');
});

test('T8: text commands', async () => {
  await out('printf "pear\\napple\\nfig\\napple\\n" > fruit.txt');
  assert.equal(await out('sort fruit.txt | uniq'), 'apple\nfig\npear\n');
  assert.equal(await out('sort fruit.txt | uniq -c | sort -rn | head -n 1'), '      2 apple\n');
  assert.equal(await out('sort -u -r fruit.txt'), 'pear\nfig\napple\n');
  assert.equal(await out('head -n 2 fruit.txt'), 'pear\napple\n');
  assert.equal(await out('tail -2 fruit.txt'), 'fig\napple\n');
  assert.equal(await out('wc -l fruit.txt'), '4 fruit.txt\n');
  assert.equal(await out('cat fruit.txt | wc -w'), '4\n');
  assert.equal(await out('grep -n app fruit.txt'), '2:apple\n4:apple\n');
  assert.equal(await out('grep -c app fruit.txt'), '2\n');
  assert.equal(await out('grep -v -i APP fruit.txt'), 'pear\nfig\n');
  assert.equal((await sh('grep -q banana fruit.txt')).code, 1);
  assert.equal(await out('mkdir -p g && cp fruit.txt g/ && grep -rl fig g'), 'g/fruit.txt\n');
  assert.equal(await out('echo "a:b:c" | cut -d : -f 1,3'), 'a:c\n');
  assert.equal(await out('echo hello | tr a-z A-Z'), 'HELLO\n');
  assert.equal(await out('echo hello | tr -d l'), 'heo\n');
  assert.equal(await out('echo "one two" | sed "s/one/1/; s/two/2/"'), '1 2\n');
  assert.equal(await out("sed -n '2,3p' fruit.txt"), 'apple\nfig\n');
  assert.equal(await out("sed -E 's/(a)(p+)/\\2\\1/g' fruit.txt | head -n 2"), 'pear\nppale\n');
  assert.equal(await out("sed -i '/fig/d' fruit.txt && cat fruit.txt"), 'pear\napple\napple\n');
  assert.equal(await out('seq 3 | xargs echo n:'), 'n: 1 2 3\n');
  assert.equal(await out('seq 4 | xargs -n 2 echo'), '1 2\n3 4\n');
  assert.equal(await out('echo data | tee t1.txt t2.txt && cat t1.txt t2.txt'), 'data\ndata\ndata\n');
  assert.equal(await out('basename /a/b/c.ts .ts; dirname /a/b/c.ts'), 'c\n/a/b\n');
});

test('T8: command substitution and tests', async () => {
  assert.equal(await out('echo "count: $(seq 5 | wc -l)"'), 'count: 5\n');
  assert.equal(await out('N=$(echo 3); test "$N" -gt 2 && echo big'), 'big\n');
  assert.equal(await out('[ -f fruit.txt ] && [ -d g ] && [ ! -e nothing ] && echo ok'), 'ok\n');
  assert.equal(await out('[ "a" = "a" -a -n "x" ] && echo both'), 'both\n');
  assert.equal(await out('cat $(find g -type f)'), 'pear\napple\nfig\napple\n');
});

test('principle 1: a command or option that does not exist is an error that says so', async () => {
  const missing = await sh('git status');
  assert.equal(missing.code, 127);
  assert.match(missing.err, /git: .*not.*command/i);
  const option = await sh('ls --color');
  assert.equal(option.code, 2);
  assert.match(option.err, /unknown option/);
  const syntax = await sh('for f in *; do echo $f; done');
  assert.equal(syntax.code, 2);
  assert.match(syntax.err, /does not support/);
  assert.match(await out('help'), /Built-in commands/);
});

test('the run reports the files it changed', async () => {
  const result = await workspace.exec(request(root, 'echo new > report-added.txt; echo more >> fruit.txt; rm t2.txt'), () => undefined);
  assert.deepEqual(result.end, { kind: 'Exited', code: 0 });
  assert.deepEqual(
    result.changes.map((change) => [change.kind, change.path]).sort(),
    [
      ['Added', '/workspace/report-added.txt'],
      ['Modified', '/workspace/fruit.txt'],
      ['Removed', '/workspace/t2.txt'],
    ].sort(),
  );
});

test('L1: a command sees and writes only the paths its agent may', async () => {
  for (const made of ['/workspace/pub', '/workspace/pub/out', '/workspace/private']) {
    assert.equal((await workspace.fs({ kind: 'MakeDirectory', layer: root, path: path(made) })).kind, 'DirectoryMade');
  }
  assert.equal((await workspace.fs({ kind: 'Write', layer: root, path: path('/workspace/pub/readme'), content: textPayload('public\n'), mode: 'Create' })).kind, 'Written');
  assert.equal((await workspace.fs({ kind: 'Write', layer: root, path: path('/workspace/private/key'), content: textPayload('secret\n'), mode: 'Create' })).kind, 'Written');
  const access = { readable: [path('/workspace/pub')], writable: [path('/workspace/pub/out')] };
  const run = async (command: string) => {
    const result = await workspace.exec(request(root, command, {}, access, '/workspace/pub'), () => undefined);
    assert.equal(result.end.kind, 'Exited', command);
    return { code: result.end.kind === 'Exited' ? result.end.code : -1, out: text(result.stdout), err: text(result.stderr), changes: result.changes };
  };
  assert.equal((await run('cat readme')).out, 'public\n');
  const hidden = await run('cat ../private/key');
  assert.equal(hidden.code, 1);
  assert.equal(hidden.out, '');
  assert.equal((await run('ls /workspace')).out, 'pub\n', 'a directory on the way lists only what leads somewhere readable');
  assert.equal((await run('grep -r secret /workspace')).code, 1);
  assert.equal((await run('echo x > readme')).code, 1, 'a readable path outside the write scope cannot be written');
  assert.equal((await run('rm readme')).code, 1);
  assert.equal((await run('echo x > ../private/new')).code, 1);
  const made = await run('cp readme out/copy && cat out/copy');
  assert.equal(made.out, 'public\n');
  assert.deepEqual(made.changes.map((change) => [change.kind, change.path]), [['Added', '/workspace/pub/out/copy']]);
  assert.equal(await read('/workspace/pub/readme'), 'public\n');
});

test('S7: the time limit, the memory ceiling and the output cap end a run', async () => {
  const slow = await workspace.exec(request(root, 'seq 100000000 > /dev/null', { wallMs: count(300) }), () => undefined);
  assert.deepEqual(slow.end, { kind: 'LimitExceeded', limit: 'Time' });
  const big = await workspace.exec(request(root, 'seq 10000000 | sort', { memoryBytes: count(1024 * 1024) }), () => undefined);
  assert.deepEqual(big.end, { kind: 'LimitExceeded', limit: 'Memory' });
  const noisy = await workspace.exec(request(root, 'seq 100000', { outputBytes: count(4096) }), () => undefined);
  assert.deepEqual(noisy.end, { kind: 'LimitExceeded', limit: 'Output' });
  assert.ok(noisy.stdout.length <= 4096);
  assert.equal(await out('echo the realm still answers'), 'the realm still answers\n');
});

test('a large file goes through a pipeline a piece at a time', async () => {
  // 20000 lines of 100 bytes: two megabytes, more than one chunk of the file store.
  await out(`seq 20000 | sed 's/$/ ${'x'.repeat(90)}/' > big.txt`);
  assert.equal(await out('wc -l < big.txt'), '20000\n');
  assert.equal(await out('grep -c "^1999[0-9] " big.txt'), '10\n');
  assert.equal(await out('tail -n 1 big.txt | cut -d " " -f 1'), '20000\n');
  assert.equal(await out('cp big.txt big2.txt && wc -c < big2.txt'), `${20000 * 92 + 88894}\n`);
  const squeeze = await sh('echo a | tr -s a');
  assert.equal(squeeze.code, 2, 'an option the command does not have is refused, not ignored');
});
