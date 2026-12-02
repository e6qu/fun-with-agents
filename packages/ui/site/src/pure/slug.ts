// Heading anchors as GitHub makes them (DESIGN 32.4), so that a link such as
// `DESIGN.md#273-answers-thresholds-failures-and-cost` works both on GitHub and on
// the site: lower case, every character that is not a letter, a mark, a digit,
// an underscore, a hyphen or a space removed, spaces turned into hyphens, and a
// repeated anchor given `-1`, `-2` and so on.

const REMOVED = /[^\p{L}\p{M}\p{N}\p{Pc}\- ]/gu;

/** The anchor of one heading's text, before repeats are counted. */
export function slug(text: string): string {
  return text.toLowerCase().replace(REMOVED, '').replace(/ /g, '-');
}

/** Anchors for the headings of one document, in order: a repeat gets a suffix, as on GitHub. */
export class Slugger {
  readonly #seen = new Map<string, number>();

  next(text: string): string {
    const base = slug(text);
    let candidate = base;
    let count = this.#seen.get(base) ?? 0;
    while (this.#seen.has(candidate)) {
      count += 1;
      candidate = `${base}-${count}`;
    }
    this.#seen.set(base, count);
    this.#seen.set(candidate, 0);
    return candidate;
  }
}
