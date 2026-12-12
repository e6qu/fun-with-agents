// What arrives from the network: URLs and redirect locations the egress proxy
// judges before it sends, and the answers of MCP servers.

import { jsonPayload } from '../../../packages/agent/core/src/index.ts';
import type { EgressRequest, EgressResponse, HttpHeader, HttpsUrl, MediaType } from '../../../packages/agent/core/src/index.ts';
import { formatHttpsUrl, isHeaderValue, isNormalHttpsUrl, normalisePath, parseHttpsUrl, redirectStep, resolveLocation } from '../../../packages/egress/egress/src/pure/index.ts';
import { paramHeaders, paramHeaderValues, readAccepted, readCallResult, readDiscovery, readHandshake, readToolsPage } from '../../../packages/agent/ext/src/index.ts';
import { holds, textInput } from '../harness.ts';
import type { Target } from '../harness.ts';
import { mutateJson, mutateText, nestText, randomJson, randomText } from '../mutate.ts';
import type { Random } from '../random.ts';

// --- URLs and redirects ---------------------------------------------------------------------

const URL_PIECES = ['https://', 'HTTPS://', 'http://', '//', '/', '..', '.', '%2e', '%2E', '%2f', '%5c', '%3B', ';', '?', '#', '@', ':443', ':80', '%41', '%7e', '%00', '%', '%zz', 'api.example.com', 'example.com', '127.0.0.1', '0x7f.1', '[::1]', 'a', 'b', '~', '!', "'", '(', ')', '*', '+', ',', '=', '&', '$'];

function urlText(random: Random): string {
  let out = random.weighted([[6, 'https://api.example.com'], [1, 'https://'], [1, '']]);
  if (random.chance(0.8)) out += '/';
  for (let i = random.size(3, 30); i > 0; i--) out += random.chance(0.4) ? random.pick(['/', 'a', 'b', '..', '.']) : random.pick(URL_PIECES);
  return random.chance(0.2) ? mutateText(random, out, URL_PIECES) : out;
}

function baseUrl(random: Random): HttpsUrl {
  const parsed = parseHttpsUrl(urlText(random));
  return parsed.ok ? parsed.value : { host: 'api.example.com' as HttpsUrl['host'], path: '/a/b', query: '' };
}

/**
 * Any URL is parsed to a normal URL or a denial; the normal URL is what it
 * formats to, and a WHATWG URL parser (what a transport would use) reads the
 * same host and path from that text. A redirect's location resolves to a
 * normal URL or a denial, and a redirect never carries credentials to
 * another host.
 */
const urls: Target = {
  name: 'egress.url',
  about: 'URLs and redirect locations judged by the egress proxy',
  generate: (random) => JSON.stringify({ url: urlText(random), base: baseUrl(random), location: random.chance(0.7) ? urlText(random).replace(/^https:\/\/api\.example\.com/, random.pick(['', '//other.example.com', 'https://api.example.com'])) : randomText(random, random.size(3, 30)), status: random.pick([200, 301, 302, 303, 307, 308]) }),
  check: (input) => {
    const raw: unknown = JSON.parse(textInput(input));
    if (typeof raw !== 'object' || raw === null) return;
    const { url, base, location, status } = raw as { url: string; base: HttpsUrl; location: string; status: number };
    const parsed = parseHttpsUrl(url);
    if (parsed.ok) {
      const text = formatHttpsUrl(parsed.value);
      holds(isNormalHttpsUrl(parsed.value), () => `${url} parsed to a URL that is not normal: ${text}`);
      const path = normalisePath(parsed.value.path);
      holds(path.ok && path.value === parsed.value.path, () => `normalising ${parsed.value.path} again changed it`);
      let whatwg: URL | undefined;
      try {
        whatwg = new URL(text);
      } catch {
        whatwg = undefined;
      }
      holds(whatwg !== undefined, () => `a URL the proxy accepts is not a URL: ${text}`);
      if (whatwg !== undefined) {
        holds(whatwg.hostname === parsed.value.host, () => `the proxy judged host ${parsed.value.host}, a transport would send to ${whatwg.hostname}: ${text}`);
        holds(whatwg.pathname === parsed.value.path, () => `the proxy judged path ${parsed.value.path}, a transport would send ${whatwg.pathname}: ${text}`);
      }
    }
    if (typeof base !== 'object' || !isNormalHttpsUrl(base)) return;
    const resolved = resolveLocation(base, location);
    if (resolved.ok) holds(isNormalHttpsUrl(resolved.value), () => `${location} resolved to a URL that is not normal`);
    const previous: EgressRequest = {
      caller: { kind: 'Tool', effect: 'e1' as never },
      role: 'coder' as never,
      method: 'POST',
      url: base,
      headers: [{ name: 'Authorization', value: 'Bearer x' }, { name: 'Content-Type', value: 'text/plain' }],
      body: { kind: 'Body', payload: jsonPayload('{}') },
    };
    const step = redirectStep(previous, status, [{ name: 'Location', value: location }]);
    if (step.kind === 'Follow' && step.request.url.host !== base.host) {
      holds(!step.request.headers.some((header) => header.name.toLowerCase() === 'authorization'), () => `a redirect to ${step.request.url.host} carries the credentials for ${base.host}`);
    }
  },
};

// --- MCP --------------------------------------------------------------------------------------

const MCP_WORDS = ['jsonrpc', '2.0', 'id', 'result', 'error', 'code', 'message', 'data', 'tools', 'name', 'description', 'inputSchema', 'outputSchema', 'properties', 'type', 'string', 'integer', 'boolean', 'x-mcp-header', 'content', 'text', 'isError', 'structuredContent', 'resultType', 'complete', 'input_required', 'nextCursor', 'supportedVersions', 'protocolVersion', '2026-07-28', '2025-06-18', 'supported'];

