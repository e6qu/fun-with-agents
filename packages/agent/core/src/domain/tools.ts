// Tools as the core sees them: descriptors (data about a tool) and
// invocations (a parsed call). Tool arguments are parsed at the boundary into
// `ToolInvocation`; the core never sees unparsed arguments (19.2).

import type { ActorId, Count, LayerId, ToolName, ToolSource, WorkspacePath } from '../base/brand.ts';
import type { HttpHeader, HttpMethod, HttpsUrl } from './egress.ts';
import type { Payload } from '../base/payload.ts';
import type { NonEmptyArray } from '../base/result.ts';
import type { TypeShape } from '../base/shape.ts';
import type { EditOccurrence, GrepLimits, Program, ReadRange, WriteMode } from './workspace.ts';
import type { FilePatch } from './patch.ts';
import type { Brief } from '../delegation/brief.ts';
import type { Workflow } from '../delegation/workflow.ts';
import type { Plan } from '../delegation/plan.ts';

export type ToolAccess = 'ReadOnly' | 'Mutating';

/** A tool whose results legitimately repeat is declared as polling, with its own bound (26.2). */
export type ToolPolling = { readonly kind: 'NotPolling' } | { readonly kind: 'Polling'; readonly maxPolls: Count };

/** Whether a tool's schema is in the request prefix or found on demand (T4). */
export type ToolLoading = 'Upfront' | 'Deferred';

/** How a tool source is offered to the model (T1, T2). */
export type CallingStyle = 'Direct' | 'CodeMode';

export interface ToolDescriptor {
  readonly name: ToolName;
  readonly source: ToolSource;
  readonly description: string;
  readonly input: TypeShape;
  /** `Unknown` when the tool declares no output schema, explicitly (T5). */
  readonly output: TypeShape;
  readonly access: ToolAccess;
  readonly polling: ToolPolling;
  readonly loading: ToolLoading;
}

export interface ToolSourceStyle {
  readonly source: ToolSource;
  readonly style: CallingStyle;
}

/** A file operation as a model or code-mode program asks for it. The core adds the layer. */
export type FileOp =
  | { readonly kind: 'Read'; readonly path: WorkspacePath; readonly range: ReadRange }
  | { readonly kind: 'Write'; readonly path: WorkspacePath; readonly content: Payload; readonly mode: WriteMode }
  | {
      readonly kind: 'Edit';
      readonly path: WorkspacePath;
      readonly find: string;
      readonly replace: string;
      readonly occurrence: EditOccurrence;
    }
  /** A multi-file unified diff, parsed (PJ4). */
  | { readonly kind: 'Patch'; readonly files: NonEmptyArray<FilePatch> }
  | { readonly kind: 'List'; readonly path: WorkspacePath; readonly depth: Count }
  | { readonly kind: 'Glob'; readonly base: WorkspacePath; readonly pattern: string }
  | {
      readonly kind: 'Grep';
      readonly base: WorkspacePath;
      readonly pattern: string;
      readonly caseSensitive: boolean;
      readonly glob: { readonly kind: 'AllFiles' } | { readonly kind: 'Matching'; readonly pattern: string };
      readonly limits: GrepLimits;
    }
  | { readonly kind: 'Stat'; readonly path: WorkspacePath }
  | { readonly kind: 'MakeDirectory'; readonly path: WorkspacePath }
  | { readonly kind: 'Remove'; readonly path: WorkspacePath; readonly recursive: boolean }
  | { readonly kind: 'Move'; readonly from: WorkspacePath; readonly to: WorkspacePath }
  | { readonly kind: 'Snapshot'; readonly label: string }
  | { readonly kind: 'Rewind'; readonly to: LayerId }
  /** Changes a finished child made in its layer. */
  | { readonly kind: 'DiffChild'; readonly child: ActorId }
  /** Applies a finished child's changes to this agent's layer. */
  | { readonly kind: 'MergeChild'; readonly child: ActorId };

export interface TodoItem {
  readonly text: string;
  readonly status: 'Pending' | 'InProgress' | 'Done';
}

export type WaitTarget =
  | { readonly kind: 'AnyChild' }
  | { readonly kind: 'Children'; readonly children: NonEmptyArray<ActorId> };

/** A parsed tool call. The variants the core must understand are typed; the rest stay opaque. */
export type ToolInvocation =
  | { readonly kind: 'File'; readonly tool: ToolName; readonly op: FileOp }
  | { readonly kind: 'Exec'; readonly tool: ToolName; readonly program: Program }
  | {
      readonly kind: 'Fetch';
      readonly tool: ToolName;
      readonly method: HttpMethod;
      readonly url: HttpsUrl;
      readonly headers: readonly HttpHeader[];
      readonly body: { readonly kind: 'NoBody' } | { readonly kind: 'Body'; readonly payload: Payload };
    }
  | { readonly kind: 'Todo'; readonly tool: ToolName; readonly items: readonly TodoItem[] }
  /** The agent ends its task as blocked: something it cannot work around stops it, and this says what (Y1). */
  | { readonly kind: 'Blocked'; readonly tool: ToolName; readonly reason: string }
  | { readonly kind: 'Spawn'; readonly tool: ToolName; readonly brief: Brief }
  /** The whole plan, written again (20.8): own tasks, and delegated ones handed on as their turn comes. */
  | { readonly kind: 'Plan'; readonly tool: ToolName; readonly plan: Plan }
  | { readonly kind: 'SpawnWorkflow'; readonly tool: ToolName; readonly workflow: Workflow }
  | { readonly kind: 'Send'; readonly tool: ToolName; readonly to: ActorId; readonly text: string }
  | { readonly kind: 'Wait'; readonly tool: ToolName; readonly target: WaitTarget }
  | { readonly kind: 'Cancel'; readonly tool: ToolName; readonly child: ActorId }
  | { readonly kind: 'ListAgents'; readonly tool: ToolName }
  /** A model-judged acceptance check (MA12). Only the core issues it, when a delegated task ends. */
  | { readonly kind: 'Judge'; readonly tool: ToolName; readonly name: string; readonly criterion: string }
  /** Tool search (T4): the deferred tools a query matched, whose definitions load into the next request. */
  | { readonly kind: 'LoadTools'; readonly tool: ToolName; readonly query: string; readonly tools: readonly ToolName[] }
  /** An agent-side tool whose arguments the core carries without interpreting (D24). */
  | { readonly kind: 'Opaque'; readonly tool: ToolName; readonly args: Payload }
  /** A call that named no known tool, or whose arguments did not parse. */
  | { readonly kind: 'Invalid'; readonly tool: string; readonly args: Payload; readonly problem: string };

export function invocationToolName(invocation: ToolInvocation): string {
  return invocation.tool;
}
