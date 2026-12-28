import assert from 'node:assert/strict';
import { test } from 'node:test';

import { MAX_HERE_DOCUMENTS, MAX_SUBSTITUTION_DEPTH, describeShellSyntaxError, hasGlobCharacters, parseShell } from '../src/index.ts';
import type { Script, ShellSyntaxError } from '../src/index.ts';

function script(text: string): Script {
  const parsed = parseShell(text);
  if (!parsed.ok) throw new Error(`"${text}" did not parse: ${describeShellSyntaxError(parsed.error)}`);
  return parsed.value;
}

function refusal(text: string): ShellSyntaxError {
  const parsed = parseShell(text);
  if (parsed.ok) throw new Error(`"${text}" parsed, and should not have`);
  return parsed.error;
}

test('T8: words, quotes and variables keep their kinds', () => {
  const parsed = script(`echo plain 'single $x' "double $x" $x \${y} $?`);
  const command = parsed.steps[0]?.pipeline.commands[0];
  assert.ok(command !== undefined);
  assert.deepEqual(
    command.words.map((word) => word.parts.map((part) => part.kind)),
    [['Bare'], ['Bare'], ['Literal'], ['Literal', 'Variable'], ['Variable'], ['Variable'], ['Status']],
  );
  const quoted = command.words[3]?.parts[1];
  const bare = command.words[4]?.parts[0];
  assert.ok(quoted?.kind === 'Variable' && quoted.quoted && quoted.name === 'x');
  assert.ok(bare?.kind === 'Variable' && !bare.quoted);
});

test('T8: pipelines, connectors, negation and assignments', () => {
  const parsed = script('A=1 B=two cmd | next && ! third || fourth; fifth\nsixth # a comment');
  assert.deepEqual(
    parsed.steps.map((step) => [step.connector, step.pipeline.negated, step.pipeline.commands.length]),
    [
      ['Then', false, 2],
      ['And', true, 1],
      ['Or', false, 1],
      ['Then', false, 1],
      ['Then', false, 1],
    ],
  );
  const first = parsed.steps[0]?.pipeline.commands[0];
  assert.deepEqual(first?.assignments.map((assignment) => assignment.name), ['A', 'B']);
  assert.equal(parsed.steps[4]?.pipeline.commands[0]?.words.length, 1, 'the comment is not a word');
});

test('T8: redirections', () => {
  const command = script('cmd < in > out 2>> log 2>&1 >&2 <<< "text"').steps[0]?.pipeline.commands[0];
  assert.ok(command !== undefined);
  assert.deepEqual(
    command.redirects.map((redirect) => (redirect.kind === 'Out' ? `${redirect.stream}:${redirect.mode}` : redirect.kind)),
    ['In', 'Stdout:Truncate', 'Stderr:Append', 'ErrToOut', 'OutToErr', 'Text'],
  );
});

test('T8: a here-document is the lines up to its word, and the rest of the line still parses', () => {
  const parsed = script('cat <<END | wc -l\none $x\ntwo\nEND\necho after');
  assert.equal(parsed.steps.length, 2);
  const cat = parsed.steps[0]?.pipeline.commands[0];
  assert.equal(parsed.steps[0]?.pipeline.commands.length, 2);
  const body = cat?.redirects[0];
  assert.ok(body?.kind === 'Text');
  assert.ok(body.text.parts.some((part) => part.kind === 'Variable'), 'an unquoted word leaves variables live');

  const literal = script("cat <<'END'\n$x stays\nEND").steps[0]?.pipeline.commands[0]?.redirects[0];
  assert.ok(literal?.kind === 'Text');
  assert.ok(literal.text.parts.every((part) => part.kind === 'Literal'), 'a quoted word makes the body literal');

  assert.equal(refusal('cat <<END\nnever closed').kind, 'Syntax');
});

test('T8: a comment after a here-document word may hold a quote', () => {
  const parsed = script("cat <<END # it's the body\nline\nEND\necho after");
  assert.equal(parsed.steps.length, 2);
  const body = parsed.steps[0]?.pipeline.commands[0]?.redirects[0];
  assert.ok(body?.kind === 'Text');
  assert.deepEqual(body.text.parts, [{ kind: 'Literal', text: 'line\n' }]);
});

test('T8: command substitution nests', () => {
  const command = script('echo "$(cat $(echo name))" $(pwd)').steps[0]?.pipeline.commands[0];
  const inner = command?.words[1]?.parts[0];
  assert.ok(inner?.kind === 'Substitution' && inner.quoted);
  const nested = inner.script.steps[0]?.pipeline.commands[0]?.words[1]?.parts[0];
  assert.ok(nested?.kind === 'Substitution' && !nested.quoted);
});

