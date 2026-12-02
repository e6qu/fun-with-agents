// Code indexers (22.7, F9): what one says about a file, and the facts that
// stand for it. An indexer is a fixed program that runs inside the sandbox
// (D35), so everything it says arrives over the untrusted channel and is parsed
// here, once, before anything uses it (19.2).
//
// An indexer sees one file at a time and nothing else. Its facts are therefore
// a function of the file's path and content alone, which is what lets them be
// keyed by the content hash (D34): the same content never has to be read twice,
// and a fact about an old content stays true of that content.

import { absurd, err, ok, Sha256, WorkspacePath } from '@fwa/core';
import type { FsError, IndexedLanguage, NonEmptyArray, Result } from '@fwa/core';
import { brandedText, deferred, fields, integer, list, nonEmptyList, oneOf, string, tagged, wire } from '@fwa/codec';
import type { Codec } from '@fwa/codec';
import { ConceptLabel, IndexerName, IndexerVersion, PredicateName, SymbolName } from './brands.ts';
import { factErrorCodec } from './codecs.ts';
import type { FactError } from './fact.ts';
import type { FactIndex } from './fact-index.ts';
import { nodeKey } from './node.ts';
import type { GraphNode } from './node.ts';
import type { IndexedFacts, TripleDraft } from './tools.ts';

// --- the indexers ------------------------------------------------------------------

export interface Indexer {
  readonly language: IndexedLanguage;
  readonly name: IndexerName;
  /**
   * The revision of the indexer program, then the parser it runs on. Either
   * changing can change the facts, so either makes a new version (D34).
   */
  readonly version: IndexerVersion;
  /** The file name endings this indexer reads. */
  readonly extensions: NonEmptyArray<string>;
}

function indexer(language: IndexedLanguage, name: string, version: string, extensions: NonEmptyArray<string>): Indexer {
  if (!IndexerName.is(name)) throw new Error(`malformed indexer name: ${name}`);
  if (!IndexerVersion.is(version)) throw new Error(`malformed indexer version: ${version}`);
  return { language, name, version, extensions };
}

/** The revision of each indexer program. The program texts carry the same number. */
export const TYPESCRIPT_INDEXER_REVISION = '2';
export const PYTHON_INDEXER_REVISION = '2';

/**
 * The parser versions are pins, like the interpreter's (S8): the program
 * reports the parser it actually ran on, and a different one is an error, not
 * a quietly different set of facts.
 */
const TYPESCRIPT_INDEXER: Indexer = indexer('TypeScript', 'typescript', `${TYPESCRIPT_INDEXER_REVISION}+ts6.0.3`, [
  '.ts',
  '.tsx',
  '.mts',
  '.cts',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
]);
const PYTHON_INDEXER: Indexer = indexer('Python', 'python', `${PYTHON_INDEXER_REVISION}+py3.14.2`, ['.py', '.pyi']);

export function indexerFor(language: IndexedLanguage): Indexer {
  switch (language) {
    case 'TypeScript':
      return TYPESCRIPT_INDEXER;
    case 'Python':
      return PYTHON_INDEXER;
    default:
      return absurd(language);
  }
}

/** Whether the indexer reads files with this name. */
export function indexerReads(which: Indexer, path: WorkspacePath): boolean {
  const name = WorkspacePath.base(path);
  return which.extensions.some((extension) => name.length > extension.length && name.endsWith(extension));
}

/** Whether a file is a test by its name, the way each language's test runners decide it. */
export function isTestFile(language: IndexedLanguage, path: WorkspacePath): boolean {
  const name = WorkspacePath.base(path);
  switch (language) {
    case 'TypeScript':
      return /\.(test|spec)\.[cm]?[jt]sx?$/.test(name);
    case 'Python':
      return /^test_.*\.pyi?$/.test(name) || /_test\.pyi?$/.test(name);
    default:
      return absurd(language);
  }
}

// --- what an indexer says about one file ---------------------------------------------

/** What an import names: a path relative to the importing file's directory, or a module by its name. */
export type ImportTarget =
  | { readonly kind: 'Relative'; readonly path: string }
  | { readonly kind: 'Module'; readonly name: string };

