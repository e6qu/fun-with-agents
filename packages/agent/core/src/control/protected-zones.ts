// Read-only zones (18.4, 30.1): the parts of the workspace that no tool and no
// program of an agent may change, whatever its role's path rules allow. Two
// kinds exist. A project's own `project.protectedPaths` entries with effect
// `ReadOnly` make a zone of the working tree; in `propose` mode, every path of
// the proposal checkout that is not on the agent-writable list makes another.
// Policy refuses a tool's change there; the realm refuses a program's. The
// patterns that protect match in any letter case (`protectsSegments`); those
// of the agent-writable list match exactly.
//
// Pure: the same parameters and path always give the same answer.

import { WorkspacePath } from '../base/brand.ts';
import type { RoleName } from '../base/brand.ts';
import { none, some } from '../base/result.ts';
import type { NonEmptyArray, Option } from '../base/result.ts';
import { agentAccess, agentMayWriteBeneath, patternMatchesBeneath, patternMatchesSegments, protectsBeneath, protectsSegments } from './protection.ts';

/** Which agents an entry of `project.protectedPaths` applies to: every one, or those whose role, or a role above them, is named. */
export type ProtectedRoles = { readonly kind: 'All' } | { readonly kind: 'Only'; readonly names: NonEmptyArray<RoleName> };

/**
 * One entry of `project.protectedPaths` (30.1). `ReadOnly`: the agent reads the
 * file and changes it with nothing. `Hidden`: `fwa import` leaves it out and
 * `fwa export` never touches it, so the agent never sees it at all.
 */
export interface ProjectProtectedPath {
  /** Relative to the project root, the session's working directory. */
  readonly pattern: string;
  readonly effect: 'ReadOnly' | 'Hidden';
  readonly roles: ProtectedRoles;
}

/** The patterns of the Hidden entries of `project.protectedPaths` (30.1): what an import leaves out, an export never touches and `diff` never shows. */
export function hiddenPatterns(paths: readonly ProjectProtectedPath[]): readonly string[] {
  return paths.filter((entry) => entry.effect === 'Hidden').map((entry) => entry.pattern);
}

/** The proposal checkout in `propose` mode: beneath `root`, one directory per proposal, each a checkout of the agent's repository. */
export interface SelfCheckoutProtection {
  readonly root: WorkspacePath;
  /** The agent-writable list (18.4): its entries that let the agent change a file. */
  readonly writable: readonly string[];
  /** Its entries that let the agent add a file where none is, and change none that is there. */
  readonly createOnly: readonly string[];
  /** The protected-path list: an entry here beats one in `writable` or `createOnly`. */
  readonly denied: readonly string[];
}

/** What an agent may not change, as the session's configuration says it. */
export interface ProtectionParameters {
  /** The root the patterns of `projectPaths` are relative to. */
  readonly projectRoot: WorkspacePath;
  readonly projectPaths: readonly ProjectProtectedPath[];
  /**
   * This agent's role, then the role of each agent above it. An entry for a
   * role applies when any of them is named, so a child never writes what an
   * ancestor could not.
   */
  readonly lineage: readonly RoleName[];
  readonly selfCheckout: Option<SelfCheckoutProtection>;
}

/** A part of the workspace an agent's tools and programs may not change. */
export type ProtectedZone =
  | { readonly kind: 'Project'; readonly root: WorkspacePath; readonly readOnly: readonly string[] }
  | {
      readonly kind: 'SelfCheckout';
      readonly root: WorkspacePath;
      readonly writable: readonly string[];
      readonly createOnly: readonly string[];
      readonly denied: readonly string[];
    };

/**
 * Why a path is protected: an entry names it, nothing on the agent-writable
 * list does, or an entry of that list lets the agent add a file there but not
 * change one that is there (`CreateOnly`).
 */
export type ProtectedRule = { readonly kind: 'Listed'; readonly pattern: string } | { readonly kind: 'Unlisted' } | { readonly kind: 'CreateOnly'; readonly pattern: string };

export interface ProtectedChange {
  readonly path: WorkspacePath;
  readonly zone: ProtectedZone['kind'];
  readonly rule: ProtectedRule;
}

/**
 * How much a change reaches. `File`: the one path, which may hold a file
 * already. `NewFile`: the one path, where no file is: a file made there, or
 * moved there. `Subtree`: the path and whatever may lie beneath it, for a
 * directory moved or removed whole when what is in it is not known; any
 * protected path that could be there refuses it.
 */
export type ChangeReach = 'File' | 'NewFile' | 'Subtree';

/** Whether an entry applies to an agent of this lineage. */
export function protectionApplies(roles: ProtectedRoles, lineage: readonly RoleName[]): boolean {
  return roles.kind === 'All' || lineage.some((role) => roles.names.includes(role));
}

