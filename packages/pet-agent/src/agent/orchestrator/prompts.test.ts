import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  buildRunSupervisorAgentSystemPrompt,
  buildRunSupervisorContextInput,
} from './prompts/runSupervisorAgent';
import type { RunSupervisorInput } from './runSupervisor/runner';

const plannerPromptCatalog = {
  registryDigest: 'a'.repeat(64),
  capabilityNames: ['general', 'browser'],
  entries: ['general', 'browser'].map((capabilityName) => ({
    capabilityName,
    description: `${capabilityName} capability`,
    toolkits: [],
    content: 'Capability instructions.',
  })),
};

const plannerDisclosure = {
  registryDigest: plannerPromptCatalog.registryDigest,
  disclosedCapabilityNames: ['general', 'browser'],

};

const disclosedDocuments = [{
  capabilityName: 'general',
  content: '# General\n\n使用本地工具；保留 ]]> 作为文档数据。',
}, {
  capabilityName: 'browser',
  content: '# Browser\n\n浏览网页。',
}];

const routingManifest = {
  defaultCapabilityName: 'general',
  capabilities: [{
    name: 'general',
    purpose: '处理通用工作区任务',
    toolkits: [{
      name: 'workspace',
      description: '读取、编辑并验证本地工作区文件。',
    }],
  }, {
    name: 'browser',
    purpose: '打开并检查网页',
    toolkits: [{
      name: 'browser',
      description: '打开网页并读取浏览器页面内容。',
    }],
  }],
};


test('run context is stable when the current work changes', () => {
  const input: RunSupervisorInput = {
    work: 'plan', mode: 'boundary', inputId: 'boundary:run-1:1', taskId: 'trace-1', runId: 'run-1',
    catalog: plannerPromptCatalog, userRequest: 'Stable request.', messages: [],
    state: { runId: 'run-1', goal: 'Stable request.', plan: [
      { id: 'task-1', capability: 'browser', objective: 'Volatile objective', status: 'pending' },
    ] },
    capabilityDisclosure: plannerDisclosure,
  };
  const context = buildRunSupervisorContextInput(input, disclosedDocuments, routingManifest);
  assert.match(context, /<run_user_request/);
  assert.match(context, /<capability_routing_manifest/);
  assert.match(context, /<capability_context/);
  assert.ok(!context.includes(input.state.plan[0].objective));
  const later = { ...input, state: { ...input.state, plan: [{ ...input.state.plan[0], status: 'completed' as const }] } };
  assert.equal(buildRunSupervisorContextInput(later, disclosedDocuments, routingManifest), context);
});

test('Supervisor projects an optional hint beside the unchanged request and omits it entirely by default', () => {
  const userRequest = randomUUID();
  const hint = { source: randomUUID(), instruction: randomUUID(), focus: randomUUID() };
  const input: RunSupervisorInput = {
    work: 'plan', mode: 'entry', inputId: randomUUID(), taskId: randomUUID(), runId: randomUUID(),
    catalog: plannerPromptCatalog, userRequest, messages: [],
    state: { runId: null, goal: null, plan: [] }, capabilityDisclosure: plannerDisclosure,
  };
  const baseline = buildRunSupervisorContextInput(input, [], routingManifest);
  assert.equal(buildRunSupervisorContextInput({ ...input, hint: undefined }, [], routingManifest), baseline);
  const projected = buildRunSupervisorContextInput({ ...input, hint }, [], routingManifest);
  const requestBlock = (text: string) => text.match(/<run_user_request\b[\s\S]*?<\/run_user_request>/)?.[0];
  assert.equal(requestBlock(projected), requestBlock(baseline));
  assert.equal(projected.split(userRequest).length - 1, 1);
  for (const value of Object.values(hint)) {
    assert.equal(baseline.includes(value), false);
    assert.equal(projected.split(value).length - 1, 1);
    assert.equal(requestBlock(projected)?.includes(value), false);
  }
  assert.ok(projected.indexOf('<invocation_hint ') > projected.indexOf('</run_user_request>'));
  assert.ok(projected.indexOf('</invocation_hint>') < projected.indexOf('<capability_routing_manifest'));
});

test('Run Supervisor entry input represents an empty disclosure explicitly', () => {
  const input = buildRunSupervisorContextInput({
    work: 'plan', mode: 'entry',
    inputId: 'trace_started:trace-1',
    taskId: 'trace-1',
    runId: 'run-1',
    catalog: plannerPromptCatalog,
    userRequest: '打开示例站点并浏览相关内容。\n\n浏览器已经连接。',
    messages: [],
    state: { runId: null, goal: null, plan: [] },
    capabilityDisclosure: plannerDisclosure,
  } satisfies RunSupervisorInput, [], routingManifest);

  assert.match(input, /^<run_user_request[^>]*>/);
  assert.match(input, /<capability_context[^>]*>\n  <none \/>\n<\/capability_context>/);
});

test('dynamic capability documents remain data and do not enter the system prompt', () => {
  const request = 'Inspect target <external> & retain constraints';
  const input: RunSupervisorInput = {
    work: 'plan', mode: 'entry', inputId: 'human:test', taskId: 'trace-1', runId: 'run-1',
    catalog: plannerPromptCatalog, userRequest: request, messages: [],
    state: { runId: null, goal: null, plan: [] }, capabilityDisclosure: plannerDisclosure,
  };
  const rendered = buildRunSupervisorContextInput(input, disclosedDocuments, routingManifest);
  assert.ok(rendered.includes(request));
  assert.ok(rendered.includes(']]]]><![CDATA[>'));
  assert.ok(rendered.includes(routingManifest.capabilities[1].purpose));
  for (const document of disclosedDocuments) {
    assert.ok(rendered.includes(document.capabilityName));
    assert.ok(!buildRunSupervisorAgentSystemPrompt().includes(document.content));
  }
  const escaped = buildRunSupervisorContextInput(input, [{
    capabilityName: 'name\"<>&', content: 'unique capability data',
  }], routingManifest);
  assert.ok(escaped.includes('name&quot;&lt;&gt;&amp;'));
  assert.ok(escaped.includes('unique capability data'));
});
