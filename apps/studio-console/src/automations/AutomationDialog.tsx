import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { CalendarClock, Copy, Pencil, RotateCcw, Send, X, Zap } from 'lucide-react';
import { dispatchLabel } from '../dispatchActivity';
import { AutomationError, errorText, request, type Connection } from './api';
import { receiptEvidence, type Observations } from './evidence';
import { AutomationEditor } from './AutomationEditor';
import {
  deliveryAction, editableRule, eligiblePets, instruction, ruleSource, timeLabel, unknownOutcome, utcTime,
  type Delivery, type Rule, type Schedule, type Scope, type Snapshot,
} from './model';

export type Editor = { kind: 'editSchedule'; schedule?: Schedule; duplicate?: boolean }
  | { kind: 'editRule'; rule?: Rule };
export type Panel = Editor | { kind: 'schedule' | 'rule' | 'delivery'; id: string };
type DialogProps = {
  connection: Connection; data: Snapshot; observations: Observations; panel: Panel; scope: Scope;
  blocked: boolean; connected: boolean; onClose: () => void; reload: () => void;
  onOpen: (panel: Panel) => void;
  onSaved: (message: string, channelId?: string, view?: 'Schedules' | 'Triggers' | 'Activity') => void;
};
type SubmitOptions = { mode?: 'preview' | 'keyed'; onConflict?: () => void };
export type Actions = Pick<DialogProps, 'data' | 'scope' | 'blocked' | 'onClose' | 'onSaved' | 'reload'> & {
  pending: boolean;
  submit: <T>(path: string, body: object, accept: (value: T) => void, options?: SubmitOptions) => void;
  uncertain: boolean;
};

function ReceiptDetails({ item, observations }: { item: Delivery | Schedule; observations: Observations }) {
  const { lastId, run, writes } = receiptEvidence(item, observations);
  const admission = unknownOutcome(item) || (item.status === 'failed' && item.receipt) ? 'Unknown'
    : item.status === 'dispatched' || item.status === 'accepted' ? 'Admitted'
    : item.status === 'failed' ? 'Failed' : item.status === 'dispatching' ? 'Pending' : 'No admission recorded';
  const execution = !run || run.state === 'queued'
    ? writes.length ? 'Output observed · final state unknown' : 'Unknown · no execution observed'
    : (run.observationLost ? 'Unknown · last seen ' : '') + dispatchLabel(run.state, run.awaitingReview);
  return <>
    <h3>Receipt &amp; live evidence</h3>
    <dl className="auto-facts">
      <dt>Admission</dt><dd>{admission}</dd>
      <dt>Invocation</dt><dd>{item.receipt?.invocationId ?? 'No receipt recorded'}</dd>
      {item.receipt?.sessionId && <><dt>Session</dt><dd>{item.receipt.sessionId}</dd></>}
      {lastId && lastId !== item.receipt?.invocationId && <><dt>Resumed as</dt><dd>{lastId}</dd></>}
      <dt>Execution</dt><dd>{execution}{run?.error && ' · ' + run.error}</dd>
      <dt>Channel write</dt><dd>
        {!writes.length && 'Unknown · no linked write observed'}
        {writes.map(({ output, results }, i) => <div key={i}>
          {!results.length && 'Unknown · output ' + output.externalRef}
          {results.map((result, index) => result.kind === 'saved'
            ? <div key={index}>Saved · message {result.messageId}</div>
            : <div className="auto-warning" key={index}>Failed · {result.error}</div>)}
        </div>)}
      </dd>
    </dl>
    <p>Only events seen by this Console can confirm execution or a Channel write. Verify the result in the Channel or Pet session.</p>
  </>;
}

