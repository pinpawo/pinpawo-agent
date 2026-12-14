# Studio Dispatch Queue Notices

Status: implemented opt-in audit. Queue facts come from resident runtime through
`Studio.listDispatchQueues()`; the [Studio API](../reference/api/studio.md#global-dispatch-observation)
defines the snapshot. The default template enables this operational check.
Channel shows Pet activity without listing unstarted inputs.

Scheduler owns when to audit; Notice owns durable notification projection.
Neither schedules recovery work, retries dispatch, unblocks a Pet or changes gate state.
The event is a repeated fact, not a persisted queue or acknowledgement protocol.

```text
resident snapshot → Scheduler audit event → configured Notice rule → Console
```

## Configuration

Audit is off unless explicitly configured. It runs once at startup and at each
interval; with affected states it emits `dispatch.queues_attention_required` containing
`queues`, `attentionStates` and `checkedAt`. Healthy snapshots emit nothing.
Repeated intervals deliberately repeat the fact while the condition remains.

```json
{
  "id": "@pinpawo-plugin/scheduler",
  "options": {
    "dispatchQueueAudit": {
      "intervalMs": 600000,
      "attentionStates": ["waiting", "blocked"]
    }
  }
}
```

Notice delivery is selected independently:

```json
{
  "id": "@pinpawo-plugin/notice",
  "options": {
    "rules": [{
      "noticeId": "dispatch-queues-attention",
      "title": "Pet activity needs attention",
      "level": "warning",
      "source": {
        "kind": "studio_event",
        "eventSource": "scheduler",
        "type": "dispatch.queues_attention_required"
      }
    }]
  }
}
```

Notices are stored in the Studio database (table `notices`, migration `0001_notices`, behind
`NoticeStore` in `plugins/notice/src/store/`); the Plugin takes no `databasePath`, and
notices in an earlier `notice.sqlite` are not migrated.

Channel does not own this audit policy. Acknowledgement, escalation, deduplication
and external notification adapters require explicit Notice capabilities; none are implied.
See [Automation Plugins](studio/automation-plugins.md) for scheduling and event boundaries.
