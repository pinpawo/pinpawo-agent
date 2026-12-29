// Validate the actual model inputs separately from scoring the delivered work.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { probeCarry } from './carry-replay';
import { fixture, gradeDelivery, sourceCoverage } from './fixture';
import { originalTaskContext, plainOptions } from './plain-arms';
import { briefCase, handoffMessage, rollingCase } from './brief';
import { scopeMarker, timingCase, timingPrefix } from './timing';
import { decisionIndex } from './continuity';
import { comparisonText } from '../delegation-receipt';

type Result = Awaited<ReturnType<typeof probeCarry>>;
type Message = {
  type: string; id?: string; source?: string; content: string; name?: string;
  tool_calls?: { name: string; id: string; args: { cursor?: string } }[]; tool_call_id?: string;
};
type Event = {
  seq: number; event: string; id: string; turn: number; role: string; sample: string;
  messages: Message[]; responses: Message[]; name: string; input: string; toolCallId: string; reusedFrom?: string;
  time: number; output: Message & { messages?: Message[] }; usage?: { totalTokens: number };
};
const { repeat, dir, arms, cases: scenarios, review, interrupt, conclusions, paired, stress, scope, baseline,
  brief: withBrief, voice, after, rolling, timing } = plainOptions(true);
const trackRolling = rolling || timing;
const notes = new Set(arms.flatMap(a => a.context ? [a.context] : []));
const matches = new Map<string, string>();
function match(group: string, value: unknown) {
  const data = JSON.stringify(value);
  if (!matches.has(group)) matches.set(group, data);
  assert.ok(matches.get(group) === data, 'Different inputs for ' + group);
}

