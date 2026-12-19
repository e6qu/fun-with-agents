// How `fwa mcp serve` runs a call through a session (29.3, I3). The other
// agent's model decides what to call; this side decides whether the call
// may run and runs it, as it would for a model of its own.
//
// It does so without a second copy of any of those decisions. The session's
// main agent is given a stand-in for its model: each call the MCP client
// makes becomes one user turn, in which the stand-in answers the agent's first
// model request with exactly that tool call, and its second with the end of
// the turn, after taking the tool's result from the request. Between the two,
// the session does what it does for every model's call: checks the role's
// policy, runs the hooks, counts against the bounds, runs the tool in the
// sandbox and writes it all to the agent's log (T3).
//
// Calls run one at a time, in the order they came, because a turn is the
// unit the agent works in.

import { MODEL_SOURCES, CallId, TokenCount, err, jsonPayload, ok, promptPending, some, utf8Decode } from '@fwa/core';
import type { AgentEvent, AssistantMessage, ContextItem, ModelFailure, ModelRequest, ProviderName, Result, StopReason, ToolResultItem, TraceContext } from '@fwa/core';
import { toJsonSchema } from '@fwa/codec';
import type { ModelCallContext, ModelProvider } from '@fwa/ports';
import { MAIN_AGENT } from '@fwa/runtime';
import type { Session, SessionNotice } from '@fwa/runtime';
import type { ServedResult, ServedTool, ServedTools } from './mcp-stdio-server.ts';

function zero(): TokenCount {
  const parsed = TokenCount.parse(0);
  if (parsed.ok) return parsed.value;
  throw new Error('0 is not a token count');
}

const NO_USAGE = { input: zero(), output: zero(), cacheRead: zero(), cacheWrite: zero() };

function said(text: string): AssistantMessage {
  return { parts: [{ kind: 'Text', text }], stop: { kind: 'EndTurn' }, usage: NO_USAGE };
}

/** One call from the client, waiting or running. */
interface Pending {
  readonly key: string;
  readonly name: string;
  readonly argumentsJson: string;
  /** The span of the client's request: the turn the call runs in continues it (31, OB2). */
  readonly trace: TraceContext;
  readonly answer: (result: ServedResult) => void;
  /** The call id the agent's log knows it by, once the agent has been told to make it. */
  call: CallId | undefined;
}

function text(item: ToolResultItem): string {
  const decoded = utf8Decode(item.content.bytes);
  return decoded.kind === 'Text' ? decoded.text : `[${item.content.bytes.length} bytes of ${item.content.mediaType}]`;
}

/** The tool's result for `call`, and the notes the session added after it (a loop warning, a limit approaching). */
function resultFor(items: readonly ContextItem[], call: CallId): ServedResult | undefined {
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i];
    if (item?.kind !== 'ToolResults') continue;
    const found = item.results.find((result) => result.call === call);
    if (found === undefined) continue;
    const notes = items.slice(i + 1).flatMap((later) => (later.kind === 'Note' ? [later.text] : []));
    return { text: [text(found), ...notes].join('\n\n'), isError: found.status === 'Error' };
  }
  return undefined;
}

export interface BridgeOptions {
  /** How a stop is said to the client. */
  readonly describeStop: (reason: StopReason) => string;
}

export class McpBridge implements ServedTools {
  private readonly options: BridgeOptions;
  private session: Session | undefined;
  private readonly queue: Pending[] = [];
  private current: Pending | undefined;

  constructor(options: BridgeOptions) {
    this.options = options;
  }

  /** The stand-in model, under every provider name. No model is called. */
  providers(): readonly ModelProvider[] {
    return MODEL_SOURCES.map((name: ProviderName) => ({ name, call: (request: ModelRequest, context: ModelCallContext) => this.model(request, context) }));
  }

  /** What the session tells its clients. The bridge needs to know when a turn has ended, and how. */
  readonly notify = (notice: SessionNotice): void => {
    if (notice.kind !== 'Event' || notice.actor !== MAIN_AGENT) return;
    this.observed(notice.event);
  };

  attach(session: Session): void {
    this.session = session;
  }

  list(): readonly ServedTool[] {
    if (this.session === undefined) return [];
    return this.session.toolsOffered(MAIN_AGENT).map((tool) => ({ name: tool.name, description: tool.description, inputSchema: toJsonSchema(tool.input) }));
  }

  call(name: string, argumentsJson: string, key: string, trace: TraceContext): Promise<ServedResult> {
    return new Promise((answer) => {
      this.queue.push({ key, name, argumentsJson, trace, answer, call: undefined });
      this.next();
    });
  }

