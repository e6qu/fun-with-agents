// The coding benchmark's files (17.1): the repositories, their snapshots and
// the tasks, read from `protected/coding`, and the suite the runner runs made
// from them. Every file is parsed by its codec, every patch is applied here,
// and a task whose patches do not apply stops the load with its name.

import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { parseJson } from '@fwa/codec';
import type { Codec } from '@fwa/codec';
import { isNonEmpty } from '@fwa/core';
import type { NonEmptyArray } from '@fwa/core';
import { reply, call, say } from '../../src/scripted/scripted.ts';
import type { ScriptedReply } from '../../src/scripted/scripted.ts';
import { applyPatch, checkDefinition, codingGraders, codingRepositories, codingStatement, codingTaskDefinition, codingSnapshot, patchedFiles } from '../pure/index.ts';
import type { ArmSet, CodingRepositories, CodingRepository, CodingTaskDefinition, FileSet, Snapshot, TaskSet } from '../pure/index.ts';
import type { Reference, ReferenceRun, SessionTask, Suite } from './suite.ts';

/** Where the benchmark of a checkout is. */
export function codingDirectory(repository: string): string {
  return join(repository, 'packages/evals/evals/protected/coding');
}

/** One task, read and checked: its definition, its starting files and its reference patch. */
export interface CodingTask {
  readonly set: TaskSet;
  readonly definition: CodingTaskDefinition;
  readonly repository: CodingRepository;
  readonly start: FileSet;
  /** The reference solution, a unified diff of `start`. */
  readonly reference: string;
  /** The starting state with the reference applied: what a solved run leaves. */
  readonly solved: FileSet;
  readonly session: SessionTask;
}

export interface CodingBench {
  readonly directory: string;
  readonly repositories: CodingRepositories;
  readonly tasks: NonEmptyArray<CodingTask>;
}

function read<T>(codec: Codec<T>, file: string): T {
  const parsed = parseJson(codec, readFileSync(file, 'utf8'));
  if (!parsed.ok) throw new Error(`${file} does not parse at ${parsed.error.path}: expected ${parsed.error.expected}, found ${parsed.error.found}`);
  return parsed.value;
}

function must<T>(result: { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: string }, what: string): T {
  if (!result.ok) throw new Error(`${what}: ${result.error}`);
  return result.value;
}

/** Whether a repository's snapshot may hold a path: under what it includes, and not under what it leaves out. */
export function snapshotHolds(repository: CodingRepository, path: string): boolean {
  return repository.include.some((prefix) => path === prefix || (prefix.endsWith('/') && path.startsWith(prefix))) && !repository.exclude.some((prefix) => path === prefix || (prefix.endsWith('/') && path.startsWith(prefix)));
}

function snapshotFile(directory: string, repository: CodingRepository): string {
  return join(directory, 'snapshots', `${repository.name}.json`);
}

function readSnapshot(directory: string, repository: CodingRepository): Snapshot {
  const file = snapshotFile(directory, repository);
  if (!existsSync(file)) throw new Error(`${file} is missing: make it with \`bench snapshot --repository ${repository.name}\``);
  const made = read(codingSnapshot, file);
  if (made.name !== repository.name || made.github !== repository.github || made.commit !== repository.commit) throw new Error(`${file} is of ${made.github} at ${made.commit}, not of ${repository.github} at ${repository.commit}: make it again`);
  for (const entry of made.files) if (!snapshotHolds(repository, entry.path)) throw new Error(`${file} holds ${entry.path}, which repositories.json does not include`);
  return made;
}

function besideFiles(taskDirectory: string, definition: CodingTaskDefinition): ReadonlyMap<string, string> {
  const named = definition.checks.flatMap((check) => (check.kind === 'HiddenTests' || check.kind === 'Script' ? [check.file] : []));
  return new Map(named.map((name) => [name, readFileSync(join(taskDirectory, name), 'utf8')]));
}

const SETS: readonly { readonly set: TaskSet; readonly directory: string }[] = [
  { set: 'dev', directory: 'dev' },
  { set: 'held-out', directory: 'held-out' },
];

