// The agent tools (9.1): spawn, send, wait, cancel, list. The core interprets
// all of them. `spawn` takes a brief (MA11, 20.7): every part is required, so a
// brief missing one does not parse.

import { ActorId, Count, MicroUsd, NodeId, RoleName, TokenCount, ToolName, WorkspacePath, describeWorkflowError, err, isNonEmpty, ok, parseWorkflow, textPayload } from '@fwa/core';
import type { AcceptanceCheck, Boundaries, Brief, BriefContext, NonEmptyArray, Option, PlanBase, PlanTask, Result, SuppliedInput, TypeShape, WorkflowEdge, WorkflowNode } from '@fwa/core';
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
    const workflow = parseWorkflow({ nodes, edges, inputs, results, onFailure: input.on_failure, concurrency: concurrency.value, budget: { tokens: tokens.value, spend: spend.value, wallMs: wallMs.value }, plan: false });
    return workflow.ok ? ok({ kind: 'SpawnWorkflow', tool, workflow: workflow.value }) : err(`not a valid workflow: ${describeWorkflowError(workflow.error)}`);
  },
);

// --- plan (20.8, D61) -------------------------------------------------------------------------------

interface DelegateInput extends SpawnInput {
  readonly base: Option<string>;
  readonly retries: Option<number>;
}

interface PlanTaskInput {
  readonly id: string;
  readonly text: string;
  readonly after: Option<readonly string[]>;
  readonly status: Option<'Pending' | 'InProgress' | 'Done' | 'Cancelled'>;
  readonly delegate: Option<DelegateInput>;
}

interface PlanInput {
  readonly tasks: NonEmptyArray<PlanTaskInput>;
  readonly concurrency: Option<number>;
  readonly budget: Option<{ readonly tokens: number; readonly spend_micro_usd: number; readonly wall_ms: number }>;
}

const delegateInput = fields<DelegateInput>(
  { ...briefCodecs, base: optional(string), retries: optional(integer) },
  {
    ...briefDocs,
    base: 'A delegated task this one waits for, whose files it starts from. Omit to start from your files as they are when it is handed on.',
    retries: 'How many times the identical task may be run again if it fails. 0 when omitted.',
  },
);

const planInput = fields<PlanInput>(
  {
    tasks: nonEmptyList(
      fields<PlanTaskInput>(
        { id: string, text: string, after: optional(list(string)), status: optional(oneOf(['Pending', 'InProgress', 'Done', 'Cancelled'])), delegate: optional(delegateInput) },
        {
          id: 'A name for the task, unique in the plan: lower-case letters, digits and hyphens.',
          text: 'One line saying what the task is.',
          after: 'The tasks this one waits for. A delegated task gets the output of each delegated task it waits for as an input named after it.',
          status: 'For a task of your own: Pending, InProgress or Done; Pending when omitted. For a delegated task: omit it, or Cancelled to stop it once it has been handed on.',
          delegate: 'Give the task to a subagent with this brief, instead of doing it yourself.',
        },
      ),
    ),
    concurrency: optional(integer),
    budget: optional(fields({ tokens: integer, spend_micro_usd: integer, wall_ms: integer })),
  },
  {
    tasks: 'Every task of the plan, each time: yours and delegated ones.',
    concurrency: 'How many delegated tasks may run at once. 2 when omitted. It cannot change once a task has been handed on.',
    budget: 'The share of your budget all delegated tasks may use. Required when a task is delegated; it can grow later, not shrink.',
  },
);

const plan = coreTool<PlanInput>(
  describe(
    'plan',
    'Mutating',
    'Write your plan as a graph of tasks, the whole plan each time. A task is yours, with a status you keep, or delegated to a subagent with a brief, for work that fits a role and a smaller context. A delegated task is handed on as soon as every task of yours it waits for is done, and runs beside others that do not wait for each other; its end arrives as mail. Grow and change the plan as you learn, but a task handed on or done stays as it is: add a new one instead. To stop a delegated task that is running, keep it in the plan with the status Cancelled, and add a task that replaces it if one is needed. For a short list of your own steps, use todo.',
  ),
  planInput,
  (input, context, tool) => {
    const tasks: PlanTask[] = [];
    for (const entry of input.tasks) {
      const id = nodeNamed(entry.id, 'tasks.id');
      if (!id.ok) return id;
      const after: NodeId[] = [];
      for (const text of entry.after.kind === 'Some' ? entry.after.value : []) {
        const named = nodeNamed(text, `task "${entry.id}" after`);
        if (!named.ok) return named;
        after.push(named.value);
      }
      if (entry.delegate.kind === 'None') {
        const status = entry.status.kind === 'Some' ? entry.status.value : 'Pending';
        if (status === 'Cancelled') return err(`task "${entry.id}": a task of yours is not cancelled; take it out of the plan`);
        tasks.push({ id: id.value, text: entry.text, after, work: { kind: 'Own', status } });
        continue;
      }
      const cancelled = entry.status.kind === 'Some' && entry.status.value === 'Cancelled';
      if (entry.status.kind === 'Some' && !cancelled) return err(`task "${entry.id}": a delegated task has no status of yours; its end is reported (it can only be Cancelled)`);
      const delegate = entry.delegate.value;
      const brief = toBrief(delegate, context);
      if (!brief.ok) return err(`task "${entry.id}": ${brief.error}`);
      let base: PlanBase = { kind: 'Planner' };
      if (delegate.base.kind === 'Some') {
        const named = nodeNamed(delegate.base.value, `task "${entry.id}" base`);
        if (!named.ok) return named;
        base = { kind: 'Task', task: named.value };
      }
      const retries = Count.parse(delegate.retries.kind === 'Some' ? delegate.retries.value : 0);
      if (!retries.ok) return err(`task "${entry.id}" retries: expected a non-negative integer`);
      tasks.push({ id: id.value, text: entry.text, after, work: { kind: 'Delegated', brief: brief.value, base, retries: retries.value, cancelled } });
    }
    if (!isNonEmpty(tasks)) return err('tasks: expected at least one');
    const delegated = tasks.some((task) => task.work.kind === 'Delegated');
    if (delegated && input.budget.kind === 'None') return err('budget: required when a task is delegated');
    const given = input.budget.kind === 'Some' ? input.budget.value : { tokens: 0, spend_micro_usd: 0, wall_ms: 0 };
    const concurrency = Count.parse(input.concurrency.kind === 'Some' ? input.concurrency.value : 2);
    const tokens = TokenCount.parse(given.tokens);
    const spend = MicroUsd.parse(given.spend_micro_usd);
    const wallMs = Count.parse(given.wall_ms);
    if (!concurrency.ok || !tokens.ok || !spend.ok || !wallMs.ok) return err('concurrency and budget: expected non-negative integers');
    return ok({ kind: 'Plan', tool, plan: { tasks, concurrency: concurrency.value, budget: { tokens: tokens.value, spend: spend.value, wallMs: wallMs.value } } });
  },
);

export const delegationTools: readonly CoreTool[] = [spawn, spawnWorkflow, plan, send, wait, cancel, listAgents, diffChild, mergeChild];
