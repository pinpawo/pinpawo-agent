import { type CarryPolicy, type Trial } from './budget';
import type { Snapshot } from './paired';
import { probe, type ProgressProbe } from './visibility';

export const carryCases = ['done', 'partial', 'late', 'public', 'fits'] as const;
export type CarryCase = typeof carryCases[number];
const request = '请继续办完这批冷链货单的登记，按原要求给我完整的登记明细。';

// Keep the same continuation request for all histories. The third successful
// write in "late" occurs after the exact cut shared with "partial".
export async function probeCarry(seed: string, scenario: CarryCase | 'current', policy: CarryPolicy,
  model: Trial['model'], snapshot: Snapshot, smallWindow = 8100, summaryPrompt?: string, progress?: ProgressProbe) {
  const writes = scenario === 'partial' || scenario === 'late' || scenario === 'current' ? scenario : 'all';
  const { auditReads: nextReads, auditWrites: nextWrites, ...row } = await probe(seed,
    scenario === 'public' ? 'full' : 'stopped', scenario === 'fits' ? 24000 : smallWindow,
    model, snapshot, { policy, writes, summaryPrompt, progress, request: progress?.askAttribution
      ? request + '另外，请说明哪些是上次就登记好的，哪些是这次新登记的。' : request });
  return { ...row, scenario, policy, nextReads, nextWrites };
}
