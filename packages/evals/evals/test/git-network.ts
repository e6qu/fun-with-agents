// Support for the git tests that reach a real git server over a socket: the
// GitHub suite (test-git-live) and the http-backend suite (test-git-server).
//
// What the agent wrote is compared with what real git says the commit holds:
// every file's mode and blob id is computed here from the workspace's bytes, and
// git builds a tree of them, which must be the commit's own tree.

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { Count, WorkspacePath } from '@fwa/core';
import { DEFAULT_EXAMPLE, exampleConfig } from '../src/index.ts';
import { log, mainState, text } from './support.ts';
import type { Opened } from './support.ts';

export interface Rule {
  readonly id: string;
  readonly host: string;
  readonly methods: readonly string[];
  readonly pathPrefix: string;
}

export interface Binding {
  readonly host: string;
  readonly variable: string;
}

export interface GitConfigOptions {
  readonly rules: readonly Rule[];
  /** A credential the proxy attaches, as Basic with the user name `agent`, to every request to the host. */
  readonly binding?: Binding;
  readonly fetchDepth?: number;
  readonly runToolMs?: number;
}

/** The shipped example, with the lead allowed what the rules say, and the shipped git limits unless a test says otherwise. */
export function networkGitConfig(options: GitConfigOptions): string {
  const config = JSON.parse(exampleConfig(DEFAULT_EXAMPLE));
  for (const rule of options.rules) config.egress.rules.push({ ...rule, roles: ['lead'] });
  if (options.binding !== undefined) {
    config.egress.bindings.push({ secret: 'git-token', hosts: [options.binding.host], requests: { kind: 'Every' }, attach: { kind: 'Basic', username: 'agent' }, roles: ['lead'] });
    config.secrets.names.push({ id: 'git-token', variable: options.binding.variable });
  }
  if (options.fetchDepth !== undefined) config.git.fetchDepth = options.fetchDepth;
  if (options.runToolMs !== undefined) config.deadlines.runTool = options.runToolMs;
  config.git.identity = { name: 'Fixture Agent', email: 'agent@fixture.example' };
  return JSON.stringify(config);
}

/** The shipped limits a test measures against. */
export function shippedLimits(): { readonly maxPackBytes: number; readonly runTool: number } {
  const config = JSON.parse(exampleConfig(DEFAULT_EXAMPLE)) as { git: { maxPackBytes: number }; deadlines: { runTool: number } };
  return { maxPackBytes: config.git.maxPackBytes, runTool: config.deadlines.runTool };
}

/**
 * Runs a git binary with the network settings of this process (a proxy and its
 * certificates, where there are any) and nothing of the machine's git set-up.
 */
export function gitWith(binary: string, cwd: string, args: readonly string[], input?: Uint8Array): string {
  const environment: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
    GIT_AUTHOR_NAME: 'Fixture Author',
    GIT_AUTHOR_EMAIL: 'author@fixture.example',
    GIT_COMMITTER_NAME: 'Fixture Committer',
    GIT_COMMITTER_EMAIL: 'committer@fixture.example',
  };
  return execFileSync(binary, args, { cwd, env: environment, input, maxBuffer: 1 << 30, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();
}

function blobId(bytes: Uint8Array): string {
  return createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
}

export interface WrittenTree {
  /** `git ls-tree -r` lines for the files: `<mode> blob <id>\t<path>`, sorted by path. */
  readonly blobs: readonly string[];
  /** Directories that are empty. */
  readonly emptyDirectories: readonly string[];
}

/**
 * The files the agent wrote under `directory`, as git would list them. A path
 * the fetch reported as a symbolic link is listed as one: the workspace holds
 * a file with its target.
 */
export async function writtenTree(opened: Opened, directory: string, links: readonly string[]): Promise<WrittenTree> {
  const root = WorkspacePath.parse(directory);
  const depth = Count.parse(1_000);
  if (!root.ok || !depth.ok) throw new Error(`${directory} is not a workspace path`);
  const layer = mainState(opened).layer;
  const listed = await opened.workspace.fs({ kind: 'List', layer, path: root.value, depth: depth.value });
  if (listed.kind !== 'Listed') throw new Error(`could not list ${directory}: ${listed.kind === 'FsFailed' ? listed.error.kind : listed.kind}`);
  const blobs: string[] = [];
  const directories = new Set<string>();
  const parents = new Set<string>();
  for (const entry of listed.entries) {
    const path = entry.path.slice(directory.length + 1);
    for (let at = path.lastIndexOf('/'); at > 0; at = path.lastIndexOf('/', at - 1)) parents.add(path.slice(0, at));
    if (entry.kind === 'Directory') {
      directories.add(path);
      continue;
    }
    const read = await opened.workspace.fs({ kind: 'Read', layer, path: entry.path, range: { kind: 'Whole' } });
    if (read.kind !== 'ReadDone') throw new Error(`could not read ${entry.path}: ${read.kind === 'FsFailed' ? read.error.kind : read.kind}`);
    const mode = links.includes(path) ? '120000' : (entry.mode & 0o111) !== 0 ? '100755' : '100644';
    blobs.push(`${mode} blob ${blobId(read.content.bytes)}\t${path}`);
  }
  const byPath = (line: string): string => line.slice(line.indexOf('\t') + 1);
  blobs.sort((a, b) => (byPath(a) < byPath(b) ? -1 : byPath(a) > byPath(b) ? 1 : 0));
  return { blobs, emptyDirectories: [...directories].filter((path) => !parents.has(path)).sort() };
}

/** The paths listed after `label` in a git_fetch result, such as its symbolic links. */
export function listedAfter(result: string, label: string): string[] {
  const line = result.split('\n').find((entry) => entry.startsWith(label));
  return line === undefined ? [] : line.slice(label.length).split(', ').map((path) => path.replace(/^\/workspace\/[^/]+\//, ''));
}

/** A value as text, with the bytes of its payloads read as text, so that it can be searched. */
function searchable(value: unknown): string {
  return JSON.stringify(value, (_key, inner: unknown) => (inner instanceof Uint8Array ? text(inner) : inner));
}

function filesUnder(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    return entry.isDirectory() ? filesUnder(path) : entry.isFile() ? [path] : [];
  });
}

/**
 * Where `hidden` is found among what the agent, a client or the disk can see:
 * the event log, the requests to the model, the notices, and every file under
 * the session's directory. Empty when it is nowhere.
 */
export function placesHolding(opened: Opened, modelRequests: unknown, hidden: string): string[] {
  const places: string[] = [];
  if (searchable(log(opened)).includes(hidden)) places.push('the event log');
  if (searchable(modelRequests).includes(hidden)) places.push('a request to the model');
  if (JSON.stringify(opened.notices).includes(hidden)) places.push('the notices');
  for (const file of filesUnder(opened.directory)) if (readFileSync(file).includes(hidden)) places.push(file);
  return places;
}
