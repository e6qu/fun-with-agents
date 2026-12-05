// The home of a server of many sessions (design 32.6), over HTTP: what the
// Sessions side bar and the home page read and ask. A server of one session
// has no home, and answers its path with NotFound.

import { client, parseJson } from '@fwa/codec';
import type { Codec } from '@fwa/codec';
import { ApiError } from './api.ts';
import type { HomeApi } from './sessions.ts';

const HOME_PATH = `/v${client.CLIENT_PROTOCOL_VERSION}/home`;

/** A session's page address on a server of many. */
export function sessionAddress(name: string): string {
  return `/sessions/${encodeURIComponent(name)}/`;
}

/** The session a page's address names, if it names one. */
export function sessionOfAddress(pathname: string): string | undefined {
  const match = /^\/sessions\/([A-Za-z0-9][A-Za-z0-9_-]{0,63})\/(index\.html)?$/.exec(pathname);
  return match?.[1];
}

async function answer<T>(response: Response, codec: Codec<T>): Promise<T> {
  const text = await response.text();
  if (!response.ok) {
    const refused = parseJson(client.clientError, text);
    if (!refused.ok) throw new ApiError('Protocol', `${HOME_PATH} answered ${response.status} without saying why`);
    throw new ApiError(refused.value.kind, refused.value.detail);
  }
  const parsed = parseJson(codec, text);
  if (!parsed.ok) throw new ApiError('Protocol', `${HOME_PATH}: the answer does not parse at ${parsed.error.path}: expected ${parsed.error.expected}, found ${parsed.error.found}`);
  return parsed.value;
}

export class HttpHome implements HomeApi {
  readonly current: string | undefined;
  readonly homeAddress = '/';
  private readonly token: () => string;

  /** `token` is read for each request, so that a token given again is used. */
  constructor(token: () => string, current: string | undefined) {
    this.token = token;
    this.current = current;
  }

  private fetch(init: RequestInit): Promise<Response> {
    return fetch(HOME_PATH, { ...init, headers: { ...init.headers, authorization: `Bearer ${this.token()}` }, cache: 'no-store', credentials: 'omit' });
  }

  async home(): Promise<client.Home> {
    return answer(await this.fetch({ method: 'GET' }), client.home);
  }

  async ask(request: client.HomeRequest): Promise<client.HomeAnswer> {
    return answer(await this.fetch({ method: 'POST', headers: { 'content-type': 'application/json' }, body: client.homeRequest.encode(request) }), client.homeAnswer);
  }

  open(name: string): void {
    location.assign(sessionAddress(name));
  }
}
