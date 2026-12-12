// Versions and ranges (7.6), against cases from node-semver's own test
// fixtures (range-include.js, range-exclude.js, comparisons.js), and against
// node-semver itself where the host has npm's copy of it.

import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { compareVersions, maxSatisfying, parseRange, parseVersion, satisfies } from '@fwa/npm';
import type { Version } from '@fwa/npm';

function v(text: string): Version {
  const parsed = parseVersion(text);
  assert.equal(parsed.kind, 'Some', `${text} is a version`);
  if (parsed.kind !== 'Some') throw new Error('unreachable');
  return parsed.value;
}

function holds(range: string, version: string): boolean {
  const parsed = parseRange(range);
  assert.ok(parsed.ok, `${range} is a range`);
  if (!parsed.ok) throw new Error('unreachable');
  return satisfies(v(version), parsed.value);
}

const INCLUDED: readonly (readonly [string, string])[] = [
  ['1.0.0 - 2.0.0', '1.2.3'],
  ['^1.2.3+build', '1.2.3'],
  ['^1.2.3+build', '1.3.0'],
  ['1.2.3-pre+asdf - 2.4.3-pre+asdf', '1.2.3'],
  ['1.2.3-pre+asdf - 2.4.3-pre+asdf', '1.2.3-pre.2'],
  ['1.2.3-pre+asdf - 2.4.3-pre+asdf', '2.4.3-alpha'],
  ['1.2.3+asdf - 2.4.3+asdf', '1.2.3'],
  ['1.0.0', '1.0.0'],
  ['>=*', '0.2.4'],
  ['', '1.0.0'],
  ['*', '1.2.3'],
  ['>=1.0.0', '1.0.0'],
  ['>=1.0.0', '1.0.1'],
  ['>=1.0.0', '1.1.0'],
  ['>1.0.0', '1.0.1'],
  ['>1.0.0', '1.1.0'],
  ['<=2.0.0', '2.0.0'],
  ['<=2.0.0', '1.9999.9999'],
  ['<=2.0.0', '0.2.9'],
  ['<2.0.0', '1.9999.9999'],
  ['<2.0.0', '0.2.9'],
  ['>= 1.0.0', '1.0.0'],
  ['>=  1.0.0', '1.0.1'],
  ['>    1.0.0', '1.0.1'],
  ['<=   2.0.0', '2.0.0'],
  ['<    2.0.0', '0.2.9'],
  ['>=0.1.97', 'v0.1.97'],
  ['>=0.1.97', '0.1.97'],
  ['0.1.20 || 1.2.4', '1.2.4'],
  ['>=0.2.3 || <0.0.1', '0.0.0'],
  ['>=0.2.3 || <0.0.1', '0.2.3'],
  ['>=0.2.3 || <0.0.1', '0.2.4'],
  ['||', '1.3.4'],
  ['2.x.x', '2.1.3'],
  ['1.2.x', '1.2.3'],
  ['1.2.x || 2.x', '2.1.3'],
  ['1.2.x || 2.x', '1.2.3'],
  ['x', '1.2.3'],
  ['2.*.*', '2.1.3'],
  ['1.2.*', '1.2.3'],
  ['1.2.* || 2.*', '2.1.3'],
  ['*', '1.2.3'],
  ['2', '2.1.2'],
  ['2.3', '2.3.1'],
  ['~0.0.1', '0.0.1'],
  ['~0.0.1', '0.0.2'],
  ['~x', '0.0.9'],
  ['~2', '2.0.9'],
  ['~2.4', '2.4.0'],
  ['~2.4', '2.4.5'],
  ['~>3.2.1', '3.2.2'],
  ['~1', '1.2.3'],
  ['~>1', '1.2.3'],
  ['~> 1', '1.2.3'],
  ['~1.0', '1.0.2'],
  ['~ 1.0', '1.0.2'],
  ['~ 1.0.3', '1.0.12'],
  ['~ 1.0.3alpha', '1.0.12'],
  ['>=1', '1.0.0'],
  ['>= 1', '1.0.0'],
  ['<1.2', '1.1.1'],
  ['< 1.2', '1.1.1'],
  ['~v0.5.4-pre', '0.5.5'],
  ['~v0.5.4-pre', '0.5.4'],
  ['=0.7.x', '0.7.2'],
  ['<=0.7.x', '0.7.2'],
  ['>=0.7.x', '0.7.2'],
  ['<=0.7.x', '0.6.2'],
  ['~1.2.1 >=1.2.3', '1.2.3'],
  ['~1.2.1 =1.2.3', '1.2.3'],
  ['~1.2.1 1.2.3', '1.2.3'],
  ['~1.2.1 >=1.2.3 1.2.3', '1.2.3'],
  ['~1.2.1 1.2.3 >=1.2.3', '1.2.3'],
  ['>=1.2.1 1.2.3', '1.2.3'],
  ['1.2.3 >=1.2.1', '1.2.3'],
  ['>=1.2.3 >=1.2.1', '1.2.3'],
  ['>=1.2.1 >=1.2.3', '1.2.3'],
  ['>=1.2', '1.2.8'],
  ['^1.2.3', '1.8.1'],
  ['^0.1.2', '0.1.2'],
  ['^0.1', '0.1.2'],
  ['^0.0.1', '0.0.1'],
  ['^1.2', '1.4.2'],
  ['^1.2 ^1', '1.4.2'],
  ['^1.2.3-alpha', '1.2.3-pre'],
  ['^1.2.0-alpha', '1.2.0-pre'],
  ['^0.0.1-alpha', '0.0.1-beta'],
  ['^0.0.1-alpha', '0.0.1'],
  ['^0.1.1-alpha', '0.1.1-beta'],
  ['^x', '1.2.3'],
  ['x - 1.0.0', '0.9.7'],
  ['x - 1.x', '0.9.7'],
  ['1.0.0 - x', '1.9.7'],
  ['1.x - x', '1.9.7'],
  ['<=7.x', '7.9.9'],
  ['2.x', '2.0.0'],
  ['^0.x', '0.9.0'],
  ['^0.0.x', '0.0.5'],
];

