// Prompt templates as user commands (30.2, PJ2). A template is a Markdown file
// `<name>.md` in the configured directory of the workspace; the user runs it
// as `/name args`, in chat, in the web client or over the client protocol,
// and what it expands to is sent as their message. Templates are the user's
// own text: the agent never runs one, and nothing is read unless the
// configuration names the directory.
//
// A template may open with front matter giving a `description` and an
// `argument-hint`; any other key is refused, so a template written for a tool
// that reads more keys says why it cannot be used rather than lose them.
//
// Templates are read from the layer the main agent works in when the command
// is run, so one the agent or the user has just written is there. A file in
// the directory whose name is not a command name followed by `.md` (a
// README.md, say) is not a template and is not listed.

import { WorkspacePath, err, expandTemplate, isTemplateName, none, ok, parseUserCommand, some, utf8Decode } from '@fwa/core';
import type { FsReply, Option, Priority, Result, TraceContext } from '@fwa/core';
import { client, frontMatterValue, parseFrontMatter } from '@fwa/codec';
import { MAIN_AGENT } from '../session/session.ts';
import type { Session } from '../session/session.ts';

/** What reading templates needs of a session. */
export type TemplateSession = Pick<Session, 'promptTemplates' | 'viewWorkspace' | 'sendIn'>;

/** The keys a template's front matter may have. */
const TEMPLATE_KEYS: readonly string[] = ['description', 'argument-hint'];

/** The longest description listed: a template's first line can be long. */
const DESCRIPTION_CHARACTERS = 160;

interface Template {
  readonly entry: client.CommandEntry;
  /** The text to expand, without its front matter, when the template can be used. */
  readonly body: string;
}

function oneLine(text: string): string {
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length > DESCRIPTION_CHARACTERS ? `${line.slice(0, DESCRIPTION_CHARACTERS - 1)}…` : line;
}

/** A template's own text, checked: UTF-8, front matter of the known keys, a body that is not empty. */
function template(name: string, path: WorkspacePath, reply: FsReply): Template {
  const unusable = (problem: string): Template => ({ entry: { kind: 'Unusable', name, problem }, body: '' });
  if (reply.kind === 'FsFailed') return unusable(`${path} could not be read: ${reply.error.kind}`);
  if (reply.kind !== 'ReadDone') throw new Error(`the workspace answered a read with ${reply.kind}`);
  if (reply.info.size > client.MAX_FILE_PIECE) return unusable(`${path} is ${reply.info.size} bytes, and a template may have at most ${client.MAX_FILE_PIECE}`);
  const decoded = utf8Decode(reply.content.bytes);
  if (decoded.kind !== 'Text') return unusable(`${path} is not UTF-8 text`);
  const split = parseFrontMatter(decoded.text);
  if (!split.ok) return unusable(`${path} has front matter that cannot be read at ${split.error.path}: expected ${split.error.expected}, found ${split.error.found}`);
  const body = split.value.body.trim();
  if (body === '') return unusable(`${path} has no text after its front matter`);
  let description = oneLine(body.split('\n')[0] ?? '');
  let argumentHint = '';
  if (split.value.kind === 'FrontMatter') {
    const matter = split.value.matter;
    for (const [key, value] of matter.entries) {
      if (!TEMPLATE_KEYS.includes(key)) return unusable(`${path} has the front matter key "${key}"; a template may have only ${TEMPLATE_KEYS.join(' and ')}`);
      if (value.kind !== 'Text') return unusable(`${path}: "${key}" must be text`);
    }
    const given = frontMatterValue(matter, 'description');
    if (given !== undefined && given.kind === 'Text') description = oneLine(given.text);
    const hint = frontMatterValue(matter, 'argument-hint');
    if (hint !== undefined && hint.kind === 'Text') argumentHint = oneLine(hint.text);
  }
  return { entry: { kind: 'Usable', name, description, argumentHint }, body };
}

/** The name of the command a file is, when it is one: `<name>.md`. */
function commandName(path: WorkspacePath): string | undefined {
  const base = WorkspacePath.base(path);
  if (!base.endsWith('.md')) return undefined;
  const name = base.slice(0, -3);
  return isTemplateName(name) ? name : undefined;
}

