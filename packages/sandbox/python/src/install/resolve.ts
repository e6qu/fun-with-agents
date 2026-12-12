// What resolving Python packages needs beyond the host-side half (install.ts):
// versions and specifiers (PEP 440), requirements and markers (PEP 508), wheel
// names and metadata, the simple index, and editable installs. An entry of its
// own so that a host that only unpacks wheels, or names the pins, does not load
// them; the agent loads them when it first installs.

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
