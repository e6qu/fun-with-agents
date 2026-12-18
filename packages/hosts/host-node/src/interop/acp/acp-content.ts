// How ACP's shapes and an fwa session's meet (DESIGN 29.5): a prompt's content
// blocks as the text and images of a user message, a tool invocation as ACP's
// tool call, and how a turn stopped as ACP's stop reason. Functions of their
// arguments alone.

import { Buffer } from 'node:buffer';
import { err, ok } from '@fwa/core';
import type { AgentEvent, Result, StopCause, ToolInvocation } from '@fwa/core';
import type { Json } from '../payload-json.ts';

type StopReason = Extract<AgentEvent, { kind: 'stopped' }>['reason'];

/** A prompt as the session takes it: one text, and the images as bytes. */
export interface PromptMessage {
  readonly text: string;
  readonly images: readonly Uint8Array[];
}

function isObject(value: Json | undefined): value is { readonly [key: string]: Json } {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stringField(block: { readonly [key: string]: Json }, name: string): string | undefined {
  const value = block[name];
  return typeof value === 'string' ? value : undefined;
}

/**
 * The user message for a prompt's content blocks. Text is taken as it is. A
 * link to a resource is taken as its name and URI in the text: the agent does
 * not read the editor's files, so what the link names is for the agent to find
 * in its own workspace or not at all. An embedded resource's text is put into
 * the message with its URI. An image is decoded and checked by the session.
 * Audio and embedded bytes are refused: the session has no place for them.
 */
export function promptMessage(prompt: Json | undefined): Result<PromptMessage, string> {
  if (!Array.isArray(prompt)) return err('"prompt" must be a list of content blocks');
  const texts: string[] = [];
  const images: Uint8Array[] = [];
  for (const [index, block] of prompt.entries()) {
    if (!isObject(block)) return err(`prompt[${index}] must be a content block`);
    switch (block['type']) {
      case 'text': {
        const text = stringField(block, 'text');
        if (text === undefined) return err(`prompt[${index}] is a text block without "text"`);
        texts.push(text);
        break;
      }
      case 'resource_link': {
        const uri = stringField(block, 'uri');
        const name = stringField(block, 'name');
        if (uri === undefined || name === undefined) return err(`prompt[${index}] is a resource link without "uri" and "name"`);
        texts.push(`[${stringField(block, 'title') ?? name}](${uri})`);
        break;
      }
      case 'resource': {
        const resource = block['resource'];
        if (!isObject(resource)) return err(`prompt[${index}] is a resource block without "resource"`);
        const uri = stringField(resource, 'uri');
        const text = stringField(resource, 'text');
        if (uri === undefined) return err(`prompt[${index}] is a resource without "uri"`);
        if (text === undefined) return err(`prompt[${index}] is a resource of bytes (${uri}); only a resource of text is taken, and an image goes in an image block`);
        texts.push(`Contents of ${uri}:\n\n${text}`);
        break;
      }
      case 'image': {
        const data = stringField(block, 'data');
        if (data === undefined) return err(`prompt[${index}] is an image block without "data"`);
        images.push(new Uint8Array(Buffer.from(data, 'base64')));
        break;
      }
      case 'audio':
        return err(`prompt[${index}] is audio, which an fwa session does not take (promptCapabilities.audio is false)`);
      default:
        return err(`prompt[${index}] has no content type this agent takes: it takes text, resource_link, resource and image`);
    }
  }
  const text = texts.join('\n\n');
  if (text.trim() === '') return err('the prompt has no text: an fwa session takes a message with text, and images beside it');
  return ok({ text, images });
}

/** ACP's kind of tool call, from what the invocation does. It is what an editor picks an icon by. */
export function toolKind(invocation: ToolInvocation): string {
  switch (invocation.kind) {
    case 'File':
      switch (invocation.op.kind) {
        case 'Read':
        case 'List':
        case 'Stat':
        case 'DiffChild':
          return 'read';
        case 'Glob':
        case 'Grep':
          return 'search';
        case 'Remove':
          return 'delete';
        case 'Move':
          return 'move';
        default:
          return 'edit';
      }
    case 'Exec':
      return 'execute';
    case 'Fetch':
      return 'fetch';
    case 'LoadTools':
      return 'search';
    case 'Todo':
      return 'think';
    default:
      return 'other';
  }
}

/**
 * A tool call's title: its name, and the path or address it works on when it has one. No `locations` are given:
 * the paths are in the session's workspace, not the editor's, and an editor would open the wrong file.
 */
export function toolTitle(invocation: ToolInvocation): string {
  if (invocation.kind === 'Fetch') return `${invocation.tool} ${invocation.url}`;
  if (invocation.kind !== 'File') return invocation.tool;
  const op = invocation.op;
  switch (op.kind) {
    case 'Read':
    case 'Write':
    case 'Edit':
    case 'List':
    case 'Stat':
    case 'MakeDirectory':
    case 'Remove':
      return `${invocation.tool} ${op.path}`;
    case 'Move':
      return `${invocation.tool} ${op.from} to ${op.to}`;
    case 'Glob':
    case 'Grep':
      return `${invocation.tool} ${op.pattern}`;
    default:
      return invocation.tool;
  }
}

/** How a prompt's turn ended, for ACP: a stop reason, or an error, which is what ACP has for a turn that failed. */
export type PromptEnd = { readonly kind: 'Stopped'; readonly stopReason: string } | { readonly kind: 'Failed'; readonly message: string };

/**
 * The stop reason for a turn that stopped for `reason`, whose last model reply stopped for `last`. A turn the client
 * cancelled ends `cancelled` however it stopped, as ACP requires.
 */
export function promptEnd(reason: StopReason, last: StopCause | undefined, cancelled: boolean): PromptEnd {
  if (cancelled) return { kind: 'Stopped', stopReason: 'cancelled' };
  if (reason.kind === 'Failed' || reason.kind === 'Completed') {
    if (last?.kind === 'Refusal') return { kind: 'Stopped', stopReason: 'refusal' };
    if (last?.kind === 'MaxOutputTokens') return { kind: 'Stopped', stopReason: 'max_tokens' };
  }
  switch (reason.kind) {
    case 'Completed':
      return { kind: 'Stopped', stopReason: 'end_turn' };
    case 'Blocked':
      // The agent ended its turn itself, and its reason is in what it said: ACP has no stop reason closer than this.
      return { kind: 'Stopped', stopReason: 'end_turn' };
    case 'UserStopped':
    case 'Cancelled':
      return { kind: 'Stopped', stopReason: 'cancelled' };
    case 'LimitReached':
      // ACP has two limits: tokens, and requests to the model. The session's other bounds (time, spend, tool calls) stop the turn as a bound on its work does.
      return { kind: 'Stopped', stopReason: reason.bound === 'TokensPerSession' ? 'max_tokens' : 'max_turn_requests' };
    case 'LoopDetected':
      return { kind: 'Failed', message: `the turn was stopped: the agent repeated itself (${reason.pattern})` };
    case 'HookFailed':
      return { kind: 'Failed', message: `the turn was stopped: hook ${reason.hook} failed` };
    case 'Failed':
    case 'CoreFault':
    case 'RecoveryFailed':
      return { kind: 'Failed', message: `the turn failed (${reason.kind}): ${reason.detail}` };
  }
}
