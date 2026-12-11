import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, rm } from 'node:fs/promises';
import { dirname } from 'node:path';
import test from 'node:test';
import { downloadArtifact, resolveArtifactDownloadUrl, revealDownloadedArtifact } from './artifactDownload';

const uri = 'artifact://workspace/thread/id/%E6%8A%A5%E5%91%8A.md';
const endpoint = { port: 8123, token: 'fixture-host-token' };
const bytes = Buffer.from('report\n');
const digest = `sha-256=:${createHash('sha256').update(bytes).digest('base64')}:`;

test('stable references become URLs for only the current local endpoint', () => {
  const url = resolveArtifactDownloadUrl(endpoint, uri);
  assert.equal(url.origin, 'http://127.0.0.1:8123');
  assert.equal(url.pathname, '/agent-session/artifacts');
  assert.equal(url.searchParams.get('uri'), uri);
  assert.equal(url.href.includes(endpoint.token), false);
  assert.throws(() => resolveArtifactDownloadUrl(endpoint, 'file:///tmp/report.md'), /Invalid artifact/);
});

test('client saves verified bytes in its own temp location and preserves Unicode filename', async () => {
  const path = await downloadArtifact(endpoint, uri, {
    fetch: async (input, options) => {
      assert.equal(new URL(String(input)).searchParams.get('uri'), uri);
      assert.deepEqual(options?.headers, { Authorization: 'Bearer fixture-host-token' });
      return new Response(bytes, { headers: { 'Content-Digest': digest, 'Content-Length': String(bytes.length) } });
    },
  });
  try {
    assert.match(path, /pinpawo-tui-download-.*报告\.md$/);
    assert.deepEqual(await readFile(path), bytes);
  } finally {
    await rm(dirname(path), { recursive: true, force: true });
  }
});

test('signed storage redirect gets no Host credentials and is still checked', async () => {
  let calls = 0;
  const path = await downloadArtifact(endpoint, uri, {
    fetch: async (input, options) => {
      if (++calls === 1) return new Response(null, { status: 302, headers: {
        Location: 'https://example.com/published/report?signature=fixture', 'X-Pinpawo-Artifact-Digest': digest,
      } });
      assert.equal(String(input), 'https://example.com/published/report?signature=fixture');
      assert.equal(options?.headers, undefined);
      assert.equal(options?.redirect, 'error');
      return new Response(bytes);
    },
  });
  try { assert.deepEqual(await readFile(path), bytes); }
  finally { await rm(dirname(path), { recursive: true, force: true }); }
});

test('download errors never turn into a file-manager action', async () => {
  await assert.rejects(downloadArtifact(endpoint, uri, { fetch: async () => new Response(null, { status: 404 }) }), /not found/);
  await assert.rejects(downloadArtifact(endpoint, uri, {
    fetch: async () => new Response('wrong', { headers: { 'Content-Digest': digest } }),
  }), /did not match/);
  await assert.rejects(downloadArtifact(endpoint, uri, {
    fetch: async () => new Response(null, { status: 302, headers: { Location: 'http://example.com/file' } }),
  }), /invalid attachment redirect/);
  await assert.rejects(revealDownloadedArtifact('file:///tmp/report'), /ordinary local file/);
});
