// Skills (A5, D21, 18.5, 30.2). A skill is a directory in the workspace, in
// one of two forms, or both:
//
//   <root>/<directory>/skill.json    the manifest, parsed by `skillManifestCodec`
//   <root>/<directory>/<files>       the instruction files the manifest names
//
//   <root>/<directory>/SKILL.md      an Agent Skill: front matter (name,
//                                    description, optional allowed-tools),
//                                    then the instructions
//
// A SKILL.md alone declares no needs, so it is instructions only. Beside a
// skill.json it is read for its front matter as well, whose name must be the
// manifest's: the manifest says what the skill needs, the front matter what it
// lets the agent use. `allowed-tools` narrows the agent's tools for the rest of
// the turn the skill is loaded in; it never adds a tool the role does not hold.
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

import { ToolName, WorkspacePath, describeDenial, err, needsWithinPolicy, ok, textPayload } from '@fwa/core';
import type { AgentParameters, Denial, EgressRule, ExtensionNeeds, LayerId, NonEmptyArray, Result, SkillTools } from '@fwa/core';
import { fields, frontMatterValue, nonEmptyList, parseFrontMatter, string } from '@fwa/codec';
import type { Codec, FrontMatter, ParseError } from '@fwa/codec';
import { agentTool, describe } from '@fwa/tools';
import type { AgentTool } from '@fwa/tools';
import { describeManifestProblem, directoryArgument, extensionNeedsCodec, fileInside, fixedCount, mayRead, oneLine, plainName, readManifest, readText } from './extension-files.ts';
import type { ManifestProblem, WorkspaceFiles } from './extension-files.ts';

export const SKILL_MANIFEST = 'skill.json';

/** The file of an Agent Skill (30.2). */
export const SKILL_MD = 'SKILL.md';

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

/** A skill as read from its directory: its manifest, where its instruction files are, and the tools it lets its agent use. */
export interface Skill {
  readonly directory: WorkspacePath;
  readonly manifest: SkillManifest;
  readonly files: NonEmptyArray<WorkspacePath>;
  /** From `allowed-tools` in the front matter of its SKILL.md; `AllOfRole` when there is none. */
  readonly tools: SkillTools;
}

function fileOf(directory: WorkspacePath, name: string): Result<WorkspacePath, ManifestProblem> {
  const path = WorkspacePath.resolve(directory, name);
  return path.ok ? path : err({ kind: 'Inconsistent', path: directory, detail: `the path of its ${name} is too long` });
}

/** What the front matter of a SKILL.md says (30.2), in the Agent Skills format. */
export interface AgentSkillMatter {
  readonly name: string;
  readonly description: string;
  readonly tools: SkillTools;
}

/**
 * The keys the Agent Skills format defines. Any other is refused, not passed
 * over: a key this harness does not act on may mean something to whoever
 * wrote it, and the index says why the skill cannot be loaded.
 */
const AGENT_SKILL_KEYS: readonly string[] = ['name', 'description', 'license', 'compatibility', 'metadata', 'allowed-tools'];

const malformed = (path: WorkspacePath, error: ParseError): ManifestProblem => ({ kind: 'Malformed', path, error });

function textOf(matter: FrontMatter, key: string, path: WorkspacePath): Result<string, ManifestProblem> {
  const value = frontMatterValue(matter, key);
  if (value === undefined) return err(malformed(path, { path: key, expected: `the key "${key}"`, found: 'nothing' }));
  if (value.kind !== 'Text') return err(malformed(path, { path: key, expected: 'text', found: value.kind === 'List' ? 'a list' : 'a map' }));
  return ok(value.text);
}

