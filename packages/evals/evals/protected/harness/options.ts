// What the commands share in reading their options: every option is required
// and none has a default (principle 3), and the configuration is parsed the
// one way, with the tools of this runtime.

import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import process from 'node:process';
import { isNonEmpty } from '@fwa/core';
import type { NonEmptyArray } from '@fwa/core';
import { nodeToolRegistry } from '@fwa/host-node';
import { describeConfigError, parseConfig } from '@fwa/runtime';
import type { Config } from '@fwa/runtime';
import { METRICS } from '../pure/index.ts';
import type { Metric, TaskSet } from '../pure/index.ts';
import type { AgentUser, DriverEnvironment } from './run.ts';

/** The values `parseArgs` gives for string options. */
export type OptionValues = { readonly [name: string]: string | boolean | undefined };

export function required(values: OptionValues, name: string): string {
  const value = values[name];
  if (typeof value !== 'string' || value === '') throw new Error(`--${name} is required`);
  return value;
}

/** `all`, or names of `all` separated by commas. */
export function chosen<T extends string>(text: string, all: NonEmptyArray<T>, what: string): NonEmptyArray<T> {
  if (text === 'all') return all;
  const picked: T[] = [];
  for (const part of text.split(',')) {
    const found = all.find((candidate) => candidate === part);
    if (found === undefined) throw new Error(`${what} "${part}" is not one of ${all.join(', ')}, or "all"`);
    picked.push(found);
  }
  if (!isNonEmpty(picked)) throw new Error(`no ${what} was named`);
  return picked;
}

export const TASK_SETS: NonEmptyArray<TaskSet> = ['dev', 'held-out'];

export function targetOf(text: string): Metric {
  const target = METRICS.find((metric) => metric === text);
  if (target === undefined) throw new Error(`--target is one of ${METRICS.join(', ')}`);
  return target;
}

export function parsedConfig(text: string): Config {
  const parsed = parseConfig(text, nodeToolRegistry().descriptors);
  if (!parsed.ok) throw new Error(describeConfigError(parsed.error));
  return parsed.value;
}

/** A configuration file: its text, which results are hashed from, and what it says. */
export function configFile(file: string): { readonly text: string; readonly config: Config } {
  const text = readFileSync(file, 'utf8');
  const parsed = parseConfig(text, nodeToolRegistry().descriptors);
  if (!parsed.ok) throw new Error(`${file}: ${describeConfigError(parsed.error)}`);
  return { text, config: parsed.value };
}

/**
 * Who the agent's process runs as: `none`, this user; `user:<name>`, another
 * user, through sudo. The harness's own user is refused under that name: it
 * would be `none` in disguise, and ending the other user's processes after a
 * run would end the harness and everything else of this user (W4).
 */
export function isolationOf(text: string): AgentUser {
  if (text === 'none') return { kind: 'SameUser' };
  const user = /^user:([a-z_][a-z0-9_-]*)$/.exec(text)?.[1];
  if (user === undefined) throw new Error('--isolation is "none" or "user:<name>"');
  // By user id, not name: two names can be one user.
  const id = spawnSync('id', ['-u', user], { encoding: 'utf8' }).stdout.trim();
  if (id !== '' && Number(id) === process.getuid?.()) throw new Error(`--isolation user:${user} names the user the harness runs as; name another user, or say none`);
  return { kind: 'OtherUser', name: user };
}

/**
 * The environment the agent's processes are given when it must be their own:
 * in every live run, and in a proposal's evaluation, scripted or live. `PATH`
 * and nothing else. The `Local` evaluator starts the harness with the
 * environment of the session that asked, which on Node holds every secret of
 * the session (24.4), the repository's credential among them; the candidate's
 * driver is a file a proposal may change. A harness without `PATH` has no way
 * to say where programs are, and is refused rather than given an empty one.
 */
export function agentEnvironment(harness: { readonly [name: string]: string | undefined }): DriverEnvironment {
  const path = harness['PATH'];
  if (path === undefined || path === '') throw new Error("PATH is not set: the agent's processes are given the harness's PATH, and nothing else");
  return { kind: 'Only', variables: { PATH: path } };
}
