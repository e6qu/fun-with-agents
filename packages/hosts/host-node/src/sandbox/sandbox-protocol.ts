// What passes over a named sandbox's socket (section 28), and where its files
// are. Every line is one message. A line that starts with `R` is the realm
// protocol of every host (section 5), unchanged; one that starts with `S` is
// one of the frames below, between a session (or the command line) and the
// sandbox process. Both sides parse what they read with these codecs (19.2).

import { fields, integer, list, oneOf, string, tagged, wire } from '@fwa/codec';
import type { Codec } from '@fwa/codec';
import type { LayerId } from '@fwa/core';
import { handedOutToken } from '@fwa/egress';
import type { HandedOutToken } from '@fwa/egress';
import type { SandboxSettings } from './pure/sandbox-rules.ts';

/**
 * The version of these frames. A sandbox process refuses a session that speaks another.
 * 2: realm requests carry the traceparent of the span they are made in (31, OB2).
 * 3: a session's settings carry `chunking`, and the workspace takes retained snapshots and describes them (6.2, 6.3).
 * 4: tokens handed out to a session's agents pass to the others (`HandedOut`, E4.2).
 * 5: shared imports stage on an isolated fork and finish through the broker (30.1).
 * 6: workspace environments can publish a checked batch of native shell edits.
 * 7: an import writes executable status and content in the same operation.
 * 8: stream native shell changes through private content-addressed staging.
 * 9: native permission changes can retain the original file chunks.
 * 10: checked import pieces, file-version diffs and native copy and range publication.
 * 11: byte slices without a whole-file line count for partial transfers.
 */
export const SANDBOX_PROTOCOL = 11;

export const REALM_LINE = 'R';
export const SANDBOX_LINE = 'S';

export const sandboxSettings: Codec<SandboxSettings> = fields<SandboxSettings>({
  workingDirectory: string,
  maxFileBytes: integer,
  maxLayerDepth: integer,
  pageCacheBytes: integer,
  processKillGraceMs: integer,
  chunking: fields({ minBytes: integer, averageBytes: integer, maxBytes: integer }),
});

/** What a session or the command line sends the sandbox process. */
export type ToSandbox =
  /** The first frame of a session: who it is, and its configuration's settings for the realm. */
  | { readonly kind: 'Join'; readonly protocol: number; readonly directory: string; readonly session: string; readonly settings: SandboxSettings }
  /** The notice with this number is in the session's log: the process need not keep it any longer. */
  | { readonly kind: 'Ack'; readonly notice: number }
  /** The hard time limit of one of the session's programs passed (7.1): the realm is killed. */
  | { readonly kind: 'KillRealm' }
  /**
   * Tokens handed out to the session's agents that have not expired, sealed:
   * all of them when it joins, and each one after (E4.2). A program of the
   * session can leave one in the tree, where the others' programs can read it.
   */
  | { readonly kind: 'HandedOut'; readonly tokens: readonly HandedOutToken[] }
  /** From the command line: how the sandbox stands. Answered, then the connection is closed. */
  | { readonly kind: 'Status' }
  /** From the command line: kill the realm and end the process. */
  | { readonly kind: 'Stop' };

export interface MemberStatus {
  readonly member: string;
  readonly directory: string;
  readonly session: string;
  readonly connected: 'Connected' | 'Away';
}

export interface SandboxStatus {
  readonly name: string;
  readonly id: string;
  readonly tree: string;
  readonly realm: 'Running' | 'Starting' | 'Stopped';
  readonly members: readonly MemberStatus[];
  /** Programs that wait for the realm, of every session. */
  readonly waiting: number;
}

/** What the sandbox process sends a session or the command line. */
export type FromSandbox =
  | {
      readonly kind: 'Joined';
      /** The sandbox's id, made when it was: a sandbox made again under the same name has another. */
      readonly sandbox: string;
      readonly name: string;
      /** The session's name in the sandbox. Its program ids and keyed requests are kept apart under it. */
      readonly member: string;
      /** The working tree every session in the sandbox works in. */
      readonly tree: LayerId;
      readonly database: 'Created' | 'Opened';
    }
  | { readonly kind: 'Refused'; readonly detail: string }
  | { readonly kind: 'Notice'; readonly seq: number; readonly text: string }
  /** Tokens handed out to the agents of the sandbox's sessions: those not expired when it joins, and each one after. */
  | { readonly kind: 'HandedOut'; readonly tokens: readonly HandedOutToken[] }
  | { readonly kind: 'Status'; readonly status: SandboxStatus }
  | { readonly kind: 'Stopping' };

export const toSandbox: Codec<ToSandbox> = tagged<ToSandbox, 'kind'>('kind', {
  Join: { protocol: integer, directory: string, session: string, settings: sandboxSettings },
  Ack: { notice: integer },
  KillRealm: {},
  HandedOut: { tokens: list(handedOutToken) },
  Status: {},
  Stop: {},
});

const sandboxStatus: Codec<SandboxStatus> = fields<SandboxStatus>({
  name: string,
  id: string,
  tree: string,
  realm: oneOf(['Running', 'Starting', 'Stopped']),
  members: list(fields<MemberStatus>({ member: string, directory: string, session: string, connected: oneOf(['Connected', 'Away']) })),
  waiting: integer,
});

export const fromSandbox: Codec<FromSandbox> = tagged<FromSandbox, 'kind'>('kind', {
  Joined: { sandbox: string, name: string, member: string, tree: wire.layerId, database: oneOf(['Created', 'Opened']) },
  Refused: { detail: string },
  Notice: { seq: integer, text: string },
  HandedOut: { tokens: list(handedOutToken) },
  Status: { status: sandboxStatus },
  Stopping: {},
});

export { sandboxPaths, startAdvice } from './sandbox-paths.ts';
export type { SandboxPaths } from './sandbox-paths.ts';
