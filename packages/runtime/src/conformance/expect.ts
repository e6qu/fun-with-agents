// What every conformance suite of this directory is made of (13, 17.1): named
// cases that a host's test runner runs one by one, and expectations that throw
// when they fail. The suites are host-neutral: they import no module of a
// runtime, so the same file runs on Node, on Deno, in a browser's Worker and on
// any other host that can run JavaScript, under that host's own test runner.

/** One check of a port. It throws when the implementation does not conform. */
export interface ConformanceCase {
  readonly name: string;
  readonly run: () => void | Promise<void>;
}

/** Collects cases in the order they are written. */
export function caseList(): { readonly cases: ConformanceCase[]; readonly add: (name: string, run: () => void | Promise<void>) => void } {
  const cases: ConformanceCase[] = [];
  return { cases, add: (name, run) => cases.push({ name, run }) };
}

export function fail(message: string): never {
  throw new Error(message);
}

export function check(condition: boolean, what: string): void {
  if (!condition) fail(`expected: ${what}`);
}

export function show(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) => (item instanceof Uint8Array ? `bytes(${item.length})` : typeof item === 'bigint' ? `${item}n` : item));
}

export function same(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a instanceof Uint8Array && b instanceof Uint8Array) return a.length === b.length && a.every((byte, index) => byte === b[index]);
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((item, index) => same(item, b[index]));
  if (typeof a === 'object' && typeof b === 'object' && a !== null && b !== null && !Array.isArray(a) && !Array.isArray(b)) {
    const left = Object.entries(a);
    const right = new Map<string, unknown>(Object.entries(b));
    return left.length === right.size && left.every(([key, value]) => right.has(key) && same(value, right.get(key)));
  }
  return false;
}

export function equal(actual: unknown, expected: unknown, what: string): void {
  if (!same(actual, expected)) fail(`${what}: expected ${show(expected)}, got ${show(actual)}`);
}

/** Runs `work` and returns what it threw. Fails when it did not throw. */
export function throws(work: () => unknown, what: string): unknown {
  try {
    work();
  } catch (cause) {
    return cause;
  }
  return fail(`expected to throw: ${what}`);
}

export async function rejects(work: () => Promise<unknown>, what: string): Promise<unknown> {
  try {
    await work();
  } catch (cause) {
    return cause;
  }
  return fail(`expected to fail: ${what}`);
}

/** Parses a value of a branded type for a case, or fails the case. */
export function branded<I, T>(parse: (input: I) => { readonly ok: true; readonly value: T } | { readonly ok: false }, input: I): T {
  const parsed = parse(input);
  if (parsed.ok) return parsed.value;
  return fail(`not a valid value: ${show(input)}`);
}

export function text(bytes: Uint8Array): string {
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
}
