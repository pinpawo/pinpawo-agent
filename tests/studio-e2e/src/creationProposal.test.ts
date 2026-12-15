import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import test from 'node:test';
import { createStudio } from '@pinpawo/studio-core';
import { createChannelPlugin } from '@pinpawo-plugin/channel';
import { createStudioHttpPlugin } from '@pinpawo-plugin/studio-http';
import { buildModel } from 'pinpawo/host-runtime';

test('only a Studio operator can draft from current definitions, without creating or dispatching', async t => {
  const pet = { definitionId: 'custom', name: '河狸', responsibility: '验证发布流程' };
  const good = { title: 'Release', pets: [pet] };
  let output: unknown = good;
  const requests: unknown[] = [];
  // Exercise the actual Host chat adapter and structured parser on loopback.
  const provider = createServer(async (req, res) => {
    let body = '';
    for await (const part of req) body += part;
    const input = JSON.parse(body);
    requests.push(JSON.parse(input.messages.at(-1).content));
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ id: 'synthetic', object: 'chat.completion', created: 0, model: 'fixture',
      choices: [{ index: 0, message: { role: 'assistant', content: JSON.stringify(output) }, finish_reason: 'stop' }] }));
  });
  provider.listen(0, '127.0.0.1');
  await once(provider, 'listening');
  t.after(() => provider.close());
  const address = provider.address();
  assert.ok(address && typeof address !== 'string');
  const config = { model: 'fixture', apiKey: 'synthetic-provider', baseUrl: `http://127.0.0.1:${address.port}/v1` };
  const authToken = 'synthetic-studio-operator';
  const http = createStudioHttpPlugin({ port: 0, authToken });
  const studio = await createStudio({
    studioId: 'drafts', plugins: [createChannelPlugin(), http],
    definitions: [{ definitionId: 'custom', name: 'Release QA', supportsResponsibilityOverride: true },
      { definitionId: 'fixed', name: 'Writer' }],
    models: { resolve: () => ({ ...config, profileId: 'default', structuredOutputMethod: 'jsonMode',
      createChatModel: options => buildModel({ ...config, maxRetries: options.maxRetries }, options) }) },
    assemblePet: async () => assert.fail('unexpected assembly'),
  });
  t.after(() => studio.shutdown());
  const base = `http://127.0.0.1:${http.address()!.port}`;
  const headers = { Authorization: `Bearer ${authToken}`, 'Content-Type': 'application/json' };
  const draft = (body: unknown) => fetch(base + '/creation-proposals', { method: 'POST', headers, body: JSON.stringify(body) });
  const goal = { mode: 'newChannel', goal: '帮我验证合成产品的发布流程' };
  assert.equal((await fetch(base + '/creation-proposals', { method: 'POST' })).status, 401);
  assert.equal((await draft({ ...goal, workdir: 'private' })).status, 400);
  assert.equal((await draft({ ...goal, goal: ' ' })).status, 400);
  assert.equal(requests.length, 0);
  assert.deepEqual(await (await draft(goal)).json(), good);
  assert.deepEqual(requests, [{ ...goal, templates: [
    { definitionId: 'custom', name: 'Release QA', customizable: true },
    { definitionId: 'fixed', name: 'Writer', customizable: false },
  ] }]);
  const add = { mode: 'addPets', goal: '补充文档维护' };
  assert.equal((await draft(add)).status, 502);
  output = { title: null, pets: [{ definitionId: 'fixed', name: 'Writer', responsibility: null }] };
  assert.deepEqual(await (await draft(add)).json(), { title: null, pets: [{ definitionId: 'fixed', name: 'Writer' }] });
  for (const invalid of [
    { ...good, pets: [] }, { ...good, pets: Array(5).fill(pet) }, { ...good, prompt: 'private' },
    ...[{ definitionId: 'unknown' }, { definitionId: 'fixed' }, { name: ' ' }, { responsibility: '😀'.repeat(251) },
      { tools: ['private'] }, { petId: 'private' }, { channelId: 'private' }]
      .map(patch => ({ ...good, pets: [{ ...pet, ...patch }] })),
  ]) {
    output = invalid;
    const before: number = requests.length;
    const response = await draft(goal);
    assert.ok([502, 503].includes(response.status));
    assert.equal((await response.text()).includes('private'), false);
    assert.equal(requests.length, before + 1);
  }
  assert.deepEqual(await studio.pets.list(), []);
  assert.deepEqual((await (await fetch(base + '/channels', { headers })).json()).channels, []);
});
