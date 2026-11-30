// The one message channel between the agent and the workspace realm (section
// 5). Everything the realm says is untrusted input and is parsed with these
// codecs before anything looks at it (19.2).

import type { ExecRequest, ExecutionId, FileChange, FsReply, FsRequest, HostCallResult, LayerId, Payload, ProcessEnd, Sha256, WorkspacePath } from '@fwa/core';
import type { WheelUnpackReply } from '@fwa/python/install';
import { fields, integer, list, oneOf, payload, string, tagged, wire } from '@fwa/codec';
import type { Codec } from '@fwa/codec';

/** What one read-only mount is to hold (design 16). */
export interface MountContent {
  readonly path: WorkspacePath;
  /** Directories that hold no file. A file's own directories need not be named. */
  readonly directories: readonly WorkspacePath[];
  readonly files: readonly { readonly path: WorkspacePath; readonly content: Payload }[];
}

export type RealmRequestBody =
  | { readonly kind: 'Fs'; readonly request: FsRequest }
  /** `prelude` is the script that defines the program's `tools` object (section 10). */
  | { readonly kind: 'Exec'; readonly request: ExecRequest; readonly prelude: string }
  /** `order` is the result's place among those returned to this run; the realm gives them to the program in that order (T6). */
  | { readonly kind: 'HostReturn'; readonly execution: ExecutionId; readonly index: number; readonly order: number; readonly result: HostCallResult }
  | { readonly kind: 'Kill'; readonly execution: ExecutionId }
  /** Unpack a downloaded wheel into the layer's `site-packages` (S10). */
  | { readonly kind: 'InstallWheel'; readonly layer: LayerId; readonly fileName: string; readonly sha256: Sha256; readonly wheel: Payload }
  /**
   * Replace what the base layer holds at these mounts, all of them or none (X2).
   * Sent by the host when it opens a session, never for an agent: it is not a
   * filesystem request, so no effect of the core can become one.
   */
  | { readonly kind: 'ReplaceMounts'; readonly mounts: readonly MountContent[] }
  /** Which paths at or under these mounts a layer above the base holds, at most `limit` of them (X2). Also the host's alone. */
  | { readonly kind: 'MountOverlays'; readonly mounts: readonly WorkspacePath[]; readonly limit: number };

export interface RealmRequest {
  readonly id: number;
  readonly body: RealmRequestBody;
}

export type ProcessValue = { readonly kind: 'NoValue' } | { readonly kind: 'Returned'; readonly json: string };

export type RealmMessageBody =
  /** Sent once, when the realm has opened its database and checked its own containment (S6). */
  | { readonly kind: 'Ready'; readonly root: LayerId; readonly database: 'Created' | 'Opened' }
  | { readonly kind: 'FsDone'; readonly reply: FsReply }
  /** The program has started to run; until now it waited its turn. Its time limit counts from here. Not a final answer. */
  | { readonly kind: 'Started' }
  /** A running program asks for a tool call. Not a final answer to its request. */
  | { readonly kind: 'HostCall'; readonly index: number; readonly tool: string; readonly args: Payload }
  | {
      readonly kind: 'ProcessDone';
      readonly end: ProcessEnd;
      readonly stdout: Payload;
      readonly stderr: Payload;
      readonly value: ProcessValue;
      readonly changes: readonly FileChange[];
    }
  | { readonly kind: 'Done' }
  | { readonly kind: 'Overlays'; readonly paths: readonly WorkspacePath[] }
  | { readonly kind: 'WheelDone'; readonly reply: WheelUnpackReply }
  /** The realm could not do what was asked, or refused to start. */
  | { readonly kind: 'Fault'; readonly detail: string };

export interface RealmMessage {
  /** The id of the request this answers; 0 for `Ready`. */
  readonly id: number;
  readonly body: RealmMessageBody;
}

export const realmRequest: Codec<RealmRequest> = fields<RealmRequest>({
  id: integer,
  body: tagged<RealmRequestBody, 'kind'>('kind', {
    Fs: { request: wire.fsRequest },
    Exec: { request: wire.execRequest, prelude: string },
    HostReturn: { execution: wire.effectId, index: integer, order: integer, result: wire.hostCallResult },
    Kill: { execution: wire.effectId },
    InstallWheel: { layer: wire.layerId, fileName: string, sha256: wire.sha256, wheel: payload },
    ReplaceMounts: {
      mounts: list(
        fields<MountContent>({
          path: wire.workspacePath,
          directories: list(wire.workspacePath),
          files: list(fields<MountContent['files'][number]>({ path: wire.workspacePath, content: payload })),
        }),
      ),
    },
    MountOverlays: { mounts: list(wire.workspacePath), limit: integer },
  }),
});

export const realmMessage: Codec<RealmMessage> = fields<RealmMessage>({
  id: integer,
  body: tagged<RealmMessageBody, 'kind'>('kind', {
    Ready: { root: wire.layerId, database: oneOf(['Created', 'Opened']) },
    FsDone: { reply: wire.fsReply },
    Started: {},
    HostCall: { index: integer, tool: string, args: payload },
    ProcessDone: {
      end: wire.processEnd,
      stdout: payload,
      stderr: payload,
      value: tagged<ProcessValue, 'kind'>('kind', { NoValue: {}, Returned: { json: string } }),
      changes: list(wire.fileChange),
    },
    Done: {},
    Overlays: { paths: list(wire.workspacePath) },
    WheelDone: { reply: tagged<WheelUnpackReply, 'kind'>('kind', { Installed: { files: integer, bytes: integer }, AlreadyInstalled: {}, InstallFailed: { detail: string } }) },
    Fault: { detail: string },
  }),
});
