// The seams of the harness (5.2, 29.2): the ports the imperative shell performs
// effects through, as types, and the protocol of the one channel between the
// agent and the workspace realm. A part implements or calls these without the
// session: a model adapter needs only `ModelProvider`, and the realm only the
// channel's codecs.

export type * from './ports/ports.ts';
export * from './realm/realm-protocol.ts';
