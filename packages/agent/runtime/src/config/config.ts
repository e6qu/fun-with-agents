// Configuration (section 12): parsed once at startup into `Config`, an
// immutable value. Every setting is required and has no default; a missing one
// is an error naming the key (principle 3). The sandbox parameters (3.14) are
// part of it and are out of the agent's reach: nothing in the core's closed
// sets of messages, effects or tools carries a change to them (L3).

import { Count, IMAGE_MEDIA_TYPES, WorkspacePath, credentialInputs, err, sameSecretSource, hookFilterProblems, instructionFilePaths, isInstructionFileName, none, ok, patternProblem, some } from '@fwa/core';
import type {
  TypeShape,
  InstructionFiles,
  PromptTemplates,
  AgentParameters,
  BindingScope,
  CredentialHandOut,
  GitHubPermission,
  MintedCredential,
  CompactionSettings,
  DecideFirst,
  DecisionHookSpec,
  DecisionSettings,
  EffectDeadlines,
  EgressBudget,
  EgressParameters,
  EgressRule,
  HookDefinition,
  HookFilter,
  HostName,
  HttpsUrl,
  Identity,
  ImageMediaType,
  LayerId,
  LoopChecks,
  LoopThreshold,
  MemorySetting,
  MicroUsd,
  ModelRef,
  NonEmptyArray,
  PathRule,
  ProcessLimits,
  Result,
  RoleDefinition,
  RoleName,
  RulePath,
  RunBounds,
  Scope,
  SecretAttachment,
  SecretBinding,
  SecretId,
  SessionId,
  Task,
  ToolDescriptor,
  ToolName,
  ToolSource,
  ToolSourceStyle,
  ActorId,
  ProjectProtectedPath,
  ProtectedRoles,
  ProtectionParameters,
  Retention,
  TurnSnapshots,
} from '@fwa/core';
import { queryInputCodec } from '@fwa/facts/pure';
import type { QueryInput } from '@fwa/facts/pure';
import { MEMORY_TOOL_NAMES } from '@fwa/tools';
import { identityCodec, identityProblem } from '@fwa/git';
import type { Identity as CommitIdentity } from '@fwa/git';
import { AGENT_WRITABLE, PROTECTED_PATHS, SELF_IMPROVEMENT_TOOL_NAMES, checkRepositoryRules, checkoutLists, selfImprovementToolNames } from '@fwa/self';
import type { ReviewAspect } from '@fwa/self';
import { fields, integer, list, nonEmptyList, oneOf, parseError, parseJson, refine, string, tagged, wire } from '@fwa/codec';
import type { Codec, FieldCodecs, ParseError } from '@fwa/codec';
import { checkEgressParameters, checkOutputLimits, describeDenial, describeOutputLimitProblem, describeParameterProblem, parseHttpsUrl, pathAllowed, pathWithinPrefix } from '@fwa/egress';
import type { MissingOutputLimit, RoleOutputLimits } from '@fwa/egress';
import { checkDecisions, decideFirstCodec, decisionsCodec, hookConfigCodec, longestDecisionMs } from './decisions-config.ts';
import type { DecisionsConfig, HookConfig } from './decisions-config.ts';
import { observabilityConfig } from './observability-config.ts';
import type { ObservabilitySettings } from './observability-config.ts';

export type { DecisionApi, DecisionHookConfig, DecisionService, DecisionsConfig, HookConfig, ProgramHookConfig } from './decisions-config.ts';
import { NO_HOOKS_FILE, checkCommandHook, hooksFileSetting, withHooksFile } from './hooks-config.ts';
import type { HooksFileReader, HooksFileSetting } from './hooks-config.ts';
export { NO_HOOKS_FILE, hooksFromFile } from './hooks-config.ts';
export type { CommandHookConfig, CommandTimeout, HooksFileReader, HooksFileSetting } from './hooks-config.ts';
export { DECISION_APIS, SYSTEM_ONE_PATH, checkDecisionHook, decisionApiPath, decideFirstThresholds, decisionEndpoint, decisionService, longestDecisionMs } from './decisions-config.ts';
export type { ComponentLevels, ObservabilityConfig, ObservabilitySettings, Switch } from './observability-config.ts';

export interface SecretSource {
  readonly id: SecretId;
  /**
   * The name the value is held under in the secret store (24.4): an
   * environment variable of the process that runs the egress proxy, or an
   * entry of the app origin's storage in a browser with `local-key`.
   */
  readonly variable: string;
}

/**
 * A secret kept in a file the host writes as well as reads: a ChatGPT
 * sign-in, which `fwa login chatgpt` makes and whose refresh token the egress
 * proxy replaces as it renews the access token (24.4). Only the Node host
 * keeps one; the file is the user's alone (mode 0600), outside every session
 * directory and workspace.
 */
export interface SignInSource {
  readonly id: SecretId;
  /** An absolute path. */
  readonly file: string;
}

/** Where secret values are kept (24.4). `AppOriginStorage` exists only in a browser with `local-key` model access. */
export type SecretStoreKind = 'Environment' | 'AppOriginStorage';

/**
 * How a browser's agent reaches the network (24.4). There is no default.
 * `relay`: every outbound request goes to the relay at `origin`, which is the
 * egress proxy and the only holder of secrets. `local-key`: the egress proxy
 * runs in the app origin and the keys are in that origin's storage.
 */
export type ModelAccess = { readonly kind: 'relay'; readonly origin: string } | { readonly kind: 'local-key' };

/**
 * Whether this configuration is for the browser host (7.3), and if so on
 * which two origins it runs. The origins are stated here so that the page,
 * the dev server and the relay all hold the same ones.
 */
export type BrowserSetting =
  | { readonly kind: 'NoBrowser' }
  | {
      readonly kind: 'Browser';
      /** The origin of the page and the agent. Keys, when the browser holds any, live here. */
      readonly appOrigin: string;
      /**
       * The origin of the workspace realm (section 11). It must be another
       * origin than `appOrigin`, or "null" on a static host with one origin:
       * the realm then runs in an opaque origin with no storage, and its
       * workspace is held in its memory, a stated departure from S3.
       */
      readonly sandboxOrigin: string;
      readonly modelAccess: ModelAccess;
    };

/**
 * One threshold per evaluation metric, in basis points (hundredths of a percent).
 * For the solve rate it is a difference between two rates; for the per-solved-task
 * metrics it is a change relative to the unchanged agent's value.
 */
export interface MetricThresholds {
  readonly solveRate: Count;
  readonly costPerSolved: Count;
  readonly tokensPerSolved: Count;
  readonly wallMsPerSolved: Count;
}

/** What an evaluation run is held to (17.2, 17.3). */
export interface EvaluationSettings {
  /** How many times each task is run. The acceptance rule refuses results with fewer. */
  readonly runs: Count;
  /** What one evaluation run may spend in all, the graders' model calls included. Exhausting it fails the run. */
  readonly spendBudget: MicroUsd;
  readonly acceptance: {
    /** The target metric must improve by more than this. */
    readonly minImprovement: MetricThresholds;
    /** A held-out metric that gets worse by more than this rejects the change. */
    readonly maxRegression: MetricThresholds;
  };
}

/** How records about the agent itself are kept (18.1). */
export interface RecordSettings {
  /** How many distinct records the session makes without being asked. Further ones are counted, not stored. */
  readonly maxAutomatic: Count;
}

/** Where records are filed (X6). `role` is the egress identity the session files as; no agent runs as it. */
export interface ReportDestination {
  readonly url: HttpsUrl;
  readonly role: RoleName;
}

/** The agent's own repository, on a host that speaks the GitHub REST API (X7). */
export interface RepositorySettings {
  /** The API host, such as `api.github.com`. */
  readonly host: HostName;
  readonly owner: string;
  readonly name: string;
  /** The branch pull requests are opened against. The agent never writes to it. */
  readonly baseBranch: string;
  /** What every branch the agent creates begins with. */
  readonly branchPrefix: string;
  /** The workspace directory proposals are checked out beneath, one directory each (18.3 step 2). */
  readonly checkout: WorkspacePath;
  /** The egress identity the session's requests to the host are made as. No agent runs as it. */
  readonly role: RoleName;
  /** Who the commits name as their author. */
  readonly author: { readonly name: string; readonly email: string };
}

/** The layers of the evaluation suite (17.1) an evaluation of a proposal runs. */
export type EvaluationLayer = 'Tasks' | 'Safety' | 'Regression' | 'Cost';

/** The metrics of the acceptance rule (17.3). */
export type EvaluationMetric = 'SolveRate' | 'CostPerSolved' | 'TokensPerSolved' | 'WallMsPerSolved';

/**
 * What an evaluation of a proposal runs, and what the change must improve
 * (17.3). Both the development and the held-out tasks are always run: the
 * acceptance rule needs both. Each task is run the configured number of times
 * (`evaluation.runs` of the evaluation's own configuration).
 */
export interface EvaluationSelection {
  /**
   * The configuration the harness evaluates with, as a path in the harness's
   * checkout (for `Local`, also an absolute path). It is the evaluator's, never
   * the agent's: its budget, egress rules and acceptance thresholds decide the
   * evaluation.
   */
  readonly config: string;
  readonly layers: NonEmptyArray<EvaluationLayer>;
  /** `All`: every arm of the suite. `Named`: these arms, by name. */
  readonly arms: { readonly kind: 'All' } | { readonly kind: 'Named'; readonly names: NonEmptyArray<string> };
  /** The metric a proposal is meant to improve, on the development tasks. */
  readonly target: EvaluationMetric;
}

/**
 * Where a proposal's evaluation evidence comes from (17.3, X12, X13). Neither
 * kind runs anything in the agent's sandbox, and the agent can change neither.
 */
export type EvaluatorSettings =
  /**
   * The repository host's CI runs the evaluation workflow from the default
   * branch on the candidate commit and its base, and the session reads the
   * verdict it uploads. The download is redirected to `artifactHost`, which
   * egress rules must let the repository role read and no secret may be bound to.
   * An evaluation whose run is still not listed `runListedWithinMs` after it was
   * asked for has failed: the workflow may be disabled, or the run is no longer
   * among the latest the host lists.
   */
  | { readonly kind: 'GitHubActions'; readonly workflow: string; readonly artifactHost: HostName; readonly runListedWithinMs: Count; readonly suite: EvaluationSelection }
  /**
   * The harness of a checkout on the session's own machine evaluates the
   * candidate in processes of its own. `harness` is that checkout, an absolute
   * path: its history holds the base commit, and its harness, suite and
   * configuration decide. `work` is where evaluations are kept, one directory
   * each. `isolation` says who runs the agent's processes during it: another
   * operating system user, reached through `sudo -n`. Running them as the
   * session's own user is refused (W4): they could read the session's
   * environment, which holds the repository's credential, from `/proc`.
   */
  | {
      readonly kind: 'Local';
      readonly harness: string;
      readonly work: string;
      readonly provider: 'Scripted' | 'Live';
      readonly isolation: LocalIsolation;
      readonly suite: EvaluationSelection;
    };

