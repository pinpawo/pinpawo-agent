# Studio Console

Independent browser frontend for Studio HTTP and optional domain Plugin APIs.
Channel is the default page, alongside Scheduler, Notice, Trigger and Knowledge.
Enable `@pinpawo-plugin/channel`, allow the Console origin in the HTTP Plugin,
and enter the Host URL and existing Studio Bearer token in the connection dialog.

[Channel model](../../docs/design/studio/channel-model.md) owns members, messages,
and Pet sessions; [Channel addressing](../../docs/design/studio/channel-addressing-and-execution.md)
owns the @ syntax, default Reply and session binding rules.
[Console design](../../docs/design/studio/console.md) owns layout, connection,
observation and keyboard behavior. Configuration and migration steps live in
[Studio configuration](../../docs/studio/configuration.md).

## Channel members

A new Channel takes a title, an optional description and an explicit choice of
Studio Pets; no Pet joins implicitly. The **Members** panel lists the current
members, adds a Pet that is not yet a member or a human by id, and removes members
(the Console cannot remove its own member). Typing `@` in the message editor opens
the list of current members at the caret; a picked member becomes an inline mention,
sent as `[@label](participant:id)`. Enter sends and Shift+Enter starts a new line.
Messages and mentions are recorded without automatically starting a Pet.

A Pet's work in a Channel is not part of the Channel. **View session** on a Pet in the
member list, or on a Pet's message, opens that Pet's Channel session read-only, where
its tool calls and current review are visible.

## Automations

With Studio access, open **Automations** in a Channel or **Automate** beside a Pet.
The Scheduler and Trigger rail shortcuts open the same workspace across all Channels.
New schedules use local time. Managed triggers listen within their Channel and show
the exact instruction for review before saving. Configuration rules are read-only.

**Activity** lists schedule attempts and trigger deliveries. Its filter also opens
recent Plugin event history. Use **All Channels** to find older deliveries without
a recorded Channel. Open a record to inspect its admission receipt, observed
execution and linked Channel writes. Events missed while disconnected are unknown.

## Full-screen Channel messages

Each Timeline message offers **Full screen** in its hover toolbar, including while disconnected.
The read-only viewer uses the same safe Markdown renderer as the Timeline. Long
messages scroll vertically; wide code blocks and tables scroll within their blocks.
Tab stays in the viewer. Escape or **Close** restores the opening button and the
Timeline/document reading position; clicking blank space keeps the viewer open.

The viewer holds the body and participant names observed when opened, so incoming
updates do not change the text being read. Close and reopen to read the latest
stored message. Reading never sends a message or starts a dispatch.

## Validation

From the repository root:

```sh
npm test -w @pinpawo/studio-console
npm run typecheck -w @pinpawo/studio-console
npm run build -w @pinpawo/studio-console
npm exec -w @pinpawo/studio-console -- playwright install chromium
npm run test:browser -w @pinpawo/studio-console
npm run test:browser:layout -w @pinpawo/studio-console
npm run test:browser:message -w @pinpawo/studio-console
npm run test:browser:session -w @pinpawo/studio-console
npm run test:browser:knowledge -w @pinpawo/studio-console
npm run test:browser:scheduler -w @pinpawo/studio-console
```

Both browser suites start temporary production Resident Host / HTTP / Channel
SQLite paths with deterministic responders. They use no real credentials, user
state or LLM calls, and close their fixture processes on exit. Run them sequentially:
both reserve Console port 5199 and refuse to replace an existing listener.

The functional suite covers explicit Pet selection, member add/remove, default Reply
without manual recipient selection, changed/cleared and human recipients, same-session
continuation, participant loops, local-only Pet activity, duplicate submission,
reconnect and restart. The session suite opens Pet sessions from the member list and
from a Pet's message and answers a review there.
The layout suite covers duplicate/removed authors, long Markdown/code,
1440/900/390/320px, focus and drawers, quotes and ID links, reading position,
Channel/Host switching, 401/404 responses and standalone dispatch isolation.
These fixtures do not certify live provider behavior or user acceptance.

Screenshots stay local in `/tmp/channel-console-screenshots` (functional) and
`/tmp/channel-console-layout-screenshots` (layout); override with `CHANNEL_SCREENSHOTS`.
`PLAYWRIGHT_BROWSERS_PATH` selects a writable browser cache when needed.

The message viewer suite starts only an isolated frontend (port 5208, configurable
with `CHANNEL_MESSAGE_TEST_PORT`) and a synthetic HTTP/SSE fixture, without a
Studio Host or Pets. It checks desktop and 390×300/320×200 windows, keyboard focus,
independent scrolling, repeated opening, updates while reading and zero writes.
Screenshots default to `/tmp/channel-message-fullscreen-screenshots`.
`CHANNEL_BROWSER_EXECUTABLE` optionally selects an existing Chromium executable
with an isolated temporary profile for every browser suite. Without built workspace
packages, `TSX_TSCONFIG_PATH=apps/studio-console/tsconfig.browser.json` lets the Host
fixture run from source.

The Knowledge suite starts an isolated frontend on port 5219 and a synthetic
HTTP/SSE fixture, without real Studio data. It tests the Channel entry, access
boundary, Wiki navigation, mobile layout, and delayed-response races during
page selection, refresh, Host switches and credential changes. Set
`KNOWLEDGE_BROWSER_EXECUTABLE` to use an existing Chromium executable.

The Automations suite uses a synthetic HTTP/SSE fixture and a local frontend on
port 5229. Set `SCHEDULER_TEST_PORT`, `SCHEDULER_BROWSER_EXECUTABLE` or
`SCHEDULER_SCREENSHOTS` to override the port, browser or screenshot directory
(default `/tmp/studio-console-automations`). It exercises Channel and Pet scoping,
editing conflicts, previews, duplicate prevention, receipts and access changes.
