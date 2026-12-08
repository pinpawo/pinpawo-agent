import { randomUUID } from 'node:crypto';
import { MemorySaver } from '@langchain/langgraph';

/** A real, isolated in-memory LangGraph session for a test or evaluation case. */
export function createAgentTestSession(threadId: string = randomUUID()) {
  return { checkpoint: new MemorySaver(), threadId };
}