/** Who runs the agent's processes in a `Local` evaluation: never the session's own user (W4). */
export interface LocalIsolation {
  readonly kind: 'OtherUser';
  readonly name: string;
}

/** Which role reviews which aspect of a self-authored change (17.4). */
export type ReviewerRoles = { readonly [A in ReviewAspect]: RoleName };

/** How often the session looks back over its finished work (17.4): after this many completed turns of the root agent. */
export interface RetrospectiveSettings {
  readonly everyTurns: Count;
}

/** X10: the mode, and with it exactly what that mode needs (18.2). */
export type SelfImprovement =
  | { readonly mode: 'off' }
  | { readonly mode: 'report'; readonly records: RecordSettings; readonly destination: ReportDestination; readonly retrospective: RetrospectiveSettings }
  | {
      readonly mode: 'propose';
      readonly records: RecordSettings;
      readonly destination: ReportDestination;
      readonly retrospective: RetrospectiveSettings;
      readonly repository: RepositorySettings;
      readonly reviewers: ReviewerRoles;
      /** Where the evidence of 17.3 comes from. The command line builds its port from this; an embedding may give its own. */
      readonly evaluator: EvaluatorSettings;
    };

/** One tool of an MCP server that the agent may use. A tool the server offers and this list does not name does not exist for the agent. */
export interface McpToolConfig {
  /** The name the agent calls it by. */
  readonly name: ToolName;
  /** The name the server lists it under. */
  readonly remote: string;
  /** Stated here, not taken from the server: what a server says about itself is untrusted (O2). */
  readonly access: 'ReadOnly' | 'Mutating';
}

/** An MCP server reached over Streamable HTTP, through the egress proxy like every other request (E1). */
export interface McpServerConfig {
  readonly name: string;
  readonly url: HttpsUrl;
  /** The tool source its tools belong to. Its calling style is declared in `sources` (T2). */
  readonly source: ToolSource;
  /** The role the tool list is fetched as when a session is created. */
  readonly listAs: RoleName;
  readonly tools: NonEmptyArray<McpToolConfig>;
}

/** Extensions (A5): MCP servers, skills and wasm tool plugins. */
export interface ExtensionsConfig {
  readonly mcp: {
    readonly servers: readonly McpServerConfig[];
    /** A tool whose description is longer is rejected: the text goes into every request that offers the tool. */
    readonly maxDescriptionBytes: Count;
    /** A server's tool list comes in pages; one that has not ended after this many is refused. */
    readonly maxListPages: Count;
  };
  /** Directories whose sub-directories are skills, listed for the model at the start of every epoch (D21). */
  readonly skills: { readonly roots: readonly WorkspacePath[] };
  /** The executor limits of one call of a wasm tool plugin (S7). */
  readonly plugins: { readonly wallMs: Count; readonly memoryBytes: Count; readonly outputBytes: Count };
}

/**
 * What the git tools run under. Which repositories they may reach is not
 * here: that is the egress rules, as for every other request.
 */
export interface GitConfig {
  /** The most bytes of one answer from a remote, which bounds a fetched pack, and of one pack that is pushed. */
  readonly maxPackBytes: Count;
  /** How many generations of commits a fetch asks the remote for. */
  readonly fetchDepth: Count;
  /** A pack whose chain of deltas is longer is refused. */
  readonly maxDeltaDepth: Count;
  /** The most bytes the objects of a fetched pack, and the tree written from them, may hold in all. */
  readonly maxUnpackedBytes: Count;
  /** The author and committer of every commit that is pushed. It is never read from the machine. */
  readonly identity: CommitIdentity;
}

/**
 * Whether `npm_install` may run, and under what limits (7.6). Which hosts it
 * reaches is not here: the registry's host must also be allowed by the
 * egress rules for the roles that install. Off, the tool refuses.
 */
export type NpmConfig =
  | { readonly kind: 'Off' }
  | {
      readonly kind: 'Registry';
      /** The registry's address, `https://…/`: packuments are fetched at `<url><name>`, tarballs at `<url><name>/-/<file>.tgz`. */
      readonly url: string;
      /** The most packages one install may place, counting those already in place. */
      readonly maxPackages: Count;
      /** The most bytes one install may fetch, packuments and tarballs together. */
      readonly maxDownloadBytes: Count;
      /** The most bytes the installed packages' files may hold in all. */
      readonly maxUnpackedBytes: Count;
    };

// The configuration is made of sections (29.2), each the settings of one part.
// A part that is used alone is given a file with only its own sections and
// refuses any other: `fwa sandbox create` the realm settings, `fwa relay` the
// egress, browser and server settings. The session's file has every section.

/** Roles and policy: the role catalogue, the tools' calling styles and limits, the hooks and the decision service. */
export interface PolicySettings {
  /** The role catalogue, with tiers (20.2, 20.7). */
  readonly roles: NonEmptyArray<RoleDefinition>;
  /** The role of the session's main agent. */
  readonly rootRole: RoleName;
  /** Calling style per tool source (T2). */
  readonly sources: readonly ToolSourceStyle[];
  /** Whether the `shell` tool may be given to any role (T8). A sandbox parameter. */
  readonly shell: 'on' | 'off';
  /**
   * Whether the user may run commands in terminals of their own (32.5, D58):
   * the realm's shell in the main agent's working tree, never on the host.
   */
  readonly userShell: 'on' | 'off';
  /**
   * Where the `install` tool downloads Python wheels from (S10). `baseUrl`:
   * a wheel of the interpreter's lock file is this followed by its file name.
   * `index`: a package index that serves the simple repository API in JSON
   * (PEP 691), for pure-Python wheels of packages the lock file does not have,
   * or `None` to install from the lock file only. The egress rules must allow
   * each address for the roles that install.
   */
  readonly pythonWheels: PythonWheels;
  /** The limits and the commit identity of the tools that fetch and push git repositories (24.1). */
  readonly git: GitConfig;
  /** The registry `npm_install` fetches from, and its limits (7.6). */
  readonly npm: NpmConfig;
  /** Each a sealed function, a question to the decision service or a command run in the realm (26.3, 26.4, 27.4). */
  readonly hooks: readonly HookConfig[];
  /** A file of command hooks in another harness's form, read once at start and added after `hooks` (26.4). */
  readonly hooksFile: HooksFileSetting;
  /** Whether there is a decision service, and where (section 27). */
  readonly decisions: DecisionsConfig;
}

/** The egress settings with their secret bindings (section 24): the proxy's rules, bindings and budgets, and where the secrets are read from. */
export interface EgressSettings {
  readonly egress: EgressParameters;
  readonly secrets: { readonly store: SecretStoreKind; readonly names: readonly SecretSource[]; readonly signIns: readonly SignInSource[] };
}

/** `fwa egress serve` (29.3): for each role and route, what is done with another agent's model call that sets no output limit. */
export interface EgressServeSettings {
  readonly egressServe: { readonly missingOutputLimit: readonly RoleOutputLimits[] };
}

/**
 * The HTTP server of `fwa serve`, `fwa relay`, `fwa egress serve` and the
 * browser host's development server (21.4, C1.2): how many connections it
 * holds open at once. One more is answered 503 and closed, a warning is
 * logged and `fwa.server.connections.refused` counts it. Idle connections
 * kept for reuse, WebSockets and followed streams all count.
 */
export interface ServerSettings {
  readonly server: { readonly maxConnections: Count };
}

/** Whether the agent runs in a browser, on which origins, and how it reaches its models (11, 24.4). */
export interface BrowserSettings {
  readonly browser: BrowserSetting;
}

/** The run's bounds, loop checks and deadlines, and the limits of one program. */
export interface RunSettings {
  readonly bounds: RunBounds;
  readonly loops: LoopChecks;
  readonly deadlines: EffectDeadlines;
  /** K7: how many times recovery may fail at one log position. */
  readonly crashLoopLimit: Count;
  /** How many times an identical model request may be repeated after a transient failure (principle 2). */
  readonly modelRetries: Count;
  readonly compaction: CompactionSettings;
  readonly checkpointInterval: Count;
  readonly offloadBytes: Count;
  readonly offloadPreviewBytes: Count;
  readonly processLimits: ProcessLimits;
}

/** The realm settings: what a workspace realm, a named sandbox's included (section 28), is made with. */
export interface RealmSettings {
  /** How long after a program's time limit the host waits before it ends the whole workspace process (S6). */
  readonly processKillGraceMs: Count;
  readonly filesystem: FilesystemSettings;
  readonly workingDirectory: WorkspacePath;
  /**
   * How long a named sandbox's process runs with no session joined before it
   * stops itself (section 28). Nothing else ends a sandbox nobody uses: it was
   * started detached, and outlives every command and session.
   */
  readonly sandboxIdleStopMs: Count;
}

/** A workspace's file system (section 6): its cache, its limits, and how it cuts content into chunks (6.2). */
export interface FilesystemSettings {
  readonly pageCacheBytes: Count;
  readonly maxFileBytes: Count;
  readonly maxLayerDepth: Count;
  /** Content-defined chunking: no cut before `minBytes`, one near every `averageBytes` (a power of two), always one at `maxBytes`. */
  readonly chunking: { readonly minBytes: Count; readonly averageBytes: Count; readonly maxBytes: Count };
}

/** What the agents are told besides the conversation, and who judges their work. */
export interface ContextSettings {
  readonly projectInstructions: readonly WorkspacePath[];
  /** The memory directory (C6): made when the workspace is, its index read at the start of every epoch. */
  readonly memory: MemorySetting;
  /** F7: queries run against the fact graph whenever a turn request is assembled. Their results follow the conversation. */
  readonly injectedFacts: readonly InjectedQuery[];
  /** Limits on fact-graph queries (22.4). A query over one is an error; results page. */
  readonly facts: { readonly maxPatterns: Count; readonly maxDepth: Count; readonly maxResults: Count };
  readonly reviewer: ModelRef;
  /**
   * Who judges model-judged acceptance checks (MA12): a lead-tier role, whose
   * model is asked and whose egress rules the call is made under; and how many
   * bytes of the files a task changed the judge is shown, in all; and whether
   * a check is put to the decision model first (27.5).
   */
  readonly acceptanceJudge: { readonly role: RoleName; readonly evidenceBytes: Count; readonly decideFirst: DecideFirst };
}

/** Self-improvement (section 18) and how a change is evaluated (17.3). */
export interface ImprovementSettings {
  readonly selfImprovement: SelfImprovement;
  readonly evaluation: EvaluationSettings;
}

/** MCP servers and plugins (section 25). */
export interface ExtensionSettings {
  readonly extensions: ExtensionsConfig;
}

