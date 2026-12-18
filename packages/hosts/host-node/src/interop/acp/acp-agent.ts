// `fwa acp`: an fwa session as an agent of the Agent Client Protocol (ACP,
// agentclientprotocol.com, protocol version 1), for an editor that starts it
// and speaks JSON-RPC on its standard input and output.
//
// Each ACP session is an fwa session: a directory, named by the session's id,
// in the directory of sessions `--dir` gives. A prompt is a user message sent
// through the client protocol (`LocalChannel`), and what the editor is shown
// comes from following the main agent's conversation, as every client's does.
//
// What this agent never does, by design (DESIGN 29.5): it asks the editor for
// nothing. It sends no `session/request_permission`, because what the agent
// may do is its configured grants, which an editor's click does not widen.
// It does not read or write the editor's files or run its terminals (`fs/*`,
// `terminal/*`), because the agent works in its own sandbox and workspace,
// whatever the editor offers in `clientCapabilities`. It takes no MCP servers
// from the editor: the tools are the configuration's. Methods it does not
// take are answered with "method not found" and the reason (`ACP_REFUSED`).

import { formatTraceparent, modelToolResult, some } from '@fwa/core';
import type { AgentEvent, StopCause } from '@fwa/core';
import type { client } from '@fwa/codec';
import { MAIN_AGENT } from '@fwa/runtime';
import type { ClientService, Observer, OpenSpan } from '@fwa/runtime';
import { promptEnd, promptMessage, toolKind, toolTitle } from './acp-content.ts';
import type { PromptEnd } from './acp-content.ts';
import { errorLine, INTERNAL_ERROR, INVALID_PARAMS, INVALID_REQUEST, METHOD_NOT_FOUND, notificationLine, readMessage, RESOURCE_NOT_FOUND, resultLine } from './json-rpc.ts';
import type { Params, RequestId } from './json-rpc.ts';
import { LocalChannel } from '../local-channel.ts';
import { argumentsJson, payloadText } from '../payload-json.ts';
import type { Json } from '../payload-json.ts';
import type { NodeSession } from '../../session/open-session.ts';

export const ACP_PROTOCOL_VERSION = 1;

/** The methods this agent does not take, each with why: the message of the "method not found" answer. */
export const ACP_REFUSED: Readonly<Record<string, string>> = {
  authenticate: 'there is nothing to authenticate: the editor started this process, and the model keys are the egress proxy\'s, named in the configuration (authMethods is empty)',
  logout: 'there is no login: the editor started this process (authMethods is empty)',
  'session/set_mode': 'an fwa session has no modes: what the agent may do is its configured grants, which a client does not change',
  'session/set_config_option': 'the session\'s settings are its configuration, which a client does not change',
  'session/set_model': 'the model is switched by the user with fwa chat (/model) or fwa rpc (ChangeModel), to one the configuration names',
  'session/list': 'the sessions are listed with fwa sessions list --dir <directory of sessions>',
  'session/resume': 'session/load opens a session and replays its conversation',
  'session/close': 'a session has no close: it stays open until this process ends, and resumes where it was when opened again',
  'session/delete': 'a session is a directory the user removes; a client does not delete it',
  'session/fork': 'a session is forked whole with fwa sessions fork <name> <new name>, while it is not open',
};

/** A session behind the client protocol's service. */
export interface AcpOpened {
  readonly opened: NodeSession;
  readonly service: ClientService;
}

export interface AcpAgentOptions {
  /** Writes one line of the protocol to standard output. */
  readonly write: (line: string) => Promise<void>;
  readonly observe: Observer;
  /** Opens the session of this name in the directory of sessions, making it when it is not there. */
  readonly open: (name: string) => Promise<AcpOpened>;
  /** Whether the directory of sessions has a session of this name. */
  readonly exists: (name: string) => boolean;
  /** Whether a name can name a session (`sessionNameProblem`), and if not, why. */
  readonly nameProblem: (name: string) => string | undefined;
  /** A name for a new session, which no session has. */
  readonly newName: () => string;
  /** This build's version, for `agentInfo`. */
  readonly version: string;
  /** Told when the service fails while answering: the process ends, as a server's channel does. */
  readonly failed: (cause: unknown) => void;
}

/** A failure that is the client's to hear: an error answer with this code. */
class AcpError extends Error {
  readonly code: number;
  constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }
}

function fail(code: number, message: string): never {
  throw new AcpError(code, message);
}

