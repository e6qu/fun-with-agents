// Codecs for what crosses between `npm_install` and the realm, and for the
// record of a placed package. Both are read back from places a sandbox can
// write to, so they are parsed like any other input (19.2).

import { boolean, bytes, fields, integer, list, oneOf, optional, string, tagged, wire } from '@fwa/codec';
import type { Codec } from '@fwa/codec';
import type { FoundLock, NpmRealmFailure, NpmReply, NpmRequest, PackageRecord, PackageSource, RememberedPlan, ScriptNeed } from './model.ts';
import type { Placement, Plan, Skip } from '../plan/plan.ts';

const sourceFields = {
  directory: wire.workspacePath,
  location: string,
  name: string,
  version: string,
  integrity: string,
  source: string,
};

export const packageSourceCodec: Codec<PackageSource> = fields<PackageSource>(sourceFields);

const scriptNeed: Codec<ScriptNeed> = tagged<ScriptNeed, 'kind'>('kind', {
  None: {},
  Native: { reason: string },
  Scripts: { names: list(string) },
});

export const packageRecordCodec: Codec<PackageRecord> = fields<PackageRecord>({ ...sourceFields, files: integer, bytes: integer, scripts: scriptNeed, bin: list(string), bundled: list(string) });

const placement: Codec<Placement> = fields<Placement>({ location: string, name: string, version: string, tarball: string, integrity: string, hasInstallScript: boolean, platformSpecific: boolean });

const skip: Codec<Skip> = tagged<Skip, 'kind'>('kind', {
  PlatformOptional: { location: string, name: string },
  NotFromRegistry: { location: string, name: string, source: string },
  UnsupportedSpec: { by: string, name: string, spec: string },
  OptionalUnavailable: { by: string, name: string, reason: string },
  InsideSkipped: { location: string, outer: string },
  OnlyForSkipped: { location: string, name: string },
});

const plan: Codec<Plan> = fields<Plan>({ placements: list(placement), skipped: list(skip) });

export const rememberedPlanCodec: Codec<RememberedPlan> = fields<RememberedPlan>({ key: string, plan });

export const npmRequestCodec: Codec<NpmRequest> = tagged<NpmRequest, 'kind'>('kind', {
  Survey: { layer: wire.layerId, directory: wire.workspacePath, maxFileBytes: integer },
  Place: { layer: wire.layerId, source: packageSourceCodec, tarball: bytes, maxUnpackedBytes: integer },
  Remove: { layer: wire.layerId, directory: wire.workspacePath, location: string },
  Remember: { layer: wire.layerId, directory: wire.workspacePath, remembered: rememberedPlanCodec },
});

const failure: Codec<NpmRealmFailure> = tagged<NpmRealmFailure, 'kind'>('kind', {
  NotADirectory: { directory: wire.workspacePath },
  FileTooLarge: { path: wire.workspacePath, size: integer, limit: integer },
  BadLocation: { location: string },
  IntegrityMismatch: { location: string, integrity: string },
  BadArchive: { location: string, detail: string },
  UnpackedTooLarge: { location: string, limit: integer },
  NotPlacedHere: { path: wire.workspacePath },
  NotRecorded: { location: string },
  Filesystem: { error: wire.fsError },
});

const foundLock: Codec<FoundLock> = fields<FoundLock>({ file: oneOf(['npm-shrinkwrap.json', 'package-lock.json']), text: string });

export const npmReplyCodec: Codec<NpmReply> = tagged<NpmReply, 'kind'>('kind', {
  Surveyed: { manifest: optional(string), lock: optional(foundLock), installed: list(packageRecordCodec), stale: list(string), unreadable: list(string), remembered: optional(rememberedPlanCodec) },
  Placed: { record: packageRecordCodec, skipped: list(string) },
  Removed: {},
  Remembered: {},
  NpmFailed: { failure },
});
