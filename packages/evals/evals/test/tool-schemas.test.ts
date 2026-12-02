// Every tool the Node host offers is sent to a vendor as JSON Schema (19.3). The
// scripted model never reads those schemas, so a malformed one shows only on a
// live call: a live run on 2026-12-01 failed at its first model call because one
// did not parse. This holds every tool's schema to JSON and to an object shape.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { toJsonSchema } from '@fwa/codec';
import { nodeToolRegistry } from '@fwa/host-node';

test('19.3: every tool of the Node host has an input schema that is JSON text describing an object', () => {
  const descriptors = nodeToolRegistry().descriptors;
  assert.ok(descriptors.length > 40, `${descriptors.length} tools`);
  for (const descriptor of descriptors) {
    let schema: unknown;
    assert.doesNotThrow(() => {
      schema = JSON.parse(toJsonSchema(descriptor.input));
    }, `the schema of ${descriptor.name} is JSON text`);
    assert.equal(typeof schema === 'object' && schema !== null && 'type' in schema ? schema.type : undefined, 'object', descriptor.name);
  }
});
