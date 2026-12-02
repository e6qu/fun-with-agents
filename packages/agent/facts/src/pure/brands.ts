// Branded identifiers and refined values of the fact graph (design 19.1). Each
// is created only by its parser, which is a type predicate, so no type
// assertion is needed anywhere.

import { err, ok } from '@fwa/core';
import type { ActorId, Brand, BrandError, EventSeq, Result } from '@fwa/core';

interface TextBrand<Name extends string> {
  readonly is: (text: string) => text is Brand<string, Name>;
  readonly parse: (text: string) => Result<Brand<string, Name>, BrandError>;
}

function clip(text: string): string {
  return text.length > 80 ? `${text.slice(0, 80)}…` : text;
}

function textBrand<Name extends string>(name: Name, test: (text: string) => boolean, expected: string): TextBrand<Name> {
  const is = (text: string): text is Brand<string, Name> => test(text);
  const parse = (text: string): Result<Brand<string, Name>, BrandError> =>
    is(text) ? ok(text) : err({ brand: name, expected, found: clip(text) });
  return { is, parse };
}

function pattern(regex: RegExp): (text: string) => boolean {
  return (text) => regex.test(text);
}

/** The name of a predicate in the vocabulary (22.3). */
export type PredicateName = Brand<string, 'PredicateName'>;
export const PredicateName = textBrand(
  'PredicateName',
  pattern(/^[a-z][a-z0-9_]{0,63}$/),
  'lower-case letters, digits and underscores, starting with a letter',
);

/** What a predicate means, shown to agents by `facts.vocabulary`. */
export type PredicateDescription = Brand<string, 'PredicateDescription'>;
export const PredicateDescription = textBrand(
  'PredicateDescription',
  (text) => text.length >= 1 && text.length <= 500 && text.trim() === text && !/[\u0000-\u001f\u007f]/.test(text),
  '1 to 500 characters on one line, without surrounding spaces',
);

/** The label of a `Concept` node. The label is the concept's identity. */
export type ConceptLabel = Brand<string, 'ConceptLabel'>;
export const ConceptLabel = textBrand(
  'ConceptLabel',
  (text) => text.length >= 1 && text.length <= 200 && text.trim() === text && !/[\u0000-\u001f\u007f]/.test(text),
  '1 to 200 characters on one line, without surrounding spaces',
);

/** The name of a definition in code, as its indexer writes it. */
export type SymbolName = Brand<string, 'SymbolName'>;
export const SymbolName = textBrand(
  'SymbolName',
  (text) => text.length >= 1 && text.length <= 512 && !/[\u0000-\u001f\u007f]/.test(text),
  '1 to 512 characters without control characters',
);

