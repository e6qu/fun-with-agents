// `step`: every decision the agent makes (8.2, 8.5). Pure and synchronous:
// state and a message in, events and effects out. Time and ids arrive as data.

import { ActorId, Count, EffectId, MicroUsd, TokenCount, ToolName, WorkspacePath } from '../base/brand.ts';
import type { HookName } from '../base/brand.ts';
import type { Millis } from '../base/brand.ts';
import type { AcceptanceCheck, Brief, Goal } from '../delegation/brief.ts';
import type { Actor, Decision } from './actor.ts';
import { allSlots, applyEvent, execSlot, findSlot, initialState, mailOpensTurn, promptPending, seqOf, slotGateJudgement, topSlots } from './agent-apply.ts';
import { boundBeforeModelCall, boundOnPolls, boundOnStopDenials, boundOnToolCalls, boundOnToolDenials, remaining } from '../control/bounds.ts';
import type { BoundHit } from '../control/bounds.ts';
import { utf8Decode } from '../base/bytes.ts';
import type { AssistantMessage, CallPurpose } from './model.ts';
import { assistantText } from './context.ts';
import { parseVerdict } from '../delegation/judge.ts';
import type { AgentError, AgentEvent, AgentEventBody, AsideThen, Continuation, GateSite, HookAsked, ModelSwitch, StopReason, ToolOutcome } from './events.ts';
import { judgeStep, reportOutcome, reportRecords, stopsForLackOfAnswer } from '../control/decisions.ts';
import { effectiveHooks, sameDecisionSettings } from '../control/decision-settings.ts';
import type { AheadDecision, JudgeStep } from '../control/decisions.ts';
import { hooksAt, judgeHookAnswer, pointCanDeny } from '../control/hooks.ts';
import type { HookAnswer, HookDefinition, HookEvent, HookJudgement, HookPoint, HookRef, HookSubject, StopKind } from '../control/hooks.ts';
import { judgeLoops } from '../control/loops.ts';
import type { AgentParameters, BoundName, LoopPattern } from '../domain/params.ts';
import { memoryIndexPath, planFilePath } from '../domain/params.ts';
import { hashText, jsonPayload, payloadHash, payloadSize, textPayload } from '../base/payload.ts';
import type { Payload } from '../base/payload.ts';
import { childParameters, findRole, turnSnapshotDue } from '../domain/params.ts';
import { authorize, invocationAccess, mayWrite, pathsOf, programAccess } from '../control/policy.ts';
import { protectedZones } from '../control/protected-zones.ts';
import { scopeAllows } from '../domain/project.ts';
import { describeDenial } from '../control/policy-types.ts';
import type { Denial } from '../control/policy-types.ts';
import { callKey } from './protocol.ts';
import type { AgentMessage, CallRef, Effect, EffectBody, EffectMode, HostCallResult, MailBody, Priority, Provenance, TaskOutcome } from './protocol.ts';
import { briefHash, describeFsError, invocationHash, renderBrief, renderLoadedTools } from './render.ts';
import { RoleName } from '../base/brand.ts';
import type { NodeBase, Workflow } from '../delegation/workflow.ts';
import { baseOf, checkPlan, planWorkflow, releasable, renderPlan, sharesOf } from '../delegation/plan.ts';
import type { Plan, PlanRecord, ReleasedTask } from '../delegation/plan.ts';
import { absurd, err, nonEmpty, none, ok, some } from '../base/result.ts';
import type { NonEmptyArray, Option, Result } from '../base/result.ts';
import type { AgentState, Aside, Gate, Slot } from './state.ts';
import { agentsStarted } from './state.ts';
import type { FileOp, ToolInvocation, WaitTarget } from '../domain/tools.ts';
import type { ExecRequest, FileChange, FileSeen, FsReply, FsRequest, Program, ProgramAccess } from '../domain/workspace.ts';
import type { ImageRef } from '../domain/images.ts';
import { patchExistingPaths } from '../domain/patch.ts';
import { describeStaleRecord, guardFor, guardsFor } from '../control/read-before-write.ts';

/** The directory every agent may be given read access to for offloaded tool output (C4). */
export const OFFLOAD_DIRECTORY = '/.agent/offload';

/** Where an agent's output offloaded by the event `seq` is kept: one file per agent and event. */
export function offloadPath(agent: ActorId, seq: number): string {
  return `${OFFLOAD_DIRECTORY}/${agent}-${seq}.txt`;
}

function isOffloaded(path: WorkspacePath): boolean {
  return path === OFFLOAD_DIRECTORY || path.startsWith(`${OFFLOAD_DIRECTORY}/`);
}

interface Tx {
  state: AgentState;
  readonly at: Millis;
  readonly events: AgentEvent[];
  readonly effects: Effect[];
}

