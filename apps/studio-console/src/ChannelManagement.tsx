import React, { useState, type ReactNode } from 'react';
import { ArrowLeft, Trash2 } from 'lucide-react';
import { channelCanEditPrompt, channelSettingsPatch, type ChannelRow } from './channelData';

export function ChannelManagement({ channel, connected, pending, clientMode, canDissolve, onBack, onSave, onDissolve, dissolveFeedback, children }: {
  channel: ChannelRow; connected: boolean; pending: boolean; clientMode: boolean; canDissolve: boolean;
  onBack: () => void; onSave: (patch: ReturnType<typeof channelSettingsPatch>) => Promise<boolean>;
  onDissolve: () => void; dissolveFeedback?: ReactNode; children: ReactNode;
}) {
  const [editing, setEditing] = useState(false);
  const initialDraft = () => ({ title: channel.title, description: channel.description ?? '', prompt: channel.prompt ?? '' });
  const [draft, setDraft] = useState(initialDraft);
  const patch = channelSettingsPatch(channel, draft, clientMode);
  const disabled = !connected || pending;
  return <div className="channel-management-content">
    <div className="channel-management-head">
      <button type="button" className="channel-panel-toggle" onClick={onBack} aria-label="Back to Channel" title="Back to Channel"><ArrowLeft size={17} aria-hidden /></button>
      <div><p>Manage Channel</p><h2>{channel.title}</h2></div>
    </div>
    <section className="channel-management-section" aria-label="Channel settings">
      <div className="channel-section-label"><h3>Channel settings</h3>
        {!editing && <button type="button" disabled={disabled} onClick={() => { setDraft(initialDraft()); setEditing(true); }}>Edit settings</button>}
      </div>
      {editing ? <form className="channel-settings-fields" onSubmit={event => {
        event.preventDefault();
        if (!disabled && draft.title.trim() && Object.keys(patch).length) void onSave(patch).then(saved => { if (saved) setEditing(false); });
      }}>
        <label>Channel name<input value={draft.title} maxLength={160} required disabled={disabled} onChange={event => setDraft({ ...draft, title: event.target.value })} /></label>
        <label>Description<textarea value={draft.description} maxLength={50_000} rows={2} disabled={disabled} onChange={event => setDraft({ ...draft, description: event.target.value })} /></label>
        {channelCanEditPrompt(clientMode) && <label>Channel instructions<textarea value={draft.prompt} maxLength={50_000} rows={4} disabled={disabled} onChange={event => setDraft({ ...draft, prompt: event.target.value })} />
          <small>Used for new Channel tasks. Existing tasks keep their instructions.</small>
        </label>}
        <div className="channel-instructions-actions"><button type="button" disabled={pending} onClick={() => setEditing(false)}>Cancel</button>
          <button type="submit" disabled={disabled || !draft.title.trim() || !Object.keys(patch).length}>Save changes</button></div>
      </form> : <dl className="channel-settings-values">
        <dt>Description</dt><dd>{channel.description || 'No description yet.'}</dd>
        <dt>Channel instructions</dt><dd>{channel.prompt || 'No shared instructions yet.'}
          {clientMode && <small>Only the Studio owner can edit these instructions.</small>}
        </dd>
        {!clientMode && <><dt>Host directory</dt><dd>{channel.workdir ?? 'Studio directory'}<small>Set when the Channel is created.</small></dd></>}
      </dl>}
    </section>
    {children}
    {(canDissolve || dissolveFeedback) && <section className="channel-management-section channel-danger" aria-label="Dissolve Channel">
      <div><h3>Dissolve Channel</h3><p>Stops this Channel’s Pets and permanently deletes its chat history.</p></div>
      {canDissolve && <button type="button" className="channel-danger-button" disabled={disabled} onClick={onDissolve}><Trash2 size={15} aria-hidden /> Dissolve Channel</button>}
      {dissolveFeedback}
    </section>}
  </div>;
}
