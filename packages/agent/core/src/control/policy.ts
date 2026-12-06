// Policy evaluation (O1): static allow rules per role for tools and paths.
// Whatever no rule allows is denied, with a denial naming what was missing.
// Pure: the same parameters and call always give the same answer.

import { WorkspacePath } from '../base/brand.ts';
import type { AgentParameters, PathRule, RoleDefinition } from '../domain/params.ts';
import type { Denial } from './policy-types.ts';
import type { CallRef } from '../agent/protocol.ts';
import { err, ok } from '../base/result.ts';
import type { Result } from '../base/result.ts';
import type { FileOp, ToolAccess, ToolInvocation } from '../domain/tools.ts';
import type { ProgramAccess } from '../domain/workspace.ts';
import { protectedChange, protectedZones } from './protected-zones.ts';
import type { ChangeReach, ProtectedChange } from './protected-zones.ts';
import type { Option } from '../base/result.ts';
import { patchExistingPaths, patchPaths } from '../domain/patch.ts';

/**
 * Paths no role may write to, whatever its rules say (X2, section 10). `/.agent`
 * holds what the host's own tools write: installed packages (S10), where
 * fetched directories came from, offloaded output. A program that could write
 * there could leave a `.pth` file in `site-packages` that every later Python
 * program in the layer runs, and in every layer that forks from it or merges it.
 */
const READ_ONLY_MOUNTS: readonly string[] = ['/self', '/tools', '/.agent'];

export interface PathUse {
  readonly path: WorkspacePath;
  readonly access: 'Read' | 'Write';
  /**
   * For a write, how much of the read-only zones it reaches (18.4, 30.1):
   * `File`, the one path; `Subtree`, whatever a directory moved or removed
   * whole may hold; `Directory`, a new directory, which holds nothing yet and
   * is no file of any zone.
   */
  readonly reach: ChangeReach | 'Directory';
}

