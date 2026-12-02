// Where a session keeps its records about itself (18.1): locally, in its own
// store. A record is appended once; a finding seen again changes a count.

import { fileRecord, recordCountsCodec, selfRecordCodec } from '@fwa/self';
import type { AutomaticLimit, Filing, RecordCount, SelfRecord } from '@fwa/self';
import { parseJson } from '@fwa/codec';
import type { Store } from '../ports/ports.ts';

/** One record per line. The name is from when a record could only be a bug; the fact graph reads it too. */
export const RECORDS_KEY = 'bugs';
const COUNTS_KEY = 'bugs.seen';
const FILED_KEY = 'bugs.filed';

function lines(store: Store, key: string): readonly string[] {
  const value = store.getValue(key);
  return value.kind === 'Some' ? value.value.split('\n').filter((line) => line !== '') : [];
}

export function recordLines(store: Store): readonly string[] {
  return lines(store, RECORDS_KEY);
}

export function readRecords(store: Store): readonly SelfRecord[] {
  return recordLines(store).map((line, index) => {
    const parsed = parseJson(selfRecordCodec, line);
    if (!parsed.ok) throw new Error(`stored record ${index} does not parse at ${parsed.error.path}: expected ${parsed.error.expected}`);
    return parsed.value;
  });
}

export function readCounts(store: Store): readonly RecordCount[] {
  const value = store.getValue(COUNTS_KEY);
  if (value.kind === 'None') return [];
  const parsed = parseJson(recordCountsCodec, value.value);
  if (!parsed.ok) throw new Error(`the stored record counts do not parse at ${parsed.error.path}`);
  return parsed.value;
}

/**
 * Keeps `record`, as `fileRecord` decides: stored when it is new and within
 * the limit, counted otherwise. The record and its count commit together.
 */
export function keepRecord(store: Store, record: SelfRecord, limit: AutomaticLimit): Filing {
  return store.transaction(() => {
    // A record kept before counts existed is counted from what is stored.
    const stored = readRecords(store);
    let counts = readCounts(store);
    for (const known of stored) {
      if (!counts.some((entry) => entry.id === known.id)) counts = [...counts, { id: known.id, count: 1, lastAt: known.at }];
    }
    const filing = fileRecord(counts, record, limit);
    if (filing.kind === 'Store') {
      const known = store.getValue(RECORDS_KEY);
      store.setValue(RECORDS_KEY, `${known.kind === 'Some' ? `${known.value}\n` : ''}${selfRecordCodec.encode(record)}`);
    }
    store.setValue(COUNTS_KEY, recordCountsCodec.encode(filing.counts));
    return filing;
  });
}

/**
 * Every record the store holds (18.1): how often each was seen, whether it was
 * filed, and the record. One JSON text each, as `fwa records` prints them.
 */
export function recordReport(store: Store): readonly string[] {
  const counts = readCounts(store);
  const filed = filedIds(store);
  return readRecords(store).map((record) => {
    const seen = counts.find((entry) => entry.id === record.id);
    return `{"seen":${String(seen === undefined ? 1 : seen.count)},"filed":${filed.includes(record.id) ? 'true' : 'false'},"record":${selfRecordCodec.encode(record)}}`;
  });
}

/** The ids of the records already sent to the configured destination. */
export function filedIds(store: Store): readonly string[] {
  return lines(store, FILED_KEY);
}

export function markFiled(store: Store, id: string): void {
  store.transaction(() => {
    const known = filedIds(store);
    if (!known.includes(id)) store.setValue(FILED_KEY, [...known, id].join('\n'));
  });
}