const EXCLUDED: readonly (readonly [string, string])[] = [
  ['1.0.0 - 2.0.0', '2.2.3'],
  ['1.2.3+asdf - 2.4.3+asdf', '1.2.3-pre.2'],
  ['1.2.3+asdf - 2.4.3+asdf', '2.4.3-alpha'],
  ['^1.2.3+build', '2.0.0'],
  ['^1.2.3+build', '1.2.0'],
  ['^1.2.3', '1.2.3-pre'],
  ['^1.2', '1.2.0-pre'],
  ['>1.2', '1.3.0-beta'],
  ['<=1.2.3', '1.2.3-beta'],
  ['^1.2.3', '1.2.3-beta'],
  ['=0.7.x', '0.7.0-asdf'],
  ['>=0.7.x', '0.7.0-asdf'],
  ['<=0.7.x', '0.7.0-asdf'],
  ['1', '1.0.0beta'],
  ['<1', '1.0.0beta'],
  ['< 1', '1.0.0beta'],
  ['1.0.0', '1.0.1'],
  ['>=1.0.0', '0.0.0'],
  ['>=1.0.0', '0.0.1'],
  ['>=1.0.0', '0.1.0'],
  ['>1.0.0', '0.0.1'],
  ['>1.0.0', '0.1.0'],
  ['<=2.0.0', '3.0.0'],
  ['<=2.0.0', '2.9999.9999'],
  ['<=2.0.0', '2.2.9'],
  ['<2.0.0', '2.9999.9999'],
  ['<2.0.0', '2.2.9'],
  ['>=0.1.97', 'v0.1.93'],
  ['>=0.1.97', '0.1.93'],
  ['0.1.20 || 1.2.4', '1.2.3'],
  ['>=0.2.3 || <0.0.1', '0.0.3'],
  ['>=0.2.3 || <0.0.1', '0.2.2'],
  ['2.x.x', '1.1.3'],
  ['2.x.x', '3.1.3'],
  ['1.2.x', '1.3.3'],
  ['1.2.x || 2.x', '3.1.3'],
  ['1.2.x || 2.x', '1.1.3'],
  ['2.*.*', '1.1.3'],
  ['2.*.*', '3.1.3'],
  ['1.2.*', '1.3.3'],
  ['2', '1.1.2'],
  ['2.3', '2.4.1'],
  ['~0.0.1', '0.1.0-alpha'],
  ['~0.0.1', '0.1.0'],
  ['~2.4', '2.5.0'],
  ['~2.4', '2.3.9'],
  ['~>3.2.1', '3.3.2'],
  ['~>3.2.1', '3.2.0'],
  ['~1', '0.2.3'],
  ['~>1', '2.2.3'],
  ['~1.0', '1.1.0'],
  ['<1', '1.0.0'],
  ['>=1.2', '1.1.1'],
  ['~v0.5.4-beta', '0.5.4-alpha'],
  ['=0.7.x', '0.8.2'],
  ['>=0.7.x', '0.6.2'],
  ['<0.7.x', '0.7.2'],
  ['<1.2.3', '1.2.3-beta'],
  ['=1.2.3', '1.2.3-beta'],
  ['>1.2', '1.2.8'],
  ['^0.0.1', '0.0.2-alpha'],
  ['^0.0.1', '0.0.2'],
  ['^1.2.3', '2.0.0-alpha'],
  ['^1.2.3', '1.2.2'],
  ['^1.2', '1.1.9'],
  ['*', 'v1.2.3-foo'],
  ['^1.0.0', '2.0.0-rc1'],
  ['^1.2.3-rc2', '2.0.0'],
  ['^1.0.0', '2.0.0-rc1'],
  ['1 - 2', '3.0.0-pre'],
  ['1 - 2', '2.0.0-pre'],
  ['1 - 2', '1.0.0-pre'],
  ['1.0 - 2', '1.0.0-pre'],
  ['1.1.x', '1.0.0-a'],
  ['1.1.x', '1.1.0-a'],
  ['1.1.x', '1.2.0-a'],
  ['1.x', '1.0.0-a'],
  ['1.x', '1.1.0-a'],
  ['1.x', '1.2.0-a'],
  ['>=1.0.0 <1.1.0', '1.1.0'],
  ['>=1.0.0 <1.1.0', '1.1.0-pre'],
  ['>=1.0.0 <1.1.0-pre', '1.1.0-pre'],
  ['>*', '1.0.0'],
  ['<*', '1.0.0'],
  ['^0.x', '1.0.0'],
  ['^0.0.x', '0.1.0'],
];

