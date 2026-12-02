// The parts of the git tools that are plain computation: object formats, pack
// reading and writing, the wire framing and the push decision. The realm uses
// them to unpack and to build commits; the agent side uses them to talk to a
// remote. A package of its own so that both sides, and the workspace channel's
// protocol (`@fwa/ports`), can use them without the tools.

export * from './objects/sha1.ts';
export * from './pack/zlib.ts';
export * from './wire/pkt-line.ts';
export * from './objects/objects.ts';
export * from './pack/pack.ts';
export * from './model/model.ts';
export * from './model/codecs.ts';