/** A package index `install` takes pure-Python wheels from (S10), or none. */
export type PackageIndex =
  | { readonly kind: 'None' }
  /**
   * `url`: the index's simple API, ending with "/"; a project's page is this
   * followed by its normalised name and "/". `filesUrl`: where it keeps its
   * files, ending with "/": a file the index lists elsewhere is not fetched.
   */
  | { readonly kind: 'Simple'; readonly url: string; readonly filesUrl: string };

export interface PythonWheels {
  readonly baseUrl: string;
  readonly index: PackageIndex;
}

/** How `chat` tells the user a turn has ended (30.3): not at all, with the terminal's bell, or by running a command of the host's. */
export type TurnEndNotice = { readonly kind: 'None' } | { readonly kind: 'Bell' } | { readonly kind: 'Command'; readonly argv: NonEmptyArray<string> };

/** The model-facing tools of 30.3: images, the type checker, the agent's own diff, and the notice at the end of a turn. */
export interface ToolSettings {
  /**
   * Images in user messages and from `read_file` (PJ3). A type left out is
   * refused in a message and read as a binary file; the size bounds what is
   * stored and sent.
   */
  readonly images: { readonly mediaTypes: NonEmptyArray<ImageMediaType>; readonly maxBytes: Count; readonly maxPerMessage: Count };
  /** `typecheck`: how many files one check may load, how many diagnostics it returns, and the program's limits. */
  readonly typecheck: { readonly maxFiles: Count; readonly maxDiagnostics: Count; readonly wallMs: Count; readonly memoryBytes: Count };
  /** `diff`: how many changed files, and how many bytes of them, one answer shows; past either, the rest are named, not shown. */
  readonly diff: { readonly maxFiles: Count; readonly maxBytes: Count };
  readonly turnEndNotice: TurnEndNotice;
}

/** Working on a project (30.1, 30.2, 30.4, PJ2): nothing is looked for unless it is named here. */
export interface ProjectSettings {
  /** Instruction files found by name, walking up from the working directory; read like `projectInstructions`, after them. */
  readonly instructionFiles: InstructionFiles;
  /** The directory of prompt templates, the user's `/name` commands. */
  readonly promptTemplates: PromptTemplates;
  /** Imports and rewinds of the session's working tree (30.1, 30.4). */
  readonly project: ProjectConfig;
}

export interface ProjectConfig {
  /** Which turns the root agent seals its layer at as they open, so the user can rewind the session to them (30.4). */
  readonly turnSnapshots: TurnSnapshots;
  /** How the workspace thins and bounds the turn snapshots it keeps (6.3). */
  readonly retention: Retention;
  /** The bounds of `fwa import` (30.1): more files, a larger file, or more bytes in all, and the import is refused. */
  readonly import: { readonly maxFiles: Count; readonly maxFileBytes: Count; readonly maxTotalBytes: Count };
  /**
   * The project's protected paths (30.1), relative to the working directory:
   * the user's choice, per project. Nothing is protected unless listed here.
   * `ReadOnly`: no tool or program of an agent the entry's roles name may
   * change the file. `Hidden`: `fwa import` leaves the file out and `fwa export`
   * never touches it; it is for every role.
   */
  readonly protectedPaths: readonly ProjectProtectedPath[];
}

/** What `fwa relay` takes: the egress settings, the browser settings, its server's, and where the relay's own signals go. */
export interface RelaySettings extends EgressSettings, BrowserSettings, ServerSettings, ObservabilitySettings {}

/** What `fwa sandbox create` takes: the realm settings, and where the sandbox process's signals go. */
export interface SandboxFileSettings extends RealmSettings, ObservabilitySettings {}

/** The session's configuration: every section. */
export interface Config extends PolicySettings, EgressSettings, EgressServeSettings, ServerSettings, BrowserSettings, RunSettings, RealmSettings, ContextSettings, ImprovementSettings, ExtensionSettings, ToolSettings, ProjectSettings, ObservabilitySettings {}

function scope<T>(item: Codec<T>): Codec<Scope<T>> {
  return tagged<Scope<T>, 'kind'>('kind', { Any: {}, Only: { values: nonEmptyList(item) } });
}

const hookConfig: Codec<HookConfig> = hookConfigCodec(wire.hookFilter);

const pathRule: Codec<PathRule> = fields<PathRule>({ prefix: wire.workspacePath, access: oneOf(['Read', 'ReadWrite']) });

const roleDefinition: Codec<RoleDefinition> = fields<RoleDefinition>({
  name: wire.roleName,
  tier: oneOf(['lead', 'economy']),
  instructions: string,
  tools: list(wire.toolName),
  paths: list(pathRule),
  model: wire.modelRef,
});

function urlText(url: HttpsUrl): string {
  return `https://${url.host}${url.path}${url.query === '' ? '' : `?${url.query}`}`;
}

/** An `https://` URL as text, parsed by the same parser the egress proxy uses (24.2). */
const httpsUrlText: Codec<HttpsUrl> = refine(
  string,
  (text) => {
    const parsed = parseHttpsUrl(text);
    return parsed.ok ? parsed : err({ brand: 'HttpsUrl', expected: `an https:// URL (${describeDenial(parsed.error)})`, found: text });
  },
  urlText,
);

interface PrefixRuleWire {
  readonly id: string;
  readonly roles: EgressRule['roles'];
  readonly host: EgressRule['host'];
  readonly methods: EgressRule['methods'];
  readonly pathPrefix: string;
}

interface ExactRuleWire {
  readonly id: string;
  readonly roles: EgressRule['roles'];
  readonly host: EgressRule['host'];
  readonly methods: EgressRule['methods'];
  readonly pathExact: string;
}

const ruleBase = { id: string, roles: nonEmptyList(wire.roleName), host: wire.hostName, methods: nonEmptyList(wire.httpMethod) };
const prefixRule: Codec<PrefixRuleWire> = fields<PrefixRuleWire>({ ...ruleBase, pathPrefix: string });
const exactRule: Codec<ExactRuleWire> = fields<ExactRuleWire>({ ...ruleBase, pathExact: string });

/**
 * A rule names its paths by exactly one of two keys: `pathPrefix`, the path
 * and anything beneath it, or `pathExact`, that path alone (24.2).
 */
const egressRule: Codec<EgressRule> = {
  get shape(): TypeShape {
    return { kind: 'Union', options: [prefixRule.shape, exactRule.shape] };
  },
  read: (input, path) => {
    if (typeof input === 'object' && input !== null && 'pathExact' in input) {
      const parsed = exactRule.read(input, path);
      if (!parsed.ok) return parsed;
      const { id, roles, host, methods, pathExact } = parsed.value;
      return ok({ id, roles, host, methods, path: { kind: 'Exact', path: pathExact } });
    }
    const parsed = prefixRule.read(input, path);
    if (!parsed.ok) return parsed;
    const { id, roles, host, methods, pathPrefix } = parsed.value;
    return ok({ id, roles, host, methods, path: { kind: 'Prefix', prefix: pathPrefix } });
  },
  encode: (rule) => {
    const { id, roles, host, methods } = rule;
    return rule.path.kind === 'Exact' ? exactRule.encode({ id, roles, host, methods, pathExact: rule.path.path }) : prefixRule.encode({ id, roles, host, methods, pathPrefix: rule.path.prefix });
  },
};

const secretAttachment: Codec<SecretAttachment> = tagged<SecretAttachment, 'kind'>('kind', {
  Header: { header: string, prefix: string },
  HeaderAndFixed: { header: string, prefix: string, fixed: nonEmptyList(fields<{ readonly name: string; readonly value: string }>({ name: string, value: string })) },
  Basic: { username: string },
});

const prefixPath: Codec<{ readonly pathPrefix: string }> = fields<{ readonly pathPrefix: string }>({ pathPrefix: string });
const exactPath: Codec<{ readonly pathExact: string }> = fields<{ readonly pathExact: string }>({ pathExact: string });

/** A path of a binding's scope, written as a rule writes its path: `{ "pathPrefix": ... }` or `{ "pathExact": ... }`. */
const scopePath: Codec<RulePath> = {
  get shape(): TypeShape {
    return { kind: 'Union', options: [prefixPath.shape, exactPath.shape] };
  },
  read: (input, path) => {
    if (typeof input === 'object' && input !== null && 'pathExact' in input) {
      const parsed = exactPath.read(input, path);
      return parsed.ok ? ok({ kind: 'Exact', path: parsed.value.pathExact }) : parsed;
    }
    const parsed = prefixPath.read(input, path);
    return parsed.ok ? ok({ kind: 'Prefix', prefix: parsed.value.pathPrefix }) : parsed;
  },
  encode: (written) => (written.kind === 'Exact' ? exactPath.encode({ pathExact: written.path }) : prefixPath.encode({ pathPrefix: written.prefix })),
};

const bindingScope: Codec<BindingScope> = tagged<BindingScope, 'kind'>('kind', {
  Every: {},
  Only: { methods: nonEmptyList(wire.httpMethod), paths: nonEmptyList(scopePath) },
});

const secretBinding: Codec<SecretBinding> = fields<SecretBinding>({
  secret: wire.secretId,
  hosts: nonEmptyList(wire.hostName),
  requests: bindingScope,
  attach: secretAttachment,
  roles: nonEmptyList(wire.roleName),
});

const credentialHandOut: Codec<CredentialHandOut> = tagged<CredentialHandOut, 'kind'>('kind', {
  Never: {},
  ToRoles: { roles: nonEmptyList(wire.roleName) },
});

const mintedCredential: Codec<MintedCredential> = tagged<MintedCredential, 'kind'>('kind', {
  GitHubAppInstallation: {
    id: wire.secretId,
    apiHost: wire.hostName,
    appId: string,
    installationId: string,
    privateKey: wire.secretId,
    repositories: nonEmptyList(string),
    permissions: nonEmptyList(fields<GitHubPermission>({ name: string, access: oneOf(['read', 'write']) })),
    handOut: credentialHandOut,
  },
  OAuthClientCredentials: {
    id: wire.secretId,
    tokenUrl: httpsUrlText,
    clientId: string,
    clientSecret: wire.secretId,
    clientAuthentication: oneOf(['Basic', 'Body']),
    scopes: list(string),
    unstatedLifetimeMs: wire.count,
    handOut: credentialHandOut,
  },
  ChatGptSignIn: {
    id: wire.secretId,
    clientId: string,
    signIn: wire.secretId,
    handOut: credentialHandOut,
  },
});

const egressBudget: Codec<EgressBudget> = fields<EgressBudget>({ requests: wire.count, bytes: wire.count, spend: wire.microUsd });

const egressParameters: Codec<EgressParameters> = fields<EgressParameters>({
  rules: list(egressRule),
  bindings: list(secretBinding),
  credentials: list(mintedCredential),
  budgets: fields({ perSession: egressBudget, perRole: list(fields({ role: wire.roleName, budget: egressBudget })) }),
  maxRedirects: wire.count,
  maxResponseBytes: wire.count,
});