/** The prompt under way in a session: there is at most one (ACP sends the next after this one is answered). */
interface Prompting {
  /** Where the log stood when it was sent: its message is at or after this. */
  readonly baseline: number;
  /** The prompt can be stopped once its first submit hook or its user message is logged. */
  begun: boolean;
  cancelled: boolean;
  stopping: boolean;
  /** How the last reply of its turn stopped, for `refusal` and `max_tokens`. */
  lastStop: StopCause | undefined;
  readonly done: (end: PromptEnd) => void;
}

/**
 * What the editor is shown of one conversation: ACP's session updates for its
 * events, in order. The text of a reply streams as it comes; a reply that did
 * not stream (a scripted model, a replay) is sent whole when it is in the log.
 */
class Conversation {
  /** The model calls of the conversation itself, by effect: a summary the core asked for is not shown. */
  private readonly turnCalls = new Set<string>();
  private readonly streamed = new Set<string>();
  private calling: string | undefined;

  /** The updates for one event. `replay` is a conversation being shown again (`session/load`), when the user's own messages are shown too. */
  updates(event: AgentEvent, replay: boolean): Json[] {
    switch (event.kind) {
      case 'user_message':
        // Live, the editor shows the prompt it sent; replayed, it is told what the user said.
        return replay ? [{ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: event.text } }] : [];
      case 'model_call':
        if (event.purpose === 'Turn') {
          this.turnCalls.add(event.effect);
          this.calling = event.effect;
        } else {
          this.calling = undefined;
        }
        return [];
      case 'assistant_message': {
        if (!this.turnCalls.has(event.effect)) return [];
        const updates: Json[] = [];
        if (!this.streamed.has(event.effect)) {
          for (const part of event.message.parts) if (part.kind === 'Text' && part.text !== '') updates.push({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: part.text } });
        }
        // Announced when the model asks: a call the hooks or the grants refuse still has its result shown against it.
        for (const part of event.message.parts) {
          if (part.kind === 'ToolUse') updates.push({ sessionUpdate: 'tool_call', toolCallId: part.call, title: toolTitle(part.invocation), kind: toolKind(part.invocation), status: 'pending', rawInput: argumentsJson(part.args) });
        }
        return updates;
      }
      case 'tool_call':
        return event.ref.kind === 'Model' ? [{ sessionUpdate: 'tool_call_update', toolCallId: event.ref.call, status: 'in_progress' }] : [];
      case 'policy_denied':
      case 'tool_outcome_unknown':
      case 'tool_result': {
        const result = modelToolResult(event);
        if (result === undefined) return [];
        return [
          {
            sessionUpdate: 'tool_call_update',
            toolCallId: result.call,
            status: result.status === 'Error' ? 'failed' : 'completed',
            content: [{ type: 'content', content: { type: 'text', text: payloadText(result.content) } }],
          },
        ];
      }
      default:
        return [];
    }
  }

  /** The update for streamed text, which belongs to the model call under way. */
  delta(text: string): Json[] {
    if (this.calling === undefined || !this.turnCalls.has(this.calling)) return [];
    this.streamed.add(this.calling);
    return [{ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } }];
  }
}

/** One open session, as the editor knows it. */
class AcpSession {
  readonly id: string;
  readonly opened: NodeSession;
  readonly channel: LocalChannel;
  /** The main agent's log, as followed. */
  readonly events: AgentEvent[] = [];
  private conversation = new Conversation();
  private caughtUp = false;
  private readonly waitingForCatchUp: (() => void)[] = [];
  prompting: Prompting | undefined;
  private readonly agent: AcpAgent;

  constructor(agent: AcpAgent, id: string, opened: AcpOpened, failed: (cause: unknown) => void) {
    this.agent = agent;
    this.id = id;
    this.opened = opened.opened;
    this.channel = new LocalChannel(opened.service, failed);
  }

  /** Follows the main agent from the start; what was before is shown to the editor as a replay. Resolves once caught up. */
  async follow(from: number): Promise<void> {
    const followed = await this.channel.follow(MAIN_AGENT, from, {
      frame: (frame) => this.frame(frame),
      ended: (error) => {
        if (error === undefined) return;
        // A reader too slow for the session is ended by the service (21.4); following again from where it stopped loses nothing.
        this.agent.observe.warn(`the acp follow of session ${this.id} ended: ${error.kind} ${error.detail}; following again`);
        void this.follow(this.events.length);
      },
    });
    if (!followed.ok) throw new Error(`the main conversation of session ${this.id} could not be followed: ${followed.error.detail}`);
    if (!this.caughtUp) await new Promise<void>((resolve) => this.waitingForCatchUp.push(resolve));
  }

