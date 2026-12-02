// Server-sent events, parsed from text as it arrives. The web client reads the
// stream with fetch, not EventSource, so that it can send the token in a
// header rather than in the address.

export interface SseMessage {
  /** The message's `event:` field; `message` when it has none. */
  readonly event: string;
  readonly data: string;
}

export interface SseProgress {
  readonly messages: readonly SseMessage[];
  /** Text that does not yet end a message. Give it back with the next chunk. */
  readonly pending: string;
}

function parseBlock(block: string): SseMessage | undefined {
  let event = 'message';
  const data: string[] = [];
  for (const line of block.split('\n')) {
    if (line === '' || line.startsWith(':')) continue;
    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    const rest = colon === -1 ? '' : line.slice(colon + 1);
    const value = rest.startsWith(' ') ? rest.slice(1) : rest;
    if (field === 'event') event = value;
    else if (field === 'data') data.push(value);
  }
  return data.length === 0 ? undefined : { event, data: data.join('\n') };
}

export function sseFeed(pending: string, chunk: string): SseProgress {
  // A carriage return may be the first half of a line end that the next chunk completes.
  const joined = pending + chunk;
  const held = joined.endsWith('\r') ? '\r' : '';
  const text = (held === '' ? joined : joined.slice(0, -1)).replaceAll('\r\n', '\n').replaceAll('\r', '\n');
  const messages: SseMessage[] = [];
  let start = 0;
  for (;;) {
    const end = text.indexOf('\n\n', start);
    if (end === -1) break;
    const message = parseBlock(text.slice(start, end));
    if (message !== undefined) messages.push(message);
    start = end + 2;
  }
  return { messages, pending: text.slice(start) + held };
}
