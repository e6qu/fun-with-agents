// What a session writes about its own work (design 31): the shell turns the
// core's events and the effects it performs into signals. The core writes
// none (OB6).
//
// A trace is one turn of one agent: an `invoke_agent` span from the first
// effect after it wakes to its `stopped` event, with a span for each effect it
// performs inside it. The main agent's turn continues the trace of the
// client request that woke it, when that request carried one; a delegated
// agent's, and a workflow node's, continue the span that spawned them, which
// is kept in their stored spec so a restart does not cut the trace (OB2).
//
// Every signal carries the correlation attributes that apply (OB1): the
// session, the agent, the session's user turn, and, as they arise, the tool
// call, the egress request and the realm run.

import { CORRELATION, formatTraceparent, none, parseTraceparent, remaining, some, totalMetrics } from '@fwa/core';
import type { AgentParameters, AgentState, EffectId, EgressRecord, Millis, Option, SessionId, SignalAttribute, SignalQuery, SpanKind, SpanStatus, StopReason, TraceContext } from '@fwa/core';
import { otlp } from '@fwa/codec';
import type { Telemetry } from '@fwa/ports';
import { DURATION_BOUNDS, TOKEN_BOUNDS, correlation, observer } from '../observability/observer.ts';
import type { Observer, OpenSpan } from '../observability/observer.ts';
import type { TraceBook } from '../observability/trace-book.ts';
import { egressSignals } from '../observability/egress-signals.ts';

/** A span begun for an effect, which the trace book knows the effect by while it runs. */
export interface EffectSpan {
  readonly observer: Observer;
  readonly context: TraceContext;
  readonly end: (status: SpanStatus, attributes?: readonly SignalAttribute[]) => void;
}

function stopStatus(reason: StopReason): SpanStatus {
  switch (reason.kind) {
    case 'Completed':
    case 'UserStopped':
    case 'Cancelled':
      return { kind: 'Ok' };
    case 'Blocked':
      return { kind: 'Error', message: `the agent was blocked: ${reason.detail}` };
    case 'LimitReached':
      return { kind: 'Error', message: `a bound was reached: ${reason.bound}` };
    case 'LoopDetected':
      return { kind: 'Error', message: 'a loop was detected' };
    case 'HookFailed':
      return { kind: 'Error', message: `the hook ${reason.hook} failed` };
    case 'Failed':
    case 'CoreFault':
    case 'RecoveryFailed':
      return { kind: 'Error', message: reason.detail };
  }
}

/** The effect's actor: effect ids begin with it (`<actor>#<seq>:...`). */
export function actorOfEffect(effect: string): string {
  const at = effect.indexOf('#');
  return at < 0 ? effect : effect.slice(0, at);
}

export class SessionSignals {
  readonly root: Observer;
  private readonly telemetry: Telemetry;
  private readonly session: SessionId;
  private readonly book: TraceBook;
  private readonly userTurn: () => number;
  private readonly turns = new Map<string, OpenSpan>();
  /** Where an actor's next turn begins: a client request's span, or the span that spawned it. */
  private readonly origins = new Map<string, TraceContext>();
  /** When each effect's last egress hop was recorded, so the next hop's span starts there. */
  private readonly hopStarts = new Map<string, number>();
  /** How many of each effect's egress records have had their signals. */
  private readonly emitted = new Map<string, number>();

  constructor(options: { readonly telemetry: Telemetry; readonly session: SessionId; readonly now: () => number; readonly traces: TraceBook; readonly userTurn: () => number }) {
    this.telemetry = options.telemetry;
    this.session = options.session;
    this.book = options.traces;
    this.userTurn = options.userTurn;
    this.root = observer(options.telemetry, 'session', options.now).with(correlation({ session: options.session }));
  }

  /** The observer for what concerns one agent, outside any effect. */
  forActor(actor: string): Observer {
    const turn = this.turns.get(actor);
    return this.root.with(correlation({ actor, turn: this.userTurn() })).within(turn === undefined ? none : some(turn.context));
  }

  /** Says where an actor's next turn begins. A traceparent that does not parse starts a new trace, as W3C Trace Context says. */
  beginIn(actor: string, origin: Option<TraceContext>): void {
    if (origin.kind === 'Some') this.origins.set(actor, origin.value);
  }

