// Shared by the facts tests: values built through the real parsers, a pure
// project memory that runs `decide` over an array, and a temporary database.

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ActorId, EventSeq, hashText, isNonEmpty, Millis, none, some, WorkspacePath } from '@fwa/core';
import type { NonEmptyArray, Option, Result, Sha256 } from '@fwa/core';
import {
  arrayFactIndex,
  CalendarDate,
  ConceptLabel,
  decide,
  FactId,
  FiniteNumber,
  foldEvents,
  IndexerName,
  IndexerVersion,
  LiteralText,
  PositiveInt,
  PredicateDescription,
  PredicateName,
  ProjectMemory,
  QueryCursor,
  ReasonText,
  RecordId,
  seedVocabulary,
  SymbolName,
  SystemGraphName,
  VariableName,
} from '../src/index.ts';
import { openNodeSqlStore } from '../src/store/node-sql.ts';
import type { NodeSqlStore } from '../src/store/node-sql.ts';
import type {
  AgentOrigin,
  Caller,
  Command,
  EventRef,
  Fact,
  FactDraft,
  FactError,
  FactEvent,
  GraphNode,
  Pattern,
  Projection,
  QueryLimits,
  Reply,
  Stamp,
  SystemGraph,
  Term,
} from '../src/index.ts';

export function must<T, E>(result: Result<T, E>): T {
  if (result.ok) return result.value;
  throw new Error(`expected a value, got the error ${JSON.stringify(result.error)}`);
}

export function mustFail<T, E>(result: Result<T, E>): E {
  if (!result.ok) return result.error;
  throw new Error('expected an error, got a value');
}

export function nonEmptyOf<T>(items: readonly T[]): NonEmptyArray<T> {
  if (isNonEmpty(items)) return items;
  throw new Error('expected at least one item');
}

export const actor = (text: string): ActorId => must(ActorId.parse(text));
export const seq = (value: number): EventSeq => must(EventSeq.parse(value));
export const millis = (value: number): Millis => must(Millis.parse(value));
export const positive = (value: number): PositiveInt => must(PositiveInt.parse(value));
export const pred = (text: string): PredicateName => must(PredicateName.parse(text));
export const describe = (text: string): PredicateDescription => must(PredicateDescription.parse(text));
export const factId = (text: string): FactId => must(FactId.parse(text));
export const reason = (text: string): ReasonText => must(ReasonText.parse(text));
export const variable = (text: string): VariableName => must(VariableName.parse(text));
export const cursor = (text: string): QueryCursor => must(QueryCursor.parse(text));
export const graphName = (text: string): SystemGraphName => must(SystemGraphName.parse(text));
export const indexerName = (text: string): IndexerName => must(IndexerName.parse(text));
export const indexerVersion = (text: string): IndexerVersion => must(IndexerVersion.parse(text));
export const contentHash = (content: string): Sha256 => hashText(content);

export const concept = (label: string): GraphNode => ({ kind: 'Concept', label: must(ConceptLabel.parse(label)) });
export const file = (path: string): GraphNode => ({ kind: 'File', path: must(WorkspacePath.parse(path)) });
export const symbol = (name: string, content: string): GraphNode => ({
  kind: 'Symbol',
  name: must(SymbolName.parse(name)),
  contentHash: contentHash(content),
});
export const conversation = (id: string): GraphNode => ({ kind: 'Conversation', actor: actor(id) });
export const eventNode = (id: string, at: number): GraphNode => ({ kind: 'Event', actor: actor(id), seq: seq(at) });
export const agentNode = (id: string): GraphNode => ({ kind: 'Agent', actor: actor(id) });
export const workflowNode = (id: string): GraphNode => ({ kind: 'WorkflowNode', actor: actor(id) });
export const task = (id: string): GraphNode => ({ kind: 'Task', id: must(RecordId.parse(id)) });
export const decision = (id: string): GraphNode => ({ kind: 'Decision', id: must(RecordId.parse(id)) });
export const bug = (id: string): GraphNode => ({ kind: 'BugRecord', id: must(RecordId.parse(id)) });
export const text = (value: string): GraphNode => ({
  kind: 'Literal',
  value: { kind: 'Text', text: must(LiteralText.parse(value)) },
});
export const numberLiteral = (value: number): GraphNode => ({
  kind: 'Literal',
  value: { kind: 'Number', value: must(FiniteNumber.parse(value)) },
});
export const dateLiteral = (value: string): GraphNode => ({
  kind: 'Literal',
  value: { kind: 'Date', date: must(CalendarDate.parse(value)) },
});
export const booleanLiteral = (value: boolean): GraphNode => ({ kind: 'Literal', value: { kind: 'Boolean', value } });

