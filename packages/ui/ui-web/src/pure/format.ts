// Numbers as people read them (DESIGN 32.1): thousands separated, sizes in
// KB and MB, metric units in words. Written here rather than with
// `Intl.NumberFormat`, which reads the host's locale: the pure code gives the
// same text on every host, and the client is in English.

/** A whole number with a comma between each three digits: 20,000,000. */
export function formatCount(value: number): string {
  if (!Number.isFinite(value)) throw new Error(`not a finite number: ${value}`);
  const rounded = Math.round(value);
  const digits = String(Math.abs(rounded));
  let out = '';
  for (let index = 0; index < digits.length; index += 1) {
    if (index > 0 && (digits.length - index) % 3 === 0) out += ',';
    out += digits[index] ?? '';
  }
  return rounded < 0 ? `-${out}` : out;
}

/** A number with at most `places` decimals and no trailing zeros, its whole part separated: 1,234.5. */
export function formatDecimal(value: number, places: number): string {
  if (!Number.isFinite(value)) throw new Error(`not a finite number: ${value}`);
  const scale = 10 ** places;
  const scaled = Math.round(Math.abs(value) * scale);
  const whole = Math.floor(scaled / scale);
  const fraction = String(scaled - whole * scale).padStart(places, '0').replace(/0+$/, '');
  const sign = value < 0 && scaled > 0 ? '-' : '';
  return `${sign}${formatCount(whole)}${fraction === '' ? '' : `.${fraction}`}`;
}

/** A size in bytes: 512 bytes, 1.5 KB, 15.3 MB (powers of 1,000, as disks and networks count). */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) throw new Error(`not a size: ${bytes}`);
  if (bytes < 1000) return bytes === 1 ? '1 byte' : `${formatCount(bytes)} bytes`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = bytes / 1000;
  let unit = 0;
  // Compared as it is written, to one place: 999,960 bytes is 1 MB, not 1,000 KB.
  while (Math.round(value * 10) / 10 >= 1000 && unit < units.length - 1) {
    value /= 1000;
    unit += 1;
  }
  return `${formatDecimal(value, 1)} ${units[unit] ?? 'TB'}`;
}

/** How much of a limit is used, as a share: "under 1%", "35%", "100%". */
export function formatShare(used: number, limit: number): string {
  if (!(limit > 0)) throw new Error(`not a limit: ${limit}`);
  const share = (used / limit) * 100;
  if (used > 0 && share < 1) return 'under 1%';
  return `${Math.round(share)}%`;
}

const COMPACT_UNITS = [
  { divisor: 1000, unit: 'k' },
  { divisor: 1_000_000, unit: 'M' },
  { divisor: 1_000_000_000, unit: 'B' },
] as const;

/** `value` in units of `divisor`, as a compact count writes it: one decimal under ten, else whole. */
function compactIn(value: number, divisor: number): number {
  const scaled = value / divisor;
  return Math.abs(scaled) < 10 && Math.round(scaled) !== scaled ? Math.round(scaled * 10) / 10 : Math.round(scaled);
}

/** A count in a compact place: 950, 182k, 1.2M, 20M. */
export function formatCompact(value: number): string {
  if (Math.abs(value) < 1000) return formatCount(value);
  // The first unit the count, rounded, stays under a thousand of: 999,950 is 1M, not 1,000k.
  const fit = COMPACT_UNITS.find((one) => Math.abs(compactIn(value, one.divisor)) < 1000) ?? COMPACT_UNITS[2];
  return `${formatDecimal(compactIn(value, fit.divisor), 1)}${fit.unit}`;
}

/** "1,370 / 20M": what is used, then the limit, compact. */
export function formatUsage(used: number, limit: number): string {
  return `${formatCount(used)} / ${formatCompact(limit)}`;
}

/** How many times something happened, in words: once, twice, three times, 12 times. */
export function formatTimes(count: number): string {
  const words = ['never', 'once', 'twice', 'three times', 'four times', 'five times'];
  return words[count] ?? `${formatCount(count)} times`;
}

/**
 * A metric's value with its unit as a person says it. Units are UCUM, as
 * OpenTelemetry writes them: `{token}` is a count of tokens, `By` bytes,
 * `s` and `ms` time, `{microUSD}` millionths of a dollar.
 */
export function formatQuantity(value: number, unit: string): string {
  switch (unit) {
    case '':
    case '1':
      return formatDecimal(value, 3);
    case 'By':
      return formatBytes(value);
    case 's':
      return `${formatDecimal(value, 3)} s`;
    case 'ms':
      return `${formatDecimal(value, 1)} ms`;
    case '{microUSD}':
      return formatDollars(value / 1_000_000);
    case '{USD}':
      return formatDollars(value);
  }
  const counted = /^\{([^{}]+)\}$/.exec(unit);
  if (counted !== null) {
    const noun = (counted[1] ?? unit).replaceAll('_', ' ');
    // An annotation may name the count in the plural already, as the budget's `{tokens}` and
    // `{model_turns}` do; it is not made plural a second time.
    const many = /[^s]s$/.test(noun) ? noun : plural(noun);
    const one = many === noun ? noun.slice(0, -1) : noun;
    return `${formatDecimal(value, 3)} ${value === 1 ? one : many}`;
  }
  return `${formatDecimal(value, 3)} ${unit}`;
}

/** Dollars to the cent, or to four places when under a cent's worth matters: $0.0123. */
function formatDollars(dollars: number): string {
  const sign = dollars < 0 ? '-' : '';
  const amount = Math.abs(dollars);
  if (amount < 1) return `${sign}$${formatDecimal(amount, 4)}`;
  // Whole dollars keep their cents, "$2.50", as prices are written.
  const [whole = '', cents = ''] = formatDecimal(amount, 2).split('.');
  return `${sign}$${whole}.${cents.padEnd(2, '0')}`;
}

function plural(noun: string): string {
  return /(s|x|ch|sh)$/.test(noun) ? `${noun}es` : `${noun}s`;
}

/** The line under a conversation's title: its parts joined with a middle dot, the empty ones left out. */
export function metaLine(parts: readonly string[]): string {
  return parts.filter((part) => part !== '').join(' · ');
}

/** What the tokens of a conversation came to: "1,370 in · 90 out", with what the cache gave only when it gave any. */
export function describeTokens(tokens: { readonly input: number; readonly output: number; readonly cacheRead: number }): string {
  if (tokens.input + tokens.output === 0) return '';
  const cache = tokens.cacheRead > 0 ? ` (${formatCount(tokens.cacheRead)} cached)` : '';
  return `${formatCount(tokens.input)} in${cache} · ${formatCount(tokens.output)} out`;
}
