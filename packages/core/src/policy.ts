// Policy evaluation (O1): static allow rules per role for tools and paths.
// Whatever no rule allows is denied, with a denial naming what was missing.
// Pure: the same parameters and call always give the same answer.

import { WorkspacePath } from './brand.ts';
import type { AgentParameters, PathRule, RoleDefinition } from './params.ts';
import type { Denial } from './policy-types.ts';
import type { CallRef } from './protocol.ts';
import { err, ok } from './result.ts';
import type { Result } from './result.ts';
import type { FileOp, ToolAccess, ToolInvocation } from './tools.ts';

/** Mounts no role may write to, whatever its rules say (X2, section 10). */
const READ_ONLY_MOUNTS: readonly string[] = ['/self', '/tools'];

export interface PathUse {
  readonly path: WorkspacePath;
  readonly access: 'Read' | 'Write';
}

/** The paths a file operation touches and how. */
export function pathsOf(op: FileOp): readonly PathUse[] {
  switch (op.kind) {
    case 'Read':
    case 'List':
    case 'Stat':
      return [{ path: op.path, access: 'Read' }];
    case 'Glob':
    case 'Grep':
      return [{ path: op.base, access: 'Read' }];
    case 'Write':
    case 'Edit':
    case 'MakeDirectory':
    case 'Remove':
      return [{ path: op.path, access: 'Write' }];
    case 'Move':
      return [
        { path: op.from, access: 'Write' },
        { path: op.to, access: 'Write' },
      ];
    case 'Snapshot':
    case 'Rewind':
    case 'DiffChild':
    case 'MergeChild':
      return [];
  }
}

export function fileOpAccess(op: FileOp): ToolAccess {
  switch (op.kind) {
    case 'Read':
    case 'List':
    case 'Stat':
    case 'Glob':
    case 'Grep':
    case 'DiffChild':
      return 'ReadOnly';
    case 'Write':
    case 'Edit':
    case 'MakeDirectory':
    case 'Remove':
    case 'Move':
    case 'Snapshot':
    case 'Rewind':
    case 'MergeChild':
      return 'Mutating';
  }
}

/** Whether a call only reads, which decides if it may run beside others (8.4). */
export function invocationAccess(parameters: AgentParameters, invocation: ToolInvocation): ToolAccess {
  switch (invocation.kind) {
    case 'File':
      return fileOpAccess(invocation.op);
    case 'Fetch':
      return invocation.method === 'GET' || invocation.method === 'HEAD' ? 'ReadOnly' : 'Mutating';
    case 'Wait':
    case 'ListAgents':
    case 'Invalid':
      return 'ReadOnly';
    case 'Exec':
    case 'Todo':
    case 'Spawn':
    case 'SpawnWorkflow':
    case 'Send':
    case 'Cancel':
      return 'Mutating';
    case 'Opaque': {
      const descriptor = parameters.tools.find((tool) => tool.name === invocation.tool);
      return descriptor === undefined ? 'Mutating' : descriptor.access;
    }
  }
}

function pathAllowed(rules: readonly PathRule[], use: PathUse): boolean {
  return rules.some(
    (rule) => WorkspacePath.within(use.path, rule.prefix) && (use.access === 'Read' || rule.access === 'ReadWrite'),
  );
}

function onReadOnlyMount(path: WorkspacePath): boolean {
  return READ_ONLY_MOUNTS.some((mount) => path === mount || path.startsWith(`${mount}/`));
}

function checkPath(parameters: AgentParameters, role: RoleDefinition, use: PathUse): Result<true, Denial> {
  if (use.access === 'Write' && onReadOnlyMount(use.path)) return err({ kind: 'ReadOnlyMount', path: use.path });
  if (!pathAllowed(role.paths, use)) {
    return err({ kind: 'PathNotAllowed', path: use.path, access: use.access, role: role.name });
  }
  if (use.access === 'Write' && parameters.task.kind === 'Delegated') {
    const boundaries = parameters.task.brief.boundaries;
    if (boundaries.kind === 'ReadOnly') return err({ kind: 'OutsideWriteScope', path: use.path });
    if (!boundaries.paths.some((scope) => WorkspacePath.within(use.path, scope))) {
      return err({ kind: 'OutsideWriteScope', path: use.path });
    }
  }
  return ok(true);
}

/** Whether this agent may write `path`: its role's rules, the read-only mounts and its own write scope. */
export function mayWrite(parameters: AgentParameters, path: WorkspacePath): Result<true, Denial> {
  return checkPath(parameters, parameters.role, { path, access: 'Write' });
}

/**
 * Decides whether a parsed call may run. A call made from code passes through
 * exactly this function, like a direct call (T3).
 */
export function authorize(parameters: AgentParameters, invocation: ToolInvocation, ref: CallRef): Result<true, Denial> {
  if (invocation.kind === 'Invalid') return ok(true); // it fails as a tool error, with its parse problem
  const role = parameters.role;
  const tool = invocation.tool;
  if (!parameters.tools.some((descriptor) => descriptor.name === tool)) {
    return err({ kind: 'ToolNotInManifest', tool });
  }
  if (!role.tools.includes(tool)) return err({ kind: 'ToolNotAllowed', tool, role: role.name });
  // A program does not start programs, and does not start or steer other agents (section 10, limits).
  if (ref.kind === 'Code') {
    switch (invocation.kind) {
      case 'Exec':
      case 'Spawn':
      case 'SpawnWorkflow':
      case 'Send':
      case 'Wait':
      case 'Cancel':
      case 'ListAgents':
        return err({ kind: 'NotFromCode', tool });
      case 'File':
        if (invocation.op.kind === 'MergeChild' || invocation.op.kind === 'DiffChild') return err({ kind: 'NotFromCode', tool });
        break;
      case 'Fetch':
      case 'Todo':
      case 'Opaque':
        break;
    }
  }

  switch (invocation.kind) {
    case 'File': {
      for (const use of pathsOf(invocation.op)) {
        const checked = checkPath(parameters, role, use);
        if (!checked.ok) return checked;
      }
      return ok(true);
    }
    case 'Exec':
      // A program can write anywhere its layer allows, so a task that may not
      // write, or may write only within a scope, may not run programs.
      if (parameters.task.kind === 'Delegated' && parameters.task.brief.boundaries.kind === 'ReadOnly') {
        const readOnlyRun = parameters.tools.find((descriptor) => descriptor.name === tool);
        if (readOnlyRun === undefined || readOnlyRun.access !== 'ReadOnly') {
          return err({ kind: 'WouldWidenAuthority', detail: `a read-only task may not run "${tool}"` });
        }
      }
      return ok(true);
    case 'Fetch':
    case 'Todo':
    case 'Opaque':
    case 'Send':
    case 'Wait':
    case 'Cancel':
    case 'ListAgents':
    case 'Spawn':
    case 'SpawnWorkflow':
      return ok(true);
  }
}