export const eventRef = (id: string, at: number): EventRef => ({ actor: actor(id), seq: seq(at) });

export function draft(subject: GraphNode, predicate: string, object: GraphNode, origin: AgentOrigin = 'agent_observed'): FactDraft {
  return { subject, predicate: pred(predicate), object, origin, atContent: none };
}

export function draftAt(subject: GraphNode, predicate: string, object: GraphNode, content: string): FactDraft {
  return { subject, predicate: pred(predicate), object, origin: 'agent_observed', atContent: some(contentHash(content)) };
}

export const v = (name: string): Term => ({ kind: 'Variable', name: variable(name) });
export const n = (node: GraphNode): Term => ({ kind: 'Node', node });
export const pattern = (subject: Term, predicate: string, object: Term): Pattern => ({ subject, predicate: pred(predicate), object });

export function limits(maxPatterns: number, maxDepth: number, maxResults: number): QueryLimits {
  return { maxPatterns: positive(maxPatterns), maxDepth: positive(maxDepth), maxResults: positive(maxResults) };
}

export const noCursor: Option<QueryCursor> = none;

// --- a project memory with no storage: decide over the fold of an array -----------------------

/** The log of a project memory held in an array. Each command is decided against the fold of the log so far. */
export class PureMemory {
  readonly log: FactEvent[] = [];

  projection(): Projection {
    return must(foldEvents(seedVocabulary, this.log));
  }

  facts(): readonly Fact[] {
    return this.projection().facts;
  }

  stamp(event: number, at: number, conversationId = 'main'): Stamp {
    return { agent: actor('main'), conversation: actor(conversationId), event: seq(event), at: millis(at), seq: seq(this.log.length) };
  }

  run(command: Command): Result<Reply, FactError> {
    const { vocabulary, facts } = this.projection();
    const decision = decide(vocabulary, command, arrayFactIndex(facts));
    if (!decision.ok) return decision;
    this.log.push(...decision.value.events);
    return { ok: true, value: decision.value.reply };
  }
}

// --- a project memory on a temporary database file ---------------------------------------------

export function caller(event: number, at: number, write: Caller['write'] = 'CanWrite'): Caller {
  return { agent: actor('main'), conversation: actor('main'), event: seq(event), at: millis(at), write };
}

export interface TempDatabase {
  readonly path: string;
  open(): NodeSqlStore;
  remove(): void;
}

export function tempDatabase(): TempDatabase {
  const directory = mkdtempSync(join(tmpdir(), 'fwa-facts-'));
  const path = join(directory, 'project-memory.sqlite');
  const opened: NodeSqlStore[] = [];
  return {
    path,
    open: () => {
      const store = must(openNodeSqlStore(path));
      opened.push(store);
      return store;
    },
    remove: () => {
      for (const store of opened) {
        try {
          store.close();
        } catch {
          // Already closed by the test.
        }
      }
      rmSync(directory, { recursive: true, force: true });
    },
  };
}

export function openMemory(store: NodeSqlStore, queryLimits: QueryLimits, systemGraphs: readonly SystemGraph[] = []): ProjectMemory {
  return must(ProjectMemory.open(store, { limits: queryLimits, scanChunk: positive(3), systemGraphs }));
}