/** The paths a file operation touches and how. */
export function pathsOf(op: FileOp): readonly PathUse[] {
  switch (op.kind) {
    case 'Read':
    case 'List':
    case 'Stat':
      return [{ path: op.path, access: 'Read', reach: 'File' }];
    case 'Glob':
    case 'Grep':
      return [{ path: op.base, access: 'Read', reach: 'File' }];
    // A write that may make the file is checked as making it: the workspace knows whether one is
    // there, and checks the zones the request carries again (18.4). An edit changes a file that is there.
    case 'Write':
      return [{ path: op.path, access: 'Write', reach: op.mode === 'Overwrite' ? 'File' : 'NewFile' }];
    case 'Edit':
      return [{ path: op.path, access: 'Write', reach: 'File' }];
    case 'MakeDirectory':
      return [{ path: op.path, access: 'Write', reach: 'Directory' }];
    // Each path is checked as a file here. What a directory holds is not known to policy: the
    // workspace checks every file beneath it against the zones the request carries.
    case 'Remove':
      return [{ path: op.path, access: 'Write', reach: 'File' }];
    // A move never replaces what is at `to`: the workspace refuses one that would.
    case 'Move':
      return [
        { path: op.from, access: 'Write', reach: 'File' },
        { path: op.to, access: 'Write', reach: 'NewFile' },
      ];
    case 'Patch':
      // A file the patch creates, or renames to, must not exist yet: the workspace refuses one that does.
      return op.files.flatMap((file) => {
        const existing = patchExistingPaths(file);
        return patchPaths(file).map((path): PathUse => ({ path, access: 'Write', reach: existing.includes(path) ? 'File' : 'NewFile' }));
      });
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
    case 'Patch':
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
    case 'Judge':
    case 'LoadTools':
    case 'Invalid':
    case 'Blocked':
      return 'ReadOnly';
    case 'Exec':
    case 'Todo':
    case 'Spawn':
    case 'SpawnWorkflow':
    case 'Plan':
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
  if (use.access === 'Write' && use.reach !== 'Directory') {
    const protectedHere = protectedChange(protectedZones(parameters.protection), use.path, use.reach);
    if (protectedHere.kind === 'Some') return err({ kind: 'ProtectedPath', ...protectedHere.value });
  }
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

/** Whether this agent may read the file `path`: its role's rules, as for `read_file`. */
export function mayRead(parameters: AgentParameters, path: WorkspacePath): Result<true, Denial> {
  return checkPath(parameters, parameters.role, { path, access: 'Read', reach: 'File' });
}

/** Whether this agent may write the file `path`: its role's rules, the read-only mounts and zones, and its own write scope. */
export function mayWrite(parameters: AgentParameters, path: WorkspacePath): Result<true, Denial> {
  return checkPath(parameters, parameters.role, { path, access: 'Write', reach: 'File' });
}

/** Whether this agent may replace the directory `path` and whatever may come to lie beneath it, as `git_fetch` does. */
export function mayReplaceTree(parameters: AgentParameters, path: WorkspacePath): Result<true, Denial> {
  return checkPath(parameters, parameters.role, { path, access: 'Write', reach: 'Subtree' });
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
      case 'Plan':
      case 'Send':
      case 'Wait':
      case 'Cancel':
      case 'ListAgents':
      case 'Judge':
      // Ending the task is the agent's own decision, not a program's.
      case 'Blocked':
        return err({ kind: 'NotFromCode', tool });
      case 'File':
        if (invocation.op.kind === 'MergeChild' || invocation.op.kind === 'DiffChild') return err({ kind: 'NotFromCode', tool });
        break;
      case 'Fetch':
      case 'Todo':
      case 'LoadTools':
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
      // What a program may read and write is not decided here: it runs with
      // `programAccess`, enforced on every file operation it makes.
      return ok(true);
    case 'Fetch':
    case 'Todo':
    case 'LoadTools':
    case 'Opaque':
    case 'Send':
    case 'Wait':
    case 'Cancel':
    case 'ListAgents':
    case 'Spawn':
    case 'SpawnWorkflow':
    case 'Plan':
    case 'Judge':
    case 'Blocked':
      return ok(true);
  }
}

/**
 * The paths a program started by this agent may read and write: the agent's
 * own, no more. Readable is what its role's rules allow; writable is what they
 * allow for writing, narrowed to the task's write scope (O1, MA11).
 */
export function programAccess(parameters: AgentParameters): ProgramAccess {
  const rules = parameters.role.paths;
  const readable: WorkspacePath[] = [];
  for (const rule of rules) if (!readable.includes(rule.prefix)) readable.push(rule.prefix);
  const own = rules.filter((rule) => rule.access === 'ReadWrite').map((rule) => rule.prefix);
  const zones = protectedZones(parameters.protection);
  if (parameters.task.kind === 'Root') return { readable, writable: own, protected: zones };
  const boundaries = parameters.task.brief.boundaries;
  if (boundaries.kind === 'ReadOnly') return { readable, writable: [], protected: zones };
  const writable: WorkspacePath[] = [];
  for (const prefix of own) {
    for (const scope of boundaries.paths) {
      const narrower = WorkspacePath.within(scope, prefix) ? scope : WorkspacePath.within(prefix, scope) ? prefix : undefined;
      if (narrower !== undefined && !writable.includes(narrower)) writable.push(narrower);
    }
  }
  return { readable, writable, protected: zones };
}

/** How much of `path` a program with this access sees: all of it, only that it leads somewhere readable, or nothing. */
export function programSees(access: ProgramAccess, path: WorkspacePath): 'Whole' | 'Ancestor' | 'Nothing' {
  if (access.readable.some((prefix) => WorkspacePath.within(path, prefix))) return 'Whole';
  if (access.readable.some((prefix) => WorkspacePath.within(prefix, path))) return 'Ancestor';
  return 'Nothing';
}

export function programMayWrite(access: ProgramAccess, path: WorkspacePath): boolean {
  return !onReadOnlyMount(path) && access.writable.some((prefix) => WorkspacePath.within(path, prefix));
}

/** Whether a program's change to `path` falls in one of its read-only zones (18.4, 30.1), and if so which. */
export function programProtected(access: ProgramAccess, path: WorkspacePath, reach: ChangeReach): Option<ProtectedChange> {
  return protectedChange(access.protected, path, reach);
}
