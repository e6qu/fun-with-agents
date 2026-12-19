// The conformance suite of the Store port (5.2, section 23): event logs,
// mailboxes, outboxes, actor records, small values and the search over
// history, as every host's store must keep them. Each case opens a new, empty
// database through `open`; `reopen` is a second connection to the same
// database, as a restarted process would open it.

import { ActorId, Sha256 } from '@fwa/core';
import type { Option } from '@fwa/core';
import type { Store, StoredEffect, StoredEvent } from '@fwa/ports';
import { branded, caseList, check, equal, fail, throws } from './expect.ts';
import type { ConformanceCase } from './expect.ts';

export interface StoreUnderTest {
  /** A store on a new, empty database. */
  readonly store: Store;
  /** A second, independent store on the same database. */
  readonly reopen: () => Store;
}

const actor = (name: string): ActorId => branded(ActorId.parse, name);
const MAIN = actor('main');
const OTHER = actor('main.child-1');
/** A time of the kind events carry: milliseconds since 1970, past 2^32. */
const AT = 1_765_000_000_000;

function event(seq: number, kind: string, body: string): StoredEvent {
  return { seq, at: AT + seq, kind, version: 1, body };
}

function seqs(events: readonly StoredEvent[]): readonly number[] {
  return events.map((stored) => stored.seq);
}

function some<T>(option: Option<T>, what: string): T {
  if (option.kind === 'Some') return option.value;
  return fail(`${what}: expected a value, got none`);
}

function effect(id: string, body: string): StoredEffect {
  return { id, mode: 'Awaited', deadlineAt: AT + 60_000, body };
}

