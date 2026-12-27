// A session's side of a named sandbox (section 28): the channel to the realm
// through the sandbox's socket in place of a child process of its own, and the
// notices the sandbox has for it. The realm client every host uses runs over
// it unchanged: joining is answered with the `Ready` a realm of its own would
// send, and the end of the connection is the end of that realm.

import { existsSync } from 'node:fs';
import { connect } from 'node:net';
import { none, some } from '@fwa/core';
import type { Option } from '@fwa/core';
import { parseJson } from '@fwa/codec';
import { realmMessage } from '@fwa/ports';
import type { RealmSettings, StartRealm } from '@fwa/runtime';
import type { EgressProxy, HandedOutToken } from '@fwa/egress';
import { onLines } from '../realm/lines.ts';
import { sandboxNameProblem } from './pure/sandbox-rules.ts';
import { sandboxDirectoryProblem } from './sandbox-ownership.ts';
import type { SandboxSettings } from './pure/sandbox-rules.ts';
import { REALM_LINE, SANDBOX_LINE, SANDBOX_PROTOCOL, fromSandbox, sandboxPaths, startAdvice, toSandbox } from './sandbox-protocol.ts';
import type { FromSandbox, ToSandbox } from './sandbox-protocol.ts';

/** A named sandbox as a command names it: the directory sandboxes are in, and its name there. */
export interface NamedSandbox {
  readonly autoStart?: boolean;
  readonly sandboxes: string;
  readonly name: string;
}

export type Joined = Extract<FromSandbox, { readonly kind: 'Joined' }>;

/** The settings of the realm a configuration asks for: a session joins only a sandbox that has the same. */
export function sandboxSettingsOf(config: RealmSettings): SandboxSettings {
  return {
    workingDirectory: config.workingDirectory,
    maxFileBytes: config.filesystem.maxFileBytes,
    maxLayerDepth: config.filesystem.maxLayerDepth,
    pageCacheBytes: config.filesystem.pageCacheBytes,
    processKillGraceMs: config.processKillGraceMs,
    chunking: config.filesystem.chunking,
  };
}

/** How a command that names a sandbox that is not there is told to make it. */
export function createAdvice(sandbox: NamedSandbox): string {
  return `there is no sandbox "${sandbox.name}" in ${sandbox.sandboxes}: make it with: fwa sandbox create ${sandbox.name} --sandboxes ${sandbox.sandboxes} --config <file>`;
}

interface Received {
  readonly text: string;
  readonly ack: () => void;
}

/**
 * The sandbox's notices for this session, held until the session is there to
 * take them. Each is put in the main agent's log and then acknowledged, so
 * one the process sends again after a crash is in the log at least once.
 */
export class SandboxNotices {
  private held: Received[] = [];
  private deliver: Option<(text: string) => void> = none;

  received(text: string, ack: () => void): void {
    if (this.deliver.kind === 'Some') {
      this.deliver.value(text);
      ack();
      return;
    }
    this.held.push({ text, ack });
  }

  attach(deliver: (text: string) => void): void {
    this.deliver = some(deliver);
    for (const notice of this.held.splice(0)) {
      deliver(notice.text);
      notice.ack();
    }
  }
}

/**
 * Tokens handed out to the agents of the sandbox's sessions (24.3, E4.2). A
 * program of one session can leave its token in the tree, where the others'
 * programs read it, so every session's proxy looks for them all. This
 * session's own go to the sandbox, every one at each join and each new one as
 * it is handed out; the sandbox's go to this session's proxy, which holds each
 * whose seal it can check. A token nobody's seal holds for is looked for by
 * nobody: the sandbox cannot make this session look for other text.
 */
export class SandboxTokens {
  private own: HandedOutToken[] = [];
  private others: HandedOutToken[] = [];
  private remember: Option<(tokens: readonly HandedOutToken[]) => void> = none;
  private readonly links = new Set<(tokens: readonly HandedOutToken[]) => void>();
  private readonly now: () => number;

  constructor(now: () => number) {
    this.now = now;
  }

  /**
   * The session's proxy, with the tokens its log records: the sandbox is told
   * of those, and of each its agents are handed from now on; the proxy is told
   * of the other sessions'.
   */
  through(proxy: EgressProxy, logged: readonly HandedOutToken[]): EgressProxy {
    this.handedOut(logged);
    this.remember = some((tokens) => proxy.remember(tokens));
    proxy.remember(this.others.splice(0));
    return {
      ...proxy,
      handOut: async (request, signal) => {
        const outcome = await proxy.handOut(request, signal);
        if (outcome.kind === 'HandedOut') this.handedOut([{ credential: request.credential, value: outcome.token, expiresAt: outcome.expiresAt, seal: outcome.seal }]);
        return outcome;
      },
    };
  }

  /** From the sandbox: other sessions' tokens. */
  received(tokens: readonly HandedOutToken[]): void {
    if (this.remember.kind === 'Some') this.remember.value(tokens);
    else this.others.push(...tokens);
  }

  /** A connection has joined: it is sent this session's tokens, and each new one until `unlink`. */
  linked(send: (tokens: readonly HandedOutToken[]) => void): () => void {
    const live = this.live();
    if (live.length > 0) send(live);
    this.links.add(send);
    return () => this.links.delete(send);
  }

  private handedOut(tokens: readonly HandedOutToken[]): void {
    if (tokens.length === 0) return;
    this.own.push(...tokens);
    for (const send of this.links) send(tokens);
  }

  private live(): readonly HandedOutToken[] {
    const now = this.now();
    this.own = this.own.filter((token) => token.expiresAt > now);
    return this.own;
  }
}

