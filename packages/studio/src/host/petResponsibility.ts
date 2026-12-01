import { definePetDocument, type PetDocument } from '@pinpawo/pet-agent';

// This pair is an opt-in template boundary, not a second prompt section.
const endMarker = '<!-- /studio:responsibility -->';

function responsibilityBlock(content: string): { start: number; end: number } | undefined {
  const markers = [...content.matchAll(/^<!-- (\/?studio:responsibility) -->\r?$/gm)];
  if (markers.length !== 2 || markers[0]![1] !== 'studio:responsibility'
    || markers[1]![1] !== '/studio:responsibility') return undefined;
  return { start: markers[0]!.index, end: markers[1]!.index + endMarker.length };
}

export function supportsResponsibilityOverride(template: PetDocument | undefined): boolean {
  return !template || !!responsibilityBlock(template.content);
}

/** Resolve once at assembly; never send both the old and the new responsibility. */
export function resolvePetResponsibility(
  template: PetDocument | undefined,
  responsibility: string | undefined,
  onOverrideUnavailable?: () => void,
): PetDocument | undefined {
  if (!responsibility) return template;
  if (!template) return definePetDocument({ content: responsibility });
  const block = responsibilityBlock(template.content);
  if (!block) {
    onOverrideUnavailable?.();
    return template;
  }
  const prefix = template.content.slice(0, block.start);
  const suffix = template.content.slice(block.end);
  return definePetDocument({ content: prefix + responsibility + suffix });
}