  cancel(key: string): void {
    const waiting = this.queue.findIndex((pending) => pending.key === key);
    if (waiting !== -1) {
      const [dropped] = this.queue.splice(waiting, 1);
      dropped?.answer({ text: 'cancelled by the client before it ran', isError: true });
      return;
    }
    // The running call's turn is stopped as a user's stop does; its end answers it.
    if (this.current?.key === key) this.session?.stop();
  }

  /** The client has gone: calls waiting are dropped, and the running one's turn is stopped as a user's stop does. */
  stopAll(): void {
    for (const dropped of this.queue.splice(0)) dropped.answer({ text: 'the client went away before the call ran', isError: true });
    if (this.current !== undefined) this.session?.stop();
  }

  /** Starts the next call when nothing is running. */
  private next(): void {
    const session = this.session;
    if (session === undefined || this.current !== undefined) return;
    const state = session.stateOf(MAIN_AGENT);
    // A turn left running when the session was last open is resumed by opening it; the next call waits for its end.
    if (promptPending(state) || (state.phase.kind !== 'Idle' && state.phase.kind !== 'Stopped')) return;
    const pending = this.queue.shift();
    if (pending === undefined) return;
    this.current = pending;
    // The text is for the log's reader: what the agent does is decided by the stand-in model.
    const sent = session.sendIn(some(pending.trace), `The MCP client calls the tool "${pending.name}".`, 'Next');
    if (!sent.ok) {
      this.finish({ text: sent.error, isError: true });
      queueMicrotask(() => this.next());
    }
  }

  private finish(result: ServedResult): void {
    const current = this.current;
    this.current = undefined;
    current?.answer(result);
  }

  private observed(event: AgentEvent): void {
    if (event.kind === 'stopped') {
      // A turn that ended before the tool's result came back: a bound, a loop, a hook, a stop.
      if (this.current !== undefined) {
        const reason = event.reason.kind === 'Completed' ? 'the turn ended before the tool ran' : `the call did not complete: the agent stopped (${this.options.describeStop(event.reason)})`;
        this.finish({ text: reason, isError: true });
      }
      queueMicrotask(() => this.next());
      return;
    }
    // An agent that has stopped for good answers a message with this error alone; no turn starts.
    if (event.kind === 'error' && event.error.kind === 'UnexpectedMessage' && event.error.message === 'UserMessage' && this.current !== undefined) {
      const phase = this.session?.stateOf(MAIN_AGENT).phase;
      const why = phase?.kind === 'Stopped' ? ` (${this.options.describeStop(phase.reason)})` : '';
      this.finish({ text: `this session has ended${why} and takes no more calls: serve a new session directory`, isError: true });
      queueMicrotask(() => this.next());
    }
  }

  private async model(request: ModelRequest, context: ModelCallContext): Promise<Result<AssistantMessage, ModelFailure>> {
    if (request.purpose === 'Summary') {
      // Compaction asks for a summary of the work so far. There is no model to write one; the log holds every call.
      return ok(said('Goal: serve tool calls from an MCP client. Each call and its result are in the agent log. Open work: none.'));
    }
    if (request.purpose === 'Judge') {
      return err({ kind: 'ProviderError', status: 501, detail: 'fwa mcp serve has no model to judge with', retried: 0 });
    }
    const current = this.current;
    // A turn resumed from before a restart, or a request after the call was answered: the turn ends.
    if (current === undefined) return ok(said('No call is waiting.'));
    if (current.call !== undefined) {
      const result = resultFor(request.items, current.call);
      if (result === undefined) return ok(said('The call was made; no result came back.'));
      this.finish(result);
      return ok(said('The result went back to the MCP client.'));
    }
    const session = this.session;
    if (session === undefined) return err({ kind: 'ProviderError', status: 500, detail: 'the bridge has no session', retried: 0 });
    // Unique in the session for as long as it lives: one call per user turn, and turns are counted in the log.
    const id = CallId.parse(`mcp-${session.stateOf(MAIN_AGENT).counters.userTurns}`);
    if (!id.ok) return err({ kind: 'ProviderError', status: 500, detail: 'the call id is not a call id', retried: 0 });
    current.call = id.value;
    const args = jsonPayload(current.argumentsJson);
    return ok({
      parts: [{ kind: 'ToolUse', call: id.value, name: current.name, args, invocation: context.parseToolCall(current.name, args) }],
      stop: { kind: 'ToolUse' },
      usage: NO_USAGE,
    });
  }
}