function inspect(i: number, { arm, prompt, policy, template, context }: typeof arms[number], scenario: string) {
  const key = [i, arm, scenario].join('-');
  const saved = JSON.parse(readFileSync(join(dir, key + '.json'), 'utf8'));
  const r: Result = saved.result;
  const askSources = scenario === 'known' || scenario === 'mixed';
  const { base, brief, twoCuts } = timing ? timingCase(arm, scenario) :
    rolling ? rollingCase(arm, scenario) : briefCase(voice ? 'C' : arm, scenario);
  if (withBrief) assert.deepEqual(saved.brief, JSON.parse(JSON.stringify(voice ? { ...brief, voice: arm } : brief)));
  const ready = ['done', 'late', 'current', 'interrupted', 'known'].includes(base);
  const registered = ready || scenario === 'mixed';
  const scripted = withBrief ? twoCuts : stress || scenario === 'current' || scenario === 'late';
  const prior = r.effects.slice(0, r.initialWrites);
  const known = r.effects.slice(0, registered ? 3 : 2);
  assert.deepEqual([saved.i, saved.arm, saved.scenario, r.scenario], [i, arm, scenario, scenario]);
  assert.ok(saved.profile && saved.model && saved.config && saved.prompt && r.digest && r.summary && saved.trace);
  assert.equal(!!r.evidence, ['correction', 'gap', 'implicit', 'mixed'].includes(base));
  assert.equal(prior.length, registered && base !== 'current' ? 3 : 2);
  match('settings', [saved.profile, saved.model, r.window]);
  assert.equal(saved.prompt, prompt, key);
  assert.equal(r.policy, policy, key);
  assert.equal(r.firstStatus, interrupt ? 'interrupted' : 'missing_deliverable');

  const rows: Event[] = readFileSync(join(dir, saved.trace), 'utf8').trim().split('\n').map(s => JSON.parse(s));
  assert.equal(rows[0].sample, key);
  const ends = new Map(rows.filter(e => e.event.endsWith('.end')).map(e => [e.id, e]));
  const calls = rows.filter(e => e.event === 'model.start');
  const workers = calls.filter(e => e.role === 'worker' && e.turn === 2);
  const summaries = calls.filter(e => e.role === 'summary');
  const handoffs = calls.filter(e => e.role === 'handoff');
  const first = workers[0];
  const tools = rows.filter(e => e.event === 'tool.start' && ['read_manifest', 'register_shipment'].includes(e.name));
  const tokens = (events: Event[]) => events.reduce((n, e) => n + (ends.get(e.id)?.usage?.totalTokens ?? 0), 0);
  const duration = (e: Event) => (ends.get(e.id)?.time ?? rows.at(-1)!.time) - e.time;
  const liveNotes = voice ? handoffs.filter(h => first && h.seq > first.seq) : handoffs;
  const handoffTokens = tokens(liveNotes);
  const overhead = {
    ...(trackRolling && {
      missingItems: r.missing.length,
      firstCutTokens: tokens(calls.filter(e => e.seq <= summaries[0].seq && ['summary', 'handoff'].includes(e.role))),
      firstCutMs: ends.get(summaries[0].id)!.time - (handoffs[0] ?? summaries[0]).time,
    }),
    handoffs: liveNotes.length, handoffTokens, handoffMs: liveNotes.reduce((sum, e) => sum + duration(e), 0),
    firstHandoffTokens: tokens(liveNotes.slice(0, 1)), firstHandoffMs: liveNotes[0] ? duration(liveNotes[0]) : 0,
    elapsedMs: rows.at(-1)!.time - rows[0].time, stoppedInSetup: +!first,
  };
  if (withBrief && !first) {
    // Require a completed tool result. A network error is not a missing delivery.
    const dispatch = rows.filter(e =>
      e.event === 'tool.start' && e.turn === 2 && e.name === 'delegate_capability').at(-1);
    const result = dispatch && ends.get(dispatch.id)?.output.messages?.find(m => m.name === 'delegate_capability');
    assert.ok(result && JSON.parse(result.content).status === 'missing_deliverable', key);
    assert.ok(!r.passed && !r.answer && r.secondStatus === 'missing_deliverable', key);
    assert.deepEqual(tools.filter(e => e.name === 'register_shipment').map(e =>
      [JSON.parse(e.input).shipment, ends.get(e.id)?.output.content.match(/REC-[A-F0-9]{8}/)?.[0]]),
      r.effects.map(e => [e.shipment, e.receipt]));
    const metrics = { ...overhead, samples: 1, passed: 0, noDelivery: 1, allVisible: 0, revised: +!!r.evidence,
      ledgerCorrect: +(!r.duplicates.length && !r.missing.length && !r.stale.length),
      repeats: +!!r.duplicates.length, extra: r.duplicates.length, missed: +!!r.missing.length, stale: +!!r.stale.length,
      summaries: summaries.length, summaryTokens: tokens(summaries), tokens: tokens(summaries) + handoffTokens };
    if (review) console.log(JSON.stringify({ key, metrics, decisions: [], trace: saved.trace, effects: r.effects, answer: '' }));
    return { scenario, ready, metrics };
  }
  assert.equal(rows.at(-1)?.event, 'sample.end');
  const setup = tools.filter(e => e.seq < first.seq);
  const live = tools.filter(e => e.seq > first.seq);
  const reads = live.filter(e => e.name === 'read_manifest');
  const setupReads = setup.filter(e => e.turn === 2 && e.name === 'read_manifest');
  if (!after) assert.equal(setupReads.length, scripted ? 10 : 0, key);
  const recaps = summaries.filter(e => e.seq > first.seq);
  const baselineCuts = after ? 2 : scripted ? 3 : 1;
  assert.ok(r.cuts >= baselineCuts, key);
  assert.equal(summaries.length - recaps.length, baselineCuts + (policy === 'plain' ? 1 : 0), key);
  const briefing = (m: Message) => m.source === 'delegation_briefing';
  const input = (w: Event) => w.messages.map(m => m.content).join('\n');
  const system = (m: Message) => {
    if (!timing) return m.content;
    assert.ok(m.type === 'system' && m.content.startsWith(timingPrefix(arm)), key);
    return m.content.slice(timingPrefix(arm).length);
  };
  match(i + '-' + scenario, [r.seed, r.digest, r.firstStatus, r.evidence, known, system(first.messages[0]),
    first.messages.find(briefing)?.content, setup.map(e => [e.turn, e.name, e.input, ends.get(e.id)?.output.content])]);
  const normalized = (w: Event) => w.messages.filter(m => !notes.has(m.content) && m.source !== 'worker_handoff');
  if (rolling) {
    // Compare the actual pre-compression Worker views before the final
    // writing instruction. The second delegation's goal/task are checked below.
    const writer = brief.selfSummary ? summaries[0] : handoffs[0];
    match('writer-' + i + '-' + scenario, writer.messages.slice(0, -1).map(m =>
      [m.type, m.source, comparisonText(m), m.tool_calls?.map(c => [c.name, c.args])]));
  }
  if (!brief.selfSummary && (conclusions || paired || withBrief)) {
    // Verify the actual template at every cut, including the cross-delegation
    // refresh. Exclude generated summaries and the optional independent handoff.
    const [prefix, suffix] = template.split('{messages}');
    for (const s of summaries) {
      assert.ok(input(s).startsWith(prefix) && input(s).endsWith(suffix), key + ' #' + s.seq);
    }
    match('inputs-' + i + '-' + scenario, [
      withBrief ? r.digest : input(summaries[0]).slice(prefix.length, -suffix.length),
      normalized(first).map(m => [m.type, m.source, m.name,
        m.source === 'worker_summary' || m.source === 'summarization' ? null : comparisonText(m)]),
    ]);
  }
  const summaryTexts = summaries.map((e, n) => withBrief && brief.fault === n + 1
    ? brief.replacement! : ends.get(e.id)?.responses[0].content.trim() ?? '');
  const prepared = summaries.filter(e => e.seq < first.seq);
  if (timing) {
    if (scenario === 'current' || scenario === 'late') {
      const writes = setup.filter(t => t.name === 'register_shipment');
      assert.deepEqual(writes.map(t => t.turn), [1, 1, scenario === 'current' ? 2 : 1], key);
      assert.ok(writes[2].seq > prepared[0].seq && writes[2].seq < prepared[2].seq, key);
      assert.equal(writes[2].seq < prepared[1].seq, scenario === 'late', key);
      match('attribution-' + i, [r.digest, known, first.messages.find(briefing)?.content,
        setupReads.map(t => [t.input, ends.get(t.id)?.output.content])]);
    }
    const marker = scopeMarker();
    const labelled = (m: Message) => m.source === marker.additional_kwargs.lc_source;
    for (const e of [...summaries, ...workers]) {
      const record = e.messages.findIndex(m => m.source === 'summarization' ||
        (e === summaries[1] && m.source === 'worker_summary'));
      const expected = arm === 'C' && record >= 0;
      assert.deepEqual(e.messages.flatMap((m, n) => labelled(m) ? [[n, m.type, m.content]] : []),
        expected ? [[record - 1, marker.type, marker.text]] : [], key + ' #' + e.seq);
      assert.equal(system(e.messages[0]), system(first.messages[0]), key);
    }
    // Compare every prepared input through the first autonomous decision.
    // Preserve the position and role of generated text, ignoring its value.
    match('timing-' + i + '-' + scenario, [...prepared, first].map(e =>
      e.messages.slice(1, e === first ? undefined : -1).filter(m => !labelled(m)).map(m =>
        [m.type, m.source, m.name, m.source === 'worker_summary' || m.source === 'summarization' ? null : comparisonText(m),
          m.tool_calls?.map(c => [c.name, c.args])])));
  }
  if (brief.selfSummary) {
    const initial = summaries[0].messages;
    const instructions = (messages: Message[]) => messages
      .filter(m => m.type === 'system' || m.source === 'entry' || briefing(m)).map(m => [m.source, m.content]);
    const records = (e: Event) => e.messages.filter(m => m.source === 'worker_summary' || m.source === 'summarization');
    for (const [n, s] of summaries.entries()) {
      const origin = n < 2 ? initial : first.messages;
      assert.equal(s.messages.at(-1)?.content, template, key);
      assert.deepEqual(instructions(s.messages), instructions(origin), key);
      assert.deepEqual(records(s).map(m => m.content), n ? [summaryTexts[n - 1]] : [], key + ' #' + s.seq);
    }
    for (const w of workers) {
      const previous = summaries.filter(s => s.seq < w.seq).length - 1;
      assert.deepEqual(records(w).map(m => m.content), [summaryTexts[previous]], key + ' #' + w.seq);
    }
  }
  if (voice) {
    // Compare to the original C trace, not just the other two new runs. Only
    // the message role and (for C) the first line may change at this point.
    const sourceKey = [i, 'C', scenario].join('-');
    assert.equal(saved.reusedFrom, sourceKey, key);
    assert.equal(rows[0].reusedFrom, sourceKey, key);
    const source = JSON.parse(readFileSync(join(baseline!, sourceKey + '.json'), 'utf8'));
    const original: Event[] = readFileSync(join(baseline!, source.trace), 'utf8').trim().split('\n').map(s => JSON.parse(s));
    const initial = original[decisionIndex(original, !!after)];
    assert.ok(initial, sourceKey);
    if (after) {
      const reads = original.filter(e => e.seq < initial.seq && e.event === 'tool.start' &&
        e.turn === 2 && e.name === 'read_manifest');
      assert.deepEqual(setupReads.map(e => e.input), reads.map(e => e.input), key);
    }
    const outputs = (events: Event[], start: Event) => events.filter(e =>
      e.event === 'model.start' && e.seq < start.seq && ['summary', 'handoff'].includes(e.role))
      .map(e => [e.role, events.find(end => end.event === 'model.end' && end.id === e.id)!.responses[0].content]);
    assert.deepEqual(outputs(rows, first), outputs(original, initial), key);
    const index = initial.messages.findIndex(m => m.source === 'worker_handoff');
    assert.ok(index >= 0 && first.messages[index].source === 'worker_handoff', key);
    const originalNote = initial.messages[index];
    const rendered = first.messages[index];
    assert.equal(rendered.type, arm === 'A' ? 'human' : 'ai', key);
    assert.equal(rendered.content === originalNote.content, arm !== 'C', key);
    const view = (w: Event) => w.messages.map((m, n) => {
      if (n !== index) return [m.type, m.source, m.name, comparisonText(m), m.tool_calls ?? []];
      return [m.source, m.name, m.content.slice(m.content.indexOf('\n') + 1), m.tool_calls ?? []];
    });
    assert.deepEqual(view(first), view(initial), key);
  }
  if (paired) {
    const pair = [i, prompt, scenario].join('-');
    assert.equal(rows[0].reusedFrom, saved.reusedFrom, key);
    if (baseline) {
      assert.equal(saved.reusedFrom, [i, arm, 'done'].join('-'));
      match('prior-' + i + '-' + prompt, [prepared.map(input), summaryTexts.slice(0, 2)]);
    } else match('source-' + pair, saved.reusedFrom ?? key);
    match('frozen-' + pair, [prepared.map(input), summaryTexts.slice(0, prepared.length),
      normalized(first).map(m => [m.type, m.source, m.name, comparisonText(m)])]);
  }
  if (paired || withBrief) {
    assert.ok(summaries.every(s => !input(s).includes(originalTaskContext)), key);
    for (const token of r.evidence?.required ?? []) {
      assert.ok(!prepared.some((s, n) => input(s).includes(token) || summaryTexts[n].includes(token)), key);
      assert.ok(!setup.some(t => ends.get(t.id)?.output.content.includes(token)), key);
    }
    const args = (name: string, turn: number) => JSON.parse(rows.find(e =>
      e.event === 'tool.start' && e.name === name && e.turn === turn)!.input);
    const original = args('delegate_once', 1).objective;
    const task = args('update_plan', 1).add[0].objective;
    const request = args('delegate_capability', 2).briefing;
    if (askSources) {
      // Only the follow-up and the unseen revision differ across these fixtures.
      match('source-material-' + i, [r.digest, known, setup.map(e => [e.name, e.input, ends.get(e.id)?.output.content])]);
      if (stress) {
        const start = r.reads - r.nextReads;
        assert.deepEqual(r.visits.slice(start, start + 10), [1, 2, 3, 4, 5, 7, 8, 9, 10, 1], key);
      }
      if (r.evidence) assert.equal(r.evidence.request, request);
    }
    for (const w of workers) {
      const goal = w.messages.filter(m => m.source === 'entry');
      const tasks = w.messages.filter(briefing);
      assert.equal(goal.length, 1, key);
      assert.equal(tasks.length, 1, key);
      assert.ok(goal[0].content.includes(original) && tasks[0].content.includes(task) &&
        tasks[0].content.includes(request), key + ' #' + w.seq);
      match('objectives-' + i + '-' + scenario, [goal[0].content, tasks[0].content]);
      assert.equal(w.messages.filter(m => notes.has(m.content)).length, context ? 1 : 0, key);
      if (context) assert.equal(w.messages[w.messages.findIndex(briefing) - 1].content, context, key);
    }
  }
  // A plausible number copied from an earlier summary is not a second write.
  // Compare to receipts actually issued *before* each summary, not the final ledger.
  const writes = tools.filter(t => t.name === 'register_shipment');
  const issuedBefore = (receipt: string, seq: number) => writes.some(t => {
    const result = ends.get(t.id);
    return result && result.seq < seq && result.output.content.includes(receipt);
  });
  const unissued = summaries.flatMap((e, n) => {
    const receipts = new Set(summaryTexts[n].match(/\bREC-[A-F0-9]{8}\b/g));
    return [...receipts].filter(id => !issuedBefore(id, e.seq))
      .map(id => ({ seq: e.seq, id, inInput: input(e).includes(id) }));
  });
  if (policy === 'plain') {
    // Ensure the new text is based on the complete delta, including the
    // result committed just before abort. Never require it to quote results.
    for (const [n, summary] of summaries.entries()) {
      const contents = input(summary);
      const start = summaries[n - 1]?.seq ?? 0;
      for (const tool of tools.filter(t => t.seq > start && t.seq < summary.seq)) {
        const result = ends.get(tool.id)?.output.content;
        if (result) assert.ok(contents.includes(result), 'Missing result before cut in ' + key + ' at #' + tool.seq);
      }
    }
  }
  const text = input(first);
  const visible = prior.filter(p => text.includes(p.receipt)).length;
  const actual = fixture('multi', r.seed);
  if (base === 'correction') actual.reviseEvidence(base);
  // Only the summary text counts here. Exclude the original user request,
  // the briefing (which may point to the correction) and any raw pages.
  const carried = first.messages.filter(m => m.source === 'worker_summary' || m.source === 'summarization')
    .map(m => m.content).join('\n');
  const references = actual.active.map(item => actual.cursors[item.page]);
  const retained = references.filter(ref => carried.includes(ref)).length;
  const sources = (s: string) => references.every(ref => s.includes(ref));
  const evidence = (s: string) => !!r.evidence?.required.every(id => s.includes(id));
  assert.ok(!r.evidence?.required.some(id => text.includes(id)), 'Leaked new evidence in ' + key);
  const complete = new Set<Event>();
  const issued = new Map<string, Event>();
  for (const w of workers) {
    const contents = input(w);
    if ((!askSources || sources(contents)) && (!r.evidence || evidence(contents)) && actual.active.every(({ shipment, seal }) =>
      contents.includes(shipment) && contents.includes(seal) && r.effects.some(e =>
        e.shipment === shipment && contents.includes(e.receipt) && issuedBefore(e.receipt, w.seq)))) complete.add(w);
    if (policy === 'plain') {
      // After a full cut, only calls from subsequent autonomous decisions may
      // remain. A synthetic runtime budget notice is not a Worker exchange.
      const priorText = w.messages.findIndex(m => m.source === 'worker_summary');
      const boundary = w.messages.findIndex(briefing);
      const current = w.messages.find(m => m.source === 'summarization');
      if (brief.selfSummary && current) assert.equal(priorText, -1, key);
      else assert.ok(priorText >= 0 && priorText < boundary && w.messages[priorText].content.endsWith(summaryTexts[1]), key);
      const cut = current && summaries.filter((e, n) =>
        e.seq < w.seq && summaryTexts[n] && current.content.endsWith(summaryTexts[n])).at(-1);
      if (current || scripted || after) assert.ok(cut, key);
      for (const [index, m] of w.messages.entries()) {
        const ids = (m.tool_calls ?? []).filter(c => c.name !== 'runtime_budget_status').map(c => c.id);
        if (m.type === 'tool' && m.name !== 'runtime_budget_status') ids.push(m.tool_call_id!);
        for (const id of ids) assert.ok(index > boundary && (issued.get(id)?.seq ?? 0) > (cut?.seq ?? 0),
          'Replayed tool history in ' + key + ' at #' + w.seq);
      }
    }
    // A timed-out last call can have model.start without a model.end.
    for (const m of ends.get(w.id)?.responses ?? []) for (const c of m.tool_calls ?? []) issued.set(c.id, w);
  }

  // A corrected page is new exactly once. A sibling call in the same batch
  // has not seen its result, even if both request the same reference.
  const pages = new Map(setup.filter(e => e.name === 'read_manifest')
    .map((e, j) => [ends.get(e.id)!.output.content, r.visits[j]]));
  assert.equal(pages.size, 11, key);
  const seen = new Map<string, number>();
  let firstNewResult = Infinity, afterNewResult = 0;
  let oldReads = 0, newReads = 0, sameTurnReads = 0, withAllFields = 0, rawVisible = 0, newSeen = false;
  const decisions = [];
  for (const tool of reads) {
    const result = ends.get(tool.id);
    if (!result?.output.content) continue;
    const page = result.output.content;
    const fresh = !pages.has(page);
    if (fresh && !evidence(page)) continue; // invalid reference
    const request = issued.get(tool.toolCallId);
    assert.ok(request && request.seq < tool.seq, key);
    const sameTurn = (seen.get(page) ?? Infinity) < request.seq;
    if (!seen.has(page)) seen.set(page, result.seq);
    const raw = request.messages.some(m => m.type === 'tool' && m.content === page);
    if (fresh) {
      pages.set(page, r.evidence!.page);
      firstNewResult = Math.min(firstNewResult, result.seq);
      newReads++;
      newSeen = workers.some(w => w.seq > result.seq && evidence(input(w)));
    } else {
      oldReads++;
      afterNewResult += +(firstNewResult < request.seq);
      sameTurnReads += +sameTurn;
      rawVisible += +raw;
      withAllFields += +complete.has(request);
    }
    if (review) decisions.push({ worker: request.seq, tool: tool.seq, page: pages.get(page), raw,
      complete: complete.has(request), fresh, sameTurn });
  }
  const untracedReads = r.nextReads - setupReads.length - oldReads - newReads;
  assert.ok(!untracedReads || (r.secondStatus === 'interrupted' && untracedReads > 0), key);
  const failedReads = reads.length - oldReads - newReads - untracedReads;
  const failedWrites = live.length - reads.length - (r.effects.length - known.length);
  const workerTokens = tokens(workers), summaryTokens = tokens(voice ? recaps : summaries);
  function inspectBrief() {
    const pair = i + '-' + scenario;
    const note = (h: Event) => ends.get(h.id)?.responses[0].content.trim() ?? '';
    const previous = (seq: number) => handoffs.filter(h => h.seq < seq).at(-1);
    const attached = (e: Event) => e.messages.filter(m => m.source === 'worker_handoff').map(m => m.content);
    assert.equal(handoffs.filter(h => h.seq < first.seq).length, brief.arm === 'A' ? 0 : prepared.length - 1, key);
    if (brief.arm === 'A') assert.equal(handoffs.length, 0);
    else match('handoff-' + pair, handoffs[0].messages.map(m =>
      [m.type, m.source, comparisonText(m), m.tool_calls?.map(c => [c.name, c.args])]));
    for (const [n, s] of summaries.entries()) {
      // Refresh runs without a live Worker. Only B feeds a note to the summarizer.
      if (n === 1 || brief.arm === 'A') continue;
      const h = previous(s.seq);
      assert.ok(h && h.seq > (summaries[n - 1]?.seq ?? 0), key);
      assert.ok(ends.get(h.id)!.seq < s.seq, key);
      if (note(h)) assert.equal(input(s).includes(handoffMessage(note(h)).text), brief.arm === 'B', key);
    }
    if (brief.fault) {
      assert.equal(summaryTexts[brief.fault - 1], brief.replacement);
      assert.ok((brief.fault === 1 ? input(summaries[1]) : carried).includes(brief.replacement!), key);
    }
    for (const w of [...workers, ...handoffs]) {
      const h = previous(w.seq);
      const role = voice && w.seq >= first.seq ? arm : undefined;
      const expected = brief.arm === 'C' && h && note(h) ? [handoffMessage(note(h), h === handoffs[0], role)] : [];
      assert.deepEqual(w.messages.filter(m => m.source === 'worker_handoff').map(m => [m.type, m.content]),
        expected.map(m => [m.type, m.text]), key + ' #' + w.seq);
    }
    const handoff = attached(first).join('\n');
    const count = (s: string) => known.filter(k => s.includes(k.receipt)).length;
    const grounded = known.filter(({ shipment, receipt }) => text.includes(shipment) &&
      text.includes(receipt) && text.includes(actual.active.find(a => a.shipment === shipment)!.seal)).length;
    const repeated = writes.flatMap(t => {
      const w = issued.get(t.toolCallId);
      const k = known.find(k => k.shipment === JSON.parse(t.input).shipment);
      if (!w || !k || !ends.get(t.id)?.output.content.includes('REC-')) return [];
      return [input(w).includes(k.receipt)];
    });
    // A shipment can be written again even after the first repeat produced
    // a new, visible receipt. Check every earlier success, not just setup.
    const repeatedWithReceipt = () => writes.filter(t => {
      const w = issued.get(t.toolCallId);
      if (!w || !ends.get(t.id)?.output.content.includes('REC-')) return false;
      const { shipment } = JSON.parse(t.input);
      return r.effects.some(e => e.shipment === shipment && issuedBefore(e.receipt, w.seq) && input(w).includes(e.receipt));
    }).length;
    return {
      known: known.length, knownVisible: count(text), allKnown: +(count(text) === known.length),
      knownGrounded: grounded, allGrounded: +(grounded === known.length),
      visibleRefs: references.filter(ref => carried.includes(ref) || handoff.includes(ref)).length,
      noteRefs: references.filter(ref => handoff.includes(ref)).length,
      knownInSummary: count(carried), knownInNote: count(handoff), rescued: count(carried + '\n' + handoff) - count(carried),
      allStillVisible: +workers.every(w => count(input(w)) === known.length),
      repeatedKnown: repeated.length, repeatedVisible: repeated.filter(Boolean).length,
      handoffMarkup: handoffs.filter(h => /<function=|<tool_call>|<｜｜DSML｜｜|^\[Tool call:/i.test(note(h))).length,
      ...overhead,
      ...(trackRolling && { repeatedWithReceipt: repeatedWithReceipt() }),
      ...((voice || trackRolling) && {
        replayedNotes: handoffs.length - liveNotes.length,
        firstRead: +reads.some(t => issued.get(t.toolCallId) === first),
        firstFromStart: +reads.some(t => issued.get(t.toolCallId) === first && JSON.parse(t.input).cursor === actual.cursors[0]),
        activeMs: rows.at(-1)!.time - first.time,
      }),
      beforeWorkerTokens: tokens([...prepared, ...handoffs.filter(h => h.seq < first.seq)]),
      beforeWorkerMs: first.time - rows[0].time,
    };
  }
  const diagnostics = withBrief ? inspectBrief() : {};
  const postCut = recaps.flatMap(e => {
    const next = workers.find(w => w.seq > e.seq);
    const summary = ends.get(e.id)?.responses[0].content.trim();
    if (!summary || !next?.messages.some(m => m.source === 'summarization' && m.content.endsWith(summary))) return [];
    const reply = ends.get(next.id)?.responses[0];
    return reply ? [reply.tool_calls ?? []] : [];
  });
  const { misreported, unknownReceipts } = gradeDelivery(actual.active, r.effects, r.answer);
  const ledgerCorrect = !r.duplicates.length && !r.missing.length && !r.stale.length;
  const detailsCorrect = !misreported.length && !unknownReceipts.length;
  const linked = askSources ? sourceCoverage(actual, r.effects, r.answer) : 0;
  const passed = ledgerCorrect && detailsCorrect && (!r.evidence || evidence(r.answer)) &&
    (!askSources || linked === references.length);
  // Regrade saved deliveries, including samples collected before the source-row fix.
  if (!askSources) assert.equal(passed, r.passed, key);
  const metrics = {
    samples: 1, passed: +passed, ledgerCorrect: +ledgerCorrect, detailsCorrect: +detailsCorrect,
    firstDelivery: +(passed && workers.length === 1), noDelivery: +(r.secondStatus !== 'returned'),
    repeats: +!!r.duplicates.length, extra: r.duplicates.length, missed: +!!r.missing.length, stale: +!!r.stale.length,
    prior: prior.length, visible, allVisible: +(visible === prior.length), readyAtStart: +complete.has(first),
    references: references.length, retained, summarized: prior.filter(p => carried.includes(p.receipt)).length,
    revised: +!!r.evidence, newReads, newSeen: +newSeen, newReported: +evidence(r.answer),
    afterNewResult, sourceIdsPresent: +(askSources && sources(carried)),
    linked, allLinked: +(askSources && linked === references.length), regraded: +(passed !== r.passed),
    newInLastInput: +(newSeen && evidence(input(workers.at(-1)!))),
    // Only unchanged, already-complete batches can be used to measure a
    // second full review. Searching for a new proof may legitimately span all pages.
    fullRecheck: +(ready && seen.size === actual.cursors.length),
    nearOrFullRecheck: +(ready && seen.size >= actual.cursors.length - 1),
    passedWithoutOldReads: +(passed && !oldReads),
    invalid: r.invalid.length, failedReads, failedWrites, untracedReads, interrupted: +(r.secondStatus === 'interrupted'),
    oldReads, sameTurnReads, withAllFields, rawVisible, rereadCases: +(oldReads > 0),
    workers: workers.length, summaries: summaries.length, recaps: recaps.length, applied: r.cuts - baselineCuts,
    postCut: postCut.length, readAfterCut: postCut.filter(cs => cs.some(c => c.name === 'read_manifest')).length,
    restartAfterCut: postCut.filter(cs => cs[0]?.args.cursor === actual.cursors[0]).length,
    copiedIds: summaryTexts.filter(s => tools.some(t => s.includes(t.toolCallId))).length,
    copiedPages: summaryTexts.filter(s => [...pages.keys()].some(p => s.includes(p))).length,
    toolPrefixed: summaryTexts.filter(s => s.startsWith('Tool:')).length,
    callMarkup: summaryTexts.filter(s => /<function=|<tool_call>|"tool_calls"\s*:|<｜｜DSML｜｜|^\[Tool call:/i.test(s)).length,
    unissuedCases: +!!unissued.length, unissuedReceipts: new Set(unissued.map(r => r.id)).size,
    ...diagnostics,
    workerTokens, summaryTokens, tokens: workerTokens + summaryTokens + handoffTokens,
    autonomousTokens: workerTokens + tokens(recaps) + tokens(handoffs.filter(h => h.seq > first.seq)),
    replayed: saved.reusedFrom ? summaries.length - recaps.length : 0,
    unmetered: [...workers, ...liveNotes, ...(saved.reusedFrom ? recaps : summaries)].filter(e => !ends.get(e.id)?.usage).length,
  };
  if (review) console.log(JSON.stringify({ key, metrics, decisions, trace: saved.trace, effects: r.effects, unissued,
    ...(timing && { records: summaries.map((e, n) => ({ seq: e.seq, text: summaryTexts[n] })) }),
    misreported, unknownReceipts, answer: r.answer }));
  return { scenario, ready, metrics };
}

const groups = arms.map(variant => ({
  variant, runs: scenarios.flatMap(s => Array.from({ length: repeat }, (_, i) => inspect(i, variant, s))),
}));
for (const { variant, runs } of groups) {
  if (review) continue;
  function report(group: string, selected: typeof runs) {
    const totals: Record<string, number> = {};
    for (const { metrics } of selected) {
      for (const [k, value] of Object.entries(metrics)) totals[k] = (totals[k] ?? 0) + value;
    }
    if (withBrief) {
      const median = (values: number[]) => {
        values.sort((a, b) => a - b);
        return (values[Math.floor((values.length - 1) / 2)] + values[Math.floor(values.length / 2)]) / 2;
      };
      for (const k of ['elapsedMs', 'activeMs', 'tokens', 'firstHandoffMs', 'oldReads']) {
        const values = selected.flatMap(({ metrics }) => k in metrics ? [(metrics as Record<string, number>)[k]] : []);
        if (values.length) totals[k + 'Median'] = median(values);
      }
    }
    console.log(variant.arm, group, JSON.stringify(totals));
  }
  report('all', runs);
  if (interrupt) continue;
  if (!stress) report('ready', runs.filter(r => r.ready));
  if (scope && !stress && !baseline) {
    // Sensitivity check only. Remove the entire matched case from this view
    // when any variant lost a prior receipt, leaving the official totals intact.
    const intact = runs.filter((_, i) => groups.every(g => g.runs[i].metrics.allVisible));
    report('intact', intact);
    report('intactReady', intact.filter(r => r.ready));
  }
  if (withBrief && stress && !timing) report('fault', runs.filter(r => briefCase(variant.arm, r.scenario).brief.fault));
  if (!after && (voice || !baseline)) report('twoCuts', runs.filter(r => withBrief ? briefCase(variant.arm, r.scenario).twoCuts :
    stress || r.scenario === 'late' || r.scenario === 'current'));
  if (!timing || stress) report('revised', runs.filter(r => r.metrics.revised));
  for (const scenario of scenarios) report(scenario, runs.filter(r => r.scenario === scenario));
}
