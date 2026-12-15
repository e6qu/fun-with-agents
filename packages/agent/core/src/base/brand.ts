// Branded identifiers and refined values (design 19.1). A branded value can be
// created only by its parser, which is a type predicate, so no type assertion
// is needed anywhere.

import { err, ok } from './result.ts';
import type { Result } from './result.ts';

declare const brandTag: unique symbol;

export type Brand<T, Name extends string> = T & { readonly [brandTag]: Name };

export interface BrandError {
  readonly brand: string;
  readonly expected: string;
  readonly found: string;
}

interface StringBrand<Name extends string> {
  readonly is: (text: string) => text is Brand<string, Name>;
  readonly parse: (text: string) => Result<Brand<string, Name>, BrandError>;
}

function stringBrand<Name extends string>(name: Name, pattern: RegExp, expected: string): StringBrand<Name> {
  const is = (text: string): text is Brand<string, Name> => pattern.test(text);
  const parse = (text: string): Result<Brand<string, Name>, BrandError> =>
    is(text) ? ok(text) : err({ brand: name, expected, found: text.length > 80 ? `${text.slice(0, 80)}…` : text });
  return { is, parse };
}

interface IntBrand<Name extends string> {
  readonly is: (value: number) => value is Brand<number, Name>;
  readonly parse: (value: number) => Result<Brand<number, Name>, BrandError>;
}

function nonNegativeInt<Name extends string>(name: Name): IntBrand<Name> {
  const is = (value: number): value is Brand<number, Name> => Number.isSafeInteger(value) && value >= 0;
  const parse = (value: number): Result<Brand<number, Name>, BrandError> =>
    is(value) ? ok(value) : err({ brand: name, expected: 'a non-negative safe integer', found: String(value) });
  return { is, parse };
}

const SEGMENT = '[A-Za-z0-9][A-Za-z0-9_-]{0,63}';

/** An actor: agent, workflow, directory or project memory. Dots separate parent from child. */
export type ActorId = Brand<string, 'ActorId'>;
export const ActorId = stringBrand('ActorId', new RegExp(`^${SEGMENT}(\\.${SEGMENT}){0,15}$`), 'dot-separated segments of [A-Za-z0-9_-]');

export type SessionId = Brand<string, 'SessionId'>;
export const SessionId = stringBrand('SessionId', new RegExp(`^${SEGMENT}$`), 'one segment of [A-Za-z0-9_-]');