test('7.6: ranges include the versions node-semver includes', () => {
  // `1.0.3alpha` is node-semver's loose form, which this does not read; those cases are left out.
  for (const [range, version] of INCLUDED) {
    if (/\d[a-z]/.test(range)) continue;
    assert.equal(holds(range, version), true, `${version} satisfies "${range}"`);
  }
});

test('7.6: ranges exclude the versions node-semver excludes', () => {
  for (const [range, version] of EXCLUDED) {
    if (parseVersion(version).kind === 'None') continue;
    assert.equal(holds(range, version), false, `${version} does not satisfy "${range}"`);
  }
});

test('7.6: versions order as semver 2.0.0 says, prereleases below their release', () => {
  const ordered = ['0.0.0', '0.0.1', '1.0.0-0', '1.0.0-alpha', '1.0.0-alpha.1', '1.0.0-alpha.beta', '1.0.0-beta', '1.0.0-beta.2', '1.0.0-beta.11', '1.0.0-rc.1', '1.0.0', '1.0.1', '1.10.0', '2.0.0'];
  for (let i = 1; i < ordered.length; i++) {
    const lower = v(ordered[i - 1] ?? '');
    const higher = v(ordered[i] ?? '');
    assert.ok(compareVersions(lower, higher) < 0, `${lower.text} < ${higher.text}`);
    assert.ok(compareVersions(higher, lower) > 0);
  }
  assert.equal(compareVersions(v('1.2.3+a'), v('1.2.3+b')), 0, 'build metadata is not compared');
  for (const bad of ['1.2', '01.2.3', '1.2.3-01', '1.2.3-', 'a.b.c', '1.2.3.4']) assert.equal(parseVersion(bad).kind, 'None', bad);
});

