import assert from 'node:assert/strict';
import { test } from 'node:test';
import { concatBytes, utf8Encode } from '@fwa/core';
import { compileSecretPatterns, createRedactor, redactBytes, redactText } from '../src/index.ts';
import type { Redactor } from '../src/index.ts';
import { ALL_SECRETS, GITHUB_TOKEN, MODEL_KEY, secretId, text } from './support.ts';

const base64 = (value: string): string => Buffer.from(value).toString('base64');
const base64url = (value: string): string => Buffer.from(value).toString('base64url');

function redacted(input: string): { text: string; redactions: number } {
  const result = redactBytes(utf8Encode(input), ALL_SECRETS);
  return { text: text(result.bytes), redactions: result.redactions };
}

/** Feeds `chunks` through the streaming redactor and returns the joined output. */
function streamed(chunks: readonly Uint8Array[], secrets = ALL_SECRETS): { bytes: Uint8Array; redactions: number; maxHeld: number } {
  let redactor: Redactor = createRedactor(secrets);
  const out: Uint8Array[] = [];
  let redactions = 0;
  let maxHeld = 0;
  for (const chunk of chunks) {
    const step = redactor.push(chunk);
    out.push(step.output);
    redactions += step.redactions;
    redactor = step.next;
    maxHeld = Math.max(maxHeld, redactor.held);
  }
  const end = redactor.end();
  out.push(end.output);
  return { bytes: concatBytes(out), redactions: redactions + end.redactions, maxHeld };
}

test('every occurrence of a secret value is replaced by its id', () => {
  assert.deepEqual(redacted(`a ${GITHUB_TOKEN} b ${MODEL_KEY} c ${GITHUB_TOKEN}`), {
    text: 'a [REDACTED:github-token] b [REDACTED:model-key] c [REDACTED:github-token]',
    redactions: 3,
  });
});

test('text without a secret is returned unchanged, and so are arbitrary bytes', () => {
  assert.deepEqual(redacted('nothing to see'), { text: 'nothing to see', redactions: 0 });
  const binary = Uint8Array.from({ length: 512 }, (_, index) => (index * 37) % 256);
  const result = redactBytes(binary, ALL_SECRETS);
  assert.deepEqual(result.bytes, binary);
  assert.equal(result.redactions, 0);
  assert.deepEqual(redactBytes(binary, []).bytes, binary);
});

test('the input is not modified and the output does not alias it', () => {
  const input = utf8Encode(`x${MODEL_KEY}y`);
  const copy = input.slice();
  const plain = utf8Encode('plain');
  const result = redactBytes(plain, ALL_SECRETS);
  redactBytes(input, ALL_SECRETS);
  assert.deepEqual(input, copy);
  assert.notEqual(result.bytes.buffer, plain.buffer);
});

test('base64 and base64url forms are redacted, alone and inside other encoded data', () => {
  for (const encode of [base64, base64url]) {
    for (const wrapped of [GITHUB_TOKEN, `user:${GITHUB_TOKEN}`, `{"k":"${GITHUB_TOKEN}","more":true}`, `xx${MODEL_KEY}`]) {
      const encoded = encode(wrapped);
      const result = redacted(`Authorization: Basic ${encoded}\n`);
      assert.equal(result.redactions, 1, wrapped);
      assert.match(result.text, /\[REDACTED:(github-token|model-key)\]/);
      // What is left of the encoded text decodes to nothing that holds the value.
      const leftover = result.text.replace(/\[REDACTED:[a-z-]+\]/, '');
      assert.ok(!Buffer.from(leftover, 'base64').toString('latin1').includes(wrapped.slice(-12)), wrapped);
    }
  }
  assert.equal(redacted(base64(MODEL_KEY)).text.startsWith('[REDACTED:model-key]'), true);
});

test('percent-encoded forms are redacted', () => {
  const upper = encodeURIComponent(GITHUB_TOKEN);
  const lower = upper.replace(/%[0-9A-F]{2}/g, (escape) => escape.toLowerCase());
  assert.deepEqual(redacted(`https://x.example/cb?token=${upper}&a=1`), { text: 'https://x.example/cb?token=[REDACTED:github-token]&a=1', redactions: 1 });
  assert.deepEqual(redacted(`token=${lower}`), { text: 'token=[REDACTED:github-token]', redactions: 1 });
  const spaced = [{ id: secretId('pw'), value: 'correct horse battery' }];
  assert.equal(text(redactBytes(utf8Encode('p=correct+horse+battery&q=correct%20horse%20battery'), spaced).bytes), 'p=[REDACTED:pw]&q=[REDACTED:pw]');
});

test('where one secret begins another, the longest match wins', () => {
  const secrets = [
    { id: secretId('short'), value: 'abcdefgh' },
    { id: secretId('long'), value: 'abcdefghijkl' },
  ];
  assert.equal(text(redactBytes(utf8Encode('1 abcdefghijkl 2 abcdefghij 3'), secrets).bytes), '1 [REDACTED:long] 2 [REDACTED:short]ij 3');
  // The same when the longer one is only decided by a later chunk.
  const split = streamed([utf8Encode('1 abcdefgh'), utf8Encode('ijkl 2 abcdefgh'), utf8Encode('ij 3')], secrets);
  assert.equal(text(split.bytes), '1 [REDACTED:long] 2 [REDACTED:short]ij 3');
});

