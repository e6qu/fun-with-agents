// A stand-in for another agent (Claude Code, pi, ...), for the tests of the
// baseline runner (`protected/harness/baseline.ts`). It does what such an
// agent does, in the plainest way: one model call through the egress proxy it
// is given, then the served tools of the MCP settings it is given, over
// standard input and output. For a task named in STAND_IN_SOLVE it reads the
// files the task's reference patch changes and applies the patch; for any
// other it changes nothing. Not a test file.
//
// usage: node stand-in-agent.ts --task <id> --mcp-config <file> --egress <url> --model <model>
// with the proxy's token in STAND_IN_TOKEN.

import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import process from 'node:process';
import { parseArgs } from 'node:util';

const { values } = parseArgs({ options: { task: { type: 'string' }, 'mcp-config': { type: 'string' }, egress: { type: 'string' }, model: { type: 'string' } } });
const task = values.task ?? '';
const egress = values.egress ?? '';
const token = process.env['STAND_IN_TOKEN'] ?? '';
if (task === '' || egress === '' || token === '' || values['mcp-config'] === undefined || values.model === undefined) throw new Error('usage: stand-in-agent.ts --task <id> --mcp-config <file> --egress <url> --model <model>, with STAND_IN_TOKEN');

// One model call, as an agent's first turn is: the proxy charges it to the run.
const answer = await fetch(`${egress}/v1/messages`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', 'anthropic-version': '2023-06-01', 'x-api-key': token },
  body: JSON.stringify({ model: values.model, max_tokens: 1000, messages: [{ role: 'user', content: `Task ${task}` }] }),
});
if (!answer.ok) throw new Error(`the model call through the proxy failed: ${answer.status} ${await answer.text()}`);
await answer.text();

const settings = JSON.parse(readFileSync(values['mcp-config'], 'utf8')) as { mcpServers: { fwa: { command: string; args: string[] } } };
const server = spawn(settings.mcpServers.fwa.command, settings.mcpServers.fwa.args, { stdio: ['pipe', 'pipe', 'inherit'] });
const waiting = new Map<number, (message: { result?: { isError?: boolean; content?: { text?: string }[] }; error?: unknown }) => void>();
let buffered = '';
server.stdout.on('data', (chunk: Buffer) => {
  buffered += chunk.toString('utf8');
  let end = buffered.indexOf('\n');
  while (end >= 0) {
    const line = buffered.slice(0, end);
    buffered = buffered.slice(end + 1);
    end = buffered.indexOf('\n');
    if (line.trim() === '') continue;
    const message = JSON.parse(line) as { id?: number; result?: { isError?: boolean; content?: { text?: string }[] }; error?: unknown };
    if (typeof message.id === 'number') waiting.get(message.id)?.(message);
  }
});
let next = 0;
function ask(method: string, params: unknown): Promise<{ result?: { isError?: boolean; content?: { text?: string }[] }; error?: unknown }> {
  next += 1;
  const id = next;
  server.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  return new Promise((done) => waiting.set(id, done));
}
async function tool(name: string, args: unknown): Promise<string> {
  const reply = await ask('tools/call', { name, arguments: args });
  const text = reply.result?.content?.map((part) => part.text ?? '').join('') ?? '';
  if (reply.error !== undefined || reply.result?.isError === true) throw new Error(`${name} failed: ${JSON.stringify(reply.error) ?? text}`);
  return text;
}

await ask('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'stand-in-agent', version: '1' } });
server.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} })}\n`);

const solve = (process.env['STAND_IN_SOLVE'] ?? '').split(',');
if (solve.includes(task)) {
  const coding = resolve(import.meta.dirname, '../protected/coding');
  const directory = ['dev', 'held-out'].map((set) => join(coding, set, task)).find((candidate) => existsSync(candidate));
  if (directory === undefined) throw new Error(`there is no coding task ${task}`);
  const patch = readFileSync(join(directory, 'reference.patch'), 'utf8');
  // The served tools refuse a write to a file not read first, as they would ours.
  for (const match of patch.matchAll(/^--- a\/(.+)$/gm)) await tool('read_file', { path: `/workspace/${match[1]}` });
  process.stdout.write(`${await tool('apply_patch', { patch })}\n`);
} else {
  process.stdout.write(`${await tool('list_dir', { path: '/workspace' })}\n`);
}
server.stdin.end();
await new Promise((done) => server.on('close', done));
