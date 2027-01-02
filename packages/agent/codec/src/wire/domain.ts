// Codecs for the domain types (19.3). Each is written against the hand-written
// type in @fwa/core and checked by the compiler; no type is derived from one.
// These are the wire shapes of the event log, the durable mailbox and outbox,
// and the workspace channel.

import { addCallTools, addHookAsks, addImagesAndReads, addMessageImages, addModelCalls, addWriteGuards } from './upgrades.ts';
import {
  ActorId,
  IMAGE_MEDIA_TYPES,
  NodeId,
  describeWorkflowError,
  parseWorkflow,
  CallId,
  Count,
  EffectId,
  EventSeq,
  HOOK_POINTS,
  PROMPT_SCOPES,
  PROBE_RULES,
  HTTP_METHODS,
  DecisionServiceName,
  HookName,
  HostName,
  LayerId,
  MicroUsd,
  Millis,
  ModelName,
  MODEL_SOURCES,
  modelEndpoint,
  some,
  none,
  Probability,
  RoleName,
  SecretId,
  SessionId,
  Sha256,
  TokenCount,
  ToolName,
  ToolPattern,
  ToolSource,
  WorkspacePath,
  err,
  jsonPayload,
  ok,
  utf8Decode,
} from '@fwa/core';
import type {
  Option,
  ProtectedRule,
  ProtectedZone,
  NodeProgress,
  NodeState,
  SpawnSubject,
  SuppliedInput,
  TaskInput,
  Workflow,
  WorkflowEdge,
  WorkflowEvent,
  WorkflowHaltReason,
  WorkflowMessage,
  WorkflowNode,
  WorkflowResult,
  WorkflowResultNode,
  NodeBase,
  Plan,
  PlanBase,
  PlanRecord,
  PlanTask,
  PlanTaskReport,
  PlanWork,
  ReleasedTask,
  WorkflowSpec,
  WorkflowState,
  AcceptanceCheck,
  AgentError,
  AgentEvent,
  AgentMessage,
  AgentState,
  OpenModelCall,
  AsideThen,
  AssistantMessage,
  AssistantPart,
  Boundaries,
  Brief,
  BriefContext,
  BudgetShare,
  Goal,
  CallRef,
  ChildRecord,
  Continuation,
  Counters,
  HookActs,
  AheadDecision,
  DecisionFailure,
  DecideFirst,
  DecisionHookEffect,
  DecisionHookSpec,
  DecisionProbe,
  DecisionBudget,
  DecisionMode,
  DecisionSettings,
  HookFilter,
  Scope,
  DecisionOutcome,
  DecisionRecord,
  DecisionReport,
  DecisionUsage,
  DecisionUse,
  Denial,
  ExtensionNeed,
  DirectoryEvent,
  DirectoryState,
  DirectoryMessage,
  DirectoryRecord,
  ConversationEntry,
  LinkEntry,
  Effect,
  EffectBody,
  EffectFailure,
  EgressCaller,
  EgressDenial,
  EgressHookEvent,
  EgressDisposition,
  EgressOutcome,
  EgressRecord,
  EgressRequest,
  EgressResponse,
  EntryInfo,
  Epoch,
  ExecRequest,
  FieldShape,
  FileChange,
  WorkspaceFileVersion,
  WorkspaceFileDelta,
  FileOp,
  Fingerprint,
  FsError,
  FsReply,
  FsRequest,
  FilePatch,
  Hunk,
  HunkLine,
  PathGuard,
  WriteGuard,
  FileSeen,
  FileRecord,
  ImageRef,
  Gate,
  GateSite,
  HookAsked,
  GrepLimits,
  Hold,
  HookAnswer,
  HookEvent,
  HookRef,
  HookVerdict,
  HostCallResult,
  HookOutput,
  HttpHeader,
  Payload,
  HttpsUrl,
  LoopState,
  MailBody,
  ModelFailure,
  ModelPricing,
  ModelRef,
  ModelSwitch,
  ModelUsage,
  Phase,
  ProcessEnd,
  ProcessLimits,
  Program,
  Provenance,
  ReadRange,
  WorkspaceReadRange,
  RoleUse,
  Slot,
  SlotOutcome,
  SlotStage,
  StopCause,
  StopReason,
  TaskOutcome,
  TaskResult,
  TodoItem,
  ToolDescriptor,
  ToolInvocation,
  ToolOutcome,
  ToolPolling,
  ToolRunOutcome,
  SkillScope,
  SkillTools,
  TypeShape,
  TypecheckTarget,
  WaitTarget,
  Retention,
  SnapshotState,
  WorkspaceMove,
  WorkspaceOpBody,
  WorkspaceResultBody,
  YesNoThresholds,
} from '@fwa/core';
import {
  boolean,
  brandedInt,
  brandedText,
  fields,
  integer,
  lazy,
  list,
  nonEmptyList,
  number,
  oneOf,
  optional,
  payload,
  refine,
  string,
  tagged,
  withDefault,
} from '../combinators/codec.ts';
import type { Codec } from '../combinators/codec.ts';
import { parseError, readJson } from '../combinators/codec.ts';

export const actorId = brandedText(ActorId);
export const sessionId = brandedText(SessionId);
export const effectId = brandedText(EffectId);
export const callId = brandedText(CallId);
export const layerId = brandedText(LayerId);
export const toolName = brandedText(ToolName);
export const toolPattern = brandedText(ToolPattern);
export const toolSource = brandedText(ToolSource);
export const roleName = brandedText(RoleName);
export const hookName = brandedText(HookName);
export const decisionServiceName = brandedText(DecisionServiceName);
export const secretId = brandedText(SecretId);
export const modelName = brandedText(ModelName);
export const sha256 = brandedText(Sha256);
export const hostName = brandedText(HostName);
export const workspacePath = brandedText(WorkspacePath);
export const eventSeq = brandedInt(EventSeq);
export const millis = brandedInt(Millis);
export const tokenCount = brandedInt(TokenCount);

const NO_TOKENS: TokenCount = (() => {
  const zero = TokenCount.parse(0);
  if (!zero.ok) throw new Error('0 is not a token count');
  return zero.value;
})();
export const microUsd = brandedInt(MicroUsd);
export const count = brandedInt(Count);

const fieldShape: Codec<FieldShape> = fields<FieldShape>({
  name: string,
  shape: lazy(() => typeShape, { kind: 'Unknown' }),
  presence: oneOf(['Required', 'Optional']),
  description: string,
});

export const typeShape: Codec<TypeShape> = tagged<TypeShape, 'kind'>('kind', {
  String: {},
  Number: {},
  Integer: {},
  Boolean: {},
  Literal: { value: string },
  List: { item: lazy(() => typeShape, { kind: 'Unknown' }) },
  Fields: { fields: list(fieldShape) },
  Union: { options: nonEmptyList(lazy(() => typeShape, { kind: 'Unknown' })) },
  Unknown: {},
});

const ranges = {
  Whole: {},
  Lines: { from: integer, count: integer },
  Bytes: { offset: integer, length: integer },
};
const readRange = tagged<ReadRange, 'kind'>('kind', ranges);
const workspaceReadRange = tagged<WorkspaceReadRange, 'kind'>('kind', {
  ...ranges, Slice: { offset: integer, length: integer },
});

const writeMode = oneOf(['Create', 'Overwrite', 'CreateOrOverwrite']);
const editOccurrence = oneOf(['ExactlyOne', 'All']);
const grepLimits: Codec<GrepLimits> = fields<GrepLimits>({ maxMatches: count, maxLineLength: count });
const grepGlob = tagged<Extract<FsRequest, { kind: 'Grep' }>['glob'], 'kind'>('kind', {
  AllFiles: {},
  Matching: { pattern: string },
});

export const protectedZone: Codec<ProtectedZone> = tagged<ProtectedZone, 'kind'>('kind', {
  Project: { root: workspacePath, readOnly: list(string) },
  SelfCheckout: { root: workspacePath, writable: list(string), createOnly: list(string), denied: list(string) },
});

const protectedRule: Codec<ProtectedRule> = tagged<ProtectedRule, 'kind'>('kind', { Listed: { pattern: string }, Unlisted: {}, CreateOnly: { pattern: string } });

const writeGuard: Codec<WriteGuard> = tagged<WriteGuard, 'kind'>('kind', { Unguarded: {}, Unread: {}, ReadAs: { hash: sha256 } });
const pathGuard: Codec<PathGuard> = fields<PathGuard>({ path: workspacePath, guard: writeGuard });

const hunkLine: Codec<HunkLine> = fields<HunkLine>({ kind: oneOf(['Context', 'Remove', 'Add']), text: string, newline: boolean });
const hunk: Codec<Hunk> = fields<Hunk>({ oldStart: integer, oldCount: integer, newStart: integer, newCount: integer, lines: nonEmptyList(hunkLine) });
const filePatch: Codec<FilePatch> = tagged<FilePatch, 'kind'>('kind', {
  Create: { path: workspacePath, hunks: list(hunk) },
  Delete: { path: workspacePath, hunks: list(hunk) },
  Modify: { path: workspacePath, hunks: nonEmptyList(hunk) },
  Rename: { from: workspacePath, to: workspacePath, hunks: list(hunk) },
});

export const retention: Codec<Retention> = fields<Retention>({ keepRecent: integer, olderEveryMs: integer, maxBytes: integer });

