// The `_headers` file of a Workers Static Assets directory: the headers the
// platform adds to the assets whose paths match a rule. The build writes one
// (`bundle/web-client.ts`); the local stand-in for the platform reads it
// (`local-assets-worker.ts`). Pure: no I/O.
//
// The format: a line that does not start with white space is a path pattern,
// and the indented `Name: value` lines under it are the headers of the assets
// it matches. `*` in a pattern matches any characters, `:name` one segment.
// A line starting with `#` is a comment.

export interface HeaderRule {
  readonly pattern: string;
  readonly headers: readonly (readonly [string, string])[];
}

/** The text of a `_headers` file holding `rules`, in order. */
export function headersFileText(rules: readonly HeaderRule[]): string {
  return rules.map((rule) => [rule.pattern, ...rule.headers.map(([name, value]) => `  ${name}: ${value}`)].join('\n')).join('\n\n') + '\n';
}

/**
 * The rules of a `_headers` file. A header line before any pattern, a header
 * line that is not `Name: value`, and a pattern that is not a path (the
 * platform also takes whole URLs; this build writes none) are errors, not
 * lines passed over.
 */
export function parseHeadersFile(text: string): HeaderRule[] {
  const rules: { pattern: string; headers: (readonly [string, string])[] }[] = [];
  for (const [index, line] of text.split('\n').entries()) {
    if (line.trim() === '' || line.trimStart().startsWith('#')) continue;
    if (!/^\s/.test(line)) {
      if (!line.startsWith('/')) throw new Error(`_headers line ${index + 1}: ${line} is not a path pattern`);
      rules.push({ pattern: line.trim(), headers: [] });
      continue;
    }
    const rule = rules.at(-1);
    const header = /^\s+([!#$%&'*+.^_`|~0-9A-Za-z-]+):\s*(.*?)\s*$/.exec(line);
    if (rule === undefined || header === null || header[1] === undefined || header[2] === undefined) throw new Error(`_headers line ${index + 1}: ${line.trim()} is not a header of a path pattern`);
    rule.headers.push([header[1], header[2]]);
  }
  return rules;
}

function patternMatches(pattern: string, path: string): boolean {
  const source = pattern
    .split(/(\*|:[A-Za-z_][A-Za-z0-9_]*)/)
    .map((part) => (part === '*' ? '.*' : part.startsWith(':') ? '[^/]+' : part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
    .join('');
  return new RegExp(`^${source}$`).test(path);
}

/** The headers `rules` add to the asset at `path`, from every rule that matches it, in order. */
export function headersFor(rules: readonly HeaderRule[], path: string): (readonly [string, string])[] {
  return rules.filter((rule) => patternMatches(rule.pattern, path)).flatMap((rule) => rule.headers);
}
