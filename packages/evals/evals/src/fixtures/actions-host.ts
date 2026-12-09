// A stand-in for the part of the GitHub REST API that the GitHub Actions
// evaluator uses (17.3), and for the host an artifact download is redirected
// to. It wraps the repository host's stand-in: what it does not know is passed
// to that one. It answers as the REST documentation describes: a dispatch is
// answered 204 and makes a queued run whose title the workflow's `run-name`
// gives; an artifact download is answered with a redirect to another host,
// with a signature in the address. Whether the real host lists a run at once,
// which host it redirects to, and how it names a run were not observed.
//
// The test decides how a run ends, with `finish`.

import type { FakeRepositoryHost } from './repository-host.ts';

export interface DispatchSeen {
  readonly ref: string;
  readonly inputs: { readonly [name: string]: string };
}

export interface FakeRun {
  readonly id: number;
  readonly title: string;
  readonly branch: string;
  readonly status: 'queued' | 'in_progress' | 'completed';
  readonly conclusion: string | null;
  /** The files of the run's one artifact, once it has one. */
  readonly artifact: { readonly name: string; readonly files: readonly { readonly name: string; readonly text: string }[] } | null;
}

export interface FakeActionsOptions {
  readonly repository: FakeRepositoryHost;
  readonly host: string;
  readonly owner: string;
  readonly name: string;
  readonly token: string;
  readonly workflow: string;
  readonly artifactHost: string;
}

export interface FakeActions {
  readonly fetch: typeof fetch;
  readonly dispatches: DispatchSeen[];
  readonly runs: () => readonly FakeRun[];
  /** Every request to the artifact host, with the `authorization` header it came with, or the empty text. */
  readonly downloads: { readonly path: string; readonly authorization: string }[];
  /** Ends a run as the test says, with the files of its artifact. */
  readonly finish: (id: number, conclusion: string, files: readonly { readonly name: string; readonly text: string }[]) => void;
}

// --- a zip archive of stored entries, as small as the reader needs -------------------------------

