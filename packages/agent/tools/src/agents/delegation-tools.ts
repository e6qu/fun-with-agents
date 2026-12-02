// The agent tools (9.1): spawn, send, wait, cancel, list. The core interprets
// all of them. `spawn` takes a brief (MA11, 20.7): every part is required, so a
// brief missing one does not parse.

import { ActorId, Count, MicroUsd, NodeId, RoleName, TokenCount, ToolName, WorkspacePath, describeWorkflowError, err, isNonEmpty, ok, parseWorkflow, textPayload } from '@fwa/core';
import type { AcceptanceCheck, Boundaries, Brief, BriefContext, NonEmptyArray, Option, Result, SuppliedInput, TypeShape, WorkflowEdge, WorkflowNode } from '@fwa/core';
import { fields, integer, list, nonEmptyList, oneOf, optional, parseJsonSchema, string, tagged } from '@fwa/codec';
import type { FieldCodecs, FieldDocs } from '@fwa/codec';
import { coreTool, describe } from '../registry/definition.ts';
import type { CoreTool, ParseContext } from '../registry/definition.ts';
import { runCode, runPython } from '../workspace/exec-tools.ts';

type ContextInput = { readonly kind: 'Note'; readonly text: string } | { readonly kind: 'File'; readonly path: string } | { readonly kind: 'PriorResult'; readonly text: string };
type BoundariesInput = { readonly kind: 'ReadOnly' } | { readonly kind: 'WriteScope'; readonly paths: NonEmptyArray<string> };
type OutputInput = { readonly kind: 'Text' } | { readonly kind: 'Json'; readonly schema: string };
export type CheckInput =
  | { readonly kind: 'Executable'; readonly name: string; readonly language: 'JavaScript' | 'Python'; readonly code: string }
  | { readonly kind: 'ModelJudged'; readonly name: string; readonly criterion: string };

/** Acceptance checks as they are written: by a model in a brief, or by a person in a goal file (30.4). */
export const acceptanceInput = nonEmptyList(
  tagged<CheckInput, 'kind'>('kind', {
    Executable: { name: string, language: oneOf(['JavaScript', 'Python']), code: string },
    ModelJudged: { name: string, criterion: string },
  }),
);

/** The checks as the core takes them: an executable check names the tool its program runs with. */
export function acceptanceChecks(input: NonEmptyArray<CheckInput>): NonEmptyArray<AcceptanceCheck> {
  const [first, ...rest] = input;
  return [acceptanceCheck(first), ...rest.map(acceptanceCheck)];
}

function acceptanceCheck(check: CheckInput): AcceptanceCheck {
  if (check.kind === 'ModelJudged') return { kind: 'ModelJudged', name: check.name, criterion: check.criterion };
  return check.language === 'Python'
    ? { kind: 'Executable', name: check.name, tool: runPython.descriptor.name, program: { kind: 'Python', code: check.code } }
    : { kind: 'Executable', name: check.name, tool: runCode.descriptor.name, program: { kind: 'JavaScript', code: check.code } };
}

interface SpawnInput {
  readonly role: string;
  readonly objective: string;
  readonly context: NonEmptyArray<ContextInput>;
  readonly boundaries: BoundariesInput;
  readonly output: OutputInput;
  readonly acceptance: NonEmptyArray<CheckInput>;
  readonly step_cap: number;
  readonly budget: { readonly tokens: number; readonly spend_micro_usd: number; readonly wall_ms: number };
  readonly without_tools: Option<readonly string[]>;
  readonly extra_instructions: Option<string>;
}

const briefCodecs: FieldCodecs<SpawnInput> = {
    role: string,
    objective: string,
    context: nonEmptyList(tagged<ContextInput, 'kind'>('kind', { Note: { text: string }, File: { path: string }, PriorResult: { text: string } })),
    boundaries: tagged<BoundariesInput, 'kind'>('kind', { ReadOnly: {}, WriteScope: { paths: nonEmptyList(string) } }),
    output: tagged<OutputInput, 'kind'>('kind', { Text: {}, Json: { schema: string } }),
    acceptance: acceptanceInput,
    step_cap: integer,
    budget: fields({ tokens: integer, spend_micro_usd: integer, wall_ms: integer }),
    without_tools: optional(list(string)),
    extra_instructions: optional(string),
};

