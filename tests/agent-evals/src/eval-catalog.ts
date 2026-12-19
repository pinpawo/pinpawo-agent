/**
 * The maintained baseline, not every runnable experiment. General objectives
 * are shared scoring criteria; they are not a separate product track.
 */
export const evalCatalog = [
  { script: 'eval:entry-answer', track: 'pet-agent', area: 'Entry', level: 'decision' },
  { script: 'eval:supervisor-boundary', contextSource: 'mixed-probes', track: 'pet-agent', area: 'Plan Pending', level: 'turn' },
  { script: 'eval:supervisor-plan-adjustment', track: 'pet-agent', area: 'Plan Pending', level: 'turn' },
  { script: 'eval:supervisor-delivery-closure', track: 'pet-agent', area: 'Capability Delivery', level: 'turn' },
  { script: 'eval:lifecycle-composition', contextSource: 'flow-generated', track: 'pet-agent', area: 'Entry → Supervisor → Delivery', level: 'multi-turn' },
  { script: 'eval:lifecycle-composition:long', contextSource: 'flow-generated', track: 'pet-agent', area: 'Long E2E', level: 'multi-turn' },
  { script: 'eval:entry-publication-continuity', contextSource: 'flow-generated', track: 'pet-agent', area: 'Entry → Supervisor → Delivery', level: 'multi-turn' },
  { script: 'eval:budget-handoff', track: 'pet-agent', area: 'Recovery', level: 'multi-turn' },
  { script: 'eval:subagent', track: 'pet-agent', area: 'Capability Execution', level: 'turn' },
  { script: 'eval:auto-review-risk', track: 'pet-agent', area: 'Approval', level: 'decision' },
  { script: 'eval:studio-channel-entry', track: 'studio-channel', area: 'Entry', level: 'decision' },
  { script: 'eval:studio-pet-roles', track: 'studio-channel', area: 'Channel', level: 'turn' },
  { script: 'eval:supervisor-plan-first', track: 'diagnostic', area: 'Plan Pending', level: 'decision' },
  { script: 'eval:supervisor-details', track: 'diagnostic', area: 'Capability Discovery', level: 'turn' },
  { script: 'eval:supervisor-tool-history', track: 'diagnostic', area: 'Long Tool History', level: 'turn' },
  { script: 'eval:delegate-once', contextSource: 'mixed-probes', track: 'diagnostic', area: 'Entry → Supervisor → Delivery', level: 'turn' },
  { script: 'eval:message-isolation', contextSource: 'mixed-probes', track: 'diagnostic', area: 'Entry → Supervisor → Delivery', level: 'turn' },
  { script: 'eval:worker-deliveries', track: 'diagnostic', area: 'Capability Execution', level: 'turn' },
] as const;

export type EvalTrack = (typeof evalCatalog)[number]['track'];

export function suitesForTrack(track: EvalTrack) {
  return evalCatalog.filter((suite) => suite.track === track);
}