function ruleDetails(rule: Rule) {
  const { target, request, source } = rule;
  return <>
    <dl className="auto-facts">
      <dt>Trigger ID</dt><dd>{rule.triggerId}</dd>
      <dt>Management</dt><dd>{rule.managed
        ? (rule.enabled ? 'Enabled' : 'Paused') + ' · revision ' + rule.revision : 'Managed by config · read-only'}</dd>
      <dt>When</dt><dd>{ruleSource(rule)}</dd>
      {rule.managed && <><dt>Event</dt><dd>{source.type} · this Channel only</dd></>}
      {target.kind === 'event_payload' && <><dt>Target path</dt><dd>{target.path}</dd>
        {target.allowedPetIds && <><dt>Allowed Pets</dt><dd>{target.allowedPetIds.join(', ') || 'None'}</dd></>}</>}
      {typeof request !== 'string' && request.context?.length ? <><dt>Context</dt><dd>{request.context.join(', ')}</dd></> : null}
    </dl>
    <h3>{rule.managed ? 'Literal instruction' : 'Configured request'}</h3>
    <div className="auto-request">{instruction(rule)}</div>
    {source.kind === 'http' && <p>POST /triggers/invoke with Trigger authorization and a triggerId, idempotencyKey and payload.</p>}
  </>;
}

function deliveryBlock(data: Snapshot, row: Delivery) {
  if (unknownOutcome(row)) return 'Outcome unknown. Check the original session before taking further action.';
  if (row.status === 'dispatching') return 'Admission is pending. No action is available yet.';
  if (row.status === 'failed' && row.receipt) return 'A receipt exists. Check the session before taking further action.';
  const rule = data.triggers.find(item => item.triggerId === row.triggerId);
  if (!row.channelId || !row.targetPetId || !row.request) return 'Original Channel, Pet or request unavailable. This delivery cannot be sent safely.';
  if (!rule || rule.channelId !== row.channelId || rule.enabled === false
    || (rule.target.kind === 'pet' ? row.targetPetId !== rule.target.petId
      : rule.target.allowedPetIds && !rule.target.allowedPetIds.includes(row.targetPetId))) {
    return 'The current rule is unavailable, paused or no longer permits this destination.';
  }
  if (!eligiblePets(data, row.channelId).some(pet => pet.petId === row.targetPetId)) {
    return 'The original Pet is unavailable in this Channel.';
  }
}