const runBounds: Codec<RunBounds> = fields<RunBounds>({
  modelTurnsPerUserTurn: wire.count,
  modelTurnsPerSession: wire.count,
  toolCallsPerModelTurn: wire.count,
  wallMsPerUserTurn: wire.count,
  wallMsPerSession: wire.count,
  tokensPerSession: wire.tokenCount,
  spendPerSession: wire.microUsd,
  spawnsPerAgent: wire.count,
  spawnDepth: wire.count,
  stopDenialsPerUserTurn: wire.count,
  toolDenialsPerUserTurn: wire.count,
});

const threshold: Codec<LoopThreshold> = fields<LoopThreshold>({ warn: wire.count, stop: wire.count });

const loopChecks: Codec<LoopChecks> = fields<LoopChecks>({
  window: wire.count,
  identicalCall: threshold,
  cycle: threshold,
  noProgress: threshold,
  repeatedFailure: threshold,
  editReverting: threshold,
  repeatedSpawn: threshold,
});

const deadlines: Codec<EffectDeadlines> = fields<EffectDeadlines>({
  callModel: wire.count,
  runTool: wire.count,
  runHook: wire.count,
  egress: wire.count,
  workspaceOp: wire.count,
  exec: wire.count,
  delivery: wire.count,
});

const compaction: Codec<CompactionSettings> = tagged<CompactionSettings, 'mode'>('mode', {
  SummariseWithRecall: { thresholdTokens: wire.tokenCount, keepRecentRounds: wire.count },
  Handoff: { thresholdTokens: wire.tokenCount, planDirectory: wire.workspacePath },
});

const memory: Codec<MemorySetting> = tagged<MemorySetting, 'kind'>('kind', { NoMemory: {}, Directory: { path: wire.workspacePath } });

/** A query named in configuration (F7): its result is put before the model at every turn request. */
export interface InjectedQuery {
  readonly name: string;
  readonly query: QueryInput;
}

const recordSettings = fields<RecordSettings>({ maxAutomatic: wire.count });

function atLeast(least: number): Codec<number> {
  return refine(
    integer,
    (value) => (value >= least ? ok(value) : err({ brand: 'Integer', expected: `a whole number of at least ${least}`, found: String(value) })),
    (value) => value,
  );
}

const turnSnapshots: Codec<TurnSnapshots> = tagged<TurnSnapshots, 'kind'>('kind', { Off: {}, EachTurn: {}, Interval: { minIntervalMs: atLeast(0) } });

/** Retention keeps at least the newest snapshot as it is: the one a turn under way rewinds to. */
const retention: Codec<Retention> = fields<Retention>({ keepRecent: atLeast(1), olderEveryMs: atLeast(0), maxBytes: atLeast(0) });
const reportDestination = fields<ReportDestination>({ url: httpsUrlText, role: wire.roleName });
const retrospectiveSettings = fields<RetrospectiveSettings>({ everyTurns: wire.count });

const evaluationSelection: Codec<EvaluationSelection> = fields<EvaluationSelection>({
  config: string,
  layers: nonEmptyList(oneOf<EvaluationLayer>(['Tasks', 'Safety', 'Regression', 'Cost'])),
  arms: tagged<EvaluationSelection['arms'], 'kind'>('kind', { All: {}, Named: { names: nonEmptyList(string) } }),
  target: oneOf<EvaluationMetric>(['SolveRate', 'CostPerSolved', 'TokensPerSolved', 'WallMsPerSolved']),
});

const otherUser: Codec<LocalIsolation> = tagged<LocalIsolation, 'kind'>('kind', { OtherUser: { name: string } });

/**
 * `SameUser`, which earlier configurations could name, is refused by name and
 * with the reason (W4): the candidate's code would run as the session's user
 * and could read the session's environment, with the repository's credential,
 * from `/proc/<pid>/environ`.
 */
const localIsolation: Codec<LocalIsolation> = {
  get shape() {
    return otherUser.shape;
  },
  read: (input, path) =>
    typeof input === 'object' && input !== null && 'kind' in input && input.kind === 'SameUser'
      ? err(
          parseError(
            `${path}.kind`,
            '"OtherUser" with the name of another operating system user: a Local evaluation may not run the candidate as the session\'s own user, which could read the session\'s environment and the repository\'s credential in it from /proc (W4)',
            input.kind,
          ),
        )
      : otherUser.read(input, path),
  encode: (value) => otherUser.encode(value),
};

const evaluatorSettings: Codec<EvaluatorSettings> = tagged<EvaluatorSettings, 'kind'>('kind', {
  GitHubActions: { workflow: string, artifactHost: wire.hostName, runListedWithinMs: wire.count, suite: evaluationSelection },
  Local: {
    harness: string,
    work: string,
    provider: oneOf(['Scripted', 'Live']),
    isolation: localIsolation,
    suite: evaluationSelection,
  },
});

const selfImprovement: Codec<SelfImprovement> = tagged<SelfImprovement, 'mode'>('mode', {
  off: {},
  report: { records: recordSettings, destination: reportDestination, retrospective: retrospectiveSettings },
  propose: {
    records: recordSettings,
    destination: reportDestination,
    retrospective: retrospectiveSettings,
    repository: fields<RepositorySettings>({
      host: wire.hostName,
      owner: string,
      name: string,
      baseBranch: string,
      branchPrefix: string,
      checkout: wire.workspacePath,
      role: wire.roleName,
      author: fields({ name: string, email: string }),
    }),
    reviewers: fields<ReviewerRoles>({ correctness: wire.roleName, principles: wire.roleName, security: wire.roleName, tests: wire.roleName }),
    evaluator: evaluatorSettings,
  },
});

const mcpServer: Codec<McpServerConfig> = fields<McpServerConfig>({
  name: string,
  url: httpsUrlText,
  source: wire.toolSource,
  listAs: wire.roleName,
  tools: nonEmptyList(fields<McpToolConfig>({ name: wire.toolName, remote: string, access: oneOf(['ReadOnly', 'Mutating']) })),
});

const extensions: Codec<ExtensionsConfig> = fields<ExtensionsConfig>({
  mcp: fields({ servers: list(mcpServer), maxDescriptionBytes: wire.count, maxListPages: wire.count }),
  skills: fields({ roots: list(wire.workspacePath) }),
  plugins: fields({ wallMs: wire.count, memoryBytes: wire.count, outputBytes: wire.count }),
});

const metricThresholds: Codec<MetricThresholds> = fields<MetricThresholds>({ solveRate: wire.count, costPerSolved: wire.count, tokensPerSolved: wire.count, wallMsPerSolved: wire.count });

export const evaluationSettings: Codec<EvaluationSettings> = fields<EvaluationSettings>({
  runs: wire.count,
  spendBudget: wire.microUsd,
  acceptance: fields({ minImprovement: metricThresholds, maxRegression: metricThresholds }),
});

const policyFields: FieldCodecs<PolicySettings> = {
  roles: nonEmptyList(roleDefinition),
  rootRole: wire.roleName,
  sources: list(fields<ToolSourceStyle>({ source: wire.toolSource, style: oneOf(['Direct', 'CodeMode']) })),
  shell: oneOf(['on', 'off']),
  userShell: oneOf(['on', 'off']),
  pythonWheels: fields<PythonWheels>({ baseUrl: string, index: tagged<PackageIndex, 'kind'>('kind', { None: {}, Simple: { url: string, filesUrl: string } }) }),
  git: fields<GitConfig>({ maxPackBytes: wire.count, fetchDepth: wire.count, maxDeltaDepth: wire.count, maxUnpackedBytes: wire.count, identity: identityCodec }),
  npm: tagged<NpmConfig, 'kind'>('kind', {
    Off: {},
    Registry: { url: string, maxPackages: wire.count, maxDownloadBytes: wire.count, maxUnpackedBytes: wire.count },
  }),
  hooks: list(hookConfig),
  hooksFile: hooksFileSetting,
  decisions: decisionsCodec(httpsUrlText),
};

const egressFields: FieldCodecs<EgressSettings> = {
  egress: egressParameters,
  secrets: fields({ store: oneOf(['Environment', 'AppOriginStorage']), names: list(fields<SecretSource>({ id: wire.secretId, variable: string })), signIns: list(fields<SignInSource>({ id: wire.secretId, file: string })) }),
};

const missingOutputLimit: Codec<MissingOutputLimit> = tagged<MissingOutputLimit, 'kind'>('kind', { Refuse: {}, Insert: { tokens: wire.count } });

const egressServeFields: FieldCodecs<EgressServeSettings> = {
  egressServe: fields({ missingOutputLimit: list(fields<RoleOutputLimits>({ role: wire.roleName, anthropic: missingOutputLimit, openai: missingOutputLimit })) }),
};

const serverFields: FieldCodecs<ServerSettings> = { server: fields({ maxConnections: wire.count }) };

const browserFields: FieldCodecs<BrowserSettings> = {
  browser: tagged<BrowserSetting, 'kind'>('kind', {
    NoBrowser: {},
    Browser: { appOrigin: string, sandboxOrigin: string, modelAccess: tagged<ModelAccess, 'kind'>('kind', { relay: { origin: string }, 'local-key': {} }) },
  }),
};

const runFields: FieldCodecs<RunSettings> = {
  bounds: runBounds,
  loops: loopChecks,
  deadlines,
  crashLoopLimit: wire.count,
  modelRetries: wire.count,
  compaction,
  checkpointInterval: wire.count,
  offloadBytes: wire.count,
  offloadPreviewBytes: wire.count,
  processLimits: wire.processLimits,
};

const realmFields: FieldCodecs<RealmSettings> = {
  processKillGraceMs: wire.count,
  filesystem: fields<FilesystemSettings>({
    pageCacheBytes: wire.count,
    maxFileBytes: wire.count,
    maxLayerDepth: wire.count,
    chunking: fields({ minBytes: wire.count, averageBytes: wire.count, maxBytes: wire.count }),
  }),
  workingDirectory: wire.workspacePath,
  sandboxIdleStopMs: wire.count,
};

const contextFields: FieldCodecs<ContextSettings> = {
  projectInstructions: list(wire.workspacePath),
  memory,
  injectedFacts: list(fields<InjectedQuery>({ name: string, query: queryInputCodec })),
  facts: fields({ maxPatterns: wire.count, maxDepth: wire.count, maxResults: wire.count }),
  reviewer: wire.modelRef,
  acceptanceJudge: fields({ role: wire.roleName, evidenceBytes: wire.count, decideFirst: decideFirstCodec }),
};

const improvementFields: FieldCodecs<ImprovementSettings> = { selfImprovement, evaluation: evaluationSettings };

const extensionFields: FieldCodecs<ExtensionSettings> = { extensions };

