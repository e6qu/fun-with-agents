import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LayerId, WorkspacePath, none, utf8Decode } from '@fwa/core';
import type { AgentEvent, AgentState, ContextItem, Option } from '@fwa/core';
import { MAIN_AGENT } from '@fwa/runtime';
import type { EvaluationPort, ModelProvider, SessionNotice } from '@fwa/runtime';
import { openNodeSession, silentTelemetry } from '@fwa/host-node';
import { hostUnderTest } from '@fwa/host-node/testing';
import type { NodeSession } from '@fwa/host-node';

/** The runtime these tests run on. */
export const host = hostUnderTest();

export function tempDirectory(name: string): string {
  return mkdtempSync(join(tmpdir(), `fwa-${name}-`));
}

export const offline: typeof fetch = async () => {
  throw new Error('this test must not reach the network');
};

export interface Opened extends NodeSession {
  readonly notices: SessionNotice[];
  readonly directory: string;
}

export async function open(directory: string, configText: string, provider: ModelProvider, fetchFn: typeof fetch = offline, environment: { [name: string]: string } = {}): Promise<Opened> {
  return openEvaluated(directory, configText, provider, fetchFn, environment, none);
}

/** As `open`, for a session that proposes changes to itself: with the source of its evaluation evidence (17.3). */
export async function openEvaluated(
  directory: string,
  configText: string,
  provider: ModelProvider,
  fetchFn: typeof fetch,
  environment: { [name: string]: string },
  evaluation: Option<EvaluationPort>,
): Promise<Opened> {
  const notices: SessionNotice[] = [];
  const opened = await openNodeSession({
    host,
    directory,
    session: 'test',
    configText,
    environment,
    fetch: fetchFn,
    providers: [provider],
    evaluation,
    telemetry: silentTelemetry,
    notify: (notice) => notices.push(notice),
    diagnostics: (text) => process.stderr.write(text),
  });
  return { ...opened, notices, directory };
}

export function mainState(opened: NodeSession): AgentState {
  return opened.session.stateOf(MAIN_AGENT);
}

/** Waits until the main agent is stopped. Fails loudly if it never is. */
export async function settled(opened: NodeSession, timeoutMs = 60_000): Promise<AgentState> {
  const started = Date.now();
  for (;;) {
    const state = mainState(opened);
    if (state.phase.kind === 'Stopped') return state;
    if (Date.now() - started > timeoutMs) throw new Error(`the agent did not stop within ${timeoutMs} ms; it is in phase ${state.phase.kind}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

export function log(opened: NodeSession): readonly AgentEvent[] {
  return opened.session.read(MAIN_AGENT, 0, Number.MAX_SAFE_INTEGER);
}

export function text(bytes: Uint8Array): string {
  const decoded = utf8Decode(bytes);
  return decoded.kind === 'Text' ? decoded.text : '<binary>';
}

export async function readFile(opened: NodeSession, path: string): Promise<string> {
  const parsed = WorkspacePath.parse(path);
  if (!parsed.ok) throw new Error('bad path');
  const layer: LayerId = mainState(opened).layer;
  const reply = await opened.workspace.fs({ kind: 'Read', layer, path: parsed.value, range: { kind: 'Whole' } });
  if (reply.kind !== 'ReadDone') throw new Error(`could not read ${path}: ${reply.kind === 'FsFailed' ? reply.error.kind : reply.kind}`);
  return text(reply.content.bytes);
}

/** The tool results in a request, as text, in order. */
export function toolResults(items: readonly ContextItem[]): string[] {
  const out: string[] = [];
  for (const item of items) if (item.kind === 'ToolResults') for (const result of item.results) out.push(`${result.status}: ${text(result.content.bytes)}`);
  return out;
}
