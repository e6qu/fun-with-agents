// The system graph (F8, 22.6): what the system already records about itself,
// read as facts through the same query tools as the project's own facts.
// Nothing is stored a second time: every fact here is computed from the
// directory's log, a workflow's graph and log, the self-manifest or the bug
// records, and computed again when one of them has changed. The project
// memory refuses every write that names one of these predicates or facts.

import { ActorId, EventSeq, WorkspacePath, absurd, makeWorkflow, none, some } from '@fwa/core';
import type { DirectoryEvent, LinkKind, Millis, NonEmptyArray, Option, Workflow, WorkflowEvent, WorkflowParameters, WorkflowState } from '@fwa/core';
import { parseJson, wire } from '@fwa/codec';
import {
  ConceptLabel,
  FactId,
  LiteralText,
  PredicateDescription,
  PredicateName,
  RecordId,
  SystemGraphName,
  arrayFactIndex,
  makePredicate,
} from '@fwa/facts';
import type { Cardinality, Fact, FactIndex, GraphNode, NodeKind, Origin, Predicate, Provenance, Status, SystemGraph } from '@fwa/facts';
import { selfRecordCodec } from '@fwa/self';
import type { RecordOrigin, SelfManifest, SelfRecord, Sourced } from '@fwa/self';
import { actorSpec } from './actor-spec.ts';
import type { Store } from '@fwa/ports';

// --- building blocks -----------------------------------------------------------------

function predicate(name: string, description: string, subjects: NonEmptyArray<NodeKind>, objects: NonEmptyArray<NodeKind>, cardinality: Cardinality): Predicate {
  if (!PredicateName.is(name)) throw new Error(`system predicate has a malformed name: ${name}`);
  if (!PredicateDescription.is(description)) throw new Error(`system predicate ${name} has a malformed description`);
  return makePredicate(name, description, subjects, objects, cardinality);
}

function graphName(text: string): SystemGraphName {
  if (SystemGraphName.is(text)) return text;
  throw new Error(`not a system graph name: ${text}`);
}

function seq(value: number, what: string): EventSeq {
  if (EventSeq.is(value)) return value;
  throw new Error(`${what}: not an event sequence number: ${value}`);
}

function actorId(text: string): ActorId {
  if (ActorId.is(text)) return text;
  throw new Error(`not an actor id: ${text}`);
}

/** The largest text a literal holds (22.2). */
const LITERAL_LIMIT = 4096;

/** A text value. Longer text is cut to what a literal holds; the whole of it stays in the record it came from. */
function text(value: string): GraphNode {
  const cut = value.length > LITERAL_LIMIT ? `${value.slice(0, LITERAL_LIMIT - 1)}…` : value;
  if (!LiteralText.is(cut)) throw new Error('a system fact has text that is not a literal');
  return { kind: 'Literal', value: { kind: 'Text', text: cut } };
}

function concept(label: string): GraphNode {
  if (!ConceptLabel.is(label)) throw new Error(`a system fact names a concept that is not a label: ${label.slice(0, 80)}`);
  return { kind: 'Concept', label };
}

function file(path: string): GraphNode {
  const parsed = WorkspacePath.parse(path);
  if (!parsed.ok) throw new Error(`a system fact names a file that is not a workspace path: ${path.slice(0, 80)}`);
  return { kind: 'File', path: parsed.value };
}

const conversation = (actor: ActorId): GraphNode => ({ kind: 'Conversation', actor });

/**
 * The fact numbered `ordinal` among those of one event of one log. System
 * facts are never retracted or superseded: when what they describe changes,
 * the fact is no longer there and another is.
 */
function systemFact(
  provenance: Provenance,
  ordinal: number,
  subject: GraphNode,
  by: Predicate,
  object: GraphNode,
  origin: Origin,
  status: Status,
): Fact {
  return {
    id: FactId.derive(provenance.conversation, provenance.event, ordinal),
    triple: { subject, predicate: by.name, object },
    provenance,
    origin,
    status,
    validity: { kind: 'Since', at: provenance.at },
  };
}

const OBSERVED: Origin = { kind: 'agent_observed' };
const ASSERTED: Status = { kind: 'asserted' };

// --- conversation links (21.2) ---------------------------------------------------------

