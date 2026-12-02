// A loop of its own around the agent core (I6): the imperative shell of
// DESIGN 8.3 with nothing of this repository's session, ports or hosts. It
// takes a message, steps, commits what the step returned, performs each
// effect and posts every outcome back as a message. Its "disk" is a `Store`
// value the caller holds: a restart is a new loop over the same store (8.5).
//
// It performs two kinds of effect: a model call, answered by a script, and a
// file request, answered by a workspace in memory. Every other effect is
// answered as the contract allows any effect to be answered: `EffectFailed`.

import { Millis, answersTo, assembleRequest, makeAgent } from '@fwa/core';
import type { Actor, AgentEvent, AgentMessage, AgentParameters, AgentState, Effect, EffectId, Priority } from '@fwa/core';
import type { ScriptedModel } from '../model/scripted-model.ts';
import type { MemoryWorkspace } from '../workspace/memory-workspace.ts';
import { renderReply } from '../workspace/memory-workspace.ts';
import { must } from '../parameters/parameters.ts';

/**
 * What a shell keeps durably: the log, the effects committed and not yet
 * settled, and the mailbox. In a real shell each change to it is one
 * transaction (D17, K3); here it is one synchronous update of these arrays.
 */
export interface Store {
  readonly log: AgentEvent[];
  /** Committed effects not settled yet: an awaited one until it is answered, a detached one until it is delivered. */
  readonly outbox: Effect[];
  readonly mailbox: { readonly priority: Priority; readonly message: AgentMessage }[];
}

export function emptyStore(): Store {
  return { log: [], outbox: [], mailbox: [] };
}

export interface Performers {
  readonly model: ScriptedModel;
  readonly workspace: MemoryWorkspace;
}

const PRIORITIES: readonly Priority[] = ['Interrupt', 'Next', 'Later'];

/** Which mailbox lane a message goes in (8.3): the core's own word on recovery and cancelling comes first. */
function priorityOf(message: AgentMessage): Priority {
  if (message.kind === 'UserMessage') return message.priority;
  return message.kind === 'Resumed' || message.kind === 'CancelRequested' ? 'Interrupt' : 'Next';
}

export class ForeignLoop {
  private readonly parameters: AgentParameters;
  private readonly actor: Actor<AgentState, AgentMessage, AgentEvent, Effect>;
  private readonly store: Store;
  private readonly performers: Performers;
  private readonly started: Millis;
  private ticks = 0;
  private current: AgentState;
  /** Effects performed by this process. A restart starts with none: what the outbox still holds is decided anew. */
  private readonly performed = new Set<EffectId>();

  /**
   * Starting is recovering (8.5): the state is the fold of the log; every
   * awaited effect still in the outbox is settled and listed in `Resumed`,
   * for the core to decide what to do with; a detached one is delivered again
   * under its own id before any message is handled.
   */
  constructor(parameters: AgentParameters, store: Store, performers: Performers, started: number) {
    this.parameters = parameters;
    this.actor = makeAgent(parameters, must(Millis.parse(0)));
    this.store = store;
    this.performers = performers;
    this.started = must(Millis.parse(started));
    let state = this.actor.initial;
    for (const event of store.log) state = this.actor.apply(state, event);
    this.current = state;
    const unanswered = store.outbox.filter((effect) => effect.mode === 'Awaited').map((effect) => effect.id);
    store.outbox.splice(0, store.outbox.length, ...store.outbox.filter((effect) => effect.mode === 'Detached'));
    this.post({ kind: 'Resumed', at: this.now(), unanswered });
  }

  get state(): AgentState {
    return this.current;
  }

  now(): Millis {
    this.ticks += 1;
    return must(Millis.parse(this.started + this.ticks));
  }

  /** Commits a message to the mailbox (K3). */
  post(message: AgentMessage): void {
    this.store.mailbox.push({ priority: priorityOf(message), message });
  }

