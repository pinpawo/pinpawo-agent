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
  reads: string[];
  writes: string[];
  manifestHits: string[];
  manifestPublished: string[];
  published: string[];
  hits: string[];
  queryBound: boolean;
};

const arms = ['A', 'B', 'C', 'D'];

function run(arm: string, decision: 'approve' | 'reject') {
  const dir = mkdtempSync(join(tmpdir(), 'evidence-lane-'));
  try {
    const env = { ...process.env, PINPAWO_WORKSPACES_DIR: dir, LANGCHAIN_TRACING_V2: 'false',
      LANGSMITH_TRACING: 'false', LANGFUSE_TRACING_ENABLED: 'false', EVIDENCE_LANE: String(arms.indexOf(arm)) };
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
    // East collected a read before pausing. Its value must survive approval
    // without a second read and stay private on rejection.
    const published = arm !== 'A';
    assert.equal(start.reads.length, 1);
    assert.deepEqual(steps.flatMap(step => step.reads), start.reads);
    assert.deepEqual(start.manifestPublished, []);
    const approved = decision === 'approve' ? start.reads : [];
    assert.deepEqual(resume.manifestHits, approved);
    assert.deepEqual(continuation.manifestHits, published ? approved : []);
    for (const step of [resume, continuation]) assert.deepEqual(step.manifestPublished, published ? approved : []);
    const issued = steps.flatMap(step => step.writes);
    assert.equal(new Set(issued).size, decision === 'approve' ? 2 : 1);
    assert.deepEqual(start.published, published ? start.writes : []);
    assert.deepEqual(resume.published.sort(), published ? [...issued].sort() : []);
    assert.deepEqual(continuation.published.sort(), published ? [...issued].sort() : []);
    // Reject closes the turn. Check the surviving sibling on the next user turn.
    assert.deepEqual(resume.hits, decision === 'reject' ? [] : published ? issued : resume.writes);
    assert.equal(continuation.queryBound, published);
    assert.deepEqual(continuation.hits, published ? issued : []);
    console.log(JSON.stringify({ arm, decision, steps }));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

for (const decision of ['approve', 'reject'] as const) {
  for (const arm of arms) run(arm, decision);
}
