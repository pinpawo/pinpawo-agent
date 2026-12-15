/** Local native-client fixture. Real Studio storage, assembly and HTTP, synthetic model replies. */
import { once } from 'node:events';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createChannelPlugin } from '@pinpawo-plugin/channel';
import { createStudioHttpPlugin } from '@pinpawo-plugin/studio-http';
import { GENERAL_CAPABILITY_NAME, defineInstructionDocument, definePetDocument } from '@pinpawo/pet-agent';
import { buildStudio, resolveStudioHostConfig } from '@pinpawo/studio-core';
import { buildHostRuntimeConfig, FileSaver } from 'pinpawo/host-runtime';
import { createTestModelProfiles } from '../../../services/host/src/testing/modelProfiles';
import { HostToolkitInventoryStore } from '../../../services/host/src/toolkits/toolkitInventory';

const workdir = await mkdtemp(path.join(tmpdir(), 'creation-fixture-'));
process.env.PINPAWO_WORKSPACES_DIR = path.join(workdir, 'workspaces');
const configDir = path.join(workdir, '.pinpawo');
await mkdir(path.join(configDir, 'pets'), { recursive: true });
await writeFile(path.join(configDir, 'studio.json'), JSON.stringify({
  studioId: 'creation-fixture', definitions: ['developer', 'researcher'], plugins: [{ id: 'channel' }, { id: 'http' }],
}));
for (const definitionId of ['developer', 'researcher']) {
  await writeFile(path.join(configDir, 'pets', definitionId + '.json'), JSON.stringify({ definitionId, name: definitionId }));
}
const provider = createServer(async (req, res) => {
  let body = '';
  for await (const part of req) body += part;
  const { mode } = JSON.parse(JSON.parse(body).messages.at(-1).content);
  const pets: unknown[] = [{ definitionId: 'developer', name: 'Pip', responsibility: 'Maintain the sample prototype.' }];
  if (mode === 'newChannel') pets.push({ definitionId: 'researcher', name: 'Sky', responsibility: null });
  const content = JSON.stringify({ title: mode === 'newChannel' ? 'Fixture workshop' : null, pets });
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify({ id: 'synthetic', object: 'chat.completion', created: 0, model: 'fixture',
    choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }] }));
});
provider.listen(0, '127.0.0.1');
await once(provider, 'listening');
const address = provider.address();
if (!address || typeof address === 'string') throw new Error('Missing fixture port');
const channel = createChannelPlugin();
const authToken = 'synthetic-studio-operator';
const http = createStudioHttpPlugin({ port: 0, authToken, localClientId: 'fixture' });
const runtimeConfig = buildHostRuntimeConfig(workdir);
const source = new URL('../../../packages/studio/templates/default/pets/executor/PET.md', import.meta.url);
const { studio } = await buildStudio({
  configuration: await resolveStudioHostConfig({ workdir, resolvePlugin: id => id === 'http' ? http : channel }),
  modelProfiles: createTestModelProfiles({ model: 'fixture', baseUrl: `http://127.0.0.1:${address.port}/v1`, structuredOutputMethod: 'jsonMode' }),
  hostCapabilities: [{ name: GENERAL_CAPABILITY_NAME, description: 'General', uses: [],
    instructions: defineInstructionDocument({ content: '# General' }) }],
  petCapabilities: new Map(), toolkitInventory: new HostToolkitInventoryStore(),
  petDocuments: new Map([['developer', definePetDocument({ content: await readFile(source, 'utf8') })],
    ['researcher', definePetDocument({ content: 'Synthetic fixed role' })]]),
  checkpoint: new FileSaver(path.join(runtimeConfig.stateRoot, 'checkpoints.json')),
  runtimeConfig, toolAuthorizationMode: 'require_authorization', autoAuthorizationSafetyLevel: 'strict',
});
const profile = await fetch(`http://127.0.0.1:${http.address()!.port}/me/profile`, {
  method: 'POST', headers: { Authorization: `Bearer ${authToken}`, 'Content-Type': 'application/json' },
  body: JSON.stringify({ displayName: 'Synthetic operator' }),
});
if (!profile.ok) throw new Error('Fixture profile unavailable');
console.log('Listening on loopback port', http.address()!.port);
await Promise.race([once(process, 'SIGINT'), once(process, 'SIGTERM')]);
await studio.shutdown();
provider.close();
await rm(workdir, { recursive: true, force: true });
