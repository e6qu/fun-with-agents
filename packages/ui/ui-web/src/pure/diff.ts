// A line diff between two texts, for showing what an edit changed.

export type DiffLine =
  | { readonly kind: 'Same'; readonly text: string }
  | { readonly kind: 'Removed'; readonly text: string }
  | { readonly kind: 'Added'; readonly text: string };

/** Above this many cell comparisons the diff shown is whole-text: every old line removed, every new line added. */
const MAX_CELLS = 4_000_000;

function linesOf(text: string): readonly string[] {
  if (text === '') return [];
  const lines = text.split('\n');
  return text.endsWith('\n') ? lines.slice(0, -1) : lines;
}

export function lineDiff(before: string, after: string): readonly DiffLine[] {
  const a = linesOf(before);
  const b = linesOf(after);
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head += 1;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail += 1;
  const midA = a.slice(head, a.length - tail);
  const midB = b.slice(head, b.length - tail);

  const out: DiffLine[] = a.slice(0, head).map((text) => ({ kind: 'Same', text }));
  if (midA.length * midB.length > MAX_CELLS) {
    for (const text of midA) out.push({ kind: 'Removed', text });
    for (const text of midB) out.push({ kind: 'Added', text });
  } else {
    // Longest common subsequence, by the classic table.
    const width = midB.length + 1;
    const table = new Uint32Array((midA.length + 1) * width);
    for (let i = midA.length - 1; i >= 0; i -= 1) {
      for (let j = midB.length - 1; j >= 0; j -= 1) {
        const down = table[(i + 1) * width + j] ?? 0;
        const right = table[i * width + j + 1] ?? 0;
        table[i * width + j] = midA[i] === midB[j] ? (table[(i + 1) * width + j + 1] ?? 0) + 1 : Math.max(down, right);
      }
    }
    let i = 0;
    let j = 0;
    while (i < midA.length || j < midB.length) {
      const left = midA[i];
      const right = midB[j];
      if (left !== undefined && right !== undefined && left === right) {
        out.push({ kind: 'Same', text: left });
        i += 1;
        j += 1;
      } else if (right !== undefined && (left === undefined || (table[i * width + j + 1] ?? 0) > (table[(i + 1) * width + j] ?? 0))) {
        out.push({ kind: 'Added', text: right });
        j += 1;
      } else if (left !== undefined) {
        out.push({ kind: 'Removed', text: left });
        i += 1;
      }
    }
  }
  for (const text of a.slice(a.length - tail)) out.push({ kind: 'Same', text });
  return out;
}
