import React, { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import type { DispatchRecord } from './dispatchActivity';
import { Ellipsis, ArrowLeft } from 'lucide-react';
import { ChannelManagement } from './ChannelManagement';
import { ChannelTimeline } from './ChannelConversation';
import { useChannelBreakpoint, useChannelDialogFocus } from './channelFocus';
import { ChannelDispatchQueues } from './ChannelDispatchQueues';
import { ChannelMessageInput, type ChannelMessageInputHandle } from './ChannelMessageInput';
import { PetSessionView } from './PetSessionView';
import type { PetSessionTarget } from './petSession';
import {
  channelManagementId, channelManagementHref, channelSettingsPatch, channelInactivePets, channelMemberRemovalInput, channelPetCreateInput, channelMessageIdentity, channelMessageInput, channelMessageSummary, channelPetIdentity,
  channelPetSession, channelReplyRecipientId, channelWindowAfterEarlier, channelWindowAfterLater, mergeChannelMessages,
  readChannelContext, readChannelLater, readChannelPages, type ChannelWindow,
  type ChannelPetDefinition, type ChannelPetRecord, type ChannelContext, type ChannelMember, type ChannelMessage, type ChannelRow, type ChannelSession, type DispatchQueue,
} from './channelData';

type Props = {
  url: string; token: string; connected: boolean; refreshVersion: number;
  /** A client key or JWT: no dispatch queues or Pet sessions, which are the local token's. */
  clientMode?: boolean;
  /** Open the local project's existing Wiki; not available to Channel-only clients. */
  onOpenKnowledge?: () => void;
  onPetsChanged?: () => void;
  active?: boolean;
  pets: { petId: string; name: string }[];
  petsReady?: boolean;
  /** Live execution failures, distinct from admission and saving a reply. */
  dispatches?: DispatchRecord[];
  /** Pet replies the Host could not save into a Channel. */
  failures?: { channelId: string; petId?: string; error: string }[];
};
type OpenChannel = Omit<ChannelContext, 'messages' | 'nextAfter' | 'hasMore' | 'nextBefore' | 'hasEarlier'>;

export function ChannelDispatchFailures({ channelId, dispatches, pets, petsReady }: {
  channelId: string; dispatches: DispatchRecord[]; pets: { petId: string; name: string }[]; petsReady: boolean;
}) {
  return <>{dispatches.filter(item => item.state === 'failed' && item.scope?.namespace === 'channel'
    && item.scope.id === channelId).map(item => <p className="channel-record-error" role="alert" key={item.invocationId}>
      {channelPetIdentity(item.petId, pets, petsReady).name} execution failed: {item.error ?? 'Unknown error'}
    </p>)}</>;
}

export function ChannelPanel({ url, token, connected, refreshVersion, active = true, pets, petsReady = true, dispatches = [], failures = [], clientMode = false, onOpenKnowledge, onPetsChanged }: Props) {
  const [channels, setChannels] = useState<ChannelRow[]>([]);
  const [route, setRoute] = useState(() => typeof window === 'undefined' ? '' : window.location.hash);
  const managementId = channelManagementId(route);
  const listOnly = route === '#channels';
  const inManagement = Boolean(managementId);
  const [selected, setSelected] = useState(managementId);
  const navigate = (hash: string, replace = false, fromConversation = false) => {
    const href = `${window.location.pathname}${window.location.search}${hash}`;
    window.history[replace ? 'replaceState' : 'pushState']({ channelManagementFromConversation: fromConversation }, '', href);
    setRoute(hash);
  };
  const backToChannel = () => {
    if (window.history.state?.channelManagementFromConversation) window.history.back();
    else navigate('', true);
  };
  useEffect(() => {
    const sync = () => setRoute(window.location.hash);
    window.addEventListener('popstate', sync);
    window.addEventListener('hashchange', sync);
    return () => { window.removeEventListener('popstate', sync); window.removeEventListener('hashchange', sync); };
  }, []);
  const [context, setContext] = useState<OpenChannel | null>(null);
  const [messages, setMessages] = useState<ChannelMessage[]>([]);
  const [sessions, setSessions] = useState<ChannelSession[]>([]);
  const [unavailable, setUnavailable] = useState(false);
  const [error, setError] = useState('');
  const [memberError, setMemberError] = useState('');
  const [loading, setLoading] = useState(false);
  const [creating, setCreating] = useState(false);
  const [pending, setPending] = useState(false);
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [createPrompt, setCreatePrompt] = useState('');
  const [createWorkdir, setCreateWorkdir] = useState('');
  const [settingsStatus, setSettingsStatus] = useState('');
  const [settingsError, setSettingsError] = useState('');
  const [dissolveConfirm, setDissolveConfirm] = useState('');
  const [dissolveFeedback, setDissolveFeedback] = useState<{ channelId: string; text: string } | null>(null);
  const [checkingDissolutionFor, setCheckingDissolutionFor] = useState('');
  const dissolveChecking = checkingDissolutionFor === managementId;
  const [channelNotice, setChannelNotice] = useState('');
  const [channelsLoaded, setChannelsLoaded] = useState(false);
  const channelListGeneration = useRef(0);
  const [definitions, setDefinitions] = useState<ChannelPetDefinition[]>([]);
  const [definitionError, setDefinitionError] = useState('');
  const [petRecords, setPetRecords] = useState<ChannelPetRecord[]>([]);
  const [petRecordsError, setPetRecordsError] = useState('');
  const [lifecycleStatus, setLifecycleStatus] = useState('');
  const [body, setBody] = useState('');
  const [joiningPet, setJoiningPet] = useState('');
  const [petResponsibility, setPetResponsibility] = useState('');
  const [joiningHuman, setJoiningHuman] = useState('');
  const [queues, setQueues] = useState<DispatchQueue[]>([]);
  const [queueError, setQueueError] = useState('');
  const [reply, setReply] = useState<ChannelMessage | undefined>();
  const [localVersion, setLocalVersion] = useState(0);
  const [sessionView, setSessionView] = useState<PetSessionTarget | null>(null);
  const [held, setHeld] = useState<ChannelWindow | null>(null);
  const heldRef = useRef<ChannelWindow | null>(null);
  const windows = useRef(0);
  const updateHeld = (next: ChannelWindow | null) => { heldRef.current = next; setHeld(next); };
  const [loadingEarlier, setLoadingEarlier] = useState(false);
  const submitting = useRef(false);
  const composer = useRef<ChannelMessageInputHandle>(null);
  const composerForm = useRef<HTMLFormElement>(null);
  const timeline = useRef<HTMLDivElement>(null);
  const navigation = useRef<HTMLElement>(null);
  const activity = useRef<HTMLElement>(null);
  const createDialog = useRef<HTMLFormElement>(null);
  const dissolveDialog = useRef<HTMLElement>(null);
  const managementPage = useRef<HTMLElement>(null);
  const options = useRef<HTMLDetailsElement>(null);
  const followLatest = useRef(true);
  const viewerPosition = useRef<{ top: number; follow: boolean } | null>(null);
  const focusComposer = useRef(false);
  const [atLatest, setAtLatest] = useState(true);
  const [navigationOpen, setNavigationOpen] = useState(false);
  const [activityOpen, setActivityOpen] = useState(() => typeof window === 'undefined' || window.innerWidth > 1100);
  const [highlightedMessage, setHighlightedMessage] = useState('');
  const navigationDrawer = useChannelBreakpoint('(max-width: 700px)');
  const activityDrawer = useChannelBreakpoint('(max-width: 1100px)');
  const navigationModal = !inManagement && navigationDrawer && navigationOpen;
  const activityModal = !inManagement && activityDrawer && activityOpen;
  const confirmOpen = active && inManagement && dissolveConfirm === managementId
    && context?.channel.channelId === managementId && context.canDissolve === true;
  useChannelDialogFocus(confirmOpen, dissolveDialog, () => { if (!submitting.current) setDissolveConfirm(''); });
  useEffect(() => {
    if (inManagement && active) managementPage.current?.focus();
    else if (active && listOnly) navigation.current?.focus();
    else if (active && options.current && document.activeElement === document.body) options.current.querySelector('summary')?.focus();
  }, [inManagement, active, listOnly]);
  useChannelDialogFocus(navigationModal, navigation, () => setNavigationOpen(false));
  useChannelDialogFocus(activityModal, activity, () => setActivityOpen(false));
  useChannelDialogFocus(creating, createDialog, () => { if (!submitting.current) setCreating(false); });
  useEffect(() => { if (activityDrawer) setActivityOpen(false); }, [activityDrawer]);
  useEffect(() => { if (!navigationDrawer) setNavigationOpen(false); }, [navigationDrawer]);
  const lifetime = useRef(new AbortController());
  useEffect(() => {
    lifetime.current = new AbortController();
    return () => { lifetime.current.abort(); };
  }, []);
  const read = useCallback(async (path: string, signal: AbortSignal = lifetime.current.signal) => {
    const response = await fetch(`${url}${path}`, { headers: { Authorization: `Bearer ${token}` }, cache: 'no-store', signal });
    const value = await response.json().catch(() => null);
    if (response.status === 404 && path.startsWith('/channels?')) throw new Error('Channel Plugin unavailable (404).');
    if (!response.ok) throw new Error(value?.error ?? `${path} failed (${response.status}).`);
    return value;
  }, [url, token]);
  const refresh = () => setLocalVersion(value => value + 1);

  useEffect(() => {
    setDefinitions([]); setDefinitionError('');
    if (!connected || clientMode) return;
    const abort = new AbortController();
    void read('/pet-definitions', abort.signal).then(value => {
      if (!abort.signal.aborted) setDefinitions(value.definitions ?? []);
    }).catch(reason => { if (!abort.signal.aborted) setDefinitionError(String(reason)); });
    return () => abort.abort();
  }, [connected, clientMode, read]);

  useEffect(() => {
    if (!connected || clientMode) { setPetRecords([]); setPetRecordsError(''); return; }
    const abort = new AbortController();
    void read('/pets/records', abort.signal).then(value => {
      if (!Array.isArray(value.pets)) throw new Error('Invalid Pet records response.');
      if (!abort.signal.aborted) { setPetRecords(value.pets); setPetRecordsError(''); }
    }).catch(reason => { if (!abort.signal.aborted) setPetRecordsError(String(reason)); });
    return () => abort.abort();
  }, [connected, clientMode, refreshVersion, localVersion, read]);

  useEffect(() => {
    setSessionView(current => current && petRecords.some(pet => pet.petId === current.petId && (pet.closedAt || pet.removedAt)) ? null : current);
  }, [petRecords]);

  useEffect(() => {
    if (!connected || !active || clientMode) return;
    const abort = new AbortController();
    const load = async () => {
      try {
        const value = await read('/dispatch/queues', abort.signal) as { queues: DispatchQueue[] };
        if (!Array.isArray(value.queues)) throw new Error('Invalid dispatch queue response.');
        if (!abort.signal.aborted) { setQueues(value.queues); setQueueError(''); }
      } catch (reason) { if (!abort.signal.aborted) setQueueError(String(reason)); }
    };
    void load();
    const timer = setInterval(() => { void load(); }, 1500);
    return () => { abort.abort(); clearInterval(timer); };
  }, [connected, active, clientMode, refreshVersion, localVersion, read]);

  useEffect(() => {
    if (!connected) return;
    const abort = new AbortController();
    const generation = ++channelListGeneration.current;
    void readChannelPages<ChannelRow>(path => read(path, abort.signal), '/channels', 'channels')
      .then(values => {
        if (abort.signal.aborted || generation !== channelListGeneration.current) return;
        setChannels(values); setUnavailable(false); setChannelsLoaded(true);
        setSelected(current => managementId || (listOnly ? '' : values.some(item => item.channelId === current) ? current : values[0]?.channelId ?? ''));
      }).catch(reason => {
        if (abort.signal.aborted) return;
        if (String(reason).includes('(404)')) setUnavailable(true);
        else setError(String(reason));
      });
    return () => abort.abort();
  }, [connected, refreshVersion, localVersion, read, managementId, listOnly]);

  // Opening a Channel reads its newest page; every later refresh reads only what came after the newest message held.
  useEffect(() => {
    if (!connected || !selected || (managementId && managementId !== selected) || listOnly) { setLoading(false); return; }
    const abort = new AbortController();
    setLoading(true);
    const request = (path: string) => read(path, abort.signal);
    const holding = heldRef.current?.channelId === selected ? heldRef.current : null;
    void Promise.all([
      holding ? readChannelLater(request, selected, holding.nextAfter) : readChannelContext(request, selected),
      request(`/channels/sessions?channelId=${encodeURIComponent(selected)}`) as Promise<{ sessions: ChannelSession[] }>,
    ]).then(([next, bindings]) => {
      if (abort.signal.aborted) return;
      // An older page may have landed meanwhile: move only the newer edge of the window this read was for.
      const nextWindow = holding ? channelWindowAfterLater(heldRef.current, holding, next.nextAfter)
        : { channelId: selected, window: ++windows.current, nextAfter: next.nextAfter, nextBefore: next.nextBefore, hasEarlier: next.hasEarlier };
      if (!nextWindow) return;
      setContext({ channel: next.channel, members: next.members, viewerParticipantId: next.viewerParticipantId, working: next.working ?? [], canDissolve: next.canDissolve });
      setMessages(current => holding ? mergeChannelMessages(current, next.messages) : next.messages);
      updateHeld(nextWindow);
      setSessions(Array.isArray(bindings.sessions) ? bindings.sessions : []);
    }).catch(reason => { if (!abort.signal.aborted) setError(String(reason)); })
      .finally(() => { if (!abort.signal.aborted) setLoading(false); });
    return () => abort.abort();
  }, [selected, connected, refreshVersion, localVersion, read, managementId, listOnly]);

  // Older messages are read one page at a time; the reader keeps its place.
  const loadEarlier = async () => {
    const holding = heldRef.current;
    if (!holding?.hasEarlier || loadingEarlier) return;
    const element = timeline.current;
    const fromBottom = element ? element.scrollHeight - element.scrollTop : 0;
    setLoadingEarlier(true);
    try {
      const page = await readChannelContext(path => read(path), holding.channelId, holding.nextBefore);
      // A page read for a window that was since reopened or refreshed would leave a gap: drop it.
      const nextWindow = channelWindowAfterEarlier(heldRef.current, holding, page);
      if (!nextWindow) return;
      setMessages(messages => mergeChannelMessages(page.messages, messages));
      updateHeld(nextWindow);
      requestAnimationFrame(() => { if (element) element.scrollTop = element.scrollHeight - fromBottom; });
    } catch (reason) {
      if (!lifetime.current.signal.aborted) setError(String(reason));
    } finally {
      if (!lifetime.current.signal.aborted) setLoadingEarlier(false);
    }
  };

  const resetChannel = (id: string) => {
    setSelected(id); setContext(null); setMessages([]); setSessions([]); updateHeld(null); setSessionView(null);
    setReply(undefined); setBody(''); composer.current?.reset(); setError(''); setMemberError(''); setLifecycleStatus('');
    setJoiningHuman(''); setPetResponsibility(''); setSettingsError(''); setSettingsStatus('');
    setDissolveConfirm(''); setDissolveFeedback(null); setHighlightedMessage(''); setNavigationOpen(false);
    followLatest.current = true; setAtLatest(true);
  };
  useEffect(() => {
    if (managementId && selected !== managementId) resetChannel(managementId);
    if (listOnly && selected) resetChannel('');
  }, [managementId, listOnly, selected]);

  const selectChannel = (id: string) => {
    if (submitting.current) return;
    // The loader only reruns when the selection changes, so the open Channel keeps its view.
    if (id === selected) { setNavigationOpen(false); return; }
    if (listOnly) navigate('', true);
    setChannelNotice('');
    resetChannel(id);
  };
  const post = async (path: string, value: unknown) => {
    const response = await fetch(`${url}${path}`, { method: 'POST', signal: lifetime.current.signal,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(value) });
    const result = await response.json().catch(() => null);
    if (!response.ok) throw new Error(result?.error ?? `Request failed (${response.status}).`);
    return result;
  };
  const submit = async (work: () => Promise<void>, fail: (message: string) => void = message => setError(`${message} Check the timeline before submitting again.`)) => {
    if (submitting.current || !connected) return false;
    submitting.current = true; setPending(true); setError(''); setMemberError('');
    try { await work(); return true; }
    catch (reason) { if (!lifetime.current.signal.aborted) fail(reason instanceof Error ? reason.message : String(reason)); return false; }
    finally {
      submitting.current = false;
      if (!lifetime.current.signal.aborted) { setPending(false); refresh(); }
    }
  };
  const create = (event: FormEvent) => {
    event.preventDefault();
    void submit(async () => {
      const value = await post('/channels', {
        title: title.trim(), ...(description.trim() ? { description: description.trim() } : {}),
        ...(!clientMode && createPrompt.trim() ? { prompt: createPrompt.trim() } : {}),
        ...(!clientMode && createWorkdir.trim() ? { workdir: createWorkdir } : {}), pets: [],
      }) as { channel: ChannelRow; members: ChannelMember[] };
      if (listOnly) navigate('', true);
      setChannelNotice('');
      setChannels(current => [...current, value.channel]); setSelected(value.channel.channelId);
      setContext(null); setMessages([]); setSessions([]); updateHeld(null); setReply(undefined); setBody('');
      followLatest.current = true; focusComposer.current = true; setAtLatest(true);
      setHighlightedMessage(''); setNavigationOpen(false);
      setCreating(false); setTitle(''); setDescription(''); setCreatePrompt(''); setCreateWorkdir(''); setActivityOpen(true);
      setSettingsError(''); setSettingsStatus('');
    });
  };
  const send = (event: FormEvent) => {
    event.preventDefault();
    void submit(async () => {
      followLatest.current = true;
      await post('/channels/messages', channelMessageInput(selected, '', body, reply));
      setBody(''); setReply(undefined); composer.current?.reset();
    });
  };
  const saveSettings = async (patch: ReturnType<typeof channelSettingsPatch>) => {
    const channelId = managementId;
    setSettingsError(''); setSettingsStatus('');
    return submit(async () => {
      const channel = await post('/channels/update', { channelId, ...patch }) as ChannelRow;
      setChannels(current => current.map(item => item.channelId === channelId ? channel : item));
      setContext(current => current?.channel.channelId === channelId ? { ...current, channel } : current);
      setSettingsStatus('Channel settings saved.');
      onPetsChanged?.();
    }, setSettingsError);
  };

  const finishDissolve = (channelId: string, notice: string) => {
    channelListGeneration.current++;
    setChannels(current => current.filter(item => item.channelId !== channelId));
    if (channelManagementId(window.location.hash) === channelId) {
      setChannelNotice(notice);
      resetChannel('');
      navigate('#channels', true);
    }
    onPetsChanged?.();
    refresh();
  };

  // A failed or lost response cannot establish that the operation did not commit.
  // Reconcile with the authenticated Channel list; a missing route is not evidence of removal.
  const checkDissolve = async (channelId: string, reason: string) => {
    setCheckingDissolutionFor(channelId);
    try {
      const visible = await readChannelPages<ChannelRow>(read, '/channels', 'channels');
      if (lifetime.current.signal.aborted) return;
      if (!visible.some(item => item.channelId === channelId)) {
        finishDissolve(channelId, 'The Channel is no longer available on this Host.');
        return;
      }
      setDissolveFeedback({ channelId, text: `Dissolution not confirmed. The Channel is still listed. ${reason}` });
    } catch {
      if (!lifetime.current.signal.aborted) setDissolveFeedback({ channelId, text: `Dissolution not confirmed and the Channel list could not be refreshed. ${reason}` });
    } finally {
      if (!lifetime.current.signal.aborted) setCheckingDissolutionFor('');
    }
  };

  const dissolve = () => {
    const channelId = managementId;
    if (!channelId || dissolveConfirm !== channelId || context?.channel.channelId !== channelId
      || context.canDissolve !== true || submitting.current || !connected) return;
    setDissolveConfirm(''); setDissolveFeedback(null);
    void submit(async () => {
      let reason: string;
      const timeout = AbortSignal.timeout(45_000);
      try {
        const response = await fetch(`${url}/channels/dissolve`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          signal: AbortSignal.any([lifetime.current.signal, timeout]),
          body: JSON.stringify({ channelId, confirm: true }),
        });
        const result = await response.json().catch(() => null);
        if (response.ok && result?.dissolved === true) {
          if (!lifetime.current.signal.aborted) finishDissolve(channelId, 'Channel dissolved. Chat history was deleted.');
          return;
        }
        reason = typeof result?.error === 'string' ? result.error : `The Host did not confirm dissolution (${response.status}).`;
      } catch (failure) {
        reason = timeout.aborted ? 'The request timed out.' : String(failure);
      }
      if (!lifetime.current.signal.aborted) await checkDissolve(channelId, reason);
    });
  };

  const manageMember = (path: string, member: { kind: string; id: string }, done?: () => void) => {
    void submit(async () => {
      await post(path, { channelId: selected, kind: member.kind, id: member.id });
      done?.();
    }, setMemberError);
  };

  const confirmPetStop = (name: string, action: 'close' | 'remove') => window.confirm(action === 'close'
    ? `Close ${name}? This will interrupt its current task, cancel unstarted queued tasks, and wait for it to stop before automatically closing it. History is retained and you can reopen this instance. Pending approvals will not be answered or resumed.`
    : `Permanently remove ${name}? This will interrupt its current task, cancel unstarted queued tasks, and wait for it to stop before automatically removing it. History is retained. Pending approvals will not be answered or resumed. This cannot be undone.`);
  const removeMember = (member: ChannelMember) => {
    if (submitting.current || !connected) return;
    if (member.kind === 'pet' && !confirmPetStop(member.label, 'remove')) return;
    void submit(async () => {
      if (member.kind === 'pet') setLifecycleStatus('Stopping current work and canceling unstarted tasks. Waiting for permanent removal…');
      await post('/channels/members/remove', channelMemberRemovalInput(selected, member, true));
      if (member.kind === 'pet') {
        setSessionView(current => current?.petId === member.id ? null : current);
        setLifecycleStatus('Pet permanently removed. History retained.'); onPetsChanged?.();
      }
    }, message => { setLifecycleStatus(''); setMemberError(member.kind === 'pet' ? `Removal not confirmed: ${message} Check its state before retrying.` : message); });
  };
  const managePet = (pet: ChannelPetRecord, action: 'close' | 'reopen' | 'remove') => {
    if (submitting.current || !connected || clientMode) return;
    if (action !== 'reopen' && !confirmPetStop(pet.name, action)) return;
    void submit(async () => {
      setLifecycleStatus(action === 'remove' ? 'Waiting for permanent removal…'
        : action === 'close' ? 'Stopping current work and canceling unstarted tasks. Waiting to close…' : 'Reopening Pet…');
      await post(`/pets/${action}`, { petId: pet.petId, ...(action !== 'reopen' ? { confirmStop: true } : {}) });
      if (action !== 'reopen') setSessionView(current => current?.petId === pet.petId ? null : current);
      setLifecycleStatus(action === 'remove' ? 'Pet permanently removed. History retained.'
        : action === 'close' ? 'Pet closed. It can be reopened here. History retained.' : 'Pet reopened in its owner Channel.');
      onPetsChanged?.();
    }, message => { setLifecycleStatus(''); setMemberError(`${action === 'remove' ? 'Removal' : action === 'close' ? 'Close' : 'Reopen'} not confirmed: ${message} Check its state before retrying.`); });
  };

  const lastSequence = messages.at(-1)?.sequence;
  const working = context?.working ?? [];
  useEffect(() => {
    if (active && !inManagement && followLatest.current && timeline.current) timeline.current.scrollTop = timeline.current.scrollHeight;
  }, [active, inManagement, selected, lastSequence, working.length]);
  useEffect(() => {
    if (context && focusComposer.current) { focusComposer.current = false; composer.current?.focus(); }
  }, [context]);
  const locateMessage = (messageId: string) => {
    setHighlightedMessage(messageId);
    followLatest.current = false;
    if (activityDrawer) setActivityOpen(false);
    requestAnimationFrame(() => {
      const element = document.getElementById('message-' + messageId);
      element?.scrollIntoView({ block: 'center', behavior: 'auto' });
      element?.focus({ preventScroll: true });
    });
  };
  const viewSession = (session: ChannelSession) => setSessionView({ petId: session.petId, sessionId: session.sessionId });

  const modalOpen = navigationModal || activityModal || creating || confirmOpen;
  const currentContext = context?.channel.channelId === selected ? context : null;
  const managementContext = currentContext?.channel.channelId === managementId ? currentContext : null;
  const managementChannelListed = channels.some(item => item.channelId === managementId);
  const selectedChannel = currentContext?.channel ?? channels.find(item => item.channelId === selected);
  const selectedFailures = failures.filter(item => item.channelId === selected);
  const members = currentContext?.members ?? [];
  const viewerParticipantId = currentContext?.viewerParticipantId;
  const memberName = (member: ChannelMember) => member.participantId === viewerParticipantId ? 'Me' : member.label;
  const mentionCandidates = members.map(member => ({ participantId: member.participantId, kind: member.kind, label: memberName(member) }));
  const inactivePets = channelInactivePets(petRecords, selected);
  const identityPets = [...petRecords.filter(record => !pets.some(pet => pet.petId === record.petId)), ...pets];
  const definitionToAdd = definitions.find(item => item.definitionId === joiningPet) ?? definitions[0];
  return <>
  <div hidden={inManagement} className={'channel-layout' + (listOnly ? ' channel-list-page' : activityOpen && !activityDrawer ? ' with-activity' : '')}>
    {(navigationModal || activityModal) && <button className="channel-scrim" type="button" tabIndex={-1} aria-label="Close panel"
      onClick={() => { setNavigationOpen(false); setActivityOpen(false); }} />}
    <aside ref={navigation} aria-label="Channel navigation" role={navigationModal ? 'dialog' : 'navigation'}
      aria-modal={navigationModal ? true : undefined} tabIndex={-1}
      hidden={navigationDrawer && !navigationOpen && !listOnly} inert={modalOpen && !navigationModal}
      className={'channel-navigation' + (navigationModal ? ' channel-drawer left' : '')}>
      <div className="channel-sidebar-head"><h2>Channels</h2>
        {navigationModal && <button type="button" aria-label="Close Channel navigation" onClick={() => setNavigationOpen(false)}>×</button>}
      </div>
      <button className="channel-new" type="button" disabled={!connected || pending || unavailable} onClick={() => { setNavigationOpen(false); setCreating(true); }}>+ New Channel</button>
      <div className="channel-list">
        {channels.map(item => <button key={item.channelId} disabled={pending} className={item.channelId === selected ? 'active' : ''} aria-current={item.channelId === selected ? 'page' : undefined}
          title={item.description ? `${item.title} — ${item.description}` : item.title}
          onClick={() => selectChannel(item.channelId)}><strong><span aria-hidden="true">#</span> {item.title}</strong>{item.description && <span>{item.description}</span>}</button>)}
        {!channels.length && <div className="compact-empty">{connected ? 'No Channels yet.' : 'Connect to read your Channels.'}</div>}
      </div>
      <div className="channel-sidebar-foot">{connected ? 'One conversation for all members.' : 'Disconnected · submissions disabled'}</div>
    </aside>
    <section className="channel-detail" aria-label="Channel conversation" aria-busy={loading} inert={modalOpen}>
      <div className="channel-conversation-head">
        {navigationDrawer && <button className="channel-panel-toggle" type="button" aria-label="Show Channel navigation" aria-expanded={navigationOpen}
          onClick={() => { setActivityOpen(false); setNavigationOpen(true); }}>☰</button>}
        <div className="channel-heading"><h2>{selectedChannel?.title ?? 'Channel workspace'}</h2>
          <p title={selectedChannel?.description}>{selectedChannel?.description ?? 'A shared conversation between people and Pets.'}</p></div>
        {currentContext && !listOnly && <details className="channel-technical channel-options" ref={options}>
          <summary aria-label="Channel options" title="Channel options"><Ellipsis size={20} aria-hidden /></summary>
          <div><a href={channelManagementHref(selected)} onClick={event => {
            if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
            event.preventDefault();
            if (submitting.current) return;
            if (options.current) options.current.open = false;
            setSettingsStatus(''); setSettingsError(''); setMemberError(''); setLifecycleStatus(''); setDissolveFeedback(null);
            navigate(channelManagementHref(selected), false, true);
          }}>Manage Channel</a></div>
        </details>}
        {onOpenKnowledge && !clientMode && <button className="channel-panel-toggle channel-wiki-link" type="button"
          aria-label="View project Wiki" onClick={onOpenKnowledge}>Wiki</button>}
        {!listOnly && <button className="channel-panel-toggle activity-toggle" type="button" aria-label={activityOpen ? 'Hide Channel details' : 'Show Channel details'}
          aria-expanded={activityOpen} aria-controls="channel-activity-panel" onClick={() => { setNavigationOpen(false); setActivityOpen(value => !value); }}>
          Members <span>{members.length}</span>
        </button>}
      </div>
      {!connected && <div className="channel-connection-note" role="status">Connection interrupted. Stored history remains visible; new messages are unknown until reconnected.</div>}
      {channelNotice && <p className="channel-connection-note" role="status">{channelNotice}</p>}
      {listOnly && !unavailable ? <div className="empty-state"><strong>Channels</strong><span>Select a Channel or create a new one.</span></div>
        : unavailable ? <div className="empty-state"><strong>Channel Plugin unavailable</strong><span>Enable the Channel Plugin on this Studio Host to use this page.</span></div>
        : currentContext ? <>
          <div className="channel-timeline-region">
            <div ref={timeline} className="channel-timeline-scroll" role="log" aria-label="Channel messages" aria-live="polite" aria-relevant="additions"
              onScroll={() => {
                const element = timeline.current!;
                const latest = element.scrollHeight - element.scrollTop - element.clientHeight < 80;
                if (!viewerPosition.current) { followLatest.current = latest; setAtLatest(latest); }
              }}>
              {held?.hasEarlier && <button className="channel-earlier" type="button" disabled={loadingEarlier || !connected}
                onClick={() => { void loadEarlier(); }}>{loadingEarlier ? 'Loading earlier messages…' : 'Load earlier messages'}</button>}
              <ChannelTimeline messages={messages} pets={identityPets} petsReady={petsReady} connected={connected} highlighted={highlightedMessage} artifactSource={{ url, token }}
                members={members} viewerParticipantId={viewerParticipantId} working={working}
                sessions={sessions} onViewSession={clientMode ? undefined : viewSession}
                onViewerChange={open => {
                  if (open) {
                    viewerPosition.current = { top: timeline.current?.scrollTop ?? 0, follow: followLatest.current };
                    followLatest.current = false;
                  } else if (viewerPosition.current) {
                    if (timeline.current) timeline.current.scrollTop = viewerPosition.current.top;
                    followLatest.current = viewerPosition.current.follow;
                    viewerPosition.current = null;
                  }
                }}
                pending={pending || !connected} onLocateMessage={locateMessage}
                onReply={item => {
                  setReply(item);
                  const author = mentionCandidates.find(member => member.participantId === channelReplyRecipientId(item.author, members));
                  composer.current?.reset(author);
                }} />
              <ChannelDispatchFailures channelId={selected} dispatches={dispatches} pets={pets} petsReady={petsReady} />
              {error && <p className="channel-record-error channel-send-error" role="alert">Message was not saved: {error}</p>}
              {selectedFailures.map((item, index) => <p className="channel-record-error" role="alert" key={index}>
                {item.petId ? `${channelPetIdentity(item.petId, pets, petsReady).name} reply was not saved` : 'Pet reply was not saved'}: {item.error}</p>)}
            </div>
            {!atLatest && <button className="channel-jump" type="button" onClick={() => {
              followLatest.current = true; setAtLatest(true);
              timeline.current?.scrollTo({ top: timeline.current.scrollHeight, behavior: 'auto' });
            }}>Back to latest ↓</button>}
          </div>
          <form ref={composerForm} className="channel-composer" onSubmit={send}>
            {reply && <div className="channel-composer-quote">
              <button className="channel-quote" type="button" onClick={() => locateMessage(reply.messageId)}>
                <strong>{'Reply to ' + channelMessageIdentity(reply, pets, petsReady, members, viewerParticipantId).name}</strong><span>{channelMessageSummary(reply)}</span>
              </button>
              <button type="button" aria-label="Cancel reply" disabled={pending} onClick={() => { setReply(undefined); composer.current?.focus(); }}>×</button>
            </div>}
            <div className="chat-input channel-chat-input">
              <ChannelMessageInput ref={composer} members={mentionCandidates} disabled={pending} onChange={setBody}
                placeholder={reply ? 'Write a reply…' : `Message ${selectedChannel?.title ?? 'this Channel'} · type @ to mention a member`}
                onSubmit={() => { if (body.trim() && connected && !pending) composerForm.current?.requestSubmit(); }} />
              <div className="channel-composer-controls">
                <p className="channel-composer-hint"><kbd>@</kbd> mention · <kbd>Enter</kbd> send · <kbd>Shift+Enter</kbd> new line
                  · Each online Pet decides whether to respond or act.</p>
                <button className="channel-send" disabled={pending || !connected || !body.trim()}>{pending ? 'Sending…' : 'Send message'}</button>
              </div>
            </div>
          </form>
        </> : <div className="empty-state"><strong>{loading ? 'Loading Channel…' : 'Start a Channel'}</strong>
          <span>Talk with people and Pets in one shared conversation.</span>
          {error && <p className="channel-record-error" role="alert">{error}</p>}
          {!loading && <button type="button" disabled={!connected || pending} onClick={() => setCreating(true)}>New Channel</button>}
        </div>}
    </section>
    <aside id="channel-activity-panel" ref={activity} hidden={!activityOpen || listOnly} role={activityModal ? 'dialog' : 'complementary'}
      aria-label="Channel details" aria-modal={activityModal ? true : undefined} tabIndex={-1} inert={modalOpen && !activityModal}
      className={'channel-activity' + (activityModal ? ' channel-drawer right' : '')}>
      <div className="channel-sidebar-head"><h2>Members <span className="channel-count">{members.length}</span></h2>
        <button type="button" aria-label="Close Channel details" onClick={() => setActivityOpen(false)}>×</button></div>
      <div className="channel-activity-scroll">
        {currentContext && <section className="channel-activity-section" aria-label="Channel members">
          <ul className="channel-members">{members.map(member => {
            const session = member.kind === 'pet' ? channelPetSession(member.id, sessions) : undefined;
            const name = memberName(member);
            return <li className="channel-member" key={member.participantId}>
              <span className={'channel-avatar small ' + member.kind} aria-hidden="true">{name.slice(0, 1).toUpperCase()}</span>
              <div className="channel-member-main">
                <div className="channel-member-head"><strong>{name}</strong><em className={'channel-kind ' + member.kind}>{member.kind === 'pet' ? 'Pet' : 'Human'}</em></div>
                <code title={member.participantId}>{member.participantId}</code>
              </div>
              <div className="channel-member-actions">
                {session && !clientMode && <button type="button" disabled={!connected} aria-label="View session" onClick={() => viewSession(session)}>Session</button>}
                {member.kind === 'pet' && !session && <span>No session yet</span>}
                {working.some(item => item.participantId === member.participantId) && <span>Working</span>}
              </div>
            </li>;
          })}</ul>
        </section>}
        {(messages.length > 0 || working.length > 0) && !clientMode && <ChannelDispatchQueues queues={queues} pets={pets} channels={channels} connected={connected} error={queueError} />}
        <button className="channel-refresh" type="button" disabled={!connected || pending}
          onClick={() => { updateHeld(null); refresh(); }}>↻ Refresh persisted history</button>
      </div>
    </aside>
    {sessionView && <PetSessionView url={url} token={token} target={sessionView} pets={pets} petsReady={petsReady}
      onClose={() => setSessionView(null)} />}
    {creating && <div className="modal-layer" role="presentation" onMouseDown={event => {
      if (event.target === event.currentTarget && !submitting.current) setCreating(false);
    }}><form ref={createDialog} aria-label="Create Channel" aria-modal="true" role="dialog" className="connection-modal channel-create-dialog" onSubmit={create}>
      <div className="modal-title"><span>New Channel</span><strong>Start a shared conversation</strong></div>
      {error && <div className="modal-error" role="alert">{error}</div>}
      <label><span>Title</span><input data-initial-focus aria-label="Channel title" required maxLength={160} value={title} onChange={event => setTitle(event.target.value)} /></label>
      <label><span>Description (optional)</span><textarea aria-label="Channel description" maxLength={50_000} value={description} onChange={event => setDescription(event.target.value)} rows={3} /></label>
      {!clientMode && <label><span>Channel instructions (optional)</span><textarea aria-label="Channel instructions" maxLength={50_000} value={createPrompt} onChange={event => setCreatePrompt(event.target.value)} rows={3} placeholder="How should members work together?" /></label>}
      {!clientMode && <label><span>Host directory (optional)</span><input aria-label="Host directory" value={createWorkdir} onChange={event => setCreateWorkdir(event.target.value)} aria-describedby="channel-workdir-hint" />
        <small id="channel-workdir-hint">All Pets in this Channel use this directory on the Studio Host. Leave blank to use the Studio directory. It cannot be changed after creation.</small></label>}
      <p>{clientMode ? 'A Studio operator can create Pet instances here after the Channel is created.' : 'Create the Channel first, then create its Pet instances from definitions on the Channel management page.'}</p>
      <div className="modal-actions"><button type="button" disabled={pending} onClick={() => setCreating(false)}>Cancel</button>
        <button disabled={pending || !connected || !title.trim()}>{pending ? 'Creating…' : 'Create Channel'}</button></div>
    </form></div>}
  </div>
  {inManagement && <section ref={managementPage} className="channel-management" aria-label="Channel management" tabIndex={-1} inert={confirmOpen}>
    {managementContext && managementChannelListed ? <ChannelManagement key={managementId} channel={managementContext.channel}
      connected={connected} pending={pending || dissolveChecking} clientMode={clientMode}
      canDissolve={managementContext.canDissolve === true} onBack={backToChannel}
      onSave={saveSettings} onDissolve={() => setDissolveConfirm(managementId)}
      dissolveFeedback={dissolveChecking ? <p role="status">Checking Channel status…</p>
        : dissolveFeedback?.channelId === managementId ? <p role="alert">{dissolveFeedback.text} Check the Channel before retrying.</p> : undefined}>
      {settingsStatus && <p className="channel-history-hint" role="status">{settingsStatus}</p>}
      {settingsError && <p className="channel-record-error" role="alert">{settingsError}</p>}
              {managementContext && <section className="channel-management-section" aria-label="Channel members">
          <div className="channel-section-label"><h3>Members &amp; Pets</h3></div>
          <p className="channel-history-hint">Only members can read, post and be addressed here.</p>
          <ul className="channel-members">{members.map(member => {
            const name = memberName(member);
            const self = member.participantId === viewerParticipantId;
            return <li className="channel-member" key={member.participantId}>
              <span className={'channel-avatar small ' + member.kind} aria-hidden="true">{name.slice(0, 1).toUpperCase()}</span>
              <div className="channel-member-main">
                <div className="channel-member-head"><strong>{name}</strong><em className={'channel-kind ' + member.kind}>{member.kind === 'pet' ? 'Pet' : 'Human'}</em></div>
                <code title={member.participantId}>{member.participantId}</code>
              </div>
              <div className="channel-member-actions">
                {member.kind === 'pet' && !clientMode && <button type="button" disabled={!connected || pending} aria-label={'Close Pet ' + name}
                  onClick={() => managePet({ petId: member.id, name, channelId: selected }, 'close')}>Close Pet</button>}
                {/* The Console cannot remove its own member. */}
                {!self && <button type="button" className="channel-member-remove" aria-label={(member.kind === 'pet' ? 'Permanently remove Pet ' : 'Remove ') + name} disabled={!connected || pending}
                  onClick={() => removeMember(member)}>{member.kind === 'pet' ? 'Remove Pet' : 'Remove'}</button>}
              </div>
            </li>;
          })}</ul>
          <div className="channel-member-adders">
            {!clientMode && <form className="channel-member-add channel-member-add-pet" onSubmit={event => {
              event.preventDefault();
              if (definitionToAdd) void submit(async () => {
                await post('/pets', channelPetCreateInput(selected, definitionToAdd, clientMode, undefined, petResponsibility));
                setPetResponsibility('');
              }, message => setMemberError(message + ' Check members before creating another instance.'));
            }}>
              <select aria-label="Pet definition" disabled={pending || !definitions.length} value={definitionToAdd?.definitionId ?? ''} onChange={event => { setJoiningPet(event.target.value); setPetResponsibility(''); }}>
                {!definitions.length && <option value="">No Pet definitions available</option>}
                {definitions.map(definition => <option key={definition.definitionId} value={definition.definitionId}>{definition.name} ({definition.definitionId})</option>)}
              </select>
              <button disabled={!connected || pending || !definitionToAdd}>Create Pet here</button>
              {definitionToAdd?.supportsResponsibilityOverride && <textarea aria-label="Channel responsibility (optional)"
                placeholder="Channel responsibility (optional)" maxLength={500} rows={2} disabled={!connected || pending}
                value={petResponsibility} onChange={event => setPetResponsibility(event.target.value)} />}
            </form>}
            {!clientMode && definitionError && <p className="channel-record-error" role="alert">{definitionError}</p>}
            <p className="channel-history-hint">Each Pet belongs only to this Channel. Close is temporary and can be reopened. Remove is permanent and retains history.</p>
            <form className="channel-member-add" onSubmit={event => {
              event.preventDefault();
              if (joiningHuman.trim()) manageMember('/channels/members', { kind: 'human', id: joiningHuman.trim() }, () => setJoiningHuman(''));
            }}>
              <input aria-label="Human member ID" placeholder="Studio client ID" maxLength={256} disabled={pending} value={joiningHuman} onChange={event => setJoiningHuman(event.target.value)} />
              <button disabled={!connected || pending || !joiningHuman.trim()}>Add human</button>
            </form>
          </div>
          {lifecycleStatus && <p className="channel-history-hint" role="status">{lifecycleStatus}</p>}
          {memberError && <p className="channel-record-error" role="alert">{memberError}</p>}
        </section>}
        {!clientMode && <section className="channel-management-section" aria-label="Inactive Pets">
          <div className="channel-section-label"><h3>Inactive Pets</h3></div>
          {petRecordsError && <p className="channel-record-error" role="alert">{petRecordsError}</p>}
          {!inactivePets.length && !petRecordsError && <p className="channel-history-hint">No closed or permanently removed Pets in this Channel.</p>}
          <ul className="channel-members">{inactivePets.map(pet => <li className="channel-member" key={pet.petId}>
            <div className="channel-member-main"><strong>{pet.name}</strong><code>{pet.petId}</code>
              <span>{pet.removedAt ? 'Permanently removed · history retained' : 'Closed · can reopen'}</span></div>
            {!pet.removedAt && <div className="channel-member-actions">
              <button type="button" disabled={!connected || pending} aria-label={'Reopen Pet ' + pet.name} onClick={() => managePet(pet, 'reopen')}>Reopen</button>
              <button type="button" disabled={!connected || pending} aria-label={'Permanently remove Pet ' + pet.name} onClick={() => managePet(pet, 'remove')}>Remove Pet</button>
            </div>}
          </li>)}</ul>
        </section>}

    </ChannelManagement> : <div className="channel-management-content">
      <button type="button" className="channel-panel-toggle" onClick={backToChannel}><ArrowLeft size={16} aria-hidden /> Back to Channels</button>
      <p role="status">{!connected ? 'Connect to this Channel’s Host.' : !channelsLoaded || loading ? 'Loading Channel…' : 'Channel not found or no longer available to you.'}</p>
      {error && <p className="channel-record-error" role="alert">{error}</p>}
    </div>}
  </section>}
  {confirmOpen && managementContext?.canDissolve === true && <div className="modal-layer" role="presentation">
    <section className="connection-modal channel-dissolve-dialog" ref={dissolveDialog} tabIndex={-1} role="alertdialog"
      aria-modal="true" aria-labelledby="channel-dissolve-title" aria-describedby="channel-dissolve-description">
      <div className="modal-title"><strong id="channel-dissolve-title">Dissolve “{managementContext.channel.title}”?</strong></div>
      <p id="channel-dissolve-description">This stops its Pets and permanently deletes the Channel’s chat history, memberships, join requests, and session links. Project files, original attachments, and private Pet execution history are kept.</p>
      <div className="modal-actions">
        <button data-initial-focus type="button" onClick={() => setDissolveConfirm('')}>Cancel</button>
        <button type="button" className="channel-danger-button" disabled={pending || !connected} onClick={dissolve}>Dissolve Channel</button>
      </div>
    </section>
  </div>}
  </>;
}

export { ChannelTimeline } from './ChannelConversation';
