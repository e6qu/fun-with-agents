// The configuration's sections (29.2): the session's file is every section;
// a part used alone takes a file with its own sections and refuses any other.
// `fwa sandbox create` takes the realm settings, `fwa relay` the egress and
// browser settings. Every setting of a section stays required.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { REALM_SECTIONS, RELAY_SECTIONS, describeConfigError, parseConfig, parseRealmSettings, parseRelaySettings, realmSettingsJson, relaySettingsJson } from '@fwa/runtime';
import type { Result } from '@fwa/core';
import type { ConfigError } from '@fwa/runtime';
import { hostToolRegistry } from '@fwa/host-node/assemble';
import { DEFAULT_EXAMPLE, exampleConfig, exampleSections } from '../src/fixtures/config.ts';
import { repository } from './eval-support.ts';

const BROWSER_RELAY = { ...DEFAULT_EXAMPLE, browser: { kind: 'Browser', appOrigin: 'http://127.0.0.1:8787', sandboxOrigin: 'http://127.0.0.1:8788', modelAccess: { kind: 'relay', origin: 'http://127.0.0.1:8789' } } } as const;

function problem<T>(parsed: Result<T, ConfigError>): string {
  return parsed.ok ? '' : describeConfigError(parsed.error);
}

function session(text: string) {
  const parsed = parseConfig(text, hostToolRegistry().descriptors);
  if (!parsed.ok) throw new Error(describeConfigError(parsed.error));
  return parsed.value;
}

function without(text: string, section: string): string {
  const parsed = JSON.parse(text) as { [section: string]: unknown };
  delete parsed[section];
  return JSON.stringify(parsed);
}

test('29.2: the realm settings and the relay settings are sections of the session configuration, and each is required there too', () => {
  const whole = exampleConfig(BROWSER_RELAY);
  const keys = Object.keys(JSON.parse(whole) as object);
  for (const section of [...REALM_SECTIONS, ...RELAY_SECTIONS]) {
    assert.ok(keys.includes(section), section);
    assert.match(problem(parseConfig(without(whole, section), hostToolRegistry().descriptors)), new RegExp(`\\$\\.${section}: expected a value, found nothing`), section);
  }
});

test('29.2: a file of the realm settings alone parses, and is the same settings as the session configuration it was taken from', () => {
  const realm = parseRealmSettings(exampleSections(DEFAULT_EXAMPLE, REALM_SECTIONS));
  assert.ok(realm.ok, problem(realm));
  assert.equal(realmSettingsJson(realm.value), realmSettingsJson(session(exampleConfig(DEFAULT_EXAMPLE))));
  // What `realmSettingsJson` writes is a file `fwa sandbox create` takes.
  assert.ok(parseRealmSettings(realmSettingsJson(realm.value)).ok);
});

test("29.2: the realm settings parser refuses each missing setting of its own section, and a section that is not its own", () => {
  const text = exampleSections(DEFAULT_EXAMPLE, REALM_SECTIONS);
  for (const section of REALM_SECTIONS) assert.match(problem(parseRealmSettings(without(text, section))), new RegExp(`\\$\\.${section}: expected a value, found nothing`), section);
  const nested = JSON.parse(text) as { filesystem: { [key: string]: unknown } };
  delete nested.filesystem['maxFileBytes'];
  assert.match(problem(parseRealmSettings(JSON.stringify(nested))), /\$\.filesystem\.maxFileBytes: expected a value, found nothing/);
  assert.match(problem(parseRealmSettings(exampleConfig(DEFAULT_EXAMPLE))), /"roles" is not one of the realm settings, and this file takes only those: processKillGraceMs, filesystem, workingDirectory/);
  const extra = JSON.parse(text) as { [key: string]: unknown };
  extra['egress'] = {};
  assert.match(problem(parseRealmSettings(JSON.stringify(extra))), /"egress" is not one of the realm settings/);
  // Section 28: a named sandbox's idle stop is required, and one too short for any session to join is refused.
  const hasty = JSON.parse(text) as { [key: string]: unknown };
  hasty['sandboxIdleStopMs'] = 10;
  assert.match(problem(parseRealmSettings(JSON.stringify(hasty))), /sandboxIdleStopMs is 10; it must be at least 1000/);
  assert.match(problem(parseConfig(exampleConfig(DEFAULT_EXAMPLE).replace(/"sandboxIdleStopMs": \d+/, '"sandboxIdleStopMs": 10'), hostToolRegistry().descriptors)), /sandboxIdleStopMs is 10/);
});

test('29.2: a file of the egress, browser and server settings alone parses, is the same settings as its session configuration, and is checked as the session parser checks them', () => {
  const text = exampleSections(BROWSER_RELAY, RELAY_SECTIONS);
  const relay = parseRelaySettings(text);
  assert.ok(relay.ok, problem(relay));
  assert.equal(relaySettingsJson(relay.value), relaySettingsJson(session(exampleConfig(BROWSER_RELAY))));
  assert.ok(parseRelaySettings(relaySettingsJson(relay.value)).ok);
  for (const section of RELAY_SECTIONS) assert.match(problem(parseRelaySettings(without(text, section))), new RegExp(`\\$\\.${section}: expected a value, found nothing`), section);
  assert.match(problem(parseRelaySettings(exampleConfig(BROWSER_RELAY))), /"roles" is not one of the egress, browser and server settings/);
  // Section 11 and 24.4, as the session parser says them.
  const oneOrigin = JSON.parse(text) as { browser: { sandboxOrigin: string; appOrigin: string } };
  oneOrigin.browser.sandboxOrigin = oneOrigin.browser.appOrigin;
  assert.match(problem(parseRelaySettings(JSON.stringify(oneOrigin))), /the workspace realm must run on an origin of its own/);
  const keysInBrowser = JSON.parse(text) as { secrets: { store: string } };
  keysInBrowser.secrets.store = 'AppOriginStorage';
  assert.match(problem(parseRelaySettings(JSON.stringify(keysInBrowser))), /with model access "relay" the secrets are the relay's: secrets\.store must be "Environment"/);
});

test('29.2: the shipped files of the parts used alone parse with their own parsers and agree with the configurations they go with', () => {
  const read = (name: string): string => readFileSync(join(repository, 'examples', name), 'utf8');
  const realm = parseRealmSettings(read('sandbox.json'));
  assert.ok(realm.ok, problem(realm));
  assert.equal(realmSettingsJson(realm.value), realmSettingsJson(session(read('config.claude.json'))));
  const relay = parseRelaySettings(read('relay.json'));
  assert.ok(relay.ok, problem(relay));
  assert.equal(relaySettingsJson(relay.value), relaySettingsJson(session(read('config.browser-relay.json'))));
});