/** Identifies a record the system keeps: a task, a decision or a bug record. */
export type RecordId = Brand<string, 'RecordId'>;
export const RecordId = textBrand('RecordId', pattern(/^[A-Za-z0-9][A-Za-z0-9_.:#-]{0,255}$/), 'a record id');

/** The text of a `Literal` node. */
export type LiteralText = Brand<string, 'LiteralText'>;
export const LiteralText = textBrand('LiteralText', (text) => text.length <= 4096, 'at most 4096 characters');

/** A calendar date, `YYYY-MM-DD`, that exists. */
export type CalendarDate = Brand<string, 'CalendarDate'>;

function isCalendarDate(text: string): boolean {
  const match = /^([0-9]{4})-([0-9]{2})-([0-9]{2})$/.exec(text);
  if (match === null) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1) return false;
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const lengths: readonly number[] = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  const length = lengths[month - 1];
  return length !== undefined && day <= length;
}

export const CalendarDate = textBrand('CalendarDate', isCalendarDate, 'a calendar date written YYYY-MM-DD');

/** Why a fact is retracted. */
export type ReasonText = Brand<string, 'ReasonText'>;
export const ReasonText = textBrand(
  'ReasonText',
  (text) => text.trim().length >= 1 && text.length <= 2000,
  '1 to 2000 characters, not blank',
);

export type IndexerName = Brand<string, 'IndexerName'>;
export const IndexerName = textBrand('IndexerName', pattern(/^[a-z][a-z0-9_-]{0,63}$/), 'an indexer name');

export type IndexerVersion = Brand<string, 'IndexerVersion'>;
export const IndexerVersion = textBrand(
  'IndexerVersion',
  pattern(/^[A-Za-z0-9][A-Za-z0-9_.+-]{0,63}$/),
  'an indexer version',
);

/** A variable in a query pattern, written `?name` on the wire. */
export type VariableName = Brand<string, 'VariableName'>;
export const VariableName = textBrand(
  'VariableName',
  pattern(/^[a-z][A-Za-z0-9_]{0,31}$/),
  'a variable name: a lower-case letter, then letters, digits and underscores',
);

/** Names a read-only system graph attached to the project memory (F8). */
export type SystemGraphName = Brand<string, 'SystemGraphName'>;
export const SystemGraphName = textBrand('SystemGraphName', pattern(/^[a-z][a-z0-9_-]{0,63}$/), 'a system graph name');

const SEGMENT = '[A-Za-z0-9][A-Za-z0-9_-]{0,63}';
const FACT_ID = new RegExp(`^${SEGMENT}(\\.${SEGMENT}){0,15}#(0|[1-9][0-9]{0,15})\\.(0|[1-9][0-9]{0,8})$`);

/**
 * Identifies one fact. Derived from the conversation that asserted it, the
 * sequence number of the asserting event in that conversation, and the ordinal
 * of the fact among the facts asserted from that event. No randomness.
 */
export type FactId = Brand<string, 'FactId'>;

const factIdBrand = textBrand('FactId', pattern(FACT_ID), 'a fact id written actor#event.index');

export const FactId = {
  is: factIdBrand.is,
  parse: factIdBrand.parse,
  derive(actor: ActorId, event: EventSeq, ordinal: number): FactId {
    const text = `${actor}#${event}.${ordinal}`;
    if (factIdBrand.is(text)) return text;
    throw new Error(`cannot derive a fact id from ordinal ${ordinal}`);
  },
};

/** Where a paged result continues. Opaque to callers. */
export type QueryCursor = Brand<string, 'QueryCursor'>;

const cursorBrand = textBrand('QueryCursor', pattern(/^r(0|[1-9][0-9]{0,14})$/), 'a cursor returned by an earlier call');

export const QueryCursor = {
  is: cursorBrand.is,
  parse: cursorBrand.parse,
  /** The cursor that continues after `offset` results. */
  at(offset: number): QueryCursor {
    const text = `r${offset}`;
    if (cursorBrand.is(text)) return text;
    throw new Error(`cannot make a cursor at offset ${offset}`);
  },
  offset(cursor: QueryCursor): number {
    return Number(cursor.slice(1));
  },
};

interface NumberBrand<Name extends string> {
  readonly is: (value: number) => value is Brand<number, Name>;
  readonly parse: (value: number) => Result<Brand<number, Name>, BrandError>;
}

function numberBrand<Name extends string>(name: Name, test: (value: number) => boolean, expected: string): NumberBrand<Name> {
  const is = (value: number): value is Brand<number, Name> => test(value);
  const parse = (value: number): Result<Brand<number, Name>, BrandError> =>
    is(value) ? ok(value) : err({ brand: name, expected, found: String(value) });
  return { is, parse };
}

/** A whole number of at least one: a depth, or a limit. */
export type PositiveInt = Brand<number, 'PositiveInt'>;
export const PositiveInt = numberBrand('PositiveInt', (value) => Number.isSafeInteger(value) && value >= 1, 'a whole number of at least 1');

/** The value of a number `Literal`. */
export type FiniteNumber = Brand<number, 'FiniteNumber'>;
export const FiniteNumber = numberBrand('FiniteNumber', (value) => Number.isFinite(value), 'a finite number');
