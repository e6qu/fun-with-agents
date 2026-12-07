// The wire form of a decision state (27.2, DM6): a JSON value of named parts.
// This is a boundary file: the state is data a service reads, open to any
// names, so it is written here as JSON and nowhere else in the core.

/**
 * A part of a state: a text, a number, a truth, a list, or named parts. The
 * services read structure (27.2): a question can point at the part it is
 * about, as `call` or `request`, and a part that holds text from outside is
 * plainly a part, not the question.
 */
export type StateValue = string | number | boolean | readonly StateValue[] | StateParts;

export interface StateParts {
  readonly [name: string]: StateValue;
}

/** What a decision is asked about: named parts, in the order written (DM6). */
export type DecisionState = StateParts;

/** The state as JSON, as it is sent and measured. */
export function stateJson(state: DecisionState): string {
  return JSON.stringify(state);
}

function isList(value: StateValue): value is readonly StateValue[] {
  return Array.isArray(value);
}

function textLines(value: StateValue, indent: string): string[] {
  if (typeof value === 'string') return value.split('\n').map((line) => `${indent}${line}`);
  if (typeof value === 'number' || typeof value === 'boolean') return [`${indent}${String(value)}`];
  if (isList(value)) {
    return value.flatMap((item) => {
      const [first = '', ...rest] = textLines(item, `${indent}  `);
      return [`${indent}- ${first.slice(indent.length + 2)}`, ...rest];
    });
  }
  return Object.entries(value).flatMap(([name, part]) => {
    const inner = textLines(part, `${indent}  `);
    const single = inner.length === 1 && typeof part !== 'object';
    return single ? [`${indent}${name}: ${(inner[0] ?? '').slice(indent.length + 2)}`] : [`${indent}${name}:`, ...inner];
  });
}

/** The state as text, part by part, for a service that reads text alone (a zero-shot classifier). */
export function stateText(state: DecisionState): string {
  return textLines(state, '').join('\n');
}