const LINK_MEANINGS: Readonly<Record<LinkKind, string>> = {
  spawned: 'The subject conversation started the object conversation: a subagent or a workflow.',
  node_of: 'The subject conversation is a node agent of the object workflow.',
  data: 'An output of the subject conversation was delivered to the object conversation along a workflow edge.',
  mail: 'The subject conversation sent a message to the object conversation.',
  continued_as: 'The subject conversation continues as the object conversation: a new epoch or a handoff.',
  forked_from: 'The subject conversation was forked from a point in the object conversation.',
  workspace_base: "The subject conversation's workspace layer was forked from a layer of the object conversation.",
  reviewed: 'The subject conversation reviewed a change produced by the object conversation.',
  reported: 'A bug record or pull request of the subject conversation cites the object conversation.',
};

const LINK_KINDS: readonly LinkKind[] = ['spawned', 'node_of', 'data', 'mail', 'continued_as', 'forked_from', 'workspace_base', 'reviewed', 'reported'];

const LINK_PREDICATES: ReadonlyMap<LinkKind, Predicate> = new Map(
  LINK_KINDS.map((kind) => [kind, predicate(kind, LINK_MEANINGS[kind], ['Conversation'], ['Conversation'], 'Many')]),
);

function linkPredicate(kind: LinkKind): Predicate {
  const found = LINK_PREDICATES.get(kind);
  if (found === undefined) throw new Error(`there is no predicate for the link kind ${kind}`);
  return found;
}

/**
 * One fact for each link the directory recorded, in the order recorded. The
 * fact is the directory's, from the event that recorded it; it is verified by
 * the one event in the one log the link corresponds to (D29).
 */
export function linkFacts(directory: ActorId, events: readonly DirectoryEvent[]): readonly Fact[] {
  const facts: Fact[] = [];
  for (const event of events) {
    if (event.kind !== 'link_recorded') continue;
    const { entry } = event;
    facts.push(
      systemFact(
        { agent: directory, conversation: directory, event: event.seq, at: event.at },
        0,
        conversation(entry.source),
        linkPredicate(entry.link),
        conversation(entry.target),
        OBSERVED,
        { kind: 'verified', evidence: entry.event },
      ),
    );
  }
  return facts;
}

// --- workflow graphs (20, 21.1) ----------------------------------------------------------

const IN_WORKFLOW = predicate('in_workflow', 'The subject node belongs to the object workflow.', ['WorkflowNode'], ['Conversation'], 'OneToOne');
const FEEDS = predicate('feeds', 'An output of the subject node is an input of the object node.', ['WorkflowNode'], ['WorkflowNode'], 'Many');
const NODE_ROLE = predicate('node_role', 'The object is the name of the role the subject node runs as.', ['WorkflowNode'], ['Literal'], 'OneToOne');
const NODE_STATE = predicate(
  'node_state',
  'The object is the state the subject node is in now: Blocked, Ready, Preparing, Running, Succeeded, Failed, Skipped or Cancelled.',
  ['WorkflowNode'],
  ['Literal'],
  'OneToOne',
);

/** A workflow as it is stored: its graph and its log so far. */
export interface WorkflowRecord {
  readonly id: ActorId;
  readonly workflow: Workflow;
  readonly events: readonly WorkflowEvent[];
  /** The state after each event, in the same order: `states[i]` is the state after `events[i]`. */
  readonly states: readonly WorkflowState[];
}

/**
 * A node is named by the conversation of its first run: the workflow's id and
 * the node's id. That name exists before the node has run.
 */
function workflowNode(workflow: ActorId, node: string): GraphNode {
  return { kind: 'WorkflowNode', actor: actorId(`${workflow}.${node}`) };
}

/**
 * The graph of one workflow and the state of each node. The graph is a fact of
 * the workflow's first event; a node's state is a fact of the event that put
 * the node in it. A workflow that has recorded nothing yet has no facts.
 */
export function workflowFacts(record: WorkflowRecord): readonly Fact[] {
  const first = record.events[0];
  if (first === undefined) return [];
  const from = (event: WorkflowEvent): Provenance => ({ agent: record.id, conversation: record.id, event: event.seq, at: event.at });
  const self = conversation(record.id);
  const facts: Fact[] = [];
  const graph = (subject: GraphNode, by: Predicate, object: GraphNode): void => {
    facts.push(systemFact(from(first), facts.length, subject, by, object, OBSERVED, ASSERTED));
  };
  for (const node of record.workflow.nodes) {
    graph(workflowNode(record.id, node.id), IN_WORKFLOW, self);
    graph(workflowNode(record.id, node.id), NODE_ROLE, text(node.brief.role.role));
  }
  for (const edge of record.workflow.edges) graph(workflowNode(record.id, edge.from), FEEDS, workflowNode(record.id, edge.to));

  // Ordinals after the graph's, one per node, so that no two facts of one event share an id.
  const afterGraph = facts.length;
  record.workflow.nodes.forEach((node, index) => {
    let since = first;
    let kind: Option<string> = none;
    record.states.forEach((state, at) => {
      const event = record.events[at];
      const progress = state.nodes.find((candidate) => candidate.id === node.id);
      if (event === undefined || progress === undefined) throw new Error(`workflow ${record.id}: its states do not match its log at ${at}`);
      if (kind.kind === 'None' || kind.value !== progress.state.kind) {
        since = event;
        kind = some(progress.state.kind);
      }
    });
    if (kind.kind === 'None') throw new Error(`workflow ${record.id}: node "${node.id}" has no state`);
    facts.push(systemFact(from(since), afterGraph + index, workflowNode(record.id, node.id), NODE_STATE, text(kind.value), OBSERVED, ASSERTED));
  });
  return facts;
}

