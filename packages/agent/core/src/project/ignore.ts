// The `.gitignore` rules of a directory being imported (30.1): the
// repository's own files, the one at its top and those in subdirectories,
// read as git reads them. Paths here are relative to the directory imported,
// with `/` between their parts and no leading `/`.

import { hashText } from '../base/payload.ts';
import type { Sha256 } from '../base/brand.ts';

export interface IgnoreRule {
  /** The directory whose `.gitignore` holds the rule, relative to the top; empty for the top. */
  readonly base: string;
  readonly negate: boolean;
  readonly directoryOnly: boolean;
  readonly pattern: RegExp;
}

function classOf(glob: string, start: number): { readonly source: string; readonly end: number } | undefined {
  let index = start + 1;
  let source = '[';
  if (glob[index] === '!' || glob[index] === '^') {
    source += '^';
    index++;
  }
  if (glob[index] === ']') {
    source += '\\]';
    index++;
  }
  for (; index < glob.length; index++) {
    const char = glob[index] ?? '';
    if (char === ']') return { source: `${source}]`, end: index };
    if (char === '\\') {
      index++;
      source += `\\${glob[index] ?? ''}`;
    } else if (char === '[' || char === '^') {
      source += `\\${char}`;
    } else {
      source += char;
    }
  }
  return undefined;
}

/** The part of a pattern after its anchoring, as a regular expression over a whole relative path. */
function globSource(glob: string): string {
  let source = '';
  for (let index = 0; index < glob.length; index++) {
    const char = glob[index] ?? '';
    if (char === '*') {
      if (glob[index + 1] === '*') {
        const atStart = index === 0 || glob[index - 1] === '/';
        const atEnd = index + 2 === glob.length || glob[index + 2] === '/';
        if (atStart && atEnd) {
          if (index + 2 === glob.length) {
            source += '.*';
          } else {
            // `**/` matches no directory, or any number of them.
            source += '(?:.*/)?';
            index++;
          }
          index++;
          continue;
        }
      }
      source += '[^/]*';
    } else if (char === '?') {
      source += '[^/]';
    } else if (char === '[') {
      const found = classOf(glob, index);
      if (found === undefined) {
        source += '\\[';
      } else {
        source += found.source;
        index = found.end;
      }
    } else if (char === '\\') {
      index++;
      source += escape(glob[index] ?? '');
    } else {
      source += escape(char);
    }
  }
  return source;
}

function escape(char: string): string {
  return /[.*+?^${}()|[\]\\/]/.test(char) ? `\\${char}` : char;
}

/** The rules of one `.gitignore`, in order. `base` is the directory it is in. */
export function parseIgnore(base: string, text: string): readonly IgnoreRule[] {
  const rules: IgnoreRule[] = [];
  for (const raw of text.split(/\r?\n/)) {
    // Trailing spaces are dropped unless escaped; a line that is blank or starts with `#` is no rule.
    let line = raw.replace(/(?<!\\)\s+$/, '');
    if (line === '' || line.startsWith('#')) continue;
    let negate = false;
    if (line.startsWith('!')) {
      negate = true;
      line = line.slice(1);
    } else if (line.startsWith('\\!') || line.startsWith('\\#')) {
      line = line.slice(1);
    }
    let directoryOnly = false;
    if (line.endsWith('/')) {
      directoryOnly = true;
      line = line.slice(0, -1);
    }
    if (line === '') continue;
    // A pattern with a `/` before its end is anchored to the directory of its file; any other matches at any depth.
    const anchored = line.includes('/');
    if (line.startsWith('/')) line = line.slice(1);
    const body = globSource(line);
    rules.push({ base, negate, directoryOnly, pattern: new RegExp(anchored ? `^${body}$` : `^(?:.*/)?${body}$`) });
  }
  return rules;
}

/**
 * Whether git would ignore `path`. The rules are in the order git weighs
 * them: the top directory's first, a deeper directory's after, so a later
 * rule that matches decides. A directory that is ignored is not entered, so
 * nothing in it is asked about.
 */
export function isIgnored(rules: readonly IgnoreRule[], path: string, directory: boolean): boolean {
  let ignored = false;
  for (const rule of rules) {
    if (rule.directoryOnly && !directory) continue;
    if (rule.base !== '' && !path.startsWith(`${rule.base}/`)) continue;
    const relative = rule.base === '' ? path : path.slice(rule.base.length + 1);
    if (rule.pattern.test(relative)) ignored = !rule.negate;
  }
  return ignored;
}

/** One file of an import: its path relative to the directory imported, its size and the hash of its content. */
export interface ManifestEntry {
  /** Absent in older imports, which did not record executable status. */
  readonly executable?: boolean;
  readonly path: string;
  readonly size: number;
  readonly hash: Sha256;
}

/** The hash summary of an import: sorted by path. Prefix executable records with "x ". */
export function manifestDigest(entries: readonly ManifestEntry[]): Sha256 {
  const lines = [...entries].sort((x, y) => (x.path < y.path ? -1 : x.path > y.path ? 1 : 0)).map((entry) => `${entry.executable ? 'x ' : ''}${entry.hash} ${entry.path}\n`);
  return hashText(lines.join(''));
}

/** How two lists of files differ, by path: what is only in `now`, only in `then`, and in both with other content. */
export function manifestChanges(then: readonly ManifestEntry[], now: readonly ManifestEntry[]): readonly string[] {
  const before = new Map(then.map((entry) => [entry.path, entry]));
  const after = new Map(now.map((entry) => [entry.path, entry]));
  const changed: string[] = [];
  for (const [path, entry] of after) {
    const old = before.get(path);
    if (old === undefined) changed.push(`${path} (added)`);
    else if (old.hash !== entry.hash || (old.executable !== undefined && entry.executable !== undefined && old.executable !== entry.executable)) changed.push(`${path} (changed)`);
  }
  for (const path of before.keys()) if (!after.has(path)) changed.push(`${path} (removed)`);
  return changed.sort();
}
