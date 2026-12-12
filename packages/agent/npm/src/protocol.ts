// What crosses between the agent and the workspace realm for `npm_install`,
// and its codecs: all the realm's protocol (`@fwa/ports`) needs, without the
// resolver, the layout or the tarball reader, which load with the tool's work.

export * from './model/model.ts';
export * from './model/codecs.ts';