// --- the self-manifest (X1, section 16) -----------------------------------------------------

const BUILD_COMMIT = predicate('build_commit', 'The object is the commit the subject build was made from.', ['Concept'], ['Literal'], 'OneToOne');
const BUILD_HOST = predicate('build_host', 'The object is the host the subject build runs on.', ['Concept'], ['Literal'], 'OneToOne');
const HAS_PACKAGE = predicate('has_package', 'The subject build contains the object package, written as name and version.', ['Concept'], ['Literal'], 'Many');
const HAS_EXECUTOR = predicate('has_executor', 'The subject build can run programs with the object executor, written as name and version.', ['Concept'], ['Literal'], 'Many');
const HAS_TOOL = predicate('has_tool', 'The subject build can run the object tool. Which tools a role has is in configuration, not here.', ['Concept'], ['Literal'], 'Many');
const HAS_PYTHON_PACKAGE = predicate('has_python_package', 'The subject build carries the object Python package.', ['Concept'], ['Literal'], 'Many');
const HAS_DOCUMENT = predicate('has_document', 'The object file is a document of the subject build.', ['Concept'], ['File'], 'Many');
const HAS_SOURCE = predicate('has_source', "The object file is part of the subject build's own source.", ['Concept'], ['File'], 'Many');

// The conversation ids system facts carry when no conversation's event made
// them. No conversation has either: each is `directory`, `main` or beneath `main`.
const SELF = actorId('self');
const BUGS = actorId('bugs');

/**
 * What the self graph reads of the manifest. Not its schemas: the shapes of
 * every message, event, effect and setting, which a session that kept them
 * would hold for as long as it is open (3.8).
 */
export type BuildOutline = Pick<SelfManifest, 'identity' | 'packages' | 'executors' | 'tools' | 'pythonPackages' | 'documents' | 'source'>;

function buildOutline(manifest: BuildOutline): BuildOutline {
  return { identity: manifest.identity, packages: manifest.packages, executors: manifest.executors, tools: manifest.tools, pythonPackages: manifest.pythonPackages, documents: manifest.documents, source: manifest.source };
}

/**
 * What the build is, from its manifest: identity, packages, executors, tools,
 * documents and source files. The shapes of its messages and its budgets are
 * not triples and stay in `/self/manifest.json`.
 */
export function manifestFacts(manifest: BuildOutline, at: Millis): readonly Fact[] {
  const provenance: Provenance = { agent: SELF, conversation: SELF, event: seq(0, 'the self-manifest'), at };
  const build = concept(`${manifest.identity.name} ${manifest.identity.version}`);
  const facts: Fact[] = [];
  const add = (by: Predicate, object: GraphNode): void => {
    facts.push(systemFact(provenance, facts.length, build, by, object, OBSERVED, ASSERTED));
  };
  add(BUILD_COMMIT, text(manifest.identity.commit));
  add(BUILD_HOST, text(manifest.identity.host));
  for (const entry of manifest.packages) add(HAS_PACKAGE, text(`${entry.name} ${entry.version}`));
  for (const entry of manifest.executors) add(HAS_EXECUTOR, text(`${entry.name} ${entry.version}`));
  for (const tool of manifest.tools) add(HAS_TOOL, text(tool.name));
  for (const name of manifest.pythonPackages) add(HAS_PYTHON_PACKAGE, text(name));
  for (const document of manifest.documents) add(HAS_DOCUMENT, file(`/self/docs/${document.name}`));
  for (const source of manifest.source.files) add(HAS_SOURCE, file(`/self/src/${source.path}`));
  return facts;
}

// --- bug records (X5, 18.1) --------------------------------------------------------------------

