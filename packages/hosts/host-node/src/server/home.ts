// A server's home (design 32.6): the sessions of a directory of sessions, the
// workspaces they may share, and the pins on either, served beside each
// session's own protocol. `fwa serve --sessions` serves one of these; each
// session in it is opened the first time a page asks for it, and stays open
// until the server stops.
//
// A workspace is a named sandbox (section 28): a session made in one works in
// its tree. A stopped workspace is started when a session of it is opened.
//
// The pins are kept with the sessions, in `pins.json` in their directory, so
// that every page of the same directory shows the same ones. No session can
// have that name: a session's name has no ".".

import { closeSync, constants, existsSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, writeSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { client, fields, list, parseJson, string } from '@fwa/codec';
import type { Codec } from '@fwa/codec';
import type { Option } from '@fwa/core';
import { CLIENT_API_PREFIX, ClientService, NoticeFanout, clientChannelHandler, clientHttpHandler, tokenDigest, tokenMatches } from '@fwa/runtime';
import type { ChannelCarrier, ChannelEnd, Observer, SessionNotice } from '@fwa/runtime';
import { processLockHeld } from '../sandbox/process-lock.ts';
import { sandboxNameProblem } from '../sandbox/pure/sandbox-rules.ts';
import { namedSandboxPaths, sandboxStatus } from '../sandbox/sandbox-launch.ts';
import type { NamedSandbox } from '../sandbox/sandbox-client.ts';
import { sandboxPlaceProblem, sessionsDirectoryProblem } from '../sandbox/sandbox-ownership.ts';
import { makePrivateDirectory } from '../session/private-directory.ts';
import type { NodeSession } from '../session/open-session.ts';
import { letGoOfSessionDirectory } from '../session/session-lock.ts';
import { recordedSandbox, summariseSession } from '../session/session-summary.ts';

const PINS_FILE = 'pins.json';
/** How long a page has, from connecting to a session, to send its token. As for one session's server. */
const HELLO_DEADLINE_MS = 10_000;
/** How many channels may wait for their token, or for their session to open, at once (W1). */
const MAX_WAITING_CHANNELS = 16;
/** What a page may send behind its token while its session opens. */
const MAX_EARLY_MESSAGES = 64;
const MAX_EARLY_UNITS = 1_000_000;
const JSON_HEADERS = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' };
/** The home's own path in the client protocol. */
export const HOME_PATH = `${CLIENT_API_PREFIX}home`;

interface Pins {
  readonly sessions: readonly string[];
  readonly workspaces: readonly string[];
}

const pinsCodec: Codec<Pins> = fields<Pins>({ sessions: list(string), workspaces: list(string) });

export interface SessionsHomeOptions {
  /** The directory of sessions: each session is the directory of its name in it. */
  readonly sessions: string;
  /** The directory of named sandboxes, the workspaces; none when the server was given none. */
  readonly sandboxes: Option<string>;
  readonly token: string;
  readonly followQueue: number;
  /** Opens a session's directory, in a workspace or with a sandbox of its own. */
  readonly openSession: (directory: string, sandbox: Option<NamedSandbox>, notify: (notice: SessionNotice) => void) => Promise<NodeSession>;
  /** Makes a workspace and starts it. */
  readonly makeWorkspace: (sandbox: NamedSandbox) => Promise<void>;
  /** Starts a workspace that is stopped. */
  readonly startWorkspace: (sandbox: NamedSandbox) => Promise<void>;
  readonly log: Observer;
}

interface Served {
  readonly opened: NodeSession;
  readonly api: (request: Request) => Promise<Response>;
  readonly channel: (carrier: ChannelCarrier) => ChannelEnd;
}

function problemOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

function refuse(error: client.ClientError, status: number): Response {
  return new Response(client.clientError.encode(error), { status, headers: JSON_HEADERS });
}

/** The body of a request, or none when it is longer than `max` bytes. */
async function boundedText(request: Request, max: number): Promise<string | undefined> {
  if (request.body === null) return '';
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) break;
    length += chunk.value.length;
    if (length > max) {
      await reader.cancel();
      return undefined;
    }
    chunks.push(chunk.value);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

export class SessionsHome {
  private readonly options: SessionsHomeOptions;
  private readonly directory: string;
  private readonly expected: Promise<Uint8Array>;
  /** The sessions this server has opened, or is opening, by name. One that failed to open is forgotten, so it can be tried again. */
  private readonly served = new Map<string, Promise<Served>>();
  /** Workspaces being started, by name, so that two sessions of one stopped workspace start it once. */
  private readonly starting = new Map<string, Promise<void>>();
  private waiting = 0;

  constructor(options: SessionsHomeOptions) {
    this.options = options;
    this.directory = resolve(options.sessions);
    const problem = sessionsDirectoryProblem(this.directory);
    if (problem.kind === 'Some') throw new Error(problem.value);
    makePrivateDirectory(this.directory);
    this.expected = tokenDigest(options.token);
  }

  // --- the home -------------------------------------------------------------------------------------

  /** The sessions and workspaces as they are now. */
  async home(): Promise<client.Home> {
    const pins = this.readPins();
    const sessions: client.HomeSession[] = [];
    for (const name of this.sessionNames()) {
      const directory = join(this.directory, name);
      try {
        const summary = summariseSession(directory, client.MAX_SESSION_TITLE);
        sessions.push({
          name,
          open: this.isServed(name) ? 'Here' : processLockHeld(join(directory, 'session.lock')) ? 'Elsewhere' : 'Closed',
          atRest: summary.atRest,
          lastAt: summary.lastAt,
          title: summary.title,
          workspace: summary.sandbox,
          pinned: pins.sessions.includes(name),
        });
      } catch (cause) {
        // One session that cannot be read does not hide the others.
        this.options.log.error(`session ${name} could not be listed: ${problemOf(cause)}`);
      }
    }
    return { sessions, workspaces: await this.workspaces(pins) };
  }

  /** Does what a page asked, and answers with the home after it; refused, with the reason, when it cannot be done. */
  async ask(request: client.HomeRequest): Promise<client.HomeAnswer> {
    const refused = (reason: string): client.HomeAnswer => ({ kind: 'Refused', reason });
    switch (request.kind) {
      case 'NewSession': {
        const problem = client.homeNameProblem('session', request.name);
        if (problem.kind === 'Some') return refused(problem.value);
        const directory = join(this.directory, request.name);
        if (existsSync(directory)) return refused(`there is already a session called ${request.name}`);
        if (request.workspace.kind === 'Some') {
          const where = this.workspaceProblem(request.workspace.value);
          if (where !== undefined) return refused(where);
        }
        try {
          mkdirSync(directory, { mode: 0o700 });
        } catch {
          // Made by another request since it was looked for.
          return refused(`there is already a session called ${request.name}`);
        }
        try {
          // Opened now, so that a session made in a workspace is recorded as one of its members before anything else opens it.
          await this.open(request.name, request.workspace);
        } catch (cause) {
          // Nothing of it is kept: it was made a moment ago, and holds nothing yet. The lock this process may have
          // taken on it goes first: the hold is kept by path, so a session made again with this name would
          // otherwise be taken as held, while the lock was on the file removed here.
          letGoOfSessionDirectory(directory);
          rmSync(directory, { recursive: true, force: true });
          return refused(`session ${request.name} could not be made: ${problemOf(cause)}`);
        }
        break;
      }
      case 'NewWorkspace': {
        if (this.options.sandboxes.kind === 'None') return refused('this server keeps no workspaces: start it with --sandboxes <directory>');
        const problem = client.homeNameProblem('workspace', request.name);
        if (problem.kind === 'Some') return refused(problem.value);
        try {
          await this.options.makeWorkspace({ sandboxes: this.options.sandboxes.value, name: request.name });
        } catch (cause) {
          return refused(`workspace ${request.name} could not be made: ${problemOf(cause)}`);
        }
        break;
      }
      case 'Pin': {
        const { target, pinned } = request;
        const pins = this.readPins();
        const key = target.kind === 'Session' ? 'sessions' : 'workspaces';
        const known = target.kind === 'Session' ? this.isSession(target.name) : this.workspaceNames().includes(target.name);
        // A pin may be taken off what is gone; one is not put on what is not there.
        if (pinned && !known) return refused(`there is no ${target.kind === 'Session' ? 'session' : 'workspace'} called ${target.name}`);
        const others = pins[key].filter((name) => name !== target.name);
        this.writePins({ ...pins, [key]: pinned ? [...others, target.name] : others });
        break;
      }
    }
    return { kind: 'Done', home: await this.home() };
  }

  /** The home's part of the client protocol: GET reads it, POST asks it. Everything else under the prefix is a session's. */
  async handle(request: Request): Promise<Response> {
    const path = new URL(request.url).pathname;
    const header = request.headers.get('authorization') ?? '';
    const presented = header.startsWith('Bearer ') ? header.slice('Bearer '.length) : '';
    if (!(await tokenMatches(presented, await this.expected))) return refuse({ kind: 'Unauthorized', detail: 'the server refused that token' }, 401);
    if (path !== HOME_PATH) return refuse({ kind: 'NotFound', detail: `this server keeps many sessions: each one's protocol is under /sessions/<name>${CLIENT_API_PREFIX}` }, 404);
    if (request.method === 'GET') return new Response(client.home.encode(await this.home()), { status: 200, headers: JSON_HEADERS });
    if (request.method !== 'POST') return refuse({ kind: 'BadRequest', detail: `${HOME_PATH} is read with GET and asked with POST` }, 405);
    const text = await boundedText(request, client.MAX_HTTP_BODY_BYTES);
    if (text === undefined) return refuse({ kind: 'BadRequest', detail: `the request is longer than ${client.MAX_HTTP_BODY_BYTES} bytes` }, 413);
    const parsed = parseJson(client.homeRequest, text);
    if (!parsed.ok) return refuse({ kind: 'BadRequest', detail: `the request does not parse at ${parsed.error.path}: expected ${parsed.error.expected}` }, 400);
    return new Response(client.homeAnswer.encode(await this.ask(parsed.value)), { status: 200, headers: JSON_HEADERS });
  }

  // --- each session ---------------------------------------------------------------------------------

  /** A request to a session's protocol, its path already without `/sessions/<name>`. A session not open here is opened. */
  async api(name: string, request: Request): Promise<Response> {
    // Checked before anything is opened: a page without the token opens nothing.
    const header = request.headers.get('authorization') ?? '';
    const presented = header.startsWith('Bearer ') ? header.slice('Bearer '.length) : '';
    if (!(await tokenMatches(presented, await this.expected))) return refuse({ kind: 'Unauthorized', detail: 'the server refused that token' }, 401);
    if (!this.isSession(name)) return refuse({ kind: 'NotFound', detail: `there is no session called ${name}` }, 404);
    let served: Served;
    try {
      served = await this.open(name, undefined);
    } catch (cause) {
      return refuse({ kind: 'ServerError', detail: `session ${name} could not be opened: ${problemOf(cause)}` }, 500);
    }
    return served.api(request);
  }

  /**
   * A WebSocket to a session. Its first message, the token, is checked here before the session is opened; then the
   * session's own channel is given every message from the first, and checks the token again as it always does. A
   * session that cannot be opened is refused with the reason, which the page shows.
   */
  channel(name: string, carrier: ChannelCarrier): ChannelEnd {
    if (this.waiting >= MAX_WAITING_CHANNELS) {
      carrier.close({ kind: 'TryAgainLater', reason: `${MAX_WAITING_CHANNELS} channels are already waiting` });
      return { receive: () => undefined, closed: () => undefined };
    }
    this.waiting += 1;
    let counted = true;
    const uncount = (): void => {
      if (counted) this.waiting -= 1;
      counted = false;
    };
    let state: 'Waiting' | 'Opening' | 'Open' | 'Gone' = 'Waiting';
    let inner: ChannelEnd | undefined;
    const early: string[] = [];
    let earlyUnits = 0;
    const end = (close: Parameters<ChannelCarrier['close']>[0]): void => {
      if (state === 'Gone') return;
      state = 'Gone';
      uncount();
      clearTimeout(deadline);
      carrier.close(close);
    };
    const refuseWith = (error: client.ClientError, close: Parameters<ChannelCarrier['close']>[0]): void => {
      void carrier.send(client.channelReply.encode({ kind: 'Refused', id: 0, error })).then(() => end(close));
    };
    const deadline = setTimeout(() => {
      if (state === 'Waiting') end({ kind: 'PolicyViolation', reason: `no Hello with the token within ${HELLO_DEADLINE_MS} ms` });
    }, HELLO_DEADLINE_MS);

    return {
      receive: (text) => {
        if (state === 'Gone') return;
        if (state === 'Open') {
          inner?.receive(text);
          return;
        }
        early.push(text);
        earlyUnits += text.length;
        if (early.length > MAX_EARLY_MESSAGES || earlyUnits > MAX_EARLY_UNITS) {
          end({ kind: 'PolicyViolation', reason: 'too much was sent before the session opened' });
          return;
        }
        if (state === 'Opening') return;
        state = 'Opening';
        clearTimeout(deadline);
        const hello = parseJson(client.channelCall, text);
        const token = hello.ok && hello.value.kind === 'Hello' ? hello.value.token : '';
        this.expected
          .then((expected) => tokenMatches(token, expected))
          .then(async (matches) => {
            if (state !== 'Opening') return;
            if (!matches) {
              refuseWith({ kind: 'Unauthorized', detail: 'the server refused that token' }, { kind: 'PolicyViolation', reason: 'the token was refused' });
              return;
            }
            if (!this.isSession(name)) {
              refuseWith({ kind: 'NotFound', detail: `there is no session called ${name}` }, { kind: 'PolicyViolation', reason: 'no such session' });
              return;
            }
            let served: Served;
            try {
              served = await this.open(name, undefined);
            } catch (cause) {
              if (state === 'Opening') refuseWith({ kind: 'ServerError', detail: `session ${name} could not be opened: ${problemOf(cause)}` }, { kind: 'ServerError', reason: 'the session could not be opened' });
              return;
            }
            if (state !== 'Opening') return;
            state = 'Open';
            uncount();
            inner = served.channel(carrier);
            for (const message of early.splice(0)) inner.receive(message);
          })
          .catch((cause: unknown) => {
            this.options.log.error(`a channel to session ${name} failed: ${problemOf(cause)}`);
            end({ kind: 'ServerError', reason: 'the server failed while answering; see its logs' });
          });
      },
      closed: () => {
        const was = state;
        state = 'Gone';
        uncount();
        clearTimeout(deadline);
        if (was === 'Open') inner?.closed();
      },
    };
  }

  /** Ends every session this server opened. */
  async close(): Promise<void> {
    const opened = await Promise.allSettled([...this.served.values()]);
    for (const result of opened) if (result.status === 'fulfilled') await result.value.opened.workspace.terminate();
  }

  // --- inside ---------------------------------------------------------------------------------------

  private isServed(name: string): boolean {
    return this.served.has(name);
  }

  /** The session called `name`, opened here if it is not yet. `workspace` places a new one; one that exists is opened where it was made. */
  private open(name: string, workspace: Option<string> | undefined): Promise<Served> {
    const known = this.served.get(name);
    if (known !== undefined) return known;
    const opening = this.openNow(name, workspace);
    this.served.set(name, opening);
    opening.catch(() => {
      if (this.served.get(name) === opening) this.served.delete(name);
    });
    return opening;
  }

  private async openNow(name: string, given: Option<string> | undefined): Promise<Served> {
    const directory = join(this.directory, name);
    const place = given ?? (existsSync(join(directory, 'session.sqlite')) ? recordedSandbox(directory) : { kind: 'None' as const });
    let sandbox: Option<NamedSandbox> = { kind: 'None' };
    if (place.kind === 'Some') {
      // A store is read, not believed: the name it records is checked as one a page asks for is.
      const named = sandboxNameProblem(place.value);
      if (named.kind === 'Some') throw new Error(`it records workspace "${place.value}", which is not a workspace's name: ${named.value}`);
      if (this.options.sandboxes.kind === 'None') throw new Error(`it was made in workspace ${place.value}, and this server keeps no workspaces: start it with --sandboxes <directory>`);
      sandbox = { kind: 'Some', value: { sandboxes: this.options.sandboxes.value, name: place.value } };
      await this.running(sandbox.value);
    }
    const fanout = new NoticeFanout();
    const opened = await this.options.openSession(directory, sandbox, (notice) => fanout.publish(notice));
    try {
      const service = new ClientService(opened.session, fanout, { followQueueLimit: this.options.followQueue, sandbox: opened.sandbox, signals: { kind: 'Files' } });
      const log = opened.signals.observer('server');
      return {
        opened,
        api: await clientHttpHandler(service, this.options.token),
        channel: await clientChannelHandler(service, this.options.token, { helloDeadlineMs: HELLO_DEADLINE_MS, maxWaiting: MAX_WAITING_CHANNELS, log }),
      };
    } catch (cause) {
      await opened.workspace.terminate();
      throw cause;
    }
  }

  /** Starts a workspace that is not running; two sessions opening at once start it once. */
  private running(sandbox: NamedSandbox): Promise<void> {
    const known = this.starting.get(sandbox.name);
    if (known !== undefined) return known;
    const start = (async () => {
      const paths = namedSandboxPaths(sandbox);
      if ((await sandboxStatus(paths, 2_000)) !== undefined) return;
      if (processLockHeld(paths.lock)) throw new Error(`workspace ${sandbox.name} has a process that does not answer; see ${paths.log}`);
      await this.options.startWorkspace(sandbox);
    })();
    this.starting.set(sandbox.name, start);
    void start.finally(() => this.starting.delete(sandbox.name)).catch(() => undefined);
    return start;
  }

  /** Whether `name` is a session of the directory: a name a session can have, whose directory holds its store. */
  private isSession(name: string): boolean {
    return this.served.has(name) || (client.HOME_NAME.test(name) && existsSync(join(this.directory, name, 'session.sqlite')));
  }

  private sessionNames(): string[] {
    return readdirSync(this.directory)
      .filter((name) => client.HOME_NAME.test(name) && existsSync(join(this.directory, name, 'session.sqlite')))
      .sort();
  }

  /** The workspaces in the directory of sandboxes: what is there and is no sandbox (`lost+found`, one another user could write) is left out. */
  private workspaceNames(): string[] {
    if (this.options.sandboxes.kind === 'None') return [];
    const sandboxes = this.options.sandboxes.value;
    if (!existsSync(sandboxes)) return [];
    return readdirSync(sandboxes, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && sandboxNameProblem(entry.name).kind === 'None')
      .map((entry) => entry.name)
      .filter((name) => existsSync(namedSandboxPaths({ sandboxes, name }).records) && sandboxPlaceProblem(sandboxes, namedSandboxPaths({ sandboxes, name }).directory).kind === 'None')
      .sort();
  }

  /** Why a new session cannot be made in the workspace called `name`, or nothing. */
  private workspaceProblem(name: string): string | undefined {
    if (this.options.sandboxes.kind === 'None') return 'this server keeps no workspaces: start it with --sandboxes <directory>';
    return this.workspaceNames().includes(name) ? undefined : `there is no workspace called ${name}`;
  }

  private async workspaces(pins: Pins): Promise<client.Workspaces> {
    if (this.options.sandboxes.kind === 'None') return { kind: 'NotOffered', reason: 'the server was started without --sandboxes' };
    const sandboxes = this.options.sandboxes.value;
    const named = this.workspaceNames();
    // Asked together: a stopped one takes as long as the timeout to say so.
    const running = await Promise.all(named.map(async (name) => (await sandboxStatus(namedSandboxPaths({ sandboxes, name }), 1_000)) !== undefined));
    return { kind: 'Offered', workspaces: named.map((name, index) => ({ name, running: running[index] === true, pinned: pins.workspaces.includes(name) })) };
  }

  private readPins(): Pins {
    const file = join(this.directory, PINS_FILE);
    if (!existsSync(file)) return { sessions: [], workspaces: [] };
    const parsed = parseJson(pinsCodec, readFileSync(file, 'utf8'));
    if (!parsed.ok) {
      // A file that does not parse is not believed, and not thrown away: it is reported, and the next pin writes it anew.
      this.options.log.error(`${file} does not parse at ${parsed.error.path}; its pins are not shown`);
      return { sessions: [], workspaces: [] };
    }
    return parsed.value;
  }

  /** Written whole, then put in place, so that a reader never sees half of it. */
  private writePins(pins: Pins): void {
    const file = join(this.directory, PINS_FILE);
    const partial = `${file}.${process.pid}.partial`;
    // One a crash left is removed first, a link as a link: the new one is made, never opened through a name already there.
    rmSync(partial, { force: true });
    const descriptor = openSync(partial, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try {
      const bytes = new TextEncoder().encode(pinsCodec.encode(pins));
      let offset = 0;
      while (offset < bytes.length) offset += writeSync(descriptor, bytes, offset, bytes.length - offset);
    } finally {
      closeSync(descriptor);
    }
    renameSync(partial, file);
  }
}
