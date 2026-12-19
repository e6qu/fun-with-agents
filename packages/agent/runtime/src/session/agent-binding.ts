// Shared by the session and the executable recovery checks in scripts/formal.
import { makeAgent, some } from '@fwa/core';
import type { AgentEvent, AgentMessage, AgentParameters, AgentState, Millis, Priority } from '@fwa/core';
import { wire } from '@fwa/codec';
import type { ActorBinding } from './runner.ts';

function priorityOfAgentMessage(message: AgentMessage): Priority {
  switch (message.kind) {
    case 'UserMessage':
    case 'UserGoal':
      return message.priority;
    case 'StopRequested':
    case 'CancelRequested':
    case 'DeletionRequested':
    case 'Resumed':
      return 'Interrupt';
    case 'ModelChanged':
      return 'Later';
    case 'DecisionSettingsChanged':
      return 'Next';
    case 'SandboxNotice':
      return 'Next';
    case 'WorkspaceMoved':
      // Ahead of any message that waited while the workspace moved: the turn it opens is in the moved files.
      return 'Interrupt';
    case 'ModelResult':
    case 'JudgeResult':
    case 'ToolResult':
    case 'HookVerdict':
    case 'EgressHookVerdict':
    case 'EgressResult':
    case 'WorkspaceResult':
    case 'Mail':
    case 'EffectFailed':
      return 'Next';
  }
}

type Binding = ActorBinding<AgentState, AgentMessage, AgentEvent>;

export function agentBinding(parameters: AgentParameters, zero: Millis, halt: Binding['halt']): Binding {
  return {
    id: parameters.self,
    actor: makeAgent(parameters, zero),
    messages: wire.agentMessage,
    events: wire.agentEvent,
    eventVersion: wire.EVENT_SCHEMA_VERSION,
    eventUpgrades: wire.EVENT_UPGRADES,
    describe: (event) => ({ seq: event.seq, at: event.at, kind: event.kind }),
    checkpointKind: some('checkpoint'),
    priorityOf: priorityOfAgentMessage,
    resumed: (at, unanswered) => ({ kind: 'Resumed', at, unanswered }),
    effectFailed: (at, effect, failure) => ({ kind: 'EffectFailed', at, effect, failure }),
    halt,
  };
}
