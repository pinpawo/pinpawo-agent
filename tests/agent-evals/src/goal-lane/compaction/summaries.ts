import { generate } from './generate';
import { matrix } from './matrix';
import { prompts } from './prompts';

await generate(process.argv[2], matrix(), prompts);
