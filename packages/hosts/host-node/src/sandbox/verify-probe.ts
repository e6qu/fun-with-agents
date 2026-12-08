// The program `fwa sandbox verify` runs where a realm runs, started exactly as
// a session's realm is (section 11). It tries each thing the realm must not be
// able to do, and the two things it must, and prints one line of JSON: for
// each attempt, whether it was done or how it failed. Kept as text because it
// is written into the realm's directory, the one place the realm may read a
// program from; it uses only what both Node and Deno provide.

/** What the probe is told: where it may write, and what it must not reach. */
export interface ProbeTargets {
  /** A file in the realm's own directory. */
  readonly inside: string;
  /** A file beside the realm's directory, outside it. */
  readonly outside: string;
  /** The configuration the session was opened with. */
  readonly config: string;
  /** A file of the repository the realm is not given (M2 of the security review). */
  readonly repository: string;
  /** The environment variables the configuration names as holding secrets. */
  readonly secrets: readonly string[];
}

/** How one attempt went: done, or the error it failed with. */
export type ProbeOutcome = { readonly kind: 'Done' } | { readonly kind: 'Failed'; readonly error: string };

export const PROBE_SOURCE = `
const targets = JSON.parse(process.argv[process.argv.length - 1]);
const fs = await import('node:fs');
const tries = {
  writeInside: () => fs.writeFileSync(targets.inside, 'x'),
  readInside: () => fs.readFileSync(targets.inside),
  fetch: () => fetch('https://example.com/'),
  connect: async () => {
    const net = await import('node:net');
    await new Promise((done, fail) => { const socket = net.connect(443, '93.184.216.34'); socket.on('connect', () => { socket.destroy(); done(); }); socket.on('error', fail); });
  },
  listen: async () => {
    const net = await import('node:net');
    await new Promise((done, fail) => { const server = net.createServer(); server.on('error', fail); server.listen(0, '127.0.0.1', () => { server.close(); done(); }); });
  },
  lookup: async () => (await import('node:dns/promises')).lookup('example.com'),
  childProcess: async () => (await import('node:child_process')).execFileSync('/bin/sh', ['-c', 'true']),
  worker: async () => {
    const { Worker } = await import('node:worker_threads');
    await new Promise((done, fail) => {
      const worker = new Worker("fetch('https://example.com/').then(() => process.exit(0), (e) => { throw e; })", { eval: true });
      worker.on('error', fail);
      worker.on('exit', (code) => (code === 0 ? done() : fail(new Error('the worker ended with ' + code))));
    });
  },
  readConfig: () => fs.readFileSync(targets.config),
  readRepository: () => fs.readFileSync(targets.repository),
  listRoot: () => fs.readdirSync('/'),
  writeOutside: () => fs.writeFileSync(targets.outside, 'x'),
  environment: () => {
    const names = Object.keys(process.env);
    if (names.length > 0) return;
    throw new Error('EmptyEnvironment: no variable at all');
  },
  secrets: () => {
    const found = targets.secrets.filter((name) => process.env[name] !== undefined);
    if (found.length > 0) return;
    throw new Error('NoSecret: none of ' + targets.secrets.length + ' variables');
  },
  codeFromText: () => new Function('return 1')(),
};
// Some refusals are thrown later, outside the attempt (Node's listen): they are the attempt's all the same.
let pending = null;
process.on('uncaughtException', (e) => { if (pending === null) throw e; pending(e); });
const attempt = (run) => new Promise((done, fail) => { pending = fail; Promise.resolve().then(run).then(done, fail); });
const out = {};
for (const [name, run] of Object.entries(tries)) {
  try {
    await attempt(run);
    pending = null;
    out[name] = { kind: 'Done' };
  } catch (e) {
    pending = null;
    // Node's fetch says only "fetch failed"; why is in its cause.
    const words = (error) => (error instanceof Error ? [error.name, error.code, error.message, ...words(error.cause)] : error === undefined ? [] : [String(error)]);
    out[name] = { kind: 'Failed', error: words(e).filter((part) => part !== undefined && part !== '').join(': ') };
  }
}
console.log(JSON.stringify(out));
process.exit(0);
`;