export function makeAgent(parameters: AgentParameters, zero: Millis): Actor<AgentState, AgentMessage, AgentEvent, Effect> {
  const self = parameters.self;
  const role = parameters.role;

  function emit(tx: Tx, body: AgentEventBody): AgentEvent {
    const event: AgentEvent = { ...body, seq: tx.state.seq, at: tx.at };
    tx.state = applyEvent(parameters, tx.state, event);
    tx.events.push(event);
    return event;
  }

  /** The id of an effect recorded by the event that will get sequence number `seq`. */
  function effectId(seq: number, tag: string): EffectId {
    const text = `${self}#${seq}:${tag}`;
    if (EffectId.is(text)) return text;
    throw new Error(`cannot form an effect id from "${text}"`);
  }

  /** The hooks this agent runs now: the configuration's, as the user changed them in this session (27.7). */
  function hooksOf(state: AgentState): readonly HookDefinition[] {
    return effectiveHooks(parameters.hooks, state.decisionSettings);
  }

  /** A hook's request has the deadline of what it was built from, and goes through `pushHook`. */
  type NotHook = Exclude<EffectBody, { readonly kind: 'RunHook' | 'RunHookCommand' }>;

  function push(tx: Tx, id: EffectId, mode: EffectMode, body: NotHook): void {
    tx.effects.push({ id, mode, deadlineMs: deadlineFor(body), body });
  }

  function deadlineFor(body: NotHook): Effect['deadlineMs'] {
    const d = parameters.deadlines;
    switch (body.kind) {
      case 'CallModel':
        return d.callModel;
      case 'Judge':
        // A check put to a decision model first may need both answers (27.5); whether it is can change during a session.
        return parameters.decisions.kind === 'On' ? count(d.callModel + parameters.decisions.deadlineMs) : d.callModel;
      case 'RunTool':
        return d.runTool;
      case 'Egress':
        return d.egress;
      case 'WorkspaceOp':
        return body.op.kind === 'Exec' ? d.exec : d.workspaceOp;
      case 'SendMail':
      case 'SpawnAgent':
      case 'RecordLink':
        return d.delivery;
    }
  }

  function fail(tx: Tx, error: AgentError): void {
    emit(tx, { kind: 'error', error });
  }

  function unexpected(tx: Tx, message: AgentMessage, detail: string): void {
    fail(tx, { kind: 'UnexpectedMessage', message: message.kind, phase: tx.state.phase.kind, detail });
  }

  function subject(invocation: ToolInvocation | undefined, about: { readonly stop?: StopKind; readonly firstPrompt?: boolean } = {}): HookSubject {
    return {
      role: role.name,
      tool: invocation === undefined ? { kind: 'NoTool' } : { kind: 'Tool', name: invocation.tool },
      host: invocation !== undefined && invocation.kind === 'Fetch' ? { kind: 'Host', name: invocation.url.host } : { kind: 'NoHost' },
      stop: about.stop === undefined ? { kind: 'NoStop' } : { kind: 'Stop', reason: about.stop },
      written: invocation !== undefined && invocation.kind === 'File' ? pathsOf(invocation.op).filter((use) => use.access === 'Write').map((use) => use.path) : [],
      firstPrompt: about.firstPrompt ?? false,
    };
  }

  /** Requests the first hook of `chain` at `site`. Returns false when the chain is empty. */
  function startGate(tx: Tx, chain: readonly HookRef[], site: GateSite, eventFor: (ref: HookRef) => HookEvent): boolean {
    const [first, ...rest] = chain;
    if (first === undefined) return false;
    requestHook(tx, first, rest, site, eventFor(first), []);
    return true;
  }

  /**
   * Records that a hook is awaited at `site`, and asks for it. `ahead` is what
   * an earlier hook's request already answered for hooks of this gate; only
   * the answers of hooks still to come are kept.
   */
  function requestHook(tx: Tx, ref: HookRef, rest: readonly HookRef[], site: GateSite, event: HookEvent, ahead: readonly AheadDecision[]): void {
    const id = effectId(tx.state.seq, 'hook');
    const still = ahead.filter((answer) => answer.hook === ref.hook || rest.some((next) => next.hook === answer.hook && next.point === ref.point));
    const asked = askedNow(tx.state, ref, rest, still);
    emit(tx, { kind: 'hook_call', effect: id, hook: ref, rest, site, event, ahead: still, asked });
    pushHook(tx, tx.state, id, { current: ref, rest, event, ahead: still, asked });
  }

  /**
   * What a hook's request is built from now: the hook's kind in the decision
   * settings now, the decision hooks that go with it, and the agent's layer.
   * It is recorded when the hook is asked, so a restart builds the same
   * request from the record rather than from settings changed since (8.6).
   */
  function askedNow(state: AgentState, ref: HookRef, rest: readonly HookRef[], ahead: readonly AheadDecision[]): Exclude<HookAsked, { readonly kind: 'Unrecorded' }> {
    const hook = hooksOf(state).find((candidate) => candidate.name === ref.hook);
    if (hook === undefined || hook.kind === 'Program') return { kind: 'Program' };
    if (hook.kind === 'Command') return { kind: 'Command', layer: state.layer };
    // One answered in an earlier hook's request asks nothing, so nothing goes with it.
    return { kind: 'Decision', alongside: ahead.some((answer) => answer.hook === ref.hook) ? [] : alongsideOf(state, ref, rest) };
  }

  /**
   * The decision hooks that come next in a gate at the same point as a
   * decision hook, up to the first hook of another kind or point: their
   * questions are about the same state, and may go in the same request
   * (27.4). A program hook between could rewrite the call, so the run stops
   * there.
   */
  function alongsideOf(state: AgentState, current: HookRef, rest: readonly HookRef[]): readonly HookName[] {
    const hooks = hooksOf(state);
    const isDecision = (ref: HookRef): boolean => hooks.find((candidate) => candidate.name === ref.hook)?.kind === 'Decision';
    if (!isDecision(current)) return [];
    const out: HookName[] = [];
    for (const next of rest) {
      if (next.point !== current.point || !isDecision(next)) break;
      out.push(next.hook);
    }
    return out;
  }

  /**
   * Asks for the effect that runs a hook: the same one whenever it is asked
   * for, so a hook left unanswered by a restart is asked again as it was (H7,
   * 8.6). It is built from what the gate recorded when the hook was asked, not
   * from the decision settings or the layer now. A command hook is a program
   * run of the agent's own (D52): its role's access and limits, the layer it
   * was asked in, and a seed that does not change with the clock. A decision
   * hook answered in an earlier hook's request carries that answer, and asks
   * nothing.
   */
  function pushHook(tx: Tx, state: AgentState, id: EffectId, gate: Pick<Gate, 'current' | 'rest' | 'event' | 'ahead' | 'asked'>): void {
    const ref = gate.current;
    const event = gate.event;
    // A gate logged before event schema 9 recorded nothing: its request is built from the state, as it was then.
    const asked = gate.asked.kind === 'Unrecorded' ? askedNow(state, ref, gate.rest, gate.ahead) : gate.asked;
    const d = parameters.deadlines;
    switch (asked.kind) {
      case 'Command': {
        // A program run of the agent's (D52), with a program's deadline.
        const request: Omit<ExecRequest, 'program'> = {
          execution: id,
          layer: asked.layer,
          cwd: parameters.workingDirectory,
          limits: parameters.processLimits,
          seed: { time: state.counters.sessionStartedAt, random: seedOf(id) },
          access: programAccess(parameters),
        };
        tx.effects.push({ id, mode: 'Awaited', deadlineMs: d.exec, body: { kind: 'RunHookCommand', hook: ref.hook, event, request } });
        return;
      }
      case 'Decision':
      case 'Program': {
        // A decision hook is a request to a service, with repeats: it has that long, and the hook deadline to be answered in after it gives up.
        const deadlineMs = asked.kind === 'Decision' && parameters.decisions.kind === 'On' ? count(d.runHook + parameters.decisions.deadlineMs) : d.runHook;
        const answered = gate.ahead.find((answer) => answer.hook === ref.hook);
        const body: EffectBody =
          answered !== undefined
            ? { kind: 'RunHook', hook: ref.hook, event, alongside: [], answered: some(answered.report) }
            : { kind: 'RunHook', hook: ref.hook, event, alongside: asked.kind === 'Decision' ? asked.alongside : [], answered: none };
        tx.effects.push({ id, mode: 'Awaited', deadlineMs, body });
        return;
      }
    }
  }

  /** Starts the hooks of `point` beside the main line (26.4). */
  function startAside(tx: Tx, point: HookPoint, event: HookEvent, then: AsideThen): boolean {
    // The message that opens the session is the one a reach check before the task is set is asked about (27.4).
    const firstPrompt = event.point === 'UserPromptSubmit' && tx.state.counters.userTurns === 0;
    return startGate(tx, hooksAt(hooksOf(tx.state), point, subject(undefined, { firstPrompt })), { kind: 'Aside', then }, () => event);
  }

  /** Re-targets a gate's hook event at the next hook's point, keeping its data. */
  function eventAt(previous: HookEvent, next: HookRef, fallback: (ref: HookRef) => HookEvent): HookEvent {
    return previous.point === next.point ? previous : fallback(next);
  }

  /** Gives every unfinished call a result, so no tool use is ever left without one. */
  function closeOpenSlots(tx: Tx, why: string): void {
    for (const slot of topSlots(tx.state)) {
      switch (slot.stage.kind) {
        case 'Done':
        case 'AfterHooks':
          break;
        case 'Running':
          if (slot.invocation.kind === 'Exec') {
            push(tx, effectId(tx.state.seq, 'kill'), 'Detached', {
              kind: 'WorkspaceOp',
              op: { kind: 'Kill', execution: slot.stage.effect },
            });
          }
          emit(tx, { kind: 'tool_outcome_unknown', ref: slot.ref });
          break;
        case 'Queued':
        case 'BeforeHooks':
        case 'Cleared':
          emit(tx, { kind: 'tool_result', ref: slot.ref, outcome: { kind: 'Failed', content: textPayload(`not run: ${why}`) } });
          break;
      }
    }
  }

  function halt(tx: Tx, reason: StopReason, provenance: Provenance = { kind: 'Unverified' }): void {
    closeOpenSlots(tx, `the agent stopped (${reason.kind})`);
    const running = tx.state.children.filter((child) => child.status.kind === 'Running');
    const stopped = emit(tx, { kind: 'stopped', reason });
    push(tx, effectId(stopped.seq, 'state'), 'Detached', {
      kind: 'RecordLink',
      record: { kind: 'State', id: self, state: reason.kind, at: tx.at },
    });
    // MA3: cancellation propagates down the tree. A root that completed still awaits its children's reports;
    // every other agent that stops takes its running children with it, since nothing would act on what they report.
    if (reason.kind !== 'Completed' || parameters.task.kind === 'Delegated') {
      running.forEach((child, index) => {
        push(tx, effectId(stopped.seq, `cancel${index}`), 'Detached', { kind: 'SendMail', to: child.id, body: { kind: 'Cancel' } });
      });
    }
    if (parameters.task.kind === 'Root') {
      // 26.4: the session tells the user a turn has ended, and, when nothing can resume it, that it has ended.
      startAside(tx, 'Notification', { point: 'Notification', agent: self, role: role.name, notification: 'TurnEnded', reason: reason.kind }, { kind: 'Note' });
      if (!resumable(tx.state)) startAside(tx, 'SessionEnd', { point: 'SessionEnd', agent: self, role: role.name, reason: reason.kind }, { kind: 'Note' });
    }
    if (parameters.task.kind === 'Delegated') {
      // The layer is sealed so the parent can diff or merge it; then the parent is told (9.1).
      push(tx, effectId(stopped.seq, 'seal'), 'Detached', {
        kind: 'WorkspaceOp',
        op: { kind: 'Fs', request: { kind: 'Seal', layer: tx.state.layer }, render: 'ForModel' },
      });
      const outcome: TaskOutcome =
        reason.kind === 'Completed'
          ? { kind: 'Succeeded', output: textPayload(tx.state.lastReply), provenance }
          : { kind: 'Failed', reason: 'detail' in reason ? `${reason.kind}: ${reason.detail}` : `stopped: ${reason.kind}` };
      push(tx, effectId(stopped.seq, 'mail'), 'Detached', {
        kind: 'SendMail',
        to: parameters.task.parent,
        body: {
          kind: 'TaskResult',
          // What is still set aside for children that have not reported is reported as used: the parent's
          // reservation for this task covers the whole subtree, and nothing reports for them later (26.1).
          result: {
            child: self,
            outcome,
            layer: tx.state.layer,
            base: parameters.layer,
            tokens: tx.state.counters.tokens + tx.state.counters.reservedTokens,
            spend: tx.state.counters.spend + tx.state.counters.reservedSpend,
          },
        },
      });
    }
  }

  function hitBound(tx: Tx, hit: BoundHit): void {
    emit(tx, { kind: 'limit_reached', bound: hit.bound, limit: hit.limit, value: hit.value });
    halt(tx, { kind: 'LimitReached', bound: hit.bound });
  }

  /** Completion: the acceptance checks run first, if there are any (MA12, 30.4); then the stopping hooks may deny it (H6). */
  function finishTurn(tx: Tx): void {
    if (beginChecks(tx)) return;
    gateStop(tx, { kind: 'Completed' }, []);
  }

  /**
   * The reason of the first `blocked` call of the round just done, if one
   * succeeded. A blocked end claims nothing is finished, so no acceptance
   * check runs for it; the stopping hooks still may deny it.
   */
  function blockedThisRound(state: AgentState): Option<string> {
    if (state.phase.kind !== 'AwaitingTools') return none;
    for (const slot of state.phase.slots) {
      if (slot.invocation.kind === 'Blocked' && slot.stage.kind === 'Done' && slot.stage.outcome.kind === 'Succeeded') return some(slot.invocation.reason);
    }
    return none;
  }

  /** The turn would end as completed or blocked: the stopping hooks may deny it (H6); otherwise it ends. */
  function gateStop(tx: Tx, reason: Extract<StopReason, { kind: 'Completed' | 'Blocked' }>, passed: readonly string[]): void {
    const chain = hooksAt(hooksOf(tx.state), 'BeforeStop', subject(undefined, { stop: reason.kind }));
    const started = startGate(tx, chain, { kind: 'Hold', then: { kind: 'Stop', reason } }, () => ({
      point: 'BeforeStop',
      agent: self,
      role: role.name,
      reason: reason.kind,
      filesChanged: tx.state.counters.filesChangedThisUserTurn,
      acceptance: passed.map((name) => ({ name, passed: true })),
    }));
    if (!started) halt(tx, reason);
  }

  function stopForLoop(tx: Tx, pattern: LoopPattern): void {
    const reason: StopReason = { kind: 'LoopDetected', pattern };
    const chain = hooksAt(hooksOf(tx.state), 'OnLoopDetected', subject(undefined));
    const started = startGate(tx, chain, { kind: 'Hold', then: { kind: 'Stop', reason } }, () => ({
      point: 'OnLoopDetected',
      agent: self,
      role: role.name,
      pattern,
      stage: 'Stopped',
    }));
    if (!started) halt(tx, reason);
  }

  function issueModelCall(tx: Tx): void {
    const seq = tx.state.seq;
    const id = effectId(seq, 'model');
    const fromSeq = tx.state.epoch.fromSeq;
    const model = tx.state.model;
    emit(tx, { kind: 'model_call', effect: id, purpose: 'Turn', model, fromSeq, switchTo: { kind: 'NoSwitch' } });
    push(tx, id, 'Awaited', { kind: 'CallModel', purpose: 'Turn', model, fromSeq, throughSeq: seqOf(seq), tools: tx.state.loadedTools });
  }

  function issueSummaryCall(tx: Tx, switchTo: ModelSwitch): void {
    const seq = tx.state.seq;
    const id = effectId(seq, 'summary');
    const fromSeq = tx.state.epoch.fromSeq;
    const model = tx.state.model;
    emit(tx, { kind: 'model_call', effect: id, purpose: 'Summary', model, fromSeq, switchTo });
    push(tx, id, 'Awaited', { kind: 'CallModel', purpose: 'Summary', model, fromSeq, throughSeq: seqOf(seq), tools: tx.state.loadedTools });
  }

  /** `warned` is the loop pattern this round was warned about, if any: the OnLoopDetected hooks are told it. */
  function beginModelCall(tx: Tx, warned: Option<LoopPattern>): void {
    const loopHooks = warned.kind === 'Some' ? hooksAt(hooksOf(tx.state), 'OnLoopDetected', subject(undefined)) : [];
    const before = hooksAt(hooksOf(tx.state), 'BeforeModelCall', subject(undefined));
    const chain = [...loopHooks, ...before];
    const started = startGate(tx, chain, { kind: 'Hold', then: { kind: 'CallModel' } }, (ref) =>
      ref.point === 'OnLoopDetected' && warned.kind === 'Some'
        ? { point: 'OnLoopDetected', agent: self, role: role.name, pattern: warned.value, stage: 'Warned' }
        : beforeModelEvent(tx),
    );
    if (!started) issueModelCall(tx);
  }

  function beforeModelEvent(tx: Tx): HookEvent {
    return { point: 'BeforeModelCall', agent: self, role: role.name, modelTurn: tx.state.counters.modelTurnsSession + 1 };
  }

  function beginCompaction(tx: Tx): void {
    const chain = hooksAt(hooksOf(tx.state), 'BeforeCompaction', subject(undefined));
    const started = startGate(tx, chain, { kind: 'Hold', then: { kind: 'Compact' } }, () => ({
      point: 'BeforeCompaction',
      agent: self,
      role: role.name,
      contextTokens: tx.state.contextTokens,
    }));
    if (!started) issueSummaryCall(tx, { kind: 'NoSwitch' });
  }

  /**
   * Reads the project instructions at the start of an epoch, so they survive
   * compaction (C6). An agent that holds the skill index tool is shown the
   * index the same way: names and descriptions only, as data (A5).
   */
  function loadInstructions(tx: Tx): boolean {
    if (tx.state.instructions === 'Loaded') return false;
    const summary = tx.state.epoch.summary;
    const plan = parameters.compaction.mode === 'Handoff' && summary.kind === 'Summary' ? planFilePath(parameters.compaction.planDirectory, self) : undefined;
    const indexed = role.tools.includes(SKILL_INDEX) && parameters.tools.some((tool) => tool.name === SKILL_INDEX);
    if (parameters.projectInstructions.length === 0 && parameters.memory.kind === 'NoMemory' && plan === undefined && !indexed) return false;
    const read = (purpose: 'ProjectInstructions' | 'MemoryIndex', path: WorkspacePath, index: number): void => {
      const ref: CallRef = { kind: 'System', purpose, index };
      const id = effectId(tx.state.seq, 'fs');
      const invocation: ToolInvocation = { kind: 'File', tool: SYSTEM_READ, op: { kind: 'Read', path, range: { kind: 'Whole' } } };
      emit(tx, { kind: 'tool_call', effect: id, ref, invocation });
      push(tx, id, 'Awaited', {
        kind: 'WorkspaceOp',
        op: { kind: 'Fs', request: { kind: 'Read', layer: tx.state.layer, path, range: { kind: 'Whole' } }, render: 'ForModel' },
      });
    };
    if (plan !== undefined && summary.kind === 'Summary') {
      // 9.2: the handoff's summary becomes the plan file. The write is the core's own, so no policy rule is asked.
      const content = textPayload(summary.text);
      const id = effectId(tx.state.seq, 'fs');
      const op: FileOp = { kind: 'Write', path: plan, content, mode: 'CreateOrOverwrite' };
      emit(tx, { kind: 'tool_call', effect: id, ref: { kind: 'System', purpose: 'PlanFile', index: 0 }, invocation: { kind: 'File', tool: SYSTEM_WRITE, op } });
      push(tx, id, 'Awaited', {
        kind: 'WorkspaceOp',
        op: {
          kind: 'Fs',
          request: { kind: 'Write', layer: tx.state.layer, path: plan, content, mode: 'CreateOrOverwrite', protected: [], guard: { kind: 'Unguarded' } },
          render: 'ForModel',
        },
      });
    }
    if (indexed) {
      // A5: the skill index is shown the way the instructions are: names and descriptions only, as data.
      const ref: CallRef = { kind: 'System', purpose: 'SkillIndex', index: 0 };
      const id = effectId(tx.state.seq, 'tool');
      const args = jsonPayload('{}');
      emit(tx, { kind: 'tool_call', effect: id, ref, invocation: { kind: 'Opaque', tool: SKILL_INDEX, args } });
      push(tx, id, 'Awaited', { kind: 'RunTool', tool: SKILL_INDEX, args, caller: ref, layer: tx.state.layer });
    }
    parameters.projectInstructions.forEach((path, index) => read('ProjectInstructions', path, index));
    if (parameters.memory.kind === 'Directory') read('MemoryIndex', memoryIndexPath(parameters.memory.path), 0);
    return true;
  }

  /**
   * Seals a root agent's layer as a turn opens, before anything in the turn
   * writes (30.4): the sealed layer is what a rewind to this turn goes back
   * to. It is the core's own operation, asked under its effect id like the
   * agent's own snapshots, so it is asked again after a crash (O4).
   */
  function snapshotTurn(tx: Tx): boolean {
    if (parameters.task.kind !== 'Root') return false;
    if (tx.state.snapshotTurn === tx.state.counters.userTurns) return false;
    if (!turnSnapshotDue(parameters.turnSnapshots, tx.state.counters.userTurnStartedAt, tx.state.turnSnapshotAt)) return false;
    const id = effectId(tx.state.seq, 'fs');
    const op: FileOp = { kind: 'Snapshot', label: `turn ${tx.state.counters.userTurns}` };
    emit(tx, { kind: 'tool_call', effect: id, ref: { kind: 'System', purpose: 'TurnSnapshot', index: 0 }, invocation: { kind: 'File', tool: SYSTEM_WRITE, op } });
    push(tx, id, 'Awaited', { kind: 'WorkspaceOp', op: { kind: 'Fs', request: turnSnapshot(tx.state, op.label, id), render: 'ForModel' } });
    return true;
  }

  /** Retained: once the snapshot is taken, the workspace compacts the older ones under the same key (6.3). */
  function turnSnapshot(state: AgentState, label: string, key: EffectId): FsRequest {
    return { kind: 'SnapshotRetained', layer: state.layer, label, key, retention: parameters.retention };
  }

  /** The main line is free and a turn is open: check, then ask the model again (8.5). */
  function nextRound(tx: Tx, options: { readonly compaction: 'Check' | 'Skip' }): void {
    // The agent said it is blocked: the task ends, unless input it has not seen came in meanwhile (A2).
    const blocked = blockedThisRound(tx.state);
    if (blocked.kind === 'Some' && tx.state.unseen.kind === 'None') {
      gateStop(tx, { kind: 'Blocked', detail: blocked.value }, []);
      return;
    }
    const bound = boundBeforeModelCall(parameters, tx.state.counters, tx.at);
    if (bound.kind === 'Some') {
      hitBound(tx, bound.value);
      return;
    }
    const polled = boundOnPolls(parameters, tx.state.loop.polls);
    if (polled.kind === 'Some') {
      hitBound(tx, polled.value);
      return;
    }
    const denials = boundOnToolDenials(parameters, tx.state.counters);
    if (denials.kind === 'Some') {
      hitBound(tx, denials.value);
      return;
    }
    const verdict = judgeLoops(tx.state.loop, parameters.loops);
    if (verdict.kind === 'Stop') {
      emit(tx, {
        kind: 'loop_detected',
        pattern: verdict.finding.pattern,
        stage: 'Stopped',
        count: verdict.finding.count,
        detail: verdict.finding.detail,
      });
      stopForLoop(tx, verdict.finding.pattern);
      return;
    }
    if (snapshotTurn(tx)) return;
    if (loadInstructions(tx)) return;
    if (options.compaction === 'Check' && tx.state.contextTokens >= parameters.compaction.thresholdTokens) {
      beginCompaction(tx);
      return;
    }
    // A warning is logged (and so marked warned) only in the round that asks the model: a snapshot, the instructions or
    // a compaction that comes first leaves it to the next round, so the hooks are told it (H1).
    if (verdict.kind === 'Warn') {
      for (const finding of verdict.findings) {
        emit(tx, { kind: 'loop_detected', pattern: finding.pattern, stage: 'Warned', count: finding.count, detail: finding.detail });
      }
    }
    // The hooks are told the first pattern found; every one is in the log.
    beginModelCall(tx, verdict.kind === 'Warn' ? some(verdict.findings[0].pattern) : none);
  }

  /** The assistant message is recorded and its hooks have passed. */
  function afterModel(tx: Tx): void {
    const slots = topSlots(tx.state);
    if (slots.length === 0) {
      // Input that arrived while the model was answering has not been shown to it: the turn goes on (A2).
      if (tx.state.unseen.kind === 'None') finishTurn(tx);
      return;
    }
    const bound = boundOnToolCalls(parameters, slots.length);
    if (bound.kind === 'Some') hitBound(tx, bound.value);
  }

  function beforeChain(state: AgentState, invocation: ToolInvocation): readonly HookRef[] {
    const s = subject(invocation);
    const hooks = hooksOf(state);
    const chain = [...hooksAt(hooks, 'BeforeToolCall', s)];
    if (invocation.kind === 'Fetch') chain.push(...hooksAt(hooks, 'BeforeEgress', s));
    if (invocation.kind === 'Spawn') chain.push(...hooksAt(hooks, 'BeforeSpawn', s));
    return chain;
  }

  function afterChain(state: AgentState, invocation: ToolInvocation): readonly HookRef[] {
    const s = subject(invocation);
    // The egress hooks run first: what they are told includes the response status, known only as the call ends.
    const hooks = hooksOf(state);
    const chain = invocation.kind === 'Fetch' ? [...hooksAt(hooks, 'AfterEgress', s)] : [];
    chain.push(...hooksAt(hooks, 'AfterToolCall', s));
    return chain;
  }

  function beforeEvent(invocation: ToolInvocation, ref: HookRef): HookEvent {
    if (ref.point === 'BeforeEgress' && invocation.kind === 'Fetch') {
      return { point: 'BeforeEgress', agent: self, role: role.name, method: invocation.method, host: invocation.url.host, path: invocation.url.path };
    }
    if (ref.point === 'BeforeSpawn' && invocation.kind === 'Spawn') {
      return { point: 'BeforeSpawn', agent: self, role: role.name, brief: invocation.brief };
    }
    return { point: 'BeforeToolCall', agent: self, role: role.name, invocation };
  }

  function afterEvent(invocation: ToolInvocation, ref: HookRef, outcome: ToolOutcome, status: number): HookEvent {
    if (ref.point === 'AfterEgress' && invocation.kind === 'Fetch') {
      return { point: 'AfterEgress', agent: self, role: role.name, method: invocation.method, host: invocation.url.host, path: invocation.url.path, status };
    }
    return { point: 'AfterToolCall', agent: self, role: role.name, invocation, outcome: outcome.kind };
  }

  /** What the tool-call hooks are told once the egress hooks of the same call have passed. */
  function afterToolEvent(slot: Slot): HookEvent {
    const succeeded = (slot.stage.kind === 'AfterHooks' || slot.stage.kind === 'Done') && slot.stage.outcome.kind === 'Succeeded';
    return { point: 'AfterToolCall', agent: self, role: role.name, invocation: slot.invocation, outcome: succeeded ? 'Succeeded' : 'Failed' };
  }

  /** Returns a nested call's result to its program. Called after the result's event, which fixed its place in the order. */
  function hostReturn(tx: Tx, ref: CallRef, seq: number, result: HostCallResult): void {
    if (ref.kind !== 'Code') return;
    const exec = execSlot(tx.state, ref);
    if (exec === undefined || exec.stage.kind !== 'Running') return; // the program is gone; there is nothing to return to
    push(tx, effectId(seq, 'ret'), 'Detached', {
      kind: 'WorkspaceOp',
      op: { kind: 'HostReturn', execution: ref.execution, index: ref.index, order: returnOrder(exec, ref.index), result },
    });
  }

  function returnOrder(exec: Slot, index: number): number {
    const order = exec.stage.kind === 'Running' ? exec.stage.returns.indexOf(index) : -1;
    if (order < 0) throw new Error(`nested call ${index} has a result but no place in the return order`);
    return order;
  }

  /** Cuts a payload for a preview without splitting a UTF-8 sequence. */
  function preview(content: Payload): Payload {
    let end = Math.min(parameters.offloadPreviewBytes, content.bytes.length);
    while (end > 0 && ((content.bytes[end] ?? 0) & 0xc0) === 0x80) end--;
    return { mediaType: content.mediaType, bytes: content.bytes.slice(0, end) };
  }

  function completeSlot(tx: Tx, slot: Slot, content: Payload, ok: boolean, changes: readonly FileChange[], status: number): void {
    finishSlot(tx, slot, content, ok, changes, status, [], []);
  }

  /**
   * Records a call's result, offloading large output (C4), then runs the after hooks. `seen` is the file
   * content the call showed the agent or its own write left (PJ5); `images`, the images it showed (PJ3).
   */
  function finishSlot(
    tx: Tx,
    slot: Slot,
    content: Payload,
    ok: boolean,
    changes: readonly FileChange[],
    status: number,
    seen: readonly FileSeen[],
    images: readonly ImageRef[],
  ): void {
    const seq = tx.state.seq;
    let outcome: ToolOutcome;
    if (!ok) {
      outcome = { kind: 'Failed', content };
    } else if (slot.ref.kind === 'Model' && payloadSize(content) > parameters.offloadBytes) {
      // Named for the agent as well as the event: a child's layer is forked from its parent's and merged back
      // into it, so a name only one agent's sequence makes unique would replace, or conflict with, the other's.
      const pathText = offloadPath(self, seq);
      const path = WorkspacePath.parse(pathText);
      if (!path.ok) throw new Error(`cannot form an offload path from "${pathText}"`);
      push(tx, effectId(seq, 'offload'), 'Detached', {
        kind: 'WorkspaceOp',
        op: {
          kind: 'Fs',
          request: { kind: 'Write', layer: tx.state.layer, path: path.value, content, mode: 'CreateOrOverwrite', protected: [], guard: { kind: 'Unguarded' } },
          render: 'ForModel',
        },
      });
      const note = textPayload(
        `\n\n[output truncated: ${payloadSize(content)} bytes in total. The full output is in ${path.value}; read the part you need.]`,
      );
      const head = preview(content);
      const shown: Payload = { mediaType: content.mediaType, bytes: joinBytes(head.bytes, note.bytes) };
      outcome = {
        kind: 'Succeeded',
        content: shown,
        offload: { kind: 'Offloaded', path: path.value, bytes: payloadSize(content), hash: payloadHash(content) },
        changes,
        seen,
        images,
      };
    } else {
      outcome = { kind: 'Succeeded', content, offload: { kind: 'Inline' }, changes, seen, images };
    }
    emit(tx, { kind: 'tool_result', ref: slot.ref, outcome });
    hostReturn(tx, slot.ref, seq, ok ? { kind: 'Returned', content } : { kind: 'Failed', content });
    if (slot.ref.kind === 'System') {
      // A handoff whose plan was not written would continue from a file that is not there.
      if (slot.ref.purpose === 'PlanFile' && !ok) halt(tx, { kind: 'Failed', detail: `the handoff plan could not be written: ${payloadText(content)}` });
      return;
    }
    const chain = afterChain(tx.state, slot.invocation);
    startGate(tx, chain, { kind: 'Slot', ref: slot.ref, when: 'After' }, (ref) => afterEvent(slot.invocation, ref, outcome, status));
  }

  function denySlot(tx: Tx, slot: Slot, denial: Denial): void {
    const seq = tx.state.seq;
    emit(tx, { kind: 'policy_denied', ref: slot.ref, denial });
    hostReturn(tx, slot.ref, seq, { kind: 'Denied', denial });
  }

  /** `key` is the id of the effect that carries the request: the idempotency key of the layer operations. */
  function fsRequestFor(state: AgentState, op: FileOp, key: EffectId): Result<FsRequest, Denial> {
    const layer = state.layer;
    switch (op.kind) {
      case 'Read':
        return ok({ kind: 'Read', layer, path: op.path, range: op.range });
      case 'Write':
        return ok({ kind: 'Write', layer, path: op.path, content: op.content, mode: op.mode, protected: protectedZones(parameters.protection), guard: guardFor(state.files, op.path) });
      case 'Edit':
        return ok({
          kind: 'Edit',
          layer,
          path: op.path,
          find: op.find,
          replace: op.replace,
          occurrence: op.occurrence,
          guard: guardFor(state.files, op.path),
        });
      case 'Patch':
        return ok({ kind: 'Patch', layer, files: op.files, guards: guardsFor(state.files, op.files.flatMap(patchExistingPaths)) });
      case 'List':
        return ok({ kind: 'List', layer, path: op.path, depth: op.depth });
      case 'Glob':
        return ok({ kind: 'Glob', layer, base: op.base, pattern: op.pattern });
      case 'Grep':
        return ok({ kind: 'Grep', layer, base: op.base, pattern: op.pattern, caseSensitive: op.caseSensitive, glob: op.glob, limits: op.limits });
      case 'Stat':
        return ok({ kind: 'Stat', layer, path: op.path });
      case 'MakeDirectory':
        return ok({ kind: 'MakeDirectory', layer, path: op.path });
      // What a directory holds is known only to the workspace: it checks each file against the zones.
      case 'Remove':
        return ok({ kind: 'Remove', layer, path: op.path, recursive: op.recursive, protected: protectedZones(parameters.protection) });
      case 'Move':
        return ok({ kind: 'Move', layer, from: op.from, to: op.to, protected: protectedZones(parameters.protection) });
      case 'Snapshot':
        return ok({ kind: 'Snapshot', layer, label: op.label, key });
      case 'Rewind':
        return ok({ kind: 'Rewind', layer, to: op.to, key });
      case 'DiffChild': {
        const child = state.children.find((record) => record.id === op.child);
        if (child === undefined) return err({ kind: 'UnknownChild', child: op.child });
        return ok({ kind: 'Diff', layer: child.layer, against: child.base });
      }
      case 'MergeChild': {
        const child = state.children.find((record) => record.id === op.child);
        if (child === undefined) return err({ kind: 'UnknownChild', child: op.child });
        return ok({ kind: 'Merge', child: child.layer, into: layer });
      }
    }
  }

  /** Issues the effect for a call whose policy and hooks have passed. */
  function run(tx: Tx, slot: Slot): void {
    const invocation = slot.invocation;
    const seq = tx.state.seq;
    switch (invocation.kind) {
      case 'Invalid':
        completeSlot(tx, slot, textPayload(`invalid tool call "${invocation.tool}": ${invocation.problem}`), false, [], 0);
        return;
      case 'Blocked': {
        // The turn ends once this round's calls are done (`nextRound`); the stopping hooks may send the agent back first.
        emit(tx, { kind: 'tool_call', effect: effectId(seq, 'blocked'), ref: slot.ref, invocation });
        completeSlot(tx, slot, textPayload('Recorded. The task ends as blocked once the other calls of this round are done, unless a stopping check sends you back.'), true, [], 0);
        return;
      }
      case 'Todo': {
        emit(tx, { kind: 'tool_call', effect: effectId(seq, 'todo'), ref: slot.ref, invocation });
        completeSlot(tx, slot, textPayload(`todo list updated: ${invocation.items.length} items`), true, [], 0);
        return;
      }
      case 'Plan':
        beginPlan(tx, slot, invocation.plan);
        return;
      case 'File': {
        const id = effectId(seq, 'fs');
        const request = fsRequestFor(tx.state, invocation.op, id);
        if (!request.ok) {
          denySlot(tx, slot, request.error);
          return;
        }
        emit(tx, { kind: 'tool_call', effect: id, ref: slot.ref, invocation });
        push(tx, id, 'Awaited', {
          kind: 'WorkspaceOp',
          op: { kind: 'Fs', request: request.value, render: slot.ref.kind === 'Code' ? 'ForCode' : 'ForModel' },
        });
        return;
      }
      case 'Exec': {
        const id = effectId(seq, 'exec');
        emit(tx, { kind: 'tool_call', effect: id, ref: slot.ref, invocation });
        push(tx, id, 'Awaited', {
          kind: 'WorkspaceOp',
          op: { kind: 'Exec', request: execRequest(tx.state, id, invocation.program, tx.at, programAccess(parameters)) },
        });
        return;
      }
      case 'Fetch': {
        const id = effectId(seq, 'egress');
        emit(tx, { kind: 'tool_call', effect: id, ref: slot.ref, invocation });
        push(tx, id, 'Awaited', {
          kind: 'Egress',
          request: {
            caller: slot.ref.kind === 'Code' ? { kind: 'Sandbox', execution: slot.ref.execution } : { kind: 'Tool', effect: id },
            role: role.name,
            method: invocation.method,
            url: invocation.url,
            headers: invocation.headers,
            body: invocation.body,
          },
        });
        return;
      }
      case 'LoadTools': {
        // T4: the definitions appear in the next request; the answer only names them.
        const loadable = invocation.tools.filter((name) => role.tools.includes(name) && parameters.tools.some((tool) => tool.name === name && tool.loading === 'Deferred'));
        emit(tx, { kind: 'tool_call', effect: effectId(seq, 'load'), ref: slot.ref, invocation: { ...invocation, tools: loadable } });
        completeSlot(tx, slot, textPayload(renderLoadedTools(parameters.tools, parameters.sources, loadable)), true, [], 0);
        return;
      }
      case 'Opaque': {
        const id = effectId(seq, 'tool');
        emit(tx, { kind: 'tool_call', effect: id, ref: slot.ref, invocation });
        push(tx, id, 'Awaited', { kind: 'RunTool', tool: invocation.tool, args: invocation.args, caller: slot.ref, layer: tx.state.layer });
        return;
      }
      case 'Spawn':
        beginSpawn(tx, slot, invocation.brief);
        return;
      case 'SpawnWorkflow':
        beginSpawnWorkflow(tx, slot, invocation.workflow);
        return;
      case 'Send': {
        if (!knows(tx.state, invocation.to)) {
          denySlot(tx, slot, { kind: 'UnknownChild', child: invocation.to });
          return;
        }
        const recipient = tx.state.children.find((child) => child.id === invocation.to);
        if (recipient !== undefined && recipient.status.kind !== 'Running') {
          // A task that has ended takes no more mail (MA5): follow-up work is a new task.
          completeSlot(tx, slot, textPayload(`${invocation.to} has already ended and takes no more messages; spawn a new task for follow-up work`), false, [], 0);
          return;
        }
        const id = effectId(seq, 'mail');
        const body: MailBody = { kind: 'Text', text: invocation.text };
        const sent = emit(tx, { kind: 'mail_out', effect: id, to: invocation.to, body });
        push(tx, id, 'Detached', { kind: 'SendMail', to: invocation.to, body });
        push(tx, effectId(sent.seq, 'link'), 'Detached', {
          kind: 'RecordLink',
          record: { kind: 'Link', link: 'mail', source: self, target: invocation.to, event: { actor: self, seq: sent.seq }, detail: '' },
        });
        completeSlot(tx, slot, textPayload(`sent to ${invocation.to}`), true, [], 0);
        return;
      }
      case 'Cancel': {
        if (!tx.state.children.some((child) => child.id === invocation.child)) {
          denySlot(tx, slot, { kind: 'UnknownChild', child: invocation.child });
          return;
        }
        if (!tx.state.children.some((child) => child.id === invocation.child && child.status.kind === 'Running')) {
          completeSlot(tx, slot, textPayload(`${invocation.child} is not running; there is nothing to cancel`), true, [], 0);
          return;
        }
        const id = effectId(seq, 'mail');
        emit(tx, { kind: 'mail_out', effect: id, to: invocation.child, body: { kind: 'Cancel' } });
        push(tx, id, 'Detached', { kind: 'SendMail', to: invocation.child, body: { kind: 'Cancel' } });
        completeSlot(tx, slot, textPayload(`cancellation of ${invocation.child} requested`), true, [], 0);
        return;
      }
      case 'Wait': {
        const target = invocation.target;
        if (target.kind === 'Children') {
          const unknown = target.children.find((id) => !tx.state.children.some((child) => child.id === id));
          if (unknown !== undefined) {
            denySlot(tx, slot, { kind: 'UnknownChild', child: unknown });
            return;
          }
        } else if (tx.state.children.length === 0) {
          completeSlot(tx, slot, textPayload('there are no children to wait for'), false, [], 0);
          return;
        }
        // A plan's workflow is never done: waiting on it waits for its next task to end, and there must be one.
        const others = tx.state.children.filter((child) => !isPlanWorkflow(tx.state, child.id));
        const forPlan = target.kind === 'AnyChild' ? others.every((child) => child.status.kind !== 'Running' && child.status.kind !== 'Cancelling') : target.children.some((id) => isPlanWorkflow(tx.state, id));
        if (forPlan && !waitOver(tx.state, target) && planOutstanding(tx.state) === 0) {
          // What ended before the wait is in the conversation already.
          completeSlot(tx, slot, textPayload(`nothing to wait for: every task handed on has ended, and no other child is running.\n${planNow(tx.state)}`), true, [], 0);
          return;
        }
        if (waitOver(tx.state, target)) {
          completeSlot(tx, slot, textPayload(describeChildren(tx.state)), true, [], 0);
          return;
        }
        // Nothing is asked of any port: the slot is answered by the mail the children send.
        emit(tx, { kind: 'tool_call', effect: effectId(seq, 'wait'), ref: slot.ref, invocation });
        return;
      }
      case 'ListAgents':
        completeSlot(tx, slot, textPayload(describeChildren(tx.state)), true, [], 0);
        return;
    }
  }

  function knows(state: AgentState, id: ActorId): boolean {
    return state.children.some((child) => child.id === id) || (parameters.task.kind === 'Delegated' && parameters.task.parent === id);
  }

  function waitOver(state: AgentState, target: WaitTarget): boolean {
    // A child being cancelled has not reported yet; its report settles what it used.
    const reported = (child: AgentState['children'][number]): boolean => child.status.kind === 'Finished' || child.status.kind === 'Cancelled';
    const finished = (id: ActorId): boolean => state.children.some((child) => child.id === id && reported(child));
    // Waiting on a plan's workflow by name waits until every task handed on has ended (20.8).
    return target.kind === 'AnyChild' ? state.children.some(reported) : target.children.every((id) => (isPlanWorkflow(state, id) ? planOutstanding(state) === 0 : finished(id)));
  }

  function describeChildren(state: AgentState): string {
    if (state.children.length === 0) return '(no children)';
    return state.children
      .map((child) => {
        const status =
          child.status.kind === 'Running'
            ? 'running'
            : child.status.kind === 'Cancelling'
              ? 'being cancelled'
              : child.status.kind === 'Cancelled'
                ? 'cancelled'
                : child.status.succeeded
                  ? 'finished'
                  : 'failed';
        if (isPlanWorkflow(state, child.id)) return `${child.id}: the plan's workflow; ${planOutstanding(state)} of its tasks running`;
        return `${child.id}: ${status}; its changes are in layer ${child.layer}`;
      })
      .join('\n');
  }

  function depthOf(): number {
    return parameters.task.kind === 'Delegated' ? parameters.task.depth : 0;
  }

  /**
   * R3, L4: a brief may ask for no more than its writer has left. Tokens and
   * spend are then reserved; model turns and wall time are only narrowed, so
   * the sum over several children can exceed the parent's own remainder.
   */
  function fitsWhatIsLeft(tx: Tx, what: string, wanted: { readonly tokens: number; readonly spend: number; readonly wallMs: number; readonly modelTurns: number }): Result<true, Denial> {
    const left = remaining(parameters, tx.state.counters, tx.at);
    if (wanted.tokens > left.tokens || wanted.spend > left.spend) {
      return err({ kind: 'WouldWidenAuthority', detail: `${what} asks for more budget than this agent has left (${Math.max(0, left.tokens)} tokens, ${Math.max(0, left.spend)} micro-dollars)` });
    }
    if (wanted.modelTurns > left.modelTurns) {
      return err({ kind: 'WouldWidenAuthority', detail: `${what} asks for ${wanted.modelTurns} model turns; this agent has ${Math.max(0, left.modelTurns)} left` });
    }
    if (wanted.wallMs > left.wallMs) {
      return err({ kind: 'WouldWidenAuthority', detail: `${what} asks for ${wanted.wallMs} ms of wall time; this agent has ${Math.max(0, left.wallMs)} ms left` });
    }
    return ok(true);
  }

  /**
   * R3: a brief cannot give what its writer lacks. Its write scope must be
   * writable by this agent, and each executable check must be a program this
   * agent could run itself, with the executor it names.
   */
  function briefWithinAuthority(what: string, brief: Brief, ref: CallRef): Result<true, Denial> {
    // What the child would hold (L4). Only its grants matter here, so its place and layer are this agent's.
    const child = childParameters(parameters, parameters.self, brief, parameters.layer, 0, parameters.self, [], parameters.decisionSettings);
    if (!child.ok) return err({ kind: 'RoleNotInCatalogue', role: child.error.role });
    if (brief.boundaries.kind === 'WriteScope') {
      for (const path of brief.boundaries.paths) {
        if (!mayWrite(parameters, path).ok) {
          return err({ kind: 'WouldWidenAuthority', detail: `${what} has a write scope that includes ${path}, which this agent may not write` });
        }
      }
    }
    for (const check of brief.acceptance) {
      if (check.kind !== 'Executable') continue;
      // A check runs as the child and holds no grant the child lacks (and the child holds none this agent lacks).
      const allowed = authorize(child.value, { kind: 'Exec', tool: check.tool, program: check.program }, ref);
      if (!allowed.ok) {
        return err({ kind: 'WouldWidenAuthority', detail: `${what} has the acceptance check "${check.name}", which runs with ${check.tool}; role "${brief.role.role}" may not use that tool here` });
      }
    }
    return ok(true);
  }

  function execRequest(state: AgentState, id: EffectId, program: Program, time: Millis, access: ProgramAccess): ExecRequest {
    return {
      execution: id,
      layer: state.layer,
      cwd: parameters.workingDirectory,
      program,
      limits: parameters.processLimits,
      seed: { time, random: seedOf(id) },
      access,
    };
  }

  /** Spawning (MA1, MA4): seal this agent's layer, fork the child's from it, then start the child. */
  function beginSpawn(tx: Tx, slot: Slot, brief: Brief): void {
    const within = briefWithinAuthority('the brief', brief, slot.ref);
    if (!within.ok) {
      denySlot(tx, slot, within.error);
      return;
    }
    if (depthOf() + 1 > parameters.bounds.spawnDepth) {
      hitBound(tx, { bound: 'SpawnDepth', limit: parameters.bounds.spawnDepth, value: depthOf() + 1 });
      return;
    }
    if (!withinSpawns(tx, 1)) return;
    const fits = fitsWhatIsLeft(tx, 'the brief', { tokens: brief.budget.tokens, spend: brief.budget.spend, wallMs: brief.budget.wallMs, modelTurns: brief.stepCap });
    if (!fits.ok) {
      denySlot(tx, slot, fits.error);
      return;
    }
    const id = effectId(tx.state.seq, 'fs');
    emit(tx, { kind: 'tool_call', effect: id, ref: slot.ref, invocation: slot.invocation });
    push(tx, id, 'Awaited', { kind: 'WorkspaceOp', op: { kind: 'Fs', request: spawnSnapshot(tx.state, id), render: 'ForModel' } });
  }

  function spawnSnapshot(state: AgentState, key: EffectId): FsRequest {
    return { kind: 'Snapshot', layer: state.layer, label: `before spawning ${childIdFor(state)}`, key };
  }

  function spawnFork(state: AgentState, key: EffectId): FsRequest {
    return { kind: 'Fork', base: state.lastSealed, label: childIdFor(state), key };
  }

  function workflowSnapshot(state: AgentState, key: EffectId): FsRequest {
    return { kind: 'Snapshot', layer: state.layer, label: `start of workflow ${workflowIdFor(state)}`, key };
  }

  /** The second step of a spawn is told apart from the first by its effect id, so a restart can repeat the right one. */
  const FORK_TAG = 'fork';

  function isForkStep(id: EffectId): boolean {
    return id.endsWith(`:${FORK_TAG}`);
  }

  function childIdFor(state: AgentState): ActorId {
    const text = `${self}.${state.counters.spawns + 1}`;
    if (ActorId.is(text)) return text;
    throw new Error(`cannot form a child id from "${text}"`);
  }

  function onSpawnStep(tx: Tx, slot: Slot, brief: Brief, reply: FsReply): void {
    if (reply.kind === 'Snapshotted') {
      emit(tx, { kind: 'layer_changed', layer: reply.opened, sealed: reply.sealed, cause: 'Snapshot' });
      const id = effectId(tx.state.seq, FORK_TAG);
      emit(tx, { kind: 'tool_call', effect: id, ref: slot.ref, invocation: slot.invocation });
      push(tx, id, 'Awaited', { kind: 'WorkspaceOp', op: { kind: 'Fs', request: spawnFork(tx.state, id), render: 'ForModel' } });
      return;
    }
    if (reply.kind !== 'Forked') {
      completeSlot(tx, slot, textPayload(`the workspace could not prepare a layer for the child (${reply.kind})`), false, [], 0);
      return;
    }
    const child = childIdFor(tx.state);
    const base = tx.state.lastSealed;
    const spawned = emit(tx, { kind: 'spawn', child, what: 'Agent', role: brief.role.role, briefHash: briefHash(brief), layer: reply.opened, base, budget: brief.budget });
    push(tx, effectId(spawned.seq, 'spawn'), 'Detached', { kind: 'SpawnAgent', child, layer: reply.opened, depth: depthOf() + 1, what: { kind: 'Agent', brief, inputs: [] } });
    // G3: the event that creates a conversation and the effects that record its links commit together.
    push(tx, effectId(spawned.seq, 'link0'), 'Detached', {
      kind: 'RecordLink',
      record: { kind: 'Link', link: 'spawned', source: self, target: child, event: { actor: self, seq: spawned.seq }, detail: brief.role.role },
    });
    push(tx, effectId(spawned.seq, 'link1'), 'Detached', {
      kind: 'RecordLink',
      record: { kind: 'Link', link: 'workspace_base', source: child, target: self, event: { actor: self, seq: spawned.seq }, detail: base },
    });
    completeSlot(tx, slot, textPayload(`spawned ${child} as "${brief.role.role}". It runs in the background in its own layer; its result arrives as mail. Use wait to block until it reports.`), true, [], 0);
  }

  /** Whether `more` agents may be started within `spawnsPerAgent` (R1); the bound is hit when not. */
  function withinSpawns(tx: Tx, more: number): boolean {
    const after = agentsStarted(tx.state.counters) + more;
    if (after <= parameters.bounds.spawnsPerAgent) return true;
    hitBound(tx, { bound: 'SpawnsPerAgent', limit: parameters.bounds.spawnsPerAgent, value: after });
    return false;
  }

  /** Spawning a workflow (MA6): seal this agent's layer as the workflow's starting snapshot, then start the workflow actor. */
  function beginSpawnWorkflow(tx: Tx, slot: Slot, workflow: Workflow): void {
    // Nesting counts against the depth limit (20.5): the workflow is one level, its nodes another.
    if (depthOf() + 2 > parameters.bounds.spawnDepth) {
      hitBound(tx, { bound: 'SpawnDepth', limit: parameters.bounds.spawnDepth, value: depthOf() + 2 });
      return;
    }
    // The workflow is one agent started, and each of its nodes another (20.8).
    if (!withinSpawns(tx, 1 + workflow.nodes.length)) return;
    const fits = fitsWhatIsLeft(tx, 'the workflow', { tokens: workflow.budget.tokens, spend: workflow.budget.spend, wallMs: workflow.budget.wallMs, modelTurns: 0 });
    if (!fits.ok) {
      denySlot(tx, slot, fits.error);
      return;
    }
    for (const node of workflow.nodes) {
      const what = `node "${node.id}"`;
      const within = briefWithinAuthority(what, node.brief, slot.ref);
      const nodeFits = within.ok
        ? fitsWhatIsLeft(tx, what, { tokens: node.brief.budget.tokens, spend: node.brief.budget.spend, wallMs: node.brief.budget.wallMs, modelTurns: node.brief.stepCap })
        : within;
      if (!nodeFits.ok) {
        denySlot(tx, slot, nodeFits.error);
        return;
      }
    }
    const id = effectId(tx.state.seq, 'fs');
    emit(tx, { kind: 'tool_call', effect: id, ref: slot.ref, invocation: slot.invocation });
    push(tx, id, 'Awaited', { kind: 'WorkspaceOp', op: { kind: 'Fs', request: workflowSnapshot(tx.state, id), render: 'ForModel' } });
  }

  function workflowIdFor(state: AgentState): ActorId {
    const text = `${self}.w${state.counters.spawns + 1}`;
    if (ActorId.is(text)) return text;
    throw new Error(`cannot form a workflow id from "${text}"`);
  }

  function onWorkflowSnapshot(tx: Tx, slot: Slot, workflow: Workflow, reply: FsReply): void {
    if (reply.kind !== 'Snapshotted') {
      completeSlot(tx, slot, textPayload(`the workspace could not take the workflow's starting snapshot (${reply.kind})`), false, [], 0);
      return;
    }
    const child = workflowIdFor(tx.state);
    emit(tx, { kind: 'layer_changed', layer: reply.opened, sealed: reply.sealed, cause: 'Snapshot' });
    const spawned = emit(tx, { kind: 'spawn', child, what: 'Workflow', role: WORKFLOW_ROLE, briefHash: invocationHash(slot.invocation), layer: reply.sealed, base: reply.sealed, budget: workflow.budget });
    push(tx, effectId(spawned.seq, 'spawn'), 'Detached', { kind: 'SpawnAgent', child, layer: reply.sealed, depth: depthOf() + 1, what: { kind: 'Workflow', workflow } });
    push(tx, effectId(spawned.seq, 'link0'), 'Detached', {
      kind: 'RecordLink',
      record: { kind: 'Link', link: 'spawned', source: self, target: child, event: { actor: self, seq: spawned.seq }, detail: 'workflow' },
    });
    completeSlot(tx, slot, textPayload(`spawned workflow ${child} with ${workflow.nodes.length} nodes. It runs in the background; its one result arrives as mail. Use wait to block until it reports.`), true, [], 0);
  }

  /**
   * The plan is checked whole. Delegated tasks whose turn has come are handed
   * on once this agent's layer is sealed, so that they start from its files:
   * the first ones spawn the plan's workflow, and later ones grow it.
   */
  function beginPlan(tx: Tx, slot: Slot, plan: Plan): void {
    const checked = checkPlan(tx.state.plan, plan);
    if (!checked.ok) {
      completeSlot(tx, slot, textPayload(`the plan was not changed: ${checked.error}`), false, [], 0);
      return;
    }
    const known = tx.state.plan.kind === 'Some' ? tx.state.plan.value : undefined;
    const record: PlanRecord = { plan, workflow: known?.workflow ?? none, released: known?.released ?? [], reports: known?.reports ?? [] };
    const handing = releasable(record);
    if (handing.length > 0) {
      if (record.workflow.kind === 'None') {
        // The workflow is one level of nesting and its tasks another (20.5).
        if (depthOf() + 2 > parameters.bounds.spawnDepth) {
          hitBound(tx, { bound: 'SpawnDepth', limit: parameters.bounds.spawnDepth, value: depthOf() + 2 });
          return;
        }
      }
      // The plan's workflow, the first time, is one agent started, and each task handed on another (20.8).
      const delegatedNow = handing.filter((id) => plan.tasks.some((task) => task.id === id && task.work.kind === 'Delegated')).length;
      if (!withinSpawns(tx, (record.workflow.kind === 'None' ? 1 : 0) + delegatedNow)) return;
      // What the tasks handed on now may use is reserved from what this agent has left, until each reports.
      const shares = sharesOf(plan, handing);
      const fits = fitsWhatIsLeft(tx, `the tasks handed on (${handing.join(', ')})`, { tokens: shares.tokens, spend: shares.spend, wallMs: 0, modelTurns: 0 });
      if (!fits.ok) {
        denySlot(tx, slot, fits.error);
        return;
      }
      for (const id of handing) {
        const task = plan.tasks.find((candidate) => candidate.id === id);
        if (task === undefined || task.work.kind !== 'Delegated') continue;
        const what = `task "${id}"`;
        const within = briefWithinAuthority(what, task.work.brief, slot.ref);
        const fits = within.ok ? fitsWhatIsLeft(tx, what, { tokens: task.work.brief.budget.tokens, spend: task.work.brief.budget.spend, wallMs: task.work.brief.budget.wallMs, modelTurns: task.work.brief.stepCap }) : within;
        if (!fits.ok) {
          denySlot(tx, slot, fits.error);
          return;
        }
      }
    }
    const id = effectId(tx.state.seq, handing.length > 0 ? 'fs' : 'plan');
    emit(tx, { kind: 'tool_call', effect: id, ref: slot.ref, invocation: slot.invocation });
    emit(tx, { kind: 'plan_changed', plan });
    // The tasks this plan cancels that are still running are stopped; each one's end is reported as any other's.
    const stopping = plan.tasks.flatMap((task) => {
      if (task.work.kind !== 'Delegated' || !task.work.cancelled || record.reports.some((report) => report.task === task.id)) return [];
      const was = known?.plan.tasks.find((candidate) => candidate.id === task.id);
      return was !== undefined && was.work.kind === 'Delegated' && was.work.cancelled ? [] : [task.id];
    });
    if (stopping.length > 0 && record.workflow.kind === 'Some') {
      const workflow = record.workflow.value;
      const mail = effectId(tx.state.seq, 'mail');
      const body: MailBody = { kind: 'PlanCancel', tasks: stopping };
      emit(tx, { kind: 'mail_out', effect: mail, to: workflow, body });
      push(tx, mail, 'Detached', { kind: 'SendMail', to: workflow, body });
    }
    if (handing.length === 0) {
      completeSlot(tx, slot, textPayload(planNow(tx.state)), true, [], 0);
      return;
    }
    push(tx, id, 'Awaited', { kind: 'WorkspaceOp', op: { kind: 'Fs', request: planSnapshot(tx.state, handing, id), render: 'ForModel' } });
  }

  /** `handing`: the tasks of the recorded plan whose turn has come, which the snapshot is taken to hand on. */
  function planSnapshot(state: AgentState, handing: readonly string[], key: EffectId): FsRequest {
    return { kind: 'Snapshot', layer: state.layer, label: `before handing on ${handing.join(', ')}`, key };
  }

  function planNow(state: AgentState): string {
    return state.plan.kind === 'Some' ? renderPlan(state.plan.value) : 'no plan';
  }

  /** With this agent's layer sealed, the tasks whose turn has come are handed on: in a new workflow, or by growing the one there is. */
  function onPlanSnapshot(tx: Tx, slot: Slot, reply: FsReply): void {
    if (reply.kind !== 'Snapshotted' || tx.state.plan.kind === 'None') {
      completeSlot(tx, slot, textPayload(`the plan was changed, but no task could be handed on: this agent's layer could not be sealed (${reply.kind}). Write the plan again to try once more.`), false, [], 0);
      return;
    }
    emit(tx, { kind: 'layer_changed', layer: reply.opened, sealed: reply.sealed, cause: 'Snapshot' });
    const record = tx.state.plan.value;
    const plan = record.plan;
    const handing = releasable(record);
    const start = record.workflow.kind === 'None';
    // The first tasks start from the workflow's start, which is this layer; later ones from this layer by name.
    const planner: NodeBase = start ? { kind: 'Start' } : { kind: 'Layer', layer: reply.sealed };
    const tasks: ReleasedTask[] = [];
    for (const id of handing) {
      const task = plan.tasks.find((candidate) => candidate.id === id);
      if (task !== undefined) tasks.push({ task: id, base: baseOf(task, planner) });
    }
    const spec = planWorkflow(plan, [...record.released, ...tasks]);
    if (!spec.ok) {
      completeSlot(tx, slot, textPayload(`the plan was changed, but its tasks could not be handed on: ${spec.error}`), false, [], 0);
      return;
    }
    if (record.workflow.kind === 'None') {
      const child = workflowIdFor(tx.state);
      // Nothing is reserved for the workflow itself: each task's share is, as it is handed on.
      const spawned = emit(tx, { kind: 'spawn', child, what: 'Workflow', role: PLAN_ROLE, briefHash: invocationHash(slot.invocation), layer: reply.sealed, base: reply.sealed, budget: { ...plan.budget, tokens: NO_TOKENS, spend: NO_SPEND } });
      push(tx, effectId(spawned.seq, 'spawn'), 'Detached', { kind: 'SpawnAgent', child, layer: reply.sealed, depth: depthOf() + 1, what: { kind: 'Workflow', workflow: spec.value } });
      push(tx, effectId(spawned.seq, 'link0'), 'Detached', {
        kind: 'RecordLink',
        record: { kind: 'Link', link: 'spawned', source: self, target: child, event: { actor: self, seq: spawned.seq }, detail: 'plan' },
      });
      emit(tx, { kind: 'plan_released', workflow: child, tasks, reserved: sharesOf(plan, handing) });
    } else {
      const workflow = record.workflow.value;
      emit(tx, { kind: 'plan_released', workflow, tasks, reserved: sharesOf(plan, handing) });
      const mail = effectId(tx.state.seq, 'mail');
      const body: MailBody = { kind: 'PlanGrow', workflow: spec.value };
      emit(tx, { kind: 'mail_out', effect: mail, to: workflow, body });
      push(tx, mail, 'Detached', { kind: 'SendMail', to: workflow, body });
    }
    completeSlot(tx, slot, textPayload(`${planNow(tx.state)}\nHanded on: ${handing.join(', ')}. Each task's end arrives as mail; it opens a turn when you have stopped, and ends a wait.`), true, [], 0);
  }

  /** How many tasks of the plan have been handed on and have not ended. */
  function planOutstanding(state: AgentState): number {
    if (state.plan.kind === 'None') return 0;
    const record = state.plan.value;
    return record.released.filter((entry) => !record.reports.some((report) => report.task === entry.task)).length;
  }

  function isPlanWorkflow(state: AgentState, id: ActorId): boolean {
    return state.plan.kind === 'Some' && state.plan.value.workflow.kind === 'Some' && state.plan.value.workflow.value === id;
  }

  /** A task of the plan ended: a wait for any child is answered, and a wait on the plan's workflow once nothing of it runs. */
  function settlePlanWaits(tx: Tx): void {
    for (const slot of topSlots(tx.state)) {
      if (slot.invocation.kind !== 'Wait' || slot.stage.kind !== 'Running') continue;
      const target = slot.invocation.target;
      if (target.kind === 'AnyChild' || waitOver(tx.state, target)) {
        completeSlot(tx, slot, textPayload(`${planNow(tx.state)}\n${describeChildren(tx.state)}`), true, [], 0);
      }
    }
  }

  /** Answers every wait whose children have now reported. */
  function settleWaits(tx: Tx): void {
    for (const slot of topSlots(tx.state)) {
      if (slot.invocation.kind === 'Wait' && slot.stage.kind === 'Running' && waitOver(tx.state, slot.invocation.target)) {
        completeSlot(tx, slot, textPayload(describeChildren(tx.state)), true, [], 0);
      }
    }
  }

  /** What the work is for and the checks that say it is done: a delegated task's (MA12), or the goal of a root session's turn (30.4). */
  function acceptanceOf(state: AgentState): Option<Goal> {
    if (parameters.task.kind === 'Delegated') return some({ objective: parameters.task.brief.objective, acceptance: parameters.task.brief.acceptance });
    return state.goal;
  }

  /** MA12, 30.4: the acceptance checks run in the sandbox, against the agent's layer, when its work would end. */
  function beginChecks(tx: Tx): boolean {
    if (tx.state.completion === 'Verifying' || acceptanceOf(tx.state).kind === 'None') return false;
    return runNextCheck(tx);
  }

  /**
   * Starts the next check that has not run. They run one at a time. The
   * executable ones go first, and observe: a check may read what the task may
   * read and may write nothing, whether directly or through the tools it calls.
   * The model-judged ones follow, and only while no check has failed: a task
   * that has already failed is not judged at a cost.
   */
  function runNextCheck(tx: Tx): boolean {
    const goal = acceptanceOf(tx.state);
    if (goal.kind === 'None') return false;
    const checks = topSlots(tx.state).filter((slot) => slot.ref.kind === 'System' && slot.ref.purpose === 'AcceptanceCheck');
    const ran = new Set(checks.flatMap((slot) => (slot.ref.kind === 'System' ? [slot.ref.index] : [])));
    const acceptance = goal.value.acceptance;
    for (let index = 0; index < acceptance.length; index++) {
      const check = acceptance[index];
      if (check === undefined || check.kind !== 'Executable' || ran.has(index)) continue;
      const id = effectId(tx.state.seq, 'check');
      const ref: CallRef = { kind: 'System', purpose: 'AcceptanceCheck', index };
      emit(tx, { kind: 'tool_call', effect: id, ref, invocation: { kind: 'Exec', tool: SYSTEM_CHECK, program: check.program } });
      push(tx, id, 'Awaited', { kind: 'WorkspaceOp', op: { kind: 'Exec', request: execRequest(tx.state, id, check.program, tx.at, checkAccess()) } });
      return true;
    }
    if (checks.some((slot) => slot.stage.kind === 'Done' && slot.stage.outcome.kind !== 'Succeeded')) return false;
    for (let index = 0; index < acceptance.length; index++) {
      const check = acceptance[index];
      if (check === undefined || check.kind !== 'ModelJudged' || ran.has(index)) continue;
      const id = effectId(tx.state.seq, 'check');
      const ref: CallRef = { kind: 'System', purpose: 'AcceptanceCheck', index };
      const invocation: JudgeInvocation = { kind: 'Judge', tool: SYSTEM_JUDGE, name: check.name, criterion: check.criterion };
      emit(tx, { kind: 'tool_call', effect: id, ref, invocation });
      push(tx, id, 'Awaited', judgeEffect(tx.state, goal.value.objective, invocation, id));
      return true;
    }
    return false;
  }

  /** The same effect whenever it is asked for: after a restart it is issued again under its id (8.6). */
  function judgeEffect(state: AgentState, objective: string, invocation: JudgeInvocation, id: EffectId): Extract<EffectBody, { readonly kind: 'Judge' }> {
    return {
      kind: 'Judge',
      model: parameters.judge.model,
      role: parameters.judge.name,
      objective,
      name: invocation.name,
      criterion: invocation.criterion,
      answer: state.lastReply,
      layer: state.layer,
      throughSeq: seqOfModelCall(id),
    };
  }

  function checkAccess(): ProgramAccess {
    return { readable: programAccess(parameters).readable, writable: [], protected: [] };
  }

  /**
   * The checks have all ended. For a delegated task, a failed check fails the
   * task and passed ones make its result verified (MA13). For a goal, a failed
   * check sends the model back to work with the failures, within the turn's
   * bounds, and passed ones let the turn end, if the stopping hooks agree (30.4).
   */
  function concludeChecks(tx: Tx): void {
    const goal = acceptanceOf(tx.state);
    if (goal.kind === 'None') return;
    const passed: string[] = [];
    const failed: string[] = [];
    let executed = false;
    for (const slot of topSlots(tx.state)) {
      if (slot.ref.kind !== 'System' || slot.ref.purpose !== 'AcceptanceCheck' || slot.stage.kind !== 'Done') continue;
      const check: AcceptanceCheck | undefined = goal.value.acceptance[slot.ref.index];
      const name = check === undefined ? `check ${slot.ref.index}` : check.name;
      if (slot.stage.outcome.kind === 'Succeeded') {
        passed.push(name);
        if (slot.invocation.kind === 'Exec') executed = true;
      }
      // A judge's reasons go to whoever handed out the task: it cannot read this conversation (G7).
      else if (slot.invocation.kind === 'Judge' && slot.stage.outcome.kind === 'Failed') failed.push(`${name} (${payloadText(slot.stage.outcome.content)})`);
      else failed.push(name);
    }
    const failures: Option<NonEmptyArray<string>> = nonEmpty(failed);
    if (failures.kind === 'Some' && parameters.task.kind === 'Root') {
      // The goal is not met: the model is told why and works on, until the checks pass or a bound stops it.
      emit(tx, { kind: 'goal_unmet', failed: failures.value });
      nextRound(tx, { compaction: 'Check' });
      return;
    }
    if (failures.kind === 'Some') {
      halt(tx, { kind: 'Failed', detail: `acceptance check failed: ${failed.join(', ')}` });
      return;
    }
    if (tx.state.unseen.kind === 'Since') {
      // Input arrived while the checks ran. The task is not over until the model has seen it; the checks run again then.
      nextRound(tx, { compaction: 'Check' });
      return;
    }
    if (parameters.task.kind === 'Root') {
      gateStop(tx, { kind: 'Completed' }, passed);
      return;
    }
    // MA13: an economy-tier result that no executable check passed stays unverified, whatever a judge said of it.
    halt(tx, { kind: 'Completed' }, executed || role.tier === 'lead' ? { kind: 'Verified', checks: passed } : { kind: 'Unverified' });
  }

  /** Starts a call: policy first, then its hooks, then the effect (8.5). */
  function start(tx: Tx, slot: Slot): void {
    if (slot.stage.kind === 'Cleared') {
      run(tx, slot);
      return;
    }
    if (slot.ref.kind === 'Model' && tx.state.steering === 'Interrupted') {
      emit(tx, { kind: 'tool_result', ref: slot.ref, outcome: { kind: 'Failed', content: textPayload('not run: a user message interrupted this turn') } });
      return;
    }
    const allowed = authorize(parameters, slot.invocation, slot.ref);
    if (!allowed.ok) {
      denySlot(tx, slot, allowed.error);
      return;
    }
    // 30.2: a skill in use narrows the role's tools further; it never adds one.
    const scope = tx.state.skills;
    if (scope.kind === 'Scoped' && slot.invocation.kind !== 'Invalid' && !scopeAllows(scope, slot.invocation.tool)) {
      denySlot(tx, slot, { kind: 'ToolNotAllowedBySkill', tool: slot.invocation.tool, skills: scope.skills });
      return;
    }
    const chain = slot.invocation.kind === 'Invalid' ? [] : beforeChain(tx.state, slot.invocation);
    const started = startGate(tx, chain, { kind: 'Slot', ref: slot.ref, when: 'Before' }, (ref) => beforeEvent(slot.invocation, ref));
    if (!started) run(tx, slot);
  }

  /**
   * The next call that may start. Read-only calls run together; a mutating
   * call runs alone, in order (8.5).
   */
  function nextStartable(slots: readonly Slot[]): Slot | undefined {
    let earlierAllDone = true;
    let earlierAllReadOnly = true;
    for (const slot of slots) {
      if (slot.stage.kind === 'Done') continue;
      const readOnly = invocationAccess(parameters, slot.invocation) === 'ReadOnly';
      if (slot.stage.kind === 'Queued' || slot.stage.kind === 'Cleared') {
        if (earlierAllDone || (readOnly && earlierAllReadOnly)) return slot;
      }
      earlierAllDone = false;
      if (!readOnly) earlierAllReadOnly = false;
    }
    return undefined;
  }

  function schedule(tx: Tx): void {
    for (;;) {
      // A hook holding the main line holds the calls too: those of a model answer wait for its hooks (H3).
      if (tx.state.hold.kind === 'Held') return;
      if (tx.state.phase.kind !== 'AwaitingTools') return;
      let picked = nextStartable(tx.state.phase.slots);
      if (picked === undefined) {
        for (const slot of tx.state.phase.slots) {
          if (slot.stage.kind !== 'Running') continue;
          picked = nextStartable(slot.stage.nested);
          if (picked !== undefined) break;
        }
      }
      if (picked === undefined) return;
      start(tx, picked);
    }
  }

  function roundOpen(state: AgentState): boolean {
    if (state.hold.kind === 'Held') return false;
    // What the hooks beside the main line add belongs in the next model call, so it waits for them (26.4).
    if (state.asides.length > 0) return false;
    if (state.phase.kind === 'Ready') return true;
    return state.phase.kind === 'AwaitingTools' && state.phase.slots.every((slot) => slot.stage.kind === 'Done');
  }

  /** Drives the main line as far as it can go without waiting. */
  function advance(tx: Tx): void {
    schedule(tx);
    if (roundOpen(tx.state)) {
      if (tx.state.completion !== 'Verifying') nextRound(tx, { compaction: 'Check' });
      else if (!runNextCheck(tx)) concludeChecks(tx);
    }
    schedule(tx);
  }

  function changesOf(reply: FsReply): readonly FileChange[] {
    switch (reply.kind) {
      case 'Written':
      case 'Edited':
      case 'DirectoryMade':
        return [reply.change];
      case 'Removed':
      case 'Moved':
      case 'Patched':
        return reply.changes;
      case 'Merged':
        // A child's offloaded output is the core's own record of its results, never a change a tool made: the
        // child's log does not count it, so its parent's does not either (C4). The files still arrive with the merge.
        return reply.changes.filter((change) => !isOffloaded(change.path));
      case 'ReadDone':
      case 'Listed':
      case 'Globbed':
      case 'Grepped':
      case 'Statted':
      case 'Snapshotted':
      case 'Rewound':
      case 'Forked':
      case 'ImportProgress':
      case 'FileVersions':
      case 'Diffed':
      case 'Sealed':
      case 'SnapshotsDescribed':
      case 'FsFailed':
        return [];
    }
  }

  /** What a reply showed the agent of a file, or left there by its own hand (PJ5). */
  function seenOf(reply: FsReply, changes: readonly FileChange[]): readonly FileSeen[] {
    switch (reply.kind) {
      case 'ReadDone':
        return reply.info.content.kind === 'FileContent' ? [{ path: reply.info.path, hash: reply.info.content.hash }] : [];
      case 'Written':
      case 'Edited':
      case 'Patched':
        return changes.flatMap((change): FileSeen[] => {
          if (change.kind === 'Added') return [{ path: change.path, hash: change.hash }];
          if (change.kind === 'Modified') return [{ path: change.path, hash: change.after }];
          return [];
        });
      default:
        return [];
    }
  }

  function onSlotAnswer(tx: Tx, slot: Slot, message: AgentMessage): void {
    switch (message.kind) {
      case 'WorkspaceResult': {
        const body = message.body;
        switch (body.kind) {
          case 'Fs': {
            if (body.reply.kind === 'FsFailed') {
              const error = body.reply.error;
              const stale = error.kind === 'ChangedSinceRead' ? ` (${describeStaleRecord(tx.state.files, error.path)})` : '';
              completeSlot(tx, slot, textPayload(`${describeFsError(error)}${stale}`), false, [], 0);
              return;
            }
            if (slot.invocation.kind === 'Spawn') {
              onSpawnStep(tx, slot, slot.invocation.brief, body.reply);
              return;
            }
            if (slot.invocation.kind === 'SpawnWorkflow') {
              onWorkflowSnapshot(tx, slot, slot.invocation.workflow, body.reply);
              return;
            }
            if (slot.invocation.kind === 'Plan') {
              onPlanSnapshot(tx, slot, body.reply);
              return;
            }
            if (body.reply.kind === 'Snapshotted') {
              emit(tx, { kind: 'layer_changed', layer: body.reply.opened, sealed: body.reply.sealed, cause: 'Snapshot' });
            }
            if (body.reply.kind === 'Rewound' && slot.invocation.kind === 'File' && slot.invocation.op.kind === 'Rewind') {
              emit(tx, { kind: 'layer_changed', layer: body.reply.opened, sealed: slot.invocation.op.to, cause: 'Rewind' });
            }
            const changes = changesOf(body.reply);
            finishSlot(tx, slot, body.content, true, changes, 0, seenOf(body.reply, changes), body.images);
            return;
          }
          case 'HostCall':
            onHostCall(tx, slot, message, body.index, body.invocation, body.argHash);
            return;
          case 'ProcessEnded': {
            if (body.end.kind === 'Killed' && slot.stage.kind === 'Running') {
              emit(tx, { kind: 'process_killed', execution: slot.stage.effect, detail: body.end.detail });
            }
            const ok = body.end.kind === 'Exited' && body.end.code === 0;
            completeSlot(tx, slot, body.content, ok, body.changes, 0);
            return;
          }
        }
        return;
      }
      case 'JudgeResult': {
        // The decision, if one was asked for, is already in the log: `onAnswer` records it for every answer.
        const first: JudgeStep = message.decision.kind === 'Asked' ? judgeStep(message.decision.record) : { kind: 'AskJudge' };
        if (first.kind !== 'AskJudge') {
          // DM7: the decision model settled the check, and the result says so.
          completeSlot(tx, slot, textPayload(first.reason), first.kind === 'Pass', [], 0);
          return;
        }
        if (message.result.kind === 'NotAsked') {
          // Nothing settled the check and the judge was not asked: that is a fault of the shell, and the check has not passed.
          unexpected(tx, message, 'the judge was not asked, and no decision settled the check');
          completeSlot(tx, slot, textPayload('the check was not judged'), false, [], 0);
          return;
        }
        if (message.result.kind === 'Failed') {
          // A8: a provider error is reported as it is. A check that could not be judged has not passed.
          fail(tx, { kind: 'ModelFailed', failure: message.result.failure });
          completeSlot(tx, slot, textPayload(`the judge could not be asked: ${message.result.failure.kind}`), false, [], 0);
          return;
        }
        emit(tx, { kind: 'judge_message', effect: message.effect, message: message.result.message });
        const problem = replyProblem(message.result.message, 'Judge');
        if (problem.kind === 'Some') {
          completeSlot(tx, slot, textPayload('invalid verdict: ' + problem.value), false, [], 0);
          return;
        }
        const verdict = parseVerdict(assistantText(message.result.message));
        completeSlot(tx, slot, textPayload(verdict.reason), verdict.passed, [], 0);
        return;
      }
      case 'ToolResult': {
        switch (message.outcome.kind) {
          case 'Succeeded':
            completeSlot(tx, slot, message.outcome.content, true, [], 0);
            return;
          case 'Failed':
            completeSlot(tx, slot, textPayload(message.outcome.message), false, [], 0);
            return;
          case 'Denied':
            denySlot(tx, slot, message.outcome.denial);
            return;
          case 'SkillLoaded':
            // 30.2: recorded before the result, so the narrowing holds for every call that follows it.
            emit(tx, { kind: 'skill_loaded', ref: slot.ref, skill: message.outcome.skill, tools: message.outcome.tools });
            completeSlot(tx, slot, message.outcome.content, true, [], 0);
            return;
        }
        return;
      }
      case 'EgressResult': {
        switch (message.outcome.kind) {
          case 'Responded':
            completeSlot(tx, slot, message.content, true, [], message.outcome.response.status);
            return;
          case 'Denied':
            denySlot(tx, slot, { kind: 'Egress', denial: message.outcome.denial });
            return;
          case 'TransportFailed':
            completeSlot(tx, slot, textPayload(`request failed: ${message.outcome.detail}`), false, [], 0);
            return;
        }
        return;
      }
      case 'EffectFailed': {
        fail(tx, { kind: 'EffectFailed', effect: message.effect, failure: message.failure });
        if (slot.invocation.kind === 'Exec') {
          // Whatever happened to the answer, the program must not go on running unobserved.
          push(tx, effectId(tx.state.seq, 'kill'), 'Detached', { kind: 'WorkspaceOp', op: { kind: 'Kill', execution: message.effect } });
        }
        if (invocationAccess(parameters, slot.invocation) === 'ReadOnly') {
          const why = message.failure.kind === 'DeadlineExceeded' ? 'the call timed out' : `the call failed: ${message.failure.detail}`;
          completeSlot(tx, slot, textPayload(why), false, [], 0);
        } else {
          // An action that may or may not have happened (23.2).
          const seq = tx.state.seq;
          emit(tx, { kind: 'tool_outcome_unknown', ref: slot.ref });
          hostReturn(tx, slot.ref, seq, { kind: 'OutcomeUnknown' });
        }
        return;
      }
      default:
        unexpected(tx, message, `a ${message.kind} cannot answer a tool call`);
    }
  }

  /** A running program asks for a tool call. The log is the journal (section 10, replay). */
  function onHostCall(tx: Tx, exec: Slot, message: AgentMessage, index: number, invocation: ToolInvocation, argHash: CallRefHash): void {
    if (exec.stage.kind !== 'Running' || exec.invocation.kind !== 'Exec') {
      unexpected(tx, message, 'a host call arrived for a call that is not a running program');
      return;
    }
    const execution = exec.stage.effect;
    const logged = exec.stage.nested.find((slot) => slot.ref.kind === 'Code' && slot.ref.index === index);
    if (logged !== undefined) {
      if (logged.ref.kind !== 'Code' || logged.ref.argHash !== argHash) {
        fail(tx, { kind: 'ReplayMismatch', execution, index });
        push(tx, effectId(tx.state.seq, 'kill'), 'Detached', { kind: 'WorkspaceOp', op: { kind: 'Kill', execution } });
        completeSlot(tx, exec, textPayload(`the run was aborted: on replay, call ${index} differed from the recorded one`), false, [], 0);
        return;
      }
      if (logged.stage.kind === 'Done' || logged.stage.kind === 'AfterHooks') {
        // Replay: the recorded result is returned, in its recorded place, and nothing is done again (T6).
        push(tx, effectId(tx.state.seq, `replay${index}`), 'Detached', {
          kind: 'WorkspaceOp',
          op: { kind: 'HostReturn', execution, index, order: returnOrder(exec, index), result: journalResult(logged) },
        });
      }
      // A recorded call still in flight needs nothing: its result is returned when it arrives.
      return;
    }
    if (exec.ref.kind === 'System' && invocationAccess(parameters, invocation) !== 'ReadOnly') {
      // An acceptance check observes the work; it does not change it.
      emit(tx, { kind: 'host_call', execution, index, argHash, invocation });
      const added = allSlots(tx.state).find((slot) => slot.ref.kind === 'Code' && slot.ref.execution === execution && slot.ref.index === index);
      if (added !== undefined) denySlot(tx, added, { kind: 'WouldWidenAuthority', detail: `an acceptance check may only read; "${invocation.tool}" can change things` });
      return;
    }
    if (index >= parameters.processLimits.hostCalls) {
      emit(tx, { kind: 'limit_reached', bound: 'HostCallsPerRun', limit: parameters.processLimits.hostCalls, value: index + 1 });
      push(tx, effectId(tx.state.seq, 'kill'), 'Detached', { kind: 'WorkspaceOp', op: { kind: 'Kill', execution } });
      completeSlot(tx, exec, textPayload(`the run was stopped: more than ${parameters.processLimits.hostCalls} tool calls from code`), false, [], 0);
      return;
    }
    emit(tx, { kind: 'host_call', execution, index, argHash, invocation });
  }

  function journalResult(slot: Slot): HostCallResult {
    const outcome = slot.stage.kind === 'Done' || slot.stage.kind === 'AfterHooks' ? slot.stage.outcome : undefined;
    if (outcome === undefined) throw new Error('journal entry has no outcome');
    switch (outcome.kind) {
      case 'Succeeded':
        return { kind: 'Returned', content: outcome.content };
      case 'Failed':
        return { kind: 'Failed', content: outcome.content };
      case 'Denied':
        return { kind: 'Denied', denial: outcome.denial };
      case 'OutcomeUnknown':
        return { kind: 'OutcomeUnknown' };
    }
  }

  function judge(ref: HookRef, answer: HookAnswer): HookJudgement {
    return judgeHookAnswer(ref.point, answer);
  }

  function onHoldAnswer(tx: Tx, gate: Gate, then: Continuation, answer: HookAnswer, ahead: readonly AheadDecision[]): void {
    emit(tx, { kind: 'hook_verdict', effect: gate.effect, hook: gate.current, answer });
    let judged = judge(gate.current, answer);
    // Only a call is rewritten, and no call waits on the hold.
    if (judged.kind === 'Rewrite') judged = { kind: 'Broken', detail: `a hook at ${gate.current.point} may not rewrite a call` };
    if (judged.kind === 'Stop') {
      halt(tx, { kind: 'Failed', detail: `the decision hook "${gate.current.hook}" had no answer: ${judged.detail}` });
      return;
    }
    if (judged.kind === 'Broken') {
      fail(tx, { kind: 'HookFailed', hook: gate.current.hook, detail: judged.detail });
      // H4: before an action a failing hook denies; after one it stops the agent.
      if (!pointCanDeny(gate.current.point)) {
        halt(tx, { kind: 'HookFailed', hook: gate.current.hook });
        return;
      }
      judged = { kind: 'Deny', reason: judged.detail };
    }
    if (judged.kind === 'Pass') {
      const [nextHook, ...rest] = gate.rest;
      if (nextHook !== undefined) {
        requestHook(tx, nextHook, rest, { kind: 'Hold', then }, eventAt(gate.event, nextHook, () => beforeModelEvent(tx)), ahead);
        return;
      }
      switch (then.kind) {
        case 'StartTurn':
          return;
        case 'CallModel':
          issueModelCall(tx);
          return;
        case 'AfterModel':
          afterModel(tx);
          return;
        case 'Compact':
          issueSummaryCall(tx, { kind: 'NoSwitch' });
          return;
        case 'Stop':
          // Completion, or a blocked end, with input the model has not seen is not the end: the turn goes on (A2).
          if ((then.reason.kind === 'Completed' || then.reason.kind === 'Blocked') && tx.state.unseen.kind === 'Since') return;
          halt(tx, then.reason);
          return;
      }
    }
    switch (then.kind) {
      case 'CallModel':
        halt(tx, { kind: 'Failed', detail: `the model call was denied by hook "${gate.current.hook}": ${judged.reason}` });
        return;
      case 'Compact':
        // Compaction was refused for this round; the turn goes on without it.
        nextRound(tx, { compaction: 'Skip' });
        return;
      case 'Stop': {
        // H6: completion was denied. The reason goes back to the agent, within a bound.
        const bound = boundOnStopDenials(parameters, tx.state.counters);
        if (bound.kind === 'Some') hitBound(tx, bound.value);
        return;
      }
      case 'StartTurn':
      case 'AfterModel':
        return;
    }
  }

  function onSlotGateAnswer(tx: Tx, slot: Slot, gate: Gate, when: 'Before' | 'After', answer: HookAnswer, ahead: readonly AheadDecision[]): void {
    emit(tx, { kind: 'hook_verdict', effect: gate.effect, hook: gate.current, answer });
    let judged = when === 'Before' ? slotGateJudgement(parameters, gate.current, slot.ref, answer) : judge(gate.current, answer);
    if (judged.kind === 'Rewrite' && when === 'After') judged = { kind: 'Broken', detail: 'a call that has run cannot be rewritten' };
    if (judged.kind === 'Stop') {
      halt(tx, { kind: 'Failed', detail: `the decision hook "${gate.current.hook}" had no answer: ${judged.detail}` });
      return;
    }
    if (judged.kind === 'Broken') {
      fail(tx, { kind: 'HookFailed', hook: gate.current.hook, detail: judged.detail });
      if (when === 'After') {
        halt(tx, { kind: 'HookFailed', hook: gate.current.hook });
        return;
      }
      judged = { kind: 'Deny', reason: judged.detail };
    }
    if (judged.kind === 'Deny') {
      denySlot(tx, slot, { kind: 'HookDenied', hook: gate.current.hook, reason: judged.reason });
      return;
    }
    // A rewrite that stood has replaced the call in the state (D51): what follows is about the rewritten call.
    const current = findSlot(tx.state, slot.ref) ?? slot;
    const [nextHook, ...rest] = judged.kind === 'Rewrite' ? hooksAfterRewrite(tx.state, current.invocation, gate.current) : gate.rest;
    if (nextHook === undefined) return;
    const event = when === 'Before' ? beforeEvent(current.invocation, nextHook) : eventAt(gate.event, nextHook, () => afterToolEvent(current));
    // A call that was rewritten is another call: what was asked about the old one is not an answer about it.
    requestHook(tx, nextHook, rest, { kind: 'Slot', ref: slot.ref, when }, event, judged.kind === 'Rewrite' ? [] : ahead);
  }

  /**
   * The hooks still to run on a rewritten call (D51): those of its point
   * declared after the one that rewrote it, then those of the later points,
   * matched against the rewritten call, whose host may differ.
   */
  function hooksAfterRewrite(state: AgentState, invocation: ToolInvocation, rewriter: HookRef): readonly HookRef[] {
    const order = hooksOf(state).map((hook) => hook.name);
    const at = order.indexOf(rewriter.hook);
    return beforeChain(state, invocation).filter((ref) => ref.point !== rewriter.point || order.indexOf(ref.hook) > at);
  }

  /** Whether hooks at `point` are asked because the agent stopped (26.4). */
  function raisedByStopping(point: HookPoint): boolean {
    return point === 'Notification' || point === 'SessionEnd';
  }

  /**
   * A hook beside the main line has answered (26.4). One that fails where it
   * could deny denies, as before an action; one that fails elsewhere stops the
   * agent, unless it has stopped already (H4). A hook the agent's stopping
   * raised (`Notification`, `SessionEnd`) is one it had stopped already for,
   * whenever it answers: a turn opened since is not stopped by it.
   */
  function onAsideAnswer(tx: Tx, aside: Aside, answer: HookAnswer, ahead: readonly AheadDecision[]): void {
    const gate = aside.gate;
    emit(tx, { kind: 'hook_verdict', effect: gate.effect, hook: gate.current, answer });
    let judged = judge(gate.current, answer);
    if (judged.kind === 'Rewrite') judged = { kind: 'Broken', detail: `a hook at ${gate.current.point} may not rewrite a call` };
    const pending = aside.then.kind === 'Deliver';
    // A new prompt can arrive while the previous turn is still marked stopped.
    // A late refusal cannot turn a permanent session bound back into a resumable failure.
    if (pending && tx.state.phase.kind === 'Stopped' && !resumable(tx.state)) return;
    const stopsAgain = (pending || tx.state.phase.kind !== 'Stopped') && !raisedByStopping(gate.current.point);
    if (judged.kind === 'Stop') {
      if (stopsAgain) halt(tx, { kind: 'Failed', detail: `the decision hook "${gate.current.hook}" had no answer: ${judged.detail}` });
      return;
    }
    if (judged.kind === 'Broken') {
      fail(tx, { kind: 'HookFailed', hook: gate.current.hook, detail: judged.detail });
      if (!pointCanDeny(gate.current.point)) {
        if (stopsAgain) halt(tx, { kind: 'HookFailed', hook: gate.current.hook });
        return;
      }
      judged = { kind: 'Deny', reason: judged.detail };
    }
    if (judged.kind === 'Deny') {
      // Only a user message's hooks can deny here. A message that opened no turn ends the turn it would have opened,
      // so that whoever sent it is told; one sent during a turn is left out of it. The verdict is in the log either way.
      const atRest = tx.state.phase.kind === 'Idle' || tx.state.phase.kind === 'Stopped';
      if (aside.then.kind === 'Deliver' && atRest) halt(tx, { kind: 'Failed', detail: `the message was refused by hook "${gate.current.hook}": ${judged.reason}` });
      return;
    }
    const [nextHook, ...rest] = gate.rest;
    if (nextHook !== undefined) {
      requestHook(tx, nextHook, rest, { kind: 'Aside', then: aside.then }, gate.event, ahead);
      return;
    }
    if (aside.then.kind === 'Deliver') deliver(tx, aside.then.text, aside.then.images, aside.then.priority);
  }

  /** The directory learns of the conversation as its first turn opens: also after a refused message left the agent stopped before it. */
  function openConversation(tx: Tx): void {
    if (tx.state.counters.userTurns !== 0 || (tx.state.phase.kind !== 'Idle' && tx.state.phase.kind !== 'Stopped')) return;
    push(tx, effectId(tx.state.seq, 'conversation'), 'Detached', {
      kind: 'RecordLink',
      record: { kind: 'Conversation', id: self, conversation: 'Agent', role: role.name, at: tx.at },
    });
  }

  /** A user message reaches the agent, its hooks having passed (26.4). It opens a turn when none is open. */
  function deliver(tx: Tx, text: string, images: readonly ImageRef[], priority: Priority): void {
    const state = tx.state;
    const atRest = state.phase.kind === 'Idle' || state.phase.kind === 'Stopped';
    if (atRest && !resumable(state)) {
      fail(tx, { kind: 'UnexpectedMessage', message: 'UserMessage', phase: state.phase.kind, detail: 'this session has ended and cannot take another message' });
      return;
    }
    // The session-start hooks run before the first turn, also when a refused message left the agent stopped before it.
    const first = state.counters.userTurns === 0 && atRest;
    openConversation(tx);
    emit(tx, { kind: 'user_message', text, images, priority });
    if (atRest) startTurn(tx, first);
  }

  /** A turn opens: the session-start hooks run once, before anything else. */
  function startTurn(tx: Tx, first: boolean): void {
    if (!first) return;
    const chain = hooksAt(hooksOf(tx.state), 'SessionStart', subject(undefined));
    startGate(tx, chain, { kind: 'Hold', then: { kind: 'StartTurn' } }, () => ({ point: 'SessionStart', agent: self, role: role.name }));
  }

  /**
   * Why a goal cannot be taken now, if it cannot (30.4). Only a root session
   * takes one, and only between turns: a goal decides when a turn ends, so it
   * cannot be added to a turn already running. Its executable checks run with
   * no grant the root role lacks.
   */
  function goalRefusal(state: AgentState, goal: Goal): Option<string> {
    if (parameters.task.kind !== 'Root') return some('only a root session takes a goal; a delegated task has its brief');
    if (!resumable(state)) return some('this session has ended and cannot take another message');
    if (state.phase.kind !== 'Idle' && state.phase.kind !== 'Stopped') return some('a goal opens a turn, and a turn is running');
    for (const [index, check] of goal.acceptance.entries()) {
      if (check.kind !== 'Executable') continue;
      const allowed = authorize(parameters, { kind: 'Exec', tool: check.tool, program: check.program }, { kind: 'System', purpose: 'AcceptanceCheck', index });
      if (!allowed.ok) return some(`the goal's check "${check.name}" runs with ${check.tool}, and role "${role.name}" may not use it: ${describeDenial(allowed.error)}`);
    }
    return none;
  }

  function resumable(state: AgentState): boolean {
    if (state.phase.kind === 'Idle') return true;
    if (state.phase.kind !== 'Stopped') return false;
    // A delegated task that has stopped has sent its one result (MA5); more work is a new task.
    if (parameters.task.kind === 'Delegated') return false;
    return canResumeAfter(state.phase.reason);
  }

  // A provider can return usage and partial text (even a plausible verdict)
  // without finishing the requested work. Only ordinary turns may request tools.
  function replyProblem(reply: AssistantMessage, purpose: CallPurpose): Option<string> {
    switch (reply.stop.kind) {
      case 'Refusal':
        return some('the model refused the request');
      case 'MaxOutputTokens':
        return some('the model reached its token limit before completing the response');
      case 'ToolUse':
        if (purpose !== 'Turn') return some('the model requested tools when only text was expected');
        return reply.parts.some((part) => part.kind === 'ToolUse') ? none : some('the model stopped for a tool call but supplied none');
      case 'EndTurn':
        if (reply.parts.some((part) => part.kind === 'ToolUse')) return some('the model ended its turn with unexpected tool calls');
        return assistantText(reply).trim() === '' ? some('the model returned no answer') : none;
    }
  }

  function onModelResult(tx: Tx, message: Extract<AgentMessage, { kind: 'ModelResult' }>): void {
    const phase = tx.state.phase;
    const current = (phase.kind === 'AwaitingModel' || phase.kind === 'Compacting') && phase.effect === message.effect;
    // A timeout stops the turn but leaves a receipt outstanding. Duplicate
    // and unknown answers must not create spend or orphan usage records.
    if (!current && !tx.state.modelCalls.some(open => open.effect === message.effect)) {
      fail(tx, { kind: 'LateAnswer', effect: message.effect, message: message.kind });
      return;
    }
    for (const record of message.egress) emit(tx, { kind: 'egress_request', record });
    if (!current) {
      if (message.result.kind === 'Completed') fail(tx, { kind: 'LateModelAnswer', effect: message.effect, usage: message.result.message.usage });
      else fail(tx, { kind: 'LateAnswer', effect: message.effect, message: message.kind });
      return;
    }
    if (message.result.kind === 'Failed') {
      // A8: a provider error is reported as it is. Nothing else is tried.
      fail(tx, { kind: 'ModelFailed', failure: message.result.failure });
      halt(tx, { kind: 'Failed', detail: `the model call failed: ${message.result.failure.kind}` });
      return;
    }
    const reply = message.result.message;
    // Each call's result is matched to it by its id, so two calls with one id cannot both be answered.
    const calls = new Set<string>();
    for (const part of reply.parts) {
      if (part.kind !== 'ToolUse') continue;
      if (!calls.has(part.call)) {
        calls.add(part.call);
        continue;
      }
      // Keep the usage receipt, but no ambiguous calls in the slots or future requests.
      emit(tx, { kind: 'assistant_message', effect: message.effect, message: { ...reply, parts: [] } });
      fail(tx, { kind: 'ModelFailed', failure: { kind: 'ResponseUnparseable', path: '$.parts[].call', expected: 'a different id for each tool call', found: part.call } });
      halt(tx, { kind: 'Failed', detail: 'the model call failed: ResponseUnparseable' });
      return;
    }
    emit(tx, { kind: 'assistant_message', effect: message.effect, message: reply });
    const problem = replyProblem(reply, phase.kind === 'Compacting' ? 'Summary' : 'Turn');
    if (problem.kind === 'Some') {
      halt(tx, { kind: 'Failed', detail: problem.value });
      return;
    }
    if (phase.kind === 'Compacting') {
      const summary = assistantText(reply);
      // Input no turn request has shown the model stays verbatim after the summary, wherever the cut would fall (A2).
      const unseen = tx.state.unseen;
      const cut = phase.switchTo.kind === 'SwitchTo' ? undefined : tx.state.recentRounds[0];
      const kept = cut === undefined ? tx.state.seq : cut;
      const tailFrom = unseen.kind === 'Since' && unseen.seq < kept ? unseen.seq : kept;
      emit(tx, { kind: 'compaction', summary, coversFrom: phase.fromSeq, contextTokens: tx.state.contextTokens });
      const reason = phase.switchTo.kind === 'SwitchTo' ? 'ModelChanged' : parameters.compaction.mode === 'Handoff' ? 'Handoff' : 'Compaction';
      const epoch = tx.state.epoch.index + 1;
      emit(tx, {
        kind: 'epoch_start',
        epoch,
        reason,
        model: phase.switchTo.kind === 'SwitchTo' ? phase.switchTo.model : tx.state.model,
        tailFrom,
        summary,
        todo: tx.state.todo,
        plan: tx.state.plan,
      });
      // 26.4: what these hooks add is in the new epoch, before its first model call.
      startAside(tx, 'AfterCompaction', { point: 'AfterCompaction', agent: self, role: role.name, epoch, reason }, { kind: 'Note' });
      // A model change between turns ends there, unless a message came in meanwhile: that message is the next turn.
      if (phase.switchTo.kind === 'SwitchTo' && unseen.kind === 'None') halt(tx, { kind: 'Completed' });
      return;
    }
    const chain = hooksAt(hooksOf(tx.state), 'AfterModelCall', subject(undefined));
    const tools: string[] = [];
    for (const part of reply.parts) if (part.kind === 'ToolUse') tools.push(part.invocation.tool);
    const started = startGate(tx, chain, { kind: 'Hold', then: { kind: 'AfterModel' } }, () => ({
      point: 'AfterModelCall',
      agent: self,
      role: role.name,
      tools,
      text: assistantText(reply),
    }));
    if (!started) afterModel(tx);
  }

  function onAnswer(tx: Tx, message: Extract<AgentMessage, { readonly effect: EffectId }>): void {
    if (message.kind === 'ModelResult') {
      onModelResult(tx, message);
      return;
    }
    // A tool that outlives its slot still spent the network budget.
    if (message.kind === 'ToolResult' || message.kind === 'EgressResult') {
      const records = message.kind === 'ToolResult' ? message.egress : message.outcome.records;
      for (const record of records) emit(tx, { kind: 'egress_request', record });
    }
    // A decision that was asked for is recorded whatever becomes of the answer it came with: it was paid for (DM9).
    if (message.kind === 'HookVerdict' || message.kind === 'JudgeResult') recordDecision(tx, message);
    const state = tx.state;
    // What is known ahead for the rest of the gate: what was known before, and what this request answered.
    const aheadOf = (gate: Gate): readonly AheadDecision[] => [...gate.ahead.filter((known) => known.hook !== gate.current.hook), ...(message.kind === 'HookVerdict' ? message.ahead : [])];
    if (state.hold.kind === 'Held' && state.hold.gate.effect === message.effect) {
      const answer: HookAnswer | undefined =
        message.kind === 'HookVerdict' ? message.answer : message.kind === 'EffectFailed' ? failedHook(message.failure) : undefined;
      if (answer === undefined) unexpected(tx, message, 'a hook is answered only by a verdict or a failure');
      else onHoldAnswer(tx, state.hold.gate, state.hold.then, answer, aheadOf(state.hold.gate));
      return;
    }
    const aside = state.asides.find((candidate) => candidate.gate.effect === message.effect);
    if (aside !== undefined) {
      const answer: HookAnswer | undefined =
        message.kind === 'HookVerdict' ? message.answer : message.kind === 'EffectFailed' ? failedHook(message.failure) : undefined;
      if (answer === undefined) unexpected(tx, message, 'a hook is answered only by a verdict or a failure');
      else onAsideAnswer(tx, aside, answer, aheadOf(aside.gate));
      return;
    }
    for (const slot of allSlots(state)) {
      if ((slot.stage.kind === 'BeforeHooks' || slot.stage.kind === 'AfterHooks') && slot.stage.gate.effect === message.effect) {
        const answer: HookAnswer | undefined =
          message.kind === 'HookVerdict' ? message.answer : message.kind === 'EffectFailed' ? failedHook(message.failure) : undefined;
        if (answer === undefined) unexpected(tx, message, 'a hook is answered only by a verdict or a failure');
        else onSlotGateAnswer(tx, slot, slot.stage.gate, slot.stage.kind === 'BeforeHooks' ? 'Before' : 'After', answer, aheadOf(slot.stage.gate));
        return;
      }
      if (slot.stage.kind === 'Running' && slot.stage.effect === message.effect) {
        onSlotAnswer(tx, slot, message);
        return;
      }
    }
    const phase = state.phase;
    if (message.kind === 'EffectFailed') {
      if ((phase.kind === 'AwaitingModel' || phase.kind === 'Compacting') && phase.effect === message.effect) {
        fail(tx, { kind: 'EffectFailed', effect: message.effect, failure: message.failure });
        halt(tx, { kind: 'Failed', detail: 'the model call was not answered' });
        return;
      }
      // A detached effect that could not be delivered.
      fail(tx, { kind: 'EffectFailed', effect: message.effect, failure: message.failure });
      return;
    }
    // R1: a judge that answered too late was still paid for. Its reply is recorded, and so counted at the judge's rates,
    // the way an answer in time is; it is not in the agent's conversation, and nothing follows from it.
    if (message.kind === 'JudgeResult' && message.result.kind === 'Completed') emit(tx, { kind: 'judge_message', effect: message.effect, message: message.result.message });
    // A snapshot the agent stopped waiting for (a stop while a turn's snapshot, or a spawn's, was taken) still sealed the
    // layer the agent works in. The agent moves to the layer it opened, or every later write would be refused as sealed.
    if (message.kind === 'WorkspaceResult' && message.body.kind === 'Fs' && message.body.reply.kind === 'Snapshotted' && message.body.reply.sealed === state.layer) {
      emit(tx, { kind: 'layer_changed', layer: message.body.reply.opened, sealed: message.body.reply.sealed, cause: 'Snapshot' });
    }
    // K4: an answer to something no longer awaited is an error event, never a silent success.
    fail(tx, { kind: 'LateAnswer', effect: message.effect, message: message.kind });
  }

  /**
   * Puts what came with a hook's or a judge's answer in the log (27.3): what
   * was sent through the egress proxy, the decision's record with its tokens
   * and cost, and, when no usable answer came back, an error that says what
   * followed.
   */
  function recordDecision(tx: Tx, message: Extract<AgentMessage, { kind: 'HookVerdict' | 'JudgeResult' }>): void {
    // E8: what was sent through the egress proxy to get the answer, the decision's request and the judge's alike.
    for (const record of message.egress) emit(tx, { kind: 'egress_request', record });
    // The hooks further along the gate asked in the same request are recorded now, with this one: the request was made and paid for now (27.4).
    const reports = [message.decision, ...(message.kind === 'HookVerdict' ? message.ahead.map((answer) => answer.report) : [])];
    for (const report of reports) {
      if (report.kind === 'NoDecision') continue;
      // A hook's several questions each have a record (27.4); what followed a failure is what the hook's rule made of them all.
      const combined = reportOutcome(report);
      for (const record of reportRecords(report)) {
        emit(tx, { kind: 'decision', effect: message.effect, record });
        if (record.outcome.kind === 'Unavailable') {
          const then = stopsForLackOfAnswer(record.mode, combined) ? 'Stopped' : 'WentOn';
          fail(tx, { kind: 'DecisionFailed', effect: message.effect, failure: record.outcome.failure, retried: record.outcome.retried, then });
        }
      }
    }
  }

  /**
   * An egress hook's verdict on a request made inside an effect, committed by
   * the shell before the request was sent or its response handed on (26.3).
   * It is recorded whatever state the agent is in: the decision was made. The
   * shell has already acted on a denial; what is left is H4 after a request.
   */
  function onEgressHook(tx: Tx, message: Extract<AgentMessage, { kind: 'EgressHookVerdict' }>): void {
    emit(tx, { kind: 'egress_hook', effect: message.effect, index: message.index, hook: message.hook, event: message.event, answer: message.answer });
    const judged = judge(message.hook, message.answer);
    if (judged.kind !== 'Broken' && judged.kind !== 'Stop') return;
    fail(tx, { kind: 'HookFailed', hook: message.hook.hook, detail: judged.detail });
    // Before a request a failing hook denied it, and the shell refused it; after one it stops the agent (H4).
    if (!pointCanDeny(message.hook.point) && tx.state.phase.kind !== 'Stopped') halt(tx, { kind: 'HookFailed', hook: message.hook.hook });
  }

  function failedHook(failure: Extract<AgentMessage, { kind: 'EffectFailed' }>['failure']): HookAnswer {
    return failure.kind === 'DeadlineExceeded' ? { kind: 'TimedOut' } : { kind: 'Threw', message: failure.detail };
  }

  function onResumed(tx: Tx, message: Extract<AgentMessage, { kind: 'Resumed' }>): void {
    const state = tx.state;
    for (const id of message.unanswered) {
      const phase = state.phase;
      if (phase.kind === 'AwaitingModel' && phase.effect === id) {
        // Re-issued under its original idempotency key (8.6).
        push(tx, id, 'Awaited', { kind: 'CallModel', purpose: 'Turn', model: state.model, fromSeq: phase.fromSeq, throughSeq: seqOfModelCall(id), tools: state.loadedTools });
        continue;
      }
      if (phase.kind === 'Compacting' && phase.effect === id) {
        push(tx, id, 'Awaited', { kind: 'CallModel', purpose: 'Summary', model: state.model, fromSeq: phase.fromSeq, throughSeq: seqOfModelCall(id), tools: state.loadedTools });
        continue;
      }
      if (state.hold.kind === 'Held' && state.hold.gate.effect === id) {
        // A hook is pure: the same event gives the same verdict, so it is simply run again. A command hook is replayed (D37).
        pushHook(tx, state, id, state.hold.gate);
        continue;
      }
      const aside = state.asides.find((candidate) => candidate.gate.effect === id);
      if (aside !== undefined) {
        pushHook(tx, state, id, aside.gate);
        continue;
      }
      const slot = allSlots(state).find(
        (candidate) =>
          (candidate.stage.kind === 'Running' && candidate.stage.effect === id) ||
          ((candidate.stage.kind === 'BeforeHooks' || candidate.stage.kind === 'AfterHooks') && candidate.stage.gate.effect === id),
      );
      if (slot === undefined) {
        fail(tx, { kind: 'LateAnswer', effect: id, message: 'Resumed' });
        continue;
      }
      if (slot.stage.kind === 'BeforeHooks' || slot.stage.kind === 'AfterHooks') {
        pushHook(tx, state, id, slot.stage.gate);
        continue;
      }
      if (slot.invocation.kind === 'Exec' && slot.ref.kind !== 'Code') {
        // D37: a program run has one way to resume, replay. The same run is started again.
        emit(tx, { kind: 'process_killed', execution: id, detail: 'lost in a restart; the run is replayed from the log' });
        const access = slot.ref.kind === 'System' ? checkAccess() : programAccess(parameters);
        const startedAt = slot.stage.kind === 'Running' ? slot.stage.startedAt : tx.at;
        push(tx, id, 'Awaited', { kind: 'WorkspaceOp', op: { kind: 'Exec', request: execRequest(state, id, slot.invocation.program, startedAt, access) } });
        continue;
      }
      if (slot.invocation.kind === 'Judge') {
        // Asked again under its original idempotency key, like a model call (8.6).
        const goal = acceptanceOf(state);
        // A judged check is started only for a task or a goal, and the state that holds it holds that too.
        if (goal.kind === 'None') throw new Error(`judged check ${id} is in flight with nothing to judge it against`);
        push(tx, id, 'Awaited', judgeEffect(state, goal.value.objective, slot.invocation, id));
        continue;
      }
      // The operations that move the agent between layers are idempotent under their key (O4): the same
      // request is sent again, and the workspace answers as it did, or does it now if it never did.
      const repeated = layerRequest(state, slot, id);
      if (repeated !== undefined) {
        push(tx, id, 'Awaited', { kind: 'WorkspaceOp', op: { kind: 'Fs', request: repeated, render: slot.ref.kind === 'Code' ? 'ForCode' : 'ForModel' } });
        continue;
      }
      emit(tx, { kind: 'tool_outcome_unknown', ref: slot.ref });
    }
    if (parameters.task.kind === 'Delegated' && tx.state.phase.kind === 'Idle') {
      // A delegated agent's first input is its brief.
      openConversation(tx);
      emit(tx, { kind: 'user_message', text: renderBrief(parameters.task.brief), images: [], priority: 'Next' });
      // Its named inputs arrive with the brief, before its first step (20.4).
      for (const input of parameters.task.inputs) emit(tx, { kind: 'mail_in', from: parameters.task.parent, body: { kind: 'Input', input } });
      startTurn(tx, true);
    }
  }

  function layerRequest(state: AgentState, slot: Slot, id: EffectId): FsRequest | undefined {
    const invocation = slot.invocation;
    if (invocation.kind === 'Spawn') return isForkStep(id) ? spawnFork(state, id) : spawnSnapshot(state, id);
    if (invocation.kind === 'SpawnWorkflow') return workflowSnapshot(state, id);
    // The plan it hands on is recorded before its snapshot is asked for, so the tasks are the same ones.
    if (invocation.kind === 'Plan') return state.plan.kind === 'Some' ? planSnapshot(state, releasable(state.plan.value), id) : undefined;
    if (slot.ref.kind === 'System' && slot.ref.purpose === 'TurnSnapshot' && invocation.kind === 'File' && invocation.op.kind === 'Snapshot') return turnSnapshot(state, invocation.op.label, id);
    if (invocation.kind === 'File' && (invocation.op.kind === 'Snapshot' || invocation.op.kind === 'Rewind')) {
      const request = fsRequestFor(state, invocation.op, id);
      return request.ok ? request.value : undefined;
    }
    return undefined;
  }

  function seqOfModelCall(id: EffectId): ReturnType<typeof seqOf> {
    const match = /#(\d+):/.exec(id);
    const text = match === null ? undefined : match[1];
    if (text === undefined) throw new Error(`effect id "${id}" carries no sequence number`);
    return seqOf(Number(text));
  }

  function step(state: AgentState, message: AgentMessage): Decision<AgentEvent, Effect> {
    const tx: Tx = { state, at: message.at, events: [], effects: [] };
    switch (message.kind) {
      case 'UserMessage': {
        if (!resumable(state) && (state.phase.kind === 'Idle' || state.phase.kind === 'Stopped')) {
          unexpected(tx, message, 'this session has ended and cannot take another message');
          break;
        }
        // 26.4: the message reaches the agent once its hooks have passed, if any are attached.
        const hooked = startAside(tx, 'UserPromptSubmit', { point: 'UserPromptSubmit', agent: self, role: role.name, text: message.text }, { kind: 'Deliver', text: message.text, images: message.images, priority: message.priority });
        if (!hooked) deliver(tx, message.text, message.images, message.priority);
        break;
      }
      case 'UserGoal': {
        const refused = goalRefusal(state, message.goal);
        if (refused.kind === 'Some') {
          unexpected(tx, message, refused.value);
          break;
        }
        // A goal is taken only at rest; the session-start hooks run before the first turn, as for a message.
        const first = state.counters.userTurns === 0;
        openConversation(tx);
        emit(tx, { kind: 'goal_set', goal: message.goal });
        emit(tx, { kind: 'user_message', text: message.goal.objective, images: [], priority: message.priority });
        startTurn(tx, first);
        break;
      }
      case 'Mail': {
        if (message.body.kind === 'Cancel') {
          if (state.phase.kind !== 'Stopped') halt(tx, { kind: 'Cancelled', by: message.from });
          break;
        }
        const resting = state.phase.kind === 'Idle' || state.phase.kind === 'Stopped';
        const opening = resting && mailOpensTurn(parameters, state);
        const report = message.body.kind === 'TaskResult' || message.body.kind === 'WorkflowResult' || message.body.kind === 'PlanTask';
        if (resting && !opening && !report) {
          unexpected(tx, message, 'this agent has stopped and takes no more mail');
          break;
        }
        // A child's report is always recorded, for what it used; it restarts only an agent that awaits it.
        const first = state.counters.userTurns === 0 && state.phase.kind === 'Idle';
        if (opening) openConversation(tx);
        emit(tx, { kind: 'mail_in', from: message.from, body: message.body });
        settleWaits(tx);
        if (message.body.kind === 'PlanTask') settlePlanWaits(tx);
        if (opening) startTurn(tx, first);
        // 26.4: the parent's hooks are told that a child has ended, once its report is in the log.
        if (message.body.kind === 'TaskResult') {
          const result = message.body.result;
          const outcome = result.outcome.kind === 'Succeeded' ? 'Succeeded' : 'Failed';
          startAside(tx, 'SubagentStop', { point: 'SubagentStop', agent: self, role: role.name, child: result.child, what: 'Task', outcome }, { kind: 'Note' });
        } else if (message.body.kind === 'WorkflowResult') {
          const result = message.body.result;
          startAside(tx, 'SubagentStop', { point: 'SubagentStop', agent: self, role: role.name, child: result.workflow, what: 'Workflow', outcome: result.succeeded ? 'Succeeded' : 'Failed' }, { kind: 'Note' });
        }
        break;
      }
      case 'StopRequested':
      case 'DeletionRequested':
        if ((state.phase.kind === 'Stopped' || state.phase.kind === 'Idle') && (!promptPending(state) || !resumable(state))) {
          if (message.kind === 'StopRequested') unexpected(tx, message, 'nothing is running');
        } else {
          halt(tx, { kind: 'UserStopped' });
        }
        break;
      case 'CancelRequested':
        if (state.phase.kind !== 'Stopped') halt(tx, { kind: 'Cancelled', by: message.by });
        break;
      case 'DecisionSettingsChanged':
        // 27.7: only the user changes them, at any time. A hook already asked keeps its answer; later points follow the new settings.
        if (!sameDecisionSettings(state.decisionSettings, message.settings)) emit(tx, { kind: 'decision_settings', settings: message.settings });
        break;
      case 'ModelChanged': {
        // 9.3: only the user changes the model, and doing so starts a new epoch from a summary.
        if (state.phase.kind === 'Idle') {
          emit(tx, { kind: 'epoch_start', epoch: state.epoch.index + 1, reason: 'ModelChanged', model: message.model, tailFrom: tx.state.seq, summary: '', todo: state.todo, plan: state.plan });
        } else if (state.phase.kind === 'Stopped' && resumable(state)) {
          issueSummaryCall(tx, { kind: 'SwitchTo', model: message.model });
        } else {
          unexpected(tx, message, 'the model can be changed only between turns');
        }
        break;
      }
      case 'ModelResult':
      case 'JudgeResult':
      case 'ToolResult':
      case 'HookVerdict':
      case 'EgressResult':
      case 'WorkspaceResult':
      case 'EffectFailed':
        onAnswer(tx, message);
        break;
      case 'SandboxNotice':
        // Recorded whatever the agent is doing, and never a reason to start a turn: the model reads it next time it is asked.
        emit(tx, { kind: 'sandbox_notice', text: message.text });
        break;
      case 'WorkspaceMoved':
        // The shell moves the workspace only while the agent is at rest (30.1, 30.4); the move is recorded as it was done.
        emit(tx, { kind: 'workspace_moved', move: message.move });
        break;
      case 'EgressHookVerdict':
        onEgressHook(tx, message);
        break;
      case 'Resumed':
        onResumed(tx, message);
        break;
      default:
        absurd(message);
    }
    advance(tx);
    if (tx.events.length > 0 && tx.state.counters.eventsSinceCheckpoint >= parameters.checkpointInterval) {
      emit(tx, { kind: 'checkpoint', state: tx.state });
    }
    return { events: tx.events, effects: tx.effects };
  }

  function accepts(state: AgentState, priority: Priority): boolean {
    switch (priority) {
      case 'Interrupt':
      case 'Next':
        return true;
      case 'Later':
        // Dequeue one follow-up at a time, including while its submit hooks are running.
        return (state.phase.kind === 'Idle' || state.phase.kind === 'Stopped') && !promptPending(state);
    }
  }

  return {
    initial: initialState(parameters, zero),
    step,
    apply: (state, event) => applyEvent(parameters, state, event),
    accepts,
  };
}

