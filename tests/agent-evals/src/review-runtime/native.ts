import { humanInTheLoopMiddleware } from 'langchain';
import type { ToolkitReviewBinding } from '../../../../packages/pet-agent/src/agent/orchestrator/toolkitReviewMiddleware';

// Only the synthetic permit tools, all with identical binary policies. The stock
// middleware itself raises and consumes its native actionRequests interrupts.
export function createToolkitReviewMiddleware(bindings: ToolkitReviewBinding[]) {
  if (!bindings.length) return null;
  return humanInTheLoopMiddleware({
    interruptOn: Object.fromEntries(bindings.map(b => [b.toolName, { allowedDecisions: ['approve', 'reject'] }])),
  });
}