  /** The same, from a traceparent kept in an actor's spec. */
  beginInTraceparent(actor: string, traceparent: Option<string>): void {
    if (traceparent.kind === 'Some') this.beginIn(actor, parseTraceparent(traceparent.value));
  }

  /** The traceparent a child spawned now continues: the spawner's current span. */
  spawnTrace(spawner: string): Option<string> {
    const turn = this.turns.get(spawner);
    if (turn !== undefined) return some(formatTraceparent(turn.context));
    const origin = this.origins.get(spawner);
    return origin === undefined ? none : some(formatTraceparent(origin));
  }

  /** The actor's open turn, begun now if it has none. */
  private turnOf(actor: string): OpenSpan {
    const open = this.turns.get(actor);
    if (open !== undefined) return open;
    const origin = this.origins.get(actor);
    this.origins.delete(actor);
    const span = this.root
      .with(correlation({ actor, turn: this.userTurn() }))
      .within(origin === undefined ? none : some(origin))
      .start('invoke_agent', 'Internal', [
        ['gen_ai.operation.name', 'invoke_agent'],
        ['gen_ai.agent.name', actor],
      ]);
    this.turns.set(actor, span);
    return span;
  }

  /** An agent stopped: its turn's span ends, and how much of its budget it has used is said (OB3). */
  stopped(actor: string, reason: StopReason, parameters: AgentParameters, state: AgentState, now: Millis): void {
    const view = this.forActor(actor);
    const turn = this.turns.get(actor);
    this.turns.delete(actor);
    const c = state.counters;
    const left = remaining(parameters, c, now);
    const budget = (name: string, used: number, rest: number): void => {
      view.gauge('fwa.budget.used', name === 'spend' ? '{microUSD}' : `{${name}}`, used, [['fwa.budget', name]]);
      view.gauge('fwa.budget.remaining', name === 'spend' ? '{microUSD}' : `{${name}}`, rest, [['fwa.budget', name]]);
    };
    budget('tokens', c.tokens + c.reservedTokens, left.tokens);
    budget('spend', c.spend + c.reservedSpend, left.spend);
    budget('model_turns', c.modelTurnsSession, left.modelTurns);
    view.info(`the agent stopped: ${reason.kind}`, [['fwa.stop.reason', reason.kind]]);
    if (turn !== undefined) turn.end(stopStatus(reason), [['fwa.stop.reason', reason.kind]]);
  }

  /** How many messages wait for an actor now (OB3). */
  mailbox(actor: string, depth: number): void {
    this.forActor(actor).gauge('fwa.mailbox.depth', '{message}', depth);
  }

  /** A fault: the core halted an actor, or recovery failed. */
  fault(actor: string, detail: string): void {
    this.forActor(actor).error(`core fault in ${actor}: ${detail}`);
  }

  /**
   * Begins the span of an effect, inside its actor's turn. While it is open,
   * the trace book knows the effect by it, so a request made for the effect
   * carries it on.
   */
  begin(effect: EffectId, name: string, kind: SpanKind, attributes: readonly SignalAttribute[], ids: readonly SignalAttribute[]): EffectSpan {
    const actor = actorOfEffect(effect);
    const turn = this.turnOf(actor);
    const inTurn = this.root.with([...correlation({ actor, turn: this.userTurn() }), ...ids]).within(some(turn.context));
    const span = inTurn.start(name, kind, attributes);
    const before = this.book.get(effect);
    this.book.put(effect, span.context);
    if (!this.hopStarts.has(effect)) this.hopStarts.set(effect, span.startMs);
    return {
      observer: inTurn.within(some(span.context)),
      context: span.context,
      end: (status, more) => {
        span.end(status, more);
        // A span inside another for the same effect (a model call inside a judged check) gives the outer one back.
        if (before.kind === 'Some') this.book.put(effect, before.value);
        else {
          this.book.drop(effect);
          this.hopStarts.delete(effect);
          this.emitted.delete(effect);
        }
      },
    };
  }

  /** The span of a program's run, under its effect's, known to the trace book by its execution id while it runs. */
  run(execution: string, trace: TraceContext): () => void {
    this.book.put(execution, trace);
    return () => this.book.drop(execution);
  }

