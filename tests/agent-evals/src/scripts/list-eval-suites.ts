import { evalCatalog, suitesForTrack, type EvalTrack } from '../eval-catalog.js';

const [track, ...rest] = process.argv.slice(2);
const tracks = new Set<string>(evalCatalog.map((suite) => suite.track));
if (rest.length || (track !== undefined && !tracks.has(track))) {
  throw new Error('Usage: npm run eval:list -- [pet-agent|studio-channel|diagnostic]');
}
const suites = track === undefined ? evalCatalog : suitesForTrack(track as EvalTrack);
for (const suite of suites) {
  console.log([suite.track, suite.area, suite.level, suite.script].join('\t'));
}
