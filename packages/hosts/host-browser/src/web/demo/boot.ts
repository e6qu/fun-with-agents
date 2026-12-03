// Where the demo's files are, relative to its page. The demo has three agents,
// each with a boot file of its own: one plays a script, and the other two are
// the shipped agent with a visitor's key for Claude or for OpenAI.

/** The vendors a visitor can give a key for, as the demo names them in its addresses. */
export type DemoVendor = 'claude' | 'openai';

export const DEMO_VENDORS: readonly DemoVendor[] = ['claude', 'openai'];

export const DEMO_BOOT = {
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
