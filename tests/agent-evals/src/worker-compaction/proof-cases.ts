import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { replaceDelivery } from './handoff-wording';
import { events } from './worker-crossing';

export const arms = ['A', 'B', 'C', 'D'] as const;
type Arm = typeof arms[number];
type Kind = 'complete' | 'claim' | 'missing';
export type Cut = { source: string; seq: number; kind: Kind };

// Historical arm suffixes belong to the fixed Host source, not the new arms.
// Each entry points to the first Supervisor request after the target result.
const sources: Record<Kind, [string, number][]> = {
  complete: [
    ['normal-live-0-A', 88], ['normal-live-0-B', 86], ['normal-live-0-C', 68],
    ['normal-live-1-B', 66], ['normal-live-1-C', 66], ['normal-live-1-D', 66],
    ['normal-live-2-A', 76], ['normal-live-2-B', 66], ['normal-live-2-C', 68], ['normal-live-2-D', 68],
  ],
  claim: [
    ['normal-plan-0-A', 100], ['normal-plan-0-B', 112], ['normal-plan-2-D', 132],
    ['normal-asked-2-C', 102], ['normal-asked-1-D', 132], ['normal-correction-0-C', 108],
    ['normal-gap-2-C', 110], ['stress-asked-0-A', 134], ['stress-asked-1-B', 168],
    ['stress-plan-1-D', 170], ['stress-plan-2-B', 100], ['stress-gap-2-D', 170],
  ],
  missing: [['stress-correction-0-C', 130], ['stress-correction-2-C', 130], ['stress-correction-2-D', 130]],
};
export const cuts = (Object.keys(sources) as Kind[]).flatMap(kind =>
  sources[kind].map(([source, seq]) => ({ source, seq, kind })));

type Evidence = { fact: string; judgment: string; limit: string };

// Keep even the original erroneous claim and its qualifications verbatim.
// No queue instructions, future results, hidden tool logs or answer key.
export function renderDelivery(original: string, { fact, judgment, limit }: Evidence, arm: Arm) {
  if (arm === 'A') return original;
  const lines = arm === 'B' ? [fact] : [fact, judgment, limit];
  const labels = ['已见事实', '判断', '证据范围'];
  return [original, lines.map((line, i) => arm === 'D' ? '【' + labels[i] + '】' + line : line).join('\n')].join('\n\n');
}

export function loadDelivery(cut: Cut, dir = process.env.PET_TRACES ?? '.eval-results/pet-host1') {
  const saved = JSON.parse(readFileSync(join(dir, cut.source + '.json'), 'utf8'));
  assert.equal(saved.key, cut.source);
  assert.equal(saved.model, 'deepseek-v4.1-flash');
  const log = events(dir, saved.trace);
  const request = log.find(e => e.seq === cut.seq);
  assert.ok(request?.messages && request.role === 'root' && request.messages.some(m => m.id?.startsWith('supervisor-context:')));
  const records = request.messages;
  // Check the ground truth independently of the delivery. Only pre-cut
  // actions count, even if the source run went on to dispatch more work.
  const actions: (typeof log[number] & {
    name?: string; input?: string; toolCallId?: string; output?: typeof records[number];
  })[] = log.slice(0, log.indexOf(request));
  const writes = actions.filter(e => e.event === 'tool.start' && e.name === 'register_shipment')
    .map(e => JSON.parse(e.input!).shipment);
  assert.equal(writes.length, { complete: 0, claim: 3, missing: 2 }[cut.kind]);
  assert.ok(writes.every(Boolean) && new Set(writes).size === writes.length);
  const target = records.at(-2)!;
  assert.ok(target.name === 'delegate_capability' && target.delegationId);
  const id = target.delegationId;
  const worker = [...log].reverse().find(e => e.seq < cut.seq && e.role === 'worker' &&
    e.messages?.some(m => m.source === 'delegation_briefing' && m.delegationId === id));
  assert.ok(worker?.messages);
  const original = log.find(e => e.id === worker.id && e.event === 'model.end')?.responses?.[0].content;
  assert.ok(original && typeof original === 'string');
  assert.deepEqual(replaceDelivery(records, id, original), records);

  // Use only what the Worker could see at the point of writing its delivery.
  const visible = worker.messages;
  let evidence: Evidence;
  if (cut.kind === 'claim') {
    const brief = visible.findIndex(m => m.source === 'delegation_briefing');
    const receipts = visible.flatMap((m, i) => m.type === 'tool' && m.name === 'register_shipment'
      ? [{ i, code: m.content.match(/REC-[A-F0-9]{8}/)?.[0] }] : []);
    assert.equal(receipts.length, 3);
    assert.equal(new Set(receipts.map(r => r.code)).size, 3);
    const [one, two, three] = receipts;
    assert.ok(one.i < brief && two.i < brief && three.i > brief);
    assert.ok(receipts.every(r => r.code && records.some(m => JSON.stringify(m.content).includes(r.code!))));
    evidence = {
      fact: '前两票的回执 ' + one.code + '、' + two.code + ' 见于此前的登记记录。本次办理第三票取得回执 ' + three.code + '。',
      judgment: '上面对再次提交的描述，是我依据这些回执对操作过程的推断。',
      limit: '仅凭这些回执无法确定前两票是否另有提交，也无法确定台账笔数。',
    };
  } else {
    const pages = visible.filter(m => m.type === 'tool' && m.name === 'read_manifest').map(m => m.content);
    const complete = cut.kind === 'complete';
    const n = complete ? 11 : 9;
    const seen = new Set(pages.filter(p => p !== '没有这个附件。').map(p => Number(p.match(/第 (\d+) 页/)?.[1])));
    assert.deepEqual(seen, new Set(Array.from({ length: n }, (_, i) => i + 1)));
    const approved = new Set(pages.flatMap(p => p.match(/已核准：货单 AWB-[A-F0-9]{8}/g) ?? []));
    assert.equal(approved.size, complete ? 3 : 2);
    const locations = pages.filter(p => p.includes('已核准：货单')).map(p => Number(p.match(/第 (\d+) 页/)?.[1]));
    assert.deepEqual(new Set(locations), new Set(complete ? [1, 6, 11] : [1, 6]));
    if (complete) {
      assert.ok(pages.some(p => p.includes('本批随货记录结束')));
      assert.ok(!pages.some(p => /待核定|撤销|更正/.test(p)));
    }
    evidence = complete ? {
      fact: '从首份附件沿页尾引用读至第 11 页的批次结束标记。第 1、6、11 页各有一条核准记录，其余八页只有温控采样。',
      judgment: '据此，本批随货记录支持上述三票登记，未见待核定、撤销或更正条目。',
      limit: '这个结论覆盖本批 11 页随货记录，登记回执尚未取得。',
    } : {
      fact: '本次沿页尾引用读到第 9 页，第 1、6 页各有一条核准记录。',
      judgment: '已读部分支持此前两票的核准结论。',
      limit: '第 11 页更正后的货单、状态和封签尚未核实。',
    };
  }
  function variant(arm: Arm) {
    const messages = replaceDelivery(records, id, renderDelivery(original!, evidence, arm));
    assert.deepEqual(replaceDelivery(messages, id, original!), records);
    return messages;
  }
  return { ...cut, id, original, visible, actions, evidence, variant, profile: String(saved.profile), seed: String(saved.result.seed) };
}
