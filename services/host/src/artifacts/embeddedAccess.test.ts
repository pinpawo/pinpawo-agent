import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { startEmbeddedArtifactAccess } from './embeddedAccess';
import { createLocalArtifactStore } from './localStore';

test('embedded artifact startup advertises authenticated loopback access, not a Host file path', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'embedded-artifact-endpoint-test-'));
  const descriptor = join(dir, 'endpoint.json');
  const store = createLocalArtifactStore({ workspacesDir: dir, workspaceId: 'workspace' });
  const bytes = Buffer.from('离线测试文件');
  const ref = await store.put({
    threadId: 'fixture', name: '报告.txt', mimeType: 'text/plain',
    body: new ReadableStream({ start(controller) { controller.enqueue(bytes); controller.close(); } }),
  });
  const access = await startEmbeddedArtifactAccess(descriptor, store);
  try {
    if (process.platform !== 'win32') assert.equal((await stat(descriptor)).mode & 0o777, 0o600);
    const { version, port, token } = JSON.parse(await readFile(descriptor, 'utf8'));
    assert.equal(version, 1);
    const url = new URL(`http://127.0.0.1:${port}/agent-session/artifacts`);
    url.searchParams.set('uri', ref.uri);
    assert.equal((await fetch(url)).status, 401);
    assert.equal((await fetch(url, { headers: { Authorization: `Bearer ${token}`, Origin: 'https://example.com' } })).status, 401);
    const response = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-digest'), `sha-256=:${createHash('sha256').update(bytes).digest('base64')}:`);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes);
    assert.equal((await fetch(new URL('/runtime', url), { headers: { Authorization: `Bearer ${token}` } })).status, 404);
  } finally {
    await access.close();
    await assert.rejects(readFile(descriptor), { code: 'ENOENT' });
    await rm(dir, { recursive: true, force: true });
  }
});
