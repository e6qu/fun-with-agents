// The adapter for a decision service, by the api it speaks (27.2).

import type { EgressProxy } from '@fwa/egress';
import type { Decisions } from '@fwa/ports';
import type { DecisionService } from '../config/decisions-config.ts';
import { openAIDecisions } from './openai-decisions.ts';
import { structuredDecisions } from './structured.ts';
import { systemOneDecisions } from './systemone.ts';
import { zeroShotDecisions } from './zero-shot.ts';

export function decisionsFor(egress: EgressProxy, service: DecisionService): Decisions {
  switch (service.api) {
    case 'SystemOne':
      return systemOneDecisions(egress, service);
    case 'OpenAIDecisions':
      return openAIDecisions(egress, service);
    case 'ZeroShotClassification':
      return zeroShotDecisions(egress, service);
    case 'AnthropicMessages':
    case 'OpenAIResponses':
    case 'ChatCompletions':
      return structuredDecisions(egress, { ...service, api: service.api });
  }
}
