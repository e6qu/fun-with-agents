// The agent's Worker with the vendors' own SDKs, exactly as the shipped entry
// has them (E10, V13), and the hooks a test reads the event log through.

import { anthropicProvider } from '@fwa/provider-anthropic';
import { openaiProvider } from '@fwa/provider-openai';
import { startAgent } from '../../src/web/agent.ts';
import { PATHS } from '../../src/messages/messages.ts';
import { installHooks, noteAnswers } from './hooks.ts';

noteAnswers();
startAgent({ providers: [anthropicProvider(), openaiProvider()], boot: PATHS.boot, configure: (config) => config, opened: installHooks([]) });
