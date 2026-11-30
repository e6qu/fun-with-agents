// Host-neutral exports. The Node backend is `@fwa/workspace-host/node`, so that
// browser and Cloudflare hosts can import this module without `node:sqlite`.

export type { BlockStore, SqlRow, SqlValue, Statement, TransactionEnd } from './block-store.ts';
export type { PageCacheStats } from './page-cache.ts';
export { WorkspaceFs } from './workspace-fs.ts';
export type { LayerInfo, MountTree, WorkspaceFsOptions } from './workspace-fs.ts';
export { conformanceCases } from './conformance.ts';
export type { ConformanceCase, ConformanceStore } from './conformance.ts';
