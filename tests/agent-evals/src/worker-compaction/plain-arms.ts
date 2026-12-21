import { createHash } from 'node:crypto';
import { conclusionPrompts, factPrompts } from './prompts';

export function plainArms(conclusions = false) {
  const prompts = conclusions ? conclusionPrompts : { A: factPrompts.direct, B: factPrompts.direct };
  return Object.entries(prompts).map(([arm, template]) => ({
    arm, template,
    policy: arm === 'A' ? 'tail' as const : 'plain' as const,
    prompt: createHash('sha256').update(template).digest('hex'),
  }));
}
