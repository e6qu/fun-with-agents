// The ledger of `fwa egress serve` (29.4, E9): what each call through the
// proxy did, one JSON line each, appended and flushed to disk before the next
// step of the call is taken. A proxy started again on the same directory reads
// it and continues against the budgets already used, so a restart frees
// nothing. A lock on the directory keeps a second process from counting beside
// the first.
//
// A process killed in the middle of a call leaves that call without its end.
// It is counted as a hop that was sent (its `Sending` line) and charged the
// most it could have cost (its `Call` line), never as nothing. Only the last
// line can be cut short by a kill; one that does not parse anywhere else means
// the file is not this ledger, and the proxy does not start.

import { closeSync, existsSync, fdatasyncSync, mkdirSync, openSync, readFileSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { fields, integer, oneOf, parseJson, string, tagged, wire } from '@fwa/codec';
import type { Codec } from '@fwa/codec';
import { none, some } from '@fwa/core';
import type { EffectId, EgressRecord, EgressUsage, MicroUsd, Option, RoleName } from '@fwa/core';
import { addUsage, usageOfRecord, ZERO_USAGE } from '@fwa/egress';
import type { EdgeLedger, EdgeSpendSource, EgressUsageSnapshot } from '@fwa/egress';
import { takeProcessLock } from '../sandbox/process-lock.ts';

export type LedgerEntry =
  | { readonly kind: 'Call'; readonly call: EffectId; readonly at: number; readonly role: RoleName; readonly model: string; readonly bound: MicroUsd }
  /** The call set no output limit, and the proxy wrote this one into its body before sending it (29.3). It follows the call's `Call`. */
  | { readonly kind: 'OutputLimitInserted'; readonly call: EffectId; readonly field: 'max_tokens' | 'max_output_tokens'; readonly tokens: number }
  | { readonly kind: 'Sending'; readonly call: EffectId; readonly record: EgressRecord }
  | { readonly kind: 'Record'; readonly call: EffectId; readonly record: EgressRecord }
  | {
      readonly kind: 'Spent';
      readonly call: EffectId;
      readonly amount: MicroUsd;
      readonly source: 'Reported' | 'Bounded' | 'NotBilled';
      /** The counts read from the response; all zero unless the source is `Reported`. */
      readonly input: number;
      readonly output: number;
      readonly cacheRead: number;
      readonly cacheWrite: number;
      readonly detail: string;
    }
  /** What an egress hook said about a call, for whoever reads the ledger. The decision itself is in the call's records. */
  | { readonly kind: 'Hook'; readonly call: EffectId; readonly point: 'BeforeEgress' | 'AfterEgress'; readonly hook: string; readonly outcome: string }
  /** The proxy stopped taking calls, and why. It does not take them again from this directory. */
  | { readonly kind: 'Stopped'; readonly reason: string };

const entryCodec: Codec<LedgerEntry> = tagged<LedgerEntry, 'kind'>('kind', {
  Call: { call: wire.effectId, at: integer, role: wire.roleName, model: string, bound: wire.microUsd },
  OutputLimitInserted: { call: wire.effectId, field: oneOf(['max_tokens', 'max_output_tokens']), tokens: integer },
  Sending: { call: wire.effectId, record: wire.egressRecord },
  Record: { call: wire.effectId, record: wire.egressRecord },
  Spent: { call: wire.effectId, amount: wire.microUsd, source: oneOf(['Reported', 'Bounded', 'NotBilled']), input: integer, output: integer, cacheRead: integer, cacheWrite: integer, detail: string },
  Hook: { call: wire.effectId, point: oneOf(['BeforeEgress', 'AfterEgress']), hook: string, outcome: string },
  Stopped: { reason: string },
});

/** The file in the directory; its name says what it is to someone who looks. */
export const LEDGER_FILE = 'egress-ledger.jsonl';

interface CallTally {
  role: RoleName | undefined;
  bound: MicroUsd | undefined;
  readonly sending: EgressRecord[];
  readonly records: EgressRecord[];
  spent: MicroUsd | undefined;
}

/** The usage the ledger's entries add up to, per role and in all, and whether the proxy was stopped. */
export function foldLedger(entries: readonly LedgerEntry[]): { readonly usage: EgressUsageSnapshot; readonly stopped: Option<string> } {
  const calls = new Map<string, CallTally>();
  const tally = (call: EffectId): CallTally => {
    const found = calls.get(call);
    if (found !== undefined) return found;
    const made: CallTally = { role: undefined, bound: undefined, sending: [], records: [], spent: undefined };
    calls.set(call, made);
    return made;
  };
  let stopped: Option<string> = none;
  for (const entry of entries) {
    switch (entry.kind) {
      case 'Call': {
        const call = tally(entry.call);
        call.role = entry.role;
        call.bound = entry.bound;
        break;
      }
      case 'Sending':
        tally(entry.call).sending.push(entry.record);
        break;
      case 'Record':
        tally(entry.call).records.push(entry.record);
        break;
      case 'Spent':
        tally(entry.call).spent = entry.amount;
        break;
      case 'OutputLimitInserted':
      case 'Hook':
        break;
      case 'Stopped':
        stopped = some(entry.reason);
        break;
    }
  }
  let session: EgressUsage = ZERO_USAGE;
  const perRole = new Map<RoleName, EgressUsage>();
  const charge = (role: RoleName, usage: EgressUsage): void => {
    session = addUsage(session, usage);
    perRole.set(role, addUsage(perRole.get(role) ?? ZERO_USAGE, usage));
  };
  for (const call of calls.values()) {
    for (const record of call.records) charge(record.role, usageOfRecord(record));
    // A hop that was sent and whose end was never recorded: the last ones sent, as many as have no record.
    const ended = call.records.filter((record) => record.requestBytes > 0).length;
    for (const record of call.sending.slice(ended)) charge(record.role, usageOfRecord(record));
    if (call.role === undefined) continue;
    // A call that reached the vendor and has no spend recorded is charged the most it could cost.
    const spend = call.spent ?? (call.sending.length > 0 ? call.bound : undefined) ?? 0;
    charge(call.role, { requests: 0, bytes: 0, spend });
  }
  return { usage: { session, perRole: [...perRole].map(([role, usage]) => ({ role, usage })) }, stopped };
}

/** Reads the ledger's entries; a last line cut short by a kill is left out. */
export function readLedger(file: string): readonly LedgerEntry[] {
  if (!existsSync(file)) return [];
  const lines = readFileSync(file, 'utf8').split('\n');
  // The file ends with a line break after every whole entry, so the last piece is empty or cut short.
  const last = lines.pop() ?? '';
  const entries: LedgerEntry[] = [];
  lines.forEach((line, index) => {
    const parsed = parseJson(entryCodec, line);
    if (!parsed.ok) throw new Error(`${file}, line ${index + 1}: not an entry of this ledger (${parsed.error.path}: expected ${parsed.error.expected}); the proxy does not start on a ledger it cannot read`);
    entries.push(parsed.value);
  });
  if (last !== '') {
    const parsed = parseJson(entryCodec, last);
    if (parsed.ok) entries.push(parsed.value);
  }
  return entries;
}

export interface OpenedLedger {
  readonly ledger: EdgeLedger;
  readonly usage: EgressUsageSnapshot;
  /** Why the proxy does not take calls, when an earlier run stopped it. */
  readonly stopped: Option<string>;
  /** Writes an entry and flushes it to disk. */
  readonly append: (entry: LedgerEntry) => void;
}

function spentEntry(call: EffectId, amount: MicroUsd, source: EdgeSpendSource): LedgerEntry {
  const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  switch (source.kind) {
    case 'Reported':
      return { kind: 'Spent', call, amount, source: 'Reported', ...source.tokens, detail: '' };
    case 'Bounded':
      return { kind: 'Spent', call, amount, source: 'Bounded', ...zero, detail: source.why };
    case 'NotBilled':
      return { kind: 'Spent', call, amount, source: 'NotBilled', ...zero, detail: source.status === 0 ? 'refused before it was sent' : `the vendor answered ${source.status}` };
  }
}

/**
 * Opens the ledger in `directory` for `role`, taking the directory's lock for
 * as long as the process lives. `now` stamps each call.
 */
export function openLedger(directory: string, role: RoleName, now: () => number): OpenedLedger {
  mkdirSync(directory, { recursive: true });
  const lock = takeProcessLock(join(directory, 'egress.lock'));
  if (lock.kind === 'None') throw new Error(`the ledger in ${directory} is in use by another fwa egress serve`);
  const file = join(directory, LEDGER_FILE);
  const entries = readLedger(file);
  const folded = foldLedger(entries);
  const cut = existsSync(file) && !readFileSync(file, 'utf8').endsWith('\n') && readFileSync(file, 'utf8') !== '';
  const descriptor = openSync(file, 'a');
  // A last line cut short by a kill is ended, so the next entry starts on a line of its own.
  if (cut) writeSync(descriptor, '\n');
  const append = (entry: LedgerEntry): void => {
    writeSync(descriptor, `${entryCodec.encode(entry)}\n`);
    fdatasyncSync(descriptor);
  };
  process.once('exit', () => {
    closeSync(descriptor);
    lock.value.close();
  });
  return {
    usage: folded.usage,
    stopped: folded.stopped,
    append,
    ledger: {
      call: (call, model, bound, limit) => {
        append({ kind: 'Call', call, at: now(), role, model, bound });
        if (limit.kind === 'Insert') append({ kind: 'OutputLimitInserted', call, field: limit.field, tokens: limit.tokens });
      },
      sending: (call, record) => append({ kind: 'Sending', call, record }),
      record: (call, record) => append({ kind: 'Record', call, record }),
      spent: (call, amount, source) => append(spentEntry(call, amount, source)),
    },
  };
}