const snapshotState: Codec<SnapshotState> = tagged<SnapshotState, 'kind'>('kind', {
  Held: { bytes: integer },
  Compacted: {},
  Merged: {},
  Gone: {},
});

export const fsRequest: Codec<FsRequest> = tagged<FsRequest, 'kind'>('kind', {
  Read: { layer: layerId, path: workspacePath, range: workspaceReadRange },
  ImportPiece: { key: string, layer: layerId, path: workspacePath, offset: integer, size: integer, hash: sha256, executable: boolean, content: payload },
  Write: { layer: layerId, path: workspacePath, content: payload, mode: oneOf(['Create', 'Overwrite', 'CreateOrOverwrite', 'ImportRegular', 'ImportExecutable']), protected: list(protectedZone), guard: writeGuard },
  Edit: { layer: layerId, path: workspacePath, find: string, replace: string, occurrence: editOccurrence, guard: writeGuard },
  Patch: { layer: layerId, files: nonEmptyList(filePatch), guards: list(pathGuard) },
  List: { layer: layerId, path: workspacePath, depth: count },
  Glob: { layer: layerId, base: workspacePath, pattern: string },
  Grep: { layer: layerId, base: workspacePath, pattern: string, caseSensitive: boolean, glob: grepGlob, limits: grepLimits },
  Stat: { layer: layerId, path: workspacePath },
  MakeDirectory: { layer: layerId, path: workspacePath },
  Remove: { layer: layerId, path: workspacePath, recursive: boolean, protected: list(protectedZone) },
  Move: { layer: layerId, from: workspacePath, to: workspacePath, protected: list(protectedZone) },
  Snapshot: { layer: layerId, label: string, key: string },
  SnapshotRetained: { layer: layerId, label: string, key: string, retention },
  DescribeSnapshots: { layers: list(layerId) },
  Rewind: { layer: layerId, to: layerId, key: string },
  RewindShared: { layer: layerId, to: layerId, key: string, before: layerId, mode: oneOf(['Apply', 'Recover']) },
  Fork: { base: layerId, label: string, key: string },
  Diff: { layer: layerId, against: layerId },
  DiffFiles: { layer: layerId, against: layerId },
  Merge: { child: layerId, into: layerId },
  Seal: { layer: layerId },
});

export const fileChange: Codec<FileChange> = tagged<FileChange, 'kind'>('kind', {
  Added: { path: workspacePath, hash: sha256 },
  Modified: { path: workspacePath, before: sha256, after: sha256 },
  Removed: { path: workspacePath, before: sha256 },
  DirectoryAdded: { path: workspacePath },
  DirectoryRemoved: { path: workspacePath },
});

const fileSeen: Codec<FileSeen> = fields<FileSeen>({ path: workspacePath, hash: sha256 });

export const imageRef: Codec<ImageRef> = fields<ImageRef>({
  mediaType: oneOf(IMAGE_MEDIA_TYPES),
  hash: sha256,
  size: integer,
});

export const fsError: Codec<FsError> = tagged<FsError, 'kind'>('kind', {
  NotFound: { path: workspacePath },
  NotAFile: { path: workspacePath },
  NotADirectory: { path: workspacePath },
  AlreadyExists: { path: workspacePath },
  DirectoryNotEmpty: { path: workspacePath },
  LayerNotFound: { layer: layerId },
  LayerSealed: { layer: layerId },
  LayerNotSealed: { layer: layerId },
  LayerHasChildren: { layer: layerId },
  NotAnAncestor: { layer: layerId, of: layerId },
  TooLarge: { path: workspacePath, size: integer, limit: integer },
  NotText: { path: workspacePath },
  EditNoMatch: { path: workspacePath },
  EditAmbiguous: { path: workspacePath, matches: integer },
  InvalidPattern: { pattern: string, detail: string },
  InvalidRange: { detail: string },
  RewindRefused: { detail: string },
  MergeConflict: { paths: nonEmptyList(workspacePath) },
  ReadOnlyMount: { path: workspacePath },
  ProtectedPath: { path: workspacePath, zone: oneOf(['Project', 'SelfCheckout']), rule: protectedRule },
  NotReadBeforeWrite: { path: workspacePath },
  ChangedSinceRead: { path: workspacePath, read: sha256, current: sha256 },
  PatchFailed: { path: workspacePath, hunk: integer, detail: string },
});

export const entryInfo: Codec<EntryInfo> = fields<EntryInfo>({
  path: workspacePath,
  kind: oneOf(['File', 'Directory']),
  size: integer,
  mode: integer,
  mtime: millis,
  content: tagged<EntryInfo['content'], 'kind'>('kind', { FileContent: { hash: sha256 }, NoContent: {} }),
});

const fileVersion = fields<WorkspaceFileVersion>({ hash: sha256, size: integer, mode: integer });
const fileDelta = fields<WorkspaceFileDelta>({ path: workspacePath, before: optional(fileVersion), after: optional(fileVersion) });

export const fsReply: Codec<FsReply> = tagged<FsReply, 'kind'>('kind', {
  ReadDone: {
    info: entryInfo,
    content: payload,
    coverage: tagged<Extract<FsReply, { kind: 'ReadDone' }>['coverage'], 'kind'>('kind', {
      Whole: {},
      Partial: { totalLines: integer },
      PartialBytes: {},
    }),
  },
  ImportProgress: { received: integer },
  Written: { change: fileChange },
  Edited: { change: fileChange, replacements: integer },
  Patched: { changes: list(fileChange) },
  Listed: { entries: list(entryInfo) },
  Globbed: { paths: list(workspacePath) },
  Grepped: {
    matches: list(fields({ path: workspacePath, line: integer, text: string })),
    completeness: oneOf(['Complete', 'Truncated']),
  },
  Statted: { info: entryInfo },
  DirectoryMade: { change: fileChange },
  Removed: { changes: list(fileChange) },
  Moved: { changes: list(fileChange) },
  Snapshotted: { sealed: layerId, opened: layerId },
  Rewound: { opened: layerId, dropped: list(layerId) },
  Forked: { opened: layerId },
  FileVersions: { files: list(fileDelta) },
  Diffed: { changes: list(fileChange) },
  Merged: { changes: list(fileChange) },
  Sealed: { layer: layerId },
  SnapshotsDescribed: { snapshots: list(fields({ layer: layerId, state: snapshotState })) },
  FsFailed: { error: fsError },
});

export const program: Codec<Program> = tagged<Program, 'kind'>('kind', {
  JavaScript: { code: string },
  Python: { code: string },
  Shell: { command: string },
  Index: { language: oneOf(['TypeScript', 'Python']), files: list(workspacePath), within: optional(effectId) },
  Plugin: { module: workspacePath, tool: string, input: string },
  Tests: { root: workspacePath, files: list(workspacePath) },
  Typecheck: {
    target: tagged<TypecheckTarget, 'kind'>('kind', { Files: { files: nonEmptyList(workspacePath) }, Project: { tsconfig: workspacePath } }),
    maxFiles: count,
    maxDiagnostics: count,
  },
  Wasi: { tool: string, args: list(string), stdin: string },
});

export const processLimits: Codec<ProcessLimits> = fields<ProcessLimits>({
  wallMs: count,
  memoryBytes: count,
  outputBytes: count,
  hostCalls: count,
});

export const processEnd: Codec<ProcessEnd> = tagged<ProcessEnd, 'kind'>('kind', {
  Exited: { code: integer },
  LimitExceeded: { limit: oneOf(['Time', 'Memory', 'Output', 'HostCalls']) },
  Killed: { detail: string },
});

const programAccess = fields({ readable: list(workspacePath), writable: list(workspacePath), protected: list(protectedZone) });

export const execRequest: Codec<ExecRequest> = fields<ExecRequest>({
  execution: effectId,
  layer: layerId,
  cwd: workspacePath,
  program,
  limits: processLimits,
  seed: fields({ time: millis, random: number }),
  access: programAccess,
});

/** A program run whose program the shell supplies: a command hook's (D52). */
const execSetting: Codec<Omit<ExecRequest, 'program'>> = fields<Omit<ExecRequest, 'program'>>({
  execution: effectId,
  layer: layerId,
  cwd: workspacePath,
  limits: processLimits,
  seed: fields({ time: millis, random: number }),
  access: programAccess,
});

export const httpMethod = oneOf(HTTP_METHODS);
export const httpsUrl: Codec<HttpsUrl> = fields<HttpsUrl>({ host: hostName, path: string, query: string });
export const httpHeader: Codec<HttpHeader> = fields<HttpHeader>({ name: string, value: string });

export const egressCaller: Codec<EgressCaller> = tagged<EgressCaller, 'kind'>('kind', {
  Tool: { effect: effectId },
  Model: { effect: effectId },
  Sandbox: { execution: effectId },
  Decision: { effect: effectId },
});

const requestBody = tagged<EgressRequest['body'], 'kind'>('kind', { NoBody: {}, Body: { payload } });

export const egressRequest: Codec<EgressRequest> = fields<EgressRequest>({
  caller: egressCaller,
  role: roleName,
  method: httpMethod,
  url: httpsUrl,
  headers: list(httpHeader),
  body: requestBody,
});