test('redactText redacts header-like text', () => {
  assert.deepEqual(redactText(`Bearer ${MODEL_KEY}`, ALL_SECRETS), { text: 'Bearer [REDACTED:model-key]', redactions: 1 });
  assert.deepEqual(redactText('héllo ☃', ALL_SECRETS), { text: 'héllo ☃', redactions: 0 });
  assert.deepEqual(redactText(`é${MODEL_KEY}☃`, ALL_SECRETS), { text: 'é[REDACTED:model-key]☃', redactions: 1 });
});

test('streaming: a secret split across two chunks at any point is redacted', () => {
  const input = utf8Encode(`data: {"text":"${GITHUB_TOKEN}"}\n\n`);
  const whole = redactBytes(input, ALL_SECRETS);
  assert.equal(whole.redactions, 1);
  for (let cut = 0; cut <= input.length; cut++) {
    const result = streamed([input.subarray(0, cut), input.subarray(cut)]);
    assert.deepEqual(result.bytes, whole.bytes, `cut at ${cut}`);
    assert.equal(result.redactions, 1, `cut at ${cut}`);
    assert.ok(!text(result.bytes).includes(GITHUB_TOKEN));
  }
});

test('streaming: any chunking gives the same output as redacting the whole', () => {
  const input = utf8Encode(
    `${MODEL_KEY}start ${GITHUB_TOKEN}${GITHUB_TOKEN} mid ${base64(`u:${MODEL_KEY}`)} ${encodeURIComponent(GITHUB_TOKEN)} ${MODEL_KEY.slice(0, 20)} end ${MODEL_KEY}`,
  );
  const whole = redactBytes(input, ALL_SECRETS);
  assert.equal(whole.redactions, 6);
  const longest = compileSecretPatterns(ALL_SECRETS).longest;
  for (const size of [1, 2, 3, 5, 7, 16, 31, 64, 1000]) {
    const chunks: Uint8Array[] = [];
    for (let at = 0; at < input.length; at += size) chunks.push(input.subarray(at, at + size));
    const result = streamed(chunks);
    assert.deepEqual(text(result.bytes), text(whole.bytes), `chunks of ${size}`);
    assert.equal(result.redactions, whole.redactions, `chunks of ${size}`);
    assert.ok(result.maxHeld <= longest - 1, `held ${result.maxHeld} with chunks of ${size}`);
  }
});

test('streaming: data that cannot begin a secret is passed on at once', () => {
  const redactor = createRedactor(ALL_SECRETS);
  const event = utf8Encode('event: content_block_delta\ndata: {"delta":{"text":"Hello"}}\n\n');
  const step = redactor.push(event);
  assert.deepEqual(step.output, event);
  assert.equal(step.next.held, 0);
});

test('streaming: only the beginning of a possible secret is held back, and released when it turns out not to be one', () => {
  const first = createRedactor(ALL_SECRETS).push(utf8Encode(`value: ${MODEL_KEY.slice(0, 10)}`));
  assert.equal(text(first.output), 'value: ');
  assert.equal(first.next.held, 10);
  const second = first.next.push(utf8Encode('-but-not-the-key'));
  assert.equal(text(second.output), `${MODEL_KEY.slice(0, 10)}-but-not-the-key`);
  assert.equal(second.next.held, 0);
  // At the end, whatever is held is output: it was never a whole secret.
  assert.equal(text(first.next.end().output), MODEL_KEY.slice(0, 10));
});

test('streaming: a state is a value; using it twice gives the same answer', () => {
  const state = createRedactor(ALL_SECRETS).push(utf8Encode(MODEL_KEY.slice(0, 12))).next;
  const rest = utf8Encode(`${MODEL_KEY.slice(12)} tail`);
  const once = state.push(rest);
  const twice = state.push(rest);
  assert.deepEqual(once.output, twice.output);
  assert.equal(text(once.output), '[REDACTED:model-key] tail');
  assert.equal(once.redactions, 1);
  assert.equal(text(state.end().output), MODEL_KEY.slice(0, 12));
});

test('streaming: with no secrets everything passes through', () => {
  const result = streamed([utf8Encode('abc'), utf8Encode('def')], []);
  assert.equal(text(result.bytes), 'abcdef');
  assert.equal(result.maxHeld, 0);
});

test('a value written inside a JSON string is redacted, with either way of writing a slash', () => {
  const secrets = [{ id: secretId('aws'), value: 'wJalr/XUtn"FEMI\\K7MDENG+bPxRfiCY' }];
  const asJson = JSON.stringify({ key: secrets[0]?.value });
  const escapedSlash = asJson.replaceAll('/', '\\/');
  assert.equal(text(redactBytes(utf8Encode(asJson), secrets).bytes), '{"key":"[REDACTED:aws]"}');
  assert.equal(text(redactBytes(utf8Encode(escapedSlash), secrets).bytes), '{"key":"[REDACTED:aws]"}');
});
