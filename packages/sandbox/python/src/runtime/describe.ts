// What a thrown value says, as text for a report. Emscripten throws objects
// that are not Errors (its file system's ErrnoError, for one), which
// String() turns into "[object Object]".

const LIMIT = 2000;

function field(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint' || value === null || value === undefined) return String(value);
  if (typeof value === 'function') return 'a function';
  return Array.isArray(value) ? 'an array' : 'an object';
}

/** The thrown value's name and message, or for an object that is not an Error, its constructor's name and its own fields. */
export function describeThrown(cause: unknown): string {
  let text: string;
  if (cause instanceof Error) {
    text = `${cause.name}: ${cause.message}`;
  } else if (typeof cause === 'object' && cause !== null) {
    const prototype: unknown = Object.getPrototypeOf(cause);
    const constructor: unknown = typeof prototype === 'object' && prototype !== null ? Reflect.get(prototype, 'constructor') : undefined;
    const named = typeof constructor === 'function' && constructor.name !== '' && constructor.name !== 'Object' ? constructor.name : 'an object';
    const fields = Object.keys(cause).map((key) => {
      try {
        return `${key}: ${field(Reflect.get(cause, key))}`;
      } catch {
        return `${key}: (unreadable)`;
      }
    });
    text = fields.length === 0 ? `${named} with no fields` : `${named} {${fields.join(', ')}}`;
  } else {
    text = String(cause);
  }
  return text.length > LIMIT ? `${text.slice(0, LIMIT)}…` : text;
}