test('7.6: the highest version a range allows is chosen', () => {
  const versions = ['1.0.0', '1.2.0', '1.2.5', '1.3.0-beta.1', '2.0.0', '2.1.0'].map(v);
  const pick = (range: string): string => {
    const parsed = parseRange(range);
    if (!parsed.ok) throw new Error(range);
    const best = maxSatisfying(versions, parsed.value);
    return best.kind === 'Some' ? best.value.text : 'none';
  };
  assert.equal(pick('^1.0.0'), '1.2.5');
  assert.equal(pick('~1.2.0'), '1.2.5');
  assert.equal(pick('>=1.3.0-beta.0 <2'), '1.3.0-beta.1');
  assert.equal(pick('*'), '2.1.0');
  assert.equal(pick('^3'), 'none');
  assert.equal(parseRange('not a range!').ok, false);
});

/** node-semver as npm on this machine carries it, when it does. */
function npmSemver(): { satisfies: (version: string, range: string) => boolean } | undefined {
  const npm = join(dirname(dirname(process.execPath)), 'lib', 'node_modules', 'npm', 'node_modules', 'semver', 'index.js');
  if (!existsSync(npm)) return undefined;
  const loaded: unknown = createRequire(import.meta.url)(npm);
  if (typeof loaded !== 'object' || loaded === null || !('satisfies' in loaded) || typeof loaded.satisfies !== 'function') return undefined;
  const fn = loaded.satisfies;
  return { satisfies: (version, range) => fn(version, range) === true };
}

test('7.6: on every range the tables name, and on generated ones, the answer is node-semver\'s', (t) => {
  const reference = npmSemver();
  if (reference === undefined) {
    t.skip('npm\'s copy of node-semver is not on this machine');
    return;
  }
  const ranges = [...new Set([...INCLUDED, ...EXCLUDED].map(([range]) => range))].filter((range) => !/\d[a-z]/.test(range));
  const operators = ['', '^', '~', '>', '>=', '<', '<=', '='];
  const parts = ['0', '1', '2', 'x'];
  for (const operator of operators) {
    for (const major of parts) for (const minor of [...parts, '']) for (const patch of minor === '' ? [''] : [...parts, '']) ranges.push(`${operator}${major}${minor === '' ? '' : `.${minor}`}${patch === '' ? '' : `.${patch}`}`);
  }
  // A number after a wild part: node-semver refuses most such ranges, and reads `~` and `^` ones oddly. Refused here.
  const degenerate = (range: string): boolean => /[xX*]\.\d/.test(range);
  for (const range of ranges.filter(degenerate)) assert.equal(parseRange(range).ok, false, range);
  const versions = ['0.0.0', '0.0.1', '0.1.0', '0.1.5', '1.0.0', '1.0.1', '1.2.3', '1.9.9', '2.0.0', '2.0.0-rc.1', '1.0.0-beta', '0.0.2-alpha', '3.1.4'];
  let compared = 0;
  for (const range of ranges.filter((range) => !degenerate(range))) {
    for (const version of versions) {
      assert.equal(holds(range, version), reference.satisfies(version, range), `"${range}" and ${version}`);
      compared += 1;
    }
  }
  assert.ok(compared > 1000);
});