  private async frame(frame: client.Frame): Promise<void> {
    switch (frame.kind) {
      case 'CaughtUp':
        if (this.caughtUp) return;
        this.caughtUp = true;
        for (const wake of this.waitingForCatchUp.splice(0)) wake();
        return;
      case 'Delta':
        if (this.caughtUp) await this.agent.update(this.id, this.conversation.delta(frame.text));
        return;
      case 'Fault':
        // Logged as an error by the session, which standard error shows (31).
        return;
      case 'Event': {
        if (frame.event.kind !== 'Agent') return;
        const event = frame.event.event;
        if (event.seq < this.events.length) return;
        this.events.push(event);
        await this.agent.update(this.id, this.conversation.updates(event, !this.caughtUp));
        await this.track(event);
        return;
      }
    }
  }

  /** What the prompt under way learns from an event: that its turn has begun, how its replies stopped, and that it has ended. */
  private async track(event: AgentEvent): Promise<void> {
    const prompting = this.prompting;
    // Sent at rest, so every event from where the log stood then is the prompt's.
    if (prompting === undefined || event.seq < prompting.baseline) return;
    if (!prompting.begun && (event.kind === 'user_message' || (event.kind === 'hook_call' && event.hook.point === 'UserPromptSubmit'))) {
      prompting.begun = true;
      // A cancel that came before the turn began is carried out now that there is a turn to stop.
      if (prompting.cancelled) await this.stop(prompting);
      return;
    }
    if (event.kind === 'error' && event.error.kind === 'UnexpectedMessage' && event.error.message === 'UserMessage' && !prompting.begun) {
      // A session that has ended for good (a session bound, a failed hook) takes no more messages: no turn will start.
      this.prompting = undefined;
      prompting.done({ kind: 'Failed', message: `the session took no message: ${event.error.detail}` });
      return;
    }
    if (event.kind === 'assistant_message') prompting.lastStop = event.message.stop;
    // A message its hooks refused ends, without being in the log, the turn it would have opened: that stop is the prompt's too.
    if (event.kind === 'stopped') {
      this.prompting = undefined;
      prompting.done(promptEnd(event.reason, prompting.lastStop, prompting.cancelled));
    }
  }

  /** Asks the session to stop the prompt's turn, once. */
  async stop(prompting: Prompting): Promise<void> {
    if (prompting.stopping || !prompting.begun) return;
    prompting.stopping = true;
    const answer = await this.channel.ask((id) => ({ kind: 'Stop', id }));
    if (!answer.ok) this.agent.observe.warn(`session ${this.id} refused to stop: ${answer.error.detail}`);
  }

  /** Shows the whole conversation again, as `session/load` of a session this process has open does. */
  async replay(): Promise<void> {
    const shown = new Conversation();
    for (const event of this.events) await this.agent.update(this.id, shown.updates(event, true));
  }

  /** Whether the main agent has no turn running and no hook still answering for the last one. */
  atRest(): boolean {
    const state = this.opened.session.stateOf(MAIN_AGENT);
    return (state.phase.kind === 'Idle' || state.phase.kind === 'Stopped') && state.asides.length === 0;
  }
}

function stringParam(params: Params, name: string): string {
  const value = params[name];
  if (typeof value !== 'string') fail(INVALID_PARAMS, `"${name}" must be a string`);
  return value;
}

export class AcpAgent {
  private readonly options: AcpAgentOptions;
  private readonly sessions = new Map<string, AcpSession>();
  /** Sessions being opened, so that two loads of one session open it once. */
  private readonly opening = new Map<string, Promise<AcpSession>>();
  private initialized = false;

  constructor(options: AcpAgentOptions) {
    this.options = options;
  }

  get observe(): Observer {
    return this.options.observe;
  }

  /** The sessions this process has open. */
  open(): readonly NodeSession[] {
    return [...this.sessions.values()].map((session) => session.opened);
  }

  /** Sends session updates to the editor, in order. */
  async update(sessionId: string, updates: readonly Json[]): Promise<void> {
    for (const update of updates) await this.options.write(notificationLine('session/update', { sessionId, update }));
  }

