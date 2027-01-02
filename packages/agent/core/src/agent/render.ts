// Text the core writes for the model. Pure formatting of typed values.

import type { Brief } from '../delegation/brief.ts';
import type { Payload } from '../base/payload.ts';
import { hashText } from '../base/payload.ts';
import { none, some } from '../base/result.ts';
import type { Option } from '../base/result.ts';
import type { HookEvent } from '../control/hooks.ts';
import type { Sha256, ToolName } from '../base/brand.ts';
import type { ToolDescriptor, ToolInvocation, ToolSourceStyle, FileOp } from '../domain/tools.ts';
import type { FsError, Program } from '../domain/workspace.ts';
import { describeProtectedChange } from '../control/protected-zones.ts';
import { patchPaths } from '../domain/patch.ts';
import type { FilePatch } from '../domain/patch.ts';
import type { TypeShape } from '../base/shape.ts';
import { toHex } from '../base/bytes.ts';
import { sha256Bytes } from '../base/sha256.ts';

export function describeFsError(error: FsError): string {
  switch (error.kind) {
    case 'NotFound':
      return `no such file or directory: ${error.path}`;
    case 'NotAFile':
      return `not a file: ${error.path}`;
    case 'NotADirectory':
      return `not a directory: ${error.path}`;
    case 'AlreadyExists':
      return `already exists: ${error.path}`;
    case 'DirectoryNotEmpty':
      return `directory not empty: ${error.path}`;
    case 'LayerNotFound':
      return `no such layer: ${error.layer}`;
    case 'LayerSealed':
      return `layer is sealed: ${error.layer}`;
    case 'LayerNotSealed':
      return `layer is not sealed: ${error.layer}`;
    case 'LayerHasChildren':
      return `layer has dependent layers: ${error.layer}`;
    case 'NotAnAncestor':
      return `layer ${error.layer} is not an ancestor of ${error.of}`;
    case 'TooLarge':
      return `file too large: ${error.path} is ${error.size} bytes, the limit is ${error.limit}`;
    case 'NotText':
      return `not a UTF-8 text file: ${error.path}`;
    case 'EditNoMatch':
      return `the text to replace was not found in ${error.path}`;
    case 'EditAmbiguous':
      return `the text to replace occurs ${error.matches} times in ${error.path}; it must occur exactly once`;
    case 'InvalidPattern':
      return `invalid pattern "${error.pattern}": ${error.detail}`;
    case 'RewindRefused':
      return error.detail;
    case 'InvalidRange':
      return `invalid range: ${error.detail}`;
    case 'MergeConflict':
      return `merge conflict in: ${error.paths.join(', ')}`;
    case 'ReadOnlyMount':
      return `read-only mount: ${error.path}`;
    case 'ProtectedPath':
      return describeProtectedChange(error);
    case 'NotReadBeforeWrite':
      return `refused: ${error.path} exists and you have not read it in this layer. Read it with read_file first, then make the change.`;
    case 'ChangedSinceRead':
      return `refused: ${error.path} has changed since you read it (read as ${error.read.slice(0, 12)}, now ${error.current.slice(0, 12)}). Read it again with read_file, then make the change.`;
    case 'PatchFailed':
      return `the patch was not applied, no file was changed: hunk ${error.hunk} of ${error.path} does not apply (${error.detail})`;
  }
}

function describeShape(shape: TypeShape, depth: number): string {
  if (depth > 6) return 'unknown';
  switch (shape.kind) {
    case 'String':
      return 'string';
    case 'Number':
      return 'number';
    case 'Integer':
      return 'integer';
    case 'Boolean':
      return 'boolean';
    case 'Literal':
      return `"${shape.value}"`;
    case 'List':
      return `${describeShape(shape.item, depth + 1)}[]`;
    case 'Fields':
      return `{ ${shape.fields.map((f) => `${f.name}${f.presence === 'Optional' ? '?' : ''}: ${describeShape(f.shape, depth + 1)}`).join('; ')} }`;
    case 'Union':
      return shape.options.map((o) => describeShape(o, depth + 1)).join(' | ');
    case 'Unknown':
      return 'unknown';
  }
}

export function describeTypeShape(shape: TypeShape): string {
  return describeShape(shape, 0);
}

/**
 * A command and its arguments as one line a POSIX shell would read back as
 * the same words: an argument that is not plainly a word is quoted.
 */
export function describeCommandLine(command: string, args: readonly string[]): string {
  const quoted = (word: string): string => (/^[A-Za-z0-9_\/.,:=+@%-]+$/.test(word) ? word : `'${word.replaceAll("'", "'\\''")}'`);
  return [command, ...args].map(quoted).join(' ');
}

