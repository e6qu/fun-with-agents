// Imperative shell: the project-memory actor's storage (22.8, D31, D32). It
// decides nothing. Each write asks the pure `decide`, appends the events it
// returns to the log and updates the projection, in one transaction. The log is
// the source of truth; the tables are a projection that `rebuild` refolds.
//
// Text search uses an FTS5 table. `node:sqlite` is compiled with FTS5; a host
// without it fails to open, loudly, rather than searching some other way.

import { absurd, err, EventSeq, none, ok, some } from '@fwa/core';
import type { ActorId, Millis, NonEmptyArray, Option, Result, Sha256, WorkspacePath } from '@fwa/core';
import { parseJson } from '@fwa/codec';
import type { PositiveInt, PredicateName, SystemGraphName } from '../pure/brands.ts';
import { factCodec, factEventCodec, predicateCodec } from '../pure/codecs.ts';
import { decide } from '../pure/decide.ts';
import type { Command, Reply, Stamp } from '../pure/decide.ts';
import { projectEvent } from '../pure/events.ts';
import type { FactEvent, LogFault } from '../pure/events.ts';
import { isRetracted, isSuperseded } from '../pure/fact.ts';
import { alreadyIndexed } from '../pure/indexing.ts';
import type { Indexer } from '../pure/indexing.ts';
import type { Fact, FactError, FactScope } from '../pure/fact.ts';
import { mergeFactIndexes, nodeSearchWords } from '../pure/fact-index.ts';
import type { FactIndex, PredicateFilter, SearchTerms } from '../pure/fact-index.ts';
import { nodeKey } from '../pure/node.ts';
import type { GraphNode } from '../pure/node.ts';
import { map, neighbours, path, query, search } from '../pure/query.ts';
import type {
  MapInput,
  MapOutput,
  NeighboursInput,
  NeighboursOutput,
  PathInput,
  PathOutput,
  QueryInput,
  QueryLimits,
  QueryOutput,
  SearchInput,
  SearchOutput,
} from '../pure/query.ts';
import { assertCommand, indexedCommand } from '../pure/tools.ts';
import type {
  AssertInput,
  AssertOutput,
  IndexedFacts,
  RegisterInput,
  RegisterOutput,
  RetractInput,
  RetractOutput,
  VerifyInput,
  VerifyOutput,
  VocabularyEntry,
  VocabularyOutput,
} from '../pure/tools.ts';
import { listPredicates, registerPredicate, seedVocabulary } from '../pure/vocabulary.ts';
import type { Predicate, Vocabulary } from '../pure/vocabulary.ts';
import type { SqlRow, SqlStore, SqlValue } from './sql.ts';

// --- who is calling -----------------------------------------------------------------

/** Whether the caller's role has a policy rule that allows writing facts (22.8). */
export type WritePermission = 'CanWrite' | 'ReadOnly';

/** Who is calling a write tool, from which event of which conversation, and when. */
export interface Caller {
  readonly agent: ActorId;
  readonly conversation: ActorId;
  readonly event: EventSeq;
  readonly at: Millis;
  readonly write: WritePermission;
}

// --- system graphs (F8) -----------------------------------------------------------------

/**
 * One of the system's own structures, presented as facts: conversation links,
 * workflow graphs, the self-manifest, bug records. It is read through the same
 * query tools and can never be written through them.
 */
export interface SystemGraph {
  readonly name: SystemGraphName;
  /** The predicates its facts use. Agents cannot assert facts with them. */
  readonly predicates: readonly Predicate[];
  readonly index: FactIndex;
}

export interface ProjectMemoryOptions {
  readonly limits: QueryLimits;
  /** How many rows one SQL read fetches while a listing is consumed. */
  readonly scanChunk: PositiveInt;
  readonly systemGraphs: readonly SystemGraph[];
}

export type OpenError =
  /** The log cannot be folded. */
  | { readonly kind: 'LogFault'; readonly fault: LogFault }
  /** A system graph declares a predicate that the project's vocabulary, or another system graph, already has. */
  | { readonly kind: 'SystemPredicateClash'; readonly graph: SystemGraphName; readonly predicate: PredicateName };

export interface RebuildReport {
  /** How many log events were folded. */
  readonly events: number;
}

// --- schema ---------------------------------------------------------------------------

/** Bumped when the projection tables change shape, which makes the next open rebuild them. */
const PROJECTION_VERSION = 1;

