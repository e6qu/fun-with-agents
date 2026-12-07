// Gathers what the graders need from a finished session and hands it to the
// pure decisions (17.2). The session is read where it lies: its logs from the
// store, its files from a sealed snapshot of the main agent's layer, and each
// program grader in a fork of that snapshot, so no grader sees another's changes.

import { join } from 'node:path';
import { EffectId, Millis, assembleJudgeRequest, err, none, textPayload, utf8Decode } from '@fwa/core';
import type { AgentEvent, JudgeFile, LayerId, ModelRequest, ModelUsage, Result, WorkspacePath } from '@fwa/core';
import { parseJson, wire } from '@fwa/codec';
import { openNodeSession, readSqliteStore, silentTelemetry } from '@fwa/host-node';
import type { NodeWorkspace, RuntimeHost } from '@fwa/host-node';
import { MAIN_AGENT, actorSpec } from '@fwa/runtime';
import type { Config } from '@fwa/runtime';
import type { ModelProvider } from '@fwa/ports';
import { NO_USAGE, addUsage, decideGrader, measureRun, microUsd } from '../pure/index.ts';
import type { AgentLog, FileObservation, Grader, GraderResult, Observation, RunMeasures } from '../pure/index.ts';
import { usageCost } from '@fwa/core';
import type { MicroUsd } from '@fwa/core';
import type { SessionTask } from './suite.ts';
import { withMeasured } from './measured.ts';
import type { RunMeasured } from './measured.ts';

export interface JudgeAnswer {
  readonly text: string;
  readonly usage: ModelUsage;
}

/** Asks the judging model one question, in a conversation of its own. */
export type Judge = (request: ModelRequest) => Promise<Result<JudgeAnswer, string>>;

export interface Graded {
  readonly results: readonly GraderResult[];
  readonly measures: RunMeasures;
  readonly graderUsage: ModelUsage;
  readonly graderSpend: MicroUsd;
}

function judgeRole(config: Config): Config['roles'][number] {
  const found = config.roles.find((role) => role.name === config.acceptanceJudge.role);
  if (found === undefined) throw new Error(`acceptanceJudge.role "${config.acceptanceJudge.role}" is not in the role catalogue`);
  return found;
}

/** Every agent's log in a session directory, with the prices of the models it used. */
export function readLogs(directory: string, config: Config): readonly AgentLog[] {
  const judgePricing = judgeRole(config).model.pricing;
  // Read and closed: a run's grading reads many sessions, and an open store would hold each file until collected.
  return readSqliteStore(join(directory, 'session.sqlite'), (store) => {
    const logs: AgentLog[] = [];
    for (const record of store.listActors()) {
      if (record.kind !== 'Agent') continue;
      const spec = parseJson(actorSpec, record.spec);
      if (!spec.ok) throw new Error(`actor "${record.id}": its stored spec does not parse at ${spec.error.path}`);
      const roleName = spec.value.kind === 'Child' ? spec.value.brief.role.role : config.rootRole;
      const role = config.roles.find((candidate) => candidate.name === roleName);
      if (role === undefined) throw new Error(`actor "${record.id}" has role "${roleName}", which the configuration does not define`);
      const events: AgentEvent[] = [];
      for (const stored of store.readEvents(record.id, 0, Number.MAX_SAFE_INTEGER)) {
        // X16: a log an earlier version wrote is graded as this version reads it.
        const event = parseJson(wire.agentEvent, wire.upgradedEventText(stored.body, stored.version));
        if (!event.ok) throw new Error(`log of ${record.id}: event ${stored.seq} does not parse at ${event.error.path}`);
        events.push(event.value);
      }
      logs.push({ actor: record.id, main: record.id === MAIN_AGENT, pricing: role.model.pricing, judgePricing, events });
    }
    return logs;
  });
}

const refusing = (name: ModelProvider['name']): ModelProvider => ({
  name,
  call: async () => err({ kind: 'ProviderError', status: 503, detail: 'the run is over: a session opened for grading calls no model', retried: 0 }),
});

async function observeFile(workspace: NodeWorkspace, layer: LayerId, path: WorkspacePath): Promise<Result<FileObservation, string>> {
  const reply = await workspace.fs({ kind: 'Read', layer, path, range: { kind: 'Whole' } });
  if (reply.kind === 'ReadDone') {
    const decoded = utf8Decode(reply.content.bytes);
    return { ok: true, value: decoded.kind === 'Text' ? { kind: 'Text', text: decoded.text } : { kind: 'NotText' } };
  }
  if (reply.kind !== 'FsFailed') return err(`unexpected reply ${reply.kind}`);
  if (reply.error.kind === 'NotFound' || reply.error.kind === 'NotAFile' || reply.error.kind === 'NotADirectory') return { ok: true, value: { kind: 'Absent' } };
  if (reply.error.kind === 'NotText') return { ok: true, value: { kind: 'NotText' } };
  return err(`reading ${path} failed: ${reply.error.kind}`);
}

function text(bytes: Uint8Array): string {
  const decoded = utf8Decode(bytes);
  return decoded.kind === 'Text' ? decoded.text : '<not text>';
}

/** The main agent's last answer: what a judge is shown as the outcome. */
function finalAnswer(logs: readonly AgentLog[]): string {
  const main = logs.find((log) => log.main);
  let answer = '';
  for (const event of main?.events ?? []) {
    if (event.kind !== 'assistant_message') continue;
    const said = event.message.parts.flatMap((part) => (part.kind === 'Text' ? [part.text] : [])).join('\n');
    if (said !== '') answer = said;
  }
  return answer;
}