export interface SandboxLinkOptions {
  readonly sandbox: NamedSandbox;
  /** Who the session is: its directory, absolute, and its name. The sandbox knows it as one member by these. */
  readonly directory: string;
  readonly session: string;
  readonly settings: SandboxSettings;
  /** Whether this session belongs in the sandbox that answered: why not, when it does not. */
  readonly bind: (joined: Joined) => Option<string>;
  readonly notices: SandboxNotices;
  readonly tokens: SandboxTokens;
}

function frame(value: ToSandbox): string {
  return `${SANDBOX_LINE}${toSandbox.encode(value)}\n`;
}

/** Starts a link to the realm of a named sandbox, through its socket. */
export function sandboxRealmStarter(options: SandboxLinkOptions): StartRealm {
  const { sandbox } = options;
  // Embedding code names the sandbox too: a name that is not one would reach outside the directory of sandboxes.
  const problem = sandboxNameProblem(sandbox.name);
  if (problem.kind === 'Some') throw new Error(problem.value);
  const paths = sandboxPaths(sandbox.sandboxes, sandbox.name);
  return (events) => {
    let over = false;
    let unlink: () => void = () => undefined;
    const end = (detail: string): void => {
      if (over) return;
      over = true;
      unlink();
      events.ended(detail);
    };
    // C1: the process that answers on the socket is sent every program of this session; it must be this user's.
    const unsafe = sandboxDirectoryProblem(paths.directory);
    if (unsafe.kind === 'Some' || !existsSync(paths.records)) {
      queueMicrotask(() => end(unsafe.kind === 'Some' ? unsafe.value : createAdvice(sandbox)));
      return { send: () => undefined, kill: () => undefined, leave: () => undefined };
    }
    let joined = false;
    const socket = connect(paths.socket);
    socket.on('connect', () => {
      socket.write(frame({ kind: 'Join', protocol: SANDBOX_PROTOCOL, directory: options.directory, session: options.session, settings: options.settings }));
    });
    socket.on('error', (cause: NodeJS.ErrnoException) => {
      end(
        joined
          ? `the connection to sandbox "${sandbox.name}" failed (${cause.message}); if its process has stopped, ${startAdvice(sandbox.sandboxes, sandbox.name)}`
          : `the process of sandbox "${sandbox.name}" is not running (${cause.code ?? cause.message}); ${startAdvice(sandbox.sandboxes, sandbox.name)}`,
      );
    });
    socket.on('close', () => end(`sandbox "${sandbox.name}" closed the connection: its realm ended, or its process stopped (if so, ${startAdvice(sandbox.sandboxes, sandbox.name)})`));
    onLines(
      socket,
      (line) => {
        if (line.startsWith(REALM_LINE)) {
          if (joined) events.line(line.slice(REALM_LINE.length));
          return;
        }
        const parsed = line.startsWith(SANDBOX_LINE) ? parseJson(fromSandbox, line.slice(SANDBOX_LINE.length)) : undefined;
        if (parsed === undefined || !parsed.ok) {
          socket.destroy();
          end(`sandbox "${sandbox.name}" sent what is not a frame of the sandbox protocol`);
          return;
        }
        const value = parsed.value;
        switch (value.kind) {
          case 'Joined': {
            const refusal = options.bind(value);
            if (refusal.kind === 'Some') {
              socket.destroy();
              end(refusal.value);
              return;
            }
            joined = true;
            unlink = options.tokens.linked((tokens) => {
              if (!over && !socket.destroyed) socket.write(frame({ kind: 'HandedOut', tokens }));
            });
            // What a realm of the session's own says when it is ready; the tree is where the main agent works.
            events.line(realmMessage.encode({ id: 0, body: { kind: 'Ready', base: none, root: value.tree, database: value.database } }));
            return;
          }
          case 'Refused':
            socket.destroy();
            end(`sandbox "${sandbox.name}" refused this session: ${value.detail}`);
            return;
          case 'Notice':
            options.notices.received(value.text, () => {
              if (!socket.destroyed) socket.write(frame({ kind: 'Ack', notice: value.seq }));
            });
            return;
          case 'HandedOut':
            if (joined) options.tokens.received(value.tokens);
            return;
          case 'Status':
          case 'Stopping':
            return;
        }
      },
      () => end(`sandbox "${sandbox.name}" closed the connection`),
    );
    return {
      send: (line) => {
        if (!over && !socket.destroyed) socket.write(`${REALM_LINE}${line}\n`);
      },
      shared: true,
      // The realm is the sandbox's, so it is the sandbox's process that kills it; this link ends when it has.
      kill: () => {
        if (!over && !socket.destroyed) socket.write(frame({ kind: 'KillRealm' }));
      },
      leave: () => {
        socket.destroy();
        end('this session left the sandbox');
      },
    };
  };
}

/** Asks a sandbox's process one thing from the command line: its status, or to stop. None when nothing answers. */
export function askSandbox(socket: string, question: Extract<ToSandbox, { readonly kind: 'Status' | 'Stop' }>, timeoutMs: number): Promise<Option<FromSandbox>> {
  return new Promise((resolve) => {
    const connection = connect(socket);
    let settled = false;
    const settle = (answer: Option<FromSandbox>): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      connection.destroy();
      resolve(answer);
    };
    const timer = setTimeout(() => settle(none), timeoutMs);
    connection.on('connect', () => connection.write(frame(question)));
    connection.on('error', () => settle(none));
    onLines(
      connection,
      (line) => {
        const parsed = line.startsWith(SANDBOX_LINE) ? parseJson(fromSandbox, line.slice(SANDBOX_LINE.length)) : undefined;
        settle(parsed !== undefined && parsed.ok ? some(parsed.value) : none);
      },
      () => settle(none),
    );
  });
}