export function describeProgram(program: Program): string {
  switch (program.kind) {
    case 'JavaScript':
      return `JavaScript:\n${program.code}`;
    case 'Python':
      return `Python:\n${program.code}`;
    case 'Shell':
      return `shell: ${program.command}`;
    case 'Index':
      return `${program.language} indexer over:\n${program.files.join('\n')}`;
    case 'Plugin':
      return `plugin ${program.module}, tool ${program.tool}:\n${program.input}`;
    case 'Tests':
      return `tests of the checkout at ${program.root}:\n${program.files.join('\n')}`;
    case 'Typecheck':
      return program.target.kind === 'Files' ? `TypeScript type check of:\n${program.target.files.join('\n')}` : `TypeScript type check of the project ${program.target.tsconfig}`;
    case 'Wasi':
      return `${describeCommandLine(program.tool, program.args)}${program.stdin === '' ? '' : `\nwith standard input:\n${program.stdin}`}`;
  }
}

/** What tool search answers: the tools it loaded, each with its description (T4). */
export function renderLoadedTools(manifest: readonly ToolDescriptor[], sources: readonly ToolSourceStyle[], loaded: readonly ToolName[]): string {
  if (loaded.length === 0) return 'no deferred tool matches';
  const lines = ['Found. A tool marked "direct" can be called from your next turn; one marked "from code" is called inside run_code as tools.<name>(input).'];
  for (const name of loaded) {
    const descriptor = manifest.find((tool) => tool.name === name);
    if (descriptor === undefined) continue;
    // T2: how a tool is called is its source's declared style.
    const direct = sources.some((entry) => entry.source === descriptor.source && entry.style === 'Direct');
    lines.push(`- ${descriptor.name} (${descriptor.source}, ${direct ? 'direct' : 'from code'}): ${descriptor.description}`);
  }
  return lines.join('\n');
}

/** The brief as the delegated agent first reads it (20.7). */
export function renderBrief(brief: Brief): string {
  const lines: string[] = [];
  lines.push('# Task', '', brief.objective, '', '## Context');
  for (const entry of brief.context) {
    switch (entry.kind) {
      case 'Note':
        lines.push(`- ${entry.text}`);
        break;
      case 'File':
        lines.push(`- file: ${entry.path}`);
        break;
      case 'PriorResult':
        lines.push(`- prior result: ${entry.text}`);
        break;
    }
  }
  lines.push('', '## Boundaries');
  if (brief.boundaries.kind === 'ReadOnly') lines.push('Read-only: you may not change any file.');
  else lines.push(`You may change files only under: ${brief.boundaries.paths.join(', ')}`);
  lines.push('', '## Output', `Your final message must be JSON of this shape: ${describeTypeShape(brief.output)}`);
  lines.push('', '## Acceptance checks');
  for (const check of brief.acceptance) {
    if (check.kind === 'Executable') lines.push(`- ${check.name} (executable): ${describeProgram(check.program)}`);
    else lines.push(`- ${check.name} (judged): ${check.criterion}`);
  }
  lines.push('', `You have at most ${brief.stepCap} model turns.`);
  if (brief.role.extraInstructions !== '') lines.push('', brief.role.extraInstructions);
  return lines.join('\n');
}

function fileOpText(op: FileOp): string {
  switch (op.kind) {
    case 'Read': {
      const range =
        op.range.kind === 'Whole'
          ? 'whole'
          : op.range.kind === 'Lines'
            ? `lines:${op.range.from}+${op.range.count}`
            : `bytes:${op.range.offset}+${op.range.length}`;
      return `Read|${op.path}|${range}`;
    }
    case 'Write':
      return `Write|${op.path}|${op.mode}|${op.content.mediaType}|${toHex(sha256Bytes(op.content.bytes))}`;
    case 'Edit':
      return `Edit|${op.path}|${op.occurrence}|${hashText(op.find)}|${hashText(op.replace)}`;
    case 'Patch':
      return `Patch|${op.files.map((file) => patchPaths(file).join('>')).join(',')}|${hashText(op.files.map(patchDigest).join('\n'))}`;
    case 'List':
      return `List|${op.path}|${op.depth}`;
    case 'Glob':
      return `Glob|${op.base}|${op.pattern}`;
    case 'Grep':
      return `Grep|${op.base}|${op.caseSensitive ? 'cs' : 'ci'}|${op.glob.kind === 'AllFiles' ? '*' : op.glob.pattern}|${hashText(op.pattern)}`;
    case 'Stat':
      return `Stat|${op.path}`;
    case 'MakeDirectory':
      return `MakeDirectory|${op.path}`;
    case 'Remove':
      return `Remove|${op.path}|${op.recursive ? 'r' : '-'}`;
    case 'Move':
      return `Move|${op.from}|${op.to}`;
    case 'Snapshot':
      return `Snapshot|${hashText(op.label)}`;
    case 'Rewind':
      return `Rewind|${op.to}`;
    case 'DiffChild':
      return `DiffChild|${op.child}`;
    case 'MergeChild':
      return `MergeChild|${op.child}`;
  }
}