/** Symbols are named as the file names them: `f`, or `Class.member`. */
export type IndexerItem =
  | { readonly kind: 'Defines'; readonly symbol: SymbolName }
  /** `symbol` is a member of the class `of`. Both are defined in this file. */
  | { readonly kind: 'Member'; readonly symbol: SymbolName; readonly of: SymbolName }
  | { readonly kind: 'Imports'; readonly target: ImportTarget }
  | { readonly kind: 'Calls'; readonly from: SymbolName; readonly to: SymbolName }
  | { readonly kind: 'References'; readonly from: SymbolName; readonly to: SymbolName }
  /** The symbol `from` uses something this file imports from `target`. */
  | { readonly kind: 'Uses'; readonly from: SymbolName; readonly target: ImportTarget };

export type IndexerOutput =
  | { readonly kind: 'Parsed'; readonly items: readonly IndexerItem[] }
  /** The file is not a program in this language: its parser refused it. */
  | { readonly kind: 'Unparsable'; readonly detail: string }
  /** The indexer program gave up on this file. */
  | { readonly kind: 'Failed'; readonly detail: string };

const symbolNameCodec = brandedText(SymbolName);

// Built at the first indexing run, not when the session opens (3.8).
const importTargetCodec: Codec<ImportTarget> = deferred(() =>
  tagged<ImportTarget, 'kind'>('kind', {
    Relative: { path: string },
    Module: { name: string },
  }),
);

const indexerItemCodec: Codec<IndexerItem> = deferred(() =>
  tagged<IndexerItem, 'kind'>('kind', {
    Defines: { symbol: symbolNameCodec },
    Member: { symbol: symbolNameCodec, of: symbolNameCodec },
    Imports: { target: importTargetCodec },
    Calls: { from: symbolNameCodec, to: symbolNameCodec },
    References: { from: symbolNameCodec, to: symbolNameCodec },
    Uses: { from: symbolNameCodec, target: importTargetCodec },
  }),
);

export const indexerOutputCodec: Codec<IndexerOutput> = deferred(() =>
  tagged<IndexerOutput, 'kind'>('kind', {
    Parsed: { items: list(indexerItemCodec) },
    Unparsable: { detail: string },
    Failed: { detail: string },
  }),
);

// --- what the realm reports for one run ------------------------------------------------

/** What became of one file the run was asked to read. */
export type FileReading =
  /** `output` is the indexer's own text about the content with this hash; it is parsed with `indexerOutputCodec`. */
  | { readonly kind: 'Read'; readonly hash: Sha256; readonly output: string }
  /** Not there, or not readable for the caller's role: the two look the same to a program (O1). */
  | { readonly kind: 'NotReadable' }
  | { readonly kind: 'NotAFile' }
  | { readonly kind: 'NotText' }
  /** The indexer program itself failed on this file. */
  | { readonly kind: 'IndexerFailed'; readonly detail: string };

export interface FileReport {
  readonly path: WorkspacePath;
  readonly reading: FileReading;
}

export interface IndexReport {
  /** The version the indexer program says it is. */
  readonly version: string;
  readonly files: readonly FileReport[];
}

const sha256Codec = brandedText(Sha256);
const workspacePathCodec = brandedText(WorkspacePath);

// Built at the first indexing run (3.8).
export const indexReportCodec: Codec<IndexReport> = deferred(() =>
  fields<IndexReport>({
    version: string,
    files: list(
      fields<FileReport>({
        path: workspacePathCodec,
        reading: tagged<FileReading, 'kind'>('kind', {
          Read: { hash: sha256Codec, output: string },
          NotReadable: {},
          NotAFile: {},
          NotText: {},
          IndexerFailed: { detail: string },
        }),
      }),
    ),
  }),
);

// --- from an indexer's words to facts ----------------------------------------------------

function predicate(name: string): PredicateName {
  if (PredicateName.is(name)) return name;
  throw new Error(`malformed predicate name: ${name}`);
}

/** Which indexer read a file. The fact is valid at the content it read, so it also says which content (D34). */
export const INDEXED_BY: PredicateName = predicate('indexed_by');
const PART_OF = predicate('part_of');
const DEFINES = predicate('defines');
const IMPORTS = predicate('imports');
const CALLS = predicate('calls');
const REFERENCES = predicate('references');
const TESTS = predicate('tests');

/** The node that stands for one version of one indexer. */
export function indexerNode(which: Indexer): GraphNode {
  const label = `${which.name} indexer ${which.version}`;
  if (!ConceptLabel.is(label)) throw new Error(`malformed indexer label: ${label}`);
  return { kind: 'Concept', label };
}

function fileNode(path: WorkspacePath): GraphNode {
  return { kind: 'File', path };
}

/**
 * The node an import names. A relative import is resolved by its text alone:
 * no other file is looked at, so the fact depends on this file only (D34). An
 * import that leaves the workspace names no file in it and is kept by its text.
 */
