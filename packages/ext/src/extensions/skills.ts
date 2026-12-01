// Skills (A5, D21, 18.5). A skill is a directory in the workspace:
//
//   <root>/<directory>/skill.json    the manifest, parsed by `skillManifestCodec`
//   <root>/<directory>/<files>       the instruction files the manifest names
//
// Disclosure is progressive. Only each skill's name and description go into a
// request, in the index that opens every epoch; the body is read on demand
// with `skill_load`. A skill's manifest declares what following it needs:
// tools, paths, network destinations. It loads only when all of that is within
// the loading agent's own policy; otherwise loading is a typed denial.
//
// Skills are workspace files, so they are read in the agent's own layer and
// under its own path rules, and one the agent writes during a session is found
// by the next index and loads by the same check (18.5). Nothing about a skill
// is trusted because of where it is: the check is the same for all.

import { WorkspacePath, describeDenial, err, needsWithinPolicy, ok, textPayload } from '@fwa/core';
import type { AgentParameters, Denial, EgressRule, ExtensionNeeds, LayerId, NonEmptyArray, Result } from '@fwa/core';
import { fields, nonEmptyList, string } from '@fwa/codec';
import type { Codec } from '@fwa/codec';
import { agentTool, describe } from '@fwa/tools';
import type { AgentTool } from '@fwa/tools';
import { describeManifestProblem, directoryArgument, extensionNeedsCodec, fileInside, fixedCount, mayRead, oneLine, plainName, readManifest, readText } from './extension-files.ts';
import type { ManifestProblem, WorkspaceFiles } from './extension-files.ts';

export const SKILL_MANIFEST = 'skill.json';

export interface SkillManifest {
  readonly name: string;
  /** What the skill is for. This line, and the name, are all a request carries until the skill is loaded. */
  readonly description: string;
  readonly needs: ExtensionNeeds;
  /** The instruction files, relative to the skill's directory, in the order they are read. */
  readonly instructions: NonEmptyArray<string>;
}

export const skillManifestCodec: Codec<SkillManifest> = fields<SkillManifest>({
  name: plainName('SkillName'),
  description: oneLine,
  needs: extensionNeedsCodec,
  instructions: nonEmptyList(string),
});

/** What a skill tool needs from its host. */
export interface SkillHost {
  readonly workspace: WorkspaceFiles;
  readonly config: {
    readonly egress: { readonly rules: readonly EgressRule[] };
    readonly extensions: { readonly skills: { readonly roots: readonly WorkspacePath[] } };
  };
}

/** A skill as read from its directory: its manifest and where its instruction files are. */
export interface Skill {
  readonly directory: WorkspacePath;
  readonly manifest: SkillManifest;
  readonly files: NonEmptyArray<WorkspacePath>;
}

function manifestPath(directory: WorkspacePath): Result<WorkspacePath, ManifestProblem> {
  const path = WorkspacePath.resolve(directory, SKILL_MANIFEST);
  return path.ok ? path : err({ kind: 'Inconsistent', path: directory, detail: 'the path of its manifest is too long' });
}

export async function readSkill(workspace: WorkspaceFiles, layer: LayerId, directory: WorkspacePath): Promise<Result<Skill, ManifestProblem>> {
  const path = manifestPath(directory);
  if (!path.ok) return path;
  const manifest = await readManifest(workspace, layer, path.value, skillManifestCodec);
  if (!manifest.ok) return manifest;
  const [first, ...rest] = manifest.value.instructions;
  const head = fileInside(directory, path.value, first);
  if (!head.ok) return head;
  const files: [WorkspacePath, ...WorkspacePath[]] = [head.value];
  for (const name of rest) {
    const file = fileInside(directory, path.value, name);
    if (!file.ok) return file;
    files.push(file.value);
  }
  return ok({ directory, manifest: manifest.value, files });
}

/** D21: whether everything the skill needs is within the loading agent's own policy. */
export function skillAllowed(parameters: AgentParameters, rules: readonly EgressRule[], skill: Skill): Result<true, Denial> {
  return needsWithinPolicy(parameters, rules, `skill ${skill.manifest.name}`, skill.manifest.needs);
}

/** A root's own entries, not what lies deeper. */
const ONE = fixedCount(1);

/** One directory under a skills root, as the index shows it. */
export type IndexEntry =
  | { readonly kind: 'Loadable'; readonly skill: Skill }
  | { readonly kind: 'Denied'; readonly directory: WorkspacePath; readonly denial: Denial }
  | { readonly kind: 'Invalid'; readonly directory: WorkspacePath; readonly problem: ManifestProblem };

/**
 * Every skill under the configured roots the role may read, in path order.
 * A directory without a manifest is not a skill and is not listed; one with a
 * manifest that cannot be used, or a root that cannot be listed, is listed
 * with the reason, never dropped.
 */
