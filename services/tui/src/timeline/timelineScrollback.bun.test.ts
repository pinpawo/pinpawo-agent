import assert from 'node:assert/strict';
import test from 'node:test';
import {
  BoxRenderable,
  CliRenderEvents,
  RGBA,
  TextAttributes,
  TextRenderable,
} from '@opentui/core';
import { createTestRenderer } from '@opentui/core/testing';
import type {
  AgentSession,
  AgentTimelineEntry,
} from '@pinpawo/agent-session';
import { buildWelcomeLines } from '../welcome/welcomeModel';
import { formatTimelineEntry } from './timelineModel';
import {
  MAX_SETTLED_ENTRIES_PER_COMMIT,
  TimelineScrollback,
} from './timelineScrollback';
import { setTuiLocale } from '../i18n/locale';

// These expectations are written against the Chinese text table.
setTuiLocale('zh');

test('streaming assistant text remains mutable until completion', async () => {
  const setup = await createTimelineRenderer(20);
  const timeline = new TimelineScrollback(setup.renderer);
  try {
    const streaming = assistantMessage(
      'abcdefghijklmnopqrstuvwxyz0123456789',
      'streaming',
    );
    timeline.render(session([streaming], 'request-1'));
    assert.deepEqual(setup.externalOutput.take(), []);

    const grown = {
      ...streaming,
      text: `${streaming.text}ABCDEFGHIJKLMNOPQRSTUVWXYZ`,
    };
    timeline.render(session([grown], 'request-1'));
    assert.deepEqual(setup.externalOutput.take(), []);

    const completed = { ...grown, status: 'completed' as const };
    timeline.render(session([completed]));
    const final = setup.externalOutput.take();
    assert.ok(final.length > 0);

    const committedText = final
      .flatMap((commit) => commit.rows)
      .join('');
    assert.equal(
      committedText.replaceAll(/\s/g, ''),
      grown.text,
    );
    timeline.render(session([completed]));
    assert.deepEqual(setup.externalOutput.take(), []);
  } finally {
    timeline.destroy();
    setup.renderer.destroy();
  }
});

test('a canonical snapshot replaces earlier provisional assistant lifecycles', async () => {
  const setup = await createTimelineRenderer(48);
  const timeline = new TimelineScrollback(setup.renderer);
  try {
    const user = userMessage('inspect', 'user');
    const provisional = assistantMessage('I will check that first.', 'streaming');
    const completed = {
      ...assistantMessage('Here is the final result.', 'completed'),
      id: 'final-live',
    };
    timeline.render(session([user, provisional], 'request-1'));
    setup.externalOutput.clear();
    setup.cellOutput.clear();

    timeline.render(session([user, provisional, completed]));
    assert.deepEqual(setup.externalOutput.take(), []);

    const canonical = { ...completed, id: 'final-checkpoint' };
    timeline.render(session([user, canonical]));
    const output = setup.cellOutput.takeText();
    assert.match(output, /Here is the final result\./);
    assert.doesNotMatch(output, /I will check that first\./);
  } finally {
    timeline.destroy();
    setup.renderer.destroy();
  }
});