const briefDocs: FieldDocs<SpawnInput> = {
    role: 'A role from the role catalogue.',
    objective: 'What the task is, completely: the agent that receives it knows nothing else.',
    context: 'The specific facts, files and prior results the task needs. Not your whole conversation, and not nothing.',
    boundaries: 'ReadOnly, or the paths the task may change. Two tasks that run at the same time must not share a write scope.',
    output: 'The shape of the result: Text, or Json with a JSON Schema.',
    acceptance: 'How the result is checked. Executable checks run in the sandbox against the task\'s files and must exit with 0; a result with no passing executable check comes back unverified.',
    step_cap: 'The most model turns the task may take.',
    budget: 'The share of your own budget given to the task.',
    without_tools: 'Tools of the role to withhold from this task.',
    extra_instructions: 'Instructions added to the role\'s own for this task.',
};

const spawnInput = fields<SpawnInput>(briefCodecs, briefDocs);

function path(context: ParseContext, input: string): Result<WorkspacePath, string> {
  const resolved = WorkspacePath.resolve(context.workingDirectory, input);
  return resolved.ok ? ok(resolved.value) : err(`path "${input}": expected ${resolved.error.expected}`);
}

function toBrief(input: SpawnInput, context: ParseContext): Result<Brief, string> {
  const role = RoleName.parse(input.role);
  if (!role.ok) return err(`role: expected ${role.error.expected}`);

  const briefContext: BriefContext[] = [];
  for (const entry of input.context) {
    if (entry.kind === 'File') {
      const resolved = path(context, entry.path);
      if (!resolved.ok) return resolved;
      briefContext.push({ kind: 'File', path: resolved.value });
    } else {
      briefContext.push(entry);
    }
  }
  if (!isNonEmpty(briefContext)) return err('context: expected at least one entry');

  let boundaries: Boundaries = { kind: 'ReadOnly' };
  if (input.boundaries.kind === 'WriteScope') {
    const paths: WorkspacePath[] = [];
    for (const entry of input.boundaries.paths) {
      const resolved = path(context, entry);
      if (!resolved.ok) return resolved;
      paths.push(resolved.value);
    }
    if (!isNonEmpty(paths)) return err('boundaries: a write scope names at least one path');
    boundaries = { kind: 'WriteScope', paths };
  }

  let output: TypeShape = { kind: 'String' };
  if (input.output.kind === 'Json') {
    // A schema written by a model is third-party schema text: parsed into TypeShape like any other (19.3).
    const shape = parseJsonSchema(input.output.schema);
    if (!shape.ok) return err(`output.schema: ${shape.error.path}: expected ${shape.error.expected}`);
    output = shape.value;
  }

  const acceptance = acceptanceChecks(input.acceptance);

  const stepCap = Count.parse(input.step_cap);
  const tokens = TokenCount.parse(input.budget.tokens);
  const spend = MicroUsd.parse(input.budget.spend_micro_usd);
  const wallMs = Count.parse(input.budget.wall_ms);
  if (!stepCap.ok || stepCap.value < 1) return err('step_cap: expected an integer of at least 1');
  if (!tokens.ok || !spend.ok || !wallMs.ok) return err('budget: expected non-negative integers');

  const withoutTools: ToolName[] = [];
  for (const name of input.without_tools.kind === 'Some' ? input.without_tools.value : []) {
    const tool = ToolName.parse(name);
    if (!tool.ok) return err(`without_tools: "${name}" is not a tool name`);
    withoutTools.push(tool.value);
  }

  return ok({
    role: { role: role.value, withoutTools, extraInstructions: input.extra_instructions.kind === 'Some' ? input.extra_instructions.value : '' },
    objective: input.objective,
    context: briefContext,
    boundaries,
    output,
    acceptance,
    stepCap: stepCap.value,
    budget: { tokens: tokens.value, spend: spend.value, wallMs: wallMs.value },
  });
}

const spawn = coreTool<SpawnInput>(
  describe(
    'spawn',
    'Mutating',
    'Hand a task to another agent, which runs in the background in its own copy of the workspace. The brief is everything it will know. Its result arrives as mail; its file changes stay in its own layer until you merge them with merge_child.',
  ),
  spawnInput,
  (input, context, tool) => {
    const brief = toBrief(input, context);
    return brief.ok ? ok({ kind: 'Spawn', tool, brief: brief.value }) : brief;
  },
);

function actor(text: string, what: string): Result<ActorId, string> {
  const parsed = ActorId.parse(text);
  return parsed.ok ? ok(parsed.value) : err(`${what}: expected an agent id such as "main.1"`);
}

