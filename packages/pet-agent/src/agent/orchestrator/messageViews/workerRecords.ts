import { AsyncLocalStorage } from 'node:async_hooks';
import type { BaseMessage } from '@langchain/core/messages';
import { delegationMessageScopesEqual, type DelegationMessageScope } from '../../messages';
import { readDelegationDeliveries } from '../executionMessages';

type WorkerView = {
  scope: DelegationMessageScope;
  messages: readonly BaseMessage[];
};

// Keep only references to the last model-visible Worker view for each parallel
// branch. No private messages in task returns, Root state or Host configuration.
const pending = new AsyncLocalStorage<Map<string, WorkerView>>();

export function withWorkerViews<T>(run: () => T) {
  return pending.run(new Map(), run);
}

export function recordWorkerView(view: WorkerView) {
  pending.getStore()?.set(view.scope.delegationId, view);
}

export function takeDeliveredViews(messages: readonly BaseMessage[], runId: string) {
  const views = pending.getStore();
  if (!views?.size) return [];
  const delivered = readDelegationDeliveries(messages).flatMap(({ scope }) => {
    const view = views.get(scope.delegationId);
    return view && scope.runId === runId && delegationMessageScopesEqual(scope, view.scope) ? [view] : [];
  });
  views.clear();
  return delivered;
}
