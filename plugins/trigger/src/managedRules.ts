import type { StudioEvent } from '@pinpawo/studio-core';
import type { StudioHttpRoute } from '@pinpawo-plugin/studio-http';
import type { ManagedTriggerInput, ManagedTriggerRule, ManagedTriggerSource, TriggerRuleStore } from './store/triggerStore';

const producers = {
  'channel.message.created': 'channel',
  'schedule.fired': 'scheduler',
  'schedule.failed': 'scheduler',
} as const satisfies Record<ManagedTriggerSource, string>;

function isSource(value: unknown): value is ManagedTriggerSource {
  return typeof value === 'string' && Object.hasOwn(producers, value);
}

export function managedEventScope(event: StudioEvent) {
  if (!isSource(event.type) || event.source !== producers[event.type]) return;
  const payload = event.payload;
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)
    || !('channelId' in payload) || typeof payload.channelId !== 'string' || !payload.channelId) return;
  if (event.type === 'schedule.failed' && (
    ('outcomeUnknown' in payload && payload.outcomeUnknown === true)
    || ('note' in payload && payload.note === 'dispatch outcome unknown after restart')
  )) return;
  if (event.type === 'channel.message.created') {
    const author = 'author' in payload && payload.author;
    if (!author || typeof author !== 'object' || Array.isArray(author)
      || !('kind' in author) || author.kind !== 'human') return;
  }
  return { source: event.type, channelId: payload.channelId };
}

export function managedDefinition(rule: ManagedTriggerRule) {
  return {
    triggerId: rule.triggerId,
    managed: true,
    revision: rule.revision,
    enabled: rule.enabled,
    channelId: rule.channelId,
    target: { kind: 'pet', petId: rule.petId },
    source: { kind: 'studio_event', eventSource: producers[rule.source], type: rule.source },
    request: { template: rule.request },
  };
}

const fields = new Set(['triggerId', 'channelId', 'petId', 'source', 'request', 'enabled', 'expectedRevision', 'preview']);

function parseRule(value: unknown) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).some(key => !fields.has(key))) {
    throw new Error('Expected a Trigger rule object with only the supported fields.');
  }
  const { triggerId, channelId, petId, source, request, enabled, expectedRevision, preview } = value as Record<string, unknown>;
  if (typeof triggerId !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(triggerId)) {
    throw new Error('Trigger ID must contain 1–64 ASCII letters, digits, underscores or hyphens.');
  }
  if (typeof channelId !== 'string' || !channelId.trim() || typeof petId !== 'string' || !petId.trim()) {
    throw new Error('A Channel and a live Pet in that Channel are required.');
  }
  if (!isSource(source)) throw new Error('Unsupported Trigger event source.');
  const instruction = typeof request === 'string' ? request.trim() : '';
  // Reject NUL and unpaired surrogates that cannot round-trip through UTF-8 text storage.
  if (!instruction || instruction.length > 100_000 || /[\0\uD800-\uDFFF]/u.test(instruction)) {
    throw new Error('Trigger request must be valid text between 1 and 100000 characters without NUL.');
  }
  if (typeof enabled !== 'boolean' || (preview !== undefined && typeof preview !== 'boolean')) {
    throw new Error('Trigger enabled and optional preview must be booleans.');
  }
  if (expectedRevision !== undefined && (typeof expectedRevision !== 'number'
    || !Number.isSafeInteger(expectedRevision) || expectedRevision < 1 || expectedRevision >= 2_147_483_647)) {
    throw new Error('Trigger expectedRevision must be a positive integer.');
  }
  const rule: ManagedTriggerInput = { triggerId, channelId, petId, source, request: instruction, enabled };
  return { rule, expectedRevision, preview };
}

export function managedRuleRoute(
  rules: TriggerRuleStore,
  configured: ReadonlyMap<string, unknown>,
  isLivePet: (channelId: string, petId: string) => boolean,
): StudioHttpRoute {
  return {
    method: 'POST', path: '/triggers/rules',
    handle: async ({ readJson }) => {
      let input;
      try {
        input = parseRule(await readJson());
      } catch (error) {
        return { kind: 'json', status: 400, body: { error: error instanceof Error ? error.message : 'Invalid Trigger rule.' } };
      }
      const { rule, expectedRevision, preview } = input;
      if (configured.has(rule.triggerId)) {
        return { kind: 'json', status: 409, body: { error: 'This Trigger ID is managed by configuration and is read-only.' } };
      }
      if (!isLivePet(rule.channelId, rule.petId)) {
        return { kind: 'json', status: 400, body: { error: 'Choose a live Pet in the selected Channel.' } };
      }
      const conflict = {
        kind: 'json', status: 409,
        body: { error: expectedRevision === undefined
          ? 'This Trigger ID already exists. Choose another ID.'
          : 'This Trigger has changed or no longer exists. Refresh before editing.' },
      } as const;
      if (preview) {
        const current = await rules.get(rule.triggerId);
        if (current?.revision !== expectedRevision) return conflict;
        return { kind: 'json', body: { preview: rule } };
      }
      const saved = await rules.save(rule, expectedRevision);
      if (!saved) return conflict;
      return { kind: 'json', status: expectedRevision === undefined ? 201 : 200, body: { trigger: managedDefinition(saved) } };
    },
  };
}
