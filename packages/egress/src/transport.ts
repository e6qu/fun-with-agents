// The transport: the only place a connection is opened (E1).

import type { HttpHeader, HttpMethod } from '@fwa/core';

export interface TransportRequest {
  readonly url: string;
  readonly method: HttpMethod;
  readonly headers: readonly HttpHeader[];
  readonly body: Uint8Array | undefined;
  /** Aborting ends the request and, after the response has begun, fails its body. */
  readonly signal: AbortSignal;
}

export interface TransportResponse {
  readonly status: number;
  readonly headers: readonly HttpHeader[];
  /** The body with any content coding already removed, as WHATWG fetch delivers it. */
  readonly body: ReadableStream<Uint8Array>;
}

/**
 * Sends exactly one request and follows nothing: a redirect comes back as its
 * 3xx response. A failure to get a response is a rejection.
 */
export type Transport = (request: TransportRequest) => Promise<TransportResponse>;

function emptyBody(): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.close();
    },
  });
}

/** A transport over a WHATWG `fetch`. Redirects are never followed by the fetch itself. */
export function fetchTransport(fetchFn: typeof fetch): Transport {
  return async (request) => {
    const init: RequestInit = {
      method: request.method,
      headers: request.headers.map((header): [string, string] => [header.name, header.value]),
      redirect: 'manual',
      signal: request.signal,
    };
    if (request.body !== undefined) init.body = request.body;
    const response = await fetchFn(request.url, init);
    const headers: HttpHeader[] = [];
    response.headers.forEach((value, name) => {
      headers.push({ name, value });
    });
    return { status: response.status, headers, body: response.body ?? emptyBody() };
  };
}
