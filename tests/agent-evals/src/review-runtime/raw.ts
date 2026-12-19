// Ablation: leave native replay intact but remove both uses of receipt matching
// (filtering settled interrupts and carrying completed deliveries to fresh input).
export * from '../../../../packages/pet-agent/src/agent/orchestrator/runtime/parallelDelegations';
export const settledBranches = () => [];
