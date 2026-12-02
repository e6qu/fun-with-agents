// The conformance suite of the Secrets port (5.2, 24.3, 24.4): where the
// egress proxy reads secret values from, and nothing else does. A host keeps
// them where its section of 24.4 says (environment variables on Node and Deno,
// the app origin's storage in a browser); every host answers the same way.
//
// `holder` sets what the backing holds under a variable's name (an empty text
// is what an unset variable or an emptied entry reads as) and makes the port
// over a list of names.

import { SecretId } from '@fwa/core';
import type { Secrets } from '@fwa/egress';
import { branded, caseList, equal } from './expect.ts';
import type { ConformanceCase } from './expect.ts';

export interface SecretsUnderTest {
  /** Sets the value held under `variable`. An empty value is the same as none. */
  readonly hold: (variable: string, value: string) => Promise<void>;
  /** The port over these names: which variable holds which secret. */
  readonly secrets: (names: readonly { readonly id: SecretId; readonly variable: string }[]) => Secrets;
}

const id = (text: string): SecretId => branded(SecretId.parse, text);

export function secretsConformanceCases(holder: () => SecretsUnderTest, prefix: string): readonly ConformanceCase[] {
  const { cases, add } = caseList();
  // Each case uses names of its own, so cases do not see each other's values on a backing they share.
  let serial = 0;
  const variable = (): string => {
    serial += 1;
    return `${prefix}_${serial}`;
  };

  add('Secrets: a named secret reads as the value its variable holds, exactly (24.4)', async () => {
    const backing = holder();
    const [a, b] = [variable(), variable()];
    const long = `sk-${'A1b2-C3d4_'.repeat(40)}`;
    await backing.hold(a, 'sk-ant-conformance-0123456789');
    await backing.hold(b, long);
    const secrets = backing.secrets([
      { id: id('model-key'), variable: a },
      { id: id('other-key'), variable: b },
    ]);
    equal(await secrets.read(id('model-key')), { ok: true, value: 'sk-ant-conformance-0123456789' }, 'the first');
    equal(await secrets.read(id('other-key')), { ok: true, value: long }, 'a long value');
  });

  add('Secrets: a secret whose variable holds nothing, or that is not named, is missing', async () => {
    const backing = holder();
    const [empty, never] = [variable(), variable()];
    await backing.hold(empty, '');
    const secrets = backing.secrets([
      { id: id('empty-key'), variable: empty },
      { id: id('unset-key'), variable: never },
    ]);
    equal(await secrets.read(id('empty-key')), { ok: false, error: { kind: 'SecretMissing', id: 'empty-key' } }, 'an empty value');
    equal(await secrets.read(id('unset-key')), { ok: false, error: { kind: 'SecretMissing', id: 'unset-key' } }, 'a variable never set');
    equal(await secrets.read(id('not-named')), { ok: false, error: { kind: 'SecretMissing', id: 'not-named' } }, 'an id not named');
  });

  add('Secrets: the value is read at each read and never copied', async () => {
    const backing = holder();
    const name = variable();
    const secrets = backing.secrets([{ id: id('rotating-key'), variable: name }]);
    equal((await secrets.read(id('rotating-key'))).ok, false, 'missing before it is set');
    await backing.hold(name, 'first-value');
    equal(await secrets.read(id('rotating-key')), { ok: true, value: 'first-value' }, 'set after the port was made');
    await backing.hold(name, 'second-value');
    equal(await secrets.read(id('rotating-key')), { ok: true, value: 'second-value' }, 'changed');
    await backing.hold(name, '');
    equal((await secrets.read(id('rotating-key'))).ok, false, 'emptied');
  });

  return cases;
}