test('principle 1: what the language does not have is refused by name, never run as something else', () => {
  const cases: readonly (readonly [string, RegExp])[] = [
    ['if true; then echo x; fi', /if/],
    ['for f in *; do echo $f; done', /for/],
    ['while true; do :; done', /while/],
    ['sleep 1 &', /background/],
    ['echo `pwd`', /backquote/i],
    ['(cd x; ls)', /subshell|group|\(/i],
    ['{ ls; }', /group|\{/i],
    ['echo $((1 + 2))', /arithmetic/i],
    ['echo ${x:-fallback}', /\$\{/],
    ['echo $1', /parameter/i],
    ['cmd 3> file', /descriptor|3/i],
    ['cmd 2>&10', /duplication/i],
    ['cmd 2>&1x', /duplication/i],
    ['cmd >&2x', /duplication/i],
    ['f() { ls; }', /function|\(/i],
  ];
  for (const [text, hint] of cases) {
    const error = refusal(text);
    assert.equal(error.kind, 'Unsupported', `${text}: ${describeShellSyntaxError(error)}`);
    assert.match(describeShellSyntaxError(error), hint, text);
  }
});

test('a syntax fault says where', () => {
  for (const text of ['echo "open', "echo 'open", 'echo $(open', 'ls |', '| ls', 'ls &&', 'cat <']) {
    const error = refusal(text);
    assert.equal(error.kind, 'Syntax', `${text}: ${describeShellSyntaxError(error)}`);
    assert.ok(error.at >= 0 && error.at <= text.length);
  }
});

test('an empty line and a comment are an empty script', () => {
  assert.equal(script('').steps.length, 0);
  assert.equal(script('  # nothing here\n\n').steps.length, 0);
});

test('file-name patterns are recognised by their characters', () => {
  assert.ok(hasGlobCharacters('*.ts'));
  assert.ok(hasGlobCharacters('a?c'));
  assert.ok(hasGlobCharacters('[ab]'));
  assert.ok(!hasGlobCharacters('plain.ts'));
});

test('T8: command substitutions nested too deeply are refused, not a stack overflow', () => {
  // Found by fuzzing: a few thousand nested `$(` ran the parser out of stack.
  const nested = (levels: number): string => `echo ${'$('.repeat(levels)}x${')'.repeat(levels)}`;
  assert.equal(script(nested(MAX_SUBSTITUTION_DEPTH)).steps.length, 1);
  assert.deepEqual(refusal(nested(MAX_SUBSTITUTION_DEPTH + 1)), { kind: 'Unsupported', feature: `command substitutions nested more than ${MAX_SUBSTITUTION_DEPTH} deep`, at: 5 + 2 * MAX_SUBSTITUTION_DEPTH });
  assert.equal(refusal(nested(20_000)).kind, 'Unsupported');
  // Inside double quotes, and in a here-document's body, they count the same.
  assert.equal(refusal(`echo "${'$("'.repeat(20_000)}`).kind, 'Unsupported');
  assert.equal(refusal(`cat <<E\n${'$('.repeat(20_000)}\nE\n`).kind, 'Unsupported');
});

test('T8: a command line of more here-documents than the limit is refused, before their number makes it slow', () => {
  // Found by fuzzing: each here-document is taken out of the text, so twenty thousand on one line took seconds.
  const documents = (count: number): string => `cat${' <<E'.repeat(count)}\n${'x\nE\n'.repeat(count)}`;
  assert.equal(script(documents(MAX_HERE_DOCUMENTS)).steps.length, 1);
  const started = performance.now();
  assert.deepEqual(refusal(documents(20_000)), { kind: 'Unsupported', feature: `more than ${MAX_HERE_DOCUMENTS} here-documents in one command line`, at: 3 + 4 * MAX_HERE_DOCUMENTS + 1 });
  assert.ok(performance.now() - started < 2000);
});

test('multiple here-documents keep their order and original source positions across lines', () => {
  const input = "cat <<A <<-'B' | cat # quote '\none\nA\n\ttwo\n\tB\ncat <<C\nthree\nC\n";
  const parsed = script(input);
  assert.equal(parsed.steps.length, 2);
  const redirects = parsed.steps.flatMap(step => step.pipeline.commands.flatMap(command => command.redirects));
  assert.deepEqual(redirects, ['one\n', 'two\n', 'three\n'].map(text => ({
    kind: 'Text', text: { parts: [{ kind: 'Literal', text }] },
  })));
  assert.equal(refusal(input + ')').at, input.length);
  assert.equal(script('cat <<A |\nfoo\nA\ncat\necho end').steps.length, 2);
  assert.equal(script('echo "$(cat <<A\nbody\nA\n)"\necho end').steps.length, 2);
});