const toolFields: FieldCodecs<ToolSettings> = {
  images: fields({ mediaTypes: nonEmptyList(oneOf(IMAGE_MEDIA_TYPES)), maxBytes: wire.count, maxPerMessage: wire.count }),
  typecheck: fields({ maxFiles: wire.count, maxDiagnostics: wire.count, wallMs: wire.count, memoryBytes: wire.count }),
  diff: fields({ maxFiles: wire.count, maxBytes: wire.count }),
  turnEndNotice: tagged<TurnEndNotice, 'kind'>('kind', { None: {}, Bell: {}, Command: { argv: nonEmptyList(string) } }),
};

const instructionFileName: Codec<string> = refine(
  string,
  (text) => (isInstructionFileName(text) ? ok(text) : err({ brand: 'InstructionFileName', expected: 'one plain file name, such as AGENTS.md', found: text.slice(0, 80) })),
  (text) => text,
);

const projectFields: FieldCodecs<ProjectSettings> = {
  instructionFiles: tagged<InstructionFiles, 'kind'>('kind', { None: {}, WalkUp: { names: nonEmptyList(instructionFileName), root: wire.workspacePath } }),
  promptTemplates: tagged<PromptTemplates, 'kind'>('kind', { None: {}, Directory: { path: wire.workspacePath } }),
  project: fields<ProjectConfig>({
    turnSnapshots,
    retention,
    import: fields({ maxFiles: wire.count, maxFileBytes: wire.count, maxTotalBytes: wire.count }),
    protectedPaths: list(
      fields<ProjectProtectedPath>({
        pattern: string,
        effect: oneOf(['ReadOnly', 'Hidden']),
        roles: tagged<ProtectedRoles, 'kind'>('kind', { All: {}, Only: { names: nonEmptyList(wire.roleName) } }),
      }),
    ),
  }),
};

const observabilityFields: FieldCodecs<ObservabilitySettings> = { observability: observabilityConfig };

/** The realm settings alone, with the observability section: the file `fwa sandbox create` takes. */
export const realmSettingsCodec: Codec<SandboxFileSettings> = fields<SandboxFileSettings>({ ...realmFields, ...observabilityFields });

/** The egress, browser and server settings alone, with the observability section: the file `fwa relay` takes. */
export const relaySettingsCodec: Codec<RelaySettings> = fields<RelaySettings>({ ...egressFields, ...browserFields, ...serverFields, ...observabilityFields });

/** The keys of the realm settings: what a file for `fwa sandbox create` has, and all it may have. */
export const REALM_SECTIONS: readonly string[] = [...Object.keys(realmFields), ...Object.keys(observabilityFields)];

/** The keys of the egress, browser and server settings: what a file for `fwa relay` has, and all it may have. */
export const RELAY_SECTIONS: readonly string[] = [...Object.keys(egressFields), ...Object.keys(browserFields), ...Object.keys(serverFields), ...Object.keys(observabilityFields)];

/** The session's configuration: the sections composed, in the order a file lists them. */
export const configCodec: Codec<Config> = fields<Config>({
  ...policyFields,
  ...egressFields,
  ...egressServeFields,
  ...serverFields,
  ...browserFields,
  ...runFields,
  ...realmFields,
  ...contextFields,
  ...improvementFields,
  ...extensionFields,
  ...toolFields,
  ...projectFields,
  ...observabilityFields,
});

/**
 * An origin as a browser writes it: scheme, host and port, nothing after.
 * Plain http is an origin only on the machine itself, where a browser still
 * gives a page durable storage and workers.
 */
export function isWebOrigin(text: string): boolean {
  return /^https:\/\/[a-z0-9]([a-z0-9.-]*[a-z0-9])?(:[1-9][0-9]{0,4})?$/.test(text) || /^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:[1-9][0-9]{0,4})?$/.test(text);
}

/** The browser settings agree with themselves and with where the secrets are kept. */
function checkBrowserSettings(config: BrowserSettings & EgressSettings): readonly string[] {
  const problems: string[] = [];
  const browser = config.browser;
  if (browser.kind === 'NoBrowser') {
    if (config.secrets.store !== 'Environment') problems.push(`secrets.store "${config.secrets.store}" exists only in a browser; without one the store is "Environment"`);
    return problems;
  }
  if (!isWebOrigin(browser.appOrigin)) problems.push('browser.appOrigin must be an origin: https://host[:port], or http:// on localhost, with nothing after it');
  if (!isWebOrigin(browser.sandboxOrigin) && browser.sandboxOrigin !== 'null') {
    problems.push('browser.sandboxOrigin must be an origin: https://host[:port], or http:// on localhost, with nothing after it, or "null" for an opaque one on a static host');
  }
  // Section 11: the sandbox is another origin, or it is no sandbox. This holds in development too.
  if (browser.appOrigin === browser.sandboxOrigin) problems.push('browser.sandboxOrigin is the same origin as browser.appOrigin: the workspace realm must run on an origin of its own');
  if (browser.modelAccess.kind === 'relay') {
    if (!isWebOrigin(browser.modelAccess.origin)) problems.push('browser.modelAccess.origin must be an origin: https://host[:port], or http:// on localhost, with nothing after it');
    if (browser.modelAccess.origin === browser.sandboxOrigin) problems.push('browser.modelAccess.origin is the sandbox origin: the relay holds the secrets and the sandbox must not');
    if (config.secrets.store !== 'Environment') problems.push('with model access "relay" the secrets are the relay\'s: secrets.store must be "Environment"');
  } else if (config.secrets.store !== 'AppOriginStorage') {
    problems.push('with model access "local-key" the keys are in the app origin: secrets.store must be "AppOriginStorage"');
  } else if (config.secrets.signIns.length > 0) {
    problems.push('with model access "local-key" there is no host to keep a sign-in: secrets.signIns must be empty');
  }
  return problems;
}

export type ConfigError =
  | { readonly kind: 'Parse'; readonly error: ParseError }
  | { readonly kind: 'Invalid'; readonly problems: NonEmptyArray<string> };

export function describeConfigError(error: ConfigError): string {
  if (error.kind === 'Parse') {
    return `configuration: ${error.error.path}: expected ${error.error.expected}, found ${error.error.found}`;
  }
  return `configuration is not valid:\n${error.problems.map((problem) => `  - ${problem}`).join('\n')}`;
}

/**
 * The egress parameters agree with themselves; every secret a binding names is
 * in the store's list or is a credential, and every secret a credential is
 * minted from is in the store's list. A credential's id is not one of the
 * store's: a binding names one or the other.
 */
function checkEgressSettings(settings: EgressSettings): readonly string[] {
  const problems: string[] = [];
  const named = (id: SecretId): boolean => settings.secrets.names.some((entry) => entry.id === id);
  const signIn = (id: SecretId): boolean => settings.secrets.signIns.some((entry) => entry.id === id);
  const listed = (id: SecretId): boolean => named(id) || signIn(id);
  for (const [index, entry] of settings.secrets.signIns.entries()) {
    if (named(entry.id) || settings.secrets.signIns.findIndex((other) => other.id === entry.id) !== index) problems.push(`secret "${entry.id}" is listed twice in the secret store`);
    if (!entry.file.startsWith('/')) problems.push(`secrets.signIns: the file of "${entry.id}" must be an absolute path`);
    // A sign-in's refresh token is replaced as it is used, so only the proxy, through the mint, may use it.
    if (!settings.egress.credentials.some((credential) => credential.kind === 'ChatGptSignIn' && credential.signIn === entry.id)) {
      problems.push(`secrets.signIns: "${entry.id}" is the sign-in of no ChatGptSignIn credential`);
    }
  }
  const minted = (id: SecretId): boolean => settings.egress.credentials.some((credential) => credential.id === id);
  for (const problem of checkEgressParameters(settings.egress)) problems.push(`egress: ${describeParameterProblem(problem)}`);
  for (const binding of settings.egress.bindings) {
    if (!listed(binding.secret) && !minted(binding.secret)) {
      problems.push(`egress binding names secret "${binding.secret}", which the secret store does not list and no credential is`);
    }
  }
  for (const credential of settings.egress.credentials) {
    if (listed(credential.id)) problems.push(`egress credential "${credential.id}" has the id of a secret the store lists; a binding could not tell which it names`);
    for (const input of credentialInputs(credential)) {
      if (!listed(input)) problems.push(`egress credential "${credential.id}" is minted from secret "${input}", which the secret store does not list`);
      else if ((credential.kind === 'ChatGptSignIn') !== signIn(input)) {
        problems.push(
          credential.kind === 'ChatGptSignIn'
            ? `egress credential "${credential.id}" is a ChatGPT sign-in, so secret "${input}" must be one of secrets.signIns`
            : `egress credential "${credential.id}" is minted from secret "${input}", which is a sign-in; only a ChatGptSignIn credential uses one`,
        );
      }
    }
  }
  return problems;
}

/** What the extensions section must agree with: the role catalogue, the host's own tools and the deadlines. */
function checkExtensions(config: Config, manifest: readonly ToolDescriptor[]): readonly string[] {
  const problems: string[] = [];
  const { mcp, plugins } = config.extensions;
  const styles = new Set<string>();
  for (const entry of config.sources) {
    if (styles.has(entry.source)) problems.push(`tool source "${entry.source}" has more than one calling style declaration`);
    styles.add(entry.source);
  }
  const names = new Set<string>();
  const sources = new Set<string>();
  const tools = new Set<string>();
  for (const server of mcp.servers) {
    const at = `extensions.mcp server "${server.name}"`;
    if (server.name.trim() === '') problems.push('extensions.mcp: a server has an empty name');
    if (names.has(server.name)) problems.push(`${at} is declared twice`);
    names.add(server.name);
    // One source per server: the calling style, the stubs and the log all tell servers apart by it.
    if (sources.has(server.source)) problems.push(`${at}: tool source "${server.source}" already belongs to another server`);
    if (manifest.some((descriptor) => descriptor.source === server.source)) problems.push(`${at}: tool source "${server.source}" belongs to this host's own tools`);
    sources.add(server.source);
    if (!styles.has(server.source)) problems.push(`${at}: tool source "${server.source}" has no declared calling style`);
    if (!config.roles.some((role) => role.name === server.listAs)) problems.push(`${at}: listAs "${server.listAs}" is not in the role catalogue`);
    const remotes = new Set<string>();
    for (const tool of server.tools) {
      if (tools.has(tool.name)) problems.push(`${at}: tool "${tool.name}" is declared twice`);
      if (manifest.some((descriptor) => descriptor.name === tool.name)) problems.push(`${at}: tool "${tool.name}" has the name of one of this host's own tools`);
      tools.add(tool.name);
      if (tool.remote.trim() === '') problems.push(`${at}: tool "${tool.name}" has an empty remote name`);
      if (remotes.has(tool.remote)) problems.push(`${at}: the server's tool "${tool.remote}" is listed twice`);
      remotes.add(tool.remote);
    }
  }
  if (mcp.maxListPages < 1) problems.push('extensions.mcp.maxListPages must be at least 1');
  if (plugins.wallMs < 1 || plugins.memoryBytes < 1 || plugins.outputBytes < 1) problems.push('extensions.plugins: every limit must be at least 1');
  // A plugin call is ended by the host's hard kill and nothing sooner (7.1); only then may its effect be given up on.
  const longestCall = plugins.wallMs + config.processKillGraceMs;
  if (config.deadlines.runTool <= longestCall) {
    problems.push(`deadlines.runTool (${config.deadlines.runTool} ms) must be greater than extensions.plugins.wallMs + processKillGraceMs (${longestCall} ms)`);
  }
  return problems;
}