  /** The signals of an effect's egress records not yet given theirs. */
  egressUpTo(effect: EffectId, records: readonly EgressRecord[]): void {
    const from = this.emitted.get(effect) ?? 0;
    for (const [offset, record] of records.slice(from).entries()) this.egress(effect, from + offset, record);
    this.emitted.set(effect, Math.max(from, records.length));
  }

  /**
   * One egress hop, as its record says (E8): a client span in the span of
   * the effect it was made for, and the counts of requests and denials. The
   * request's id is the effect's and the hop's place among its hops.
   */
  private egress(effect: EffectId, index: number, record: EgressRecord): void {
    const actor = actorOfEffect(effect);
    const at = this.book.get(effect);
    // The egress proxy's own signals: the component is `egress`, so its level and a reader's filter apply to them.
    const view = this.root
      .as('egress')
      .with(correlation({ actor, turn: this.userTurn(), egressRequest: `${effect}/egress/${index}` }))
      .within(at.kind === 'Some' ? at : some(this.turnOf(actor).context));
    const startMs = this.hopStarts.get(effect) ?? view.now();
    this.hopStarts.set(effect, view.now());
    egressSignals(view, record, startMs);
  }

  /** A tool call ended (OB3): how many by outcome, and how long they took. */
  toolCall(span: EffectSpan, tool: string, outcome: string, startMs: number): void {
    const attributes: readonly SignalAttribute[] = [['gen_ai.tool.name', tool], ['fwa.outcome', outcome]];
    span.observer.count('fwa.tool.calls', '{call}', 1, attributes);
    span.observer.histogram('fwa.tool.duration', 's', (span.observer.now() - startMs) / 1000, DURATION_BOUNDS, attributes);
  }

  /** A program ran in the realm (OB3): how many runs by how they ended, and how long they took. */
  realmRun(span: EffectSpan, program: string, end: string, startMs: number): void {
    const attributes: readonly SignalAttribute[] = [['fwa.program', program], ['fwa.process.end', end]];
    span.observer.count('fwa.realm.runs', '{run}', 1, attributes);
    span.observer.histogram('fwa.realm.duration', 's', (span.observer.now() - startMs) / 1000, DURATION_BOUNDS, attributes);
  }

  /** A model call ended (O5): its tokens, its cost and how long it took, with the GenAI names. */
  modelCall(span: EffectSpan, provider: string, model: string, startMs: number, usage: Option<{ readonly input: number; readonly output: number; readonly costMicroUsd: number }>, error: Option<string>): void {
    const base: SignalAttribute[] = [
      ['gen_ai.operation.name', 'chat'],
      ['gen_ai.system', provider],
      ['gen_ai.request.model', model],
    ];
    if (error.kind === 'Some') base.push(['error.type', error.value]);
    span.observer.histogram('gen_ai.client.operation.duration', 's', (span.observer.now() - startMs) / 1000, DURATION_BOUNDS, base);
    if (usage.kind === 'None') return;
    span.observer.histogram('gen_ai.client.token.usage', '{token}', usage.value.input, TOKEN_BOUNDS, [...base, ['gen_ai.token.type', 'input']]);
    span.observer.histogram('gen_ai.client.token.usage', '{token}', usage.value.output, TOKEN_BOUNDS, [...base, ['gen_ai.token.type', 'output']]);
    span.observer.count('fwa.cost', '{microUSD}', usage.value.costMicroUsd, base);
  }

  // --- the agent's own view (31): `self_traces` and `self_metrics` read what was written -----------

  private query(kinds: SignalQuery['kinds'], limit: number): SignalQuery {
    return { kinds, session: some(this.session), agent: none, component: none, level: none, since: none, until: none, limit };
  }

  /** The last `limit` spans of this session, as JSON lines would show them. */
  async traces(limit: number): Promise<string> {
    const spans = await this.telemetry.read(this.query(['Span'], limit));
    return `[${spans.map((span) => otlp.signal.encode(span)).join(',')}]`;
  }

  /** This session's metrics summed by name and attribute set. */
  async metrics(limit: number): Promise<string> {
    const totals = totalMetrics(await this.telemetry.read(this.query(['Metric'], limit)));
    // The session is the agent's own: it is not said on every line.
    return `[${totals.map((total) => otlp.metricTotal.encode({ ...total, attributes: total.attributes.filter(([key]) => key !== CORRELATION.session) })).join(',')}]`;
  }
}