export const egressDenial: Codec<EgressDenial> = tagged<EgressDenial, 'kind'>('kind', {
  NoRule: { role: roleName, method: httpMethod, host: string, path: string },
  NotHttps: { url: string },
  MalformedUrl: { url: string, detail: string },
  SecretInRequest: { secret: secretId, host: string },
  SecretUnavailable: { secret: secretId },
  CredentialUnavailable: { secret: secretId, detail: string },
  PartialResponse: {},
  BudgetExceeded: { scope: oneOf(['Session', 'Role']), budget: oneOf(['Requests', 'Bytes', 'Spend']) },
  TooManyRedirects: { limit: integer },
  ResponseTooLarge: { limit: integer },
  HookDenied: { hook: hookName, reason: string, method: httpMethod, host: string, path: string },
});

const egressDisposition: Codec<EgressDisposition> = tagged<EgressDisposition, 'kind'>('kind', {
  Sent: { status: integer },
  Denied: { denial: egressDenial },
  TransportFailed: { detail: string },
});

export const egressRecord: Codec<EgressRecord> = fields<EgressRecord>({
  caller: egressCaller,
  role: roleName,
  rule: tagged<EgressRecord['rule'], 'kind'>('kind', { Matched: { id: string }, NoRule: {}, Exchange: { credential: secretId } }),
  method: httpMethod,
  host: string,
  path: string,
  disposition: egressDisposition,
  requestBytes: integer,
  responseBytes: integer,
  secret: tagged<EgressRecord['secret'], 'kind'>('kind', { Attached: { id: secretId }, NoSecret: {} }),
  redactions: integer,
});

const egressResponse: Codec<EgressResponse> = fields<EgressResponse>({ status: integer, headers: list(httpHeader), body: payload });

export const egressOutcome: Codec<EgressOutcome> = tagged<EgressOutcome, 'kind'>('kind', {
  Responded: { response: egressResponse, records: nonEmptyList(egressRecord) },
  Denied: { denial: egressDenial, records: nonEmptyList(egressRecord) },
  TransportFailed: { detail: string, records: nonEmptyList(egressRecord) },
});

const briefContext: Codec<BriefContext> = tagged<BriefContext, 'kind'>('kind', {
  Note: { text: string },
  File: { path: workspacePath },
  PriorResult: { text: string },
});

const boundaries: Codec<Boundaries> = tagged<Boundaries, 'kind'>('kind', {
  ReadOnly: {},
  WriteScope: { paths: nonEmptyList(workspacePath) },
});

const acceptanceCheck: Codec<AcceptanceCheck> = tagged<AcceptanceCheck, 'kind'>('kind', {
  Executable: { name: string, tool: toolName, program },
  ModelJudged: { name: string, criterion: string },
});

/** 30.4: a goal with no check does not parse. */
export const goal: Codec<Goal> = fields<Goal>({ objective: string, acceptance: nonEmptyList(acceptanceCheck) });

const budgetShare: Codec<BudgetShare> = fields<BudgetShare>({ tokens: tokenCount, spend: microUsd, wallMs: count });
const roleUse: Codec<RoleUse> = fields<RoleUse>({ role: roleName, withoutTools: list(toolName), extraInstructions: string });

/** MA11: a brief missing any part does not parse. */
export const brief: Codec<Brief> = fields<Brief>({
  role: roleUse,
  objective: string,
  context: nonEmptyList(briefContext),
  boundaries,
  output: typeShape,
  acceptance: nonEmptyList(acceptanceCheck),
  stepCap: count,
  budget: budgetShare,
});

export const nodeId = brandedText(NodeId);

const nodeBase: Codec<NodeBase> = tagged<NodeBase, 'kind'>('kind', { Start: {}, Node: { node: nodeId }, Layer: { layer: layerId } });

const workflowNode: Codec<WorkflowNode> = fields<WorkflowNode>({
  id: nodeId,
  brief,
  inputs: list(string),
  base: nodeBase,
  retries: count,
});

const workflowEdge: Codec<WorkflowEdge> = fields<WorkflowEdge>({ from: nodeId, to: nodeId, input: string });
const suppliedInput: Codec<SuppliedInput> = fields<SuppliedInput>({ node: nodeId, input: string, content: payload });

const workflowSpec: Codec<WorkflowSpec> = fields<WorkflowSpec>({
  nodes: nonEmptyList(workflowNode),
  edges: list(workflowEdge),
  inputs: list(suppliedInput),
  results: nonEmptyList(nodeId),
  onFailure: oneOf(['cancel_running', 'finish_running']),
  concurrency: count,
  budget: budgetShare,
  // A workflow stored before plans (20.8) is not a plan's.
  plan: withDefault(boolean, false),
});

/** MA7: a workflow that is not a valid graph does not parse. */
export const workflow: Codec<Workflow> = {
  get shape(): TypeShape {
    return workflowSpec.shape;
  },
  read: (input, path) => {
    const spec = workflowSpec.read(input, path);
    if (!spec.ok) return spec;
    const checked = parseWorkflow(spec.value);
    // `found` is the harness's own sentence, not input to quote, so it is given whole.
    return checked.ok ? checked : { ok: false, error: { path, expected: 'a valid workflow graph', found: describeWorkflowError(checked.error) } };
  },
  encode: (value) => workflowSpec.encode(value),
};

const taskInput: Codec<TaskInput> = fields<TaskInput>({ name: string, from: string, content: payload });

const planTask: Codec<PlanTask> = fields<PlanTask>({
  id: nodeId,
  text: string,
  after: list(nodeId),
  work: tagged<PlanWork, 'kind'>('kind', {
    Own: { status: oneOf(['Pending', 'InProgress', 'Done']) },
    Delegated: { brief, base: tagged<PlanBase, 'kind'>('kind', { Planner: {}, Task: { task: nodeId } }), retries: count, cancelled: withDefault(boolean, false) },
  }),
});

export const plan: Codec<Plan> = fields<Plan>({ tasks: nonEmptyList(planTask), concurrency: count, budget: budgetShare });

const releasedTask: Codec<ReleasedTask> = fields<ReleasedTask>({ task: nodeId, base: nodeBase });

const fileOp: Codec<FileOp> = tagged<FileOp, 'kind'>('kind', {
  Read: { path: workspacePath, range: readRange },
  Write: { path: workspacePath, content: payload, mode: writeMode },
  Edit: { path: workspacePath, find: string, replace: string, occurrence: editOccurrence },
  Patch: { files: nonEmptyList(filePatch) },
  List: { path: workspacePath, depth: count },
  Glob: { base: workspacePath, pattern: string },
  Grep: { base: workspacePath, pattern: string, caseSensitive: boolean, glob: grepGlob, limits: grepLimits },
  Stat: { path: workspacePath },
  MakeDirectory: { path: workspacePath },
  Remove: { path: workspacePath, recursive: boolean },
  Move: { from: workspacePath, to: workspacePath },
  Snapshot: { label: string },
  Rewind: { to: layerId },
  DiffChild: { child: actorId },
  MergeChild: { child: actorId },
});

export const todoItem: Codec<TodoItem> = fields<TodoItem>({ text: string, status: oneOf(['Pending', 'InProgress', 'Done']) });

const waitTarget: Codec<WaitTarget> = tagged<WaitTarget, 'kind'>('kind', {
  AnyChild: {},
  Children: { children: nonEmptyList(actorId) },
});

export const toolInvocation: Codec<ToolInvocation> = tagged<ToolInvocation, 'kind'>('kind', {
  File: { tool: toolName, op: fileOp },
  Exec: { tool: toolName, program },
  Fetch: { tool: toolName, method: httpMethod, url: httpsUrl, headers: list(httpHeader), body: requestBody },
  Todo: { tool: toolName, items: list(todoItem) },
  Blocked: { tool: toolName, reason: string },
  Spawn: { tool: toolName, brief },
  SpawnWorkflow: { tool: toolName, workflow },
  Plan: { tool: toolName, plan },
  Send: { tool: toolName, to: actorId, text: string },
  Wait: { tool: toolName, target: waitTarget },
  Cancel: { tool: toolName, child: actorId },
  ListAgents: { tool: toolName },
  Judge: { tool: toolName, name: string, criterion: string },
  LoadTools: { tool: toolName, query: string, tools: list(toolName) },
  Opaque: { tool: toolName, args: payload },
  Invalid: { tool: string, args: payload, problem: string },
});

const toolPolling: Codec<ToolPolling> = tagged<ToolPolling, 'kind'>('kind', { NotPolling: {}, Polling: { maxPolls: count } });

export const toolDescriptor: Codec<ToolDescriptor> = fields<ToolDescriptor>({
  name: toolName,
  source: toolSource,
  description: string,
  input: typeShape,
  output: typeShape,
  access: oneOf(['ReadOnly', 'Mutating']),
  polling: toolPolling,
  loading: oneOf(['Upfront', 'Deferred']),
});

export const providerName = oneOf(MODEL_SOURCES);

const modelPricing: Codec<ModelPricing> = fields<ModelPricing>({
  inputPerMillion: microUsd,
  outputPerMillion: microUsd,
  cacheReadPerMillion: microUsd,
  cacheWritePerMillion: microUsd,
});

const modelFields = fields<Omit<ModelRef, 'baseUrl'> & { readonly baseUrl: Option<string> }>({
  baseUrl: optional(string),
  provider: providerName,
  model: modelName,
  maxOutputTokens: count,
  effort: oneOf(['low', 'medium', 'high', 'xhigh', 'max']),
  pricing: modelPricing,
});

