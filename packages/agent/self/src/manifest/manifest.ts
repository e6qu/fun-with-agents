// The self-manifest (X1, section 16): what a build is, generated from the code
// itself so it cannot drift. Wire shapes come from the codecs, the tool
// catalogue from the tool registry, and the binary hashes from the pins.

import { hashText } from '@fwa/core';
import type { Identity, Sha256, ToolDescriptor, TypeShape } from '@fwa/core';
import { fields, integer, list, string, wire } from '@fwa/codec';
import type { Codec } from '@fwa/codec';

export interface PackageEntry {
  readonly name: string;
  readonly version: string;
}

export interface ExecutorEntry {
  readonly name: string;
  readonly version: string;
  /** The hash of the executor's WebAssembly binary (S8). */
  readonly sha256: string;
}

export interface BudgetEntry {
  readonly name: string;
  readonly target: string;
}

export interface SchemaEntry {
  readonly name: string;
  readonly shape: TypeShape;
}

export interface SourceEntry {
  /** Path beneath `/self/src`. */
  readonly path: string;
  readonly hash: Sha256;
}

export interface DocumentEntry {
  /** File name beneath `/self/docs`. */
  readonly name: string;
  readonly hash: Sha256;
}

export interface SelfManifest {
  readonly identity: Identity;
  readonly packages: readonly PackageEntry[];
  /** What this host build can do (P7). Anything not listed is not available here. */
  readonly executors: readonly ExecutorEntry[];
  readonly tools: readonly ToolDescriptor[];
  readonly pythonPackages: readonly string[];
  /** The shapes of messages, events, effects, tool definitions and configuration. */
  readonly schemas: readonly SchemaEntry[];
  readonly eventSchemaVersion: number;
  readonly budgets: readonly BudgetEntry[];
  /** The files beneath `/self/docs`. Hashed, so that the manifest says what all of `/self` holds (X2). */
  readonly documents: readonly DocumentEntry[];
  /** The agent's own source at the running commit (X2). */
  readonly source: { readonly hash: Sha256; readonly files: readonly SourceEntry[] };
}

/** Which build of the agent this is: one codec for the manifest, the self events and the records. */
export const buildIdentityCodec: Codec<Identity> = fields<Identity>({ name: string, version: string, commit: string, host: string });

export const selfManifestCodec: Codec<SelfManifest> = fields<SelfManifest>({
  identity: buildIdentityCodec,
  packages: list(fields<PackageEntry>({ name: string, version: string })),
  executors: list(fields<ExecutorEntry>({ name: string, version: string, sha256: string })),
  tools: list(wire.toolDescriptor),
  pythonPackages: list(string),
  schemas: list(fields<SchemaEntry>({ name: string, shape: wire.typeShape })),
  eventSchemaVersion: integer,
  budgets: list(fields<BudgetEntry>({ name: string, target: string })),
  documents: list(fields<DocumentEntry>({ name: string, hash: wire.sha256 })),
  source: fields({ hash: wire.sha256, files: list(fields<SourceEntry>({ path: string, hash: wire.sha256 })) }),
});

/** The budgets of design 3.8. They are targets; the build measures against them. */
export const BUDGETS: readonly BudgetEntry[] = [
  { name: 'Core bundle, browser', target: '150 KB gzipped or less' },
  { name: 'Agent Worker script', target: '1 MB compressed or less' },
  { name: 'Workspace code on Cloudflare', target: '10 MB compressed or less' },
  { name: 'Agent Durable Object steady heap', target: '64 MB or less' },
  { name: 'Workspace isolate heap', target: '112 MB or less' },
  { name: 'Filesystem page cache', target: '8 MB' },
  { name: 'Recovery, from start to ready', target: '1 second or less for a session of 10,000 events' },
];

/**
 * The packages whose `test` directory is in `/self` beside their `src`
 * (17.2, V11): the pure packages, whose suites the sandbox's test runner runs,
 * so that the agent can run them on its checkout. A path beneath `/self/src`
 * is `<component>/<package>/src/...` or, for these, `.../test/...`. None of it
 * is agent-writable (18.4): a test there may not be changed or removed.
 */