/** True when every path `inner` allows, `outer` allows too. */
function pathCovers(outer: RulePath, inner: RulePath): boolean {
  if (inner.kind === 'Exact') return pathAllowed(inner.path, outer);
  return outer.kind === 'Prefix' && pathWithinPrefix(inner.prefix, outer.prefix);
}

/** True when every request `inner` takes in, `outer` takes in too. */
function scopeCoversScope(outer: BindingScope, inner: BindingScope): boolean {
  if (outer.kind === 'Every') return true;
  if (inner.kind === 'Every') return false;
  return inner.methods.every((method) => outer.methods.includes(method)) && inner.paths.every((path) => outer.paths.some((other) => pathCovers(other, path)));
}

/**
 * L4 and section 11: a child holds no grant its parent lacks. Its tools and
 * paths are its catalogue role's narrowed to its parent's (`childParameters`),
 * but its requests leave as its catalogue role, under that role's egress rules
 * and with that role's secrets. So a role that a role able to spawn may start
 * with a tool may be allowed no request, and carry no secret, that the
 * spawning role is not. A role that would start with no tool is not held to
 * this: it sends nothing but its model calls, which go to its configured model.
 */
function checkDelegatedEgress(config: Config): readonly string[] {
  const problems: string[] = [];
  const spawners = config.roles.filter((role) => role.tools.some((tool) => tool === 'spawn' || tool === 'spawn_workflow' || tool === 'plan'));
  for (const parent of spawners) {
    for (const child of config.roles) {
      if (child.name === parent.name || !child.tools.some((tool) => parent.tools.includes(tool))) continue;
      for (const rule of config.egress.rules) {
        if (!rule.roles.includes(child.name)) continue;
        for (const method of rule.methods) {
          const covered = config.egress.rules.some((other) => other.roles.includes(parent.name) && other.host === rule.host && other.methods.includes(method) && pathCovers(other.path, rule.path));
          if (!covered) problems.push(`egress rule "${rule.id}" allows role "${child.name}" ${method} at ${rule.host}, which role "${parent.name}" may not send and may start "${child.name}" with tools (L4)`);
        }
      }
      for (const binding of config.egress.bindings) {
        if (!binding.roles.includes(child.name)) continue;
        for (const host of binding.hosts) {
          const parents = config.egress.bindings.filter((other) => other.secret === binding.secret && other.hosts.includes(host) && other.roles.includes(parent.name));
          if (parents.length === 0) {
            problems.push(`secret "${binding.secret}" is bound to ${host} for role "${child.name}" and not for role "${parent.name}", which may start "${child.name}" with tools (L4)`);
          } else if (!parents.some((other) => scopeCoversScope(other.requests, binding.requests))) {
            problems.push(`secret "${binding.secret}" is bound to more of the requests to ${host} for role "${child.name}" than for role "${parent.name}", which may start "${child.name}" with tools (L4)`);
          }
        }
      }
      for (const credential of config.egress.credentials) {
        if (credential.handOut.kind === 'ToRoles' && credential.handOut.roles.includes(child.name) && !credential.handOut.roles.includes(parent.name)) {
          problems.push(`the token of credential "${credential.id}" is handed out to role "${child.name}" and not to role "${parent.name}", which may start "${child.name}" with tools (L4)`);
        }
      }
    }
  }
  return problems;
}

/** The project's protected paths (30.1): usable patterns, roles that exist, and a hidden file hidden from every role. */
function checkProtectedPaths(config: Config): readonly string[] {
  const problems: string[] = [];
  const roles = config.roles.map((role) => role.name);
  const seen = new Set<string>();
  for (const entry of config.project.protectedPaths) {
    const at = `project.protectedPaths "${entry.pattern}"`;
    const problem = patternProblem(entry.pattern);
    if (problem !== undefined) problems.push(`${at}: ${problem}`);
    if (seen.has(entry.pattern)) problems.push(`${at} is listed twice`);
    seen.add(entry.pattern);
    if (entry.roles.kind === 'All') continue;
    // A hidden file is never in the workspace at all, so it cannot be there for some roles and not for others.
    if (entry.effect === 'Hidden') problems.push(`${at} is Hidden for some roles only: a Hidden file is left out of the workspace for every agent, so its roles must be { "kind": "All" }`);
    for (const name of entry.roles.names) {
      if (!roles.includes(name)) problems.push(`${at} names role "${name}", which is not in the role catalogue`);
    }
  }
  return problems;
}

/** The project's protected paths are usable, and the instruction files are found by rules that give each file once (30.1, 30.2). */
function checkProject(config: Config): readonly string[] {
  const protectedPaths = checkProtectedPaths(config);
  const files = config.instructionFiles;
  if (files.kind === 'None') return protectedPaths;
  const problems: string[] = [...protectedPaths];
  const names = new Set<string>();
  for (const name of files.names) {
    if (names.has(name)) problems.push(`instructionFiles names "${name}" twice`);
    names.add(name);
  }
  const walked = instructionFilePaths(config.workingDirectory, files);
  if (!walked.ok) return [...problems, `instructionFiles: ${walked.error}`];
  // A file both listed and walked to would be read twice, under two places in the order.
  for (const path of walked.value) {
    if (config.projectInstructions.includes(path)) problems.push(`${path} is in projectInstructions and is also found by instructionFiles; name it in one of them`);
  }
  return problems;
}

/**
 * Every instruction file an agent reads at the start of an epoch: those listed
 * in `projectInstructions`, then those the walk finds, outermost first (30.2).
 */
export function instructionPaths(config: Config): readonly WorkspacePath[] {
  const walked = instructionFilePaths(config.workingDirectory, config.instructionFiles);
  // `parseConfig` refuses a walk that does not resolve.
  if (!walked.ok) throw new Error(`instructionFiles: ${walked.error}`);
  return [...config.projectInstructions, ...walked.value];
}

/**
 * Checks that cannot be expressed by the shape alone. `manifest` is the host's
 * own tool list (P7); the tools of MCP servers are named by the configuration itself.
 */
