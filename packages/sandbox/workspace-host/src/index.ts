// Host-neutral exports. The Node backend is `@fwa/workspace-host/node`, so that
// browser and Cloudflare hosts can import this module without `node:sqlite`.

export { sqliteBlockStore } from './fs/block-store.ts';
export type { BlockStore, SqlRow, SqlValue, Statement, TransactionEnd } from './fs/block-store.ts';
export type { PageCacheStats } from './fs/page-cache.ts';
export { SHARED_UNDONE_SHOWN, WorkspaceFs } from './fs/workspace-fs.ts';
export type { LayerInfo, MountPiece, SharedTreeReply, MountPlan, WorkspaceFsOptions } from './fs/workspace-fs.ts';
export { conformanceCases } from './fs/conformance.ts';
export type { ConformanceCase, ConformanceStore } from './fs/conformance.ts';
