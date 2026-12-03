// Where the demo's files are, relative to its page. The demo has three agents,
// each with a boot file of its own: one plays a script, and the other two are
// the shipped agent with a visitor's key for Claude or for OpenAI.

import { fields, integer } from '@fwa/codec';
import type { Codec } from '@fwa/codec';

/** The vendors a visitor can give a key for, as the demo names them in its addresses. */
export type DemoVendor = 'claude' | 'openai';

export const DEMO_VENDORS: readonly DemoVendor[] = ['claude', 'openai'];

export const DEMO_BOOT = {
  settings: 'host/demo.json',
  scripted: 'host/boot-scripted.json',
  claude: 'host/boot-claude.json',
  openai: 'host/boot-openai.json',
} as const;

/** The scripts of the demo's two agents' Workers. The one with a key is told its vendor in its address. */
export const DEMO_SCRIPTS = {
  scriptedAgent: 'scripted-agent.js',
  keyAgent: 'agent.js',
  style: 'demo.css',
} as const;

/** The vendor a key agent's address names, or nothing when it names none the demo has. */
export function vendorIn(search: string): DemoVendor | undefined {
  const named = new URLSearchParams(search).get('vendor');
  return DEMO_VENDORS.find((vendor) => vendor === named);
}

/** Where each vendor's key is stored, as the configuration names it (24.4). */
export const DEMO_KEY_NAMES: { readonly [vendor in DemoVendor]: string } = {
  claude: 'ANTHROPIC_API_KEY',
  openai: 'OPENAI_API_KEY',
};

/** The demo's own settings, which the page reads (`DEMO_BOOT.settings`). Every one is required. */
export interface DemoSettings {
  /** The largest workspace the page keeps in this browser, in bytes. A larger one is kept in memory alone, and the page says so. */
  readonly storedWorkspaceBytes: number;
}

export const demoSettings: Codec<DemoSettings> = fields<DemoSettings>({ storedWorkspaceBytes: integer });

/** The parameter of the key agent's address that holds the workspace ID given with a Claude key, when one was. */
export const WORKSPACE_ID_PARAMETER = 'workspace';