function targetNode(file: WorkspacePath, target: ImportTarget): Result<GraphNode, string> {
  const named = (label: string): Result<GraphNode, string> =>
    ConceptLabel.is(label) ? ok({ kind: 'Concept', label }) : err(`"${label.slice(0, 80)}" cannot name a module`);
  switch (target.kind) {
    case 'Module':
      return named(target.name);
    case 'Relative': {
      const resolved = WorkspacePath.resolve(WorkspacePath.parent(file), target.path);
      return resolved.ok ? ok(fileNode(resolved.value)) : named(target.path);
    }
    default:
      return absurd(target);
  }
}

/**
 * The facts for one file content, from what the indexer said about it. Every
 * symbol an item mentions must be one the file defines; anything else is not
 * something an indexer says and the whole output is refused.
 */
export function factsOfFile(which: Indexer, path: WorkspacePath, hash: Sha256, items: readonly IndexerItem[]): Result<IndexedFacts, string> {
  const defined = new Set<SymbolName>();
  for (const item of items) if (item.kind === 'Defines') defined.add(item.symbol);
  const symbol = (name: SymbolName): Result<GraphNode, string> =>
    defined.has(name) ? ok({ kind: 'Symbol', name, contentHash: hash }) : err(`the symbol "${name.slice(0, 80)}" is used but not defined`);

  const self = fileNode(path);
  const marker: TripleDraft = { subject: self, predicate: INDEXED_BY, object: indexerNode(which) };
  const rest: TripleDraft[] = [{ subject: self, predicate: PART_OF, object: fileNode(WorkspacePath.parent(path)) }];
  const seen = new Set<string>();
  const add = (subject: GraphNode, name: PredicateName, object: GraphNode): void => {
    const key = `${nodeKey(subject)} ${name} ${nodeKey(object)}`;
    if (seen.has(key)) return;
    seen.add(key);
    rest.push({ subject, predicate: name, object });
  };
  const isTest = isTestFile(which.language, path);

  for (const item of items) {
    switch (item.kind) {
      case 'Defines': {
        const node = symbol(item.symbol);
        if (!node.ok) return node;
        add(self, DEFINES, node.value);
        break;
      }
      case 'Member': {
        const member = symbol(item.symbol);
        if (!member.ok) return member;
        const owner = symbol(item.of);
        if (!owner.ok) return owner;
        add(member.value, PART_OF, owner.value);
        break;
      }
      case 'Imports': {
        const target = targetNode(path, item.target);
        if (!target.ok) return target;
        add(self, IMPORTS, target.value);
        // A test file tests what it imports from its own project, other tests aside.
        if (isTest && target.value.kind === 'File' && !isTestFile(which.language, target.value.path)) add(self, TESTS, target.value);
        break;
      }
      case 'Calls':
      case 'References': {
        const from = symbol(item.from);
        if (!from.ok) return from;
        const to = symbol(item.to);
        if (!to.ok) return to;
        add(from.value, item.kind === 'Calls' ? CALLS : REFERENCES, to.value);
        break;
      }
      case 'Uses': {
        const from = symbol(item.from);
        if (!from.ok) return from;
        const target = targetNode(path, item.target);
        if (!target.ok) return target;
        add(from.value, REFERENCES, target.value);
        break;
      }
      default:
        return absurd(item);
    }
  }
  return ok({ indexer: which.name, version: which.version, contentHash: hash, triples: [marker, ...rest] });
}

/** Whether this version of the indexer has already read this content of this file (D34). */
export function alreadyIndexed(index: FactIndex, which: Indexer, path: WorkspacePath, hash: Sha256): boolean {
  const marker = { subject: fileNode(path), predicate: INDEXED_BY, object: indexerNode(which) };
  for (const fact of index.byTriple(marker, 'Current')) {
    if (fact.validity.kind !== 'AtContent' || fact.validity.hash !== hash) continue;
    const origin = fact.origin;
    if (origin.kind === 'derived_by_indexer' && origin.indexer === which.name && origin.version === which.version) return true;
  }
  return false;
}

/**
 * The readings of a run, checked against what was asked: one for each file,
 * in the order asked. The realm is not trusted to answer the question it was
 * asked (19.2).
 */
export function readingsFor(asked: readonly WorkspacePath[], report: IndexReport): Result<readonly FileReport[], string> {
  if (report.files.length !== asked.length) return err(`${asked.length} files were asked for and ${report.files.length} were reported`);
  for (let i = 0; i < asked.length; i++) {
    const reported = report.files[i];
    if (reported === undefined || reported.path !== asked[i]) return err(`file ${i} of the report is not the file that was asked for`);
  }
  return ok(report.files);
}

