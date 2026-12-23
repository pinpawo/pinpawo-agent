import assert from 'node:assert/strict';
import test from 'node:test';
import { z } from 'zod';
import { researchCases } from './research';

for (const scenario of researchCases) {
  test(scenario.id + ' exposes distinct repository sources only', async () => {
    const [reader] = scenario.setup().tools;
    assert.ok(reader.schema instanceof z.ZodObject);
    const documents: string[] = reader.schema.shape.document.options;
    const results = await Promise.all(documents.map(document => reader.invoke({ document })));
    assert.ok(results.length > 1);
    assert.equal(new Set(results).size, results.length);
    for (const result of results) {
      assert.ok(result.split('\n').slice(1).join('\n').trim().length > 0);
      assert.ok(!result.includes(scenario.key));
    }
    await assert.rejects(reader.invoke({ document: '../../../../.env' }));
  });
}