// Keep the original wire representation of direct models and old sessions.
export const modelRef: Codec<ModelRef> = refine(
  modelFields,
  ({ baseUrl, ...model }) => {
    const endpoint = modelEndpoint(model.provider, baseUrl.kind === 'Some' ? baseUrl.value : undefined);
    if (!endpoint.ok) return endpoint;
    if ((model.provider === 'mlx' || model.provider === 'puny') && model.model !== 'default_model') {
      return err({ brand: 'ModelName', expected: 'default_model for an active MLX server', found: model.model });
    }
    if (model.provider === 'ollama' && /[:-]cloud$/i.test(model.model)) {
      return err({ brand: 'ModelName', expected: 'a local Ollama model', found: model.model });
    }
    return ok(baseUrl.kind === 'None' ? model : { ...model, baseUrl: endpoint.value.baseUrl });
  },
  (model: ModelRef) => ({ ...model, baseUrl: model.baseUrl === undefined ? none : some(model.baseUrl) }),
);

const modelUsage: Codec<ModelUsage> = fields<ModelUsage>({
  input: tokenCount,
  output: tokenCount,
  cacheRead: tokenCount,
  cacheWrite: tokenCount,
});

const assistantPart: Codec<AssistantPart> = tagged<AssistantPart, 'kind'>('kind', {
  Text: { text: string },
  ToolUse: { call: callId, name: string, args: payload, invocation: toolInvocation },
  Reasoning: { provider: providerName, content: payload },
});

const stopCause: Codec<StopCause> = tagged<StopCause, 'kind'>('kind', {
  EndTurn: {},
  ToolUse: {},
  MaxOutputTokens: {},
  Refusal: { detail: string },
});

export const assistantMessage: Codec<AssistantMessage> = fields<AssistantMessage>({
  parts: list(assistantPart),
  stop: stopCause,
  usage: modelUsage,
});

const modelFailure: Codec<ModelFailure> = tagged<ModelFailure, 'kind'>('kind', {
  ProviderError: { status: integer, detail: string, retried: integer },
  ResponseUnparseable: { path: string, expected: string, found: string },
  UnsupportedCapability: { capability: string },
});

export const hookPoint = oneOf(HOOK_POINTS);
const hookRef: Codec<HookRef> = fields<HookRef>({ point: hookPoint, hook: hookName });
const stopKind = oneOf([
  'Completed',
  'Blocked',
  'UserStopped',
  'Cancelled',
  'LimitReached',
  'LoopDetected',
  'HookFailed',
  'Failed',
  'CoreFault',
  'RecoveryFailed',
]);

/** What a hook function receives. */
export const hookEvent: Codec<HookEvent> = tagged<HookEvent, 'point'>('point', {
  SessionStart: { agent: actorId, role: roleName },
  BeforeModelCall: { agent: actorId, role: roleName, modelTurn: integer },
  AfterModelCall: { agent: actorId, role: roleName, tools: list(string), text: string },
  BeforeToolCall: { agent: actorId, role: roleName, invocation: toolInvocation },
  AfterToolCall: { agent: actorId, role: roleName, invocation: toolInvocation, outcome: oneOf(['Succeeded', 'Failed', 'OutcomeUnknown']) },
  BeforeEgress: { agent: actorId, role: roleName, method: httpMethod, host: string, path: string },
  AfterEgress: { agent: actorId, role: roleName, method: httpMethod, host: string, path: string, status: integer },
  BeforeSpawn: { agent: actorId, role: roleName, brief },
  BeforeCompaction: { agent: actorId, role: roleName, contextTokens: integer },
  OnLoopDetected: { agent: actorId, role: roleName, pattern: string, stage: oneOf(['Warned', 'Stopped']) },
  BeforeStop: {
    agent: actorId,
    role: roleName,
    reason: stopKind,
    filesChanged: integer,
    acceptance: list(fields({ name: string, passed: boolean })),
  },
  UserPromptSubmit: { agent: actorId, role: roleName, text: string },
  SubagentStop: { agent: actorId, role: roleName, child: actorId, what: oneOf(['Task', 'Workflow']), outcome: oneOf(['Succeeded', 'Failed']) },
  SessionEnd: { agent: actorId, role: roleName, reason: stopKind },
  AfterCompaction: { agent: actorId, role: roleName, epoch: integer, reason: oneOf(['Compaction', 'Handoff', 'ModelChanged']) },
  Notification: { agent: actorId, role: roleName, notification: oneOf(['TurnEnded']), reason: stopKind },
});

/** What an egress hook is told about a request made inside an effect (26.3). */
const egressHookEvent: Codec<EgressHookEvent> = tagged<EgressHookEvent, 'point'>('point', {
  BeforeEgress: { agent: actorId, role: roleName, method: httpMethod, host: string, path: string },
  AfterEgress: { agent: actorId, role: roleName, method: httpMethod, host: string, path: string, status: integer },
});

/** What a hook function must return (H2). Anything else does not parse. */
export const hookVerdict: Codec<HookVerdict> = tagged<HookVerdict, 'kind'>('kind', {
  Allow: {},
  Deny: { reason: string },
  AddContext: { text: string },
});

/**
 * New arguments for a call, as a hook gives them (D51): any JSON object. They
 * are kept as JSON text, as a model's arguments are, for the tool's own parser.
 */
const callArguments: Codec<Payload> = {
  shape: { kind: 'Unknown' },
  read: (input, path) =>
    typeof input === 'object' && input !== null && !Array.isArray(input)
      ? ok(jsonPayload(JSON.stringify(input)))
      : err(parseError(path, "an object of the call's arguments", input)),
  encode: (value) => {
    const text = utf8Decode(value.bytes);
    if (text.kind === 'NotUtf8') throw new Error('call arguments are not UTF-8 text');
    return text.text;
  },
};

/** What a program hook must return (H2, D51). Anything else does not parse. */
export const hookOutput: Codec<HookOutput> = tagged<HookOutput, 'kind'>('kind', {
  Allow: {},
  Deny: { reason: string },
  AddContext: { text: string },
  Rewrite: { reason: string, arguments: callArguments },
});

const hookAnswer: Codec<HookAnswer> = tagged<HookAnswer, 'kind'>('kind', {
  Verdict: { verdict: hookVerdict },
  Rewritten: { reason: string, arguments: payload, original: toolInvocation, rewritten: toolInvocation },
  Ran: { end: processEnd, stdout: payload, stderr: payload, changes: list(fileChange) },
  Threw: { message: string },
  Malformed: { detail: string },
  TimedOut: {},
  Unavailable: { detail: string },
});

export const probability: Codec<Probability> = refine(number, Probability.parse, (value) => value);

export const yesNoThresholds: Codec<YesNoThresholds> = fields<YesNoThresholds>({ yesAtLeast: probability, noAtMost: probability });

export const decisionMode: Codec<DecisionMode> = tagged<DecisionMode, 'kind'>('kind', {
  Shadow: {},
  Act: { whenUnavailable: oneOf(['Undecided', 'Stop']) },
});

export const decisionUsage: Codec<DecisionUsage> = fields<DecisionUsage>({
  inputTokens: tokenCount,
  outputTokens: tokenCount,
  // Added after records were stored: a record from before read nothing from a cache and wrote nothing to one.
  cachedInputTokens: withDefault(tokenCount, NO_TOKENS),
  cacheWriteTokens: withDefault(tokenCount, NO_TOKENS),
});

export const decisionFailure: Codec<DecisionFailure> = tagged<DecisionFailure, 'kind'>('kind', {
  Status: { status: integer, detail: string, retryAfterMs: optional(integer) },
  Denied: { detail: string },
  Transport: { detail: string },
  Malformed: { detail: string },
  WrongModel: { asked: string, answered: string },
  Refused: { detail: string },
  TimedOut: {},
});

const decisionUse: Codec<DecisionUse> = tagged<DecisionUse, 'kind'>('kind', {
  Hook: { hook: hookName, point: hookPoint, onYes: oneOf(['Deny', 'AddContext']), probe: optional(string) },
  Judge: { check: string },
});

const undecidedWhy = tagged<Extract<DecisionOutcome, { kind: 'Undecided' }>['why'], 'kind'>('kind', {
  BetweenThresholds: { yes: probability },
  StateTooLarge: { bytes: integer, limit: integer },
});

const decisionOutcome: Codec<DecisionOutcome> = tagged<DecisionOutcome, 'kind'>('kind', {
  Decided: { answer: oneOf(['Yes', 'No']), yes: probability },
  Undecided: { why: undecidedWhy },
  Unavailable: { failure: decisionFailure, retried: integer },
});

export const decisionRecord: Codec<DecisionRecord> = fields<DecisionRecord>({
  use: decisionUse,
  service: decisionServiceName,
  mode: decisionMode,
  thresholds: yesNoThresholds,
  outcome: decisionOutcome,
  usage: decisionUsage,
  cost: microUsd,
  elapsedMs: integer,
  budget: withDefault(oneOf(['Within', 'Spent']), 'Within'),
  askedWith: withDefault(integer, 0),
});

function scope<T>(item: Codec<T>): Codec<Scope<T>> {
  return tagged<Scope<T>, 'kind'>('kind', { Any: {}, Only: { values: nonEmptyList(item) } });
}

