import { useEffect, useRef, useState, type FormEvent } from 'react';
import { ArrowLeft, Clock3, Eye } from 'lucide-react';
import { AutomationError } from './api';
import type { Actions, Editor } from './AutomationDialog';
import {
  editableRule, eligiblePets, initialPet, localTime, scheduleTime, sources, unknownOutcome, utcTime,
  type Rule, type RuleInput, type Schedule, type Source,
} from './model';

// randomUUID is unavailable on non-secure HTTP origins.
function creationKey() {
  if (crypto.randomUUID) return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 15) | 64;
  bytes[8] = (bytes[8] & 63) | 128;
  const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
}

const sourceNotes = {
  'channel.message.created': 'Only messages from people in this Channel. Pet replies are ignored.',
  'schedule.fired': 'When Studio admits a scheduled request in this Channel. Execution may still be pending.',
  'schedule.failed': 'When a scheduled request in this Channel fails admission. Execution errors are separate.',
};

function scheduleConflict(schedule: Schedule) {
  if (schedule.status === 'cancelled') return 'This schedule was cancelled.';
  if (unknownOutcome(schedule)) return 'This schedule was claimed. Its outcome is unknown.';
  if (schedule.status === 'dispatching') return 'Studio already claimed this schedule. Admission is pending.';
  if (schedule.status === 'dispatched') return 'Studio already claimed and admitted this request. Execution is unconfirmed.';
  if (schedule.status === 'failed') return 'Studio already claimed this schedule. Admission failed.';
  return 'The schedule status is unknown.';
}

function ConflictReview({ schedule, rule, rejected, blocked, reload, onUseLatest }: {
  schedule?: Schedule; rule?: RuleInput; rejected: boolean; blocked: boolean; reload: () => void;
  onUseLatest?: () => void;
}) {
  const current = schedule ?? rule;
  const closed = schedule && schedule.status !== 'scheduled';
  const alert = useRef<HTMLParagraphElement>(null);
  useEffect(() => { alert.current?.focus(); }, []);
  return <>
    <p className="auto-warning" role="alert" tabIndex={-1} ref={alert}>
      {rejected ? 'Conflict (409). ' : 'Edit conflict. '}
      {closed ? scheduleConflict(schedule) + ' Editing is closed.' : onUseLatest
        ? 'Review the current version before saving.' : 'The latest editable version is unavailable.'}
      {' '}Your draft is still below.
    </p>
    {current && (closed || onUseLatest) && <div className="auto-confirm">
      <h3>Current version</h3>
      <dl className="auto-facts">
        {schedule && <><dt>Updated</dt><dd>{utcTime(schedule.updatedAt)}</dd>
          <dt>Run once</dt><dd>{utcTime(schedule.runAt)}</dd></>}
        {rule && <><dt>Revision</dt><dd>{rule.expectedRevision} · {rule.enabled ? 'Enabled' : 'Paused'}</dd>
          <dt>When</dt><dd>{sources[rule.source]}</dd></>}
        <dt>Channel</dt><dd>{current.channelId}</dd>
        <dt>Pet</dt><dd>{current.petId}</dd>
      </dl>
      <div className="auto-request">{current.request}</div>
    </div>}
    {!closed && <div className="auto-actions">
      {onUseLatest ? <>
        <small>Keep your draft. Saving will replace the values above.</small>
        <button type="button" disabled={blocked} onClick={onUseLatest}>Use latest version</button>
      </> : <button type="button" disabled={blocked} onClick={reload}>Refresh version</button>}
    </div>}
    <h3>Your draft</h3>
  </>;
}

