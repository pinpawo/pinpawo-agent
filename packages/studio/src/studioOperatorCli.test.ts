import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseStudioOperatorArgs, runStudioOperator } from './studioOperatorCli';
import { runStudioHostCli } from './cli';

const review = {
  requestId: 'r', interruptId: 'i',
  value: { decisions: [{ interactionId: 'item', selectedOptionId: 'edit', input: { note: 'revised' } }] },
};

test('operator parser accepts connection flags on either side and rejects incompatible options', () => {
  const parsed = parseStudioOperatorArgs(['--studio-url', 'http://127.0.0.1:3291', 'channels', 'read', 'channel a', '--agent-url', 'http://127.0.0.1:3292', '--after', '4', '--limit', '2'])!;
  assert.equal(parsed.id, 'channel a');
  assert.equal(parsed.studioUrl, 'http://127.0.0.1:3291');
  assert.equal(parsed.agentUrl, 'http://127.0.0.1:3292');
  assert.equal(parsed.after, 4);
  assert.equal(parsed.limit, 2);
  for (const args of [
    ['channels'], ['channels', 'read'], ['channels', 'list', 'extra'],
    ['channels', 'send', 'c'], ['channels', 'read', 'c', '--mention', 'pet:a'],
    ['channels', 'list', '--limit', '201'], ['channels', 'read', 'c', '--after', '-1'],
    ['channels', 'list', '--after', '1e3'], ['channels', 'list', '--limit', '1', '--limit', '2'],
    ['channels', 'participants'], ['channels', 'executions', 'c'], ['channels', 'create'], ['channels', 'create', 'c', '--title', 't'],
    ['channels', 'add-member', 'c'], ['channels', 'add-member', 'c', '--member', 'bot:x'], ['channels', 'members', 'c', '--after', '1'],
    ['events', 'p', '--seconds', '0'], ['events', 'p', '--seconds', '61'],
    ['dispatch', 'p'], ['dispatch', 'p', '--review-file', '-'], ['dispatch', 'p', '--session', 's'],
    ['dispatch', '--session', 's', '--review-file', '-'], ['dispatch', 'p', '--session', ' ', '--review-file', '-'],
    ['dispatch', 'p', '--session', 's', '--session', 'other', '--review-file', '-'],
    ['dispatch', 'p', '--session', 's', '--review-file', 'a', '--review-file', 'b'],
    ['dispatch', 'p', '--session', 's', '--file', '-'],
    ['dispatch', 'p', '--session', 's', '--review-file', 'a', '--file', 'b'],
    ['dispatch', 'p', '--session', 's', '--review-file', '-', '--idempotency-key', 'key'],
    ['channels', 'send', 'c', '--session', 's', '--review-file', '-'],
    ['pets', 'list', '--studio-url', 'https://user:secret@example.com'],
    ['pets', 'list', '--agent-url', 'http://localhost/path'],
    ['pets', 'create', 'a', '--definition', 'd', '--name', 'A'],
    ['channels', 'create', '--title', 'C', '--pet', 'a'],
    ['channels', 'create', '--title', 'C', '--workdir'],
    ['channels', 'list', '--workdir', '/project'],
    ['pets', 'create', 'a', '--definition', 'd', '--name', 'A', '--channel', 'c', '--workdir', '/project'],
    ['channels', 'add-member', 'c', '--member', 'pet:a'],
    ['pets'], ['pets', 'show'], ['pets', 'list', 'a'], ['pets', 'records', 'a'], ['pets', 'close'], ['pets', 'remove'], ['pets', 'reopen'],
    ['pets', 'close', 'a', '--confirm-stop', '--confirm-stop'], ['pets', 'close', 'a', '--confirm-stop', 'false'],
    ['pets', 'remove', 'a', '--confirm-stop', '--confirm-stop'], ['pets', 'reopen', 'a', '--confirm-stop'], ['pets', 'remove', 'a', '--confirm-stop', 'false'], ['pets', 'create', 'a', '--name', 'A'],
    ['pets', 'create', 'a', '--definition', 'd'], ['pets', 'rename', 'a'], ['pets', 'archive', 'a'], ['pets', 'list', '--archived'],
    ['pets', 'set-credential', 'a', '--file', 'v'], ['pets', 'set-credential', 'a', '--env', 'X'], ['pets', 'unset-credential', 'a'],
    ['clients'], ['clients', 'show'], ['clients', 'list', 'a'], ['clients', 'add', 'a'], ['clients', 'add', '--label', 'A'],
    ['clients', 'revoke'], ['clients', 'add-key', 'a', '--label', 'A'],
  ]) assert.throws(() => parseStudioOperatorArgs(args));
  for (const args of [[], ['start'], ['init'], ['tmux'], ['console']]) {
    assert.equal(parseStudioOperatorArgs(args), null);
  }
});