/** Identifies one effect and is its idempotency key. Derived from actor id and event sequence. */
export type EffectId = Brand<string, 'EffectId'>;
export const EffectId = stringBrand('EffectId', /^[A-Za-z0-9][A-Za-z0-9_.:#-]{0,255}$/, 'an effect id');
export type IdempotencyKey = EffectId;

/** The id a model gives a tool call. */
export type CallId = Brand<string, 'CallId'>;
export const CallId = stringBrand('CallId', /^[\x21-\x7e]{1,256}$/, 'printable ASCII, 1 to 256 characters');

/** A program run is identified by the effect that started it. */
export type ExecutionId = EffectId;
export const ExecutionId = EffectId;

export type LayerId = Brand<string, 'LayerId'>;
export const LayerId = stringBrand('LayerId', /^[A-Za-z0-9][A-Za-z0-9_.:#-]{0,255}$/, 'a layer id');

export type ToolName = Brand<string, 'ToolName'>;
export const ToolName = stringBrand('ToolName', /^[a-z][a-z0-9_]{0,63}$/, 'lower-case letters, digits and underscores');

/** A hook filter's tool: an exact tool name, or a glob over names where `*` is any run of characters and `?` one (26.4). */
export type ToolPattern = Brand<string, 'ToolPattern'>;
export const ToolPattern = stringBrand('ToolPattern', /^[a-z0-9_*?]{1,64}$/, 'a tool name, or a glob of lower-case letters, digits, underscores, * and ?');

export type ToolSource = Brand<string, 'ToolSource'>;
export const ToolSource = stringBrand('ToolSource', /^[a-z][a-z0-9_-]{0,63}$/, 'a tool source name');

export type RoleName = Brand<string, 'RoleName'>;
export const RoleName = stringBrand('RoleName', /^[a-z][a-z0-9-]{0,63}$/, 'lower-case letters, digits and hyphens');

export type HookName = Brand<string, 'HookName'>;
export const HookName = stringBrand('HookName', /^[a-z][a-z0-9_-]{0,63}$/, 'a hook name');

/** The name a decision service is configured under (27.2); each decision point names the one it asks. */
export type DecisionServiceName = Brand<string, 'DecisionServiceName'>;
export const DecisionServiceName = stringBrand('DecisionServiceName', /^[a-z][a-z0-9_-]{0,63}$/, 'a decision service name');

export type SecretId = Brand<string, 'SecretId'>;
export const SecretId = stringBrand('SecretId', /^[A-Za-z][A-Za-z0-9_-]{0,63}$/, 'a secret id');

export type ModelName = Brand<string, 'ModelName'>;
export const ModelName = stringBrand('ModelName', /^[A-Za-z0-9][A-Za-z0-9_.:@\/-]{0,127}$/, 'a model name');

export type Sha256 = Brand<string, 'Sha256'>;
export const Sha256 = stringBrand('Sha256', /^[0-9a-f]{64}$/, '64 lower-case hex digits');

/** A DNS host name: exact, lower-case, no wildcards and no IP literals (24.2). */
export type HostName = Brand<string, 'HostName'>;
export const HostName = stringBrand(
  'HostName',
  /^(?=.{1,253}$)(?!.*\.\d+$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]([a-z0-9-]{0,61}[a-z0-9])?$/,
  'a lower-case DNS name with at least two labels',
);

export type MediaType = Brand<string, 'MediaType'>;
export const MediaType = stringBrand('MediaType', /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+(;.*)?$/i, 'a media type');

export type EventSeq = Brand<number, 'EventSeq'>;
export const EventSeq = nonNegativeInt('EventSeq');

/** Milliseconds since the Unix epoch. Time enters the core only as data. */
export type Millis = Brand<number, 'Millis'>;
export const Millis = nonNegativeInt('Millis');

export type TokenCount = Brand<number, 'TokenCount'>;
export const TokenCount = nonNegativeInt('TokenCount');

/** Money in millionths of a US dollar, so spend is integer arithmetic. */
export type MicroUsd = Brand<number, 'MicroUsd'>;
export const MicroUsd = nonNegativeInt('MicroUsd');

export type Count = Brand<number, 'Count'>;
export const Count = nonNegativeInt('Count');

/** An absolute, normalised path inside a workspace. */
export type WorkspacePath = Brand<string, 'WorkspacePath'>;

function isWorkspacePath(text: string): text is WorkspacePath {
  if (text === '/') return true;
  if (!text.startsWith('/') || text.endsWith('/')) return false;
  if (text.length > 4096 || text.includes('\0')) return false;
  for (const segment of text.slice(1).split('/')) {
    if (segment === '' || segment === '.' || segment === '..' || segment.length > 255) return false;
  }
  return true;
}

export const WorkspacePath = {
  is: isWorkspacePath,
  root: resolveFromRoot('/'),
  /** Accepts only a path that is already absolute and normalised. */
  parse(text: string): Result<WorkspacePath, BrandError> {
    return isWorkspacePath(text)
      ? ok(text)
      : err({ brand: 'WorkspacePath', expected: 'an absolute, normalised path', found: text.slice(0, 80) });
  },
  /** Resolves `input` against `base`, normalising `.` and `..`. Leaving the root is an error. */
  resolve(base: WorkspacePath, input: string): Result<WorkspacePath, BrandError> {
    const failure = (expected: string): Result<WorkspacePath, BrandError> =>
      err({ brand: 'WorkspacePath', expected, found: input.slice(0, 80) });
    if (input === '') return failure('a non-empty path');
    if (input.includes('\0')) return failure('a path without NUL');
    const start = input.startsWith('/') ? [] : base === '/' ? [] : base.slice(1).split('/');
    const out = [...start];
    for (const segment of input.split('/')) {
      if (segment === '' || segment === '.') continue;
      if (segment === '..') {
        if (out.length === 0) return failure('a path inside the workspace root');
        out.pop();
        continue;
      }
      if (segment.length > 255) return failure('path segments of at most 255 characters');
      out.push(segment);
    }
    const text = `/${out.join('/')}`;
    return isWorkspacePath(text) ? ok(text) : failure('an absolute, normalised path');
  },
  parent(path: WorkspacePath): WorkspacePath {
    const cut = path.lastIndexOf('/');
    const text = cut <= 0 ? '/' : path.slice(0, cut);
    return isWorkspacePath(text) ? text : WorkspacePath.root;
  },
  base(path: WorkspacePath): string {
    return path === '/' ? '' : path.slice(path.lastIndexOf('/') + 1);
  },
  /** True when `path` is `prefix` itself or lies beneath it. */
  within(path: WorkspacePath, prefix: WorkspacePath): boolean {
    return prefix === '/' || path === prefix || path.startsWith(`${prefix}/`);
  },
};

function resolveFromRoot(text: string): WorkspacePath {
  if (isWorkspacePath(text)) return text;
  throw new Error(`not a workspace path: ${text}`);
}
