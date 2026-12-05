import assert from 'node:assert/strict';
import test from 'node:test';
import { gradeSupervisorEval } from './supervisor-eval-grade';

test('Supervisor grades give partial credit separately from strict pass', () => {
  const grades = [
    gradeSupervisorEval({ outcome: false, missing: ['Missing requested result.'] }),
    gradeSupervisorEval({ outcome: false, progress: true, missing: ['Clarified but did not resume.'] }),
    gradeSupervisorEval({ outcome: true, process: ['Retried a rejected submission.'] }),
    gradeSupervisorEval({ outcome: true }),
  ];
  assert.deepEqual(grades.map(({ score, max, passed }) => [score, max, passed]),
    [[0, 3, false], [1, 3, false], [2, 3, false], [3, 3, true]]);
  assert.ok(grades.every(grade => grade.reasons.length > 0));
});

test('a critical state or execution error overrides a correct result', () => {
  assert.deepEqual(gradeSupervisorEval({ outcome: true, progress: true, critical: ['Executed the same work twice.'] }),
    { score: 0, max: 3, passed: false, reasons: ['Executed the same work twice.'] });
});
