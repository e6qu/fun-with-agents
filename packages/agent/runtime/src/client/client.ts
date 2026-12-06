// The client side of a session on no particular transport (design 21.4, A2,
// A4, G4): the conversation list, the graph, ranges of a conversation, a
// conversation followed live, and an agent's files read. A host puts HTTP, a
// WebSocket or a function call in front of it.
//
// A follower is given events read from the store, never the notice itself: a
// notice only says how far the log now reaches. Whatever order notices arrive
// in, a follower sees every event once, in sequence.

import { ActorId, WorkspacePath, describeFsError, err, none, ok, parseTraceparent } from '@fwa/core';
import type { DirectoryState, FsReply, ModelRef, Option, Result, TraceContext } from '@fwa/core';
import { client } from '@fwa/codec';
import { DIRECTORY, MAIN_AGENT } from '../session/session.ts';
import type { Session, SessionNotice } from '../session/session.ts';
import { listUserCommands, runUserCommand } from '../project/templates.ts';

/** The trace context a message or a command names, which must be a W3C traceparent of version 00 when it names one (OB2). */
function requestTrace(trace: Option<string>): Result<Option<TraceContext>, client.ClientError> {
  if (trace.kind === 'None') return ok(none);
  const parsed = parseTraceparent(trace.value);
  return parsed.kind === 'Some' ? ok(parsed) : err({ kind: 'BadRequest', detail: `"${trace.value}" is not a W3C traceparent of version 00` });
}

/** Hands every notice of a session to whoever is listening at that moment. */
export class NoticeFanout {
  private readonly listeners = new Set<(notice: SessionNotice) => void>();

  readonly publish = (notice: SessionNotice): void => {
    for (const listener of [...this.listeners]) listener(notice);
  };

  subscribe(listener: (notice: SessionNotice) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
}

export type FollowStep =
  | { readonly kind: 'Frame'; readonly frame: client.Frame }
  /** The follow is over: the client closed it, or it was refused for the reason given. */
  | { readonly kind: 'Ended'; readonly error: { readonly kind: 'None' } | { readonly kind: 'Some'; readonly value: client.ClientError } };

/** One conversation followed live. The caller takes a frame when it can send one. */
export interface Following {
  /** The next frame, waiting when there is none yet. */
  readonly next: () => Promise<FollowStep>;
  readonly close: () => void;
}

export interface ClientServiceOptions {
  /**
   * How many frames may wait for one follower. A follower further behind than
   * this is ended; it reattaches from the last sequence number it has (A4).
   */
  readonly followQueueLimit: number;
  /** Which sandbox the session's programs run in, as a client is told it (section 28). */
  readonly sandbox: client.SandboxPlacement;
  /** Where the session's signals are read from (31), as a client is told it: a host that writes them to a console says so, and why. */
  readonly signals: client.SignalSource;
}

type Queued =
  /** The log reaches at least `seq`. */
  | { readonly kind: 'Through'; readonly seq: number }
  | { readonly kind: 'CaughtUp' }
  | { readonly kind: 'Frame'; readonly frame: client.Frame };

function conversationOf(notice: SessionNotice): ActorId {
  return notice.kind === 'DirectoryEvent' ? DIRECTORY : notice.actor;
}

/** A listing or a read the workspace refused, as a client is told it. Any other answer is a fault. */
function refusedRead(reply: FsReply): Result<never, client.ClientError> {
  if (reply.kind !== 'FsFailed') throw new Error(`the workspace answered a read-only request with ${reply.kind}`);
  const error = reply.error;
  // The agent moved to another layer while this was asked: asking again reads the new one.
  if (error.kind === 'NotFound' || error.kind === 'LayerNotFound') return err({ kind: 'NotFound', detail: describeFsError(error) });
  return err({ kind: 'BadRequest', detail: describeFsError(error) });
}

export class ClientService {
  private readonly session: Session;
  private readonly fanout: NoticeFanout;
  private readonly options: ClientServiceOptions;

