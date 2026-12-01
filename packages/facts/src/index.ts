// @fwa/facts: the fact graph (design section 22). `pure/` is the functional
// core: types, vocabulary, decisions, queries and codecs. The rest is the
// imperative shell: the project-memory store on SQLite.

export * from './pure/index.ts';
export * from './store/sql.ts';
export * from './store/project-memory.ts';
