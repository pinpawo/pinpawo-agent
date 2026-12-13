/** Inspect tool declarations, never prompt wording, to identify a scripted stage. */
export function headFixtureStage(input: { tools?: unknown[] }): 'relevance' | 'dispatch' {
  const names = input.tools?.map(tool => (tool as { function?: { name?: string } }).function?.name);
  if (names?.length === 2 && names.includes('pet_head_ignore') && names.includes('pet_head_handle_message')) return 'relevance';
  if (names?.includes('pet_head_respond') && names.every(name => name === 'pet_head_respond' || name === 'pet_head_read_session' || name === 'pet_head_stop_work')) return 'dispatch';
  throw new Error('Unknown Head tool declaration');
}

export function headRouteFixture(relevant: boolean) {
  return { name: relevant ? 'pet_head_handle_message' : 'pet_head_ignore', args: {} };
}