function inputSchema(random: Random, depth: number): unknown {
  const properties: { [name: string]: unknown } = {};
  for (let i = random.size(2, 6); i > 0; i--) {
    const name = random.pick(['a', 'b', 'path', 'q', '__proto__', 'x y']);
    const type = random.pick(['string', 'integer', 'boolean', 'object', 'array']);
    const node: { [key: string]: unknown } = { type };
    if (random.chance(0.4)) node['x-mcp-header'] = random.pick(['Region', 'X', 'a b', 'Région', 'region', 'Tenant-Id']);
    if (type === 'object' && depth > 0) node['properties'] = (inputSchema(random, depth - 1) as { properties: unknown }).properties;
    Object.defineProperty(properties, name, { value: node, enumerable: true, writable: true, configurable: true });
  }
  return { type: 'object', properties };
}

function rpcMessage(random: Random, id: number): unknown {
  return random.weighted<() => unknown>([
    [3, () => ({ jsonrpc: '2.0', id, result: { tools: Array.from({ length: random.size(1, 5) }, () => ({ name: random.pick(['read', 'write', 'q']), description: 'd', inputSchema: inputSchema(random, 3) })), nextCursor: random.chance(0.3) ? 'c' : undefined } })],
    [3, () => ({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: randomText(random, 10) }, { type: 'image', data: 'AA==' }], isError: random.chance(0.2), structuredContent: random.chance(0.3) ? { a: 1 } : undefined } })],
    [2, () => ({ jsonrpc: '2.0', id, result: { protocolVersion: random.pick(['2025-06-18', '2026-07-28', 'x']), supportedVersions: ['2026-07-28', '2025-06-18'] } })],
    [2, () => ({ jsonrpc: '2.0', id, error: { code: random.pick([-32020, -32021, -32022, -32600, 1]), message: 'm', data: { supported: ['2025-06-18'] } } })],
    [1, () => ({ jsonrpc: '2.0', method: 'notifications/progress', params: {} })],
  ])();
}

function mcpBody(random: Random, id: number, stream: boolean): string {
  const messages = Array.from({ length: 1 + random.size(1, 4) }, () => rpcMessage(random, random.chance(0.8) ? id : id + 1));
  const message = messages[0];
  if (!stream) {
    return random.weighted<() => string>([
      [3, () => JSON.stringify(message)],
      [3, () => JSON.stringify(mutateJson(random, message, MCP_WORDS)) ?? 'null'],
      [2, () => mutateText(random, JSON.stringify(message), MCP_WORDS.map((word) => JSON.stringify(word)))],
      [1, () => nestText(random, JSON.stringify(message), random.between(1000, 100_000), 'properties')],
      [1, () => {
        const levels = random.between(1000, 50_000);
        return `{"jsonrpc":"2.0","id":${id},"result":{"tools":[{"name":"t","inputSchema":${'{"properties":{"a":'.repeat(levels)}{}${'}}'.repeat(levels)}}]}}`;
      }],
    ])();
  }
  const events = messages.map((one) => `${random.chance(0.2) ? ': comment\n' : ''}${random.chance(0.2) ? 'id: 1\n' : ''}data: ${JSON.stringify(one)}\n`).join(random.pick(['\n', '\r\n', '\r']));
  return random.chance(0.5) ? events : mutateText(random, events, ['data:', 'data: ', '\n', '\r', '\r\n', ': ', 'event: message\n']);
}

/**
 * Any answer of a server is read to its result or an `McpFault`; the headers
 * a tool's schema asks for are found or refused, and a header made from any
 * argument is a valid header value, so no argument can add a header line.
 */
const mcp: Target = {
  name: 'mcp',
  about: 'answers of MCP servers, and the headers their tool schemas ask for',
  generate: (random) => {
    const id = random.between(1, 5);
    const stream = random.chance(0.4);
    const headers: HttpHeader[] = [{ name: 'Content-Type', value: stream ? 'text/event-stream' : random.pick(['application/json', 'text/plain']) }];
    if (random.chance(0.3)) headers.push({ name: 'Mcp-Session-Id', value: random.pick(['abc', '', 'a b', 'x'.repeat(600)]) });
    const args = JSON.stringify(randomJson(random, 3)) ?? '{}';
    return JSON.stringify({ id, status: random.weighted([[12, 200], [1, 202], [1, 400], [1, 404], [1, 500]]), headers, body: mcpBody(random, id, stream), args: random.chance(0.5) ? `{"a":${JSON.stringify(randomText(random, 8))},"b":${random.below(100)},"path":"x\\r\\nInjected: 1"}` : args });
  },
  check: (input) => {
    const raw: unknown = JSON.parse(textInput(input));
    if (typeof raw !== 'object' || raw === null) return;
    const { id, status, headers, body, args } = raw as { id: number; status: number; headers: HttpHeader[]; body: string; args: string };
    const response: EgressResponse = { status, headers, body: { mediaType: 'application/json' as MediaType, bytes: new TextEncoder().encode(body) } };
    readDiscovery(response, id);
    readHandshake(response, id);
    readAccepted(response);
    readCallResult(response, id);
    const page = readToolsPage(response, id);
    if (!page.ok) return;
    for (const tool of page.value.tools) {
      const declared = paramHeaders(tool.inputSchema);
      if (!declared.ok) continue;
      const values = paramHeaderValues(declared.value, args);
      if (!values.ok) continue;
      for (const header of values.value) holds(isHeaderValue(header.value), () => `an argument made the header value ${JSON.stringify(header.value)}`);
    }
  },
};

export const networkTargets: readonly Target[] = [urls, mcp];