  /** Takes one line from the editor. Answers are written as they are ready, which need not be the order asked. */
  receive(line: string): Promise<void> | void {
    const message = readMessage(line);
    switch (message.kind) {
      case 'Invalid':
        this.options.observe.warn(`a line from the acp client was refused: ${message.message}`);
        return this.options.write(errorLine(message.id, message.code, message.message));
      case 'Response':
        // This agent asks the editor nothing, so there is nothing an answer could be for.
        this.options.observe.warn(`the acp client answered request ${String(message.id)}, which this agent never made`);
        return;
      case 'Notification':
        this.notified(message.method, message.params);
        return;
      case 'Request':
        return this.request(message.id, message.method, message.params);
    }
  }

  private notified(method: string, params: Params): void {
    this.options.observe.count('fwa.server.requests', '{request}', 1, [['rpc.method', method]]);
    if (method !== 'session/cancel') {
      // A notification has no answer to carry a refusal; it is noted, and nothing is done.
      this.options.observe.warn(`the acp notification ${method} is not taken`);
      return;
    }
    const span = this.options.observe.start('acp session/cancel', 'Server', [['rpc.method', method]]);
    const sessionId = params['sessionId'];
    const session = typeof sessionId === 'string' ? this.sessions.get(sessionId) : undefined;
    const prompting = session?.prompting;
    if (session === undefined || prompting === undefined) {
      span.end({ kind: 'Ok' });
      return;
    }
    prompting.cancelled = true;
    session.stop(prompting).then(
      () => span.end({ kind: 'Ok' }),
      (cause: unknown) => span.end({ kind: 'Error', message: cause instanceof Error ? cause.message : String(cause) }),
    );
  }

  private request(id: RequestId, method: string, params: Params): Promise<void> {
    this.options.observe.count('fwa.server.requests', '{request}', 1, [['rpc.method', method]]);
    const span = this.options.observe.start(`acp ${method}`, 'Server', [['rpc.method', method], ['rpc.request.id', String(id)]]);
    return this.answer(method, params, span).then(
      async (result) => {
        span.end({ kind: 'Ok' });
        await this.options.write(resultLine(id, result));
      },
      async (cause: unknown) => {
        const known = cause instanceof AcpError;
        if (!known) this.options.observe.error(`the acp method ${method} failed: ${cause instanceof Error ? (cause.stack ?? cause.message) : String(cause)}`);
        const message = cause instanceof Error ? cause.message : String(cause);
        span.end({ kind: 'Error', message });
        await this.options.write(errorLine(id, known ? cause.code : INTERNAL_ERROR, message));
      },
    );
  }

  private async answer(method: string, params: Params, span: OpenSpan): Promise<Json> {
    const refused = ACP_REFUSED[method];
    if (refused !== undefined) fail(METHOD_NOT_FOUND, `${method} is not taken by fwa: ${refused}`);
    if (method === 'initialize') return this.initialize(params);
    if (!this.initialized) fail(INVALID_REQUEST, `${method} before initialize: the client sends initialize first`);
    switch (method) {
      case 'session/new':
        return this.newSession(params);
      case 'session/load':
        return this.loadSession(params);
      case 'session/prompt':
        return this.prompt(params, span);
      default:
        fail(METHOD_NOT_FOUND, `there is no method "${method}"`);
    }
  }

  private initialize(params: Params): Json {
    const version = params['protocolVersion'];
    if (typeof version !== 'number' || !Number.isInteger(version) || version < 0) fail(INVALID_PARAMS, '"protocolVersion" must be a whole number');
    this.initialized = true;
    // The client's capabilities (its files, its terminal) are not asked for: this agent uses neither, whatever it offers.
    return {
      protocolVersion: ACP_PROTOCOL_VERSION,
      agentCapabilities: {
        loadSession: true,
        promptCapabilities: { image: true, audio: false, embeddedContext: true },
        mcpCapabilities: { http: false, sse: false },
      },
      authMethods: [],
      agentInfo: { name: 'fwa', title: 'fun-with-agents', version: this.options.version },
    };
  }

