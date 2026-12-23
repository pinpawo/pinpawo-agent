// One frozen, model-written supplement for each B input. The Worker sees
// its own delivery and the messages available when it wrote it, no future work.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { AIMessage, HumanMessage } from '@langchain/core/messages';
import { cuts, loadDelivery } from './proof-cases';
import { digest } from './supervisor-boundary';
import { traceSample } from './trace';
import { events } from './worker-crossing';
import { restore } from './worker-view-replay';

process.env.LANGSMITH_TRACING = process.env.LANGCHAIN_TRACING_V2 = 'false';
const { createDecisionEvalModel } = await import('../scripts/decision-eval-model');
const tag = process.argv[2];
assert.match(tag ?? '', /^evidence[a-z0-9_-]*$/i);
const { model, metadata } = createDecisionEvalModel({ profileId: 'deepseek-v4-flash-wasu', role: 'subject' });
assert.equal(metadata.model, 'deepseek-v4.1-flash');
const dir = join('.eval-results', 'proof-' + tag, 'notes');
mkdirSync(dir, { recursive: true, mode: 0o700 });
const jobs = cuts.map(cut => loadDelivery(cut));
await Promise.all(Array.from({ length: 5 }, async () => {
  while (jobs.length) {
    const cut = jobs.shift()!;
    const { profile, source } = cut;
    assert.equal(profile, metadata.fingerprint);
    const messages = [...cut.visible.map(restore), new AIMessage(cut.original), new HumanMessage(
      '请为刚才的交付补充一小段事实和判断依据，说明依据来自哪里，哪些仍不确定。只写补充内容，不再执行操作。')];
    const input = digest(messages);
    const file = join(dir, source + '.json');
    if (existsSync(file)) {
      const saved = JSON.parse(readFileSync(file, 'utf8'));
      assert.ok(saved.input === input && saved.profile === profile);
      continue;
    }
    try {
      const { trace, result } = await traceSample(dir, source, () =>
        model.invoke(messages, { signal: AbortSignal.timeout(180_000) }));
      assert.ok(trace && result.text.trim() && !result.tool_calls?.length);
      const log = events(dir, trace);
      const requests = log.filter(e => e.event === 'model.start');
      assert.ok(requests.length === 1 && requests[0].messages && digest(requests[0].messages) === input);
      const usage = log.find(e => e.event === 'model.end')?.usage;
      assert.ok(usage?.totalTokens);
      writeFileSync(file, JSON.stringify({ source, profile, input, original: digest(cut.variant('A')),
        trace, usage, text: result.text }), { flag: 'wx', mode: 0o600 });
      console.log(source, usage.totalTokens);
    } catch (error) {
      console.error(source, error instanceof Error ? error.name : 'Error');
      process.exitCode = 1;
    }
  }
}));