  constructor(session: Session, fanout: NoticeFanout, options: ClientServiceOptions) {
    if (!Number.isSafeInteger(options.followQueueLimit) || options.followQueueLimit < 1) {
      throw new Error(`followQueueLimit must be a positive whole number, not ${options.followQueueLimit}`);
    }
    this.session = session;
    this.fanout = fanout;
    this.options = options;
  }

  info(): client.SessionInfo {
    return { protocol: client.CLIENT_PROTOCOL_VERSION, identity: this.session.identity(), main: MAIN_AGENT, directory: DIRECTORY, sandbox: this.options.sandbox, images: this.session.imageLimits() };
  }

  conversations(): client.ConversationList {
    return { conversations: this.session.directoryState().conversations };
  }

  graph(): DirectoryState {
    return this.session.directoryState();
  }

  private known(conversation: string): Result<ActorId, client.ClientError> {
    if (!ActorId.is(conversation) || this.session.conversationKind(conversation).kind === 'None') {
      return err({ kind: 'NotFound', detail: `this session has no conversation "${conversation}"` });
    }
    return ok(conversation);
  }

  /** Up to `limit` events of `conversation`, starting at sequence number `from`. */
  page(conversation: string, from: number, limit: number): Result<client.EventPage, client.ClientError> {
    const actor = this.known(conversation);
    if (!actor.ok) return actor;
    if (!Number.isSafeInteger(from) || from < 0) return err({ kind: 'BadRequest', detail: '"from" must be a sequence number: a whole number, 0 or more' });
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > client.MAX_PAGE_EVENTS) {
      return err({ kind: 'BadRequest', detail: `"limit" must be a whole number from 1 to ${client.MAX_PAGE_EVENTS}` });
    }
    const events = this.session.readConversation(actor.value, from, from + limit - 1);
    return ok({ conversation: actor.value, events, end: this.session.logEnd(actor.value) });
  }

  /** Every event of `conversation` from sequence number `from`, then each new one as it is committed. */
  follow(conversation: string, from: number): Result<Following, client.ClientError> {
    const known = this.known(conversation);
    if (!known.ok) return known;
    const actor = known.value;
    if (!Number.isSafeInteger(from) || from < 0) return err({ kind: 'BadRequest', detail: '"from" must be a sequence number: a whole number, 0 or more' });
    const session = this.session;
    const limit = this.options.followQueueLimit;
    const stored = session.logEnd(actor);
    if (from > stored) return err({ kind: 'BadRequest', detail: `"from" is ${from} and the conversation's next event is ${stored}` });

    let next = from;
    const ready: client.Frame[] = [];
    const queue: Queued[] = [];
    let ended: FollowStep | undefined;
    let wake: (() => void) | undefined;

    const signal = (): void => {
      const resume = wake;
      wake = undefined;
      if (resume !== undefined) resume();
    };
    const end = (step: FollowStep): void => {
      if (ended !== undefined) return;
      ended = step;
      unsubscribe();
      signal();
    };
    const push = (item: Queued): void => {
      const last = queue[queue.length - 1];
      if (item.kind === 'Through' && last !== undefined && last.kind === 'Through') {
        queue[queue.length - 1] = { kind: 'Through', seq: Math.max(last.seq, item.seq) };
      } else if (queue.length >= limit) {
        end({
          kind: 'Ended',
          error: { kind: 'Some', value: { kind: 'TooSlow', detail: `more than ${limit} frames were waiting for this client; follow again from the last sequence number received` } },
        });
        return;
      } else {
        queue.push(item);
      }
      signal();
    };

    const unsubscribe = this.fanout.subscribe((notice) => {
      if (conversationOf(notice) !== actor) return;
      switch (notice.kind) {
        case 'Event':
        case 'WorkflowEvent':
        case 'DirectoryEvent':
          push({ kind: 'Through', seq: notice.event.seq });
          return;
        case 'Delta':
          push({ kind: 'Frame', frame: { kind: 'Delta', conversation: actor, text: notice.text } });
          return;
        case 'Fault':
          push({ kind: 'Frame', frame: { kind: 'Fault', conversation: actor, detail: notice.detail } });
          return;
      }
    });
    // Measured and subscribed in the same turn: nothing committed from here on is missed.
    if (stored > from) queue.push({ kind: 'Through', seq: stored - 1 });
    queue.push({ kind: 'CaughtUp' });

    const step = async (): Promise<FollowStep> => {
      for (;;) {
        if (ended !== undefined) return ended;
        const frame = ready.shift();
        if (frame !== undefined) return { kind: 'Frame', frame };
        const head = queue[0];
        if (head === undefined) {
          await new Promise<void>((resolve) => {
            wake = resolve;
          });
          continue;
        }
        if (head.kind === 'Through') {
          if (next > head.seq) {
            queue.shift();
            continue;
          }
          const events = session.readConversation(actor, next, Math.min(head.seq, next + client.MAX_PAGE_EVENTS - 1));
          if (events.length === 0) throw new Error(`log of ${actor}: event ${next} was announced and is not stored`);
          for (const event of events) {
            if (event.event.seq !== next) throw new Error(`log of ${actor}: expected event ${next}, read event ${event.event.seq}`);
            ready.push({ kind: 'Event', conversation: actor, event });
            next += 1;
          }
          continue;
        }
        queue.shift();
        return { kind: 'Frame', frame: head.kind === 'CaughtUp' ? { kind: 'CaughtUp', conversation: actor, next } : head.frame };
      }
    };

    // One caller at a time: a second `next` waits for the first.
    let turn: Promise<unknown> = Promise.resolve();
    return ok({
      next: () => {
        const mine = turn.then(step, step);
        turn = mine.catch(() => undefined);
        return mine;
      },
      close: () => end({ kind: 'Ended', error: { kind: 'None' } }),
    });
  }

