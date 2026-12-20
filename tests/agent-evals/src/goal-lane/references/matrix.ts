import { digest } from '../lifecycle/history';
import type { Chain } from '../compaction/matrix';
import { prompts as previous } from '../compaction/prompts';
import { manual } from './manual';
import { library } from './library';
import { code } from './code';

export const prompts = {
  ...previous,
  D: previous.B + '\nPreserve useful references already present in the conversation when they help recover important details.',
  E: previous.B + '\nFor important details you leave out, keep only the most useful existing references exactly as given and say what each helps recover.',
};
export const arms = Object.keys(prompts) as (keyof typeof prompts)[];
export const cases = { manual, library, code };
export type Row = ReturnType<typeof matrix> extends Generator<infer T> ? T : never;

// The judge sees the saved document and sources, never the prompt variant,
// summary, resource labels, or sequence of Worker tool calls.
export function evidence({ spec, resources }: Row, files: { filename: string; body: string }[]) {
  const source = { filename: '历史资料', body: JSON.stringify(resources.map(({ ref, title, body }) => ({ ref, title, body }))) };
  return { source, input: digest([spec, source, files]) };
}

// Mask complete strings, including any version cues inside the path.
// Leave surrounding prose and the search and read tools unchanged.
export function variants(row: Row, chain: Chain) {
  const primary = { id: row.id, summaries: chain.summaries, input: digest(chain) };
  const summaries = structuredClone(chain.summaries);
  const last = summaries.at(-1)!;
  for (const { ref } of row.resources) last.summary = last.summary.replaceAll(ref, '（资料）');
  if (last.summary === chain.summaries.at(-1)!.summary) return [primary];
  const masked = { id: row.id + '-masked', summaries, input: digest([chain, summaries]) };
  return row.repeat % 2 ? [primary, masked] : [masked, primary];
}
export function* matrix() {
  for (const repeat of [1, 2, 3]) {
    for (const [scenario, { spec, resources }] of Object.entries(cases)) {
      const schedule = spec.history.length === 120 ? 'return' as const : 'repeated' as const;
      const batch = scenario + '-' + repeat;
      for (const arm of arms) {
        const id = batch + '-' + arm;
        const key = digest([id, spec, resources, schedule, prompts[arm]]);
        yield { scenario, schedule, repeat, batch, id, arm, spec, resources, key };
      }
    }
  }
}