interface SendInput {
  readonly to: string;
  readonly text: string;
}

const send = coreTool<SendInput>(
  describe('send', 'Mutating', 'Send a message to an agent you spawned, or to the agent that spawned you. It reads it at its next step.'),
  fields<SendInput>({ to: string, text: string }),
  (input, _context, tool) => {
    const to = actor(input.to, 'to');
    return to.ok ? ok({ kind: 'Send', tool, to: to.value, text: input.text }) : to;
  },
);

interface WaitInput {
  readonly children: Option<readonly string[]>;
}

const wait = coreTool<WaitInput>(
  describe('wait', 'ReadOnly', 'Block until agents you spawned have reported. Names the children to wait for, or waits for any one when none are named.'),
  fields<WaitInput>({ children: optional(list(string)) }),
  (input, _context, tool) => {
    if (input.children.kind === 'None' || input.children.value.length === 0) return ok({ kind: 'Wait', tool, target: { kind: 'AnyChild' } });
    const ids: ActorId[] = [];
    for (const name of input.children.value) {
      const id = actor(name, 'children');
      if (!id.ok) return id;
      ids.push(id.value);
    }
    return isNonEmpty(ids) ? ok({ kind: 'Wait', tool, target: { kind: 'Children', children: ids } }) : err('children: expected at least one id');
  },
);

interface ChildInput {
  readonly child: string;
}

const childInput = fields<ChildInput>({ child: string }, { child: 'The id of an agent you spawned, such as "main.1".' });

const cancel = coreTool<ChildInput>(describe('cancel', 'Mutating', 'Stop an agent you spawned. Its own children stop with it.'), childInput, (input, _context, tool) => {
  const child = actor(input.child, 'child');
  return child.ok ? ok({ kind: 'Cancel', tool, child: child.value }) : child;
});

type NoInput = { readonly [key in never]: never };

const listAgents = coreTool<NoInput>(describe('list_agents', 'ReadOnly', 'List the agents you spawned, with their state and the layer holding their changes.'), fields<NoInput>({}), (_input, _context, tool) =>
  ok({ kind: 'ListAgents', tool }),
);

const diffChild = coreTool<ChildInput>(describe('diff_child', 'ReadOnly', 'Show what a finished child changed in its layer.'), childInput, (input, _context, tool) => {
  const child = actor(input.child, 'child');
  return child.ok ? ok({ kind: 'File', tool, op: { kind: 'DiffChild', child: child.value } }) : child;
});

const mergeChild = coreTool<ChildInput>(
  describe('merge_child', 'Mutating', 'Apply a finished child\'s changes to your workspace. Fails, changing nothing, if you changed the same files differently.'),
  childInput,
  (input, _context, tool) => {
    const child = actor(input.child, 'child');
    return child.ok ? ok({ kind: 'File', tool, op: { kind: 'MergeChild', child: child.value } }) : child;
  },
);

interface NodeInput extends SpawnInput {
  readonly id: string;
  readonly inputs: Option<readonly string[]>;
  readonly base: Option<string>;
  readonly retries: Option<number>;
}

interface WorkflowInput {
  readonly nodes: NonEmptyArray<NodeInput>;
  readonly edges: readonly { readonly from: string; readonly to: string; readonly input: string }[];
  readonly inputs: readonly { readonly node: string; readonly input: string; readonly text: string }[];
  readonly results: NonEmptyArray<string>;
  readonly on_failure: 'cancel_running' | 'finish_running';
  readonly concurrency: number;
  readonly budget: { readonly tokens: number; readonly spend_micro_usd: number; readonly wall_ms: number };
}

const nodeInput = fields<NodeInput>(
  { ...briefCodecs, id: string, inputs: optional(list(string)), base: optional(string), retries: optional(integer) },
  {
    ...briefDocs,
    id: 'A name for the node, unique in the workflow.',
    inputs: 'The named inputs this node needs. Each must be fed by exactly one edge or one supplied input.',
    base: 'The node whose files this node starts from. Omit to start from the workspace as it is now.',
    retries: 'How many times the identical node may be run again if it fails. 0 when omitted.',
  },
);