type CallRefHash = Extract<CallRef, { kind: 'Code' }>['argHash'];

function count(value: number): Count {
  if (Count.is(value)) return value;
  throw new Error(`not a count: ${value}`);
}

/** Whether a new prompt can start another turn for the root agent. */
export function canResumeAfter(reason: StopReason): boolean {
  switch (reason.kind) {
    case 'Completed':
    case 'Blocked':
    case 'UserStopped':
    case 'LoopDetected':
    case 'Failed':
      return true;
    case 'LimitReached':
      return isPerTurnBound(reason.bound);
    case 'Cancelled':
    case 'HookFailed':
    case 'CoreFault':
    case 'RecoveryFailed':
      return false;
  }
}

function isPerTurnBound(bound: BoundName): boolean {
  switch (bound) {
    case 'ModelTurnsPerUserTurn':
    case 'ToolCallsPerModelTurn':
    case 'WallTimePerUserTurn':
    case 'StopDenialsPerUserTurn':
    case 'ToolDenialsPerUserTurn':
    case 'Polls':
    case 'HostCallsPerRun':
      return true;
    case 'ModelTurnsPerSession':
    case 'WallTimePerSession':
    case 'TokensPerSession':
    case 'SpendPerSession':
    case 'SpawnsPerAgent':
    case 'SpawnDepth':
      return false;
  }
}

