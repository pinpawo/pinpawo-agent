import { useEffect, useRef, useState, type ReactNode } from 'react';
import {
  Activity, ArrowLeft, CalendarClock, ChevronRight, Clock3, Hash, History, ListFilter, Plus, RefreshCw,
  Zap, type LucideIcon,
} from 'lucide-react';
import { loadSnapshot, type Connection } from './api';
import { AutomationDialog, type Panel } from './AutomationDialog';
import type { Observations } from './evidence';
import {
  inChannel, instruction, ruleSource, timeLabel, unknownOutcome,
  type Delivery, type HistoryEvent, type Rule, type Schedule, type Scope, type Snapshot,
} from './model';

const tabs = ['Overview', 'Schedules', 'Triggers', 'Activity'] as const;
type Tab = typeof tabs[number];
type Props = Connection & Observations & {
  version: number; connected: boolean; initialScope: Scope; initialTab: Tab; onBack: () => void;
};

function Group({ title, icon: Icon, children, total, showAll, empty }: {
  title: string; icon: LucideIcon; children: ReactNode; total: number;
  showAll?: () => void; empty: string;
}) {
  return <section className="auto-group" aria-label={title}>
    <div className="auto-section-title">
      <Icon size={17} aria-hidden /><h2>{title}</h2><span>{total}</span>
      {showAll && total > 0 && <button type="button" className="quiet" onClick={showAll}
        aria-label={'View all ' + title.toLowerCase()}>View all <ChevronRight size={14} /></button>}
    </div>
    {total ? children : <p className="auto-empty">{empty}</p>}
  </section>;
}

function Row({ title, description, recordId, meta, status, onClick }: {
  title: string; description: string; recordId?: string; meta: ReactNode; status: string; onClick?: () => void;
}) {
  const contents = <>
    <span className="auto-text">
      <strong title={title}>{title}</strong>
      <span title={recordId ? description + ' · ' + recordId : description}>{description}</span>
    </span>
    <span className="auto-meta" title={typeof meta === 'string' ? meta : undefined}>{meta}</span>
    <span className="auto-state" data-state={status}>{status}</span>
    {onClick && <ChevronRight size={15} aria-hidden />}
  </>;
  return onClick
    ? <button className="auto-row" type="button" onClick={onClick}>{contents}</button>
    : <div className="auto-row">{contents}</div>;
}

function RowTime({ label, value }: { label: 'Scheduled for' | 'Updated' | 'Received'; value: string }) {
  if (!Number.isFinite(Date.parse(value))) return <>Time unknown</>;
  return <span className="auto-time">
    <span>{label}</span>
    <time dateTime={value}>{timeLabel(value)}</time>
  </span>;
}

function activityTime(item: Schedule | Delivery) {
  // A planned run is never evidence of when a schedule changed.
  return item.updatedAt || ('deliveryId' in item ? item.occurredAt : '');
}

