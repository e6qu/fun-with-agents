// A loop of its own around `makeAgent` (I6, section 29): the agent core driven
// by a minimal effect performer, with a scripted model and a workspace in
// memory. It depends on `@fwa/core` and nothing else of this repository.

export * from './loop/loop.ts';
export * from './model/scripted-model.ts';
export * from './workspace/memory-workspace.ts';
export * from './parameters/parameters.ts';