const LOG_SCHEMA = `
CREATE TABLE IF NOT EXISTS events (
  seq INTEGER PRIMARY KEY,
  at INTEGER NOT NULL,
  kind TEXT NOT NULL,
  body TEXT NOT NULL
) STRICT;
CREATE TRIGGER IF NOT EXISTS events_never_updated BEFORE UPDATE ON events
BEGIN SELECT RAISE(ABORT, 'the fact event log is append-only'); END;
CREATE TRIGGER IF NOT EXISTS events_never_deleted BEFORE DELETE ON events
BEGIN SELECT RAISE(ABORT, 'the fact event log is append-only'); END;
CREATE TABLE IF NOT EXISTS projection_state (
  id INTEGER PRIMARY KEY CHECK (id = 0),
  version INTEGER NOT NULL,
  applied INTEGER NOT NULL
) STRICT;
`;

const DROP_PROJECTION = `
DROP TABLE IF EXISTS facts;
DROP TABLE IF EXISTS predicates;
DROP TABLE IF EXISTS search_nodes;
DROP TABLE IF EXISTS search_text;
`;

const CREATE_PROJECTION = `
CREATE TABLE facts (
  ord INTEGER PRIMARY KEY,
  id TEXT NOT NULL UNIQUE,
  subject_key TEXT NOT NULL,
  predicate TEXT NOT NULL,
  object_key TEXT NOT NULL,
  retracted INTEGER NOT NULL,
  superseded INTEGER NOT NULL,
  body TEXT NOT NULL
) STRICT;
CREATE INDEX facts_by_subject ON facts (subject_key);
CREATE INDEX facts_by_predicate ON facts (predicate);
CREATE INDEX facts_by_object ON facts (object_key);
CREATE INDEX facts_by_triple ON facts (subject_key, predicate, object_key);
CREATE TABLE predicates (
  ord INTEGER PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  body TEXT NOT NULL
) STRICT;
CREATE TABLE search_nodes (
  id INTEGER PRIMARY KEY,
  node_key TEXT NOT NULL UNIQUE
) STRICT;
CREATE VIRTUAL TABLE search_text USING fts5 (words, tokenize = "unicode61 remove_diacritics 0");
`;

// --- parsing rows -----------------------------------------------------------------------

function textColumn(row: SqlRow, column: string): string {
  const value = row[column];
  if (typeof value === 'string') return value;
  throw new Error(`fact store: column ${column} does not hold text`);
}

function intColumn(row: SqlRow, column: string): number {
  const value = row[column];
  if (typeof value === 'number' && Number.isSafeInteger(value)) return value;
  // A store may hand back a bigint for a value outside the safe range (the wasmtime host does); Number would round it.
  if (typeof value === 'bigint' && Number.isSafeInteger(Number(value))) return Number(value);
  throw new Error(`fact store: column ${column} does not hold an integer`);
}

function factOfRow(row: SqlRow): Fact {
  const parsed = parseJson(factCodec, textColumn(row, 'body'));
  if (parsed.ok) return parsed.value;
  throw new Error(`fact store: a projected fact is unreadable at ${parsed.error.path}: expected ${parsed.error.expected}`);
}

function predicateOfRow(row: SqlRow): Predicate {
  const parsed = parseJson(predicateCodec, textColumn(row, 'body'));
  if (parsed.ok) return parsed.value;
  throw new Error(`fact store: a projected predicate is unreadable at ${parsed.error.path}: expected ${parsed.error.expected}`);
}

function seqOfRow(row: SqlRow): EventSeq {
  const seq = intColumn(row, 'seq');
  if (EventSeq.is(seq)) return seq;
  throw new Error('fact store: an event has a malformed sequence number');
}

function eventOfRow(row: SqlRow): Result<FactEvent, LogFault> {
  const seq = seqOfRow(row);
  const parsed = parseJson(factEventCodec, textColumn(row, 'body'));
  if (!parsed.ok) return err({ kind: 'UnreadableEvent', seq, ...parsed.error });
  if (parsed.value.seq !== seq) return err({ kind: 'OutOfOrder', seq: parsed.value.seq, expected: seq });
  return parsed;
}

// --- the index over SQL -------------------------------------------------------------------

function scopeSql(scope: FactScope): string {
  switch (scope) {
    case 'Current':
      return ' AND retracted = 0 AND superseded = 0';
    case 'WithSuperseded':
      return ' AND retracted = 0';
    case 'WithRetracted':
      return ' AND superseded = 0';
    case 'All':
      return '';
    default:
      return absurd(scope);
  }
}

