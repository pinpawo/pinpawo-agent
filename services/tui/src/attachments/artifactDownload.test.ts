import assert from 'node:assert/strict';
import test from 'node:test';
import { parseAgentClientMessage, parseAgentServerMessage, type AgentClientMessage } from '@pinpawo/agent-session';
import { ArtifactDownloadCoordinator, revealDownloadedArtifact } from './artifactDownload';

const uri = 'artifact://workspace/thread/id/report.md';

test('the client requests only a URI and ignores unrelated responses', async () => {
  const requests: AgentClientMessage[] = [];
  const client = new ArtifactDownloadCoordinator(request => { requests.push(request); return true; });
  const result = client.download(uri);
  const request = requests[0]!;
  assert.equal(request.type, 'artifact.download');
  if (request.type !== 'artifact.download') throw new Error('Missing download request.');
  assert.deepEqual(parseAgentClientMessage(JSON.stringify(request)), request);
  assert.equal(parseAgentClientMessage({ ...request, uri: 'file:///tmp/report.md' }), null);
  assert.equal(parseAgentClientMessage({ ...request, path: '/tmp/overwrite' }), null);
  await assert.rejects(client.download(uri), /current attachment/);
  const receipt = { type: 'artifact.download.result', requestId: request.requestId, path: '/tmp/report.md' } as const;
  assert.equal(client.handle({ ...receipt, requestId: 'other' }), true);
  assert.deepEqual(parseAgentServerMessage(JSON.stringify(receipt)), receipt);
  client.handle(receipt);
  assert.equal(await result, receipt.path);
});

test('download failures and disconnect settle the correlated request', async () => {
  let requestId = '';
  const client = new ArtifactDownloadCoordinator(message => { if ('requestId' in message) requestId = message.requestId; return true; });
  const missing = client.download(uri);
  client.handle({ type: 'artifact.download.error', requestId, message: 'Artifact not found.' });
  await assert.rejects(missing, /not found/);
  const disconnected = client.download(uri);
  client.cancel('Host disconnected.');
  await assert.rejects(disconnected, /disconnected/);
  await assert.rejects(client.download('https://example.com/'), /Invalid artifact/);
  await assert.rejects(revealDownloadedArtifact('file:///tmp/example'), /ordinary downloaded file/);
});