function joinBytes(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

/** A deterministic seed for a run's `Math.random`, from its id. */
function seedOf(id: EffectId): number {
  return Number.parseInt(hashText(id).slice(0, 8), 16);
}

const SYSTEM_READ = toolName('read_file');
const SYSTEM_WRITE = toolName('write_file');
/** The tool whose answer opens every epoch for an agent that holds it. */
export const SKILL_INDEX = toolName('skill_index');
const SYSTEM_CHECK = toolName('acceptance_check');
const SYSTEM_JUDGE = toolName('acceptance_judge');

type JudgeInvocation = Extract<ToolInvocation, { kind: 'Judge' }>;

function payloadText(payload: Payload): string {
  const decoded = utf8Decode(payload.bytes);
  return decoded.kind === 'Text' ? decoded.text : `${payload.bytes.length} bytes that are not text`;
}

function roleNamed(name: string): RoleName {
  if (RoleName.is(name)) return name;
  throw new Error(`not a role name: ${name}`);
}

/** What a spawn event records as the role of a workflow, which has none of its own. */
const WORKFLOW_ROLE = roleNamed('workflow');

/** The same for a plan's workflow (20.8). */
const PLAN_ROLE = roleNamed('plan');

const NO_TOKENS = mustParse(TokenCount.parse(0));
const NO_SPEND = mustParse(MicroUsd.parse(0));

function mustParse<T>(parsed: Result<T, unknown>): T {
  if (parsed.ok) return parsed.value;
  throw new Error('not a valid constant');
}

function toolName(name: string): ToolName {
  if (ToolName.is(name)) return name;
  throw new Error(`not a tool name: ${name}`);
}

