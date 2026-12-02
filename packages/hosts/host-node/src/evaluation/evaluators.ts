// The source of evaluation evidence the command line gives a session (17.3):
// the one its configuration names. An embedding may give its own instead.

import { none, some } from '@fwa/core';
import type { Option } from '@fwa/core';
import { githubActionsEvaluation } from '@fwa/runtime';
import type { Config, EvaluationPort } from '@fwa/runtime';
import { localEvaluation } from './local.ts';
import type { HarnessLauncher } from './local.ts';

export interface EvaluatorHost {
  readonly harness: HarnessLauncher;
  readonly environment: { readonly [name: string]: string | undefined };
  readonly now: () => number;
}

/** The port for a configuration in `propose` mode, and none in the other modes, which ask for no evidence. */
export function configuredEvaluation(config: Config, host: EvaluatorHost): Option<EvaluationPort> {
  const settings = config.selfImprovement;
  if (settings.mode !== 'propose') return none;
  const { evaluator, repository } = settings;
  switch (evaluator.kind) {
    case 'GitHubActions':
      return some(githubActionsEvaluation(evaluator, repository, host.now));
    case 'Local':
      return some(localEvaluation({ settings: evaluator, repository, harness: host.harness, environment: host.environment, now: host.now }));
  }
}
