import type { BaseCheckpointSaver } from '@langchain/langgraph-checkpoint';
import { completedDelegationWrites, withCompletedDelegations } from '../runtime/parallelDelegations';
import { readPendingInterrupt } from './readPendingInterrupt';

/**
 * Validate stored interrupts before LangGraph interprets the checkpoint using
 * the current graph. Removed nodes can otherwise disappear from getState(),
 * making an unsupported pending action look idle. This reads and never migrates.
 */
export function validateCheckpointInterrupts(checkpointer: BaseCheckpointSaver): BaseCheckpointSaver {
  return new Proxy(checkpointer, {
    get(target, property, receiver) {
      if (property === 'getTuple') return async (...args: Parameters<BaseCheckpointSaver['getTuple']>) => {
        const tuple = await target.getTuple(...args);
        if (!tuple?.pendingWrites?.length) return tuple;
        for (const [, channel, value] of tuple.pendingWrites) {
          if (channel === '__interrupt__') readPendingInterrupt({ tasks: [{ interrupts: [value] }] });
        }
        // A completed Send can retain its old interrupt while another Send waits.
        // An addressed resume alone does not prove that a review was resolved.
        const completed = completedDelegationWrites(tuple);
        if (!completed.size) return tuple;
        const pendingWrites = tuple.pendingWrites.filter(([taskId, channel]) =>
          channel !== '__interrupt__' || !completed.has(taskId));
        return withCompletedDelegations({ ...tuple, pendingWrites }, completed);
      };
      const value = Reflect.get(target, property, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}