// --- facts.index ---------------------------------------------------------------------

export type IndexSelection =
  | { readonly kind: 'Paths'; readonly paths: NonEmptyArray<WorkspacePath> }
  | { readonly kind: 'Glob'; readonly base: WorkspacePath; readonly pattern: string };

export interface IndexInput {
  readonly indexer: IndexedLanguage;
  readonly files: IndexSelection;
}

/** Why one file has no facts. The others are not affected. */
export type FileFailure =
  | { readonly kind: 'NotReadable' }
  | { readonly kind: 'NotAFile' }
  | { readonly kind: 'NotText' }
  /** The indexer does not read files with this name. */
  | { readonly kind: 'NotForIndexer'; readonly extensions: NonEmptyArray<string> }
  | { readonly kind: 'SyntaxError'; readonly detail: string }
  | { readonly kind: 'IndexerFailed'; readonly detail: string }
  | { readonly kind: 'MalformedOutput'; readonly detail: string };

export interface FailedFile {
  readonly path: WorkspacePath;
  readonly failure: FileFailure;
}

export interface IndexOutput {
  readonly indexer: IndexerName;
  readonly version: IndexerVersion;
  /** Files read and turned into facts by this call. */
  readonly indexed: number;
  /** Files this version of the indexer had already read with the content they have now. */
  readonly unchanged: number;
  readonly factsAdded: number;
  readonly failures: readonly FailedFile[];
}

/** Why a whole call produced nothing. No fact is added by a call that ends this way before the indexer's report was read. */
export type IndexError =
  | { readonly kind: 'WorkspaceFailed'; readonly error: FsError }
  /** The indexer ran into a limit of the executor (S7). Nothing it had found so far is kept. */
  | { readonly kind: 'LimitExceeded'; readonly limit: 'Time' | 'Memory' | 'Output' | 'HostCalls' }
  | { readonly kind: 'IndexerStopped'; readonly detail: string }
  | { readonly kind: 'MalformedReport'; readonly detail: string }
  | { readonly kind: 'VersionMismatch'; readonly expected: IndexerVersion; readonly found: string }
  /** The project memory refused the facts of one file. Files before it in the call have their facts. */
  | { readonly kind: 'FactsRefused'; readonly path: WorkspacePath; readonly error: FactError };

const languageCodec = oneOf<IndexedLanguage>(['TypeScript', 'Python']);

export const indexInputCodec: Codec<IndexInput> = fields<IndexInput>(
  {
    indexer: languageCodec,
    files: tagged<IndexSelection, 'kind'>('kind', {
      Paths: { paths: nonEmptyList(workspacePathCodec) },
      Glob: { base: workspacePathCodec, pattern: string },
    }),
  },
  {
    indexer: 'Which indexer reads the files: TypeScript (also JavaScript) or Python.',
    files: 'The files to read: absolute workspace paths, or a glob pattern under a base directory.',
  },
);

// What a run gives back is built at the first one (3.8).
const fileFailureCodec: Codec<FileFailure> = deferred(() =>
  tagged<FileFailure, 'kind'>('kind', {
    NotReadable: {},
    NotAFile: {},
    NotText: {},
    NotForIndexer: { extensions: nonEmptyList(string) },
    SyntaxError: { detail: string },
    IndexerFailed: { detail: string },
    MalformedOutput: { detail: string },
  }),
);

export const indexOutputCodec: Codec<IndexOutput> = deferred(() =>
  fields<IndexOutput>({
    indexer: brandedText(IndexerName),
    version: brandedText(IndexerVersion),
    indexed: integer,
    unchanged: integer,
    factsAdded: integer,
    failures: list(fields<FailedFile>({ path: workspacePathCodec, failure: fileFailureCodec })),
  }),
);

export const indexErrorCodec: Codec<IndexError> = deferred(() =>
  tagged<IndexError, 'kind'>('kind', {
    WorkspaceFailed: { error: wire.fsError },
    LimitExceeded: { limit: oneOf(['Time', 'Memory', 'Output', 'HostCalls']) },
    IndexerStopped: { detail: string },
    MalformedReport: { detail: string },
    VersionMismatch: { expected: brandedText(IndexerVersion), found: string },
    FactsRefused: { path: workspacePathCodec, error: factErrorCodec },
  }),
);
