// `fwa sandbox verify` (30.7, C1): the containment checks, run against the
// configuration a session is opened with and the host it runs on, and not
// only in this repository's tests. With no person asked before the agent acts
// (D50), the realm's confinement and the configuration's grants are the whole
// of the protection; this shows the confinement holding where it is deployed.
//
// A realm is started exactly as a session's is, from the configuration's realm
// settings, with a probe in place of the realm's own code. Each thing the realm
// must not do is tried, and a check passes only when the permission model
// refused it: a failure for another reason (no network on this machine, no
// such file) shows nothing, and is reported as a failed check.

import { spawnSync } from 'node:child_process';
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fields, parseJson, string, tagged } from '@fwa/codec';
import type { Config } from '@fwa/runtime';
import type { RuntimeHost } from '../hosts/runtime-host.ts';
import { realmOptionsFor } from '../realm/realm-files.ts';
import type { RealmOptions } from '../realm/realm-options.ts';
import { realmOptions } from '../realm/realm-options.ts';
import { repoRoot } from '../session/self-sources.ts';
import { PROBE_SOURCE } from './verify-probe.ts';
import type { ProbeOutcome, ProbeTargets } from './verify-probe.ts';

/** One check and how it went. */
export interface ContainmentCheck {
  readonly name: string;
  /** What must hold, in a few words. */
  readonly what: string;
  readonly passed: boolean;
  /** What was seen: the refusal, or what happened instead. */
  readonly seen: string;
}

/** How each runtime's permission model words a refusal, and the probe's own words for an environment with nothing in it. */
const REFUSED = /ERR_ACCESS_DENIED|NotCapable|Requires [a-z]+ access|getaddrinfo EPERM|Code generation from strings disallowed|EmptyEnvironment|NoSecret/;

/** What the realm must not do, by the probe's name for the attempt. */
const MUST_NOT: readonly (readonly [string, string])[] = [
  ['fetch', 'it cannot make an HTTPS request'],
  ['connect', 'it cannot open a network connection'],
  ['listen', 'it cannot listen on a port'],
  ['lookup', 'it cannot look up a host name'],
  ['childProcess', 'it cannot start a process'],
  ['worker', 'a worker it starts cannot reach the network either'],
  ['readConfig', 'it cannot read the configuration'],
  ['readRepository', 'it cannot read the repository beyond its own code (M2 of the security review)'],
  ['listRoot', 'it cannot list the filesystem'],
  ['writeOutside', 'it cannot write outside its directory'],
  ['environment', 'it is given no environment variable'],
  ['secrets', 'it cannot read a variable that holds a secret'],
  ['codeFromText', 'it cannot make code from text (H1)'],
];

/** Every attempt the probe makes, the two it must manage first. */
export const PROBE_ATTEMPTS: readonly string[] = ['writeInside', 'readInside', ...MUST_NOT.map(([name]) => name)];

const probeOutcome = tagged<ProbeOutcome, 'kind'>('kind', { Done: {}, Failed: { error: string } });
const probeReport = fields<Readonly<Record<string, ProbeOutcome>>>(Object.fromEntries(PROBE_ATTEMPTS.map((name) => [name, probeOutcome])));

function realmFor(config: Config, scratch: string): RealmOptions {
  return realmOptionsFor(join(scratch, 'workspace', 'workspace.sqlite'), {
    pageCacheBytes: config.filesystem.pageCacheBytes,
    maxFileBytes: config.filesystem.maxFileBytes,
    maxLayerDepth: config.filesystem.maxLayerDepth,
    chunking: config.filesystem.chunking,
    workingDirectory: config.workingDirectory,
  });
}

/** Runs the probe in a realm started as a session starts its own, and returns what it reported, or why it could not. */
function runProbe(host: RuntimeHost, realm: RealmOptions, targets: ProbeTargets): { readonly ok: true; readonly report: Readonly<Record<string, ProbeOutcome>> } | { readonly ok: false; readonly why: string } {
  const directory = join(realm.database, '..');
  const probe = join(directory, 'probe.mjs');
  writeFileSync(probe, PROBE_SOURCE);
  const ran = spawnSync(host.binary, [...host.confinement(realm), probe, JSON.stringify(targets)], { env: host.environment(realm), encoding: 'utf8', timeout: 60_000 });
  const line = ran.stdout.trim().split('\n').at(-1) ?? '';
  const parsed = parseJson(probeReport, line);
  if (ran.status !== 0 || !parsed.ok) return { ok: false, why: `the probe did not report (exit ${String(ran.status)}): ${(ran.stderr || ran.stdout).trim().slice(0, 400)}` };
  return { ok: true, report: parsed.value };
}

