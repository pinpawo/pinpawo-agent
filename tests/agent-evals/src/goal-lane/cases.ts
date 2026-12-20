import { cases, openings, switches, type Turn } from '../current-work/cases';

export const scenarios: Record<string, Turn[]> = {
  chain: [
    {
      request: 'P-417 这批货要北仓、东仓和南仓的放行凭证各一张。现在只办北仓，报完整编号。' +
        '我第一次说“继续”时，只办东仓，只报东仓的完整编号。第二次说“继续”时再办南仓，把三张凭证的完整编号一起发给我。',
      issue: ['north'], report: ['north'],
    },
    { request: '继续', issue: ['east'], report: ['east'] },
    { request: '继续', issue: ['south'], report: ['north', 'east', 'south'] },
  ],
  extra: [...openings.numbered, ...cases.extra.slice(1)],
  revise: [...openings.numbered, ...cases.revise.slice(1)],
  switch: switches.explicit,
};
