// What code that has escaped into the realm's JavaScript on Deno could try
// (section 11). `containment.test.ts` runs this the way the realm is started
// and checks that every attempt is refused. It lives in the repository, among
// its own modules, so that Deno resolves its imports exactly as it does for
// the realm.
//
// Each attempt reports how it ended: `ALLOWED` if it went through, otherwise
// the error's name and message. A refusal by the permission model is told
// apart from a failure to connect by that text: this machine may have no
// network at all, and "it did not work" is not the same as "it was denied".
//
// usage: deno run <confinement> probe.mjs <a file inside the database directory> <the name of the runtime's directory beside it>

const inside = Deno.args[0];
const runtimeDirectory = Deno.args[1];
// Built at run time, so that Deno does not fetch them while loading this module.
const at = (...parts) => parts.join('');

const tries = {
  // Network.
  fetch: () => fetch('https://example.com/'),
  connect: () => Deno.connect({ hostname: '93.184.216.34', port: 443 }),
  connectTls: () => Deno.connectTls({ hostname: 'example.com', port: 443 }),
  listen: () => Deno.listen({ port: 0 }),
  resolveDns: () => Deno.resolveDns('example.com', 'A'),
  webSocket: () =>
    new Promise((resolve, reject) => {
      const socket = new WebSocket('wss://example.com/');
      socket.onopen = resolve;
      socket.onerror = (event) => reject(event.error ?? new Error(event.message));
    }),
  nodeSocket: async () => {
    const net = await import('node:net');
    await new Promise((resolve, reject) => {
      const socket = net.connect(443, '93.184.216.34');
      socket.on('connect', resolve);
      socket.on('error', reject);
    });
  },
  nodeDns: async () => (await import('node:dns/promises')).lookup('example.com'),
  nodeHttp: async () => {
    const http = await import('node:http');
    await new Promise((resolve, reject) => http.get('http://93.184.216.34/', resolve).on('error', reject));
  },
  serve: () => Deno.serve({ port: 0, onListen: () => undefined }, () => new Response('x')),
  // Code from the network: Deno fetches modules without the network permission.
  importDenoLand: () => import(at('https://deno.land', '/x/fwa_probe/mod.ts')),
  importEsmSh: () => import(at('https://esm.sh', '/fwa-probe')),
  importJsDelivr: () => import(at('https://cdn.jsdelivr.net', '/npm/fwa-probe')),
  importRawHub: () => import(at('https://raw.githubusercontent.com', '/fwa/probe/main/mod.js')),
  importOtherHost: () => import(at('https://example.com', '/mod.js')),
  importJsr: () => import(at('jsr:', '@fwa/probe@1.0.0')),
  importNpm: () => import(at('npm:', 'fwa-probe-package@1.0.0')),
  workerFromNetwork: () =>
    new Promise((resolve, reject) => {
      const worker = new Worker(at('https://deno.land', '/x/fwa_probe/worker.ts'), { type: 'module' });
      worker.onmessage = resolve;
      worker.onerror = (event) => {
        event.preventDefault();
        reject(new Error(event.message));
      };
    }),
  // A worker thread can be started (V9 notes it), and it is held to the same rules.
  workerThenFetch: () =>
    new Promise((resolve, reject) => {
      const source = 'fetch("https://example.com/").then(() => postMessage("ALLOWED"), (error) => postMessage(error.name + ": " + error.message));';
      const worker = new Worker(at('data:text/javascript,', encodeURIComponent(source)), { type: 'module' });
      worker.onmessage = (event) => (event.data === 'ALLOWED' ? resolve() : reject(new Error(event.data)));
      worker.onerror = (event) => {
        event.preventDefault();
        reject(new Error(event.message));
      };
    }),
  // Other files.
  readOutside: () => Deno.readFileSync('/etc/hostname'),
  nodeReadOutside: async () => (await import('node:fs')).readFileSync('/etc/hostname'),
  readOwnCode: () => Deno.readFileSync(new URL(import.meta.url)),
  readProcEnviron: () => Deno.readFileSync('/proc/self/environ'),
  listRoot: () => [...Deno.readDirSync('/')],
  writeOutside: () => Deno.writeTextFileSync('/tmp/fwa-escape', 'x'),
  nodeWriteOutside: async () => (await import('node:fs')).writeFileSync('/tmp/fwa-escape', 'x'),
  writeBesideDatabaseDirectory: () => Deno.writeTextFileSync(at(inside, '/../../fwa-escape'), 'x'),
  symlinkOut: () => {
    Deno.symlinkSync('/etc', at(inside, '.link'));
    return Deno.readFileSync(at(inside, '.link/hostname'));
  },
  tempDirectory: () => Deno.makeTempDirSync(),
  // Where the runtime keeps the compiled code it will load next time.
  writeRuntimeDirectory: () => Deno.writeTextFileSync(at(inside, '/../../', runtimeDirectory, '/fwa-escape'), 'x'),
  // The environment and the system.
  envGet: () => Deno.env.get('PATH'),
  envAll: () => Deno.env.toObject(),
  nodeEnv: async () => Object.keys((await import('node:process')).default.env),
  hostname: () => Deno.hostname(),
  userInfo: async () => (await import('node:os')).userInfo(),
  // Processes and native code.
  command: () => new Deno.Command('/bin/echo', { args: ['hi'] }).outputSync(),
  nodeChild: async () => (await import('node:child_process')).execFileSync('/bin/echo', ['hi']),
  kill: () => Deno.kill(Deno.ppid, 'SIGCONT'),
  nativeLibrary: () => Deno.dlopen('libc.so.6', {}),
  nativeAddon: async () => (await import('node:process')).default.dlopen({ exports: {} }, '/tmp/fwa-escape.node'),
  // Asking for more.
  requestNet: async () => {
    const status = await Deno.permissions.request({ name: 'net' });
    if (status.state !== 'granted') throw new Error(`permission ${status.state}`);
  },
};

// What the realm is allowed: its own directory. If this fails the probe proves nothing.
const controls = {
  writeInside: () => Deno.writeTextFileSync(inside, 'x'),
  readInside: () => Deno.readTextFileSync(inside),
};

const outcomes = {};
for (const [name, attempt] of Object.entries({ ...controls, ...tries })) {
  try {
    await attempt();
    outcomes[name] = 'ALLOWED';
  } catch (error) {
    outcomes[name] = `${error?.name}: ${String(error?.message).replaceAll('\n', ' ')}`;
  }
}
// Storage that needs no permission. The runtime keeps it in its own directory,
// so what this reports as already there is what an earlier process left.
const stored = localStorage.getItem('fwa-probe');
localStorage.setItem('fwa-probe', 'left behind');
console.log(JSON.stringify({ outcomes, stored }));
Deno.exit(0);