export function storeConformanceCases(open: () => StoreUnderTest): readonly ConformanceCase[] {
  const { cases, add } = caseList();

  add('Store: events are read back in sequence, exactly as written, by range and by actor', () => {
    const { store } = open();
    equal(store.lastSeq(MAIN), { kind: 'None' }, 'an empty log has no last event');
    equal(store.readEvents(MAIN, 0, 100), [], 'an empty log reads as nothing');
    const written = [event(0, 'user_message', '{"text":"hello"}'), event(1, 'assistant_message', '{"text":"ça va? 日本 \\u0000 🙂"}'), event(2, 'checkpoint', '{}')];
    store.appendEvents(MAIN, written);
    store.appendEvents(MAIN, [event(3, 'tool_call', '{"n":3}')]);
    store.appendEvents(OTHER, [event(0, 'user_message', '{"text":"child"}')]);
    equal(store.readEvents(MAIN, 0, 100), [...written, event(3, 'tool_call', '{"n":3}')], 'the whole log');
    equal(seqs(store.readEvents(MAIN, 1, 2)), [1, 2], 'both ends of a range are included');
    equal(seqs(store.readEvents(MAIN, 3, 3)), [3], 'a range of one');
    equal(seqs(store.readEvents(MAIN, 5, 9)), [], 'a range past the end');
    equal(seqs(store.readEvents(OTHER, 0, 100)), [0], "another actor's log is its own");
    equal(store.lastSeq(MAIN), { kind: 'Some', value: 3 }, 'the last sequence number');
    equal(typeof store.readEvents(MAIN, 0, 0)[0]?.at, 'number', 'a time is read back as a number');
  });

  add('Store: the latest event of a kind', () => {
    const { store } = open();
    equal(store.latestOfKind(MAIN, 'checkpoint'), { kind: 'None' }, 'none before any');
    store.appendEvents(MAIN, [event(0, 'checkpoint', '{}'), event(1, 'tool_call', '{}'), event(2, 'checkpoint', '{}'), event(3, 'tool_result', '{}')]);
    equal(store.latestOfKind(MAIN, 'checkpoint'), { kind: 'Some', value: 2 }, 'the latest checkpoint');
    equal(store.latestOfKind(OTHER, 'checkpoint'), { kind: 'None' }, 'per actor');
  });

  add('Store: a sequence number is written once; a batch that repeats one is refused whole', () => {
    const { store } = open();
    store.appendEvents(MAIN, [event(0, 'user_message', '{}')]);
    throws(() => store.appendEvents(MAIN, [event(1, 'tool_call', '{}'), event(0, 'user_message', '{"again":true}')]), 'a repeated sequence number');
    equal(seqs(store.readEvents(MAIN, 0, 10)), [0], 'nothing of the refused batch is kept');
    equal(store.readEvents(MAIN, 0, 0)[0]?.body, '{}', 'the first write stands');
  });

  add('Store: a transaction commits everything or nothing (D17)', () => {
    const { store } = open();
    store.transaction(() => {
      store.appendEvents(MAIN, [event(0, 'user_message', '{}')]);
      store.enqueue(MAIN, 'Next', 'kept');
      store.setValue('k', 'kept');
    });
    throws(
      () =>
        store.transaction(() => {
          store.appendEvents(MAIN, [event(1, 'tool_call', '{}')]);
          store.enqueue(MAIN, 'Next', 'lost');
          store.putEffect(MAIN, effect('e1', 'lost'));
          store.setValue('k', 'lost');
          store.putActor({ id: OTHER, kind: 'Agent', spec: '{}', createdAt: AT });
          throw new Error('the work failed');
        }),
      'the failing work',
    );
    equal(seqs(store.readEvents(MAIN, 0, 10)), [0], 'events');
    const mail = some(store.peek(MAIN, true), 'mail');
    equal(mail.body, 'kept', 'mail');
    store.dequeue(mail.id);
    equal(store.peek(MAIN, true), { kind: 'None' }, 'and only the mail of the committed transaction');
    equal(store.pendingEffects(MAIN), [], 'effects');
    equal(store.getValue('k'), { kind: 'Some', value: 'kept' }, 'values');
    equal(store.getActor(OTHER), { kind: 'None' }, 'actors');
    equal(store.transaction(() => 42), 42, 'a transaction returns what its work returns');
  });

  add('Store: a transaction inside another is part of it, and is undone with it', () => {
    const { store } = open();
    throws(
      () =>
        store.transaction(() => {
          store.transaction(() => store.appendEvents(MAIN, [event(0, 'user_message', '{}')]));
          store.appendEvents(MAIN, [event(1, 'tool_call', '{}')]);
          throw new Error('the outer work failed');
        }),
      'the outer work',
    );
    equal(store.readEvents(MAIN, 0, 10), [], 'nothing of either is kept');
    store.transaction(() => {
      store.transaction(() => store.appendEvents(MAIN, [event(0, 'user_message', '{}')]));
    });
    equal(seqs(store.readEvents(MAIN, 0, 10)), [0], 'both commit when the outer one does');
  });

  add('Store: the mailbox offers by priority, then by arrival, and Later only when asked (K3)', () => {
    const { store } = open();
    equal(store.peek(MAIN, true), { kind: 'None' }, 'an empty mailbox');
    store.enqueue(MAIN, 'Later', 'later-1');
    store.enqueue(MAIN, 'Next', 'next-1');
    store.enqueue(MAIN, 'Interrupt', 'interrupt-1');
    store.enqueue(MAIN, 'Next', 'next-2');
    store.enqueue(OTHER, 'Interrupt', 'for the child');
    equal(store.mailboxDepth(MAIN), 4, 'the depth of the mailbox counts every priority (OB3)');
    const drain = (includeLater: boolean): string[] => {
      const out: string[] = [];
      for (;;) {
        const next = store.peek(MAIN, includeLater);
        if (next.kind === 'None') return out;
        out.push(`${next.value.priority}:${next.value.body}`);
        store.dequeue(next.value.id);
      }
    };
    equal(drain(false), ['Interrupt:interrupt-1', 'Next:next-1', 'Next:next-2'], 'without Later');
    equal(drain(true), ['Later:later-1'], 'then Later');
    equal(store.mailboxDepth(MAIN), 0, 'an empty mailbox has no depth');
    equal(some(store.peek(OTHER, false), "the child's mail").body, 'for the child', "another actor's mail is untouched");
  });

  add('Store: the outbox keeps effects in the order they were recorded until settled', () => {
    const { store } = open();
    equal(store.pendingEffects(MAIN), [], 'an empty outbox');
    store.putEffect(MAIN, effect('a', 'first'));
    store.putEffect(MAIN, { id: 'b', mode: 'Detached', deadlineAt: AT + 1, body: 'second' });
    store.putEffect(MAIN, effect('c', 'third'));
    store.putEffect(OTHER, effect('a', 'the child'));
    equal(store.pendingEffects(MAIN).map((stored) => stored.id), ['a', 'b', 'c'], 'in the order recorded');
    equal(store.pendingEffects(MAIN)[1], { id: 'b', mode: 'Detached', deadlineAt: AT + 1, body: 'second' }, 'as recorded');
    equal(store.pendingEffects(MAIN, 'Awaited').map(e => e.id), ['a', 'c'], 'only the awaited effects, in order');
    equal(store.pendingEffects(MAIN, 'Detached').map(e => e.id), ['b'], 'only the detached effects');
    store.settleEffect(MAIN, 'b');
    equal(store.pendingEffects(MAIN, 'Detached'), [], 'a settled report stays settled');
    store.settleEffect(MAIN, 'no-such-effect');
    equal(store.pendingEffects(MAIN).map((stored) => stored.id), ['a', 'c'], 'a settled effect is not pending; an unknown id is ignored');
    store.putEffect(MAIN, effect('b', 'again'));
    const pending = store.pendingEffects(MAIN);
    check(pending.some((stored) => stored.id === 'b' && stored.body === 'again'), 'an effect put again under its id is replaced and pending again');
    equal(pending.length, 3, 'and not doubled');
    equal(store.pendingEffects(OTHER).map((stored) => stored.body), ['the child'], 'per actor');
  });

  add('Store: actor records', () => {
    const { store } = open();
    equal(store.listActors(), [], 'none at first');
    equal(store.getActor(MAIN), { kind: 'None' }, 'an unknown actor');
    const child = { id: OTHER, kind: 'Agent' as const, spec: '{"role":"worker"}', createdAt: AT + 5 };
    const main = { id: MAIN, kind: 'Agent' as const, spec: '{"role":"lead"}', createdAt: AT };
    const directory = { id: actor('directory'), kind: 'Directory' as const, spec: '{}', createdAt: AT };
    store.putActor(child);
    store.putActor(main);
    store.putActor(directory);
    equal(store.getActor(OTHER), { kind: 'Some', value: child }, 'read back');
    equal(store.listActors().map((record) => record.id), ['directory', 'main', 'main.child-1'], 'by creation time, then id');
  });

  add('Store: small values', () => {
    const { store } = open();
    equal(store.getValue('missing'), { kind: 'None' }, 'an unset key');
    store.setValue('k', 'one');
    store.setValue('k', 'two');
    store.setValue('', 'empty key');
    store.setValue('json', '{"nested":["a",1,null]}');
    equal(store.getValue('k'), { kind: 'Some', value: 'two' }, 'the latest value');
    equal(store.getValue(''), { kind: 'Some', value: 'empty key' }, 'an empty key');
    equal(store.getValue('json'), { kind: 'Some', value: '{"nested":["a",1,null]}' }, 'text exactly');
  });

  add('Store: search finds words in the conversation, not in checkpoints, and takes any text as words (C2)', () => {
    const { store } = open();
    store.appendEvents(MAIN, [
      event(0, 'user_message', '{"text":"please rename the parser module"}'),
      event(1, 'checkpoint', '{"state":"parser parser parser"}'),
      event(2, 'tool_result', '{"text":"renamed parser.ts"}'),
    ]);
    store.appendEvents(OTHER, [event(0, 'assistant_message', '{"text":"the parser is done"}')]);
    const hits = store.search('parser', 10, MAIN);
    equal(hits.map((hit) => `${hit.actor}:${hit.seq}:${hit.kind}`).sort(), ['main:0:user_message', 'main:2:tool_result'], 'every searchable event of the actor that holds the word');
    check(hits.every((hit) => hit.excerpt.includes('parser')), 'each hit has an excerpt with the word');
    equal(store.search('parser', 10, OTHER).map((hit) => `${hit.actor}:${hit.seq}`), ['main.child-1:0'], 'and of the other actor, its own');
    equal(store.search('rename module', 10, MAIN).map((hit) => hit.seq), [0], 'every word must match');
    equal(store.search('parser', 1, MAIN).length, 1, 'the limit');
    equal(store.search('   ', 10, MAIN), [], 'no words, no hits');
    for (const odd of ['"', 'parser"', 'NEAR(a b)', 'a OR b', '*', 'x:y', "it's", '(']) store.search(odd, 10, MAIN);
  });

  add('Store: the limit of a search counts only the actor\'s own hits, however many better ones another actor has (C2, G7)', () => {
    const { store } = open();
    const crowd: StoredEvent[] = [];
    for (let seq = 0; seq < 50; seq += 1) crowd.push(event(seq, 'tool_result', '{"text":"parser parser parser parser"}'));
    store.appendEvents(OTHER, crowd);
    store.appendEvents(MAIN, [event(0, 'user_message', '{"text":"a long note that mentions the parser once, among many other words"}')]);
    equal(store.search('parser', 1, MAIN).map((hit) => `${hit.actor}:${hit.seq}`), ['main:0'], 'the one hit of the actor');
  });

  add('Store: deleting an actor removes its log, mail, effects, record and history, and nothing else (G6)', () => {
    const { store } = open();
    for (const id of [MAIN, OTHER]) {
      store.putActor({ id, kind: 'Agent', spec: '{}', createdAt: AT });
      store.appendEvents(id, [event(0, 'user_message', `{"text":"findme ${id}"}`)]);
      store.enqueue(id, 'Next', 'mail');
      store.putEffect(id, effect('e', 'effect'));
    }
    store.deleteActor(OTHER);
    equal(store.readEvents(OTHER, 0, 10), [], 'events');
    equal(store.peek(OTHER, true), { kind: 'None' }, 'mail');
    equal(store.pendingEffects(OTHER), [], 'effects');
    equal(store.getActor(OTHER), { kind: 'None' }, 'record');
    equal(store.search('findme', 10, OTHER), [], 'history');
    equal(store.search('findme', 10, MAIN).map((hit) => hit.actor), ['main'], 'the other actor keeps its history');
    equal(seqs(store.readEvents(MAIN, 0, 10)), [0], 'the other actor keeps its log');
    check(store.peek(MAIN, true).kind === 'Some' && store.pendingEffects(MAIN).length === 1 && store.getActor(MAIN).kind === 'Some', 'and the rest');
  });

  add('Store: blobs are kept once by hash, read back exactly, and go with the last actor that named them (PJ3)', () => {
    const { store, reopen } = open();
    const bytes = Uint8Array.from({ length: 70_000 }, (_, index) => (index * 31) % 256);
    const hash = branded(Sha256.parse, 'ab'.repeat(32));
    equal(store.getBlob(hash), { kind: 'None' }, 'nothing before it is kept');
    store.putBlob(MAIN, hash, bytes);
    store.putBlob(OTHER, hash, bytes);
    store.putBlob(MAIN, hash, bytes);
    equal(some(reopen().getBlob(hash), 'the blob'), bytes, 'the bytes, for a second connection');
    store.deleteActor(OTHER);
    check(store.getBlob(hash).kind === 'Some', 'kept while another actor names it');
    store.deleteActor(MAIN);
    equal(store.getBlob(hash), { kind: 'None' }, 'gone with the last');
  });

  add('Store: large bodies and many events round-trip exactly', () => {
    const { store } = open();
    const big = `{"text":"${'x'.repeat(1_000_000)}é"}`;
    store.appendEvents(MAIN, [event(0, 'tool_result', big)]);
    const many: StoredEvent[] = [];
    for (let seq = 1; seq <= 2_000; seq += 1) many.push(event(seq, 'tool_call', `{"n":${seq}}`));
    store.appendEvents(MAIN, many);
    equal(store.readEvents(MAIN, 0, 0)[0]?.body, big, 'a body of a megabyte');
    const back = store.readEvents(MAIN, 1, 2_000);
    equal(back.length, 2_000, 'every event');
    check(back.every((stored, index) => stored.seq === index + 1 && stored.body === `{"n":${index + 1}}`), 'in order, as written');
  });

  add('Store: what is committed is there for a second connection, which can go on writing (section 23)', () => {
    const fixture = open();
    const { store } = fixture;
    store.putActor({ id: MAIN, kind: 'Agent', spec: '{}', createdAt: AT });
    store.appendEvents(MAIN, [event(0, 'user_message', '{"text":"before"}')]);
    store.enqueue(MAIN, 'Next', 'waiting');
    store.putEffect(MAIN, effect('e', 'pending'));
    store.setValue('k', 'v');
    // The first connection is abandoned here, as a killed process leaves it: never closed.
    const second = fixture.reopen();
    equal(seqs(second.readEvents(MAIN, 0, 10)), [0], 'events');
    equal(some(second.peek(MAIN, false), 'mail').body, 'waiting', 'mail');
    equal(second.pendingEffects(MAIN).map((stored) => stored.id), ['e'], 'effects');
    equal(second.getValue('k'), { kind: 'Some', value: 'v' }, 'values');
    equal(second.getActor(MAIN).kind, 'Some', 'records');
    equal(second.search('before', 10, MAIN).length, 1, 'history');
    second.appendEvents(MAIN, [event(1, 'tool_call', '{}')]);
    equal(second.lastSeq(MAIN), { kind: 'Some', value: 1 }, 'the second connection writes on');
  });

  return cases;
}