  /** The agent whose conversation `conversation` is, and a path in its workspace. */
  private inWorkspace(conversation: string, path: string): Result<{ readonly agent: ActorId; readonly path: WorkspacePath }, client.ClientError> {
    const actor = this.known(conversation);
    if (!actor.ok) return actor;
    const kind = this.session.conversationKind(actor.value);
    if (kind.kind === 'Some' && kind.value !== 'Agent') {
      return err({ kind: 'BadRequest', detail: `"${conversation}" is ${kind.value === 'Workflow' ? 'a workflow' : 'the session directory'}, which has no workspace of its own` });
    }
    const parsed = WorkspacePath.parse(path);
    if (!parsed.ok) return err({ kind: 'BadRequest', detail: `"path" must be an absolute, normalised path in the workspace, such as /workspace` });
    return ok({ agent: actor.value, path: parsed.value });
  }

  /** One directory of the layer the agent of `conversation` works in now. Read-only. */
  async files(conversation: string, path: string): Promise<Result<client.WorkspaceListing, client.ClientError>> {
    const target = this.inWorkspace(conversation, path);
    if (!target.ok) return target;
    const reply = await this.session.viewWorkspace(target.value.agent, { kind: 'List', path: target.value.path });
    if (reply.kind !== 'Listed') return refusedRead(reply);
    const entries = [...reply.entries].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    return ok({
      conversation: target.value.agent,
      path: target.value.path,
      entries: entries.slice(0, client.MAX_LISTING_ENTRIES).map((entry) => ({ path: entry.path, kind: entry.kind, size: entry.size })),
      complete: entries.length <= client.MAX_LISTING_ENTRIES,
    });
  }

  /** Up to `length` bytes of one file from `offset`, in the layer the agent of `conversation` works in now. Read-only. */
  async file(conversation: string, path: string, offset: number, length: number): Promise<Result<client.FilePiece, client.ClientError>> {
    const target = this.inWorkspace(conversation, path);
    if (!target.ok) return target;
    if (!Number.isSafeInteger(offset) || offset < 0) return err({ kind: 'BadRequest', detail: '"offset" must be a whole number, 0 or more' });
    if (!Number.isSafeInteger(length) || length < 1 || length > client.MAX_FILE_PIECE) {
      return err({ kind: 'BadRequest', detail: `"length" must be a whole number from 1 to ${client.MAX_FILE_PIECE}` });
    }
    const reply = await this.session.viewWorkspace(target.value.agent, { kind: 'Read', path: target.value.path, offset, length });
    if (reply.kind !== 'ReadDone') return refusedRead(reply);
    if (reply.content.bytes.length > length) throw new Error(`the workspace answered a read of ${length} bytes with ${reply.content.bytes.length}`);
    return ok({ conversation: target.value.agent, path: target.value.path, size: reply.info.size, offset, bytes: reply.content.bytes });
  }

