// pi's RPC mode (`pi --mode rpc`, pi's `docs/rpc.md`) as a dialect of
// `fwa rpc`: a program written for pi drives an fwa session with the same
// commands and reads the same events. Every command becomes calls of the
// client protocol on a local channel (`LocalChannel`), and every event comes
// from following the main agent's conversation: there is no second way into
// the session.
//
// What maps, and what does not and why, is DESIGN 29.5. In short: prompting,
// steering, follow-ups, abort, the state and message queries, the commands
// (prompt templates) and model changes are taken. A command whose meaning pi
// gives it cannot be kept here (an in-place queue, branches in one file, a
// shell of the user's, a thinking level apart from the configured model) is
// answered with success false and the reason, and nothing is done.

import { Buffer } from 'node:buffer';
import { canResumeAfter, formatTraceparent, judgeHookAnswer, modelToolResult, some } from '@fwa/core';
import type { AgentEvent, ModelRef } from '@fwa/core';
import { readJson, type client } from '@fwa/codec';
import type { Observer, OpenSpan } from '@fwa/runtime';
import { piApi, piArguments, piAssistant, piMessages, piToolResult, piUser, piUsage } from './pi-messages.ts';
import type { Json } from './pi-messages.ts';
import type { LocalChannel } from '../local-channel.ts';

/** The commands this dialect does not take, each with why: the answer pi's client gets. */
export const PI_REFUSED: Readonly<Record<string, string>> = {
  clear_queue: 'a message sent to an fwa session is in its log as soon as it is sent, and cannot be taken back',
  new_session: 'one process serves one session; start another with fwa rpc --session <name>',
  switch_session: 'one process serves one session; start another with fwa rpc --session <name>',
  fork: 'a session is forked whole with fwa sessions fork <name> <new name>; there are no branches inside one',
  clone: 'a session is copied with fwa sessions fork <name> <new name>',
  get_fork_messages: 'a session has no branches inside it; fwa sessions fork copies a whole session',
  get_tree: 'a session has no branches inside it: its conversation is one path, which get_messages returns',
  get_entries: 'the session is not a pi session file; get_messages returns its conversation, and fwa export --pi-session writes one',
  set_thinking_level: 'how hard the model works is part of the configured model; switch to another configured model with set_model',
  cycle_thinking_level: 'how hard the model works is part of the configured model; switch to another configured model with cycle_model',
  set_steering_mode: 'every steering message goes to the running turn at its next step ("all"); this is not a setting',
  set_follow_up_mode: 'follow-up messages start one turn each, in order ("one-at-a-time"); this is not a setting',
  compact: 'compaction happens when the configuration says it does, and is not asked for',
  set_auto_compaction: 'compaction is configured for the session, and is not changed by a client',
  set_auto_retry: 'retries of a model call are configured for the session (modelRetries), and are not changed by a client',
  abort_retry: 'retries of a model call are configured for the session, and are not stopped apart from the turn; use abort',
  bash: 'the user runs no shell in the session: the agent works in its sandbox under its grants (DESIGN 21.4)',
  abort_bash: 'the user runs no shell in the session (DESIGN 21.4)',
  export_html: 'the session is exported with fwa export --pi-session <file>, which pi can open',
  set_session_name: 'a session is named by its directory (fwa rpc --session <name>), which is not changed while it is open',
};

/** pi's thinking level for a configured effort. pi has no level above "xhigh": "max" is said as "xhigh". */
function thinkingLevel(model: ModelRef): string {
  return model.effort === 'max' ? 'xhigh' : model.effort;
}

/**
 * pi's Model object for a configured model. Prices are dollars per million tokens, as pi has them. What the
 * configuration does not say (the endpoint, the context window, whether the model reasons) is left out, rather than
 * guessed.
 */
