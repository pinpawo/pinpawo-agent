import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { evidenceCases } from './evidence-prompts';
import { briefStress, rollingTemplate } from './brief';
import { timingTemplate } from './timing';
import { applicabilityPrompt, conclusionPrompts, factPrompts, openQuestionsPrompt } from './prompts';

export const originalTaskContext = '这里的 <task> 是原始委派目标。你在延续已有的工作，结合最新要求、已有进展和未决问题判断当前还需要做什么。';
const scopeContext = originalTaskContext +
  '结合当时核实的问题和材料版本，判断哪些结论仍然适用。此前没提到的事，不一定已经核实过。';

export const scopeArms = () => [
  variant('D', conclusionPrompts.D),
  variant('G', openQuestionsPrompt, originalTaskContext),
  variant('H', applicabilityPrompt, originalTaskContext),
  variant('I', openQuestionsPrompt, scopeContext),
  variant('J', applicabilityPrompt, scopeContext),
];

export function plainOptions(report = false) {
  const flag = { type: 'boolean' } as const;
  const { positionals: [tag, count = '6'], values } = parseArgs({
    allowPositionals: true, options: { interrupt: flag, conclusions: flag, continuity: flag,
      scope: flag, brief: flag, voice: flag, after: flag, stress: flag, followup: flag, review: flag,
      rolling: flag, timing: flag, from: { type: 'string' } },
  });
  const { interrupt, conclusions, continuity, scope, voice, stress, followup, review } = values;
  const brief = values.brief || voice || values.rolling || values.timing;
  assert.ok([voice, values.brief, values.rolling, values.timing].filter(Boolean).length <= 1);
  assert.ok(!values.after || (voice && !stress));
  if (values.from !== undefined) {
    assert.ok(voice);
    assert.match(values.from, /^[a-z0-9_-]+$/i);
  }
  const paired = !!(continuity || scope);
  assert.ok(!review || report);
  assert.ok([scope, continuity, conclusions, brief].filter(Boolean).length <= 1);
  assert.ok(!brief || !interrupt);
  assert.ok(!stress || ((paired || brief) && !interrupt));
  assert.ok(!followup || (scope && !stress && !interrupt));
  assert.match(tag ?? '', /^[a-z0-9_-]+$/i);
  assert.ok(Number.isInteger(+count) && +count > 0);
  const suite = values.timing ? (stress ? 'timing-stress' : 'timing') :
    values.rolling ? (stress ? 'rolling-stress' : 'rolling') :
    values.after ? 'voice-after' : voice ? (stress ? 'voice-stress' : 'voice') :
    brief ? (stress ? 'brief-stress' : 'brief') :
    followup ? 'scope-followup' : scope ? (stress ? 'scope-stress' : 'scope') :
    stress ? 'stress' : continuity ? 'continuity' : conclusions ? 'conclusions' : 'plain';
  const cases = values.timing ? (stress ? ['corrected', 'unknown'] as const : ['current', 'late', 'done', 'partial'] as const) :
    values.after ? ['done'] as const : interrupt ? ['interrupted'] as const :
    stress && brief ? briefStress :
    followup ? ['known', 'mixed'] as const :
    stress && scope ? ['correction', 'implicit', 'known', 'mixed'] as const :
    stress ? ['correction', 'implicit'] as const : evidenceCases;
  const arms = brief ? (values.timing ? ['A', 'B', 'C', 'D'] : ['A', 'B', 'C']).map(arm => ({
    ...variant(arm, values.timing ? timingTemplate(arm) : values.rolling ? rollingTemplate(arm) : conclusionPrompts.D),
    policy: 'plain' as const,
  }))
    : scope ? scopeArms() : plainArms(conclusions, continuity);
  return { ...values, brief, cases, repeat: +count, paired, arms,
    baseline: voice ? join('.eval-results', 'worker-brief' + (stress ? '-stress' : '') + '-' + (values.from ?? tag))
      : followup ? join('.eval-results', 'worker-scope-' + tag) : undefined,
    dir: join('.eval-results', 'worker-' + suite + '-' + tag) };
}

export function plainArms(conclusions = false, continuity = false) {
  const prompts = continuity
    ? { D: conclusionPrompts.D, E: conclusionPrompts.D, F: openQuestionsPrompt, G: openQuestionsPrompt }
    : conclusions ? conclusionPrompts : { A: factPrompts.direct, B: factPrompts.direct };
  return Object.entries(prompts).map(([arm, template]) => variant(arm, template,
    continuity && (arm === 'E' || arm === 'G') ? originalTaskContext : undefined));
}

function variant(arm: string, template: string, context?: string) {
  return {
    arm, template, context,
    policy: arm === 'A' ? 'tail' as const : 'plain' as const,
    prompt: createHash('sha256').update(template).digest('hex'),
  };
}
