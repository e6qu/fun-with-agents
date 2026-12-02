// Typed results. Domain failures are returned, never thrown (design 19.1).

export interface Ok<T> {
  readonly ok: true;
  readonly value: T;
}

export interface Err<E> {
  readonly ok: false;
  readonly error: E;
}

export type Result<T, E> = Ok<T> | Err<E>;

export const ok = <T>(value: T): Ok<T> => ({ ok: true, value });
export const err = <E>(error: E): Err<E> => ({ ok: false, error });

/** Absence as a variant, never `null` or `undefined` standing in for a state. */
export type Option<T> = { readonly kind: 'None' } | { readonly kind: 'Some'; readonly value: T };

export const none: Option<never> = { kind: 'None' };
export const some = <T>(value: T): Option<T> => ({ kind: 'Some', value });

/**
 * The end of every exhaustive match. Reaching it at run time is a bug in the
 * program, so it throws: an exception in the core ends the session (K6).
 */
export function absurd(value: never): never {
  throw new Error(`unreachable variant: ${describeUnknown(value)}`);
}

function describeUnknown(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return typeof value;
}

export type NonEmptyArray<T> = readonly [T, ...T[]];

export function nonEmpty<T>(items: readonly T[]): Option<NonEmptyArray<T>> {
  return isNonEmpty(items) ? some(items) : none;
}

export function isNonEmpty<T>(items: readonly T[]): items is NonEmptyArray<T> {
  return items.length > 0;
}