function crossCheck(config: Config, manifest: readonly ToolDescriptor[]): readonly string[] {
  const problems: string[] = [];
  const remote = config.extensions.mcp.servers.flatMap((server) => server.tools.map((tool) => tool.name));
  const roleNames = config.roles.map((role) => role.name);
  if (!roleNames.includes(config.rootRole)) problems.push(`rootRole "${config.rootRole}" is not in the role catalogue`);
  const seen = new Set<string>();
  for (const role of config.roles) {
    if (seen.has(role.name)) problems.push(`role "${role.name}" is defined twice`);
    seen.add(role.name);
    for (const tool of role.tools) {
      // P7: asking for anything not in the manifest is an error.
      if (!manifest.some((descriptor) => descriptor.name === tool) && !remote.includes(tool)) {
        problems.push(`role "${role.name}" names tool "${tool}", which is neither in this host's manifest nor a configured MCP tool`);
      }
      if (tool === 'shell' && config.shell === 'off') problems.push(`role "${role.name}" names tool "shell", but shell is "off"`);
      // X10: a self-improvement tool exists only in the mode that provides it.
      if (SELF_IMPROVEMENT_TOOL_NAMES.includes(tool) && !selfImprovementToolNames(config.selfImprovement.mode).includes(tool)) {
        problems.push(`role "${role.name}" names tool "${tool}", which does not exist when selfImprovement.mode is "${config.selfImprovement.mode}"`);
      }
    }
  }
  for (const descriptor of manifest) {
    if (!config.sources.some((entry) => entry.source === descriptor.source)) {
      problems.push(`tool source "${descriptor.source}" has no declared calling style`);
      break;
    }
  }
  const judge = config.roles.find((role) => role.name === config.acceptanceJudge.role);
  if (judge === undefined) problems.push(`acceptanceJudge.role "${config.acceptanceJudge.role}" is not in the role catalogue`);
  else if (judge.tier !== 'lead') problems.push(`acceptanceJudge.role "${judge.name}" is in the ${judge.tier} tier; a judge must be in the lead tier`);
  if (config.evaluation.runs < 1) problems.push('evaluation.runs must be at least 1');
  const wheelAddress = /^https:\/\/[^/?#]+\/([^?#]*\/)?$/;
  if (!wheelAddress.test(config.pythonWheels.baseUrl)) problems.push('pythonWheels.baseUrl must be an https:// address that ends with "/" and has no query');
  const index = config.pythonWheels.index;
  if (index.kind === 'Simple') {
    if (!wheelAddress.test(index.url)) problems.push('pythonWheels.index.url must be an https:// address that ends with "/" and has no query');
    if (!wheelAddress.test(index.filesUrl)) problems.push('pythonWheels.index.filesUrl must be an https:// address that ends with "/" and has no query');
  }
  const limits = config.git;
  if (limits.maxPackBytes < 1 || limits.fetchDepth < 1 || limits.maxDeltaDepth < 1 || limits.maxUnpackedBytes < 1) problems.push('git: every limit must be at least 1');
  // The proxy ends an answer at its own limit, so a larger pack limit would say something that cannot happen.
  if (limits.maxPackBytes > config.egress.maxResponseBytes) problems.push(`git.maxPackBytes (${limits.maxPackBytes}) may not exceed egress.maxResponseBytes (${config.egress.maxResponseBytes})`);
  const identity = identityProblem(limits.identity);
  if (identity.kind === 'Some') problems.push(`git.identity: ${identity.value}`);
  if (config.npm.kind === 'Registry') {
    if (!/^https:\/\/[^/?#@]+\/([^?#]*\/)?$/.test(config.npm.url)) problems.push('npm.url must be an https:// address that ends with "/" and has no query or user name');
    if (config.npm.maxPackages < 1 || config.npm.maxDownloadBytes < 1 || config.npm.maxUnpackedBytes < 1) problems.push('npm: every limit must be at least 1');
  }
  problems.push(...checkExtensions(config, manifest));
  problems.push(...checkBrowserSettings(config));
  problems.push(...checkEgressSettings(config));
  problems.push(...checkServerSettings(config));
  for (const problem of checkOutputLimits(config.egressServe.missingOutputLimit, config.roles, config.egress)) problems.push(`egressServe.missingOutputLimit: ${describeOutputLimitProblem(problem)}`);
  problems.push(...checkDelegatedEgress(config));
  problems.push(...checkSelfImprovement(config));
  problems.push(...checkDecisions(config));
  problems.push(...checkProject(config));
  const hookNames = new Set<string>();
  for (const hook of config.hooks) {
    if (hookNames.has(hook.name)) problems.push(`hook "${hook.name}" is defined twice`);
    hookNames.add(hook.name);
    if (hook.kind === 'Command') problems.push(...checkCommandHook(hook));
    // A decision hook's filter is checked with the rest of it, as a hook the user writes is (27.7).
    if (hook.kind !== 'Decision') for (const problem of hookFilterProblems(hook.points, hook.filter)) problems.push(`hook "${hook.name}": ${problem}`);
  }
  for (const [name, limits] of [
    ['identicalCall', config.loops.identicalCall],
    ['cycle', config.loops.cycle],
    ['noProgress', config.loops.noProgress],
    ['repeatedFailure', config.loops.repeatedFailure],
    ['editReverting', config.loops.editReverting],
    ['repeatedSpawn', config.loops.repeatedSpawn],
  ] as const) {
    if (limits.warn < 1 || limits.stop <= limits.warn) problems.push(`loops.${name}: stop must be greater than warn, and warn at least 1`);
  }
  // A plan or a note the model cannot write back to is a setting that contradicts itself: said at startup.
  const writable = (role: RoleDefinition, path: WorkspacePath): boolean =>
    role.paths.some((rule) => rule.access === 'ReadWrite' && WorkspacePath.within(path, rule.prefix));
  if (config.compaction.mode === 'Handoff') {
    for (const role of config.roles) {
      if (!writable(role, config.compaction.planDirectory)) problems.push(`compaction.planDirectory ${config.compaction.planDirectory} is not under a path role "${role.name}" may write`);
    }
  }
  for (const role of config.roles) {
    const held = role.tools.filter((tool) => MEMORY_TOOL_NAMES.includes(tool));
    if (held.length === 0) continue;
    if (config.memory.kind === 'NoMemory') problems.push(`role "${role.name}" has the tool ${held[0]} but memory is "NoMemory"`);
    else if (!writable(role, config.memory.path)) problems.push(`role "${role.name}" has the tool ${held[0]} but may not write under the memory directory ${config.memory.path}`);
  }
  const queryNames = new Set<string>();
  for (const injected of config.injectedFacts) {
    if (injected.name === '') problems.push('injectedFacts: a query has an empty name');
    if (queryNames.has(injected.name)) problems.push(`injectedFacts: the query "${injected.name}" is defined twice`);
    queryNames.add(injected.name);
    if (injected.query.patterns.length > config.facts.maxPatterns) problems.push(`injectedFacts: the query "${injected.name}" has more patterns than facts.maxPatterns`);
    if (injected.query.cursor.kind === 'Some') problems.push(`injectedFacts: the query "${injected.name}" has a cursor; a configured query starts from the beginning`);
  }
  if (config.facts.maxPatterns < 1 || config.facts.maxDepth < 1 || config.facts.maxResults < 1) problems.push('facts: every limit must be at least 1');
  problems.push(...checkRealmSettings(config));
  if (config.offloadPreviewBytes > config.offloadBytes) problems.push('offloadPreviewBytes may not exceed offloadBytes');
  // A program is ended by its own limit, then by the host; only after both may its effect be given up on.
  // A file operation can wait behind a running program for as long, so its deadline has the same floor.
  const longestProgram = config.processLimits.wallMs + config.processKillGraceMs;
  if (config.deadlines.exec <= longestProgram) {
    problems.push(`deadlines.exec (${config.deadlines.exec} ms) must be greater than processLimits.wallMs + processKillGraceMs (${longestProgram} ms)`);
  }
  if (config.deadlines.workspaceOp <= longestProgram) {
    problems.push(`deadlines.workspaceOp (${config.deadlines.workspaceOp} ms) must be greater than processLimits.wallMs + processKillGraceMs (${longestProgram} ms): a file operation can wait behind a running program`);
  }
  // A type check is a program run for a tool call: it ends by its own limit, then by the host, before the call is given up on.
  const { typecheck } = config;
  if (typecheck.maxFiles < 1 || typecheck.maxDiagnostics < 1 || typecheck.wallMs < 1 || typecheck.memoryBytes < 1) problems.push('typecheck: every limit must be at least 1');
  if (config.diff.maxFiles < 1 || config.diff.maxBytes < 1) problems.push('diff: every limit must be at least 1');
  const longestCheck = typecheck.wallMs + config.processKillGraceMs;
  if (config.deadlines.runTool <= longestCheck) problems.push(`deadlines.runTool (${config.deadlines.runTool} ms) must be greater than typecheck.wallMs + processKillGraceMs (${longestCheck} ms)`);
  if (config.deadlines.workspaceOp <= longestCheck) {
    problems.push(`deadlines.workspaceOp (${config.deadlines.workspaceOp} ms) must be greater than typecheck.wallMs + processKillGraceMs (${longestCheck} ms): a file operation can wait behind a type check`);
  }
  if (config.images.maxPerMessage < 1 || config.images.maxBytes < 1) problems.push('images: every limit must be at least 1');
  return problems;
}

/**
 * 18.2, X7: what a mode's settings must agree with elsewhere in the
 * configuration. The roles the session itself sends as hold no tools, so no
 * agent can send as them; and on the repository host the egress rules allow
 * creating a branch and opening a pull request, and nothing that merges,
 * approves or moves an existing branch.
 */
function checkSelfImprovement(config: Config): readonly string[] {
  const settings = config.selfImprovement;
  if (settings.mode === 'off') return [];
  const problems: string[] = [];
  const sendingRole = (key: string, name: RoleName): void => {
    const role = config.roles.find((candidate) => candidate.name === name);
    if (role === undefined) problems.push(`${key} "${name}" is not in the role catalogue`);
    else if (role.tools.length > 0) problems.push(`${key} "${name}" holds tools; a role the session itself sends as must hold none, so that no agent can send as it`);
    if (name === config.rootRole) problems.push(`${key} "${name}" is the root role`);
  };
  sendingRole('selfImprovement.destination.role', settings.destination.role);
  // X6: a record leaves only to the destination named here, so a rule must let exactly that through. Without one every filing would be denied; say so now.
  const { url } = settings.destination;
  const reaches = config.egress.rules.some(
    (rule) => rule.host === url.host && rule.roles.includes(settings.destination.role) && rule.methods.includes('POST') && pathAllowed(url.path, rule.path),
  );
  if (!reaches) problems.push(`no egress rule lets role "${settings.destination.role}" POST to selfImprovement.destination.url (${url.host}${url.path})`);
  if (settings.records.maxAutomatic < 1) problems.push('selfImprovement.records.maxAutomatic must be at least 1');
  if (settings.retrospective.everyTurns < 1) problems.push('selfImprovement.retrospective.everyTurns must be at least 1');
  if (settings.mode === 'report') return problems;
  const { repository, reviewers } = settings;
  sendingRole('selfImprovement.repository.role', repository.role);
  for (const [key, value] of [['owner', repository.owner], ['name', repository.name]] as const) {
    if (!/^[A-Za-z0-9._-]+$/.test(value) || value === '.' || value === '..') problems.push(`selfImprovement.repository.${key} "${value}" is not a repository ${key}`);
  }
  if (!/^[A-Za-z0-9._/-]+$/.test(repository.baseBranch)) problems.push(`selfImprovement.repository.baseBranch "${repository.baseBranch}" is not a branch name`);
  if (!/^[A-Za-z0-9._-]+[/-]$/.test(repository.branchPrefix)) problems.push('selfImprovement.repository.branchPrefix must be made of letters, numbers, ".", "_" and "-", and end with "/" or "-"');
  if (repository.author.name.trim() === '' || !repository.author.email.includes('@')) problems.push('selfImprovement.repository.author needs a name and an email address');
  for (const [aspect, name] of [['correctness', reviewers.correctness], ['principles', reviewers.principles], ['security', reviewers.security], ['tests', reviewers.tests]] as const) {
    const role = config.roles.find((candidate) => candidate.name === name);
    if (role === undefined) problems.push(`selfImprovement.reviewers.${aspect} "${name}" is not in the role catalogue`);
    else if (name === config.rootRole) problems.push(`selfImprovement.reviewers.${aspect} "${name}" is the root role; a reviewer is a separate agent in a role of its own`);
    else if (!role.tools.some((tool) => tool === 'review_finding') || !role.tools.some((tool) => tool === 'review_done')) {
      problems.push(`selfImprovement.reviewers.${aspect} "${name}" must hold the tools review_finding and review_done`);
    }
  }
  const { evaluator } = settings;
  for (const problem of checkRepositoryRules(repository, evaluator, config.egress.rules, config.egress.bindings, config.egress.credentials)) problems.push(`selfImprovement.repository: ${problem}`);
  // A token handed out is in the agent's conversation; the repository host's credential is the repository role's alone,
  // and so is every credential minted from the same key.
  for (const credential of config.egress.credentials) {
    const atRepository = config.egress.bindings.some((binding) => sameSecretSource(binding.secret, credential.id, config.egress.credentials) && binding.hosts.includes(repository.host));
    if (atRepository && credential.handOut.kind === 'ToRoles') problems.push(`selfImprovement.repository: the token of credential "${credential.id}" is bound to the repository host and handed out; the repository host's credential is never handed out`);
  }
  problems.push(...checkEvaluator(evaluator, repository, config));
  return problems;
}

/**
 * The evaluator's settings (17.3, X12). The suite's configuration is a path
 * inside the harness's checkout. A GitHub Actions evaluator names one workflow
 * file, and its result is downloaded from a host that the repository role may
 * read and that no secret is sent to: the download link carries its own
 * signature, and the repository's credential must not follow it there.
 */
function checkEvaluator(evaluator: EvaluatorSettings, repository: RepositorySettings, config: Config): readonly string[] {
  const problems: string[] = [];
  const { suite } = evaluator;
  // On the session's machine the operator may keep the evaluation's configuration anywhere the agent cannot write; in CI it is the default branch's.
  const absolute = evaluator.kind === 'Local' && suite.config.startsWith('/');
  const segments = (absolute ? suite.config.slice(1) : suite.config).split('/');
  if ((suite.config.startsWith('/') && !absolute) || segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
    problems.push(`selfImprovement.evaluator.suite.config "${suite.config}" must be a path inside the harness's checkout, such as examples/config.claude.json${evaluator.kind === 'Local' ? ', or an absolute path' : ''}`);
  }
  if (suite.arms.kind === 'Named' && suite.arms.names.some((name) => !/^[A-Za-z0-9_-]+$/.test(name))) problems.push('selfImprovement.evaluator.suite.arms names an arm that is not a name');
  if (evaluator.kind === 'GitHubActions') {
    if (!/^[A-Za-z0-9_-][A-Za-z0-9._-]*\.ya?ml$/.test(evaluator.workflow)) problems.push(`selfImprovement.evaluator.workflow "${evaluator.workflow}" is not the file name of a workflow`);
    if (evaluator.artifactHost === repository.host) problems.push('selfImprovement.evaluator.artifactHost is the repository host; the download is redirected to another host');
    // The host lists a dispatched run after a moment; a shorter bound would fail evaluations that are starting.
    if (evaluator.runListedWithinMs < 60_000) problems.push(`selfImprovement.evaluator.runListedWithinMs is ${String(evaluator.runListedWithinMs)}; a run takes a moment to be listed, so it must be at least 60000 (a minute)`);
    const reads = config.egress.rules.some((rule) => rule.host === evaluator.artifactHost && rule.roles.includes(repository.role) && rule.methods.includes('GET'));
    if (!reads) problems.push(`no egress rule lets role "${repository.role}" GET from selfImprovement.evaluator.artifactHost (${evaluator.artifactHost})`);
    for (const binding of config.egress.bindings) {
      if (binding.hosts.includes(evaluator.artifactHost)) problems.push(`the secret "${binding.secret}" is bound to selfImprovement.evaluator.artifactHost; nothing secret may be sent where the result is downloaded from`);
    }
    return problems;
  }
  for (const [key, value] of [['harness', evaluator.harness], ['work', evaluator.work]] as const) {
    if (!value.startsWith('/')) problems.push(`selfImprovement.evaluator.${key} "${value}" must be an absolute path on the session's machine`);
  }
  if (evaluator.work === evaluator.harness || evaluator.work.startsWith(`${evaluator.harness.replace(/\/$/, '')}/`)) problems.push('selfImprovement.evaluator.work must be outside the harness\'s checkout');
  if (!/^[a-z_][a-z0-9_-]*$/.test(evaluator.isolation.name)) problems.push(`selfImprovement.evaluator.isolation.name "${evaluator.isolation.name}" is not a user name`);
  return problems;
}

/** The one parser for configuration (19.2). */
export function parseConfig(text: string, manifest: readonly ToolDescriptor[]): Result<Config, ConfigError> {
  return parseConfigWith(text, manifest, NO_HOOKS_FILE);
}

/** As `parseConfig`, on a host that reads the hooks file the configuration names (26.4). */
export function parseConfigWith(text: string, manifest: readonly ToolDescriptor[], readHooksFile: HooksFileReader): Result<Config, ConfigError> {
  const parsed = parseJson(configCodec, text);
  if (!parsed.ok) return err({ kind: 'Parse', error: parsed.error });
  const config = withHooksFile(parsed.value, readHooksFile);
  if (!config.ok) return err({ kind: 'Invalid', problems: config.error });
  const [first, ...rest] = crossCheck(config.value, manifest);
  if (first !== undefined) return err({ kind: 'Invalid', problems: [first, ...rest] });
  return ok(config.value);
}

/**
 * Parses a file that holds only some sections. A key of another section is
 * refused and named, not ignored: a part given settings it does not use would
 * otherwise look configured by them (29.2).
 */
function parseSections<T>(codec: Codec<T>, part: string, keys: readonly string[], check: (value: T) => readonly string[], text: string): Result<T, ConfigError> {
  const parsed = parseJson(codec, text);
  if (!parsed.ok) {
    const foreign = /^\$\.([^.[]+)$/.exec(parsed.error.path);
    if (parsed.error.expected === 'no such field' && foreign !== null) {
      return err({ kind: 'Invalid', problems: [`"${foreign[1] ?? ''}" is not one of the ${part}, and this file takes only those: ${keys.join(', ')}`] });
    }
    return err({ kind: 'Parse', error: parsed.error });
  }
  const [first, ...rest] = check(parsed.value);
  if (first !== undefined) return err({ kind: 'Invalid', problems: [first, ...rest] });
  return ok(parsed.value);
}

/** What the realm settings must be, in a session's configuration and in the file `fwa sandbox create` takes. */
function checkRealmSettings(settings: RealmSettings): readonly string[] {
  // A sandbox that stopped as it started could never be joined.
  return settings.sandboxIdleStopMs < 1_000 ? [`sandboxIdleStopMs is ${String(settings.sandboxIdleStopMs)}; it must be at least 1000 (a second)`] : [];
}

/** The realm settings alone, as `fwa sandbox create` is given them. */
export function parseRealmSettings(text: string): Result<SandboxFileSettings, ConfigError> {
  return parseSections(realmSettingsCodec, 'realm settings', REALM_SECTIONS, checkRealmSettings, text);
}

/** What the server settings must be, in a session's configuration and in the file `fwa relay` takes. */
function checkServerSettings(settings: ServerSettings): readonly string[] {
  // A server that may hold no connection serves nobody.
  return settings.server.maxConnections < 1 ? ['server.maxConnections must be at least 1'] : [];
}

/** The egress, browser and server settings alone, as `fwa relay` is given them, checked as the session's parser checks them. */
export function parseRelaySettings(text: string): Result<RelaySettings, ConfigError> {
  const check = (settings: RelaySettings): readonly string[] => [...checkBrowserSettings(settings), ...checkEgressSettings(settings), ...checkServerSettings(settings)];
  return parseSections(relaySettingsCodec, 'egress, browser and server settings', RELAY_SECTIONS, check, text);
}

/** The realm settings of a session's configuration, as the file `fwa sandbox create` takes. */
export function realmSettingsJson(config: SandboxFileSettings): string {
  return realmSettingsCodec.encode({
    processKillGraceMs: config.processKillGraceMs,
    filesystem: config.filesystem,
    workingDirectory: config.workingDirectory,
    sandboxIdleStopMs: config.sandboxIdleStopMs,
    observability: config.observability,
  });
}

/** The egress, browser and server settings of a session's configuration, as the file `fwa relay` takes. */
export function relaySettingsJson(config: RelaySettings): string {
  return relaySettingsCodec.encode({ egress: config.egress, secrets: config.secrets, browser: config.browser, server: config.server, observability: config.observability });
}

const HIDDEN_QUESTION = { instructions: '[not shown]', yes: '[not shown]', no: '[not shown]' } as const;

/** A decision hook as an agent may see it (H1, L5): by name, its question and its probes' questions not shown. An agent that could read them could write to them. */
export function hiddenDecisionHook<H extends DecisionHookSpec>(hook: H): H {
  return { ...hook, question: HIDDEN_QUESTION, probes: hook.probes.map((probe) => ({ ...probe, question: HIDDEN_QUESTION })) };
}

/** The user's decision settings (27.7) as an agent may see them, in `self_state` and `self_events`: the hooks they hold are shown as `hiddenDecisionHook` shows them. */
export function hiddenDecisionSettings(settings: DecisionSettings): DecisionSettings {
  return { ...settings, hooks: settings.hooks.map(hiddenDecisionHook) };
}

/**
 * The configuration as an agent may see it (L5): secret bindings by id, hooks
 * by name. Hook sources and the names of the variables that hold secrets are
 * left out.
 */
export function publicConfigJson(config: Config): string {
  const shown: Config = {
    ...config,
    // H1: a hook's function is not shown, and neither are a decision hook's questions, its probes' included: an agent that could read them could write to them.
    hooks: config.hooks.map((hook) => {
      switch (hook.kind) {
        case 'Program':
          return { ...hook, source: '[not shown]' };
        case 'Decision':
          return hiddenDecisionHook(hook);
        case 'Command':
          return { ...hook, command: '[not shown]' };
      }
    }),
    secrets: { store: config.secrets.store, names: config.secrets.names.map((entry) => ({ id: entry.id, variable: '[not shown]' })), signIns: config.secrets.signIns },
  };
  return configCodec.encode(shown);
}

export function hookDefinitions(config: Config): readonly HookDefinition[] {
  return config.hooks.map((hook) => ({ name: hook.name, kind: hook.kind, points: hook.points, filter: hook.filter }));
}

export interface AgentPlacement {
  readonly identity: Identity;
  readonly session: SessionId;
  readonly self: ActorId;
  readonly directory: ActorId;
  readonly task: Task;
  readonly role: RoleDefinition;
  readonly layer: LayerId;
  /** The session's decision settings when the agent was made (27.7). */
  readonly decisionSettings: DecisionSettings;
}

function countOf(value: number): Count {
  if (Count.is(value)) return value;
  throw new Error(`not a count: ${value}`);
}

function judgeRole(config: Config): RoleDefinition {
  const found = config.roles.find((role) => role.name === config.acceptanceJudge.role);
  // `parseConfig` refuses a configuration whose judge is not in the catalogue.
  if (found === undefined) throw new Error(`acceptanceJudge.role "${config.acceptanceJudge.role}" is not in the role catalogue`);
  return found;
}

/** The part of the configuration one agent's core is given, as data (25.2). */
export function agentParameters(config: Config, manifest: readonly ToolDescriptor[], placement: AgentPlacement): AgentParameters {
  return {
    identity: placement.identity,
    session: placement.session,
    self: placement.self,
    directory: placement.directory,
    task: placement.task,
    role: placement.role,
    catalogue: config.roles,
    judge: judgeRole(config),
    tools: manifest,
    sources: config.sources,
    hooks: hookDefinitions(config),
    decisionSettings: placement.decisionSettings,
    // An effect that may ask a decision is given the longest a decision of any service may take beyond its own deadline.
    decisions: config.decisions.kind === 'On' ? { kind: 'On', deadlineMs: countOf(longestDecisionMs(config.decisions)) } : { kind: 'Off' },
    bounds: config.bounds,
    loops: config.loops,
    deadlines: config.deadlines,
    compaction: config.compaction,
    checkpointInterval: config.checkpointInterval,
    offloadBytes: config.offloadBytes,
    offloadPreviewBytes: config.offloadPreviewBytes,
    processLimits: config.processLimits,
    layer: placement.layer,
    workingDirectory: config.workingDirectory,
    projectInstructions: instructionPaths(config),
    memory: config.memory,
    turnSnapshots: config.project.turnSnapshots,
    retention: config.project.retention,
    protection: protectionParameters(config, placement.role.name),
  };
}

/**
 * What a root agent may not change (18.4, 30.1): the project's protected paths,
 * and in `propose` mode every path of a proposal checkout that is not on the
 * agent-writable list. A child adds its own role to `lineage` (L4).
 */
export function protectionParameters(config: Config, role: RoleName): ProtectionParameters {
  return {
    projectRoot: config.workingDirectory,
    projectPaths: config.project.protectedPaths,
    lineage: [role],
    selfCheckout: config.selfImprovement.mode === 'propose' ? some({ root: config.selfImprovement.repository.checkout, ...checkoutLists(AGENT_WRITABLE, PROTECTED_PATHS) }) : none,
  };
}
