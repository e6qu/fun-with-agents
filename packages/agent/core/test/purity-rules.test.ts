// The purity lint (`scripts/check-core.ts`) run on files written for the test (5.1, 19.1).

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';

const script = resolve(import.meta.dirname, '../../../../scripts/check-core.ts');

function lint(source: string): { readonly status: number | null; readonly rules: readonly string[] } {
  const directory = mkdtempSync(join(tmpdir(), 'purity-'));
  try {
    const file = join(directory, 'subject.ts');
    writeFileSync(file, source);
    const run = spawnSync(process.execPath, [script, '--only', file], { encoding: 'utf8' });
    const rules = run.stderr
      .split('\n')
      .flatMap((line) => {
        const found = /^[^:]+:\d+: ([^:]+):/.exec(line);
        return found === null ? [] : [found[1]!];
      });
    return { status: run.status, rules };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

test('5.1: pure code may not reach the host through global, code built from text, the locale or import.meta', () => {
  const found = lint(
    [
      'export function leaks(): unknown[] {',
      "  return [global.process, eval('1'), new Function('return 1'), WebAssembly, Intl, new WeakRef([]), FinalizationRegistry, clearTimeout, clearInterval];",
      '}',
      "export const order = 'a'.localeCompare('b');",
      'export const shown = (1).toLocaleString();',
      'export const where = import.meta.url;',
    ].join('\n'),
  );
  assert.equal(found.status, 1);
  assert.deepEqual([...found.rules].sort(), [
    'host global "FinalizationRegistry"',
    'host global "Function"',
    'host global "Intl"',
    'host global "WeakRef"',
    'host global "WebAssembly"',
    'host global "clearInterval"',
    'host global "clearTimeout"',
    'host global "eval"',
    'host global "global"',
    'host locale "localeCompare"',
    'host locale "toLocaleString"',
    'import.meta',
  ]);
});

test('5.1: a name declared in the file is its own, not the host global', () => {
  const found = lint(['const Intl = 3;', 'export function twice(global: number): number {', '  return global * 2 + Intl;', '}'].join('\n'));
  assert.deepEqual(found.rules, []);
  assert.equal(found.status, 0);
});