const BUG_SUMMARY = predicate('bug_summary', 'The object is the summary of the subject bug record.', ['BugRecord'], ['Literal'], 'OneToOne');
const BUG_EXPECTED = predicate('bug_expected', 'The object is what the subject bug record says should have happened.', ['BugRecord'], ['Literal'], 'OneToOne');
const BUG_ACTUAL = predicate('bug_actual', 'The object is what the subject bug record says happened instead.', ['BugRecord'], ['Literal'], 'OneToOne');
const BUG_SEVERITY = predicate('bug_severity', 'The object is the severity of the subject bug record: low, medium or high.', ['BugRecord'], ['Literal'], 'OneToOne');
const BUG_COMPONENT = predicate('bug_component', 'The object is the component the subject bug record is about.', ['BugRecord'], ['Literal'], 'OneToOne');
const BUG_FOUND_IN = predicate('bug_found_in', 'The subject bug record reproduces in the object conversation.', ['BugRecord'], ['Conversation'], 'OneToOne');

function bugOrigin(origin: RecordOrigin): Origin {
  switch (origin) {
    case 'agent_observed':
      return { kind: 'agent_observed' };
    case 'user_reported':
      return { kind: 'user_stated' };
    case 'from_untrusted_content':
      // O2, F10: text of such a record is data wherever it is shown.
      return { kind: 'from_untrusted_content' };
    default:
      return absurd(origin);
  }
}

/**
 * The fields of each bug record, in the order the records were written. Each
 * field keeps its own origin (18.1, F10). An improvement candidate is not a
 * bug: it has no facts here, and its place in the order is left empty.
 */
export function bugFacts(records: readonly SelfRecord[]): readonly Fact[] {
  const facts: Fact[] = [];
  records.forEach((record, index) => {
    if (record.kind !== 'Bug') return;
    if (!RecordId.is(record.id)) throw new Error(`bug record ${index} has an id that is not a record id`);
    const subject: GraphNode = { kind: 'BugRecord', id: record.id };
    const provenance: Provenance = { agent: BUGS, conversation: BUGS, event: seq(index, 'a bug record'), at: record.at };
    let ordinal = 0;
    const add = (by: Predicate, object: GraphNode, origin: RecordOrigin): void => {
      facts.push(systemFact(provenance, ordinal, subject, by, object, bugOrigin(origin), ASSERTED));
      ordinal += 1;
    };
    const addText = (by: Predicate, field: Sourced<string>): void => add(by, text(field.value), field.origin);
    addText(BUG_SUMMARY, record.summary);
    addText(BUG_EXPECTED, record.expected);
    addText(BUG_ACTUAL, record.actual);
    addText(BUG_SEVERITY, record.severity);
    addText(BUG_COMPONENT, record.component);
    const reproduction = record.reproduction.value;
    if (reproduction.kind === 'CoreMessage' || reproduction.kind === 'PortInteractions') add(BUG_FOUND_IN, conversation(reproduction.actor), record.reproduction.origin);
  });
  return facts;
}

// --- reading them from the session's store -----------------------------------------------------

/**
 * An index over facts that are computed, not stored: `build` runs again only
 * when `version` answers something new. A query reads the index many times,
 * so the version must be cheap to ask.
 */
function computedIndex(version: () => string, build: () => readonly Fact[]): FactIndex {
  let held: Option<{ readonly version: string; readonly index: FactIndex }> = none;
  const current = (): FactIndex => {
    const now = version();
    if (held.kind === 'Some' && held.value.version === now) return held.value.index;
    const index = arrayFactIndex(build());
    held = some({ version: now, index });
    return index;
  };
  return {
    byId: (id) => current().byId(id),
    byTriple: (triple, scope) => current().byTriple(triple, scope),
    bySubject: (subject, predicates, scope) => current().bySubject(subject, predicates, scope),
    byObject: (object, predicates, scope) => current().byObject(object, predicates, scope),
    byPredicate: (name, scope) => current().byPredicate(name, scope),
    search: (terms, scope) => current().search(terms, scope),
  };
}

const WHOLE_LOG = Number.MAX_SAFE_INTEGER;

export interface SystemGraphSources {
  readonly store: Store;
  readonly directory: ActorId;
  /** The whole manifest may be given: only its outline is kept. */
  readonly manifest: BuildOutline;
  /** When this session was opened: the time the manifest's facts carry. */
  readonly openedAt: Millis;
  /** Needed to rebuild a workflow's actor so that its log can be folded; folding uses none of them. */
  readonly workflowDeadlines: WorkflowParameters['deadlines'];
}