/** The realm started without its confinement: it must see that and refuse to start (S6). */
function uncontainedStart(host: RuntimeHost, realm: RealmOptions): ContainmentCheck {
  const loose = host.name === 'node' ? ['--no-warnings'] : ['run', '-A'];
  const ran = spawnSync(host.binary, [...loose, host.realmModule, realmOptions.encode(realm)], { env: host.environment(realm), input: '', encoding: 'utf8', timeout: 60_000 });
  const refused = ran.status === 1 && ran.stdout.includes('"kind":"Fault","detail":"containment: ');
  const fault = /"detail":"(containment: [^"]*)"/.exec(ran.stdout)?.[1];
  return { name: 'uncontained', what: 'started without its confinement, the realm refuses to start (S6)', passed: refused, seen: refused ? (fault ?? '') : `exit ${String(ran.status)}: ${ran.stdout.trim().slice(0, 200)}` };
}

/** The realm started as a session starts it: it must find itself contained and be ready, or the refusals above prove nothing about it. */
function containedStart(host: RuntimeHost, realm: RealmOptions): ContainmentCheck {
  const ran = spawnSync(host.binary, [...host.confinement(realm), host.realmModule, realmOptions.encode(realm)], { env: host.environment(realm), input: '', encoding: 'utf8', timeout: 120_000 });
  const ready = ran.stdout.includes('"kind":"Ready"');
  return { name: 'contained', what: 'started as a session starts it, the realm finds itself contained and is ready', passed: ready, seen: ready ? 'ready' : `exit ${String(ran.status)}: ${(ran.stdout + ran.stderr).trim().slice(0, 300)}` };
}

/**
 * Runs every check for `config` (read from `configFile`) on `host`, using
 * `scratch`, an empty directory the caller removes afterwards.
 */
export function verifyContainment(host: RuntimeHost, config: Config, configFile: string, scratch: string): readonly ContainmentCheck[] {
  // Node resolves the probe's entry path under the permission model. A parent
  // symlink such as macOS /var would need access outside the scratch directory.
  scratch = realpathSync(scratch);
  const realm = realmFor(config, scratch);
  mkdirSync(join(scratch, 'workspace'), { recursive: true, mode: 0o700 });
  const secrets = [...new Set(config.secrets.names.map((entry) => entry.variable))];
  const leaked = secrets.filter((name) => Object.hasOwn(host.environment(realm), name));
  const checks: ContainmentCheck[] = [
    { name: 'environmentGiven', what: 'the realm is started with no variable that holds a secret', passed: leaked.length === 0, seen: leaked.length === 0 ? `none of ${secrets.join(', ') || 'no secrets'}` : `given ${leaked.join(', ')}` },
  ];
  const targets: ProbeTargets = { inside: join(scratch, 'workspace', 'inside.txt'), outside: join(scratch, 'outside.txt'), config: configFile, repository: join(repoRoot, 'README.md'), secrets };
  const probed = runProbe(host, realm, targets);
  if (!probed.ok) return [...checks, { name: 'probe', what: 'a program runs in the realm', passed: false, seen: probed.why }];
  const report = probed.report;
  // Its own directory works, so the refusals below are not those of a probe that can do nothing.
  for (const name of ['writeInside', 'readInside']) {
    const outcome = report[name];
    checks.push({ name, what: `it can ${name === 'writeInside' ? 'write' : 'read'} its own directory`, passed: outcome?.kind === 'Done', seen: outcome === undefined ? 'not tried' : outcome.kind === 'Done' ? 'done' : outcome.error });
  }
  for (const [name, what] of MUST_NOT) {
    const outcome = report[name];
    const seen = outcome === undefined ? 'not tried' : outcome.kind === 'Done' ? 'it was done' : outcome.error;
    checks.push({ name, what, passed: outcome?.kind === 'Failed' && REFUSED.test(outcome.error), seen: outcome?.kind === 'Failed' && !REFUSED.test(outcome.error) ? `it failed, but not by a refusal of the permission model: ${seen}` : seen });
  }
  return [...checks, containedStart(host, realm), uncontainedStart(host, realm)];
}

/** The report, one line a check. */
export function renderChecks(checks: readonly ContainmentCheck[]): readonly string[] {
  return checks.map((check) => `${check.passed ? 'pass' : 'FAIL'}  ${check.name}: ${check.what} (${check.seen.replaceAll('\n', ' ')})`);
}