type DetailProps = Actions & Pick<DialogProps, 'observations' | 'onOpen'> & {
  panel: Exclude<Panel, Editor>;
};
function Detail({ data, observations, scope, panel, blocked, pending, submit, onSaved, onOpen }: DetailProps) {
  const schedule = panel.kind === 'schedule' ? data.schedules.find(item => item.scheduleId === panel.id) : undefined;
  const rule = panel.kind === 'rule' ? data.triggers.find(item => item.triggerId === panel.id) : undefined;
  const delivery = panel.kind === 'delivery' ? data.deliveries.find(item => item.deliveryId === panel.id) : undefined;
  const item = schedule ?? delivery;
  const channelId = (item ?? rule)?.channelId;
  const petId = schedule?.petId ?? delivery?.targetPetId ?? (rule?.target.kind === 'pet' ? rule.target.petId : undefined);
  const channel = data.channels.find(item => item.channelId === channelId);
  const pet = data.pets.find(item => item.petId === petId && item.channelId === channelId);
  const disabled = blocked || !!data.directoryError || !channel;
  const reason = delivery && deliveryBlock(data, delivery);
  const expectedUpdatedAt = schedule?.updatedAt;
  const action = schedule?.status === 'scheduled' && expectedUpdatedAt ? 'cancel' : delivery && !reason ? deliveryAction(delivery) : undefined;
  const [confirm, setConfirm] = useState<string>();
  const version = JSON.stringify([action, item?.updatedAt, channelId, petId]);
  const confirming = !!action && confirm === version;
  const control = () => {
    if (!action || disabled || !confirming) return;
    setConfirm(undefined);
    if (action === 'cancel') {
      submit<{ schedule: Schedule }>('/scheduler/control', { action, scheduleId: panel.id, expectedUpdatedAt }, result => {
        if (result.schedule?.scheduleId !== panel.id || result.schedule.status !== 'cancelled') throw new AutomationError(0);
        onSaved('Schedule cancelled.');
      });
    } else {
      submit<{ delivery: Delivery }>('/triggers/control', { action, deliveryId: panel.id }, result => {
        const saved = result.delivery;
        if (!saved?.deliveryId || saved.status !== 'accepted' || unknownOutcome(saved)
          || saved.channelId !== channelId || saved.targetPetId !== petId || saved.triggerId !== delivery?.triggerId
          || (action === 'retry') !== (saved.deliveryId === panel.id)) throw new AutomationError(0);
        onSaved('Delivery admitted. Execution and Channel write still need verification.', undefined, 'Activity');
      });
    }
  };
  if (scope.channelId && channelId && scope.channelId !== channelId) {
    return <p role="alert">This record moved to another Channel. Close and select its current Channel.</p>;
  }
  if (!rule && !item) return <p role="alert">This record is unavailable. Close and refresh the list.</p>;
  return <>
    <dl className="auto-facts">
      <dt>Channel</dt><dd>{channel ? `# ${channel.title} (${channelId})` : channelId ? channelId + ' · unavailable' : 'Unknown · not recorded'}</dd>
      <dt>Pet</dt><dd>{pet ? `${pet.name} (${pet.petId})` : petId || (rule ? 'From event payload' : 'Unknown')}</dd>
    </dl>
    {schedule && <dl className="auto-facts">
      <dt>Schedule ID</dt><dd>{schedule.scheduleId}</dd>
      <dt>Local time</dt><dd>{timeLabel(schedule.runAt)} · {Intl.DateTimeFormat().resolvedOptions().timeZone}</dd>
      <dt>Run once</dt><dd>{utcTime(schedule.runAt)}</dd>
      <dt>Status</dt><dd>{unknownOutcome(schedule) ? 'Outcome unknown' : schedule.status === 'dispatched' ? 'Admitted' : schedule.status}</dd>
    </dl>}
    {delivery && <dl className="auto-facts">
      <dt>Trigger ID</dt><dd>{delivery.triggerId}</dd>
      <dt>Delivery ID</dt><dd>{delivery.deliveryId}</dd>
      <dt>Received</dt><dd>{timeLabel(delivery.occurredAt)}</dd>
      <dt>Idempotency key</dt><dd>{delivery.idempotencyKey}</dd>
    </dl>}
    {rule && ruleDetails(rule)}
    {item?.request && <div className="auto-request">{item.request}</div>}
    {item?.note && <p className="auto-warning">{item.note}</p>}
    {item && (item.receipt || unknownOutcome(item) || !['scheduled', 'cancelled'].includes(item.status)) &&
      <ReceiptDetails item={item} observations={observations} />}
    {reason && <p className="auto-warning">{reason}</p>}
    {data.directoryError && <p role="alert">{data.directoryError}</p>}
    {rule?.managed && (!editableRule(rule) || !data.supportsRuleEditing) && <p>Editing this rule is unavailable on this Host.</p>}
    {schedule?.status === 'scheduled' && (!data.supportsEditing || !schedule.updatedAt) && <p>This Host cannot edit this schedule.</p>}
    {confirming ? <div className="auto-confirm" role="group" aria-label="Confirm action">
      <strong>{action === 'cancel' ? 'Cancel this schedule?' : action === 'retry' ? 'Retry this failed delivery?' : 'Redeliver this accepted request?'}</strong>
      <p>{action === 'cancel' ? 'This cannot be undone.' : action === 'redeliver'
        ? 'The Pet may already have acted. Sending the request again can repeat its effects.'
        : 'This sends the original request to the same Pet in the same Channel.'}</p>
      <div className="auto-actions">
        <button type="button" disabled={pending} onClick={() => setConfirm(undefined)}>Go back</button>
        <button type="button" className="danger" disabled={disabled} onClick={control}>Confirm {action === 'cancel' ? 'cancellation' : action === 'retry' ? 'retry' : 'redelivery'}</button>
      </div>
    </div> : <div className="auto-actions">
      {action && <button type="button" className={action === 'retry' ? '' : 'danger'} disabled={disabled} onClick={() => setConfirm(version)}>
        {action === 'cancel' ? 'Cancel schedule' : action === 'retry' ? <><RotateCcw size={15} />Retry</> : <><Send size={15} />Redeliver</>}
      </button>}
      {schedule && <>
        <button type="button" disabled={disabled} onClick={() => onOpen({ kind: 'editSchedule', schedule, duplicate: true })}>
          <Copy size={15} />Duplicate</button>
        {schedule.status === 'scheduled' && data.supportsEditing && schedule.updatedAt &&
          <button type="button" className="primary" disabled={disabled} onClick={() => onOpen({ kind: 'editSchedule', schedule })}>
            <Pencil size={15} />Edit schedule</button>}
      </>}
      {rule && data.supportsRuleEditing && editableRule(rule) &&
        <button type="button" className="primary" disabled={disabled} onClick={() => onOpen({ kind: 'editRule', rule })}>
          <Pencil size={15} />Edit trigger</button>}
    </div>}
  </>;
}

