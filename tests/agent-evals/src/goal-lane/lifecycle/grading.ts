import assert from 'node:assert/strict';
import type { judge } from '../writing/judge';
import type { Scenario } from './cases';
import { digest } from './history';

type Files = { filename: string; body: string }[];

export function gradeHashes({ history, request, criteria }: Scenario, files: Files) {
  return {
    filesHash: digest(files),
    sourceHash: digest({ history: history.map(([user, , reply]) => ({ user, reply })), request, criteria }),
  };
}

export type GradeRecord = ReturnType<typeof gradeHashes> & {
  grade: Awaited<ReturnType<typeof judge>> | null;
  model: string;
  fingerprint: string;
};

export function assertGrade(spec: Scenario, files: Files, record: GradeRecord) {
  const { filesHash, sourceHash } = gradeHashes(spec, files);
  assert.equal(record.filesHash, filesHash, 'Saved manuscript changed');
  assert.equal(record.sourceHash, sourceHash, 'Original conversation or criteria changed');
  if (files.length === 1) assert.ok(record.grade, 'Missing verdict');
  else assert.equal(record.grade, null, 'Expected an ungraded delivery');
}