/** `allowed-tools`: a list, or text whose names are separated by spaces or commas. Each must be a tool name of this harness. */
function allowedTools(matter: FrontMatter, path: WorkspacePath): Result<SkillTools, ManifestProblem> {
  const value = frontMatterValue(matter, 'allowed-tools');
  if (value === undefined) return ok({ kind: 'AllOfRole' });
  if (value.kind === 'Map') return err(malformed(path, { path: 'allowed-tools', expected: 'a list of tool names', found: 'a map' }));
  const names = value.kind === 'List' ? value.items : value.text.split(/[\s,]+/).filter((name) => name !== '');
  const tools: ToolName[] = [];
  for (const name of names) {
    const parsed = ToolName.parse(name);
    if (!parsed.ok) return err(malformed(path, { path: 'allowed-tools', expected: "names of this harness's tools, such as read_file", found: name }));
    if (!tools.includes(parsed.value)) tools.push(parsed.value);
  }
  return ok({ kind: 'Only', tools });
}

/** The front matter of a SKILL.md, checked the way a skill.json is: a plain name, one line of description. */
export function agentSkillMatter(path: WorkspacePath, matter: FrontMatter): Result<AgentSkillMatter, ManifestProblem> {
  for (const [key] of matter.entries) {
    if (!AGENT_SKILL_KEYS.includes(key)) return err(malformed(path, { path: key, expected: `only the keys ${AGENT_SKILL_KEYS.join(', ')}`, found: key }));
  }
  const name = textOf(matter, 'name', path);
  if (!name.ok) return name;
  const parsedName = plainName('SkillName').read(name.value, 'name');
  if (!parsedName.ok) return err(malformed(path, parsedName.error));
  const description = textOf(matter, 'description', path);
  if (!description.ok) return description;
  const parsedDescription = oneLine.read(description.value, 'description');
  if (!parsedDescription.ok) return err(malformed(path, parsedDescription.error));
  const tools = allowedTools(matter, path);
  if (!tools.ok) return tools;
  return ok({ name: parsedName.value, description: parsedDescription.value, tools: tools.value });
}

interface SkillMd {
  readonly matter: FrontMatter | undefined;
  readonly body: string;
}

/** A SKILL.md split into its front matter, if any, and its body. */
async function readSkillMd(workspace: WorkspaceFiles, layer: LayerId, path: WorkspacePath): Promise<Result<SkillMd, ManifestProblem>> {
  const text = await readText(workspace, layer, path);
  if (!text.ok) return text;
  const split = parseFrontMatter(text.value);
  if (!split.ok) return err(malformed(path, split.error));
  return ok({ matter: split.value.kind === 'FrontMatter' ? split.value.matter : undefined, body: split.value.body });
}

const NO_NEEDS: ExtensionNeeds = { tools: [], paths: [], egress: [] };

/** A directory holding a SKILL.md and no skill.json: an Agent Skill, which declares no needs. */
async function readAgentSkill(workspace: WorkspaceFiles, layer: LayerId, directory: WorkspacePath, md: WorkspacePath): Promise<Result<Skill, ManifestProblem>> {
  const read = await readSkillMd(workspace, layer, md);
  if (!read.ok) return read;
  if (read.value.matter === undefined) return err(malformed(md, { path: 'front matter', expected: 'a SKILL.md that opens with front matter giving its name and description', found: 'none' }));
  const matter = agentSkillMatter(md, read.value.matter);
  if (!matter.ok) return matter;
  // The Agent Skills format names a skill after its directory.
  const base = WorkspacePath.base(directory);
  if (matter.value.name !== base) return err({ kind: 'Inconsistent', path: md, detail: `its name "${matter.value.name}" is not the name of its directory, "${base}"` });
  return ok({ directory, manifest: { name: matter.value.name, description: matter.value.description, needs: NO_NEEDS, instructions: [SKILL_MD] }, files: [md], tools: matter.value.tools });
}

