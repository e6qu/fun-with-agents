// Fixed loopback HTTP. No DNS, environment proxy, credentials, or redirects.
// Discovery reads metadata only. Inference runs under the session egress proxy.
import { request } from 'node:http';
import type { IncomingMessage } from 'node:http';
import { Readable } from 'node:stream';
import { LOCAL_PATH, LOCAL_PORTS, LOCAL_SOURCES, ModelName, isLocalSource, modelEndpoint } from '@fwa/core';
import type { LocalSource, ModelRef } from '@fwa/core';
import type { Transport } from '@fwa/egress';

function loopback(port: number, path: string, signal: AbortSignal, body?: Uint8Array): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    const req = request({
      hostname: '127.0.0.1', port, path, agent: false, signal,
      method: body ? 'POST' : 'GET',
      headers: body ? { 'Content-Type': 'application/json', 'Content-Length': body.byteLength } : {},
    }, resolve);
    req.on('error', reject);
    req.end(body);
  });
}

export function localModelTransport(models: readonly ModelRef[]): Transport {
  const routes = new Map<string, { port: number; names: Set<string> }>();
  for (const model of models) {
    if (!isLocalSource(model.provider)) continue;
    const target = modelEndpoint(model.provider, model.baseUrl);
    if (!target.ok) throw new Error(target.error.expected);
    const { host, path, localPort } = target.value;
    if (localPort === undefined) throw new Error('Missing local model port');
    const key = `https://${host}${path}`;
    const route = routes.get(key) ?? { port: localPort, names: new Set<string>() };
    route.names.add(model.model);
    routes.set(key, route);
  }
  return async ({ url, method, body, signal }) => {
    const route = routes.get(url);
    const payload: unknown = body && JSON.parse(new TextDecoder().decode(body));
    if (!route || method !== 'POST' || !body || !record(payload) || typeof payload['model'] !== 'string' || !route.names.has(payload['model'])) {
      throw new Error('Unconfigured local model request');
    }
    const reply = await loopback(route.port, LOCAL_PATH, signal, body);
    const status = reply.statusCode ?? 500;
    if (status >= 300 && status < 400) {
      reply.destroy();
      throw new Error('A local model server returned a redirect');
    }
    return {
      status,
      headers: [{ name: 'content-type', value: 'application/json' }],
      body: Readable.toWeb(reply) as ReadableStream<Uint8Array>,
    };
  };
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export interface LocalServer {
  readonly provider: LocalSource;
  readonly port: number;
  readonly models: readonly string[];
}

interface Catalog {
  readonly json: unknown;
  readonly server: string;
}

export type Probe = (port: number, path: string) => Promise<Catalog | undefined>;

const probe: Probe = async (port, path) => {
  try {
    const response = await loopback(port, path, AbortSignal.timeout(1500));
    if (response.statusCode !== 200) {
      response.destroy();
      return undefined;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of response) {
      size += chunk.length;
      if (size > 1024 * 1024) return undefined;
      chunks.push(chunk);
    }
    return { json: JSON.parse(Buffer.concat(chunks).toString('utf8')), server: String(response.headers['server'] ?? '') };
  } catch {
    return undefined;
  }
};

function modelIds(ids: readonly unknown[]): string[] {
  return [...new Set(ids.filter((id): id is string => typeof id === 'string' && ModelName.is(id)))].sort();
}

async function inspect(provider: LocalSource, port: number, get: Probe): Promise<LocalServer | undefined> {
  if (provider === 'ollama') {
    const [catalog, running] = await Promise.all([get(port, '/api/tags'), get(port, '/api/ps')]);
    const tags = catalog?.json;
    if (!record(tags) || !Array.isArray(tags['models'])) return undefined;
    const ids = tags['models'].filter(record).filter((entry) => !entry['remote_host'] && !entry['remote_model'])
      .map((entry) => entry['name'] ?? entry['model']);
    const active = running?.json;
    const loaded = new Set(record(active) && Array.isArray(active['models'])
      ? active['models'].filter(record).map((entry) => entry['name'] ?? entry['model']) : []);
    const models = modelIds(ids).filter((id) => !/[:-]cloud$/i.test(id));
    models.sort((a, b) => Number(loaded.has(b)) - Number(loaded.has(a)));
    return { provider, port, models };
  }
  if (provider === 'lmstudio') {
    const native = (await get(port, '/api/v1/models'))?.json;
    if (record(native) && Array.isArray(native['models'])) {
      const loaded: unknown[] = [];
      const available: unknown[] = [];
      for (const entry of native['models'].filter(record)) {
        if (entry['type'] !== 'llm') continue;
        const capabilities = entry['capabilities'];
        if (record(capabilities) && capabilities['trained_for_tool_use'] === false) continue;
        const instances = entry['loaded_instances'];
        if (Array.isArray(instances) && instances.length) loaded.push(...instances.filter(record).map((instance) => instance['id']));
        else available.push(entry['key']);
      }
      return { provider, port, models: [...new Set([...modelIds(loaded), ...modelIds(available)])] };
    }
  }
  const catalog = (await get(port, '/v1/models'))?.json;
  const models = record(catalog) && Array.isArray(catalog['data']) ? catalog['data'].filter(record) : undefined;
  if (provider === 'lmstudio') {
    return models && { provider, port, models: modelIds(models.map((entry) => entry['id'])) };
  }
  // MLX lists its cache, not necessarily the active model. Sending a cache
  // ID can unload the running model or trigger a download.
  if (models?.some((entry) => entry['id'] === 'default_model' && entry['owned_by'] === 'puny-local-ai')) {
    return { provider: 'puny', port, models: ['default_model'] };
  }
  const health = await get(port, '/health');
  if (!health || !record(health.json) || health.json['status'] !== 'ok') return undefined;
  // With no HF cache, mlx_lm.server can send an empty model listing.
  if (!models && !health.server.startsWith('BaseHTTP/')) return undefined;
  return { provider: 'mlx', port, models: ['default_model'] };
}

export async function discoverLocal(provider?: LocalSource, port?: number, get: Probe = probe): Promise<LocalServer[]> {
  if (port !== undefined && (!provider || !Number.isInteger(port) || port < 1 || port > 65535)) {
    throw new Error('Use --port 1 through 65535 with a provider');
  }
  const sources = provider ? [provider] : LOCAL_SOURCES;
  const found = await Promise.all(sources.map((source) => inspect(source, port ?? LOCAL_PORTS[source], get)));
  return found.filter((entry): entry is LocalServer => entry !== undefined);
}
