// What the evaluation harness hands the process that runs one task (17.2).
// The harness and the agent it evaluates can come from different revisions:
// this file is the whole of what the two must agree on. It holds a task's
// prompts and starting files and never its graders.

import { fields, integer, list, nonEmptyList, oneOf, string, tagged, wire } from '@fwa/codec';
import type { Codec } from '@fwa/codec';
import type { ActorId, Count, Identity, NonEmptyArray, WorkspacePath } from '@fwa/core';
import type { ScriptedPart, ScriptedReply } from '../scripted/scripted.ts';

/** The replies of a scripted model, for one agent or for several by agent id. */
export type DriverScript =
  | { readonly kind: 'Single'; readonly replies: readonly ScriptedReply[]; readonly afterCompaction: readonly ScriptedReply[] }
  | { readonly kind: 'ByAgent'; readonly agents: readonly { readonly agent: string; readonly replies: readonly ScriptedReply[] }[] };

export type DriverProvider =
  | { readonly kind: 'Scripted'; readonly script: DriverScript }
  /**
   * The real vendors, reached through the harness's relay. This process holds
   * no key: `secretVariables` are given a placeholder, and the relay's own
   * egress proxy attaches the real one.
   */
  | { readonly kind: 'Live'; readonly relay: string; readonly token: string; readonly secretVariables: readonly string[] };

export interface DriverRequest {
  readonly host: 'node' | 'deno';
  /** The session's directory. It must not exist yet: every run is a fresh session. */
  readonly directory: string;
  readonly configText: string;
  readonly files: readonly { readonly path: WorkspacePath; readonly content: string }[];
  readonly prompts: NonEmptyArray<string>;
  /** How long one user turn may take before this process gives up. */
  readonly wallMsPerPrompt: Count;
  readonly provider: DriverProvider;
}

const said = fields<{ readonly say: string }>({ say: string });
const called = fields<{ readonly call: string; readonly tool: string; readonly args: string }>({ call: string, tool: string, args: string });

/** A part has no tag: it is a `say` or a `call`, told apart by its fields. */
const scriptedPart: Codec<ScriptedPart> = {
  shape: { kind: 'Unknown' },
  read: (input, path) => {
    const text = said.read(input, path);
    return text.ok ? text : called.read(input, path);
  },
  encode: (value) => ('say' in value ? said.encode(value) : called.encode(value)),
};

const scriptedReply: Codec<ScriptedReply> = fields<ScriptedReply>({ parts: list(scriptedPart), inputTokens: integer });

export const driverScript: Codec<DriverScript> = tagged<DriverScript, 'kind'>('kind', {
  Single: { replies: list(scriptedReply), afterCompaction: list(scriptedReply) },
  ByAgent: { agents: list(fields({ agent: string, replies: list(scriptedReply) })) },
});

export const driverRequest: Codec<DriverRequest> = fields<DriverRequest>({
  host: oneOf(['node', 'deno']),
  directory: string,
  configText: string,
  files: list(fields({ path: wire.workspacePath, content: string })),
  prompts: nonEmptyList(string),
  wallMsPerPrompt: wire.count,
  provider: tagged<DriverProvider, 'kind'>('kind', {
    Scripted: { script: driverScript },
    Live: { relay: string, token: string, secretVariables: list(string) },
  }),
});

/**
 * What the harness hands the process that replays a regression case (17.1). The
 * core that is replayed is the one of the revision under evaluation, so the
 * replay runs in that revision's code and not in the harness. The request
 * holds the recorded log and the reproducing message, and never what the
 * harness expects the core to do with them.
 */
export interface ReplayRequest {
  readonly configText: string;
  readonly actor: ActorId;
  /** The actor's stored spec, as the session's directory holds it. */
  readonly spec: string;
  readonly identity: Identity;
  /** The recorded events to fold, in order, each as the store holds it. */
  readonly events: readonly string[];
  /** The message that reproduced the bug, as the codec of agent messages writes it. */
  readonly message: string;
}

export type ReplayReply =
  /** The core handled the message: the kinds of the events it produced, in order. */
  | { readonly kind: 'Replayed'; readonly events: readonly string[] }
  | { readonly kind: 'Faulted'; readonly detail: string }
  | { readonly kind: 'NotReplayable'; readonly detail: string };

export const replayRequest: Codec<ReplayRequest> = fields<ReplayRequest>({
  configText: string,
  actor: wire.actorId,
  spec: string,
  identity: fields<Identity>({ name: string, version: string, commit: string, host: string }),
  events: list(string),
  message: string,
});

export const replayReply: Codec<ReplayReply> = tagged<ReplayReply, 'kind'>('kind', {
  Replayed: { events: list(string) },
  Faulted: { detail: string },
  NotReplayable: { detail: string },
});

/** What the relay reads from a relayed request. */
export const RELAY_TARGET = 'x-fwa-relay-target';
export const RELAY_METHOD = 'x-fwa-relay-method';
export const RELAY_TOKEN = 'x-fwa-relay-token';
/** What the driver's process holds where a key would be. It is not a secret. */
export const RELAY_PLACEHOLDER = 'held-by-the-evaluation-relay';

/** How the driver ended, as its exit code. */
export const DRIVER_EXIT = { finished: 0, timedOut: 3 } as const;