export function AutomationEditor({ panel, data, scope, blocked, pending, uncertain, submit, reload, onSaved, onClose }: Actions & { panel: Editor }) {
  const trigger = panel.kind === 'editRule';
  const schedule = !trigger ? panel.schedule : undefined;
  const duplicate = !trigger && panel.duplicate;
  const editing = duplicate ? undefined : schedule;
  const rule = trigger && panel.rule ? editableRule(panel.rule) : undefined;
  const seed = schedule ?? rule ?? scope;
  const [channelId, setChannel] = useState(seed.channelId);
  const [petId, setPet] = useState(() => initialPet(data, seed));
  const [invalidated, setInvalidated] = useState(!!seed.petId && !petId);
  const [request, setRequest] = useState(schedule?.request ?? rule?.request ?? '');
  const [chosenTime, setChosenTime] = useState<string>();
  const readTime = () => chosenTime ?? (editing ? localTime(new Date(editing.runAt)) : '');
  const [triggerId, setTriggerId] = useState(rule?.triggerId ?? '');
  const [source, setSource] = useState<Source>(rule?.source ?? 'channel.message.created');
  const [enabled, setEnabled] = useState(rule?.enabled ?? true);
  const [preview, setPreview] = useState<RuleInput>();
  const [version, setVersion] = useState({ updatedAt: editing?.updatedAt, revision: rule?.expectedRevision });
  const [rejected, setRejected] = useState(false);
  const [acknowledged, setAcknowledged] = useState(false);
  const [timeError, setTimeError] = useState('');
  const intent = useRef<{ key: string; payload: string } | undefined>(undefined);
  const review = useRef<HTMLHeadingElement>(null);
  const idInput = useRef<HTMLInputElement>(null);
  const pets = eligiblePets(data, channelId);
  const channel = data.channels.find(item => item.channelId === channelId);
  const pet = pets.find(item => item.petId === petId);
  const latest = editing && data.schedules.find(item => item.scheduleId === editing.scheduleId);
  const currentRule = rule && data.triggers.find(item => item.triggerId === rule.triggerId);
  const latestRule = currentRule && editableRule(currentRule);
  const stale = editing
    ? rejected || latest?.status !== 'scheduled' || !latest.updatedAt || latest.updatedAt !== version.updatedAt
    : !!rule && (rejected || !latestRule || latestRule.expectedRevision !== version.revision);
  // A refresh can still return the version that Studio just rejected.
  const newer = editing
    ? latest?.status === 'scheduled' && !!version.updatedAt && latest.updatedAt > version.updatedAt
    : latestRule?.expectedRevision !== undefined && version.revision !== undefined && latestRule.expectedRevision > version.revision;
  const supported = trigger ? data.supportsRuleEditing : !editing || data.supportsEditing;
  const error = data.directoryError || (trigger ? data.triggerError : data.schedulerError)
    || (!supported ? 'Editing is no longer available.'
      : invalidated ? 'The original destination is unavailable. Choose the Channel and Pet again.'
      : channel && !pets.length ? 'No active Pets in this Channel. Add a Pet or choose another Channel.'
      : '');
  const invalidId = trigger && triggerId && (!/^[A-Za-z0-9_-]{1,64}$/.test(triggerId)
    ? 'Use up to 64 ASCII letters, digits, hyphens or underscores.'
    : !rule && rejected ? 'Conflict (409). Choose another ID and preview again.'
    : !rule && data.triggers.some(item => item.triggerId === triggerId) ? 'This ID is already in use.' : '');
  const checkTime = () => scheduleTime(readTime(), Date.now(), editing?.runAt);
  const date = checkTime();
  const disabled = blocked || stale || !!error || !pet || !channel || !request.trim()
    || (trigger ? !triggerId || !!invalidId : !date.runAt)
    || (uncertain && (!acknowledged || !data.supportsEditing));

  useEffect(() => {
    if ((channelId && !channel) || (petId && !pet)) {
      if (!channel) setChannel('');
      setPet('');
      setInvalidated(true);
      setPreview(undefined);
    }
  }, [channel, pet, channelId, petId]);
  useEffect(() => { if (preview) review.current?.focus(); }, [preview]);
  useEffect(() => { if (rejected && !stale) idInput.current?.focus(); }, [rejected, stale]);
  useEffect(() => {
    if (preview && (stale || invalidId || preview.channelId !== channelId || preview.petId !== petId)) {
      setPreview(undefined);
    }
  }, [preview, stale, invalidId, channelId, petId]);

  const onConflict = () => {
    setPreview(undefined);
    setRejected(true);
  };
  const useLatest = () => {
    // Advance only the compare-and-swap version. Keep every draft field, including the exact instant.
    setVersion({ updatedAt: latest?.updatedAt, revision: latestRule?.expectedRevision });
    setRejected(false);
  };

  const saveSchedule = () => {
    const checked = checkTime();
    if (!checked.runAt) { setTimeError(checked.error ?? 'Choose a time.'); return; }
    const fields = { channelId, petId, request: request.trim(), runAt: checked.runAt };
    const payload = JSON.stringify(fields);
    if (!editing && data.supportsEditing && intent.current?.payload !== payload) {
      if (uncertain) return;
      intent.current = { key: creationKey(), payload };
    }
    const body = editing
      ? { ...fields, action: 'edit', scheduleId: editing.scheduleId, expectedUpdatedAt: version.updatedAt }
      : { ...fields, ...(data.supportsEditing && { creationKey: intent.current?.key }) };
    setAcknowledged(false);
    submit<{ schedule: Schedule }>(editing ? '/scheduler/control' : '/scheduler', body, result => {
      const saved = result.schedule;
      if (!saved?.scheduleId || saved.channelId !== channelId || saved.petId !== petId
        || (editing && saved.scheduleId !== editing.scheduleId)) throw new AutomationError(0);
      onSaved(editing ? 'Schedule updated.' : 'Schedule created.', channelId, 'Schedules');
    }, editing ? { onConflict } : data.supportsEditing ? { mode: 'keyed' } : undefined);
  };
  const previewRule = () => {
    const fields = { channelId, petId, triggerId, source, enabled, request, expectedRevision: version.revision };
    submit<{ preview: RuleInput }>('/triggers/rules', { ...fields, preview: true }, ({ preview: result }) => {
      if (!result || result.triggerId !== triggerId || result.channelId !== channelId || result.petId !== petId
        || result.source !== source || result.enabled !== enabled || typeof result.request !== 'string' || !result.request.trim()) {
        throw new AutomationError(0);
      }
      setPreview({ ...fields, request: result.request });
    }, { mode: 'preview', onConflict });
  };
  const saveRule = () => {
    if (disabled || !preview || preview.channelId !== channelId || preview.petId !== petId) return;
    submit<{ trigger: Rule }>('/triggers/rules', preview, result => {
      const saved = result.trigger && editableRule(result.trigger);
      if (!saved || saved.triggerId !== triggerId || saved.channelId !== channelId || saved.petId !== petId
        || saved.source !== source || saved.enabled !== enabled || saved.request !== preview.request) throw new AutomationError(0);
      onSaved('Trigger ' + triggerId + (enabled ? ' enabled.' : ' paused.'), channelId, 'Triggers');
    }, { onConflict });
  };
  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (disabled || preview) return;
    if (trigger) previewRule();
    else saveSchedule();
  };

  if (preview) return <>
    <h3 ref={review} tabIndex={-1}>Preview · {preview.triggerId}</h3>
    <dl className="auto-facts">
      <dt>Channel</dt><dd># {channel?.title} ({channelId})</dd>
      <dt>When</dt><dd>{sources[preview.source]} · this Channel only</dd>
      <dt>Pet</dt><dd>{pet?.name} ({petId})</dd>
      <dt>After saving</dt><dd>{preview.enabled ? 'Enabled' : 'Paused'}</dd>
    </dl>
    <h3>Exact instruction</h3>
    <div className="auto-request">{preview.request}</div>
    <p>Studio sends this text literally. It adds no event payload and leaves placeholders unchanged.</p>
    {error && <p className="auto-warning" role="alert">{error}</p>}
    <div className="auto-actions">
      <button type="button" disabled={pending} onClick={() => setPreview(undefined)}><ArrowLeft size={15} />Back to edit</button>
      <button type="button" className="primary" disabled={disabled} onClick={saveRule}>Save trigger</button>
    </div>
  </>;

  return <form className="auto-form" onSubmit={handleSubmit}>
    {stale && <ConflictReview schedule={latest} rule={latestRule} rejected={rejected} blocked={blocked}
      reload={reload} onUseLatest={newer && supported ? useLatest : undefined} />}
    <fieldset disabled={pending || uncertain}>
      <div className="auto-pair">
        <label>Channel
          <select aria-label="Channel" value={channel ? channelId : ''} onChange={event => {
            const next = event.target.value;
            setChannel(next);
            setPet(!invalidated && !channelId ? initialPet(data, { channelId: next }) : '');
            setInvalidated(false);
          }}>
            <option value="" disabled>Choose a Channel</option>
            {data.channels.map(item => <option key={item.channelId} value={item.channelId}>{item.title} ({item.channelId})</option>)}
          </select>
        </label>
        <label>Pet
          <select aria-label="Pet" value={pet ? petId : ''} disabled={!pets.length} onChange={event => {
            setPet(event.target.value);
            setInvalidated(false);
          }}>
            <option value="" disabled>Choose a Pet</option>
            {pets.map(item => <option key={item.petId} value={item.petId}>{item.name} ({item.petId})</option>)}
          </select>
        </label>
      </div>
      {error && <p role="alert" className="auto-warning">{error}</p>}
      {trigger ? <>
        <label>Trigger ID
          <input ref={idInput} aria-label="Trigger ID" value={triggerId} maxLength={64} readOnly={!!rule} placeholder="e.g. morning-brief"
            autoComplete="off" spellCheck={false} onChange={event => { setTriggerId(event.target.value); setRejected(false); }} />
          <small className={invalidId ? 'auto-warning' : ''} role={invalidId ? 'alert' : undefined}>
            {invalidId || (rule ? 'The ID stays fixed.' : 'Unique in Studio. Use letters, digits, _ or -.')}
          </small>
        </label>
        <label>When
          <select aria-label="When" value={source} onChange={event => setSource(event.target.value as Source)}>
            {Object.entries(sources).map(([id, text]) => <option key={id} value={id}>{text}</option>)}
          </select>
          <small>{sourceNotes[source]}</small>
        </label>
      </> : <label>Run once
        <input aria-label="Run once" aria-describedby="schedule-zone" type="datetime-local" value={readTime()}
          onChange={event => { setChosenTime(event.target.value); setTimeError(''); }} />
        <small id="schedule-zone"><Clock3 size={14} aria-hidden />Local time · {Intl.DateTimeFormat().resolvedOptions().timeZone}
          {date.runAt && ' · ' + utcTime(date.runAt)}</small>
        {(date.error || timeError) && <small className="auto-warning" role="alert">{date.error || timeError}</small>}
      </label>}
      <label>Instruction
        <textarea aria-label="Instruction" placeholder="What should the Pet do?" rows={4} value={request}
          onChange={event => setRequest(event.target.value)} maxLength={100000} />
        <small>{trigger ? 'Sent as written. Event data is never appended.' : 'The Pet receives this request in its Channel session.'}</small>
      </label>
      {trigger && <label className="auto-check">
        <input type="checkbox" checked={enabled} onChange={event => setEnabled(event.target.checked)} />
        Enabled <small>{enabled ? 'Listens after saving' : 'Paused after saving'}</small>
      </label>}
    </fieldset>
    {duplicate && <p>This creates a separate schedule. Check the original outcome to avoid repeating work.</p>}
    {uncertain && <label className="auto-check">
      <input type="checkbox" checked={acknowledged} onChange={event => setAcknowledged(event.target.checked)} />
      Reuse the same creation key to check or complete this request.
    </label>}
    <div className="auto-actions">
      <button type="button" disabled={pending} onClick={onClose}>{stale ? 'Discard draft' : 'Cancel'}</button>
      <button type="submit" className="primary" disabled={disabled}>
        {trigger ? <><Eye size={15} />Preview trigger</> : editing ? 'Save changes' : uncertain ? 'Retry creation' : 'Create schedule'}
      </button>
    </div>
  </form>;
}