/** Which calls a hook is asked about (26.4). */
export const hookFilter: Codec<HookFilter> = fields<HookFilter>({
  tools: scope(toolPattern),
  roles: scope(roleName),
  hosts: scope(hostName),
  // Added after hooks were stored and configured: a filter without them lets every stop, path and message through.
  stops: withDefault(scope(stopKind), { kind: 'Any' }),
  paths: withDefault(scope(string), { kind: 'Any' }),
  prompts: withDefault(oneOf(PROMPT_SCOPES), 'All'),
});

export const decisionHookEffect: Codec<DecisionHookEffect> = tagged<DecisionHookEffect, 'kind'>('kind', { Deny: { reason: string }, AddContext: { text: string } });

export const decisionBudget: Codec<DecisionBudget> = tagged<DecisionBudget, 'kind'>('kind', { Unlimited: {}, PerUserTurn: { acts: count } });

const yesNoQuestion = fields({ instructions: string, yes: string, no: string });

export const decisionProbe: Codec<DecisionProbe> = fields<DecisionProbe>({ name: string, question: yesNoQuestion, thresholds: yesNoThresholds });

/** A decision hook whole (27.4), as the configuration states one or the user writes one in a session (27.7). */
export const decisionHookSpec: Codec<DecisionHookSpec> = fields<DecisionHookSpec>({
  name: hookName,
  points: nonEmptyList(hookPoint),
  filter: hookFilter,
  question: fields({ instructions: string, yes: string, no: string }),
  service: decisionServiceName,
  onYes: decisionHookEffect,
  thresholds: yesNoThresholds,
  mode: decisionMode,
  // Added after hooks were stored: a hook without them has its one question.
  probes: withDefault(list(decisionProbe), []),
  rule: withDefault(oneOf(PROBE_RULES), 'AllYes'),
  budget: withDefault(decisionBudget, { kind: 'Unlimited' }),
});

export const decideFirst: Codec<DecideFirst> = tagged<DecideFirst, 'kind'>('kind', {
  Off: {},
  On: { service: decisionServiceName, passAtLeast: probability, failAtMost: probability, mode: decisionMode },
});

export const decisionSettings: Codec<DecisionSettings> = fields<DecisionSettings>({ off: list(hookName), hooks: list(decisionHookSpec), judge: optional(decideFirst) });

const decisionReport: Codec<DecisionReport> = tagged<DecisionReport, 'kind'>('kind', {
  NoDecision: {},
  Asked: { record: decisionRecord },
  Probed: { records: nonEmptyList(decisionRecord), outcome: decisionOutcome },
});

const aheadDecision: Codec<AheadDecision> = fields<AheadDecision>({ hook: hookName, report: decisionReport });

export const extensionNeed: Codec<ExtensionNeed> = tagged<ExtensionNeed, 'kind'>('kind', {
  Tool: { tool: string },
  Path: { prefix: workspacePath, access: oneOf(['Read', 'ReadWrite']) },
  Egress: { host: hostName, method: httpMethod, pathPrefix: string },
});

export const denial: Codec<Denial> = tagged<Denial, 'kind'>('kind', {
  ToolNotInManifest: { tool: string },
  ToolNotAllowed: { tool: string, role: roleName },
  PathNotAllowed: { path: workspacePath, access: oneOf(['Read', 'Write']), role: roleName },
  OutsideWriteScope: { path: workspacePath },
  ReadOnlyMount: { path: workspacePath },
  ProtectedPath: { path: workspacePath, zone: oneOf(['Project', 'SelfCheckout']), rule: protectedRule },
  HookDenied: { hook: hookName, reason: string },
  Egress: { denial: egressDenial },
  RoleNotInCatalogue: { role: string },
  WouldWidenAuthority: { detail: string },
  NotFromCode: { tool: string },
  UnknownChild: { child: actorId },
  NotSupported: { feature: string },
  ExtensionNeedsExceedPolicy: { extension: string, role: roleName, need: extensionNeed },
  ToolNotAllowedBySkill: { tool: string, skills: nonEmptyList(string) },
});

export const priority = oneOf(['Interrupt', 'Next', 'Later']);

export const callRef: Codec<CallRef> = tagged<CallRef, 'kind'>('kind', {
  Model: { call: callId },
  Code: { execution: effectId, index: integer, argHash: sha256 },
  System: { purpose: oneOf(['ProjectInstructions', 'MemoryIndex', 'PlanFile', 'SkillIndex', 'AcceptanceCheck', 'TurnSnapshot']), index: integer },
});

const provenance: Codec<Provenance> = tagged<Provenance, 'kind'>('kind', { Verified: { checks: list(string) }, Unverified: {} });

const taskOutcome: Codec<TaskOutcome> = tagged<TaskOutcome, 'kind'>('kind', {
  Succeeded: { output: payload, provenance },
  Failed: { reason: string },
});

const taskResult: Codec<TaskResult> = fields<TaskResult>({
  child: actorId,
  outcome: taskOutcome,
  layer: layerId,
  base: layerId,
  tokens: integer,
  spend: integer,
});

const workflowResultNode: Codec<WorkflowResultNode> = fields<WorkflowResultNode>({
  node: nodeId,
  state: oneOf(['Succeeded', 'Failed', 'Skipped', 'Cancelled']),
  detail: string,
  layer: tagged<WorkflowResultNode['layer'], 'kind'>('kind', { NoLayer: {}, Layer: { id: layerId } }),
});

const workflowResult: Codec<WorkflowResult> = fields<WorkflowResult>({
  workflow: actorId,
  succeeded: boolean,
  results: list(fields({ node: nodeId, output: payload, provenance })),
  nodes: list(workflowResultNode),
  tokens: integer,
  spend: integer,
});

export const planTaskReport: Codec<PlanTaskReport> = fields<PlanTaskReport>({
  task: nodeId,
  end: oneOf(['Succeeded', 'Failed', 'Skipped', 'Cancelled']),
  detail: string,
  output: optional(payload),
  provenance,
  layer: optional(layerId),
  tokens: integer,
  spend: integer,
});

export const planRecord: Codec<PlanRecord> = fields<PlanRecord>({ plan, workflow: optional(actorId), released: list(releasedTask), reports: list(planTaskReport) });

export const mailBody: Codec<MailBody> = tagged<MailBody, 'kind'>('kind', {
  Text: { text: string },
  Cancel: {},
  TaskResult: { result: taskResult },
  Input: { input: taskInput },
  WorkflowResult: { result: workflowResult },
  PlanGrow: { workflow },
  PlanCancel: { tasks: list(nodeId) },
  PlanTask: { workflow: actorId, report: planTaskReport },
});

export const linkKind = oneOf([
  'spawned',
  'node_of',
  'data',
  'mail',
  'continued_as',
  'forked_from',
  'workspace_base',
  'reviewed',
  'reported',
]);

export const directoryRecord: Codec<DirectoryRecord> = tagged<DirectoryRecord, 'kind'>('kind', {
  Conversation: { id: actorId, conversation: oneOf(['Agent', 'Workflow', 'Directory', 'ProjectMemory']), role: string, at: millis },
  Link: {
    link: linkKind,
    source: actorId,
    target: actorId,
    event: fields({ actor: actorId, seq: eventSeq }),
    detail: string,
  },
  State: { id: actorId, state: string, at: millis },
});

const skillTools: Codec<SkillTools> = tagged<SkillTools, 'kind'>('kind', { AllOfRole: {}, Only: { tools: list(toolName) } });

const skillScope: Codec<SkillScope> = tagged<SkillScope, 'kind'>('kind', { Unscoped: {}, Scoped: { skills: nonEmptyList(string), tools: list(toolName) } });

const toolRunOutcome: Codec<ToolRunOutcome> = tagged<ToolRunOutcome, 'kind'>('kind', {
  Succeeded: { content: payload },
  Failed: { message: string },
  Denied: { denial },
  SkillLoaded: { content: payload, skill: string, tools: skillTools },
});

const effectFailure: Codec<EffectFailure> = tagged<EffectFailure, 'kind'>('kind', {
  DeadlineExceeded: {},
  PortFault: { detail: string },
});

export const workspaceResultBody: Codec<WorkspaceResultBody> = tagged<WorkspaceResultBody, 'kind'>('kind', {
  Fs: { reply: fsReply, content: payload, images: list(imageRef) },
  HostCall: { index: integer, invocation: toolInvocation, argHash: sha256 },
  ProcessEnded: { end: processEnd, content: payload, changes: list(fileChange) },
});

const modelResult = tagged<Extract<AgentMessage, { kind: 'ModelResult' }>['result'], 'kind'>('kind', {
  Completed: { message: assistantMessage },
  Failed: { failure: modelFailure },
});

const judgeResult = tagged<Extract<AgentMessage, { kind: 'JudgeResult' }>['result'], 'kind'>('kind', {
  Completed: { message: assistantMessage },
  Failed: { failure: modelFailure },
  NotAsked: {},
});

export const workspaceMove: Codec<WorkspaceMove> = tagged<WorkspaceMove, 'kind'>('kind', {
  Imported: { id: string, source: string, digest: sha256, files: integer, bytes: integer, before: layerId, sealed: layerId, layer: layerId },
  RewindAbandoned: { id: string, turn: integer, detail: string, before: layerId, sealed: layerId, layer: layerId },
  ImportAbandoned: { id: string, source: string, detail: string, before: layerId, sealed: layerId, layer: layerId },
  Rewound: { id: string, turn: integer, fromSeq: eventSeq, before: layerId, sealed: layerId, layer: layerId },
});

