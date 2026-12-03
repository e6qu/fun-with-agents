// The accessibility checker the a11y tests share (DESIGN 32.2): axe-core, at
// the version pinned in this package, run inside a Playwright page against the
// rules of WCAG 2.2 level AA. It is test code: no page, story or bundle
// imports it, and `test/isolation.test.ts` checks that.
//
// axe is put into the page through the debugging protocol, not a script tag,
// so the pages are checked under their own content security policy, which
// allows no inline or foreign script.
//
// The checks axe does not make (target sizes, the focus ring's contrast, text
// spacing and the like) are in `checks.ts`, given out from here as well.

import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import type { Page } from 'playwright';

export * from './checks.ts';

const AXE_SOURCE = readFileSync(createRequire(import.meta.url).resolve('axe-core/axe.min.js'), 'utf8');

/** The rule sets of WCAG 2.0, 2.1 and 2.2 at levels A and AA. */
export const WCAG_22_AA: readonly string[] = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];

export interface Violation {
  readonly rule: string;
  readonly impact: string;
  readonly help: string;
  readonly targets: readonly string[];
}

/** What axe sees in a page, typed for these tests, which are compiled without the DOM's types. */
interface AxeInPage {
  readonly axe: {
    run(
      context: string,
      options: { readonly runOnly: { readonly type: 'tag'; readonly values: readonly string[] }; readonly resultTypes: readonly string[] },
    ): Promise<{
      readonly violations: readonly {
        readonly id: string;
        readonly impact: string | null;
        readonly help: string;
        readonly nodes: readonly { readonly target: readonly unknown[] }[];
      }[];
    }>;
  };
}

/**
 * Every WCAG 2.2 AA violation axe finds in the part of the page `selector`
 * names (the whole document by default). Colour contrast is among the rules,
 * so the caller sets the colour scheme it means to check before calling.
 */
export async function violations(page: Page, selector = 'html'): Promise<readonly Violation[]> {
  const loaded = await page.evaluate(() => 'axe' in globalThis);
  if (!loaded) await page.evaluate(AXE_SOURCE);
  return page.evaluate(
    async ({ context, tags }) => {
      const { axe } = globalThis as unknown as AxeInPage;
      const result = await axe.run(context, { runOnly: { type: 'tag', values: tags }, resultTypes: ['violations'] });
      return result.violations.map((found) => ({
        rule: found.id,
        impact: found.impact ?? 'unknown',
        help: found.help,
        targets: found.nodes.map((node) => node.target.map(String).join(' ')),
      }));
    },
    { context: selector, tags: WCAG_22_AA },
  );
}

/** The violations as lines a failing assertion can show. */
export function describe(found: readonly Violation[]): string {
  return found.map((violation) => `${violation.rule} (${violation.impact}): ${violation.help} at ${violation.targets.join(', ')}`).join('\n');
}
