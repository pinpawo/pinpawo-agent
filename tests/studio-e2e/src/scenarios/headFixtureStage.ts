/** Inspect structured contracts, never task wording, to identify a scripted Head stage. */
export function headFixtureStage(input: {
  tools?: unknown[];
}): 'relevance' | 'dispatch' {
  if (input.tools?.length !== 1) throw new Error('Expected exactly one Head decision tool');
  const first = input.tools?.[0] as { function?: { name?: string } } | undefined;
  const name = first?.function?.name;
  if (name === 'pet_head_relevance') return 'relevance';
  if (name === 'pet_head_dispatch') return 'dispatch';
  throw new Error('Unknown Head decision tool');
}
