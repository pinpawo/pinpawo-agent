import React from 'react';
import { channelPetIdentity, type ChannelPet, type ChannelRow, type DispatchQueue, type DispatchQueueEntry } from './channelData';

export function ChannelDispatchQueues({ queues, pets, channels, connected, error }: {
  queues: DispatchQueue[]; pets: ChannelPet[]; channels: ChannelRow[]; connected: boolean; error?: string;
}) {
  const source = (entry: DispatchQueueEntry) => entry.scope?.namespace === 'channel'
    ? channels.find(channel => channel.channelId === entry.scope!.id)?.title ?? 'Other Channel'
    : 'Other session';
  const unknown = !connected || Boolean(error);
  return <section className="channel-global-queues" aria-label="Global Pet activity">
    <div className="channel-section-label"><h3>Pet activity</h3><span>All Channels</span></div>
    {error && <p className="channel-record-error" role="alert">{error}</p>}
    {unknown && <p className="channel-history-hint">Last observed activity only. Current status is unknown.</p>}
    {queues.map(queue => <article className="channel-queue" key={queue.petId}>
      <div className="channel-queue-head"><strong>{channelPetIdentity(queue.petId, pets).name}</strong>
        <em className={'channel-queue-state ' + (unknown ? 'unknown' : queue.state)}>{unknown ? 'status unknown' : queue.state === 'open' ? 'available' : queue.state}</em></div>
      {queue.activeOperation === 'dispatch' && queue.activeDispatch &&
        <p className="channel-active-source">{unknown ? 'Last observed' : 'Selected'} · {source(queue.activeDispatch)}</p>}
      {queue.activeOperation === 'conversation' && <p>{unknown ? 'Last observed conversation' : 'Conversation in progress'}</p>}
    </article>)}
  </section>;
}