  send(request: client.SendRequest): Result<null, client.ClientError> {
    if (request.text.trim() === '') return err({ kind: 'BadRequest', detail: 'the message has no text' });
    const trace = requestTrace(request.trace);
    if (!trace.ok) return trace;
    if (request.images.length === 0) {
      this.session.sendIn(trace.value, request.text, request.priority);
      return ok(null);
    }
    const sent = this.session.sendWithImages(trace.value, request.text, request.images, request.priority);
    return sent.ok ? sent : err({ kind: 'BadRequest', detail: sent.error });
  }

  /** The signals a query picks (design 31): what a web view of the session's logs, traces and metrics reads. */
  async signals(query: client.SignalQuery): Promise<Result<client.SignalList, client.ClientError>> {
    if (!Number.isSafeInteger(query.limit) || query.limit < 1 || query.limit > client.MAX_SIGNALS) {
      return err({ kind: 'BadRequest', detail: `"limit" must be a whole number from 1 to ${client.MAX_SIGNALS}` });
    }
    return ok({ signals: await this.session.signals(query) });
  }

  stop(): void {
    this.session.stop();
  }

  /** Where the signals `signals` reads are kept (31). */
  signalSource(): client.SignalSource {
    return this.options.signals;
  }

  /** What one agent or workflow is, and what may be asked of it now (32.3). */
  agent(conversation: string): Result<client.AgentInfo, client.ClientError> {
    const actor = this.known(conversation);
    if (!actor.ok) return actor;
    const info = this.session.agentInfo(actor.value);
    return info.ok ? info : err({ kind: 'BadRequest', detail: info.error });
  }

  /** An agent's layer against the layer it was forked from (32.3). Read-only. */
  async layer(conversation: string): Promise<Result<client.LayerDiff, client.ClientError>> {
    const actor = this.known(conversation);
    if (!actor.ok) return actor;
    const diff = await this.session.agentLayer(actor.value);
    return diff.ok ? diff : err({ kind: 'BadRequest', detail: diff.error });
  }

  /** A user message to the agent of `conversation` (32.3); refused, with the reason, when it would not be read. */
  sendTo(conversation: string, request: client.SendRequest): Result<null, client.ClientError> {
    const actor = this.known(conversation);
    if (!actor.ok) return actor;
    if (request.text.trim() === '') return err({ kind: 'BadRequest', detail: 'the message has no text' });
    const trace = requestTrace(request.trace);
    if (!trace.ok) return trace;
    const sent = this.session.sendTo(actor.value, trace.value, request.text, request.images, request.priority);
    return sent.ok ? sent : err({ kind: 'BadRequest', detail: sent.error });
  }

  /** Stops the agent, or cancels the workflow, of `conversation` (32.3); refused, with the reason, when nothing runs. */
  cancel(conversation: string): Result<null, client.ClientError> {
    const actor = this.known(conversation);
    if (!actor.ok) return actor;
    const cancelled = this.session.cancel(actor.value);
    return cancelled.ok ? cancelled : err({ kind: 'BadRequest', detail: cancelled.error });
  }

  /** The main agent's model and those it may be switched to (9.3). */
  models(): client.ModelChoices {
    return this.session.modelChoices();
  }

  /** Switches the main agent's model, once no turn is running (9.3). A name the configuration does not give is refused with the names it does. */
  changeModel(name: string): Result<ModelRef, client.ClientError> {
    const changed = this.session.changeModel(name);
    return changed.ok ? changed : err({ kind: 'BadRequest', detail: changed.error });
  }

  /** The session's decisions (27.7). */
  decisions(): client.DecisionsView {
    return this.session.decisions();
  }