export async function findSkills(host: SkillHost, parameters: AgentParameters, layer: LayerId): Promise<readonly IndexEntry[]> {
  const entries: IndexEntry[] = [];
  const seen = new Set<WorkspacePath>();
  for (const root of host.config.extensions.skills.roots) {
    if (!mayRead(parameters, root).ok) continue;
    const listed = await host.workspace.fs({ kind: 'List', layer, path: root, depth: ONE });
    if (listed.kind === 'FsFailed') {
      // A root that does not exist yet holds no skills; one that cannot be listed is shown with the reason, not passed over.
      if (listed.error.kind !== 'NotFound') entries.push({ kind: 'Invalid', directory: root, problem: { kind: 'Unreadable', path: root, error: listed.error } });
      continue;
    }
    if (listed.kind !== 'Listed') throw new Error(`the workspace answered a listing with ${listed.kind}`);
    for (const entry of listed.entries) {
      if (entry.kind !== 'Directory' || WorkspacePath.parent(entry.path) !== root || seen.has(entry.path)) continue;
      seen.add(entry.path);
      const skill = await readSkill(host.workspace, layer, entry.path);
      if (!skill.ok) {
        if (skill.error.kind !== 'Missing') entries.push({ kind: 'Invalid', directory: entry.path, problem: skill.error });
        continue;
      }
      const allowed = skillAllowed(parameters, host.config.egress.rules, skill.value);
      entries.push(allowed.ok ? { kind: 'Loadable', skill: skill.value } : { kind: 'Denied', directory: entry.path, denial: allowed.error });
    }
  }
  return entries.sort((a, b) => (directoryOf(a) < directoryOf(b) ? -1 : directoryOf(a) > directoryOf(b) ? 1 : 0));
}

function directoryOf(entry: IndexEntry): WorkspacePath {
  return entry.kind === 'Loadable' ? entry.skill.directory : entry.directory;
}

/**
 * The index as the model reads it (C5): the same files always give the same
 * text, so the prefix of a request stays stable across turns.
 */
export function renderIndex(roots: readonly WorkspacePath[], entries: readonly IndexEntry[]): string {
  const where = roots.length === 0 ? 'no directory is configured for them' : `they are the directories under ${roots.join(', ')}`;
  if (entries.length === 0) return `No skills are installed (${where}).`;
  const lines = [`Skills are instructions for particular kinds of task, kept as files (${where}). Before a task one of them covers, read it with skill_load.`];
  for (const entry of entries) {
    if (entry.kind === 'Loadable') lines.push(`- ${entry.skill.directory} (${entry.skill.manifest.name}): ${entry.skill.manifest.description}`);
  }
  const unusable = entries.filter((entry) => entry.kind !== 'Loadable');
  if (unusable.length > 0) lines.push('These cannot be loaded:');
  for (const entry of unusable) {
    if (entry.kind === 'Denied') lines.push(`- ${entry.directory}: ${describeDenial(entry.denial)}`);
    if (entry.kind === 'Invalid') lines.push(`- ${entry.directory}: ${describeManifestProblem(entry.problem)}`);
  }
  return lines.join('\n');
}

type NoInput = { readonly [key in never]: never };

/**
 * `skill_index`. The core calls it at the start of every epoch for an agent
 * whose role holds it, and its answer is the skills item of the request
 * prefix; the model may call it again after writing a skill.
 */
export const skillIndex: AgentTool<SkillHost> = agentTool<NoInput, SkillHost>(
  describe('skill_index', 'ReadOnly', 'List the skills installed in the workspace: where each is, its name and what it is for. Your context already opens with this list; call it again after adding or changing a skill.'),
  fields<NoInput>({}),
  async (_input, host, call) => {
    const entries = await findSkills(host, call.parameters, call.layer);
    return { kind: 'Succeeded', content: textPayload(renderIndex(host.config.extensions.skills.roots, entries)) };
  },
);

interface LoadInput {
  readonly path: string;
}

const LOAD_DESCRIPTION =
  'Read a skill\'s instructions. "path" is the skill\'s directory, as the skills list shows it. A skill loads only if everything its manifest says it needs is within your own policy. ' +
  'To add a skill, write a directory holding skill.json, {"name":"…","description":"one line","needs":{"tools":[],"paths":[],"egress":[]},"instructions":["SKILL.md"]}, and the files it names.';

/** `skill_load`: the needs check, then the instruction files. */
export const skillLoad: AgentTool<SkillHost> = agentTool<LoadInput, SkillHost>(
  describe('skill_load', 'ReadOnly', LOAD_DESCRIPTION),
  fields<LoadInput>({ path: string }, { path: 'The skill\'s directory.' }),
  async (input, host, call) => {
    const directory = directoryArgument(call.parameters, input.path);
    if (!directory.ok) return { kind: 'Failed', message: directory.error };
    const readable = mayRead(call.parameters, directory.value);
    if (!readable.ok) return { kind: 'Denied', denial: readable.error };
    const skill = await readSkill(host.workspace, call.layer, directory.value);
    if (!skill.ok) return { kind: 'Failed', message: `no skill can be loaded from ${directory.value}: ${describeManifestProblem(skill.error)}` };
    const allowed = skillAllowed(call.parameters, host.config.egress.rules, skill.value);
    if (!allowed.ok) return { kind: 'Denied', denial: allowed.error };
    const parts = [`Skill "${skill.value.manifest.name}" (${directory.value}): ${skill.value.manifest.description}`];
    for (const file of skill.value.files) {
      const text = await readText(host.workspace, call.layer, file);
      if (!text.ok) return { kind: 'Failed', message: `skill "${skill.value.manifest.name}" cannot be loaded: ${describeManifestProblem(text.error)}` };
      parts.push(`--- ${file} ---\n${text.value}`);
    }
    return { kind: 'Succeeded', content: textPayload(parts.join('\n\n')) };
  },
);

export const skillTools: readonly AgentTool<SkillHost>[] = [skillIndex, skillLoad];