/** A file patch as text for hashing: every hunk line with its marker, so equal patches hash equally. */
function patchDigest(patch: FilePatch): string {
  const lines = patch.hunks.flatMap((hunk) => [
    `@@${hunk.oldStart},${hunk.oldCount},${hunk.newStart},${hunk.newCount}`,
    ...hunk.lines.map((line) => `${line.kind === 'Context' ? ' ' : line.kind === 'Remove' ? '-' : '+'}${line.newline ? '' : '\\'}${line.text}`),
  ]);
  return `${patch.kind}|${patchPaths(patch).join('>')}|${lines.join('\n')}`;
}

function payloadDigest(payload: Payload): string {
  return `${payload.mediaType}:${toHex(sha256Bytes(payload.bytes))}`;
}

/**
 * What a hook at a point before an action is asked about, as a hash: the call
 * at `BeforeToolCall`, the brief at `BeforeSpawn`. A hook's budget counts the
 * distinct ones it denied (27.4). None at the other points.
 */
export function hookSubject(event: HookEvent): Option<Sha256> {
  switch (event.point) {
    case 'BeforeToolCall':
      return some(invocationHash(event.invocation));
    case 'BeforeSpawn':
      return some(briefHash(event.brief));
    default:
      return none;
  }
}

/** A hash of a call's arguments: equal for equal calls, used by loop checks and replay. */
export function invocationHash(invocation: ToolInvocation): Sha256 {
  switch (invocation.kind) {
    case 'File':
      return hashText(`File|${invocation.tool}|${fileOpText(invocation.op)}`);
    case 'Exec':
      return hashText(`Exec|${invocation.tool}|${invocation.program.kind}|${hashText(describeProgram(invocation.program))}`);
    case 'Fetch': {
      const body = invocation.body.kind === 'NoBody' ? '-' : payloadDigest(invocation.body.payload);
      const headers = invocation.headers.map((h) => `${h.name.toLowerCase()}=${hashText(h.value)}`).join(',');
      return hashText(
        `Fetch|${invocation.tool}|${invocation.method}|${invocation.url.host}|${invocation.url.path}|${invocation.url.query}|${headers}|${body}`,
      );
    }
    case 'Blocked':
      return hashText(`Blocked|${hashText(invocation.reason)}`);
    case 'Todo':
      return hashText(`Todo|${invocation.items.map((item) => `${item.status}:${hashText(item.text)}`).join(',')}`);
    case 'Spawn':
      return hashText(`Spawn|${briefHash(invocation.brief)}`);
    case 'SpawnWorkflow':
      return hashText(`SpawnWorkflow|${invocation.workflow.nodes.map((node) => `${node.id}:${briefHash(node.brief)}`).join(',')}|${invocation.workflow.edges.map((edge) => `${edge.from}>${edge.to}.${edge.input}`).join(',')}`);
    case 'Plan':
      return hashText(
        `Plan|${invocation.plan.tasks
          .map((task) => `${task.id}<${task.after.join('+')}:${task.work.kind === 'Own' ? task.work.status : `${briefHash(task.work.brief)}@${task.work.base.kind === 'Task' ? task.work.base.task : ''}*${task.work.retries}`}`)
          .join(',')}`,
      );
    case 'Send':
      return hashText(`Send|${invocation.to}|${hashText(invocation.text)}`);
    case 'Wait':
      return hashText(
        `Wait|${invocation.target.kind === 'AnyChild' ? '*' : invocation.target.children.join(',')}`,
      );
    case 'Cancel':
      return hashText(`Cancel|${invocation.child}`);
    case 'ListAgents':
      return hashText('ListAgents');
    case 'Judge':
      return hashText(`Judge|${invocation.name}|${hashText(invocation.criterion)}`);
    case 'LoadTools':
      return hashText(`LoadTools|${hashText(invocation.query)}|${invocation.tools.join(',')}`);
    case 'Opaque':
      return hashText(`Opaque|${invocation.tool}|${payloadDigest(invocation.args)}`);
    case 'Invalid':
      return hashText(`Invalid|${invocation.tool}|${payloadDigest(invocation.args)}`);
  }
}

export function briefHash(brief: Brief): Sha256 {
  return hashText(renderBrief(brief) + `|${brief.role.role}|${brief.role.withoutTools.join(',')}|${brief.budget.tokens}|${brief.budget.spend}|${brief.budget.wallMs}`);
}