export const SUITES_IN_SELF: readonly string[] = ['agent/codec', 'agent/codemode', 'agent/core', 'agent/git', 'agent/npm', 'agent/self', 'sandbox/workspace-core'];

export interface SourceFile {
  readonly path: string;
  readonly text: string;
}

export interface DocumentFile {
  readonly name: string;
  readonly text: string;
}

/** One hash for the whole source tree: the hash of its sorted `path hash` lines. */
export function hashSources(files: readonly SourceFile[]): { readonly hash: Sha256; readonly files: readonly SourceEntry[] } {
  const entries = files.map((file): SourceEntry => ({ path: file.path, hash: hashText(file.text) })).sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { hash: hashText(entries.map((entry) => `${entry.path} ${entry.hash}`).join('\n')), files: entries };
}

export interface ManifestInputs {
  readonly identity: Identity;
  readonly packages: readonly PackageEntry[];
  readonly executors: readonly ExecutorEntry[];
  readonly tools: readonly ToolDescriptor[];
  readonly pythonPackages: readonly string[];
  readonly configShape: TypeShape;
  readonly documents: readonly DocumentFile[];
  readonly sources: readonly SourceFile[];
}

export function buildManifest(inputs: ManifestInputs): SelfManifest {
  return {
    identity: inputs.identity,
    packages: inputs.packages,
    executors: inputs.executors,
    tools: inputs.tools,
    pythonPackages: inputs.pythonPackages,
    schemas: [
      { name: 'message', shape: wire.agentMessage.shape },
      { name: 'event', shape: wire.agentEvent.shape },
      { name: 'effect', shape: wire.effect.shape },
      { name: 'tool', shape: wire.toolDescriptor.shape },
      { name: 'configuration', shape: inputs.configShape },
    ],
    eventSchemaVersion: wire.EVENT_SCHEMA_VERSION,
    budgets: BUDGETS,
    documents: inputs.documents.map((document) => ({ name: document.name, hash: hashText(document.text) })),
    source: hashSources(inputs.sources),
  };
}

export interface ManifestSummary {
  readonly identity: Identity;
  readonly packages: readonly string[];
  readonly executors: readonly ExecutorEntry[];
  readonly tools: readonly string[];
  readonly pythonPackages: readonly string[];
  readonly schemas: readonly string[];
  readonly eventSchemaVersion: number;
  readonly budgets: readonly BudgetEntry[];
  readonly documents: readonly string[];
  readonly source: { readonly hash: Sha256; readonly fileCount: number; readonly root: string };
  /** Where the complete manifest is. */
  readonly full: string;
}

const summaryCodec: Codec<ManifestSummary> = fields<ManifestSummary>({
  identity: buildIdentityCodec,
  packages: list(string),
  executors: list(fields<ExecutorEntry>({ name: string, version: string, sha256: string })),
  tools: list(string),
  pythonPackages: list(string),
  schemas: list(string),
  eventSchemaVersion: integer,
  budgets: list(fields<BudgetEntry>({ name: string, target: string })),
  documents: list(string),
  source: fields({ hash: wire.sha256, fileCount: integer, root: string }),
  full: string,
});

/** The manifest in brief, for the `self_describe` tool: small enough to read, with a pointer to the rest (X4). */
export function summariseManifest(manifest: SelfManifest): string {
  return summaryCodec.encode({
    identity: manifest.identity,
    packages: manifest.packages.map((entry) => `${entry.name}@${entry.version}`),
    executors: manifest.executors,
    tools: manifest.tools.map((tool) => tool.name),
    pythonPackages: manifest.pythonPackages,
    schemas: manifest.schemas.map((schema) => schema.name),
    eventSchemaVersion: manifest.eventSchemaVersion,
    budgets: manifest.budgets,
    documents: manifest.documents.map((document) => `/self/docs/${document.name}`),
    source: { hash: manifest.source.hash, fileCount: manifest.source.files.length, root: '/self/src' },
    full: '/self/manifest.json',
  });
}