test('completed assistant markdown renders rich blocks without source markers', async () => {
  const setup = await createTimelineRenderer(64);
  const timeline = new TimelineScrollback(setup.renderer);
  try {
    timeline.render(session([assistantMessage([
      '# Result',
      '',
      'Use **bold** and [docs](https://example.com).',
      '',
      '- first',
      '- second',
      '',
      '> quoted',
      '',
      '```ts',
      'const answer = 42;',
      '```',
      '',
      '| Key | Value |',
      '| --- | --- |',
      '| mode | rich |',
    ].join('\n'), 'completed')]));

    const text = setup.cellOutput.takeText();
    assert.match(text, /^  Result$/m);
    assert.match(text, /Use bold and docs \(https:\/\/example\.com\)\./);
    assert.match(text, /- first/);
    assert.match(text, /quoted/);
    assert.match(text, /code · ts/);
    assert.match(text, /const answer = 42;/);
    assert.ok(text.includes([
      '  ╭──────┬───────╮',
      '  │ Key  │ Value │',
      '  ├──────┼───────┤',
      '  │ mode │ rich  │',
      '  ╰──────┴───────╯',
    ].join('\n')));
    assert.doesNotMatch(text, /\*\*|```|# Result|\| ---/);

    const spans = setup.styleOutput.take().flatMap((lines) =>
      lines.flatMap((line) => line.spans)
    );
    assert.ok(spans.some((span) => (
      span.text.includes('Result')
      && (span.attributes & TextAttributes.BOLD) !== 0
    )));
    assert.ok(spans.some((span) => (
      span.text.includes('bold')
      && (span.attributes & TextAttributes.BOLD) !== 0
    )));
  } finally {
    timeline.destroy();
    setup.renderer.destroy();
  }
});

test('completed subagent messages do not render in scrollback', async () => {
  const setup = await createTimelineRenderer(64);
  const timeline = new TimelineScrollback(setup.renderer);
  try {
    timeline.render(session([{
      id: 'subagent-markdown',
      type: 'message',
      role: 'subagent',
      text: [
        '# Result',
        '',
        'Use **bold** and [docs](https://example.com).',
        '',
        '| Key | Value |',
        '| --- | --- |',
        '| mode | rich |',
      ].join('\n'),
      status: 'completed',
    }]));

    const text = setup.cellOutput.takeText();
    assert.equal(text, '');
  } finally {
    timeline.destroy();
    setup.renderer.destroy();
  }
});

test('declared references render with the completed rich reply when prose omits links', async () => {
  const setup = await createTimelineRenderer(80);
  const timeline = new TimelineScrollback(setup.renderer);
  try {
    const streaming = assistantMessage('Report ready.', 'streaming');
    timeline.render(session([streaming], 'request-1'));
    assert.deepEqual(setup.externalOutput.take(), []);
    const completed = { ...streaming, status: 'completed' as const, deliverables: [
      { uri: 'artifact://workspace/thread/id/report.md', title: 'Report' },
    ] };
    timeline.render(session([completed]));
    const text = setup.cellOutput.takeText();
    assert.match(text, /Report ready\./);
    assert.match(text, /Attachments \(1\): Report/);
    assert.doesNotMatch(text, /artifact:\/\//);
    assert.ok(setup.externalOutput.take().length > 0);
    timeline.render(session([completed]));
    assert.deepEqual(setup.externalOutput.take(), []);
  } finally {
    timeline.destroy();
    setup.renderer.destroy();
  }
});

test('reference-style artifact links render as one attachment action', async () => {
  const setup = await createTimelineRenderer(80);
  const timeline = new TimelineScrollback(setup.renderer);
  try {
    const uri = 'artifact://workspace/thread/id/report.md';
    const entry = assistantMessage(`[Quarterly report][result]\n\n[result]: ${uri}`, 'completed');
    timeline.render(session([entry]));
    const text = setup.cellOutput.takeText();
    assert.match(text, /Quarterly report/);
    assert.match(text, /Attachments \(1\).*\/attachments/);
    assert.doesNotMatch(text, /artifact:\/\//);
    assert.equal(entry.text, `[Quarterly report][result]\n\n[result]: ${uri}`);
  } finally {
    timeline.destroy();
    setup.renderer.destroy();
  }
});

test('assistant tables preserve borders around empty cells', async () => {
  const setup = await createTimelineRenderer(48);
  const timeline = new TimelineScrollback(setup.renderer);
  try {
    timeline.render(session([assistantMessage([
      '| Key | Value |',
      '| --- | --- |',
      '| | |',
      '| key | |',
    ].join('\n'), 'completed')]));
    assert.equal(setup.cellOutput.takeText(), [
      '  ╭─────┬───────╮',
      '  │ Key │ Value │',
      '  ├─────┼───────┤',
      '  │     │       │',
      '  ├─────┼───────┤',
      '  │ key │       │',
      '  ╰─────┴───────╯',
      '',
    ].join('\n'));
  } finally {
    timeline.destroy();
    setup.renderer.destroy();
  }
});

test('narrow assistant tables wrap formatted Unicode cells within aligned borders', async () => {
  const setup = await createTimelineRenderer(28);
  const timeline = new TimelineScrollback(setup.renderer);
  try {
    timeline.render(session([assistantMessage([
      '| 名称 | Detail |',
      '| :--- | ---: |',
      '| **中文** | `alpha` beta gamma delta |',
      '| a\\|b | 👋 |',
    ].join('\n'), 'completed')]));
    const text = setup.cellOutput.takeText();
    assert.equal(text, [
      '  ╭──────┬─────────────────╮',
      '  │ 名称 │ Detail          │',
      '  ├──────┼─────────────────┤',
      '  │ 中文 │ alpha beta      │',
      '  │      │ gamma delta     │',
      '  ├──────┼─────────────────┤',
      '  │ a|b  │ 👋              │',
      '  ╰──────┴─────────────────╯',
      '',
    ].join('\n'));
    for (const row of text.trimEnd().split('\n')) {
      assert.equal(Bun.stringWidth(row), 28);
    }
    const spans = setup.styleOutput.take().flatMap(lines => lines.flatMap(line => line.spans));
    assert.ok(spans.some(span => span.text.includes('中文') && (span.attributes & TextAttributes.BOLD) !== 0));
    assert.ok(spans.some(span => span.text.includes('alpha') && span.fg.equals(RGBA.fromHex('#69c0c8'))));
    assert.ok(spans.some(span => span.text.includes('╭') && span.fg.equals(RGBA.fromHex('#666666'))));
  } finally {
    timeline.destroy();
    setup.renderer.destroy();
  }
});

test('subagent protocol briefings stay out of scrollback', async () => {
  const setup = await createTimelineRenderer(64);
  const timeline = new TimelineScrollback(setup.renderer);
  try {
    timeline.render(session([{
      id: 'subagent-briefing',
      type: 'message',
      role: 'subagent',
      text: [
        '<delegation_briefing role="task_boundary" source="orchestrator">',
        '  <task><![CDATA[Review the current pull request.]]></task>',
        '  <essential_context><![CDATA[Preserve main behavior.]]></essential_context>',
        '</delegation_briefing>',
      ].join('\n'),
      status: 'completed',
    }]));

    const text = setup.cellOutput.takeText();
    assert.equal(text, '');
  } finally {
    timeline.destroy();
    setup.renderer.destroy();
  }
});

test('user messages render as a neutral full-width surface', async () => {
  const setup = await createTimelineRenderer(40);
  const timeline = new TimelineScrollback(setup.renderer);
  try {
    timeline.render(session([userMessage('hello\nsecond line')]));
    const text = setup.cellOutput.takeText();
    // A bar marks the user's message; its text keeps the agent text's gutter.
    assert.match(text, /┃ hello\n┃ second line/);

    const spans = setup.styleOutput.take().flatMap((lines) =>
      lines.flatMap((line) => line.spans)
    );
    const messageBackground = RGBA.fromHex('#303842');
    const messageText = spans.find((span) => span.text.includes('hello'));
    assert.ok(messageText);
    assert.ok(messageText.bg.equals(messageBackground));
    assert.ok(messageText.fg.equals(RGBA.fromHex('#e7ecee')));
    assert.ok(spans.some((span) => (
      span.text.includes('hello')
      && span.bg.equals(messageBackground)
    )));
  } finally {
    timeline.destroy();
    setup.renderer.destroy();
  }
});

test('only the user\'s own messages carry a timestamp, without actor labels', async () => {
  const setup = await createTimelineRenderer(64);
  const timeline = new TimelineScrollback(setup.renderer);
  const createdAt = '2026-07-15T02:00:00.000Z';
  const updatedAt = '2026-07-15T02:00:01.000Z';
  const entries: AgentTimelineEntry[] = [{
    ...userMessage('user message', 'user-timestamp'),
    createdAt,
  }, {
    ...assistantMessage('assistant message', 'completed'),
    id: 'assistant-timestamp',
    updatedAt,
  }];
  try {
    timeline.render(session(entries));
    const text = setup.cellOutput.takeText();
    assert.match(text, new RegExp(`┃\\[${formatTimelineEntry(entries[0]!).split('\n')[0]!.slice(1, -1)}\\]`));
    assert.match(text, /assistant message/);
    assert.equal(text.match(/\[\d\d:\d\d:\d\d\]/g)?.length, 1);
    assert.doesNotMatch(text, /\b(?:PinPawo|subagent)\b|你/);
  } finally {
    timeline.destroy();
    setup.renderer.destroy();
  }
});

test('streaming markdown keeps a mutable table out of committed scrollback', async () => {
  const setup = await createTimelineRenderer(48);
  const timeline = new TimelineScrollback(setup.renderer);
  try {
    const streaming = assistantMessage([
      '| Key | Value |',
      '| --- | --- |',
      '| mode | initial |',
    ].join('\n'), 'streaming');
    timeline.render(session([streaming], 'request-1'));
    assert.equal(setup.cellOutput.takeText(), '');

    const grown = {
      ...streaming,
      text: `${streaming.text}\n| detail | a wider value |`,
    };
    timeline.render(session([grown], 'request-1'));
    assert.equal(setup.cellOutput.takeText(), '');

    timeline.render(session([{
      ...grown,
      status: 'completed' as const,
    }]));
    const completed = setup.cellOutput.takeText();
    assert.ok(completed.includes([
      '  ╭────────┬───────────────╮',
      '  │ Key    │ Value         │',
      '  ├────────┼───────────────┤',
      '  │ mode   │ initial       │',
      '  ├────────┼───────────────┤',
      '  │ detail │ a wider value │',
      '  ╰────────┴───────────────╯',
    ].join('\n')));
    assert.doesNotMatch(completed, /^PinPawo$/m);
    timeline.render(session([{ ...grown, status: 'completed' as const }]));
    assert.equal(setup.cellOutput.takeText(), '');
  } finally {
    timeline.destroy();
    setup.renderer.destroy();
  }
});

test('welcome is committed once before the first timeline rows', async () => {
  const setup = await createTimelineRenderer(80);
  const timeline = new TimelineScrollback(setup.renderer);
  try {
    timeline.renderWelcome(['paw', 'PinPawo TUI v2']);
    timeline.renderWelcome(['must not repeat']);
    assert.equal(
      setup.externalOutput.takeText(),
      ['paw', 'PinPawo TUI v2'].join('\n'),
    );
    setup.cellOutput.clear();

    timeline.render(session([userMessage('hello')]));
    assert.equal(
      setup.cellOutput.takeText(),
      `${formatUserMessageSurface(userMessage('hello'))}\n`,
    );
  } finally {
    timeline.destroy();
    setup.renderer.destroy();
  }
});

test('welcome paints solid raster cells without font line-height seams', async () => {
  const setup = await createTimelineRenderer(80);
  const timeline = new TimelineScrollback(setup.renderer);
  try {
    timeline.renderWelcome(buildWelcomeLines({
      session: session([]), width: 80, connection: 'connected',
    }));

    const spans = setup.styleOutput.take().flatMap((lines) =>
      lines.flatMap((line) => line.spans)
    );
    const solidCell = spans.find((span) => (
      /^ +$/.test(span.text) && span.bg.equals(RGBA.fromHex('#ffffff'))
    ));
    assert.ok(solidCell);
    const halfCell = spans.find((span) => span.text.includes('▄'));
    assert.ok(halfCell);
    assert.ok(halfCell.fg.equals(RGBA.fromHex('#ffffff')));
    assert.ok(halfCell.bg.equals(RGBA.fromHex('#22272e')));
  } finally {
    timeline.destroy();
    setup.renderer.destroy();
  }
});

test('welcome uses visual hierarchy for identity, metadata, and shortcuts', async () => {
  const setup = await createTimelineRenderer(80);
  const timeline = new TimelineScrollback(setup.renderer);
  try {
    timeline.renderWelcome(buildWelcomeLines({
      session: { ...session([]), runtime: { hostVersion: '0.2.0' } },
      width: 80,
      connection: 'connected',
    }));
    const text = setup.cellOutput.takeText();
    assert.match(text, /PinPawo TUI v2/);

    const spans = setup.styleOutput.take().flatMap((lines) =>
      lines.flatMap((line) => line.spans)
    );
    const title = spans.find((span) => (
      span.fg.equals(RGBA.fromHex('#ffffff'))
      && (span.attributes & TextAttributes.BOLD) !== 0
    ));
    const status = spans.find((span) =>
      span.fg.equals(RGBA.fromHex('#7fcf9b'))
    );
    const muted = spans.filter((span) => (
      span.fg.equals(RGBA.fromHex('#bcc2c9'))
      && (span.attributes & TextAttributes.DIM) !== 0
    ));
    assert.ok(title);
    assert.ok(status);
    assert.ok(muted.length >= 3);
  } finally {
    timeline.destroy();
    setup.renderer.destroy();
  }
});

test('welcome renders a black primary mark and readable identity on a light terminal', async () => {
  const setup = await createTimelineRenderer(80);
  const timeline = new TimelineScrollback(setup.renderer);
  try {
    setup.mockInput.pressKey('\x1b]10;rgb:0000/0000/0000\x07\x1b]11;rgb:ffff/ffff/ffff\x07');
    assert.equal(await setup.renderer.waitForThemeMode(200), 'light');
    timeline.renderWelcome(buildWelcomeLines({
      session: session([]), width: 80, connection: 'connected',
    }));
    const rows = setup.styleOutput.take().flat();
    const spans = rows.flatMap((row) => row.spans);
    assert.ok(spans.some((span) => /^ +$/.test(span.text) && span.bg.equals(RGBA.fromHex('#000000'))));
    assert.ok(spans.some((span) => span.text.includes('▄')
      && span.fg.equals(RGBA.fromHex('#000000'))
      && span.bg.equals(RGBA.fromHex('#f2f3f5'))));
    assert.ok(spans.some((span) => span.text.includes('PinPawo TUI v2')
      && span.fg.equals(RGBA.fromHex('#000000'))
      && (span.attributes & TextAttributes.BOLD) !== 0));
    assert.ok(spans.some((span) => span.text.includes('connected')
      && span.fg.equals(RGBA.fromHex('#226d40'))));
  } finally {
    timeline.destroy(); setup.renderer.destroy();
  }
});

test('welcome omits an oversized mark without losing identity styling', async () => {
  const setup = await createTimelineRenderer(24);
  const timeline = new TimelineScrollback(setup.renderer);
  try {
    timeline.renderWelcome(buildWelcomeLines({
      session: session([]), width: 24, connection: 'connected',
    }));
    const spans = setup.styleOutput.take().flatMap((rows) => rows.flatMap((row) => row.spans));
    assert.ok(spans.some((span) => span.text.includes('PinPawo TUI v2')
      && (span.attributes & TextAttributes.BOLD) !== 0));
    assert.ok(spans.every((span) => !/[█▀▄]/.test(span.text)));
  } finally {
    timeline.destroy(); setup.renderer.destroy();
  }
});

test('an empty subagent entry is ignored without blocking later timeline rows', async () => {
  const setup = await createTimelineRenderer(80);
  const timeline = new TimelineScrollback(setup.renderer);
  try {
    const emptySubagent: AgentTimelineEntry = {
      id: 'subagent-empty',
      type: 'message',
      role: 'subagent',
      text: ' \n ',
      status: 'completed',
    };
    timeline.render(session([emptySubagent]));
    assert.deepEqual(setup.externalOutput.take(), []);
    setup.cellOutput.clear();

    const next = userMessage('continue', 'user-after-empty');
    timeline.render(session([emptySubagent, next]));
    assert.equal(
      setup.cellOutput.takeText(),
      `${formatUserMessageSurface(next)}\n`,
    );
  } finally {
    timeline.destroy();
    setup.renderer.destroy();
  }
});

test('a running operation keeps later public rows uncommitted and hides subagent text', async () => {
  const setup = await createTimelineRenderer(80);
  const timeline = new TimelineScrollback(setup.renderer);
  try {
    const user = userMessage('inspect');
    timeline.render(session([user], 'request-1'));
    setup.externalOutput.clear();
    setup.cellOutput.clear();
    let surfaceCount = 0;
    const liveSurfaces: ReturnType<
      typeof setup.renderer.createScrollbackSurface
    >[] = [];
    const createScrollbackSurface = setup.renderer.createScrollbackSurface.bind(
      setup.renderer,
    );
    setup.renderer.createScrollbackSurface = (options) => {
      surfaceCount += 1;
      const surface = createScrollbackSurface(options);
      liveSurfaces.push(surface);
      return surface;
    };

    const operation: AgentTimelineEntry = {
      id: 'operation-1',
      type: 'operation',
      requestId: 'request-1',
      operationKey: 'operation-1',
      kind: 'test',
      title: 'Read file',
      phase: 'started',
    };
    const subagent: AgentTimelineEntry = {
      id: 'subagent-1',
      type: 'message',
      role: 'subagent',
      text: 'found evidence',
      status: 'completed',
      requestId: 'request-1',
    };
    const reply = assistantMessage('Public result.', 'completed');
    timeline.render(session([user, operation, subagent, reply], 'request-1'));
    assert.equal(surfaceCount, 1);
    assert.deepEqual(setup.externalOutput.take(), []);
    const liveRoot = liveSurfaces[0]?.root.getRenderable(
      'timeline-live-operation-1',
    );
    assert.ok(liveRoot instanceof BoxRenderable);
    const [operationSurface] = liveRoot.getChildren();
    assert.ok(operationSurface instanceof BoxRenderable);
    const [operationLine] = operationSurface.getChildren();
    assert.ok(operationLine instanceof TextRenderable);
    assert.equal(operationLine.plainText, '◌ Read file（进行中）');
    assert.equal(liveRoot.getChildren().some(child => child.id.includes('subagent-1')), false);

    const completedOperation = {
      ...operation,
      phase: 'completed' as const,
    };
    timeline.render(session([user, completedOperation, subagent, reply]));
    const text = setup.cellOutput.takeText();
    assert.ok(text.includes('Read file'));
    assert.ok(text.indexOf('Public result.') > text.indexOf('Read file'));
    assert.doesNotMatch(text, /found evidence/);
  } finally {
    timeline.destroy();
    setup.renderer.destroy();
  }
});

test('tool-call steps read as work, not as messages', async () => {
  const setup = await createTimelineRenderer(80);
  const timeline = new TimelineScrollback(setup.renderer);
  try {
    const at = '2026-10-12T07:28:02.000Z';
    timeline.render(session([
      { ...userMessage('删掉'), createdAt: at },
      { ...assistantMessage('', 'completed'), id: 'plan', createdAt: at,
        toolCalls: [{ id: 'c1', name: 'plan_request', args: { goal: '删除 venv' }, status: 'completed' }] },
      { id: 'work', type: 'operation', requestId: 'request-1', operationKey: 'work', kind: 'tool', title: 'Read file', phase: 'completed' },
      { ...assistantMessage('删好了。', 'completed'), id: 'reply', createdAt: at },
    ]));
    const rows = setup.cellOutput.takeText().split('\n').map(row => row.trimEnd());
    const step = rows.findIndex(row => row.startsWith('▸ 确定目标 · 删除 venv'));
    assert.ok(step > 0);
    // No timestamp of its own, and its work follows without a gap.
    assert.doesNotMatch(rows[step - 1]!, /\[\d\d:\d\d:\d\d\]/);
    assert.match(rows[step + 1]!, /Read file/);
    // The next message steps back out with a blank line.
    assert.deepEqual(rows.slice(step + 2, step + 4).map(row => row.trim() === '' ? '' : 'label'), ['', 'label']);
    const spans = setup.styleOutput.take().flatMap(lines => lines.flatMap(line => line.spans));
    const stepSpan = spans.find(span => span.text.includes('确定目标'));
    assert.ok(stepSpan?.fg.equals(RGBA.fromHex('#7aa2c8')), 'a step is colored apart from message text');
  } finally {
    timeline.destroy();
    setup.renderer.destroy();
  }
});

test('a committed call that later fails gets its outcome as a new row', async () => {
  const setup = await createTimelineRenderer(80);
  const timeline = new TimelineScrollback(setup.renderer);
  const committedText = () => setup.externalOutput.take().flatMap(commit => commit.rows).join('\n');
  try {
    const user = userMessage('inspect');
    const call = { id: 'call-1', name: 'plan_request', args: { goal: '定位问题' }, status: 'running' as const };
    const message: AgentTimelineEntry = { ...assistantMessage('', 'completed'), id: 'dispatch', toolCalls: [call] };
    const work: AgentTimelineEntry = { id: 'work', type: 'operation', requestId: 'request-1', operationKey: 'work',
      kind: 'tool', title: 'Read file', phase: 'completed' };
    timeline.render(session([user, message, work], 'request-1'));
    const first = committedText();
    assert.match(first, /▸ 确定目标 · 定位问题/);
    assert.doesNotMatch(first, /失败/);

    const failed = { ...message, toolCalls: [{ ...call, status: 'failed' as const }] };
    timeline.render(session([user, failed, work], 'request-1'));
    const outcome = committedText();
    assert.deepEqual(outcome.split('\n').map(row => row.trim()).filter(Boolean), ['▸ 确定目标（失败）'],
      'only the outcome is written; committed rows stay as they are');

    // The completion snapshot carries the same outcome: nothing more to write.
    timeline.render(session([{ ...user, id: 'message:0:user' }, { ...failed, id: 'message:1:assistant' }, { ...work }]));
    assert.equal(committedText(), '');
  } finally {
    timeline.destroy();
    setup.renderer.destroy();
  }
});

test('long sessions use bounded native scrollback commits', async () => {
  const setup = await createTimelineRenderer(80);
  const timeline = new TimelineScrollback(setup.renderer);
  try {
    const entries = Array.from(
      { length: MAX_SETTLED_ENTRIES_PER_COMMIT * 2 + 1 },
      (_, index) => userMessage(`message ${index + 1}`, `user-${index}`),
    );
    timeline.render(session(entries));
    const commits = setup.externalOutput.take();
    assert.equal(commits.length, 3);
    assert.deepEqual(
      commits.map((commit) => commit.height),
      [
        MAX_SETTLED_ENTRIES_PER_COMMIT * 4,
        MAX_SETTLED_ENTRIES_PER_COMMIT * 4,
        4,
      ],
    );
  } finally {
    timeline.destroy();
    setup.renderer.destroy();
  }
});

test('a new submitted turn commits its user row after prior history', async () => {
  const setup = await createTimelineRenderer(80);
  const timeline = new TimelineScrollback(setup.renderer);
  try {
    const first = userMessage('first', 'user-1');
    timeline.render(session([first]));
    setup.externalOutput.clear();
    setup.cellOutput.clear();

    const second = userMessage('second', 'user-2');
    timeline.render(session([first, second], 'request-2'));
    assert.equal(
      setup.cellOutput.takeText(),
      `${formatUserMessageSurface(second)}\n`,
    );
  } finally {
    timeline.destroy();
    setup.renderer.destroy();
  }
});

test('an authoritative session boundary allows identical text in the new session', async () => {
  const setup = await createTimelineRenderer(80);
  const timeline = new TimelineScrollback(setup.renderer);
  try {
    const repeated = userMessage('same text', 'old-user');
    timeline.render(session([repeated], undefined, 'session-old'));
    setup.externalOutput.clear();
    setup.cellOutput.clear();

    timeline.render(session([], undefined, 'session-new'));
    assert.match(setup.cellOutput.takeText(), /session session-new/);

    timeline.render(session([
      userMessage('same text', 'new-user'),
    ], undefined, 'session-new'));
    assert.equal(
      setup.cellOutput.takeText(),
      `${formatUserMessageSurface(repeated)}\n`,
    );
  } finally {
    timeline.destroy();
    setup.renderer.destroy();
  }
});

test('a session shown from its newest entries says once that earlier ones exist', async () => {
  const setup = await createTimelineRenderer(80);
  const timeline = new TimelineScrollback(setup.renderer);
  try {
    const first = userMessage('latest question', 'user-9');
    timeline.render({ ...session([first]), timelineWindow: { omitted: 8 } });
    const output = setup.externalOutput.take().flatMap((commit) => commit.rows).join('\n');
    assert.match(output, /8 earlier entries · PageUp for the full transcript/);
    assert.ok(output.indexOf('8 earlier entries') < output.indexOf('latest question'));

    timeline.render({ ...session([first, assistantMessage('answer', 'completed')]), timelineWindow: { omitted: 8 } });
    const later = setup.externalOutput.take().flatMap((commit) => commit.rows).join('\n');
    assert.doesNotMatch(later, /earlier entr/);

    // A whole session says nothing.
    const whole = new TimelineScrollback(setup.renderer);
    whole.render(session([userMessage('hello', 'user-1')], undefined, 'session-2'));
    assert.doesNotMatch(setup.externalOutput.take().flatMap((commit) => commit.rows).join('\n'), /earlier entr/);
    whole.destroy();
  } finally {
    timeline.destroy();
    setup.renderer.destroy();
  }
});

async function createTimelineRenderer(width: number) {
  const setup = await createTestRenderer({
    width,
    height: 24,
    screenMode: 'split-footer',
    footerHeight: 9,
    externalOutputMode: 'capture-stdout',
  });
  const commits: string[][] = [];
  const styleCommits: ReturnType<
    typeof setup.renderer.currentRenderBuffer.getSpanLines
  >[] = [];
  const decoder = new TextDecoder();
  setup.renderer.on(CliRenderEvents.EXTERNAL_OUTPUT, (event) => {
    // OpenTUI 0.4.5's stock recorder slices a UTF-8 byte stream by terminal
    // cell width, which shifts rows after CJK characters. Ask the native
    // buffer to emit explicit row breaks for Unicode-sensitive assertions.
    commits.push(
      decoder.decode(event.snapshot.getRealCharBytes(true))
        .split('\n')
        .slice(0, event.snapshot.height)
        .map((line) => line.trimEnd()),
    );
    styleCommits.push(event.snapshot.getSpanLines());
  });
  return {
    ...setup,
    cellOutput: {
      takeText() {
        const text = commits.flat().join('\n');
        commits.length = 0;
        return text;
      },
      clear() {
        commits.length = 0;
      },
    },
    styleOutput: {
      take() {
        const output = [...styleCommits];
        styleCommits.length = 0;
        return output;
      },
      clear() {
        styleCommits.length = 0;
      },
    },
  };
}

test('quiet operation receipts render tightly with neutral success and visible failures', async () => {
  for (const width of [40, 120]) {
    const setup = await createTimelineRenderer(width);
    const timeline = new TimelineScrollback(setup.renderer);
    try {
      const entries: AgentTimelineEntry[] = [{
        id: 'auth', type: 'operation', requestId: 'r', operationKey: 'auth',
        kind: 'runtime.authorization', title: '自动授权', phase: 'completed',
        blocks: [{ kind: 'text', label: '原因', text: 'Long explanation stays in the pager' }],
      }, {
        id: 'shell', type: 'operation', requestId: 'r', operationKey: 'shell',
        kind: 'tool', title: 'run_shell', phase: 'completed',
        summary: 'cd /Users/me/project && rg -n "needle" src',
        raw: { output: 'Raw evidence stays in the pager' },
      }, {
        id: 'error', type: 'operation', requestId: 'r', operationKey: 'error',
        kind: 'tool', title: 'read_file', phase: 'failed',
        raw: { error: 'Permission denied' },
      }];
      timeline.render(session(entries));
      const text = setup.cellOutput.takeText();
      assert.match(text, /自动授权/);
      assert.match(text, /run_shell · rg/);
      assert.match(text, /Permission denied/);
      assert.doesNotMatch(text, /Long explanation|Raw evidence|\/Users\/me|\n\s*\n/);
      const spans = setup.styleOutput.take().flatMap(lines => lines.flatMap(line => line.spans));
      assert.ok(spans.some(span => span.text.includes('run_shell') && span.fg.equals(RGBA.fromHex('#a8b6c5'))));
      assert.ok(spans.some(span => span.text.includes('自动授权') && span.fg.equals(RGBA.fromHex('#8f9ba8'))));
      assert.ok(spans.some(span => span.text.includes('Permission denied') && span.fg.equals(RGBA.fromHex('#ff5f5f'))));
      timeline.render(session(entries));
      assert.equal(setup.cellOutput.takeText(), '');
    } finally {
      timeline.destroy();
      setup.renderer.destroy();
    }
  }
});

function session(
  timeline: AgentTimelineEntry[],
  activeRequestId?: string,
  sessionId = 'session-1',
): AgentSession {
  return {
    sessionId,
    kind: 'chat',
    timeline,
    activeRun: activeRequestId
      ? {
          requestId: activeRequestId,
          state: 'running',
          activity: 'streaming',
        }
      : null,
    pendingInterrupt: null,
  };
}

function userMessage(
  text: string,
  id = 'user-1',
): Extract<AgentTimelineEntry, { type: 'message' }> {
  return {
    id,
    type: 'message',
    role: 'user',
    text,
    status: 'completed',
  };
}

/** The user's message as the scrollback draws it: padded, behind a left bar. */
function formatUserMessageSurface(entry: AgentTimelineEntry): string {
  const rows = ['', ...formatTimelineEntry(entry).split('\n').map(row => row.replace(/^ /, '')), ''];
  return rows.map(row => `┃${row}`).join('\n');
}

function assistantMessage(
  text: string,
  status: 'streaming' | 'completed',
): Extract<AgentTimelineEntry, { type: 'message' }> {
  return {
    id: 'assistant-1',
    type: 'message',
    role: 'assistant',
    requestId: 'request-1',
    text,
    status,
  };
}

test('subagent results stay out of scrollback after streamed answer completion', async () => {
  const setup = await createTimelineRenderer(80);
  const timeline = new TimelineScrollback(setup.renderer);
  try {
    const child: AgentTimelineEntry = { id: 'child', type: 'message', role: 'subagent',
      requestId: 'request-1', text: 'PRIVATE CAPABILITY RESULT', status: 'completed' };
    timeline.render(session([child], 'request-1'));
    assert.deepEqual(setup.externalOutput.take(), []);
    const streaming = assistantMessage('Public answer.', 'streaming');
    timeline.render(session([child, streaming], 'request-1'));
    const completed = { ...streaming, status: 'completed' as const, resultReferences: [
      { id: 'delivery-1', title: 'Inspect files', text: 'PRIVATE CAPABILITY RESULT' },
    ] };
    timeline.render(session([child, completed]));
    const output = setup.externalOutput.take().flatMap(commit => commit.rows).join('\n');
    assert.match(output, /Public answer\./);
    assert.doesNotMatch(output, /执行结果|Inspect files/);
    assert.doesNotMatch(output, /PRIVATE CAPABILITY RESULT/);
    timeline.render(session([child, completed]));
    assert.deepEqual(setup.externalOutput.take(), []);
  } finally {
    timeline.destroy();
    setup.renderer.destroy();
  }
});