export async function readSkill(workspace: WorkspaceFiles, layer: LayerId, directory: WorkspacePath): Promise<Result<Skill, ManifestProblem>> {
  const path = fileOf(directory, SKILL_MANIFEST);
  if (!path.ok) return path;
  const md = fileOf(directory, SKILL_MD);
  if (!md.ok) return md;
  const manifest = await readManifest(workspace, layer, path.value, skillManifestCodec);
  if (!manifest.ok) {
    if (manifest.error.kind !== 'Missing') return manifest;
    const agentSkill = await readAgentSkill(workspace, layer, directory, md.value);
    // Neither file: not a skill, which the caller tells by `Missing` on the manifest.
    return !agentSkill.ok && agentSkill.error.kind === 'Missing' ? manifest : agentSkill;
  }
  const [first, ...rest] = manifest.value.instructions;
  const head = fileInside(directory, path.value, first);
  if (!head.ok) return head;
  const files: [WorkspacePath, ...WorkspacePath[]] = [head.value];
  for (const name of rest) {
    const file = fileInside(directory, path.value, name);
    if (!file.ok) return file;
    files.push(file.value);
  }
  // A SKILL.md beside the manifest may carry front matter; if it does, it is the same skill's.
  const read = await readSkillMd(workspace, layer, md.value);
  if (!read.ok && read.error.kind !== 'Missing') return read;
  if (!read.ok || read.value.matter === undefined) return ok({ directory, manifest: manifest.value, files, tools: { kind: 'AllOfRole' } });
  const matter = agentSkillMatter(md.value, read.value.matter);
  if (!matter.ok) return matter;
  if (matter.value.name !== manifest.value.name) return err({ kind: 'Inconsistent', path: md.value, detail: `its name "${matter.value.name}" is not the name in ${SKILL_MANIFEST}, "${manifest.value.name}"` });
  return ok({ directory, manifest: manifest.value, files, tools: matter.value.tools });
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
 * A directory with neither a manifest nor a SKILL.md is not a skill and is not
 * listed; one that cannot be used, or a root that cannot be listed, is listed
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
  'A skill whose SKILL.md lists allowed-tools limits you to those tools until the turn ends. ' +
  'To add a skill, write a directory holding skill.json, {"name":"…","description":"one line","needs":{"tools":[],"paths":[],"egress":[]},"instructions":["SKILL.md"]}, and the files it names; ' +
  'or a directory holding only SKILL.md, which opens with front matter: a line "---", "name: <the directory\'s name>", "description: <one line>", and "---".';

/** What the model is told of the tools a loaded skill leaves it (30.2). */
function describeTools(tools: SkillTools, parameters: AgentParameters): string {
  if (tools.kind === 'AllOfRole') return '';
  const held = tools.tools.filter((name) => parameters.role.tools.includes(name));
  const unheld = tools.tools.filter((name) => !parameters.role.tools.includes(name));
  const lines = [held.length === 0 ? 'Until this turn ends you may use no tools but skill_index and skill_load.' : `Until this turn ends you may use only these tools, and skill_index and skill_load: ${held.join(', ')}.`];
  if (unheld.length > 0) lines.push(`Its allowed-tools also names ${unheld.join(', ')}, which your role does not hold: they stay unavailable.`);
  return lines.join(' ');
}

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
    const name = skill.value.manifest.name;
    const parts = [`Skill "${name}" (${directory.value}): ${skill.value.manifest.description}`];
    const scope = describeTools(skill.value.tools, call.parameters);
    if (scope !== '') parts.push(scope);
    for (const file of skill.value.files) {
      // A SKILL.md's front matter is what the lines above say; its body is the instructions.
      const text = WorkspacePath.base(file) === SKILL_MD ? await readSkillMd(host.workspace, call.layer, file) : await readText(host.workspace, call.layer, file);
      if (!text.ok) return { kind: 'Failed', message: `skill "${name}" cannot be loaded: ${describeManifestProblem(text.error)}` };
      parts.push(`--- ${file} ---\n${typeof text.value === 'string' ? text.value : text.value.body}`);
    }
    return { kind: 'SkillLoaded', content: textPayload(parts.join('\n\n')), skill: name, tools: skill.value.tools };
  },
);

export const skillTools: readonly AgentTool<SkillHost>[] = [skillIndex, skillLoad];
