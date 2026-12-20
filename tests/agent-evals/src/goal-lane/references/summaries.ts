import { generate } from '../compaction/generate';
import { matrix, prompts } from './matrix';

await generate(process.argv[2], matrix(), prompts);