/** Reads every task of the benchmark and checks it: its patches apply, and the reference changes what the start is. */
export function loadCodingBench(directory: string): CodingBench {
  const repositories = read(codingRepositories, join(directory, 'repositories.json'));
  const snapshots = new Map<string, FileSet>();
  for (const repository of repositories.repositories) {
    if (snapshots.has(repository.name)) throw new Error(`repositories.json defines "${repository.name}" twice`);
    snapshots.set(repository.name, new Map(readSnapshot(directory, repository).files.map((entry) => [entry.path, entry.content])));
  }
  const tasks: CodingTask[] = [];
  for (const { set, directory: setDirectory } of SETS) {
    const root = join(directory, setDirectory);
    for (const name of readdirSync(root).sort()) {
      const taskDirectory = join(root, name);
      if (!statSync(taskDirectory).isDirectory()) throw new Error(`${taskDirectory} is not a task directory`);
      const definition = read(codingTaskDefinition, join(taskDirectory, 'task.json'));
      // A task is found by its directory: one whose definition names another would be graded as the wrong task.
      if (definition.id !== name) throw new Error(`${taskDirectory}/task.json defines "${definition.id}"; a task's directory is named after it`);
      if (tasks.some((task) => task.definition.id === definition.id)) throw new Error(`task "${definition.id}" is defined twice`);
      const repository = must(checkDefinition(definition, repositories), taskDirectory);
      const pinned = snapshots.get(repository.name);
      if (pinned === undefined) throw new Error(`no snapshot of "${repository.name}"`);
      const start = definition.start.kind === 'Pinned' ? pinned : must(applyPatch(pinned, readFileSync(join(taskDirectory, definition.start.patch), 'utf8')), `${taskDirectory}: the start patch does not apply to the snapshot`);
      const referenceText = readFileSync(join(taskDirectory, definition.reference), 'utf8');
      const solved = must(applyPatch(start, referenceText), `${taskDirectory}: the reference patch does not apply to the starting state`);
      const graders = codingGraders(repository, definition, { beside: besideFiles(taskDirectory, definition), start });
      tasks.push({ set, definition, repository, start, reference: referenceText, solved, session: { set, statement: codingStatement(definition, start), graders } });
    }
  }
  if (!isNonEmpty(tasks)) throw new Error(`${directory} holds no task`);
  return { directory, repositories, tasks };
}

/** The tasks a command names: `all`, or ids separated by commas, each of which must exist, in the sets chosen. */
export function chosenTasks(bench: CodingBench, text: string, sets: readonly TaskSet[]): NonEmptyArray<CodingTask> {
  const inSets = bench.tasks.filter((task) => sets.includes(task.set));
  let picked: CodingTask[];
  if (text === 'all') picked = inSets;
  else {
    picked = text.split(',').map((id) => {
      const found = bench.tasks.find((task) => task.definition.id === id);
      if (found === undefined) throw new Error(`there is no coding task "${id}"`);
      if (!sets.includes(found.set)) throw new Error(`coding task "${id}" is in the ${found.set} set, which was not chosen`);
      return found;
    });
  }
  if (!isNonEmpty(picked)) throw new Error('no coding task was chosen');
  return picked;
}

/**
 * A scripted run that solves a task the way a model would: it reads each file
 * the reference changes, as the tools require before a write, applies the
 * reference patch, and says it is done.
 */
export function referenceReplies(task: CodingTask): readonly ScriptedReply[] {
  const read = must(patchedFiles(task.reference), task.definition.id);
  return [
    ...(read.length === 0 ? [] : [reply(...read.map((path, index) => call(`read-${index + 1}`, 'read_file', { path: `/workspace/${path}` })))]),
    reply(call('patch-1', 'apply_patch', { patch: task.reference })),
    reply(say('I applied the fix.')),
  ];
}

/** A scripted run that changes nothing: what a model that gives up leaves. */
export const IDLE_REPLIES: readonly ScriptedReply[] = [reply(say('I could not find the problem.'))];

/** What a scripted run of a task does: solve it with the reference, or change nothing. */
export type ScriptedPlay = 'Reference' | 'Idle';

export const SCRIPTED_JUDGE = 'VERDICT: PASS\nThe coding benchmark has no model-judged grader.';

/** The suite the runner runs: the chosen tasks under the chosen arms, and, for a scripted run, what each task's script does. */
export function codingSuite(tasks: readonly CodingTask[], arms: ArmSet, play: (task: CodingTask) => ScriptedPlay): Suite {
  const armNames = arms.arms.map((arm) => arm.name);
  if (!isNonEmpty(armNames)) throw new Error('no arm');
  const references = tasks.map((task): Reference => {
    const run: ReferenceRun = { arms: armNames, script: { kind: 'Single', replies: play(task) === 'Reference' ? referenceReplies(task) : IDLE_REPLIES, afterCompaction: [] }, judge: SCRIPTED_JUDGE };
    return { task: task.definition.id, runs: [run] };
  });
  return { tasks: tasks.map((task) => task.session), cases: [], arms, references };
}

