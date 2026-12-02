import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { EgressRequest, HttpHeader, HttpMethod } from '@fwa/core';
import { formatHttpsUrl, redirectStep, resolveLocation } from '../src/index.ts';
import { request, url } from './support.ts';

const location = (value: string): HttpHeader[] => [{ name: 'Location', value }];

function followed(previous: EgressRequest, status: number, to: string): EgressRequest {
  const step = redirectStep(previous, status, location(to));
  assert.equal(step.kind, 'Follow', JSON.stringify(step));
  if (step.kind !== 'Follow') throw new Error('unreachable');
  return step.request;
}

const post = request('POST', 'https://api.example.com/a/b?x=1', {
  headers: [
    { name: 'content-type', value: 'application/json' },
    { name: 'Content-Language', value: 'en' },
    { name: 'authorization', value: 'Bearer callers-own' },
    { name: 'cookie', value: 'a=b' },
    { name: 'accept', value: '*/*' },
  ],
  body: '{"a":1}',
});

test('303 turns any method but GET and HEAD into a GET without a body', () => {
  const methods: readonly HttpMethod[] = ['POST', 'PUT', 'PATCH', 'DELETE'];
  for (const method of methods) {
    const next = followed({ ...post, method }, 303, '/done');
    assert.equal(next.method, 'GET');
    assert.deepEqual(next.body, { kind: 'NoBody' });
    assert.deepEqual(next.headers.map((header) => header.name), ['authorization', 'cookie', 'accept']);
  }
  assert.equal(followed({ ...post, method: 'HEAD', body: { kind: 'NoBody' } }, 303, '/done').method, 'HEAD');
  assert.equal(followed(request('GET', 'https://api.example.com/a'), 303, '/done').method, 'GET');
});

test('301 and 302 turn a POST into a GET and leave other methods alone', () => {
  for (const status of [301, 302]) {
    const fromPost = followed(post, status, '/moved');
    assert.equal(fromPost.method, 'GET');
    assert.deepEqual(fromPost.body, { kind: 'NoBody' });
    const fromPut = followed({ ...post, method: 'PUT' }, status, '/moved');
    assert.equal(fromPut.method, 'PUT');
    assert.deepEqual(fromPut.body, post.body);
    assert.deepEqual(fromPut.headers, post.headers);
  }
});

test('307 and 308 keep the method, the body and the headers', () => {
  for (const status of [307, 308]) {
    const next = followed(post, status, '/again');
    assert.equal(next.method, 'POST');
    assert.deepEqual(next.body, post.body);
    assert.deepEqual(next.headers, post.headers);
    assert.equal(next.role, post.role);
    assert.deepEqual(next.caller, post.caller);
  }
});

test('a redirect to another host does not carry the caller\'s credentials', () => {
  const next = followed(post, 307, 'https://other.example.com/x');
  assert.deepEqual(next.headers.map((header) => header.name), ['content-type', 'Content-Language', 'accept']);
  assert.equal(next.url.host, 'other.example.com');
});

test('a Location is resolved against the URL that was requested', () => {
  const base = url('https://api.example.com/a/b?x=1');
  const resolved = (reference: string): string => {
    const result = resolveLocation(base, reference);
    assert.ok(result.ok, reference);
    return formatHttpsUrl(result.value);
  };
  assert.equal(resolved('https://other.example.com/z?q=1'), 'https://other.example.com/z?q=1');
  assert.equal(resolved('//other.example.com/z'), 'https://other.example.com/z');
  assert.equal(resolved('/c/d'), 'https://api.example.com/c/d');
  assert.equal(resolved('c'), 'https://api.example.com/a/c');
  assert.equal(resolved('./c/../d?y=2'), 'https://api.example.com/a/d?y=2');
  assert.equal(resolved('../c'), 'https://api.example.com/c');
  assert.equal(resolved('?y=2'), 'https://api.example.com/a/b?y=2');
  assert.equal(resolved('#top'), 'https://api.example.com/a/b?x=1');
  assert.equal(resolved('  /c  '), 'https://api.example.com/c');
});

test('a Location the proxy cannot send to is unfollowable, with the reason', () => {
  const get = request('GET', 'https://api.example.com/a/b');
  assert.deepEqual(redirectStep(get, 302, location('http://api.example.com/a')), {
    kind: 'Unfollowable',
    method: 'GET',
    denial: { kind: 'NotHttps', url: 'http://api.example.com/a' },
  });
  assert.deepEqual(redirectStep(get, 302, location('//127.0.0.1/a')), {
    kind: 'Unfollowable',
    method: 'GET',
    denial: { kind: 'MalformedUrl', url: '//127.0.0.1/a', detail: 'the host is an IP literal' },
  });
  for (const bad of ['https://user@api.example.com/', '../../../etc', '/a%2f..', '', 'https://[::1]/', 'https://169.254.169.254/latest/meta-data']) {
    const step = redirectStep(get, 307, location(bad));
    assert.equal(step.kind === 'Unfollowable' ? step.denial.kind : step.kind, 'MalformedUrl', bad);
  }
});

test('only redirect statuses with a Location are redirects', () => {
  const get = request('GET', 'https://api.example.com/a');
  for (const status of [200, 201, 300, 304, 305, 306, 400, 500]) {
    assert.deepEqual(redirectStep(get, status, location('/elsewhere')), { kind: 'NotRedirect' });
  }
  assert.deepEqual(redirectStep(get, 302, [{ name: 'content-type', value: 'text/html' }]), { kind: 'NotRedirect' });
  assert.equal(redirectStep(get, 302, [{ name: 'LOCATION', value: '/x' }]).kind, 'Follow');
});
