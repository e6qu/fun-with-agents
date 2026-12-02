// Nodes of the fact graph: a closed set of kinds (F2, 22.2), each carrying
// exactly the data that identifies what it refers to.

import { absurd, err, ok } from '@fwa/core';
import type { ActorId, Brand, BrandError, EventSeq, NonEmptyArray, Result, Sha256, WorkspacePath } from '@fwa/core';
import type { CalendarDate, ConceptLabel, FiniteNumber, LiteralText, RecordId, SymbolName } from './brands.ts';

export type NodeKind =
  | 'Concept'
  | 'File'
  | 'Symbol'
  | 'Conversation'
  | 'Event'
  | 'Agent'
  | 'WorkflowNode'
  | 'Task'
  | 'Decision'
  | 'BugRecord'
  | 'Literal';

/** Every node kind, in the canonical order used wherever kinds are listed. */
export const NODE_KINDS: NonEmptyArray<NodeKind> = [
  'Concept',
  'File',
  'Symbol',
  'Conversation',
  'Event',
  'Agent',
  'WorkflowNode',
  'Task',
  'Decision',
  'BugRecord',
  'Literal',
];

/** A typed value: text, number, date or boolean. */
export type LiteralValue =
  | { readonly kind: 'Text'; readonly text: LiteralText }
  | { readonly kind: 'Number'; readonly value: FiniteNumber }
  | { readonly kind: 'Date'; readonly date: CalendarDate }
  | { readonly kind: 'Boolean'; readonly value: boolean };

export type GraphNode =
  /** A named idea the agent creates. Its label is its identity. */
  | { readonly kind: 'Concept'; readonly label: ConceptLabel }
  /** A workspace path. */
  | { readonly kind: 'File'; readonly path: WorkspacePath }
  /** A named definition in code, within one file content (D34). */
  | { readonly kind: 'Symbol'; readonly name: SymbolName; readonly contentHash: Sha256 }
  /** One actor's event log. */
  | { readonly kind: 'Conversation'; readonly actor: ActorId }
  /** One event in a conversation. */
  | { readonly kind: 'Event'; readonly actor: ActorId; readonly seq: EventSeq }
  | { readonly kind: 'Agent'; readonly actor: ActorId }
  | { readonly kind: 'WorkflowNode'; readonly actor: ActorId }
  | { readonly kind: 'Task'; readonly id: RecordId }
  | { readonly kind: 'Decision'; readonly id: RecordId }
  | { readonly kind: 'BugRecord'; readonly id: RecordId }
  | { readonly kind: 'Literal'; readonly value: LiteralValue };

/** The canonical text of a node: equal keys mean the same node. Used for indexing and equality. */
export type NodeKey = Brand<string, 'NodeKey'>;

const KEY_PREFIX = new RegExp(`^(?:${NODE_KINDS.join('|')}):`);

function isNodeKey(text: string): text is NodeKey {
  return KEY_PREFIX.test(text);
}

export const NodeKey = {
  is: isNodeKey,
  parse(text: string): Result<NodeKey, BrandError> {
    return isNodeKey(text)
      ? ok(text)
      : err({ brand: 'NodeKey', expected: 'a node key starting with a node kind', found: text.slice(0, 80) });
  },
};

function literalKey(value: LiteralValue): string {
  switch (value.kind) {
    case 'Text':
      return `Text:${value.text}`;
    case 'Number':
      // `-0` and `0` are the same number and print the same.
      return `Number:${String(value.value)}`;
    case 'Date':
      return `Date:${value.date}`;
    case 'Boolean':
      return `Boolean:${value.value ? 'true' : 'false'}`;
    default:
      return absurd(value);
  }
}

function keyText(node: GraphNode): string {
  switch (node.kind) {
    case 'Concept':
      return `Concept:${node.label}`;
    case 'File':
      return `File:${node.path}`;
    case 'Symbol':
      // The hash has a fixed length, so the name cannot run into it.
      return `Symbol:${node.contentHash}:${node.name}`;
    case 'Conversation':
      return `Conversation:${node.actor}`;
    case 'Event':
      return `Event:${node.actor}#${node.seq}`;
    case 'Agent':
      return `Agent:${node.actor}`;
    case 'WorkflowNode':
      return `WorkflowNode:${node.actor}`;
    case 'Task':
      return `Task:${node.id}`;
    case 'Decision':
      return `Decision:${node.id}`;
    case 'BugRecord':
      return `BugRecord:${node.id}`;
    case 'Literal':
      return `Literal:${literalKey(node.value)}`;
    default:
      return absurd(node);
  }
}

export function nodeKey(node: GraphNode): NodeKey {
  const text = keyText(node);
  if (isNodeKey(text)) return text;
  throw new Error('a node produced a malformed key');
}

export function sameNode(a: GraphNode, b: GraphNode): boolean {
  return a.kind === b.kind && nodeKey(a) === nodeKey(b);
}

export function literalText(value: LiteralValue): string {
  switch (value.kind) {
    case 'Text':
      return value.text;
    case 'Number':
      return String(value.value);
    case 'Date':
      return value.date;
    case 'Boolean':
      return value.value ? 'true' : 'false';
    default:
      return absurd(value);
  }
}

/** How a node reads when it has no `labelled` fact. */
export function nodeText(node: GraphNode): string {
  switch (node.kind) {
    case 'Concept':
      return node.label;
    case 'File':
      return node.path;
    case 'Symbol':
      return node.name;
    case 'Conversation':
      return `conversation ${node.actor}`;
    case 'Event':
      return `event ${node.actor}#${node.seq}`;
    case 'Agent':
      return `agent ${node.actor}`;
    case 'WorkflowNode':
      return `workflow node ${node.actor}`;
    case 'Task':
      return `task ${node.id}`;
    case 'Decision':
      return `decision ${node.id}`;
    case 'BugRecord':
      return `bug record ${node.id}`;
    case 'Literal':
      return literalText(node.value);
    default:
      return absurd(node);
  }
}