interface Where {
  readonly sql: string;
  readonly params: readonly SqlValue[];
}

function withPredicates(column: string, key: string, predicates: PredicateFilter): Where {
  switch (predicates.kind) {
    case 'AnyPredicate':
      return { sql: `${column} = ?`, params: [key] };
    case 'Only':
      return {
        sql: `${column} = ? AND predicate IN (${predicates.predicates.map(() => '?').join(', ')})`,
        params: [key, ...predicates.predicates],
      };
    default:
      return absurd(predicates);
  }
}

/** The FTS5 query that finds text in which every term begins a word. Terms hold only letters and digits. */
function matchQuery(terms: SearchTerms): string {
  return terms.map((term) => `"${term}"*`).join(' AND ');
}

const MATCHING_NODES = 'SELECT node_key FROM search_nodes WHERE id IN (SELECT rowid FROM search_text WHERE search_text MATCH ?)';

/** A `FactIndex` over the projection tables. Listings are read `chunk` rows at a time, as they are consumed. */
export function sqlFactIndex(store: SqlStore, chunk: PositiveInt): FactIndex {
  function* scan(where: Where, scope: FactScope): Iterable<Fact> {
    const sql = `SELECT ord, body FROM facts WHERE ${where.sql}${scopeSql(scope)} AND ord > ? ORDER BY ord LIMIT ?`;
    let after = -1;
    for (;;) {
      const rows = store.all(sql, [...where.params, after, chunk]);
      for (const row of rows) {
        after = intColumn(row, 'ord');
        yield factOfRow(row);
      }
      if (rows.length < chunk) return;
    }
  }
  return {
    byId: (id): Option<Fact> => {
      const [row] = store.all('SELECT body FROM facts WHERE id = ?', [id]);
      return row === undefined ? none : some(factOfRow(row));
    },
    byTriple: (triple, scope) =>
      scan(
        { sql: 'subject_key = ? AND predicate = ? AND object_key = ?', params: [nodeKey(triple.subject), triple.predicate, nodeKey(triple.object)] },
        scope,
      ),
    bySubject: (subject, predicates, scope) => scan(withPredicates('subject_key', nodeKey(subject), predicates), scope),
    byObject: (object, predicates, scope) => scan(withPredicates('object_key', nodeKey(object), predicates), scope),
    byPredicate: (predicate, scope) => scan({ sql: 'predicate = ?', params: [predicate] }, scope),
    search: (terms, scope) => {
      const match = matchQuery(terms);
      return scan({ sql: `(subject_key IN (${MATCHING_NODES}) OR object_key IN (${MATCHING_NODES}))`, params: [match, match] }, scope);
    },
  };
}

// --- the actor's storage -------------------------------------------------------------------

/** Carries a log fault out of a transaction, so that the transaction rolls back. */
class LogFaultError extends Error {
  readonly fault: LogFault;

  constructor(fault: LogFault) {
    super(`fact log fault: ${fault.kind} at event ${fault.seq}`);
    this.fault = fault;
  }
}

function flag(value: boolean): number {
  return value ? 1 : 0;
}

export class ProjectMemory {
  readonly #store: SqlStore;
  readonly #options: ProjectMemoryOptions;
  /** The project's own facts: what writes are decided against. */
  readonly #own: FactIndex;
  /** The project's facts and the system graphs, read as one: what queries see. */
  readonly #all: FactIndex;