  /** Changes the session's decisions (27.7): refused, with why, when the change is not one the configuration allows. */
  changeDecisions(change: client.DecisionChange): Result<client.DecisionsView, client.ClientError> {
    const changed = this.session.changeDecisions(change);
    return changed.ok ? changed : err({ kind: 'BadRequest', detail: changed.error });
  }

  /** The user's commands, the prompt templates (30.2). */
  commands(): Promise<client.CommandList> {
    return listUserCommands(this.session);
  }

  /** Runs a command: its template, expanded, is sent as a user message. An unknown one is refused with the list of commands. */
  async command(request: client.CommandRequest): Promise<Result<client.CommandSent, client.ClientError>> {
    const trace = requestTrace(request.trace);
    if (!trace.ok) return trace;
    const ran = await runUserCommand(this.session, request.line, request.priority, trace.value);
    if (ran.ok) return ran;
    if (ran.error.kind === 'NotACommand') return err({ kind: 'BadRequest', detail: 'a command is a line "/name", then its arguments' });
    return err({ kind: 'BadRequest', detail: ran.error.detail });
  }

  /** 18.1: a user's record about the agent. Kept locally, as data. */
  record(request: client.RecordRequest): Result<client.RecordReceipt, client.ClientError> {
    const texts = request.kind === 'Bug' ? [request.summary, request.expected, request.actual, request.component] : [request.summary, request.rationale, request.component];
    if (texts.some((text) => text.trim() === '')) return err({ kind: 'BadRequest', detail: 'a record says what it is about: its summary, its component and what was expected and seen (or why) must not be empty' });
    return ok(this.session.recordFromUser(request));
  }

  records(): client.RecordList {
    return { records: this.session.records() };
  }

  /** The main agent's turns, each with the files it changed (30.4): what a client shows before a rewind. */
  async turns(): Promise<client.TurnList> {
    await this.session.settled();
    const views = await this.session.project.turns();
    return {
      turns: views.map((view) => ({
        turn: view.turn,
        fromSeq: view.fromSeq,
        at: view.at,
        opening: view.opening,
        state: view.state,
        rewindable: view.state === 'Kept' && view.snapshot.kind === 'Held',
        snapshot: view.snapshot,
        through: view.through,
        changes: view.changes.ok
          ? {
              kind: 'Known',
              files: view.changes.value.flatMap((change) =>
                change.kind === 'Added' || change.kind === 'Modified' || change.kind === 'Removed' ? [{ path: change.path, change: change.kind }] : [],
              ),
            }
          : { kind: 'NotKnown', reason: view.changes.error },
      })),
    };
  }

  /** One turn's changes as a unified diff, cut at `MAX_TURN_DIFF_CHARS`. */
  async turnDiff(turn: number): Promise<Result<client.TurnDiff, client.ClientError>> {
    if (!Number.isSafeInteger(turn) || turn < 1) return err({ kind: 'BadRequest', detail: '"turn" must be a whole number, 1 or more' });
    await this.session.settled();
    const diff = await this.session.project.turnDiff(turn);
    if (!diff.ok) return err({ kind: 'NotFound', detail: diff.error });
    const complete = diff.value.length <= client.MAX_TURN_DIFF_CHARS;
    return ok({ turn, diff: complete ? diff.value : diff.value.slice(0, client.MAX_TURN_DIFF_CHARS), complete });
  }

  /** The user's terminals (32.5): what the log holds, and commands run, stopped and waited for. */
  async terminal(request: client.TerminalRequest): Promise<Result<client.TerminalAnswer, client.ClientError>> {
    return (await this.session.terminals()).answer(request);
  }

  /** Rewinds the session to the start of `turn` (30.4). Refused, with the reason, unless the session is at rest. */
  async rewind(turn: number): Promise<Result<number, client.ClientError>> {
    if (!Number.isSafeInteger(turn) || turn < 1) return err({ kind: 'BadRequest', detail: '"turn" must be a whole number, 1 or more' });
    await this.session.settled();
    const rewound = await this.session.project.rewind(turn);
    return rewound.ok ? ok(rewound.value.turn) : err({ kind: 'BadRequest', detail: rewound.error });
  }
}