  /** Performs what is waiting, then handles messages until none can be taken. */
  run(): void {
    this.perform();
    while (this.take()) this.perform();
  }

  /**
   * One cycle's first half (8.3, steps 1 to 4): takes the next message the
   * state accepts, by priority, steps, and commits the events and effects
   * together. The state moves only after the commit. False when no message can be taken.
   */
  take(): boolean {
    const index = this.next();
    if (index === undefined) return false;
    const [entry] = this.store.mailbox.splice(index, 1);
    if (entry === undefined) return false;
    const decision = this.actor.step(this.current, entry.message);
    this.store.log.push(...decision.events);
    this.store.outbox.push(...decision.effects);
    for (const event of decision.events) this.current = this.actor.apply(this.current, event);
    return true;
  }

  private next(): number | undefined {
    for (const priority of PRIORITIES) {
      if (!this.actor.accepts(this.current, priority)) continue;
      const index = this.store.mailbox.findIndex((entry) => entry.priority === priority);
      if (index >= 0) return index;
    }
    return undefined;
  }

  /** Step 5: performs each committed effect not yet performed, in the order they were committed. */
  perform(): void {
    for (const effect of [...this.store.outbox]) {
      if (this.performed.has(effect.id)) continue;
      this.performed.add(effect.id);
      this.performOne(effect);
    }
  }

  private performOne(effect: Effect): void {
    const body = effect.body;
    const failed = (detail: string): void => this.settle(effect, { kind: 'EffectFailed', at: this.now(), effect: effect.id, failure: { kind: 'PortFault', detail } });
    switch (body.kind) {
      case 'CallModel': {
        // The request is rebuilt from the log, from the events the effect names (inclusive at both ends).
        const events = this.store.log.filter((event) => event.seq >= body.fromSeq && event.seq <= body.throughSeq);
        const request = assembleRequest(this.parameters, { purpose: body.purpose, model: body.model, loadedTools: this.current.loadedTools, events, injected: [] });
        const answered = this.performers.model.answer(effect.id, request);
        if (answered.kind === 'Exhausted') return failed('the script has no turn left');
        return this.settle(effect, { kind: 'ModelResult', at: this.now(), effect: effect.id, result: { kind: 'Completed', message: answered.message }, egress: [] });
      }
      case 'WorkspaceOp': {
        if (body.op.kind !== 'Fs') return failed(`this loop runs no programs (${body.op.kind})`);
        const performed = this.performers.workspace.perform(body.op.request, this.now());
        if (performed.kind === 'NotSupported') return failed(`this workspace does not perform ${performed.request}`);
        return this.settle(effect, { kind: 'WorkspaceResult', at: this.now(), effect: effect.id, body: { kind: 'Fs', reply: performed.reply, content: renderReply(performed.reply), images: [] } });
      }
      case 'RecordLink':
        // There is no session directory here. A detached effect is complete once delivered, and this is its delivery.
        return this.settle(effect, undefined);
      case 'SetTimer':
        // Left in the outbox: nothing here waits long enough for a turn's time limit to pass.
        return;
      case 'Judge':
      case 'RunTool':
      case 'RunHook':
      case 'Egress':
      case 'SendMail':
      case 'SpawnAgent':
        return failed(`this loop does not perform ${body.kind}`);
    }
  }

  /**
   * Settles an effect: takes it out of the outbox and commits its answer to
   * the mailbox, as one change. A detached effect that was delivered has no answer.
   */
  private settle(effect: Effect, answer: AgentMessage | undefined): void {
    if (answer !== undefined && !answersTo(effect.body.kind).includes(answer.kind)) {
      throw new Error(`${answer.kind} does not answer ${effect.body.kind} (8.2)`);
    }
    const index = this.store.outbox.findIndex((entry) => entry.id === effect.id);
    if (index >= 0) this.store.outbox.splice(index, 1);
    if (answer !== undefined) this.post(answer);
  }
}
