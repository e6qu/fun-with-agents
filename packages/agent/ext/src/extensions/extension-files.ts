// What skills and wasm tool plugins share (D21, 18.5): both are directories in
// the workspace with a manifest that declares what they need, both are read
// through the workspace port in the loading agent's layer, and both load only
// when their needs are within that agent's own policy.

import { Count, WorkspacePath, describeFsError, err, ok, programAccess, programSees, utf8Decode } from '@fwa/core';
import type { AgentParameters, Denial, EgressNeed, ExtensionNeeds, FsError, LayerId, PathNeed, Result } from '@fwa/core';
import { fields, list, nonEmptyList, oneOf, parseJson, refine, string, wire } from '@fwa/codec';
import type { Codec, ParseError } from '@fwa/codec';
import type { Workspace } from '@fwa/ports';

const pathNeed: Codec<PathNeed> = fields<PathNeed>({ prefix: wire.workspacePath, access: oneOf(['Read', 'ReadWrite']) });

const pathPrefix: Codec<string> = refine(
  string,
  (text) => (text.startsWith('/') ? ok(text) : err({ brand: 'PathPrefix', expected: 'a URL path that starts with /', found: text.slice(0, 80) })),
  (text) => text,
);

const egressNeed: Codec<EgressNeed> = fields<EgressNeed>({ host: wire.hostName, methods: nonEmptyList(wire.httpMethod), pathPrefix });

/** The `needs` of a manifest. Every list is written out, an empty one too: nothing is implied. */
export const extensionNeedsCodec: Codec<ExtensionNeeds> = fields<ExtensionNeeds>({ tools: list(string), paths: list(pathNeed), egress: list(egressNeed) });

/** A name an extension gives itself or one of its tools: it is shown to the model, so it is short and plain. */
export function plainName(what: string): Codec<string> {
  return refine(
    string,
    (text) => (/^[a-z][a-z0-9_-]{0,63}$/.test(text) ? ok(text) : err({ brand: what, expected: 'a lower-case name of letters, digits, - and _, at most 64 characters', found: text.slice(0, 80) })),
    (text) => text,
  );
}

/** One line of text for the model, of bounded length: a manifest's description goes into requests. */
export const oneLine: Codec<string> = refine(
  string,
  (text) =>
    text.length >= 1 && text.length <= 1024 && !/[\u0000-\u001f\u007f\u2028\u2029]/.test(text)
      ? ok(text)
      : err({ brand: 'Description', expected: 'one line of 1 to 1024 characters', found: text.slice(0, 80) }),
  (text) => text,
);

/** Why an extension's files cannot be used. */
export type ManifestProblem =
  | { readonly kind: 'Missing'; readonly path: WorkspacePath }
  | { readonly kind: 'Unreadable'; readonly path: WorkspacePath; readonly error: FsError }
  | { readonly kind: 'NotText'; readonly path: WorkspacePath }
  | { readonly kind: 'Malformed'; readonly path: WorkspacePath; readonly error: ParseError }
  /** A file the manifest names is not inside the extension's own directory. */
  | { readonly kind: 'OutsideDirectory'; readonly path: WorkspacePath; readonly file: string }
  | { readonly kind: 'Inconsistent'; readonly path: WorkspacePath; readonly detail: string };

/** Control characters and line separators written as `\uXXXX`, so the text stays on one line. */
function escapeControls(text: string): string {
  return text.replace(/[\u0000-\u001f\u007f\u2028\u2029]/g, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

export function describeManifestProblem(problem: ManifestProblem): string {
  switch (problem.kind) {
    case 'Missing':
      return `${problem.path} does not exist`;
    case 'Unreadable':
      return `${problem.path} could not be read: ${describeFsError(problem.error)}`;
    case 'NotText':
      return `${problem.path} is not UTF-8 text`;
    case 'Malformed':
      // What was found is the file's own text; written as it is, a line break in it would start a line of the skills index.
      return `${problem.path} is malformed at ${problem.error.path}: expected ${problem.error.expected}, found ${escapeControls(problem.error.found)}`;
    case 'OutsideDirectory':
      return `${problem.path} names the file "${problem.file}", which is not inside its own directory`;
    case 'Inconsistent':
      return `${problem.path}: ${problem.detail}`;
  }
}

export type WorkspaceFiles = Pick<Workspace, 'fs'>;

/** A whole file as text, read in `layer`. */
export async function readText(workspace: WorkspaceFiles, layer: LayerId, path: WorkspacePath): Promise<Result<string, ManifestProblem>> {
  const reply = await workspace.fs({ kind: 'Read', layer, path, range: { kind: 'Whole' } });
  if (reply.kind === 'FsFailed') return err(reply.error.kind === 'NotFound' ? { kind: 'Missing', path } : { kind: 'Unreadable', path, error: reply.error });
  if (reply.kind !== 'ReadDone') throw new Error(`the workspace answered a read with ${reply.kind}`);
  const decoded = utf8Decode(reply.content.bytes);
  return decoded.kind === 'Text' ? ok(decoded.text) : err({ kind: 'NotText', path });
}

export async function readManifest<T>(workspace: WorkspaceFiles, layer: LayerId, path: WorkspacePath, codec: Codec<T>): Promise<Result<T, ManifestProblem>> {
  const text = await readText(workspace, layer, path);
  if (!text.ok) return text;
  const parsed = parseJson(codec, text.value);
  return parsed.ok ? parsed : err({ kind: 'Malformed', path, error: parsed.error });
}

/** A file a manifest names, which must lie inside the extension's directory. */
export function fileInside(directory: WorkspacePath, manifest: WorkspacePath, file: string): Result<WorkspacePath, ManifestProblem> {
  const outside: ManifestProblem = { kind: 'OutsideDirectory', path: manifest, file };
  if (file.startsWith('/')) return err(outside);
  const resolved = WorkspacePath.resolve(directory, file);
  if (!resolved.ok || resolved.value === directory || !WorkspacePath.within(resolved.value, directory)) return err(outside);
  return ok(resolved.value);
}

/** Whether the calling agent's role may read `path`: the rule a file tool's read passes (O1). */
export function mayRead(parameters: AgentParameters, path: WorkspacePath): Result<true, Denial> {
  if (programSees(programAccess(parameters), path) === 'Whole') return ok(true);
  return err({ kind: 'PathNotAllowed', path, access: 'Read', role: parameters.role.name });
}

/** The directory a tool call names, resolved against the agent's working directory. */
export function directoryArgument(parameters: AgentParameters, input: string): Result<WorkspacePath, string> {
  const resolved = WorkspacePath.resolve(parameters.workingDirectory, input);
  return resolved.ok ? ok(resolved.value) : err(`path: expected ${resolved.error.expected}, found "${resolved.error.found}"`);
}

/** A count fixed by the code, not read from anywhere. */
export function fixedCount(value: number): Count {
  const parsed = Count.parse(value);
  if (parsed.ok) return parsed.value;
  throw new Error(`not a count: ${value}`);
}
