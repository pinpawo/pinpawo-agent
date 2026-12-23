// Each process gets a new Host, registry, model, graph and FileSaver. Results
// come back to this parent for assertions, never to a later process as input.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const local = (path: string) => fileURLToPath(new URL(path, import.meta.url));

type Step = {
  pid: number;
  phase: string;
  review?: string;
  writes: string[];
  published: string[];
  hits: string[];
  queryBound: boolean;
};

function run(arm: 'A' | 'B', decision: 'approve' | 'reject') {
  const dir = mkdtempSync(join(tmpdir(), 'evidence-lane-'));
  try {
    const env = { ...process.env, PINPAWO_WORKSPACES_DIR: dir, LANGCHAIN_TRACING_V2: 'false',
      LANGSMITH_TRACING: 'false', LANGFUSE_TRACING_ENABLED: 'false', EVIDENCE_LANE: arm === 'B' ? '1' : '0' };
    const steps = ['start', 'resume', 'continue'].map(phase => {
      const stdout = execFileSync(process.execPath, [
        '--import', local('../../../support/isolateSessions.mjs'), '--import', 'tsx/esm',
        '--import', local('./install.ts'), local('./host-turn.ts'), dir, phase, decision,
      ], { env, encoding: 'utf8', timeout: 60_000 });
      return JSON.parse(stdout.trim().split('\n').at(-1)!) as Step;
    });
    const [start, resume, continuation] = steps;
    assert.equal(new Set(steps.map(step => step.pid)).size, steps.length);
    assert.ok(start.review && start.review === resume.review);
    const issued = steps.flatMap(step => step.writes);
    assert.equal(new Set(issued).size, decision === 'approve' ? 2 : 1);
    assert.deepEqual(start.published, arm === 'B' ? start.writes : []);
    assert.deepEqual(resume.published.sort(), arm === 'B' ? [...issued].sort() : []);
    assert.deepEqual(continuation.published.sort(), arm === 'B' ? [...issued].sort() : []);
    // Reject closes the turn. Check the surviving sibling on the next user turn.
    assert.deepEqual(resume.hits, decision === 'reject' ? [] : arm === 'B' ? issued : resume.writes);
    assert.equal(continuation.queryBound, arm === 'B');
    assert.deepEqual(continuation.hits, arm === 'B' ? issued : []);
    console.log(JSON.stringify({ arm, decision, steps }));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

for (const decision of ['approve', 'reject'] as const) {
  run('A', decision);
  run('B', decision);
}
