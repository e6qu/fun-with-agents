// Every fuzz target, by name.

import type { Target } from '../harness.ts';
import { codecTextTargets } from './codec-text.ts';
import { codecTargets } from './codecs.ts';
import { gitTargets } from './git.ts';
import { networkTargets } from './network.ts';
import { egressTargets } from './egress.ts';
import { providerTargets } from './providers.ts';
import { pythonTargets } from './python.ts';
import { shellTargets } from './shell.ts';
import { websocketTargets } from './websocket.ts';

export const TARGETS: readonly Target[] = [...codecTargets, ...codecTextTargets, ...gitTargets, ...shellTargets, ...networkTargets, ...providerTargets, ...egressTargets, ...websocketTargets, ...pythonTargets];

export function targetNamed(name: string): Target {
  const found = TARGETS.find((target) => target.name === name);
  if (found === undefined) throw new Error(`no fuzz target is named ${name}; the targets are ${TARGETS.map((target) => target.name).join(', ')}`);
  return found;
}