export function piModel(model: ModelRef): Json {
  return {
    id: model.model,
    name: model.model,
    api: piApi(model),
    provider: model.provider,
    input: ['text', 'image'],
    maxTokens: model.maxOutputTokens,
    cost: {
      input: model.pricing.inputPerMillion / 1_000_000,
      output: model.pricing.outputPerMillion / 1_000_000,
      cacheRead: model.pricing.cacheReadPerMillion / 1_000_000,
      cacheWrite: model.pricing.cacheWritePerMillion / 1_000_000,
    },
  };
}

type Bag = { readonly [key: string]: unknown };

function isBag(value: unknown): value is Bag {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** A command's failure: pi's response with success false, and why. */
class Refusal extends Error {}

function refuse(reason: string): never {
  throw new Refusal(reason);
}

function textField(command: Bag, name: string): string {
  const value = command[name];
  if (typeof value !== 'string') refuse(`"${name}" must be a string`);
  return value;
}

/** Images as pi sends them: `{type: "image", data: <base64>, mimeType}`. The session checks each one's type and size. */
function imagesOf(command: Bag): readonly Uint8Array[] {
  const images = command['images'];
  if (images === undefined) return [];
  if (!Array.isArray(images)) refuse('"images" must be a list');
  return images.map((image: unknown, index) => {
    if (!isBag(image) || image['type'] !== 'image' || typeof image['data'] !== 'string') refuse(`images[${index}] must be {"type":"image","data":"<base64>","mimeType":"..."}`);
    return new Uint8Array(Buffer.from(image['data'], 'base64'));
  });
}

export interface PiRpcOptions {
  readonly channel: LocalChannel;
  /** Writes one record to standard output. */
  readonly write: (record: Json) => Promise<void>;
  readonly observe: Observer;
  /** The session's id, as `get_state` gives it: its directory's name. */
  readonly sessionId: string;
  /** The name `--session` gave, if any. */
  readonly sessionName: string | undefined;
}

export class PiRpc {
  private readonly options: PiRpcOptions;
  /** The main agent's log, as followed. */
  private readonly events: AgentEvent[] = [];
  private caughtUp = false;
  private running = false;
  /** Steering and follow-up messages sent and not yet in the log, for `queue_update` and `pendingMessageCount`. */
  private readonly steering: string[] = [];
  private readonly followUp: string[] = [];
  /** The messages of the run under way, for `agent_end`, and the turn's, for `turn_end`. */
  private runMessages: Json[] = [];
  private turnAssistant: Json | undefined;
  private turnResults: Json[] = [];
  private turnOpen = false;
  /** The model of the call being answered, its effect, and the tools its calls named. */
  private calling: { readonly effect: string; readonly model: ModelRef } | undefined;
  private readonly tools = new Map<string, string>();
  private readonly summaries = new Set<string>();
  private stopping = false;
  private readonly idle: (() => void)[] = [];
  /** Whether the call being answered summarizes the conversation for a switch of model, and who waits for it to end. */
  private summarizingForSwitch = false;
  private switched: ((failure: string | undefined) => void) | undefined;
  private compacting = false;
  private submitting = false;
  private admission: Promise<void> | undefined;

  constructor(options: PiRpcOptions) {
    this.options = options;
  }

  /** Begins following the main agent. Events before this are history; pi's client hears what happens from now on. */
  async start(): Promise<void> {
    await this.followFrom(0);
    // Until it has caught up, what was before is not news: wait for it, so the first command sees the session as it is.
    while (!this.caughtUp) await new Promise((resolve) => setTimeout(resolve, 5));
  }

  private async followFrom(from: number): Promise<void> {
    const followed = await this.options.channel.follow('main', from, {
      frame: (frame) => this.frame(frame),
      ended: (error) => {
        if (error === undefined) return;
        // A reader too slow for the session is ended by the service (21.4); following again from where it stopped loses nothing.
        this.options.observe.warn(`the pi dialect's follow ended: ${error.kind} ${error.detail}; following again`);
        void this.followFrom(this.events.length);
      },
    });
    if (!followed.ok) throw new Error(`the main conversation could not be followed: ${followed.error.detail}`);
  }

  private async frame(frame: client.Frame): Promise<void> {
    switch (frame.kind) {
      case 'CaughtUp':
        if (!this.caughtUp) {
          this.caughtUp = true;
          this.running = !this.atRestAfterHistory();
        }
        return;
      case 'Delta':
        if (!this.caughtUp || this.calling === undefined || this.summaries.has(this.calling.effect)) return;
        await this.options.write({ type: 'message_update', usage: piUsage({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, this.calling.model), assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: frame.text } });
        return;
      case 'Fault':
        // Logged as an error by the session, which standard error shows (31).
        return;
      case 'Event': {
        if (frame.event.kind !== 'Agent') return;
        const event = frame.event.event;
        if (event.seq < this.events.length) return;
        this.events.push(event);
        this.remember(event);
        if (this.caughtUp) await this.live(event);
        return;
      }
    }
  }

  /** Whether the log, as it stood when followed, ends with a turn under way: a message after the last stop. */
  private atRestAfterHistory(): boolean {
    const stopped = this.events.findLastIndex((event) => event.kind === 'stopped');
    return !this.events.slice(stopped + 1).some((event) => event.kind === 'user_message');
  }

  private remember(event: AgentEvent): void {
    if (event.kind === 'model_call') {
      this.compacting = event.purpose === 'Summary';
      if (event.purpose !== 'Turn') this.summaries.add(event.effect);
      if (event.purpose !== 'Turn' && event.switchTo.kind === 'SwitchTo') this.summarizingForSwitch = true;
      this.calling = { effect: event.effect, model: event.model };
    }
    if (event.kind === 'assistant_message' || event.kind === 'stopped') this.compacting = false;
    // A switch's summary that ended before this process followed the session is history, not a switch waited for.
    if (event.kind === 'stopped' && !this.caughtUp) this.summarizingForSwitch = false;
    if (event.kind === 'assistant_message') for (const part of event.message.parts) if (part.kind === 'ToolUse') this.tools.set(part.call, part.name);
  }

  private async emit(record: Json): Promise<void> {
    await this.options.write(record);
  }

  private async endTurn(): Promise<void> {
    if (!this.turnOpen) return;
    this.turnOpen = false;
    await this.emit({ type: 'turn_end', message: this.turnAssistant ?? null, toolResults: this.turnResults });
    this.turnAssistant = undefined;
    this.turnResults = [];
  }

  private async dequeued(text: string, priority: string): Promise<void> {
    const queue = priority === 'Later' ? this.followUp : this.steering;
    const index = queue.indexOf(text);
    if (index < 0) return;
    queue.splice(index, 1);
    await this.emit({ type: 'queue_update', steering: [...this.steering], followUp: [...this.followUp] });
  }

  /** One event as pi's events, in the order pi gives them. */
  private async live(event: AgentEvent): Promise<void> {
    switch (event.kind) {
      case 'hook_call':
        if (event.hook.point === 'UserPromptSubmit' && !this.running) this.submitting = true;
        return;
      case 'hook_verdict': {
        if (event.hook.point !== 'UserPromptSubmit' || judgeHookAnswer(event.hook.point, event.answer).kind === 'Pass') return;
        // A refused message will have no user_message event to remove it from the queue.
        const call = this.events.findLast((prior) => prior.kind === 'hook_call' && prior.effect === event.effect);
        if (call?.kind === 'hook_call' && call.site.kind === 'Aside' && call.site.then.kind === 'Deliver') {
          await this.dequeued(call.site.then.text, call.site.then.priority);
        }
        return;
      }
      case 'user_message': {
        this.submitting = false;
        const message = piUser(event.text, event.at);
        if (!this.running) {
          this.running = true;
          this.runMessages = [];
          await this.emit({ type: 'agent_start' });
          await this.emit({ type: 'turn_start' });
          this.turnOpen = true;
        }
        await this.dequeued(event.text, event.priority);
        this.runMessages.push(message);
        await this.emit({ type: 'message_start', message });
        await this.emit({ type: 'message_end', message });
        return;
      }
      case 'model_call':
        if (event.purpose !== 'Turn') return;
        // A turn is one assistant response and the tool calls it makes: the next call begins the next turn.
        if (this.turnAssistant !== undefined) {
          await this.endTurn();
          await this.emit({ type: 'turn_start' });
          this.turnOpen = true;
        }
        await this.emit({
          type: 'message_start',
          message: { role: 'assistant', content: [], api: piApi(event.model), provider: event.model.provider, model: event.model.model, usage: piUsage({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, event.model), stopReason: 'pending', timestamp: event.at },
        });
        return;
      case 'assistant_message': {
        if (this.summaries.has(event.effect) || this.calling === undefined) return;
        const message = piAssistant(event.message, this.calling.model, event.at);
        this.turnAssistant = message;
        this.runMessages.push(message);
        await this.emit({ type: 'message_end', message });
        return;
      }
      case 'tool_call':
        if (event.ref.kind !== 'Model') return;
        await this.emit({ type: 'tool_execution_start', toolCallId: event.ref.call, toolName: event.invocation.tool, args: this.argumentsOf(event.ref.call) });
        return;
      case 'policy_denied':
      case 'tool_outcome_unknown':
      case 'tool_result': {
        const result = modelToolResult(event);
        if (result === undefined) return;
        const name = this.tools.get(result.call) ?? 'unknown';
        const failed = result.status === 'Error';
        const message = piToolResult(result.call, name, result.content, failed, event.at);
        const content = isBag(message) ? message['content'] : [];
        await this.emit({ type: 'tool_execution_end', toolCallId: result.call, toolName: name, result: { content: content as Json, details: {} }, isError: failed });
        this.turnResults.push(message);
        this.runMessages.push(message);
        await this.emit({ type: 'message_start', message });
        await this.emit({ type: 'message_end', message });
        return;
      }
      case 'stopped': {
        if (this.summarizingForSwitch && !this.running) {
          // The summary a switch of model makes between turns has a stop of its own: it is no run of pi's.
          this.summarizingForSwitch = false;
          const reason = event.reason;
          const failure = reason.kind === 'Completed' ? undefined : 'detail' in reason ? reason.detail : reason.kind;
          this.switched?.(failure);
          return;
        }
        await this.endTurn();
        this.running = false;
        this.submitting = false;
        // A terminal stop rejects all pending inputs, so no user_message can consume them.
        if (!canResumeAfter(event.reason) && (this.steering.length || this.followUp.length)) {
          this.steering.length = 0;
          this.followUp.length = 0;
          await this.emit({ type: 'queue_update', steering: [], followUp: [] });
        }
        await this.emit({ type: 'agent_end', messages: this.runMessages, willRetry: false });
        this.runMessages = [];
        // A follow-up waiting for this stop starts the next run at once: pi settles only when none is left.
        if (this.followUp.length === 0) {
          await this.emit({ type: 'agent_settled', aborted: event.reason.kind === 'UserStopped' || event.reason.kind === 'Cancelled' });
          this.stopping = false;
          for (const wake of this.idle.splice(0)) wake();
        }
        return;
      }
      case 'error':
        // A session that has ended takes no switch: the core says so here, and no summary follows.
        if (event.error.kind === 'UnexpectedMessage' && event.error.message === 'ModelChanged') this.switched?.(event.error.detail);
        return;
      default:
        return;
    }
  }

  /** The arguments the model gave a call, from the assistant message that made it. */
  private argumentsOf(call: string): Json {
    for (let index = this.events.length - 1; index >= 0; index--) {
      const event = this.events[index];
      if (event?.kind !== 'assistant_message') continue;
      for (const part of event.message.parts) if (part.kind === 'ToolUse' && part.call === call) return piArguments(part.args);
    }
    return {};
  }

  /** Takes one line from the client, and answers it. */
  receive(line: string): Promise<void> {
    const decoded = readJson(line);
    if (!decoded.ok) {
      const error = decoded.error.expected === 'JSON text' ? 'the line is not JSON' : decoded.error.expected;
      this.options.observe.warn(`a line from the pi client was refused: ${error}`);
      return this.options.write({ type: 'response', command: 'parse', success: false, error });
    }
    const command = decoded.value;
    if (!isBag(command) || typeof command['type'] !== 'string') {
      this.options.observe.warn('a message from the pi client is not a command');
      return this.options.write({ type: 'response', command: 'parse', success: false, error: 'a command is a JSON object with a string "type"' });
    }
    const type = command['type'];
    const id = typeof command['id'] === 'string' ? { id: command['id'] } : {};
    const span = this.options.observe.start(`pi ${type}`, 'Server', [['rpc.method', type]]);
    this.options.observe.count('fwa.server.requests', '{request}', 1, [['rpc.method', type]]);
    return this.answer(type, command, span).then(
      async (data) => {
        span.end({ kind: 'Ok' });
        await this.options.write({ ...id, type: 'response', command: type, success: true, ...(data === undefined ? {} : { data }) });
      },
      async (cause: unknown) => {
        if (!(cause instanceof Refusal)) this.options.observe.error(`the pi command ${type} failed: ${cause instanceof Error ? (cause.stack ?? cause.message) : String(cause)}`);
        const error = cause instanceof Error ? cause.message : String(cause);
        span.end({ kind: 'Error', message: error });
        await this.options.write({ ...id, type: 'response', command: type, success: false, error });
      },
    );
  }

  private async ask(make: Parameters<LocalChannel['ask']>[0]): Promise<client.ChannelAnswer> {
    const answer = await this.options.channel.ask(make);
    if (!answer.ok) refuse(answer.error.detail);
    return answer.value;
  }

  private async models(): Promise<client.ModelChoices> {
    const answer = await this.ask((id) => ({ kind: 'Models', id }));
    if (answer.kind !== 'Models') throw new Error(`Models was answered ${answer.kind}`);
    return answer.models;
  }

  /**
   * After a turn, a switch summarizes the conversation for the new model, a model call with a stop of its own: the
   * command is answered once that has ended, so a prompt that follows it goes to the new model, as in pi.
   */
  private async changeModel(model: ModelRef): Promise<Json> {
    if (this.switched || this.summarizingForSwitch) refuse('a model switch is already in progress');
    const summarizes = this.events.some((event) => event.kind === 'stopped');
    // Waited for from before the switch is asked for: the summary can end before the answer is read.
    const switched = summarizes ? new Promise<string | undefined>((resolve) => { this.switched = resolve; }) : Promise.resolve();
    try {
      // Named as provider/model: pi names a model with its provider, and a bare name could be another provider's too.
      const answer = await this.ask((id) => ({ kind: 'ChangeModel', id, model: `${model.provider}/${model.model}` }));
      if (answer.kind !== 'ModelChanging') throw new Error(`ChangeModel was answered ${answer.kind}`);
      const failure = await switched;
      if (failure !== undefined) refuse('could not change the model: ' + failure);
      return piModel(answer.model);
    } finally {
      this.switched = undefined;
    }
  }

  /** Sends a message, as a prompt template when it names one (pi expands `/template` the same way). */
  private async send(message: string, images: readonly Uint8Array[], priority: 'Next' | 'Later', span: OpenSpan, queue: string[] | undefined): Promise<void> {
    const trace = some(formatTraceparent(span.context));
    if (this.switched || this.summarizingForSwitch) refuse('a model switch is already in progress');
    const before = this.events.length;
    let text: string;
    if (message.startsWith('/') && !message.startsWith('//')) {
      if (images.length > 0) refuse('a prompt template takes no images');
      const answer = await this.ask((id) => ({ kind: 'Command', id, request: { line: message, priority, trace } }));
      if (answer.kind !== 'CommandSent') throw new Error(`Command was answered ${answer.kind}`);
      text = answer.sent.text;
    } else {
      text = message.startsWith('//') ? message.slice(1) : message;
      const answer = await this.ask((id) => ({ kind: 'Send', id, request: { text, images, priority, trace } }));
      if (answer.kind !== 'Sent') throw new Error(`Send was answered ${answer.kind}`);
    }
    // A follow frame can beat the acknowledgement of the command that produced it.
    if (!queue || this.events.slice(before).some((event) =>
      (event.kind === 'user_message' && event.priority === priority && event.text === text) ||
      (event.kind === 'stopped' && !canResumeAfter(event.reason)))) return;
    queue.push(text);
    await this.emit({ type: 'queue_update', steering: [...this.steering], followUp: [...this.followUp] });
  }

  private async begin(message: string, images: readonly Uint8Array[], priority: 'Next' | 'Later', span: OpenSpan): Promise<void> {
    this.submitting = true;
    const admission = this.send(message, images, priority, span, undefined);
    this.admission = admission;
    try {
      await admission;
    } catch (cause) {
      this.submitting = false;
      throw cause;
    } finally {
      if (this.admission === admission) this.admission = undefined;
    }
  }

  private async answer(type: string, command: Bag, span: OpenSpan): Promise<Json | undefined> {
    const refused = PI_REFUSED[type];
    if (refused !== undefined) refuse(`${type} is not taken by fwa: ${refused}`);
    switch (type) {
      case 'prompt': {
        const message = textField(command, 'message');
        const images = imagesOf(command);
        const behaviour = command['streamingBehavior'];
        if (behaviour !== undefined && behaviour !== 'steer' && behaviour !== 'followUp') refuse('"streamingBehavior" must be "steer" or "followUp"');
        if (!this.running && !this.submitting) {
          await this.begin(message, images, 'Next', span);
          return { disposition: 'started' };
        }
        if (behaviour === undefined) refuse('the agent is running: give "streamingBehavior" as "steer" or "followUp" to queue the message');
        await this.send(message, images, behaviour === 'steer' ? 'Next' : 'Later', span, behaviour === 'steer' ? this.steering : this.followUp);
        return { disposition: 'queued' };
      }
      case 'steer':
      case 'follow_up': {
        const message = textField(command, 'message');
        // At rest there is no turn to steer or to wait for: the message starts one, as pi's queue would deliver it at once.
        const priority = type === 'steer' ? 'Next' : 'Later';
        if (!this.running && !this.submitting) await this.begin(message, imagesOf(command), priority, span);
        else await this.send(message, imagesOf(command), priority, span, type === 'steer' ? this.steering : this.followUp);
        return { disposition: 'queued' };
      }
      case 'abort': {
        // A prompt template can still be expanding. Wait for admission before stopping it.
        if (this.admission) await this.admission.catch(() => undefined);
        if (!this.running && !this.submitting && !this.stopping) return undefined;
        if (!this.stopping) {
          this.stopping = true;
          const answer = await this.ask((id) => ({ kind: 'Stop', id }));
          if (answer.kind !== 'Stopping') throw new Error(`Stop was answered ${answer.kind}`);
        }
        // pi answers once the session is idle.
        // The stop event may have settled this run while the Stop answer was in flight.
        if (this.stopping) await new Promise<void>((resolve) => this.idle.push(resolve));
        return undefined;
      }
      case 'get_state': {
        const { current } = await this.models();
        return {
          model: piModel(current),
          thinkingLevel: thinkingLevel(current),
          isStreaming: this.running || this.submitting,
          isCompacting: this.compacting,
          steeringMode: 'all',
          followUpMode: 'one-at-a-time',
          sessionId: this.options.sessionId,
          ...(this.options.sessionName === undefined ? {} : { sessionName: this.options.sessionName }),
          autoCompactionEnabled: true,
          messageCount: piMessages(this.events).length,
          pendingMessageCount: this.steering.length + this.followUp.length,
        };
      }
      case 'get_messages':
        return { messages: [...piMessages(this.events)] };
      case 'get_last_assistant_text': {
        const last = piMessages(this.events)
          .filter((message) => isBag(message) && message['role'] === 'assistant')
          .map((message) => (isBag(message) && Array.isArray(message['content']) ? message['content'] : []))
          .map((content) => content.flatMap((part: unknown) => (isBag(part) && part['type'] === 'text' && typeof part['text'] === 'string' ? [part['text']] : [])).join(''))
          .filter((text) => text !== '')
          .at(-1);
        return { text: last ?? null };
      }
      case 'get_available_models':
        return { models: (await this.models()).choices.map(piModel) };
      case 'set_model': {
        const provider = textField(command, 'provider');
        const modelId = textField(command, 'modelId');
        const choices = await this.models();
        const chosen = choices.choices.find((choice) => choice.provider === provider && choice.model === modelId);
        if (chosen === undefined) {
          // The choices do not change while the session is open, so the session refuses it too, and says why:
          // no role names the model, or the main agent's role may not reach its provider.
          await this.ask((id) => ({ kind: 'ChangeModel', id, model: `${provider}/${modelId}` }));
          refuse(`the configuration offers no model "${modelId}" for provider ${provider}; get_available_models lists those it offers`);
        }
        return this.changeModel(chosen);
      }
      case 'cycle_model': {
        const choices = await this.models();
        if (choices.choices.length < 2) return null;
        const at = choices.choices.findIndex((choice) => choice.provider === choices.current.provider && choice.model === choices.current.model);
        const next = choices.choices[(at + 1) % choices.choices.length];
        if (next === undefined) return null;
        const model = await this.changeModel(next);
        return { model, thinkingLevel: thinkingLevel(next), isScoped: false };
      }
      case 'get_available_thinking_levels': {
        // The one level there is: the configured model's. Another is another configured model (set_model).
        const { current } = await this.models();
        return { levels: [thinkingLevel(current)] };
      }
      case 'get_session_stats': {
        const messages: readonly Bag[] = piMessages(this.events).flatMap((message) => (isBag(message) ? [message] : []));
        const usage = this.events.flatMap((event) => (event.kind === 'assistant_message' && !this.summaries.has(event.effect) ? [event.message.usage] : []));
        const tokens = usage.reduce((sum, used) => ({ input: sum.input + used.input, output: sum.output + used.output, cacheRead: sum.cacheRead + used.cacheRead, cacheWrite: sum.cacheWrite + used.cacheWrite }), { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
        const cost = messages.reduce<number>((sum, message) => {
          const used = message['usage'];
          const spent = isBag(used) && isBag(used['cost']) ? used['cost']['total'] : 0;
          return sum + (typeof spent === 'number' ? spent : 0);
        }, 0);
        const role = (name: string): number => messages.filter((message) => message['role'] === name).length;
        const toolCalls = messages.reduce<number>((sum, message) => sum + (Array.isArray(message['content']) ? message['content'].filter((part: unknown) => isBag(part) && part['type'] === 'toolCall').length : 0), 0);
        return {
          sessionId: this.options.sessionId,
          userMessages: role('user'),
          assistantMessages: role('assistant'),
          toolCalls,
          toolResults: role('toolResult'),
          totalMessages: messages.length,
          tokens: { ...tokens, total: tokens.input + tokens.output + tokens.cacheRead + tokens.cacheWrite },
          cost,
        };
      }
      case 'get_commands': {
        const answer = await this.ask((id) => ({ kind: 'Commands', id }));
        if (answer.kind !== 'Commands') throw new Error(`Commands was answered ${answer.kind}`);
        const directory = answer.list.directory.kind === 'Some' ? answer.list.directory.value : '';
        return {
          commands: answer.list.commands.flatMap((entry) =>
            entry.kind === 'Usable' ? [{ name: entry.name, description: entry.description, source: 'prompt', sourceInfo: { path: `${directory}/${entry.name}.md`, source: 'local', scope: 'project', origin: 'top-level' } }] : [],
          ),
        };
      }
      default:
        refuse(`there is no command "${type}"`);
    }
  }

  /** The client has gone: the follow ends. */
  close(): void {
    this.options.channel.close();
  }
}