  private constructor(store: SqlStore, options: ProjectMemoryOptions) {
    this.#store = store;
    this.#options = options;
    this.#own = sqlFactIndex(store, options.scanChunk);
    const indexes: NonEmptyArray<FactIndex> = [this.#own, ...options.systemGraphs.map((graph) => graph.index)];
    this.#all = mergeFactIndexes(indexes);
  }

  /**
   * Opens the project memory on `store`. This is recovery and the only way in
   * (principle 8): the schema is ensured, and a projection that is not exactly
   * the fold of the log is rebuilt from it.
   */
  static open(store: SqlStore, options: ProjectMemoryOptions): Result<ProjectMemory, OpenError> {
    const memory = new ProjectMemory(store, options);
    store.exec(LOG_SCHEMA);
    // A projection that is current was created by the rebuild that marked it so.
    if (!memory.#projectionIsCurrent()) {
      const rebuilt = memory.rebuild();
      if (!rebuilt.ok) return err({ kind: 'LogFault', fault: rebuilt.error });
    }
    let vocabulary = memory.#ownVocabulary();
    for (const graph of options.systemGraphs) {
      for (const predicate of graph.predicates) {
        const next = registerPredicate(vocabulary, predicate);
        if (!next.ok) return err({ kind: 'SystemPredicateClash', graph: graph.name, predicate: predicate.name });
        vocabulary = next.value;
      }
    }
    return ok(memory);
  }

  // --- writes: decide, append, project, in one transaction ---------------------------------

  /** `facts.assert`: adds facts. Each is `Added`, or `AlreadyKnown` with the existing fact. */
  assert(input: AssertInput, caller: Caller): Result<AssertOutput, FactError> {
    const reply = this.#write(caller, (stamp) => assertCommand(input, stamp));
    if (!reply.ok) return reply;
    if (reply.value.kind === 'Asserted') return ok({ results: reply.value.outcomes });
    throw new Error(`fact store: an assertion was answered with ${reply.value.kind}`);
  }

  /** Adds the facts a code indexer derived from one file content (22.7). */
  assertIndexed(input: IndexedFacts, caller: Caller): Result<AssertOutput, FactError> {
    const reply = this.#write(caller, (stamp) => indexedCommand(input, stamp));
    if (!reply.ok) return reply;
    if (reply.value.kind === 'Asserted') return ok({ results: reply.value.outcomes });
    throw new Error(`fact store: an assertion was answered with ${reply.value.kind}`);
  }

  /** Whether this version of the indexer has already read this content of this file (22.7, D34). */
  indexed(which: Indexer, path: WorkspacePath, hash: Sha256): boolean {
    return alreadyIndexed(this.#own, which, path, hash);
  }

  /** `facts.retract`: records that a fact no longer stands, and why. The fact stays (F4). */
  retract(input: RetractInput, caller: Caller): Result<RetractOutput, FactError> {
    const reply = this.#write(caller, (stamp) => ({ kind: 'Retract', stamp, fact: input.fact, reason: input.reason }));
    if (!reply.ok) return reply;
    if (reply.value.kind === 'Retracted') return ok({ fact: reply.value.fact });
    throw new Error(`fact store: a retraction was answered with ${reply.value.kind}`);
  }

  /** `facts.verify`: marks a fact verified, citing the evidence event. */
  verify(input: VerifyInput, caller: Caller): Result<VerifyOutput, FactError> {
    const reply = this.#write(caller, (stamp) => ({ kind: 'Verify', stamp, fact: input.fact, evidence: input.evidence }));
    if (!reply.ok) return reply;
    if (reply.value.kind === 'Verified') return ok({ fact: reply.value.fact });
    throw new Error(`fact store: a verification was answered with ${reply.value.kind}`);
  }

  /** `facts.register`: adds a predicate to the vocabulary. */
  register(input: RegisterInput, caller: Caller): Result<RegisterOutput, FactError> {
    const reply = this.#write(caller, (stamp) => ({ kind: 'Register', stamp, predicate: input.predicate }));
    if (!reply.ok) return reply;
    if (reply.value.kind === 'Registered') return ok({ predicate: reply.value.predicate });
    throw new Error(`fact store: a registration was answered with ${reply.value.kind}`);
  }

  // --- reads: the project's facts and the system graphs, as one graph ------------------------

  /** `facts.query` */
  query(input: QueryInput): Result<QueryOutput, FactError> {
    return query(this.#readVocabulary(), this.#all, input, this.#options.limits);
  }

  /** `facts.neighbours` */
  neighbours(input: NeighboursInput): Result<NeighboursOutput, FactError> {
    return neighbours(this.#all, input, this.#options.limits);
  }

  /** `facts.path` */
  path(input: PathInput): Result<PathOutput, FactError> {
    return path(this.#readVocabulary(), this.#all, input, this.#options.limits);
  }

  /** `facts.map` */
  map(input: MapInput): Result<MapOutput, FactError> {
    return map(this.#readVocabulary(), this.#all, input, this.#options.limits);
  }

  /** `facts.search` */
  search(input: SearchInput): SearchOutput {
    return search(this.#all, input, this.#options.limits);
  }

  /** `facts.vocabulary`: the project's predicates, then those of the system graphs. */
  vocabulary(): VocabularyOutput {
    const entries: VocabularyEntry[] = listPredicates(this.#ownVocabulary()).map((predicate) => ({ predicate, access: 'Writable' }));
    for (const graph of this.#options.systemGraphs) {
      for (const predicate of graph.predicates) entries.push({ predicate, access: 'ReadOnly' });
    }
    return { predicates: entries };
  }

  // --- the log and its projection -------------------------------------------------------------

  /** Reads up to `limit` events of the log, starting at `from`. */
  readLog(from: EventSeq, limit: PositiveInt): Result<readonly FactEvent[], LogFault> {
    const events: FactEvent[] = [];
    for (const row of this.#store.all('SELECT seq, body FROM events WHERE seq >= ? ORDER BY seq LIMIT ?', [from, limit])) {
      const event = eventOfRow(row);
      if (!event.ok) return event;
      events.push(event.value);
    }
    return ok(events);
  }

  /**
   * Drops the projection and refolds it from the log, in one transaction. A
   * log that cannot be folded is reported and leaves the store as it was.
   */
  rebuild(): Result<RebuildReport, LogFault> {
    try {
      return ok(
        this.#store.transaction(() => {
          this.#store.exec(DROP_PROJECTION);
          this.#store.exec(CREATE_PROJECTION);
          let vocabulary = seedVocabulary;
          let expected = 0;
          for (;;) {
            const rows = this.#store.all('SELECT seq, body FROM events WHERE seq >= ? ORDER BY seq LIMIT ?', [expected, this.#options.scanChunk]);
            for (const row of rows) {
              const event = eventOfRow(row);
              if (!event.ok) throw new LogFaultError(event.error);
              if (event.value.seq !== expected) {
                throw new LogFaultError({ kind: 'OutOfOrder', seq: event.value.seq, expected: this.#seq(expected) });
              }
              vocabulary = this.#project(vocabulary, event.value);
              expected += 1;
            }
            if (rows.length < this.#options.scanChunk) break;
          }
          this.#markProjected(expected);
          return { events: expected };
        }),
      );
    } catch (cause) {
      if (cause instanceof LogFaultError) return err(cause.fault);
      throw cause;
    }
  }

  // --- private --------------------------------------------------------------------------------

  #seq(value: number): EventSeq {
    if (EventSeq.is(value)) return value;
    throw new Error('fact store: the log ran out of sequence numbers');
  }

  /** The sequence number the next event gets: the log is numbered from zero without gaps. */
  #logLength(): number {
    const [row] = this.#store.all('SELECT COALESCE(MAX(seq) + 1, 0) AS length FROM events', []);
    if (row === undefined) throw new Error('fact store: the log length could not be read');
    return intColumn(row, 'length');
  }

  #projectionIsCurrent(): boolean {
    const [row] = this.#store.all('SELECT version, applied FROM projection_state WHERE id = 0', []);
    if (row === undefined) return false;
    return intColumn(row, 'version') === PROJECTION_VERSION && intColumn(row, 'applied') === this.#logLength();
  }

  #markProjected(applied: number): void {
    this.#store.run(
      'INSERT INTO projection_state (id, version, applied) VALUES (0, ?, ?) ON CONFLICT (id) DO UPDATE SET version = excluded.version, applied = excluded.applied',
      [PROJECTION_VERSION, applied],
    );
  }

  /** The repository's vocabulary and the predicates registered at run time. */
  #ownVocabulary(): Vocabulary {
    let vocabulary = seedVocabulary;
    for (const row of this.#store.all('SELECT body FROM predicates ORDER BY ord', [])) {
      const next = registerPredicate(vocabulary, predicateOfRow(row));
      if (!next.ok) throw new Error(`fact store: predicate ${next.error.predicate} is projected twice`);
      vocabulary = next.value;
    }
    return vocabulary;
  }

  /** The vocabulary queries are checked against: the project's, and the system graphs'. */
  #readVocabulary(): Vocabulary {
    let vocabulary = this.#ownVocabulary();
    for (const graph of this.#options.systemGraphs) {
      for (const predicate of graph.predicates) {
        const next = registerPredicate(vocabulary, predicate);
        // A name registered after open that a system graph also uses was refused by `register`.
        if (!next.ok) throw new Error(`fact store: system graph ${graph.name} and the vocabulary both have ${predicate.name}`);
        vocabulary = next.value;
      }
    }
    return vocabulary;
  }

  /** What a system graph forbids about a command: writing with its predicates, or changing its facts (F8). */
  #refusedBySystemGraph(command: Command): Option<FactError> {
    for (const graph of this.#options.systemGraphs) {
      const owns = (name: PredicateName): boolean => graph.predicates.some((predicate) => predicate.name === name);
      switch (command.kind) {
        case 'Assert':
          for (const proposal of command.facts) {
            if (owns(proposal.predicate)) return some({ kind: 'ReadOnlyPredicate', predicate: proposal.predicate, graph: graph.name });
          }
          break;
        case 'Register':
          if (owns(command.predicate.name)) return some({ kind: 'PredicateExists', predicate: command.predicate.name });
          break;
        case 'Retract':
        case 'Verify':
          if (this.#own.byId(command.fact).kind === 'None' && graph.index.byId(command.fact).kind === 'Some') {
            return some({ kind: 'ReadOnlyFact', fact: command.fact, graph: graph.name });
          }
          break;
        default:
          return absurd(command);
      }
    }
    return none;
  }

  #write(caller: Caller, commandFor: (stamp: Stamp) => Command): Result<Reply, FactError> {
    switch (caller.write) {
      case 'ReadOnly':
        return err({ kind: 'WriteDenied', agent: caller.agent });
      case 'CanWrite':
        break;
      default:
        return absurd(caller.write);
    }
    try {
      return this.#store.transaction((): Result<Reply, FactError> => {
        const first = this.#logLength();
        const command = commandFor({
          agent: caller.agent,
          conversation: caller.conversation,
          event: caller.event,
          at: caller.at,
          seq: this.#seq(first),
        });
        const refused = this.#refusedBySystemGraph(command);
        if (refused.kind === 'Some') return err(refused.value);
        let vocabulary = this.#ownVocabulary();
        const decision = decide(vocabulary, command, this.#own);
        if (!decision.ok) return decision;
        for (const event of decision.value.events) {
          this.#store.run('INSERT INTO events (seq, at, kind, body) VALUES (?, ?, ?, ?)', [
            event.seq,
            event.at,
            event.kind,
            factEventCodec.encode(event),
          ]);
          vocabulary = this.#project(vocabulary, event);
        }
        this.#markProjected(first + decision.value.events.length);
        return ok(decision.value.reply);
      });
    } catch (cause) {
      // An event `decide` returned does not fold: a bug, not a domain failure. The transaction has rolled back.
      if (cause instanceof LogFaultError) throw new Error(cause.message);
      throw cause;
    }
  }

  /** Applies one event to the projection tables and returns the vocabulary after it. */
  #project(vocabulary: Vocabulary, event: FactEvent): Vocabulary {
    const projected = projectEvent(vocabulary, this.#own, event);
    if (!projected.ok) throw new LogFaultError(projected.error);
    const change = projected.value;
    switch (change.kind) {
      case 'FactAdded': {
        const { fact } = change;
        this.#store.run(
          'INSERT INTO facts (ord, id, subject_key, predicate, object_key, retracted, superseded, body) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
          [
            change.seq,
            fact.id,
            nodeKey(fact.triple.subject),
            fact.triple.predicate,
            nodeKey(fact.triple.object),
            flag(isRetracted(fact)),
            flag(isSuperseded(fact)),
            factCodec.encode(fact),
          ],
        );
        this.#makeSearchable(fact.triple.subject);
        this.#makeSearchable(fact.triple.object);
        return vocabulary;
      }
      case 'FactChanged': {
        const { fact } = change;
        this.#store.run('UPDATE facts SET retracted = ?, superseded = ?, body = ? WHERE id = ?', [
          flag(isRetracted(fact)),
          flag(isSuperseded(fact)),
          factCodec.encode(fact),
          fact.id,
        ]);
        return vocabulary;
      }
      case 'PredicateAdded': {
        const next = registerPredicate(vocabulary, change.predicate);
        if (!next.ok) throw new LogFaultError({ kind: 'DuplicatePredicate', seq: change.seq, predicate: change.predicate.name });
        this.#store.run('INSERT INTO predicates (ord, name, body) VALUES (?, ?, ?)', [
          change.seq,
          change.predicate.name,
          predicateCodec.encode(change.predicate),
        ]);
        return next.value;
      }
      default:
        return absurd(change);
    }
  }

  /** Puts a concept's label or a literal's text into the text index, once per node. */
  #makeSearchable(node: GraphNode): void {
    const words = nodeSearchWords(node);
    if (words.length === 0) return;
    const key = nodeKey(node);
    if (this.#store.all('SELECT id FROM search_nodes WHERE node_key = ?', [key]).length > 0) return;
    this.#store.run('INSERT INTO search_nodes (node_key) VALUES (?)', [key]);
    this.#store.run('INSERT INTO search_text (rowid, words) SELECT id, ? FROM search_nodes WHERE node_key = ?', [words.join(' '), key]);
  }
}