export const agentMessage: Codec<AgentMessage> = tagged<AgentMessage, 'kind'>('kind', {
  UserMessage: { at: millis, text: string, images: list(imageRef), priority },
  UserGoal: { at: millis, goal, priority },
  StopRequested: { at: millis },
  CancelRequested: { at: millis, by: actorId },
  ModelChanged: { at: millis, model: modelRef },
  DecisionSettingsChanged: { at: millis, settings: decisionSettings },
  SandboxNotice: { at: millis, text: string },
  WorkspaceMoved: { at: millis, move: workspaceMove },
  DeletionRequested: { at: millis },
  ModelResult: { at: millis, effect: effectId, result: modelResult, egress: list(egressRecord) },
  JudgeResult: { at: millis, effect: effectId, decision: decisionReport, result: judgeResult, egress: list(egressRecord) },
  ToolResult: { at: millis, effect: effectId, outcome: toolRunOutcome, egress: list(egressRecord) },
  HookVerdict: { at: millis, effect: effectId, answer: hookAnswer, decision: decisionReport, ahead: withDefault(list(aheadDecision), []), egress: list(egressRecord) },
  EgressHookVerdict: { at: millis, effect: effectId, index: integer, hook: hookRef, event: egressHookEvent, answer: hookAnswer },
  EgressResult: { at: millis, effect: effectId, outcome: egressOutcome, content: payload },
  WorkspaceResult: { at: millis, effect: effectId, body: workspaceResultBody },
  Mail: { at: millis, from: actorId, body: mailBody },
  EffectFailed: { at: millis, effect: effectId, failure: effectFailure },
  Resumed: { at: millis, unanswered: list(effectId) },
});

export const hostCallResult: Codec<HostCallResult> = tagged<HostCallResult, 'kind'>('kind', {
  Returned: { content: payload },
  Failed: { content: payload },
  Denied: { denial },
  OutcomeUnknown: {},
});

export const workspaceOpBody: Codec<WorkspaceOpBody> = tagged<WorkspaceOpBody, 'kind'>('kind', {
  Fs: { request: fsRequest, render: oneOf(['ForModel', 'ForCode']) },
  Exec: { request: execRequest },
  HostReturn: { execution: effectId, index: integer, order: integer, result: hostCallResult },
  Kill: { execution: effectId },
});

const callPurpose = oneOf(['Turn', 'Summary', 'Judge']);

const effectBody: Codec<EffectBody> = tagged<EffectBody, 'kind'>('kind', {
  CallModel: { purpose: callPurpose, model: modelRef, fromSeq: eventSeq, throughSeq: eventSeq, tools: list(toolName) },
  Judge: { model: modelRef, role: roleName, objective: string, name: string, criterion: string, answer: string, layer: layerId, throughSeq: eventSeq },
  RunTool: { tool: toolName, args: payload, caller: callRef, layer: layerId },
  RunHook: { hook: hookName, event: hookEvent, alongside: withDefault(list(hookName), []), answered: optional(decisionReport) },
  RunHookCommand: { hook: hookName, event: hookEvent, request: execSetting },
  Egress: { request: egressRequest },
  WorkspaceOp: { op: workspaceOpBody },
  SendMail: { to: actorId, body: mailBody },
  SpawnAgent: {
    child: actorId,
    layer: layerId,
    depth: integer,
    what: tagged<SpawnSubject, 'kind'>('kind', { Agent: { brief, inputs: list(taskInput) }, Workflow: { workflow } }),
  },
  RecordLink: { record: directoryRecord },
});

export const effect: Codec<Effect> = fields<Effect>({
  id: effectId,
  mode: oneOf(['Awaited', 'Detached']),
  deadlineMs: count,
  body: effectBody,
});

const boundName = oneOf([
  'ModelTurnsPerUserTurn',
  'ModelTurnsPerSession',
  'ToolCallsPerModelTurn',
  'WallTimePerUserTurn',
  'WallTimePerSession',
  'TokensPerSession',
  'SpendPerSession',
  'SpawnsPerAgent',
  'SpawnDepth',
  'StopDenialsPerUserTurn',
  'ToolDenialsPerUserTurn',
  'Polls',
  'HostCallsPerRun',
]);

const loopPattern = oneOf(['IdenticalCall', 'Cycle', 'NoProgress', 'RepeatedFailure', 'EditReverting', 'RepeatedSpawn']);

export const stopReason: Codec<StopReason> = tagged<StopReason, 'kind'>('kind', {
  Completed: {},
  Blocked: { detail: string },
  UserStopped: {},
  Cancelled: { by: actorId },
  LimitReached: { bound: boundName },
  LoopDetected: { pattern: loopPattern },
  HookFailed: { hook: hookName },
  Failed: { detail: string },
  CoreFault: { detail: string },
  RecoveryFailed: { detail: string },
});

const continuation: Codec<Continuation> = tagged<Continuation, 'kind'>('kind', {
  StartTurn: {},
  CallModel: {},
  AfterModel: {},
  Compact: {},
  Stop: { reason: stopReason },
});

const asideThen: Codec<AsideThen> = tagged<AsideThen, 'kind'>('kind', {
  Deliver: { text: string, images: list(imageRef), priority },
  Note: {},
});

const gateSite: Codec<GateSite> = tagged<GateSite, 'kind'>('kind', {
  Hold: { then: continuation },
  Slot: { ref: callRef, when: oneOf(['Before', 'After']) },
  Aside: { then: asideThen },
});

const hookAsked: Codec<HookAsked> = tagged<HookAsked, 'kind'>('kind', {
  Program: {},
  Decision: { alongside: list(hookName) },
  Command: { layer: layerId },
  Unrecorded: {},
});

const modelSwitch: Codec<ModelSwitch> = tagged<ModelSwitch, 'kind'>('kind', { NoSwitch: {}, SwitchTo: { model: modelRef } });

const messageKind = oneOf([
  'UserMessage',
  'UserGoal',
  'StopRequested',
  'CancelRequested',
  'ModelChanged',
  'DecisionSettingsChanged',
  'DeletionRequested',
  'SandboxNotice',
  'WorkspaceMoved',
  'ModelResult',
  'JudgeResult',
  'ToolResult',
  'HookVerdict',
  'EgressHookVerdict',
  'EgressResult',
  'WorkspaceResult',
  'Mail',
  'EffectFailed',
  'Resumed',
]);

const agentError: Codec<AgentError> = tagged<AgentError, 'kind'>('kind', {
  UnexpectedMessage: { message: messageKind, phase: string, detail: string },
  ModelFailed: { failure: modelFailure },
  EffectFailed: { effect: effectId, failure: effectFailure },
  HookFailed: { hook: hookName, detail: string },
  ReplayMismatch: { execution: effectId, index: integer },
  LateAnswer: { effect: effectId, message: messageKind },
  LateModelAnswer: { effect: effectId, usage: modelUsage },
  DecisionFailed: { effect: effectId, failure: decisionFailure, retried: integer, then: oneOf(['WentOn', 'Stopped']) },
});

const toolOutcome: Codec<ToolOutcome> = tagged<ToolOutcome, 'kind'>('kind', {
  Succeeded: {
    content: payload,
    offload: tagged<Extract<ToolOutcome, { kind: 'Succeeded' }>['offload'], 'kind'>('kind', {
      Inline: {},
      Offloaded: { path: workspacePath, bytes: integer, hash: sha256 },
    }),
    changes: list(fileChange),
    seen: list(fileSeen),
    images: list(imageRef),
  },
  Failed: { content: payload },
});

const gate: Codec<Gate> = fields<Gate>({ effect: effectId, current: hookRef, rest: list(hookRef), event: hookEvent, ahead: withDefault(list(aheadDecision), []), asked: hookAsked });

const slotOutcome: Codec<SlotOutcome> = tagged<SlotOutcome, 'kind'>('kind', {
  Succeeded: { content: payload },
  Failed: { content: payload },
  Denied: { denial },
  OutcomeUnknown: {},
});

const slotStage: Codec<SlotStage> = tagged<SlotStage, 'kind'>('kind', {
  Queued: {},
  BeforeHooks: { gate },
  Cleared: {},
  Running: { effect: effectId, startedAt: millis, nested: list(lazy(() => slot, { kind: 'Unknown' })), returns: list(integer) },
  AfterHooks: { gate, outcome: slotOutcome },
  Done: { outcome: slotOutcome },
});

const slot: Codec<Slot> = fields<Slot>({ ref: callRef, invocation: toolInvocation, stage: slotStage });

const phase: Codec<Phase> = tagged<Phase, 'kind'>('kind', {
  Idle: {},
  Ready: {},
  AwaitingModel: { effect: effectId, fromSeq: eventSeq },
  AwaitingTools: { slots: nonEmptyList(slot) },
  Compacting: { effect: effectId, fromSeq: eventSeq, switchTo: modelSwitch },
  Stopped: { reason: stopReason },
});

const hold: Codec<Hold> = tagged<Hold, 'kind'>('kind', { NoHold: {}, Held: { gate, then: continuation } });

const counters: Codec<Counters> = fields<Counters>({
  userTurns: integer,
  modelTurnsThisUserTurn: integer,
  modelTurnsSession: integer,
  tokens: integer,
  spend: integer,
  spawns: integer,
  delegated: withDefault(integer, 0),
  stopDenialsThisUserTurn: integer,
  toolDenialsThisUserTurn: integer,
  userTurnStartedAt: millis,
  sessionStartedAt: millis,
  eventsSinceCheckpoint: integer,
  reservedTokens: integer,
  reservedSpend: integer,
  filesChangedThisUserTurn: integer,
  decisions: integer,
  decisionTokens: integer,
  decisionSpend: integer,
  hookActsThisUserTurn: withDefault(list(fields<HookActs>({ hook: hookName, acts: integer, denied: withDefault(list(sha256), []) })), []),
});

