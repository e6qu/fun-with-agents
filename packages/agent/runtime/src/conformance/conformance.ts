// The conformance suites of the ports (13, 17.1: "every port and storage
// backend on every host"), one per port, each host-neutral: a host's test
// runner makes the implementation and runs the cases it is given. The
// workspace filesystem's own suite, over a BlockStore, is
// `conformanceCases` of `@fwa/workspace-host`.
//
// This entry is separate from the package's main one, so that no host carries
// the suites in what it ships.

export type { ConformanceCase } from './expect.ts';
export { decisionsConformanceCases } from './decisions.ts';
export type { DecisionsUnderTest } from './decisions.ts';
export { egressConformanceCases } from './egress.ts';
export type { EgressWorld } from './egress.ts';
export { hooksConformanceCases } from './hooks.ts';
export type { HookProgram } from './hooks.ts';
export { modelProviderConformanceCases } from './model-provider.ts';
export { secretsConformanceCases } from './secrets.ts';
export type { SecretsUnderTest } from './secrets.ts';
export { sqlStoreConformanceCases } from './sql-store.ts';
export type { SqlStoreUnderTest } from './sql-store.ts';
export { runnerConformanceCases, runnerConformanceCasesApart } from './runner.ts';
export { storeConformanceCases } from './store.ts';
export type { StoreUnderTest } from './store.ts';
export { telemetryConformanceCases } from './telemetry.ts';
export type { TelemetryUnderTest } from './telemetry.ts';
export { timersConformanceCases } from './timers.ts';
export { CONFORMANCE_HOST_TOOL, workspaceConformanceCases } from './workspace.ts';
export type { WorkspaceUnderTest } from './workspace.ts';
