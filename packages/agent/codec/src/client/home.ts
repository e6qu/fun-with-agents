// A server's home (design 32.6): the sessions of a directory of sessions and
// the workspaces they may share, as a page lists them, and what the page may
// ask of them. A workspace is a named sandbox (section 28): one working tree
// that its sessions share. Pins are the user's marks on either, kept with the
// sessions, so that every page of the same directory shows the same ones.
//
// The home is not a session's: a page asks for it beside its session's own
// protocol, and only of the server that sent it.

import type { Option } from '@fwa/core';
import { boolean, fields, integer, list, oneOf, optional, string, tagged } from '../combinators/codec.ts';
import type { Codec } from '../combinators/codec.ts';

/** A session's or a workspace's name: what `--session` and `fwa sandbox` take, and the first character a letter or digit. */
export const HOME_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

/** The longest title a session is listed with: the start of its first message. */
export const MAX_SESSION_TITLE = 120;

/** Where a session is open: in this server, in another process, or nowhere. */
export type SessionOpen = 'Here' | 'Elsewhere' | 'Closed';

export interface HomeSession {
  readonly name: string;
  readonly open: SessionOpen;
  /** False when its main agent's log ends mid-turn. */
  readonly atRest: boolean;
  /** When its main agent's last event was, in milliseconds since the epoch; none for a session with no events. */
  readonly lastAt: Option<number>;
  /** The start of its first message, or empty. */
  readonly title: string;
  /** The workspace it was made in; none for a session with a sandbox of its own. */
  readonly workspace: Option<string>;
  readonly pinned: boolean;
}

export interface HomeWorkspace {
  readonly name: string;
  /** Whether its process answers now. A stopped one is started when a session of it is opened. */
  readonly running: boolean;
  readonly pinned: boolean;
}

export type Workspaces =
  | { readonly kind: 'Offered'; readonly workspaces: readonly HomeWorkspace[] }
  /** The server was started without a directory of workspaces, or on a host that has none. */
  | { readonly kind: 'NotOffered'; readonly reason: string };

export interface Home {
  readonly sessions: readonly HomeSession[];
  readonly workspaces: Workspaces;
}

export type PinTarget = { readonly kind: 'Session'; readonly name: string } | { readonly kind: 'Workspace'; readonly name: string };

export type HomeRequest =
  /** A new session, empty until a message is sent to it; in a workspace, its tree is the workspace's. */
  | { readonly kind: 'NewSession'; readonly name: string; readonly workspace: Option<string> }
  | { readonly kind: 'NewWorkspace'; readonly name: string }
  | { readonly kind: 'Pin'; readonly target: PinTarget; readonly pinned: boolean };

/** What a request did: the home as it is after it. */
export type HomeAnswer = { readonly kind: 'Done'; readonly home: Home } | { readonly kind: 'Refused'; readonly reason: string };

export const homeSession: Codec<HomeSession> = fields<HomeSession>({
  name: string,
  open: oneOf(['Here', 'Elsewhere', 'Closed']),
  atRest: boolean,
  lastAt: optional(integer),
  title: string,
  workspace: optional(string),
  pinned: boolean,
});

export const homeWorkspace: Codec<HomeWorkspace> = fields<HomeWorkspace>({ name: string, running: boolean, pinned: boolean });

const workspaces: Codec<Workspaces> = tagged<Workspaces, 'kind'>('kind', {
  Offered: { workspaces: list(homeWorkspace) },
  NotOffered: { reason: string },
});

export const home: Codec<Home> = fields<Home>({ sessions: list(homeSession), workspaces });

const pinTarget: Codec<PinTarget> = tagged<PinTarget, 'kind'>('kind', { Session: { name: string }, Workspace: { name: string } });

export const homeRequest: Codec<HomeRequest> = tagged<HomeRequest, 'kind'>('kind', {
  NewSession: { name: string, workspace: optional(string) },
  NewWorkspace: { name: string },
  Pin: { target: pinTarget, pinned: boolean },
});

export const homeAnswer: Codec<HomeAnswer> = tagged<HomeAnswer, 'kind'>('kind', { Done: { home }, Refused: { reason: string } });

/** Why a name cannot be a session's or a workspace's, or none. */
export function homeNameProblem(what: 'session' | 'workspace', name: string): Option<string> {
  return HOME_NAME.test(name)
    ? { kind: 'None' }
    : { kind: 'Some', value: `a ${what}'s name is 1 to 64 letters, digits, "-" and "_", starting with a letter or a digit; "${name.slice(0, 80)}" is not` };
}

/** Names in code-unit order: the same on every host, whatever its locale. */
export function byName(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * The sessions as a page lists them: pinned first, then the most recent, and by name when neither tells
 * them apart. A session with no events is as old as can be.
 */
export function listedSessions(sessions: readonly HomeSession[]): readonly HomeSession[] {
  const at = (entry: HomeSession): number => (entry.lastAt.kind === 'Some' ? entry.lastAt.value : -1);
  return [...sessions].sort((a, b) => Number(b.pinned) - Number(a.pinned) || at(b) - at(a) || byName(a.name, b.name));
}
