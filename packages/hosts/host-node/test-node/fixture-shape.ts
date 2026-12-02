// How a fixture transcribed from another program's documentation is compared
// with what this one writes: the documentation shows the fields and their
// types, not the values a session of ours has. Not a test file: the tests of
// the pi dialect and the pi export use it.

/** A value as a fixture writes it: `"<string>"`, `"<number>"`, `"<boolean>"`, `"<object>"` or `"<array>"` stand for any value of that type. */
export type Expected = null | boolean | number | string | readonly Expected[] | { readonly [key: string]: Expected };

/** Why `actual` does not have the shape `expected` writes, or undefined when it has. An object must have at least the fields listed; a list, exactly the items. */
export function shapeProblem(expected: Expected, actual: unknown, at: string): string | undefined {
  if (typeof expected === 'string' && /^<(string|number|boolean|object|array)>$/.test(expected)) {
    const type = expected.slice(1, -1);
    const found = Array.isArray(actual) ? 'array' : actual === null ? 'null' : typeof actual;
    return found === type ? undefined : `${at} is ${found}, not ${type}`;
  }
  if (Array.isArray(expected)) {
    if (!Array.isArray(actual) || actual.length !== expected.length) return `${at} is ${JSON.stringify(actual)}, not a list of ${expected.length}`;
    return expected.map((item: Expected, index) => shapeProblem(item, actual[index], `${at}[${index}]`)).find((problem) => problem !== undefined);
  }
  if (typeof expected === 'object' && expected !== null) {
    if (typeof actual !== 'object' || actual === null || Array.isArray(actual)) return `${at} is ${JSON.stringify(actual)}, not an object`;
    for (const [key, value] of Object.entries(expected)) {
      if (!(key in actual)) return `${at} has no "${key}"`;
      const problem = shapeProblem(value, (actual as { readonly [key: string]: unknown })[key], `${at}.${key}`);
      if (problem !== undefined) return problem;
    }
    return undefined;
  }
  return actual === expected ? undefined : `${at} is ${JSON.stringify(actual)}, not ${JSON.stringify(expected)}`;
}