export function AutomationDialog(props: DialogProps) {
  const { panel, onClose, connected, reload } = props;
  const dialog = useRef<HTMLDialogElement>(null);
  const active = useRef<AbortController | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const [locked, setLocked] = useState(false);
  const [uncertain, setUncertain] = useState(false);
  const title = panel.kind === 'editSchedule' ? panel.duplicate ? 'Duplicate schedule' : panel.schedule ? 'Edit schedule' : 'New schedule'
    : panel.kind === 'editRule' ? panel.rule ? 'Edit trigger' : 'New trigger'
    : panel.kind === 'schedule' ? 'Schedule details' : panel.kind === 'rule' ? 'Trigger details' : 'Delivery details';
  const Icon = panel.kind === 'schedule' || panel.kind === 'editSchedule' ? CalendarClock : Zap;
  useLayoutEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => { active.current?.abort(); element.close(); };
  }, []);
  useEffect(() => {
    dialog.current?.querySelector<HTMLElement>('[data-start]')?.focus();
  }, [title]);
  useEffect(() => {
    if (error) dialog.current?.querySelector('[role="alert"]')?.scrollIntoView({ block: 'nearest' });
  }, [error]);

  const blocked = props.blocked || pending || locked;
  const submit: Actions['submit'] = async (path, body, accept, { mode, onConflict } = {}) => {
    if (blocked || active.current || !connected) return;
    const controller = new AbortController();
    active.current = controller;
    setPending(true);
    setError('');
    try {
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(30_000)]);
      const result = await request<Parameters<typeof accept>[0]>(props.connection, path, signal, body);
      if (!controller.signal.aborted) accept(result);
    } catch (reason) {
      if (controller.signal.aborted) return;
      const status = reason instanceof AutomationError ? reason.status : 0;
      if (status === 409 && onConflict) {
        onConflict();
        reload();
        return;
      }
      const unknown = mode !== 'preview' && (!status || status >= 500);
      const reusable = unknown && mode === 'keyed';
      setUncertain(reusable);
      setLocked((unknown && !reusable) || [401, 403, 409, 422].includes(status));
      setError(errorText(reason) + (unknown ? ' Outcome unknown. Check recent records before continuing.' : ''));
      if (status === 409 || status === 422 || unknown) reload();
    } finally {
      if (!controller.signal.aborted) {
        active.current = null;
        setPending(false);
      }
    }
  };
  const actions = { ...props, blocked, pending, submit, uncertain };
  return <dialog className="auto-dialog" ref={dialog} aria-labelledby="auto-dialog-title"
    onCancel={event => { event.preventDefault(); if (!active.current) onClose(); }}>
    <div className="auto-dialog-head">
      <Icon size={19} aria-hidden /><h2 id="auto-dialog-title" tabIndex={-1} data-start>{title}</h2>
      <button type="button" className="quiet" aria-label="Close" disabled={pending} onClick={onClose}><X size={18} /></button>
    </div>
    <div className="auto-body">
      {!connected && <p role="alert" className="auto-warning">Connection interrupted. Current status unknown. Changes disabled.</p>}
      {error && <p role="alert" className="auto-warning">{error}</p>}
      {panel.kind === 'editSchedule' || panel.kind === 'editRule'
        ? <AutomationEditor {...actions} panel={panel} /> : <Detail {...actions} panel={panel} />}
      {pending && <p role="status">Waiting for Studio…</p>}
    </div>
  </dialog>;
}