const workflowInput = fields<WorkflowInput>(
  {
    nodes: nonEmptyList(nodeInput),
    edges: list(fields({ from: string, to: string, input: string })),
    inputs: list(fields({ node: string, input: string, text: string })),
    results: nonEmptyList(string),
    on_failure: oneOf(['cancel_running', 'finish_running']),
    concurrency: integer,
    budget: fields({ tokens: integer, spend_micro_usd: integer, wall_ms: integer }),
  },
  {
    nodes: 'The steps. Each is a task for one agent, given by a brief.',
    edges: 'Data flow: the output of `from` becomes the named input of `to`. The graph must have no cycles.',
    inputs: 'Text you supply to named inputs of nodes.',
    results: 'The nodes whose outputs you want back.',
    on_failure: 'What happens to nodes still running when one fails.',
    concurrency: 'How many nodes may run at once.',
    budget: 'The workflow\'s share of your budget. The nodes\' shares together may not exceed it.',
  },
);

function nodeNamed(text: string, what: string): Result<NodeId, string> {
  const parsed = NodeId.parse(text);
  return parsed.ok ? ok(parsed.value) : err(`${what}: "${text}" is not a node id (${parsed.error.expected})`);
}

const spawnWorkflow = coreTool<WorkflowInput>(
  describe(
    'spawn_workflow',
    'Mutating',
    'Run a job as a workflow: several agents with roles, as a graph with no cycles, where each node\'s output flows to the nodes that declare it as an input. Nodes with no path between them run in parallel and must not share a write scope. The graph is fixed once spawned. You get one result back, as mail.',
  ),
  workflowInput,
  (input, context, tool) => {
    const nodes: WorkflowNode[] = [];
    for (const entry of input.nodes) {
      const id = nodeNamed(entry.id, 'nodes.id');
      if (!id.ok) return id;
      const brief = toBrief(entry, context);
      if (!brief.ok) return err(`node "${entry.id}": ${brief.error}`);
      let base: WorkflowNode['base'] = { kind: 'Start' };
      if (entry.base.kind === 'Some') {
        const from = nodeNamed(entry.base.value, 'nodes.base');
        if (!from.ok) return from;
        base = { kind: 'Node', node: from.value };
      }
      const retries = Count.parse(entry.retries.kind === 'Some' ? entry.retries.value : 0);
      if (!retries.ok) return err(`node "${entry.id}": retries must be a non-negative integer`);
      nodes.push({ id: id.value, brief: brief.value, inputs: entry.inputs.kind === 'Some' ? entry.inputs.value : [], base, retries: retries.value });
    }
    if (!isNonEmpty(nodes)) return err('nodes: expected at least one');
    const edges: WorkflowEdge[] = [];
    for (const edge of input.edges) {
      const from = nodeNamed(edge.from, 'edges.from');
      if (!from.ok) return from;
      const to = nodeNamed(edge.to, 'edges.to');
      if (!to.ok) return to;
      edges.push({ from: from.value, to: to.value, input: edge.input });
    }
    const inputs: SuppliedInput[] = [];
    for (const supplied of input.inputs) {
      const node = nodeNamed(supplied.node, 'inputs.node');
      if (!node.ok) return node;
      inputs.push({ node: node.value, input: supplied.input, content: textPayload(supplied.text) });
    }
    const results: NodeId[] = [];
    for (const name of input.results) {
      const node = nodeNamed(name, 'results');
      if (!node.ok) return node;
      results.push(node.value);
    }
    if (!isNonEmpty(results)) return err('results: expected at least one');
    const concurrency = Count.parse(input.concurrency);
    const tokens = TokenCount.parse(input.budget.tokens);
    const spend = MicroUsd.parse(input.budget.spend_micro_usd);
    const wallMs = Count.parse(input.budget.wall_ms);
    if (!concurrency.ok || !tokens.ok || !spend.ok || !wallMs.ok) return err('concurrency and budget: expected non-negative integers');
    // MA7: a specification that is not a valid graph is a parse error, returned to the agent that wrote it.
    const workflow = parseWorkflow({ nodes, edges, inputs, results, onFailure: input.on_failure, concurrency: concurrency.value, budget: { tokens: tokens.value, spend: spend.value, wallMs: wallMs.value } });
    return workflow.ok ? ok({ kind: 'SpawnWorkflow', tool, workflow: workflow.value }) : err(`not a valid workflow: ${describeWorkflowError(workflow.error)}`);
  },
);

export const delegationTools: readonly CoreTool[] = [spawn, spawnWorkflow, send, wait, cancel, listAgents, diffChild, mergeChild];