function workflowRecords(sources: Pick<SystemGraphSources, 'store' | 'workflowDeadlines'>): readonly WorkflowRecord[] {
  const { store } = sources;
  const records: WorkflowRecord[] = [];
  for (const actor of store.listActors()) {
    if (actor.kind !== 'Workflow') continue;
    const spec = parseJson(actorSpec, actor.spec);
    if (!spec.ok) throw new Error(`actor "${actor.id}": its stored spec does not parse at ${spec.error.path}`);
    if (spec.value.kind !== 'Workflow') throw new Error(`actor "${actor.id}" is stored as a workflow but its spec is a ${spec.value.kind}`);
    const machine = makeWorkflow({
      self: actor.id,
      spawner: spec.value.spawner,
      workflow: spec.value.workflow,
      start: spec.value.start,
      depth: spec.value.depth,
      deadlines: sources.workflowDeadlines,
    });
    const events: WorkflowEvent[] = [];
    const states: WorkflowState[] = [];
    let state = machine.initial;
    for (const stored of store.readEvents(actor.id, 0, WHOLE_LOG)) {
      const parsed = parseJson(wire.workflowEvent, wire.upgradedEventText(stored.body, stored.version));
      if (!parsed.ok) throw new Error(`log of ${actor.id}: event ${stored.seq} does not parse at ${parsed.error.path}`);
      state = machine.apply(state, parsed.value);
      events.push(parsed.value);
      states.push(state);
    }
    records.push({ id: actor.id, workflow: spec.value.workflow, events, states });
  }
  return records;
}

/**
 * The system graphs of one session (F8), read from where the session already
 * keeps what they show. They are handed to the project memory when it is
 * opened, which is before any agent runs.
 */
export function systemGraphs(sources: SystemGraphSources): readonly SystemGraph[] {
  // The graphs' closures hold these, and not `sources`, which may carry the whole manifest.
  const { store, directory, openedAt, workflowDeadlines } = sources;
  const outline = buildOutline(sources.manifest);
  const position = (actor: ActorId): string => {
    const last = store.lastSeq(actor);
    return last.kind === 'Some' ? String(last.value) : 'empty';
  };
  const bugText = (): string => {
    const stored = store.getValue('bugs');
    return stored.kind === 'Some' ? stored.value : '';
  };
  return [
    {
      name: graphName('conversations'),
      predicates: LINK_KINDS.map(linkPredicate),
      index: computedIndex(
        () => position(directory),
        () =>
          linkFacts(
            directory,
            store.readEvents(directory, 0, WHOLE_LOG).map((stored) => {
              const parsed = parseJson(wire.directoryEvent, wire.upgradedEventText(stored.body, stored.version));
              if (!parsed.ok) throw new Error(`log of ${directory}: event ${stored.seq} does not parse at ${parsed.error.path}`);
              return parsed.value;
            }),
          ),
      ),
    },
    {
      name: graphName('workflows'),
      predicates: [IN_WORKFLOW, FEEDS, NODE_ROLE, NODE_STATE],
      index: computedIndex(
        () =>
          store
            .listActors()
            .filter((actor) => actor.kind === 'Workflow')
            .map((actor) => `${actor.id}:${position(actor.id)}`)
            .join(' '),
        () => workflowRecords({ store, workflowDeadlines }).flatMap(workflowFacts),
      ),
    },
    {
      name: graphName('self'),
      predicates: [BUILD_COMMIT, BUILD_HOST, HAS_PACKAGE, HAS_EXECUTOR, HAS_TOOL, HAS_PYTHON_PACKAGE, HAS_DOCUMENT, HAS_SOURCE],
      // Built at the first query of this graph, not when the session opens: most sessions never ask (3.8).
      // The manifest does not change while the session is open, so the version never does.
      index: computedIndex(
        () => 'the running build',
        () => manifestFacts(outline, openedAt),
      ),
    },
    {
      name: graphName('bugs'),
      predicates: [BUG_SUMMARY, BUG_EXPECTED, BUG_ACTUAL, BUG_SEVERITY, BUG_COMPONENT, BUG_FOUND_IN],
      index: computedIndex(bugText, () =>
        bugFacts(
          bugText()
            .split('\n')
            .filter((line) => line !== '')
            .map((line, index) => {
              const parsed = parseJson(selfRecordCodec, line);
              if (!parsed.ok) throw new Error(`bug record ${index} does not parse at ${parsed.error.path}`);
              return parsed.value;
            }),
        ),
      ),
    },
  ];
}
