/** Inspect tool declarations, never prompt wording, to identify a scripted stage. */
export function headFixtureStage(input: { tools?: unknown[] }): 'relevance' | 'dispatch' {
  const names = input.tools?.map(tool => (tool as { function?: { name?: string } }).function?.name);
  if (names?.length === 2 && names.includes('pet_head_ignore') && names.includes('pet_head_route_dispatch')) return 'relevance';
  if (names?.length === 1 && names[0] === 'pet_head_dispatch') return 'dispatch';
  throw new Error('Unknown Head tool declaration');
}

export function headRouteFixture(relevant: boolean) {
  return { name: relevant ? 'pet_head_route_dispatch' : 'pet_head_ignore', args: {} };
}