/** The zones an agent with these parameters may not change. */
export function protectedZones(protection: ProtectionParameters): readonly ProtectedZone[] {
  const zones: ProtectedZone[] = [];
  const readOnly = protection.projectPaths.filter((entry) => entry.effect === 'ReadOnly' && protectionApplies(entry.roles, protection.lineage)).map((entry) => entry.pattern);
  if (readOnly.length > 0) zones.push({ kind: 'Project', root: protection.projectRoot, readOnly });
  if (protection.selfCheckout.kind === 'Some') {
    const checkout = protection.selfCheckout.value;
    zones.push({ kind: 'SelfCheckout', root: checkout.root, writable: checkout.writable, createOnly: checkout.createOnly, denied: checkout.denied });
  }
  return zones;
}

/** The segments of `path` beneath `root`, or nothing when it is not inside. */
function segmentsBeneath(root: WorkspacePath, path: WorkspacePath): Option<readonly string[]> {
  if (!WorkspacePath.within(path, root)) return none;
  const rest = root === WorkspacePath.root ? path : path.slice(root.length);
  return some(rest.split('/').filter((segment) => segment !== ''));
}

function listed(pattern: string): ProtectedRule {
  return { kind: 'Listed', pattern };
}

function projectRule(readOnly: readonly string[], segments: readonly string[], reach: ChangeReach): Option<ProtectedRule> {
  if (segments.length > 0) {
    const exact = readOnly.find((pattern) => protectsSegments(pattern, segments));
    if (exact !== undefined) return some(listed(exact));
  }
  if (reach !== 'Subtree') return none;
  const beneath = readOnly.find((pattern) => protectsBeneath(pattern, segments));
  return beneath === undefined ? none : some(listed(beneath));
}

function checkoutRule(zone: Extract<ProtectedZone, { kind: 'SelfCheckout' }>, segments: readonly string[], reach: ChangeReach): Option<ProtectedRule> {
  const { writable, createOnly, denied } = zone;
  // The first segment is the proposal's own directory. It and the root above it hold checkouts; they are not files of one.
  const repository = segments.slice(1);
  if (repository.length > 0) {
    const access = agentAccess(writable, createOnly, denied, repository);
    if (access === 'None') {
      const by = denied.find((pattern) => protectsSegments(pattern, repository));
      return some(by === undefined ? { kind: 'Unlisted' } : listed(by));
    }
    // A file may be added where none is; one that is there is not changed, renamed, removed or chmodded.
    const adding = createOnly.find((pattern) => patternMatchesSegments(pattern, repository));
    if (access === 'CreateOnly' && reach !== 'NewFile' && adding !== undefined) return some({ kind: 'CreateOnly', pattern: adding });
  }
  if (reach !== 'Subtree' || agentMayWriteBeneath(writable, denied, repository)) return none;
  const by = denied.find((pattern) => protectsBeneath(pattern, repository));
  if (by !== undefined) return some(listed(by));
  const adding = createOnly.find((pattern) => patternMatchesBeneath(pattern, repository));
  return some(adding === undefined ? { kind: 'Unlisted' } : { kind: 'CreateOnly', pattern: adding });
}

/** Whether a change to `path` falls in a zone, and if so which and why. */
export function protectedChange(zones: readonly ProtectedZone[], path: WorkspacePath, reach: ChangeReach): Option<ProtectedChange> {
  for (const zone of zones) {
    const inside = segmentsBeneath(zone.root, path);
    // A directory above the zone, moved or removed whole, takes the zone with it.
    const segments = inside.kind === 'Some' ? inside.value : reach === 'Subtree' && WorkspacePath.within(zone.root, path) ? [] : undefined;
    if (segments === undefined) continue;
    const rule = zone.kind === 'Project' ? projectRule(zone.readOnly, segments, reach) : checkoutRule(zone, segments, reach);
    if (rule.kind === 'Some') return some({ path, zone: zone.kind, rule: rule.value });
  }
  return none;
}

/** Why the change was refused, and what to do instead, for the agent to read. */
export function describeProtectedChange(change: ProtectedChange): string {
  switch (change.zone) {
    case 'Project':
      return `${change.path} is read-only: project.protectedPaths protects it${change.rule.kind === 'Listed' ? ` ("${change.rule.pattern}")` : ''}, so no tool or program may write, rename, remove or chmod it. Put the change you want in your final answer as a suggested diff instead`;
    case 'SelfCheckout': {
      if (change.rule.kind === 'CreateOnly') {
        return `${change.path} is a file that is there already: the agent-writable entry "${change.rule.pattern}" lets the agent add new files there, never change, rename, remove or chmod one that is there (18.4). Write what you want as a new file, or record the change with record_improvement and its suggestedDiff`;
      }
      const why = change.rule.kind === 'Listed' ? `the protected-path entry "${change.rule.pattern}" covers it` : 'no entry of the agent-writable list covers it';
      return `${change.path} is protected: ${why}, so changing it needs the owner's review (18.4). Record the change you want with record_improvement and its suggestedDiff instead; that makes no branch and no pull request`;
    }
  }
}
