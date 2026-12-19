// Only HostGraphService imports this facade. Host still runs admission checks,
// its actual graph stream, callbacks, event projection and session settlement.
import { createOrchestratorGraph as create, type OrchestratorConfig } from '@pinpawo/pet-agent';
import { Command, isCommand, RunControl } from '@langchain/langgraph';
import { createOrchestratorGraph as withoutPreparation } from './unprepared';
import { batchResume } from './batch';
export * from '@pinpawo/pet-agent';
export { readPendingInterrupt } from './batch';

// Preserve the single-address input to the experimental bridge. The production
// arm uses the real Host and runtime mapping, never this facade.
export function buildReviewCommand(_pending: unknown, resume: { interruptId: string; value: unknown }) {
  return new Command({ resume: { [resume.interruptId]: resume.value } });
}

export let control: RunControl;
export function startTurn() { control = new RunControl(); }
export const commands: number[] = [];

export function createOrchestratorGraph(config: OrchestratorConfig) {
  const graph = process.argv[2] === 'raw' ? withoutPreparation(config) : create(config);
  const stream: typeof graph.stream = async (input, options) => {
    if (isCommand(input)) {
      // Test-only path for resuming a stopped run without supplying any new decisions.
      if (Object.hasOwn(input.resume as object, 'resume-without-input')) input = null;
      else {
        const snapshot = await graph.getState({ configurable: options?.configurable });
        const resume = batchResume(snapshot, input.resume as Parameters<typeof batchResume>[1]);
        commands.push(Object.keys(resume).length);
        input = new Command({ resume });
      }
    }
    return graph.stream(input, { ...options, control,
      ...(process.argv[2] === 'sync' && { durability: 'sync' as const }),
    });
  };
  return { ...graph, stream };
}
