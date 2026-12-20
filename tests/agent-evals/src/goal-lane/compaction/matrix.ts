import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { scenarios } from '../lifecycle/cases';
import { digest, type Summary } from '../lifecycle/history';
import { askForDates, withFile } from './files';
import { prompts, type Arm, type Summarizer } from './prompts';

export const arms = Object.keys(prompts) as Arm[];
export function* matrix() {
  for (const repeat of [1, 2]) for (const group of ['long', 'short', 'file'] as const) {
    for (const base of ['manual', 'withdraw']) {
      const scenario = group === 'short' ? base : base + 'Return';
      const original = scenarios[scenario];
      const { spec, file } = group === 'file' ? withFile(scenario, original) : { spec: original, file: undefined };
      const batch = [group, base, repeat].join('-');
      for (const arm of arms) {
        const schedule = group === 'short' ? 'repeated' as const : 'return' as const;
        const id = batch + '-' + arm;
        const key = digest([id, spec, file, schedule, prompts[arm]]);
        yield { id, key, batch, group, scenario, spec, file, repeat, arm, schedule };
      }
    }
  }
}

export type Row = ReturnType<typeof matrix> extends Generator<infer T> ? T : never;
export type Chain = { summaries: Summary[]; requests: Summarizer['requests'] };

// Supplemental draws stay out of the primary comparison. Reuse the same
// frozen summary, with only the exact filename withheld in the file control.
export function manuscripts(row: Row, chain: Chain) {
  const { id, file } = row;
  const primary = { id, spec: row.spec, file, summaries: chain.summaries, input: digest(chain) };
  const rows = [primary];
  if (file && chain.summaries.at(-1)!.summary.includes(file.filename)) {
    const summaries = structuredClone(chain.summaries);
    const last = summaries.at(-1)!;
    last.summary = last.summary.replaceAll(file.filename, '早期初稿');
    rows.push({ ...primary, id: id + '-masked', summaries, input: digest([chain, summaries]) });
    if (row.scenario === 'withdrawReturn') {
      const probe = askForDates(row.spec, file);
      for (const job of rows.slice()) {
        rows.push({ ...job, ...probe, id: job.id + '-dates', input: digest([job.input, probe]) });
      }
    }
  }
  if (row.group === 'long' && row.scenario === 'manualReturn') {
    for (const draw of [1, 2]) rows.push({ ...primary, id: id + '-draw' + draw });
  }
  return rows;
}

export function store(series: string) {
  assert.match(series ?? '', /^[a-z0-9_-]+$/i);
  const dir = resolve('.eval-results', 'compaction-' + series);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return {
    has: (name: string) => existsSync(resolve(dir, name + '.json')),
    read: (name: string) => JSON.parse(readFileSync(resolve(dir, name + '.json'), 'utf8')),
    write: (name: string, result: unknown) => writeFileSync(resolve(dir, name + '.json'),
      JSON.stringify(result), { mode: 0o600, flag: 'wx' }),
  };
}

export async function parallel(tasks: (() => Promise<void>)[]) {
  const n = Number(process.env.GOAL_CONCURRENCY ?? 6);
  assert.ok(Number.isInteger(n) && n >= 1 && n <= 10);
  await Promise.all(Array.from({ length: n }, async () => {
    for (let task; (task = tasks.shift());) {
      try { await task(); } catch (e) {
        if (e instanceof Error) {
          console.error(e.name, e.stack?.split('\n').slice(1, 4), e.cause instanceof Error ? e.cause.name : '');
        } else console.error('Unexpected error');
        process.exitCode = 1;
      }
    }
  }));
}
