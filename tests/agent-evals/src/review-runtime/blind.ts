// Negative control. Keep the saved Worker history and the current delegation
// intact, withholding earlier private evidence only at model input.
import { createWorkerHistory as native } from '../../../../packages/pet-agent/src/subagent/workerHistory';

export function createWorkerHistory(...args: Parameters<typeof native>) {
  const worker = native(...args);
  if (!worker) return;
  const wrap = worker.wrapModelCall!;
  worker.wrapModelCall = (request, handler) =>
    wrap({ ...request, state: { ...request.state, includeWorkerHistory: false } }, handler);
  return worker;
}
