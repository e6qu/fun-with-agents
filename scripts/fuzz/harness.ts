// The fuzzing harness: what a target is, the property every target checks,
// and a run of a target in this thread. The long runs (`scripts/fuzz.ts`) put
// each target in a worker of its own, so that a hang or a run out of memory is
// caught too; the test suites run a few hundred inputs here, with fixed seeds.
//
// The property, for every parser of input from outside the trust boundary:
// any input parses to a value or fails with the parser's own typed error. It
// never throws anything else, never takes more than a bounded time, and where
// there is an encoder, what was parsed encodes to text that parses to the same
// value. A target throws `PropertyFailure` when its own checks fail; anything
// else it throws is a fault of the parser.

import { Random } from './random.ts';

export type FuzzInput = string | Uint8Array;

export interface Target {
  readonly name: string;
  /** What the target covers, in one line. */
  readonly about: string;
  /** Makes one input. Must depend on `random` alone. */
  readonly generate: (random: Random) => FuzzInput;
  /** Checks the property on one input; throws, or rejects, when it does not hold. */
  readonly check: (input: FuzzInput) => void | Promise<void>;
}

/** A property a target checks did not hold: not an exception of the parser's own. */
export class PropertyFailure extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PropertyFailure';
  }
}

export function fail(message: string): never {
  throw new PropertyFailure(message);
}

export function holds(condition: boolean, message: () => string): void {
  if (!condition) fail(message());
}

export function textInput(input: FuzzInput): string {
  if (typeof input !== 'string') throw new Error('this target reads text');
  return input;
}

export function bytesInput(input: FuzzInput): Uint8Array {
  if (typeof input === 'string') throw new Error('this target reads bytes');
  return input;
}

/** Structural equality, with 0 and -0 the same (JSON cannot write -0). */
export function same(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a === 'number' && typeof b === 'number') return Number.isNaN(a) && Number.isNaN(b);
  if (a instanceof Uint8Array || b instanceof Uint8Array) {
    if (!(a instanceof Uint8Array) || !(b instanceof Uint8Array) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
    return true;
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!same(a[i], b[i])) return false;
    return true;
  }
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  const keysA = Object.keys(a).filter((key) => (a as Record<string, unknown>)[key] !== undefined);
  const keysB = Object.keys(b).filter((key) => (b as Record<string, unknown>)[key] !== undefined);
  if (keysA.length !== keysB.length) return false;
  for (const key of keysA) if (!same((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key])) return false;
  return true;
}

export type FindingKind = 'Exception' | 'Property' | 'Slow' | 'Hang' | 'OutOfMemory';

export interface Finding {
  readonly kind: FindingKind;
  readonly target: string;
  readonly seed: number;
  readonly iteration: number;
  readonly input: FuzzInput;
  /** The error's class and message, or what was too slow. */
  readonly detail: string;
  readonly stack: string;
  /** How long the input took, in milliseconds. */
  readonly ms: number;
}

export function errorDetail(error: unknown): { readonly detail: string; readonly stack: string } {
  if (error instanceof Error) return { detail: `${error.name}: ${error.message}`, stack: error.stack ?? '' };
  return { detail: `a thrown ${typeof error}: ${String(error)}`, stack: '' };
}

/** What identifies a fault, so that a smaller input can be checked to be the same fault. */
export function signature(finding: Pick<Finding, 'kind' | 'detail'>): string {
  return `${finding.kind}:${finding.detail.split('\n')[0]?.replace(/[0-9]+/g, '#').slice(0, 120) ?? ''}`;
}

/** Runs one input, timed. */
export async function runOne(target: Target, seed: number, iteration: number, input: FuzzInput, slowMs: number): Promise<Finding | undefined> {
  const started = performance.now();
  try {
    await target.check(input);
  } catch (error) {
    const ms = performance.now() - started;
    const { detail, stack } = errorDetail(error);
    return { kind: error instanceof PropertyFailure ? 'Property' : 'Exception', target: target.name, seed, iteration, input, detail, stack, ms };
  }
  const ms = performance.now() - started;
  if (ms > slowMs) return { kind: 'Slow', target: target.name, seed, iteration, input, detail: `took ${Math.round(ms)} ms, more than ${slowMs}`, stack: '', ms };
  return undefined;
}

export interface RunSettings {
  readonly seed: number;
  readonly iterations: number;
  /** An input that takes longer than this is a finding. */
  readonly slowMs: number;
}

/** Runs `iterations` inputs and gives the first finding, if any. */
export async function fuzz(target: Target, settings: RunSettings): Promise<Finding | undefined> {
  for (let iteration = 0; iteration < settings.iterations; iteration++) {
    const input = target.generate(Random.of(settings.seed, iteration));
    const finding = await runOne(target, settings.seed, iteration, input, settings.slowMs);
    if (finding !== undefined) return finding;
  }
  return undefined;
}

/** A finding as a test failure's message: enough to reproduce it. */
export function describeFinding(finding: Finding): string {
  const shown = typeof finding.input === 'string' ? JSON.stringify(finding.input.slice(0, 400)) : `${finding.input.length} bytes`;
  return `${finding.target}, seed ${finding.seed}, input ${finding.iteration}: ${finding.kind}: ${finding.detail}\ninput: ${shown}\n${finding.stack}`;
}

function cut(input: FuzzInput, from: number, to: number): FuzzInput {
  if (typeof input === 'string') return input.slice(0, from) + input.slice(to);
  const out = new Uint8Array(input.length - (to - from));
  out.set(input.subarray(0, from), 0);
  out.set(input.subarray(to), from);
  return out;
}

/**
 * A smaller input with the same fault, by removing pieces while the fault
 * stays the same (delta debugging, one piece at a time), within a number of
 * tries and a time. For exceptions and failed properties; a hang is shrunk by
 * hand.
 */
export async function minimise(target: Target, finding: Finding, attempts: number, seconds: number = Number.POSITIVE_INFINITY, onTry: () => void = () => undefined): Promise<FuzzInput> {
  const wanted = signature(finding);
  const until = performance.now() + seconds * 1000;
  let best = finding.input;
  let tries = 0;
  const more = (): boolean => tries < attempts && performance.now() < until;
  for (let piece = Math.max(1, Math.floor(best.length / 2)); piece >= 1 && more(); piece = Math.floor(piece / 2)) {
    let at = 0;
    while (at < best.length && more()) {
      const candidate = cut(best, at, Math.min(best.length, at + piece));
      tries += 1;
      onTry();
      const again = await runOne(target, finding.seed, finding.iteration, candidate, Number.POSITIVE_INFINITY);
      if (again !== undefined && signature(again) === wanted) best = candidate;
      else at += piece;
    }
  }
  return best;
}