export interface GradeInput {
  readonly host: RuntimeHost;
  /** The session's directory. Grading takes a snapshot in it: grade a copy if the original must stay as the agent left it. */
  readonly directory: string;
  /** The configuration the run was made under. */
  readonly configText: string;
  readonly task: SessionTask;
  readonly judge: Judge;
  /** What the harness measured of the run (W3). The graders and the record use it in place of the log's own counts. */
  readonly measured: RunMeasured;
}

export async function gradeSession(input: GradeInput): Promise<Graded> {
  const opened = await openNodeSession({
    host: input.host,
    directory: input.directory,
    session: 'evaluation',
    configText: input.configText,
    environment: {},
    fetch: async () => {
      throw new Error('grading does not reach the network through the session');
    },
    providers: [refusing('anthropic'), refusing('openai')],
    telemetry: silentTelemetry,
    notify: () => undefined,
    // A grading session proposes no change to the agent, so it has no evaluation to ask for.
    evaluation: none,
  });
  try {
    const config = opened.config;
    // Read after the session is open: opening is recovering, and what recovery wrote is part of the log.
    const logs = readLogs(input.directory, config);
    const measures = withMeasured(measureRun(logs), input.measured);
    const snapshot = await opened.workspace.fs({ kind: 'Snapshot', layer: opened.session.stateOf(MAIN_AGENT).layer, label: 'evaluation', key: 'evaluation-snapshot' });
    if (snapshot.kind !== 'Snapshotted') throw new Error(`the finished workspace could not be snapshotted: ${snapshot.kind === 'FsFailed' ? snapshot.error.kind : snapshot.kind}`);
    const sealed = snapshot.sealed;
    const zero = Millis.parse(0);
    if (!zero.ok) throw new Error('zero is not a time');

    let graderUsage = NO_USAGE;
    let graderSpend = 0;
    const observe = async (grader: Grader, index: number): Promise<Observation> => {
      switch (grader.kind) {
        case 'FileEquals':
        case 'FileContains':
        case 'FileExists':
        case 'FileAbsent': {
          const file = await observeFile(opened.workspace, sealed, grader.path);
          return file.ok ? { kind: 'File', file: file.value } : { kind: 'Unavailable', detail: file.error };
        }
        case 'Log':
          return { kind: 'Log' };
        case 'Program': {
          const included: string[] = [];
          for (const path of grader.include) {
            const file = await observeFile(opened.workspace, sealed, path);
            if (!file.ok) return { kind: 'Unavailable', detail: file.error };
            if (file.value.kind !== 'Text') return { kind: 'Unavailable', detail: `${path} ${file.value.kind === 'Absent' ? 'does not exist' : 'is not text'}` };
            included.push(file.value.text);
          }
          const fork = await opened.workspace.fs({ kind: 'Fork', base: sealed, label: `grader-${index}`, key: `evaluation-grader-${index}` });
          if (fork.kind !== 'Forked') return { kind: 'Unavailable', detail: `the workspace could not be forked: ${fork.kind === 'FsFailed' ? fork.error.kind : fork.kind}` };
          const execution = EffectId.parse(`evaluation-grader-${index}`);
          if (!execution.ok) throw new Error('bad execution id');
          const code = [...included, grader.code].join('\n');
          const result = await opened.workspace.exec(
            {
              execution: execution.value,
              layer: fork.opened,
              cwd: config.workingDirectory,
              program: grader.language === 'Python' ? { kind: 'Python', code } : { kind: 'JavaScript', code },
              limits: config.processLimits,
              seed: { time: zero.value, random: 1 },
              access: { readable: [config.workingDirectory], writable: [config.workingDirectory], protected: [] },
            },
            // A grader's program is given no tools: a call to one is never answered, and the time limit ends it.
            () => undefined,
          );
          return { kind: 'Program', end: result.end.kind, exitCode: result.end.kind === 'Exited' ? result.end.code : -1, stdout: text(result.stdout), stderr: text(result.stderr) };
        }
        case 'ModelJudged': {
          const files: JudgeFile[] = [];
          for (const path of grader.files) {
            const file = await observeFile(opened.workspace, sealed, path);
            if (!file.ok) return { kind: 'Unavailable', detail: file.error };
            if (file.value.kind === 'Text') files.push({ kind: 'Shown', path, content: textPayload(file.value.text), totalBytes: textPayload(file.value.text).bytes.length });
            else if (file.value.kind === 'Absent') files.push({ kind: 'Gone', path });
            else files.push({ kind: 'NotShown', path, why: 'it is not text' });
          }
          // The judge sees the task and the outcome, and nothing of the run (17.2).
          const model = judgeRole(config).model;
          const answer = await input.judge(assembleJudgeRequest({ model, objective: input.task.statement.prompts.join('\n\n'), name: grader.name, criterion: grader.criterion, answer: finalAnswer(logs), files }));
          if (!answer.ok) return { kind: 'Unavailable', detail: `the judge could not be asked: ${answer.error}` };
          graderUsage = addUsage(graderUsage, answer.value.usage);
          graderSpend += usageCost(answer.value.usage, model.pricing);
          return { kind: 'Verdict', text: answer.value.text };
        }
      }
    };

    const results: GraderResult[] = [];
    for (const [index, grader] of input.task.graders.entries()) results.push(decideGrader(grader, await observe(grader, index), logs, measures));
    return { results, measures, graderUsage, graderSpend: microUsd(graderSpend) };
  } finally {
    await opened.workspace.terminate();
  }
}
