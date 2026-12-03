// The workspace ID a visitor may give with a Claude key. A key that is not
// scoped to one workspace needs it on each request, in the header
// `anthropic-workspace-id`. The configuration already says how a value goes
// beside a key (`HeaderAndFixed`, 24.4): the ID becomes the fixed header of the
// binding that attaches the key, and the egress proxy sends both, as it sends
// whatever a configuration names. It is not a secret.

import type { SecretAttachment } from '@fwa/core';
import { checkEgressParameters, describeParameterProblem } from '@fwa/egress';
import type { Config } from '@fwa/runtime';

export const WORKSPACE_ID_HEADER = 'anthropic-workspace-id';

/** The configuration with `id` sent beside the key stored as `variable`, wherever that key is attached. */
export function withWorkspaceId(config: Config, variable: string, id: string): Config {
  const secret = config.secrets.names.find((name) => name.variable === variable);
  if (secret === undefined) throw new Error(`the configuration holds no key named ${variable} for a workspace ID to go with`);
  let bound = 0;
  const bindings = config.egress.bindings.map((binding) => {
    if (binding.secret !== secret.id) return binding;
    if (binding.attach.kind !== 'Header') throw new Error(`the key ${variable} is attached as ${binding.attach.kind}, and a workspace ID goes beside a key sent in a header`);
    bound += 1;
    const attach: SecretAttachment = { kind: 'HeaderAndFixed', header: binding.attach.header, prefix: binding.attach.prefix, fixed: [{ name: WORKSPACE_ID_HEADER, value: id }] };
    return { ...binding, attach };
  });
  if (bound === 0) throw new Error(`the configuration attaches the key ${variable} nowhere, so a workspace ID would go nowhere`);
  const egress = { ...config.egress, bindings };
  // Checked as every configuration's attachments are: an ID that is not one line of a header value is refused here.
  const problems = checkEgressParameters(egress);
  if (problems.length > 0) throw new Error(`the workspace ID cannot be sent: ${problems.map(describeParameterProblem).join('; ')}`);
  return { ...config, egress };
}
