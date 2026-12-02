// Why `typecheck` does not run on this host (30.3, P7): the agent object's
// profile and the egress Worker's parse of the configuration say the same.

/** What the model is told in the tool's description and in the answer to every call. */
export const CLOUDFLARE_NO_TYPECHECK =
  'the TypeScript compiler and its library files would not fit in the workspace Worker beside the Python interpreter, within the size a Worker may have (3.8)';
