// The secrets an address may carry in its fragment, as `#secret.NAME=value`
// (7.3). Read here by hand, not with URLSearchParams: that reads the form
// encoding, where `+` is a space, and a base64 key holds `+`.

export interface AddressSecret {
  readonly name: string;
  readonly value: string;
}

export interface AddressSecrets {
  readonly secrets: readonly AddressSecret[];
  /** The fragment without the secrets, its other parts as they were written; empty when none is left. */
  readonly rest: string;
}

function decoded(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    // The text is not repeated: it may be a secret.
    throw new Error('a part of the address after "#" is not percent-encoded text');
  }
}

/** Takes the `secret.NAME=value` parts out of a fragment (without its `#`), each name and value percent-decoded on its own. */
export function secretsInFragment(fragment: string): AddressSecrets {
  const secrets: AddressSecret[] = [];
  const rest: string[] = [];
  for (const part of fragment === '' ? [] : fragment.split('&')) {
    const equals = part.indexOf('=');
    const key = decoded(equals === -1 ? part : part.slice(0, equals));
    if (!key.startsWith('secret.')) {
      rest.push(part);
      continue;
    }
    const value = equals === -1 ? '' : decoded(part.slice(equals + 1));
    if (value !== '') secrets.push({ name: key.slice('secret.'.length), value });
  }
  return { secrets, rest: rest.join('&') };
}