async function readTemplates(session: TemplateSession): Promise<{ readonly directory: client.CommandList['directory']; readonly templates: readonly Template[] }> {
  const configured = session.promptTemplates();
  if (configured.kind === 'None') return { directory: none, templates: [] };
  const listed = await session.viewWorkspace(MAIN_AGENT, { kind: 'List', path: configured.path });
  if (listed.kind === 'FsFailed') {
    // A directory not made yet holds no templates; any other failure is the session's to report.
    if (listed.error.kind === 'NotFound') return { directory: some(configured.path), templates: [] };
    throw new Error(`the prompt template directory ${configured.path} cannot be listed: ${listed.error.kind}`);
  }
  if (listed.kind !== 'Listed') throw new Error(`the workspace answered a listing with ${listed.kind}`);
  const files = listed.entries
    .filter((entry) => entry.kind === 'File' && WorkspacePath.parent(entry.path) === configured.path)
    .flatMap((entry) => {
      const name = commandName(entry.path);
      return name === undefined ? [] : [{ name, path: entry.path }];
    })
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const templates: Template[] = [];
  for (const file of files) {
    const reply = await session.viewWorkspace(MAIN_AGENT, { kind: 'Read', path: file.path, offset: 0, length: client.MAX_FILE_PIECE });
    templates.push(template(file.name, file.path, reply));
  }
  return { directory: some(configured.path), templates };
}

/** Every command, in name order; one that cannot be used is listed with the reason. */
export async function listUserCommands(session: TemplateSession): Promise<client.CommandList> {
  const read = await readTemplates(session);
  return { directory: read.directory, commands: read.templates.map((entry) => entry.entry) };
}

/** The commands as a person reads them: one line each, or where none are. */
export function describeUserCommands(list: client.CommandList): string {
  if (list.directory.kind === 'None') return 'No commands: no prompt template directory is configured (promptTemplates).';
  if (list.commands.length === 0) return `No commands: ${list.directory.value} holds no templates (<name>.md).`;
  const lines = [`The commands, from ${list.directory.value}:`];
  for (const entry of list.commands) {
    if (entry.kind === 'Usable') lines.push(`  /${entry.name}${entry.argumentHint === '' ? '' : ` ${entry.argumentHint}`}  ${entry.description}`);
    else lines.push(`  /${entry.name}  cannot be used: ${entry.problem}`);
  }
  return lines.join('\n');
}

/** Why a line was not sent as a command. `NotACommand`: it is an ordinary message. */
export type UserCommandRefusal = { readonly kind: 'NotACommand' } | { readonly kind: 'Refused'; readonly detail: string };

/**
 * What a command line expands to: the template it names, with its arguments.
 * Nothing is sent. An unknown command is refused with the list of commands.
 */
export async function expandUserCommand(session: TemplateSession, line: string): Promise<Result<client.CommandSent, UserCommandRefusal>> {
  const command = parseUserCommand(line);
  if (!command.ok) return err({ kind: 'NotACommand' });
  const read = await readTemplates(session);
  const found = read.templates.find((entry) => entry.entry.name === command.value.name);
  const list = { directory: read.directory, commands: read.templates.map((entry) => entry.entry) };
  if (found === undefined) return err({ kind: 'Refused', detail: `there is no command /${command.value.name}. ${describeUserCommands(list)}` });
  if (found.entry.kind === 'Unusable') return err({ kind: 'Refused', detail: `/${command.value.name} cannot be used: ${found.entry.problem}` });
  const text = expandTemplate(command.value.name, found.body, command.value.args);
  if (!text.ok) return err({ kind: 'Refused', detail: text.error });
  return ok({ name: command.value.name, text: text.value });
}

/** Runs a command: what it expands to is sent as a user message, whose turn continues `trace` (OB2). */
export async function runUserCommand(session: TemplateSession, line: string, priority: Priority, trace: Option<TraceContext>): Promise<Result<client.CommandSent, UserCommandRefusal>> {
  const expanded = await expandUserCommand(session, line);
  if (!expanded.ok) return expanded;
  const sent = session.sendIn(trace, expanded.value.text, priority);
  return sent.ok ? expanded : err({ kind: 'Refused', detail: sent.error });
}
