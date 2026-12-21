import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { evidenceCases } from './evidence-prompts';
import { conclusionPrompts, factPrompts, openQuestionsPrompt } from './prompts';

export const originalTaskContext = '这里的 <task> 是原始委派目标。你在延续已有的工作，结合最新要求、已有进展和未决问题判断当前还需要做什么。';

export function plainOptions(report = false) {
  const flag = { type: 'boolean' } as const;
  const { positionals: [tag, count = '6'], values } = parseArgs({
    allowPositionals: true, options: { interrupt: flag, conclusions: flag, continuity: flag, stress: flag, review: flag },
  });
  const { interrupt, conclusions, continuity, stress, review } = values;
  assert.ok(!review || report);
  assert.ok(!(continuity && conclusions) && (!stress || (continuity && !interrupt)));
  assert.match(tag ?? '', /^[a-z0-9_-]+$/i);
  assert.ok(Number.isInteger(+count) && +count > 0);
  const suite = stress ? 'stress' : continuity ? 'continuity' : conclusions ? 'conclusions' : 'plain';
  const cases = interrupt ? ['interrupted'] as const : stress ? ['correction', 'implicit'] as const : evidenceCases;
  return { ...values, cases, repeat: +count, arms: plainArms(conclusions, continuity),
    dir: join('.eval-results', 'worker-' + suite + '-' + tag) };
}

export function plainArms(conclusions = false, continuity = false) {
  const prompts = continuity
    ? { D: conclusionPrompts.D, E: conclusionPrompts.D, F: openQuestionsPrompt, G: openQuestionsPrompt }
    : conclusions ? conclusionPrompts : { A: factPrompts.direct, B: factPrompts.direct };
  return Object.entries(prompts).map(([arm, template]) => ({
    arm, template,
    context: continuity && (arm === 'E' || arm === 'G') ? originalTaskContext : undefined,
    policy: arm === 'A' ? 'tail' as const : 'plain' as const,
    prompt: createHash('sha256').update(template).digest('hex'),
  }));
}
