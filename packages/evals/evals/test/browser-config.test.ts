// The browser setting of the configuration (design 7.3, 11, 24.4): two
// origins, and how the agent reaches the network, stated and never assumed.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { describeConfigError, parseConfig } from '@fwa/runtime';
import { hostToolRegistry } from '@fwa/host-node/assemble';
import { DEFAULT_EXAMPLE, exampleConfig } from '../src/fixtures/config.ts';
import type { ExampleBrowser } from '../src/fixtures/config.ts';

const APP = 'http://127.0.0.1:8787';
const SANDBOX = 'http://127.0.0.1:8788';
const RELAY = 'http://127.0.0.1:8789';

function problems(text: string): string {
  const parsed = parseConfig(text, hostToolRegistry().descriptors);
  return parsed.ok ? '' : describeConfigError(parsed.error);
}

function withBrowser(browser: ExampleBrowser): string {
  return exampleConfig({ ...DEFAULT_EXAMPLE, browser });
}

/** The example with one top-level setting replaced, as a hand-written file could have it. */
function edited(text: string, change: (config: { [name: string]: unknown }) => void): string {
  const config: unknown = JSON.parse(text);
  assert.ok(typeof config === 'object' && config !== null);
  change(config as { [name: string]: unknown });
  return JSON.stringify(config);
}

test('a browser configuration with two origins and a stated way to the network parses (7.3, 24.4)', () => {
  assert.equal(problems(withBrowser({ kind: 'Browser', appOrigin: APP, sandboxOrigin: SANDBOX, modelAccess: { kind: 'relay', origin: RELAY } })), '');
  assert.equal(problems(withBrowser({ kind: 'Browser', appOrigin: APP, sandboxOrigin: SANDBOX, modelAccess: { kind: 'local-key' } })), '');
  assert.equal(problems(withBrowser({ kind: 'NoBrowser' })), '');
});

test('one origin instead of two is refused (section 11)', () => {
  const found = problems(withBrowser({ kind: 'Browser', appOrigin: APP, sandboxOrigin: APP, modelAccess: { kind: 'local-key' } }));
  assert.match(found, /the workspace realm must run on an origin of its own/);
});

test('an origin with a path, or plain http away from the machine itself, is refused (section 11)', () => {
  assert.match(problems(withBrowser({ kind: 'Browser', appOrigin: `${APP}/app`, sandboxOrigin: SANDBOX, modelAccess: { kind: 'local-key' } })), /browser\.appOrigin must be an origin/);
  assert.match(problems(withBrowser({ kind: 'Browser', appOrigin: APP, sandboxOrigin: 'http://sandbox.example', modelAccess: { kind: 'local-key' } })), /browser\.sandboxOrigin must be an origin/);
  assert.equal(problems(withBrowser({ kind: 'Browser', appOrigin: 'https://app.example', sandboxOrigin: 'https://sandbox.example', modelAccess: { kind: 'local-key' } })), '');
});

test('a static host names the sandbox origin "null", an opaque one, and nothing else that is not an origin (section 11, S3)', () => {
  assert.equal(problems(withBrowser({ kind: 'Browser', appOrigin: 'https://pages.example', sandboxOrigin: 'null', modelAccess: { kind: 'local-key' } })), '');
  assert.match(problems(withBrowser({ kind: 'Browser', appOrigin: 'null', sandboxOrigin: SANDBOX, modelAccess: { kind: 'local-key' } })), /browser\.appOrigin must be an origin/);
  assert.match(problems(withBrowser({ kind: 'Browser', appOrigin: APP, sandboxOrigin: 'opaque', modelAccess: { kind: 'local-key' } })), /browser\.sandboxOrigin must be an origin/);
});

test('model access has no default: a configuration without it does not parse (24.4)', () => {
  const text = edited(withBrowser({ kind: 'Browser', appOrigin: APP, sandboxOrigin: SANDBOX, modelAccess: { kind: 'local-key' } }), (config) => {
    config['browser'] = { kind: 'Browser', appOrigin: APP, sandboxOrigin: SANDBOX };
  });
  assert.match(problems(text), /modelAccess/);
  const missing = edited(withBrowser({ kind: 'NoBrowser' }), (config) => {
    delete config['browser'];
  });
  assert.match(problems(missing), /browser/);
});

test('the relay is never the sandbox origin, and the secrets are where the mode says they are (24.4)', () => {
  assert.match(problems(withBrowser({ kind: 'Browser', appOrigin: APP, sandboxOrigin: SANDBOX, modelAccess: { kind: 'relay', origin: SANDBOX } })), /the relay holds the secrets and the sandbox must not/);
  const relay = withBrowser({ kind: 'Browser', appOrigin: APP, sandboxOrigin: SANDBOX, modelAccess: { kind: 'relay', origin: RELAY } });
  const local = withBrowser({ kind: 'Browser', appOrigin: APP, sandboxOrigin: SANDBOX, modelAccess: { kind: 'local-key' } });
  const store = (text: string, kind: string): string =>
    edited(text, (config) => {
      const secrets = config['secrets'];
      assert.ok(typeof secrets === 'object' && secrets !== null);
      config['secrets'] = { ...secrets, store: kind };
    });
  assert.match(problems(store(relay, 'AppOriginStorage')), /secrets\.store must be "Environment"/);
  assert.match(problems(store(local, 'Environment')), /secrets\.store must be "AppOriginStorage"/);
  assert.match(problems(store(withBrowser({ kind: 'NoBrowser' }), 'AppOriginStorage')), /exists only in a browser/);
});