const CRC_TABLE = ((): readonly number[] => {
  const table: number[] = [];
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table.push(c >>> 0);
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = (CRC_TABLE[(crc ^ byte) & 0xff] ?? 0) ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

/** A zip archive holding `files`, each stored without compression. */
export function storedZip(files: readonly { readonly name: string; readonly text: string }[]): Uint8Array {
  const encoder = new TextEncoder();
  const locals: Uint8Array[] = [];
  const centrals: Uint8Array[] = [];
  let offset = 0;
  for (const file of files) {
    const name = encoder.encode(file.name);
    const data = encoder.encode(file.text);
    const crc = crc32(data);
    const local = new Uint8Array(30 + name.length + data.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, data.length, true);
    lv.setUint32(22, data.length, true);
    lv.setUint16(26, name.length, true);
    local.set(name, 30);
    local.set(data, 30 + name.length);
    const central = new Uint8Array(46 + name.length);
    const cv = new DataView(central.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, data.length, true);
    cv.setUint32(24, data.length, true);
    cv.setUint16(28, name.length, true);
    cv.setUint32(42, offset, true);
    central.set(name, 46);
    locals.push(local);
    centrals.push(central);
    offset += local.length;
  }
  const centralSize = centrals.reduce((sum, part) => sum + part.length, 0);
  const end = new Uint8Array(22);
  const ev = new DataView(end.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, files.length, true);
  ev.setUint16(10, files.length, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, offset, true);
  const whole = new Uint8Array(offset + centralSize + end.length);
  let at = 0;
  for (const part of [...locals, ...centrals, end]) {
    whole.set(part, at);
    at += part.length;
  }
  return whole;
}

function json(status: number, value: unknown): Response {
  return new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
}

function isInputs(value: unknown): value is { readonly [name: string]: string } {
  return typeof value === 'object' && value !== null && Object.values(value).every((entry) => typeof entry === 'string');
}

export function fakeActions(options: FakeActionsOptions): FakeActions {
  const dispatches: DispatchSeen[] = [];
  const downloads: { path: string; authorization: string }[] = [];
  let runs: FakeRun[] = [];
  const base = `/repos/${options.owner}/${options.name}`;
  const workflow = `${base}/actions/workflows/${options.workflow}`;
  const archives = new Map<string, Uint8Array>();
  const htmlUrl = (id: number): string => `https://github.com/${options.owner}/${options.name}/actions/runs/${String(id)}`;

  const answer = async (request: Request): Promise<Response | undefined> => {
    const url = new URL(request.url);
    if (url.host === options.artifactHost) {
      downloads.push({ path: url.pathname, authorization: request.headers.get('authorization') ?? '' });
      const archive = archives.get(`${url.pathname}?${url.searchParams.get('sig') ?? ''}`);
      return archive === undefined ? new Response('not found', { status: 404 }) : new Response(archive, { status: 200, headers: { 'content-type': 'application/zip' } });
    }
    if (url.host !== options.host || !url.pathname.startsWith(`${base}/actions/`)) return undefined;
    if (request.headers.get('authorization') !== `Bearer ${options.token}`) return json(401, { message: 'Bad credentials' });
    if (request.method === 'POST' && url.pathname === `${workflow}/dispatches`) {
      const body: unknown = JSON.parse(await request.text());
      if (typeof body !== 'object' || body === null || !('ref' in body) || typeof body.ref !== 'string' || !('inputs' in body) || !isInputs(body.inputs)) return json(422, { message: 'Invalid request' });
      const inputs = body.inputs;
      dispatches.push({ ref: body.ref, inputs });
      // As `run-name` in `evaluate.yml` names it: every input.
      const input = (name: string): string => inputs[name] ?? '';
      const title = `evaluate ${input('candidate')} against ${input('base')} for ${input('target')} with ${input('config')} set ${input('set')} layers ${input('layer')} arms ${input('arm')} runs ${input('runs')}`;
      runs = [{ id: 1000 + runs.length, title, branch: body.ref, status: 'queued', conclusion: null, artifact: null }, ...runs];
      return new Response(null, { status: 204 });
    }
    if (request.method === 'GET' && url.pathname === `${workflow}/runs`) {
      const branch = url.searchParams.get('branch');
      const listed = runs.filter((run) => branch === null || run.branch === branch);
      return json(200, {
        total_count: listed.length,
        workflow_runs: listed.map((run) => ({
          id: run.id,
          name: 'evaluate',
          display_title: run.title,
          head_branch: run.branch,
          event: 'workflow_dispatch',
          path: `.github/workflows/${options.workflow}`,
          status: run.status,
          conclusion: run.conclusion,
          html_url: htmlUrl(run.id),
        })),
      });
    }
    const artifacts = new RegExp(`^${base}/actions/runs/([0-9]+)/artifacts$`).exec(url.pathname);
    if (request.method === 'GET' && artifacts !== null) {
      const run = runs.find((candidate) => String(candidate.id) === artifacts[1]);
      if (run === undefined) return json(404, { message: 'Not Found' });
      return json(200, { total_count: run.artifact === null ? 0 : 1, artifacts: run.artifact === null ? [] : [{ id: run.id * 10, name: run.artifact.name, expired: false, size_in_bytes: 1 }] });
    }
    const download = new RegExp(`^${base}/actions/artifacts/([0-9]+)/zip$`).exec(url.pathname);
    if (request.method === 'GET' && download !== null) {
      const run = runs.find((candidate) => String(candidate.id * 10) === download[1]);
      if (run === undefined || run.artifact === null) return json(404, { message: 'Not Found' });
      const path = `/artifacts/${String(run.id)}/${run.artifact.name}.zip`;
      const signature = `signed-${String(run.id)}`;
      archives.set(`${path}?${signature}`, storedZip(run.artifact.files));
      return new Response(null, { status: 302, headers: { location: `https://${options.artifactHost}${path}?sig=${signature}` } });
    }
    return json(404, { message: 'Not Found' });
  };

  return {
    dispatches,
    downloads,
    runs: () => runs,
    finish: (id, conclusion, files) => {
      runs = runs.map((run) => (run.id === id ? { ...run, status: 'completed', conclusion, artifact: files.length === 0 ? null : { name: `evaluation-results-${run.title.split(' ')[1] ?? ''}`, files } } : run));
    },
    fetch: async (input, init) => {
      const request = new Request(input, init);
      const answered = await answer(request.clone());
      return answered ?? options.repository.fetch(request);
    },
  };
}