function channelLabels(channels: Snapshot['channels']) {
  const counts = new Map([['all channels', 1]]);
  for (const channel of channels) {
    const name = channel.title.trim().toLowerCase();
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  return new Map(channels.map(({ channelId, title }) => {
    const name = title.trim();
    const label = counts.get(name.toLowerCase()) === 1 ? name : `${name} (${channelId})`;
    return [channelId, name ? label : channelId];
  }));
}

function deliveryLabel({ idempotencyKey: key, deliveryId }: Delivery) {
  if (!key) return 'Trigger delivery';
  if (key.endsWith(':redelivery:' + deliveryId)) return 'Manual redelivery';
  if (key.startsWith('studio:channel:channel.message.created:')) return 'Channel message';
  if (key.startsWith('studio:scheduler:schedule.fired:')) return 'Scheduled request admitted';
  if (key.startsWith('studio:scheduler:schedule.failed:')) return 'Schedule admission failed';
  if (key.startsWith('studio:')) return 'Studio event';
  // Keep short external references readable. The full key is always in delivery details.
  return key.length <= 24 && !key.includes(':') ? key : 'Trigger delivery';
}

function outcome(row: Delivery | Schedule) {
  if (unknownOutcome(row)) return 'Unknown';
  if (row.status === 'accepted' || row.status === 'dispatched') return 'Admitted';
  return row.status.slice(0, 1).toUpperCase() + row.status.slice(1);
}

function Lists({ data, channels, tab, go, open }: {
  data: Snapshot; channels: Map<string, string>; tab: Tab; go: (tab: Tab) => void; open: (panel: Panel) => void;
}) {
  const [filter, setFilter] = useState('Recent activity');
  const { schedules, triggers, deliveries } = data;
  const overview = tab === 'Overview';
  const limit = <T,>(items: T[], count = 3) => overview ? items.slice(0, count) : items;
  const target = (channelId?: string, petId?: string) => {
    const name = data.pets.find(pet => pet.petId === petId && pet.channelId === channelId)?.name;
    const duplicate = name && data.pets.some(pet => pet.channelId === channelId && pet.petId !== petId && pet.name === name);
    const pet = duplicate ? `${name} (${petId})` : name || petId || 'Target unknown';
    return [pet, channelId ? '# ' + (channels.get(channelId) ?? channelId) : 'Channel unknown'].join(' · ');
  };
  const scheduleRow = (schedule: Schedule, view: 'Schedules' | 'Activity') => <Row key={'s-' + schedule.scheduleId} title={schedule.request}
    description={target(schedule.channelId, schedule.petId)} status={outcome(schedule)}
    meta={view === 'Schedules' ? <RowTime label="Scheduled for" value={schedule.runAt} />
      : <RowTime label="Updated" value={activityTime(schedule)} />}
    onClick={() => open({ kind: 'schedule', id: schedule.scheduleId })} />;
  const triggerRow = (rule: Rule) => <Row key={rule.triggerId} title={rule.triggerId}
    description={ruleSource(rule) + ' · ' + instruction(rule)}
    meta={target(rule.channelId, rule.target.kind === 'pet' ? rule.target.petId : rule.target.path)}
    status={!rule.managed ? 'Managed by config' : rule.enabled ? 'Enabled' : 'Paused'}
    onClick={() => open({ kind: 'rule', id: rule.triggerId })} />;
  const deliveryRow = (delivery: Delivery) => <Row key={'d-' + delivery.deliveryId} title={delivery.triggerId}
    description={target(delivery.channelId, delivery.targetPetId) + ' · ' + deliveryLabel(delivery)}
    meta={<RowTime label={delivery.updatedAt ? 'Updated' : 'Received'} value={activityTime(delivery)} />}
    status={outcome(delivery)}
    onClick={() => open({ kind: 'delivery', id: delivery.deliveryId })} />;
  const events = [...data.schedulerEvents, ...data.triggerEvents].sort((a, b) =>
    Date.parse(b.occurredAt) - Date.parse(a.occurredAt) || b.sequence - a.sequence);
  const historyRow = (event: HistoryEvent) => {
    const schedule = schedules.find(item => item.scheduleId === event.scheduleId);
    const delivery = deliveries.find(item => item.deliveryId === event.deliveryId);
    const subject = event.scheduleId ? 'Schedule' : event.deliveryId ? 'Delivery' : 'Trigger';
    const label = event.eventType === 'dispatched' || event.eventType === 'accepted' ? 'admitted' : event.eventType;
    const title = [subject + ' ' + label, schedule?.request ?? event.triggerId].filter(Boolean).join(' · ');
    const description = event.note || (delivery ? target(delivery.channelId, delivery.targetPetId)
      : schedule ? 'Current target · ' + target(schedule.channelId, schedule.petId) : 'Record unavailable');
    return <Row key={subject + event.sequence} title={title} description={description} recordId={event.deliveryId ?? event.scheduleId}
      meta={timeLabel(event.occurredAt)} status={'#' + event.sequence}
      onClick={schedule ? () => open({ kind: 'schedule', id: schedule.scheduleId })
        : delivery ? () => open({ kind: 'delivery', id: delivery.deliveryId }) : undefined} />;
  };
  const upcoming = schedules.filter(item => item.status === 'scheduled').sort((a, b) => Date.parse(a.runAt) - Date.parse(b.runAt));
  const past = schedules.filter(item => item.status !== 'scheduled').sort((a, b) => Date.parse(b.runAt) - Date.parse(a.runAt));
  const all = [...upcoming, ...past];
  const history = !overview && filter === 'Event history';
  const onlyDeliveries = !overview && filter === 'Trigger deliveries';
  const activity = (onlyDeliveries ? [...deliveries] : [...past, ...deliveries])
    .sort((a, b) => (Date.parse(activityTime(b)) || 0) - (Date.parse(activityTime(a)) || 0));
  return <>
    {(overview || tab === 'Schedules') && !data.schedulerError &&
      <Group title="Schedules" icon={CalendarClock} total={all.length} showAll={overview ? () => go('Schedules') : undefined}
        empty="No schedules yet. Choose a time to send a one-time request to a Pet.">
        {limit(all).map(item => scheduleRow(item, 'Schedules'))}
      </Group>}
    {(overview || tab === 'Triggers') && !data.triggerError &&
      <Group title="Triggers" icon={Zap} total={triggers.length} showAll={overview ? () => go('Triggers') : undefined}
        empty="No triggers yet. Give a Pet an instruction when a Channel event occurs.">
        {limit(triggers).map(triggerRow)}
      </Group>}
    {tab === 'Activity' && <div className="auto-filters"><ListFilter size={16} aria-hidden />
      <select aria-label="Activity filter" value={filter} onChange={event => setFilter(event.target.value)}>
        <option>Recent activity</option><option>Trigger deliveries</option><option>Event history</option>
      </select>
      {history && <span>Up to 200 recent events per Plugin, filtered by Channel.</span>}
    </div>}
    {(overview || tab === 'Activity') && <Group title={overview ? 'Recent activity' : filter} icon={history ? History : Activity}
      total={history ? events.length : activity.length} showAll={overview ? () => go('Activity') : undefined}
      empty={history ? 'No recent events in this view.' : 'Schedule attempts and trigger deliveries will appear here.'}>
      {history ? events.map(historyRow) : limit(activity, 5).map(item => 'scheduleId' in item ? scheduleRow(item, 'Activity') : deliveryRow(item))}
    </Group>}
  </>;
}

export function Automations({ url, headers, connected, version, initialScope, initialTab, onBack, dispatches, messages }: Props) {
  const [tab, setTab] = useState<Tab>(initialTab);
  const [scope, setScope] = useState(initialScope);
  const [panel, setPanel] = useState<Panel>();
  const [notice, setNotice] = useState('');
  const [refresh, setRefresh] = useState(0);
  const [snapshot, setSnapshot] = useState<{ data: Snapshot; generation: string }>();
  const title = useRef<HTMLHeadingElement>(null);
  const generation = version + '/' + refresh;
  const data = snapshot?.data;
  const updating = !connected || snapshot?.generation !== generation;
  const reload = () => setRefresh(value => value + 1);
  useEffect(() => { title.current?.focus(); }, []);
  useEffect(() => {
    if (!connected) {
      setSnapshot(last => last && { ...last, generation: '' });
      return;
    }
    const abort = new AbortController();
    const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(30_000)]);
    void loadSnapshot({ url, headers }, signal).then(value => {
      if (!abort.signal.aborted) setSnapshot({ data: value, generation });
    });
    return () => abort.abort();
  }, [url, headers, connected, generation]);

  const channels = channelLabels(data?.channels ?? []);
  const missing = data && !!scope.channelId && !channels.has(scope.channelId);
  const blocked = updating || !!missing || !!data?.directoryError || !data?.channels.length;
  const changeTab = (next: Tab) => {
    setTab(next);
    setNotice('');
    title.current?.scrollIntoView({ block: 'nearest' });
  };
  const open = (next: Panel) => { setNotice(''); setPanel(next); };
  return <section className="automations" aria-label="Automations">
    <div className="auto-toolbar">
      <button type="button" className="quiet" aria-label="Back to Channel" onClick={onBack}><ArrowLeft size={16} /> Channel</button>
      <div className="auto-scope"><Hash size={15} aria-hidden />
        <select aria-label="Filter by Channel" title={scope.channelId || undefined} value={scope.channelId} disabled={!data}
          onChange={event => { setScope({ channelId: event.target.value }); setNotice(''); }}>
          <option value="">All Channels</option>
          {(!data || missing) && scope.channelId && <option disabled value={scope.channelId}>{scope.channelId}</option>}
          {Array.from(channels, ([id, label]) => <option key={id} value={id} title={id}>{label}</option>)}
        </select>
      </div>
      <button type="button" className="quiet" title="Refresh" aria-label="Refresh automations" disabled={updating}
        onClick={() => { setNotice(''); reload(); }}><RefreshCw size={16} /></button>
    </div>
    <div className="auto-header">
      <div className="auto-heading">
        <h1 ref={title} tabIndex={-1}>Automations</h1>
        <span className="auto-zone"><Clock3 size={13} aria-hidden />{Intl.DateTimeFormat().resolvedOptions().timeZone}</span>
      </div>
      <div className="auto-actions">
        <button type="button" disabled={blocked || !data?.supportsRuleEditing} onClick={() => open({ kind: 'editRule' })}>
          <Zap size={15} />New trigger</button>
        <button type="button" className="primary" disabled={blocked || !!data?.schedulerError} onClick={() => open({ kind: 'editSchedule' })}>
          <Plus size={16} />New schedule</button>
      </div>
    </div>
    <nav className="auto-tabs" aria-label="Automation views">
      {tabs.map(name => <button type="button" key={name} aria-current={tab === name ? 'page' : undefined}
        onClick={() => changeTab(name)}>{name}</button>)}
    </nav>
    {connected && updating && data && <p role="status">Refreshing automations…</p>}
    {notice && <p className="auto-note" role="status">{notice}</p>}
    {!connected && <p className="auto-warning" role="alert">Disconnected. Current status and permission are unknown. Changes are disabled.</p>}
    {!data && connected && <p role="status">Loading automations…</p>}
    {data && <>
      {data.directoryError ? <p className="auto-warning" role="alert">Channel or Pet availability unknown. {data.directoryError}</p>
        : missing ? <p className="auto-warning" role="alert">This Channel is unavailable. Select another Channel to continue.</p>
        : !data.channels.length ? <p className="auto-warning">Create a Channel and add a Pet to get started.</p>
        : null}
      {data.schedulerError ? <p className="auto-warning" role="alert">Scheduler unavailable. {data.schedulerError}</p>
        : !data.supportsEditing && tab !== 'Triggers' && <p>This Host supports creating and cancelling schedules only.</p>}
      {data.triggerError ? <p className="auto-warning" role="alert">Triggers unavailable. {data.triggerError}</p>
        : !data.supportsRuleEditing && tab !== 'Schedules' && <p>This Host does not support creating or editing trigger rules.</p>}
      {tab === 'Activity' && [data.schedulerHistoryError, data.triggerHistoryError].map((error, index) => error &&
        <p key={index} className="auto-warning" role="alert">{index ? 'Trigger' : 'Scheduler'} history unavailable. {error}</p>)}
      {tab === 'Activity' && !!scope.channelId && data.deliveries.some(item => !item.channelId) &&
        <p>Deliveries without a recorded Channel are available under All Channels.</p>}
      <Lists data={inChannel(data, scope.channelId)} channels={channels} tab={tab} go={changeTab} open={open} />
      {panel && <AutomationDialog connection={{ url, headers }} panel={panel} scope={scope} data={data}
        blocked={updating} connected={connected} observations={{ dispatches, messages }}
        onClose={() => setPanel(undefined)} onOpen={open} reload={reload}
        onSaved={(message, channelId, view) => {
          setPanel(undefined);
          if (channelId && channelId !== scope.channelId) setScope({ channelId });
          if (view) setTab(view);
          setNotice(message);
          reload();
        }} />}
    </>}
  </section>;
}
