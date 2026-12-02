// `fwa policy --config <file>`: what the configuration lets the agent do,
// role by role (30.7, Y2). It opens no session and starts nothing: the report
// is a pure function of the parsed configuration (`policyReport`).

import { readFileSync } from 'node:fs';
import process from 'node:process';
import { parseArgs } from 'node:util';
import { describeConfigError, parseConfig, policyReport, policySummary } from '@fwa/runtime';
import type { Config } from '@fwa/runtime';
import { POLICY_USAGE, parsedArguments } from './usage.ts';
import { nodeToolRegistry } from '../session/open-session.ts';

/** The configuration in `file`, parsed against this host's tools, or an exception that says what is wrong with it. */
export function readPolicyConfig(file: string): Config {
  const parsed = parseConfig(readFileSync(file, 'utf8'), nodeToolRegistry().descriptors);
  if (!parsed.ok) throw new Error(describeConfigError(parsed.error));
  return parsed.value;
}

/** The lines `chat` and `serve` print before they start, read from the same file the session is opened with. */
export function policyHeader(file: string): string {
  return `${policySummary(readPolicyConfig(file)).join('\n')}\n`;
}

/** Runs `fwa policy` and returns its exit code. */
export function policyCommand(args: readonly string[]): number {
  const parsed = parsedArguments(() => parseArgs({ args: [...args], allowPositionals: true, options: { help: { type: 'boolean', short: 'h' }, config: { type: 'string' } } }));
  if (parsed.ok && parsed.value.values.help === true) {
    process.stdout.write(`${POLICY_USAGE}\n`);
    return 0;
  }
  const refuse = (reason: string): number => {
    process.stderr.write(`fwa policy: ${reason}\n\n${POLICY_USAGE}\n`);
    return 2;
  };
  if (!parsed.ok) return refuse(parsed.error);
  if (parsed.value.positionals.length > 0) return refuse(`it takes no arguments; it was given "${parsed.value.positionals.join(' ')}"`);
  const file = parsed.value.values.config;
  if (file === undefined) return refuse('it needs --config <file>');
  process.stdout.write(`${policyReport(readPolicyConfig(file)).join('\n')}\n`);
  return 0;
}
