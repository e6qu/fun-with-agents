// The host-side half of this package: everything the `install` tool needs to
// resolve, check and unpack wheels (requirement S10). Importing this entry
// does not load Pyodide, so it can be used on the agent side, where the
// interpreter never runs.

export { PYODIDE_MARKERS, PYODIDE_PINS, WORKSPACE_MOUNT } from '../runtime/pins.ts';
export type { PyodidePins } from '../runtime/pins.ts';

export { parsePyodideLock, resolveWheels } from './lock.ts';
export { normalizePackageName } from './pure/names.ts';
export type {
  LockInfo,
  LockPackage,
  LockPackageKind,
  PyodideLock,
  WheelPin,
  WheelResolveError,
  WheelTarget,
} from './lock.ts';

export { installWheel, wheelLeftovers, wheelPaths } from './wheel.ts';
export type { WheelInstallation, WheelInstallError, WheelInstallOptions, WheelLeftovers, WheelPaths } from './wheel.ts';

export { extractZipEntry, readZipDirectory } from './zip.ts';
export type { ZipCompression, ZipEntry, ZipError } from './zip.ts';

export { SHARED_LIBRARY_DIRECTORY, WHEEL_MARKER_DIRECTORY, isWheelFileName } from './unpack-reply.ts';
export type { WheelUnpackReply } from './unpack-reply.ts';

export { compareVersions, formatVersion, parseSpecifierSet, parseVersion, satisfies } from './pure/pep440.ts';
export type { Specifier, SpecifierSet, Version } from './pure/pep440.ts';
export { applies, evaluateMarker, parseRequirement } from './pure/pep508.ts';
export type { Marker, MarkerEnvironment, Requirement } from './pure/pep508.ts';
export { distInfoDirectory, isPureWheel, parseCoreMetadata, parseWheelName } from './pure/distribution.ts';
export type { CoreMetadata, WheelName } from './pure/distribution.ts';
export { SIMPLE_JSON, chooseWheel, describeNoCandidate, parseProjectPage } from './pure/simple-index.ts';
export type { Candidate, IndexFile, NoCandidate, ProjectPage } from './pure/simple-index.ts';
export { editableWheel, readEditableProject, versionFileText, versionFromControl, versionInFile } from './pure/editable.ts';
export type { EditableProject, EditableWheel, VersionFile, VersionSource } from './pure/editable.ts';
export { parseToml } from './pure/toml.ts';
export { writeStoredZip } from './pure/zip-write.ts';