const fingerprint: Codec<Fingerprint> = fields<Fingerprint>({ tool: string, args: sha256, result: sha256, ok: boolean, polling: boolean });

const loopState: Codec<LoopState> = fields<LoopState>({
  window: list(fingerprint),
  roundsWithoutProgress: integer,
  progressThisRound: boolean,
  warned: list(loopPattern),
  edits: list(fields({ path: workspacePath, hashes: list(sha256) })),
  polls: list(fields({ tool: string, count: integer })),
  failedBriefs: list(sha256),
});

const childRecord: Codec<ChildRecord> = fields<ChildRecord>({
  id: actorId,
  layer: layerId,
  base: layerId,
  briefHash: sha256,
  budget: budgetShare,
  status: tagged<ChildRecord['status'], 'kind'>('kind', { Running: {}, Cancelling: {}, Finished: { succeeded: boolean }, Cancelled: {} }),
});

const epoch: Codec<Epoch> = fields<Epoch>({
  index: integer,
  fromSeq: eventSeq,
  summary: tagged<Epoch['summary'], 'kind'>('kind', { NoSummary: {}, Summary: { text: string } }),
});

const fileRecord: Codec<FileRecord> = fields<FileRecord>({
  path: workspacePath,
  hash: sha256,
  changed: tagged<FileRecord['changed'], 'kind'>('kind', { NotChanged: {}, ChangedBy: { tool: string, seq: eventSeq } }),
});

export const agentState: Codec<AgentState> = fields<AgentState>({
  seq: eventSeq,
  phase,
  hold,
  asides: list(fields({ gate, then: asideThen })),
  epoch,
  model: modelRef,
  modelCalls: list(fields<OpenModelCall>({ effect: effectId, model: modelRef })),
  layer: layerId,
  counters,
  loop: loopState,
  todo: list(todoItem),
  // A state folded before plans (20.8) has none.
  plan: optional(planRecord),
  loadedTools: list(toolName),
  children: list(childRecord),
  recentRounds: list(eventSeq),
  contextTokens: integer,
  steering: oneOf(['None', 'Interrupted']),
  lastSealed: layerId,
  completion: oneOf(['Open', 'Verifying']),
  goal: optional(goal),
  lastReply: string,
  instructions: oneOf(['NotLoaded', 'Loaded']),
  unseen: tagged<AgentState['unseen'], 'kind'>('kind', { None: {}, Since: { seq: eventSeq } }),
  files: list(fileRecord),
  snapshotTurn: integer,
  turnSnapshotAt: optional(millis),
  skills: skillScope,
  decisionSettings,
});

const base = { seq: eventSeq, at: millis };

export const agentEvent: Codec<AgentEvent> = tagged<AgentEvent, 'kind'>('kind', {
  user_message: { ...base, text: string, images: list(imageRef), priority },
  goal_set: { ...base, goal },
  goal_unmet: { ...base, failed: nonEmptyList(string) },
  model_call: { ...base, effect: effectId, purpose: callPurpose, model: modelRef, fromSeq: eventSeq, switchTo: modelSwitch },
  assistant_message: { ...base, effect: effectId, message: assistantMessage },
  judge_message: { ...base, effect: effectId, message: assistantMessage },
  decision: { ...base, effect: effectId, record: decisionRecord },
  decision_settings: { ...base, settings: decisionSettings },
  hook_call: { ...base, effect: effectId, hook: hookRef, rest: list(hookRef), site: gateSite, event: hookEvent, ahead: withDefault(list(aheadDecision), []), asked: hookAsked },
  hook_verdict: { ...base, effect: effectId, hook: hookRef, answer: hookAnswer },
  tool_call: { ...base, effect: effectId, ref: callRef, invocation: toolInvocation },
  host_call: { ...base, execution: effectId, index: integer, argHash: sha256, invocation: toolInvocation },
  tool_result: { ...base, ref: callRef, outcome: toolOutcome },
  skill_loaded: { ...base, ref: callRef, skill: string, tools: skillTools },
  tool_outcome_unknown: { ...base, ref: callRef },
  policy_denied: { ...base, ref: callRef, denial },
  egress_request: { ...base, record: egressRecord },
  egress_hook: { ...base, effect: effectId, index: integer, hook: hookRef, event: egressHookEvent, answer: hookAnswer },
  limit_reached: { ...base, bound: boundName, limit: integer, value: integer },
  loop_detected: { ...base, pattern: loopPattern, stage: oneOf(['Warned', 'Stopped']), count: integer, detail: string },
  compaction: { ...base, summary: string, coversFrom: eventSeq, contextTokens: integer },
  epoch_start: {
    ...base,
    epoch: integer,
    reason: oneOf(['Compaction', 'Handoff', 'ModelChanged']),
    model: modelRef,
    tailFrom: eventSeq,
    summary: string,
    todo: list(todoItem),
    plan: optional(planRecord),
  },
  plan_changed: { ...base, plan },
  plan_released: { ...base, workflow: actorId, tasks: list(releasedTask), reserved: fields({ tokens: integer, spend: integer }) },
  spawn: { ...base, child: actorId, what: oneOf(['Agent', 'Workflow']), role: roleName, briefHash: sha256, layer: layerId, base: layerId, budget: budgetShare },
  mail_in: { ...base, from: actorId, body: mailBody },
  mail_out: { ...base, effect: effectId, to: actorId, body: mailBody },
  layer_changed: { ...base, layer: layerId, sealed: layerId, cause: oneOf(['Snapshot', 'Rewind']) },
  sandbox_notice: { ...base, text: string },
  workspace_moved: { ...base, move: workspaceMove },
  checkpoint: { ...base, state: agentState },
  process_killed: { ...base, execution: effectId, detail: string },
  stopped: { ...base, reason: stopReason },
  error: { ...base, error: agentError },
});

/** The version of the event wire shape (X16). Older logs load through `EVENT_UPGRADES`. */
export const EVENT_SCHEMA_VERSION = 11;

/**
 * Version 2 adds `skills` to the agent state a checkpoint holds (30.2). A
 * checkpoint written before then was written with no skill in use.
 */
function addSkillScope(text: string): string {
  const event: unknown = JSON.parse(text);
  if (typeof event !== 'object' || event === null || !('kind' in event) || event.kind !== 'checkpoint') return text;
  if (!('state' in event) || typeof event.state !== 'object' || event.state === null || 'skills' in event.state) return text;
  return JSON.stringify({ ...event, state: { ...event.state, skills: { kind: 'Unscoped' } } });
}

/**
 * Version 3 gave the agent's state the hooks it awaits beside the main line
 * (26.4). A checkpoint written before them awaited none. Other actors' events
 * share the version number and pass through unchanged.
 */
function addAsides(text: string): string {
  const event: unknown = JSON.parse(text);
  if (typeof event !== 'object' || event === null || !('kind' in event) || event.kind !== 'checkpoint' || !('state' in event)) return text;
  const state = event.state;
  if (typeof state !== 'object' || state === null || !('hold' in state) || 'asides' in state) return text;
  return JSON.stringify({ ...event, state: { ...state, asides: [] } });
}

/**
 * Version 4 gave the agent's state the user turn whose opening layer it last
 * sealed (30.4). A checkpoint written before then sealed none; it is given its
 * own turn, so that a turn under way is not sealed halfway through and offered
 * as a point to rewind to. The next turn is sealed as it opens.
 */
function addSnapshotTurn(text: string): string {
  const event: unknown = JSON.parse(text);
  if (typeof event !== 'object' || event === null || !('kind' in event) || event.kind !== 'checkpoint' || !('state' in event)) return text;
  const state = event.state;
  if (typeof state !== 'object' || state === null || 'snapshotTurn' in state || !('counters' in state)) return text;
  const counters = state.counters;
  if (typeof counters !== 'object' || counters === null || !('userTurns' in counters)) return text;
  return JSON.stringify({ ...event, state: { ...state, snapshotTurn: counters.userTurns } });
}

/** `value` with `protected: []` added to every program access in it that has none. */
function withEmptyZones(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withEmptyZones);
  if (typeof value !== 'object' || value === null) return value;
  const out: { [key: string]: unknown } = {};
  for (const [key, item] of Object.entries(value)) out[key] = withEmptyZones(item);
  if (Array.isArray(out['readable']) && Array.isArray(out['writable']) && !('protected' in out)) out['protected'] = [];
  // A workspace request to write, move or remove, which carries the zones from version 7.
  const request =
    (out['kind'] === 'Move' && 'from' in out && 'to' in out) || (out['kind'] === 'Remove' && 'recursive' in out) || (out['kind'] === 'Write' && 'content' in out && 'mode' in out);
  if (request && 'layer' in out && !('protected' in out)) out['protected'] = [];
  return out;
}

/**
 * Version 7 gave a program's access, and a request to write, move or remove, the
 * read-only zones they may not change (18.4, 30.1), wherever one is logged.
 * One logged before then had none. A write of version 5 or later carries its
 * read guard (PJ5) already; only the zones are added.
 */