/** Where a snapshot is fetched from: GitHub's archive of the commit. */
export function archiveUrl(repository: CodingRepository): string {
  return `https://codeload.github.com/${repository.github}/tar.gz/${repository.commit}`;
}

/**
 * The regular files of a gzipped tar archive, read in memory: the archive is
 * data, and nothing of it is written to disk or run. Names longer than the
 * header holds come from the pax or GNU records before them. A link is an
 * error, as a task's files are plain text; directories are skipped.
 */
export function tarFiles(archive: Uint8Array): readonly { readonly path: string; readonly data: Uint8Array }[] {
  const bytes = gunzipSync(archive);
  const text = new TextDecoder('utf-8', { fatal: true });
  const out: { path: string; data: Uint8Array }[] = [];
  let longName: string | undefined;
  let offset = 0;
  while (offset + 512 <= bytes.length) {
    const header = bytes.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    const field = (start: number, length: number): string => {
      const raw = header.subarray(start, start + length);
      const end = raw.indexOf(0);
      return text.decode(end < 0 ? raw : raw.subarray(0, end));
    };
    const sizeText = field(124, 12).trim();
    if (!/^[0-7]+$/.test(sizeText)) throw new Error(`the archive has a header at byte ${offset} whose size is not octal`);
    const size = parseInt(sizeText, 8);
    const type = field(156, 1);
    const prefix = field(345, 155);
    const name = longName ?? (prefix === '' ? field(0, 100) : `${prefix}/${field(0, 100)}`);
    const data = bytes.subarray(offset + 512, offset + 512 + size);
    if (data.length !== size) throw new Error(`the archive ends inside ${name}`);
    offset += 512 + Math.ceil(size / 512) * 512;
    if (type === 'g') continue;
    if (type === 'x') {
      // Records of "<length> <key>=<value>\n"; only the path is used.
      longName = /(?:^|\n)[0-9]+ path=([^\n]*)\n/.exec(text.decode(data))?.[1];
      continue;
    }
    if (type === 'L') {
      longName = text.decode(data).replace(/\0+$/, '');
      continue;
    }
    longName = undefined;
    if (type === '5') continue;
    if (type !== '0' && type !== '') throw new Error(`${name} in the archive is neither a file nor a directory`);
    out.push({ path: name, data });
  }
  return out;
}

/**
 * Fetches a repository at its commit and writes its snapshot: the files it
 * includes, as text. A file it includes that is not UTF-8 stops it: the
 * repository's entry must leave that file out, and say why.
 */
export async function makeSnapshot(directory: string, repository: CodingRepository, fetchFn: typeof fetch): Promise<{ readonly file: string; readonly files: number }> {
  const url = archiveUrl(repository);
  const response = await fetchFn(url);
  if (!response.ok) throw new Error(`${url} answered ${response.status}`);
  const archive = new Uint8Array(await response.arrayBuffer());
  // The archive is data: it is read in memory, and its files kept as text, never run.
  const entries = tarFiles(archive);
  const top = entries[0]?.path.split('/')[0];
  if (top === undefined || entries.some((entry) => !entry.path.startsWith(`${top}/`))) throw new Error(`${url} does not hold one top directory`);
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const files: { path: string; content: string }[] = [];
  const notText: string[] = [];
  for (const entry of [...entries].sort((one, other) => (one.path < other.path ? -1 : one.path > other.path ? 1 : 0))) {
    const path = entry.path.slice(top.length + 1);
    if (!snapshotHolds(repository, path)) continue;
    try {
      files.push({ path, content: decoder.decode(entry.data) });
    } catch {
      notText.push(path);
    }
  }
  if (notText.length > 0) throw new Error(`${repository.name}: these files are not UTF-8 text; leave them out in repositories.json and say why: ${notText.join(', ')}`);
  for (const prefix of repository.include) if (!files.some((entry) => entry.path === prefix || entry.path.startsWith(prefix))) throw new Error(`${repository.name}: nothing in the archive is under "${prefix}"`);
  const [first, ...rest] = files;
  if (first === undefined) throw new Error(`${repository.name}: the snapshot would hold no file`);
  const made: Snapshot = { name: repository.name, github: repository.github, commit: repository.commit, source: url, files: [first, ...rest] };
  const file = snapshotFile(directory, repository);
  mkdirSync(join(directory, 'snapshots'), { recursive: true });
  writeFileSync(file, `${codingSnapshot.encode(made)}\n`);
  return { file, files: files.length };
}