  /** What `session/new` and `session/load` both check: an absolute `cwd`, and nothing that would add to what the agent may do. */
  private checkSetup(params: Params): void {
    const cwd = stringParam(params, 'cwd');
    if (!cwd.startsWith('/') && !/^[A-Za-z]:[\\/]/.test(cwd)) fail(INVALID_PARAMS, `"cwd" must be an absolute path; it is "${cwd}"`);
    const servers = params['mcpServers'];
    if (servers !== undefined && !Array.isArray(servers)) fail(INVALID_PARAMS, '"mcpServers" must be a list');
    if (Array.isArray(servers) && servers.length > 0) {
      fail(INVALID_PARAMS, 'an fwa session takes no MCP servers from the editor: its tools are the configuration\'s, and a client does not add to them; send "mcpServers": []');
    }
    const directories = params['additionalDirectories'];
    if (directories !== undefined && !Array.isArray(directories)) fail(INVALID_PARAMS, '"additionalDirectories" must be a list');
    if (Array.isArray(directories) && directories.length > 0) {
      fail(INVALID_PARAMS, 'an fwa session works in its own workspace and is given no directories of the editor\'s; leave "additionalDirectories" out');
    }
    const system = params['systemPrompt'];
    if (system !== undefined && system !== null) fail(INVALID_PARAMS, 'the system prompt is the configuration\'s; leave "systemPrompt" out');
  }

  private async opened(name: string): Promise<AcpSession> {
    const open = this.sessions.get(name);
    if (open !== undefined) return open;
    const opening = this.opening.get(name);
    if (opening !== undefined) return opening;
    const made = (async () => {
      const session = new AcpSession(this, name, await this.options.open(name), this.options.failed);
      try {
        await session.follow(0);
      } catch (cause) {
        session.channel.close();
        await session.opened.workspace.terminate();
        throw cause;
      }
      this.sessions.set(name, session);
      return session;
    })();
    this.opening.set(name, made);
    try {
      return await made;
    } finally {
      this.opening.delete(name);
    }
  }

  private async newSession(params: Params): Promise<Json> {
    this.checkSetup(params);
    const name = this.options.newName();
    await this.opened(name);
    return { sessionId: name };
  }

  private async loadSession(params: Params): Promise<Json> {
    this.checkSetup(params);
    const name = stringParam(params, 'sessionId');
    const problem = this.options.nameProblem(name);
    if (problem !== undefined) fail(INVALID_PARAMS, `"sessionId": ${problem}`);
    const open = this.sessions.get(name);
    if (open !== undefined) {
      await open.replay();
      return {};
    }
    if (!this.options.exists(name)) fail(RESOURCE_NOT_FOUND, `there is no session "${name}" in the directory of sessions`);
    // Opening follows from the start: the conversation is replayed as it is read, before this answer.
    await this.opened(name);
    return {};
  }

  private async prompt(params: Params, span: OpenSpan): Promise<Json> {
    const sessionId = stringParam(params, 'sessionId');
    const session = this.sessions.get(sessionId);
    if (session === undefined) fail(RESOURCE_NOT_FOUND, `there is no open session "${sessionId}": make one with session/new or open one with session/load`);
    if (session.prompting !== undefined) fail(INVALID_REQUEST, 'a prompt is under way in this session: wait for its answer, or send session/cancel');
    if (!session.atRest()) fail(INVALID_REQUEST, 'the session is finishing a turn it had under way when it was opened; prompt again once it has stopped');
    const message = promptMessage(params['prompt']);
    if (!message.ok) fail(INVALID_PARAMS, message.error);
    const ended = new Promise<PromptEnd>((done) => {
      session.prompting = { baseline: Number(session.opened.session.stateOf(MAIN_AGENT).seq), begun: false, cancelled: false, stopping: false, lastStop: undefined, done };
    });
    // The turn is under this request's span (OB2).
    const trace = some(formatTraceparent(span.context));
    const answer = await session.channel.ask((id) => ({ kind: 'Send', id, request: { text: message.value.text, images: message.value.images, priority: 'Next', trace } }));
    if (!answer.ok) {
      session.prompting = undefined;
      fail(INVALID_PARAMS, answer.error.detail);
    }
    const end = await ended;
    if (end.kind === 'Failed') fail(INTERNAL_ERROR, end.message);
    return { stopReason: end.stopReason };
  }

  /** Waits until no session has a turn running, so a client that closes its end after a prompt does not cut the turn short. */
  async untilAtRest(): Promise<void> {
    for (;;) {
      if ([...this.sessions.values()].every((session) => session.atRest() && session.prompting === undefined)) return;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }

  /** The client has gone: every follow ends. */
  close(): void {
    for (const session of this.sessions.values()) session.channel.close();
  }
}