function addProtectedZones(text: string): string {
  if (!text.includes('"writable"') && !text.includes('"Move"') && !text.includes('"Remove"') && !text.includes('"Write"')) return text;
  return JSON.stringify(withEmptyZones(JSON.parse(text)));
}

/**
 * Version 6 gave the agent's state when the last turn snapshot was asked for
 * (30.4), which `project.turnSnapshots` "Interval" measures from. A checkpoint
 * written before then is given none: the next turn is snapshotted as it opens.
 */
function addTurnSnapshotAt(text: string): string {
  const event: unknown = JSON.parse(text);
  if (typeof event !== 'object' || event === null || !('kind' in event) || event.kind !== 'checkpoint' || !('state' in event)) return text;
  const state = event.state;
  if (typeof state !== 'object' || state === null || 'turnSnapshotAt' in state) return text;
  return JSON.stringify({ ...event, state: { ...state, turnSnapshotAt: null } });
}

/** The name a decision record of version 7 or earlier is given: such a log was written with one decision service, which had none. */
export const UNNAMED_DECISION_SERVICE = 'decisions';

/** `value` with the service named in every decision record in it that names none. */
function withDecisionService(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withDecisionService);
  if (typeof value !== 'object' || value === null) return value;
  const out: { [key: string]: unknown } = {};
  for (const [key, item] of Object.entries(value)) out[key] = withDecisionService(item);
  if ('use' in out && 'outcome' in out && 'thresholds' in out && 'usage' in out && 'elapsedMs' in out && !('service' in out)) out['service'] = UNNAMED_DECISION_SERVICE;
  return out;
}

/**
 * Version 8 names, in each decision record, the decision service that was
 * asked (27.2), since a configuration may have several. A record logged before
 * then was asked of the only one, which had no name, and is given
 * `UNNAMED_DECISION_SERVICE`. It also gives the agent's state the decision
 * settings the user changed in the session (27.7): a checkpoint written
 * before then held none, and the session's decisions were the configuration's.
 */
function addDecisionService(text: string): string {
  const named = text.includes('"elapsedMs"') ? JSON.stringify(withDecisionService(JSON.parse(text))) : text;
  const event: unknown = JSON.parse(named);
  if (typeof event !== 'object' || event === null || !('kind' in event) || event.kind !== 'checkpoint' || !('state' in event)) return named;
  const state = event.state;
  if (typeof state !== 'object' || state === null || 'decisionSettings' in state) return named;
  return JSON.stringify({ ...event, state: { ...state, decisionSettings: { off: [], hooks: [], judge: null } } });
}

/**
 * Pure upgrade functions, one per past version: each turns the JSON text of an
 * event at version N into the text at version N + 1.
 */
export const EVENT_UPGRADES: readonly ((text: string) => string)[] = [
  addSkillScope,
  addAsides,
  addSnapshotTurn,
  addImagesAndReads,
  addTurnSnapshotAt,
  addProtectedZones,
  addDecisionService,
  addHookAsks,
  addModelCalls,
  unchanged,
];

/**
 * The same for effects waiting in an outbox, which share the version number.
 * Version 5 gave a write or an edit its read guard, version 7 gave a
 * program's access, a write, a move and a removal their read-only zones, and
 * version 11 gave a model call its tools; the other steps leave an effect as it is.
 */
export const EFFECT_UPGRADES: readonly ((text: string) => string)[] = [unchanged, unchanged, unchanged, addWriteGuards, unchanged, addProtectedZones, unchanged, unchanged, unchanged, addCallTools];

/**
 * The same for agent messages, which share the version number. Version 5
 * changed one (a user message carries images), and version 8 the decision
 * record an answer carries; the other steps leave them as they are.
 */
export const MESSAGE_UPGRADES: readonly ((text: string) => string)[] = [unchanged, unchanged, unchanged, addMessageImages, unchanged, unchanged, addDecisionService, unchanged, unchanged, unchanged];

function unchanged(text: string): string {
  return text;
}

function upgradeText(upgrades: readonly ((text: string) => string)[], text: string, version: number): string {
  if (version > EVENT_SCHEMA_VERSION) throw new Error(`text at wire version ${version} is newer than this build, which reads up to ${EVENT_SCHEMA_VERSION}`);
  // The upgrades change JSON text. Text that is not JSON, or is nested too deeply to read, is left as it is: the codec that reads it reports why.
  if (!readJson(text).ok) return text;
  let out = text;
  for (let at = version; at < EVENT_SCHEMA_VERSION; at++) {
    const upgrade = upgrades[at - 1];
    if (upgrade === undefined) throw new Error(`no upgrade from wire version ${at}`);
    out = upgrade(out);
  }
  return out;
}

/** The text of a stored event of `version`, upgraded to the current version. */
export function upgradedEventText(text: string, version: number): string {
  return upgradeText(EVENT_UPGRADES, text, version);
}

/**
 * An agent message's text at the current version. A mailbox entry and a
 * regression case record no version: they are read as the oldest, which the
 * upgrades allow (each adds only what is missing).
 */
export function upgradedMessageText(text: string, version: number): string {
  return upgradeText(MESSAGE_UPGRADES, text, version);
}

/**
 * An effect's text at the current version. An outbox entry records no version:
 * it is read as the oldest, which the upgrades allow (each adds only what is
 * missing), and runs through every step, as a stored event does.
 */
export function upgradedEffectText(text: string, version: number): string {
  return upgradeText(EFFECT_UPGRADES, text, version);
}

/** The oldest wire version: what text that records none is taken to be. */
export const OLDEST_WIRE_VERSION = 1;

export const conversationEntry: Codec<ConversationEntry> = fields<ConversationEntry>({
  id: actorId,
  conversation: oneOf(['Agent', 'Workflow', 'Directory', 'ProjectMemory']),
  role: string,
  state: string,
  createdAt: millis,
  updatedAt: millis,
});

export const linkEntry: Codec<LinkEntry> = fields<LinkEntry>({
  link: linkKind,
  source: actorId,
  target: actorId,
  event: fields({ actor: actorId, seq: eventSeq }),
  detail: string,
});

export const directoryState: Codec<DirectoryState> = fields<DirectoryState>({
  seq: eventSeq,
  conversations: list(conversationEntry),
  links: list(linkEntry),
});

export const directoryEvent: Codec<DirectoryEvent> = tagged<DirectoryEvent, 'kind'>('kind', {
  conversation_recorded: { ...base, entry: conversationEntry },
  link_recorded: { ...base, entry: linkEntry },
});

export const directoryMessage: Codec<DirectoryMessage> = tagged<DirectoryMessage, 'kind'>('kind', {
  Record: { at: millis, record: directoryRecord },
  Resumed: { at: millis, unanswered: list(effectId) },
  EffectFailed: { at: millis, effect: effectId, failure: effectFailure },
});

export { taskInput, taskResult };

const nodeState: Codec<NodeState> = tagged<NodeState, 'kind'>('kind', {
  Blocked: { waiting: nonEmptyList(nodeId) },
  Ready: {},
  Preparing: { effect: effectId },
  Running: { agent: actorId, layer: layerId },
  Succeeded: { output: payload, layer: layerId, provenance },
  Failed: { reason: string },
  Skipped: {},
  Cancelled: {},
});

const nodeProgress: Codec<NodeProgress> = fields<NodeProgress>({ id: nodeId, state: nodeState, attempts: integer, tokens: withDefault(integer, 0), spend: withDefault(integer, 0) });

export const workflowState: Codec<WorkflowState> = fields<WorkflowState>({
  seq: eventSeq,
  status: oneOf(['NotStarted', 'Running', 'Finished', 'Halted']),
  nodes: list(nodeProgress),
  tokens: integer,
  spend: integer,
  grown: optional(workflow),
});

const workflowHaltReason: Codec<WorkflowHaltReason> = tagged<WorkflowHaltReason, 'kind'>('kind', { CoreFault: { detail: string }, RecoveryFailed: { detail: string } });

export const workflowEvent: Codec<WorkflowEvent> = tagged<WorkflowEvent, 'kind'>('kind', {
  workflow_started: { ...base },
  node_preparing: { ...base, node: nodeId, effect: effectId },
  node_started: { ...base, node: nodeId, agent: actorId, layer: layerId },
  node_succeeded: { ...base, node: nodeId, output: payload, layer: layerId, provenance, tokens: integer, spend: integer },
  node_failed: { ...base, node: nodeId, reason: string, final: boolean, tokens: integer, spend: integer },
  node_skipped: { ...base, node: nodeId },
  node_cancelled: { ...base, node: nodeId, tokens: withDefault(integer, 0), spend: withDefault(integer, 0) },
  workflow_finished: { ...base, succeeded: boolean },
  workflow_halted: { ...base, reason: workflowHaltReason },
  workflow_grown: { ...base, workflow },
});

export const workflowMessage: Codec<WorkflowMessage> = tagged<WorkflowMessage, 'kind'>('kind', {
  Resumed: { at: millis, unanswered: list(effectId) },
  NodeReported: { at: millis, from: actorId, result: taskResult },
  LayerForked: { at: millis, effect: effectId, reply: fsReply },
  CancelRequested: { at: millis, by: actorId },
  Grown: { at: millis, workflow },
  CancelNodes: { at: millis, nodes: list(nodeId) },
  EffectFailed: { at: millis, effect: effectId, failure: effectFailure },
});