test('operator commands send the existing wire protocol without retries or starting a Host', async (context) => {
  const dir = await mkdtemp(join(tmpdir(), 'studio-operator-test-'));
  const tokenFile = join(dir, 'token');
  await writeFile(tokenFile, 'test-local-authority\n');
  await writeFile(join(dir, 'body.md'), '**Hello**\n\n```text\n@label\n```');
  await writeFile(join(dir, 'review.json'), JSON.stringify(review));
  const seen: { method: string; url: string; body?: Record<string, unknown>; auth?: string }[] = [];
  const server = createServer(async (request, response) => {
    let text = '';
    for await (const chunk of request) text += chunk;
    seen.push({ method: request.method!, url: request.url!, auth: request.headers.authorization,
      ...(text ? { body: JSON.parse(text) } : {}) });
    if (request.url?.endsWith('/events')) {
      response.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const event = Buffer.from('event: message\r\ndata: {"type":"message.delta","text":"中文🙂"}\r\n\r\n');
      response.write(event.subarray(0, event.length - 9));
      response.write(event.subarray(event.length - 9));
      request.on('close', () => response.end());
      return;
    }
    response.setHeader('Content-Type', 'application/json');
    if (request.url === '/channels/messages' && seen.at(-1)?.body?.channelId === 'failed') {
      response.writeHead(409);
      response.end(JSON.stringify({ error: 'Unknown participant test-local-authority' }));
    } else if (request.url === '/dispatch' && seen.at(-1)?.body?.kind === 'review') {
      response.writeHead(202);
      response.end(JSON.stringify({ requestId: seen.at(-1)?.body?.requestId }));
    } else if (request.url?.endsWith('/snapshot')) {
      response.end(JSON.stringify({ queue: { state: 'idle' }, snapshot: { session: {
        sessionId: 's', activeRun: null, pendingInterrupt: null,
        timeline: Array.from({ length: 6 }, (_, n) => ({ id: n })),
      } } }));
    } else response.end(JSON.stringify({ accepted: true, nextAfter: 7, hasMore: true }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const url = `http://127.0.0.1:${address.port}`;
  context.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  });
  const connection = ['--studio-url', url, '--agent-url', url, '--token-file', tokenFile];
  let output = '';
  async function run(args: string[]) {
    output = '';
    await runStudioHostCli([...connection, ...args], {
      runHost: () => assert.fail('operator command started a Host'),
      writeOutput: (text) => { output += text; },
    });
  }
  for (const [args, path] of [
    [['channels', 'list', '--after', '2', '--limit', '3'], '/channels?after=2&limit=3'],
    [['channels', 'read', 'c a'], '/channels/context?channelId=c+a'],
    [['channels', 'read', 'c', '--before', '9', '--limit', '3'], '/channels/context?before=9&limit=3&channelId=c'],
    [['channels', 'members', 'c'], '/channels/members?channelId=c'],
    [['channels', 'sessions', 'c'], '/channels/sessions?channelId=c'],
    [['pets', 'list'], '/pets'], [['pets', 'records'], '/pets/records'],
    [['pets', 'definitions'], '/pet-definitions'], [['queues'], '/dispatch/queues'],
    [['pets', 'credentials', 'dev-a'], '/pet-credentials?petId=dev-a'],
  ] as [string[], string][]) {
    await run(args);
    assert.equal(seen.at(-1)?.url, path);
    assert.equal(seen.at(-1)?.method, 'GET');
    assert.equal(seen.at(-1)?.auth, 'Bearer test-local-authority');
    assert.deepEqual(JSON.parse(output), { accepted: true, nextAfter: 7, hasMore: true });
  }
  await run(['pets', 'create', 'dev-a', '--definition', 'developer', '--name', 'Dev A', '--channel', 'c']);
  assert.deepEqual([seen.at(-1)?.method, seen.at(-1)?.url, seen.at(-1)?.body], ['POST', '/pets', { petId: 'dev-a', definitionId: 'developer', name: 'Dev A', channelId: 'c' }]);
  await run(['pets', 'close', 'dev-a']);
  assert.deepEqual([seen.at(-1)?.method, seen.at(-1)?.url, seen.at(-1)?.body], ['POST', '/pets/close', { petId: 'dev-a' }]);
  await run(['pets', 'close', 'dev-a', '--confirm-stop']);
  assert.deepEqual([seen.at(-1)?.url, seen.at(-1)?.body], ['/pets/close', { petId: 'dev-a', confirmStop: true }]);
  await run(['pets', 'reopen', 'dev-a']);
  assert.deepEqual([seen.at(-1)?.method, seen.at(-1)?.url, seen.at(-1)?.body], ['POST', '/pets/reopen', { petId: 'dev-a' }]);
  await run(['pets', 'remove', 'dev-a']);
  assert.deepEqual([seen.at(-1)?.method, seen.at(-1)?.url, seen.at(-1)?.body], ['POST', '/pets/remove', { petId: 'dev-a' }]);
  await run(['pets', 'remove', 'dev-a', '--confirm-stop']);
  assert.deepEqual([seen.at(-1)?.url, seen.at(-1)?.body], ['/pets/remove', { petId: 'dev-a', confirmStop: true }]);
  await run(['pets', 'rename', 'dev-a', '--name', 'Dev']);
  assert.deepEqual([seen.at(-1)?.url, seen.at(-1)?.body], ['/pets/rename', { petId: 'dev-a', name: 'Dev' }]);
  await writeFile(join(dir, 'token.txt'), 'fake-gh-token\n');
  await run(['pets', 'set-credential', 'dev-a', '--env', 'GH_TOKEN', '--file', join(dir, 'token.txt')]);
  assert.deepEqual([seen.at(-1)?.url, seen.at(-1)?.body], ['/pet-credentials', { petId: 'dev-a', envName: 'GH_TOKEN', value: 'fake-gh-token\n' }]);
  await run(['pets', 'unset-credential', 'dev-a', '--env', 'GH_TOKEN']);
  assert.deepEqual([seen.at(-1)?.url, seen.at(-1)?.body], ['/pet-credentials/remove', { petId: 'dev-a', envName: 'GH_TOKEN' }]);
  await run(['channels', 'send', 'c', '--file', join(dir, 'body.md'), '--mention', 'pet:reviewer', '--mention', 'pet:reviewer', '--mention', 'human:operator', '--reply-to', 'original']);
  assert.deepEqual(seen.at(-1)?.body, { channelId: 'c', body: '**Hello**\n\n```text\n@label\n```',
    mentions: [{ participantId: 'pet:reviewer' }, { participantId: 'human:operator' }], replyTo: 'original' });
  assert.equal(seen.at(-1)?.method, 'POST');
  await run(['channels', 'create', '--title', 'Release']);
  assert.deepEqual([seen.at(-1)?.method, seen.at(-1)?.url, seen.at(-1)?.body], ['POST', '/channels', { title: 'Release', pets: [] }]);
  await run(['channels', 'create', '--title', 'Project', '--workdir', 'project path']);
  assert.deepEqual([seen.at(-1)?.method, seen.at(-1)?.url, seen.at(-1)?.body], ['POST', '/channels', { title: 'Project', workdir: 'project path', pets: [] }]);
  await run(['channels', 'add-member', 'c', '--member', 'human:a%20b']);
  assert.deepEqual([seen.at(-1)?.url, seen.at(-1)?.body], ['/channels/members', { channelId: 'c', kind: 'human', id: 'a b' }]);
  await run(['channels', 'remove-member', 'c', '--member', 'pet:reviewer']);
  assert.deepEqual([seen.at(-1)?.url, seen.at(-1)?.body], ['/channels/members/remove', { channelId: 'c', kind: 'pet', id: 'reviewer' }]);
  await run(['channels', 'remove-member', 'c', '--member', 'pet:reviewer', '--confirm-stop']);
  assert.deepEqual([seen.at(-1)?.url, seen.at(-1)?.body], ['/channels/members/remove', { channelId: 'c', kind: 'pet', id: 'reviewer', confirmStop: true }]);
  await run(['channels', 'remove-member', 'c', '--member', 'human:alice']);
  assert.deepEqual(seen.at(-1)?.body, { channelId: 'c', kind: 'human', id: 'alice' });
  await run(['clients', 'list']);
  assert.deepEqual([seen.at(-1)?.method, seen.at(-1)?.url], ['GET', '/clients']);
  await run(['clients', 'add', 'alice', '--label', 'Alice']);
  assert.deepEqual([seen.at(-1)?.method, seen.at(-1)?.url, seen.at(-1)?.body], ['POST', '/clients', { clientId: 'alice', label: 'Alice' }]);
  await run(['clients', 'add-key', 'alice']);
  assert.deepEqual([seen.at(-1)?.url, seen.at(-1)?.body], ['/clients/keys', { clientId: 'alice' }]);
  await run(['clients', 'revoke', 'alice']);
  assert.deepEqual([seen.at(-1)?.url, seen.at(-1)?.body], ['/clients/revoke', { clientId: 'alice' }]);
  await run(['dispatch', 'executor', '--file', join(dir, 'body.md'), '--idempotency-key', 'stable-key']);
  assert.deepEqual(seen.at(-1), {
    method: 'POST', url: '/dispatch', auth: 'Bearer test-local-authority',
    body: { petId: 'executor', request: '**Hello**\n\n```text\n@label\n```', idempotencyKey: 'stable-key' },
  });
  assert.deepEqual(JSON.parse(output), { accepted: true, nextAfter: 7, hasMore: true });
  // Input is not a protocol selector: even a valid answer is ordinary text under --file.
  await run(['dispatch', 'executor', '--file', join(dir, 'review.json')]);
  assert.equal(seen.at(-1)?.body?.request, JSON.stringify(review));
  assert.equal(seen.at(-1)?.body?.kind, undefined);
  assert.equal(typeof seen.at(-1)?.body?.idempotencyKey, 'string');
  const beforeReview = seen.length;
  await assert.rejects(run(['send', 'executor', '--file', join(dir, 'review.json')]), /Top-level send was removed/);
  await assert.rejects(run(['review', 'executor', '--session', 'executor:b', '--file', join(dir, 'review.json')]), /dispatch .*--review-file/);
  assert.equal(seen.length, beforeReview);
  await run(['dispatch', 'executor', '--session', 'executor:b', '--review-file', join(dir, 'review.json')]);
  assert.deepEqual(seen.slice(beforeReview), [{
    method: 'POST', url: '/dispatch', auth: 'Bearer test-local-authority',
    body: { kind: 'review', petId: 'executor', sessionId: 'executor:b', ...review },
  }]);
  assert.deepEqual(JSON.parse(output), { requestId: 'r' });
  await run(['snapshot', 'pet space']);
  assert.equal(seen.at(-1)?.url, '/agent-session/pets/pet%20space/snapshot');
  assert.equal(JSON.parse(output).recentTimeline.length, 4);
  await run(['snapshot', 'pet space', '--full']);
  assert.equal(JSON.parse(output).snapshot.session.timeline.length, 6);
  await run(['events', 'executor', '--seconds', '1']);
  assert.deepEqual(JSON.parse(output), { type: 'message.delta', text: '中文🙂' });
  const count = seen.length;
  await assert.rejects(run(['channels', 'send', 'failed', '--file', join(dir, 'body.md')]), error => {
    assert.match(String(error), /HTTP 409/);
    assert.match(String(error), /not retried/);
    assert.doesNotMatch(String(error), /test-local-authority/);
    return true;
  });
  assert.equal(seen.length, count + 1);
});

test('stdin, token errors, JSON validation and operational help do not expose credentials', async () => {
  let fetched = 0;
  let output = '';
  const dependencies = {
    readText: async () => 'secret-token', readStdin: async () => 'stdin **message**',
    fetch: (async (_url, init) => {
      fetched += 1;
      assert.deepEqual(JSON.parse(String(init?.body)), { channelId: 'c', body: 'stdin **message**', mentions: [] });
      return Response.json({ messageId: 'saved' });
    }) as typeof fetch,
    writeOutput: (text: string) => { output += text; },
  };
  await runStudioOperator(parseStudioOperatorArgs(['channels', 'send', 'c', '--file', '-'])!, dependencies);
  assert.equal(fetched, 1);
  assert.equal(JSON.parse(output).messageId, 'saved');
  await assert.rejects(runStudioOperator(parseStudioOperatorArgs(['dispatch', 'p', '--session', 's', '--review-file', '-'])!, dependencies), /JSON/);
  assert.equal(fetched, 1);
  await assert.rejects(runStudioOperator(parseStudioOperatorArgs(['pets', 'list'])!, {
    ...dependencies, readText: async () => { throw new Error('secret-token'); },
  }), /token is unavailable/);
  assert.equal(fetched, 1);
  await runStudioHostCli(['channels', '--help'], { runHost: () => assert.fail('started Host'), writeOutput: () => {} });
});

test('dispatch --review-file rejects raw Session commands and ambiguous or malformed decisions before reading credentials', async () => {
  const options = parseStudioOperatorArgs(['dispatch', 'p', '--session', 's', '--review-file', '-'])!;
  for (const value of [
    { type: 'run.interrupt', requestId: 'r' }, { type: 'chat_request', requestId: 'r', message: 'new work' },
    { ...review, kind: 'review' }, { ...review, request: 'new work' }, { ...review, idempotencyKey: 'key' },
    { ...review, type: 'interrupt.resume' }, { ...review, petId: 'other' }, { ...review, sessionId: 'other' },
    { ...review, requestId: ' ' }, { ...review, interruptId: '' }, { ...review, value: { action: 'cancel' } },
    { ...review, value: { ...review.value, action: 'cancel' } }, { ...review, value: { decisions: [] } },
    { ...review, value: { decisions: [...review.value.decisions, { interactionId: 'item' }] } },
  ]) {
    await assert.rejects(runStudioOperator(options, {
      readStdin: async () => JSON.stringify(value),
      readText: async () => assert.fail('unexpected credential read'),
      fetch: async () => assert.fail('unexpected network request'),
    }), /Expected requestId, interruptId and value.decisions/);
  }
});

test('dispatch --review-file only accepts an exact Studio receipt and never retries or falls back to Agent Session', async () => {
  const options = parseStudioOperatorArgs(['--agent-url', 'http://localhost:3292', 'dispatch', 'p',
    '--session', 's', '--review-file', '-', '--studio-url', 'http://localhost:3291'])!;
  for (const [status, requestId] of [[409, 'r'], [200, 'r'], [202, 'other']] as const) {
    const routes: string[] = [];
    await assert.rejects(runStudioOperator(options, {
      readText: async () => 'token-value', readStdin: async () => JSON.stringify(review),
      fetch: async (url) => {
        routes.push(String(url));
        return Response.json({ requestId }, { status });
      },
    }), /not retried/);
    assert.deepEqual(routes, ['http://localhost:3291/dispatch']);
  }
});

test('Studio and Agent Session origins remain separate and network mutations are not retried', async () => {
  const options = ['--studio-url', 'http://localhost:3291', '--agent-url', 'http://localhost:3292'];
  const routes: string[] = [];
  const dependencies = {
    readText: async () => 'token-value',
    writeOutput: () => {},
    fetch: (async (url, init) => {
      routes.push(String(url));
      assert.equal(init?.redirect, 'error');
      return Response.json(String(url).includes('snapshot') ? { snapshot: { session: { timeline: [] } } } : {});
    }) as typeof fetch,
  };
  await runStudioOperator(parseStudioOperatorArgs([...options, 'pets', 'list'])!, dependencies);
  await runStudioOperator(parseStudioOperatorArgs([...options, 'snapshot', 'p'])!, dependencies);
  assert.deepEqual(routes, ['http://localhost:3291/pets', 'http://localhost:3292/agent-session/pets/p/snapshot']);
  let attempts = 0;
  await assert.rejects(runStudioOperator(parseStudioOperatorArgs(['channels', 'send', 'c', '--file', '-'])!, {
    ...dependencies, readStdin: async () => 'request',
    fetch: (async () => { attempts += 1; throw new Error('connection lost token-value'); }) as typeof fetch,
  }), error => {
    assert.match(String(error), /not retried/);
    assert.doesNotMatch(String(error), /token-value/);
    return true;
  });
  assert.equal(attempts, 1);
});
